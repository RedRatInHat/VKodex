import type { Database } from "better-sqlite3";
import { applicationStore, type ApplicationStore } from "./application-store.js";
import type { BridgeChat, BridgeInput, Button, Delivery, HealthCheckResult, HistoryAddress, OwnerAccess } from "./contracts.js";
import type { BridgeStore } from "./store.js";
import type { ApplicationInputState, InputReceipt, InputSource } from "./input-route.js";
import { assertApplicationKey } from "./application-schema.js";
import { catalogButton, catalogRequest, validCatalog, type CatalogControls } from "./session-catalog.js";
import { sessionCommands } from "./session-controls.js";
import { checkSessionAudience, type MembershipIssue } from "./session-audience.js";
import { sessionFileReader } from "./session-files.js";

const managerCommands = new Set(["/apps", "/button", "/buttons", "/start", "/health", "/load", "/pc", "/list",
  "/sources", "/projects", "/attach", "/resume", "/detach", "/new", "/cancel", "/rename-vk"]);

// Give factories the reads needed for admission and input preparation.
// Only the gateway can issue a write or decide how to recover its receipt.
export interface ApplicationChat extends Pick<BridgeChat, "pilotFloor"> {
  readonly readFiles?: ReturnType<typeof sessionFileReader>;
  checkAudience?(peer: number): Promise<void>;
  readonly checkedDelivery: boolean;
  readonly markerVerification: boolean;
}

export function applicationChat(chat: BridgeChat, access: OwnerAccess, store?: ApplicationStore, now = Date.now): ApplicationChat {
  return {
    get checkedDelivery() { return !!chat.sendChecked && !!chat.findSent; },
    get markerVerification() { return !!chat.verifyPilotMarker; },
    ...(chat.pilotMembers && { checkAudience: (peer: number) => checkSessionAudience(chat, access, peer) }),
    ...(chat.pilotFloor && { pilotFloor: (peer: number) => chat.pilotFloor!(peer) }),
    ...(store && chat.pilotFiles && chat.pilotMembers && { readFiles: sessionFileReader(chat, access, store, now) }),
  };
}

export interface ApplicationContext {
  readonly access: OwnerAccess;
  readonly store: ApplicationStore;
  readonly chat: ApplicationChat;
  readonly now: () => number;
}

export interface ManagerEntry {
  readonly hint: string;
  readonly help: string;
}

export type DeliveryScope = { kind: "owner" } | ({
  current(conversationMessageId?: number): boolean;
  audienceChecked?(issue?: MembershipIssue): void;
} & ({ kind: "session" } | { kind: "marker"; verified(): void; failed(): void }));

export interface ApplicationConnection {
  handle(input: BridgeInput, receiptId: string): Promise<void>;
  readonly inputState?: InputSource;
  /** Omit for live-only connections. Rotate on revoke/regrant. No I/O or new subscription. */
  historyRevision?(address: HistoryAddress): string | undefined;
  availableAction(input: BridgeInput, action: string): boolean;
  accepts(delivery: Delivery): boolean;
  deliveryLane(delivery: Delivery): string;
  deliveryScope(delivery: Delivery): DeliveryScope;
  tick(): void;
  invalidate(source?: string): void;
  stop(): Promise<void>;
}

/** Optional protocol-specific state. The binding and inbox are always owned
 * by the bridge. Disabled adapters may still need to settle existing work. */
export interface ApplicationJournal {
  recover(): void;
  inputState?(target: HistoryAddress, preparing: boolean): ApplicationInputState & { address?: string };
  historyRevision?(target: HistoryAddress): string | undefined;
  declineInactive?(input: BridgeInput, receipt: InputReceipt, access: OwnerAccess): boolean;
}

export interface StoredApplication {
  readonly key: string;
  readonly storage?: {
    readonly enabled: boolean;
    open(db: Database, store: BridgeStore): ApplicationJournal | undefined;
  };
}

export interface ApplicationRegistration extends StoredApplication {
  /** Reserve command and callback addresses even while the client is unavailable. */
  readonly catalog?: CatalogControls;
  readonly manager?: ManagerEntry;
  readonly unavailable: string;
  /** Native notifications belong to this registration, never to another adapter. */
  onChange?(wake: (source?: string) => void): void;
  /** Release resources acquired before start, even if start failed. */
  close?(): void | Promise<void>;
  start(context: ApplicationContext): {
    readonly connection?: ApplicationConnection;
    health(): HealthCheckResult | undefined;
  };
}

type Started = ReturnType<ApplicationRegistration["start"]>;
type Route = { kind: "native" } | { kind: "denied" } | { kind: "declined"; reason?: string } |
  { kind: "connected"; key: string; managerAction?: string };

export class ApplicationRegistry {
  private readonly ownerId: number | undefined;
  private readonly active = new Map<string, { app: Started; currentInput: ApplicationStore["currentInput"] }>();
  private readonly registrations: readonly ApplicationRegistration[];
  private readonly addresses = new Map<string, ApplicationRegistration>();
  private readonly failures = new Set<string>();
  private readonly releaseInputs = new Map<string, () => void>();
  private readonly managerInputs = new Map<string, string>();
  private readonly shutdowns = new Map<string, Promise<void>>();
  private closing?: Promise<void>;

  constructor(options?: Omit<ApplicationContext, "chat" | "store"> & { readonly store: BridgeStore; readonly chat: BridgeChat; readonly applications: readonly ApplicationRegistration[] }) {
    this.ownerId = options?.access.ownerId;
    this.registrations = options ? [...options.applications] : [];
    if (!options) return;
    // Validate the entire manifest before a factory can register a subscription.
    const keys = new Set<string>();
    for (const app of this.registrations) {
      assertApplicationKey(app.key);
      if (keys.has(app.key)) this.failures.add(app.key);
      keys.add(app.key);
      const catalog = app.catalog;
      if (!catalog) {
        if (app.manager) this.failures.add(app.key);
        continue;
      }
      if (!validCatalog(catalog) || managerCommands.has(catalog.command) || sessionCommands.has(catalog.command)
          || ["suggest-show", "suggest-send"].includes(catalog.prefix)) {
        this.failures.add(app.key);
        continue;
      }
      for (const address of [catalog.command, catalog.prefix]) {
        const previous = this.addresses.get(address);
        if (previous) { this.failures.add(previous.key); this.failures.add(app.key); }
        this.addresses.set(address, app);
      }
    }
    for (const app of this.registrations) {
      if (this.failures.has(app.key)) { void this.disconnect(app.key); continue; }
      try {
        const { store, chat, now } = options;
        const access = Object.freeze({ ownerId: options.access.ownerId, groupId: options.access.groupId });
        const scoped = applicationStore(store, app.key, access,
          () => !this.closing && !this.failures.has(app.key) && app.storage?.enabled !== false,
          id => this.managerInputs.get(id) === app.key, app.catalog?.command, now);
        const { currentInput } = scoped;
        const started = app.start({ access, store: scoped, now, chat: applicationChat(chat, access, scoped, now) });
        this.active.set(app.key, { app: started, currentInput });
        if (started.connection && app.storage?.enabled === false) throw Error("Inactive application");
        if (started.connection?.inputState) {
          const release = store.registerInputSource(app.key, address => {
            try { return this.connection(app.key)?.inputState?.(address); }
            catch { void this.disconnect(app.key); return undefined; }
          });
          this.releaseInputs.set(app.key, release);
        }
        if (started.connection) app.onChange?.(source => this.invalidate(app.key, source));
      }
      catch { this.failures.add(app.key); void this.disconnect(app.key); }
    }
  }

  connection(key: string): ApplicationConnection | undefined {
    return this.closing || this.failures.has(key) ? undefined : this.active.get(key)?.app.connection;
  }

  historyRevision(provider: string, address: HistoryAddress): string | undefined {
    try {
      const revision = this.connection(provider)?.historyRevision?.(address);
      return typeof revision === "string" && revision.length ? revision : undefined;
    } catch {
      void this.disconnect(provider);
      return undefined;
    }
  }

  get entries(): readonly (ManagerEntry & { key: string; button: Button })[] {
    return this.registrations.flatMap(app => app.manager && app.catalog && !this.closing && !this.failures.has(app.key)
      ? [{ ...app.manager, key: app.key, button: catalogButton(app.catalog) }] : []);
  }

  route(input: BridgeInput, manager: boolean, provider: string | undefined): Route {
    // Undefined is the pre-journal Codex schema. Only the private manager may
    // select another application, and never over a stored task address.
    if (provider !== undefined && provider !== "unbound") {
      if (provider === "codex") return { kind: "native" };
      // Registered sessions have no member grants yet. Settle unauthorized
      // events in the inbox without forwarding content or calling recovery.
      if (this.ownerId !== undefined && input.senderId !== this.ownerId) return { kind: "denied" };
      const connection = this.connection(provider);
      return connection && !manager ? { kind: "connected", key: provider } : { kind: "declined" };
    }
    if (!manager) return { kind: "native" };
    if (this.ownerId !== undefined && (input.peerId !== this.ownerId || input.senderId !== this.ownerId))
      return { kind: "declined" };
    const request = catalogRequest(input.text, input.action);
    if (!request) return { kind: "native" };
    const app = this.addresses.get(request.prefix ?? request.command);
    if (!app || (request.create?.alias && !app.catalog?.newSession)) return { kind: "native" };
    if (this.failures.has(app.key)) return { kind: "declined" };
    if (!this.connection(app.key)) return { kind: "declined", reason: app.unavailable };
    return request.action && input.action === undefined
      ? { kind: "connected", key: app.key, managerAction: request.action } : { kind: "connected", key: app.key };
  }

  // The private manager has no persistent application binding. Only lend its
  // receipt to the selected handler, never during route or capability checks.
  async dispatch(route: Extract<Route, { kind: "connected" }>, input: BridgeInput, id: string) {
    const connection = this.connection(route.key);
    const manager = input.peerId === this.ownerId;
    if (!connection || input.senderId !== this.ownerId || id !== JSON.stringify([input.peerId, input.eventId]) ||
        this.managerInputs.has(id) || (!manager && route.managerAction)) throw Error("Invalid application dispatch");
    if (manager) {
      const selected = this.route(input, true, "unbound");
      if (selected.kind !== "connected" || selected.key !== route.key || selected.managerAction !== route.managerAction)
        throw Error("Stale manager selection");
      this.managerInputs.set(id, route.key);
    }
    try {
      if (!this.active.get(route.key)?.currentInput(input)) throw Error("Stale application dispatch");
      await connection.handle(route.managerAction ? { ...input, action: route.managerAction } : input, id);
    } finally { if (manager) this.managerInputs.delete(id); }
  }

  availableAction(input: BridgeInput, action: string, issuer?: string): boolean {
    if (this.closing || input.peerId !== this.ownerId || input.senderId !== this.ownerId) return false;
    const prefix = catalogRequest("", action)?.prefix;
    const app = prefix && this.addresses.get(prefix);
    if (!app || this.failures.has(app.key) || (issuer !== undefined && issuer !== app.key)) return false;
    if (app.manager && catalogButton(app.catalog!).action === action) return true;
    // /buttons is a reply. Check the standalone /button it would advertise.
    const { peerId, senderId, eventId } = input;
    try { return !!this.connection(app.key)?.availableAction({ peerId, senderId, eventId, text: "", action }, action); }
    catch { void this.disconnect(app.key); return false; }
  }

  health(): HealthCheckResult[] {
    const checks: HealthCheckResult[] = [];
    for (const [key, { app }] of this.active) {
      if (this.failures.has(key)) continue;
      try {
        const check = app.health();
        if (check) checks.push(check);
      } catch {
        checks.push({ name: key, state: "failed", detail: "Не удалось проверить подключение." });
      }
    }
    for (const name of this.failures)
      checks.push({ name, state: "failed", detail: "Ошибка регистрации или работы подключения. Отправка остановлена." });
    return checks;
  }

  tick(): void {
    for (const key of this.active.keys()) {
      try { this.connection(key)?.tick(); } catch { void this.disconnect(key); }
    }
  }

  invalidate(key: string, source?: string): void {
    try { this.connection(key)?.invalidate(source); } catch { void this.disconnect(key); }
  }

  // Retire a failed adapter synchronously. Its cleanup may finish later and
  // must not prevent the rest of the bridge from draining during shutdown.
  disconnect(key: string): Promise<void> {
    const app = this.active.get(key)?.app;
    const previous = this.shutdowns.get(key);
    if (previous) return previous;
    const registrations = this.registrations.filter(item => item.key === key);
    if (!registrations.length) return Promise.resolve();
    if (!this.closing) this.failures.add(key);
    this.releaseInputs.get(key)?.();
    this.releaseInputs.delete(key);
    const stopped = Promise.resolve().then(async () => {
      try { await app?.connection?.stop(); } catch { this.failures.add(key); }
      for (const registration of registrations) {
        try { await registration.close?.(); } catch { this.failures.add(key); }
      }
    });
    this.shutdowns.set(key, stopped);
    return stopped;
  }

  stop(): Promise<void> {
    return this.closing ??= Promise.resolve().then(async () => {
      await Promise.all(this.registrations.map(app => this.disconnect(app.key)));
    });
  }
}
