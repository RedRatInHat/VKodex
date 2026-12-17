import { randomUUID } from "node:crypto";
import { basename } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { BridgeChat, BridgeInput, Button, Delivery, HealthCheckResult, OwnerAccess, View } from "../bridge/contracts.js";
import { isTaskMenuRequest } from "../bridge/contracts.js";
import type { BridgeStore } from "../bridge/store.js";
import type { OpenCodeBinding, OpenCodeJournal, Operation, Receipt } from "./journal.js";
import { HistoryGap, prepareText, type SessionSnapshot, type SessionTarget } from "./session.js";
import type { PilotClient } from "./pilot-client.js";

type Link = Pick<PilotClient, "epoch" | "attach" | "read" | "submit" | "close">;
export interface OpenCodePilot {
  readonly peerId: number; readonly source: string; readonly target: SessionTarget;
  readonly connection: () => Link | undefined;
  readonly authorized?: () => boolean;
  readonly permitsInput?: (text: string) => boolean;
  readonly permitsOutput?: (text: string) => boolean;
}
type Decision = "bind" | "check" | "wait" | "warn" | "release";
type Action = { kind: Decision; until: number; owner: number; destination: string; bindingId?: string;
  generation?: number; operation?: string; revision?: number };
class MembershipUnavailable extends Error {}
type Status = { at: number; confirmed?: number; issue?: "history" | "ambiguous"; state: SessionSnapshot["status"] | "offline" | "permissions" | "checking" };

const outcomeText = {
  unresolved: "Результат OpenCode требует сверки.",
  no_text: "OpenCode завершил работу без текстового ответа.",
  aborted: "Ход OpenCode прерван.",
  failed: "OpenCode сообщил об ошибке хода.",
};
const unavailable = "OpenCode сейчас недоступен. Запрос не отправлен.";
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
  if (/-----BEGIN [\w ]*PRIVATE KEY-----|(?:password|authorization|cookie|api[_ -]?key|access[_ -]?token|пароль)\s*[:=]|(?:Bearer\s+|sk-|vk1\.a\.|gh[pousr]_)[a-zA-Z0-9_.\/+-]{8,}/iu.test(text) ||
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
  return input.action ?? /^\/button\s+(oc:(?:menu|[0-9a-f-]{36}))$/u.exec(input.text.trim())?.[1];
}

export function pilotCommand(input: BridgeInput): boolean {
  return /^\/opencode(?:\s|$)/iu.test(input.text.trim()) || !!buttonCommand(input)?.startsWith("oc:");
}

// One dedicated owner-only peer per pilot. All SDK operations (including
// event-driven resync) share a lane, independent of every Codex conversation.
export class OpenCodeRouter {
  private readonly journal: OpenCodeJournal;
  private readonly destination: string;
  private tail = Promise.resolve();
  private attached?: Link;
  private stopped = false;
  private nextCheck = 0;
  private checking = false;
  private readonly observedEpochs = new Set<string>();

  constructor(private readonly access: OwnerAccess, private readonly store: BridgeStore, private readonly chat: BridgeChat,
    private readonly pilot: OpenCodePilot, private readonly now: () => number = Date.now) {
    if (!store.openCode?.enabled || !chat.pilotMembers || !chat.pilotFloor || !chat.sendChecked || !chat.findSent ||
      !Number.isSafeInteger(pilot.peerId) || pilot.peerId <= 2_000_000_000) throw Error("OpenCode prerequisites unavailable");
    this.journal = store.openCode;
    this.destination = JSON.stringify([pilot.source, pilot.target, pilot.peerId, access.ownerId, access.groupId]);
  }

  private allowed() {
    return !this.stopped && this.pilot.authorized?.() !== false;
  }

  private binding() {
    const b = this.journal.bindings().find(item => item.peerId === this.pilot.peerId);
    if (b && (b.owner !== this.access.ownerId || b.group !== this.access.groupId || b.source !== this.pilot.source ||
      !isDeepStrictEqual(b.target, this.pilot.target))) throw Error("Different OpenCode destination");
    return b;
  }

  private async members() {
    const result: readonly number[] = await this.chat.pilotMembers!(this.pilot.peerId).catch(() => []);
    if (!this.allowed() || result.length !== 2 || !result.includes(this.access.ownerId) || !result.includes(-this.access.groupId))
      throw new MembershipUnavailable("Pilot membership unavailable");
  }

  private serial(job: () => Promise<void>): Promise<void> {
    const work = this.tail.then(job);
    this.tail = work.catch(() => {});
    return work;
  }

  private manager(key: string, text: string, buttons?: Button[]) {
    this.store.enqueue("oc-private:" + key, this.access.ownerId, { text, ...(buttons ? { buttons } : {}) });
  }

  private queue(b: OpenCodeBinding, key: string, view: View) {
    const id = ["oc", b.id, b.revision, key].join(":");
    this.store.atomic(() => {
      this.store.enqueue(id, b.peerId, view, b.id);
      const since = "oc-queued:" + id;
      if (this.store.getValue<number>(since) === null) this.store.setValue(since, this.now());
    });
  }

  private button(label: string, kind: Decision, op?: Operation): Button {
    const action = "oc:" + randomUUID();
    const value: Action = { kind, until: this.now() + 600_000, owner: this.access.ownerId, destination: this.destination,
      ...(op ? { operation: op.id, revision: op.revision, bindingId: op.bindingId, generation: op.generation } : {}) };
    this.store.setValue(action, value);
    return { label, action };
  }

  private options(op: Operation) {
    return [this.button("Проверить доставку", "check", op), this.button("Ждать", "wait", op),
      this.button("Закрыть без повтора", "warn", op)];
  }

  private status(b: OpenCodeBinding, state: Status["state"], issue?: Status["issue"]) {
    const key = "oc-state:" + b.id;
    const at = this.now();
    const previous = this.store.getValue<Status>(key);
    const verified = state === "idle" || state === "busy" || state === "retry";
    const confirmed = verified ? at : previous?.confirmed;
    // Only a successful observation of the original checkpoint clears a gap.
    const current = verified ? issue : issue ?? previous?.issue;
    this.store.setValue(key, { at, state, ...(current ? { issue: current } : {}),
      ...(confirmed !== undefined ? { confirmed } : {}) } satisfies Status);
  }

  private lost(b: OpenCodeBinding, error: unknown) {
    if (error instanceof HistoryGap) return this.status(b, "checking", "history");
    this.status(b, error instanceof MembershipUnavailable ? "permissions" : "offline");
  }

  private report(b: OpenCodeBinding): string {
    return this.summary(b).detail;
  }

  private summary(b: OpenCodeBinding): HealthCheckResult {
    const last = this.store.getValue<Status>("oc-state:" + b.id);
    const now = this.now();
    const link = this.pilot.connection();
    const fresh = last && now >= last.at && now - last.at < 30_000;
    const state = fresh && last.state === "permissions" ? "permissions" : !link ? "offline" :
      fresh && link === this.attached ? last.state : "checking";
    const text = { idle: "агент свободен", busy: "агент работает", retry: "агент ждёт повторного подключения",
      offline: "связь с приложением потеряна", permissions: "состав беседы не подтверждён", checking: "проверяется связь" };
    const unknown = this.blocking(b);
    const pending = this.store.pendingDeliveries().filter(d => d.bindingId === b.id);
    // OpenCode deliveries are all immutable sends ordered by their durable ID.
    const since = pending[0] && this.store.getValue<number>("oc-queued:" + pending[0].key);
    const age = since != null && Number.isSafeInteger(since) && since <= now ? now - since : undefined;
    const unconfirmed = pending.some(d => d.firstView);
    const ok = (state === "idle" || state === "busy") && !last?.issue && !unknown && !unconfirmed &&
      (!pending.length || (age !== undefined && age < 30_000));
    const issue = last?.issue === "history" ? "Историю нужно сверить. Ввод приостановлен. " :
      last?.issue === "ambiguous" ? "Результат требует сверки. Ввод приостановлен. " : "";
    const detail = "OpenCode — " + text[state] + ". " + issue + (unknown ? "Запись запроса требует сверки. Открой /opencode в личном менеджере. " : "") +
      (unconfirmed ? "Доставка в VK требует сверки." : "К отправке в VK — " + pending.length + ".") +
      (pending.length ? " Ожидание доставки — " + (age === undefined ? "неизвестно" : Math.floor(age / 1000) + " с") + "." : "") +
      (last?.confirmed !== undefined ? " Последнее подтверждение — " + new Date(last.confirmed).toLocaleString("ru-RU") + "." : "");
    return { name: "opencode", state: ok ? "ok" : "degraded", detail };
  }

  private blocking(b: OpenCodeBinding) {
    return this.journal.pending(b.id).find(op => op.state !== "abandoned_unresolved");
  }

  private async bind() {
    if (this.binding() || this.store.byPeer(this.pilot.peerId)) throw Error("Bound peer");
    await this.members();
    const floor = await this.chat.pilotFloor!(this.pilot.peerId);
    const client = this.pilot.connection();
    if (!client || this.observedEpochs.has(client.epoch)) throw Error("Missing paired plugin");
    this.observedEpochs.add(client.epoch);
    try {
      const boundary = await client.attach();
      await this.members();
      if (floor !== await this.chat.pilotFloor!(this.pilot.peerId) || client !== this.pilot.connection() || !this.allowed())
        throw Error("Changed pilot");
      this.store.atomic(() => {
        const b = this.journal.bind({ owner: this.access.ownerId, group: this.access.groupId, source: this.pilot.source,
          target: this.pilot.target, peerId: this.pilot.peerId, floor, boundary });
        this.status(b, "idle");
        this.queue(b, "start", { text: "OpenCode подключён. Пересылаются новые ответы этой сессии. Состояние — /status." });
      });
      this.attached = client;
    } catch (e) { client.close(); throw e; }
  }

  private decision(input: BridgeInput, b?: OpenCodeBinding) {
    const action = input.action && this.store.getValue<Action>(input.action);
    if (!action || input.senderId !== this.access.ownerId || input.peerId !== this.access.ownerId ||
      action.owner !== this.access.ownerId || action.destination !== this.destination || action.until <= this.now() ||
      b?.id !== action.bindingId || b?.revision !== action.generation) throw Error("Expired OpenCode button");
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

  private async manage(input: BridgeInput, key: string) {
    const b = this.binding();
    const code = buttonCommand(input);
    if (!code || code === "oc:menu") {
      if (!code && input.text.trim() !== "/opencode") return this.manager(key, "Для управления пилотом отправь /opencode.");
      const target = this.pilot.target;
      const project = basename(target.directory).replace(/[\p{Cc}\p{Cf}]/gu, "").slice(0, 100);
      const card = ["OpenCode · " + project, "Сессия " + target.sessionID, "Беседа VK " + this.pilot.peerId, ""].join("\n");
      if (!b) return this.manager(key, card + "Подключить выделенную беседу? Старые сообщения останутся в приложении.",
        [this.button("Подключить", "bind")]);
      const op = this.blocking(b);
      return this.manager(key, card + this.report(b), op ? this.options(op) : undefined);
    }
    input = { ...input, action: code };
    const { action, op } = this.decision(input, b);
    if (action.kind === "bind") {
      await this.bind();
      return this.manager(key, "Пилот OpenCode подключён.");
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

  private requireLive(b: OpenCodeBinding, client: Link) {
    const current = this.binding();
    if (!this.allowed() || client !== this.pilot.connection() || current?.id !== b.id || current.revision !== b.revision)
      throw Error("Stale pilot link");
  }

  private async observe(b: OpenCodeBinding) {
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
    const snap = await client.read(ops.map(op => ({ input: op.input, abandoned: op.state === "abandoned_unresolved" })));
    this.requireLive(b, client);
    this.store.atomic(() => {
      this.journal.advance(b.id, snap.checkpoint);
      for (const op of ops) if (snap.confirmed.includes(op.input.messageID)) {
        this.journal.move(op, "recorded");
        this.store.finishInput(op.key);
        if (op.state === "abandoned_unresolved") this.manager(op.id + ":late", "OpenCode подтвердил запись ранее закрытого запроса №" + op.id.slice(0, 8) + ".");
      }
      this.publish(b, snap);
      this.status(b, snap.status, snap.unresolved ? "ambiguous" : undefined);
    });
    return { client, snap };
  }

  private publish(b: OpenCodeBinding, snap: SessionSnapshot) {
    const keys = new Set(snap.checkpoint.observed.map(x => x.id));
    const sent = new Map(snap.finals.map(m => [m.id, m]));
    const other = new Map(snap.outcomes.map(m => [m.id, m.state]));
    for (const id of keys) {
      const item = sent.get(id);
      const state = other.get(id);
      if (!item && !state) continue;
      const key = "oc-fact:" + b.id + ":" + b.revision + ":" + id;
      const fact = item ? "final" : state!;
      const previous = this.store.getValue<string>(key);
      if (previous === fact) continue;
      if (previous && previous !== "unresolved") throw new HistoryGap("Changed final");
      if (item) {
        const parts = this.pilot.permitsOutput?.(item.text) === false ? [] : publicParts(item.text);
        if (!parts.length) this.queue(b, id + ":withheld", { text: "Ответ оставлен в OpenCode. Проверка текста для VK не пройдена." });
        parts.forEach((text, i) => this.queue(b, id + ":final:" + i, { text }));
      } else if (state) this.queue(b, id + ":" + state, { text: outcomeText[state] });
      this.store.setValue(key, fact);
    }
  }

  private async send(input: BridgeInput, key: string, r: Receipt, b: OpenCodeBinding) {
    const refuse = (text: string, buttons?: Button[]) => {
      const pending = this.journal.operation(r.operationId);
      if (pending?.state === "prepared") this.journal.move(pending, "cancelled");
      this.queue(b, r.operationId, { text, ...(buttons ? { buttons } : {}) });
    };
    if (input.senderId !== b.owner || input.conversationTitle !== undefined) return;
    if (!input.action && input.editOfMessageId === undefined) {
      const id = /^message:(\d+)$/u.exec(input.eventId)?.[1];
      if (!id || !Number.isSafeInteger(Number(id)) || Number(id) <= b.floor) return;
    }
    if (input.hasAttachments || input.attachments?.length || input.attachmentError || input.editOfMessageId !== undefined ||
      input.mergedEventIds || input.replyToMessageId !== undefined)
      return refuse("Пилот OpenCode принимает отдельные текстовые сообщения. Запрос не отправлен.");
    const refresh = "oc:status:" + b.id + ":" + b.revision;
    if (isTaskMenuRequest(input) || input.action === refresh || (!input.action && input.text.trim() === "/button " + refresh)) {
      await this.observe(b).catch(error => this.lost(b, error));
      return refuse(this.report(b) + "\nДоступны /menu, /status и обычный текст.", [{ label: "Обновить", action: refresh }]);
    }
    const command = input.text.trimStart().split(/\s+/u, 1)[0]!.toLowerCase();
    if (!input.action && unsupported.has(command)) return refuse("OpenCode · " + command + "\n" + unsupported.get(command));
    if (input.action || command.startsWith("/") || !input.text.trim() || input.text.length > 8192 ||
      this.pilot.permitsInput?.(input.text) === false) return refuse("Эта команда или тип ввода недоступны в пилоте OpenCode.");
    if (r.blocked || this.blocking(b)) return refuse("Прежний запрос требует сверки в /opencode. Новый запрос не отправлен и не поставлен в очередь.");
    if (this.now() >= r.at + 120_000) return refuse("Срок отправки истёк. Запрос не отправлен.");
    const { client, snap } = await this.observe(b);
    if (snap.status === "retry" || snap.count > 126 || snap.selection.model.variant || snap.unresolved)
      return refuse("Состояние сессии OpenCode требует проверки. Запрос не отправлен.");
    const prepared = this.journal.operation(r.operationId) ?? this.journal.prepare(key, r, prepareText(input.text, snap.selection));
    if (prepared.state !== "prepared" || prepared.input.agent !== snap.selection.agent ||
      !isDeepStrictEqual(prepared.input.model, snap.selection.model)) return refuse("Параметры OpenCode изменились. Запрос не отправлен.");
    await this.members();
    const op = this.store.atomic(() => {
      this.requireLive(b, client);
      if (this.now() >= prepared.expires || !this.store.currentInput(input) || this.blocking(b) ||
        prepared.bindingId !== b.id || prepared.generation !== b.revision || prepared.input.parts[0].text !== input.text ||
        this.store.inputState(key) !== "preparing") throw Error("Stale dispatch");
      this.store.markInputSending([key]);
      return this.journal.move(prepared, "dispatching", { epoch: client.epoch, until: this.now() + 20_000 });
    });
    try {
      await client.submit(op.input);
      this.requireLive(b, client);
      await this.observe(b);
    } catch (error) { this.lost(b, error); }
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
        if (!this.allowed() || !this.store.currentInput(input)) throw Error("Stale route");
        if (input.senderId !== this.access.ownerId) return;
        if (input.peerId === this.access.ownerId) {
          if (input.hasAttachments || input.attachments?.length || input.attachmentError || input.editOfMessageId !== undefined)
            return this.manager(key, "Отправь /opencode отдельным сообщением.");
          await this.manage(input, key);
        } else {
          const b = this.binding();
          if (!b || b.id !== r.bindingId || r.provider !== "opencode" || b.peerId !== input.peerId) throw Error("Wrong destination");
          await this.send(input, key, r, b);
        }
      } catch (error) {
        const op = this.journal.operation(r.operationId);
        if (error instanceof HistoryGap) {
          const b = this.binding();
          if (b && (input.peerId === this.access.ownerId || b.id === r.bindingId)) this.lost(b, error);
        }
        if (op?.state === "prepared") this.journal.move(op, "cancelled");
        if (op?.state === "dispatching") {
          this.journal.move(op, "still_unknown");
          this.store.finishInput(key, true);
        }
        if (op?.state !== "recorded") this.manager(key, error instanceof HistoryGap ?
          "Историю нужно сверить. Открой /opencode в личном менеджере." : input.action ? "Действие недоступно. Проверь /opencode." :
          this.store.inputState(key) === "uncertain" ? "Запись OpenCode требует сверки." : unavailable);
      } finally {
        if (!this.store.inputSettled(key)) this.store.finishInput(key);
      }
    });
  }

  sync() {
    return this.serial(async () => {
      const b = this.binding();
      if (!b || !this.allowed()) return;
      try { await this.observe(b); }
      catch (error) { this.lost(b, error); }
      // A crash can leave dispatching without the normal interactive receipt.
      const op = this.blocking(b);
      if (op) this.notifyUnknown(op);
    });
  }

  tick(wake = false) {
    if (!this.allowed()) return;
    if (wake) this.nextCheck = 0;
    if (this.checking || this.now() < this.nextCheck) return;
    this.checking = true;
    this.nextCheck = this.now() + 10_000;
    void this.sync().catch(() => {}).finally(() => { this.checking = false; });
  }

  async stop() {
    this.stopped = true;
    this.attached?.close();
    await this.tail;
  }

  health(): HealthCheckResult {
    try {
      const b = this.binding();
      if (!this.allowed()) return { name: "opencode", state: "degraded", detail: "Допуск OpenCode завершён. Отправка остановлена." };
      if (!b) return { name: "opencode", state: "degraded", detail: "Ожидается подключение в /opencode." };
      return this.summary(b);
    } catch { return { name: "opencode", state: "failed", detail: "Назначение OpenCode требует проверки." }; }
  }

  async deliver(d: Delivery) {
    const manager = d.key.startsWith("oc-private:");
    const active = () => {
      if (!this.allowed() || d.kind !== "send" || d.revision !== 1 || !this.store.isPending(d)) return false;
      if (manager) return d.bindingId === null && d.peerId === this.access.ownerId;
      const b = this.binding();
      return b && b.id === d.bindingId && b.peerId === d.peerId && d.key.startsWith(["oc", b.id, b.revision, ""].join(":"));
    };
    if (!active()) throw Error("Inactive OpenCode delivery");
    const check = async () => {
      if (!manager) await this.members();
      if (!active()) throw Error("Stale delivery");
    };
    if (d.firstView) {
      await check();
      const receipt = await this.chat.findSent!(d.peerId, d.firstView, d.id);
      if (!receipt) throw Error("Unconfirmed VK delivery");
      return receipt;
    }
    return this.chat.sendChecked!(d.peerId, d.view, d.id, async () => {
      await check();
      if (!this.journal.claimDelivery(d.id, d.revision, d.bindingId, d.peerId)) throw Error("Already attempted");
    });
  }
}
