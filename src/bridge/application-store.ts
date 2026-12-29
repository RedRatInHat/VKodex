import type { BridgeInput, Delivery, HistoryAddress, OwnerAccess, View } from "./contracts.js";
import { permitReadback } from "./delivery-readback.js";
import { observeSessionActivity, type SessionActivity } from "./activity.js";
import { assertApplicationKey } from "./application-schema.js";
import type { SessionContext, SessionReceipt } from "./session-input.js";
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
  type Screen = { key: string; source: string; scope: string; until: number };
  const screenKey = (id: string) => prefix + "screen:" + id;
  const waitSlot = (id: string) => "session-wait:" + provider + ":" + id;
  const observedWaits = new Map<string, string>();
  const scope = (r: SessionReceipt) => JSON.stringify([r.address, r.revision, r.permissionRevision, r.window, r.connection]);
  const screenButtons = (s: Screen, r: SessionReceipt, cmid?: number) =>
    r.bindingId && r.provider === provider && owns(s.key) && s.scope === scope(r) && s.until > now()
      ? store.panelButtons(s.key, r.bindingId, r.peerId, cmid) : undefined;
  const screenAction = (s: Screen, r: SessionReceipt, action: string, cmid?: number) =>
    !!screenButtons(s, r, cmid)?.some(button => button.action === action);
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
    sessionKey: (key: string) => deliveryKey("session", key),
    activity: (key: string, bindingId: string, state: SessionActivity) => store.atomic(() =>
      observeSessionActivity(store, access, provider, deliveryKey("session", key), bindingId, state, now())),
    owner: (key: string, view: View) =>
      store.enqueueApplication(provider, access, deliveryKey("owner", key), view, { kind: "owner" }),
    session: (key: string, bindingId: string, view: View) => store.atomic(() => {
      const id = store.enqueueApplication(provider, access, deliveryKey("session", key), view, { kind: "session", bindingId });
      const since = queuedKey(id);
      if (store.getValue<number>(since) === null) store.setValue(since, now());
      return id;
    }),
    // An editable, silent activity frame may never have reached VK. Announce a
    // verified wait as an ordinary send, once per scoped history position.
    // A later observation can cancel only a send that VK has never seen.
    observeWait(address: string, bindingId: string, wait: {
      kind: "question" | "permission" | "unverified"; position: number; text: string; announce: boolean;
    } | null): void {
      store.atomic(() => {
        requireActive();
        const slot = waitSlot(bindingId);
        const previous = store.getValue<string>(slot);
        const key = wait && address + ":wait:" + wait.kind + ":" + wait.position;
        const current = key && deliveryKey("session", key);
        if (current) observedWaits.set(bindingId, current);
        else observedWaits.delete(bindingId);
        if (previous === current) return;
        if (previous) {
          const stale = pending().find(d => d.key === previous && d.bindingId === bindingId && d.kind === "send");
          if (stale && !stale.firstView && !stale.handle) store.completed(stale);
        }
        const id = key && wait?.announce ? outbox.session(key, bindingId, { text: wait.text }) : null;
        if (id || previous) store.setValue(slot, id);
      });
    },
    // The delivery worker can run before the first observation after startup.
    // Only hold an unattempted wait. Existing claims still need readback.
    sessionSendReady(d: Delivery) {
      return !!d.bindingId && (!!d.firstView || observedWaits.get(d.bindingId) === d.key ||
        store.getValue<string>(waitSlot(d.bindingId)) !== d.key);
    },
    // VK's callback address is a hint, never the target of an edit. Only the
    // current, acknowledged keyboard in this grant may supply a reusable key.
    panel: (key: string, context: SessionContext, view: View, floor = 0) => store.atomic(() => {
      requireActive();
      const { receipt: r, callback } = context;
      if (!r.bindingId || r.provider !== provider || !context.current()) throw Error("Inactive session panel");
      const stateKey = screenKey(r.bindingId);
      const current = store.getValue<Screen>(stateKey);
      const reuse = current && callback && callback.cmid > floor && screenAction(current, r, callback.action, callback.cmid);
      const id = reuse ? current.key : deliveryKey("session", key);
      store.enqueueApplication(provider, access, id, view, { kind: "panel", bindingId: r.bindingId, reuse: !!reuse });
      const at = now();
      store.setValue(queuedKey(id), at);
      store.setValue(stateKey, { key: id, source: context.key, scope: scope(r), until: at + 30 * 60_000 } satisfies Screen);
      return id;
    }),
    currentPanel(d: Delivery) {
      if (!d.bindingId || !owns(d.key)) return false;
      // Reconcile an earlier claimed send even after another command. Its
      // receipt cannot change the current screen or authorize an edit.
      if (d.firstView && !d.handle) return true;
      const current = store.getValue<Screen>(screenKey(d.bindingId));
      if (current?.key !== d.key) return false;
      const source = store.currentInputReceipt(current.source);
      return !!source && source.senderId === access.ownerId && source.provider === provider &&
        source.peerId === d.peerId && source.bindingId === d.bindingId && scope(source) === current.scope;
    },
    panelButtons(context: SessionContext, cmid: number) {
      const r = context.receipt;
      if (!r.bindingId || !Number.isSafeInteger(cmid) || cmid <= 0 || !context.current()) return;
      const current = store.getValue<Screen>(screenKey(r.bindingId));
      if (current) return screenButtons(current, r, cmid);
    },
    permitsButton(context: SessionContext, token: string) {
      const r = context.receipt;
      if (!r.bindingId || r.provider !== provider) return false;
      const current = store.getValue<Screen>(screenKey(r.bindingId));
      // Old immutable keyboards retain their own one-shot native proofs.
      return !current || screenAction(current, r, token, context.callback?.cmid);
    },
    deliveryState: (bindingId: string) => {
      const state = store.taskDeliveryState(bindingId, provider);
      return { ...state, since: state.first && store.getValue<number>(queuedKey(state.first.key)) };
    },
    marker: (key: string, peerId: number, text: string) =>
      store.enqueueApplication(provider, access, deliveryKey("marker", key), { text, silent: true }, { kind: "marker", peerId }),
    handle: (id: string) => owns(id) ? store.deliveryHandle(id) : null,
    denial: (d: Delivery) => owns(d.key) ? store.readbackDenial(d, access)?.nonce : undefined,
    // A retry permits a read of the claimed message only. Never change its
    // first view, random_id or audience. Consult the original VK envelope.
    resumeReadback(input: BridgeInput, d: Delivery, nonce: string) {
      return store.atomic(() => {
        const id = JSON.stringify([input.peerId, input.eventId]);
        return !!managerCommand && active() && managerInput(id) && !!d.firstView &&
          store.currentApplicationDelivery(d, provider) &&
          permitReadback(store, access, input, managerCommand, { delivery: d, nonce });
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
    declineInactive(input: BridgeInput) {
      const key = JSON.stringify([input.peerId, input.eventId]);
      const receipt = inputReceipt(key);
      if (active() && receipt?.provider === provider && store.reportInactive(input, key, access))
        return receipt.operationId;
      return undefined;
    },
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
