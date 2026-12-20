import type { ApplicationStore } from "./application-store.js";
import type { BridgeInput, Delivery, HealthCheckResult, OwnerAccess, View } from "./contracts.js";
import { typedButton } from "./contracts.js";
import { managerControl, standaloneManagerInput, type ManagerControl, type ManagerRequest } from "./manager-buttons.js";
import type { CatalogEntry, sessionCatalog } from "./session-catalog.js";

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

  private visible() { return this.directory.sessions.filter(s => s.allowed()); }

  private listKey(entries: readonly CatalogSession[]) {
    return this.listPrefix + entries.map(s => s.code).sort().join(",") + ":";
  }

  currentList(key: string) {
    return key.startsWith(this.store.outbox.ownerKey(this.listKey(this.visible())));
  }

  currentSession(code: string) { return !!this.codes.get(code)?.allowed(); }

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
    const target = picker.selection("", action);
    if (target?.kind === "home") return true;
    if (target?.kind === "session") return this.currentSession(target.code);
    if (target) return !!picker.navigate(this.visible().map(s => s.card(false)), target).buttons?.length;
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
    const entry = this.denials()[0];
    if (!entry) return "";
    const where = entry.delivery.bindingId ? "в беседе " + entry.delivery.peerId : "в личном менеджере";
    return "VK запретил сверку доставки " + where + " (код 15). Повторной отправки не будет. " +
      "После восстановления доступа проверь квитанцию командой\n" +
      this.directory.picker.controls.command + " verify " + entry.nonce + "\n\n";
  }

  health(current: HealthCheckResult): HealthCheckResult {
    const denied = this.denials().length;
    if (!denied) return current;
    return { ...current, state: current.state === "failed" ? "failed" : "degraded",
      detail: "VK запретил сверку доставки (код 15). Остановлено проверок — " + denied +
        ". После восстановления доступа открой " + this.directory.picker.controls.command +
        " в личном менеджере. " + current.detail };
  }

  private finish(input: BridgeInput, key: string, view: View, options: { verify?: string; renderedFor?: string } = {}) {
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
        const current = this.listKey(this.visible());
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
    if (create) {
      const entries = this.visible().filter(s => s.offersCreation);
      const selected = create.code ? entries.find(s => s.code === create.code) : entries.length === 1 ? entries[0] : undefined;
      if (selected) return this.directory.dispatch(selected, input, key, { kind: "create" });
      return this.finish(input, key, { text: !create.code && entries.length > 1
        ? "Выбери проект в " + command + " и нажми «Новая сессия»."
        : "Создание сессии " + name + " для этого проекта недоступно." });
    }
    const verify = action === undefined && picker.verify(input.text);
    if (verify) return this.finish(input, key, { text: "Сверка недоступна. Открой " + command + "." }, { verify });
    const target = picker.selection(input.text, action);
    if (target?.kind === "session") {
      const selected = this.codes.get(target.code);
      if (selected?.allowed()) return this.directory.dispatch(selected, input, key, { kind: "home" });
    } else if (action && !target) {
      const selected = this.control(action);
      if (selected) return this.directory.dispatch(selected, input, key, managerControl({ ...input, action }, this.access));
    } else if (target?.kind === "home" && sessions.length === 1 && sessions[0]!.allowed()) {
      return this.directory.dispatch(sessions[0]!, input, key, { kind: "home" });
    } else if (target) {
      const entries = this.visible();
      const view = picker.navigate(entries.map(s => s.card(true)), target);
      return this.finish(input, key, { ...view, text: this.notice() + view.text }, { renderedFor: this.listKey(entries) });
    }
    return this.finish(input, key, { text: "Выбор недоступен. Открой " + command + "." });
  }
}
