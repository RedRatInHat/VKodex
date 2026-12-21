import { isDeepStrictEqual } from "node:util";
import type { BridgeInput, View } from "./contracts.js";
import { buttonCommands, noButtons, replyForButtons } from "./interactive-view.js";
import { sessionVerb } from "./session-controls.js";
import { messagePosition, type InputReceipt } from "./input-route.js";
import type { SessionFileLimits, sessionFileReader } from "./session-files.js";
import { inputKeyboard, type Availability, type SessionMenu, type SessionPage, type SessionRequest } from "./session-keyboard.js";
import { sessionInputMode, sessionPanel, type SessionInputFacts, type SessionPanel } from "./session-panel.js";

type FileCheck = Pick<SessionFileLimits, "deadline" | "check">;
type FileReader = ReturnType<typeof sessionFileReader>;
export type SessionReceipt = Readonly<Omit<InputReceipt, "senderId">>;

export interface SessionContext {
  readonly key: string;
  readonly receipt: SessionReceipt;
  readonly origin: "button" | "message" | "edit";
  readonly callback?: { readonly cmid: number; readonly action: string };
  /** Supplied by the shared directory. Standalone clients may only have immutable replies. */
  presentPanel?(view: View, floor?: number): string;
  permitsButton?(token: string): boolean;
  panelButtons?(cmid: number): View["buttons"];
  readonly position: number;
  readonly sentAt: number | undefined;
  current(): boolean;
}

export type SessionOperationRequest =
  | Extract<SessionRequest, { kind: "model" | "compact" }>
  | { kind: "prompt"; text: string; files?: (limits: FileCheck) => ReturnType<FileReader> };

type Prompt = Extract<SessionOperationRequest, { kind: "prompt" }>;
export type PromptInspection = { refusal: string } | {
  info: SessionInputFacts;
  controlApproved?: boolean;
  submit(request: Prompt): Promise<void>;
};

export interface SessionTask {
  readonly menu: SessionMenu;
  readonly floor: number;
  readonly client: string;
  readonly files?: { maxFiles: number; maxBytes: number; hint: string } | undefined;
  connection?(): { epoch: string; connectedAt?: number } | undefined;
  pending?(): string | undefined;
  create?(): string | undefined;
  panel(page: SessionPage): Promise<{ info: SessionPanel; live: Availability }>;
  reply(view: View): void;
  // Retain the native snapshot for this single write if required. Otherwise
  // the directory checks the same panel facts as /menu before execute().
  inspectPrompt?(text: string): Promise<PromptInspection>;
  execute(request: SessionOperationRequest): Promise<void>;
}

async function inspect(task: SessionTask, text: string): Promise<PromptInspection> {
  if (task.inspectPrompt) return task.inspectPrompt(text);
  const { info } = await task.panel("home");
  return { info, submit: request => task.execute(request) };
}

export function sessionContext(input: BridgeInput, key: string, receipt: InputReceipt,
  current: () => boolean): SessionContext {
  const { senderId: _senderId, ...scope } = receipt;
  return {
    key, receipt: scope, current, sentAt: input.vkSentAtMs,
    ...(input.action && input.callbackMessageId && { callback: { cmid: input.callbackMessageId, action: input.action } }),
    origin: input.action !== undefined ? "button" : input.editOfMessageId !== undefined ? "edit" : "message",
    position: messagePosition(input.eventId),
  };
}

// The input receipt survives restarts. Reconnecting must never upgrade
// an offline input or a request held for reconciliation into a new write.
function restriction(context: SessionContext, task: SessionTask) {
  const { receipt, sentAt } = context;
  if (task.connection || receipt.connection !== undefined) {
    const current = task.connection?.();
    if (!current || !current.epoch || current.epoch !== receipt.connection ||
        (sentAt !== undefined && (!Number.isSafeInteger(sentAt) || sentAt <= 0 ||
          current.connectedAt === undefined || !Number.isSafeInteger(current.connectedAt) || sentAt < current.connectedAt)))
      return "При получении сообщения связь с " + task.menu.application + " отсутствовала или сменилась. Запрос не отправлен.";
  }
  return task.pending?.() ?? (receipt.blocked ? "Прежний запрос требует сверки. Новый запрос не отправлен." : undefined);
}

/** Render existing tokens only. Never mint a selection or a compact permit
 * during inspection. Re-read the receipt after any live availability check. */
async function describePanel(cmid: number | undefined, context: SessionContext, task: SessionTask) {
  if (!cmid) return task.reply({ text: replyForButtons });
  const keyboard = inputKeyboard(task.menu, context.receipt);
  const read = () => cmid > task.floor && cmid < context.position ? context.panelButtons?.(cmid) : undefined;
  const rows = read();
  if (!keyboard || !rows?.length) return task.reply({ text: noButtons });
  const decode = (action: string) => keyboard.request({ text: "/button " + action });
  const needsLive = rows.some(({ action }) => {
    const request = decode(action);
    return request.kind === "compact" || request.kind === "model";
  });
  const panel = needsLive && !restriction(context, task) ? await task.panel("home") : undefined;
  if (!context.current()) return;
  const live = panel?.info.activity === "idle" && !restriction(context, task) ? panel.live : undefined;
  if (!isDeepStrictEqual(read(), rows)) return task.reply({ text: noButtons });
  const guide = buttonCommands(cmid, rows, ({ action }) => {
    const request = decode(action);
    if (request.kind === "page") return sessionVerb(request.page);
    if (request.kind === "model" && live?.selectable) {
      if (!request.button) return "/model";
      if (live.permitsModel?.(action)) return null;
    }
    if (request.kind === "compact" && live?.compact && live.permitsCompact?.(action)) return null;
    return undefined;
  });
  task.reply(guide ?? { text: noButtons });
}

/** Interpret only the original admitted VK envelope. Native code receives
 * accepted operations, never title changes, rejected commands or file URLs. */
export async function dispatchSessionInput(input: BridgeInput, context: SessionContext, task: SessionTask, files?: FileReader) {
  if (input.conversationTitle !== undefined || !context.current()) return;
  if (context.origin === "message" && (!Number.isSafeInteger(context.position) ||
      !Number.isSafeInteger(task.floor) || task.floor < 0 || context.position <= task.floor)) return;

  const reject = (text: string) => task.reply({ text });
  if (context.origin === "message" && input.text.trim() === "/buttons" && input.vkEditedAt === undefined &&
      !input.mergedEventIds && !input.hasAttachments && !input.pilotFileBatch && !input.attachments?.length && !input.attachmentError)
    return describePanel(input.replyToMessageId, context, task);
  if (input.replyToMessageId !== undefined ||
      (context.origin !== "button" && /^\/(?:answer|approve|reject)(?:\s|$)/iu.test(input.text.trim())))
    return reject("На вопросы и запросы разрешений отвечай в " + task.client + ". Сообщение не отправлено.");

  const hasFiles = !!(input.hasAttachments || input.pilotFileBatch);
  const grant = task.files;
  const canRead = hasFiles && input.hasAttachments && input.pilotFileBatch && grant && files &&
    input.vkSentAtMs && context.origin === "message" && input.text.trim() && !input.text.trimStart().startsWith("/");
  if ((hasFiles && !canRead) || input.attachments?.length || input.attachmentError || context.origin === "edit" || input.mergedEventIds)
    return reject(grant
      ? "Запрос не отправлен. Пришли текст с прямыми вложениями без команды, ответа или пересылки. " + grant.hint
      : task.menu.application + " в этой беседе принимает только текст. Запрос не отправлен.");

  const keyboard = inputKeyboard(task.menu, context.receipt);
  if (!keyboard) return;
  const request = keyboard.request(input, () => task.create?.());
  if (hasFiles && request.kind !== "prompt") return reject("Пришли файл с текстом запроса без команды.");
  if (request.kind === "decline") return reject(request.text);
  if (request.kind === "page") {
    const { info, live } = await task.panel(request.page);
    if (!context.current()) return;
    const reason = restriction(context, task);
    const panel: SessionPanel = reason && info.activity !== "waiting"
      ? { ...info, activity: "held", choice: undefined, report: () => info.report() + "\n" + reason }
      : info;
    const view = sessionPanel(keyboard, request.page, panel, live, !!context.panelButtons);
    if (context.presentPanel) context.presentPanel(view, task.floor);
    else task.reply(view);
    return;
  }
  const reason = restriction(context, task);
  if (reason) return reject(reason);
  if (request.kind !== "prompt") {
    if (request.button && context.permitsButton && !context.permitsButton(request.button))
      return reject("Кнопка устарела. Открой /menu в этой беседе.");
    return task.execute(request);
  }
  if (!input.text.trim()) return reject("Пришли текст отдельным сообщением.");
  const check = await inspect(task, input.text);
  if (!context.current()) return;
  const blocked = restriction(context, task);
  if (blocked) return reject(blocked);
  if ("refusal" in check) return reject(check.refusal);
  const mode = sessionInputMode(check.info);
  if (mode === "blocked")
    return reject("Ввод из VK сейчас недоступен. Запрос не отправлен. Проверь /status для сверки результата.");
  if (mode === "control" && (!check.controlApproved || hasFiles))
    return reject("В этой беседе принимаются только контрольные сообщения. Запрос не отправлен.");
  return check.submit({
    kind: "prompt", text: input.text,
    ...(canRead && files && grant && { files: ({ deadline, check }: FileCheck) => files(input, {
      maxFiles: grant.maxFiles, maxBytes: grant.maxBytes, deadline,
      check() {
        if (!context.current() || restriction(context, task)) throw Error("Stale attachment request");
        check();
      },
    }) }),
  });
}
