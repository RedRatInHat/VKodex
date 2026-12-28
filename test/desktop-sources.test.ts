import assert from "node:assert/strict";
import test from "node:test";
import os from "node:os";
import path from "node:path";
import { realpathSync } from "node:fs";
import Database from "better-sqlite3";
import { configuredCodexHomes, configuredCodexSources, configuredProjectCatalogMode } from "../src/bridge/config.js";
import { BridgeStore, migrateBindingSources } from "../src/bridge/store.js";
import { RoutedCodexTasks } from "../src/core/codex-task-router.js";
import { DesktopUnavailableError, taskKey, type AccountUsage, type DesktopMetadata, type DesktopProject, type DesktopTask } from "../src/desktop/contracts.js";
import { ConnectedDesktopTasks } from "../src/desktop/desktop-tasks.js";
import { MultiDesktopCatalog } from "../src/desktop/multi-catalog.js";
import { assignTaskProjects } from "../src/desktop/projects.js";
import { ProfileAccountUsage, ProfileDesktopMetadata } from "../src/desktop/metadata.js";
import { comparablePath } from "../src/desktop/paths.js";

const primary = path.resolve("fixture-primary");
const extra = path.resolve("fixture-extra");
const task: DesktopTask = { hostId: "local", threadId: "same-task-id", title: "Fixture", workspace: "/project", projectId: "same-project-id", updatedAt: 1 };
const catalog = (home: string) => ({
  listTasks: async () => [{ ...task, title: home === primary ? "Primary task" : "Extra task", rolloutPath: path.join(home, "sessions", "fixture.jsonl") }],
  listModels: async () => [{ id: home === primary ? "primary-model" : "extra-model", title: "Fixture model", efforts: ["high"], defaultEffort: "high" }],
  listProjects: async () => [{ id: "same-project-id", title: "Fixture project", workspace: "/project" }],
});

test("card location uses the same catalog observation, exact profile and rollout without a second read", async () => {
  let reads = 0;
  let available = true;
  const combined = new MultiDesktopCatalog([primary, extra], home => ({
    ...catalog(home),
    listProjects: async () => {
      reads++;
      if (!available && home === extra) throw new Error("unavailable");
      return [{ id: task.projectId!, title: home === primary ? "Client" : "Work", workspace: task.workspace }];
    },
  }));
  const routed = new RoutedCodexTasks(new ConnectedDesktopTasks(combined), []);
  assert.equal(routed.taskLocation(task), undefined);
  const [a, b] = await routed.listTasks();
  assert.deepEqual(routed.taskLocation(a!), { source: "fixture-primary", project: "Client" });
  assert.deepEqual(routed.taskLocation(b!), { source: "fixture-extra", project: "Work" });
  assert.equal(routed.taskLocation({ ...b!, rolloutPath: a!.rolloutPath! }), undefined);
  assert.equal(routed.taskLocation({ ...a!, hostId: "other" }), undefined);
  assert.equal(reads, 2);
  available = false;
  await combined.findTask(b!);
  assert.equal(routed.taskLocation(b!)?.project, undefined);
  assert.equal(routed.taskLocation(a!)?.project, "Client");
  assert.equal(reads, 4);
});

test("card location distinguishes an absent project from unknown, ambiguous and inferred membership", async () => {
  const combined = new MultiDesktopCatalog([primary, extra], home => ({
    ...catalog(home),
    listTasks: async () => home === extra ? [{ ...task, projectId: null }] : [
      { ...task, projectId: null },
      { ...task, threadId: "unknown", projectId: "missing" },
      { ...task, threadId: "duplicate" }, { ...task, threadId: "duplicate", projectId: null },
    ],
    listProjects: async () => home === extra ? [] : catalog(home).listProjects(),
  }));
  const tasks = await combined.listTasks();
  assert.equal(combined.taskLocation(task)?.project, null);
  assert.equal(combined.taskLocation({ ...task, threadId: "unknown" })?.project, undefined);
  assert.equal(combined.taskLocation({ ...task, threadId: "duplicate" }), undefined);
  const work = tasks.find(t => t.sourceId)!;
  assert.equal(work.projectId, task.projectId);
  assert.equal(combined.taskLocation(work)?.project, undefined, "no project label from another profile by workspace");
});

test("card location never rolls back to an older read or outlives a catalog poll", async t => {
  let now = 1;
  t.mock.method(performance, "now", () => now);
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let first = true;
  const combined = new MultiDesktopCatalog([primary], home => ({
    ...catalog(home),
    listProjects: async () => {
      const slow = first;
      first = false;
      if (slow) await gate;
      return [{ id: task.projectId!, title: slow ? "Old" : "Current", workspace: task.workspace }];
    },
  }));
  const before = combined.listTasks();
  const [current] = await combined.listTasks();
  assert.equal(combined.taskLocation(current!)?.project, "Current");
  release();
  await before;
  assert.equal(combined.taskLocation(current!)?.project, "Current");
  now += 30_001;
  assert.equal(combined.taskLocation(current!), undefined);
});

test("card location keeps local workspace inference in the picker only", async () => {
  const combined = new MultiDesktopCatalog([primary], home => ({
    ...catalog(home),
    listSnapshot: async () => {
      const inferredThreadIds = new Set<string>();
      const tasks = assignTaskProjects([{ ...task, projectId: null }], {
        "local-projects": [{ id: "guessed", name: "Guessed", rootPaths: [task.workspace] }],
      }, inferredThreadIds);
      return { inferredThreadIds, tasks: { status: "fulfilled", value: tasks },
        projects: { status: "fulfilled", value: [{ id: "guessed", title: "Guessed", workspace: task.workspace }] } };
    },
  }));
  const [selected] = await combined.listTasks();
  assert.equal(selected!.projectId, "guessed");
  assert.equal(combined.taskLocation(selected!)?.project, undefined);
});

test("configured sources keep the primary, expand home paths, and deduplicate extra paths", () => {
  const homes = configuredCodexHomes({ CODEX_HOME: primary, CODEX_EXTRA_HOMES: JSON.stringify([extra, `${extra}${path.sep}`, primary, "~/fixture-codex"]) });
  assert.deepEqual(homes, [primary, extra, path.join(os.homedir(), "fixture-codex")]);
  assert.deepEqual(configuredCodexHomes({ CODEX_HOME: primary }), [primary]);
  assert.equal(configuredCodexHomes({})[0], path.join(os.homedir(), ".codex"));
});

test("invalid source configuration fails without exposing its value", () => {
  for (const value of ["PRIVATE_PATH", '"PRIVATE_PATH"', '{"path":"PRIVATE_PATH"}', '[42]', '[""]', '["a\\u0000b"]', JSON.stringify(Array(17).fill("PRIVATE_PATH"))]) {
    assert.throws(() => configuredCodexHomes({ CODEX_EXTRA_HOMES: value }), error => error instanceof Error && !error.message.includes("PRIVATE_PATH"));
  }
});

test("the catalog defaults to no live Desktop state reads", () => {
  assert.equal(configuredProjectCatalogMode({}), "no-live-legacy");
  assert.equal(configuredProjectCatalogMode({ VKODEX_PROJECT_CATALOG_MODE: "legacy-file" }), "legacy-file");
  assert.equal(configuredProjectCatalogMode({ VKODEX_PROJECT_CATALOG_MODE: "no-live-legacy" }), "no-live-legacy");
  assert.throws(() => configuredProjectCatalogMode({ VKODEX_PROJECT_CATALOG_MODE: "PRIVATE" }),
    error => error instanceof Error && !error.message.includes("PRIVATE"));
});

test("structured sources bind each Codex home to a launcher and legacy homes remain compatible", () => {
  const executable = path.resolve("fixture-code.exe"); const userDataDir = path.resolve("fixture-vscode-profile");
  const sources = configuredCodexSources({ CODEX_SOURCES: JSON.stringify([
    { home: primary, owner: "app-server", launcher: { type: "desktop" } },
    { home: extra, owner: "client", launcher: { type: "vscode", executable, userDataDir, arguments: ["--reuse-window"] } },
  ]) });
  assert.deepEqual(sources, [
    { home: primary, owner: "app-server", launcher: { type: "desktop" } },
    { home: extra, owner: "client", launcher: { type: "vscode", executable, userDataDir, arguments: ["--reuse-window"] } },
  ]);
  assert.deepEqual(configuredCodexSources({ CODEX_HOME: primary, CODEX_EXTRA_HOMES: JSON.stringify([extra]) }), [
    { home: primary, launcher: { type: "desktop" } }, { home: extra },
  ]);
  const detachedHome = realpathSync.native(os.tmpdir());
  assert.deepEqual(configuredCodexSources({ CODEX_SOURCES: JSON.stringify([
    { home: os.tmpdir(), owner: "detached-app-server", detachedThreadIds: ["00000000-0000-4000-8000-000000000001"] },
  ]) }), [{ home: detachedHome, owner: "detached-app-server", detachedThreadIds: ["00000000-0000-4000-8000-000000000001"] }]);
  assert.throws(() => configuredCodexSources({ CODEX_SOURCES: JSON.stringify([
    { home: primary, owner: "detached-app-server" },
  ]) }));
  for (const value of ["PRIVATE", "[]", '[{"home":"PRIVATE","launcher":{"type":"unknown"}}]',
    '[{"home":"PRIVATE","owner":"unknown"}]', '[{"home":"a"},{"home":"a"}]']) {
    assert.throws(() => configuredCodexSources({ CODEX_SOURCES: value }), error => error instanceof Error && !error.message.includes("PRIVATE"));
  }
});

test("Windows source comparisons normalize case, separators and extended-length paths", () => {
  assert.equal(comparablePath("\\\\?\\C:\\Profiles\\Codex\\sessions\\task.jsonl"), comparablePath("c:/profiles/codex/sessions/task.jsonl"));
  assert.equal(comparablePath("\\\\?\\UNC\\server\\share\\session.jsonl"), comparablePath("\\\\server\\share\\session.jsonl"));
  assert.notEqual(comparablePath("C:/Profiles/.codex-work/task.jsonl"), comparablePath("C:/Profiles/.codex/task.jsonl"));
});

test("catalog preserves separate copies of an ID and gives extra sources stable identities", async () => {
  const combined = new MultiDesktopCatalog([primary, extra], catalog);
  const sources = combined.listSources();
  assert.equal(sources[0]!.id, ""); assert.equal(sources[0]!.label, path.basename(primary));
  assert.equal(sources[1]!.label, path.basename(extra)); assert.ok(sources[1]!.id);
  const tasks = await combined.listTasks();
  assert.equal(tasks.length, 2); assert.equal(tasks[0]!.sourceId, undefined); assert.ok(tasks[1]!.sourceId);
  assert.notEqual(taskKey(tasks[0]!), taskKey(tasks[1]!));
  assert.equal(tasks[1]!.sourceLabel, path.basename(extra));
  const reordered = await new MultiDesktopCatalog([primary, path.resolve("another-home"), extra], catalog).listTasks();
  assert.equal(reordered.find(task => task.sourceLabel === path.basename(extra))!.sourceId, tasks[1]!.sourceId);
  assert.equal((await new MultiDesktopCatalog([primary, extra, extra], catalog).listTasks()).length, 2);
});

test("an unreadable extra source does not hide readable tasks and exposes a static warning", async () => {
  const combined = new MultiDesktopCatalog([primary, extra], home => ({ ...catalog(home), listTasks: async () => {
    if (home === extra) throw new Error("PRIVATE_PATH_OR_SECRET");
    return [task];
  } }));
  const tasks = await combined.listTasks();
  assert.equal(tasks.length, 1);
  assert.equal(tasks[0]!.sourceLabel, undefined);
  assert.equal(combined.catalogWarnings().length, 1);
  assert.doesNotMatch(combined.catalogWarnings()[0]!, /PRIVATE_PATH_OR_SECRET/u);
  await assert.rejects(new MultiDesktopCatalog([primary], home => ({ ...catalog(home), listTasks: async () => { throw new Error("offline"); } })).listTasks(), DesktopUnavailableError);
});

test("an empty configured source adds no task or project prefixes", async () => {
  const combined = new MultiDesktopCatalog([primary, extra], home => ({
    ...catalog(home),
    listTasks: async () => home === extra ? [] : [{ ...task, rolloutPath: path.join(home, "sessions", "fixture.jsonl") }],
  }));
  const tasks = await combined.listTasks();
  assert.equal(tasks.length, 1); assert.equal(tasks[0]!.sourceLabel, undefined);
  const projects = await combined.listProjects();
  assert.equal(projects.length, 1); assert.equal(projects[0]!.title, "Fixture project");
  const extraSource = combined.listSources()[1]!;
  const extraProjects = await combined.listProjects(extraSource.id);
  assert.equal(extraProjects.length, 1); assert.equal(extraProjects[0]!.title, "Fixture project");
  assert.notEqual(extraProjects[0]!.id, projects[0]!.id);
});

test("tasks from active sources are merged by recency instead of source order", async () => {
  const combined = new MultiDesktopCatalog([primary, extra], home => ({
    ...catalog(home),
    listTasks: async () => [{ ...task, threadId: home === primary ? "older" : "newer", updatedAt: home === primary ? 1 : 2, rolloutPath: path.join(home, "sessions", "fixture.jsonl") }],
  }));
  const tasks = await combined.listTasks();
  assert.deepEqual(tasks.map(item => item.threadId), ["newer", "older"]);
  assert.deepEqual(tasks.map(item => item.sourceLabel), [path.basename(extra), path.basename(primary)]);
});

test("models and project identities stay with the selected source", async () => {
  const combined = new MultiDesktopCatalog([primary, extra], catalog);
  const tasks = await combined.listTasks();
  assert.equal((await combined.listModels(tasks[0]))[0]!.id, "primary-model");
  assert.equal((await combined.listModels(tasks[1]))[0]!.id, "extra-model");
  assert.equal(combined.sourceHome(tasks[1]!), extra);
  const projects = await combined.listProjects();
  assert.notEqual(projects[0]!.id, projects[1]!.id);
  assert.match(projects[0]!.title, new RegExp(`^\\[${path.basename(primary).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\]`));
  assert.match(projects[1]!.title, new RegExp(`^\\[${path.basename(extra).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\]`));
  assert.equal(tasks[0]!.projectId, projects[0]!.id);
  assert.equal(tasks[1]!.projectId, projects[1]!.id);
  await assert.rejects(combined.listModels({ ...task, sourceId: "removed-source" }), DesktopUnavailableError);
});

test("metadata uses the configured source home for rename, archive and export", async () => {
  const combined = new MultiDesktopCatalog([primary, extra], catalog); const selected = (await combined.listTasks())[1]!;
  const calls: string[] = [];
  const metadata = new ProfileDesktopMetadata(ref => combined.sourceHome(ref), home => {
    calls.push(home);
    return { rename: async () => {}, archive: async () => {}, markdown: async () => "fixture", assignProject: async () => {} } satisfies DesktopMetadata;
  });
  await metadata.rename(selected, "New title");
  await metadata.archive(selected); await metadata.markdown(selected);
  assert.deepEqual(calls, [extra, extra, extra]);
  assert.throws(() => metadata.markdown({ ...task, sourceId: "removed-source" }), DesktopUnavailableError);
  assert.equal(calls.length, 3);
});

test("project creation keeps a secondary profile isolated and returns its source-qualified catalog ID", async () => {
  const secondaryProjects: DesktopProject[] = [];
  const combined = new MultiDesktopCatalog([primary, extra], home => ({
    listTasks: async () => [],
    listModels: async () => [],
    listProjects: async () => home === extra ? secondaryProjects : [],
  }));
  const secondary = combined.listSources()[1]!;
  const nativeByKey = new Map<string, DesktopProject>();
  const metadataHomes: string[] = [];
  const metadata = new ProfileDesktopMetadata(ref => combined.sourceHome(ref), home => {
    metadataHomes.push(home);
    return {
      createProject: async (_sourceId, name, roots, idempotencyKey) => {
        const existing = nativeByKey.get(idempotencyKey);
        if (existing) return existing;
        const created: DesktopProject = { id: "native-created", title: name, workspace: roots[0] ?? "", workspaceRoots: [...roots] };
        nativeByKey.set(idempotencyKey, created);
        if (home === extra) secondaryProjects.push(created);
        return created;
      },
      rename: async () => {}, archive: async () => {}, markdown: async () => "", assignProject: async () => {},
    } satisfies DesktopMetadata;
  });
  const connected = new ConnectedDesktopTasks(combined, undefined, metadata);

  const first = await connected.createProject(secondary.id, "Transferred project", ["/secondary-workspace"], "same-key");
  const repeated = await connected.createProject(secondary.id, "Transferred project", ["/secondary-workspace"], "same-key");

  assert.equal(first.id, JSON.stringify([secondary.id, "native-created"]));
  assert.equal(repeated.id, first.id);
  assert.deepEqual(metadataHomes, [extra, extra]);
  assert.equal(secondaryProjects.length, 1);
  assert.deepEqual(await combined.listProjects(""), []);
  assert.deepEqual(await connected.listProjects(secondary.id), [first]);
});

test("account limits use the selected task source while the manager reads every configured account", async () => {
  const combined = new MultiDesktopCatalog([primary, extra], catalog); const selected = (await combined.listTasks())[1]!;
  const calls: string[] = []; const resets: { home: string; key: string }[] = [];
  const profile = new ProfileAccountUsage([primary, extra], ref => combined.sourceHome(ref), home => ({ read: async (): Promise<AccountUsage> => {
    calls.push(home);
    return { accountLabel: home === primary ? "primary@example.com" : "extra@example.com", sourceLabel: null, planType: "pro",
      limits: [{ id: "codex", name: null, primary: { usedPercent: 1, windowMinutes: 10_080, resetsAt: 1_788_643_425 }, secondary: null }], credits: null, resetCredits: null };
  }, consumeReset: async key => { resets.push({ home, key }); return "reset"; } }), () => combined.listSources());
  const manager = await profile.read();
  assert.deepEqual(manager.map(item => [item.sourceLabel, item.accountLabel]), [[path.basename(primary), "primary@example.com"], [path.basename(extra), "extra@example.com"]]);
  assert.deepEqual(manager.map(item => item.sourceId), combined.listSources().map(source => source.id));
  assert.deepEqual(calls, [primary, extra]); calls.length = 0;
  const taskUsage = await profile.read(selected);
  assert.deepEqual(taskUsage.map(item => [item.sourceLabel, item.accountLabel]), [[path.basename(extra), "extra@example.com"]]);
  assert.deepEqual(calls, [extra]);
  assert.equal(await profile.consumeReset(selected, "4fea0429-352c-4873-b963-bbb7a1a92e01"), "reset");
  assert.deepEqual(resets, [{ home: extra, key: "4fea0429-352c-4873-b963-bbb7a1a92e01" }]);
  await assert.rejects(profile.read({ ...task, sourceId: "removed-source" }), DesktopUnavailableError);
});

test("bindings and echo suppression distinguish identical task IDs in different sources", t => {
  const store = new BridgeStore(); t.after(() => store.close());
  const first = store.ensureBinding(task), second = store.ensureBinding({ ...task, sourceId: "extra", sourceLabel: "Extra" });
  store.setChat(first.id, 2_000_000_011, 11); store.setChat(second.id, 2_000_000_012, 12);
  assert.notEqual(first.id, second.id);
  assert.equal(store.byPeer(2_000_000_012)!.sourceId, "extra");
  store.recordOperation("operation", second);
  assert.equal(store.isOwnOperation("operation", second), true); assert.equal(store.isOwnOperation("operation", first), false);
  assert.equal(store.ensureBinding({ ...task, sourceId: "extra", title: "Renamed" }).id, second.id);
  assert.equal(store.getBinding(first.id)!.title, task.title);
});

test("source migration preserves existing binding IDs, delivery handles and foreign keys", t => {
  const db = new Database(":memory:"); t.after(() => db.close());
  db.pragma("foreign_keys = ON");
  db.exec(`CREATE TABLE bridge_bindings (id TEXT PRIMARY KEY, host_id TEXT, thread_id TEXT, title TEXT, peer_id INTEGER UNIQUE, chat_id INTEGER, chat_state TEXT, attached INTEGER, paused INTEGER, UNIQUE(host_id, thread_id));
    CREATE TABLE bridge_delivery (id INTEGER PRIMARY KEY, binding_id TEXT REFERENCES bridge_bindings(id), handle TEXT);
    INSERT INTO bridge_bindings VALUES ('binding', 'local', 'task', 'Title', 2000000011, 11, 'ready', 1, 0);
    INSERT INTO bridge_delivery VALUES (42, 'binding', 'original-handle');`);
  const oldDelivery = db.prepare("SELECT * FROM bridge_delivery").get();
  migrateBindingSources(db); migrateBindingSources(db);
  assert.deepEqual(db.prepare("SELECT * FROM bridge_delivery").get(), oldDelivery);
  assert.deepEqual(db.prepare("SELECT id,source_id,peer_id FROM bridge_bindings").get(), { id: "binding", source_id: "", peer_id: 2_000_000_011 });
  db.prepare("INSERT INTO bridge_bindings(id,host_id,thread_id,title,source_id) VALUES ('extra','local','task','Other','extra')").run();
  assert.equal(db.pragma("foreign_keys", { simple: true }), 1);
  assert.deepEqual(db.pragma("foreign_key_check"), []);
});

test("changing primary home cannot silently reassign legacy bindings", t => {
  const store = new BridgeStore(); t.after(() => store.close());
  store.assertPrimaryHome(primary); store.assertPrimaryHome(primary);
  assert.throws(() => store.assertPrimaryHome(extra), /separate BOT_DATA_DIR/u);
});
