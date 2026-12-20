import { randomUUID } from "node:crypto";
import { InputBatcher } from "./input-batcher.js";
import type { IngressReceipt } from "./input-route.js";
import { ApplicationRegistry } from "./applications.js";
import { ActionRejectedError, ModelUnavailableForAccountError, DesktopUnavailableError, TaskNotOpenError, UncertainActionError, sameTask, type DesktopProject, type DesktopSource, type DesktopTask, type CodexTasks, type TaskRef } from "../core/codex-tasks.js";
import type { Binding, BridgeChat, BridgeHealthSnapshot, BridgeInput, Button, ManagerAction, NewTaskDraft, OwnerAccess, TaskListFilter, View } from "./contracts.js";
import { isSharedTaskCallback, isTaskMenuRequest, MENU_BUTTON, suggestionCallback, taskChatTitle, typedButton } from "./contracts.js";
import { TaskSuggestions } from "./suggestions.js";
import { AccessGate } from "./delivery.js";
import { BridgeStore, type EditableVkRequest } from "./store.js";
import { observedTerminal } from "./mirror.js";
import { TaskPanels } from "./panels.js";
import { VK_INTERACTIVE_TEXT_BUDGET } from "./interactive-view.js";
import { TaskFiles } from "./files.js";
import { systemLoadText } from "./system-load.js";
import { taskInput } from "../core/task-input.js";
import path from "node:path";
import os from "node:os";
import { comparablePath } from "../core/paths.js";
import { TaskQuestions } from "./questions.js";
import { diagnosticEvent, diagnosticError, diagnosticScope, diagnosticOperation, diagnosticHasOperation, diagnosticUpdate } from "./diagnostics.js";
import { repeaterInput } from "./repeater-input.js";
import { commandModel, commandPage, commandProject, commandSource } from "./command-selectors.js";

// Leave room for both page arrows, the two special scopes and refresh.
const PROJECT_PAGE_SIZE = 5;
const NEW_SOURCE_PAGE_SIZE = 7;
const NEW_PROJECT_PAGE_SIZE = 6;
const NEW_WORKSPACE_PAGE_SIZE = 5;

interface WorkspaceChoice { readonly workspace: string; readonly label: string; readonly updatedAt: number }

const sourcesHelp = "/sources, /projects [страница] — каталоги и ID проектов";
const buttonHelp = "Ответь /buttons на сообщение с кнопками, чтобы получить их текстовые команды.";
const unknownCommand = (help: string): string => `Команда не найдена.\n\n${help}`;

function shortTitle(title: string, maxLength: number): string {
  const text = title.replace(/\s+/gu, " ").trim() || "Без названия";
  return text.length > maxLength ? `${text.slice(0, maxLength - 1)}…` : text;
}

function codexTitleFromVk(value: string): string {
  let title = value.replace(/\s+/gu, " ").trim();
  if (title.startsWith("[VKodex]")) title = title.slice("[VKodex]".length).trim();
  if (!title || title.length > 120 || /[\x00-\x1f]/u.test(title)) {
    throw new ActionRejectedError("Название VK-беседы должно содержать от 1 до 120 символов.");
  }
  return title;
}

function enteredPath(text: string): string {
  const trimmed = text.trim();
  const unquoted = trimmed.length >= 2 && ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'")))
    ? trimmed.slice(1, -1).trim() : trimmed;
  if (!unquoted || unquoted.length > 1_000 || /[\x00-\x1f]/u.test(unquoted)
    || (!path.isAbsolute(unquoted) && !path.win32.isAbsolute(unquoted))) {
    throw new ActionRejectedError("Укажи абсолютный путь к рабочей папке, например D:\\Projects\\MyApp.");
  }
  return path.normalize(unquoted);
}

export interface TaskInputScope {
  readonly nativeQueue?: true;
  assertReady(): void;
  close(): void;
}
export type TaskInputMode = "prompt" | "queue" | "edit";
type PromptDeliveryMode = "send" | "queue" | "native-queue";

class ChangedInputRoute extends ActionRejectedError {}

export class TaskManager {
  private readonly inputBatcher: InputBatcher;
  private readonly activeInputs = new Set<string>();
  private readonly tails = new Map<string, Promise<void>>();
  readonly panels: TaskPanels;
  readonly questions: TaskQuestions;

  constructor(
    private readonly access: OwnerAccess,
    private readonly desktop: CodexTasks,
    private readonly chat: BridgeChat,
    private readonly store: BridgeStore,
    private readonly gate: AccessGate,
    private readonly files?: TaskFiles,
    healthCheck?: () => Promise<BridgeHealthSnapshot>,
    private readonly loadReport: () => Promise<string> = systemLoadText,
    private readonly projectlessRoot: string = path.join(os.tmpdir(), "VKodex", "workspaces"),
    beforeReveal?: (binding: Binding) => Promise<void>,
    private readonly watchdogMs = 45_000,
    private readonly beforeTaskInput?: (binding: Binding, mode: TaskInputMode) => Promise<TaskInputScope>,
    private readonly suggestions = new TaskSuggestions(store),
    private readonly applications = new ApplicationRegistry(),
  ) {
    this.inputBatcher = new InputBatcher(input => this.enqueueInput(input), input => {
      if (input.peerId === access.ownerId || [access.groupId, -access.groupId].includes(input.senderId)) return false;
      const binding = store.byPeer(input.peerId);
      return !!binding?.attached && !store.bindingRepeaterRoute(binding.id);
    }, 1500, 3000, store);
    this.panels = new TaskPanels(access, desktop, chat, store, gate, healthCheck, beforeReveal, suggestions, this.applications);
    this.questions = new TaskQuestions(desktop, store, gate, access.ownerId);
  }

  handle(input: BridgeInput, ingress?: IngressReceipt): Promise<void> {
    const managerPeer = input.peerId === this.access.ownerId;
    if (managerPeer && input.senderId !== this.access.ownerId) return Promise.resolve();
    if (!managerPeer && [this.access.groupId, -this.access.groupId].includes(input.senderId)) return Promise.resolve();
    const key = JSON.stringify([input.peerId, input.eventId]);
    if (this.activeInputs.has(key) || !this.store.receiveInput(input, Date.now(), ingress)) return Promise.resolve();
    input = this.store.originalInput(input);
    diagnosticEvent("input.received", { peerId: input.peerId, eventId: input.eventId });
    this.activeInputs.add(key);
    try {
      const direct = this.applications.route(input, managerPeer, this.store.inputReceipt(key)?.provider).kind !== "native";
      const work = direct ? this.enqueueInput(input) : this.inputBatcher.handle(input);
      return work.finally(() => this.activeInputs.delete(key));
    }
    catch (error) { this.activeInputs.delete(key); throw error; }
  }

  recoverInputs(): void { this.inputBatcher.restore(); this.replaySavedInputs(); }
  replaySavedInputs(): void {
    let inputs: readonly BridgeInput[];
    try {
      inputs = this.store.reserveReplayableInputs();
      if (this.store.getValue("inbound-recovery-error") !== null) this.store.setValue("inbound-recovery-error", null);
    } catch {
      this.store.setValue("inbound-recovery-error", { at: Date.now() });
      throw new Error("Durable VK input journal could not be replayed");
    }
    for (const input of inputs) void this.handle(input).catch(() => {});
  }

  private enqueueInput(input: BridgeInput): Promise<void> {
    let binding: Binding | null = null;
    let generation: number | undefined;
    try { binding = this.store.byPeer(input.peerId); generation = binding ? this.store.streamGeneration(binding.id) : undefined; }
    catch { /* Metadata for a trace must not alter durable input processing. */ }
    return diagnosticScope({ attemptId: randomUUID(), operationId: undefined,
      bindingId: binding?.id, threadId: binding?.threadId, sourceId: binding?.sourceId ?? "",
      streamGeneration: generation,
      peerId: input.peerId, eventId: input.eventId }, () => this.enqueueTracedInput(input));
  }

  private enqueueTracedInput(input: BridgeInput): Promise<void> {
    // Each VK conversation is ordered independently. A disconnected Codex task
    // must never hold the manager or another linked conversation behind it.
    // Model sampling is read-only. A slow preview must not hold up a real prompt or a stop.
    const previewAction = input.action ?? (input.senderId === this.access.ownerId ? typedButton(input.text) : undefined);
    const preview = input.conversationTitle === undefined && input.editOfMessageId === undefined
      && !input.hasAttachments && !input.attachments?.length
      && (!input.action && input.text.trim() === "/suggest" || suggestionCallback(previewAction)?.kind === "show");
    const lane = `${input.peerId}:${preview ? "preview" : "input"}`;
    const previous = this.tails.get(lane) ?? Promise.resolve();
    const queuedAt = performance.now();
    diagnosticEvent("input.queued", { mergedCount: input.mergedEventIds?.length ?? 0 });
    for (const eventId of input.mergedEventIds ?? []) diagnosticEvent("input.associated", { eventId });
    const work = previous.then(() => {
      diagnosticEvent("input.started", { queueWaitMs: performance.now() - queuedAt });
      const key = JSON.stringify([input.peerId, input.eventId]);
      const route = this.applications.route(input, input.peerId === this.access.ownerId, this.store.inputReceipt(key)?.provider);
      if (route.kind === "denied") {
        // Only this event belongs to the rejected author. Its part IDs are
        // not authority to settle other messages in the same conversation.
        this.store.atomic(() => {
          if (this.store.claimInput(key)) this.store.finishInput(key);
        });
        return;
      }
      const current = this.store.currentInput(input);
      if (!current || route.kind === "declined") {
        const ids = [key, ...(input.mergedEventIds ?? []).map(event => JSON.stringify([input.peerId, event]))];
        this.store.atomic(() => {
          if (!this.store.claimInput(key)) return;
          this.store.finishInputs(ids);
          if (this.store.reportInactive(input, key, this.access)) {
            const reason = current && route.kind === "declined" ? route.reason : undefined;
            this.reply(input, { text: reason ?? "Назначение недоступно или изменилось. Сообщение не отправлено." });
          }
        });
        return;
      }
      if (route.kind === "connected") return this.applications.dispatch(route, input, key);
      return this.watch(input);
    });
    const settled = work.catch(() => {});
    this.tails.set(lane, settled);
    void settled.finally(() => { if (this.tails.get(lane) === settled) this.tails.delete(lane); });
    return work;
  }

  async idle(): Promise<void> { await this.inputBatcher.idle(); await Promise.all([...this.tails.values()]); }

  private async watch(input: BridgeInput): Promise<void> {
    const timer = setTimeout(() => {
      const inboxKey = JSON.stringify([input.peerId, input.eventId]);
      if (this.store.inputSettled(inboxKey)) return;
      diagnosticEvent("input.watchdog", { outcome: "pending" });
      const binding = this.store.byPeer(input.peerId);
      this.store.enqueue(`watchdog:${input.peerId}:${input.eventId}`, input.peerId, {
        text: "Запрос всё ещё обрабатывается. Не отправляй его повторно: VKodex продолжает ждать подтверждения Codex и пришлёт итог отдельно. Остальные беседы продолжают работать.",
      }, binding?.id ?? null);
    }, this.watchdogMs);
    timer.unref();
    // The watchdog reports latency but cannot cancel a mutation. Retain this
    // peer's lock until dispatch settles; other peers keep their own queues.
    try { await this.dispatch(input); }
    finally { clearTimeout(timer); diagnosticEvent("input.finished", { outcome: "finished" }); }
  }

  private reply(input: BridgeInput, view: View): void {
    this.store.enqueue(`reply:${input.peerId}:${input.eventId}`, this.access.ownerId, view.buttons ? view : { ...view, buttons: [MENU_BUTTON] });
  }

  private inactiveInput(input: BridgeInput, binding: Binding | null): void {
    const text = binding
      ? `Новое сообщение в беседе задачи «${shortTitle(binding.title, 200)}» не отправлено: трансляция отключена. Нажми «Подключить снова» в менеджере, затем повтори сообщение.`
      : "Сообщение пришло из VK-беседы, которая не связана с задачей Codex. Открой список задач в менеджере и подключи нужную задачу; затем повтори сообщение в созданной для неё беседе.";
    const buttons = binding
      ? [this.button("Подключить снова", { type: "resume", bindingId: binding.id })]
      : [this.button("Открыть список задач", { type: "browseProjects", page: 0 })];
    this.store.enqueue(`inactive-input:${input.peerId}:${input.eventId}`, this.access.ownerId, { text, buttons });
  }

  private assertInputRoute(input: BridgeInput): void {
    if (input.peerId !== this.access.ownerId && !this.store.currentInput(input))
      throw new ChangedInputRoute("Привязка задачи изменилась. Действие отменено. Проверь /menu.");
  }

  private async dispatch(input: BridgeInput): Promise<void> {
    const managerPeer = input.peerId === this.access.ownerId;
    const text = input.text.trim();
    const queuePrefix = !input.action && !managerPeer ? /^\/queue(?:\s+|$)/u.exec(text)?.[0] : undefined;
    // The private manager remains owner-only. A linked task conversation is a
    // shared prompt surface: every inbound message not sent by the community
    // itself is accepted, regardless of its VK user ID.
    if (managerPeer && input.senderId !== this.access.ownerId) return;
    if (!managerPeer && [this.access.groupId, -this.access.groupId].includes(input.senderId)) return;
    const inboxKey = JSON.stringify([input.peerId, input.eventId]);
    if (!this.store.claimInput(inboxKey)) return;
    const mergedKeys = (input.mergedEventIds ?? []).map(id => JSON.stringify([input.peerId, id]));
    for (const key of mergedKeys) this.store.claimInput(key);
    const finish = (uncertain = false) => this.store.finishInputs([inboxKey, ...mergedKeys], uncertain);
    let panelAction = false;
    let taskInputScope: TaskInputScope | undefined;
    let preparedTask: { binding: Binding; generation: number } | undefined;
    let preparationRefused = false;
    const assertInputReady = (): void => {
      this.assertInputRoute(input);
      if (preparedTask) {
        const current = this.store.byPeer(input.peerId);
        if (!current?.attached || current.id !== preparedTask.binding.id || !sameTask(current, preparedTask.binding)
          || this.store.streamGeneration(current.id) !== preparedTask.generation) {
          throw new ActionRejectedError("Привязка задачи изменилась во время подготовки. Сообщение не отправлено; проверь /menu и повтори запрос.");
        }
      }
      try { taskInputScope?.assertReady(); }
      catch (error) { preparationRefused = true; diagnosticEvent("input.prepare", { stage: "verify", outcome: "failure", ...diagnosticError(error) }); throw error; }
    };
    const handleTask = (): Promise<void> => {
      assertInputReady();
      return this.handleTask(input, queuePrefix, assertInputReady, taskInputScope?.nativeQueue === true);
    };
    try {
      // A saved callback may expire while queued or during a restart. Settle
      // the inbox entry even when it no longer authorizes a shared action.
      if (input.action && input.senderId !== this.access.ownerId && !isSharedTaskCallback(input, this.store)) { finish(); return; }
      if (managerPeer && input.editOfMessageId !== undefined) { finish(); return; }
      if (!managerPeer) {
        let binding = this.store.byPeer(input.peerId);
        if (!binding) { this.inactiveInput(input, null); finish(); return; }
        if (binding.paused) {
          await this.gate.clearLegacyPause(input.peerId, binding.id);
          this.assertInputRoute(input);
          binding = this.store.byPeer(input.peerId)!;
        } else if (!binding.attached) {
          this.inactiveInput(input, binding); finish(); return;
        }
        if (!await this.gate.check(input.peerId)) { finish(); return; }
        this.assertInputRoute(input);
        this.assertRepeaterTextInput(binding, input);
        // An edit belongs only to its original prompt. Never feed an edited
        // message to a pending panel, question, callback or slash command.
        const edit = input.editOfMessageId !== undefined ? this.editTarget(input, binding, text) : undefined;
        if (input.editOfMessageId !== undefined && !edit) { finish(); return; }
        const buttonCode = input.senderId === this.access.ownerId ? typedButton(text) : undefined;
        const suggestion = suggestionCallback(input.action ?? buttonCode);
        const suggestionInput = input.conversationTitle === undefined && input.editOfMessageId === undefined
          && (suggestion || !input.action && text === "/suggest");
        if (suggestionInput) {
          if (input.senderId !== this.access.ownerId && this.store.bindingRepeaterRoute(binding.id))
            throw new ActionRejectedError("Пересылка доступна только владельцу.");
          if (input.hasAttachments || input.attachments?.length) throw new ActionRejectedError("Пришли /suggest отдельным сообщением.");
          if (suggestion?.kind !== "send") {
            await this.suggestions.preview(binding, input, suggestion?.id);
            finish(); return;
          }
          if (this.store.transferBlocksInput(binding.id)) throw new ActionRejectedError("Задача переносится. Дождись завершения переноса.");
          await this.suggestions.verifyGeneratedTurn(binding, suggestion.id);
          this.assertInputRoute(input);
        }
        try { diagnosticUpdate({ bindingId: binding.id, threadId: binding.threadId, sourceId: binding.sourceId ?? "",
          streamGeneration: this.store.streamGeneration(binding.id) }); } catch { /* trace metadata only */ }
        // Local/help/recovery commands must remain usable when the owner is
        // unavailable. Only prompt-bearing input requires an observed writer.
        const confirmSuggestion = !!suggestionInput && suggestion?.kind === "send";
        const needsTaskInput = confirmSuggestion || !isTaskMenuRequest(input) && text !== "/questions" && !input.action && input.conversationTitle === undefined
          && (input.editOfMessageId !== undefined || !!input.attachments?.length
            || input.senderId !== this.access.ownerId || !text.startsWith("/") || queuePrefix !== undefined);
        if (needsTaskInput && this.beforeTaskInput) {
          preparedTask = { binding, generation: this.store.streamGeneration(binding.id) };
          diagnosticEvent("input.prepare", { stage: "prepare", outcome: "start" });
          const started = performance.now();
          try {
            const explicitQueue = !confirmSuggestion && queuePrefix !== undefined && input.editOfMessageId === undefined;
            taskInputScope = await this.beforeTaskInput(binding, edit ? "edit" : explicitQueue ? "queue" : "prompt");
            diagnosticEvent("input.prepare", { stage: "prepare", outcome: "success", elapsedMs: performance.now() - started });
          } catch (error) {
            preparationRefused = true;
            diagnosticEvent("input.prepare", { stage: "prepare", outcome: "failure", elapsedMs: performance.now() - started,
              ...diagnosticError(error) });
            throw error;
          }
          this.assertInputRoute(input);
        }
        if (edit) {
          assertInputReady();
          const confirmed = await this.handleTaskEdit(input, binding, text, edit, assertInputReady);
          finish(!confirmed); return;
        }
        if (confirmSuggestion) {
          assertInputReady();
          const current = this.suggestions.require(binding, suggestion.id);
          await this.submitPrompt(binding, input, current.text, "send", assertInputReady, suggestion.id);
          finish(); return;
        }
      }
      if (!managerPeer && input.conversationTitle !== undefined) {
        // A native VK title edit is an explicit owner action. Group members
        // may send prompts, but must never be able to rename a Codex task.
        if (input.senderId !== this.access.ownerId) { finish(); return; }
        const binding = this.store.byPeer(input.peerId);
        if (!binding?.attached || binding.peerId === null) { finish(); return; }
        const title = codexTitleFromVk(input.conversationTitle);
        if (title === binding.title) { finish(); return; }
        const generation = this.store.streamGeneration(binding.id);
        const result = await this.desktop.renameTask(binding, title);
        const renamed = (await this.desktop.listTasks()).find(task => sameTask(task, binding));
        if (!renamed || renamed.title !== title) throw new UncertainActionError();
        const current = this.store.byPeer(input.peerId);
        if (!current || current.id !== binding.id || !current.attached || this.store.streamGeneration(binding.id) !== generation) {
          throw new ActionRejectedError("Название Codex сохранено, но VK-беседа больше не подключена.");
        }
        this.store.ensureBinding(renamed);
        this.store.setValue(`rename:${binding.id}`, {
          title,
          liveTitleUpdated: result.liveTitleUpdated,
          vkTitleUpdated: true,
          origin: "vk",
          attempts: 0,
          retryAt: 0,
        });
        finish(); return;
      }
      const incomingId = /^message:(\d+)$/u.exec(input.eventId);
      if (incomingId) this.store.observePeerMessage(input.peerId, Number(incomingId[1]));
      if (input.hasAttachments && input.editOfMessageId === undefined) throw new ActionRejectedError(input.attachmentError ?? "Не удалось обработать вложения. Сообщение не отправлено; пришли фотографию или документ.");
      if (!input.action && input.senderId === this.access.ownerId && input.editOfMessageId === undefined) {
        if (/^\/buttons?(?:\s|$)/u.test(text)) {
          if (input.attachments?.length) throw new ActionRejectedError("Команду нельзя отправить вместе с вложением.");
          if (text === "/buttons") {
            this.describeButtons(input);
            finish(); return;
          }
          const token = typedButton(text);
          if (!token || (token !== MENU_BUTTON.action && !/^[a-f0-9-]{36}$/u.test(token)))
            throw new ActionRejectedError("Формат: /button <код>. Ответь /buttons на сообщение с кнопками, чтобы получить коды.");
          input = { ...input, action: token };
        }
      }
      if (!managerPeer && input.senderId !== this.access.ownerId && isTaskMenuRequest(input)) {
        await this.panels.sharedMenu(input);
        finish(); return;
      }
      if (!managerPeer && !input.action && queuePrefix === undefined && await this.questions.text(input)) { finish(); return; }
      this.assertInputRoute(input);
      if (input.attachments?.length) {
        if (managerPeer) throw new ActionRejectedError("Менеджер VKodex не принимает вложения. Если у задачи нет VK-беседы, сначала подключи её через список задач.");
        if (input.action || (text.startsWith("/") && queuePrefix === undefined)) throw new ActionRejectedError("Команду или кнопку нельзя отправить вместе с вложением. Для запроса с файлом используй /queue или пришли файл без команды.");
        if (!this.files) throw new ActionRejectedError("Передача вложений сейчас не настроена в VKodex. Сообщение не отправлено.");
      }
      if (input.action) {
        // This read-only shortcut always opens the current peer's menu, even
        // after older panel tokens expire. Manager ownership was checked above.
        if (input.action === MENU_BUTTON.action) {
          await this.panels.text({ ...input, text: "/menu" });
          finish(); return;
        }
        const action = this.store.scopedAction(input.action, input.peerId, managerPeer);
        if (!action) throw new ActionRejectedError("Кнопка устарела или относится к другой беседе. Открой /menu заново.");
        if (action.type === "question") await this.questions.action(input, action);
        else if (action.type === "panel") { panelAction = true; await this.panels.action(input, action); }
        else if (managerPeer) await this.handleAction(input, action);
        else throw new ActionRejectedError("Эта кнопка доступна только в менеджере.");
      } else if (!managerPeer && input.senderId !== this.access.ownerId) {
        await handleTask();
      } else if (input.attachments?.length || !await this.panels.text(input)) {
        if (managerPeer) await this.handleManager(input);
        else await handleTask();
      }
      finish();
    } catch (error) {
      if (!diagnosticHasOperation()) diagnosticEvent("input.result", { outcome: preparationRefused ? "not-dispatched"
        : error instanceof ActionRejectedError ? "rejected" : "unknown",
        ...(preparationRefused ? { dispatched: false } : {}), ...diagnosticError(error) });
      // A missing task owner is a confirmed pre-dispatch rejection, not an
      // ambiguous mutation. Keep the durable inbox retry-safe without asking
      // health reconciliation to search for an input that was never sent.
      finish(!(error instanceof ActionRejectedError || error instanceof TaskNotOpenError));
      if (panelAction) this.panels.failure(input.peerId, error);
      const view = { text: input.editOfMessageId !== undefined && error instanceof TaskNotOpenError
        ? "Для замены запроса нет активного подключения к открытому чату Desktop. Правка осталась только в VK."
        : error instanceof ActionRejectedError || error instanceof DesktopUnavailableError || error instanceof UncertainActionError
        ? error.message : "Операция не завершена. Проверь подключение к Codex; автоматического повтора команды не будет.",
        ...(error instanceof TaskNotOpenError ? { buttons: [MENU_BUTTON] } : {}) };
      if (managerPeer || error instanceof ChangedInputRoute) this.reply(input, view);
      else {
        const binding = this.store.byPeer(input.peerId);
        if (binding?.attached) this.store.enqueue(`reply:${input.peerId}:${input.eventId}`, input.peerId, view, binding.id);
      }
    } finally { taskInputScope?.close(); }
  }

  private describeButtons(input: BridgeInput): void {
    if (!input.replyToMessageId) throw new ActionRejectedError("Отправь /buttons ответом на сообщение VKodex с кнопками.");
    const binding = this.store.byPeer(input.peerId);
    const available = binding ? this.suggestions.availableId(binding) : undefined;
    const keyboard = this.store.deliveredKeyboard(input.peerId, input.replyToMessageId);
    const buttons = keyboard?.buttons.filter(({ action }) => {
      if (keyboard.provider !== undefined) return this.applications.availableAction(input, action, keyboard.provider);
      return action === MENU_BUTTON.action || this.applications.availableAction(input, action) ||
        (available && suggestionCallback(action)?.id === available) ||
        this.store.scopedAction(action, input.peerId, input.peerId === this.access.ownerId);
    }) ?? [];
    if (!buttons.length) throw new ActionRejectedError("Нет доступных кнопок. Открой или дождись обновления нужного меню.");
    this.store.enqueue(`button-commands:${input.peerId}:${input.eventId}`, input.peerId,
      { text: buttons.map(button => `${button.label}\n/button ${button.action}`).join("\n\n"), silent: true }, binding?.id ?? null);
  }

  private managerHelp(unknown = false): string {
    const options = this.panels.managerOptions;
    const lines = [
      "VKodex · команды менеджера", "",
      "/menu, /start, /status — меню и состояние моста",
      "/help — эта справка",
      options.health ? "/health — полная проверка моста" : "/health — последнее известное состояние моста",
      "/load, /pc — текущая нагрузка компьютера",
      ...(options.limits ? ["/limits — лимиты аккаунта Codex"] : []),
      "/list — задачи по проектам",
      "/list <projects|all|none|ID проекта> [страница]",
      sourcesHelp,
      "/attach <ID задачи> [каталог] — получить ссылку на VK-беседу",
      "/resume <ID задачи> [каталог], /detach <ID задачи> [каталог] — включить или отключить трансляцию",
    ];
    if (options.create) lines.push("/new — создать новую задачу",
      "/new <каталог> <ID проекта|none> <local|worktree> <модель> <уровень> — затем название и промпт с новой строки");
    lines.push("/cancel — отменить мастер создания", "", buttonHelp);
    const entries = this.applications.entries;
    if (entries.length) lines.push("/apps [страница] — приложения и команды");
    const base = unknown ? unknownCommand(lines.join("\n")) : lines.join("\n");
    const full = [base, ...entries.map(entry => entry.help)].join("\n");
    return full.length <= VK_INTERACTIVE_TEXT_BUDGET ? full : base;
  }

  private taskHelp(binding: Binding): string {
    const repeater = this.store.bindingRepeaterRoute(binding.id);
    const lines = ["VKodex · команды задачи", "", ...this.panels.taskCommands(binding),
      "/help — эта справка", "/suggest — получить подсказку для следующего сообщения"];
    if (this.files) lines.push("/files — проверить готовые исходящие файлы",
      "/files unknown [страница] — показать неподтверждённые загрузки документов",
      "/files verify <операция> <ключ файла> <doc...> — сверить документ VK без повторной загрузки");
    else lines.push("/files — выдача файлов не настроена");
    lines.push(sourcesHelp);
    if (this.desktop.capabilities.interruptTurn) lines.push("/stop — остановить текущий ход");
    if (!repeater) lines.push(this.files ? "/queue <промпт> — добавить текст или вложения в очередь Codex"
      : "/queue <промпт> — добавить текст в очередь Codex");
    lines.push("/questions — показать открытые вопросы Codex и обновить кнопки",
      "/detach — отключить трансляцию, не останавливая задачу", buttonHelp, "");
    if (repeater) lines.push("Ретранслятор принимает только обычный текст.");
    else {
      lines.push(this.files ? "Обычный текст, фотографии и документы продолжают эту задачу." : "Обычный текст продолжает эту задачу.");
      if (this.desktop.capabilities.editLastUserTurn && this.desktop.editLastUserTurn)
        lines.push("Правка последнего сообщения VK заменяет отдельный ход. Уточнения внутри идущего хода не переписываются.");
    }
    return lines.join("\n");
  }

  private async handleManager(input: BridgeInput): Promise<void> {
    const text = input.text.trim();
    if (text === "/help") {
      this.reply(input, { text: this.managerHelp() });
      return;
    }
    if (["/load", "/pc"].includes(text)) { this.reply(input, { text: await this.loadReport() }); return; }
    if (["/start", "/list"].includes(text)) { await this.chooseProject(input, 0); return; }
    if (/^\/list\s/u.test(text)) {
      const match = /^\/list\s+(\S+)(?:\s+(\S+))?$/u.exec(text);
      if (!match) throw new ActionRejectedError("Формат: /list <projects|all|none|ID проекта> [страница].");
      const selector = match[1]!;
      const page = commandPage(match[2]);
      if (selector === "projects") await this.chooseProject(input, page);
      else if (selector === "all" || selector === "none") await this.list(input, page, { kind: selector === "all" ? "all" : "unassigned" }, true);
      else await this.list(input, page, { kind: "project", projectId: selector }, true);
      return;
    }
    const bindingCommand = /^\/(attach|resume|detach)(?:\s|$)/u.exec(text);
    if (bindingCommand) {
      await this.bindingCommand(input, bindingCommand[1]!, text);
      return;
    }
    if (text === "/new") { await this.newTask(input); return; }
    if (/^\/new\s/u.test(text)) { await this.newTaskFromCommand(input, text); return; }
    if (text === "/cancel") { this.cancel(input); return; }
    const draft = this.store.getDraft();
    // An absolute POSIX workspace path also starts with "/". Do not treat it
    // as an unknown manager command while the wizard is waiting for a path.
    if (text.startsWith("/") && !(draft?.stage === "workspace" && path.isAbsolute(text))) {
      this.reply(input, { text: this.managerHelp(true) });
      return;
    }
    if (draft?.stage === "workspace") {
      // Drafts created by the previous mobile-hostile wizard did not carry an
      // explicit manual marker. Treat their next non-path message as the title
      // of a new isolated projectless task so an upgrade can continue in place.
      if (draft.projectId === null && draft.automaticWorkspace !== false && text && !path.isAbsolute(text) && !path.win32.isAbsolute(text)) {
        if (text.length > 120) throw new ActionRejectedError("Введи название задачи длиной от 1 до 120 символов.");
        this.store.saveDraft({ ...draft, stage: "prompt", title: text, workspace: this.automaticWorkspace(text, draft.id), automaticWorkspace: true, environment: "local" });
        this.reply(input, { text: "Теперь отправь стартовый промпт.", buttons: [this.button("Отмена", { type: "cancel" })] });
        return;
      }
      const workspace = enteredPath(text);
      const next = { ...draft, stage: "environment" as const, workspace };
      this.store.saveDraft(next);
      this.reply(input, this.environmentView(next));
      return;
    }
    if (draft?.stage === "title") {
      if (!text || text.length > 120) throw new ActionRejectedError("Введи название задачи длиной от 1 до 120 символов.");
      const workspace = draft.automaticWorkspace ? this.automaticWorkspace(text, draft.id) : draft.workspace;
      this.store.saveDraft({ ...draft, stage: "prompt", title: text, ...(workspace ? { workspace } : {}) });
      this.reply(input, { text: "Теперь отправь стартовый промпт.", buttons: [this.button("Отмена", { type: "cancel" })] });
      return;
    }
    if (draft?.stage === "prompt") {
      if (!text || text.length > 16_000) throw new ActionRejectedError("Стартовый промпт должен содержать от 1 до 16000 символов.");
      this.store.saveDraft({ ...draft, stage: "model", prompt: text });
      await this.newModels(input, 0);
      return;
    }
    this.reply(input, { text: "Это менеджер задач. /menu — меню и состояние моста, /health — полная проверка, /load — нагрузка ПК, /list — задачи по проектам, /new — новая задача, /cancel — отмена ввода.", buttons: [MENU_BUTTON] });
  }

  private async bindingCommand(input: BridgeInput, command: string, text: string): Promise<void> {
    const match = /^\/\w+\s+(?:codex:\/\/threads\/)?([\w-]+)(?:\s+(\S+))?$/u.exec(text);
    if (!match) throw new ActionRejectedError(`Формат: /${command} <ID задачи> [каталог].`);
    const sourceId = match[2] === undefined ? undefined : commandSource(this.sources(), match[2]).id;
    if (command === "attach") {
      const tasks = (await this.desktop.listTasks()).filter(task => task.threadId === match[1] && (sourceId === undefined || (task.sourceId ?? "") === sourceId));
      if (tasks.length !== 1) throw new ActionRejectedError(tasks.length ? "В нескольких каталогах найден этот ID. Укажи каталог из /sources." : "Задача с таким ID не найдена.");
      await this.open(input, tasks[0]!);
      return;
    }
    const bindings = this.store.bindings().filter(binding => binding.peerId !== null
      && binding.threadId === match[1] && (sourceId === undefined || (binding.sourceId ?? "") === sourceId));
    if (bindings.length !== 1) throw new ActionRejectedError(bindings.length ? "В нескольких каталогах найден этот ID. Укажи каталог из /sources." : "Связанная беседа не найдена.");
    await this.handleAction(input, command === "resume" ? { type: "resume", bindingId: bindings[0]!.id } : { type: "detach", bindingId: bindings[0]!.id });
  }

  private button(label: string, action: ManagerAction): Button { return { label: label.slice(0, 40), action: this.store.action(action, Date.now(), this.access.ownerId) }; }

  private async handleAction(input: BridgeInput, action: ManagerAction): Promise<void> {
    switch (action.type) {
      case "panel": await this.panels.action(input, action); break;
      case "browseProjects": await this.chooseProject(input, action.page); break;
      case "list":
        if (action.filter) await this.list(input, action.page, action.filter);
        else await this.chooseProject(input, 0); // Buttons from earlier versions also ask for a project.
        break;
      case "open": {
        // Re-read the catalog: titles and task availability may have changed since this button was rendered.
        const task = (await this.desktop.listTasks()).find(task => sameTask(task, action.task));
        if (!task) throw new ActionRejectedError("Задача больше не доступна в каталоге. Обнови список.");
        await this.open(input, task);
        break;
      }
      case "new": await this.newTask(input); break;
      case "newSources": await this.newSources(input, action.page); break;
      case "newSource": {
        const draft = this.store.getDraft();
        if (draft?.stage !== "source") throw new ActionRejectedError("Этот шаг уже пройден. Используй /new или /cancel.");
        const source = this.sources().find(source => source.id === action.sourceId);
        if (!source) throw new ActionRejectedError("Каталог больше не подключён в конфигурации VKodex.");
        this.store.saveDraft({ ...draft, stage: "project", sourceId: source.id, sourceLabel: source.label });
        await this.newProjects(input, 0);
        break;
      }
      case "newProjects": await this.newProjects(input, action.page); break;
      case "project": {
        const draft = this.store.getDraft();
        if (draft?.stage !== "project") throw new ActionRejectedError("Этот шаг уже пройден. Используй /new или /cancel.");
        const project = (await this.desktop.listProjects(draft.sourceId)).find(project => project.id === action.id);
        if (!project) throw new ActionRejectedError("Проект больше не доступен.");
        this.store.saveDraft({ ...draft, stage: "environment", projectId: project.id, projectTitle: project.title });
        this.reply(input, this.environmentView({ ...draft, stage: "environment", projectId: project.id, projectTitle: project.title }));
        break;
      }
      case "newProjectless": {
        const draft = this.store.getDraft();
        if (draft?.stage !== "project") throw new ActionRejectedError("Этот шаг уже пройден. Используй /new или /cancel.");
        this.store.saveDraft({ ...draft, stage: "title", projectId: null, projectTitle: "Без проекта", automaticWorkspace: true, environment: "local" });
        this.reply(input, { text: `Каталог: ${draft.sourceLabel}\nПроект: без проекта\nРабочая папка: VKodex создаст новую пустую папку на компьютере.\nСреда: локальная\n\nКак назвать задачу?`, buttons: [this.button("Выбрать папку", { type: "newWorkspaces", page: 0 }), this.button("Отмена", { type: "cancel" })] });
        break;
      }
      case "newWorkspaces": await this.newWorkspaces(input, action.page); break;
      case "newWorkspaceAuto": {
        const draft = this.projectlessTitleDraft();
        const { workspace, ...rest } = draft;
        void workspace;
        this.store.saveDraft({ ...rest, automaticWorkspace: true, environment: "local" });
        this.reply(input, { text: `Каталог: ${draft.sourceLabel}\nПроект: без проекта\nРабочая папка: VKodex создаст новую пустую папку на компьютере.\nСреда: локальная\n\nКак назвать задачу?`, buttons: [this.button("Выбрать папку", { type: "newWorkspaces", page: 0 }), this.button("Отмена", { type: "cancel" })] });
        break;
      }
      case "newWorkspace": {
        const draft = this.projectlessTitleDraft();
        const selected = (await this.workspaceChoices(draft.sourceId)).find(choice => comparablePath(choice.workspace) === comparablePath(action.workspace));
        if (!selected) throw new ActionRejectedError("Папка больше не доступна в списке. Обнови выбор папок.");
        const next = { ...draft, stage: "environment" as const, workspace: selected.workspace, automaticWorkspace: false };
        this.store.saveDraft(next);
        this.reply(input, this.environmentView(next));
        break;
      }
      case "newWorkspaceManual": await this.newWorkspaces(input, 0); break;
      case "newWorkspacePath": {
        const draft = this.projectlessTitleDraft();
        const { automaticWorkspace, environment, workspace, ...rest } = draft;
        void automaticWorkspace; void environment; void workspace;
        this.store.saveDraft({ ...rest, stage: "workspace", automaticWorkspace: false });
        this.reply(input, { text: `Каталог: ${draft.sourceLabel}\nПроект: без проекта\n\nДополнительный режим: отправь абсолютный путь к существующей папке на компьютере с VKodex.`, buttons: [this.button("Отмена", { type: "cancel" })] });
        break;
      }
      case "newEnvironment": {
        const draft = this.store.getDraft();
        if (draft?.stage !== "environment" || draft.projectId === undefined || (draft.projectId === null && !draft.workspace)) throw new ActionRejectedError("Этот шаг уже пройден. Используй /new или /cancel.");
        this.store.saveDraft({ ...draft, stage: "title", environment: action.environment });
        this.reply(input, { text: `Каталог: ${draft.sourceLabel}\nПроект: ${draft.projectTitle}${draft.workspace ? `\nРабочая папка: ${draft.workspace}` : ""}\nСреда: ${action.environment === "worktree" ? "отдельный worktree" : "локальная папка"}\n\nКак назвать задачу?`, buttons: [this.button("Отмена", { type: "cancel" })] });
        break;
      }
      case "newModels": await this.newModels(input, action.page); break;
      case "newModel": {
        const draft = this.store.getDraft();
        if (draft?.stage !== "model" || !draft.prompt) throw new ActionRejectedError("Этот шаг уже пройден. Используй /new или /cancel.");
        const model = (await this.desktop.listModels(this.draftSource(draft))).find(item => item.id === action.model);
        if (!model) throw new ActionRejectedError("Модель больше не доступна. Обнови список.");
        this.store.saveDraft({ ...draft, stage: "effort", model: model.id });
        const buttons = model.efforts.slice(0, 8).map(effort => this.button(effort, { type: "newEffort", model: model.id, effort }));
        buttons.push(this.button("Назад к моделям", { type: "newModels", page: 0 }), this.button("Отмена", { type: "cancel" }));
        this.reply(input, { text: `${model.title}\nВыбери уровень рассуждения. По умолчанию: ${model.defaultEffort}`, buttons });
        break;
      }
      case "newEffort": {
        const draft = this.store.getDraft();
        if (draft?.stage !== "effort" || draft.model !== action.model || !draft.prompt) throw new ActionRejectedError("Этот шаг уже пройден. Используй /new или /cancel.");
        const model = (await this.desktop.listModels(this.draftSource(draft))).find(item => item.id === action.model);
        if (!model?.efforts.includes(action.effort)) throw new ActionRejectedError("Модель или уровень рассуждения больше не доступны.");
        const confirmed = { ...draft, stage: "confirm" as const, effort: action.effort };
        this.store.saveDraft(confirmed);
        this.reply(input, { text: `Каталог: ${draft.sourceLabel}\nПроект: ${draft.projectTitle}${draft.workspace ? `\nРабочая папка: ${draft.workspace}` : ""}\nСреда: ${draft.environment === "worktree" ? "отдельный worktree" : "локальная папка"}\nНазвание: ${draft.title}\nМодель: ${draft.model}\nРассуждение: ${action.effort}\n\n${draft.prompt.slice(0, 2_000)}${draft.prompt.length > 2_000 ? "\n… (промпт сохранён полностью)" : ""}`,
          buttons: [this.button("Создать", { type: "create", draftId: draft.id }), this.button("Отмена", { type: "cancel" })] });
        break;
      }
      case "create": await this.create(input, action.draftId); break;
      case "cancel": this.cancel(input); break;
      case "detach": {
        this.store.stopStreaming(action.bindingId);
        this.reply(input, { text: "Трансляция отключена. Задача Codex продолжает работать и не архивирована." });
        break;
      }
      case "resume": {
        const binding = this.store.getBinding(action.bindingId);
        if (!binding || binding.peerId === null) throw new ActionRejectedError("Связанная беседа не найдена.");
        if (!(await this.desktop.listTasks()).some(task => sameTask(task, binding))) throw new ActionRejectedError("Задача больше не доступна в каталоге Codex. Открой список и выбери доступную задачу.");
        this.store.setPaused(binding.id, false);
        this.store.setAttached(binding.id, true);
        this.reply(input, { text: "Трансляция включена. Подключаюсь к задаче Codex." });
        break;
      }
    }
  }

  private async chooseProject(input: BridgeInput, page: number): Promise<void> {
    const tasks = await this.desktop.listTasks();
    let projects: readonly DesktopProject[] = [];
    const warnings = [...(this.desktop.catalogWarnings?.() ?? [])];
    try { projects = await this.desktop.listProjects(); }
    catch { warnings.push("Список проектов недоступен. Все найденные задачи можно открыть через «Все подряд»."); }
    const start = Math.max(0, Math.min(Math.floor(page), Math.max(0, Math.ceil(projects.length / PROJECT_PAGE_SIZE) - 1))) * PROJECT_PAGE_SIZE;
    const visible = projects.slice(start, start + PROJECT_PAGE_SIZE);
    const unassigned = tasks.filter(task => task.projectId === null).length;
    const knownProjects = new Set(projects.map(project => project.id));
    const unknown = tasks.filter(task => task.projectId !== null && (!task.projectId || !knownProjects.has(task.projectId))).length;
    if (unknown) warnings.push(`Для ${unknown} задач проект не определён или недоступен. Они видны в «Все подряд».`);
    const counts = new Map<string, number>();
    for (const task of tasks) if (task.projectId) counts.set(task.projectId, (counts.get(task.projectId) ?? 0) + 1);
    const buttons = visible.map((project, i) => this.button(shortTitle(`${start + i + 1}. ${project.title}`, 40), { type: "list", page: 0, filter: { kind: "project", projectId: project.id } }));
    buttons.push(this.button("Без проекта", { type: "list", page: 0, filter: { kind: "unassigned" } }), this.button("Все подряд", { type: "list", page: 0, filter: { kind: "all" } }));
    if (start > 0) buttons.push(this.button("Назад", { type: "browseProjects", page: start / PROJECT_PAGE_SIZE - 1 }));
    if (start + PROJECT_PAGE_SIZE < projects.length) buttons.push(this.button("Далее", { type: "browseProjects", page: start / PROJECT_PAGE_SIZE + 1 }));
    buttons.push(this.button("Обновить", { type: "browseProjects", page: start / PROJECT_PAGE_SIZE }));
    const lines = ["В каком проекте показать задачи?", "",
      ...visible.map((project, i) => `${start + i + 1}. ${shortTitle(project.title, 120)} · ${counts.get(project.id) ?? 0}`),
      ...(projects.length > PROJECT_PAGE_SIZE ? ["", `Проекты · ${start + 1}–${start + visible.length} из ${projects.length}`] : []),
      "", `Без проекта · ${unassigned}`, `Все подряд · ${tasks.length}`,
      ...(warnings.length ? ["", ...warnings] : [])];
    this.reply(input, { text: lines.join("\n"), buttons });
  }

  private async list(input: BridgeInput, page: number, filter: TaskListFilter, showCommands = false): Promise<void> {
    const catalog = await this.desktop.listTasks();
    let tasks = catalog;
    let heading = "Все подряд";
    if (filter.kind === "project") {
      const project = (await this.desktop.listProjects()).find(project => project.id === filter.projectId);
      if (!project) throw new ActionRejectedError("Проект больше не доступен. Открой /list и выбери другой.");
      heading = `Проект: ${shortTitle(project.title, 120)}`;
      tasks = catalog.filter(task => task.projectId === project.id);
    } else if (filter.kind === "unassigned") {
      heading = "Без проекта";
      tasks = catalog.filter(task => task.projectId === null);
    }
    const start = Math.max(0, Math.min(Math.floor(page), Math.max(0, Math.ceil(tasks.length / 6) - 1))) * 6;
    const visible = tasks.slice(start, start + 6);
    const buttons = visible.map(task => this.button(shortTitle(task.sourceLabel ? `${task.sourceLabel} · ${task.title}` : task.title, 40), { type: "open", task }));
    if (start > 0) buttons.push(this.button("Назад", { type: "list", page: start / 6 - 1, filter }));
    if (start + 6 < tasks.length) buttons.push(this.button("Далее", { type: "list", page: start / 6 + 1, filter }));
    buttons.push(this.button("Выбрать проект", { type: "browseProjects", page: 0 }), this.button("Обновить", { type: "list", page: start / 6, filter }));
    const warnings = this.desktop.catalogWarnings?.() ?? [];
    const lines = visible.map((task, i) => {
      const title = `${start + i + 1}. ${shortTitle(task.title, 120)}`;
      const source = task.sourceLabel ? `\nКаталог: ${task.sourceLabel}` : "";
      const command = showCommands ? `\n/attach ${task.threadId} ${task.sourceId || ".codex"}` : "";
      return title + source + command;
    });
    const body = visible.length ? `Задачи Codex · ${start + 1}–${start + visible.length} из ${tasks.length}\n\n${lines.join("\n\n")}` : "В этом списке нет задач.";
    this.reply(input, { text: `${heading}\n\n${body}${warnings.length ? `\n\n${warnings.join("\n")}` : ""}`, buttons });
  }

  private cancel(input: BridgeInput): void {
    const draft = this.store.getDraft();
    if (draft?.stage === "creating" || draft?.stage === "uncertain") throw new ActionRejectedError("Создание уже отправлено в Codex. Сначала проверь результат в десктопе; повторное создание заблокировано.");
    this.store.saveDraft(null);
    this.reply(input, { text: "Ввод новой задачи отменён." });
  }

  private sources(): readonly DesktopSource[] {
    return this.desktop.listSources?.() ?? [{ id: "", label: "Основной" }];
  }

  private draftSource(draft: NewTaskDraft): TaskRef {
    return { hostId: "local", threadId: "", ...(draft.sourceId ? { sourceId: draft.sourceId } : {}) };
  }

  private author(input: BridgeInput): { readonly id: number; readonly name: string } {
    const resolved = input.senderName?.replace(/\s+/gu, " ").trim();
    return { id: input.senderId, name: resolved?.slice(0, 120) || (input.senderId > 0 ? "Пользователь VK" : "Сообщество VK") };
  }

  private automaticWorkspace(title: string, draftId: string): string {
    const safeTitle = title.normalize("NFKC").replace(/[<>:"/\\|?*\x00-\x1f]/gu, "-")
      .replace(/^[.\s]+|[.\s]+$/gu, "").replace(/\s+/gu, " ").slice(0, 48) || "task";
    return path.join(this.projectlessRoot, `${safeTitle}-${draftId.slice(0, 8)}`);
  }

  private sharedAuthor(binding: Binding, input: BridgeInput): { readonly id: number; readonly name: string } | undefined {
    // The configured owner is the implicit first author. This avoids a participant-list API
    // dependency while still enabling attribution on the first message from somebody else.
    this.store.observeTaskSender(binding.id, this.access.ownerId);
    return this.store.observeTaskSender(binding.id, input.senderId) > 1 ? this.author(input) : undefined;
  }

  private environmentView(draft: NewTaskDraft): View {
    return {
      text: `Каталог: ${draft.sourceLabel}\nПроект: ${draft.projectTitle}${draft.workspace ? `\nРабочая папка: ${draft.workspace}` : ""}\n\nГде создать задачу?\n\nЛокально — в выбранной папке. Worktree — в отдельной Git-копии рядом с репозиторием.`,
      buttons: [
        this.button("Локально", { type: "newEnvironment", environment: "local" }),
        this.button("Отдельный worktree", { type: "newEnvironment", environment: "worktree" }),
        this.button("Отмена", { type: "cancel" }),
      ],
    };
  }

  private async newTask(input: BridgeInput): Promise<void> {
    if (!this.desktop.capabilities.createTask) throw new ActionRejectedError("Создание задач через этот адаптер десктопа ещё не подтверждено. Существующие задачи доступны через /list.");
    const draft = this.store.getDraft();
    if (draft && !["created", "source"].includes(draft.stage)) throw new ActionRejectedError("Сначала заверши текущий ввод или отправь /cancel.");
    this.store.saveDraft({ id: randomUUID(), stage: "source" });
    await this.newSources(input, 0);
  }

  private async newTaskFromCommand(input: BridgeInput, text: string): Promise<void> {
    const match = /^\/new[ \t]+(\S+)[ \t]+(\S+)[ \t]+(local|worktree)[ \t]+(\S+)[ \t]+(\S+)[ \t]*\r?\n([^\r\n]+)\r?\n([\s\S]+)$/u.exec(text);
    if (!match) throw new ActionRejectedError("Формат: /new <каталог> <ID проекта|none> <local|worktree> <модель> <уровень>. Название и промпт отправь с новой строки в том же сообщении.");
    if (!this.desktop.capabilities.createTask) throw new ActionRejectedError("Создание задач недоступно в текущем подключении.");
    const title = match[6]!.trim(); const prompt = match[7]!.trim();
    if (!title || title.length > 120 || /[\x00-\x1f]/u.test(title) || !prompt || prompt.length > 16_000) {
      throw new ActionRejectedError("Название должно содержать от 1 до 120 символов, промпт — от 1 до 16000.");
    }
    const environment = match[3] === "worktree" ? "worktree" : "local";
    const automaticWorkspace = match[2] === "none";
    if (automaticWorkspace && environment !== "local") throw new ActionRejectedError("Для отдельного worktree выбери существующий проект.");
    const source = commandSource(this.sources(), match[1]!);
    const project = automaticWorkspace ? null : commandProject(await this.desktop.listProjects(source.id), match[2]!);
    const selection = commandModel(await this.desktop.listModels({ hostId: "local", threadId: "", sourceId: source.id }), match[4]!, match[5]!);
    const existing = this.store.getDraft();
    if (existing && !["created", "source"].includes(existing.stage)) throw new ActionRejectedError("Сначала заверши текущий ввод или отправь /cancel.");
    const id = randomUUID();
    this.store.saveDraft({ id, stage: "confirm", sourceId: source.id, sourceLabel: source.label,
      projectId: project?.id ?? null, projectTitle: project?.title ?? "Без проекта", environment, title, prompt, ...selection,
      ...(automaticWorkspace ? { automaticWorkspace, workspace: this.automaticWorkspace(title, id) } : {}) });
    await this.create(input, id);
  }

  private async newSources(input: BridgeInput, requestedPage: number): Promise<void> {
    const draft = this.store.getDraft();
    if (draft?.stage !== "source") throw new ActionRejectedError("Сначала начни создание через /new.");
    const sources = this.sources();
    if (!sources.length) throw new ActionRejectedError("В конфигурации VKodex нет каталогов Codex.");
    const page = Math.max(0, Math.min(Math.floor(requestedPage), Math.ceil(sources.length / NEW_SOURCE_PAGE_SIZE) - 1));
    const visible = sources.slice(page * NEW_SOURCE_PAGE_SIZE, page * NEW_SOURCE_PAGE_SIZE + NEW_SOURCE_PAGE_SIZE);
    const buttons = visible.map(source => this.button(source.label, { type: "newSource", sourceId: source.id }));
    if (page > 0) buttons.push(this.button("Предыдущие", { type: "newSources", page: page - 1 }));
    if ((page + 1) * NEW_SOURCE_PAGE_SIZE < sources.length) buttons.push(this.button("Следующие", { type: "newSources", page: page + 1 }));
    buttons.push(this.button("Отмена", { type: "cancel" }));
    this.reply(input, { text: `В каком каталоге Codex создать задачу?${sources.length > 1 ? ` · ${page + 1}/${Math.ceil(sources.length / NEW_SOURCE_PAGE_SIZE)}` : ""}\n\n${visible.map(source => source.label).join("\n")}`, buttons });
  }

  private async newProjects(input: BridgeInput, requestedPage: number): Promise<void> {
    const draft = this.store.getDraft();
    if (draft?.stage !== "project") throw new ActionRejectedError("Сначала выбери каталог через /new.");
    const projects = await this.desktop.listProjects(draft.sourceId);
    const page = Math.max(0, Math.min(Math.floor(requestedPage), Math.max(0, Math.ceil(projects.length / NEW_PROJECT_PAGE_SIZE) - 1)));
    const visible = projects.slice(page * NEW_PROJECT_PAGE_SIZE, page * NEW_PROJECT_PAGE_SIZE + NEW_PROJECT_PAGE_SIZE);
    const buttons = visible.map(project => this.button(project.title, { type: "project", id: project.id, title: project.title }));
    buttons.push(this.button("Без проекта", { type: "newProjectless" }));
    if (page > 0) buttons.push(this.button("Предыдущие", { type: "newProjects", page: page - 1 }));
    if ((page + 1) * NEW_PROJECT_PAGE_SIZE < projects.length) buttons.push(this.button("Следующие", { type: "newProjects", page: page + 1 }));
    buttons.push(this.button("Отмена", { type: "cancel" }));
    this.reply(input, { text: `Каталог: ${draft.sourceLabel}\nВ каком проекте создать задачу?${projects.length > NEW_PROJECT_PAGE_SIZE ? ` · ${page + 1}/${Math.ceil(projects.length / NEW_PROJECT_PAGE_SIZE)}` : ""}\n\n${visible.map(project => project.title).join("\n") || "В этом каталоге нет проектов. Выбери «Без проекта»."}`, buttons });
  }

  private projectlessTitleDraft(): NewTaskDraft & { readonly stage: "title"; readonly projectId: null } {
    const draft = this.store.getDraft();
    if (draft?.stage !== "title" || draft.projectId !== null) throw new ActionRejectedError("Этот шаг уже пройден. Используй /new или /cancel.");
    return draft as NewTaskDraft & { readonly stage: "title"; readonly projectId: null };
  }

  private async workspaceChoices(sourceId?: string): Promise<WorkspaceChoice[]> {
    const key = sourceId ?? "";
    const choices = new Map<string, WorkspaceChoice>();
    const add = (workspace: string, label: string, updatedAt: number): void => {
      if (!workspace || (!path.isAbsolute(workspace) && !path.win32.isAbsolute(workspace))) return;
      const comparable = comparablePath(workspace);
      const previous = choices.get(comparable);
      if (!previous || updatedAt > previous.updatedAt || (updatedAt === previous.updatedAt && label.length < previous.label.length)) {
        choices.set(comparable, { workspace: path.normalize(workspace), label: shortTitle(label, 120), updatedAt });
      }
    };
    let projects: readonly DesktopProject[] = [];
    try { projects = await this.desktop.listProjects(sourceId); }
    catch { /* Existing task workspaces still provide a useful mobile picker. */ }
    for (const project of projects) add(project.workspace, project.title || path.basename(project.workspace), Number.MAX_SAFE_INTEGER);
    for (const task of await this.desktop.listTasks()) {
      if ((task.sourceId ?? "") !== key) continue;
      add(task.workspace, path.basename(task.workspace) || task.title, task.updatedAt);
    }
    return [...choices.values()].sort((left, right) => right.updatedAt - left.updatedAt || left.label.localeCompare(right.label, "ru"));
  }

  private async newWorkspaces(input: BridgeInput, requestedPage: number): Promise<void> {
    const draft = this.projectlessTitleDraft();
    const choices = await this.workspaceChoices(draft.sourceId);
    const pageCount = Math.max(1, Math.ceil(choices.length / NEW_WORKSPACE_PAGE_SIZE));
    const page = Math.max(0, Math.min(Math.floor(requestedPage), pageCount - 1));
    const start = page * NEW_WORKSPACE_PAGE_SIZE;
    const visible = choices.slice(start, start + NEW_WORKSPACE_PAGE_SIZE);
    const buttons = visible.map(choice => this.button(choice.label, { type: "newWorkspace", workspace: choice.workspace }));
    if (page > 0) buttons.push(this.button("Назад", { type: "newWorkspaces", page: page - 1 }));
    if (page + 1 < pageCount) buttons.push(this.button("Далее", { type: "newWorkspaces", page: page + 1 }));
    buttons.push(this.button("Новая пустая папка", { type: "newWorkspaceAuto" }), this.button("Ввести путь", { type: "newWorkspacePath" }), this.button("Отмена", { type: "cancel" }));
    const body = visible.length ? visible.map((choice, index) => `${start + index + 1}. ${choice.label}\n${choice.workspace}`).join("\n\n") : "Известных рабочих папок в этом каталоге пока нет.";
    this.reply(input, { text: `Каталог: ${draft.sourceLabel}\nПроект: без проекта\n\nВыбери рабочую папку${pageCount > 1 ? ` · ${page + 1}/${pageCount}` : ""}.\n\n${body}`, buttons });
  }

  private async newModels(input: BridgeInput, requestedPage: number): Promise<void> {
    const draft = this.store.getDraft();
    if (!draft || !["model", "effort"].includes(draft.stage) || !draft.prompt) throw new ActionRejectedError("Сначала начни создание через /new.");
    const models = await this.desktop.listModels(this.draftSource(draft));
    if (!models.length) throw new ActionRejectedError("Codex не сообщил доступные модели.");
    const page = Math.max(0, Math.min(Math.floor(requestedPage), Math.ceil(models.length / 6) - 1));
    const { model, effort, ...rest } = draft;
    void model; void effort;
    this.store.saveDraft({ ...rest, stage: "model" });
    const visible = models.slice(page * 6, page * 6 + 6);
    const buttons = visible.map(model => this.button(model.title, { type: "newModel", model: model.id }));
    if (page > 0) buttons.push(this.button("Предыдущие", { type: "newModels", page: page - 1 }));
    if ((page + 1) * 6 < models.length) buttons.push(this.button("Следующие", { type: "newModels", page: page + 1 }));
    buttons.push(this.button("Отмена", { type: "cancel" }));
    this.reply(input, { text: `Выбери модель для новой задачи · ${page + 1}/${Math.ceil(models.length / 6)}\n\n${visible.map(model => `${model.title}\n${model.id}`).join("\n\n")}`, buttons });
  }

  private async create(input: BridgeInput, draftId: string): Promise<void> {
    const existing = this.store.getDraft();
    if (existing?.id === draftId && existing.stage === "created" && existing.task) { await this.open(input, existing.task); return; }
    const draft = this.store.claimDraft(draftId);
    if (!draft || draft.projectId === undefined || !draft.title || !draft.prompt || !draft.model || !draft.effort || !draft.environment
      || (draft.projectId === null && !draft.workspace)) throw new ActionRejectedError("Создание уже выполнено, ожидает проверки или эта кнопка устарела.");
    if (!this.desktop.capabilities.createTask) {
      this.store.saveDraft({ ...draft, stage: "confirm" });
      throw new ActionRejectedError("Создание задач недоступно в текущем подключении.");
    }
    let task: DesktopTask;
    try {
      task = await this.desktop.createTask({ operationId: draft.id, projectId: draft.projectId, title: draft.title, prompt: draft.prompt, model: draft.model, effort: draft.effort, environment: draft.environment,
        ...(draft.sourceId ? { sourceId: draft.sourceId } : {}), ...(draft.workspace ? { workspace: draft.workspace } : {}),
        ...(draft.automaticWorkspace ? { automaticWorkspace: true } : {}) });
    } catch (error) {
      this.store.saveDraft({ ...draft, stage: error instanceof ActionRejectedError ? "confirm" : "uncertain" });
      throw error instanceof ActionRejectedError ? error : new UncertainActionError();
    }
    // Commit the Codex result before attempting the non-idempotent VK operation.
    this.store.saveDraft({ ...draft, stage: "created", task });
    await this.open(input, task);
  }

  private async open(input: BridgeInput, task: DesktopTask): Promise<void> {
    let binding = this.store.ensureBinding(task);
    if (binding.chatState === "planned" && this.store.claimChat(binding.id)) {
      try {
        const created = await this.chat.createConversation(taskChatTitle(task.title));
        if (!Number.isSafeInteger(created.peerId) || !Number.isSafeInteger(created.chatId) || created.chatId <= 0 || created.peerId !== 2_000_000_000 + created.chatId) throw new Error("Invalid VK conversation");
        this.store.setChat(binding.id, created.peerId, created.chatId);
      } catch (error) {
        this.store.setChatState(binding.id, error instanceof ActionRejectedError ? "planned" : "uncertain");
        throw error instanceof ActionRejectedError ? error : new UncertainActionError();
      }
      binding = this.store.getBinding(binding.id)!;
    }
    if (binding.chatState !== "ready" || binding.peerId === null) throw new UncertainActionError();
    this.store.setPaused(binding.id, false);
    this.store.setAttached(binding.id, true);
    const url = await this.chat.inviteLink(binding.peerId);
    let handoffNote = "";
    if (this.desktop.ensureOpen && this.store.claimInitialHandoff(binding.id, task)) {
      try {
        await this.desktop.ensureOpen(task);
        this.store.markDesktopHandoff(binding.id, task, "launched");
      } catch (error) {
        // The VK binding is already committed and remains usable. Do not turn a
        // launcher failure into a second conversation on the next click.
        handoffNote = `\n\nVK-беседа создана, но приложение Codex не открылось: ${error instanceof Error ? error.message : "неизвестная ошибка"}\nОткрой /menu и нажми «Открыть в Codex».`;
      }
    }
    this.reply(input, { text: `${task.title}\n${url}${handoffNote}`, buttons: [this.button("Отключить трансляцию", { type: "detach", bindingId: binding.id })] });
  }

  private assertRepeaterTextInput(binding: Binding, input: BridgeInput): void {
    if (!this.store.bindingRepeaterRoute(binding.id) || input.action || input.conversationTitle !== undefined) return;
    if (input.editOfMessageId !== undefined)
      throw new ActionRejectedError("В этом ретрансляторе нельзя редактировать доставленный запрос. Отправь новое сообщение.");
    if (input.attachments?.length || input.hasAttachments || input.attachmentError)
      throw new ActionRejectedError("Этот маршрут ретранслятора сейчас поддерживает только текст. Вложения не отправлены.");
    if (/^\/queue\s+\S[\s\S]*$/u.test(input.text.trim()))
      throw new ActionRejectedError("В этом ретрансляторе /queue с текстом недоступен. Отправь текст обычным сообщением.");
  }

  private async handleTask(input: BridgeInput, queuePrefix: string | undefined, assertReady: () => void, nativeQueue: boolean): Promise<void> {
    const binding: Binding | null = this.store.byPeer(input.peerId);
    if (!binding || input.action) return;
    this.assertRepeaterTextInput(binding, input);
    const queued = queuePrefix !== undefined;
    const text = input.text.trim().slice(queuePrefix?.length ?? 0);
    const ownerCommand = input.senderId === this.access.ownerId;
    if (this.store.transferBlocksInput(binding.id) && !["/help", "/detach", "/stop", "/files"].includes(text)) {
      throw new ActionRejectedError("Сообщение не отправлено: задача переносится между каталогами. /menu покажет текущий этап. Повтори запрос после завершения переноса.");
    }
    if (!queued && ownerCommand && text === "/help") {
      this.store.enqueue(`reply:${input.peerId}:${input.eventId}`, input.peerId, { text: this.taskHelp(binding), buttons: [MENU_BUTTON] }, binding.id);
      return;
    }
    if (!queued && ownerCommand && text === "/detach") {
      this.store.stopStreaming(binding.id);
      this.reply(input, { text: "Трансляция отключена; задача Codex продолжает работать." });
      return;
    }
    if (!queued && ownerCommand && text === "/stop") {
      if (!this.desktop.capabilities.interruptTurn) throw new ActionRejectedError("Остановка через текущий адаптер ещё не подтверждена. Останови ход в десктопе.");
      await this.desktop.interrupt(binding);
      this.reply(input, { text: "Запрос остановки передан в Codex." });
      return;
    }
    if (!queued && ownerCommand && text === "/files") {
      if (!this.files) throw new ActionRejectedError("Передача файлов не настроена.");
      // File uploads can legitimately take minutes. Do not hold the VK input
      // handler open until Codex/VK responds; the durable collection lock
      // makes repeated /files calls share the same operation.
      this.store.enqueue(`reply:${input.peerId}:${input.eventId}`, input.peerId, {
        text: "Проверяю выдачу и ставлю файлы в очередь VK. Итог пришлю отдельным сообщением; повторный /files не создаст дубликаты.",
      }, binding.id);
      void this.files.collect(binding, true).then(count => {
        this.store.enqueue(`files-result:${binding.id}:${input.eventId}`, input.peerId, {
          text: count ? `Файлы поставлены в очередь VK: ${count}. Доставка может продолжаться в фоне.` : "Новых выходных файлов пока нет. В запросе агенту попроси сохранить результат в папку отправки VKodex.",
          silent: true,
        }, binding.id);
      }).catch(error => {
        this.store.enqueue(`files-result:${binding.id}:${input.eventId}`, input.peerId, {
          text: error instanceof ActionRejectedError ? error.message : "Файлы пока не отправлены. Операция оставлена в очереди и будет повторена автоматически; повторный /files не создаст дубликаты.",
          silent: true,
        }, binding.id);
      });
      return;
    }
    if (!queued && ownerCommand && /^\/files unknown(?:\s+[1-9]\d*)?$/u.test(text)) {
      if (!this.files) throw new ActionRejectedError("Передача файлов не настроена.");
      const rows = await this.files.unknownStagedDocuments(binding);
      const page = Number(text.split(/\s+/u)[2] ?? "1");
      if (!Number.isSafeInteger(page) || page > Math.max(1, Math.ceil(rows.length / 5)))
        throw new ActionRejectedError("Такой страницы неподтверждённых загрузок нет.");
      const body = rows.slice((page - 1) * 5, page * 5).map(row =>
        `${row.name} (${row.bytes} байт)\n${row.operationId}\n${row.fileKey}`).join("\n\n");
      this.reply(input, { text: rows.length
        ? `Неподтверждённые документы ${rows.length}, страница ${page}:\n\n${body}\n\nДля ручной сверки: /files verify <операция> <ключ файла> <doc...>. VKodex проверит размер и SHA-256 сохранённой версии и VK-документа.`
        : "Неподтверждённых staged-загрузок для этой задачи нет." });
      return;
    }
    if (!queued && ownerCommand && text.startsWith("/files verify")) {
      if (!this.files) throw new ActionRejectedError("Передача файлов не настроена.");
      const match = /^\/files verify\s+([a-zA-Z0-9-]+)\s+(file:[^\s]+)\s+(doc-?[1-9]\d*_[1-9]\d*(?:_[a-zA-Z0-9_-]+)?)$/u.exec(text);
      if (!match) throw new ActionRejectedError("Формат: /files verify <операция> <ключ файла> <doc...>. Данные покажет /files unknown.");
      const files = this.files;
      this.reply(input, { text: "Сверяю сохранённую версию файла с документом VK. До подтверждения повторной загрузки не будет." });
      void files.reconcileUnknownDocument(binding, match[1]!, match[2]!, match[3]!).then(async () => {
        try {
          const count = await files.collect(binding, true);
          this.store.enqueue(`files-verify-result:${binding.id}:${input.eventId}`, input.peerId, {
            text: count ? `Документ подтверждён; файл поставлен в очередь доставки VK.` :
              "Документ подтверждён. Проверь доставку через /files; повторная загрузка не требуется.", silent: true,
          }, binding.id);
        } catch (error) {
          this.store.enqueue(`files-verify-result:${binding.id}:${input.eventId}`, input.peerId, {
            text: `Документ подтверждён, но поставить файл в очередь пока не удалось. ${error instanceof ActionRejectedError ? error.message : "Повтори /files после проверки моста."}`,
            silent: true,
          }, binding.id);
        }
      }).catch(error => {
        this.store.enqueue(`files-verify-result:${binding.id}:${input.eventId}`, input.peerId, {
          text: error instanceof ActionRejectedError ? error.message :
            "Сверка документа VK не завершилась. Загрузка остаётся заблокированной; повторной отправки файла не было.", silent: true,
        }, binding.id);
      });
      return;
    }
    if (!text && !input.attachments?.length) throw new ActionRejectedError("Пришли текст или вложение для этой задачи.");
    if (text.length > (input.mergedEventIds ? 64_000 : 16_000)) throw new ActionRejectedError("Превышен лимит текста запроса.");
    if (!queued && ownerCommand && text.startsWith("/")) {
      this.store.enqueue(`reply:${input.peerId}:${input.eventId}`, input.peerId, { text: unknownCommand(this.taskHelp(binding)), buttons: [MENU_BUTTON] }, binding.id);
      return;
    }
    const mode = queued ? nativeQueue ? "native-queue" : "queue" : "send";
    return this.submitPrompt(binding, input, text, mode, assertReady);
  }

  private async submitPrompt(binding: Binding, input: BridgeInput, text: string, mode: PromptDeliveryMode, assertReady: () => void,
    suggestionId?: string): Promise<void> {
    const queued = mode !== "send";
    const nativeQueue = mode === "native-queue";
    const repeaterRoute = this.store.bindingRepeaterRoute(binding.id);
    if (queued && repeaterRoute)
      throw new ActionRejectedError("Штатная очередь не обслуживает этот маршрут ретрансляции.");
    if (repeaterRoute && input.senderId !== this.access.ownerId) throw new ActionRejectedError("Пересылка доступна только владельцу.");
    const dispatchText = repeaterRoute ? repeaterInput(repeaterRoute, suggestionId ? { ...input, text } : input) : text;
    if (repeaterRoute && dispatchText.length > 64_000) throw new ActionRejectedError("Транспортное поручение превышает лимит Codex. Текст не обрезан и не отправлен.");
    const operationId = randomUUID();
    diagnosticOperation(operationId);
    const generation = this.store.streamGeneration(binding.id);
    const inboxKeys = [JSON.stringify([input.peerId, input.eventId]), ...(input.mergedEventIds ?? []).map(id => JSON.stringify([input.peerId, id]))];
    const previousSuggestion = this.suggestions.availableId(binding);
    const accepted = () => this.store.atomic(() => {
      this.store.settlePromptDispatch(operationId, "accepted");
      if (previousSuggestion) this.suggestions.retireAccepted(binding, previousSuggestion, operationId);
    });
    this.store.markInputPreparing(inboxKeys);
    let prepared: Awaited<ReturnType<TaskFiles["prepare"]>> | undefined;
    try { prepared = await this.files?.prepare(binding, operationId, input.attachments ?? []); }
    catch (error) { diagnosticEvent("input.result", { outcome: "not-dispatched", dispatched: false,
      ...diagnosticError(error) }); throw error; }
    try {
      this.store.atomic(() => {
        this.assertInputRoute(input);
        if (suggestionId) this.suggestions.claim(binding, suggestionId, operationId);
        this.store.beginPromptDispatch(operationId, binding, inboxKeys, binding.id, Date.now(), nativeQueue);
      });
    } catch (error) {
      if (prepared) this.files?.finish(binding.id, operationId, "rejected");
      diagnosticEvent("input.result", { outcome: "not-dispatched", dispatched: false, ...diagnosticError(error) });
      throw error;
    }
    diagnosticEvent("input.journal", { stage: "dispatch", outcome: "start" });
    try {
      const author = this.sharedAuthor(binding, input);
      const request = { task: binding, operationId, text: dispatchText,
        ...(repeaterRoute ? { repeaterTransport: true as const } : {}), ...(author ? { author } : {}), ...prepared,
        ...(nativeQueue ? { queueWithoutLiveConnection: true as const } : {}), beforeSend: async () => {
        assertReady();
        if (this.store.transferBlocksInput(binding.id) || generation !== this.store.streamGeneration(binding.id) || !await this.gate.check(input.peerId, true) || generation !== this.store.streamGeneration(binding.id)) throw new ActionRejectedError("Беседа отключена или начат перенос во время подготовки запроса. Сообщение не отправлено.");
        assertReady();
        if (JSON.stringify(this.store.bindingRepeaterRoute(binding.id)) !== JSON.stringify(repeaterRoute))
          throw new ActionRejectedError("Маршрут ретранслятора изменился во время подготовки. Сообщение не отправлено.");
        if (suggestionId) {
          await this.suggestions.verifyGeneratedTurn(binding, suggestionId, operationId);
          this.assertInputRoute(input);
        }
      } };
      // A single edited VK fragment must never replace the complete merged turn.
      if (input.mergedEventIds) this.store.clearEditableRequest(binding.id);
      if (mode !== "send") {
        if (!this.desktop.queue) throw new ActionRejectedError("Штатная очередь недоступна в этом подключении Codex.");
        this.files?.markQueued(binding.id, operationId);
        diagnosticEvent("input.adapter", { stage: "queue", outcome: "start" });
        const queuedId = await this.desktop.queue(request);
        this.store.rememberQueuedInput(binding.id, operationId, queuedId);
        accepted();
        this.files?.finish(binding.id, operationId, "accepted");
        diagnosticEvent("input.result", { outcome: "accepted", stage: "queue", submissionId: queuedId });
        this.reply(input, { text: "Запрос добавлен в штатную очередь Codex. Текущий ход не изменён.", silent: true });
        return;
      }
      diagnosticEvent("input.adapter", { stage: "dispatch", outcome: "start" });
      const receipt = this.desktop.submitWithReceipt
        ? await this.desktop.submitWithReceipt(request)
        : (await this.desktop.submit(request), null);
      if (receipt?.mode === "queue") {
        this.store.atomic(() => {
          this.store.rememberQueuedInput(binding.id, operationId, receipt.submissionId);
          accepted();
          this.store.setValue(`route-failure:${binding.id}`, null);
          this.files?.markQueued(binding.id, operationId);
          this.files?.finish(binding.id, operationId, "accepted");
        });
        this.reply(input, { text: "Запрос добавлен в штатную очередь Codex. Текущий ход не изменён.", silent: true });
        diagnosticEvent("input.result", { outcome: "accepted", stage: "queue", submissionId: receipt.submissionId });
        return;
      }
      if (receipt?.turnId) this.store.rememberAcceptedTurn(binding.id, receipt.turnId, operationId);
      accepted();
      this.store.setValue(`route-failure:${binding.id}`, null);
      this.files?.finish(binding.id, operationId, "accepted", receipt?.turnId ?? undefined);
      diagnosticEvent("input.result", { outcome: receipt?.turnId ? "accepted" : "adapter-returned", stage: "receipt",
        ...(receipt?.turnId ? { turnId: receipt.turnId } : {}) });
      const messageId = /^message:(\d+)$/u.exec(input.eventId)?.[1];
      if (messageId && receipt && !input.mergedEventIds && !suggestionId && !repeaterRoute &&
        generation === this.store.streamGeneration(binding.id) && this.store.byPeer(input.peerId)?.id === binding.id) {
        this.store.saveEditableRequest(binding.id, {
          messageId: Number(messageId), senderId: input.senderId, operationId,
          turnId: receipt.turnId, mode: receipt.mode, text,
          ...(input.vkSentAtMs ? { vkSentAtMs: input.vkSentAtMs } : {}),
          ...(input.vkEditedAt ? { vkEditedAt: input.vkEditedAt } : {}),
          ...(request.author ? { author: request.author } : {}), ...prepared,
        });
      }
    } catch (error) {
      diagnosticEvent("input.adapter", { outcome: "failure", ...diagnosticError(error) });
      let reported = error;
      if (error instanceof ModelUnavailableForAccountError && error.diagnostic.operationId === operationId) {
        try { this.store.recordForegroundRejection(binding.id, { ...error.diagnostic, at: Date.now(),
          reason: "model-not-supported-for-account" }, binding); }
        catch { /* Diagnostic failure cannot turn a definite refusal into an unknown mutation. */ }
      }
      if ((error instanceof ActionRejectedError || error instanceof TaskNotOpenError) && this.desktop.isTaskArchived) {
        const archived = await this.desktop.isTaskArchived(binding).catch(() => false);
        if (archived) reported = new ActionRejectedError(
          "Сообщение не отправлено: эта VK-беседа привязана к архивной задаче Codex. "
          + "/open архив не восстановит. Отправь /detach, если старая беседа больше не нужна, либо выбери актуальную копию задачи в менеджере.",
        );
      }
      // A lost RPC acknowledgment is not necessarily a lost prompt. The native
      // userMessage clientId is the immutable operation ID sent to Codex.
      if (!(reported instanceof ActionRejectedError) && this.desktop.findAcceptedInput) {
        const acceptedTurn = await this.desktop.findAcceptedInput(binding, operationId).catch(() => null);
        if (acceptedTurn) {
          this.store.rememberAcceptedTurn(binding.id, acceptedTurn, operationId);
          accepted();
          this.store.setValue(`route-failure:${binding.id}`, null);
          this.files?.finish(binding.id, operationId, "accepted", acceptedTurn);
          diagnosticEvent("input.result", { outcome: "accepted", stage: "history-reconciled", turnId: acceptedTurn });
          this.store.enqueue(`accepted-after-timeout:${input.peerId}:${input.eventId}`, input.peerId,
            { text: "Codex принял запрос; подтверждение ответа задержалось. Ожидаю результат без повторной отправки.", silent: true }, binding.id);
          return;
        }
      }
      if (!(reported instanceof ActionRejectedError) &&
          (this.desktop.findQueuedSubmissionOutcome || this.desktop.findQueuedSubmission)) {
        const outcome = await this.desktop.findQueuedSubmissionOutcome?.(binding, operationId).catch(() => null) ?? null;
        if (outcome?.state === "rejected") {
          this.store.atomic(() => {
            this.store.settlePromptDispatch(operationId, "rejected");
            if (suggestionId) this.suggestions.releaseRejected(binding, suggestionId, operationId);
          });
          this.files?.finish(binding.id, operationId, "rejected");
          diagnosticEvent("input.result", { outcome: "rejected", stage: "history-reconciled" });
          throw new ActionRejectedError("Codex подтвердил отказ ранее неопределённого запроса. Повторной отправки не было.");
        }
        const submissionId = outcome?.state === "accepted" ? outcome.submissionId
          : outcome?.state === "unknown" ? null
          : await this.desktop.findQueuedSubmission?.(binding, operationId).catch(() => null) ?? null;
        if (submissionId) {
          this.store.atomic(() => {
            this.store.rememberQueuedInput(binding.id, operationId, submissionId);
            accepted();
            this.store.setValue(`route-failure:${binding.id}`, null);
            this.files?.markQueued(binding.id, operationId);
            this.files?.finish(binding.id, operationId, "accepted");
          });
          this.store.enqueue(`accepted-after-timeout:${input.peerId}:${input.eventId}`, input.peerId,
            { text: "Codex принял запрос в очередь; подтверждение задержалось. Ожидаю результат без повторной отправки.", silent: true }, binding.id);
          diagnosticEvent("input.result", { outcome: "accepted", stage: "history-reconciled", submissionId });
          return;
        }
      }
      // TaskNotOpenError is raised only after both command routes reject the
      // request before start/steer is dispatched. Treating it as uncertain
      // strands a prompt that Codex could not possibly have accepted and also
      // hides the actual routing failure behind the generic uncertainty check.
      if (reported instanceof TaskNotOpenError) {
        const current = this.store.getBinding(binding.id);
        if (current?.attached && current.peerId === input.peerId && sameTask(current, binding)
          && current.rolloutPath === binding.rolloutPath && this.store.streamGeneration(binding.id) === generation)
          this.store.noteRouteFailure(binding.id, Date.now(), "command");
      }
      const state = reported instanceof ActionRejectedError || reported instanceof TaskNotOpenError ? "rejected" : "uncertain";
      this.store.atomic(() => {
        this.store.settlePromptDispatch(operationId, state);
        if (suggestionId && state === "rejected") this.suggestions.releaseRejected(binding, suggestionId, operationId);
      });
      this.files?.finish(binding.id, operationId, state);
      diagnosticEvent("input.result", { outcome: state === "rejected" ? "rejected" : "unknown", ...diagnosticError(reported) });
      throw reported;
    }
  }

  private editTarget(input: BridgeInput, binding: Binding, text: string): (EditableVkRequest & { turnId: string }) | undefined {
    if (input.action || input.conversationTitle !== undefined || input.mergedEventIds || text.startsWith("/") || text === "Меню")
      throw new ActionRejectedError("Чтобы выполнить команду, отправь её отдельным сообщением. Правка осталась только в VK.");
    if (this.store.transferBlocksInput(binding.id)) throw new ActionRejectedError("Задача переносится. Правка осталась только в VK.");
    if (!text) throw new ActionRejectedError("Пустой запрос нельзя передать в Codex. Изменение осталось только в VK.");
    if (text.length > 16_000) throw new ActionRejectedError("Допустим текст до 16000 символов. Изменение осталось только в VK.");
    if (input.hasAttachments || input.attachmentError || input.attachments?.length) throw new ActionRejectedError("VKodex пока синхронизирует только правку текста. Вложения и контекст Codex не изменены.");
    const previous = this.store.editableRequest(binding.id);
    if (!previous) throw new ActionRejectedError("Нет подтверждённого запроса VK для замены. Изменение осталось только в VK.");
    if (previous.messageId !== input.editOfMessageId || previous.senderId !== input.senderId) {
      throw new ActionRejectedError("Отредактировано не последнее отправленное через VK сообщение. Изменение осталось только в VK; контекст Codex не затронут.");
    }
    if (previous.mode === "unconfirmed") throw new ActionRejectedError("Предыдущая правка ещё не подтверждена. Проверь историю в Codex. Новая правка не отправлена.");
    if (previous.vkEditedAt !== undefined && (!input.vkEditedAt || input.vkEditedAt <= previous.vkEditedAt)) {
      if (previous.text === text) return;
      throw new ActionRejectedError("Получена запоздалая правка или несколько версий за одну секунду. Замена в Codex не отправлена.");
    }
    if (previous.text === text) {
      if (input.vkEditedAt) this.store.saveEditableRequest(binding.id, { ...previous, vkEditedAt: input.vkEditedAt });
      return;
    }
    if (previous.inputFiles?.length) throw new ActionRejectedError("У исходного запроса были вложения. Правка осталась только в VK.");
    if (previous.mode === "steer") {
      throw new ActionRejectedError("Это сообщение было добавлено как уточнение внутри уже идущего хода. Codex не умеет безопасно заменить только такое уточнение; изменение осталось только в VK.");
    }
    if (previous.mode !== "start" || !previous.turnId || !previous.operationId) {
      throw new ActionRejectedError("Для этого сообщения нет подтверждённого отдельного хода Codex. Изменение осталось только в VK.");
    }
    if (!this.desktop.capabilities.editLastUserTurn || !this.desktop.editLastUserTurn)
      throw new ActionRejectedError("Этот клиент Codex не поддерживает замену хода. Правка осталась только в VK.");
    return { ...previous, turnId: previous.turnId, ...(input.vkEditedAt ? { vkEditedAt: input.vkEditedAt } : {}) };
  }

  private async handleTaskEdit(input: BridgeInput, binding: Binding, text: string,
    previous: EditableVkRequest & { turnId: string }, assertReady: () => void): Promise<boolean> {
    const generation = this.store.streamGeneration(binding.id);
    const matches = (mode: EditableVkRequest["mode"]) => {
      const current = this.store.byPeer(input.peerId);
      const saved = this.store.editableRequest(binding.id);
      return current?.attached && current.id === binding.id && sameTask(current, binding)
        && current.rolloutPath === binding.rolloutPath && this.store.streamGeneration(binding.id) === generation
        && saved?.mode === mode && saved.messageId === previous.messageId && saved.senderId === previous.senderId
        && saved.operationId === previous.operationId && saved.turnId === previous.turnId;
    };
    if (!matches("start")) throw new ActionRejectedError("Исходный запрос или привязка изменились. Правка осталась только в VK.");
    const request = {
      task: binding, operationId: previous.operationId, expectedOperationId: previous.operationId,
      expectedTurnId: previous.turnId, text, ...(previous.author ? { author: previous.author } : {}),
      ...(previous.outboxDir ? { outboxDir: previous.outboxDir } : {}),
      beforeSend: async () => {
        if (!await this.gate.check(input.peerId, true) || !matches("unconfirmed") || this.store.transferBlocksInput(binding.id)
          || this.store.bindingRepeaterRoute(binding.id))
          throw new ActionRejectedError("Доступ к задаче изменился. Замена запроса остановлена.");
        assertReady();
      },
    };
    // Reserve the original before any interrupt or edit. A crash or lost ACK
    // must not let a different VK revision repeat the same mutation.
    this.store.atomic(() => {
      this.store.expectEditedUser(binding.id, taskInput(request).text);
      this.store.saveEditableRequest(binding.id, { ...previous, mode: "unconfirmed" });
    });
    diagnosticEvent("input.adapter", { stage: "edit", outcome: "start", turnId: previous.turnId, operationId: previous.operationId });
    let result;
    try { result = await this.desktop.editLastUserTurn!(request); }
    catch (error) {
      if (matches("unconfirmed")) {
        this.store.clearExpectedEditedUser(binding.id);
        if (error instanceof ActionRejectedError || error instanceof TaskNotOpenError)
          this.store.saveEditableRequest(binding.id, previous);
      }
      throw error;
    }
    const { turnId, operationId } = result;
    return this.store.atomic(() => {
      if (!matches("unconfirmed")) throw new UncertainActionError();
      if (!turnId || !operationId || turnId === previous.turnId || operationId === previous.operationId
        || this.store.operationState(operationId) || this.store.isReplacedTurn(binding, turnId)) {
        this.store.clearExpectedEditedUser(binding.id);
        diagnosticEvent("input.result", { stage: "edit", outcome: "unknown", reason: "replacement-unconfirmed" });
        this.store.enqueue(`edit-unconfirmed:${binding.id}:${input.eventId}`, input.peerId, {
          text: "Не удалось подтвердить замену хода. Проверь историю в Codex. Прежний ответ сохранён, повторного запуска из VK не будет.",
        }, binding.id);
        return false;
      }
      this.store.recordOperation(operationId, binding, JSON.stringify([input.peerId, input.eventId]), binding.id);
      this.store.settlePromptDispatch(operationId, "accepted");
      this.store.settleAcceptedTurn(binding.id, previous.turnId);
      if (!observedTerminal(this.store, binding, turnId)) this.store.rememberAcceptedTurn(binding.id, turnId, operationId);
      this.store.confirmEditedUser(binding.id, turnId);
      this.store.deleteTurnDeliveries(binding, previous.turnId);
      this.store.saveEditableRequest(binding.id, { ...previous, text, operationId, turnId, mode: "start" });
      this.store.enqueue(`edit-confirmed:${binding.id}:${input.eventId}`, input.peerId, {
        text: "Запрос обновлён в Codex. Исправленный ход запущен заново. Изменения файлов, уже сделанные старым ходом, автоматически не отменяются.",
        silent: true,
      }, binding.id);
      diagnosticEvent("input.result", { stage: "edit", outcome: "accepted", turnId, operationId });
      return true;
    });
  }
}
