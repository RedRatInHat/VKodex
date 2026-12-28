import { exerciseModelControls } from "./support/application-model-contract.js";
import { openCodeJournal, openCodeStorage } from "../src/opencode/journal.js";
import { ApplicationRegistry } from "../src/bridge/applications.js";
import { openCodeApplication } from "../src/opencode/application.js";
import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { join } from "node:path";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import Database from "better-sqlite3";
import { availableModels, modelGrant } from "../src/opencode/models.js";
import { inputTransition, pilotPin, pinHash, renewalForPin, type PilotPin } from "../src/opencode/pilot.js";
import { planRenewedModelAccess, replaceModelAccess } from "../src/opencode/model-access.js";
import { checkpointDigest, OpenCodeSession, type TextInput } from "../src/opencode/session.js";
import { BridgeStore } from "../src/bridge/store.js";
import { TaskManager } from "../src/bridge/manager.js";
import { AccessGate, DeliveryWorker } from "../src/bridge/delivery.js";
import type { BridgeChat, BridgeInput, View } from "../src/bridge/contracts.js";
import type { CodexTasks } from "../src/core/codex-tasks.js";
import { OpenCodeRouter, type OpenCodePilot } from "../src/opencode/router.js";
import { traceOpenCode } from "../src/opencode/journal.js";

const access = { ownerId: 42, groupId: 137 };
const providerID = "qa", sessionID = "ses_Selection", peerId = 2_000_000_090;
const grant = { providerID, ids: ["v1", "org/v2"] };
const initial = { agent: "build", model: { providerID, modelID: "v1" } };

async function scenario(t: TestContext, approved = true, allowed = grant) {
  const file = join(mkdtempSync(join(tmpdir(), "oc-choice-")), "bridge.sqlite");
  const source = randomUUID();
  const target = { directory: process.cwd(), version: "1.18.21", projectID: "global", sessionID };
  const calls: TextInput[] = [];
  const events: unknown[] = [];
  const flags = { busy: false, connected: true, otherModel: false, list: 0, disappear: false, manual: false,
    loseReceipt: false, recoverCmid: 0, onEdit: undefined as (() => Promise<void>) | undefined,
    renewal: undefined as PilotPin["renewal"],
    mismatch: undefined as "witness" | "project" | "peer" | "id" | undefined,
    concurrent: false, approved, floor: undefined as number | "hidden" | undefined,
    onFloor: undefined as (() => void) | undefined };
  const pair = (id: string, text: string, reply: string, modelID: string, partID = "prt_" + id) => {
    events.push({ info: { role: "user", sessionID, id, agent: initial.agent, model: { providerID, modelID } },
      parts: [{ id: partID, messageID: id, sessionID, type: "text", text }] },
    { info: { role: "assistant", sessionID, id: id + "a", parentID: id, finish: "stop", time: { completed: 2 },
      providerID, modelID: flags.otherModel ? "wrong" : modelID },
      parts: [{ id: "prt_" + id + "a", messageID: id + "a", sessionID, type: "text", text: reply, time: { end: 1 } }] });
  };
  pair("msg_start", "seed", "ok", "v1");
  const desktop = () => pair("msg_pc" + events.length, "manual", "on PC", "v1");
  const provider = { list: async () => {
    flags.list++;
    if (flags.manual) { flags.manual = false; desktop(); }
    const models = Object.fromEntries(["v1", "org/v2", "other"].map(id =>
      [id, { id, status: "active", options: { secret: "not public" } }]));
    return { data: { all: [{ id: providerID, models }], connected: flags.connected ? [providerID] : [] } };
  } };
  const published: { peer: number; view: View }[] = [];
  const edits: { cmid: number; view: View }[] = [];
  let id = 10, clock = Date.now();
  const chat = {
    pilotMembers: async () => [42, -137], pilotFloor: async () => { flags.onFloor?.(); return flags.floor ?? id; },
    sendChecked: async (peer: number, view: View, _id: number, before: () => Promise<void>) => {
      await before();
      published.push({ peer, view });
      const conversationMessageId = ++id;
      if (flags.loseReceipt) throw Error("VK accepted, response lost");
      return { peerId: peer, conversationMessageId };
    }, findSent: async () => flags.recoverCmid ? { peerId, conversationMessageId: flags.recoverCmid } : null,
    edit: async (target: { peerId: number; conversationMessageId: number }, view: View, before: () => Promise<void>) => {
      await flags.onEdit?.();
      await before();
      assert.equal(target.peerId, peerId);
      edits.push({ cmid: target.conversationMessageId, view });
    },
  } as unknown as BridgeChat;
  function pin(renewal: NonNullable<PilotPin["renewal"]>) {
    return pilotPin.parse({
      pid: 30, ppid: 40, expires: null, texts: [],
      target: flags.mismatch === "project" ? { ...target, directory: tmpdir() } : target,
      witness: { prompt: flags.mismatch === "witness" ? "changed" : "seed", answer: "ok", selection: initial },
      renewal: flags.mismatch === "id" ? { ...renewal, bindingId: randomUUID() } : renewal,
      ownerText: { ...access, source, peerId: flags.mismatch === "peer" ? peerId + 1 : peerId,
        ...(flags.approved ? { models: allowed } : {}) },
    });
  }
  function boot() {
    const store = new BridgeStore(file, { applications: [openCodeStorage(true)] });
    store.recover();
    const permission = flags.approved ? { grant: allowed, provider } : undefined;
    const session = new OpenCodeSession({
      get: async () => ({ data: { ...target, id: sessionID } }),
      messages: async () => ({ data: events }),
      status: async () => ({ data: flags.busy ? { [sessionID]: { type: "busy" } } : {} }),
      promptAsync: async ({ body }) => {
        calls.push(body);
        pair(body.messageID, body.parts[0].text, "reply " + calls.length, body.model.modelID, body.parts[0].id);
        return { response: { status: 204 } };
      },
    }, target, { prompt: "seed", answer: "ok", selection: initial }, true, false, permission, flags.renewal);
    const link = { epoch: randomUUID(), attach: session.attach.bind(session), read: session.read.bind(session),
      submit: (input: TextInput, after?: string) => {
        if (flags.disappear) flags.connected = false;
        if (flags.concurrent) flags.manual = true;
        return session.submit(input, () => true, after);
      }, close() {} };
    const pilot: OpenCodePilot = { peerId, source, target, connection: () => link,
      ...(flags.renewal && { renewal: renewalForPin(pin(flags.renewal))! }),
      ownerText: { ...access, source, peerId, ...(permission ? { models: allowed } : {}) } };
    const applications = new ApplicationRegistry({ access, store, chat: chat, now: () => clock,
      applications: [openCodeApplication({ pilots: [pilot] })] });
    const router = applications.connection("opencode");
    assert.ok(router instanceof OpenCodeRouter);
    const gate = new AccessGate(access, store);
    const manager = new TaskManager(access, {} as CodexTasks, chat, store, gate, undefined, undefined,
      undefined, undefined, undefined, undefined, undefined, undefined, applications);
    const worker = new DeliveryWorker(chat, store, gate, 0, () => clock, 100, applications);
    return { manager, store, router, worker, session };
  }
  let state = boot();
  t.after(() => state.store.close());
  const receive = async (text: string, changes: Partial<BridgeInput> = {}) => {
    const eventId = changes.eventId ?? "message:" + ++id;
    if (eventId.startsWith("message:")) id = Math.max(id, Number(eventId.slice(8)));
    await state.manager.handle({ peerId, senderId: access.ownerId, eventId, text, ...changes });
  };
  const send = async (text: string, changes: Partial<BridgeInput> = {}) => {
    await receive(text, changes);
    await state.worker.flush();
    return published.at(-1)!.view;
  };
  const menu = await send("/opencode", { peerId: 42 });
  await send("", { peerId: 42, eventId: "callback:activate", action: menu.buttons![0]!.action });
  return { send, receive, flags, calls, published, edits, position: () => id, desktop, file, events, pin, get state() { return state; },
    restart() { state.store.close(); state = boot(); }, jump() { clock += 180_000; } };
}

test("/buttons describes only the current session panel and copied shortcuts use the same one-shot proofs", async t => {
  const f = await scenario(t);
  const home = await f.send("/menu"), first = f.position();
  const ask = (cmid: number) => f.send("/buttons", { replyToMessageId: cmid });
  const guide = await ask(first);
  assert.equal(guide.silent, true);
  assert.match(guide.text, /Модель\n\/model\b/u);
  assert.match(guide.text, /Обновить\n\/menu\b/u);
  assert.doesNotMatch(guide.text, /\/button |oc:/u);
  const list = home.buttons!.find(b => b.label === "Модель")!.action;
  const picker = await f.send("/button " + list), second = f.position();
  const reads = f.flags.list;
  assert.match((await ask(first)).text, /Нет доступных кнопок/u);
  assert.match((await f.send("/buttons")).text, /ответом на сообщение/u);
  assert.equal(f.flags.list, reads);
  const choices = await ask(second), replyToMessageId = f.position();
  assert.match(choices.text, /org\/v2[^\n]*\n\/button 2\b/u);
  assert.doesNotMatch(choices.text, /oc:|[0-9a-f-]{36}/u);
  assert.deepEqual(f.edits, []);
  const select = picker.buttons!.find(b => b.label.includes("org/v2"))!.action;
  assert.match((await f.send("/button 2", { replyToMessageId })).text, /выбрана qa\/org\/v2/u);
  assert.doesNotMatch((await f.send("/button " + select)).text, /выбрана qa\/org\/v2/u);
  assert.doesNotMatch((await ask(second)).text, /\/button \d/u);
  assert.equal(f.calls.length, 0);
  await f.send("one");
  assert.deepEqual(f.calls.map(call => call.model.modelID), ["org/v2"]);
});

test("/buttons withholds unavailable, changed or expired model actions and never intercepts ordinary replies", async t => {
  const f = await scenario(t);
  const picker = await f.send("/model"), cmid = f.position();
  const reply = { replyToMessageId: cmid };
  const back = picker.buttons!.at(-1)!;
  const backOnly = async () => assert.equal((await f.send("/buttons", reply)).text, back.label + "\n/menu");
  for (const extra of [{ hasAttachments: true }, { mergedEventIds: ["message:10"] }, { vkEditedAt: 3 }])
    assert.doesNotMatch((await f.send("/buttons", { ...reply, ...extra })).text, /\/button /u);
  assert.match((await f.send("answer", reply)).text, /На вопросы/u);
  f.flags.busy = true;
  await backOnly();
  f.flags.busy = false;
  f.desktop();
  await backOnly();
  assert.match((await f.send("/model")).text, /^Модели OpenCode/u);
  reply.replyToMessageId = f.position();
  f.jump();
  await backOnly();
  assert.equal(f.calls.length, 0);
});

test("session navigation edits the current panel only and a hidden position still requires a new model confirmation", async t => {
  const f = await scenario(t);
  const home = await f.send("/menu");
  const cmid = f.position(), sent = f.published.length;
  const button = (view: View, label: string) => view.buttons!.find(b => b.label.includes(label))!.action;
  const tap = (action: string) => f.send("", { eventId: "callback:" + randomUUID(), action, callbackMessageId: cmid });
  await tap(button(home, "Модель"));
  assert.equal(f.published.length, sent);
  const first = f.edits.at(-1)!.view;
  assert.match(first.text, /^Модели OpenCode · 1\/1/u);
  await tap(button(first, "Меню задачи"));
  const again = f.edits.at(-1)!.view;
  assert.match(again.text, /Меню задачи/u);
  assert.deepEqual(f.edits.map(x => x.cmid), [cmid, cmid]);
  await tap(button(first, "org/v2"));
  assert.match(f.published.at(-1)!.view.text, /устарел|недоступ/iu);
  await tap(button(again, "Модель"));
  assert.deepEqual(f.edits.map(x => x.cmid), [cmid, cmid, cmid]);
  f.flags.floor = "hidden";
  await tap(button(f.edits.at(-1)!.view, "org/v2"));
  assert.match(f.published.at(-1)!.view.text, /выбрана qa\/org\/v2/u);
  assert.ok(f.position() > cmid);
  await f.send("test");
  assert.deepEqual(f.calls.map(call => call.model.modelID), ["org/v2"]);
});

test("session navigation never edits a different message, a reply or a superseded panel", async t => {
  const f = await scenario(t);
  const picker = await f.send("/model"), cmid = f.position();
  const back = picker.buttons!.at(-1)!.action;
  const tap = async (id: number) => f.send("", { eventId: "callback:" + randomUUID(), action: back, callbackMessageId: id });
  await f.send("/model");
  await tap(cmid);
  const confirmation = await f.send("/model v1");
  assert.match(confirmation.text, /выбрана/u);
  await tap(f.position());
  await tap(1);
  assert.equal(f.edits.length, 0);
  assert.equal(f.calls.length, 0);
});

test("session navigation verifies a lost send after restart and deduplicates the same callback", async t => {
  const f = await scenario(t);
  f.flags.loseReceipt = true;
  const home = await f.send("/menu"), cmid = f.position(), sent = f.published.length;
  assert.equal(f.state.store.pendingDeliveries().length, 1);
  f.flags.loseReceipt = false;
  f.restart();
  await f.state.worker.flush();
  assert.equal(f.state.store.pendingDeliveries().length, 1);
  assert.equal(f.published.length, sent);
  f.flags.recoverCmid = cmid;
  f.restart();
  await f.state.worker.flush();
  assert.equal(f.state.store.pendingDeliveries().length, 0);
  f.restart();
  const click = { eventId: "callback:once", callbackMessageId: cmid, action: home.buttons!.find(b => b.label === "Модель")!.action };
  await f.receive("", click);
  await f.receive("", click);
  await f.state.worker.flush();
  await f.send("", click);
  assert.equal(f.published.length, sent);
  assert.deepEqual(f.edits.map(e => e.cmid), [cmid]);
  assert.match(f.edits[0]!.view.text, /Модели OpenCode/u);
});

test("session navigation cancels a delayed edit when a newer command has replaced the screen", async t => {
  const f = await scenario(t);
  const picker = await f.send("/model"), cmid = f.position(), sent = f.published.length;
  f.flags.onEdit = async () => {
    f.flags.onEdit = undefined;
    await f.receive("/model");
  };
  await f.send("", { eventId: "callback:back", callbackMessageId: cmid, action: picker.buttons!.at(-1)!.action });
  await f.state.worker.flush();
  assert.equal(f.edits.length, 0);
  assert.equal(f.published.length, sent + 1);
  assert.match(f.published.at(-1)!.view.text, /Модели OpenCode/u);
  assert.equal(f.state.store.pendingDeliveries().length, 0);
  assert.equal(f.calls.length, 0);
});

test("model permissions on a renewed text session preserve its window, history and current Desktop model", async t => {
  const f = await scenario(t, false);
  const journal = () => openCodeJournal(f.state.store)!;
  const b = journal().byPeer(peerId)!;
  const base = journal().boundary(b.id);
  const renewal = { bindingId: b.id, checkpoint: checkpointDigest(base), previous: null, observed: 0, legacy: [] };
  const initialPin = f.pin(renewal);
  const window = renewalForPin(initialPin)!;
  journal().renew(b, window, 30);
  const original = journal().window(b);
  f.flags.renewal = renewal;
  f.restart();
  await f.send("prior text", { eventId: "message:40" });
  assert.equal(f.calls.length, 1);
  const oldHistory = journal().boundary(b.id);
  const db = new Database(f.file, { readonly: true, fileMustExist: true });
  t.after(() => db.close());
  const before = db.prepare("SELECT total_changes()").pluck().get();
  const plan = planRenewedModelAccess(db, initialPin, grant);
  assert.deepEqual(plan.change.expected, journal().byPeer(peerId));
  assert.equal(plan.change.checkpoint, checkpointDigest(oldHistory));
  assert.equal(plan.change.window, window.tag);
  assert.throws(() => planRenewedModelAccess(db, { ...initialPin, pid: 31 }, grant));
  assert.throws(() => planRenewedModelAccess(db, { ...initialPin, ppid: 41 }, grant));
  assert.throws(() => planRenewedModelAccess(db, { ...initialPin, renewal: undefined }, grant));
  assert.throws(() => planRenewedModelAccess(db, { ...initialPin, expires: Date.now() + 10_000 }, grant));
  assert.throws(() => planRenewedModelAccess(db, initialPin, { ...grant, ids: ["other"] }));
  assert.equal(db.prepare("SELECT total_changes()").pluck().get(), before);
  const change = (select: boolean) => {
    const expected = journal().byPeer(peerId)!;
    replaceModelAccess(f.state.store["db"], { expected, checkpoint: checkpointDigest(journal().boundary(b.id)),
      window: window.tag, models: select ? grant : null });
    f.restart();
    assert.deepEqual(journal().window(journal().byPeer(peerId)!), original);
    assert.deepEqual(journal().gatewayBindings().map(x => x.id), [b.id]);
  };
  f.flags.approved = true;
  const withModels = f.pin(renewal);
  assert.deepEqual(plan.pin, withModels);
  assert.throws(() => planRenewedModelAccess(db, withModels, grant));
  assert.notEqual(pinHash(initialPin), pinHash(withModels));
  f.restart();
  assert.equal(journal().gatewayBindings().length, 0, "the plugin alone does not grant model access");
  const history = { pid: initialPin.pid, ppid: initialPin.ppid };
  const reloaded = { ...withModels, pid: 38, ppid: 48 };
  const creating = pilotPin.parse({ ...reloaded, ownerText: { ...reloaded.ownerText, createSession: true } });
  assert.notEqual(renewalForPin(creating, history)?.textWindow, window.tag);
  assert.equal(renewalForPin(creating, { ...history, beforeCreation: true })?.textWindow, window.tag);
  const { planCreationUpgrade } = await import("../src/opencode/model-access.js");
  const upgrade = () => planCreationUpgrade(db, reloaded, history);
  assert.throws(upgrade);
  change(true);
  const approved = upgrade();
  assert.equal(approved.pin.ownerText!.createSession, true);
  assert.deepEqual(approved.pin.ownerText!.models, grant);
  assert.equal(approved.change.window, window.tag);
  assert.equal(approved.change.expected.permissionRevision, 1);
  assert.deepEqual(approved.pin, creating);
  const { planInputUpgrade } = await import("../src/opencode/model-access.js");
  const textOrigin = { ...history, beforeCreation: true as const };
  const inputs = { compact: true, files: true } as const;
  const rich = planInputUpgrade(db, creating, textOrigin, inputs);
  assert.deepEqual(rich.pin.ownerText, { ...creating.ownerText, ...inputs });
  assert.equal(rich.change.window, window.tag);
  assert.equal(rich.change.checkpoint, checkpointDigest(oldHistory));
  assert.equal(rich.change.expected.permissionRevision, 1);
  assert.notEqual(renewalForPin(rich.pin, textOrigin)?.textWindow, window.tag);
  assert.equal(renewalForPin(rich.pin, { ...textOrigin, beforeInputs: true })?.textWindow, window.tag);
  const restarted = { ...rich.pin, pid: 300, ppid: 301 };
  const prior = inputTransition(creating, textOrigin, restarted);
  assert.deepEqual(prior, { ...textOrigin, beforeInputs: true });
  assert.deepEqual(inputTransition(restarted, prior, creating), textOrigin);
  assert.throws(() => inputTransition(restarted, textOrigin, creating));
  assert.throws(() => inputTransition(creating, textOrigin, { ...restarted, target: { ...restarted.target, projectID: "other" } }));
  for (const change of [{ createSession: undefined }, { ownerId: 5454 }, { models: { ...grant, ids: ["v1"] } }])
    assert.throws(() => inputTransition(creating, textOrigin, { ...restarted, ownerText: { ...restarted.ownerText!, ...change } }));
  assert.throws(() => planInputUpgrade(db, creating, history, inputs));
  assert.throws(() => planInputUpgrade(db, creating, textOrigin, {}));
  assert.throws(() => planInputUpgrade(db, { ...creating, expires: Date.now() + 1000 }, textOrigin, inputs));
  assert.throws(() => planInputUpgrade(db, { ...creating, ownerText: { ...creating.ownerText!,
    models: { ...grant, ids: ["v1"] } } }, textOrigin, inputs));
  assert.throws(() => planCreationUpgrade(db, reloaded, { ...history, pid: 39 }));
  assert.throws(() => planCreationUpgrade(db, approved.pin, history));
  assert.throws(() => planCreationUpgrade(db, { ...reloaded, target: { ...reloaded.target, projectID: "other" } }, history));
  assert.equal(db.prepare("SELECT total_changes()").pluck().get(), before);
  assert.deepEqual(journal().boundary(b.id), oldHistory);
  for (const mismatch of ["witness", "project", "peer", "id"] as const) {
    f.flags.mismatch = mismatch;
    f.restart();
    assert.deepEqual(journal().gatewayBindings(), [], mismatch);
  }
  f.flags.mismatch = undefined;
  f.restart();
  await f.state.router.sync();
  const shown = await f.send("/menu");
  assert.ok(shown.buttons?.some(button => button.label === "Модель"));
  await f.send("/model qa/org/v2");
  await f.send("selected");
  assert.equal(f.calls.at(-1)?.model.modelID, "org/v2");
  change(false);
  assert.throws(upgrade);
  assert.ok(!(await f.send("/menu")).buttons?.some(button => button.label === "Модель"));
  await f.send("continue current");
  change(true);
  await f.send("/model qa/v1");
  await f.send("back to first");
  assert.deepEqual(f.calls.map(x => x.model.modelID), ["v1", "org/v2", "org/v2", "v1"]);
  assert.deepEqual(f.published.map(m => m.view.text).filter(s => s.startsWith("reply ")),
    ["reply 1", "reply 2", "reply 3", "reply 4"]);
  const latest = journal().boundary(b.id);
  assert.deepEqual({ ...latest, observed: latest.observed.slice(0, oldHistory.observed.length) }, oldHistory);
});

test("model permissions on a renewed text session retain historical proofs for previously answered prompts", async t => {
  const f = await scenario(t, false);
  const journal = () => openCodeJournal(f.state.store)!;
  const b = journal().byPeer(peerId)!;
  for (let i = 0; i < 3; i++) f.desktop();
  const saved = (await f.state.session.read()).checkpoint;
  assert.equal(saved.ids.length, 2);
  assert.equal(saved.observed.length, 6);
  // Older releases settled these replies before recording their parents.
  // Only the separate renewal evidence authenticates those two prompts.
  const missing = [0, 4];
  const legacy = missing.map(i => {
    const id = saved.observed[i]!.id;
    saved.observed[i] = { id };
    return { id, partId: "prt_" + id, sha256: createHash("sha256").update("manual").digest("hex") };
  });
  assert.equal(saved.observed.filter(m => m.settled).length, 4);
  journal().advance(b.id, saved);
  const checkpoint = checkpointDigest(saved);
  const renewal = { bindingId: b.id, checkpoint, previous: null, observed: saved.observed.length, legacy };
  const window = renewalForPin(f.pin(renewal))!;
  journal().renew(b, window, 30);
  replaceModelAccess(f.state.store["db"], { expected: b, window: window.tag, checkpoint, models: grant });
  f.flags.renewal = renewal;
  f.flags.approved = true;
  f.restart();
  await f.state.router.sync();
  assert.deepEqual(journal().boundary(b.id), saved);
  assert.equal(journal().admission(journal().byPeer(peerId)!).legacyTextCount, 8);
  const menu = await f.send("/menu", { eventId: "message:40" });
  const action = menu.buttons!.find(button => button.label === "Модель")!.action;
  const models = await f.send("", { eventId: "callback:renewed-model", action });
  const choice = models.buttons!.find(button => button.label.includes("org/v2"))!.action;
  await f.send("", { eventId: "callback:renewed-select", action: choice });
  await f.send("first new prompt");
  assert.deepEqual(f.calls.map(c => c.model.modelID), ["org/v2"]);
  assert.deepEqual(f.published.map(m => m.view.text).filter(text => /^(on PC|reply )/.test(text)), ["reply 1"]);
  const latest = journal().boundary(b.id);
  assert.deepEqual(latest.observed.slice(0, saved.observed.length), saved.observed);
  (f.events[6] as { parts: { text: string }[] }).parts[0]!.text = "edited";
  f.restart();
  await assert.rejects(f.state.session.attach(latest, undefined, 8), /history gap/);
  assert.equal(f.calls.length, 1);
});

test("shared model controls on OpenCode", async t => {
  const f = await scenario(t);
  const id = openCodeJournal(f.state.store)!.byPeer(peerId)!.id;
  await exerciseModelControls({
    open: "Модель", path: ["2. org/v2"], primary: "qa/v1", alternate: "qa/org/v2",
    async dispatch(input) {
      const start = f.published.length;
      await f.send(input.text, input);
      return f.published.slice(start).at(-1)?.view;
    },
    async setAccess(enabled) {
      const journal = openCodeJournal(f.state.store)!;
      replaceModelAccess(f.state.store["db"], { expected: journal.byPeer(peerId)!,
        checkpoint: checkpointDigest(journal.boundary(id)), window: null, models: enabled ? grant : null });
      f.flags.approved = enabled;
      f.restart();
      await f.state.router.sync();
      await f.state.worker.flush();
    },
    effects() {
      const choice = f.state.store.getValue<{ id: string }>("oc-model-choice:" + id);
      return { selected: choice ? providerID + "/" + choice.id : null, prompts: f.calls.length, reads: f.flags.list };
    },
  });
  await f.send("actual request");
  assert.deepEqual(f.calls.map(c => c.model.modelID), ["org/v2"]);
});

test("revoked selectors stay unusable after a fresh pin, a restart and an identical grant", async t => {
  const f = await scenario(t);
  const old = (await f.send("/menu")).buttons!.find(b => b.label === "Модель")!.action;
  const oldChoice = (await f.send("/models")).buttons![1]!.action;
  const change = (models: typeof grant | null) => {
    const journal = openCodeJournal(f.state.store)!;
    const b = journal.byPeer(peerId)!;
    return replaceModelAccess(f.state.store["db"], {
      expected: b, checkpoint: checkpointDigest(journal.boundary(b.id)), window: null, models,
    });
  };
  const first = change(null);
  assert.equal(openCodeJournal(f.state.store)!.gatewayBindings().length, 0);
  f.flags.approved = false;
  f.restart();
  assert.equal((await f.send("/menu")).buttons?.some(b => b.label === "Модель"), false);
  const calls = f.flags.list;
  assert.match((await f.send("", { action: old, eventId: "callback:denied" })).text, /недоступна/u);
  await f.send("text only", { eventId: "message:50" });
  assert.equal(f.flags.list, calls);
  const again = change(grant);
  assert.equal(first.id, again.id);
  assert.equal(again.permissionRevision, 2);
  assert.equal(openCodeJournal(f.state.store)!.gatewayBindings().length, 0);
  f.flags.approved = true;
  f.restart();
  await f.state.router.sync();
  await f.state.worker.flush();
  assert.match((await f.send("", { action: old, eventId: "callback:expired" })).text, /недоступна/u);
  assert.match((await f.send("", { action: oldChoice, eventId: "callback:choice" })).text, /устарел/u);
  assert.equal(f.flags.list, calls);
  const fresh = (await f.send("/menu")).buttons!.find(b => b.label === "Модель")!.action;
  assert.notEqual(fresh, old);
  const picker = await f.send("", { action: fresh, eventId: "callback:new" });
  await f.send("", { action: picker.buttons![1]!.action, eventId: "callback:apply" });
  await f.send("chosen");
  assert.deepEqual(f.calls.map(c => [c.parts[0].text, c.model.modelID]), [["text only", "v1"], ["chosen", "org/v2"]]);
  assert.equal(f.published.filter(m => m.view.text === "reply 1").length, 1);
});

test("a text-only chat can gain, lose and regain model access without rewriting history or repeating replies", async t => {
  const f = await scenario(t, false);
  await f.send("first");
  const original = openCodeJournal(f.state.store)!.byPeer(peerId)!;
  const saved = openCodeJournal(f.state.store)!.boundary(original.id);
  const update = async (enable: boolean) => {
    const journal = openCodeJournal(f.state.store)!;
    const expected = journal.byPeer(peerId)!;
    const checkpoint = journal.boundary(expected.id);
    replaceModelAccess(f.state.store["db"], { expected, checkpoint: checkpointDigest(checkpoint), window: null,
      models: enable ? grant : null });
    f.flags.approved = enable;
    f.restart();
    await f.state.router.sync();
    await f.state.worker.flush();
    const current = openCodeJournal(f.state.store)!;
    assert.deepEqual(current.boundary(original.id), checkpoint);
    assert.equal(current.admission(current.byPeer(peerId)!).legacyTextCount, 4);
    assert.equal((await f.send("/menu")).buttons?.some(b => b.label === "Модель"), enable);
  };
  await update(true);
  await f.send("/model qa/v1");
  await f.send("second");
  await update(false);
  await f.send("third");
  await update(true);
  await f.send("/model qa/org/v2");
  await f.send("fourth");
  assert.deepEqual(f.calls.map(c => c.model.modelID), ["v1", "v1", "v1", "org/v2"]);
  const latest = openCodeJournal(f.state.store)!.boundary(original.id);
  assert.deepEqual({ ...latest, observed: latest.observed.slice(0, saved.observed.length) }, saved);
  assert.deepEqual(f.published.map(m => m.view.text).filter(s => s.startsWith("reply ")), ["reply 1", "reply 2", "reply 3", "reply 4"]);
});

test("revoking VK model selection keeps the approved Desktop model and later manual input", async t => {
  const f = await scenario(t);
  const old = (await f.send("/menu")).buttons!.find(b => b.label === "Модель")!.action;
  await f.send("/model qa/org/v2");
  await f.send("use second");
  assert.equal(f.calls.at(-1)?.model.modelID, "org/v2");
  const journal = openCodeJournal(f.state.store)!;
  const expected = journal.byPeer(peerId)!;
  const checkpoint = checkpointDigest(journal.boundary(expected.id));
  const changed = replaceModelAccess(f.state.store["db"], { expected, checkpoint, window: null, models: null });
  assert.equal(changed.models, undefined);
  const lists = f.flags.list;
  f.restart();
  assert.deepEqual(openCodeJournal(f.state.store)!.gatewayBindings().map(b => b.id), [expected.id]);
  const manager = await f.send("/opencode", { peerId: access.ownerId });
  assert.doesNotMatch(manager.text, /Выбор модели через/u);
  const menu = await f.send("/menu");
  assert.doesNotMatch(JSON.stringify(menu.buttons), /oc:models:/u);
  assert.match(menu.text, /qa\/org\/v2/u);
  assert.match((await f.send("", { action: old, eventId: "callback:older" })).text, /недоступна/u);
  await f.send("/model qa/v1");
  await f.send("/models");
  await f.send("use current");
  assert.deepEqual(f.calls.map(c => [c.parts[0].text, c.model.modelID]), [["use second", "org/v2"], ["use current", "org/v2"]]);
  f.desktop();
  await f.state.router.sync();
  await f.state.worker.flush();
  await f.send("use manual");
  assert.equal(f.calls.length, 3);
  assert.equal(f.calls.at(-1)?.model.modelID, "v1");
  assert.equal(f.flags.list, lists);
  assert.deepEqual(f.published.map(m => m.view.text).filter(s => s.startsWith("reply ")), ["reply 1", "reply 2", "reply 3"]);
});

test("a delayed VK model command cannot arm the next prompt or extend its own deadline", async t => {
  const s = await scenario(t);
  const old = { vkSentAtMs: Date.now() - 180_000, eventId: "message:80" };
  assert.match((await s.send("/model qa/org/v2", old)).text, /Срок команды \/model истёк/);
  assert.equal(s.flags.list, 0);
  await s.send("fresh");
  assert.equal(s.calls[0]?.model.modelID, "v1");
  const future = { vkSentAtMs: Date.now() + 600_000, eventId: "message:90" };
  s.jump();
  await s.send("/model qa/org/v2", future);
  assert.equal(s.flags.list, 0);
});

test("OpenCode model choice is scoped, is not itself a prompt and is confirmed by the actual reply", async t => {
  const f = await scenario(t);
  assert.equal(f.flags.list, 0);
  const menu = await f.send("/model");
  assert.match(menu.text, /^Модели OpenCode · 1\/1\n\nСтандартный режим/u);
  assert.match(menu.text, /qa\/org\/v2/);
  assert.equal(menu.buttons?.length, 3);
  assert.equal(menu.buttons?.at(-1)?.label, "Меню задачи");
  assert.doesNotMatch(JSON.stringify(menu), /other|not public/);
  const token = menu.buttons![1]!.action;
  const chosen = await f.send("", { eventId: "callback:pick", action: token });
  assert.match(chosen.text, /следующ/iu);
  assert.equal(f.calls.length, 0);
  assert.doesNotMatch(chosen.text, /подтверждена/iu);
  const stale = await f.send("", { eventId: "callback:again", action: token });
  assert.match(stale.text, /устарел/iu);
  await f.send("real input", { eventId: "message:41" });
  assert.deepEqual(f.calls.map(c => [c.model, c.agent, c.parts[0].text]),
    [[{ providerID, modelID: "org/v2" }, "build", "real input"]]);
  const confirmations = () => f.published.filter(m => m.peer === peerId && /подтверждена.*qa\/org\/v2/iu.test(m.view.text));
  assert.equal(confirmations().length, 1);
  assert.ok(f.published.some(m => m.view.text === "reply 1"));
  f.restart();
  await f.state.router.sync();
  await f.state.worker.flush();
  await f.send("real input", { eventId: "message:41" });
  assert.equal(confirmations().length, 1);
  assert.deepEqual(traceOpenCode(f.file, peerId, 41)!.fragments.map(d => d.state), ["delivered", "delivered"]);
  await f.send("/model qa/v1");
  await f.send("original model");
  assert.deepEqual(f.calls.map(c => c.model.modelID), ["org/v2", "v1"]);
});

test("a hidden VK end position orders a model callback by its confirmation before the next input", async t => {
  const f = await scenario(t);
  const menu = await f.send("/model", { eventId: "message:40" });
  f.flags.floor = "hidden";
  const answer = await f.send("", { eventId: "callback:choice", action: menu.buttons![1]!.action });
  assert.match(answer.text, /выбрана qa\/org\/v2/u);
  const replay = await f.send("", { eventId: "callback:duplicate", action: menu.buttons![0]!.action });
  assert.match(replay.text, /устарел/iu);
  const early = await f.send("delayed", { eventId: "message:39" });
  assert.match(early.text, /не отправлен/iu);
  assert.equal(f.calls.length, 0);
  await f.send("selected");
  await f.send("/model qa/v1");
  await f.send("next");
  assert.deepEqual(f.calls.map(c => c.model.modelID), ["org/v2", "v1"]);
});

test("OpenCode model rejects unsupported choices and never claims a substituted assistant was requested", async t => {
  const f = await scenario(t);
  await f.send("/model qa/org/v2", { senderId: 88 });
  assert.equal(f.flags.list, 0);
  for (const invalid of ["/model alt/v1", "/model qa/other", "/model qa/org/v2 high", "/model qa/org/v2 extra"])
    assert.match((await f.send(invalid)).text, /недоступ|не выбран/iu);
  f.flags.connected = false;
  assert.match((await f.send("/model")).text, /недоступ/iu);
  f.flags.connected = true;
  f.flags.busy = true;
  assert.match((await f.send("/model qa/org/v2")).text, /недоступ|свободн/iu);
  f.flags.busy = false;
  await f.send("/model qa/org/v2");
  f.flags.otherModel = true;
  await f.send("prompt");
  assert.deepEqual(f.calls.map(c => c.model.modelID), ["org/v2"]);
  const output = f.published.map(m => m.view.text).join("\n");
  assert.match(output, /модель не подтверждена/iu);
  assert.doesNotMatch(output, /wrong|not public/u);
});

test("model choice cannot follow an intervening Desktop turn, expired grant, connection or catalog change", async t => {
  for (const change of ["manual", "expiry", "restart", "unavailable", "at-submit", "at-history", "revoke"]) {
    const f = await scenario(t);
    await f.send("/model qa/org/v2");
    if (change === "manual") f.desktop();
    if (change === "expiry") f.jump();
    if (change === "restart") f.restart();
    if (change === "unavailable") f.flags.connected = false;
    if (change === "at-submit") f.flags.disappear = true;
    if (change === "at-history") f.flags.concurrent = true;
    if (change === "revoke") { f.flags.approved = false; f.restart(); }
    await f.send("must not run");
    assert.deepEqual(f.calls, [], change);
    assert.ok(f.published.some(item => /не отправлен/u.test(item.view.text)), change);
    const b = openCodeJournal(f.state.store)!.byPeer(peerId)!;
    assert.equal(openCodeJournal(f.state.store)!.pending(b.id).length, 0, change);
  }
});

test("catalog projects only the approved, connected text models of the pinned provider", async () => {
  for (const invalid of [["v1", "v1"], ["v1", "/model"], ["v1", "a b"], ["v1", "sk-mockmockmock"], []])
    assert.throws(() => modelGrant.parse({ providerID, ids: invalid }));
  const options = async (models: unknown, count = 1) => availableModels({ grant, provider: { list: async () => ({
    data: { connected: ["qa", "elsewhere"], all: Array.from({ length: count }, () => ({ id: providerID, models })) },
  }) } });
  assert.deepEqual(await options({ v1: { id: "v1" } }, 2), []);
  for (const item of [{ id: "wrong" }, { status: "deprecated" }, { experimental: true }, { providerID: "elsewhere" },
    { modalities: { input: ["image"], output: ["text"] } }])
    assert.deepEqual(await options({ v1: { id: "v1", ...item }, "org/v2": { id: "org/v2" } }), ["org/v2"]);
  assert.deepEqual(await availableModels({ grant, provider: { list: async () => { throw Error("unavailable"); } } }), []);
});

test("V1 file support requires one consistent model declaration for the full prompt", async () => {
  const select = (fields: object, required: ("image" | "pdf")[]) => availableModels({ grant, provider: {
    list: async () => ({ data: { connected: [providerID], all: [{ id: providerID, models: {
      v1: { id: "v1", providerID, status: "active", ...fields },
    } }] } }),
  } }, required);
  const capabilities = { attachment: true, input: { text: true, image: true, pdf: true }, output: { text: true } };
  const flat = { attachment: true, modalities: { input: ["text", "image", "pdf"], output: ["text"] } };
  for (const model of [flat, { capabilities }, { ...flat, capabilities }])
    assert.deepEqual(await select(model, ["image", "pdf"]), ["v1"]);
  const imageOnly = { ...capabilities, input: { text: true, image: true, pdf: false } };
  assert.deepEqual(await select({ capabilities: imageOnly }, ["image"]), ["v1"]);
  for (const model of [{ capabilities: imageOnly }, { ...flat, capabilities: imageOnly },
    { attachment: false, capabilities }, { capabilities: { ...capabilities, attachment: false } },
    { attachment: true, capabilities: { input: capabilities.input, output: capabilities.output } }])
    assert.deepEqual(await select(model, ["image", "pdf"]), []);
  for (const model of [{ ...capabilities, output: { text: false } }, { ...capabilities, input: { text: false, image: true } }])
    assert.deepEqual(await select({ capabilities: model }, []), []);
});

test("insufficient history space cancels a one-shot model choice without a fallback or retry", async t => {
  const f = await scenario(t);
  await f.send("/model qa/org/v2");
  Object.assign(f.events[0]!, { metadata: "x".repeat(1_988_000) });
  const declined = await f.send("я".repeat(5000), { eventId: "message:51" });
  assert.match(declined.text, /предел.*истории.*не отправлен/iu);
  assert.equal(f.calls.length, 0);
  f.restart();
  await f.send("я".repeat(5000), { eventId: "message:51" });
  await f.send("no fallback");
  assert.equal(f.calls.length, 0);
  await f.send("/model qa/v1");
  await f.send("new request");
  assert.deepEqual(f.calls.map(c => [c.parts[0].text, c.model.modelID]), [["new request", "v1"]]);
});

test("OpenCode menu distinguishes the actual model from a one-shot selection and returns without spending it", async t => {
  const f = await scenario(t);
  const choice = await f.send("/model qa/org/v2");
  const back = choice.buttons?.find(button => button.label === "Меню задачи");
  assert.ok(back);
  const home = await f.send("", { eventId: "callback:back", action: back.action });
  assert.match(home.text, /Модель: qa\/v1[\s\S]*Следующий ход: qa\/org\/v2/u);
  assert.deepEqual(await f.send("/menu"), home);
  assert.equal(f.calls.length, 0);
  await f.send("use selection");
  assert.deepEqual(f.calls.map(c => c.model.modelID), ["org/v2"]);
  const after = await f.send("/menu");
  assert.doesNotMatch(after.text, /Следующий ход:/u);
  assert.match(after.text, /Модель: qa\/org\/v2/u);
});

test("OpenCode menu hides stale or unavailable model choices after a changed session or catalog", async t => {
  for (const change of ["provider", "expiry", "desktop", "connection", "busy"]) {
    const f = await scenario(t);
    await f.send("/model qa/org/v2");
    if (change === "provider") f.flags.connected = false;
    if (change === "expiry") f.jump();
    if (change === "desktop") f.desktop();
    if (change === "connection") f.restart();
    if (change === "busy") f.flags.busy = true;
    const menu = await f.send("/menu");
    assert.doesNotMatch(menu.text, /org\/v2|not public/);
    assert.match(menu.text, /выбор модели устарел/iu);
    if (change === "provider" || change === "busy") {
      assert.equal(menu.buttons?.some(b => b.label === "Модель"), false);
      assert.equal((await f.send("/status")).buttons?.some(b => b.label === "Модель"), false);
    }
    assert.equal(f.calls.length, 0);
  }
});

test("task help and buttons follow the same busy state and available model list", async t => {
  const f = await scenario(t);
  const home = await f.send("/menu");
  const commands = home.buttons!.find(b => b.label === "Команды")!.action;
  const models = home.buttons!.find(b => b.label === "Модель")!.action;
  assert.match((await f.send("/help")).text, /^\/models\b/mu);
  f.flags.busy = true;
  const busy = await f.send("", { action: commands, eventId: "callback:busy-help" });
  assert.match(busy.text, /^\/menu\b/mu);
  assert.doesNotMatch(busy.text, /^\/models?\b/mu);
  assert.equal(busy.text, (await f.send("/help")).text);
  assert.equal((await f.send("/menu")).buttons?.some(b => b.label === "Модель"), false);
  const stale = await f.send("", { action: models, eventId: "callback:busy-list" });
  assert.doesNotMatch(stale.text, /qa\/org\/v2/u);
  f.flags.busy = false;
  f.flags.connected = false;
  assert.doesNotMatch((await f.send("/help")).text, /^\/models?\b/mu);
  f.flags.connected = true;
  const restored = await f.send("/help");
  assert.match(restored.text, /^\/model\b/mu);
  assert.match(restored.text, /^\/models\b/mu);
  assert.doesNotMatch(JSON.stringify(restored), /not public|options/u);
  assert.equal(f.calls.length, 0);
});

test("an offline model cannot make its shared alias point at a different online choice", async t => {
  const f = await scenario(t, true, { providerID, ids: ["v1", "offline/v2", "org/v2"] });
  const menu = await f.send("/models");
  assert.match(menu.text, /1\. v1\n\/model qa\/v1\n\/model v1\n\n2\. org\/v2\n\/model qa\/org\/v2$/u);
  assert.doesNotMatch(menu.text, /offline|\/model v2/u);
  assert.match((await f.send("/model v2")).text, /неоднозначно/u);
  assert.equal(f.calls.length, 0);
  await f.send("/model qa/org/v2");
  await f.send("chosen by full ID");
  assert.deepEqual(f.calls.map(c => c.model), [{ providerID, modelID: "org/v2" }]);
});

test("short model selection follows the same one-use grant and reports unsupported effort", async t => {
  const f = await scenario(t);
  const menu = await f.send("/models");
  assert.match(menu.text, /1\. v1\n\/model qa\/v1\n\/model v1\n\n2\. org\/v2\n\/model qa\/org\/v2\n\/model v2$/u);
  assert.match(menu.text, /уровень рассуждения недоступен/iu);
  assert.match((await f.send("/model v2 max")).text, /уровень рассуждения недоступен/iu);
  assert.equal(f.calls.length, 0);
  assert.match((await f.send("/model V2")).text, /выбрана qa\/org\/v2/u);
  await f.send("run chosen");
  assert.deepEqual(f.calls.map(c => c.model), [{ providerID, modelID: "org/v2" }]);
});

test("the shared /models command lists an admitted catalog and can never apply a selection", async t => {
  const f = await scenario(t);
  const help = await f.send("/help");
  assert.match(help.text, /\/models\b/u);
  const list = await f.send("/models");
  assert.match(list.text, /\/model qa\/org\/v2/u);
  const legacy = await f.send("/model");
  assert.equal(legacy.text, list.text);
  assert.deepEqual(legacy.buttons?.map(b => b.label), list.buttons?.map(b => b.label));
  const before = f.flags.list;
  assert.match((await f.send("/models qa/org/v2")).text, /без параметров/u);
  assert.equal(f.flags.list, before);
  assert.equal(f.calls.length, 0);
  await f.send("test default");
  assert.deepEqual(f.calls.map(c => c.model), [{ providerID, modelID: "v1" }]);
});

test("OpenCode model menu button uses the same command path and partial choices do not silently fall back", async t => {
  const f = await scenario(t);
  const menu = await f.send("/menu");
  const show = menu.buttons?.find(b => b.label === "Модель");
  assert.ok(show);
  const status = await f.send("/status");
  assert.match(status.text, /Последнее подтверждение/);
  assert.deepEqual(status.buttons?.find(b => b.label === "Модель"), show);
  assert.equal(f.calls.length, 0);
  const picker = await f.send("", { action: show.action, eventId: "callback:catalog" });
  assert.match(picker.text, /\/model qa\/org\/v2/);
  const action = picker.buttons![1]!.action;
  await f.send("/model qa/v1");
  assert.match((await f.send("", { action, eventId: "callback:previous" })).text, /устарел/iu);
  f.flags.disappear = true;
  await f.send("catalog disappeared");
  f.flags.disappear = false;
  f.flags.connected = true;
  await f.send("no hidden retry");
  assert.equal(f.calls.length, 0);
  await f.send("/model qa/v1");
  await f.send("explicit");
  assert.deepEqual(f.calls.map(c => c.parts[0].text), ["explicit"]);
});

test("a recovered VK prompt cannot spend a later text or button model selection", async t => {
  for (const source of ["command", "callback"]) {
    const f = await scenario(t);
    if (source === "command") {
      await f.send("/model qa/org/v2", { eventId: "message:55" });
    } else {
      const menu = await f.send("/model");
      f.flags.floor = 55;
      await f.send("", { action: menu.buttons![1]!.action, eventId: "callback:choose" });
    }
    const older = await f.send("history replay", { eventId: "message:54" });
    assert.equal(f.calls.length, 0, source);
    assert.match(older.text, /не отправлен/iu);
    await f.send("intended", { eventId: "message:61" });
    assert.deepEqual(f.calls.map(c => [c.parts[0].text, c.model.modelID]), [["intended", "org/v2"]]);
    f.restart();
    await f.send("even older", { eventId: "message:53" });
    assert.equal(f.calls.length, 1);
  }
});

test("older model commands cannot replace a newer selection or arm after a later accepted prompt", async t => {
  const f = await scenario(t);
  await f.send("/model qa/org/v2", { eventId: "message:40" });
  assert.match((await f.send("/model qa/v1", { eventId: "message:38" })).text, /устарел/iu);
  await f.send("first", { eventId: "message:48" });
  assert.match((await f.send("/model qa/v1", { eventId: "message:46" })).text, /устарел/iu);
  await f.send("second");
  assert.deepEqual(f.calls.map(c => c.model.modelID), ["org/v2", "org/v2"]);
});

test("a model button rechecks the saved card and the latest submitted position after a delayed VK read", async t => {
  for (const change of ["withdrawn", "submitted"]) {
    const f = await scenario(t);
    const menu = await f.send("/model");
    const store = f.state.store;
    const binding = openCodeJournal(store)!.byPeer(peerId)!;
    let reads = 0;
    f.flags.onFloor = () => {
      reads++;
      if (change === "withdrawn") store.setValue("oc-model-card:" + binding.id, null);
      else store.setValue("oc-model-order:" + binding.id, { chosen: binding.floor, submitted: 50 });
    };
    const stale = await f.send("", { action: menu.buttons![1]!.action, eventId: "callback:delayed" });
    assert.equal(reads, 1);
    assert.match(stale.text, /устарел/iu);
    assert.equal(store.getValue("oc-model-choice:" + binding.id), null);
    if (change === "submitted")
      assert.equal(store.getValue<{ submitted: number }>("oc-model-order:" + binding.id)?.submitted, 50);
    await f.send("unchanged", { eventId: "message:60" });
    assert.deepEqual(f.calls.map(c => c.model.modelID), ["v1"]);
  }
});

test("a model button requires a VK history position no earlier than its delivered card", async t => {
  const f = await scenario(t);
  const menu = await f.send("/model", { eventId: "message:40" });
  f.flags.floor = 39;
  const stale = await f.send("", { action: menu.buttons![1]!.action, eventId: "callback:lagging" });
  assert.match(stale.text, /устарел|недоступ/iu);
  await f.send("unchanged");
  assert.deepEqual(f.calls.map(c => c.model.modelID), ["v1"]);
});
