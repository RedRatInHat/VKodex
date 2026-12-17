import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { fork } from "node:child_process";
import { bindPilotChild } from "../src/opencode/pilot-ipc.js";
import { commission, openPilot } from "../src/opencode/pipe.js";
import { pinHash } from "../src/opencode/pilot.js";
import { prepareText, type TextInput } from "../src/opencode/session.js";
import { readWindowsProcessIdentityAsync } from "../src/desktop/windows-process-identity.js";

test("paired Windows pipe carries only a pinned session, wakes, closes, and reconnects with a fresh epoch",
  { skip: process.platform !== "win32", timeout: 60_000 }, async t => {
    const directory = join(tmpdir(), "pilot-" + randomUUID());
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
