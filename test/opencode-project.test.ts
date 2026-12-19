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
import { openPilot } from "../src/opencode/pipe.js";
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
