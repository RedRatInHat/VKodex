import type { Database } from "better-sqlite3";
import { randomUUID } from "node:crypto";
import type { BridgeInput, HistoryAddress } from "./contracts.js";
import type { BridgeStore } from "./store.js";

export function messagePosition(eventId: string): number {
  return Number(/^message:(\d+)$/u.exec(eventId)?.[1]);
}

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

// Called inside the original provider migration transaction. In particular,
// never recalculate a saved destination from today's peer or permissions.
export function installInputRoutes(db: Database) {
  db.exec("CREATE TABLE bridge_input_routes (inbox_id TEXT PRIMARY KEY REFERENCES bridge_inbox(id), receipt TEXT NOT NULL);");
  db.prepare("INSERT INTO bridge_input_routes(inbox_id,receipt) " +
    "SELECT i.id,v.value FROM bridge_values v JOIN bridge_inbox i ON i.id=substr(v.key, ?) WHERE v.key GLOB ?")
    .run(pendingRoutePrefix.length + 1, pendingRoutePrefix + "*");
  db.prepare("DELETE FROM bridge_values WHERE key GLOB ?").run(pendingRoutePrefix + "*");
}

export interface ApplicationInputState {
  readonly revision: number;
  readonly permissionRevision?: number;
  readonly window?: string;
  readonly blocked?: boolean;
  readonly inactive?: true;
  readonly connection?: string | null;
  readonly fileLimit?: number;
}

/** Local reads only. The application cannot choose the provider, peer, sender,
 * operation id or observation time. Verification never prepares attachments. */
export type InputSource = (target: HistoryAddress) => ApplicationInputState | undefined;
type Source = (target: HistoryAddress, preparing: boolean) => (ApplicationInputState & { address?: string }) | undefined;
type Destination = { route: InputRoute; state?: ApplicationInputState };

export class InputJournal {
  private readonly sources = new Map<string, Source>();

  constructor(private readonly db: Database,
    private readonly store: Pick<BridgeStore, "streamGeneration" | "bindingRepeaterRoute" | "getValue" | "setValue">,
    readonly durable: boolean) {}

  register(provider: string, source: Source) {
    if (provider === "codex" || provider === "unbound" || this.sources.has(provider))
      throw Error("Duplicate or reserved input source");
    this.sources.set(provider, source);
    return () => { if (this.sources.get(provider) === source) this.sources.delete(provider); };
  }

  private destination(peerId: number, preparing: boolean): Destination {
    const row = this.db.prepare("SELECT id,host_id,source_id,thread_id,attached," + (this.durable ? "provider" : "'codex' AS provider") +
      " FROM bridge_bindings WHERE peer_id=?").get(peerId) as {
      id: string; provider: string; host_id: string; source_id: string; thread_id: string; attached: number;
    } | undefined;
    if (!row) return { route: { provider: "unbound", bindingId: null, revision: 0, address: "" } };
    const { provider, id } = row;
    if (provider === "codex") return { route: {
      provider, bindingId: id, revision: this.store.streamGeneration(id),
      address: JSON.stringify([row.host_id, row.source_id, row.thread_id, this.store.bindingRepeaterRoute(id)]),
      ...(!row.attached ? { detached: true } : {}),
    } };
    const target = { id, peerId, sourceId: row.source_id, threadId: row.thread_id };
    const state = row.host_id === "@" + provider && row.attached === 0 ? this.sources.get(provider)?.(target, preparing) : undefined;
    if (!state || !Number.isSafeInteger(state.revision) || state.revision < 0 ||
        (state.connection != null && (typeof state.connection !== "string" || !state.connection.trim())) ||
        (state.window !== undefined && (typeof state.window !== "string" || !state.window)) ||
        (state.permissionRevision !== undefined && (!Number.isSafeInteger(state.permissionRevision) || state.permissionRevision < 1))) {
      // Reserve a missing application's address. No later registration can
      // make this receipt dispatchable, even after a restart.
      return { route: { provider, bindingId: id, revision: -1, address: "" }, state: { revision: -1, inactive: true } };
    }
    return { route: { provider, bindingId: id, revision: state.revision,
      address: state.address ?? JSON.stringify([row.host_id, row.source_id, row.thread_id]),
      ...(state.permissionRevision !== undefined ? { permissionRevision: state.permissionRevision } : {}),
      ...(state.window !== undefined ? { window: state.window } : {}) }, state };
  }

  prepare(input: InputIdentity, now: number): IngressReceipt {
    const { route, state } = this.destination(input.peerId, true);
    const sent = state ? input.vkSentAtMs : undefined;
    const at = sent === undefined ? now : Number.isSafeInteger(sent) && sent > 0 ? Math.min(sent, now) : 0;
    const blocked = !!state?.inactive || !!state?.blocked;
    const limit = state?.fileLimit ?? 0;
    const receipt: InputReceipt = { ...route, ...(state?.inactive ? { inactive: true } : {}),
      ...(state?.connection === undefined ? {} : { connection: state.connection }), blocked,
      peerId: input.peerId, senderId: input.senderId, at, operationId: randomUUID() };
    return { eventId: input.eventId, receipt, ...(state
      ? { deferredFileLimit: !blocked && state.connection !== null && Number.isSafeInteger(limit) && limit > 0 ? limit : 0 } : {}) };
  }

  current(input: BridgeInput) {
    return matchesInputRoute(input, this.destination(input.peerId, false).route, key => this.read(key));
  }

  currentReceipt(receipt: InputReceipt) {
    return sameInputRoute(receipt, this.destination(receipt.peerId, false).route);
  }

  save(key: string, receipt: InputReceipt) {
    if (this.durable) this.db.prepare("INSERT INTO bridge_input_routes(inbox_id,receipt) VALUES (?,?)").run(key, JSON.stringify(receipt));
    else this.store.setValue(pendingRoutePrefix + key, receipt);
  }

  read(key: string): InputReceipt | null {
    if (!this.durable) return this.store.getValue<InputReceipt>(pendingRoutePrefix + key);
    const value = this.db.prepare("SELECT receipt FROM bridge_input_routes WHERE inbox_id=?").pluck().get(key);
    return typeof value === "string" ? JSON.parse(value) as InputReceipt : null;
  }
}

function sameInputRoute(r: InputReceipt, current: InputRoute) {
  return Number.isSafeInteger(current.revision) && current.revision >= 0 && r.provider === current.provider &&
    r.bindingId === current.bindingId && r.revision === current.revision && r.address === current.address &&
    r.permissionRevision === current.permissionRevision && r.window === current.window && r.detached === current.detached;
}

export function matchesInputRoute(input: BridgeInput, current: InputRoute, receipt: (key: string) => InputReceipt | null) {
  const events = input.mergedEventIds ?? [input.eventId];
  return events.length > 0 && events.every(event => {
    const r = receipt(JSON.stringify([input.peerId, event]));
    return !!r && r.peerId === input.peerId && r.senderId === input.senderId && sameInputRoute(r, current);
  });
}
