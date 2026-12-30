import type { LocalInputFile } from "../domain/models.js";

export interface TaskRef {
  readonly hostId: string;
  readonly threadId: string;
  readonly sourceId?: string;
  readonly rolloutPath?: string;
}

export interface QueuedInputHistoryCursor {
  /** Increment when pagination order or checkpoint meaning changes. Legacy checkpoints are rescanned. */
  readonly scanVersion: 3;
  readonly headDigest: string;
  readonly cursor: string;
  readonly seenCursors: readonly string[];
  readonly pages: number;
}

export type QueuedInputHistoryScan = Readonly<
  { done: true; turnId: string | null } | { done: false; cursor: QueuedInputHistoryCursor }>;

export interface DesktopTask extends TaskRef {
  readonly sourceLabel?: string;
  /** null means no project; undefined means project membership could not be read. */
  readonly projectId?: string | null;
  readonly title: string;
  readonly workspace: string;
  readonly updatedAt: number;
}

/** Display only, refreshed by the existing catalog poll. Never authorizes a write. */
export const TASK_CATALOG_REFRESH_MS = 30_000;
export interface TaskLocation {
  readonly source: string;
  /** null is a known projectless task; undefined is an unverified association. */
  readonly project: string | null | undefined;
}

export interface DesktopProject {
  readonly id: string;
  /** Previous IDs imported by Codex; accepted only through its persisted mapping. */
  readonly legacyIds?: readonly string[];
  readonly title: string;
  readonly workspace: string;
  readonly workspaceRoots?: readonly string[];
}

export interface DesktopSource {
  /** Empty string identifies the primary CODEX_HOME without changing legacy task keys. */
  readonly id: string;
  readonly label: string;
}

export interface CreateTaskRequest {
  readonly operationId: string;
  readonly projectId: string | null;
  /** Selected CODEX_HOME. Omitted for the primary catalog. */
  readonly sourceId?: string;
  /** Required when projectId is null. */
  readonly workspace?: string;
  /** Create the bridge-selected isolated workspace instead of requiring it to exist. */
  readonly automaticWorkspace?: boolean;
  readonly title: string;
  readonly prompt: string;
  readonly model?: string;
  readonly effort?: string;
  readonly environment: "local" | "worktree";
}

export interface TransferTaskRequest {
  readonly operationId: string;
  readonly startedAt: number;
  readonly task: TaskRef & { readonly title: string };
  /** Empty string identifies the primary CODEX_HOME. */
  readonly targetSourceId: string;
  /** Visible project id in the target source, or null for no project. */
  readonly projectId: string | null;
  readonly existingTarget?: DesktopTask;
  /** Persist the fork identity before attempting any follow-up metadata write. */
  readonly onForkCreated?: (target: DesktopTask) => void;
  /** Durable boundary, captured before any fork is submitted. */
  readonly checkpoint?: TransferCheckpoint;
  /** Once submitted, retries may reconcile but must never create another fork. */
  readonly forkSubmitted?: boolean;
  readonly onForkSubmitted?: () => void;
  /** A definitive native rejection and an empty target reconciliation allow a safe retry. */
  readonly onForkRejected?: () => void;
}

export interface TransferCheckpoint {
  readonly lastTurnId: string;
  readonly rolloutPath: string;
  readonly size: number;
  readonly mtimeMs: number;
  /** Hash of all persisted completed turns. Older in-flight transfers lack it. */
  readonly semanticDigest?: string;
  /** Digest schema. Version 3 also ignores blank separators dropped before media by a cross-profile fork. */
  readonly semanticDigestVersion?: 1 | 2 | 3;
  /** Settings persisted at the copied turn boundary. Older checkpoints may not have them. */
  readonly workspace?: string;
  readonly model?: string;
  readonly effort?: string;
}

/** Authorize once, then recheck the local destination synchronously at the
 * write boundary if the adapter needs to await native state in between. */
export type TaskSendGate = () => Promise<void | (() => void)>;

export interface SubmitTaskRequest {
  readonly operationId: string;
  readonly task: TaskRef;
  readonly text: string;
  /** Controlled restart only. Start after this exact interruption, never steer. */
  readonly restartTurnId?: string;
  /** A complete relay dispatch contract, not an ordinary task prompt. */
  readonly repeaterTransport?: true;
  readonly author?: { readonly id: number; readonly name: string };
  readonly inputFiles?: readonly LocalInputFile[];
  readonly outboxDir?: string;
  readonly queueWithoutLiveConnection?: true;
  readonly beforeSend?: TaskSendGate;
}

export type SubmitTaskReceipt =
  | { readonly mode: "start" | "steer"; readonly turnId: string | null }
  | { readonly mode: "queue"; readonly submissionId: string };

/** Read-only durable worker result; a missing row or an unknown write never
 * authorizes another submission. */
export type QueuedSubmissionOutcome =
  | { readonly state: "accepted"; readonly submissionId: string }
  | { readonly state: "rejected" | "unknown" };

export interface EditLastUserTurnRequest extends SubmitTaskRequest {
  readonly expectedTurnId: string;
  readonly expectedOperationId: string;
  /** Only the paired owner can issue a durable replacement receipt. */
  readonly nativeEdit?: { readonly bindingId: string; reserve(proof: LastTurnEditProof): void };
}

export interface LastTurnEditProof {
  readonly threadId: string;
  readonly sourceId: string;
  readonly bindingId: string;
  readonly expectedTurnId: string;
  readonly expectedOperationId: string;
  readonly generation: string;
  readonly rollout: string;
  readonly operationId: string;
  readonly inputDigest: string;
}

export interface EditLastUserTurnResult {
  /** The replacement turn is normally visible in the owner snapshot before the IPC reply. */
  readonly turnId: string | null;
  readonly operationId: string | null;
  /** Readback only. A terminal refusal with the original standalone turn still at the head. */
  readonly unchanged?: { readonly turnId: string; readonly inputDigest: string };
  /** Readback only. The replacement is verified but a later turn is now at the head. */
  readonly superseded?: true;
}

export interface DesktopModel {
  readonly id: string;
  readonly title: string;
  readonly efforts: readonly string[];
  readonly defaultEffort: string;
}

export interface TaskDetails {
  /** Present only on explicit recovery inspection of the latest native turn. */
  readonly interruptedTurnId?: string;
  readonly title?: string | null;
  readonly failure?: "usageLimit" | "serverOverloaded" | "systemError";
  readonly status: "running" | "idle" | "failed" | "interrupted" | "approval" | "unavailable";
  readonly workspace: string | null;
  readonly model: string | null;
  readonly effort: string | null;
  readonly nextModel: string | null;
  readonly nextEffort: string | null;
  readonly context: { readonly used: number; readonly window: number; readonly percent: number } | null;
}

export type TaskGoalStatus = "active" | "paused" | "blocked" | "usageLimited" | "budgetLimited" | "complete";

/** Opaque revision and owner generation. Never persist the objective with a pending activation. */
export interface GoalResumeProof {
  readonly threadId: string;
  readonly bindingId: string;
  readonly sourceId: string;
  readonly generation: string;
  readonly goalId: string;
  readonly revision: string;
}

export interface GoalResumeGuard {
  readonly proof: GoalResumeProof;
  readonly assertCurrent: () => void;
}

export type GoalResumeResult = { readonly state: "started"; readonly turnId: string }
  | { readonly state: "declined" | "pending" | "unknown" };

export interface TaskGoal {
  readonly resumeProof?: GoalResumeProof;
  readonly threadId: string;
  readonly objective: string;
  readonly status: TaskGoalStatus;
  readonly tokenBudget: number | null;
  readonly tokensUsed: number;
  readonly timeUsedSeconds: number;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface TaskGoalUpdate {
  readonly objective?: string;
  readonly status?: TaskGoalStatus;
  readonly tokenBudget?: number | null;
}

export interface DesktopGoals {
  get(task: TaskRef): Promise<TaskGoal | null>;
  set(task: TaskRef, update: TaskGoalUpdate): Promise<TaskGoal>;
  clear(task: TaskRef): Promise<boolean>;
  /** Only the already loaded native owner; null is a proven discovery miss. */
  resumeOnNativeOwner?(task: TaskRef, expected: TaskGoal): Promise<TaskGoal | null>;
}

export interface AccountRateLimitWindow {
  readonly usedPercent: number;
  readonly windowMinutes: number;
  readonly resetsAt: number;
}

export interface AccountRateLimit {
  readonly id: string;
  readonly name: string | null;
  readonly primary: AccountRateLimitWindow | null;
  readonly secondary: AccountRateLimitWindow | null;
}

export interface AccountUsage {
  /** Human-readable account identity only; never an access token or account ID. */
  readonly accountLabel: string | null;
  /** Basename of the configured CODEX_HOME that supplied these limits. */
  readonly sourceLabel: string | null;
  readonly planType: string | null;
  readonly limits: readonly AccountRateLimit[];
  readonly credits: { readonly hasCredits: boolean; readonly unlimited: boolean; readonly balance: string | null } | null;
  readonly resetCredits: number | null;
  /** Stable configured source ID used for account-scoped actions. */
  readonly sourceId?: string;
}

export type UsageResetOutcome = "reset" | "nothingToReset" | "noCredit" | "alreadyRedeemed";

/** Subscription release and physical native unload are different facts. */
export type ExecutionDrainResult = "waiting-unload" | "released" | "blocked" | "unavailable";

/** Local proof diagnostics only. No raw RPC payloads or error messages. */
export interface ExecutionDrainDiagnostic {
  readonly reason: string;
  readonly firstSeenAt: number;
  readonly at: number;
  readonly nextRetryAt?: number;
  readonly subjectThreadId?: string;
  /** Process-relative durations, normalized to wall time by the runtime. */
  readonly elapsedMs?: number;
  readonly retryAfterMs?: number;
}

export interface AccountUsageProvider {
  read(task?: TaskRef): Promise<readonly AccountUsage[]>;
  consumeReset?(task: TaskRef, idempotencyKey: string): Promise<UsageResetOutcome>;
}

export interface DesktopMetadata {
  /** Fail before creating/forking a thread when its project cannot be assigned safely. */
  assertProjectAssignmentAvailable?(): void;
  /** Returns the raw native project ID; callers with multi-catalog views must rebind it to a source-qualified catalog ID. */
  createProject?(sourceId: string, name: string, roots: readonly string[], idempotencyKey: string): Promise<DesktopProject>;
  queue?(request: SubmitTaskRequest, input: readonly Record<string, unknown>[], assertBeforeWrite?: () => void): Promise<string>;
  findAcceptedInput?(task: TaskRef, operationId: string): Promise<string | null>;
  /** Bounded read-only native history scan; only done with a turn ID is terminal proof. */
  scanTerminalQueuedInput?(task: TaskRef, clientId: string,
    cursor: QueuedInputHistoryCursor | null): Promise<QueuedInputHistoryScan>;
  /** Health-only evidence from the native queue; null means unavailable. */
  readNativeQueueEmpty?(task: TaskRef, operationId: string): Promise<boolean | null>;
  /** Durable stock queue acceptance, distinct from a started turn ID. */
  findQueuedSubmission?(task: TaskRef, operationId: string): Promise<string | null>;
  findQueuedSubmissionOutcome?(task: TaskRef, operationId: string): Promise<QueuedSubmissionOutcome | null>;
  rename(task: TaskRef, title: string): Promise<void>;
  archive(task: TaskRef): Promise<void>;
  markdown(task: TaskRef): Promise<string>;
  assignProject(task: TaskRef, projectId: string | null): Promise<void>;
  /** Native persisted state, not a project inferred by the display catalog. */
  read?(task: TaskRef): Promise<{ readonly title: string | null; readonly projectId: string | null }>;
  isArchived?(task: TaskRef, checkpoint?: TransferCheckpoint): Promise<boolean>;
  /** Exact relocated rollout for an already archived local task. */
  archivedRolloutPath?(task: TaskRef): Promise<string | null>;
  /** Read-only check before retrying a previously rejected source archive. */
  archiveRetryReady?(task: TaskRef): Promise<boolean>;
  /** Read-only native owner probe for transfer readiness. */
  ownerAdapterStatus?(task: TaskRef): Promise<"ready" | "missing" | "unknown">;
}

export interface TaskRenameResult {
  /** The catalog is already confirmed; the open desktop window is checked separately. */
  readonly liveTitleUpdated: boolean;
}

export type TaskEvent =
  // Only visible agent commentary; commands, tool output and file changes are excluded.
  | { readonly type: "progress"; readonly id: string; readonly turnId: string; readonly text: string }
  | { readonly type: "message"; readonly id: string; readonly turnId: string; readonly text: string }
  | { readonly type: "agentCommunication"; readonly id: string; readonly turnId: string; readonly text: string }
  | { readonly type: "final"; readonly id: string; readonly turnId: string; readonly text: string; readonly showMenu?: false }
  | { readonly type: "user"; readonly id: string; readonly turnId: string; readonly text: string; readonly operationId?: string }
  | { readonly type: "status"; readonly id: string; readonly turnId: string; readonly status: "running" | "completed" | "failed" | "interrupted" | "approval" };

export interface DesktopCapabilities {
  readonly createTask: boolean;
  readonly startTurn: boolean;
  readonly steerTurn: boolean;
  readonly interruptTurn: boolean;
  readonly selectModel: boolean;
  readonly renameTask?: boolean;
  readonly archiveTask?: boolean;
  readonly exportMarkdown?: boolean;
  readonly moveTask?: boolean;
  readonly transferTask?: boolean;
  readonly accountUsage?: boolean;
  readonly usageReset?: boolean;
  readonly goals?: boolean;
  readonly editLastUserTurn?: boolean;
}

/** A route may narrow, but never grant, a client action. */
export type TaskControlRestrictions = Partial<Record<keyof DesktopCapabilities | "openDesktop", false>>;

export function taskCapabilities(desktop: CodexTasks, task: TaskRef) {
  return { ...desktop.capabilities, openDesktop: !!(desktop.revealTask || desktop.ensureOpen),
    ...desktop.controlRestrictions?.(task) };
}

export interface DesktopTaskCreator {
  createTask(request: CreateTaskRequest): Promise<DesktopTask>;
  interrupt(task: TaskRef): Promise<boolean>;
  details(task: TaskRef): TaskDetails | null;
  isActive(task: TaskRef): boolean;
  onUpdate(listener: (update: TaskCreationUpdate) => void): () => void;
}

export interface DesktopTaskTransfer {
  fork(request: TransferTaskRequest): Promise<DesktopTask>;
  checkpoint?(task: TaskRef): Promise<TransferCheckpoint>;
  verifySource?(task: TaskRef, checkpoint: TransferCheckpoint): Promise<void>;
  verifyTarget?(request: TransferTaskRequest, target: DesktopTask): Promise<void>;
  /** Reconcile a confirmed archived source against the exact copied history prefix. */
  verifyArchivedPair?(source: TaskRef, target: DesktopTask, checkpoint: TransferCheckpoint): Promise<void>;
}

/** Events from the atomic first turn that materializes a new Codex task. */
export interface TaskCreationUpdate {
  readonly task: TaskRef;
  readonly event: TaskEvent;
  readonly details: TaskDetails;
}

export interface DesktopTaskLauncher {
  open(task: TaskRef): Promise<void>;
  /** Narrow automatic recovery capability; a general launcher is not eligible. */
  canOpenNativeObservation?(task: TaskRef): boolean;
}

/** Opening UI does not prove readiness. discovery-unavailable proves no launch; unknown may have side effects. */
export type NativeObservationOpenResult = "opened" | "owner-present" | "discovery-unavailable" | "activation-unconfirmed" | "unknown" | "unsupported";

export interface DesktopCompatibility {
  readonly state: "checking" | "ok" | "unverified" | "failed";
  readonly message: string;
}

/** Turn identity shape; only a same-owner native activation can qualify it as goal evidence. */
export interface GoalContinuationReceipt {
  readonly mode: "started" | "alreadyRunning";
  readonly turnId: string;
}

/** One owner's confirmed native goal activation and its resulting goal state.
 * A normal empty-input turn is never valid evidence for this contract. */
export type NativeGoalActivation = {
  readonly receipt: GoalContinuationReceipt;
  readonly goal: TaskGoal;
} | {
  /** A registered turn can already have finished when its acknowledgment arrives. */
  readonly receipt: { readonly mode: "started"; readonly turnId: string };
  readonly goal: null;
  readonly proof: GoalResumeProof;
};

/** Transport-neutral Codex task port consumed by the VK bridge core. */
export interface CodexTasks {
  pendingQuestions?(task: TaskRef): Promise<readonly import("./codex-questions.js").CodexQuestions[]>;
  answerQuestions?(task: TaskRef, question: import("./codex-questions.js").CodexQuestions, answers: Readonly<Record<string, string>>, operationId: string, beforeSend: TaskSendGate): Promise<void>;
  queue?(request: SubmitTaskRequest): Promise<string>;
  /** Explicit queue writes can use a local durable queue without attaching to a turn owner. */
  canQueueWithoutLiveConnection?(task: TaskRef): boolean;
  readonly capabilities: DesktopCapabilities;
  controlRestrictions?(task: TaskRef): TaskControlRestrictions | undefined;
  listTasks(): Promise<readonly DesktopTask[]>;
  taskLocation?(task: TaskRef): TaskLocation | undefined;
  listSources?(): readonly DesktopSource[];
  listProjects(sourceId?: string): Promise<readonly DesktopProject[]>;
  /** Explicit persisted assignment, not a catalog's workspace-based display
   * inference. Unknown metadata must reject, never become null. */
  transferProjectId?(task: TaskRef): Promise<string | null>;
  createProject?(sourceId: string, name: string, roots: readonly string[], idempotencyKey: string): Promise<DesktopProject>;
  catalogWarnings?(): readonly string[];
  createTask(request: CreateTaskRequest): Promise<DesktopTask>;
  submit(request: SubmitTaskRequest): Promise<void>;
  submitWithReceipt?(request: SubmitTaskRequest): Promise<SubmitTaskReceipt>;
  /** Submit only through an owner that is already connected; never launch UI. */
  submitConnectedWithReceipt?(request: SubmitTaskRequest): Promise<SubmitTaskReceipt>;
  findAcceptedInput?(task: TaskRef, operationId: string): Promise<string | null>;
  scanTerminalQueuedInput?(task: TaskRef, clientId: string,
    cursor: QueuedInputHistoryCursor | null): Promise<QueuedInputHistoryScan>;
  readNativeQueueEmpty?(task: TaskRef, operationId: string): Promise<boolean | null>;
  findQueuedSubmission?(task: TaskRef, operationId: string): Promise<string | null>;
  findQueuedSubmissionOutcome?(task: TaskRef, operationId: string): Promise<QueuedSubmissionOutcome | null>;
  editLastUserTurn?(request: EditLastUserTurnRequest): Promise<EditLastUserTurnResult>;
  /** Read-only reconciliation. Never start a turn to fill a missing result. */
  lastTurnEditResult?(task: TaskRef, proof: LastTurnEditProof): Promise<EditLastUserTurnResult | null>;
  /** Revalidate the original VK route synchronously at each interrupt write. */
  interrupt(task: TaskRef, assertBeforeWrite?: () => void): Promise<void>;
  moveTask(task: TaskRef, projectId: string | null): Promise<void>;
  transferTask?(request: TransferTaskRequest): Promise<DesktopTask>;
  transferCheckpoint?(task: TaskRef): Promise<TransferCheckpoint>;
  verifyTransferSource?(task: TaskRef, checkpoint: TransferCheckpoint): Promise<void>;
  verifyTransferTarget?(request: TransferTaskRequest, target: DesktopTask): Promise<void>;
  verifyArchivedPair?(source: TaskRef, target: DesktopTask, checkpoint: TransferCheckpoint): Promise<void>;
  isTaskArchived?(task: TaskRef, checkpoint?: TransferCheckpoint): Promise<boolean>;
  /** Read-only check used to resume a previously rejected archive. */
  archiveRetryReady?(task: TaskRef): Promise<boolean>;
  ownerAdapterStatus?(task: TaskRef): Promise<"ready" | "missing" | "unknown">;
  /** Exact original execution owner only; callback is synchronous and fenced. */
  drainIdleExecution?(task: TaskRef, beforeRelease: () => void, assertScope?: () => void): Promise<ExecutionDrainResult>;
  /** Opaque original-owner receipt for a confirmed acquisition whose stream retired. Never starts a backend. */
  pendingLegacyAcquisition?(task: TaskRef): symbol | null;
  /** Local diagnostic only; no owner launch, metadata RPC, or physical writer claim. */
  legacyAcquisitionState?(task: TaskRef): "pending" | "unknown" | "abandoned" | null;
  executionDrainSupported?(task: TaskRef): boolean;
  /** Restore an admission fence only, never infer current ownership/unload. */
  restoreExecutionDrain?(task: TaskRef): void;
  /** Durable caller policy: future commands require an already connected native owner.
   * This revokes legacy admission without claiming that the previous writer exited. */
  requireNativeExecution?(task: TaskRef): void;
  executionDrainDiagnostic?(task: TaskRef): ExecutionDrainDiagnostic | null;
  inspectTask(task: TaskRef, purpose?: "restart"): Promise<TaskDetails>;
  listModels(task?: TaskRef): Promise<readonly DesktopModel[]>;
  selectModel(task: TaskRef, model: string, effort: string, assertCurrent?: () => void): Promise<void>;
  renameTask(task: TaskRef, title: string): Promise<TaskRenameResult>;
  archiveTask(task: TaskRef): Promise<void>;
  /** Archive a transfer source that was already verified idle before the fork. */
  archiveTransferredSource?(task: TaskRef): Promise<void>;
  exportMarkdown(task: TaskRef): Promise<string>;
  accountUsage?(task?: TaskRef): Promise<readonly AccountUsage[]>;
  consumeUsageReset?(task: TaskRef, idempotencyKey: string): Promise<UsageResetOutcome>;
  getGoal?(task: TaskRef): Promise<TaskGoal | null>;
  /** Explicit menu read only. Background health checks must never enable a journal. */
  goalForPanel?(task: TaskRef, bindingId: string): Promise<TaskGoal | null>;
  goalResumeResult?(task: TaskRef, operationId: string, proof: GoalResumeProof): Promise<GoalResumeResult>;
  /** Isolated read used by health checks; it must not share a task writer. */
  healthGoal?(task: TaskRef): Promise<TaskGoal | null>;
  setGoal?(task: TaskRef, update: TaskGoalUpdate): Promise<TaskGoal>;
  clearGoal?(task: TaskRef): Promise<boolean>;
  /** Prepare only the selected in-process native goal runtime; never launch a UI. */
  prepareGoalRuntime?(task: TaskRef): Promise<void>;
  /** Resume an existing goal on its UI owner without acquiring a competing writer.
   * A confirmed active status is not a receipt for a newly started goal turn. */
  resumeGoalOnNativeOwner?(task: TaskRef, expected: TaskGoal): Promise<TaskGoal | null>;
  activateGoalWithReceipt?(task: TaskRef, operationId: string, guard?: GoalResumeGuard): Promise<NativeGoalActivation>;
  /** Legacy ordinary empty-input turn; does not activate a native goal. */
  continueGoal?(task: TaskRef, operationId: string): Promise<GoalContinuationReceipt>;
  /** Bring the configured Codex client to the foreground after an explicit user action. */
  revealTask?(task: TaskRef): Promise<void | "confirmed">;
  /** Foreground prompt only. A paired UI may load its own closed task before
   * subscription. Never dispatch input or acquire another writer here. */
  preparePairedInput?(task: TaskRef, assertCurrent: () => void): Promise<void>;
  /** Repair native owner discovery through the configured primary Desktop UI.
   * Must probe the native broker first, launch only on exact no-client-found,
   * and call assertCurrent after asynchronous boundaries and before launch.
   * reserveOpen must succeed synchronously immediately before any UI effect.
   * Never resume, submit, queue, change goals/settings, or acquire a writer. */
  openNativeObservation?(task: TaskRef, assertCurrent: () => void, reserveOpen?: () => boolean): Promise<NativeObservationOpenResult>;
  /** One-time handoff used after a task or transfer is first linked to VK. */
  ensureOpen?(task: TaskRef): Promise<void>;
  isCreationActive?(task: TaskRef): boolean;
  onCreationUpdate?(listener: (update: TaskCreationUpdate) => void): () => void;
  checkCompatibility?(): Promise<DesktopCompatibility>;
  compatibility?(): DesktopCompatibility;
}

/** @deprecated Concrete adapters may retain this name while migrating to CodexTasks. */
export type DesktopTasks = CodexTasks;

export function taskKey(task: TaskRef): string {
  return JSON.stringify(task.sourceId ? [task.hostId, task.threadId, task.sourceId] : [task.hostId, task.threadId]);
}

export function sameTask(left: TaskRef, right: TaskRef): boolean { return taskKey(left) === taskKey(right); }

export class DesktopUnavailableError extends Error {
  constructor(message = "Подключение к десктопу Codex недоступно.") {
    super(message);
    this.name = "DesktopUnavailableError";
  }
}

/** A read-only transfer page exceeded the bounded App Server response buffer. */
export class TransferPageTooLargeError extends DesktopUnavailableError {
  constructor() {
    super("Страница истории Codex слишком велика для чтения одним запросом.");
    this.name = "TransferPageTooLargeError";
  }
}

/** A transient subscription loss; retrying is safe only before any task input is sent. */
export class TaskConnectionLostError extends DesktopUnavailableError {
  constructor(message = "Соединение с Codex прервалось до отправки сообщения.") {
    super(message);
    this.name = "TaskConnectionLostError";
  }
}

/** Read rejection, or an explicit protocol-version rejection before dispatch. */
export class DesktopRequestRejectedError extends DesktopUnavailableError {
  constructor(readonly reason: "no-client-found" | "request-rejected" | "request-version-mismatch" = "request-rejected") {
    super("Десктоп отклонил запрос.");
    this.name = "DesktopRequestRejectedError";
  }
}

/** Discovery confirmed that no desktop client currently owns this task. */
export class TaskNotOpenError extends DesktopUnavailableError {
  constructor(message = "У задачи нет активного подключения в Codex. Автоматически восстановить его не удалось. Владельцу VKodex нужно проверить клиент выбранного каталога и открыть задачу через /open, затем повторить сообщение.") {
    super(message);
    this.name = "TaskNotOpenError";
  }
}

/** A profile App Server cannot load a task while an application owns its writer. */
export class TaskOwnedByClientError extends DesktopUnavailableError {
  constructor() {
    super("Задача уже открыта в клиенте Codex и должна обслуживаться его активным подключением.");
    this.name = "TaskOwnedByClientError";
  }
}

/** A rejection known to have happened before the requested action was applied. */
export class ActionRejectedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ActionRejectedError";
  }
}

/** Local legacy admission refused before dispatch; only an already-connected
 * native owner may accept the input. This is not proof of writer release. */
export class LegacyExecutionFencedError extends ActionRejectedError {
  constructor() {
    super("Освобождение прежнего исполнителя ещё не подтверждено; новый запуск не отправлен.");
    this.name = "LegacyExecutionFencedError";
  }
}

export interface PromptRejectionContext {
  readonly operationId: string;
  readonly method: "turn/start" | "turn/steer" | "thread/queue/add";
  /** App Server connection generation; never the bridge stream generation. */
  readonly backendGeneration: number | null;
}

/** A definite reply to this exact prompt mutation; no automatic model fallback. */
export class ModelUnavailableForAccountError extends ActionRejectedError {
  readonly diagnostic: PromptRejectionContext;
  constructor(context: PromptRejectionContext) {
    super("Codex отклонил выбранную модель для этого подключения ChatGPT. Запрос не принят; VKodex не менял модель автоматически.");
    this.name = "ModelUnavailableForAccountError";
    if (typeof context.operationId !== "string" || !context.operationId || context.operationId.length > 128 ||
        /[\x00-\x1f\x7f]/u.test(context.operationId) ||
        !["turn/start", "turn/steer", "thread/queue/add"].includes(context.method) ||
        context.backendGeneration !== null && (!Number.isSafeInteger(context.backendGeneration) || context.backendGeneration < 1))
      throw new TypeError("Invalid prompt rejection context");
    this.diagnostic = Object.freeze({ operationId: context.operationId, method: context.method,
      backendGeneration: context.backendGeneration });
  }
}

/** The selected owner has native goal state writes but no atomic goal-turn receipt. */
export class NativeGoalReceiptUnavailableError extends ActionRejectedError {
  constructor() {
    super("Подтверждение нативного хода цели недоступно в этом подключении.");
    this.name = "NativeGoalReceiptUnavailableError";
  }
}

/** A transfer snapshot conflict cannot be resolved by retrying the same write. */
export class TransferConflictError extends ActionRejectedError {}

/** The owning native client must release/archive its writer; repeating an
 * external archive request cannot resolve this condition. */
export class ArchiveOwnerRequiredError extends TransferConflictError {
  constructor() {
    super("Задача открыта другим процессом Codex, который удерживает её историю для записи. Архивируй её в приложении соответствующего каталога. VKodex автоматически проверит результат; принудительно закрывать Codex или снимать блокировку не нужно.");
    this.name = "ArchiveOwnerRequiredError";
  }
}

export class UncertainActionError extends Error {
  constructor(message = "Результат операции неизвестен. Автоматический повтор отключён, чтобы не создать дубликат.") {
    super(message);
    this.name = "UncertainActionError";
  }
}

export class ProjectAssignmentUnconfirmedError extends UncertainActionError {
  constructor() {
    super();
    this.name = "ProjectAssignmentUnconfirmedError";
    this.message = "API Codex принял запись проекта, но его назначение в приложении не подтверждено. Выбери нужный проект через меню задачи в Codex. Новую задачу создавать не нужно.";
  }
}
