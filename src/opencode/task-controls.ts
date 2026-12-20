import { isTaskMenuRequest, type BridgeInput } from "../bridge/contracts.js";
import { sessionControls } from "../bridge/session-controls.js";
import { permissionTag } from "../bridge/application-access.js";
import type { OpenCodeBinding } from "./journal.js";

const pages = ["home", "status", "session", "help"] as const;
export type TaskPage = typeof pages[number];

export function modelMenuAction(b: OpenCodeBinding, tag?: string) {
  return "oc:models:" + (permissionTag(b, tag)?.slice(0, 36) ?? b.id);
}

export function taskAction(b: OpenCodeBinding, tag: string | undefined, page: TaskPage) {
  // Retain the wire format of existing keyboards and their admission scope.
  const scope = permissionTag(b, tag);
  return "oc:" + page + ":" + (scope ? scope.slice(0, 32) : b.id + ":" + b.revision);
}

interface LiveMenu {
  readonly page: "home" | "status";
  readonly selectable: boolean;
  readonly compact: boolean;
}

export function taskControls(b: OpenCodeBinding, live?: LiveMenu) {
  const home = live?.page !== "status";
  return sessionControls({
    models: () => !!b.models && (!live || live.selectable),
    home: () => home,
    status: () => true,
    session: () => home,
    help: () => home,
    compact: () => !!b.compact && (!live || live.compact),
  }, { application: "OpenCode", page: live?.page ?? "home", modelListAlias: true });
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
    return actions.command(text.replace(/^\/models?(?=\s|$)/iu, verb => verb.toLowerCase()));
  }
  for (const page of pages) {
    if (token === taskAction(b, tag, page)) return actions.callback(page);
  }
  if (token === modelMenuAction(b, tag)) return { ...actions.callback("models")!, token };
  if (/^oc:model:[0-9a-f-]{36}$/u.test(token)) return { ...actions.callback("select")!, token };
  if (/^oc:compact:[0-9a-f-]{36}$/u.test(token)) return { ...actions.callback("compact")!, token };
  return { status: "stale" as const };
}
