import { ActionRejectedError, DesktopRequestRejectedError, DesktopUnavailableError, TaskConnectionLostError, TaskNotOpenError, UncertainActionError, ProjectAssignmentUnconfirmedError, sameTask, type AccountUsageProvider, type CreateTaskRequest, type DesktopCompatibility, type DesktopGoals, type DesktopMetadata, type DesktopTaskCreator, type DesktopTaskLauncher, type DesktopTasks, type DesktopTaskTransfer, type EditLastUserTurnRequest, type EditLastUserTurnResult, type GoalContinuationReceipt, type SubmitTaskReceipt, type SubmitTaskRequest, type TaskSendGate, type TaskGoalUpdate, type TaskRef, type TransferTaskRequest } from "./contracts.js";
import { LocalDesktopCatalog } from "./catalog.js";
import { NativeGoalReceiptUnavailableError, type GoalResumeGuard, type GoalResumeProof, type LastTurnEditProof,
  type GoalResumeResult, type NativeGoalActivation } from "./contracts.js";
import { DesktopIpcClient, isObject, type IpcObject } from "./ipc-client.js";
import { TaskSubscription } from "./subscription.js";
import { taskDetails } from "./details.js";
import { activeTurnsFromState, hasPendingInput, summarizeTurnState, turnsFromState } from "./projector.js";
import { asyncQuestionReply, pendingCodexQuestions, type CodexQuestions } from "./questions.js";
import { taskInput, type PreparedTaskInput } from "../core/task-input.js";
import { comparablePath, sameRolloutSource } from "./paths.js";
import { diagnosticEvent } from "../bridge/diagnostics.js";

class TransientSubmissionStateError extends ActionRejectedError {}

function rejectUnavailableEditRead(error: unknown): never {
  // TaskNotOpenError already has a specific, terminal VK response.
  if (error instanceof DesktopUnavailableError && !(error instanceof TaskNotOpenError))
    throw new ActionRejectedError("Не удалось проверить исходный ход в Codex. Правка осталась только в VK.");
  throw error;
}

function standaloneInput(turn: IpcObject, operationId: string, text?: string): boolean {
  if (!isObject(turn.params) || turn.params.clientUserMessageId !== operationId || !Array.isArray(turn.items)) return false;
  const items = turn.items.filter(isObject);
  const users = items.filter(item => item.type === "userMessage");
  if (users.length > 1 || items.some(item => item.type === "steeringUserMessage")) return false;
  const user = users[0];
  if (user?.clientId != null && user.clientId !== operationId) return false;
  const matches = (input: unknown) => Array.isArray(input) && input.length === 1 && isObject(input[0])
    && input[0].type === "text" && input[0].text === text;
  return text === undefined || matches(turn.params.input) && (!user || matches(user.content));
}

// A loaded desktop task publishes its full projected history in the initial
// snapshot. Large, long-running threads can legitimately take several seconds
// to serialize and cross the IPC pipe.
const TASK_SNAPSHOT_TIMEOUT_MS = 10_000;

export function submissionMode(state: IpcObject, allowEmpty = false): "start" | "steer" {
  const history = isObject(state.turnHistory) ? state.turnHistory.history : undefined;
  const entities = isObject(history) ? history.entitiesByKey : undefined;
  // A steer message does not resolve the desktop's structured question or
  // approval request. Reject it before writing so VK never reports progress
  // for input that leaves the task blocked.
  if (Array.isArray(state.requests) && state.requests.length > 0) {
    if (pendingCodexQuestions(state).some(q => q.kind === "blocking" && !q.questions.some(item => item.secret))) {
      throw new ActionRejectedError("В задаче открыт вопрос Codex. Ответь на карточку вопроса в VK или отправь /questions. Обычный промпт не отправлен.");
    }
    throw new ActionRejectedError("В задаче осталось подтверждение или вопрос. Сначала ответь на него в Codex; сообщение не отправлено.");
  }
  // A starting turn can still have a null turnId. The owner can wait for its ID
  // when steering; treating that placeholder as idle would start a second turn.
  const turns = summarizeTurnState(state);
  const progressState = turns.progress;
  if (progressState === "live") return "steer";
  if (progressState === "ambiguous") throw new TransientSubmissionStateError("Codex сообщает противоречивое состояние хода. Открой задачу в Codex и повтори после обновления состояния; сообщение не отправлено.");
  const runtimeStatus = isObject(state.threadRuntimeStatus) ? state.threadRuntimeStatus.type : undefined;
  const runtimeReady = runtimeStatus === undefined || runtimeStatus === "idle" || runtimeStatus === "notLoaded" || runtimeStatus === "systemError";
  if ((state.resumeState !== undefined && state.resumeState !== "resumed") || !runtimeReady) {
    throw new TransientSubmissionStateError("Десктоп ещё не подтвердил готовность задачи к следующему ходу. Сообщение не отправлено; повтори после восстановления состояния.");
  }
  const hasTurnContainer = Array.isArray(state.turns) || isObject(entities);
  if (allowEmpty && !turns.hasAnyTurn && hasTurnContainer) return "start";
  if (!turns.hasTerminalTurn) {
    throw new ActionRejectedError("Не удалось определить состояние задачи. Сообщение не отправлено; открой задачу в Codex и повтори.");
  }
  return "start";
}

export class ConnectedDesktopTasks implements DesktopTasks {
  private compatibilityState: DesktopCompatibility = { state: "checking", message: "Проверка live-протокола ещё не завершена." };

  get capabilities() {
    return { createTask: !!this.live?.creator, startTurn: true, steerTurn: true, interruptTurn: true, selectModel: !!this.catalog.listModels,
      renameTask: !!this.metadata, archiveTask: !!this.metadata, exportMarkdown: !!this.metadata, moveTask: !!this.metadata && !!this.catalog.resolveProject,
      transferTask: !!this.live?.transfer && (this.catalog.listSources?.().length ?? 0) > 1,
      accountUsage: !!this.usage, usageReset: !!this.usage?.consumeReset, goals: !!this.goals, editLastUserTurn: true };
  }

  constructor(
    private readonly catalog: Pick<LocalDesktopCatalog, "listTasks"> & Partial<Pick<LocalDesktopCatalog, "listModels">> & {
      findTask?: (task: TaskRef) => Promise<import("./contracts.js").DesktopTask | null>;
      listProjects: (sourceId?: string) => Promise<readonly import("./contracts.js").DesktopProject[]>;
      catalogWarnings?: () => readonly string[];
      taskLocation?: DesktopTasks["taskLocation"];
      listSources?: () => readonly { readonly id: string; readonly label: string }[];
      resolveProject?: (id: string) => Promise<{ readonly rawProjectId: string; readonly sourceId?: string; readonly project?: { readonly id: string } }>;
    },
    private readonly createClient: () => DesktopIpcClient = () => new DesktopIpcClient(),
    private readonly metadata?: DesktopMetadata,
    private readonly usage?: AccountUsageProvider,
    private readonly goals?: DesktopGoals,
    private readonly live?: { readonly creator?: DesktopTaskCreator; readonly launcher?: DesktopTaskLauncher; readonly transfer?: DesktopTaskTransfer;
      readonly companions?: import("./companion.js").CompanionRoutes; readonly stateSettleMs?: number },
  ) {}

  private async withReadySubmission<T>(subscription: TaskSubscription, allowEmpty: boolean,
    beforeSend: SubmitTaskRequest["beforeSend"], send: (mode: "start" | "steer", owner: string) => Promise<T>): Promise<T> {
    const deadline = Date.now() + (this.live?.stateSettleMs ?? 3_000);
    const currentMode = (): "start" | "steer" => {
      if (subscription.failure) throw subscription.failure;
      const state = subscription.current;
      if (!state || !subscription.owner) throw new TransientSubmissionStateError("Codex ещё восстанавливает состояние задачи; сообщение не отправлено.");
      return submissionMode(state, allowEmpty);
    };
    while (true) {
      let mode: "start" | "steer";
      try {
        currentMode();
        const assertDestination = await beforeSend?.();
        assertDestination?.();
        // Access checks can yield to a disconnect, resync, or a new desktop
        // turn. Revalidate after the last await, immediately before writing.
        mode = currentMode();
      }
      catch (error) {
        if (!(error instanceof TransientSubmissionStateError)) throw error;
        const remaining = deadline - Date.now();
        if (remaining <= 0) throw error;
        await new Promise(resolve => setTimeout(resolve, Math.min(50, remaining)));
        continue;
      }
      // Errors after this point belong to the mutation and must not enter the
      // state-wait loop, even if the connection drops before the reply arrives.
      return send(mode, subscription.owner!);
    }
  }

  listTasks() { return this.catalog.listTasks(); }
  private async catalogTask(task: TaskRef) {
    return this.catalog.findTask ? this.catalog.findTask(task)
      : (await this.listTasks()).find(candidate => sameTask(candidate, task)) ?? null;
  }
  listSources() { return this.catalog.listSources?.() ?? [{ id: "", label: "Основной" }]; }
  listProjects(sourceId?: string) { return this.catalog.listProjects(sourceId); }
  async createProject(sourceId: string, name: string, roots: readonly string[], idempotencyKey: string) {
    if (!this.metadata?.createProject) throw new ActionRejectedError("Создание проекта недоступно в этом подключении.");
    const created = await this.metadata.createProject(sourceId, name, roots, idempotencyKey);
    const expectedId = sourceId ? JSON.stringify([sourceId, created.id]) : created.id;
    let visible;
    try { visible = (await this.catalog.listProjects(sourceId)).find(project => project.id === expectedId); }
    catch { throw new UncertainActionError(); }
    const projectRoots = (project: typeof created): readonly string[] => project.workspaceRoots?.length
      ? project.workspaceRoots : project.workspace ? [project.workspace] : [];
    if (!visible || visible.title !== created.title || projectRoots(visible).length !== projectRoots(created).length
      || projectRoots(visible).some((root, index) => comparablePath(root) !== comparablePath(projectRoots(created)[index]!))) {
      throw new UncertainActionError();
    }
    return visible;
  }
  catalogWarnings() { return this.catalog.catalogWarnings?.() ?? []; }
  taskLocation(task: TaskRef) { return this.catalog.taskLocation?.(task); }
  async accountUsage(task?: TaskRef) {
    if (!this.usage) throw new ActionRejectedError("Данные о лимитах недоступны в этом подключении.");
    return this.usage.read(task);
  }

  async consumeUsageReset(task: TaskRef, idempotencyKey: string) {
    if (!this.usage?.consumeReset) throw new ActionRejectedError("Сброс лимита недоступен в этом подключении.");
    return this.usage.consumeReset(task, idempotencyKey);
  }

  async listModels(task?: TaskRef) {
    if (!this.catalog.listModels) throw new ActionRejectedError("Список моделей недоступен в этом подключении.");
    return this.catalog.listModels(task);
  }

  async getGoal(task: TaskRef) {
    if (!this.goals) throw new ActionRejectedError("Цели недоступны в текущем подключении.");
    return this.goals.get(task);
  }

  healthGoal(task: TaskRef) { return this.getGoal(task); }

  async goalForPanel(task: TaskRef, bindingId: string) {
    const link = this.live?.companions?.forTask(task);
    if (!link?.goals.enabled) return this.getGoal(task);
    return link.goals.snapshot(task, bindingId);
  }

  async activateGoalWithReceipt(task: TaskRef, operationId: string, guard?: GoalResumeGuard): Promise<NativeGoalActivation> {
    if (!guard) throw new NativeGoalReceiptUnavailableError();
    const link = this.live?.companions?.forTask(task);
    if (!link?.goals.enabled) throw new ActionRejectedError("Привязка цели изменилась. Обнови /goal.");
    return link.goals.activate(task, operationId, {
      proof: guard.proof,
      assertCurrent: () => {
        if (this.live?.companions?.forTask(task) !== link) throw new ActionRejectedError("Подключение задачи изменилось.");
        guard.assertCurrent();
      },
    });
  }

  async goalResumeResult(task: TaskRef, operationId: string, proof: GoalResumeProof): Promise<GoalResumeResult> {
    const link = this.live?.companions?.forTask(task);
    if (!link) return { state: "unknown" };
    return link.goals.read(task, operationId, proof);
  }

  async resumeGoalOnNativeOwner(task: TaskRef, expected: import("./contracts.js").TaskGoal) {
    // A native adapter may support goal resume independently of Companion.
    // Only a discovery miss allows checking the remaining client route.
    const updated = await this.goals?.resumeOnNativeOwner?.(task, expected);
    if (updated != null) return updated;
    const link = this.live?.companions?.forTask(task);
    if (link) throw new ActionRejectedError(
      `Companion v1 не поддерживает возобновление цели. Открой эту задачу в ${link.client} и возобнови цель там.`);
    return null;
  }

  async setGoal(task: TaskRef, update: TaskGoalUpdate) {
    if (!this.goals) throw new ActionRejectedError("Управление целями недоступно в текущем подключении.");
    return this.goals.set(task, update);
  }

  async clearGoal(task: TaskRef) {
    if (!this.goals) throw new ActionRejectedError("Управление целями недоступно в текущем подключении.");
    return this.goals.clear(task);
  }

  async continueGoal(task: TaskRef, operationId: string): Promise<GoalContinuationReceipt> {
    return this.follow(task, async (subscription, client) => {
      // A resumed goal belongs to an existing history. Wait for the live
      // owner's settled snapshot, then recheck it immediately before writing.
      // Unknown start outcomes remain uncertain; this path never retries them.
      return this.withReadySubmission(subscription, false, undefined, async (mode, owner) => {
        if (mode === "steer") {
          const active = activeTurnsFromState(subscription.current!);
          if (active.length !== 1 || typeof active[0]!.turnId !== "string" || !active[0]!.turnId)
            throw new ActionRejectedError("Нельзя подтвердить выполняющийся ход цели. Обнови задачу в Codex; новый ход не отправлен.");
          return { mode: "alreadyRunning", turnId: active[0]!.turnId };
        }
        const reply = await client.request("thread-follower-start-turn", 2, {
          conversationId: task.threadId,
          turnStart: {
            request: { threadId: task.threadId, clientUserMessageId: operationId, input: [] },
            context: { inheritThreadSettings: true },
          },
        }, { targetClientId: owner, timeoutMs: 30_000, mutating: true });
        const result = isObject(reply.result) && isObject(reply.result.result) ? reply.result.result : null;
        if (!isObject(result?.turn) || typeof result.turn.id !== "string" || !result.turn.id) throw new UncertainActionError();
        return { mode: "started", turnId: result.turn.id };
      });
    });
  }

  /** Connect only to an owner that is already online. This method must never
   * launch or focus an application as a side effect of a read or command. */
  private async connect(task: TaskRef, timeoutMs = TASK_SNAPSHOT_TIMEOUT_MS): Promise<{ readonly subscription: TaskSubscription; readonly client: DesktopIpcClient }> {
    const attempt = async (timeoutMs: number) => {
      const client = this.createClient();
      // Command clients are ephemeral. Keep their close notification disabled
      // for compatibility with older owners; current Desktop scopes followers
      // by IPC client, but that has not been qualified for every supported owner.
      const subscription = new TaskSubscription(client, task, () => {}, () => {}, false);
      try { await subscription.start(timeoutMs); return { subscription, client }; }
      catch (error) { subscription.close(); client.close(); throw error; }
    };
    return attempt(timeoutMs);
  }

  private async connectAfterLaunch(task: TaskRef): Promise<{ readonly subscription: TaskSubscription; readonly client: DesktopIpcClient }> {
    const deadline = Date.now() + 30_000;
    let latest: unknown = new TaskNotOpenError();
    while (Date.now() < deadline) {
      try { return await this.connect(task, Math.min(2_500, Math.max(250, deadline - Date.now()))); }
      catch (error) {
        latest = error;
        if (!this.launchable(error)) throw error;
        await new Promise(resolve => setTimeout(resolve, 350));
      }
    }
    if (latest instanceof DesktopUnavailableError && !(latest instanceof TaskNotOpenError)) throw latest;
    throw new ActionRejectedError("Настроенный клиент Codex не открыл задачу за 30 секунд. Проверь launcher и выбранный аккаунт.");
  }

  private launchable(error: unknown): boolean {
    return error instanceof TaskNotOpenError || (error instanceof DesktopUnavailableError
      && !/Версия событий|другой копии|путь истории|Выбранный каталог/u.test(error.message));
  }

  private async follow<T>(task: TaskRef, work: (subscription: TaskSubscription, client: DesktopIpcClient) => Promise<T>): Promise<T> {
    const resolved = (await this.listTasks()).find(candidate => sameTask(candidate, task));
    if (!resolved) throw new ActionRejectedError("Задача не найдена в настроенных каталогах Codex.");
    const { client, subscription } = await this.connect(resolved);
    try {
      if (!subscription.current || !subscription.owner) throw new ActionRejectedError("Не удалось подключиться к задаче.");
      return await work(subscription, client);
    } finally { subscription.close(); client.close(); }
  }

  async inspectTask(task: TaskRef, purpose?: "restart") {
    const creating = this.live?.creator?.details(task);
    if (creating) return creating;
    const link = this.live?.companions?.forTask(task);
    if (link) return link.executor.inspectTask(task, purpose);
    return this.follow(task, async subscription => taskDetails(subscription.current!, purpose));
  }

  async pendingQuestions(task: TaskRef): Promise<readonly CodexQuestions[]> {
    const link = this.live?.companions?.forTask(task);
    if (link) return link.pendingQuestions(task);
    return this.follow(task, async subscription => pendingCodexQuestions(subscription.current!));
  }

  async answerQuestions(task: TaskRef, question: CodexQuestions, answers: Readonly<Record<string, string>>, operationId: string, beforeSend: TaskSendGate): Promise<void> {
    const link = this.live?.companions?.forInput(task);
    if (link) return link.answerQuestions(task, question, answers, operationId, beforeSend, () => {
      if (this.live?.companions?.forTask(task) !== link) throw new ActionRejectedError("Подключение задачи изменилось. Обнови /questions.");
    });
    await this.follow(task, async (subscription, client) => {
      await subscription.verifyOwner();
      const assertDestination = await beforeSend();
      assertDestination?.();
      const current = subscription.current && pendingCodexQuestions(subscription.current).find(q => q.key === question.key && q.fingerprint === question.fingerprint);
      if (!current || !subscription.owner) throw new ActionRejectedError("Вопрос уже закрыт или изменился в Codex. Обнови /questions.");
      if (current.questions.some(q => q.secret)) throw new ActionRejectedError("Секретные ответы нельзя передавать через VK. Ответь в Codex.");
      if (Object.keys(answers).length !== current.questions.length || current.questions.some(q => typeof answers[q.id] !== "string" || !answers[q.id]!.trim() || answers[q.id]!.length > 16_000)) {
        throw new ActionRejectedError("Нужен непустой ответ на каждый вопрос (до 16000 символов).");
      }
      const options = { targetClientId: subscription.owner, timeoutMs: 30_000, mutating: true };
      if (current.kind === "blocking") {
        const response = { answers: Object.fromEntries(current.questions.map(q => [q.id, { answers: [answers[q.id]!] }])) };
        const reply = await client.request("thread-follower-submit-user-input", 1, {
          conversationId: task.threadId, requestId: current.requestId, response,
        }, options);
        if (!isObject(reply.result) || reply.result.ok !== true) throw new UncertainActionError();
        // The client acknowledges this IPC method before its async API response
        // necessarily finishes. Require the owner to remove the live request.
        const deadline = Date.now() + 5_000;
        while (Date.now() < deadline) {
          if (subscription.current && !pendingCodexQuestions(subscription.current).some(q => q.key === current.key)) return;
          if (subscription.failure) throw new UncertainActionError();
          await new Promise(resolve => setTimeout(resolve, 50));
        }
        throw new UncertainActionError();
      }
      this.live?.companions?.assertFollowerTurnInputAllowed(task);
      const text = asyncQuestionReply(current.questions.map(q => ({ questionItemId: q.id, question: q.title, answer: answers[q.id]! })));
      const reply = await client.request("thread-follower-steer-turn", 1, {
        conversationId: task.threadId, clientUserMessageId: operationId,
        input: [{ type: "text", text, text_elements: [] }], attachments: [],
        restoreMessage: { id: operationId, text, createdAt: Date.now(),
          context: { prompt: text, turnTrigger: "send_user_message_async_question", addedFiles: [], fileAttachments: [], imageAttachments: [], commentAttachments: [], ideContext: null } },
      }, options);
      if (!isObject(reply.result) || !isObject(reply.result.result) || reply.result.result.turnId !== current.turnId) throw new UncertainActionError();
    });
  }

  async selectModel(task: TaskRef, model: string, effort: string, assertCurrent: () => void = () => {}): Promise<void> {
    const available = (await this.listModels(task)).find(item => item.id === model);
    assertCurrent();
    if (!available?.efforts.includes(effort)) throw new ActionRejectedError("Модель или уровень рассуждения больше не доступны. Обнови меню моделей.");
    const link = this.live?.companions?.forTask(task);
    if (link) {
      const resolved = await this.pairedCatalogTask(task);
      return link.selectModel(resolved, model, effort, () => this.launchPairedTask(resolved, assertCurrent),
        assertCurrent, this.live?.stateSettleMs);
    }
    let entered = false;
    await this.follow(task, async (subscription, client) => {
      entered = true;
      const params = {
        conversationId: task.threadId, threadSettings: { model, effort },
      };
      const options = { targetClientId: subscription.owner!, timeoutMs: 30_000, mutating: true };
      let version = 2;
      let reply: IpcObject;
      assertCurrent();
      try { reply = await client.request("thread-follower-update-thread-settings", version, params, options); }
      catch (error) {
        // Version rejection happens before handler dispatch; never retry an uncertain write.
        if (!(error instanceof DesktopRequestRejectedError) || !["request-version-mismatch", "no-client-found"].includes(error.reason)) throw error;
        await subscription.verifyOwner();
        version = 1;
        assertCurrent();
        reply = await client.request("thread-follower-update-thread-settings", version, params, options);
      }
      if (isObject(reply.result) && reply.result.applied === false) throw new ActionRejectedError("Codex не применил настройки модели. Обнови меню и повтори выбор.");
      if (!isObject(reply.result) || (version === 2 ? reply.result.applied !== true : reply.result.ok !== true)) throw new UncertainActionError();
      const deadline = Date.now() + 3_000;
      do {
        const current = subscription.current && taskDetails(subscription.current);
        if (current?.nextModel === model && current.nextEffort === effort) return;
        await new Promise(resolve => setTimeout(resolve, 50));
      } while (Date.now() < deadline);
      throw new UncertainActionError();
    }).catch((error: unknown) => {
      if (!entered && error instanceof DesktopUnavailableError) {
        throw new ActionRejectedError("Список моделей получен, но VKodex не подключился к настройкам этой задачи. "
          + "Модель не менялась. Выбери её в клиенте Codex, где открыта задача.");
      }
      throw error;
    });
  }

  async renameTask(task: TaskRef, title: string) {
    const name = title.trim();
    if (!name || name.length > 120 || /[\r\n\x00-\x1f]/u.test(name)) throw new ActionRejectedError("Название должно быть одной строкой от 1 до 120 символов.");
    if (!this.metadata) throw new ActionRejectedError("Переименование недоступно в этом подключении.");
    return this.follow(task, async subscription => {
      await this.metadata!.rename(task, name);
      let saved = false;
      try { saved = (await this.listTasks()).some(candidate => sameTask(candidate, task) && candidate.title === name); }
      catch { /* A failed read cannot confirm or undo the metadata write. */ }
      if (!saved) throw new UncertainActionError();
      // A separate app-server updates the catalog but does not notify the live
      // desktop's title cache. Do not mistake persistence for a visible update.
      return { liveTitleUpdated: subscription.current?.title === name };
    });
  }

  async archiveTask(task: TaskRef): Promise<void> {
    if (!this.metadata) throw new ActionRejectedError("Архивирование недоступно в этом подключении.");
    await this.follow(task, async subscription => {
      // Do not stop an active turn or answer outstanding requests as a side effect.
      if (submissionMode(subscription.current!) !== "start") throw new ActionRejectedError("Сначала дождись завершения хода или останови его в Codex.");
      await this.metadata!.archive(task);
    });
    if ((await this.listTasks()).some(candidate => sameTask(candidate, task))) throw new UncertainActionError();
  }

  async archiveTransferredSource(task: TaskRef): Promise<void> {
    if (!this.metadata?.isArchived) throw new ActionRejectedError("Проверяемое архивирование источника недоступно в текущем подключении.");
    // The source was checked for an idle terminal state immediately before the
    // immutable fork boundary was selected. Reconnecting or launching it here
    // can focus an old Codex window and can block the recovery button for the
    // full desktop timeout without adding any safety.
    if (await this.metadata.isArchived(task)) return;
    await this.metadata.archive(task);
    if (!await this.metadata.isArchived(task)) throw new UncertainActionError();
  }

  async isTaskArchived(task: TaskRef, checkpoint?: import("./contracts.js").TransferCheckpoint): Promise<boolean> {
    if (!this.metadata?.isArchived) throw new DesktopUnavailableError("Состояние архива недоступно.");
    return this.metadata.isArchived(task, checkpoint);
  }

  async archiveRetryReady(task: TaskRef): Promise<boolean> {
    return await this.metadata?.archiveRetryReady?.(task) ?? false;
  }

  async ownerAdapterStatus(task: TaskRef): Promise<"ready" | "missing" | "unknown"> {
    if (!this.metadata?.ownerAdapterStatus) throw new DesktopUnavailableError("Проверка адаптера клиента-владельца недоступна.");
    return this.metadata.ownerAdapterStatus(task);
  }

  async transferCheckpoint(task: TaskRef) {
    if (!this.live?.transfer?.checkpoint) throw new ActionRejectedError("Снимок переноса недоступен.");
    return this.live.transfer.checkpoint(task);
  }
  async verifyTransferSource(task: TaskRef, checkpoint: import("./contracts.js").TransferCheckpoint) {
    if (!this.live?.transfer?.verifySource) throw new ActionRejectedError("Проверка исходной истории недоступна.");
    return this.live.transfer.verifySource(task, checkpoint);
  }
  async verifyTransferTarget(request: TransferTaskRequest, target: import("./contracts.js").DesktopTask) {
    if (!this.live?.transfer?.verifyTarget) throw new ActionRejectedError("Проверка переноса недоступна.");
    return this.live.transfer.verifyTarget(request, target);
  }
  async verifyArchivedPair(source: TaskRef, target: import("./contracts.js").DesktopTask,
    checkpoint: import("./contracts.js").TransferCheckpoint): Promise<void> {
    if (!this.live?.transfer?.verifyArchivedPair) throw new ActionRejectedError("Проверка архивной копии недоступна.");
    return this.live.transfer.verifyArchivedPair(source, target, checkpoint);
  }

  async exportMarkdown(task: TaskRef): Promise<string> {
    if (!this.metadata) throw new ActionRejectedError("Экспорт недоступен в этом подключении.");
    return this.follow(task, async () => this.metadata!.markdown(task));
  }

  async createTask(request: CreateTaskRequest) {
    if (!this.live?.creator) throw new ActionRejectedError("Создание задач через текущее подключение недоступно.");
    return this.live.creator.createTask(request);
  }

  isCreationActive(task: TaskRef): boolean { return this.live?.creator?.isActive(task) ?? false; }
  onCreationUpdate(listener: Parameters<NonNullable<DesktopTasks["onCreationUpdate"]>>[0]): () => void {
    return this.live?.creator?.onUpdate(listener) ?? (() => {});
  }

  async ensureOpen(task: TaskRef): Promise<void> {
    const resolved = (await this.listTasks()).find(candidate => sameTask(candidate, task));
    if (!resolved) throw new ActionRejectedError("Задача не найдена в настроенных каталогах Codex.");
    // The atomic creation session owns the first turn until it finishes. Open
    // the configured client now, but do not wait for follower ownership that
    // cannot exist while another App Server is executing that turn.
    if (this.live?.creator?.isActive(resolved)) {
      if (!this.live.launcher) throw new ActionRejectedError("Для каталога новой задачи не настроено приложение Codex.");
      await this.live.launcher.open(resolved);
      return;
    }
    const link = this.live?.companions?.forTask(resolved);
    if (link) {
      const assertCurrent = () => {
        if (this.live?.companions?.forTask(resolved) !== link)
          throw new ActionRejectedError("Привязка задачи изменилась.");
      };
      await link.prepare(resolved, () => this.launchPairedTask(resolved, assertCurrent), assertCurrent, false, this.live?.stateSettleMs);
      return;
    }
    try {
      const { client, subscription } = await this.connect(resolved);
      subscription.close(); client.close();
      return;
    } catch (error) {
      if (!this.live?.launcher || !this.launchable(error)) throw error;
    }
    await this.live.launcher.open(resolved);
    const { client, subscription } = await this.connectAfterLaunch(resolved);
    subscription.close(); client.close();
  }

  private async pairedCatalogTask(task: TaskRef) {
    const resolved = await this.catalogTask(task);
    if (!resolved || !sameTask(task, resolved) || this.isCreationActive(task)
      || task.rolloutPath && (!resolved.rolloutPath || !sameRolloutSource(task.rolloutPath, resolved.rolloutPath)))
      throw new ActionRejectedError("Задача не найдена в выбранном каталоге Codex или её источник изменился.");
    return resolved;
  }

  private async launchPairedTask(task: TaskRef, assertCurrent: () => void): Promise<void> {
    const launcher = this.live?.launcher;
    if (!launcher) throw new ActionRejectedError("Для каталога задачи не настроено приложение Codex.");
    const resolved = await this.pairedCatalogTask(task);
    assertCurrent();
    await launcher.open(resolved);
  }

  private async preparePairedTask(task: TaskRef, assertCurrent: () => void, reveal: boolean): Promise<boolean> {
    const link = this.live?.companions?.forTask(task);
    if (!link || this.isCreationActive(task)) return false;
    await link.prepare(task, () => this.launchPairedTask(task, assertCurrent), assertCurrent, reveal, this.live?.stateSettleMs);
    return true;
  }

  async preparePairedInput(task: TaskRef, assertCurrent: () => void): Promise<void> {
    await this.preparePairedTask(task, assertCurrent, false);
  }

  async revealTask(task: TaskRef): Promise<void | "confirmed"> {
    if (await this.preparePairedTask(task, () => {}, true)) return "confirmed";
    const resolved = (await this.listTasks()).find(candidate => sameTask(candidate, task));
    if (!resolved) throw new ActionRejectedError("Задача не найдена в настроенных каталогах Codex.");
    if (!this.live?.launcher) throw new ActionRejectedError("Для каталога задачи не настроено приложение Codex.");
    await this.live.launcher.open(resolved);
  }

  async openNativeObservation(task: TaskRef, assertCurrent: () => void, reserveOpen: () => boolean = () => true): Promise<import("./contracts.js").NativeObservationOpenResult> {
    const launcher = this.live?.launcher;
    if (task.hostId !== "local" || (task.sourceId ?? "") !== ""
      || !launcher?.canOpenNativeObservation?.(task) || this.live?.creator?.isActive(task)) return "unsupported";
    assertCurrent();
    const resolved = (await this.listTasks()).find(candidate => sameTask(candidate, task));
    assertCurrent();
    if (!resolved || task.rolloutPath && (!resolved.rolloutPath || !sameRolloutSource(task.rolloutPath, resolved.rolloutPath))
      || !launcher.canOpenNativeObservation?.(resolved) || this.live?.creator?.isActive(resolved)) return "unsupported";
    // Discovery is a read-only native broker request. In particular, do not use
    // connect/ensureOpen: TaskNotOpenError also represents malformed replies.
    const client = this.createClient();
    let missing = false;
    let discovering = false;
    try {
      await client.connect();
      assertCurrent();
      discovering = true;
      diagnosticEvent("connection.lifecycle", { stage: "discover-owner", outcome: "start", intent: "observe", mutating: false, ready: false });
      const reply = await client.request("thread-owner-discovery", 1, {
        hostId: resolved.hostId, conversationId: resolved.threadId,
      }, { timeoutMs: 5_000 });
      assertCurrent();
      return typeof reply.handledByClientId === "string" && reply.handledByClientId.length > 0
        ? "owner-present" : "discovery-unavailable";
    } catch (error) {
      assertCurrent();
      missing = discovering && error instanceof DesktopRequestRejectedError && error.reason === "no-client-found";
      if (!missing) return "discovery-unavailable";
    } finally { client.close(); }
    assertCurrent();
    const latest = (await this.listTasks()).find(candidate => sameTask(candidate, task));
    assertCurrent();
    if (!missing || !latest || task.rolloutPath && (!latest.rolloutPath || !sameRolloutSource(task.rolloutPath, latest.rolloutPath))
      || !launcher.canOpenNativeObservation?.(latest) || this.live?.creator?.isActive(latest)) return "unsupported";
    diagnosticEvent("connection.lifecycle", { stage: "native-observation-recovery", outcome: "start",
      reason: "no-client-found", intent: "observe", mutating: false, ready: false });
    if (!reserveOpen()) return "activation-unconfirmed";
    assertCurrent();
    await launcher.open(latest);
    assertCurrent();
    return "opened";
  }

  private async interruptState(task: TaskRef, expectedTurnId: string | undefined): Promise<"running" | "stopped" | "unknown"> {
    try {
      return await this.follow(task, async subscription => {
        if (expectedTurnId) {
          return activeTurnsFromState(subscription.current!).some(turn => turn.turnId === expectedTurnId) ? "running" : "stopped";
        }
        return taskDetails(subscription.current!).status === "running" ? "running" : "stopped";
      });
    } catch {
      return "unknown";
    }
  }

  private async interruptOwner(task: TaskRef, client: DesktopIpcClient, owner: string, expectedTurnId?: string): Promise<void> {
    const reply = await client.request("thread-follower-interrupt-turn", expectedTurnId ? 4 : 3, {
      conversationId: task.threadId, mode: "user-stop", ...(expectedTurnId ? { expectedTurnId } : {}),
    }, { targetClientId: owner, timeoutMs: 30_000, mutating: true });
    const result = isObject(reply.result) && isObject(reply.result.result) ? reply.result.result : null;
    if (!isObject(result) || result.ok !== true || typeof result.interruptedTurnId !== "string" || !result.interruptedTurnId || (expectedTurnId && result.interruptedTurnId !== expectedTurnId)) throw new UncertainActionError();
  }

  /**
   * Owner discovery remains usable in a known Codex renderer failure where the
   * task stops publishing stream snapshots. /stop explicitly targets whatever
   * turn is current, so an unscoped v3 request is safe only before any previous
   * interrupt write was attempted and only when the thread ID is unambiguous
   * across configured CODEX_HOME catalogs.
   */
  private async interruptWithoutSnapshot(task: TaskRef, assertBeforeWrite: () => void): Promise<void> {
    const tasks = await this.listTasks();
    const resolved = tasks.find(candidate => sameTask(candidate, task));
    if (!resolved) throw new ActionRejectedError("Задача не найдена в настроенных каталогах Codex.");
    const copies = tasks.filter(candidate => candidate.hostId === resolved.hostId && candidate.threadId === resolved.threadId);
    if (copies.some(candidate => (candidate.sourceId ?? "") !== (resolved.sourceId ?? ""))) {
      throw new ActionRejectedError("У задачи есть копии в нескольких каталогах Codex. Открой нужную копию и повтори /stop.");
    }
    const client = this.createClient();
    try {
      await client.connect();
      let discovery: IpcObject;
      try {
        discovery = await client.request("thread-owner-discovery", 1, {
          hostId: resolved.hostId, conversationId: resolved.threadId,
        }, { timeoutMs: 5_000 });
      } catch (error) {
        if (error instanceof DesktopRequestRejectedError && error.reason === "no-client-found") throw new TaskNotOpenError();
        throw error;
      }
      if (typeof discovery.handledByClientId !== "string" || !discovery.handledByClientId) throw new TaskNotOpenError();
      assertBeforeWrite();
      const reply = await client.request("thread-follower-interrupt-turn", 3, {
        conversationId: resolved.threadId, mode: "user-stop",
      }, { targetClientId: discovery.handledByClientId, timeoutMs: 30_000, mutating: true });
      const result = isObject(reply.result) && isObject(reply.result.result) ? reply.result.result : null;
      if (!isObject(result) || result.ok !== true || typeof result.interruptedTurnId !== "string" || !result.interruptedTurnId) throw new UncertainActionError();
    } finally { client.close(); }
  }

  async interrupt(task: TaskRef, assertDestination?: () => void): Promise<void> {
    const link = this.live?.companions?.forTask(task);
    const assertBeforeWrite = () => {
      assertDestination?.();
      if (this.live?.companions?.forTask(task) !== link)
        throw new ActionRejectedError("Подключение задачи изменилось. Остановка отменена. Проверь /menu.");
    };
    if (link) return link.executor.interrupt(task, assertBeforeWrite);
    if (this.compatibilityState.state === "failed") throw new ActionRejectedError(this.compatibilityState.message);
    assertBeforeWrite();
    if (await this.live?.creator?.interrupt(task)) return;
    let expectedTurnId: string | undefined;
    let interruptAttempted = false;
    try {
      await this.follow(task, async (subscription, client) => {
        const running = activeTurnsFromState(subscription.current!).at(-1);
        expectedTurnId = typeof running?.turnId === "string" && running.turnId ? running.turnId : undefined;
        if (!running && taskDetails(subscription.current!).status !== "running") throw new ActionRejectedError("В задаче нет выполняющегося хода.");
        assertBeforeWrite();
        interruptAttempted = true;
        await this.interruptOwner(task, client, subscription.owner!, expectedTurnId);
      });
      return;
    }
    catch (error) {
      if (interruptAttempted && error instanceof DesktopRequestRejectedError) throw error;
      if (!(error instanceof UncertainActionError || error instanceof DesktopUnavailableError)) throw error;
    }

    // No snapshot means the normal path failed before writing anything. Do not
    // make /stop depend on that read-only stream when owner discovery can still
    // route the explicit user command to the correct unique task.
    if (!interruptAttempted) {
      await this.interruptWithoutSnapshot(task, assertBeforeWrite);
      return;
    }

    // Internal IPC errors cannot prove rejection. A read may confirm that the
    // turn stopped, but a still-running snapshot cannot authorize a replay.
    const state = await this.interruptState(task, expectedTurnId);
    if (state === "stopped") return;
    if (state === "running") throw new UncertainActionError("Codex не подтвердил остановку. По последним данным ход всё ещё выполняется. Проверь /status.");
    throw new UncertainActionError("Не удалось проверить состояние после запроса остановки. Проверь ход в Codex. Автоматического повтора не будет.");
  }

  async moveTask(task: TaskRef, projectId: string | null): Promise<void> {
    if (!this.metadata || !this.catalog.resolveProject) throw new ActionRejectedError("Перенос между проектами недоступен в текущем подключении.");
    let rawProjectId: string | null = null;
    let expectedProjectId = projectId;
    if (projectId !== null) {
      const resolved = await this.catalog.resolveProject(projectId);
      if ((resolved.sourceId ?? "") !== (task.sourceId ?? "")) throw new ActionRejectedError("Нельзя перенести задачу между разными каталогами CODEX_HOME.");
      rawProjectId = resolved.rawProjectId;
      expectedProjectId = resolved.project?.id ?? projectId;
    }
    await this.metadata.assignProject(task, rawProjectId);
    const current = (await this.listTasks()).find(candidate => sameTask(candidate, task));
    if (!current) throw new UncertainActionError();
    // The catalog can infer a display project from the workspace even when
    // the acknowledged native assignment is null. Prefer the exact native
    // read for null; explicit assignments still require the expected catalog
    // project too. Unknown native reads never use display inference as proof.
    const confirmed = this.metadata.read
      ? (await this.metadata.read(task)).projectId === rawProjectId
        && (rawProjectId === null || current.projectId === expectedProjectId)
      : current.projectId === expectedProjectId;
    if (!confirmed) {
      throw new ProjectAssignmentUnconfirmedError();
    }
  }

  async transferTask(request: TransferTaskRequest) {
    if (!this.live?.transfer) throw new ActionRejectedError("Перенос между каталогами Codex недоступен в текущем подключении.");
    if ((request.task.sourceId ?? "") === request.targetSourceId) throw new ActionRejectedError("Задача уже находится в выбранном каталоге Codex.");
    const source = (await this.listTasks()).find(task => sameTask(task, request.task));
    if (!source?.rolloutPath) throw new ActionRejectedError("Codex не сообщил путь истории задачи. Обнови список и повтори перенос.");
    return this.live.transfer.fork({ ...request, task: { ...request.task, rolloutPath: source.rolloutPath } });
  }

  async transferProjectId(task: TaskRef): Promise<string | null> {
    if (!this.metadata?.read) throw new DesktopUnavailableError("Нативный проект исходной задачи недоступен.");
    const assignment = await this.metadata.read(task);
    if (assignment.projectId === null) return null;
    const scopedId = task.sourceId ? JSON.stringify([task.sourceId, assignment.projectId]) : assignment.projectId;
    const project = (await this.listProjects(task.sourceId ?? ""))
      .find(project => project.id === scopedId || project.legacyIds?.includes(scopedId));
    if (!project) throw new ActionRejectedError("Нативный проект исходной задачи не найден в её каталоге. Перенос не начат.");
    return project.id;
  }

  async submit(request: SubmitTaskRequest): Promise<void> {
    await this.submitWithReceipt(request);
  }

  findAcceptedInput(task: TaskRef, operationId: string): Promise<string | null> {
    return this.metadata?.findAcceptedInput?.(task, operationId) ?? Promise.resolve(null);
  }
  scanTerminalQueuedInput(task: TaskRef, clientId: string,
    cursor: import("../core/codex-tasks.js").QueuedInputHistoryCursor | null) {
    if (!this.metadata?.scanTerminalQueuedInput)
      return Promise.reject(new DesktopUnavailableError("Сверка терминальной истории недоступна в этом подключении Codex."));
    return this.metadata.scanTerminalQueuedInput(task, clientId, cursor);
  }

  readNativeQueueEmpty(task: TaskRef, operationId: string): Promise<boolean | null> {
    return this.metadata?.readNativeQueueEmpty?.(task, operationId) ?? Promise.resolve(null);
  }

  canQueueWithoutLiveConnection(task: TaskRef): boolean {
    return task.hostId === "local" && !!this.metadata?.queue;
  }

  async queue(request: SubmitTaskRequest): Promise<string> {
    const queue = this.metadata?.queue?.bind(this.metadata);
    if (!queue) throw new ActionRejectedError("Штатная очередь недоступна в этом подключении Codex.");
    if ((!request.text.trim() && !request.inputFiles?.length) || request.text.length > 64_000) throw new ActionRejectedError("Пришли /queue и текст запроса (до 64000 символов) или вложение.");
    const prepared = taskInput(request);
    if (!this.canQueueWithoutLiveConnection(request.task)) return this.follow(request.task, async () => {
      const guard = await request.beforeSend?.();
      return queue(request, prepared.input, guard || undefined);
    });
    const task = await this.catalogTask(request.task);
    if (!task || !sameTask(task, request.task)) throw new ActionRejectedError("Задача не найдена в выбранном каталоге Codex.");
    const guard = await request.beforeSend?.();
    return queue({ ...request, task }, prepared.input, guard || undefined);
  }

  async submitWithReceipt(request: SubmitTaskRequest): Promise<SubmitTaskReceipt> {
    const text = request.text.trim();
    if ((!text && !request.inputFiles?.length) || text.length > 64_000) throw new ActionRejectedError("Пришли текст до 64000 символов или вложение.");
    const prepared = taskInput(request);
    if (this.live?.creator?.isActive(request.task)) {
      throw new ActionRejectedError("Первый ход новой задачи ещё выполняется. Дождись завершения или отправь /stop.");
    }
    const task = await this.catalogTask(request.task);
    if (!task) throw new ActionRejectedError("Задача не найдена в каталоге Codex.");
    const link = this.live?.companions?.forInput(request.task);
    if (link) {
      if (!sameTask(task, request.task)) throw new ActionRejectedError("Источник задачи изменился.");
      return link.submit({ ...request, task });
    }
    // A temporary subscription must not close the shared event client's follower.
    if (this.compatibilityState.state === "failed") throw new ActionRejectedError(this.compatibilityState.message);
    return this.submitLive(request, task, prepared);
  }

  async submitConnectedWithReceipt(request: SubmitTaskRequest): Promise<SubmitTaskReceipt> {
    const text = request.text.trim();
    if ((!text && !request.inputFiles?.length) || text.length > 64_000) throw new ActionRejectedError("Пришли текст до 64000 символов или вложение.");
    const task = await this.catalogTask(request.task);
    if (!task) throw new ActionRejectedError("Задача не найдена в каталоге Codex.");
    const prepared = taskInput(request);
    const link = this.live?.companions?.forInput(request.task);
    if (link) {
      if (!sameTask(task, request.task)) throw new ActionRejectedError("Источник задачи изменился.");
      return link.submit({ ...request, task });
    }
    return this.submitLive(request, task, prepared, false, false);
  }

  private async submitLive(request: SubmitTaskRequest, task: TaskRef, prepared: PreparedTaskInput,
    allowEmpty = false, allowLaunch = true): Promise<SubmitTaskReceipt> {
    if (request.restartTurnId !== undefined) this.live?.companions?.assertFollowerTurnInputAllowed(request.task);
    let opened = false;
    for (let attempt = 0; attempt < 2; attempt++) {
      let connection: Awaited<ReturnType<ConnectedDesktopTasks["connect"]>> | undefined;
      let inputSent = false;
      try {
        try { connection = await this.connect(task); }
        catch (error) {
          // Recover missing ownership only for new input, at most once per
          // request. A generic IPC error never justifies opening a window.
          if (!allowLaunch || !(error instanceof TaskNotOpenError) || !this.live?.launcher || opened) throw error;
          const assertOpen = await request.beforeSend?.();
          assertOpen?.();
          opened = true;
          await this.live.launcher.open(task);
          connection = await this.connectAfterLaunch(task);
        }
        const { client, subscription } = connection;
        const assertConnected = await request.beforeSend?.();
        assertConnected?.();
        return await this.withReadySubmission(subscription, allowEmpty, request.beforeSend, async (mode, owner) => {
          if (mode === "steer") this.live?.companions?.assertFollowerTurnInputAllowed(request.task);
          if (request.restartTurnId !== undefined) {
            const latest = taskDetails(subscription.current!, "restart");
            if (mode !== "start" || latest.status !== "interrupted" || latest.interruptedTurnId !== request.restartTurnId)
              throw new ActionRejectedError("Прежний прерванный ход не подтверждён. Автоматическое продолжение отменено.");
          }
          inputSent = true;
          if (mode === "start") {
            const reply = await client.request("thread-follower-start-turn", 2, {
              conversationId: task.threadId,
              turnStart: {
                request: { threadId: task.threadId, clientUserMessageId: request.operationId, input: prepared.input },
                context: { inheritThreadSettings: true },
              },
            }, { targetClientId: owner, timeoutMs: 30_000, mutating: true });
            const result = isObject(reply.result) && isObject(reply.result.result) ? reply.result.result : null;
            if (!isObject(result?.turn) || typeof result.turn.id !== "string" || !result.turn.id) throw new UncertainActionError();
            return { mode: "start", turnId: result.turn.id };
          }
          const reply = await client.request("thread-follower-steer-turn", 1, {
            conversationId: task.threadId,
            clientUserMessageId: request.operationId,
            input: prepared.input,
            attachments: prepared.attachments,
            restoreMessage: {
              id: request.operationId, text: prepared.text, createdAt: Date.now(),
              context: { prompt: prepared.text, addedFiles: [], fileAttachments: [], imageAttachments: [], commentAttachments: [], ideContext: null },
            },
          }, { targetClientId: owner, timeoutMs: 30_000, mutating: true });
          if (!isObject(reply.result) || !isObject(reply.result.result) || typeof reply.result.result.turnId !== "string" || !reply.result.result.turnId) throw new UncertainActionError();
          return { mode: "steer", turnId: reply.result.result.turnId };
        });
      } catch (error) {
        // Only reattach when no start/steer request has been attempted. Source,
        // protocol and access errors retain their original reason and fail.
        if (inputSent || !(error instanceof TaskConnectionLostError) || attempt > 0) throw error;
      } finally {
        connection?.subscription.close(); connection?.client.close();
      }
    }
    throw new TaskConnectionLostError();
  }

  async lastTurnEditResult(task: TaskRef, proof: LastTurnEditProof): Promise<EditLastUserTurnResult | null> {
    const link = this.live?.companions?.forTask(task);
    if (!link?.edits) return null;
    const result = await link.edits.read(task, proof);
    return this.live?.companions?.forTask(task) === link ? result : null;
  }

  controlRestrictions(task: TaskRef) {
    if (this.live?.companions?.allowsEdit(task) === false) return { editLastUserTurn: false } as const;
    return undefined;
  }

  async editLastUserTurn(request: EditLastUserTurnRequest): Promise<EditLastUserTurnResult> {
    if (request.inputFiles?.length || !request.expectedOperationId || !request.expectedTurnId)
      throw new ActionRejectedError("Можно заменить только подтверждённый текстовый запрос без вложений.");
    const companions = this.live?.companions;
    if (companions?.allowsEdit(request.task) === false)
      throw new ActionRejectedError("Замена запроса для этой беседы не включена. Правка осталась в VK.");
    const prepared = taskInput(request);
    const task = await this.pairedCatalogTask(request.task).catch(rejectUnavailableEditRead);
    const link = companions?.forInput(task);
    if (link?.edits) {
      return link.edits.replace(request, prepared.text, () => {
        if (this.live?.companions?.forTask(task) !== link)
          throw new ActionRejectedError("Подключение к задаче изменилось. Замена не отправлена.");
      });
    }
    // Discovery can fail even when ordinary messages work via Companion.
    // Only a failure before BOTH native writes can safely release the VK edit.
    let writeAttempted = false;
    let interrupted = false;
    return this.follow(task, async (subscription, client) => {
      const owner = subscription.owner!;
      if (task.rolloutPath && (!subscription.task.rolloutPath || !sameRolloutSource(task.rolloutPath, subscription.task.rolloutPath)))
        throw new ActionRejectedError("Источник задачи изменился. Замена запроса остановлена.");
      const prefix = turnsFromState(subscription.current!).slice(0, -1).map(turn => turn.turnId);
      const sameHistory = (turns: IpcObject[]) => turns.length === prefix.length + 1
        && prefix.every((id, i) => turns[i]?.turnId === id);
      const currentTarget = () => {
        const state = subscription.current;
        if (!state || subscription.failure || subscription.owner !== owner)
          throw new ActionRejectedError("Потеряно подтверждение владельца чата. Замена запроса остановлена.");
        if (state.resumeState !== undefined && state.resumeState !== "resumed" || Array.isArray(state.requests) && state.requests.length)
          throw new ActionRejectedError("Чат ещё загружается или ждёт подтверждения. Замена запроса остановлена.");
        if (hasPendingInput(state))
          throw new ActionRejectedError("В Desktop уже отправляется новый запрос. Правка осталась только в VK.");
        const turns = turnsFromState(state);
        const latest = turns.at(-1);
        if (!sameHistory(turns) || !latest || latest.turnId !== request.expectedTurnId) {
          if (interrupted)
            throw new UncertainActionError("Запрос остановки принят, но это уже не последний запрос задачи. Замена не отправлена. Проверь историю в Codex.");
          throw new ActionRejectedError("Это уже не последний запрос задачи. Замена не отправлена.");
        }
        if (!standaloneInput(latest, request.expectedOperationId))
          throw new ActionRejectedError("В ходе есть уточнение или не совпадает исходный запрос. Замена не отправлена.");
        if (!["inProgress", "completed", "failed", "interrupted"].includes(String(latest.status)))
          throw new ActionRejectedError("Состояние последнего хода не позволяет безопасно заменить запрос.");
        return latest;
      };
      // The broker can keep the follow socket alive while the renderer that
      // owns the task changes. Re-discover it before each write on this socket.
      const verifyEditOwner = async (afterStop: boolean) => {
        try { await subscription.verifyOwner(); }
        catch {
          throw new ActionRejectedError(afterStop
            ? "После запроса остановки не удалось подтвердить владельца чата. Замена не отправлена."
            : "Не удалось подтвердить владельца чата. Исходный ход не изменён.");
        }
      };
      await verifyEditOwner(false);
      let assertDestination = await request.beforeSend?.();
      assertDestination?.();
      const latest = currentTarget();
      const needsStop = latest.status === "inProgress";
      if (needsStop) {
        const active = activeTurnsFromState(subscription.current!);
        if (active.length !== 1 || active[0]?.turnId !== request.expectedTurnId)
          throw new ActionRejectedError("Не удалось подтвердить единственный активный ход. Замена не отправлена.");
        // Keep the original subscription for both writes. A successful stop
        // acknowledgement alone does not mean the owner has settled the turn.
        writeAttempted = true;
        try { await this.interruptOwner(task, client, owner, request.expectedTurnId); }
        catch (error) {
          if (error instanceof DesktopRequestRejectedError && error.reason === "request-version-mismatch")
            throw new ActionRejectedError("Эта версия Codex не поддерживает адресную остановку хода. Правка осталась только в VK.");
          throw error;
        }
        interrupted = true;
        const stopDeadline = Date.now() + 3_000;
        while (currentTarget().status === "inProgress" && Date.now() < stopDeadline)
          await new Promise(resolve => setTimeout(resolve, 50));
        await verifyEditOwner(true);
        assertDestination = await request.beforeSend?.();
        assertDestination?.();
      }
      const settled = currentTarget();
      if (settled.status === "inProgress" || summarizeTurnState(subscription.current!).progress !== "none"
        || isObject(subscription.current!.threadRuntimeStatus) && subscription.current!.threadRuntimeStatus.type === "active")
        throw new ActionRejectedError("Остановка исходного хода не подтверждена. Замена не отправлена.");
      let reply: IpcObject;
      try {
        writeAttempted = true;
        reply = await client.request("thread-follower-edit-last-user-turn", 1, {
          conversationId: task.threadId,
          turnId: request.expectedTurnId,
          message: prepared.text,
        }, { targetClientId: owner, timeoutMs: 30_000, mutating: true });
      } catch (error) {
        if (error instanceof DesktopRequestRejectedError && error.reason === "request-version-mismatch")
          throw new ActionRejectedError(needsStop && settled.status === "interrupted"
            ? "Исходный ход остановлен. Эта версия Codex не поддерживает замену запроса через VK. Измени запрос в приложении."
            : "Эта версия Codex не поддерживает замену запроса через VK. Измени запрос в приложении.");
        throw error;
      }
      if (!isObject(reply.result) || reply.result.ok !== true) throw new UncertainActionError();

      // v1 returns only an ACK. A new last turn could be a manual Desktop
      // submission. Only accept the exact replacement in the same position.
      const readReplacement = () => {
        if (!subscription.current || subscription.failure || subscription.owner !== owner || hasPendingInput(subscription.current)) return null;
        const turns = turnsFromState(subscription.current);
        const replacement = turns.at(-1);
        if (replacement && typeof replacement.turnId === "string" && replacement.turnId
          && replacement.turnId !== request.expectedTurnId && !prefix.includes(replacement.turnId)) {
          if (!sameHistory(turns)) return null;
          const params = isObject(replacement.params) ? replacement.params : null;
          const operationId = params?.clientUserMessageId;
          if (typeof operationId === "string" && operationId && params?.input) {
            if (operationId === request.expectedOperationId || !standaloneInput(replacement, operationId, prepared.text)) return null;
            return { turnId: replacement.turnId, operationId };
          }
        }
        return undefined; // Still waiting for the replacement snapshot.
      };
      const deadline = Date.now() + 3_000;
      do {
        const observed = readReplacement();
        if (observed === null) break;
        if (observed) {
          // A lost owner after the edit means an unknown outcome, never a
          // rejection that would make this VK request eligible for replay.
          try { await subscription.verifyOwner(); } catch { break; }
          const current = readReplacement();
          if (current?.turnId === observed.turnId && current.operationId === observed.operationId) return current;
          break;
        }
        await new Promise(resolve => setTimeout(resolve, 50));
      } while (Date.now() < deadline);
      return { turnId: null, operationId: null };
    }).catch(error => {
      // A successful interrupt is already an effect. A later precondition
      // failure must not restore a replayable edit in the bridge journal.
      if (interrupted && (error instanceof ActionRejectedError || error instanceof TaskNotOpenError))
        throw new UncertainActionError("Запрос остановки принят. Замена хода не подтверждена. Проверь историю в Codex. Повтора из VK не будет.");
      if (writeAttempted) throw error;
      return rejectUnavailableEditRead(error);
    });
  }

  compatibility(): DesktopCompatibility { return this.compatibilityState; }

  async checkCompatibility(): Promise<DesktopCompatibility> {
    if (this.live?.companions) {
      const clients = await this.live.companions.probeClients();
      const unavailable = clients.filter(client => !client.ready).map(client => client.client);
      this.compatibilityState = clients.length && !unavailable.length
        ? { state: "ok", message: "VKodex-Codex v1 подтвердил подключение к выбранным клиентам." }
        : { state: "unverified", message: `Проверь запуск VKodex-Codex и открой разрешённый чат в ${unavailable.join(", ") || "приложении"}.` };
      return this.compatibilityState;
    }
    this.compatibilityState = { state: "checking", message: "Проверяю подключение и совместимость live stream Codex (v11, v13)." };
    const probe = this.createClient();
    try { await probe.connect(); }
    catch {
      // A failed initialize does not establish a protocol incompatibility.
      // Keep native commands gated by their own fresh connection, not by a
      // stale health sample that could block them after the pipe recovers.
      this.compatibilityState = { state: "unverified", message: "Named pipe Codex не принял initialize; доступность временно не подтверждена." };
      return this.compatibilityState;
    } finally { probe.close(); }
    let versionFailure = false;
    let tasks: readonly TaskRef[];
    try { tasks = (await this.listTasks()).slice(0, 3); }
    catch {
      this.compatibilityState = { state: "unverified", message: "Named pipe работает, но каталог задач недоступен для проверки live stream Codex." };
      return this.compatibilityState;
    }
    for (const task of tasks) {
      const client = this.createClient(); const subscription = new TaskSubscription(client, task, () => {}, () => {}, false);
      try {
        await subscription.start(1_500);
        this.compatibilityState = { state: "ok", message: "Live stream Codex подтверждён открытой задачей; поддерживаются v11 и v13." };
        return this.compatibilityState;
      } catch (error) {
        if (error instanceof DesktopUnavailableError && /Версия событий/u.test(error.message)) versionFailure = true;
      } finally { subscription.close(); client.close(); }
      if (versionFailure) break;
    }
    this.compatibilityState = versionFailure
      ? { state: "failed", message: "Версия live stream Codex несовместима с поддерживаемыми v11 и v13; изменяющие live-команды заблокированы до обновления VKodex." }
      : { state: "unverified", message: "Named pipe работает, но среди последних задач нет открытой для проверки live stream Codex." };
    return this.compatibilityState;
  }
}
