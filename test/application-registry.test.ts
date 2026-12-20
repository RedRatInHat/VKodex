import { strict as assert } from "node:assert";
import { test } from "node:test";
import { ManagerCatalog } from "../src/bridge/manager-catalog.js";
import { sessionCatalog } from "../src/bridge/session-catalog.js";
import { ApplicationRegistry, applicationChat, type ApplicationConnection, type ApplicationRegistration } from "../src/bridge/applications.js";
import type { BridgeChat, BridgeInput } from "../src/bridge/contracts.js";
import { ChatRateLimitError } from "../src/bridge/contracts.js";
import { AccessGate, DeliveryWorker } from "../src/bridge/delivery.js";
import { BridgeRuntime } from "../src/bridge/runtime.js";
import { BridgeStore } from "../src/bridge/store.js";
import { applicationStore, type ApplicationStore } from "../src/bridge/application-store.js";
import { TaskPanels } from "../src/bridge/panels.js";
import { TaskManager } from "../src/bridge/manager.js";
import { BridgeInbox } from "../src/bridge/inbox.js";
import type { CodexTasks } from "../src/core/codex-tasks.js";
import { vkKeyboard } from "../src/platforms/vk/desktop-gateway.js";

const access = { ownerId: 99, groupId: 23 };
const context = { access, chat: {} as BridgeChat, store: {} as BridgeStore, now: Date.now };
const input: BridgeInput = { senderId: 99, peerId: 99, text: "/pick", eventId: "message:22" };
const unreachable = (): never => { throw Error("no dispatch expected"); };
const unusedCodex = { handle: unreachable, canBatch: unreachable, parallelRead: unreachable };

test("inactive application journals receive only fresh owner positions without VK message content", async t => {
  const calls: unknown[] = [];
  let revision = 1;
  const store = new BridgeStore(":memory:", { applications: [{ key: "lab", storage: { enabled: true,
    open: () => ({
      recover() {}, inputState: () => ({ revision, inactive: true }),
      declineInactive(record) { calls.push(record); return calls.length === 1; },
    }),
  } }] });
  t.after(() => store.close());
  const peerId = 2_000_000_076;
  const binding = applicationStore(store, "lab", access, () => true)
    .bind({ peerId, threadId: "one", sourceId: "native" }, "Session", 1);
  // The journal is reserved, but there is no live adapter.
  const registry = new ApplicationRegistry({ ...context, store, applications: [] });
  const inbox = new BridgeInbox(access, store, registry);
  const event = { ...input, peerId, text: "private prompt" };
  inbox.buffer({ ...event, eventId: "message:5" }, Date.now());
  const buffered = JSON.stringify([peerId, "message:5"]);
  assert.equal(store.inputState(buffered), "received");
  revision++;
  store.recover();
  inbox.recoverInputs();
  await inbox.idle();
  assert.equal(store.inputState(buffered), "done");
  await inbox.handle({ ...event, eventId: "message:6", senderId: access.ownerId + 1 });
  await inbox.handle({ ...event, eventId: "message:7", editOfMessageId: 4 });
  await inbox.handle({ ...event, eventId: "message:8", conversationTitle: "private title" });
  await inbox.handle({ ...event, eventId: "callback:9", action: "private button" });
  await inbox.handle({ ...event, eventId: "message:0" });
  assert.deepEqual(calls, []);
  await inbox.handle(event);
  await inbox.handle(event);
  const receipt = store.inputReceipt(JSON.stringify([peerId, event.eventId]))!;
  assert.deepEqual(calls, [{ ownerId: access.ownerId, groupId: access.groupId, peerId, bindingId: binding.id,
    operationId: receipt.operationId, position: 22 }]);
  await inbox.handle({ ...event, eventId: "message:23" });
  assert.equal(calls.length, 2);
  assert.deepEqual(store.pendingDeliveries().map(d => d.peerId), [access.ownerId]);
  assert.doesNotMatch(JSON.stringify(store.pendingDeliveries()), /private/u);
});

function deliveryChat(chat: Pick<BridgeChat, "sendChecked" | "findSent" | "verifyPilotMarker" | "pilotMembers"> & Partial<Pick<BridgeChat, "send">>) {
  return chat as BridgeChat;
}

function fixture(key: string, overrides: Partial<ApplicationConnection> = {}) {
  const calls: string[] = [];
  const connection: ApplicationConnection = {
    handle: unreachable, accepts: () => true, availableAction: () => false,
    deliveryLane: () => "1", deliveryScope: () => ({ kind: "owner" }),
    tick() { calls.push("tick"); },
    invalidate(source) { calls.push("changed " + source); },
    async stop() { calls.push("stop"); }, ...overrides,
  };
  const registration: ApplicationRegistration = {
    key, catalog: { name: key, command: "/" + key, prefix: key }, manager: { hint: key, help: "/" + key },
    unavailable: "offline",
    start() {
      calls.push("start");
      return { connection, health: () => ({ state: "ok", name: key, detail: "ok" }) };
    },
  };
  return { registration, calls, connection };
}

for (const timing of ["catalog", "subscribed", "shutdown"]) {
  test("native observation retirement keeps the shared bridge independent during " + timing, async t => {
    const other = fixture("other");
    const store = new BridgeStore(":memory:", { applications: [other.registration] });
    const original = { hostId: "local", threadId: "native", title: "Native", workspace: "/fixture", updatedAt: 1 };
    const b = store.ensureBinding(original);
    store.setChat(b.id, 2_000_000_014, 14);
    let reads = 0, subscriptions = 0, releases = 0, transportStops = 0, unsubscribes = 0;
    let release!: () => void;
    const wait = new Promise<void>(resolve => { release = resolve; });
    const desktop = {
      capabilities: {},
      async listTasks() { reads++; if (timing === "catalog") await wait; return [original]; },
      onCreationUpdate() { return () => { unsubscribes++; }; },
    } as unknown as CodexTasks;
    const runtime = new BridgeRuntime(access, desktop, context.chat, store, {
      applications: [other.registration],
      states: { readOnly: true, close() { transportStops++; }, subscribe(task) {
        subscriptions++;
        return { task, readOnly: true, async start() {}, async verifyOwner() {}, close() { releases++; } };
      } },
      observe: unreachable, history: { enable: unreachable, disable() {}, poll: unreachable },
    }, () => 100);
    const registry = (runtime as unknown as { applications: ApplicationRegistry }).applications;
    t.after(async () => { release(); await runtime.stop(); store.close(); });
    const initial = runtime.tick();
    await new Promise(resolve => setImmediate(resolve));
    const baseline = reads; // Both panel refresh and observation may read the catalog.
    assert.ok(baseline > 0);
    if (timing === "catalog") {
      const retiring = registry.disconnect("codex");
      release();
      await Promise.all([retiring, initial]);
      assert.equal(subscriptions, 0);
    } else {
      await initial;
      assert.equal(subscriptions, 1);
      if (timing === "subscribed") await registry.disconnect("codex");
    }
    if (timing !== "shutdown") {
      assert.equal(unsubscribes, 1);
      assert.equal(releases, subscriptions);
      await registry.disconnect("codex");
      registry.tick();
      await runtime.tick();
      assert.equal(reads, baseline);
      assert.equal(subscriptions, timing === "catalog" ? 0 : 1);
      assert.deepEqual(other.calls, ["start", "tick"]);
      assert.equal(registry.health().find(c => c.name === "codex")?.state, "failed");
    }
    await runtime.stop();
    assert.equal(releases, subscriptions);
    assert.equal(transportStops, 1);
    assert.equal(unsubscribes, 1);
    assert.equal(store.byPeer(2_000_000_014)?.id, b.id);
    assert.equal(other.calls.filter(call => call === "stop").length, 1);
  });
}

test("native retirement requested from a peer cannot deadlock a concurrent bridge shutdown", async t => {
  const store = new BridgeStore(":memory:");
  t.after(() => store.close());
  let closing: Promise<void> | undefined;
  let releases = 0;
  const other = fixture("other", {
    async handle() {
      const retired = runtime["applications"].disconnect("codex");
      closing = runtime.stop();
      await retired;
    },
  });
  const runtime = new BridgeRuntime(access, { capabilities: {} } as CodexTasks, context.chat, store, {
    applications: [other.registration], observe: unreachable, history: { enable: unreachable, disable() {}, poll: unreachable },
    states: { subscribe: unreachable, close() { releases++; } },
  });
  await runtime.handle({ ...input, text: "/other" });
  assert.ok(closing);
  await closing;
  assert.equal(releases, 1);
  assert.deepEqual(other.calls, ["start", "stop"]);
});

test("a registered manager entry handles its own keyboard and typed token only for the private owner", () => {
  const item = fixture("other");
  const registry = new ApplicationRegistry({ ...context, applications: [item.registration] });
  const click = { ...input, text: "", action: registry.entries[0]!.button.action };
  const typed = { ...input, text: "/button " + click.action };
  for (const request of [typed, click]) {
    const route = registry.route(request, true, "unbound");
    assert.ok(route.kind === "connected" && route.key === item.registration.key);
    assert.equal(route.managerAction ?? request.action, click.action);
    assert.equal(registry.route({ ...request, senderId: 111 }, true, "unbound").kind, "declined");
    assert.equal(registry.route({ ...request, peerId: 111 }, true, "unbound").kind, "declined");
    assert.equal(registry.route(request, true, "unknown").kind, "declined");
  }
  assert.equal(registry.availableAction({ ...input, senderId: 22 }, click.action), false);
  assert.deepEqual(item.calls, ["start"]);
});

test("private controls ask only their issuer about a standalone click, including commands copied from /buttons", async t => {
  const checks: string[] = [];
  const a = fixture("one", { availableAction(i, token) {
    checks.push("one");
    return i.action === token && !i.text && i.replyToMessageId === undefined && token === "one:ok";
  } });
  const b = fixture("two", { availableAction() { checks.push("two"); return true; } });
  const registry = new ApplicationRegistry({ ...context, applications: [a.registration, b.registration] });
  t.after(() => registry.stop());
  const help = { ...input, text: "/buttons", replyToMessageId: 11 };
  assert.equal(registry.availableAction(help, "one:revoked"), false);
  assert.equal(registry.availableAction(help, "two:ok", "one"), false);
  assert.equal(registry.availableAction(help, "two:menu", "one"), false);
  assert.equal(registry.availableAction(help, "missing:ok"), false);
  assert.equal(registry.availableAction(help, "one:ok"), true);
  assert.deepEqual(checks, ["one", "one"]);
  const typed = { ...input, text: "/button one:ok" };
  assert.deepEqual(registry.route(typed, true, "unbound"), { kind: "connected", key: "one", managerAction: "one:ok" });
  assert.deepEqual(registry.route({ ...input, text: "/two", action: "one:ok" }, true, "unbound"),
    { kind: "connected", key: "one" });
  await registry.disconnect("one");
  assert.equal(registry.availableAction(help, "one:ok"), false);
  assert.equal(registry.route(typed, true, "unbound").kind, "declined");
  assert.deepEqual(checks, ["one", "one"]);
});

test("a manager receipt cannot be redirected to a different registered adapter after selection", async t => {
  const calls: string[] = [];
  const applications = ["one", "two"].map(key => fixture(key, { async handle() { calls.push(key); } }).registration);
  const store = new BridgeStore(":memory:", { applications });
  t.after(() => store.close());
  const registry = new ApplicationRegistry({ ...context, store, applications });
  t.after(() => registry.stop());
  const request = { ...input, text: "/one" };
  const id = JSON.stringify([request.peerId, request.eventId]);
  store.receiveInput(request);
  const route = registry.route(request, true, "unbound");
  assert.ok(route.kind === "connected");
  await assert.rejects(registry.dispatch({ ...route, key: "two" }, request, id));
  await assert.rejects(registry.dispatch({ ...route, managerAction: "two:menu" }, request, id));
  assert.deepEqual(calls, []);
  await registry.dispatch(route, request, id);
  assert.deepEqual(calls, ["one"]);
});

for (const timing of ["before menu", "during catalog", "after menu"]) {
  test("private navigation survives native retirement " + timing, async t => {
    let scoped!: ApplicationStore;
    const selected: string[] = [];
    const { registration } = fixture("other", {
      async handle(event, id) {
        assert.ok(scoped.claimInput(id));
        selected.push(event.action ?? event.text);
        scoped.finishInput(id);
      },
    });
    const applications = [{ ...registration, start(ctx: Parameters<typeof registration.start>[0]) {
      scoped = ctx.store; return registration.start(ctx);
    } }];
    const store = new BridgeStore(":memory:", { applications });
    const registry = new ApplicationRegistry({ ...context, store, applications });
    t.after(async () => { await registry.stop(); store.close(); });
    const nativeReads: string[] = [];
    const desktop = new Proxy({
      capabilities: { createTask: true },
      async listTasks() {
        if (timing === "during catalog") await registry.disconnect("codex");
        return [];
      },
    }, { get(target, key, receiver) {
      if (registry.codexDisconnected) nativeReads.push(String(key));
      return Reflect.get(target, key, receiver);
    } }) as unknown as CodexTasks;
    let checks = 0;
    const manager = new TaskManager(access, desktop, context.chat, store, new AccessGate(access, store),
      undefined, async () => ({ state: "ok", checkedAt: ++checks, pid: 1, uptimeSeconds: 1, checks: [] }),
      undefined, undefined, undefined, undefined, undefined, undefined, registry);
    let count = 0;
    const send = async (text: string, action?: string) => {
      const event = { ...input, text, ...(action && { action }), eventId: "message:" + ++count };
      await manager.handle(event);
      await manager.handle(event);
      assert.equal(store.inputState(JSON.stringify([event.peerId, event.eventId])), "done");
    };
    // Sends are sorted ahead of panels, even when the panel predates this reply.
    const reply = () => store.pendingDeliveries().find(d => d.key === "reply:" + access.ownerId + ":message:" + count)!.view;
    const view = () => store.pendingDeliveries().filter(d => d.kind === "panel").at(-1)!.view;
    if (timing === "before menu") await registry.disconnect("codex");
    await send("/menu");
    if (timing === "after menu") {
      const stale = view().buttons!.find(b => b.label === "Проекты")!.action;
      await registry.disconnect("codex");
      await send("/menu", stale);
      assert.match(reply().text, /отключено/u);
      await send("/status");
    }
    assert.match(view().text, /VKodex · менеджер/u);
    assert.doesNotMatch(view().text, /выбери проект/iu);
    assert.ok(view().buttons!.some(b => b.action === "other:menu"));
    assert.ok(!view().buttons!.some(b => /Codex|Проекты|Новая задача/u.test(b.label)));
    await send("", view().buttons!.find(b => b.label === "Проверить здоровье")!.action);
    assert.equal(checks, 1);
    await send("/help");
    assert.match(reply().text, /\/other/u);
    assert.doesNotMatch(reply().text, /\/new|\/list|\/attach/u);
    await send("/list");
    assert.match(reply().text, /отключено/u);
    await send("/apps");
    assert.match(view().text, /VKodex · приложения/u);
    await send("/button " + view().buttons!.find(b => b.label === "Менеджер")!.action);
    assert.match(view().text, /VKodex · менеджер/u);
    const pick = view().buttons!.find(b => b.action === "other:menu")!.action;
    await manager.handle({ ...input, senderId: 101, action: pick });
    await send("", pick);
    assert.deepEqual(selected, ["other:menu"]);
    assert.deepEqual(nativeReads, []);
  });
}

test("the manager pages registered applications within one keyboard and retires stale pages without dispatch", async t => {
  const store = new BridgeStore();
  t.after(() => store.close());
  const fixtures = Array.from({ length: 13 }, (_, n) => fixture("app" + n));
  const registry = new ApplicationRegistry({ ...context, store, applications: fixtures.map(f => f.registration) });
  const desktop = { capabilities: { createTask: true, accountUsage: true }, accountUsage: unreachable, listTasks: async () => [] } as unknown as CodexTasks;
  const panels = new TaskPanels(access, desktop, context.chat, store, new AccessGate(access, store),
    unreachable, undefined, undefined, registry);
  const view = () => store.pendingDeliveries().at(-1)!.view;
  const click = (action: string) => {
    const a = store.scopedAction(action, access.ownerId, true);
    assert.ok(a?.type === "panel");
    return panels.action({ ...input, action, text: "" }, a);
  };
  await panels.text({ ...input, text: "/menu" });
  const home = view();
  assert.doesNotThrow(() => vkKeyboard(home));
  assert.ok(["Задачи Codex", "Новая задача", "Проекты", "Лимиты Codex", "Проверить здоровье", "Обновить"]
    .every(label => home.buttons!.some(b => b.label === label)));
  await click(home.buttons!.find(b => b.label === "Приложения")!.action);
  const seen: string[] = [];
  for (let i = 0; i < fixtures.length; i++) {
    const list = view();
    assert.doesNotThrow(() => vkKeyboard(list));
    seen.push(...list.buttons!.filter(b => b.action.endsWith(":menu")).map(b => b.label));
    const more = list.buttons!.find(b => b.label === "Далее →");
    if (!more) break;
    await click(more.action);
  }
  assert.deepEqual(seen, fixtures.map(f => f.registration.key));
  const last = view();
  await panels.text({ ...input, text: "/apps 2" });
  assert.equal(view().text, last.text);
  await assert.rejects(() => click(last.buttons!.find(b => b.label === "← Назад")!.action), /устарело/u);
  const previous = view().buttons!.find(b => b.label === "← Назад")!;
  await registry.disconnect("app0");
  await assert.rejects(() => click(previous.action), /изменил/u);
  await assert.rejects(() => panels.text({ ...input, text: "/apps 42" }), /страниц/iu);
  assert.ok(fixtures.every(f => f.calls.every(c => c === "start" || c === "stop")));
});

test("the application health snapshot cannot overwrite another check or publish extra fields", async t => {
  const apps = ["broken", "working", "invalid"].map(key => {
    const { registration } = fixture(key);
    return { ...registration, start(context) {
      return { ...registration.start(context), health: () => ({
        name: key === "broken" ? "vk_api" : key, state: "ok" as const,
        get detail() { if (key === "invalid") throw Error("private"); return "checked"; },
        debug: "private",
      }) };
    } } satisfies ApplicationRegistration;
  });
  const registry = new ApplicationRegistry({ ...context, applications: apps });
  t.after(() => registry.stop());
  const checks = registry.health();
  assert.deepEqual(checks.map(c => [c.name, c.state]), [["broken", "failed"], ["working", "ok"], ["invalid", "failed"]]);
  assert.doesNotMatch(JSON.stringify(checks), /private/iu);
  assert.ok(apps.every(app => registry.connection(app.key)));
});

test("receipts override command text and unknown task addresses never fall back", () => {
  const a = fixture("one"), b = fixture("two");
  const registry = new ApplicationRegistry({ ...context, applications: [a.registration, b.registration] });
  assert.equal(registry.route(input, false, "codex").kind, "declined");
  registry.registerCodexInput(access, context.store, unusedCodex);
  assert.throws(() => registry.registerCodexInput(access, context.store, unusedCodex));
  assert.deepEqual(registry.route(input, false, "one"), { kind: "connected", key: "one" });
  assert.deepEqual(registry.route(input, false, "two"), { kind: "connected", key: "two" });
  assert.deepEqual(registry.route(input, true, "unbound"), { kind: "connected", key: "codex" });
  assert.equal(registry.route(input, true, "one").kind, "declined");
  assert.equal(registry.route(input, false, "unknown").kind, "declined");
  assert.equal(registry.route(input, false, "").kind, "declined");
  assert.deepEqual(registry.route(input, false, "codex"), { kind: "connected", key: "codex" });
  assert.deepEqual(registry.route(input, false, undefined), { kind: "connected", key: "codex" });
  assert.deepEqual(registry.route({ ...input, text: "/two" }, true, "unbound"),
    { kind: "connected", key: "two" });
  assert.deepEqual(a.calls, ["start"]);
  assert.deepEqual(b.calls, ["start"]);
});

test("duplicate keys, commands or callback prefixes start neither factory and cannot take traffic from a valid registration", () => {
  for (const collision of ["key", "prefix", "command"]) {
    const a = fixture("one"), b = fixture("two"), c = fixture("three");
    const other = collision === "key" ? { ...b.registration, key: "one" } :
      { ...b.registration, catalog: { ...b.registration.catalog!, [collision]: collision === "command" ? "/one" : "one" } };
    const registry = new ApplicationRegistry({ ...context, applications: [a.registration, other, c.registration] });
    assert.deepEqual(registry.entries.map(entry => entry.button.label), ["three"]);
    assert.equal(registry.route(input, false, "one").kind, "declined");
    assert.equal(registry.route({ ...input, text: other.catalog!.command }, true, undefined).kind, "declined");
    assert.equal(registry.route(input, false, "three").kind, "connected");
    assert.equal(registry.health().find(check => check.name === "one")?.state, "failed");
    assert.deepEqual([...a.calls, ...b.calls], []);
  }
  for (const key of ["", "unbound", "codex", "a:b", "A", "a".repeat(49)]) {
    const ok = fixture("ok");
    assert.throws(() => new ApplicationRegistry({ ...context, applications: [ok.registration, fixture(key).registration] }));
    assert.deepEqual(ok.calls, []);
  }
});

test("a declared catalog cannot intercept native manager commands, aliases or suggestion buttons", async () => {
  const native = ["/apps", "/menu", "/button", "/buttons", "/limits", "/new", "/model", "/sources", "/resume", "/goal",
    "/stop", "/queue", "/suggest", "/questions", "/detach"];
  const broken = native.map(command => fixture(command.slice(1)));
  const occupied = fixture("suggest-send");
  const other = fixture("other");
  const registry = new ApplicationRegistry({ ...context,
    applications: [...broken, occupied, other].map(f => f.registration) });
  registry.registerCodexInput(access, context.store, unusedCodex);
  for (const text of [...native, "/apps 2", "/new other", "/button suggest-send:test", "/new other none local qa high\nTask\nPrompt"])
    assert.deepEqual(registry.route({ ...input, text }, true, undefined), { kind: "connected", key: "codex" }, text);
  assert.deepEqual(registry.entries.map(item => item.key), ["other"]);
  assert.ok([...broken, occupied].every(f => !f.calls.length));
  await registry.stop();
});

test("native events stay scoped to a live registration and resources close once across failures", async () => {
  const first = fixture("one"), second = fixture("two"), failing = fixture("three");
  const closed: string[] = [];
  const changes: ((source?: string) => void)[] = [];
  const active = [first, second, failing].map(({ registration }, i) => ({
    ...registration,
    onChange(wake: (source?: string) => void) {
      changes.push(wake);
      if (i === 2) throw Error("subscription failed");
    },
    async close() { closed.push(registration.key); if (i === 2) throw Error("close failed"); },
  }));
  const registry = new ApplicationRegistry({ ...context, applications: [...active,
    { ...fixture("four").registration, start: unreachable, close() { closed.push("four"); } }] });
  assert.equal(registry.connection("three"), undefined);
  changes[0]!("a");
  changes[2]!("ignored");
  const stopped = registry.disconnect("one");
  changes[0]!("ignored");
  changes[1]!("b");
  await stopped;
  await Promise.all([registry.stop(), registry.disconnect("one"), registry.stop()]);
  changes[1]!("ignored");
  assert.deepEqual(first.calls, ["start", "changed a", "stop"]);
  assert.deepEqual(second.calls, ["start", "changed b", "stop"]);
  assert.deepEqual(failing.calls, ["start", "stop"]);
  assert.deepEqual(closed.sort(), ["four", "one", "three", "two"]);
});

test("adapter errors never publish native exception text or stop another adapter's lifecycle", async () => {
  const failing = fixture("one", { tick: unreachable, stop: async () => unreachable() });
  const other = fixture("two");
  const registry = new ApplicationRegistry({ ...context, applications: [failing.registration, other.registration,
    { ...fixture("three").registration, start: unreachable }] });
  registry.tick();
  registry.invalidate("two", "only-here");
  registry.tick();
  assert.equal(registry.route(input, false, "one").kind, "declined");
  assert.equal(registry.route(input, false, "three").kind, "declined");
  assert.equal(registry.route(input, false, "two").kind, "connected");
  assert.equal(registry.health().filter(check => check.state === "failed").length, 2);
  assert.doesNotMatch(JSON.stringify(registry.health()), /no dispatch expected/u);
  await Promise.all([registry.stop(), registry.stop()]);
  registry.tick();
  assert.equal(registry.route(input, false, "two").kind, "declined");
  assert.deepEqual(other.calls, ["start", "tick", "changed only-here", "tick", "stop"]);
});

test("the registry never gives a factory a VK writer or a receipt lookup", () => {
  const { registration } = fixture("other");
  const chat = { send: unreachable, edit: unreachable, sendChecked: unreachable, findSent: unreachable,
    verifyPilotMarker: unreachable, delete: unreachable, pilotMembers: async () => [99, -23] } as unknown as BridgeChat;
  const raw = new BridgeStore();
  const registry = new ApplicationRegistry({ ...context, store: raw, chat, applications: [{
    ...registration, start(ctx) {
      for (const method of ["send", "edit", "delete", "sendChecked", "findSent", "verifyPilotMarker", "pilotMembers"])
        assert.equal(method in ctx.chat, false, method);
      assert.equal(typeof ctx.chat.checkAudience, "function");
      for (const method of ["enqueue", "delivered", "completed", "saveHandle", "claimApplicationDelivery", "db"])
        assert.equal(method in ctx.store, false, method);
      return registration.start(ctx);
    },
  }] });
  raw.close();
  assert.ok(registry.connection("other"));
});

test("the core addresses immutable application replies, isolates receipts and rejects a retired writer", async t => {
  const views = new Map<string, ApplicationStore>();
  const applications = ["red", "blue"].map(key => {
    const { registration } = fixture(key, { inputState: () => ({ revision: 1 }) });
    return { ...registration, start(ctx) { views.set(key, ctx.store); return registration.start(ctx); } } satisfies ApplicationRegistration;
  });
  const store = new BridgeStore(":memory:", { applications });
  t.after(() => store.close());
  const registry = new ApplicationRegistry({ ...context, store, applications });
  const red = views.get("red")!, blue = views.get("blue")!;
  const target = { peerId: 2_000_000_055, threadId: "common", sourceId: "local" };
  const a = red.bind(target, "Red", 1);
  const b = blue.bind({ ...target, peerId: target.peerId + 1 }, "Blue", 1);
  const c = red.bind({ ...target, peerId: target.peerId + 2, threadId: "extra" }, "Red 2", 1);
  assert.deepEqual(red.bindings(), [a, c].sort((x, y) => x.id.localeCompare(y.id)));
  assert.equal(red.peerReserved(b.peerId), "application");
  assert.equal(red.peerReserved(a.peerId), undefined);
  assert.throws(() => red.outbox.session("wrong", b.id, { text: "not for blue" }));
  assert.throws(() => red.outbox.marker("conflict", b.peerId, "occupied"));
  assert.throws(() => red.outbox.marker("private", access.ownerId, "wrong"));
  assert.deepEqual(store.pendingDeliveries(), []);
  const id = red.outbox.session("reply", a.id, { text: "red" });
  const other = blue.outbox.session("reply", b.id, { text: "blue" });
  assert.notEqual(id, other);
  red.outbox.session("reply", a.id, { text: "cannot overwrite" });
  assert.throws(() => red.outbox.session("reply", c.id, { text: "changed" }));
  red.outbox.owner("reply", { text: "owner" });
  const marker = blue.outbox.marker("reply", b.peerId + 5, "pair");
  red.outbox.retireMarker(marker);
  blue.outbox.retireMarker(other);
  assert.deepEqual(red.outbox.pending().map(d => [d.peerId, d.view.text]), [[a.peerId, "red"], [access.ownerId, "owner"]]);
  assert.deepEqual(blue.outbox.pending().map(d => d.key), [other, marker]);
  blue.outbox.retireMarker(marker);
  assert.deepEqual(blue.outbox.pending().map(d => d.key), [other]);
  const receipt = { peerId: a.peerId, conversationMessageId: 210 };
  store.delivered(red.outbox.pending()[0]!, receipt);
  assert.equal(blue.outbox.handle(id), null);
  assert.deepEqual(red.outbox.handle(id), receipt);
  red.setValue("identity", 7);
  assert.equal(red.getValue("identity"), 7);
  assert.equal(blue.getValue("identity"), null);
  assert.equal(store.getValue("identity"), null);
  const event = { ...input, peerId: a.peerId };
  const inbox = JSON.stringify([event.peerId, event.eventId]);
  store.receiveInput(event);
  assert.equal(blue.inputReceipt(inbox), null);
  assert.equal(blue.claimInput(inbox), false);
  assert.throws(() => blue.finishInput(inbox));
  assert.equal(red.claimInput(inbox), true);
  red.markInputPreparing([inbox]);
  await registry.disconnect("red");
  assert.equal(red.currentInput(event), false);
  assert.throws(() => red.markInputSending([inbox]));
  red.finishInput(inbox);
  assert.equal(store.inputState(inbox), "done");
  assert.throws(() => red.outbox.owner("late", { text: "stale" }));
  assert.throws(() => red.outbox.session("late", a.id, { text: "stale" }));
  assert.ok(blue.outbox.owner("late", { text: "fresh" }));
  await registry.stop();
});

test("registered sessions do not inherit Codex preview bypass while other peers keep running", async t => {
  const peerId = 2_000_000_063;
  const received: string[] = [];
  let scoped!: ApplicationStore;
  let release!: () => void;
  const hold = new Promise<void>(resolve => { release = resolve; });
  const { registration } = fixture("one", {
    inputState: () => ({ revision: 1 }),
    async handle(event, id) {
      assert.ok(scoped.claimInput(id));
      received.push(event.text);
      if (event.text === "first") await hold;
      scoped.finishInput(id);
    },
  });
  const app: ApplicationRegistration = {
    ...registration, start(ctx) { scoped = ctx.store; return registration.start(ctx); },
  };
  const store = new BridgeStore(":memory:", { applications: [app] });
  t.after(() => store.close());
  const registry = new ApplicationRegistry({ ...context, store, applications: [app] });
  scoped.bind({ peerId, threadId: "first", sourceId: "local" }, "One", 1);
  scoped.bind({ peerId: peerId + 1, threadId: "second", sourceId: "local" }, "Two", 1);
  const manager = new TaskManager(access, {} as CodexTasks, context.chat, store, new AccessGate(access, store),
    undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, registry);
  const first = { ...input, peerId, text: "first" };
  const next = { ...input, peerId, text: "/suggest", eventId: "message:23" };
  const other = { ...input, peerId: peerId + 1, text: "other" };
  const work = [manager.handle(first), manager.handle(next), manager.handle(next), manager.handle(other)];
  await new Promise<void>(resolve => setImmediate(resolve));
  const before = [...received];
  release();
  await Promise.all(work);
  await manager.handle(next);
  await manager.idle();
  await registry.stop();
  assert.deepEqual(before, ["first", "other"]);
  assert.deepEqual(received, ["first", "other", "/suggest"]);
});

test("the common inbox replays the original authorized input without loading a native controller", async t => {
  let scoped!: ApplicationStore;
  let revision = 1;
  const peerId = 2_000_000_065;
  const received: string[] = [];
  const { registration } = fixture("one", {
    inputState: () => ({ revision }),
    async handle(event, id) {
      assert.ok(scoped.claimInput(id));
      received.push(event.text);
      scoped.finishInput(id);
    },
  });
  const app: ApplicationRegistration = {
    ...registration, start(ctx) { scoped = ctx.store; return registration.start(ctx); },
  };
  const store = new BridgeStore(":memory:", { applications: [app] });
  t.after(() => store.close());
  const registry = new ApplicationRegistry({ ...context, store, applications: [app] });
  registry.registerCodexInput(access, store, {
    handle: unreachable, canBatch: unreachable, parallelRead: unreachable,
  });
  const inbox = new BridgeInbox(access, store, registry);
  scoped.bind({ peerId, threadId: "session", sourceId: "local" }, "One", 1);
  const now = Date.now() - 20_000;
  const old = { ...input, peerId, text: "old" };
  inbox.buffer(old, now);
  revision++;
  const fresh = { ...old, text: "fresh", eventId: "message:23" };
  inbox.buffer(fresh, now);
  inbox.buffer({ ...fresh, text: "changed" }, now);
  inbox.buffer({ ...input, senderId: 100 }, now);
  inbox.buffer({ ...fresh, eventId: "message:24", senderId: -access.groupId }, now);
  assert.equal(store.replayableInputStats().count, 2);
  assert.deepEqual(received, []);
  inbox.recoverInputs();
  await inbox.idle();
  assert.equal(store.replayableInputStats().count, 0);
  assert.deepEqual(received, ["fresh"]);
  await registry.stop();
});

test("the input registry revokes a queued Codex action without disabling another application", async t => {
  const peerId = 2_000_000_069;
  const writes: string[] = [];
  let release!: () => void;
  const hold = new Promise<void>(resolve => { release = resolve; });
  const item = fixture("one", {
    async handle(event) { writes.push("catalog " + event.text); },
  });
  const store = new BridgeStore(":memory:", { applications: [item.registration] });
  t.after(() => store.close());
  const binding = store.ensureBinding({ hostId: "local", threadId: "native", title: "Codex", workspace: "/fixture", updatedAt: 1 });
  store.setChat(binding.id, peerId, 69);
  const registry = new ApplicationRegistry({ ...context, store, applications: [item.registration] });
  registry.registerCodexInput(access, store, {
    canBatch: () => true, parallelRead: () => false,
    async handle(event) {
      const key = JSON.stringify([event.peerId, event.eventId]);
      assert.ok(store.claimInput(key));
      writes.push(event.text);
      if (event.text === "first") await hold;
      store.finishInput(key);
    },
  });
  const inbox = new BridgeInbox(access, store, registry);
  const first = inbox.handle({ ...input, senderId: 100, peerId, text: "first" });
  const later = { ...input, peerId, eventId: "message:23", text: "later" };
  const second = inbox.handle(later);
  await new Promise(resolve => setImmediate(resolve));
  const closed = registry.disconnect("codex");
  release();
  await Promise.all([first, second, closed]);
  await inbox.handle(later);
  await inbox.handle({ ...input, text: "/one" });
  assert.deepEqual(writes, ["first", "catalog /one"]);
  assert.equal(store.inputState(JSON.stringify([peerId, later.eventId])), "done");
  await registry.stop();
});

test("the input registry restores an entire Codex batch once and separates a fresh generation", async t => {
  for (const scenario of ["collecting", "dispatching", "rebound"]) {
    const peerId = 2_000_000_070;
    const store = new BridgeStore(":memory:");
    t.after(() => store.close());
    const binding = store.ensureBinding({ hostId: "local", threadId: "n", title: "Codex", workspace: "/fixture", updatedAt: 1 });
    store.setChat(binding.id, peerId, 70);
    const registry = new ApplicationRegistry();
    const calls: string[] = [];
    registry.registerCodexInput(access, store, {
      canBatch: () => true, parallelRead: () => false,
      async handle(event) {
        calls.push(event.text);
        const ids = [event.eventId, ...(event.mergedEventIds ?? [])].map(id => JSON.stringify([peerId, id]));
        for (const id of ids) assert.ok(store.claimInput(id));
        store.finishInputs(ids);
      },
    });
    const inbox = new BridgeInbox(access, store, registry);
    const now = Date.now();
    const parts = ["head", "tail"].map((text, i) => ({ ...input, peerId, text, eventId: "message:" + (30 + i) }));
    for (const part of parts) assert.ok(store.receiveInput(part, now));
    store.saveInputBatch({ id: "saved", peerId, parts, startedAt: now, updatedAt: now,
      state: scenario === "collecting" ? "collecting" : "dispatching" });
    store.recover();
    inbox.recoverInputs();
    if (scenario === "rebound") store.setValue("stream-generation:" + binding.id, store.streamGeneration(binding.id) + 1);
    const fresh = inbox.handle({ ...input, peerId, text: "fresh", eventId: "message:33" });
    const draining = inbox.idle();
    const repeated = inbox.handle(parts[1]!);
    await Promise.all([draining, repeated, fresh]);
    assert.deepEqual(calls, scenario === "rebound" ? ["fresh"] :
      scenario === "collecting" ? ["head\ntail\nfresh"] : ["head\ntail", "fresh"]);
    assert.equal(store.replayableInputStats().count, 0);
    await registry.stop();
  }
});

test("the input registry cannot present a restored external batch to the Codex handler", async t => {
  const peerId = 2_000_000_071;
  let scoped!: ApplicationStore;
  const calls: string[] = [];
  const { registration } = fixture("one", {
    inputState: () => ({ revision: 1 }),
    async handle(event) { calls.push("app " + event.text); },
  });
  const app: ApplicationRegistration = {
    ...registration, start(ctx) { scoped = ctx.store; return registration.start(ctx); },
  };
  const store = new BridgeStore(":memory:", { applications: [app] });
  t.after(() => store.close());
  const registry = new ApplicationRegistry({ ...context, store, applications: [app] });
  scoped.bind({ peerId, threadId: "one", sourceId: "local" }, "Other", 1);
  registry.registerCodexInput(access, store, {
    async handle(event) { calls.push("native " + event.text); },
    canBatch: () => false, parallelRead: () => false,
  });
  const inbox = new BridgeInbox(access, store, registry);
  const parts = ["part 1", "part 2"].map((text, i) => ({ ...input, peerId, text, eventId: "message:" + (30 + i) }));
  const now = Date.now();
  for (const part of parts) assert.ok(store.receiveInput(part, now));
  store.saveInputBatch({ id: "obsolete", peerId, parts, startedAt: now, updatedAt: now, state: "dispatching" });
  store.recover();
  inbox.recoverInputs();
  await inbox.idle();
  assert.deepEqual(calls, []);
  assert.equal(store.inputBatches().length, 0);
  for (const part of parts) assert.equal(store.inputState(JSON.stringify([peerId, part.eventId])), "done");
  await registry.stop();
});

test("the core settles unauthorized application events without sharing their payload or receipt", async t => {
  const peerId = 2_000_000_062;
  let scoped!: ApplicationStore;
  const received: string[] = [];
  const { registration } = fixture("one", {
    inputState: () => ({ revision: 1 }),
    async handle(event, id) {
      received.push(event.eventId);
      assert.ok(scoped.claimInput(id));
      scoped.finishInput(id);
    },
  });
  const app: ApplicationRegistration = {
    ...registration, start(ctx) { scoped = ctx.store; return registration.start(ctx); },
  };
  const store = new BridgeStore(":memory:", { applications: [app] });
  t.after(() => store.close());
  const registry = new ApplicationRegistry({ ...context, store, applications: [app] });
  scoped.bind({ peerId, threadId: "thread", sourceId: "local" }, "Test", 2);
  const manager = new TaskManager(access, {} as CodexTasks, context.chat, store, new AccessGate(access, store),
    undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, registry);
  const denied = { ...input, peerId, senderId: 111, text: "private" };
  const click = { ...denied, eventId: "callback:denied", action: "menu", text: "" };
  const owner = { ...input, peerId, eventId: "message:23", text: "confirmed" };
  const ownerKey = JSON.stringify([peerId, owner.eventId]);
  assert.ok(store.receiveInput(owner));
  const mixed = { ...denied, eventId: "merged:foreign", mergedEventIds: [owner.eventId] };
  for (const event of [denied, click, mixed]) {
    await manager.handle(event);
    await manager.handle(event);
    const id = JSON.stringify([peerId, event.eventId]);
    assert.equal(store.inputState(id), "done");
    assert.equal(store.inputState(ownerKey), "received");
    assert.deepEqual(received, []);
    assert.equal(scoped.inputReceipt(id), null);
    assert.equal(scoped.currentInput(event), false);
    const impersonated = { ...event, senderId: access.ownerId };
    const route = registry.route(impersonated, false, "one");
    assert.equal(route.kind, "connected");
    await assert.rejects(registry.dispatch(route, impersonated, id), /dispatch/u);
    assert.deepEqual(received, []);
  }
  assert.equal(store.pendingDeliveries().length, 0);
  await manager.handle(owner);
  await manager.handle(owner);
  assert.deepEqual(received, ["message:23"]);
  assert.deepEqual(registry.route(denied, false, "codex"), { kind: "connected", key: "codex" });
  await registry.stop();
});

test("an unbound owner event belongs only to its selected adapter for the duration of dispatch", async t => {
  const views = new Map<string, ApplicationStore>();
  const request = { ...input, text: "/one" };
  const id = JSON.stringify([request.peerId, request.eventId]);
  const applications = ["one", "two"].map(key => {
    const { registration } = fixture(key, {
      async handle(_, receiptId) {
        assert.equal(key, "one");
        assert.equal(receiptId, id);
        assert.equal(views.get("two")!.claimInput(receiptId), false);
        assert.equal(views.get("one")!.claimInput(receiptId), true);
        await Promise.resolve();
        assert.equal(views.get("one")!.currentInput(request), true);
        assert.equal(views.get("two")!.currentInput(request), false);
        views.get("one")!.finishInput(receiptId);
        throw Error("after accounting");
      },
    });
    return { ...registration, start(ctx) { views.set(key, ctx.store); return registration.start(ctx); } } satisfies ApplicationRegistration;
  });
  const store = new BridgeStore(":memory:", { applications });
  t.after(() => store.close());
  const registry = new ApplicationRegistry({ ...context, store, applications });
  store.receiveInput(request);
  const route = registry.route(request, true, store.inputReceipt(id)?.provider);
  assert.equal(route.kind, "connected");
  assert.equal(views.get("one")!.inputReceipt(id), null);
  assert.equal(views.get("two")!.inputReceipt(id), null);
  await assert.rejects(registry.dispatch(route, request, id), /after accounting/u);
  assert.equal(store.inputState(id), "done");
  assert.equal(views.get("one")!.inputReceipt(id), null);
  await registry.stop();
});

test("only an original private verify command can reopen its own registered readback after a lost VK reply", async t => {
  const views = new Map<string, ApplicationStore>();
  const applications = ["red", "blue"].map(key => {
    let manager: ManagerCatalog;
    const { registration } = fixture(key, { handle: (request, id) => manager.handle(request, id) });
    return { ...registration, start(ctx) {
      views.set(key, ctx.store);
      manager = new ManagerCatalog(access, ctx.store, {
        picker: sessionCatalog(registration.catalog!), sessions: [], destination: unreachable, dispatch: unreachable, accepts: () => true,
      });
      return registration.start(ctx);
    } } satisfies ApplicationRegistration;
  });
  const store = new BridgeStore(":memory:", { applications });
  t.after(() => store.close());
  const registry = new ApplicationRegistry({ ...context, store, applications });
  t.after(() => registry.stop());
  const denied = (key: string) => {
    const scoped = views.get(key)!;
    scoped.outbox.owner("reply", { text: key });
    assert.ok(store.claimApplicationDelivery(scoped.outbox.pending()[0]!, key));
    const d = scoped.outbox.pending()[0]!;
    store.denyReadback(d, access);
    return { d, nonce: store.readbackDenial(d, access)!.nonce };
  };
  const red = denied("red"), blue = denied("blue");
  let n = 1;
  const verify = async (nonce: string, extra: Partial<BridgeInput> = {}, changed = false) => {
    const request = { ...input, text: "/red verify " + nonce, eventId: "message:" + n++, ...extra };
    const id = JSON.stringify([request.peerId, request.eventId]);
    store.receiveInput(changed ? { ...request, text: "/red" } : request);
    const route = registry.route(request, true, "unbound");
    assert.ok(route.kind === "connected");
    await registry.dispatch(route, request, id);
    return store.readbackDenial(red.d, access)?.nonce;
  };
  assert.equal(await verify(blue.nonce), red.nonce);
  assert.equal(await verify(red.nonce, {}, true), red.nonce);
  assert.equal(await verify(red.nonce, { replyToMessageId: 20 }), red.nonce);
  assert.equal(await verify(red.nonce, { eventId: "callback:1" }), red.nonce);
  assert.equal(await verify(red.nonce, { hasAttachments: true }), red.nonce);
  assert.equal(await verify(red.nonce), undefined);
  assert.match(views.get("red")!.outbox.pending().at(-1)!.view.text, /Сверка квитанции разрешена.*\/red/u);
  assert.ok(views.get("red")!.outbox.pending()[0]!.firstView);
  assert.equal(store.readbackDenial(blue.d, access)?.nonce, blue.nonce);
  store.denyReadback(red.d, access);
  const renewed = store.readbackDenial(red.d, access)!.nonce;
  assert.notEqual(renewed, red.nonce);
  assert.equal(await verify(red.nonce), renewed);
  // A damaged journal with two equal codes must not authorize either one.
  const scoped = views.get("red")!;
  const secondId = scoped.outbox.owner("another", { text: "ambiguous" });
  assert.ok(store.claimApplicationDelivery(scoped.outbox.pending().find(d => d.key === secondId)!, "red"));
  const second = scoped.outbox.pending().find(d => d.key === secondId)!;
  store.denyReadback(second, access);
  store.setValue(store.readbackDenial(second, access)!.key, renewed);
  assert.equal(await verify(renewed), renewed);
  assert.equal(store.readbackDenial(second, access)!.nonce, renewed);
});

test("a VK message already bound to another answer cannot become the target of a new delivery", async t => {
  for (const key of ["manager-next", "application:two:next"]) {
    const store = new BridgeStore();
    t.after(() => store.close());
    const previous = { peerId: access.ownerId, conversationMessageId: 45 };
    store.enqueue("previous", previous.peerId, { text: "same" });
    store.delivered(store.pendingDeliveries()[0]!, previous);
    store.enqueue("other-peer", 2_000_000_021, { text: "same" });
    store.delivered(store.pendingDeliveries()[0]!, { peerId: 2_000_000_021, conversationMessageId: 46 });
    store.enqueue(key, access.ownerId, { text: "same" });
    let writes = 0, reads = 0;
    const chat = deliveryChat({
      async sendChecked(_peer, _view, _id, authorize) {
        await authorize();
        writes++;
        return previous;
      },
      async findSent(peerId) {
        return ++reads === 1 ? previous : { peerId, conversationMessageId: 46 };
      },
    });
    const registry = new ApplicationRegistry({ ...context, store, chat, applications: [fixture("two").registration] });
    const flush = () => new DeliveryWorker(chat, store, new AccessGate(access, store), 0, Date.now, 50, registry).flush();
    await flush();
    assert.equal(store.deliveryHandle(key), null);
    await flush();
    assert.equal(store.deliveryHandle(key), null);
    await flush();
    assert.deepEqual([writes, reads], [1, 2]);
    assert.deepEqual(store.deliveryHandle("previous"), previous);
    assert.equal(store.deliveryMessageId(key), 46);
  }
});

test("a VK edit or deletion queued before replacement cannot touch the cancelled message", async t => {
  for (const action of ["edit", "delete", "revision"]) {
    const store = new BridgeStore();
    t.after(() => store.close());
    const peerId = 2_000_000_206;
    const binding = store.ensureBinding({ hostId: "local", threadId: "one", title: "one", workspace: "D:/test", updatedAt: 1 });
    store.setChat(binding.id, peerId, 206);
    const add = (text: string) => store.enqueue("item", peerId, { text }, binding.id, action === "delete" ? "activity" : true);
    const writes: string[] = [];
    let waiting = true;
    const slot = async (op: string, check?: () => Promise<void>) => {
      if (waiting) {
        waiting = false;
        if (action === "revision") add("latest");
        else store.setChat(binding.id, peerId + 1, 207);
      }
      await check?.();
      writes.push(op);
    };
    const chat = {
      async send() { return { peerId, conversationMessageId: 30 }; },
      async edit(_: unknown, view: { text: string }, check?: () => Promise<void>) { await slot(view.text, check); },
      async delete(_: unknown, check?: () => Promise<void>) { await slot("delete", check); },
    } as unknown as BridgeChat;
    const worker = new DeliveryWorker(chat, store, new AccessGate(access, store), 0, () => 100);
    add("first");
    await worker.flush();
    if (action === "delete") store.deleteActivity("item");
    else add("old edit");
    await worker.flush();
    assert.equal(waiting, false);
    assert.deepEqual(writes, [], action);
    await worker.flush();
    assert.deepEqual(writes, action === "revision" ? ["latest"] : []);
    assert.equal(store.deliveryHealth().lastFailure, null);
    assert.equal(store.pendingDeliveries().length, 0);
  }
});

test("the VK slot drops obsolete native panels and only an explicit refusal releases a fresh send", async t => {
  for (const key of ["manager", "application:two:reply"]) {
    const store = new BridgeStore();
    t.after(() => store.close());
    const native = key === "manager";
    const submitted: string[] = [];
    let now = 1, lookup = 0;
    const update = (text: string) => store.enqueue(key, access.ownerId, { text }, null, native && "panel");
    update("original");
    const chat = deliveryChat({
      async sendChecked(_peer, view, _id, authorize) {
        if (native && view.text === "original") update("new");
        await authorize();
        submitted.push(view.text);
        if (submitted.length === 1) throw new ChatRateLimitError(1_000);
        throw Error("unknown");
      },
      async findSent(peerId) {
        lookup++;
        if (lookup === 1) throw new ChatRateLimitError(2_000);
        return { peerId: lookup === 2 ? peerId + 1 : peerId, conversationMessageId: 1 };
      },
    });
    const registry = new ApplicationRegistry({ ...context, store, chat, applications: [fixture("two").registration] });
    const flush = () => new DeliveryWorker(chat, store, new AccessGate(access, store), 0, () => now, 50, registry).flush();
    if (native) {
      await flush();
      assert.deepEqual(submitted, []);
      assert.equal(store.pendingDeliveries()[0]?.firstView, null);
    }
    const text = native ? "new" : "original";
    await flush();
    await flush();
    assert.deepEqual(submitted, [text]);
    assert.equal(store.pendingDeliveries()[0]?.firstView, null);
    now += 10_001;
    await flush(); // unknown
    await flush(); // lookup rate limited
    now += 10_001;
    await flush(); // receipt for another peer
    assert.equal(store.deliveryHandle(key), null);
    assert.deepEqual(store.pendingDeliveries()[0]?.firstView, { text });
    await flush();
    assert.equal(lookup, 3);
    assert.deepEqual(submitted, [text, text]);
    assert.deepEqual(store.deliveryHandle(key), { peerId: access.ownerId, conversationMessageId: 1 });
  }
});

test("the gateway obtains one send claim and only looks up the original receipt after a lost reply", async t => {
  const store = new BridgeStore();
  t.after(() => store.close());
  const sent: number[] = [], reads: number[] = [];
  const chat = deliveryChat({
    async sendChecked(_peer, _view, id, authorize) {
      await authorize();
      sent.push(id);
      throw Error("reply lost");
    },
    async findSent(peerId, view, id) {
      reads.push(id);
      assert.deepEqual(view, { text: "once" });
      return { peerId, conversationMessageId: 11 };
    },
  });
  const boot = () => {
    const registry = new ApplicationRegistry({ ...context, store, chat, applications: [fixture("two").registration] });
    return new DeliveryWorker(chat, store, new AccessGate(access, store), 0, Date.now, 50, registry);
  };
  const key = "application:two:lost";
  store.enqueue(key, access.ownerId, { text: "once" });
  const id = store.pendingDeliveries()[0]!.id;
  await boot().flush();
  assert.deepEqual(sent, [id]);
  assert.equal(store.deliveredKeyboard(access.ownerId, 11), undefined);
  assert.deepEqual(store.pendingDeliveries()[0]!.firstView, { text: "once" });
  await boot().flush();
  assert.deepEqual(reads, [id]);
  assert.deepEqual(sent, [id]);
  assert.deepEqual(store.deliveryHandle(key), { peerId: 99, conversationMessageId: 11 });
  assert.deepEqual(store.deliveredKeyboard(access.ownerId, 11), { provider: "two", buttons: [] });
  assert.equal(store.deliveredKeyboard(access.ownerId + 1, 11), undefined);
});

test("a stale application cannot write after disconnection in the VK queue or claim a late receipt", async t => {
  for (const when of ["queued", "accepted", "readback"]) {
    const store = new BridgeStore();
    t.after(() => store.close());
    const key = "application:two:" + when;
    store.enqueue(key, access.ownerId, { text: "reply" });
    if (when === "readback") store.sending(store.pendingDeliveries()[0]!);
    let sent = 0, reads = 0;
    const chat = deliveryChat({
      async sendChecked(peerId, _view, _id, authorize) {
        if (when === "queued") await registry.disconnect("two");
        await authorize();
        sent++;
        if (when === "accepted") await registry.disconnect("two");
        return { peerId, conversationMessageId: 12 };
      },
      async findSent(peerId) {
        reads++;
        await registry.disconnect("two");
        return { peerId, conversationMessageId: 12 };
      },
    });
    const registry = new ApplicationRegistry({ ...context, store, chat, applications: [fixture("two").registration] });
    await new DeliveryWorker(chat, store, new AccessGate(access, store), 0, Date.now, 50, registry).flush();
    assert.equal(sent, when === "accepted" ? 1 : 0);
    assert.equal(reads, when === "readback" ? 1 : 0);
    assert.equal(registry.connection("two"), undefined);
    assert.equal(store.deliveryHandle(key), null);
    assert.equal(!!store.pendingDeliveries()[0]!.firstView, when !== "queued");
  }
});

test("an application can read only bytes for its admitted file batch, never raw VK links or filenames", async t => {
  const peerId = 2_000_000_338;
  const store = new BridgeStore(":memory:", { applications: [{ key: "lab" }] });
  t.after(() => store.close());
  const scoped = applicationStore(store, "lab", access, () => true);
  scoped.bind({ peerId, sourceId: "local", threadId: "session" }, "lab", 1);
  let revision = 1;
  store.registerInputSource("lab", () => ({ revision, fileLimit: 2 }));
  const chat = deliveryChat({ pilotMembers: async () => [99, -23] });
  const lookup = t.mock.fn(async () => [{ kind: "image" as const, key: "private", fileName: "private",
    url: "https://example.userapi.com/qa?private", sizeBytes: 3 }]);
  chat.pilotFiles = lookup;
  const fetch = t.mock.method(globalThis, "fetch", async () => new Response("abc"));
  const event = { ...input, text: "read", peerId, eventId: "message:83", hasAttachments: true,
    vkSentAtMs: 10, pilotFileBatch: "batch" };
  const key = JSON.stringify([peerId, event.eventId]);
  store.receiveInput(event);
  const api = applicationChat(chat, access, scoped, () => 11);
  assert.equal("pilotFiles" in api, false);
  const read = () => api.readFiles!(event, { maxFiles: 2, maxBytes: 10, deadline: 20_000, check() {} });
  await assert.rejects(read());
  assert.equal(lookup.mock.callCount(), 0);
  assert.ok(store.claimInput(key));
  store.markInputPreparing([key]);
  assert.deepEqual(await read(), [{ bytes: Buffer.from("abc"), image: true }]);
  revision++;
  await assert.rejects(read());
  assert.equal(lookup.mock.callCount(), 1);
  assert.equal(fetch.mock.callCount(), 1);
});

test("application membership checks fail closed without exposing user IDs or VK errors", async () => {
  const peer = 2_000_000_338;
  const chat = deliveryChat({ pilotMembers: unreachable });
  const api = applicationChat(chat, access);
  assert.equal("pilotMembers" in api, false);
  const check = api.checkAudience!;
  await assert.rejects(check(access.ownerId), /состав беседы/u);
  await assert.rejects(check(peer), /не удалось получить список/u);
  for (const users of [[], [99], [-23], [99, 99], [-23, 98], [99, -23, 100]]) {
    chat.pilotMembers = async () => users;
    await assert.rejects(check(peer), /состав беседы/u);
  }
  chat.pilotMembers = async () => [99, -23];
  assert.equal(await check(peer), undefined);
  delete chat.pilotMembers;
  await assert.rejects(check(peer), /не удалось получить список/u);
  assert.equal(applicationChat(chat, access).checkAudience, undefined);
});

test("the VK worker enforces the registered audience independently of the adapter before send and readback", async t => {
  const peerId = 2_000_000_339;
  const app = fixture("lab", { deliveryScope: () => ({
    kind: "session", current: () => true,
  }) });
  const applications = [app.registration];
  const store = new BridgeStore(":memory:", { applications });
  t.after(() => store.close());
  const b = store.bindApplication("lab", { sourceId: "here", threadId: "one", peerId }, "Test", 1);
  const key = "application:lab:session:answer";
  store.enqueueApplication("lab", access, key, { text: "private" }, { kind: "session", bindingId: b.id });
  let now = 0, writes = 0, lookups = 0, checks = 0;
  let members = [99, -23];
  let changeInQueue = true;
  const chat = deliveryChat({
    async pilotMembers(peer) {
      assert.equal(peer, peerId);
      checks++;
      return members;
    },
    async sendChecked(_, _view, _id, authorize) {
      if (changeInQueue) members = [99, -23, 33];
      await authorize();
      writes++;
      throw Error("lost response");
    },
    async findSent() { lookups++; return { peerId, conversationMessageId: 87 }; },
  });
  const registry = new ApplicationRegistry({ ...context, store, chat, applications });
  const worker = new DeliveryWorker(chat, store, new AccessGate(access, store), 0, () => now, 5, registry);
  await worker.flush();
  assert.equal(writes, 0);
  assert.equal(checks, 1);
  assert.ok(!store.pendingDeliveries()[0]!.firstView);
  changeInQueue = false;
  members = [-23, 99]; now += 10_001;
  await worker.flush();
  assert.equal(writes, 1);
  assert.ok(store.pendingDeliveries()[0]!.firstView);
  members = [99, -24]; now += 10_001;
  await worker.flush();
  assert.equal(lookups, 0);
  members = [99, -23]; now += 10_001;
  await worker.flush();
  assert.deepEqual([checks, writes, lookups], [4, 1, 1]);
  assert.equal(store.deliveryHandle(key)?.conversationMessageId, 87);
});

test("provider, audience and the original peer must still match inside a registered VK write", async t => {
  const store = new BridgeStore(":memory:", { applications: [{ key: "one" }] });
  t.after(() => store.close());
  const db = store["db"];
  const peer = 2_000_000_221;
  db.prepare("INSERT INTO bridge_bindings(id, provider, host_id, source_id, thread_id, title, peer_id, attached) " +
    "VALUES ('a', 'one', '@one', 'root', 'session', 'Fixture', ?, 0)").run(peer);
  const written: number[] = [], authorized: string[] = [];
  let checked = 0;
  const app = fixture("one", { deliveryScope: () => ({
    kind: "session", current: () => true,
  }) });
  const foreign = fixture("two", { deliveryScope: app.connection.deliveryScope });
  const marker = fixture("marker", { deliveryScope: () => ({
    kind: "marker", current: () => true, verified: unreachable, failed: unreachable,
  }) });
  const chat = deliveryChat({
    async pilotMembers() {
      checked++;
      db.prepare("UPDATE bridge_bindings SET peer_id = ? WHERE id = 'a'").run(peer + 1);
      return [99, -23];
    },
    async sendChecked(peerId, view, _id, authorize) {
      authorized.push(view.text);
      await authorize();
      written.push(peerId);
      return { peerId, conversationMessageId: 11 };
    },
    findSent: unreachable,
    verifyPilotMarker: async () => true,
  });
  const registry = new ApplicationRegistry({ ...context, store, chat, applications: [
    app.registration, foreign.registration, marker.registration, fixture("private").registration,
  ] });
  store.enqueue("application:two:other", peer, { text: "foreign" }, "a");
  store.enqueue("application:marker:wrong", peer, { text: "marker" });
  store.enqueue("application:private:wrong", peer, { text: "private" });
  store.enqueue("application:one:bound", peer, { text: "moved" }, "a");
  await new DeliveryWorker(chat, store, new AccessGate(access, store), 0, Date.now, 50, registry).flush();
  assert.deepEqual(written, []);
  assert.deepEqual(authorized, ["moved"]);
  assert.equal(checked, 1);
  assert.equal(store.pendingDeliveries().filter(d => !d.firstView).length, 4);
});

test("disabled, unrecognized and stale deliveries stay in their own lane while ordinary VK delivery continues", async t => {
  const store = new BridgeStore();
  t.after(() => store.close());
  const sent: string[] = [];
  const chat = deliveryChat({
    async send(peerId, view) {
      sent.push(view.text);
      return { peerId, conversationMessageId: 10 + sent.length };
    },
    async sendChecked(peerId, view, _id, authorize) {
      await authorize();
      sent.push(view.text);
      return { peerId, conversationMessageId: 10 + sent.length };
    },
    findSent: unreachable,
  });
  const rejected = fixture("one", { accepts: () => false });
  const valid = fixture("two");
  const faulty = fixture("faulty", { accepts: unreachable });
  const registry = new ApplicationRegistry({ ...context, store, chat,
    applications: [rejected.registration, valid.registration, faulty.registration] });
  const worker = new DeliveryWorker(chat, store, new AccessGate(access, store), 0, Date.now, 50, registry);
  const blocked = ["oc:old", "oc-private:old", "application:missing:id", "application::id", "application:one:id", "application:faulty:id"];
  for (const key of [...blocked, "application:two:id", "reply:ordinary"]) store.enqueue(key, 99, { text: key });
  await worker.flush();
  await worker.flush();
  assert.deepEqual(sent.sort(), ["application:two:id", "reply:ordinary"]);
  assert.notEqual(store.deliveryMessageId("application:two:id"), store.deliveryMessageId("reply:ordinary"));
  assert.deepEqual(store.pendingDeliveries().map(d => d.key).sort(), blocked.sort());
  assert.equal(registry.health().find(check => check.name === "faulty")?.state, "failed");
});

for (const delayed of [false, true]) {
  test("new replies reach the next VK slot during background delivery, blocked lane " + delayed, async t => {
    const app = fixture("lab");
    const applications = [app.registration];
    const store = new BridgeStore(":memory:", { applications });
    t.after(() => store.close());
    const sent: string[] = [];
    let receipt = 0;
    const chat = deliveryChat({
      async sendChecked(peerId, view, _id, authorize) {
        await authorize();
        sent.push(view.text);
        if (view.text === "first") {
          for (const key of ["model", "answer"])
            store.enqueue("application:lab:" + key, peerId, { text: key });
          store.enqueue("reply:codex", peerId, { text: "codex" });
          store.enqueue("menu", peerId, { text: "menu" }, null, "panel");
        }
        if (delayed && view.text === "model") throw Error("uncertain write");
        return { peerId, conversationMessageId: ++receipt };
      },
      findSent: unreachable,
    });
    const registry = new ApplicationRegistry({ ...context, store, chat, applications });
    const worker = new DeliveryWorker(chat, store, new AccessGate(access, store), 0, () => 100, 5, registry);
    for (const key of ["first", "second", "third", "fourth", "fifth"])
      store.enqueue(key, access.ownerId, { text: key }, null, "activity");
    await worker.flush();
    assert.deepEqual(sent, delayed ? ["first", "model", "codex", "menu", "second"] :
      ["first", "model", "answer", "codex", "menu"]);
    await worker.flush();
    assert.deepEqual(sent.slice(5), delayed ? ["third", "fourth", "fifth"] : ["second", "third", "fourth", "fifth"]);
    assert.deepEqual(store.pendingDeliveries().map(d => d.view.text), delayed ? ["model", "answer"] : []);
  });
}

test("the core preserves the first input grant across preparation, recovery, revocation and disconnect", async t => {
  const store = new BridgeStore(":memory:", { applications: [{ key: "one" }] });
  t.after(() => store.close());
  const peer = 2_000_000_333;
  const bound = store.bindApplication("one", { peerId: peer, sourceId: "folder", threadId: "session" }, "Fixture", 8);
  const event = { ...input, peerId: peer, text: "first", vkSentAtMs: 1000 };
  const id = JSON.stringify([peer, event.eventId]);
  const denied = store.prepareIngress({ ...event, eventId: "message:20" }, 1200);
  assert.equal(denied.receipt.blocked, true);
  assert.equal(denied.deferredFileLimit, 0);
  let grant = 7;
  const one = fixture("one", { inputState(address) {
    assert.deepEqual(address, { id: bound.id, peerId: peer, sourceId: "folder", threadId: "session" });
    return { revision: 1, permissionRevision: grant, fileLimit: 4 };
  } });
  const registry = new ApplicationRegistry({ ...context, store, applications: [one.registration] });
  const early = { ...event, eventId: denied.eventId };
  store.receiveInput(early, 1200, denied);
  assert.equal(store.currentInput(early), false);
  const first = store.prepareIngress(event, 1200);
  assert.equal(first.receipt.permissionRevision, 7);
  assert.equal(first.receipt.at, 1000);
  assert.equal(first.deferredFileLimit, 4);
  grant++;
  assert.ok(store.receiveInput(event, 1500, first));
  assert.equal(store.currentInput(event), false);
  store.recover();
  store.receiveInput({ ...event, text: "replacement" }, 1700);
  assert.deepEqual(store.inputReceipt(id), first.receipt);
  assert.deepEqual(store.originalInput(event), event);
  assert.equal(store.currentInput(event), false);
  const next = { ...event, eventId: "message:23" };
  store.receiveInput(next, 1900);
  assert.equal(store.currentInput(next), true);
  assert.equal(store.currentInput({ ...next, mergedEventIds: [event.eventId, next.eventId] }), false);
  await registry.disconnect("one");
  assert.equal(store.currentInput(next), false);
  assert.deepEqual(store.inputReceipt(id), first.receipt);
  await registry.stop();
});

test("missing, corrupt or refused input state is isolated before files and cannot redirect a later grant", async t => {
  const store = new BridgeStore(":memory:", { applications: [{ key: "one" }] });
  t.after(() => store.close());
  const peerId = 2_000_000_345;
  store.bindApplication("one", { peerId, sourceId: "folder", threadId: "session" }, "Fixture", 8);
  let state = "missing";
  const one = fixture("one", { inputState() {
    if (state === "broken") throw Error("offline");
    if (state === "missing") return;
    return { revision: 0, permissionRevision: state === "corrupt" ? 0 : 1,
      address: "replacement", fileLimit: 3, blocked: state === "blocked" };
  } });
  const registry = new ApplicationRegistry({ ...context, store, applications: [one.registration, fixture("two").registration] });
  const pending: BridgeInput[] = [];
  for (state of ["missing", "blocked", "corrupt", "ready", "broken"]) {
    const event = { ...input, peerId, eventId: "message:" + (pending.length + 51) };
    const ingress = store.prepareIngress(event);
    store.receiveInput(event, Date.now(), ingress);
    assert.equal(ingress.receipt.provider, "one");
    assert.equal(ingress.deferredFileLimit, state === "ready" ? 3 : 0);
    assert.equal(ingress.receipt.blocked, state !== "ready");
    if (state === "ready") assert.equal(ingress.receipt.address, JSON.stringify(["@one", "folder", "session"]));
    assert.equal(store.currentInput(event), state === "ready");
    assert.ok(pending.every(e => !store.currentInput(e)));
    pending.push(event);
  }
  assert.equal(registry.connection("one"), undefined);
  assert.ok(registry.connection("two"));
  assert.equal(registry.health().find(c => c.name === "one")?.state, "failed");
  await registry.stop();
});

test("history recovery requires the registered source and its original admission, even for matching native IDs", async t => {
  const keys = ["one", "two", "offline", "broken", "unknown"];
  const store = new BridgeStore(":memory:", { applications: keys.map(key => ({ key })) });
  t.after(() => store.close());
  const peer = 2_000_000_221;
  const sources = keys.map((key, i) => store.bindApplication(key,
    { sourceId: "root", threadId: "session", peerId: peer + i }, "Fixture", 1));
  const task = store.ensureBinding({ hostId: "local", sourceId: "root", threadId: "session",
    title: "Fixture", workspace: process.cwd(), updatedAt: 1 });
  store.setChat(task.id, peer + 5, 226);
  let revision = "v1";
  const registry = new ApplicationRegistry({ ...context, store, applications: [
    fixture("one", { historyRevision: address => address.id === sources[0]!.id && address.sourceId === "root" &&
      address.threadId === "session" ? revision : undefined }).registration,
    fixture("two", { historyRevision: () => undefined }).registration,
    fixture("offline").registration,
    fixture("broken", { historyRevision: unreachable }).registration,
  ] });
  const available = store.gatewayPeers(registry);
  assert.deepEqual(available.map(b => b.peerId).sort(), [peer, peer + 5]);
  const application = available.find(b => b.peerId === peer)!;
  const native = available.find(b => b.id === task.id)!;
  assert.equal(application.current(), true);
  assert.equal(native.current(), true);
  assert.equal(registry.health().find(c => c.name === "broken")?.state, "failed");
  revision = "v2";
  assert.equal(application.current(), false);
  const fresh = store.gatewayPeers(registry).find(b => b.peerId === peer)!;
  assert.equal(fresh.current(), true);
  await registry.disconnect("one");
  assert.equal(fresh.current(), false);
  assert.equal(native.current(), true);
  store.stopStreaming(task.id);
  store.setAttached(task.id, true);
  assert.equal(native.current(), false);
  await registry.stop();
});

test("a malformed stream generation cannot suppress unrelated VK history or authorize its own recovery", t => {
  const store = new BridgeStore();
  t.after(() => store.close());
  const peer = 2_000_000_224;
  const task = (i: number) => store.ensureBinding({ hostId: "local", threadId: String(i),
    title: "Fixture", workspace: process.cwd(), updatedAt: 1 });
  const a = task(1), b = task(2);
  store.setChat(a.id, peer, 224);
  store.setChat(b.id, peer + 1, 225);
  const key = "stream-generation:" + a.id;
  const first = store.gatewayPeers().find(p => p.id === a.id)!;
  for (const malformed of ["{", "-1", "\"42\""]) {
    store["db"].prepare("INSERT OR REPLACE INTO bridge_values(key, value) VALUES (?, ?)").run(key, malformed);
    assert.deepEqual(store.gatewayPeers().map(p => p.id), [b.id]);
    assert.equal(first.current(), false);
  }
});
