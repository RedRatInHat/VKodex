import { isTaskMenuRequest, type BridgeInput } from "../bridge/contracts.js";
import { sessionActions } from "../bridge/session-actions.js";
import type { OpenCodeBinding } from "./journal.js";

const pages = ["home", "status", "session", "help"] as const;
export type TaskPage = typeof pages[number];

export function modelMenuAction(b: OpenCodeBinding, tag?: string) {
  return "oc:models:" + (tag?.slice(0, 36) ?? b.id);
}

export function taskAction(b: OpenCodeBinding, tag: string | undefined, page: TaskPage) {
  // Retain the wire format of existing keyboards and their admission scope.
  return "oc:" + page + ":" + (tag ? tag.slice(0, 32) : b.id + ":" + b.revision);
}

interface LiveMenu {
  readonly page: "home" | "status";
  readonly selectable: boolean;
  readonly compact: boolean;
}

export function taskControls(b: OpenCodeBinding, live?: LiveMenu) {
  const home = live?.page !== "status";
  const model = { key: "model", command: "/model", arguments: "optional", label: "Модель",
    description: "выбрать модель для следующего сообщения", available: () => !!b.models && (!live || live.selectable) } as const;
  return sessionActions([
    { key: "home", command: "/menu", label: "Обновить", description: "меню задачи", available: () => home },
    { key: "status", command: "/status", label: home ? "Статус" : "Обновить",
      description: "состояние связи и доставки", available: () => true },
    { key: "session", command: "/session", label: "О сессии", description: "сведения о сессии", available: () => home },
    { key: "help", command: "/help", label: "Команды", available: () => home },
    model,
    { key: "compact", command: "/compact", label: "Сжать контекст",
      description: "сжать контекст свободной сессии", available: () => !!b.compact && (!live || live.compact) },
  ]);
}

// Native selection and compaction proofs are checked again by their handlers
// against an observed, current session just before the operation is reserved.
export function taskControl(input: BridgeInput, b: OpenCodeBinding, tag?: string) {
  const actions = taskControls(b);
  const text = input.text.trim();
  if (isTaskMenuRequest(input)) return actions.command(!input.action && text === "/status" ? "/status" : "/menu");
  const token = input.action ?? /^\/button\s+(\S+)$/u.exec(text)?.[1];
  if (token === undefined) {
    // Preserve case-insensitive /model without normalizing a model ID.
    return actions.command(text.replace(/^\/model(?=\s|$)/iu, "/model"));
  }
  for (const page of pages) {
    if (token === taskAction(b, tag, page)) return actions.callback(page);
  }
  if (token === modelMenuAction(b, tag) || /^oc:model:[0-9a-f-]{36}$/u.test(token))
    return { ...actions.callback("model")!, token };
  if (/^oc:compact:[0-9a-f-]{36}$/u.test(token)) return { ...actions.callback("compact")!, token };
  return { status: "stale" as const };
}
