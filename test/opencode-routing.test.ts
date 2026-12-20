import { openCodeJournal, openCodeStorage } from "../src/opencode/journal.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { mkdtempSync } from "node:fs";
import Database from "better-sqlite3";
import { BridgeStore } from "../src/bridge/store.js";
import type { BridgeInput } from "../src/bridge/contracts.js";

const peerId = 2_000_000_005;
const target = { directory: process.cwd(), sessionID: "ses_ABC123", projectID: "prj", version: "1.18.21" };
const initial = { peerId, source: randomUUID(), target, owner: 42, group: 137, floor: 17,
  boundary: { ids: ["msg_1", "msg_2"], fingerprint: "0".repeat(64), observed: [] } };
const legacy = { hostId: "local", threadId: "one", title: "task", sourceId: "vscode", workspace: process.cwd(), updatedAt: 1 };
const input: BridgeInput = { peerId, senderId: 42, text: "Привет", eventId: "message:18" };
const id = JSON.stringify([peerId, input.eventId]);

test("explicit upgrade keeps Codex identity, unique peers and FK, including a subsequent disabled start", t => {
  const file = join(mkdtempSync(join(tmpdir(), "oc-")), "bridge.sqlite");
  const before = new BridgeStore(file);
  const codex = before.ensureBinding(legacy);
  before.setChat(codex.id, peerId + 1, 6);
  const saved = before.getBinding(codex.id);
  before.close();
  const store = new BridgeStore(file, { applications: [openCodeStorage(true)] });
  const oc = openCodeJournal(store)!.bind(initial);
  assert.deepEqual(store.bindings(), [saved]);
  assert.equal(store.getBinding(oc.id), null);
  assert.equal(store.byPeer(oc.peerId), null);
  assert.deepEqual(store.gatewayPeers().map(p => p.peerId).sort(), [peerId, peerId + 1]);
  assert.throws(() => store.setChat(codex.id, peerId, 5));
  assert.throws(() => store.setAttached(oc.id, true));
  assert.throws(() => store.ensureBinding({ ...legacy, hostId: "@opencode" }));
  assert.throws(() => openCodeJournal(store)!.bind({ ...initial, peerId: peerId + 2 }));
  assert.throws(() => openCodeJournal(store)!.bind({ ...initial, peerId: peerId + 2, source: randomUUID() }));
  assert.throws(() => openCodeJournal(store)!.bind({ ...initial, peerId: peerId + 1, source: randomUUID() }));
  assert.equal(store.getValue("vk-inbound-cursor:" + peerId), 17);
  store.close();
  const sql = new Database(file, { readonly: true });
  assert.deepEqual(sql.pragma("foreign_key_check"), []);
  assert.deepEqual(sql.prepare("SELECT provider FROM bridge_bindings ORDER BY peer_id").all(), [{ provider: "opencode" }, { provider: "codex" }]);
  sql.close();
  const disabled = new BridgeStore(file, { applications: [openCodeStorage(false)] });
  t.after(() => disabled.close());
  assert.deepEqual(disabled.bindings(), [saved]);
  assert.deepEqual(disabled.gatewayPeers().map(p => p.peerId), [peerId + 1]);
  assert.equal(disabled.getBinding(oc.id), null);
  assert.equal(openCodeJournal(disabled)?.enabled, false);
  assert.throws(() => openCodeJournal(disabled)!.bind({ ...initial, peerId: peerId + 2, source: randomUUID() }));
});

test("first receipt fixes route, operation identity, body and sender before batching or recovery", t => {
  const store = new BridgeStore(":memory:", { applications: [openCodeStorage(true)] });
  t.after(() => store.close());
  const journal = openCodeJournal(store)!;
  const route = journal.bind(initial);
  assert.equal(store.receiveInput(input, 1000), true);
  const saved = store.inputReceipt(id)!;
  assert.equal(saved.provider, "opencode");
  assert.equal(saved.bindingId, route.id);
  assert.equal(saved.revision, route.revision);
  assert.equal(saved.at, 1000);
  assert.ok(saved.operationId);
  assert.equal(store.receiveInput({ ...input, text: "replacement", senderId: 777 }, 1200), true);
  store.recover();
  assert.deepEqual(store.inputReceipt(id), saved);
  assert.deepEqual(store.reserveReplayableInputs(1300), [input]);
  assert.equal(store.receiveInput({ ...input, eventId: "message:19" }), true);
  assert.notEqual(store.inputReceipt(JSON.stringify([peerId, "message:19"]))?.operationId, saved.operationId);
});

test("an older unbound event and a Codex event from an earlier generation cannot move", t => {
  const store = new BridgeStore(":memory:", { applications: [openCodeStorage(true)] });
  t.after(() => store.close());
  store.receiveInput(input);
  openCodeJournal(store)!.bind(initial);
  assert.equal(store.currentInput(input), false);
  const b = store.ensureBinding(legacy);
  store.setChat(b.id, peerId + 1, 6);
  const other = { ...input, peerId: peerId + 1 };
  store.receiveInput(other);
  assert.equal(store.currentInput(other), true);
  store.stopStreaming(b.id);
  store.setAttached(b.id, true);
  assert.equal(store.currentInput(other), false);
});

test("a malformed optional session does not disable Codex startup, ingress or history recovery", t => {
  const file = join(mkdtempSync(join(tmpdir(), "oc-")), "bridge.sqlite");
  const before = new BridgeStore(file, { applications: [openCodeStorage(true)] });
  const codex = before.ensureBinding(legacy);
  before.setChat(codex.id, peerId + 1, 6);
  const oc = openCodeJournal(before)!.bind(initial);
  before.close();
  const sql = new Database(file);
  sql.prepare("UPDATE opencode_sessions SET destination='corrupt' WHERE binding_id=?").run(oc.id);
  sql.close();
  const store = new BridgeStore(file, { applications: [openCodeStorage(true)] });
  t.after(() => store.close());
  store.recover();
  assert.deepEqual(store.gatewayPeers().map(p => p.id), [codex.id]);
  assert.equal(store.gatewayPeerCurrent(oc.id, peerId), false);
  assert.equal(store.receiveInput({ ...input, peerId: peerId + 1 }), true);
  assert.throws(() => store.receiveInput(input));
  assert.equal(store.hasInput(id), false);
  assert.equal(store.byPeer(peerId), null);
});

test("an unreadable optional session table cannot block Codex restart and fail over into a Codex chat", t => {
  const file = join(mkdtempSync(join(tmpdir(), "oc-")), "store.sqlite");
  const before = new BridgeStore(file, { applications: [openCodeStorage(true)] });
  const codex = before.ensureBinding(legacy);
  before.setChat(codex.id, peerId + 1, 6);
  openCodeJournal(before)!.bind(initial);
  before.close();
  const sqlite = new Database(file);
  sqlite.exec("ALTER TABLE opencode_sessions RENAME TO unreadable_pilot_fixture");
  sqlite.close();
  const store = new BridgeStore(file, { applications: [openCodeStorage(true)] });
  t.after(() => store.close());
  store.recover();
  assert.deepEqual(store.gatewayPeers().map(entry => entry.id), [codex.id]);
  assert.throws(() => store.receiveInput(input));
  assert.equal(store.hasInput(id), false);
  assert.equal(store.receiveInput({ ...input, peerId: peerId + 1 }), true);
});
