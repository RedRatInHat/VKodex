import type { Button } from "./contracts.js";

// Six is also the size of existing /models pages. Never page a one-shot
// selection: all its visible buttons belong to the same delivery receipt.
const MODELS_PER_PAGE = 6;

interface LevelModel {
  readonly id: string;
  readonly title: string;
  readonly efforts: readonly string[];
}

type ModelOffer = {
  readonly kind: "levels";
  readonly models: readonly LevelModel[];
  readonly requestedPage: number;
  alias(id: string): string | undefined;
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
    ? offer.models.slice(offset, offset + MODELS_PER_PAGE).map(model => {
      const alias = offer.alias(model.id);
      const details = model.id + (alias ? " · " + alias : "") + "\n" + model.efforts.join(", ");
      return { id: model.id, label: model.title, line: model.title + "\n" + details };
    })
    : offer.models.map((id, index) => ({
      id, label: (index + 1) + ". " + id.slice(0, 32), line: "/model " + offer.provider + "/" + id,
    }));
  const lines = entries.map(entry => entry.line);
  const buttons = entries.map(entry => select(entry.label, entry.id));
  if (offer.kind === "levels") {
    if (page > 0) buttons.push(offer.navigate("Предыдущие", page - 1));
    if (page + 1 < count) buttons.push(offer.navigate("Следующие", page + 1));
  }
  buttons.push(back);
  const short = offer.kind === "nextMessage"
    ? offer.models.map(id => offer.alias?.(id)).filter(Boolean).map(alias => "/model " + alias) : [];
  const heading = "Модели " + application + " · " + (page + 1) + "/" + count;
  const body = offer.kind === "levels"
    ? lines.join("\n\n") +
      "\n\n/model <модель> [уровень] — выбрать настройки следующего хода одной командой."
    : "Стандартный режим\n" +
      (offer.current === null ? "В этой сессии ещё нет запросов." :
        "Модель последнего запроса — " + offer.provider + "/" + offer.current) +
      "\nВыбери модель для следующего сообщения из VK. Уровень рассуждения недоступен в этом подключении.\n" +
      (short.length ? short.join("\n") + "\n\n" : "") + lines.join("\n");
  return { page, view: { text: heading + "\n\n" + body, buttons } };
}
