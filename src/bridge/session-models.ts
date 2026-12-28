import type { Button } from "./contracts.js";

// Six is also the size of existing /models pages. Never page a one-shot
// selection: all its visible buttons belong to the same delivery receipt.
const MODELS_PER_PAGE = 6;

function oneLine(value: string) {
  return value.replace(/\s+/gu, " ").trim();
}

interface LevelModel {
  readonly id: string;
  readonly title: string;
  readonly efforts: readonly string[];
}

type ModelOffer = {
  readonly kind: "levels";
  readonly models: readonly LevelModel[];
  readonly requestedPage: number;
  names(id: string): readonly string[];
  navigate(label: string, page: number): Button;
} | {
  readonly kind: "nextMessage";
  alias?(id: string): string | undefined;
  readonly provider: string;
  readonly current: string | null;
  readonly models: readonly string[];
};

/** The caller verifies the catalog and binds each token to the current
 * screen or delivery. Only public display fields enter the VK view. */
export function sessionModelPage(application: string, offer: ModelOffer,
  select: (label: string, id: string) => Button, back: Button) {
  const count = Math.max(1, Math.ceil(offer.models.length / MODELS_PER_PAGE));
  if (offer.kind === "nextMessage" && (count !== 1 || !offer.models.length))
    throw Error("Invalid single-message model list");
  const page = offer.kind === "levels" ? Math.max(0, Math.min(Math.floor(offer.requestedPage), count - 1)) : 0;
  const offset = page * MODELS_PER_PAGE;
  const entries = offer.kind === "levels"
    ? offer.models.slice(offset, offset + MODELS_PER_PAGE).map(({ id, title, efforts }) =>
      ({ id, title, efforts, names: offer.names(id) }))
    : offer.models.map(id => {
      const alias = offer.alias?.(id);
      const full = offer.provider + "/" + id;
      return { id, title: id, efforts: [], names: alias ? [full, alias] : [full] };
    });
  // Use the same numbered row for the button and all its commands. Display
  // numbers are never selectors, even when two titles truncate identically.
  const lines: string[] = [];
  const buttons = entries.map(({ id, title, efforts, names }, index) => {
    const clean = oneLine(title) || oneLine(id);
    const caption = clean.length > 37 ? clean.slice(0, 36).replace(/[\uD800-\uDBFF]$/u, "") + "…" : clean;
    const label = (index + 1) + ". " + caption;
    const row = [label];
    if (efforts.length) row.push("Уровни — " + efforts.map(oneLine).join(", "));
    if (names.length) row.push(...names.map(name => "/model " + name));
    else row.push(oneLine(id) + " · Выбери кнопкой.");
    lines.push(row.join("\n"));
    return select(label, id);
  });
  if (offer.kind === "levels") {
    if (page > 0) buttons.push(offer.navigate("Предыдущие", page - 1));
    if (page + 1 < count) buttons.push(offer.navigate("Следующие", page + 1));
  }
  buttons.push(back);
  const heading = "Модели " + application + " · " + (page + 1) + "/" + count;
  const instructions = offer.kind === "levels"
    ? "/model <модель> [уровень] — выбрать настройки следующего хода одной командой."
    : "Стандартный режим\n" +
      (offer.current === null ? "В этой сессии ещё нет запросов." :
        "Модель последнего запроса — " + offer.provider + "/" + offer.current) +
      "\nВыбери модель для следующего сообщения из VK. Уровень рассуждения недоступен в этом подключении.";
  return { page, view: { text: [heading, instructions, ...lines].join("\n\n"), buttons } };
}
