import { sessionKeyboard } from "../bridge/session-keyboard.js";
import type { OpenCodeBinding } from "./journal.js";

export function taskKeyboard(binding: OpenCodeBinding, window?: string) {
  return sessionKeyboard({
    prefix: "oc", application: "OpenCode", modelListAlias: true,
    models: !!binding.models, compact: !!binding.compact,
  }, binding, window);
}
