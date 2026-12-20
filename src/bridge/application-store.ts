import type { BridgeInput, Delivery, HistoryAddress, OwnerAccess, View } from "./contracts.js";
import { assertApplicationKey } from "./application-schema.js";
import type { BridgeStore } from "./store.js";

// The loader of a native journal is trusted database code. A running adapter
// only gets this view. In particular it cannot claim or acknowledge VK sends.
export type ApplicationStore = ReturnType<typeof applicationStore>;

export function applicationStore(store: BridgeStore, provider: string, access: OwnerAccess,
  active: () => boolean, managerInput: (id: string) => boolean = () => false, managerCommand?: string, now = Date.now) {
  assertApplicationKey(provider);
  const prefix = "application:" + provider + ":";
  // Existing buttons, delivery proofs and unresolved sends use these exact
  // durable keys. Never move them to a new identity on upgrade.
  const legacy = provider === "opencode";
  const valueKey = (key: string) => legacy && /^oc[:-]/u.test(key) && !key.startsWith("oc-readback:") ? key : prefix + key;
  const owns = (key: string) => store.deliveryProvider(key) === provider;
  const requireActive = () => { if (!active()) throw Error("Inactive application"); };
  const deliveryKey = (kind: "owner" | "session" | "marker", key: string) => {
    requireActive();
    if (!key.trim() || key.includes("\0")) throw Error("Invalid delivery key");
    if (legacy && key.startsWith("oc-private:") && kind === "owner") return key;
    if (legacy && key.startsWith("oc:") && kind !== "owner" && key.startsWith("oc:pair:") === (kind === "marker")) return key;
    return prefix + kind + ":" + key;
  };
  const pending = () => store.pendingDeliveries().filter(d => owns(d.key));
  const queuedKey = (id: string) => legacy ? "oc-queued:" + id : prefix + "queued:" + id;
  const outbox = {
    owns, pending,
    // Decode the persisted channel before any catalog or audience decision.
    // The historical keys already include the complete local receipt.
    address(id: string) {
      if (!owns(id)) return;
      if (legacy && id.startsWith("oc-private:")) return { kind: "owner" as const, key: id };
      if (legacy && id.startsWith("oc:pair:")) return { kind: "marker" as const, key: id };
      if (legacy && id.startsWith("oc:")) return { kind: "session" as const, key: id };
      for (const kind of ["owner", "marker", "session"] as const) {
        const head = prefix + kind + ":";
        if (id.startsWith(head) && id.length > head.length) return { kind, key: id.slice(head.length) };
      }
    },
    ownerKey: (key: string) => deliveryKey("owner", key),
    owner: (key: string, view: View) =>
      store.enqueueApplication(provider, access, deliveryKey("owner", key), view, { kind: "owner" }),
    session: (key: string, bindingId: string, view: View) => store.atomic(() => {
      const id = store.enqueueApplication(provider, access, deliveryKey("session", key), view, { kind: "session", bindingId });
      const since = queuedKey(id);
      if (store.getValue<number>(since) === null) store.setValue(since, now());
      return id;
    }),
    queuedAt: (id: string) => owns(id) ? store.getValue<number>(queuedKey(id)) : null,
    marker: (key: string, peerId: number, text: string) =>
      store.enqueueApplication(provider, access, deliveryKey("marker", key), { text, silent: true }, { kind: "marker", peerId }),
    handle: (id: string) => owns(id) ? store.deliveryHandle(id) : null,
    denial: (d: Delivery) => owns(d.key) ? store.readbackDenial(d, access)?.nonce : undefined,
    // A retry permits a read of the claimed message only. Never change its
    // first view, random_id or audience. Consult the original VK envelope.
    resumeReadback(input: BridgeInput, d: Delivery, nonce: string) {
      return store.atomic(() => {
        const id = JSON.stringify([input.peerId, input.eventId]);
        if (!managerCommand || !active() || !managerInput(id) || store.inputState(id) !== "processing" ||
            inputReceipt(id)?.provider !== "unbound" || !/^[0-9a-f]{16}$/u.test(nonce) ||
            !d.firstView || !store.currentApplicationDelivery(d, provider)) return false;
        const request = store.originalInput(input);
        const position = Number(/^message:(\d+)$/u.exec(request.eventId)?.[1]);
        if (request.peerId !== access.ownerId || request.senderId !== access.ownerId || !store.currentInput(request) ||
            !Number.isSafeInteger(position) || position < 1 || request.action !== undefined ||
            request.hasAttachments || request.attachments?.length || request.attachmentError || request.mergedEventIds ||
            request.editOfMessageId !== undefined || request.replyToMessageId !== undefined ||
            request.text.trim() !== managerCommand + " verify " + nonce) return false;
        const denial = store.readbackDenial(d, access);
        if (denial?.nonce !== nonce) return false;
        store.setValue(denial.key, null);
        return true;
      });
    },
    retireMarker(id: string) {
      if (!id.startsWith(prefix + "marker:") && !(legacy && id.startsWith("oc:pair:"))) return;
      store.atomic(() => {
        const marker = pending().find(d => d.key === id && d.bindingId === null && d.peerId > 2_000_000_000);
        if (marker) store.completed(marker);
      });
    },
  };

  const inputReceipt = (id: string) => {
    const receipt = store.inputReceipt(id);
    if (!receipt || receipt.senderId !== access.ownerId) return null;
    return receipt.provider === provider || (receipt.provider === "unbound" && managerInput(id) &&
      receipt.peerId === access.ownerId) ? receipt : null;
  };
  const check = (ids: readonly string[]) => {
    if (!ids.every(inputReceipt)) throw Error("Unknown application input");
    return ids;
  };
  return {
    provider, outbox,
    applicationJournal: (key: string) => key === provider ? store.applicationJournal(provider) : undefined,
    bindings: () => store.applicationBindings(provider),
    bind(target: Omit<HistoryAddress, "id">, title: string, floor: number) {
      requireActive();
      return store.bindApplication(provider, target, title, floor);
    },
    peerReserved: (peer: number) => store.applicationPeerReservation(provider, peer),
    atomic: <T>(work: () => T) => store.atomic(work),
    getValue: <T>(key: string) => store.getValue<T>(valueKey(key)),
    setValue: (key: string, value: unknown) => store.setValue(valueKey(key), value),
    inputReceipt,
    currentInput: (input: BridgeInput) => active() && [input.eventId, ...(input.mergedEventIds ?? [])]
      .every(event => inputReceipt(JSON.stringify([input.peerId, event]))) && store.currentInput(input),
    claimInput: (id: string) => active() && !!inputReceipt(id) && store.claimInput(id),
    inputState: (id: string) => inputReceipt(id) ? store.inputState(id) : null,
    inputSettled: (id: string) => !!inputReceipt(id) && store.inputSettled(id),
    markInputPreparing(ids: readonly string[]) { requireActive(); store.markInputPreparing(check(ids)); },
    markInputSending(ids: readonly string[]) { requireActive(); store.markInputSending(check(ids)); },
    finishInput(id: string, uncertain = false) { check([id]); store.finishInput(id, uncertain); },
  };
}
