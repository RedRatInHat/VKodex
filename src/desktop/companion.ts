import { realpathSync } from "node:fs";
import type { CodexSourceConfig } from "../bridge/config.js";
import {
  ActionRejectedError,
  TaskNotOpenError,
  UncertainActionError,
  taskKey,
  type SubmitTaskRequest, type TaskSendGate,
  type TaskRef,
} from "../core/codex-tasks.js";
import { comparablePath } from "../core/paths.js";
import { asyncQuestionReply, pendingAsyncQuestions, type CodexQuestions } from "../core/codex-questions.js";
import { isObject } from "./ipc-client.js";
import type { TaskStateStream, TaskStateTransport } from "../core/task-state.js";
import { AppServerRejectedError, AppServerUnavailableError, type AppServerRpc } from "../codex/app-server-connection.js";
import { createAppServerWebSocketConnection } from "../codex/app-server-websocket-connection.js";
import { AppServerTaskExecutor } from "../codex/app-server-task-executor.js";
import { activeAppServerTurn, AppServerStartGate, AppServerTaskStateTransport } from "../codex/app-server-task-state.js";

import { readCompanionProfile, validateProfile, validThreadId, type CompanionProfile } from "./companion-profile.js";
import { openBindingReader, type CheckControl } from "./companion-bindings.js";
import { CompanionGoals } from "./companion-goals.js";
import { CompanionEdits } from "./companion-edits.js";
export { readCompanionProfile, validateProfile, type CompanionProfile } from "./companion-profile.js";

// Every post-initialize RPC has a private namespace. A stock App Server must
// reject it, especially thread/resume, which could otherwise acquire a writer.
export function companionRpc(profile: CompanionProfile, threadId?: string): AppServerRpc {
  const wire = createAppServerWebSocketConnection(
    `ws://127.0.0.1:${profile.port}`,
    profile.token,
    15_000,
    undefined,
    true,
  );
  return {
    start: () => wire.start(),
    currentInitializedSession: () => wire.currentInitializedSession(),
    request: (method, params, options) => wire.request("vkodex/v1/" + method, params, options),
    onNotification: (listener) => wire.onNotification(event => {
      if (!threadId || event.params.threadId === threadId) listener(event);
    }),
    onDisconnect: (listener) => wire.onDisconnect(listener),
    onServerRequest: (handler) => wire.onServerRequest(handler),
    close: () => wire.close(),
  };
}

interface LoadedThread {
  active: boolean;
  model?: string;
  reasoningEffort?: string;
  generation: number | undefined;
}

class Link {
  readonly executor: AppServerTaskExecutor;
  readonly states: AppServerTaskStateTransport;
  readonly goals: CompanionGoals;
  readonly edits: CompanionEdits | undefined;

  constructor(
    readonly client: string,
    private readonly rpc: AppServerRpc,
    startGate: AppServerStartGate,
    private readonly allowModelSelection: boolean,
    allowGoalResume: boolean,
    allowLastTextEdit: boolean,
    checkControl?: CheckControl,
  ) {
    this.goals = new CompanionGoals(rpc, allowGoalResume, checkControl);
    this.edits = allowLastTextEdit ? new CompanionEdits(rpc, checkControl) : undefined;
    // Companion v1 accepts exactly one text item. The primary runs on the
    // same machine and can open the files already staged in the VK inbox.
    this.executor = new AppServerTaskExecutor(rpc, "paths");
    this.states = new AppServerTaskStateTransport(
      rpc,
      () => [],
      (task, release) => this.executor.release(task, release),
      (task, result) => {
        this.executor.acceptResumedTask(task, result);
      },
      (task) => this.executor.resumeForStream(task),
      undefined,
      startGate,
    );
  }

  async submit(request: SubmitTaskRequest) {
    // Companion v1 only checks that turn/start finds an idle thread. A
    // manual turn could have started and finished since the recovery read.
    if (request.restartTurnId !== undefined)
      throw new ActionRejectedError("Автоматическое продолжение пропущено. Клиент не может проверить исходный ход при запуске. Проверь историю в Codex.");
    if (!request.text.trim() && !request.inputFiles?.length)
      throw new ActionRejectedError("Пришли текст или вложение для этой задачи.");
    if (request.text.length > 64_000)
      throw new ActionRejectedError("Текст запроса превышает 64 000 символов. Сократи его и отправь ещё раз.");
    return this.executor.submitWithReceipt(request);
  }

  /** Only a read on this allowlisted route can request foreground activation.
   * The v1 fork deliberately uses one denial for both missing ownership and
   * denied operations. Never infer write permission from that denial. */
  private async loaded(task: TaskRef, timeoutMs: number, expectedGeneration?: number): Promise<LoadedThread | null> {
    let ownerRequired = false;
    let generation: number | undefined;
    try {
      const { thread } = await this.rpc.request("thread/read", { threadId: task.threadId, includeTurns: false }, {
        timeoutMs,
        ...(expectedGeneration !== undefined ? { expectedGeneration } : {}),
        onResponseEnvelope: reply => {
          if ("result" in reply) generation = this.rpc.currentInitializedSession?.()?.generation;
          ownerRequired = "error" in reply && reply.error.code === -32600
            && reply.error.message === "VKodex requires a permitted operation and an active owner";
        },
      });
      const view = thread as { id?: string; status?: { type?: string }; model?: string; reasoningEffort?: string } | undefined;
      if (view?.id === task.threadId) {
        if (view.status?.type === "notLoaded") return null;
        if (view.status?.type === "idle" || view.status?.type === "active") {
          return { ...view, active: view.status.type === "active", generation: generation ?? this.rpc.currentInitializedSession?.()?.generation };
        }
      }
    } catch (error) {
      if (ownerRequired && error instanceof AppServerRejectedError && error.code === -32600
        && !error.reason && !error.requestMethod) return null;
    }
    throw new TaskNotOpenError(`Не удалось проверить задачу в ${this.client}. Проверь подключение VKodex-Codex. Команда не отправлена.`);
  }

  /** A restart check is strictly observational. It must not load a cold
   * thread, acquire a writer or infer a turn ID from the owner's status. */
  async restartProof(task: TaskRef, turnId: string): Promise<(() => boolean) | null> {
    const owner = await this.loaded(task, 5_000);
    if (!owner || owner.generation === undefined) return null;
    const generation = owner.generation;
    const current = () => this.rpc.currentInitializedSession?.()?.generation === generation;
    if (!current()) return null;
    const page = await this.rpc.request("thread/turns/list", {
      threadId: task.threadId, limit: 20, sortDirection: "desc", itemsView: "summary",
    }, { timeoutMs: 10_000, expectedGeneration: generation });
    if (!current() || !Array.isArray(page.data)) return null;
    const matches = page.data.filter((turn: unknown) => isObject(turn) && turn.id === turnId);
    if (matches.length !== 1) return null;
    const turn: unknown = matches[0];
    if (!isObject(turn)) return null;
    // A live head can be interrupted on this same connection while another
    // task is being checked. Only terminal evidence survives that interval.
    if (turn.status === "completed" || turn.status === "failed") return current;
    return null;
  }

  /** Read the owner's live turn only. Never open a cold thread to answer a card. */
  private async questionOwner(task: TaskRef) {
    const owner = await this.loaded(task, 5_000);
    if (!owner) throw new TaskNotOpenError("Открой задачу в Codex, чтобы проверить вопросы.");
    if (owner.active && this.rpc.currentInitializedSession && owner.generation === undefined)
      throw new ActionRejectedError("Потеряно подключение к Codex. Обнови /questions.");
    return owner;
  }

  private async readQuestions(task: TaskRef, generation: number | undefined) {
    const result = await this.rpc.request("thread/turns/list", {
      threadId: task.threadId, limit: 1, sortDirection: "desc", itemsView: "full",
    }, { timeoutMs: 45_000, ...(generation !== undefined ? { expectedGeneration: generation } : {}) });
    const turn: unknown = Array.isArray(result.data) ? result.data[0] : undefined;
    if (!isObject(turn) || typeof turn.id !== "string" || !turn.id || !Array.isArray(turn.items))
      throw new ActionRejectedError("Не удалось сверить текущий ход Codex. Обнови /questions.");
    return turn.status === "inProgress" ? pendingAsyncQuestions(turn.id, turn.items.filter(isObject)) : [];
  }

  async pendingQuestions(task: TaskRef): Promise<readonly CodexQuestions[]> {
    const owner = await this.questionOwner(task);
    return owner.active ? this.readQuestions(task, owner.generation) : [];
  }

  async answerQuestions(task: TaskRef, question: CodexQuestions, answers: Readonly<Record<string, string>>,
    operationId: string, beforeSend: TaskSendGate, assertCurrent: () => void): Promise<void> {
    if (question.kind !== "async") throw new ActionRejectedError("Подтверди действие в приложении Codex.");
    const { active, generation } = await this.questionOwner(task);
    if (!active) throw new ActionRejectedError("Ход уже завершён. Обнови /questions.");
    assertCurrent();
    const assertDestination = await beforeSend();
    const guard = () => {
      assertCurrent();
      assertDestination?.();
      if (generation !== undefined && this.rpc.currentInitializedSession?.()?.generation !== generation)
        throw new ActionRejectedError("Подключение к Codex изменилось. Обнови /questions.");
    };
    // Desktop may answer while VK checks membership. Read the live question
    // after that round trip. expectedTurnId alone cannot detect a closed card.
    guard();
    const questions = await this.readQuestions(task, generation).catch(() => {
      throw new ActionRejectedError("Не удалось сверить вопрос в Codex. Ответ не отправлен. Обнови /questions.");
    });
    guard();
    const matching = questions.filter(q => q.key === question.key);
    const current = matching.length === 1 ? matching[0] : undefined;
    if (!current || current.turnId !== question.turnId || current.fingerprint !== question.fingerprint)
      throw new ActionRejectedError("Вопрос уже закрыт или изменился в Codex. Обнови /questions.");
    if (Object.keys(answers).length !== current.questions.length || current.questions.some(q =>
      q.secret || typeof answers[q.id] !== "string" || !answers[q.id]!.trim() || answers[q.id]!.length > 16_000))
      throw new ActionRejectedError("Нужен непустой ответ на каждый вопрос (до 16000 символов).");
    const text = asyncQuestionReply(current.questions.map(q => ({ questionItemId: q.id, question: q.title, answer: answers[q.id]! })));
    if (text.length > 64_000) throw new ActionRejectedError("Ответ слишком длинный. Сократи его или ответь в Codex.");
    // Core errors after possible admission can use the same invalid-request
    // code as the native pre-admission duplicate guard. Never guess from code.
    let duplicate = false;
    try {
      const reply = await this.rpc.request("turn/steer", {
        threadId: task.threadId, expectedTurnId: current.turnId, clientUserMessageId: operationId,
        input: [{ type: "text", text, text_elements: [] }],
      }, { mutating: true, assertBeforeWrite: guard, ...(generation !== undefined ? { expectedGeneration: generation } : {}),
        onResponseEnvelope: envelope => {
          duplicate = "error" in envelope && envelope.error.code === -32600
            && envelope.error.message === "Question already answered or pending in another client" && envelope.error.data == null;
        },
      });
      if (reply.turnId !== current.turnId) throw new UncertainActionError();
    } catch (error) {
      if (error instanceof ActionRejectedError) throw error;
      if (duplicate && error instanceof AppServerRejectedError && error.code === -32600)
        throw new ActionRejectedError("На вопрос уже ответили или ответ передаётся. Обнови /questions.");
      throw new UncertainActionError();
    }
  }

  async prepare(task: TaskRef, launch: () => Promise<void>, assertCurrent: () => void,
    reveal: boolean, timeoutMs = 15_000): Promise<LoadedThread> {
    assertCurrent();
    const ready = await this.loaded(task, 5_000);
    assertCurrent();
    if (ready && !reveal) return ready;
    await launch();
    const deadline = performance.now() + timeoutMs;
    for (;;) {
      assertCurrent();
      const remaining = deadline - performance.now();
      if (remaining <= 0) throw new TaskNotOpenError(`${this.client} не подтвердил открытие этой задачи. Проверь каталог и привязку чата. Команда не отправлена.`);
      const current = await this.loaded(task, Math.min(5_000, Math.ceil(remaining)));
      if (current) {
        assertCurrent();
        return current;
      }
      await new Promise(resolve => setTimeout(resolve, Math.min(300, Math.max(0, deadline - performance.now()))));
    }
  }

  /** Settings belong to the primary. Never resume, retry a write, or fall back to another client. */
  async selectModel(task: TaskRef, model: string, effort: string, launch: () => Promise<void>,
    assertCurrent: () => void, timeoutMs?: number): Promise<void> {
    if (!this.allowModelSelection) {
      throw new ActionRejectedError("Для этой привязки не включена смена модели. Включи её при настройке VKodex-Codex.");
    }
    const { threadId } = task;
    const selected = (view: LoadedThread | null) => view?.model === model && view.reasoningEffort === effort;
    let current: LoadedThread;
    try {
      current = await this.prepare(task, launch, assertCurrent, false, timeoutMs);
    } catch (error) {
      if (error instanceof TaskNotOpenError) throw new ActionRejectedError(error.message + " Модель не менялась.");
      throw error;
    }
    assertCurrent();
    if (selected(current)) return;
    const { generation } = current;
    if (this.rpc.currentInitializedSession && generation === undefined)
      throw new ActionRejectedError("Подключение к владельцу потеряно до отправки настроек. Модель не менялась.");
    try {
      await this.rpc.request("thread/settings/update", { threadId, model, effort },
        { mutating: true, assertBeforeWrite: assertCurrent, ...(generation !== undefined ? { expectedGeneration: generation } : {}) });
    } catch (error) {
      if (error instanceof ActionRejectedError) throw error;
      if (error instanceof AppServerRejectedError)
        throw new ActionRejectedError(`${this.client} отклонил выбор модели. Проверь версию VKodex-Codex и доступность модели в этом клиенте.`);
      if (error instanceof AppServerUnavailableError)
        throw new ActionRejectedError("Подключение к владельцу потеряно до отправки настроек. Модель не менялась.");
      throw new UncertainActionError();
    }
    if (!selected(await this.loaded(task, 5_000, generation).catch(() => null))) throw new UncertainActionError();
  }

  async close(): Promise<void> {
    // Closing the socket rejects every pending RPC, including thread/unsubscribe.
    // Bound the wait so a stalled client cannot block bridge shutdown.
    await this.states.closeAndDrain(2_000);
    this.executor.close();
    await this.rpc.close();
  }
}

export type CompanionSource = Pick<CodexSourceConfig, "home" | "owner"> & { readonly id: string };
type Probe = { task: TaskRef; link: Link };
type DynamicRoute = {
  reader: ReturnType<typeof openBindingReader>;
  scopedEdit?: (threadId: string) => boolean;
  entries: Probe[];
  add: (id: string) => Link;
};

// A fixed list on a live binding source only narrows the eligible tasks.
// No discovery by title, workspace or thread ID alone.
export class CompanionRoutes {
  private readonly routes = new Map<string, Link>();
  private readonly probes: Probe[][] = [];
  private readonly clients: string[] = [];
  private readonly dynamic = new Map<string, DynamicRoute>();
  private readonly draining = new Set<Promise<void>>();
  private closed = false;

  constructor(
    profiles: readonly CompanionProfile[],
    sources: readonly CompanionSource[],
    connect: (profile: CompanionProfile, threadId: string) => AppServerRpc = companionRpc,
    database?: string,
  ) {
    const ports = new Set<number>();
    const tokens = new Set<string>();
    const home = (p: string) => {
      try {
        return comparablePath(realpathSync.native(p));
      } catch {
        // An unrelated, offline catalog must not disable a paired client.
        return undefined;
      }
    };
    const configured = profiles.map(profile => {
      validateProfile(profile);
      const target = home(profile.home);
      const matches = sources.filter((source) => target !== undefined && home(source.home) === target);
      const source = matches[0];
      if (!source || matches.length !== 1 || (source.owner ?? "client") !== "client")
        throw new Error("VKodex-Codex needs exactly one matching client-owned source");
      if (ports.has(profile.port) || tokens.has(profile.token))
        throw new Error("Duplicate VKodex-Codex port or credential");
      ports.add(profile.port);
      tokens.add(profile.token);
      return { source, profile };
    });
    for (const { profile, source } of configured) {
      if (profile.bindingSource && (!database || source.id !== profile.bindingSource.sourceId
        || configured.some(other => other.profile !== profile && other.source.id === source.id)))
        throw new Error("Live bindings require one matching VKodex database and client per source");
    }
    try {
      for (const { profile, source } of configured) {
        const startGate = new AppServerStartGate();
        const entries: Probe[] = [];
        this.probes.push(entries);
        this.clients.push(profile.client);
        const add = (threadId: string) => {
          const task = { hostId: "local", threadId, ...(source.id ? { sourceId: source.id } : {}) };
          if (this.routes.has(taskKey(task))) throw new Error("Multiple VKodex-Codex clients for the same task");
          const control = profile.bindingSource?.control;
          const selected = !control || control.threadId === threadId;
          // Re-check even cached links. A chat may move without losing ordinary message delivery.
          const checkControl: CheckControl | undefined = control && (target => {
            if (this.closed || this.routes.get(taskKey(task)) !== link || target.sourceId !== source.id
              || target.threadId !== threadId || !this.dynamic.get(source.id)?.reader.controls(threadId, target.bindingId))
              throw new ActionRejectedError("Привязка беседы изменилась. Проверь подключение VKodex.");
          });
          const link = new Link(profile.client, connect(profile, threadId), startGate,
            profile.allowModelSelection === true, selected && profile.allowGoalResume === true,
            selected && profile.allowLastTextEdit === true, checkControl);
          this.routes.set(taskKey(task), link);
          entries.push({ task, link });
          return link;
        };
        if (profile.bindingSource && database) {
          const reader = openBindingReader(profile.bindingSource, profile.home, database, profile.threads);
          const control = profile.bindingSource.control;
          const route = { reader, entries, add, ...(control && {
            scopedEdit: (id: string) => profile.allowLastTextEdit === true && reader.controls(id, control.bindingId),
          }) };
          this.dynamic.set(source.id, route);
          this.refresh(route);
        } else {
          for (const id of profile.threads) add(id);
        }
      }
    } catch (error) {
      void this.close();
      throw error;
    }
  }

  static fromFiles(raw: string | undefined, sources: readonly CompanionSource[], database?: string): CompanionRoutes | undefined {
    if (!raw?.trim()) return undefined;
    let files: unknown;
    try {
      files = JSON.parse(raw);
    } catch {
      throw new Error("VKODEX_COMPANION_FILES must be a JSON array");
    }
    if (
      !Array.isArray(files) ||
      files.length === 0 ||
      files.length > 16 ||
      files.some((p) => typeof p !== "string")
    )
      throw new Error("Invalid VKODEX_COMPANION_FILES");
    return new CompanionRoutes(files.map(readCompanionProfile), sources, companionRpc, database);
  }

  private remove(route: DynamicRoute, entry: Probe): void {
    this.routes.delete(taskKey(entry.task));
    route.entries.splice(route.entries.indexOf(entry), 1);
    const work = entry.link.close().catch(() => {});
    this.draining.add(work);
    void work.then(() => this.draining.delete(work));
  }

  private refresh(route: DynamicRoute): void {
    const ids = new Set(route.reader.list().filter(validThreadId));
    for (const entry of [...route.entries]) {
      if (!ids.delete(entry.task.threadId)) this.remove(route, entry);
    }
    for (const id of ids) route.add(id);
  }

  forTask(task: TaskRef): Link | undefined {
    if (this.closed) return undefined;
    const route = this.dynamic.get(task.sourceId ?? "");
    const link = this.routes.get(taskKey(task));
    if (!route || task.hostId !== "local") return link;
    if (validThreadId(task.threadId) && route.reader.contains(task.threadId)) return link ?? route.add(task.threadId);
    const stale = link && route.entries.find(entry => entry.link === link);
    if (stale) this.remove(route, stale);
    return undefined;
  }

  /** Losing a configured route must not turn a steer or an answer into
   * follower IPC, which has no server-side check of the expected turn ID. */
  forInput(task: TaskRef): Link | undefined {
    const link = this.forTask(task);
    if (link || task.hostId !== "local") return link;
    const scope = this.dynamic.get(task.sourceId ?? "");
    if (scope?.reader.allowed(task.threadId) || this.routes.has(taskKey(task)))
      throw new ActionRejectedError("Подключение Companion изменилось. Сообщение не отправлено. Проверь привязку в /menu.");
    return undefined;
  }

  /** A bound source can have a fixed list. Outside it, follower IPC can
   * start an explicit prompt but cannot enforce an expected turn or head. */
  assertFollowerTurnInputAllowed(task: TaskRef): void {
    if (task.hostId === "local" && this.dynamic.has(task.sourceId ?? ""))
      throw new ActionRejectedError("Чат вне списка Companion. Нельзя подтвердить нужный ход. Сообщение не отправлено. Продолжи в Desktop или VS Code.");
  }

  /** A control pin applies to the whole local source, including future tasks
   * outside a fixed list. A missing link is never a grant to use legacy IPC. */
  allowsEdit(task: TaskRef): boolean {
    const scoped = task.hostId === "local" && this.dynamic.get(task.sourceId ?? "")?.scopedEdit;
    return !scoped || (!this.closed && scoped(task.threadId));
  }

  async inspectRestartTurn(task: TaskRef, turnId: string): Promise<(() => boolean) | null> {
    const link = this.forTask(task);
    const proof = await link?.restartProof(task, turnId);
    return proof ? () => this.forTask(task) === link && proof() : null;
  }

  async probe(): Promise<boolean> {
    const clients = await this.probeClients();
    return clients.length > 0 && clients.every(client => client.ready);
  }

  async probeClients(): Promise<readonly { client: string; ready: boolean }[]> {
    // A client can evict the first tab without losing the other threads.
    // Read only, stop at one confirmed task per client and remember it.
    if (this.closed) return [];
    for (const route of this.dynamic.values()) this.refresh(route);
    return Promise.all(this.probes.map(async (entries, i) => {
      const client = this.clients[i]!;
      const deadline = performance.now() + 15_000;
      for (const entry of [...entries]) {
        if (performance.now() >= deadline) break;
        try {
          const result = await entry.link.executor.inspectTask(entry.task);
          if (result.status === "unavailable" || !entries.includes(entry)) continue;
          const index = entries.indexOf(entry);
          if (index > 0) entries.unshift(...entries.splice(index, 1));
          return { client, ready: true };
        } catch (error) {
          // A rejected read is task-specific. Do not dial every socket on outage.
          if (!(error instanceof ActionRejectedError)) break;
        }
      }
      return { client, ready: false };
    }));
  }

  observe(base: TaskStateTransport): TaskStateTransport {
    if (!base.readOnly) throw new Error("Expected a native observation transport");
    return {
      readOnly: true,
      subscribe: (task, onState, onError): TaskStateStream => {
        const link = this.forTask(task);
        if (!link) return base.subscribe(task, onState, onError);
        // The fork rejects cold resumes. The inner stream keeps its native
        // App Server event format for the existing observation projector.
        const stream = link.states.subscribe(task, (state, initial) => {
          const turn = activeAppServerTurn(state);
          const questions = turn && state.threadId === task.threadId ? pendingAsyncQuestions(turn.id, turn.items) : [];
          onState({ ...state, questions }, initial);
        }, onError);
        return {
          task,
          readOnly: true,
          start: (timeout) => stream.start(timeout),
          verifyOwner: (timeout) => stream.verifyOwner(timeout),
          diagnostic: () =>
            stream.diagnostic?.().kind === "app-server" ? { kind: "native-observer" } : { kind: "unknown" },
          close: () => stream.close(),
        };
      },
      close: () => {
        base.close();
        for (const link of this.routes.values()) link.states.close();
      },
    };
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    for (const route of this.dynamic.values()) route.reader.close();
    await Promise.allSettled([...this.draining, ...Array.from(this.routes.values(), link => link.close())]);
  }
}
