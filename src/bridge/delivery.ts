import type { BridgeChat, Delivery, OwnerAccess } from "./contracts.js";
import { ChatRateLimitError } from "./contracts.js";
import { BridgeStore } from "./store.js";
import { ApplicationRegistry } from "./applications.js";

export class AccessGate {
  constructor(private readonly access: OwnerAccess, private readonly store: BridgeStore) {}

  async check(peerId: number, _fresh = false): Promise<boolean> {
    if (peerId === this.access.ownerId) return true;
    if (peerId < 2_000_000_000) return false;
    const binding = this.store.byPeer(peerId);
    return !!binding?.attached;
  }

  async clearLegacyPause(peerId: number, bindingId: string): Promise<boolean> {
    const binding = this.store.getBinding(bindingId);
    if (!binding?.attached || binding.peerId !== peerId) return false;
    if (binding.paused) this.store.setPaused(binding.id, false);
    return true;
  }
}

export class DeliveryWorker {
  private flushing: Promise<void> | null = null;
  private readonly lastCommentaryEdit = new Map<string, number>();
  private readonly retries = new Map<number, { attempts: number; after: number }>();

  constructor(
    private readonly chat: BridgeChat,
    private readonly store: BridgeStore,
    private readonly gate: AccessGate,
    private readonly editIntervalMs = 20_000,
    private readonly now: () => number = Date.now,
    private readonly maxDeliveriesPerFlush = 5,
    private readonly applications = new ApplicationRegistry(),
  ) {
    if (!Number.isSafeInteger(maxDeliveriesPerFlush) || maxDeliveriesPerFlush < 1 || maxDeliveriesPerFlush > 100) {
      throw new RangeError("Delivery batch size must be between 1 and 100");
    }
  }

  flush(): Promise<void> {
    if (this.flushing) return this.flushing;
    this.flushing = this.deliver().finally(() => { this.flushing = null; });
    return this.flushing;
  }

  async idle(): Promise<void> { await this.flushing; }

  private suppressed(delivery: Delivery): boolean {
    return this.store.presentationSuppressed(delivery);
  }

  private active(delivery: Delivery): boolean {
    if (!this.store.isPending(delivery) || this.suppressed(delivery)) return false;
    if (!delivery.bindingId) return true;
    const binding = this.store.getBinding(delivery.bindingId);
    return !!binding?.attached && binding.peerId === delivery.peerId;
  }

  private async deliver(): Promise<void> {
    if (this.now() < (this.store.getValue<number>("vk-delivery-paused-until") ?? 0)) return;
    let attempted = 0;
    const held = new Set<string>();
    for (const delivery of this.store.pendingDeliveries()) {
      const provider = this.store.deliveryProvider(delivery.key);
      if (provider !== undefined) {
        const connection = this.applications.connection(provider);
        if (!connection) continue;
        let lane: string;
        try {
          if (!connection.accepts(delivery)) continue;
          lane = JSON.stringify([provider, connection.deliveryLane(delivery)]);
          if (held.has(lane)) continue;
          // A denied readback keeps its lane ordered without consuming a
          // delivery attempt or polling VK again after a process restart.
          if (connection.readbackBlocked(delivery)) { held.add(lane); continue; }
        } catch { void this.applications.disconnect(provider); continue; }
        if (this.now() < (this.retries.get(delivery.id)?.after ?? 0)) { held.add(lane); continue; }
        if (attempted >= this.maxDeliveriesPerFlush) return;
        attempted++;
        try {
          if (delivery.id > 2_147_483_647) throw Error("VK random_id range exhausted");
          const handle = await connection.deliver(delivery);
          if (handle.peerId !== delivery.peerId || !Number.isSafeInteger(handle.conversationMessageId) || handle.conversationMessageId <= 0)
            throw Error("Invalid VK receipt");
          this.store.delivered(delivery, handle);
          this.store.recordDeliverySuccess(this.now());
          this.retries.delete(delivery.id);
        } catch (error) {
          held.add(lane);
          try {
            if (connection.readbackBlocked(delivery)) this.retries.delete(delivery.id);
            else this.retries.set(delivery.id, { attempts: 1, after: this.now() + 10_000 });
          } catch { void this.applications.disconnect(provider); }
          if (error instanceof ChatRateLimitError) {
            this.store.setValue("vk-delivery-paused-until", this.now() + error.retryAfterMs);
            return;
          }
        }
        continue;
      }
      if (this.suppressed(delivery)) { this.store.skipPresentation(delivery); continue; }
      const streamed = delivery.kind === "commentary" || delivery.kind === "activity";
      if (this.now() < (this.retries.get(delivery.id)?.after ?? 0)) continue;
      if (!this.active(delivery)) continue;
      if (streamed && delivery.handle && !this.store.isPriorityDelivery(delivery) && this.now() - (this.lastCommentaryEdit.get(delivery.key) ?? -Infinity) < this.editIntervalMs) continue;
      if (!await this.gate.check(delivery.peerId) || !this.active(delivery)) continue;
      if (attempted >= this.maxDeliveriesPerFlush) return;
      attempted++;
      try {
        if (delivery.id > 2_147_483_647) throw new Error("VK random_id range exhausted");
        const firstView = delivery.firstView ?? delivery.view;
        if (delivery.kind === "delete") {
          let handle = delivery.handle;
          if (!handle) {
            if (!delivery.firstView) { this.store.completed(delivery); continue; }
            handle = await this.chat.send(delivery.peerId, delivery.firstView, delivery.id);
            if (handle.peerId !== delivery.peerId || !Number.isSafeInteger(handle.conversationMessageId) || handle.conversationMessageId <= 0) throw new Error("Invalid message handle");
            this.store.saveHandle(delivery.id, handle);
            if (!this.active(delivery)) continue;
          }
          await this.chat.delete(handle);
          this.store.delivered(delivery, handle);
          this.store.recordDeliverySuccess(this.now());
          this.retries.delete(delivery.id);
          continue;
        }
        if (!delivery.handle) this.store.sending(delivery);
        const handle = delivery.handle ?? await this.chat.send(delivery.peerId, firstView, delivery.id);
        if (handle.peerId !== delivery.peerId || !Number.isSafeInteger(handle.conversationMessageId) || handle.conversationMessageId <= 0) throw new Error("Invalid message handle");
        this.store.saveHandle(delivery.id, handle);
        if (!this.active(delivery)) continue;
        const view = JSON.stringify(delivery.view);
        const knownView = this.store.getValue<string>(`delivered-view:${delivery.key}`);
        if ((delivery.handle || JSON.stringify(firstView) !== view) && knownView !== view) await this.chat.edit(handle, delivery.view);
        this.store.setValue(`delivered-view:${delivery.key}`, view);
        this.store.delivered(delivery, handle);
        this.store.recordDeliverySuccess(this.now());
        this.retries.delete(delivery.id);
        if (streamed) this.lastCommentaryEdit.set(delivery.key, this.now());
      } catch (error) {
        if (error instanceof ChatRateLimitError) {
          this.store.recordDeliveryFailure(delivery, "rate_limit", error.retryAfterMs, this.now());
          this.store.setValue("vk-delivery-paused-until", this.now() + error.retryAfterMs);
          return;
        }
        this.store.recordDeliveryFailure(delivery, "transient", undefined, this.now());
        // Keep the same random_id/handle after a timeout. Never turn a failed edit into a new message.
        const attempts = (this.retries.get(delivery.id)?.attempts ?? 0) + 1;
        // Cleanup is best-effort. A community that cannot delete for everyone
        // must not accumulate an immortal queue or block normal VK delivery.
        if (delivery.kind === "delete" && attempts >= 3) {
          this.store.completed(delivery); this.retries.delete(delivery.id); continue;
        }
        this.retries.set(delivery.id, { attempts, after: this.now() + Math.min(60_000, 1_000 * 2 ** Math.min(attempts - 1, 6)) });
      }
    }
  }
}
