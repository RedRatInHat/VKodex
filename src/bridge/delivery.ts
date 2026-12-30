import type { BridgeChat, Delivery, MessageHandle, OwnerAccess } from "./contracts.js";
import { ChatHistoryDeniedError, ChatRateLimitError, SCREENED_AGENT_MAIL } from "./contracts.js";
import { BridgeStore } from "./store.js";
import { ApplicationRegistry, type ApplicationConnection } from "./applications.js";
import { checkSessionAudience, MembershipUnavailable } from "./session-audience.js";

export class AccessGate {
  constructor(readonly access: OwnerAccess, private readonly store: BridgeStore) {}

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

class SupersededDelivery extends Error {}

export class DeliveryWorker {
  private flushing: Promise<void> | null = null;
  private readonly lastCommentaryEdit = new Map<string, number>();
  private readonly retries = new Map<number, { attempts: number; after: number; deleting?: boolean }>();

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
    if (!this.applications.allowsDefaultDelivery(delivery) || !this.store.isPending(delivery) || this.suppressed(delivery)) return false;
    if (!delivery.bindingId) return true;
    const binding = this.store.getBinding(delivery.bindingId);
    return !!binding?.attached && binding.peerId === delivery.peerId;
  }

  /** One VK write protocol for both immutable answers and editable messages.
   * A durable first view without a handle permits only a history lookup. */
  private async obtainReceipt(d: Delivery, current: (cmid?: number) => boolean,
    checkAudience: () => Promise<void>, provider?: string, owns?: (cmid: number) => boolean): Promise<MessageHandle> {
    const authorize = async () => {
      if (!current()) throw new SupersededDelivery();
      await checkAudience();
      if (!current()) throw new SupersededDelivery();
    };
    let receipt: MessageHandle | null;
    if (d.firstView) {
      if (!this.chat.findSent) throw Error("VK readback unavailable");
      await authorize();
      const cursor = "vk-readback-before:" + d.peerId + ":" + d.id;
      const before = this.store.getValue<number>(cursor);
      try {
        receipt = await this.chat.findSent(d.peerId, d.firstView, d.id, {
          before, authorize,
          conflict: reason => this.store.recordReadbackConflict(d, reason),
          advance: next => { if (next !== before && current()) this.store.setValue(cursor, next); },
        });
        if (before !== null && receipt) this.store.setValue(cursor, null);
      } catch (error) {
        if (error instanceof ChatHistoryDeniedError) this.store.denyReadback(d, this.gate.access);
        throw error;
      }
    } else {
      let claimed = false;
      const claim = async () => {
        await authorize();
        if (claimed || !current() || !(provider === undefined ? this.store.sending(d) : this.store.claimApplicationDelivery(d, provider)))
          throw new SupersededDelivery();
        claimed = true;
      };
      try {
        if (this.chat.sendChecked) receipt = await this.chat.sendChecked(d.peerId, d.view, d.id, claim);
        else {
          await claim();
          receipt = await this.chat.send(d.peerId, d.view, d.id);
        }
      } catch (error) {
        if (claimed && error instanceof ChatRateLimitError) this.store.releaseRejectedSend(d);
        throw error;
      }
      if (!claimed) throw Error("VK gateway skipped authorization");
    }
    if (!this.store.validReceipt(d, receipt)) throw Error("Unconfirmed VK delivery");
    if (!current(receipt.conversationMessageId)) {
      if (d.kind === "activity" && (provider === undefined ? this.applications.allowsDefaultDelivery(d) &&
          !this.suppressed(d) : owns?.(receipt.conversationMessageId)) &&
          this.store.retainActivityHandle(d, receipt, provider)) throw new SupersededDelivery();
      throw Error("Unconfirmed VK delivery");
    }
    return receipt;
  }

  private async present(d: Delivery, current: (cmid?: number) => boolean, checkAudience: () => Promise<void>,
    provider?: string, owns?: (cmid: number) => boolean): Promise<void> {
    const handle = d.handle ?? await this.obtainReceipt(d, current, checkAudience, provider, owns);
    if (d.handle && !this.store.validReceipt(d, handle)) throw Error("Invalid message handle");
    if (!d.handle) this.store.saveHandle(d.id, handle);
    if (!current(handle.conversationMessageId)) throw new SupersededDelivery();
    const authorizeChange = async () => {
      await checkAudience();
      if (!current(handle.conversationMessageId) || !this.store.currentMutation(d, handle)) throw new SupersededDelivery();
    };
    if (d.kind === "delete") {
      await this.chat.delete(handle, authorizeChange);
    } else {
      const view = JSON.stringify(d.view);
      const knownView = this.store.getValue<string>(`delivered-view:${d.key}`);
      if ((d.handle || JSON.stringify(d.firstView ?? d.view) !== view) && knownView !== view)
        await this.chat.edit(handle, d.view, authorizeChange);
      this.store.setValue(`delivered-view:${d.key}`, view);
    }
    this.store.delivered(d, handle);
  }

  private async deliverApplication(d: Delivery, provider: string, connection: ApplicationConnection): Promise<void> {
    const scope = connection.deliveryScope(d);
    const checkAudience = async () => {
      if (scope.kind === "owner") return;
      try { await checkSessionAudience(this.chat, this.gate.access, d.peerId); }
      catch (error) {
        scope.audienceChecked?.(error instanceof MembershipUnavailable ? error.reason : "lookup");
        throw error;
      }
      scope.audienceChecked?.();
    };
    const current = (cmid?: number) => {
      if (this.applications.connection(provider) !== connection || !this.store.currentApplicationDelivery(d, provider) ||
          !connection.accepts(d) || this.store.readbackDenial(d, this.gate.access)) return false;
      if (scope.kind === "owner") return d.bindingId === null && d.peerId === this.gate.access.ownerId;
      return d.peerId > 2_000_000_000 && (scope.kind === "marker" ? d.bindingId === null && !d.firstView : d.bindingId !== null) &&
        scope.current(cmid);
    };
    if (!current() || !this.chat.sendChecked || !this.chat.findSent ||
        (scope.kind === "marker" && !this.chat.verifyPilotMarker)) throw Error("Unavailable application delivery");

    try {
      if (d.kind === "panel") {
        if (scope.kind !== "session") throw new SupersededDelivery();
        await this.present(d, current, checkAudience, provider);
        return;
      }
      if (d.kind === "activity") {
        if (scope.kind !== "session" || this.store.activityInFlight(d.key)) throw new SupersededDelivery();
        const release = this.store.holdActivityFrame(d.key);
        try {
          await this.present(d, current, checkAudience, provider, cmid =>
            this.applications.connection(provider) === connection && connection.accepts(d) && scope.current(cmid));
        } finally { release(); }
        return;
      }
      const receipt = await this.obtainReceipt(d, current, checkAudience, provider);
      if (scope.kind === "marker") {
        await checkAudience();
        if (!current() || !await this.chat.verifyPilotMarker!(receipt, d.view.text, d.id) || !current(receipt.conversationMessageId))
          throw Error("Unconfirmed VK marker");
        scope.verified();
      }
      this.store.delivered(d, receipt);
    } catch (error) {
      if (scope.kind === "marker") scope.failed();
      throw error;
    }
  }

  // A VK write can take several seconds. Before spending another slot on
  // background updates, admit new replies behind the original foreground
  // batch. Keep the same attempt budget and blocked lanes across both.
  private *batch(attempts: () => number) {
    const pending = this.store.pendingDeliveries();
    // Moving a running indicator is a delete followed by a new send. Old
    // health lookups and frames can otherwise consume every slot before the
    // delete. Prefer a known message, otherwise let one lost receipt be
    // reconciled. Both stay behind interactive replies.
    const retiring = pending.filter(d => d.kind === "delete" && d.bindingId && (d.handle || d.firstView)
      && d.key.startsWith(`activity:${d.bindingId}:`) && d.view.activityStatus === "running");
    const ready = (d: Delivery) => this.now() >= (this.retries.get(d.id)?.after ?? 0) && this.active(d);
    const cleanup = retiring.find(d => d.handle && ready(d)) ??
      retiring.find(d => !d.handle && ready(d) && !this.store.readbackConflict(d) &&
        !this.store.readbackDenial(d, this.gate.access));
    const priority = (d: Delivery) => {
      if (d === cleanup) return 1;
      if (d.kind !== "send" && d.kind !== "panel") return 3;
      if (d.kind === "send" && d.firstView && !d.handle && d.bindingId === null &&
          d.peerId === this.gate.access.ownerId && d.key.startsWith("health-alert:")) return 2;
      return 0;
    };
    pending.sort((a, b) => priority(a) - priority(b));
    let cursor = pending.reduce((id, entry) => Math.max(id, entry.id), 0);
    let checked = 0;
    for (const delivery of pending) {
      if (attempts() >= this.maxDeliveriesPerFlush) return;
      if (priority(delivery) !== 0 && attempts() !== checked) {
        for (const fresh of this.store.pendingDeliveries({ interactiveAfter: cursor })) {
          if (attempts() >= this.maxDeliveriesPerFlush) return;
          cursor = Math.max(cursor, fresh.id);
          yield fresh;
        }
        checked = attempts();
      }
      // The delete may still be backing off, awaiting a receipt, or have
      // failed earlier in this batch. Never hold answers or unrelated chats.
      if (delivery.kind === "activity" && !delivery.handle && !delivery.firstView
        && delivery.view.activityStatus === "running" && retiring.some(old =>
          old.bindingId === delivery.bindingId && old.peerId === delivery.peerId && this.store.isPending(old))) continue;
      yield delivery;
    }
  }

  private async deliver(): Promise<void> {
    if (this.now() < (this.store.getValue<number>("vk-delivery-paused-until") ?? 0)) return;
    let attempted = 0;
    const held = new Set<string>();
    for (const delivery of this.batch(() => attempted)) {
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
          if (this.store.readbackDenial(delivery, this.gate.access) ||
              (delivery.firstView && !delivery.handle && this.store.readbackConflict(delivery))) { held.add(lane); continue; }
        } catch { void this.applications.disconnect(provider); continue; }
        if (this.now() < (this.retries.get(delivery.id)?.after ?? 0)) { held.add(lane); continue; }
        if (attempted >= this.maxDeliveriesPerFlush) return;
        attempted++;
        try {
          if (delivery.id > 2_147_483_647) throw Error("VK random_id range exhausted");
          await this.deliverApplication(delivery, provider, connection);
          this.store.recordDeliverySuccess(this.now());
          this.retries.delete(delivery.id);
        } catch (error) {
          held.add(lane);
          if (error instanceof SupersededDelivery || this.store.readbackDenial(delivery, this.gate.access)) this.retries.delete(delivery.id);
          else this.retries.set(delivery.id, { attempts: 1, after: this.now() + 10_000 });
          if (error instanceof ChatRateLimitError) {
            this.store.setValue("vk-delivery-paused-until", this.now() + error.retryAfterMs);
            return;
          }
        }
        continue;
      }
      if (delivery.firstView && !delivery.handle && this.store.readbackConflict(delivery)) continue;
      // Old native mail was split without screening the entire envelope.
      // Preserve pending fragments. Only a lookup for an identical first
      // attempt is safe: it cannot cause present() to send or edit.
      if (delivery.key.startsWith("agent-communication:") && !delivery.key.startsWith(SCREENED_AGENT_MAIL + ":") &&
          (!delivery.firstView || delivery.handle || delivery.kind !== "send" ||
            JSON.stringify(delivery.firstView) !== JSON.stringify(delivery.view))) continue;
      if (this.suppressed(delivery)) { this.store.skipPresentation(delivery); continue; }
      if (this.store.readbackDenial(delivery, this.gate.access)) {
        this.store.skipDeniedIndicatorCleanup(delivery, this.gate.access);
        continue;
      }
      const streamed = delivery.kind === "commentary" || delivery.kind === "activity";
      if (this.now() < (this.retries.get(delivery.id)?.after ?? 0)) continue;
      if (!this.active(delivery)) continue;
      if (streamed && delivery.handle && !this.store.isPriorityDelivery(delivery) && this.now() - (this.lastCommentaryEdit.get(delivery.key) ?? -Infinity) < this.editIntervalMs) continue;
      if (!await this.gate.check(delivery.peerId) || !this.active(delivery)) continue;
      if (attempted >= this.maxDeliveriesPerFlush) return;
      if (delivery.kind === "activity" && this.store.activityInFlight(delivery.key)) continue;
      const releaseFrame = delivery.kind === "activity" ? this.store.holdActivityFrame(delivery.key) : undefined;
      attempted++;
      try {
        if (delivery.id > 2_147_483_647) throw new Error("VK random_id range exhausted");
        if (delivery.kind === "delete" && !delivery.handle && !delivery.firstView) {
          this.store.completed(delivery);
          continue;
        }
        await this.present(delivery, () => this.active(delivery), async () => {
          if (!await this.gate.check(delivery.peerId)) throw new SupersededDelivery();
        });
        this.store.recordDeliverySuccess(this.now());
        this.retries.delete(delivery.id);
        if (streamed) this.lastCommentaryEdit.set(delivery.key, this.now());
      } catch (error) {
        if (error instanceof SupersededDelivery || this.store.readbackDenial(delivery, this.gate.access)) {
          this.retries.delete(delivery.id);
          continue;
        }
        if (error instanceof ChatRateLimitError) {
          this.store.recordDeliveryFailure(delivery, "rate_limit", error.retryAfterMs, this.now());
          this.store.setValue("vk-delivery-paused-until", this.now() + error.retryAfterMs);
          return;
        }
        this.store.recordDeliveryFailure(delivery, "transient", undefined, this.now());
        // A moved frame keeps its delivery ID. An earlier send, edit or
        // history lookup failure must not spend the delete retry budget.
        // present() may have found and saved the handle in this very attempt.
        const deleting = delivery.kind === "delete" && !!this.store.deliveryHandle(delivery.key);
        const prior = this.retries.get(delivery.id);
        const attempts = (prior?.deleting === deleting ? prior.attempts : 0) + 1;
        // Cleanup is best-effort. A community that cannot delete for everyone
        // must not accumulate an immortal queue or block normal VK delivery.
        if (deleting && attempts >= 3) {
          this.store.completed(delivery); this.retries.delete(delivery.id); continue;
        }
        this.retries.set(delivery.id, { attempts, deleting, after: this.now() + Math.min(60_000, 1_000 * 2 ** Math.min(attempts - 1, 6)) });
      } finally {
        releaseFrame?.();
      }
    }
  }
}
