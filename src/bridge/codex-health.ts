import { sameTask, type DesktopCompatibility, type CodexTasks } from "../core/codex-tasks.js";
import type { HealthCheckResult, HealthState } from "./contracts.js";
import type { RuntimeHealthState } from "./health.js";
import { withTimeout, type HealthProbe } from "./health-probes.js";
import type { BridgeStore } from "./store.js";

function compatibilityCheck(value: DesktopCompatibility): HealthCheckResult {
  const state: HealthState = value.state === "ok" ? "ok" : value.state === "failed" ? "failed" : "degraded";
  return { name: "codex_live_api", state, detail: value.message };
}

/** Read-only Codex Desktop and VS Code diagnostics. The bridge owns the
 * check cycle. No profile RPC is scheduled during predecessor quarantine. */
export class CodexHealth {
  private lastCompatibilityAt = 0;
  private compatibilityProbeFailed = false;

  constructor(private readonly desktop: CodexTasks, private readonly store: BridgeStore,
    private readonly compatibilityIntervalMs: number, private readonly workspaceExists: (workspace: string) => boolean) {}

  plan(runtime: RuntimeHealthState, force: boolean, checkedAt: number):
    { probes: HealthProbe[]; deferred: HealthCheckResult[] } {
    const current = () => !runtime.codexDisconnected;
    if (!current()) return { deferred: [], probes: [] };
    if (runtime.startupAdmission) return { probes: [], deferred: [
      { name: "goals", state: "degraded", detail: "Native goal RPC отложен проверкой прежнего исполнителя." },
      { name: "codex_live_api", state: "degraded",
        detail: "Native readiness не проверяется профильным RPC в режиме predecessor maintenance." },
    ] };
    return { deferred: [], probes: [
      { label: "catalog", failureName: "codex_catalog", current, run: () => this.checkCatalog(current) },
      { label: "goals", failureName: "codex_goals", current, run: async () => [await this.checkGoals(current)] },
      { label: "compatibility", failureName: "codex_live_api", current, run: async () => [await this.checkCompatibility(force, checkedAt, current)] },
      { label: "owner-adapters", failureName: "codex_owner_adapter", current, run: () => this.checkOwnerAdapters(runtime) },
    ] };
  }

  private async checkOwnerAdapters(runtime: RuntimeHealthState): Promise<readonly HealthCheckResult[]> {
    if (!this.desktop.ownerAdapterStatus) return [];
    const profiles = new Map<string, { tasks: NonNullable<ReturnType<BridgeStore["getBinding"]>>[]; label: string }>();
    const disconnected = new Map<string, { tasks: NonNullable<ReturnType<BridgeStore["getBinding"]>>[]; label: string }>();
    let disconnectedSampled = 0;
    for (const item of runtime.bindings ?? []) {
      if (!item.connected && !["running", "approval"].includes(item.status)) continue;
      const task = this.store.getBinding(item.id);
      if (!task?.attached || task.peerId === null) continue;
      const source = task.sourceId || "primary";
      if (!item.connected) {
        // A disconnected running task is exactly where the old health check
        // hid owner-probe evidence. Sample at most four tasks globally and two
        // per source; do not scan rollouts or turn history from health.
        const profile = disconnected.get(source);
        if (disconnectedSampled >= 4 || (profile?.tasks.length ?? 0) >= 2) continue;
        if (profile) profile.tasks.push(task);
        else disconnected.set(source, { tasks: [task], label: item.source });
        disconnectedSampled++;
        continue;
      }
      const profile = profiles.get(source);
      if (profile) profile.tasks.push(task);
      else profiles.set(source, { tasks: [task], label: item.source });
    }
    const connectedChecksPromise = Promise.all([...profiles].map(async ([source, { tasks, label }]) => {
      const results = await Promise.all(tasks.map(async task => {
        try { return await withTimeout(this.desktop.ownerAdapterStatus!(task), 5_000); }
        catch { return "unknown" as const; }
      }));
      const missing = results.filter(status => status === "missing").length;
      const unknown = results.filter(status => status === "unknown").length;
      const affected = tasks.filter((_, index) => results[index] !== "ready").slice(0, 3).map(task => `«${task.title.slice(0, 80)}»`).join(", ");
      const blockedArchive = tasks.some((task, index) => {
        if (results[index] === "ready") return false;
        const transfer = this.store.transfer(task.id);
        return transfer?.phase === "switched" || transfer?.blockedReason === "archiveOwner";
      });
      return { name: `codex_owner_adapter:${source}`, state: blockedArchive || unknown ? "degraded" : "ok",
        detail: missing || unknown
          ? `${label}: адаптер владельца не подтверждён для ${missing + unknown} из ${tasks.length} подключённых задач (отсутствует: ${missing}, проверка не удалась: ${unknown}). ${affected}. Архивация источника при переносе может быть недоступна.`
          : `${label}: адаптер владельца отвечает для ${tasks.length} подключённых задач.` } satisfies HealthCheckResult;
    }));
    const disconnectedChecksPromise = Promise.all([...disconnected].map(async ([source, { tasks, label }]) => {
      const results = await Promise.all(tasks.map(async task => {
        try { return await withTimeout(this.desktop.ownerAdapterStatus!(task), 5_000); }
        catch { return "unknown" as const; }
      }));
      const ready = results.filter(result => result === "ready").length;
      const missing = results.filter(result => result === "missing").length;
      const unknown = results.length - ready - missing;
      return { name: `codex_owner_probe:${source}`, state: unknown ? "degraded" : "ok",
        detail: `${label}: выборочная IPC-проверка ${tasks.length} отключённых выполняющихся задач: ` +
          `владелец отвечает ${ready}, не заявлен ${missing}, проверка не удалась ${unknown}. ` +
          `Это не устанавливает причину потери потока; история задач не читалась.` } satisfies HealthCheckResult;
    }));
    const [connectedChecks, disconnectedChecks] = await Promise.all([connectedChecksPromise, disconnectedChecksPromise]);
    return [...connectedChecks, ...disconnectedChecks];
  }

  private async checkCatalog(current: () => boolean): Promise<readonly HealthCheckResult[]> {
    try {
      const tasks = await withTimeout(this.desktop.listTasks(), 15_000);
      if (!current()) return [];
      const warnings = this.desktop.catalogWarnings?.() ?? [];
      const missingWorkspaces = this.store.bindings().filter(binding => binding.attached).filter(binding => {
        const task = tasks.find(candidate => sameTask(candidate, binding));
        return !!task && !this.workspaceExists(task.workspace);
      }).length;
      const problems = [
        ...(missingWorkspaces ? [`У ${missingWorkspaces} подключённых задач рабочая папка недоступна.`] : []),
        ...warnings,
      ];
      const catalog: HealthCheckResult = problems.length
        ? { name: "codex_catalog", state: "degraded", detail: `Найдено задач: ${tasks.length}. ${problems.join(" ").slice(0, 500)}` }
        : { name: "codex_catalog", state: "ok", detail: `Все настроенные каталоги прочитаны; найдено задач: ${tasks.length}.` };
      if (!this.desktop.isTaskArchived) return [catalog];
      const missing = this.store.bindings().filter(binding => binding.attached && binding.peerId !== null
        && !tasks.some(task => sameTask(task, binding)));
      const checks = await Promise.all(missing.map(async binding => {
        try {
          if (!await withTimeout(this.desktop.isTaskArchived!(binding), 5_000)) return null;
          return { name: `archived_binding:${binding.id}`, state: "failed", detail:
            `VK-беседа «${binding.title.slice(0, 120)}» привязана к архивной задаче (${binding.sourceLabel || binding.sourceId || ".codex"}). Выбери актуальную копию в менеджере либо отправь /detach в старой беседе; /open архив не восстановит.` } satisfies HealthCheckResult;
        } catch {
          return { name: `archive_lookup:${binding.id}`, state: "degraded", detail:
            `Не удалось проверить архивный статус отсутствующей в каталоге задачи «${binding.title.slice(0, 120)}».` } satisfies HealthCheckResult;
        }
      }));
      const found: HealthCheckResult[] = [];
      for (const check of checks) if (check) found.push(check);
      return [catalog, ...found];
    } catch { return [{ name: "codex_catalog", state: "failed", detail: "Каталог задач Codex не прочитан за 15 секунд." }]; }
  }

  private async checkGoals(current: () => boolean): Promise<HealthCheckResult> {
    if (!this.desktop.capabilities.goals) return { name: "codex_goals", state: "ok", detail: "Управление целями не включено в этом адаптере." };
    if (!this.desktop.getGoal || !this.desktop.setGoal || !this.desktop.clearGoal) return { name: "codex_goals", state: "failed", detail: "Адаптер объявил цели, но не предоставил полный интерфейс управления." };
    try {
      const bound = this.store.bindings().find(binding => binding.attached);
      const task = bound ?? (await withTimeout(this.desktop.listTasks(), 15_000))[0];
      if (!task) return { name: "codex_goals", state: "ok", detail: "API целей подключён; задач для безопасного чтения пока нет." };
      if (!current()) throw Error("Retired health probe");
      const readGoal = this.desktop.healthGoal ?? this.desktop.getGoal;
      const goal = await withTimeout(readGoal.call(this.desktop, task), 15_000);
      return { name: "codex_goals", state: "ok", detail: goal ? `API целей отвечает; прочитан статус ${goal.status}.` : "API целей отвечает; у проверенной задачи цели нет." };
    } catch { return { name: "codex_goals", state: "failed", detail: "Локальный API целей Codex не ответил за 15 секунд." }; }
  }

  private async checkCompatibility(force: boolean, checkedAt: number, current: () => boolean): Promise<HealthCheckResult> {
    if (!this.desktop.compatibility) return { name: "codex_live_api", state: "degraded", detail: "Адаптер не сообщает совместимость live API." };
    // Clients often finish starting after the bridge. On a failed probe only
    // refresh the read-only compatibility check on the next minute tick.
    const interval = this.compatibilityProbeFailed || (this.lastCompatibilityAt !== 0 && this.desktop.compatibility().state !== "ok")
      ? Math.min(this.compatibilityIntervalMs, 60_000) : this.compatibilityIntervalMs;
    if (this.desktop.checkCompatibility && (force ||
      checkedAt < this.lastCompatibilityAt || checkedAt - this.lastCompatibilityAt >= interval)) {
      this.lastCompatibilityAt = checkedAt;
      try {
        await withTimeout(this.desktop.checkCompatibility(), 20_000);
        this.compatibilityProbeFailed = false;
      } catch { this.compatibilityProbeFailed = true; }
    }
    if (this.compatibilityProbeFailed) return { name: "codex_live_api", state: "failed", detail: "Не удалось проверить подключение к клиенту Codex. Следующая проверка через минуту." };
    if (!current()) throw Error("Retired health probe");
    return compatibilityCheck(this.desktop.compatibility());
  }
}
