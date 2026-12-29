import { randomUUID } from "node:crypto";
import { matchesModelPin } from "./access.js";
import { createdScope, hasInputCapabilities, projectAllows } from "./capabilities.js";
import { membershipIssues, MembershipUnavailable } from "../bridge/session-audience.js";
import { SessionDirectory, SessionLane, type ManagerNotices } from "../bridge/session-directory.js";
import type { ManagerControl, ManagerRequest } from "../bridge/manager-buttons.js";
import { sessionManager, type SessionManagerState, type SessionDecision as Decision,
  type SessionDecisionReceipt as Action } from "../bridge/session-manager.js";
import { publishSessionEvents } from "../bridge/session-events.js";
import type { SessionPage } from "../bridge/session-keyboard.js";
import { nextMessageModels, type ModelChoice } from "../bridge/session-next-model.js";
import { dispatchOperation } from "../bridge/session-operation.js";
import { isDesktopWait, type DesktopWait } from "./interaction.js";
import { taskMenu } from "./task-controls.js";
import { checkCatalog, entryCode, ownerFeatures, picker, projectLabel, sessionEntry } from "./catalog.js";
import { creationTitle } from "./creation.js";
import { CreationJournal, type CreationRecord } from "./creation-journal.js";
import { isDeepStrictEqual } from "node:util";
import type { ApplicationChat } from "../bridge/applications.js";
import type { Delivery, HealthCheckResult, OwnerAccess, View } from "../bridge/contracts.js";
import type { PromptInspection, SessionContext, SessionOperationRequest, SessionReceipt, SessionTask } from "../bridge/session-input.js";
import type { SessionInputFacts } from "../bridge/session-panel.js";
import type { ApplicationStore } from "../bridge/application-store.js";
import { openCodeJournal, type CompactAttempt, type Destination, type OpenCodeBinding, type OpenCodeJournal, type Operation, type Renewal } from "./journal.js";
import { firstUnanswered, HistoryGap, prepareText, sessionHistoryLimit, textInputSchema, withFiles, type SessionBoundary, type SessionSnapshot, type SessionTarget } from "./session.js";
import { encodeFile, fileBytes, fileCount } from "./attachments.js";
import type { PilotClient } from "./pilot-client.js";
import type { OwnerText } from "./pilot.js";
import type { ConnectionControl } from "./connection-control.js";
import { protectedText } from "../lib/text.js";
import { modelGrant } from "./models.js";

const dispatchExpired = "Срок отправки истёк. Запрос не отправлен.";
const choiceChanged = "Выбор модели устарел. Запрос не отправлен. Сначала выбери модель через /model.";
const waitingForChoice = "Доставка подтверждения выбора модели ещё не проверена. Запрос не отправлен. Дождись ответа или выбери модель через /model.";

type Link = Pick<PilotClient, "epoch" | "attach" | "read" | "submit" | "close"> & Partial<Pick<PilotClient, "compact" | "connectedAt" | "createSession">>;
export interface OpenCodePilot {
  readonly peerId: number; readonly source: string; readonly target: SessionTarget;
  readonly renewal?: Renewal & { readonly textWindow?: string };
  readonly ownerText?: OwnerText;
  readonly creation?: CreationRecord;
  readonly projectParent?: { source: string; peerId: number; sessionID: string };
  readonly control?: ConnectionControl;
  readonly conflicting?: () => boolean;
  readonly connection: () => Link | undefined;
  readonly authorized?: () => boolean;
  readonly permitsInput?: (text: string) => boolean;
  readonly permitsOutput?: (text: string) => boolean;
}
type CompactButton = { bindingId: string; generation: number; epoch: string; after: string; until: number };
function deliveryKey(b: OpenCodeBinding, key: string) {
  return ["oc", b.id, b.revision, key].join(":");
}

type Controls = ReturnType<typeof sessionManager>;
class ChatBoundaryUnavailable extends Error {}
const offlinePilot = "Нет связи с плагином OpenCode. Подключение не выполнено. После восстановления связи открой /opencode.";
const checkingMarker = "Сверка служебной отметки VK занимает до 90 секунд. Состояние подключения — /opencode.";
const awaitingRenewal = "Срок прежнего доступа завершён. Подтверди новый допуск в личном менеджере через /opencode.";
const disconnected = "Подключение OpenCode отключено владельцем. Сессия и история сохранены.";
const conflicting = "Конфликт подключений OpenCode. Закрой лишний экземпляр проекта, затем отключи и снова подключи сессию в /opencode.";
function reservationNotice(reserved: "codex" | "application") {
  const name = reserved === "codex" ? "Codex" : "другому приложению";
  return "Эта беседа уже привязана к " + name + ". Для OpenCode нужна свободная беседа. Прежняя связь сохранена.";
}
const desktopAction = {
  question: "агент задал вопрос. Ответь в OpenCode Desktop",
  permission: "инструмент запросил разрешение. Проверь запрос в OpenCode Desktop",
  unverified: "после переподключения неизвестно, ждёт ли инструмент разрешения. Проверь его в OpenCode Desktop",
};
function waitingNotice(kind: keyof typeof desktopAction) {
  return "OpenCode — " + desktopAction[kind] + ". Запрос из VK не отправлен и не поставлен в очередь.";
}
type Status = {
  at: number;
  confirmed?: number;
  issue?: "history" | "ambiguous";
  state: SessionSnapshot["status"] | "offline" | "permissions" | "checking";
  awaiting?: { id: string; idleSince?: number };
};

const unavailable = "OpenCode сейчас недоступен. Запрос не отправлен.";
const notAdmitted = "При обработке сообщения подключение OpenCode было недоступно. Запрос не отправлен.";

// One dedicated owner-only peer per pilot. All SDK operations (including
// event-driven resync) share a lane, independent of every Codex conversation.
class SessionRoute {
  readonly code: string;
  private readonly journal: OpenCodeJournal;
  readonly destination: string;
  private readonly permissionRevision: number | undefined;
  readonly lane = new SessionLane();
  get peerId() { return this.pilot.peerId; }
  get source() { return this.pilot.source; }
  get pairingPending() { return !!this.pairing; }
  private attached?: Link;
  private pairing?: { key: string; text: string; client: Link; boundary: SessionBoundary; until: number; failed?: true };
  private stopped = false;
  private membershipIssue: keyof typeof membershipIssues = "audience";
  private readonly observedEpochs = new Set<string>();

  constructor(private readonly access: OwnerAccess, private readonly store: ApplicationStore, private readonly chat: ApplicationChat,
    readonly pilot: OpenCodePilot, private readonly notices: ManagerNotices, private readonly controls: Controls,
    private readonly created: ReadonlyMap<string, SessionRoute>,
    private readonly now: () => number = Date.now) {
    const journal = openCodeJournal(store);
    if (!journal?.enabled || !chat.checkAudience || !chat.pilotFloor || !chat.checkedDelivery ||
      !Number.isSafeInteger(pilot.peerId) || pilot.peerId <= 2_000_000_000) throw Error("OpenCode prerequisites unavailable");
    this.journal = journal;
    // The catalog is fixed for the lifetime of this connection. A changed
    // permission record requires a fresh, independently approved route.
    let binding: OpenCodeBinding | undefined;
    try { binding = this.journal.byPeer(pilot.peerId); }
    catch { /* A damaged optional peer must not prevent loading its neighbours. */ }
    this.permissionRevision = binding?.permissionRevision;
    this.code = entryCode(pilot, access, binding);
    this.destination = JSON.stringify([pilot.source, pilot.target, pilot.peerId, access.ownerId, access.groupId,
      ...ownerFeatures(pilot),
      ...(this.permissionRevision ? ["permissions", this.permissionRevision] : []),
      ...(pilot.renewal ? ["window", pilot.renewal.tag] : [])]);
  }

  allowed() {
    const scope = this.pilot.ownerText;
    const matches = !scope || (scope.peerId === this.pilot.peerId && scope.source === this.pilot.source &&
      scope.ownerId === this.access.ownerId && scope.groupId === this.access.groupId);
    try {
      if (matches && !this.stopped && this.pilot.authorized?.() !== false) {
        const { creation, target } = this.pilot;
        if (!creation || (scope && this.pilot.control && !this.pilot.renewal && createdScope(scope, creation.ticket.id) &&
            new CreationJournal(this.store, this.access, target).confirms(creation, target.sessionID))) return true;
      }
    } catch { /* Unavailable permission is a denial. */ }
    if (this.pairing) this.markerFailed(this.pairing.key);
    return false;
  }

  matches(b: Destination) {
    return ("permissionRevision" in b ? b.permissionRevision : undefined) === this.permissionRevision &&
      b.peerId === this.pilot.peerId && b.owner === this.access.ownerId && b.group === this.access.groupId &&
      b.source === this.pilot.source && !!b.ownerText === !!this.pilot.ownerText &&
      !!b.files === !!this.pilot.ownerText?.files &&
      !!b.compact === !!this.pilot.ownerText?.compact && matchesModelPin(b, this.pilot.ownerText?.models) &&
      isDeepStrictEqual(b.target, this.pilot.target);
  }

  exchanging() {
    try { return this.allowed() && !this.pilot.conflicting?.() && (this.pilot.control?.state().enabled ?? true); }
    catch { return false; }
  }

  inputConnection() {
    if (!this.pilot.control) return undefined;
    return this.exchanging() ? this.pilot.connection()?.epoch ?? null : null;
  }

  get offersCreation() { return !!this.pilot.ownerText?.createSession; }

  card(includeStatus: boolean) {
    return sessionEntry({ pilot: this.pilot, code: this.code, ...(includeStatus && { status: this.catalogStatus() }) });
  }

  private binding() {
    const b = this.journal.byPeer(this.pilot.peerId);
    const grant = this.pilot.renewal;
    if ((b && !this.matches(b)) || (grant && b?.id !== grant.bindingId)) throw Error("Different OpenCode destination");
    if (b && !this.active(b) && (!grant || (this.journal.window(b)?.tag ?? null) !== grant.previous))
      throw Error("Wrong OpenCode window");
    return b;
  }

  // The private manager is available during review. Observation, public
  // delivery, recovery and fresh input require the same committed window.
  active(b: Destination) {
    const grant = this.pilot.renewal;
    if (!("id" in b)) return !grant;
    if (grant && grant.bindingId !== b.id) return false;
    const binding = b as OpenCodeBinding;
    if (this.store.getValue("oc-creation:" + binding.id) !== (this.pilot.creation?.ticket.id ?? null)) return false;
    const { window, legacyTextCount } = this.journal.admission(binding);
    if (window?.tag === grant?.tag) return true;
    // Only the explicit, journalled transition from a text-only session
    // permits this window. Revocation still requires the original catalog.
    return !!(window && grant?.textWindow === window.tag && binding.permissionRevision &&
      legacyTextCount && this.pilot.ownerText?.models && this.matches(binding));
  }

  private async members() {
    await this.chat.checkAudience!(this.pilot.peerId);
    if (!this.allowed()) throw new MembershipUnavailable("audience");
  }

  private manager(key: string, text: string, state?: SessionManagerState) {
    const view = state ? this.controls.view(text, state, this.destination, this.pilot.control?.state().revision) : { text };
    this.notices.owner(this.code, key, view);
  }

  private queue(b: OpenCodeBinding, key: string, view: View, parent?: string) {
    const id = deliveryKey(b, key);
    this.store.atomic(() => {
      this.store.outbox.session(id, b.id, view);
      if (parent) this.store.setValue("oc-parent:" + id, parent);
    });
  }

  // Report the oldest unmatched VK input. Tool steps, manual turns and
  // idle status alone cannot confirm its result.
  private awaiting(b: OpenCodeBinding, snap: SessionSnapshot, at: number, prior?: Status): Status["awaiting"] {
    const id = firstUnanswered(this.journal.recordedIds(b.id), snap);
    if (!id) return;
    if (snap.status !== "idle") return { id };
    const since = prior?.awaiting?.id === id ? prior.awaiting.idleSince : undefined;
    return { id, idleSince: since !== undefined && since <= at ? since : at };
  }

  private status(b: OpenCodeBinding, state: Status["state"], issue?: Status["issue"], snap?: SessionSnapshot) {
    const key = "oc-state:" + b.id;
    const at = this.now();
    const previous = this.store.getValue<Status>(key);
    const verified = state === "idle" || state === "busy" || state === "retry" || state === "compacting" ||
      isDesktopWait(state);
    const confirmed = verified ? at : previous?.confirmed;
    // Only a successful observation of the original checkpoint clears a gap.
    const current = verified ? issue : issue ?? previous?.issue;
    // A lost link is not a result. Preserve the unresolved parent, but never
    // count disconnected time towards confirmation of an idle session.
    const awaiting = snap ? this.awaiting(b, snap, at, previous ?? undefined) :
      previous?.awaiting && { id: previous.awaiting.id };
    this.store.setValue(key, { at, state, ...(awaiting ? { awaiting } : {}), ...(current ? { issue: current } : {}),
      ...(confirmed !== undefined ? { confirmed } : {}) } satisfies Status);
    if (b.ownerText && this.exchanging() && this.active(b)) {
      // A menu/preflight read may be immediately superseded by an action
      // refusal. Start the animation only on a poll or a post-submit read.
      if (state === "busy" || state === "compacting") return;
      const status = isDesktopWait(state) ? "waiting"
        : state === "offline" || state === "permissions" ? "unavailable"
        : state === "idle" && !current && !awaiting ? "idle" : "checking";
      this.store.outbox.activity(this.activityAddress(b), b.id, status);
    }
  }

  private activityAddress(b: OpenCodeBinding) {
    return deliveryKey(b, "activity:" + (b.permissionRevision ?? 0) + ":" + (this.journal.window(b)?.tag ?? "initial"));
  }

  private lost(b: OpenCodeBinding, error: unknown) {
    if (error instanceof HistoryGap) return this.status(b, "checking", "history");
    if (error instanceof MembershipUnavailable) this.membershipIssue = error.reason;
    this.status(b, error instanceof MembershipUnavailable ? "permissions" : "offline");
  }

  private report(b: OpenCodeBinding): string {
    const { status, report } = this.summary(b);
    return "OpenCode · " + status + "\n" + report;
  }

  private currentStatus(b: OpenCodeBinding) {
    const last = this.store.getValue<Status>("oc-state:" + b.id);
    const now = this.now();
    const link = this.pilot.connection();
    const fresh = last && now >= last.at && now - last.at < 30_000;
    const state = fresh && last.state === "permissions" ? "permissions" : !link ? "offline" :
      fresh && link === this.attached ? last.state : "checking";
    const text = { ...desktopAction, idle: "агент свободен", busy: "агент работает", retry: "агент ждёт повторного подключения",
      compacting: "идёт сжатие контекста, ввод приостановлен",
      offline: "связь с приложением потеряна" + (this.pilot.control ? ", жду автоматического подключения" : ""),
      permissions: membershipIssues[this.membershipIssue], checking: "проверяется связь" };
    return { state, text, last, fresh, link };
  }

  private readyToBind() {
    const link = this.pilot.connection();
    return !this.pairing && !!link && !this.observedEpochs.has(link.epoch);
  }

  // The chooser must be cheap even if a plugin isn't answering. Use only
  // local state and apply the full permission and freshness checks on use.
  private catalogStatus() {
    try {
      const reserved = this.store.peerReserved(this.pilot.peerId);
      if (reserved) return reserved === "codex" ? "беседа занята Codex" : "беседа занята другим приложением";
      const b = this.binding();
      if (this.pairing) return "проверяется отметка VK";
      if (this.pilot.conflicting?.()) return "конфликт подключений";
      if (b && this.pilot.control && !this.pilot.control.state().enabled) return "отключено владельцем";
      if (b && !this.active(b)) return "нужно подтвердить новый допуск";
      if (!b) return this.readyToBind() ? "плагин на связи · подключить" : "нет связи с плагином";
      if (this.blocking(b) || this.journal.compaction(b.id)) return "требуется сверка · открыть карточку";
      const { state, text, last } = this.currentStatus(b);
      if (last?.issue) return "требуется сверка · /status";
      return text[state] + " · /status";
    } catch { return "назначение требует проверки"; }
  }

  private summary(b: OpenCodeBinding, current = this.currentStatus(b)) {
    const { state, text, last, fresh, link } = current;
    const unknown = this.blocking(b);
    const compact = this.journal.compaction(b.id);
    const delivery = this.notices.deliveryStatus(b.id);
    const waiting = !unknown && last && !last.issue && fresh && !!link && link === this.attached && last.awaiting;
    // Count time only up to the latest successful read. A stale timer cannot
    // by itself promote an unobserved idle transition to a missing result.
    const missing = waiting && waiting.idleSince !== undefined && last.at - waiting.idleSince >= 30_000;
    const ok = (state === "idle" || state === "busy" || state === "question" || state === "permission") &&
      !missing && !last?.issue && !compact && !unknown && delivery.ok;
    const issue = last?.issue === "history" ? "Историю нужно сверить. Ввод приостановлен. " :
      last?.issue === "ambiguous" ? "Результат требует сверки. Ввод приостановлен. " : "";
    const recording = waiting ? "Сообщение из VK записано в OpenCode. " +
      (missing ? "Итог не сопоставлен. Сверка продолжается, запрос не повторялся. " : "") : "";
    const notes = [
      issue.trim(), recording.trim(),
      compact && "Жду подтверждения сжатия. Ввод приостановлен. Сверка в /opencode.",
      unknown && "Запись запроса требует сверки. Открой /opencode в личном менеджере.",
      delivery.detail,
      last?.confirmed !== undefined && "Последнее подтверждение — " + new Date(last.confirmed).toLocaleString("ru-RU") + ".",
    ].filter(Boolean);
    const detail = "OpenCode — " + text[state] + ". " + notes.join(" ");
    const health = { name: "opencode", state: ok ? "ok" : "degraded", detail } satisfies HealthCheckResult;
    // A responsive VK gateway does not establish the state of the native agent.
    const connection = state === "offline" ? "Связь с OpenCode Desktop потеряна." +
      (this.pilot.control ? " Жду автоматического подключения." : "")
      : state === "checking" || state === "permissions" ? "Связь с OpenCode Desktop не подтверждена."
      : "OpenCode Desktop подключён.";
    const status = state === "offline" || state === "checking" || state === "permissions"
      ? "состояние агента неизвестно" : text[state];
    if (state === "permissions") notes.unshift(text[state]);
    return { health, status, report: [connection, ...notes].join("\n"), delivery: delivery.detail,
      held: !!(unknown || compact || last?.issue || state === "unverified") };
  }

  private blocking(b: OpenCodeBinding) {
    return this.journal.pending(b.id).find(op => op.state !== "abandoned_unresolved");
  }

  private async chatBoundary() {
    const floor = await this.chat.pilotFloor!(this.pilot.peerId).catch(() => 0);
    if (floor === "hidden" && this.chat.markerVerification) return floor;
    if (typeof floor !== "number") throw new ChatBoundaryUnavailable();
    if (!Number.isSafeInteger(floor) || floor < 1) throw new ChatBoundaryUnavailable();
    return floor;
  }

  private async bind(action: string, until: number) {
    const b = this.binding(), grant = this.pilot.renewal;
    if ((b && (!grant || this.active(b))) || this.store.peerReserved(this.pilot.peerId)) throw Error("Bound peer");
    const prior = b && grant ? this.journal.checkRenewal(b, grant) : undefined;
    await this.members();
    const floor = await this.chatBoundary();
    const client = this.pilot.connection();
    if (!client || this.observedEpochs.has(client.epoch)) throw Error("Missing paired plugin");
    this.observedEpochs.add(client.epoch);
    try {
      const boundary = await client.attach(prior, undefined, b && this.journal.admission(b).legacyTextCount);
      if (!!boundary.created !== !!this.pilot.creation) throw new HistoryGap("Unconfirmed origin");
      if (prior && !isDeepStrictEqual(boundary, prior)) throw new HistoryGap("Changed checkpoint");
      await this.members();
      if (floor !== await this.chatBoundary()) throw new ChatBoundaryUnavailable();
      // Last async operation, after VK. Do not let Desktop input during
      // audience/cursor checks become the first publication of a new grant.
      if (prior || boundary.created) await this.confirmIdle(client, boundary);
      if (client !== this.pilot.connection() || !this.allowed() || this.now() >= until ||
          this.binding()?.id !== b?.id || this.store.peerReserved(this.pilot.peerId)) throw Error("Changed pilot");
      if (floor === "hidden") {
        // No subscription or address is granted by a zero counter. The
        // ordinary worker sends one neutral, non-replayable service marker.
        const key = "oc:pair:" + this.code + ":" + randomUUID();
        const text = "Проверка подключения OpenCode · " + randomUUID().slice(0, 12) + "\nДо подтверждения запросы не принимаются. Через 90 секунд проверь /opencode в личном менеджере.";
        this.store.atomic(() => {
          this.store.setValue(action, null);
          this.store.outbox.marker(key, this.pilot.peerId, text);
        });
        this.pairing = { key, text, client, boundary, until: Math.min(until, this.now() + 90_000) };
        return;
      }
      this.activate(client, boundary, floor);
    } catch (e) { client.close(); throw e; }
  }

  // Discovery verified the signed parent pin. Re-read effective permissions
  // inside the bind transaction, after the last asynchronous VK/SDK checks.
  private checkProjectGrant() {
    const { projectParent: parent, target, ownerText: scope } = this.pilot;
    if (!scope || !hasInputCapabilities(scope)) return;
    const b = parent && this.journal.byPeer(parent.peerId);
    if (!parent || !b?.ownerText || b.source !== parent.source || b.owner !== this.access.ownerId ||
        b.group !== this.access.groupId || parent.sessionID === target.sessionID ||
        !isDeepStrictEqual(b.target, { ...target, sessionID: parent.sessionID }) || !projectAllows(b, scope))
      throw Error("Changed project permission");
  }

  private activate(client: Link, boundary: SessionBoundary, floor: number) {
    this.store.atomic(() => {
      if (this.pilot.renewal) {
        const b = this.binding();
        if (!b || !this.allowed() || client !== this.pilot.connection()) throw Error("Changed pilot");
        this.journal.renew(b, this.pilot.renewal, floor);
        // Keep the session's actual model and the durable ordering fence.
        // A one-use VK choice and its buttons belong to the previous window.
        if (b.models) this.models(b).reset();
        this.status(b, "idle");
        this.queue(b, "resume:" + this.pilot.renewal.tag, { text: "Доступ OpenCode возобновлён. Принимаются только новые сообщения." +
          (b.models ? " Разовый выбор модели сброшен. Для смены модели отправь /model." : "") });
        return;
      }
      if (this.pilot.creation && (!this.allowed() || !boundary.created || boundary.ids.length || boundary.observed.length))
        throw new HistoryGap("Changed creation receipt");
      if (this.pilot.creation) this.checkProjectGrant();
      const b = this.journal.bind({ owner: this.access.ownerId, group: this.access.groupId, source: this.pilot.source,
        target: this.pilot.target, peerId: this.pilot.peerId, floor, boundary,
        ...(this.pilot.ownerText ? { ownerText: true } : {}), ...(this.pilot.ownerText?.compact ? { compact: true } : {}),
        ...(this.pilot.ownerText?.files ? { files: true } : {}),
        ...(this.pilot.ownerText?.models ? { models: this.pilot.ownerText.models } : {}) });
      if (this.pilot.creation) this.store.setValue("oc-creation:" + b.id, this.pilot.creation.ticket.id);
      this.status(b, "idle");
      this.queue(b, "start", { text: "OpenCode подключён. Пересылаются новые ответы этой сессии. Состояние — /status." });
    });
    this.attached = client;
  }

  private markerCurrent(key: string) {
    const p = this.pairing;
    if (!p || p.key !== key || p.failed) return false;
    if (this.now() < p.until && p.client === this.pilot.connection() &&
        this.allowed() && !this.store.peerReserved(this.pilot.peerId)) {
      const b = this.binding();
      if (b ? this.pilot.renewal && !this.active(b) : !this.pilot.renewal) return true;
    }
    this.markerFailed(key);
    return false;
  }

  markerFailed(key: string) {
    if (this.pairing?.key === key) {
      this.pairing.failed = true;
      this.lane.invalidate();
    }
  }

  private async confirmIdle(client: Link, boundary: SessionBoundary) {
    const changes = this.lane.revision;
    const snapshot = await client.read([]);
    // Old releases could persist idle after checking only the latest input.
    const prior = this.pilot.renewal && this.binding();
    if (this.lane.revision !== changes || snapshot.status !== "idle" || snapshot.unresolved ||
        !isDeepStrictEqual(snapshot.checkpoint, boundary) || (prior && this.awaiting(prior, snapshot, this.now())))
      throw new HistoryGap("Changed checkpoint");
  }

  private async settleMarker() {
    const p = this.pairing!;
    let reason = "Не удалось подтвердить отметку VK или состояние сессии.";
    try {
      if (!this.markerCurrent(p.key)) throw new ChatBoundaryUnavailable();
      const receipt = this.store.outbox.handle(p.key);
      if (!receipt) return;
      if (receipt.peerId !== this.pilot.peerId) throw new ChatBoundaryUnavailable();
      await this.members();
      await this.confirmIdle(p.client, p.boundary);
      if (!this.pilot.renewal) await this.members();
      if (p.boundary.created) await this.confirmIdle(p.client, p.boundary);
      if (!this.markerCurrent(p.key)) throw new ChatBoundaryUnavailable();
      this.activate(p.client, p.boundary, receipt.conversationMessageId);
    } catch (error) {
      if (error instanceof MembershipUnavailable) reason = error.notice;
      this.store.outbox.retireMarker(p.key);
      p.client.close();
    }
    delete this.pairing;
    this.manager(p.key, this.attached === p.client ? "OpenCode подключён." :
      "Подключение отменено. " + reason + " Автоматического повтора не будет. Проверь /opencode.");
  }

  private decision(input: ManagerControl, b?: OpenCodeBinding) {
    const control = this.pilot.control?.state();
    const action = this.controls.resolve(input, {
      destination: this.destination,
      ...(b ? { bindingId: b.id, generation: b.revision } : {}),
      ...(control ? { controlRevision: control.revision } : {}),
    });
    if (b && this.active(b) !== (action.kind !== "bind")) throw Error("Stale OpenCode window");
    if (action.kind === "disconnect" || action.kind === "reconnect") {
      if (!b?.ownerText || !control || control.enabled !== (action.kind === "disconnect"))
        throw Error("Stale connection control");
      return { action };
    }
    if (control && !control.enabled) throw Error("OpenCode disconnected");
    if (action.kind === "new-ask" || action.kind === "new-confirm" || action.kind === "new-check") {
      if (!b || !this.creationEnabled(b) || !action.creation ||
          action.creation.epoch !== this.pilot.connection()?.epoch) throw Error("Stale creation permission");
      const last = new CreationJournal(this.store, this.access, b.target).current();
      if ((last?.ticket.id ?? null) !== action.creation.previous ||
          (action.kind === "new-check") !== (last?.result.state === "unknown")) throw Error("Superseded confirmation");
      return { action };
    }
    if (action.kind === "compact-warn" || action.kind === "compact-release") {
      const compact = b?.compact && this.journal.compaction(b.id);
      if (!compact || compact.id !== action.operation || this.now() < compact.at + 150_000) throw Error("Stale compaction");
      return { action, compact };
    }
    const op = b && this.blocking(b);
    if (action.kind !== "bind" && (!op || op.state !== "still_unknown" || op.id !== action.operation || op.revision !== action.revision))
      throw Error("Expired operation");
    return { action, op };
  }

  availableAction(action: ManagerControl) {
    try { this.decision(action, this.binding()); return true; }
    catch { return false; }
  }

  private creationEnabled(b: OpenCodeBinding) {
    return !!(b.ownerText && this.pilot.ownerText?.createSession && this.pilot.control && this.active(b) &&
      this.exchanging() && this.pilot.connection()?.createSession);
  }

  private creationState(op: CreationRecord | null, preview = false) {
    const sessionID = op && "sessionID" in op.result ? op.result.sessionID : undefined;
    const child = op && sessionID ? this.created.get(op.ticket.id) : undefined;
    const created = child && isDeepStrictEqual(child.pilot.creation, op) &&
      isDeepStrictEqual(child.pilot.target, { ...this.pilot.target, sessionID }) &&
      !this.store.peerReserved(child.peerId) && this.notices.sessionLink(child.code);
    return { epoch: this.pilot.connection()!.epoch, previous: op?.ticket.id ?? null,
      pending: op?.result.state === "unknown", preview, ...(created && { created }) };
  }

  private creationReport(op: CreationRecord, available = false) {
    const { ticket, result } = op;
    if (result.state === "refused")
      return "Создание недоступно. Проверь поддержку плагина и настройку автопубликации в OpenCode. Запрос не отправлен.";
    const name = creationTitle(ticket);
    if (!("sessionID" in result))
      return "Создание не подтверждено. Повторного запуска не будет. Проверь в OpenCode сессию «" + name + "».";
    return (result.state === "created" ? "Создана сессия «" : "В OpenCode найдена сессия «") + name + "».\n" +
      result.sessionID + (available ? "\n" :
        "\nДля подключения нужна отдельная беседа VK и локальное подтверждение владельца. После настройки открой /opencode. ") +
      "Прежняя беседа сохранена.";
  }

  private async newSession(context: SessionContext, b?: OpenCodeBinding, confirmation?: { input: ManagerControl; action: Action }) {
    const { key } = context;
    if (!b || !this.creationEnabled(b))
      return this.manager(key, "Для этого проекта создание из VK недоступно. Открой /opencode.");
    const journal = new CreationJournal(this.store, this.access, b.target);
    const last = journal.current();
    const source = this.notices.sessionLink(this.code);
    if (!source) return this.manager(key, "Выбор недоступен. Открой /opencode.");
    const project = "OpenCode · " + projectLabel(this.pilot) + "\nИсходная сессия " + source.title + "\n";
    if (!confirmation || confirmation.action.kind === "new-ask") {
      const creation = this.creationState(last, true);
      const state = { kind: "active" as const, binding: b, creation };
      if (last?.result.state === "unknown")
        return this.manager(key, project + this.creationReport(last), state);
      let text = "Создать пустую сессию в этом проекте? Модель не запустится. Привязка VK не изменится.";
      if (last && "sessionID" in last.result) {
        text += creation.created
          ? "\n\nПредыдущая сессия доступна по кнопке «Открыть созданную»."
          : "\n\nПредыдущая сессия сохранена. Для её подключения нужна отдельная беседа VK и локальное подтверждение владельца.";
      } else if (last) {
        text += "\n\nВ прошлый раз создание было недоступно. Проверь плагин и настройку автопубликации в OpenCode.";
      }
      return this.manager(key, project + text, state);
    }
    const { input, action } = confirmation;
    const check = action.kind === "new-check";
    if (!action.creation) throw Error("Missing creation proof");
    const { client } = await this.observe(b);
    this.requireLive(b, client);
    this.decision(input, this.binding());
    if (!client.createSession || !context.current()) throw Error("Stale session");
    // Reserve in a committed immediate transaction before the first IPC
    // write. A timeout, process loss or inbox replay can only lead to a read.
    const op = check ? last! : journal.reserve(action.creation.previous, context.receipt.operationId, this.now());
    let updated = op;
    try {
      const result = await client.createSession(op.ticket, check ? "check" : "create");
      this.requireLive(b, client);
      if (!check || result.state === "found") updated = journal.finish(op, result);
    } catch { /* The durable unknown receipt remains available in /opencode. */ }
    const creation = this.creationEnabled(b) ? this.creationState(updated) : undefined;
    return this.manager(key, project + this.creationReport(updated, !!creation?.created),
      creation ? { kind: "active", binding: b, creation } : undefined);
  }

  async manage(context: SessionContext, input: ManagerRequest) {
    const { key } = context;
    const reserved = this.store.peerReserved(this.pilot.peerId);
    if (reserved) return this.manager(key, reservationNotice(reserved));
    const b = this.binding();
    if (input.kind === "create") return this.newSession(context, b);
    if (input.kind === "home") {
      const session = this.notices.sessionLink(this.code);
      if (!session) return this.manager(key, "Выбор недоступен. Открой /opencode.");
      const project = projectLabel(this.pilot);
      const card = this.notices.notice() + ["OpenCode · " + project, "Сессия " + session.title, "Беседа VK " + this.pilot.peerId, ""].join("\n");
      if (this.pairing) return this.manager(key, card + checkingMarker);
      if (this.pilot.conflicting?.()) return this.manager(key, card + conflicting, b?.ownerText && this.active(b) && this.pilot.control
        ? { kind: "active", binding: b, disconnect: true } : undefined);
      if (b?.ownerText && this.active(b) && this.pilot.control && !this.pilot.control.state().enabled)
        return this.manager(key, card + disconnected + " После подключения сверю пропущенные ответы. Ввод из VK за паузу не отправится.",
          { kind: "reconnect", binding: b });
      if ((!b || !this.active(b)) && !this.readyToBind()) return this.manager(key, card + offlinePilot);
      const models = b ? b.models : this.pilot.ownerText?.models;
      const create = this.pilot.ownerText?.createSession && this.pilot.connection()?.createSession &&
        this.notices.creationCommand(this.code);
      const mode = this.pilot.ownerText
        ? "Обычный текст владельца и уточнения пойдут в эту сессию. В беседу придут новые публичные сообщения о ходе работы и итоговые ответы." +
          (this.pilot.ownerText.createSession && !create ? " Сейчас плагин не подтвердил возможность создавать сессии." : "") +
          (this.pilot.ownerText.compact ? " Разрешено также ручное сжатие контекста через /compact." : "") +
          (this.pilot.ownerText.files ? " Прямые вложения с текстом (PNG, JPEG, WebP, PDF, до 10 файлов и 1 МБ суммарно) попадут в историю OpenCode и к провайдеру модели." : "") +
          (models ? " Выбор модели через /model у провайдера " +
            models.providerID + " — " + models.ids.join(", ") + "." : "") +
          (create ? "\nДля создания пустой сессии в этом проекте отправь команду\n" + create : "")
        : "В этой беседе разрешены только контрольные сообщения.";
      if (b && !this.active(b)) return this.manager(key, card + mode +
        "\nВозобновить доступ к прежней сессии? Сообщения за паузу не отправятся. До подтверждения не пиши в беседу. Возможна проверочная отметка VK.",
        { kind: "bind", previous: b });
      if (!b) return this.manager(key, card + mode + "\nПодключить выделенную беседу? При необходимости бот пришлёт служебную отметку. Старые сообщения останутся в приложении.",
        { kind: "bind", ...(this.pilot.ownerText && { features: { models: !!this.pilot.ownerText.models,
          compact: !!this.pilot.ownerText.compact, files: !!this.pilot.ownerText.files } }) });
      const op = this.blocking(b);
      const compact = this.journal.compaction(b.id);
      return this.manager(key, card + mode + "\n" + this.report(b), {
        kind: "active", binding: b, disconnect: !!(b.ownerText && this.pilot.control),
        recovery: compact && this.now() >= compact.at + 150_000 ? { kind: "compact", op: compact }
          : op ? { kind: "delivery", op } : undefined,
        creation: this.creationEnabled(b)
          ? this.creationState(new CreationJournal(this.store, this.access, b.target).current()) : undefined,
      });
    }
    const code = input.token;
    const { action, op, compact } = this.decision(input, b);
    if (action.kind === "new-ask" || action.kind === "new-check" || action.kind === "new-confirm")
      return this.newSession(context, b, { input, action });
    if (b && (action.kind === "disconnect" || action.kind === "reconnect")) {
      const enable = action.kind === "reconnect";
      if (enable) {
        try { await this.members(); }
        catch (error) {
          if (!(error instanceof MembershipUnavailable)) throw error;
          return this.manager(key, error.notice + " Подключение осталось выключенным.");
        }
      }
      if (!context.current()) throw Error("Stale manager command");
      this.decision(input, this.binding());
      this.pilot.control!.set(action.controlRevision!, enable);
      this.attached?.close();
      delete this.attached;
      this.lane.invalidate();
      this.models(b).reset();
      return this.manager(key, enable ? "Подключение включено. Жду связи с Desktop и сверю историю. Проверка — /opencode." : disconnected);
    }
    if (b && compact) return this.reviewCompact(input, context, b, compact, action.kind);
    if (action.kind === "bind") {
      if (this.pairing) return this.manager(key, checkingMarker);
      if (!this.readyToBind()) return this.manager(key, offlinePilot);
      try { await this.bind(code, action.until); }
      catch (error) {
        if (this.pilot.renewal && error instanceof HistoryGap)
          return this.manager(key, "Не удалось подтвердить историю OpenCode, результаты запросов или границу VK. Новый допуск не включён. Нужна сверка.");
        const occupied = this.store.peerReserved(this.pilot.peerId);
        if (occupied) return this.manager(key, reservationNotice(occupied));
        if (error instanceof ChatBoundaryUnavailable)
          return this.manager(key, "Не удалось подтвердить номер последнего сообщения VK. Беседа не подключена. Проверь доступ бота и наличие сообщения в свободной беседе. Во время подключения ничего туда не отправляй.");
        if (error instanceof MembershipUnavailable)
          return this.manager(key, error.notice + (error.reason === "lookup" ? " Подключение не выполнено." :
            " Для подключения нужны только владелец и бот."));
        throw error;
      }
      // The marker's outcome gets a single private reply when it settles.
      // An interim instruction to wait must not survive an aborted attempt.
      if (!this.pairing) this.manager(key, "OpenCode подключён.");
      return;
    }
    if (!b || !op) throw Error("Missing operation");
    if (action.kind === "check") {
      await this.observe(b);
      const current = this.blocking(b);
      return this.manager(key, this.report(b), current ? { kind: "review", recovery: { kind: "delivery", op: current } } : undefined);
    }
    if (action.kind === "warn") return this.manager(key,
      "OpenCode ещё может выполнить прежний запрос. Закрыть ожидание без отмены и повторной отправки?",
      { kind: "review", recovery: { kind: "delivery", op }, confirm: true });
    this.store.atomic(() => {
      const current = this.decision(input, this.binding()).op!;
      if (action.kind === "release") {
        if (!current.until || this.now() <= current.until) throw Error("Local dispatch deadline not reached");
        this.journal.move(current, "abandoned_unresolved", { abandonedAt: this.now() });
        this.manager(key, "Ожидание закрыто. Если запись подтвердится позже, пришлю уведомление.");
      } else {
        this.journal.move(current, "still_unknown");
        this.manager(key, "Продолжаю сверку. Повторной отправки не будет.");
      }
    });
  }

  private requireLive(b: OpenCodeBinding, client: Link, receipt?: SessionReceipt) {
    const current = this.binding();
    if (!this.exchanging() || !this.active(b) || client !== this.pilot.connection() || current?.id !== b.id || current.revision !== b.revision ||
        current.permissionRevision !== b.permissionRevision || (receipt && receipt.permissionRevision !== b.permissionRevision) ||
        (receipt && this.pilot.control && receipt.connection !== client.epoch))
      throw Error("Stale pilot link");
  }

  private async observe(b: OpenCodeBinding, models = false, source: "inspect" | "stream" = "inspect") {
    await this.members();
    const client = this.pilot.connection();
    if (!client) throw Error("Offline");
    if (client !== this.attached) {
      this.attached?.close();
      delete this.attached;
      if (this.observedEpochs.has(client.epoch)) throw Error("Repeated connection");
      this.observedEpochs.add(client.epoch);
      const saved = this.journal.boundary(b.id);
      const attached = await client.attach(saved, undefined, this.journal.admission(b).legacyTextCount);
      if (!isDeepStrictEqual(attached, saved)) throw new HistoryGap("Changed checkpoint");
      this.requireLive(b, client);
      this.attached = client;
    }
    const ops = this.journal.pending(b.id);
    const snap = await client.read(ops.map(op => ({ input: op.input, abandoned: op.state === "abandoned_unresolved" })), models);
    this.requireLive(b, client);
    const confirmedOperations = new Set<string>();
    this.store.atomic(() => {
      this.journal.advance(b.id, snap.checkpoint);
      for (const op of ops) if (snap.confirmed.includes(op.input.messageID)) {
        this.journal.move(op, "recorded");
        confirmedOperations.add(op.id);
        this.store.finishInput(op.key);
        if (op.state === "abandoned_unresolved") this.manager(op.id + ":late", "OpenCode подтвердил запись ранее закрытого запроса №" + op.id.slice(0, 8) + ".");
      }
      const compact = this.journal.compaction(b.id);
      if (compact && b.compact && snap.compact) {
        const ids = [...snap.checkpoint.ids, ...snap.checkpoint.observed.map(entry => entry.id)];
        const { count, after } = compact;
        if (ids[count - 1] !== after) throw new HistoryGap("Changed compaction boundary");
        const pair = snap.compact.completed.find(p => p.marker === ids[count] && p.summary === ids[count + 1]);
        if (pair) {
          this.journal.finishCompact(compact, pair);
          confirmedOperations.add(compact.id);
          this.queue(b, compact.id + ":done", { text: "В сессии OpenCode подтверждено завершение сжатия." });
        }
      }
      this.publish(b, snap, source === "stream");
      this.status(b, snap.status, snap.unresolved ? "ambiguous" : undefined, snap);
      if (source === "stream" && b.ownerText && (snap.status === "busy" || snap.status === "compacting"))
        this.store.outbox.activity(this.activityAddress(b), b.id, "running");
    });
    return { client, snap, bindingId: b.id, confirmedOperations };
  }

  private publish(b: OpenCodeBinding, snap: SessionSnapshot, stream: boolean) {
    const window = this.journal.window(b);
    const factKey = (id: string) => "oc-fact:" + b.id + ":" + b.revision + ":" + id;
    publishSessionEvents({
      ids: snap.checkpoint.observed.slice(window?.observed ?? 0).map(x => x.id),
      requireParent: !!window,
      finals: snap.finals, progress: b.ownerText ? snap.progress : [], outcomes: snap.outcomes,
    }, {
      previous: id => this.store.getValue<string>(factKey(id)),
      record: (id, fact) => this.store.setValue(factKey(id), fact),
      conflict() { throw new HistoryGap("Changed public history"); },
      application: picker.controls.name,
      navigation: b.ownerText ? {
        prefix: picker.controls.prefix, id: b.id, revision: b.revision, window: window?.tag,
        ...(b.permissionRevision !== undefined && { permissionRevision: b.permissionRevision }),
      } : undefined,
      exact: { maxParts: 32, allow: text => !protectedText(text) },
      permitsOutput: text => this.pilot.permitsOutput?.(text) !== false,
      enqueue: (key, view, parent) => this.queue(b, key, view, parent),
      modelEvidence: (item, parent) => {
        const proofKey = "oc-model-proof:" + b.id + ":" + parent;
        const chosen = b.models && this.store.getValue<string>(proofKey);
        if (!chosen || !b.models?.ids.includes(chosen)) return;
        const confirmed = item.verifiedModel === chosen && this.journal.recordedIds(b.id).has(parent);
        this.store.setValue(proofKey, null);
        return { selected: b.models.providerID + "/" + chosen, confirmed };
      },
    });
    // V1 reports the reason for waiting, not an addressable question. Never
    // expose tool input or imply that a reply in VK can approve anything.
    if (b.ownerText) {
      const { status, checkpoint } = snap;
      const position = checkpoint.observed.length;
      const waiting = isDesktopWait(status);
      this.store.outbox.observeWait(this.activityAddress(b), b.id, waiting && position > (window?.observed ?? 0) ? {
        kind: status, position, announce: stream,
        text: "OpenCode — " + desktopAction[status] + ". Текущее состояние — /status.",
      } : null);
    }
  }

  private async reviewCompact(input: ManagerControl, context: SessionContext, b: OpenCodeBinding, op: CompactAttempt, kind: Decision) {
    const { key } = context;
    const { snap } = await this.observe(b);
    if (!this.journal.compaction(b.id)) return this.manager(key, this.report(b));
    if (snap.status !== "idle" || snap.unresolved || !snap.compact)
      return this.manager(key, "Сессия ещё занята или требует сверки. Ожидание продолжается.");
    if (kind === "compact-warn") return this.manager(key,
      "Сжатие могло начаться. Проверь сессию в OpenCode. Закрыть ожидание без повторного запуска? Это не отменяет сжатие.",
      { kind: "review", recovery: { kind: "compact", op }, confirm: true });
    this.store.atomic(() => {
      if (kind !== "compact-release" || !context.current() || this.decision(input, this.binding()).compact?.id !== op.id) throw Error("Stale compact");
      this.journal.finishCompact(op, "released");
      this.manager(key, "Ожидание закрыто. Сжатие не повторялось. Его результат остался неподтверждённым.");
    });
  }

  private readyForCompact(b: OpenCodeBinding, client: Link, snap: SessionSnapshot) {
    const after = snap.compact?.after;
    if (b.compact && client.compact && after && snap.status === "idle" && !snap.unresolved &&
        !this.journal.sealed(b.id, after) && !this.journal.compaction(b.id) &&
        !this.blocking(b) && !this.awaiting(b, snap, this.now())) return after;
  }

  private permitsCompact(b: OpenCodeBinding, epoch: string, after: string, button: string) {
    const permit = this.store.getValue<CompactButton>(button);
    return !!permit && permit.after === after && permit.bindingId === b.id && permit.generation === b.revision &&
      permit.epoch === epoch && permit.until > this.now();
  }

  private async compact(context: SessionContext, b: OpenCodeBinding, button?: string) {
    const { key, receipt: r } = context;
    const deadline = this.journal.dispatchDeadline(r);
    const refuse = () => this.commandReply(b, context, { text: this.now() >= deadline
      ? "Срок команды /compact истёк. Сжатие не запущено."
      : "Сжатие не запущено. Проверь свободную сессию и обнови /menu." });
    if (this.now() >= deadline) return refuse();
    const { client, snap } = await this.observe(b);
    const after = this.readyForCompact(b, client, snap);
    if (!after || !client.compact) return refuse();
    await this.members();
    const op = this.store.atomic(() => {
      this.requireLive(b, client, r);
      const at = this.now();
      if (at >= deadline || this.blocking(b) || !context.current()) return;
      if (button) {
        if (!this.permitsCompact(b, client.epoch, after, button)) return;
        this.store.setValue(button, null);
      }
      return this.journal.startCompact({ id: r.operationId, key, bindingId: b.id, generation: 1,
        epoch: client.epoch, after, count: snap.count, at });
    });
    if (!op) return refuse();
    const result = await dispatchOperation(op, {
      submit: async () => {
        const attempted = await client.compact!(after);
        this.requireLive(b, client);
        return attempted === false ? { kind: "refused", reason: "preflight" } : { kind: "check" };
      },
      reconcile: () => this.observe(b, false, "stream"),
    });
    if (result.kind === "confirmed") return;
    if (result.kind === "refused") return this.store.atomic(() => {
      this.journal.finishCompact(op, "refused");
      refuse();
    });
    if ("error" in result) this.lost(b, result.error);
    if (this.journal.compaction(b.id)) this.queue(b, op.id + ":waiting",
      { text: "Проверяю завершение сжатия в OpenCode. До подтверждения ввод приостановлен. Повторять команду не нужно." });
  }

  private models(b: OpenCodeBinding) {
    return nextMessageModels(this.store, b, this.now, "oc-");
  }

  private selectableModels(b: OpenCodeBinding, snap: SessionSnapshot) {
    const grant = b.models;
    if (grant && snap.status === "idle" && !snap.unresolved && snap.models?.ids.every(id => grant.ids.includes(id)) &&
        !this.awaiting(b, snap, this.now())) return snap.models;
  }

  private currentChoice(b: OpenCodeBinding, client: Link, snap: SessionSnapshot, choice: ModelChoice) {
    return choice.epoch === client.epoch && choice.until > this.now() && snap.models?.after === choice.after &&
      snap.models.ids.includes(choice.id) && b.models?.ids.includes(choice.id);
  }

  private chooseModel(context: SessionContext, b: OpenCodeBinding, request: Extract<SessionOperationRequest, { kind: "model" }>) {
    const window = this.journal.window(b);
    return this.models(b).choose(context, request, {
      grant: b.models!, controls: taskMenu(b), floor: window?.floor ?? b.floor,
      delivery: deliveryKey(b, context.receipt.operationId), deadline: this.journal.dispatchDeadline(context.receipt),
      reply: view => this.commandReply(b, context, view),
      position: () => this.chat.pilotFloor!(b.peerId),
      observe: async () => {
        const { client, snap } = await this.observe(b, true);
        const list = this.selectableModels(b, snap);
        if (!list) return;
        await this.members();
        return {
          epoch: client.epoch, after: list.after, ids: list.ids, current: snap.count ? snap.selection.model.modelID : null,
          valid: () => {
            this.requireLive(b, client, context.receipt);
            return !this.blocking(b);
          },
        };
      },
    });
  }

  panelKey(context: SessionContext) {
    const { key, receipt: r } = context;
    const b = this.binding();
    if (!b || b.id !== r.bindingId || b.peerId !== r.peerId) throw Error("Wrong destination");
    this.cancelPrepared(r.operationId);
    if (context.origin === "message") this.store.setValue("oc-command:" + r.operationId, key);
    return deliveryKey(b, r.operationId);
  }

  private commandReply(b: OpenCodeBinding, context: SessionContext, view: View) {
    const { key, receipt: r } = context;
    this.store.atomic(() => {
      if (context.origin === "message") this.store.setValue("oc-command:" + r.operationId, key);
      this.queue(b, r.operationId, view);
    });
  }

  private inputFacts(b: OpenCodeBinding, current: { client: Link; snap: SessionSnapshot } | undefined,
    held: boolean, choice: ModelChoice | null | undefined): SessionInputFacts {
    const snap = current?.snap;
    const activity = isDesktopWait(snap?.status) ? "waiting"
      : !snap || held || snap.unresolved || (snap.status === "idle" && this.awaiting(b, snap, this.now())) ? "held"
      : snap.status === "idle" || snap.status === "busy" ? snap.status : "other";
    const canSend = snap && snap.count + 2 <= sessionHistoryLimit && !snap.selection.model.variant;
    return {
      activity, input: !canSend ? "desktop" : b.ownerText ? "steer" : "control",
      choice: !choice || !b.models ? undefined : activity === "idle" && current &&
        this.selectableModels(b, current.snap) && this.currentChoice(b, current.client, current.snap, choice)
        ? { model: b.models.providerID + "/" + choice.id } : "stale",
    };
  }

  private async taskPanel(b: OpenCodeBinding, page: SessionPage, blocked: boolean): ReturnType<SessionTask["panel"]> {
    // A help screen which advertises text, files or mutations needs the same
    // current state as the home screen. A blocked receipt cannot enable them.
    const current = page === "help" && blocked ? undefined
      : await this.observe(b, !!b.models && page !== "session").catch(error => { this.lost(b, error); return undefined; });
    const snap = current?.snap;
    const observation = this.currentStatus(b);
    const { status, report, delivery, held: pending } = this.summary(b, observation);
    const models = b.models && this.models(b);
    const unconfirmed = models?.awaitingConfirmation();
    const facts = this.inputFacts(b, current, blocked || pending || !!unconfirmed, models?.choice());
    const idle = snap && facts.activity === "idle";
    const selectable = idle && this.selectableModels(b, snap);
    const after = page !== "session" && current && idle && this.readyForCompact(b, current.client, current.snap);
    const selection = snap?.selection;
    const model = selection?.model;
    const name = model && modelGrant.safeParse({ providerID: model.providerID, ids: [model.modelID] }).success
      ? model.providerID + "/" + model.modelID : undefined;
    const agent = selection?.agent;
    const project = projectLabel(this.pilot);
    return { info: {
      client: "OpenCode Desktop", version: b.target.version, manager: picker.controls.command,
      status, ...facts, model: name,
      agent: agent && /^[\p{L}\p{N}_.-]{1,64}$/u.test(agent) && !protectedText(agent) ? agent : undefined,
      project: current ? project : undefined,
      history: snap ? { count: snap.count, shortId: b.target.sessionID.slice(4).slice(-8) } : undefined,
      create: page === "help" && this.creationEnabled(b) ? this.notices.creationCommand(this.code) : undefined,
      files: b.files ? "К тексту можно приложить до 10 файлов PNG, JPEG, WebP или PDF, всего до 1 МБ." : undefined,
      report: () => unconfirmed ? report + "\n" + waitingForChoice : report, delivery: () => delivery,
    }, live: {
      selectable: !!selectable,
      permitsModel: token => !!current && !!selectable && this.models(b).permits(token, current.client.epoch, selectable),
      permitsCompact: token => !!current && !!after && this.permitsCompact(b, current.client.epoch, after, token),
      compact: current && after ? token => this.store.setValue(token, {
        bindingId: b.id, generation: b.revision, after, epoch: current.client.epoch, until: this.now() + 120_000,
      } satisfies CompactButton) : undefined,
    } };
  }

  session(context: SessionContext): SessionTask | undefined {
    const b = this.binding();
    const r = context.receipt;
    if (!b || b.id !== r.bindingId || b.peerId !== r.peerId) throw Error("Wrong destination");
    if (!this.active(b)) return;
    const window = this.journal.window(b);
    return {
      floor: window?.floor ?? b.floor, client: "OpenCode Desktop",
      menu: taskMenu(b),
      ...(this.pilot.control && { connection: () => this.pilot.connection() }),
      pending: () => this.journal.compaction(b.id) ? "Жду подтверждения сжатия. Новый запрос не отправлен и не поставлен в очередь."
        : this.blocking(b) ? "Прежний запрос требует сверки в /opencode. Новый запрос не отправлен и не поставлен в очередь." : undefined,
      files: b.files ? { maxFiles: fileCount, maxBytes: fileBytes,
        hint: "Допустимы PNG, JPEG, WebP и PDF, до 10 файлов и 1 МБ суммарно." } : undefined,
      create: () => this.creationEnabled(b) ? this.notices.creationCommand(this.code) : undefined,
      panel: page => this.taskPanel(b, page, !!r.blocked),
      reply: view => this.decline(b, context, view),
      inspectPrompt: text => this.inspectPrompt(context, b, text),
      execute: request => {
        if (request.kind === "model") return this.chooseModel(context, b, request);
        if (request.kind === "compact") return this.compact(context, b, request.button);
        throw Error("OpenCode requires a current prompt inspection");
      },
    };
  }

  private cancelPrepared(id: string) {
    const pending = this.journal.operation(id);
    if (pending?.state === "prepared") this.journal.move(pending, "cancelled");
  }

  private decline(b: OpenCodeBinding, context: SessionContext, view: View) {
    this.cancelPrepared(context.receipt.operationId);
    this.commandReply(b, context, view);
  }

  private async inspectPrompt(context: SessionContext, b: OpenCodeBinding, text: string): Promise<PromptInspection> {
    const { receipt: r } = context;
    const refuse = (refusal: string) => ({ refusal });
    if (text.length > 8192) return refuse("Сообщение длиннее 8192 символов. Сократи его и отправь снова.");
    const permitted = this.pilot.permitsInput?.(text);
    if (permitted === false) return refuse("Такая команда или тип сообщения недоступны в этой сессии OpenCode.");
    if (this.now() >= this.journal.dispatchDeadline(r)) return refuse(dispatchExpired);
    const models = b.models && this.models(b);
    const position = context.position;
    if (models?.awaitingConfirmation()) return refuse(waitingForChoice);
    if (models?.precedesChoice(position))
      return refuse("Сообщение пришло из истории до выбора модели. Запрос не отправлен.");
    const choice = models?.choice() ?? null;
    const { client, snap } = await this.observe(b, !!choice);
    if (isDesktopWait(snap.status)) return refuse(waitingNotice(snap.status));
    if (choice && !this.currentChoice(b, client, snap, choice)) return refuse(choiceChanged);
    if (snap.status === "compacting") return refuse("OpenCode сжимает контекст. Запрос не отправлен и не поставлен в очередь.");
    const capacity = "Достигнут предел проверяемой истории OpenCode. Запрос не отправлен. Продолжи в приложении.";
    if (snap.count + 2 > sessionHistoryLimit) return refuse(capacity);
    if (snap.status === "retry" || snap.selection.model.variant || snap.unresolved)
      return refuse("Состояние сессии OpenCode требует проверки. Запрос не отправлен.");
    const info = this.inputFacts(b, { client, snap }, !!r.blocked || this.summary(b).held, choice);
    return { info, controlApproved: permitted === true,
      submit: request => this.submitPrompt(context, b, request, client, snap, choice) };
  }

  private async submitPrompt(context: SessionContext, b: OpenCodeBinding,
    { text, files }: Extract<SessionOperationRequest, { kind: "prompt" }>, client: Link, snap: SessionSnapshot,
    choice: ModelChoice | null) {
    const { key, receipt: r, position } = context;
    const refuse = (text: string) => this.decline(b, context, { text });
    const models = b.models && this.models(b);
    const selection = choice && b.models ?
      { agent: snap.selection.agent, model: { providerID: b.models.providerID, modelID: choice.id } } : snap.selection;
    const prior = this.journal.operation(r.operationId);
    if (prior && prior.state !== "prepared")
      return refuse("Операция уже зарегистрирована. Повторной отправки нет. Проверь /status.");
    if (prior && (files || prior.input.parts.length > 1))
      return refuse("Исходные вложения недоступны. Запрос не отправлен. Пришли текст и файлы вместе ещё раз.");
    const plain = prepareText(text, selection);
    let payload = prior ? textInputSchema.parse(prior.input) : plain;
    if (files) {
      try {
        const batch = await files({
          deadline: this.journal.dispatchDeadline(r),
          check: () => this.requireLive(b, client, r),
        });
        payload = withFiles(plain, batch.map(({ bytes, image }, i) => encodeFile(bytes, i + 1, image)));
      } catch (error) {
        if (error instanceof MembershipUnavailable) throw error;
        return refuse("Не удалось загрузить или проверить все вложения. Весь запрос остался в VK. Допустимы PNG, JPEG, WebP и PDF, до 10 файлов и 1 МБ суммарно.");
      }
    }
    const prepared = prior ?? this.journal.prepare(key, r, payload);
    if (prepared.input.agent !== selection.agent ||
      !isDeepStrictEqual(prepared.input.model, selection.model)) return refuse("Параметры OpenCode изменились. Запрос не отправлен.");
    await this.members();
    const op = this.store.atomic(() => {
      this.requireLive(b, client, r);
      if (this.now() >= prepared.expires) return;
      if (!context.current() || this.blocking(b) || this.journal.compaction(b.id) ||
        prepared.bindingId !== b.id || prepared.generation !== b.revision || prepared.input.parts[0].text !== text ||
        this.store.inputState(key) !== "preparing") throw Error("Stale dispatch");
      if (models && !models.submit(position, choice)) return;
      if (choice) this.store.setValue("oc-model-proof:" + b.id + ":" + prepared.input.messageID, choice.id);
      this.store.markInputSending([key]);
      return this.journal.move(prepared, "dispatching", { epoch: client.epoch, until: this.now() + 20_000 });
    });
    if (!op) return refuse(this.now() >= prepared.expires ? dispatchExpired : choiceChanged);
    const result = await dispatchOperation<false | DesktopWait>(op, {
      submit: async () => {
        const attempted = await client.submit(payload, choice?.after);
        this.requireLive(b, client);
        return attempted !== undefined ? { kind: "refused", reason: attempted } : { kind: "check" };
      },
      reconcile: () => this.observe(b, false, "stream"),
    });
    if (result.kind === "confirmed") return;
    if (result.kind === "refused") return this.store.atomic(() => {
      this.journal.move(op, "cancelled");
      if (choice) {
        this.store.setValue("oc-model-proof:" + b.id + ":" + op.input.messageID, null);
        models?.refused(position, choice);
      }
      if (result.reason === false)
        refuse(files ? "Запрос с файлами не отправлен. Проверь сессию, поддержку вложений у текущей модели и свободное место в истории OpenCode." :
          choice ? "Сессия или выбор модели изменились либо достигнут предел проверяемой истории. Запрос не отправлен. Проверь сессию в OpenCode." :
            "Сессия изменилась или достигнут предел проверяемой истории. Запрос не отправлен. Проверь сессию в OpenCode.");
      else refuse(waitingNotice(result.reason));
      this.store.finishInput(key);
    });
    if ("error" in result) this.lost(b, result.error);
    this.store.atomic(() => {
      const current = this.journal.operation(op.id)!;
      if (current.state !== "dispatching") return;
      const pending = this.journal.move(current, "still_unknown");
      this.store.finishInput(key, true);
      this.notifyUnknown(pending);
    });
  }

  private notifyUnknown(op: Operation) {
    const key = op.id + ":unknown";
    if (op.state !== "still_unknown" || this.store.getValue<boolean>("oc-alert:" + key)) return;
    this.store.atomic(() => {
      this.manager(key, "Запись запроса OpenCode №" + op.id.slice(0, 8) +
        " не подтверждена. Повторная отправка отключена.", { kind: "review", recovery: { kind: "delivery", op } });
      this.store.setValue("oc-alert:" + key, true);
    });
  }

  inactiveReason(menu: boolean) {
    try {
      if (menu && this.pilot.control && !this.pilot.control.state().enabled) return disconnected;
      if (this.pilot.conflicting?.()) return conflicting;
    } catch { /* An inaccessible configuration yields the neutral notice. */ }
    return notAdmitted;
  }

  failed(context: SessionContext, error: unknown) {
    const { key, receipt: r } = context;
    const op = this.journal.operation(r.operationId);
    if (error instanceof HistoryGap || error instanceof MembershipUnavailable) {
      const b = this.binding();
      if (b && (r.provider === "unbound" || b.id === r.bindingId)) this.lost(b, error);
    }
    if (op?.state === "prepared") this.journal.move(op, "cancelled");
    if (op?.state === "dispatching") {
      this.journal.move(op, "still_unknown");
      this.store.finishInput(key, true);
    }
    if (r.provider !== "unbound" && !this.allowed()) return;
    if (op?.state !== "recorded") this.manager(key, error instanceof HistoryGap ?
      "Историю нужно сверить. Открой /opencode в личном менеджере." : context.origin === "button" ? "Действие недоступно. Проверь /opencode." :
      this.store.inputState(key) === "uncertain" ? "Запись OpenCode требует сверки." :
      error instanceof MembershipUnavailable ? error.notice + " Запрос не отправлен." : unavailable);
  }

  async sync() {
    if (this.pairing) return this.settleMarker();
    const b = this.binding();
    if (!b || !this.exchanging() || !this.active(b)) return;
    try { await this.observe(b, false, "stream"); }
    catch (error) { this.lost(b, error); }
    // A crash can leave dispatching without the normal interactive receipt.
    const op = this.blocking(b);
    if (op) this.notifyUnknown(op);
  }

  async stop() {
    this.stopped = true;
    this.attached?.close();
    this.pairing?.client.close();
  }

  health(): HealthCheckResult {
    try {
      if (!this.allowed()) return { name: "opencode", state: "degraded", detail: "Допуск OpenCode завершён. Отправка остановлена." };
      const b = this.binding();
      if (this.pairing) return { name: "opencode", state: "degraded", detail: checkingMarker };
      if (this.pilot.conflicting?.()) return { name: "opencode", state: "degraded", detail: conflicting };
      if (b && this.pilot.control && !this.pilot.control.state().enabled)
        return { name: "opencode", state: "ok", detail: disconnected };
      if (b && !this.active(b)) return { name: "opencode", state: "degraded", detail: awaitingRenewal };
      if (!b) {
        const reserved = this.store.peerReserved(this.pilot.peerId);
        return { name: "opencode", state: "degraded",
          detail: reserved ? reservationNotice(reserved) : "Ожидается подключение в /opencode." };
      }
      return this.summary(b).health;
    } catch { return { name: "opencode", state: "failed", detail: "Назначение OpenCode требует проверки." }; }
  }

  ownsDelivery(d: Delivery, cmid?: number) {
    if (d.bindingId === null) return !d.firstView && d.peerId === this.pilot.peerId && this.markerCurrent(d.key) &&
      isDeepStrictEqual(d.view, { text: this.pairing!.text, silent: true }) &&
      (cmid === undefined || (Number.isSafeInteger(cmid) && cmid > 0));
    const b = this.binding();
    return !!b && this.exchanging() && this.active(b) && b.id === d.bindingId && b.peerId === d.peerId &&
      (d.kind === "activity" ? !!b.ownerText && d.key.startsWith(this.activityAddress(b) + ":indicator:")
        : d.key.startsWith(["oc", b.id, b.revision, ""].join(":"))) &&
      (cmid === undefined || cmid > Math.max(this.journal.window(b)?.floor ?? 0, this.journal.deliveryFloor(b, d.key)));
  }
}

// Native admission uses the same immutable directory as VK dispatch.
export class OpenCodeRouter extends SessionDirectory<SessionRoute> {
  constructor(access: OwnerAccess, store: ApplicationStore, chat: ApplicationChat,
    config: OpenCodePilot | readonly OpenCodePilot[], now: () => number = Date.now) {
    const pilots: readonly OpenCodePilot[] = "peerId" in config ? [config] : config;
    checkCatalog(pilots);
    const controls = sessionManager(picker.controls, store, access, now);
    const created = new Map<string, SessionRoute>();
    super(access, store, {
      picker, files: chat.readFiles, destination: controls.destination, inactive: [notAdmitted, disconnected, conflicting],
      sessions: notices => pilots.map(pilot => {
        const route = new SessionRoute(access, store, chat, pilot, notices, controls, created, now);
        if (pilot.creation) created.set(pilot.source, route);
        return route;
      }),
    }, now);
    openCodeJournal(store)!.scopeToCatalog(destination => {
      const route = this.route(destination.peerId);
      return !!route && route.matches(destination) && route.exchanging() && route.active(destination);
    }, peer => this.route(peer)?.inputConnection());
  }
}

// The session list reflects this launch. A saved operation or delivery can
// outlive that list, including on a compatible launch with OpenCode disabled.
export function openCodeHealth(journal: OpenCodeJournal | undefined, router: OpenCodeRouter | undefined,
  unavailable: number, now: number, conflicts = 0): HealthCheckResult | undefined {
  const active = router?.health();
  const details: string[] = [];
  if (unavailable) details.push("Недоступно подключений OpenCode при запуске — " + unavailable + ".");
  if (conflicts) details.push("Конфликтующих назначений — " + conflicts + ". Проверь повторы бесед, источников и сессий.");
  try {
    const pending = journal?.inactiveWork();
    if (pending) {
      const oldest = pending.oldest;
      const age = oldest !== null && Number.isSafeInteger(oldest) && oldest > 0 && oldest <= now
        ? Math.floor((now - oldest) / 1000) + " с" : "неизвестно";
      details.push("Вне каталога OpenCode остались операции без подтверждения. Запросов — " + pending.inputs +
        ", итогов — " + pending.awaiting + ", сжатий — " + pending.compactions +
        ", доставок — " + pending.deliveries + (pending.deliveries ? ", ожидание — " + age : "") + ". Запросы не повторять.");
    }
  } catch {
    return { name: "opencode", state: "failed", detail: "Не удалось проверить сохранённые операции OpenCode. Запросы не повторять." };
  }
  if (!details.length) return active;
  if (active) details.push(active.detail);
  return { name: "opencode", state: active?.state === "failed" ? "failed" : "degraded", detail: details.join(" ") };
}
