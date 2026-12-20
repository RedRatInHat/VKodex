import { test } from "node:test";
import { strict as assert } from "node:assert";
import { createHash } from "node:crypto";
import { mkdtemp, realpath, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ApplicationRegistry, type ApplicationRegistration } from "../src/bridge/applications.js";
import { hasProvider } from "../src/bridge/application-schema.js";
import type { BridgeChat } from "../src/bridge/contracts.js";
import { BridgeStore } from "../src/bridge/store.js";
import { prepareDesktopApplications, type DesktopApplication } from "../src/desktop/applications.js";
import { loadPredecessorMaintenance } from "../src/desktop/predecessor-maintenance.js";
import { desktopOpenCode } from "../src/opencode/application.js";

const access = { ownerId: 10, groupId: 11 };
const native = { VKODEX_OPENCODE_PILOT_DIRECTORY: "not-loaded" };
function fixture(t: { after(fn: () => void): void }, filename?: string) {
  const store = new BridgeStore(filename);
  t.after(() => store.close());
  const messages: string[] = [];
  const context = { store, lease: { supportsApplications: true }, startupAdmission: undefined,
    warn: (text: string) => { messages.push(text); } };
  const calls: string[] = [];
  function definition(key: string): DesktopApplication {
    const registration: ApplicationRegistration = {
      key, catalog: { name: key, command: "/" + key, prefix: key }, unavailable: "offline " + key,
      start: () => ({ health: () => undefined }),
    };
    return {
      key, configured: true, offline: () => registration,
      async open() {
        calls.push("opened " + key);
        return { ...registration, close: () => { calls.push("closed " + key); } };
      },
    };
  }
  const registry = (applications: ApplicationRegistration[]) =>
    new ApplicationRegistry({ store, applications, now: Date.now, access, chat: {} as BridgeChat });
  return { store, context, messages, calls, definition, registry };
}

test("an incompatible lease and missing settings reserve manager shortcuts without upgrading Codex", async t => {
  for (const enabled of [false, true]) {
    const { context, definition, store, registry, messages, calls } = fixture(t);
    const apps = await prepareDesktopApplications([
      desktopOpenCode(enabled ? native : {}), { ...definition("lab"), configured: enabled },
    ], { ...context, lease: { supportsApplications: !enabled } });
    assert.deepEqual(calls, []);
    assert.equal(hasProvider(store["db"]), false);
    assert.equal(messages.length, enabled ? 2 : 0);
    const service = registry(apps);
    assert.deepEqual(service.entries.map(e => e.key), enabled ? ["opencode"] : []);
    for (const text of ["/opencode", "/lab"]) {
      const route = service.route({ text, senderId: 10, peerId: 10, eventId: "message:1" }, true, undefined);
      assert.equal(route.kind, "declined");
    }
    await service.stop();
  }
});

test("a stored maintenance admission prevents activation even with settings and a compatible lease", async t => {
  const dataDirectory = await realpath(await mkdtemp(join(tmpdir(), "maintenance-applications-")));
  const file = join(dataDirectory, "vkodex.sqlite");
  const bytes = JSON.stringify({
    version: 1, fenceId: "test", createdAt: 1, dataDirectory, recoveryPolicy: "reconcile-only",
    bindings: [], legacySourceIds: ["work"], processes: [
      { role: "bridge", pid: 1234, birthTicks: "12345", imagePath: process.execPath },
      { role: "legacy-backend", pid: 1235, birthTicks: "12346", imagePath: process.execPath, sourceId: "work" },
    ],
  });
  await writeFile(join(dataDirectory, "predecessor-maintenance.json"), bytes);
  const initial = new BridgeStore(file);
  try { await loadPredecessorMaintenance(initial, dataDirectory, ["work"], createHash("sha256").update(bytes).digest("hex")); }
  finally { initial.close(); }
  const { context, definition, store, calls } = fixture(t, file);
  const startupAdmission = await loadPredecessorMaintenance(store, dataDirectory, ["work"]);
  assert.equal(startupAdmission?.fenceId, "test");
  const apps = await prepareDesktopApplications([desktopOpenCode(native), definition("lab")], { ...context, startupAdmission });
  assert.deepEqual(apps, []);
  assert.deepEqual(calls, []);
  assert.equal(hasProvider(store["db"]), false);
});

test("the whole manifest is checked before opening clients", async t => {
  const { context, definition, calls, store } = fixture(t);
  for (const bad of [definition("one"), definition("codex"), definition("A"), {
    ...definition("mismatch"), offline: definition("other").offline,
  }]) {
    await assert.rejects(prepareDesktopApplications([definition("one"), bad], context));
  }
  assert.deepEqual(calls, []);
  assert.equal(hasProvider(store["db"]), false);
});

test("a failed or misidentified loader cannot disable its neighbour, leak details or take an address", async t => {
  const { context, definition, calls, store, registry, messages } = fixture(t);
  const apps = await prepareDesktopApplications([
    { ...definition("one"), async open() { throw Error("private text"); } },
    { ...definition("two"), open: definition("wrong").open },
    definition("three"),
  ], context);
  assert.deepEqual(calls, ["opened wrong", "closed wrong", "opened three"]);
  assert.equal(messages.length, 2);
  assert.doesNotMatch(messages.join(" "), /private text/u);
  assert.throws(() => store.initializeApplications([]), /already initialized/u);
  const target = { threadId: "t", sourceId: "s", peerId: 2_000_000_335 };
  for (const key of ["one", "two", "wrong"]) assert.throws(() => store.bindApplication(key, target, "Test", 10));
  assert.ok(store.bindApplication("three", target, "Test", 10).id);
  const service = registry(apps);
  await service.stop();
  assert.deepEqual(calls, ["opened wrong", "closed wrong", "opened three", "closed three"]);
});

test("a failed schema upgrade releases every acquired listener and publishes no partial state", async t => {
  const { context, definition, calls, store } = fixture(t);
  const fail: DesktopApplication = { ...definition("bad"), async open() {
    return { ...await definition("bad").open(context.warn),
      storage: { enabled: true, open(): never { throw Error("journal failed"); } },
      close() { calls.push("closed bad"); throw Error("cleanup failed"); } };
  } };
  await assert.rejects(prepareDesktopApplications([definition("one"), fail, definition("two")], context), /journal failed/u);
  assert.deepEqual(calls, ["opened one", "opened bad", "opened two", "closed one", "closed bad", "closed two"]);
  assert.equal(hasProvider(store["db"]), false);
  assert.throws(() => store.bindApplication("one", { threadId: "t", sourceId: "s", peerId: 2_000_000_104 }, "Test", 0));
});
