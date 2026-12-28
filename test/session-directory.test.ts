import { strict as assert } from "node:assert";
import { test, type TestContext } from "node:test";
import { applicationStore } from "../src/bridge/application-store.js";
import { BridgeStore } from "../src/bridge/store.js";
import { sessionCatalog } from "../src/bridge/session-catalog.js";
import type { SessionOperationRequest } from "../src/bridge/session-input.js";
import type { View } from "../src/bridge/contracts.js";
import type { ApplicationInputState } from "../src/bridge/input-route.js";
import { SessionDirectory, SessionLane, type ManagerNotices, type SessionEndpoint } from "../src/bridge/session-directory.js";

const access = { ownerId: 42, groupId: 83 };
const peerId = 2_000_000_010;
const picker = sessionCatalog({ prefix: "ui", name: "Lab", command: "/lab", newSession: true });
const drain = () => new Promise(resolve => setImmediate(resolve));
const key = (peer: number, id: string) => JSON.stringify([peer, id]);

function fixture(t: TestContext, admission: Omit<ApplicationInputState, "revision"> = {}) {
  let now = 110_000, revision = 1;
  const declined: number[] = [];
  // A durable journal can reserve a valid route for read-only navigation
  // while a previous result is pending. A missing dynamic grant cannot.
  const store = new BridgeStore(":memory:", { applications: [
    { key: "lab", ...(admission.blocked && { storage: { enabled: true, open: () => ({
      recover() {}, inputState: (_, preparing) => ({ revision, ...(preparing && admission) }),
      declineInactive(message) { declined.push(message.position); return true; },
    }) } }) }, { key: "other" },
  ] });
  t.after(() => store.close());
  const calls: string[] = [];
  const received: SessionOperationRequest[] = [];
  const replies: View[] = [];
  const scoped = applicationStore(store, "lab", access, () => true, () => true, "/lab", () => now);
  if (!admission.blocked) store.registerInputSource("lab", () => ({ ...admission, revision }));
  const session = (peer: number, source: string): SessionEndpoint => ({
    lane: new SessionLane(), code: source.repeat(16), destination: source, peerId: peer,
    source, offersCreation: false, exchanging: () => true, allowed: () => true,
    availableAction: () => true, card() { throw Error("not expected"); },
    ownsDelivery: d => d.peerId === peer,
    async sync() { calls.push("read " + source); },
    async manage(context) { calls.push(source + " message:" + context.position); },
    session(context) {
      return {
        floor: 1, client: "Lab Desktop",
        menu: { application: "Lab", prefix: "ui", models: true, compact: true },
        panel: async () => ({
          info: {
            client: "Lab Desktop", version: "1", status: "ready", input: "text", activity: "idle",
            manager: "/lab", report: () => "session report", delivery: () => "delivered",
          },
          live: { selectable: true, compact: () => calls.push("issued") },
        }),
        reply(view) { replies.push(view); },
        async execute(request) {
          assert.equal("senderId" in context.receipt, false);
          received.push(request);
          calls.push(source + " message:" + context.position);
        },
      };
    },
    async stop() { calls.push("stop " + source); },
    health: () => ({ name: "lab", state: "ok", detail: source }),
  });
  let notices!: ManagerNotices;
  function directory(...routes: SessionEndpoint[]) {
    return new SessionDirectory(access, scoped, {
      picker, sessions(manager) { notices = manager; return routes; }, inactive: ["unavailable"],
      destination: token => token === "ui:confirm" ? "a" : undefined,
    }, () => now);
  }
  const a = session(peerId, "a"), b = session(peerId + 1, "b");
  const binding = scoped.bind({ sourceId: "source", threadId: "task", peerId }, "fixture", 1);
  function input(n: number, manager = false) {
    const request = { eventId: "message:" + n, peerId: manager ? access.ownerId : peerId,
      senderId: access.ownerId, text: manager ? "/lab" : "prompt" };
    store.receiveInput(request);
    return [request, key(request.peerId, request.eventId)] as const;
  }
  // Navigation is published by the directory, independently of the
  // adapter's immutable replies. Inspect the actual persisted VK views.
  const panels = () => scoped.outbox.pending().filter(d => d.kind === "panel").map(d => d.view);
  return { a, b, calls, received, replies, panels, declined, store, scoped, directory, binding, input, rotate: () => ++revision,
    status: (id: string) => notices.deliveryStatus(id),
    advance: (delta: number) => { now += delta; } };
}

test("prompt admission agrees with the shared panel before calling a new adapter", async t => {
  const f = fixture(t);
  const original = f.a.session.bind(f.a);
  const d = f.directory(f.a);
  let n = 10;
  for (const [activity, input, choice, accepted] of [
    ["held", "text", undefined, false], ["idle", "desktop", undefined, false], ["busy", "text", undefined, false],
    ["idle", "control", undefined, false], ["waiting", "steer", undefined, false], ["idle", "text", "stale", false],
    ["idle", "text", undefined, true], ["busy", "steer", undefined, true],
  ] as const) {
    f.a.session = ctx => {
      const task = original(ctx)!;
      return { ...task, async panel(page) {
        const { info, live } = await task.panel(page);
        return { info: { ...info, activity, input, choice }, live };
      } };
    };
    const previous = f.received.length;
    await d.handle(...f.input(n++));
    assert.equal(f.received.length - previous, Number(accepted), activity + "/" + input);
  }
});

test("a running directory filters inactive messages before asking its journal and reports privately once", async t => {
  const f = fixture(t, { blocked: true, inactive: true });
  const directory = f.directory(f.a);
  const [edit, id] = f.input(7);
  await directory.handle({ ...edit, editOfMessageId: 3 }, id);
  const message = f.input(8);
  await directory.handle(...message);
  await directory.handle(...message);
  assert.deepEqual(f.declined, [8]);
  assert.deepEqual(f.received, []);
  const notices = f.store.pendingDeliveries();
  assert.deepEqual(notices.map(d => [d.peerId, d.view.text]), [[access.ownerId, "unavailable"]]);
  assert.equal(directory.accepts(notices[0]!), true);
});

test("a busy session coalesces notifications without starving another peer or losing a wakeup", async t => {
  const f = fixture(t);
  const d = f.directory(f.a, f.b);
  let release!: () => void;
  const blocked = new Promise<void>(resolve => { release = resolve; });
  f.a.sync = async () => { f.calls.push("read a"); await blocked; };
  d.tick();
  await drain();
  for (let n = 0; n < 500; n++) d.invalidate("a");
  d.tick(); d.tick();
  await drain();
  assert.deepEqual(f.calls, ["read a", "read b"]);
  release();
  await drain();
  d.tick(); d.tick();
  await drain();
  assert.deepEqual(f.calls, ["read a", "read b", "read a"]);
  f.advance(-100_000);
  d.tick();
  await drain();
  assert.equal(f.calls.at(-1), "read b");
  await d.stop();
  const count = f.calls.length;
  d.invalidate(); d.tick(); await d.sync();
  assert.equal(f.calls.length, count);
});

test("manager and conversation share a session writer and claim an event only once", async t => {
  const f = fixture(t);
  const d = f.directory(f.a);
  let release!: () => void;
  f.a.sync = () => new Promise<void>(resolve => { release = resolve; });
  d.tick();
  const chat = f.input(4), privateCommand = f.input(5, true);
  const done = Promise.all([d.handle(...chat), d.handle(...privateCommand), d.handle(...chat)]);
  await drain();
  assert.deepEqual(f.calls, []);
  release();
  await done;
  assert.deepEqual(f.calls, ["a message:4", "a message:5"]);
  assert.equal(f.store.inputState(chat[1]), "done");
  assert.equal(f.store.inputState(privateCommand[1]), "done");
  await d.stop();
});

test("private actions reject ambiguous VK messages before invoking the registered session", async t => {
  const f = fixture(t);
  const d = f.directory({ ...f.a, offersCreation: true });
  let n = 30;
  for (const extra of [{ replyToMessageId: 5 }, { editOfMessageId: 6 }, { hasAttachments: true },
    { pilotFileBatch: "private" }, { conversationTitle: "private" }]) {
    for (const text of ["/lab new", "/button ui:confirm"]) {
      const input = { eventId: "message:" + n++, peerId: access.ownerId, senderId: access.ownerId, text, ...extra };
      f.store.receiveInput(input);
      const id = key(input.peerId, input.eventId);
      await d.handle(input, id);
      assert.equal(f.store.inputState(id), "done");
    }
  }
  assert.deepEqual(f.calls, []);
  await d.stop();
});

test("the private manager passes only the selected operation for a button and its command", async t => {
  const f = fixture(t);
  const seen: unknown[] = [];
  const d = f.directory({ ...f.a, offersCreation: true, exchanging: () => false,
    async manage(context, request) {
      assert.ok(context.current());
      assert.equal("senderId" in context.receipt, false);
      assert.equal("text" in context, false);
      seen.push(JSON.parse(JSON.stringify(request)));
    },
  });
  let n = 40;
  for (const fields of [
    { text: "/lab" }, { text: "/lab " + f.a.code }, { text: "/lab new" }, { text: "/new lab" },
    { text: "private", action: "ui:confirm" }, { text: "/button ui:confirm" },
  ]) {
    const event = { ...fields, eventId: "message:" + n++, senderId: access.ownerId, peerId: access.ownerId };
    f.store.receiveInput(event);
    await d.handle(event, key(event.peerId, event.eventId));
  }
  assert.deepEqual(seen, [
    { kind: "home" }, { kind: "home" }, { kind: "create" }, { kind: "create" },
    { kind: "control", token: "ui:confirm" }, { kind: "control", token: "ui:confirm" },
  ]);
  await d.stop();
});

test("private creation offers only eligible projects and never substitutes a different route", async t => {
  const f = fixture(t);
  const opened: string[] = [];
  const route = (source: SessionEndpoint, label: string) => ({
    ...source, offersCreation: true,
    card: () => ({ projectKey: "private/" + source.source, projectLabel: label, code: source.code,
      shortId: source.source, title: "Session " + source.source, status: "ready" }),
    async manage(_: unknown, request: { kind: string }) { opened.push(request.kind + " " + source.source); },
  });
  const a = route(f.a, "Lab A"), b = route(f.b, "Lab B");
  const d = f.directory(a, b);
  let n = 200;
  const command = async (text: string, action?: string) => {
    const input = { eventId: "message:" + n++, senderId: access.ownerId, peerId: access.ownerId,
      text, ...(action && { action }) };
    f.store.receiveInput(input);
    await d.handle(input, key(input.peerId, input.eventId));
    return f.scoped.outbox.pending().at(-1)!;
  };
  const menu = await command("/new lab");
  assert.equal(menu.view.buttons?.length, 2);
  assert.match(menu.view.text, /\/lab new project Lab A\n/u);
  assert.match(menu.view.text, /\/lab new project Lab B(?:\n|$)/u);
  assert.ok(d.accepts(menu));
  assert.doesNotMatch(menu.view.text, /private\//);
  const pick = menu.view.buttons![1]!.action;
  const input = { eventId: "callback:1", senderId: access.ownerId, peerId: access.ownerId, text: "", action: pick };
  assert.ok(d.availableAction(input, pick));
  assert.equal(d.availableAction({ ...input, senderId: 7 }, pick), false);
  assert.equal(d.availableAction({ ...input, peerId }, pick), false);
  assert.deepEqual(opened, []);
  await command("", pick);
  await command("/lab new project lab a");
  await command("/lab new " + b.code);
  assert.deepEqual(opened, ["create b", "create a", "create b"]);
  b.offersCreation = false;
  assert.equal(d.accepts(menu), false);
  assert.equal(d.availableAction(input, pick), false);
  await command("/button " + pick);
  await command("/lab new project Lab B");
  await command("/lab new project missing");
  assert.equal(opened.length, 3);
  await command("/lab new");
  assert.equal(opened.at(-1), "create a");
  b.offersCreation = true;
  const card = b.card;
  b.card = () => ({ ...card(), projectLabel: "Lab A" });
  const ambiguous = await command("/lab new project Lab A");
  assert.equal(ambiguous.view.buttons?.length, 2);
  assert.ok(ambiguous.view.text.includes("/lab new " + a.code));
  assert.ok(ambiguous.view.text.includes("/lab new " + b.code));
  assert.equal(opened.length, 4);
  await d.stop();
});

test("the directory keeps stale and unsupported VK input out of the native task executor", async t => {
  const f = fixture(t);
  const d = f.directory(f.a);
  let i = 10;
  for (const fields of [
    { text: "/stop private" }, { text: "/new private" }, { text: "/button old" }, { action: "old" },
    { text: "/compact private" }, { text: "/answer private" }, { editOfMessageId: 4 },
    { replyToMessageId: 2 }, { hasAttachments: true }, { conversationTitle: "ignored" },
  ]) {
    const request = { eventId: "message:" + ++i, senderId: access.ownerId, peerId, text: "private", ...fields };
    f.store.receiveInput(request);
    const id = key(peerId, request.eventId);
    await d.handle(request, id);
    await d.handle(request, id);
    assert.equal(f.store.inputState(id), "done");
  }
  assert.deepEqual(f.calls, []);
  assert.equal(f.replies.length, 9);
  assert.doesNotMatch(JSON.stringify(f.replies), /private/u);
  await d.stop();
});

test("the session executor receives normalized commands and original prompt text, without gateway fields", async t => {
  const f = fixture(t);
  const d = f.directory(f.a);
  let i = 1;
  const send = async (text: string, action?: string) => {
    const request = { eventId: "message:" + i++, peerId, senderId: access.ownerId, text, ...(action && { action }) };
    f.store.receiveInput(request);
    const id = key(peerId, request.eventId);
    await d.handle(request, id);
    await d.handle(request, id);
  };
  await send("pre-boundary");
  await send("/menu");
  const models = f.panels()[0]!.buttons!.find(b => b.label === "Модель")!;
  await send("/models");
  await send("ignored", models.action);
  await send("/button " + models.action);
  await send("/model Provider/Case");
  await send("  prompt\n/compact ");
  assert.deepEqual(f.received, [
    ...Array(3).fill({ kind: "model", argument: "", button: undefined }),
    { kind: "model", argument: "Provider/Case", button: undefined },
    { kind: "prompt", text: "  prompt\n/compact " },
  ]);
  assert.equal(f.panels().length, 1);
  assert.equal(f.replies.length, 0);
  assert.equal(f.calls.filter(c => c === "issued").length, 1);
  await d.stop();
});

test("the core scopes session buttons to the admitted window and rights even if the adapter supplied neither", async t => {
  const admission = { permissionRevision: 1, window: "a".repeat(64) };
  const f = fixture(t, admission);
  const d = f.directory(f.a);
  t.after(() => d.stop());
  let n = 10;
  const send = async (action?: string) => {
    const request = { eventId: "message:" + n++, peerId, senderId: access.ownerId, text: "/menu", ...(action && { action }) };
    f.store.receiveInput(request);
    await d.handle(request, key(peerId, request.eventId));
  };
  const open = async () => {
    await send();
    const panels = f.panels();
    assert.equal(panels.length, 1);
    return panels[0]!.buttons!.find(b => b.label === "Модель")!.action;
  };
  const first = await open();
  admission.permissionRevision++;
  await send(first);
  assert.deepEqual(f.received, []);
  const second = await open();
  assert.notEqual(second, first);
  admission.window = "b".repeat(64);
  await send(second);
  assert.deepEqual(f.received, []);
  const third = await open();
  assert.notEqual(third, second);
  await send(third);
  assert.deepEqual(f.received, [{ kind: "model", argument: "", button: undefined }]);
});

test("a delayed panel must not issue controls or publish facts for a rotated session", async t => {
  const f = fixture(t);
  const d = f.directory(f.a);
  const open = f.a.session;
  f.a.session = context => {
    const task = open(context)!;
    return { ...task, async panel(page) { const result = await task.panel(page); f.rotate(); return result; } };
  };
  const request = { eventId: "message:27", peerId, senderId: access.ownerId, text: "/menu" };
  f.store.receiveInput(request);
  await d.handle(request, key(peerId, request.eventId));
  assert.deepEqual(f.calls, []);
  assert.deepEqual(f.replies, []);
  assert.deepEqual(f.panels(), []);
  await d.stop();
});

for (const [reason, admission] of [
  ["unknown previous result", { blocked: true }],
  ["offline at ingress", { connection: null }],
  ["reconnected", { connection: "earlier" }],
  ["received before startup", { connection: "live" }],
] as const) {
  test("session admission fences new work but keeps navigation for " + reason, async t => {
    const f = fixture(t, admission);
    const open = f.a.session;
    f.a.session = context => ({
      ...open(context)!,
      ...("connection" in admission && { connection: () => ({ epoch: "live", connectedAt: 15 }) }),
    });
    const d = f.directory(f.a);
    let n = 10;
    for (const text of ["/menu", "prompt", "/model P/m", "/compact"]) {
      const request = { eventId: "message:" + n++, peerId, senderId: access.ownerId, text, vkSentAtMs: 14 };
      f.store.receiveInput(request);
      const id = key(peerId, request.eventId);
      const receipt = f.store.inputReceipt(id)!;
      if ("connection" in admission) assert.equal(receipt.connection, admission.connection);
      else assert.equal(receipt.blocked, true);
      await d.handle(request, id);
      assert.equal(f.store.inputState(id), "done");
    }
    assert.deepEqual(f.calls, []);
    const panels = f.panels();
    assert.equal(panels.length, 1);
    assert.ok(panels[0]!.buttons?.some(b => b.label === "Статус"));
    assert.doesNotMatch(JSON.stringify(panels[0]), /:models:|:compact:/u);
    assert.equal(f.replies.length, 3);
    assert.ok(f.replies.every(reply => /не отправлен|недоступ/u.test(reply.text)));
    await d.stop();
  });
}

test("a reconnect during a prompt preflight prevents the write", async t => {
  const f = fixture(t, { connection: "live" });
  const d = f.directory(f.a);
  const open = f.a.session;
  let epoch = "live";
  f.a.session = context => {
    const task = open(context)!;
    return { ...task, connection: () => ({ epoch, connectedAt: 15 }), async panel(page) {
      const result = await task.panel(page);
      epoch = "new";
      return result;
    } };
  };
  await d.handle(...f.input(20));
  assert.deepEqual(f.calls, []);
  assert.match(f.replies[0]!.text, /сменилась/u);
  await d.stop();
});

test("a matching connection admits fresh work and fences a reconnect during a page read", async t => {
  const f = fixture(t, { connection: "live" });
  const d = f.directory(f.a);
  const open = f.a.session;
  let epoch = "live";
  f.a.session = context => {
    const task = open(context)!;
    return { ...task, connection: () => ({ epoch, connectedAt: 15 }), async panel(page) {
      const result = await task.panel(page);
      if (context.position === 21) epoch = "new";
      return result;
    } };
  };
  let n = 20;
  for (const text of ["prompt", "/menu"]) {
    const input = { eventId: "message:" + n++, peerId, senderId: access.ownerId, text, vkSentAtMs: 15 };
    f.store.receiveInput(input);
    await d.handle(input, key(peerId, input.eventId));
  }
  assert.deepEqual(f.calls, ["a message:20"]);
  assert.equal(f.replies.length, 0);
  assert.equal(f.panels().length, 1);
  assert.doesNotMatch(JSON.stringify(f.panels()[0]), /:models:|:compact:/u);
  await d.stop();
});

test("a queued session panel cannot be published after a permission change", async t => {
  const admission = { permissionRevision: 1, window: "a".repeat(64) };
  const f = fixture(t, admission);
  const d = f.directory(f.a);
  t.after(() => d.stop());
  const input = { eventId: "message:11", peerId, senderId: access.ownerId, text: "/menu" };
  f.store.receiveInput(input);
  await d.handle(input, key(peerId, input.eventId));
  const [panel] = f.scoped.outbox.pending();
  assert.equal(panel?.kind, "panel");
  const scope = d.deliveryScope(panel!);
  assert.ok(scope.kind === "session");
  assert.equal(scope.current(), true);
  admission.permissionRevision++;
  assert.equal(scope.current(), false);
  assert.deepEqual(f.received, []);
});

test("a revoked private button cannot reach a still visible session after waiting in the queue", async t => {
  const f = fixture(t);
  let allowed = true;
  f.a.availableAction = control => allowed && control.token === "ui:confirm";
  const d = f.directory(f.a);
  let release!: () => void;
  f.a.sync = () => new Promise<void>(resolve => { release = resolve; });
  d.tick();
  await drain();
  const original = { senderId: access.ownerId, peerId: access.ownerId, eventId: "callback:1", text: "", action: "ui:confirm" };
  assert.equal(d.availableAction(original, original.action), true);
  const typed = { senderId: access.ownerId, peerId: access.ownerId, eventId: "message:6", text: "/button ui:confirm" };
  const queued = [original, typed].map(event => {
    f.store.receiveInput(event);
    return d.handle(event, key(event.peerId, event.eventId));
  });
  allowed = false;
  release();
  await Promise.all(queued);
  assert.equal(d.availableAction(original, original.action), false);
  assert.equal(f.a.allowed(), true);
  assert.deepEqual(f.calls, []);
  for (const event of [original, typed]) assert.equal(f.store.inputState(key(event.peerId, event.eventId)), "done");
  const rejected = f.scoped.outbox.pending();
  assert.equal(rejected.length, 2);
  assert.ok(rejected.every(d => d.peerId === access.ownerId && /недоступно/u.test(d.view.text)));
  allowed = true;
  await d.handle(original, key(original.peerId, original.eventId));
  assert.deepEqual(f.calls, []);
  const later = { ...typed, eventId: "message:7" };
  f.store.receiveInput(later);
  await d.handle(later, key(later.peerId, later.eventId));
  assert.deepEqual(f.calls, ["a message:7"]);
  await d.stop();
});

test("a revoked manager entry cannot pass a queued command to a session", async t => {
  const f = fixture(t);
  const d = f.directory(f.a);
  let allowed = true;
  f.a.allowed = () => allowed;
  const privateCommand = f.input(7, true);
  const done = d.handle(...privateCommand);
  allowed = false;
  await done;
  assert.deepEqual(f.calls, []);
  assert.equal(f.store.inputState(privateCommand[1]), "done");
  await d.stop();
});

test("a rotated address or disconnected peer cannot execute a queued prompt", async t => {
  const f = fixture(t);
  const d = f.directory(f.a);
  const chat = f.input(6);
  const first = d.handle(...chat);
  f.rotate();
  await first;
  assert.deepEqual(f.calls, []);
  const second = f.input(7);
  const queued = d.handle(...second);
  f.a.exchanging = () => false;
  await queued;
  assert.deepEqual(f.calls, []);
  assert.equal(f.store.inputState(chat[1]), "done");
  assert.equal(f.store.inputState(second[1]), "done");
  await d.stop();
});

test("a queued observation cannot reopen a peer after stop or disconnect", async t => {
  const f = fixture(t);
  const d = f.directory(f.a, f.b);
  d.tick();
  f.a.exchanging = () => false;
  await drain();
  assert.deepEqual(f.calls, []);
  d.tick();
  await d.stop();
  assert.deepEqual(f.calls.sort(), ["stop a", "stop b"]);
});

test("a lost result after a registered write cannot be replayed by the session directory", async t => {
  const f = fixture(t);
  const d = f.directory(f.a);
  const open = f.a.session;
  f.a.session = context => ({ ...open(context)!, async execute() {
    f.calls.push("write");
    f.scoped.markInputSending([context.key]);
    throw Error("lost");
  } });
  const chat = f.input(8);
  await assert.rejects(d.handle(...chat), /lost/u);
  f.store.recover();
  await d.handle(...chat);
  assert.deepEqual(f.calls, ["write"]);
  assert.equal(f.store.inputState(chat[1]), "uncertain");
  await d.stop();
});

test("session delivery counts results separately from navigation and recognises edits of confirmed messages", async t => {
  const f = fixture(t);
  const d = f.directory(f.a);
  const { id } = f.binding;
  const key = f.scoped.outbox.session("result", id, { text: "answer" });
  const [original] = f.scoped.outbox.pending();
  f.store.enqueue("application:lab:session:navigation", peerId, { text: "menu" }, id, "panel");
  f.store.enqueue("oc:another", peerId, { text: "not ours" }, id);
  assert.equal(f.store.taskDeliveryState(id, "opencode").count, 0);
  assert.match(f.status(id).detail, /^К отправке в VK — 1\./u);
  assert.ok(f.store.sending(original!));
  assert.match(f.status(id).detail, /требует сверки/u);
  f.store.delivered(original!, { peerId, conversationMessageId: 51 });
  assert.match(f.status(id).detail, /^К отправке в VK — 0\. Ожидание обновления меню/u);
  f.store.enqueue(key, peerId, { text: "revision" }, id, true);
  assert.match(f.status(id).detail, /^К отправке в VK — 1\./u);
  await d.stop();
});

test("a held receipt stays visible until its own VK check succeeds and a duplicate never resets its age", async t => {
  const f = fixture(t);
  const d = f.directory(f.a, f.b);
  const { id } = f.binding;
  const another = f.scoped.bind({ sourceId: "source", threadId: "other", peerId: peerId + 1 }, "other", 1);
  const enqueue = () => f.scoped.outbox.session("result", id, { text: "original" });
  const key = enqueue();
  f.scoped.outbox.session("next", another.id, { text: "second" });
  const [one, two] = f.scoped.outbox.pending();
  const a = d.deliveryScope(one!), b = d.deliveryScope(two!);
  assert.ok(a.kind === "session" && b.kind === "session");
  assert.equal(f.status(id).ok, true);
  a.audienceChecked!("lookup");
  await d.sync();
  b.audienceChecked!();
  assert.equal(f.status(id).ok, false);
  assert.match(f.status(id).detail, /не удалось получить список/u);
  assert.equal(f.status(another.id).ok, true);
  a.audienceChecked!();
  assert.equal(f.status(id).ok, true);
  f.advance(29_999);
  assert.equal(enqueue(), key);
  assert.equal(f.status(id).ok, true);
  f.advance(1);
  assert.equal(f.status(id).ok, false);
  assert.match(f.status(id).detail, /30 с/u);
  f.store.sending(one!);
  assert.match(f.status(id).detail, /требует сверки/u);
  f.store.delivered(one!, { peerId, conversationMessageId: 52 });
  assert.equal(f.status(id).ok, true);
  await d.stop();
});

test("the catalog isolates identical local delivery keys and keeps alerts ordered per operation", async t => {
  const f = fixture(t);
  const d = f.directory(f.a, f.b);
  const other = applicationStore(f.store, "other", access, () => true);
  const prefix = "ui-private:" + f.a.code + ":";
  const op = "12345678-aaaa-bbbb-cccc-123456789abc";
  for (const app of [f.scoped, other]) {
    app.outbox.owner(prefix + op + ":unknown", { text: "pending" });
    app.outbox.owner(prefix + op + ":late", { text: "confirmed" });
    app.outbox.owner(prefix + "menu", { text: "navigation" });
  }
  f.scoped.outbox.session(prefix + "menu", f.binding.id, { text: "public" });
  const [unknown, late, menu, local] = f.scoped.outbox.pending();
  assert.ok(unknown && late && menu && local);
  assert.ok(f.scoped.outbox.pending().every(row => d.accepts(row)));
  assert.ok(other.outbox.pending().every(row => !d.accepts(row)));
  assert.equal(d.deliveryLane(unknown), d.deliveryLane(late));
  assert.notEqual(d.deliveryLane(unknown), d.deliveryLane(menu));
  assert.equal(d.deliveryScope(menu).kind, "owner");
  assert.equal(d.deliveryScope(local).kind, "session");
  assert.equal(d.accepts({ ...local, bindingId: null, peerId: access.ownerId }), false);
  assert.equal(d.accepts({ ...menu, bindingId: f.binding.id, peerId }), false);
  assert.throws(() => f.directory(f.a, { ...f.b, peerId }), /peer/u);
  f.a.allowed = () => false;
  assert.equal(d.accepts(menu), false);
  await d.stop();
});
