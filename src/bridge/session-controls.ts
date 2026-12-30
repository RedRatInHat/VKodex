import { MENU_BUTTON, typedButton, type BridgeInput, type Button } from "./contracts.js";
import { sessionActions, type SessionAction } from "./session-actions.js";
import { inlineMenu, type MenuItem } from "./interactive-view.js";

type ControlDefinition = Omit<SessionAction<string>, "key" | "available">;

interface Presentation {
  readonly application: string;
  readonly page?: "home" | "status" | "session" | "help" | "share";
  readonly modelEffort?: boolean;
  readonly modelPages?: boolean;
  readonly queueFiles?: boolean;
}

export const TASK_MENU_LABEL = "Меню задачи";

// This order is also the default home layout. A connection supplies only
// the actions it supports and a live permission check for each one.
function controls(view: Presentation) {
  return {
    models: { command: "/models", label: view.modelEffort ? "Модель / рассуждение" : "Модель",
      description: "доступные модели", ...(view.modelPages ? { arguments: "optional" as const, usage: "[страница]" } : {}) },
    home: { command: "/menu", label: view.page === "share" ? "Назад" :
      view.page === "status" || view.page === "session" || view.page === "help" ? TASK_MENU_LABEL : "Обновить", description: "меню задачи" },
    status: { command: "/status", label: view.page === "status" ? "Обновить" : "Статус", description: "состояние связи и доставки" },
    session: { command: "/session", label: view.page === "session" ? "Обновить" : "О сессии", description: "сведения о сессии" },
    help: { command: "/help", label: "Команды", description: "эта справка" },
    compact: { command: "/compact", label: "Сжать контекст", description: "сжать контекст свободной сессии" },
    limits: { command: "/limits", label: "Лимиты " + view.application, arguments: "optional", description: "лимиты аккаунта" },
    goal: { command: "/goal", label: "Цель", arguments: "optional", description: "показать цель и управление" },
    rename: { command: "/rename", label: "Переименовать", arguments: "optional", usage: "[название]", description: "переименовать задачу" },
    archive: { command: "/archive", label: "Архивировать", description: "открыть подтверждение архивации" },
    move: { command: "/move", label: "Переместить", arguments: "optional", description: "переместить задачу" },
    share: { command: "/share", label: "Поделиться", description: "варианты доступа к задаче" },
    path: { command: "/path", label: "Рабочая директория", description: "показать рабочую папку" },
    openDesktop: { command: "/open", label: "Открыть в " + view.application, description: "открыть в приложении" },
    link: { command: "/link", label: "Диплинк", description: "получить ссылку" },
    export: { command: "/export", label: "Markdown-файл", description: "выгрузить историю" },
    stop: { command: "/stop", label: "Остановить", description: "остановить текущий ход" },
    queue: { command: "/queue", label: "В очередь", usage: "<промпт>", arguments: "optional",
      description: view.queueFiles ? "добавить текст или вложения в очередь " + view.application
        : "добавить текст в очередь " + view.application },
    suggest: { command: "/suggest", label: "Подсказка", description: "получить подсказку для следующего сообщения" },
    questions: { command: "/questions", label: "Вопросы", description: "показать открытые вопросы " + view.application + " и обновить кнопки" },
    detach: { command: "/detach", label: "Отключить", description: "отключить трансляцию, не останавливая задачу" },
  } satisfies Record<string, ControlDefinition>;
}

type Control = keyof ReturnType<typeof controls>;
export type SessionControl = Control | "select";
type Access = SessionAction<string>["available"];

const sessionVerbs = controls({ application: "" });
export const sessionVerb = (key: Control) => sessionVerbs[key].command;

// Route queued input before interpreting any command inside the payload.
// An empty argument still carries an attachment. Undefined means no /queue.
const queue = sessionActions([{ ...sessionVerbs.queue, key: "queue", available: () => "command" }]);
export function queuedPrompt(text: string) {
  return queue.command(text)?.argument;
}

const selectCommand = "/model";
export const sessionCommands: ReadonlySet<string> = new Set([
  ...Object.values(sessionVerbs).map(control => control.command), selectCommand,
]);

// A declined command is never a prompt. Include only known verbs, never
// an unknown token or the user's original arguments.
const unavailable = new Map([
  [sessionVerbs.stop.command, "Остановить конкретный ход безопасно можно только в приложении."],
  [sessionVerbs.queue.command, "Отложенный запуск после текущего хода не подтверждён. Запрос не поставлен в очередь."],
  [sessionVerbs.questions.command, "Это подключение не передаёт вопросы в VK. Проверь /status и ответь на вопрос в приложении."],
  [sessionVerbs.openDesktop.command, "Перейди к сессии в приложении. Мост не может подтвердить открытие нужной вкладки."],
  [sessionVerbs.models.command, "Список доступен после подключения выбора модели. Открой его в приложении."],
  [selectCommand, "Для этой беседы выбор модели из VK не включён. Измени модель в приложении или открой /menu."],
  [sessionVerbs.compact.command, "Сжатие через мост недоступно. После изменения истории нужна повторная сверка."],
  [sessionVerbs.goal.command, "Управление целью недоступно."],
  [sessionVerbs.limits.command, "Нет проверенных данных о лимитах этой сессии."],
  [sessionVerbs.suggest.command, "Подсказки для этой сессии недоступны."],
  ["/new", "Создание в этой беседе недоступно. Новый чат не создан."],
]);

export function unavailableCommand(application: string, verb: string) {
  const reason = unavailable.get(verb);
  if (reason) return application + " · " + verb + "\n" + reason;
  return (sessionCommands.has(verb) ? application + " · " + verb + "\n" : "") +
    "Эта команда недоступна. Открой /help для списка доступных действий.";
}

export function sessionControls<const K extends Control>(grants: Record<K, Access>, view: Presentation) {
  const catalog: Record<Control, ControlDefinition> = controls(view);
  const supports = (key: Control): key is K => Object.hasOwn(grants, key);
  const keys = (Object.keys(catalog) as Control[]).filter(supports);
  if (keys.length !== Object.keys(grants).length) throw Error("Unknown session control");
  const menu = sessionActions<K>(keys.map(key => ({ ...catalog[key], key, available: grants[key] })));
  const layout: Control[] = view.page === "status" ? ["status", "models", "compact", "home"]
    : view.page === "session" ? ["session", "home"]
    : view.page === "help" ? ["home"]
    : view.page === "share" ? ["openDesktop", "link", "export", "home"] : keys;

  // Selection needs a value from a command or a bound option token. Never
  // put a bare mutation on the home keyboard, even when it is authorized.
  const modelKey = keys.find(key => key === "models");
  const select = modelKey ? sessionActions([{
    key: "select", command: selectCommand, arguments: "required", label: "Выбрать модель",
    usage: view.modelEffort ? "<модель> [уровень]" : "<модель>",
    description: view.modelEffort ? "выбрать модель и уровень рассуждения" : "выбрать модель для следующего сообщения",
    available: grants[modelKey],
  }]) : undefined;
  const byKey = (key: string) => key === "select" ? select : menu;
  function command(text: string) {
    const value = text.trim();
    if (value === MENU_BUTTON.label) return menu.command("/menu");
    // A bare /model is read-only for every provider. Keep the original
    // case of IDs, and pass both spellings through the same permission.
    const normalized = value.replace(/^\/models?(?=\s|$)/iu, verb => verb.toLowerCase());
    if (normalized === selectCommand) return menu.command(sessionVerbs.models.command);
    return menu.command(normalized) ?? select?.command(normalized);
  }

  return {
    render(text: string, issue: (label: string, key: K) => Button, extra: readonly MenuItem[] = []) {
      const items = menu.buttons<MenuItem>((label, key, verb) => key === "home" ? issue(label, key)
        : { choices: [() => issue(label, key)], fallback: verb + " — " + label }, layout.filter(supports));
      return inlineMenu(text, [...items, ...extra]);
    },
    command,
    help: () => [...menu.help(), ...(select?.help() ?? [])],
    // A callback is an opaque token, never a verb. A /button shortcut has
    // exactly the same authority as its VK counterpart.
    resolve(input: Pick<BridgeInput, "text" | "action">, decode?: (token: string) => string | undefined) {
      const token = input.action ?? typedButton(input.text);
      if (token === undefined) return command(input.text);
      const key = token === MENU_BUTTON.action ? "home" : decode?.(token);
      const action = key ? byKey(key)?.callback(key) : undefined;
      return action ? { ...action, token } : { status: "stale" as const };
    },
    // Recheck a multi-step action at its execution boundary. The original
    // caller is still a button or a direct command, even on a child screen.
    permitted: (key: string, button: boolean) => byKey(key)?.permitted(key, button) === true,
  };
}
