import test from "node:test";
import assert from "node:assert/strict";
import { lstat, mkdir, mkdtemp, readFile, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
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
  assert.equal(normal.supportsOpenCode, false);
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
  assert.equal(held.supportsOpenCode, true);
  assert.throws(() => leases.acquireRuntimeLease(dir), leases.RuntimeAlreadyRunningError);
  const db = path.join(dir, "vkodex.sqlite");
  const enabled = new BridgeStore(db, { openCode: held.supportsOpenCode });
  assert.equal(enabled.openCode?.enabled, true);
  enabled.close();
  held.close();
  const rollback = leases.acquireRuntimeLease(dir);
  t.after(() => rollback.close());
  const disabled = new BridgeStore(db);
  assert.equal(disabled.openCode?.enabled, false);
  disabled.close();
  assert.equal(rollback.supportsOpenCode, true);
  assert.ok((await lstat(gate)).isDirectory());
  const url = pathToFileURL(path.resolve("src/desktop/runtime-lease.ts")).href;
  const code = 'import { acquireRuntimeLease, RuntimeAlreadyRunningError } from ' + JSON.stringify(url) +
    '; try { acquireRuntimeLease(' + JSON.stringify(dir) + '); process.exitCode=1; }' +
    ' catch(e) { if(!(e instanceof RuntimeAlreadyRunningError)) throw e; }';
  const contender = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", code],
    { windowsHide: true, stdio: "ignore" });
  assert.deepEqual(await once(contender, "exit"), [0, null]);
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
    const parent = await mkdtemp(path.join(tmpdir(), "oc-new-"));
    const cmd = (...args: string[]) => promisify(execFile)(process.execPath,
      ["scripts/opencode-pilot.mjs", "prepare-data", ...args], { windowsHide: true, timeout: 30_000 });
    await assert.rejects(cmd(parent, "extra"));
    await assert.rejects(cmd(process.cwd()));
    const { dataDirectory, status } = JSON.parse((await cmd(parent)).stdout);
    assert.equal(status, "empty");
    assert.equal(path.relative(parent, path.dirname(path.dirname(dataDirectory))), "");
    assert.deepEqual(await readdir(dataDirectory), ["runtime-lease.sqlite"]);
    const lease = leases.acquireRuntimeLease(dataDirectory);
    try { assert.equal(lease.supportsOpenCode, true); } finally { lease.close(); }
  });
