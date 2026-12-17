import { readFile } from "node:fs/promises";
import path from "node:path";
import { parseEnv } from "node:util";
import { configuredCodexSources, configuredProjectCatalogMode } from "../bridge/config.js";
import { CompanionRoutes } from "./companion.js";
import { MultiDesktopCatalog } from "./multi-catalog.js";
import { LocalDesktopCatalog } from "./catalog.js";
import { DesktopIpcClient } from "./ipc-client.js";
import { TaskSubscription } from "./subscription.js";
import { projectSnapshot } from "./projector.js";

// Read-only by construction: this entry point never sends task input or starts a turn.
let local: NodeJS.ProcessEnv = {};
try { local = parseEnv(await readFile(".env", "utf8")); }
catch (error) { if (!(error instanceof Error) || !("code" in error) || error.code !== "ENOENT") throw error; }
const sources = configuredCodexSources({
  CODEX_SOURCES: process.env.CODEX_SOURCES ?? local.CODEX_SOURCES ?? "",
  CODEX_HOME: process.env.CODEX_HOME ?? local.CODEX_HOME ?? "",
  CODEX_EXTRA_HOMES: process.env.CODEX_EXTRA_HOMES ?? local.CODEX_EXTRA_HOMES ?? "",
});
const homes = sources.map(source => source.home);
const threadId = process.argv[2];
const projectCatalogMode = configuredProjectCatalogMode({
  VKODEX_PROJECT_CATALOG_MODE: process.env.VKODEX_PROJECT_CATALOG_MODE ?? local.VKODEX_PROJECT_CATALOG_MODE,
});
const catalog = new MultiDesktopCatalog(homes,
  home => new LocalDesktopCatalog(home, projectCatalogMode));
const tasks = await catalog.listTasks();
const projects = await catalog.listProjects();
const warnings = catalog.catalogWarnings();
process.stdout.write(`${JSON.stringify({ sourceCount: homes.length, taskCount: tasks.length, projectCount: projects.length,
  unreadableSources: warnings.filter(warning => warning.startsWith("Не удалось прочитать каталог")).length,
  catalogMode: projectCatalogMode,
  unknownAssignments: tasks.filter(task => task.projectId === undefined).length, readOnly: true })}\n`);
if (threadId) {
  const matches = tasks.filter(task => task.threadId === threadId);
  if (matches.length !== 1) throw new Error("Task is missing or its ID occurs in several configured directories; select one source through CODEX_HOME and CODEX_EXTRA_HOMES");
  const ids = catalog.listSources();
  const routes = CompanionRoutes.fromFiles(process.env.VKODEX_COMPANION_FILES ?? local.VKODEX_COMPANION_FILES,
    sources.map((source, index) => ({ ...source, id: ids[index]!.id })),
    path.resolve(process.env.BOT_DATA_DIR || local.BOT_DATA_DIR || "./data/desktop", "vkodex.sqlite"));
  const task = matches[0]!;
  const link = routes?.forTask(task);
  try {
    if (link) {
      let updates = 0;
      let taskMatched = false;
      const stream = link.states.subscribe(task, state => {
        taskMatched = state.threadId === threadId;
        updates++;
      }, () => {});
      try {
        await stream.start();
        await stream.verifyOwner();
        if (!taskMatched) throw new Error("Unexpected task from VKodex-Codex");
        process.stdout.write(`${JSON.stringify({ subscribed: true, transport: "vkodex/v1", owner: link.client,
          taskMatched, updates, readOnly: true })}\n`);
      } catch (error) {
        const rejected = error instanceof Error && error.name === "AppServerRejectedError";
        const hint = rejected
          ? "Откройте разрешённый чат в том экземпляре клиента, который запущен с VKodex-Codex."
          : "Проверьте запуск VKodex-Codex, версию CLI и файл привязки клиента.";
        process.stdout.write(`${JSON.stringify({ subscribed: false, transport: "vkodex/v1", owner: link.client,
          reason: rejected ? "request-rejected" : "connection-unavailable", hint, readOnly: true })}\n`);
        process.exitCode = 1;
      } finally { stream.close(); }
    } else {
      await probeIpc(task);
    }
  } finally { await routes?.close(); }
}

async function probeIpc(task: (typeof tasks)[number]): Promise<void> {
  const client = new DesktopIpcClient();
  let updates = 0;
  const subscription = new TaskSubscription(client, task, () => { updates++; }, () => {});
  try {
    await subscription.start();
    const state = subscription.current;
    const projected = state ? projectSnapshot(state, null).events : [];
    const eventCounts = Object.fromEntries([...new Set(projected.map(event => event.type))].map(type => [type, projected.filter(event => event.type === type).length]));
    process.stdout.write(`${JSON.stringify({ subscribed: true, taskMatched: state?.id === threadId, updates, eventCounts, readOnly: true })}\n`);
  } finally {
    subscription.close();
    client.close();
  }
}
