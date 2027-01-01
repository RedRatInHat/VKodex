import { applicationStore } from "../src/bridge/application-store.js";
import { openCodeJournal, openCodeStorage } from "../src/opencode/journal.js";
import { ApplicationRegistry, applicationChat } from "../src/bridge/applications.js";
import { openCodeApplication } from "../src/opencode/application.js";
import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { tmpdir } from "node:os";
import { realpathSync } from "node:fs";
import { execFile, fork, spawn, type ForkOptions } from "node:child_process";
import { once } from "node:events";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { promisify } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import type { BridgeChat, BridgeInput, View } from "../src/bridge/contracts.js";
import { AccessGate, DeliveryWorker } from "../src/bridge/delivery.js";
import { acquireRuntimeLease, prepareProviderDataDirectory } from "../src/desktop/runtime-lease.js";
import { TaskManager } from "../src/bridge/manager.js";
import { BridgeStore } from "../src/bridge/store.js";
import type { CodexTasks } from "../src/core/codex-tasks.js";
import { inspectPilotHost, openPilot, openPilotSet, verifyModelSource, verifyProtocolSource } from "../src/opencode/pipe.js";
import { CreationJournal } from "../src/opencode/creation-journal.js";
import { creationTitle } from "../src/opencode/creation.js";
import { OpenCodeRouter } from "../src/opencode/router.js";
import { pilotPin, pilotProtocol, pinHash, type PluginHost } from "../src/opencode/pilot.js";
import { checkpointDigest, OpenCodeSession, prepareText } from "../src/opencode/session.js";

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
  assert.notEqual(pinHash(pin), pinHash(pilotPin.parse({ ...sample, ownerText: { ...ownerText, files: true } })));
  for (const extra of [{ compact: true }, { models: { providerID: "qa", ids: ["v1"] } }])
    assert.throws(() => pilotPin.parse({ ...sample, ownerText: { ...ownerText, files: true, ...extra } }));
  const capabilities = { ...ownerText, files: true, compact: true, models: { providerID: "qa", ids: ["v1", "v2"] } };
  const full = pilotPin.parse({ ...sample, expires: null, ownerText: capabilities });
  assert.deepEqual(full.ownerText, capabilities);
  for (const key of ["files", "compact", "models"])
    assert.notEqual(pinHash(full), pinHash(pilotPin.parse({ ...full, ownerText: { ...capabilities, [key]: undefined } })));
  assert.throws(() => pilotPin.parse({ ...full, ownerText: { ...capabilities, models: { providerID: "qa", ids: ["v2"] } } }));
  assert.throws(() => pilotPin.parse({ ...sample, ownerText: { ...ownerText, compact: "yes" } }));
  assert.notEqual(pinHash(pin), pinHash(pilotPin.parse({ ...sample, ownerText: { ...ownerText, peerId: peerId + 1 } })));
});

test("a project renewal checks the exact prefix, capabilities and pending work again before activation", t => {
  const store = new BridgeStore(":memory:", { applications: [openCodeStorage(true)] });
  t.after(() => store.close());
  const journal = openCodeJournal(store)!;
  journal.scopeToCatalog(() => true);
  const target = { sessionID, directory: process.cwd(), version: "1.18.21", projectID: "b".repeat(40) };
  const prefixIds = ["msg_old", "msg_reply"];
  const boundary = { ids: [...prefixIds, "msg_control", "msg_answer"], fingerprint: "a".repeat(64), observed: [] };
  const b = journal.bind({ target, ownerText: true, compact: true, source: crypto.randomUUID(),
    owner: 42, group: 101, floor: 5, peerId, boundary });
  store.setValue("oc-state:" + b.id, { state: "idle" });
  const grant = { checkpoint: checkpointDigest(boundary), previous: null, tag: "b".repeat(64), prefixIds, bindingId: b.id };
  assert.deepEqual(journal.checkRenewal(b, grant), boundary);
  assert.throws(() => journal.renew(b, { ...grant, prefixIds: [...prefixIds].reverse() }, 10));
  assert.throws(() => journal.renew(b, { ...grant, prefixIds: [] }, 10));
  assert.throws(() => journal.renew({ ...b, models: { providerID: "qa", ids: ["v1"] } }, grant, 10));
  store.setValue("oc-compact:" + b.id, { id: crypto.randomUUID() });
  assert.throws(() => journal.renew(b, grant, 10));
  assert.equal(journal.window(b), null);
  assert.equal(store.getValue("vk-inbound-cursor:" + peerId), 5);
  store.setValue("oc-compact:" + b.id, null);
  journal.renew(b, grant, 10);
  assert.deepEqual(journal.bindings(), [b]);
  assert.equal(journal.window(b)?.floor, 10);
  assert.throws(() => journal.renew(b, grant, 11));
});

test("prepare-project can target the VKodex checkout but stages everything outside it",
  { skip: process.platform !== "win32", timeout: 45_000 }, async t => {
    const project = realpathSync.native(process.cwd());
    const parent = await mkdtemp(path.join(realpathSync.native(tmpdir()), "vkoc-registration-"));
    t.after(() => rm(parent, { recursive: true, force: true }));
    const prepare = (stage: string, target: string) => invoke("prepare-project", stage,
      String(process.pid), String(process.ppid), target, "a".repeat(40), sessionID, "msg_old,msg_old_answer");
    await assert.rejects(prepare(project, parent));
    await assert.rejects(prepare(parent, parent));
    await assert.rejects(prepare(parent, path.join(project, "scripts")));
    assert.deepEqual(await readdir(parent), []);
    const result = await prepare(parent, project);
    assert.equal(result.project, project);
    assert.equal(path.dirname(result.root), parent);
    assert.equal(result.config, path.join(result.root, "plugin-fragment.json"));
    const registration = JSON.parse(await readFile(path.join(result.root, "stage.json"), "utf8"));
    assert.deepEqual(registration.existing.prefixIds, ["msg_old", "msg_old_answer"]);
    assert.equal(registration.existing.sessionID, sessionID);
  });

for (const mode of ["owner-text", "compact", "existing-project", "model", "files", "combined", "renewal", "renewal-project-model", "renewal-compact", "renewal-files"])
  test("local approval through the real relay: " + mode,
  { skip: process.platform !== "win32", timeout: 75_000 }, async t => {
    const combined = mode === "combined";
    const renewal = mode.startsWith("renewal"), compact = combined || mode.endsWith("compact");
    const existing = mode.includes("project"), model = combined || mode.endsWith("model");
    const files = combined || mode.endsWith("files");
    const scope = { ...(model && { models: { providerID: "qa", ids: ["v1", "v2"] } }),
      ...(compact && { compact: true as const }), ...(files && { files: true as const }) };
    const prefixIds = existing ? ["msg_old", "msg_old_answer"] : undefined;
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
    let stage = first;
    if (renewal) {
      // An expired, synthetic public receipt. No previous key is issued.
      const doc = path.join(first.root, "stage.json");
      const meta = JSON.parse(await readFile(doc, "utf8"));
      const token = crypto.randomUUID();
      const approval = path.join(first.root, "approval-" + token + ".json");
      const old = { target: { sessionID, directory: first.project, version: "1.18.21", projectID },
        witness: { prompt: first.prompt, answer: first.answer, selection, prefixIds }, texts: [],
        pid: process.pid, ppid: process.ppid, expires: meta.expires, ownerText: { source: meta.source, ...access, peerId, ...scope } };
      await writeFile(path.join(first.root, "detected"), token, { flag: "wx" });
      await writeFile(approval, JSON.stringify(old), { flag: "wx" });
      const parent = await mkdtemp(path.join(realpathSync.native(tmpdir()), "second-"));
      const prepare = () => invoke("prepare-renewal", parent, ...argsBase.slice(1), first.root, String(peerId));
      await assert.rejects(prepare());
      old.expires = meta.expires = Date.now() - 5000;
      if (mode === "renewal") meta.protocol = "vkodex.opencode/8";
      if (mode === "renewal-project-model") meta.protocol = "vkodex.opencode/9";
      if (mode === "renewal-compact") meta.protocol = "vkodex.opencode/10";
      if (mode === "renewal-files") meta.protocol = "vkodex.opencode/11";
      await writeFile(doc, JSON.stringify(meta));
      await writeFile(approval, JSON.stringify(old));
      stage = await prepare();
      assert.notEqual(stage.root, first.root);
      assert.equal(stage.project, first.project);
      assert.equal(stage.prompt, first.prompt);
      const next = path.join(stage.root, "stage.json");
      const prepared = JSON.parse(await readFile(next, "utf8"));
      assert.equal(prepared.protocol, pilotProtocol);
      assert.notEqual(prepared.protocol, "vkodex.opencode/8");
      assert.equal(prepared.protocol, pilotProtocol);
      assert.deepEqual(prepared.existing.prefixIds, prefixIds ?? []);
      assert.equal(prepared.renewalOf, pinHash(pilotPin.parse(old)));
      if (mode === "renewal") {
        // Public descriptor of an already prepared V1 global renewal.
        delete prepared.renewalOf;
        await writeFile(next, JSON.stringify(prepared));
      }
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
    const received: string[] = [];
    let finished = false;
    const host: PluginHost = { directory: project, project: { id: projectID }, client: {
      provider: { list: async () => ({ data: { connected: ["qa"], all: [{ id: "qa",
        models: { v1: { id: "v1", attachment: true, modalities: { input: ["text", "pdf"], output: ["text"] } },
          v2: { id: "v2", attachment: true, modalities: { input: ["text", "pdf"], output: ["text"] } },
          hidden: { id: "hidden" } } }] } }) },
      session: {
      get: async () => ({ data: { id: sessionID, projectID, version: "1.18.21", directory: project } }),
      status: async () => ({ data: calls.length && !finished ? { [sessionID]: { type: "busy" } } : {} }),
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
        if (body.parts[1]) received.push(body.parts[1].url);
        picked.push(body.model.modelID);
        const id = "msg_final" + calls.length;
        const step = "msg_update" + calls.length;
        const part = (type: string) => ({ id: "prt_" + type + calls.length, sessionID, messageID: step, type });
        messages.push({ info: { sessionID, id: body.messageID, role: "user", ...selection, model: body.model },
          parts: body.parts.map(p => ({ ...p, sessionID, messageID: body.messageID })) },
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
    const args = [combined ? "pair-owner-capabilities" : model ? "pair-owner-model" : compact ? "pair-owner-compact" : files ? "pair-owner-files" : "pair-owner",
      root, String(peerId), sessionID, "build", "qa", "v1"];
    await assert.rejects(invoke(...args));
    await assert.rejects(invoke(...args, "0", "101"));
    if (existing) {
      await assert.rejects(invoke(...args, "42", "101", "msg_unapproved"));
      await assert.rejects(invoke(...args.map(a => a === sessionID ? "ses_Another" : a), "42", "101"));
    }
    if (model) await assert.rejects(invoke(...args, "42", "101", "v2"));
    if (combined) {
      await assert.rejects(invoke(...args, "42", "101", JSON.stringify({ ...scope, unknown: true })));
      await assert.rejects(invoke(...args, "42", "101", JSON.stringify({ ...scope, files: "yes" })));
      await assert.rejects(invoke(...args, "42", "101", JSON.stringify({ ...scope, ownerId: 43 })));
    }
    const file = renewal ? path.join(first.root, "fixture.sqlite") : ":memory:";
    if (renewal) {
      await assert.rejects(invoke("pair-owner", ...args.slice(1), "42", "101"));
      const source = JSON.parse(await readFile(path.join(first.root, "stage.json"), "utf8")).source;
      const target = { sessionID, projectID, directory: project, version: "1.18.21" };
      const b = new BridgeStore(file, { applications: [openCodeStorage(true)] });
      try {
        openCodeJournal(b)!.scopeToCatalog(() => true);
        const original = new OpenCodeSession(host.client.session, target, undefined, true, compact,
          scope.models && { grant: scope.models, provider: host.client.provider! });
        const boundary = await original.attach();
        const old = openCodeJournal(b)!.bind({ source, target, peerId, ownerText: true, owner: 42, group: 101, floor: 1, boundary, ...scope });
        if (model) {
          b.setValue("oc-model-card:" + old.id, { actions: ["oc:model:" + crypto.randomUUID()] });
          b.setValue("oc-model-choice:" + old.id, { epoch: crypto.randomUUID(), after: "msg_done", id: "v2", until: Date.now() + 120_000 });
        }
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
        const saved = (await original.read()).checkpoint;
        // Early Desktop releases recorded the answer without its manual parent.
        if (mode === "renewal") saved.observed[0] = { id: parentID };
        openCodeJournal(b)!.advance(old.id, saved);
        b.setValue("oc-state:" + old.id, { state: "idle" });
        reads = 0;
      } finally { b.close(); }
      const manual = { id: "msg_prev", partId: "prt_prev", sha256: createHash("sha256").update("not public").digest("hex") };
      await writeFile(path.join(first.root, "proof.json"), JSON.stringify(mode === "renewal" ? [manual] : []), { flag: "wx" });
      if (existing) {
        // A changed Desktop witness can have the same source and database route.
        const token = await readFile(path.join(first.root, "detected"), "utf8");
        const approval = path.join(first.root, "approval-" + token + ".json");
        const original = await readFile(approval, "utf8");
        const changed = JSON.parse(original);
        changed.witness.selection.agent = "another";
        await writeFile(approval, JSON.stringify(changed));
        await assert.rejects(invoke("pair-renewal", root, String(peerId), first.root, file, path.join(first.root, "proof.json")));
        assert.ok(!(await readdir(root)).includes("private"));
        await writeFile(approval, original);
      }
    }
    const result = renewal ? await invoke("pair-renewal", root, String(peerId), first.root, file, path.join(first.root, "proof.json"))
      : await invoke(...args, "42", "101", ...(combined ? [JSON.stringify(scope)] : model ? ["v1,v2"] : []));
    assert.equal(result.mode, combined ? "owner-text-capabilities" : model ? "owner-text-model" :
      compact ? "owner-text-compact" : files ? "owner-text-files" : "owner-text");
    if (combined) assert.deepEqual(result.capabilities, scope);
    assert.equal(stage.expires, null);
    assert.equal(result.expires, null);
    const pipe = await openPilot(result.pairing);
    t.after(() => pipe.close());
    for (let i = 0; i < 200 && !pipe.pilot.connection(); i++) await delay(100);
    const client = pipe.pilot.connection();
    assert.ok(client);
    const sent: { peerId: number; text: string; action?: string | undefined; models?: string | undefined }[] = [];
    let alone = true;
    let id = 6;
    const pdf = "%PDF-1.4\n" + "x".repeat(900_000) + "\n%%EOF";
    const fetch = t.mock.method(globalThis, "fetch", async () => new Response(pdf));
    const chat = {
      pilotFiles: async () => [{ key: "0", url: "https://example.userapi.com/file", kind: "file", fileName: "test.pdf" }],
      pilotMembers: async () => alone ? [42, -101] : [42, -101, 75],
      pilotFloor: async () => 3,
      sendChecked: async (peerId: number, view: View, _id: number, verify: () => Promise<void>) => {
        await verify();
        sent.push({ peerId, text: view.text, action: view.buttons?.[0]?.action,
          models: view.buttons?.find(button => button.action.startsWith("oc:models:"))?.action });
        return { peerId, conversationMessageId: ++id };
      },
      findSent: async () => null,
    } as unknown as BridgeChat;
    for (const other of [{ ownerId: 99, groupId: 101 }, { ownerId: 42, groupId: 100 }]) {
      const store = new BridgeStore(":memory:", { applications: [openCodeStorage(true)] });
      const invalid = new OpenCodeRouter(other, applicationStore(store, "opencode", other, () => true), applicationChat(chat, other), pipe.pilot);
      assert.equal(invalid.health().state, "degraded");
      assert.match(invalid.health().detail, /допуск|полномочия/iu);
      store.close();
    }
    const store = new BridgeStore(file, { applications: [openCodeStorage(true)] });
    t.after(() => store.close());
    const applications = new ApplicationRegistry({ access, store, chat: chat, now: Date.now,
      applications: [openCodeApplication({ pilots: [pipe.pilot] })] });
    const router = applications.connection("opencode");
    assert.ok(router instanceof OpenCodeRouter);
    const gate = new AccessGate(access, store);
    const worker = new DeliveryWorker(chat, store, gate, 0, Date.now, 100, applications);
    const manager = new TaskManager(access, {} as CodexTasks, chat, store, gate, undefined, undefined,
      undefined, undefined, undefined, undefined, undefined, undefined, applications);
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
    assert.equal(card.text.includes("PDF"), files);
    assert.equal(reads, 0);
    assert.equal(store.gatewayPeers().length, 0);
    await send("", { peerId: 42, eventId: "callback:owner", action: card.action });
    assert.equal(store.gatewayPeers().length, 1);
    assert.equal(openCodeJournal(store)!.bindings()[0]!.ownerText, true);
    assert.equal(!!openCodeJournal(store)!.bindings()[0]!.files, files);
    if (renewal) {
      const [binding] = openCodeJournal(store)!.bindings();
      assert.ok(binding);
      assert.equal(binding.target.projectID, projectID);
      assert.equal(binding.target.sessionID, sessionID);
      assert.deepEqual(binding.models, scope.models);
      assert.equal(binding.compact, scope.compact);
      assert.deepEqual(openCodeJournal(store)!.boundary(binding.id).ids, [...(prefixIds ?? []), "msg_0", "msg_1"]);
      assert.equal(openCodeJournal(store)!.window(binding)?.floor, 3);
      assert.equal(calls.length, 0);
      if (model) {
        assert.equal(store.getValue("oc-model-choice:" + binding.id), null);
        assert.equal(store.getValue("oc-model-card:" + binding.id), null);
        assert.ok(sent.some(m => m.peerId === peerId && m.text.includes("/model")));
        await send("", { eventId: "callback:stale-model", action: "oc:models:" + binding.id });
        assert.match(sent.at(-1)!.text, /недоступн/);
        await send("/status");
        const action = sent.at(-1)!.models;
        assert.ok(action && action !== "oc:models:" + binding.id);
        await send("", { eventId: "callback:current-model", action });
        assert.match(sent.at(-1)!.text, /qa\/v2/);
      }
    }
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
    const firstInput = { eventId: "message:60", ...(files ? { hasAttachments: true,
      pilotFileBatch: "synthetic", vkSentAtMs: Date.now() } : {}) };
    await send(original, firstInput);
    await send(original, firstInput);
    await send("Уточнение в тот же ход");
    await send("Чужой запрос", { senderId: 777 });
    await send(" /cmd unsafe");
    await send("password: test-fixture");
    await send("Лишний файл", { hasAttachments: true });
    if (mode === "renewal") {
      const staged = path.join(root, "stage.json");
      const header = JSON.parse(await readFile(staged, "utf8"));
      await writeFile(staged, JSON.stringify({ ...header, protocol: "vkodex.opencode/12" }));
      await writeFile(path.join(project, "opencode.json"), JSON.stringify(config));
      const journal = openCodeJournal(store)!;
      const { id } = journal.byPeer(peerId)!;
      const prepare = () => invoke("prepare-protocol", file, root, String(peerId), String(process.pid));
      await assert.rejects(prepare());
      finished = true;
      await router.sync();
      await worker.flush();
      assert.equal((await invoke("inspect", file, root, String(peerId))).lastObservedIdle, true);
      const saved = journal.boundary(id);
      assert.deepEqual(saved.observed.filter(m => !m.settled), [{ id: "msg_prev" }]);
      const rewrite = (state: typeof saved) => store["db"].prepare(
        "UPDATE opencode_sessions SET boundary=? WHERE binding_id=?").run(JSON.stringify(state), id);
      // A new gap and a changed prefix must both stop the upgrade before writing.
      rewrite({ ...saved, observed: [...saved.observed, { id: "msg_pending" }] });
      await assert.rejects(prepare());
      rewrite({ ...saved, fingerprint: "a".repeat(64) });
      await assert.rejects(prepare());
      assert.ok(!(await readdir(root)).includes("protocol-13"));
      rewrite(saved);
      const prepared = await prepare();
      assert.equal(prepared.registrations, 1);
      assert.equal(prepared.selected, false);
      assert.deepEqual(journal.boundary(id), saved);
    }
    alone = false;
    await send("Нельзя");
    assert.deepEqual(calls, [original, "Уточнение в тот же ход"]);
    assert.equal(fetch.mock.callCount(), files ? 1 : 0);
    assert.deepEqual(received, files ? ["data:application/pdf;base64," + Buffer.from(pdf).toString("base64")] : []);
    assert.deepEqual(picked, model ? ["v2", "v2"] : ["v1", "v1"]);
    assert.equal(sent.filter(m => /Подтверждена модель qa\/v2/u.test(m.text)).length, model ? 1 : 0);
    assert.deepEqual(sent.filter(m => m.text.includes("Проверяю")).map(m => m.text),
      ["OpenCode · ход работы\n\nПроверяю 1", "OpenCode · ход работы\n\nПроверяю 2"]);
    assert.ok(!sent.some(m => m.text.includes("not public")));
    assert.deepEqual(sent.filter(m => m.text.startsWith("Ответ ")).map(m => [m.peerId, m.text]),
      [[peerId, "Ответ 1"], [peerId, "Ответ 2"]]);
    assert.ok(!JSON.stringify(sent).includes("test-fixture"));
    if (existing) {
      assert.equal(openCodeJournal(store)!.boundary(openCodeJournal(store)!.bindings()[0]!.id).ids.length, 4);
      // A directory with the old name is not the one the operator approved.
      const backup = repo + "-previous";
      assert.equal(path.dirname(backup), realpathSync.native(tmpdir()));
      await rename(repo, backup);
      await mkdir(repo);
      assert.equal(pipe.pilot.authorized!(), false);
    } else await assert.rejects(client.submit(prepareText("/stop", selection)));
    assert.equal(calls.length, 2);
    await invoke("stop", root);
    if (renewal) {
      const report = await invoke("inspect", file, root, String(peerId));
      assert.equal(report.operations.recorded, 2);
      assert.equal(report.operations.inconsistent, 0);
      assert.equal(report.operations.unresolved, 0);
      if (mode === "renewal") {
        const staged = path.join(root, "stage.json");
        const header = JSON.parse(await readFile(staged, "utf8"));
        assert.equal(header.expires, null);
        await writeFile(staged, JSON.stringify({ ...header, protocol: "vkodex.opencode/12" }));
        assert.deepEqual(await invoke("inspect", file, root, String(peerId)), report);
      }
    }
    assert.equal(pipe.pilot.authorized!(), false);
  });

function projectHost(t: import("node:test").TestContext) {
  const child = fork(path.resolve("test/helpers/opencode-project-host.mjs"), [], {
    execArgv: [], env: { SystemRoot: process.env.SystemRoot },
    stdio: ["ignore", "ignore", "ignore", "ipc"], windowsHide: true,
  } as ForkOptions);
  const exited = once(child, "exit");
  const stop = async () => { if (child.connected) child.disconnect(); await exited; };
  t.after(stop);
  return { pid: child.pid!, stop, async load(stage: object) {
    const message = once(child, "message");
    child.send(stage);
    return Promise.race([message.then(([value]) => value), exited.then(() => "host exited")]);
  } };
}
async function ready(pipe: Pick<Awaited<ReturnType<typeof openPilot>>, "pilot">) {
  for (let i = 0; i < 250 && !pipe.pilot.connection(); i++) await delay(100);
  const connection = pipe.pilot.connection();
  assert.ok(connection);
  return connection;
}

test("a never-loaded project can keep one completed witness across the first Desktop restart",
  { skip: process.platform !== "win32", timeout: 90_000 }, async t => {
    // Node runs after hooks in registration order. On Windows the relay
    // holds its working directory until the host disposes it.
    const first = projectHost(t);
    const fresh = projectHost(t);
    const tmp = await mkdtemp(path.join(realpathSync.native(tmpdir()), "vkoc-first-start-"));
    t.after(() => rm(tmp, { recursive: true, force: true, maxRetries: 5 }));
    const project = await mkdtemp(path.join(tmp, "git-"));
    const next = await mkdtemp(path.join(tmp, "next-"));
    const config = path.join(project, "opencode.json");
    const projectID = "b".repeat(40);
    const stage = await invoke("prepare-project", tmp, String(first.pid), String(process.pid),
      project, projectID, "ses_Restart", "msg_original,msg_cancelled");
    const prepare = () => invoke("prepare-project-restart", next, stage.root);
    await writeFile(config, await readFile(stage.config));
    await assert.rejects(prepare());
    await invoke("stop", stage.root);
    const marker = path.join(stage.root, "detected");
    await writeFile(marker, "seen");
    await assert.rejects(prepare());
    await rm(marker);
    const pending = await prepare();
    assert.equal(pending.prompt, stage.prompt);
    assert.equal(pending.answer, stage.answer);
    assert.equal(pending.project, project);
    assert.notEqual(pending.root, stage.root);
    const arm = (command = "arm-project") => invoke(command, pending.root, String(fresh.pid), String(process.pid));
    await assert.rejects(arm());
    await first.stop();
    await assert.rejects(arm());
    await writeFile(config, await readFile(pending.config));
    await assert.rejects(arm("arm-renewal"));
    assert.equal(await fresh.load({ ...pending, projectID }), true);
    assert.equal((await arm()).host, fresh.pid);
    await assert.rejects(arm());
    for (let i = 0; i < 60 && !(await readdir(pending.root)).includes("detected"); i++) await delay(100);
    assert.ok(!(await readdir(pending.root)).includes("private"));
    const pair = await invoke("pair-owner-model", pending.root, String(peerId), "ses_Restart", "build", "qa", "v1", "42", "101", "v1,v2");
    const link = await openPilot(pair.pairing);
    try {
      assert.deepEqual((await (await ready(link)).attach()).ids, ["msg_original", "msg_cancelled", "msg_a", "msg_b"]);
    } finally { await link.close(); }
  });

test("a renewed project keeps its history and linked child across model, creation and input upgrades",
  { skip: process.platform !== "win32", timeout: 240_000 }, async t => {
    const parent = realpathSync.native(tmpdir());
    const before = projectHost(t);
    const prior = await invoke("prepare", parent, String(before.pid), String(process.pid));
    const target = { sessionID: "ses_Restart", projectID: "global", directory: prior.project, version: "1.18.21" };
    assert.equal(await before.load(prior), true);
    const first = await invoke("pair-owner", prior.root, String(peerId), target.sessionID, "build", "qa", "v1", "42", "101");
    const previous = await openPilot(first.pairing);
    t.after(() => previous.close());
    const boundary = await (await ready(previous)).attach();
    assert.deepEqual(boundary.ids, ["msg_a", "msg_b"]);
    await previous.close();
    // Keep the checkpoint from the original host and simulate a legacy expiry.
    const file = (name: string) => path.join(prior.root, name);
    const old = JSON.parse(await readFile(file("stage.json"), "utf8"));
    old.expires = Date.now() - 10_000;
    old.protocol = "vkodex.opencode/8";
    const tag = await readFile(file("detected"), "utf8");
    const approval = file("approval-" + tag + ".json");
    const pin = JSON.parse(await readFile(approval, "utf8"));
    await writeFile(file("stage.json"), JSON.stringify(old));
    await writeFile(approval, JSON.stringify({ ...pin, expires: old.expires }));
    const prepare = async () => invoke("prepare-renewal", await mkdtemp(path.join(parent, "next-start-")),
      String(before.pid), String(process.pid), prior.root, String(peerId), "--next-start");
    const stage = await prepare();
    const revoked = await prepare();
    const candidate = (name: string) => path.join(stage.root, name);
    await writeFile(path.join(prior.project, "opencode.json"), await readFile(stage.config));
    assert.equal(stage.expires, null);
    const arm = (pid: number, app = process.pid, root = stage.root) =>
      invoke("arm-renewal", root, String(pid), String(app));
    assert.equal((await readdir(stage.root)).includes("stage.json"), false);
    await assert.rejects(arm(before.pid));
    const replacement = projectHost(t);
    assert.equal(await replacement.load(stage), true);
    await assert.rejects(arm(replacement.pid));
    await before.stop();
    await assert.rejects(arm(replacement.pid, process.ppid));
    const config = path.join(prior.project, "opencode.json");
    await writeFile(config, await readFile(revoked.config));
    await assert.rejects(arm(replacement.pid));
    await invoke("stop", revoked.root);
    await assert.rejects(arm(replacement.pid, process.pid, revoked.root));
    await writeFile(config, await readFile(stage.config));
    await assert.rejects(invoke("arm-project", stage.root, String(replacement.pid), String(process.pid)));
    for (const name of ["detected", "stage.json", "private"]) assert.ok(!(await readdir(stage.root)).includes(name));
    const result = await arm(replacement.pid);
    assert.equal(result.host, replacement.pid);
    assert.equal(result.app, process.pid);
    await assert.rejects(arm(replacement.pid));
    for (let i = 0; i < 50 && !(await readdir(stage.root)).includes("detected"); i++) await delay(100);
    assert.match(await readFile(candidate("detected"), "utf8"), /^[a-f0-9-]{36}$/u);
    assert.ok(!(await readdir(stage.root)).includes("private"));
    const data = file("bridge-data");
    prepareProviderDataDirectory(data);
    const db = path.join(data, "vkodex.sqlite");
    const store = new BridgeStore(db, { applications: [openCodeStorage(true)] });
    try {
      openCodeJournal(store)!.scopeToCatalog(() => true);
      const binding = openCodeJournal(store)!.bind({ source: old.source, target, peerId, ownerText: true,
        owner: access.ownerId, group: access.groupId, floor: 1, boundary });
      store.setValue("oc-state:" + binding.id, { state: "idle" });
    } finally { store.close(); }
    await writeFile(file("proof.json"), "[]", { flag: "wx" });
    const { pairing } = await invoke("pair-renewal", stage.root, String(peerId), prior.root, db, file("proof.json"));
    const activation = await readFile(candidate("detected"), "utf8");
    const approved = pilotPin.parse(JSON.parse(await readFile(candidate("approval-" + activation + ".json"), "utf8")));
    const digest = pinHash(approved);
    await assert.rejects(verifyModelSource(pairing, digest, crypto.randomUUID(), replacement.pid));
    await assert.rejects(verifyModelSource(pairing, pinHash({ ...approved, pid: 1 }), activation, replacement.pid));
    await verifyModelSource(pairing, digest, activation, replacement.pid);
    const pipe = await openPilot(pairing);
    t.after(() => pipe.close());
    const active = await ready(pipe);
    assert.deepEqual(await active.attach(boundary), boundary);
    await replacement.stop();
    const reloaded = projectHost(t);
    assert.equal(await reloaded.load(stage), true);
    for (let i = 0; i < 60 && pipe.pilot.connection() === active; i++) await delay(100);
    const resumed = await ready(pipe);
    assert.notEqual(active.epoch, resumed.epoch);
    await verifyModelSource(pairing, digest, activation, reloaded.pid);
    assert.deepEqual(await resumed.attach(boundary), boundary);
    const renewed = new BridgeStore(db, { applications: [openCodeStorage(true)] });
    try {
      const journal = openCodeJournal(renewed)!;
      journal.scopeToCatalog(() => true);
      journal.renew(journal.byPeer(peerId)!, pipe.pilot.renewal!, 10);
    } finally { renewed.close(); }
    const parent2 = await mkdtemp(path.join(parent, "models-"));
    const args = [stage.root, String(peerId), db, "qa", "v1,v2"];
    const upgraded = await invoke("prepare-models", parent2, String(reloaded.pid), String(process.pid), ...args);
    assert.equal(await readFile(config, "utf8"), await readFile(stage.config, "utf8"));
    assert.equal(pipe.pilot.connection(), resumed);
    assert.equal(pipe.pilot.control!.state().enabled, true);
    await reloaded.stop();
    pipe.close();
    await writeFile(config, await readFile(upgraded.config));
    const newHost = projectHost(t);
    assert.equal(await newHost.load(upgraded), true);
    await arm(newHost.pid, process.pid, upgraded.root);
    for (let i = 0; i < 50 && !(await readdir(upgraded.root)).includes("detected"); i++) await delay(100);
    await assert.rejects(invoke("pair-models", upgraded.root, ...args.slice(0, -1), "v1,other"));
    const both = [stage.config, upgraded.config];
    await writeFile(config, JSON.stringify({ plugin: (await Promise.all(both.map(async p =>
      JSON.parse(await readFile(p, "utf8")).plugin[0]))) }));
    await assert.rejects(invoke("pair-models", upgraded.root, ...args));
    await writeFile(config, await readFile(upgraded.config));
    assert.ok(!(await readdir(upgraded.root)).includes("private"));
    const upgrade = await invoke("pair-models", upgraded.root, ...args);
    assert.equal(upgrade.enabled, false);
    const apply = () => invoke("activate-models", upgraded.root, ...args);
    const lease = acquireRuntimeLease(data);
    try { await assert.rejects(apply()); } finally { lease.close(); }
    const noCatalog = path.join(prior.project, "no-catalog");
    await writeFile(noCatalog, "offline");
    await assert.rejects(apply());
    const refused = await openPilot(upgrade.pairing);
    try { assert.equal(refused.pilot.control!.state().enabled, false); } finally { refused.close(); }
    const assertBinding = (enabled: boolean) => {
      const check = new BridgeStore(db, { applications: [openCodeStorage(true)] });
      try {
        const journal = openCodeJournal(check)!;
        journal.scopeToCatalog(() => true);
        const binding = journal.byPeer(peerId)!;
        assert.equal(binding.id, approved.renewal!.bindingId);
        assert.deepEqual(binding.models?.ids, enabled ? ["v1", "v2"] : undefined);
        assert.equal(binding.permissionRevision ?? 0, enabled ? 1 : 0);
        assert.deepEqual(journal.boundary(binding.id), boundary);
        assert.equal(journal.window(binding)?.tag, digest);
        assert.equal(check.getValue("vk-inbound-cursor:" + peerId), 10);
      } finally { check.close(); }
    };
    assertBinding(false);
    await writeFile(noCatalog, "online");
    assert.deepEqual(await apply(), { enabled: true, revision: 1, modelCount: 2 });
    await assert.rejects(apply());
    assertBinding(true);
    const nextPipe = await openPilot(upgrade.pairing);
    t.after(() => nextPipe.close());
    assert.equal(nextPipe.pilot.renewal?.textWindow, digest);
    assert.equal(nextPipe.pilot.renewal?.bindingId, approved.renewal!.bindingId);
    assert.equal(nextPipe.pilot.control!.state().enabled, true);
    const modelClient = await ready(nextPipe);
    assert.deepEqual(await modelClient.attach(boundary), boundary);
    assert.deepEqual((await modelClient.read(undefined, true)).models?.ids, ["v1", "v2"]);
    assert.equal(await readFile(candidate("detected"), "utf8"), activation);
    await assert.rejects(invoke("pair-models", upgraded.root, ...args));
    assert.equal(nextPipe.pilot.connection(), modelClient);

    const createArgs = [upgraded.root, String(peerId), db];
    const inspect = (id: number) => invoke("inspect-creation", db, upgraded.root, String(peerId), String(id));
    // Registration follows the executable pair across Desktop restarts.
    // Windows may have recycled an exited host PID for another Node child.
    // Hold a known different executable alive throughout the refusal check.
    const executable = path.join(process.env.SystemRoot!, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
    const foreign = spawn(executable, ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", "[void][Console]::ReadLine()"],
      { windowsHide: true, stdio: ["pipe", "ignore", "ignore"] });
    await once(foreign, "spawn");
    const exited = once(foreign, "exit");
    try {
      const other = await inspectPilotHost(foreign.pid!);
      const actual = await inspectPilotHost(newHost.pid);
      assert.equal(other.app.pid, actual.app.pid);
      assert.notEqual(other.programs.host, actual.programs.host);
      await assert.rejects(inspect(foreign.pid!), /OpenCode pilot refused/u);
      assert.equal(foreign.exitCode, null);
    } finally {
      foreign.stdin.end();
      assert.deepEqual(await exited, [0, null]);
    }
    const report = await inspect(newHost.pid);
    assert.equal(report.createSession, true);
    assert.equal(report.modelCount, 2);
    assertBinding(true);
    const parent3 = await mkdtemp(path.join(parent, "creation-"));
    const staged = await invoke("prepare-creation", parent3, String(newHost.pid), String(process.pid), ...createArgs);
    assert.equal(nextPipe.pilot.connection(), modelClient);
    await newHost.stop();
    nextPipe.close();
    await writeFile(config, await readFile(staged.config));
    const auto = projectHost(t);
    assert.equal(await auto.load({ ...staged, privateCreation: false }), true);
    await arm(auto.pid, process.pid, staged.root);
    for (let i = 0; i < 50 && !(await readdir(staged.root)).includes("detected"); i++) await delay(100);
    const registration = await invoke("pair-creation", staged.root, ...createArgs);
    assert.equal(registration.enabled, false);
    const enable = () => invoke("activate-creation", staged.root, ...createArgs);
    await assert.rejects(enable());
    const blocked = await openPilot(registration.pairing);
    try { assert.equal(blocked.pilot.control!.state().enabled, false); } finally { blocked.close(); }
    assertBinding(true);
    assert.equal(await auto.load({ privateCreation: true }), true);
    const held = acquireRuntimeLease(data);
    try { await assert.rejects(enable()); } finally { held.close(); }
    assert.deepEqual(await enable(), { enabled: true, revision: 1, modelCount: 2, createSession: true });
    await assert.rejects(enable());
    assertBinding(true);
    const lastPipe = await openPilot(registration.pairing);
    t.after(() => lastPipe.close());
    assert.equal(lastPipe.pilot.renewal?.textWindow, digest);
    const lastClient = await ready(lastPipe);
    assert.ok(lastClient.createSession);
    assert.deepEqual(await lastClient.attach(boundary), boundary);
    assert.deepEqual((await lastClient.read(undefined, true)).models?.ids, ["v1", "v2"]);

    const projectToken = await readFile(path.join(staged.root, "detected"), "utf8");
    const projectPin = pilotPin.parse(JSON.parse(await readFile(path.join(staged.root, "approval-" + projectToken + ".json"), "utf8")));
    const inventory = () => verifyProtocolSource(staged.root, pinHash(projectPin), projectToken, auto.pid);
    const beforeChild = await inventory();
    assert.equal(beforeChild.registrations.length, 1);
    await beforeChild.recheckRegistrations();

    // The project now owns a separately approved, text-only chat.
    const book = new BridgeStore(db, { applications: [openCodeStorage(true)] });
    const history = new CreationJournal(book, access, target);
    const ticket = history.reserve(null, crypto.randomUUID(), Date.now());
    const second = { ...target, sessionID: "ses_Child" };
    const inputs = JSON.stringify({ files: true, compact: true });
    const inspectInputs = (scope: string) => invoke("inspect-inputs", db, staged.root, String(peerId), String(auto.pid), scope);
    try {
      await assert.rejects(inspectInputs(inputs));
      history.finish(ticket, { state: "created", sessionID: second.sessionID });
    } finally { book.close(); }
    await writeFile(path.join(prior.project, "created.json"), JSON.stringify({ ...target, id: second.sessionID,
      title: creationTitle(ticket.ticket), time: { created: ticket.ticket.at } }));
    const child = await invoke("pair-created", staged.root, String(peerId), db, ticket.ticket.id, String(peerId + 1), String(auto.pid));
    await assert.rejects(beforeChild.recheckRegistrations(), /Changed OpenCode protocol registrations/u);
    const withChild = await inventory();
    assert.equal(withChild.registrations.length, 2);
    await withChild.recheckRegistrations();
    await assert.rejects(inspectInputs(inputs));
    const childPipe = await openPilot(child.pairing);
    const saved = await (async () => {
      try { return await (await ready(childPipe)).attach(); }
      finally { childPipe.close(); }
    })();
    const childStore = new BridgeStore(db, { applications: [openCodeStorage(true)] });
    const source = ticket.ticket.id;
    const childId = (() => {
      try {
        const journal = openCodeJournal(childStore)!;
        journal.scopeToCatalog(() => true);
        const { id } = journal.bind({ target: second, owner: access.ownerId, group: access.groupId, source,
          ownerText: true, peerId: peerId + 1, boundary: saved, floor: 2 });
        childStore.setValue("oc-creation:" + id, source);
        childStore.setValue("oc-state:" + id, { state: "idle" });
        return id;
      } finally { childStore.close(); }
    })();
    await assert.rejects(inspectInputs("{}"));
    await assert.rejects(inspectInputs('{"createSession":true}'));
    const reportInputs = await inspectInputs(inputs);
    assert.equal(reportInputs.children.length, 1);
    assert.equal(reportInputs.children[0].checkpoint, checkpointDigest(saved));
    const accessArgs = [staged.root, String(peerId), db, inputs];
    const rotation = await invoke("prepare-inputs", await mkdtemp(path.join(parent, "inputs-")),
      String(auto.pid), String(process.pid), ...accessArgs);
    await auto.stop();
    lastPipe.close();
    await writeFile(config, await readFile(rotation.config));
    const current = projectHost(t);
    assert.equal(await current.load({ ...rotation, privateCreation: true }), true);
    await arm(current.pid, process.pid, rotation.root);
    for (let i = 0; i < 50 && !(await readdir(rotation.root)).includes("detected"); i++) await delay(100);
    await assert.rejects(invoke("pair-inputs", rotation.root, ...accessArgs.slice(0, -1), '{"files":true}'));
    const paired = await invoke("pair-inputs", rotation.root, ...accessArgs);
    assert.equal(paired.enabled, false);
    const activate = () => invoke("activate-inputs", rotation.root, ...accessArgs);
    const issued = await activate();
    assert.deepEqual(issued, { enabled: true, revision: 2, modelCount: 2, inputs: JSON.parse(inputs) });
    await assert.rejects(activate());
    const set = await openPilotSet([paired.pairing]);
    t.after(() => set.close());
    assert.equal(set.unavailable, 0);
    assert.equal(set.pilots.length, 2);
    const [p, sub] = set.pilots;
    assert.equal(p!.renewal?.textWindow, digest);
    assert.equal(p!.ownerText?.files, true);
    assert.equal(p!.ownerText?.createSession, true);
    assert.equal(sub!.source, source);
    assert.deepEqual(sub!.ownerText, { ...access, peerId: peerId + 1, source });
    const rootLink = await ready({ pilot: p! });
    assert.deepEqual(await rootLink.attach(boundary, undefined, boundary.ids.length), boundary);
    assert.ok((await rootLink.read(undefined, true)).compact);
    assert.deepEqual(await (await ready({ pilot: sub! })).attach(saved), saved);
    const after = new BridgeStore(db, { applications: [openCodeStorage(true)] });
    try {
      const journal = openCodeJournal(after)!;
      journal.scopeToCatalog(() => true);
      assert.equal(journal.byPeer(peerId)!.permissionRevision, 2);
      assert.equal(journal.byPeer(peerId + 1)!.id, childId);
      assert.deepEqual(journal.boundary(childId), saved);
      assert.equal(after.getValue("vk-inbound-cursor:" + peerId), 10);
    } finally { after.close(); }
  });

test("owner pairing survives a Desktop PID change and either startup order without reapproval",
  { skip: process.platform !== "win32", timeout: 110_000 }, async t => {
    const a = projectHost(t);
    const stage = await invoke("prepare", realpathSync.native(tmpdir()), String(a.pid), String(process.pid));
    assert.equal(await a.load(stage), true);
    const { pairing } = await invoke("pair-owner", stage.root, String(peerId), "ses_Restart", "build", "qa", "v1", "42", "101");
    const first = await openPilot(pairing);
    t.after(() => first.close());
    const original = await ready(first);
    const checkpoint = await original.attach();
    assert.deepEqual(checkpoint.ids, ["msg_a", "msg_b"]);
    await a.stop();
    first.close();
    await assert.rejects(original.read());
    const second = await openPilot(pairing);
    t.after(() => second.close());
    assert.equal(second.pilot.connection(), undefined);
    const b = projectHost(t);
    assert.notEqual(b.pid, a.pid);
    assert.equal(await b.load(stage), true);
    const next = await ready(second);
    assert.notEqual(next.epoch, original.epoch);
    assert.deepEqual(await next.attach(checkpoint), checkpoint);
    second.close();
    await delay(500);
    const third = await openPilot(pairing);
    t.after(() => third.close());
    const returned = await ready(third);
    assert.notEqual(returned.epoch, next.epoch);
    assert.deepEqual(await returned.attach(checkpoint), checkpoint);
    const control = third.pilot.control!;
    const live = control.state();
    assert.equal(live.enabled, true);
    const competing = projectHost(t);
    assert.equal(await competing.load(stage), true);
    for (let i = 0; i < 150 && !third.pilot.conflicting!(); i++) await delay(100);
    assert.equal(third.pilot.conflicting!(), true);
    assert.equal(third.pilot.connection(), undefined);
    await competing.stop();
    assert.equal(third.pilot.conflicting!(), true);
    control.set(live.revision, false);
    assert.equal(third.pilot.connection(), undefined);
    await assert.rejects(returned.read());
    const disabled = control.state();
    assert.equal(disabled.enabled, false);
    assert.notEqual(live.revision, disabled.revision);
    assert.throws(() => control.set(live.revision, true));
    await b.stop();
    third.close();
    const suspended = await openPilot(pairing);
    t.after(() => suspended.close());
    assert.deepEqual(suspended.pilot.control!.state(), disabled);
    const c = projectHost(t);
    assert.equal(await c.load(stage), true);
    await delay(2000);
    assert.equal(suspended.pilot.connection(), undefined);
    suspended.pilot.control!.set(disabled.revision, true);
    const resumed = await ready(suspended);
    assert.deepEqual(await resumed.attach(checkpoint), checkpoint);
    assert.notEqual(resumed.epoch, returned.epoch);
    await invoke("stop", stage.root);
    assert.equal(suspended.pilot.authorized?.(), false);
    await c.stop();
    await assert.rejects(openPilot(pairing));
    const d = projectHost(t);
    assert.equal(await d.load(stage), false);
  });

test("a protocol-only update retains the permanent approval, checkpoint and stop marker",
  { skip: process.platform !== "win32", timeout: 140_000 }, async t => {
    const parent = await mkdtemp(path.join(realpathSync.native(tmpdir()), "vk-oc-upgrade-"));
    const a = projectHost(t);
    const stage = await invoke("prepare", parent, String(a.pid), String(process.pid));
    const file = (name: string) => path.join(stage.root, name);
    const target = { sessionID: "ses_Restart", projectID: "global", directory: stage.project, version: "1.18.21" };
    const config = path.join(stage.project, "opencode.json");
    const original = await readFile(config, "utf8");
    assert.equal(await a.load(stage), true);
    const args = [stage.root, String(peerId), target.sessionID, "build", "qa", "v1", "42", "101"];
    const { pairing } = await invoke("pair-owner", ...args);
    const first = await openPilot(pairing);
    t.after(() => first.close());
    const boundary = await (await ready(first)).attach();
    const activation = await readFile(file("detected"), "utf8");
    const grant = file("approval-" + activation + ".json");
    const oldGrant = await readFile(grant, "utf8");
    const control = first.pilot.control!;
    const data = file("bridge-data");
    prepareProviderDataDirectory(data);
    const db = path.join(data, "vkodex.sqlite");
    const legacy = { ...JSON.parse(await readFile(file("stage.json"), "utf8")), protocol: "vkodex.opencode/12" };
    const store = new BridgeStore(db, { applications: [openCodeStorage(true)] });
    t.after(() => store.close());
    const journal = openCodeJournal(store)!;
    journal.scopeToCatalog(() => true);
    const binding = journal.bind({ source: legacy.source, target, peerId, ownerText: true,
      owner: access.ownerId, group: access.groupId, floor: 1, boundary });
    const prepare = () => invoke("prepare-protocol", db, stage.root, String(peerId), String(a.pid));
    const verify = (pid: number) => invoke("check-protocol", db, stage.root, String(peerId), String(pid));
    store.setValue("oc-state:" + binding.id, { state: "idle" });
    // The initial registration fixture already uses the current wire version.
    await assert.rejects(prepare());
    await writeFile(file("stage.json"), JSON.stringify(legacy));
    control.set(control.state().revision, false);
    await assert.rejects(prepare());
    assert.equal(control.state().enabled, false);
    control.set(control.state().revision, true);
    const unchanged = control.state();
    store.setValue("oc-state:" + binding.id, { state: "running" });
    await assert.rejects(prepare());
    store.setValue("oc-state:" + binding.id, { state: "idle" });
    assert.equal((await readdir(stage.root)).includes("protocol-13"), false);
    const result = await prepare();
    assert.equal(result.previous, JSON.parse(original).plugin[0]);
    assert.equal(result.registrations, 1);
    assert.equal(result.selected, false);
    assert.notEqual(result.plugin, result.previous);
    assert.deepEqual(await prepare(), result);
    assert.equal(await readFile(config, "utf8"), original);
    await assert.rejects(verify(a.pid));
    await writeFile(config, JSON.stringify({ plugin: [result.plugin, [result.previous, {}]] }));
    await assert.rejects(verify(a.pid));
    await writeFile(config, JSON.stringify({ plugin: [result.plugin] }));
    assert.deepEqual(await verify(a.pid), { ...result, selected: true });
    await a.stop();
    first.close();
    const next = projectHost(t);
    assert.equal(await next.load(stage), true);
    const second = await openPilot(pairing);
    t.after(() => second.close());
    assert.deepEqual(await (await ready(second)).attach(boundary), boundary);
    assert.deepEqual(second.pilot.control!.state(), unchanged);
    assert.deepEqual(await verify(next.pid), { ...result, selected: true });
    assert.equal(await readFile(grant, "utf8"), oldGrant);
    assert.equal(await readFile(file("detected"), "utf8"), activation);
    assert.deepEqual(JSON.parse(await readFile(file("stage.json"), "utf8")), legacy);
    assert.equal(journal.byPeer(peerId)?.id, binding.id);
    assert.equal((await invoke("stop", stage.root)).requested, "stop");
    await assert.rejects(verify(next.pid));
    assert.equal(second.pilot.authorized!(), false);
    await next.stop();
    second.close();
    store.close();
    await rm(parent, { recursive: true, maxRetries: 3 });
  });

test("an incompatible project plugin stays closed for pairing but the operator can still revoke it",
  { skip: process.platform !== "win32", timeout: 30_000 }, async () => {
    const { root } = await invoke("prepare", realpathSync.native(tmpdir()), String(process.pid), String(process.ppid));
    const file = path.join(root, "stage.json");
    const header = JSON.parse(await readFile(file, "utf8"));
    header.protocol = "vkodex.opencode/8";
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
