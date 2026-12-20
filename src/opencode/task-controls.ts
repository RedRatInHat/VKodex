import type { BridgeInput } from "../bridge/contracts.js";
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
  readonly page: TaskPage;
  readonly selectable: boolean;
  readonly compact: boolean;
}

export function taskControls(b: OpenCodeBinding, live: LiveMenu | "admission") {
  return sessionControls({
    models: () => !!b.models && (live === "admission" || live.selectable),
    home: () => true,
    status: () => true,
    session: () => true,
    help: () => true,
    compact: () => !!b.compact && (live === "admission" || live.compact),
  }, { application: "OpenCode", page: live === "admission" ? "home" : live.page, modelListAlias: true });
}

// Native selection and compaction proofs are checked again by their handlers
// against an observed, current session just before the operation is reserved.
export function taskControl(input: BridgeInput, b: OpenCodeBinding, tag?: string) {
  return taskControls(b, "admission").resolve(input, token => {
    for (const page of pages) if (token === taskAction(b, tag, page)) return page;
    if (token === modelMenuAction(b, tag)) return "models";
    if (/^oc:model:[0-9a-f-]{36}$/u.test(token)) return "select";
    if (/^oc:compact:[0-9a-f-]{36}$/u.test(token)) return "compact";
    return undefined;
  });
}
