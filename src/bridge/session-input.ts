import type { BridgeInput, View } from "./contracts.js";
import type { InputReceipt } from "./input-route.js";
import type { SessionFileLimits, sessionFileReader } from "./session-files.js";
import type { Availability, SessionPage, SessionRequest, sessionKeyboard } from "./session-keyboard.js";
import { sessionPanel, type SessionPanel } from "./session-panel.js";

type FileReader = ReturnType<typeof sessionFileReader>;
export type SessionReceipt = Readonly<Omit<InputReceipt, "senderId">>;

export interface SessionContext {
  readonly key: string;
  readonly receipt: SessionReceipt;
  readonly origin: "button" | "message" | "edit";
  readonly position: number;
  readonly sentAt: number | undefined;
  current(): boolean;
}

export type SessionOperationRequest =
  | Extract<SessionRequest, { kind: "model" | "compact" }>
  | { kind: "prompt"; text: string; files?: (limits: SessionFileLimits) => ReturnType<FileReader> };

export interface SessionTask {
  readonly keyboard: ReturnType<typeof sessionKeyboard>;
  readonly floor: number;
  readonly client: string;
  readonly fileHint?: string | undefined;
  create?(): string | undefined;
  panel(page: SessionPage): Promise<{ info: SessionPanel; live: Availability }>;
  reply(view: View): void;
  execute(request: SessionOperationRequest): Promise<void>;
}

export function sessionContext(input: BridgeInput, key: string, receipt: InputReceipt,
  current: () => boolean): SessionContext {
  const { senderId: _senderId, ...scope } = receipt;
  return {
    key, receipt: scope, current, sentAt: input.vkSentAtMs,
    origin: input.action !== undefined ? "button" : input.editOfMessageId !== undefined ? "edit" : "message",
    position: Number(/^message:(\d+)$/u.exec(input.eventId)?.[1]),
  };
}

/** Interpret only the original admitted VK envelope. Native code receives
 * accepted operations, never title changes, rejected commands or file URLs. */
export async function dispatchSessionInput(input: BridgeInput, context: SessionContext, task: SessionTask, files?: FileReader) {
  if (input.conversationTitle !== undefined) return;
  if (context.origin === "message" && (!Number.isSafeInteger(context.position) ||
      !Number.isSafeInteger(task.floor) || task.floor < 0 || context.position <= task.floor)) return;

  const reject = (text: string) => task.reply({ text });
  if (input.replyToMessageId !== undefined ||
      (context.origin !== "button" && /^\/(?:answer|approve|reject)(?:\s|$)/iu.test(input.text.trim())))
    return reject("На вопросы и запросы разрешений отвечай в " + task.client + ". Сообщение не отправлено.");

  const hasFiles = !!(input.hasAttachments || input.pilotFileBatch);
  const canRead = hasFiles && input.hasAttachments && input.pilotFileBatch && task.fileHint && files &&
    input.vkSentAtMs && context.origin === "message" && input.text.trim() && !input.text.trimStart().startsWith("/");
  if ((hasFiles && !canRead) || input.attachments?.length || input.attachmentError || context.origin === "edit" || input.mergedEventIds)
    return reject(task.fileHint
      ? "Запрос не отправлен. Пришли текст с прямыми вложениями без команды, ответа или пересылки. " + task.fileHint
      : "Пилот " + task.keyboard.application + " принимает отдельные текстовые сообщения. Запрос не отправлен.");

  const request = task.keyboard.request(input, () => task.create?.());
  if (hasFiles && request.kind !== "prompt") return reject("Пришли файл с текстом запроса без команды.");
  if (request.kind === "decline") return reject(request.text);
  if (request.kind === "page") {
    const { info, live } = await task.panel(request.page);
    if (context.current()) task.reply(sessionPanel(task.keyboard, request.page, info, live));
    return;
  }
  if (request.kind !== "prompt") return task.execute(request);
  if (!input.text.trim()) return reject("Пришли текст отдельным сообщением.");
  return task.execute({
    kind: "prompt", text: input.text,
    ...(canRead && files && { files: (limits: SessionFileLimits) => files(input, limits) }),
  });
}
