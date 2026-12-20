import { ActionRejectedError, TaskNotOpenError, sameTask, type CodexTasks, type SubmitTaskReceipt, type SubmitTaskRequest } from "../core/codex-tasks.js";
import { comparablePath } from "../core/paths.js";
import type { Binding } from "./contracts.js";
import { diagnosticError, diagnosticEvent } from "./diagnostics.js";
import type { TaskFiles } from "./files.js";
import { observedTerminal } from "./mirror.js";
import type { OperationResult } from "./session-operation.js";
import type { BridgeStore } from "./store.js";

type Lookup = Pick<CodexTasks, "findAcceptedInput" | "findQueuedSubmissionOutcome" | "findQueuedSubmission">;
type CodexResult = OperationResult<"queue", { turnId: string } | { submissionId: string }>;
type Submission = Lookup & Pick<CodexTasks, "submitWithReceipt" | "submit" | "queue">;
type PromptResult = CodexResult | OperationResult<ActionRejectedError | TaskNotOpenError, { receipt: SubmitTaskReceipt | null }>;

/** Only failures of the native call can require a history read. A successful
 * legacy call has no turn proof and cannot be used to enable editing. */
export async function submitCodexPrompt(client: Submission, request: SubmitTaskRequest & { task: Binding },
  queued: boolean, current: () => boolean): Promise<PromptResult> {
  diagnosticEvent("input.adapter", { stage: queued ? "queue" : "dispatch", outcome: "start" });
  try {
    if (queued) {
      if (!client.queue) throw new ActionRejectedError("Штатная очередь недоступна в этом подключении Codex.");
      return { kind: "confirmed", receipt: { mode: "queue", submissionId: await client.queue(request) } };
    }
    const receipt = client.submitWithReceipt ? await client.submitWithReceipt(request) : (await client.submit(request), null);
    return { kind: "confirmed", receipt };
  } catch (error) {
    diagnosticEvent("input.adapter", { outcome: "failure", ...diagnosticError(error) });
    if (error instanceof ActionRejectedError || error instanceof TaskNotOpenError) return { kind: "refused", reason: error };
    const evidence = await readCodexReceipt(client, request.task, request.operationId, current);
    return evidence.kind === "unknown" ? { kind: "unknown", error } : evidence;
  }
}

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

// Inside the caller's transaction, record the same evidence whether it came
// from the RPC or a later read. A retired stream owns only its original inbox.
export function settleCodexPrompt(store: BridgeStore, files: TaskFiles | undefined, binding: Binding | null,
  operationId: string, result: PromptResult) {
  const proof = result.kind === "confirmed" ? ("receipt" in result ? result.receipt : result) : null;
  const submissionId = proof && "submissionId" in proof ? proof.submissionId : undefined;
  const turnId = proof && "turnId" in proof ? proof.turnId ?? undefined : undefined;
  const state = result.kind === "confirmed" ? "accepted" : result.kind === "refused" ? "rejected" : "uncertain";
  store.settlePromptDispatch(operationId, state);
  if (!binding) return { turnId, submissionId, notify: false };
  if (submissionId !== undefined) {
    store.rememberQueuedInput(binding.id, operationId, submissionId);
    files?.markQueued(binding.id, operationId);
  }
  const notify = !turnId || trackCodexTurn(store, binding, turnId, operationId);
  files?.finish(binding.id, operationId, state, turnId);
  return { turnId, submissionId, notify };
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
