import type { Button } from "./contracts.js";
import { sessionActions, type SessionAction } from "./session-actions.js";

type ControlDefinition = Omit<SessionAction<string>, "key" | "available">;

interface Presentation {
  readonly application: string;
  readonly page?: "home" | "status" | "share";
  readonly modelEffort?: boolean;
  readonly modelPages?: boolean;
  /** Keep clients where /model without a value has always shown the list. */
  readonly modelListAlias?: boolean;
}

// This order is also the default home layout. A connection supplies only
// the actions it supports and a live permission check for each one.
function controls(view: Presentation) {
  return {
    models: { command: "/models", label: view.modelEffort ? "Модель / рассуждение" : "Модель",
      description: "доступные модели", ...(view.modelPages ? { arguments: "optional" as const } : {}) },
    home: { command: "/menu", label: view.page === "share" ? "Назад" : "Обновить", description: "меню задачи" },
    status: { command: "/status", label: view.page === "status" ? "Обновить" : "Статус", description: "состояние связи и доставки" },
    session: { command: "/session", label: "О сессии", description: "сведения о сессии" },
    help: { command: "/help", label: "Команды" },
    compact: { command: "/compact", label: "Сжать контекст", description: "сжать контекст свободной сессии" },
    limits: { command: "/limits", label: "Лимиты " + view.application, arguments: "optional", description: "лимиты аккаунта" },
    goal: { command: "/goal", label: "Цель", arguments: "optional", description: "показать цель и управление" },
    rename: { command: "/rename", label: "Переименовать", arguments: "optional", description: "переименовать задачу" },
    archive: { command: "/archive", label: "Архивировать", description: "архивировать задачу" },
    move: { command: "/move", label: "Переместить", arguments: "optional", description: "переместить задачу" },
    share: { command: "/share", label: "Поделиться", description: "варианты доступа к задаче" },
    path: { command: "/path", label: "Рабочая директория", description: "показать рабочую папку" },
    openDesktop: { command: "/open", label: "Открыть в " + view.application, description: "открыть в приложении" },
    link: { command: "/link", label: "Диплинк", description: "получить ссылку" },
    export: { command: "/export", label: "Markdown-файл", description: "выгрузить историю" },
  } satisfies Record<string, ControlDefinition>;
}

type Control = keyof ReturnType<typeof controls>;
type Access = SessionAction<string>["available"];

export function sessionControls<const K extends Control>(grants: Record<K, Access>, view: Presentation) {
  const catalog: Record<Control, ControlDefinition> = controls(view);
  const supports = (key: Control): key is K => Object.hasOwn(grants, key);
  const keys = (Object.keys(catalog) as Control[]).filter(supports);
  if (keys.length !== Object.keys(grants).length) throw Error("Unknown session control");
  const menu = sessionActions<K>(keys.map(key => ({ ...catalog[key], key, available: grants[key] })));
  const layout: Control[] = view.page === "status" ? ["status", "models", "compact"]
    : view.page === "share" ? ["openDesktop", "link", "export", "home"] : keys;

  // Selection needs a value from a command or a bound option token. Never
  // put a bare mutation on the home keyboard, even when it is authorized.
  const modelKey = keys.find(key => key === "models");
  const select = modelKey ? sessionActions([{
    key: "select", command: "/model", arguments: "required", label: "Выбрать модель",
    description: "выбрать модель для следующего сообщения", available: grants[modelKey],
  }]) : undefined;
  return {
    buttons: (issue: (label: string, key: K) => Button) => menu.buttons(issue, layout.filter(supports)),
    help: () => [...menu.help(), ...(select?.help() ?? [])],
    callback: (key: string) => key === "select" ? select?.callback(key) : menu.callback(key),
    command(text: string) {
      if (view.modelListAlias && text.trim() === "/model") return menu.command("/models");
      return menu.command(text) ?? select?.command(text);
    },
  };
}
