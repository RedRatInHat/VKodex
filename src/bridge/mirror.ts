import { createHash } from "node:crypto";
import { taskKey, type TaskEvent } from "../core/codex-tasks.js";
import { codexProgressText } from "../core/codex-progress.js";
import { comparablePath } from "../core/paths.js";
import { protectedText } from "../lib/text.js";
import { sessionOutput, sessionProgress } from "./session-output.js";
import { BridgeStore } from "./store.js";
import { MENU_BUTTON, SCREENED_AGENT_MAIL, type Binding } from "./contracts.js";
import type { TaskObservation } from "../core/task-observation.js";
import { TaskSuggestions } from "./suggestions.js";

const USER_REQUEST_PREFIX = "## user request\n\n";
const LATE_USER_REQUEST_PREFIX = "Вход этого хода:\n\n";
const MENU_FOOTER = "\n\nМеню задачи:";

// Agent mail can also arrive via an owner snapshot, bypassing the rollout
// parser. Check the entire envelope before a split can separate a key from
// its value. Preserve agent labels such as /root/qa and normal public URLs.
function privateAgentMail(text: string): boolean {
  return protectedText(text) || /\[VKodex\s*·\s*служебное\]|<codex_delegation>|file:\/\//iu.test(text)
    || /(?:^|[^\p{L}\p{N}_])(?:[a-z]:[\\/]|\\\\[^\\\s]+\\|\/(?:home|Users|private|var|tmp|mnt|etc)\/)/iu.test(text);
}

export const MIRROR_ORDERING_GRACE_MS = 2_000;
interface MirrorEpoch { taskKey: string; generation: number; rolloutPath?: string; }
interface DeferredMirror extends MirrorEpoch { firstSeenAt: number; events: TaskEvent[]; }
interface ReadyMirror extends MirrorEpoch { withoutInput: boolean; }

function matchesEpoch(store: BridgeStore, binding: Binding, epoch: MirrorEpoch | null): boolean {
  return !!epoch && epoch.taskKey === taskKey(binding) && epoch.generation === store.streamGeneration(binding.id)
    && (epoch.rolloutPath ? comparablePath(epoch.rolloutPath) : undefined)
      === (binding.rolloutPath ? comparablePath(binding.rolloutPath) : undefined);
}

export function observedTerminal(store: BridgeStore, binding: Binding, turnId: string): boolean {
  return matchesEpoch(store, binding, store.getValue(`mirror-terminal:${binding.id}:${turnId}`));
}

export class TaskMirror {
  constructor(private readonly store: BridgeStore, private readonly chunkSize = 3_500,
    private readonly now: () => number = Date.now, private readonly suggestions = new TaskSuggestions(store)) {
    if (!Number.isInteger(chunkSize) || chunkSize < Math.max(USER_REQUEST_PREFIX.length, LATE_USER_REQUEST_PREFIX.length, MENU_FOOTER.length) + 2) {
      throw new RangeError("Mirror chunk size must leave room for the user request label and text");
    }
  }

  /** A terminal observation from this exact task epoch was already handled.
   * The VK delivery journal owns any remaining send or retry independently. */
  hasObservedTerminal(bindingId: string, turnId: string): boolean {
    const binding = this.store.getBinding(bindingId);
    return !!binding?.attached && observedTerminal(this.store, binding, turnId);
  }

  /** Reorder near-simultaneous input/output only. An input, goal, or recognized
   * initiation source is never required to publish visible assistant progress. */
  acceptObservation(bindingId: string, events: readonly TaskEvent[], inputTurnIds: readonly string[], activeTurnIds: readonly string[] = [],
    head?: Pick<TaskObservation, "latestTurnId" | "activeTurnId" | "prediction"> & Partial<Pick<TaskObservation, "details">>): void {
    const binding = this.store.getBinding(bindingId);
    if (!binding?.attached || binding.peerId === null) return;
    // History recovery can publish the input and answer in a single batch,
    // including in reverse order. Resolve their ownership before any delivery.
    if (events.some(event => event.type === "user" && event.operationId)) {
      const retired = new Set(this.store.retiredPromptIds(binding));
      for (const item of this.store.queuedInputs(binding.id)) if (item.nativeOnly) retired.add(item.operationId);
      for (const event of events) if (event.type === "user" && event.operationId && retired.has(event.operationId))
        this.store.rememberRetiredTurn(binding, event.turnId);
    }
    if (head) this.suggestions.observe(binding, head, head.latestTurnId !== "runtime" &&
      (head.details?.status === "idle" || events.some(event => event.type === "final" && event.showMenu !== false && event.turnId === head.latestTurnId)));
    else {
      // A live input from the rollout can precede the next owner snapshot.
      const newest = events.findLast(event => (event.type === "user" || event.type === "final" && event.showMenu !== false) && !this.store.hasEvent(binding.id, event.id)
        || event.type === "status" && event.status === "running");
      if (newest) this.suggestions.observe(binding, { latestTurnId: newest.turnId,
        activeTurnId: newest.type === "final" ? null : newest.turnId }, newest.type === "final");
    }
    // Upgrade legacy held events only after fresh evidence of this active turn.
    for (const turnId of activeTurnIds) {
      const pending = this.store.getValue<DeferredMirror | TaskEvent[]>(this.deferredKey(bindingId, turnId));
      if (Array.isArray(pending) && pending.length) this.store.setValue(this.deferredKey(bindingId, turnId),
        { ...this.epoch(binding), firstSeenAt: this.now(), events: pending } satisfies DeferredMirror);
    }
    const knownInputs = new Set(inputTurnIds);
    const byTurn = new Map<string, TaskEvent[]>();
    for (const event of events) {
      const group = byTurn.get(event.turnId) ?? [];
      group.push(event);
      byTurn.set(event.turnId, group);
      if (event.type === "user") knownInputs.add(event.turnId);
    }
    for (const [turnId, group] of byTurn) {
      if (this.store.isRetiredTurn(binding, turnId) || this.store.isReplacedTurn(binding, turnId)) continue;
      for (const event of group) if (event.type === "user") this.accept(bindingId, event);
      const terminal = group.some(event => event.type === "final" || event.type === "status"
        && ["completed", "failed", "interrupted"].includes(event.status));
      if (terminal) {
        this.store.setValue(`mirror-terminal:${bindingId}:${turnId}`, this.epoch(binding));
        this.store.setValue(this.deferredKey(bindingId, turnId), null);
      }
      if (knownInputs.has(turnId)) this.markReady(binding, turnId, false);
      const ready = knownInputs.has(turnId) || this.ready(binding, turnId) !== null || terminal;
      if (ready) this.flushDeferred(bindingId, turnId);
      for (const event of group) {
        if (event.type === "user") continue;
        if (event.type === "progress" && observedTerminal(this.store, binding, turnId)) continue;
        if ((event.type === "progress" || event.type === "final") && !ready) {
          this.defer(bindingId, event);
        } else this.accept(bindingId, event);
      }
    }
    // A baseline input may become visible with no new event in this snapshot.
    for (const turnId of inputTurnIds) if (!byTurn.has(turnId)) {
      this.markReady(binding, turnId, false);
      this.flushDeferred(bindingId, turnId);
    }
  }

  /** Runs on the delivery timer even if a task stream or owner lookup stalls. */
  tick(): void {
    this.store.atomic(() => {
      for (const { bindingId, turnId } of this.store.deferredMirrors()) {
        const binding = this.store.getBinding(bindingId);
        const key = this.deferredKey(bindingId, turnId);
        const pending = this.store.getValue<DeferredMirror | TaskEvent[]>(key);
        if (!binding?.attached || binding.peerId === null) { this.store.setValue(key, null); continue; }
        if (!pending || Array.isArray(pending)) continue;
        if (!matchesEpoch(this.store, binding, pending) || observedTerminal(this.store, binding, turnId)) {
          this.store.setValue(key, null); continue;
        }
        if (this.now() - pending.firstSeenAt < MIRROR_ORDERING_GRACE_MS) continue;
        this.markReady(binding, turnId, true);
        this.flushDeferred(bindingId, turnId);
      }
    });
  }

  private epoch(binding: Binding): MirrorEpoch {
    return { taskKey: taskKey(binding), generation: this.store.streamGeneration(binding.id),
      ...(binding.rolloutPath ? { rolloutPath: comparablePath(binding.rolloutPath) } : {}) };
  }

  private ready(binding: Binding, turnId: string): ReadyMirror | null {
    const ready = this.store.getValue<ReadyMirror>(`mirror-ready:${binding.id}:${turnId}`);
    return matchesEpoch(this.store, binding, ready) ? ready : null;
  }

  private markReady(binding: Binding, turnId: string, withoutInput: boolean): void {
    if (this.ready(binding, turnId)?.withoutInput === withoutInput) return;
    this.store.setValue(`mirror-ready:${binding.id}:${turnId}`, { ...this.epoch(binding), withoutInput } satisfies ReadyMirror);
  }

  private deferredKey(bindingId: string, turnId: string): string {
    return `deferred-mirror:${bindingId}:${turnId}`;
  }

  private defer(bindingId: string, event: Extract<TaskEvent, { type: "progress" | "final" }>): void {
    const key = this.deferredKey(bindingId, event.turnId);
    const binding = this.store.getBinding(bindingId)!;
    const saved = this.store.getValue<DeferredMirror | TaskEvent[]>(key);
    const batch: DeferredMirror = saved && !Array.isArray(saved) && matchesEpoch(this.store, binding, saved) ? saved
      : { ...this.epoch(binding), firstSeenAt: this.now(), events: Array.isArray(saved) ? saved : [] };
    const pending = batch.events;
    const index = pending.findIndex(item => item.type === event.type && item.id === event.id);
    if (index >= 0) pending[index] = event;
    else pending.push(event);
    // An unbounded commentary stream must not grow the SQLite value forever.
    while (pending.length > 128) {
      const oldestProgress = pending.findIndex(item => item.type === "progress");
      if (oldestProgress < 0) break;
      pending.splice(oldestProgress, 1);
    }
    this.store.setValue(key, batch);
  }

  private flushDeferred(bindingId: string, turnId: string): void {
    const key = this.deferredKey(bindingId, turnId);
    const binding = this.store.getBinding(bindingId);
    const saved = this.store.getValue<DeferredMirror | TaskEvent[]>(key);
    const pending = Array.isArray(saved) ? saved : binding && matchesEpoch(this.store, binding, saved) ? saved!.events : [];
    if (!pending.length) return;
    for (const event of pending) this.accept(bindingId, event);
    this.store.setValue(key, null);
  }

  accept(bindingId: string, event: TaskEvent): void {
    const binding = this.store.getBinding(bindingId);
    if (!binding?.attached || binding.peerId === null || this.store.isRetiredTurn(binding, event.turnId)
      || this.store.isReplacedTurn(binding, event.turnId)) return;
    if (event.type === "status") {
      if (event.status !== "running") this.store.retireTurnCommentary(bindingId, event.turnId);
      return;
    }
    if (event.type === "progress" && this.store.bindingDisplayMode(bindingId) === "final-only") return;
    const peerId = binding.peerId;
    this.store.atomic(() => {
      if (event.type === "progress") {
        const key = `commentary:${binding.id}:${event.turnId}:${event.id}`;
        const chunks = sessionProgress(codexProgressText(event.text), { size: this.chunkSize });
        const previousCount = this.store.getValue<number>(key) ?? 0;
        chunks.forEach((view, index) => {
          this.store.setValue(`commentary-base:${key}:${index}`, view);
          this.store.enqueue(`${key}:${index}`, peerId, view, binding.id, true, event.turnId);
        });
        for (let index = chunks.length; index < previousCount; index++) {
          this.store.setValue(`commentary-base:${key}:${index}`, null);
          this.store.withdrawCommentary(`${key}:${index}`);
        }
        this.store.setValue(key, chunks.length);
        return;
      }
      // Retire stale progress even when this final was already recorded before
      // a crash and is being observed again during recovery.
      if (event.type === "final") this.store.retireTurnCommentary(binding.id, event.turnId);
      if (!this.store.rememberEvent(binding.id, event.id)) return;
      if (event.type === "agentCommunication" &&
          (this.store.bindingDisplayMode(bindingId) === "final-only" || privateAgentMail(event.text))) return;
      if (event.type === "final") {
        const normalize = (text: string): string => text.replace(/\r\n?/gu, "\n").trimEnd();
        const content = normalize(event.text);
        const digest = createHash("sha256").update(content).digest("hex");
        const semanticId = `final-content:${event.turnId}:${digest}`;
        if (!this.store.rememberEvent(binding.id, semanticId)) return;
        // Existing installations have finals in the delivery journal but no
        // semantic marker yet. A later owner snapshot can give that same final
        // a new item ID, especially after the idle stream is reacquired.
        if (this.store.finalDeliveries(binding.id, event.turnId)
          .some(({ text, menu }) => normalize(menu && text.endsWith(MENU_FOOTER) ? text.slice(0, -MENU_FOOTER.length) : text) === content)) return;
      }
      if (event.type === "user" && event.operationId && this.store.isOwnOperation(event.operationId, binding)) return;
      if (event.type === "user" && event.operationId) {
        // A canonical client identity correlates a rollout item with its later
        // owner snapshot even when their item IDs differ. Never deduplicate by
        // text: two identical steering inputs can be genuine separate requests.
        // Mark before consuming the one-shot edit suppression, in this same
        // transaction, so its catch-up cannot later leak another copy.
        const clientKey = `user-client:${JSON.stringify([taskKey(binding), this.store.streamGeneration(binding.id),
          event.turnId, event.operationId])}`;
        if (!this.store.rememberEvent(binding.id, clientKey)) return;
      }
      if (event.type === "user" && this.store.consumeExpectedEditedUser(binding.id, event.text, event.turnId)) return;
      // A direct app input recovered from the rollout may later appear with a
      // different item ID in the owner's projected stream. This is scoped to
      // the verified turn; ordinary repeated user text is left untouched.
      if (event.type === "user") {
        const proof = this.store.getValue<{ taskKey: string; rolloutPath?: string; generation: number;
          userId: string; digest: string }>(`native-input-confirmation:${binding.id}:${event.turnId}`);
        if (proof?.taskKey === taskKey(binding) && proof.rolloutPath === binding.rolloutPath
          && proof.generation === this.store.streamGeneration(binding.id) && proof.userId !== event.id
          && proof.digest === createHash("sha256").update(event.text.replace(/\r\n?/gu, "\n").trimEnd()).digest("hex")) return;
      }
      const prefix = event.type === "user" ? this.ready(binding, event.turnId)?.withoutInput
        ? LATE_USER_REQUEST_PREFIX : USER_REQUEST_PREFIX : "";
      const showMenu = event.type === "final" && event.showMenu !== false;
      const views = sessionOutput(event.text, {
        size: this.chunkSize, prefix, footer: showMenu ? MENU_FOOTER : "",
        silent: event.type === "user" || event.type === "agentCommunication",
        lastButtons: showMenu ? () => {
          const suggestion = this.suggestions.finalButton(binding, event.turnId);
          return suggestion ? [MENU_BUTTON, suggestion] : [MENU_BUTTON];
        } : undefined,
      });
      const deliveryType = event.type === "agentCommunication" ? SCREENED_AGENT_MAIL : event.type === "message" ? "message" : "event";
      views.forEach((view, index) => {
        this.store.enqueue(`${deliveryType}:${binding.id}:${event.id}:${index}`, peerId, view, binding.id, false, event.turnId);
      });
    });
  }
}
