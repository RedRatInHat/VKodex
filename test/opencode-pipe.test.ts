import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { realpathSync } from "node:fs";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { fork } from "node:child_process";
import { bindPilotChild } from "../src/opencode/pilot-ipc.js";
import { DefaultFilesystem } from "../src/desktop/managed-worker-private-state.js";
import { commission, openPilot } from "../src/opencode/pipe.js";
import { pinHash } from "../src/opencode/pilot.js";
import { prepareText, type TextInput } from "../src/opencode/session.js";
import { readWindowsProcessIdentityAsync } from "../src/desktop/windows-process-identity.js";

test("paired Windows pipe carries only a pinned session, wakes, closes, and reconnects with a fresh epoch",
  { skip: process.platform !== "win32", timeout: 60_000 }, async t => {
    const directory = join(realpathSync.native(tmpdir()), "pilot-" + randomUUID());
    const host = await readWindowsProcessIdentityAsync(process.pid);
    const app = await readWindowsProcessIdentityAsync(process.ppid);
    assert.ok(host && app);
    const sessionID = "ses_qa";
    const target = { projectID: "test", sessionID, version: "1.18.21", directory: process.cwd() };
    const selection = { agent: "build", model: { providerID: "test", modelID: "model" } };
    const pin = { pid: process.pid, ppid: process.ppid, target, expires: Date.now() + 120_000, texts: ["check"],
      witness: { prompt: "begin", answer: "ok", selection } };
    const config = { source: randomUUID(), peerId: 2_000_000_003, pin, host, app, replies: ["done"] };
    await commission(directory, config);
    await assert.rejects(commission(directory, config));
    const probe = async (names: string[]) => {
      const env: NodeJS.ProcessEnv = { SystemRoot: process.env.SystemRoot };
      for (const name of names) if (process.env[name]) env[name] = process.env[name];
      const child = fork(resolve("test/helpers/opencode-bad-pin.mjs"), [directory], {
        execArgv: [], stdio: ["ignore", "ignore", "ignore", "ipc"], windowsHide: true, env,
      } as import("node:child_process").ForkOptions);
      let result = "exited";
      child.once("message", value => { if (typeof value === "string") result = value; });
      const [code] = await once(child, "exit");
      return result === "exited" ? "helper-exit-" + String(code) : result;
    };
    const observed = await probe([]);
    if (observed !== "pin-rejected") {
      const host = ["COMPUTERNAME", "USERDOMAIN", "USERNAME", "LOGONSERVER"];
      const cpu = ["OS", "PROCESSOR_ARCHITECTURE", "PROCESSOR_IDENTIFIER", "NUMBER_OF_PROCESSORS"];
      const shell = ["ComSpec", "PATHEXT", "SystemDrive", "windir", "ProgramData", "ProgramFiles", "ProgramFiles(x86)"];
      for (const [name, vars] of Object.entries({ host, cpu, shell, all: [...host, ...cpu, ...shell, "USERPROFILE", "TEMP", "TMP", "APPDATA", "LOCALAPPDATA"] }))
        t.diagnostic(name + ": " + await probe(vars));
    }
    assert.equal(observed, "pin-rejected", "relay must reach its pin comparison");
    const pipe = await openPilot(directory);
    t.after(() => pipe.close());
    let wakes = 0;
    pipe.onChange(() => { wakes++; });
    const messages: unknown[] = [
      { info: { id: "msg_a", sessionID, role: "user", ...selection },
        parts: [{ id: "prt_a", messageID: "msg_a", sessionID, type: "text", text: "begin" }] },
      { info: { id: "msg_b", sessionID, role: "assistant", parentID: "msg_a", finish: "stop", time: { completed: 2 } },
        parts: [{ id: "prt_b", messageID: "msg_b", sessionID, type: "text", text: "ok", time: { end: 1 } }] },
    ];
    let sends = 0;
    const sdk = { directory: target.directory, project: { id: "test" }, client: { session: {
      get: async () => ({ data: { ...target, id: sessionID } }), status: async () => ({ data: {} }),
      messages: async () => ({ data: messages }),
      promptAsync: async ({ body }: { body: TextInput }) => {
        sends++;
        messages.push({ info: { ...selection, role: "user", id: body.messageID, sessionID },
          parts: [{ ...body.parts[0], messageID: body.messageID, sessionID }] });
        return { response: { status: 204 } };
      },
    } } };
    const start = (hash: string) => {
      const child = fork(resolve("dist/src/opencode/relay.js"), [directory, hash], {
        execArgv: [], stdio: ["ignore", "ignore", "ignore", "ipc"], windowsHide: true,
        env: { SystemRoot: process.env.SystemRoot },
      } as import("node:child_process").ForkOptions);
      const exited = once(child, "exit");
      const hooks = bindPilotChild(sdk, pin, child);
      t.after(() => hooks.dispose());
      return { hooks, exited };
    };
    const wrong = start(pinHash({ ...pin, target: { ...target, sessionID: "ses_other" } }));
    assert.notEqual((await wrong.exited)[0], 0);
    assert.equal(pipe.pilot.connection(), undefined);
    async function wait(connected: boolean) {
      for (let i = 0; i < 240 && Boolean(pipe.pilot.connection()) !== connected; i++) await delay(50);
      assert.equal(Boolean(pipe.pilot.connection()), connected);
    }
    const first = start(pinHash(pin));
    await wait(true);
    const client = pipe.pilot.connection()!;
    const checkpoint = await client.attach();
    const body = prepareText("check", selection);
    const n = wakes;
    await first.hooks.event({ event: { type: "message.updated", properties: { info: { sessionID } } } });
    await client.submit(body);
    assert.ok(wakes > n);
    await first.hooks.dispose();
    await first.exited;
    await wait(false);
    const next = start(pinHash(pin));
    await wait(true);
    const fresh = pipe.pilot.connection()!;
    assert.notEqual(fresh.epoch, client.epoch);
    await fresh.attach(checkpoint);
    assert.deepEqual((await fresh.read([{ input: body, abandoned: false }])).confirmed, [body.messageID]);
    assert.equal(sends, 1);
    await next.hooks.dispose();
    await next.exited;
  });

test("catalog startup detects colliding pins before listening and preserves two independent Windows channels",
  { skip: process.platform !== "win32", timeout: 60_000 }, async t => {
    const { openPilotSet } = await import("../src/opencode/pipe.js");
    const host = await readWindowsProcessIdentityAsync(process.pid);
    const app = await readWindowsProcessIdentityAsync(process.ppid);
    assert.ok(host && app);
    const selection = { agent: "build", model: { providerID: "test", modelID: "small" } };
    const provision = async (slot: number, peerId: number) => {
      const directory = join(realpathSync.native(tmpdir()), "oc-slot-" + randomUUID());
      const target = { projectID: "global", sessionID: "ses_P" + slot, version: "1.18.21", directory: process.cwd() };
      const pin = { pid: process.pid, ppid: process.ppid, target, expires: Date.now() + 120_000, texts: ["check"],
        witness: { prompt: "begin", answer: "ok", selection } };
      const source = randomUUID();
      await commission(directory, { source, peerId, pin, host, app, replies: ["done"] });
      return { pin, source, directory };
    };
    const a = await provision(1, 2000000041), b = await provision(2, 2000000042), conflict = await provision(3, 2000000042);
    const missing = join(realpathSync.native(tmpdir()), "oc-absent-" + randomUUID());
    await assert.rejects(openPilotSet([b.directory, conflict.directory]));
    // A started check may finish long after the shared startup window.
    // A later, independent project should be ready without waiting for it.
    const deadline = new AbortController();
    const ensure = DefaultFilesystem.prototype.ensureProtectedDirectory;
    let release!: () => void;
    const slow = new Promise<void>(resolve => { release = resolve; });
    const protectedRead = t.mock.method(DefaultFilesystem.prototype, "readProtectedFile");
    const stalled = t.mock.method(DefaultFilesystem.prototype, "ensureProtectedDirectory",
      async function (this: DefaultFilesystem, directory: string) {
        if (directory === a.directory) return slow;
        if (directory === conflict.directory) { deadline.abort(); throw Error("Deadline"); }
        return ensure.call(this, directory);
      });
    try {
      const startup = openPilotSet([a.directory, b.directory, conflict.directory], deadline.signal);
      const early = await Promise.race([startup, delay(8000, undefined, { ref: false })]);
      assert.ok(early, "stalled approval held the whole gateway");
      try {
        assert.equal(early.unavailable, 2);
        assert.deepEqual(early.pilots.map(p => p.source), [b.source]);
        release();
        await delay(50);
        assert.equal(protectedRead.mock.callCount(), 1);
      } finally { early.close(); }
    } finally { release(); stalled.mock.restore(); protectedRead.mock.restore(); }
    const listeners = await openPilotSet([a.directory, missing, b.directory]);
    t.after(() => listeners.close());
    assert.equal(listeners.unavailable, 1);
    assert.deepEqual(listeners.pilots.map(p => p.source), [a.source, b.source]);
    const changed: string[] = [];
    listeners.onChange(source => { changed.push(source); });
    const run = async ({ directory, pin, source }: typeof a) => {
      const { sessionID } = pin.target;
      const messages = [{ info: { id: "msg_a", sessionID, role: "user", ...selection },
        parts: [{ id: "prt_a", messageID: "msg_a", sessionID, type: "text", text: "begin" }] },
      { info: { id: "msg_b", sessionID, role: "assistant", parentID: "msg_a", finish: "stop", time: { completed: 2 } },
        parts: [{ id: "prt_b", messageID: "msg_b", sessionID, type: "text", text: "ok", time: { end: 1 } }] }];
      const sdk = { directory: pin.target.directory, project: { id: pin.target.projectID }, client: { session: {
        get: async () => ({ data: { ...pin.target, id: sessionID } }), status: async () => ({ data: {} }),
        messages: async () => ({ data: messages }), promptAsync: async () => { throw Error("read-only test"); },
      } } };
      const child = fork(resolve("dist/src/opencode/relay.js"), [directory, pinHash(pin)], {
        execArgv: [], stdio: ["ignore", "ignore", "ignore", "ipc"], windowsHide: true,
        env: { SystemRoot: process.env.SystemRoot },
      } as import("node:child_process").ForkOptions);
      const exited = once(child, "exit");
      const hooks = bindPilotChild(sdk, pin, child);
      t.after(async () => { await hooks.dispose(); await exited; });
      const paired = listeners.pilots.find(p => p.source === source)!;
      for (let i = 0; i < 240 && !paired.connection(); i++) await delay(50);
      const client = paired.connection();
      assert.ok(client);
      const checkpoint = await client.attach();
      return { hooks, exited, checkpoint, client };
    };
    const first = await run(a), second = await run(b);
    assert.notEqual(first.checkpoint.fingerprint, second.checkpoint.fingerprint);
    changed.length = 0;
    await first.hooks.event({ event: { type: "session.idle", properties: { sessionID: a.pin.target.sessionID } } });
    for (let i = 0; i < 120 && !changed.length; i++) await delay(50);
    assert.deepEqual(changed, [a.source]);
    await first.hooks.dispose();
    await first.exited;
    assert.equal((await second.client.read()).status, "idle");
  });
