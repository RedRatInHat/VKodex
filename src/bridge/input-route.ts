import type { Database } from "better-sqlite3";
import type { BridgeInput } from "./contracts.js";
import type { BridgeStore } from "./store.js";

export type InputRoute = {
  provider: string;
  bindingId: string | null;
  revision: number;
  permissionRevision?: number;
  address: string;
  window?: string;
  detached?: true;
};
export type InputReceipt = InputRoute & {
  peerId: number; senderId: number; at: number; operationId: string;
  blocked: boolean; inactive?: true; connection?: string | null;
};

/** Local transport metadata, separate from the user-controlled VK payload.
 * The gateway only needs the file limit and passes the receipt back unchanged. */
export interface IngressReceipt {
  readonly eventId: string;
  readonly receipt: Readonly<InputReceipt>;
  /** Absent for regular uploads. Zero rejects files without resolving any URLs. */
  readonly deferredFileLimit?: number;
}
export type InputIdentity = Pick<BridgeInput, "eventId" | "senderId" | "peerId" | "vkSentAtMs">;

// Keep the original Codex-only schema loadable by older binaries. While an
// input can still be replayed its receipt lives in the existing key store.
// The first provider migration moves these same bytes to bridge_input_routes.
export const pendingRoutePrefix = "pending-input-route:";

export function inputRoute(db: Database, store: Pick<BridgeStore, "streamGeneration" | "bindingRepeaterRoute">,
  peer: number, describe?: (provider: string, bindingId: string) => InputRoute | undefined): InputRoute {
  const row = db.prepare("SELECT id,host_id,source_id,thread_id,attached," + (describe ? "provider" : "'codex' AS provider") +
    " FROM bridge_bindings WHERE peer_id=?").get(peer) as {
    id: string; provider: string; host_id: string; source_id: string; thread_id: string; attached: number;
  } | undefined;
  if (!row) return { provider: "unbound", bindingId: null, revision: 0, address: "" };
  const specific = describe?.(row.provider, row.id);
  if (specific) return specific;
  return { provider: row.provider, bindingId: row.id, revision: store.streamGeneration(row.id),
    address: JSON.stringify([row.host_id, row.source_id, row.thread_id, store.bindingRepeaterRoute(row.id)]),
    ...(row.provider === "codex" && !row.attached ? { detached: true } : {}) };
}

export function matchesInputRoute(input: BridgeInput, current: InputRoute, receipt: (key: string) => InputReceipt | null) {
  if (!Number.isSafeInteger(current.revision) || current.revision < 0) return false;
  const events = input.mergedEventIds ?? [input.eventId];
  return events.length > 0 && events.every(event => {
    const r = receipt(JSON.stringify([input.peerId, event]));
    return !!r && r.peerId === input.peerId && r.senderId === input.senderId && r.provider === current.provider &&
      r.bindingId === current.bindingId && r.revision === current.revision && r.address === current.address &&
      r.permissionRevision === current.permissionRevision && r.window === current.window && r.detached === current.detached;
  });
}
