import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { VK } from "vk-io";
import { migrateBindingProviders } from "../src/bridge/application-schema.js";
import { loadDesktopBridgeConfig } from "../src/bridge/config.js";
import type { HistoryAccess } from "../src/bridge/contracts.js";
import { BridgeStore } from "../src/bridge/store.js";
import { DesktopVkGateway } from "../src/platforms/vk/desktop-gateway.js";

const peer = 2_000_000_321;
const cursor = "vk-inbound-cursor:" + peer;
const payload = { peer_id: peer, from_id: 42, conversation_message_id: 8, id: 0, text: "fixture",
  date: Math.floor(Date.now() / 1000) - 30, out: 0, attachments: [] };

async function checkHistory(t: TestContext, change: "none" | "access" | "generation" | "checkpoint") {
  const application = change === "none" || change === "access";
  const store = new BridgeStore(":memory:", { openCode: application });
  t.after(() => store.close());
  if (application) {
    const db = store["db"];
    migrateBindingProviders(db, "applications");
    db.prepare(`INSERT INTO bridge_bindings(id, provider, host_id, source_id, thread_id, title, peer_id, attached)
      VALUES ('test', 'lab', '@lab', 'folder', 'session', 'Fixture', ?, 0)`).run(peer);
  } else {
    const task = store.ensureBinding({ hostId: "local", sourceId: "folder", threadId: "session",
      title: "Fixture", updatedAt: 1, workspace: process.cwd() });
    store.setChat(task.id, peer, 321);
  }
  store.setValue(cursor, 7);
  let revision = "v1";
  const policy: HistoryAccess = {
    historyRevision: (provider, address) => provider === "lab" && address.id === "test" ? revision : undefined,
  };
  const vk = new VK({ token: "test-only" });
  const poll = t.mock.method(vk.updates, "startPolling", async () => {});
  t.mock.method(vk.updates, "stop", async () => {});
  const read = t.mock.method(vk.api, "callWithRequest", async () => {
    if (change === "access") revision = "v2";
    return { count: 1, items: [payload] } as never;
  });
  const config = loadDesktopBridgeConfig({ VK_GROUP_TOKEN: "test-only", VK_GROUP_ID: "101", VK_OWNER_ID: "42" });
  const rotate = () => {
    const id = store.byPeer(peer)!.id;
    store.stopStreaming(id);
    store.setAttached(id, true);
    store.setValue(cursor, 81);
  };
  const gateway = new DesktopVkGateway(config, vk, 0, undefined, async () => {
    if (change === "generation") rotate();
    return "Tester";
  });
  const captured: string[] = [];
  await gateway.start(async (input, ingress) => {
    if (!store.receiveInput(input, Date.now(), ingress)) return;
    const key = JSON.stringify([peer, input.eventId]);
    if (!store.claimInput(key)) return;
    captured.push(input.eventId);
    store.finishInput(key);
    if (change === "checkpoint") rotate();
  }, store);
  try {
    gateway.startReconciliation(store, policy);
    for (let i = 0; i < 100 && gateway["reconcileBusy"]; i++) await delay(5);
    assert.equal(gateway["reconcileBusy"], false);
    assert.equal(gateway["reconcileError"], false);
    assert.equal(read.mock.callCount(), 1);
    if (change === "none") {
      assert.deepEqual(captured, ["message:8"]);
      await vk.updates.handleWebhookUpdate({ type: "message_new", group_id: 101, event_id: "poll-8",
        v: "5.199", object: { message: payload, client_info: {} } });
    }
    assert.equal(poll.mock.callCount(), 1);
    return { captured, cursor: store.getValue<number>(cursor) };
  } finally { await gateway.stop(); }
}

test("registered history and a duplicate live event yield one inbox item", async t => {
  assert.deepEqual(await checkHistory(t, "none"), { captured: ["message:8"], cursor: 8 });
});

test("a new application admission during VK history lookup invalidates the entire result", async t => {
  assert.deepEqual(await checkHistory(t, "access"), { captured: [], cursor: 7 });
});

test("a Codex generation change during sender lookup cannot redirect the recovered prompt", async t => {
  assert.deepEqual(await checkHistory(t, "generation"), { captured: [], cursor: 81 });
});

test("a completed old handler cannot rewind the new generation's VK cursor", async t => {
  assert.deepEqual(await checkHistory(t, "checkpoint"), { captured: ["message:8"], cursor: 81 });
});
