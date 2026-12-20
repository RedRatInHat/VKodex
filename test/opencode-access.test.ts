import { openCodeJournal, openCodeStorage } from "../src/opencode/journal.js";
import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { BridgeStore } from "../src/bridge/store.js";
import { migrateBindingProviders } from "../src/bridge/application-schema.js";
import { replaceModelAccess } from "../src/opencode/model-access.js";
import { inspectBinding } from "../src/opencode/inspection.js";
import { checkpointDigest } from "../src/opencode/session.js";

const models = { providerID: "qa", ids: ["v1", "v2"] };
const target = { directory: process.cwd(), version: "1.18.21", projectID: "global", sessionID: "ses_Grant" };
const peerId = 2_000_000_002;
const boundary = { ids: ["msg_q", "msg_a"], fingerprint: "1".repeat(64), observed: [] };
const checkpoint = checkpointDigest(boundary);
const tag = "f".repeat(64);
const window = { tag, floor: 3, observed: 0 };
const input = { eventId: "message:12", peerId, senderId: 1, text: "old" };

function fixture(t: TestContext) {
  const store = new BridgeStore(":memory:", { applications: [openCodeStorage(true)] });
  t.after(() => store.close());
  const db = store["db"];
  migrateBindingProviders(db, "applications");
  const journal = openCodeJournal(store)!;
  journal.scopeToCatalog(() => true);
  const b = journal.bind({ peerId, owner: 1, group: 9, floor: 1, source: randomUUID(), ownerText: true, target, boundary });
  store.setValue("oc-window:" + b.id, window);
  store.setValue("oc-state:" + b.id, { state: "idle" });
  const request = { expected: b, checkpoint, window: tag, models };
  return { store, journal, db, b, request };
}

test("the address and previous receipts survive permission changes, renewal and a schema round trip", t => {
  const { store, journal, db, b, request } = fixture(t);
  const addr = { id: b.id, peerId, sourceId: b.source, threadId: target.sessionID };
  const history = journal.historyRevision(addr);
  assert.ok(history);
  const before = store.prepareIngress(input);
  const frozen = db.prepare("SELECT * FROM opencode_sessions").get();
  const plus = replaceModelAccess(db, request);
  assert.deepEqual(plus, { ...b, models, permissionRevision: 1 });
  assert.notEqual(journal.historyRevision(addr), history);
  const granted = store.prepareIngress(input);
  assert.equal(granted.receipt.address, before.receipt.address);
  assert.equal(granted.receipt.permissionRevision, 1);
  assert.throws(() => replaceModelAccess(db, request));
  store.setValue("oc-model-choice:" + b.id, { id: "v2" });
  store.setValue("oc-model-order:" + b.id, { chosen: 4, submitted: 5 });
  const off = replaceModelAccess(db, { ...request, expected: plus, models: null });
  assert.deepEqual(off, { ...b, permissionRevision: 2, modelCatalog: models });
  assert.equal(store.getValue("oc-model-choice:" + b.id), null);
  assert.deepEqual(store.getValue("oc-model-order:" + b.id), { chosen: 4, submitted: 5 });
  assert.throws(() => replaceModelAccess(db, request));
  const back = replaceModelAccess(db, { ...request, expected: off });
  assert.equal(back.permissionRevision, 3);
  assert.deepEqual(journal.window(back), window);
  assert.throws(() => journal.window(plus));
  assert.throws(() => journal.window(b));
  assert.deepEqual(db.prepare("SELECT * FROM opencode_sessions").get(), frozen);
  const next = { bindingId: b.id, checkpoint, previous: tag, tag: "d".repeat(64) };
  assert.throws(() => journal.renew(plus, next, 6));
  assert.equal(journal.historyRevision(addr) === history, false);
  assert.equal(store.receiveInput(input, Date.now(), granted), true);
  assert.equal(store.currentInput(input), false);
  assert.deepEqual(store.inputReceipt(JSON.stringify([peerId, input.eventId])), granted.receipt);
  store.finishInput(JSON.stringify([peerId, input.eventId]));
  journal.renew(back, next, 6);
  migrateBindingProviders(db, "legacy");
  assert.deepEqual(journal.byPeer(peerId), back);
  assert.deepEqual(journal.window(back), { ...window, tag: next.tag, floor: 6 });
  migrateBindingProviders(db, "applications");
  assert.deepEqual(journal.byPeer(peerId), back);
  assert.equal(store.currentInput(input), false);
  assert.deepEqual(db.pragma("foreign_key_check"), []);
});

test("revocation never approves a broader provider catalog or an unpinned alternate model", t => {
  const { journal, db, b, request } = fixture(t);
  const scope = { ownerId: b.owner, groupId: b.group, peerId, source: b.source };
  const inspect = (catalog?: typeof models) => inspectBinding(db, target, { ...scope, models: catalog }).binding;
  assert.throws(() => inspect(models));
  const plus = replaceModelAccess(db, request);
  assert.throws(() => inspect());
  const off = replaceModelAccess(db, { ...request, expected: plus, models: null });
  assert.equal(off.models, undefined);
  assert.deepEqual(inspect(), off);
  assert.deepEqual(inspect(models), off);
  assert.throws(() => inspect({ ...models, ids: [...models.ids, "v3"] }));
  assert.throws(() => inspect({ ...models, providerID: "unknown" }));
  assert.deepEqual(journal.window(off), window);
});

test("a stale plan, non-idle state, invalid models and a failed commit preserve the entire prior policy", t => {
  const { store, journal, db, b, request } = fixture(t);
  const apply = () => replaceModelAccess(db, request);
  for (const delta of [{ checkpoint: "bad" }, { expected: { ...b, owner: 2 } }, { window: null }, { models: null },
    { models: { ...models, ids: [] } }, { expected: { ...b, id: randomUUID() } }]) {
    assert.throws(() => replaceModelAccess(db, { ...request, ...delta }));
  }
  store.setValue("oc-state:" + b.id, { state: "busy" });
  assert.throws(apply, /reconciliation/u);
  store.setValue("oc-state:" + b.id, { state: "idle" });
  const card = "oc-model-card:" + b.id;
  store.setValue(card, 1);
  db.exec(`CREATE TRIGGER failure BEFORE UPDATE ON bridge_values WHEN NEW.key GLOB 'oc-model-card:*'
    BEGIN SELECT RAISE(ABORT, 'failure'); END`);
  assert.throws(apply, /failure/u);
  assert.equal(store.getValue(card), 1);
  assert.deepEqual(journal.byPeer(peerId), b);
  assert.deepEqual(journal.window(b), window);
  assert.equal(store.receiveInput(input), true);
  assert.throws(apply, /reconciliation/u);
  assert.equal(store.currentInput(input), true);
});

test("missing or foreign permission evidence isolates only the affected peer", t => {
  for (const part of ["record", "fence", "address", "revision"]) {
    const { store, db, journal, b, request } = fixture(t);
    replaceModelAccess(db, request);
    const other = journal.bind({ ...b, peerId: peerId + 1, source: randomUUID(), target: { ...target, sessionID: "ses_2" }, boundary });
    if (part === "record") db.exec("DELETE FROM bridge_values WHERE key GLOB 'application-access:*'");
    if (part === "fence") store.setValue("oc-window:" + b.id, window);
    if (part === "address") db.prepare("UPDATE opencode_sessions SET destination=json_set(destination,'$.owner',3) WHERE binding_id=?").run(b.id);
    if (part === "revision") db.exec("UPDATE bridge_values SET value=json_set(value,'$.revision',7) WHERE key GLOB 'application-access:*'");
    assert.throws(() => journal.byPeer(peerId), /quarantined/u);
    assert.deepEqual(journal.gatewayBindings(), [other]);
    assert.ok(journal.ownsPeer(peerId));
  }
});
