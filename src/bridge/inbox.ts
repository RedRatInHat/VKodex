import { randomUUID } from "node:crypto";
import type { ApplicationRegistry } from "./applications.js";
import { isSharedTaskCallback, MENU_BUTTON, type Binding, type BridgeInput, type OwnerAccess, type View } from "./contracts.js";
import { diagnosticEvent, diagnosticScope } from "./diagnostics.js";
import { InputBatcher } from "./input-batcher.js";
import type { IngressReceipt } from "./input-route.js";
import type { BridgeStore } from "./store.js";

export interface NativeInputHandler {
  canBatch(input: BridgeInput): boolean;
  parallelRead(input: BridgeInput): boolean;
  handle(input: BridgeInput): Promise<void>;
}

export function acceptsSender(input: BridgeInput, access: OwnerAccess) {
  return input.peerId === access.ownerId ? input.senderId === access.ownerId
    : input.senderId !== access.groupId && input.senderId !== -access.groupId;
}

export function replyToManager(store: BridgeStore, access: OwnerAccess, input: BridgeInput, view: View) {
  store.enqueue(`reply:${input.peerId}:${input.eventId}`, access.ownerId, view.buttons ? view : { ...view, buttons: [MENU_BUTTON] });
}

/** Single durable ingress for private commands, application sessions and
 * the existing native handler. Replay uses the original event and receipt. */
export class BridgeInbox {
  private readonly inputBatcher: InputBatcher;
  private readonly activeInputs = new Set<string>();
  private readonly tails = new Map<string, Promise<void>>();

  constructor(private readonly access: OwnerAccess, private readonly store: BridgeStore,
    private readonly applications: ApplicationRegistry, private readonly native: NativeInputHandler) {
    this.inputBatcher = new InputBatcher(
      input => this.enqueueInput(input, input.peerId !== access.ownerId && native.parallelRead(input)),
      input => input.peerId !== access.ownerId && native.canBatch(input), 1500, 3000, store);
  }

  /** Startup quarantine must never claim an event or try to run a command. */
  buffer(input: BridgeInput, now: number, ingress?: IngressReceipt) {
    if (!acceptsSender(input, this.access) ||
        input.action && input.senderId !== this.access.ownerId && !isSharedTaskCallback(input, this.store)) return;
    this.store.receiveInput(input, now, ingress);
  }

  handle(input: BridgeInput, ingress?: IngressReceipt): Promise<void> {
    if (!acceptsSender(input, this.access)) return Promise.resolve();
    const key = JSON.stringify([input.peerId, input.eventId]);
    if (this.activeInputs.has(key) || !this.store.receiveInput(input, Date.now(), ingress)) return Promise.resolve();
    input = this.store.originalInput(input);
    diagnosticEvent("input.received", { peerId: input.peerId, eventId: input.eventId });
    this.activeInputs.add(key);
    try {
      const route = this.route(input, key);
      const work = route.kind === "native" ? this.inputBatcher.handle(input) : this.enqueueInput(input, false);
      return work.finally(() => this.activeInputs.delete(key));
    }
    catch (error) { this.activeInputs.delete(key); throw error; }
  }

  recoverInputs(): void { this.inputBatcher.restore(); this.replaySavedInputs(); }
  replaySavedInputs(): void {
    let inputs: readonly BridgeInput[];
    try {
      inputs = this.store.reserveReplayableInputs();
      if (this.store.getValue("inbound-recovery-error") !== null) this.store.setValue("inbound-recovery-error", null);
    } catch {
      this.store.setValue("inbound-recovery-error", { at: Date.now() });
      throw new Error("Durable VK input journal could not be replayed");
    }
    for (const input of inputs) void this.handle(input).catch(() => {});
  }

  private route(input: BridgeInput, key: string) {
    return this.applications.route(input, input.peerId === this.access.ownerId, this.store.inputReceipt(key)?.provider);
  }

  private enqueueInput(input: BridgeInput, preview: boolean): Promise<void> {
    let binding: Binding | null = null;
    let generation: number | undefined;
    try { binding = this.store.byPeer(input.peerId); generation = binding ? this.store.streamGeneration(binding.id) : undefined; }
    catch { /* Metadata for a trace must not alter durable input processing. */ }
    return diagnosticScope({ attemptId: randomUUID(), operationId: undefined,
      bindingId: binding?.id, threadId: binding?.threadId, sourceId: binding?.sourceId ?? "",
      streamGeneration: generation,
      peerId: input.peerId, eventId: input.eventId }, () => this.enqueueTracedInput(input, preview));
  }

  private enqueueTracedInput(input: BridgeInput, preview: boolean): Promise<void> {
    // Serialize work per conversation and reselect the destination after
    // waiting. Never borrow another application's parallel read lane.
    const lane = `${input.peerId}:${preview ? "preview" : "input"}`;
    const previous = this.tails.get(lane) ?? Promise.resolve();
    const queuedAt = performance.now();
    diagnosticEvent("input.queued", { mergedCount: input.mergedEventIds?.length ?? 0 });
    for (const eventId of input.mergedEventIds ?? []) diagnosticEvent("input.associated", { eventId });
    const work = previous.then(() => {
      diagnosticEvent("input.started", { queueWaitMs: performance.now() - queuedAt });
      const key = JSON.stringify([input.peerId, input.eventId]);
      const route = this.route(input, key);
      if (route.kind === "denied") {
        // Only this event belongs to the rejected author. Its part IDs are
        // not authority to settle other messages in the same conversation.
        this.store.atomic(() => {
          if (this.store.claimInput(key)) this.store.finishInput(key);
        });
        return;
      }
      const current = this.store.currentInput(input);
      if (!current || route.kind === "declined") {
        const ids = [key, ...(input.mergedEventIds ?? []).map(event => JSON.stringify([input.peerId, event]))];
        this.store.atomic(() => {
          if (!this.store.claimInput(key)) return;
          this.store.finishInputs(ids);
          if (this.store.reportInactive(input, key, this.access)) {
            const reason = current && route.kind === "declined" ? route.reason : undefined;
            replyToManager(this.store, this.access, input, { text: reason ?? "Назначение недоступно или изменилось. Сообщение не отправлено." });
          }
        });
        return;
      }
      if (route.kind === "connected") return this.applications.dispatch(route, input, key);
      return this.native.handle(input);
    });
    const settled = work.catch(() => {});
    this.tails.set(lane, settled);
    void settled.finally(() => { if (this.tails.get(lane) === settled) this.tails.delete(lane); });
    return work;
  }

  async idle(): Promise<void> { await this.inputBatcher.idle(); await Promise.all([...this.tails.values()]); }
}
