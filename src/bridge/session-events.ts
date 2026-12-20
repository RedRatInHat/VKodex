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
  const finished = new Set(history.finals.filter(m => m.parentID && journal.previous(m.id) === "final").map(m => m.parentID));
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
    if (message) {
      if (message.parentID) finished.add(message.parentID);
      journal.final(message, !!message.parentID && posted.has(signature(message)), parent);
    } else journal.outcome(id, outcome!.state, parent);
    journal.record(id, fact);
  }
}
