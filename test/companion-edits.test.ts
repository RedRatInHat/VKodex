import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { test } from "node:test";
import type { AppServerRpc } from "../src/codex/app-server-connection.js";
import { ActionRejectedError, UncertainActionError, type EditLastUserTurnRequest, type LastTurnEditProof } from "../src/core/codex-tasks.js";
import { CompanionEdits } from "../src/desktop/companion-edits.js";
import { validateProfile } from "../src/desktop/companion-profile.js";

type HistoryTurn = { id: string; items: { type: string; clientId: string; content: { type: string; text: string }[] }[] };
type History = (replacement: HistoryTurn, original: HistoryTurn, newer: HistoryTurn) => unknown[];

function fixture(fault?: "wire" | "queued" | "lost" | "different" | "bad-history" | "guard"
  | "cancelled" | "cancelled-newer" | "cancelled-steer" | "cancelled-mismatch" | "cancelled-wrong-client",
  history?: History) {
  const cancelled = fault?.startsWith("cancelled");
  const threadId = randomUUID(), bindingId = randomUUID(), turnId = randomUUID();
  const generation = randomUUID(), rollout = randomUUID();
  const expectedOperationId = randomUUID(), expectedTurnId = randomUUID();
  const target = { threadId, bindingId, expectedOperationId, expectedTurnId, sourceId: "" };
  const task = { hostId: "local", threadId };
  const text = "prepared with footer";
  const saved: LastTurnEditProof[] = [], calls: string[] = [];
  let wire = 31, writes = 0;
  const request: EditLastUserTurnRequest = {
    task, text: "original", operationId: expectedOperationId, expectedOperationId, expectedTurnId,
    nativeEdit: { bindingId, reserve(p) { saved.push(p); } },
    async beforeSend() {
      if (fault === "wire") wire++;
      return () => { if (fault === "guard") throw new ActionRejectedError("changed"); };
    },
  };
  const rpc: AppServerRpc = {
    async start() {}, currentInitializedSession: () => ({ generation: wire, initializeResult: {} }),
    onServerRequest() {}, onNotification() { return () => {}; }, async close() {},
    async request(method, params, options) {
      calls.push(method);
      const snapshot = { ...target, generation, rollout };
      if (method === "edit/check") {
        assert.deepEqual(params, target);
        const reply = { ...snapshot, state: fault === "queued" ? "queued" : "active" };
        options!.onResponseEnvelope!({ result: reply });
        return reply;
      }
      if (method === "edit/replace") {
        assert.equal(options!.mutating, true);
        assert.equal(options!.expectedGeneration, wire);
        options!.assertBeforeWrite!();
        assert.equal(saved.length, 1);
        assert.equal(saved[0]!.operationId, params!.operationId);
        assert.equal(params!.text, text);
        assert.equal(saved[0]!.inputDigest, createHash("sha256").update(text).digest("hex"));
        assert.notEqual(saved[0]!.operationId, expectedOperationId);
        writes++;
        if (fault === "lost" || fault === "bad-history" || cancelled) { wire++; throw new Error("lost"); }
        return { ...snapshot, operationId: params!.operationId, turnId, state: "started",
          bindingId: fault === "different" ? randomUUID() : bindingId };
      }
      if (method === "edit/result") {
        assert.equal(params!.generation, generation);
        assert.equal(params!.inputDigest, saved[0]!.inputDigest);
        assert.equal(params!.text, undefined);
        const result = { ...snapshot, operationId: params!.operationId, turnId: cancelled ? null : turnId,
          state: cancelled ? "changed" : "started", rollout: fault === "cancelled-mismatch" ? randomUUID() : rollout };
        options?.onResponseEnvelope?.({ result });
        return result;
      }
      assert.equal(method, "thread/turns/list");
      assert.deepEqual(params, { threadId, limit: 20, sortDirection: "desc", itemsView: "full" });
      assert.equal(options!.expectedGeneration, wire);
      if (history) {
        const turn = (id: string, clientId: string, body: string) => ({ id, items: [
          { type: "userMessage", clientId, content: [{ type: "text", text: body }] },
        ] });
        return { data: history(turn(turnId, saved[0]!.operationId, text),
          turn(expectedTurnId, expectedOperationId, "original with footer"), turn(randomUUID(), randomUUID(), "manual")) };
      }
      if (cancelled) return { data: [{ id: fault === "cancelled-newer" ? turnId : expectedTurnId,
        items: [{ type: "userMessage", clientId: fault === "cancelled-wrong-client" ? randomUUID() : expectedOperationId,
          content: [{ type: "text", text: "original with footer" }] },
        ...(fault === "cancelled-steer" ? [{ type: "steeringUserMessage" }] : [])] }] };
      return { data: [{ id: turnId, items: [{ type: "userMessage", clientId: saved[0]!.operationId,
        content: [{ type: "text", text: fault === "bad-history" ? "other" : text }] }] }] };
    },
  };
  const port = new CompanionEdits(rpc);
  return { request, saved, calls, turnId, writes: () => writes,
    run: () => port.replace(request, text, () => {}), read: () => port.read(task, saved[0]!) };
}

test("a static profile cannot grant native replacement", () => {
  const profile = { protocol: 1, client: "primary", home: process.cwd(), port: 18133, token: "a".repeat(43), threads: [randomUUID()] };
  assert.doesNotThrow(() => validateProfile(profile));
  for (const allowLastTextEdit of [true, 1, "false"]) assert.throws(() => validateProfile({ ...profile, allowLastTextEdit }));
});

test("replacement reserves its own id on the checked connection before the write", async () => {
  const f = fixture();
  const r = await f.run();
  assert.equal(r.turnId, f.turnId);
  assert.equal(r.operationId, f.saved[0]!.operationId);
  assert.equal(f.writes(), 1);
});

test("refused admission, changed connection and expired local guard never reserve or write", async () => {
  for (const fault of ["wire", "queued", "guard"] as const) {
    const f = fixture(fault);
    await assert.rejects(f.run(), ActionRejectedError);
    assert.equal(f.saved.length + f.writes(), 0);
  }
});

test("a wrong binding in the receipt cannot confirm a write", async () => {
  const f = fixture("different");
  await assert.rejects(f.run(), UncertainActionError);
  assert.equal(f.writes(), 1);
});

test("read-only recovery requires matching author input in the actual corrected history", async () => {
  for (const fault of ["lost", "bad-history"] as const) {
    const f = fixture(fault);
    await assert.rejects(f.run(), UncertainActionError);
    const result = await f.read();
    assert.equal(result?.turnId ?? null, fault === "lost" ? f.turnId : null);
    assert.equal(f.writes(), 1);
    assert.deepEqual(f.calls, ["edit/check", "edit/replace", "edit/result", "thread/turns/list"]);
  }
});

test("a cancelled edit requires the exact original standalone turn after a lost response", async () => {
  for (const fault of ["cancelled", "cancelled-newer", "cancelled-steer", "cancelled-mismatch", "cancelled-wrong-client"] as const) {
    const f = fixture(fault);
    await assert.rejects(f.run(), UncertainActionError);
    const result = await f.read();
    assert.deepEqual(result, fault === "cancelled" ? {
      turnId: null, operationId: f.saved[0]!.operationId,
      unchanged: { turnId: f.request.expectedTurnId, inputDigest: createHash("sha256").update("original with footer").digest("hex") },
    } : null);
    assert.equal(f.writes(), 1);
  }
});

test("a later manual turn does not hide the unique verified replacement or become its acknowledgement", async () => {
  for (const newerCount of [1, 19, 20]) {
    const f = fixture("lost", (edited, _, newer) =>
      [...Array.from({ length: newerCount }, () => ({ ...newer, id: randomUUID() })), edited]);
    await assert.rejects(f.run(), UncertainActionError);
    assert.deepEqual(await f.read(), newerCount === 20 ? null
      : { turnId: f.turnId, operationId: f.saved[0]!.operationId, superseded: true });
    assert.equal(f.writes(), 1);
    assert.deepEqual(f.calls, ["edit/check", "edit/replace", "edit/result", "thread/turns/list"]);
  }
});

test("historical replacement requires unambiguous IDs, input, and history on the same page", async () => {
  const ambiguous: History[] = [
    (_, __, newer) => [newer],
    (edited, _, newer) => [newer, edited, edited],
    (edited, original) => [edited, original],
    (edited, _, newer) => [newer, edited, { ...edited, id: randomUUID() }],
    (edited, _, newer) => [newer, { ...edited, items: newer.items }],
    (edited, _, newer) => [newer, { ...edited, items: [...edited.items, { type: "steeringUserMessage" }] }],
    (edited, _, newer) => [newer, { ...edited, items: [{ ...edited.items[0], content: [{ type: "text", text: "different" }] }] }],
    edited => [null, edited],
  ];
  for (const page of ambiguous) {
    const f = fixture("lost", page);
    await assert.rejects(f.run(), UncertainActionError);
    assert.equal(await f.read(), null);
    assert.equal(f.writes(), 1);
  }
  const cancelled = fixture("cancelled", (_, original, newer) => [newer, original]);
  await assert.rejects(cancelled.run(), UncertainActionError);
  assert.equal(await cancelled.read(), null);
});
