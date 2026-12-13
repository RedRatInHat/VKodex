import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import type { AppServerRpc } from "../src/codex/app-server-connection.js";
import { AppServerRejectedError, AppServerUnavailableError } from "../src/codex/app-server-connection.js";
import {
  CompanionRoutes,
  readCompanionProfile,
  validateProfile,
  type CompanionProfile,
} from "../src/desktop/companion.js";

const home = os.tmpdir();
const threadId = randomUUID();
const task = { hostId: "local", threadId };
const profile: CompanionProfile = {
  protocol: 1,
  home,
  client: "Codex Desktop",
  port: 18889,
  token: randomBytes(32).toString("base64url"),
  threads: [threadId],
};
const ide = { ...profile, client: "codex_vscode", port: 18890, token: randomBytes(32).toString("base64url") };
const sources = [{ id: "", home }];
const companionScript = fileURLToPath(new URL("../scripts/companion.mjs", import.meta.url));

test("the two Desktop versions resolve to different pinned installation directories", () => {
  const resolve = (version: string) => {
    const result = spawnSync(process.execPath, [companionScript, "resolve", "--version", version], {
      encoding: "utf8", windowsHide: true, timeout: 10000,
    });
    assert.equal(result.status, 0, result.stderr);
    const release = JSON.parse(result.stdout);
    assert.equal(release.version, version);
    assert.equal(release.ref, "vkodex/" + version);
    assert.match(release.commit, /^[a-f0-9]{40}$/);
    assert.equal(path.basename(release.base), release.commit);
    assert.equal(path.dirname(release.binary), path.join(release.base, "bin"));
    return release;
  };
  const old = resolve("0.177.1");
  const current = resolve("0.177.3");
  assert.notEqual(current.commit, old.commit);
  assert.notEqual(current.binary, old.binary);
});

test("unlisted and malformed versions cannot fall back to a nearby CLI", () => {
  for (const version of ["0.177.2", "0.177.3-beta", "", "../0.177.3"]) {
    const result = spawnSync(process.execPath, [companionScript, "install", "--version", version], {
      encoding: "utf8", windowsHide: true, timeout: 10000,
    });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /No unique VKodex-Codex pin|Expected --version/);
    assert.equal(result.stdout, "");
  }
});

const noNetwork = (): AppServerRpc => ({
  async start() {
    throw new Error("unexpected connection");
  },
  async request() {
    throw new Error("unexpected request");
  },
  onNotification: () => () => {},
  onServerRequest() {},
  async close() {},
});

test("compatibility checks try other allowed tabs without resuming and verify every client", async () => {
  const available = randomUUID(), other = randomUUID(), reads: string[] = [];
  let offline = false;
  const connect = (_: CompanionProfile, id: string): AppServerRpc => ({
    ...noNetwork(),
    async request(method, params) {
      assert.equal(method, "thread/read");
      assert.deepEqual(params, { threadId: id, includeTurns: false });
      reads.push(id);
      if (offline) throw new AppServerUnavailableError();
      if (id !== available) throw new AppServerRejectedError(-32600);
      return { thread: { id, status: { type: "idle" } } };
    },
  });
  const first = { ...profile, threads: [threadId, available] };
  const one = new CompanionRoutes([first], sources, connect);
  const both = new CompanionRoutes([first, { ...ide, threads: [other] }], sources, connect);
  try {
    assert.equal(await one.probe(), true);
    assert.deepEqual(reads.splice(0), [threadId, available]);
    assert.equal(await one.probe(), true);
    assert.deepEqual(reads.splice(0), [available]);
    assert.equal(await both.probe(), false);
    assert.ok(reads.splice(0).includes(other));
    offline = true;
    assert.equal(await one.probe(), false);
    assert.deepEqual(reads, [available]);
  } finally {
    await one.close();
    await both.close();
  }
});

test("one failed history cannot disconnect another thread and concurrent resumes stay bounded", async () => {
  const ids = [threadId, randomUUID(), randomUUID()];
  const gates: Array<() => void> = [];
  const closed: string[] = [];
  let inFlight = 0, peak = 0;
  const routes = new CompanionRoutes([{ ...profile, threads: ids }], sources, (_, id) => ({
    ...noNetwork(),
    async request(method, params) {
      assert.equal(params?.threadId, id);
      if (method === "thread/unsubscribe") return { status: "unsubscribed" };
      assert.equal(method, "thread/resume");
      peak = Math.max(peak, ++inFlight);
      await new Promise<void>(resolve => gates.push(resolve));
      inFlight--;
      if (id === threadId) throw new Error("frame too large");
      return { thread: { id, cwd: home, status: { type: "idle" } }, initialTurnsPage: { data: [], nextCursor: null } };
    },
    async close() { closed.push(id); },
  }));
  const streams = ids.map(id => {
    const ref = { ...task, threadId: id };
    return routes.forTask(ref)!.states.subscribe(ref, () => {}, assert.fail);
  });
  const starts = Promise.allSettled(streams.map(stream => stream.start(3000)));
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(gates.length, 2);
  gates.shift()!();
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(gates.length, 2);
  for (const release of gates) release();
  assert.deepEqual((await starts).map(s => s.status), ["rejected", "fulfilled", "fulfilled"]);
  assert.equal(peak, 2);
  assert.deepEqual(closed, []);
  for (const stream of streams) stream.close();
  await routes.close();
  assert.deepEqual(closed.sort(), [...ids].sort());
});

for (const outcome of ["acknowledged", "rejected", "timeout"] as const) {
  test(`closing a companion drains a previously closed stream before disconnect (${outcome})`, async (t) => {
    if (outcome === "timeout") t.mock.timers.enable({ apis: ["setTimeout"] });
    const order: string[] = [];
    let finish!: () => void;
    const wait = new Promise<void>((resolve) => { finish = resolve; });
    const rpc: AppServerRpc = {
      ...noNetwork(),
      async request(method) {
        if (method === "thread/resume") return {
          thread: { id: threadId, cwd: home, status: { type: "idle" } },
          initialTurnsPage: { data: [], nextCursor: null },
        };
        assert.equal(method, "thread/unsubscribe");
        order.push("unsubscribe");
        await wait;
        order.push(outcome);
        if (outcome === "rejected") throw new Error("connection lost");
        return { status: "unsubscribed" };
      },
      async close() { order.push("disconnect"); },
    };
    const routes = new CompanionRoutes([profile], sources, () => rpc);
    const stream = routes.forTask(task)!.states.subscribe(task, () => {}, assert.fail);
    await stream.start(1000);
    stream.close();
    const stopping = routes.close();
    // Reproduce the Desktop shutdown order, including a late response.
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.deepEqual(order, ["unsubscribe"]);
    if (outcome === "timeout") t.mock.timers.tick(3000);
    else finish();
    await stopping;
    assert.deepEqual(order, outcome === "timeout"
      ? ["unsubscribe", "disconnect"]
      : ["unsubscribe", outcome, "disconnect"]);
    finish();
  });
}

test("no implicit pairing, relative paths or credentials in config errors", () => {
  assert.equal(CompanionRoutes.fromFiles(undefined, sources), undefined);
  for (const raw of ["not-json", "[]", '["./public.json"]']) {
    assert.throws(() => CompanionRoutes.fromFiles(raw, sources));
  }
  for (const value of [
    { protocol: 2 },
    { home: "." },
    { port: 1 },
    { client: "bad\n" },
    { token: "test" },
    { threads: [] },
    { threads: ["*"] },
    { threads: [threadId, threadId] },
  ]) {
    assert.throws(() => validateProfile({ ...profile, ...value }), /Invalid VKodex-Codex/);
  }
  const dir = mkdtempSync(path.join(home, "vkodex-test-profile-"));
  try {
    const file = path.join(dir, "test.json");
    writeFileSync(file, JSON.stringify({ ...profile, threads: [] }));
    assert.throws(
      () => readCompanionProfile(file),
      (error) => error instanceof Error && !error.message.includes(profile.token) && !error.message.includes(file),
    );
  } finally {
    rmSync(dir, { recursive: true });
  }
});

test("an offline extra catalog cannot match a missing pairing or disable a working one", async () => {
  const missing = path.join(home, randomUUID());
  const catalog = [...sources, { id: "offline", home: missing }];
  const routes = new CompanionRoutes([profile], catalog, noNetwork);
  try {
    assert.equal(routes.forTask(task)?.client, profile.client);
    assert.throws(() => new CompanionRoutes([{ ...profile, home: missing }], catalog, noNetwork), /matching/);
  } finally {
    await routes.close();
  }
});

test("Desktop preflight refuses a second UI profile even when the bridge restricts thread IDs", () => {
  const dir = mkdtempSync(path.join(home, "vkodex-test-launch-"));
  try {
    const file = path.join(dir, "test.json");
    writeFileSync(file, JSON.stringify(profile), { mode: 0o600 });
    const helper = fileURLToPath(new URL("../scripts/companion.mjs", import.meta.url));
    const args = [helper, "check", file, path.join(dir, "unused-cli"), path.join(dir, "unused-app")];
    for (const variant of [
      { extra: ["--user-data-dir=" + dir], value: "" },
      { extra: [], value: dir },
    ]) {
      const result = spawnSync(process.execPath, [...args, ...variant.extra], {
        encoding: "utf8",
        windowsHide: true,
        timeout: 10000,
        env: { ...process.env, CODEX_ELECTRON_USER_DATA_PATH: variant.value },
      });
      assert.equal(result.status, 1);
      assert.match(result.stderr, /normal UI profile/);
      assert.ok(!result.stderr.includes(profile.token));
    }
  } finally {
    rmSync(dir, { recursive: true });
  }
});

test("a different client cannot use either Desktop entry point to skip package checks", () => {
  const dir = mkdtempSync(path.join(home, "vkodex-test-desktop-alias-"));
  try {
    const file = path.join(dir, "test.json");
    writeFileSync(file, JSON.stringify(ide), { mode: 0o600 });
    const helper = fileURLToPath(new URL("../scripts/companion.mjs", import.meta.url));
    for (const name of ["ChatGPT.exe", "chatgpt-desktop.exe"]) {
      const result = spawnSync(
        process.execPath,
        [helper, "check", file, path.join(dir, "missing"), path.join(dir, name)],
        {
          encoding: "utf8",
          windowsHide: true,
          timeout: 10000,
        },
      );
      assert.equal(result.status, 1);
      assert.match(result.stderr, /Unexpected Desktop client name/);
      assert.ok(!result.stderr.includes(ide.token));
    }
  } finally {
    rmSync(dir, { recursive: true });
  }
});

test("Windows requires one Desktop parent with the expected browser profile", { skip: process.platform !== "win32" }, () => {
  const script = fileURLToPath(new URL("./windows-desktop-profile.ps1", import.meta.url));
  const result = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-File", script], {
    encoding: "utf8",
    windowsHide: true,
    timeout: 15000,
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Desktop profile checks passed/);
});

test("same thread id in two profiles never changes owners or hosts", async () => {
  const extra = mkdtempSync(path.join(home, "vkodex-test-ide-"));
  try {
    const routes = new CompanionRoutes(
      [profile, { ...ide, home: extra }],
      [...sources, { id: "work", home: extra }],
      noNetwork,
    );
    try {
      assert.equal(routes.forTask(task)?.client, profile.client);
      assert.equal(routes.forTask({ ...task, sourceId: "work" })?.client, ide.client);
      assert.equal(routes.forTask({ ...task, sourceId: "unknown" }), undefined);
      assert.equal(routes.forTask({ ...task, hostId: "remote" }), undefined);
      assert.equal(routes.forTask({ ...task, threadId: randomUUID() }), undefined);
      await assert.rejects(routes.forTask(task)!.submit({ task, text: " ", operationId: "x" }), /текст/);
    } finally {
      await routes.close();
    }
  } finally {
    rmSync(extra, { recursive: true });
  }
});

test("reject overlapping pairings and non-client sources before connecting", () => {
  assert.throws(() => new CompanionRoutes([profile, ide], sources, noNetwork), /same task/);
  assert.throws(
    () => new CompanionRoutes([profile, { ...ide, token: profile.token }], sources, noNetwork),
    /Duplicate/,
  );
  assert.throws(
    () => new CompanionRoutes([profile, { ...ide, port: profile.port }], sources, noNetwork),
    /Duplicate/,
  );
  assert.throws(() => new CompanionRoutes([profile], [], noNetwork), /matching/);
  assert.throws(
    () => new CompanionRoutes([profile], [{ id: "", home, owner: "app-server" }], noNetwork),
    /matching/,
  );
});

test("two front ends sharing one home can opt in to disjoint threads", async () => {
  const other = randomUUID();
  const routes = new CompanionRoutes([profile, { ...ide, threads: [other] }], sources, noNetwork);
  try {
    assert.equal(routes.forTask(task)?.client, profile.client);
    assert.equal(routes.forTask({ ...task, threadId: other })?.client, ide.client);
  } finally {
    await routes.close();
  }
});
