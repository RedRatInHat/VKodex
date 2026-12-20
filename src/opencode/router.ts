import { randomUUID } from "node:crypto";
import { dispatchOperation } from "../bridge/session-operation.js";
import type { DesktopWait } from "./interaction.js";
import { catalogView, checkCatalog, entryCode, hasCatalogProject, ownerFeatures, projectLabel } from "./catalog.js";
import { creationTitle } from "./creation.js";
import { CreationJournal, type CreationRecord } from "./creation-journal.js";
import { isDeepStrictEqual } from "node:util";
import type { BridgeChat, BridgeInput, Button, Delivery, HealthCheckResult, OwnerAccess, View } from "../bridge/contracts.js";
import { ChatHistoryDeniedError, isTaskMenuRequest } from "../bridge/contracts.js";
import { taskCardLines } from "../bridge/interactive-view.js";
import type { BridgeStore } from "../bridge/store.js";
import type { CompactAttempt, Destination, OpenCodeBinding, OpenCodeJournal, Operation, Receipt, Renewal } from "./journal.js";
import { HistoryGap, prepareText, sessionHistoryLimit, textInputSchema, withFiles, type SessionBoundary, type SessionSnapshot, type SessionTarget } from "./session.js";
import { encodeFile, fileBytes, fileCount } from "./attachments.js";
import { downloadVkFile } from "../bridge/files.js";
import type { PilotClient } from "./pilot-client.js";
import type { OwnerText } from "./pilot.js";
import type { ConnectionControl } from "./connection-control.js";
import { protectedText } from "./text.js";
import { modelGrant } from "./models.js";

type Link = Pick<PilotClient, "epoch" | "attach" | "read" | "submit" | "close"> & Partial<Pick<PilotClient, "compact" | "connectedAt" | "createSession">>;
export interface OpenCodePilot {
  readonly peerId: number; readonly source: string; readonly target: SessionTarget;
  readonly renewal?: Renewal;
  readonly ownerText?: OwnerText;
  readonly control?: ConnectionControl;
  readonly conflicting?: () => boolean;
  readonly connection: () => Link | undefined;
  readonly authorized?: () => boolean;
  readonly permitsInput?: (text: string) => boolean;
  readonly permitsOutput?: (text: string) => boolean;
}
type CompactButton = { bindingId: string; generation: number; epoch: string; after: string; until: number };
type ModelChoice = { after: string; epoch: string; until: number; id: string };
type ModelCard = Omit<ModelChoice, "id"> & { delivery: string; ids: string[]; actions: string[] };
type ModelOrder = { chosen: number; submitted: number };

function deliveryKey(b: OpenCodeBinding, key: string) {
  return ["oc", b.id, b.revision, key].join(":");
}

function messagePosition(input: BridgeInput) {
  return Number(/^message:(\d+)$/u.exec(input.eventId)?.[1]);
}
const taskPages = ["home", "status", "session", "help"] as const;
type TaskPage = typeof taskPages[number];
function modelMenuAction(b: OpenCodeBinding, tag?: string) {
  return "oc:models:" + (tag?.slice(0, 36) ?? b.id);
}
function taskAction(b: OpenCodeBinding, tag: string | undefined, page: TaskPage) {
  // Keep the existing status button format, including its grant boundary.
  return "oc:" + page + ":" + (tag ? tag.slice(0, 32) : b.id + ":" + b.revision);
}

function taskPage(input: BridgeInput, b: OpenCodeBinding, tag: string | undefined): TaskPage | "stale" | undefined {
  const text = input.text.trim();
  if (isTaskMenuRequest(input)) return !input.action && text === "/status" ? "status" : "home";
  if (!input.action && (text === "/session" || text === "/help")) return text === "/session" ? "session" : "help";
  const action = input.action ?? /^\/button\s+(\S+)$/u.exec(text)?.[1];
  if (!action) return;
  for (const page of taskPages) {
    if (action.startsWith("oc:" + page + ":")) return action === taskAction(b, tag, page) ? page : "stale";
  }
}
type Decision = "compact-warn" | "compact-release" | "bind" | "check" | "wait" | "warn" | "release" | "disconnect" | "reconnect" |
  "new-ask" | "new-confirm" | "new-check";
type Action = { kind: Decision; until: number; owner: number; destination: string; bindingId?: string;
  creation?: { epoch: string; previous: string | null };
  generation?: number; operation?: string; revision?: number; controlRevision?: string };
const membershipIssues = {
  lookup: "не удалось получить список участников из VK",
  audience: "состав беседы не подтверждён",
};
class MembershipUnavailable extends Error {
  constructor(readonly reason: keyof typeof membershipIssues) {
    super(membershipIssues[reason]);
  }

  get notice() { return "Проверка доступа — " + membershipIssues[this.reason] + "."; }
}
class ChatBoundaryUnavailable extends Error {}
const offlinePilot = "Нет связи с плагином OpenCode. Подключение не выполнено. После восстановления связи открой /opencode.";
const checkingMarker = "Сверка служебной отметки VK занимает до 90 секунд. Состояние подключения — /opencode.";
const awaitingRenewal = "Срок прежнего доступа завершён. Подтверди новый допуск в личном менеджере через /opencode.";
const disconnected = "Подключение OpenCode отключено владельцем. Сессия и история сохранены.";
const conflicting = "Конфликт подключений OpenCode. Закрой лишний экземпляр проекта, затем отключи и снова подключи сессию в /opencode.";
const reservedByCodex = "Эта беседа уже привязана к Codex. Для OpenCode нужна свободная беседа. Прежняя связь сохранена.";
const desktopAction = {
  question: "агент задал вопрос. Ответь в OpenCode Desktop",
  permission: "инструмент запросил разрешение. Проверь запрос в OpenCode Desktop",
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

const outcomeText = {
  unresolved: "Результат OpenCode требует сверки.",
  no_text: "OpenCode завершил работу без текстового ответа.",
  aborted: "Ход OpenCode прерван.",
  failed: "OpenCode сообщил об ошибке хода.",
};
const unavailable = "OpenCode сейчас недоступен. Запрос не отправлен.";
const notAdmitted = "При обработке сообщения подключение OpenCode было недоступно. Запрос не отправлен.";
// This fixed owner receipt is independent of the revoked route. It contains
// neither session data nor actions, and cannot unlock any prior delivery.
function declineInactive(store: BridgeStore, access: OwnerAccess, input: BridgeInput, receipt: Receipt, reason = notAdmitted) {
  if (store.openCode!.declineInactive(input, receipt, access))
    store.enqueue("oc-private:inactive:" + access.groupId + ":" + receipt.operationId, access.ownerId, { text: reason });
}

// An unsupported command is never a prompt. Do not echo its parameters.
const unsupported = new Map([
  ["/stop", "Остановить конкретный ход безопасно можно только в приложении."],
  ["/queue", "Отложенный запуск после текущего хода не подтверждён. Запрос не поставлен в очередь."],
  ["/open", "Перейди к сессии в приложении. Мост не может подтвердить открытие нужной вкладки."],
  ["/model", "Меняй модель в приложении. Для продолжения нужна проверка выбора модели."],
  ["/compact", "Сжатие через мост недоступно. После изменения истории нужна повторная сверка."],
  ["/new", "Пилот поддерживает только выбранную сессию. Новый чат не создан."],
  ["/goal", "Управление целью недоступно."],
  ["/limits", "Нет проверенных данных о лимитах этой сессии."],
  ["/suggest", "Подсказки для этой сессии недоступны."],
]);
const maxParts = 32;
function publicParts(text: string): string[] {
  // Refuse the whole message before splitting so a credential spanning a
  // fragment boundary cannot escape. The pilot may further restrict output.
  if (protectedText(text) ||
    text.length > 3500 * maxParts) return [];
  const parts: string[] = [];
  for (let i = 0; i < text.length;) {
    let end = Math.min(i + 3500, text.length);
    if (end < text.length && /[\uD800-\uDBFF]/u.test(text[end - 1]!)) end--;
    parts.push(text.slice(i, end));
    i = end;
  }
  return parts.length > maxParts || parts.some(p => !p.trim()) ? [] : parts;
}

function buttonCommand(input: BridgeInput) {
  return input.action ?? /^\/button\s+(oc:(?:menu|(?:pick|project):[0-9a-f]{16}|[0-9a-f-]{36}))$/u.exec(input.text.trim())?.[1];
}

const newSessionCommand = /^\/(?:opencode new|new opencode)(?: ([0-9a-f]{16}))?$/iu;
export function pilotCommand(input: BridgeInput): boolean {
  return /^\/opencode(?:\s|$)/iu.test(input.text.trim()) || newSessionCommand.test(input.text.trim()) || !!buttonCommand(input)?.startsWith("oc:");
}

// One dedicated owner-only peer per pilot. All SDK operations (including
// event-driven resync) share a lane, independent of every Codex conversation.
class SessionRoute {
  readonly code: string;
  private readonly journal: OpenCodeJournal;
  private readonly destination: string;
  private tail = Promise.resolve();
  private attached?: Link;
  private pairing?: { key: string; text: string; client: Link; boundary: SessionBoundary; until: number; failed?: true };
  private stopped = false;
  private nextCheck = 0;
  private changes = 0;
  private checking = false;
  private membershipIssue: keyof typeof membershipIssues = "audience";
  private heldDelivery?: { id: number; reason: keyof typeof membershipIssues };
  private readonly observedEpochs = new Set<string>();

  constructor(private readonly access: OwnerAccess, private readonly store: BridgeStore, private readonly chat: BridgeChat,
    readonly pilot: OpenCodePilot, private readonly notice: () => string, private readonly now: () => number = Date.now) {
    if (!store.openCode?.enabled || !chat.pilotMembers || !chat.pilotFloor || !chat.sendChecked || !chat.findSent ||
      !Number.isSafeInteger(pilot.peerId) || pilot.peerId <= 2_000_000_000) throw Error("OpenCode prerequisites unavailable");
    this.journal = store.openCode;
    this.code = entryCode(pilot, access);
    this.destination = JSON.stringify([pilot.source, pilot.target, pilot.peerId, access.ownerId, access.groupId,
      ...ownerFeatures(pilot),
      ...(pilot.renewal ? ["window", pilot.renewal.tag] : [])]);
  }

  allowed() {
    const scope = this.pilot.ownerText;
    const matches = !scope || (scope.peerId === this.pilot.peerId && scope.source === this.pilot.source &&
      scope.ownerId === this.access.ownerId && scope.groupId === this.access.groupId);
    try {
      if (matches && !this.stopped && this.pilot.authorized?.() !== false) return true;
    } catch { /* Unavailable permission is a denial. */ }
    if (this.pairing) this.markerFailed(this.pairing.key);
    return false;
  }

  matches(b: Destination) {
    return b.peerId === this.pilot.peerId && b.owner === this.access.ownerId && b.group === this.access.groupId &&
      b.source === this.pilot.source && !!b.ownerText === !!this.pilot.ownerText &&
      !!b.files === !!this.pilot.ownerText?.files &&
      !!b.compact === !!this.pilot.ownerText?.compact && isDeepStrictEqual(b.models, this.pilot.ownerText?.models) &&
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

  owns(action: Action) { return action.destination === this.destination; }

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
    return (!grant || grant.bindingId === b.id) && this.journal.window(b as OpenCodeBinding)?.tag === grant?.tag;
  }

  private async members() {
    let result: readonly number[];
    try { result = await this.chat.pilotMembers!(this.pilot.peerId); }
    catch { throw new MembershipUnavailable("lookup"); }
    if (!this.allowed() || result.length !== 2 || !result.includes(this.access.ownerId) || !result.includes(-this.access.groupId))
      throw new MembershipUnavailable("audience");
  }

  async checkDeliveryMembers(d: Delivery) {
    // A successful session poll cannot confirm a different, pending VK write.
    try { await this.members(); }
    catch (error) {
      if (d.bindingId !== null && error instanceof MembershipUnavailable)
        this.heldDelivery = { id: d.id, reason: error.reason };
      throw error;
    }
    if (this.heldDelivery?.id === d.id) delete this.heldDelivery;
  }

  private serial(job: () => Promise<void>): Promise<void> {
    const work = this.tail.then(job);
    this.tail = work.catch(() => {});
    return work;
  }

  private manager(key: string, text: string, buttons?: Button[]) {
    this.store.enqueue("oc-private:" + this.code + ":" + key, this.access.ownerId, { text, ...(buttons ? { buttons } : {}) });
  }

  private queue(b: OpenCodeBinding, key: string, view: View, parent?: string) {
    const id = deliveryKey(b, key);
    this.store.atomic(() => {
      this.store.enqueue(id, b.peerId, view, b.id);
      if (parent) this.store.setValue("oc-parent:" + id, parent);
      const since = "oc-queued:" + id;
      if (this.store.getValue<number>(since) === null) this.store.setValue(since, this.now());
    });
  }

  private button(label: string, kind: Decision, op?: Pick<Operation, "id" | "bindingId" | "generation" | "revision">,
    binding?: OpenCodeBinding, creation?: Action["creation"]): Button {
    const action = "oc:" + randomUUID();
    const value: Action = { kind, until: this.now() + 600_000, owner: this.access.ownerId, destination: this.destination,
      ...(this.pilot.control ? { controlRevision: this.pilot.control.state().revision } : {}),
      ...(binding ? { bindingId: binding.id, generation: binding.revision } : {}), ...(creation ? { creation } : {}),
      ...(kind === "bind" && this.pilot.renewal ? { bindingId: this.pilot.renewal.bindingId, generation: 1 } : {}),
      ...(op ? { operation: op.id, revision: op.revision, bindingId: op.bindingId, generation: op.generation } : {}) };
    this.store.setValue(action, value);
    return { label, action };
  }

  private options(op: Operation) {
    return [this.button("Проверить доставку", "check", op), this.button("Ждать", "wait", op),
      this.button("Закрыть без повтора", "warn", op)];
  }

  // Report the oldest unmatched VK input. Tool steps, manual turns and
  // idle status alone cannot confirm its result.
  private awaiting(b: OpenCodeBinding, snap: SessionSnapshot, at: number, prior?: Status): Status["awaiting"] {
    const recorded = this.journal.recordedIds(b.id);
    if (!recorded.size) return;
    // Walk the complete snapshot in order. A later reply settles only its
    // explicit parent, even when several VK inputs arrived during one turn.
    const parents = new Map<string, string>();
    for (const m of snap.finals) if (m.parentID) parents.set(m.id, m.parentID);
    for (const m of snap.outcomes) if (m.state !== "unresolved" && m.parentID) parents.set(m.id, m.parentID);
    const pending = new Set<string>();
    for (const entry of snap.checkpoint.observed) {
      if (recorded.has(entry.id)) pending.add(entry.id);
      const parent = parents.get(entry.id);
      if (parent) pending.delete(parent);
    }
    const [id] = pending;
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
      state === "question" || state === "permission";
    const confirmed = verified ? at : previous?.confirmed;
    // Only a successful observation of the original checkpoint clears a gap.
    const current = verified ? issue : issue ?? previous?.issue;
    // A lost link is not a result. Preserve the unresolved parent, but never
    // count disconnected time towards confirmation of an idle session.
    const awaiting = snap ? this.awaiting(b, snap, at, previous ?? undefined) :
      previous?.awaiting && { id: previous.awaiting.id };
    this.store.setValue(key, { at, state, ...(awaiting ? { awaiting } : {}), ...(current ? { issue: current } : {}),
      ...(confirmed !== undefined ? { confirmed } : {}) } satisfies Status);
  }

  private lost(b: OpenCodeBinding, error: unknown) {
    if (error instanceof HistoryGap) return this.status(b, "checking", "history");
    if (error instanceof MembershipUnavailable) this.membershipIssue = error.reason;
    this.status(b, error instanceof MembershipUnavailable ? "permissions" : "offline");
  }

  private report(b: OpenCodeBinding): string {
    return this.summary(b).detail;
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
    return { state, text, last, fresh, link, now };
  }

  private readyToBind() {
    const link = this.pilot.connection();
    return !this.pairing && !!link && !this.observedEpochs.has(link.epoch);
  }

  // The chooser must be cheap even if a plugin isn't answering. Use only
  // local state and apply the full permission and freshness checks on use.
  catalogStatus() {
    try {
      if (this.store.byPeer(this.pilot.peerId)) return "беседа занята Codex";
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

  private deliveryStatus(b: OpenCodeBinding, now: number) {
    const pending = this.store.pendingDeliveries().filter(d => d.bindingId === b.id);
    // OpenCode deliveries are all immutable sends ordered by their durable ID.
    const since = pending[0] && this.store.getValue<number>("oc-queued:" + pending[0].key);
    const age = since != null && Number.isSafeInteger(since) && since <= now ? now - since : undefined;
    const unconfirmed = pending.some(d => d.firstView);
    const hold = this.heldDelivery && pending[0]?.id === this.heldDelivery.id ? this.heldDelivery : undefined;
    const detail = (hold ? "Доставка приостановлена — " + membershipIssues[hold.reason] + ". " : "") +
      (unconfirmed ? "Доставка в VK требует сверки." : "К отправке в VK — " + pending.length + ".") +
      (pending.length ? " Ожидание доставки — " + (age === undefined ? "неизвестно" : Math.floor(age / 1000) + " с") + "." : "");
    return { detail, ok: !unconfirmed && !hold && (!pending.length || (age !== undefined && age < 30_000)) };
  }

  private summary(b: OpenCodeBinding): HealthCheckResult {
    const { state, text, last, fresh, link, now } = this.currentStatus(b);
    const unknown = this.blocking(b);
    const compact = this.journal.compaction(b.id);
    const delivery = this.deliveryStatus(b, now);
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
    const detail = "OpenCode — " + text[state] + ". " + issue + recording +
      (compact ? "Жду подтверждения сжатия. Ввод приостановлен. Сверка в /opencode. " : "") +
      (unknown ? "Запись запроса требует сверки. Открой /opencode в личном менеджере. " : "") +
      delivery.detail +
      (last?.confirmed !== undefined ? " Последнее подтверждение — " + new Date(last.confirmed).toLocaleString("ru-RU") + "." : "");
    return { name: "opencode", state: ok ? "ok" : "degraded", detail };
  }

  private blocking(b: OpenCodeBinding) {
    return this.journal.pending(b.id).find(op => op.state !== "abandoned_unresolved");
  }

  private async chatBoundary() {
    const floor = await this.chat.pilotFloor!(this.pilot.peerId).catch(() => 0);
    if (floor === "hidden" && this.chat.verifyPilotMarker) return floor;
    if (typeof floor !== "number") throw new ChatBoundaryUnavailable();
    if (!Number.isSafeInteger(floor) || floor < 1) throw new ChatBoundaryUnavailable();
    return floor;
  }

  private async bind(action: string, until: number) {
    const b = this.binding(), grant = this.pilot.renewal;
    if ((b && (!grant || this.active(b))) || this.store.byPeer(this.pilot.peerId)) throw Error("Bound peer");
    const prior = b && grant ? this.journal.checkRenewal(b, grant) : undefined;
    await this.members();
    const floor = await this.chatBoundary();
    const client = this.pilot.connection();
    if (!client || this.observedEpochs.has(client.epoch)) throw Error("Missing paired plugin");
    this.observedEpochs.add(client.epoch);
    try {
      const boundary = await client.attach(prior);
      if (prior && !isDeepStrictEqual(boundary, prior)) throw new HistoryGap("Changed checkpoint");
      await this.members();
      if (floor !== await this.chatBoundary()) throw new ChatBoundaryUnavailable();
      // Last async operation, after VK. Do not let Desktop input during
      // audience/cursor checks become the first publication of a new grant.
      if (prior) await this.confirmIdle(client, boundary);
      if (client !== this.pilot.connection() || !this.allowed() || this.now() >= until ||
          this.binding()?.id !== b?.id || this.store.byPeer(this.pilot.peerId)) throw Error("Changed pilot");
      if (floor === "hidden") {
        // No subscription or address is granted by a zero counter. The
        // ordinary worker sends one neutral, non-replayable service marker.
        const key = "oc:pair:" + this.code + ":" + randomUUID();
        const text = "Проверка подключения OpenCode · " + randomUUID().slice(0, 12) + "\nДо подтверждения запросы не принимаются. Через 90 секунд проверь /opencode в личном менеджере.";
        this.store.atomic(() => {
          this.store.setValue(action, null);
          this.store.enqueue(key, this.pilot.peerId, { text, silent: true });
        });
        this.pairing = { key, text, client, boundary, until: Math.min(until, this.now() + 90_000) };
        return;
      }
      this.activate(client, boundary, floor);
    } catch (e) { client.close(); throw e; }
  }

  private activate(client: Link, boundary: SessionBoundary, floor: number) {
    this.store.atomic(() => {
      if (this.pilot.renewal) {
        const b = this.binding();
        if (!b || !this.allowed() || client !== this.pilot.connection()) throw Error("Changed pilot");
        this.journal.renew(b, this.pilot.renewal, floor);
        // Keep the session's actual model and the durable ordering fence.
        // A one-use VK choice and its buttons belong to the previous window.
        if (b.models) {
          this.store.setValue("oc-model-card:" + b.id, null);
          this.store.setValue("oc-model-choice:" + b.id, null);
        }
        this.status(b, "idle");
        this.queue(b, "resume:" + this.pilot.renewal.tag, { text: "Доступ OpenCode возобновлён. Принимаются только новые сообщения." +
          (b.models ? " Разовый выбор модели сброшен. Для смены модели отправь /model." : "") });
        return;
      }
      const b = this.journal.bind({ owner: this.access.ownerId, group: this.access.groupId, source: this.pilot.source,
        target: this.pilot.target, peerId: this.pilot.peerId, floor, boundary,
        ...(this.pilot.ownerText ? { ownerText: true } : {}), ...(this.pilot.ownerText?.compact ? { compact: true } : {}),
        ...(this.pilot.ownerText?.files ? { files: true } : {}),
        ...(this.pilot.ownerText?.models ? { models: this.pilot.ownerText.models } : {}) });
      this.status(b, "idle");
      this.queue(b, "start", { text: "OpenCode подключён. Пересылаются новые ответы этой сессии. Состояние — /status." });
    });
    this.attached = client;
  }

  private markerCurrent(key: string) {
    const p = this.pairing;
    if (!p || p.key !== key || p.failed) return false;
    if (this.now() < p.until && p.client === this.pilot.connection() &&
        this.allowed() && !this.store.byPeer(this.pilot.peerId)) {
      const b = this.binding();
      if (b ? this.pilot.renewal && !this.active(b) : !this.pilot.renewal) return true;
    }
    this.markerFailed(key);
    return false;
  }

  markerFailed(key: string) {
    if (this.pairing?.key === key) {
      this.pairing.failed = true;
      this.invalidate();
    }
  }

  private async confirmIdle(client: Link, boundary: SessionBoundary) {
    const changes = this.changes;
    const snapshot = await client.read([]);
    // Old releases could persist idle after checking only the latest input.
    const prior = this.pilot.renewal && this.binding();
    if (this.changes !== changes || snapshot.status !== "idle" || snapshot.unresolved ||
        !isDeepStrictEqual(snapshot.checkpoint, boundary) || (prior && this.awaiting(prior, snapshot, this.now())))
      throw new HistoryGap("Changed checkpoint");
  }

  private async settleMarker() {
    const p = this.pairing!;
    let reason = "Не удалось подтвердить отметку VK или состояние сессии.";
    try {
      if (!this.markerCurrent(p.key)) throw new ChatBoundaryUnavailable();
      const receipt = this.store.deliveryHandle(p.key);
      if (!receipt) return;
      if (receipt.peerId !== this.pilot.peerId) throw new ChatBoundaryUnavailable();
      await this.members();
      await this.confirmIdle(p.client, p.boundary);
      if (!this.pilot.renewal) await this.members();
      if (!this.markerCurrent(p.key)) throw new ChatBoundaryUnavailable();
      this.activate(p.client, p.boundary, receipt.conversationMessageId);
    } catch (error) {
      if (error instanceof MembershipUnavailable) reason = error.notice;
      const pending = this.store.pendingDeliveries().find(d => d.key === p.key);
      if (pending) this.store.completed(pending);
      p.client.close();
    }
    delete this.pairing;
    this.manager(p.key, this.attached === p.client ? "Пилот OpenCode подключён." :
      "Подключение отменено. " + reason + " Автоматического повтора не будет. Проверь /opencode.");
  }

  private decision(input: BridgeInput, b?: OpenCodeBinding) {
    const action = input.action && this.store.getValue<Action>(input.action);
    if (!action || input.senderId !== this.access.ownerId || input.peerId !== this.access.ownerId ||
      action.owner !== this.access.ownerId || action.destination !== this.destination || action.until <= this.now() ||
      b?.id !== action.bindingId || b?.revision !== action.generation) throw Error("Expired OpenCode button");
    if (b && this.active(b) !== (action.kind !== "bind")) throw Error("Stale OpenCode window");
    const control = this.pilot.control?.state();
    if (control?.revision !== action.controlRevision) throw Error("Stale connection control");
    if (action.kind === "disconnect" || action.kind === "reconnect") {
      if (!b?.ownerText || !control || control.enabled !== (action.kind === "disconnect"))
        throw Error("Stale connection control");
      return { action };
    }
    if (control && !control.enabled) throw Error("OpenCode disconnected");
    if (action.kind === "new-ask" || action.kind === "new-confirm" || action.kind === "new-check") {
      if (!b || !this.creationEnabled(b) || !action.creation || input.mergedEventIds || input.replyToMessageId !== undefined ||
          action.creation.epoch !== this.pilot.connection()?.epoch) throw Error("Stale creation permission");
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

  availableAction(input: BridgeInput, action: string) {
    if (!action.startsWith("oc:") || input.peerId !== this.access.ownerId || input.senderId !== this.access.ownerId) return false;
    if (action === "oc:menu") return true;
    try { this.decision({ ...input, action }, this.binding()); return true; }
    catch { return false; }
  }

  private creationEnabled(b: OpenCodeBinding) {
    return !!(b.ownerText && this.pilot.ownerText?.createSession && this.pilot.control && this.active(b) &&
      this.exchanging() && this.pilot.connection()?.createSession);
  }

  private creationButton(b: OpenCodeBinding, op: CreationRecord | null, preview = false) {
    const creation = { epoch: this.pilot.connection()!.epoch, previous: op?.ticket.id ?? null };
    if (op?.result.state === "unknown")
      return this.button("Проверить создание", "new-check", undefined, b, creation);
    return preview ? this.button("Создать", "new-confirm", undefined, b, creation) :
      this.button("Новая сессия", "new-ask", undefined, b, creation);
  }

  private creationReport(op: CreationRecord) {
    const { ticket, result } = op;
    if (result.state === "refused")
      return "Создание недоступно. Проверь поддержку плагина и настройку автопубликации в OpenCode. Запрос не отправлен.";
    const name = creationTitle(ticket);
    if (!("sessionID" in result))
      return "Создание не подтверждено. Повторного запуска не будет. Проверь в OpenCode сессию «" + name + "».";
    return (result.state === "created" ? "Создана сессия «" : "В OpenCode найдена сессия «") + name + "».\n" +
      result.sessionID + "\nОткрой её в проекте OpenCode. Для связи с VK нужно отдельное подключение. Прежняя беседа сохранена.";
  }

  private async newSession(input: BridgeInput, key: string, b?: OpenCodeBinding, action?: Action) {
    if (!b || !this.creationEnabled(b) || input.mergedEventIds || input.replyToMessageId !== undefined)
      return this.manager(key, "Для этого проекта создание из VK недоступно. Открой /opencode.");
    const journal = new CreationJournal(this.store, this.access, b.target);
    const last = journal.current();
    const project = "OpenCode · " + projectLabel(this.pilot) + " · #" + this.code + "\n";
    if (!action || action.kind === "new-ask") {
      const prior = last ? this.creationReport(last) + "\n\n" : "";
      const question = last?.result.state === "unknown" ? "" :
        "Создать пустую сессию в этом проекте? Модель не запустится. Привязка VK не изменится.";
      return this.manager(key, project + prior + question, [this.creationButton(b, last, true)]);
    }
    const check = action.kind === "new-check";
    if (!action.creation || (last?.ticket.id ?? null) !== action.creation.previous ||
        check !== (last?.result.state === "unknown")) throw Error("Superseded confirmation");
    const { client } = await this.observe(b);
    this.requireLive(b, client);
    this.decision(input, this.binding());
    if (!client.createSession || !this.store.currentInput(input)) throw Error("Stale session");
    // Reserve in a committed immediate transaction before the first IPC
    // write. A timeout, process loss or inbox replay can only lead to a read.
    const op = check ? last! : journal.reserve(action.creation.previous, this.journal.receipt(key)!.operationId, this.now());
    let updated = op;
    try {
      const result = await client.createSession(op.ticket, check ? "check" : "create");
      this.requireLive(b, client);
      if (!check || result.state === "found") updated = journal.finish(op, result);
    } catch { /* The durable unknown receipt remains available in /opencode. */ }
    const buttons = this.creationEnabled(b) ? [this.creationButton(b, updated)] : undefined;
    return this.manager(key, project + this.creationReport(updated), buttons);
  }

  private async manage(input: BridgeInput, key: string) {
    if (this.store.byPeer(this.pilot.peerId)) return this.manager(key, reservedByCodex);
    const b = this.binding();
    const code = buttonCommand(input);
    if (!code && newSessionCommand.test(input.text.trim())) return this.newSession(input, key, b);
    if (!code || code === "oc:menu") {
      if (!code && input.text.trim() !== "/opencode") return this.manager(key, "Для управления пилотом отправь /opencode.");
      const target = this.pilot.target;
      const project = projectLabel(this.pilot);
      const card = this.notice() + ["OpenCode · " + project, "Сессия " + target.sessionID, "Беседа VK " + this.pilot.peerId, ""].join("\n");
      if (this.pairing) return this.manager(key, card + checkingMarker);
      if (this.pilot.conflicting?.()) return this.manager(key, card + conflicting, b?.ownerText && this.active(b) && this.pilot.control
        ? [this.button("Отключить", "disconnect", undefined, b)] : undefined);
      if (b?.ownerText && this.active(b) && this.pilot.control && !this.pilot.control.state().enabled)
        return this.manager(key, card + disconnected + " После подключения сверю пропущенные ответы. Ввод из VK за паузу не отправится.",
          [this.button("Подключить снова", "reconnect", undefined, b)]);
      if ((!b || !this.active(b)) && !this.readyToBind()) return this.manager(key, card + offlinePilot);
      const mode = this.pilot.ownerText
        ? "Обычный текст владельца и уточнения пойдут в эту сессию. В беседу придут новые публичные сообщения о ходе работы и итоговые ответы." +
          (this.pilot.ownerText.createSession ? (this.pilot.connection()?.createSession ?
            " В личном менеджере можно создавать пустые сессии проекта через /opencode new " + this.code + "." :
            " Сейчас плагин не подтвердил возможность создавать сессии.") : "") +
          (this.pilot.ownerText.compact ? " Разрешено также ручное сжатие контекста через /compact." : "") +
          (this.pilot.ownerText.files ? " Прямые вложения с текстом (PNG, JPEG, WebP, PDF, до 10 файлов и 1 МБ суммарно) попадут в историю OpenCode и к провайдеру модели." : "") +
          (this.pilot.ownerText.models ? " Выбор модели через /model у провайдера " +
            this.pilot.ownerText.models.providerID + " — " + this.pilot.ownerText.models.ids.join(", ") + "." : "")
        : "Разрешены только контрольные сообщения пилота.";
      if (b && !this.active(b)) return this.manager(key, card + mode +
        "\nВозобновить доступ к прежней сессии? Сообщения за паузу не отправятся. До подтверждения не пиши в беседу. Возможна проверочная отметка VK.",
        [this.button("Возобновить пилот", "bind")]);
      if (!b) return this.manager(key, card + mode + "\nПодключить выделенную беседу? При необходимости бот пришлёт служебную отметку. Старые сообщения останутся в приложении.",
        [this.button(this.pilot.ownerText?.models ? "Текст и модели" : this.pilot.ownerText?.compact ? "Текст и сжатие" :
          this.pilot.ownerText?.files ? "Текст и файлы" : this.pilot.ownerText ? "Подключить обычный текст" : "Подключить", "bind")]);
      const op = this.blocking(b);
      const compact = this.journal.compaction(b.id);
      const options = compact && this.now() >= compact.at + 150_000
        ? [this.button("Сверить сжатие", "compact-warn", { ...compact, revision: 1 })]
        : op ? this.options(op) : undefined;
      const buttons = options ?? [];
      if (this.creationEnabled(b)) buttons.push(this.creationButton(b, new CreationJournal(this.store, this.access, b.target).current()));
      if (b.ownerText && this.pilot.control) buttons.push(this.button("Отключить", "disconnect", undefined, b));
      return this.manager(key, card + mode + "\n" + this.report(b), buttons.length ? buttons : undefined);
    }
    input = { ...input, action: code };
    const { action, op, compact } = this.decision(input, b);
    if (action.kind === "new-ask" || action.kind === "new-check" || action.kind === "new-confirm")
      return this.newSession(input, key, b, action);
    if (b && (action.kind === "disconnect" || action.kind === "reconnect")) {
      const enable = action.kind === "reconnect";
      if (enable) {
        try { await this.members(); }
        catch (error) {
          if (!(error instanceof MembershipUnavailable)) throw error;
          return this.manager(key, error.notice + " Подключение осталось выключенным.");
        }
      }
      this.decision(input, this.binding());
      this.pilot.control!.set(action.controlRevision!, enable);
      this.attached?.close();
      delete this.attached;
      this.invalidate();
      this.store.setValue("oc-model-card:" + b.id, null);
      this.store.setValue("oc-model-choice:" + b.id, null);
      return this.manager(key, enable ? "Подключение включено. Жду связи с Desktop и сверю историю. Проверка — /opencode." : disconnected);
    }
    if (b && compact) return this.reviewCompact(input, key, b, compact, action.kind);
    if (action.kind === "bind") {
      if (this.pairing) return this.manager(key, checkingMarker);
      if (!this.readyToBind()) return this.manager(key, offlinePilot);
      try { await this.bind(code, action.until); }
      catch (error) {
        if (this.pilot.renewal && error instanceof HistoryGap)
          return this.manager(key, "Не удалось подтвердить историю OpenCode, результаты запросов или границу VK. Новый допуск не включён. Нужна сверка.");
        if (this.store.byPeer(this.pilot.peerId)) return this.manager(key, reservedByCodex);
        if (error instanceof ChatBoundaryUnavailable)
          return this.manager(key, "Не удалось подтвердить номер последнего сообщения VK. Беседа не подключена. Проверь доступ бота и наличие сообщения в свободной беседе. Во время подключения ничего туда не отправляй.");
        if (error instanceof MembershipUnavailable)
          return this.manager(key, error.notice + (error.reason === "lookup" ? " Подключение не выполнено." :
            " Для подключения нужны только владелец и бот."));
        throw error;
      }
      // The marker's outcome gets a single private reply when it settles.
      // An interim instruction to wait must not survive an aborted attempt.
      if (!this.pairing) this.manager(key, "Пилот OpenCode подключён.");
      return;
    }
    if (!b || !op) throw Error("Missing operation");
    if (action.kind === "check") {
      await this.observe(b);
      const current = this.blocking(b);
      return this.manager(key, this.report(b), current ? this.options(current) : undefined);
    }
    if (action.kind === "warn") return this.manager(key,
      "OpenCode ещё может выполнить прежний запрос. Закрыть ожидание без отмены и повторной отправки?",
      [this.button("Закрыть без повтора", "release", op)]);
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

  private requireLive(b: OpenCodeBinding, client: Link, receipt?: Receipt) {
    const current = this.binding();
    if (!this.exchanging() || !this.active(b) || client !== this.pilot.connection() || current?.id !== b.id || current.revision !== b.revision ||
        (receipt && this.pilot.control && receipt.connection !== client.epoch))
      throw Error("Stale pilot link");
  }

  private async observe(b: OpenCodeBinding, models = false) {
    await this.members();
    const client = this.pilot.connection();
    if (!client) throw Error("Offline");
    if (client !== this.attached) {
      this.attached?.close();
      delete this.attached;
      if (this.observedEpochs.has(client.epoch)) throw Error("Repeated connection");
      this.observedEpochs.add(client.epoch);
      const saved = this.journal.boundary(b.id);
      if (!isDeepStrictEqual(await client.attach(saved), saved)) throw new HistoryGap("Changed checkpoint");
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
      this.publish(b, snap);
      this.status(b, snap.status, snap.unresolved ? "ambiguous" : undefined, snap);
    });
    return { client, snap, bindingId: b.id, confirmedOperations };
  }

  private publish(b: OpenCodeBinding, snap: SessionSnapshot) {
    const window = this.journal.window(b);
    const keys = new Set(snap.checkpoint.observed.slice(window?.observed ?? 0).map(x => x.id));
    const sent = new Map(snap.finals.map(m => [m.id, m]));
    const steps = new Map((b.ownerText ? snap.progress : []).map(m => [m.id, m]));
    const factKey = (id: string) => "oc-fact:" + b.id + ":" + b.revision + ":" + id;
    const body = (m: { parentID?: string | undefined; text: string }) => JSON.stringify([m.parentID, m.text.trim()]);
    const finalBodies = new Set(snap.finals.map(body));
    const finished = new Set(snap.finals.filter(m => m.parentID && this.store.getValue(factKey(m.id)) === "final")
      .map(m => m.parentID));
    const posted = new Set<string>();
    const other = new Map(snap.outcomes.map(m => [m.id, m]));
    const earlier = new Set<string>();
    for (const id of keys) {
      const step = steps.get(id);
      const item = sent.get(id);
      const outcome = other.get(id);
      const state = outcome?.state;
      // A parent from before the admission boundary, or an unresolved
      // partial message, is insufficient to attribute an outbound fragment.
      const parentID = step?.parentID ?? item?.parentID ?? outcome?.parentID;
      if (window && (!parentID || !earlier.has(parentID))) {
        if (!step && !item && !outcome) earlier.add(id);
        continue;
      }
      const parent = parentID && earlier.has(parentID) && state !== "unresolved" ? parentID : undefined;
      earlier.add(id);
      if (!item && !step && !state) continue;
      const key = factKey(id);
      const previous = this.store.getValue<string>(key);
      if (step) {
        const signature = body(step);
        if (previous === "progress") { posted.add(signature); continue; }
        if (previous || posted.has(signature) || finished.has(step.parentID) || finalBodies.has(signature) ||
          this.pilot.permitsOutput?.(step.text) === false) continue;
        const parts = publicParts("OpenCode · ход работы\n\n" + step.text);
        if (!parts.length) continue;
        parts.forEach((text, i) => this.queue(b, id + ":progress:" + i, { text }, parent));
        this.store.setValue(key, "progress");
        posted.add(signature);
        continue;
      }
      const fact = item ? "final" : state!;
      if (previous === fact) continue;
      if (previous && previous !== "unresolved") throw new HistoryGap("Changed final");
      if (item) {
        if (item.parentID) finished.add(item.parentID);
        const proofKey = "oc-model-proof:" + b.id + ":" + parent;
        const chosen = b.models && parent && this.store.getValue<string>(proofKey);
        if (chosen && b.models && b.models.ids.includes(chosen)) {
          const verified = item.verifiedModel === chosen && this.journal.recordedIds(b.id).has(parent!);
          this.queue(b, id + ":model", { text: verified
            ? "Подтверждена модель " + b.models.providerID + "/" + chosen + "."
            : "Выбранная модель не подтверждена. Проверь ответ в OpenCode." }, parent);
          this.store.setValue(proofKey, null);
        }
        const text = item.parentID && posted.has(body(item)) ?
          "OpenCode завершил работу. Итог совпадает с ранее присланным сообщением о ходе работы." : item.text;
        const parts = this.pilot.permitsOutput?.(item.text) === false ? [] : publicParts(text);
        if (!parts.length) this.queue(b, id + ":withheld", { text: "Ответ оставлен в OpenCode. Проверка текста для VK не пройдена." }, parent);
        parts.forEach((text, i) => this.queue(b, id + ":final:" + i, {
          text, ...(b.ownerText && i === parts.length - 1
            ? { buttons: [{ label: "Меню", action: taskAction(b, window?.tag, "home") }] } : {}),
        }, parent));
      } else if (state) this.queue(b, id + ":" + state, { text: outcomeText[state] }, parent);
      this.store.setValue(key, fact);
    }
  }

  private async reviewCompact(input: BridgeInput, key: string, b: OpenCodeBinding, op: CompactAttempt, kind: Decision) {
    const { snap } = await this.observe(b);
    if (!this.journal.compaction(b.id)) return this.manager(key, this.report(b));
    if (snap.status !== "idle" || snap.unresolved || !snap.compact)
      return this.manager(key, "Сессия ещё занята или требует сверки. Ожидание продолжается.");
    if (kind === "compact-warn") return this.manager(key,
      "Сжатие могло начаться. Проверь сессию в OpenCode. Закрыть ожидание без повторного запуска? Это не отменяет сжатие.",
      [this.button("Закрыть без повтора", "compact-release", { ...op, revision: 1 })]);
    this.store.atomic(() => {
      if (kind !== "compact-release" || this.decision(input, this.binding()).compact?.id !== op.id) throw Error("Stale compact");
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

  private async compact(input: BridgeInput, key: string, r: Receipt, b: OpenCodeBinding, button?: string) {
    const deadline = this.journal.dispatchDeadline(r);
    const refuse = () => this.commandReply(b, input, key, r, { text: this.now() >= deadline
      ? "Срок команды /compact истёк. Сжатие не запущено."
      : "Сжатие не запущено. Проверь свободную сессию и обнови /menu." });
    if (r.blocked || this.blocking(b) || this.journal.compaction(b.id) || this.now() >= deadline) return refuse();
    const { client, snap } = await this.observe(b);
    const after = this.readyForCompact(b, client, snap);
    if (!after || !client.compact) return refuse();
    await this.members();
    const op = this.store.atomic(() => {
      this.requireLive(b, client, r);
      const at = this.now();
      if (at >= deadline || this.blocking(b) || !this.store.currentInput(input)) return;
      if (button) {
        const permit = this.store.getValue<CompactButton>(button);
        if (!permit || permit.after !== after || permit.bindingId !== b.id || permit.generation !== b.revision ||
            permit.epoch !== client.epoch || permit.until <= at) return;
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
      reconcile: () => this.observe(b),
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

  // Recovery can deliver older messages after a choice or a prompt. Keep
  // these positions even after the choice is consumed or the bridge restarts.
  private modelOrder(b: OpenCodeBinding): ModelOrder {
    return this.store.getValue<ModelOrder>("oc-model-order:" + b.id) ?? { chosen: b.floor, submitted: b.floor };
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

  // One short-lived choice for the next VK prompt. Never change Desktop
  // defaults. Refreshing the card invalidates its old single-use buttons.
  private async chooseModel(input: BridgeInput, key: string, r: Receipt, b: OpenCodeBinding, action?: string) {
    const grant = b.models!;
    const cardKey = "oc-model-card:" + b.id;
    const back = { label: "Меню задачи", action: taskAction(b, this.journal.window(b)?.tag, "home") };
    const reply = (text: string, buttons: Button[] = []) =>
      this.commandReply(b, input, key, r, { text, buttons: [...buttons, back] });
    const stale = () => reply("Выбор модели устарел. Открой /model ещё раз.");
    const unavailable = () => reply("Выбор модели недоступен. Проверь подключение и дождись свободной сессии в OpenCode.");
    const deadline = this.journal.dispatchDeadline(r);
    const expired = () => reply("Срок команды /model истёк. Выбор модели не изменён.");
    if (this.now() >= deadline) return expired();
    const button = action?.startsWith("oc:model:") ? action : undefined;
    const card = button && this.store.getValue<ModelCard>(cardKey);
    if (button && (!card || !card.actions.includes(button) || card.until <= this.now())) return stale();
    if (r.blocked || this.blocking(b)) return unavailable();
    const requested = card ? card.ids[card.actions.indexOf(button!)] :
      action ? undefined : input.text.trim().split(/\s+/u).slice(1).join(" ") || undefined;
    const id = card ? requested : grant.ids.find(value => grant.providerID + "/" + value === requested);
    if (requested && !id) return reply("Модель недоступна. Выбери точный идентификатор из /model без дополнительных параметров.");
    const { client, snap } = await this.observe(b, true);
    const list = this.selectableModels(b, snap);
    if (!list || (id && !list.ids.includes(id))) return unavailable();
    await this.members();
    const order = this.modelOrder(b);
    // A VK callback has no message position of its own. Bound it by the
    // visible card and the current end of the same owner's conversation.
    const position = id && input.action ? await this.chat.pilotFloor!(b.peerId) : messagePosition(input);
    if (position === "hidden") return reply("VK не показывает позицию нажатия. Для выбора отправь /model " + grant.providerID + "/" + id);
    if (id && (!Number.isSafeInteger(position) || position <= Math.max(order.chosen, order.submitted))) return stale();
    if (card) {
      if (!card.delivery || card.epoch !== client.epoch) return stale();
      const handle = this.store.deliveryHandle(card.delivery);
      if (handle?.peerId !== b.peerId || !Number.isSafeInteger(handle.conversationMessageId) ||
          handle.conversationMessageId <= (this.journal.window(b)?.floor ?? b.floor) || handle.conversationMessageId > position ||
          (!input.action && handle.conversationMessageId === position)) return stale();
    }
    this.requireLive(b, client, r);
    if (this.now() >= deadline) return expired();
    if (!this.store.currentInput(input) || this.blocking(b) ||
        (card && (card.after !== list.after || card.until <= this.now()))) return stale();
    const stamp = { after: list.after, epoch: client.epoch, until: this.now() + 120_000 };
    this.store.atomic(() => {
      if (id) {
        this.store.setValue("oc-model-order:" + b.id, { ...order, chosen: position } satisfies ModelOrder);
        this.store.setValue(cardKey, null);
        this.store.setValue("oc-model-choice:" + b.id, { ...stamp, id } satisfies ModelChoice);
        return reply("Для следующего сообщения из VK выбрана " + grant.providerID + "/" + id +
          ". Отправь его в течение двух минут. Сверю модель по ответу OpenCode.");
      }
      const actions = list.ids.map(() => "oc:model:" + randomUUID());
      this.store.setValue(cardKey, { ...stamp, delivery: deliveryKey(b, r.operationId), ids: list.ids, actions } satisfies ModelCard);
      const commands = list.ids.map(value => "/model " + grant.providerID + "/" + value);
      reply("OpenCode · стандартный режим\nМодель последнего запроса — " +
        grant.providerID + "/" + snap.selection.model.modelID +
        "\nВыбери модель для следующего сообщения из VK.\n" + commands.join("\n"),
        actions.map((action, i) => ({ action, label: (i + 1) + ". " + list.ids[i]!.slice(0, 32) })));
    });
  }

  private commandReply(b: OpenCodeBinding, input: BridgeInput, key: string, r: Receipt, view: View) {
    this.store.atomic(() => {
      if (!input.action && input.editOfMessageId === undefined) this.store.setValue("oc-command:" + r.operationId, key);
      this.queue(b, r.operationId, view);
    });
  }

  private async filesFor(input: BridgeInput, b: OpenCodeBinding, client: Link, deadline: number) {
    const check = () => {
      this.requireLive(b, client);
      if (!this.store.currentInput(input) || this.now() >= deadline) throw Error("Expired file batch");
    };
    check();
    const remote = await this.chat.pilotFiles!(input);
    if (!remote.length || remote.length > fileCount) throw Error("Invalid file count");
    let remaining = fileBytes;
    const files = [];
    for (const file of remote) {
      const size = file.sizeBytes;
      if (!remaining || (size !== undefined && (!Number.isSafeInteger(size) || size < 1 || size > remaining)))
        throw Error("Invalid file size");
      await this.members();
      check();
      const bytes = await downloadVkFile(file.url, remaining, Math.min(30_000, deadline - this.now()));
      check();
      if (size !== undefined && bytes.length !== size) throw Error("Incomplete file");
      remaining -= bytes.length;
      files.push(encodeFile(bytes, files.length + 1, file.kind === "image"));
    }
    return files;
  }

  private async taskMenu(b: OpenCodeBinding, tag: string | undefined, page: TaskPage, blocked: boolean): Promise<View> {
    const button = (label: string, target: TaskPage): Button => ({ label, action: taskAction(b, tag, target) });
    const back = button("Меню задачи", "home");
    const refresh = button("Обновить", page);
    if (page === "help") {
      const commands = ["OpenCode · Команды", "/menu — меню задачи", "/status — состояние связи и доставки",
        "/session — сведения о сессии"];
      if (b.models) commands.push("/model — выбрать модель для следующего сообщения");
      if (b.compact) commands.push("/compact — сжать контекст свободной сессии");
      if (b.files) commands.push("К тексту можно приложить до 10 файлов PNG, JPEG, WebP или PDF, всего до 1 МБ.");
      commands.push(b.ownerText ? "Обычное сообщение продолжает сессию. Во время работы оно передаётся как уточнение."
        : "В этой беседе принимаются только контрольные сообщения.");
      commands.push("Управление подключением — /opencode в личном чате с ботом.");
      if (this.creationEnabled(b)) commands.push("Новая сессия — /opencode new " + this.code + " в личном чате с ботом.");
      return { text: commands.join("\n"), buttons: [back] };
    }

    const current = await this.observe(b, !!b.models && page !== "session").catch(error => this.lost(b, error));
    if (current && (current.snap.status === "question" || current.snap.status === "permission"))
      return { text: this.report(b) + "\nПосле ответа обнови состояние.", buttons: [refresh] };
    const snap = current?.snap;
    const { state, text, last } = this.currentStatus(b);
    const buttons: Button[] = [];
    const held = blocked || this.blocking(b) || this.journal.compaction(b.id) || last?.issue;
    const idle = !held && snap?.status === "idle" && !this.awaiting(b, snap, this.now());
    const selectable = idle && this.selectableModels(b, snap);
    if (page !== "session") {
      if (page === "status") buttons.push(refresh);
      if (selectable) buttons.push({ label: "Модель", action: modelMenuAction(b, tag) });
      if (page === "home")
        buttons.push(refresh, button("Статус", "status"), button("О сессии", "session"), button("Команды", "help"));
      const after = current && !held && this.readyForCompact(b, current.client, current.snap);
      if (current && after) {
        const action = "oc:compact:" + randomUUID();
        this.store.setValue(action, { bindingId: b.id, generation: b.revision, after, epoch: current.client.epoch,
          until: this.now() + 120_000 } satisfies CompactButton);
        buttons.push({ label: "Сжать контекст", action });
      }
      if (page === "status") return { text: this.report(b), buttons: [...buttons, back] };
    }

    const project = projectLabel(this.pilot);
    const selection = snap?.selection;
    const model = selection?.model;
    // A session without model selection can still report its last request.
    // Apply the same public ID limits even when no catalog was granted.
    const name = model && modelGrant.safeParse({ providerID: model.providerID, ids: [model.modelID] }).success
      ? model.providerID + "/" + model.modelID : undefined;
    const agent = selection?.agent;
    const title = page === "session" ? "OpenCode " + b.target.version + " · Сессия" : "OpenCode · Меню задачи";
    const lines = taskCardLines(title, text[state], name, current && !protectedText(project) ? project : undefined);
    if (agent && /^[\p{L}\p{N}_.-]{1,64}$/u.test(agent) && !protectedText(agent)) lines.push("Агент: " + agent);
    if (page === "session") {
      if (snap) lines.push("Сообщений в истории: " + snap.count, "Модель и агент указаны по последнему запросу.");
      if (snap) lines.push("Сессия: …" + b.target.sessionID.slice(4).slice(-8));
      else lines.push(this.report(b));
      return { text: lines.join("\n"), buttons: [refresh, back] };
    }
    const choice = b.models && this.store.getValue<ModelChoice>("oc-model-choice:" + b.id);
    const stale = choice && !(selectable && current && this.currentChoice(b, current.client, current.snap, choice));
    if (choice && b.models && !stale)
      lines.push("Следующий ход: " + b.models.providerID + "/" + choice.id + " · только для одного сообщения из VK");
    const detailed = held || !current || (state === "idle" && !idle);
    if (!detailed) lines.push("OpenCode Desktop подключён.", this.deliveryStatus(b, this.now()).detail);
    lines.push("");
    if (detailed) lines.push(this.report(b));
    if (stale) lines.push("Выбор модели устарел. Перед отправкой выбери модель заново через /model.");
    else if (current && !detailed && (current.snap.count + 2 > sessionHistoryLimit || current.snap.selection.model.variant))
      lines.push("Продолжи в OpenCode Desktop. Ввод из VK для этой сессии сейчас недоступен.");
    else if (!detailed && state === "busy" && b.ownerText) lines.push("Отправь уточнение сообщением в эту беседу.");
    else if (!detailed && idle) lines.push(b.ownerText ? "Сообщение в беседе продолжает эту задачу." : "Принимаются только контрольные сообщения.");
    if (b.ownerText && !b.models) lines.push("Смена модели из VK для этой сессии не включена.");
    else if (b.models && idle && !selectable && !stale) lines.push("Выбор модели сейчас недоступен. Обнови меню после проверки провайдера.");
    return { text: lines.join("\n").trimEnd(), buttons };
  }

  private async send(input: BridgeInput, key: string, r: Receipt, b: OpenCodeBinding) {
    const refuse = (text: string, buttons?: readonly Button[]) => {
      const pending = this.journal.operation(r.operationId);
      if (pending?.state === "prepared") this.journal.move(pending, "cancelled");
      this.commandReply(b, input, key, r, { text, ...(buttons ? { buttons } : {}) });
    };
    if (input.senderId !== b.owner || input.conversationTitle !== undefined) return;
    if (!input.action && input.editOfMessageId === undefined) {
      const id = messagePosition(input);
      if (!Number.isSafeInteger(id) || id <= (this.journal.window(b)?.floor ?? b.floor)) return;
    }
    if (input.replyToMessageId !== undefined || (!input.action && /^\/(?:answer|approve|reject)(?:\s|$)/iu.test(input.text.trim())))
      return refuse("На вопросы и запросы разрешений отвечай в OpenCode Desktop. Сообщение не отправлено.");
    const attached = input.hasAttachments && input.pilotFileBatch && b.files && this.chat.pilotFiles &&
      input.vkSentAtMs && !input.action && input.text.trim() && !input.text.trimStart().startsWith("/");
    if (((input.hasAttachments || input.pilotFileBatch) && !attached) || input.attachments?.length ||
        input.attachmentError || input.editOfMessageId !== undefined || input.mergedEventIds)
      return refuse(b.files ? "Запрос не отправлен. Пришли текст с прямыми вложениями без команды, ответа или пересылки. Допустимы PNG, JPEG, WebP и PDF, до 10 файлов и 1 МБ суммарно." :
        "Пилот OpenCode принимает отдельные текстовые сообщения. Запрос не отправлен.");
    const tag = this.journal.window(b)?.tag;
    const page = taskPage(input, b, tag);
    if (page === "stale") return refuse("Кнопка недоступна. Открой /menu в этой беседе.");
    if (page) {
      const view = await this.taskMenu(b, tag, page, !!r.blocked);
      return refuse(view.text, view.buttons);
    }
    const models = modelMenuAction(b, tag);
    if (this.pilot.control) {
      const current = this.pilot.connection();
      if (!current || r.connection !== current.epoch || (input.vkSentAtMs !== undefined &&
        (current.connectedAt === undefined || input.vkSentAtMs < current.connectedAt)))
        return refuse("При получении сообщения связь с OpenCode отсутствовала или сменилась. Запрос не отправлен.");
    }
    const command = input.text.trimStart().split(/\s+/u, 1)[0]!.toLowerCase();
    const button = input.action ?? /^\/button\s+(oc:(?:compact|model|models):[0-9a-f-]{36})$/u.exec(input.text.trim())?.[1];
    if (b.models && ((!input.action && command === "/model") || button === models ||
        (button && /^oc:model:[0-9a-f-]{36}$/u.test(button)))) return this.chooseModel(input, key, r, b, button);
    if (b.compact && ((!input.action && input.text.trim() === "/compact") || (button && /^oc:compact:[0-9a-f-]{36}$/u.test(button))))
      return this.compact(input, key, r, b, button);
    if (b.compact && !input.action && command === "/compact") return refuse("Пришли /compact отдельно, без параметров.");
    if (!input.action && command === "/new" && this.creationEnabled(b))
      return refuse("Чтобы создать сессию в этом проекте, отправь /opencode new " + this.code + " в личном менеджере.");
    if (!input.action && unsupported.has(command)) return refuse("OpenCode · " + command + "\n" + unsupported.get(command));
    if (input.action || command.startsWith("/") || !input.text.trim() || input.text.length > 8192 ||
      this.pilot.permitsInput?.(input.text) === false) return refuse("Эта команда или тип ввода недоступны в пилоте OpenCode.");
    if (this.journal.compaction(b.id)) return refuse("Жду подтверждения сжатия. Новый запрос не отправлен и не поставлен в очередь.");
    if (r.blocked || this.blocking(b)) return refuse("Прежний запрос требует сверки в /opencode. Новый запрос не отправлен и не поставлен в очередь.");
    const expired = "Срок отправки истёк. Запрос не отправлен.";
    if (this.now() >= this.journal.dispatchDeadline(r)) return refuse(expired);
    const order = b.models && this.modelOrder(b);
    const position = messagePosition(input);
    if (order && position <= order.chosen)
      return refuse("Сообщение пришло из истории до выбора модели. Запрос не отправлен.");
    const choiceKey = "oc-model-choice:" + b.id;
    const choice = b.models && this.store.getValue<ModelChoice>(choiceKey);
    const { client, snap } = await this.observe(b, !!choice);
    if (snap.status === "question" || snap.status === "permission") return refuse(waitingNotice(snap.status));
    const changed = "Выбор модели устарел. Запрос не отправлен. Сначала выбери модель через /model.";
    if (choice && !this.currentChoice(b, client, snap, choice)) return refuse(changed);
    if (snap.status === "compacting") return refuse("OpenCode сжимает контекст. Запрос не отправлен и не поставлен в очередь.");
    const capacity = "Достигнут предел проверяемой истории OpenCode. Запрос не отправлен. Продолжи в приложении.";
    if (snap.count + 2 > sessionHistoryLimit) return refuse(capacity);
    if (snap.status === "retry" || snap.selection.model.variant || snap.unresolved)
      return refuse("Состояние сессии OpenCode требует проверки. Запрос не отправлен.");
    const selection = choice && b.models ?
      { agent: snap.selection.agent, model: { providerID: b.models.providerID, modelID: choice.id } } : snap.selection;
    const prior = this.journal.operation(r.operationId);
    if (prior && prior.state !== "prepared")
      return refuse("Операция уже зарегистрирована. Повторной отправки нет. Проверь /status.");
    if (prior && (attached || prior.input.parts.length > 1))
      return refuse("Исходные вложения недоступны. Запрос не отправлен. Пришли текст и файлы вместе ещё раз.");
    const plain = prepareText(input.text, selection);
    let payload = prior ? textInputSchema.parse(prior.input) : plain;
    if (attached) {
      try {
        payload = withFiles(plain, await this.filesFor(input, b, client, this.journal.dispatchDeadline(r)));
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
      if (!this.store.currentInput(input) || this.blocking(b) || this.journal.compaction(b.id) ||
        prepared.bindingId !== b.id || prepared.generation !== b.revision || prepared.input.parts[0].text !== input.text ||
        this.store.inputState(key) !== "preparing") throw Error("Stale dispatch");
      if (choice) {
        if (this.now() >= choice.until || !isDeepStrictEqual(choice, this.store.getValue(choiceKey))) return;
        this.store.setValue(choiceKey, null);
        this.store.setValue("oc-model-proof:" + b.id + ":" + prepared.input.messageID, choice.id);
      }
      if (order) this.store.setValue("oc-model-order:" + b.id,
        { ...order, submitted: Math.max(order.submitted, position) } satisfies ModelOrder);
      this.store.markInputSending([key]);
      return this.journal.move(prepared, "dispatching", { epoch: client.epoch, until: this.now() + 20_000 });
    });
    if (!op) return refuse(this.now() >= prepared.expires ? expired : changed);
    const result = await dispatchOperation<false | DesktopWait>(op, {
      submit: async () => {
        const attempted = await client.submit(payload, choice?.after);
        this.requireLive(b, client);
        return attempted !== undefined ? { kind: "refused", reason: attempted } : { kind: "check" };
      },
      reconcile: () => this.observe(b),
    });
    if (result.kind === "confirmed") return;
    if (result.kind === "refused") return this.store.atomic(() => {
      this.journal.move(op, "cancelled");
      if (choice) {
        this.store.setValue("oc-model-proof:" + b.id + ":" + op.input.messageID, null);
        this.store.setValue(choiceKey, { ...choice, until: 0 });
      }
      if (result.reason === false)
        refuse(attached ? "Запрос с файлами не отправлен. Проверь сессию, поддержку вложений у текущей модели и свободное место в истории OpenCode." :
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
        " не подтверждена. Повторная отправка отключена.", this.options(op));
      this.store.setValue("oc-alert:" + key, true);
    });
  }

  handle(input: BridgeInput, key: string): Promise<void> {
    return this.serial(async () => {
      const r = this.journal.receipt(key);
      if (!r || !this.store.atomic(() => {
        if (!this.store.claimInput(key)) return false;
        if (r.provider === "opencode") this.store.markInputPreparing([key]);
        return true;
      })) return;
      try {
        const allowed = this.allowed();
        if (r.provider === "opencode" && (r.inactive || !this.exchanging())) {
          const reason = allowed && isTaskMenuRequest(input) && this.pilot.control && !this.pilot.control.state().enabled
            ? disconnected : allowed && this.pilot.conflicting?.() ? conflicting : notAdmitted;
          return declineInactive(this.store, this.access, input, r, reason);
        }
        if (!allowed || !this.store.currentInput(input)) throw Error("Stale route");
        if (input.senderId !== this.access.ownerId) return;
        if (input.peerId === this.access.ownerId) {
          if (input.hasAttachments || input.attachments?.length || input.attachmentError || input.editOfMessageId !== undefined)
            return this.manager(key, "Отправь /opencode отдельным сообщением.");
          await this.manage(input, key);
        } else {
          const b = this.binding();
          if (!b || b.id !== r.bindingId || r.provider !== "opencode" || b.peerId !== input.peerId) throw Error("Wrong destination");
          if (!this.active(b)) return declineInactive(this.store, this.access, input, r);
          await this.send(input, key, r, b);
        }
      } catch (error) {
        const op = this.journal.operation(r.operationId);
        if (error instanceof HistoryGap || error instanceof MembershipUnavailable) {
          const b = this.binding();
          if (b && (input.peerId === this.access.ownerId || b.id === r.bindingId)) this.lost(b, error);
        }
        if (op?.state === "prepared") this.journal.move(op, "cancelled");
        if (op?.state === "dispatching") {
          this.journal.move(op, "still_unknown");
          this.store.finishInput(key, true);
        }
        if (r.provider === "opencode" && !this.allowed())
          return declineInactive(this.store, this.access, input, r);
        if (op?.state !== "recorded") this.manager(key, error instanceof HistoryGap ?
          "Историю нужно сверить. Открой /opencode в личном менеджере." : input.action ? "Действие недоступно. Проверь /opencode." :
          this.store.inputState(key) === "uncertain" ? "Запись OpenCode требует сверки." :
          error instanceof MembershipUnavailable ? error.notice + " Запрос не отправлен." : unavailable);
      } finally {
        if (!this.store.inputSettled(key)) this.store.finishInput(key);
      }
    });
  }

  sync() {
    return this.serial(async () => {
      if (this.pairing) return this.settleMarker();
      const b = this.binding();
      if (!b || !this.exchanging() || !this.active(b)) return;
      try { await this.observe(b); }
      catch (error) { this.lost(b, error); }
      // A crash can leave dispatching without the normal interactive receipt.
      const op = this.blocking(b);
      if (op) this.notifyUnknown(op);
    });
  }

  invalidate() { this.nextCheck = 0; this.changes++; }

  pollIfDue(): boolean {
    const now = this.now();
    // An observed revocation permanently invalidates this attempt. Allow
    // local cleanup even if the grant has not returned on the next tick.
    if (!this.exchanging() && !this.pairing) return false;
    if (this.checking || (now < this.nextCheck && this.nextCheck - now <= 10_000)) return false;
    this.checking = true;
    // A change during this read marks another observation due. A missing
    // change notification is still covered by the periodic history check.
    this.nextCheck = now + 10_000;
    void this.sync().catch(() => {}).finally(() => { this.checking = false; });
    return true;
  }

  async stop() {
    this.stopped = true;
    this.attached?.close();
    this.pairing?.client.close();
    await this.tail;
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
      if (!b) return { name: "opencode", state: "degraded",
        detail: this.store.byPeer(this.pilot.peerId) ? reservedByCodex : "Ожидается подключение в /opencode." };
      return this.summary(b);
    } catch { return { name: "opencode", state: "failed", detail: "Назначение OpenCode требует проверки." }; }
  }

  ownsDelivery(d: Delivery, cmid?: number) {
    if (d.bindingId === null) return !d.firstView && d.peerId === this.pilot.peerId && this.markerCurrent(d.key) &&
      isDeepStrictEqual(d.view, { text: this.pairing!.text, silent: true }) &&
      (cmid === undefined || (Number.isSafeInteger(cmid) && cmid > 0));
    const b = this.binding();
    return !!b && this.exchanging() && this.active(b) && b.id === d.bindingId && b.peerId === d.peerId &&
      d.key.startsWith(["oc", b.id, b.revision, ""].join(":")) &&
      (cmid === undefined || cmid > Math.max(this.journal.window(b)?.floor ?? 0, this.journal.deliveryFloor(b, d.key)));
  }
}

// Exactly one shared VK gateway. Each selected session has its own serialized
// writer, checkpoint and observer. Navigation never queues a read of another
// session, and the order of entries in configuration has no authority.
export class OpenCodeRouter {
  private readonly routes: SessionRoute[];
  private stopped = false;
  private readonly peers = new Map<number, SessionRoute>();
  private readonly codes = new Map<string, SessionRoute>();
  private nextRoute = 0;

  constructor(private readonly access: OwnerAccess, private readonly store: BridgeStore, private readonly chat: BridgeChat,
    config: OpenCodePilot | readonly OpenCodePilot[], now: () => number = Date.now) {
    const pilots: readonly OpenCodePilot[] = "peerId" in config ? [config] : config;
    checkCatalog(pilots);
    this.routes = pilots.map(pilot => new SessionRoute(access, store, chat, pilot, () => this.readbackNotice(), now));
    for (const route of this.routes) {
      if (this.codes.has(route.code)) throw Error("Ambiguous OpenCode selection");
      this.peers.set(route.pilot.peerId, route);
      this.codes.set(route.code, route);
    }
    store.openCode!.scopeToCatalog(destination => {
      const route = this.peers.get(destination.peerId);
      return !!route && route.matches(destination) && route.exchanging() && route.active(destination);
    }, peer => this.peers.get(peer)?.inputConnection());
  }

  private entries() { return this.routes.filter(route => route.allowed()); }

  private control(action: string) {
    if (!/^oc:[0-9a-f-]{36}$/u.test(action)) return;
    const saved = this.store.getValue<Action>(action);
    return saved ? this.routes.find(route => route.owns(saved) && route.allowed()) : undefined;
  }

  availableAction(input: BridgeInput, action: string) {
    if (input.peerId !== this.access.ownerId || input.senderId !== this.access.ownerId) return false;
    if (action === "oc:menu") return true;
    if (action.startsWith("oc:pick:")) return !!this.codes.get(action.slice(8))?.allowed();
    if (action.startsWith("oc:project:")) return hasCatalogProject(this.entries(), action.slice(11));
    return this.control(action)?.availableAction(input, action) ?? false;
  }

  private listKey(routes: readonly SessionRoute[]) {
    return "oc-private:list:" + routes.map(r => r.code).sort().join(",") + ":";
  }

  private readbackKey(d: Delivery) {
    return ["oc-readback", this.access.groupId, this.access.ownerId, d.peerId, d.bindingId, d.id, d.revision].join(":");
  }

  readbackBlocked(d: Delivery) {
    return !!d.firstView && !!this.store.getValue<string>(this.readbackKey(d));
  }

  private denials() {
    return this.store.pendingDeliveries().flatMap(d => {
      if (!d.firstView || !this.accepts(d)) return [];
      const key = this.readbackKey(d);
      const nonce = this.store.getValue<string>(key);
      return nonce ? [{ key, nonce, delivery: d }] : [];
    });
  }

  private readbackNotice() {
    const entry = this.denials()[0];
    if (!entry) return "";
    const where = entry.delivery.bindingId ? "в беседе " + entry.delivery.peerId : "в личном менеджере";
    return "VK запретил сверку доставки " + where + " (код 15). Повторной отправки не будет. " +
      "После восстановления доступа проверь квитанцию командой\n/opencode verify " + entry.nonce + "\n\n";
  }

  private finish(input: BridgeInput, key: string, view?: View, options: { verify?: string; renderedFor?: string } = {}) {
    this.store.atomic(() => {
      if (!this.store.claimInput(key)) return;
      const receipt = this.store.openCode!.receipt(key);
      if (receipt?.provider === "opencode") declineInactive(this.store, this.access, input, receipt);
      if (view && input.peerId === this.access.ownerId && input.senderId === this.access.ownerId &&
          this.store.currentInput(input)) {
        const { verify, renderedFor } = options;
        if (verify && receipt && receipt.provider !== "opencode") {
          const entry = this.denials().find(item => item.nonce === verify);
          if (entry) {
            // Keep firstView. Only the original readback is eligible, with
            // the same audience check and positive proof as before.
            this.store.setValue(entry.key, null);
            view = { text: "Сверка квитанции разрешена. Сообщение не отправляется заново. Состояние — /opencode." };
          }
        }
        const current = this.listKey(this.entries());
        // A grant can expire while the card is being rendered. Never tag
        // the earlier view with a different set of authorized sessions.
        if (renderedFor && current !== renderedFor) view = { text: "Список подключений изменился. Открой /opencode." };
        this.store.enqueue(current + key, this.access.ownerId, view);
      }
      this.store.finishInput(key);
    });
    return Promise.resolve();
  }

  handle(input: BridgeInput, key: string): Promise<void> {
    if (input.peerId !== this.access.ownerId) {
      const route = this.peers.get(input.peerId);
      return route ? route.handle(input, key) : this.finish(input, key);
    }
    if (input.senderId !== this.access.ownerId) return this.finish(input, key);
    const action = buttonCommand(input);
    const create = !action && newSessionCommand.exec(input.text.trim());
    if (create) {
      const entries = this.entries().filter(r => r.pilot.ownerText?.createSession);
      const selected = create[1] ? entries.find(r => r.code === create[1]!.toLowerCase()) :
        entries.length === 1 ? entries[0] : undefined;
      if (selected) return selected.handle(input, key);
      if (!create[1] && entries.length > 1)
        return this.finish(input, key, { text: "Выбери проект в /opencode и нажми «Новая сессия»." });
      return this.finish(input, key, { text: "Создание сессии OpenCode для этого проекта недоступно." });
    }
    const verify = !action && /^\/opencode verify ([0-9a-f]{16})$/u.exec(input.text.trim())?.[1];
    if (verify && Number.isSafeInteger(messagePosition(input)) && messagePosition(input) > 0 &&
        !input.hasAttachments && !input.attachments?.length && !input.attachmentError && input.editOfMessageId === undefined &&
        !input.mergedEventIds && input.replyToMessageId === undefined)
      return this.finish(input, key, { text: "Сверка недоступна. Открой /opencode." }, { verify });
    const code = action?.startsWith("oc:pick:") ? action.slice(8) :
      !action ? /^\/opencode\s+([0-9a-f]{16})$/iu.exec(input.text.trim())?.[1]?.toLowerCase() : undefined;
    const project = action ? /^oc:project:([0-9a-f]{16})$/u.exec(action)?.[1] :
      /^\/opencode\s+project\s+([0-9a-f]{16})$/iu.exec(input.text.trim())?.[1]?.toLowerCase();
    if (code) {
      const selected = this.codes.get(code);
      if (selected?.allowed()) return selected.handle({ ...input, action: "oc:menu" }, key);
    } else if (action && action !== "oc:menu" && !project) {
      const selected = this.control(action);
      if (selected) return selected.handle(input, key);
    } else if (!project && this.routes.length === 1 && this.routes[0]!.allowed()) {
      return this.routes[0]!.handle(input, key);
    } else if (project || action === "oc:menu" || input.text.trim() === "/opencode") {
      if (input.hasAttachments || input.attachments?.length || input.attachmentError || input.editOfMessageId !== undefined)
        return this.finish(input, key, { text: "Отправь /opencode отдельным сообщением." });
      const entries = this.entries();
      const view = catalogView(entries.map(route => ({
        pilot: route.pilot, code: route.code, status: route.catalogStatus(),
      })), project);
      return this.finish(input, key, { ...view, text: this.readbackNotice() + view.text }, { renderedFor: this.listKey(entries) });
    }
    return this.finish(input, key, { text: "Выбор недоступен. Открой /opencode." });
  }

  deliveryLane(d: Delivery): string {
    // Public fragments stay in peer order. An unacknowledged private alert
    // may hold later alerts about that operation, never a new owner command.
    if (d.bindingId) return d.bindingId;
    const alert = /^(oc-private:[0-9a-f]{16}:[0-9a-f-]{36}):(?:unknown|late)$/u.exec(d.key);
    return alert?.[1] ?? d.key;
  }

  accepts(d: Delivery): boolean {
    if (this.stopped || d.kind !== "send" || d.revision !== 1) return false;
    if (d.key.startsWith("oc:pair:")) return d.bindingId === null && !!this.peers.get(d.peerId)?.ownsDelivery(d);
    if (!d.key.startsWith("oc-private:")) return this.peers.get(d.peerId)?.exchanging() ?? false;
    if (d.peerId !== this.access.ownerId || d.bindingId !== null) return false;
    if (d.key.startsWith("oc-private:inactive:" + this.access.groupId + ":"))
      return [notAdmitted, disconnected, conflicting].includes(d.view.text) && !d.view.buttons;
    // Owner navigation is independent of any one session, including the
    // neutral response to an empty catalog. Never relay an outdated list.
    if (d.key.startsWith("oc-private:list:")) return d.key.startsWith(this.listKey(this.entries()));
    return this.codes.get(d.key.split(":", 3)[1] ?? "")?.allowed() ?? false;
  }

  async deliver(d: Delivery) {
    const route = d.key.startsWith("oc-private:") ? undefined : this.peers.get(d.peerId);
    const active = () => this.accepts(d) && this.store.isPending(d) && (!route || route.ownsDelivery(d));
    if (!active() || this.readbackBlocked(d)) throw Error("Inactive OpenCode delivery");
    const check = async () => {
      await route?.checkDeliveryMembers(d);
      if (!active()) throw Error("Stale delivery");
    };
    const send = () => this.chat.sendChecked!(d.peerId, d.view, d.id, async () => {
      await check();
      if (!this.store.openCode!.claimDelivery(d.id, d.revision, d.bindingId, d.peerId)) throw Error("Already attempted");
    });
    if (route && d.bindingId === null) {
      try {
        const receipt = await send();
        await check();
        if (receipt.peerId !== d.peerId || !route.ownsDelivery(d, receipt.conversationMessageId) ||
            !await this.chat.verifyPilotMarker!(receipt, d.view.text, d.id) || !active()) throw new ChatBoundaryUnavailable();
        route.invalidate();
        return receipt;
      } catch (error) {
        route.markerFailed(d.key);
        throw error;
      }
    }
    if (d.firstView) await check();
    const receipt = d.firstView ? await this.chat.findSent!(d.peerId, d.firstView, d.id).catch((error: unknown) => {
      if (error instanceof ChatHistoryDeniedError && this.store.isPending(d))
        this.store.setValue(this.readbackKey(d), randomUUID().replaceAll("-", "").slice(0, 16));
      throw error;
    }) : await send();
    if (!receipt || (route && !route.ownsDelivery(d, receipt.conversationMessageId))) throw Error("Unconfirmed VK delivery");
    return receipt;
  }

  async sync() {
    await Promise.all(this.routes.map(route => route.sync()));
  }

  // A single Desktop response can emit hundreds of part deltas. They
  // invalidate a snapshot, but must not each start a VK membership check.
  invalidate(source?: string) {
    for (const route of this.routes) if (!source || route.pilot.source === source) route.invalidate();
  }

  tick() {
    if (this.stopped) return;
    // One background read per shared one-second runtime tick. Rotate past
    // busy routes. Explicit inputs and delivery always recheck membership.
    for (let n = 0; n < this.routes.length; n++) {
      const route = this.routes[this.nextRoute]!;
      this.nextRoute = (this.nextRoute + 1) % this.routes.length;
      if (route.pollIfDue()) break;
    }
  }

  async stop() {
    this.stopped = true;
    await Promise.all(this.routes.map(route => route.stop()));
  }

  health(): HealthCheckResult {
    const current = this.routeHealth();
    const denied = this.denials().length;
    if (!denied) return current;
    return { ...current, state: current.state === "failed" ? "failed" : "degraded",
      detail: "VK запретил сверку доставки (код 15). Остановлено проверок — " + denied +
        ". После восстановления доступа открой /opencode в личном менеджере. " + current.detail };
  }

  private routeHealth(): HealthCheckResult {
    if (this.routes.length === 1) return this.routes[0]!.health();
    const checks = this.routes.map(route => ({ code: route.code, ...route.health() }));
    return { name: "opencode", state: checks.some(item => item.state === "failed") ? "failed" :
      checks.every(item => item.state === "ok") ? "ok" : "degraded",
      detail: checks.map(item => item.code + " · " + item.detail).join("\n") };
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
