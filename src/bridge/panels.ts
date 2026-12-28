import { ApplicationRegistry } from "./applications.js";
import { sessionModelPage } from "./session-models.js";
import { sessionControls, sessionVerb, TASK_MENU_LABEL, type SessionControl } from "./session-controls.js";
import { createHash, randomUUID } from "node:crypto";
import { TaskSuggestions } from "./suggestions.js";
import type { GoalResumeProof } from "../core/codex-tasks.js";
import { goalUuid, isGoalResumeProof, sameGoalProof } from "../core/goal-resume.js";
import path from "node:path";
import { TASK_CATALOG_REFRESH_MS, ActionRejectedError, DesktopUnavailableError, NativeGoalReceiptUnavailableError, TaskNotOpenError, UncertainActionError, sameTask, taskCapabilities, taskKey, type AccountUsage, type CodexTasks, type DesktopCapabilities, type DesktopModel, type DesktopProject, type GoalContinuationReceipt, type TaskDetails, type TaskGoal, type TaskGoalStatus } from "../core/codex-tasks.js";
import { comparablePath } from "../core/paths.js";
import type { Binding, BridgeChat, BridgeHealthSnapshot, BridgeInput, Button, ManagerAction, OwnerAccess, PanelAction, TaskTransferRecord, View } from "./contracts.js";
import { MENU_BUTTON, taskChatTitle, typedButton } from "./contracts.js";
import { AccessGate } from "./delivery.js";
import { BridgeStore } from "./store.js";
import { nativeDenials, readbackNotice } from "./delivery-readback.js";
import { formatHealthSummary } from "./health.js";
import { boundedInteractiveView, inlineMenu, pageSize, taskCardLines, taskDeliveryLine, type MenuItem } from "./interactive-view.js";
import { TaskTransfers, transferStatus, type TransferredGoalUsage } from "./transfers.js";
import { commandModel, commandPage, commandProject, commandSource, modelCommandNames } from "./command-selectors.js";

interface PanelState {
  id: string;
  messageKey: string;
  bindingId: string | null;
  generation?: number;
  view: "home" | "applications" | "projects" | "limitsReset" | "move" | "moveProject" | "moveSource" | "moveSourceProject" | "moveSourceConfirm" | "moveSourceConflict" | "models" | "efforts" | "goal" | "goalObjective" | "goalBudget" | "goalBudgetInput" | "goalClear" | "rename" | "renameConfirm" | "archive" | "share";
  page: number;
  applicationIndex?: string;
  model?: string;
  modelOptions?: readonly DesktopModel[];
  title?: string;
  goalObjective?: string;
  goalTokenBudget?: number | null;
  /** Stable goal identity and editable fields, captured when this panel was shown. */
  goalBaselineKey?: string | null;
  goalResumeUpdatedAt?: number;
  goalResumeProof?: GoalResumeProof;
  targetSourceId?: string;
  targetSourceLabel?: string;
  targetProjectId?: string | null;
  targetProjectTitle?: string;
  sourceProjectId?: string;
  sourceProjectTitle?: string;
  sourceProjectRoots?: string[];
  resetSourceId?: string;
  resetSourceLabel?: string;
  resetAccountLabel?: string;
  resetOperationId?: string;
  note?: string;
  expiresAt: number;
  tokens: Record<string, { id: string; expiresAt: number }>;
}

// Follow-up screens inherit the permission of their entry point. Manager
// and recovery operations have separate checks and must remain reachable
// even if starting another operation is no longer possible.
function requiredPanelControl(command: PanelAction["command"], options: DesktopCapabilities): SessionControl | undefined {
  switch (command) {
    case "applications": case "health": case "projects": case "renameVk":
    case "moveSourceResume": case "moveSourceCancel": case "moveSourceConflict": case "moveSourceConflictApply":
      return undefined;
    case "limitsReset": case "limitsResetApply": return "limits";
    case "moveProject": case "moveProjectApply":
      if (!options.moveTask) throw new ActionRejectedError("Перенос между проектами недоступен в текущем подключении.");
      return "move";
    case "moveSource": case "moveSourceSelect": case "moveSourceProject": case "moveSourceConfirm": case "moveSourceApply":
      if (!options.transferTask) throw new ActionRejectedError("Перенос между каталогами Codex недоступен.");
      return "move";
    case "efforts": return "models";
    case "goalObjective": case "goalBudget": case "goalBudgetInput": case "goalApply": case "goalPause":
    case "goalResume": case "goalClear": case "goalClearApply": return "goal";
    case "renameApply": return "rename";
    case "archiveApply": return "archive";
    default: return command;
  }
}

function transferRecovery(transfer: TaskTransferRecord | null | undefined) {
  if (!transfer || ["complete", "cancelled"].includes(transfer.phase)) return [];
  if (transfer.phase === "switched") return [transfer.blockedReason === "sourceChanged"
    ? { label: "Разрешить конфликт", command: "moveSourceConflict" as const, argument: "conflict" }
    : { label: "Повторить архивацию", command: "moveSourceResume" as const, argument: "resume" }];
  return [
    { label: "Продолжить перенос", command: "moveSourceResume" as const, argument: "resume" },
    { label: "Отменить перенос", command: "moveSourceCancel" as const, argument: "cancel" },
  ];
}

interface RenameState {
  title: string;
  liveTitleUpdated: boolean;
  vkTitleUpdated: boolean;
  origin?: "vk" | "codex";
  attempts?: number;
  retryAt?: number;
}

interface GoalContinuationState {
  operationId: string;
  taskKey: string;
  goalCreatedAt: number | null;
  phase: "activating" | "sending" | "accepted" | "statusOnlyActive" | "rejected" | "uncertain";
  /** Route generation at activation; older markers omit it and stay unproved. */
  generation?: number;
  /** Owner-observed status only, never a receipt that goal activation started a turn. */
  observedStatus?: TaskDetails["status"];
  /** Optional so pre-receipt durable markers from earlier releases remain readable. */
  receipt?: GoalContinuationReceipt;
  proof?: GoalResumeProof;
  requestedAt?: number;
}

function validGoalContinuationReceipt(value: unknown): value is GoalContinuationReceipt {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const receipt = value as Record<string, unknown>;
  return ["started", "alreadyRunning"].includes(String(receipt.mode))
    && typeof receipt.turnId === "string" && receipt.turnId.length > 0;
}

function validGoalContinuation(value: unknown): value is GoalContinuationState {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return typeof record.operationId === "string" && record.operationId.length > 0
    && typeof record.taskKey === "string" && record.taskKey.length > 0
    && (record.goalCreatedAt === null || typeof record.goalCreatedAt === "number" && Number.isFinite(record.goalCreatedAt))
    && ["activating", "sending", "accepted", "statusOnlyActive", "rejected", "uncertain"].includes(String(record.phase))
    && (record.generation === undefined || Number.isSafeInteger(record.generation) && Number(record.generation) >= 0)
    && (record.proof === undefined || isGoalResumeProof(record.proof) && goalUuid(record.operationId)
      && Number.isSafeInteger(record.requestedAt) && Number(record.requestedAt) > 0 && record.generation !== undefined)
    && (record.observedStatus === undefined || typeof record.observedStatus === "string" && Object.hasOwn(statuses, record.observedStatus))
    && (record.receipt === undefined || validGoalContinuationReceipt(record.receipt));
}

const unknownDetails: TaskDetails = { status: "unavailable", workspace: null, model: null, effort: null, nextModel: null, nextEffort: null, context: null };
const statuses: Record<TaskDetails["status"], string> = { running: "Выполняется", idle: "Ожидает сообщения", failed: "Ход завершился с ошибкой", interrupted: "Ход остановлен", approval: "Нужен ответ или подтверждение", unavailable: "состояние агента неизвестно" };
const short = (text: string, length = 120): string => text.replace(/\s+/gu, " ").trim().slice(0, length);
const projectRoots = (project: DesktopProject): string[] => [...(project.workspaceRoots?.length ? project.workspaceRoots : project.workspace ? [project.workspace] : [])];
const sameProject = (left: DesktopProject, right: DesktopProject): boolean => left.title === right.title
  && projectRoots(left).length === projectRoots(right).length
  && projectRoots(left).every((root, index) => comparablePath(root) === comparablePath(projectRoots(right)[index]!));
function projectCreationKey(sourceId: string, targetSourceId: string, project: DesktopProject): string {
  const digest = createHash("sha256").update(JSON.stringify([sourceId, targetSourceId, project.id, project.title,
    projectRoots(project).map(root => comparablePath(root))])).digest("hex");
  return `${digest.slice(0, 8)}-${digest.slice(8, 12)}-5${digest.slice(13, 16)}-a${digest.slice(17, 20)}-${digest.slice(20, 32)}`;
}
const number = (value: number): string => Math.round(value).toLocaleString("ru-RU");
const goalStatuses: Record<TaskGoalStatus, string> = {
  active: "Выполняется",
  paused: "На паузе",
  blocked: "Заблокирована",
  usageLimited: "Остановлена лимитом аккаунта",
  budgetLimited: "Исчерпан бюджет цели",
  complete: "Завершена",
};
function goalIntentKey(goal: TaskGoal | null): string | null {
  if (!goal) return null;
  return createHash("sha256").update(JSON.stringify([goal.threadId, goal.objective, goal.status,
    goal.tokenBudget, goal.createdAt])).digest("hex");
}
// An older resume must not apply after a pause → resume → pause cycle.
// A running goal's usage updates must still allow the user to pause it.
function sameResumeRevision(expected: TaskGoal, current: TaskGoal | null): boolean {
  return current !== null && current.updatedAt === expected.updatedAt && goalIntentKey(current) === goalIntentKey(expected)
    && sameGoalProof(expected.resumeProof, current.resumeProof);
}
const elapsed = (seconds: number): string => {
  if (seconds < 60) return `${seconds} сек.`;
  if (seconds < 3_600) return `${Math.floor(seconds / 60)} мин.`;
  if (seconds < 86_400) return `${Math.floor(seconds / 3_600)} ч. ${Math.floor(seconds % 3_600 / 60)} мин.`;
  return `${Math.floor(seconds / 86_400)} дн. ${Math.floor(seconds % 86_400 / 3_600)} ч.`;
};
export function taskGoalText(goal: TaskGoal | null): string {
  if (!goal) return "Цель Codex не задана.\n\nЦель позволяет агенту автономно продолжать работу между ходами до завершения, паузы или исчерпания лимита.";
  const remaining = goal.tokenBudget === null ? null : Math.max(0, goal.tokenBudget - goal.tokensUsed);
  const objective = goal.objective.length > 2_500 ? `${goal.objective.slice(0, 2_500)}\n… (формулировка сокращена в VK)` : goal.objective;
  return [
    "Цель Codex",
    `Статус: ${goalStatuses[goal.status]}`,
    "",
    objective,
    "",
    `Израсходовано: ${number(goal.tokensUsed)} токенов`,
    goal.tokenBudget === null ? "Бюджет: без ограничения" : `Бюджет: ${number(goal.tokenBudget)} · осталось ${number(remaining!)} токенов`,
    `Время работы: ${elapsed(goal.timeUsedSeconds)}`,
    "",
    "Завершённой цель отмечает сам агент после проверки результата.",
  ].join("\n");
}
const renameRetryDelay = (attempts: number): number => Math.min(30 * 60_000, 30_000 * 2 ** Math.min(Math.max(0, attempts - 1), 6));
export const taskDeepLink = (threadId: string): string => `codex://threads/${encodeURIComponent(threadId)}`;

export function taskFailureText(failure: TaskDetails["failure"]): string | null {
  if (failure === "usageLimit") return "Codex остановлен: исчерпан лимит аккаунта этого каталога. /limits — проверить аккаунт и время сброса. Перенос в другой каталог доступен через меню; автоматически аккаунт не меняется.";
  if (failure === "serverOverloaded") return "Codex остановлен: выбранная модель временно перегружена. Выбери другую модель через меню или повтори позже; прежний ход автоматически не дублируется.";
  if (failure === "systemError") return "Codex сообщает системную ошибку. Ход сейчас не выполняется. Подробности доступны в приложении Codex; сообщение можно повторить после устранения причины.";
  return null;
}

const duration = (minutes: number): string => minutes % 1_440 === 0 ? `${minutes / 1_440} дн.` : minutes % 60 === 0 ? `${minutes / 60} ч.` : `${minutes} мин.`;
const resetTime = (seconds: number): string => new Intl.DateTimeFormat("ru-RU", { dateStyle: "short", timeStyle: "short" }).format(new Date(seconds * 1_000));
export function accountUsageText(usages: readonly AccountUsage[]): string {
  const lines = ["Лимиты Codex"];
  for (const [index, usage] of usages.entries()) {
    if (index > 0) lines.push("", "────────");
    lines.push("", `Каталог: ${usage.sourceLabel ?? "не указан"}`, `Аккаунт: ${usage.accountLabel ?? "не определён"}`, `Тариф: ${usage.planType ?? "не указан"}`);
    for (const limit of usage.limits) {
      const reserve = limit.id === "base_model_inference";
      const label = limit.id === "codex" ? "Codex" : reserve ? "Luna Reserve" : limit.name ?? limit.id;
      lines.push("", label);
      if (reserve) lines.push("Резерв GPT-5.6 Luna после исчерпания обычного лимита.");
      for (const window of [limit.primary, limit.secondary].filter((item): item is NonNullable<typeof item> => !!item).sort((left, right) => left.windowMinutes - right.windowMinutes)) {
        lines.push(`${duration(window.windowMinutes)}: использовано ${window.usedPercent.toFixed(1)}% · осталось ${(100 - window.usedPercent).toFixed(1)}%`, `Сброс: ${resetTime(window.resetsAt)}`);
      }
    }
    if (usage.credits) lines.push("", usage.credits.unlimited ? "Кредиты: без ограничений" : usage.credits.hasCredits ? `Кредиты: ${usage.credits.balance ?? "доступны"}` : "Кредиты: нет");
    if (usage.resetCredits !== null) lines.push(`Доступных сбросов лимита: ${usage.resetCredits}`);
  }
  lines.push("", "Это аккаунтные лимиты Codex. Заполнение контекста конкретной задачи показывается в её меню отдельно.");
  return lines.join("\n");
}

export class TaskPanels {
  readonly transfers: TaskTransfers;
  private readonly startedAt = Date.now();
  private readonly live = new Map<string, TaskDetails>();
  private readonly renameSyncing = new Set<string>();
  private automaticRename: Promise<void> | null = null;
  private lastCatalogAt = 0;
  private readonly resuming = new Set<string>();
  private lastGoalReadback = 0;
  private catalogCount: number | null = null;

  constructor(private readonly access: OwnerAccess, private readonly desktop: CodexTasks, private readonly chat: BridgeChat, private readonly store: BridgeStore,
    private readonly gate: AccessGate, private readonly healthCheck?: () => Promise<BridgeHealthSnapshot>,
    private readonly beforeReveal?: (binding: Binding) => Promise<void>,
    private readonly suggestions = new TaskSuggestions(store), private readonly applications = new ApplicationRegistry()) {
    this.transfers = new TaskTransfers(store, desktop);
  }

  observe(bindingId: string, details: TaskDetails): void {
    this.live.set(bindingId, details);
    const key = `task-details:${bindingId}`;
    if (JSON.stringify(this.store.getValue(key)) !== JSON.stringify(details)) this.store.setValue(key, details);
    this.recordGoalObservation(bindingId, details.status);
    const rename = this.store.getValue<RenameState>(`rename:${bindingId}`);
    if (rename && details.title) {
      const liveTitleUpdated = details.title === rename.title;
      if (liveTitleUpdated !== rename.liveTitleUpdated) this.store.setValue(`rename:${bindingId}`, { ...rename, liveTitleUpdated });
    }
  }

  disconnected(bindingId: string, taskNotOpen = false): void {
    this.live.delete(bindingId);
    if (!taskNotOpen) return;
    const key = `task-details:${bindingId}`;
    const previous = this.store.getValue<TaskDetails>(key) ?? unknownDetails;
    if (previous.status !== "unavailable") this.store.setValue(key, { ...previous, status: "unavailable" });
    this.recordGoalObservation(bindingId, "unavailable");
  }

  private recordGoalObservation(bindingId: string, status: TaskDetails["status"]): void {
    const binding = this.store.getBinding(bindingId);
    if (!binding) return;
    const marker = this.goalContinuationMarker(binding);
    if (!marker || marker === "malformed" || marker.phase !== "statusOnlyActive" ||
      marker.taskKey !== taskKey(binding) || marker.generation === undefined ||
      marker.generation !== this.store.streamGeneration(bindingId) || marker.observedStatus === status) return;
    this.store.setValue(`goal-continuation:${bindingId}`, { ...marker, observedStatus: status } satisfies GoalContinuationState);
  }

  async tick(): Promise<void> {
    if (this.applications.codexDisconnected) return;
    this.transfers.tick();
    if (this.desktop.goalResumeResult && Date.now() - this.lastGoalReadback >= 15_000) {
      this.lastGoalReadback = Date.now();
      await this.reconcileGoalResumes();
      if (this.applications.codexDisconnected) return;
    }
    if (Date.now() - this.lastCatalogAt > TASK_CATALOG_REFRESH_MS) {
      this.lastCatalogAt = Date.now();
      try {
        const tasks = await this.desktop.listTasks();
        if (this.applications.codexDisconnected) return;
        this.catalogCount = tasks.length;
        for (const binding of this.store.bindings()) {
          const task = tasks.find(task => sameTask(task, binding));
          if (!task) continue;
          const rename = this.store.getValue<RenameState>(`rename:${binding.id}`);
          if (task.title !== binding.title || !rename || rename.title !== task.title) {
            this.store.setValue(`rename:${binding.id}`, {
              title: task.title,
              liveTitleUpdated: this.live.get(binding.id)?.title === task.title,
              vkTitleUpdated: false,
              origin: "codex",
              attempts: 0,
              retryAt: 0,
            } satisfies RenameState);
          }
          if (task.title !== binding.title || task.sourceLabel !== binding.sourceLabel || task.rolloutPath !== binding.rolloutPath) this.store.ensureBinding(task);
        }
      } catch { this.catalogCount = null; }
    }
    if (!this.applications.codexDisconnected) this.scheduleAutomaticRename();
    for (const binding of this.store.bindings()) {
      if (!binding.attached || binding.peerId === null) this.live.delete(binding.id);
    }
  }

  /** Shared snapshot, independent of the owner's pending rename/goal/model screen. */
  async sharedMenu(input: BridgeInput): Promise<void> {
    const binding = this.bound(input.peerId, this.store.byPeer(input.peerId)?.id ?? null);
    const generation = this.store.streamGeneration(binding.id);
    let note = "";
    try { await this.refresh(binding); }
    catch { note = "Не удалось обновить состояние Codex. Показаны последние известные данные."; }
    // An asynchronous inspect must not publish a different task after a rebind.
    const current = this.assertShortcutBinding(input.peerId, binding, generation);
    const suggestion = this.suggestions.menuButton(current);
    this.store.enqueue(`shared-menu:${input.peerId}:${input.eventId}`, input.peerId,
      boundedInteractiveView({
        text: [this.cardText(current, "viewer"), note,
          "Режим просмотра. Управление задачей доступно владельцу VKodex."].filter(Boolean).join("\n\n"),
        buttons: [{ label: "Обновить", action: MENU_BUTTON.action }, ...(suggestion ? [suggestion] : [])], silent: true,
      }), binding.id, "panel");
  }

  async text(input: BridgeInput): Promise<boolean> {
    const text = input.text.trim();
    const healthRequested = input.peerId === this.access.ownerId && text === "/health";
    if (["/menu", "/status", "Меню"].includes(text) || (input.peerId === this.access.ownerId && ["/start", "/health"].includes(text))) {
      if (healthRequested) await this.healthCheck?.();
      await this.home(input.peerId, undefined, true);
      return true;
    }
    if (input.peerId === this.access.ownerId && input.senderId === this.access.ownerId && input.editOfMessageId === undefined) {
      const [verb, ...words] = text.split(/\s+/u);
      if (verb === "/apps") {
        if (words.length > 1) throw new ActionRejectedError("Используй /apps или /apps <страница>.");
        this.renderApplications(commandPage(words[0]), true);
        return true;
      }
      if (this.applications.codexDisconnected) return false;
    }
    if (input.senderId === this.access.ownerId && text === sessionVerb("limits")) {
      this.checkLimitsAccess();
      const binding = this.store.byPeer(input.peerId);
      const state = this.newState(input.peerId, binding?.id ?? null, "home", true);
      await this.runAction(input, { type: "panel", screenId: state.id, command: "limits" }, state);
      return true;
    }
    if (input.senderId === this.access.ownerId && input.editOfMessageId === undefined && await this.shortcut(input, text)) return true;
    // Help and unknown slash commands belong to TaskManager. In particular,
    // they must not be consumed as a pending rename value.
    if (text.startsWith("/") && text !== "/cancel") return false;
    const state = this.state(input.peerId);
    if (!state || !["rename", "renameConfirm", "goalObjective", "goalBudgetInput"].includes(state.view)) return false;
    if (text === "/cancel") { await this.home(input.peerId); return true; }
    if (state.expiresAt <= Date.now()) { await this.home(input.peerId); throw new ActionRejectedError("Время ввода истекло. Текст не отправлен агенту; открой действие заново."); }
    const binding = this.bound(input.peerId, state.bindingId);
    this.checkScreen(binding, state);
    const required = state.view === "rename" || state.view === "renameConfirm" ? "rename" : "goal";
    if (!this.taskControls(binding, state.view).permitted(required, false)) this.unavailableAction(required);
    if (state.view === "goalObjective") {
      if (!text || text.length > 8_000 || /\x00/u.test(text)) throw new ActionRejectedError("Цель должна содержать от 1 до 8000 символов. /cancel — отмена.");
      const current = await this.goal(binding);
      if (state.goalBaselineKey === undefined || goalIntentKey(current) !== state.goalBaselineKey)
        throw new ActionRejectedError("Цель изменилась во время ввода. Обнови /goal и проверь её состояние.");
      const next = this.newState(input.peerId, binding.id, "goalBudget");
      next.goalObjective = text.trim(); next.goalTokenBudget = current?.tokenBudget ?? null;
      next.goalBaselineKey = state.goalBaselineKey;
      this.showGoalBudget(binding, next);
      return true;
    }
    if (state.view === "goalBudgetInput") {
      const raw = text.replace(/[\s_]/gu, "");
      if (!/^\d+$/u.test(raw)) throw new ActionRejectedError("Пришли целое число токенов от 1 до 100 000 000. /cancel — отмена.");
      const tokenBudget = Number(raw);
      if (!Number.isSafeInteger(tokenBudget) || tokenBudget <= 0 || tokenBudget > 100_000_000) throw new ActionRejectedError("Лимит цели должен быть от 1 до 100 000 000 токенов. /cancel — отмена.");
      if (!state.goalObjective || state.goalBaselineKey === undefined) throw new ActionRejectedError("Формулировка цели потеряна. Открой /goal и начни заново.");
      await this.applyGoal(binding, state.goalObjective, tokenBudget, state.goalBaselineKey);
      return true;
    }
    if (state.view === "renameConfirm") throw new ActionRejectedError("Подтверди название кнопкой или отправь /cancel. Текст не отправлен агенту.");
    if (!text || text.length > 120 || /[\r\n\x00-\x1f]/u.test(text)) throw new ActionRejectedError("Название должно быть одной строкой от 1 до 120 символов. /cancel — отмена.");
    const next = this.newState(input.peerId, binding.id, "renameConfirm"); next.title = text;
    this.show(input.peerId, next, { text: `Переименовать задачу Codex и связанную VK-беседу?\n\n${short(binding.title)}\n→ ${text}\n\nВ VK сохранится префикс [VKodex]. Открытое окно Codex может продолжить показывать старое имя; его состояние проверяется отдельно.`, buttons: [this.button(input.peerId, next, "Переименовать", "renameApply", { title: text }), this.button(input.peerId, next, "Отмена", "home")] });
    return true;
  }

  // Preview and execution share the local admission check. Listing buttons
  // must neither consume confirmations nor make a request to the client.
  private checkedPanel(input: BridgeInput, action: PanelAction) {
    const state = this.state(input.peerId);
    if (!state || state.id !== action.screenId || state.expiresAt <= Date.now()) throw new ActionRejectedError("Это меню устарело. Открой /menu заново.");
    if ((action.bindingId ?? null) !== state.bindingId) throw new ActionRejectedError("Кнопка относится к другой задаче.");
    if (state.bindingId || input.peerId !== this.access.ownerId || !["applications", "home", "health"].includes(action.command))
      this.applications.requireCodex();
    if (state.bindingId) {
      const task = this.bound(input.peerId, state.bindingId);
      // These two refreshes discard all old choices and read a fresh
      // snapshot. In particular the owner must be able to inspect a goal
      // whose previous continuation became uncertain across a reconnect.
      if (action.command !== "home" && action.command !== "goal") this.checkScreen(task, state);
      const options = this.taskOptions(task);
      const key = requiredPanelControl(action.command, options);
      if (key) {
        const control = this.taskControls(task, state.view, options).resolve(input, () => key);
        if (control?.status !== "ready" || control.key !== key) this.unavailableAction(key);
      }
      this.checkTransfer(task, action.command);
    }
    if (action.command === "applications" && (state.bindingId || input.peerId !== this.access.ownerId ||
        input.senderId !== this.access.ownerId || !state.applicationIndex || state.applicationIndex !== this.applicationIndex()))
      throw new ActionRejectedError("Список приложений изменился. Открой /apps.");
    if (action.command === "health" && !this.healthCheck)
      throw new ActionRejectedError("Активная health-проверка недоступна в этом запуске.");
    if (action.command === "limits") this.checkLimitsAccess();
    if (action.command === "limitsReset" || action.command === "limitsResetApply") this.checkResetAccess(input);
    return state;
  }

  availableAction(input: BridgeInput, action: PanelAction): boolean {
    try { this.checkedPanel(input, action); return true; }
    catch (error) {
      if (error instanceof ActionRejectedError) return false;
      throw error;
    }
  }

  async action(input: BridgeInput, action: PanelAction): Promise<void> {
    await this.runAction(input, action, this.checkedPanel(input, action));
  }

  private async shortcut(input: BridgeInput, text: string): Promise<boolean> {
    if (!text.startsWith("/")) return false;
    const [verb, ...words] = text.split(/\s+/u);
    if (verb === "/sources" && !words.length) {
      const sources = this.desktop.listSources?.() ?? [{ id: "", label: "Основной" }];
      this.reply(input, { text: sources.map(source => `${source.label} · ${source.id || ".codex"}`).join("\n") });
      return true;
    }
    if (verb === "/projects" && words.length <= 1) {
      const page = commandPage(words[0]);
      const binding = this.store.byPeer(input.peerId);
      const generation = binding ? this.store.streamGeneration(binding.id) : 0;
      const projects = await this.desktop.listProjects(binding ? binding.sourceId ?? "" : undefined);
      if (binding) this.assertShortcutBinding(input.peerId, binding, generation);
      else this.applications.requireCodex();
      this.reply(input, { text: `Проекты Codex · ${projects.length}\n\n${projects.slice(page * 10, page * 10 + 10)
        .map(project => `${short(project.title)}\n${project.id}`).join("\n\n").slice(0, 3_500) || "На этой странице проектов нет."}` });
      return true;
    }
    const binding = this.store.byPeer(input.peerId);
    const raw = text.slice((verb ?? "").length).trimStart();
    const [first, second, third] = words;
    const state: PanelState = { id: "", messageKey: "", bindingId: binding?.id ?? null, view: "home", page: 0, expiresAt: 0, tokens: {} };
    if (verb === sessionVerb("limits") && first === "reset") {
      if (words.length > 2 || !second && !binding) throw new ActionRejectedError("Формат: /limits reset <каталог из /sources>.");
      const sourceId = second ? commandSource(this.desktop.listSources?.() ?? [], second).id : binding!.sourceId ?? "";
      await this.runAction(input, { type: "panel", screenId: state.id, command: "limitsReset", sourceId }, state);
      return true;
    }
    if (!binding) return false;
    const generation = this.store.streamGeneration(binding.id);
    const action = { type: "panel" as const, screenId: "", bindingId: binding.id };
    const run = (command: PanelAction["command"], args?: Partial<PanelAction>, projectSelector?: string): Promise<void> => {
      this.assertShortcutBinding(input.peerId, binding, generation);
      return this.runAction(input, { ...action, command, ...args }, state, projectSelector);
    };
    const control = this.taskControls(binding).resolve(input);
    if (control?.status === "stale") throw new ActionRejectedError("Кнопка устарела. Открой /menu заново.");
    if (control?.status === "invalid" && control.key !== "select") throw new ActionRejectedError("У команды " + verb + " нет параметров.");
    if (control?.status === "unavailable") this.unavailableAction(control.key);
    const intent = control?.key ?? verb;
    switch (intent) {
      case "openDesktop":
        await run("openDesktop");
        return true;
      case "select": {
        if (!first || words.length > 2) throw new ActionRejectedError("Формат: /model <модель> [уровень]. Список: /models.");
        if (this.store.transferBlocksInput(binding.id)) throw new ActionRejectedError("Перенос ещё выполняется. /menu покажет этап.");
        const selection = commandModel(await this.desktop.listModels(binding), first, second);
        state.model = selection.model;
        await run("select", selection);
        return true;
      }
      case "models":
        if (words.length > 1) throw new ActionRejectedError("Формат: /models [страница].");
        await run("models", { page: commandPage(first) });
        return true;
      case "rename":
        if (!raw) { await run("rename"); return true; }
        if (/^[^\r\n\x00-\x1f]{1,120}$/u.test(raw)) {
          state.view = "renameConfirm"; state.title = raw;
          await run("renameApply", { title: raw });
          return true;
        }
        throw new ActionRejectedError("Название должно быть одной строкой от 1 до 120 символов.");
      case "/rename-vk": {
        const rename = this.renameState(binding);
        if (raw || !rename) throw new ActionRejectedError("Формат: /rename-vk. Повтор доступен после незавершённого переименования VK.");
        await run("renameVk", { title: rename.title });
        return true;
      }
      case "archive": case "share": case "path": case "link": case "export":
        await run(intent);
        return true;
      case "goal": {
        if (!first) { await run("goal"); return true; }
        if (first === "set") {
          const match = /^set\s+(keep|none|[1-9]\d*)\s+([\s\S]+)$/u.exec(raw);
          if (!match || match[2]!.length > 8_000 || /\x00/u.test(match[2]!)) throw new ActionRejectedError("Формат: /goal set <keep|none|число> <текст цели до 8000 символов>.");
          const budget = match[1]!;
          if (/^\d/u.test(budget) && Number(budget) > 100_000_000) throw new ActionRejectedError("Бюджет цели должен быть от 1 до 100 000 000 токенов.");
          const current = await this.goal(binding);
          state.view = "goalBudget"; state.goalObjective = match[2]!.trim(); state.goalBaselineKey = goalIntentKey(current);
          await run("goalApply", { tokenBudget: budget === "keep" ? current?.tokenBudget ?? null : budget === "none" ? null : Number(budget) });
          return true;
        }
        if (words.length !== 1 || !["pause", "resume", "clear"].includes(first ?? "")) {
          throw new ActionRejectedError("Формат: /goal pause, /goal resume, /goal clear или /goal set <бюджет> <текст>.");
        }
        const baseline = first === "resume" ? await this.goalForPanel(binding) : await this.goal(binding);
        state.view = "goal"; state.goalBaselineKey = goalIntentKey(baseline);
        if (baseline) state.goalResumeUpdatedAt = baseline.updatedAt;
        if (baseline?.resumeProof) state.goalResumeProof = baseline.resumeProof;
        await run(first === "pause" ? "goalPause" : first === "resume" ? "goalResume" : "goalClear");
        return true;
      }
      case "move":
        if (!first) { await run("move"); return true; }
        if (first === "project") {
          requiredPanelControl("moveProject", this.taskOptions(binding));
          const selector = raw.slice(first.length).trim();
          if (!selector) await run("moveProject");
          else {
            const projectId = selector === "none" ? null : commandProject(await this.desktop.listProjects(binding.sourceId ?? ""), selector).id;
            state.view = "moveProject";
            await run("moveProjectApply", { projectId });
          }
          return true;
        }
        if (first === "source" && words.length <= 3) {
          if (!second) await run("moveSource");
          else {
            requiredPanelControl("moveSource", this.taskOptions(binding));
            const source = commandSource(this.desktop.listSources?.() ?? [], second);
            state.view = "moveSource";
            await run("moveSourceSelect", { sourceId: source.id }, third);
          }
          return true;
        }
        if (words.length === 1 && ["resume", "cancel", "conflict"].includes(first)) {
          await run(first === "resume" ? "moveSourceResume" : first === "cancel" ? "moveSourceCancel" : "moveSourceConflict");
          return true;
        }
        throw new ActionRejectedError("Формат: /move project [ID|none], /move source [каталог [ID проекта|none]], /move resume, /move cancel или /move conflict.");
      default: return false;
    }
  }

  private checkScreen(binding: Binding, state: PanelState): void {
    if ((state.generation ?? 0) !== this.store.streamGeneration(binding.id))
      throw new ActionRejectedError("Привязка задачи изменилась. Открой /menu заново.");
  }

  private assertShortcutBinding(peerId: number, binding: Binding, generation: number): Binding {
    this.applications.requireCodex();
    const current = this.bound(peerId, binding.id);
    if (!sameTask(current, binding) || current.rolloutPath !== binding.rolloutPath || this.store.streamGeneration(current.id) !== generation) {
      throw new ActionRejectedError("Привязка задачи изменилась. Обнови /menu и повтори команду.");
    }
    return current;
  }

  // A command may start before a screen exists. Capture the prior screen
  // too, so a slow response cannot overwrite a newer menu in that peer.
  private panelScope(peerId: number, state: PanelState) {
    const screen = state.id || this.state(peerId)?.id;
    const binding = state.bindingId ? this.bound(peerId, state.bindingId) : undefined;
    const generation = binding && !state.id ? this.store.streamGeneration(binding.id) : state.generation ?? 0;
    const check = () => {
      const current = this.state(peerId);
      if (screen !== current?.id || state.id && current && current.expiresAt <= Date.now())
        throw new ActionRejectedError("Это меню устарело. Открой /menu заново.");
      if (binding) this.assertShortcutBinding(peerId, binding, generation);
      else if (peerId !== this.access.ownerId) throw new ActionRejectedError("Привязка задачи изменилась. Открой /menu заново.");
    };
    check();
    return { binding, check };
  }

  private checkLimitsAccess() {
    if (!this.managerOptions.limits)
      throw new ActionRejectedError("Данные о лимитах недоступны в этом подключении.");
  }

  private checkResetAccess(input: BridgeInput) {
    if (input.senderId !== this.access.ownerId || !this.managerOptions.limits ||
        !this.desktop.capabilities.usageReset || !this.desktop.consumeUsageReset)
      throw new ActionRejectedError("Сброс лимита недоступен в этом подключении.");
  }

  private checkTransfer(binding: Binding, command: PanelAction["command"]) {
    if (["moveProjectApply", "select", "renameApply", "archiveApply", "goalApply", "goalPause", "goalResume", "goalClearApply"].includes(command)
        && this.store.transferBlocksInput(binding.id))
      throw new ActionRejectedError("Перенос ещё выполняется. Изменения задачи доступны после его завершения; /menu показывает этап.");
  }

  private async runAction(input: BridgeInput, action: PanelAction, state: PanelState, projectSelector?: string): Promise<void> {
    // A copied token still needs its original authorization, but a text
    // message doesn't identify a VK card to edit. Reply at the bottom.
    const copied = state.bindingId !== null && input.action !== undefined && typedButton(input.text) === input.action;
    const fresh = !action.screenId || copied;
    const nextPanel = (view: PanelState["view"]) => this.newState(input.peerId, state.bindingId, view, fresh);
    if (action.command === "applications") {
      this.renderApplications(action.page ?? 0, false);
      return;
    }
    if (action.command === "home") { await this.home(input.peerId, undefined, fresh); return; }
    if (action.command === "health" && input.peerId === this.access.ownerId) {
      if (!this.healthCheck) throw new ActionRejectedError("Активная health-проверка недоступна в этом запуске.");
      await this.healthCheck();
      this.renderManager(state);
      return;
    }
    if (action.command === "limits" && input.senderId === this.access.ownerId) {
      await this.renderLimits(input.peerId, copied ? nextPanel("home") : state);
      return;
    }
    if (action.command === "limitsReset" || action.command === "limitsResetApply") {
      this.checkResetAccess(input);
      const scope = this.panelScope(input.peerId, state);
      if (action.command === "limitsReset") {
        if (action.sourceId === undefined) throw new ActionRejectedError("Каталог для сброса лимита не определён.");
        const task = this.usageResetTask(input.peerId, state.bindingId, action.sourceId);
        const usages = await this.desktop.accountUsage!(state.bindingId ? task : undefined);
        scope.check();
        this.checkResetAccess(input);
        this.usageResetTask(input.peerId, state.bindingId, action.sourceId);
        const matches = usages.filter(item => item.sourceId === action.sourceId);
        if (matches.length !== 1) throw new ActionRejectedError("Не удалось подтвердить каталог для сброса. Обнови /limits.");
        const usage = matches[0];
        if (!usage || !usage.resetCredits) throw new ActionRejectedError("Для этого аккаунта нет доступного кредита сброса.");
        const next = nextPanel("limitsReset");
        next.resetSourceId = action.sourceId; next.resetSourceLabel = usage.sourceLabel ?? "не указан";
        next.resetAccountLabel = usage.accountLabel ?? "не определён"; next.resetOperationId = randomUUID();
        const confirm = this.button(input.peerId, next, "Сбросить лимит", "limitsResetApply", { sourceId: action.sourceId });
        this.show(input.peerId, next, {
          text: `Использовать один кредит сброса лимита?\n\nКаталог: ${next.resetSourceLabel}\nАккаунт: ${next.resetAccountLabel}\nДоступно кредитов: ${usage.resetCredits}\n\nБудут сброшены только окна, которые Codex сейчас считает подходящими. Операция необратима.`,
          buttons: [confirm, this.button(input.peerId, next, "Отмена", "limits")],
        }, input.action ? undefined : confirm);
        return;
      }
      if (state.view !== "limitsReset" || action.sourceId === undefined || action.sourceId !== state.resetSourceId || !state.resetOperationId) {
        throw new ActionRejectedError("Подтверждение сброса устарело. Открой /limits заново.");
      }
      const task = this.usageResetTask(input.peerId, state.bindingId, action.sourceId);
      this.consume(input);
      try {
        const outcome = await this.desktop.consumeUsageReset!(task, state.resetOperationId);
        const notes: Record<typeof outcome, string> = {
          reset: `Лимит аккаунта ${state.resetAccountLabel ?? "Codex"} сброшен. Использован один кредит.`,
          alreadyRedeemed: "Этот запрос уже был успешно выполнен ранее; второй кредит не списан.",
          nothingToReset: "Codex не нашёл окна лимита, которое сейчас можно сбросить. Кредит не списан.",
          noCredit: "У аккаунта больше нет доступного кредита сброса.",
        };
        try {
          scope.check();
          this.checkLimitsAccess();
          this.usageResetTask(input.peerId, state.bindingId, action.sourceId);
          const next = nextPanel("home");
          await this.renderLimits(input.peerId, next, notes[outcome]);
        } catch (error) {
          if (!(error instanceof ActionRejectedError)) throw error;
          // Preserve an acknowledged result without transferring the old
          // account name, credit count or keyboard to a new context.
          this.reply(input, { text: outcome === "reset" ? "Сброс подтверждён. Использован один кредит." : notes[outcome] });
        }
      } catch (error) {
        if (!(error instanceof UncertainActionError)) throw error;
        try {
          scope.check();
          this.checkResetAccess(input);
          this.usageResetTask(input.peerId, state.bindingId, action.sourceId);
        } catch (changed) {
          if (!(changed instanceof ActionRejectedError)) throw changed;
          throw error; // Still uncertain. Never issue a retry button to another context.
        }
        const retry = nextPanel("limitsReset");
        retry.resetSourceId = action.sourceId; retry.resetOperationId = state.resetOperationId;
        if (state.resetSourceLabel !== undefined) retry.resetSourceLabel = state.resetSourceLabel;
        if (state.resetAccountLabel !== undefined) retry.resetAccountLabel = state.resetAccountLabel;
        this.show(input.peerId, retry, {
          text: `Ответ Codex не получен. Неизвестно, был ли списан кредит.\n\nКаталог: ${retry.resetSourceLabel}\nАккаунт: ${retry.resetAccountLabel}\n\n«Проверить тот же запрос» использует прежний idempotency key и не сможет списать кредит повторно.`,
          buttons: [this.button(input.peerId, retry, "Проверить тот же запрос", "limitsResetApply", { sourceId: action.sourceId }), this.button(input.peerId, retry, "Лимиты", "limits")],
        });
      }
      return;
    }
    if (action.command === "projects" && input.peerId === this.access.ownerId) {
      const scope = this.panelScope(input.peerId, state);
      const projects = await this.desktop.listProjects();
      this.applications.requireCodex();
      scope.check();
      const next = this.newState(input.peerId, null, "projects");
      this.show(input.peerId, next, { text: `Проекты Codex · ${projects.length}\n\n${projects.map(project => `${short(project.title)}\n${project.workspace}`).join("\n\n").slice(0, 3_000)}\n\n${this.desktop.capabilities.createTask ? "Новая задача создаётся через меню менеджера." : "Создание новых задач через это подключение пока недоступно."}`, buttons: [this.button(input.peerId, next, "Меню", "home")] }); return;
    }
    const binding = this.bound(input.peerId, state.bindingId);
    const generation = this.store.streamGeneration(binding.id);
    const assertReady = (): void => {
      this.assertShortcutBinding(input.peerId, binding, generation);
      const options = this.taskOptions(binding);
      const required = requiredPanelControl(action.command, options);
      if (required && !this.taskControls(binding, state.view, options).permitted(required, !!input.action))
        this.unavailableAction(required);
      this.checkTransfer(binding, action.command);
    };
    const consume = (): void => { assertReady(); if (input.action) this.consume(input); };
    assertReady();
    switch (action.command) {
      case "openDesktop": {
        if (this.desktop.isTaskArchived && await this.desktop.isTaskArchived(binding).catch(() => false)) {
          throw new ActionRejectedError("Эта VK-беседа привязана к архивной задаче Codex. /open архив не восстановит. Отправь /detach либо выбери актуальную копию задачи в менеджере.");
        }
        assertReady();
        if (!this.desktop.revealTask && !this.desktop.ensureOpen) throw new ActionRejectedError("Открытие задачи недоступно в текущем подключении.");
        await this.beforeReveal?.(binding);
        assertReady();
        const opened = await (this.desktop.revealTask?.(binding) ?? this.desktop.ensureOpen!(binding));
        this.store.markDesktopHandoff(binding.id, binding, "launched");
        this.reply(input, { text: opened === "confirmed" ? "Codex подтвердил открытие задачи. Можно отправить сообщение."
          : "Команда открытия отправлена настроенному приложению Codex. Дождись загрузки задачи и повтори сообщение." });
        break;
      }
      case "move": {
        const next = nextPanel("move");
        const buttons: Button[] = [];
        const options = this.taskOptions(binding);
        if (options.moveTask) buttons.push(this.button(input.peerId, next, "В проект", "moveProject"));
        if (options.transferTask) buttons.push(this.button(input.peerId, next, "В другой каталог", "moveSource"));
        buttons.push(this.button(input.peerId, next, "Назад", "home"));
        this.show(input.peerId, next, { text: `Переместить «${short(binding.title)}»\n\nПроект — меняет только группировку внутри текущего каталога.\nДругой каталог — создаёт native fork истории в другом CODEX_HOME, переключает эту VK-беседу и архивирует исходную задачу.`, buttons });
        break;
      }
      case "moveProject": {
        const projects = await this.desktop.listProjects(binding.sourceId ?? "");
        assertReady();
        const page = Math.max(0, Math.min(Math.floor(action.page ?? 0), Math.max(0, Math.ceil(projects.length / 6) - 1)));
        const visible = projects.slice(page * 6, page * 6 + 6);
        const next = nextPanel("moveProject");
        next.page = page;
        const buttons = visible.map(project => this.button(input.peerId, next, project.title, "moveProjectApply", { projectId: project.id }));
        buttons.push(this.button(input.peerId, next, "Без проекта", "moveProjectApply", { projectId: null }));
        if (page > 0) buttons.push(this.button(input.peerId, next, "Предыдущие", "moveProject", { page: page - 1 }));
        if ((page + 1) * 6 < projects.length) buttons.push(this.button(input.peerId, next, "Следующие", "moveProject", { page: page + 1 }));
        buttons.push(this.button(input.peerId, next, "Назад", "home"));
        this.show(input.peerId, next, {
          text: `Переместить «${short(binding.title)}» в проект · ${page + 1}/${Math.max(1, Math.ceil(projects.length / 6))}\n\n${visible.map(project => `${short(project.title)}\n${project.workspace}`).join("\n\n") || "Проектов нет."}\n\nМеняется принадлежность задачи проекту в Codex. Рабочая директория текущей задачи не переносится.`,
          buttons,
        }); break;
      }
      case "moveProjectApply": {
        if (state.view !== "moveProject" || action.projectId === undefined) throw new ActionRejectedError("Выбор проекта устарел.");
        consume(); this.waiting(binding, "Проверяю перенос задачи в Codex…");
        await this.desktop.moveTask(binding, action.projectId);
        const moved = (await this.desktop.listTasks()).find(task => sameTask(task, binding));
        if (!moved || moved.projectId !== action.projectId) throw new UncertainActionError();
        this.store.ensureBinding(moved);
        const project = action.projectId === null ? null : (await this.desktop.listProjects(binding.sourceId ?? "")).find(item => item.id === action.projectId);
        const note = action.projectId === null ? "Задача теперь без проекта." : project
          ? `Задача перемещена в проект «${short(project.title)}».` : "Перенос в выбранный проект подтверждён.";
        if (input.action) await this.home(input.peerId, note);
        else this.reply(input, { text: note });
        break;
      }
      case "moveSource": {
        const sources = (this.desktop.listSources?.() ?? []).filter(source => source.id !== (binding.sourceId ?? ""));
        if (!sources.length) throw new ActionRejectedError("Других каталогов Codex в конфигурации нет.");
        const next = nextPanel("moveSource");
        this.show(input.peerId, next, { text: `Куда перенести «${short(binding.title)}»?\n\nИстория будет скопирована штатным fork Codex. Рабочая папка и текущая VK-беседа сохранятся.`,
          buttons: [...sources.slice(0, 8).map(source => this.button(input.peerId, next, source.label, "moveSourceSelect", { sourceId: source.id })), this.button(input.peerId, next, "Назад", "move")] });
        break;
      }
      case "moveSourceSelect": {
        if (state.view !== "moveSource" || action.sourceId === undefined) throw new ActionRejectedError("Выбор каталога устарел.");
        const source = (this.desktop.listSources?.() ?? []).find(item => item.id === action.sourceId);
        if (!source || source.id === (binding.sourceId ?? "")) throw new ActionRejectedError("Целевой каталог недоступен или совпадает с текущим.");
        const current = (await this.desktop.listTasks()).find(task => sameTask(task, binding));
        if (!current) throw new ActionRejectedError("Не удалось проверить проект исходной задачи. Перенос не начат.");
        const sourceProjectId = this.desktop.transferProjectId
          ? await this.desktop.transferProjectId(current) : current.projectId;
        if (sourceProjectId === undefined) throw new ActionRejectedError("Не удалось проверить проект исходной задачи. Перенос не начат.");
        if (sourceProjectId === null) {
          if (projectSelector === undefined) await this.renderTransferProjects(binding, assertReady, source.id, source.label, 0, fresh);
          else {
            const project = projectSelector === "none" ? null : commandProject(await this.desktop.listProjects(source.id), projectSelector);
            await this.showTransferConfirmation(binding, assertReady, source.id, source.label, project, undefined, project?.id ?? null, !input.action);
          }
          break;
        }
        if (projectSelector !== undefined) throw new ActionRejectedError("Для задачи с проектом VKodex подбирает тот же проект в новом каталоге. Укажи только каталог.");
        const sourceProject = (await this.desktop.listProjects(binding.sourceId ?? ""))
          .find(project => project.id === sourceProjectId || project.legacyIds?.includes(sourceProjectId));
        if (!sourceProject) throw new ActionRejectedError("Проект исходной задачи не найден в её каталоге. Перенос не начат.");
        const matches = (await this.desktop.listProjects(source.id)).filter(project => sameProject(sourceProject, project));
        if (matches.length > 1) throw new ActionRejectedError("В каталоге назначения несколько одинаковых проектов. Перенос не начат.");
        if (!matches.length && !this.desktop.createProject) throw new ActionRejectedError("Соответствующего проекта нет, а создание проекта в каталоге назначения недоступно.");
        await this.showTransferConfirmation(binding, assertReady, source.id, source.label, matches[0] ?? null, sourceProject, undefined, !input.action);
        break;
      }
      case "moveSourceProject": {
        if (state.view !== "moveSourceProject" || state.targetSourceId === undefined || !state.targetSourceLabel) throw new ActionRejectedError("Выбор каталога устарел.");
        await this.renderTransferProjects(binding, assertReady, state.targetSourceId, state.targetSourceLabel, action.page ?? 0);
        break;
      }
      case "moveSourceConfirm": {
        if (state.view !== "moveSourceProject" || state.targetSourceId === undefined || !state.targetSourceLabel
          || action.sourceId !== state.targetSourceId || action.projectId === undefined) throw new ActionRejectedError("Выбор назначения устарел.");
        const projects = await this.desktop.listProjects(state.targetSourceId);
        const project = action.projectId === null ? null : projects.find(item => item.id === action.projectId);
        if (action.projectId !== null && !project) throw new ActionRejectedError("Выбранный проект больше не доступен.");
        await this.showTransferConfirmation(binding, assertReady, state.targetSourceId, state.targetSourceLabel, project ?? null, undefined, action.projectId);
        break;
      }
      case "moveSourceApply": {
        if (state.view !== "moveSourceConfirm" || state.targetSourceId === undefined
          || (state.targetProjectId === undefined && !state.sourceProjectId)
          || action.sourceId !== state.targetSourceId || action.projectId !== state.targetProjectId) throw new ActionRejectedError("Подтверждение переноса устарело.");
        const existing = this.store.transfer(binding.id);
        if (existing && !["complete", "cancelled"].includes(existing.phase)
          && (existing.targetSourceId !== state.targetSourceId
            || (state.sourceProjectId && state.targetProjectId === undefined)
            || (state.targetProjectId !== undefined && existing.targetProjectId !== state.targetProjectId))) {
          throw new ActionRejectedError("Предыдущий перенос ещё не завершён. /menu покажет этап и причину; новую копию пока не создаю.");
        }
        if (!state.sourceProjectId) {
          const current = (await this.desktop.listTasks()).find(task => sameTask(task, binding));
          const sourceProjectId = current && (this.desktop.transferProjectId
            ? await this.desktop.transferProjectId(current) : current.projectId);
          if (!current || sourceProjectId !== null) {
            throw new ActionRejectedError("Проект исходной задачи изменился после подтверждения. Открой перенос заново.");
          }
        }
        consume();
        let targetProjectId = state.targetProjectId;
        let created = false;
        if (!existing || ["complete", "cancelled"].includes(existing.phase)) {
          if (state.sourceProjectId) {
            const project = await this.ensureTransferProject(binding, state, assertReady);
            targetProjectId = project.id;
            created = project.created;
          }
          else if (targetProjectId !== null) {
            const target = (await this.desktop.listProjects(state.targetSourceId)).find(project => project.id === targetProjectId);
            if (!target) throw new ActionRejectedError("Выбранный проект больше не доступен. Перенос не начат.");
          }
        } else targetProjectId = existing.targetProjectId;
        if (targetProjectId === undefined) throw new ActionRejectedError("Проект назначения не подтверждён. Перенос не начат.");
        try { assertReady(); }
        catch (error) {
          if (created && error instanceof ActionRejectedError)
            throw new ActionRejectedError("Проект создан в каталоге назначения. Перенос не начат. " + error.message);
          throw error;
        }
        const record: TaskTransferRecord = existing && !["complete", "cancelled"].includes(existing.phase) ? existing : {
          id: randomUUID(), bindingId: binding.id, startedAt: Date.now(), source: {
            hostId: binding.hostId, threadId: binding.threadId, title: binding.title,
            ...(binding.sourceId ? { sourceId: binding.sourceId } : {}), ...(binding.rolloutPath ? { rolloutPath: binding.rolloutPath } : {}),
          }, targetSourceId: state.targetSourceId, targetProjectId, phase: "forking",
        };
        if (existing && !["complete", "cancelled"].includes(existing.phase)) this.transfers.resume(binding.id);
        else this.transfers.start(record);
        this.waiting(binding, "Перенос запущен в фоне. /menu — этап и состояние операции.");
        break;
      }
      case "moveSourceResume": {
        const record = this.store.transfer(binding.id);
        if (!record || ["complete", "cancelled"].includes(record.phase)) throw new ActionRejectedError("Незавершённого переноса нет.");
        consume(); this.transfers.resume(binding.id);
        await this.home(input.peerId, undefined, fresh); break;
      }
      case "moveSourceCancel": {
        consume(); this.transfers.cancel(binding.id);
        await this.home(input.peerId, "Перенос отменён. Исходная задача снова принимает запросы. Скопированная история, если есть, сохранена; цель автоматически не запускается.", fresh);
        break;
      }
      case "moveSourceConflict": {
        const record = this.store.transfer(binding.id);
        if (!record?.target || record.phase !== "switched" || record.blockedReason !== "sourceChanged" || !sameTask(binding, record.target)) {
          throw new ActionRejectedError("Конфликт переноса уже изменился. Обнови /menu.");
        }
        const next = nextPanel("moveSourceConflict");
        const confirm = this.button(input.peerId, next, "Оставить обе копии", "moveSourceConflictApply");
        this.show(input.peerId, next, { text: "После копирования и исходная, и целевая задачи получили собственные изменения. Автоматически объединить две истории Codex нельзя.\n\nОставить обе копии? VK-беседа продолжит целевую задачу. Исходная задача останется неархивированной и доступной в прежнем каталоге; её цель не возобновится автоматически. Операция переноса будет закрыта без удаления данных.",
          buttons: [confirm, this.button(input.peerId, next, "Назад", "home")] }, input.action ? undefined : confirm);
        break;
      }
      case "moveSourceConflictApply": {
        if (state.view !== "moveSourceConflict") throw new ActionRejectedError("Подтверждение разрешения конфликта устарело.");
        consume(); this.transfers.keepBoth(binding.id);
        await this.home(input.peerId, "Конфликт закрыт без удаления данных. VK продолжает целевую задачу; исходная копия сохранена в прежнем каталоге и не архивирована.");
        break;
      }
      case "models": case "efforts": {
        const models = state.modelOptions ?? await this.desktop.listModels(binding);
        assertReady();
        if (action.command === "models") {
          this.models(binding, action.page ?? 0, models, nextPanel("models"));
          break;
        }
        const model = models.find(model => model.id === action.model);
        if (!model) throw new ActionRejectedError("Модель больше не доступна. Обнови список.");
        const next = nextPanel("efforts"); next.model = model.id; next.modelOptions = models;
        const title = model.title === model.id ? model.id : model.title + " · " + model.id;
        this.show(input.peerId, next, {
          text: `${title}\nВыбери уровень рассуждения для следующего хода. Текущий ход продолжится.\nПо умолчанию — ${model.defaultEffort}`,
          buttons: model.efforts.slice(0, 8).map(effort => this.button(input.peerId, next, effort, "select", { model: model.id, effort }))
            .concat(this.button(input.peerId, next, "Модели", "models"), this.button(input.peerId, next, "Отмена", "home")),
        });
        break;
      }
      case "select": {
        if (!this.taskOptions(binding).selectModel || !action.model || !action.effort || state.model !== action.model) throw new ActionRejectedError("Выбор модели недоступен.");
        consume();
        // A command supersedes a picker too. Retire all its alternatives
        // before dispatch: a lost acknowledgement must not leave them live.
        const picker = this.state(input.peerId);
        if (picker?.bindingId === binding.id && (picker.view === "models" || picker.view === "efforts"))
          this.store.setValue(`panel:${input.peerId}`, { ...picker, expiresAt: 0 });
        await this.desktop.selectModel(binding, action.model, action.effort, assertReady);
        assertReady();
        const note = `Для следующего хода: ${action.model} · ${action.effort}.`;
        if (input.action) await this.home(input.peerId, note);
        else this.reply(input, { text: note });
        break;
      }
      case "goal": {
        const next = nextPanel("goal");
        await this.renderGoal(binding, next);
        break;
      }
      case "goalObjective": {
        if (!this.taskOptions(binding).goals || !this.desktop.getGoal || state.goalBaselineKey === undefined) throw new ActionRejectedError("Цели недоступны в текущем подключении.");
        const current = await this.goal(binding);
        if (goalIntentKey(current) !== state.goalBaselineKey)
          throw new ActionRejectedError("Цель изменилась после открытия меню. Обнови /goal.");
        const next = nextPanel("goalObjective");
        next.goalTokenBudget = current?.tokenBudget ?? null;
        next.goalBaselineKey = state.goalBaselineKey;
        this.show(input.peerId, next, {
          text: `${current ? "Изменение цели" : "Новая цель Codex"}\n\nПришли формулировку цели одним сообщением (до 8000 символов). Она станет явной долгосрочной задачей агента и не будет отправлена как обычный промпт.\n\n/cancel — отмена.`,
          buttons: [this.button(input.peerId, next, "Отмена", "goal")],
        });
        break;
      }
      case "goalBudget": {
        if (!["goalBudget", "goalBudgetInput"].includes(state.view) || !state.goalObjective || state.goalBaselineKey === undefined) throw new ActionRejectedError("Формулировка цели потеряна. Открой /goal и начни заново.");
        const next = state.view === "goalBudget" ? state : nextPanel("goalBudget");
        next.goalObjective = state.goalObjective; if (state.goalTokenBudget !== undefined) next.goalTokenBudget = state.goalTokenBudget;
        next.goalBaselineKey = state.goalBaselineKey;
        this.showGoalBudget(binding, next);
        break;
      }
      case "goalBudgetInput": {
        if (state.view !== "goalBudget" || !state.goalObjective || state.goalBaselineKey === undefined) throw new ActionRejectedError("Формулировка цели потеряна. Открой /goal и начни заново.");
        const next = nextPanel("goalBudgetInput");
        next.goalObjective = state.goalObjective; if (state.goalTokenBudget !== undefined) next.goalTokenBudget = state.goalTokenBudget;
        next.goalBaselineKey = state.goalBaselineKey;
        this.show(input.peerId, next, { text: "Пришли целое число токенов от 1 до 100 000 000. Этот текст не будет передан агенту.\n\n/cancel — отмена.", buttons: [this.button(input.peerId, next, "Назад", "goalBudget")] });
        break;
      }
      case "goalApply": {
        if (state.view !== "goalBudget" || !state.goalObjective || action.tokenBudget === undefined || state.goalBaselineKey === undefined) throw new ActionRejectedError("Настройка цели устарела. Открой /goal и повтори.");
        await this.applyGoal(binding, state.goalObjective, action.tokenBudget, state.goalBaselineKey, consume, fresh);
        break;
      }
      case "goalPause": {
        if (state.view !== "goal" || !state.goalBaselineKey) throw new ActionRejectedError("Меню цели устарело. Открой /goal заново.");
        const current = await this.goal(binding);
        if (!current || current.status !== "active") throw new ActionRejectedError("Активной цели нет. Обнови /goal.");
        if (goalIntentKey(current) !== state.goalBaselineKey || goalIntentKey(await this.goal(binding)) !== state.goalBaselineKey)
          throw new ActionRejectedError("Цель изменилась до постановки на паузу. Обнови /goal.");
        consume();
        const updated = await this.desktop.setGoal!(binding, { status: "paused" });
        if (updated.status !== "paused" || updated.threadId !== current.threadId
          || updated.objective !== current.objective || updated.createdAt !== current.createdAt
          || updated.tokenBudget !== current.tokenBudget) throw new UncertainActionError();
        const confirmed = await this.goal(binding);
        if (!confirmed || confirmed.status !== "paused" || confirmed.threadId !== current.threadId
          || confirmed.objective !== current.objective || confirmed.createdAt !== current.createdAt
          || confirmed.tokenBudget !== current.tokenBudget) throw new UncertainActionError();
        const next = nextPanel("goal");
        await this.renderGoal(binding, next, "Автоматическое продолжение приостановлено. Уже начатый ход может закончиться самостоятельно; /stop останавливает и его.");
        break;
      }
      case "goalResume": {
        if (input.senderId !== this.access.ownerId) throw new ActionRejectedError("Только владелец может возобновить цель.");
        if (state.view !== "goal" || !state.goalBaselineKey) throw new ActionRejectedError("Меню цели устарело. Открой /goal заново.");
        const current = await this.goalForPanel(binding);
        if (!current || !["paused", "blocked", "usageLimited", "budgetLimited"].includes(current.status)) throw new ActionRejectedError("Эту цель сейчас нельзя возобновить. Обнови /goal.");
        if (current.updatedAt !== state.goalResumeUpdatedAt || goalIntentKey(current) !== state.goalBaselineKey
          || !sameGoalProof(current.resumeProof, state.goalResumeProof))
          throw new ActionRejectedError("Цель изменилась после открытия меню. Обнови /goal.");
        if (current.resumeProof && (current.status !== "paused" && current.status !== "blocked"
          || current.tokenBudget !== null && current.tokensUsed >= current.tokenBudget))
          throw new ActionRejectedError("Сначала проверь доступный бюджет и лимиты цели в Codex.");
        consume();
        const attempt = this.beginGoalContinuation(binding, current);
        this.resuming.add(attempt.operationId);
        let note: string;
        try { note = await this.goalContinuationNote(binding, current, attempt); }
        finally { this.resuming.delete(attempt.operationId); }
        const next = nextPanel("goal");
        await this.renderGoal(binding, next, note);
        break;
      }
      case "goalClear": {
        if (state.view !== "goal" || !state.goalBaselineKey) throw new ActionRejectedError("Меню цели устарело. Открой /goal заново.");
        const current = await this.goal(binding);
        if (!current) throw new ActionRejectedError("Цель уже отсутствует. Обнови /goal.");
        if (goalIntentKey(current) !== state.goalBaselineKey)
          throw new ActionRejectedError("Цель изменилась после открытия меню. Обнови /goal.");
        const next = nextPanel("goalClear");
        next.goalBaselineKey = state.goalBaselineKey;
        const confirm = this.button(input.peerId, next, "Снять цель", "goalClearApply");
        this.show(input.peerId, next, { text: "Снять цель с этой задачи Codex?\n\nУчёт цели будет удалён. История задачи, файлы и VK-беседа сохранятся. Текущий ход сначала нужно завершить или остановить.", buttons: [confirm, this.button(input.peerId, next, "Отмена", "goal")] }, input.action ? undefined : confirm);
        break;
      }
      case "goalClearApply": {
        if (state.view !== "goalClear" || !state.goalBaselineKey) throw new ActionRejectedError("Подтверждение снятия цели устарело.");
        await this.refresh(binding);
        if (["running", "approval"].includes(this.details(binding.id).status)) throw new ActionRejectedError("Сначала дождись завершения хода или отправь /stop, затем сними цель.");
        const current = await this.goal(binding);
        if (!current || goalIntentKey(current) !== state.goalBaselineKey)
          throw new ActionRejectedError("Цель изменилась после подтверждения. Обнови /goal; цель не снята.");
        consume();
        if (!await this.desktop.clearGoal!(binding)) throw new ActionRejectedError("Цель уже была снята. Обнови /goal.");
        if (await this.goal(binding) !== null) throw new UncertainActionError();
        const continuation = this.goalContinuationMarker(binding);
        if (!continuation || continuation !== "malformed" && ["accepted", "statusOnlyActive", "rejected"].includes(continuation.phase))
          this.store.setValue(`goal-continuation:${binding.id}`, null);
        const next = nextPanel("goal");
        await this.renderGoal(binding, next, "Цель снята. История задачи и VK-беседа сохранены.");
        break;
      }
      case "rename": {
        if (!this.taskOptions(binding).renameTask) throw new ActionRejectedError("Переименование недоступно в текущем подключении.");
        const next = nextPanel("rename");
        this.show(input.peerId, next, { text: `Текущее название: ${short(binding.title)}\n\nПришли новое название одной строкой (до 120 символов). Этот текст не будет передан агенту. /cancel — отмена.`, buttons: [this.button(input.peerId, next, "Отмена", "home")] }); break;
      }
      case "renameApply": {
        if (state.view !== "renameConfirm" || !action.title || action.title !== state.title) throw new ActionRejectedError("Подтверждение переименования устарело.");
        const generation = this.store.streamGeneration(binding.id);
        consume(); this.waiting(binding, "Проверяю переименование в Codex…", fresh);
        const result = await this.desktop.renameTask(binding, action.title);
        const renamed = (await this.desktop.listTasks()).find(task => sameTask(task, binding));
        if (!renamed || renamed.title !== action.title) throw new UncertainActionError();
        this.store.ensureBinding(renamed);
        this.store.setValue(`rename:${binding.id}`, { title: action.title, liveTitleUpdated: result.liveTitleUpdated, vkTitleUpdated: false, origin: "vk", attempts: 0 } satisfies RenameState);
        await this.renameVk(binding, action.title, generation);
        await this.home(input.peerId); break;
      }
      case "renameVk": {
        const rename = this.renameState(binding);
        if (state.view !== "home" || !rename || rename.vkTitleUpdated || action.title !== rename.title) throw new ActionRejectedError("Повтор переименования устарел. Открой /menu заново.");
        const generation = this.store.streamGeneration(binding.id);
        consume(); this.waiting(binding, "Проверяю название VK-беседы…", fresh);
        const current = (await this.desktop.listTasks()).find(task => sameTask(task, binding));
        if (!current || current.title !== rename.title) {
          if (current) this.store.ensureBinding(current);
          throw new ActionRejectedError("Имя задачи уже изменилось. Открой /menu и повтори переименование с новым именем.");
        }
        await this.renameVk(binding, rename.title, generation);
        await this.home(input.peerId); break;
      }
      case "archive": {
        if (!this.taskOptions(binding).archiveTask) throw new ActionRejectedError("Архивирование недоступно в текущем подключении.");
        await this.refresh(binding); this.canArchive(binding);
        const next = nextPanel("archive");
        const confirm = this.button(input.peerId, next, "Архивировать", "archiveApply");
        this.show(input.peerId, next, { text: `Архивировать «${short(binding.title)}» в Codex?\n\nТрансляция будет отключена. VK-беседа и рабочие файлы сохранятся. Вернуть задачу из архива можно в десктопе.`, buttons: [confirm, this.button(input.peerId, next, "Отмена", "home")] }, input.action ? undefined : confirm);
        break;
      }
      case "archiveApply": {
        if (state.view !== "archive") throw new ActionRejectedError("Подтверждение архива устарело.");
        await this.refresh(binding); this.canArchive(binding);
        consume(); this.waiting(binding, "Запрос на архивирование отправлен. Результат появится в менеджере; после архива трансляция сюда отключится.");
        await this.desktop.archiveTask(binding);
        this.store.setAttached(binding.id, false); this.live.delete(binding.id);
        this.store.enqueue(`archive:${input.action}`, this.access.ownerId, { text: `Задача «${short(binding.title)}» архивирована в Codex. Трансляция отключена; VK-беседа и файлы сохранены.` }); break;
      }
      case "share": {
        const next = nextPanel("share");
        this.show(input.peerId, next, this.taskControls(binding, next.view).render("Можно явно открыть задачу в настроенном приложении Codex, получить локальную ссылку или файл с видимой перепиской.\n\nОбычные сообщения из VK никогда не выводят окно приложения поверх остальных. Публичную ссылку этот мост не создаёт — для неё используй «Поделиться» в десктопе.",
          (label, command) => this.button(input.peerId, next, label, command))); break;
      }
      case "path": {
        await this.refresh(binding);
        const workspace = this.details(binding.id).workspace;
        if (!workspace) throw new ActionRejectedError("Codex не сообщил рабочую директорию.");
        this.reply(input, { text: `Рабочая директория из Codex:\n${workspace}\n\nСкопируй текст средствами VK.` }); break;
      }
      case "link": this.reply(input, { text: `Локальная ссылка на задачу:\n${taskDeepLink(binding.threadId)}\n\nОткрывается в Codex на устройстве с этой задачей. Это не публичная ссылка.` }); break;
      case "export": {
        if (!this.taskOptions(binding).exportMarkdown) throw new ActionRejectedError("Экспорт недоступен в этом подключении.");
        consume();
        if (input.action) this.waiting(binding, "Готовлю Markdown-файл видимой переписки…");
        const markdown = await this.desktop.exportMarkdown(binding);
        if (!await this.gate.check(input.peerId, true)) throw new ActionRejectedError("Экспорт остановлен: изменился доступ к беседе.");
        const attachment = await this.chat.uploadDocument(input.peerId, "codex-conversation.md", markdown);
        // Persist the upload result before sending. Delivery retries never upload a second document.
        this.reply(input, { text: "Видимая переписка Codex в Markdown. Снимок на момент запроса; без команд и скрытых рассуждений.", attachments: [attachment] });
        if (input.action) await this.home(input.peerId, "Markdown-файл подготовлен.");
        break;
      }
      default: throw new ActionRejectedError("Кнопка недоступна в этой беседе.");
    }
  }

  private async goal(binding: Binding): Promise<TaskGoal | null> {
    if (!this.taskOptions(binding).goals || !this.desktop.getGoal || !this.desktop.setGoal || !this.desktop.clearGoal) {
      throw new ActionRejectedError("Цели недоступны в текущем подключении.");
    }
    return this.desktop.getGoal(binding);
  }

  private goalForPanel(binding: Binding): Promise<TaskGoal | null> {
    return this.desktop.goalForPanel?.(binding, binding.id) ?? this.goal(binding);
  }

  private async renderGoal(binding: Binding, state: PanelState, note?: string): Promise<void> {
    let goal: TaskGoal | null;
    try { goal = await this.goalForPanel(binding); }
    catch (error) {
      if (!note) throw error;
      // A disconnect after dispatch must not hide the outcome we have.
      this.show(binding.peerId!, state, { text: note, buttons: [this.button(binding.peerId!, state, "Обновить", "goal")] });
      return;
    }
    state.goalBaselineKey = goalIntentKey(goal);
    if (goal) state.goalResumeUpdatedAt = goal.updatedAt;
    if (goal?.resumeProof) state.goalResumeProof = goal.resumeProof;
    const buttons: Button[] = [];
    if (!goal || goal.status === "complete") buttons.push(this.button(binding.peerId!, state, goal ? "Новая цель" : "Задать цель", "goalObjective"));
    else {
      if (goal.status === "active") buttons.push(this.button(binding.peerId!, state, "Пауза", "goalPause"));
      if (goal.resumeProof ? ["paused", "blocked"].includes(goal.status) && (goal.tokenBudget === null || goal.tokensUsed < goal.tokenBudget)
        : ["paused", "blocked", "usageLimited", "budgetLimited"].includes(goal.status))
        buttons.push(this.button(binding.peerId!, state, "Возобновить", "goalResume"));
      buttons.push(this.button(binding.peerId!, state, "Изменить", "goalObjective"), this.button(binding.peerId!, state, "Снять цель", "goalClear"));
    }
    buttons.push(this.button(binding.peerId!, state, "Обновить", "goal"), this.button(binding.peerId!, state, TASK_MENU_LABEL, "home"));
    const previous = this.store.getValue<TransferredGoalUsage>(`transferred-goal:${taskKey(binding)}`);
    const carry = goal && previous?.objective === goal.objective && previous.targetCreatedAt === goal.createdAt ? previous : null;
    const history = carry ? `До переноса: ${number(carry.tokensUsed)} токенов, ${elapsed(carry.timeUsedSeconds)}. Этот расход сохранён в VKodex; Codex не умеет импортировать счётчики. Бюджет выше относится к оставшейся работе в этом каталоге.` : "";
    const continuation = this.goalContinuationMarker(binding);
    const pending = continuation === "malformed"
      ? "Запись о запуске цели повреждена. Новый запуск заблокирован до проверки исхода в Codex."
      : continuation?.phase === "statusOnlyActive" && continuation.taskKey === taskKey(binding)
      ? goal?.status !== "active" || goal.createdAt !== continuation.goalCreatedAt
        ? "Запуск прежней цели не подтверждён. Проверь её исход в Codex; текущая цель не наследует этот запуск."
        : continuation.generation === this.store.streamGeneration(binding.id) && continuation.observedStatus === "running"
          ? "В Codex наблюдается выполняющийся ход; связь с запуском цели не подтверждена отдельной квитанцией. Не повторяй запуск вслепую."
          : "Цель активна. Нативный запуск следующего хода не подтверждён отдельной квитанцией. Проверь ход в Codex; если цель осталась активной без хода, поставь её на паузу и возобнови после проверки."
      : continuation && ["activating", "sending", "uncertain"].includes(continuation.phase)
      ? continuation.taskKey === taskKey(binding)
        ? "Запуск следующего хода не подтверждён. Проверь состояние задачи в Codex; не повторяй команду вслепую."
        : "Запуск в прежнем каталоге задачи не подтверждён. Новый запуск заблокирован до проверки в Codex."
      : "";
    this.show(binding.peerId!, state, { text: [taskGoalText(goal), history, note, pending && !note?.includes("не подтверждён") ? pending : ""].filter(Boolean).join("\n\n"), buttons });
  }

  private async renderTransferProjects(binding: Binding, assertReady: () => void, sourceId: string,
    sourceLabel: string, requestedPage: number, fresh = false): Promise<void> {
    const projects = await this.desktop.listProjects(sourceId);
    assertReady();
    const pageCount = Math.max(1, Math.ceil(projects.length / 6));
    const page = Math.max(0, Math.min(Math.floor(requestedPage), pageCount - 1));
    const visible = projects.slice(page * 6, page * 6 + 6);
    const next = this.newState(binding.peerId!, binding.id, "moveSourceProject", fresh);
    next.page = page; next.targetSourceId = sourceId; next.targetSourceLabel = sourceLabel;
    const buttons = visible.map(project => this.button(binding.peerId!, next, project.title, "moveSourceConfirm", { sourceId, projectId: project.id }));
    buttons.push(this.button(binding.peerId!, next, "Без проекта", "moveSourceConfirm", { sourceId, projectId: null }));
    if (page > 0) buttons.push(this.button(binding.peerId!, next, "Предыдущие", "moveSourceProject", { page: page - 1 }));
    if (page + 1 < pageCount) buttons.push(this.button(binding.peerId!, next, "Следующие", "moveSourceProject", { page: page + 1 }));
    buttons.push(this.button(binding.peerId!, next, "Назад", "moveSource"));
    this.show(binding.peerId!, next, {
      text: `Каталог назначения: ${sourceLabel}\nВыбери проект · ${page + 1}/${pageCount}\n\n${visible.map(project => `${short(project.title)}\n${project.workspace}`).join("\n\n") || "В этом каталоге нет проектов."}`,
      buttons,
    });
  }

  private async showTransferConfirmation(binding: Binding, assertReady: () => void, sourceId: string, sourceLabel: string,
    targetProject: DesktopProject | null, sourceProject?: DesktopProject, projectlessSelection?: string | null, fromCommand = false): Promise<void> {
    assertReady();
    const account = await this.targetAccount(sourceId);
    assertReady();
    const next = this.newState(binding.peerId!, binding.id, "moveSourceConfirm", fromCommand);
    next.targetSourceId = sourceId; next.targetSourceLabel = sourceLabel;
    if (sourceProject) {
      next.sourceProjectId = sourceProject.id;
      next.sourceProjectTitle = sourceProject.title;
      next.sourceProjectRoots = projectRoots(sourceProject);
      if (targetProject) next.targetProjectId = targetProject.id;
    } else if (projectlessSelection !== undefined) next.targetProjectId = projectlessSelection;
    next.targetProjectTitle = sourceProject?.title ?? targetProject?.title ?? "Без проекта";
    const projectNote = sourceProject && !targetProject ? " (будет создан в каталоге назначения)" : "";
    const confirm = this.button(binding.peerId!, next, "Перенести", "moveSourceApply", {
      sourceId, ...(next.targetProjectId !== undefined ? { projectId: next.targetProjectId } : {}),
    });
    this.show(binding.peerId!, next, {
      text: `Перенести задачу в «${sourceLabel}»?\n\nАккаунт назначения: ${account}\nПроект: ${next.targetProjectTitle}${projectNote}\n\nБудет создан новый thread ID с историей по последний завершённый ход. После проверки клиента, названия, проекта и цели эта VK-беседа переключится на него, а исходная задача будет архивирована. Активная цель сохранится на паузе; в новом аккаунте останется только неизрасходованный бюджет. Рабочие файлы не перемещаются. Во время переноса новые запросы в эту задачу не отправляются.`,
      buttons: [confirm, this.button(binding.peerId!, next, "Отмена", "home")],
    }, fromCommand ? confirm : undefined);
  }

  private async ensureTransferProject(binding: Binding, state: PanelState, assertReady: () => void) {
    if (!state.sourceProjectId || !state.sourceProjectTitle || !state.sourceProjectRoots || state.targetSourceId === undefined
      || !this.desktop.createProject) throw new ActionRejectedError("Сведения о проекте назначения недоступны. Перенос не начат.");
    const current = (await this.desktop.listTasks()).find(task => sameTask(task, binding));
    if (!current) throw new ActionRejectedError("Не удалось проверить проект исходной задачи. Перенос не начат.");
    const sourceProjectId = this.desktop.transferProjectId
      ? await this.desktop.transferProjectId(current) : current.projectId;
    if (sourceProjectId === undefined) throw new ActionRejectedError("Не удалось проверить проект исходной задачи. Перенос не начат.");
    const source = (await this.desktop.listProjects(binding.sourceId ?? ""))
      .find(project => project.id === sourceProjectId || sourceProjectId !== null && project.legacyIds?.includes(sourceProjectId));
    if (!source || source.id !== state.sourceProjectId || source.title !== state.sourceProjectTitle
      || projectRoots(source).length !== state.sourceProjectRoots.length
      || projectRoots(source).some((root, index) => comparablePath(root) !== comparablePath(state.sourceProjectRoots![index]!))) {
      throw new ActionRejectedError("Проект исходной задачи изменился после подтверждения. Открой перенос заново.");
    }
    const matches = (await this.desktop.listProjects(state.targetSourceId)).filter(project => sameProject(source, project));
    if (matches.length > 1) throw new ActionRejectedError("В каталоге назначения несколько одинаковых проектов. Перенос не начат.");
    if (matches.length === 1) return { id: matches[0]!.id, created: false };
    assertReady();
    const created = await this.desktop.createProject(state.targetSourceId, source.title, projectRoots(source),
      projectCreationKey(binding.sourceId ?? "", state.targetSourceId, source));
    if (!sameProject(source, created)) throw new UncertainActionError();
    const visible = (await this.desktop.listProjects(state.targetSourceId)).find(project => project.id === created.id);
    if (!visible || !sameProject(source, visible)) throw new UncertainActionError();
    return { id: created.id, created: true };
  }

  private async targetAccount(sourceId: string): Promise<string> {
    if (!this.desktop.accountUsage) return "не удалось определить";
    try {
      const usages = await this.desktop.accountUsage({ hostId: "local", threadId: "", ...(sourceId ? { sourceId } : {}) });
      return usages[0]?.accountLabel ?? "не удалось определить";
    } catch { return "не удалось определить"; }
  }

  private showGoalBudget(binding: Binding, state: PanelState): void {
    if (!state.goalObjective) throw new ActionRejectedError("Формулировка цели потеряна. Открой /goal и начни заново.");
    const buttons: Button[] = [];
    if (state.goalTokenBudget !== undefined) buttons.push(this.button(binding.peerId!, state, state.goalTokenBudget === null ? "Оставить без лимита" : `Оставить ${number(state.goalTokenBudget)}`, "goalApply", { tokenBudget: state.goalTokenBudget }));
    buttons.push(
      this.button(binding.peerId!, state, "Без лимита", "goalApply", { tokenBudget: null }),
      this.button(binding.peerId!, state, "100 000", "goalApply", { tokenBudget: 100_000 }),
      this.button(binding.peerId!, state, "250 000", "goalApply", { tokenBudget: 250_000 }),
      this.button(binding.peerId!, state, "500 000", "goalApply", { tokenBudget: 500_000 }),
      this.button(binding.peerId!, state, "Другой лимит", "goalBudgetInput"),
      this.button(binding.peerId!, state, "Отмена", "goal"),
    );
    const unique = buttons.filter((button, index) => buttons.findIndex(candidate => candidate.label === button.label && candidate.action === button.action) === index);
    this.show(binding.peerId!, state, { text: `Цель:\n${state.goalObjective.slice(0, 2_500)}${state.goalObjective.length > 2_500 ? "\n…" : ""}\n\nВыбери общий бюджет токенов. Он относится ко всей цели, а не к одному ходу.`, buttons: unique.slice(0, 10) });
  }

  private async applyGoal(binding: Binding, objective: string, tokenBudget: number | null,
    expectedGoalKey: string | null, beforeWrite?: () => void, fresh = false): Promise<void> {
    const current = await this.goal(binding);
    const latest = await this.goal(binding);
    if (goalIntentKey(current) !== expectedGoalKey || goalIntentKey(latest) !== expectedGoalKey)
      throw new ActionRejectedError("Цель изменилась до сохранения. Обнови /goal и проверь её состояние.");
    this.applications.requireCodex();
    beforeWrite?.();
    const activating = !current || current.status === "complete";
    // A new objective must exist before an empty-input continuation, but an
    // unconfirmed continuation must never leave it advertised as active.
    const update = { objective, tokenBudget, ...(activating ? { status: "paused" as const } : {}) };
    const attempt = activating ? this.beginGoalContinuation(binding, current) : null;
    if (attempt) this.markGoalContinuation(binding, attempt, "activating", current ?? undefined);
    let updated: TaskGoal;
    try {
      updated = await this.desktop.setGoal!(binding, update);
      if (updated.objective !== objective.trim() || updated.tokenBudget !== tokenBudget || (activating && updated.status !== "paused")) throw new UncertainActionError();
    } catch (error) {
      if (attempt) this.markGoalContinuation(binding, attempt, "uncertain");
      throw error;
    }
    if (attempt) this.markGoalContinuation(binding, attempt, "sending", updated);
    const activationNote = !current || current.status === "complete"
      ? await this.goalContinuationNote(binding, updated, attempt!, true)
      : null;
    const next = this.newState(binding.peerId!, binding.id, "goal", fresh);
    const note = activationNote ?? (current?.status === "active" ? "Активная цель обновлена." : "Цель обновлена; её прежний статус сохранён.");
    await this.renderGoal(binding, next, note);
  }

  private beginGoalContinuation(binding: Binding, goal: TaskGoal | null): GoalContinuationState {
    return this.store.atomic(() => {
      const existing = this.goalContinuationMarker(binding);
      if (existing === "malformed" || existing && !["accepted", "statusOnlyActive", "rejected"].includes(existing.phase)) {
        throw new ActionRejectedError("Предыдущий запуск цели не подтверждён. Проверь его исход в Codex; повторный запуск остаётся заблокированным.");
      }
      const attempt: GoalContinuationState = { operationId: randomUUID(), taskKey: taskKey(binding),
        ...(goal?.resumeProof ? { proof: goal.resumeProof, requestedAt: Date.now() } : {}),
        goalCreatedAt: goal?.status === "complete" ? null : goal?.createdAt ?? null,
        generation: this.store.streamGeneration(binding.id), phase: goal?.resumeProof ? "activating" : "sending" };
      this.store.setValue(`goal-continuation:${binding.id}`, attempt);
      return attempt;
    });
  }

  private markGoalContinuation(binding: Binding, attempt: GoalContinuationState, phase: GoalContinuationState["phase"], goal?: TaskGoal): void {
    this.store.atomic(() => {
      const current = this.goalContinuationMarker(binding);
      if (current === "malformed" || current?.operationId !== attempt.operationId) throw new UncertainActionError();
      this.store.setValue(`goal-continuation:${binding.id}`, { ...attempt, goalCreatedAt: goal?.createdAt ?? attempt.goalCreatedAt, phase } satisfies GoalContinuationState);
    });
  }

  private goalContinuationMarker(binding: Binding): GoalContinuationState | "malformed" | null {
    let raw: unknown;
    try { raw = this.store.getValue<unknown>(`goal-continuation:${binding.id}`); }
    catch { return "malformed"; }
    return raw === null ? null : validGoalContinuation(raw) ? raw : "malformed";
  }

  /** Read after a lost response or bridge restart. Never use task activity as a receipt. */
  private async reconcileGoalResumes(): Promise<void> {
    const read = this.desktop.goalResumeResult;
    if (!read) return;
    const pending = this.store.bindings().filter(b => b.attached && b.peerId !== null);
    const reconcile = async (binding: Binding) => {
      const attempt = this.goalContinuationMarker(binding);
      if (!attempt || attempt === "malformed" || !attempt.proof || this.resuming.has(attempt.operationId)
        || !["activating", "sending", "uncertain"].includes(attempt.phase) || attempt.taskKey !== taskKey(binding)
        || attempt.proof.bindingId !== binding.id || attempt.proof.threadId !== binding.threadId
        || attempt.proof.sourceId !== (binding.sourceId ?? "")) return;
      // An activating marker with proof cannot have reached the wire. Only
      // the synchronous write fence below advances it to sending. Recheck
      // the phase atomically in case the original process won that race.
      const generation = this.store.streamGeneration(binding.id);
      const result = attempt.phase === "activating" ? { state: "declined" as const }
        : await read.call(this.desktop, binding, attempt.operationId, attempt.proof);
      if (result.state !== "started" && result.state !== "declined") return;
      const receipt = result.state === "started" ? { mode: "started" as const, turnId: result.turnId } : undefined;
      if (receipt && !validGoalContinuationReceipt(receipt)) return;
      this.store.atomic(() => {
        const current = this.store.getBinding(binding.id);
        const marker = this.goalContinuationMarker(binding);
        if (!current?.attached || current.peerId !== binding.peerId || !sameTask(current, binding)
          || this.store.streamGeneration(current.id) !== generation
          || !marker || marker === "malformed" || marker.operationId !== attempt.operationId
          || marker.phase !== attempt.phase || !sameGoalProof(attempt.proof, marker.proof)) return;
        this.store.setValue(`goal-continuation:${binding.id}`, { ...marker,
          ...(receipt ? { receipt } : {}), phase: receipt ? "accepted" : "rejected" } satisfies GoalContinuationState);
        const status = receipt ? "Codex подтвердил запуск хода по цели."
          : attempt.phase === "activating" ? "Запуск цели прерван до отправки. Новый ход не начат."
          : "Codex отклонил запуск цели. Новый ход не начат.";
        this.store.enqueue(`goal-result:${attempt.operationId}`, this.access.ownerId,
          { text: `«${short(binding.title)}». ${status}` });
      });
    };
    // Bound simultaneous reads even when several links were lost at once.
    for (let index = 0; index < pending.length; index += 4) {
      await Promise.allSettled(pending.slice(index, index + 4).map(reconcile));
    }
  }

  private async goalContinuationNote(binding: Binding, goal: TaskGoal,
    attempt: GoalContinuationState, createdPaused = false): Promise<string> {
    const noStart = createdPaused ? "Цель сохранена на паузе; следующий ход не запущен"
      : "Статус цели не изменён; следующий ход не запущен";
    const unknownStart = createdPaused ? "Цель сохранена на паузе, но исход запуска хода неизвестен"
      : "Статус цели не изменён, но исход запуска хода неизвестен";
    if (!attempt.proof && !this.desktop.activateGoalWithReceipt) return this.requestGoalStatusActivation(binding, goal, attempt);
    let receipt: GoalContinuationReceipt;
    let updated: TaskGoal | null;
    try {
      if (!this.desktop.activateGoalWithReceipt) throw new ActionRejectedError("Подключение не поддерживает запуск цели.");
      const current = attempt.proof ? await this.goalForPanel(binding) : await this.goal(binding);
      if (!sameResumeRevision(goal, current))
        throw new ActionRejectedError("Цель изменилась до нативного запуска. Обнови /goal.");
      this.applications.requireCodex();
      const guard = attempt.proof ? { proof: attempt.proof, assertCurrent: () => this.store.atomic(() => {
        this.applications.requireCodex();
        const active = this.bound(binding.peerId!, binding.id);
        const marker = this.goalContinuationMarker(active);
        if (!sameTask(binding, active) || active.paused || this.store.transferBlocksInput(active.id)
          || this.store.streamGeneration(active.id) !== attempt.generation ||
          !marker || marker === "malformed" || marker.operationId !== attempt.operationId || marker.phase !== "activating" ||
          !sameGoalProof(marker.proof, attempt.proof)) throw new ActionRejectedError("Привязка задачи или запрос изменились.");
        this.store.setValue(`goal-continuation:${binding.id}`, { ...marker, phase: "sending" } satisfies GoalContinuationState);
      }) } : undefined;
      const activation = await this.desktop.activateGoalWithReceipt(binding, attempt.operationId, guard);
      receipt = activation.receipt;
      updated = activation.goal;
      if (attempt.proof) {
        if (activation.goal !== null || !sameGoalProof(activation.proof, attempt.proof)
          || !validGoalContinuationReceipt(receipt) || receipt.mode !== "started") throw new UncertainActionError();
      } else if (!validGoalContinuationReceipt(receipt) || updated?.threadId !== binding.threadId
        || updated?.status !== "active" || updated.objective !== goal.objective
        || updated.createdAt !== goal.createdAt || updated.tokenBudget !== goal.tokenBudget) throw new UncertainActionError();
    } catch (error) {
      if (!attempt.proof && error instanceof NativeGoalReceiptUnavailableError)
        return this.requestGoalStatusActivation(binding, goal, attempt);
      if (error instanceof TaskNotOpenError || error instanceof ActionRejectedError) {
        this.markGoalContinuation(binding, attempt, "rejected", goal);
        return `${noStart}: ${error.message}`;
      }
      this.markGoalContinuation(binding, attempt, "uncertain", goal);
      if (attempt.proof) return "Запуск цели не подтверждён. Сверяю исход с Codex. Повторять команду не нужно.";
      if (error instanceof DesktopUnavailableError || error instanceof UncertainActionError)
        return `${unknownStart}. Проверь задачу в Codex; не повторяй команду вслепую.`;
      throw error;
    }
    const accepted = { ...attempt, receipt };
    this.markGoalContinuation(binding, accepted, "accepted", updated ?? goal);
    return receipt.mode === "started"
      ? "Цель возобновлена. Новый ход запущен."
      : "Цель активна. В задаче уже выполняется ход; новый ход не запускался.";
  }

  /** Codex 0.155.1 confirms the active goal state before its best-effort runtime continuation.
   * This path never creates an ordinary empty-input turn or claims a turn receipt. */
  private async requestGoalStatusActivation(binding: Binding, goal: TaskGoal,
    attempt: GoalContinuationState): Promise<string> {
    try {
      // Prefer the native UI's loaded runtime. Errors/unknown mutations never
      // authorize fallback to a competing writer or a short-lived metadata RPC.
      this.applications.requireCodex();
      let updated = await this.desktop.resumeGoalOnNativeOwner?.(binding, goal);
      if (updated == null) {
        if (!this.desktop.prepareGoalRuntime)
          throw new ActionRejectedError("Для задачи не подтверждён постоянный исполнитель цели.");
        this.applications.requireCodex();
        await this.desktop.prepareGoalRuntime(binding);
        if (!sameResumeRevision(goal, await this.goal(binding)))
          throw new ActionRejectedError("Цель изменилась во время подключения. Обнови /goal и проверь её состояние.");
        this.applications.requireCodex();
        updated = await this.desktop.setGoal!(binding, { status: "active" });
      }
      if (updated.threadId !== binding.threadId || updated.status !== "active"
        || updated.objective !== goal.objective || updated.createdAt !== goal.createdAt || updated.tokenBudget !== goal.tokenBudget)
        throw new UncertainActionError();
      this.markGoalContinuation(binding, attempt, "statusOnlyActive", updated);
      return "Цель активна. Нативный запуск следующего хода не подтверждён отдельной квитанцией. Проверь ход в Codex; если цель осталась активной без хода, поставь её на паузу и возобнови после проверки.";
    } catch (error) {
      if (error instanceof TaskNotOpenError || error instanceof ActionRejectedError) {
        this.markGoalContinuation(binding, attempt, "rejected", goal);
        return `Статус цели не изменён: ${error.message}`;
      }
      this.markGoalContinuation(binding, attempt, "uncertain", goal);
      return "Исход нативной активации цели неизвестен. Проверь задачу в Codex; не повторяй команду вслепую.";
    }
  }

  private models(binding: Binding, requestedPage: number, models: readonly DesktopModel[], next: PanelState): void {
    const { page, view } = sessionModelPage("Codex", {
      kind: "levels", models, requestedPage, names: id => modelCommandNames(models, id),
      navigate: (label, target) => this.button(binding.peerId!, next, label, "models", { page: target }),
    }, (label, model) => this.button(binding.peerId!, next, label, "efforts", { model }),
    this.button(binding.peerId!, next, TASK_MENU_LABEL, "home"));
    next.page = page;
    next.modelOptions = models;
    this.show(binding.peerId!, next, view);
  }

  private async refresh(binding: Binding): Promise<void> {
    if (binding.peerId === null) throw new ActionRejectedError("Привязка задачи изменилась. Открой /menu заново.");
    const generation = this.store.streamGeneration(binding.id);
    // A retired inspection must neither populate the offline card nor
    // disconnect a newer stream that has already supplied its own state.
    let details: TaskDetails;
    try { details = await this.desktop.inspectTask(binding); }
    catch (error) {
      this.assertShortcutBinding(binding.peerId, binding, generation);
      this.disconnected(binding.id);
      throw error;
    }
    this.assertShortcutBinding(binding.peerId, binding, generation);
    this.observe(binding.id, details);
  }
  private renameState(binding: Binding): RenameState | null {
    const rename = this.store.getValue<RenameState>(`rename:${binding.id}`);
    return rename?.title === binding.title ? rename : null;
  }
  async restoreCreatedTitle(binding: Binding): Promise<void> {
    const pending = this.renameState(binding);
    if (pending?.origin === "codex" && !pending.vkTitleUpdated)
      await this.renameVk(binding, pending.title, this.store.streamGeneration(binding.id), true);
  }
  private scheduleAutomaticRename(): void {
    if (this.automaticRename) return;
    const binding = this.store.bindings().find(candidate => {
      const rename = this.renameState(candidate);
      return candidate.attached && candidate.peerId !== null && rename?.origin === "codex" && !rename.vkTitleUpdated && (rename.retryAt ?? 0) <= Date.now();
    });
    if (!binding) return;
    const rename = this.renameState(binding)!;
    const operation = this.renameVk(binding, rename.title, this.store.streamGeneration(binding.id), true).catch(() => {});
    const tracked = operation.finally(() => {
      if (this.automaticRename === tracked) this.automaticRename = null;
    });
    this.automaticRename = tracked;
  }
  private async renameVk(binding: Binding, title: string, generation: number, automatic = false): Promise<void> {
    if (this.renameSyncing.has(binding.id)) {
      if (automatic) return;
      await this.automaticRename;
      if (this.renameSyncing.has(binding.id)) throw new ActionRejectedError("Переименование этой беседы уже выполняется. Повтори после его завершения.");
    }
    this.renameSyncing.add(binding.id);
    const beforeWrite = async () => {
      if (generation !== this.store.streamGeneration(binding.id) || !await this.gate.check(binding.peerId!, true)) {
        throw new ActionRejectedError("Имя сохранено в Codex, но VK-беседа не изменена: трансляция отключена.");
      }
      const currentBinding = this.bound(binding.peerId!, binding.id);
      const currentRename = this.store.getValue<RenameState>(`rename:${binding.id}`);
      this.applications.requireCodex();
      if (currentBinding.title !== title || currentRename?.title !== title) throw new ActionRejectedError("Имя задачи изменилось во время синхронизации. Старое название не отправлено в VK.");
      if (generation !== this.store.streamGeneration(binding.id)) throw new ActionRejectedError("Трансляция отключена во время переименования. VK-беседа не изменена.");
    };
    let vkTitleUpdated = false; let failure: unknown;
    try {
      await beforeWrite();
      await this.chat.renameConversation(binding.peerId!, taskChatTitle(title), beforeWrite);
      vkTitleUpdated = true;
    } catch (error) { failure = error; }
    finally { this.renameSyncing.delete(binding.id); }
    const current = this.store.getValue<RenameState>(`rename:${binding.id}`);
    if (current?.title === title) {
      const attempts = vkTitleUpdated ? 0 : (current.attempts ?? 0) + 1;
      this.store.setValue(`rename:${binding.id}`, {
        ...current,
        vkTitleUpdated,
        attempts,
        ...(vkTitleUpdated ? { retryAt: 0 } : { retryAt: Date.now() + renameRetryDelay(attempts) }),
      } satisfies RenameState);
    }
    if (failure && !automatic && failure instanceof ActionRejectedError) throw failure;
  }
  private details(bindingId: string): TaskDetails { return this.live.get(bindingId) ?? { ...(this.store.getValue<TaskDetails>(`task-details:${bindingId}`) ?? unknownDetails), status: "unavailable" }; }
  private canArchive(binding: Binding): void {
    if (!["idle", "failed", "interrupted"].includes(this.details(binding.id).status)) throw new ActionRejectedError("Архив доступен после завершения хода и ответов на вопросы Codex.");
  }
  private bound(peerId: number, bindingId: string | null): Binding {
    const binding = bindingId && this.store.getBinding(bindingId);
    if (!binding || binding.peerId !== peerId || !binding.attached) throw new ActionRejectedError("Эта кнопка не относится к активной связи беседы.");
    return binding;
  }
  private consume(input: BridgeInput): void {
    this.applications.requireCodex();
    if (!input.action || !this.store.consumeAction(input.action, input.peerId)) throw new ActionRejectedError("Операция уже отправлена или кнопка устарела. Автоматического повтора не будет.");
  }
  private reply(input: BridgeInput, view: View): void {
    const binding = this.store.byPeer(input.peerId);
    this.store.enqueue(`panel-reply:${input.peerId}:${input.eventId}`, input.peerId, { ...view, silent: true }, binding?.id ?? null);
  }
  private state(peerId: number): PanelState | null { return this.store.getValue<PanelState>(`panel:${peerId}`); }
  private newState(peerId: number, bindingId: string | null, view: PanelState["view"], fresh = false): PanelState {
    const state: PanelState = { id: randomUUID(), messageKey: (!fresh && this.state(peerId)?.messageKey) || `panel:${peerId}:${randomUUID()}`, bindingId, view, page: 0, expiresAt: Date.now() + 30 * 60_000, tokens: {} };
    if (bindingId) state.generation = this.store.streamGeneration(bindingId);
    this.store.setValue(`panel:${peerId}`, state); return state;
  }
  private token(peerId: number, state: PanelState, label: string, action: ManagerAction): Button {
    const key = JSON.stringify(action); let token = state.tokens[key];
    if (!token || token.expiresAt - Date.now() < 5 * 60_000) {
      token = { id: this.store.action(action, Date.now(), peerId), expiresAt: Date.now() + 30 * 60_000 }; state.tokens[key] = token;
    }
    return { label: short(label, 40), action: token.id };
  }
  private button(peerId: number, state: PanelState, label: string, command: PanelAction["command"], extra: Partial<Pick<PanelAction, "page" | "model" | "effort" | "title" | "projectId" | "sourceId" | "tokenBudget">> = {}): Button {
    return this.token(peerId, state, label, { type: "panel", screenId: state.id, command, ...(state.bindingId ? { bindingId: state.bindingId } : {}), ...extra });
  }
  private show(peerId: number, state: PanelState, view: View, textConfirmation?: Button): void {
    if (state.view === "home") state.expiresAt = Date.now() + 30 * 60_000;
    this.store.setValue(`panel:${peerId}`, state);
    const text = textConfirmation
      ? view.text + "\n\nДля подтверждения нажми «" + textConfirmation.label + "». Для ответа текстом ответь /buttons на эту карточку."
      : view.text;
    this.store.enqueue(state.messageKey, peerId, boundedInteractiveView({ ...view, text, silent: true }), state.bindingId, "panel");
  }
  get managerOptions() {
    const codex = !this.applications.codexDisconnected;
    return {
      codex,
      create: codex && !!this.desktop.capabilities.createTask,
      limits: codex && !!this.desktop.capabilities.accountUsage && !!this.desktop.accountUsage,
      health: !!this.healthCheck,
    };
  }

  private taskOptions(binding: Binding) {
    const capabilities = taskCapabilities(this.desktop, binding);
    return { ...capabilities, transferTask: !!capabilities.transferTask && !!this.desktop.transferTask };
  }

  taskCommands(binding: Binding) {
    const options = this.taskOptions(binding);
    const commands = this.taskControls(binding, "home", options);
    const lines = [...commands.help(), "/status — карточка задачи"];
    if (commands.permitted("limits", false) && this.desktop.capabilities.usageReset && this.desktop.consumeUsageReset)
      lines.push("/limits reset [каталог] — открыть подтверждение сброса");
    if (commands.permitted("goal", false))
      lines.push("/goal pause, /goal resume, /goal clear, /goal set <keep|none|число> <текст>");
    if (this.renameState(binding)?.vkTitleUpdated === false) lines.push("/rename-vk — повторить синхронизацию имени VK");
    if (commands.permitted("move", false)) {
      if (options.moveTask) lines.push("/move project <ID|none> — изменить проект");
      if (options.transferTask) lines.push("/move source <каталог> [ID проекта|none] — перенести задачу");
      for (const item of transferRecovery(this.store.transfer(binding.id)))
        lines.push("/move " + item.argument + " — " + item.label);
    }
    return lines;
  }

  private taskControls(binding: Binding, view: PanelState["view"] = "home", options = this.taskOptions(binding)) {
    const desktop = this.desktop;
    const share = view === "share";
    return sessionControls({
      models: () => !!options.selectModel,
      home: () => true,
      limits: () => this.managerOptions.limits,
      goal: () => !!options.goals && !!desktop.getGoal && !!desktop.setGoal && !!desktop.clearGoal,
      rename: () => !!options.renameTask,
      archive: () => !!options.archiveTask,
      move: () => !!options.moveTask || options.transferTask,
      share: () => true,
      path: () => true,
      openDesktop: () => !options.openDesktop ? false
        : share || this.details(binding.id).status === "unavailable" || "command",
      link: () => share || "command",
      export: () => !!options.exportMarkdown && (share || "command"),
    }, { application: "Codex", page: share ? "share" : "home", modelEffort: true, modelPages: true });
  }

  private unavailableAction(key: string): never {
    if (key === "openDesktop") throw new ActionRejectedError("Открытие задачи недоступно в текущем подключении.");
    if (key === "models" || key === "select") throw new ActionRejectedError("Выбор модели недоступен в текущем подключении.");
    throw new ActionRejectedError("Действие недоступно в текущем подключении. Обнови /menu.");
  }

  private cardText(binding: Binding, role: "owner" | "viewer"): string {
    const details = this.details(binding.id);
    const location = this.desktop.taskLocation?.(binding);
    const delivery = taskDeliveryLine(this.store.taskDeliveryState(binding.id));
    const connected = details.status !== "unavailable";
    const model = !connected && details.model ? details.model + " (по последним данным)" : details.model;
    const context = details.context ? `${details.context.percent.toFixed(1)}% · ${number(details.context.used)} / ${number(details.context.window)} токенов` : "нет данных";
    const next = connected && details.nextModel && (details.nextModel !== details.model || details.nextEffort !== details.effort)
      ? { model: details.nextModel, detail: details.nextEffort ?? "по умолчанию" } : undefined;
    const lines = taskCardLines({
      title: short(binding.title), status: statuses[details.status], model,
      source: "Codex", catalog: location?.source ?? binding.sourceLabel, project: location?.project,
      effort: connected ? details.effort ?? "нет данных" : undefined, failure: details.status === "failed" ? taskFailureText(details.failure) : undefined,
      next, context: { value: context, source: "Контекст — по последним данным Codex, не суммарный расход за задачу." },
    });
    lines.push(connected ? "Codex на связи." : "Нет связи с задачей Codex.", delivery);
    if (role === "owner") {
      const canContinue = connected && !binding.paused && !this.store.transferBlocksInput(binding.id);
      lines.push("", canContinue ? "Сообщение в беседе продолжает эту задачу. /menu — открыть меню снова." : "/menu — обновить состояние.");
    }
    return lines.join("\n");
  }

  private renderTask(binding: Binding, state: PanelState): void {
    if (binding.peerId === null) return;
    const button = (label: string, command: PanelAction["command"]) => this.button(binding.peerId!, state, label, command);
    const extra: MenuItem[] = [];
    const transfer = this.store.transfer(binding.id);
    for (const item of transferRecovery(transfer)) extra.push(button(item.label, item.command));
    const rename = this.renameState(binding);
    if (rename && !rename.vkTitleUpdated) {
      extra.push(this.button(binding.peerId, state, "Повторить для VK", "renameVk", { title: rename.title }));
    }
    const renameStatus = rename ? [
      rename.liveTitleUpdated ? "Codex: новое имя подтверждено в открытой задаче." : "Codex: новое имя сохранено в каталоге, но открытая задача его ещё не подтвердила. Для немедленного обновления окна используй переименование в самом Codex.",
      rename.vkTitleUpdated ? `VK: ${taskChatTitle(rename.title)}` : "VK: переименование не подтверждено. «Повторить для VK» проверит название и повторит только этот шаг.",
    ].join("\n") : "";
    const transferNote = transfer && !["complete", "cancelled"].includes(transfer.phase) ? transferStatus(transfer) : "";
    const suggestion = this.suggestions.menuButton(binding);
    if (suggestion) extra.push({ choices: [() => suggestion], fallback: "/suggest — следующий промт" });
    const text = [this.cardText(binding, "owner"), renameStatus, transferNote, state.note].filter(Boolean).join("\n\n");
    this.show(binding.peerId, state, this.taskControls(binding).render(text, button, extra));
  }
  private applicationIndex() {
    const ids = this.applications.entries.map(entry => [entry.key, entry.button.action]);
    return createHash("sha256").update(JSON.stringify(ids)).digest("hex");
  }

  private renderApplications(page: number, fresh: boolean) {
    const entries = this.applications.entries;
    const size = pageSize(entries.length, true);
    const pages = Math.max(1, Math.ceil(entries.length / size));
    if (!Number.isSafeInteger(page) || page < 0 || page >= pages)
      throw new ActionRejectedError("Такой страницы нет. Открой /apps.");
    const peer = this.access.ownerId;
    const state = this.newState(peer, null, "applications", fresh);
    state.page = page;
    state.applicationIndex = this.applicationIndex();
    const visible = entries.slice(page * size, (page + 1) * size);
    const lines = ["VKodex · приложения", "Страница " + (page + 1) + "/" + pages];
    if (!visible.length) lines.push(this.applications.codexDisconnected ? "Нет доступных приложений." : "Дополнительных приложений нет. Задачи Codex доступны в /menu.");
    const buttons = visible.map(entry => {
      lines.push("", short(entry.hint, 180), short(entry.help, 180));
      return entry.button;
    });
    if (page > 0) buttons.push(this.button(peer, state, "← Назад", "applications", { page: page - 1 }));
    if (page + 1 < pages) buttons.push(this.button(peer, state, "Далее →", "applications", { page: page + 1 }));
    buttons.push(this.button(peer, state, "Менеджер", "home"));
    this.show(peer, state, { text: lines.join("\n"), buttons });
  }

  private renderManager(state: PanelState): void {
    const options = this.managerOptions;
    const health = this.store.getValue<BridgeHealthSnapshot>("health:latest");
    const text = [
      "VKodex · менеджер",
      ...(options.codex ? [readbackNotice("/health", nativeDenials(this.store, this.access)[0]).trim()].filter(Boolean) : []),
      `Процесс: ${path.basename(process.execPath)}`,
      `Мост работает: ${number((Date.now() - this.startedAt) / 60_000)} мин`,
    ];
    if (options.codex) {
      const bindings = this.store.bindings();
      const active = bindings.filter(binding => binding.attached && binding.peerId !== null);
      text.push(
        `Задач в каталоге: ${this.catalogCount ?? "нет данных"}`,
        `Связанных бесед: ${bindings.filter(binding => binding.peerId !== null).length}`,
        `Трансляция включена: ${active.length}`,
        `Подключено к Codex: ${active.filter(binding => this.live.has(binding.id)).length}`,
      );
    } else text.push("Подключение Codex отключено.");
    text.push(`Сообщений в очереди: ${this.store.pendingCount()}`, "");
    if (health) text.push(formatHealthSummary(health));
    else {
      text.push("Health: ещё не запускался");
      const api = options.codex && this.desktop.compatibility?.();
      if (api) text.push(`Live API: ${api.state}`, api.message);
    }
    text.push("");
    const buttons: MenuItem[] = [];
    if (options.codex) {
      text.push(...(this.desktop.catalogWarnings?.() ?? []),
        "Комментарии — тихо; готовые ответы — с уведомлением.", "Команды и изменения файлов не пересылаются.", "",
        "Выбери проект, затем задачу, чтобы открыть связанную VK-беседу. /menu — открыть меню снова.");
      buttons.push(this.token(this.access.ownerId, state, "Задачи Codex", { type: "browseProjects", page: 0 }));
      if (options.create) buttons.push(this.token(this.access.ownerId, state, "Новая задача", { type: "new" }));
      buttons.push(this.button(this.access.ownerId, state, "Проекты", "projects"));
    }
    const entries = this.applications.entries;
    if (entries.length) buttons.push({
      choices: entries.map(entry => () => entry.button),
      hint: entries.map(entry => entry.hint).join("\n"),
      fallback: "Другие приложения — /apps или кнопка «Приложения».",
      more: () => {
        state.applicationIndex = this.applicationIndex();
        return this.button(this.access.ownerId, state, "Приложения", "applications", { page: 0 });
      },
    });
    if (options.limits) buttons.push(this.button(this.access.ownerId, state, "Лимиты Codex", "limits"));
    if (options.health) buttons.push(this.button(this.access.ownerId, state, "Проверить здоровье", "health"));
    buttons.push(this.button(this.access.ownerId, state, "Обновить", "home"));
    this.show(this.access.ownerId, state, inlineMenu(text.join("\n"), buttons));
  }
  private waiting(binding: Binding, note: string, fresh = false): void {
    const state = this.newState(binding.peerId!, binding.id, "home", fresh);
    state.note = note;
    this.renderTask(binding, state);
  }
  private usageResetTask(peerId: number, bindingId: string | null, sourceId: string): Binding | { hostId: "local"; threadId: string; sourceId?: string } {
    if (bindingId) {
      const binding = this.bound(peerId, bindingId);
      if ((binding.sourceId ?? "") !== sourceId) throw new ActionRejectedError("Кнопка относится к другому каталогу Codex.");
      return binding;
    }
    const source = (this.desktop.listSources?.() ?? []).find(item => item.id === sourceId);
    if (!source) throw new ActionRejectedError("Каталог Codex больше не подключён.");
    return { hostId: "local", threadId: "", ...(sourceId ? { sourceId } : {}) };
  }
  private async renderLimits(peerId: number, state: PanelState, note?: string): Promise<void> {
    this.checkLimitsAccess();
    const scope = this.panelScope(peerId, state);
    let usages: readonly AccountUsage[] = [];
    let failure: string | undefined;
    try { usages = await this.desktop.accountUsage!(scope.binding); }
    catch (error) {
      const reason = error instanceof DesktopUnavailableError || error instanceof ActionRejectedError
        ? error.message : "Не удалось получить свежие данные о лимитах.";
      failure = `Лимиты Codex\n\n${reason}`;
    }
    scope.check();
    this.checkLimitsAccess();
    const task = scope.binding;
    if (task && usages.some(usage => (usage.sourceId ?? "") !== (task.sourceId ?? "")))
      throw new ActionRejectedError("Данные относятся к другому каталогу Codex. Обнови /limits.");
    const resettable = this.desktop.capabilities.usageReset && this.desktop.consumeUsageReset
      ? usages.filter(usage => (usage.resetCredits ?? 0) > 0 && usage.sourceId !== undefined).slice(0, 8) : [];
    const buttons = resettable.map(usage => this.button(peerId, state, usages.length === 1 ? "Сбросить лимит" : `Сбросить · ${usage.sourceLabel ?? "каталог"}`, "limitsReset", { sourceId: usage.sourceId! }));
    buttons.push(this.button(peerId, state, "Обновить лимиты", "limits"), this.button(peerId, state, "Меню", "home"));
    this.show(peerId, state, { text: [note, failure ?? accountUsageText(usages)].filter(Boolean).join("\n\n"), buttons });
  }
  private async home(peerId: number, note?: string, fresh = false): Promise<void> {
    const binding = this.store.byPeer(peerId); const state = this.newState(peerId, binding?.id ?? null, "home", fresh);
    if (note) state.note = note;
    if (binding) {
      try { await this.refresh(binding); }
      catch (error) {
        state.note = error instanceof DesktopUnavailableError && !(error instanceof TaskNotOpenError) ? error.message
          : this.taskOptions(binding).openDesktop ? "Проверь подключение в выбранном каталоге. /open — открыть задачу в приложении Codex."
          : "Проверь подключение в выбранном каталоге Codex.";
      }
      this.renderTask(this.assertShortcutBinding(peerId, binding, state.generation!), state);
    }
    else { this.lastCatalogAt = 0; await this.tick(); this.renderManager(state); }
  }

  failure(peerId: number, screenId: string, error: unknown): void {
    const state = this.state(peerId); const binding = this.store.byPeer(peerId);
    if (state?.view !== "home" || state.id !== screenId || !binding?.attached || binding.id !== state.bindingId ||
        (state.generation ?? 0) !== this.store.streamGeneration(binding.id)) return;
    state.note = error instanceof ActionRejectedError || error instanceof DesktopUnavailableError || error instanceof UncertainActionError ? error.message : "Операция не подтверждена. Проверь результат в Codex; автоматического повтора не будет.";
    this.renderTask(binding, state);
  }
}
