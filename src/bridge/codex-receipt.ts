import { sameTask, type CodexTasks } from "../core/codex-tasks.js";
import { comparablePath } from "../core/paths.js";
import type { Binding } from "./contracts.js";
import { observedTerminal } from "./mirror.js";
import type { OperationResult } from "./session-operation.js";
import type { BridgeStore } from "./store.js";

type Lookup = Pick<CodexTasks, "findAcceptedInput" | "findQueuedSubmissionOutcome" | "findQueuedSubmission">;
type CodexResult = OperationResult<"queue", { turnId: string } | { submissionId: string }>;

// A read is never a claim. Capture the epoch before starting the first
// asynchronous lookup and check it again where the result is committed.
export function currentCodexStream(store: BridgeStore, original: Binding, generation: number) {
  const current = store.getBinding(original.id);
  return !!current?.attached && current.peerId !== null && current.peerId === original.peerId &&
    sameTask(current, original) && store.streamGeneration(original.id) === generation &&
    (current.rolloutPath ? comparablePath(current.rolloutPath) : undefined) ===
    (original.rolloutPath ? comparablePath(original.rolloutPath) : undefined);
}

// The native clientId proves a turn. An acknowledged queue item has its own
// identifier and may only be promoted to a turn by a later observation.
export async function readCodexReceipt(client: Lookup, binding: Binding, operationId: string,
  current: () => boolean): Promise<CodexResult> {
  const unknown = { kind: "unknown" } as const;
  if (!current()) return unknown;
  const turnId = await client.findAcceptedInput?.(binding, operationId).catch(() => null);
  if (!current()) return unknown;
  if (turnId) return { kind: "confirmed", turnId };
  const outcome = await client.findQueuedSubmissionOutcome?.(binding, operationId).catch(() => null);
  if (!current()) return unknown;
  if (outcome?.state === "rejected") return { kind: "refused", reason: "queue" };
  if (outcome?.state === "unknown") return unknown;
  const submissionId = outcome?.state === "accepted" ? outcome.submissionId :
    await client.findQueuedSubmission?.(binding, operationId).catch(() => null);
  return submissionId && current() ? { kind: "confirmed", submissionId } : unknown;
}

// Finals and terminal statuses can reach the observer before the RPC returns.
// The delivery journal already owns such a result, including any VK retry.
export function trackCodexTurn(store: BridgeStore, binding: Binding, turnId: string, operationId: string) {
  if (observedTerminal(store, binding, turnId)) {
    store.settleAcceptedTurn(binding.id, turnId);
    return false;
  }
  store.rememberAcceptedTurn(binding.id, turnId, operationId);
  return true;
}
