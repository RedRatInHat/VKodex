import { randomUUID } from "node:crypto";
import { ActionRejectedError, taskKey } from "../core/codex-tasks.js";
import type { TaskObservation } from "../core/task-observation.js";
import { comparablePath } from "../core/paths.js";
import { chunkText } from "../lib/text.js";
import type { Binding, BridgeInput, Button } from "./contracts.js";
import type { BridgeStore } from "./store.js";

type PredictionHead = Pick<TaskObservation, "latestTurnId" | "activeTurnId" | "prediction">;
interface SavedSuggestion {
  task: string;
  generation: number;
  peerId: number;
  rollout: string | null;
  turnId: string;
  id: string;
  text: string;
  usedBy: string | null;
}

export class TaskSuggestions {
  constructor(private readonly store: BridgeStore) {}

  private current(binding: Binding): SavedSuggestion | null {
    const saved = this.store.getValue<SavedSuggestion>(`suggestion:${binding.id}`);
    return saved && binding.attached && saved.peerId === binding.peerId && saved.task === taskKey(binding)
      && saved.generation === this.store.streamGeneration(binding.id)
      && saved.rollout === (binding.rolloutPath ? comparablePath(binding.rolloutPath) : null) ? saved : null;
  }

  observe(binding: Binding, head: PredictionHead): void {
    const saved = this.current(binding);
    const update = head.prediction?.sourceTurnId === head.latestTurnId ? head.prediction : undefined;
    const retire = saved && (saved.turnId !== head.latestTurnId || head.activeTurnId || update?.text === null)
      && (saved.turnId !== head.latestTurnId || !!saved.text);
    const replacement = !head.activeTurnId && binding.peerId !== null && update?.text
      && !(saved?.turnId === head.latestTurnId && (saved.usedBy || saved.text === update.text))
      ? { task: taskKey(binding), peerId: binding.peerId, generation: this.store.streamGeneration(binding.id),
        rollout: binding.rolloutPath ? comparablePath(binding.rolloutPath) : null,
        turnId: head.latestTurnId, text: update.text, id: randomUUID(), usedBy: null } satisfies SavedSuggestion : null;
    if (!retire && !replacement) return;
    this.store.atomic(() => {
      if (retire) {
        this.store.setFinalSuggestionButton(binding, saved.turnId, null);
        // Keep a consumed turn fenced even if another copy of its prediction arrives.
        this.store.setValue(`suggestion:${binding.id}`, saved.turnId === head.latestTurnId && saved.usedBy ? { ...saved, text: "" } : null);
      }
      if (replacement) {
        this.store.setValue(`suggestion:${binding.id}`, replacement);
        this.store.setFinalSuggestionButton(binding, replacement.turnId, this.showButton(replacement));
      }
    });
  }

  private showButton(saved: SavedSuggestion): Button {
    return { label: "Следующий промт", action: `suggest-show:${saved.id}` };
  }

  finalButton(binding: Binding, turnId: string): Button | null {
    const saved = this.current(binding);
    return saved?.turnId === turnId && !saved.usedBy ? this.showButton(saved) : null;
  }

  availableId(binding: Binding): string | undefined {
    const saved = this.current(binding);
    return saved && !saved.usedBy ? saved.id : undefined;
  }

  preview(binding: Binding, input: BridgeInput, expectedId?: string): void {
    const saved = this.current(binding);
    const key = `reply:${input.peerId}:${input.eventId}`;
    if (!saved || saved.usedBy || expectedId && expectedId !== saved.id) {
      let text = "VKodex не получил подсказку для этого хода. Она может быть видна только в поле ввода Desktop.";
      if (expectedId) text = "Эта подсказка устарела.";
      else if (saved?.usedBy) text = "Подсказка для этого хода уже выбрана для отправки.";
      this.store.enqueue(key, input.peerId, { text }, binding.id);
      return;
    }
    const parts = chunkText(saved.text, 3500);
    parts.forEach((text, index) => this.store.enqueue(`${key}:${index}`, input.peerId, { text,
      ...(index === parts.length - 1 ? { buttons: [{ label: "Отправить", action: `suggest-send:${saved.id}` }] } : {}) }, binding.id));
  }

  require(binding: Binding, id: string, operationId?: string): SavedSuggestion {
    const live = binding.peerId === null ? null : this.store.byPeer(binding.peerId);
    const saved = live?.id === binding.id ? this.current(live) : null;
    if (!saved?.text || saved.id !== id || saved.usedBy !== null && saved.usedBy !== operationId)
      throw new ActionRejectedError("Эта подсказка устарела или уже отправлена.");
    return saved;
  }

  /** Called in the same transaction as the ordinary VK prompt dispatch journal. */
  claim(binding: Binding, id: string, operationId: string): void {
    const saved = this.require(binding, id);
    this.store.setValue(`suggestion:${binding.id}`, { ...saved, usedBy: operationId });
    this.store.setFinalSuggestionButton(binding, saved.turnId, null);
  }

  retireAccepted(binding: Binding, previousId: string, operationId: string): void {
    const live = binding.peerId === null ? null : this.store.byPeer(binding.peerId);
    if (live?.id === binding.id && this.availableId(live) === previousId) this.claim(live, previousId, operationId);
  }

  releaseRejected(binding: Binding, id: string, operationId: string): void {
    const saved = this.current(binding);
    if (saved?.id !== id || saved.usedBy !== operationId || !saved.text) return;
    this.store.setValue(`suggestion:${binding.id}`, { ...saved, usedBy: null });
    this.store.setFinalSuggestionButton(binding, saved.turnId, this.showButton(saved));
  }
}
