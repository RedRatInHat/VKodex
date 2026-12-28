import { applicationStore } from "../src/bridge/application-store.js";
import { exerciseCatalogSelection } from "./support/application-catalog-contract.js";
import { openCodeJournal, openCodeStorage } from "../src/opencode/journal.js";
import { ApplicationRegistry, applicationChat } from "../src/bridge/applications.js";
import { openCodeApplication } from "../src/opencode/application.js";
import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { BridgeRuntime } from "../src/bridge/runtime.js";
import { BridgeStore } from "../src/bridge/store.js";
import type { BridgeChat, BridgeInput, View } from "../src/bridge/contracts.js";
import { TaskManager } from "../src/bridge/manager.js";
import { AccessGate, DeliveryWorker } from "../src/bridge/delivery.js";
import type { CodexTasks } from "../src/core/codex-tasks.js";
import { catalogConflicts, catalogView } from "../src/opencode/catalog.js";
import { openCodeHealth, OpenCodeRouter, type OpenCodePilot } from "../src/opencode/router.js";
import { OpenCodeSession, type TextInput } from "../src/opencode/session.js";

const access = { ownerId: 42, groupId: 101 };
function endpoint(name: string, peerId: number) {
  const source = randomUUID(), sessionID = "ses_" + name;
  const target = { sessionID, directory: join(process.cwd(), name, "same"), version: "1.18.21", projectID: "global" };
  const selection = { agent: "build", model: { providerID: "qa", modelID: "tiny" } };
  const messages: unknown[] = [{ info: { id: "msg_control", sessionID, role: "user", ...selection }, parts: [] }];
  const inputs: string[] = [];
  const flags = { paused: false, offline: false, revokeOnStatus: false, authorized: true, record: true, parent: true, reads: 0, ownerText: false, compact: false };
  const markers = { configured: true };
  let release!: () => void, observed!: () => void;
  const pause = new Promise<void>(resolve => { release = resolve; });
  const entered = new Promise<void>(resolve => { observed = resolve; });
  function connect(): OpenCodePilot {
    const session = new OpenCodeSession({
      get: async () => ({ data: { id: sessionID, ...target } }), status: async () => ({ data: {} }),
      messages: async () => {
        flags.reads++;
        if (flags.paused) { observed(); await pause; }
        return { data: messages };
      },
      promptAsync: async ({ body }) => {
        inputs.push(body.parts[0].text);
        if (flags.record) {
          const id = "msg_result" + inputs.length;
          messages.push({ info: { sessionID, id: body.messageID, role: "user", ...selection },
            parts: [{ ...body.parts[0], sessionID, messageID: body.messageID }] },
          { info: { sessionID, id, role: "assistant", finish: "stop", ...(flags.parent ? { parentID: body.messageID } : {}),
              time: { completed: 2 } },
            parts: [{ id: "prt_reply" + inputs.length, sessionID, messageID: id, type: "text",
              text: "answer-" + name + inputs.length, time: { end: 1 } }] });
        }
        return { response: { status: 204 } };
      },
    }, target);
    const link = { epoch: randomUUID(), attach: session.attach.bind(session), read: session.read.bind(session),
      submit: (input: TextInput) => session.submit(input, () => true), close() {} };
    return { source, peerId, target, authorized: () => flags.authorized, connection: () => {
      if (flags.revokeOnStatus) flags.authorized = false;
      return flags.offline ? undefined : link;
    },
      ...(flags.ownerText ? { ownerText: { source, peerId, ...access, ...(flags.compact ? { compact: true as const } : {}) } }
        : markers.configured ? { permitsInput: () => true } : {}) };
  }
  const manual = () => messages.push({ info: { id: "msg_manual", sessionID, role: "user", ...selection }, parts: [] });
  return { source, target, peerId, connect, flags, markers, inputs, release, entered, manual };
}

function fixture(t: TestContext) {
  const file = join(mkdtempSync(join(tmpdir(), "oc-catalog-")), "bridge.sqlite");
  const a = endpoint("Alpha", 2000000041), b = endpoint("Bravo", 2000000042);
  const sent: { peerId: number; view: View }[] = [];
  let loseOwnerReceipt = false;
  const chat = {
    pilotMembers: async () => [42, -101], pilotFloor: async () => 5,
    sendChecked: async (peerId: number, view: View, _id: number, check: () => Promise<void>) => {
      await check();
      sent.push({ peerId, view });
      if (peerId === 42 && loseOwnerReceipt) { loseOwnerReceipt = false; throw Error("Receipt lost"); }
      return { peerId, conversationMessageId: sent.length + 1000 };
    },
    findSent: async () => null,
  } as unknown as BridgeChat;
  function boot(entries: ReturnType<typeof endpoint>[]) {
    const store = new BridgeStore(file, { applications: [openCodeStorage(true)] });
    t.after(() => store.close());
    store.recover();
    const pilots = entries.map(e => e.connect());
    const applications = new ApplicationRegistry({ access, store, chat: chat, now: Date.now,
      applications: [openCodeApplication({ pilots: pilots })] });
    const router = applications.connection("opencode");
    assert.ok(router instanceof OpenCodeRouter);
    const gate = new AccessGate(access, store);
    const desktop = new Proxy({} as CodexTasks, { get(_, method) { throw Error("Unexpected Codex call " + String(method)); } });
    const manager = new TaskManager(access, desktop, chat, store, gate, undefined, undefined, undefined,
      undefined, undefined, undefined, undefined, undefined, applications);
    const worker = new DeliveryWorker(chat, store, gate, 0, Date.now, 100, applications);
    return { store, router, manager, worker };
  }
  let state = boot([a, b]);
  let n = 20;
  const send = async (peerId: number, text: string, fields?: Partial<BridgeInput>) => {
    await state.manager.handle({ senderId: 42, peerId, eventId: "message:" + ++n, text, ...fields });
    await state.worker.flush();
  };
  const menu = async (text = "/opencode", action?: string) => {
    const count = sent.length;
    await send(42, text, action ? { action, eventId: "callback:" + ++n } : {});
    assert.ok(sent.length > count);
    assert.equal(sent.at(-1)!.peerId, 42);
    return sent.at(-1)!.view;
  };
  const link = async () => {
    const chooser = await menu();
    assert.equal(chooser.buttons?.length, 2);
    assert.notEqual(chooser.buttons![0]!.label, chooser.buttons![1]!.label);
    assert.ok(chooser.buttons!.every(x => x.label.length <= 40));
    assert.doesNotMatch(chooser.text, /\\|\/Alpha\/|\/Bravo\//);
    assert.equal(a.flags.reads + b.flags.reads, 0);
    for (const button of chooser.buttons!) {
      const card = await menu("", button.action);
      const token = /^oc:pick:([0-9a-f]{16})$/u.exec(button.action)?.[1];
      assert.ok(token);
      assert.equal((await menu("/opencode " + token)).text, card.text);
      assert.match(card.text, /ses_(Alpha|Bravo)/);
      assert.equal(card.buttons?.length, 1);
      await menu("", card.buttons![0]!.action);
    }
    assert.equal(openCodeJournal(state.store)!.bindings().length, 2);
    assert.equal(state.store.bindings().length, 0);
    return chooser;
  };
  return { a, b, sent, file, chat, link, menu, send, loseReceipt() { loseOwnerReceipt = true; }, get state() { return state; },
    reboot(entries = [b, a], edit?: () => void) { state.store.close(); edit?.(); state = boot(entries); } };
}

test("a missing control grant fences only that catalog entry before and after a restart", async t => {
  const f = fixture(t);
  await f.link();
  f.a.markers.configured = false;
  f.reboot();
  await f.send(f.a.peerId, "no grant");
  assert.match(f.sent.at(-1)!.view.text, /контрольные сообщения/u);
  await f.send(f.b.peerId, "valid marker");
  assert.deepEqual(f.a.inputs, []);
  assert.deepEqual(f.b.inputs, ["valid marker"]);
  f.a.markers.configured = true;
  f.reboot();
  await f.send(f.a.peerId, "fresh marker");
  assert.deepEqual(f.a.inputs, ["fresh marker"]);
});

test("catalog cards distinguish matching folders and offline sessions without reading history or offering a dead binding", async t => {
  const f = fixture(t);
  let requests = 0;
  f.chat.pilotMembers = async () => { requests++; return [42, -101]; };
  const before = await f.menu();
  const a = before.buttons![0]!;
  assert.match(a.label, /Alpha/u);
  assert.match(before.buttons![1]!.label, /Bravo/u);
  const connect = (await f.menu("", a.action)).buttons![0]!;
  f.a.flags.offline = true;
  const list = await f.menu();
  assert.match(list.text, /ses_Alpha[^\n]*нет связи/u);
  assert.match(list.text, /ses_Bravo[^\n]*подключить/u);
  const detail = await f.menu("", a.action);
  assert.match(detail.text, /нет связи/iu);
  assert.equal(detail.buttons, undefined);
  const rejected = await f.menu("", connect.action);
  assert.match(rejected.text, /нет связи/iu);
  assert.equal(requests, 0);
  assert.equal(f.a.flags.reads + f.b.flags.reads, 0);
  assert.equal(openCodeJournal(f.state.store)!.bindings().length, 0);
  f.a.flags.offline = false;
  f.reboot([f.b, f.a]);
  assert.equal((await f.menu()).buttons![1]!.label, a.label);
});

test("a pilot revoked during catalog rendering cannot be shown under the remaining grant", async t => {
  const f = fixture(t);
  f.a.flags.revokeOnStatus = true;
  await f.send(42, "/opencode");
  assert.equal(f.a.flags.authorized, false);
  assert.equal(f.sent.length, 1);
  assert.match(f.sent[0]!.view.text, /список подключений изменился/iu);
  assert.equal(f.sent[0]!.view.buttons, undefined);
  assert.doesNotMatch(JSON.stringify(f.sent[0]!.view), /Alpha/u);
  const fresh = await f.menu();
  assert.equal(fresh.buttons?.length, 1);
  assert.match(fresh.text, /ses_Bravo/u);
  assert.doesNotMatch(fresh.text, /ses_Alpha/u);
  assert.equal(f.a.flags.reads + f.b.flags.reads, 0);
});

test("catalog labels remain unique for colliding session suffixes within VK size limits", () => {
  const items = Array.from({ length: 10 }, (_, n) => {
    const pilot = endpoint("Z".repeat(95) + n + "SAMEENDING", 2000000021 + n).connect();
    const target = { ...pilot.target, directory: join(process.cwd(), "private-folder", "🥺".repeat(48) + n) };
    return { pilot: { ...pilot, target }, code: String(n).padStart(16, "0"), status: "идёт сжатие контекста · /status" };
  });
  const view = catalogView(items);
  const labels = view.buttons!.map(b => b.label);
  assert.equal(new Set(labels).size, 10);
  assert.ok(labels.every(label => label.length <= 40 && !/[\\/]|[\uD800-\uDFFF]/u.test(label)));
  assert.doesNotMatch(view.text, /private-folder/u);
  assert.ok(view.text.length < 3700);
  assert.deepEqual(catalogView([...items].reverse()).buttons!.map(b => b.label).reverse(), labels);
});

test("OpenCode lists and cards share a short address and keep full session ID lookup", async t => {
  const f = fixture(t);
  const long = endpoint("MyLongSessionAb12Cd34", 2000000043);
  f.reboot([long, f.b]);
  const list = await f.menu();
  const command = "/opencode session Ab12Cd34";
  assert.ok(list.text.includes(command));
  assert.ok(!list.text.includes(long.target.sessionID));
  const button = list.buttons!.find(b => b.label.includes("Ab12Cd34"));
  assert.ok(button);
  const card = await f.menu("", button.action);
  assert.match(card.text, /^Сессия Ab12Cd34$/mu);
  assert.ok(!card.text.includes(long.target.sessionID));
  assert.equal((await f.menu(command)).text, card.text);
  assert.equal((await f.menu("/opencode session " + long.target.sessionID)).text, card.text);
  const clash = endpoint("OtherSessionab12cd34", 2000000044);
  f.reboot([clash, long]);
  assert.match((await f.menu(command)).text, /Выбор недоступен/u);
  assert.ok((await f.menu("", button.action)).text.includes(long.target.sessionID));
  assert.equal(long.inputs.length + clash.inputs.length, 0);
});

test("shared catalog selection on OpenCode", async t => {
  const f = fixture(t);
  const third = endpoint("Third", 2000000043);
  third.target.directory = f.a.target.directory;
  await exerciseCatalogSelection({
    projects: "/opencode", project: /same \(2\)/u, send: f.menu,
    projectCommand: action => "/opencode project " + action.slice("oc:project:".length),
    sessionCommand: action => "/opencode " + action.slice("oc:pick:".length),
    configure(mode) {
      f.reboot(mode === "initial" ? [f.a, third, f.b] : mode === "missing" ? [f.b, third] : [f.b, third, f.a]);
    },
    async confirm(card) {
      assert.equal(card.buttons?.length, 1);
      await f.menu("", card.buttons![0]!.action);
    },
    linked: () => openCodeJournal(f.state.store)!.bindings().map(b => [b.source, b.target.sessionID, b.peerId].join("/")),
    address: [f.a.source, f.a.target.sessionID, f.a.peerId].join("/"),
  });
  assert.equal(f.a.inputs.length + third.inputs.length + f.b.inputs.length, 0);
});

test("OpenCode manager opens projects and sessions by name with the same grants and cards as buttons", async t => {
  const f = fixture(t);
  const extra = endpoint("Third", 2000000043);
  extra.target.directory = f.a.target.directory;
  f.b.target.directory = join(process.cwd(), "Второй проект");
  f.reboot([f.a, extra, f.b]);
  const root = await f.menu();
  assert.match(root.text, /\/opencode project <название проекта>/u);
  const list = await f.menu("", root.buttons![0]!.action);
  assert.deepEqual(await f.menu("/opencode project same"), list);
  assert.match(list.text, /\/opencode session /u);
  const card = await f.menu("", list.buttons![0]!.action);
  assert.match(card.text, /ses_Alpha/u);
  assert.equal((await f.menu("/opencode session Alpha")).text, card.text);
  const single = await f.menu("", root.buttons![1]!.action);
  assert.equal((await f.menu("/opencode project второй проект")).text, single.text);
  f.reboot([f.b, extra, f.a]);
  assert.equal((await f.menu("/opencode session ses_Alpha")).text, card.text);
  f.a.flags.authorized = false;
  const denied = await f.menu("/opencode session Alpha");
  assert.match(denied.text, /недоступен/u);
  assert.doesNotMatch(JSON.stringify(denied), /Alpha|Bravo|Third/u);
  assert.equal(denied.buttons, undefined);
  assert.equal(f.a.flags.reads + f.b.flags.reads + extra.flags.reads, 0);
  assert.equal(f.a.inputs.length + f.b.inputs.length + extra.inputs.length, 0);
  assert.equal(openCodeJournal(f.state.store)!.bindings().length, 0);
});

test("OpenCode project picker separates same-named folders, keeps shortcuts and never reads session history", async t => {
  const f = fixture(t);
  const extra = endpoint("Third", 2000000043);
  extra.target.directory = f.a.target.directory;
  f.reboot([f.a, extra, f.b]);
  const list = await f.menu();
  assert.equal(list.buttons?.length, 2);
  const [project, single] = list.buttons!;
  assert.equal(project!.label, "same (2)");
  assert.equal(single!.label, "same · Bravo");
  const ambiguous = await f.menu("/opencode project same");
  assert.equal(ambiguous.buttons, undefined);
  assert.match(ambiguous.text, /\/opencode.*кнопк/u);
  assert.doesNotMatch(ambiguous.text, /Alpha|Bravo|Third/u);
  const id = /^oc:project:([0-9a-f]{16})$/u.exec(project!.action)?.[1];
  assert.ok(id);
  assert.match(single!.action, /^oc:pick:/u);
  assert.match((await f.menu("", single!.action)).text, /ses_Bravo/u);
  const page = await f.menu("", project!.action);
  assert.match(page.text, /ses_Alpha/u);
  assert.match(page.text, /ses_Third/u);
  assert.doesNotMatch(page.text, /ses_Bravo|[\\/]Alpha[\\/]/u);
  assert.deepEqual(await f.menu("/opencode project " + id), page);
  assert.deepEqual(await f.menu("/button " + project!.action), page);
  assert.equal(page.buttons!.length, 3);
  assert.deepEqual(await f.menu("", page.buttons!.at(-1)!.action), list);
  const select = page.buttons![0]!.action;
  const card = await f.menu("", select);
  assert.match(card.text, /ses_Alpha/u);
  assert.equal((await f.menu("/opencode " + select.slice(8))).text, card.text);
  f.reboot([f.b, extra, f.a]);
  assert.equal((await f.menu()).buttons![1]!.action, project!.action);
  assert.match((await f.menu("", project!.action)).text, /ses_Third/u);
  assert.equal(f.a.flags.reads + f.b.flags.reads + extra.flags.reads, 0);
  assert.equal(openCodeJournal(f.state.store)!.bindings().length, 0);
});

test("OpenCode project picker rejects stale or revoked membership even when the last route becomes a singleton", async t => {
  const f = fixture(t);
  const extra = endpoint("Third", 2000000043);
  extra.target.directory = f.a.target.directory;
  f.reboot([f.a, extra, f.b]);
  const action = (await f.menu()).buttons![0]!.action;
  const owner = { senderId: 42, peerId: 42, text: "", eventId: "message:100" };
  assert.equal(f.state.router.availableAction(owner, action), true);
  assert.equal(f.state.router.availableAction({ ...owner, senderId: 43 }, action), false);
  assert.equal(f.state.router.availableAction({ ...owner, peerId: f.a.peerId }, action), false);
  extra.flags.revokeOnStatus = true;
  const revoked = await f.menu("", action);
  assert.match(revoked.text, /список подключений изменился/iu);
  assert.doesNotMatch(JSON.stringify(revoked), /ses_|oc:pick:/u);
  assert.equal(f.state.router.availableAction(owner, action), false);
  const stale = await f.menu("/button " + action);
  assert.match(stale.text, /недоступен/iu);
  assert.equal(stale.buttons, undefined);
  f.reboot([f.b]);
  assert.match((await f.menu("", action)).text, /недоступен/iu);
  assert.doesNotMatch((await f.menu("/opencode project " + action.slice(11))).text, /ses_Bravo/u);
  assert.equal(openCodeJournal(f.state.store)!.bindings().length, 0);
});

test("OpenCode can navigate an eleventh admission through the core without opening any client", async t => {
  const f = fixture(t);
  const entries = Array.from({ length: 11 }, (_, n) => endpoint("Large" + n, 2000000100 + n));
  const { pilotDirectories } = await import("../src/opencode/pipe.js");
  const dirs = entries.map((_, i) => join(process.cwd(), "folder" + i));
  assert.deepEqual(pilotDirectories(undefined, JSON.stringify(dirs)), dirs);
  f.reboot(entries);
  const first = await f.menu();
  const next = first.buttons!.find(b => b.label === "Далее →")!;
  const owner = { senderId: 42, peerId: 42, text: "", eventId: "message:99" };
  assert.equal(f.state.router.availableAction(owner, next.action), true);
  const second = await f.menu("", next.action);
  assert.deepEqual(await f.menu("/button " + next.action), second);
  assert.deepEqual(await f.menu("/opencode page 2"), second);
  assert.match(second.text, /ses_Large10/u);
  assert.ok(entries.every(e => !e.flags.reads && !e.inputs.length));
  f.reboot(entries.slice(0, 1));
  assert.equal(f.state.router.availableAction(owner, next.action), false);
  assert.match((await f.menu("", next.action)).text, /недоступен/iu);
  assert.doesNotMatch((await f.menu("/opencode page 2")).text, /ses_Large0/u);
  assert.equal(openCodeJournal(f.state.store)!.bindings().length, 0);
});

test("OpenCode project picker distinguishes project IDs and fits nine sessions plus back on one keyboard", async t => {
  const f = fixture(t);
  const entries = Array.from({ length: 10 }, (_, n) => endpoint("Z".repeat(90) + n + "SAMEENDING", 2000000080 + n));
  for (const entry of entries) entry.target.directory = join(process.cwd(), "private-folder", "🥺".repeat(45));
  entries[9]!.target.projectID = "another";
  f.reboot(entries);
  const list = await f.menu();
  assert.equal(list.buttons?.length, 2);
  const page = await f.menu("", list.buttons![0]!.action);
  assert.equal(page.buttons?.length, 10);
  assert.equal(page.buttons!.at(-1)!.action, "oc:menu");
  for (const view of [list, page]) {
    assert.ok(view.text.length < 3700);
    assert.doesNotMatch(view.text, /private-folder/u);
    assert.equal(new Set(view.buttons!.map(b => b.label)).size, view.buttons!.length);
    assert.ok(view.buttons!.every(b => b.label.length <= 40 && !/[\uD800-\uDFFF]/u.test(b.label)));
  }
});

test("OpenCode project picker disambiguates equal visible names without showing the parent path or sensitive labels", () => {
  const rows = Array.from({ length: 5 }, (_, i) => {
    const pilot = endpoint("Test" + i, 2000000061 + i).connect();
    const directory = join(process.cwd(), "hidden-" + Math.floor(i / 2), i === 4 ? "password=fixture" : "App");
    return { pilot: { ...pilot, target: { ...pilot.target, directory } }, code: String(i).padStart(16, "0"), status: "готово" };
  });
  const menu = catalogView(rows);
  assert.equal(menu.buttons?.length, 3);
  assert.doesNotMatch(JSON.stringify(menu), /hidden-|password|fixture/u);
  assert.equal(new Set(menu.buttons!.map(b => b.label)).size, 3);
  assert.deepEqual([...catalogView([...rows].reverse()).buttons!].reverse(), menu.buttons);
  const page = catalogView(rows, menu.buttons![0]!.action.slice(11));
  assert.match(page.text, /ses_Test0/u);
  assert.doesNotMatch(page.text, /ses_Test[234]/u);
  assert.equal(catalogView(rows.slice(0, 2)).buttons!.every(b => b.action.startsWith("oc:pick:")), true);
});

test("catalog status distinguishes Codex occupancy and pending OpenCode work from a healthy idle peer", async t => {
  const f = fixture(t);
  await f.link();
  assert.match((await f.menu()).text, /ses_Bravo[^\n]*свободен[^\n]*\/status/u);
  f.a.flags.record = false;
  await f.send(f.a.peerId, "uncertain");
  const reads = f.a.flags.reads + f.b.flags.reads;
  const list = await f.menu();
  assert.match(list.text, /ses_Alpha[^\n]*сверк/u);
  assert.equal(f.a.flags.reads + f.b.flags.reads, reads);
  const g = fixture(t);
  const store = g.state.store;
  const row = store.ensureBinding({ hostId: "local", threadId: "one", sourceId: "desktop",
    title: "private task", workspace: process.cwd(), updatedAt: 1 });
  store.setChat(row.id, g.a.peerId, 41);
  const taken = await g.menu();
  assert.match(taken.text, /ses_Alpha[^\n]*Codex/u);
  assert.doesNotMatch(taken.text, /private task/u);
  assert.equal(g.a.flags.reads + g.b.flags.reads, 0);
});

test("a peer reserved by Codex never offers a new OpenCode binding, including a stale button", async t => {
  const f = fixture(t);
  f.reboot([f.a]);
  const { store, router } = f.state;
  const button = (await f.menu()).buttons![0]!;
  const codex = store.ensureBinding({ hostId: "local", threadId: "one", sourceId: "desktop",
    title: "private task", workspace: process.cwd(), updatedAt: 1 });
  store.setChat(codex.id, f.a.peerId, 41);
  const original = store.getBinding(codex.id);
  let remoteReads = 0;
  f.chat.pilotMembers = async () => { remoteReads++; return [42, -101]; };
  for (const card of [await f.menu(), await f.menu("", button.action)]) {
    assert.match(card.text, /уже привязана.*Codex/iu);
    assert.equal(card.buttons?.length ?? 0, 0);
    assert.doesNotMatch(card.text, /private task/u);
  }
  assert.match(router.health().detail, /уже привязана.*Codex/iu);
  assert.equal(remoteReads, 0);
  assert.equal(f.a.flags.reads, 0);
  assert.equal(openCodeJournal(store)!.bindings().length, 0);
  assert.deepEqual(store.getBinding(codex.id), original);
  assert.ok(f.sent.every(m => m.peerId === 42));
});

test("a missing or changed VK message boundary cancels pairing without publishing", async t => {
  for (const changed of [false, true]) {
    const f = fixture(t);
    f.reboot([f.a]);
    let reads = 0;
    f.chat.pilotFloor = async () => {
      if (!changed) throw Error("private VK error detail");
      return ++reads;
    };
    const activate = (await f.menu()).buttons![0]!;
    const answer = await f.menu("", activate.action);
    assert.match(answer.text, /бесед.*не подключена/iu);
    assert.doesNotMatch(answer.text, /private VK/u);
    assert.equal(openCodeJournal(f.state.store)!.bindings().length, 0);
    assert.equal(f.a.inputs.length, 0);
    assert.equal(f.a.flags.reads > 0, changed);
    assert.ok(f.sent.every(m => m.peerId === 42));
  }
});

test("hidden VK counters require one owner-approved marker and a positive receipt before admitting new inputs", async t => {
  const f = fixture(t);
  f.reboot([f.a]);
  const { store, manager, worker, router } = f.state;
  f.chat.pilotFloor = async () => "hidden";
  let checked = 0;
  f.chat.verifyPilotMarker = async (handle, text, id) => {
    checked++;
    assert.equal(openCodeJournal(store)!.bindings().length, 0);
    assert.equal(handle.peerId, f.a.peerId);
    assert.equal(f.sent.at(-1)!.view.text, text);
    assert.equal(store.pendingDeliveries().find(d => d.peerId === f.a.peerId)?.id, id);
    return true;
  };
  const action = (await f.menu()).buttons![0]!.action;
  const press = { eventId: "callback:one", senderId: 42, peerId: 42, text: "", action };
  await manager.handle(press);
  await manager.handle(press);
  assert.equal(openCodeJournal(store)!.bindings().length, 0);
  assert.equal(f.sent.filter(m => m.peerId === f.a.peerId).length, 0);
  await worker.flush();
  await router.sync();
  await worker.flush();
  const floor = f.sent.findIndex(m => m.peerId === f.a.peerId) + 1001;
  assert.equal(checked, 1);
  assert.equal(openCodeJournal(store)!.byPeer(f.a.peerId)?.floor, floor);
  assert.equal(store.getValue("vk-inbound-cursor:" + f.a.peerId), floor);
  const notices = f.sent.filter(m => m.view.text.startsWith("OpenCode подключён"));
  assert.deepEqual(notices.map(m => m.peerId).sort((a, b) => a - b), [press.peerId, f.a.peerId]);
  assert.equal(notices.find(m => m.peerId === press.peerId)?.view.text, "OpenCode подключён.");
  assert.match(notices.find(m => m.peerId === f.a.peerId)!.view.text, /\/status/u);
  assert.equal(store.pendingDeliveries().length, 0);
  f.reboot([f.a]);
  for (const pos of [floor - 1, floor, floor + 3, floor + 3])
    await f.send(f.a.peerId, "sample " + pos, { eventId: "message:" + pos });
  assert.deepEqual(f.a.inputs, ["sample " + (floor + 3)]);
});

test("a lost, disputed or stale pre-pair VK marker never binds, retries, or probes history", async t => {
  for (const mode of ["lost", "mismatch", "membership", "offline", "restart", "moved", "revoked", "sent-restart", "manual"]) {
    const f = fixture(t);
    f.reboot([f.a]);
    const { manager, worker, store } = f.state;
    f.chat.pilotFloor = async () => "hidden";
    let memberChanged = false, history = 0;
    f.chat.pilotMembers = async () => memberChanged ? [42, -101, 43] : [42, -101];
    f.chat.findSent = async () => { history++; return null; };
    f.chat.verifyPilotMarker = async () => mode !== "mismatch";
    const original = f.chat.sendChecked!;
    f.chat.sendChecked = async (...args) => {
      const receipt = await original(...args);
      if (args[0] === f.a.peerId) {
        if (mode === "lost") throw Error("VK timeout");
        if (mode === "membership") memberChanged = true;
        if (mode === "offline") f.a.flags.offline = true;
      }
      return receipt;
    };
    const action = (await f.menu()).buttons![0]!.action;
    await manager.handle({ eventId: "callback:one", peerId: 42, senderId: 42, text: "", action });
    assert.equal(store.pendingDeliveries().filter(d => d.peerId === f.a.peerId).length, 1);
    if (mode === "revoked") {
      f.a.flags.authorized = false;
      f.state.router.tick();
      f.a.flags.authorized = true;
      await new Promise<void>(resolve => setImmediate(resolve));
      assert.equal(store.pendingDeliveries().some(d => d.peerId === f.a.peerId), false);
    }
    if (mode === "moved") {
      const codex = store.ensureBinding({ hostId: "local", threadId: "one", sourceId: "desktop", title: "task",
        workspace: process.cwd(), updatedAt: 1 });
      store.setChat(codex.id, f.a.peerId, 41);
    }
    if (mode !== "restart") await worker.flush();
    if (mode === "manual") f.a.manual();
    if (mode.endsWith("restart")) f.reboot([f.a]);
    await f.state.router.sync();
    await f.state.worker.flush();
    f.reboot([f.a]);
    await f.state.router.sync();
    await f.state.worker.flush();
    assert.equal(openCodeJournal(f.state.store)!.bindings().length, 0, mode);
    assert.equal(f.sent.filter(m => m.peerId === f.a.peerId).length, ["restart", "moved", "revoked"].includes(mode) ? 0 : 1, mode);
    assert.equal(f.state.store.pendingDeliveries().filter(d => d.peerId === f.a.peerId).length, 0, mode);
    if (mode.endsWith("restart"))
      assert.equal(f.sent.some(m => m.peerId === 42 && /дождись сообщения о подключении/iu.test(m.view.text)), false);
    assert.equal(history, 0, mode);
    assert.equal(f.a.inputs.length, 0, mode);
  }
});

async function startupHealth(f: ReturnType<typeof fixture>, pilots: OpenCodePilot[], options: { unavailable?: number; sync?: boolean } = {}) {
  const store = new BridgeStore(f.file, { applications: [openCodeStorage(pilots.length > 0)] });
  try {
    store.recover();
    const fail = (): never => { throw Error("unexpected Codex call"); };
    const runtime = new BridgeRuntime(access, { capabilities: {} } as CodexTasks, f.chat, store, {
      states: { subscribe: fail, close() {} }, history: { enable: fail, disable: fail, poll: fail }, observe: fail,
      applications: [openCodeApplication({ pilots, unavailable: options.unavailable ?? 0 })],
    });
    if (options.sync) {
      const router = runtime["applications"].connection("opencode");
      assert.ok(router instanceof OpenCodeRouter);
      await router.sync();
    }
    return runtime["runtimeHealth"]().applicationChecks?.find(check => check.name === "opencode");
  } finally { store.close(); }
}

test("health preserves a delivery outside the restarted catalog without reading the omitted chat", async t => {
  const f = fixture(t);
  await f.link();
  await f.state.manager.handle({ peerId: f.a.peerId, senderId: 42, eventId: "message:70", text: "private" });
  const deliveries = f.state.store.pendingDeliveries();
  assert.equal(deliveries.length, 1);
  const reads = f.a.flags.reads;
  const status = await startupHealth(f, [f.b.connect()], { sync: true });
  assert.equal(status?.state, "degraded");
  assert.match(status.detail, /вне каталога.*доставок — 1.*ожидание — \d+ с/iu);
  assert.doesNotMatch(status.detail, /Alpha|private|ses_|answer-|2000000041/u);
  assert.equal(f.a.flags.reads, reads);
  assert.deepEqual(f.state.store.pendingDeliveries(), deliveries);
  f.reboot();
  await f.state.router.sync();
  await f.state.worker.flush();
  assert.equal(f.sent.filter(m => m.view.text === "answer-Alpha1").length, 1);
  assert.equal(await startupHealth(f, []), undefined);
});

test("disabled OpenCode reports a saved unknown input without dispatching or exposing it", async t => {
  const f = fixture(t);
  await f.link();
  assert.equal(await startupHealth(f, []), undefined);
  f.a.flags.record = false;
  await f.send(f.a.peerId, "hidden-input");
  const reads = f.a.flags.reads;
  const status = await startupHealth(f, []);
  assert.equal(status?.state, "degraded");
  assert.match(status.detail, /вне каталога.*запросов — 1/iu);
  assert.doesNotMatch(status.detail, /Alpha|hidden-input|ses_|2000000041/u);
  assert.equal(f.a.flags.reads, reads);
  assert.deepEqual(f.a.inputs, ["hidden-input"]);
});

test("a missing parent is still awaiting verification after a lost connection and a disabled restart", async t => {
  const f = fixture(t);
  await f.link();
  f.a.flags.parent = false;
  await f.send(f.a.peerId, "hidden-input");
  const before = await startupHealth(f, []);
  assert.equal(before?.state, "degraded");
  assert.match(before.detail, /итогов — 1/iu);
  const missing = { ...f.a.connect(), connection: () => undefined };
  await startupHealth(f, [missing], { sync: true });
  const saved = await startupHealth(f, []);
  assert.equal(saved?.state, "degraded");
  assert.match(saved.detail, /итогов — 1/iu);
  assert.deepEqual(f.a.inputs, ["hidden-input"]);
});

test("an unavailable pilot does not mask a failed destination check", async t => {
  const f = fixture(t);
  await f.link();
  const db = new Database(f.file);
  db.prepare("UPDATE opencode_sessions SET destination='corrupt' WHERE binding_id=(SELECT id FROM bridge_bindings WHERE peer_id=?)")
    .run(f.a.peerId);
  db.close();
  const status = await startupHealth(f, [f.a.connect()], { unavailable: 1 });
  assert.equal(status?.state, "failed");
  assert.match(status.detail, /недоступно подключений.*назначение/iu);
  assert.deepEqual(f.a.inputs, []);
});

test("two homonymous OpenCode projects use explicit destinations and separate input lanes", { timeout: 5000 }, async t => {
  const f = fixture(t);
  const chooser = await f.link();
  f.a.flags.paused = true;
  const slow = f.send(f.a.peerId, "first", { eventId: "message:77" });
  await f.a.entered;
  try {
    await f.send(f.b.peerId, "second", { eventId: "message:77" });
    assert.deepEqual(f.b.inputs, ["second"]);
    assert.deepEqual(f.a.inputs, []);
    assert.equal(f.sent.at(-1)!.view.text, "answer-Bravo1");
    assert.equal(f.sent.at(-1)!.peerId, f.b.peerId);
  } finally { f.a.release(); }
  await slow;
  f.reboot();
  await f.state.router.sync();
  await f.send(f.a.peerId, "first", { eventId: "message:77" });
  assert.deepEqual(f.a.inputs, ["first"]);
  assert.equal(f.sent.filter(m => m.view.text.startsWith("answer-")).length, 2);
  const first = chooser.buttons![0]!.action;
  const opened = await f.menu("/button " + first);
  assert.match(opened.text, /ses_Alpha/);
  assert.equal(f.state.router.health().state, "ok");
});

test("revoking one destination stops its pending delivery, never readdresses its buttons or old input", async t => {
  const f = fixture(t);
  const chooser = await f.link();
  await f.state.manager.handle({ peerId: f.a.peerId, senderId: 42, eventId: "message:70", text: "pending" });
  f.a.flags.authorized = false;
  await f.send(f.b.peerId, "new");
  assert.deepEqual(f.sent.filter(s => s.view.text.startsWith("answer-")).map(s => s.view.text), ["answer-Bravo1"]);
  assert.equal(f.state.router.health().state, "degraded");
  assert.deepEqual(f.state.store.gatewayPeers().map(p => p.peerId), [f.b.peerId]);
  f.reboot([f.b]);
  const stale = await f.menu("", chooser.buttons![0]!.action);
  assert.doesNotMatch(stale.text, /ses_Bravo/);
  await f.send(f.a.peerId, "retired");
  await f.send(f.b.peerId, "live");
  assert.deepEqual(f.b.inputs, ["new", "live"]);
  assert.deepEqual(f.a.inputs, ["pending"]);
  assert.equal(f.sent.filter(s => s.peerId === f.a.peerId && s.view.text.startsWith("answer-")).length, 0);
});

test("a corrupt partial registration cannot suppress the other agent or admit a new sender", async t => {
  const f = fixture(t);
  await f.link();
  f.reboot([f.a, f.b], () => {
    const sqlite = new Database(f.file);
    sqlite.prepare("UPDATE opencode_sessions SET destination='corrupt' WHERE binding_id=(SELECT id FROM bridge_bindings WHERE peer_id=?)").run(f.a.peerId);
    sqlite.close();
  });
  assert.equal(f.state.router.health().state, "failed");
  assert.deepEqual(f.state.store.gatewayPeers().map(b => b.peerId), [f.b.peerId]);
  await f.send(f.b.peerId, "hello");
  await f.send(f.b.peerId, "intruder", { senderId: 64 });
  assert.deepEqual(f.b.inputs, ["hello"]);
  assert.equal(f.sent.at(-1)!.view.text, "answer-Bravo1");
  assert.deepEqual(f.a.inputs, []);
});

test("one uncertain session cannot block the other, including manager controls after restart", async t => {
  const f = fixture(t);
  await f.link();
  f.a.flags.record = false;
  await f.send(f.a.peerId, "uncertain");
  const alert = f.sent.find(m => m.peerId === 42 && m.view.buttons?.some(b => b.label === "Ждать"))!;
  assert.ok(alert);
  f.reboot();
  const waiting = await f.menu("", alert.view.buttons!.find(b => b.label === "Ждать")!.action);
  assert.match(waiting.text, /сверку/);
  await f.send(f.b.peerId, "next");
  await f.send(f.a.peerId, "blocked");
  assert.deepEqual(f.b.inputs, ["next"]);
  assert.deepEqual(f.a.inputs, ["uncertain"]);
});

test("a duplicate identity, peer or source cannot acquire a second session", t => {
  const f = fixture(t);
  const a = f.a.connect(), b = f.b.connect();
  for (const entry of [{ ...b, peerId: a.peerId }, { ...b, source: a.source }, { ...b, target: a.target }]) {
    const store = new BridgeStore(":memory:", { applications: [openCodeStorage(true)] });
    try { assert.throws(() => new OpenCodeRouter(access, applicationStore(store, "opencode", access, () => true), applicationChat(f.chat, access), [a, entry])); }
    finally { store.close(); }
  }
});

test("the owner can inspect an empty catalog without reviving a session or publishing a stale list", async t => {
  const f = fixture(t);
  await f.state.manager.handle({ eventId: "message:10", senderId: 42, peerId: 42, text: "/opencode" });
  f.a.flags.authorized = f.b.flags.authorized = false;
  const view = await f.menu();
  assert.match(view.text, /нет доступных подключений/iu);
  assert.equal(view.buttons, undefined);
  assert.equal(f.sent.length, 1);
  await f.state.router.stop();
  await f.state.worker.flush();
  assert.equal(f.sent.length, 1);
  assert.equal(f.a.flags.reads + f.b.flags.reads, 0);
});

test("a configured destination removed on restart remains reserved including messages received during absence", async t => {
  const f = fixture(t);
  await f.link();
  f.reboot([f.b]);
  const event = { senderId: 42, peerId: f.a.peerId, eventId: "message:142", text: "must stay blocked" };
  f.state.store.receiveInput(event);
  f.reboot();
  await f.state.manager.handle(event);
  assert.equal(f.a.inputs.length + f.b.inputs.length, 0);
  await f.send(f.a.peerId, "fresh", { eventId: "message:143" });
  assert.deepEqual(f.a.inputs, ["fresh"]);
});

test("catalog quarantines both sides of every conflicting identity and reports the count to Health", () => {
  const a = endpoint("One", 2_000_000_014).connect();
  const b = endpoint("Two", 2_000_000_015).connect();
  const c = endpoint("Three", 2_000_000_016).connect();
  const d = endpoint("Four", 2_000_000_017).connect();
  const e = endpoint("Unaffected", 2_000_000_018).connect();
  const slots = [a, { ...b, source: a.source }, { ...c, peerId: b.peerId }, { ...d, target: c.target }, e];
  const conflicts = catalogConflicts(slots);
  assert.deepEqual([...conflicts], [0, 1, 2, 3]);
  assert.match(openCodeHealth(undefined, undefined, 4, Date.now(), conflicts.size)!.detail, /Конфликтующих назначений — 4/);
});

test("startup has no implicit precedence between two different operator configurations", async () => {
  const { pilotDirectories, MAX_PILOT_CONNECTIONS } = await import("../src/opencode/pipe.js");
  const first = join(process.cwd(), "one");
  const both = JSON.stringify([first, join(process.cwd(), "two")]);
  assert.throws(() => pilotDirectories(first, both));
  assert.throws(() => pilotDirectories(undefined, JSON.stringify([])));
  const maximum = Array.from({ length: MAX_PILOT_CONNECTIONS }, (_, i) => first + i);
  assert.deepEqual(pilotDirectories(undefined, JSON.stringify(maximum)), maximum);
  assert.throws(() => pilotDirectories(undefined, JSON.stringify([...maximum, first])));
  assert.deepEqual(pilotDirectories(first), [first]);
  assert.deepEqual(pilotDirectories(undefined, both), JSON.parse(both));
});

test("an unconfirmed private alert for one agent must not suppress navigation or a different agent", async t => {
  const f = fixture(t);
  const list = await f.link();
  f.a.flags.record = false;
  f.loseReceipt();
  await f.send(f.a.peerId, "wait");
  const waiting = f.sent.at(-1)!.view;
  assert.match(waiting.text, /не подтверждена/);
  const current = await f.menu();
  assert.deepEqual(current.buttons, list.buttons);
  const a = await f.menu("", current.buttons![0]!.action);
  assert.match(a.text, /проса требует сверки/);
  const b = await f.menu("", current.buttons![1]!.action);
  assert.match(b.text, /ses_Bravo/);
  assert.equal(f.sent.filter(s => s.view.text === waiting.text).length, 1);
  assert.equal(f.a.inputs.length, 1);
});

test("a marker button and a marker binding cannot acquire owner-text capability after a restart", async t => {
  const f = fixture(t);
  const list = await f.menu();
  const pick = list.buttons![0]!.action;
  const card = await f.menu("", pick);
  const action = card.buttons![0]!.action;
  f.a.flags.ownerText = true;
  f.reboot();
  assert.match((await f.menu("", pick)).text, /недоступен/);
  assert.match((await f.menu("", action)).text, /недоступен/);
  assert.equal(openCodeJournal(f.state.store)!.bindings().length, 0);
  f.a.flags.ownerText = false;
  f.reboot([f.a, f.b]);
  await f.link();
  f.a.flags.ownerText = true;
  f.reboot();
  const reads = f.a.flags.reads;
  await f.send(f.a.peerId, "unsafe");
  assert.deepEqual(f.a.inputs, []);
  assert.equal(f.a.flags.reads, reads);
  assert.deepEqual(f.state.store.gatewayPeers().map(x => x.peerId), [f.b.peerId]);
});

test("one background observation per gateway tick, with fair service even when a busy source keeps waking", async t => {
  const f = fixture(t);
  await f.link();
  const { router } = f.state;
  const a = f.a.flags.reads, b = f.b.flags.reads;
  router.invalidate(f.b.source);
  // Each observation reads twice. Bravo has only one wake-up.
  for (const expected of [[2, 0], [2, 2], [4, 2], [6, 2]]) {
    router.invalidate(f.a.source);
    router.tick();
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.deepEqual([f.a.flags.reads - a, f.b.flags.reads - b], expected);
  }
});

test("changes during a pending read schedule one follow-up without blocking a different source", { timeout: 4000 }, async t => {
  const f = fixture(t);
  await f.link();
  const { router } = f.state;
  const a = f.a.flags.reads, b = f.b.flags.reads;
  const flush = () => new Promise<void>(resolve => setImmediate(resolve));
  f.a.flags.paused = true;
  router.tick();
  await f.a.entered;
  try {
    for (let i = 0; i < 30; ++i) router.invalidate(f.a.source);
    router.tick();
    await flush();
    assert.deepEqual([f.a.flags.reads - a, f.b.flags.reads - b], [1, 2]);
  } finally {
    f.a.release();
    await flush();
  }
  router.tick();
  await flush();
  router.tick();
  await flush();
  assert.deepEqual([f.a.flags.reads - a, f.b.flags.reads - b], [4, 2]);
  await router.stop();
  router.invalidate(f.b.source);
  router.tick();
  await flush();
  assert.equal(f.b.flags.reads - b, 2);
});

test("both local approval and a new manager selection are required to add compact", async t => {
  const f = fixture(t);
  f.a.flags.ownerText = true;
  f.reboot([f.a, f.b]);
  const pick = (await f.menu()).buttons![0]!.action;
  const old = (await f.menu("", pick)).buttons![0]!.action;
  f.a.flags.compact = true;
  f.reboot([f.a, f.b]);
  assert.match((await f.menu("", pick)).text, /недоступен/);
  assert.match((await f.menu("", old)).text, /недоступен/);
  assert.equal(openCodeJournal(f.state.store)!.bindings().length, 0);
  f.a.flags.compact = false;
  f.reboot([f.a, f.b]);
  await f.link();
  f.a.flags.compact = true;
  f.reboot();
  assert.deepEqual(f.state.store.gatewayPeers().map(x => x.peerId), [f.b.peerId]);
});

test("an absent route declines only the owner's new VK input, privately and once across restarts", async t => {
  const f = fixture(t);
  await f.link();
  f.reboot([f.b]);
  const first = f.sent.length;
  await f.send(f.a.peerId, "not an owner", { senderId: 64 });
  await f.send(f.a.peerId, "before enrollment", { eventId: "message:5" });
  await f.send(f.a.peerId, "", { conversationTitle: "changed" });
  await f.send(f.a.peerId, "", { eventId: "callback:stale", action: "oc:menu" });
  assert.equal(f.sent.length, first);
  const event = { senderId: 42, peerId: f.a.peerId, eventId: "message:144", text: "sensitive request" };
  await f.state.manager.handle(event);
  f.reboot();
  await f.state.manager.handle(event);
  await f.state.worker.flush();
  const alerts = f.sent.slice(first);
  assert.equal(alerts.length, 1);
  assert.equal(alerts[0]!.peerId, 42);
  assert.match(alerts[0]!.view.text, /OpenCode.*не отправлен/u);
  assert.doesNotMatch(alerts[0]!.view.text, /sensitive|ses_|Alpha|Bravo/u);
  assert.equal(alerts[0]!.view.buttons, undefined);
  assert.deepEqual(f.a.inputs, []);
  await f.send(f.b.peerId, "available");
  assert.deepEqual(f.b.inputs, ["available"]);
});

test("restart cannot convert a request observed outside the catalog into a command on a live route", async t => {
  const f = fixture(t);
  await f.link();
  f.reboot([f.b]);
  const event = { senderId: 42, peerId: f.a.peerId, eventId: "message:147", text: "/status" };
  f.state.store.receiveInput(event);
  f.reboot();
  const reads = f.a.flags.reads;
  await f.send(f.a.peerId, event.text, event);
  assert.equal(f.a.flags.reads, reads);
  assert.equal(f.sent.at(-1)!.peerId, 42);
  assert.match(f.sent.at(-1)!.view.text, /не отправлен/u);
});

test("disabled gateway keeps the owner refusal private and ignores stale, foreign or wrong-community input", async t => {
  const f = fixture(t);
  await f.link();
  f.state.store.close();
  const store = new BridgeStore(f.file, { applications: [openCodeStorage(false)] });
  t.after(() => store.close());
  const start = (groupId: number) => {
    const owner = { ...access, groupId };
    return new TaskManager(owner, {} as CodexTasks, f.chat, store, new AccessGate(owner, store));
  };
  const manager = start(access.groupId);
  const event = { senderId: 42, peerId: f.a.peerId, text: "private", eventId: "message:31" };
  await manager.handle({ ...event, eventId: "message:4" });
  await manager.handle({ ...event, eventId: "message:29", senderId: 61 });
  await start(102).handle({ ...event, eventId: "message:30" });
  assert.equal(store.pendingDeliveries().length, 0);
  await manager.handle(event);
  await manager.handle(event);
  const pending = store.pendingDeliveries();
  assert.deepEqual(pending.map(d => d.peerId), [access.ownerId]);
  assert.match(pending[0]!.view.text, /не отправлено/u);
  assert.doesNotMatch(pending[0]!.view.text, /private|ses_/u);
  assert.deepEqual(f.a.inputs, []);
});
