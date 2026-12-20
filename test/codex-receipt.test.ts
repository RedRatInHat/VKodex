import { strict as assert } from "node:assert";
import { test } from "node:test";
import { readCodexReceipt, submitCodexPrompt } from "../src/bridge/codex-receipt.js";
import type { Binding } from "../src/bridge/contracts.js";
import { ActionRejectedError, UncertainActionError } from "../src/core/codex-tasks.js";

const task: Binding = { id: "binding", threadId: "thread", hostId: "local", title: "test",
  peerId: 10, chatId: 1, attached: true, paused: false, chatState: "ready" };
const request = { task, operationId: "attempt", text: "test" };
const current = () => true;

test("a synchronous turn lookup failure can still be resolved by independent queue evidence", async () => {
  let writes = 0;
  const result = await submitCodexPrompt({
    async submit() { writes++; throw new UncertainActionError(); },
    findAcceptedInput() { throw Error("turn lookup unavailable"); },
    async findQueuedSubmissionOutcome(binding, id) {
      assert.equal(binding, task);
      assert.equal(id, request.operationId);
      return { state: "accepted", submissionId: "queue-item" };
    },
  }, request, false, current);
  assert.equal(writes, 1);
  assert.deepEqual(result, { kind: "confirmed", submissionId: "queue-item" });
});

test("a failed, unknown or malformed queue outcome cannot fall through to a weaker receipt", async () => {
  let reads = 0;
  for (const findQueuedSubmissionOutcome of [
    () => { throw Error("offline"); },
    async () => { throw Error("disconnected"); },
    async () => ({ state: "unknown" as const }),
    async () => ({ state: "accepted" as const, submissionId: "  " }),
  ]) {
    const result = await readCodexReceipt({
      findQueuedSubmissionOutcome, async findQueuedSubmission() { reads++; return "unrelated"; },
    }, task, request.operationId, current);
    assert.equal(result.kind, "unknown");
    assert.equal(reads, 0);
  }
  assert.deepEqual(await readCodexReceipt({
    async findQueuedSubmissionOutcome() { return null; }, async findQueuedSubmission() { return "legacy"; },
  }, task, request.operationId, current), { kind: "confirmed", submissionId: "legacy" });
});

test("an empty queue id never proves a submission, while a successful legacy call still stands", async () => {
  for (const queued of [true, false]) {
    let writes = 0;
    const result = await submitCodexPrompt({
      async queue() { writes++; return ""; },
      async submitWithReceipt() { writes++; return { mode: "queue", submissionId: " " }; },
      async submit() { assert.fail("no fallback"); },
    }, request, queued, current);
    assert.equal(writes, 1);
    assert.equal(result.kind, "unknown");
  }
  assert.deepEqual(await submitCodexPrompt({ async submit() {} }, request, false, current),
    { kind: "confirmed", receipt: null });
});

test("a lookup error preserves the original failure and never triggers another write", async () => {
  const lost = new UncertainActionError();
  let writes = 0;
  const result = await submitCodexPrompt({
    async submit() { writes++; throw lost; },
    findQueuedSubmission() { throw new ActionRejectedError("read failed"); },
  }, request, false, current);
  assert.deepEqual(result, { kind: "unknown", error: lost });
  assert.equal(writes, 1);
});

test("the old generation cannot reach the second read or confirm an unrelated turn", async () => {
  let live = true, reads = 0;
  const result = await readCodexReceipt({
    async findAcceptedInput() { live = false; return "earlier"; },
    async findQueuedSubmissionOutcome() { reads++; return { state: "rejected" }; },
  }, task, request.operationId, () => live);
  assert.equal(result.kind, "unknown");
  assert.equal(reads, 0);
});
