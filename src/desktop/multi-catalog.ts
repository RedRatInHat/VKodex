import { createHash } from "node:crypto";
import path from "node:path";
import { DesktopUnavailableError, sameTask, TASK_CATALOG_REFRESH_MS, taskKey, type DesktopModel, type DesktopProject, type DesktopSource, type DesktopTask, type TaskLocation, type TaskRef } from "./contracts.js";
import { LocalDesktopCatalog, type LocalCatalogSnapshot } from "./catalog.js";
import { comparablePath } from "./paths.js";
import { diagnosticEvent, diagnosticError } from "../bridge/diagnostics.js";

type Catalog = Pick<LocalDesktopCatalog, "listTasks" | "listProjects" | "listModels"> &
  Partial<Pick<LocalDesktopCatalog, "listSnapshot">>;
interface Source { readonly id: string; readonly label: string; readonly home: string; readonly catalog: Catalog }
interface SourceSnapshot extends LocalCatalogSnapshot {
  readonly source: Source;
}

/** Index only the display evidence. Do not retain task text, directories or
 * error objects from the full snapshot. A duplicate key is ambiguous. */
function cardLocations(entries: readonly SourceSnapshot[]) {
  const locations = new Map<string, { rolloutPath: string | undefined; location: TaskLocation } | null>();
  for (const entry of entries) {
    if (entry.tasks.status !== "fulfilled") continue;
    const titles = new Map<string, string | undefined>();
    if (entry.projects.status === "fulfilled") {
      for (const p of entry.projects.value) titles.set(p.id, titles.has(p.id) ? undefined : p.title);
    }
    for (const { hostId, threadId, rolloutPath, projectId } of entry.tasks.value) {
      const key = taskKey({ sourceId: entry.source.id, hostId, threadId });
      if (locations.has(key)) { locations.set(key, null); continue; }
      let project: TaskLocation["project"];
      if (entry.projects.status === "fulfilled" && !entry.inferredThreadIds?.has(threadId)) {
        if (projectId) project = titles.get(projectId);
        // A secondary catalog without projects or provenance can still be
        // grouped under another profile in the picker. Its null is inconclusive.
        else if (projectId === null && (entry.inferredThreadIds !== undefined || entries.length === 1 || titles.size > 0)) project = null;
      }
      locations.set(key, { rolloutPath, location: { source: entry.source.label, project } });
    }
  }
  return locations;
}

export interface ResolvedDesktopProject {
  readonly project: DesktopProject;
  readonly rawProjectId: string;
  readonly sourceHome: string;
  readonly sourceId?: string;
  readonly sourceLabel: string;
}

function sourceProject(source: Source, project: DesktopProject, showLabel: boolean): DesktopProject {
  return {
    ...project,
    id: source.id ? JSON.stringify([source.id, project.id]) : project.id,
    ...(project.legacyIds ? { legacyIds: project.legacyIds.map(id => source.id ? JSON.stringify([source.id, id]) : id) } : {}),
    title: showLabel ? `[${source.label}] ${project.title}` : project.title,
  };
}

function inferredProject(task: DesktopTask, projects: readonly DesktopProject[]): string | null | undefined {
  const workspace = comparablePath(task.workspace).replaceAll("\\", "/");
  const matches = projects.flatMap(project => {
    const lengths = (project.workspaceRoots ?? [project.workspace]).map(root => comparablePath(root).replaceAll("\\", "/"))
      .filter(root => !!root && (workspace === root || workspace.startsWith(`${root}/`))).map(root => root.length);
    return lengths.length ? [{ id: project.id, length: Math.max(...lengths) }] : [];
  }).sort((left, right) => right.length - left.length);
  if (!matches.length) return null;
  if (matches[0]!.length === matches[1]?.length) return undefined;
  return matches[0]!.id;
}

export class MultiDesktopCatalog {
  private readonly sources: readonly Source[];
  private warnings: string[] = [];
  private readSequence = 0;
  private observed?: { at: number; locations: ReturnType<typeof cardLocations> };

  constructor(homes: readonly string[], createCatalog: (home: string) => Catalog = home => new LocalDesktopCatalog(home)) {
    if (!homes.length) throw new Error("At least one Codex directory is required");
    const unique = [...new Map(homes.map(home => [comparablePath(home), home])).values()];
    this.sources = unique.map((home, index) => ({
      // The primary source retains legacy task/binding keys. Extra-source IDs
      // depend on the path, not array order or a directory's display name.
      id: index === 0 ? "" : createHash("sha256").update(comparablePath(home)).digest("hex").slice(0, 24),
      label: path.basename(home), home, catalog: createCatalog(home),
    }));
  }

  sourceHome(task: TaskRef): string {
    const source = this.sources.find(source => source.id === (task.sourceId ?? ""));
    if (!source) throw new DesktopUnavailableError("Каталог этой задачи больше не подключён в конфигурации VKodex.");
    return source.home;
  }

  listSources(): readonly DesktopSource[] {
    return this.sources.map(source => ({ id: source.id, label: source.label }));
  }

  catalogWarnings(): readonly string[] { return this.warnings; }

  /** Project labels come only from the same profile observation as the task.
   * A workspace match in a neighbouring catalog is useful in the picker but
   * cannot establish an assignment to disclose in a shared conversation. */
  taskLocation(task: TaskRef): TaskLocation | undefined {
    const read = this.observed;
    if (!read || performance.now() - read.at > TASK_CATALOG_REFRESH_MS) return;
    const found = read.locations.get(taskKey(task));
    if (found && found.rolloutPath === task.rolloutPath) return found.location;
  }

  private async snapshot(): Promise<readonly SourceSnapshot[]> {
    const sequence = ++this.readSequence;
    const at = performance.now();
    const entries = await Promise.all(this.sources.map(async (source): Promise<SourceSnapshot> => {
      if (source.catalog.listSnapshot) {
        try { return { source, ...await source.catalog.listSnapshot() }; }
        catch (reason) {
          return { source, tasks: { status: "rejected" as const, reason }, projects: { status: "rejected" as const, reason } };
        }
      }
      const [tasks, projects] = await Promise.allSettled([source.catalog.listTasks(), source.catalog.listProjects()]);
      return { source, tasks, projects };
    }));
    if (sequence === this.readSequence) this.observed = { at, locations: cardLocations(entries) };
    return entries;
  }

  private updateWarnings(snapshot: readonly SourceSnapshot[]): number {
    this.warnings = [];
    if (this.sources.some(source => source.catalog instanceof LocalDesktopCatalog
      && source.catalog.projectCatalogMode === "no-live-legacy")) {
      this.warnings.push("Защитный режим каталога: назначения проектов задач неизвестны; VKodex не читает .codex-global-state.json.");
    }
    let readable = 0;
    for (const entry of snapshot) {
      if (entry.tasks.status === "fulfilled") readable++;
      else this.warnings.push(`Не удалось прочитать каталог «${entry.source.label}». Проверь путь и доступ.`);
    }
    return readable;
  }

  async listTasks(): Promise<readonly DesktopTask[]> {
    const snapshot = await this.snapshot();
    const readable = this.updateWarnings(snapshot);
    if (!readable) throw new DesktopUnavailableError("Не удалось прочитать ни один настроенный каталог Codex.");
    return this.tasksFromSnapshot(snapshot);
  }

  /** A partial browser list is not proof that a bound task is missing. */
  async findTask(task: TaskRef): Promise<DesktopTask | null> {
    const snapshot = await this.snapshot();
    this.updateWarnings(snapshot);
    const selected = snapshot.find(entry => entry.source.id === (task.sourceId ?? ""));
    if (!selected || selected.tasks.status === "rejected") {
      diagnosticEvent("input.adapter", { stage: "source-validation", outcome: "failure", ready: false,
        threadId: task.threadId, sourceId: task.sourceId ?? "", reason: selected ? "unavailable" : "source-missing",
        ...(selected?.tasks.status === "rejected" ? diagnosticError(selected.tasks.reason) : {}) });
      throw new DesktopUnavailableError(selected
        ? "Каталог этой задачи временно недоступен. Запрос не отправлен; повтори после восстановления каталога."
        : "Каталог этой задачи больше не подключён в конфигурации VKodex.");
    }
    // Availability and identity use one read; never substitute a matching ID
    // from another profile or a second snapshot with different availability.
    const found = this.tasksFromSnapshot(snapshot).find(candidate => sameTask(candidate, task)) ?? null;
    diagnosticEvent("input.adapter", { stage: "source-validation", outcome: found ? "success" : "rejected",
      ready: true, threadId: task.threadId, sourceId: task.sourceId ?? "" });
    return found;
  }

  private tasksFromSnapshot(snapshot: readonly SourceSnapshot[]): readonly DesktopTask[] {
    const active = snapshot.filter((entry): entry is SourceSnapshot & { tasks: PromiseFulfilledResult<readonly DesktopTask[]> } => entry.tasks.status === "fulfilled" && entry.tasks.value.length > 0);
    const showSource = active.length > 1;
    const projectSources = active.filter((entry): entry is typeof entry & { projects: PromiseFulfilledResult<readonly DesktopProject[]> } => entry.projects.status === "fulfilled" && entry.projects.value.length > 0);
    const showProjectSource = projectSources.length > 1;
    const allProjects = projectSources.flatMap(entry => entry.projects.value.map(project => sourceProject(entry.source, project, showProjectSource)));
    const tasks: DesktopTask[] = [];
    for (const entry of active) {
      const ownProjects = entry.projects.status === "fulfilled" ? entry.projects.value : [];
      for (const task of entry.tasks.value) {
        let projectId = task.projectId;
        if (projectId && entry.source.id) projectId = JSON.stringify([entry.source.id, projectId]);
        // A secondary CLI/work profile often has session data but no desktop
        // project state. In that case use the shared desktop projects only when
        // the workspace has one unambiguous longest-root match.
        if (projectId === null && ownProjects.length === 0) projectId = inferredProject(task, allProjects);
        tasks.push({
          ...task,
          ...(entry.source.id ? { sourceId: entry.source.id } : {}),
          ...(showSource ? { sourceLabel: entry.source.label } : {}),
          ...(projectId === undefined ? {} : { projectId }),
        });
      }
    }
    return tasks.sort((left, right) => right.updatedAt - left.updatedAt || left.threadId.localeCompare(right.threadId));
  }

  async listModels(task?: TaskRef): Promise<readonly DesktopModel[]> {
    const home = this.sourceHome(task ?? { hostId: "local", threadId: "" });
    return this.sources.find(source => source.home === home)!.catalog.listModels(task);
  }

  async listProjects(sourceId?: string): Promise<readonly DesktopProject[]> {
    const snapshot = await this.snapshot();
    const readable = this.updateWarnings(snapshot);
    if (!readable) throw new DesktopUnavailableError("Не удалось прочитать ни один настроенный каталог Codex.");
    const selected = sourceId === undefined ? snapshot : snapshot.filter(entry => entry.source.id === sourceId);
    if (!selected.length) throw new DesktopUnavailableError("Выбранный каталог Codex больше не подключён в конфигурации VKodex.");
    // The general project browser ignores empty task sources to avoid noisy
    // prefixes. The creation wizard can explicitly select such a source.
    const active = selected.filter(entry => entry.projects.status === "fulfilled" && entry.projects.value.length > 0
      && (sourceId !== undefined || (entry.tasks.status === "fulfilled" && entry.tasks.value.length > 0)));
    const showSource = sourceId === undefined && active.length > 1;
    return active.flatMap(entry => entry.projects.status === "fulfilled" ? entry.projects.value.map(project => sourceProject(entry.source, project, showSource)) : []);
  }

  async resolveProject(projectId: string): Promise<ResolvedDesktopProject> {
    const snapshot = await this.snapshot();
    const readable = this.updateWarnings(snapshot);
    if (!readable) throw new DesktopUnavailableError("Не удалось прочитать ни один настроенный каталог Codex.");
    const active = snapshot.filter(entry => entry.projects.status === "fulfilled" && entry.projects.value.length > 0);
    const showSource = active.length > 1;
    for (const entry of active) {
      if (entry.projects.status !== "fulfilled") continue;
      for (const project of entry.projects.value) {
        const visible = sourceProject(entry.source, project, showSource);
        if (visible.id !== projectId && !visible.legacyIds?.includes(projectId)) continue;
        return { project: visible, rawProjectId: project.id, sourceHome: entry.source.home, sourceLabel: entry.source.label,
          ...(entry.source.id ? { sourceId: entry.source.id } : {}) };
      }
    }
    throw new DesktopUnavailableError("Выбранный проект больше не доступен в настроенных каталогах Codex.");
  }
}
