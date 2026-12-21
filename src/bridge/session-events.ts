import type { View } from "./contracts.js";
import { sessionHome, type SessionNavigation } from "./session-keyboard.js";
import { sessionOutput, sessionProgress } from "./session-output.js";

/** A provider must classify public assistant output before constructing this
 * projection. No tool payloads, prompts or private model events are accepted. */
interface Message {
  readonly id: string;
  readonly text: string;
  readonly parentID?: string | undefined;
}
type Progress = Message & { readonly parentID: string };
type Outcome = "aborted" | "failed" | "no_text" | "unresolved";
export type PublicFact = "progress" | "final" | Outcome;

interface PublicHistory<Final extends Message> {
  /** Includes input IDs after the verified boundary, in application order. */
  readonly ids: readonly string[];
  readonly requireParent: boolean;
  readonly progress: readonly Progress[];
  readonly finals: readonly Final[];
  readonly outcomes: readonly { id: string; parentID?: string | undefined; state: Outcome }[];
}

interface PublicJournal<Final extends Message> {
  previous(id: string): string | null;
  record(id: string, fact: PublicFact): void;
  conflict(): never;
  progress(step: Progress, parent?: string): boolean;
  final(message: Final, repeated: boolean, parent?: string): void;
  outcome(id: string, state: Outcome, parent?: string): void;
}

function signature(message: Message) {
  return JSON.stringify([message.parentID, message.text.trim()]);
}

/** Run inside the same transaction as the cursor and the VK outbox. Persist
 * facts by binding and revision. Text equality alone never joins two turns. */
export function reconcilePublicEvents<Final extends Message>(history: PublicHistory<Final>, journal: PublicJournal<Final>) {
  const ids = new Set(history.ids);
  const finals = new Map(history.finals.map(m => [m.id, m]));
  const progress = new Map(history.progress.map(m => [m.id, m]));
  const outcomes = new Map(history.outcomes.map(m => [m.id, m]));
  const distinct = new Set([...finals.keys(), ...progress.keys(), ...outcomes.keys()]);
  if (ids.size !== history.ids.length || distinct.size !== history.finals.length + history.progress.length + history.outcomes.length)
    journal.conflict();

  const finalBodies = new Set(history.finals.map(signature));
  // On replay an earlier tool step can become stable only after its terminal
  // notice was delivered. Never reopen that request for public progress.
  const finished = new Set<string>();
  for (const m of history.finals)
    if (m.parentID && journal.previous(m.id) === "final") finished.add(m.parentID);
  for (const m of history.outcomes)
    if (m.parentID && m.state !== "unresolved" && journal.previous(m.id) === m.state) finished.add(m.parentID);
  const posted = new Set<string>();
  const earlier = new Set<string>();
  for (const id of ids) {
    const step = progress.get(id);
    const message = finals.get(id);
    const outcome = outcomes.get(id);
    if (!step && !message && !outcome) { earlier.add(id); continue; }

    const parentID = step?.parentID ?? message?.parentID ?? outcome?.parentID;
    if (history.requireParent && (!parentID || !earlier.has(parentID))) continue;
    const parent = parentID && earlier.has(parentID) && outcome?.state !== "unresolved" ? parentID : undefined;
    earlier.add(id);
    const previous = journal.previous(id);
    if (step) {
      const body = signature(step);
      if (previous === "progress") { posted.add(body); continue; }
      if (previous || posted.has(body) || finished.has(step.parentID) || finalBodies.has(body)) continue;
      if (!journal.progress(step, parent)) continue;
      journal.record(id, "progress");
      posted.add(body);
      continue;
    }
    const fact = message ? "final" : outcome!.state;
    if (previous === fact) continue;
    if (previous && previous !== "unresolved") journal.conflict();
    if (parentID && fact !== "unresolved") finished.add(parentID);
    if (message) {
      journal.final(message, !!message.parentID && posted.has(signature(message)), parent);
    } else journal.outcome(id, outcome!.state, parent);
    journal.record(id, fact);
  }
}

interface Publication<Final extends Message> extends Pick<PublicJournal<Final>, "previous" | "record" | "conflict"> {
  readonly application: string;
  readonly navigation?: SessionNavigation | undefined;
  readonly exact: { maxParts: number; allow(text: string): boolean };
  permitsOutput(text: string): boolean;
  modelEvidence?(item: Final, parent: string): { selected: string; confirmed: boolean } | undefined;
  enqueue(key: string, view: View, parent?: string): void;
}

/** A verified history uses immutable output fragments. The provider supplies
 * the ordered facts and their native proof, never VK tokens or chunk IDs. */
export function publishSessionEvents<Final extends Message>(history: PublicHistory<Final>, target: Publication<Final>) {
  const { application, navigation, exact } = target;
  const output = { size: 3500, exact };
  const outcomes = {
    unresolved: "Результат " + application + " требует сверки.",
    no_text: application + " завершил работу без текстового ответа.",
    aborted: "Ход " + application + " прерван.",
    failed: application + " сообщил об ошибке хода.",
  };
  reconcilePublicEvents(history, {
    previous: id => target.previous(id),
    record: (id, fact) => target.record(id, fact),
    conflict: () => target.conflict(),
    progress: (step, parent) => {
      if (!target.permitsOutput(step.text)) return false;
      const parts = sessionProgress(application + " · ход работы\n\n" + step.text, output);
      parts.forEach((view, i) => target.enqueue(step.id + ":progress:" + i, view, parent));
      return parts.length > 0;
    },
    final: (item, repeated, parent) => {
      const model = parent && target.modelEvidence?.(item, parent);
      if (model) target.enqueue(item.id + ":model", { text: model.confirmed
        ? "Подтверждена модель " + model.selected + "."
        : "Выбранная модель не подтверждена. Проверь ответ в " + application + "." }, parent);
      const text = repeated ? application + " завершил работу. Итог совпадает с ранее присланным сообщением о ходе работы." : item.text;
      const parts = target.permitsOutput(item.text) ? sessionOutput(text, {
        ...output, lastButtons: navigation ? () => [sessionHome(navigation)] : undefined,
      }) : [];
      if (!parts.length) target.enqueue(item.id + ":withheld",
        { text: "Ответ оставлен в " + application + ". Проверка текста для VK не пройдена." }, parent);
      parts.forEach((view, i) => target.enqueue(item.id + ":final:" + i, view, parent));
    },
    outcome: (id, state, parent) => target.enqueue(id + ":" + state, { text: outcomes[state] }, parent),
  });
}
