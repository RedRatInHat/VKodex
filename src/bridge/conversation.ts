import { randomBytes } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { ActionRejectedError, UncertainActionError, sameTask, taskKey } from "../core/codex-tasks.js";
import { taskChatTitle, type Binding, type BridgeChat, type OwnerAccess } from "./contracts.js";
import { diagnosticError, diagnosticEvent } from "./diagnostics.js";
import type { BridgeStore } from "./store.js";

type Attempt = {
  bindingId: string; task: string; ownerId: number; groupId: number;
  title: string; peerId: number; startedAt: number;
};

class UnconfirmedConversation extends UncertainActionError {
  constructor() {
    super();
    this.message = "VK не подтвердил номер беседы. Выбери задачу ещё раз для проверки. Повторно создавать беседу не буду.";
  }
}

// Long Poll need not report the bot's own chat creation, and the community
// dialog list may omit chats. Persist the exact challenge before dispatch.
// Never adopt an unmarked chat, even if title, time and creator all match.
export async function ensureConversation(store: BridgeStore, chat: BridgeChat, access: OwnerAccess, binding: Binding) {
  const bindingId = binding.id;
  const key = "vk-chat-attempt:" + bindingId;
  const pending = () => store.getValue<Attempt>(key);
  const attempted = binding.chatState === "planned" && store.atomic(() => {
    if (!store.claimChat(bindingId)) return false;
    const attempt: Attempt | null = chat.matchesCreatedConversation ? {
      bindingId, task: taskKey(binding), ownerId: access.ownerId, groupId: access.groupId,
      peerId: store.nextChatPeer(), startedAt: Date.now(),
      title: taskChatTitle(binding.title).slice(0, 173).replace(/[\uD800-\uDBFF]$/u, "") +
        " [" + randomBytes(12).toString("hex") + "]",
    } : null;
    store.setValue(key, attempt);
    return true;
  });
  const attempt = pending();
  const commit = (peerId: number, chatId: number, state: "creating" | "uncertain") => store.atomic(() => {
    const current = store.getBinding(bindingId);
    if (!current || !sameTask(current, binding) || current.attached !== binding.attached ||
        current.paused !== binding.paused || current.chatState !== state || current.peerId !== null ||
        current.chatId !== null || !isDeepStrictEqual(pending(), attempt) ||
        !Number.isSafeInteger(chatId) || chatId <= 0 || !Number.isSafeInteger(peerId) || peerId !== 2_000_000_000 + chatId)
      throw new UnconfirmedConversation();
    // UNIQUE(peer_id) also covers peers reserved by another application.
    store.setChat(bindingId, peerId, chatId);
    if (attempt) {
      store.setValue("rename:" + bindingId, { title: current.title, origin: "codex",
        liveTitleUpdated: false, vkTitleUpdated: false, attempts: 0, retryAt: 0 });
      store.setValue(key, null);
    }
    return store.getBinding(bindingId)!;
  });
  if (attempted) {
    const start = performance.now();
    diagnosticEvent("vk.conversation", { bindingId, stage: "dispatch", outcome: "start" });
    try {
      const result = await chat.createConversation(attempt?.title ?? taskChatTitle(binding.title));
      const saved = commit(result.peerId, result.chatId, "creating");
      diagnosticEvent("vk.conversation", { bindingId, stage: "dispatch", outcome: "success", elapsedMs: performance.now() - start });
      return saved;
    } catch (error) {
      const rejected = error instanceof ActionRejectedError;
      diagnosticEvent("vk.conversation", { bindingId, stage: "dispatch", outcome: rejected ? "rejected" : "unknown",
        elapsedMs: performance.now() - start, ...diagnosticError(error) });
      store.atomic(() => {
        const current = store.getBinding(bindingId);
        if (current?.chatState !== "creating" || !sameTask(current, binding) || !isDeepStrictEqual(pending(), attempt))
          throw new UnconfirmedConversation();
        store.setChatState(bindingId, rejected ? "planned" : "uncertain");
        if (rejected) store.setValue(key, null);
      });
      if (rejected) throw error;
    }
  }
  if (store.getBinding(bindingId)?.chatState !== "uncertain" || !attempt || !chat.matchesCreatedConversation ||
      attempt.bindingId !== bindingId || attempt.task !== taskKey(binding) ||
      attempt.ownerId !== access.ownerId || attempt.groupId !== access.groupId) throw new UncertainActionError();
  try {
    const { peerId, title, startedAt } = attempt;
    if (await chat.matchesCreatedConversation(peerId, title, startedAt)) {
      const saved = commit(peerId, peerId - 2_000_000_000, "uncertain");
      diagnosticEvent("vk.conversation", { bindingId, stage: "verify", outcome: "success" });
      return saved;
    }
    diagnosticEvent("vk.conversation", { bindingId, stage: "verify", outcome: "unknown" });
  } catch (error) {
    diagnosticEvent("vk.conversation", { bindingId, stage: "verify", outcome: "failure", ...diagnosticError(error) });
  }
  throw new UnconfirmedConversation();
}
