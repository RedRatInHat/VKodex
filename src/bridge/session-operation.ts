/** Durable identifiers, supplied by the journal before any external write. */
export interface SessionOperation {
  readonly bindingId: string;
  readonly id: string;
}

export interface SessionEvidence {
  readonly bindingId: string;
  /** Only operation IDs proven by this client in this session. */
  readonly confirmedOperations: ReadonlySet<string>;
}

export type OperationResult<Reason, Receipt extends object = object> =
  | { readonly kind: "refused"; readonly reason: Reason }
  | ({ readonly kind: "confirmed" } & Receipt)
  | { readonly kind: "unknown"; readonly error?: unknown };

type Check = { readonly kind: "check"; readonly error?: unknown };

/** Only the owner of a freshly claimed operation can submit. After that one
 * attempt, the adapter can request a read, never another submission. */
export async function attemptOperation<Reason, Receipt extends object = object>(session: {
  submit(): Promise<OperationResult<Reason, Receipt> | Check>;
  reconcile(): Promise<OperationResult<Reason, Receipt>>;
}): Promise<OperationResult<Reason, Receipt>> {
  let attempt;
  try { attempt = await session.submit(); }
  catch (error) { return { kind: "unknown", error }; }
  if (attempt.kind !== "check") return attempt;
  try {
    const result = await session.reconcile();
    return result.kind === "unknown" && "error" in attempt ? { kind: "unknown", error: attempt.error } : result;
  } catch (error) {
    return { kind: "unknown", error: "error" in attempt ? attempt.error : error };
  }
}

type Submission<Reason> =
  | { readonly kind: "refused"; readonly reason: Reason }
  | { readonly kind: "check" }
  | { readonly kind: "receipt"; readonly operation: SessionOperation };

export interface SessionReconciliation {
  reconcile(): Promise<SessionEvidence>;
}

type Dispatch<Reason> = SessionReconciliation & {
  submit(): Promise<Submission<Reason>>;
};

function evidenceFor(op: SessionOperation, evidence: SessionEvidence): OperationResult<never> {
  return evidence.bindingId === op.bindingId && evidence.confirmedOperations.has(op.id)
    ? { kind: "confirmed" } : { kind: "unknown" };
}

/** Recovery has no write callback. Missing evidence is never permission to retry. */
export async function reconcileOperation(op: SessionOperation, session: SessionReconciliation): Promise<OperationResult<never>> {
  try { return evidenceFor(op, await session.reconcile()); }
  catch (error) { return { kind: "unknown", error }; }
}

/** The application classifies only explicit preflight refusals as unattempted.
 * Losing the connection, the reply or the proof leaves a durable pending entry. */
export function dispatchOperation<Reason>(op: SessionOperation, session: Dispatch<Reason>): Promise<OperationResult<Reason>> {
  return attemptOperation<Reason>({
    async submit() {
      const result = await session.submit();
      if (result.kind === "refused") return result;
      if (result.kind === "receipt" && result.operation.id === op.id && result.operation.bindingId === op.bindingId)
        return { kind: "confirmed" };
      return { kind: "check" };
    },
    reconcile: () => reconcileOperation(op, session),
  });
}
