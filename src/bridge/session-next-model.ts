import { isDeepStrictEqual } from "node:util";
import { sessionModelName } from "./command-selectors.js";
import type { PermissionSelection } from "./application-access.js";
import type { ApplicationStore } from "./application-store.js";
import type { View } from "./contracts.js";
import type { SessionContext } from "./session-input.js";
import { inputKeyboard, type SessionMenu, type SessionRequest } from "./session-keyboard.js";

type Stamp = Pick<PermissionSelection, "revision" | "permissionRevision"> & { after: string; epoch: string; until: number };
export type ModelChoice = Stamp & { id: string };
type ModelCard = Stamp & { delivery: string; ids: readonly string[]; actions: readonly string[] };
type ModelOrder = { chosen: number; submitted: number; confirmation?: string };
type ModelRequest = Extract<SessionRequest, { kind: "model" }>;

interface NextModelMenu {
  readonly controls: SessionMenu;
  readonly grant: { providerID: string; ids: readonly string[] };
  readonly deadline: number;
  /** Local key passed to outbox.session, before the gateway scopes it. */
  readonly delivery: string;
  readonly floor: number;
  reply(view: View): void;
  position(): Promise<number | "hidden">;
  // Only the adapter can name the current history boundary, attest to
  // the live client, and supply a fresh subset of the permitted catalog.
  observe(): Promise<{
    epoch: string; after: string; current: string | null; ids: readonly string[];
    valid(): boolean;
  } | undefined>;
}

/** A one-use override for a VK prompt. It never edits client defaults.
 * The adapter supplies its existing namespace so old cards retain their identity. */
export function nextMessageModels(store: ApplicationStore, binding: PermissionSelection & { peerId: number; floor: number },
  now: () => number, prefix = "") {
  const cardKey = prefix + "model-card:" + binding.id;
  const choiceKey = prefix + "model-choice:" + binding.id;
  const orderKey = prefix + "model-order:" + binding.id;
  // A callback has no position of its own. When VK hides the end of the
  // conversation, only a receipt for our reply proves a point after the tap.
  // The menu's receipt alone cannot fence delayed messages sent while it was open.
  const order = (): ModelOrder => {
    const saved = store.getValue<ModelOrder>(orderKey);
    if (!saved) return { chosen: binding.floor, submitted: binding.floor };
    if (!saved.confirmation) return saved;
    const ack = store.outbox.handle(saved.confirmation);
    if (ack?.peerId !== binding.peerId || !Number.isSafeInteger(ack.conversationMessageId) ||
        ack.conversationMessageId <= saved.chosen) return saved;
    return { chosen: ack.conversationMessageId, submitted: saved.submitted };
  };
  const currentGrant = (stamp: Stamp) => stamp.revision === binding.revision &&
    stamp.permissionRevision === binding.permissionRevision;
  const choice = () => {
    const saved = store.getValue<ModelChoice>(choiceKey);
    // As with an expired choice, don't silently send with the default model.
    return saved && !currentGrant(saved) ? { ...saved, until: 0 } : saved;
  };
  const readCard = () => store.getValue<ModelCard>(cardKey);
  function offered(card: ModelCard | null, button: string) {
    if (!card || !currentGrant(card) || card.until <= now()) return;
    return card.ids[card.actions.indexOf(button)];
  }

  async function choose(context: SessionContext, request: ModelRequest, menu: NextModelMenu) {
    const { receipt } = context;
    if (receipt.provider !== store.provider || receipt.bindingId !== binding.id || receipt.peerId !== binding.peerId ||
        receipt.revision !== binding.revision || receipt.permissionRevision !== binding.permissionRevision || !context.current()) return;
    const keyboard = inputKeyboard(menu.controls, receipt);
    if (!keyboard) return;
    const { grant, deadline } = menu;
    const { argument, button } = request;
    const reply = (text: string) => menu.reply(keyboard.back(text));
    const stale = () => reply("Выбор модели устарел. Открой /model ещё раз.");
    const expired = () => reply("Срок команды /model истёк. Выбор модели не изменён.");
    const unavailable = () => reply("Выбор модели недоступен. Проверь подключение и дождись свободной сессии в " +
      keyboard.application + ".");
    if (!keyboard.modelsEnabled) return unavailable();
    if (now() >= deadline) return expired();
    const card = button ? readCard() : null;
    const offeredId = button && offered(card, button);
    if (button && !offeredId) return stale();
    if (!card && /\s/u.test(argument))
      return reply("Уровень рассуждения недоступен в этом подключении. Модель не выбрана. Пришли /model <модель> без уровня. Список — /models.");
    const names = sessionModelName(grant.providerID, grant.ids);
    const id = card ? offeredId : names.resolve(argument);
    if (card && (!id || !grant.ids.includes(id))) return stale();
    if (argument && !id) return reply("Модель недоступна или имя неоднозначно. Выбери точный идентификатор из /models.");
    const live = await menu.observe();
    if (!live || !live.ids.length || live.ids.some(value => !grant.ids.includes(value)) ||
        (id && !live.ids.includes(id))) return unavailable();

    // VK callbacks have no message position. Read it before entering the
    // transaction, then recheck the card, its delivery and the ordering fence.
    const cursor = id && context.origin === "button" ? await menu.position() : context.position;
    store.atomic(() => {
      if (now() >= deadline) return expired();
      if (!context.current() || !live.valid()) return stale();
      const current = order();
      let position = cursor;
      if (card) {
        if (!card.delivery || card.epoch !== live.epoch || card.after !== live.after ||
            card.until <= now() || !isDeepStrictEqual(card, readCard())) return stale();
        const handle = store.outbox.handle(card.delivery);
        if (handle?.peerId !== binding.peerId || !Number.isSafeInteger(handle.conversationMessageId) ||
            handle.conversationMessageId <= menu.floor || (position !== "hidden" && handle.conversationMessageId > position) ||
            (context.origin !== "button" && handle.conversationMessageId === position)) return stale();
        if (position === "hidden") position = handle.conversationMessageId;
      }
      const stamp = { after: live.after, epoch: live.epoch, until: now() + 120_000, revision: binding.revision,
        ...(binding.permissionRevision !== undefined && { permissionRevision: binding.permissionRevision }) };
      if (id) {
        if (position === "hidden" || !Number.isSafeInteger(position) || position <= Math.max(current.chosen, current.submitted))
          return stale();
        store.setValue(orderKey, { submitted: current.submitted, chosen: position,
          ...(cursor === "hidden" && { confirmation: store.outbox.sessionKey(menu.delivery) }) } satisfies ModelOrder);
        store.setValue(cardKey, null);
        store.setValue(choiceKey, { ...stamp, id } satisfies ModelChoice);
        return reply("Для следующего сообщения из VK выбрана " + grant.providerID + "/" + id +
          ". Отправь его в течение двух минут. Сверю модель по ответу " + keyboard.application + ".");
      }
      const { view, actions } = keyboard.models(grant.providerID, live.current, live.ids, names.alias);
      // Reusing an older message cannot establish a position after a prior
      // choice or submission when VK hides the position of a subsequent tap.
      const delivery = context.presentPanel?.(view, Math.max(menu.floor, current.chosen, current.submitted)) ??
        store.outbox.sessionKey(menu.delivery);
      store.setValue(cardKey, { ...stamp, delivery, ids: live.ids, actions } satisfies ModelCard);
      if (!context.presentPanel) menu.reply(view);
    });
  }

  return {
    choose, choice,
    permits(button: string, epoch: string, live: { after: string; ids: readonly string[] }) {
      const card = readCard();
      const id = offered(card, button);
      return !!card && !!id && card.epoch === epoch && card.after === live.after && live.ids.includes(id);
    },
    awaitingConfirmation: () => !!order().confirmation,
    precedesChoice: (position: number) => position <= order().chosen,
    reset() {
      // Preserve the ordering fence even if the temporary override was revoked.
      store.setValue(cardKey, null);
      store.setValue(choiceKey, null);
    },
    refused(position: number, previous: ModelChoice) {
      // Keep an expired selection visible instead of silently reverting to
      // the default model. A late refusal must not replace a newer choice.
      const current = order();
      if (current.submitted === position && current.chosen < position && !choice())
        store.setValue(choiceKey, { ...previous, until: 0 });
    },
    /** Invoke inside the same transaction that reserves the native send. */
    submit(position: number, expected: ModelChoice | null) {
      const current = order();
      if (current.confirmation || !Number.isSafeInteger(position) || position <= current.chosen || (expected && expected.until <= now()) ||
          !isDeepStrictEqual(expected, choice())) return false;
      if (expected) store.setValue(choiceKey, null);
      store.setValue(orderKey, { ...current, submitted: Math.max(current.submitted, position) } satisfies ModelOrder);
      return true;
    },
  };
}
