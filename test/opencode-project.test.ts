import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdir, mkdtemp, readdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { realpathSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { openPilot, openPilotSet } from "../src/opencode/pipe.js";
import { BridgeStore } from "../src/bridge/store.js";
import { openCodeJournal, openCodeStorage } from "../src/opencode/journal.js";
import { CreationJournal } from "../src/opencode/creation-journal.js";
import { prepareText } from "../src/opencode/session.js";
import { desktopPilot, relayDigest } from "../src/opencode/desktop-plugin.js";
import type { PluginHost } from "../src/opencode/pilot.js";

const invoke = async (...args: string[]) => {
  const result = await promisify(execFile)(process.execPath, ["scripts/opencode-pilot.mjs", ...args],
    { windowsHide: true, timeout: 30_000 });
  return JSON.parse(result.stdout);
};

test("the Desktop loader keeps trying past ten offline relays with a bounded delay and stops on dispose",
  { skip: process.platform !== "win32", timeout: 30_000 }, async t => {
    const root = await mkdtemp(path.join(realpathSync.native(tmpdir()), "oc-backoff-"));
    const dir = path.join(root, "runtime"), relay = path.join(dir, "relay.mjs");
    await mkdir(dir);
    await writeFile(path.join(dir, "package.json"), '{"type":"module"}');
    await writeFile(path.join(dir, "managed-worker-powershell-worker.js"), "// offline test");
    await writeFile(relay, 'import {appendFileSync} from "node:fs";' +
      'process.once("message", () => {appendFileSync("../tries", "x"); process.disconnect()});');
    const count = async () => (await readFile(path.join(root, "tries"), "utf8")).length;
    const realTimer = setTimeout;
    const next = () => new Promise<void>(resolve => realTimer(resolve, 60));
    const load = desktopPilot({ pairing: root, executable: process.execPath, relay, relaySha256: await relayDigest(relay),
      pin: { pid: process.pid, ppid: process.ppid, expires: null, texts: [],
        ownerText: { source: crypto.randomUUID(), ownerId: 42, groupId: 101, peerId: 2000000020 },
        target: { directory: root, sessionID: "ses_Offline", projectID: "global", version: "1.18.21" },
        witness: { prompt: "begin", answer: "ok", selection: { agent: "build", model: { providerID: "qa", modelID: "v1" } } } } });
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const hooks = await load({ project: { id: "global" }, directory: root,
      client: { session: new Proxy({} as PluginHost["client"]["session"], { get() { throw Error("Unexpected SDK call"); } }) } });
    assert.ok(hooks.dispose);
    t.after(hooks.dispose);
    for (let i = 0; i < 100; i++) {
      await next();
      if (await count().catch(() => 0) >= 17) break;
      t.mock.timers.tick(30_000);
    }
    assert.equal(await count(), 17);
    await hooks.dispose();
    t.mock.timers.tick(86_400_000);
    await next();
    assert.equal(await count(), 17);
  });

for (const extended of [false, true]) test(
  "one installed project relay connects an independently approved created chat without replacing the parent: " +
    (extended ? "model picker" : "text only"),
  { skip: process.platform !== "win32", timeout: 90_000 }, async t => {
    const temp = realpathSync.native(tmpdir());
    const pid = String(process.pid);
    const { root, project, prompt, answer } = await invoke("prepare", temp, pid, String(process.ppid));
    const config = JSON.parse(await readFile(path.join(project, "opencode.json"), "utf8"));
    const mod = await import(config.plugin[0]);
    const sessionID = "ses_Old", second = "ses_Fresh", projectID = "global";
    const selection = { model: { providerID: "qa", modelID: "small" }, agent: "build" };
    const models = { providerID: "qa", ids: ["small", "large"] };
    const scope = { directory: project, projectID, version: "1.18.21" };
    const sent: string[] = [];
    let created: { id: string; title: string; time: { created: number } } | undefined;
    const host: PluginHost = { directory: project, project: { id: projectID }, client: {
      provider: { list: async () => ({ data: { connected: ["qa"], all: [{ id: "qa",
        models: { small: { id: "small" }, large: { id: "large" } } }] } }) },
      session: {
      get: async ({ path }) => ({ data: path.id === sessionID ? { ...scope, id: sessionID } : created }),
      list: async () => ({ data: created ? [created] : [] }),
      create: async ({ body }) => {
        assert.equal(created, undefined);
        created = { ...scope, id: second, title: body.title, time: { created: Date.now() } };
        return { data: created };
      },
      messages: async ({ path }) => ({ data: path.id === second ? [] : [
        { info: { id: "msg_a", sessionID, role: "user", ...selection },
          parts: [{ id: "prt_a", type: "text", messageID: "msg_a", sessionID, text: prompt }] },
        { info: { id: "msg_b", sessionID, role: "assistant", parentID: "msg_a", finish: "stop", time: { completed: 1 } },
          parts: [{ id: "prt_b", type: "text", messageID: "msg_b", sessionID, text: answer, time: { end: 1 } }] },
      ] }),
      status: async () => ({ data: {} }),
      promptAsync: async ({ path, body }) => {
        assert.equal(body.model.modelID, extended ? "large" : "small");
        sent.push(path.id);
        return { response: { status: 204 } };
      },
    } } };
    const plugin = await mod.VKodexPilot(host);
    t.after(async () => plugin.dispose());
    plugin.config({ share: "disabled" });
    const peer = "2000000018";
    const parent = await invoke(extended ? "pair-owner-capabilities" : "pair-owner-create",
      root, peer, sessionID, "build", "qa", "small", "42", "101",
      ...(extended ? [JSON.stringify({ createSession: true, models })] : []));
    const connect = async (pilot: Awaited<ReturnType<typeof openPilot>>["pilot"]) => {
      for (let i = 0; i < 120 && !pilot.connection(); i++) await delay(100);
      const link = pilot.connection();
      assert.ok(link);
      return { pilot, link };
    };
    const first = await openPilot(parent.pairing);
    t.after(() => first.close());
    const old = await connect(first.pilot);
    const boundary = await old.link.attach();
    const file = path.join(root, "test.sqlite");
    const store = new BridgeStore(file, { applications: [openCodeStorage(true)] });
    t.after(() => store.close());
    const journal = openCodeJournal(store)!;
    journal.scopeToCatalog(() => true);
    const b = journal.bind({ owner: 42, group: 101, peerId: Number(peer), source: old.pilot.source,
      target: old.pilot.target, ownerText: true, floor: 1, boundary, ...(extended && { models }) });
    store.setValue("oc-state:" + b.id, { state: "idle", confirmed: Date.now() });
    const creation = new CreationJournal(store, { ownerId: 42, groupId: 101 }, b.target);
    const op = creation.reserve(null, crypto.randomUUID(), Date.now());
    const command = ["pair-created", root, peer, file, op.ticket.id, "2000000019", pid];
    await assert.rejects(invoke(...command));
    const result = await old.link.createSession!(op.ticket, "create");
    assert.deepEqual(result, { state: "created", sessionID: second });
    creation.finish(op, result);
    for (const invalid of [{ files: true }, { compact: true }, { createSession: true },
      { models: { ...models, ids: ["small", "other"] } }, { models: { ...models, providerID: "other" } }])
      await assert.rejects(invoke(...command, JSON.stringify(invalid)));
    const next = await invoke(...command, ...(extended ? [JSON.stringify({ models })] : []));
    assert.equal(next.bound, false);
    await assert.rejects(invoke(...command));
    first.close();
    const restart = await openPilotSet([parent.pairing]);
    t.after(() => restart.close());
    assert.equal(restart.unavailable, 0);
    assert.deepEqual(restart.pilots.map(p => p.target.sessionID), [sessionID, second]);
    const previous = await connect(restart.pilots[0]!);
    const fresh = await connect(restart.pilots[1]!);
    assert.equal(fresh.pilot.peerId, 2000000019);
    assert.deepEqual(await previous.link.attach(boundary), boundary);
    assert.equal((await fresh.link.attach()).created, true);
    const empty = await fresh.link.read([], extended);
    assert.equal(empty.count, 0);
    assert.deepEqual(empty.models?.ids, extended ? models.ids : undefined);
    if (extended) assert.match(empty.models!.after, /^empty-[a-f0-9]{64}$/u);
    assert.deepEqual(sent, []);
    const selected = extended ? { ...selection, model: { ...selection.model, modelID: "large" } } : selection;
    await fresh.link.submit(prepareText("new", selected), empty.models?.after);
    assert.deepEqual(sent, [second]);
    assert.equal((await previous.link.read()).count, 2);
    restart.close();
    if (extended) await assert.rejects(openPilot(next.pairing), /project approval/);
    const explicit = await openPilotSet(extended ? [parent.pairing] : [parent.pairing, next.pairing]);
    t.after(() => explicit.close());
    assert.equal(explicit.unavailable, 0);
    assert.equal(explicit.conflicts, 0);
    assert.deepEqual(explicit.pilots.map(p => p.target.sessionID), [sessionID, second]);
    await invoke("stop", path.dirname(next.pairing));
    assert.equal(explicit.pilots[1]!.authorized?.(), false);
    assert.equal(explicit.pilots[0]!.authorized?.(), true);
    explicit.close();
    const afterStop = await openPilotSet([parent.pairing]);
    t.after(() => afterStop.close());
    assert.deepEqual(afterStop.pilots.map(p => p.target.sessionID), [sessionID]);
    assert.equal(afterStop.unavailable, 0);
    assert.deepEqual(journal.bindings(), [b]);
    assert.deepEqual(await readdir(project), ["opencode.json"]);
  });

test("only the same live project loader remembers pending permissions across bridge restarts",
  { skip: process.platform !== "win32", timeout: 60_000 }, async t => {
    const { root, project, prompt, answer } = await invoke("prepare", realpathSync.native(tmpdir()),
      String(process.pid), String(process.ppid));
    const config = JSON.parse(await readFile(path.join(project, "opencode.json"), "utf8"));
    const mod = await import(config.plugin[0]);
    const sessionID = "ses_Wait", projectID = "global", messageID = "msg_tool", callID = "private-call";
    const selection = { agent: "build", model: { providerID: "qa", modelID: "small" } };
    const messages: unknown[] = [
      { info: { sessionID, id: "msg_a", role: "user", ...selection },
        parts: [{ id: "prt_a", sessionID, messageID: "msg_a", type: "text", text: prompt }] },
      { info: { sessionID, id: "msg_b", role: "assistant", parentID: "msg_a", finish: "stop", time: { completed: 1 } },
        parts: [{ id: "prt_b", sessionID, messageID: "msg_b", type: "text", text: answer, time: { end: 1 } }] },
    ];
    const host: PluginHost = { directory: project, project: { id: projectID }, client: { session: {
      get: async () => ({ data: { directory: project, id: sessionID, projectID, version: "1.18.21" } }),
      messages: async () => ({ data: messages }),
      status: async () => ({ data: messages.length > 2 ? { [sessionID]: { type: "busy" } } : {} }),
      promptAsync: async () => assert.fail("Reconnecting must never submit"),
    } } };
    const plugin = await mod.VKodexPilot(host);
    t.after(() => plugin.dispose());
    const { pairing } = await invoke("pair-owner", root, "2000000020", sessionID, "build", "qa", "small", "42", "101");
    const connect = async () => {
      const pipe = await openPilot(pairing);
      t.after(() => pipe.close());
      for (let i = 0; i < 100 && !pipe.pilot.connection(); i++) await delay(100);
      const link = pipe.pilot.connection();
      assert.ok(link);
      return { link, close: pipe.close };
    };
    const first = await connect();
    const saved = await first.link.attach();
    messages.push({ info: { sessionID, id: "msg_c", role: "user", ...selection },
      parts: [{ id: "prt_c", sessionID, messageID: "msg_c", type: "text", text: "manual" }] },
    { info: { sessionID, id: messageID, role: "assistant", parentID: "msg_c" },
      parts: [{ id: "prt_tool", sessionID, messageID, type: "tool", tool: "read", callID,
        state: { status: "running", input: {}, time: { start: 10 } } }] });
    const ask = (id: string, session = sessionID) => plugin.event({ event: { type: "permission.asked",
      properties: { sessionID: session, id, tool: { messageID, callID } } } });
    await ask("pending");
    assert.equal((await first.link.read()).status, "permission");
    first.close();
    const second = await connect();
    assert.notEqual(second.link.epoch, first.link.epoch);
    await second.link.attach(saved);
    assert.equal((await second.link.read()).status, "permission");
    second.close();
    await delay(400);
    await plugin.event({ event: { type: "permission.replied", properties: { sessionID, requestID: "pending" } } });
    await ask("pending");
    await ask("foreign", "ses_other");
    const third = await connect();
    await third.link.attach(saved);
    assert.equal((await third.link.read()).status, "busy");
    third.close();
    await delay(400);
    await ask("new");
    const fourth = await connect();
    await fourth.link.attach(saved);
    assert.equal((await fourth.link.read()).status, "permission");
    fourth.close();
    await plugin.dispose();
    const replacement = await mod.VKodexPilot(host);
    t.after(() => replacement.dispose());
    const fresh = await connect();
    await fresh.link.attach(saved);
    assert.equal((await fresh.link.read()).status, "unverified");
    assert.equal(await fresh.link.submit(prepareText("do not steer", selection)), "unverified");
  });

test("operator builds a separate project, waits for the exact control, pairs once and can stop without a turn",
  { skip: process.platform !== "win32", timeout: 90_000 }, async t => {
    await assert.rejects(invoke("prepare", process.cwd(), String(process.pid), String(process.ppid)));
    const { root, project, prompt, answer } = await invoke("prepare", realpathSync.native(tmpdir()), String(process.pid), String(process.ppid));
    assert.equal(path.dirname(root), realpathSync.native(tmpdir()));
    assert.equal(path.dirname(project), root);
    assert.deepEqual(await readdir(project), ["opencode.json"]);
    const config = JSON.parse(await readFile(path.join(project, "opencode.json"), "utf8"));
    assert.equal(config.plugin.length, 1);
    const mod = await import(config.plugin[0]);
    assert.deepEqual(Object.keys(mod), ["VKodexPilot"]);
    const sessionID = "ses_Check";
    const args = ["pair", root, "2000000019", sessionID, "build", "provider", "model"];
    await assert.rejects(invoke(...args));
    const calls: string[] = [];
    const projectID = "global";
    const host: PluginHost = { project: { id: projectID }, directory: project, client: { session: {
      get: async () => {
        calls.push("get");
        return { data: { directory: project, id: sessionID, projectID, version: "1.18.21" } };
      },
      messages: async () => {
        calls.push("messages");
        return { data: [
          { info: { id: "msg_a", sessionID, role: "user", model: { providerID: "provider", modelID: "model" }, agent: "build" },
            parts: [{ id: "prt_a", type: "text", messageID: "msg_a", sessionID, text: prompt }] },
          { info: { id: "msg_b", sessionID, role: "assistant", parentID: "msg_a", finish: "stop", time: { completed: 1 } },
            parts: [{ id: "prt_b", type: "text", messageID: "msg_b", sessionID, text: answer, time: { end: 1 } }] },
        ] };
      },
      status: async () => { calls.push("status"); return { data: {} }; },
      promptAsync: async () => { calls.push("prompt"); assert.fail("No write expected"); },
    } } };
    assert.deepEqual(await mod.VKodexPilot({ ...host, directory: path.dirname(project) }), {});
    const plugin = await mod.VKodexPilot(host);
    t.after(async () => { await plugin.dispose(); });
    assert.deepEqual(calls, []);
    await assert.rejects(invoke(...args, "msg_1,msg_1"));
    const { pairing, inputs } = await invoke(...args);
    assert.ok(pathToFileURL(pairing).href.startsWith(pathToFileURL(root + path.sep).href));
    const pipe = await openPilot(pairing);
    t.after(() => pipe.close());
    for (let i = 0; i < 200 && !pipe.pilot.connection(); i++) await delay(100);
    const client = pipe.pilot.connection();
    assert.ok(client);
    assert.deepEqual(calls, []);
    assert.deepEqual((await client.attach()).ids, ["msg_a", "msg_b"]);
    const sample = ["get", "messages", "status", "get"];
    assert.deepEqual(calls, [...sample, ...sample]);
    assert.equal(pipe.pilot.permitsInput!(inputs[0]), true);
    assert.equal(pipe.pilot.permitsInput!("anything else"), false);
    await assert.rejects(invoke(...args));
    await invoke("stop", root);
    assert.equal(pipe.pilot.authorized?.(), false);
    await assert.rejects(openPilot(pairing));
    for (let i = 0; i < 50 && pipe.pilot.connection(); i++) await delay(100);
    assert.equal(pipe.pilot.connection(), undefined);
    await assert.rejects(invoke(...args));
    assert.deepEqual(calls, [...sample, ...sample]);
  });
