import { ActionRejectedError, TaskNotOpenError, UncertainActionError, sameTask,
  type CodexTasks, type QueuedSubmissionOutcome, type SubmitTaskReceipt, type SubmitTaskRequest } from "../core/codex-tasks.js";
import { comparablePath } from "../core/paths.js";
import type { TaskObservation } from "../core/task-observation.js";
import type { Binding } from "./contracts.js";
import { diagnosticError, diagnosticEvent } from "./diagnostics.js";
import type { TaskFiles } from "./files.js";
import { observedTerminal } from "./mirror.js";
import { attemptOperation, type OperationResult } from "./session-operation.js";
import type { BridgeStore } from "./store.js";

type Lookup = Pick<CodexTasks, "findAcceptedInput" | "findQueuedSubmissionOutcome" | "findQueuedSubmission">;
type QueuedReceipt = { submissionId: string };
type Evidence = { turnId: string } | QueuedReceipt;
type CodexResult = OperationResult<"queue", Evidence>;
type Submission = Lookup & Pick<CodexTasks, "submitWithReceipt" | "submit" | "queue">;
type Reason = ActionRejectedError | TaskNotOpenError | "queue";
type Proof = Evidence | { receipt: SubmitTaskReceipt | null };
type PromptResult = OperationResult<Reason, Proof>;

function validId(id: unknown): id is string {
  return typeof id === "string" && id.trim().length > 0;
}

export function queuedCodexResult(outcome: QueuedSubmissionOutcome): OperationResult<"queue", QueuedReceipt> {
  if (outcome.state === "rejected") return { kind: "refused", reason: "queue" };
  return outcome.state === "accepted" && validId(outcome.submissionId)
    ? { kind: "confirmed", submissionId: outcome.submissionId } : { kind: "unknown" };
}

/** Only failures of the native call can require a history read. A successful
 * legacy call has no turn proof and cannot be used to enable editing. */
export function submitCodexPrompt(client: Submission, request: SubmitTaskRequest & { task: Binding },
  queued: boolean, current: () => boolean): Promise<PromptResult> {
  diagnosticEvent("input.adapter", { stage: queued ? "queue" : "dispatch", outcome: "start" });
  return attemptOperation<Reason, Proof>({
    async submit() {
      try {
        let receipt: SubmitTaskReceipt | null;
        if (queued) {
          if (!client.queue) throw new ActionRejectedError("Штатная очередь недоступна в этом подключении Codex.");
          receipt = { mode: "queue", submissionId: await client.queue(request) };
        } else if (client.submitWithReceipt) {
          receipt = await client.submitWithReceipt(request);
          if (!receipt) throw new UncertainActionError();
        } else {
          await client.submit(request);
          receipt = null;
        }
        if (receipt?.mode === "queue" && !validId(receipt.submissionId)) throw new UncertainActionError();
        if (receipt && receipt.mode !== "queue" && receipt.turnId !== null && !validId(receipt.turnId))
          throw new UncertainActionError();
        return { kind: "confirmed", receipt };
      } catch (error) {
        diagnosticEvent("input.adapter", { outcome: "failure", ...diagnosticError(error) });
        return error instanceof ActionRejectedError || error instanceof TaskNotOpenError
          ? { kind: "refused", reason: error } : { kind: "check", error };
      }
    },
    reconcile: () => readCodexReceipt(client, request.task, request.operationId, current),
  });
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
  let turnId: string | null | undefined;
  try { turnId = await client.findAcceptedInput?.(binding, operationId); }
  catch { /* Queue evidence is independent of the turn history. */ }
  if (!current()) return unknown;
  if (validId(turnId)) return { kind: "confirmed", turnId };
  try {
    const outcome = await client.findQueuedSubmissionOutcome?.(binding, operationId);
    if (!current()) return unknown;
    // Only absence of a result permits the older API. A failed status check
    // must not be downgraded to a less precise queue lookup.
    if (outcome) return queuedCodexResult(outcome);
    const submissionId = await client.findQueuedSubmission?.(binding, operationId);
    return validId(submissionId) && current() ? { kind: "confirmed", submissionId } : unknown;
  } catch { return unknown; }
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

// A queue receipt gains a turn ID only in a later client snapshot. Identify
// retired turns before exposing the snapshot, even in observation-only mode.
export function observeCodexInputs(store: BridgeStore, binding: Binding, observation: TaskObservation,
  options: { observeOnly: true } | { observeOnly: false; files: TaskFiles | undefined }) {
  const pendingFiles = !options.observeOnly ? options.files?.pendingQueuedOperations(binding.id) : undefined;
  const pendingQueue = new Map(store.queuedInputs(binding.id).map(item => [item.operationId, item]));
  const retiredInputs = store.retiredPromptIds(binding);
  const retired = new Set(store.acceptedTurns(binding.id).filter(item => item.nativeOnly).map(item => item.turnId));
  for (const id of retired) store.rememberRetiredTurn(binding, id); // Includes pre-existing nativeOnly receipts.
  if (!pendingFiles?.size && !pendingQueue.size && !retired.size && !retiredInputs.size) return;
  for (const input of observation.inputs) {
    const terminal = ["completed", "failed", "interrupted"].includes(input.status);
    if (!options.observeOnly && terminal && retired.has(input.turnId)) store.settleAcceptedTurn(binding.id, input.turnId);
    for (const operationId of input.operationIds) {
      const queued = pendingQueue.get(operationId);
      if (queued?.nativeOnly || retiredInputs.has(operationId)) store.rememberRetiredTurn(binding, input.turnId);
      if (options.observeOnly) continue;
      if (pendingFiles?.has(operationId)) {
        options.files?.associateTurn(binding.id, operationId, input.turnId);
        if (terminal) options.files?.observe(binding.id, "idle", input.turnId);
      }
      if (!queued || (queued.nativeOnly && !terminal)) continue;
      store.settleQueuedInput(binding.id, operationId);
      store.setValue(`queue-history:${binding.id}:${operationId}`, null);
      if (!queued.nativeOnly) trackCodexTurn(store, binding, input.turnId, operationId);
      pendingQueue.delete(operationId);
    }
  }
}
