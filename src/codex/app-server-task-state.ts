import { createHash } from "node:crypto";
import { parseAsyncQuestionReply, type CodexQuestions } from "../core/codex-questions.js";
import { TaskOwnedByClientError, taskKey, type TaskDetails, type TaskEvent, type TaskRef } from "../core/codex-tasks.js";
import type { TaskObservation, TaskObservationCheckpoint, TaskObservationOptions, TaskObservedInput } from "../core/task-observation.js";
import type { TaskState, TaskStateStream, TaskStateTransport } from "../core/task-state.js";
import { AppServerRejectedError, AppServerUnavailableError, type AppServerEnvelope, type AppServerRpc } from "./app-server-connection.js";
import { isAutomationHeartbeatInput, visibleAutomationHeartbeatOutput } from "../core/automation-heartbeat.js";
import { readComposerPrediction, readPredictionUpdate, type ComposerPrediction } from "../core/composer-prediction.js";
import { isNativeFunctionOutput, nativeAgentCommunication } from "../desktop/agent-communication.js";

type JsonObject = Record<string, unknown>;
const isObject = (value: unknown): value is JsonObject => value !== null && typeof value === "object" && !Array.isArray(value);
const string = (value: unknown): string | null => typeof value === "string" && value ? value : null;

export interface AppServerStreamDiagnostic {
  readonly phase: "resume" | "verify" | "disconnect" | "unsubscribe" | "reattach-fence";
  readonly outcome: "attempt" | "confirmed" | "failed" | "skipped" | "blocked";
  readonly reason?: "app-server-unavailable" | "app-server-timeout" | "rejected" | "other" | "owner-busy" |
    "not-subscribed" | "invalid-unsubscribe-response" | "disconnected" | "resume-unconfirmed" | "read-failed" |
    "still-loaded" | "not-loaded" | "already-unloaded";
}
const releaseFailureReason = (error: unknown): "app-server-unavailable" | "app-server-timeout" | "rejected" | "other" =>
  error instanceof AppServerRejectedError ? "rejected" : error instanceof AppServerUnavailableError
    ? error.reason === "timeout" ? "app-server-timeout" : "app-server-unavailable" : "other";

interface NativeTurn {
  readonly id: string;
  readonly status: string;
  readonly startedAt: number;
  readonly items: readonly JsonObject[];
  readonly error: JsonObject | null;
}

interface NativeSnapshot extends TaskState {
  readonly prediction?: ComposerPrediction;
  readonly kind: "app-server";
  readonly threadId: string;
  readonly title: string | null;
  readonly cwd: string | null;
  readonly model: string | null;
  readonly effort: string | null;
  readonly runtimeStatus: string;
  readonly startedTurnId?: string;
  readonly context: TaskDetails["context"];
  readonly questions: readonly CodexQuestions[];
  readonly turns: readonly NativeTurn[];
}

/** Older interrupted turns may also be marked inProgress in a history page. */
export function activeAppServerTurn(state: TaskState): NativeTurn | undefined {
  if (state.kind !== "app-server" || !Array.isArray(state.turns)) return;
  const latest = (state as NativeSnapshot).turns.at(-1);
  if (latest?.status === "inProgress" && (state.runtimeStatus === "active"
    || state.runtimeStatus === "idle" && state.startedTurnId === latest.id)) return latest;
}

function conversationItem(item: unknown, threadId: string, turnId: string, completedAtMs?: number): JsonObject | null {
  if (!isObject(item)) return null;
  // App Server can omit the item's timestamp. Only a live item/completed
  // notification supplies a fallback, never the time we read a history page.
  if (item.type === "agentMessage" && item.delivery === "async" && completedAtMs !== undefined)
    return { ...item, completedAtMs: item.completedAtMs ?? completedAtMs };
  if (item.type === "userMessage" || item.type === "agentMessage") return item;
  if (item.type === "steeringUserMessage" && item.status === "accepted" && parseAsyncQuestionReply(item.input).length) return item;
  const mail = nativeAgentCommunication(item, turnId, threadId);
  return mail ? { ...mail, completedAtMs: item.completedAtMs ?? completedAtMs,
    ...(isNativeFunctionOutput(item) ? { delegation: true } : {}) } : null;
}

function parseTurn(value: unknown, threadId: string): NativeTurn | null {
  if (!isObject(value) || !string(value.id) || !Array.isArray(value.items)) return null;
  return {
    id: String(value.id), status: String(value.status ?? ""),
    startedAt: typeof value.startedAt === "number" ? value.startedAt * 1000 : 0,
    // Runtime mirroring needs only visible conversation items. Keeping tool
    // output for every attached task made a cold bridge start retain hundreds
    // of megabytes and could time out the shared profile connection.
    items: value.items.map(item => conversationItem(item, threadId, String(value.id))).filter(isObject),
    error: isObject(value.error) ? value.error : null,
  };
}

function textInput(content: unknown): string {
  return Array.isArray(content) ? content.filter(isObject)
    .filter(item => item.type === "text" && typeof item.text === "string")
    .map(item => String(item.text)).join("\n") : "";
}

function digest(value: unknown): string { return createHash("sha256").update(JSON.stringify(value)).digest("hex"); }
function eventKey(event: TaskEvent): string { return JSON.stringify([event.turnId, event.type, event.id]); }

/** Maps the native App Server snapshot directly into bridge events and status. */
export function observeAppServerTaskState(state: TaskState, previous: TaskObservationCheckpoint | null,
  now = Date.now(), options: TaskObservationOptions = {}): TaskObservation {
  if (state.kind !== "app-server" || !Array.isArray(state.turns)) throw new AppServerUnavailableError("Codex App Server вернул неизвестное состояние задачи.");
  const snapshot = state as NativeSnapshot;
  const turns = snapshot.turns;
  // Native turn timestamps have one-second precision. Floor the attachment
  // boundary so a turn started later in the same second is not classified as history.
  const since = previous?.since ?? Math.floor(now / 1_000) * 1_000;
  const asyncMessagesSince = previous?.asyncMessagesSince ?? previous?.lastObservedAt ?? now;
  // During an active turn the initial page can also mark interrupted history
  // inProgress. Once the live turn completes those older rows never become live.
  const latest = turns.at(-1);
  const activeTurn = activeAppServerTurn(snapshot);
  const active = activeTurn ? [activeTurn.id] : [];
  const activeAtAttach = previous?.activeAtAttach ?? active;
  const previousActive = new Set(previous?.active ?? []);
  const rebaseline = previous !== null && options.rebaseline === true;
  const seen: Record<string, string> = { ...previous?.seen };
  const events: TaskEvent[] = [];
  const quietTurns = new Set(previous?.quietTurnIds ?? []);
  const recoverFinal = new Set(options.recoverFinalTurnIds ?? []);
  const emit = (event: TaskEvent, recover = false, allowRebaseline = false): void => {
    const key = eventKey(event); const hash = digest(event);
    const changed = seen[key] !== hash;
    if ((changed && previous !== null && (!rebaseline || allowRebaseline)) || recover) events.push(event);
    seen[key] = hash;
  };
  const inputs: TaskObservedInput[] = [];
  const inputTurnIds: string[] = [];
  for (const turn of turns) {
    const staleProgress = turn.status === "inProgress" && turn.id !== active[0];
    if (turn.items.some(item => item.type === "userMessage")) inputTurnIds.push(turn.id);
    const eligible = !staleProgress && (activeAtAttach.includes(turn.id) || turn.startedAt >= since || recoverFinal.has(turn.id));
    // A reconnect snapshot may contain a whole turn that started while the
    // stream was detached. It is new activity, not historical replay.
    const lastObservedAt = previous?.lastObservedAt;
    const priorStatusKey = JSON.stringify([turn.id, "status", `status:${turn.id}`]);
    // Native startedAt is second-granular. An unseen turn in the boundary
    // second may have begun after the previous millisecond checkpoint.
    const newInBoundarySecond = lastObservedAt !== undefined
      && turn.startedAt === Math.floor(lastObservedAt / 1_000) * 1_000
      && !previousActive.has(turn.id) && !previous?.activeAtAttach?.includes(turn.id)
      && previous?.seen[priorStatusKey] === undefined;
    const startedWhileDisconnected = rebaseline && lastObservedAt !== undefined
      && (turn.startedAt > lastObservedAt || newInBoundarySecond);
    const operationIds: string[] = [];
    const agentItems = turn.items.filter(item => item.type === "agentMessage" && item.delivery !== "async");
    const automationHeartbeat = quietTurns.has(turn.id)
      || turn.items.some(item => item.type === "userMessage" && isAutomationHeartbeatInput(textInput(item.content)));
    if (automationHeartbeat) quietTurns.add(turn.id);
    const lastAgentId = string(agentItems.at(-1)?.id);
    for (const item of turn.items) {
      const id = string(item.id); if (!id) continue;
      if (item.type === "userMessage") {
        const operationId = string(item.clientId); if (operationId) operationIds.push(operationId);
        const answers = parseAsyncQuestionReply(item.content);
        const text = answers.length ? answers.map(a => `Ответ на вопрос Codex «${a.question}»: ${a.answer}`).join("\n") : textInput(item.content);
        if (eligible && text && !isAutomationHeartbeatInput(text)) emit({ type: "user", id, turnId: turn.id, text, ...(operationId ? { operationId } : {}) }, false, startedWhileDisconnected);
      } else if (item.type === "agentCommunication" && (eligible || staleProgress && typeof item.completedAtMs === "number")
        && typeof item.text === "string" && options.agentMessagesSince !== undefined) {
        const at = typeof item.completedAtMs === "number" ? item.completedAtMs : turn.startedAt;
        if (at >= options.agentMessagesSince && (!item.delegation || at >= (options.delegationsSince ?? options.agentMessagesSince))) {
          emit({ type: "agentCommunication", id, turnId: turn.id, text: item.text }, previous === null, true);
        }
      } else if (item.type === "agentMessage" && typeof item.text === "string" && eligible) {
        if (item.delivery === "async") {
          const plain = item.questions == null || Array.isArray(item.questions) && item.questions.length === 0;
          const at = item.completedAtMs;
          if (plain && typeof at === "number" && Number.isSafeInteger(at) && at > asyncMessagesSince && at <= now) {
            const text = automationHeartbeat ? visibleAutomationHeartbeatOutput(item.text) : item.text;
            if (text?.trim()) emit({ type: "message", id, turnId: turn.id, text }, false, true);
          }
          continue;
        }
        // Codex streams final_answer text before the turn completes. Its first
        // delta must not be mirrored as a separate VK commentary message.
        if (item.phase === "commentary") {
          if (!automationHeartbeat || turn.status === "inProgress") {
            const text = automationHeartbeat ? visibleAutomationHeartbeatOutput(item.text) : item.text;
            if (text) emit({ type: "progress", id, turnId: turn.id, text }, false,
              startedWhileDisconnected && turn.status === "inProgress");
          }
        } else if (turn.status === "completed" && (item.phase === "final_answer" || item.phase == null) && id === lastAgentId) {
          const text = automationHeartbeat ? visibleAutomationHeartbeatOutput(item.text) : item.text;
          if (text) {
            const event = { type: "final", id, turnId: turn.id, text,
              ...(automationHeartbeat ? { showMenu: false as const } : {}) } as const;
            const missingAcceptedFinal = recoverFinal.has(turn.id) && !(options.finalRecorded?.(id) ?? false);
            emit(event, missingAcceptedFinal || rebaseline && previousActive.has(turn.id), startedWhileDisconnected);
          }
        }
      }
    }
    if (operationIds.length) inputs.push({ turnId: turn.id, status: turn.status, operationIds });
    if (eligible) {
      const status = turn.status === "inProgress" ? "running" : turn.status === "completed" ? "completed"
        : turn.status === "failed" ? "failed" : turn.status === "interrupted" ? "interrupted" : null;
      if (status) emit({ type: "status", id: `status:${turn.id}`, turnId: turn.id, status },
        previous === null && status === "running" || status !== "running" && status !== "completed" && recoverFinal.has(turn.id),
        startedWhileDisconnected);
    }
  }
  const prediction = latest?.status === "completed" && !active.length && !quietTurns.has(latest.id)
    ? readComposerPrediction(snapshot.prediction, latest.id) : undefined;
  const failureInfo = latest?.error?.codexErrorInfo ?? latest?.error?.codex_error_info ?? latest?.error?.errorInfo;
  const failure = failureInfo === "usageLimitExceeded" ? "usageLimit" as const
    : failureInfo === "server_overloaded" || failureInfo === "serverOverloaded" ? "serverOverloaded" as const : "systemError" as const;
  const failed = snapshot.runtimeStatus === "systemError" || latest?.status === "failed";
  const details: TaskDetails = {
    title: snapshot.title,
    ...(failed ? { failure } : {}),
    status: snapshot.runtimeStatus === "active" || active.length ? "running" : failed ? "failed"
      : latest?.status === "interrupted" ? "interrupted" : snapshot.runtimeStatus === "idle" ? "idle" : "unavailable",
    workspace: snapshot.cwd, model: snapshot.model, effort: snapshot.effort,
    nextModel: snapshot.model, nextEffort: snapshot.effort, context: snapshot.context,
  };
  return {
    checkpoint: { since, lastObservedAt: now, asyncMessagesSince, activeAtAttach, active, seen,
      ...(quietTurns.size ? { quietTurnIds: [...quietTurns].slice(-256) } : {}) }, events, details,
    questions: Array.isArray(snapshot.questions) ? snapshot.questions : [], inputs, inputTurnIds,
    latestTurnId: latest?.id ?? "runtime", activeTurnId: active.at(-1) ?? null,
    ...(prediction ? { prediction } : {}),
  };
}

// Persisting a snapshot involves copying recent turns and updating the bridge
// journal. Bound that work per stream, even if the server emits one token at a time.
const DELTA_INTERVAL_MS = 400;

class AppServerTaskStream implements TaskStateStream {
  private unsubscribeNotification: (() => void) | null = null;
  private unsubscribeDisconnect: (() => void) | null = null;
  private snapshot: NativeSnapshot | null = null;
  private deltaTimer: ReturnType<typeof setTimeout> | null = null;
  private pendingDelta = false;
  private readonly queued: AppServerEnvelope[] = [];
  private closed = false;
  private starting = false;
  private closeNotified = false;
  private started = false;
  private resumeConfirmed = false;
  private disconnected = false;

  constructor(private readonly rpc: AppServerRpc, readonly task: TaskRef,
    private readonly onState: (state: TaskState, initial: boolean) => void,
    private readonly onError: (error: Error) => void,
    private readonly questions: (threadId: string) => readonly CodexQuestions[],
    private readonly startGate: <T>(work: () => Promise<T>) => Promise<T>,
    private readonly onResume: (task: TaskRef, result: JsonObject) => void,
    private readonly resumeTask: ((task: TaskRef) => Promise<JsonObject>) | null,
    private readonly onClose: (stream: AppServerTaskStream, release: Promise<void> | null) => void,
    private readonly onDiagnostic: (task: TaskRef, event: AppServerStreamDiagnostic) => void) {}

  private report(event: AppServerStreamDiagnostic): void {
    try { this.onDiagnostic(this.task, event); } catch { /* Never change stream lifecycle for diagnostics. */ }
  }

  async start(): Promise<void> {
    this.starting = true;
    this.report({ phase: "resume", outcome: "attempt" });
    this.unsubscribeNotification = this.rpc.onNotification(notification => this.receive(notification));
    this.unsubscribeDisconnect = this.rpc.onDisconnect?.(error => {
      this.disconnected = true;
      this.cancelDelta();
      this.report({ phase: "disconnect", outcome: "failed", reason: "disconnected" });
      if (!this.closed) this.onError(error);
    }) ?? null;
    try {
      const result = await this.startGate(async () => {
        if (this.closed) throw new AppServerUnavailableError("Подключение к задаче уже закрыто.");
        return this.resumeTask?.(this.task) ?? this.rpc.request("thread/resume", {
          threadId: this.task.threadId, excludeTurns: true,
          // The stream is an operational tail, not a transfer verifier. Twenty
          // recent turns cover reconnect recovery while full paged history
          // remains in the dedicated transfer and reconciliation paths.
          initialTurnsPage: { limit: 20, sortDirection: "desc", itemsView: "full" },
        }, { timeoutMs: 120_000 });
      });
      const thread = isObject(result.thread) ? result.thread : null;
      if (!thread || thread.id !== this.task.threadId) throw new AppServerUnavailableError("Codex открыл другую задачу.");
      if (this.disconnected) throw new AppServerUnavailableError("Соединение потеряно во время подключения к задаче.");
      // A matching response has already acquired the upstream subscription.
      // Cleanup must not depend on local callbacks/projection also succeeding.
      this.resumeConfirmed = true;
      this.report({ phase: "resume", outcome: "confirmed" });
      // The profile command executor uses this exact App Server connection.
      // Publish ownership before the initial state callback so a VK prompt
      // can go straight to turn/start instead of issuing a second resume.
      this.onResume(this.task, result);
      const initial = isObject(result.initialTurnsPage) ? result.initialTurnsPage : {};
      const turns = Array.isArray(initial.data) ? initial.data.map(turn => parseTurn(turn, this.task.threadId)).filter((turn): turn is NativeTurn => !!turn) : [];
      this.snapshot = this.makeSnapshot(thread, result, turns);
      this.started = true;
      if (this.closed) return;
      for (const notification of this.queued.splice(0)) this.apply(notification);
      if (!this.closed) this.onState(this.snapshot, true);
    } catch (error) {
      this.report({ phase: "resume", outcome: "failed", reason: error instanceof AppServerRejectedError && error.reason === "active-writer"
        ? "owner-busy" : releaseFailureReason(error) });
      this.close();
      if (error instanceof AppServerRejectedError && error.reason === "active-writer") throw new TaskOwnedByClientError();
      throw error;
    } finally {
      this.starting = false;
      if (this.closed) this.finishClose();
    }
  }

  async verifyOwner(): Promise<void> {
    const unavailable = (): boolean => !this.started || this.closed || this.disconnected;
    if (unavailable()) {
      this.report({ phase: "verify", outcome: "failed", reason: this.disconnected ? "disconnected" : "not-loaded" });
      throw new AppServerUnavailableError("Подключение к задаче не активно.");
    }
    let result: JsonObject;
    try { result = await this.rpc.request("thread/read", { threadId: this.task.threadId, includeTurns: false }); }
    catch (error) {
      this.report({ phase: "verify", outcome: "failed", reason: releaseFailureReason(error) });
      throw error;
    }
    if (unavailable() || !isObject(result.thread) || result.thread.id !== this.task.threadId
      || !isObject(result.thread.status) || !["idle", "active", "systemError"].includes(String(result.thread.status.type))) {
      this.report({ phase: "verify", outcome: "failed", reason: "not-loaded" });
      throw new AppServerUnavailableError("Codex больше не подтверждает загруженное состояние задачи.");
    }
  }

  private makeSnapshot(thread: JsonObject, result: JsonObject, values: NativeTurn[]): NativeSnapshot {
    const byId = new Map(values.map(turn => [turn.id, turn]));
    // Both native page requests use descending order. Preserve that ordering
    // for equal timestamps rather than inferring chronology from an opaque ID.
    const turns = [...byId.values()].reverse().sort((a, b) => a.startedAt - b.startedAt);
    const status = isObject(thread.status) ? String(thread.status.type ?? "") : "";
    return { kind: "app-server", threadId: this.task.threadId, title: string(thread.name), cwd: string(result.cwd) ?? string(thread.cwd),
      model: string(result.model), effort: string(result.reasoningEffort), runtimeStatus: status, context: null,
      questions: this.questions(this.task.threadId), turns };
  }

  private receive(notification: AppServerEnvelope): void {
    if (this.closed || this.disconnected || notification.params.threadId !== this.task.threadId) return;
    if (!this.snapshot) { this.queued.push(notification); return; }
    this.apply(notification);
    if (notification.method === "item/agentMessage/delta") {
      if (this.deltaTimer) this.pendingDelta = true;
      else this.publishDelta();
      return;
    }
    // This snapshot already contains the pending text. Deliver completions,
    // steering and status changes synchronously and never replay an older frame.
    this.cancelDelta();
    this.onState(this.snapshot, false);
  }

  private publishDelta(): void {
    if (this.closed || this.disconnected || !this.snapshot) return;
    this.pendingDelta = false;
    this.deltaTimer = setTimeout(() => {
      this.deltaTimer = null;
      if (this.pendingDelta) this.publishDelta();
    }, DELTA_INTERVAL_MS);
    this.onState(this.snapshot, false);
  }

  private cancelDelta(): void {
    if (this.deltaTimer) clearTimeout(this.deltaTimer);
    this.deltaTimer = null;
    this.pendingDelta = false;
  }

  private apply(notification: AppServerEnvelope): void {
    const current = this.snapshot; if (!current) return;
    let turns = [...current.turns];
    const upsert = (value: unknown): void => {
      const turn = parseTurn(value, this.task.threadId); if (!turn) return;
      const index = turns.findIndex(item => item.id === turn.id);
      const existing = index >= 0 ? turns[index] : undefined;
      const complete = { ...turn,
        startedAt: turn.startedAt || existing?.startedAt || Date.now(),
        items: turn.items.length ? turn.items : existing?.items ?? [],
      };
      if (index >= 0) turns[index] = complete; else turns.push(complete);
      turns.sort((a, b) => a.startedAt - b.startedAt);
    };
    if (notification.method === "turn/started" || notification.method === "turn/completed") upsert(notification.params.turn);
    else if (notification.method === "item/started" || notification.method === "item/completed") {
      if (notification.method === "item/started" && isObject(notification.params.item)
        && (isNativeFunctionOutput(notification.params.item) ||
          notification.params.item.type === "agentMessage" && notification.params.item.delivery === "async")) return;
      const turnId = string(notification.params.turnId);
      const item = turnId && conversationItem(notification.params.item, this.task.threadId, turnId,
        notification.method === "item/completed" ? Date.now() : undefined);
      if (turnId && item) turns = turns.map(turn => turn.id !== turnId ? turn : { ...turn,
        items: [...turn.items.filter(existing => existing.id !== item.id), item] });
    } else if (notification.method === "item/agentMessage/delta") {
      const turnId = string(notification.params.turnId); const itemId = string(notification.params.itemId);
      if (turnId && itemId && typeof notification.params.delta === "string") turns = turns.map(turn => turn.id !== turnId ? turn : { ...turn,
        items: turn.items.map(item => item.id === itemId ? { ...item, text: `${typeof item.text === "string" ? item.text : ""}${notification.params.delta}` } : item) });
    }
    let title = current.title; let model = current.model; let effort = current.effort;
    let cwd = current.cwd; let runtimeStatus = current.runtimeStatus; let context = current.context;
    const latest = turns.at(-1);
    // A turn notification can arrive before the corresponding thread status.
    if (latest && isObject(notification.params.turn) && notification.params.turn.id === latest.id) {
      if (notification.method === "turn/started" && latest.status === "inProgress") runtimeStatus = "active";
      if (notification.method === "turn/completed" && runtimeStatus === "active"
        && ["completed", "failed", "interrupted"].includes(latest.status)) runtimeStatus = "idle";
    }
    if (notification.method === "thread/name/updated") title = string(notification.params.threadName);
    if (notification.method === "thread/status/changed" && isObject(notification.params.status)) runtimeStatus = String(notification.params.status.type ?? "");
    if (notification.method === "thread/settings/updated" && isObject(notification.params.threadSettings)) {
      const settings = notification.params.threadSettings; model = string(settings.model); effort = string(settings.effort); cwd = string(settings.cwd);
    }
    if (notification.method === "thread/tokenUsage/updated" && isObject(notification.params.tokenUsage)) {
      const usage = notification.params.tokenUsage; const last = isObject(usage.last) ? usage.last : {};
      const window = usage.modelContextWindow; const used = last.totalTokens;
      context = typeof window === "number" && window > 0 && typeof used === "number" && used >= 0
        ? { used: Math.min(used, window), window, percent: Math.min(100, used / window * 100) } : null;
    }
    const { prediction: previousPrediction, ...snapshot } = current;
    const latestTurnId = turns.at(-1)?.id;
    const update = notification.method === "thread/prediction/updated" ? readPredictionUpdate(notification.params, latestTurnId) : undefined;
    const prediction = update ?? (previousPrediction?.sourceTurnId === latestTurnId ? previousPrediction : undefined);
    this.snapshot = { ...snapshot, title, model, effort, cwd, runtimeStatus, context, turns, ...(prediction ? { prediction } : {}) };
  }

  refreshQuestions(): void {
    if (!this.snapshot || this.closed || this.disconnected) return;
    this.cancelDelta();
    this.snapshot = { ...this.snapshot, questions: this.questions(this.task.threadId) };
    this.onState(this.snapshot, false);
  }

  close(): void {
    if (this.closed) return;
    this.cancelDelta();
    this.closed = true; this.unsubscribeNotification?.(); this.unsubscribeDisconnect?.();
    this.unsubscribeNotification = null; this.unsubscribeDisconnect = null; this.queued.length = 0;
    if (!this.starting) this.finishClose();
  }

  private finishClose(): void {
    if (this.closeNotified) return;
    this.closeNotified = true;
    this.report({ phase: "unsubscribe", outcome: this.resumeConfirmed && !this.disconnected ? "attempt" : "skipped",
      ...(!this.resumeConfirmed || this.disconnected ? { reason: this.disconnected ? "disconnected" as const : "resume-unconfirmed" as const } : {}) });
    // Stop only this thread's subscription. A successful unsubscribe is not
    // proof that its writer was unloaded; never close the shared connection
    // as cleanup, since that would disrupt unrelated VK conversations.
    const release = this.resumeConfirmed && !this.disconnected
      ? this.rpc.request("thread/unsubscribe", { threadId: this.task.threadId }, { timeoutMs: 30_000 }).then(result => {
        // `notSubscribed` does not establish which writer owns the loaded
        // thread. Only a completed unsubscribe or an already-unloaded thread
        // can let a later consumer issue another resume.
        if (result.status !== "unsubscribed" && result.status !== "notLoaded") {
          this.report({ phase: "unsubscribe", outcome: "blocked", reason: result.status === "notSubscribed"
            ? "not-subscribed" : "invalid-unsubscribe-response" });
          throw new AppServerUnavailableError("Codex не подтвердил освобождение подписки задачи.");
        }
        this.report({ phase: "unsubscribe", outcome: "confirmed",
          ...(result.status === "notLoaded" ? { reason: "already-unloaded" as const } : {}) });
      }, error => {
        this.report({ phase: "unsubscribe", outcome: "failed", reason: releaseFailureReason(error) });
        throw error;
      })
      : null;
    // The transport may be used without a command executor; never leave an
    // unhandled rejection if its release callback does not observe the result.
    if (release) void release.catch(() => {});
    // Pass the subscription outcome to the command-side lifecycle policy.
    this.onClose(this, release);
  }
}

interface StateConsumer {
  started: boolean;
  seen: boolean;
  readonly onState: (state: TaskState, initial: boolean) => void;
  readonly onError: (error: Error) => void;
}

interface SharedStateStream {
  readonly stream: AppServerTaskStream;
  readonly consumers: Set<StateConsumer>;
  readonly closed: Promise<void>;
  readonly beforeStart: Promise<void> | undefined;
  latest: TaskState | null;
  error: Error | null;
  starting: Promise<void> | null;
}

/** Bound large initial snapshots across all sockets of a profile. */
export class AppServerStartGate {
  private readonly waiters: Array<() => void> = [];
  private active = 0;
  async run<T>(work: () => Promise<T>): Promise<T> {
    if (this.active >= 2) await new Promise<void>(resolve => this.waiters.push(resolve));
    else this.active++;
    try { return await work(); }
    finally {
      const next = this.waiters.shift();
      if (next) next();
      else this.active--;
    }
  }
}

/** One upstream subscription per task on a profile-scoped App Server connection.
 * Closing an inspector/consumer must not unsubscribe another live consumer. */
export class AppServerTaskStateTransport implements TaskStateTransport {
  private readonly streams = new Map<string, SharedStateStream>();
  private readonly retiring = new Map<string, Promise<void>>();
  private closed = false;
  private consumerRevision = 0;
  private consumerRevisionFloor = 0;
  private readonly consumerRevisions = new Map<string, number>();
  subscriptionSnapshot(task: TaskRef): { readonly count: number; readonly revision: number } {
    const key = taskKey(task);
    return { count: this.streams.get(key)?.consumers.size ?? 0,
      revision: this.consumerRevisions.get(key) ?? this.consumerRevisionFloor };
  }
  private consumersChanged(key: string): void {
    // Retain the stamp after retirement so a same-task close/reopen cannot ABA.
    const revision = ++this.consumerRevision;
    if (!this.consumerRevisions.has(key) && this.consumerRevisions.size >= 4096) {
      this.consumerRevisions.clear();
      this.consumerRevisionFloor = revision;
    }
    this.consumerRevisions.set(key, revision);
  }
  constructor(private readonly rpc: AppServerRpc,
    private readonly questions: (threadId: string) => readonly CodexQuestions[] = () => [],
    private readonly onTaskClose: (task: TaskRef, release: Promise<void> | null) => void = () => {},
    private readonly onTaskResume: (task: TaskRef, result: JsonObject) => void = () => {},
    private readonly resumeTask: ((task: TaskRef) => Promise<JsonObject>) | null = null,
    private readonly onDiagnostic: (task: TaskRef, event: AppServerStreamDiagnostic) => void = () => {},
    private readonly startGate = new AppServerStartGate()) {}
  private reportLifecycle(task: TaskRef, event: AppServerStreamDiagnostic): void {
    try { this.onDiagnostic(task, event); } catch { /* Diagnostics cannot alter the release fence. */ }
  }
  subscribe(task: TaskRef, onState: (state: TaskState, initial: boolean) => void, onError: (error: Error) => void): TaskStateStream {
    if (this.closed) throw new AppServerUnavailableError("Транспорт наблюдения закрыт.");
    const key = taskKey(task);
    let joined: SharedStateStream | null = null;
    const consumer: StateConsumer = { started: false, seen: false, onState, onError };
    let closed = false;
    return {
      task,
      start: async () => {
        if (closed || this.closed) throw new AppServerUnavailableError("Подписка наблюдения закрыта.");
        const entry = joined ??= this.streams.get(key) ?? this.createSharedStream(key, task);
        if (!entry.consumers.has(consumer)) this.consumersChanged(key);
        entry.consumers.add(consumer);
        consumer.started = true;
        if (entry.error) throw entry.error;
        // Assign the shared promise before start can emit a synchronous snapshot.
        entry.starting ??= Promise.resolve().then(async () => {
          await entry.beforeStart;
          if (!entry.consumers.size) throw new AppServerUnavailableError("Подписка наблюдения закрыта.");
          await entry.stream.start();
        });
        await entry.starting;
        if (!closed && !this.closed && entry.consumers.has(consumer) && !consumer.seen && entry.latest) this.deliver(consumer, entry.latest);
      },
      diagnostic: () => consumer.started && !closed && !joined?.error ? { kind: "app-server" as const } : { kind: "unknown" as const },
      verifyOwner: async () => {
        const entry = joined;
        if (closed || !entry || !consumer.started || entry.error) throw entry?.error ?? new AppServerUnavailableError("Подписка наблюдения не активна.");
        await entry.stream.verifyOwner();
        if (closed) throw new AppServerUnavailableError("Подписка наблюдения закрыта.");
      },
      close: () => {
        if (closed) return;
        closed = true;
        const entry = joined;
        if (!entry) return;
        this.consumersChanged(key);
        entry.consumers.delete(consumer);
        if (!entry.consumers.size) this.retire(key, entry);
      },
    };
  }
  private deliver(consumer: StateConsumer, state: TaskState): void {
    if (!consumer.started) return;
    const initial = !consumer.seen;
    consumer.seen = true;
    // A consumer may project/mutate its input. Never let it corrupt another
    // observer or the upstream snapshot used to apply subsequent deltas.
    try { consumer.onState(structuredClone(state), initial); }
    catch (error) { this.report(consumer, error instanceof Error ? error : new Error("State consumer failed")); }
  }
  private report(consumer: StateConsumer, error: Error): void {
    if (consumer.started) try { consumer.onError(error); } catch { /* Isolate subscribers. */ }
  }
  private createSharedStream(key: string, task: TaskRef): SharedStateStream {
    const beforeStart = this.retiring.get(key)?.catch(async () => {
      // A timed-out unsubscribe is not proof of unload. After a backend
      // restart, however, a read can positively confirm there is no loaded
      // thread left to disrupt. Unknown/active states remain fail-closed.
      this.reportLifecycle(task, { phase: "reattach-fence", outcome: "attempt" });
      let read: JsonObject;
      try { read = await this.rpc.request("thread/read", { threadId: task.threadId, includeTurns: false }); }
      catch (error) {
        this.reportLifecycle(task, { phase: "reattach-fence", outcome: "failed", reason: "read-failed" });
        throw error;
      }
      if (!isObject(read.thread) || read.thread.id !== task.threadId || !isObject(read.thread.status)
        || read.thread.status.type !== "notLoaded") {
        this.reportLifecycle(task, { phase: "reattach-fence", outcome: "blocked", reason: "still-loaded" });
        throw new AppServerUnavailableError("Предыдущая подписка не подтверждена как выгруженная; повторное подключение остановлено.");
      }
      this.reportLifecycle(task, { phase: "reattach-fence", outcome: "confirmed" });
    });
    if (beforeStart) void beforeStart.catch(() => {});
    let resolveClosed!: () => void; let rejectClosed!: (error: unknown) => void;
    const closed = new Promise<void>((resolve, reject) => { resolveClosed = resolve; rejectClosed = reject; });
    void closed.catch(() => {});
    const stream = new AppServerTaskStream(this.rpc, task, state => {
      if (entry.error) return;
      entry.latest = state;
      for (const consumer of [...entry.consumers]) if (entry.consumers.has(consumer)) this.deliver(consumer, state);
    }, error => {
      entry.error = error;
      for (const consumer of [...entry.consumers]) if (entry.consumers.has(consumer)) this.report(consumer, error);
    }, this.questions, work => this.startGate.run(work), this.onTaskResume, this.resumeTask,
    (upstream, release) => {
      this.trackRetiring(key, entry);
      try { this.onTaskClose(upstream.task, release); }
      finally { void Promise.all([beforeStart, release]).then(() => resolveClosed(), rejectClosed); }
    }, (diagnosticTask, event) => this.reportLifecycle(diagnosticTask, event));
    const entry: SharedStateStream = { stream, consumers: new Set(), closed, beforeStart, latest: null, error: null, starting: null };
    this.streams.set(key, entry);
    return entry;
  }
  private retire(key: string, entry: SharedStateStream): void {
    this.trackRetiring(key, entry);
    entry.stream.close();
  }
  private trackRetiring(key: string, entry: SharedStateStream): void {
    if (this.streams.get(key) !== entry) return;
    this.streams.delete(key);
    this.retiring.set(key, entry.closed);
    void entry.closed.then(() => {
      if (this.retiring.get(key) === entry.closed) this.retiring.delete(key);
    }, () => { /* Do not race a new resume against an unconfirmed unsubscribe. */ });
  }
  refresh(threadId: string): void {
    for (const { stream } of this.streams.values()) if (stream.task.threadId === threadId) stream.refreshQuestions();
  }
  /** A connection owner can wait for both newly closed streams and subscriptions
   * already retired by the runtime before tearing down the shared socket. */
  async closeAndDrain(timeoutMs: number): Promise<void> {
    this.close();
    if (!this.retiring.size) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        Promise.allSettled(this.retiring.values()),
        new Promise<void>(resolve => { timer = setTimeout(resolve, timeoutMs); }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }
  close(): void {
    this.closed = true;
    for (const [key, entry] of this.streams) {
      if (entry.consumers.size) this.consumersChanged(key);
      entry.consumers.clear(); this.retire(key, entry);
    }
  }
}
