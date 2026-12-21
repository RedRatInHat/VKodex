import type { BridgeInput } from "./contracts.js";
import type { BridgeStore, SavedInputBatch } from "./store.js";
import { randomUUID } from "node:crypto";

interface Pending {
  id: string;
  sealed?: boolean;
  parts: BridgeInput[];
  timer: ReturnType<typeof setTimeout>;
  started: number;
  updated: number;
  resolve: (() => void)[];
  reject: ((error: unknown) => void)[];
}

type BatchStore = Pick<BridgeStore, "saveInputBatch" | "inputBatches" | "removeInputBatch" |
  "quarantineInputBatch" | "inputState" | "hasReplayPayload">;

function mergedInput(parts: readonly BridgeInput[]): BridgeInput {
  const first = parts[0]!;
  return parts.length === 1 ? first : { ...first,
    eventId: `merged:${parts.map(part => part.eventId).join(",")}`,
    mergedEventIds: parts.map(part => part.eventId), text: parts.map(part => part.text).join("\n"),
  };
}

/** VK does not provide a split-message ID. Collect a short burst after a long part. */
export class InputBatcher {
  private readonly pending = new Map<number, Pending>();
  private readonly recovered = new Map<string, SavedInputBatch>();
  private readonly flushing = new Set<string>();
  constructor(private readonly send: (input: BridgeInput) => Promise<void>, private readonly eligible: (input: BridgeInput) => boolean,
    private readonly delayMs = 1500, private readonly threshold = 3000, private readonly store?: BatchStore) {}

  /** Call after BridgeStore.recover, before accepting new VK events. */
  restore(inJournalOrder = false): void {
    if (!this.store) return;
    for (const saved of this.store.inputBatches()) {
      const state = this.store.inputState(JSON.stringify([saved.peerId, mergedInput(saved.parts).eventId]));
      const partStates = saved.parts.map(part => this.store!.inputState(JSON.stringify([saved.peerId, part.eventId])));
      // A dispatched batch that may have reached Codex must not be replayed.
      // A collecting batch is also unsafe to resend if a part was processed elsewhere.
      if (["processing", "sending", "done", "uncertain"].includes(state ?? "")
        || partStates.some(value => ["processing", "sending", "done", "uncertain"].includes(value ?? ""))) {
        this.store.quarantineInputBatch(saved);
        continue;
      }
      // A bare text or a command may have separated two batches in this
      // lane. Rebuild each at its FIRST original event, not ahead of them.
      const key = JSON.stringify([saved.peerId, saved.parts[0]!.eventId]);
      if (inJournalOrder && this.store.hasReplayPayload(key)) this.recovered.set(key, saved);
      else this.restoreBatch(saved); // Legacy batches may predate raw receipts.
    }
  }

  private restoreBatch(saved: SavedInputBatch): void {
    if (this.pending.has(saved.peerId)) void this.flush(saved.peerId);
    const delay = Date.now() - saved.startedAt >= 10_000 ? 0 : Math.max(0, this.delayMs - (Date.now() - saved.updatedAt));
    const timer = setTimeout(() => { void this.flush(saved.peerId); }, delay);
    this.pending.set(saved.peerId, { id: saved.id, sealed: saved.state === "dispatching", parts: [...saved.parts], timer,
      started: saved.startedAt, updated: saved.updatedAt, resolve: [], reject: [] });
    if (saved.state === "dispatching" || delay === 0) void this.flush(saved.peerId);
  }

  /** Recovery also replays the raw journal. While a batch owns a part it
   * cannot run separately, even when the batch is waiting in the peer lane. */
  holds(input: BridgeInput): boolean {
    return this.flushing.has(JSON.stringify([input.peerId, input.eventId])) ||
      !!this.pending.get(input.peerId)?.parts.some(part => part.eventId === input.eventId);
  }

  handle(input: BridgeInput): Promise<void> {
    if (this.recovered.size) {
      const key = JSON.stringify([input.peerId, input.eventId]);
      const saved = this.recovered.get(key);
      if (saved) {
        this.recovered.delete(key);
        this.restoreBatch(saved);
        return Promise.resolve();
      }
    }
    const previous = this.pending.get(input.peerId);
    const plain = (previous || input.text.length >= this.threshold) && !input.action && input.editOfMessageId === undefined && input.replyToMessageId === undefined
      && !input.text.trimStart().startsWith("/") && !!input.text.trim()
      && !input.attachments?.length && !input.hasAttachments && !input.attachmentError && this.eligible(input);
    // A recorded dispatch is immutable. A collecting burst, however, might
    // have split across a rebind: the partial tail must never start a turn.
    if (previous && !previous.sealed && plain && previous.parts[0]!.senderId === input.senderId
      && Date.now() - previous.started < 10_000
      && previous.parts.reduce((n, p) => n + p.text.length + 1, 0) + input.text.length <= 64_000) {
      return this.append(previous, input);
    }
    // Dispatch the preceding text before a command, attachment or another author.
    if (previous) void this.flush(input.peerId);
    if (!plain || input.text.length < this.threshold) return this.send(input);
    const batch: Pending = { id: randomUUID(), parts: [], timer: setTimeout(() => {}, 0),
      started: Date.now(), updated: Date.now(), resolve: [], reject: [] };
    this.pending.set(input.peerId, batch);
    return this.append(batch, input);
  }

  private append(batch: Pending, input: BridgeInput): Promise<void> {
    if (!batch.parts.some(p => p.eventId === input.eventId)) batch.parts.push(input);
    batch.updated = Date.now();
    this.store?.saveInputBatch({ id: batch.id, peerId: input.peerId, parts: batch.parts, startedAt: batch.started,
      updatedAt: batch.updated, state: "collecting" } satisfies SavedInputBatch);
    clearTimeout(batch.timer);
    batch.timer = setTimeout(() => { void this.flush(input.peerId); }, this.delayMs);
    return new Promise((resolve, reject) => { batch.resolve.push(resolve); batch.reject.push(reject); });
  }

  async flush(peerId: number): Promise<void> {
    const batch = this.pending.get(peerId);
    if (!batch) return;
    this.pending.delete(peerId); clearTimeout(batch.timer);
    const input = mergedInput(batch.parts);
    if (!batch.sealed) this.store?.saveInputBatch({ id: batch.id, peerId, parts: batch.parts, startedAt: batch.started,
      updatedAt: batch.updated, state: "dispatching" } satisfies SavedInputBatch);
    const ids = batch.parts.map(part => JSON.stringify([peerId, part.eventId]));
    for (const id of ids) this.flushing.add(id);
    try { await this.send(input); this.store?.removeInputBatch(peerId, batch.id); batch.resolve.forEach(resolve => resolve()); }
    catch (error) { batch.reject.forEach(reject => reject(error)); }
    finally { for (const id of ids) this.flushing.delete(id); }
  }
  async idle(): Promise<void> { await Promise.all([...this.pending.keys()].map(peer => this.flush(peer))); }
  /** Disarm this process's timers without erasing batches for a successor. */
  abandon(): void { for (const batch of this.pending.values()) clearTimeout(batch.timer); this.pending.clear(); }
}
