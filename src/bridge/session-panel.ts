import type { View } from "./contracts.js";
import { buttonHelp, taskCardLines, type TaskCard } from "./interactive-view.js";
import { creationHint, type Availability, type SessionPage, type sessionKeyboard } from "./session-keyboard.js";

export interface SessionPanel extends Pick<TaskCard, "status" | "model" | "project" | "agent"> {
  readonly client: string;
  readonly version: string;
  readonly manager: string;
  readonly create?: string | undefined;
  readonly history?: { count: number; shortId: string } | undefined;
  readonly activity: "idle" | "busy" | "waiting" | "held" | "other";
  readonly input: "control" | "text" | "steer" | "desktop";
  readonly files?: string | undefined;
  readonly choice?: { model: string } | "stale" | undefined;
  report(): string;
  delivery(): string;
}

export type SessionInputFacts = Pick<SessionPanel, "activity" | "input" | "choice">;

export function answerInClient(client: string) {
  return "На вопросы и запросы разрешений отвечай в " + client + ".";
}

/** Used both for instructions on the card and for the last read before dispatch.
 * A control message additionally needs an exact grant from the adapter. */
export function sessionInputMode({ activity, input, choice }: SessionInputFacts) {
  if (input === "desktop" || choice === "stale") return "blocked";
  if (activity === "busy" && input === "steer") return "steer";
  if (activity !== "idle") return "blocked";
  return input === "control" ? "control" : "text";
}

// Accept only public facts. The protocol supplies proofs for actions, never
// native records, raw paths or a second VK keyboard.
export function sessionPanel(keyboard: ReturnType<typeof sessionKeyboard>, page: SessionPage,
  info: SessionPanel, live: Availability, inspectable = false): View {
  const { activity, input, choice, client } = info;
  const { application, modelsEnabled } = keyboard;
  const idle = activity === "idle";
  const selectable = idle && modelsEnabled && live.selectable;
  const { help, render } = keyboard.page(page, { selectable, compact: idle ? live.compact : undefined });
  const mode = sessionInputMode(info);
  const writable = mode !== "blocked";
  if (page === "help") {
    const commands = [application + " · Команды", ...help()];
    if (inspectable) commands.push(buttonHelp);
    if (!writable) commands.push("Ввод из VK сейчас недоступен. Проверь /status.");
    else if (input === "control") commands.push("В этой беседе принимаются только контрольные сообщения.");
    else {
      commands.push(info.files ?? "В этой беседе можно отправить только текст.");
      commands.push("Обычное сообщение продолжает сессию." +
        (input === "steer" ? " Во время работы оно передаётся как уточнение." : ""));
    }
    commands.push(answerInClient(client));
    commands.push("Управление подключением — " + info.manager + " в личном чате с ботом.");
    if (info.create) commands.push(creationHint(info.create));
    return render(commands.join("\n"));
  }
  const title = page === "session" ? application + " " + info.version + " · Сессия"
    : application + (page === "status" ? " · Статус" : " · Меню задачи");
  const lines = taskCardLines({
    title, status: info.status, model: info.model, agent: info.agent, source: info.client, project: info.project,
    next: page === "home" && selectable && choice && choice !== "stale"
      ? { model: choice.model, detail: "только для одного сообщения из VK" } : undefined,
  });
  if (activity === "waiting")
    return keyboard.refresh([...lines, info.report(), "После ответа обнови состояние."].join("\n"), page);
  if (page === "status") return render([...lines, info.report()].join("\n"));
  if (page === "session") {
    if (info.history) lines.push("Сообщений в истории: " + info.history.count, "Модель и агент указаны по последнему запросу.",
      "Сессия: …" + info.history.shortId);
    else lines.push(info.report());
    return render(lines.join("\n"));
  }

  if (activity === "held") lines.push("", info.report());
  else lines.push(client + " подключён.", info.delivery(), "");
  if (choice === "stale") lines.push("Выбор модели устарел. Перед отправкой выбери модель заново через /model.");
  else if (activity !== "held" && input === "desktop")
    lines.push("Продолжи в " + client + ". Ввод из VK для этой сессии сейчас недоступен.");
  else if (mode === "steer") lines.push("Отправь уточнение сообщением в эту беседу.");
  else if (mode === "control") lines.push("Принимаются только контрольные сообщения.");
  else if (mode === "text") lines.push("Сообщение в беседе продолжает эту задачу.");
  if (input !== "control" && !modelsEnabled) lines.push("Смена модели из VK для этой сессии не включена.");
  else if (modelsEnabled && idle && !selectable && choice !== "stale")
    lines.push("Выбор модели сейчас недоступен. Обнови меню после проверки провайдера.");
  return render(lines.join("\n").trimEnd());
}
