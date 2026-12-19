import { createHash } from "node:crypto";
import type { TaskEvent } from "./contracts.js";
import type { TaskObservationCheckpoint as ProjectionCheckpoint, TaskObservationOptions as ProjectionOptions } from "../core/task-observation.js";
import { isObject, type IpcObject } from "./ipc-client.js";
import { comparablePath } from "./paths.js";
import { parseAsyncQuestionReply } from "./questions.js";
import { isAutomationHeartbeatInput, visibleAutomationHeartbeatOutput } from "../core/automation-heartbeat.js";
import { isNativeFunctionOutput, nativeAgentCommunication } from "./agent-communication.js";

export type { ProjectionCheckpoint, ProjectionOptions };

function forEachTurn(state: IpcObject, visit: (turn: unknown) => void): void {
  if (Array.isArray(state.turns)) for (const turn of state.turns) visit(turn);
  const history = isObject(state.turnHistory) ? state.turnHistory.history : undefined;
  const entities = isObject(history) ? history.entitiesByKey : undefined;
  if (isObject(entities)) {
    for (const key in entities) if (Object.hasOwn(entities, key)) visit(entities[key]);
  }
}

export function turnsFromState(state: IpcObject): IpcObject[] {
  const turns = new Map<string, IpcObject>();
  forEachTurn(state, value => {
    if (isObject(value) && typeof value.turnId === "string" && Array.isArray(value.items)) turns.set(value.turnId, value);
  });
  return [...turns.values()].sort((a, b) => Number(a.turnStartedAtMs ?? 0) - Number(b.turnStartedAtMs ?? 0));
}

/** Optimistic inputs have no usable ID yet, but already preclude an edit. */
export function hasPendingInput(state: IpcObject): boolean {
  let pending = false;
  forEachTurn(state, turn => {
    if (isObject(turn) && turn.status === "inProgress" && (!turn.turnId || !Array.isArray(turn.items))) pending = true;
  });
  return pending;
}

export function summarizeTurnState(state: IpcObject): {
  progress: "none" | "live" | "orphaned" | "ambiguous";
  hasAnyTurn: boolean;
  hasTerminalTurn: boolean;
} {
  let hasAnyTurn = false;
  let hasTerminalTurn = false;
  let inProgressCount = 0;
  let finiteStartedCount = 0;
  let latestStarted = -Infinity;
  let latestTerminal = -Infinity;
  const runtimeStatus = isObject(state.threadRuntimeStatus) ? state.threadRuntimeStatus.type : undefined;
  const countInProgress = (turn: IpcObject): void => {
    inProgressCount++;
    const started = Number(turn.turnStartedAtMs);
    if (Number.isFinite(started)) {
      finiteStartedCount++;
      latestStarted = Math.max(latestStarted, started);
    }
  };
  const terminal = (turn: IpcObject): boolean =>
    turn.status === "completed" || turn.status === "failed" || turn.status === "interrupted";
  let optimistic: { clientId: string; turn: IpcObject }[] | undefined;
  const visit = (value: unknown): void => {
    hasAnyTurn = true;
    if (!isObject(value)) return;
    const status = value.status;
    if (status === "inProgress") {
      const params = value.params;
      // Desktop keeps composer follow-ups on an optimistic row even when the
      // owner is idle. They have their own delivery state and are left intact.
      if (runtimeStatus === "idle" && value.turnId === null && Array.isArray(value.items)
        && value.items.every(item => isObject(item) && item.type === "steeringUserMessage")
        && isObject(params) && typeof state.id === "string" && params.threadId === state.id
        && typeof params.clientUserMessageId === "string" && params.clientUserMessageId.length > 0) {
        (optimistic ??= []).push({ clientId: params.clientUserMessageId, turn: value });
      } else countInProgress(value);
    }
    if (terminal(value)) {
      hasTerminalTurn = true;
      const started = Number(value.turnStartedAtMs);
      if (Number.isFinite(started)) latestTerminal = Math.max(latestTerminal, started);
    }
  };
  forEachTurn(state, visit);
  if (optimistic) {
    // An owner can leave an optimistic start in history after its input was
    // incorporated into a real turn. Its local timestamp may even be later.
    const received = new Set<string>();
    if (hasTerminalTurn) forEachTurn(state, turn => {
      if (!isObject(turn) || !terminal(turn) || typeof turn.turnId !== "string" || !turn.turnId
        || !Array.isArray(turn.items) || (isObject(turn.params) && turn.params.threadId !== undefined && turn.params.threadId !== state.id)) return;
      for (const item of turn.items) {
        if (isObject(item) && item.type === "userMessage" && typeof item.clientId === "string") received.add(item.clientId);
      }
    });
    for (const entry of optimistic) if (!received.has(entry.clientId)) countInProgress(entry.turn);
  }
  if (inProgressCount === 0) return { progress: optimistic ? "orphaned" : "none", hasAnyTurn, hasTerminalTurn };
  // A runtime error terminates activity even if restored history still contains
  // an old inProgress entry. It must never route a new prompt as a steer.
  if (runtimeStatus === "systemError") return { progress: "orphaned", hasAnyTurn, hasTerminalTurn };
  // A renderer may keep reporting an active runtime after a newer turn has
  // already failed. Its older in-progress history is no longer a live turn.
  if (finiteStartedCount === inProgressCount && latestTerminal > latestStarted)
    return { progress: "orphaned", hasAnyTurn, hasTerminalTurn };
  if (runtimeStatus === undefined || runtimeStatus === "active") return { progress: "live", hasAnyTurn, hasTerminalTurn };
  return { progress: "ambiguous", hasAnyTurn, hasTerminalTurn };
}

export function inProgressState(state: IpcObject): "none" | "live" | "orphaned" | "ambiguous" {
  return summarizeTurnState(state).progress;
}

/**
 * Codex history can retain an orphaned `inProgress` turn after a crash or an
 * edited branch rebuild. An explicit runtime state is newer and authoritative:
 * `idle`/`notLoaded`/`systemError` means historical entries are not live anymore.
 */
export function activeTurnsFromState(state: IpcObject): IpcObject[] {
  if (inProgressState(state) !== "live") return [];
  return turnsFromState(state).filter(turn => turn.status === "inProgress");
}

function userText(input: unknown): string {
  if (!Array.isArray(input)) return "";
  return input.filter(isObject).filter(item => item.type === "text" && typeof item.text === "string").map(item => item.text).join("\n");
}

type SemanticEvent = Exclude<TaskEvent, { readonly type: "status" }>;

function identityKey(event: TaskEvent): string {
  return JSON.stringify([event.turnId, event.type, event.id]);
}

function hash(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function semanticDigest(event: SemanticEvent): string {
  // Desktop rewrites can change line endings or leave an extra terminal space.
  // Preserve all internal whitespace because it can be meaningful source code.
  const text = event.text.replace(/\r\n?/gu, "\n").trimEnd();
  return hash(JSON.stringify([event.type, text]));
}

function counts(values: Readonly<Record<string, string>>): Map<string, number> {
  const result = new Map<string, number>();
  for (const value of Object.values(values)) result.set(value, (result.get(value) ?? 0) + 1);
  return result;
}

export function projectSnapshot(state: IpcObject, previous: ProjectionCheckpoint | null, now = Date.now(), options: ProjectionOptions = {}): { checkpoint: ProjectionCheckpoint; events: TaskEvent[] } {
  const turns = turnsFromState(state);
  const activeTurns = inProgressState(state) === "live" ? turns.filter(turn => turn.status === "inProgress") : [];
  const activeTurnIds = new Set(activeTurns.map(turn => String(turn.turnId)));
  const since = previous?.since ?? now;
  const attachedActive = activeTurns.at(-1);
  const activeAtAttach = previous?.activeAtAttach ?? (attachedActive ? [String(attachedActive.turnId)] : []);
  const previouslyActive = new Set(previous?.active ?? []);
  const rebaseline = previous !== null && options.rebaseline === true;
  const lastObservedAt = previous?.lastObservedAt;
  const asyncMessagesSince = previous?.asyncMessagesSince ?? lastObservedAt ?? now;
  const seen: Record<string, string> = { ...previous?.seen };
  const previousSemantic = previous?.semanticByIdentity ?? {};
  const semanticByIdentity: Record<string, string> = { ...previousSemantic };
  const previousSemanticCounts = counts(previousSemantic);
  const currentSemanticCounts = new Map<string, number>();
  const recoverFinalTurnIds = new Set(options.recoverFinalTurnIds ?? []);
  const rolloutPath = typeof state.rolloutPath === "string" ? comparablePath(state.rolloutPath) : previous?.rolloutPath;
  const historyRebuilt = previous?.rolloutPath !== undefined && rolloutPath !== undefined && previous.rolloutPath !== rolloutPath;
  const events: TaskEvent[] = [];
  const quietTurns = new Set(previous?.quietTurnIds ?? []);
  const eligible = (turn: IpcObject): boolean => activeAtAttach.includes(String(turn.turnId)) || Number(turn.turnStartedAtMs ?? 0) >= since;
  const emitStatus = (event: Extract<TaskEvent, { readonly type: "status" }>, allowInitial = false, recover = false): void => {
    const key = identityKey(event);
    const digest = hash(JSON.stringify(event));
    if (recover || seen[key] !== digest && (previous !== null || allowInitial) && !rebaseline) events.push(event);
    seen[key] = digest;
  };
  const emitSemantic = (event: SemanticEvent, allowRebaseline = false, deliver = true): void => {
    const key = identityKey(event);
    const semantic = semanticDigest(event);
    const occurrence = (currentSemanticCounts.get(semantic) ?? 0) + 1;
    currentSemanticCounts.set(semantic, occurrence);
    const knownSemantic = previousSemantic[key];
    const previousCount = previousSemanticCounts.get(semantic) ?? 0;
    const semanticallyNew = knownSemantic === undefined
      ? historyRebuilt ? previousCount === 0 : occurrence > previousCount
      : knownSemantic !== semantic;
    const digest = hash(JSON.stringify(event));
    const changed = seen[key] !== digest;
    const recoverFinal = event.type === "final" && recoverFinalTurnIds.has(event.turnId)
      && !(options.finalRecorded?.(event.id) ?? false);
    const accepted = recoverFinal || (changed && semanticallyNew && (previous !== null || event.type === "agentCommunication") && (!rebaseline || allowRebaseline));
    if (accepted && deliver) events.push(event);
    // A duplicate identity created only by history rewriting is deliberately
    // not remembered: otherwise every rewrite would inflate occurrence counts.
    if (previous === null || knownSemantic !== undefined || semanticallyNew) semanticByIdentity[key] = semantic;
    seen[key] = digest;
  };
  for (const turn of turns) {
    const turnId = String(turn.turnId);
    const turnEligible = eligible(turn) || recoverFinalTurnIds.has(turnId);
    if (!turnEligible) continue;
    const startedWhileDisconnected = rebaseline && lastObservedAt !== undefined
      && Number(turn.turnStartedAtMs) > lastObservedAt;
    const items = (turn.items as unknown[]).filter(isObject);
    const automationHeartbeat = quietTurns.has(turnId)
      || items.some(item => item.type === "userMessage" && isAutomationHeartbeatInput(userText(item.content)));
    if (automationHeartbeat) quietTurns.add(turnId);
    const origins = new Map<string, string>();
    for (const item of items) {
      if (item.type === "steeringUserMessage" && item.status === "accepted" && typeof item.serverUserMessageId === "string" && typeof item.clientUserMessageId === "string") {
        origins.set(item.serverUserMessageId, item.clientUserMessageId);
      }
    }
    for (const item of items) {
      if (typeof item.id !== "string") continue;
      const id = item.id;
      if (item.type === "userMessage") {
        const operationId = origins.get(id) ?? (typeof item.clientId === "string" ? item.clientId : undefined);
        const answers = parseAsyncQuestionReply(item.content);
        const text = answers.length ? answers.map(a => `Ответ на вопрос Codex «${a.question}»: ${a.answer}`).join("\n") : userText(item.content);
        if (text && !isAutomationHeartbeatInput(text)) emitSemantic({ type: "user", id, turnId, text, ...(operationId ? { operationId } : {}) }, startedWhileDisconnected);
      } else if (item.type === "mcpToolCall" || item.type === "collabAgentToolCall" || isNativeFunctionOutput(item)) {
        if (options.agentMessagesSince !== undefined && typeof state.id === "string") {
          const mail = nativeAgentCommunication(item, turnId, state.id);
          if (mail) {
            const since = isNativeFunctionOutput(item)
              ? Math.max(options.agentMessagesSince, options.delegationsSince ?? 0) : options.agentMessagesSince;
            // Some snapshots omit item timestamps. Remember the initial contents of a running turn
            // so a newly appended send in that same turn is visible without replaying its older sends.
            const at = typeof item.completedAtMs === "number" ? item.completedAtMs : Number(turn.turnStartedAtMs);
            const observedLive = item.completedAtMs == null && !rebaseline && !historyRebuilt && previouslyActive.has(turnId)
              && lastObservedAt !== undefined && lastObservedAt >= since;
            emitSemantic(mail, true, at >= since || observedLive);
          }
        }
      } else if (item.type === "agentMessage" && typeof item.text === "string") {
        if (item.delivery === "async") {
          // Async is a delivery mode. Only an explicit question list creates controls.
          const hasNoQuestions = item.questions == null || Array.isArray(item.questions) && item.questions.length === 0;
          if (hasNoQuestions && typeof item.completedAtMs === "number" && Number.isSafeInteger(item.completedAtMs)
            && item.completedAtMs > asyncMessagesSince && item.text.trim()) {
            emitSemantic({ type: "message", id, turnId, text: item.text }, true);
          }
          continue;
        }
        // The first snapshot is a baseline even when the turn is already active.
        // Replaying its accumulated commentary would flood a newly linked VK chat
        // with progress that happened before the user connected it. A later edit
        // to the same item (or genuinely new content) is emitted.
        if (item.phase === "commentary") {
          // Heartbeat origin hides scheduler metadata, not visible live work.
          // Old versions never checkpointed its suppressed commentary: do not
          // replay that backlog from already terminal heartbeat turns on upgrade.
          if (!automationHeartbeat || activeTurnIds.has(turnId)) {
            const text = automationHeartbeat ? visibleAutomationHeartbeatOutput(item.text) : item.text;
            if (text) emitSemantic({ type: "progress", id, turnId, text });
          }
        }
        else if ((item.phase === "final_answer" || item.phase === "final") && turn.status === "completed") {
          const text = automationHeartbeat ? visibleAutomationHeartbeatOutput(item.text) : item.text;
          if (text) emitSemantic({ type: "final", id, turnId, text, ...(automationHeartbeat ? { showMenu: false as const } : {}) },
            previouslyActive.has(turnId) || startedWhileDisconnected);
        }
      }
    }
    const status = turn.status === "inProgress" ? activeTurnIds.has(turnId) ? "running" : null : turn.status === "completed" ? "completed" : turn.status === "interrupted" ? "interrupted" : turn.status === "failed" ? "failed" : null;
    if (status && turnEligible) emitStatus({ type: "status", id: `status:${turnId}`, turnId, status }, turn.status === "inProgress",
      status !== "running" && status !== "completed" && recoverFinalTurnIds.has(turnId));
  }
  const activeTurn = activeTurns.filter(eligible).at(-1);
  const active = activeTurn ? [String(activeTurn.turnId)] : [];
  return { checkpoint: { since, lastObservedAt: now, asyncMessagesSince, activeAtAttach, active, seen, semanticByIdentity,
    ...(quietTurns.size ? { quietTurnIds: [...quietTurns].slice(-256) } : {}), ...(rolloutPath ? { rolloutPath } : {}),
    ...(rolloutPath && previous?.rolloutPath && comparablePath(previous.rolloutPath) === rolloutPath && previous.rolloutCursor
      ? { rolloutCursor: previous.rolloutCursor } : {}) }, events };
}
