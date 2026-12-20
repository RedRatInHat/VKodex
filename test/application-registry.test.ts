import { strict as assert } from "node:assert";
import { test } from "node:test";
import { ApplicationRegistry, type ApplicationConnection, type ApplicationRegistration } from "../src/bridge/applications.js";
import type { BridgeChat, BridgeInput } from "../src/bridge/contracts.js";
import { AccessGate, DeliveryWorker } from "../src/bridge/delivery.js";
import { BridgeStore } from "../src/bridge/store.js";

const access = { ownerId: 99, groupId: 23 };
const context = { access, chat: {} as BridgeChat, store: {} as BridgeStore, now: Date.now };
const input: BridgeInput = { senderId: 99, peerId: 99, text: "/pick", eventId: "message:22" };
const unreachable = (): never => { throw Error("no dispatch expected"); };

function fixture(key: string, overrides: Partial<ApplicationConnection> = {}) {
  const calls: string[] = [];
  const connection: ApplicationConnection = {
    handle: unreachable, accepts: () => true, availableAction: () => false,
    deliveryLane: () => "1", readbackBlocked: () => false, deliver: unreachable,
    tick() { calls.push("tick"); },
    invalidate(source) { calls.push("changed " + source); },
    async stop() { calls.push("stop"); }, ...overrides,
  };
  const registration: ApplicationRegistration = {
    key, manager: { button: { label: key, action: key + ":menu" }, hint: key, help: "/" + key },
    matchesManager: i => i.text === "/pick" || i.text === "/" + key,
    unavailable: "offline",
    start() {
      calls.push("start");
      return { connection, health: () => ({ state: "ok", name: key, detail: "ok" }) };
    },
  };
  return { registration, calls, connection };
}

test("receipts override command text, an ambiguous private selection and unknown addresses never fall back", () => {
  const a = fixture("one"), b = fixture("two");
  const registry = new ApplicationRegistry({ ...context, applications: [a.registration, b.registration] });
  assert.deepEqual(registry.route(input, false, "one"), { kind: "connected", connection: a.connection });
  assert.deepEqual(registry.route(input, false, "two"), { kind: "connected", connection: b.connection });
  assert.equal(registry.route(input, true, "unbound").kind, "declined");
  assert.equal(registry.route(input, true, "one").kind, "declined");
  assert.equal(registry.route(input, false, "unknown").kind, "declined");
  assert.equal(registry.route(input, false, "").kind, "declined");
  assert.equal(registry.route(input, false, "codex").kind, "native");
  assert.equal(registry.route(input, false, undefined).kind, "native");
  assert.deepEqual(registry.route({ ...input, text: "/two" }, true, "unbound"),
    { kind: "connected", connection: b.connection });
  assert.deepEqual(a.calls, ["start"]);
  assert.deepEqual(b.calls, ["start"]);
});

test("duplicate keys or private buttons start neither factory and cannot take traffic from a valid registration", () => {
  for (const collision of ["key", "button"]) {
    const a = fixture("one"), b = fixture("two"), c = fixture("three");
    const other = collision === "key" ? { ...b.registration, key: "one" } :
      { ...b.registration, manager: a.registration.manager! };
    const registry = new ApplicationRegistry({ ...context, applications: [a.registration, other, c.registration] });
    assert.deepEqual(registry.entries.map(entry => entry.button.label), ["three"]);
    assert.equal(registry.route(input, false, "one").kind, "declined");
    assert.equal(registry.route({ ...input, text: "/two" }, true, undefined).kind, "declined");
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

test("disabled, unrecognized and stale deliveries stay in their own lane while ordinary VK delivery continues", async t => {
  const store = new BridgeStore();
  t.after(() => store.close());
  const sent: string[] = [];
  const chat = { async send(peerId: number, view: { text: string }) {
    sent.push(view.text);
    return { peerId, conversationMessageId: 12 };
  } } as unknown as BridgeChat;
  const rejected = fixture("one", { accepts: () => false });
  const valid = fixture("two", { async deliver(d) {
    sent.push(d.view.text);
    return { peerId: d.peerId, conversationMessageId: 11 };
  } });
  const faulty = fixture("faulty", { accepts: unreachable });
  const registry = new ApplicationRegistry({ ...context, store, chat,
    applications: [rejected.registration, valid.registration, faulty.registration] });
  const worker = new DeliveryWorker(chat, store, new AccessGate(access, store), 0, Date.now, 50, registry);
  const blocked = ["oc:old", "oc-private:old", "application:missing:id", "application::id", "application:one:id", "application:faulty:id"];
  for (const key of [...blocked, "application:two:id", "reply:ordinary"]) store.enqueue(key, 99, { text: key });
  await worker.flush();
  await worker.flush();
  assert.deepEqual(sent.sort(), ["application:two:id", "reply:ordinary"]);
  assert.deepEqual(store.pendingDeliveries().map(d => d.key).sort(), blocked.sort());
  assert.equal(registry.health().find(check => check.name === "faulty")?.state, "failed");
});
