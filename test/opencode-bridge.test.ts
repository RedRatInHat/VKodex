import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { mkdtempSync } from "node:fs";
import { VK } from "vk-io";
import { DesktopVkGateway } from "../src/platforms/vk/desktop-gateway.js";
import { loadDesktopBridgeConfig } from "../src/bridge/config.js";
import { BridgeStore } from "../src/bridge/store.js";
import type { BridgeChat, BridgeInput, View } from "../src/bridge/contracts.js";
import { TaskManager } from "../src/bridge/manager.js";
import { AccessGate, DeliveryWorker } from "../src/bridge/delivery.js";
import type { CodexTasks } from "../src/core/codex-tasks.js";
import { OpenCodeRouter } from "../src/opencode/router.js";
import { OpenCodeSession, prepareText, type SessionClient, type TextInput } from "../src/opencode/session.js";

const access = { ownerId: 42, groupId: 101 };
const peer = 2_000_000_005;
const target = { directory: process.cwd(), sessionID: "ses_Pilot", projectID: "project", version: "1.18.21" };
const sessionID = target.sessionID;
const selection = { model: { providerID: "qa", modelID: "small" }, agent: "plan" };
function initial() {
  return { info: { id: "msg_control", sessionID, role: "user", ...selection }, parts: [] };
}
function answer(id: string, text: string) {
  return { info: { sessionID, id, role: "assistant", finish: "stop", time: { completed: 10 } },
    parts: [{ id: "prt_" + id, messageID: id, sessionID, type: "text", text, time: { end: 6 } }] };
}
function admitted(body: TextInput) {
  const id = body.messageID;
  return { info: { id, sessionID, role: "user", ...selection },
    parts: [{ ...body.parts[0], sessionID, messageID: id }] };
}

async function scenario(t: { after(fn: () => void): void }) {
  const file = join(mkdtempSync(join(tmpdir(), "pilot-")), "journal.db");
  const messages: unknown[] = [initial(), answer("msg_before", "do not deliver")];
  const inputs: TextInput[] = [];
  const vk: { peerId: number; randomId: number; view: View }[] = [];
  const flags = { record: true, loseVK: false, offline: false, allowed: true, dropReceipt: false };
  let clock = Date.now();
  const sdk: SessionClient = {
    get: async () => ({ data: { ...target, id: sessionID } }), status: async () => ({ data: {} }),
    messages: async () => ({ data: messages }),
    promptAsync: async ({ body }) => {
      inputs.push(body);
      if (flags.record) {
        messages.push(admitted(body), answer("msg_final_" + inputs.length, "Ответ " + inputs.length));
      }
      return { response: { status: 204 } };
    },
  };
  const chat = {
    pilotMembers: async () => flags.allowed ? [42, -101] : [42, -101, 3],
    pilotFloor: async () => 7,
    send: async (peerId: number, view: View, randomId: number) => {
      vk.push({ peerId, randomId, view });
      if (flags.loseVK) throw Error("lost response");
      return { peerId, conversationMessageId: vk.length + 7 };
    },
    sendChecked: async (peerId: number, view: View, id: number, authorize: () => Promise<void>) => {
      await authorize();
      return chat.send(peerId, view, id);
    },
    findSent: async (peerId: number, view: View, id: number) => {
      const at = vk.findIndex(m => m.randomId === id && m.peerId === peerId && m.view.text === view.text);
      return at < 0 || flags.dropReceipt ? null : { peerId, conversationMessageId: at + 8 };
    },
  };
  const source = randomUUID();
  const boot = () => {
    const store = new BridgeStore(file, { openCode: true });
    store.recover();
    const session = new OpenCodeSession(sdk, target);
    const link = { epoch: randomUUID(), attach: session.attach.bind(session), read: session.read.bind(session),
      submit: (body: TextInput) => session.submit(body, () => true), close: () => {} };
    const gateway = chat as unknown as BridgeChat;
    const router = new OpenCodeRouter(access, store, gateway, { source, target, peerId: peer,
      connection: () => flags.offline ? undefined : link }, () => clock);
    const gate = new AccessGate(access, store);
    const desktop = new Proxy({} as CodexTasks, { get(_, method) { throw Error("Unexpected Codex call " + String(method)); } });
    const manager = new TaskManager(access, desktop, gateway, store, gate, undefined, undefined, undefined,
      undefined, undefined, undefined, undefined, undefined, router);
    const worker = new DeliveryWorker(gateway, store, gate, 0, () => clock, 100, router);
    return { store, router, worker, manager };
  };
  let state = boot();
  t.after(() => state.store.close());
  const send = async (id: number, text: string, changes: Partial<BridgeInput> = {}) =>
    state.manager.handle({ peerId: peer, senderId: 42, eventId: "message:" + id, text, ...changes });
  await send(1, "/opencode", { peerId: 42 });
  await state.worker.flush();
  const button = vk.at(-1)?.view.buttons?.[0];
  assert.ok(button);
  await send(2, "", { peerId: 42, eventId: "callback:bind", action: button.action });
  await state.worker.flush();
  assert.equal(state.store.openCode!.bindings().length, 1);
  assert.equal(state.store.bindings().length, 0);
  return { get state() { return state; }, send, vk, inputs, messages, flags, jump(ms = 60000) { clock += ms; },
    reboot() { state.store.close(); state = boot(); } };
}

test("one gateway isolates OpenCode, deduplicates by event and never merges two long identical prompts", async t => {
  const s = await scenario(t);
  await s.send(7, "before");
  const text = "ж".repeat(3100);
  await Promise.all([s.send(9, text), s.send(9, text), s.send(10, text)]);
  assert.deepEqual(s.inputs.map(i => i.parts[0].text), [text, text]);
  assert.notEqual(s.inputs[0]!.messageID, s.inputs[1]!.messageID);
  s.reboot();
  await s.state.router.sync();
  await s.send(9, text);
  await s.state.worker.flush();
  await s.state.router.sync();
  await s.state.worker.flush();
  assert.equal(s.inputs.length, 2);
  assert.deepEqual(s.vk.filter(m => m.peerId === peer && m.view.text.startsWith("Ответ")).map(m => m.view.text), ["Ответ 1", "Ответ 2"]);
  assert.equal(s.vk.some(m => m.view.text.includes("do not deliver")), false);
});

test("204 is uncertain across restart, another request is refused, a late exact match unblocks only its own operation", async t => {
  const s = await scenario(t);
  s.flags.record = false;
  await s.send(9, "first");
  s.reboot();
  await s.state.router.sync();
  await s.send(10, "blocked");
  assert.equal(s.inputs.length, 1);
  s.messages.push(admitted(s.inputs[0]!));
  await s.state.router.sync();
  s.flags.record = true;
  await s.send(10, "blocked");
  await s.send(11, "second");
  assert.deepEqual(s.inputs.map(i => i.parts[0].text), ["first", "second"]);
});

test("changed members, attachments and unsupported commands cannot leak into either provider", async t => {
  const s = await scenario(t);
  await s.send(9, "bad sender", { senderId: 71 });
  await s.send(10, "file", { hasAttachments: true });
  await s.send(11, "/stop");
  await s.send(12, "/future");
  s.flags.allowed = false;
  await s.send(13, "wrong group");
  assert.equal(s.inputs.length, 0);
  const count = s.vk.length;
  await s.state.worker.flush();
  assert.equal(s.vk.slice(count).some(m => m.peerId === peer), false);
});

test("VK accepted a final but lost its acknowledgment, restart checks the receipt instead of resending", async t => {
  const s = await scenario(t);
  await s.send(8, "test");
  s.flags.loseVK = true;
  s.flags.dropReceipt = true;
  await s.state.worker.flush();
  s.reboot();
  s.jump();
  await s.state.worker.flush();
  s.flags.dropReceipt = false;
  s.flags.loseVK = false;
  s.jump();
  await s.state.worker.flush();
  assert.equal(s.vk.filter(m => m.view.text === "Ответ 1").length, 1);
  assert.equal(s.state.store.pendingDeliveries().some(d => d.view.text === "Ответ 1"), false);
});

test("owner-only warning and guarded release preserve the old ID, reject stale controls and signal late proof once", async t => {
  const s = await scenario(t);
  s.flags.record = false;
  await s.send(9, "first");
  await s.state.worker.flush();
  const warning = s.vk.flatMap(m => m.view.buttons ?? []).find(b => b.label.startsWith("Закрыть"))!;
  assert.ok(warning);
  const click = async (action: string, key: string, peerId = 42, senderId = 42) => {
    await s.send(0, "", { peerId, senderId, eventId: "callback:" + key, action });
    await s.state.worker.flush();
  };
  await click(warning.action, "warn");
  const confirm = s.vk.at(-1)!.view.buttons![0]!;
  assert.match(s.vk.at(-1)!.view.text, /может выполнить/);
  await click(confirm.action, "too-early");
  s.jump();
  await click(confirm.action, "wrong", peer);
  await click(confirm.action, "outsider", 42, 99);
  await s.send(10, "while blocked");
  assert.equal(s.inputs.length, 1);
  s.reboot();
  await click(confirm.action, "confirm");
  await s.send(11, "second");
  assert.equal(s.inputs.length, 2);
  await click(confirm.action, "stale");
  s.messages.push(admitted(s.inputs[0]!));
  await s.state.router.sync();
  s.reboot();
  await s.state.router.sync();
  await s.send(12, "still blocked");
  await s.state.worker.flush();
  assert.equal(s.vk.filter(m => m.peerId === 42 && m.view.text.includes("ранее закрытого")).length, 1);
  assert.equal(s.inputs.length, 2);
  s.messages.push(admitted(s.inputs[1]!));
  await s.state.router.sync();
  await s.send(9, "first");
  await s.send(13, "third");
  assert.deepEqual(s.inputs.map(i => i.parts[0].text), ["first", "second", "third"]);
});

test("manual finals are redacted before splitting, ordered after failed VK receipt and delivered without notifications", async t => {
  const s = await scenario(t);
  const long = "x".repeat(3499) + "🎯" + "y".repeat(2000);
  s.messages.push(answer("msg_long", long), answer("msg_block", "z".repeat(3499) + "password=placeholder"));
  await s.state.router.sync();
  s.flags.loseVK = true;
  s.flags.dropReceipt = true;
  await s.state.worker.flush();
  assert.equal(s.vk.at(-1)?.view.text, "x".repeat(3499));
  s.flags.loseVK = false;
  s.flags.dropReceipt = false;
  s.jump();
  await s.state.worker.flush();
  assert.equal(s.vk.slice(-3, -1).map(m => m.view.text).join(""), long);
  assert.equal(s.vk.some(m => m.view.text.includes("zzz") || m.view.text.includes("placeholder")), false);
  assert.match(s.vk.at(-1)!.view.text, /оставлен/);
});

test("cannot lose or import a stale request across disabled connection and history gap", async t => {
  const s = await scenario(t);
  s.flags.offline = true;
  await s.send(9, "unavailable");
  s.flags.offline = false;
  await s.send(9, "unavailable");
  await s.send(10, "ok");
  s.reboot();
  s.messages.pop();
  await s.state.router.sync();
  await s.send(11, "unsafe");
  assert.deepEqual(s.inputs.map(x => x.parts[0].text), ["ok"]);
  assert.equal(s.state.router.health().state, "degraded");
});


test("crash before dispatch reuses prepared IDs, crash after dispatch only reconciles, including startup replay", async t => {
  const s = await scenario(t);
  function crash(id: number, dispatching: boolean) {
    const store = s.state.store;
    const event = { peerId: peer, senderId: 42, text: "crash " + id, eventId: "message:" + id };
    const key = JSON.stringify([peer, event.eventId]);
    const journal = store.openCode!;
    store.receiveInput(event);
    store.claimInput(key);
    store.markInputPreparing([key]);
    const op = journal.prepare(key, journal.receipt(key)!, prepareText(event.text, selection));
    if (dispatching) {
      store.markInputSending([key]);
      journal.move(op, "dispatching", { epoch: randomUUID(), until: Date.now() + 20_000 });
    }
    s.reboot();
    s.state.manager.recoverInputs();
    return op;
  }
  const safe = crash(8, false);
  await s.state.manager.idle();
  assert.equal(s.inputs[0]?.messageID, safe.input.messageID);
  const ambiguous = crash(9, true);
  await s.state.manager.idle();
  await s.state.router.sync();
  assert.equal(s.state.store.openCode!.operation(ambiguous.id)?.state, "still_unknown");
  await s.send(10, "blocked");
  s.messages.push(admitted(ambiguous.input));
  await s.state.router.sync();
  assert.equal(s.state.store.openCode!.operation(ambiguous.id)?.state, "recorded");
  assert.equal(s.inputs.length, 1);
  assert.equal(s.state.store.inputState(ambiguous.key), "done");
});

test("an event received during uncertainty remains refused after late confirmation before replay", async t => {
  const s = await scenario(t);
  s.flags.record = false;
  await s.send(8, "uncertain");
  s.state.store.receiveInput({ peerId: peer, eventId: "message:9", text: "must not queue", senderId: 42 });
  s.messages.push(admitted(s.inputs[0]!));
  s.reboot();
  await s.state.router.sync();
  s.state.manager.recoverInputs();
  await s.state.manager.idle();
  assert.equal(s.inputs.length, 1);
  assert.equal(s.state.store.inputState(JSON.stringify([peer, "message:9"])), "done");
});

test("real VK event parser and history recovery share a single operation and ignore an untrusted sender", async t => {
  const s = await scenario(t);
  const vk = new VK({ token: "test-only" });
  const poll = t.mock.method(vk.updates, "startPolling", async () => {});
  t.mock.method(vk.updates, "stop", async () => {});
  const msg = (id: number, from: number, text: string) => ({
    peer_id: peer, from_id: from, conversation_message_id: id, id: 0, date: 123, text, out: 0, attachments: [],
  });
  const incoming = msg(8, 42, "one");
  const later = msg(9, 42, "one");
  const user = msg(10, 53, "other");
  t.mock.method(vk.api, "callWithRequest", async () => ({ count: 3, items: [later, user, incoming] }) as never);
  const config = loadDesktopBridgeConfig({ VK_GROUP_TOKEN: "test-only", VK_GROUP_ID: "101", VK_OWNER_ID: "42" });
  const gateway = new DesktopVkGateway(config, vk, 0, undefined, async () => "QA");
  t.after(() => gateway.stop());
  const { manager, store } = s.state;
  await gateway.start(e => manager.handle(e), store);
  const update = { type: "message_new", group_id: 101, event_id: "lp", v: "5.199",
    object: { message: incoming, client_info: {} } };
  await vk.updates.handleWebhookUpdate(update);
  gateway.startReconciliation(store);
  await vk.updates.handleWebhookUpdate(update);
  for (let i = 0; i < 100 && store.getValue("vk-inbound-cursor:" + peer) !== 10; ++i)
    await new Promise(resolve => setTimeout(resolve, 5));
  await manager.idle();
  assert.equal(store.getValue("vk-inbound-cursor:" + peer), 10);
  assert.equal(poll.mock.callCount(), 1);
  assert.deepEqual(s.inputs.map(a => a.parts[0].text), ["one", "one"]);
  assert.equal(store.inputSettled(JSON.stringify([peer, "message:10"])), true);
});

test("VK readback needs the exact sender, peer, text and random_id; permission checked in the write slot", async t => {
  const vk = new VK({ token: "test-only" });
  const config = loadDesktopBridgeConfig({ VK_GROUP_TOKEN: "test-only", VK_GROUP_ID: "101", VK_OWNER_ID: "42" });
  const gateway = new DesktopVkGateway(config, vk, 0);
  const receipt = { peer_id: peer, from_id: -101, random_id: 122, text: "marker", conversation_message_id: 350 };
  let data: unknown;
  let calls = 0;
  t.mock.method(vk.api, "callWithRequest", async () => { calls++; return data as never; });
  const view = { text: receipt.text };
  await assert.rejects(gateway.sendChecked(peer, view, 122, async () => { throw Error("membership changed"); }));
  assert.equal(calls, 0);
  data = { count: 2, items: [{ member_id: 42 }, { member_id: -101 }] };
  assert.deepEqual(await gateway.pilotMembers(peer), [42, -101]);
  data = { count: 3, items: [{ member_id: 42 }, { member_id: -101 }] };
  assert.deepEqual(await gateway.pilotMembers(peer), []);
  for (const mismatch of [{ from_id: 42 }, { peer_id: peer + 1 }, { random_id: 12 }, { text: "wrong" }]) {
    data = { items: [{ ...receipt, ...mismatch }] };
    assert.equal(await gateway.findSent(peer, view, 122), null);
  }
  data = { items: [receipt, receipt] };
  assert.equal(await gateway.findSent(peer, view, 122), null);
  data = { items: [receipt] };
  assert.deepEqual(await gateway.findSent(peer, view, 122), { peerId: peer, conversationMessageId: 350 });
  assert.equal(await gateway.pilotFloor(peer), 350);
});

test("a private manager warning with a lost VK acknowledgment cannot be retried blindly", async t => {
  const s = await scenario(t);
  s.flags.record = false;
  await s.send(8, "uncertain");
  s.flags.loseVK = true;
  s.flags.dropReceipt = true;
  await s.state.worker.flush();
  s.reboot();
  await s.state.worker.flush();
  s.jump();
  s.flags.loseVK = false;
  s.flags.dropReceipt = false;
  await s.state.worker.flush();
  const alerts = s.vk.filter(m => m.peerId === 42 && m.view.text.includes("не подтверждена"));
  assert.equal(alerts.length, 1);
  assert.equal(s.state.store.pendingDeliveries().length, 0);
});
