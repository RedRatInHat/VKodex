import type { ApplicationConnection, DeliveryScope } from "./applications.js";
import type { ApplicationStore } from "./application-store.js";
import type { BridgeInput, Delivery, HealthCheckResult, HistoryAddress, OwnerAccess, View } from "./contracts.js";
import { isTaskMenuRequest } from "./contracts.js";
import { dispatchSessionInput, sessionContext, type SessionContext, type SessionTask } from "./session-input.js";
import type { sessionFileReader } from "./session-files.js";
import type { ManagerRequest } from "./manager-buttons.js";
import { ManagerCatalog, type CatalogSession } from "./manager-catalog.js";
import { membershipIssues, type MembershipIssue } from "./session-audience.js";
import { taskDeliveryLine } from "./interactive-view.js";
import type { sessionCatalog, SessionLink } from "./session-catalog.js";

// Foreground requests and observations share one sequence per session.
// A notification during a read makes another read due, not concurrent.
export class SessionLane {
  private tail = Promise.resolve();
  private nextCheck = 0;
  private checking = false;
  private changes = 0;

  get revision() { return this.changes; }
  invalidate() { this.nextCheck = 0; this.changes++; }
  idle() { return this.tail; }

  run(job: () => Promise<void>) {
    const work = this.tail.then(job);
    this.tail = work.catch(() => {});
    return work;
  }

  poll(now: number, sync: () => Promise<void>) {
    if (this.checking || (now < this.nextCheck && this.nextCheck - now <= 10_000)) return false;
    this.checking = true;
    this.nextCheck = now + 10_000;
    void this.run(sync).catch(() => {}).finally(() => { this.checking = false; });
    return true;
  }
}

export interface SessionEndpoint extends CatalogSession {
  readonly peerId: number;
  readonly source: string;
  readonly lane: SessionLane;
  manage(context: SessionContext, request: ManagerRequest): Promise<void>;
  session(context: SessionContext): SessionTask | undefined;
  /** A native journal can retain the delivery key and ordering fence of older receipts. */
  panelKey?(context: SessionContext): string;
  failed?(context: SessionContext, error: unknown): void;
  exchanging(): boolean;
  inactiveReason?(menu: boolean): string;
  /** An unfinished pairing may still require cleanup after access expires. */
  readonly pairingPending?: boolean;
  ownsDelivery(delivery: Delivery, cmid?: number): boolean;
  markerFailed?(key: string): void;
  sync(): Promise<void>;
  stop(): Promise<void>;
  health(): HealthCheckResult;
}

export interface ManagerNotices {
  notice(): string;
  sessionLink(code: string): SessionLink | undefined;
  creationCommand(code: string): string | undefined;
  owner(code: string, key: string, view: View): void;
  deliveryStatus(bindingId: string): { detail: string; ok: boolean };
}

interface DirectoryOptions<Route> {
  readonly picker: ReturnType<typeof sessionCatalog>;
  readonly files?: ReturnType<typeof sessionFileReader> | undefined;
  readonly inactive: readonly [string, ...string[]];
  destination(token: string): string | undefined;
  sessions(notices: ManagerNotices): readonly Route[];
}

/** A registration owns one private catalog and one dispatcher, independent of
 * the number of native sessions. VK writes always stay in DeliveryWorker. */
export class SessionDirectory<Route extends SessionEndpoint> implements ApplicationConnection {
  private readonly routes: readonly Route[];
  private readonly manager: ManagerCatalog<Route>;
  private readonly peers = new Map<number, Route>();
  private readonly held = new Map<number, { id: number; reason: MembershipIssue }>();
  private readonly privatePrefix: string;
  private readonly notices: ManagerNotices;
  private nextRoute = 0;
  private stopped = false;

  constructor(private readonly access: OwnerAccess, private readonly store: ApplicationStore,
    private readonly options: DirectoryOptions<Route>, private readonly now: () => number = Date.now) {
    this.privatePrefix = options.picker.controls.prefix + "-private:";
    this.notices = {
      notice: () => this.manager.notice(),
      sessionLink: code => this.manager.sessionLink(code),
      creationCommand: code => this.manager.creationCommand(code),
      deliveryStatus: id => this.deliveryStatus(id),
      owner: (code, key, view) => store.outbox.owner(this.privatePrefix + code + ":" + key, view),
    };
    this.routes = options.sessions(this.notices);
    for (const route of this.routes) {
      if (!Number.isSafeInteger(route.peerId) || route.peerId <= 2_000_000_000 || this.peers.has(route.peerId))
        throw Error("Invalid or duplicate session peer");
      this.peers.set(route.peerId, route);
    }
    this.manager = new ManagerCatalog(access, store, {
      picker: options.picker, sessions: this.routes, destination: options.destination, accepts: d => this.accepts(d),
      dispatch: (route, input, key, request) => this.dispatch(route, input, key, request),
    });
  }

  protected route(peerId: number) { return this.peers.get(peerId); }

  historyRevision(address: HistoryAddress) {
    return this.stopped ? undefined : this.store.applicationJournal(this.store.provider)?.historyRevision?.(address);
  }

  availableAction(input: BridgeInput, action: string) {
    return !this.stopped && this.manager.availableAction(input, action);
  }

  private inactive(input: BridgeInput, reason = this.options.inactive[0]) {
    if (!this.options.inactive.includes(reason)) return;
    const id = this.store.declineInactive(input);
    if (id) this.notices.owner("inactive", this.access.groupId + ":" + id, { text: reason });
  }

  async handle(input: BridgeInput, key: string) {
    if (this.stopped || input.senderId !== this.access.ownerId ||
        key !== JSON.stringify([input.peerId, input.eventId])) throw Error("Invalid application input");
    if (input.peerId === this.access.ownerId) return this.manager.handle(input, key);
    const receipt = this.store.inputReceipt(key);
    if (receipt?.provider !== this.store.provider || receipt.peerId !== input.peerId)
      throw Error("Invalid session receipt");
    const route = this.route(input.peerId);
    if (route) return this.dispatch(route, input, key);
    this.store.atomic(() => {
      if (!this.store.claimInput(key)) return;
      this.inactive(input);
      this.store.finishInput(key);
    });
  }

  private dispatch(route: Route, input: BridgeInput, key: string, manager?: ManagerRequest) {
    return route.lane.run(async () => {
      const receipt = this.store.inputReceipt(key);
      if (this.stopped || !receipt || !!manager !== (receipt.provider === "unbound")) return;
      if (!this.store.atomic(() => {
        if (!this.store.claimInput(key)) return false;
        if (receipt.provider === this.store.provider) this.store.markInputPreparing([key]);
        return true;
      })) return;
      try {
        if (!this.store.currentInput(input)) return;
        // Authorization may change while this command waits behind a read.
        // An enabled catalog entry still allows private reconnect commands.
        const allowed = route.allowed();
        if (receipt.provider === this.store.provider && (!allowed || receipt.inactive || !route.exchanging())) {
          return this.inactive(input, allowed ? route.inactiveReason?.(isTaskMenuRequest(input)) : undefined);
        }
        if (!allowed) return;
        const context = sessionContext(input, key, receipt, () =>
          !this.stopped && this.store.currentInput(input) && (manager ? this.manager.permits(route, manager) : route.exchanging()));
        try {
          if (manager) {
            if (!this.manager.permits(route, manager)) return this.notices.owner(route.code, key, {
              text: "Действие недоступно. Проверь " + this.options.picker.controls.command + ".",
            });
            return await route.manage(context, manager);
          }
          const session: SessionContext = {
            ...context,
            presentPanel: (view, floor) => this.store.atomic(() => this.store.outbox.panel(
              route.panelKey?.(context) ?? "panel:" + receipt.operationId, context, view, floor)),
            permitsButton: action => this.store.outbox.permitsButton(context, action),
            panelButtons: cmid => this.store.outbox.panelButtons(context, cmid),
          };
          const task = route.session(session);
          if (!task) return this.inactive(input);
          await dispatchSessionInput(input, session, task, this.options.files);
        } catch (error) {
          if (!route.failed) throw error;
          route.failed(context, error);
          if (receipt.provider === this.store.provider && !route.allowed()) this.inactive(input);
        }
      } finally {
        // Never make a write retryable if an adapter exits without a result.
        if (!this.store.inputSettled(key)) this.store.finishInput(key, this.store.inputState(key) === "sending");
      }
    });
  }

  deliveryLane(d: Delivery): string {
    if (d.bindingId) return d.bindingId;
    // Keep the late result behind its original warning. Other owner
    // commands must still get through when the warning lost its ACK.
    const address = this.store.outbox.address(d.key);
    if (address?.kind === "owner" && address.key.startsWith(this.privatePrefix)) {
      const alert = /^([0-9a-f]{16}:[0-9a-f-]{36}):(?:unknown|late)$/u.exec(address.key.slice(this.privatePrefix.length));
      if (alert) return this.store.outbox.ownerKey(this.privatePrefix + alert[1]);
    }
    return d.key;
  }

  accepts(d: Delivery): boolean {
    if (this.stopped) return false;
    const address = this.store.outbox.address(d.key);
    if (!address) return false;
    if (d.kind === "activity" || d.kind === "panel")
      return address.kind === "session" && !!d.bindingId && !!this.route(d.peerId)?.exchanging();
    if (d.kind !== "send" || d.revision !== 1) return false;
    if (address.kind === "marker") {
      const route = this.route(d.peerId);
      return d.bindingId === null && !!route?.markerFailed && route.ownsDelivery(d);
    }
    if (address.kind === "session") return this.store.outbox.sessionSendReady(d) && !!this.route(d.peerId)?.exchanging();
    if (d.peerId !== this.access.ownerId || d.bindingId !== null || !address.key.startsWith(this.privatePrefix)) return false;
    const suffix = address.key.slice(this.privatePrefix.length);
    if (suffix.startsWith("inactive:" + this.access.groupId + ":"))
      return this.options.inactive.includes(d.view.text) && Object.keys(d.view).length === 1;
    if (suffix.startsWith("list:")) return this.manager.currentList(d.key);
    return this.manager.currentCard(suffix.split(":", 1)[0]!, d.view);
  }

  deliveryScope(d: Delivery): DeliveryScope {
    const address = this.store.outbox.address(d.key);
    if (!address) throw Error("Foreign delivery");
    if (address.kind === "owner") return { kind: "owner" };
    const route = this.route(d.peerId);
    if (!route) throw Error("Missing session destination");
    const audience = {
      current: (cmid?: number) => (d.kind !== "panel" || this.store.outbox.currentPanel(d)) && route.ownsDelivery(d, cmid),
      audienceChecked: (reason?: MembershipIssue) => {
        if (d.bindingId === null) return;
        if (reason) this.held.set(d.peerId, { id: d.id, reason });
        else if (this.held.get(d.peerId)?.id === d.id) this.held.delete(d.peerId);
      },
    };
    if (address.kind === "session") return { kind: "session", ...audience };
    return { kind: "marker", ...audience, verified: () => route.lane.invalidate(), failed: () => route.markerFailed!(d.key) };
  }

  private deliveryStatus(bindingId: string) {
    const delivery = this.store.outbox.deliveryState(bindingId);
    const { first, since, unconfirmed } = delivery;
    const now = this.now();
    const age = since != null && Number.isSafeInteger(since) && since <= now ? now - since : undefined;
    // A successful native observation cannot clear a held VK write.
    const current = first && this.held.get(first.peerId);
    const hold = current && current.id === first?.id ? current : undefined;
    const waiting = first?.kind === "panel" ? "Ожидание обновления меню" : first?.kind === "delete" ? "Ожидание удаления" : "Ожидание доставки";
    const detail = (hold ? "Доставка приостановлена — " + membershipIssues[hold.reason] + ". " : "") +
      taskDeliveryLine(delivery) +
      (first ? " " + waiting + " — " + (age === undefined ? "неизвестно" : Math.floor(age / 1000) + " с") + "." : "");
    return { detail, ok: !unconfirmed && !hold && (!first || (age !== undefined && age < 30_000)) };
  }

  private async observe(route: Route) {
    if (!this.stopped && (route.exchanging() || route.pairingPending)) await route.sync();
  }

  async sync() {
    if (!this.stopped) await Promise.all(this.routes.map(route => route.lane.run(() => this.observe(route))));
  }

  invalidate(source?: string) {
    if (!this.stopped) for (const route of this.routes) if (!source || route.source === source) route.lane.invalidate();
  }

  tick() {
    if (this.stopped) return;
    for (let n = 0; n < this.routes.length; n++) {
      const route = this.routes[this.nextRoute]!;
      this.nextRoute = (this.nextRoute + 1) % this.routes.length;
      if ((route.exchanging() || route.pairingPending) && route.lane.poll(this.now(), () => this.observe(route))) break;
    }
  }

  async stop() {
    this.stopped = true;
    await Promise.all(this.routes.map(async route => {
      try { await route.stop(); } finally { await route.lane.idle(); }
    }));
  }

  health(): HealthCheckResult {
    const checks = this.routes.map(route => ({ code: route.code, ...route.health() }));
    return this.manager.health(checks.length === 1 ? { name: this.store.provider, state: checks[0]!.state, detail: checks[0]!.detail }
      : { name: this.store.provider, state: checks.some(item => item.state === "failed") ? "failed" :
        checks.every(item => item.state === "ok") ? "ok" : "degraded",
        detail: checks.map(item => item.code + " · " + item.detail).join("\n") });
  }
}
