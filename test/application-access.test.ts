import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { matchesInputRoute } from "../src/bridge/input-route.js";
import { taskMenu } from "../src/opencode/task-controls.js";
import { sessionHome, sessionKeyboard } from "../src/bridge/session-keyboard.js";
import { entryCode } from "../src/opencode/catalog.js";

const peerId = 2_000_000_051, senderId = 42;
const input = { eventId: "message:12", peerId, senderId, text: "" };
const binding = { id: randomUUID(), revision: 1, ownerText: true as const, source: randomUUID(), peerId,
  owner: senderId, group: 99, floor: 5, models: { providerID: "test", ids: ["v1"] },
  target: { directory: process.cwd(), version: "1.18.21", projectID: "global", sessionID: "ses_Test" } };

function taskKeyboard(scope: typeof binding & { permissionRevision?: number }, window?: string) {
  return sessionKeyboard(taskMenu(scope), scope, window);
}

test("revoking and reissuing identical rights does not revive earlier receipts or batches", () => {
  const old = { provider: "opencode", bindingId: binding.id, revision: 1, address: JSON.stringify(binding),
    window: "a".repeat(64), peerId, senderId, at: 1, operationId: randomUUID(), blocked: false };
  const first = { ...old, permissionRevision: 1 };
  const current = { ...first, permissionRevision: 3 };
  assert.ok(matchesInputRoute(input, old, () => old));
  assert.equal(matchesInputRoute(input, current, () => old), false);
  assert.equal(matchesInputRoute(input, current, () => first), false);
  assert.equal(matchesInputRoute(input, old, () => current), false);
  const batch = { ...input, mergedEventIds: [input.eventId, "message:13"] };
  assert.equal(matchesInputRoute(batch, current, k => k.includes("message:13") ? current : first), false);
  assert.ok(matchesInputRoute(batch, current, () => current));
});

test("a permission revision invalidates existing task, model and private session selectors", () => {
  const current = { ...binding, permissionRevision: 2 };
  const pilot = { ...binding, ownerText: { source: binding.source, peerId, ownerId: senderId, groupId: binding.group, models: binding.models } };
  for (const tag of [undefined, "a".repeat(64)]) {
    const keyboard = taskKeyboard(current, tag);
    const home = sessionHome({ ...current, prefix: "oc", window: tag });
    assert.deepEqual(keyboard.request({ text: "", action: home.action }), { kind: "page", page: "home" });
    const controls = { selectable: true, compact: undefined };
    for (const previous of [binding, { ...binding, permissionRevision: 1 }]) {
      const old = taskKeyboard(previous, tag).page("home", controls).render("Old").buttons;
      assert.ok(old.some(b => b.label === "Модель"));
      for (const { action } of old) {
        assert.equal(keyboard.resolve({ ...input, action })?.status, "stale");
        assert.equal(keyboard.resolve({ ...input, text: "/button " + action })?.status, "stale");
      }
    }
    const { action } = keyboard.page("home", controls).render("New").buttons.find(b => b.label === "Модель")!;
    assert.equal(keyboard.resolve({ ...input, action })?.status, "ready");
  }
  assert.notEqual(entryCode(pilot, pilot.ownerText), entryCode(pilot, pilot.ownerText, current));
});

test("existing session navigation keeps its exact wire values across the keyboard move", () => {
  for (const tag of [undefined, "b".repeat(64)]) {
    const keyboard = taskKeyboard(binding, tag);
    const buttons = keyboard.page("home", { selectable: true, compact: undefined }).render("Home").buttons;
    const suffix = tag ? "b".repeat(32) : binding.id + ":1";
    const actions = ["oc:models:" + (tag ? "b".repeat(36) : binding.id),
      ...["home", "status", "session", "help"].map(key => "oc:" + key + ":" + suffix)];
    assert.deepEqual(buttons.map(b => b.action), actions);
    assert.equal(sessionHome({ ...binding, prefix: "oc", window: tag }).action, "oc:home:" + suffix);
    for (const action of actions) {
      const clicked = keyboard.resolve({ text: "", action });
      assert.equal(clicked?.status, "ready");
      assert.deepEqual(keyboard.resolve({ text: "/button " + action }), clicked);
      assert.equal(taskKeyboard(binding, "c".repeat(64)).resolve({ text: "", action })?.status, "stale");
    }
  }
});

test("scoped keyboards never mint a one-shot action on help or accept another prefix", () => {
  const menu = { application: "Example", prefix: "alpha", compact: true, models: true };
  const current = sessionKeyboard(menu, binding);
  const other = sessionKeyboard({ ...menu, prefix: "beta" }, binding);
  const tokens: string[] = [];
  const live = { selectable: true, compact: (token: string) => { tokens.push(token); } };
  const help = current.page("help", live);
  assert.match(help.render(help.help().join("\n")).text, /^\/compact\b/mu);
  assert.deepEqual(tokens, []);
  const home = current.page("home", live).render("Home");
  assert.deepEqual(tokens, [home.buttons.find(b => b.label === "Сжать контекст")!.action]);
  const { view, actions } = current.models("P", "V1", ["V1", "org/V2"]);
  assert.deepEqual(actions, view.buttons.slice(0, 2).map(b => b.action));
  assert.equal(new Set(actions).size, 2);
  for (const { action } of [...home.buttons, ...view.buttons]) {
    assert.equal(current.resolve({ text: "", action })?.status, "ready");
    assert.equal(other.resolve({ text: "/button " + action })?.status, "stale");
  }
  const revoked = sessionKeyboard({ ...menu, compact: false, models: false }, binding);
  for (const action of [...tokens, ...actions]) assert.equal(revoked.resolve({ text: "", action })?.status, "unavailable");
  assert.throws(() => revoked.models("P", "V1", ["V1"]), /unavailable/u);
  assert.throws(() => sessionKeyboard({ ...menu, prefix: "alpha:home" }, binding), /prefix/u);
});
