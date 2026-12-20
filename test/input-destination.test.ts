import { openCodeStorage } from "../src/opencode/journal.js";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { VK } from "vk-io";
import { loadDesktopBridgeConfig } from "../src/bridge/config.js";
import { DesktopVkGateway } from "../src/platforms/vk/desktop-gateway.js";
import type { BridgeChat, BridgeInput } from "../src/bridge/contracts.js";
import { AccessGate } from "../src/bridge/delivery.js";
import type { TaskFiles } from "../src/bridge/files.js";
import { TaskManager } from "../src/bridge/manager.js";
import { BridgeStore } from "../src/bridge/store.js";
import { pendingRoutePrefix, type InputReceipt } from "../src/bridge/input-route.js";
import type { CodexTasks, SubmitTaskRequest, TaskRef } from "../src/core/codex-tasks.js";

const access = { ownerId: 42, groupId: 101 };
const peerId = 2_000_000_330;
const task = { hostId: "local", sourceId: "vscode", threadId: "one", updatedAt: 1, title: "test", workspace: process.cwd() };
const input: BridgeInput = { eventId: "message:18", text: "original", peerId, senderId: access.ownerId };
const key = JSON.stringify([peerId, input.eventId]);

function fixture(t: TestContext, openCode = false, file = ":memory:") {
  const store = new BridgeStore(file, { applications: [openCodeStorage(openCode)] });
  t.after(() => store.close());
  const gate = new AccessGate(access, store);
  const attempts: string[] = [];
  const desktop = {
    capabilities: { interruptTurn: true },
    async interrupt(target: TaskRef) { attempts.push("stop " + target.threadId); },
    async submit(request: SubmitTaskRequest) {
      await request.beforeSend?.();
      attempts.push(request.task.threadId + " " + request.text);
    },
  } as unknown as CodexTasks;
  const manager = new TaskManager(access, desktop, {} as BridgeChat, store, gate);
  return { store, gate, attempts, manager };
}

function attach(store: BridgeStore) {
  const binding = store.ensureBinding(task);
  store.setChat(binding.id, peerId, 330);
  return binding;
}

function replace(store: BridgeStore) {
  const previous = store.byPeer(peerId)!;
  store.setChat(previous.id, peerId + 1, 331);
  const other = store.ensureBinding({ ...task, threadId: "two" });
  store.setChat(other.id, peerId, 330);
}

test("a pending VK duplicate cannot replace the originally stored sender or prompt without OpenCode", async t => {
  const { store, manager, attempts } = fixture(t);
  attach(store);
  store.receiveInput(input);
  await manager.handle({ ...input, text: "replacement", senderId: 63 });
  assert.deepEqual(attempts, ["one original"]);
});

test("VK input saved before linking a conversation cannot start the subsequently attached Codex chat", async t => {
  const { store, manager, attempts } = fixture(t);
  store.receiveInput(input);
  attach(store);
  await manager.handle(input);
  assert.deepEqual(attempts, []);
  assert.equal(store.inputState(key), "done");
});

test("a split VK prompt cannot cross a stopped and reattached Codex stream", async t => {
  const { store, manager, attempts } = fixture(t);
  const b = attach(store);
  const first = manager.handle({ ...input, text: "x".repeat(3000) });
  store.stopStreaming(b.id);
  store.setAttached(b.id, true);
  const last = manager.handle({ ...input, eventId: "message:19" });
  await manager.idle();
  await Promise.all([first, last]);
  assert.equal(attempts.length, 0);
  assert.equal(store.inputState(key), "done");
  assert.equal(store.inputState(JSON.stringify([peerId, "message:19"])), "done");
});

for (const openCode of [false, true]) {
  test("recovery does not redirect queued Codex input on a new binding, OpenCode=" + openCode, async t => {
    const file = join(mkdtempSync(join(tmpdir(), "vk-input-")), "bridge.sqlite");
    const before = new BridgeStore(file);
    try {
      attach(before);
      before.receiveInput(input);
      replace(before);
    } finally { before.close(); }
    const { store, manager, attempts } = fixture(t, openCode, file);
    store.recover();
    manager.recoverInputs();
    await manager.idle();
    await manager.handle(input);
    assert.deepEqual(attempts, []);
    assert.equal(store.inputState(key), "done");
    assert.equal(store.pendingDeliveries().length, 1);
    assert.equal(store.pendingDeliveries()[0]!.peerId, access.ownerId);
    await manager.handle({ ...input, eventId: "message:19" });
    assert.deepEqual(attempts, ["two original"]);
  });

  test("a binding replacement during the first access check cannot redirect /stop, OpenCode=" + openCode, async t => {
    const { store, gate, manager, attempts } = fixture(t, openCode);
    attach(store);
    gate.check = async () => { replace(store); return true; };
    await manager.handle({ ...input, text: "/stop" });
    assert.deepEqual(attempts, []);
    assert.equal(store.inputState(key), "done");
  });
}

for (const openCode of [false, true]) {
  test("one pre-dispatch input keeps its body and original destination across restart, OpenCode=" + openCode, async t => {
    const file = join(mkdtempSync(join(tmpdir(), "vk-pending-")), "bridge.sqlite");
    const before = new BridgeStore(file);
    let saved;
    try {
      const binding = attach(before);
      before.receiveInput(input);
      saved = before.getValue<InputReceipt>(pendingRoutePrefix + key);
      assert.equal(saved?.bindingId, binding.id);
      assert.equal(saved?.provider, "codex");
      assert.equal(before.claimInput(key), true);
      before.markInputPreparing([key]);
      assert.equal(before["db"].prepare("SELECT 1 FROM sqlite_schema WHERE name='bridge_input_routes'").get(), undefined);
    } finally { before.close(); }
    const { store, manager, attempts } = fixture(t, openCode, file);
    store.recover();
    if (openCode) assert.deepEqual(store.inputReceipt(key), saved);
    else assert.deepEqual(store.getValue(pendingRoutePrefix + key), saved);
    manager.recoverInputs();
    await manager.idle();
    assert.deepEqual(attempts, ["one original"]);
    assert.equal(store.inputState(key), "done");
    assert.equal(store.getValue(pendingRoutePrefix + key), null);
    if (openCode) assert.deepEqual(store.inputReceipt(key), saved);
    store.recover();
    manager.recoverInputs();
    await manager.handle(input);
    await manager.idle();
    assert.deepEqual(attempts, ["one original"]);
  });
}

test("recovery never resends a dispatched Codex input and retires its temporary route", async t => {
  const { store, manager, attempts } = fixture(t);
  const b = attach(store);
  store.receiveInput(input);
  store.claimInput(key);
  store.markInputPreparing([key]);
  store.beginPromptDispatch("dispatched", b, [key], b.id);
  store.recover();
  assert.equal(store.inputState(key), "uncertain");
  assert.equal(store.getValue(pendingRoutePrefix + key), null);
  assert.equal(store.operationState("dispatched"), "uncertain");
  manager.recoverInputs();
  await manager.handle(input);
  await manager.idle();
  assert.deepEqual(attempts, []);
});

test("an unresolved dispatch keeps its stream identity through a Codex-only restart and provider migration", t => {
  const file = join(mkdtempSync(join(tmpdir(), "vkodex-prompt-stream-")), "state.sqlite");
  const before = new BridgeStore(file);
  try {
    const b = attach(before);
    before.receiveInput(input);
    before.claimInput(key);
    before.markInputPreparing([key]);
    before.beginPromptDispatch("dispatched", b, [key], b.id);
    before.settlePromptDispatch("dispatched", "uncertain");
    assert.equal(before.inputReceipt(key), null);
  } finally { before.close(); }
  const { store } = fixture(t, true, file);
  store.recover();
  const b = store.byPeer(peerId)!;
  assert.equal(store.matchesPromptStream("dispatched", key, b), true);
  assert.match(store.getValue<string>("prompt-stream:dispatched")!, /^[a-f0-9]{64}$/u);
  store.setChat(b.id, peerId + 1, 331);
  assert.equal(store.matchesPromptStream("dispatched", key, store.getBinding(b.id)!), false);
  store.setChat(b.id, peerId, 330);
  store.stopStreaming(b.id);
  store.setAttached(b.id, true);
  assert.equal(store.matchesPromptStream("dispatched", key, store.getBinding(b.id)!), false);
  store.settlePromptDispatch("dispatched", "rejected");
  assert.equal(store.getValue("prompt-stream:dispatched"), null);
});

test("older unresolved dispatches still check the original durable VK receipt when available", t => {
  const { store } = fixture(t, true);
  const b = attach(store);
  store.receiveInput(input);
  store.claimInput(key);
  store.recordOperation("older", b, key, b.id);
  store.settlePromptDispatch("older", "uncertain");
  assert.ok(store.inputReceipt(key));
  assert.ok(store.matchesPromptStream("older", key, store.getBinding(b.id)!));
  store.stopStreaming(b.id);
  store.setAttached(b.id, true);
  assert.equal(store.matchesPromptStream("older", key, store.getBinding(b.id)!), false);
});

test("a detached Codex receipt cannot authorize a prompt on reattachment", async t => {
  const { store, manager, attempts } = fixture(t);
  const b = attach(store);
  store.stopStreaming(b.id);
  store.receiveInput(input);
  store.setAttached(b.id, true);
  await manager.handle(input);
  assert.deepEqual(attempts, []);
  assert.equal(store.inputState(key), "done");
});

test("replacing an address during local file preparation cannot start a dispatch or abandon prepared files", async t => {
  const { store, gate } = fixture(t);
  const binding = attach(store);
  const calls: string[] = [];
  const files = {
    async prepare() { replace(store); return { inputFiles: [], outboxDir: "fixture" }; },
    finish(id: string, _operation: string, state: string) { calls.push(id + ":" + state); },
  } as unknown as TaskFiles;
  const desktop = { async submit() { calls.push("submit"); } } as unknown as CodexTasks;
  const manager = new TaskManager(access, desktop, {} as BridgeChat, store, gate, files);
  await manager.handle(input);
  assert.deepEqual(calls, [binding.id + ":rejected"]);
  assert.equal(store.inputState(key), "done");
  assert.equal(store.pendingDeliveries()[0]?.peerId, access.ownerId);
  assert.equal(store["db"].prepare("SELECT 1 FROM bridge_operations").get(), undefined);
});

test("an old pending inbox entry without a provable destination is declined once in private", async t => {
  const { store, manager, attempts } = fixture(t);
  store["db"].prepare("INSERT INTO bridge_inbox(id,state,payload) VALUES (?, 'received', ?)").run(key, JSON.stringify(input));
  attach(store);
  store.recover();
  manager.recoverInputs();
  await manager.idle();
  await manager.handle(input);
  assert.deepEqual(attempts, []);
  assert.equal(store.pendingDeliveries().length, 1);
  assert.equal(store.pendingDeliveries()[0]?.peerId, access.ownerId);
  assert.doesNotMatch(store.pendingDeliveries()[0]!.view.text, /original/u);
});

test("a corrupt stream revision blocks only the affected Codex destination", async t => {
  const { store, manager, attempts } = fixture(t);
  const broken = attach(store);
  store.setValue("stream-generation:" + broken.id, -1);
  const other = store.ensureBinding({ ...task, threadId: "two" });
  store.setChat(other.id, peerId + 1, 331);
  await manager.handle(input);
  await manager.handle({ ...input, peerId: peerId + 1 });
  assert.equal(store.inputState(key), "done");
  assert.deepEqual(attempts, ["two original"]);
});

test("an ingress receipt cannot reserve a different event, peer or sender", t => {
  const { store } = fixture(t);
  attach(store);
  const ingress = store.prepareIngress(input);
  for (const change of [{ eventId: "message:19" }, { peerId: peerId + 1 }, { senderId: 77 }]) {
    const other = { ...input, ...change };
    assert.throws(() => store.receiveInput(other, Date.now(), ingress), /Mismatched/u);
    assert.equal(store.inputState(JSON.stringify([other.peerId, other.eventId])), null);
  }
  assert.equal(store.receiveInput(input, Date.now(), ingress), true);
  assert.deepEqual(store.originalInput(input), input);
});

for (const event of ["message", "button"]) {
  test("a live VK " + event + " retains its original peer destination while awaiting VK", async t => {
    const { store, manager, attempts } = fixture(t, true);
    const initial = attach(store);
    const vk = new VK({ token: "unit-only" });
    t.mock.method(vk.updates, "startPolling", async () => {});
    t.mock.method(vk.updates, "stop", async () => {});
    let changed = false;
    const rebind = () => { if (!changed) { replace(store); changed = true; } };
    t.mock.method(vk.api, "callWithRequest", async () => { if (event === "button") rebind(); return 1; });
    const config = loadDesktopBridgeConfig({ VK_GROUP_TOKEN: "unit-only", VK_GROUP_ID: "101", VK_OWNER_ID: "42" });
    const gateway = new DesktopVkGateway(config, vk, 0, undefined, async () => { rebind(); return "Owner"; });
    await gateway.start((received, source) => manager.handle(received, source), store);
    try {
      const emit = () => vk.updates.handleWebhookUpdate(event === "message" ? {
        type: "message_new", group_id: 101, event_id: "vk-18", v: "5.199", object: { client_info: {}, message: {
          peer_id: peerId, from_id: 42, conversation_message_id: 18, id: 0, text: input.text,
          date: Math.floor(Date.now() / 1000), out: 0, attachments: [],
        } },
      } : {
        type: "message_event", group_id: 101, event_id: "vk-18", v: "5.199", object: {
          user_id: 42, peer_id: peerId, event_id: "vk-18", conversation_message_id: 18, payload: { action: "menu" },
        },
      });
      await emit();
      await emit();
      await manager.idle();
      const id = event === "message" ? key : JSON.stringify([peerId, "callback:vk-18"]);
      assert.equal(changed, true);
      assert.equal(store.inputReceipt(id)?.bindingId, initial.id);
      assert.deepEqual(attempts, []);
      assert.equal(store.inputState(id), "done");
      assert.deepEqual(store.pendingDeliveries().map(d => d.peerId), [access.ownerId]);
    } finally { await gateway.stop(); }
  });
}
