import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { test, type TestContext } from "node:test";
import type { AppServerEnvelope, AppServerRpc } from "../src/codex/app-server-connection.js";
import { observeAppServerTaskState } from "../src/codex/app-server-task-state.js";
import { ActionRejectedError, UncertainActionError } from "../src/core/codex-tasks.js";
import { CompanionRoutes } from "../src/desktop/companion.js";
import { ConnectedDesktopTasks } from "../src/desktop/desktop-tasks.js";
import { asyncQuestionReply, parseAsyncQuestionReply } from "../src/desktop/questions.js";

const prompt = { type: "agentMessage", id: "call_1", delivery: "async", text: "",
  questions: [{ title: "First?" }, { title: "Second?", options: ["Yes", "No"] }] };
const id = (index: number) => JSON.stringify(["request_user_input_async", prompt.id, index]);
const first = [{ type: "text", text: asyncQuestionReply([{ questionItemId: id(0), question: "First?", answer: "A" }]) }];

function fixture(t: TestContext, client = "Codex Desktop") {
  const threadId = randomUUID(), task = { hostId: "local", threadId }, home = tmpdir();
  const turn = { id: randomUUID() as string, status: "inProgress", items: [
    prompt, { type: "userMessage", id: "reply", content: first },
    { ...prompt, id: "secret", questions: [{ title: "Sensitive", isSecret: true }] },
    { ...prompt, id: "notice", questions: [], text: "Progress" },
  ] as Record<string, unknown>[] };
  const thread = { id: threadId, status: { type: "active" } };
  const state = { generation: 1, ack: turn.id, thread, turn, onList: () => {}, beforeWrite: () => {} };
  const writes: Record<string, unknown>[] = [];
  const listeners = new Set<(event: AppServerEnvelope) => void>();
  const rpc: AppServerRpc = {
    async start() { assert.fail("unexpected launch"); },
    currentInitializedSession: () => ({ generation: state.generation, initializeResult: {} }),
    async request(method, params = {}, options) {
      switch (method) {
        case "thread/resume": return { thread, initialTurnsPage: { data: [turn, { ...turn, id: "old" }] } };
        case "thread/read": return { thread };
        case "thread/turns/list":
          state.onList();
          assert.equal(params.threadId, threadId);
          assert.equal(params.itemsView, "full");
          assert.equal(params.sortDirection, "desc");
          return { data: [turn] };
        case "turn/steer":
          assert.equal(options?.mutating, true);
          assert.equal(options?.expectedGeneration, 1);
          state.beforeWrite();
          options?.assertBeforeWrite?.();
          writes.push(params);
          return { turnId: state.ack };
        case "thread/unsubscribe": return { status: "unsubscribed" };
        default: return assert.fail(method);
      }
    },
    onNotification(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    onServerRequest() {}, async close() {},
  };
  const routes = new CompanionRoutes([{ protocol: 1, client, home, port: 18889,
    token: randomBytes(32).toString("base64url"), threads: [threadId] }], [{ id: "", home }], () => rpc);
  t.after(() => routes.close());
  const desktop = new ConnectedDesktopTasks({ listTasks: async () => [], listProjects: async () => [] },
    () => assert.fail("no IPC fallback"), undefined, undefined, undefined, { companions: routes });
  const observe = routes.observe({ readOnly: true, subscribe: () => assert.fail("unexpected route"), close() {} });
  const notify = (method: string, params: Record<string, unknown>) => {
    for (const fn of listeners) fn({ method, params: { threadId, turnId: turn.id, ...params } });
  };
  return { task, state, writes, desktop, observe, notify };
}

for (const client of ["Codex Desktop", "VS Code"]) {
  for (const change of ["answered", "changed", "completed", "ambiguous"]) {
    test(client + " Companion skips a question " + change + " during the VK membership check", async t => {
      const { task, state, desktop, writes } = fixture(t, client);
      const [q] = await desktop.pendingQuestions(task);
      assert.ok(q);
      await assert.rejects(desktop.answerQuestions(task, q, { [id(1)]: "Yes" }, randomUUID(), async () => {
        if (change === "answered") state.turn.items.push({ type: "steeringUserMessage", status: "accepted", id: "native",
          input: [{ type: "text", text: asyncQuestionReply([{ questionItemId: id(1), question: "Second?", answer: "No" }]) }] });
        if (change === "changed") state.turn.items[0] = { ...prompt, questions: [{ title: "First?" }, { title: "Other?" }] };
        if (change === "completed") state.turn.status = "completed";
        if (change === "ambiguous") state.turn.items.push({ ...prompt });
      }), ActionRejectedError);
      assert.equal(writes.length, 0);
    });
  }

  test(client + " Companion surfaces live unanswered questions from the current turn only", async t => {
    const { task, state, desktop, observe, notify } = fixture(t, client);
    let last = observeAppServerTaskState({ kind: "app-server", turns: [] }, null);
    const stream = observe.subscribe(task, snapshot => { last = observeAppServerTaskState(snapshot, null); }, assert.fail);
    await stream.start();
    assert.equal(last.questions.length, 1);
    assert.deepEqual(last.questions[0]?.questions, [{ id: id(1), title: "Second?", secret: false,
      options: [{ label: "Yes" }, { label: "No" }] }]);
    assert.deepEqual(await desktop.pendingQuestions(task), last.questions);
    const item = { ...prompt, id: "call_2" };
    notify("item/started", { item });
    assert.equal(last.questions.length, 1);
    notify("item/completed", { item });
    assert.equal(last.questions.length, 2);
    notify("item/completed", { item: { type: "steeringUserMessage", status: "accepted", id: "s1",
      input: [{ type: "text", text: asyncQuestionReply([{ questionItemId: id(1), question: "Second?", answer: "Yes" }]) }] } });
    assert.equal(last.questions.length, 1);
    notify("turn/completed", { turn: { ...state.turn, status: "completed" } });
    assert.deepEqual(last.questions, []);
    stream.close();
  });
}

test("a Companion answer steers the exact live turn once, in the native format", async t => {
  const { task, state, desktop, writes } = fixture(t);
  const [q] = await desktop.pendingQuestions(task);
  assert.ok(q);
  const op = randomUUID();
  await desktop.answerQuestions(task, q, { [id(1)]: "Yes" }, op, async () => { assert.equal(writes.length, 0); });
  assert.equal(writes.length, 1);
  assert.equal(writes[0]?.clientUserMessageId, op);
  assert.equal(writes[0]?.expectedTurnId, state.turn.id);
  assert.deepEqual(parseAsyncQuestionReply(writes[0]?.input), [{ questionItemId: id(1), question: "Second?", answer: "Yes" }]);
  state.turn.items.push({ type: "userMessage", id: "reply2", content: writes[0]?.input });
  assert.deepEqual(await desktop.pendingQuestions(task), []);
  await assert.rejects(desktop.answerQuestions(task, q, { [id(1)]: "No" }, randomUUID(), async () => {}), ActionRejectedError);
  assert.equal(writes.length, 1);
});

test("Companion authorizes once, rejects failed final reads and rechecks the local destination up to the write", async t => {
  const { task, state, desktop, writes } = fixture(t);
  const [q] = await desktop.pendingQuestions(task);
  assert.ok(q);
  for (const during of ["read", "disconnect", "write"]) {
    let current = true;
    let authorized = 0;
    state.onList = () => {
      assert.equal(authorized, 1);
      if (during === "disconnect") throw new Error("no reply from owner");
      if (during === "read") current = false;
    };
    state.beforeWrite = () => { if (during === "write") current = false; };
    await assert.rejects(desktop.answerQuestions(task, q, { [id(1)]: "Yes" }, randomUUID(), async () => {
      authorized++;
      return () => { if (!current) throw new ActionRejectedError("destination changed"); };
    }), during === "disconnect" ? /Ответ не отправлен/ : /destination changed/);
    assert.equal(authorized, 1);
    assert.equal(writes.length, 0);
  }
});

test("ignore stale, disconnected and incomplete answers, never replay a mismatched receipt", async t => {
  const { task, state, desktop, writes } = fixture(t);
  const [q] = await desktop.pendingQuestions(task);
  assert.ok(q);
  const answer = (check: () => Promise<void> = async () => {}) =>
    desktop.answerQuestions(task, q, { [id(1)]: "Yes" }, randomUUID(), check);
  await assert.rejects(desktop.answerQuestions(task, q, {}, randomUUID(), async () => {}), ActionRejectedError);
  state.thread.status.type = "idle";
  await assert.rejects(answer(), ActionRejectedError);
  state.thread.status.type = "active";
  state.turn.id = "different-turn";
  await assert.rejects(answer(), ActionRejectedError);
  state.turn.id = q.turnId;
  await assert.rejects(answer(async () => { state.generation++; }), ActionRejectedError);
  assert.equal(writes.length, 0);
  state.generation = 1;
  state.ack = "unknown";
  await assert.rejects(answer(), UncertainActionError);
  assert.equal(writes.length, 1);
});
