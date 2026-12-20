import { randomUUID } from "node:crypto";
import { ActionRejectedError, taskKey, type TaskRef } from "../core/codex-tasks.js";
import type { TaskObservation } from "../core/task-observation.js";
import { comparablePath } from "../core/paths.js";
import { chunkText } from "../lib/text.js";
import type { Binding, BridgeInput, Button } from "./contracts.js";
import type { BridgeStore } from "./store.js";

type PredictionHead = Pick<TaskObservation, "latestTurnId" | "activeTurnId" | "prediction">;
export interface SuggestionSampling {
  latestCompleted(task: TaskRef): Promise<string | null>;
  generate(task: TaskRef, turnId: string): Promise<string | null>;
}

interface SavedSuggestion {
  task: string;
  generation: number;
  peerId: number;
  rollout: string | null;
  turnId: string;
  id: string;
  text: string;
  usedBy: string | null;
  /** Older records contain published Codex predictions and have no origin. */
  origin?: "offer" | "generated" | "withdrawn" | "active";
}

export class TaskSuggestions {
  constructor(private readonly store: BridgeStore, private readonly sampling?: SuggestionSampling) {}

  private current(binding: Binding): SavedSuggestion | null {
    const saved = this.store.getValue<SavedSuggestion>(`suggestion:${binding.id}`);
    return saved && binding.attached && saved.peerId === binding.peerId && saved.task === taskKey(binding)
      && saved.generation === this.store.streamGeneration(binding.id) && !this.store.isRetiredTurn(binding, saved.turnId)
      && saved.rollout === (binding.rolloutPath ? comparablePath(binding.rolloutPath) : null) ? saved : null;
  }

  private record(binding: Binding, turnId: string, text: string, origin?: SavedSuggestion["origin"]): SavedSuggestion {
    return { task: taskKey(binding), peerId: binding.peerId!, generation: this.store.streamGeneration(binding.id),
      rollout: binding.rolloutPath ? comparablePath(binding.rolloutPath) : null, turnId, text, id: randomUUID(),
      usedBy: null, ...(origin ? { origin } : {}) };
  }

  private save(binding: Binding, saved: SavedSuggestion): void {
    this.store.setValue(`suggestion:${binding.id}`, saved);
    this.store.setFinalSuggestionButton(binding, saved.turnId, this.showButton(saved));
  }

  observe(binding: Binding, head: PredictionHead, completed = false): void {
    const saved = this.current(binding);
    if (this.store.isRetiredTurn(binding, head.latestTurnId) ||
      (head.activeTurnId && this.store.isRetiredTurn(binding, head.activeTurnId))) return;
    const update = head.prediction?.sourceTurnId === head.latestTurnId ? head.prediction : undefined;
    const same = saved?.turnId === head.latestTurnId ? saved : null;
    let next = same;
    if (head.activeTurnId) {
      if (same?.usedBy) next = same.text ? { ...same, text: "" } : same;
      else if (this.sampling && binding.hostId === "local") next = saved?.origin === "active" && saved.turnId === head.activeTurnId
        ? saved : this.record(binding, head.activeTurnId, "", "active");
      else next = null;
    } else if (!same?.usedBy && binding.peerId !== null) {
      if (update?.text === null) {
        if (same?.origin !== "withdrawn") next = this.record(binding, head.latestTurnId, "", "withdrawn");
      } else if (update?.text) {
        if (same?.text !== update.text || same.origin) next = this.record(binding, head.latestTurnId, update.text);
      } else if ((!same || same.origin === "active") && completed && this.sampling && binding.hostId === "local") {
        next = this.record(binding, head.latestTurnId, "", "offer");
      }
    }
    if (next === saved) return;
    this.store.atomic(() => {
      if (saved && saved.turnId !== next?.turnId)
        this.store.setFinalSuggestionButton(binding, saved.turnId, null);
      if (next) this.save(binding, next);
      else this.store.setValue(`suggestion:${binding.id}`, null);
    });
  }

  private showButton(saved: SavedSuggestion | null): Button | null {
    if (!saved || saved.usedBy || !saved.text && saved.origin !== "offer") return null;
    return { label: "Следующий промт", action: `suggest-show:${saved.id}` };
  }

  finalButton(binding: Binding, turnId: string): Button | null {
    const saved = this.current(binding);
    return saved?.turnId === turnId ? this.showButton(saved) : null;
  }

  availableId(binding: Binding): string | undefined {
    const saved = this.current(binding);
    return this.showButton(saved) ? saved!.id : undefined;
  }

  menuButton(binding: Binding): Button | null {
    return this.showButton(this.current(binding));
  }

  async preview(binding: Binding, input: BridgeInput, expectedId?: string): Promise<void> {
    let saved = this.current(binding);
    const key = `reply:${input.peerId}:${input.eventId}`;
    if (expectedId && expectedId !== saved?.id) {
      this.store.enqueue(key, input.peerId, { text: "Эта подсказка устарела." }, binding.id);
      return;
    }
    if (this.sampling && binding.hostId === "local") {
      const generation = this.store.streamGeneration(binding.id);
      const current = () => {
        const live = this.store.byPeer(input.peerId);
        if (!live?.attached || live.id !== binding.id || taskKey(live) !== taskKey(binding)
          || generation !== this.store.streamGeneration(binding.id) || live.rolloutPath !== binding.rolloutPath
          || this.store.transferBlocksInput(binding.id)) throw new ActionRejectedError("Привязка задачи изменилась. Открой /suggest заново.");
        return this.current(live);
      };
      const turnId = await this.sampling.latestCompleted(binding).catch(error => {
        if (saved?.text && !saved.origin) return saved.turnId;
        throw error;
      });
      const observed = current();
      if (!turnId || expectedId && saved?.turnId !== turnId || observed?.origin === "active" && observed.turnId !== turnId
        || observed?.id !== saved?.id && observed?.turnId !== turnId)
        throw new ActionRejectedError("Подсказка доступна после завершения текущего хода. Проверь /suggest после ответа.");
      this.observe(binding, { latestTurnId: turnId, activeTurnId: null }, true);
      saved = current();
      if (saved?.origin === "offer" && !saved.usedBy) {
        const offer = saved;
        let text: string | null = null;
        try { text = await this.sampling.generate(binding, turnId); }
        catch (error) {
          const published = current();
          if (published?.turnId !== turnId || !published.text || published.origin) throw error;
        }
        if (await this.sampling.latestCompleted(binding) !== turnId) throw new ActionRejectedError("Ход сменился. Запроси подсказку для нового ответа через /suggest.");
        saved = current();
        if (!saved || saved.turnId !== turnId) throw new ActionRejectedError("Эта подсказка устарела.");
        if (saved.id === offer.id && saved.origin === "offer" && !saved.usedBy) {
          const generated: SavedSuggestion = { ...offer, origin: text ? "generated" : "withdrawn", text: text ?? "" };
          this.store.atomic(() => this.save(binding, generated));
          saved = generated;
        }
      }
    }
    if (!saved?.text || saved.usedBy) {
      let text = "VKodex не получил подсказку для этого хода. Она может быть видна только в поле ввода Desktop.";
      if (saved?.usedBy) text = "Подсказка для этого хода уже выбрана для отправки.";
      else if (saved?.origin === "offer" || saved?.origin === "withdrawn") text = "Для этого хода пока нет подсказки.";
      this.store.enqueue(key, input.peerId, { text }, binding.id);
      return;
    }
    const parts = chunkText(saved.origin === "generated" ? `Подсказка VKodex\n\n${saved.text}` : saved.text, 3500);
    const send = `suggest-send:${saved.id}`;
    parts.forEach((text, index) => this.store.enqueue(`${key}:${index}`, input.peerId, { text,
      ...(index === parts.length - 1 ? { buttons: [{ label: "Отправить", action: send }] } : {}) }, binding.id));
  }

  async verifyGeneratedTurn(binding: Binding, id: string, operationId?: string): Promise<void> {
    const saved = this.require(binding, id, operationId);
    if (saved.origin === "generated" && (!this.sampling || await this.sampling.latestCompleted(binding) !== saved.turnId))
      throw new ActionRejectedError("Эта подсказка устарела. Запроси новую через /suggest.");
    this.require(binding, id, operationId);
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
    if (live?.id !== binding.id || this.availableId(live) !== previousId) return;
    const saved = this.current(live)!;
    this.save(live, { ...saved, usedBy: operationId });
  }

  releaseRejected(binding: Binding, id: string, operationId: string): void {
    const saved = this.current(binding);
    if (saved?.id !== id || saved.usedBy !== operationId || !saved.text) return;
    this.save(binding, { ...saved, usedBy: null });
  }
}
