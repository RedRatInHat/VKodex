import { TaskStateConnections, type TaskStateConnectionFailure, type TaskStateTransport } from "../core/task-state.js";
import { randomUUID } from "node:crypto";
import { captureDiagnostic, diagnosticEvent, diagnosticScope, diagnosticError } from "./diagnostics.js";
import type { AgentMessageCheckpoint, TaskHistoryRecovery } from "../core/task-history.js";
import type { TaskObservationCheckpoint, TaskStateObserver } from "../core/task-observation.js";
import type { Binding, BridgeChat, BridgeInput, OwnerAccess } from "./contracts.js";
import { AccessGate, DeliveryWorker } from "./delivery.js";
import { TaskManager, type TaskInputMode, type TaskInputScope } from "./manager.js";
import { TaskMirror } from "./mirror.js";
import { TaskSuggestions, type SuggestionSampling } from "./suggestions.js";
import { BridgeStore } from "./store.js";
import type { IngressReceipt } from "./input-route.js";
import { ActionRejectedError, DesktopUnavailableError, TaskNotOpenError, sameTask, taskKey, type CodexTasks, type TaskCreationUpdate, type TaskDetails, type TaskRef } from "../core/codex-tasks.js";
import { TaskActivity } from "./activity.js";
import { TaskFiles, type InboundFileLimits } from "./files.js";
import { BridgeHealthMonitor, HISTORICAL_QUEUE_ACK_AGE_MS, QUEUE_OBSERVATION_INTERVAL_MS, type QueueHistoryProgress, type RuntimeHealthState } from "./health.js";
import { predecessorExitObservationSummary } from "../desktop/predecessor-exit-observation.js";
import { predecessorMaintenanceRestorationSummary } from "../desktop/predecessor-maintenance.js";
import type { BridgeHealthSnapshot } from "./contracts.js";
import { MENU_BUTTON, RESTART_EVENT_PREFIX } from "./contracts.js";
import { taskFailureText } from "./panels.js";
import { systemLoadText } from "./system-load.js";
import { archiveRestartIntent, archiveRestartIntentSync, readRestartIntent, type RestartIntent, type RestartTaskSnapshot } from "../desktop/restart-intent.js";
import { comparablePath } from "../core/paths.js";
import { STAGED_FILE_PILOT_DISABLED, type StagedFilePilot } from "./config.js";
import { MutableQueuedInputTurnError, QueueHistoryReadError } from "../desktop/input-reconciliation.js";
import { currentCodexStream, observeCodexInputs, queuedCodexResult, readCodexReceipt, settleCodexPrompt } from "./codex-receipt.js";
import { ApplicationRegistry, type ApplicationRegistration } from "./applications.js";

/** Windows may add the extended-path prefix on native resume. Not a new file. */
function sameRolloutPath(a: string, b: string): boolean {
  return a === b || !!a && !!b && comparablePath(a) === comparablePath(b);
}

export interface BridgeRuntimeAdapters {
  readonly applications?: readonly ApplicationRegistration[];
  readonly suggestionSampling?: SuggestionSampling;
  /** Trusted startup gate, installed before any command callback. No unlock API. */
  readonly startupAdmission?: Readonly<{ readonly kind: "predecessor-maintenance"; readonly fenceId: string;
    readonly snapshotSha256: string }>;
  readonly states: TaskStateTransport;
  /** Background observation only; no execution resume or writer acquisition. */
  readonly passiveStates?: TaskStateTransport;
  readonly observe: TaskStateObserver;
  readonly history: TaskHistoryRecovery;
  readonly inspectExternalOwner?: (task: TaskRef) => Promise<"idle" | "active" | "systemError" | null>;
  /** Read-only exact worker turn proof; 'unknown' must never route to Desktop. */
  readonly inspectManagedRestartTurn?: (task: TaskRef, snapshot: RestartTaskSnapshot) =>
    Promise<"unclaimed" | "active" | "settled" | "unknown">;
  /** A positive read-only proof must remain valid through intent archival. */
  readonly inspectNativeRestartTurn?: (task: TaskRef, turnId: string) => Promise<(() => boolean) | null>;
}

interface MaintenanceJob {
  phase: string;
  readonly bindingId?: string;
  readonly startedAt: number;
  readonly work: Promise<void>;
}

/** Cold rollout reads can each parse up to 16 MiB; keep their aggregate burst bounded. */
const MAX_CONCURRENT_ROLLOUT_FALLBACK_POLLS = 4;
const intervalElapsed = (now: number, previous: number, intervalMs: number): boolean =>
  now < previous || now - previous >= intervalMs;

export class BridgeRuntime {
  private readonly gate: AccessGate;
  private readonly applications: ApplicationRegistry;
  private readonly delivery: DeliveryWorker;
  private readonly manager: TaskManager;
  private readonly mirror: TaskMirror;
  private readonly activity: TaskActivity;
  private readonly files: TaskFiles | undefined;
  private readonly health: BridgeHealthMonitor;
  private readonly connections: TaskStateConnections;
  private timer: ReturnType<typeof setInterval> | null = null;
  private readonly maintenance = new Map<string, MaintenanceJob>();
  private catalogRead: Promise<Awaited<ReturnType<CodexTasks["listTasks"]>>> | null = null;
  private stopped = false;
  private get codexStopped(): boolean { return this.stopped || this.applications.codexDisconnected; }
  private unsubscribeCreation: (() => void) | null = null;
  private readonly startedAt: number;
  private lastTickAt: number;
  private updateStartedAt: number | null = null;
  private lastHealthAt = 0;
  private operationReconciliation: Promise<void> | null = null;
  private lastOperationReconciliationAt = 0;
  private queueReconciliation: Promise<void> | null = null;
  private lastQueueReconciliationAt = 0;
  private queueReconciliationCursor = 0;
  private managedReceiptReconciliation: Promise<void> | null = null;
  private lastManagedReceiptReconciliationAt = 0;
  private stageMaintenance: Promise<void> | null = null;
  private lastStageMaintenanceAt = 0;
  private stageMaintenanceLastAttemptAt = 0;
  private stageMaintenanceStartedAt: number | null = null;
  private stageMaintenanceFailed = false;
  private stageLedgerAudit = { lastAttemptAt: 0, eligibleCount: 0, ineligibleCount: 0, failed: false };
  /** Tasks released after a terminal turn stay detached until VK needs them. */
  private readonly releasedIdle = new Set<string>();
  /** A new VK request asks the next update to acquire that task again. */
  private readonly demanded = new Set<string>();
  /** Keeps a just-reacquired task leased until TaskManager has dispatched the VK input. */
  private readonly pendingReacquire = new Set<string>();
  private readonly observedTasks = new Map<string, Binding>();
  private readonly fallbackGenerations = new Map<string, number>();
  private readonly enabledFallbacks = new Set<string>();
  /** Next position in the stable binding order for a detached-rollout poll. */
  private historyPollCursor = 0;
  private activeHistoryPollCursor = 0;
  private activeMailPollCursor = 0;
  private lastPassiveAttempt?: string;
  /** Native resume of a large task may take minutes; it must not hold the health/update loop. */
  private readonly connecting = new Map<string, Promise<void>>();
  private readonly connectionGenerations = new Map<string, number>();
  private readonly connectionAttempts = new Map<string, symbol>();
  private readonly diagnosticConnectionIds = new Map<string, string>();
  private readonly drainAttempts = new Map<string, { readonly since: number; readonly routeGeneration: number }>();
  private readonly releasedExecutionScopes = new Map<string, string>();
  /** Space read-only probes and durably reserved UI opens without popup loops. */
  private readonly nativeObservationRecoveryCooldownMs = 60_000;
  private nativeExecutionRequired(binding: Binding): boolean {
    return this.store.nativeExecutionRequired(binding);
  }
  private requireNativeExecution(binding: Binding, generation: number): void {
    if (!this.desktop.requireNativeExecution || this.store.managedOwner(binding)) return;
    this.store.requireNativeExecution(binding, this.now(), generation);
    this.desktop.requireNativeExecution(binding);
  }
  private nativeConnectionReady(binding: Binding): boolean {
    return this.matchesConnection(binding) && this.connections.connected(binding.id)
      && this.connections.isReadOnly(binding.id)
      && this.connections.diagnostic(binding.id)?.kind === "native-observer";
  }
  private nativeObservationLaunchAllowed(binding: Binding): boolean {
    const lifecycle = this.executionLifecycle(binding);
    return !lifecycle || this.nativeExecutionRequired(binding) || lifecycle.state === "released"
      && this.releasedExecutionScopes.get(binding.id) === JSON.stringify([taskKey(binding), lifecycle.generation]);
  }
  private nativeObservationRecovery(binding: Binding): { at: number; taskKey: string; rolloutPath: string;
    generation: number; failureAt?: number; busyAt?: number; busyRouteGeneration?: number | null; recoveredAt?: number;
    openAttempts?: number; lastOpenAt?: number;
    state: "attempted" | "opened" | "owner-present" | "discovery-unavailable" | "activation-unconfirmed" | "unknown" | "unsupported" | "recovered" } | null {
    return this.store.getValue(`native-observation-recovery:${binding.id}`);
  }
  private nativeObservationRecoveryReady(binding: Binding): boolean {
    const attempt = this.nativeObservationRecovery(binding);
    return !!attempt && attempt.state === "recovered" && attempt.recoveredAt !== undefined
      && this.nativeObservationRecoveryScopeMatches(binding)
      && !this.store.managedOwner(binding)
      && this.connections.isReadOnly(binding.id) && this.connections.connected(binding.id)
      && this.connections.diagnostic(binding.id)?.kind === "native-observer";
  }
  private nativeObservationRecoveryScopeMatches(binding: Binding): boolean {
    const attempt = this.nativeObservationRecovery(binding);
    return !!attempt && attempt.taskKey === taskKey(binding)
      && sameRolloutPath(attempt.rolloutPath, binding.rolloutPath ?? "")
      && attempt.generation === this.store.streamGeneration(binding.id);
  }
  private nativeObservationRecoveryStatus(binding: Binding): "ready" | "recovered" | "unavailable" |
    "attempted" | "opened" | "owner-present" | "discovery-unavailable" | "activation-unconfirmed" | "unknown" | "unsupported" | null {
    const attempt = this.nativeObservationRecovery(binding);
    if (!attempt || !this.nativeObservationRecoveryScopeMatches(binding)) return null;
    if (attempt.state !== "recovered") return attempt.state;
    if (this.store.managedOwner(binding)) return "unavailable";
    if (this.nativeObservationRecoveryReady(binding)) return "ready";
    const failure = this.store.routeFailure(binding.id);
    return failure && failure.at >= (attempt.recoveredAt ?? 0) ? "unavailable" : "recovered";
  }
  private markNativeObservationRecovered(binding: Binding, generation: number): void {
    const attempt = this.nativeObservationRecovery(binding);
    if (!attempt || attempt.taskKey !== taskKey(binding)
      || !sameRolloutPath(attempt.rolloutPath, binding.rolloutPath ?? "") || attempt.generation !== generation
      || attempt.state === "recovered"
      || this.store.managedOwner(binding)
      || !this.connections.isReadOnly(binding.id) || !this.connections.connected(binding.id)
      || this.connections.diagnostic(binding.id)?.kind !== "native-observer") return;
    this.store.setValue(`native-observation-recovery:${binding.id}`, {
      ...attempt, state: "recovered", recoveredAt: this.now(),
    });
    diagnosticEvent("connection.lifecycle", { bindingId: binding.id, threadId: binding.threadId,
      sourceId: binding.sourceId ?? "", streamGeneration: generation,
      stage: "native-observation-recovery", outcome: "success", reason: "passive-snapshot", ready: true });
  }
  private scheduleNativeObservationRecovery(binding: Binding, generation: number): void {
    if (this.codexStopped || this.startupAdmission || !this.passiveStates || !this.desktop.openNativeObservation
      || binding.hostId !== "local" || (binding.sourceId ?? "") !== ""
      || !binding.attached || binding.peerId === null || this.connections.connected(binding.id)
      || this.desktop.isCreationActive?.(binding) || this.store.managedOwner(binding)
      || !this.nativeObservationLaunchAllowed(binding)
      || this.store.transferBlocksInput(binding.id) || this.pendingReacquire.has(binding.id)
      || this.connecting.has(binding.id)) return;
    if ([...this.maintenance.values()].filter(job => job.phase === "native-observation-recovery").length >= 2) return;
    const transfer = this.store.transfer(binding.id);
    if (transfer && !["complete", "cancelled"].includes(transfer.phase)) return;
    const failure = this.store.routeFailure(binding.id);
    if (!failure) return;
    const events = this.store.connectionDiagnostics(binding.id, binding);
    // Current scoped failure authorizes discovery, not a historical error sequence.
    // The adapter still requires an exact broker miss before opening a window.
    if (failure.at > this.now() || events.some(event => event.outcome === "confirmed" && event.at >= failure.at)) return;
    const prior = this.nativeObservationRecovery(binding);
    if (prior && (this.now() < prior.at || this.now() - prior.at < this.nativeObservationRecoveryCooldownMs)) return;
    // A failed probe or an unconfirmed UI launch does not end recovery. Preserve
    // the physical task's UI budget across restarts, generation and path changes.
    const sameOutage = prior?.taskKey === taskKey(binding)
      && !(prior.recoveredAt !== undefined && failure.at > prior.recoveredAt);
    const openAttempts = !sameOutage ? 0 : prior.openAttempts === undefined
      ? ["attempted", "opened", "unknown"].includes(prior.state) ? 1 : 0
      : Number.isSafeInteger(prior.openAttempts) && prior.openAttempts >= 0 && prior.openAttempts <= 2
        ? prior.openAttempts : 2;
    const lastOpenAt = sameOutage ? prior.lastOpenAt ?? (openAttempts > 0 ? prior.at : undefined) : undefined;
    const original = binding;
    const current = (): boolean => {
      const latest = this.store.getBinding(original.id);
      const activeTransfer = this.store.transfer(original.id);
      return !this.codexStopped && !this.startupAdmission && !!latest?.attached && latest.peerId === original.peerId
        && sameTask(latest, original) && sameRolloutPath(latest.rolloutPath ?? "", original.rolloutPath ?? "")
        && this.store.streamGeneration(original.id) === generation
        && !this.connections.connected(original.id) && !this.desktop.isCreationActive?.(latest)
        && !this.store.managedOwner(latest) && this.nativeObservationLaunchAllowed(latest)
        && !this.store.transferBlocksInput(original.id) && !this.pendingReacquire.has(original.id)
        && !this.connecting.has(original.id)
        && (!activeTransfer || ["complete", "cancelled"].includes(activeTransfer.phase));
    };
    const marker = { at: this.now(), taskKey: taskKey(original), rolloutPath: original.rolloutPath ?? "",
      generation, failureAt: failure.at, openAttempts, ...(lastOpenAt === undefined ? {} : { lastOpenAt }),
      state: "attempted" as const };
    this.background(`native-observation-recovery:${binding.id}`, "native-observation-recovery", async () => {
      if (!current()) return;
      // Persist the probe before any await; reserve each UI attempt separately,
      // synchronously, only after the adapter has proved an exact broker miss.
      this.store.setValue(`native-observation-recovery:${original.id}`, marker);
      await diagnosticScope({ bindingId: original.id, threadId: original.threadId,
        sourceId: original.sourceId ?? "", streamGeneration: generation }, async () => {
        const trace = captureDiagnostic();
        trace("connection.lifecycle", { stage: "native-observation-recovery", outcome: "start", ready: false });
        const scopeChanged = new ActionRejectedError("Native observation recovery scope changed");
        try {
          const assertCurrent = (): void => { if (!current()) throw scopeChanged; };
          const result = await this.desktop.openNativeObservation!(original, assertCurrent, () => this.store.atomic(() => {
            assertCurrent();
            const saved = this.nativeObservationRecovery(original);
            if (!saved || saved.at !== marker.at || saved.taskKey !== marker.taskKey || saved.generation !== generation)
              throw scopeChanged;
            if (marker.openAttempts >= 2 || marker.lastOpenAt !== undefined
              && (this.now() < marker.lastOpenAt || this.now() - marker.lastOpenAt < this.nativeObservationRecoveryCooldownMs)) return false;
            marker.openAttempts++;
            marker.lastOpenAt = this.now();
            this.store.setValue(`native-observation-recovery:${original.id}`, marker);
            return true;
          }));
          const saved = this.nativeObservationRecovery(original);
          if (saved?.at === marker.at && saved.taskKey === marker.taskKey && saved.generation === generation
            && saved.state !== "recovered")
            this.store.setValue(`native-observation-recovery:${original.id}`, { ...marker, state: result });
          trace("connection.lifecycle", { stage: "native-observation-recovery", outcome: result === "opened" ? "success" : "failure",
            reason: result, ready: false });
        } catch (error) {
          // A changed scope may follow a UI effect. Keep its reserved budget;
          // subsequent probes never infer whether an unknown launch succeeded.
          const saved = this.nativeObservationRecovery(original);
          if (saved?.at === marker.at && saved.taskKey === marker.taskKey && saved.generation === generation
            && saved.state !== "recovered")
            this.store.setValue(`native-observation-recovery:${original.id}`, { ...marker, state: "unknown" });
          trace("connection.lifecycle", { stage: "native-observation-recovery", outcome: "failure",
            reason: error === scopeChanged ? "guard-refused" : "unknown", ready: false });
        }
      });
    }, binding.id);
  }
  private executionLifecycle(binding: Binding): { state: "checking" | "waiting-unload" | "released" | "blocked" | "unavailable";
    at: number; generation: number; firstSeenAt?: number; reason?: string; reasonSinceAt?: number;
    nextRetryAt?: number; subjectThreadId?: string } | null {
    const fact = this.store.getValue<{ taskKey: string; state: "checking" | "waiting-unload" | "released" | "blocked" | "unavailable";
      at: number; generation: number }>(`execution-lifecycle:${binding.id}`);
    return fact?.taskKey === taskKey(binding) && fact.generation === this.store.streamGeneration(binding.id) ? fact : null;
  }
  private matchesConnection(binding: Binding): boolean {
    return this.connections.matches(binding.id, binding)
      && this.connectionGenerations.get(binding.id) === this.store.streamGeneration(binding.id);
  }
  private streamMode(bindingId: string): "attached" | "detached" | null {
    return this.store.getValue<"attached" | "detached">(`task-stream-mode:${bindingId}`);
  }

  private setStreamMode(bindingId: string, mode: "attached" | "detached"): void {
    this.store.setValue(`task-stream-mode:${bindingId}`, mode);
  }

  private recordLease(bindingId: string, mode: "attached" | "detached", activeTurnId: string | null = null): void {
    const key = `task-lease:${bindingId}`;
    const previous = this.store.getValue<{ leaseSince?: number | null }>(key);
    const at = this.now();
    const writer = mode === "attached" && !this.connections.isReadOnly(bindingId);
    this.store.setValue(key, {
      owner: writer ? "vkodex" : this.store.getBinding(bindingId) &&
        ["checking", "waiting-unload", "unavailable"].includes(this.executionLifecycle(this.store.getBinding(bindingId)!)?.state ?? "")
        ? "unknown" : "external",
      mode,
      leaseSince: writer ? (typeof previous?.leaseSince === "number" ? previous.leaseSince : at) : null,
      lastEventAt: at,
      activeTurnId,
      generation: this.store.streamGeneration(bindingId),
    });
  }

  private readonly observeTaskState: TaskStateObserver;
  private readonly historyRecovery: TaskHistoryRecovery;
  private readonly passiveStates: TaskStateTransport | undefined;
  private readonly inspectExternalOwner: BridgeRuntimeAdapters["inspectExternalOwner"];
  private readonly inspectManagedRestartTurn: BridgeRuntimeAdapters["inspectManagedRestartTurn"];
  private readonly inspectNativeRestartTurn: BridgeRuntimeAdapters["inspectNativeRestartTurn"];
  private readonly startupAdmission: BridgeRuntimeAdapters["startupAdmission"];

  constructor(private readonly access: OwnerAccess, private readonly desktop: CodexTasks, chat: BridgeChat, private readonly store: BridgeStore,
    adapters: BridgeRuntimeAdapters, private readonly now: () => number = Date.now, fileRoot?: string,
    healthFile?: string, private readonly healthIntervalMs = 60_000,
    private readonly healthCheckOverride?: (force: boolean) => Promise<BridgeHealthSnapshot>, projectlessRoot?: string,
    inboundFileLimits?: InboundFileLimits, private readonly stagedFilePilot: StagedFilePilot = STAGED_FILE_PILOT_DISABLED) {
    store.assertOwner(access.ownerId, access.groupId);
    this.startupAdmission = adapters.startupAdmission && Object.freeze({ ...adapters.startupAdmission });
    // Controls (model/goal/rename/stop/archive) bypass prompt preparation.
    // Restore the exact owner's fence before installing ANY command callback.
    if (!this.startupAdmission) for (const binding of store.bindings()) {
      if (store.nativeExecutionRequired(binding)) desktop.requireNativeExecution?.(binding);
      const lifecycle = this.executionLifecycle(binding);
      if (!lifecycle || lifecycle.state === "blocked" || !desktop.restoreExecutionDrain
        || desktop.executionDrainSupported?.(binding) === false) continue;
      desktop.restoreExecutionDrain(binding);
      store.setValue(`execution-lifecycle:${binding.id}`, { taskKey: taskKey(binding), state: "unavailable",
        at: now(), generation: lifecycle.generation, firstSeenAt: lifecycle.firstSeenAt ?? lifecycle.at,
        reason: "predecessor-unverified", previousState: lifecycle.state, previousAt: lifecycle.at });
    }
    this.startedAt = now(); this.lastTickAt = this.startedAt;
    this.connections = new TaskStateConnections(adapters.states, now, (bindingId, event, task) => {
      diagnosticScope({ attemptId: undefined, operationId: undefined, eventId: undefined, peerId: undefined }, () =>
        diagnosticEvent("connection.lifecycle", { bindingId, threadId: task?.threadId, sourceId: task?.sourceId,
        connectionAttemptId: this.diagnosticConnectionIds.get(bindingId), stage: event.phase,
        outcome: event.outcome === "attempt" ? "start" : event.outcome === "confirmed" ? "success" : "failure",
        routeGeneration: event.routeGeneration, ...(event.elapsedMs !== undefined ? { elapsedMs: event.elapsedMs } : {}),
        ...(event.reason ? { reason: event.reason } : {}) }));
      try { store.recordConnectionDiagnostic(bindingId, { at: now(), ...event }, task); }
      catch { /* Diagnostic persistence must not interrupt task observation. */ }
    });
    this.observeTaskState = adapters.observe;
    this.historyRecovery = adapters.history;
    const passive = adapters.passiveStates ?? (adapters.states.readOnly === true ? adapters.states : undefined);
    if (passive && passive.readOnly !== true) throw new Error("Background observation transport is not read-only");
    this.passiveStates = passive && this.startupAdmission ? {
      readOnly: true,
      subscribe: (task, onState, onError) => {
        const stream = passive.subscribe(task, onState, onError);
        if (stream.readOnly !== true) { stream.close(); throw new DesktopUnavailableError("Пассивный поток не подтверждён как read-only."); }
        return stream;
      },
      close: () => passive.close(),
    } : passive;
    this.inspectExternalOwner = adapters.inspectExternalOwner;
    this.inspectManagedRestartTurn = adapters.inspectManagedRestartTurn;
    this.inspectNativeRestartTurn = adapters.inspectNativeRestartTurn;
    for (const binding of store.bindings()) this.observedTasks.set(binding.id, binding);
    this.gate = new AccessGate(access, store);
    this.files = fileRoot ? new TaskFiles(fileRoot, store, chat, this.gate, inboundFileLimits, stagedFilePilot) : undefined;
    this.applications = new ApplicationRegistry({ access, store, chat, now,
      applications: this.startupAdmission ? [] : adapters.applications ?? [] }, {
      tick: () => this.serviceCodex(),
      stop: () => this.stopCodex(),
    });
    this.delivery = new DeliveryWorker(chat, store, this.gate, undefined, now, undefined, this.applications);
    this.health = new BridgeHealthMonitor(access, desktop, chat, store, () => this.runtimeHealth(), healthFile, now);
    const suggestions = new TaskSuggestions(store, adapters.suggestionSampling);
    this.manager = new TaskManager(access, desktop, chat, store, this.gate, this.files, () => this.checkHealth(true), () => systemLoadText(fileRoot), projectlessRoot,
      binding => this.releaseForExternalClient(binding), undefined, (binding, mode) => this.prepareTaskInput(binding, mode), suggestions,
      this.applications);
    this.mirror = new TaskMirror(store, 3_500, now, suggestions);
    this.activity = new TaskActivity(store, now);
    if (!this.startupAdmission) this.unsubscribeCreation = desktop.onCreationUpdate?.(update => this.acceptCreation(update)) ?? null;
  }

  private acceptCreation(update: TaskCreationUpdate): void {
    if (this.applications.codexDisconnected) return;
    const binding = this.store.bindings().find(candidate => sameTask(candidate, update.task));
    if (!binding?.attached || binding.peerId === null) {
      // New-task creation starts before the VK conversation necessarily exists.
      // Keep those first-turn events in SQLite so a bridge restart cannot lose
      // the final answer before the conversation is attached.
      this.store.appendPendingCreation(update);
      return;
    }
    this.store.atomic(() => {
      this.mirror.accept(binding.id, update.event);
      this.manager.panels.observe(binding.id, update.details);
      if (update.event.type === "final") this.files?.observe(binding.id, "idle", update.event.turnId);
      else if (update.event.type === "status") this.files?.observe(binding.id, update.details.status, update.event.turnId);
      else this.files?.observe(binding.id, update.details.status);
      this.activity.observe(binding.id, update.details.status, update.details.status === "running" ? update.event.turnId : null);
    });
  }

  private flushCreation(binding: Binding): void {
    const queued = this.store.pendingCreation(binding);
    if (!queued.length) return;
    for (const update of queued) this.acceptCreation(update);
    // Clear only after all events have been projected. If the process dies
    // earlier, their stable event IDs make replay harmless on the next start.
    this.store.clearPendingCreation(binding);
  }

  start(): void {
    if (this.timer || this.stopped) throw new Error("Bridge runtime can only be started once");
    if (this.startupAdmission) {
      // No inbox rewrite, batch timers, replay, transfer, receipt or file
      // maintenance while physical predecessor ownership remains unresolved.
      this.timer = setInterval(() => {
        this.lastTickAt = this.now();
        void this.tick(false).catch(() => {});
      }, 1_000);
      void this.tick(false).then(() => this.checkHealth(true), () => this.checkHealth(true)).catch(() => {});
      return;
    }
    for (const binding of this.store.bindings()) if (binding.attached && binding.paused) this.store.setPaused(binding.id, false);
    this.store.recover();
    this.manager.recoverInputs();
    this.lastHealthAt = this.now();
    // Give native subscriptions time to reconnect before the first file pass.
    this.lastStageMaintenanceAt = this.now();
    this.timer = setInterval(() => {
      this.lastTickAt = this.now();
      void this.delivery.flush().catch(() => {});
      try { this.manager.replaySavedInputs(); } catch { /* Health reports a broken journal. */ }
      this.pollHealth();
      this.applications.tick();
    }, 1_000);
    // Establish subscriptions before the first report so a healthy restart does
    // not look degraded merely because its first one-second tick has not run.
    void this.tick(false).then(() => this.checkHealth(true), () => this.checkHealth(true)).catch(() => {});
  }

  private serviceCodex(): void {
    if (this.codexStopped || this.startupAdmission) return;
    try { this.mirror.tick(); } catch { /* Health reports an overdue mirror buffer. */ }
    try { this.activity.tick(); } catch { /* Retry next tick without interrupting delivery. */ }
    void this.files?.tick().catch(() => {});
    this.reconcileUncertainOperation();
    this.reconcileHistoricalQueuedInput();
    void this.updateCodex(false).catch(() => {});
  }

  private runtimeHealth(): RuntimeHealthState {
    const registry = this.applications;
    const active = this.store.bindings().filter(binding => binding.attached && binding.peerId !== null);
    const isConnected = (binding: Binding): boolean => !registry.codexDisconnected &&
      (!!this.desktop.isCreationActive?.(binding) || this.connections.connected(binding.id));
    const connected = active.filter(isConnected).length;
    const required = active.filter(binding => ["running", "approval"].includes(this.store.getValue<TaskDetails>(`task-details:${binding.id}`)?.status ?? ""));
    const bindings = active.map(binding => {
      const details = this.store.getValue<TaskDetails>(`task-details:${binding.id}`);
      const streamMode: "attached" | "detached" | "unknown" = this.streamMode(binding.id) ?? (isConnected(binding) ? "attached" : "unknown");
      const lease = this.store.getValue<{ lastEventAt?: number | null; leaseSince?: number | null }>(`task-lease:${binding.id}`);
      const connectionHistory = this.store.connectionDiagnostics(binding.id, binding);
      const lastResume = connectionHistory.findLastIndex(event => event.phase === "resume" && event.outcome === "confirmed");
      const recentConnectionHistory = connectionHistory.slice(lastResume + 1);
      const route = !registry.codexDisconnected && !this.desktop.isCreationActive?.(binding)
        ? this.connections.connected(binding.id)
          ? this.connections.diagnostic(binding.id)
          : this.connections.lastFailureDiagnostic(binding.id)
        : null;
      return { id: binding.id, title: binding.title, source: binding.sourceLabel || binding.sourceId || ".codex",
        status: details?.status ?? "unavailable", connected: isConnected(binding),
        ...(this.nativeObservationRecoveryStatus(binding) ? { nativeObservationRecovery: {
          state: this.nativeObservationRecoveryStatus(binding)!,
          at: this.nativeObservationRecovery(binding)!.at,
        } } : {}),
        legacyAcquisition: this.startupAdmission || registry.codexDisconnected ? null : this.desktop.legacyAcquisitionState?.(binding) ?? null,
        lastConfirmedAt: this.connections.lastVerifiedAt(binding.id), failure: details?.failure ?? null,
        streamMode, lastEventAt: lease?.lastEventAt ?? null, leaseSince: lease?.leaseSince ?? null,
        lastConnectionDiagnostic: recentConnectionHistory.findLast(event => event.outcome === "failed" || event.outcome === "blocked")
          ?? connectionHistory.at(-1) ?? null,
        ...(route ? { route } : {}),
        nativeCommandRoute: this.nativeExecutionRequired(binding) && this.nativeConnectionReady(binding),
        ...(this.store.observationHandoff(binding) ? { observationHandoff: this.store.observationHandoff(binding)! } : {}),
        ...(this.executionLifecycle(binding) ? { executionLifecycle: this.executionLifecycle(binding)! } : {}) };
    });
    const actionableFailure = (binding: (typeof bindings)[number]): boolean => binding.failure !== null
      && (binding.connected || binding.streamMode !== "detached" || ["running", "approval"].includes(binding.status));
    return { startedAt: this.startedAt, lastTickAt: this.lastTickAt, updateStartedAt: this.updateStartedAt, stopped: this.stopped, stagedFilePilot: this.stagedFilePilot,
      // Unlike the local counters, the connection may retire during the
      // asynchronous probes. Resolve its verdict at publication.
      get applicationChecks() { return registry.health(); },
      get codexDisconnected() { return registry.codexDisconnected; },
      ...(this.startupAdmission ? { startupAdmission: this.startupAdmission,
        predecessorExitObservation: predecessorExitObservationSummary(this.store, this.startupAdmission),
        predecessorMaintenanceRestoration: predecessorMaintenanceRestorationSummary(this.store, this.startupAdmission) } : {}),
      maintenance: [...this.maintenance.values()].map(({ phase, bindingId, startedAt }) => ({ phase, ...(bindingId ? { bindingId } : {}), startedAt })),
      ...(this.files ? { stageMaintenance: { startedAt: this.stageMaintenanceStartedAt, lastAttemptAt: this.stageMaintenanceLastAttemptAt,
        failed: this.stageMaintenanceFailed }, stageLedgerAudit: this.stageLedgerAudit } : {}),
      activeBindings: active.length, connectedBindings: connected, requiredBindings: required.length, connectedRequiredBindings: required.filter(isConnected).length,
      failedBindings: bindings.filter(actionableFailure).length, bindings };
  }

  private checkHealth(force = false): Promise<BridgeHealthSnapshot> {
    this.lastHealthAt = this.now();
    return this.healthCheckOverride?.(force) ?? this.health.check(force);
  }

  private reconcileUncertainOperation(): void {
    if (this.codexStopped || (!this.desktop.findAcceptedInput && !this.desktop.findQueuedSubmission &&
      !this.desktop.findQueuedSubmissionOutcome) || this.operationReconciliation
      || !intervalElapsed(this.now(), this.lastOperationReconciliationAt, 30_000)) return;
    this.lastOperationReconciliationAt = this.now();
    const operation = this.store.uncertainPromptOperations(this.now(), 1)[0];
    if (!operation) return;
    this.store.markOperationChecked(operation.id, this.now());
    let original: import('./store.js').ManagedOperationAuthority | null;
    try { original = this.store.managedOperationAuthorityById(operation.id); }
    catch { return; } // A damaged original scope cannot authorize the current route.
    if (original) {
      if (!this.desktop.findQueuedSubmissionOutcome || original.bindingId !== operation.bindingId ||
        original.taskKey !== operation.taskKey) return;
      const captured = original;
      const work = Promise.resolve().then(() => this.desktop.findQueuedSubmissionOutcome!(captured.claim, operation.id)).then(outcome => {
        if (this.codexStopped || !outcome) return;
        const result = queuedCodexResult(outcome);
        if (result.kind === "unknown") return;
        this.store.atomic(() => {
          if (this.store.operationState(operation.id) !== 'uncertain') return;
          const current = this.store.getBinding(captured.bindingId);
          const live = current?.attached && taskKey(current) === captured.taskKey &&
            this.store.streamGeneration(current.id) === captured.streamGeneration;
          if (result.kind === "confirmed")
            this.store.rememberManagedQueueReceipt(captured.claim, operation.id, result.submissionId);
          settleCodexPrompt(this.store, this.files, live ? current : null, operation.id, result);
        });
      }).catch(() => {}).finally(() => { if (this.operationReconciliation === work) this.operationReconciliation = null; });
      this.operationReconciliation = work;
      return;
    }
    const binding = this.store.getBinding(operation.bindingId);
    if (!binding || !binding.attached || binding.peerId === null || taskKey(binding) !== operation.taskKey) return;
    const generation = this.store.streamGeneration(binding.id);
    const current = () => !this.codexStopped && currentCodexStream(this.store, binding, generation)
      && this.store.matchesPromptStream(operation.id, operation.inboxKey, binding)
      && this.store.operationState(operation.id) === "uncertain";
    const work = (async () => {
      const result = await readCodexReceipt(this.desktop, binding, operation.id, current);
      if (result.kind === "unknown") return;
      const notify = this.store.atomic(() => current() &&
        settleCodexPrompt(this.store, this.files, binding, operation.id, result).notify);
      if (!notify) return;
      try {
        this.store.enqueue(`reconciled-operation:${operation.id}`, binding.peerId!, {
          text: result.kind === "refused"
            ? "Codex подтвердил отказ ранее неопределённого запроса. Повторной отправки не было."
            : "Codex подтвердил ранее неопределённый запрос. Повторно отправлять его не нужно.", silent: true,
        }, binding.id);
      } catch (error) {
        diagnosticEvent("input.journal", { stage: "reconciliation-notice", outcome: "failure", ...diagnosticError(error) });
      }
    })().catch(() => {}).finally(() => { if (this.operationReconciliation === work) this.operationReconciliation = null; });
    this.operationReconciliation = work;
  }

  private reconcileHistoricalQueuedInput(): void {
    if (this.codexStopped || !this.desktop.scanTerminalQueuedInput || this.queueReconciliation ||
      !intervalElapsed(this.now(), this.lastQueueReconciliationAt, 30_000)) return;
    const now = this.now();
    const pending = this.store.bindings().filter(candidate => candidate.attached && candidate.peerId !== null)
      .flatMap(candidate => this.store.queuedInputs(candidate.id).map(operation => {
        const key = `queue-history:${candidate.id}:${operation.operationId}`;
        const saved = this.store.getValue<QueueHistoryProgress>(key);
        // This is only a read-only history scan. A malformed local checkpoint
        // must not silently suppress all future verification of its ACK.
        const checkpoint = saved && typeof saved === "object" && saved.taskKey === taskKey(candidate)
          && Number.isSafeInteger(saved.nextAt) && saved.nextAt >= 0 ? saved : null;
        const observation = checkpoint?.queueObservation;
        const probe = !!this.desktop.readNativeQueueEmpty && checkpoint !== null
          && now - operation.acceptedAt >= HISTORICAL_QUEUE_ACK_AGE_MS
          && Number.isSafeInteger(checkpoint.lastCompletedNoTerminalProofAt)
          && (checkpoint.lastCompletedNoTerminalProofAt ?? 0) >= operation.acceptedAt
          && (checkpoint.lastCompletedNoTerminalProofAt ?? Infinity) <= now
          && (observation?.generation !== this.store.streamGeneration(candidate.id) ||
            !Number.isSafeInteger(observation.at) || intervalElapsed(now, observation.at, QUEUE_OBSERVATION_INTERVAL_MS));
        return { binding: candidate, operation, checkpointKey: key, checkpoint, probe };
      })).filter(item => item.probe || !item.checkpoint || item.checkpoint.nextAt <= now ||
        Number.isSafeInteger(item.checkpoint.lastAttemptAt) && item.checkpoint.lastAttemptAt > now);
    if (!pending.length) return;
    const { binding, operation, checkpointKey, checkpoint, probe } = pending[this.queueReconciliationCursor % pending.length]!;
    this.queueReconciliationCursor++;
    const key = taskKey(binding), generation = this.store.streamGeneration(binding.id);
    this.lastQueueReconciliationAt = this.now();
    const currentOperation = (): boolean => {
      const current = this.store.getBinding(binding.id);
      return !this.codexStopped && !!current?.attached && current.peerId === binding.peerId && taskKey(current) === key
        && this.store.streamGeneration(binding.id) === generation
        && this.store.queuedInputs(binding.id).some(item => item.operationId === operation.operationId);
    };
    if (probe && checkpoint) {
      const work = Promise.resolve().then(() => this.desktop.readNativeQueueEmpty!(binding, operation.operationId))
        .catch(() => null).then(empty => {
          if (currentOperation()) this.store.setValue(checkpointKey, {
            ...checkpoint, queueObservation: { empty, generation, at: this.now() },
          } satisfies QueueHistoryProgress);
        }).finally(() => { if (this.queueReconciliation === work) this.queueReconciliation = null; });
      this.queueReconciliation = work;
      return;
    }
    const attemptAt = this.now();
    const pages = Math.min(5_000, Math.max(0, checkpoint?.pages ?? checkpoint?.cursor?.pages ?? 0));
    const previousNegativeAt = checkpoint?.lastCompletedNoTerminalProofAt;
    const lastCompletedNoTerminalProofAt = typeof previousNegativeAt === "number"
      && Number.isSafeInteger(previousNegativeAt) && previousNegativeAt >= 0
      ? previousNegativeAt : null;
    const observation = checkpoint?.queueObservation ? { queueObservation: checkpoint.queueObservation } : {};
    this.store.setValue(checkpointKey, { taskKey: key, cursor: checkpoint?.cursor ?? null,
      pages, lastAttemptAt: attemptAt, lastFailure: checkpoint?.lastFailure ?? null,
      ...observation, lastCompletedNoTerminalProofAt, nextAt: checkpoint?.nextAt ?? attemptAt } satisfies QueueHistoryProgress);
    const work = this.desktop.scanTerminalQueuedInput(binding, operation.operationId, checkpoint?.cursor ?? null).then(result => {
      if (!currentOperation()) return;
      this.store.atomic(() => {
        if (!result.done) {
          this.store.setValue(checkpointKey, { taskKey: key, cursor: result.cursor,
            pages: Math.min(5_000, Math.max(0, result.cursor.pages)), lastAttemptAt: attemptAt,
            lastFailure: null, ...observation, lastCompletedNoTerminalProofAt, nextAt: this.now() + 30_000 } satisfies QueueHistoryProgress);
        } else if (result.turnId) {
          if (operation.nativeOnly) this.store.rememberRetiredTurn(binding, result.turnId);
          this.store.settleQueuedInput(binding.id, operation.operationId);
          this.store.setValue(checkpointKey, null);
          if (!operation.nativeOnly) this.files?.associateTurn(binding.id, operation.operationId, result.turnId, true);
        } else {
          this.store.setValue(checkpointKey, { taskKey: key, cursor: null,
            pages, lastAttemptAt: attemptAt, lastFailure: null,
            ...observation, lastCompletedNoTerminalProofAt: this.now(), nextAt: this.now() + 60 * 60_000 } satisfies QueueHistoryProgress);
        }
      });
    }).catch(error => {
      // A changed or incomplete native history invalidates the cursor. Keep the ACK.
      if (currentOperation())
        this.store.setValue(checkpointKey, { taskKey: key, cursor: null,
          pages, lastAttemptAt: attemptAt,
          lastFailure: error instanceof MutableQueuedInputTurnError ? "active_turn"
            : error instanceof QueueHistoryReadError ? `history_${error.reason}`
              : error instanceof DesktopUnavailableError ? "history_unavailable" : "scan_error",
          ...observation, lastCompletedNoTerminalProofAt,
          nextAt: this.now() + (error instanceof MutableQueuedInputTurnError ? 30_000 : 60 * 60_000) } satisfies QueueHistoryProgress);
    })
      .finally(() => { if (this.queueReconciliation === work) this.queueReconciliation = null; });
    this.queueReconciliation = work;
  }

  /** A late ACK belongs to its original worker even if the VK projection was
   * rebound before the ACK arrived. Current queued-input markers cannot enumerate
   * that debt; never acquire the current owner or replay a write to resolve it. */
  private reconcileManagedQueueReceipt(): void {
    if (this.codexStopped || !this.desktop.scanTerminalQueuedInput || this.managedReceiptReconciliation ||
      !intervalElapsed(this.now(), this.lastManagedReceiptReconciliationAt, 30_000)) return;
    let selected: { authority: import('./store.js').ManagedOperationAuthority; submissionId: string;
      checkpointKey: string; checkpoint: QueueHistoryProgress | null } | null = null;
    for (const receipt of this.store.pendingManagedQueueReceipts(this.now())) {
      const checkpointKey = `managed-queue-history:${receipt.authority.operationId}`;
      const saved = this.store.getValue<QueueHistoryProgress>(checkpointKey);
      const checkpoint = saved && typeof saved === 'object' && saved.taskKey === receipt.authority.taskKey &&
        Number.isSafeInteger(saved.nextAt) && saved.nextAt >= 0 ? saved : null;
      // Rotate deferred receipts too, so a batch of negative scans cannot starve
      // newer accepted operations outside this bounded batch.
      this.store.markManagedQueueReceiptChecked(receipt.authority.operationId, this.now());
      if (checkpoint && checkpoint.nextAt > this.now() && checkpoint.lastAttemptAt <= this.now()) continue;
      selected = { ...receipt, checkpointKey, checkpoint }; break;
    }
    if (!selected) return;
    const { authority, submissionId, checkpointKey, checkpoint } = selected;
    const attemptAt = this.now(), pages = Math.min(5_000, Math.max(0, checkpoint?.pages ?? 0));
    const previous = checkpoint?.lastCompletedNoTerminalProofAt;
    const lastCompletedNoTerminalProofAt = typeof previous === 'number' && Number.isSafeInteger(previous) && previous >= 0 ? previous : null;
    this.lastManagedReceiptReconciliationAt = attemptAt;
    const save = (value: Omit<QueueHistoryProgress, 'taskKey' | 'lastAttemptAt'>) =>
      this.store.setValue(checkpointKey, { ...value, taskKey: authority.taskKey, lastAttemptAt: attemptAt } satisfies QueueHistoryProgress);
    save({ cursor: checkpoint?.cursor ?? null, pages, lastFailure: checkpoint?.lastFailure ?? null,
      lastCompletedNoTerminalProofAt, nextAt: attemptAt });
    const work = Promise.resolve().then(() => this.desktop.scanTerminalQueuedInput!(authority.claim,
      authority.operationId, checkpoint?.cursor ?? null)).then(result => {
      if (this.codexStopped) return;
      this.store.atomic(() => {
        const receipt = this.store.managedQueueReceipt(authority.operationId);
        if (receipt?.state !== 'accepted' || receipt.submissionId !== submissionId) return;
        if (!result.done) {
          save({ cursor: result.cursor, pages: Math.min(5_000, Math.max(0, result.cursor.pages)),
            lastFailure: null, lastCompletedNoTerminalProofAt, nextAt: this.now() + 30_000 });
        } else if (result.turnId) {
          this.store.settleManagedQueueReceipt(authority.operationId, submissionId, result.turnId);
          this.store.setValue(checkpointKey, null);
          const binding = this.store.getBinding(authority.bindingId);
          if (binding?.attached && taskKey(binding) === authority.taskKey &&
            this.store.streamGeneration(binding.id) === authority.streamGeneration) {
            this.store.settleQueuedInput(binding.id, authority.operationId);
            this.files?.associateTurn(binding.id, authority.operationId, result.turnId, true);
          }
        } else save({ cursor: null, pages, lastFailure: null,
          lastCompletedNoTerminalProofAt: this.now(), nextAt: this.now() + 60 * 60_000 });
      });
    }).catch(error => {
      if (this.codexStopped || this.store.managedQueueReceipt(authority.operationId)?.state !== 'accepted') return;
      save({ cursor: null, pages, lastFailure: error instanceof MutableQueuedInputTurnError ? 'active_turn'
        : error instanceof QueueHistoryReadError ? `history_${error.reason}`
          : error instanceof DesktopUnavailableError ? 'history_unavailable' : 'scan_error',
      // Authenticated managed control deliberately omits native error bodies,
      // so an active turn can arrive as an unclassified scan refusal. Keep the
      // retry short and bounded (one original-worker read per tick interval).
      lastCompletedNoTerminalProofAt, nextAt: this.now() + 30_000 });
    }).catch(() => { /* A diagnostic/checkpoint write failure must not kill the bridge or erase the ACK. */ })
      .finally(() => { if (this.managedReceiptReconciliation === work) this.managedReceiptReconciliation = null; });
    this.managedReceiptReconciliation = work;
  }

  get gatewayHistory(): Pick<ApplicationRegistry, "historyRevision"> { return this.applications; }

  async handle(input: BridgeInput, ingress?: IngressReceipt): Promise<void> {
    if (this.stopped) return;
    if (this.startupAdmission) {
      this.manager.buffer(input, this.now(), ingress);
      return;
    }
    await this.manager.handle(input, ingress);
    if (!this.codexStopped) this.closeInactiveSubscriptions();
    if (!this.stopped) await this.delivery.flush();
  }

  /** Runs inside the manager's durable inbox and per-peer dispatch scope. */
  private async prepareTaskInput(binding: Binding, mode: TaskInputMode): Promise<TaskInputScope> {
    if (this.codexStopped) throw new TaskNotOpenError();
    const lifecycle = this.executionLifecycle(binding);
    const nativeOnly = this.nativeExecutionRequired(binding) || !!this.store.observationHandoff(binding)
      || !!lifecycle && lifecycle.state !== "blocked";
    if (nativeOnly && !this.desktop.requireNativeExecution)
      throw new ActionRejectedError("Подтверждённый native маршрут недоступен. Прежний исполнитель остаётся заблокирован.");
    this.prepareBindingObservation(binding);
    const generation = this.store.streamGeneration(binding.id);
    const matches = (): boolean => {
      const current = this.store.byPeer(binding.peerId!);
      return !!current?.attached && current.id === binding.id && sameTask(current, binding)
        && this.store.streamGeneration(binding.id) === generation;
    };
    const nativeQueueScope = (): TaskInputScope => ({
      nativeQueue: true, close() {}, assertReady: () => {
        if (this.codexStopped || !matches() || !this.desktop.canQueueWithoutLiveConnection?.(binding))
          throw new ActionRejectedError("Привязка или исполнитель задачи изменились. Запрос в очередь не отправлен.");
      },
    });
    if (mode === "queue" && !this.connections.connected(binding.id, Infinity)
      && this.desktop.canQueueWithoutLiveConnection?.(binding)) return nativeQueueScope();
    this.releasedIdle.delete(binding.id);
    this.demanded.add(binding.id);
    this.pendingReacquire.add(binding.id);
    const finish = (): void => {
      this.pendingReacquire.delete(binding.id);
      if (!matches()) return;
      const details = this.store.getValue<TaskDetails>(`task-details:${binding.id}`);
      if (details && ["idle", "failed", "interrupted"].includes(details.status) && !this.hasPendingTaskWork(binding.id)) {
        this.demanded.delete(binding.id);
        if (this.matchesConnection(binding)) this.releaseIdleSubscription(binding);
      }
    };
    try {
      this.flushCreation(binding);
      const creator = this.desktop.isCreationActive?.(binding) === true;
      // An active creator already owns the first turn and its event stream.
      // Never acquire a competing stream for that task.
      if (!creator) {
        const pending = this.connecting.get(binding.id);
        if (pending) diagnosticEvent("connection.join", { bindingId: binding.id, threadId: binding.threadId,
          connectionAttemptId: this.diagnosticConnectionIds.get(binding.id), intent: "command", reason: "already-connecting" });
        await pending;
        if (!matches()) throw new ActionRejectedError("Привязка задачи изменилась во время подключения. Сообщение не отправлено; проверь /menu и повтори запрос.");
        if (!this.matchesConnection(binding)) {
          if (this.connections.has(binding.id)) this.closeSubscription(binding.id);
        }
        if (mode === "prompt" && this.desktop.preparePairedInput && !this.connections.connected(binding.id, Infinity)) {
          const guard = () => {
            if (this.codexStopped || !matches() || this.store.transferBlocksInput(binding.id) || this.desktop.isCreationActive?.(binding))
              throw new ActionRejectedError("Подключение задачи изменилось. Сообщение не отправлено.");
          };
          await this.desktop.preparePairedInput(binding, guard);
          guard();
        }
        // Background discovery may allocate a matching stream while the first
        // await yields. A matching slot is not yet a ready subscription: join
        // its pending start as well as starting an absent stream.
        await this.connectBinding(binding, binding);
        if (!matches()) throw new ActionRejectedError("Привязка задачи изменилась во время подключения. Сообщение не отправлено; проверь /menu и повтори запрос.");
        // Observation age is a health signal, not a reason to resume an
        // existing writer. Command adapters verify ownership before writes.
        this.connections.maintain(binding.id);
        if (!this.connections.connected(binding.id, Infinity)) {
          diagnosticEvent("input.prepare", { stage: "ready", outcome: "failure", reason: "connection-not-ready", ready: false });
          this.store.noteRouteFailure(binding.id, this.now(), "command");
          throw new TaskNotOpenError();
        }
        if (nativeOnly) {
          if (!this.nativeConnectionReady(binding)) {
            this.store.noteRouteFailure(binding.id, this.now(), "command");
            throw new TaskNotOpenError();
          }
          this.requireNativeExecution(binding, generation);
        }
      }
      if (this.codexStopped) throw new TaskNotOpenError();
      if (!matches()) throw new ActionRejectedError("Привязка задачи изменилась во время подключения. Сообщение не отправлено; проверь /menu и повтори запрос.");
      const attempt = this.connectionAttempts.get(binding.id);
      return { close: finish, assertReady: () => {
        if (this.codexStopped || !matches()) throw new ActionRejectedError("Привязка задачи изменилась. Сообщение не отправлено; проверь /menu.");
        if (creator ? !this.desktop.isCreationActive?.(binding)
          : !this.matchesConnection(binding) || !this.connections.connected(binding.id, Infinity)
            || this.connectionAttempts.get(binding.id) !== attempt) throw new TaskNotOpenError();
      } };
    } catch (error) {
      finish();
      if (error instanceof TaskNotOpenError && mode === "queue" && !this.codexStopped && matches()
        && this.desktop.canQueueWithoutLiveConnection?.(binding)) return nativeQueueScope();
      if (error instanceof TaskNotOpenError && this.inspectExternalOwner && !this.codexStopped && matches()) {
        // An observer can read history even if the owning client has no command channel.
        // Preserve the pre-dispatch rejection. Never silently queue a steer or start.
        const state = await this.inspectExternalOwner(binding).catch(() => null);
        if ((state === "active" || state === "idle") && !this.codexStopped && matches()) {
          const hint = this.desktop.canQueueWithoutLiveConnection?.(binding)
            ? " Для отдельного хода можно попробовать /queue и текст запроса." : "";
          throw new TaskNotOpenError("Задача уже открыта в Codex. VKodex видит её состояние, но канал ввода недоступен. "
            + "Сообщение не отправлено. Напиши в открытом клиенте Codex." + hint);
        }
      }
      throw error;
    }
  }

  private restartRecovery: Promise<void> | null = null;

  /** V1 retains the explicitly requested continuation behavior. V2 only
   * reconciles exact owner turns, never authorizing profile acquisition or input. */
  recoverRestartIntent(dataDir: string, expected?: Pick<RestartIntent, "id" | "version">): Promise<void> {
    if (this.startupAdmission || this.codexStopped) return Promise.resolve();
    if (this.restartRecovery) return this.restartRecovery;
    const work = this.recoverRestartIntentOnce(dataDir, expected);
    this.restartRecovery = work;
    void work.then(() => { if (this.restartRecovery === work) this.restartRecovery = null; },
      () => { if (this.restartRecovery === work) this.restartRecovery = null; });
    return work;
  }

  private async reconcileRestartIntent(dataDir: string, intent: RestartIntent): Promise<void> {
    const pending: RestartTaskSnapshot[] = [];
    const verified: { snapshot: RestartTaskSnapshot; peerId: number; current?: () => boolean }[] = [];
    const matches = (snapshot: RestartTaskSnapshot, peerId: number): boolean => {
      const binding = this.store.getBinding(snapshot.bindingId);
      if (this.codexStopped || !binding?.attached || binding.peerId !== peerId ||
          !sameTask(binding, snapshot) || this.store.streamGeneration(binding.id) !== snapshot.generation) return false;
      const claim = this.store.managedOwner(binding);
      // The intent parser accepts either a complete owner tuple or none.
      if (!snapshot.ownerEpoch) return claim === null;
      return claim?.state === "ready" && claim.ownerEpoch === snapshot.ownerEpoch &&
        claim.id === snapshot.ownerClaimId && claim.revision === snapshot.ownerClaimRevision;
    };
    for (const snapshot of intent.tasks) {
      const binding = this.store.getBinding(snapshot.bindingId);
      if (!binding || binding.peerId === null || !snapshot.activeTurnId?.trim() || !matches(snapshot, binding.peerId)) {
        pending.push(snapshot); continue;
      }
      const peerId = binding.peerId;
      try {
        if (snapshot.ownerEpoch) {
          const proof = await this.inspectManagedRestartTurn?.(binding, snapshot);
          if ((proof === "active" || proof === "settled") && matches(snapshot, peerId)) {
            verified.push({ snapshot, peerId }); continue;
          }
        } else {
          const current = await this.inspectNativeRestartTurn?.(binding, snapshot.activeTurnId);
          if (current?.() && matches(snapshot, peerId)) {
            verified.push({ snapshot, peerId, current }); continue;
          }
        }
      } catch { /* An unknown original turn never authorizes a replacement. */ }
      pending.push(snapshot);
    }
    if (pending.length) throw new Error(`Restart recovery is waiting for ${pending.length} Codex task owner(s)`);
    // Pin every local claim through the actual archive write, not only before
    // it. No asynchronous work runs under this brief bridge transaction.
    this.store.atomic(() => {
      for (const { snapshot, peerId, current } of verified)
        if (!matches(snapshot, peerId) || (current && !current())) pending.push(snapshot);
      if (pending.length) throw new Error(`Restart recovery is waiting for ${pending.length} Codex task owner(s)`);
      archiveRestartIntentSync(dataDir, intent);
    });
  }

  private async recoverRestartIntentOnce(dataDir: string, expected?: Pick<RestartIntent, "id" | "version">): Promise<void> {
    const intent = await readRestartIntent(dataDir);
    if (!intent || this.codexStopped) return;
    if (expected && (intent.id !== expected.id || intent.version !== expected.version)) return;
    // This branch precedes recovery's tick/profile inspection. Runtime startup
    // has its own maintenance; this is not a whole-process ingress fence.
    if (intent.version === 2) return this.reconcileRestartIntent(dataDir, intent);
    // Refresh the durable task snapshot before deciding whether a turn truly
    // needs continuation; the value in SQLite is the pre-restart state.
    await this.tick(false);
    const pending: RestartTaskSnapshot[] = [];
    const verifiedManaged: RestartTaskSnapshot[] = [];
    for (const snapshot of intent.tasks) {
      const binding = this.store.getBinding(snapshot.bindingId);
      if (!binding || !binding.attached || binding.peerId === null || !sameTask(binding, snapshot)
        || this.store.streamGeneration(binding.id) !== snapshot.generation) continue;
      const eventId = `${RESTART_EVENT_PREFIX}${intent.id}:${binding.id}`;
      const inputKey = JSON.stringify([binding.peerId, eventId]);
      if (this.store.inputSettled(inputKey)) continue;
      // A managed worker belongs to its captured epoch, not the Desktop owner.
      // Only an authenticated exact-turn snapshot can retire this intent.
      try {
        const managed = await this.inspectManagedRestartTurn?.(binding, snapshot);
        if (managed === "active" || managed === "settled") {
          const current = this.store.managedOwner(binding);
          if (current?.state === "ready" && snapshot.ownerEpoch &&
            current.ownerEpoch === snapshot.ownerEpoch && current.id === snapshot.ownerClaimId &&
            current.revision === snapshot.ownerClaimRevision) {
            verifiedManaged.push(snapshot); continue;
          }
          pending.push(snapshot); continue;
        }
        if (managed === "unknown") { pending.push(snapshot); continue; }
      } catch { pending.push(snapshot); continue; }
      // A captured managed claim must never become a native continuation just
      // because its worker was retired or the registry temporarily vanished.
      if (snapshot.ownerEpoch || snapshot.ownerClaimId || snapshot.ownerClaimRevision !== undefined) {
        pending.push(snapshot); continue;
      }
      if (this.store.managedOwner(binding)) { pending.push(snapshot); continue; }
      // A live Desktop/VS Code owner kept its turn through the bridge restart.
      // Do not resume that task through the profile writer or send a duplicate
      // continuation while the owner is still working.
      try {
        const external = await this.inspectExternalOwner?.(binding);
        if (external === "active") continue;
        if (external === "systemError") { pending.push(snapshot); continue; }
      }
      catch { pending.push(snapshot); continue; }
      let details: TaskDetails | null = null;
      for (let attempt = 0; attempt < 30 && !this.codexStopped; attempt++) {
        try { details = await this.desktop.inspectTask(binding, "restart"); break; }
        catch { await new Promise(resolve => setTimeout(resolve, 1_000)); }
      }
      if (!details || this.codexStopped) { pending.push(snapshot); continue; }
      // Only a confirmed interrupted turn needs a synthetic continuation.
      // An idle/failed task may have completed during the restart; replaying
      // its old prompt would create an unrelated duplicate turn.
      if (details.status !== "interrupted") {
        if (details.status === "unavailable") pending.push(snapshot);
        continue;
      }
      // Both owner reads can yield to a manual turn or a change of route.
      // A captured activity marker identifies the target but never proves
      // that it is still the last interrupted turn in the client.
      const current = this.store.byPeer(binding.peerId);
      if (!current?.attached || current.id !== binding.id || !sameTask(current, snapshot) ||
        this.store.streamGeneration(binding.id) !== snapshot.generation) continue;
      if (this.store.managedOwner(current)) { pending.push(snapshot); continue; }
      if (!snapshot.activeTurnId?.trim() || !details.interruptedTurnId) {
        this.store.enqueue(`restart-unverified:${intent.id}:${binding.id}`, binding.peerId, {
          text: "Не удалось сверить номер прерванного хода. Автоматическое продолжение пропущено. Проверь задачу в Codex.",
        }, binding.id);
        continue;
      }
      if (details.interruptedTurnId !== snapshot.activeTurnId) continue;
      await this.handle({ eventId, peerId: binding.peerId, senderId: this.access.ownerId, restartTurnId: snapshot.activeTurnId,
        text: "Продолжи работу, прерванную техническим перезапуском VKodex. Проверь текущее состояние задачи и файлов, не повторяй уже завершённые действия и продолжи с ближайшего незавершённого шага." });
    }
    // Earlier proofs cannot authorize archiving the whole intent after a
    // later task's asynchronous inspection changed their owner claims.
    for (const snapshot of verifiedManaged) {
      const binding = this.store.getBinding(snapshot.bindingId);
      const current = binding && this.store.managedOwner(binding);
      if (!binding || !binding.attached || binding.peerId === null || !sameTask(binding, snapshot) ||
        this.store.streamGeneration(binding.id) !== snapshot.generation || current?.state !== "ready" ||
        current.ownerEpoch !== snapshot.ownerEpoch || current.id !== snapshot.ownerClaimId ||
        current.revision !== snapshot.ownerClaimRevision) pending.push(snapshot);
    }
    if (pending.length) throw new Error(`Restart recovery is waiting for ${pending.length} Codex task owner(s)`);
    await archiveRestartIntent(dataDir, intent);
  }
  private closeSubscription(bindingId: string): void {
    this.connections.close(bindingId);
    this.diagnosticConnectionIds.delete(bindingId);
    this.manager.panels.disconnected(bindingId);
    this.activity.disconnected(bindingId);
    this.files?.observe(bindingId, "unavailable");
  }

  private enableRolloutFallback(binding: Binding, since = this.now()): void {
    if (!binding.rolloutPath) return;
    if (!this.enabledFallbacks.has(binding.id)) {
      this.fallbackGenerations.set(binding.id, (this.fallbackGenerations.get(binding.id) ?? 0) + 1);
      this.enabledFallbacks.add(binding.id);
    }
    this.historyRecovery.enable(binding.id, since);
  }

  private disableRolloutFallback(binding: Binding): void {
    this.fallbackGenerations.set(binding.id, (this.fallbackGenerations.get(binding.id) ?? 0) + 1);
    this.enabledFallbacks.delete(binding.id);
    this.historyRecovery.disable(binding.id, binding);
    if (this.store.getValue(`rollout-failure:${binding.id}`) !== null) this.store.setValue(`rollout-failure:${binding.id}`, null);
  }

  /**
   * A rare renderer failure leaves owner discovery alive while it stops
   * publishing thread-stream snapshots. The rollout is append-only and keeps
   * stable visible assistant message IDs until Codex rebuilds the branch.
   */
  private async mirrorRolloutFallback(binding: Binding): Promise<void> {
    const original = this.store.getBinding(binding.id);
    const sameRollout = (current: Binding): boolean =>
      (current.rolloutPath ? comparablePath(current.rolloutPath) : undefined)
        === (binding.rolloutPath ? comparablePath(binding.rolloutPath) : undefined);
    if (!binding.attached || binding.peerId === null || !original?.attached || !sameTask(original, binding) || !sameRollout(original)) return;
    const checkpoint = this.store.getValue<TaskObservationCheckpoint>(`projection:${binding.id}`);
    const fallbackGeneration = this.fallbackGenerations.get(binding.id);
    const streamGeneration = this.store.streamGeneration(binding.id);
    const currentPoll = (): boolean => {
      const current = this.store.getBinding(binding.id);
      return !this.codexStopped && this.fallbackGenerations.get(binding.id) === fallbackGeneration
        && this.store.streamGeneration(binding.id) === streamGeneration && !!current && sameRollout(current);
    };
    // A rewritten branch may assign new item IDs to answers from the old
    // rollout. Recovery compares the checkpoint's identities and semantic
    // occurrences before admitting events from either VK or native input.
    const recoverable = this.store.deliveryTurns(binding.id);
    const result = await this.historyRecovery.poll(binding.id, binding, checkpoint,
      this.store.oldestAcceptedTurnAt(binding.id, recoverable), new Set(recoverable.map(turn => turn.turnId)), this.now());
    if (!result || !currentPoll()) return;
    const current = this.store.getBinding(binding.id);
    if (!current?.attached || !sameTask(current, binding) || !sameRollout(current)) return;
    if (result.failure) {
      this.store.setValue(`rollout-failure:${binding.id}`, { at: this.now(), kind: result.failure });
      this.activity.disconnected(binding.id, true);
      return;
    }
    const events = result.events;
    if (result.historyRebuilt) {
      // A rebuilt rollout has now been safely rebased.  The old branch was
      // never replayed, and the persisted checkpoint makes the new branch
      // observable on the next poll even while the task remains detached.
      this.store.setValue(`rollout-rebase:${binding.id}`, { at: this.now(), rolloutPath: result.checkpoint?.rolloutPath ?? binding.rolloutPath });
      this.store.setValue(`rollout-failure:${binding.id}`, null);
    }
    else if (this.store.getValue(`rollout-failure:${binding.id}`) !== null) this.store.setValue(`rollout-failure:${binding.id}`, null);
    if (!events.length || this.codexStopped) {
      if (result.checkpoint) this.store.setValue(`projection:${binding.id}`, result.checkpoint);
      return;
    }
    this.store.atomic(() => {
      const current = this.store.getBinding(binding.id);
      if (!currentPoll() || !current?.attached || !sameTask(current, binding) || !sameRollout(current)) return;
      const inputTurnIds = new Set(events.filter(event => event.type === "user").map(event => event.turnId));
      for (const turn of this.store.deliveryTurns(binding.id)) inputTurnIds.add(turn.turnId);
      const eventTurns = new Set(events.map(event => event.turnId));
      for (const key of Object.keys(checkpoint?.seen ?? {})) {
        const [turnId, type] = JSON.parse(key) as [string, string];
        if (type === "user" && eventTurns.has(turnId)) inputTurnIds.add(turnId);
      }
      this.mirror.acceptObservation(binding.id, events, [...inputTurnIds],
        events.filter(event => event.type === "progress").map(event => event.turnId));
      for (const event of events) {
        const details = this.store.getValue<TaskDetails>(`task-details:${binding.id}`);
        const status = event.type === "status" ? event.status === "completed" ? "idle" : event.status
          : event.type === "progress" ? "running" : event.type === "final" ? "idle" : null;
        // Mirror commits terminal evidence for the entire batch first. Never
        // start a new indicator for an already finished or replayed turn.
        if (status === "running" && this.mirror.hasObservedTerminal(binding.id, event.turnId)) continue;
        if (status) {
          if (details) {
            const { failure: _failure, ...withoutFailure } = details;
            this.store.setValue(`task-details:${binding.id}`, { ...withoutFailure, status });
          }
          this.activity.observeRollout(binding.id, status, event.turnId);
        }
        if (this.startupAdmission) continue;
        if (event.type === "final") {
          this.store.settleAcceptedTurn(binding.id, event.turnId);
          this.files?.observe(binding.id, "idle", event.turnId);
        } else if (event.type === "status") {
          this.files?.observe(binding.id, event.status === "running" ? "running" : "idle", event.turnId);
        }
      }
      if (result.checkpoint) this.store.setValue(`projection:${binding.id}`, result.checkpoint);
    });
  }

  private subscriptionFailed(bindingId: string, failure: TaskStateConnectionFailure): void {
    const binding = this.store.getBinding(bindingId);
    if (this.codexStopped || !binding?.attached || !sameTask(binding, failure.task)) return;
    this.manager.panels.disconnected(bindingId);
    this.activity.disconnected(bindingId);
    this.files?.observe(bindingId, "unavailable");
    this.enableRolloutFallback(binding, failure.lastVerifiedAt ?? this.now());
    this.manager.panels.disconnected(bindingId, failure.error instanceof TaskNotOpenError);
    this.connections.postpone(bindingId, 5_000);
    const reason = failure.error instanceof DesktopUnavailableError ? failure.error.message : "Подключение к десктопу Codex недоступно.";
    this.store.enqueue(`disconnected:${bindingId}`, this.access.ownerId, { text: `Связь с задачей «${binding.title.slice(0, 200)}» прервалась. ${reason} Подключение будет повторено; команды автоматически не повторяются.` });
  }

  private closeInactiveSubscriptions(): void {
    for (const id of this.connections.ids()) {
      const binding = this.store.getBinding(id);
      if (!binding?.attached || binding.peerId === null) { this.closeSubscription(id); if (binding) this.disableRolloutFallback(binding); }
    }
  }

  private releaseIdleSubscription(binding: Binding): void {
    if (this.store.getBinding(binding.id)?.attached !== true) return;
    if (this.connections.isReadOnly(binding.id)) {
      // A native follower holds no writer. Keep its stream so the next native
      // input is visible without a VK message or a competing execution resume.
      this.demanded.delete(binding.id);
      this.pendingReacquire.delete(binding.id);
      this.releasedIdle.delete(binding.id);
      this.setStreamMode(binding.id, "attached");
      this.recordLease(binding.id, "attached");
      return;
    }
    // Legacy release needs original-session proof, not a cached terminal UI
    // status. Periodic maintenance performs the asynchronous scoped drain.
    if (this.desktop.drainIdleExecution && this.desktop.executionDrainSupported?.(binding) !== false) return;
    // Releasing the Codex writer is a normal handoff, not a loss of
    // observability. Keep tailing the append-only rollout while Desktop/VS
    // Code owns the task so direct turns still reach VK without reacquiring a
    // competing stream lease.
    this.enableRolloutFallback(binding, this.now());
    this.demanded.delete(binding.id);
    this.pendingReacquire.delete(binding.id);
    this.releasedIdle.add(binding.id);
    this.setStreamMode(binding.id, "detached");
    this.recordLease(binding.id, "detached");
    // This is a normal handoff, not a connection failure. Keep the projected
    // task status and VK controls intact while releasing the Codex writer.
    this.connections.close(binding.id);
  }

  private async releaseForExternalClient(binding: Binding): Promise<void> {
    if (this.nativeConnectionReady(binding)) {
      const generation = this.store.streamGeneration(binding.id);
      this.requireNativeExecution(binding, generation);
      const handoff = this.store.observationHandoff(binding);
      if (handoff) this.store.completeObservationHandoff(binding, handoff.operationId, generation);
      return;
    }
    const hasLegacyExecution = this.connections.has(binding.id) && !this.connections.isReadOnly(binding.id)
      || this.executionLifecycle(binding) !== null || !!this.desktop.pendingLegacyAcquisition?.(binding)
      || !!this.desktop.legacyAcquisitionState?.(binding);
    // A native-only task can lose its follower when its window closes. Revealing
    // that same client does not transfer execution or settle prior input.
    if (this.nativeExecutionRequired(binding) && this.desktop.revealTask && !hasLegacyExecution
      && !this.store.managedOwner(binding) && !this.desktop.isCreationActive?.(binding)
      && !this.store.transferBlocksInput(binding.id)) return;
    const details = this.store.getValue<TaskDetails>(`task-details:${binding.id}`);
    if (details && (details.status === "running" || details.status === "approval") || this.hasPendingTaskWork(binding.id)) {
      throw new ActionRejectedError("Задача ещё выполняется, ожидает ответа или сверки результата. Дождись завершения либо используй /stop; управление не передано приложению Codex.");
    }
    this.store.beginObservationHandoff(binding, this.store.streamGeneration(binding.id), this.now());
    // Opening a window is not a writer handoff. In particular, closing a
    // legacy subscription outside its drain loses the original-session proof
    // while the native backend may continue retaining the thread.
    const needsDrain = hasLegacyExecution && this.desktop.drainIdleExecution
      && this.desktop.executionDrainSupported?.(binding) !== false;
    if (needsDrain) {
      const generation = this.store.streamGeneration(binding.id);
      const matches = (): boolean => {
        const current = this.store.getBinding(binding.id);
        return !this.codexStopped && !!current?.attached && sameTask(current, binding)
          && this.store.streamGeneration(binding.id) === generation;
      };
      await this.maintainExecutionLifecycle(binding, matches);
      const lifecycle = this.executionLifecycle(binding);
      if (!matches() || lifecycle?.state !== "released"
        || this.releasedExecutionScopes.get(binding.id) !== JSON.stringify([taskKey(binding), generation])) {
        throw new ActionRejectedError(lifecycle?.state === "waiting-unload"
          ? "VKodex отписался от задачи, но Codex ещё не подтвердил освобождение владельца. Открытие Desktop отложено; повторять рабочий запрос не нужно."
          : "Освобождение владельца задачи не подтверждено. Открытие окна не снимет блокировку Desktop; проверка health продолжается, рабочий запрос не повторялся.");
      }
      this.demanded.delete(binding.id);
      this.pendingReacquire.delete(binding.id);
      this.requireNativeExecution(binding, generation);
      return;
    }
    if (this.connections.isReadOnly(binding.id)) { this.releaseIdleSubscription(binding); return; }
    this.demanded.delete(binding.id);
    this.pendingReacquire.delete(binding.id);
    this.releasedIdle.add(binding.id);
    // The explicit /open handoff follows the same read-only observation path
    // as an idle release. Do not leave the VK projection blind while the
    // external client is working.
    this.enableRolloutFallback(binding, this.now());
    this.setStreamMode(binding.id, "detached");
    this.recordLease(binding.id, "detached");
    this.connections.close(binding.id);
    await new Promise(resolve => setImmediate(resolve));
  }

  private hasPendingTaskWork(bindingId: string): boolean {
    return this.store.acceptedTurns(bindingId).length > 0 || this.store.queuedInputs(bindingId).length > 0
      || this.store.unresolvedPromptOperations(bindingId).length > 0;
  }

  private isObservingActiveTurn(bindingId: string): boolean {
    const status = this.store.getValue<TaskDetails>(`task-details:${bindingId}`)?.status;
    return status === "running" || status === "approval";
  }

  private async maintainExecutionLifecycle(binding: Binding, matches: () => boolean): Promise<void> {
    const pendingUnload = ["checking", "waiting-unload", "unavailable"].includes(this.executionLifecycle(binding)?.state ?? "");
    const orphanFollower = this.connections.has(binding.id) && this.connections.isReadOnly(binding.id)
      && this.matchesConnection(binding);
    const orphanTicket = !this.connections.has(binding.id) || orphanFollower
      ? this.desktop.pendingLegacyAcquisition?.(binding) ?? null : null;
    if (!this.desktop.drainIdleExecution || this.desktop.executionDrainSupported?.(binding) === false
      || !pendingUnload && !orphanTicket && (this.connections.isReadOnly(binding.id) || !this.matchesConnection(binding))
      || this.connecting.has(binding.id)
      || this.pendingReacquire.has(binding.id)) return;
    const routeGeneration = this.connections.diagnostic(binding.id)?.routeGeneration ?? 0;
    const connectionAttempt = this.connectionAttempts.get(binding.id);
    if (!pendingUnload && !orphanTicket && routeGeneration === 0) return;
    const last = this.drainAttempts.get(binding.id);
    if (last?.routeGeneration === routeGeneration && !intervalElapsed(this.now(), last.since, 60_000)) return;
    this.drainAttempts.set(binding.id, { since: this.now(), routeGeneration });
    const generation = this.store.streamGeneration(binding.id);
    let retiredWriter = false;
    const writeFact = (state: "checking" | "waiting-unload" | "released" | "blocked" | "unavailable"): void => {
      const previous = this.executionLifecycle(binding);
      const at = this.now();
      const proof = state !== "checking" && state !== "released" ? this.desktop.executionDrainDiagnostic?.(binding) : null;
      this.store.setValue(`execution-lifecycle:${binding.id}`, { taskKey: taskKey(binding), state, at, generation,
        firstSeenAt: previous && previous.state !== "released" ? previous.firstSeenAt ?? previous.at : at,
        ...(proof ? { reason: proof.reason,
          ...(proof.subjectThreadId ? { subjectThreadId: proof.subjectThreadId } : {}),
          ...(Number.isFinite(proof.elapsedMs) ? { reasonSinceAt: at - Math.max(0, proof.elapsedMs!) } : {}),
          ...(Number.isFinite(proof.retryAfterMs) ? { nextRetryAt: at + Math.max(0, proof.retryAfterMs!) } : {}) } :
          state === "checking" && previous?.reason ? { reason: previous.reason } : {}),
      });
      if (state !== "checking") diagnosticEvent("connection.lifecycle", { bindingId: binding.id,
        threadId: binding.threadId, sourceId: binding.sourceId ?? "", stage: "execution-drain", outcome: state === "released" ? "success" : "failure",
        reason: proof?.reason ?? state, streamGeneration: generation, ready: false,
        incidentId: JSON.stringify([binding.id, generation, previous?.firstSeenAt ?? previous?.at ?? at]),
        elapsedMs: Math.max(0, at - (previous?.firstSeenAt ?? previous?.at ?? at)),
        ...(proof?.subjectThreadId ? { subjectThreadId: proof.subjectThreadId } : {}),
        ...(Number.isFinite(proof?.retryAfterMs) ? { retryAfterMs: Math.max(0, proof!.retryAfterMs!) } : {}) });
    };
    const assertScope = (): void => {
      if (orphanTicket) {
        if (!matches() || this.connecting.has(binding.id)
          || this.pendingReacquire.has(binding.id)
          || (orphanFollower
            ? !this.matchesConnection(binding) || !this.connections.isReadOnly(binding.id)
              || this.connections.diagnostic(binding.id)?.routeGeneration !== routeGeneration
              || this.connectionAttempts.get(binding.id) !== connectionAttempt
            : this.connections.has(binding.id))
          || this.desktop.pendingLegacyAcquisition?.(binding) !== orphanTicket)
          throw new ActionRejectedError("Исходное подключение изменилось во время освобождения.");
      } else if (!matches() || this.connecting.has(binding.id) || this.pendingReacquire.has(binding.id)
        || this.connectionAttempts.get(binding.id) !== connectionAttempt
        || (retiredWriter ? this.connections.has(binding.id)
          : !this.matchesConnection(binding) || this.connections.isReadOnly(binding.id)
            || this.connections.diagnostic(binding.id)?.routeGeneration !== routeGeneration))
        throw new ActionRejectedError("Подключение изменилось во время проверки освобождения.");
    };
    writeFact("checking");
    try {
      const result = await this.desktop.drainIdleExecution(binding, () => {
        // The owner revoked new admissions before probing. Recheck the exact
        // local stream synchronously; never close a newer binding/connection.
        assertScope();
        if (orphanTicket) {
          if (orphanFollower) return; // The separate read-only observer keeps its own live lease.
          this.enableRolloutFallback(binding, this.now());
          this.releasedIdle.add(binding.id);
          this.setStreamMode(binding.id, "detached");
          this.recordLease(binding.id, "detached");
          return;
        }
        this.enableRolloutFallback(binding, this.now());
        this.releasedIdle.add(binding.id);
        this.setStreamMode(binding.id, "detached");
        // No receipt or accepted turn is consumed by subscription cleanup.
        this.connections.close(binding.id);
        retiredWriter = true;
        this.recordLease(binding.id, "detached");
      }, assertScope);
      if (matches()) {
        writeFact(result);
        if (result === "released") {
          this.releasedExecutionScopes.set(binding.id, JSON.stringify([taskKey(binding), generation]));
          this.recordLease(binding.id, "detached");
        }
      }
    } catch { if (matches()) writeFact("unavailable"); }
  }

  private pollHealth(): void {
    // Health must keep running while a previous update waits for an unavailable
    // client. Otherwise its stale pre-restart report can mask that very stall.
    const now = this.now();
    if (!this.stopped && intervalElapsed(now, this.lastHealthAt, this.healthIntervalMs))
      void this.checkHealth().catch(() => {});
  }

  tick(waitForConnections = true, bindingId?: string): Promise<void> {
    this.pollHealth();
    return this.updateCodex(waitForConnections, bindingId);
  }

  private updateCodex(waitForConnections: boolean, bindingId?: string): Promise<void> {
    if (this.codexStopped) return Promise.resolve();
    if (this.startupAdmission) return this.maintenanceObservation(waitForConnections, bindingId);
    try { this.reconcileManagedQueueReceipt(); } catch { /* Preserve original debt on unavailable journal. */ }
    this.updateStartedAt = this.now();
    try { this.update(); }
    catch (error) { return Promise.reject(error); }
    finally { this.updateStartedAt = null; }
    this.scheduleStageMaintenance();
    // Production ticks only schedule single-flight jobs. Explicit diagnostic
    // batches may wait for this snapshot without holding subsequent ticks.
    const jobs = [...this.maintenance.values()].filter(job => !bindingId || job.bindingId === bindingId);
    return waitForConnections ? Promise.allSettled(jobs.map(job => job.work)).then(async () => {
      const connection = bindingId ? this.connecting.get(bindingId) : null;
      await Promise.allSettled(bindingId ? connection ? [connection] : [] : this.connecting.values());
      void this.delivery.flush().catch(() => {});
    }) : Promise.resolve();
  }

  /** Only proven passive streams/local rollout projections may run here.
   * Never call general update: it schedules creator/transfer/receipt work. */
  private maintenanceObservation(wait: boolean, bindingId?: string): Promise<void> {
    this.mirror.tick();
    this.activity.tick();
    this.closeInactiveSubscriptions();
    const bindings = this.store.bindings();
    for (const binding of this.observationOrder(bindings)) {
      if (!binding.attached || binding.peerId === null) continue;
      this.prepareBindingObservation(binding);
      if (this.matchesConnection(binding)) { this.connections.maintain(binding.id); continue; }
      if (this.passiveStates && this.connecting.size < 6 && this.connections.canAttempt(binding.id))
        void this.connectBinding(binding, binding, "observe").catch(() => {});
      else {
        const checkpoint = this.store.getValue<TaskObservationCheckpoint>(`projection:${binding.id}`);
        this.enableRolloutFallback(binding, checkpoint?.lastObservedAt ?? checkpoint?.since ?? this.now());
      }
    }
    this.scheduleRolloutFallbacks(bindings);
    void this.delivery.flush().catch(() => {});
    if (!wait) return Promise.resolve();
    return Promise.allSettled([...this.maintenance.values()].filter(job => !bindingId || job.bindingId === bindingId)
      .map(job => job.work)).then(async () => {
        await Promise.allSettled(bindingId ? [this.connecting.get(bindingId)].filter(value => value !== undefined)
          : this.connecting.values());
      });
  }

  /** Audit abandoned writer reservations away from the delivery tick. Automatic
   * Recycle Bin moves remain off until pathname substitution is eliminated. */
  private scheduleStageMaintenance(): void {
    if (this.codexStopped || !this.files || this.stageMaintenance
      || !intervalElapsed(this.now(), this.lastStageMaintenanceAt, 5 * 60_000)) return;
    this.lastStageMaintenanceAt = this.now();
    this.stageMaintenanceStartedAt = this.now();
    this.stageMaintenanceLastAttemptAt = this.now();
    const work = (async () => {
      await this.files!.reconcileAbandonedStageReservations(8);
      try {
        const audit = await this.files!.auditStagedArtifactsBatch(this.now(), 8);
        this.stageLedgerAudit = { lastAttemptAt: this.now(), ...audit, failed: false };
      } catch (error) {
        this.stageLedgerAudit = { ...this.stageLedgerAudit, lastAttemptAt: this.now(), failed: true };
        throw error;
      }
    })();
    this.stageMaintenance = work;
    void work.then(
      () => { this.stageMaintenanceFailed = false; },
      () => { this.stageMaintenanceFailed = true; },
    ).then(() => {
      if (this.stageMaintenance === work) this.stageMaintenance = null;
      this.stageMaintenanceStartedAt = null;
    });
  }

  private background(key: string, phase: string, work: (setPhase: (phase: string) => void) => Promise<void>, bindingId?: string): void {
    if (this.codexStopped || this.maintenance.has(key)) return;
    const pending = Promise.resolve().then(async () => { if (!this.codexStopped) await work(phase => { job.phase = phase; }); });
    const job: MaintenanceJob = { phase, ...(bindingId ? { bindingId } : {}), startedAt: this.now(), work: pending };
    this.maintenance.set(key, job);
    const settled = () => { if (this.maintenance.get(key) === job) this.maintenance.delete(key); };
    void pending.then(settled, settled);
  }

  private listConnectionTasks(): Promise<Awaited<ReturnType<CodexTasks["listTasks"]>>> {
    if (!this.catalogRead) {
      const pending = Promise.resolve().then(() => this.desktop.listTasks());
      this.catalogRead = pending;
      const settled = () => { if (this.catalogRead === pending) this.catalogRead = null; };
      void pending.then(settled, settled);
    }
    return this.catalogRead;
  }

  private prepareBindingObservation(binding: Binding): void {
    if (binding.attached && binding.peerId !== null) {
      const key = "agent-mail-cursor:" + binding.id;
      const scope = this.agentMessageScope(binding);
      const mail = this.store.getValue<AgentMessageCheckpoint>(key);
      if (mail?.scope !== scope) {
        const since = this.now();
        this.store.setValue(key, { scope, since, delegationsSince: since,
          rolloutPath: binding.rolloutPath ? comparablePath(binding.rolloutPath) : "" } satisfies AgentMessageCheckpoint);
      } else if (mail.delegationsSince === undefined) {
        // Older bridges already scanned these inputs without recording their IDs.
        // Preserve pending outgoing calls and the cursor across the upgrade.
        this.store.setValue(key, { ...mail, delegationsSince: Math.max(mail.since, this.startedAt) });
      }
    } else this.historyRecovery.forgetAgentMessages?.(binding.id);
    const previousTask = this.observedTasks.get(binding.id);
    if (previousTask && !sameTask(previousTask, binding)) {
      // Transfer changes the task behind a stable VK binding. An in-memory
      // fallback boundary from the source must never be reused for the fork.
      this.disableRolloutFallback(previousTask);
      this.releasedIdle.delete(binding.id);
      this.demanded.delete(binding.id);
      this.pendingReacquire.delete(binding.id);
    }
    this.observedTasks.set(binding.id, binding);
    // Detached ownership is persisted across a bridge restart. Rehydrate
    // the read-only rollout observer before polling, otherwise direct
    // Desktop/VS Code turns become invisible until VK explicitly reopens
    // the task and reacquires its writer lease.
    if (binding.attached && binding.peerId !== null && this.streamMode(binding.id) === "detached"
      && !this.matchesConnection(binding) && !this.connecting.has(binding.id)) {
      const checkpoint = this.store.getValue<TaskObservationCheckpoint>(`projection:${binding.id}`);
      this.enableRolloutFallback(binding, checkpoint?.lastObservedAt ?? checkpoint?.since ?? this.now());
    }
  }

  private agentMessageScope(binding: Binding): string {
    return JSON.stringify([taskKey(binding), binding.peerId, this.store.streamGeneration(binding.id)]);
  }

  private async mirrorAgentMessages(binding: Binding): Promise<void> {
    if (!binding.rolloutPath || !this.historyRecovery.pollAgentMessages) return;
    const key = "agent-mail-cursor:" + binding.id;
    const checkpoint = this.store.getValue<AgentMessageCheckpoint>(key);
    if (!checkpoint || checkpoint.scope !== this.agentMessageScope(binding)) return;
    const result = await this.historyRecovery.pollAgentMessages(binding.id, binding, checkpoint, this.now());
    if (!result || this.codexStopped) return;
    const readPath = binding.rolloutPath;
    this.store.atomic(() => {
      const current = this.store.getBinding(binding.id);
      if (!current?.attached || this.agentMessageScope(current) !== checkpoint.scope || !sameRolloutPath(current.rolloutPath ?? "", readPath)) return;
      for (const event of result.events) this.mirror.accept(binding.id, event);
      this.store.setValue(key, result.checkpoint);
    });
  }

  // Failed subscriptions can become eligible again before a fixed-order
  // scan reaches every chat. Rotate only when a subscription actually starts.
  private observationOrder(bindings: Binding[]): Binding[] {
    const last = bindings.findIndex(binding => binding.id === this.lastPassiveAttempt);
    if (last >= 0) return bindings.slice(last + 1).concat(bindings.slice(0, last + 1));
    const busy: Binding[] = [], rest: Binding[] = [];
    for (const binding of bindings) {
      if (binding.attached && binding.peerId !== null && this.isObservingActiveTurn(binding.id)) busy.push(binding);
      else rest.push(binding);
    }
    return busy.concat(rest);
  }

  private update(): void {
    if (this.codexStopped) return;
    this.mirror.tick();
    this.manager.panels.transfers.tick();
    this.closeInactiveSubscriptions();
    this.activity.tick();
    const bindings = this.store.bindings();
    for (const binding of this.observationOrder(bindings)) {
      this.prepareBindingObservation(binding);
      // A final can enter the durable VK outbox before an earlier, lost
      // turn/start acknowledgement is recovered. Repair older stranded
      // accepted-turn markers without reacquiring or replaying the task.
      for (const turn of this.store.acceptedTurns(binding.id)) {
        if (this.mirror.hasObservedTerminal(binding.id, turn.turnId)) this.store.settleAcceptedTurn(binding.id, turn.turnId);
      }
      const generation = this.store.streamGeneration(binding.id);
      const suffix = JSON.stringify([binding.id, taskKey(binding), generation]);
      if (!this.maintenance.has(`connection:${suffix}`)) this.scheduleNativeObservationRecovery(binding, generation);
      this.background(`connection:${suffix}`, "connection", setPhase => this.maintainBinding(binding, generation, setPhase), binding.id);
    }
    this.scheduleRolloutFallbacks(bindings);
    this.background("panels", "panels", () => this.manager.panels.tick());
    this.background("edit-readback", "panels", () => this.manager.reconcileEdits());
    void this.delivery.flush().catch(() => {});
  }

  /**
   * Do not turn every detached task into a pending promise: a cold rollout
   * reader can allocate and parse a large window. Scheduling only open slots
   * keeps CPU and RSS bounded, while the cursor eventually gives every
   * enabled fallback a turn.
   */
  private scheduleRolloutFallbacks(bindings: readonly Binding[]): void {
    const candidates = bindings.filter(binding => binding.attached && binding.peerId !== null
      && !!binding.rolloutPath && (this.enabledFallbacks.has(binding.id) || this.historyRecovery.pollAgentMessages));
    if (!candidates.length) { this.historyPollCursor = this.activeHistoryPollCursor = this.activeMailPollCursor = 0; return; }
    const active = [...this.maintenance.values()].filter(job => job.phase === "history").length;
    const slots = Math.max(0, MAX_CONCURRENT_ROLLOUT_FALLBACK_POLLS - active);
    if (!slots) return;
    const mail: Array<() => void> = [];
    const onFree = () => { mail.shift()?.(); };
    const historyKey = (binding: Binding, generation: number) =>
      `history:${JSON.stringify([binding.id, taskKey(binding), generation])}`;
    const schedule = (binding: Binding): boolean => {
      const key = historyKey(binding, this.store.streamGeneration(binding.id));
      if (this.maintenance.has(key)) return false;
      this.background(key, "history", async () => {
        if (this.enabledFallbacks.has(binding.id)) await this.mirrorRolloutFallback(binding);
        await this.mirrorAgentMessages(binding);
      }, binding.id);
      const job = this.maintenance.get(key);
      if (job) void job.work.then(onFree, onFree);
      return true;
    };
    // A missing native listener can leave the rollout as the only live feed.
    // Rotate one slot through those busy tasks. Always keep the last slot for
    // the full rotation so cold starts and agent mail still get discovered.
    let scheduled = 0;
    if (slots > 1 && candidates.length > slots) {
      const busy = candidates.filter(b => this.enabledFallbacks.has(b.id) && this.isObservingActiveTurn(b.id));
      for (let offset = 0; offset < busy.length; offset++) {
        const index = (this.activeHistoryPollCursor + offset) % busy.length;
        if (!schedule(busy[index]!)) continue;
        this.activeHistoryPollCursor = (index + 1) % busy.length;
        scheduled++;
        break;
      }
    }
    const start = this.historyPollCursor % candidates.length;
    for (let offset = 0; offset < candidates.length && scheduled < slots; offset++) {
      const index = (start + offset) % candidates.length;
      if (!schedule(candidates[index]!)) continue;
      scheduled++;
      this.historyPollCursor = (index + 1) % candidates.length;
    }

    // A native stream may publish a final while the preceding agent reply is
    // only in the rollout. Reuse slots as this wave finishes, without taking
    // any reads away from the regular rotation or waiting on a slow reader.
    if (!this.historyRecovery.pollAgentMessages || !scheduled) return;
    const live = candidates.filter(b => !this.enabledFallbacks.has(b.id) && this.isObservingActiveTurn(b.id));
    const first = this.activeMailPollCursor;
    for (let offset = 0; offset < live.length && mail.length < Math.min(2, scheduled); offset++) {
      const index = (first + offset) % live.length;
      const binding = live[index]!;
      const generation = this.store.streamGeneration(binding.id);
      const key = historyKey(binding, generation);
      if (this.maintenance.has(key)) continue;
      this.activeMailPollCursor = (index + 1) % live.length;
      mail.push(() => this.background(key, "history", async () => {
        const current = this.store.getBinding(binding.id);
        if (!current?.attached || current.peerId !== binding.peerId || !sameTask(current, binding)
          || this.store.streamGeneration(binding.id) !== generation) return;
        await this.mirrorAgentMessages(current);
      }, binding.id));
    }
  }

  private async maintainBinding(listed: Binding, generation: number, setPhase: (phase: string) => void): Promise<void> {
    // Keep the ordinary passive reconnect from racing a one-shot native
    // discovery/launch. Other bindings continue on their own maintenance jobs.
    const recovery = this.maintenance.get(`native-observation-recovery:${listed.id}`);
    if (recovery) await recovery.work;
    const matches = (): boolean => {
      const current = this.store.getBinding(listed.id);
      return !this.codexStopped && !!current?.attached && sameTask(current, listed)
        && this.store.streamGeneration(listed.id) === generation;
    };
    if (!matches()) return;
    // Re-reading every profile catalog for each conversation made a full
    // reconnect proportional to the number of bindings. During a renderer
    // outage, serial five-second subscription attempts could hold one update
    // for minutes and make the health report itself stale.
    let binding = listed;
    let existing = this.connections.has(binding.id);
    if (existing && !this.matchesConnection(binding)) {
      this.closeSubscription(binding.id); existing = false;
    }
    // A subscription already being resumed is owned by its original task.
    // Wait for that attempt to settle before trying this binding again, but
    // keep the rest of the bridge update and health checks running.
    if (this.connecting.has(binding.id)) return;
    if (!binding.attached || binding.peerId === null) {
      this.closeSubscription(binding.id); this.disableRolloutFallback(binding); return;
    }
    if (binding.paused) {
      // Clear privacy pauses left by versions that treated conversation
      // membership as an authorization boundary.
      this.store.setPaused(binding.id, false);
      binding = this.store.getBinding(binding.id)!;
    }
    await this.maintainExecutionLifecycle(binding, matches);
    if (!matches()) return;
    existing = this.connections.has(binding.id);
    // An old status or unresolved input journal does not authorize a writer
    // resume. Background recovery always uses the passive transport below.
    // A final answer is persisted before delivery is attempted. Closing a
    // terminal subscription must not depend on VK upload/send latency; the
    // durable outbox remains independently deliverable.
    if (this.connections.has(binding.id)) {
      const details = this.store.getValue<TaskDetails>(`task-details:${binding.id}`);
      if (details && ["idle", "failed", "interrupted"].includes(details.status)
        && !this.demanded.has(binding.id) && !this.hasPendingTaskWork(binding.id)) {
        this.releaseIdleSubscription(binding);
      }
    }
    this.flushCreation(binding);
    if (this.desktop.isCreationActive?.(binding)) {
      if (existing) this.closeSubscription(binding.id);
      try {
        setPhase("creator-inspect");
        const details = await this.desktop.inspectTask(binding);
        if (!matches() || !this.desktop.isCreationActive?.(binding)) return;
        this.manager.panels.observe(binding.id, details);
        this.files?.observe(binding.id, details.status);
      } catch { /* The creation owner may have handed off between both checks. */ }
      return;
    }
    if (!existing && !this.passiveStates) { this.enableRolloutFallback(binding); return; }
    if (!existing && !this.connections.canAttempt(binding.id)) return;
    if (existing) { this.connections.maintain(binding.id); return; }
    if (this.connecting.size >= 6) return;
    setPhase("catalog");
    const listedTasks = await this.listConnectionTasks();
    const task = listedTasks.find(task => sameTask(task, binding));
    const current = this.store.getBinding(binding.id);
    if (!matches() || !current?.attached) return;
    // Catalog I/O can overlap a foreground attach or a transfer. Never
    // replace its newer stream or restore source metadata from an old list.
    if (!sameTask(current, binding) || this.connecting.has(binding.id)
      || this.matchesConnection(binding) || this.connecting.size >= 6) return;
    if (!task) {
      this.connections.postpone(binding.id, 30_000);
      this.manager.panels.disconnected(binding.id, true);
      this.activity.disconnected(binding.id);
      this.files?.observe(binding.id, "unavailable");
      return;
    }
    const refreshed = this.store.ensureBinding(task);
    this.connectBinding(refreshed, task, "observe");
    this.closeInactiveSubscriptions();
  }

  private connectBinding(binding: Binding, task: TaskRef, intent: "command" | "observe" = "command"): Promise<void> {
    const pending = this.connecting.get(binding.id);
    if (pending) {
      diagnosticEvent("connection.join", { bindingId: binding.id, threadId: task.threadId,
        connectionAttemptId: this.diagnosticConnectionIds.get(binding.id), intent, reason: "already-connecting" });
      return pending;
    }
    const current = this.store.getBinding(binding.id);
    if (this.codexStopped || !current?.attached || !sameTask(current, task)) {
      diagnosticEvent("connection.skip", { bindingId: binding.id, threadId: task.threadId, intent,
        reason: this.codexStopped ? "runtime-stopped" : !current?.attached ? "not-attached" : "stale" });
      return Promise.resolve();
    }
    const lifecycle = this.executionLifecycle(current);
    if (intent === "command" && (this.nativeExecutionRequired(current) || this.store.observationHandoff(current)
      || lifecycle && ["checking", "waiting-unload", "released", "unavailable"].includes(lifecycle.state)))
      intent = "observe"; // Persisted drain intent never authorizes legacy writer reacquisition after restart.
    if (this.matchesConnection(binding)) {
      diagnosticEvent("connection.skip", { bindingId: binding.id, threadId: task.threadId, intent, reason: "matching",
        connectionAttemptId: this.diagnosticConnectionIds.get(binding.id) });
      return Promise.resolve();
    }
    const transport = intent === "observe" ? this.passiveStates : undefined;
    if (intent === "observe" && !transport) {
      diagnosticEvent("connection.skip", { bindingId: binding.id, threadId: task.threadId, intent, reason: "no-passive-route" });
      this.enableRolloutFallback(current); return Promise.resolve();
    }
    if (intent === "observe") this.lastPassiveAttempt = binding.id;
    const generation = this.store.streamGeneration(binding.id);
    this.connectionGenerations.set(binding.id, generation);
    this.connectionAttempts.set(binding.id, Symbol("task-connection"));
    const connectionAttemptId = randomUUID();
    this.diagnosticConnectionIds.set(binding.id, connectionAttemptId);
    const currentGeneration = (): boolean => !this.applications.codexDisconnected && this.store.streamGeneration(binding.id) === generation;
    const checkpointKey = `projection:${binding.id}`;
    let passiveSnapshotObserved = false;
    const start = diagnosticScope({ connectionAttemptId, bindingId: binding.id, threadId: task.threadId,
      sourceId: task.sourceId ?? "", streamGeneration: generation }, async () => {
      const trace = captureDiagnostic();
      const connectStartedAt = this.now();
      trace("connection.start", { intent });
      try {
        await this.connections.connect(binding.id, task, (state, initial) => {
          const current = this.store.getBinding(binding.id);
          if (!currentGeneration() || !this.connections.matches(binding.id, task) || !current?.attached || !sameTask(current, task)) return;
          this.store.atomic(() => {
            const mail = this.store.getValue<AgentMessageCheckpoint>("agent-mail-cursor:" + binding.id);
            const mailOptions = mail?.scope === this.agentMessageScope(current)
              ? { agentMessagesSince: mail.since, delegationsSince: mail.delegationsSince ?? this.startedAt }
              : { agentMessagesSince: this.now() };
            if (this.startupAdmission) {
              const previous = this.store.getValue<TaskObservationCheckpoint>(checkpointKey);
              const observation = this.observeTaskState(state, previous, this.now(), {
                ...mailOptions,
                rebaseline: initial && previous === null,
                finalRecorded: eventId => this.store.hasEvent(binding.id, eventId),
              });
              observeCodexInputs(this.store, current, observation, { observeOnly: true });
              this.mirror.acceptObservation(binding.id, observation.events, observation.inputTurnIds,
                observation.activeTurnId ? [observation.activeTurnId] : [], observation);
              this.store.setValue(checkpointKey, observation.checkpoint);
              this.store.setValue(`task-details:${binding.id}`, observation.details);
              this.activity.connected(binding.id);
              this.activity.observe(binding.id, observation.details.status, observation.activeTurnId);
              this.recordLease(binding.id, "attached", observation.activeTurnId);
              return; // Projection is not an old operation/queue settlement receipt.
            }
            this.store.setValue(`route-failure:${binding.id}`, null);
            this.disableRolloutFallback(current);
            this.store.markDesktopHandoff(binding.id, task, "live", this.now());
            const editable = this.store.editableRequest(binding.id);
            if (editable?.turnId) this.files?.associateTurn(binding.id, editable.operationId, editable.turnId);
            const recoverFinalTurnIds = new Set(this.store.deliveryTurns(binding.id).map(turn => turn.turnId));
            if (editable?.turnId) recoverFinalTurnIds.add(editable.turnId);
            const previous = this.store.getValue<TaskObservationCheckpoint>(checkpointKey);
            const reconnectingOnDemand = this.demanded.has(binding.id) || this.releasedIdle.has(binding.id)
              || intent === "observe" && previous !== null;
            const observation = this.observeTaskState(state, previous, this.now(), {
              ...mailOptions,
              // A task released after a completed turn must reconcile direct
              // Desktop/VS Code changes made while VKodex was detached.
              rebaseline: initial && !reconnectingOnDemand,
              recoverFinalTurnIds: [...recoverFinalTurnIds],
              finalRecorded: eventId => this.store.hasEvent(binding.id, eventId),
            });
            observeCodexInputs(this.store, current, observation, { observeOnly: false, files: this.files });
            this.mirror.acceptObservation(binding.id, observation.events, [
              ...observation.inputTurnIds,
              ...this.store.deliveryTurns(binding.id).map(turn => turn.turnId),
            ], observation.activeTurnId ? [observation.activeTurnId] : [], observation);
            for (const event of observation.events) {
              if (event.type === "final") {
                this.store.settleAcceptedTurn(binding.id, event.turnId);
                this.files?.observe(binding.id, "idle", event.turnId);
              } else if (event.type === "status") {
                this.files?.observe(binding.id, event.status === "running" ? "running" : event.status === "completed" ? "idle" : event.status, event.turnId);
                if (event.status !== "running") this.store.settleAcceptedTurn(binding.id, event.turnId);
              }
            }
            this.store.setValue(checkpointKey, observation.checkpoint);
            const details = observation.details;
            this.manager.questions.observeQuestions(current, observation.questions, observation.activeTurnId);
            this.manager.panels.observe(binding.id, details);
            const failure = !this.store.isRetiredTurn(current, observation.latestTurnId) && taskFailureText(details.failure);
            if (failure) {
              this.store.enqueue(`task-failure:${binding.id}:${observation.latestTurnId}`, current.peerId!, { text: failure, buttons: [MENU_BUTTON] }, binding.id);
            }
            this.files?.observe(binding.id, details.status);
            this.activity.connected(binding.id);
            this.activity.observe(binding.id, details.status, observation.activeTurnId);
            this.recordLease(binding.id, "attached", observation.activeTurnId);
            if (details.status === "running" || details.status === "approval") {
              this.releasedIdle.delete(binding.id);
              this.setStreamMode(binding.id, "attached");
            }
            if (details.status !== "running" && details.status !== "approval" && !this.pendingReacquire.has(binding.id)) {
              this.demanded.delete(binding.id);
            }
          });
          if (transport === this.passiveStates) {
            passiveSnapshotObserved = true;
            this.markNativeObservationRecovered(current, generation);
          }
          const latest = this.store.getValue<TaskDetails>(`task-details:${binding.id}`);
          if (latest && ["idle", "failed", "interrupted"].includes(latest.status)
            && !this.demanded.has(binding.id) && !this.hasPendingTaskWork(binding.id)) {
            this.releaseIdleSubscription(binding);
          }
        }, failure => {
          trace("connection.result", { outcome: "failure", stage: "notification", ...diagnosticError(failure.error) });
          if (currentGeneration()) this.subscriptionFailed(binding.id, failure);
        }, undefined, transport);
        if (this.codexStopped || !currentGeneration() || !this.connections.matches(binding.id, task)) {
          trace("connection.result", { outcome: "failure", reason: "stale", elapsedMs: this.now() - connectStartedAt });
          return;
        }
        trace("connection.result", { outcome: "success", stage: "ready", elapsedMs: this.now() - connectStartedAt });
        if (!this.startupAdmission && this.nativeConnectionReady(binding)) this.requireNativeExecution(binding, generation);
        if (!this.startupAdmission && this.nativeConnectionReady(binding)) {
          const handoff = this.store.observationHandoff(binding);
          if (handoff) this.store.completeObservationHandoff(binding, handoff.operationId, generation);
        }
        if (passiveSnapshotObserved && transport === this.passiveStates)
          this.markNativeObservationRecovered(binding, generation);
        if (!this.startupAdmission) this.store.markDesktopHandoff(binding.id, task, "live", this.now());
      } catch (error) {
        trace("connection.result", { outcome: "failure", stage: "subscribe", elapsedMs: this.now() - connectStartedAt,
          ...diagnosticError(error) });
        const current = this.store.getBinding(binding.id);
        if (this.codexStopped || !currentGeneration() || !current?.attached || !sameTask(current, task)) return;
        if (transport === this.passiveStates && error instanceof TaskNotOpenError) {
          const activeTurn = this.isObservingActiveTurn(binding.id);
          if (activeTurn || this.nativeExecutionRequired(current) || this.store.observationHandoff(current)) {
            this.store.noteRouteFailure(binding.id, this.now(), "observation", activeTurn);
          }
        }
        if (this.connections.matches(binding.id, task)) this.closeSubscription(binding.id);
        this.manager.panels.disconnected(binding.id, error instanceof TaskNotOpenError);
        this.enableRolloutFallback(current, connectStartedAt);
        this.activity.disconnected(binding.id);
        this.files?.observe(binding.id, "unavailable");
        this.connections.postpone(binding.id, 5_000);
        // A configured launcher may still be bringing the owner online. Keep
        // probing without filling the manager conversation with expected retries.
        if (error instanceof TaskNotOpenError) return;
        const reason = error instanceof DesktopUnavailableError ? error.message : "Не удалось получить состояние Codex.";
        this.store.enqueue(`unavailable:${binding.id}`, this.access.ownerId, {
          text: `Не удалось подключиться к задаче «${binding.title.slice(0, 200)}». ${reason} Подключение будет повторено; новая задача вместо неё не создаётся.`,
        });
      }
    });
    this.connecting.set(binding.id, start);
    const settled = () => {
      if (this.connecting.get(binding.id) === start) this.connecting.delete(binding.id);
    };
    void start.then(settled, settled);
    return start;
  }

  private async stopCodex(): Promise<void> {
    this.files?.haltStagedMaintenance();
    const transfersStopped = this.manager.panels.transfers.stop();
    this.activity.stop();
    // A full stop drains accepted inputs first. An explicit disconnect must
    // not wait for unrelated peers or for its own in-flight command.
    if (!this.applications.codexDisconnected) await this.manager.idle();
    await this.operationReconciliation?.catch(() => {});
    await this.queueReconciliation?.catch(() => {});
    await this.managedReceiptReconciliation?.catch(() => {});
    await this.connections.stop();
    await Promise.allSettled(this.connecting.values());
    this.unsubscribeCreation?.(); this.unsubscribeCreation = null;
    await Promise.allSettled([...this.maintenance.values()].map(job => job.work));
    await this.stageMaintenance?.catch(() => {});
    await transfersStopped;
    await this.files?.stop();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    await this.applications.stop();
    await this.manager.idle();
    await this.delivery.idle();
  }
}

/** @deprecated Use the transport-neutral BridgeRuntime name. */
export { BridgeRuntime as DesktopBridgeRuntime };
