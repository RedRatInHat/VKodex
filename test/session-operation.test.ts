import { test } from "node:test";
import { strict as assert } from "node:assert";
import { attemptOperation, dispatchOperation, reconcileOperation } from "../src/bridge/session-operation.js";

const operation = { bindingId: "scope", id: "attempt" };

test("only an explicit check can read after a write and it never converts read errors into refusals", async () => {
  const lost = Error("missing receipt");
  let writes = 0, reads = 0;
  const reconcile = async (): Promise<never> => { reads++; throw Error("read denied"); };
  assert.deepEqual(await attemptOperation({
    async submit() { writes++; throw lost; }, reconcile,
  }), { kind: "unknown", error: lost });
  assert.equal(reads, 0);
  assert.deepEqual(await attemptOperation({
    async submit() { writes++; return { kind: "check", error: lost }; }, reconcile,
  }), { kind: "unknown", error: lost });
  assert.equal(reads, 1);
  assert.equal(writes, 2);
});

test("an explicit lookup can confirm typed evidence or a proven refusal from the adapter", async () => {
  for (const result of [{ kind: "confirmed", ticket: 123 }, { kind: "refused", reason: "cancelled" }] as const) {
    const actual = await attemptOperation<string, { ticket: number }>({
      async submit() { return { kind: "check", error: Error("timeout") }; },
      async reconcile() { return result; },
    });
    assert.deepEqual(actual, result);
  }
});

test("preflight refusal and a precise native receipt need no extra history call", async () => {
  const reconcile = async (): Promise<never> => { throw Error("unexpected read"); };
  const refused = await dispatchOperation(operation, { reconcile, submit: async () => ({ kind: "refused", reason: "busy" }) });
  assert.deepEqual(refused, { kind: "refused", reason: "busy" });
  assert.deepEqual(await dispatchOperation(operation, {
    reconcile, submit: async () => ({ kind: "receipt", operation }),
  }), { kind: "confirmed" });
});

test("unrelated receipts, an unrelated binding and an empty history cannot confirm an operation", async () => {
  let sent = 0;
  for (const [bindingId, ids] of [["scope", []], ["scope", ["other"]], ["other", ["attempt"]]] as const) {
    const outcome = await dispatchOperation(operation, {
      async submit() { sent++; return { kind: "receipt", operation: { ...operation, id: "other" } }; },
      reconcile: async () => ({ bindingId, confirmedOperations: new Set<string>(ids) }),
    });
    assert.deepEqual(outcome, { kind: "unknown" });
  }
  assert.equal(sent, 3);
});

test("lost reply or history never retries the submission, late evidence is read-only", async () => {
  for (const point of ["submit", "observe", "pending", "ok"]) {
    let sent = 0;
    let visible = point === "ok";
    const session = {
      async submit() {
        sent++;
        if (point === "submit") throw Error("lost acknowledgement");
        return { kind: "check" as const };
      },
      async reconcile() {
        if (point === "observe" && !visible) throw Error("disconnected");
        return { bindingId: operation.bindingId, confirmedOperations: new Set(visible ? [operation.id] : []) };
      },
    };
    assert.equal((await dispatchOperation(operation, session)).kind, visible ? "confirmed" : "unknown");
    visible = true;
    assert.deepEqual(await reconcileOperation(operation, session), { kind: "confirmed" });
    assert.equal(sent, 1);
  }
});
