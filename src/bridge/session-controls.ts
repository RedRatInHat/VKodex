import { MENU_BUTTON, typedButton, type BridgeInput, type Button } from "./contracts.js";
import { sessionActions, type SessionAction } from "./session-actions.js";
import { inlineMenu, type MenuItem } from "./interactive-view.js";

type ControlDefinition = Omit<SessionAction<string>, "key" | "available">;

interface Presentation {
  readonly application: string;
  readonly page?: "home" | "status" | "session" | "help" | "share";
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
      description: "доступные модели", ...(view.modelPages ? { arguments: "optional" as const, usage: "[страница]" } : {}) },
    home: { command: "/menu", label: view.page === "share" ? "Назад" :
      view.page === "status" || view.page === "session" || view.page === "help" ? "Меню задачи" : "Обновить", description: "меню задачи" },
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
  } satisfies Record<string, ControlDefinition>;
}

export const sessionCommands: ReadonlySet<string> = new Set([
  ...Object.values(controls({ application: "" })).map(control => control.command), "/model",
]);

type Control = keyof ReturnType<typeof controls>;
export type SessionControl = Control | "select";
type Access = SessionAction<string>["available"];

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
    key: "select", command: "/model", arguments: "required", label: "Выбрать модель",
    usage: view.modelEffort ? "<модель> [уровень]" : "<модель>",
    description: view.modelEffort ? "выбрать модель и уровень рассуждения" : "выбрать модель для следующего сообщения",
    available: grants[modelKey],
  }]) : undefined;
  const byKey = (key: string) => key === "select" ? select : menu;
  function command(text: string) {
    const value = text.trim();
    if (value === MENU_BUTTON.label) return menu.command("/menu");
    if (view.modelListAlias) {
      // Only the verb is case insensitive. Model IDs keep their original case.
      const normalized = value.replace(/^\/models?(?=\s|$)/iu, verb => verb.toLowerCase());
      if (normalized === "/model") return menu.command("/models");
      return menu.command(normalized) ?? select?.command(normalized);
    }
    return menu.command(value) ?? select?.command(value);
  }

  return {
    render(text: string, issue: (label: string, key: K) => Button, extra: readonly MenuItem[] = []) {
      const items = menu.buttons<MenuItem>((label, key, verb) => key === "home" ? issue(label, key)
        : { choices: [() => issue(label, key)], fallback: verb + " — " + label }, layout.filter(supports));
      return inlineMenu(text, [...items, ...extra]);
    },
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
