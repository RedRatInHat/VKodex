import { openCodeJournal, openCodeStorage } from "../src/opencode/journal.js";
import test from "node:test";
import assert from "node:assert/strict";
import { lstat, mkdir, mkdtemp, readFile, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { realpathSync } from "node:fs";
import path from "node:path";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { once } from "node:events";
import { pathToFileURL } from "node:url";
import { BridgeStore } from "../src/bridge/store.js";
import * as leases from "../src/desktop/runtime-lease.js";

const staging = async () => path.join(await mkdtemp(path.join(tmpdir(), "oc-format-")), "data");

test("a pilot must never implicitly upgrade an ordinary running or idle Codex data directory", async t => {
  const dir = await staging();
  const normal = leases.acquireRuntimeLease(dir);
  t.after(() => normal.close());
  assert.equal(normal.supportsApplications, false);
  assert.throws(() => leases.prepareProviderDataDirectory(dir));
  assert.throws(() => leases.acquireRuntimeLease(dir), leases.RuntimeAlreadyRunningError);
  normal.close();
  assert.throws(() => leases.prepareProviderDataDirectory(dir));
  assert.ok((await lstat(path.join(dir, "runtime-lease.sqlite"))).isFile());
  assert.deepEqual(await readdir(dir), ["runtime-lease.sqlite"]);
});

test("provider data requires the new lease before and after rollback and still has one gateway", async t => {
  const dir = await staging();
  leases.prepareProviderDataDirectory(dir);
  const gate = path.join(dir, "runtime-lease.sqlite");
  // The previous release checks this exact path for a regular file before opening BridgeStore.
  assert.ok((await lstat(gate)).isDirectory());
  assert.throws(() => leases.prepareProviderDataDirectory(dir));
  const held = leases.acquireRuntimeLease(dir);
  t.after(() => held.close());
  assert.equal(held.supportsApplications, true);
  assert.throws(() => leases.acquireRuntimeLease(dir), leases.RuntimeAlreadyRunningError);
  const db = path.join(dir, "vkodex.sqlite");
  const enabled = new BridgeStore(db, { applications: [openCodeStorage(held.supportsApplications)] });
  assert.equal(openCodeJournal(enabled)?.enabled, true);
  enabled.close();
  held.close();
  const rollback = leases.acquireRuntimeLease(dir);
  t.after(() => rollback.close());
  const disabled = new BridgeStore(db, { applications: [openCodeStorage(false)] });
  assert.equal(openCodeJournal(disabled)?.enabled, false);
  disabled.close();
  assert.equal(rollback.supportsApplications, true);
  assert.ok((await lstat(gate)).isDirectory());
  const url = pathToFileURL(path.resolve("src/desktop/runtime-lease.ts")).href;
  const code = 'import { acquireRuntimeLease, RuntimeAlreadyRunningError } from ' + JSON.stringify(url) +
    '; try { acquireRuntimeLease(' + JSON.stringify(dir) + '); process.exitCode=1; }' +
    ' catch(e) { if(!(e instanceof RuntimeAlreadyRunningError)) throw e; }';
  const contender = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", code],
    { windowsHide: true, stdio: "ignore" });
  assert.deepEqual(await once(contender, "exit"), [0, null]);
  // Windows runners expose TEMP through an 8.3 alias. Exercise the lease and
  // the journal checks with the canonical path required by maintenance tools.
  const journal = realpathSync.native(db);
  const check = () => promisify(execFile)(process.execPath, ["--import", "tsx", "src/desktop/check-rollback.ts", journal],
    { windowsHide: true, encoding: "utf8" });
  await assert.rejects(check(), /Stop VKodex/u);
  rollback.close();
  assert.match((await check()).stdout, /checked/u);
  const before = new BridgeStore(db, { applications: [openCodeStorage(false)] });
  try {
    before.saveInputBatch({ peerId: 2000000001, id: "urgent", parts: [], startedAt: 1, updatedAt: 2, state: "dispatching" });
  } finally { before.close(); }
  const content = await readFile(db);
  await assert.rejects(check(), /sealed inputs/u);
  assert.deepEqual(await readFile(db), content);
  leases.acquireRuntimeLease(dir).close();
});

test("partial or unknown runtime formats never become a fresh legacy lease", async () => {
  const dir = await staging();
  const gate = path.join(dir, "runtime-lease.sqlite");
  await mkdir(gate, { recursive: true });
  assert.throws(() => leases.acquireRuntimeLease(dir));
  const marker = path.join(gate, "format");
  await writeFile(marker, "providers-v99\n", { flag: "wx" });
  assert.throws(() => leases.acquireRuntimeLease(dir));
  assert.equal(await readFile(marker, "utf8"), "providers-v99\n");
  assert.deepEqual(await readdir(gate), ["format"]);
});

test("the operator only stages new empty data roots with the compatible lock layout",
  { skip: process.platform !== "win32" }, async () => {
    const parent = await mkdtemp(path.join(realpathSync.native(tmpdir()), "oc-new-"));
    const cmd = (...args: string[]) => promisify(execFile)(process.execPath,
      ["scripts/opencode-pilot.mjs", "prepare-data", ...args], { windowsHide: true, timeout: 30_000 });
    await assert.rejects(cmd(parent, "extra"));
    await assert.rejects(cmd(process.cwd()));
    const { dataDirectory, status } = JSON.parse((await cmd(parent)).stdout);
    assert.equal(status, "empty");
    assert.equal(path.relative(parent, path.dirname(path.dirname(dataDirectory))), "");
    assert.deepEqual(await readdir(dataDirectory), ["runtime-lease.sqlite"]);
    const lease = leases.acquireRuntimeLease(dataDirectory);
    try { assert.equal(lease.supportsApplications, true); } finally { lease.close(); }
  });

// Both real entrypoints run against clean, synthetic profiles. Stop at store
// initialization so the test never creates a gateway or opens a VK connection.
test("the same VK group cannot start a second gateway through a different data root", async t => {
  const scope = await mkdtemp(path.join(tmpdir(), "oc-scope-"));
  const first = path.join(scope, "first");
  const second = path.join(scope, "second");
  const independent = path.join(scope, "independent");
  leases.prepareProviderDataDirectory(second);
  leases.prepareProviderDataDirectory(independent);
  function start(dataDir: string, group: number, desktop: boolean, hold = false) {
    const url = (name: string) => JSON.stringify(pathToFileURL(path.resolve("src/" + name + ".ts")).href);
    const init = desktop ?
      `import { BridgeStore } from ${url("bridge/store")};
       BridgeStore.prototype.assertPrimaryHome = () => process.exit(42);` :
      `import { SqliteSessionStore } from ${url("storage/sqlite-session-store")};
       SqliteSessionStore.prototype.initialize = async () => {
         if (!${hold}) process.exit(42);
         process.on("message", () => process.exit(0));
         process.send("ready");
         return new Promise(() => {});
       };`;
    const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e",
      init + "await import(" + url(desktop ? "desktop-main" : "index") + ");"], {
      windowsHide: true, timeout: 45_000, stdio: ["ignore", "pipe", "pipe", "ipc"],
      env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot,
        TEMP: scope, TMP: scope, TMPDIR: scope, LOCALAPPDATA: scope, XDG_DATA_HOME: scope,
        VK_GROUP_ID: String(group), VK_GROUP_TOKEN: "fixture-" + path.basename(dataDir),
        VK_OWNER_ID: "123", VK_OWNER_IDS: "123", VK_ALLOWED_USER_IDS: "123",
        WORKSPACE_ROOTS: scope, CODEX_HOME: scope, BOT_DATA_DIR: dataDir },
    });
    let output = "";
    child.stdout!.on("data", bytes => { output += bytes; });
    child.stderr!.on("data", bytes => { output += bytes; });
    const exit = once(child, "close").then(([code]) => ({ code, output }));
    t.after(() => { if (child.exitCode === null && !child.killed) child.kill(); });
    return { child, exit };
  }
  const holder = start(first, 456, false, true);
  const ready = await Promise.race([once(holder.child, "message").then(([message]) => message), holder.exit]);
  assert.equal(ready, "ready");
  const denied = await start(second, 456, true).exit;
  assert.equal(denied.code, 1, denied.output);
  assert.match(denied.output, /already holds this VK group/);
  assert.ok(!(await readdir(second)).includes("vkodex.sqlite"));
  // Desktop persists the group in its database before assertPrimaryHome.
  // Keep the independent group out of the profile we retry after release.
  const other = await start(independent, 457, true).exit;
  assert.equal(other.code, 42, other.output);
  assert.equal(holder.child.kill(), true);
  await holder.exit;
  const acquired = await start(second, 456, true).exit;
  assert.equal(acquired.code, 42, acquired.output);
});
