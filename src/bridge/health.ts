import { writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { diagnosticOutput } from "../lib/console-output.js";
import { sameTask, taskKey, type DesktopCompatibility, type CodexTasks } from "../core/codex-tasks.js";
import type { TaskStateRouteDiagnostic } from "../core/task-state.js";
import type { BridgeChat, BridgeHealthSnapshot, HealthCheckResult, HealthState, OwnerAccess } from "./contracts.js";
import { BridgeStore, type ConnectionDiagnostic } from "./store.js";
import type { QueuedInputHistoryCursor } from "../core/codex-tasks.js";
import { STAGED_FILE_PILOT_DISABLED, type StagedFilePilot } from "./config.js";
import type { PredecessorExitObservationSummary } from "../desktop/predecessor-exit-observation.js";

/** Only scanner metadata is surfaced; native cursors and exception text stay private. */
export interface QueueHistoryProgress {
  readonly taskKey: string;
  readonly cursor: QueuedInputHistoryCursor | null;
  readonly pages: number;
  readonly lastAttemptAt: number;
  readonly lastFailure: "history_unavailable" | "history_read_rejected" | "history_read_unavailable" |
    "history_read_too_large" | "scan_error" | "active_turn" | null;
  /** A complete read-only scan found no exact terminal turn; never settles the ACK. */
  readonly lastCompletedNoTerminalProofAt?: number | null;
  readonly queueObservation?: { readonly at: number; readonly generation: number; readonly empty: boolean | null };
  readonly nextAt: number;
}

export const HISTORICAL_QUEUE_ACK_AGE_MS = 24 * 60 * 60_000;
export const QUEUE_OBSERVATION_INTERVAL_MS = 10 * 60_000;

export interface RuntimeHealthState {
  readonly applicationChecks?: readonly HealthCheckResult[];
  readonly predecessorMaintenanceRestoration?: Readonly<{ state: "unchanged" | "binding-scope-changed" | "unavailable" }>;
  readonly predecessorExitObservation?: PredecessorExitObservationSummary;
  readonly startupAdmission?: Readonly<{ readonly kind: "predecessor-maintenance"; readonly fenceId: string;
    readonly snapshotSha256: string }>;
  readonly startedAt: number;
  readonly lastTickAt: number;
  readonly updateStartedAt: number | null;
  readonly maintenance?: readonly { readonly phase: string; readonly bindingId?: string; readonly startedAt: number }[];
  readonly stageMaintenance?: { readonly startedAt: number | null; readonly lastAttemptAt: number; readonly failed: boolean };
  readonly stageLedgerAudit?: { readonly lastAttemptAt: number; readonly eligibleCount: number; readonly ineligibleCount: number; readonly failed: boolean };
  readonly stagedFilePilot?: StagedFilePilot;
  readonly stopped: boolean;
  readonly activeBindings: number;
  readonly connectedBindings: number;
  readonly requiredBindings: number;
  readonly connectedRequiredBindings: number;
  readonly failedBindings?: number;
  readonly bindings?: readonly {
    readonly id: string;
    readonly title: string;
    readonly source: string;
    readonly status: string;
    readonly connected: boolean;
    /** Local acquisition ticket evidence, never a physical writer or input-readiness claim. */
    readonly legacyAcquisition?: "pending" | "unknown" | "abandoned" | null;
    /** Whether VKodex currently holds the Codex task stream lease. */
    readonly streamMode?: "attached" | "detached" | "unknown";
    readonly lastEventAt?: number | null;
    readonly leaseSince?: number | null;
    readonly lastConfirmedAt: number | null;
    readonly failure: "usageLimit" | "serverOverloaded" | "systemError" | null;
    readonly lastConnectionDiagnostic?: ConnectionDiagnostic | null;
    /** Local route evidence, never a claim of physical native writer ownership. */
    readonly route?: TaskStateRouteDiagnostic;
    readonly nativeCommandRoute?: boolean;
    readonly observationHandoff?: Readonly<{ operationId: string; firstSeenAt: number; generation: number }>;
    /** Opening the client is only an attempt; passive snapshot proves readiness. */
    readonly nativeObservationRecovery?: Readonly<{ readonly state:
      "attempted" | "opened" | "owner-present" | "discovery-unavailable" | "activation-unconfirmed" | "unknown" | "unsupported" |
      "ready" | "unavailable" | "recovered"; readonly at: number }>;
    /** Per-binding execution writer lifecycle evidence from the runtime. */
    readonly executionLifecycle?: Readonly<{
      readonly state: "checking" | "waiting-unload" | "released" | "blocked" | "unavailable";
      readonly at: number;
      readonly generation: number;
      readonly firstSeenAt?: number;
      readonly reason?: string;
      readonly reasonSinceAt?: number;
      readonly nextRetryAt?: number;
    }>;
  }[];
}

const severity: Record<HealthState, number> = { ok: 0, degraded: 1, failed: 2 };
const labels: Record<HealthState, string> = { ok: "OK", degraded: "DEGRADED", failed: "FAILED" };
const SQLITE_INTEGRITY_INTERVAL_MS = 15 * 60_000;

function aggregate(checks: readonly HealthCheckResult[]): HealthState {
  return checks.reduce<HealthState>((state, check) => severity[check.state] > severity[state] ? check.state : state, "ok");
}

function withTimeout<T>(work: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("health check timeout")), timeoutMs);
    timer.unref();
  });
  return Promise.race([work, timeout]).finally(() => { if (timer) clearTimeout(timer); });
}

function compatibilityCheck(value: DesktopCompatibility): HealthCheckResult {
  const state: HealthState = value.state === "ok" ? "ok" : value.state === "failed" ? "failed" : "degraded";
  return { name: "codex_live_api", state, detail: value.message };
}

export function formatHealthSummary(snapshot: BridgeHealthSnapshot): string {
  const lines = [
    `Health: ${labels[snapshot.state]}`,
    `Проверено: ${new Date(snapshot.checkedAt).toLocaleString("ru-RU")}`,
    `PID: ${snapshot.pid} · uptime: ${Math.round(snapshot.uptimeSeconds / 60).toLocaleString("ru-RU")} мин`,
    "",
    ...snapshot.checks.map(check => `[${labels[check.state]}] ${check.name}: ${check.detail}`),
  ];
  return lines.join("\n");
}

export class BridgeHealthMonitor {
  private checking: Promise<BridgeHealthSnapshot> | null = null;
  private checkingForced = false;
  private queuedForcedCheck: Promise<BridgeHealthSnapshot> | null = null;
  private sqliteIntegrity: { readonly checkedAt: number; readonly result: HealthCheckResult } | null = null;
  private lastCompatibilityAt = 0;
  private compatibilityProbeFailed = false;
  private criticalPendingId: number | null = null;
  private criticalPendingSince: number | null = null;

  constructor(
    private readonly access: OwnerAccess,
    private readonly desktop: CodexTasks,
    private readonly chat: BridgeChat,
    private readonly store: BridgeStore,
    private readonly runtime: () => RuntimeHealthState,
    private readonly healthFile?: string,
    private readonly now: () => number = Date.now,
    private readonly compatibilityIntervalMs = 10 * 60_000,
    private readonly workspaceExists: (workspace: string) => boolean = existsSync,
  ) {}

  check(force = false): Promise<BridgeHealthSnapshot> {
    if (this.checking) {
      if (!force || this.checkingForced) return this.checking;
      this.queuedForcedCheck ??= this.checking.catch(() => null).then(() => this.check(true))
        .finally(() => { this.queuedForcedCheck = null; });
      return this.queuedForcedCheck;
    }
    this.checkingForced = force;
    const startedAt = Date.now();
    let phase = "start";
    let pending: readonly string[] = [];
    const report = (kind: "slow" | "error" | "recovered", error?: unknown): void => {
      const failure = error as { name?: unknown; code?: unknown } | null;
      diagnosticOutput.write(`${JSON.stringify({
        level: kind === "error" ? 50 : 40, time: new Date().toISOString(), pid: process.pid,
        phase, pending, elapsedMs: Date.now() - startedAt,
        ...(failure ? { errorName: typeof failure.name === "string" ? failure.name : "unknown",
          errorCode: typeof failure.code === "string" ? failure.code : undefined } : {}),
        msg: `VKodex health check ${kind}`,
      })}\n`);
    };
    let slow = false;
    const timer = setTimeout(() => { slow = true; report("slow"); }, 30_000);
    timer.unref();
    this.checking = this.run(force, next => { phase = next; }, next => { pending = next; })
      .then(snapshot => { if (slow) report("recovered"); return snapshot; })
      .catch(error => { report("error", error); throw error; })
      .finally(() => { clearTimeout(timer); this.checking = null; this.checkingForced = false; });
    return this.checking;
  }

  private async run(force: boolean, setPhase: (phase: string) => void, setPending: (pending: readonly string[]) => void): Promise<BridgeHealthSnapshot> {
    const checkedAt = this.now();
    const checks: HealthCheckResult[] = [];

    setPhase("sqlite");
    const previousIntegrity = this.sqliteIntegrity;
    const deepCheckDue = force || !previousIntegrity || checkedAt < previousIntegrity.checkedAt
      || checkedAt - previousIntegrity.checkedAt >= SQLITE_INTEGRITY_INTERVAL_MS;
    if (deepCheckDue) {
      let result: HealthCheckResult;
      try {
        result = this.store.quickCheck()
          ? { name: "sqlite", state: "ok", detail: "База состояния прошла PRAGMA quick_check." }
          : { name: "sqlite", state: "failed", detail: "SQLite не подтвердил целостность базы состояния." };
      } catch { result = { name: "sqlite", state: "failed", detail: "База состояния недоступна для проверки." }; }
      this.sqliteIntegrity = { checkedAt, result };
    }
    const integrity = this.sqliteIntegrity!;
    checks.push(deepCheckDue ? integrity.result : {
      ...integrity.result,
      detail: `${integrity.result.detail} Последняя полная проверка ${Math.round((checkedAt - integrity.checkedAt) / 1_000)} с назад.`,
    });

    setPhase("runtime-and-store");
    const runtime = this.runtime();
    checks.push(...runtime.applicationChecks ?? []);
    if (runtime.startupAdmission) checks.push({ name: "startup_predecessor", state: "degraded",
      detail: "Проверка прежнего исполнителя не завершена. VK-ввод сохранён, но отправка, восстановление очереди и профильные RPC отключены. Автоматического снятия ограничения нет." });
    if (runtime.startupAdmission && runtime.predecessorMaintenanceRestoration) checks.push({
      name: "predecessor_quarantine_restoration", state: "degraded",
      detail: runtime.predecessorMaintenanceRestoration.state === "binding-scope-changed"
        ? "Карантин того же физического хранилища восстановлен после изменения привязок. Это не обновляет разрешение на остановку, не освобождает Desktop и не повторяет запросы."
        : runtime.predecessorMaintenanceRestoration.state === "unchanged"
          ? "Карантин восстановлен с прежней областью привязок. Автоматического снятия ограничения или повтора запросов нет."
          : "Подтверждение восстановления карантина недоступно. Это не считается освобождением прежнего исполнителя." });
    if (runtime.startupAdmission && runtime.predecessorExitObservation) {
      const observation = runtime.predecessorExitObservation;
      const selectedGone = ["original-exit-observed", "selected-exit-scoped"].includes(observation.state);
      checks.push({ name: "predecessor_exit_observation", state: "degraded",
        detail: selectedGone
          ? "Зафиксирован выход выбранных исходных процессов. Это не подтверждает отсутствие других исполнителей, отключение перезапуска или готовность Desktop. VK-ввод остаётся отложенным; старые запросы не повторяются."
          : observation.state === "captured"
            ? "Точные исходные процессы захвачены только для наблюдения. Разрешение на остановку и освобождение чатов из этого не следуют."
            : observation.state === "scope-changed"
              ? "Область привязок изменилась после наблюдения. Старое свидетельство не разрешает захват или повтор запроса."
              : "Выход прежних процессов ещё не подтверждён. Наблюдение не запускает повтор, RPC или автоматическую остановку." });
    }
    const clockReversed = checkedAt < runtime.lastTickAt ||
      runtime.updateStartedAt !== null && checkedAt < runtime.updateStartedAt;
    const tickAge = Math.max(0, checkedAt - runtime.lastTickAt);
    const updateAge = runtime.updateStartedAt === null ? 0 : Math.max(0, checkedAt - runtime.updateStartedAt);
    checks.push(runtime.stopped || tickAge > 10_000 || updateAge > 60_000
      ? { name: "runtime", state: "failed", detail: `Цикл моста не отвечает вовремя: tick ${Math.round(tickAge / 1_000)} с, update ${Math.round(updateAge / 1_000)} с.` }
      : clockReversed
        ? { name: "runtime", state: "degraded", detail: "Системное время сдвинулось назад; свежесть цикла не подтверждена." }
      : updateAge > 15_000
        ? { name: "runtime", state: "degraded", detail: `Обновление выполняется уже ${Math.round(updateAge / 1_000)} с.` }
        : { name: "runtime", state: "ok", detail: `Цикл активен; последний tick ${Math.round(tickAge / 1_000)} с назад.` });

    if (runtime.maintenance) {
      const pending = [...runtime.maintenance].sort((a, b) => a.startedAt - b.startedAt);
      const oldest = pending[0];
      const age = oldest ? Math.max(0, checkedAt - oldest.startedAt) : 0;
      checks.push({ name: "runtime_maintenance", state: age > 60_000 ? "failed" : age > 15_000 ? "degraded" : "ok",
        detail: age > 15_000 && oldest
          ? `Ожидает фоновый этап ${oldest.phase}${oldest.bindingId ? ` задачи ${oldest.bindingId}` : ""}: ${Math.round(age / 1_000)} с. Проверь доступность источника этого этапа; независимые задачи продолжают обслуживаться, повторная операция не запускается.`
          : `Фоновые этапы без просроченных ожиданий; выполняется ${pending.length}.` });
    }
    if (runtime.stageMaintenance) {
      const stage = runtime.stageMaintenance;
      const age = stage.startedAt === null ? 0 : Math.max(0, checkedAt - stage.startedAt);
      checks.push({ name: "stage_maintenance", state: age > 5 * 60_000 || stage.failed ? "degraded" : "ok",
        detail: age > 5 * 60_000 ? `Сверка незавершённых staged-резервов выполняется ${Math.round(age / 1_000)} с; автоматическая уборка копий отключена.`
          : stage.failed ? "Последняя сверка staged-резервов завершилась ошибкой; незавершённые записи сохраняют свою квоту, повтор будет позже."
            : stage.startedAt !== null ? "Идёт ограниченная сверка незавершённых staged-резервов; автоматическая уборка копий отключена."
              : stage.lastAttemptAt > 0 ? `Ограниченная сверка staged-резервов запланирована; последняя попытка ${new Date(stage.lastAttemptAt).toISOString()}. Автоматическая уборка копий отключена.`
                : "Ограниченная сверка staged-резервов запланирована; автоматическая уборка копий отключена." });
    }

    const stageStorage = this.store.stageStorageStats();
    const stagedPilot = runtime.stagedFilePilot ?? STAGED_FILE_PILOT_DISABLED;
    checks.push({ name: "stage_pilot", state: "ok", detail: stagedPilot.mode === "single-chat"
      ? `Изолированная staging-пилот включена только для VK peer ${stagedPilot.peerId}; автоматическая уборка staged-копий отключена.`
      : stagedPilot.mode === "all-chats"
        ? "Подготовка неизменных staged-копий включена для всех бесед; автоматическая уборка staged-копий отключена."
      : "Изолированная staging-пилот отключена; новые файлы отправляются из исходных байтов, автоматическая уборка staged-копий отключена." });
    const pendingAge = stageStorage.oldestPendingAt === null ? 0 : Math.max(0, checkedAt - stageStorage.oldestPendingAt);
    const atStageQuota = stageStorage.chargedBytes >= 2 * 1024 * 1024 * 1024 || stageStorage.chargedCount >= 2_048;
    const stageState: HealthState = stageStorage.legacyUnaccounted || atStageQuota || pendingAge > 10 * 60_000 ? "degraded" : "ok";
    checks.push({ name: "stage_storage", state: stageState,
      detail: `Учтено staged-файлов: ${stageStorage.chargedCount}, ${stageStorage.chargedBytes} байт; `
        + `неподтверждённых переносов: ${stageStorage.pendingCount}, ${stageStorage.pendingBytes} байт`
        + (stageStorage.pendingCount ? `, старейший ожидает ${Math.round(pendingAge / 1_000)} с` : "")
        + (atStageQuota ? "; квота staging исчерпана" : "")
        + (stageStorage.legacyUnaccounted ? "; есть неучтённые legacy-записи, объёмы — нижняя граница" : "") + "." });
    const stageAudit = runtime.stageLedgerAudit;
    checks.push({ name: "stage_ledger", state: stageAudit?.failed ? "degraded" : "ok",
      detail: !stageAudit || stageAudit.lastAttemptAt <= 0
        ? "Read-only аудит staged-реестра ещё не выполнялся; автоматическая уборка копий отключена."
        : stageAudit.failed
          ? "Последний Read-only аудит staged-реестра завершился ошибкой; записи сохранены без изменений."
          : `Read-only аудит очередной ограниченной партии staged-реестра: пригодно для ручной проверки ${stageAudit.eligibleCount}, непригодно ${stageAudit.ineligibleCount}; автоматическая уборка копий отключена.` });

    const delivery = this.store.deliveryHealth(checkedAt);
    if (delivery.criticalPending === 0) {
      this.criticalPendingId = null; this.criticalPendingSince = null;
    } else if (this.criticalPendingId !== delivery.criticalOldestId) {
      this.criticalPendingId = delivery.criticalOldestId; this.criticalPendingSince = checkedAt;
    }
    const criticalAge = this.criticalPendingSince === null ? 0 : checkedAt - this.criticalPendingSince;
    const unresolvedFailure = delivery.lastFailure && delivery.lastFailure.at > (delivery.lastSuccessAt ?? 0) ? delivery.lastFailure : null;
    // A stuck answer or control panel is a hard delivery failure. Commentary and
    // activity edits are intentionally lossy and must never turn the whole bridge
    // FAILED, although a VK rate-limit remains visible as DEGRADED.
    const deliveryState: HealthState = criticalAge > 5 * 60_000
      ? "failed"
      : delivery.pauseRemainingMs > 0 || criticalAge > 30_000 || unresolvedFailure !== null
        ? "degraded"
        : "ok";
    const failureDetail = unresolvedFailure ? ` Последний сбой: ${unresolvedFailure.type}, ${unresolvedFailure.kind}/${unresolvedFailure.operation}.` : "";
    checks.push({
      name: "vk_delivery",
      state: deliveryState,
      detail: delivery.pauseRemainingMs > 0
        ? `VK ограничил частоту; повтор через ${Math.ceil(delivery.pauseRemainingMs / 1_000)} с. Очередь: ${delivery.criticalPending} важных, ${delivery.streamPending} фоновых.${failureDetail}`
        : `Очередь: ${delivery.criticalPending} важных, ${delivery.streamPending} фоновых; отменённых записей: ${delivery.inactivePending}${criticalAge ? `; важные ожидают ${Math.round(criticalAge / 1_000)} с` : ""}.${failureDetail}`,
    });

    const held = this.store.deferredMirrors({ includeLegacy: false })
      .filter(item => this.store.getBinding(item.bindingId)?.attached);
    const overdue = held.filter(item => item.firstSeenAt === null || checkedAt - item.firstSeenAt > 10_000);
    checks.push({ name: "codex_mirror", state: overdue.length ? "degraded" : "ok",
      detail: overdue.length
        ? `Промежуточные сообщения задержаны до очереди VK: ${overdue.length} ход(а). Проверь обработку буфера наблюдения.`
        : `Зависших промежуточных сообщений нет; короткого упорядочивания ожидают ${held.length} ход(а).` });

    const connectedState: HealthState = runtime.connectedRequiredBindings < runtime.requiredBindings ? "degraded" : "ok";
    const detached = (runtime.bindings ?? []).filter(binding => binding.streamMode === "detached").length;
    const leased = (runtime.bindings ?? []).filter(binding => binding.streamMode === "attached").length;
    const detachedTitles = (runtime.bindings ?? []).filter(binding => binding.streamMode === "detached").map(binding => `«${binding.title.slice(0, 80)}»`);
    checks.push({ name: "codex_streams", state: connectedState,
      detail: `Live-подключений: ${runtime.connectedBindings} из ${runtime.activeBindings}; локальных аренд потока VKodex: ${leased}; выполняющиеся или ожидающие ответа: ${runtime.connectedRequiredBindings} из ${runtime.requiredBindings}; освобождённых после хода: ${detached}${detachedTitles.length ? ` (${detachedTitles.join(", ")})` : ""}. Локальная аренда не подтверждает физического native writer; остальные беседы подключатся при активности.` });
    const failedTasks = runtime.failedBindings ?? 0;
    checks.push({ name: "codex_tasks", state: failedTasks ? "degraded" : "ok",
      detail: failedTasks ? `Задач с ошибкой Codex: ${failedTasks}. Проверь /menu и /limits в соответствующей беседе. Это состояние задач, а не обрыв VK.` : "У подключённых задач нет подтверждённых системных ошибок Codex." });
    const uncertainPrompts = this.store.uncertainPromptStats();
    const uncertainAge = uncertainPrompts.oldestAt === null ? 0 : Math.max(0, checkedAt - uncertainPrompts.oldestAt);
    checks.push({ name: "codex_uncertain_inputs", state: uncertainAge > 10 * 60_000 ? "failed" : uncertainPrompts.count ? "degraded" : "ok",
      detail: uncertainPrompts.count
        ? `Запросов без подтверждения: ${uncertainPrompts.count}; старейший ожидает ${Math.round(uncertainAge / 1_000)} с. Мост сверяет clientUserMessageId с историей Codex; промпты автоматически не дублируются.`
        : "Новых запросов с неизвестным результатом отправки нет." });
    // Health reads only bridge metadata. Never activate, open or switch a client to check a goal.
    let pendingGoals = 0;
    let oldestGoal = checkedAt;
    for (const binding of this.store.bindings()) {
      let marker;
      try { marker = this.store.getValue<{ phase?: string; proof?: unknown; requestedAt?: number }>(`goal-continuation:${binding.id}`); }
      catch { continue; }
      if (!marker?.proof || marker.phase !== "activating" && marker.phase !== "sending" && marker.phase !== "uncertain") continue;
      pendingGoals++;
      if (typeof marker.requestedAt === "number" && Number.isSafeInteger(marker.requestedAt))
        oldestGoal = Math.min(oldestGoal, marker.requestedAt);
    }
    if (pendingGoals) {
      const age = Math.max(0, checkedAt - oldestGoal);
      checks.push({ name: "codex_goal_resumes", state: age >= 600_000 ? "failed" : age >= 15_000 ? "degraded" : "ok",
        detail: `Запусков целей без квитанции: ${pendingGoals}. Старейший ожидает ${Math.floor(age / 1_000)} с. Повторная отправка отключена.` });
    }
    const inputBatches = this.store.inputBatchStats();
    const batchAge = inputBatches.oldestAt === null ? 0 : Math.max(0, checkedAt - inputBatches.oldestAt);
    checks.push({ name: "vk_inbound_batches", state: batchAge > 2 * 60_000 ? "failed" : batchAge > 30_000 ? "degraded" : "ok",
      detail: inputBatches.count
        ? `Пачек длинных VK-запросов: ${inputBatches.count}; отправляются: ${inputBatches.dispatching}; старейшая ожидает ${Math.round(batchAge / 1_000)} с. Мост восстановит подготовленную пачку, но не повторит потенциально принятую Codex.`
        : "Зависших частей длинных VK-запросов нет." });
    const replayable = this.store.replayableInputStats();
    const replayAge = replayable.oldestAt === null ? 0 : Math.max(0, checkedAt - replayable.oldestAt);
    const recoveryError = this.store.getValue<{ at: number }>("inbound-recovery-error");
    checks.push({ name: "vk_inbound_journal",
      state: recoveryError || replayAge > 10 * 60_000 ? "failed" : replayable.count ? "degraded" : "ok",
      detail: recoveryError ? "Журнал входящих VK-запросов не удалось восстановить. Автоматическая отправка остановлена для повреждённых записей."
        : replayable.count ? `Сохранённых запросов до отправки: ${replayable.count}; старейший ожидает ${Math.round(replayAge / 1_000)} с. `
          + (runtime.startupAdmission ? "Отправка отложена проверкой прежнего исполнителя; автоматический повтор отключён."
            : "Мост повторяет только запросы без начатой отправки.")
          : "Необработанных входящих VK-запросов нет." });
    for (const binding of runtime.bindings ?? []) {
      if (binding.legacyAcquisition) {
        const detail = binding.legacyAcquisition === "pending"
          ? "Подключение к задаче выполняется; результат пока ожидается."
          : binding.legacyAcquisition === "unknown"
            ? "Исход подключения к задаче неизвестен после ошибки или тайм-аута; повторный запуск заблокирован до доказательства."
            : "Поздний ответ подтвердил прежнее подключение после потери потока; освобождение прежнего исполнения ещё не доказано.";
        checks.push({ name: `codex_legacy_acquisition:${binding.id}`,
          state: binding.legacyAcquisition === "pending" ? "ok" : "degraded",
          detail: `«${binding.title.slice(0, 120)}»: ${detail} Это локальная запись, не доказательство физического native writer или готовности ввода.` });
      }
      const diagnostic = binding.lastConnectionDiagnostic;
      const lifecycle = binding.executionLifecycle;
      if (lifecycle) {
        const at = Number.isSafeInteger(lifecycle.at) && Math.abs(lifecycle.at) <= 8.64e15
          ? new Date(lifecycle.at).toISOString() : "время неизвестно";
        const generation = Number.isSafeInteger(lifecycle.generation) && lifecycle.generation >= 0
          ? lifecycle.generation : "неизвестно";
        const detail = lifecycle.state === "checking"
          ? "Проверка состояния исполнения ещё идёт; освобождение native writer не подтверждено."
          : lifecycle.state === "waiting-unload"
            ? "Ожидается выгрузка исполнения; освобождение native writer не подтверждено."
            : lifecycle.state === "blocked"
              ? "Безопасное освобождение запрещено: полная quiescence не доказана (работа, неизвестный результат или изменившееся подключение). Writer не объявлен освобождённым."
              : lifecycle.state === "unavailable"
                ? "Состояние исполнения недоступно; освобождение writer не доказано."
                : "Освобождение исполнения подтверждено для этого binding и поколения; это не подтверждает доступность всей Desktop/native UI.";
        const nativeReady = binding.nativeCommandRoute === true && binding.connected && binding.route?.kind === "native-observer";
        const age = Number.isFinite(lifecycle.firstSeenAt) ? Math.max(0, Math.floor((this.now() - lifecycle.firstSeenAt!) / 1_000)) : null;
        const retry = Number.isFinite(lifecycle.nextRetryAt) ? Math.max(0, Math.ceil((lifecycle.nextRetryAt! - this.now()) / 1_000)) : null;
        const reasons: Record<string, string> = {
          "active-local": "есть активная работа или меняется локальная подписка",
          "unknown-local": "результат прежней операции ещё не сверён",
          "generation-mismatch": "исходная сессия исполнителя недоступна",
          "predecessor-unverified": "прежний исполнитель после перезапуска ещё не проверен",
          "family-pagination-incomplete": "полный состав дочерних задач не подтверждён",
          "child-active": "корневая или дочерняя задача выполняется",
          "goal-active": "цель может запускать следующие ходы",
          "queue-pending": "штатная очередь не пуста",
          "receipt-unknown": "завершение прежнего запроса не подтверждено",
          "unload-retention-window": "ожидается безопасная выгрузка Codex; частые проверки могут продлевать удержание",
          "read-failure": "не удалось получить доказательство состояния исполнителя",
        };
        checks.push({ name: `codex_execution_lifecycle:${binding.id}`,
          state: nativeReady || lifecycle.state === "released" ? "ok" : "degraded",
          detail: `«${binding.title.slice(0, 120)}»: ${nativeReady
            ? "Native-подключение подтверждено; прежний legacy исполнитель остаётся заблокирован. Запись освобождения ниже историческая. " : ""}${detail} Наблюдение ${at}; поколение ${generation}.`
            + (lifecycle.reason ? ` Причина: ${reasons[lifecycle.reason] ?? "не классифицирована"}.` : "")
            + (age === null ? "" : ` Возраст случая: ${age} с.`)
            + (retry === null ? "" : ` Следующая проверка не раньше чем через ${retry} с.`) });
      } else if (binding.connected && binding.streamMode === "attached" && binding.route?.kind === "app-server") {
        checks.push({ name: `codex_native_access:${binding.id}`, state: "degraded",
          detail: `«${binding.title.slice(0, 120)}»: подключённая legacy execution subscription через App Server не подтверждает совместный native доступ или освобождение writer; lifecycle-факт для этого binding отсутствует.` });
      }
      if (binding.observationHandoff) checks.push({ name: `codex_observation_handoff:${binding.id}`, state: "degraded",
        detail: `«${binding.title.slice(0, 120)}»: передача в native клиент ещё не завершена; VK-привязка сохранена. Ожидание ${Math.max(0, Math.floor((this.now() - binding.observationHandoff.firstSeenAt) / 1_000))} с.` });
      if (!binding.connected && diagnostic && ["running", "approval"].includes(binding.status)) {
        const date = Number.isFinite(diagnostic.at) ? new Date(diagnostic.at) : new Date(Number.NaN);
        const at = Number.isFinite(date.getTime()) ? date.toISOString() : "время неизвестно";
        checks.push({ name: `codex_connection_diagnostic:${binding.id}`, state: "degraded",
          detail: `«${binding.title.slice(0, 120)}»: ${at}; этап ${diagnostic.phase}; результат ${diagnostic.outcome}` +
            `${diagnostic.reason ? `; причина ${diagnostic.reason}` : ""}` +
            `${diagnostic.routeGeneration !== undefined ? `; поколение ${diagnostic.routeGeneration}` : ""}` +
            `${diagnostic.elapsedMs !== undefined ? `; длительность ${diagnostic.elapsedMs} мс` : ""}. Журнал последних 32 переходов хранится в локальной БД.` });
      }
      if (binding.connected && binding.route) {
        const route = binding.route;
        const label = route.kind === "native-observer" ? "наблюдатель native" : route.kind === "app-server" ? "канал App Server" : "не подтверждён";
        checks.push({ name: `codex_route_evidence:${binding.id}`, state: "ok",
          detail: `«${binding.title.slice(0, 120)}»: маршрут ${label}; локальное поколение маршрута процесса ${route.routeGeneration ?? "неизвестно"}${route.nativeOwnerClientId ? `; native owner client ${route.nativeOwnerClientId}` : ""}. Это доказательство маршрута, а не физического writer.` });
      }
      const routeFailure = this.store.routeFailure(binding.id);
      const activeOrCommandFailure = ["running", "approval"].includes(binding.status)
        || routeFailure?.origin === "command" || (binding.status === "unavailable" && routeFailure?.activeTurn === true);
      if (!binding.connected && binding.route?.failureClass && activeOrCommandFailure) {
        const route = binding.route;
        const selection = route.selection === "native-discovered" ? "native после обнаружения клиента"
          : route.selection === "native-after-owner-rejection" ? "native после отказа профильного владельца"
            : route.selection === "owner-discovery-failed" ? "обнаружение native владельца"
              : "первичный профильный канал";
        const failure = route.failureClass === "owner-busy" ? "профиль занят другим клиентом"
          : route.failureClass === "task-not-open" ? "задача не открыта в клиенте"
            : route.failureClass === "desktop-unavailable" ? "клиент Codex недоступен"
              : "неизвестный отказ";
        checks.push({ name: `codex_route_attempt:${binding.id}`, state: "degraded",
          detail: `«${binding.title.slice(0, 120)}»: маршрут ${selection}; класс отказа: ${failure}; локальное поколение попытки ${route.routeGeneration ?? "неизвестно"}. Причина очищена от деталей транспорта; это не доказательство физического writer.` });
      }
      if (binding.nativeObservationRecovery && (activeOrCommandFailure ||
        ["ready", "recovered"].includes(binding.nativeObservationRecovery.state))) {
        const recovery = binding.nativeObservationRecovery;
        checks.push({ name: `codex_native_observation_recovery:${binding.id}`,
          state: recovery.state === "ready" || recovery.state === "recovered" ? "ok" : "degraded",
          detail: recovery.state === "ready"
            ? "Наблюдение native восстановлено подтверждённым пассивным снимком; отклонённый VK-запрос не повторялся."
            : recovery.state === "recovered"
              ? "Наблюдение native ранее восстановлено пассивным снимком; свежесть текущего соединения проверяется отдельно. Отклонённый VK-запрос не повторялся."
            : recovery.state === "discovery-unavailable"
              ? "Проверка native-владельца временно недоступна; запуск клиента не выполнялся. Health повторит проверку после паузы не менее 60 с. Отклонённый VK-запрос не повторялся."
            : recovery.state === "activation-unconfirmed"
              ? "Native-владелец ещё не подтверждён. Повторное открытие ограничено интервалом или лимитом попыток; health продолжает проверять подключение без новых окон и повторов рабочего запроса."
            : `Восстановление native-наблюдения: ${recovery.state}; открытие клиента и локальная аренда не доказывают готовность. Отклонённый VK-запрос не повторялся.` });
      }
      if (routeFailure?.origin === "command") {
        const at = Number.isSafeInteger(routeFailure.at) && Math.abs(routeFailure.at) <= 8.64e15
          ? new Date(routeFailure.at).toISOString() : "неизвестно";
        checks.push({ name: `codex_route:${binding.id}`, state: "failed",
          detail: `«${binding.title.slice(0, 120)}» (${binding.source}): последний запрос отклонён до отправки, потому что профильный владелец не смог получить задачу, а подключение клиента, который удерживает её, недоступно; сбой ${at}. Закрой задачу в другом клиенте либо восстанови его адаптер. После успешного подключения проверка снимется автоматически.` });
      }
      const rolloutFailure = this.store.getValue<{ at: number; kind: "recordTooLarge" | "readFailed" | "historyRebuilt" | "lineageUnverified" }>(`rollout-failure:${binding.id}`);
      const failureAt = rolloutFailure && Number.isSafeInteger(rolloutFailure.at) && Math.abs(rolloutFailure.at) <= 8.64e15
        ? new Date(rolloutFailure.at).toISOString() : "неизвестно";
      if (rolloutFailure) checks.push({ name: `rollout_recovery:${binding.id}`,
        state: rolloutFailure.kind === "readFailed" ? "degraded" : "failed",
        detail: `«${binding.title.slice(0, 120)}» (${binding.source}): резервное чтение истории ${rolloutFailure.kind === "recordTooLarge"
          ? "остановлено на записи больше безопасного предела" : rolloutFailure.kind === "lineageUnverified"
            ? "остановлено: новая ветка истории не продолжает подтверждённую границу; нужна сверка после native edit/revert" : rolloutFailure.kind === "historyRebuilt"
            ? "обнаружило пересобранную ветку; без снимка владельца доставляются только подтверждённые VK-ходы, чтобы не повторить старые ответы"
            : "не удалось завершить"}; последний сбой ${failureAt}. Живое подключение повторяется; сообщения не следует дублировать вручную.` });
      const acceptedTurns = this.store.acceptedTurns(binding.id);
      const acceptedAt = this.store.oldestAcceptedTurnAt(binding.id);
      const legacyKey = `health:legacy-accepted:${binding.id}`;
      let legacySince: number | null = null;
      if (acceptedTurns.length && acceptedAt === null) {
        // Older accepted operations have no input timestamp. Persist the first
        // observation so a bridge restart cannot reset their alert grace period.
        const signature = JSON.stringify(acceptedTurns.map(turn => turn.turnId).sort());
        const previous = this.store.getValue<{ signature: string; firstSeenAt: number }>(legacyKey);
        if (previous?.signature === signature) legacySince = previous.firstSeenAt;
        else { legacySince = checkedAt; this.store.setValue(legacyKey, { signature, firstSeenAt: checkedAt }); }
      } else if (this.store.getValue(legacyKey) !== null) this.store.setValue(legacyKey, null);
      const acceptedAge = Math.max(0, checkedAt - (acceptedAt ?? legacySince ?? checkedAt));
      const threshold = acceptedAt === null ? 5 * 60_000 : 2 * 60_000;
      if (acceptedTurns.length && acceptedAge > threshold && ["idle", "failed", "interrupted", "unavailable"].includes(binding.status)) {
        const state: HealthState = binding.status === "unavailable" ? "degraded" : "failed";
        checks.push({ name: `codex_pending_final:${binding.id}`, state,
          detail: `«${binding.title.slice(0, 120)}» (${binding.source}): принятый VK-запрос остаётся без подтверждения завершения ${Math.round(acceptedAge / 1_000)} с при состоянии Codex «${binding.status}». Мост сверяет историю и не повторяет запрос автоматически.` });
      }
      const queued = this.store.queuedInputs(binding.id);
      const storedBinding = this.store.getBinding(binding.id);
      const queuedChecks = queued.map(operation => {
        try {
          const progress = this.store.getValue<QueueHistoryProgress>(`queue-history:${binding.id}:${operation.operationId}`);
          return { operation, current: storedBinding && progress?.taskKey === taskKey(storedBinding) ? progress : null };
        } catch { return { operation, current: null }; }
      });
      const generation = this.store.streamGeneration(binding.id);
      const historical = queuedChecks.filter(({ operation, current }) => {
        const observation = current?.queueObservation;
        return checkedAt - operation.acceptedAt >= HISTORICAL_QUEUE_ACK_AGE_MS
          && Number.isSafeInteger(current?.lastCompletedNoTerminalProofAt)
          && (current?.lastCompletedNoTerminalProofAt ?? 0) >= operation.acceptedAt
          && (current?.lastCompletedNoTerminalProofAt ?? Infinity) <= checkedAt
          && observation?.empty === true && observation.generation === generation
          && Number.isSafeInteger(observation.at) && observation.at >= operation.acceptedAt
          && observation.at <= checkedAt && checkedAt - observation.at <= 2 * QUEUE_OBSERVATION_INTERVAL_MS;
      });
      const historicalIds = new Set(historical.map(({ operation }) => operation.operationId));
      const awaiting = queued.filter(operation => !historicalIds.has(operation.operationId));
      const queuedAge = awaiting.length ? Math.max(0, checkedAt - Math.min(...awaiting.map(item => item.acceptedAt))) : 0;
      // /health is sent through VK as one message; keep this diagnostic bounded.
      for (const [index, { current }] of queuedChecks.slice(0, 4).entries()) {
        const pages = current && Number.isSafeInteger(current.pages) ? Math.min(5_000, Math.max(0, current.pages)) : 0;
        const failure = current?.lastFailure === "history_unavailable" ||
          current?.lastFailure === "history_read_rejected" ||
          current?.lastFailure === "history_read_unavailable" ||
          current?.lastFailure === "history_read_too_large" ||
          current?.lastFailure === "scan_error" || current?.lastFailure === "active_turn"
          ? current.lastFailure : null;
        const attempt = current && Number.isSafeInteger(current.lastAttemptAt) && current.lastAttemptAt >= 0 && current.lastAttemptAt <= 8.64e15
          ? new Date(current.lastAttemptAt).toISOString() : "ещё не было";
        const nextAt = current && Number.isSafeInteger(current.nextAt) && current.nextAt >= 0 && current.nextAt <= 8.64e15
          ? new Date(current.nextAt).toISOString() : "не назначена";
        const negativeTimestamp = current?.lastCompletedNoTerminalProofAt;
        const negativeAt = typeof negativeTimestamp === "number" && Number.isSafeInteger(negativeTimestamp)
          && negativeTimestamp >= 0 && negativeTimestamp <= 8.64e15
          ? new Date(negativeTimestamp).toISOString() : null;
        checks.push({ name: `codex_queue_scan:${binding.id}:${index + 1}`, state: "ok",
          detail: `Сверка ACK ${index + 1}/${queued.length}: страниц не менее ${pages}; последняя попытка ${attempt}; ошибка ${failure ?? "нет"}; следующая попытка ${nextAt}.${negativeAt ? ` Последний полный проход ${negativeAt} завершён без терминального доказательства.` : ""}` });
      }
      if (queued.length > 4) checks.push({ name: `codex_queue_scan_more:${binding.id}`, state: "ok",
        detail: `Ещё ${queued.length - 4} ACK ожидают сверки; подробности ограничены первыми 4.` });
      if (historical.length) checks.push({ name: `codex_queue_history:${binding.id}`, state: "ok",
        detail: `«${binding.title.slice(0, 120)}» (${binding.source}): старых квитанций с неизвестным исходом: ${historical.length}. Последняя проверка показала пустую очередь Codex; история не подтвердила завершение. Квитанции сохранены.` });
      if (awaiting.length && queuedAge > 2 * 60_000 && ["idle", "failed", "interrupted", "unavailable"].includes(binding.status)) {
        checks.push({ name: `codex_native_queue:${binding.id}`, state: binding.status === "unavailable" ? "degraded" : "failed",
          detail: `«${binding.title.slice(0, 120)}» (${binding.source}): для ${awaiting.length} VK-запрос(а) сохранены локальные подтверждения thread/queue/add; переход в ход не подтверждён в течение ${Math.round(queuedAge / 1_000)} с (состояние «${binding.status}»). Требуется доказательство исхода из очереди или истории Codex. VKodex не запускает и не повторяет запросы самостоятельно.` });
      }
      const actionableFailure = binding.failure !== null
        && (binding.connected || binding.streamMode !== "detached" || ["running", "approval"].includes(binding.status));
      if (!actionableFailure && (binding.connected || !["running", "approval"].includes(binding.status))) continue;
      const problem = binding.failure === "usageLimit" ? "последний ход завершился из-за лимита аккаунта"
        : binding.failure === "serverOverloaded" ? "последний ход остановлен: выбранная модель была перегружена"
        : binding.failure === "systemError" ? "последний ход завершился системной ошибкой Codex"
          : "нет подтверждённой связи с владельцем выполняющейся задачи";
      const lastSeen = binding.lastConfirmedAt === null ? "подтверждения ещё не было"
        : `последнее подтверждение ${new Date(binding.lastConfirmedAt).toISOString()}`;
      const next = binding.connected
        ? binding.failure === "usageLimit"
          ? "Связь с задачей подтверждена; проверь текущие лимиты через /limits и повтори запрос, если лимит уже восстановился."
          : binding.failure === "serverOverloaded"
            ? "Выбери другую модель или повтори позже; прежний ход не повторяется автоматически."
          : "Связь с задачей подтверждена; проверь /menu задачи перед повтором запроса."
        : "Связь не подтверждена; мост повторяет подключение, проверь /menu задачи.";
      checks.push({ name: `codex_task:${binding.id}`, state: binding.failure === "systemError" ? "failed" : "degraded",
        detail: `«${binding.title.slice(0, 120)}» (${binding.source}): ${problem}; ${lastSeen}. ${next}` });
    }

    const transfers = this.store.transfers().filter(record => !["complete", "cancelled"].includes(record.phase));
    const blockedTransfers = transfers.filter(record => record.blocked || record.version !== 2);
    const staleTransfers = transfers.filter(record => checkedAt - (record.updatedAt ?? record.startedAt) > 15 * 60_000);
    const failedTransfers = transfers.some(record => record.version === 2 && (record.blocked || staleTransfers.includes(record)));
    checks.push({ name: "task_transfers", state: failedTransfers ? "failed" : transfers.length ? "degraded" : "ok",
      detail: transfers.length ? `Незавершённых переносов: ${transfers.length}; требуют проверки: ${blockedTransfers.length}; без прогресса более 15 мин: ${staleTransfers.length}. Этапы и причины доступны через /menu соответствующей задачи.` : "Незавершённых переносов нет." });
    for (const record of transfers.filter(record => record.blocked || staleTransfers.includes(record))) {
      const reason = record.blockedReason === "sourceChanged" ? "После копирования изменились история или цель источника; автоматическая архивация запрещена."
        : record.blockedReason === "archiveUnknown" ? "Результат архивации неизвестен; выполняется только проверка чтением."
          : record.blockedReason === "archiveOwner" ? "Ожидается безопасная готовность клиента-владельца для архивации."
            : record.blocked ? "Операция требует проверки; автоматический повтор остановлен."
              : "Этап не продвинулся более 15 минут.";
      checks.push({ name: `transfer:${record.id}`, state: record.blocked ? "failed" : "degraded",
        detail: `«${record.source.title.slice(0, 120)}»: этап ${record.step ?? record.phase}, последнее изменение ${new Date(record.updatedAt ?? record.startedAt).toISOString()}. ${reason} /menu задачи — подробности.` });
    }

    setPhase("external-checks");
    const active = new Set(runtime.startupAdmission ? ["vk"] : ["vk", "catalog", "goals", "compatibility", "owner-adapters"]);
    setPending([...active]);
    const checked = async <T>(name: string, run: () => Promise<T>): Promise<T> => {
      try { return await run(); }
      finally { active.delete(name); setPending([...active]); }
    };
    const [vkResult, catalogResult, goalsResult, compatibilityResult, ownerAdapters] = await Promise.all([
      checked("vk", () => this.checkVk()), runtime.startupAdmission ? Promise.resolve([]) : checked("catalog", () => this.checkCatalog()),
      runtime.startupAdmission ? Promise.resolve({ name: "goals", state: "degraded" as const,
        detail: "Native goal RPC отложен проверкой прежнего исполнителя." }) : checked("goals", () => this.checkGoals()),
      runtime.startupAdmission ? Promise.resolve({ name: "codex_live_api", state: "degraded" as const,
        detail: "Native readiness не проверяется профильным RPC в режиме predecessor maintenance." })
        : checked("compatibility", () => this.checkCompatibility(force, checkedAt)),
      runtime.startupAdmission ? Promise.resolve([]) : checked("owner-adapters", () => this.checkOwnerAdapters(runtime)),
    ]);
    checks.push(...vkResult, ...catalogResult, goalsResult, compatibilityResult, ...ownerAdapters);

    setPhase("persist");
    setPending([]);
    let snapshot: BridgeHealthSnapshot = {
      state: aggregate(checks), checkedAt, pid: process.pid,
      uptimeSeconds: Math.max(0, (checkedAt - runtime.startedAt) / 1_000), checks,
    };
    this.store.setValue("health:latest", snapshot);
    if (this.healthFile) {
      try { await writeFile(this.healthFile, `${JSON.stringify(snapshot, null, 2)}\n`, { encoding: "utf8", mode: 0o600 }); }
      catch {
        const next = [...checks, { name: "health_file", state: "failed", detail: "Не удалось обновить локальный health-файл." } satisfies HealthCheckResult];
        snapshot = { ...snapshot, state: aggregate(next), checks: next };
        this.store.setValue("health:latest", snapshot);
      }
    }
    setPhase("notify");
    this.notifyTransition(snapshot);
    return snapshot;
  }

  private async checkVk(): Promise<readonly HealthCheckResult[]> {
    if (!this.chat.health) return [{ name: "vk", state: "degraded", detail: "VK-адаптер не предоставляет активную проверку." }];
    try {
      const result = await withTimeout(this.chat.health(), 20_000);
      return result.length ? result : [{ name: "vk", state: "failed", detail: "VK-адаптер вернул пустой результат проверки." }];
    } catch { return [{ name: "vk", state: "failed", detail: "VK API не завершил безопасную проверку за 20 секунд." }]; }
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

  private async checkCatalog(): Promise<readonly HealthCheckResult[]> {
    try {
      const tasks = await withTimeout(this.desktop.listTasks(), 15_000);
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

  private async checkGoals(): Promise<HealthCheckResult> {
    if (!this.desktop.capabilities.goals) return { name: "codex_goals", state: "ok", detail: "Управление целями не включено в этом адаптере." };
    if (!this.desktop.getGoal || !this.desktop.setGoal || !this.desktop.clearGoal) return { name: "codex_goals", state: "failed", detail: "Адаптер объявил цели, но не предоставил полный интерфейс управления." };
    try {
      const bound = this.store.bindings().find(binding => binding.attached);
      const task = bound ?? (await withTimeout(this.desktop.listTasks(), 15_000))[0];
      if (!task) return { name: "codex_goals", state: "ok", detail: "API целей подключён; задач для безопасного чтения пока нет." };
      const readGoal = this.desktop.healthGoal ?? this.desktop.getGoal;
      const goal = await withTimeout(readGoal.call(this.desktop, task), 15_000);
      return { name: "codex_goals", state: "ok", detail: goal ? `API целей отвечает; прочитан статус ${goal.status}.` : "API целей отвечает; у проверенной задачи цели нет." };
    } catch { return { name: "codex_goals", state: "failed", detail: "Локальный API целей Codex не ответил за 15 секунд." }; }
  }

  private async checkCompatibility(force: boolean, checkedAt: number): Promise<HealthCheckResult> {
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
    return compatibilityCheck(this.desktop.compatibility());
  }

  private notifyTransition(snapshot: BridgeHealthSnapshot): void {
    const notified = this.store.getValue<HealthState>("health:last-notified-state");
    const issueStates = this.store.getValue<Record<string, HealthState>>("health:last-notified-issues") ?? {};
    const previousRuns = this.store.getValue<Record<string, number>>("health:issue-runs") ?? {};
    const issues = snapshot.checks.filter(check => check.state !== "ok");
    const issueRuns: Record<string, number> = {};
    const activeIssues: Record<string, HealthState> = {};
    for (const issue of issues) {
      const key = `${issue.name}:${issue.state}`;
      issueRuns[key] = (previousRuns[key] ?? 0) + 1;
      if (issueStates[issue.name]) activeIssues[issue.name] = severity[issue.state] < severity[issueStates[issue.name]!]
        ? issue.state : issueStates[issue.name]!;
    }
    this.store.setValue("health:issue-runs", issueRuns);
    this.store.setValue("health:last-notified-issues", activeIssues);
    if (snapshot.state === "ok") {
      this.store.setValue("health:unhealthy-runs", 0);
      this.store.setValue("health:last-observed-state", "ok");
      const healthyRuns = (this.store.getValue<number>("health:healthy-runs") ?? 0) + 1;
      this.store.setValue("health:healthy-runs", healthyRuns);
      if (!notified) this.store.setValue("health:last-notified-state", "ok");
      else if (notified !== "ok" && healthyRuns >= 3) {
        this.store.enqueue(`health-recovered:${snapshot.checkedAt}`, this.access.ownerId, { text: "VKodex: health check снова OK. VK, очередь, локальный runtime и Codex проверены." });
        this.store.setValue("health:last-notified-state", "ok");
      }
      return;
    }
    this.store.setValue("health:healthy-runs", 0);
    const observed = this.store.getValue<HealthState>("health:last-observed-state");
    const streak = observed === snapshot.state ? (this.store.getValue<number>("health:unhealthy-runs") ?? 0) + 1 : 1;
    this.store.setValue("health:last-observed-state", snapshot.state);
    this.store.setValue("health:unhealthy-runs", streak);
    const threshold = snapshot.state === "failed" ? 2 : 10;
    const newIssues = issues.filter(issue => severity[activeIssues[issue.name] ?? "ok"] < severity[issue.state]
      && issueRuns[`${issue.name}:${issue.state}`]! >= (issue.state === "failed" ? 2 : 10));
    const aggregateChanged = streak >= threshold && notified !== snapshot.state
      && (!notified || notified === "ok" || severity[notified] <= severity[snapshot.state]);
    if (!aggregateChanged && !newIssues.length) return;
    const failures = [...newIssues, ...issues.filter(issue => !newIssues.includes(issue))]
      .slice(0, 5).map(check => `${check.name}: ${check.detail}`);
    this.store.enqueue(`health-alert:${snapshot.checkedAt}:${snapshot.state}`, this.access.ownerId, {
      text: `VKodex: health check ${labels[snapshot.state]}.\n${failures.join("\n")}\n\n/menu или /health — актуальное состояние.`,
    });
    this.store.setValue("health:last-notified-state", snapshot.state);
    this.store.setValue("health:last-notified-issues", Object.fromEntries(issues.map(issue => [issue.name, issue.state])));
  }
}
