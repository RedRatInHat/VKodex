import type { SessionMenu } from "../bridge/session-keyboard.js";
import type { OpenCodeBinding } from "./journal.js";
import { picker } from "./catalog.js";

export function taskMenu(binding: OpenCodeBinding): SessionMenu {
  return {
    prefix: picker.controls.prefix, application: picker.controls.name, modelListAlias: true,
    models: !!binding.models, compact: !!binding.compact,
  };
}
