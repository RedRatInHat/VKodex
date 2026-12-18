import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { readdir, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { realpathSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { openPilot } from "../src/opencode/pipe.js";
import type { PluginHost } from "../src/opencode/pilot.js";

const invoke = async (...args: string[]) => {
  const result = await promisify(execFile)(process.execPath, ["scripts/opencode-pilot.mjs", ...args],
    { windowsHide: true, timeout: 30_000 });
  return JSON.parse(result.stdout);
};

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
    let calls = 0;
    const projectID = "global";
    const host: PluginHost = { project: { id: projectID }, directory: project, client: { session: {
      get: async () => {
        calls++;
        return { data: { directory: project, id: sessionID, projectID, version: "1.18.21" } };
      },
      messages: async () => ({ data: [
        { info: { id: "msg_a", sessionID, role: "user", model: { providerID: "provider", modelID: "model" }, agent: "build" },
          parts: [{ id: "prt_a", type: "text", messageID: "msg_a", sessionID, text: prompt }] },
        { info: { id: "msg_b", sessionID, role: "assistant", parentID: "msg_a", finish: "stop", time: { completed: 1 } },
          parts: [{ id: "prt_b", type: "text", messageID: "msg_b", sessionID, text: answer, time: { end: 1 } }] },
      ] }),
      status: async () => ({ data: {} }),
      promptAsync: async () => { assert.fail("No write expected"); },
    } } };
    assert.deepEqual(await mod.VKodexPilot({ ...host, directory: path.dirname(project) }), {});
    const plugin = await mod.VKodexPilot(host);
    t.after(async () => { await plugin.dispose(); });
    assert.equal(calls, 0);
    await assert.rejects(invoke(...args, "msg_1,msg_1"));
    const { pairing, inputs } = await invoke(...args);
    assert.ok(pathToFileURL(pairing).href.startsWith(pathToFileURL(root + path.sep).href));
    const pipe = await openPilot(pairing);
    t.after(() => pipe.close());
    for (let i = 0; i < 200 && !pipe.pilot.connection(); i++) await delay(100);
    const client = pipe.pilot.connection();
    assert.ok(client);
    assert.equal(calls, 0);
    assert.deepEqual((await client.attach()).ids, ["msg_a", "msg_b"]);
    assert.equal(calls, 2);
    assert.equal(pipe.pilot.permitsInput!(inputs[0]), true);
    assert.equal(pipe.pilot.permitsInput!("anything else"), false);
    await assert.rejects(invoke(...args));
    await invoke("stop", root);
    assert.equal(pipe.pilot.authorized?.(), false);
    await assert.rejects(openPilot(pairing));
    for (let i = 0; i < 50 && pipe.pilot.connection(); i++) await delay(100);
    assert.equal(pipe.pilot.connection(), undefined);
    await assert.rejects(invoke(...args));
    assert.equal(calls, 2);
  });
