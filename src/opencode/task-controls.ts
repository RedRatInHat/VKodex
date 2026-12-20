import { sessionKeyboard } from "../bridge/session-keyboard.js";
import type { OpenCodeBinding } from "./journal.js";
import { picker } from "./catalog.js";

export function taskKeyboard(binding: OpenCodeBinding, window?: string) {
  return sessionKeyboard({
    prefix: picker.controls.prefix, application: picker.controls.name, modelListAlias: true,
    models: !!binding.models, compact: !!binding.compact,
  }, binding, window);
}
