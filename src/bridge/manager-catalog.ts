import type { ApplicationStore } from "./application-store.js";
import type { BridgeInput, Delivery, HealthCheckResult, OwnerAccess, View } from "./contracts.js";
import { readbackHealth, readbackNotice } from "./delivery-readback.js";
import { typedButton } from "./contracts.js";
import { managerControl, standaloneManagerInput, type ManagerControl, type ManagerRequest } from "./manager-buttons.js";
import { sameProjectLabel, type CatalogEntry, type sessionCatalog } from "./session-catalog.js";

export interface CatalogSession {
  readonly code: string;
  readonly destination: string;
  readonly offersCreation: boolean;
  allowed(): boolean;
  card(includeStatus: boolean): CatalogEntry;
  availableAction(action: ManagerControl): boolean;
}

type Picker = ReturnType<typeof sessionCatalog>;

interface Directory<Route extends CatalogSession> {
  readonly picker: Picker;
  readonly sessions: readonly Route[];
  dispatch(route: Route, input: BridgeInput, key: string, request: ManagerRequest): Promise<void>;
  destination(token: string): string | undefined;
  accepts(delivery: Delivery): boolean;
}

/** One private catalog per registration. Neither ordering nor a newly unique
 * entry may redirect a command that named a specific destination. */
export class ManagerCatalog<Route extends CatalogSession = CatalogSession> {
  private readonly codes = new Map<string, Route>();
  private readonly destinations = new Map<string, Route>();
  private readonly listPrefix: string;

  constructor(private readonly access: OwnerAccess, private readonly store: ApplicationStore,
    private readonly directory: Directory<Route>) {
    this.listPrefix = directory.picker.controls.prefix + "-private:list:";
    for (const route of directory.sessions) {
      if (!/^[0-9a-f]{16}$/u.test(route.code) || !route.destination ||
          this.codes.has(route.code) || this.destinations.has(route.destination))
        throw Error("Ambiguous catalog selection");
      this.codes.set(route.code, route);
      this.destinations.set(route.destination, route);
    }
  }

  private visible(creating = false) {
    return this.directory.sessions.filter(s => s.allowed() && (!creating || s.offersCreation));
  }

  sessionLink(code: string) {
    const entries = this.visible().map(s => s.card(false));
    const entry = entries.find(e => e.code === code);
    return entry && this.directory.picker.sessionLink(entry, entries);
  }

  creationCommand(code: string) {
    const entries = this.visible(true).map(s => s.card(false));
    const entry = entries.find(e => e.code === code);
    return entry && this.directory.picker.creationCommand(entry, entries);
  }

  private listKey(entries: readonly CatalogSession[], creating = false) {
    return this.listPrefix + (creating ? "new:" : "") + entries.map(s => s.code).sort().join(",") + ":";
  }

  currentList(key: string) {
    const creating = key.startsWith(this.store.outbox.ownerKey(this.listPrefix + "new:"));
    return (!creating || !!this.directory.picker.controls.newSession) &&
      key.startsWith(this.store.outbox.ownerKey(this.listKey(this.visible(creating), creating)));
  }

  currentSession(code: string) { return !!this.codes.get(code)?.allowed(); }

  currentCard(code: string, view: View) {
    if (!this.currentSession(code)) return false;
    // A parent's grant can outlive a child linked from a queued preview.
    return view.buttons?.every(({ action }) => {
      const target = this.directory.picker.selection("", action);
      return target?.kind !== "session" || this.currentSession(target.code);
    }) ?? true;
  }

  private control(action: string) {
    const destination = this.directory.destination(action);
    const route = destination && this.destinations.get(destination);
    return route && route.allowed() ? route : undefined;
  }

  // A queued command must still name the same session. A still-visible
  // session alone says nothing about a one-shot action or creation grant.
  permits(route: Route, request: ManagerRequest) {
    if (request.kind === "control")
      return this.control(request.token) === route && route.availableAction(request);
    return route.allowed() && (request.kind !== "create" || route.offersCreation);
  }

  availableAction(input: BridgeInput, action: string) {
    if (input.peerId !== this.access.ownerId || input.senderId !== this.access.ownerId || !standaloneManagerInput(input)) return false;
    const { picker } = this.directory;
    const create = picker.creation("", action);
    if (create?.code) return this.visible(true).some(s => s.code === create.code);
    const target = picker.selection("", action);
    if (target?.kind === "home") return true;
    if (target?.kind === "session") return this.currentSession(target.code);
    if (target) return !!picker.navigate(this.visible(target.kind === "new-page").map(s => s.card(false)), target).buttons?.length;
    return this.control(action)?.availableAction(managerControl({ ...input, action }, this.access)) ?? false;
  }

  private denials() {
    return this.store.outbox.pending().flatMap(delivery => {
      if (!delivery.firstView || !this.directory.accepts(delivery)) return [];
      const nonce = this.store.outbox.denial(delivery);
      return nonce ? [{ nonce, delivery }] : [];
    });
  }

  notice() {
    return readbackNotice(this.directory.picker.controls.command, this.denials()[0]);
  }

  health(current: HealthCheckResult): HealthCheckResult {
    return readbackHealth(this.directory.picker.controls.command, this.denials().length, current);
  }

  private finish(input: BridgeInput, key: string, view: View, options: { verify?: string; renderedFor?: string; creating?: boolean } = {}) {
    const { command } = this.directory.picker.controls;
    this.store.atomic(() => {
      if (!this.store.claimInput(key)) return;
      if (this.store.currentInput(input)) {
        const { verify, renderedFor } = options;
        if (verify) {
          const matches = this.denials().filter(item => item.nonce === verify);
          if (matches.length === 1 && this.store.outbox.resumeReadback(input, matches[0]!.delivery, verify))
            view = { text: "Сверка квитанции разрешена. Сообщение не отправляется заново. Состояние — " + command + "." };
        }
        // Do not tag a rendered card with grants that changed during rendering.
        const current = this.listKey(this.visible(options.creating), options.creating);
        if (renderedFor && current !== renderedFor) view = { text: "Список подключений изменился. Открой " + command + "." };
        this.store.outbox.owner(current + key, view);
      }
      this.store.finishInput(key);
    });
    return Promise.resolve();
  }

  handle(input: BridgeInput, key: string): Promise<void> {
    if (input.peerId !== this.access.ownerId || input.senderId !== this.access.ownerId ||
        key !== JSON.stringify([input.peerId, input.eventId]) || this.store.inputReceipt(key)?.provider !== "unbound")
      throw Error("Invalid private manager input");
    const { picker, sessions } = this.directory;
    const { name, command } = picker.controls;
    const action = input.action ?? typedButton(input.text);
    if (!standaloneManagerInput(input))
      return this.finish(input, key, { text: "Отправь " + command + " отдельным сообщением." });
    const create = picker.creation(input.text, action);
    let target = picker.selection(input.text, action, () => this.visible().map(s => s.card(false)));
    if (create) {
      const matches = this.visible(true).filter(s => create.code ? s.code === create.code
        : !create.label || sameProjectLabel(s.card(false), create.label));
      if (matches.length === 1) return this.directory.dispatch(matches[0]!, input, key, { kind: "create" });
      if (!matches.length)
        return this.finish(input, key, { text: "Создание сессии " + name + " для этого проекта недоступно." });
      target = { kind: "new-page", page: 1 };
    }
    const verify = action === undefined && picker.verify(input.text);
    if (verify) return this.finish(input, key, { text: "Сверка недоступна. Открой " + command + "." }, { verify });
    if (target?.kind === "session") {
      const selected = this.codes.get(target.code);
      if (selected?.allowed()) return this.directory.dispatch(selected, input, key, { kind: "home" });
    } else if (action && !target) {
      const selected = this.control(action);
      if (selected) return this.directory.dispatch(selected, input, key, managerControl({ ...input, action }, this.access));
    } else if (target?.kind === "home" && sessions.length === 1 && sessions[0]!.allowed()) {
      return this.directory.dispatch(sessions[0]!, input, key, { kind: "home" });
    } else if (target) {
      const creating = target.kind === "new-page";
      const entries = this.visible(creating);
      const renderedFor = this.listKey(entries, creating);
      const view = picker.navigate(entries.map(s => s.card(true)), target);
      return this.finish(input, key, { ...view, text: this.notice() + view.text }, { renderedFor, creating });
    }
    return this.finish(input, key, { text: "Выбор недоступен. Открой " + command + " и выбери нужный пункт кнопкой." });
  }
}
