import { test } from "node:test";
import { strict as assert } from "node:assert";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { BridgeStore } from "../src/bridge/store.js";
import { hasProvider, installProviderColumn, migrateBindingProviders } from "../src/bridge/application-schema.js";
import { installInputRoutes } from "../src/bridge/input-route.js";

const peer = 2_000_000_231;
const app = { key: "lab" };
const target = { sourceId: "folder", threadId: "same", peerId: peer };
const codex = { hostId: "local", sourceId: "folder", threadId: "same", title: "Codex", workspace: process.cwd(), updatedAt: 1 };
function tables(db: Database.Database) {
  return db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND (name GLOB 'opencode_*' OR name='bridge_input_routes') ORDER BY name").pluck().all();
}

test("an independent application gets the common journal and scoped bindings without installing OpenCode", t => {
  const store = new BridgeStore(":memory:", { applications: [app, { key: "second" }] });
  t.after(() => store.close());
  const db = store["db"];
  assert.deepEqual(tables(db), ["bridge_input_routes"]);
  const original = store.ensureBinding(codex);
  const first = store.bindApplication(app.key, target, "Lab", 21);
  const second = store.bindApplication("second", { ...target, peerId: peer + 1 }, "Other", 52);
  assert.notEqual(first.id, second.id);
  assert.notEqual(first.id, original.id);
  assert.deepEqual(store.applicationBindings(app.key), [{ ...target, id: first.id }]);
  assert.deepEqual(store.applicationBindings("second"), [second]);
  assert.deepEqual(store.bindings(), [original]);
  assert.equal(store.byPeer(peer), null);
  assert.equal(store.getValue("vk-inbound-cursor:" + peer), 21);
  assert.throws(() => store.bindApplication("other", { ...target, peerId: peer + 2 }, "Other", 13));
  assert.throws(() => store.bindApplication("codex", { ...target, peerId: peer + 2 }, "Codex", 13));
  assert.throws(() => store.bindApplication("second", { ...target, sourceId: "other" }, "Wrong", 11));
  assert.throws(() => store.bindApplication(app.key, { ...target, peerId: peer + 2 }, "Duplicate", 99));
  assert.throws(() => store.bindApplication(app.key, { ...target, threadId: "third", peerId: 21 }, "DM", 1));
  assert.throws(() => store.bindApplication(app.key, { ...target, threadId: "third", peerId: peer + 2 }, "Bad", -1));
  assert.equal(store.getValue("vk-inbound-cursor:" + peer), 21);
  assert.equal(store.getValue("vk-inbound-cursor:" + (peer + 2)), null);
  assert.deepEqual(db.pragma("foreign_key_check"), []);
  assert.throws(() => migrateBindingProviders(db, "legacy"), /additional application/u);
});

test("a Codex-only inbox upgrades once and survives reopening without the application", t => {
  const file = join(mkdtempSync(join(tmpdir(), "application-db-")), "store.sqlite");
  const before = new BridgeStore(file);
  const original = before.ensureBinding(codex);
  before.setChat(original.id, peer + 1, 232);
  const saved = before.getBinding(original.id);
  const event = { senderId: 11, peerId: peer + 1, eventId: "message:7", text: "example" };
  const id = JSON.stringify([event.peerId, event.eventId]);
  before.receiveInput(event);
  const receipt = before.inputReceipt(id);
  assert.ok(receipt);
  assert.deepEqual(tables(before["db"]), []);
  before.close();
  const after = new BridgeStore(file, { applications: [app] });
  assert.deepEqual(tables(after["db"]), ["bridge_input_routes"]);
  assert.deepEqual(after.inputReceipt(id), receipt);
  const linked = after.bindApplication(app.key, target, "Lab", 4);
  assert.ok(linked.id);
  after.close();
  const offline = new BridgeStore(file);
  t.after(() => offline.close());
  offline.recover();
  assert.deepEqual(offline.bindings(), [saved]);
  assert.deepEqual(offline.inputReceipt(id), receipt);
  assert.ok(offline.currentInput(event));
  assert.deepEqual(tables(offline["db"]), ["bridge_input_routes"]);
  assert.equal(offline.byPeer(peer), null);
  const held = offline.prepareIngress({ ...event, peerId: peer });
  assert.equal(held.receipt.provider, app.key);
  assert.equal(held.receipt.blocked, true);
  assert.throws(() => offline.registerInputSource(app.key, () => ({ revision: 1 })), /inactive/iu);
  assert.throws(() => offline.bindApplication(app.key, { ...target, peerId: peer + 2, threadId: "new" }, "Off", 42));
});

test("invalid registrations and pinned transfers cannot run a storage initializer", () => {
  let opens = 0;
  const module = { key: "test", storage: { enabled: true, open() { ++opens; return undefined; } } };
  for (const key of ["test", "codex", "unbound", "a:b", undefined as unknown as string]) {
    assert.throws(() => new BridgeStore(":memory:", { applications: [module, { key }] }), /duplicate|invalid application/iu);
  }
  assert.throws(() => new BridgeStore(":memory:", {
    applications: [module], existingTransferSchemaSha256: "a".repeat(64),
  }), /pinned transfer/iu);
  assert.equal(opens, 0);
});

test("an initializer failure rolls back all modules and the common upgrade with a pending Codex input", t => {
  const file = join(mkdtempSync(join(tmpdir(), "application-rollback-")), "store.sqlite");
  const before = new BridgeStore(file);
  const original = before.ensureBinding(codex);
  before.setChat(original.id, peer, 231);
  const saved = before.getBinding(original.id);
  const event = { senderId: 11, peerId: peer, eventId: "message:8", text: "pending" };
  const id = JSON.stringify([peer, event.eventId]);
  before.receiveInput(event);
  const receipt = before.inputReceipt(id);
  assert.ok(receipt);
  before.close();
  const first = { key: "first", storage: { enabled: true, open(db: Database.Database) {
    db.exec("CREATE TABLE partial(id INTEGER)");
    return { recover() {} };
  } } };
  const second = { key: "second", storage: { enabled: true, open(db: Database.Database): never {
    assert.equal(hasProvider(db), true);
    assert.deepEqual(tables(db), ["bridge_input_routes"]);
    db.exec("INSERT INTO partial VALUES (1)");
    throw Error("fixture failure");
  } } };
  assert.throws(() => new BridgeStore(file, { applications: [first, second] }), /fixture failure/u);
  const restored = new BridgeStore(file);
  t.after(() => restored.close());
  assert.equal(hasProvider(restored["db"]), false);
  assert.deepEqual(tables(restored["db"]), []);
  assert.equal(restored["db"].prepare("SELECT 1 FROM sqlite_schema WHERE name='partial'").get(), undefined);
  assert.deepEqual(restored.bindings(), [saved]);
  assert.deepEqual(restored.inputReceipt(id), receipt);
  assert.ok(restored.currentInput(event));
});

test("existing restricted bindings only expand offline, preserving the Codex address", t => {
  const file = join(mkdtempSync(join(tmpdir(), "application-old-")), "store.sqlite");
  const before = new BridgeStore(file);
  before.ensureBinding(codex);
  before.atomic(() => { installProviderColumn(before["db"], "legacy"); installInputRoutes(before["db"]); });
  before.close();
  const old = new BridgeStore(file, { applications: [app] });
  assert.throws(() => old.bindApplication(app.key, target, "Lab", 1));
  assert.equal(old.getValue("vk-inbound-cursor:" + peer), null);
  old.close();
  const copy = new Database(file);
  migrateBindingProviders(copy, "applications");
  copy.close();
  const migrated = new BridgeStore(file, { applications: [app] });
  t.after(() => migrated.close());
  const first = migrated.bindApplication(app.key, target, "Lab", 1);
  assert.equal(migrated.applicationBindings(app.key)[0]!.id, first.id);
  assert.deepEqual(tables(migrated["db"]), ["bridge_input_routes"]);
  assert.ok(hasProvider(migrated["db"]));
  assert.equal(migrated.bindings()[0]!.threadId, codex.threadId);
});
