import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { tmpdir } from "node:os";
import { realpathSync } from "node:fs";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, rename, writeFile } from "node:fs/promises";
import { promisify } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import type { BridgeChat, BridgeInput, View } from "../src/bridge/contracts.js";
import { AccessGate, DeliveryWorker } from "../src/bridge/delivery.js";
import { TaskManager } from "../src/bridge/manager.js";
import { BridgeStore } from "../src/bridge/store.js";
import type { CodexTasks } from "../src/core/codex-tasks.js";
import { openPilot } from "../src/opencode/pipe.js";
import { OpenCodeRouter } from "../src/opencode/router.js";
import { pilotPin, pinHash, type PluginHost } from "../src/opencode/pilot.js";
import { OpenCodeSession, prepareText } from "../src/opencode/session.js";

const access = { ownerId: 42, groupId: 101 };
const peerId = 2_000_000_025;
const sessionID = "ses_Owner";
const selection = { agent: "build", model: { providerID: "qa", modelID: "v1" } };
const invoke = async (...args: string[]) => JSON.parse((await promisify(execFile)(process.execPath,
  ["scripts/opencode-pilot.mjs", ...args], { windowsHide: true, timeout: 30_000 })).stdout);

test("ordinary text needs its own complete audience; an empty marker list is never a wildcard", () => {
  const sample = { pid: 25, ppid: 50, expires: Date.now() + 20_000, texts: [],
    target: { sessionID, directory: process.cwd(), version: "1.18.21", projectID: "global" },
    witness: { prompt: "hello", answer: "ok", selection } };
  const ownerText = { ...access, peerId, source: crypto.randomUUID() };
  const approved = { ...sample, ownerText };
  assert.throws(() => pilotPin.parse(sample));
  assert.throws(() => pilotPin.parse({ ...approved, texts: ["one"] }));
  for (const replacement of [{ peerId: 42 }, { ownerId: 0 }, { groupId: -101 }, { source: "invalid" }, { extra: true }])
    assert.throws(() => pilotPin.parse({ ...sample, ownerText: { ...ownerText, ...replacement } }));
  const pin = pilotPin.parse(approved);
  assert.notEqual(pinHash(pin), pinHash(pilotPin.parse({ ...sample, ownerText: { ...ownerText, compact: true } })));
  assert.throws(() => pilotPin.parse({ ...sample, ownerText: { ...ownerText, compact: "yes" } }));
  assert.notEqual(pinHash(pin), pinHash(pilotPin.parse({ ...sample, ownerText: { ...ownerText, peerId: peerId + 1 } })));
});

for (const mode of ["owner-text", "compact", "existing-project", "model", "renewal"]) test("local approval through the real relay: " + mode,
  { skip: process.platform !== "win32", timeout: 75_000 }, async t => {
    const compact = mode === "compact", existing = mode === "existing-project", model = mode === "model";
    const projectID = existing ? "a".repeat(40) : "global";
    const argsBase = [realpathSync.native(tmpdir()), String(process.pid), String(process.ppid)];
    const repo = existing ? await mkdtemp(path.join(realpathSync.native(tmpdir()), "opencode-sample-")) : "";
    if (existing) {
      await writeFile(path.join(repo, "opencode.json"), "existing configuration", { flag: "wx" });
      await assert.rejects(invoke("prepare-project", ...argsBase, repo, projectID, sessionID));
      await assert.rejects(invoke("prepare-project", ...argsBase, repo, projectID, sessionID, "msg_old,msg_old"));
      await assert.rejects(invoke("prepare-project", ...argsBase, repo, "global", sessionID, "msg_old"));
      await assert.rejects(invoke("prepare-project", repo, ...argsBase.slice(1), repo, projectID, sessionID, "msg_old"));
    }
    const first = existing ? await invoke("prepare-project", ...argsBase, repo, projectID, sessionID, "msg_old,msg_old_answer")
      : await invoke("prepare", ...argsBase);
    const renewal = mode === "renewal";
    let stage = first;
    if (renewal) {
      // An expired, synthetic public receipt. No previous key is issued.
      const doc = path.join(first.root, "stage.json");
      const meta = JSON.parse(await readFile(doc, "utf8"));
      const token = crypto.randomUUID();
      const approval = path.join(first.root, "approval-" + token + ".json");
      const old = { target: { sessionID, directory: first.project, version: "1.18.21", projectID },
        witness: { prompt: first.prompt, answer: first.answer, selection }, texts: [],
        pid: process.pid, ppid: process.ppid, expires: meta.expires, ownerText: { source: meta.source, ...access, peerId } };
      await writeFile(path.join(first.root, "detected"), token, { flag: "wx" });
      await writeFile(approval, JSON.stringify(old), { flag: "wx" });
      const parent = await mkdtemp(path.join(realpathSync.native(tmpdir()), "second-"));
      const prepare = () => invoke("prepare-renewal", parent, ...argsBase.slice(1), first.root, String(peerId));
      await assert.rejects(prepare());
      old.expires = meta.expires = Date.now() - 5000;
      await writeFile(doc, JSON.stringify(meta));
      await writeFile(approval, JSON.stringify(old));
      stage = await prepare();
      assert.notEqual(stage.root, first.root);
      assert.equal(stage.project, first.project);
      assert.equal(stage.prompt, first.prompt);
      await assert.rejects(prepare());
    }
    const { root, project, prompt, answer } = stage;
    if (existing) {
      assert.equal(path.relative(repo, project), "");
      assert.equal(path.dirname(stage.config), root);
      assert.equal(await readFile(path.join(repo, "opencode.json"), "utf8"), "existing configuration");
      assert.deepEqual(await readdir(repo), ["opencode.json"]);
    }
    const config = JSON.parse(await readFile(stage.config ?? path.join(project, "opencode.json"), "utf8"));
    assert.equal(config.$schema, "https://opencode.ai/config.json");
    const { VKodexPilot } = await import(config.plugin[0]);
    const calls: string[] = [];
    let reads = 0;
    const commands: unknown[] = [];
    const messages: unknown[] = [
      { info: { id: "msg_0", sessionID, role: "user", ...selection },
        parts: [{ id: "prt_0", messageID: "msg_0", sessionID, type: "text", text: prompt }] },
      { info: { id: "msg_1", sessionID, role: "assistant", parentID: "msg_0", finish: "stop", time: { completed: 2 } },
        parts: [{ id: "prt_1", messageID: "msg_1", sessionID, type: "text", text: answer, time: { end: 1 } }] },
    ];
    if (existing) messages.unshift(
      { info: { id: "msg_old", sessionID, role: "user", ...selection }, parts: [] },
      { info: { id: "msg_old_answer", sessionID, role: "assistant", parentID: "msg_old", finish: "stop", time: { completed: 1 } },
        parts: [{ id: "prt_hidden", messageID: "msg_old_answer", sessionID, type: "text", text: "not public", time: { end: 1 } }] });
    const picked: string[] = [];
    const host: PluginHost = { directory: project, project: { id: projectID }, client: {
      provider: { list: async () => ({ data: { connected: ["qa"], all: [{ id: "qa",
        models: { v1: { id: "v1" }, v2: { id: "v2" }, hidden: { id: "hidden" } } }] } }) },
      session: {
      get: async () => ({ data: { id: sessionID, projectID, version: "1.18.21", directory: project } }),
      status: async () => ({ data: calls.length ? { [sessionID]: { type: "busy" } } : {} }),
      messages: async () => { reads++; return { data: messages }; },
      summarize: async ({ path, body }) => {
        commands.push({ path, body });
        messages.push({ info: { sessionID, id: "msg_m", role: "user", ...selection },
          parts: [{ id: "prt_m", sessionID, messageID: "msg_m", type: "compaction", auto: false }] },
        { info: { id: "msg_s", role: "assistant", sessionID, parentID: "msg_m", agent: "compaction", ...selection.model,
          finish: "stop", time: { completed: 3 }, summary: true },
          parts: [{ id: "prt_s", sessionID, messageID: "msg_s", type: "text", text: "not public", time: { end: 2 } }] });
        return { data: true };
      },
      promptAsync: async ({ body }) => {
        calls.push(body.parts[0].text);
        picked.push(body.model.modelID);
        const id = "msg_final" + calls.length;
        const step = "msg_update" + calls.length;
        const part = (type: string) => ({ id: "prt_" + type + calls.length, sessionID, messageID: step, type });
        messages.push({ info: { sessionID, id: body.messageID, role: "user", ...selection, model: body.model },
          parts: [{ ...body.parts[0], sessionID, messageID: body.messageID }] },
        { info: { sessionID, id: step, role: "assistant", parentID: body.messageID, finish: "tool-calls", time: { completed: 1 } },
          parts: [part("step-start"), { ...part("reasoning"), text: "not public" },
            { ...part("text"), text: "Проверяю " + calls.length, time: { end: 1 } },
            { ...part("tool"), state: { output: "not public" } }, part("step-finish")] },
        { info: { sessionID, id, role: "assistant", ...body.model, parentID: body.messageID, finish: "stop", time: { completed: 2 } },
          parts: [{ id: "prt_reply" + calls.length, messageID: id, sessionID, type: "text", time: { end: 1 }, text: "Ответ " + calls.length }] });
        return { response: { status: 204 } };
      },
    } } };
    if (existing) {
      assert.deepEqual(await VKodexPilot({ ...host, project: { id: "global" } }), {});
      assert.deepEqual(await VKodexPilot({ ...host, directory: root }), {});
      assert.equal(reads, 0);
    }
    const plugin = await VKodexPilot(host);
    t.after(async () => { await plugin.dispose(); });
    const args = [model ? "pair-owner-model" : compact ? "pair-owner-compact" : "pair-owner", root, String(peerId), sessionID, "build", "qa", "v1"];
    await assert.rejects(invoke(...args));
    await assert.rejects(invoke(...args, "0", "101"));
    if (existing) {
      await assert.rejects(invoke(...args, "42", "101", "msg_unapproved"));
      await assert.rejects(invoke(...args.map(a => a === sessionID ? "ses_Another" : a), "42", "101"));
    }
    if (model) await assert.rejects(invoke(...args, "42", "101", "v2"));
    const file = renewal ? path.join(first.root, "fixture.sqlite") : ":memory:";
    if (renewal) {
      await assert.rejects(invoke(...args, "42", "101"));
      const source = JSON.parse(await readFile(path.join(first.root, "stage.json"), "utf8")).source;
      const target = { sessionID, projectID, directory: project, version: "1.18.21" };
      const b = new BridgeStore(file, { openCode: true });
      try {
        b.openCode!.scopeToCatalog(() => true);
        const original = new OpenCodeSession(host.client.session, target, undefined, true);
        const boundary = await original.attach();
        const old = b.openCode!.bind({ source, target, peerId, ownerText: true, owner: 42, group: 101, floor: 1, boundary });
        // Use a real saved checkpoint, then let the freshly staged plugin
        // verify it independently across the relay and pair-renewal.
        const part = (type: string) => ({ type, id: "prt_prev_" + type, sessionID, messageID: "msg_work" });
        const parentID = "msg_prev";
        messages.push(
          { info: { id: parentID, sessionID, role: "user", ...selection },
            parts: [{ id: "prt_prev", sessionID, messageID: parentID, type: "text", text: "not public" }] },
          { info: { id: "msg_work", sessionID, role: "assistant", parentID, finish: "tool-calls", time: { completed: 5 } },
            parts: [part("step-start"), { ...part("tool"), tool: "read", callID: "call_prev",
              state: { status: "completed", time: { start: 3, end: 4 }, input: {}, output: "not public" } },
              { ...part("step-finish"), reason: "tool-calls" }] },
          { info: { id: "msg_done", sessionID, role: "assistant", parentID, finish: "stop", time: { completed: 7 } },
            parts: [{ id: "prt_done", sessionID, messageID: "msg_done", type: "text", text: "not public", time: { end: 6 } }] });
        b.openCode!.advance(old.id, (await original.read()).checkpoint);
        b.setValue("oc-state:" + old.id, { state: "idle" });
        reads = 0;
      } finally { b.close(); }
      await writeFile(path.join(first.root, "proof.json"), "[]", { flag: "wx" });
    }
    const result = renewal ? await invoke("pair-renewal", root, String(peerId), first.root, file, path.join(first.root, "proof.json"))
      : await invoke(...args, "42", "101", ...(model ? ["v1,v2"] : []));
    assert.equal(result.mode, model ? "owner-text-model" : compact ? "owner-text-compact" : "owner-text");
    const pipe = await openPilot(result.pairing);
    t.after(() => pipe.close());
    for (let i = 0; i < 200 && !pipe.pilot.connection(); i++) await delay(100);
    const client = pipe.pilot.connection();
    assert.ok(client);
    const sent: { peerId: number; text: string; action?: string | undefined }[] = [];
    let alone = true;
    let id = 6;
    const chat = {
      pilotMembers: async () => alone ? [42, -101] : [42, -101, 75],
      pilotFloor: async () => 3,
      sendChecked: async (peerId: number, view: View, _id: number, verify: () => Promise<void>) => {
        await verify();
        sent.push({ peerId, text: view.text, action: view.buttons?.[0]?.action });
        return { peerId, conversationMessageId: ++id };
      },
      findSent: async () => null,
    } as unknown as BridgeChat;
    for (const other of [{ ownerId: 99, groupId: 101 }, { ownerId: 42, groupId: 100 }]) {
      const store = new BridgeStore(":memory:", { openCode: true });
      const invalid = new OpenCodeRouter(other, store, chat, pipe.pilot);
      assert.equal(invalid.health().state, "degraded");
      assert.match(invalid.health().detail, /допуск|полномочия/iu);
      store.close();
    }
    const store = new BridgeStore(file, { openCode: true });
    t.after(() => store.close());
    const router = new OpenCodeRouter(access, store, chat, pipe.pilot);
    const gate = new AccessGate(access, store);
    const worker = new DeliveryWorker(chat, store, gate, 0, Date.now, 100, router);
    const manager = new TaskManager(access, {} as CodexTasks, chat, store, gate, undefined, undefined,
      undefined, undefined, undefined, undefined, undefined, undefined, router);
    const send = async (text: string, changes: Partial<BridgeInput> = {}) => {
      await manager.handle({ peerId, senderId: 42, eventId: "message:" + ++id, text, ...changes });
      await worker.flush();
    };
    await send("/opencode", { peerId: 42 });
    const card = sent.at(-1)!;
    assert.match(card.text, /обычный текст/iu);
    if (renewal) assert.match(card.text, /возобновить доступ/iu);
    assert.match(card.text, /ходе работы/iu);
    assert.ok(card.action);
    assert.equal(card.text.includes("/compact"), compact);
    assert.equal(reads, 0);
    assert.equal(store.gatewayPeers().length, 0);
    await send("", { peerId: 42, eventId: "callback:owner", action: card.action });
    assert.equal(store.gatewayPeers().length, 1);
    assert.equal(store.openCode!.bindings()[0]!.ownerText, true);
    await send("/compact");
    assert.deepEqual(commands, compact ? [{ path: { id: sessionID }, body: selection.model }] : []);
    assert.equal(sent.some(m => m.text.includes("подтверждено завершение сжатия")), compact);
    if (model) {
      assert.match(card.text, /\/model/);
      await send("/model");
      assert.match(sent.at(-1)!.text, /qa\/v2/);
      assert.doesNotMatch(sent.at(-1)!.text, /hidden/);
      await send("/model qa/v2");
      assert.match(sent.at(-1)!.text, /следующ/iu);
    }
    const original = "Сначала проверь первую строку.\nЗатем вторую.";
    id = 60;
    await send(original, { eventId: "message:60" });
    await send(original, { eventId: "message:60" });
    await send("Уточнение в тот же ход");
    await send("Чужой запрос", { senderId: 777 });
    await send(" /cmd unsafe");
    await send("password: test-fixture");
    await send("Лишний файл", { hasAttachments: true });
    alone = false;
    await send("Нельзя");
    assert.deepEqual(calls, [original, "Уточнение в тот же ход"]);
    assert.deepEqual(picked, model ? ["v2", "v2"] : ["v1", "v1"]);
    assert.equal(sent.filter(m => /Подтверждена модель qa\/v2/u.test(m.text)).length, model ? 1 : 0);
    assert.deepEqual(sent.filter(m => m.text.includes("Проверяю")).map(m => m.text),
      ["OpenCode · ход работы\n\nПроверяю 1", "OpenCode · ход работы\n\nПроверяю 2"]);
    assert.ok(!sent.some(m => m.text.includes("not public")));
    assert.deepEqual(sent.filter(m => m.text.startsWith("Ответ ")).map(m => [m.peerId, m.text]),
      [[peerId, "Ответ 1"], [peerId, "Ответ 2"]]);
    assert.ok(!JSON.stringify(sent).includes("test-fixture"));
    if (existing) {
      assert.equal(store.openCode!.boundary(store.openCode!.bindings()[0]!.id).ids.length, 4);
      // A directory with the old name is not the one the operator approved.
      const backup = repo + "-previous";
      assert.equal(path.dirname(backup), realpathSync.native(tmpdir()));
      await rename(repo, backup);
      await mkdir(repo);
      assert.equal(pipe.pilot.authorized!(), false);
    } else await assert.rejects(client.submit(prepareText("/stop", selection)));
    assert.equal(calls.length, 2);
    await invoke("stop", root);
    assert.equal(pipe.pilot.authorized!(), false);
  });

test("an incompatible project plugin stays closed for pairing but the operator can still revoke it",
  { skip: process.platform !== "win32", timeout: 30_000 }, async () => {
    const { root } = await invoke("prepare", realpathSync.native(tmpdir()), String(process.pid), String(process.ppid));
    const file = path.join(root, "stage.json");
    const header = JSON.parse(await readFile(file, "utf8"));
    header.protocol = "vkodex.opencode/6";
    await writeFile(file, JSON.stringify(header));
    await writeFile(path.join(root, "detected"), crypto.randomUUID(), { flag: "wx" });
    await assert.rejects(invoke("pair-owner", root, String(peerId), sessionID, "build", "qa", "v1", "42", "101"));
    assert.equal((await invoke("stop", root)).requested, "stop");
    assert.equal(await readFile(path.join(root, "stopped"), "utf8"), "operator");
    assert.ok(!(await readdir(root)).includes("private"));
  });

test("the project carries a pinned relay with its private helper and rejects modified dependencies before pairing",
  { skip: process.platform !== "win32", timeout: 30_000 }, async () => {
    const { root, project } = await invoke("prepare", realpathSync.native(tmpdir()), String(process.pid), String(process.ppid));
    const runtime = path.join(root, "runtime");
    assert.deepEqual((await readdir(runtime)).sort(), ["managed-worker-powershell-worker.js", "package.json", "relay.mjs"]);
    assert.deepEqual(JSON.parse(await readFile(path.join(runtime, "package.json"), "utf8")), { type: "module" });
    const config = JSON.parse(await readFile(path.join(project, "opencode.json"), "utf8"));
    const code = await readFile(new URL(config.plugin[0]), "utf8");
    assert.ok(code.includes("relay.mjs"));
    assert.ok(!code.includes(JSON.stringify(path.resolve("dist/src/opencode/relay.js"))));
    const pair = ["pair-owner", root, String(peerId), sessionID, "build", "qa", "v1", "42", "101"];
    await writeFile(path.join(root, "detected"), crypto.randomUUID(), { flag: "wx" });
    const helper = path.join(runtime, "managed-worker-powershell-worker.js");
    const contents = await readFile(helper);
    await writeFile(helper, "// invalid helper");
    await assert.rejects(invoke(...pair));
    await writeFile(helper, contents);
    await writeFile(path.join(runtime, "managed-worker-powershell-worker.ts"), "// source-mode shadow", { flag: "wx" });
    await assert.rejects(invoke(...pair));
    assert.ok(!(await readdir(root)).includes("private"));
    assert.equal((await invoke("stop", root)).requested, "stop");
  });
