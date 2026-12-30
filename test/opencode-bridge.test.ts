import { openCodeJournal, openCodeStorage } from "../src/opencode/journal.js";
import { ApplicationRegistry } from "../src/bridge/applications.js";
import { openCodeApplication } from "../src/opencode/application.js";
import test from "node:test";
import assert from "node:assert/strict";
import { exerciseInputContract } from "./support/application-input-contract.js";
import { exercisePublication } from "./support/application-publication-contract.js";
import { exerciseDeliveryContract, exerciseDeliveryDisconnect } from "./support/application-delivery-contract.js";
import { randomUUID } from "node:crypto";
import { basename, join } from "node:path";
import { tmpdir } from "node:os";
import { mkdtempSync } from "node:fs";
import Database from "better-sqlite3";
import { APIError, VK } from "vk-io";
import { DesktopVkGateway, vkSendParams } from "../src/platforms/vk/desktop-gateway.js";
import { loadDesktopBridgeConfig } from "../src/bridge/config.js";
import { BridgeStore } from "../src/bridge/store.js";
import { BridgeRuntime } from "../src/bridge/runtime.js";
import { traceOpenCode } from "../src/opencode/journal.js";
import { inspectOpenCodeJournal } from "../src/opencode/inspection.js";
import { ChatHistoryDeniedError, type BridgeChat, type BridgeInput, type View } from "../src/bridge/contracts.js";
import { TaskManager } from "../src/bridge/manager.js";
import { AccessGate, DeliveryWorker } from "../src/bridge/delivery.js";
import type { CodexTasks, SubmitTaskRequest } from "../src/core/codex-tasks.js";
import { OpenCodeRouter, type OpenCodePilot } from "../src/opencode/router.js";
import { CreationJournal } from "../src/opencode/creation-journal.js";
import { planCreatedAccess } from "../src/opencode/created-access.js";
import { replaceModelAccess } from "../src/opencode/model-access.js";
import { creationTitle, type CreationRecord } from "../src/opencode/creation.js";
import { checkpointDigest, OpenCodeSession, prepareText, textInputSchema, type SessionClient, type TextInput } from "../src/opencode/session.js";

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
    parts: body.parts.map(p => ({ ...p, sessionID, messageID: id })) };
}

async function scenario(t: { after(fn: () => void): void }, dashboard = false, ownerText = false, compact = false, files = false, persistent = false,
  createSession?: NonNullable<ReturnType<OpenCodePilot["connection"]>>["createSession"],
  first?: "created" | "choose" | "revoked" | "concurrent" | "unapproved",
  existing?: { floor: number | "hidden"; onCheck?: (check: number, messages: unknown[]) => void }) {
  const file = join(mkdtempSync(join(tmpdir(), "pilot-")), "journal.db");
  // Normal receipts follow all synthetic inbound positions. Individual
  // staleReceipt tests explicitly simulate an older response or readback.
  let vkFloor = 1000;
  const baseline = answer("msg_before", "do not deliver");
  const ticket = { id: randomUUID(), at: Date.now() };
  const models = first === "choose" || first === "revoked" ? { providerID: "qa", ids: ["small", "large"] } : undefined;
  const parent = { source: randomUUID(), peerId: peer + 1, sessionID: "ses_Project" };
  if (models) {
    const seed = new BridgeStore(file, { applications: [openCodeStorage(true)] });
    try {
      seed.recover();
      const journal = openCodeJournal(seed)!;
      journal.scopeToCatalog(() => true);
      const boundary = { ids: ["msg_q", "msg_a"], fingerprint: "1".repeat(64), observed: [] };
      const b = journal.bind({ owner: 42, group: 101, peerId: parent.peerId, source: parent.source, floor: 1,
        target: { ...target, sessionID: parent.sessionID }, ownerText: true, models, boundary,
        ...(compact && { compact: true as const }) });
      seed.setValue("oc-state:" + b.id, { state: "idle" });
    } finally { seed.close(); }
  }
  const witness = first ? { title: creationTitle(ticket), created: ticket.at, selection } : undefined;
  const messages: unknown[] = first ? [] : [initial(), { ...baseline, info: { ...baseline.info, parentID: "msg_control" } }];
  let creation: CreationRecord | undefined;
  const inputs: TextInput[] = [];
  const vk: { peerId: number; randomId: number; view: View }[] = [];
  const edits: { cmid: number; view: View }[] = [];
  const flags = { record: true, loseVK: false, offline: false, allowed: true, dropReceipt: false, authorized: true,
    staleReceipt: 0, memberChecks: 0, denied: false, reads: 0 };
  let clock = Date.now();
  const sdk: SessionClient = {
    get: async () => ({ data: { ...target, id: sessionID,
      ...(witness && { title: witness.title, time: { created: witness.created } }) } }), status: async () => ({ data: {} }),
    messages: async () => ({ data: messages }),
    promptAsync: async ({ body }) => {
      inputs.push(body);
      if (flags.record) {
        const result = answer("msg_final_" + inputs.length, "Ответ " + inputs.length);
        const entry = admitted(body);
        if (models) entry.info.model = body.model;
        messages.push(entry, { ...result, info: { ...result.info, parentID: body.messageID, ...(models && body.model) } });
      }
      return { response: { status: 204 } };
    },
  };
  let renewal: OpenCodePilot["renewal"];
  let grant: ConstructorParameters<typeof OpenCodeSession>[6];
  let position: number | "hidden" = existing?.floor ?? 7;
  let onMembers: (() => void) | undefined;
  let loader: BridgeChat["pilotFiles"];
  const chat = {
    edit: async (handle: { peerId: number; conversationMessageId: number }, view: View, authorize: () => Promise<void>) => {
      await authorize();
      assert.equal(handle.peerId, peer);
      edits.push({ cmid: handle.conversationMessageId, view });
    },
    pilotFiles: (input: BridgeInput) => loader!(input),
    pilotMembers: async () => {
      ++flags.memberChecks;
      existing?.onCheck?.(flags.memberChecks, messages);
      if (first === "concurrent" && flags.memberChecks === 2) messages.push(initial());
      if (first === "revoked" && flags.memberChecks === 2) {
        const journal = openCodeJournal(state.store)!;
        const b = journal.byPeer(parent.peerId)!;
        replaceModelAccess(state.store["db"], { expected: b, checkpoint: checkpointDigest(journal.boundary(b.id)),
          window: null, models: null });
      }
      onMembers?.();
      return flags.allowed ? [42, -101] : [42, -101, 3];
    },
    pilotFloor: async () => position,
    verifyPilotMarker: async () => true,
    send: async (peerId: number, view: View, randomId: number) => {
      vk.push({ peerId, randomId, view });
      if (flags.loseVK) throw Error("lost response");
      return { peerId, conversationMessageId: flags.staleReceipt || vk.length + vkFloor };
    },
    sendChecked: async (peerId: number, view: View, id: number, authorize: () => Promise<void>) => {
      await authorize();
      return chat.send(peerId, view, id);
    },
    findSent: async (peerId: number, view: View, id: number) => {
      ++flags.reads;
      if (flags.denied) throw new ChatHistoryDeniedError();
      const at = vk.findIndex(m => m.randomId === id && m.peerId === peerId && m.view.text === view.text);
      return at < 0 || flags.dropReceipt ? null : { peerId, conversationMessageId: flags.staleReceipt || at + 1 + vkFloor };
    },
  };
  const source = models ? ticket.id : randomUUID();
  let stateOfPair = { revision: randomUUID() as string, enabled: true };
  const control = { state: () => stateOfPair, set(revision: string, enabled: boolean) {
    assert.equal(revision, stateOfPair.revision);
    stateOfPair = { enabled, revision: randomUUID() };
  } };
  const boot = (extra: readonly OpenCodePilot[] = []) => {
    const store = new BridgeStore(file, { applications: [openCodeStorage(true)] });
    store.recover();
    if (first && first !== "unapproved" && !creation) {
      const journal = new CreationJournal(store, access, target);
      creation = journal.finish(journal.reserve(null, ticket.id, ticket.at), { state: "created", sessionID });
    }
    const provider = { list: async () => ({ data: { connected: ["qa"], all: [{ id: "qa", models: {
      small: { id: "small", providerID: "qa", status: "active", capabilities: {
        attachment: true, input: { text: true, image: true, pdf: true }, output: { text: true },
      } },
      ...(models && { large: { id: "large" } }),
    } }] } }) };
    const session = new OpenCodeSession(sdk, target, witness, ownerText, compact, models && { grant: models, provider },
      grant, files ? provider : undefined);
    const link = { epoch: randomUUID(), connectedAt: clock, attach: session.attach.bind(session), read: session.read.bind(session),
      ...(createSession ? { createSession } : {}),
      compact: (after: string) => session.compact(after, () => true),
      submit: (body: TextInput, after?: string) => session.submit(body, () => true, after), close: () => {} };
    const gateway = chat as unknown as BridgeChat;
    const applications = new ApplicationRegistry({ access, store, chat: gateway, now: () => clock,
      applications: [openCodeApplication({ pilots: [{ source, target, peerId: peer, ...(renewal ? { renewal } : {}),
      ...(creation && { creation }),
      ...(models && { projectParent: parent }),
      ...(ownerText ? { ownerText: { ...access, source, peerId: peer, ...(models && { models }), ...(compact ? { compact: true as const } : {}),
        ...(files ? { files: true as const } : {}), ...(createSession ? { createSession: true as const } : {}) } } : {}),
      ...(persistent ? { control } : {}),
      // A real control-only pin explicitly approves its test markers.
      ...(!ownerText && { permitsInput: (text: string) => text !== "unapproved marker" }),
      connection: () => flags.offline || !stateOfPair.enabled ? undefined : link, authorized: () => flags.authorized }, ...extra] })] });
    const router = applications.connection("opencode");
    assert.ok(router instanceof OpenCodeRouter);
    const gate = new AccessGate(access, store);
    const desktop = dashboard ? { capabilities: {}, listTasks: async () => [] } as unknown as CodexTasks :
      new Proxy({} as CodexTasks, { get(_, method) { throw Error("Unexpected Codex call " + String(method)); } });
    const manager = new TaskManager(access, desktop, gateway, store, gate, undefined, undefined, undefined,
      undefined, undefined, undefined, undefined, undefined, applications);
    const worker = new DeliveryWorker(gateway, store, gate, 0, () => clock, 100, applications);
    return { store, router, worker, manager, desktop, sdk, session, applications };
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
  if (!existing) assert.equal(!!openCodeJournal(state.store)!.byPeer(peer), !first || first === "created" || first === "choose");
  assert.equal(state.store.bindings().length, 0);
  return { get state() { return state; }, file, send, vk, edits, inputs, messages, flags, jump(ms = 60000) { clock += ms; },
    onMembers(check: () => void) { onMembers = check; },
    loadUsing(fn: NonNullable<BridgeChat["pilotFiles"]>) { loader = fn; },
    renew(floor: number | "hidden", previous: string | null = null) {
      const b = openCodeJournal(state.store)!.bindings()[0]!;
      const { digest: checkpoint, observed } = inspectOpenCodeJournal(file, target,
        { ...access, source, peerId: peer, compact: b.compact, files: b.files }).checkpoint;
      grant = { checkpoint, observed, legacy: [] };
      renewal = { bindingId: b.id, checkpoint, previous, tag: randomUUID().replaceAll("-", "").repeat(2) };
      position = floor;
      if (typeof floor === "number") vkFloor = floor;
      state.store.close();
      state = boot();
      return renewal.tag;
    },
    reboot(...extra: OpenCodePilot[]) { state.store.close(); state = boot(extra); } };
}

test("private OpenCode creation reserves before sending and checks a lost receipt after reboot without changing the route", async t => {
  const calls: string[] = [];
  const s = await scenario(t, false, true, false, false, true, async (ticket, mode) => {
    calls.push(mode + ":" + ticket.id);
    if (mode === "create") throw Error("simulated lost response");
    return { state: "found", sessionID: "ses_New" };
  });
  const before = openCodeJournal(s.state.store)!.bindings();
  const original = { target, pid: 8, ppid: 7, expires: null, texts: [],
    witness: { selection, prompt: "seed", answer: "ok" },
    ownerText: { ...access, peerId: peer, source: before[0]!.source, createSession: true as const } };
  const db = new Database(s.file, { readonly: true, fileMustExist: true });
  t.after(() => db.close());
  const next = (destination = peer + 1) => planCreatedAccess(db, original,
    new CreationJournal(s.state.store, access, target).current()!.ticket.id, destination);
  let pos = 20;
  const dm = async (text: string, action?: string) => {
    await s.send(++pos, text, { peerId: 42, ...(action ? { eventId: "callback:" + pos, action } : {}) });
    await s.state.worker.flush();
    return s.vk.at(-1)!.view;
  };
  const menu = await dm("/opencode");
  const entry = menu.buttons?.find(b => b.label === "Новая сессия");
  assert.ok(entry);
  const confirm = (await dm("", entry.action)).buttons!.find(b => b.label === "Создать")!;
  const other = (await dm("/new opencode")).buttons!.find(b => b.label === "Создать")!;
  assert.ok(confirm && other);
  await s.send(++pos, "", { action: confirm.action, eventId: "callback:public" });
  await s.send(++pos, "", { peerId: 42, senderId: 43, action: confirm.action, eventId: "callback:other" });
  assert.equal(calls.length, 0);
  assert.match((await dm("", confirm.action)).text, /не подтверждено/iu);
  await dm("", other.action);
  s.reboot();
  await dm("", confirm.action);
  assert.equal(calls.length, 1);
  assert.throws(() => next());
  const uncertain = await dm("/opencode new");
  assert.match(uncertain.text, /Создание не подтверждено/u);
  assert.doesNotMatch(uncertain.text, /Создать пустую/u);
  assert.ok(!uncertain.buttons?.some(b => b.label === "Создать"));
  const check = uncertain.buttons!.find(b => b.label === "Проверить создание")!;
  assert.ok(check);
  assert.match((await dm("", check.action)).text, /ses_New/u);
  await s.state.router.sync();
  const proposed = next();
  assert.deepEqual(proposed.target, { ...target, sessionID: "ses_New" });
  assert.equal(proposed.ownerText!.peerId, peer + 1);
  assert.notEqual(proposed.ownerText!.source, before[0]!.source);
  assert.equal(proposed.ownerText!.createSession, undefined);
  assert.equal(proposed.ownerText!.models, undefined);
  assert.deepEqual(proposed.witness.selection, selection);
  assert.deepEqual(next(), proposed);
  assert.throws(() => next(peer));
  assert.throws(() => planCreatedAccess(db, original, randomUUID(), peer + 1));
  assert.throws(() => planCreatedAccess(db, { ...original, ownerText: { ...original.ownerText, createSession: undefined } },
    proposed.ownerText!.source, peer + 1));
  assert.deepEqual(calls, [calls[0], calls[0]!.replace("create:", "check:")]);
  assert.deepEqual(openCodeJournal(s.state.store)!.bindings(), before);
  assert.equal(s.inputs.length, 0);
});

test("the creation preview opens only the approved child card and never creates or binds on navigation", async t => {
  const s = await scenario(t, false, true, false, false, true, async () => assert.fail("unexpected creation"));
  const journal = new CreationJournal(s.state.store, access, target);
  const source = randomUUID();
  const creation = journal.finish(journal.reserve(null, source, Date.now()), { state: "created", sessionID: "ses_Child" });
  const original = openCodeJournal(s.state.store)!.bindings();
  let pos = 50, allowed = true;
  const dm = async (text: string, action?: string) => {
    await s.send(++pos, text, { peerId: 42, ...(action ? { eventId: "callback:" + pos, action } : {}) });
    await s.state.worker.flush();
    return s.vk.at(-1)!.view;
  };
  const preview = () => dm("/opencode new");
  const jump = (v: View) => v.buttons?.find(button => button.label === "Открыть созданную");
  const pendingSetup = await preview();
  assert.equal(jump(pendingSetup), undefined);
  assert.match(pendingSetup.text, /Создать пустую.*\n\nПредыдущая сессия/u);
  assert.doesNotMatch(pendingSetup.text, /Создана сессия/u);
  assert.match(pendingSetup.text, /локальное подтверждение/u);
  const state = { revision: randomUUID(), enabled: true };
  const child: OpenCodePilot = {
    source, creation, target: { ...target, sessionID: "ses_Child" }, peerId: peer + 1,
    ownerText: { ...access, source, peerId: peer + 1 }, authorized: () => allowed,
    control: { state: () => state, set: () => assert.fail("unexpected control change") },
    connection: () => ({ epoch: source, close() {}, attach: async () => assert.fail("unexpected bind"),
      submit: async () => assert.fail("unexpected input"), read: async () => assert.fail("unexpected read") }),
  };
  s.reboot({ ...child, target: { ...child.target, projectID: "other" } });
  assert.equal(jump(await preview()), undefined);
  s.reboot({ ...child, creation: { ...creation, ticket: { ...creation.ticket, at: creation.ticket.at - 1 } } });
  assert.equal(jump(await preview()), undefined);
  s.reboot(child);
  const view = await preview();
  const button = jump(view);
  assert.ok(button);
  assert.match(view.text, /Создать пустую.*\n\nПредыдущая сессия/u);
  assert.doesNotMatch(view.text, /локальное подтверждение|Создана сессия|ses_Child/u);
  assert.ok(!view.text.includes(creation.ticket.id));
  assert.equal((await dm("/opencode new project " + basename(target.directory))).text, view.text);
  const cmd = "/opencode session Child";
  assert.ok(view.text.endsWith("\n" + cmd));
  assert.doesNotMatch(view.text, /[0-9a-f]{16}/u);
  const oldCommand = "/opencode " + button.action.slice("oc:pick:".length);
  for (const card of [await dm("", button.action), await dm(cmd), await dm(oldCommand)]) {
    assert.match(card.text, /Сессия ses_Child/u);
    assert.ok(card.buttons?.some(b => b.label === "Подключить обычный текст"));
  }
  await s.send(++pos, "/opencode new", { peerId: 42 });
  const queued = s.state.store.pendingDeliveries().find(d => d.peerId === 42 && jump(d.view));
  assert.ok(queued && s.state.router.accepts(queued));
  allowed = false;
  assert.equal(s.state.router.accepts(queued), false);
  const sent = s.vk.length;
  await s.state.worker.flush();
  assert.equal(s.vk.length, sent);
  const denied = await preview();
  assert.equal(jump(denied), undefined);
  assert.ok(!denied.text.includes(cmd));
  assert.match((await dm(cmd)).text, /Выбор недоступен/u);
  assert.match((await dm("", button.action)).text, /Выбор недоступен/u);
  assert.deepEqual(openCodeJournal(s.state.store)!.bindings(), original);
  assert.equal(s.inputs.length, 0);
});

test("OpenCode help and /new advertise the same readable manager preview without creating a session", async t => {
  const s = await scenario(t, false, true, false, false, true, async () => assert.fail("preview only"));
  const show = async (id: number, text: string, peerId = peer) => {
    await s.send(id, text, { peerId });
    await s.state.worker.flush();
    return s.vk.at(-1)!.view;
  };
  const command = "/opencode new project " + basename(target.directory);
  const help = await show(24, "/help");
  assert.equal(help.text.split("\n").at(-1), command);
  assert.match(help.text, /только текст/u);
  assert.match(help.text, /На вопросы и запросы разрешений отвечай в OpenCode Desktop/u);
  assert.equal((await show(25, "/new")).text.split("\n").at(-1), command);
  assert.ok((await show(26, "/opencode", 42)).text.split("\n").includes(command));
  const preview = await show(27, command, 42);
  assert.ok(preview.buttons?.some(b => b.label === "Создать"));
  assert.equal(s.inputs.length, 0);
  assert.equal(new CreationJournal(s.state.store, access, target).current(), null);
});

test("OpenCode creation stays private, requires the current plugin and cannot consume a Codex /new command", async t => {
  const store = new BridgeStore();
  t.after(() => store.close());
  const registry = new ApplicationRegistry({ access: { ownerId: 42, groupId: 1 }, chat: {} as BridgeChat, store,
    now: Date.now, applications: [openCodeApplication()] });
  t.after(() => registry.stop());
  registry.registerCodexInput({ ownerId: 42, groupId: 1 }, store, {
    async handle() { assert.fail("route must not dispatch"); }, canBatch: () => false, parallelRead: () => false,
  });
  const command = (text: string) => registry.route({ text, peerId: 42, senderId: 42, eventId: "message:13" },
    true, "unbound");
  assert.deepEqual(command("/new"), { kind: "connected", key: "codex" });
  assert.deepEqual(command("/new opencode none local qa high\nName\nhello"), { kind: "connected", key: "codex" });
  assert.equal(command("/new opencode").kind, "declined");
  const old = await scenario(t, false, true, false, false, true);
  await old.send(12, "/opencode new", { peerId: 42 });
  await old.state.worker.flush();
  assert.match(old.vk.at(-1)!.view.text, /недоступно/);
  assert.equal(old.inputs.length, 0);

  const ids: string[] = [];
  const s = await scenario(t, false, true, false, false, true, async (ticket, mode) => {
    assert.equal(mode, "create");
    ids.push(ticket.id);
    return { state: "created", sessionID: "ses_Test" };
  });
  const dm = async (id: number, text: string, changes: Partial<BridgeInput> = {}) => {
    await s.send(id, text, { peerId: 42, ...changes });
    await s.state.worker.flush();
    return s.vk.at(-1)!.view;
  };
  const preview = await dm(10, "/opencode new");
  assert.ok(preview.text.includes(basename(target.directory)));
  const stale = preview.buttons![0]!.action;
  s.reboot();
  await dm(11, "", { action: stale, eventId: "callback:old" });
  const action = (await dm(12, "/opencode new")).buttons![0]!.action;
  await dm(13, "", { action, hasAttachments: true });
  await dm(14, "", { action, replyToMessageId: 20 });
  assert.equal(ids.length, 0);
  const result = await dm(15, "", { action, eventId: "callback:ok" });
  assert.match(result.text, /Создана сессия.*\nses_Test/u);
  assert.deepEqual(ids, [s.state.store.inputReceipt(JSON.stringify([42, "callback:ok"]))!.operationId]);
  await dm(16, "", { action, eventId: "callback:duplicate" });
  assert.equal(ids.length, 1);
  assert.equal(s.inputs.length, 0);
});

test("private creation buttons disappear from /buttons when the journal changes, including unknown results", async t => {
  const calls: string[] = [];
  const s = await scenario(t, false, true, false, false, true, async (ticket, mode) => {
    calls.push(mode + ":" + ticket.id);
    if (mode === "create") throw Error("lost creation reply");
    return { state: "found", sessionID: "ses_New" };
  });
  let pos = 40;
  const dm = async (text: string, replyToMessageId?: number) => {
    await s.send(++pos, text, { peerId: 42, ...(replyToMessageId && { replyToMessageId }) });
    await s.state.worker.flush();
    return s.vk.at(-1)!.view;
  };
  const create = (await dm("/opencode new")).buttons![0]!.action;
  const preview = 1000 + s.vk.length;
  const guide = await dm("/buttons", preview);
  assert.match(guide.text, /Создать\n\/button 1\b/u);
  assert.equal(guide.text.includes(create), false);
  const check = (await dm("/button 1", 1000 + s.vk.length)).buttons![0]!.action;
  const unknown = 1000 + s.vk.length;
  assert.doesNotMatch((await dm("/buttons", preview)).text, /Создать\n/u);
  assert.match((await dm("/buttons", unknown)).text, /\/button 1\b/u);
  assert.match((await dm("/button " + check)).text, /ses_New/u);
  assert.doesNotMatch((await dm("/buttons", unknown)).text, /\/button \d/u);
  await dm("/button " + check);
  s.reboot();
  await dm("/button " + create);
  assert.deepEqual(calls, [calls[0], calls[0]!.replace("create:", "check:")]);
  assert.equal(s.inputs.length, 0);
});

test("a private disconnect requires an intact unexpired manager receipt", async t => {
  const s = await scenario(t, false, true, false, false, true);
  await s.send(10, "/opencode", { peerId: 42 });
  await s.state.worker.flush();
  const token = s.vk.at(-1)!.view.buttons!.find(b => b.label === "Отключить")!.action;
  const record = s.state.store.getValue<Record<string, unknown>>(token)!;
  const available = () => s.state.applications.availableAction({ senderId: 42, peerId: 42, eventId: "message:21", text: "/buttons" }, token);
  assert.equal(available(), true);
  s.state.store.setValue(token, { ...record, until: null });
  assert.equal(available(), false);
  const { until, ...incomplete } = record;
  assert.equal(typeof until, "number");
  s.state.store.setValue(token, incomplete);
  assert.equal(available(), false);
  await s.send(11, "/button " + token, { peerId: 42 });
  await s.state.worker.flush();
  assert.doesNotMatch(s.state.router.health().detail, /отключено владельцем/iu);
  s.state.store.setValue(token, record);
  s.jump(600_000);
  assert.equal(available(), false);
  await s.send(12, "/button " + token, { peerId: 42 });
  assert.doesNotMatch(s.state.router.health().detail, /отключено владельцем/iu);
});

test("persistent owner can disconnect one session offline, and only a new private command resumes it", async t => {
  const s = await scenario(t, false, true, false, false, true);
  const original = openCodeJournal(s.state.store)!.bindings();
  const manage = async (id: number, action?: string) => {
    await s.send(id, action ? "" : "/opencode", { peerId: 42,
      ...(action ? { eventId: "callback:" + id, action } : {}) });
    await s.state.worker.flush();
    return s.vk.at(-1)!.view;
  };
  s.flags.offline = true;
  const off = (await manage(3)).buttons?.find(b => b.label === "Отключить");
  assert.ok(off);
  await s.send(4, "", { peerId: 42, senderId: 43, eventId: "callback:other", action: off.action });
  assert.doesNotMatch(s.state.router.health().detail, /отключено владельцем/iu);
  assert.match((await manage(5, off.action)).text, /отключено/iu);
  s.flags.offline = false;
  s.reboot();
  await s.state.router.sync();
  assert.match(s.state.router.health().detail, /отключено владельцем/iu);
  assert.deepEqual(openCodeJournal(s.state.store)!.gatewayBindings(), []);
  await s.send(8, "/status");
  await s.state.worker.flush();
  assert.equal(s.vk.at(-1)?.peerId, access.ownerId);
  assert.match(s.vk.at(-1)!.view.text, /отключено владельцем/iu);
  await s.send(9, "while disabled");
  await s.state.worker.flush();
  assert.equal(s.inputs.length, 0);
  const on = (await manage(6)).buttons?.find(b => b.label === "Подключить снова");
  assert.ok(on);
  s.onMembers(() => { throw Error("private diagnostic detail"); });
  assert.match((await manage(70, on.action)).text, /список участников из VK.*выключенным/iu);
  assert.deepEqual(openCodeJournal(s.state.store)!.gatewayBindings(), []);
  s.onMembers(() => {});
  s.flags.allowed = false;
  assert.match((await manage(7, on.action)).text, /состав беседы.*выключенным/iu);
  assert.deepEqual(openCodeJournal(s.state.store)!.gatewayBindings(), []);
  s.flags.allowed = true;
  await manage(8, on.action);
  await manage(9, off.action);
  assert.deepEqual(openCodeJournal(s.state.store)!.gatewayBindings(), original);
  s.reboot();
  await s.send(10, "after explicit restart");
  assert.equal(s.inputs.length, 1);
  assert.equal(s.inputs[0]?.parts[0].text, "after explicit restart");
});

test("persistent pairing never turns offline, backfilled or pre-restart VK messages into a new turn", async t => {
  const start = Math.floor(Date.now() / 1000) * 1000;
  t.mock.timers.enable({ apis: ["Date"], now: start });
  const s = await scenario(t, false, true, false, false, true);
  // VK timestamps and the connection epoch must share a timeline, even on slow runners.
  const advance = (ms: number) => { t.mock.timers.tick(ms); s.jump(ms); };
  const receive = (id: number) => s.state.store.receiveInput({
    peerId: peer, senderId: 42, eventId: "message:" + id, text: "old " + id,
  });
  receive(8);
  s.flags.offline = true;
  advance(8_000);
  receive(9);
  const sentWhileOffline = Date.now();
  advance(2_000);
  s.flags.offline = false;
  s.reboot();
  s.state.manager.recoverInputs();
  await s.state.manager.idle();
  assert.equal(s.inputs.length, 0, "recovery must not submit stored inputs");
  advance(16_000);
  await s.send(10, "from history", { vkSentAtMs: sentWhileOffline });
  assert.equal(s.inputs.length, 0, "backfill must use the original send time");
  await s.send(11, "fresh", { vkSentAtMs: Date.now() });
  assert.deepEqual(s.inputs.map(input => input.parts[0]?.text), ["fresh"]);
});

test("renewing an expired OpenCode pilot fences old inputs, late replies and callbacks across a gateway restart", async t => {
  const s = await scenario(t, false, true);
  await s.send(10, "first");
  await s.state.router.sync();
  await s.state.worker.flush();
  await s.send(11, "/status");
  await s.state.worker.flush();
  const stale = s.vk.at(-1)!.view.buttons![0]!.action;
  const before = openCodeJournal(s.state.store)!.bindings()[0]!;
  const last = s.vk.length;
  s.renew(1200);
  await s.state.router.sync();
  assert.equal(openCodeJournal(s.state.store)!.gatewayBindings().length, 0);
  await s.send(12, "paused");
  await s.send(12, "/opencode", { peerId: 42 });
  await s.state.worker.flush();
  const button = s.vk.at(-1)!.view.buttons![0]!;
  assert.equal(button.label, "Возобновить доступ");
  await s.send(13, "", { peerId: 42, eventId: "callback:resume", action: button.action });
  await s.state.worker.flush();
  assert.deepEqual(openCodeJournal(s.state.store)!.gatewayBindings(), [before]);
  await s.send(14, "", { peerId: 42, eventId: "callback:again", action: button.action });
  s.reboot();
  const checks = s.flags.memberChecks;
  await s.send(19, "", { eventId: "callback:previous", action: stale });
  assert.equal(s.flags.memberChecks, checks);
  const late = answer("msg_late", "old answer");
  s.messages.push({ ...late, info: { ...late.info, parentID: s.inputs[0]!.messageID } });
  await s.state.router.sync();
  await s.send(1199, "before cursor");
  await s.send(1200, "cursor");
  await s.send(1201, "fresh");
  await s.state.router.sync();
  await s.state.worker.flush();
  assert.deepEqual(s.inputs.map(m => m.parts[0].text), ["first", "fresh"]);
  assert.deepEqual(s.vk.slice(last).filter(m => m.peerId === peer && /Ответ|old answer/.test(m.view.text))
    .map(m => m.view.text), ["Ответ 2"]);
});

test("silent tool steps survive restart and owner renewal without publishing private data or replaying the final", async t => {
  const s = await scenario(t, false, true);
  const start = admitted(prepareText("desktop input", selection));
  const parentID = start.info.id;
  const work = (id: string) => {
    const part = (type: string) => ({ id: "prt_" + type + "_" + id, messageID: id, sessionID, type });
    return { info: { ...answer(id, "").info, parentID, finish: "tool-calls" },
      parts: [part("step-start"), { ...part("tool"), tool: "read", callID: "private-" + id,
        state: { status: "completed", time: { start: 1, end: 3 }, input: { data: "private-input" }, output: "private-output" } },
        { ...part("step-finish"), reason: "tool-calls" }] };
  };
  const b = openCodeJournal(s.state.store)!.bindings()[0]!;
  const inspect = () => inspectOpenCodeJournal(s.file, target, { ...access, source: b.source, peerId: peer });
  const flush = async () => { await s.state.router.sync(); await s.state.worker.flush(); };
  s.messages.push(start, work("msg_one"), work("msg_two"));
  await flush();
  assert.equal(inspect().checkpoint.unsettled, 3);
  s.reboot();
  const done = answer("msg_done", "only public answer");
  s.messages.push({ ...done, info: { ...done.info, parentID } });
  await flush();
  const saved = inspect().checkpoint;
  assert.equal(saved.unsettled, 0);
  s.renew(1200);
  await s.send(20, "/opencode", { peerId: 42 });
  await s.state.worker.flush();
  const action = s.vk.at(-1)!.view.buttons![0]!.action;
  await s.send(21, "", { peerId: 42, eventId: "callback:resume", action });
  await s.state.worker.flush();
  assert.deepEqual(openCodeJournal(s.state.store)!.gatewayBindings(), [b]);
  s.reboot();
  await flush();
  assert.deepEqual(inspect().checkpoint, saved);
  await s.send(1201, "next");
  await flush();
  assert.deepEqual(s.inputs.map(i => i.parts[0].text), ["next"]);
  assert.deepEqual(s.vk.filter(m => /public answer|private-|desktop input|Ответ 1/.test(m.view.text))
    .map(m => m.view.text), ["only public answer", "Ответ 1"]);
});

test("a renewed OpenCode pilot with a hidden VK counter requires its own receipt and unchanged Desktop history", async t => {
  const s = await scenario(t, false, true);
  s.renew("hidden");
  await s.send(20, "/opencode", { peerId: 42 });
  await s.state.worker.flush();
  const button = s.vk.at(-1)!.view.buttons![0]!;
  await s.send(21, "", { peerId: 42, eventId: "callback:resume", action: button.action });
  assert.equal(openCodeJournal(s.state.store)!.gatewayBindings().length, 0);
  await s.state.worker.flush();
  assert.ok(s.vk.at(-1)!.view.silent);
  s.messages.push(admitted(prepareText("written while paused", selection)));
  await s.state.router.sync();
  await s.send(1210, "blocked");
  assert.equal(openCodeJournal(s.state.store)!.gatewayBindings().length, 0);
  assert.equal(s.inputs.length, 0);
});

test("a VK member lookup failure while binding or confirming the VK marker leaves the route disabled", async t => {
  for (const stage of ["before", "after"]) {
    const s = await scenario(t, false, true);
    s.renew("hidden");
    await s.send(20, "/opencode", { peerId: 42 });
    await s.state.worker.flush();
    const button = s.vk.at(-1)!.view.buttons![0]!;
    const fail = () => { throw Error("private diagnostic detail"); };
    if (stage === "before") s.onMembers(fail);
    await s.send(21, "", { peerId: 42, eventId: "callback:resume", action: button.action });
    await s.state.worker.flush();
    if (stage === "after") {
      assert.ok(s.vk.at(-1)!.view.silent);
      s.onMembers(fail);
      await s.state.router.sync();
      await s.state.worker.flush();
    }
    assert.equal(s.vk.at(-1)?.peerId, access.ownerId);
    assert.match(s.vk.at(-1)!.view.text, /не удалось получить список участников из VK/iu);
    assert.doesNotMatch(s.vk.at(-1)!.view.text, /private diagnostic detail|нужны только владелец/iu);
    assert.deepEqual(openCodeJournal(s.state.store)!.gatewayBindings(), []);
  }
});

test("first OpenCode binding with a VK marker admits an unchanged existing session once", async t => {
  const s = await scenario(t, false, true, false, false, false, undefined, undefined, { floor: "hidden" });
  assert.equal(openCodeJournal(s.state.store)!.byPeer(peer), undefined);
  await s.state.router.sync();
  await s.state.worker.flush();
  await s.state.router.sync();
  await s.state.worker.flush();
  assert.equal(openCodeJournal(s.state.store)!.gatewayBindings().length, 1);
  assert.equal(s.vk.filter(m => m.peerId === peer && m.view.text.startsWith("OpenCode подключён")).length, 1);
  assert.equal(s.vk.some(m => m.view.text === "do not deliver"), false);
  assert.equal(s.inputs.length, 0);
});

for (const floor of [7, "hidden"] as const) test("first OpenCode binding excludes Desktop activity during the final VK check, floor " + floor, async t => {
  const s = await scenario(t, false, true, false, false, false, undefined, undefined, {
    floor, onCheck(check, messages) {
      if (check !== 2) return;
      messages.push(admitted(prepareText("manual input", selection)));
    },
  });
  assert.equal(s.messages.length, 3);
  assert.equal(s.vk.some(m => m.peerId === peer), false);
  assert.equal(openCodeJournal(s.state.store)!.byPeer(peer), undefined);
  assert.equal(s.inputs.length, 0);
});

test("first OpenCode binding checks completed Desktop turns after the marker's final membership read", async t => {
  const s = await scenario(t, false, true, false, false, false, undefined, undefined, { floor: "hidden" });
  assert.ok(s.vk.some(m => m.peerId === peer && m.view.silent));
  const checks = s.flags.memberChecks;
  s.onMembers(() => {
    if (s.flags.memberChecks !== checks + 2) return;
    const m = prepareText("manual input", selection), reply = answer("msg_private", "private reply");
    s.messages.push(admitted(m), { ...reply, info: { ...reply.info, parentID: m.messageID } });
  });
  await s.state.router.sync();
  await s.state.worker.flush();
  assert.equal(s.messages.length, 4);
  assert.equal(openCodeJournal(s.state.store)!.byPeer(peer), undefined);
  assert.equal(s.vk.some(m => m.view.text === "private reply"), false);
  assert.equal(s.inputs.length, 0);
});

test("Desktop input during the last VK membership lookup cannot cross a renewed OpenCode boundary", async t => {
  const s = await scenario(t, false, true);
  s.renew(1200);
  await s.send(21, "/opencode", { peerId: 42 });
  await s.state.worker.flush();
  const button = s.vk.at(-1)!.view.buttons![0]!;
  const checks = s.flags.memberChecks;
  s.onMembers(() => {
    if (s.flags.memberChecks !== checks + 2) return;
    const m = prepareText("private", selection), reply = answer("msg_pause", "paused reply");
    s.messages.push(admitted(m), { ...reply, info: { ...reply.info, parentID: m.messageID } });
  });
  await s.send(22, "", { peerId: 42, eventId: "callback:resume", action: button.action });
  await s.state.router.sync();
  await s.state.worker.flush();
  assert.equal(openCodeJournal(s.state.store)!.gatewayBindings().length, 0);
  assert.equal(s.vk.some(m => m.view.text === "paused reply"), false);
});

test("a fresh VK marker opens exactly one OpenCode window, old permits cannot reopen it", async t => {
  const s = await scenario(t, false, true);
  s.renew("hidden");
  await s.send(21, "/opencode", { peerId: 42 });
  await s.state.worker.flush();
  const action = s.vk.at(-1)!.view.buttons![0]!.action;
  await s.send(22, "", { peerId: 42, eventId: "callback:resume", action });
  await s.state.worker.flush();
  await s.state.router.sync();
  await s.state.worker.flush();
  assert.equal(openCodeJournal(s.state.store)!.gatewayBindings().length, 1);
  assert.equal(s.vk.filter(m => m.view.silent).length, 1);
  s.renew(1300);
  await s.send(23, "", { peerId: 42, eventId: "callback:old", action });
  await s.send(1301, "stale permit");
  assert.equal(s.inputs.length, 0);
  assert.equal(openCodeJournal(s.state.store)!.gatewayBindings().length, 0);
});

test("read-only pilot inspection checks the original route, history and receipt without exposing a prompt", async t => {
  const s = await scenario(t, false, true);
  const b = openCodeJournal(s.state.store)!.bindings()[0]!;
  const expected = { ...access, source: b.source, peerId: peer };
  const inspect = () => inspectOpenCodeJournal(s.file, target, expected);
  await s.send(10, "OWNER_TEXT_MUST_STAY_LOCAL");
  await s.state.router.sync();
  const before = inspect();
  assert.equal(before.operations.recorded, 1);
  assert.ok(before.deliveries.pending > 0);
  assert.equal(before.deliveries.uncertain, 0);
  s.flags.loseVK = true;
  await s.state.worker.flush();
  assert.ok(inspect().deliveries.uncertain > 0);
  s.flags.loseVK = false;
  s.jump();
  await s.state.worker.flush();
  const confirmed = inspect();
  assert.deepEqual(confirmed, inspect());
  assert.equal(confirmed.checkpoint.digest, before.checkpoint.digest);
  assert.equal(confirmed.checkpoint.observed, 2);
  assert.equal(confirmed.deliveries.pending + confirmed.deliveries.uncertain, 0);
  assert.equal(confirmed.awaiting, 0);
  assert.equal(confirmed.operations.unresolved + confirmed.inbox + confirmed.compacting, 0);
  assert.equal(confirmed.operations.inconsistent, 0);
  assert.doesNotMatch(JSON.stringify(confirmed), /OWNER_TEXT_MUST_STAY_LOCAL|msg_|ses_|Ответ/u);
  assert.equal(s.inputs.length, 1);
  for (const mismatch of [{ peerId: peer+1 }, { ownerId: 43 }, { groupId: 102 }, { source: randomUUID() }, { compact: true as const }])
    assert.throws(() => inspectOpenCodeJournal(s.file, target, { ...expected, ...mismatch }));
  assert.throws(() => inspectOpenCodeJournal(s.file, { ...target, sessionID: "ses_other" }, expected));
  assert.throws(() => inspectOpenCodeJournal(s.file, target, expected, ["msg_before"]));
  // A restored journal may claim a send finished with an older VK receipt.
  // Corrupt only the synthetic fixture after the positive assertions.
  const fixture = new Database(s.file, { fileMustExist: true });
  try {
    assert.equal(fixture.prepare("UPDATE bridge_delivery SET handle=json_set(handle,'$.conversationMessageId',?) " +
      "WHERE binding_id=? AND key GLOB '*:final:0'").run(b.floor, b.id).changes, 1);
    assert.equal(inspect().deliveries.uncertain, 1);
  } finally { fixture.close(); }
});

test("read-only pilot inspection preserves unresolved inputs even when no delivery remains", async t => {
  const s = await scenario(t, false, true);
  const b = openCodeJournal(s.state.store)!.bindings()[0]!;
  const inspect = () => inspectOpenCodeJournal(s.file, target, { ...access, source: b.source, peerId: peer });
  s.flags.record = false;
  await s.send(10, "test");
  s.flags.loseVK = true;
  s.flags.dropReceipt = true;
  await s.state.worker.flush();
  assert.equal(inspect().deliveries.uncertain, 1);
  s.flags.loseVK = false;
  s.flags.dropReceipt = false;
  s.jump();
  await s.state.worker.flush();
  assert.equal(inspect().deliveries.uncertain, 0);
  assert.equal(inspect().operations.unresolved, 1);
  assert.equal(inspect().inbox, 1);
  s.reboot();
  assert.equal(inspect().operations.unresolved, 1);
  const warning = s.vk.flatMap(m => m.view.buttons ?? []).find(button => button.label.startsWith("Закрыть"))!;
  await s.send(11, "", { peerId: 42, eventId: "callback:warn", action: warning.action });
  await s.state.worker.flush();
  const confirm = s.vk.at(-1)!.view.buttons![0]!;
  s.jump();
  await s.send(12, "", { peerId: 42, eventId: "callback:confirm", action: confirm.action });
  assert.equal(inspect().operations.abandoned, 1);
  assert.equal(inspect().operations.unresolved, 1);
  assert.equal(s.inputs.length, 1);
});

test("an OpenCode change before dispatch cancels the VK input without replay on restart", async t => {
  const s = await scenario(t, false, true);
  const { sdk } = s.state;
  const time = { updated: 10 };
  sdk.get = async () => ({ data: { ...target, id: sessionID, time } });
  sdk.status = async () => { time.updated++; return { data: {} }; };
  await s.send(9, "first");
  await s.state.worker.flush();
  assert.equal(s.inputs.length, 0);
  assert.equal(traceOpenCode(s.file, peer, 9)?.state, "cancelled");
  assert.match(s.vk.at(-1)!.view.text, /сессия изменилась.*запрос не отправлен/iu);
  sdk.status = async () => ({ data: {} });
  s.reboot();
  await s.send(9, "first");
  await s.send(10, "new");
  assert.deepEqual(s.inputs.map(i => i.parts[0].text), ["new"]);
  assert.equal(traceOpenCode(s.file, peer, 10)?.state, "recorded");
});

test("near the V1 byte limit a refused VK input stays cancelled and a shorter encoding can still run", async t => {
  const s = await scenario(t, false, true);
  const prior = admitted(prepareText("desktop", selection));
  const file = { id: "prt_file", type: "file", sessionID, messageID: prior.info.id, mime: "image/png",
    url: "data:image/png;base64," + "A".repeat(1_988_000) };
  s.messages.push({ ...prior, parts: [...prior.parts, file] });
  const over = "я".repeat(5000);
  await s.send(9, over);
  await s.state.worker.flush();
  assert.equal(s.inputs.length, 0);
  assert.equal(traceOpenCode(s.file, peer, 9)?.state, "cancelled");
  assert.match(s.vk.at(-1)!.view.text, /предел.*истории.*не отправлен/iu);
  assert.equal(s.state.store.inputState(JSON.stringify([peer, "message:9"])), "done");
  s.reboot();
  await s.send(9, over);
  await s.send(10, "a".repeat(5000));
  assert.equal(s.inputs.length, 1);
  assert.equal(s.inputs[0]!.parts[0].text, "a".repeat(5000));
  assert.equal(traceOpenCode(s.file, peer, 10)?.state, "recorded");
});

test("the common inbox isolates both Codex profiles and OpenCode across duplicate delivery, disconnect and recovery", async t => {
  const s = await scenario(t, true, true);
  const submissions: SubmitTaskRequest[] = [];
  let lost = false;
  function connect() {
    Object.assign(s.state.desktop, {
      async submitWithReceipt(request: SubmitTaskRequest) {
        await request.beforeSend?.();
        submissions.push(request);
        if (lost) throw Error("Lost client response");
        return { mode: "start", turnId: "turn-" + request.operationId };
      },
    });
  }
  connect();
  const others = ["", "vscode"].map((sourceId, index) => {
    const binding = s.state.store.ensureBinding({ hostId: "local", sourceId, threadId: sessionID,
      title: "Same thread", workspace: target.directory, updatedAt: 1 });
    const peerId = peer + 1 + index;
    s.state.store.setChat(binding.id, peerId, peerId - 2_000_000_000);
    return { provider: "codex", peerId, binding: binding.id,
      submitted: () => submissions.filter(item => item.task.hostId === "local" && item.task.threadId === sessionID &&
        (item.task.sourceId ?? "") === sourceId).map(item => item.text) };
  });
  await exerciseInputContract({
    owner: access.ownerId, current: () => s.state,
    targets: [{ provider: "opencode", peerId: peer, binding: openCodeJournal(s.state.store)!.byPeer(peer)!.id,
      submitted: () => s.inputs.map(body => body.parts[0].text) }, ...others],
    async restart() {
      await s.state.manager.idle();
      await s.state.applications.stop();
      s.reboot();
      connect();
      await s.state.router.sync();
    },
    loseConfirmation() { s.flags.record = false; lost = true; },
  });
  assert.equal(submissions.length, others.reduce((n, target) => n + target.submitted().length, 0));
});

test("a control-only pilot must approve the requested marker before dispatch", async t => {
  const s = await scenario(t);
  await s.send(8, "unapproved marker");
  await s.state.worker.flush();
  assert.equal(s.inputs.length, 0);
  assert.match(s.vk.at(-1)!.view.text, /недоступны/u);
  await s.send(9, "approved marker");
  assert.equal(s.inputs.length, 1);
});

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
  await s.send(11, "recorded but still unanswered");
  assert.equal(s.inputs.length, 1);
  const result = answer("msg_first_result", "first outcome");
  s.messages.push({ ...result, info: { ...result.info, parentID: s.inputs[0]!.messageID } });
  await s.state.router.sync();
  await s.send(11, "recorded but still unanswered");
  await s.send(12, "second");
  assert.deepEqual(s.inputs.map(i => i.parts[0].text), ["first", "second"]);
});

function desktopWait(s: Awaited<ReturnType<typeof scenario>>, kind: "question" | "permission") {
  const manual = admitted(prepareText("private-manual", selection));
  const id = "msg_wait_" + s.messages.length;
  const tool = { type: "tool", sessionID, messageID: id, id: "prt_" + id, callID: "private-call",
    tool: kind === "question" ? "question" : "shell", state: { status: "running",
      input: { questions: [{ header: "private-title", question: "private-prompt", options: [] }] }, time: { start: 10 } } };
  s.state.sdk.status = async () => ({ data: { [sessionID]: { type: "busy" } } });
  const info = { id, sessionID, role: "assistant", parentID: manual.info.id };
  s.messages.push(manual, { info, parts: [tool] });
  if (kind === "permission") s.state.session.notice({ event: { type: "permission.asked",
    properties: { id: "private-approval", sessionID, tool: { messageID: id, callID: tool.callID } } } });
  return () => {
    Object.assign(tool.state, { status: "completed", output: "private-result", time: { start: 10, end: 11 } });
    Object.assign(info, { finish: "tool-calls", time: { completed: 11 } });
    const result = answer(id + "_final", "Итог из Desktop");
    s.messages.push({ ...result, info: { ...result.info, parentID: manual.info.id } });
    s.state.sdk.status = async () => ({ data: {} });
  };
}

test("OpenCode announces a Desktop wait without a prior indicator or VK request, once per observed wait", async t => {
  const s = await scenario(t, false, true);
  const start = s.vk.length;
  const finish = desktopWait(s, "question");
  const flush = async () => { await s.state.router.sync(); await s.state.worker.flush(); };
  await flush();
  assert.equal(s.vk.length, start + 1);
  const first = s.vk[start]!;
  assert.equal(first.peerId, peer);
  assert.match(first.view.text, /вопрос.*OpenCode Desktop/isu);
  assert.ok(!first.view.silent && !first.view.buttons);
  s.reboot();
  await flush();
  await flush();
  assert.equal(s.vk.length, start + 1);
  finish();
  await flush();
  assert.equal(s.vk.at(-1)!.view.text, "Итог из Desktop");
  desktopWait(s, "permission");
  await flush();
  await flush();
  assert.equal(s.vk.length, start + 3);
  assert.match(s.vk.at(-1)!.view.text, /разрешение.*OpenCode Desktop/isu);
  assert.doesNotMatch(JSON.stringify(s.vk.slice(start)), /private-|shell|msg_|prt_/u);
  assert.deepEqual(s.inputs, []);
});

test("OpenCode retires unsent waits but still reconciles an attempted alert after restart", async t => {
  for (const attempted of [false, true]) {
    const s = await scenario(t, false, true);
    const start = s.vk.length;
    const finish = desktopWait(s, "question");
    await s.state.router.sync();
    assert.ok(s.state.store.pendingDeliveries().some(d => d.peerId === peer && /вопрос/u.test(d.view.text)));
    if (attempted) {
      s.flags.loseVK = true;
      await s.state.worker.flush();
      s.flags.loseVK = false;
    }
    s.reboot();
    finish();
    const reads = s.flags.reads;
    if (attempted) {
      await s.state.worker.flush();
      assert.equal(s.flags.reads, reads + 1);
      assert.equal(s.vk.length, start + 1);
    }
    await s.state.router.sync();
    await s.state.worker.flush();
    assert.equal(s.vk.length, start + Number(attempted) + 1);
    assert.equal(s.vk.at(-1)!.view.text, "Итог из Desktop");
    assert.equal(s.flags.reads - reads, Number(attempted));
    assert.deepEqual(s.state.store.pendingDeliveries(), []);
  }
});

test("OpenCode wait alerts recheck the audience and never reuse a silent activity edit", async t => {
  const s = await scenario(t, false, true);
  s.state.sdk.status = async () => ({ data: { [sessionID]: { type: "busy" } } });
  await s.state.router.sync();
  await s.state.worker.flush();
  const indicator = s.vk.at(-1)!;
  assert.equal(indicator.view.activityStatus, "running");
  const start = s.vk.length;
  desktopWait(s, "question");
  await s.state.router.sync();
  s.flags.allowed = false;
  await s.state.worker.flush();
  assert.equal(s.vk.length, start);
  assert.equal(s.edits.length, 0);
  s.flags.allowed = true;
  s.jump();
  await s.state.router.sync();
  await s.state.worker.flush();
  assert.equal(s.vk.length, start + 1);
  assert.notEqual(s.vk.at(-1)!.randomId, indicator.randomId);
  assert.match(s.vk.at(-1)!.view.text, /вопрос.*OpenCode Desktop/isu);
  assert.equal(s.edits.at(-1)?.view.activityStatus, "approval");
  assert.deepEqual(s.inputs, []);
});

test("OpenCode does not steer an inherited tool after losing its permission event on a loader restart", async t => {
  const s = await scenario(t, false, true);
  const finish = desktopWait(s, "permission");
  await s.state.router.sync();
  await s.state.worker.flush();
  s.reboot();
  const start = s.vk.length;
  await s.state.router.sync();
  await s.state.router.sync();
  await s.state.worker.flush();
  await s.send(9, "private-reply");
  await s.state.worker.flush();
  assert.deepEqual(s.inputs, []);
  assert.equal(s.vk.length, start + 2);
  assert.match(s.vk[start]!.view.text, /неизвестно.*OpenCode Desktop/isu);
  assert.match(s.vk.at(-1)!.view.text, /неизвестно.*не отправлен/isu);
  await s.send(10, "/status");
  await s.state.worker.flush();
  assert.match(s.vk.at(-1)!.view.text, /неизвестно.*OpenCode Desktop/isu);
  assert.doesNotMatch(JSON.stringify(s.vk.slice(start)), /private-|агент работает|запросил разрешение/iu);
  finish();
  await s.state.router.sync();
  await s.state.worker.flush();
  await s.send(11, "continue after completion");
  assert.equal(s.inputs.length, 1);
});

test("OpenCode holds an unsent wait across a cold start until the session has been read", async t => {
  for (const resolved of [false, true]) {
    const s = await scenario(t, false, true);
    const start = s.vk.length;
    const finish = desktopWait(s, "question");
    await s.state.router.sync();
    s.reboot();
    if (resolved) finish();
    await s.state.worker.flush();
    assert.equal(s.vk.length, start);
    await s.state.router.sync();
    await s.state.worker.flush();
    assert.equal(s.vk.length, start + 1);
    assert.match(s.vk.at(-1)!.view.text, resolved ? /^Итог из Desktop$/u : /вопрос.*OpenCode Desktop/isu);
    assert.deepEqual(s.state.store.pendingDeliveries(), []);
  }
});

test("a control-only OpenCode connection never posts a Desktop wait to VK", async t => {
  const s = await scenario(t);
  const start = s.vk.length;
  desktopWait(s, "question");
  await s.state.router.sync();
  await s.state.worker.flush();
  assert.equal(s.vk.length, start);
  assert.deepEqual(s.state.store.pendingDeliveries(), []);
});

test("Desktop waits show only the action in VK and never steer a question, even on the last preflight read", async t => {
  for (const race of [false, true]) {
    const s = await scenario(t, false, true);
    const manual = admitted(prepareText("private-manual", selection));
    const id = "msg_wait";
    const active = { info: { id, sessionID, role: "assistant", parentID: manual.info.id },
      parts: [{ type: "tool", sessionID, messageID: id, id: "prt_wait", tool: "question", callID: "private-call",
        state: { status: "running", input: { questions: [{ header: "private-title", question: "private-prompt", options: [] }] },
          time: { start: 10 } } }] };
    s.messages.push(manual);
    let reads = 0;
    s.state.sdk.status = async () => ({ data: { [sessionID]: { type: "busy" } } });
    s.state.sdk.messages = async () => {
      if (++reads === (race ? 3 : 1)) s.messages.push(active);
      return { data: s.messages };
    };
    await s.send(9, "private-answer");
    await s.state.worker.flush();
    assert.equal(s.inputs.length, 0);
    assert.match(s.vk.at(-1)!.view.text, /вопрос.*Desktop.*не отправлен/isu);
    await s.send(10, "/status");
    await s.state.worker.flush();
    const view = s.vk.at(-1)!.view;
    assert.match(view.text, /вопрос.*Desktop/isu);
    assert.match(view.text, /Статус: агент задал вопрос[^\n]*\n[\s\S]*OpenCode Desktop подключён\.\nК отправке в VK — \d+/u);
    assert.equal(s.state.router.health().state, "ok");
    assert.doesNotMatch(view.text, /обычный текст/iu);
    assert.deepEqual(view.buttons?.map(b => b.label), ["Обновить"]);
    s.state.session.notice({ event: { type: "permission.updated", properties: {
      id: "private-approval", sessionID, messageID: id, callID: "private-call", title: "private-title",
    } } });
    await s.send(11, "/menu");
    await s.state.worker.flush();
    const permission = s.vk.at(-1)!.view;
    assert.match(permission.text, /разрешение.*Desktop/isu);
    assert.match(permission.text, /Статус: инструмент запросил разрешение[^\n]*\n[\s\S]*OpenCode Desktop подключён\.\nК отправке в VK — \d+/u);
    assert.doesNotMatch(permission.text, /вопрос|обычный текст/iu);
    assert.deepEqual(permission.buttons?.map(b => b.label), ["Обновить"]);
    assert.equal(s.state.router.health().state, "ok");
    await Promise.all([s.send(12, "yes", { action: "oc:answer:1" }), s.send(13, "yes", { action: "oc:answer:2" })]);
    await s.send(14, "yes", { replyToMessageId: 10 });
    await s.send(15, "/approve");
    await s.send(16, "yes");
    await s.state.worker.flush();
    assert.equal(s.inputs.length, 0);
    assert.doesNotMatch(JSON.stringify(s.vk), /private-/);
    assert.match(s.vk.at(-1)!.view.text, /разрешение.*Desktop.*не отправлен/isu);
    s.reboot();
    await s.send(17, "/status");
    await s.state.worker.flush();
    assert.match(s.vk.at(-1)!.view.text, /вопрос.*Desktop/isu);
    active.parts[0]!.state.status = "completed";
    await s.send(18, "next");
    assert.deepEqual(s.inputs.map(m => m.parts[0].text), ["next"]);
  }
});

test("a failed VK member lookup is distinct from a rejected audience and never replays text", async t => {
  const s = await scenario(t, false, true, false, false, true);
  const before = s.vk.length;
  s.onMembers(() => { throw Error("private diagnostic detail"); });
  await s.send(9, "first");
  await s.state.worker.flush();
  assert.equal(s.inputs.length, 0);
  assert.equal(s.vk.length, before + 1);
  assert.equal(s.vk.at(-1)?.peerId, access.ownerId);
  const reason = /не удалось получить список участников из VK/iu;
  assert.match(s.vk.at(-1)!.view.text, reason);
  assert.match(s.vk.at(-1)!.view.text, /не отправлен/iu);
  assert.doesNotMatch(s.vk.at(-1)!.view.text, /private diagnostic detail|OpenCode сейчас недоступен/);
  assert.equal(s.state.router.health().state, "degraded");
  assert.match(s.state.router.health().detail, reason);
  assert.doesNotMatch(s.state.router.health().detail, /private diagnostic detail/);

  s.onMembers(() => {});
  s.flags.allowed = false;
  await s.send(10, "second");
  await s.state.worker.flush();
  assert.equal(s.vk.at(-1)?.peerId, access.ownerId);
  assert.match(s.vk.at(-1)!.view.text, /состав беседы/iu);
  assert.match(s.state.router.health().detail, /состав беседы/iu);
  assert.doesNotMatch(s.state.router.health().detail, reason);
  s.flags.allowed = true;
  await s.state.router.sync();
  assert.equal(s.state.router.health().state, "ok");
  await s.send(9, "first");
  await s.send(10, "second");
  assert.equal(s.inputs.length, 0);
  await s.send(11, "new input");
  assert.equal(s.inputs.length, 1);
});

test("a VK member lookup error after OpenCode dispatch keeps the receipt uncertain until observation", async t => {
  const s = await scenario(t, false, true);
  const before = s.vk.length;
  s.onMembers(() => { if (s.inputs.length) throw Error("private diagnostic detail"); });
  await s.send(9, "one");
  await s.state.worker.flush();
  assert.equal(s.inputs.length, 1);
  assert.equal(s.state.store.inputState(JSON.stringify([peer, "message:9"])), "uncertain");
  assert.match(s.state.router.health().detail, /не удалось получить список участников из VK/iu);
  assert.ok(s.vk.slice(before).every(m => m.peerId === access.ownerId && !/не отправлен|private diagnostic detail/i.test(m.view.text)));
  s.onMembers(() => {});
  await s.state.router.sync();
  await s.state.worker.flush();
  assert.equal(s.inputs.length, 1);
  assert.equal(s.vk.filter(m => m.peerId === peer && m.view.text === "Ответ 1").length, 1);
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

test("a VK delivery guard failure stays visible until this final can be sent or verified", async t => {
  for (const accepted of [false, true]) {
    const s = await scenario(t, false, true);
    await s.send(8, "one");
    const final = () => s.state.store.pendingDeliveries().find(d => d.view.text === "Ответ 1");
    const sent = () => s.vk.filter(m => m.peerId === peer && m.view.text === "Ответ 1").length;
    if (accepted) {
      s.flags.loseVK = true;
      await s.state.worker.flush();
      s.flags.loseVK = false;
      s.jump(11_000);
    }
    const id = final()!.id;
    s.onMembers(() => { throw Error("private diagnostic detail"); });
    await s.state.worker.flush();
    assert.equal(final()?.id, id);
    assert.equal(!!final()?.firstView, accepted);
    assert.equal(sent(), Number(accepted));
    assert.equal(s.flags.reads, 0);
    s.onMembers(() => {});
    await s.state.router.sync();
    const health = s.state.router.health();
    assert.equal(health.state, "degraded");
    assert.match(health.detail, /агент свободен.*не удалось получить список участников из VK/iu);
    assert.doesNotMatch(health.detail, /private diagnostic detail/iu);
    if (accepted) assert.match(health.detail, /доставка в VK требует сверки/iu);
    s.jump(11_000);
    await s.state.worker.flush();
    assert.equal(final(), undefined);
    assert.equal(sent(), 1);
    assert.equal(s.flags.reads, Number(accepted));
    assert.equal(s.inputs.length, 1);
    assert.equal(s.state.router.health().state, "ok");
  }
});

async function sharedOutbox(t: import("node:test").TestContext) {
  const s = await scenario(t, true, true);
  const text = "Ответ 1";
  await s.send(90, "test");
  const { store } = s.state;
  const others = ["", "vscode"].map((sourceId, index) => {
    const binding = store.ensureBinding({ hostId: "local", sourceId, threadId: sessionID,
      title: "Same thread", workspace: target.directory, updatedAt: 1 });
    const peerId = peer + 1 + index;
    store.setChat(binding.id, peerId, peerId - 2_000_000_000);
    store.enqueue("final:" + binding.id, peerId, { text }, binding.id);
    return peerId;
  });
  return {
    current: () => s.state, text, writes: () => s.vk,
    targets: [{ peer, provider: "opencode" }, ...others.map(peer => ({ peer, provider: "codex" }))],
    fault(lose: boolean, hide: boolean) { s.flags.loseVK = lose; s.flags.dropReceipt = hide; },
    restart: () => s.reboot(), advance: () => s.jump(),
  };
}

test("the common outbox recovers lost receipts for both Codex profiles and OpenCode without replay", async t => {
  await exerciseDeliveryContract(await sharedOutbox(t));
});

for (const provider of ["codex", "opencode"]) for (const accepted of [false, true])
  test("common outbox suspends " + provider + (accepted ? " readbacks" : " writes") + " after disconnect", async t => {
    await exerciseDeliveryDisconnect(await sharedOutbox(t), provider, accepted);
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

test("OpenCode Health and verify ignore pending VK receipts from earlier providers on the same peer", async t => {
  const s = await scenario(t);
  const { store, router } = s.state;
  const before = router.health();
  const add = (key: string) => {
    store.enqueue(key, peer, { text: "old" });
    store.sending(store.pendingDeliveries().find(d => d.key === key)!);
    return store.pendingDeliveries().find(d => d.key === key)!;
  };
  const other = add("application:other:history");
  store.denyReadback(other, access);
  const denial = store.readbackDenial(other, access)!;
  assert.ok(denial);
  assert.equal(router.accepts(other), false);
  assert.deepEqual(router.health(), before);
  await s.send(12, "/opencode verify " + denial.nonce, { peerId: access.ownerId });
  assert.deepEqual(store.readbackDenial(other, access), denial);
  const native = add("reply:previous");
  assert.equal(router.accepts(native), false);
  assert.deepEqual(router.health(), before);
});

test("a denied Codex readback survives restart and only a fresh private owner command may resume that lookup", async t => {
  const s = await scenario(t, true, true);
  const addr = peer + 1;
  const binding = s.state.store.ensureBinding({ hostId: "local", sourceId: "vscode", threadId: sessionID,
    title: "Same", workspace: target.directory, updatedAt: 1 });
  s.state.store.setChat(binding.id, addr, 6);
  const key = "test:readback";
  const panel = (text: string) => s.state.store.enqueue(key, addr, { text }, binding.id, "panel");
  panel("first");
  const flush = async () => { s.jump(); await s.state.worker.flush(); };
  s.flags.loseVK = true;
  await flush();
  s.flags.loseVK = false;
  s.flags.denied = true;
  await flush();
  const pending = () => s.state.store.pendingDeliveries().find(d => d.key === key)!;
  assert.equal(s.flags.reads, 1);
  s.reboot();
  panel("second");
  await flush();
  assert.equal(s.flags.reads, 1);
  assert.equal(pending().firstView?.text, "first");
  const manager = async (id: number, text: string, changes?: Partial<BridgeInput>) => {
    await s.send(id, text, { peerId: 42, ...changes });
    await flush();
  };
  const command = async (id: number) => {
    await manager(id, "/health");
    const tip = s.vk.at(-1)!;
    assert.equal(tip.peerId, 42);
    assert.match(tip.view.text, /код 15/u);
    const cmd = tip.view.text.match(/\/health verify [0-9a-f]{16}/u)?.[0];
    assert.ok(cmd);
    return cmd;
  };
  const first = await command(11);
  await manager(12, first, { senderId: 73 });
  await manager(13, first, { hasAttachments: true });
  await manager(14, first, { editOfMessageId: 11 });
  await manager(15, first, { replyToMessageId: 11 });
  await manager(16, first.replace("/health", "/opencode"));
  assert.equal(s.flags.reads, 1);
  await manager(17, first);
  assert.equal(s.flags.reads, 2);
  const second = await command(18);
  assert.notEqual(first, second);
  await manager(19, first);
  assert.equal(s.flags.reads, 2);
  s.flags.denied = false;
  panel("first");
  await manager(20, second);
  assert.equal(s.flags.reads, 3);
  assert.ok(s.state.store.deliveryHandle(key));
  assert.equal(pending(), undefined);
  assert.equal(s.vk.filter(m => m.peerId === addr).length, 1);
  assert.equal(s.inputs.length, 0);
});

test("manager history access denial survives restart, never suppresses a new reply and requires a fresh owner decision", async t => {
  const s = await scenario(t);
  s.flags.loseVK = true;
  await s.send(10, "/opencode", { peerId: 42 });
  await s.state.worker.flush();
  const original = s.vk.at(-1)!.randomId;
  s.flags.loseVK = false;
  s.flags.denied = true;
  s.jump();
  await s.state.worker.flush();
  s.reboot();
  s.jump();
  await s.state.worker.flush();
  assert.equal(s.flags.reads, 1);
  const pending = s.state.store.pendingDeliveries().find(d => d.id === original);
  assert.ok(pending);
  assert.ok(s.state.store.readbackDenial(pending, access));
  await s.state.worker.flush();
  assert.ok(s.state.store.pendingDeliveries().some(d => d.id === original));
  assert.equal(s.flags.reads, 1);
  assert.equal(s.state.router.health().state, "degraded");
  assert.match(s.state.router.health().detail, /VK.+код 15/u);
  const command = async (id: number) => {
    await s.send(id, "/opencode", { peerId: 42 });
    await s.state.worker.flush();
    const cmd = s.vk.at(-1)!.view.text.match(/\/opencode verify [0-9a-f]{16}/u)?.[0];
    assert.ok(cmd);
    return cmd;
  };
  const first = await command(11);
  await s.send(12, first, { peerId: 42, senderId: 73 });
  await s.send(13, first, { peerId: 42, hasAttachments: true });
  await s.send(14, first, { peerId: 42, editOfMessageId: 11 });
  await s.send(15, first);
  await s.state.worker.flush();
  assert.equal(s.flags.reads, 1);
  await s.send(16, first, { peerId: 42 });
  await s.state.worker.flush();
  const fresh = await command(17);
  assert.notEqual(first, fresh);
  assert.equal(s.flags.reads, 2);
  s.flags.denied = false;
  await s.send(18, first, { peerId: 42 });
  await s.state.worker.flush();
  assert.equal(s.flags.reads, 2);
  await s.send(19, fresh, { peerId: 42 });
  await s.state.worker.flush();
  assert.equal(s.flags.reads, 3);
  assert.equal(s.inputs.length, 0);
  assert.equal(s.vk.filter(m => m.randomId === original).length, 1);
  assert.equal(s.state.store.pendingDeliveries().length, 0);
  assert.doesNotMatch(s.state.router.health().detail, /код 15/u);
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
  await s.send(13, "both recorded but unanswered");
  assert.equal(s.inputs.length, 2);
  for (const [i, input] of s.inputs.entries()) {
    const result = answer("msg_outcome_" + i, "confirmed " + i);
    s.messages.push({ ...result, info: { ...result.info, parentID: input.messageID } });
  }
  await s.state.router.sync();
  await s.send(14, "third");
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
    const journal = openCodeJournal(store)!;
    store.receiveInput(event);
    store.claimInput(key);
    store.markInputPreparing([key]);
    const op = journal.prepare(key, store.inputReceipt(key)!, prepareText(event.text, selection));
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
  assert.equal(openCodeJournal(s.state.store)!.operation(ambiguous.id)?.state, "still_unknown");
  await s.state.router.sync();
  await s.state.worker.flush();
  const alerts = s.vk.filter(item => item.peerId === 42 && item.view.text.includes(ambiguous.id.slice(0, 8)));
  assert.equal(alerts.length, 1);
  assert.equal(alerts[0]!.view.buttons?.length, 3);
  await s.send(10, "blocked");
  s.messages.push(admitted(textInputSchema.parse(ambiguous.input)));
  await s.state.router.sync();
  assert.equal(openCodeJournal(s.state.store)!.operation(ambiguous.id)?.state, "recorded");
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

test("late VK prompts cannot start a fresh OpenCode turn via Long Poll or history recovery", async t => {
  const s = await scenario(t, false, true);
  const vk = new VK({ token: "test-only" });
  t.mock.method(vk.updates, "startPolling", async () => {});
  t.mock.method(vk.updates, "stop", async () => {});
  const now = Math.floor(Date.now() / 1000);
  const msg = (id: number, date: number | undefined, text: string) => ({
    peer_id: peer, from_id: 42, conversation_message_id: id, id: 0, date, text, out: 0, attachments: [],
  });
  const history = [msg(8, now - 300, "old recovery"), msg(9, now - 15, "recent recovery")];
  t.mock.method(vk.api, "callWithRequest", async () => ({ count: history.length, items: history }) as never);
  const config = loadDesktopBridgeConfig({ VK_GROUP_TOKEN: "test-only", VK_GROUP_ID: "101", VK_OWNER_ID: "42" });
  const gateway = new DesktopVkGateway(config, vk, 0, undefined, async () => "QA");
  const { manager, store } = s.state;
  await gateway.start((e, ingress) => manager.handle(e, ingress), store);
  try {
    gateway.startReconciliation(store, s.state.applications);
    const cursor = "vk-inbound-cursor:" + peer;
    for (let i = 0; i < 200 && store.getValue(cursor) !== 9; ++i)
      await new Promise(resolve => setTimeout(resolve, 5));
    assert.equal(store.getValue(cursor), 9);
    for (const message of [msg(8, now, "duplicate"), msg(10, now - 300, "old poll"),
      msg(11, undefined, "undated"), msg(12, now, "recent poll")]) {
      await vk.updates.handleWebhookUpdate({ type: "message_new", group_id: 101,
        event_id: "lp-" + message.conversation_message_id, v: "5.199", object: { message, client_info: {} } });
    }
    await manager.idle();
    await s.state.worker.flush();
  } finally { await gateway.stop(); }
  assert.deepEqual(s.inputs.map(i => i.parts[0].text), ["recent recovery", "recent poll"]);
  assert.equal(s.vk.filter(m => m.peerId === peer && m.view.text.includes("Срок отправки истёк")).length, 3);
  for (const id of [8, 10, 11]) {
    const key = JSON.stringify([peer, "message:" + id]);
    assert.equal(store.inputState(key), "done");
    assert.equal(openCodeJournal(store)!.operation(store.inputReceipt(key)!.operationId), null);
  }
  s.reboot();
  s.state.manager.recoverInputs();
  await s.state.manager.idle();
  await s.send(8, "late retry");
  await s.send(13, "after restart");
  assert.deepEqual(s.inputs.map(i => i.parts[0].text), ["recent recovery", "recent poll", "after restart"]);
});

test("the VK deadline can expire during the final membership check without creating an uncertain operation", async t => {
  const s = await scenario(t, false, true);
  const key = JSON.stringify([peer, "message:8"]);
  const journal = openCodeJournal(s.state.store)!;
  s.onMembers(() => {
    const receipt = s.state.store.inputReceipt(key);
    if (receipt && journal.operation(receipt.operationId)?.state === "prepared") s.jump(60_000);
  });
  await s.send(8, "late on last check", { vkSentAtMs: Date.now() - 80_000 });
  await s.state.worker.flush();
  assert.equal(s.inputs.length, 0);
  assert.equal(journal.operation(s.state.store.inputReceipt(key)!.operationId)?.state, "cancelled");
  assert.equal(s.state.store.inputState(key), "done");
  assert.equal(s.vk.at(-1)?.peerId, peer);
  assert.match(s.vk.at(-1)!.view.text, /Срок отправки истёк/);
});

const vkPdf = "%PDF-1.4\n% synthetic\n%%EOF";
const vkPng = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+kMIcAAAAASUVORK5CYII=";
const fileUrl = "https://example.userapi.com/qa?access=private-test-link";
const batch = (event: number) => ({ hasAttachments: true, pilotFileBatch: "batch-" + event, vkSentAtMs: Date.now() });

test("VK direct reply /buttons preserves the session panel address without turning forwards or files into commands", async t => {
  const s = await scenario(t, false, true, true);
  let compactions = 0;
  s.state.sdk.summarize = async () => { compactions++; return { data: true }; };
  const vk = new VK({ token: "test-only" });
  t.mock.method(vk.updates, "startPolling", async () => {});
  t.mock.method(vk.updates, "stop", async () => {});
  const config = loadDesktopBridgeConfig({ VK_GROUP_TOKEN: "test-only", VK_GROUP_ID: "101", VK_OWNER_ID: "42" });
  const gateway = new DesktopVkGateway(config, vk, 0, undefined, async () => "QA");
  t.after(() => gateway.stop());
  const received: BridgeInput[] = [];
  await gateway.start(async (e, ingress) => { received.push(e); await s.state.manager.handle(e, ingress); }, s.state.store);
  await s.send(10, "/menu");
  await s.state.worker.flush();
  const message = s.vk.at(-1)!.view;
  const action = message.buttons!.find(b => b.label.includes("Сжать"))!.action;
  const cmid = 1000 + s.vk.length;
  const reply = { date: 100, peer_id: peer, from_id: -101, id: 0, conversation_message_id: cmid,
    text: message.text, attachments: [] };
  let n = cmid;
  const ask = async (extra = {}) => {
    const id = ++n;
    const before = s.vk.length;
    // Interleave bot receipts and owner messages in one VK conversation.
    s.flags.staleReceipt = ++n;
    await vk.updates.handleWebhookUpdate({ type: "message_new", group_id: 101, event_id: "buttons-" + id, v: "5.199",
      object: { message: { peer_id: peer, from_id: 42, conversation_message_id: id, id: 0, reply_message: reply,
        date: Math.floor(Date.now() / 1000), text: "/buttons", out: 0, attachments: [], ...extra }, client_info: {} } });
    await s.state.manager.idle();
    await s.state.worker.flush();
    assert.equal(s.vk.length, before + 1);
    return s.vk.at(-1)!.view.text;
  };
  const original = s.state.store.getValue(action);
  assert.match(await ask(), /Сжать контекст\n\/button 1\b/u);
  assert.equal(received.at(-1)?.replyToMessageId, cmid);
  assert.deepEqual(s.state.store.getValue(action), original);
  for (const extra of [{ attachments: [{ type: "unknown", unknown: {} }] }, { fwd_messages: [reply] }, { update_time: 101 }])
    assert.doesNotMatch(await ask(extra), /\/button /u);
  s.jump(130_000);
  assert.doesNotMatch(await ask(), /Сжать контекст\n/u);
  assert.equal(compactions, 0);
  assert.equal(s.inputs.length, 0);
});

test("VK file batch is consumed once, survives a late OpenCode receipt and leaves no URL or bytes in SQLite", async t => {
  const s = await scenario(t, false, true, false, true);
  s.flags.record = false;
  const vk = new VK({ token: "test-only" });
  t.mock.method(vk.updates, "startPolling", async () => {});
  t.mock.method(vk.updates, "stop", async () => {});
  const metadata = t.mock.method(vk.api, "callWithRequest", async () => { throw Error("unexpected lookup"); });
  const fetch = t.mock.method(globalThis, "fetch", async (url: URL) =>
    new Response(String(url) === fileUrl ? Buffer.from(vkPng, "base64") : vkPdf));
  const config = loadDesktopBridgeConfig({ VK_GROUP_TOKEN: "test-only", VK_GROUP_ID: "101", VK_OWNER_ID: "42" });
  const gateway = new DesktopVkGateway(config, vk, 0, undefined, async () => "QA");
  t.after(() => gateway.stop());
  s.loadUsing(e => gateway.pilotFiles(e));
  const received: BridgeInput[] = [];
  await gateway.start(async (e, ingress) => { received.push(e); await s.state.manager.handle(e, ingress); }, s.state.store);
  const doc = { type: "doc", doc: { id: 1, owner_id: 42, title: "private-name.pdf", url: fileUrl + "2",
    size: Buffer.byteLength(vkPdf), ext: "pdf", type: 1, date: 123 } };
  const photo = { type: "photo", photo: { id: 2, owner_id: 42, date: 123, album_id: -3,
    sizes: [{ type: "x", width: 1, height: 1, url: fileUrl }] } };
  const event = async (id: number, text: string, extra = {}) => {
    await vk.updates.handleWebhookUpdate({ type: "message_new", group_id: 101, event_id: "lp-" + id, v: "5.199",
      object: { message: { peer_id: peer, from_id: 42, conversation_message_id: id, id: 0,
        date: Math.floor(Date.now() / 1000), text, out: 0, attachments: [photo, doc], ...extra }, client_info: {} } });
    await s.state.manager.idle();
  };
  await event(8, "/queue read");
  await event(9, "read", { from_id: 77 });
  await event(10, "read", { fwd_messages: [{ date: 123, from_id: 42, text: "ctx", attachments: [] }] });
  await event(11, "");
  await event(12, "read", { attachments: [doc, doc] });
  // vk-io silently drops unrecognized attachment types. They must
  // invalidate the entire event, even when one supported photo remains.
  const future = { type: "newvkformat", newvkformat: { id: 22 } };
  await event(13, "unknown format", { attachments: [future] });
  await event(14, "mixed", { attachments: [photo, future] });
  assert.equal(fetch.mock.callCount(), 0);
  assert.equal(s.inputs.length, 0);
  await event(15, "read");
  await event(15, "read");
  assert.equal(metadata.mock.callCount(), 0);
  assert.equal(fetch.mock.callCount(), 2);
  assert.equal(s.inputs.length, 1);
  const original = received.find(e => e.eventId === "message:15")!;
  await assert.rejects(gateway.pilotFiles(original));
  const payload = s.inputs[0]!;
  assert.deepEqual(payload.parts.map(p => p.type === "text" ? p.text : [p.filename, p.url]), [
    "read", ["vk-1.png", "data:image/png;base64," + vkPng],
    ["vk-2.pdf", "data:application/pdf;base64," + Buffer.from(vkPdf).toString("base64")],
  ]);
  const id = s.state.store.inputReceipt(JSON.stringify([peer, "message:15"]))!.operationId;
  assert.equal(openCodeJournal(s.state.store)!.operation(id)?.state, "still_unknown");
  const db = new Database(s.file, { readonly: true });
  try {
    const rows = JSON.stringify([db.prepare("SELECT payload FROM bridge_inbox").all(),
      db.prepare("SELECT data FROM opencode_operations").all(), received, s.vk]);
    assert.match(rows, /fileDigest/);
    assert.doesNotMatch(rows, /private-test-link|private-name|data:image|data:application|iVBORw0|JVBERi/);
  } finally { db.close(); }
  s.reboot();
  const parent = admitted(payload);
  const final = answer("msg_late", "accepted both files");
  s.messages.push({ ...parent, parts: parent.parts.slice(0, 2) }, { ...final, info: { ...final.info, parentID: payload.messageID } });
  await s.state.router.sync();
  await s.state.worker.flush();
  assert.equal(openCodeJournal(s.state.store)!.operation(id)?.state, "still_unknown");
  assert.equal(s.vk.some(m => m.view.text.includes("accepted both files")), false);
  s.messages[2] = parent;
  await s.state.router.sync();
  await s.state.worker.flush();
  assert.equal(openCodeJournal(s.state.store)!.operation(id)?.state, "recorded");
  assert.equal(s.vk.filter(m => m.view.text.includes("accepted both files")).length, 1);
  assert.equal(s.inputs.length, 1);
  assert.equal(fetch.mock.callCount(), 2);
});

test("a VK member lookup failure before downloading a file is not a file error", async t => {
  const s = await scenario(t, false, true, false, true);
  s.loadUsing(async () => {
    s.onMembers(() => { throw Error("private diagnostic detail"); });
    return [{ key: "1", kind: "file", fileName: "test.pdf", url: fileUrl }];
  });
  const fetch = t.mock.method(globalThis, "fetch", async () => new Response(vkPdf));
  await s.send(8, "read", batch(8));
  await s.state.worker.flush();
  assert.equal(fetch.mock.callCount(), 0);
  assert.equal(s.inputs.length, 0);
  assert.equal(s.vk.at(-1)?.peerId, access.ownerId);
  assert.match(s.vk.at(-1)!.view.text, /список участников из VK.*не отправлен/iu);
  assert.doesNotMatch(s.vk.at(-1)!.view.text, /private diagnostic detail|вложения/iu);
});

test("VK file batch rejects partial downloads, revoked membership and missing grants before submitting text", async t => {
  const s = await scenario(t, false, true, false, true);
  const data = { key: "1", kind: "file" as const, fileName: "test.pdf", url: fileUrl };
  let files = [data];
  let loads = 0;
  s.loadUsing(async () => { ++loads; return files; });
  const fetch = t.mock.method(globalThis, "fetch", async (url: URL) => {
    if (String(url).endsWith("revoke")) s.flags.allowed = false;
    return new Response(String(url).endsWith("empty") ? "" : vkPdf);
  });
  await s.send(8, "read", { hasAttachments: true });
  await s.send(9, "/status", batch(9));
  await s.send(10, "read", { ...batch(10), replyToMessageId: 1 });
  await s.send(11, "read", { ...batch(11), vkSentAtMs: 0 });
  await s.send(12, "read", { ...batch(12), mergedEventIds: ["extra"] });
  const old = await scenario(t, false, true);
  old.loadUsing(async () => { ++loads; return [data]; });
  await old.send(8, "read", batch(8));
  assert.equal(old.inputs.length, 0);
  assert.equal(loads, 0);
  files = [data, { ...data, url: "https://example.invalid/a" }];
  await s.send(13, "read", batch(13));
  files = [data, { ...data, url: fileUrl + "empty" }];
  await s.send(14, "read", batch(14));
  files = [Object.assign({}, data, { sizeBytes: 1_000_001 })];
  await s.send(15, "read", batch(15));
  files = [Object.assign({}, data, { sizeBytes: 1 })];
  await s.send(16, "read", batch(16));
  files = [{ ...data, url: fileUrl + "revoke" }];
  await s.send(17, "read", batch(17));
  assert.equal(fetch.mock.callCount(), 5);
  assert.equal(s.inputs.length, 0);
  s.flags.allowed = true;
  files = [data];
  await s.send(18, "read", batch(18));
  await s.send(19, "read", batch(19));
  assert.equal(s.inputs.length, 2);
  assert.notEqual(s.inputs[0]?.messageID, s.inputs[1]?.messageID);
  assert.notEqual(s.inputs[0]?.parts[1]?.id, s.inputs[1]?.parts[1]?.id);
});

test("a registry refusal or revoked OpenCode grant blocks catch-up without falling back to the journal", async t => {
  const s = await scenario(t);
  const { store, applications } = s.state;
  const [bound] = store.gatewayPeers(applications);
  assert.ok(bound);
  assert.ok(bound.current());
  assert.deepEqual(store.gatewayPeers(new ApplicationRegistry()), []);
  s.flags.authorized = false;
  assert.equal(bound.current(), false);
  assert.deepEqual(store.gatewayPeers(applications), []);
  assert.deepEqual(s.inputs, []);
});

test("real VK event parser and history recovery share a single operation and ignore an untrusted sender", async t => {
  const s = await scenario(t);
  const vk = new VK({ token: "test-only" });
  const poll = t.mock.method(vk.updates, "startPolling", async () => {});
  t.mock.method(vk.updates, "stop", async () => {});
  const msg = (id: number, from: number, text: string) => ({
    peer_id: peer, from_id: from, conversation_message_id: id, id: 0,
    date: Math.floor(Date.now() / 1000) - 10, text, out: 0, attachments: [],
  });
  const incoming = msg(8, 42, "one");
  const later = msg(9, 42, "one");
  const user = msg(10, 53, "other");
  t.mock.method(vk.api, "callWithRequest", async () => ({ count: 3, items: [later, user, incoming] }) as never);
  const config = loadDesktopBridgeConfig({ VK_GROUP_TOKEN: "test-only", VK_GROUP_ID: "101", VK_OWNER_ID: "42" });
  const gateway = new DesktopVkGateway(config, vk, 0, undefined, async () => "QA");
  t.after(() => gateway.stop());
  const { manager, store } = s.state;
  const received: BridgeInput[] = [];
  await gateway.start(async (e, ingress) => { received.push(e); await manager.handle(e, ingress); }, store);
  const update = { type: "message_new", group_id: 101, event_id: "lp", v: "5.199",
    object: { message: incoming, client_info: {} } };
  await vk.updates.handleWebhookUpdate(update);
  gateway.startReconciliation(store, s.state.applications);
  await vk.updates.handleWebhookUpdate(update);
  for (let i = 0; i < 100 && store.getValue("vk-inbound-cursor:" + peer) !== 10; ++i)
    await new Promise(resolve => setTimeout(resolve, 5));
  await manager.idle();
  assert.equal(store.getValue("vk-inbound-cursor:" + peer), 10);
  assert.equal(poll.mock.callCount(), 1);
  assert.deepEqual(s.inputs.map(a => a.parts[0].text), ["one", "one"]);
  assert.equal(store.inputSettled(JSON.stringify([peer, "message:10"])), true);
  const forward = { ...msg(11, 42, "body without context"), fwd_messages: [msg(3, 42, "forwarded")] };
  const doc = { ...msg(12, 42, "/queue file"), attachments: [{ type: "doc", doc: {
    id: 1, owner_id: 42, title: "qa", url: "https://example.invalid/file", size: 5, ext: "txt", type: 1, date: 123,
  } }] };
  for (const message of [forward, doc]) {
    await vk.updates.handleWebhookUpdate({ ...update, event_id: "test-" + message.conversation_message_id,
      object: { message, client_info: {} } });
    await manager.idle();
    const original = received.find(e => e.eventId === "message:" + message.conversation_message_id);
    assert.ok(original);
    assert.equal(original.hasAttachments, true);
    assert.equal(original.attachments?.length ?? 0, 0);
  }
  assert.equal(s.inputs.length, 2);
});

test("a VK delivery guard failure is not a failed VK write", async t => {
  const vk = new VK({ token: "test-only" });
  const config = loadDesktopBridgeConfig({ VK_GROUP_TOKEN: "test-only", VK_GROUP_ID: "101", VK_OWNER_ID: "42" });
  const gateway = new DesktopVkGateway(config, vk, 0);
  const calls = t.mock.method(vk.api, "callWithRequest", async () => { throw Error("write failed"); });
  const view = { text: "test" };
  await assert.rejects(gateway.sendChecked(peer, view, 1, async () => { throw Error("not allowed"); }), /not allowed/);
  assert.equal(calls.mock.callCount(), 0);
  // Read health while the next write waits for its slot, without triggering API probes.
  const writes = async () => (await gateway.health()).find(check => check.name === "vk_writes")?.state;
  const first = assert.rejects(gateway.send(peer, view, 2), /write failed/);
  assert.equal(await writes(), "ok");
  await first;
  const next = assert.rejects(gateway.send(peer, view, 3), /write failed/);
  assert.equal(await writes(), "degraded");
  await next;
  assert.equal(calls.mock.callCount(), 2);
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
  const handle = { peerId: peer, conversationMessageId: 350 };
  const stale = async () => { throw Error("cancelled while queued"); };
  await assert.rejects(gateway.edit(handle, view, stale), /cancelled while queued/u);
  await assert.rejects(gateway.delete(handle, stale), /cancelled while queued/u);
  assert.equal(calls, 0);
  data = { count: 2, items: [{ member_id: 42 }, { member_id: -101 }] };
  assert.deepEqual(await gateway.pilotMembers(peer), [42, -101]);
  data = { count: 3, items: [{ member_id: 42 }, { member_id: -101 }] };
  assert.deepEqual(await gateway.pilotMembers(peer), []);
  for (const mismatch of [{ from_id: 42 }, { peer_id: peer + 1 }, { random_id: 12 }, { text: "wrong" },
    { deleted: 1 }, { conversation_message_id: 0 }]) {
    data = { items: [{ ...receipt, ...mismatch }] };
    assert.equal(await gateway.findSent(peer, view, 122), null);
  }
  data = { items: [receipt, receipt] };
  assert.equal(await gateway.findSent(peer, view, 122), null);
  data = { items: [receipt] };
  assert.deepEqual(await gateway.findSent(peer, view, 122), { peerId: peer, conversationMessageId: 350 });
  const batch = { ...view, attachments: ["doc-101_51", "photo42_7_example"] };
  const doc = { type: "doc", doc: { id: 51, owner_id: -101 } };
  const photo = { type: "photo", photo: { id: 7, owner_id: 42 } };
  for (const attachments of [undefined, [photo, doc], [doc], [doc, doc], [doc, { ...photo, photo: { id: 7, owner_id: 43 } }]]) {
    data = { items: [{ ...receipt, attachments }] };
    assert.equal(await gateway.findSent(peer, batch, 122), null);
  }
  data = { items: [{ ...receipt, attachments: [doc, photo] }] };
  assert.equal(await gateway.findSent(peer, view, 122), null);
  assert.equal((await gateway.findSent(peer, batch, 122))?.conversationMessageId, 350);
  const panel = { text: "VKodex · менеджер\n" + "x".repeat(5_000), buttons: [{ label: "Назад", action: "menu" }] };
  const wire = vkSendParams(peer, panel, 122);
  assert.notEqual(wire.message, panel.text);
  data = { items: [{ ...receipt, text: wire.message }] };
  assert.equal((await gateway.findSent(peer, panel, 122))?.conversationMessageId, 350);
  await assert.rejects(gateway.pilotFloor(peer));
});

test("VK pairing uses only an exact conversation cursor, never the contents or global ID of a message", async t => {
  const vk = new VK({ token: "test-only" });
  const config = loadDesktopBridgeConfig({ VK_GROUP_TOKEN: "test-only", VK_GROUP_ID: "101", VK_OWNER_ID: "42" });
  const gateway = new DesktopVkGateway(config, vk, 0);
  const row = { peer: { id: peer, type: "chat" }, chat_settings: { state: "in" },
    last_message_id: 938, last_conversation_message_id: 350 };
  let data: unknown = { count: 1, items: [row] };
  const methods: string[] = [];
  t.mock.method(vk.api, "callWithRequest", async (request: { method: string }) => {
    methods.push(request.method);
    if (!data) throw Error("refused");
    return data as never;
  });
  assert.equal(await gateway.pilotFloor(peer), 350);
  for (const bad of [{ peer: { id: peer + 1, type: "chat" } }, { peer: { id: peer, type: "user" } },
    { chat_settings: { state: "left" } }, { last_conversation_message_id: undefined },
    { last_conversation_message_id: 0 }, { last_conversation_message_id: 2.5 }]) {
    data = { count: 1, items: [{ ...row, ...bad }] };
    await assert.rejects(gateway.pilotFloor(peer));
  }
  for (data of [{ count: 1, items: [] }, { count: 1, items: [row, row] }, { count: 2, items: [row] }, null])
    await assert.rejects(gateway.pilotFloor(peer));
  assert.equal(methods.length, 11);
  assert.deepEqual([...new Set(methods)], ["messages.getConversationsById"]);
});

test("a writable peer with hidden counters can prove only the fresh service marker by its VK receipt", async t => {
  const vk = new VK({ token: "test-only" });
  const gateway = new DesktopVkGateway(loadDesktopBridgeConfig({ VK_GROUP_TOKEN: "test-only", VK_GROUP_ID: "101", VK_OWNER_ID: "42" }), vk, 0);
  const row = { peer: { id: peer, type: "chat" }, chat_settings: { state: "in" }, can_write: { allowed: true },
    last_message_id: 0, last_conversation_message_id: 0 };
  const receipt = { peer_id: peer, conversation_message_id: 3, from_id: -101, random_id: 213, text: "service ack 24" };
  let metadata = row;
  let result: unknown[] = [receipt];
  t.mock.method(vk.api, "callWithRequest", async ({ method, params }: { method: string; params: Record<string, unknown> }) => {
    if (method === "messages.getConversationsById") return { count: 1, items: [metadata] } as never;
    assert.equal(method, "messages.getByConversationMessageId");
    assert.equal(params.peer_id, peer);
    assert.equal(params.group_id, 101);
    assert.deepEqual(params.conversation_message_ids, [3]);
    return { count: result.length, items: result } as never;
  });
  assert.equal(await gateway.pilotFloor(peer), "hidden");
  for (metadata of [{ ...row, can_write: { allowed: false } }, { ...row, last_message_id: 509 },
    { ...row, chat_settings: { state: "left" } }, { ...row, peer: { ...row.peer, id: peer + 1 } }])
    await assert.rejects(gateway.pilotFloor(peer));
  const verify = () => gateway.verifyPilotMarker({ peerId: peer, conversationMessageId: 3 }, receipt.text, 213);
  assert.equal(await verify(), true);
  for (const diff of [{ deleted: 1 }, { text: "older ack" }, { peer_id: peer + 1 }, { from_id: 42 },
    { random_id: 212 }, { conversation_message_id: 1 }]) {
    result = [{ ...receipt, ...diff }];
    assert.equal(await verify(), false);
  }
  for (result of [[], [receipt, receipt]]) assert.equal(await verify(), false);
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

test("the manager shows the opted-in provider, button and text lead to the same scoped session card", async t => {
  const s = await scenario(t, true);
  const dashboard = async (id: number, text: string, fields?: Partial<BridgeInput>) => {
    await s.send(id, text, { peerId: 42, ...fields });
    await s.state.worker.flush();
    return s.vk.at(-1)!.view;
  };
  const home = await dashboard(20, "/menu");
  const oc = home.buttons?.find(item => item.label === "OpenCode");
  assert.ok(oc, home.text);
  assert.match(home.text, /\/opencode/u);
  const viaButton = await dashboard(21, "", { eventId: "callback:provider", action: oc.action });
  assert.match(viaButton.text, /ses_Pilot/);
  assert.ok(viaButton.text.includes(basename(target.directory)));
  assert.equal((await dashboard(22, "/opencode")).text, viaButton.text);
  assert.equal((await dashboard(23, "/button " + oc.action)).text, viaButton.text);
  assert.match((await dashboard(24, "/help")).text, /\/opencode/);
  assert.equal(s.inputs.length, 0);
});

test("a configured but unavailable OpenCode catalog still has a private status, unlike an unconfigured bridge", async t => {
  for (const unavailableOpenCode of [0, 2]) {
    const store = new BridgeStore();
    t.after(() => store.close());
    const sent: View[] = [];
    const chat = {
      send: async (peerId: number, view: View) => {
        assert.equal(peerId, access.ownerId);
        return { peerId, conversationMessageId: 100 + sent.push(view) };
      },
    } as unknown as BridgeChat;
    const fail = (): never => { throw Error("Unexpected Codex work"); };
    const desktop = { capabilities: {}, listTasks: async () => [] } as unknown as CodexTasks;
    const runtime = new BridgeRuntime(access, desktop, chat, store, {
      states: { subscribe: fail, close() {} }, history: { enable: fail, disable: fail, poll: fail }, observe: fail,
      applications: [openCodeApplication({ unavailable: unavailableOpenCode })],
    });
    const ask = async (n: number, text: string, fields: Partial<BridgeInput> = {}) => {
      await runtime.handle({ peerId: 42, senderId: 42, eventId: "message:" + n, text, ...fields });
      return sent.at(-1)!;
    };
    const home = await ask(1, "/menu");
    const entry = home.buttons?.find(b => b.action === "oc:menu");
    const help = await ask(2, "/help");
    if (!unavailableOpenCode) {
      assert.equal(entry, undefined);
      assert.doesNotMatch(home.text + help.text, /opencode/iu);
      continue;
    }
    // A slash-prefixed command could otherwise be taken for a POSIX workspace.
    const draft = { id: "draft", stage: "workspace" as const, projectId: null, projectTitle: "Без проекта" };
    store.saveDraft(draft);
    const status = await ask(3, "/opencode");
    assert.match(status.text, /OpenCode.*недоступ/iu);
    assert.match(status.text, /плагин/iu);
    assert.ok(entry);
    assert.match(help.text, /\/opencode/u);
    assert.match((await ask(4, "/buttons", { replyToMessageId: 101 })).text, /OpenCode\n\/opencode\b/u);
    assert.equal((await ask(5, "/button oc:menu")).text, status.text);
    assert.equal((await ask(6, "", { action: entry.action, eventId: "callback:status" })).text, status.text);
    assert.equal((await ask(7, "", { action: "oc:" + randomUUID(), eventId: "callback:expired" })).text, status.text);
    const before = sent.length;
    await ask(8, "/opencode", { senderId: 99 });
    await ask(3, "/opencode");
    assert.equal(sent.length, before);
    assert.deepEqual(store.getDraft(), draft);
    assert.equal(openCodeJournal(store), undefined);
    assert.deepEqual(store.bindings(), []);
  }
});

test("owner text OpenCode menu navigates the bound task without submitting to either provider", async t => {
  const s = await scenario(t, false, true, false, false, true);
  let id = 11;
  const show = async (text: string, action?: string) => {
    const n = s.vk.length;
    await s.send(++id, text, action ? { action, eventId: "callback:" + id } : {});
    await s.state.worker.flush();
    assert.equal(s.vk.length, n + 1);
    assert.equal(s.vk[n]!.peerId, peer);
    return s.vk[n]!.view;
  };
  const menu = await show("/menu");
  assert.match(menu.text, /OpenCode.*\nИсточник: OpenCode Desktop\nПроект: .+\nСтатус: агент свободен\nМодель: qa\/small/u);
  assert.ok(menu.text.includes("\nПроект: " + [...basename(target.directory)].slice(0, 50).join("") + "\n"));
  assert.match(menu.text, /OpenCode Desktop подключён.*\nК отправке в VK — 0/u);
  assert.match(menu.text, /смена модели.*не включена/iu);
  assert.doesNotMatch(menu.text, /Последнее подтверждение|Доступны \/menu/);
  assert.equal(menu.text.includes(target.directory), false);
  assert.deepEqual(menu.buttons?.map(b => b.label), ["Обновить", "Статус", "О сессии", "Команды"]);
  const [refresh, status, session, help] = menu.buttons!;
  for (const action of ["menu", refresh!.action]) assert.deepEqual(await show("", action), menu);
  assert.deepEqual(await show("Меню"), menu);
  const detail = await show("", status!.action);
  assert.match(detail.text, /^OpenCode · Статус\nИсточник: OpenCode Desktop\nПроект: .+\nСтатус: агент свободен\nМодель: qa\/small\nАгент: plan\nOpenCode Desktop подключён\.\nК отправке в VK — 0\.\nПоследнее подтверждение/u);
  assert.match(detail.text, /Последнее подтверждение/);
  assert.deepEqual(detail.buttons?.map(b => b.label), ["Обновить", "Меню задачи"]);
  assert.deepEqual(detail, await show("/status"));
  const back = detail.buttons?.find(button => button.label === "Меню задачи");
  assert.ok(back);
  assert.deepEqual(await show("", back.action), menu);
  const info = await show("/button " + session!.action);
  assert.match(info.text, /OpenCode.*1\.18\.21[\s\S]*Агент: plan/u);
  assert.equal(info.text.includes(target.directory), false);
  assert.deepEqual(info, await show("/session"));
  const commands = await show("", help!.action);
  assert.match(commands.text, /Ответь \/buttons/u);
  assert.match(commands.text, /\/menu[\s\S]*\/status[\s\S]*\/session/);
  assert.doesNotMatch(commands.text, /\/model|\/compact|\/goal|\/stop/);
  assert.deepEqual(commands, await show("/help"));
  s.reboot();
  assert.deepEqual(await show("", refresh!.action), menu);
  assert.match((await show("", session!.action + "0")).text, /недоступна/);
  assert.equal(s.inputs.length, 0);
  await s.send(++id, "hello");
  await s.state.router.sync();
  await s.state.worker.flush();
  const reply = s.vk.at(-1)!.view;
  assert.equal(reply.text, "Ответ 1");
  const open = reply.buttons?.find(button => button.label === "Меню");
  assert.ok(open);
  assert.deepEqual(await show("", open.action), menu);
  assert.equal(s.inputs.length, 1);
});

test("registered help stops advertising prompts and files when the source is offline and recovers after reading it", async t => {
  const s = await scenario(t, false, true, false, true, true);
  const help = async (id: number) => {
    await s.send(id, "/help");
    await s.state.worker.flush();
    return s.vk.at(-1)!.view;
  };
  assert.match((await help(10)).text, /файлов PNG/u);
  s.flags.offline = true;
  const offline = await help(11);
  assert.match(offline.text, /^\/status\b/mu);
  assert.doesNotMatch(offline.text, /продолжает сессию|передаётся как уточнение|файлов PNG/u);
  assert.match(offline.text, /недоступен|приостановлен/u);
  assert.deepEqual(offline.buttons?.map(b => b.label), ["Меню задачи"]);
  s.flags.offline = false;
  assert.match((await help(12)).text, /продолжает сессию/u);
  assert.equal(s.inputs.length, 0);
});

test("OpenCode menu hides actions without a fresh session and never reveals unsafe selection metadata", async t => {
  const s = await scenario(t, false, true, true);
  const last = initial();
  last.info.agent = "private\nagent";
  last.info.model = { providerID: "password=private", modelID: "private-name" };
  s.messages.push({ ...last, info: { ...last.info, id: "msg_unsafe" } });
  for (const [i, text] of ["/menu", "/session"].entries()) {
    await s.send(10 + i, text);
    await s.state.worker.flush();
    assert.match(s.vk.at(-1)!.view.text, /Модель: нет данных/);
    assert.doesNotMatch(s.vk.at(-1)!.view.text, /private/);
  }
  s.flags.offline = true;
  await s.send(12, "/menu");
  await s.state.worker.flush();
  const offline = s.vk.at(-1)!.view;
  assert.match(offline.text, /связь.*потеряна/iu);
  assert.match(offline.text, /Источник: OpenCode Desktop\nПроект: нет данных\nСтатус:/u);
  assert.match(offline.text, /Статус: состояние агента неизвестно\nМодель: нет данных[\s\S]*\nСвязь с OpenCode Desktop потеряна.*\nК отправке в VK — 0\./u);
  assert.doesNotMatch(offline.text, /Desktop подключён/);
  assert.doesNotMatch(JSON.stringify(offline), /Сжать контекст|oc:models|private|qa\/small/);
  assert.equal(s.inputs.length, 0);
});

test("status refresh stays local and a stale control or edited message never becomes a prompt", async t => {
  const s = await scenario(t);
  await s.send(9, "/menu");
  await s.state.worker.flush();
  const status = s.vk.at(-1)!.view;
  assert.match(status.text, /агент свободен/);
  const action = status.buttons?.[0]?.action;
  assert.ok(action);
  await s.send(10, "", { eventId: "callback:status", action });
  await s.state.worker.flush();
  assert.equal(s.vk.at(-1)!.view.text, status.text);
  await s.send(11, "", { eventId: "callback:stale", action: action + "x" });
  await s.send(12, "edit", { eventId: "message-edit:12:abc", editOfMessageId: 12 });
  await s.state.worker.flush();
  assert.match(s.vk.at(-2)!.view.text, /недоступн/);
  assert.match(s.vk.at(-1)!.view.text, /не отправлен/);
  s.flags.allowed = false;
  await s.state.router.sync();
  assert.match(s.state.router.health().detail, /состав беседы/);
  s.flags.allowed = true;
  s.flags.offline = true;
  s.jump();
  await s.state.router.sync();
  assert.match(s.state.router.health().detail, /связь.+потеряна.*Последнее подтверждение/);
  assert.equal(s.inputs.length, 0);
});

test("unsupported session commands are explained before checking the link and never expose arguments", async t => {
  const s = await scenario(t, false, true, false, false, true);
  let reads = 0;
  s.state.sdk.messages = async () => { reads++; return { data: s.messages }; };
  s.flags.offline = true;
  let id = 8;
  for (const verb of ["/stop", "/queue", "/goal", "/model", "/new", "/compact"]) {
    await s.send(++id, verb + " private-argument");
    await s.state.worker.flush();
    const last = s.vk.at(-1)!;
    assert.equal(last.peerId, peer);
    assert.ok(last.view.text.includes(verb), verb);
    assert.doesNotMatch(last.view.text, /private-argument|отсутствовала или сменилась/u);
  }
  assert.equal(reads, 0);
  assert.equal(s.inputs.length, 0);
});

test("provider-specific refusals are actionable, private, and never call the session", async t => {
  const s = await scenario(t);
  const commands = ["/stop", "/queue later", "/model gpt-6", "/models", "/open", "/compact", "/goal", "/limits", "/suggest", "/new"];
  for (const [index, command] of commands.entries()) {
    await s.send(index + 8, command);
    await s.state.worker.flush();
    const last = s.vk.at(-1)!;
    assert.equal(last.peerId, peer);
    assert.ok(last.view.text.includes(command.split(" ")[0]!));
    assert.match(last.view.text, /OpenCode/);
    assert.doesNotMatch(last.view.text, /later|gpt-6/);
  }
  assert.equal(s.inputs.length, 0);
});

test("blocked OpenCode observation cannot delay independent Desktop and VS Code inputs on the same gateway", { timeout: 6000 }, async t => {
  const s = await scenario(t, true);
  const { store, desktop, sdk } = s.state;
  const calls: SubmitTaskRequest[] = [];
  Object.assign(desktop, {
    async submitWithReceipt(request: SubmitTaskRequest) {
      await request.beforeSend?.();
      calls.push(request);
      return { mode: "start", turnId: "turn-" + request.task.sourceId };
    },
  });
  let start!: () => void, release!: () => void;
  const opened = new Promise<void>(resolve => { start = resolve; });
  const resume = new Promise<void>(resolve => { release = resolve; });
  const messages = sdk.messages;
  sdk.messages = async query => {
    start();
    await resume;
    return messages(query);
  };
  const waiting = s.send(13, "only OpenCode");
  await opened;
  try {
    const sends = ["desktop", "work"].map((sourceId, i) => {
      const b = store.ensureBinding({ sourceId, hostId: "local", threadId: "same-title", title: "OpenCode",
        workspace: process.cwd(), updatedAt: 1 });
      store.setChat(b.id, peer + i + 1, 6 + i);
      return s.send(13, "only " + sourceId, { peerId: peer + i + 1 });
    });
    await Promise.all(sends);
    assert.deepEqual(calls.map(c => [c.task.sourceId, c.text]).sort(),
      [["desktop", "only desktop"], ["work", "only work"]]);
    assert.equal(new Set(calls.map(c => c.operationId)).size, 2);
    assert.equal(s.inputs.length, 0);
    assert.equal(store.bindings().length, 2);
    assert.equal(store.gatewayPeers().length, 3);
  } finally {
    release();
    await waiting;
  }
  await s.state.worker.flush();
  assert.deepEqual(s.inputs.map(c => c.parts[0].text), ["only OpenCode"]);
  assert.deepEqual(s.vk.filter(v => v.view.text === "Ответ 1").map(v => v.peerId), [peer]);
});

test("revoking the pilot stops new reads, writes and pending publications, even with a still-live client", async t => {
  const s = await scenario(t);
  await s.send(8, "existing");
  assert.equal(s.inputs.length, 1);
  const count = s.vk.length;
  let reads = 0;
  const messages = s.state.sdk.messages;
  s.state.sdk.messages = async request => { reads++; return messages(request); };
  s.flags.authorized = false;
  await s.state.worker.flush();
  await s.send(9, "after revocation");
  await s.state.router.sync();
  await s.state.worker.flush();
  assert.deepEqual(s.vk.slice(count).map(m => m.peerId), [access.ownerId]);
  assert.match(s.vk.at(-1)!.view.text, /OpenCode.*не отправлен/u);
  assert.equal(reads, 0);
  assert.equal(s.inputs.length, 1);
  assert.equal(s.state.router.health().state, "degraded");
  assert.ok(s.state.store.pendingDeliveries().some(d => d.view.text === "Ответ 1"));
});

test("history loss stays visible across downtime until the same checkpoint returns; no replay", async t => {
  const s = await scenario(t);
  await s.send(8, "only once");
  await s.state.worker.flush();
  const old = s.messages.pop();
  await s.state.router.sync();
  assert.match(s.state.router.health().detail, /историю нужно сверить/iu);
  s.flags.offline = true;
  s.jump();
  s.reboot();
  await s.state.router.sync();
  await s.send(9, "/status");
  await s.state.worker.flush();
  assert.match(s.vk.at(-1)!.view.text, /историю нужно сверить/iu);
  s.flags.offline = false;
  await s.send(10, "unsafe");
  assert.equal(s.inputs.length, 1);
  s.messages.push(old);
  s.reboot();
  await s.state.router.sync();
  await s.state.worker.flush();
  assert.equal(s.state.router.health().state, "ok");
  assert.equal(s.vk.filter(item => item.view.text === "Ответ 1").length, 1);
  assert.equal(s.inputs.length, 1);
});

test("an idle session with an unresolved result remains degraded until the public result settles", async t => {
  const s = await scenario(t);
  const item = answer("msg_ambiguous", "complete");
  item.info.finish = "unknown";
  s.messages.push(item);
  await s.state.router.sync();
  await s.state.worker.flush();
  assert.equal(s.state.router.health().state, "degraded");
  assert.match(s.state.router.health().detail, /результат требует сверки/iu);
  item.info.finish = "stop";
  await s.state.router.sync();
  await s.state.worker.flush();
  assert.equal(s.state.router.health().state, "ok");
  assert.equal(s.vk.filter(item => item.view.text === "complete").length, 1);
});

test("health distinguishes a stale unsent delivery from missing VK acknowledgement after restart", async t => {
  const s = await scenario(t);
  await s.send(8, "single");
  assert.equal(s.state.router.health().state, "ok");
  s.jump(45_000);
  s.reboot();
  await s.state.router.sync();
  const waiting = s.state.router.health();
  assert.equal(waiting.state, "degraded");
  assert.match(waiting.detail, /45 с/);
  assert.doesNotMatch(waiting.detail, /Доставка в VK требует сверки/);
  s.flags.loseVK = true;
  await s.state.worker.flush();
  const lost = s.state.router.health();
  assert.match(lost.detail, /Доставка в VK требует сверки/);
  assert.match(lost.detail, /45 с/);
  s.flags.loseVK = false;
  s.jump();
  await s.state.worker.flush();
  await s.state.router.sync();
  assert.equal(s.state.router.health().state, "ok");
  assert.equal(s.vk.filter(item => item.view.text === "Ответ 1").length, 1);
  s.flags.offline = true;
  assert.equal(s.state.router.health().state, "degraded");
  assert.match(s.state.router.health().detail, /связь с приложением потеряна/);
});

test("Desktop compaction during a chat pauses OpenCode without submitting and does not replay the refused input", async t => {
  const s = await scenario(t);
  const msg = admitted(prepareText("local", selection));
  s.messages.push({ ...msg, parts: [{ ...msg.parts[0], type: "compaction" }] });
  await s.send(11, "do not dispatch while summarizing");
  await s.state.worker.flush();
  assert.equal(s.inputs.length, 0);
  assert.match(s.state.router.health().detail, /сжатие|сжимает/);
  assert.match(s.vk.at(-1)!.view.text, /сжатие|сжимает/);
  const hidden = answer("msg_internal_summary", "do not forward this summary");
  s.messages.push({ ...hidden, info: { ...hidden.info, parentID: msg.info.id, summary: true } });
  s.reboot();
  await s.state.router.sync();
  await s.send(11, "do not dispatch while summarizing");
  await s.send(12, "new request");
  await s.state.worker.flush();
  assert.deepEqual(s.inputs.map(i => i.parts[0].text), ["new request"]);
  assert.ok(s.vk.some(m => m.view.text === "Ответ 1"));
  assert.ok(!s.vk.some(m => m.view.text.includes("do not forward")));
});

function publicStep(id: string, parentID: string, text: string) {
  const item = answer(id, text);
  const part = (type: string) => ({ id: "prt_" + type + "_" + id, messageID: id, sessionID, type });
  return { info: { ...item.info, parentID, finish: "tool-calls" },
    parts: [part("step-start"), { ...part("reasoning"), text: "hidden" }, ...item.parts,
      { ...part("text"), text: "internal", synthetic: true }, { ...part("tool"), state: { output: "internal" } },
      part("step-finish")] };
}

test("shared publication on OpenCode", async t => {
  const s = await scenario(t, false, true);
  s.flags.record = false;
  const sync = async () => { await s.state.router.sync(); await s.state.worker.flush(); };
  await exercisePublication({
    peer, sent: () => s.vk,
    requests: () => s.inputs.map(body => body.parts[0].text),
    async request(text) { await s.send(8, text); s.messages.push(admitted(s.inputs[0]!)); },
    async observe(type, text) {
      const parentID = s.inputs[0]!.messageID;
      if (type === "progress") s.messages.push(publicStep("msg_work", parentID, text));
      else {
        const done = answer("msg_done", text);
        s.messages.push({ ...done, info: { ...done.info, parentID } });
      }
      await sync();
    },
    async recover() { s.reboot(); await sync(); },
  });
  assert.doesNotMatch(JSON.stringify(s.vk), /hidden|internal/u);
});

test("revoking the project model grant during the final audience check prevents an extended child binding", async t => {
  const s = await scenario(t, false, true, false, false, true, undefined, "revoked");
  const parent = openCodeJournal(s.state.store)!.byPeer(peer + 1)!;
  assert.equal(parent.permissionRevision, 1);
  assert.equal(parent.models, undefined);
  assert.equal(s.inputs.length, 0);
  assert.ok(!s.vk.some(x => x.view.text.startsWith("OpenCode подключён")));
});

test("created chat uses the shared model menu before the first prompt and verifies the reply after reconnect", async t => {
  const s = await scenario(t, false, true, true, false, true, undefined, "choose");
  const ask = async (id: number, text: string) => {
    await s.send(id, text);
    await s.state.worker.flush();
    return s.vk.at(-1)!.view;
  };
  const home = await ask(10, "/menu");
  assert.ok(home.buttons?.some(b => b.label === "Модель"));
  assert.ok(!home.buttons?.some(b => b.label.includes("Сжать")));
  const card = await ask(11, "/model");
  assert.match(card.text, /ещё нет запросов/);
  assert.doesNotMatch(card.text, /последнего запроса/);
  assert.match(card.text, /qa\/large/);
  assert.equal(s.inputs.length, 0);
  assert.match((await ask(12, "/model large")).text, /qa\/large/);
  await ask(13, "Первое сообщение");
  assert.deepEqual(s.inputs.map(body => body.model), [{ providerID: "qa", modelID: "large" }]);
  s.reboot();
  await s.state.router.sync();
  await s.state.worker.flush();
  assert.equal(s.vk.filter(item => item.view.text === "Ответ 1").length, 1);
  assert.match((await ask(14, "/model")).text, /последнего запроса — qa\/large/);
  assert.equal(s.inputs.length, 1);
});

test("empty OpenCode session publishes the first answer once across restarts and repeated VK input", async t => {
  const s = await scenario(t, false, true, false, false, true, undefined, "created");
  assert.equal(s.inputs.length, 0);
  const journal = new CreationJournal(s.state.store, access, target);
  const receipt = journal.current()!;
  const b = openCodeJournal(s.state.store)!.bindings()[0]!;
  const grant = { ...access, source: b.source, peerId: peer };
  const inspect = () => inspectOpenCodeJournal(s.file, target, grant, [], receipt);
  assert.equal(inspect().checkpoint.observed, 0);
  assert.throws(() => inspectOpenCodeJournal(s.file, target, grant));
  assert.throws(() => inspectOpenCodeJournal(s.file, target, grant, ["msg_other"], receipt));
  assert.throws(() => inspectOpenCodeJournal(s.file, target, grant, [], {
    ...receipt, ticket: { ...receipt.ticket, at: receipt.ticket.at - 1 },
  }));
  journal.reserve(journal.current()!.ticket.id, randomUUID(), Date.now());
  await s.send(9, "Первый запрос");
  assert.equal(s.inputs.length, 1);
  for (let i = 0; i < 2; i++) {
    s.reboot();
    await s.state.router.sync();
    await s.send(9, "Первый запрос");
    await s.state.worker.flush();
  }
  assert.equal(s.inputs.length, 1);
  assert.deepEqual(s.vk.filter(m => m.peerId === peer && m.view.text.startsWith("Ответ")).map(m => m.view.text), ["Ответ 1"]);
  assert.equal(inspect().operations.recorded, 1);
  assert.equal(inspect().checkpoint.observed, 2);
  s.state.store.setValue("oc-creation:" + b.id, null);
  assert.throws(inspect);
  assert.equal(openCodeJournal(s.state.store)!.gatewayBindings().length, 0);
});

test("an empty boundary cannot replace Desktop proof or publish an input during VK confirmation", async t => {
  for (const first of ["unapproved", "concurrent"] as const) {
    const s = await scenario(t, false, true, false, false, true, undefined, first);
    await s.state.router.sync();
    assert.equal(openCodeJournal(s.state.store)!.bindings().length, 0);
    assert.equal(s.inputs.length, 0);
    assert.equal(s.vk.filter(m => m.peerId === peer).length, 0);
  }
});

test("owner route publishes a verified preamble before the final and neither hidden parts nor duplicates on recovery", async t => {
  const s = await scenario(t, false, true);
  const start = admitted(prepareText("desktop user", selection));
  const end = answer("msg_end", "готово");
  const parentID = start.info.id;
  const step = publicStep("msg_step", parentID, "сверяю\n\n");
  s.messages.push(start, step, publicStep("msg_copy", parentID, "сверяю"),
    { ...end, info: { ...end.info, parentID } });
  await s.state.router.sync();
  s.reboot();
  await s.state.router.sync();
  await s.state.worker.flush();
  s.reboot();
  await s.state.router.sync();
  await s.state.worker.flush();
  const texts = s.vk.filter(m => m.peerId === peer).slice(1).map(m => m.view.text);
  assert.deepEqual(texts, ["OpenCode · ход работы\n\nсверяю", "готово"]);
  s.messages[3] = publicStep("msg_step", parentID, "замена");
  await s.state.router.sync();
  assert.match(s.state.router.health().detail, /Историю нужно сверить/);
});

test("a repeated final from the same parent avoids a second body, but identical messages from two turns remain distinct", async t => {
  const s = await scenario(t, false, true);
  const flush = async () => { await s.state.router.sync(); await s.state.worker.flush(); };
  for (let i = 0; i < 2; i++) {
    const user = admitted(prepareText("desktop", selection));
    const parentID = user.info.id;
    const end = answer("msg_done" + i, "итог");
    s.messages.push(user, publicStep("msg_step" + i, parentID, "итог"));
    if (i === 0) { await flush(); s.reboot(); }
    s.messages.push({ ...end, info: { ...end.info, parentID } });
    await flush();
  }
  const texts = s.vk.filter(m => m.peerId === peer).slice(1).map(m => m.view.text);
  assert.equal(texts.length, 3);
  assert.equal(texts[0], "OpenCode · ход работы\n\nитог");
  assert.match(texts[1]!, /совпадает/);
  assert.equal(texts[2], "итог");
});

test("unapproved, protected and incomplete step text cannot leak or arrive after a published final", async t => {
  for (const owner of [false, true]) {
    const s = await scenario(t, false, owner);
    const start = admitted(prepareText("desktop request", selection));
    const parentID = start.info.id;
    const first = publicStep("msg_pending", parentID, "late");
    const end = answer("msg_end", "разрешённый итог");
    s.messages.push(start, { ...first, info: { ...first.info, time: {} } },
      publicStep("msg_key", parentID, "password: example"),
      publicStep("msg_other", "msg_control", "outside boundary"),
      { ...end, info: { ...end.info, parentID } });
    await s.state.router.sync();
    await s.state.worker.flush();
    s.messages[3] = first;
    await s.state.router.sync();
    await s.state.worker.flush();
    assert.deepEqual(s.vk.filter(m => m.peerId === peer).slice(1).map(m => m.view.text), ["разрешённый итог"]);
  }
});

test("an idle session with no matched VK outcome holds ordinary input but a real busy session allows steer", async t => {
  const s = await scenario(t, false, true);
  s.flags.record = false;
  await s.send(8, "original question");
  s.messages.push(admitted(s.inputs[0]!));
  await s.state.router.sync();
  await s.state.worker.flush();
  await s.send(9, "/help");
  await s.state.worker.flush();
  assert.match(s.vk.at(-1)!.view.text, /Ввод из VK сейчас недоступен/u);
  await s.send(10, "should wait for the matched reply");
  await s.state.worker.flush();
  assert.equal(s.inputs.length, 1);
  assert.match(s.vk.at(-1)!.view.text, /сверк|сопостав|результат/iu);
  s.state.sdk.status = async () => ({ data: { [sessionID]: { type: "busy" } } });
  await s.send(11, "steer the current turn");
  assert.equal(s.inputs.length, 2);
  assert.equal(s.inputs[1]!.parts[0].text, "steer the current turn");
});

test("idle after a recorded VK input needs a matched outcome, not a tool step or another Desktop answer", async t => {
  const s = await scenario(t, false, true);
  s.flags.record = false;
  await s.send(8, "single VK input");
  const input = s.inputs[0]!;
  const other = admitted(prepareText("local", selection));
  const desktop = answer("msg_desktop", "desktop answer");
  s.messages.push(admitted(input), publicStep("msg_work", input.messageID, "сверяю"),
    other, { ...desktop, info: { ...desktop.info, parentID: other.info.id } });
  const flush = async () => { await s.state.router.sync(); await s.state.worker.flush(); };
  await flush();
  assert.equal(s.state.router.health().state, "ok");
  assert.match(s.state.router.health().detail, /из VK записано/);
  s.jump(31_000);
  s.reboot();
  await flush();
  assert.equal(s.state.router.health().state, "degraded");
  await s.send(9, "/status");
  await s.state.worker.flush();
  assert.match(s.vk.at(-1)!.view.text, /итог не сопоставлен.*не повторялся/iu);
  assert.deepEqual(traceOpenCode(s.file, peer, 8)?.fragments.map(m => [m.message, m.kind]),
    [["msg_work", "progress"]]);
  const result = answer("msg_vk", "actual answer");
  s.messages.push({ ...result, info: { ...result.info, parentID: input.messageID } });
  await flush();
  assert.equal(s.state.router.health().state, "ok");
  assert.doesNotMatch(s.state.router.health().detail, /не сопоставлен/);
  assert.equal(s.inputs.length, 1);
  assert.equal(s.vk.filter(v => v.view.text === "actual answer").length, 1);
  assert.deepEqual(traceOpenCode(s.file, peer, 8)?.fragments.map(m => [m.message, m.kind]),
    [["msg_work", "progress"], ["msg_vk", "final"]]);
});

async function withOnlySecondReply(t: import("node:test").TestContext) {
  const s = await scenario(t, false, true);
  const flush = async () => { await s.state.router.sync(); await s.state.worker.flush(); };
  s.flags.record = false;
  await s.send(8, "first VK input");
  const original = s.inputs[0]!;
  s.messages.push(admitted(original));
  await flush();
  assert.equal(traceOpenCode(s.file, peer, 8)?.state, "recorded");

  // The second message is a steer. An idle session cannot accept new input
  // until the missing terminal outcome has been reconciled.
  const status = s.state.sdk.status;
  s.state.sdk.status = async () => ({ data: { [sessionID]: { type: "busy" } } });
  s.flags.record = true;
  await s.send(9, "second VK input");
  s.state.sdk.status = status;
  await flush();
  assert.equal(traceOpenCode(s.file, peer, 9)?.fragments[0]?.state, "delivered");
  assert.deepEqual(traceOpenCode(s.file, peer, 8)?.fragments, []);
  return { s, original, flush };
}

test("a renewal rechecks unmatched VK inputs even if the old bridge saved a healthy idle status", async t => {
  const { s } = await withOnlySecondReply(t);
  const b = openCodeJournal(s.state.store)!.bindings()[0]!;
  // Earlier builds only tracked the last input and persisted this status.
  s.state.store.setValue("oc-state:" + b.id, { at: Date.now(), state: "idle" });
  s.renew(1200);
  await s.send(10, "/opencode", { peerId: 42 });
  await s.state.worker.flush();
  const action = s.vk.at(-1)!.view.buttons![0]!.action;
  await s.send(11, "", { peerId: 42, eventId: "callback:renew", action });
  await s.state.worker.flush();
  assert.equal(openCodeJournal(s.state.store)!.gatewayBindings().length, 0);
  assert.match(s.vk.at(-1)!.view.text, /Новый допуск не включён/);
  assert.equal(s.inputs.length, 2);
});

test("a newer VK reply cannot hide an earlier unmatched OpenCode input across restart", async t => {
  const { s, original, flush } = await withOnlySecondReply(t);
  s.jump(31_000);
  s.reboot();
  await flush();
  assert.equal(s.state.router.health().state, "degraded");
  await s.send(10, "/status");
  await s.state.worker.flush();
  assert.match(s.vk.at(-1)!.view.text, /итог не сопоставлен/iu);

  const result = answer("msg_late", "late first answer");
  s.messages.push({ ...result, info: { ...result.info, parentID: original.messageID } });
  await flush();
  await flush();
  assert.equal(s.state.router.health().state, "ok");
  assert.equal(s.inputs.length, 2);
  assert.equal(s.vk.filter(m => m.view.text === "late first answer").length, 1);
  assert.equal(s.vk.filter(m => m.view.text === "Ответ 2").length, 1);
});

test("OpenCode thinking uses one silent VK message across observations and a restart", async t => {
  const s = await scenario(t, false, true);
  const flush = async () => { await s.state.router.sync(); await s.state.worker.flush(); };
  s.state.sdk.status = async () => ({ data: { [sessionID]: { type: "busy" } } });
  const before = s.vk.length;
  await flush();
  assert.equal(s.vk.length, before + 1);
  const initial = s.vk.at(-1)!;
  assert.equal(initial.peerId, peer);
  assert.equal(initial.view.silent, true);
  assert.match(initial.view.text, /^думаю\.\.\. · обновлено/u);
  s.jump(19_999); await flush();
  assert.equal(s.edits.length, 0);
  s.reboot();
  s.jump(1); await flush();
  assert.equal(s.edits.length, 1);
  assert.match(s.edits[0]!.view.text, /^думаю\.\. · обновлено/u);
  s.state.sdk.status = async () => ({ data: {} });
  await flush(); s.jump(); await flush();
  assert.equal(s.vk.length, before + 1);
  assert.equal(s.edits.length, 2);
  assert.equal(s.edits[1]!.cmid, s.edits[0]!.cmid);
  assert.equal(s.edits[1]!.view.text, "Готово.");
  assert.equal(s.state.store.pendingDeliveries().length, 0);
});

test("OpenCode thinking checks the audience again and cancels unseen frames on idle", async t => {
  const s = await scenario(t, false, true);
  const before = s.vk.length;
  const busy = async () => ({ data: { [sessionID]: { type: "busy" } } });
  s.state.sdk.status = busy; await s.state.router.sync();
  assert.equal(s.state.store.pendingDeliveries().at(-1)?.kind, "activity");
  s.state.sdk.status = async () => ({ data: {} });
  await s.state.router.sync(); await s.state.worker.flush();
  assert.equal(s.vk.length, before);
  s.state.sdk.status = busy; await s.state.router.sync(); await s.state.worker.flush();
  s.jump(20_000); await s.state.router.sync();
  s.flags.allowed = false; await s.state.worker.flush();
  assert.equal(s.edits.length, 0);
  s.flags.allowed = true; s.jump(20_000); await s.state.router.sync(); await s.state.worker.flush();
  assert.equal(s.edits.length, 1);
  assert.equal(s.vk.length, before + 1);
});

test("OpenCode thinking reconciles a lost VK receipt without resending or mistaking idle for a result", async t => {
  const s = await scenario(t, false, true);
  s.flags.record = false;
  await s.send(8, "record once");
  await s.state.worker.flush(); // Acknowledge the independent operation notice.
  s.messages.push(admitted(s.inputs[0]!));
  s.state.sdk.status = async () => ({ data: { [sessionID]: { type: "busy" } } });
  await s.state.router.sync();
  s.flags.loseVK = true;
  await s.state.worker.flush();
  s.flags.loseVK = false;
  s.reboot();
  s.state.sdk.status = async () => ({ data: {} });
  await s.state.router.sync(); await s.state.worker.flush();
  assert.equal(s.vk.filter(x => x.view.activityStatus === "running").length, 1);
  assert.equal(s.flags.reads, 1);
  assert.match(s.edits.at(-1)!.view.text, /подтверждения результата/u);
  assert.equal(s.inputs.length, 1);

  // The same request can appear idle between attempts, including after
  // a restart. The final must close the original notice, not leave copies.
  const original = s.edits.at(-1)!.cmid;
  s.reboot();
  const flush = async () => { await s.state.router.sync(); await s.state.worker.flush(); };
  s.jump(20_000);
  s.state.sdk.status = async () => ({ data: { [sessionID]: { type: "busy" } } });
  await flush();
  s.state.sdk.status = async () => ({ data: {} });
  await flush();
  assert.match(s.edits.at(-1)!.view.text, /подтверждения результата/u);
  const result = answer("msg_recovered", "confirmed after retry");
  s.messages.push({ ...result, info: { ...result.info, parentID: s.inputs[0]!.messageID } });
  await flush();
  await flush();
  assert.equal(s.vk.filter(x => x.view.activityStatus).length, 1);
  assert.equal(s.edits.at(-1)!.view.text, "Готово.");
  assert.equal(s.edits.at(-1)!.cmid, original);
  assert.equal(s.vk.filter(x => x.view.text === "confirmed after retry").length, 1);
  assert.equal(s.inputs.length, 1);
});

test("busy OpenCode is not a missing result; an explicit interruption also settles the observation", async t => {
  const s = await scenario(t, false, true);
  s.flags.record = false;
  await s.send(8, "record once");
  const body = s.inputs[0]!;
  const uncertain = traceOpenCode(s.file, peer, 8)!;
  assert.equal(uncertain.state, "still_unknown");
  assert.deepEqual(uncertain.fragments, []);
  s.messages.push(admitted(body));
  s.state.sdk.status = async () => ({ data: { [sessionID]: { type: "busy" } } });
  const flush = async () => { await s.state.router.sync(); await s.state.worker.flush(); };
  await flush();
  s.jump(65_000);
  await flush();
  assert.equal(s.state.router.health().state, "ok");
  assert.match(s.state.router.health().detail, /работает.*из VK записано/iu);
  s.state.sdk.status = async () => ({ data: {} });
  await flush();
  assert.equal(s.state.router.health().state, "ok");
  s.jump(31_000);
  await flush();
  assert.equal(s.state.router.health().state, "degraded");
  const result = answer("msg_stopped", "never publish this");
  s.messages.push({ ...result, info: { ...result.info, parentID: body.messageID, error: { name: "MessageAbortedError" } } });
  await flush();
  assert.equal(s.state.router.health().state, "ok");
  assert.equal(s.inputs.length, 1);
  assert.match(s.vk.at(-1)!.view.text, /прерван/);
  assert.deepEqual(traceOpenCode(s.file, peer, 8)?.fragments.map(m => m.kind), ["aborted"]);
  s.reboot();
  s.messages.push(publicStep("msg_late", body.messageID, "late public step"));
  await flush();
  assert.equal(s.state.router.health().state, "ok");
  assert.equal(s.inputs.length, 1);
  assert.ok(!s.vk.some(m => m.view.text.includes("late public step")));
  assert.deepEqual(traceOpenCode(s.file, peer, 8)?.fragments.map(m => m.kind), ["aborted"]);
});

test("Desktop VK gateway + bridge runtime: callback, segmented delivery, lost VK ACK and cold restart", { timeout: 12_000 }, async t => {
  const file = join(mkdtempSync(join(tmpdir(), "opencode-runtime-")), "bridge.db");
  const source = randomUUID();
  const config = loadDesktopBridgeConfig({ VK_GROUP_TOKEN: "test-only", VK_GROUP_ID: "101", VK_OWNER_ID: "42" });
  const messages: unknown[] = [initial(), answer("msg_earlier", "not public")];
  const sent: { peer_id: number; from_id: number; conversation_message_id: number;
    text: string; random_id: number; keyboard?: string }[] = [];
  const calls: string[] = [];
  const submitted: string[] = [];
  const submittedIds: string[] = [];
  const reply = "я".repeat(3700);
  let denied = true;
  const sdk: SessionClient = {
    get: async () => ({ data: { ...target, id: sessionID } }),
    status: async () => ({ data: {} }), messages: async () => ({ data: messages }),
    promptAsync: async ({ body }) => {
      submitted.push(body.parts[0].text);
      submittedIds.push(body.messageID);
      const result = answer("msg_full", reply);
      messages.push(admitted(body), { ...result, info: { ...result.info, parentID: body.messageID } });
      return { response: { status: 204 } };
    },
  };
  let active = 0;
  const boot = async () => {
    const vk = new VK({ token: "test-only" });
    t.mock.method(vk.updates, "startPolling", async () => { assert.equal(++active, 1); });
    t.mock.method(vk.updates, "stop", async () => { --active; });
    t.mock.method(vk.api, "callWithRequest", async (request: { method: string; params: Record<string, unknown> }) => {
      const { method, params } = request;
      calls.push(method);
      if (method === "messages.sendMessageEventAnswer") return 1 as never;
      if (method === "messages.getConversationMembers")
        return { count: 2, items: [{ member_id: 42 }, { member_id: -101 }] } as never;
      if (method === "messages.getConversationsById") {
        assert.equal(params.group_id, 101);
        assert.deepEqual(params.peer_ids, [peer]);
        return { count: 1, items: [{ peer: { id: peer, type: "chat" }, chat_settings: { state: "in" },
          last_message_id: 515, last_conversation_message_id: 7 }] } as never;
      }
      if (method === "messages.getHistory") {
        assert.equal(params.count, 100);
        assert.ok(sent.some(m => m.text.startsWith("я")), "no history request before a delivery needs verification");
        if (denied) throw new APIError({ error_code: 15, error_msg: "private gateway details", request_params: [] });
        return { items: sent.filter(m => m.peer_id === params.peer_id) } as never;
      }
      assert.equal(method, "messages.send");
      const destination = (params.peer_ids as number[])[0]!;
      assert.ok(destination === peer || destination === 42);
      if (destination === peer) assert.equal(calls.at(-2), "messages.getConversationMembers");
      const message = { peer_id: destination, from_id: -101, random_id: Number(params.random_id),
        conversation_message_id: sent.length + 12, text: String(params.message),
        ...(params.keyboard ? { keyboard: String(params.keyboard) } : {}) };
      sent.push(message);
      if (message.text.startsWith("я") && message.text.length > 3000) throw Error("ACK lost after VK recorded the fragment");
      return [message] as never;
    });
    const gateway = new DesktopVkGateway(config, vk, 0, undefined, async () => "QA");
    const store = new BridgeStore(file, { applications: [openCodeStorage(true)] });
    const session = new OpenCodeSession(sdk, target, undefined, true);
    const link = { epoch: randomUUID(), attach: session.attach.bind(session), read: session.read.bind(session),
      submit: (body: TextInput) => session.submit(body, () => true), close() {} };
    const fail = (): never => { throw Error("OpenCode traffic reached a Codex operation"); };
    const runtime = new BridgeRuntime(access, { capabilities: {} } as CodexTasks, gateway, store, {
      states: { subscribe: fail, close() {} }, history: { enable: fail, disable: fail, poll: fail }, observe: fail,
      applications: [openCodeApplication({ pilots: [{ source, target, peerId: peer, ownerText: { ...access, peerId: peer, source },
        connection: () => link, authorized: () => true }] })],
    }, Date.now, undefined, undefined, 60_000, async () => ({
      state: "ok", checkedAt: Date.now(), pid: 42, uptimeSeconds: 60, checks: [],
    }));
    let closed = false;
    const shutdown = async () => {
      if (closed) return;
      closed = true;
      await gateway.stop();
      await runtime.stop();
      store.close();
    };
    t.after(shutdown);
    runtime.start();
    await gateway.start((input, ingress) => runtime.handle(input, ingress), store);
    const send = (id: number, text: string, where = peer) => vk.updates.handleWebhookUpdate({
      type: "message_new", group_id: 101, event_id: "e" + id, v: "5.199", object: { client_info: {}, message: {
        id: 0, date: Math.floor(Date.now() / 1000), conversation_message_id: id, peer_id: where, from_id: 42, text, out: 0, attachments: [],
      } },
    });
    return { shutdown, store, vk, send };
  };
  const first = await boot();
  await first.send(1, "/opencode", 42);
  assert.equal(sent[0]?.peer_id, 42);
  const button = JSON.parse(sent[0]!.keyboard!).buttons[0][0].action;
  await first.vk.updates.handleWebhookUpdate({ type: "message_event", group_id: 101, event_id: "cb", v: "5.199",
    object: { user_id: 42, peer_id: 42, event_id: "event-1", payload: JSON.parse(button.payload), conversation_message_id: 8 } });
  assert.equal(openCodeJournal(first.store)!.bindings().length, 1);
  assert.equal(calls.filter(c => c === "messages.getConversationsById").length, 2);
  assert.ok(!calls.includes("messages.getHistory"));
  await first.send(11, "hello");
  assert.deepEqual(submitted, ["hello"]);
  const ingress = first.store.inputReceipt(JSON.stringify([peer, "message:11"]))!;
  assert.equal(first.store.pendingDeliveries().filter(d => d.firstView).length, 1);
  const before = traceOpenCode(file, peer, 11);
  assert.equal(before?.state, "recorded");
  assert.deepEqual(before.fragments.map(m => m.state), ["unknown", "queued"]);
  assert.equal(traceOpenCode(file, peer + 1, 11), null);
  assert.equal(traceOpenCode(file, peer, 12), null);
  assert.equal(sent.filter(m => m.text.startsWith("я")).length, 1);
  await first.shutdown();
  const refused = await boot();
  await refused.send(11, "hello");
  await refused.send(2, "/opencode", 42);
  const notice = sent.at(-1)!;
  assert.equal(notice.peer_id, 42);
  assert.match(notice.text, /VK.+код 15/u);
  assert.doesNotMatch(notice.text, /private gateway details|яя/);
  const recheck = notice.text.match(/\/opencode verify [0-9a-f]{16}/u)?.[0];
  assert.ok(recheck);
  assert.equal(calls.filter(c => c === "messages.getHistory").length, 1);
  await refused.shutdown();
  const second = await boot();
  await second.send(11, "hello");
  await second.send(3, "/opencode", 42);
  assert.equal(calls.filter(c => c === "messages.getHistory").length, 1);
  assert.equal(sent.filter(m => m.text.startsWith("я")).length, 1);
  assert.deepEqual(traceOpenCode(file, peer, 11)!.fragments.map(f => f.state), ["unknown", "queued"]);
  denied = false;
  await second.send(4, recheck, 42);
  for (let i = 0; i < 100 && second.store.pendingDeliveries().length; ++i)
    await new Promise(resolve => setTimeout(resolve, 25));
  assert.deepEqual(submitted, ["hello"]);
  assert.equal(second.store.pendingDeliveries().length, 0);
  assert.equal(calls.filter(c => c === "messages.getHistory").length, 2);
  const fragments = sent.filter(m => m.text.startsWith("я"));
  assert.equal(fragments.length, 2);
  assert.equal(fragments.map(m => m.text).join(""), reply);
  const after = traceOpenCode(file, peer, 11)!;
  assert.equal(after.operation, before.operation);
  assert.equal(after.input, before.input);
  // Random OpenCode IDs can contain short words such as the session title
  // "QA". Check each ID at its source and reject every extra field instead.
  assert.deepEqual(submittedIds, [after.input]);
  assert.deepEqual(after, {
    peer, cmid: 11, operation: ingress.operationId, binding: ingress.bindingId,
    generation: ingress.revision, input: submittedIds[0], state: "recorded",
    fragments: fragments.map((m, part) => ({ state: "delivered", message: "msg_full", kind: "final",
      part, randomId: m.random_id, cmid: m.conversation_message_id })),
  });
  assert.ok(fragments.every(m => m.peer_id === peer && m.conversation_message_id > 11));
  assert.equal(new Set(sent.map(m => m.random_id)).size, sent.length);
  assert.ok(calls.includes("messages.sendMessageEventAnswer"));
  assert.equal(second.store.bindings().length, 0);
  await second.shutdown();
  assert.equal(active, 0);
});

test("a matching VK receipt at the admission floor cannot settle a new answer on send or readback", async t => {
  const s = await scenario(t, false, true);
  await s.send(8, "new request");
  s.flags.staleReceipt = 7;
  await s.state.worker.flush();
  const trace = () => traceOpenCode(s.file, peer, 8)!.fragments[0]!.state;
  assert.equal(trace(), "unknown");
  s.reboot();
  s.flags.staleReceipt = 8; // Newer than admission, but not than this exact prompt.
  await s.state.worker.flush();
  assert.equal(trace(), "unknown");
  assert.equal(s.state.store.pendingDeliveries().length, 1);
  s.flags.staleReceipt = 0;
  s.jump();
  await s.state.worker.flush();
  assert.equal(trace(), "delivered");
  assert.equal(s.vk.filter(m => m.view.text === "Ответ 1").length, 1);
});

test("a stream of OpenCode deltas cannot turn into VK membership polling per token", async t => {
  const s = await scenario(t);
  const { router, worker } = s.state;
  const flush = () => new Promise<void>(resolve => setImmediate(resolve));
  const initialChecks = s.flags.memberChecks;
  for (let i = 0; i <= 100; ++i) {
    if (i === 100) s.messages.push(answer("msg_tail", "last notification"));
    router.invalidate();
    if (i % 10 === 0) router.tick();
    await flush();
    s.jump(100);
  }
  assert.equal(s.flags.memberChecks - initialChecks, 11);
  s.flags.allowed = false;
  await worker.flush();
  assert.equal(s.vk.filter(m => m.view.text === "last notification").length, 0);
  assert.equal(s.flags.memberChecks - initialChecks, 12);
  s.flags.allowed = true;
  s.jump(11_000);
  s.messages.push(answer("msg_missed", "missed notification"));
  router.tick();
  await flush();
  await worker.flush();
  assert.deepEqual(s.vk.filter(m => m.view.text.includes("notification")).map(m => m.view.text),
    ["last notification", "missed notification"]);
  assert.equal(s.inputs.length, 0);
});

function compactRecords() {
  const id = "msg_marker";
  const marker = { info: { ...initial().info, id },
    parts: [{ type: "compaction", auto: false, messageID: id, sessionID, id: "prt_marker" }] };
  const summary = answer("msg_summary", "private summary");
  return [marker, { ...summary, info: { ...summary.info, ...selection.model, agent: "compaction", summary: true, parentID: id } }];
}

test("the VK deadline survives a restart and an old compact cannot summarize the newer session", async t => {
  const s = await scenario(t, false, true, true);
  const { store } = s.state;
  const sentAt = Date.now() - 80_000;
  const event = { peerId: peer, senderId: 42, eventId: "message:8", text: "/compact", vkSentAtMs: sentAt };
  store.receiveInput(event);
  s.reboot();
  s.jump(60_000);
  let calls = 0;
  s.state.sdk.summarize = async () => { calls++; return { data: true }; };
  s.state.manager.recoverInputs();
  await s.state.manager.idle();
  assert.equal(calls, 0);
  await s.state.worker.flush();
  assert.match(s.vk.at(-1)!.view.text, /Срок команды \/compact истёк/);
  assert.equal(s.state.store.inputState(JSON.stringify([peer, "message:8"])), "done");
  await s.send(9, "/compact");
  assert.equal(calls, 1);
});

test("renewal preserves verified compaction, refuses the previous menu and delivers only new replies", async t => {
  const s = await scenario(t, false, true, true);
  let calls = 0;
  s.state.sdk.summarize = async () => { calls++; s.messages.push(...compactRecords()); return { data: true }; };
  await s.send(8, "/compact");
  await s.send(9, "continue after compact");
  await s.state.router.sync();
  await s.send(10, "/menu");
  await s.state.worker.flush();
  const old = s.vk.at(-1)!.view.buttons?.find(button => button.action.startsWith("oc:compact:"));
  assert.ok(old);
  assert.equal(calls, 1);
  const before = openCodeJournal(s.state.store)!.bindings()[0]!;
  const checkpoint = openCodeJournal(s.state.store)!.boundary(before.id);
  const fence = s.vk.length;
  s.renew(1200);
  await s.send(11, "/opencode", { peerId: 42 });
  await s.state.worker.flush();
  const resume = s.vk.at(-1)!.view.buttons![0]!;
  await s.send(12, "", { peerId: 42, action: resume.action, eventId: "callback:renew" });
  await s.state.worker.flush();
  assert.deepEqual(openCodeJournal(s.state.store)!.gatewayBindings(), [before]);
  assert.deepEqual(openCodeJournal(s.state.store)!.boundary(before.id), checkpoint);
  await s.send(13, "", { eventId: "callback:old-menu", action: old.action });
  await s.send(1201, "fresh");
  await s.state.router.sync();
  await s.state.worker.flush();
  assert.equal(calls, 1);
  assert.deepEqual(s.inputs.map(input => input.parts[0].text), ["continue after compact", "fresh"]);
  const published = s.vk.slice(fence).map(m => m.view.text);
  assert.equal(published.filter(text => text === "Ответ 2").length, 1);
  assert.doesNotMatch(published.join("\n"), /private summary|Ответ 1|подтверждено завершение сжатия/iu);
});

test("compact survives a lost reply and a restart, refuses concurrent inputs and confirms one pair before continuation", async t => {
  const s = await scenario(t, false, true, true);
  let calls = 0;
  s.state.sdk.summarize = async () => { calls++; throw Error("ambiguous"); };
  await s.send(9, "/compact");
  assert.equal(calls, 1);
  const key = JSON.stringify([peer, "message:9"]);
  assert.equal(s.state.store.inputState(key), "uncertain");
  const disabled = new BridgeStore(s.file, { applications: [openCodeStorage(false)] });
  try { assert.equal(openCodeJournal(disabled)!.inactiveWork()?.compactions, 1); }
  finally { disabled.close(); }
  s.reboot();
  await s.send(9, "/compact");
  await s.send(10, "must not run");
  await s.send(11, "/compact");
  await s.state.worker.flush();
  assert.equal(s.inputs.length, 0);
  assert.equal(calls, 1);
  assert.match(s.state.router.health().detail, /сжатия/);
  const [marker, summary] = compactRecords();
  s.messages.push(marker);
  await s.state.router.sync();
  assert.equal(s.state.store.inputState(key), "uncertain");
  s.messages.push(summary);
  await s.state.router.sync();
  assert.equal(s.state.store.inputState(key), "done");
  const settled = new BridgeStore(s.file, { applications: [openCodeStorage(false)] });
  try { assert.equal(openCodeJournal(settled)!.inactiveWork()?.compactions ?? 0, 0); }
  finally { settled.close(); }
  s.reboot();
  await s.state.router.sync();
  await s.send(12, "resume");
  await s.state.worker.flush();
  assert.equal(calls, 1);
  assert.deepEqual(s.inputs.map(i => i.parts[0].text), ["resume"]);
  assert.equal(s.vk.filter(m => /подтверждено завершение сжатия/i.test(m.view.text)).length, 1);
  assert.doesNotMatch(JSON.stringify(s.vk), /private summary|do not deliver/);
  assert.equal(s.vk.filter(m => m.view.text === "Ответ 1").length, 1);
});

test("task help withholds compaction while busy and restores it when idle", async t => {
  const s = await scenario(t, false, true, true);
  let calls = 0;
  s.state.sdk.summarize = async () => { calls++; return { data: true }; };
  const help = async (id: number) => {
    await s.send(id, "/help");
    await s.state.worker.flush();
    const view = s.vk.at(-1)!.view;
    assert.match(view.text, /^\/menu\b/mu);
    assert.deepEqual(view.buttons?.map(b => b.label), ["Меню задачи"]);
    return view.text;
  };
  assert.match(await help(9), /^\/compact\b/mu);
  s.state.sdk.status = async () => ({ data: { [sessionID]: { type: "busy" } } });
  assert.doesNotMatch(await help(10), /^\/compact\b/mu);
  s.state.sdk.status = async () => ({ data: {} });
  assert.match(await help(11), /^\/compact\b/mu);
  assert.equal(calls, 0);
  assert.equal(s.inputs.length, 0);
});

test("compact button and command enforce the same owner, feature gate, history, idle and time constraints", async t => {
  for (const enabled of [false, true]) {
    const s = await scenario(t, false, true, enabled);
    let calls = 0;
    s.state.sdk.summarize = async () => { calls++; return { data: true }; };
    const menu = async (id: number, page = "/menu") => {
      await s.send(id, page);
      await s.state.worker.flush();
      return s.vk.at(-1)?.view.buttons?.find(b => /Сжать/.test(b.label))?.action;
    };
    assert.equal(!!(await menu(9, "/status")), enabled);
    const action = await menu(10);
    assert.equal(!!action, enabled);
    await s.send(11, "/compact unexpected");
    await s.send(12, "/compact", { senderId: 77 });
    await s.send(13, "/compact", { hasAttachments: true });
    if (!action) {
      await s.send(14, "/compact");
      assert.equal(calls, 0);
      continue;
    }
    await s.send(13, "", { action, eventId: "callback:other", senderId: 77 });
    await s.send(14, "next");
    await s.send(15, "", { action, eventId: "callback:stale" });
    s.state.sdk.status = async () => ({ data: { [sessionID]: { type: "busy" } } });
    await s.send(16, "/compact");
    assert.equal(await menu(17), undefined);
    s.state.sdk.status = async () => ({ data: {} });
    const expired = (await menu(18))!;
    s.jump(130_000);
    await s.send(19, "", { action: expired, eventId: "callback:expired" });
    assert.equal(calls, 0);
    // Restore real admission time before accepting a distinct, fresh command.
    s.jump(-130_000);
    const current = (await menu(20))!;
    assert.ok(current);
    await s.send(21, "", { action: current, eventId: "callback:ok" });
    await s.send(22, "/button " + current);
    assert.equal(calls, 1);
    assert.equal(s.inputs.length, 1);
  }
});

test("an intervening Desktop turn cannot settle a compact attempt, even with a later valid private summary", async t => {
  const s = await scenario(t, false, true, true);
  s.state.sdk.summarize = async () => ({ data: true });
  await s.send(9, "/compact");
  s.messages.push(admitted(prepareText("manual", selection)), ...compactRecords());
  await s.state.router.sync();
  await s.state.worker.flush();
  assert.equal(s.state.store.inputState(JSON.stringify([peer, "message:9"])), "uncertain");
  assert.equal(s.state.router.health().state, "degraded");
  assert.doesNotMatch(JSON.stringify(s.vk), /подтверждено завершение|private summary/);
});


test("only a fresh private confirmation after a new idle read can release compact without replaying its anchor", async t => {
  const s = await scenario(t, false, true, true);
  let calls = 0;
  s.state.sdk.summarize = async () => { calls++; return { data: true }; };
  await s.send(9, "/compact");
  const control = async (id: number, action?: string) => {
    await s.send(id, action ? "" : "/opencode", { peerId: 42, ...(action ? { action } : {}) });
    await s.state.worker.flush();
    return s.vk.at(-1)!.view;
  };
  assert.equal((await control(10)).buttons, undefined);
  s.jump(160_000);
  const check = (await control(11)).buttons![0]!.action;
  const confirm = (await control(12, check)).buttons![0]!.action;
  s.state.sdk.status = async () => ({ data: { [sessionID]: { type: "busy" } } });
  assert.match((await control(13, confirm)).text, /занята/);
  s.state.sdk.status = async () => ({ data: {} });
  assert.match((await control(14, confirm)).text, /закрыто/);
  assert.match((await control(15, confirm)).text, /недоступно/);
  s.jump(-160_000);
  s.reboot();
  await s.send(16, "/compact");
  assert.equal(calls, 1);
  await s.send(17, "continue");
  assert.equal(s.inputs.length, 1);
  assert.equal(s.state.store.inputState(JSON.stringify([peer, "message:9"])), "uncertain");
});

test("compact delivery cannot use a VK receipt from before the command", async t => {
  const s = await scenario(t, false, true, true);
  s.state.sdk.summarize = async () => { s.messages.push(...compactRecords()); return { data: true }; };
  s.flags.staleReceipt = 71;
  await s.send(72, "/compact");
  await s.state.worker.flush();
  assert.equal(s.state.store.pendingDeliveries().length, 1);
  assert.equal(s.state.router.health().state, "degraded");
  s.flags.staleReceipt = 73;
  s.jump();
  await s.state.worker.flush();
  assert.equal(s.state.store.pendingDeliveries().length, 0);
  assert.equal(s.vk.filter(m => m.view.text.includes("подтверждено завершение сжатия")).length, 1);
});

test("a reply to a VK command requires proof after that command, also on readback", async t => {
  const s = await scenario(t);
  await s.send(10, "/status");
  s.flags.staleReceipt = 9;
  await s.state.worker.flush();
  assert.equal(s.state.store.pendingDeliveries().length, 1);
  s.reboot();
  s.flags.staleReceipt = 10;
  await s.state.worker.flush();
  assert.equal(s.state.store.pendingDeliveries().length, 1);
  s.flags.staleReceipt = 11;
  s.jump();
  await s.state.worker.flush();
  assert.equal(s.state.store.pendingDeliveries().length, 0);
  assert.equal(s.vk.filter(d => d.peerId === peer && d.view.text.includes("Последнее подтверждение")).length, 1);
  assert.equal(s.inputs.length, 0);
});
