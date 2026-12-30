import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AppServerUnavailableError, type AppServerEnvelope, type AppServerRequestOptions, type AppServerRpc, type AppServerServerRequestHandler } from "../src/codex/app-server-connection.js";
import { AppServerTaskStateTransport, observeAppServerTaskState, type AppServerStreamDiagnostic } from "../src/codex/app-server-task-state.js";
import { TaskMirror } from "../src/bridge/mirror.js";
import { BridgeStore } from "../src/bridge/store.js";
import { RolloutTaskHistoryRecovery } from "../src/desktop/history-recovery.js";
import type { TaskState } from "../src/core/task-state.js";

type JsonObject = Record<string, unknown>;

class FakeRpc implements AppServerRpc {
  readonly calls: { method: string; params: JsonObject }[] = [];
  readonly responses = new Map<string, JsonObject[]>();
  private readonly notifications = new Set<(notification: AppServerEnvelope) => void>();
  private readonly disconnects = new Set<(error: Error) => void>();
  onRequest: ((method: string) => void) | null = null;
  async start(): Promise<void> {}
  async request(method: string, params: JsonObject = {}, _options?: AppServerRequestOptions): Promise<JsonObject> {
    this.calls.push({ method, params }); this.onRequest?.(method);
    const values = this.responses.get(method) ?? [];
    const value = values.shift(); if (!value) throw new Error(`No response for ${method}`);
    return value;
  }
  onNotification(listener: (notification: AppServerEnvelope) => void): () => void {
    this.notifications.add(listener); return () => { this.notifications.delete(listener); };
  }
  onDisconnect(listener: (error: Error) => void): () => void {
    this.disconnects.add(listener); return () => { this.disconnects.delete(listener); };
  }
  onServerRequest(_handler: AppServerServerRequestHandler | null): void {}
  async close(): Promise<void> {}
  notify(method: string, params: JsonObject): void { for (const listener of this.notifications) listener({ method, params }); }
  disconnect(): void { for (const listener of this.disconnects) listener(new Error("lost")); }
}

const item = (id: string, text: string, phase: string | null = "final_answer") => ({ type: "agentMessage", id, text, phase, memoryCitation: null, delivery: null });
const turn = (id: string, status: string, items: JsonObject[], startedAt = 1) => ({ id, status, items, startedAt, error: null });
const resume = (turns: JsonObject[], nextCursor: string | null = null) => ({
  thread: { id: "task", name: "Task", cwd: "D:\\work", status: { type: "idle" } }, model: "gpt-test", reasoningEffort: "high", cwd: "D:\\work",
  initialTurnsPage: { data: turns, nextCursor },
});
const unsubscribed = { status: "unsubscribed" };

test("App Server delivers a completed async notice without a timestamp once, even in final-only mode", async t => {
  const rpc = new FakeRpc();
  const notice = { ...item("notice", "Still working."), delivery: "async", questions: null };
  const old = { ...notice, id: "old", text: "Before attachment" };
  const initial = resume([turn("live", "inProgress", [old])]);
  initial.thread.status.type = "active";
  rpc.responses.set("thread/resume", [initial]);
  rpc.responses.set("thread/unsubscribe", [unsubscribed]);
  const states: TaskState[] = [];
  const transport = new AppServerTaskStateTransport(rpc);
  const stream = transport.subscribe({ hostId: "local", threadId: "task" }, state => states.push(state), assert.fail);
  t.after(() => { stream.close(); transport.close(); });
  await stream.start();
  const baseline = observeAppServerTaskState(states.at(-1)!, null, Date.now() - 1000);
  assert.deepEqual(baseline.events.map(e => e.type), ["status"]);
  const update = (method: string, value: JsonObject) => rpc.notify(method, { threadId: "task", turnId: "live", item: value });
  update("item/started", { ...notice, text: "Partial", completedAtMs: Date.now() });
  rpc.notify("item/agentMessage/delta", { threadId: "task", turnId: "live", itemId: "notice", delta: " text" });
  const partial = observeAppServerTaskState(states.at(-1)!, baseline.checkpoint);
  assert.deepEqual(partial.events, []);
  update("item/completed", { ...notice, id: "question", questions: [{ title: "Choose" }] });
  update("item/completed", { ...notice, id: "malformed", questions: {} });
  update("item/completed", { ...notice, id: "empty", text: "  " });
  update("item/completed", notice);
  const live = observeAppServerTaskState(states.at(-1)!, partial.checkpoint);
  assert.deepEqual(live.events, [{ type: "message", id: notice.id, turnId: "live", text: notice.text }]);
  assert.equal(live.details.status, "running");
  assert.deepEqual(live.questions, []);
  update("item/completed", notice);
  assert.deepEqual(observeAppServerTaskState(states.at(-1)!, live.checkpoint).events, []);

  const store = new BridgeStore(); t.after(() => store.close());
  const b = store.ensureBinding({ hostId: "local", threadId: "task", title: "Test", workspace: "/test", updatedAt: 1 });
  store.setChat(b.id, 200_000_0001, 17);
  store.setBindingDisplayMode(b.id, "final-only");
  const mirror = new TaskMirror(store);
  for (let i = 0; i < 2; i++) mirror.acceptObservation(b.id, live.events, []);
  assert.deepEqual(store.pendingDeliveries().map(d => d.view), [{ text: notice.text }]);
  assert.deepEqual(store.finalDeliveries(b.id, "live"), []);
});

test("App Server reconnect suppresses untimed history, stale turns and quiet automation notices", () => {
  const notice = { ...item("notice", "Update"), delivery: "async", questions: null };
  const base: TaskState = { kind: "app-server", runtimeStatus: "active", turns: [
    turn("old", "inProgress", [{ ...notice, id: "orphan", completedAtMs: 2_100 }], 2),
    turn("live", "inProgress", [
      { ...notice, id: "history" },
      { ...notice, id: "quiet", completedAtMs: 2_200, text:
        "<heartbeat><automation_id>example</automation_id><decision>DONT_NOTIFY</decision><message>Private</message></heartbeat>" },
      { ...notice, id: "public", completedAtMs: 2_300 },
    ], 2),
  ] };
  const previous = { since: 1_000, lastObservedAt: 2_000, activeAtAttach: ["live"], active: ["live"],
    quietTurnIds: ["live"], seen: {} };
  const resumed = observeAppServerTaskState(base, previous, 3_000, { rebaseline: true });
  assert.deepEqual(resumed.events, [{ type: "message", turnId: "live", id: "public", text: "Update" }]);
  const repeated = observeAppServerTaskState(base, resumed.checkpoint, 4_000, { rebaseline: true });
  assert.deepEqual(repeated.events, []);
});

test("App Server async notices respect the attachment boundary and cannot mask a completed final", () => {
  const notice = { ...item("notice", "Update"), delivery: "async", questions: [] };
  const snapshot: TaskState = { kind: "app-server", runtimeStatus: "idle", turns: [
    turn("live", "completed", [
      { ...notice, id: "past", completedAtMs: 2_000 },
      item("final", "Done"),
      { ...notice, completedAtMs: 2_500 },
      { ...notice, id: "history" },
      { ...notice, id: "ask", questions: [{ title: "Which?" }], completedAtMs: 2_900 },
    ]),
  ] };
  const prior = { since: 1_000, lastObservedAt: 2_000, activeAtAttach: ["live"], active: ["live"], seen: {} };
  const result = observeAppServerTaskState(snapshot, prior, 3_000, { rebaseline: true });
  assert.deepEqual(result.events.filter(e => e.type !== "status").map(e => [e.type, e.id]), [
    ["final", "final"], ["message", "notice"],
  ]);
  assert.deepEqual(observeAppServerTaskState(snapshot, result.checkpoint, 4_000).events, []);
  assert.deepEqual(observeAppServerTaskState(snapshot, null, 3_000).events, []);
});

test("a live App Server stream emits only acknowledged agent sends, once, including in a turn already running at attach", async () => {
  const rpc = new FakeRpc();
  const send = (id: string, prompt: string) => ({ id, type: "mcpToolCall", server: "codex_app", tool: "send_message_to_thread",
    status: "completed", arguments: { threadId: "recipient", prompt },
    result: { isError: false, content: [{ type: "text", text: '{"threadId":"recipient"}' }], _meta: "internal tool metadata" } });
  rpc.responses.set("thread/resume", [resume([turn("one", "inProgress", [send("old", "Old assignment.")])])]);
  rpc.responses.set("thread/unsubscribe", [unsubscribed]);
  const transport = new AppServerTaskStateTransport(rpc);
  const states: TaskState[] = [];
  const stream = transport.subscribe({ hostId: "local", threadId: "task" }, state => states.push(state), assert.fail);
  try {
    await stream.start();
    const cutoff = Date.now();
    const options = { agentMessagesSince: cutoff };
    const baseline = observeAppServerTaskState(states.at(-1)!, null, cutoff, options);
    assert.ok(baseline.events.every(e => e.type !== "agentCommunication"));
    const notify = (item: JsonObject) => rpc.notify("item/completed", { threadId: "task", turnId: "one", item });
    notify({ ...send("wrong", "Do not send."), tool: "read_thread" });
    notify({ ...send("error", "Failed."), result: { isError: true } });
    notify(send("new", "Check the result."));
    const observed = observeAppServerTaskState(states.at(-1)!, baseline.checkpoint, cutoff + 1, options);
    assert.deepEqual(observed.events, [{ type: "agentCommunication", id: "agent-mail:new", turnId: "one",
      text: "Агенты · этот чат → recipient\n\nCheck the result." }]);
    assert.doesNotMatch(JSON.stringify(states.at(-1)), /internal tool metadata|Do not send|Failed\./);
    notify(send("new", "Check the result."));
    assert.deepEqual(observeAppServerTaskState(states.at(-1)!, observed.checkpoint, cutoff + 2, options).events, []);
  } finally { stream.close(); transport.close(); }
});

test("the journal and the live owner deliver the same acknowledged agent message once across restart", async t => {
  const root = await mkdtemp(join(tmpdir(), "vkodex-mail-restart-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const task = { hostId: "local", threadId: "task", rolloutPath: join(root, "rollout.jsonl") };
  const call = { id: "shared", server: "codex_app", tool: "send_message_to_thread", status: "completed",
    arguments: { threadId: "recipient", prompt: "Check the result." },
    result: { isError: false, content: [{ type: "text", text: '{"threadId":"recipient"}' }] } };
  const rpc = new FakeRpc();
  const initial = resume([turn("one", "inProgress", [])]);
  initial.thread.status.type = "active";
  rpc.responses.set("thread/resume", [initial]);
  rpc.responses.set("thread/unsubscribe", [unsubscribed]);
  const stream = new AppServerTaskStateTransport(rpc);
  const states: TaskState[] = [];
  const live = stream.subscribe(task, state => states.push(state), assert.fail);
  t.after(() => { live.close(); stream.close(); });
  await live.start();
  const since = Date.now();
  const options = { agentMessagesSince: since };
  const baseline = observeAppServerTaskState(states.at(-1)!, null, since, options);
  rpc.notify("item/completed", { threadId: "task", turnId: "one", item: { ...call, type: "mcpToolCall" } });
  const owner = observeAppServerTaskState(states.at(-1)!, baseline.checkpoint, since + 1, options);
  await writeFile(task.rolloutPath, JSON.stringify({ timestamp: new Date(since + 1).toISOString(), type: "event_msg",
    payload: { type: "item_completed", thread_id: "task", turn_id: "one", item: { ...call, type: "McpToolCall" } } }) + "\n");
  const history = await new RolloutTaskHistoryRecovery().pollAgentMessages("binding", task,
    { scope: "scope", since, rolloutPath: task.rolloutPath }, since + 2);
  assert.equal(history?.events.length, 1);
  assert.deepEqual(owner.events, history!.events);
  const peerId = 2_000_000_017;
  for (const [first, second] of [[owner, history!], [history!, owner]] as const) {
    const file = join(root, first === owner ? "owner.sqlite" : "history.sqlite");
    const original = new BridgeStore(file);
    try {
      const binding = original.ensureBinding({ ...task, title: "Task", workspace: root, updatedAt: since });
      original.setChat(binding.id, peerId, 17);
      new TaskMirror(original).accept(binding.id, first.events[0]!);
      const pending = original.pendingDeliveries();
      assert.deepEqual(pending.map(d => [d.peerId, d.view]), [
        [peerId, { text: "Агенты · этот чат → recipient\n\nCheck the result.", silent: true }],
      ]);
      original.delivered(pending[0]!, { peerId, conversationMessageId: 5 });
    } finally { original.close(); }
    const reopened = new BridgeStore(file);
    try {
      reopened.recover();
      const mirror = new TaskMirror(reopened);
      for (const event of [second.events[0]!, first.events[0]!]) mirror.accept(reopened.byPeer(peerId)!.id, event);
      assert.deepEqual(reopened.pendingDeliveries(), []);
    } finally { reopened.close(); }
  }
});

test("App Server accepts a new delegation in a running turn without replaying pre-upgrade inputs or tool context", async () => {
  const rpc = new FakeRpc();
  const source = "11111111-1111-4111-8111-111111111111";
  const incoming = { type: "functionCallOutput", id: "fco_1", namespace: "codex_app", name: "send_message_to_thread",
    output: "<codex_delegation>\n  <source_thread_id>" + source + "</source_thread_id>\n  <input>Check &lt;main&gt;.</input>\n</codex_delegation>",
    metadata: { sender_user_messages: { text: "unrelated sender history" } } };
  const initial = resume([turn("one", "inProgress", [{ ...incoming, id: "old", completedAtMs: 2_000 }])]);
  initial.thread.status.type = "active";
  rpc.responses.set("thread/resume", [initial]);
  rpc.responses.set("thread/unsubscribe", [unsubscribed]);
  const transport = new AppServerTaskStateTransport(rpc);
  const states: TaskState[] = [];
  const stream = transport.subscribe({ hostId: "local", threadId: "task" }, state => states.push(state), assert.fail);
  try {
    await stream.start();
    const options = { agentMessagesSince: 0, delegationsSince: 3_000 };
    const baseline = observeAppServerTaskState(states.at(-1)!, null, 3_000, options);
    assert.ok(baseline.events.every(e => e.type !== "agentCommunication"));
    const notify = (method: string, item: JsonObject) => rpc.notify(method, { threadId: "task", turnId: "one", item });
    notify("item/started", incoming);
    notify("item/completed", { ...incoming, name: "read_thread", output: "unrelated output" });
    assert.deepEqual(observeAppServerTaskState(states.at(-1)!, baseline.checkpoint, 3_001, options).events, []);
    notify("item/completed", incoming);
    const observed = observeAppServerTaskState(states.at(-1)!, baseline.checkpoint, 3_002, options);
    assert.deepEqual(observed.events, [{ type: "agentCommunication", id: "agent-mail:fco_1", turnId: "one",
      text: "Агенты · " + source + " → этот чат\n\nCheck <main>." }]);
    assert.deepEqual(observed.inputTurnIds, []);
    assert.doesNotMatch(JSON.stringify(states), /unrelated|codex_delegation/);
    notify("item/completed", incoming);
    assert.deepEqual(observeAppServerTaskState(states.at(-1)!, observed.checkpoint, 3_003, options).events, []);
  } finally { stream.close(); transport.close(); }
});

test("a ready prediction is projected separately from the transcript on the existing subscription", async () => {
  const rpc = new FakeRpc();
  rpc.responses.set("thread/resume", [resume([turn("one", "completed", [item("answer", "Done")])])]);
  rpc.responses.set("thread/unsubscribe", [unsubscribed]);
  const transport = new AppServerTaskStateTransport(rpc);
  const states: TaskState[] = [];
  const stream = transport.subscribe({ hostId: "local", threadId: "task" }, state => states.push(state), assert.fail);
  try {
    await stream.start();
    const observe = () => observeAppServerTaskState(states.at(-1)!, null);
    const update = (threadId: string, sourceTurnId: string, result: JsonObject) =>
      rpc.notify("thread/prediction/updated", { threadId, sourceTurnId, result });
    update("elsewhere", "one", { type: "completed", text: "Foreign" });
    assert.equal(observe().prediction, undefined);
    update("task", "one", { type: "completed", text: "Check the result" });
    assert.deepEqual(observe().prediction, { sourceTurnId: "one", text: "Check the result" });
    assert.deepEqual(observe().events, []);
    const malformed = { ...states.at(-1)!, prediction: { sourceTurnId: "one", text: { unexpected: true } } };
    assert.equal(observeAppServerTaskState(malformed, null).prediction, undefined);
    update("task", "older", { type: "completed", text: "Old" });
    assert.equal(observe().prediction?.text, "Check the result");
    update("task", "one", { type: "failed" });
    assert.deepEqual(observe().prediction, { sourceTurnId: "one", text: null });
    assert.ok(rpc.calls.every(call => call.method === "thread/resume"));
  } finally { stream.close(); transport.close(); }
});

test("subscription proof revisions are task-scoped and retain same-task consumer ABA", async () => {
  const rpc = new FakeRpc();
  const other = { ...resume([]), thread: { ...resume([]).thread, id: "other-task" } };
  rpc.responses.set("thread/resume", [resume([]), other]);
  rpc.responses.set("thread/unsubscribe", [unsubscribed, unsubscribed]);
  const transport = new AppServerTaskStateTransport(rpc);
  const task = { hostId: "h", threadId: "task" };
  const root = transport.subscribe(task, () => {}, () => {});
  const peer = transport.subscribe({ hostId: "h", threadId: "other-task" }, () => {}, () => {});
  const second = transport.subscribe(task, () => {}, () => {});
  try {
    await root.start();
    const proof = transport.subscriptionSnapshot(task);
    await peer.start(); peer.close();
    assert.deepEqual(transport.subscriptionSnapshot(task), proof,
      "another task's consumer churn cannot invalidate this task's idle proof");
    await second.start(); second.close();
    const changed = transport.subscriptionSnapshot(task);
    assert.equal(changed.count, proof.count);
    assert.ok(changed.revision > proof.revision,
      "the same count after same-task add/remove cannot conceal subscription replacement");
  } finally { root.close(); peer.close(); second.close(); transport.close(); }
});

test("consumer revision cache pressure preserves retirement/reopen ABA fences", async () => {
  const rpc = new FakeRpc();
  rpc.responses.set("thread/resume", [resume([]), resume([])]);
  rpc.responses.set("thread/unsubscribe", [unsubscribed, unsubscribed]);
  const transport = new AppServerTaskStateTransport(rpc);
  const task = { hostId: "h", threadId: "task" };
  const root = transport.subscribe(task, () => {}, () => {});
  const reopened = transport.subscribe(task, () => {}, () => {});
  try {
    await root.start();
    const proof = transport.subscriptionSnapshot(task);
    for (let i = 0; i < 5000; i++) {
      const transient = transport.subscribe({ hostId: "h", threadId: `other-${i}` }, () => {}, () => {});
      const starting = transient.start(); transient.close();
      await assert.rejects(starting);
    }
    const evicted = transport.subscriptionSnapshot(task);
    assert.equal(evicted.count, proof.count);
    assert.ok(evicted.revision > proof.revision, "eviction must invalidate proof even if its task entry is gone");
    root.close();
    await reopened.start();
    const next = transport.subscriptionSnapshot(task);
    assert.equal(next.count, proof.count);
    assert.ok(next.revision > evicted.revision, "retirement/reopen cannot reset the task's proof stamp");
  } finally { root.close(); reopened.close(); transport.close(); }
});

test("accepted resume is unsubscribed even if local initialization fails", async () => {
  for (const failure of ["ownership-callback", "questions"] as const) {
    const rpc = new FakeRpc();
    rpc.responses.set("thread/resume", [resume([])]);
    rpc.responses.set("thread/unsubscribe", [{ status: "unsubscribed" }]);
    const fail = (): never => { throw new Error("local initialization failed"); };
    const transport = new AppServerTaskStateTransport(rpc,
      failure === "questions" ? fail : () => [], () => {},
      failure === "ownership-callback" ? fail : () => {});
    const stream = transport.subscribe({ hostId: "h", threadId: "task" }, () => {}, () => {});
    try {
      await assert.rejects(stream.start(), /local initialization failed/);
      stream.close(); transport.close();
      assert.equal(rpc.calls.filter(call => call.method === "thread/unsubscribe").length, 1, failure);
    } finally { transport.close(); }
  }
});

test("a resume response from a disconnected connection cannot publish ownership or state", async () => {
  const rpc = new FakeRpc();
  rpc.responses.set("thread/resume", [resume([])]);
  rpc.onRequest = method => { if (method === "thread/resume") rpc.disconnect(); };
  let ownership = 0; let snapshots = 0;
  const transport = new AppServerTaskStateTransport(rpc, () => [], () => {}, () => { ownership++; });
  const stream = transport.subscribe({ hostId: "h", threadId: "task" }, () => { snapshots++; }, () => {});
  try {
    await assert.rejects(stream.start());
    assert.equal(ownership, 0);
    assert.equal(snapshots, 0);
    assert.equal(rpc.calls.some(call => call.method === "thread/unsubscribe"), false);
  } finally { transport.close(); }
});

test("native ownership verification rejects unloaded or unrecognized runtime state", async () => {
  const rpc = new FakeRpc();
  rpc.responses.set("thread/resume", [resume([])]);
  rpc.responses.set("thread/read", [
    { thread: { id: "task", status: { type: "notLoaded" } } },
    { thread: { id: "task" } },
    { thread: { id: "task", status: { type: "futureUnknownStatus" } } },
  ]);
  const diagnostics: AppServerStreamDiagnostic[] = [];
  const transport = new AppServerTaskStateTransport(rpc, undefined, undefined, undefined, undefined,
    (_task, event) => diagnostics.push(event));
  const stream = transport.subscribe({ hostId: "h", threadId: "task" }, () => {}, () => {});
  try {
    await stream.start();
    for (let i = 0; i < 3; i++) await assert.rejects(stream.verifyOwner());
    assert.equal(diagnostics.filter(event => event.phase === "verify" && event.outcome === "failed" && event.reason === "not-loaded").length, 3);
  } finally { transport.close(); }
});

test("ownership verification cannot revive an unstarted or closed subscription", async () => {
  const rpc = new FakeRpc();
  rpc.responses.set("thread/resume", [resume([])]);
  const transport = new AppServerTaskStateTransport(rpc);
  const stream = transport.subscribe({ hostId: "h", threadId: "task" }, () => {}, () => {});
  try {
    await assert.rejects(stream.verifyOwner());
    await stream.start();
    stream.close();
    await assert.rejects(stream.verifyOwner());
    assert.equal(rpc.calls.some(call => call.method === "thread/read"), false);
  } finally { transport.close(); }
});

test("native state stream bounds history, drops tool output, buffers races and filters other tasks", async () => {
  const rpc = new FakeRpc();
  rpc.responses.set("thread/resume", [resume([turn("two", "completed", [
    { type: "commandExecution", id: "large-tool-output", aggregatedOutput: "discard me" }, item("old", "old"),
  ], 2)], "older")]);
  const states: { state: TaskState; initial: boolean }[] = []; const errors: Error[] = [];
  const transport = new AppServerTaskStateTransport(rpc);
  const stream = transport.subscribe({ hostId: "h", threadId: "task" }, (state, initial) => states.push({ state, initial }), error => errors.push(error));
  rpc.onRequest = method => {
    if (method === "thread/resume") {
      rpc.notify("turn/started", { threadId: "other", turn: turn("ignored", "inProgress", [], 3) });
      rpc.notify("turn/started", { threadId: "task", turn: turn("three", "inProgress", [item("live", "a", "commentary")], 3) });
    }
  };
  await stream.start();
  assert.equal(states.length, 1); assert.equal(states[0]?.initial, true);
  assert.deepEqual((states[0]?.state.turns as JsonObject[]).map(value => value.id), ["two", "three"]);
  assert.deepEqual(rpc.calls.map(call => call.method), ["thread/resume"]);
  assert.equal(((rpc.calls[0]?.params.initialTurnsPage as JsonObject).limit), 20);
  assert.deepEqual(((states[0]?.state.turns as JsonObject[])[0]?.items as JsonObject[]).map(value => value.id), ["old"]);
  rpc.notify("item/agentMessage/delta", { threadId: "task", turnId: "three", itemId: "live", delta: "b" });
  assert.equal(states.length, 2);
  const latestTurns = states.at(-1)?.state.turns as JsonObject[];
  const latestItems = latestTurns.at(-1)?.items as JsonObject[];
  assert.equal(latestItems[0]?.text, "ab");
  rpc.responses.set("thread/read", [{ thread: { id: "task", status: { type: "idle" } } }]); await stream.verifyOwner();
  rpc.disconnect(); assert.equal(errors.length, 1);
  transport.close();
});

test("a burst of text deltas publishes bounded snapshots and never delays the completed message", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const rpc = new FakeRpc();
  rpc.responses.set("thread/resume", [resume([turn("t", "inProgress", [item("m", "", "commentary")])])]);
  rpc.responses.set("thread/unsubscribe", [unsubscribed]);
  const transport = new AppServerTaskStateTransport(rpc);
  t.after(() => transport.close());
  const texts: string[] = [];
  const stream = transport.subscribe({ hostId: "h", threadId: "task" }, state => {
    const [{ items }] = state.turns as [{ items: [{ text: string }] }];
    texts.push(items[0].text);
  }, assert.fail);
  await stream.start();
  const delta = () => rpc.notify("item/agentMessage/delta", { threadId: "task", turnId: "t", itemId: "m", delta: "x" });
  for (let i = 0; i < 100; i++) delta();
  assert.deepEqual(texts, ["", "x"]);
  t.mock.timers.tick(400);
  assert.deepEqual(texts, ["", "x", "x".repeat(100)]);
  delta();
  rpc.notify("item/completed", { threadId: "task", turnId: "t", item: item("m", "complete", "commentary") });
  assert.equal(texts.at(-1), "complete");
  t.mock.timers.tick(1_000);
  assert.equal(texts.length, 4);
});

for (const action of ["close", "disconnect"] as const) {
  test("a pending delta cannot publish after " + action, async t => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const rpc = new FakeRpc();
    rpc.responses.set("thread/resume", [resume([turn("t", "inProgress", [item("m", "", "commentary")])])]);
    rpc.responses.set("thread/unsubscribe", [unsubscribed]);
    const transport = new AppServerTaskStateTransport(rpc);
    t.after(() => transport.close());
    let snapshots = 0;
    const stream = transport.subscribe({ hostId: "h", threadId: "task" }, () => snapshots++, () => {});
    await stream.start();
    for (let i = 0; i < 10; i++) rpc.notify("item/agentMessage/delta", {
      threadId: "task", turnId: "t", itemId: "m", delta: "x",
    });
    assert.equal(snapshots, 2);
    if (action === "close") stream.close(); else rpc.disconnect();
    t.mock.timers.tick(1_000);
    assert.equal(snapshots, 2);
  });
}

test("native state stream starts at most two profile reads concurrently", async () => {
  const rpc = new FakeRpc(); let active = 0; let maximum = 0;
  const releases: Array<() => void> = [];
  rpc.request = async (method: string, params: JsonObject = {}): Promise<JsonObject> => {
    rpc.calls.push({ method, params });
    if (method === "thread/unsubscribe") return unsubscribed;
    assert.equal(method, "thread/resume"); active++; maximum = Math.max(maximum, active);
    await new Promise<void>(resolve => releases.push(resolve)); active--;
    const id = String(params.threadId);
    return { thread: { id, name: id, status: { type: "idle" } }, initialTurnsPage: { data: [], nextCursor: null } };
  };
  const transport = new AppServerTaskStateTransport(rpc);
  const starts = ["one", "two", "three"].map(threadId => transport
    .subscribe({ hostId: "h", threadId }, () => {}, () => {}).start());
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(maximum, 2); assert.equal(releases.length, 2);
  releases.shift()!(); await new Promise(resolve => setImmediate(resolve));
  assert.equal(maximum, 2); assert.equal(releases.length, 2);
  while (releases.length) { releases.shift()!(); await new Promise(resolve => setImmediate(resolve)); }
  await Promise.all(starts); transport.close();
});

test("native state stream releases only its task lease when closed", async () => {
  const rpc = new FakeRpc();
  rpc.responses.set("thread/resume", [resume([])]);
  rpc.responses.set("thread/unsubscribe", [unsubscribed]);
  const transport = new AppServerTaskStateTransport(rpc);
  const stream = transport.subscribe({ hostId: "h", threadId: "task" }, () => {}, () => {});
  await stream.start();
  transport.close();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(rpc.calls.map(call => call.method), ["thread/resume", "thread/unsubscribe"]);
  assert.deepEqual(rpc.calls[1]?.params, { threadId: "task" });
});

test("same-task consumers share one upstream lease until the last consumer closes, then can reconnect", async () => {
  const rpc = new FakeRpc();
  rpc.responses.set("thread/resume", [resume([]), resume([]), resume([])]);
  rpc.responses.set("thread/unsubscribe", [unsubscribed, unsubscribed, unsubscribed]);
  const firstStates: TaskState[] = [];
  const remainingStates: TaskState[] = [];
  const transport = new AppServerTaskStateTransport(rpc);
  const task = { hostId: "h", threadId: "task" };
  const first = transport.subscribe(task, state => firstStates.push(state), () => {});
  const remaining = transport.subscribe(task, state => remainingStates.push(state), () => {});
  try {
    await Promise.all([first.start(), remaining.start()]);
    assert.equal(rpc.calls.filter(call => call.method === "thread/resume").length, 1);

    first.close();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(rpc.calls.filter(call => call.method === "thread/unsubscribe").length, 0);

    rpc.notify("thread/status/changed", { threadId: "task", status: { type: "active" } });
    assert.equal(firstStates.at(-1)?.runtimeStatus, "idle");
    assert.equal(remainingStates.at(-1)?.runtimeStatus, "active");

    remaining.close();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(rpc.calls.filter(call => call.method === "thread/unsubscribe").length, 1);

    const reconnectedStates: TaskState[] = [];
    const reconnected = transport.subscribe(task, state => reconnectedStates.push(state), () => {});
    await reconnected.start();
    assert.equal(rpc.calls.filter(call => call.method === "thread/resume").length, 2);
    assert.equal(reconnectedStates.length, 1);
    reconnected.close();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(rpc.calls.filter(call => call.method === "thread/unsubscribe").length, 2);
  } finally { transport.close(); }
});

test("a consumer waits for the previous final unsubscribe before resuming the same task", async () => {
  const rpc = new FakeRpc();
  let releaseUnsubscribe!: () => void;
  const unsubscribePending = new Promise<void>(resolve => { releaseUnsubscribe = resolve; });
  let unsubscribeCount = 0;
  rpc.request = async (method: string, params: JsonObject = {}): Promise<JsonObject> => {
    rpc.calls.push({ method, params });
    if (method === "thread/resume") return resume([]);
    assert.equal(method, "thread/unsubscribe");
    if (++unsubscribeCount === 1) await unsubscribePending;
    return unsubscribed;
  };
  const transport = new AppServerTaskStateTransport(rpc);
  const task = { hostId: "h", threadId: "task" };
  const first = transport.subscribe(task, () => {}, () => {});
  try {
    await first.start();
    first.close();
    await new Promise(resolve => setImmediate(resolve));
    const next = transport.subscribe(task, () => {}, () => {});
    const starting = next.start();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(rpc.calls.filter(call => call.method === "thread/resume").length, 1);
    releaseUnsubscribe();
    await starting;
    assert.equal(rpc.calls.filter(call => call.method === "thread/resume").length, 2);
    next.close();
  } finally { releaseUnsubscribe(); transport.close(); }
});

test("a rejected final unsubscribe with an idle backend remains fail-closed", async () => {
  const rpc = new FakeRpc();
  rpc.request = async (method: string, params: JsonObject = {}): Promise<JsonObject> => {
    rpc.calls.push({ method, params });
    if (method === "thread/resume") return resume([]);
    if (method === "thread/read") return { thread: { id: "task", status: { type: "idle" } } };
    assert.equal(method, "thread/unsubscribe");
    throw new Error("unsubscribe rejected");
  };
  const transport = new AppServerTaskStateTransport(rpc);
  const task = { hostId: "h", threadId: "task" };
  const first = transport.subscribe(task, () => {}, () => {});
  try {
    await first.start();
    first.close();
    await new Promise(resolve => setImmediate(resolve));
    const next = transport.subscribe(task, () => {}, () => {});
    await assert.rejects(next.start(), /Предыдущая подписка не подтверждена как выгруженная/u);
    assert.equal(rpc.calls.filter(call => call.method === "thread/read").length, 1);
    assert.equal(rpc.calls.filter(call => call.method === "thread/resume").length, 1);
    next.close();
  } finally { transport.close(); }
});

test("lifecycle diagnostics identify failed unsubscribe and blocked reattach without logging error text", async () => {
  const rpc = new FakeRpc();
  rpc.request = async (method: string, params: JsonObject = {}): Promise<JsonObject> => {
    rpc.calls.push({ method, params });
    if (method === "thread/resume") return resume([]);
    if (method === "thread/read") return { thread: { id: "task", status: { type: "active" } } };
    throw new Error("private token and local path");
  };
  const events: AppServerStreamDiagnostic[] = [];
  const transport = new AppServerTaskStateTransport(rpc, undefined, undefined, undefined, undefined,
    (_task, event) => events.push(event));
  const task = { hostId: "h", threadId: "task" };
  const first = transport.subscribe(task, () => {}, () => {});
  try {
    await first.start();
    first.close();
    await new Promise(resolve => setImmediate(resolve));
    const next = transport.subscribe(task, () => {}, () => {});
    await assert.rejects(next.start());
    assert.deepEqual(events.filter(event => event.phase === "unsubscribe" || event.phase === "reattach-fence").slice(0, 4), [
      { phase: "unsubscribe", outcome: "attempt" },
      { phase: "unsubscribe", outcome: "failed", reason: "other" },
      { phase: "reattach-fence", outcome: "attempt" },
      { phase: "reattach-fence", outcome: "blocked", reason: "still-loaded" },
    ]);
    assert.equal(JSON.stringify(events).includes("private"), false);
    next.close();
  } finally { transport.close(); }
});

test("disconnect records why unsubscribe was skipped without stopping another task", async () => {
  const rpc = new FakeRpc();
  rpc.responses.set("thread/resume", [resume([])]);
  const events: AppServerStreamDiagnostic[] = [];
  const transport = new AppServerTaskStateTransport(rpc, undefined, undefined, undefined, undefined,
    (_task, event) => events.push(event));
  const stream = transport.subscribe({ hostId: "h", threadId: "task" }, () => {}, () => {});
  try {
    await stream.start();
    rpc.disconnect();
    stream.close();
    assert.ok(events.some(event => event.phase === "disconnect" && event.reason === "disconnected"));
    assert.ok(events.some(event => event.phase === "unsubscribe" && event.outcome === "skipped" && event.reason === "disconnected"));
    assert.equal(rpc.calls.some(call => call.method === "thread/unsubscribe"), false);
  } finally { transport.close(); }
});

test("unsubscribe timeout is classified without retaining its message", async () => {
  const rpc = new FakeRpc();
  rpc.responses.set("thread/resume", [resume([])]);
  const events: AppServerStreamDiagnostic[] = [];
  rpc.request = async (method: string, params: JsonObject = {}): Promise<JsonObject> => {
    rpc.calls.push({ method, params });
    if (method === "thread/resume") return resume([]);
    throw new AppServerUnavailableError("private timeout detail", "timeout");
  };
  const transport = new AppServerTaskStateTransport(rpc, undefined, undefined, undefined, undefined,
    (_task, event) => events.push(event));
  const stream = transport.subscribe({ hostId: "h", threadId: "task" }, () => {}, () => {});
  try {
    await stream.start();
    stream.close();
    await new Promise(resolve => setImmediate(resolve));
    assert.ok(events.some(event => event.phase === "unsubscribe" && event.outcome === "failed" && event.reason === "app-server-timeout"));
    assert.equal(JSON.stringify(events).includes("private"), false);
  } finally { transport.close(); }
});

test("notSubscribed or malformed unsubscribe results remain fail-closed before another resume", async () => {
  for (const result of [{ status: "notSubscribed" }, {}] as const) {
    const rpc = new FakeRpc();
    rpc.request = async (method: string, params: JsonObject = {}): Promise<JsonObject> => {
      rpc.calls.push({ method, params });
      if (method === "thread/resume") return resume([]);
      if (method === "thread/read") return { thread: { id: "task", status: { type: "active" } } };
      assert.equal(method, "thread/unsubscribe");
      return result;
    };
    const transport = new AppServerTaskStateTransport(rpc);
    const task = { hostId: "h", threadId: "task" };
    const first = transport.subscribe(task, () => {}, () => {});
    try {
      await first.start();
      first.close();
      await new Promise(resolve => setImmediate(resolve));
      const next = transport.subscribe(task, () => {}, () => {});
      await assert.rejects(next.start(), /Предыдущая подписка не подтверждена как выгруженная/u);
      assert.equal(rpc.calls.filter(call => call.method === "thread/read").length, 1);
      assert.equal(rpc.calls.filter(call => call.method === "thread/resume").length, 1);
      next.close();
    } finally { transport.close(); }
  }
});

test("a rejected final unsubscribe can resume only after a read proves the backend unloaded", async () => {
  const rpc = new FakeRpc();
  rpc.request = async (method: string, params: JsonObject = {}): Promise<JsonObject> => {
    rpc.calls.push({ method, params });
    if (method === "thread/resume") return resume([]);
    if (method === "thread/read") return { thread: { id: "task", status: { type: "notLoaded" } } };
    assert.equal(method, "thread/unsubscribe");
    throw new Error("unsubscribe rejected");
  };
  const transport = new AppServerTaskStateTransport(rpc);
  const task = { hostId: "h", threadId: "task" };
  const first = transport.subscribe(task, () => {}, () => {});
  try {
    await first.start();
    first.close();
    await new Promise(resolve => setImmediate(resolve));
    const next = transport.subscribe(task, () => {}, () => {});
    await next.start();
    assert.equal(rpc.calls.filter(call => call.method === "thread/read").length, 1);
    assert.equal(rpc.calls.filter(call => call.method === "thread/resume").length, 2);
    next.close();
  } finally { transport.close(); }
});

test("a rejected final unsubscribe never blindly resumes an active or unknown backend", async () => {
  for (const status of [{ type: "active" }, { type: "futureUnknownStatus" }, null] as const) {
    const rpc = new FakeRpc();
    rpc.request = async (method: string, params: JsonObject = {}): Promise<JsonObject> => {
      rpc.calls.push({ method, params });
      if (method === "thread/resume") return resume([]);
      if (method === "thread/read") return { thread: { id: "task", ...(status ? { status } : {}) } };
      assert.equal(method, "thread/unsubscribe");
      throw new Error("unsubscribe rejected");
    };
    const transport = new AppServerTaskStateTransport(rpc);
    const task = { hostId: "h", threadId: "task" };
    const first = transport.subscribe(task, () => {}, () => {});
    try {
      await first.start();
      first.close();
      await new Promise(resolve => setImmediate(resolve));
      const next = transport.subscribe(task, () => {}, () => {});
      await assert.rejects(next.start(), /Предыдущая подписка не подтверждена как выгруженная/u);
      assert.equal(rpc.calls.filter(call => call.method === "thread/read").length, 1);
      assert.equal(rpc.calls.filter(call => call.method === "thread/resume").length, 1);
      next.close();
    } finally { transport.close(); }
  }
});

test("a late same-task consumer receives the latest shared snapshot without another resume", async () => {
  const rpc = new FakeRpc();
  rpc.responses.set("thread/resume", [resume([])]);
  rpc.responses.set("thread/unsubscribe", [unsubscribed]);
  const transport = new AppServerTaskStateTransport(rpc);
  const task = { hostId: "h", threadId: "task" };
  const first = transport.subscribe(task, () => {}, () => {});
  const lateStates: Array<{ state: TaskState; initial: boolean }> = [];
  const late = transport.subscribe(task, (state, initial) => lateStates.push({ state, initial }), () => {});
  try {
    await first.start();
    rpc.notify("thread/status/changed", { threadId: "task", status: { type: "active" } });
    await late.start();
    assert.equal(rpc.calls.filter(call => call.method === "thread/resume").length, 1);
    assert.equal(lateStates.length, 1);
    assert.equal(lateStates[0]?.initial, true);
    assert.equal(lateStates[0]?.state.runtimeStatus, "active");
    first.close(); late.close();
  } finally { transport.close(); }
});

test("closing the transport while a shared start is pending cannot revive its consumer", async () => {
  const rpc = new FakeRpc();
  let releaseResume!: () => void;
  const resumePending = new Promise<void>(resolve => { releaseResume = resolve; });
  rpc.request = async (method: string, params: JsonObject = {}): Promise<JsonObject> => {
    rpc.calls.push({ method, params });
    if (method === "thread/resume") { await resumePending; return resume([]); }
    assert.equal(method, "thread/unsubscribe"); return unsubscribed;
  };
  const states: TaskState[] = [];
  const transport = new AppServerTaskStateTransport(rpc);
  const task = { hostId: "h", threadId: "task" };
  const stream = transport.subscribe(task, state => states.push(state), () => {});
  try {
    const starting = stream.start();
    await new Promise(resolve => setImmediate(resolve));
    transport.close();
    releaseResume();
    await starting;
    assert.equal(states.length, 0);
    assert.throws(() => transport.subscribe(task, () => {}, () => {}));
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(rpc.calls.filter(call => call.method === "thread/unsubscribe").length, 1);
  } finally { releaseResume(); transport.close(); }
});

test("a dormant same-task subscriber holds no lease after the only started consumer closes", async () => {
  const rpc = new FakeRpc();
  rpc.responses.set("thread/resume", [resume([]), resume([])]);
  rpc.responses.set("thread/unsubscribe", [unsubscribed, unsubscribed]);
  const transport = new AppServerTaskStateTransport(rpc);
  const task = { hostId: "h", threadId: "task" };
  const started = transport.subscribe(task, () => {}, () => {});
  const dormant = transport.subscribe(task, () => {}, () => {});
  try {
    await started.start();
    started.close();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(rpc.calls.filter(call => call.method === "thread/unsubscribe").length, 1);

    await dormant.start();
    assert.equal(rpc.calls.filter(call => call.method === "thread/resume").length, 2);
    dormant.close();
  } finally { transport.close(); }
});

test("closing the only starting consumer before its microtask does not resume for a dormant subscriber", async () => {
  const rpc = new FakeRpc();
  rpc.responses.set("thread/resume", [resume([])]);
  const transport = new AppServerTaskStateTransport(rpc);
  const task = { hostId: "h", threadId: "task" };
  const started = transport.subscribe(task, () => {}, () => {});
  transport.subscribe(task, () => {}, () => {}); // Never starts and must hold no upstream reference.
  try {
    const starting = started.start();
    started.close();
    await assert.rejects(starting);
    assert.equal(rpc.calls.filter(call => call.method === "thread/resume").length, 0);
  } finally { transport.close(); }
});

test("a mutating consumer cannot corrupt live or later same-task consumer snapshots", async () => {
  const rpc = new FakeRpc();
  rpc.responses.set("thread/resume", [resume([])]);
  rpc.responses.set("thread/unsubscribe", [unsubscribed]);
  const transport = new AppServerTaskStateTransport(rpc);
  const task = { hostId: "h", threadId: "task" };
  const mutating = transport.subscribe(task, state => {
    state.runtimeStatus = "corrupted";
    (state.turns as JsonObject[]).push(turn("injected", "completed", []));
  }, () => {});
  const liveStates: TaskState[] = [];
  const live = transport.subscribe(task, state => liveStates.push(state), () => {});
  const futureStates: TaskState[] = [];
  const future = transport.subscribe(task, state => futureStates.push(state), () => {});
  try {
    await mutating.start();
    await live.start();
    assert.equal(liveStates.at(-1)?.runtimeStatus, "idle");
    assert.equal((liveStates.at(-1)?.turns as JsonObject[]).some(value => value.id === "injected"), false);

    rpc.notify("thread/status/changed", { threadId: "task", status: { type: "active" } });
    assert.equal(liveStates.at(-1)?.runtimeStatus, "active");
    await future.start();
    assert.equal(futureStates.at(-1)?.runtimeStatus, "active");
    assert.equal((futureStates.at(-1)?.turns as JsonObject[]).some(value => value.id === "injected"), false);
    mutating.close(); live.close(); future.close();
  } finally { transport.close(); }
});

test("native state stream keeps a live turn eligible when notifications omit timestamps", async () => {
  const rpc = new FakeRpc(); rpc.responses.set("thread/resume", [resume([])]);
  const states: TaskState[] = [];
  const stream = new AppServerTaskStateTransport(rpc).subscribe({ hostId: "h", threadId: "task" }, state => states.push(state), () => {});
  await stream.start();
  rpc.notify("turn/started", { threadId: "task", turn: { id: "live", status: "inProgress", startedAt: null, error: null, items: [] } });
  assert.equal(observeAppServerTaskState(states.at(-1)!, null).activeTurnId, "live");
  rpc.notify("item/completed", { threadId: "task", turnId: "live", item: item("answer", "done") });
  rpc.notify("turn/completed", { threadId: "task", turn: { id: "live", status: "completed", startedAt: null, error: null, items: [] } });
  const latest = (states.at(-1)?.turns as JsonObject[]).at(-1)!;
  assert.equal(latest.status, "completed"); assert.ok(Number(latest.startedAt) > 0);
  assert.equal((latest.items as JsonObject[])[0]?.text, "done");
});

test("completion never revives an interrupted row marked inProgress in the resume snapshot", async t => {
  const rpc = new FakeRpc();
  const page = resume([turn("a-live", "inProgress", [], 10), turn("z-old", "inProgress", [
    item("stale", "old progress", "commentary"),
  ], 10)]);
  page.thread.status.type = "active";
  rpc.responses.set("thread/resume", [page]);
  rpc.responses.set("thread/unsubscribe", [unsubscribed]);
  const states: TaskState[] = [];
  const transport = new AppServerTaskStateTransport(rpc);
  const stream = transport.subscribe({ hostId: "h", threadId: "task" }, state => states.push(state), assert.fail);
  t.after(() => { stream.close(); transport.close(); });
  await stream.start();
  const first = observeAppServerTaskState(states.at(-1)!, null, 10_500);
  assert.deepEqual(first.checkpoint.active, ["a-live"]);
  assert.deepEqual(first.events.map(e => e.turnId), ["a-live"]);
  rpc.notify("turn/completed", { threadId: "task", turn: turn("a-live", "completed", [item("reply", "answer")], 10) });
  const done = observeAppServerTaskState(states.at(-1)!, first.checkpoint, 11_000);
  assert.equal(done.activeTurnId, null);
  assert.equal(done.details.status, "idle");
  assert.deepEqual(done.events.map(e => [e.type, e.turnId]), [["final", "a-live"], ["status", "a-live"]]);
  rpc.notify("thread/status/changed", { threadId: "task", status: { type: "idle" } });
  const idle = observeAppServerTaskState(states.at(-1)!, done.checkpoint, 12_000);
  assert.deepEqual(idle.checkpoint.active, []);
  assert.deepEqual(idle.events, []);
});

test("idle and failed runtimes cannot start historical activity, even for a pending final", () => {
  for (const runtimeStatus of ["idle", "systemError"]) {
    const state = { kind: "app-server", threadId: "task", runtimeStatus,
      turns: [turn("old", "inProgress", [item("old-progress", "stale", "commentary")], 8000)] };
    const first = observeAppServerTaskState(state, null, 10_000, { recoverFinalTurnIds: ["old"] });
    assert.equal(first.details.status, runtimeStatus === "idle" ? "idle" : "failed");
    assert.equal(first.activeTurnId, null);
    assert.deepEqual(first.events, []);
    assert.deepEqual(first.checkpoint.activeAtAttach, []);
  }
});

test("native state stream publishes structured question changes immediately", async () => {
  const rpc = new FakeRpc(); rpc.responses.set("thread/resume", [resume([])]);
  let questions: readonly any[] = [];
  const states: TaskState[] = []; const transport = new AppServerTaskStateTransport(rpc, () => questions);
  const stream = transport.subscribe({ hostId: "h", threadId: "task" }, state => states.push(state), () => {});
  await stream.start();
  questions = [{ fingerprint: "f", kind: "blocking", key: "q", turnId: "turn", questions: [] }];
  transport.refresh("task");
  assert.equal((states.at(-1)?.questions as unknown[]).length, 1);
});

test("native observer baselines old history and emits live progress and final once", () => {
  const base: TaskState = { kind: "app-server", threadId: "task", title: "Task", cwd: "D:\\work", model: "gpt-test", effort: "high",
    runtimeStatus: "active", context: null, turns: [{ id: "turn", status: "inProgress", startedAt: 1_000,
      items: [{ type: "userMessage", id: "user", clientId: "operation", content: [{ type: "text", text: "prompt" }] }, item("agent", "thinking", "commentary")], error: null }] };
  const first = observeAppServerTaskState(base, null, 2_000);
  assert.deepEqual(first.events.map(event => event.type), ["status"]);
  assert.equal(first.details.status, "running"); assert.equal(first.inputs[0]?.operationIds[0], "operation");
  const progressed = structuredClone(base);
  ((progressed.turns as JsonObject[])[0]!.items as JsonObject[])[1]!.text = "thinking more";
  const second = observeAppServerTaskState(progressed, first.checkpoint, 3_000);
  assert.deepEqual(second.events.map(event => event.type), ["progress"]);
  const completed = structuredClone(progressed);
  completed.runtimeStatus = "idle"; (completed.turns as JsonObject[])[0]!.status = "completed";
  ((completed.turns as JsonObject[])[0]!.items as JsonObject[])[1] = item("agent", "done", "final_answer");
  const third = observeAppServerTaskState(completed, second.checkpoint, 4_000);
  assert.deepEqual(third.events.map(event => event.type), ["final", "status"]);
  const repeated = observeAppServerTaskState(completed, third.checkpoint, 5_000);
  assert.deepEqual(repeated.events, []);
});

test("native observer forwards heartbeat work progress but hides scheduler input and quiet finals", () => {
  const prompt = `<heartbeat><automation_id>monitor</automation_id><current_time_iso>2026-09-19T17:00:00Z</current_time_iso><instructions>Check.</instructions></heartbeat>`;
  const empty: TaskState = { kind: "app-server", threadId: "task", title: null, cwd: null, model: null, effort: null,
    runtimeStatus: "idle", context: null, turns: [] };
  const first = observeAppServerTaskState(empty, null, 10_000);
  const running = structuredClone(empty); running.runtimeStatus = "active";
  running.turns = [turn("heartbeat", "inProgress", [
    { type: "userMessage", id: "scheduler", content: [{ type: "text", text: prompt }] },
    item("progress", "Internal automation progress", "commentary"),
    item("technical-progress", "<heartbeat><automation_id>monitor</automation_id><decision>DONT_NOTIFY</decision><message>Quiet.</message></heartbeat>", "commentary"),
  ], 11_000)];
  const live = observeAppServerTaskState(running, first.checkpoint, 12_000);
  assert.deepEqual(live.events.map(event => event.type), ["progress", "status"]);
  assert.equal(live.events.some(event => event.type === "user"), false);
  assert.deepEqual(observeAppServerTaskState(running, live.checkpoint, 12_500).events, []);

  const completed = structuredClone(running); completed.runtimeStatus = "idle";
  (completed.turns as JsonObject[])[0] = turn("heartbeat", "completed", [
    { type: "userMessage", id: "scheduler", content: [{ type: "text", text: prompt }] },
    item("historically-suppressed", "Do not replay completed heartbeat commentary", "commentary"),
    item("final", "<heartbeat><automation_id>monitor</automation_id><decision>DONT_NOTIFY</decision><message>Quiet.</message></heartbeat>"),
  ], 11_000);
  const done = observeAppServerTaskState(completed, live.checkpoint, 13_000);
  assert.deepEqual(done.events, [{ type: "status", id: "status:heartbeat", turnId: "heartbeat", status: "completed" }]);
});

test("heartbeat partial progress without a user item reaches VK after ordering grace", t => {
  const store = new BridgeStore(); t.after(() => store.close());
  const binding = store.ensureBinding({ hostId: "local", threadId: "task", title: "Heartbeat work", workspace: "D:\\work", updatedAt: 1 });
  store.setChat(binding.id, 200_000_0001, 17);
  let now = 20_000;
  const mirror = new TaskMirror(store, 3_500, () => now);
  const state: TaskState = { kind: "app-server", threadId: "task", title: null, cwd: null, model: null, effort: null,
    runtimeStatus: "active", context: null,
    turns: [turn("heartbeat", "inProgress", [item("work", "Visible work", "commentary")], 11_000)] };
  const baseline = observeAppServerTaskState({ ...state, turns: [] }, null, 10_000);
  const previous = { ...baseline.checkpoint, quietTurnIds: ["heartbeat"] };
  const live = observeAppServerTaskState(state, previous, now);
  store.setValue(`projection:${binding.id}`, live.checkpoint);
  mirror.acceptObservation(binding.id, live.events, live.inputTurnIds, ["heartbeat"]);
  assert.equal(store.pendingDeliveries().length, 0, "ordering grace does not depend on a scheduler input item");
  now += 2_001; mirror.tick();
  assert.deepEqual(store.pendingDeliveries().map(d => ({ text: d.view.text, silent: d.view.silent })),
    [{ text: "Visible work", silent: true }]);
  const repeated = observeAppServerTaskState(state, live.checkpoint, now);
  assert.deepEqual(repeated.events, []);
  mirror.acceptObservation(binding.id, repeated.events, [], ["heartbeat"]); mirror.tick();
  assert.equal(store.pendingDeliveries().length, 1);
});

test("native observer unwraps a notifying heartbeat", () => {
  const prompt = `<heartbeat><automation_id>monitor</automation_id><current_time_iso>2026-09-19T17:00:00Z</current_time_iso><instructions>Check.</instructions></heartbeat>`;
  const empty: TaskState = { kind: "app-server", threadId: "task", title: null, cwd: null, model: null, effort: null,
    runtimeStatus: "idle", context: null, turns: [] };
  const first = observeAppServerTaskState(empty, null, 10_000);
  const completed = structuredClone(empty);
  completed.turns = [turn("heartbeat", "completed", [
    { type: "userMessage", id: "scheduler", content: [{ type: "text", text: prompt }] },
    item("final", "<heartbeat><automation_id>monitor</automation_id><decision>NOTIFY</decision><message>Needs attention.</message></heartbeat>"),
  ], 11_000)];
  const done = observeAppServerTaskState(completed, first.checkpoint, 12_000);
  assert.deepEqual(done.events.filter(event => event.type === "final"), [
    { type: "final", id: "final", turnId: "heartbeat", text: "Needs attention.", showMenu: false },
  ]);
});

test("a streamed final-answer item is withheld until the turn completes", () => {
  const empty: TaskState = { kind: "app-server", threadId: "task", title: null, cwd: null, model: null, effort: null,
    runtimeStatus: "idle", context: null, turns: [] };
  const first = observeAppServerTaskState(empty, null, 10_000);
  const streaming = structuredClone(empty); streaming.runtimeStatus = "active";
  streaming.turns = [turn("turn", "inProgress", [item("answer", "partial", "final_answer")], 11_000)];
  const live = observeAppServerTaskState(streaming, first.checkpoint, 11_500);
  assert.deepEqual(live.events.map(event => event.type), ["status"]);
  const expanded = structuredClone(streaming);
  ((expanded.turns as JsonObject[])[0]!.items as JsonObject[])[0]!.text = "partial and complete answer";
  const stillLive = observeAppServerTaskState(expanded, live.checkpoint, 11_750);
  assert.deepEqual(stillLive.events, []);
  const done = structuredClone(expanded); done.runtimeStatus = "idle"; (done.turns as JsonObject[])[0]!.status = "completed";
  const completed = observeAppServerTaskState(done, stillLive.checkpoint, 12_000);
  assert.deepEqual(completed.events.map(event => event.type), ["final", "status"]);
  assert.equal(completed.events[0]?.type === "final" ? completed.events[0].text : null, "partial and complete answer");
});

test("native observer accepts a turn started later in the attachment second", () => {
  const empty: TaskState = { kind: "app-server", threadId: "task", title: null, cwd: null, model: null, effort: null,
    runtimeStatus: "idle", context: null, turns: [] };
  const first = observeAppServerTaskState(empty, null, 10_999);
  const live = structuredClone(empty); live.runtimeStatus = "active";
  live.turns = [turn("same-second", "inProgress", [], 10_000)];
  const next = observeAppServerTaskState(live, first.checkpoint, 11_001);
  assert.deepEqual(next.events.map(event => event.type), ["status"]);
});

test("native observer recovers an accepted final after reconnect without replaying commentary", () => {
  const running: TaskState = { kind: "app-server", threadId: "task", title: null, cwd: null, model: null, effort: null,
    runtimeStatus: "active", context: null, turns: [turn("turn", "inProgress", [item("progress", "old", "commentary")], 10)] };
  const first = observeAppServerTaskState(running, null, 10_000);
  const completed = structuredClone(running); completed.runtimeStatus = "idle";
  (completed.turns as JsonObject[])[0] = turn("turn", "completed", [item("progress", "old", "commentary"), item("final", "done")], 10);
  const recovered = observeAppServerTaskState(completed, first.checkpoint, 20_000,
    { rebaseline: true, recoverFinalTurnIds: ["turn"], finalRecorded: () => false });
  assert.deepEqual(recovered.events.filter(event => event.type !== "status").map(event => event.type), ["final"]);
});

test("native reconnect enqueues detached-turn input before final without duplicate delivery", t => {
  const store = new BridgeStore(); t.after(() => store.close());
  const binding = store.ensureBinding({ hostId: "h", threadId: "task", title: "Task", workspace: "D:\\work", updatedAt: 0 });
  store.setChat(binding.id, 200_000_0001, 17);
  const mirror = new TaskMirror(store, 3_500, () => 20_000);
  const empty: TaskState = { kind: "app-server", threadId: "task", title: null, cwd: null, model: null, effort: null,
    runtimeStatus: "idle", context: null, turns: [] };
  const first = observeAppServerTaskState(empty, null, 10_000);
  const completed = structuredClone(empty);
  completed.turns = [turn("new", "completed", [
    { type: "userMessage", id: "user", content: [{ type: "text", text: "new request" }] },
    item("progress", "old progress", "commentary"),
    item("final", "done", "final_answer"),
  ], 11_000)];
  const reconnected = observeAppServerTaskState(completed, first.checkpoint, 20_000, { rebaseline: true });
  assert.deepEqual(reconnected.events.map(event => event.type), ["user", "final", "status"]);
  mirror.acceptObservation(binding.id, reconnected.events, reconnected.inputTurnIds, []);
  const deliveries = store.pendingDeliveries();
  assert.deepEqual(deliveries.map(delivery => delivery.view.text), [
    "## user request\n\nnew request",
    "done\n\nМеню задачи:",
  ]);

  const repeated = observeAppServerTaskState(completed, reconnected.checkpoint, 21_000);
  assert.deepEqual(repeated.events, []);
  mirror.acceptObservation(binding.id, repeated.events, repeated.inputTurnIds, []);
  assert.equal(store.pendingDeliveries().length, deliveries.length);
});

test("native reconnect observes live progress from a new turn without replaying an old turn", () => {
  const old: TaskState = { kind: "app-server", threadId: "task", title: null, cwd: null, model: null, effort: null,
    runtimeStatus: "active", context: null, turns: [turn("old", "inProgress", [item("old-progress", "old work", "commentary")], 9_000)] };
  const first = observeAppServerTaskState(old, null, 10_000);
  const resumed = structuredClone(old);
  resumed.turns = [turn("old", "inProgress", [item("old-progress", "old work expanded", "commentary")], 9_000),
    turn("new", "inProgress", [
      { type: "userMessage", id: "user", content: [{ type: "text", text: "new request" }] },
      item("progress", "working", "commentary"),
    ], 11_000)];
  const reconnected = observeAppServerTaskState(resumed, first.checkpoint, 20_000, { rebaseline: true });
  assert.deepEqual(reconnected.events.map(event => event.type), ["user", "progress", "status"]);
  assert.ok(reconnected.events.every(event => event.turnId === "new"));
  assert.deepEqual(observeAppServerTaskState(resumed, reconnected.checkpoint, 21_000).events, []);
});

test("native reconnect distinguishes a new turn within the last observed second", () => {
  const old: TaskState = { kind: "app-server", threadId: "task", title: null, cwd: null, model: null, effort: null,
    runtimeStatus: "active", context: null, turns: [turn("old", "inProgress", [item("old-progress", "old work", "commentary")], 10_000)] };
  const first = observeAppServerTaskState(old, null, 10_999);
  const resumed = structuredClone(old);
  resumed.turns = [turn("old", "inProgress", [item("old-progress", "changed old work", "commentary")], 10_000),
    turn("new", "inProgress", [
      { type: "userMessage", id: "new-user", content: [{ type: "text", text: "new request" }] },
      item("new-progress", "working", "commentary"),
    ], 10_000)];
  const reconnected = observeAppServerTaskState(resumed, first.checkpoint, 11_500, { rebaseline: true });
  assert.deepEqual(reconnected.events.map(event => event.type), ["user", "progress", "status"]);
  assert.ok(reconnected.events.every(event => event.turnId === "new"));
});

test("native observer recovers the terminal status of an accepted interrupted turn", () => {
  const interrupted: TaskState = { kind: "app-server", threadId: "task", title: null, cwd: null, model: null, effort: null,
    runtimeStatus: "idle", context: null, turns: [turn("turn", "interrupted", [
      { type: "userMessage", id: "user", clientId: "operation", content: [{ type: "text", text: "prompt" }] },
    ], 10)] };
  const first = observeAppServerTaskState(interrupted, null, 10_000);
  const baseline = observeAppServerTaskState(interrupted, first.checkpoint, 20_000, { rebaseline: true });
  assert.equal(baseline.events.length, 0);
  const recovered = observeAppServerTaskState(interrupted, baseline.checkpoint, 30_000,
    { rebaseline: true, recoverFinalTurnIds: ["turn"], finalRecorded: () => false });
  assert.deepEqual(recovered.events, [
    { type: "status", id: "status:turn", turnId: "turn", status: "interrupted" },
  ]);
});

test("App Server state streams report executor routing without claiming native writer identity", async () => {
  const rpc = new FakeRpc(); rpc.responses.set("thread/resume", [resume([])]);
  const transport = new AppServerTaskStateTransport(rpc);
  const stream = transport.subscribe({ hostId: "h", threadId: "task" }, () => {}, () => {});
  try {
    assert.deepEqual(stream.diagnostic?.(), { kind: "unknown" });
    await stream.start();
    assert.deepEqual(stream.diagnostic?.(), { kind: "app-server" });
    stream.close();
    assert.deepEqual(stream.diagnostic?.(), { kind: "unknown" });
  }
  finally { stream.close(); transport.close(); }
});
