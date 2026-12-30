import assert from "node:assert/strict";
import test from "node:test";
import type { AppServerEnvelope, AppServerRequestOptions, AppServerRpc, AppServerServerRequestHandler } from "../src/codex/app-server-connection.js";
import { AppServerRejectedError, AppServerUnavailableError, AppServerUncertainError } from "../src/codex/app-server-connection.js";
import { AppServerTaskExecutor } from "../src/codex/app-server-task-executor.js";
import { ActionRejectedError, ModelUnavailableForAccountError, TaskNotOpenError, UncertainActionError, type SubmitTaskRequest } from "../src/core/codex-tasks.js";

type JsonObject = Record<string, unknown>;

class FakeRpc implements AppServerRpc {
  runtimeStatus: string | null = null;
  headPage?: JsonObject[];
  readonly requests: { method: string; params: JsonObject; options: AppServerRequestOptions }[] = [];
  private readonly listeners = new Set<(notification: AppServerEnvelope) => void>();
  private readonly disconnectListeners = new Set<(error: Error) => void>();
  private handler: AppServerServerRequestHandler | null = null;
  activeTurnId: string | null = null;
  nativeLoaded = true;
  title: string | null = "Task";
  projectId: string | null = null;
  goal: JsonObject | null = null;
  queueReceipt: JsonObject | undefined;
  fail: Error | null = null;
  failMethod: string | null = null;
  failAfterMethod: string | null = null;
  interruptPlan: ("success" | "reject-running" | "reject-stopped" | "uncertain-running" | "uncertain-stopped")[] = [];
  modelUpdatePlan: Error[] = [];
  descendants: string[] = [];
  unloadedDescendantStatus: "completed" | "failed" | "interrupted" | "inProgress" | "empty" | null = null;
  emptyDescendantUpdatedAt = Math.floor(Date.now() / 1000) - 600;
  private after(method: string): void {
    if (this.failAfterMethod === method) { this.failAfterMethod = null; throw new AppServerUncertainError(); }
  }
  async start(): Promise<void> {}
  async request(method: string, params: JsonObject = {}, options: AppServerRequestOptions = {}): Promise<JsonObject> {
    this.requests.push({ method, params, options });
    if (this.fail && (!this.failMethod || this.failMethod === method)) { const error = this.fail; this.fail = null; this.failMethod = null; throw error; }
    if (method === "thread/resume") { this.nativeLoaded = true; return {
      thread: { id: params.threadId, status: { type: this.activeTurnId ? "active" : "idle" } },
      initialTurnsPage: { data: this.activeTurnId ? [{ id: this.activeTurnId, status: "inProgress", items: [] }] : [] },
      model: "model-a", reasoningEffort: "high",
    }; }
    if (method === "turn/start") { if (!this.nativeLoaded) throw new AppServerRejectedError(-32600); this.activeTurnId = "started-turn"; return { turn: { id: this.activeTurnId } }; }
    if (method === "turn/steer") return { turnId: this.activeTurnId };
    if (method === "turn/interrupt") {
      const action = this.interruptPlan.shift() ?? "success";
      if (action.endsWith("stopped") || action === "success") this.activeTurnId = null;
      if (action.startsWith("reject")) throw new AppServerRejectedError(-32600);
      if (action.startsWith("uncertain")) throw new AppServerUncertainError();
      return {};
    }
    if (method === "thread/queue/add") return this.queueReceipt ?? {
      queuedSubmission: { id: "queue-1", clientUserMessageId: params.clientUserMessageId },
    };
    if (method === "thread/settings/update" && this.modelUpdatePlan.length) throw this.modelUpdatePlan.shift()!;
    if (method === "thread/list") return { data: this.descendants.map(id => ({ id })), nextCursor: null };
    if (method === "thread/turns/list" && this.headPage) return { data: this.headPage, nextCursor: null };
    if (method === "thread/turns/list" && this.unloadedDescendantStatus === "empty" && params.threadId !== "task") {
      return { data: [], nextCursor: null };
    }
    if (method === "thread/turns/list") return { data: [{ id: "started-turn",
      status: this.unloadedDescendantStatus && params.threadId !== "task" ? this.unloadedDescendantStatus
        : this.activeTurnId === "started-turn" ? "inProgress" : "interrupted", items: [] }], nextCursor: null };
    // Native thread/read can briefly lag an acknowledged turn/start.
    if (method === "thread/read") return { thread: { id: params.threadId, name: this.title, projectId: this.projectId,
      cwd: "D:\\work", updatedAt: this.emptyDescendantUpdatedAt,
      status: { type: this.runtimeStatus ?? (this.unloadedDescendantStatus && params.threadId !== "task" || !this.nativeLoaded ? "notLoaded" : "idle") } } };
    if (method === "thread/name/set") { this.title = String(params.name); this.after(method); return {}; }
    if (method === "thread/metadata/update") { this.projectId = params.projectId ? String(params.projectId) : null; this.after(method); return {}; }
    if (method === "thread/goal/get") return { goal: this.goal };
    if (method === "thread/goal/set") {
      const previous = this.goal ?? { threadId: params.threadId, objective: "Goal", status: "paused", tokenBudget: null,
        tokensUsed: 0, timeUsedSeconds: 0, createdAt: 1, updatedAt: 1 };
      this.goal = { ...previous, ...params, updatedAt: 2 }; this.after(method); return { goal: this.goal };
    }
    if (method === "thread/goal/clear") { const cleared = this.goal !== null; this.goal = null; this.after(method); return { cleared }; }
    return {};
  }
  onNotification(listener: (notification: AppServerEnvelope) => void): () => void {
    this.listeners.add(listener); return () => { this.listeners.delete(listener); };
  }
  onDisconnect(listener: (error: Error) => void): () => void {
    this.disconnectListeners.add(listener); return () => { this.disconnectListeners.delete(listener); };
  }
  onServerRequest(handler: AppServerServerRequestHandler | null): void { this.handler = handler; }
  emit(notification: AppServerEnvelope): void { for (const listener of this.listeners) listener(notification); }
  disconnect(): void { for (const listener of this.disconnectListeners) listener(new Error("Disconnected")); }
  private nextServerRequestId = 1;
  async ask(request: AppServerEnvelope): Promise<JsonObject> {
    let resolveWritten!: () => void;
    const responseWritten = new Promise<void>(resolve => { resolveWritten = resolve; });
    const result = await this.handler!({ ...request, id: this.nextServerRequestId++ },
      { signal: new AbortController().signal, responseWritten });
    resolveWritten(); return result;
  }
  async close(): Promise<void> {}
}

const task = { hostId: "local", threadId: "task", sourceId: "profile" };
const request = (beforeSend?: () => Promise<void>): SubmitTaskRequest => ({
  operationId: "operation-1", task, text: "Continue", ...(beforeSend ? { beforeSend } : {}),
});

test("restart inspection distinguishes the last interruption from idle without extra ordinary reads", async t => {
  const rpc = new FakeRpc(); const executor = new AppServerTaskExecutor(rpc);
  t.after(() => executor.close());
  rpc.headPage = [{ id: "old-turn", status: "interrupted" },
    ...Array.from({ length: 19 }, (_, i) => ({ id: `older-${i}`, status: "completed" }))];
  assert.equal((await executor.inspectTask(task)).status, "idle");
  assert.deepEqual(rpc.requests.map(x => x.method), ["thread/read"]);
  const inspected = await executor.inspectTask(task, "restart");
  assert.equal(inspected.status, "interrupted");
  assert.equal(inspected.interruptedTurnId, "old-turn");
  assert.deepEqual(rpc.requests.at(-1)?.params, { threadId: task.threadId, limit: 1, sortDirection: "desc", itemsView: "summary" });
  assert.deepEqual(await executor.submitWithReceipt({ ...request(), restartTurnId: "old-turn" }),
    { mode: "start", turnId: "started-turn" });
  assert.deepEqual(rpc.requests.slice(-3).map(x => x.method), ["thread/turns/list", "thread/read", "turn/start"]);
});

test("restart checks the current head after authorization and never steers a manual turn", async t => {
  for (const scenario of ["changed", "completed", "failed", "missing", "unknown", "active", "became-active"]) {
    const rpc = new FakeRpc(); const executor = new AppServerTaskExecutor(rpc);
    t.after(() => executor.close());
    rpc.headPage = [{ id: "old-turn", status: "interrupted" }];
    if (scenario === "active") rpc.activeTurnId = "manual";
    const input = request(async () => {
      if (scenario === "changed") rpc.headPage = [{ id: "later-turn", status: "interrupted" }, ...rpc.headPage!];
      else if (scenario === "missing") rpc.headPage = [];
      else if (scenario === "became-active") rpc.runtimeStatus = "active";
      else if (scenario !== "active") rpc.headPage = [{ id: "old-turn", status: scenario }];
    });
    await assert.rejects(executor.submitWithReceipt({ ...input, restartTurnId: "old-turn" }), ActionRejectedError, scenario);
    assert.equal(rpc.requests.some(x => x.method.startsWith("turn/") || x.method === "thread/queue/add"), false, scenario);
  }
});

test("App Server executor starts an idle turn and steers only the confirmed active turn", async () => {
  const rpc = new FakeRpc(); const executor = new AppServerTaskExecutor(rpc);
  try {
    assert.deepEqual(await executor.submitWithReceipt(request()), { mode: "start", turnId: "started-turn" });
    const start = rpc.requests.find(item => item.method === "turn/start")!;
    assert.equal(start.params.clientUserMessageId, "operation-1");
    assert.equal(start.options.mutating, true);
    assert.deepEqual(await executor.submitWithReceipt({ ...request(), operationId: "operation-2" }), { mode: "steer", turnId: "started-turn" });
    const steer = rpc.requests.find(item => item.method === "turn/steer")!;
    assert.equal(steer.params.expectedTurnId, "started-turn");
    assert.equal(steer.params.clientUserMessageId, "operation-2");
    assert.equal(rpc.requests.filter(item => item.method === "thread/resume").length, 1);
  } finally { executor.close(); }
});

test("native prompt rejections identify the failed stage and safe numeric code", async () => {
  const rpc = new FakeRpc(); const executor = new AppServerTaskExecutor(rpc);
  try {
    rpc.fail = new AppServerRejectedError(-32000); rpc.failMethod = "thread/resume";
    await assert.rejects(executor.submitWithReceipt(request()), /подключение к задаче \(код -32000\)/u);
    rpc.fail = new AppServerRejectedError(-32602); rpc.failMethod = "turn/start";
    await assert.rejects(executor.submitWithReceipt(request()), /запуск нового хода \(код -32602\)/u);
    assert.equal(rpc.requests.filter(item => item.method === "turn/start").length, 1);
  } finally { executor.close(); }
});

test("ensure open resumes a stored task without starting a model turn", async () => {
  const rpc = new FakeRpc(); rpc.nativeLoaded = false;
  const executor = new AppServerTaskExecutor(rpc);
  try {
    await executor.ensureOpen(task);
    assert.equal(rpc.nativeLoaded, true);
    assert.equal((await executor.inspectTask(task)).status, "idle");
    assert.equal(rpc.requests.filter(item => item.method === "thread/resume").length, 1);
    assert.equal(rpc.requests.some(item => item.method === "turn/start" || item.method === "turn/steer"), false);
  } finally { executor.close(); }
});

test("account model refusals correlate start steer and queue without a retry or model fallback", async () => {
  for (const method of ["turn/start", "turn/steer", "thread/queue/add"] as const) {
    const rpc = new FakeRpc();
    if (method === "turn/steer") rpc.activeTurnId = "native-active";
    const executor = new AppServerTaskExecutor(rpc);
    rpc.fail = new AppServerRejectedError(-32600, "model-not-supported-for-account", 41, method);
    rpc.failMethod = method;
    try {
      const submit = method === "thread/queue/add" ? executor.queue(request()) : executor.submitWithReceipt(request());
      await assert.rejects(submit, error => {
        assert.ok(error instanceof ModelUnavailableForAccountError);
        assert.ok(error instanceof ActionRejectedError);
        assert.deepEqual(error.diagnostic, { operationId: "operation-1", method, backendGeneration: 41 });
        assert.match(error.message, /для этого подключения/u);
        return true;
      });
      assert.equal(rpc.requests.filter(item => item.method === method).length, 1);
      assert.equal(rpc.requests.some(item => item.method === "thread/settings/update"), false);
      assert.equal(rpc.activeTurnId, method === "turn/steer" ? "native-active" : null);
    } finally { executor.close(); }
  }
});

test("an initialization refusal is not attributed to the requested prompt RPC", async () => {
  const rpc = new FakeRpc(); const executor = new AppServerTaskExecutor(rpc);
  rpc.fail = new AppServerRejectedError(-32600, "model-not-supported-for-account", 42, "initialize");
  rpc.failMethod = "turn/start";
  try {
    await assert.rejects(executor.submitWithReceipt(request()), error => {
      assert.ok(error instanceof ActionRejectedError);
      assert.equal(error instanceof ModelUnavailableForAccountError, false);
      return true;
    });
  } finally { executor.close(); }
});

test("account model rejection context refuses runtime objects and control characters", () => {
  for (const operationId of [42, { private: "PRIVATE_SECRET" }, "op\nsecret", "op\x7f", "a".repeat(129)])
    assert.throws(() => new ModelUnavailableForAccountError({ operationId: operationId as string,
      method: "turn/start", backendGeneration: 1 }), TypeError);
});

test("account model settings refusal is not treated as a transient assignment failure", async () => {
  const rpc = new FakeRpc(); const executor = new AppServerTaskExecutor(rpc);
  rpc.modelUpdatePlan = [new AppServerRejectedError(-32600, "model-not-supported-for-account", 41)];
  try {
    await assert.rejects(executor.selectModel(task, "model-b", "high"), ActionRejectedError);
    assert.equal(rpc.requests.filter(item => item.method === "thread/settings/update").length, 1);
    assert.equal((await executor.inspectTask(task)).model, "model-a");
  } finally { executor.close(); }
});

test("an idle resumed runtime ignores a stale in-progress history turn", async () => {
  const rpc = new FakeRpc(); rpc.nativeLoaded = false;
  const requestRpc = rpc.request.bind(rpc);
  rpc.request = async (method, params = {}, options = {}) => method === "thread/resume"
    ? (rpc.nativeLoaded = true, rpc.requests.push({ method, params, options }), {
      thread: { id: params.threadId, status: { type: "idle" } },
      initialTurnsPage: { data: [{ id: "stale-turn", status: "inProgress", items: [] }] },
      model: "model-a", reasoningEffort: "high",
    }) : requestRpc(method, params, options);
  const executor = new AppServerTaskExecutor(rpc);
  try {
    await executor.ensureOpen(task);
    assert.equal((await executor.inspectTask(task)).status, "idle");
    assert.deepEqual(await executor.submitWithReceipt(request()), { mode: "start", turnId: "started-turn" });
    assert.equal(rpc.requests.some(item => item.method === "turn/steer"), false);
  } finally { executor.close(); }
});

test("late completion for an older turn cannot redirect steer or stop away from the live turn", async () => {
  const rpc = new FakeRpc(); rpc.activeTurnId = "latest";
  const executor = new AppServerTaskExecutor(rpc);
  try {
    executor.acceptResumedTask(task, { thread: { id: task.threadId, status: { type: "active" } },
      initialTurnsPage: { data: [{ id: "latest", status: "inProgress" }, { id: "old", status: "inProgress" }] } });
    rpc.emit({ method: "turn/completed", params: { threadId: task.threadId, turn: { id: "old", status: "interrupted" } } });
    assert.deepEqual(await executor.submitWithReceipt(request()), { mode: "steer", turnId: "latest" });
    await executor.interrupt(task);
    assert.equal(rpc.requests.find(r => r.method === "turn/steer")?.params.expectedTurnId, "latest");
    assert.equal(rpc.requests.find(r => r.method === "turn/interrupt")?.params.turnId, "latest");
  } finally { executor.close(); }
});

test("an active runtime with no confirmed current turn never steers the previous turn or starts a duplicate", async () => {
  const rpc = new FakeRpc(); const executor = new AppServerTaskExecutor(rpc);
  const page = { thread: { id: task.threadId, status: { type: "active" } },
    initialTurnsPage: { data: [{ id: "latest", status: "completed" }, { id: "old", status: "inProgress" }] } };
  const original = rpc.request.bind(rpc);
  rpc.request = async (method, params, options) => {
    if (method === "thread/read") return { thread: page.thread };
    if (method === "thread/turns/list") return page.initialTurnsPage;
    return original(method, params, options);
  };
  try {
    executor.acceptResumedTask(task, page);
    assert.equal(executor.executionSnapshot(task).activeTurnId, null);
    await assert.rejects(executor.submitWithReceipt(request()), ActionRejectedError);
    await assert.rejects(executor.interrupt(task), ActionRejectedError);
    assert.deepEqual(rpc.requests, []);
    rpc.activeTurnId = "confirmed";
    rpc.emit({ method: "turn/started", params: { threadId: task.threadId, turn: { id: "confirmed" } } });
    assert.deepEqual(await executor.submitWithReceipt(request()), { mode: "steer", turnId: "confirmed" });
  } finally { executor.close(); }
});

test("inspection of an owned active task never resumes and aborts it", async () => {
  const rpc = new FakeRpc(); const executor = new AppServerTaskExecutor(rpc);
  try {
    await executor.submitWithReceipt(request());
    const details = await executor.inspectLoadedTask(task);
    assert.equal(details?.status, "running");
    assert.equal(details?.model, "model-a");
    assert.equal(rpc.requests.filter(item => item.method === "thread/resume").length, 1);
    assert.equal(rpc.requests.filter(item => item.method === "thread/read").length, 1);
  } finally { executor.close(); }
});

test("a disconnected owner drops its loaded-task cache before reconnecting", async () => {
  const rpc = new FakeRpc(); const executor = new AppServerTaskExecutor(rpc);
  try {
    await executor.submitWithReceipt(request());
    rpc.disconnect(); rpc.activeTurnId = null;
    assert.equal(await executor.inspectLoadedTask(task), null);
    await executor.submitWithReceipt({ ...request(), operationId: "operation-after-reconnect" });
    assert.equal(rpc.requests.filter(item => item.method === "thread/resume").length, 2);
  } finally { executor.close(); }
});

test("inspection does not report a cached active turn as running after native unload", async () => {
  const rpc = new FakeRpc(); const executor = new AppServerTaskExecutor(rpc);
  try {
    await executor.submitWithReceipt(request());
    rpc.nativeLoaded = false;
    assert.equal((await executor.inspectLoadedTask(task))?.status, "unavailable");
    assert.equal(rpc.requests.filter(item => item.method === "thread/resume").length, 1);
  } finally { executor.close(); }
});

test("a native system error overrides the cached active turn during inspection", async () => {
  const rpc = new FakeRpc(); const executor = new AppServerTaskExecutor(rpc);
  try {
    await executor.submitWithReceipt(request());
    rpc.runtimeStatus = "systemError";
    const details = await executor.inspectLoadedTask(task);
    assert.equal(details?.status, "failed");
    assert.equal(details?.failure, "systemError");
  } finally { executor.close(); }
});

test("an idle task unloaded behind the owner cache is resumed before the next turn", async () => {
  const rpc = new FakeRpc(); const executor = new AppServerTaskExecutor(rpc);
  try {
    await executor.submitWithReceipt(request());
    rpc.activeTurnId = null;
    rpc.emit({ method: "turn/completed", params: { threadId: task.threadId, turn: { id: "started-turn", status: "completed" } } });
    rpc.nativeLoaded = false;
    assert.deepEqual(await executor.submitWithReceipt({ ...request(), operationId: "operation-after-unload" }),
      { mode: "start", turnId: "started-turn" });
    assert.equal(rpc.requests.filter(item => item.method === "thread/resume").length, 2);
    assert.equal(rpc.requests.filter(item => item.method === "turn/start").length, 2);
  } finally { executor.close(); }
});

test("App Server executor rechecks access before dispatch and does not mutate after rejection", async () => {
  const rpc = new FakeRpc(); const executor = new AppServerTaskExecutor(rpc);
  try {
    await assert.rejects(executor.submitWithReceipt(request(async () => { throw new ActionRejectedError("detached"); })), /detached/u);
    assert.equal(rpc.requests.some(item => item.method === "turn/start" || item.method === "turn/steer"), false);
  } finally { executor.close(); }
});

test("an unannounced manual start during authorization never turns a VK start into an implicit steer", async () => {
  const rpc = new FakeRpc(); const executor = new AppServerTaskExecutor(rpc);
  try {
    await assert.rejects(executor.submitWithReceipt(request(async () => {
      rpc.activeTurnId = "manual";
      rpc.runtimeStatus = "active";
      // No turn/started on this connection. Native turn/start would append to the manual turn.
    })), ActionRejectedError);
    assert.equal(rpc.activeTurnId, "manual");
    assert.equal(rpc.requests.some(r => r.options.mutating), false);
    assert.equal(rpc.requests.filter(r => r.method === "thread/resume").length, 1);
  } finally { executor.close(); }
});

test("a changed VK destination during the last idle read cancels the write without repeating authorization", async () => {
  const rpc = new FakeRpc(); const executor = new AppServerTaskExecutor(rpc);
  let authorized = 0, current = true;
  const send = rpc.request.bind(rpc);
  rpc.request = async (method, params, options) => {
    const response = await send(method, params, options);
    if (method === "thread/read" && authorized) current = false;
    return response;
  };
  try {
    await assert.rejects(executor.submitWithReceipt({ ...request(), beforeSend: async () => {
      authorized++;
      return () => { if (!current) throw new ActionRejectedError("changed destination"); };
    } }), /changed destination/u);
    assert.equal(authorized, 1);
    assert.equal(rpc.requests.some(r => r.options.mutating), false);
  } finally { executor.close(); }
});

test("a native start, completion or disconnect during VK authorization cannot dispatch a stale start or steer", async () => {
  for (const change of ["start", "complete", "disconnect", "replace"] as const) {
    const rpc = new FakeRpc(); const executor = new AppServerTaskExecutor(rpc);
    if (change !== "start") rpc.activeTurnId = "initial";
    try {
      await assert.rejects(executor.submitWithReceipt(request(async () => {
        if (change === "disconnect") return rpc.disconnect();
        const complete = change === "complete";
        rpc.activeTurnId = complete ? null : "manual";
        rpc.emit({ method: complete ? "turn/completed" : "turn/started",
          params: { threadId: task.threadId, turn: { id: complete ? "initial" : "manual" } } });
      })), ActionRejectedError, change);
      assert.equal(rpc.requests.filter(item => item.options.mutating).length, 0, change);
      assert.equal(executor.executionSnapshot(task).activeTurnId, change === "disconnect" ? null : rpc.activeTurnId);
    } finally { executor.close(); }
  }
});

test("the first native resume cannot hide a concurrent manual turn from VK", async () => {
  const rpc = new FakeRpc(); const executor = new AppServerTaskExecutor(rpc);
  const send = rpc.request.bind(rpc);
  rpc.request = async (method, params, options) => {
    const response = await send(method, params, options);
    if (method === "thread/resume") {
      rpc.activeTurnId = "manual";
      rpc.emit({ method: "turn/started", params: { threadId: task.threadId, turn: { id: "manual" } } });
    }
    return response;
  };
  try {
    const [receipt, stream] = await Promise.all([executor.submitWithReceipt(request()), executor.resumeForStream(task)]);
    assert.deepEqual(receipt, { mode: "steer", turnId: "manual" });
    executor.acceptResumedTask(task, stream);
    assert.equal(executor.executionSnapshot(task).activeTurnId, "manual");
    assert.deepEqual(rpc.requests.map(item => item.method), ["thread/resume", "turn/steer"]);
  } finally { executor.close(); }
});

test("conflicting turn IDs during the initial resume never authorize a speculative steer or start", async () => {
  const rpc = new FakeRpc(); const executor = new AppServerTaskExecutor(rpc);
  rpc.activeTurnId = "snapshot";
  const send = rpc.request.bind(rpc);
  rpc.request = async (method, params, options) => {
    const response = await send(method, params, options);
    if (method === "thread/resume")
      rpc.emit({ method: "turn/started", params: { threadId: task.threadId, turn: { id: "another" } } });
    return response;
  };
  try {
    await assert.rejects(executor.submitWithReceipt(request()), ActionRejectedError);
    assert.equal(rpc.requests.filter(r => r.options.mutating).length, 0);
    assert.equal(executor.executionSnapshot(task).activeTurnId, null);
  } finally { executor.close(); }
});

test("a manual turn completed during a first resume requires a fresh state before starting", async () => {
  const rpc = new FakeRpc(); const executor = new AppServerTaskExecutor(rpc);
  const send = rpc.request.bind(rpc);
  rpc.request = async (method, params, options) => {
    const response = await send(method, params, options);
    if (method === "thread/resume") {
      const params = { threadId: task.threadId, turn: { id: "manual" } };
      rpc.emit({ method: "turn/started", params });
      rpc.emit({ method: "turn/completed", params });
    }
    return response;
  };
  try {
    await assert.rejects(executor.submitWithReceipt(request()), ActionRejectedError);
    assert.equal(rpc.requests.filter(r => r.options.mutating).length, 0);
    assert.deepEqual(await executor.submitWithReceipt({ ...request(), operationId: "fresh" }),
      { mode: "start", turnId: "started-turn" });
    assert.deepEqual(rpc.requests.map(r => r.method), ["thread/resume", "thread/read", "thread/turns/list", "turn/start"]);
  } finally { executor.close(); }
});

test("an observer publishing an old snapshot cannot overwrite newer native events", async () => {
  for (const warm of [false, true]) {
    const rpc = new FakeRpc(); const executor = new AppServerTaskExecutor(rpc);
    try {
      if (warm) await executor.ensureOpen(task);
      const snapshot = await executor.resumeForStream(task);
      rpc.activeTurnId = "manual";
      rpc.emit({ method: "turn/started", params: { threadId: task.threadId, turn: { id: "manual" } } });
      executor.acceptResumedTask(task, snapshot);
      assert.equal(executor.executionSnapshot(task).activeTurnId, "manual");
      assert.deepEqual(await executor.submitWithReceipt(request()), { mode: "steer", turnId: "manual" });
      assert.equal(rpc.requests.filter(r => r.method === "thread/resume").length, 1);
    } finally { executor.close(); }
  }
});

test("late native resume after disconnect or close cannot re-establish a writer", async () => {
  for (const disconnect of [false, true]) {
    const rpc = new FakeRpc(); const executor = new AppServerTaskExecutor(rpc);
    const send = rpc.request.bind(rpc);
    rpc.request = async (method, params, options) => {
      const response = await send(method, params, options);
      if (method === "thread/resume") {
        if (disconnect) rpc.disconnect();
        else rpc.emit({ method: "thread/closed", params: { threadId: task.threadId } });
      }
      return response;
    };
    try {
      await assert.rejects(executor.submitWithReceipt(request()), TaskNotOpenError);
      assert.equal(rpc.requests.filter(r => r.options.mutating).length, 0);
      assert.equal(executor.executionSnapshot(task).blocked, false);
      rpc.request = send;
      assert.equal((await executor.submitWithReceipt(request())).mode, "start");
      assert.equal(rpc.requests.filter(r => r.method === "thread/resume").length, 2);
    } finally { executor.close(); }
  }
});

test("a manual turn that arrives before the wire write cancels the stale VK command", async () => {
  const rpc = new FakeRpc(); const executor = new AppServerTaskExecutor(rpc);
  const send = rpc.request.bind(rpc);
  rpc.request = async (method, params, options) => {
    if (method === "turn/start") {
      rpc.activeTurnId = "manual";
      rpc.emit({ method: "turn/started", params: { threadId: task.threadId, turn: { id: "manual" } } });
      options?.assertBeforeWrite?.();
    }
    return send(method, params, options);
  };
  try {
    await assert.rejects(executor.submitWithReceipt(request()), ActionRejectedError);
    assert.equal(rpc.requests.filter(item => item.options.mutating).length, 0);
    assert.deepEqual(await executor.submitWithReceipt({ ...request(), operationId: "fresh" }),
      { mode: "steer", turnId: "manual" });
  } finally { executor.close(); }
});

test("a cached idle profile reads the current native turn before choosing start or steer", async () => {
  for (const shape of ["active", "unknown", "event", "uncertain-release"] as const) {
    const rpc = new FakeRpc(); const executor = new AppServerTaskExecutor(rpc);
    try {
      await executor.ensureOpen(task);
      if (shape === "uncertain-release") executor.release(task, Promise.reject(new Error("lost unsubscribe")));
      rpc.activeTurnId = "manual";
      rpc.runtimeStatus = shape === "event" ? "idle" : "active";
      const send = rpc.request.bind(rpc);
      rpc.request = async (method, params, options) => {
        if (method === "thread/read" && shape === "event")
          rpc.emit({ method: "turn/started", params: { threadId: task.threadId, turn: { id: "manual" } } });
        if (method === "thread/turns/list") return { data: shape === "unknown" ?
          [{ id: "last", status: "completed" }, { id: "old", status: "inProgress" }] :
          [{ id: "manual", status: "inProgress" }] };
        return send(method, params, options);
      };
      if (shape === "unknown") await assert.rejects(executor.submitWithReceipt(request()), ActionRejectedError);
      else assert.deepEqual(await executor.submitWithReceipt(request()), { mode: "steer", turnId: "manual" });
      assert.deepEqual(rpc.requests.filter(item => item.options.mutating).map(item => [item.method, item.params.expectedTurnId]),
        shape === "unknown" ? [] : [["turn/steer", "manual"]]);
      assert.equal(rpc.requests.filter(item => item.method === "thread/resume").length, 1);
    } finally { executor.close(); }
  }
});

test("a repeated observer snapshot does not revoke unchanged prompt authority", async () => {
  const rpc = new FakeRpc(); const executor = new AppServerTaskExecutor(rpc);
  try {
    const result = await executor.submitWithReceipt(request(async () => {
      executor.acceptResumedTask(task, { thread: { id: task.threadId, status: { type: "idle" } },
        initialTurnsPage: { data: [] }, model: "model-a", reasoningEffort: "high" });
    }));
    assert.deepEqual(result, { mode: "start", turnId: "started-turn" });
  } finally { executor.close(); }
});

test("a settings event cannot turn an in-flight active read into permission to start", async () => {
  for (const boundary of ["thread/read", "thread/turns/list"]) {
    const rpc = new FakeRpc(); const executor = new AppServerTaskExecutor(rpc);
    try {
      await executor.ensureOpen(task);
      rpc.runtimeStatus = "active";
      const send = rpc.request.bind(rpc);
      rpc.request = async (method, params, options) => {
        if (method === boundary) rpc.emit({ method: "thread/settings/updated",
          params: { threadId: task.threadId, threadSettings: { model: "model-b" } } });
        return send(method, params, options);
      };
      await assert.rejects(executor.submitWithReceipt(request()), ActionRejectedError);
      assert.equal(rpc.requests.filter(item => item.options.mutating).length, 0);
    } finally { executor.close(); }
  }
});

test("completion before a start ACK cannot turn the next request into a steer to a finished turn", async () => {
  for (const event of ["current", "other-turn", "other-thread"]) {
    const rpc = new FakeRpc(); const executor = new AppServerTaskExecutor(rpc);
    const send = rpc.request.bind(rpc);
    rpc.request = async (method, params, options) => {
      const result = await send(method, params, options);
      if (method === "turn/start" && params?.clientUserMessageId === "operation-1") {
        if (event === "current") rpc.activeTurnId = null;
        rpc.emit({ method: "turn/completed", params: { threadId: event === "other-thread" ? "elsewhere" : task.threadId,
          turn: { id: event === "other-turn" ? "older" : "started-turn", status: "completed" } } });
      }
      return result;
    };
    try {
      assert.deepEqual(await executor.submitWithReceipt(request()), { mode: "start", turnId: "started-turn" });
      assert.equal(executor.executionSnapshot(task).activeTurnId, event === "current" ? null : "started-turn");
      const next = await executor.submitWithReceipt({ ...request(), operationId: "other" });
      assert.equal(next.mode, event === "current" ? "start" : "steer");
      assert.deepEqual(rpc.requests.filter(r => r.options.mutating).map(r => r.params.clientUserMessageId),
        ["operation-1", "other"]);
    } finally { executor.close(); }
  }
});

test("an acknowledged start cannot restore a stale turn after a disconnect or a newer manual start", async () => {
  for (const disconnect of [true, false]) {
    const rpc = new FakeRpc(); const executor = new AppServerTaskExecutor(rpc);
    const send = rpc.request.bind(rpc);
    rpc.request = async (method, params, options) => {
      const result = await send(method, params, options);
      if (method === "turn/start") {
        if (disconnect) rpc.disconnect();
        else rpc.emit({ method: "turn/started", params: { threadId: task.threadId, turn: { id: "manual" } } });
      }
      return result;
    };
    try {
      assert.deepEqual(await executor.submitWithReceipt(request()), { mode: "start", turnId: "started-turn" });
      assert.equal(executor.executionSnapshot(task).activeTurnId, disconnect ? null : "manual");
    } finally { executor.close(); }
  }
});

test("a paired submission stays on its generation and tolerates duplicate live notifications", async () => {
  let generation = 3;
  const rpc = Object.assign(new FakeRpc(), { currentInitializedSession: () => ({ generation, initializeResult: {} }) });
  rpc.activeTurnId = "manual";
  const executor = new AppServerTaskExecutor(rpc);
  try {
    await assert.rejects(executor.submitWithReceipt(request(async () => { generation++; })), ActionRejectedError);
    assert.equal(rpc.requests.filter(item => item.options.mutating).length, 0);
    rpc.disconnect();
    const result = await executor.submitWithReceipt(request(async () => {
      rpc.emit({ method: "turn/started", params: { threadId: task.threadId, turn: { id: "manual" } } });
      rpc.emit({ method: "thread/settings/updated", params: { threadId: task.threadId,
        threadSettings: { model: "model-a", effort: "high" } } });
    }));
    assert.deepEqual(result, { mode: "steer", turnId: "manual" });
    assert.deepEqual(rpc.requests.filter(item => item.options.mutating).map(item => item.options.expectedGeneration), [4]);
  } finally { executor.close(); }
});

test("an unavailable owner before dispatch is a retryable route failure, not an uncertain mutation", async () => {
  const rpc = new FakeRpc(); const executor = new AppServerTaskExecutor(rpc);
  try {
    rpc.fail = new AppServerUnavailableError("resume timed out"); rpc.failMethod = "thread/resume";
    await assert.rejects(executor.submitWithReceipt(request()), TaskNotOpenError);
    assert.equal(rpc.requests.some(item => item.method === "turn/start" || item.method === "turn/steer"), false);
  } finally { executor.close(); }
});

test("native queue receipts must identify the same submission without retrying unknown outcomes", async () => {
  for (const clientUserMessageId of [undefined, null, "another-operation", 1]) {
    const rpc = new FakeRpc(); const executor = new AppServerTaskExecutor(rpc);
    rpc.queueReceipt = { queuedSubmission: { id: "queue-1", clientUserMessageId } };
    try {
      await assert.rejects(executor.queue(request()), UncertainActionError);
      assert.equal(rpc.requests.filter(item => item.method === "thread/queue/add").length, 1);
      assert.equal(rpc.requests.some(item => item.method === "turn/start" || item.method === "turn/steer"), false);
    } finally { executor.close(); }
  }
});

test("App Server executor uses native interrupt, queue and settings APIs", async () => {
  const rpc = new FakeRpc(); rpc.activeTurnId = "active-turn"; const executor = new AppServerTaskExecutor(rpc);
  try {
    await executor.interrupt(task);
    assert.deepEqual(rpc.requests.find(item => item.method === "turn/interrupt")?.params, { threadId: "task", turnId: "active-turn" });
    assert.equal(await executor.queue(request()), "queue-1");
    await executor.selectModel(task, "model-b", "xhigh");
    assert.deepEqual(rpc.requests.find(item => item.method === "thread/settings/update")?.params,
      { threadId: "task", model: "model-b", effort: "xhigh" });
    for (const method of ["turn/interrupt", "thread/queue/add", "thread/settings/update"]) {
      assert.equal(rpc.requests.find(item => item.method === method)?.options.mutating, true);
    }
  } finally { executor.close(); }
});

test("model selection retries one confirmed transient rejection but never an uncertain write", async () => {
  const rpc = new FakeRpc(); const executor = new AppServerTaskExecutor(rpc);
  try {
    rpc.modelUpdatePlan = [new AppServerRejectedError(-32000)];
    await executor.selectModel(task, "gpt-6-astra", "high");
    assert.equal(rpc.requests.filter(item => item.method === "thread/settings/update").length, 2);
    assert.equal((await executor.inspectLoadedTask(task))?.nextModel, "gpt-6-astra");

    rpc.modelUpdatePlan = [new AppServerUncertainError()];
    await assert.rejects(executor.selectModel(task, "gpt-6-astra", "xhigh"), UncertainActionError);
    assert.equal(rpc.requests.filter(item => item.method === "thread/settings/update").length, 3);
  } finally { executor.close(); }
});

test("model selection does not retry a malformed request or repeated rejection", async () => {
  for (const first of [new AppServerRejectedError(-32602), new AppServerRejectedError(-32000)]) {
    const rpc = new FakeRpc(); const executor = new AppServerTaskExecutor(rpc);
    try {
      rpc.modelUpdatePlan = [first, new AppServerRejectedError(-32000)];
      await assert.rejects(executor.selectModel(task, "gpt-6-astra", "high"), ActionRejectedError);
      assert.equal(rpc.requests.filter(item => item.method === "thread/settings/update").length,
        first.code === -32602 ? 1 : 2);
    } finally { executor.close(); }
  }
});

test("App Server interrupt confirms a stopped turn after a rejected or lost reply", async () => {
  for (const outcome of ["reject-stopped", "uncertain-stopped"] as const) {
    const rpc = new FakeRpc(); rpc.activeTurnId = "started-turn"; rpc.interruptPlan = [outcome];
    const executor = new AppServerTaskExecutor(rpc);
    try {
      await executor.interrupt(task);
      assert.equal(rpc.requests.filter(item => item.method === "turn/interrupt").length, 1);
    } finally { executor.close(); }
  }
});

test("App Server interrupt retries only an explicitly rejected immutable running turn", async () => {
  const rpc = new FakeRpc(); rpc.activeTurnId = "started-turn"; rpc.interruptPlan = ["reject-running", "success"];
  const executor = new AppServerTaskExecutor(rpc);
  try {
    await executor.interrupt(task);
    const requests = rpc.requests.filter(item => item.method === "turn/interrupt");
    assert.equal(requests.length, 2);
    assert.deepEqual(requests.map(item => item.params.turnId), ["started-turn", "started-turn"]);
  } finally { executor.close(); }
});

test("App Server interrupt checks the destination at RPC write and on an explicit retry", async () => {
  for (const loseOnWrite of [1, 2]) {
    const rpc = new FakeRpc(); rpc.activeTurnId = "started-turn"; rpc.interruptPlan = ["reject-running", "success"];
    const original = rpc.request.bind(rpc);
    let attempts = 0, current = true;
    rpc.request = async (method, params, options) => {
      if (method === "turn/interrupt") {
        if (++attempts === loseOnWrite) current = false;
        options?.assertBeforeWrite?.();
      }
      return original(method, params, options);
    };
    const executor = new AppServerTaskExecutor(rpc);
    try {
      await assert.rejects(executor.interrupt(task, () => {
        if (!current) throw new ActionRejectedError("stale stop");
      }), /stale stop/u);
      assert.equal(rpc.requests.filter(item => item.method === "turn/interrupt").length, loseOnWrite - 1);
      assert.equal(rpc.activeTurnId, "started-turn");
    } finally { executor.close(); }
  }
});

test("App Server interrupt refuses to write through a replaced transport", async () => {
  const rpc = new FakeRpc(); rpc.activeTurnId = "started-turn";
  let generation = 4;
  Object.assign(rpc, { currentInitializedSession: () => ({ generation, initializeResult: {} }) });
  const original = rpc.request.bind(rpc);
  rpc.request = async (method, params, options) => {
    if (method === "turn/interrupt") {
      assert.equal(options?.expectedGeneration, 4);
      generation++;
      options?.assertBeforeWrite?.();
    }
    return original(method, params, options);
  };
  const executor = new AppServerTaskExecutor(rpc);
  try {
    await assert.rejects(executor.interrupt(task), /Подключение Codex изменилось/u);
    assert.equal(generation, 5);
    assert.equal(rpc.requests.some(item => item.method === "turn/interrupt"), false);
  } finally { executor.close(); }
});

test("App Server queue rechecks access and the resumed transport immediately before writing", async () => {
  for (const loss of ["route", "generation", "none"]) {
    const rpc = new FakeRpc();
    let current = true, generation = 2;
    Object.assign(rpc, { currentInitializedSession: () => ({ generation, initializeResult: {} }) });
    const original = rpc.request.bind(rpc);
    rpc.request = async (method, params, options) => {
      if (method === "thread/queue/add") {
        if (loss === "route") current = false;
        if (loss === "generation") generation++;
        options?.assertBeforeWrite?.();
      }
      return original(method, params, options);
    };
    const executor = new AppServerTaskExecutor(rpc);
    try {
      const queued = executor.queue({ ...request(), beforeSend: async () => () => {
        if (!current) throw new ActionRejectedError("stale route");
      } });
      if (loss === "none") assert.equal(await queued, "queue-1");
      else await assert.rejects(queued, loss === "route" ? /stale route/u : /Подключение Codex изменилось/u);
      const writes = rpc.requests.filter(item => item.method === "thread/queue/add");
      assert.equal(writes.length, loss === "none" ? 1 : 0);
      if (writes.length) assert.equal(writes[0]?.options.expectedGeneration, 2);
    } finally { executor.close(); }
  }
});

test("App Server interrupt never repeats a possible post-submit error", async () => {
  for (const code of [-32603, null, "unknown", "-32600"]) {
    const rpc = new FakeRpc(); rpc.activeTurnId = "started-turn";
    rpc.failMethod = "turn/interrupt";
    rpc.fail = new AppServerRejectedError(code);
    const executor = new AppServerTaskExecutor(rpc);
    try {
      await assert.rejects(executor.interrupt(task), UncertainActionError);
      assert.equal(rpc.requests.filter(item => item.method === "turn/interrupt").length, 1);
      assert.equal(rpc.activeTurnId, "started-turn");
    } finally { executor.close(); }
  }
});

test("App Server interrupt never retries an uncertain running turn", async () => {
  const rpc = new FakeRpc(); rpc.activeTurnId = "started-turn"; rpc.interruptPlan = ["uncertain-running"];
  const executor = new AppServerTaskExecutor(rpc);
  try {
    await assert.rejects(executor.interrupt(task), UncertainActionError);
    assert.equal(rpc.requests.filter(item => item.method === "turn/interrupt").length, 1);
  } finally { executor.close(); }
});

test("App Server interrupt reports a known refusal when the same turn stays active", async () => {
  const rpc = new FakeRpc(); rpc.activeTurnId = "started-turn"; rpc.interruptPlan = ["reject-running", "reject-running"];
  const executor = new AppServerTaskExecutor(rpc);
  try {
    await assert.rejects(executor.interrupt(task), /всё ещё выполняется/u);
    assert.equal(rpc.requests.filter(item => item.method === "turn/interrupt").length, 2);
  } finally { executor.close(); }
});

test("App Server executor keeps metadata and goals on its native owner connection", async () => {
  const rpc = new FakeRpc(); const executor = new AppServerTaskExecutor(rpc);
  try {
    assert.deepEqual(await executor.renameTask(task, "Renamed"), { liveTitleUpdated: true });
    await executor.assignProject(task, "raw-project");
    assert.equal((await executor.getGoal(task)), null);
    const goal = await executor.setGoal(task, { objective: "Ship safely", tokenBudget: 2_000, status: "paused" });
    assert.equal(goal.objective, "Ship safely"); assert.equal(goal.tokenBudget, 2_000);
    assert.equal(await executor.clearGoal(task), true);
    assert.equal(await executor.getGoal(task), null);
    for (const method of ["thread/name/set", "thread/metadata/update", "thread/goal/set", "thread/goal/clear"]) {
      assert.equal(rpc.requests.filter(item => item.method === method).length, 1);
      assert.equal(rpc.requests.find(item => item.method === method)?.options.mutating, true);
    }
  } finally { executor.close(); }
});

test("owner metadata reconciles lost acknowledgments without repeating mutations", async () => {
  const rpc = new FakeRpc(); const executor = new AppServerTaskExecutor(rpc);
  try {
    rpc.failAfterMethod = "thread/name/set";
    assert.deepEqual(await executor.renameTask(task, "Recovered"), { liveTitleUpdated: true });
    rpc.failAfterMethod = "thread/metadata/update";
    await executor.assignProject(task, "project-after-timeout");
    rpc.failAfterMethod = "thread/goal/set";
    assert.equal((await executor.setGoal(task, { objective: "Recovered goal", status: "paused" })).objective, "Recovered goal");
    rpc.failAfterMethod = "thread/goal/clear";
    assert.equal(await executor.clearGoal(task), true);
    for (const method of ["thread/name/set", "thread/metadata/update", "thread/goal/set", "thread/goal/clear"]) {
      assert.equal(rpc.requests.filter(item => item.method === method).length, 1);
    }
  } finally { executor.close(); }
});

test("App Server executor exposes a native structured question and returns one complete response", async () => {
  const rpc = new FakeRpc(); const executor = new AppServerTaskExecutor(rpc);
  try {
    const response = rpc.ask({ method: "item/tool/requestUserInput", params: {
      threadId: "task", turnId: "turn", itemId: "question-item", isBlocking: true,
      questions: [{ id: "choice", question: "Choose", isSecret: false,
        options: [{ label: "Alpha", description: "First" }, { label: "Beta", description: "Second" }] }],
    } });
    await new Promise(resolve => setImmediate(resolve));
    const [question] = await executor.pendingQuestions(task);
    assert.equal(question?.kind, "blocking");
    assert.deepEqual(question?.questions[0]?.options.map(option => option.label), ["Alpha", "Beta"]);
    await executor.answerQuestions(task, question!, { choice: "Beta" }, "answer-operation", async () => {});
    assert.deepEqual(await response, { answers: { choice: { answers: ["Beta"] } } });
    assert.deepEqual(await executor.pendingQuestions(task), []);
  } finally { executor.close(); }
});

test("releasing an observation preserves a pending native question until it is answered once", async () => {
  const rpc = new FakeRpc(); const executor = new AppServerTaskExecutor(rpc);
  const response = rpc.ask({ method: "item/tool/requestUserInput", params: {
    threadId: task.threadId, turnId: "turn", itemId: "question-item", isBlocking: true,
    questions: [{ id: "choice", question: "Choose", options: [{ label: "Alpha" }, { label: "Beta" }] }],
  } });
  void response.catch(() => {});
  try {
    const [question] = await executor.pendingQuestions(task);
    assert.ok(question);
    executor.release(task, Promise.resolve());
    await executor.resumeForStream(task); // Also waits for the release acknowledgment.
    assert.deepEqual(await executor.pendingQuestions(task), [question], "unsubscribing did not unload the native question");
    await executor.answerQuestions(task, question, { choice: "Beta" }, "answer-after-release", async () => {});
    assert.deepEqual(await response, { answers: { choice: { answers: ["Beta"] } } });
    await assert.rejects(executor.answerQuestions(task, question, { choice: "Alpha" }, "duplicate-answer", async () => {}), ActionRejectedError);
  } finally { executor.close(); }
});

test("answer preparation cannot erase a replacement native question", async () => {
  const rpc = new FakeRpc(); const executor = new AppServerTaskExecutor(rpc);
  const ask = (itemId: string) => rpc.ask({ method: "item/tool/requestUserInput", params: {
    threadId: task.threadId, turnId: "turn", itemId, isBlocking: true,
    questions: [{ id: "choice", question: `Choose for ${itemId}`, options: [{ label: "Alpha" }, { label: "Beta" }] }],
  } });
  const oldResponse = ask("old-item");
  const oldResult = oldResponse.then(value => ({ value }), error => ({ error }));
  let newResponse: Promise<JsonObject> | null = null;
  try {
    const [oldQuestion] = await executor.pendingQuestions(task);
    assert.ok(oldQuestion);
    await assert.rejects(executor.answerQuestions(task, oldQuestion, { choice: "Alpha" }, "stale-answer", async () => {
      newResponse = ask("new-item");
      void newResponse.catch(() => {});
    }), ActionRejectedError);
    const oldOutcome = await oldResult;
    assert.ok("error" in oldOutcome && oldOutcome.error instanceof Error);
    const [replacement] = await executor.pendingQuestions(task);
    assert.ok(replacement);
    assert.notEqual(replacement.fingerprint, oldQuestion.fingerprint);
    await executor.answerQuestions(task, replacement, { choice: "Beta" }, "fresh-answer", async () => {});
    assert.deepEqual(await newResponse, { answers: { choice: { answers: ["Beta"] } } });
  } finally { executor.close(); }
});

test("a throwing question observer cannot reject the native request or stop other observers", async () => {
  const rpc = new FakeRpc(); const executor = new AppServerTaskExecutor(rpc);
  const observed: string[] = [];
  executor.onQuestionsChanged(() => { throw new Error("display failed"); });
  executor.onQuestionsChanged(threadId => observed.push(threadId));
  const response = rpc.ask({ method: "item/tool/requestUserInput", params: {
    threadId: task.threadId, turnId: "turn", itemId: "question-item",
    questions: [{ id: "choice", question: "Choose", options: [{ label: "Alpha" }] }],
  } });
  void response.catch(() => {});
  try {
    const [question] = await executor.pendingQuestions(task);
    assert.ok(question);
    await executor.answerQuestions(task, question, { choice: "Alpha" }, "answer-with-faulty-observer", async () => {});
    assert.deepEqual(await response, { answers: { choice: { answers: ["Alpha"] } } });
    assert.deepEqual(observed, [task.threadId, task.threadId]);
  } finally { executor.close(); }
});

test("confirmed native thread close rejects and removes its pending question", async () => {
  const rpc = new FakeRpc(); const executor = new AppServerTaskExecutor(rpc);
  const response = rpc.ask({ method: "item/tool/requestUserInput", params: {
    threadId: task.threadId, turnId: "turn", itemId: "question-item",
    questions: [{ id: "choice", question: "Choose", options: [{ label: "Alpha" }] }],
  } });
  const outcome = response.then(value => ({ value }), error => ({ error }));
  try {
    const [question] = await executor.pendingQuestions(task);
    assert.ok(question);
    rpc.emit({ method: "thread/closed", params: { threadId: task.threadId } });
    assert.deepEqual(await executor.pendingQuestions(task), []);
    assert.deepEqual(executor.questionSnapshot(task.threadId), []);
    const result = await outcome;
    assert.ok("error" in result && result.error instanceof Error);
    await assert.rejects(executor.answerQuestions(task, question, { choice: "Alpha" }, "late-answer", async () => {}), ActionRejectedError);
  } finally { executor.close(); }
});

test("disconnect during answer preparation rejects the stale native answer", async () => {
  const rpc = new FakeRpc(); const executor = new AppServerTaskExecutor(rpc);
  const response = rpc.ask({ method: "item/tool/requestUserInput", params: {
    threadId: task.threadId, turnId: "turn", itemId: "question-item",
    questions: [{ id: "choice", question: "Choose", options: [{ label: "Alpha" }] }],
  } });
  const outcome = response.then(value => ({ value }), error => ({ error }));
  try {
    const [question] = await executor.pendingQuestions(task);
    assert.ok(question);
    await assert.rejects(executor.answerQuestions(task, question, { choice: "Alpha" }, "answer-before-disconnect", async () => {
      rpc.disconnect();
    }), ActionRejectedError);
    assert.deepEqual(await executor.pendingQuestions(task), []);
    const result = await outcome;
    assert.ok("error" in result && result.error instanceof Error);
  } finally { executor.close(); }
});

test("App Server executor never hides an uncertain mutation behind a retry", async () => {
  const rpc = new FakeRpc(); const executor = new AppServerTaskExecutor(rpc);
  try {
    rpc.fail = new AppServerUncertainError(); rpc.failMethod = "turn/start";
    await assert.rejects(executor.submitWithReceipt(request()), UncertainActionError);
    assert.equal(rpc.requests.filter(item => item.method === "turn/start").length, 1);
  } finally { executor.close(); }
});

test("App Server executor archives an idle tree once and gates concurrent mutations", async () => {
  const rpc = new FakeRpc(); const executor = new AppServerTaskExecutor(rpc);
  try {
    await executor.archiveIdle(task);
    const archive = rpc.requests.filter(item => item.method === "thread/archive");
    assert.equal(archive.length, 1); assert.equal(archive[0]?.options.mutating, true);
    assert.equal(await executor.archiveRetryReady(task), true);
  } finally { executor.close(); }
});

test("archive checks an unloaded descendant's terminal turn without resuming it", async () => {
  const rpc = new FakeRpc(); const executor = new AppServerTaskExecutor(rpc);
  rpc.descendants = ["finished-child"]; rpc.unloadedDescendantStatus = "failed";
  try {
    await executor.archiveIdle(task);
    assert.equal(rpc.requests.filter(item => item.method === "thread/archive").length, 1);
    assert.equal(rpc.requests.filter(item => item.method === "thread/resume" && item.params.threadId === "finished-child").length, 0);
    assert.equal(rpc.requests.filter(item => item.method === "thread/turns/list" && item.params.threadId === "finished-child").length, 1);
  } finally { executor.close(); }
});

test("archive rejects an unloaded descendant with an active last turn", async () => {
  const rpc = new FakeRpc(); const executor = new AppServerTaskExecutor(rpc);
  rpc.descendants = ["running-child"]; rpc.unloadedDescendantStatus = "inProgress";
  try {
    await assert.rejects(executor.archiveIdle(task), /дочерние задачи должны быть завершены/u);
    assert.equal(rpc.requests.filter(item => item.method === "thread/archive").length, 0);
    assert.equal(rpc.requests.filter(item => item.method === "thread/resume" && item.params.threadId === "running-child").length, 0);
  } finally { executor.close(); }
});

test("archive accepts an old unloaded child with no turns but waits for a newly spawned child", async () => {
  const rpc = new FakeRpc(); const executor = new AppServerTaskExecutor(rpc);
  rpc.descendants = ["empty-child"]; rpc.unloadedDescendantStatus = "empty";
  try {
    rpc.emptyDescendantUpdatedAt = Math.floor(Date.now() / 1000);
    await assert.rejects(executor.archiveIdle(task), /дочерние задачи должны быть завершены/u);
    assert.equal(rpc.requests.filter(item => item.method === "thread/archive").length, 0);
    rpc.emptyDescendantUpdatedAt -= 600;
    await executor.archiveIdle(task);
    assert.equal(rpc.requests.filter(item => item.method === "thread/archive").length, 1);
  } finally { executor.close(); }
});

test("App Server executor preserves an uncertain archive gate and never retries it", async () => {
  const rpc = new FakeRpc(); const executor = new AppServerTaskExecutor(rpc);
  try {
    rpc.fail = new AppServerUncertainError(); rpc.failMethod = "thread/archive";
    await assert.rejects(executor.archiveIdle(task), UncertainActionError);
    await assert.rejects(executor.submitWithReceipt(request()), /архивируется/u);
    await assert.rejects(executor.archiveIdle(task), /архивируется/u);
    assert.equal(rpc.requests.filter(item => item.method === "thread/archive").length, 1);
    rpc.emit({ method: "thread/archived", params: { threadId: task.threadId } });
    assert.equal(await executor.archiveRetryReady(task), true);
  } finally { executor.close(); }
});
