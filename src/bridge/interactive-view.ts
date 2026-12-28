import { createHash } from "node:crypto";
import { protectedText } from "../lib/text.js";
import { VK_MAX_INLINE_BUTTONS, type Button, type View } from "./contracts.js";

export const buttonHelp = "Ответь /buttons на сообщение с кнопками, чтобы получить их текстовые команды.";
export const replyForButtons = "Отправь /buttons ответом на сообщение VKodex с кнопками.";
export const noButtons = "Нет доступных кнопок. Открой или дождись обновления нужного меню.";

export function keyboardFingerprint(buttons: readonly Button[]): string {
  return createHash("sha256").update(JSON.stringify(buttons)).digest("hex");
}

/** Undefined hides a control. Null means that only this exact button can
 * authorize the action. Number those replies on the immutable guide, never
 * on an editable keyboard where the same number could mean something else. */
export function buttonCommands(source: number, buttons: readonly Button[],
  describe: (button: Button) => string | null | undefined): View | undefined {
  const lines: string[] = [], slots: number[] = [];
  buttons.forEach((button, index) => {
    const command = describe(button);
    if (command === undefined) return;
    if (command === null) slots.push(index);
    lines.push(button.label + "\n" + (command ?? "/button " + slots.length));
  });
  if (!lines.length) return;
  const text = lines.join("\n\n");
  if (!slots.length) return { text, silent: true };
  return {
    text: text + "\n\nКоманды /button с номером отправляй ответом на этот список.",
    silent: true, buttonGuide: { source, keyboard: keyboardFingerprint(buttons), slots },
  };
}

/** A button without a text alternative always gets a slot. A whole group
 * can instead advertise its command or link to an existing paged catalog. */
export type MenuItem = Button | {
  readonly choices: readonly (() => Button)[];
  readonly hint?: string;
  readonly fallback: string;
  readonly more?: () => Button;
};

export function inlineMenu(text: string, items: readonly MenuItem[]) {
  const reserved = items.reduce((count, item) => count + ("choices" in item ? Number(!!item.more) : 1), 0);
  let free = VK_MAX_INLINE_BUTTONS - reserved;
  if (free < 0) throw Error("Too many mandatory VK controls");
  const buttons: Button[] = [];
  const notes: string[] = [];
  for (const item of items) {
    if (!("choices" in item)) { buttons.push(item); continue; }
    if (!item.choices.length) throw Error("Empty VK control group");
    const slots = item.choices.length - Number(!!item.more);
    if (slots <= free) {
      free -= slots;
      buttons.push(...item.choices.map(issue => issue()));
      if (item.hint) notes.push(item.hint);
    } else {
      if (item.more) buttons.push(item.more());
      notes.push(item.fallback);
    }
  }
  return { text: [text, ...notes].join("\n"), buttons };
}

export function pageSize(count: number, nested: boolean) {
  const budget = VK_MAX_INLINE_BUTTONS - Number(nested);
  // Reserve both directions even on the first and last pages, so the
  // offset of each item is independent of which direction we navigate.
  return count <= budget ? budget : budget - 2;
}

/** Only presentation is shared. Each provider supplies its own verified data and actions. */
export interface TaskCard {
  readonly title: string;
  readonly source: string;
  readonly project?: string | null | undefined;
  readonly status: string;
  readonly model?: string | null | undefined;
  readonly catalog?: string | undefined;
  readonly agent?: string | undefined;
  readonly effort?: string | undefined;
  readonly failure?: string | null | undefined;
  readonly next?: { model: string; detail: string } | undefined;
  readonly context?: { value: string; source: string };
}

export function taskDeliveryLine(state: { count: number; unconfirmed: boolean }): string {
  return state.unconfirmed ? "Доставка в VK требует сверки." : "К отправке в VK — " + state.count + ".";
}

function cardLabel(value: string | undefined) {
  if (!value?.trim() || /[\\/\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value) || protectedText(value)) return;
  return [...value.trim()].slice(0, 80).join("");
}

export function taskCardLines(card: TaskCard): string[] {
  const source = cardLabel(card.source) ?? "нет данных";
  const catalog = cardLabel(card.catalog);
  const project = card.project === null ? "без проекта" : cardLabel(card.project) ?? "нет данных";
  const lines = [card.title, "Источник: " + source + (catalog ? " · " + catalog : ""), "Проект: " + project];
  lines.push("Статус: " + card.status, "Модель: " + (card.model ?? "нет данных"));
  if (card.agent) lines.push("Агент: " + card.agent);
  if (card.effort) lines.push("Рассуждение: " + card.effort);
  if (card.failure) lines.push(card.failure);
  if (card.next) lines.push("Следующий ход: " + card.next.model + " · " + card.next.detail);
  if (card.context) lines.push("Контекст: " + card.context.value, card.context.source);
  return lines;
}

/** Bound only the read-only manager dashboard, never prompts or confirmations. */
export const VK_INTERACTIVE_TEXT_BUDGET = 4_000;
const shortened = "\n\n… Карточка сокращена из-за ограничения VK; кнопки доступны.";

export function boundedInteractiveView(view: View): View {
  if (!view.buttons || !view.text.startsWith("VKodex · менеджер\n") || view.text.length <= VK_INTERACTIVE_TEXT_BUDGET) return view;
  let end = VK_INTERACTIVE_TEXT_BUDGET - shortened.length;
  // UTF-16 slicing must not leave half of an emoji before the notice.
  if (/[\uD800-\uDBFF]/u.test(view.text[end - 1]!)) end--;
  return { ...view, text: view.text.slice(0, end).trimEnd() + shortened };
}
