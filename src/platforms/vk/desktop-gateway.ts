import { APIError, VK, MessageContext, UpdateSource, DocumentAttachment, type MessageEventContext, type Objects } from "vk-io";
import { BridgeStore } from "../../bridge/store.js";
import { diagnosticError, diagnosticEvent } from "../../bridge/diagnostics.js";
import { boundedInteractiveView } from "../../bridge/interactive-view.js";
import { diagnosticOutput } from "../../lib/console-output.js";
import type { Logger } from "pino";
import type { BridgeChat, BridgeInput, HealthCheckResult, HistoryAccess, MessageHandle, ReceiptSearch, View } from "../../bridge/contracts.js";
import { acceptsSender, ChatHistoryDeniedError, ChatRateLimitError, FileUploadPreSaveError, FileUploadRejectedError, FileUploadStorageFullError, VK_MAX_INLINE_BUTTONS, isSharedTaskCallback, suggestionCallback, type VkDocumentRecord } from "../../bridge/contracts.js";
import type { DesktopBridgeConfig } from "../../bridge/config.js";
import { ActionRejectedError, UncertainActionError } from "../../core/codex-tasks.js";
import { isObject } from "../../desktop/ipc-client.js";
import type { RemoteAttachment } from "../../domain/models.js";
import { safeFileName } from "../../lib/files.js";
import { checkVkReadiness } from "./readiness.js";
import { createHash, randomUUID } from "node:crypto";
import type { IngressReceipt } from "../../bridge/input-route.js";
import { readProtectedVkToken } from "./document-token.js";

export function vkKeyboard(view: View): string {
  const buttons = (view.buttons ?? []).map(button => ({
    action: { type: "callback", label: button.label, payload: JSON.stringify({ action: button.action }) }, color: "secondary",
  }));
  if (buttons.length > VK_MAX_INLINE_BUTTONS) throw new Error("Inline keyboard exceeds ten buttons");
  const rows = [];
  for (let i = 0; i < buttons.length; i += 2) rows.push(buttons.slice(i, i + 2));
  return JSON.stringify({ inline: true, buttons: rows });
}

export function vkSendParams(peerId: number, view: View, randomId: number) {
  // Persisted panels from older versions can exceed the ceiling too.
  view = boundedInteractiveView(view);
  return {
    peer_ids: [peerId], random_id: randomId, message: view.text,
    ...(view.buttons ? { keyboard: vkKeyboard(view) } : {}),
    ...(view.silent ? { silent: 1 } : {}),
    ...(view.attachments?.length ? { attachment: view.attachments.join(",") } : {}),
    dont_parse_links: 1 as const, disable_mentions: 1 as const,
  };
}

// A caption alone cannot confirm a file batch. Match the ordered VK object
// identities without copying an access key from the outbound attachment.
function sameAttachments(expected: View["attachments"], actual: unknown): boolean {
  if (actual === undefined) return !expected?.length;
  if (!Array.isArray(actual) || actual.length !== (expected?.length ?? 0)) return false;
  return actual.every((item: unknown, index) => {
    if (!isObject(item) || (item.type !== "doc" && item.type !== "photo")) return false;
    const data = item[item.type];
    if (!isObject(data) || !Number.isSafeInteger(data.owner_id) || !data.owner_id ||
        !Number.isSafeInteger(data.id) || (data.id as number) < 1) return false;
    const id = item.type + String(data.owner_id) + "_" + String(data.id);
    const ref = expected?.[index];
    return ref === id || !!ref?.startsWith(id + "_");
  });
}

function editEventId(id: number, updated: number, text: string): string {
  const digest = createHash("sha256").update(JSON.stringify([id, updated, text])).digest("hex").slice(0, 16);
  return `message-edit:${id}:${digest}`;
}

// Use the same bounded traversal for the original SDK counts, previews and files.
function vkMessages(message: unknown) {
  const pending: unknown[] = [message];
  const visited = new Set<Record<string, unknown>>();
  while (pending.length) {
    const node = pending.pop();
    if (!isObject(node) || visited.has(node)) continue;
    visited.add(node);
    if (visited.size > 100) return;
    if (Array.isArray(node.forwards)) pending.push(...node.forwards);
    if (node.replyMessage) pending.push(node.replyMessage);
  }
  return visited;
}

export function hasVkAttachments(message: unknown): boolean {
  const messages = vkMessages(message);
  if (!messages) return true;
  for (const node of messages) {
    if (Array.isArray(node.attachments) && node.attachments.some(attachment => {
      if (!isObject(attachment) || attachment.type !== "link") return true;
      const url = typeof attachment.url === "string" ? attachment.url : isObject(attachment.link) ? attachment.link.url : undefined;
      // VK adds previews to plain URLs. The URL itself already reaches Codex
      // in the text; standalone cards and actual files need separate handling.
      return typeof url !== "string" || !url || typeof node.text !== "string" || !node.text.includes(url);
    })) return true;
  }
  return false;
}

// vk-io silently omits attachment types it does not recognize. Check the
// original count before allowing either a text prompt or an inline batch.
function completeVkParts(context: MessageContext) {
  const messages = vkMessages(context);
  if (!messages?.size) return false;
  for (const node of messages) {
    if (!isObject(node.payload) || !isObject(node.payload.message) || !Array.isArray(node.attachments)) return false;
    const raw = node.payload.message.attachments;
    if (raw === undefined ? node.attachments.length !== 0 : !Array.isArray(raw) || node.attachments.length !== raw.length) return false;
  }
  return true;
}

export async function collectVkFiles(message: unknown): Promise<RemoteAttachment[]> {
  const messages = vkMessages(message);
  if (!messages) throw new ActionRejectedError("Слишком много пересланных сообщений.");
  const seen = new Set<string>(); const result: RemoteAttachment[] = [];
  for (const node of messages) {
    for (const value of Array.isArray(node.attachments) ? node.attachments : []) {
      if (!isObject(value)) throw new ActionRejectedError("Не удалось прочитать вложение VK.");
      if (value.type === "link" && !hasVkAttachments({ text: node.text, attachments: [value] })) continue;
      if (!["photo", "doc", "document"].includes(String(value.type))) throw new ActionRejectedError("Поддерживаются фотографии и документы. Другие вложения пришли как файл.");
      if (typeof value.loadAttachmentPayload === "function") await value.loadAttachmentPayload();
      const payload = isObject(value.photo) ? value.photo : isObject(value.doc) ? value.doc : value;
      const sizes = (Array.isArray(payload.sizes) ? payload.sizes : []).filter(isObject).sort((a, b) => Number(b.width) * Number(b.height) - Number(a.width) * Number(a.height));
      // vk-io's largeSizeUrl getter throws when a small photo has no y/z/w size.
      const url = value.type === "photo" ? sizes[0]?.url ?? payload.largeSizeUrl : payload.url;
      if (typeof url !== "string" || !url) throw new ActionRejectedError("VK не предоставил ссылку для загрузки вложения.");
      if (seen.has(url)) continue; seen.add(url);
      const fileName = value.type === "photo" ? `photo-${result.length + 1}.jpg` : safeFileName(String(payload.title ?? "document"), "document");
      result.push({ key: String(result.length), url, fileName,
        kind: value.type === "photo" || /\.(?:png|jpe?g|webp|gif)$/iu.test(fileName) ? "image" : "file",
        ...(typeof payload.size === "number" ? { sizeBytes: payload.size } : {}) });
      if (result.length > 10) throw new ActionRejectedError("За одно сообщение можно передать до 10 файлов.");
    }
  }
  return result;
}

type HistoryPeer = ReturnType<BridgeStore["gatewayPeers"]>[number];
const LONG_POLL_GRACE_MS = 5_000;
const RECENT_PROMPT_MS = 180_000;

function historyRevision(items: Objects.MessagesMessage[], peer: number, sender: number,
  source: { messageId: number; vkSentAtMs?: number }, after: number) {
  const matches = items.filter(m => m.conversation_message_id === source.messageId);
  const message = matches[0];
  if (!message || matches.length !== 1 || message.peer_id !== peer || message.from_id !== sender
    || message.date * 1_000 !== source.vkSentAtMs || message.out || message.deleted || message.action
    || typeof message.text !== "string" || !message.text.trim() || message.payload || message.fwd_messages?.length
    || message.reply_message) return;
  const updated = message.update_time;
  if (!updated || !Number.isSafeInteger(updated) || updated <= Math.max(message.date, after)
    || updated * 1_000 > Date.now() - LONG_POLL_GRACE_MS) return;
  return { message, updated };
}

// A user edit may be visible only in history. Prefer the least recently read
// fresh prompt, including ones accepted while a long sweep was in flight.
// This is only a scheduling hint. The read still needs the real cursor and all
// the usual binding, author, version and operation checks.
function recentPrompt(store: BridgeStore, peers: readonly HistoryPeer[], lastRead: ReadonlyMap<string, number>, now: number) {
  let oldest = now - LONG_POLL_GRACE_MS;
  let next: HistoryPeer | undefined;
  for (const peer of peers) {
    const last = lastRead.get(peer.id) ?? 0;
    if (last > oldest) continue;
    try {
      const request = store.historyEditCandidate(peer.id);
      if (!request?.vkSentAtMs) continue;
      const age = now - Math.max(request.vkSentAtMs, (request.vkEditedAt ?? 0) * 1_000);
      if (age >= LONG_POLL_GRACE_MS && age <= RECENT_PROMPT_MS) {
        next = peer;
        oldest = last;
        if (!last) break;
      }
    } catch { /* The normal pass diagnoses malformed records per binding. */ }
  }
  return next;
}

export class DesktopVkGateway implements BridgeChat {
  private userVkPromise: Promise<VK> | undefined;
  private receiveMessage?: (context: MessageContext, current?: () => boolean, noticeOnly?: boolean) => Promise<void>;
  private reconcileTimer: ReturnType<typeof setInterval> | undefined;
  private reconcileBusy = false;
  private reconcileCheckedAt = 0;
  private reconcileError = false;
  private recoveredAt = 0;

  private historyContext(message: Objects.MessagesMessage, updateType: "message_new" | "message_edit"): MessageContext {
    const payload = { client_info: {}, message: { ...message, out: 0, important: Boolean(message.important) } } as unknown as ConstructorParameters<typeof MessageContext>[0]["payload"];
    return new MessageContext({ api: this.vk.api, upload: this.vk.upload, source: UpdateSource.WEBHOOK,
      updateType, groupId: this.config.access.groupId, payload });
  }

  startReconciliation(store: BridgeStore, access?: HistoryAccess): void {
    if (this.reconcileTimer) return;
    const run = async () => {
      if (this.reconcileBusy || !this.receiveMessage) return;
      this.reconcileBusy = true;
      let failed = false;
      try {
        const peers = store.gatewayPeers(access);
        const lastRead = new Map<string, number>();
        let ordinaryReads = 0;
        let nextExtra = Date.now() + LONG_POLL_GRACE_MS;
        for (let index = 0; index < peers.length;) {
          if (this.reconcileTimer !== timer) return;
          // One sequential extra slot per six ordinary VK reads, at most once
          // in five seconds. A busy task cannot displace the rest of the sweep.
          const now = Date.now();
          let priority: HistoryPeer | undefined;
          if (ordinaryReads >= 6 && now >= nextExtra) {
            const candidate = recentPrompt(store, peers, lastRead, now);
            if (candidate !== peers[index]) priority = candidate;
            nextExtra = now + LONG_POLL_GRACE_MS;
            ordinaryReads = 0;
          }
          const binding = priority ?? peers[index++]!;
          // A revoked or retryable peer must not consume every extra slot.
          lastRead.set(binding.id, now);
          const current = () => this.reconcileTimer === timer && binding.current();
          if (!current()) continue;
          const peer = binding.peerId;
          const key = `vk-inbound-cursor:${peer}`;
          const baseline = store.getValue<number>(key) ?? store.latestPeerMessage(peer);
          const retryable = store.oldestRetryableMessage(peer);
          if (priority && retryable !== null) continue;
          const cursor = retryable === null ? baseline : baseline > 0 ? Math.min(baseline, retryable - 1) : retryable - 1;
          // A newly linked chat has no trusted baseline. Never import its old history.
          if (!cursor && retryable === null) continue;
          store.setValue(key, cursor);
          let stage = "prepare";
          try {
            // Share the existing VK read budget. A changed message keeps its
            // original ID, even after the cursor has moved past the bot reply.
            const target = store.reconcilableEdit(binding.id, peer, cursor);
            const prior = target?.vkSentAtMs && now - target.vkSentAtMs <= RECENT_PROMPT_MS
              ? store.precedingStart(binding.id, target) : undefined;
            const ids = target ? [target.messageId] : [];
            if (prior) ids.push(prior.messageId);
            for (let id = cursor + 1; ids.length < 50; id++) ids.push(id);
            stage = "history-read";
            if (!priority) ordinaryReads++;
            const result = await this.vk.api.messages.getByConversationMessageId({ peer_id: peer, conversation_message_ids: ids });
            if (this.reconcileTimer !== timer) return;
            stage = "dispatch";
            const accepted = (senderId: number) => acceptsSender({ peerId: peer, senderId }, this.config.access);
            for (const message of result.items.sort((a, b) => a.conversation_message_id! - b.conversation_message_id!)) {
              const id = message.conversation_message_id;
              if (!id || id <= cursor || message.peer_id !== peer) continue;
              // Allow in-flight Long Poll events to enter the same deduplication gate first.
              if (message.date * 1_000 > Date.now() - LONG_POLL_GRACE_MS) break;
              if (!current()) break;
              const inboxKey = JSON.stringify([peer, `message:${id}`]);
              const incoming = !message.action && !message.out && accepted(message.from_id);
              if (incoming && !store.hasInput(inboxKey)) {
                if (priority) break; // Leave new prompts to Long Poll and the ordinary pass.
                await this.receiveMessage(this.historyContext(message, "message_new"), current);
                if (!current() || !store.inputSettled(inboxKey)) break;
                this.recoveredAt = Date.now();
                this.logger?.warn({ peerId: peer, messageId: id }, "Recovered missing VK incoming message");
              }
              // A Long Poll handler may still be preparing an attachment or
              // waiting for Codex. Do not checkpoint past that VK message yet.
              if (incoming && !store.inputSettled(inboxKey)) break;
              store.setValue(key, id);
            }
            if (!target || !current() || result.items.some(m => m.peer_id === peer &&
              m.conversation_message_id > cursor && accepted(m.from_id) && !m.out)) continue;
            stage = "edit";
            const edit = store.reconcilableEdit(binding.id, peer, cursor);
            if (edit?.operationId !== target.operationId || edit.mode !== target.mode || edit.turnId !== target.turnId
              || edit.vkEditedAt !== target.vkEditedAt) continue;
            // A refused revision (e.g. /stop) is settled without changing
            // vkEditedAt. It must not mask a missed edit of the preceding start.
            const pending = (source: { messageId: number; vkSentAtMs?: number }, after: number) => {
              const revision = historyRevision(result.items, peer, target.senderId, source, after);
              if (!revision) return;
              const { message, updated } = revision;
              const context = this.historyContext(message, "message_edit");
              const eventId = editEventId(message.conversation_message_id, updated, context.text ?? "");
              const key = JSON.stringify([peer, eventId]);
              if (store.inputState(key) !== "done") return { message, context, eventId, key };
            };
            const latest = pending(target, target.vkEditedAt ?? 0);
            const stale = !latest && prior && target.vkSentAtMs ? pending(prior, target.vkSentAtMs / 1_000) : undefined;
            const revision = latest ?? stale;
            if (!revision || store.hasInput(revision.key)) continue;
            const { message, context, eventId } = revision;
            if (stale && (!prior || store.precedingStart(binding.id, edit) !== prior
              || createHash("sha256").update(message.text.trim()).digest("hex") === prior.digest)) continue;
            // A changed caption on a known file prompt can only produce the
            // usual edit refusal. Never adopt a new file on a text-only turn.
            if ((target.inputFiles?.length || target.mode === "steer") && message.text.trim() === target.text) continue;
            if (!target.inputFiles?.length && hasVkAttachments(message)) continue;
            // Only the input handler can attest whether the edit was actually applied.
            if (!stale) diagnosticEvent("vk.reconciliation", { stage, outcome: "start", reason: "revision-recovery",
              bindingId: binding.id, eventId, operationId: target.operationId, turnId: target.turnId! });
            await this.receiveMessage(context, current, !!stale);
          } catch (error) {
            failed = true;
            lastRead.set(binding.id, Infinity);
            if (error instanceof APIError && [6, 9, 29].includes(Number(error.code))) nextExtra = Infinity;
            diagnosticEvent("vk.reconciliation", { stage, outcome: "failure", bindingId: binding.id, ...diagnosticError(error) });
          }
        }
        this.reconcileCheckedAt = Date.now(); this.reconcileError = failed;
      } catch (error) {
        this.reconcileError = true;
        diagnosticEvent("vk.reconciliation", { stage: "prepare", outcome: "failure", ...diagnosticError(error) });
      } finally { this.reconcileBusy = false; }
    };
    const timer = setInterval(() => { void run(); }, 15_000);
    this.reconcileTimer = timer;
    timer.unref();
    void run();
  }
  private writeTail: Promise<void> = Promise.resolve();
  private nextWriteAt = 0;
  private queuedWrites = 0;
  private writeStartedAt = 0;
  private lastWriteSuccessAt = 0;
  private lastWriteFailureAt = 0;
  private lastVkApiCheck: HealthCheckResult | null = null;
  private pollingStarted = false;
  private readonly senderNames = new Map<number, string>();

  private async write<T>(operation: () => Promise<T>, authorize?: () => Promise<void>): Promise<T> {
    let release!: () => void;
    const previous = this.writeTail;
    this.writeTail = new Promise<void>(resolve => { release = resolve; });
    this.queuedWrites++;
    await previous;
    this.writeStartedAt = Date.now();
    try {
      const delay = Math.max(0, this.nextWriteAt - Date.now());
      if (delay) await new Promise(resolve => setTimeout(resolve, delay));
      // Check inside the write slot. A refusal here never attempted a VK write.
      if (authorize) await authorize();
      try {
        const result = await operation();
        this.lastWriteSuccessAt = Date.now();
        return result;
      }
      catch (error) {
        this.lastWriteFailureAt = Date.now();
        if (error instanceof APIError && [6, 9, 29].includes(Number(error.code))) throw new ChatRateLimitError(Number(error.code) === 6 ? 1_000 : 120_000);
        throw error;
      }
    } finally {
      this.nextWriteAt = Date.now() + this.writeIntervalMs;
      this.writeStartedAt = 0;
      this.queuedWrites--;
      release();
    }
  }
  constructor(private readonly config: DesktopBridgeConfig, private readonly vk = new VK({ token: config.token, pollingGroupId: config.access.groupId, apiVersion: "5.199", apiRetryLimit: 0 }), private readonly writeIntervalMs = 2_000, private readonly logger?: Logger,
    private readonly senderNameLookup?: (senderId: number) => Promise<string>) {
    // vk-io's default middleware error handler prints the full exception.
    this.vk.updates.use(async (context, next) => {
      // Record metadata before message filters; never log text, attachments or tokens.
      const event = context as unknown as { peerId?: number; conversationMessageId?: number; senderId?: number; type?: string; subTypes?: string[] };
      const receipt = { peerId: event.peerId, messageId: event.conversationMessageId, senderId: event.senderId, type: event.type, subTypes: event.subTypes };
      this.logger?.info(receipt, "VK ingress received");
      try { await next(); }
      catch {
        if (this.logger) this.logger.error(receipt, "VKodex could not handle an incoming VK event");
        else diagnosticOutput.write("VKodex could not handle an incoming VK event.\n");
      }
    });
  }

  private async senderName(senderId: number): Promise<string> {
    const cached = this.senderNames.get(senderId);
    if (cached) return cached;
    const fallback = senderId > 0 ? "Пользователь VK" : "Сообщество VK";
    let timer: NodeJS.Timeout | undefined;
    try {
      const lookup = this.senderNameLookup ? this.senderNameLookup(senderId) : this.fetchSenderName(senderId);
      const value = await Promise.race([lookup, new Promise<string>((resolve) => {
        timer = setTimeout(() => resolve(fallback), 5_000); timer.unref();
      })]);
      const safe = value.replace(/[\x00-\x1f]+/gu, " ").replace(/\s+/gu, " ").trim().slice(0, 120) || fallback;
      this.senderNames.set(senderId, safe); return safe;
    } catch {
      this.senderNames.set(senderId, fallback); return fallback;
    } finally { if (timer) clearTimeout(timer); }
  }

  private async fetchSenderName(senderId: number): Promise<string> {
    if (senderId > 0) {
      const users = await this.vk.api.users.get({ user_ids: [senderId] });
      const user = users[0];
      return user ? `${user.first_name ?? ""} ${user.last_name ?? ""}`.trim() : "";
    }
    const response = await this.vk.api.groups.getById({ group_ids: [-senderId] });
    return response.groups[0]?.name ?? "";
  }

  private readonly pilotBatches = new Map<string, { input: BridgeInput; load(): Promise<RemoteAttachment[]> }>();

  async pilotFiles(input: BridgeInput) {
    const id = input.pilotFileBatch;
    const batch = id && this.pilotBatches.get(id);
    if (!id || !batch || batch.input.peerId !== input.peerId || batch.input.senderId !== input.senderId ||
      batch.input.eventId !== input.eventId || batch.input.vkSentAtMs !== input.vkSentAtMs || batch.input.text !== input.text)
      throw Error("VK batch no longer available");
    this.pilotBatches.delete(id);
    return batch.load();
  }

  async start(onInput: (input: BridgeInput, ingress?: IngressReceipt) => Promise<void>,
    actions?: Pick<BridgeStore, "scopedAction" | "prepareIngress">): Promise<void> {
    // Membership service messages are irrelevant: a linked task chat accepts
    // prompts from every sender except the community itself.
    this.receiveMessage = async (context: MessageContext, current?: () => boolean, noticeOnly = false) => {
      // History reads may outlive the binding while VK resolves names or files.
      // The final check and entry into the durable inbox must be synchronous.
      let ingress: IngressReceipt | undefined;
      const dispatch = (input: BridgeInput) => !current || current() ? onInput(input, ingress) : Promise.resolve();
      if (context.eventType === "chat_title_update") {
        const title = context.eventText?.replace(/[\x00-\x1f]+/gu, " ").replace(/\s+/gu, " ").trim();
        if (!title) return;
        const eventId = context.conversationMessageId ?? context.id ?? 0;
        const digest = createHash("sha256").update(JSON.stringify([eventId, context.updatedAt ?? 0, title])).digest("hex").slice(0, 16);
        await dispatch({ eventId: `chat-title:${context.peerId}:${eventId}:${digest}`, peerId: context.peerId, senderId: context.senderId, text: "", conversationTitle: title });
        return;
      }
      if (context.eventType) return;
      if (!context.is(["message_new", "message_edit"]) || context.isOutbox) return;
      if ([this.config.access.groupId, -this.config.access.groupId].includes(context.senderId)) return;
      const id = context.conversationMessageId;
      if (!Number.isSafeInteger(id) || !id || id <= 0) return;
      const edited = context.is(["message_edit"]);
      // Freeze the address before awaiting VK. A timestamp used by a timed
      // admission may shorten the dispatch window, never extend it.
      const eventId = edited ? editEventId(id, context.updatedAt ?? 0, context.text ?? "") : `message:${id}`;
      const vkSentAtMs = Number.isSafeInteger(context.createdAt) ? context.createdAt * 1_000 : 0;
      ingress = actions?.prepareIngress({ eventId, peerId: context.peerId, senderId: context.senderId,
        ...(!edited ? { vkSentAtMs } : {}) });
      // Use the normal edit deduplication key, but never put superseded text
      // into the inbox, even if the binding changes while the input is queued.
      if (edited && noticeOnly) return dispatch({ eventId, peerId: context.peerId, senderId: context.senderId,
        editOfMessageId: id, text: "" });
      const limit = ingress?.deferredFileLimit;
      const timing = !edited && limit !== undefined ? { vkSentAtMs } : undefined;
      if (!completeVkParts(context)) return dispatch({ ...timing, eventId, peerId: context.peerId, senderId: context.senderId,
        ...(edited ? { editOfMessageId: id } : {}), text: "", hasAttachments: true,
        attachmentError: "Не удалось прочитать все вложения VK. Запрос не отправлен. Пришли фото или документ заново." });
      // Preserve a direct reply address for session commands. Never flatten
      // a reply, a forward or a partially decoded message into a prompt.
      const reply = context.replyMessage?.conversationMessageId;
      // A numbered action depends on an unambiguous direct reply. Older
      // edited messages and forwarded content must not acquire that authority.
      if (!timing && reply && /^\/button\s+\d+$/u.test(context.text?.trim() ?? "") &&
          (edited || context.updatedAt || context.forwards.length || context.attachments.length || reply >= id))
        return dispatch({ eventId, peerId: context.peerId, senderId: context.senderId, text: context.text ?? "",
          hasAttachments: true, attachmentError: "Отправь команду ответом на список без вложений, правок и пересылок." });
      if (timing && !context.updatedAt && reply && Number.isSafeInteger(reply) && reply > 0 && reply < id &&
          !context.forwards.length && !context.attachments.length && !hasVkAttachments(context))
        return dispatch({ ...timing, eventId, peerId: context.peerId, senderId: context.senderId,
          text: context.text ?? "", replyToMessageId: reply });
      // Only a live, direct owner event may carry a batch. Defer VK metadata
      // and downloads until the route has verified its grant and membership.
      if (timing && (context.forwards.length || context.replyMessage || hasVkAttachments(context))) {
        const input: BridgeInput = { ...timing, eventId, peerId: context.peerId, senderId: context.senderId,
          text: context.text ?? "", hasAttachments: true };
        const count = context.attachments.length;
        if (input.senderId !== this.config.access.ownerId || context.forwards.length || context.replyMessage ||
            !count || !limit || count > limit || !context.attachments.every(a => ["photo", "doc", "document"].includes(a.type)) ||
            !input.text.trim() || input.text.trimStart().startsWith("/"))
          return dispatch(input);
        const key = randomUUID();
        this.pilotBatches.set(key, { input, load: async () => {
          const files = await collectVkFiles(context);
          if (files.length !== count) throw Error("Incomplete VK batch");
          return files;
        } });
        try { await dispatch({ ...input, pilotFileBatch: key }); }
        finally { this.pilotBatches.delete(key); }
        return;
      }
      const senderName = await this.senderName(context.senderId);
      if (current && !current()) return;
      if (edited) {
        const text = context.text ?? "";
        const updated = context.updatedAt ?? 0;
        await dispatch({ eventId, peerId: context.peerId, senderId: context.senderId, senderName, text,
          ...(Number.isSafeInteger(updated) && updated > 0 ? { vkEditedAt: updated } : {}),
          ...(context.replyMessage?.conversationMessageId ? { replyToMessageId: context.replyMessage.conversationMessageId } : {}),
          editOfMessageId: id, ...(hasVkAttachments(context) ? { hasAttachments: true } : {}) });
        return;
      }
      let attachments: RemoteAttachment[] = []; let attachmentError: string | undefined;
      try { attachments = await collectVkFiles(context); }
      catch (error) { attachmentError = error instanceof ActionRejectedError ? error.message : "Не удалось получить вложения из VK. Сообщение не отправлено."; }
      const version = !timing && context.senderId > 0 && !context.replyMessage && !context.forwards.length
        && !attachmentError
        && Number.isSafeInteger(context.createdAt) && context.createdAt > 0
        ? { vkSentAtMs: context.createdAt * 1_000, ...(context.updatedAt ? { vkEditedAt: context.updatedAt } : {}) }
        : undefined;
      await dispatch({ ...timing, ...version, eventId, peerId: context.peerId, senderId: context.senderId, senderName, text: context.text ?? "", attachments,
        ...(context.replyMessage?.conversationMessageId ? { replyToMessageId: context.replyMessage.conversationMessageId } : {}),
        ...(attachmentError ? { hasAttachments: true, attachmentError } : {}) });
      this.logger?.info({ peerId: context.peerId, messageId: id }, "VK ingress handler completed");
    };
    const receive = this.receiveMessage;
    this.vk.updates.on("message", context => receive(context));
    this.vk.updates.on("message_event", async (context: MessageEventContext) => {
      const payload: unknown = context.eventPayload;
      if (!isObject(payload) || typeof payload.action !== "string" || payload.action.length > 100) return;
      const input: BridgeInput = { eventId: `callback:${context.eventId}`, peerId: context.peerId,
        senderId: context.userId, text: "", action: payload.action,
        ...(Number.isSafeInteger(context.conversationMessageId) && context.conversationMessageId > 0 &&
          { callbackMessageId: context.conversationMessageId }) };
      if (context.userId !== this.config.access.ownerId &&
        (context.peerId < 2_000_000_000 || !isSharedTaskCallback(input, actions))) return;
      const ingress = actions?.prepareIngress(input);
      // Acknowledgment closes the VK spinner; it does not claim that the action succeeded.
      await context.answer({ type: "show_snackbar", text: "Проверяю запрос…" }).catch(() => {});
      await onInput(suggestionCallback(input.action)?.kind === "send"
        ? { ...input, senderName: await this.senderName(input.senderId) } : input, ingress);
    });
    try {
      await this.vk.updates.startPolling();
      this.pollingStarted = true;
    } catch (error) {
      this.pollingStarted = false;
      throw error;
    }
  }

  async stop(): Promise<void> {
    if (this.reconcileTimer) clearInterval(this.reconcileTimer);
    this.reconcileTimer = undefined;
    this.pollingStarted = false;
    await this.vk.updates.stop();
  }

  async health(): Promise<readonly HealthCheckResult[]> {
    // Health is lower priority than user delivery. A probe queued behind a
    // slow write cannot prove VK is down, and a timed-out health check would
    // leave three more API calls in the same serialized delivery queue.
    const deferred = this.queuedWrites > 0;
    const readiness = deferred ? null : await checkVkReadiness({
      tokenPermissions: () => this.write(() => this.vk.api.groups.getTokenPermissions({})),
      longPollSettings: () => this.write(() => this.vk.api.groups.getLongPollSettings({ group_id: this.config.access.groupId })),
      longPollServer: () => this.write(() => this.vk.api.groups.getLongPollServer({ group_id: this.config.access.groupId })),
    });
    const failed = readiness?.filter(check => !check.ok) ?? [];
    if (readiness) this.lastVkApiCheck = { name: "vk_api", state: failed.length ? "failed" : "ok",
      detail: failed.length ? failed.map(check => check.detail).join(" ").slice(0, 500)
        : "Токен, сообщения, события и Long Poll server подтверждены VK." };
    const writeAge = this.writeStartedAt ? Date.now() - this.writeStartedAt : 0;
    const writesState = writeAge > 30_000 ? "failed" : this.queuedWrites > 10 || this.lastWriteFailureAt > this.lastWriteSuccessAt ? "degraded" : "ok";
    const pollingActive = this.pollingStarted && this.vk.updates.isStarted;
    const recovered = this.recoveredAt > 0 && Date.now() - this.recoveredAt < 15 * 60_000;
    const reconciled = this.reconcileCheckedAt > 0 && Date.now() - this.reconcileCheckedAt <= 120_000;
    return [
      { name: "vk_inbound_reconciliation", state: this.reconcileError || !reconciled || recovered ? "degraded" : "ok",
        detail: this.reconcileError ? "Не удалось сверить входящие сообщения с VK."
          : recovered ? "Обнаружены и восстановлены сообщения, пропущенные Long Poll."
          : "Последняя сверка входящих: " + (this.reconcileCheckedAt ? new Date(this.reconcileCheckedAt).toISOString() : "ещё не выполнена") + "." },
      { name: "vk_long_poll", state: pollingActive ? "ok" : "failed", detail: pollingActive ? "Локальный Bots Long Poll запущен." : "Внутренний polling-цикл vk-io не работает." },
      deferred ? { name: "vk_api", state: this.lastVkApiCheck?.state === "failed" ? "failed" : "degraded",
        detail: [this.lastVkApiCheck?.detail, "Новая проверка VK API отложена до освобождения очереди отправки."].filter(Boolean).join(" ") }
        : this.lastVkApiCheck!,
      { name: "vk_writes", state: writesState, detail: `Запросов на запись в очереди: ${this.queuedWrites}${writeAge ? `; текущий выполняется ${Math.round(writeAge / 1_000)} с` : ""}.` },
    ];
  }

  async createConversation(title: string): Promise<{ peerId: number; chatId: number }> {
    let response: unknown;
    try {
      response = await this.vk.api.messages.createChat({ title, user_ids: [this.config.access.ownerId], group_id: this.config.access.groupId });
    } catch (error) {
      if (error instanceof APIError && typeof error.code === "number" && [5, 7, 14, 15, 27, 28, 100].includes(error.code)) throw new ActionRejectedError("VK отклонил создание беседы. Проверь права сообщества и возможность приглашения владельца.");
      throw error;
    }
    const chatId = typeof response === "number" ? response : isObject(response) ? response.chat_id : undefined;
    if (!Number.isSafeInteger(chatId) || (chatId as number) <= 0) throw new Error("Invalid VK chat response");
    // The invite link is returned separately; VK may or may not add the owner automatically.
    return { chatId: chatId as number, peerId: 2_000_000_000 + (chatId as number) };
  }

  async matchesCreatedConversation(peerId: number, markedTitle: string, startedAt: number): Promise<boolean> {
    if (!Number.isSafeInteger(peerId) || peerId <= 2_000_000_000 || peerId > 2_100_000_000 ||
        !Number.isSafeInteger(startedAt) || startedAt <= 0 || !/ \[[a-f0-9]{24}\]$/u.test(markedTitle)) return false;
    const { groupId, ownerId } = this.config.access;
    const response = await this.vk.api.messages.getConversationsById({ peer_ids: [peerId], group_id: groupId });
    const c = response.items[0], settings = c?.chat_settings;
    if (response.items.length !== 1 || c?.peer.id !== peerId || c.peer.type !== "chat" ||
        c.can_write?.allowed !== true || settings?.state !== "in" || settings.owner_id !== -groupId ||
        settings.title !== markedTitle) return false;
    const { count, items } = await this.vk.api.messages.getConversationMembers({ peer_id: peerId, group_id: groupId });
    // VK can return just the creator until the owner follows the invite.
    const bot = items.find(m => m.member_id === -groupId);
    const joined = bot?.join_date;
    return count === items.length && count === settings.members_count && (count === 1 || count === 2) &&
      new Set(items.map(m => m.member_id)).size === count &&
      items.every(m => m.member_id === -groupId || m.member_id === ownerId) &&
      bot?.is_owner === true && typeof joined === "number" && Number.isSafeInteger(joined) &&
      joined >= Math.floor(startedAt / 1000) - 2 && joined <= Math.floor(startedAt / 1000) + 60;
  }

  async inviteLink(peerId: number): Promise<string> {
    const response = await this.vk.api.messages.getInviteLink({ peer_id: peerId, group_id: this.config.access.groupId, reset: 0 });
    const url = new URL(response.link);
    if (url.protocol !== "https:" || !["vk.com", "vk.ru", "vk.me"].includes(url.hostname)) throw new Error("Unexpected VK invitation URL");
    return url.href;
  }

  async renameConversation(peerId: number, title: string, beforeWrite: () => Promise<void>): Promise<void> {
    const chatId = peerId - 2_000_000_000;
    if (!Number.isSafeInteger(chatId) || chatId <= 0 || chatId > 100_000_000 || !title.trim() || title.length > 200 || /[\r\n\x00-\x1f]/u.test(title)) {
      throw new ActionRejectedError("Недопустимая беседа или название VK.");
    }
    const readTitle = async (): Promise<string> => {
      const response = await this.vk.api.messages.getConversationsById({ peer_ids: [peerId], group_id: this.config.access.groupId });
      const conversation = response.items.find(item => item.peer.id === peerId && item.peer.type === "chat");
      if (typeof conversation?.chat_settings?.title !== "string") throw new UncertainActionError();
      return conversation.chat_settings.title;
    };
    try {
      // An explicit retry after a lost response must not rename an already updated chat again.
      if (await readTitle() === title) return;
      await beforeWrite();
      const result = await this.vk.api.messages.editChat({ chat_id: chatId, title });
      if (result !== 1 || await readTitle() !== title) throw new UncertainActionError();
    } catch {
      // VK errors may include request parameters. Never expose them to the chat or logs.
      throw new UncertainActionError();
    }
  }

  async pilotMembers(peer: number): Promise<number[]> {
    const result = await this.vk.api.messages.getConversationMembers({ peer_id: peer, group_id: this.config.access.groupId });
    if (result.count !== 2 || result.items.length !== result.count) return [];
    return result.items.map(member => member.member_id);
  }

  async pilotFloor(peer: number): Promise<number | "hidden"> {
    // Pairing needs only the conversation-local cursor. Reading the body
    // of the previous message requires unrelated history permissions.
    const result = await this.vk.api.messages.getConversationsById({ peer_ids: [peer], group_id: this.config.access.groupId });
    const chat = result.items[0];
    if (result.count !== 1 || result.items.length !== 1 || !chat || chat.peer.id !== peer || chat.peer.type !== "chat" ||
        chat.chat_settings?.state !== "in" || !Number.isSafeInteger(chat.last_conversation_message_id)) throw Error("Missing VK baseline");
    // A community can see two zeros even in a nonempty chat. This is not a
    // cursor. Only an explicit bind may establish one using a new receipt.
    if (chat.last_conversation_message_id === 0 && chat.last_message_id === 0 && chat.can_write?.allowed === true) return "hidden";
    if (chat.last_conversation_message_id < 1) throw Error("Missing VK baseline");
    return chat.last_conversation_message_id;
  }

  async verifyPilotMarker(handle: MessageHandle, text: string, randomId: number): Promise<boolean> {
    const { peerId, conversationMessageId } = handle;
    if (!Number.isSafeInteger(conversationMessageId) || conversationMessageId < 1) return false;
    const group = this.config.access.groupId;
    const result = await this.vk.api.messages.getByConversationMessageId({ peer_id: peerId, group_id: group,
      conversation_message_ids: [conversationMessageId] });
    const m = result.items[0];
    return result.count === 1 && result.items.length === 1 && !!m && !m.deleted &&
      m.peer_id === peerId && m.from_id === -group && m.conversation_message_id === conversationMessageId &&
      m.random_id === randomId && m.text === text;
  }

  async findSent(peer: number, view: View, randomId: number, search?: ReceiptSearch): Promise<MessageHandle | null> {
    const group = this.config.access.groupId;
    // A conflicting candidate must stop the search. Never look past it for
    // another message which would be more convenient to acknowledge.
    const match = (messages: readonly Objects.MessagesMessage[]) => {
      const hits = messages.filter(m => m.peer_id === peer && m.from_id === -group && m.random_id === randomId);
      if (!hits.length) return undefined;
      const m = hits[0];
      if (hits.length !== 1 || !m) { search?.conflict("duplicate"); return null; }
      if (m.deleted) { search?.conflict("deleted"); return null; }
      if (!Number.isSafeInteger(m.conversation_message_id) || m.conversation_message_id < 1) {
        search?.conflict("invalid-id"); return null;
      }
      if (m.text !== boundedInteractiveView(view).text || !sameAttachments(view.attachments, m.attachments)) {
        search?.conflict("content"); return null;
      }
      return { peerId: peer, conversationMessageId: m.conversation_message_id };
    };
    try {
      // Always check recent messages. A previously missing acknowledgment
      // may become visible while the worker is still scanning older IDs.
      const { items } = await this.vk.api.messages.getHistory({ peer_id: peer, count: 100, group_id: group });
      const recent = match(items);
      if (recent !== undefined || (items.length < 100 && search?.before == null)) return recent ?? null;
      if (items.some(m => m.peer_id !== peer || !Number.isSafeInteger(m.conversation_message_id))) return null;
      // Conversation-local IDs do not shift under concurrent traffic.
      // Limit each retry to one older window, even for a very busy lane.
      const oldest = Math.min(...items.map(m => m.conversation_message_id));
      const upper = Math.min(search?.before ?? oldest, oldest);
      if (!Number.isSafeInteger(upper) || upper <= 1) return null;
      const ids = Array.from({ length: Math.min(50, upper - 1) }, (_, i) => upper - 1 - i);
      await search?.authorize();
      const page = await this.vk.api.messages.getByConversationMessageId({ peer_id: peer, group_id: group,
        conversation_message_ids: ids });
      if (page.count !== page.items.length || page.items.some(m => m.peer_id !== peer || !ids.includes(m.conversation_message_id)))
        return null;
      const found = match(page.items);
      if (found !== undefined) return found;
      search?.advance(upper - ids.length > 1 ? upper - ids.length : null);
      return null;
    } catch (error) {
      if (error instanceof APIError && error.code === 15) throw new ChatHistoryDeniedError();
      throw error;
    }
  }

  async send(peerId: number, view: View, randomId: number): Promise<MessageHandle> {
    return this.sendChecked(peerId, view, randomId);
  }

  async sendChecked(peerId: number, view: View, randomId: number, authorize?: () => Promise<void>): Promise<MessageHandle> {
    const response: unknown = await this.write(() => this.vk.api.messages.send(vkSendParams(peerId, view, randomId)), authorize);
    const item: unknown = Array.isArray(response) ? response[0] : undefined;
    if (!isObject(item) || item.peer_id !== peerId || !Number.isSafeInteger(item.conversation_message_id) || (item.conversation_message_id as number) <= 0) throw new Error("Invalid VK message response");
    return { peerId, conversationMessageId: item.conversation_message_id as number };
  }

  async edit(handle: MessageHandle, view: View, authorize?: () => Promise<void>): Promise<void> {
    view = boundedInteractiveView(view);
    await this.write(() => this.vk.api.messages.edit({ peer_id: handle.peerId, cmid: handle.conversationMessageId, message: view.text, ...(view.buttons ? { keyboard: vkKeyboard(view) } : {}), ...(view.attachments?.length ? { attachment: view.attachments.join(",") } : {}), dont_parse_links: 1, disable_mentions: 1 }), authorize);
  }

  async delete(handle: MessageHandle, authorize?: () => Promise<void>): Promise<void> {
    await this.write(() => this.vk.api.messages.delete({ peer_id: handle.peerId, cmids: handle.conversationMessageId, delete_for_all: 1, group_id: this.config.access.groupId }), authorize);
  }

  async uploadDocument(peerId: number, name: string, contents: string): Promise<string> {
    return this.uploadFile(peerId, name, Buffer.from(contents, "utf8"), "file");
  }

  async resolveDocumentAttachment(attachment: string): Promise<{ url: string; sizeBytes: number }> {
    const match = /^doc(-?[1-9]\d*)_([1-9]\d*)(?:_([a-zA-Z0-9_-]+))?$/u.exec(attachment);
    if (!match || !Number.isSafeInteger(Number(match[1])) || !Number.isSafeInteger(Number(match[2])) ||
        Number(match[1]) !== -this.config.access.groupId)
      throw new ActionRejectedError("Неверный идентификатор документа VK.");
    try {
      const documents = await this.vk.api.docs.getById({ docs: [attachment.slice(3)] });
      const doc = documents[0];
      if (documents.length !== 1 || !doc || doc.owner_id !== Number(match[1]) ||
          doc.id !== Number(match[2]) || !Number.isSafeInteger(doc.size) || doc.size < 0 ||
          typeof doc.url !== "string" || !doc.url)
        throw new ActionRejectedError("VK не подтвердил указанный документ.");
      return { url: doc.url, sizeBytes: doc.size };
    } catch {
      throw new ActionRejectedError("VK не подтвердил указанный документ. Неизвестная загрузка остаётся заблокированной.");
    }
  }

  async uploadFile(peerId: number, name: string, contents: Buffer, kind: "image" | "file", traceId?: string): Promise<string> {
    // An opaque digest of the durable file key links VK diagnostics to one
    // file version across retries without logging paths, names or tokens.
    const audit = traceId && /^[a-f0-9]{64}$/u.test(traceId) ? { traceId } : {};
    const source = { values: [{ value: contents, filename: name, contentLength: contents.length,
      ...(/\.mp4$/iu.test(name) ? { contentType: "video/mp4" } : {}) }], timeout: 600_000 };
    let attachment: string | undefined;
    // GIF/WebP take the document route directly. A failed photo call can mean
    // that VK accepted the bytes but its receipt was lost; falling back to a
    // document in that case would upload the same version twice.
    if (kind === "image" && /\.(?:png|jpe?g)$/iu.test(name)) {
      try { attachment = (await this.vk.upload.messagePhoto({ peer_id: peerId, source })).toString(); }
      catch (error) {
        this.logger?.warn({ peerId, bytes: contents.length, reason: "photo_upload_result_unknown", ...audit }, "VK photo upload result unknown");
        throw error;
      }
    }
    if (!attachment) {
      // vk-io forwards upload-server errors to docs.save as if they were a
      // successful upload. Preserve the actual failure before it is masked by
      // API error 100 ("file is undefined"). Never log upload tokens or URLs.
      let saveInvoked = false;
      let saved: unknown;
      try {
        saved = await this.vk.upload.conduct({
          field: "file", params: { peer_id: peerId, title: name, type: "doc", source },
          getServer: this.vk.api.docs.getMessagesUploadServer, serverParams: ["type", "peer_id"],
          saveParams: ["title", "tags"], maxFiles: 1, attachmentType: "doc",
          saveFiles: async uploaded => {
            const storageFull = isObject(uploaded) && typeof uploaded.error === "string" && /^no_free_space(?:\/|$)/u.test(uploaded.error);
            if (isObject(uploaded) && uploaded.error === "wrong_file") {
              this.logger?.warn({ peerId, bytes: contents.length, reason: "wrong_file", ...audit }, "VK document upload rejected");
              throw new FileUploadRejectedError("VK отклонил файл: wrong_file. Это отказ принять формат или содержимое, а не лимит размера VKodex. Автоматические повторы этого файла остановлены.");
            }
            if (!isObject(uploaded) || uploaded.error !== undefined || typeof uploaded.file !== "string" || !uploaded.file.trim()) {
              this.logger?.warn({ peerId, bytes: contents.length, reason: storageFull ? "upload_storage_full" : "invalid_upload_response", ...audit }, "VK document upload rejected");
              throw (storageFull ? new FileUploadStorageFullError("На сервере загрузки VK закончилось свободное место.") : new FileUploadPreSaveError(
                "Сервер загрузки VK не подтвердил приём файла до сохранения документа."));
            }
            saveInvoked = true;
            return this.vk.api.docs.save({ file: uploaded.file, title: name });
          },
        });
      } catch (error) {
        if (saveInvoked) this.logger?.warn({ peerId, bytes: contents.length, reason: "document_save_result_unknown", ...audit }, "VK document save result unknown");
        if (!saveInvoked && !(error instanceof FileUploadRejectedError) && !(error instanceof FileUploadStorageFullError) && !(error instanceof FileUploadPreSaveError)) {
          this.logger?.warn({ peerId, bytes: contents.length, reason: "document_upload_pre_save_error", ...audit }, "VK document upload failed before save");
          throw new FileUploadPreSaveError("Сервер загрузки VK не подтвердил приём файла до сохранения документа.");
        }
        throw error;
      }
      if (!isObject(saved) || saved.type !== "doc" || !isObject(saved.doc) || typeof saved.doc.id !== "number" || typeof saved.doc.owner_id !== "number") {
        this.logger?.warn({ peerId, bytes: contents.length, reason: "document_save_invalid_response", ...audit }, "VK document save response invalid");
        throw new ActionRejectedError("VK не подтвердил сохранение документа. Повтори /files позже.");
      }
      attachment = new DocumentAttachment({ api: this.vk.api, payload: { ...saved.doc, id: saved.doc.id, owner_id: saved.doc.owner_id } }).toString();
    }
    if (!/^(?:photo|doc)-?\d+_\d+(?:_[a-zA-Z0-9_-]+)?$/u.test(attachment)) throw new ActionRejectedError("VK не подтвердил загрузку файла. Повтори /files позже.");
    return attachment;
  }

  private userVk(): Promise<VK> {
    if (!this.userVkPromise) {
      this.userVkPromise = readProtectedVkToken(this.config.documentTokenPath).then(token => new VK({ token, apiVersion: "5.199", apiRetryLimit: 0 }));
    }
    return this.userVkPromise;
  }

  async cleanupDocuments(records: readonly VkDocumentRecord[]): Promise<readonly string[]> {
    if (!records.length) return [];
    let vk: VK;
    try { vk = await this.userVk(); }
    catch (error) { this.userVkPromise = undefined; throw error; }
    const removed: string[] = [];
    for (const record of records) {
      try {
        await vk.api.docs.delete({ owner_id: record.ownerId, doc_id: record.documentId });
        removed.push(record.attachment);
      } catch (error) {
        // A document already deleted or expired is safe to forget. Other
        // failures remain registered so a later retry can reconcile them.
        if (error instanceof APIError && [10, 18, 30, 183].includes(Number(error.code))) removed.push(record.attachment);
        else this.logger?.warn({ attachment: record.attachment, code: error instanceof APIError ? error.code : undefined }, "VK document cleanup skipped");
      }
    }
    return removed;
  }
}
