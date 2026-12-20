import { VK_MAX_INLINE_BUTTONS, type View } from "./contracts.js";

export function pageSize(count: number, nested: boolean) {
  const budget = VK_MAX_INLINE_BUTTONS - Number(nested);
  // Reserve both directions even on the first and last pages, so the
  // offset of each item is independent of which direction we navigate.
  return count <= budget ? budget : budget - 2;
}

/** Only presentation is shared. Each provider supplies its own verified data and actions. */
export function taskCardLines(title: string, status: string, model: string | null | undefined, catalog?: string): string[] {
  return [title, ...(catalog ? [`Каталог: ${catalog}`] : []), `Статус: ${status}`, `Модель: ${model ?? "нет данных"}`];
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
