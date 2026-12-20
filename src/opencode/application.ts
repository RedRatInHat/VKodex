import type { ApplicationRegistration, ManagerEntry } from "../bridge/applications.js";
import { picker } from "./catalog.js";
import { openCodeJournal, openCodeStorage } from "./journal.js";
import { openCodeHealth, OpenCodeRouter, pilotCommand, type OpenCodePilot } from "./router.js";

const manager: ManagerEntry = {
  button: { label: "OpenCode", action: picker.home },
  hint: "Сессии и статус OpenCode — кнопка «OpenCode» или /opencode.",
  help: "/opencode — подключение и статус пилота OpenCode",
};

export function openCodeApplication(options: {
  readonly pilots?: readonly OpenCodePilot[];
  readonly unavailable?: number;
  readonly conflicts?: number;
} = {}): ApplicationRegistration {
  const { pilots = [], unavailable = 0, conflicts = 0 } = options;
  return {
    ...openCodeStorage(pilots.length > 0),
    ...(pilots.length || unavailable ? { manager } : {}),
    unavailable: "OpenCode недоступен. Проверь плагин в OpenCode Desktop и подключение к мосту. Запросы в сессии не отправлены.",
    matchesManager: pilotCommand,
    start({ access, store, chat, now }) {
      const connection = pilots.length ? new OpenCodeRouter(access, store, chat, pilots, now) : undefined;
      return {
        ...(connection ? { connection } : {}),
        health: () => openCodeHealth(openCodeJournal(store), connection, unavailable, now(), conflicts),
      };
    },
  };
}
