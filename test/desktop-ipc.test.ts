import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { Duplex, PassThrough } from "node:stream";
import test, { type TestContext } from "node:test";
import Database from "better-sqlite3";
import { appendFile, mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { parseTaskTitles, readTaskCatalog } from "../src/desktop/catalog.js";
import { MultiDesktopCatalog } from "../src/desktop/multi-catalog.js";
import { ActionRejectedError, DesktopRequestRejectedError, DesktopUnavailableError, TransferPageTooLargeError, TaskNotOpenError, UncertainActionError, TransferConflictError, ProjectAssignmentUnconfirmedError, type DesktopTask, type DesktopTaskCreator, type TransferTaskRequest } from "../src/desktop/contracts.js";
import { ConnectedDesktopTasks, submissionMode } from "../src/desktop/desktop-tasks.js";
import { CompanionRoutes } from "../src/desktop/companion.js";
import { bindingSource, controlBindingSource, openBindingReader } from "../src/desktop/companion-bindings.js";

test("transfer project assignment uses the native source namespace, not display inference", async () => {
  const sourceTask = { hostId: "local", threadId: "scoped-project-task", sourceId: "work" };
  let nativeId: string | null = null;
  const expected = JSON.stringify(["work", "native-project"]);
  const adapter = new ConnectedDesktopTasks({ listTasks: async () => [],
    listProjects: async sourceId => {
      assert.equal(sourceId, "work");
      return [{ id: expected, title: "Project", workspace: "/workspace" }];
    } }, undefined, { rename: async () => {}, archive: async () => {}, markdown: async () => "",
      assignProject: async () => {}, read: async () => ({ title: "Task", projectId: nativeId }) });
  assert.equal(await adapter.transferProjectId(sourceTask), null);
  nativeId = "native-project";
  assert.equal(await adapter.transferProjectId(sourceTask), expected);
  nativeId = "unavailable-project";
  await assert.rejects(adapter.transferProjectId(sourceTask), /не найден/iu);
});

test("native project assignment acknowledgement is not rejected by display inference", async () => {
  const target = { hostId: "local", threadId: "native-project-target", title: "Target",
    workspace: "/workspace", updatedAt: 1, projectId: "inferred-display-project" };
  let native: string | null = null;
  const adapter = new ConnectedDesktopTasks({ listTasks: async () => [target], listProjects: async () => [],
    resolveProject: async () => { throw new Error("No explicit project requested"); } }, undefined,
    { rename: async () => {}, archive: async () => {}, markdown: async () => "", assignProject: async () => {},
      read: async () => ({ title: target.title, projectId: native }) });
  await adapter.moveTask(target, null);
  native = "unexpected-native-project";
  await assert.rejects(adapter.moveTask(target, null), /не подтверждено/iu);
});
import { withVkResponseFormat } from "../src/core/task-input.js";
import { taskKey } from "../src/core/codex-tasks.js";
import { AppServerTaskCreator } from "../src/desktop/app-server-creator.js";

test("unavailable selected task source fails closed even when another source has the same thread ID", async () => {
  const selected = { hostId: "local", threadId: "019cf2c2-0000-7000-8000-000000000000" };
  let clients = 0;
  const combined = new MultiDesktopCatalog(["D:/fixture/primary", "D:/fixture/secondary"], home => ({
    listTasks: async () => home.endsWith("primary") ? [] : [{ ...selected, title: "Secondary copy", workspace: "/fixture", updatedAt: 1 }],
    listProjects: async () => [], listModels: async () => [],
    listSnapshot: async () => home.endsWith("primary")
      ? { tasks: { status: "rejected", reason: new DesktopUnavailableError("primary unavailable") }, projects: { status: "fulfilled", value: [] } }
      : { tasks: { status: "fulfilled", value: [{ ...selected, title: "Secondary copy", workspace: "/fixture", updatedAt: 1 }] }, projects: { status: "fulfilled", value: [] } },
  }));
  const desktop = new ConnectedDesktopTasks(combined, () => { clients++; return new DesktopIpcClient(); });
  const request = { operationId: "selected-source-submit", task: selected, text: "Continue" };
  await assert.rejects(desktop.submitWithReceipt(request), DesktopUnavailableError);
  await assert.rejects(desktop.submitConnectedWithReceipt({ ...request, operationId: "selected-source-connected" }), DesktopUnavailableError);
  await assert.rejects(desktop.editLastUserTurn({ task: selected, operationId: "selected-source-edit", expectedOperationId: "old-operation", expectedTurnId: "old-turn", text: "Corrected" }),
    error => error instanceof ActionRejectedError && /только в VK/u.test(error.message));
  assert.equal(clients, 0);
});

test("task lookup keeps true absence distinct and does not fall back from an unavailable secondary source", async () => {
  const id = "019cf2c2-0000-7000-8000-000000000000";
  const catalog = (primaryTasks: readonly DesktopTask[], secondaryFails: boolean) => new MultiDesktopCatalog(["D:/fixture/primary", "D:/fixture/secondary"], home => ({
    listTasks: async () => home.endsWith("primary") ? primaryTasks : [],
    listProjects: async () => [], listModels: async () => [],
    listSnapshot: async () => home.endsWith("primary")
      ? { tasks: { status: "fulfilled", value: primaryTasks }, projects: { status: "fulfilled", value: [] } }
      : { tasks: secondaryFails
        ? { status: "rejected", reason: new DesktopUnavailableError("secondary unavailable") }
        : { status: "fulfilled", value: [] }, projects: { status: "fulfilled", value: [] } },
  }));
  const missingDesktop = new ConnectedDesktopTasks(catalog([], false));
  await assert.rejects(missingDesktop.submitWithReceipt({ operationId: "true-missing", task: { hostId: "local", threadId: id }, text: "Continue" }), ActionRejectedError);

  const primaryTask: DesktopTask = { hostId: "local", threadId: id, title: "Primary", workspace: "/fixture", updatedAt: 1 };
  const combined = catalog([primaryTask], true);
  const secondaryId = combined.listSources()[1]!.id;
  const secondaryRef = { hostId: "local", threadId: id, sourceId: secondaryId };
  const secondaryDesktop = new ConnectedDesktopTasks(combined);
  await assert.rejects(secondaryDesktop.submitWithReceipt({ operationId: "unavailable-secondary", task: secondaryRef, text: "Continue" }), DesktopUnavailableError);
});

test("source-qualified task lookup uses one catalog snapshot and tolerates project read failure", async () => {
  const id = "019cf2c2-0000-7000-8000-000000000000";
  const reads = new Map<string, { snapshots: number; taskLists: number }>();
  const combined = new MultiDesktopCatalog(["D:/fixture/primary", "D:/fixture/secondary"], home => {
    const counts = { snapshots: 0, taskLists: 0 }; reads.set(home, counts);
    const primary = home.endsWith("primary");
    const task: DesktopTask = { hostId: "local", threadId: id, title: primary ? "Primary copy" : "Secondary copy",
      workspace: primary ? "/primary" : "/secondary", updatedAt: 1, projectId: primary ? "primary-project" : "secondary-project" };
    return {
      listTasks: async () => { counts.taskLists++; return [task]; },
      listProjects: async () => [], listModels: async () => [],
      listSnapshot: async () => {
        counts.snapshots++;
        return {
          tasks: { status: "fulfilled", value: [task] },
          projects: primary
            ? { status: "fulfilled", value: [{ id: "primary-project", title: "Primary project", workspace: "/primary" }] }
            : { status: "rejected", reason: new DesktopUnavailableError("secondary project view unavailable") },
        };
      },
    };
  });
  const secondaryId = combined.listSources()[1]!.id;
  const primaryTask = await combined.findTask({ hostId: "local", threadId: id });
  assert.equal(primaryTask?.title, "Primary copy");
  assert.equal(primaryTask?.sourceId, undefined);
  assert.equal((await combined.findTask({ hostId: "local", threadId: id, sourceId: "" }))?.title, "Primary copy");

  const secondaryTask = await combined.findTask({ hostId: "local", threadId: id, sourceId: secondaryId });
  assert.equal(secondaryTask?.title, "Secondary copy");
  assert.equal(secondaryTask?.sourceId, secondaryId);
  assert.equal(secondaryTask?.sourceLabel, "secondary");
  assert.equal(secondaryTask?.projectId, JSON.stringify([secondaryId, "secondary-project"]));
  await assert.rejects(combined.findTask({ hostId: "local", threadId: id, sourceId: "unknown-source" }), DesktopUnavailableError);

  assert.equal(reads.get("D:/fixture/primary")?.snapshots, 4);
  assert.equal(reads.get("D:/fixture/secondary")?.snapshots, 4);
  assert.equal(reads.get("D:/fixture/primary")?.taskLists, 0);
  assert.equal(reads.get("D:/fixture/secondary")?.taskLists, 0);
});
import { AppServerTaskTransfer, readTransferContext, rolloutContainsThread, stageTransferRollout, TransferRpc, transferCompatibleRecord } from "../src/desktop/app-server-transfer.js";
import { completedHistoryDigest } from "../src/desktop/history-digest.js";
import { findAcceptedInputTurn, findRecentTerminalQueuedInputTurn, MutableQueuedInputTurnError, QueueHistoryReadError, readQueuedHistoryPage, scanTerminalQueuedInputTurn } from "../src/desktop/input-reconciliation.js";
import { DesktopIpcClient, encodeFrame, FrameDecoder, isObject, type IpcObject } from "../src/desktop/ipc-client.js";
import { ManagedNativeQueueRefusal } from "../src/desktop/managed-native-stock-queue-adapter.js";
import { projectSnapshot, summarizeTurnState } from "../src/desktop/projector.js";
import { RevisionedState } from "../src/desktop/state.js";
import { TaskSubscription } from "../src/desktop/subscription.js";
import { diagnosticScope, withDiagnosticSink, type DiagnosticRecord } from "../src/bridge/diagnostics.js";
import { RolloutTailer } from "../src/desktop/rollout-tailer.js";
import { RolloutTaskHistoryRecovery, type TaskHistoryRecovery } from "../src/desktop/history-recovery.js";
import { comparablePath } from "../src/desktop/paths.js";
import { observeTaskState } from "../src/desktop/task-observation.js";
import { pendingCodexQuestions, asyncQuestionReply, parseAsyncQuestionReply } from "../src/desktop/questions.js";
import { taskDetails } from "../src/desktop/details.js";
import { DesktopBridgeRuntime, type BridgeRuntimeAdapters } from "../src/bridge/runtime.js";
import { DesktopTaskStateTransport, TaskStateConnections, type TaskStateTransport } from "../src/desktop/state-transport.js";
import { BridgeStore } from "../src/bridge/store.js";
import { TaskMirror } from "../src/bridge/mirror.js";
import { captureRestartIntent, readRestartIntent } from "../src/desktop/restart-intent.js";
import { AppServerProfileOwner } from "../src/codex/app-server-profile-owner.js";
import { RoutedCodexTasks } from "../src/core/codex-task-router.js";
import type { Binding, BridgeChat, MessageHandle, TaskTransferRecord, View } from "../src/bridge/contracts.js";

const ref = { hostId: "local", threadId: "fixture-task" };
const questionRequest = { id: 42, method: "item/tool/requestUserInput", params: { threadId: "fixture-task", turnId: "fixture-turn", itemId: "call-question",
  questions: [{ id: "choice", question: "Which option?", options: [{ label: "Alpha", description: "First" }, { label: "Beta", description: "Second" }] }] } };
const state = (items: IpcObject[] = [], status = "inProgress"): IpcObject => ({ id: ref.threadId, hostId: ref.hostId, turns: [], turnHistory: { history: { entitiesByKey: {
  tail: { turnId: "fixture-turn", turnStartedAtMs: 100, status, items },
} } } });

test("turn summary preserves raw duplicate, timestamp, and runtime semantics", () => {
  const active = { status: "inProgress", turnStartedAtMs: 100 };
  const completed = { status: "completed", turnStartedAtMs: 200 };
  const makeState = (turns: unknown[], entitiesByKey: IpcObject = {}, runtimeStatus?: string): IpcObject => ({
    turns, turnHistory: { history: { entitiesByKey } },
    ...(runtimeStatus ? { threadRuntimeStatus: { type: runtimeStatus } } : {}),
  });
  assert.deepEqual(summarizeTurnState(makeState([])), { progress: "none", hasAnyTurn: false, hasTerminalTurn: false });
  assert.deepEqual(summarizeTurnState(makeState([null], { malformed: 42 })),
    { progress: "none", hasAnyTurn: true, hasTerminalTurn: false });
  assert.deepEqual(summarizeTurnState(makeState([completed])), { progress: "none", hasAnyTurn: true, hasTerminalTurn: true });
  assert.deepEqual(summarizeTurnState(makeState([active], { duplicate: active, terminal: completed }, "active")),
    { progress: "orphaned", hasAnyTurn: true, hasTerminalTurn: true });
  assert.deepEqual(summarizeTurnState(makeState([active], { terminal: { ...completed, turnStartedAtMs: "invalid" } }, "active")),
    { progress: "live", hasAnyTurn: true, hasTerminalTurn: true });
  assert.deepEqual(summarizeTurnState(makeState([{ ...active, turnStartedAtMs: "invalid" }], { terminal: completed }, "idle")),
    { progress: "ambiguous", hasAnyTurn: true, hasTerminalTurn: true });
  assert.deepEqual(summarizeTurnState(makeState([active], {}, "systemError")),
    { progress: "orphaned", hasAnyTurn: true, hasTerminalTurn: false });
  assert.deepEqual(summarizeTurnState(makeState([active], {}, "idle")),
    { progress: "ambiguous", hasAnyTurn: true, hasTerminalTurn: false });
});

test("turn summary reads each own enumerable history entity once", () => {
  let reads = 0;
  const inherited = Object.create({ inherited: { status: "failed", turnStartedAtMs: 300 } }) as IpcObject;
  Object.defineProperty(inherited, "hidden", { enumerable: false, value: { status: "completed", turnStartedAtMs: 300 } });
  Object.defineProperty(inherited, "active", { enumerable: true, get() { reads++; return { status: "inProgress", turnStartedAtMs: 100 }; } });
  assert.deepEqual(summarizeTurnState({ turns: [], turnHistory: { history: { entitiesByKey: inherited } } }),
    { progress: "live", hasAnyTurn: true, hasTerminalTurn: false });
  assert.equal(reads, 1);
});

test("turn summary handles histories too large for a spread argument list", () => {
  const turns = Array.from({ length: 150_000 }, (_, turnStartedAtMs) => ({ status: "inProgress", turnStartedAtMs }));
  const summary = summarizeTurnState({ turns, turnHistory: { history: { entitiesByKey: {
    latest: { status: "failed", turnStartedAtMs: 150_000 },
  } } }, threadRuntimeStatus: { type: "active" } });
  assert.deepEqual(summary, { progress: "orphaned", hasAnyTurn: true, hasTerminalTurn: true });
});

test("submission can classify a completed task with more history entities than the argument limit", () => {
  const entitiesByKey: IpcObject = {};
  for (let index = 0; index < 150_000; index++) entitiesByKey[String(index)] = { status: "completed", turnStartedAtMs: index };
  assert.equal(submissionMode({ turns: [], turnHistory: { history: { entitiesByKey } },
    resumeState: "resumed", threadRuntimeStatus: { type: "idle" } }), "start");
});

test("snapshot projection reuses deduplicated turns for active status", () => {
  let reads = 0;
  const entitiesByKey: IpcObject = {};
  Object.defineProperty(entitiesByKey, "current", { enumerable: true, get() {
    reads++;
    return { turnId: "current", turnStartedAtMs: 200, status: "inProgress", items: [] };
  } });
  const snapshot = projectSnapshot({
    turns: [
      { turnId: "previous", turnStartedAtMs: 100, status: "completed", items: [] },
      { turnId: "current", turnStartedAtMs: 200, status: "completed", items: [] },
    ],
    turnHistory: { history: { entitiesByKey } },
    threadRuntimeStatus: { type: "active" },
  }, null, 300);
  assert.deepEqual(snapshot.checkpoint.active, ["current"]);
  assert.deepEqual(snapshot.events, [{ type: "status", id: "status:current", turnId: "current", status: "running" }]);
  assert.equal(reads, 2, "one read for normalized turns and one for the raw progress summary");
});

class Server extends Duplex {
  readonly received: IpcObject[] = [];
  private readonly decoder = new FrameDecoder();
  dataState = state();
  ownerId = "owner";
  answerWrites = true;
  disconnectOnStart = false;
  rejectStart = false;
  rejectDiscovery = false;
  rejectVersionOf?: string;
  discoveryError = "no-client-found";
  startResult: IpcObject = { turn: { id: "next-turn", status: "inProgress", items: [] } };
  onFollow: (() => void) | null = null;
  onDiscovery: (() => void) | null = null;
  settingsReply: IpcObject = { applied: true };
  settingsVersion = 2;
  settingsVersionError = "request-version-mismatch";
  readonly interruptReplies: ("success" | "error" | "malformed-stopped")[] = [];
  interruptReply: (() => "success" | "error" | "malformed-stopped") | null = null;
  editSnapshot?: (previous: IpcObject, replacement: IpcObject) => IpcObject;
  override _read(): void {}
  override _write(chunk: Buffer, _encoding: BufferEncoding, callback: (error?: Error | null) => void): void {
    for (const message of this.decoder.push(chunk)) {
      this.received.push(message);
      queueMicrotask(() => this.respond(message));
    }
    callback();
  }
  send(message: IpcObject): void { if (!this.destroyed) this.push(encodeFrame(message)); }
  snapshot(version = 11, source = this.ownerId, threadId = ref.threadId): void {
    this.send({ type: "broadcast", method: "thread-stream-state-changed", version, sourceClientId: source, targetClientIds: ["bridge-client"],
      params: { hostId: "local", conversationId: threadId, change: { type: "snapshot", revision: 1, conversationState: this.dataState } } });
  }
  private respond(message: IpcObject): void {
    if (message.type === "request") {
      let result: IpcObject = {};
      if (this.rejectVersionOf && message.method === this.rejectVersionOf) {
        this.send({ type: "response", requestId: message.requestId, resultType: "error", error: "request-version-mismatch" });
        return;
      }
      if (message.method === "initialize") result = { clientId: "bridge-client" };
      if (message.method === "thread-owner-discovery") {
        this.onDiscovery?.();
        if (this.rejectDiscovery) {
          this.send({ type: "response", requestId: message.requestId, resultType: "error", error: this.discoveryError });
          return;
        }
      }
      if (message.method === "thread-follower-steer-turn") {
        if (!this.answerWrites) return;
        result = { result: { turnId: "fixture-turn" } };
      }
      if (message.method === "thread-follower-submit-user-input") {
        if (!this.answerWrites) return;
        result = { ok: true };
        this.dataState = { ...this.dataState, requests: [] }; this.snapshot();
      }
      if (message.method === "thread-follower-start-turn") {
        if (this.disconnectOnStart) { this.destroy(); return; }
        if (!this.answerWrites) return;
        if (this.rejectStart) {
          this.send({ type: "response", requestId: message.requestId, resultType: "error", error: "private backend error" });
          return;
        }
        result = { result: this.startResult };
      }
      if (message.method === "thread-follower-update-thread-settings") {
        if (message.version !== this.settingsVersion) {
          this.send({ type: "response", requestId: message.requestId, resultType: "error", error: this.settingsVersionError });
          return;
        }
        result = this.settingsReply;
        this.dataState = { ...this.dataState, latestThreadSettings: (message.params as IpcObject).threadSettings };
        this.snapshot();
      }
      if (message.method === "thread-follower-interrupt-turn") {
        const reply = this.interruptReply?.() ?? this.interruptReplies.shift() ?? "success";
        if (reply === "error") {
          this.send({ type: "response", requestId: message.requestId, resultType: "error", error: "private backend error" });
          return;
        }
        if (reply === "malformed-stopped") {
          this.dataState = state([], "interrupted"); this.snapshot(); result = { result: { ok: true } };
        } else result = { result: { ok: true, interruptedTurnId: "fixture-turn" } };
      }
      if (message.method === "thread-follower-edit-last-user-turn") {
        result = { ok: true };
        const replacement = { id: ref.threadId, hostId: ref.hostId, resumeState: "resumed", threadRuntimeStatus: { type: "active" }, turns: [{
          turnId: "replacement-turn", turnStartedAtMs: 200, status: "inProgress",
          params: { clientUserMessageId: "replacement-operation", input: [{ type: "text", text: (message.params as IpcObject).message }] }, items: [],
        }] };
        this.dataState = this.editSnapshot?.(this.dataState, replacement) ?? replacement;
        this.snapshot();
      }
      this.send({ type: "response", requestId: message.requestId, resultType: "success", result, handledByClientId: this.ownerId });
    } else if (message.method === "thread-stream-following-changed" && isObject(message.params) && message.params.following) {
      if (this.onFollow) this.onFollow(); else this.snapshot();
    }
  }
}

class FakeStateTransport implements TaskStateTransport {
  readonly readOnly = true as const;
  subscriptions = 0;
  closed = false;
  constructor(private readonly snapshot: IpcObject) {}
  subscribe(task: typeof ref, onState: (state: IpcObject, initial: boolean) => void) {
    this.subscriptions++;
    let closed = false;
    return {
      task,
      readOnly: true as const,
      start: async () => { if (!closed) onState(this.snapshot, true); },
      verifyOwner: async () => { if (closed) throw new Error("closed"); },
      close: () => { closed = true; },
    };
  }
  close(): void { this.closed = true; }
}

const runtimeAdapters = (states: TaskStateTransport) => ({
  states,
  observe: observeTaskState,
  history: new RolloutTaskHistoryRecovery(),
});

// Ticks schedule delivery without waiting for VK. When the assertion is about
// sent messages, observe the current worker through its receipt commit. Don't
// kick another flush here: missing production dispatches must still fail.
async function tickAndObserveDelivery(runtime: DesktopBridgeRuntime, waitForConnections = true) {
  await runtime.tick(waitForConnections);
  await runtime["delivery"].idle();
}

function runtimeSetup(t: TestContext, healthCheckOverride?: (force: boolean) => Promise<import("../src/bridge/contracts.js").BridgeHealthSnapshot>,
  streamTransport?: TaskStateTransport,
  inspectExternalOwner?: (task: import("../src/core/codex-tasks.js").TaskRef) => Promise<"idle" | "active" | "systemError" | null>,
  goals?: import("../src/desktop/contracts.js").DesktopGoals,
  history?: TaskHistoryRecovery, fileRoot?: string,
  inspectManagedRestartTurn?: (task: import("../src/core/codex-tasks.js").TaskRef,
    snapshot: import("../src/desktop/restart-intent.js").RestartTaskSnapshot) =>
    Promise<"unclaimed" | "active" | "settled" | "unknown">,
  passiveStates?: TaskStateTransport,
  prepareRuntime?: (store: BridgeStore, binding: Binding, desktop: ConnectedDesktopTasks) =>
    void | import("../src/core/codex-tasks.js").CodexTasks,
  startupAdmission?: BridgeRuntimeAdapters["startupAdmission"],
  inspectNativeRestartTurn?: BridgeRuntimeAdapters["inspectNativeRestartTurn"]) {
  const access = { ownerId: 101, groupId: 202 }; const peerId = 2_000_000_017;
  const task = { ...ref, title: "Fixture", workspace: "/fixture", updatedAt: 1 };
  const server = new Server(); const client = new DesktopIpcClient(() => server, 100);
  const store = new BridgeStore(); const binding = store.ensureBinding(task);
  store.setChat(binding.id, peerId, 17);
  const sent: { peerId: number; view: View }[] = [];
  const edits: { handle: MessageHandle; view: View }[] = [];
  const chat: BridgeChat = {
    send: async (peerId, view) => { sent.push({ peerId, view }); return { peerId, conversationMessageId: sent.length }; },
    edit: async (handle, view) => { edits.push({ handle, view }); },
    delete: async () => {},
    createConversation: async () => { throw new Error("Unexpected chat creation"); },
    renameConversation: async () => { throw new Error("Unexpected chat rename"); },
    inviteLink: async () => { throw new Error("Unexpected invitation"); },
    uploadDocument: async () => { throw new Error("Unexpected upload"); },
  };
  const desktop = new ConnectedDesktopTasks({ listTasks: async () => [task], listProjects: async () => [] }, () => client,
    undefined, undefined, goals);
  const tasks = prepareRuntime?.(store, binding, desktop) ?? desktop;
  let now = 100_000;
  const adapters = {
    ...runtimeAdapters(streamTransport ?? new DesktopTaskStateTransport(client)), ...(history ? { history } : {}),
    ...(startupAdmission ? { startupAdmission } : {}),
    ...(passiveStates ? { passiveStates } : {}),
    ...(inspectExternalOwner ? { inspectExternalOwner } : {}),
    ...(inspectManagedRestartTurn ? { inspectManagedRestartTurn } : {}),
    ...(inspectNativeRestartTurn ? { inspectNativeRestartTurn } : {}),
  };
  const runtime = new DesktopBridgeRuntime(access, tasks, chat, store, adapters,
    () => now, fileRoot, undefined, 60_000, healthCheckOverride);
  t.after(async () => { await runtime.stop(); store.close(); });
  const follows = () => server.received.filter(message => message.method === "thread-stream-following-changed").map(message => (message.params as IpcObject).following);
  return { access, peerId, server, store, binding, desktop, chat, sent, edits, runtime, follows, advance: (ms = 30_001) => { now += ms; } };
}

test("a live Desktop snapshot and the journal deliver sent and received agent messages once each", async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "vkodex-native-mail-"));
  const rolloutPath = path.join(directory, "rollout.jsonl");
  const nativeSend = (id: string, prompt: string) => ({ type: "collabAgentToolCall", id, status: "completed",
    tool: "sendInput", senderThreadId: ref.threadId, receiverThreadIds: ["qa"], receiverThreads: [{ threadId: "qa", thread: { agentNickname: "QA" } }], prompt });
  const old = nativeSend("old", "Old assignment.");
  const recent = nativeSend("confirmed", "Check the reports.");
  const source = "11111111-1111-4111-8111-111111111111";
  const incoming = { type: "functionCallOutput", id: "fco_1", namespace: "codex_app", name: "send_message_to_thread",
    output: "<codex_delegation>\n  <source_thread_id>" + source + "</source_thread_id>\n  <input>Reports done.</input>\n</codex_delegation>",
    completedAtMs: 100_500 };
  const historical = { ...incoming, id: "historical", completedAtMs: 99_000 };
  const options = { agentMessagesSince: 100_000, delegationsSince: 100_000 };
  const baseline = projectSnapshot(state([old, historical]), null, 100_000, options);
  assert.ok(baseline.events.every(e => e.type !== "agentCommunication"));
  const observed = projectSnapshot(state([old, historical, recent, incoming]), baseline.checkpoint, 101_000, options);
  const sends = observed.events.filter(e => e.type === "agentCommunication");
  assert.deepEqual(sends, [{ type: "agentCommunication", id: "agent-mail:confirmed", turnId: "fixture-turn",
    text: "Агенты · этот агент → QA\n\nCheck the reports." },
    { type: "agentCommunication", id: "agent-mail:fco_1", turnId: "fixture-turn",
      text: "Агенты · " + source + " → этот чат\n\nReports done." }]);
  const record = { timestamp: new Date(101_000).toISOString(), type: "event_msg",
    payload: { type: "item_completed", thread_id: ref.threadId, turn_id: "fixture-turn",
      item: { ...recent, type: "CollabAgentToolCall", tool: "send_input", sender_thread_id: ref.threadId,
        receiver_thread_ids: ["qa"], receiver_agents: [{ thread_id: "qa", agent_nickname: "QA" }] } } };
  const received = { ...record, payload: { ...record.payload, item: { ...incoming, type: "FunctionCallOutput" } } };
  await writeFile(rolloutPath, JSON.stringify(record) + "\n" + JSON.stringify(received) + "\n");
  const journal = await new RolloutTaskHistoryRecovery().pollAgentMessages("binding", { ...ref, rolloutPath },
    { scope: "test", since: options.agentMessagesSince, rolloutPath }, 102_000);
  assert.deepEqual(journal?.events, sends);
  const s = runtimeSetup(t);
  const mirror = new TaskMirror(s.store);
  for (const event of [...sends, ...journal!.events]) mirror.accept(s.binding.id, event);
  assert.equal(s.store.pendingDeliveries().filter(d => d.view.text.includes("Check the reports.")).length, 1);
  assert.equal(s.store.pendingDeliveries().filter(d => d.view.text.includes("Reports done.")).length, 1);
});

test("same-chat resume mirrors a complete local turn once, even after losing the subscription", async t => {
  const snapshot: IpcObject = { ...ref, id: ref.threadId, turns: [] };
  const transport = new FakeStateTransport(snapshot);
  const s = runtimeSetup(t, undefined, transport);
  const id = s.binding.id;
  await tickAndObserveDelivery(s.runtime);
  const old = s.store.streamGeneration(id);
  s.store.stopStreaming(id);
  snapshot.turns = [{ turnId: "manual", turnStartedAtMs: 101_000, status: "completed", items: [
    { id: "input", type: "userMessage", content: [{ type: "text", text: "local calculation" }] },
    { id: "mail", type: "collabAgentToolCall", status: "completed", tool: "sendInput",
      senderThreadId: ref.threadId, receiverThreadIds: ["qa"], prompt: "local assignment", completedAtMs: 101_500 },
    { id: "answer", type: "agentMessage", phase: "final_answer", text: "local result" },
  ] }];
  s.advance(2_000);
  await tickAndObserveDelivery(s.runtime);
  const count = (fragment: string) => s.sent.filter(msg => msg.view.text.includes(fragment)).length;
  assert.equal(count("local"), 0);
  assert.equal(s.store.streamGeneration(id), old + 1);
  for (let i = 0; i < 2; ++i) {
    s.store.setAttached(id, true);
    s.advance();
    await tickAndObserveDelivery(s.runtime);
    for (const text of ["local calculation", "local assignment", "local result"]) assert.equal(count(text), 1, text);
    s.store.stopStreaming(id);
    await tickAndObserveDelivery(s.runtime);
  }
  assert.equal(transport.subscriptions, 3);
  assert.ok(!s.server.received.some(e => /thread-follower-(?:start|steer)-turn/u.test(String(e.method))));
});

test("same-chat detach before first subscription survives restart and excludes unlinked history", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vkodex-sync-"));
  t.after(() => rm(root, { recursive: true }));
  const db = path.join(root, "test.sqlite");
  const first = new BridgeStore(db);
  const { id } = first.ensureBinding({ ...ref, title: "Fixture", workspace: root, updatedAt: 1 });
  first.setChat(id, 2_000_000_017, 17);
  first.stopStreaming(id, 100_000);
  first.stopStreaming(id, 103_000);
  first.close();
  const reopened = new BridgeStore(db);
  try {
    reopened.setAttached(id, true);
    const previous = reopened.getValue<import("../src/core/task-observation.js").TaskObservationCheckpoint>("projection:" + id);
    const turns = [99_000, 101_000, 102_000].map(at => ({ turnId: String(at), turnStartedAtMs: at,
      status: "completed", items: [{ id: "a" + at, type: "agentMessage", phase: "final_answer", text: String(at) }] }));
    const result = projectSnapshot({ id: ref.threadId, turns }, previous, 105_000);
    assert.deepEqual(result.events.filter(e => e.type === "final").map(e => e.text), ["101000", "102000"]);
    assert.equal(reopened.getValue<{ since: number }>("agent-mail-cursor:" + id)?.since, 100_000);
  } finally { reopened.close(); }
});

test("new peer after detach cannot inherit text, mail or accepted turns from the original chat", async t => {
  const s = runtimeSetup(t);
  const { id } = s.binding;
  s.store.recordOperation("before", s.binding, "inbox", id);
  s.store.finishOperation("before", "accepted");
  s.store.rememberAcceptedTurn(id, "active", "before");
  s.store.stopStreaming(id, 100_000);
  assert.equal(s.store.deliveryTurns(id).length, 1);
  s.store.setChat(id, s.peerId + 1, 18);
  s.store.setAttached(id, true);
  assert.equal(s.store.getValue("projection:" + id), null);
  assert.equal(s.store.getValue("agent-mail-cursor:" + id), null);
  assert.equal(s.store.deliveryTurns(id).length, 0);
  assert.ok(s.store.isRetiredTurn(s.store.getBinding(id)!, "active"));
});

test("upgrading an agent mail cursor skips historical delegations but keeps pending sends", async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "vkodex-mail-upgrade-"));
  const rolloutPath = path.join(directory, "rollout.jsonl");
  const source = "11111111-1111-4111-8111-111111111111";
  const incoming = (id: string, at: number) => ({ id, type: "functionCallOutput", completedAtMs: at,
    namespace: "codex_app", name: "send_message_to_thread",
    output: "<codex_delegation>\n  <source_thread_id>" + source + "</source_thread_id>\n  <input>" + id + "</input>\n</codex_delegation>" });
  const record = (item: IpcObject, at: number) => JSON.stringify({ timestamp: new Date(at).toISOString(), type: "event_msg",
    payload: { type: "item_completed", thread_id: ref.threadId, turn_id: "fixture-turn", item } }) + "\n";
  const old = incoming("old-mail", 99_000);
  await writeFile(rolloutPath, record({ ...old, type: "FunctionCallOutput" }, 99_000));
  const s = runtimeSetup(t, undefined, new FakeStateTransport(state([old], "completed")));
  s.store.ensureBinding({ ...ref, title: "Fixture", workspace: directory, updatedAt: 1, rolloutPath });
  const key = "agent-mail-cursor:" + s.binding.id;
  const scope = JSON.stringify([taskKey(s.binding), s.peerId, s.store.streamGeneration(s.binding.id)]);
  s.store.setValue(key, { scope, since: 50_000, rolloutPath,
    pending: [{ callId: "send", turnId: "fixture-turn", kind: "interacted", text: "queued-send" }] });
  s.advance(2_000);
  await s.runtime.tick();
  const cursor = s.store.getValue<{ since: number; delegationsSince: number }>(key)!;
  assert.equal(cursor.since, 50_000);
  assert.equal(cursor.delegationsSince, 100_000);
  await appendFile(rolloutPath, record({ type: "SubAgentActivity", id: "send", kind: "interacted", agent_path: "/root/qa" }, 102_001)
    + record({ ...incoming("new-mail", 102_002), type: "FunctionCallOutput" }, 102_002));
  s.advance(2_000);
  await s.runtime.tick();
  await s.runtime.tick();
  assert.deepEqual(s.sent.filter(m => m.view.text.startsWith("Агенты ·")).map(m => m.view.text.split("\n\n")[1]),
    ["queued-send", "new-mail"]);
});

test("a healthy Desktop follower mirrors agent mail once without replaying old mail or claiming a turn", async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "vkodex-agent-mail-"));
  const rolloutPath = path.join(directory, "rollout.jsonl");
  const mail = (id: string, at: number, body: string) => JSON.stringify({ timestamp: new Date(at).toISOString(),
    type: "response_item", payload: { type: "agent_message", id, author: "/root/qa", recipient: "/root",
      content: [{ type: "input_text", text: "Message Type: MESSAGE\nTask name: /root\nSender: /root/qa\nPayload:\n" + body }],
      internal_chat_message_metadata_passthrough: { turn_id: "fixture-turn" } } }) + "\n";
  await writeFile(rolloutPath, mail("amsg-old", 80_000, "Old update"));
  const follower = new FakeStateTransport(state([], "completed"));
  const s = runtimeSetup(t, undefined, follower);
  s.store.ensureBinding({ ...ref, title: "Fixture", workspace: directory, updatedAt: 1, rolloutPath });
  await s.runtime.tick();
  assert.equal(follower.subscriptions, 1);
  s.advance(2_000);
  await appendFile(rolloutPath, mail("amsg-1", 101_000, "Tests passed.") + mail("amsg-1", 101_001, "Tests passed."));
  await s.runtime.tick();
  await s.runtime.tick();
  assert.deepEqual(s.sent.filter(m => /Tests passed|Old update/.test(m.view.text))
    .map(m => [m.peerId, m.view.text, m.view.buttons]), [[s.peerId, "Агенты · /root/qa → /root\n\nTests passed.", undefined]]);
  assert.equal(follower.subscriptions, 1);
  assert.equal(s.server.received.length, 0);
});

test("missing Desktop IPC preserves explicit queueing without queuing a plain prompt", async t => {
  const inputs: { threadId: string; operationId: string; input: readonly IpcObject[] }[] = [];
  const unavailable: TaskStateTransport = {
    subscribe(task) {
      return { task, start: async () => { throw new DesktopUnavailableError("Missing Desktop pipe"); },
        verifyOwner: async () => { throw new DesktopUnavailableError("Missing Desktop pipe"); }, close() {} };
    },
    close() {},
  };
  const s = runtimeSetup(t, undefined, unavailable, undefined, undefined, undefined, undefined, undefined, undefined,
    (store, binding) => {
      const current = store.getBinding(binding.id)!;
      store.requireNativeExecution(current, 100_000, store.streamGeneration(current.id));
      store.noteRouteFailure(current.id, 100_000, "command");
      const native = new ConnectedDesktopTasks({
        listTasks: async () => [{ ...current, workspace: "/fixture", updatedAt: 1 }], listProjects: async () => [],
      }, () => { throw new DesktopUnavailableError("Missing Desktop pipe"); }, {
        async queue(request, input) {
          inputs.push({ threadId: request.task.threadId, operationId: request.operationId, input });
        return `native-queue-id-${inputs.length}`;
        },
        async rename() {}, async archive() {}, async markdown() { return ""; }, async assignProject() {},
      });
      return new RoutedCodexTasks(native, [], undefined, task => store.nativeExecutionRequired(task));
    });
  const prompt = { peerId: s.peerId, senderId: s.access.ownerId, eventId: "message:1", text: "/queue Следующий шаг" };
  await s.runtime.handle(prompt);
  await s.runtime.handle(prompt);
  assert.equal(inputs.length, 1);
  assert.equal(inputs[0]!.threadId, s.binding.threadId);
  assert.match(String(inputs[0]!.input[0]!.text), /Следующий шаг/u);
  assert.equal(s.store.queuedInputs(s.binding.id)[0]?.operationId, inputs[0]!.operationId);
  assert.match(s.sent.at(-1)?.view.text ?? "", /добавлен в штатную очередь/u);
  assert.equal(s.store.routeFailure(s.binding.id)?.origin, "command");

  const plain = { ...prompt, eventId: "message:2", text: "Обычный запрос" };
  await s.runtime.handle(plain);
  await s.runtime.handle(plain);
  assert.equal(inputs.length, 1);
  assert.match(s.sent.at(-1)?.view.text ?? "", /нет активного подключения/u);
  // There is no accepted original for the failed plain message. Refuse it
  // without reconnecting. A real separate turn still needs a live owner.
  await s.runtime.handle({ ...prompt, eventId: "message-edit:2:missing", text: "Правка", editOfMessageId: 2 });
  assert.equal(inputs.length, 1);
  assert.match(s.sent.at(-1)?.view.text ?? "", /осталось только в VK/u);
  s.store.saveEditableRequest(s.binding.id, { messageId: 3, senderId: s.access.ownerId, mode: "start",
    operationId: "original-op", turnId: "original-turn", text: "Оригинал" });
  await s.runtime.handle({ ...prompt, eventId: "message-edit:3:valid", text: "Правка", editOfMessageId: 3 });
  assert.equal(inputs.length, 1);
  assert.match(s.sent.at(-1)?.view.text ?? "", /нет активного подключения/u);
});

test("Publishing predecessor maintenance preserves MS idle ACK and Android running ACKs before ingress", async t => {
  for (const shape of [{ name: "MS idle with old queue ACK", status: "idle", ackCount: 1 },
    { name: "Android running with two old ACKs", status: "running", ackCount: 2 }] as const) {
    await t.test(shape.name, async t => {
      let recoverCalls = 0, creatorCallbacks = 0, writerStarts = 0;
      const writer: TaskStateTransport = {
        subscribe(task) { return { task, start: async () => { writerStarts++; }, verifyOwner: async () => {}, close() {} }; },
        close() {},
      };
      const admission = { kind: "predecessor-maintenance" as const, fenceId: "fixture-fence", snapshotSha256: "a".repeat(64) };
      const s = runtimeSetup(t, undefined, writer, undefined, undefined, undefined, undefined, undefined, undefined,
        (store, binding, desktop) => {
          store.setValue(`task-details:${binding.id}`, { status: shape.status });
          const originalRecover = store.recover.bind(store);
          store.recover = () => { recoverCalls++; originalRecover(); };
          Object.assign(desktop, { onCreationUpdate: () => { creatorCallbacks++; return () => {}; } });
          for (let index = 0; index < shape.ackCount; index++) {
            const id = `original-ack-${index}`;
            store.recordOperation(id, binding, `original-inbox-${index}`, binding.id, 1);
            store.finishOperation(id, "accepted");
            store.rememberQueuedInput(binding.id, id, `original-queue-${index}`, 1);
          }
        }, admission);
      const saved = { peerId: s.peerId, senderId: s.access.ownerId, eventId: "saved-prompt", text: "synthetic saved prompt" };
      s.store.receiveInput(saved, 1);
      s.store.saveInputBatch({ id: "saved-batch", peerId: s.peerId, parts: [saved], state: "collecting", startedAt: 1, updatedAt: 1 });
      const before = s.store.queuedInputs(s.binding.id);
      s.runtime.start();
      await s.runtime.handle({ ...saved, eventId: "fresh-control", text: "/stop" });
      await s.runtime.handle({ ...saved, eventId: "fresh-control", text: "/stop" });
      await s.runtime.handle({ ...saved, peerId: s.access.ownerId, eventId: "manager-control", text: "/new" });
      await s.runtime.handle({ ...saved, senderId: 999, eventId: "member-menu", text: "", action: "menu" });
      await s.runtime.handle({ ...saved, senderId: 999, eventId: "member-mutation", text: "", action: "owner-token" });
      await s.runtime.tick();
      assert.equal(recoverCalls, 0, "maintenance must not rewrite saved inbox recovery states");
      assert.equal(creatorCallbacks, 0, "creator callbacks are not command ingress during maintenance");
      assert.equal(writerStarts, 0);
      assert.deepEqual(s.server.received, [], "no profile, queue or control RPC before predecessor proof");
      assert.deepEqual(s.store.queuedInputs(s.binding.id), before);
      assert.deepEqual(s.store.inputBatches().map(batch => batch.parts), [[saved]]);
      for (const [peer, id] of [[s.peerId, "saved-prompt"], [s.peerId, "fresh-control"],
        [s.access.ownerId, "manager-control"], [s.peerId, "member-menu"]] as const)
        assert.equal(s.store.inputState(JSON.stringify([peer, id])), "received", "deferred is not rejected or consumed");
      assert.equal(s.store.inputState(JSON.stringify([s.peerId, "member-mutation"])), null);
      const health = (s.runtime as unknown as { runtimeHealth(): import("../src/bridge/health.js").RuntimeHealthState &
        { startupAdmission?: typeof admission } }).runtimeHealth();
      assert.deepEqual(health.startupAdmission, admission);
    });
  }
});

test("runtime schedules a fresh health check after clock rollback", async t => {
  let checks = 0;
  const s = runtimeSetup(t, async () => {
    checks++;
    return { state: "ok", checkedAt: 100_000, pid: 1, uptimeSeconds: 0, checks: [] };
  });
  await s.runtime.tick(false);
  assert.equal(checks, 1);
  s.advance(-1);
  await s.runtime.tick(false);
  assert.equal(checks, 2);
});

test("rollout idle does not recover final-only outage, while a live snapshot does", async t => {
  const callbacks: { onState: (state: IpcObject, initial: boolean) => void; onError: (error: Error) => void }[] = [];
  const transport: TaskStateTransport = {
    readOnly: true,
    subscribe(task, onState, onError) {
      callbacks.push({ onState, onError });
      let closed = false;
      return { task, start: async () => { if (!closed) onState(state(), true); }, verifyOwner: async () => {},
        close: () => { closed = true; } };
    },
    close() {},
  };
  const history = {
    enable() {}, disable() {},
    async poll() {
      return { events: [{ type: "status", id: "fallback-terminal", turnId: "fallback-turn", status: "completed" }],
        historyRebuilt: false, checkpoint: null, failure: null };
    },
  } as unknown as TaskHistoryRecovery;
  const s = runtimeSetup(t, undefined, transport, undefined, undefined, history);
  s.store.ensureBinding({ hostId: ref.hostId, threadId: ref.threadId, title: "Fixture", workspace: "/fixture", updatedAt: 1,
    rolloutPath: "/fixture/rollout.jsonl" });
  s.store.setBindingDisplayMode(s.binding.id, "final-only");
  await s.runtime.tick();
  assert.equal(callbacks.length, 1, "the initial scoped live snapshot establishes the connection");

  callbacks[0]!.onError(new Error("fixture stream interrupted"));
  await s.runtime.tick();
  await s.runtime.tick();
  assert.equal(s.sent.filter(message => message.view.text === "Нет связи с Codex.").length, 1,
    "rollout idle status must leave one final-only outage notice unsettled");
  assert.equal(s.edits.some(edit => edit.view.text === "Связь с задачей Codex восстановлена."), false,
    "rollout status is not a recovery signal");

  s.advance(6_000);
  await s.runtime.tick();
  assert.equal(callbacks.length, 2, "the runtime retries the live scoped subscription");
  assert.equal(s.sent.filter(message => message.view.text === "Нет связи с Codex.").length, 1);
  assert.equal(s.edits.at(-1)?.view.text, "Связь с задачей Codex восстановлена.",
    "a valid live snapshot recovers the existing notice");
});

test("predecessor maintenance health tolerates the actual fenced profile route without a cold probe", async t => {
  let starts = 0, requests = 0;
  const owner = new AppServerProfileOwner("", { start: async () => { starts++; },
    request: async () => { requests++; return {}; }, onNotification: () => () => {}, onServerRequest: () => {}, close: async () => {} },
    undefined, undefined, undefined, undefined, true);
  t.after(() => owner.close());
  const admission = { kind: "predecessor-maintenance" as const, fenceId: "fixture-fence", snapshotSha256: "a".repeat(64) };
  const s = runtimeSetup(t, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined,
    (_store, _binding, desktop) => {
      const routed = new RoutedCodexTasks(desktop, [owner]);
      Object.assign(desktop, { legacyAcquisitionState: (task: typeof ref) => routed.legacyAcquisitionState(task) });
    }, admission);
  assert.doesNotThrow(() => (s.runtime as unknown as { runtimeHealth(): unknown }).runtimeHealth());
  assert.equal(starts, 0);
  assert.equal(requests, 0);
});

test("predecessor maintenance mirrors proven passive progress without settling original receipt debt", async t => {
  let publish!: (snapshot: IpcObject, initial: boolean) => void;
  let starts = 0;
  const passive: TaskStateTransport = {
    readOnly: true,
    subscribe(task, onState) {
      publish = onState;
      return { task, readOnly: true, start: async () => { starts++; onState(state([], "inProgress"), true); },
        verifyOwner: async () => {}, close() {} };
    }, close() {},
  };
  const admission = { kind: "predecessor-maintenance" as const, fenceId: "fixture-fence", snapshotSha256: "a".repeat(64) };
  const s = runtimeSetup(t, undefined, undefined, undefined, undefined, undefined, undefined, undefined, passive,
    (store, binding) => {
      store.recordOperation("old-ack", binding, "old-inbox", binding.id, 1);
      store.finishOperation("old-ack", "accepted");
      store.rememberQueuedInput(binding.id, "old-ack", "old-queue", 1);
      store.rememberAcceptedTurn(binding.id, "fixture-turn", "old-ack");
    }, admission);
  let probes = 0;
  Object.assign(s.desktop, { getGoal: async () => { probes++; return null; },
    checkCompatibility: async () => { probes++; throw new Error("forbidden cold probe"); },
    ownerAdapterStatus: async () => { probes++; return "ready"; } });
  await tickAndObserveDelivery(s.runtime);
  assert.equal(starts, 1);
  publish(state([{ type: "agentMessage", id: "passive-fresh", phase: "commentary", text: "Synthetic native progress" }]), false);
  s.advance(3_000);
  await tickAndObserveDelivery(s.runtime);
  publish(state([{ type: "userMessage", id: "native-old-ack", clientId: "old-ack", content: [{ type: "inputText", text: "synthetic" }] },
    { type: "agentMessage", id: "passive-final", phase: "final_answer", text: "Synthetic native final" }], "completed"), false);
  await tickAndObserveDelivery(s.runtime);
  const health = await (s.runtime as unknown as { checkHealth(force: boolean): Promise<import("../src/bridge/contracts.js").BridgeHealthSnapshot> })
    .checkHealth(true);
  assert.equal(probes, 0);
  assert.ok(health.checks.some(check => check.name === "startup_predecessor" && check.state === "degraded"));
  assert.deepEqual(s.server.received, []);
  assert.equal(s.store.queuedInputs(s.binding.id).length, 1);
  assert.equal(s.store.acceptedTurns(s.binding.id).length, 1);
  assert.equal(s.store.operationState("old-ack"), "accepted");
  assert.ok(s.sent.some(item => item.view.text === "Synthetic native progress"),
    "passive commentary is projected while ingress remains closed");
  let unqualifiedStarts = 0;
  const unqualified: TaskStateTransport = { readOnly: true,
    subscribe(task) { return { task, start: async () => { unqualifiedStarts++; }, verifyOwner: async () => {}, close() {} }; },
    close() {} };
  const refused = runtimeSetup(t, undefined, undefined, undefined, undefined, undefined, undefined, undefined,
    unqualified, undefined, admission);
  await refused.runtime.tick();
  assert.equal(unqualifiedStarts, 0, "maintenance cannot start a stream lacking its own passive capability");
  assert.deepEqual(refused.server.received, []);
});

test("runtime health samples local acquisition uncertainty for an idle disconnected binding", t => {
  let reads = 0;
  const s = runtimeSetup(t, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined,
    (_store, _binding, desktop) => {
      Object.assign(desktop, { legacyAcquisitionState: () => { reads++; return "unknown" as const; } });
    });
  s.store.setValue(`task-details:${s.binding.id}`, { status: "idle", workspace: "/fixture", model: null,
    effort: null, nextModel: null, nextEffort: null, context: null });
  const snapshot = (s.runtime as unknown as { runtimeHealth(): import("../src/bridge/health.js").RuntimeHealthState }).runtimeHealth();
  assert.equal(snapshot.bindings?.[0]?.legacyAcquisition, "unknown");
  assert.equal(reads, 1);
  assert.deepEqual(s.server.received, [], "health sampling does not launch or contact an owner");
});

test("runtime restores the owner fence before command callbacks and never treats persisted release as current proof", t => {
  let restored = 0, callbackInstalled = false;
  const s = runtimeSetup(t, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined,
    (store, binding, desktop) => {
      store.setValue(`execution-lifecycle:${binding.id}`, { taskKey: taskKey(binding), state: "released",
        at: 1, generation: store.streamGeneration(binding.id) });
      Object.assign(desktop, {
        executionDrainSupported: () => true,
        restoreExecutionDrain: (task: typeof ref) => {
          assert.equal(taskKey(task), taskKey(binding)); restored++;
        },
        onCreationUpdate: () => {
          assert.equal(restored, 1, "commands cannot be installed before owner admission is fenced");
          callbackInstalled = true;
          return () => {};
        },
      });
    });
  assert.equal(restored, 1);
  assert.equal(callbackInstalled, true);
  assert.equal(s.store.getValue<{ state: string }>(`execution-lifecycle:${s.binding.id}`)?.state, "unavailable");
  assert.deepEqual(s.server.received, [], "rehydration never contacts or starts a backend");
});

test("a stale execution fence permits a verified native prompt without restoring legacy admission", async t => {
  let fences = 0;
  const passive: TaskStateTransport = { readOnly: true,
    subscribe(task, onState) { return { task, readOnly: true,
      start: async () => onState(state([], "completed"), true), verifyOwner: async () => {},
      diagnostic: () => ({ kind: "native-observer" as const }), close() {} }; }, close() {} };
  const s = runtimeSetup(t, undefined, undefined, undefined, undefined, undefined, undefined, undefined, passive,
    (store, binding, desktop) => {
      store.setValue(`execution-lifecycle:${binding.id}`, { taskKey: taskKey(binding), state: "unavailable",
        at: 1, generation: store.streamGeneration(binding.id) });
      Object.assign(desktop, { executionDrainSupported: () => true,
        restoreExecutionDrain: () => { fences++; }, requireNativeExecution: () => {} });
    });
  await s.runtime.tick();
  await s.runtime.handle({ peerId: s.peerId, senderId: s.access.ownerId, eventId: "native-fenced-input", text: "Native input after restart" });
  assert.ok(s.server.received.some(item => item.method === "thread-follower-start-turn" || item.method === "thread-follower-steer-turn"),
    "a verified native owner accepts input despite historical legacy uncertainty");
  assert.equal(fences, 1, "the old executor remains fenced");
  assert.equal(s.store.getValue<{ state: string }>(`execution-lifecycle:${s.binding.id}`)?.state, "unavailable",
    "native success must not forge old-writer release proof");
  const open = (s.runtime as unknown as { releaseForExternalClient(binding: Binding): Promise<void> }).releaseForExternalClient.bind(s.runtime);
  await open(s.store.getBinding(s.binding.id)!);
  assert.equal(s.store.observationHandoff(s.store.getBinding(s.binding.id)!), null,
    "opening an existing native owner cannot leave an unfinishable handoff obligation");
});

test("native-only recovery survives restart and discovers a missing client without historical busy events", async t => {
  let opens = 0;
  const passive: TaskStateTransport = { readOnly: true,
    subscribe(task) { return { task, readOnly: true, start: async () => { throw new TaskNotOpenError(); },
      verifyOwner: async () => {}, close() {} }; }, close() {} };
  const s = runtimeSetup(t, undefined, undefined, undefined, undefined, undefined, undefined, undefined, passive,
    (store, binding, desktop) => {
      store.requireNativeExecution(store.getBinding(binding.id)!, 1, store.streamGeneration(binding.id));
      store.setValue(`execution-lifecycle:${binding.id}`, { taskKey: taskKey(binding), state: "released",
        at: 1, generation: store.streamGeneration(binding.id) });
      Object.assign(desktop, { requireNativeExecution: () => {}, restoreExecutionDrain: () => {}, executionDrainSupported: () => true,
        openNativeObservation: async (_task: typeof ref, assertCurrent: () => void, reserveOpen: () => boolean) => {
          assertCurrent(); if (!reserveOpen()) return "activation-unconfirmed";
          opens++; return "opened";
        } });
    });
  await s.runtime.tick();
  s.advance(61_000);
  await s.runtime.tick();
  assert.equal(opens, 1, "a persisted native policy can recover despite a historical lifecycle fence");
  s.advance(61_000);
  await s.runtime.tick();
  assert.equal(opens, 2, "an unconfirmed open permits the remaining bounded recovery attempt");
  s.advance(61_000);
  await s.runtime.tick();
  assert.equal(opens, 2, "a native policy does not allow unlimited window refocusing");
});

test("health idle drain releases only the exact MS writer while preserving its old queue ACK", async t => {
  let writerStarts = 0, writerCloses = 0, passiveStarts = 0, passiveCloses = 0;
  let publishPassive!: (snapshot: IpcObject, initial: boolean) => void;
  const writer: TaskStateTransport = {
    subscribe(task, onState) {
      return { task, start: async () => {
        writerStarts++;
        onState({ ...state([], "completed"), id: task.threadId }, true);
      }, verifyOwner: async () => {}, close: () => { writerCloses++; } };
    }, close() {},
  };
  const passive: TaskStateTransport = {
    readOnly: true,
    subscribe(task, onState) {
      publishPassive = onState;
      return { task, readOnly: true, start: async () => {
        passiveStarts++;
        onState({ ...state([], "completed"), id: task.threadId }, true);
      }, verifyOwner: async () => {}, close: () => { passiveCloses++; } };
    }, close() {},
  };
  const s = runtimeSetup(t, undefined, writer, undefined, undefined, undefined, undefined, undefined, passive);
  s.store.setValue(`task-details:${s.binding.id}`, { status: "idle", workspace: "/fixture", model: null,
    effort: null, nextModel: null, nextEffort: null, context: null });
  const operationId = "ms-old-accepted-queue-ack";
  s.store.recordOperation(operationId, s.binding, "old-ms-ack-inbox", s.binding.id, 1);
  s.store.finishOperation(operationId, "accepted");
  s.store.rememberQueuedInput(s.binding.id, operationId, "old-ms-native-queue", 1);
  await (s.runtime as unknown as { connectBinding(binding: Binding, task: typeof ref): Promise<void> })
    .connectBinding(s.binding, ref);
  assert.equal(writerStarts, 1, "the fixture begins with the existing command-capable writer route");

  let drainCalls = 0, scanCalls = 0;
  const desktop = s.desktop as unknown as { drainIdleExecution?: (task: typeof ref,
    beforeRelease: () => unknown | Promise<unknown>) => Promise<string>; scanTerminalQueuedInput?:
      (task: typeof ref, operationId: string, cursor: unknown) => Promise<{ done: boolean; turnId: string | null }> };
  desktop.drainIdleExecution = async (_task, beforeRelease) => {
    drainCalls++;
    await beforeRelease();
    return "waiting-unload";
  };
  desktop.scanTerminalQueuedInput = async () => { scanCalls++; return { done: true, turnId: null }; };

  s.advance(60_001);
  await s.runtime.tick();
  (s.runtime as unknown as { reconcileHistoricalQueuedInput(): void }).reconcileHistoricalQueuedInput();
  for (let i = 0; i < 100 && scanCalls === 0; i++) await new Promise(resolve => setTimeout(resolve, 5));
  assert.ok(drainCalls > 0, "periodic health maintenance must consult the scoped writer drain capability");
  assert.equal(writerCloses, 1, "the proven-idle writer for this binding is released");
  assert.equal(s.store.queuedInputs(s.binding.id).length, 1, "waiting for unload does not consume the old ACK");
  assert.ok(scanCalls > 0, "the separate read-only terminal scanner still runs");

  await s.runtime.tick();
  assert.equal(passiveStarts, 1, "the exact task remains observable through the passive route");
  publishPassive({ ...state([{ type: "agentMessage", id: "ms-ro-progress", phase: "commentary", text: "Observed" }]),
    id: ref.threadId }, false);
  await s.runtime.tick();
  assert.equal(writerStarts, 1, "read-only progress must not reacquire a writer");
  assert.equal(writerCloses, 1);
  assert.equal(passiveCloses, 0, "passive observation remains attached");
  assert.equal(s.store.queuedInputs(s.binding.id).length, 1);
  assert.equal(s.server.received.some(message => ["thread-follower-start-turn", "thread-follower-steer-turn"]
    .includes(String(message.method))), false, "health never dispatches another turn");
});

test("health idle drain blocks an active Android writer and releases only after fresh terminal proof", async t => {
  let writerStarts = 0, writerCloses = 0, passiveStarts = 0;
  let publishWriter!: (snapshot: IpcObject, initial: boolean) => void;
  let publishPassive!: (snapshot: IpcObject, initial: boolean) => void;
  const writer: TaskStateTransport = {
    subscribe(task, onState) {
      publishWriter = onState;
      return { task, start: async () => {
        writerStarts++;
        onState({ ...state([], "inProgress"), id: task.threadId }, true);
      }, verifyOwner: async () => {}, close: () => { writerCloses++; } };
    }, close() {},
  };
  const passive: TaskStateTransport = {
    readOnly: true,
    subscribe(task, onState) {
      publishPassive = onState;
      return { task, readOnly: true, start: async () => {
        passiveStarts++;
        onState({ ...state([], "completed"), id: task.threadId }, true);
      }, verifyOwner: async () => {}, close() {} };
    }, close() {},
  };
  const s = runtimeSetup(t, undefined, writer, undefined, undefined, undefined, undefined, undefined, passive);
  s.store.setValue(`task-details:${s.binding.id}`, { status: "running", workspace: "/fixture", model: null,
    effort: null, nextModel: null, nextEffort: null, context: null });
  const operationIds = ["android-sep26-ack-a", "android-sep26-ack-b"];
  for (const [index, operationId] of operationIds.entries()) {
    s.store.recordOperation(operationId, s.binding, `android-ack-inbox-${index}`, s.binding.id, index + 1);
    s.store.finishOperation(operationId, "accepted");
    s.store.rememberQueuedInput(s.binding.id, operationId, `android-native-queue-${index}`, index + 1);
    s.store.rememberAcceptedTurn(s.binding.id, `android-prior-turn-${index}`, operationId);
  }
  await (s.runtime as unknown as { connectBinding(binding: Binding, task: typeof ref): Promise<void> })
    .connectBinding(s.binding, ref);
  assert.equal(writerStarts, 1, "the fixture begins with its already-held writer transport");

  let backendState: "active" | "terminal-quiescent" = "active";
  let drainCalls = 0, closeApprovals = 0;
  const desktop = s.desktop as unknown as { drainIdleExecution?: (task: typeof ref,
    beforeRelease: () => unknown | Promise<unknown>) => Promise<string> };
  desktop.drainIdleExecution = async (_task, beforeRelease) => {
    drainCalls++;
    if (backendState === "active") return "blocked";
    closeApprovals++;
    await beforeRelease();
    return "waiting-unload";
  };

  s.advance(60_001);
  await s.runtime.tick();
  assert.ok(drainCalls > 0, "periodic health maintenance checks the current writer against backend state");
  assert.equal(closeApprovals, 0, "running state blocks the release callback");
  assert.equal(writerCloses, 0, "health never closes a writer while execution is active");
  assert.deepEqual(s.store.queuedInputs(s.binding.id).map(item => item.operationId), operationIds);
  assert.equal(s.store.acceptedTurns(s.binding.id).length, 2, "accepted turn markers remain unconsumed");
  assert.equal(s.server.received.some(message => ["thread-follower-start-turn", "thread-follower-steer-turn"]
    .includes(String(message.method))), false);

  backendState = "terminal-quiescent";
  publishWriter({ ...state([], "completed"), id: ref.threadId }, false);
  await s.runtime.tick();
  s.advance(60_001);
  await s.runtime.tick();
  assert.equal(closeApprovals, 1, "only fresh terminal quiescence invokes the exact-binding release callback");
  assert.equal(writerCloses, 1);
  assert.deepEqual(s.store.queuedInputs(s.binding.id).map(item => item.operationId), operationIds,
    "waiting for unload does not fabricate consumption of either ACK");
  assert.equal(s.store.acceptedTurns(s.binding.id).length, 2);

  await s.runtime.tick();
  assert.equal(passiveStarts, 1, "released task switches to passive observation");
  publishPassive({ ...state([{ type: "agentMessage", id: "android-ro-progress", phase: "commentary", text: "Observed" }]),
    id: ref.threadId }, false);
  await s.runtime.tick();
  assert.equal(writerStarts, 1, "new passive progress does not restart the writer");
  assert.equal(writerCloses, 1);
  assert.deepEqual(s.store.queuedInputs(s.binding.id).map(item => item.operationId), operationIds);
  assert.equal(s.store.acceptedTurns(s.binding.id).length, 2);
});

test("/open after a disconnected native prompt reveals the chat without replaying an uncertain input", async t => {
  let reveals = 0;
  const passive: TaskStateTransport = {
    readOnly: true,
    subscribe(task, onState) {
      return { task, readOnly: true, start: async () => {
        if (!reveals) throw new TaskNotOpenError();
        onState(state([], "completed"), true);
      }, verifyOwner: async () => {}, diagnostic: () => ({ kind: "native-observer" }), close() {} };
    }, close() {},
  };
  const s = runtimeSetup(t, undefined, undefined, undefined, undefined, undefined, undefined, undefined, passive,
    (store, binding, desktop) => {
      store.requireNativeExecution(store.getBinding(binding.id)!, 1, store.streamGeneration(binding.id));
      store.recordOperation("old-native-input", binding, "old-inbox", binding.id, 2);
      store.finishOperation("old-native-input", "uncertain");
      Object.assign(desktop, { requireNativeExecution() {}, revealTask: async () => { reveals++; } });
    });
  s.server.dataState = state([], "completed");
  const send = (eventId: string, text: string) => s.runtime.handle({ eventId, text, peerId: s.peerId, senderId: s.access.ownerId });
  const writes = () => s.server.received.filter(item => ["thread-follower-start-turn", "thread-follower-steer-turn"].includes(String(item.method)));

  await send("first", "First neutral input");
  assert.match(s.sent.at(-1)?.view.text ?? "", /нет активного подключения/u);
  assert.equal(reveals, 0);
  await send("open", "/open");
  assert.equal(reveals, 1);
  assert.match(s.sent.at(-1)?.view.text ?? "", /Команда открытия отправлена/u);
  assert.equal(s.store.observationHandoff(s.binding), null);
  assert.equal(writes().length, 0);
  await send("second", "Fresh neutral input");
  assert.equal(writes().length, 1);
  assert.match(JSON.stringify(writes()[0]), /Fresh neutral input/u);
  assert.equal(s.store.operationState("old-native-input"), "uncertain");
  assert.deepEqual(s.store.queuedInputs(s.binding.id), []);
});

test("/open waits for the exact writer drain and does not reveal while blocked or waiting for unload", async t => {
  for (const result of ["blocked", "waiting-unload"] as const) {
    await t.test(result, async t => {
      let writerStarts = 0, writerCloses = 0, drainCalls = 0, reveals = 0, releaseCallbacks = 0;
      const writer: TaskStateTransport = {
        subscribe(task, onState) {
          return { task, start: async () => {
            writerStarts++;
            onState({ ...state([], "completed"), id: task.threadId }, true);
          }, verifyOwner: async () => {}, close: () => { writerCloses++; } };
        }, close() {},
      };
      const s = runtimeSetup(t, undefined, writer);
      s.store.setValue(`task-details:${s.binding.id}`, { status: "idle", workspace: "/fixture", model: null,
        effort: null, nextModel: null, nextEffort: null, context: null });
      Object.assign(s.desktop, {
        executionDrainSupported: () => true,
        drainIdleExecution: async (_task: typeof ref, beforeRelease: () => void) => {
          drainCalls++;
          if (result === "blocked") return "blocked" as const;
          beforeRelease(); releaseCallbacks++;
          return "waiting-unload" as const;
        },
        revealTask: async () => { reveals++; },
      });
      await (s.runtime as unknown as { connectBinding(binding: Binding, task: typeof ref): Promise<void> })
        .connectBinding(s.binding, ref);
      assert.equal(writerStarts, 1, "the fixture begins with its existing command-capable writer");

      await s.runtime.handle({ eventId: `open-${result}`, peerId: s.peerId, senderId: s.access.ownerId, text: "/open" });

      assert.deepEqual({
        drainCalls,
        releaseCallbacks,
        writerCloses,
        reveals,
        handoffStatus: s.store.getValue<{ status: string }>(`desktop-handoff:${s.binding.id}`)?.status ?? null,
        reportedSuccess: /Команда открытия отправлена/u.test(s.sent.at(-1)?.view.text ?? ""),
      }, {
        drainCalls: 1,
        releaseCallbacks: result === "blocked" ? 0 : 1,
        writerCloses: result === "blocked" ? 0 : 1,
        reveals: 0,
        handoffStatus: "live",
        reportedSuccess: false,
      }, `${result}: /open may reveal and claim handoff only after physical release proof`);
    });
  }
});

test("/open with uncertain input keeps an unverified legacy acquisition fenced even on a native-only route", async t => {
  let reveals = 0;
  const s = runtimeSetup(t, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined,
    (store, binding, desktop) => {
      store.requireNativeExecution(store.getBinding(binding.id)!, 1, store.streamGeneration(binding.id));
      store.recordOperation("unconfirmed-input", binding, "original-inbox", binding.id, 2);
      store.finishOperation("unconfirmed-input", "uncertain");
      Object.assign(desktop, { requireNativeExecution() {}, legacyAcquisitionState: () => "unknown",
        revealTask: async () => { reveals++; } });
    });
  await s.runtime.handle({ eventId: "open-pending-legacy", peerId: s.peerId, senderId: s.access.ownerId, text: "/open" });
  assert.equal(reveals, 0);
  assert.match(s.sent.at(-1)?.view.text ?? "", /сверки результата/u);
  assert.equal(s.store.operationState("unconfirmed-input"), "uncertain");
  assert.deepEqual(s.server.received, []);
});

test("/open reveals after released proof and with a passive follower that has no legacy ticket", async t => {
  await t.test("released writer", async t => {
    let writerStarts = 0, writerCloses = 0, drainCalls = 0, reveals = 0;
    const writer: TaskStateTransport = {
      subscribe(task, onState) {
        return { task, start: async () => {
          writerStarts++;
          onState({ ...state([], "completed"), id: task.threadId }, true);
        }, verifyOwner: async () => {}, close: () => { writerCloses++; } };
      }, close() {},
    };
    const s = runtimeSetup(t, undefined, writer);
    s.store.setValue(`task-details:${s.binding.id}`, { status: "idle", workspace: "/fixture", model: null,
      effort: null, nextModel: null, nextEffort: null, context: null });
    Object.assign(s.desktop, {
      executionDrainSupported: () => true,
      drainIdleExecution: async (_task: typeof ref, beforeRelease: () => void) => {
        drainCalls++; beforeRelease(); return "released" as const;
      },
      revealTask: async () => { reveals++; },
    });
    await (s.runtime as unknown as { connectBinding(binding: Binding, task: typeof ref): Promise<void> })
      .connectBinding(s.binding, ref);
    assert.equal(writerStarts, 1);

    await s.runtime.handle({ eventId: "open-released", peerId: s.peerId, senderId: s.access.ownerId, text: "/open" });

    assert.equal(drainCalls, 1);
    assert.equal(writerCloses, 1);
    assert.equal(reveals, 1, "the app opens only after released proof for the current writer");
    assert.equal(s.store.getValue<{ status: string }>(`desktop-handoff:${s.binding.id}`)?.status, "live",
      "opening the existing live task does not rewrite its observed handoff state");
    assert.match(s.sent.at(-1)?.view.text ?? "", /Команда открытия отправлена/u);
  });

  await t.test("passive follower without legacy acquisition", async t => {
    let passiveStarts = 0, passiveCloses = 0, drainCalls = 0, reveals = 0;
    const passive: TaskStateTransport = {
      readOnly: true,
      subscribe(task, onState) {
        return { task, readOnly: true, start: async () => {
          passiveStarts++;
          onState({ ...state([], "completed"), id: task.threadId }, true);
        }, verifyOwner: async () => {}, close: () => { passiveCloses++; } };
      }, close() {},
    };
    const s = runtimeSetup(t, undefined, undefined, undefined, undefined, undefined, undefined, undefined, passive);
    s.store.setValue(`task-details:${s.binding.id}`, { status: "idle", workspace: "/fixture", model: null,
      effort: null, nextModel: null, nextEffort: null, context: null });
    Object.assign(s.desktop, {
      executionDrainSupported: () => true,
      pendingLegacyAcquisition: () => null,
      drainIdleExecution: async () => { drainCalls++; return "blocked" as const; },
      revealTask: async () => { reveals++; },
    });
    await (s.runtime as unknown as { connectBinding(binding: Binding, task: typeof ref, intent: "observe"): Promise<void> })
      .connectBinding(s.binding, ref, "observe");
    assert.equal(passiveStarts, 1);

    await s.runtime.handle({ eventId: "open-passive", peerId: s.peerId, senderId: s.access.ownerId, text: "/open" });

    assert.equal(drainCalls, 0, "a passive observer without a legacy acquisition needs no writer drain");
    assert.equal(passiveCloses, 0, "the read-only observer remains attached while the UI opens");
    assert.equal(reveals, 1);
    assert.equal(s.store.getValue<{ status: string }>(`desktop-handoff:${s.binding.id}`)?.status, "live",
      "opening the observed task does not rewrite its live handoff state");
    assert.match(s.sent.at(-1)?.view.text ?? "", /Команда открытия отправлена/u);
  });
});

test("maintenance wakes an exact orphan acquisition without a live stream and refuses a changed ticket", async t => {
  const s = runtimeSetup(t);
  let ticket = Symbol("original-acquisition");
  let drains = 0; let callbacks = 0;
  Object.assign(s.desktop, {
    executionDrainSupported: () => true,
    pendingLegacyAcquisition: () => ticket,
    drainIdleExecution: async (_task: typeof ref, beforeRelease: () => void) => {
      drains++; beforeRelease(); callbacks++; return "waiting-unload" as const;
    },
  });
  const generation = s.store.streamGeneration(s.binding.id);
  const matches = () => s.store.streamGeneration(s.binding.id) === generation;
  const maintain = (s.runtime as unknown as { maintainExecutionLifecycle(binding: Binding,
    matches: () => boolean): Promise<void> }).maintainExecutionLifecycle.bind(s.runtime);
  await maintain(s.binding, matches);
  assert.equal(drains, 1);
  assert.equal(callbacks, 1);
  assert.equal(s.store.getValue<{ state: string }>(`execution-lifecycle:${s.binding.id}`)?.state, "waiting-unload");

  s.advance(60_001);
  Object.assign(s.desktop, { drainIdleExecution: async (_task: typeof ref, beforeRelease: () => void) => {
    drains++; ticket = Symbol("replacement-acquisition"); beforeRelease();
    return "waiting-unload" as const;
  } });
  await maintain(s.binding, matches);
  assert.equal(drains, 2);
  assert.equal(callbacks, 1, "a new ticket cannot inherit the old release callback");
  assert.equal(s.store.getValue<{ state: string }>(`execution-lifecycle:${s.binding.id}`)?.state, "unavailable");
});

test("orphan cleanup can run beside an unchanged read-only follower without closing it", async t => {
  let followerCloses = 0;
  const follower: TaskStateTransport = { readOnly: true,
    subscribe(task, onState) { return { task, readOnly: true,
      start: async () => { onState({ ...state([], "completed"), id: task.threadId }, true); },
      verifyOwner: async () => {}, close: () => { followerCloses++; } }; }, close() {},
  };
  const s = runtimeSetup(t, undefined, undefined, undefined, undefined, undefined, undefined, undefined, follower);
  await (s.runtime as unknown as { connectBinding(binding: Binding, task: typeof ref, intent: "observe"): Promise<void> })
    .connectBinding(s.binding, ref, "observe");
  const ticket = Symbol("original-legacy-acquisition");
  let drains = 0;
  Object.assign(s.desktop, { executionDrainSupported: () => true, pendingLegacyAcquisition: () => ticket,
    drainIdleExecution: async (_task: typeof ref, beforeRelease: () => void, assertScope?: () => void) => {
      drains++; beforeRelease(); assertScope?.(); return "waiting-unload" as const;
    } });
  const generation = s.store.streamGeneration(s.binding.id);
  await (s.runtime as unknown as { maintainExecutionLifecycle(binding: Binding,
    matches: () => boolean): Promise<void> }).maintainExecutionLifecycle(s.binding,
    () => s.store.streamGeneration(s.binding.id) === generation);
  assert.equal(drains, 1);
  assert.equal(followerCloses, 0);
  assert.equal(s.store.getValue<{ state: string }>(`execution-lifecycle:${s.binding.id}`)?.state, "waiting-unload");
  s.advance(60_001);
  Object.assign(s.desktop, { drainIdleExecution: async (_task: typeof ref, beforeRelease: () => void,
    assertScope?: () => void) => {
    drains++; beforeRelease();
    (s.runtime as unknown as { connectionAttempts: Map<string, symbol> }).connectionAttempts
      .set(s.binding.id, Symbol("replacement-follower"));
    assertScope?.();
    return "waiting-unload" as const;
  } });
  await (s.runtime as unknown as { maintainExecutionLifecycle(binding: Binding,
    matches: () => boolean): Promise<void> }).maintainExecutionLifecycle(s.binding,
    () => s.store.streamGeneration(s.binding.id) === generation);
  assert.equal(drains, 2);
  assert.equal(followerCloses, 0);
  assert.equal(s.store.getValue<{ state: string }>(`execution-lifecycle:${s.binding.id}`)?.state, "unavailable");
});

test("normal writer retirement permits its original unsubscribe wire guard", async t => {
  let closes = 0;
  const writer: TaskStateTransport = {
    subscribe(task, onState) { return { task,
      start: async () => { onState({ ...state([], "inProgress"), id: task.threadId }, true); },
      verifyOwner: async () => {}, close: () => { closes++; } }; }, close() {},
  };
  const s = runtimeSetup(t, undefined, writer);
  await (s.runtime as unknown as { connectBinding(binding: Binding, task: typeof ref): Promise<void> })
    .connectBinding(s.binding, ref);
  let wireGuards = 0;
  Object.assign(s.desktop, { executionDrainSupported: () => true,
    drainIdleExecution: async (_task: typeof ref, beforeRelease: () => void, assertScope?: () => void) => {
      beforeRelease(); assertScope?.(); wireGuards++; return "waiting-unload" as const;
    } });
  const generation = s.store.streamGeneration(s.binding.id);
  await (s.runtime as unknown as { maintainExecutionLifecycle(binding: Binding,
    matches: () => boolean): Promise<void> }).maintainExecutionLifecycle(s.binding,
    () => s.store.streamGeneration(s.binding.id) === generation);
  assert.equal(closes, 1);
  assert.equal(wireGuards, 1);
  assert.equal(s.store.getValue<{ state: string }>(`execution-lifecycle:${s.binding.id}`)?.state, "waiting-unload");
});

test("an old queued ACK does not let demanded outlive input preparation and suppress the next owner drain", async t => {
  let writerStarts = 0, writerCloses = 0, drainCalls = 0;
  const writer: TaskStateTransport = {
    subscribe(task, onState) {
      return { task, start: async () => { writerStarts++; onState({ ...state([], "inProgress"), id: task.threadId }, true); },
        verifyOwner: async () => {}, close: () => { writerCloses++; } };
    }, close() {},
  };
  const s = runtimeSetup(t, undefined, writer);
  s.store.setValue(`task-details:${s.binding.id}`, { status: "running", workspace: "/fixture", model: null,
    effort: null, nextModel: null, nextEffort: null, context: null });
  const operationId = "old-accepted-queue-ack";
  s.store.recordOperation(operationId, s.binding, "old-ack-inbox", s.binding.id, 1);
  s.store.finishOperation(operationId, "accepted");
  s.store.rememberQueuedInput(s.binding.id, operationId, "old-native-queue", 1);
  const desktop = s.desktop as unknown as { drainIdleExecution?:
    (task: typeof ref, beforeRelease: () => void) => Promise<"waiting-unload" | "released" | "blocked" | "unavailable"> };
  desktop.drainIdleExecution = async task => {
    drainCalls++;
    assert.equal(task.threadId, ref.threadId);
    return "blocked";
  };
  const currentBinding = s.store.getBinding(s.binding.id)!;
  const prepared = await (s.runtime as unknown as { prepareTaskInput(binding: Binding):
    Promise<{ close(): void; assertReady(): void }> }).prepareTaskInput(currentBinding);
  assert.equal(writerStarts, 1, "input preparation owns the existing command-capable route");
  const demanded = (s.runtime as unknown as { demanded: Set<string> }).demanded;
  const pendingReacquire = (s.runtime as unknown as { pendingReacquire: Set<string> }).pendingReacquire;
  assert.equal(demanded.has(s.binding.id), true);
  assert.equal(pendingReacquire.has(s.binding.id), true);

  await s.runtime.tick();
  assert.equal(drainCalls, 0, "owner proof waits while the input preparation scope is still active");
  prepared.close();
  assert.equal(pendingReacquire.has(s.binding.id), false, "scope completion clears only the in-flight reacquire marker");
  assert.equal(demanded.has(s.binding.id), true, "stale running details plus an old ACK must not disguise demand as live work");
  assert.equal(s.store.queuedInputs(s.binding.id).length, 1);

  s.advance(60_001);
  await s.runtime.tick();
  assert.equal(drainCalls, 1, "periodic maintenance still asks the original owner once input preparation is finished");
  assert.equal(writerCloses, 0, "a blocked owner proof does not release the writer");
  assert.equal(s.store.queuedInputs(s.binding.id).length, 1, "the drain proof never consumes the accepted receipt");
});

test("released writer lifecycle persists after close without a passive adapter or matching connection", async t => {
  let writerStarts = 0, writerCloses = 0, drainCalls = 0;
  const writer: TaskStateTransport = {
    subscribe(task, onState) {
      return { task, start: async () => { writerStarts++; onState({ ...state([], "completed"), id: task.threadId }, true); },
        verifyOwner: async () => {}, close: () => { writerCloses++; } };
    }, close() {},
  };
  const s = runtimeSetup(t, undefined, writer);
  s.store.setValue(`task-details:${s.binding.id}`, { status: "idle", workspace: "/fixture", model: null,
    effort: null, nextModel: null, nextEffort: null, context: null });
  const operationId = "released-writer-old-ack";
  s.store.recordOperation(operationId, s.binding, "released-writer-inbox", s.binding.id, 1);
  s.store.finishOperation(operationId, "accepted");
  s.store.rememberQueuedInput(s.binding.id, operationId, "released-writer-native-queue", 1);
  const desktop = s.desktop as unknown as { drainIdleExecution?:
    (task: typeof ref, beforeRelease: () => void) => Promise<"waiting-unload" | "released" | "blocked" | "unavailable"> };
  desktop.drainIdleExecution = async (_task, beforeRelease) => {
    drainCalls++;
    if (drainCalls === 1) { beforeRelease(); return "waiting-unload"; }
    return "released";
  };
  await (s.runtime as unknown as { connectBinding(binding: Binding, task: typeof ref): Promise<void> })
    .connectBinding(s.binding, ref);
  s.advance(60_001);
  await s.runtime.tick();
  assert.equal(drainCalls, 1);
  assert.equal(writerStarts, 1);
  assert.equal(writerCloses, 1, "the first backend proof closes the exact current stream");
  assert.equal(s.store.getValue<{ state: string }>(`execution-lifecycle:${s.binding.id}`)?.state, "waiting-unload");

  s.advance(60_001);
  await s.runtime.tick();
  assert.equal(drainCalls, 2, "the next lifecycle check runs with no matching writer connection");
  assert.equal(writerStarts, 1, "no passive adapter means the health path must not reacquire a writer");
  assert.equal(writerCloses, 1, "the already-closed stream is not closed twice");
  const released = s.store.getValue<{ taskKey: string; state: string; generation: number }>(`execution-lifecycle:${s.binding.id}`);
  assert.equal(released?.state, "released", "owner proof persists the released state after the stream disappears");
  assert.equal(released?.taskKey, taskKey(s.binding));
  assert.equal(released?.generation, s.store.streamGeneration(s.binding.id));
  assert.equal(s.store.queuedInputs(s.binding.id).length, 1, "release does not clear the old ACK");
});

test("persisted waiting or released lifecycle refuses legacy command start despite a healthy passive observer", async t => {
  for (const stateName of ["waiting-unload", "released"] as const) {
    let writerStarts = 0, passiveStarts = 0, passiveCloses = 0;
    const writer: TaskStateTransport = {
      subscribe(task, onState) {
        return { task, start: async () => { writerStarts++; onState({ ...state([], "completed"), id: task.threadId }, true); },
          verifyOwner: async () => {}, close: () => {} };
      }, close() {},
    };
    const passive: TaskStateTransport = {
      readOnly: true,
      subscribe(task, onState) {
        return { task, readOnly: true, start: async () => {
          passiveStarts++;
          onState({ ...state([], "completed"), id: task.threadId }, true);
        }, verifyOwner: async () => {}, close: () => { passiveCloses++; } };
      }, close() {},
    };
    const s = runtimeSetup(t, undefined, writer, undefined, undefined, undefined, undefined, undefined, passive);
    const generation = s.store.streamGeneration(s.binding.id);
    s.store.setValue(`execution-lifecycle:${s.binding.id}`, { taskKey: taskKey(s.binding), state: stateName,
      at: 100_000, generation });
    await s.runtime.tick();
    assert.equal(passiveStarts, 1, `${stateName} task remains available to passive observation`);
    assert.equal(writerStarts, 0);
    const prepare = (s.runtime as unknown as { prepareTaskInput(binding: Binding):
      Promise<{ close(): void; assertReady(): void }> }).prepareTaskInput;
    await assert.rejects(() => prepare.call(s.runtime, s.binding), ActionRejectedError,
      `${stateName} from the persisted prior runtime is not permission for a legacy writer start`);
    assert.equal(writerStarts, 0, "a healthy read-only observer never upgrades into a command writer");
    assert.equal(passiveCloses, 0, "the passive observer remains live after the refused command attempt");
  }
});

test("background recovery never starts the writer route for stale running or unresolved journal state", async t => {
  let writerStarts = 0;
  let passiveStarts = 0;
  const writer: TaskStateTransport = {
    subscribe(task, onState) {
      return { task, start: async () => { writerStarts++; onState(state(), true); },
        verifyOwner: async () => {}, close() {} };
    }, close() {},
  };
  const passive = {
    readOnly: true as const,
    subscribe(task: typeof ref) {
      return { task, readOnly: true as const, start: async () => { passiveStarts++; throw new TaskNotOpenError(); },
        verifyOwner: async () => {}, close() {} };
    }, close() {},
  };
  const s = runtimeSetup(t, undefined, writer, undefined, undefined, undefined, undefined, undefined, passive);
  s.store.setValue(`task-stream-mode:${s.binding.id}`, "attached");
  s.store.setValue(`task-details:${s.binding.id}`, { status: "running" });
  s.store.recordOperation("unknown-command", s.binding, "unknown-input", s.binding.id);
  await s.runtime.tick();
  assert.equal(passiveStarts, 1);
  assert.equal(writerStarts, 0);
});

test("idle native observation stays connected and is never recorded as a VK writer lease", async t => {
  let publish!: (snapshot: IpcObject, initial: boolean) => void;
  let closed = 0;
  const passive = {
    readOnly: true as const,
    subscribe(task: typeof ref, onState: typeof publish) {
      publish = onState;
      return { task, readOnly: true as const, start: async () => onState(state([], "completed"), true),
        verifyOwner: async () => {}, close() { closed++; } };
    }, close() {},
  };
  const s = runtimeSetup(t, undefined, passive, undefined, undefined, undefined, undefined, undefined, passive);
  await s.runtime.tick();
  assert.equal(closed, 0, "initial idle snapshot must not cancel a passive subscription");
  assert.equal(s.store.getValue<{ owner: string }>(`task-lease:${s.binding.id}`)?.owner, "external");
  const next = state([{ type: "userMessage", id: "native-input", clientId: "native-client", content: [{ type: "text", text: "From Desktop" }] },
    { type: "agentMessage", id: "native-progress", phase: "commentary", text: "Native progress" }]);
  const turn = ((next.turnHistory as IpcObject).history as IpcObject).entitiesByKey as IpcObject;
  turn.tail = { ...(turn.tail as IpcObject), turnId: "next-native-turn", turnStartedAtMs: 101_000 };
  s.advance(1_000);
  publish(next, false);
  await s.runtime.tick();
  assert.equal(closed, 0);
  assert.equal(s.store.getValue<{ owner: string }>(`task-lease:${s.binding.id}`)?.owner, "external");
  assert.ok([...s.sent, ...s.store.pendingDeliveries()].some(item => item.view.text.includes("From Desktop")));
});

for (const scenario of ["exact", "new-interruption", "missing-id", "rebound", "refused", "manual-start"] as const)
test(`restart recovery fences the captured turn and reports only a confirmed start: ${scenario}`, async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vkodex-owner-recovery-"));
  t.after(async () => { await rm(root, { recursive: true, force: true }); });
  const s = runtimeSetup(t, undefined, undefined, async () => "idle");
  s.store.setValue(`task-details:${s.binding.id}`, { status: "running" });
  if (scenario !== "missing-id") s.store.setValue(`activity:${s.binding.id}`, { turnId: "fixture-turn" });
  const intent = await captureRestartIntent(s.store, root, 1234);
  s.server.dataState = state([], "interrupted");
  s.desktop.inspectTask = async (_task, purpose) => {
    const details = taskDetails(s.server.dataState, purpose);
    if (scenario === "rebound") s.store.setValue(`stream-generation:${s.binding.id}`, intent.tasks[0]!.generation + 1);
    if (scenario === "manual-start") s.server.dataState = state();
    if (scenario === "new-interruption") return { ...details, interruptedTurnId: "new-turn" };
    return details;
  };
  // Use a separate command connection, as in Desktop. Its owner snapshot may
  // have advanced since inspection, even when the binding has not changed.
  const command = new Server();
  command.rejectStart = scenario === "refused";
  const task = { ...ref, title: "Fixture", workspace: "/fixture", updatedAt: 1 };
  const adapter = new ConnectedDesktopTasks({ listTasks: async () => [task], listProjects: async () => [] },
    () => new DesktopIpcClient(() => command, 100));
  s.desktop.submitWithReceipt = input => {
    command.dataState = s.server.dataState;
    return adapter.submitWithReceipt(input);
  };
  await s.runtime.recoverRestartIntent(root);
  await s.runtime.recoverRestartIntent(root);
  assert.equal(await readRestartIntent(root), null);
  assert.deepEqual(command.received.filter(m => m.method === "thread-follower-start-turn" || m.method === "thread-follower-steer-turn")
    .map(m => m.method), ["exact", "refused"].includes(scenario) ? ["thread-follower-start-turn"] : []);
  const notices = [...s.sent, ...s.store.pendingDeliveries()].filter(x => x.view.text.includes("Codex подтвердил новый ход"));
  assert.equal(notices.length, scenario === "exact" ? 1 : 0);
});

test("restart inbox replay cannot turn an old unguarded continuation into a normal prompt", async t => {
  const s = runtimeSetup(t);
  const input = { eventId: `restart-recovery:legacy:${s.binding.id}`, peerId: s.peerId, senderId: s.access.ownerId, text: "Continue" };
  s.store.receiveInput(input);
  let writes = 0;
  s.desktop.submitWithReceipt = async () => { writes++; return { mode: "start", turnId: "unexpected" }; };
  await s.runtime.handle({ ...input, restartTurnId: "now-known" });
  assert.equal(writes, 0);
  assert.equal(s.store.inputSettled(JSON.stringify([s.peerId, input.eventId])), true);
});

test("restart recovery does not resume a turn still active in a UI owner", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vkodex-owner-recovery-"));
  t.after(async () => { await rm(root, { recursive: true, force: true }); });
  const s = runtimeSetup(t, undefined, undefined, async () => "active");
  s.server.onFollow = () => s.server.snapshot();
  s.store.setValue(`task-details:${s.binding.id}`, { status: "running" });
  const intent = await captureRestartIntent(s.store, root, 1234);
  let inspected = false;
  s.desktop.inspectTask = async () => { inspected = true; throw new Error("Native resume must not run"); };
  await s.runtime.recoverRestartIntent(root);
  assert.equal(inspected, false);
  assert.equal(await readRestartIntent(root), null);
  assert.equal(s.store.inputSettled(JSON.stringify([s.peerId, `restart-recovery:${intent.id}:${s.binding.id}`])), false);
});

for (const [threadId, title] of [
  ["01a07930-dbba-77c2-8910-17bd61638e6f", "RaceLineCalc : work new 5 - MS/Steam publishing"],
  ["01a06325-d3d0-7052-b495-371fcb7a2887", "RaceLineCalc : work new 5 - android publishing"],
] as const) test(`reconcile-only restart never reacquires or continues ${title}`, async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vkodex-publishing-no-replay-"));
  t.after(async () => { await rm(root, { recursive: true, force: true }); });
  let ticks = 0; let profileReads = 0; let submissions = 0; let scalarProbes = 0;
  const s = runtimeSetup(t, undefined, undefined, async () => { scalarProbes++; return "idle"; });
  const binding = s.store.ensureBinding({ hostId: "local", threadId, title, sourceId: "primary", workspace: "/fixture", updatedAt: 1 });
  const peerId = s.peerId + 1;
  s.store.setChat(binding.id, peerId, 18);
  s.store.setValue(`task-details:${binding.id}`, { status: "running" });
  s.store.setValue(`activity:${binding.id}`, { turnId: "captured-publishing-turn" });
  const intent = await captureRestartIntent(s.store, root, 1234, 5000, "reconcile-only");
  const recoveryKey = JSON.stringify([peerId, `restart-recovery:${intent.id}:${binding.id}`]);
  s.store.claimInput(recoveryKey);
  const uncertain = threadId === "01a06325-d3d0-7052-b495-371fcb7a2887";
  s.store.finishInput(recoveryKey, uncertain);
  s.runtime.tick = async () => { ticks++; };
  s.desktop.inspectTask = async () => { profileReads++; return { status: "interrupted" } as never; };
  s.runtime.handle = async () => { submissions++; };

  const outcome = await s.runtime.recoverRestartIntent(root).then(() => null, (error: unknown) => error);

  assert.deepEqual({ ticks, profileReads, submissions, scalarProbes },
    { ticks: 0, profileReads: 0, submissions: 0, scalarProbes: 0 });
  assert.match(String(outcome), /waiting for 1 Codex task owner/i);
  assert.deepEqual(await readRestartIntent(root), intent);
  assert.equal(s.store.pendingDeliveries().some(item => item.view.text.includes("запрос на продолжение")), false);
  assert.equal(s.store.inputState(recoveryKey), uncertain ? "uncertain" : "done");
});

function readyManagedRestartOwner(store: BridgeStore, bindingId: string, threadId: string, ownerEpoch: string): void {
  const evidence = { backendGeneration: 1, registryRevision: 1,
    endpointRef: "123e4567-e89b-42d3-a456-426614174010",
    host: { pid: 101, birthTicks: "1" }, backend: { pid: 102, birthTicks: "2" } };
  const registering = store.claimManagedOwner(bindingId,
    { ownerEpoch, canonicalHome: "C:\\ManagedOwnerFixture", familyRoot: threadId, evidence });
  store.transitionManagedOwner(registering, "ready", evidence);
}

for (const proof of ["active", "settled", "unknown", "unclaimed"] as const) {
  test(`reconcile-only managed restart requires an exact ${proof} proof without profile actions`, async t => {
    const root = await mkdtemp(path.join(os.tmpdir(), "vkodex-managed-reconcile-"));
    t.after(async () => { await rm(root, { recursive: true, force: true }); });
    let proofs = 0;
    const s = runtimeSetup(t, undefined, undefined, undefined, undefined, undefined, undefined,
      async () => { proofs++; return proof; });
    s.store.setValue(`task-details:${s.binding.id}`, { status: "running" });
    s.store.setValue(`activity:${s.binding.id}`, { turnId: "fixture-turn" });
    readyManagedRestartOwner(s.store, s.binding.id, s.binding.threadId, "123e4567-e89b-42d3-a456-426614174000");
    const intent = await captureRestartIntent(s.store, root, 1234, 5000, "reconcile-only");
    s.runtime.tick = async () => assert.fail("No recovery maintenance");
    s.desktop.inspectTask = async () => assert.fail("No profile inspection");
    s.runtime.handle = async () => assert.fail("No synthetic dispatch");

    if (proof === "active" || proof === "settled") {
      await s.runtime.recoverRestartIntent(root);
      assert.equal(await readRestartIntent(root), null);
    } else {
      await assert.rejects(s.runtime.recoverRestartIntent(root), /waiting for 1 Codex task owner/i);
      assert.deepEqual(await readRestartIntent(root), intent);
    }
    assert.equal(proofs, 1);
  });
}

for (const mutation of ["detached-before-proof", "stream-during-proof", "peer-during-proof", "claim-aba-during-proof", "claim-at-archive"] as const) {
  test(`reconcile-only restart retains original work after ${mutation}`, async t => {
    const root = await mkdtemp(path.join(os.tmpdir(), "vkodex-reconcile-scope-"));
    t.after(async () => { await rm(root, { recursive: true, force: true }); });
    let proofs = 0;
    const changeClaim = () => {
      const owner = s.store.managedOwner(s.binding);
      assert.ok(owner);
      const unavailable = s.store.transitionManagedOwner(owner, "unavailable");
      s.store.transitionManagedOwner(unavailable, "ready");
    };
    const s = runtimeSetup(t, undefined, undefined, undefined, undefined, undefined, undefined,
      async () => {
        proofs++;
        if (mutation === "stream-during-proof") s.store.setValue(`stream-generation:${s.binding.id}`, 1);
        if (mutation === "peer-during-proof") s.store.setChat(s.binding.id, s.peerId + 1, 18);
        if (mutation === "claim-aba-during-proof") changeClaim();
        return "active";
      });
    s.store.setValue(`task-details:${s.binding.id}`, { status: "running" });
    s.store.setValue(`activity:${s.binding.id}`, { turnId: "fixture-turn" });
    readyManagedRestartOwner(s.store, s.binding.id, s.binding.threadId, "123e4567-e89b-42d3-a456-426614174000");
    const intent = await captureRestartIntent(s.store, root, 1234, 5000, "reconcile-only");
    if (mutation === "detached-before-proof") s.store.setAttached(s.binding.id, false);
    if (mutation === "claim-at-archive") {
      const atomic = s.store.atomic.bind(s.store);
      let changed = false;
      s.store.atomic = operation => {
        if (!changed) { changed = true; changeClaim(); }
        return atomic(operation);
      };
    }
    s.runtime.tick = async () => assert.fail("No recovery maintenance");
    s.desktop.inspectTask = async () => assert.fail("No profile inspection");
    s.runtime.handle = async () => assert.fail("No synthetic dispatch");

    await assert.rejects(s.runtime.recoverRestartIntent(root), /waiting for 1 Codex task owner/i);

    assert.equal(proofs, mutation === "detached-before-proof" ? 0 : 1);
    assert.deepEqual(await readRestartIntent(root), intent);
  });
}

test("reconcile-only retries never switch journals or enter the resume-interrupted path", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vkodex-reconcile-pinned-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const s = runtimeSetup(t);
  const intent = await captureRestartIntent(s.store, root, 1234);
  s.runtime.tick = async () => assert.fail("No recovery tick");
  s.runtime.handle = async () => assert.fail("No restart prompt");
  await s.runtime.recoverRestartIntent(root, { id: intent.id, version: 2 });
  await s.runtime.recoverRestartIntent(root, { id: randomUUID(), version: 1 });
  assert.deepEqual(await readRestartIntent(root), intent);
});

for (const outcome of ["unchanged", "reconnected", "claimed", "unconfirmed"] as const)
  test(`reconcile-only mixed restart retains both original identities until archival: ${outcome}`, async t => {
    const root = await mkdtemp(path.join(os.tmpdir(), "vkodex-reconcile-both-"));
    t.after(async () => { await rm(root, { recursive: true, force: true }); });
    const checks: string[] = [];
    const s = runtimeSetup(t, undefined, undefined, undefined, undefined, undefined, undefined,
      async (task, snapshot) => {
        checks.push("managed:" + task.threadId + ":" + snapshot.activeTurnId);
        return "settled";
      }, undefined, undefined, undefined, async (task, turn) => {
        checks.push("native:" + task.threadId + ":" + turn);
        if (outcome === "claimed") readyManagedRestartOwner(s.store, s.binding.id, s.binding.threadId, randomUUID());
        if (outcome === "unconfirmed") return null;
        let reads = 0;
        return () => outcome !== "reconnected" || ++reads === 1;
      });
    const second = s.store.ensureBinding({ hostId: "local", threadId: "managed", title: "Second", workspace: "/fixture", updatedAt: 1 });
    s.store.setChat(second.id, s.peerId + 1, 18);
    readyManagedRestartOwner(s.store, second.id, second.threadId, randomUUID());
    for (const binding of [s.binding, second]) {
      s.store.setValue(`task-details:${binding.id}`, { status: "running" });
      s.store.setValue(`activity:${binding.id}`, { turnId: "turn-" + binding.threadId });
    }
    const intent = await captureRestartIntent(s.store, root, 1234, 5000, "reconcile-only");
    assert.equal(intent.tasks.length, 2);
    s.runtime.tick = async () => assert.fail("No recovery tick");
    s.runtime.handle = async () => assert.fail("No restart prompt");
    s.desktop.inspectTask = async () => assert.fail("No profile reads");
    if (outcome === "unchanged") {
      await s.runtime.recoverRestartIntent(root);
      assert.equal(await readRestartIntent(root), null);
    } else {
      await assert.rejects(s.runtime.recoverRestartIntent(root), /waiting for 1 Codex task owner/i);
      assert.deepEqual(await readRestartIntent(root), intent);
    }
    assert.deepEqual(checks.sort(), ["managed:managed:turn-managed", `native:${s.binding.threadId}:turn-${s.binding.threadId}`]);
    assert.deepEqual(s.follows(), []);
    assert.equal(s.store.pendingDeliveries().length, 0);
  });

test("reconcile-only recovery is single-flight and rechecks all claims at archival", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vkodex-reconcile-singleflight-"));
  t.after(async () => { await rm(root, { recursive: true, force: true }); });
  let release!: () => void;
  let entered!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const started = new Promise<void>(resolve => { entered = resolve; });
  let proofs = 0;
  const s = runtimeSetup(t, undefined, undefined, undefined, undefined, undefined, undefined,
    async () => {
      proofs++;
      if (proofs === 1) { entered(); await gate; }
      else {
        const previous = s.store.managedOwner(s.binding);
        assert.ok(previous);
        s.store.transitionManagedOwner(previous, "unavailable");
      }
      return "active";
    });
  const second = s.store.ensureBinding({ hostId: "local", threadId: "fixture-task-two", title: "Second", workspace: "/fixture", updatedAt: 1 });
  s.store.setChat(second.id, s.peerId + 1, 18);
  for (const binding of [s.binding, second]) {
    s.store.setValue(`task-details:${binding.id}`, { status: "running" });
    s.store.setValue(`activity:${binding.id}`, { turnId: "fixture-turn" });
    readyManagedRestartOwner(s.store, binding.id, binding.threadId, "123e4567-e89b-42d3-a456-426614174000");
  }
  const intent = await captureRestartIntent(s.store, root, 1234, 5000, "reconcile-only");
  const first = s.runtime.recoverRestartIntent(root);
  const outcome = assert.rejects(first, /waiting for 1 Codex task owner/i);
  await started;
  assert.equal(s.runtime.recoverRestartIntent(root), first);
  release();
  await outcome;
  assert.equal(proofs, 2);
  assert.deepEqual(await readRestartIntent(root), intent);
});

test("managed restart recovery keeps an active intent when its exact managed turn is unknown", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vkodex-managed-restart-unknown-"));
  t.after(async () => { await rm(root, { recursive: true, force: true }); });
  let inspected = 0;
  const ownerEpoch = "123e4567-e89b-42d3-a456-426614174000";
  const s = runtimeSetup(t, undefined, undefined, undefined, undefined, undefined, undefined,
    async (task, snapshot) => {
      assert.equal(task.threadId, s.binding.threadId);
      assert.equal(snapshot.ownerEpoch, ownerEpoch);
      assert.equal(snapshot.activeTurnId, "fixture-turn");
      assert.equal(snapshot.ownerClaimRevision, 1);
      return "unknown";
    });
  s.store.setValue(`task-details:${s.binding.id}`, { status: "running" });
  s.store.setValue(`activity:${s.binding.id}`, { turnId: "fixture-turn" });
  readyManagedRestartOwner(s.store, s.binding.id, s.binding.threadId, ownerEpoch);
  const intent = await captureRestartIntent(s.store, root, 1234);
  s.desktop.inspectTask = async () => {
    inspected++;
    return { status: "completed" } as never;
  };

  await assert.rejects(s.runtime.recoverRestartIntent(root), /waiting for 1 Codex task owner/i);

  assert.equal(inspected, 0);
  assert.deepEqual(await readRestartIntent(root), intent);
  assert.equal(s.store.inputSettled(JSON.stringify([s.peerId, `restart-recovery:${intent.id}:${s.binding.id}`])), false);
});

test("managed restart recovery archives an active exact managed turn without inspecting or continuing it", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vkodex-managed-restart-active-"));
  t.after(async () => { await rm(root, { recursive: true, force: true }); });
  let inspected = 0;
  const ownerEpoch = "123e4567-e89b-42d3-a456-426614174001";
  const s = runtimeSetup(t, undefined, undefined, undefined, undefined, undefined, undefined,
    async () => "active");
  s.store.setValue(`task-details:${s.binding.id}`, { status: "running" });
  s.store.setValue(`activity:${s.binding.id}`, { turnId: "fixture-turn" });
  readyManagedRestartOwner(s.store, s.binding.id, s.binding.threadId, ownerEpoch);
  const intent = await captureRestartIntent(s.store, root, 1234);
  s.desktop.inspectTask = async () => {
    inspected++;
    return { status: "completed" } as never;
  };

  await s.runtime.recoverRestartIntent(root);

  assert.equal(inspected, 0);
  assert.equal(await readRestartIntent(root), null);
  assert.equal(s.store.inputSettled(JSON.stringify([s.peerId, `restart-recovery:${intent.id}:${s.binding.id}`])), false);
});

test("managed restart recovery retains intent if claim changes after active-turn proof", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vkodex-managed-restart-revision-"));
  t.after(async () => { await rm(root, { recursive: true, force: true }); });
  const ownerEpoch = "123e4567-e89b-42d3-a456-426614174002";
  let inspected = false;
  const s = runtimeSetup(t, undefined, undefined, undefined, undefined, undefined, undefined,
    async () => {
      const current = s.store.managedOwner(s.binding);
      assert.ok(current);
      s.store.transitionManagedOwner(current, "unavailable");
      return "active";
    });
  s.store.setValue(`task-details:${s.binding.id}`, { status: "running" });
  s.store.setValue(`activity:${s.binding.id}`, { turnId: "fixture-turn" });
  readyManagedRestartOwner(s.store, s.binding.id, s.binding.threadId, ownerEpoch);
  const intent = await captureRestartIntent(s.store, root, 1234);
  s.desktop.inspectTask = async () => { inspected = true; return { status: "completed" } as never; };

  await assert.rejects(s.runtime.recoverRestartIntent(root), /waiting for 1 Codex task owner/i);

  assert.equal(inspected, false);
  assert.deepEqual(await readRestartIntent(root), intent);
});

test("managed restart recovery rechecks earlier proofs before archiving a multi-task intent", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vkodex-managed-restart-multi-"));
  t.after(async () => { await rm(root, { recursive: true, force: true }); });
  const ownerEpoch = "123e4567-e89b-42d3-a456-426614174003";
  let first: import("../src/core/codex-tasks.js").TaskRef | null = null;
  let seen = 0;
  const s = runtimeSetup(t, undefined, undefined, undefined, undefined, undefined, undefined,
    async task => {
      seen++;
      if (first === null) { first = task; return "active"; }
      const previous = s.store.managedOwner(first);
      assert.ok(previous);
      s.store.transitionManagedOwner(previous, "unavailable");
      return "active";
    });
  const second = s.store.ensureBinding({ hostId: "local", threadId: "fixture-task-two",
    title: "Second", workspace: "/fixture", updatedAt: 1 });
  s.store.setChat(second.id, s.peerId + 1, 18);
  for (const binding of [s.binding, second]) {
    s.store.setValue(`task-details:${binding.id}`, { status: "running" });
    s.store.setValue(`activity:${binding.id}`, { turnId: "fixture-turn" });
    readyManagedRestartOwner(s.store, binding.id, binding.threadId, ownerEpoch);
  }
  const intent = await captureRestartIntent(s.store, root, 1234);
  s.desktop.inspectTask = async () => assert.fail("Desktop must not inspect managed restart tasks");

  await assert.rejects(s.runtime.recoverRestartIntent(root), /waiting for 1 Codex task owner/i);

  assert.equal(seen, 2);
  assert.deepEqual(await readRestartIntent(root), intent);
});

test("retired managed restart snapshot never falls through to Desktop continuation", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vkodex-managed-restart-retired-"));
  t.after(async () => { await rm(root, { recursive: true, force: true }); });
  const ownerEpoch = "123e4567-e89b-42d3-a456-426614174004";
  let inspected = false;
  const s = runtimeSetup(t, undefined, undefined, undefined, undefined, undefined, undefined,
    async () => "unclaimed");
  s.store.setValue(`task-details:${s.binding.id}`, { status: "running" });
  s.store.setValue(`activity:${s.binding.id}`, { turnId: "fixture-turn" });
  readyManagedRestartOwner(s.store, s.binding.id, s.binding.threadId, ownerEpoch);
  const intent = await captureRestartIntent(s.store, root, 1234);
  const current = s.store.managedOwner(s.binding);
  assert.ok(current);
  s.store.retireManagedOwner(s.store.transitionManagedOwner(current, "handoff_pending"));
  s.desktop.inspectTask = async () => { inspected = true; return { status: "interrupted" } as never; };

  await assert.rejects(s.runtime.recoverRestartIntent(root), /waiting for 1 Codex task owner/i);

  assert.equal(inspected, false);
  assert.deepEqual(await readRestartIntent(root), intent);
  assert.equal(s.store.inputSettled(JSON.stringify([s.peerId, `restart-recovery:${intent.id}:${s.binding.id}`])), false);
});

test("a slow native observer start does not stall the bridge update or start duplicate subscriptions", async t => {
  let release!: () => void;
  const resumed = new Promise<void>(resolve => { release = resolve; });
  let entered!: () => void;
  const startEntered = new Promise<void>(resolve => { entered = resolve; });
  let subscriptions = 0;
  const transport: TaskStateTransport = {
    readOnly: true,
    subscribe(task, onState) {
      subscriptions++;
      entered();
      let closed = false;
      return {
        task,
        readOnly: true,
        start: async () => { await resumed; if (!closed) onState(state([], "completed"), true); },
        verifyOwner: async () => { if (closed) throw new Error("closed"); },
        close: () => { closed = true; },
      };
    },
    close() {},
  };
  const s = runtimeSetup(t, undefined, transport);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([s.runtime.tick(false), new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("bridge tick waited for native observer")), 250);
    })]);
    clearTimeout(timer); timer = undefined;
    await Promise.race([startEntered, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("native observation was not scheduled")), 250);
    })]);
    clearTimeout(timer); timer = undefined;
    await s.runtime.tick(false);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(subscriptions, 1);
  } finally { clearTimeout(timer); release(); }
});

test("bridge publishes agent-initiated commentary without a user item or goal lookup", async t => {
  let publish!: (state: IpcObject, initial: boolean) => void;
  const transport: TaskStateTransport = {
    readOnly: true,
    subscribe(task, onState) {
      publish = onState;
      return { task, readOnly: true, start: async () => onState(state(), true), verifyOwner: async () => {}, close: () => {} };
    },
    close() {},
  };
  const s = runtimeSetup(t, undefined, transport);
  await tickAndObserveDelivery(s.runtime);
  publish(state([{ type: "functionCallOutput", id: "agent-signal" },
    { type: "agentMessage", id: "signal-progress", phase: "commentary", text: "Agent-triggered progress" }]), false);
  s.advance(3_000);
  await tickAndObserveDelivery(s.runtime);
  assert.ok(s.sent.some(item => item.view.text === "Agent-triggered progress"));
  assert.equal(s.sent.some(item => item.view.text.startsWith("## user request")), false);
});

test("bridge releases goal continuation commentary without inventing a user request", async t => {
  let publish!: (state: IpcObject, initial: boolean) => void;
  const transport: TaskStateTransport = {
    readOnly: true,
    subscribe(task, onState) {
      publish = onState;
      return { task, readOnly: true, start: async () => onState(state(), true), verifyOwner: async () => {}, close: () => {} };
    },
    close() {},
  };
  const goal: import("../src/desktop/contracts.js").TaskGoal = {
    threadId: ref.threadId, objective: "Finish the fixture", status: "active", tokenBudget: null,
    tokensUsed: 0, timeUsedSeconds: 0, createdAt: 1, updatedAt: 1,
  };
  const s = runtimeSetup(t, undefined, transport, undefined, {
    get: async () => goal,
    set: async () => goal,
    clear: async () => true,
  });
  await s.runtime.tick();
  publish(state([{ type: "agentMessage", id: "goal-progress", phase: "commentary", text: "Autonomous progress" }]), false);
  s.advance(3_000);
  for (let attempt = 0; attempt < 20 && !s.sent.some(item => item.view.text === "Autonomous progress"); attempt++) {
    await new Promise<void>(resolve => setImmediate(resolve));
    await s.runtime.tick(false);
  }
  assert.ok(s.sent.some(item => item.view.text === "Autonomous progress"));
  assert.equal(s.sent.some(item => item.view.text.startsWith("## user request")), false);
});

test("bridge publishes direct app progress with no accessible rollout and explains a late input", async t => {
  let publish!: (state: IpcObject, initial: boolean) => void;
  const transport: TaskStateTransport = {
    readOnly: true,
    subscribe(task, onState) {
      publish = onState;
      return { task, readOnly: true, start: async () => onState(state(), true), verifyOwner: async () => {}, close: () => {} };
    },
    close() {},
  };
  const s = runtimeSetup(t, undefined, transport);
  await s.runtime.tick();
  publish(state([{ type: "agentMessage", id: "app-progress", phase: "commentary", text: "Direct app progress" }]), false);
  s.advance(3_000);
  for (let attempt = 0; attempt < 20 && !s.sent.some(item => item.view.text === "Direct app progress"); attempt++) {
    await new Promise<void>(resolve => setImmediate(resolve));
    await s.runtime.tick(false);
  }
  assert.ok(s.sent.some(item => item.view.text === "Direct app progress"));
  assert.equal(s.sent.some(item => item.view.text.startsWith("## user request")), false);
  publish(state([{ type: "userMessage", id: "different-native-id", content: [{ type: "text", text: "Continue the task" }] },
    { type: "agentMessage", id: "app-progress", phase: "commentary", text: "Direct app progress" }]), false);
  for (let attempt = 0; attempt < 20 && !s.sent.some(item => item.view.text === "Вход этого хода:\n\nContinue the task"); attempt++) {
    await new Promise<void>(resolve => setImmediate(resolve));
    await s.runtime.tick(false);
  }
  assert.equal(s.sent.filter(item => item.view.text === "Вход этого хода:\n\nContinue the task").length, 1);
});

test("rollout fallback publishes commentary without knowing the initiation source", async t => {
  const turnId = "goal-turn";
  let polled = false;
  const history: TaskHistoryRecovery = {
    enable() {}, disable() {},
    async poll() {
      if (polled) return null;
      polled = true;
      return { events: [{ type: "progress" as const, id: "goal-progress", turnId, text: "Fallback progress" }],
        historyRebuilt: false, checkpoint: { since: 100_000, activeAtAttach: [], active: [], seen: {} }, failure: null };
    },
  };
  const s = runtimeSetup(t, undefined, undefined, undefined, undefined, history);
  s.store.setValue(`task-details:${s.binding.id}`, { title: "Fixture", status: "running", workspace: "/fixture",
    model: null, effort: null, nextModel: null, nextEffort: null, context: null });
  await (s.runtime as unknown as { mirrorRolloutFallback(binding: Binding): Promise<void> })
    .mirrorRolloutFallback(s.store.getBinding(s.binding.id)!);
  s.advance(3_000);
  await s.runtime.tick();
  for (let attempt = 0; attempt < 20 && !s.sent.some(item => item.view.text === "Fallback progress"); attempt++) {
    await new Promise<void>(resolve => setImmediate(resolve));
  }
  assert.ok(s.sent.some(item => item.view.text === "Fallback progress"));
});

const rolloutFinal = (timestamp: number, id: string, turnId: string, text: string) => JSON.stringify({
  timestamp: new Date(timestamp).toISOString(), type: "response_item",
  payload: { type: "message", id, role: "assistant", phase: "final_answer",
    content: [{ type: "output_text", text }], internal_chat_message_metadata_passthrough: { turn_id: turnId } },
}) + "\n";

test("periodic detached observation forwards native input before commentary without reacquiring a writer", async t => {
  const s = runtimeSetup(t);
  const root = await mkdtemp(path.join(os.tmpdir(), "vkodex-fallback-"));
  const rolloutPath = path.join(root, "rollout.jsonl");
  await writeFile(rolloutPath, "");
  s.store.ensureBinding({ ...ref, title: "Fixture", workspace: "/fixture", updatedAt: 1, rolloutPath });
  s.store.setValue(`projection:${s.binding.id}`, { since: 90_000, lastObservedAt: 100_000,
    activeAtAttach: [], active: [], seen: {}, rolloutPath: comparablePath(rolloutPath) });
  s.store.setValue(`task-stream-mode:${s.binding.id}`, "detached");
  s.store.setValue(`task-details:${s.binding.id}`, { title: "Fixture", status: "idle", workspace: "/fixture",
    model: null, effort: null, nextModel: null, nextEffort: null, context: null });
  s.desktop.listTasks = async () => [{ ...ref, title: "Fixture", workspace: "/fixture", updatedAt: 1, rolloutPath }];
  await s.runtime.tick();
  const user = JSON.stringify({ timestamp: new Date(101_000).toISOString(), type: "event_msg",
    payload: { type: "item_completed", turn_id: "native-turn", item: { type: "UserMessage", id: "native-user",
      client_id: "native-client", content: [{ type: "text", text: "Native request" }] } } }) + "\n";
  const progress = JSON.parse(rolloutFinal(101_001, "native-progress", "native-turn", "Native progress"));
  progress.payload.phase = "commentary";
  await appendFile(rolloutPath, user + JSON.stringify(progress) + "\n");
  s.advance(1_001);
  await s.runtime.tick();
  const output = [...s.sent.map(item => item.view.text), ...s.store.pendingDeliveries().map(item => item.view.text)];
  assert.deepEqual(output.filter(text => text.includes("Native request") || text === "Native progress"),
    ["## user request\n\nNative request", "Native progress"]);
  assert.equal(s.server.received.some(message => String(message.method).startsWith("thread-follower")), false);
  s.advance(1_001);
  await s.runtime.tick();
  assert.equal([...s.sent, ...s.store.pendingDeliveries()].filter(item => item.view.text.includes("Native request")).length, 1);
});

test("native client identity deduplicates fallback and live input without merging identical steering text", t => {
  const s = runtimeSetup(t);
  const mirror = new TaskMirror(s.store);
  mirror.accept(s.binding.id, { type: "user", id: "rollout-user", turnId: "native-turn", operationId: "native-client", text: "Repeat" });
  mirror.accept(s.binding.id, { type: "user", id: "live-user", turnId: "native-turn", operationId: "native-client", text: "Repeat" });
  mirror.accept(s.binding.id, { type: "user", id: "second-steer", turnId: "native-turn", operationId: "different-client", text: "Repeat" });
  mirror.accept(s.binding.id, { type: "user", id: "new-turn-user", turnId: "different-turn", operationId: "native-client", text: "Repeat" });
  assert.deepEqual(s.store.pendingDeliveries().filter(item => item.view.text.includes("Repeat")).map(item => item.key),
    ["rollout-user", "second-steer", "new-turn-user"].map(id => `event:${s.binding.id}:${id}:0`));
});

test("edited input suppression also remembers its native client identity across owner catch-up", t => {
  const s = runtimeSetup(t);
  const mirror = new TaskMirror(s.store);
  s.store.expectEditedUser(s.binding.id, "Replacement request");
  mirror.accept(s.binding.id, { type: "user", id: "rollout-edited-user", turnId: "edited-turn", operationId: "edited-client", text: "Replacement request" });
  mirror.accept(s.binding.id, { type: "user", id: "live-edited-user", turnId: "edited-turn", operationId: "edited-client", text: "Replacement request" });
  assert.equal(s.store.pendingDeliveries().some(item => item.view.text.includes("Replacement request")), false);
});

test("rollout fallback catches a final written between stream failure and the first poll", async t => {
  const s = runtimeSetup(t);
  const root = await mkdtemp(path.join(os.tmpdir(), "vkodex-fallback-"));
  const rolloutPath = path.join(root, "rollout.jsonl");
  await writeFile(rolloutPath, rolloutFinal(80_000, "old-final", "old-turn", "Old answer"));
  const binding = s.store.ensureBinding({ ...ref, title: "Fixture", workspace: "/fixture", updatedAt: 1, rolloutPath });
  s.store.setValue(`task-details:${binding.id}`, {
    title: "Fixture", status: "failed", failure: "systemError", workspace: "/fixture",
    model: "gpt-5.6-sol", effort: "high", nextModel: "gpt-5.6-sol", nextEffort: "high", context: null,
  });
  const fallback = s.runtime as unknown as {
    enableRolloutFallback(binding: Binding): void;
    mirrorRolloutFallback(binding: Binding): Promise<void>;
  };
  fallback.enableRolloutFallback(binding); // Stream fails at 100_000.
  await appendFile(rolloutPath, rolloutFinal(101_000, "new-final", "new-turn", "Recovered answer"));
  s.advance(2_000); // First disk poll happens after the final was written.
  await fallback.mirrorRolloutFallback(binding);
  const deliveries = s.store.pendingDeliveries().map(delivery => delivery.view.text);
  assert.ok(deliveries.some(text => text.includes("Recovered answer")));
  assert.ok(deliveries.every(text => !text.includes("Old answer")));
  const details = s.store.getValue<{ status: string; failure?: string }>(`task-details:${binding.id}`);
  assert.equal(details?.status, "idle");
  assert.equal(details?.failure, undefined);
});

test("rollout start keeps the VK activity indicator alive during live reconnect attempts", async t => {
  const s = runtimeSetup(t);
  const root = await mkdtemp(path.join(os.tmpdir(), "vkodex-rollout-activity-"));
  const rolloutPath = path.join(root, "rollout.jsonl");
  const binding = s.store.ensureBinding({ ...ref, title: "Fixture", workspace: "/fixture", updatedAt: 1, rolloutPath });
  const record = (at: number, type: string) => JSON.stringify({
    timestamp: new Date(at).toISOString(), type: "event_msg", payload: { type, turn_id: "current-turn" },
  }) + "\n";
  const fallback = s.runtime as unknown as {
    enableRolloutFallback(binding: Binding): void;
    mirrorRolloutFallback(binding: Binding): Promise<void>;
    closeSubscription(bindingId: string): void;
    activity: { tick(): void };
  };
  await writeFile(rolloutPath, record(100_100, "task_started"));
  fallback.enableRolloutFallback(binding);
  await fallback.mirrorRolloutFallback(binding);
  const activity = () => s.store.getValue<{ status: string; turnId: string; key: string }>(`activity:${binding.id}`);
  assert.equal(activity()?.status, "running");
  assert.equal(activity()?.turnId, "current-turn");
  const activityKey = activity()!.key;
  const initial = s.store.pendingDeliveries().find(row => row.key === activityKey)?.view.text;
  assert.match(initial ?? "", /думаю/u);

  fallback.closeSubscription(binding.id);
  s.advance(21_000);
  fallback.activity.tick();
  assert.equal(activity()?.status, "running");
  const refreshed = s.store.pendingDeliveries().find(row => row.key === activityKey)?.view.text;
  assert.match(refreshed ?? "", /думаю/u);
  assert.notEqual(refreshed, initial);

  await appendFile(rolloutPath, record(121_100, "task_complete"));
  await fallback.mirrorRolloutFallback(binding);
  assert.equal(activity()?.status, "idle");
  s.advance(21_000);
  fallback.activity.tick();
  assert.equal(activity()?.status, "idle");
});

test("rollout activity recovers an unfinished turn at a saved cursor without repeating history", async t => {
  const s = runtimeSetup(t);
  const root = await mkdtemp(path.join(os.tmpdir(), "vkodex-rollout-active-restore-"));
  const rolloutPath = path.join(root, "rollout.jsonl");
  const binding = s.store.ensureBinding({ ...ref, title: "Fixture", workspace: "/fixture", updatedAt: 1, rolloutPath });
  await writeFile(rolloutPath, JSON.stringify({
    timestamp: new Date(99_000).toISOString(), type: "event_msg", payload: { type: "task_started", turn_id: "current-turn" },
  }) + "\n");
  const old = new RolloutTailer();
  await old.poll(binding, 0);
  s.store.setValue(`projection:${binding.id}`, {
    since: 90_000, lastObservedAt: 100_000, activeAtAttach: [], active: [], seen: {}, semanticByIdentity: {},
    rolloutPath, rolloutCursor: old.durableCursor(binding),
  });
  const fallback = s.runtime as unknown as {
    enableRolloutFallback(binding: Binding): void;
    mirrorRolloutFallback(binding: Binding): Promise<void>;
  };
  fallback.enableRolloutFallback(binding);
  await fallback.mirrorRolloutFallback(binding);
  const messages = s.store.pendingDeliveries();
  assert.equal(messages.length, 1);
  assert.equal(messages[0]?.kind, "activity");
  assert.equal(s.store.getValue<{ turnId: string }>(`activity:${binding.id}`)?.turnId, "current-turn");
  assert.match(messages[0]?.view.text ?? "", /думаю/u);
});

test("rollout fallback recovers an accepted VK turn that finished before reconnection", async t => {
  const s = runtimeSetup(t);
  const root = await mkdtemp(path.join(os.tmpdir(), "vkodex-fallback-"));
  const rolloutPath = path.join(root, "rollout.jsonl");
  await writeFile(rolloutPath, rolloutFinal(80_000, "old-final", "old-turn", "Old answer")
    + rolloutFinal(95_000, "accepted-final", "accepted-turn", "Accepted answer"));
  const binding = s.store.ensureBinding({ ...ref, title: "Fixture", workspace: "/fixture", updatedAt: 1, rolloutPath });
  s.store.recordOperation("accepted-operation", binding, "vk-inbox", binding.id, 90_000);
  s.store.finishOperation("accepted-operation", "accepted");
  s.store.rememberAcceptedTurn(binding.id, "accepted-turn", "accepted-operation");
  assert.equal(s.store.oldestAcceptedTurnAt(binding.id), 90_000);
  const fallback = s.runtime as unknown as {
    enableRolloutFallback(binding: Binding): void;
    mirrorRolloutFallback(binding: Binding): Promise<void>;
  };
  fallback.enableRolloutFallback(binding); // Fresh process only notices the failure at 100_000.
  await fallback.mirrorRolloutFallback(binding);
  const deliveries = s.store.pendingDeliveries().map(delivery => delivery.view.text);
  assert.ok(deliveries.some(text => text.includes("Accepted answer")));
  assert.ok(deliveries.every(text => !text.includes("Old answer")));
  assert.deepEqual(s.store.acceptedTurns(binding.id), []);
});

test("rollout fallback rebases a rebuilt branch and resumes new events without replay", async t => {
  const s = runtimeSetup(t);
  const root = await mkdtemp(path.join(os.tmpdir(), "vkodex-fallback-"));
  const originalPath = path.join(root, "original.jsonl");
  const rebuiltPath = path.join(root, "rebuilt.jsonl");
  await writeFile(rebuiltPath, rolloutFinal(101_000, "rewritten-final", "rewritten-turn", "Previously delivered answer")
    + rolloutFinal(102_000, "accepted-final", "accepted-turn", "New accepted answer")
    + rolloutFinal(103_000, "direct-final", "direct-turn", "New direct answer during rebase"));
  const binding = s.store.ensureBinding({ ...ref, title: "Fixture", workspace: "/fixture", updatedAt: 1, rolloutPath: rebuiltPath });
  s.store.setValue(`projection:${binding.id}`, {
    since: 80_000, lastObservedAt: 90_000, activeAtAttach: [],
    // The rebuilt branch repeats this previously projected turn under the
    // same item identity. A later direct turn must still cross the rebase.
    seen: { '["rewritten-turn","final","rewritten-final"]': "known" }, semanticByIdentity: {}, rolloutPath: originalPath,
  });
  s.store.recordOperation("accepted-operation", binding, "vk-inbox", binding.id, 95_000);
  s.store.finishOperation("accepted-operation", "accepted");
  s.store.rememberAcceptedTurn(binding.id, "accepted-turn", "accepted-operation");
  const fallback = s.runtime as unknown as {
    enableRolloutFallback(binding: Binding): void;
    mirrorRolloutFallback(binding: Binding): Promise<void>;
  };
  fallback.enableRolloutFallback(binding);
  s.advance(3_000);
  await fallback.mirrorRolloutFallback(binding);
  const deliveries = s.store.pendingDeliveries().map(delivery => delivery.view.text);
  assert.ok(deliveries.every(text => !text.includes("Previously delivered answer")));
  assert.ok(deliveries.some(text => text.includes("New accepted answer")));
  assert.ok(deliveries.some(text => text.includes("New direct answer during rebase")));
  assert.deepEqual(s.store.acceptedTurns(binding.id), []);
  assert.equal(s.store.getValue(`rollout-failure:${binding.id}`), null);
  assert.equal(s.store.getValue<{ rolloutPath?: string }>(`projection:${binding.id}`)?.rolloutPath, comparablePath(rebuiltPath));

  await appendFile(rebuiltPath, rolloutFinal(106_000, "new-direct-final", "new-direct-turn", "New direct answer"));
  s.advance(1_001);
  await fallback.mirrorRolloutFallback(binding);
  assert.ok(s.store.pendingDeliveries().some(delivery => delivery.view.text.includes("New direct answer")));
});

test("rollout fallback does not rebase a paginated edit behind its durable boundary", async t => {
  const s = runtimeSetup(t);
  const root = await mkdtemp(path.join(os.tmpdir(), "vkodex-edited-rotation-"));
  const oldPath = path.join(root, "original.jsonl");
  const newPath = path.join(root, "edited.jsonl");
  const first = JSON.stringify({ ordinal: 0, timestamp: new Date(80_000).toISOString(), type: "session_meta",
    payload: { id: ref.threadId, history_mode: "paginated" } }) + "\n";
  await writeFile(oldPath, first + rolloutFinal(90_000, "old-final", "old-turn", "Already delivered"));
  const tailer = new RolloutTailer();
  await tailer.poll({ ...ref, rolloutPath: oldPath }, 0);
  const cursor = tailer.durableCursor({ ...ref, rolloutPath: oldPath });
  assert.ok(cursor);
  await writeFile(newPath, JSON.stringify({ ordinal: 1, timestamp: new Date(101_000).toISOString(), type: "session_meta",
    payload: { id: ref.threadId, history_mode: "paginated", history_base: {
      thread_id: ref.threadId, end_ordinal_exclusive: 1, end_byte_offset: Buffer.byteLength(first),
    } } }) + "\n" + rolloutFinal(102_000, "edited-final", "edited-turn", "Replacement after edit"));
  const binding = s.store.ensureBinding({ ...ref, title: "Fixture", workspace: "/fixture", updatedAt: 1, rolloutPath: newPath });
  const checkpoint = { since: 80_000, lastObservedAt: 90_000, activeAtAttach: [], active: [],
    seen: { '["old-turn","final","old-final"]': "known" }, rolloutPath: comparablePath(oldPath), rolloutCursor: cursor };
  s.store.setValue(`projection:${binding.id}`, checkpoint);
  const fallback = s.runtime as unknown as {
    enableRolloutFallback(binding: Binding): void;
    mirrorRolloutFallback(binding: Binding): Promise<void>;
  };
  fallback.enableRolloutFallback(binding);
  s.advance(3_000);
  await fallback.mirrorRolloutFallback(binding);
  assert.equal(s.store.pendingDeliveries().some(item => item.view.text.includes("Replacement after edit")), false);
  assert.deepEqual(s.store.getValue(`projection:${binding.id}`), checkpoint);
  assert.equal(s.store.getValue<{ kind: string }>(`rollout-failure:${binding.id}`)?.kind, "lineageUnverified");
});

test("paginated rotation admits a contiguous anchored source but rejects a changed old source", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vkodex-anchored-rotation-"));
  const oldPath = path.join(root, "old.jsonl");
  const newPath = path.join(root, "new.jsonl");
  const old = JSON.stringify({ ordinal: 0, timestamp: new Date(80_000).toISOString(), type: "session_meta",
    payload: { id: ref.threadId, history_mode: "paginated" } }) + "\n"
    + JSON.stringify({ ordinal: 1, ...JSON.parse(rolloutFinal(90_000, "old", "old-turn", "Old answer")) }) + "\n";
  await writeFile(oldPath, old);
  const tailer = new RolloutTailer();
  await tailer.poll({ ...ref, rolloutPath: oldPath }, 0);
  const token = tailer.durableCursor({ ...ref, rolloutPath: oldPath });
  assert.ok(token);
  const overlay = JSON.stringify({ ordinal: 2, timestamp: new Date(101_000).toISOString(), type: "session_meta",
    payload: { id: ref.threadId, history_mode: "paginated", history_base: {
      thread_id: ref.threadId, end_ordinal_exclusive: 2, end_byte_offset: Buffer.byteLength(old),
    } } }) + "\n" + rolloutFinal(102_000, "new", "new-turn", "New answer");
  await writeFile(newPath, overlay);
  const checkpoint = { since: 80_000, lastObservedAt: 90_000, activeAtAttach: [], active: [], seen: {},
    rolloutPath: comparablePath(oldPath), rolloutCursor: token };
  const accepted = new RolloutTaskHistoryRecovery();
  accepted.enable("contiguous", 0);
  const result = await accepted.poll("contiguous", { ...ref, rolloutPath: newPath }, checkpoint, null, new Set(), 105_000);
  assert.equal(result?.failure, null);
  assert.deepEqual(result?.events.filter(item => item.type === "final").map(item => item.text), ["New answer"]);
  assert.equal(result?.checkpoint?.rolloutPath, comparablePath(newPath));

  await writeFile(oldPath, old.replace("old-turn", "bad-turn"));
  const rejected = new RolloutTaskHistoryRecovery();
  rejected.enable("changed-source", 0);
  const changed = await rejected.poll("changed-source", { ...ref, rolloutPath: newPath }, checkpoint, null, new Set(), 105_000);
  assert.equal(changed?.failure, "lineageUnverified");
  assert.equal(changed?.checkpoint, undefined);
  assert.deepEqual(changed?.events, []);

  await writeFile(oldPath, old);
  await writeFile(newPath, overlay.replace('"history_mode":"paginated"', '"history_mode":"unknown"'));
  const malformed = new RolloutTaskHistoryRecovery();
  malformed.enable("unknown-mode", 0);
  const unknownMode = await malformed.poll("unknown-mode", { ...ref, rolloutPath: newPath }, checkpoint, null, new Set(), 105_000);
  assert.equal(unknownMode?.failure, "lineageUnverified");
  assert.equal(unknownMode?.checkpoint, undefined);

  await writeFile(newPath, overlay.replace(/,"history_base":\{[^}]+\}/u, ""));
  const missingBase = new RolloutTaskHistoryRecovery();
  missingBase.enable("missing-base", 0);
  const noBase = await missingBase.poll("missing-base", { ...ref, rolloutPath: newPath }, checkpoint, null, new Set(), 105_000);
  assert.equal(noBase?.failure, "lineageUnverified");
  assert.equal(noBase?.checkpoint, undefined);
  assert.deepEqual(noBase?.events, []);
});

test("detached idle observation rebases after the existing catalog refresh discovers a rotated rollout", async t => {
  const s = runtimeSetup(t);
  s.server.rejectDiscovery = true;
  const root = await mkdtemp(path.join(os.tmpdir(), "vkodex-detached-rotation-"));
  const oldPath = path.join(root, "old.jsonl");
  const newPath = path.join(root, "new.jsonl");
  await writeFile(oldPath, rolloutFinal(90_000, "old-final", "old-turn", "Already delivered"));
  await writeFile(newPath, rolloutFinal(90_000, "old-final", "old-turn", "Already delivered")
    + rolloutFinal(101_000, "new-final", "new-turn", "After native edit"));
  s.store.ensureBinding({ ...ref, title: "Fixture", workspace: "/fixture", updatedAt: 1, rolloutPath: oldPath });
  s.store.setValue(`projection:${s.binding.id}`, { since: 80_000, lastObservedAt: 90_000, activeAtAttach: [], active: [],
    seen: { '["old-turn","final","old-final"]': "known" }, semanticByIdentity: {}, rolloutPath: comparablePath(oldPath) });
  s.store.setValue(`task-stream-mode:${s.binding.id}`, "detached");
  s.store.setValue(`task-details:${s.binding.id}`, { title: "Fixture", status: "idle", workspace: "/fixture",
    model: null, effort: null, nextModel: null, nextEffort: null, context: null });
  let catalogPath = oldPath;
  let catalogReads = 0;
  s.desktop.listTasks = async () => { catalogReads++; return [{ ...ref, title: "Fixture", workspace: "/fixture", updatedAt: 2, rolloutPath: catalogPath }]; };
  // Warm the panel catalog at the old path. The regular tick waits for its
  // scheduled catalog read; yielding to the event loop does not guarantee
  // that filesystem work has finished under a loaded CI runner.
  await tickAndObserveDelivery(s.runtime);
  const warmedCatalogReads = catalogReads;
  assert.ok(warmedCatalogReads > 0);
  const beforeSent = s.sent.length;
  catalogPath = newPath;
  // Force the existing panel refresh interval to elapse without sleeping.
  (s.runtime as unknown as { manager: { panels: { lastCatalogAt: number } } }).manager.panels.lastCatalogAt = 0;
  const beforeWire = s.server.received.length;
  await tickAndObserveDelivery(s.runtime); // Catalog records the replacement rollout path.
  assert.equal(catalogReads, warmedCatalogReads + 1);
  assert.equal(s.store.getBinding(s.binding.id)?.rolloutPath, newPath);
  s.advance(1_001);
  await tickAndObserveDelivery(s.runtime); // History observer reads the updated binding.
  assert.equal(s.store.getBinding(s.binding.id)?.rolloutPath, newPath);
  assert.equal(s.store.getValue<{ rolloutPath?: string }>(`projection:${s.binding.id}`)?.rolloutPath, comparablePath(newPath));
  const deliveries = [...s.store.pendingDeliveries().map(item => item.view.text), ...s.sent.slice(beforeSent).map(item => item.view.text)];
  assert.equal(deliveries.filter(text => text.includes("After native edit")).length, 1);
  assert.equal(deliveries.some(text => text.includes("Already delivered")), false);
  assert.deepEqual(s.server.received.slice(beforeWire).filter(message => String(message.method).includes("thread-follower")), []);
});

test("rotated rollout discards a late result from the old path", async t => {
  let release!: (value: import("../src/core/task-history.js").TaskHistoryRecoveryResult) => void;
  const pending = new Promise<import("../src/core/task-history.js").TaskHistoryRecoveryResult>(resolve => { release = resolve; });
  const history: TaskHistoryRecovery = { enable() {}, disable() {}, poll: async () => pending };
  const s = runtimeSetup(t, undefined, undefined, undefined, undefined, history);
  const oldPath = "C:/old.jsonl", newPath = "C:/new.jsonl";
  const old = s.store.ensureBinding({ ...ref, title: "Fixture", workspace: "/fixture", updatedAt: 1, rolloutPath: oldPath });
  const fallback = s.runtime as unknown as { mirrorRolloutFallback(binding: Binding): Promise<void> };
  const reading = fallback.mirrorRolloutFallback(old);
  s.store.ensureBinding({ ...ref, title: "Fixture", workspace: "/fixture", updatedAt: 2, rolloutPath: newPath });
  release({ events: [{ type: "final", id: "stale-final", turnId: "stale-turn", text: "Stale old answer" }],
    historyRebuilt: false, checkpoint: { since: 90_000, lastObservedAt: 101_000, activeAtAttach: [], active: [],
      seen: {}, rolloutPath: comparablePath(oldPath) }, failure: null });
  await reading;
  assert.equal(s.store.getValue(`projection:${old.id}`), null);
  assert.equal(s.store.pendingDeliveries().some(item => item.view.text.includes("Stale old answer")), false);
});

test("rollout fallback reports an oversized record and recovers after the file is corrected", async t => {
  const s = runtimeSetup(t);
  const root = await mkdtemp(path.join(os.tmpdir(), "vkodex-fallback-"));
  const rolloutPath = path.join(root, "rollout.jsonl");
  await writeFile(rolloutPath, rolloutFinal(101_000, "large", "turn", "x".repeat(1024)));
  const binding = s.store.ensureBinding({ ...ref, title: "Fixture", workspace: "/fixture", updatedAt: 1, rolloutPath });
  const fallback = s.runtime as unknown as {
    historyRecovery: TaskHistoryRecovery;
    enableRolloutFallback(binding: Binding): void;
    mirrorRolloutFallback(binding: Binding): Promise<void>;
  };
  fallback.historyRecovery = new RolloutTaskHistoryRecovery(new RolloutTailer(128, 128, 300));
  fallback.enableRolloutFallback(binding);
  for (let attempt = 0; attempt < 4; attempt++) { await fallback.mirrorRolloutFallback(binding); s.advance(1_001); }
  assert.equal(s.store.getValue<{ kind: string }>(`rollout-failure:${binding.id}`)?.kind, "recordTooLarge");
  await writeFile(rolloutPath, rolloutFinal(102_000, "fixed", "turn", "Recovered"));
  for (let attempt = 0; attempt < 3; attempt++) { await fallback.mirrorRolloutFallback(binding); s.advance(1_001); }
  assert.equal(s.store.getValue(`rollout-failure:${binding.id}`), null);
  assert.ok(s.store.pendingDeliveries().some(delivery => delivery.view.text.includes("Recovered")));
});

test("a transferred binding never replays copied history from its old fallback epoch", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vkodex-transfer-fallback-"));
  const rolloutPath = path.join(root, "target.jsonl");
  await writeFile(rolloutPath, rolloutFinal(101_000, "copied", "source-turn", "Copied source answer")
    + rolloutFinal(111_000, "new", "target-turn", "New target answer"));
  const recovery = new RolloutTaskHistoryRecovery();
  recovery.enable("stable-vk-binding", 90_000); // In-memory source boundary.
  const checkpoint = { since: 105_000, lastObservedAt: 105_000, activeAtAttach: [], seen: {},
    rolloutPath: comparablePath(rolloutPath) };
  const result = await recovery.poll("stable-vk-binding", { ...ref, rolloutPath }, checkpoint,
    null, new Set(), 115_000);
  assert.deepEqual(result?.events.filter(event => event.type === "final").map(event => event.text), ["New target answer"]);
});

test("history recovery restores a matching durable cursor and rejects it for a rotated rollout", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vkodex-cursor-recovery-"));
  const oldPath = path.join(root, "old.jsonl"), newPath = path.join(root, "new.jsonl");
  const first = rolloutFinal(101_000, "first", "turn", "First");
  const second = rolloutFinal(102_000, "second", "turn", "Second");
  await writeFile(oldPath, first);
  const original = new RolloutTailer();
  await original.poll({ ...ref, rolloutPath: oldPath }, 0);
  const token = original.durableCursor({ ...ref, rolloutPath: oldPath });
  assert.ok(token);
  await writeFile(newPath, first + second);
  const checkpoint = { since: 0, activeAtAttach: [], seen: {}, rolloutPath: comparablePath(oldPath), rolloutCursor: token! };

  const same = new RolloutTaskHistoryRecovery();
  same.enable("same", 0);
  const onSame = await same.poll("same", { ...ref, rolloutPath: oldPath }, checkpoint, null, new Set(), 200_000);
  assert.deepEqual(onSame?.events, []);
  assert.equal(onSame?.checkpoint?.rolloutCursor?.offset, token!.offset);

  const rotated = new RolloutTaskHistoryRecovery();
  rotated.enable("rotated", 0);
  const onNew = await rotated.poll("rotated", { ...ref, rolloutPath: newPath }, checkpoint, null, new Set(), 200_000);
  assert.deepEqual(onNew?.events.map(event => event.id), ["first", "second"]);
  assert.equal(onNew?.checkpoint?.rolloutPath, comparablePath(newPath));
});

test("native projector preserves the cursor only while the rollout path is unchanged", () => {
  const rolloutPath = "C:/profiles/work/sessions/base.jsonl";
  const token = { version: 1 as const, offset: 123, anchorLength: 32, anchorSha256: "a".repeat(64) };
  const previous = { since: 100, activeAtAttach: [], seen: {}, rolloutPath: comparablePath(rolloutPath), rolloutCursor: token };
  const unchanged = projectSnapshot({ rolloutPath, turns: [] }, previous, 200);
  assert.deepEqual(unchanged.checkpoint.rolloutCursor, token);
  const rotated = projectSnapshot({ rolloutPath: "C:/profiles/work/sessions/edited.jsonl", turns: [] }, unchanged.checkpoint, 300);
  assert.equal(rotated.checkpoint.rolloutCursor, undefined);
});

test("runtime reconciles an uncertain prompt from Codex history after restart", async t => {
  const s = runtimeSetup(t);
  const operationId = "recovered-vk-operation";
  const inboxKey = JSON.stringify([s.peerId, "message:123"]);
  s.store.claimInput(inboxKey);
  s.store.recordOperation(operationId, s.binding, inboxKey, s.binding.id);
  s.store.finishOperation(operationId, "uncertain");
  s.store.finishInput(inboxKey, true);
  s.desktop.findAcceptedInput = async (_task, id) => id === operationId ? "native-turn" : null;
  (s.runtime as unknown as { reconcileUncertainOperation(): void }).reconcileUncertainOperation();
  for (let i = 0; i < 100 && s.store.operationState(operationId) !== "accepted"; i++) await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal(s.store.operationState(operationId), "accepted");
  assert.equal(s.store.inputState(inboxKey), "done");
  assert.deepEqual(s.store.acceptedTurns(s.binding.id), [{ turnId: "native-turn", operationId }]);
  assert.match(s.store.pendingDeliveries().at(-1)!.view.text, /Codex подтвердил ранее неопределённый запрос/u);
});

test("runtime rechecks an uncertain prompt when the clock moves behind its last reconciliation", async t => {
  const s = runtimeSetup(t);
  const operationId = "clock-rollback-uncertain";
  const inboxKey = JSON.stringify([s.peerId, "message:rollback"]);
  s.store.claimInput(inboxKey);
  s.store.recordOperation(operationId, s.binding, inboxKey, s.binding.id);
  s.store.finishOperation(operationId, "uncertain");
  s.desktop.findAcceptedInput = async () => "native-turn-after-rollback";
  (s.runtime as unknown as { lastOperationReconciliationAt: number }).lastOperationReconciliationAt = 100_001;
  (s.runtime as unknown as { reconcileUncertainOperation(): void }).reconcileUncertainOperation();
  for (let i = 0; i < 100 && s.store.operationState(operationId) !== "accepted"; i++)
    await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal(s.store.operationState(operationId), "accepted");
});

test("uncertain input checks fairly cover a backlog longer than the five minute cooldown", t => {
  const s = runtimeSetup(t);
  for (let i = 0; i < 12; i++) {
    s.store.recordOperation("op-" + i, s.binding, "inbox-" + i, s.binding.id, 1_000 + i);
    s.store.finishOperation("op-" + i, "uncertain");
  }
  const checked: string[] = [];
  for (let i = 0; i < 24; i++) {
    const now = 100_000 + i * 30_000;
    const op = s.store.uncertainPromptOperations(now, 1)[0]!;
    checked.push(op.id);
    s.store.markOperationChecked(op.id, now);
  }
  assert.equal(new Set(checked.slice(0, 12)).size, 12);
  assert.equal(new Set(checked.slice(12)).size, 12);
  assert.equal(s.store.uncertainPromptStats().count, 12);
});

test("Codex recovery checks the dispatch stream across separate reconciliation passes", async t => {
  for (const reconnect of [false, true]) await t.test(reconnect ? "reconnected" : "same stream", async t => {
    const s = runtimeSetup(t);
    const operationId = "uncertain-before-recovery";
    const eventId = "message:52";
    const key = JSON.stringify([s.peerId, eventId]);
    assert.ok(s.store.receiveInput({ eventId, peerId: s.peerId, senderId: s.access.ownerId, text: "old prompt" }));
    assert.ok(s.store.claimInput(key));
    s.store.markInputPreparing([key]);
    s.store.beginPromptDispatch(operationId, s.binding, [key], s.binding.id);
    s.store.recover();
    const runtime = s.runtime as unknown as { reconcileUncertainOperation(): void; operationReconciliation: Promise<void> | null };
    let reads = 0;
    s.desktop.findAcceptedInput = async () => ++reads === 1 ? null : "original-turn";
    runtime.reconcileUncertainOperation();
    await runtime.operationReconciliation;
    assert.equal(reads, 1);
    assert.equal(s.store.operationState(operationId), "uncertain");
    if (reconnect) {
      s.store.stopStreaming(s.binding.id);
      s.store.setAttached(s.binding.id, true);
    }
    s.advance(310_000);
    runtime.reconcileUncertainOperation();
    await runtime.operationReconciliation;
    assert.equal(reads, reconnect ? 1 : 2);
    assert.equal(s.store.operationState(operationId), reconnect ? "uncertain" : "accepted");
    assert.deepEqual(s.store.acceptedTurns(s.binding.id), reconnect ? [] : [{ turnId: "original-turn", operationId }]);
    assert.equal(s.store.pendingDeliveries().some(d => d.key === "reconciled-operation:" + operationId), !reconnect);
  });
});

test("a changed Codex stream during late acknowledgement cannot acquire the previous receipt", async t => {
  const s = runtimeSetup(t);
  const operationId = "late-stream-change";
  const key = JSON.stringify([s.peerId, "message:30"]);
  s.store.claimInput(key);
  s.store.recordOperation(operationId, s.binding, key, s.binding.id);
  s.store.settlePromptDispatch(operationId, "uncertain");
  let reads = 0;
  s.desktop.findAcceptedInput = async () => {
    reads++;
    s.store.setValue(`stream-generation:${s.binding.id}`, s.store.streamGeneration(s.binding.id) + 1);
    return "old-stream-turn";
  };
  const runtime = s.runtime as unknown as { reconcileUncertainOperation(): void; operationReconciliation: Promise<void> };
  runtime.reconcileUncertainOperation();
  await runtime.operationReconciliation;
  assert.equal(reads, 1);
  assert.deepEqual(s.store.acceptedTurns(s.binding.id), []);
  assert.equal(s.store.operationState(operationId), "uncertain");
  assert.ok(!s.store.pendingDeliveries().some(d => d.key === "reconciled-operation:" + operationId));
});

test("durable uncertain input becomes due when its last check is in the future", t => {
  const s = runtimeSetup(t);
  const operationId = "rollback-durable-check";
  s.store.recordOperation(operationId, s.binding, "rollback-durable-inbox", s.binding.id);
  s.store.finishOperation(operationId, "uncertain");
  s.store.markOperationChecked(operationId, 100_001);
  assert.deepEqual(s.store.uncertainPromptOperations(100_000, 1).map(item => item.id), [operationId]);
});

test("Codex late settlement commits proof even when a local notice fails", async t => {
  const s = runtimeSetup(t);
  const id = "late-proof";
  const key = JSON.stringify([s.peerId, "message:31"]);
  s.store.claimInput(key);
  s.store.recordOperation(id, s.binding, key, s.binding.id);
  s.store.settlePromptDispatch(id, "uncertain");
  let reads = 0;
  s.desktop.findAcceptedInput = async () => { reads++; return "late-turn"; };
  const enqueue = s.store.enqueue.bind(s.store);
  s.store.enqueue = (...args) => {
    if (args[0] === "reconciled-operation:" + id) throw Error("PRIVATE_NOTICE_FAILURE");
    enqueue(...args);
  };
  const runtime = s.runtime as unknown as { reconcileUncertainOperation(): void; operationReconciliation: Promise<void> };
  runtime.reconcileUncertainOperation();
  await runtime.operationReconciliation;
  assert.equal(s.store.operationState(id), "accepted");
  assert.equal(s.store.inputState(key), "done");
  assert.deepEqual(s.store.acceptedTurns(s.binding.id), [{ operationId: id, turnId: "late-turn" }]);
  s.advance(310_000);
  runtime.reconcileUncertainOperation();
  await runtime.operationReconciliation;
  assert.equal(reads, 1);
});

test("late uncertain input reconciliation does not reopen a turn with an already recorded final", async t => {
  const s = runtimeSetup(t);
  const operationId = "late-recovered-vk-operation";
  const inboxKey = JSON.stringify([s.peerId, "message:late-final"]);
  s.store.claimInput(inboxKey);
  s.store.recordOperation(operationId, s.binding, inboxKey, s.binding.id);
  s.store.finishOperation(operationId, "uncertain");
  s.store.finishInput(inboxKey, true);
  const mirror = new TaskMirror(s.store);
  mirror.acceptObservation(s.binding.id,
    [{ type: "final", id: "native-final", turnId: "native-turn", text: "Finished" }], ["native-turn"]);
  const finalDeliveriesBefore = s.store.finalDeliveries(s.binding.id, "native-turn");
  assert.equal(finalDeliveriesBefore.length, 1);
  s.desktop.findAcceptedInput = async (_task, id) => id === operationId ? "native-turn" : null;
  (s.runtime as unknown as { reconcileUncertainOperation(): void }).reconcileUncertainOperation();
  for (let i = 0; i < 100 && s.store.operationState(operationId) !== "accepted"; i++) await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal(s.store.operationState(operationId), "accepted");
  assert.equal(s.store.inputState(inboxKey), "done");
  assert.deepEqual(s.store.acceptedTurns(s.binding.id), []);
  assert.deepEqual(s.store.finalDeliveries(s.binding.id, "native-turn"), finalDeliveriesBefore);
  assert.ok(!s.store.pendingDeliveries().some(d => d.key === "reconciled-operation:" + operationId));
});

test("runtime repairs a previously stranded accepted turn after its final was journaled", async t => {
  const s = runtimeSetup(t);
  const operationId = "stranded-accepted-operation";
  s.store.recordOperation(operationId, s.binding, "stranded-inbox", s.binding.id);
  s.store.finishOperation(operationId, "accepted");
  s.store.rememberAcceptedTurn(s.binding.id, "native-turn", operationId);
  new TaskMirror(s.store).acceptObservation(s.binding.id,
    [{ type: "final", id: "native-final", turnId: "native-turn", text: "Finished" }], ["native-turn"]);
  assert.equal(s.store.acceptedTurns(s.binding.id).length, 1);
  await s.runtime.tick(false);
  assert.deepEqual(s.store.acceptedTurns(s.binding.id), []);
});

test("late reconciliation settles a status-only terminal turn without waiting for final text", async t => {
  const s = runtimeSetup(t);
  const operationId = "status-only-operation";
  const inboxKey = JSON.stringify([s.peerId, "message:status-only"]);
  s.store.claimInput(inboxKey);
  s.store.recordOperation(operationId, s.binding, inboxKey, s.binding.id);
  s.store.finishOperation(operationId, "uncertain");
  s.store.finishInput(inboxKey, true);
  new TaskMirror(s.store).acceptObservation(s.binding.id,
    [{ type: "status", id: "status:native-turn", turnId: "native-turn", status: "completed" }], ["native-turn"]);
  assert.equal(s.store.finalDeliveries(s.binding.id, "native-turn").length, 0);
  s.desktop.findAcceptedInput = async () => "native-turn";
  (s.runtime as unknown as { reconcileUncertainOperation(): void }).reconcileUncertainOperation();
  for (let i = 0; i < 100 && s.store.operationState(operationId) !== "accepted"; i++) await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal(s.store.operationState(operationId), "accepted");
  assert.deepEqual(s.store.acceptedTurns(s.binding.id), []);
});

test("a terminal marker from an earlier stream generation cannot settle a later accepted turn", async t => {
  const s = runtimeSetup(t);
  const operationId = "new-epoch-operation";
  s.store.recordOperation(operationId, s.binding, "new-epoch-inbox", s.binding.id);
  s.store.finishOperation(operationId, "accepted");
  new TaskMirror(s.store).acceptObservation(s.binding.id,
    [{ type: "final", id: "old-final", turnId: "native-turn", text: "Old answer" }], ["native-turn"]);
  s.store.setValue(`stream-generation:${s.binding.id}`, s.store.streamGeneration(s.binding.id) + 1);
  s.store.rememberAcceptedTurn(s.binding.id, "native-turn", operationId);
  await s.runtime.tick(false);
  assert.deepEqual(s.store.acceptedTurns(s.binding.id), [{ turnId: "native-turn", operationId }]);
});

test("runtime reconciles a managed queue receipt without inventing a turn or replaying the prompt", async t => {
  const s = runtimeSetup(t);
  const prior = { messageId: 125, senderId: 42, operationId: "prior-operation",
    turnId: "prior-turn", mode: "start" as const, text: "Prior editable turn" };
  s.store.saveEditableRequest(s.binding.id, prior);
  const operationId = "recovered-managed-operation";
  const inboxKey = JSON.stringify([s.peerId, "message:managed-recovery"]);
  s.store.claimInput(inboxKey);
  s.store.recordOperation(operationId, s.binding, inboxKey, s.binding.id);
  s.store.finishOperation(operationId, "uncertain");
  s.store.finishInput(inboxKey, true);
  s.desktop.findAcceptedInput = async () => null;
  (s.desktop as import("../src/core/codex-tasks.js").CodexTasks).findQueuedSubmission = async (_task, id) => id === operationId ? "persisted-managed-queue" : null;
  (s.runtime as unknown as { reconcileUncertainOperation(): void }).reconcileUncertainOperation();
  for (let i = 0; i < 100 && s.store.operationState(operationId) !== "accepted"; i++) await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal(s.store.operationState(operationId), "accepted");
  assert.equal(s.store.inputState(inboxKey), "done");
  assert.deepEqual(s.store.queuedInputs(s.binding.id).map(item => item.queuedId), ["persisted-managed-queue"]);
  assert.deepEqual(s.store.acceptedTurns(s.binding.id), []);
  assert.deepEqual(s.store.editableRequest(s.binding.id), prior);
});

test("runtime settles a late durable managed queue rejection without replaying", async t => {
  const s = runtimeSetup(t);
  const operationId = "recovered-rejected-managed-operation";
  const inboxKey = JSON.stringify([s.peerId, "message:managed-rejected"]);
  s.store.claimInput(inboxKey);
  s.store.recordOperation(operationId, s.binding, inboxKey, s.binding.id);
  s.store.finishOperation(operationId, "uncertain");
  s.store.finishInput(inboxKey, true);
  s.desktop.findAcceptedInput = async () => null;
  (s.desktop as import("../src/core/codex-tasks.js").CodexTasks).findQueuedSubmissionOutcome = async (_task, id) =>
    id === operationId ? { state: "rejected" } : null;
  (s.runtime as unknown as { reconcileUncertainOperation(): void }).reconcileUncertainOperation();
  for (let i = 0; i < 100 && s.store.operationState(operationId) !== "rejected"; i++) await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal(s.store.operationState(operationId), "rejected");
  assert.equal(s.store.inputState(inboxKey), "done");
  assert.deepEqual(s.store.queuedInputs(s.binding.id), []);
  assert.deepEqual(s.store.acceptedTurns(s.binding.id), []);
});

test("runtime follows a native queued request into its actual Codex turn", async t => {
  const s = runtimeSetup(t);
  const operationId = "native-queued-operation";
  s.store.recordOperation(operationId, s.binding, "vk-inbox", s.binding.id, 90_000);
  s.store.finishOperation(operationId, "accepted");
  s.store.rememberQueuedInput(s.binding.id, operationId, "native-queue-id", 90_000);
  await s.runtime.tick();
  assert.equal(s.store.queuedInputs(s.binding.id).length, 1);

  s.server.dataState = state([{ type: "userMessage", id: "queued-user", clientId: operationId,
    content: [{ type: "text", text: "Queued request" }] }]);
  s.server.snapshot();
  await new Promise<void>(resolve => setImmediate(resolve));

  assert.deepEqual(s.store.queuedInputs(s.binding.id), []);
  assert.deepEqual(s.store.acceptedTurns(s.binding.id), [{ turnId: "fixture-turn", operationId }]);
});

test("Codex queue observation never reopens a final delivered before its matching input", async t => {
  const s = runtimeSetup(t);
  const operationId = "late-queue-input";
  s.store.recordOperation(operationId, s.binding, "original", s.binding.id);
  s.store.finishOperation(operationId, "accepted");
  s.store.rememberQueuedInput(s.binding.id, operationId, "queue-id");
  await s.runtime.tick();
  new TaskMirror(s.store).acceptObservation(s.binding.id,
    [{ type: "final", id: "early", turnId: "fixture-turn", text: "Result already here" }], []);
  s.server.dataState = state([{ type: "userMessage", id: "lagged", clientId: operationId,
    content: [{ type: "text", text: "Pending input" }] }]);
  s.server.snapshot();
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.deepEqual(s.store.queuedInputs(s.binding.id), []);
  assert.deepEqual(s.store.acceptedTurns(s.binding.id), []);
  assert.equal(s.store.finalDeliveries(s.binding.id, "fixture-turn").length, 1);
});

for (const source of ["turn", "queue"] as const) {
  test("Codex retired stream excludes later VK events from an active " + source, async t => {
    const s = runtimeSetup(t);
    const operationId = "old-operation";
    s.store.recordOperation(operationId, s.binding, "old-input", s.binding.id);
    s.store.finishOperation(operationId, "accepted");
    if (source === "queue") s.store.rememberQueuedInput(s.binding.id, operationId, "old-queue");
    else s.store.rememberAcceptedTurn(s.binding.id, "fixture-turn", operationId);
    s.store.setChat(s.binding.id, s.peerId + 1, 18);
    const input = { type: "userMessage", id: "old", clientId: operationId,
      content: [{ type: "text", text: "Former input" }] };
    s.server.dataState = state([input]);
    await s.runtime.tick();
    const progress = { type: "agentMessage", id: "old-p", phase: "commentary", text: "Former progress" };
    s.server.dataState = { ...state([input, progress]), requests: [questionRequest] };
    s.server.snapshot();
    await new Promise<void>(resolve => setImmediate(resolve));
    s.desktop.pendingQuestions = async () => pendingCodexQuestions(s.server.dataState);
    await s.runtime.handle({ peerId: s.peerId + 1, senderId: s.access.ownerId, eventId: "refresh", text: "/questions" });
    s.server.dataState = state([input, progress,
      { type: "agentMessage", id: "old-f", phase: "final_answer", text: "Former answer" }], "completed");
    s.server.snapshot();
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.deepEqual(s.store.queuedInputs(s.binding.id), []);
    assert.deepEqual(s.store.acceptedTurns(s.binding.id), []);
    const views = () => [...s.sent, ...s.edits, ...s.store.pendingDeliveries()].map(item => item.view.text);
    assert.ok(!views().some(text => text.includes("Former")), "the new VK conversation received a former turn");
    assert.ok(!views().some(text => text.includes("Which option?")), "a former question was published");
    assert.equal(s.store.finalDeliveries(s.binding.id, "fixture-turn").length, 0);

    // Only the previous operation is private. The new conversation stays connected.
    const fresh = state([{ ...input, id: "fresh", clientId: "fresh-op", content: [{ type: "text", text: "New input" }] },
      { ...progress, id: "new-p", text: "New progress" }]);
    const turns = ((fresh.turnHistory as IpcObject).history as IpcObject).entitiesByKey as IpcObject;
    turns.tail = { ...(turns.tail as IpcObject), turnId: "fresh-turn", turnStartedAtMs: 101_000 };
    s.advance(1_000);
    s.server.dataState = fresh;
    s.server.snapshot();
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.ok(views().some(text => text.includes("New progress")));
  });
}

for (const outcome of ["accepted", "uncertain"] as const) {
  test("Codex retired stream identifies an in-flight operation before any receipt " + outcome, async t => {
    const s = runtimeSetup(t);
    const id = "detached-mid-dispatch";
    const key = JSON.stringify([s.peerId, "message:77"]);
    const original = s.store.getBinding(s.binding.id)!;
    s.store.claimInput(key);
    s.store.markInputPreparing([key]);
    s.store.beginPromptDispatch(id, original, [key], original.id);
    s.store.setChat(original.id, s.peerId + 1, 18);
    s.store.settlePromptDispatch(id, outcome);
    s.store.recover();
    assert.ok(s.store.retiredPromptIds(original).has(id));
    assert.equal(s.store.retiredPromptIds({ ...original, sourceId: "another-client" }).size, 0);
    s.server.dataState = state([{ type: "userMessage", id: "old", clientId: id,
      content: [{ type: "text", text: "Earlier request" }] }]);
    await s.runtime.tick();
    s.server.dataState = state([{ type: "agentMessage", id: "late-final", phase: "final_answer", text: "Earlier response" }], "completed");
    s.server.snapshot();
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(s.store.operationState(id), outcome);
    assert.deepEqual(s.store.finalDeliveries(original.id, "fixture-turn"), []);
    const mirror = new TaskMirror(s.store);
    mirror.acceptObservation(original.id, [
      { type: "user", id: "earlier", turnId: "replayed", operationId: id, text: "Earlier request" },
      { type: "final", id: "earlier-final", turnId: "replayed", text: "Earlier reply" },
    ], ["replayed"]);
    assert.deepEqual(s.store.finalDeliveries(original.id, "replayed"), []);
    mirror.acceptObservation(original.id, [
      { type: "user", id: "fresh", turnId: "current", operationId: "other", text: "Fresh" },
      { type: "final", id: "fresh-final", turnId: "current", text: "Fresh reply" },
    ], ["current"]);
    assert.equal(s.store.finalDeliveries(original.id, "current").length, 1);
  });
}

test("Codex retired stream resolves a queued input before a reversed history batch and later replay", t => {
  const s = runtimeSetup(t);
  const id = "retired-input";
  s.store.recordOperation(id, s.binding, "old", s.binding.id);
  s.store.finishOperation(id, "accepted");
  s.store.rememberQueuedInput(s.binding.id, id, "old-queue");
  s.store.setChat(s.binding.id, s.peerId + 1, 18);
  const turnId = "retired-turn";
  const mirror = new TaskMirror(s.store);
  mirror.acceptObservation(s.binding.id, [
    { type: "final", id: "former", turnId, text: "Old answer" },
    { type: "user", id: "old-input", operationId: id, turnId, text: "Old input" },
  ], [turnId]);
  s.store.settleQueuedInput(s.binding.id, id);
  new TaskMirror(s.store).accept(s.binding.id, { type: "message", id: "replayed", turnId, text: "Old replay" });
  assert.deepEqual(s.store.pendingDeliveries(), []);
  const current = s.store.getBinding(s.binding.id)!;
  assert.equal(s.store.isRetiredTurn(current, turnId), true);
  assert.equal(s.store.isRetiredTurn({ ...current, threadId: "different" }, turnId), false);
  mirror.accept(s.binding.id, { type: "message", id: "fresh", turnId: "fresh", text: "Current" });
  assert.ok(s.store.pendingDeliveries().some(item => item.view.text.includes("Current")));
});

test("a retired VK turn settles on a fresh snapshot without delivering the former answer", async t => {
  const s = runtimeSetup(t);
  for (const id of ["accepted", "queued"]) {
    s.store.recordOperation(id, s.binding, "old-" + id, s.binding.id);
    s.store.finishOperation(id, "accepted");
  }
  s.store.rememberQueuedInput(s.binding.id, "queued", "old-queue");
  s.store.rememberAcceptedTurn(s.binding.id, "fixture-turn", "accepted");
  s.store.setChat(s.binding.id, s.peerId + 1, 18);
  s.server.dataState = state([
    { type: "userMessage", id: "user", clientId: "queued", content: [{ type: "text", text: "old input" }] },
    { type: "agentMessage", id: "answer", phase: "final_answer", text: "former answer" },
  ], "completed");
  await s.runtime.tick();
  await new Promise(resolve => setImmediate(resolve));
  await s.runtime.tick();
  assert.deepEqual(s.store.queuedInputs(s.binding.id), []);
  assert.deepEqual(s.store.acceptedTurns(s.binding.id), []);
  assert.equal(s.store.finalDeliveries(s.binding.id, "fixture-turn").length, 0);
  assert.ok(![...s.sent, ...s.store.pendingDeliveries()].some(item => /old input|former answer/u.test(item.view.text)));
});

test("a retired VK queue receipt is verified against native history without recovering a delivery", async t => {
  const s = runtimeSetup(t);
  const id = "admitted-before-detach";
  s.store.recordOperation(id, s.binding, "inbox", s.binding.id);
  s.store.finishOperation(id, "accepted");
  s.store.rememberQueuedInput(s.binding.id, id, "queued");
  s.store.stopStreaming(s.binding.id);
  s.store.setAttached(s.binding.id, true);
  let scans = 0;
  s.desktop.scanTerminalQueuedInput = async (_task, operation) => {
    assert.equal(operation, id);
    scans++;
    return { done: true, turnId: "old-terminal" };
  };
  const runtime = s.runtime as unknown as { reconcileHistoricalQueuedInput(): void; queueReconciliation: Promise<void> | null };
  runtime.reconcileHistoricalQueuedInput();
  await runtime.queueReconciliation;
  assert.equal(scans, 1);
  assert.deepEqual(s.store.queuedInputs(s.binding.id), []);
  assert.deepEqual(s.store.acceptedTurns(s.binding.id), []);
  assert.deepEqual(s.store.pendingDeliveries(), []);
});

test("runtime settles a historical queue ACK only after exact terminal native proof", async t => {
  const s = runtimeSetup(t);
  const operationId = "historical-queue-operation";
  s.store.recordOperation(operationId, s.binding, "historical-queue-inbox", s.binding.id);
  s.store.finishOperation(operationId, "accepted");
  s.store.rememberQueuedInput(s.binding.id, operationId, "native-queue-id");
  const desktop = s.desktop as import("../src/core/codex-tasks.js").CodexTasks;
  const reconcile = () => (s.runtime as unknown as { reconcileHistoricalQueuedInput(): void }).reconcileHistoricalQueuedInput();
  let calls = 0;
  desktop.scanTerminalQueuedInput = async (task, id) => {
    calls++;
    assert.equal(task.threadId, s.binding.threadId);
    assert.equal(id, operationId);
    if (calls === 1) throw new DesktopUnavailableError("incomplete page");
    return { done: true, turnId: "old-terminal-turn" };
  };
  reconcile();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(s.store.queuedInputs(s.binding.id).length, 1);
  const failed = s.store.getValue<Record<string, unknown>>(`queue-history:${s.binding.id}:${operationId}`)!;
  assert.equal(failed.pages, 0);
  assert.equal(failed.lastAttemptAt, 100_000);
  assert.equal(failed.lastFailure, "history_unavailable");
  assert.equal(failed.nextAt, 100_000 + 60 * 60_000);
  assert.doesNotMatch(JSON.stringify(failed), /incomplete page/u);
  s.advance(60 * 60_000 + 1);
  (s.runtime as unknown as { lastQueueReconciliationAt: number }).lastQueueReconciliationAt = 0;
  reconcile();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(s.store.queuedInputs(s.binding.id), []);
  assert.equal(calls, 2);
});

test("a completed negative history scan can refresh native queue evidence without consuming the ACK", async t => {
  const s = runtimeSetup(t);
  const id = "old-unresolved-ack";
  s.store.recordOperation(id, s.binding, "old-unresolved-inbox", s.binding.id, 10);
  s.store.finishOperation(id, "accepted");
  s.store.rememberQueuedInput(s.binding.id, id, "native-old-id", 10);
  s.advance(25 * 60 * 60_000);
  const checkpointKey = `queue-history:${s.binding.id}:${id}`;
  s.store.setValue(checkpointKey, { taskKey: taskKey(s.binding), pages: 39, cursor: null,
    lastFailure: null, lastAttemptAt: 100_000, lastCompletedNoTerminalProofAt: 100_000,
    nextAt: 200 * 60 * 60_000 });
  s.desktop.scanTerminalQueuedInput = async () => assert.fail("a native queue observation does not repeat the completed scan");
  s.desktop.readNativeQueueEmpty = async (task, operationId) => {
    assert.equal(task.threadId, s.binding.threadId);
    assert.equal(operationId, id);
    return true;
  };
  (s.runtime as unknown as { reconcileHistoricalQueuedInput(): void }).reconcileHistoricalQueuedInput();
  await new Promise(resolve => setImmediate(resolve));
  const checkpoint = s.store.getValue<{ queueObservation?: { empty: boolean; generation: number } }>(checkpointKey);
  assert.equal(checkpoint?.queueObservation?.empty, true);
  assert.equal(checkpoint?.queueObservation?.generation, s.store.streamGeneration(s.binding.id));
  assert.equal(s.store.queuedInputs(s.binding.id).length, 1);
});

test("historical queue RPC refusal is diagnosed without retaining its raw error", async t => {
  const s = runtimeSetup(t);
  const operationId = "refused-history-operation";
  s.store.recordOperation(operationId, s.binding, "refused-history-inbox", s.binding.id);
  s.store.finishOperation(operationId, "accepted");
  s.store.rememberQueuedInput(s.binding.id, operationId, "native-queue-id");
  s.desktop.scanTerminalQueuedInput = async () => {
    await readQueuedHistoryPage(async () => {
      throw new ActionRejectedError("private native rejection sentinel");
    }, {});
    return { done: true, turnId: null };
  };
  (s.runtime as unknown as { reconcileHistoricalQueuedInput(): void }).reconcileHistoricalQueuedInput();
  await new Promise(resolve => setImmediate(resolve));
  const progress = s.store.getValue<Record<string, unknown>>(`queue-history:${s.binding.id}:${operationId}`)!;
  assert.equal(progress.lastFailure, "history_read_rejected");
  assert.equal(JSON.stringify(progress).includes("private native rejection sentinel"), false);
  assert.equal(s.store.queuedInputs(s.binding.id).length, 1, "a read failure must retain the ACK");
});

test("queued history page failures expose fixed categories without native content", async () => {
  for (const [error, reason] of [
    [new ActionRejectedError("private rejected sentinel"), "read_rejected"],
    [new DesktopUnavailableError("private transport sentinel"), "read_unavailable"],
    [new TransferPageTooLargeError(), "read_too_large"],
  ] as const) {
    await assert.rejects(readQueuedHistoryPage(async () => { throw error; }, {}), failure =>
      failure instanceof QueueHistoryReadError && failure.reason === reason &&
      !failure.message.includes("sentinel") && !Object.hasOwn(failure, "cause"));
  }
  const unexpected = new Error("programmer error");
  await assert.rejects(readQueuedHistoryPage(async () => { throw unexpected; }, {}), unexpected);
});

test("historical queue scan persists partial progress without settling its ACK", async t => {
  const s = runtimeSetup(t);
  const operationId = "deep-queue-operation";
  s.store.recordOperation(operationId, s.binding, "deep-queue-inbox", s.binding.id);
  s.store.finishOperation(operationId, "accepted");
  s.store.rememberQueuedInput(s.binding.id, operationId, "deep-queue-id");
  const desktop = s.desktop as import("../src/core/codex-tasks.js").CodexTasks;
  const cursor = { scanVersion: 3 as const, headDigest: "a".repeat(64), cursor: "next-page", seenCursors: ["next-page"],
    pages: 1 };
  let observedCursor: typeof cursor | null = null;
  desktop.scanTerminalQueuedInput = async (_task, id, previous) => {
    assert.equal(id, operationId);
    observedCursor = previous as typeof cursor | null;
    return previous ? { done: true, turnId: "deep-terminal-turn" } : { done: false, cursor };
  };
  const reconcile = () => (s.runtime as unknown as { reconcileHistoricalQueuedInput(): void }).reconcileHistoricalQueuedInput();
  reconcile();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(s.store.queuedInputs(s.binding.id).map(item => item.operationId), [operationId]);
  assert.equal(observedCursor, null);
  const progress = s.store.getValue<Record<string, unknown>>(`queue-history:${s.binding.id}:${operationId}`)!;
  assert.equal(progress.pages, 1);
  assert.equal(progress.lastAttemptAt, 100_000);
  assert.equal(progress.lastFailure, null);
  assert.equal(progress.nextAt, 100_000 + 30_000);
  s.advance(30_000 + 1);
  reconcile();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(observedCursor, cursor);
  assert.deepEqual(s.store.queuedInputs(s.binding.id), []);
});

test("historical queue reconciliation resumes after clock rollback despite a future checkpoint", async t => {
  const s = runtimeSetup(t);
  const operationId = "rollback-queue-operation";
  s.store.recordOperation(operationId, s.binding, "rollback-queue-inbox", s.binding.id);
  s.store.finishOperation(operationId, "accepted");
  s.store.rememberQueuedInput(s.binding.id, operationId, "rollback-queue-id");
  s.store.setValue(`queue-history:${s.binding.id}:${operationId}`, {
    taskKey: taskKey(s.binding), cursor: null, pages: 0, lastAttemptAt: 100_001,
    lastFailure: null, lastCompletedNoTerminalProofAt: null, nextAt: 130_001,
  });
  let calls = 0;
  s.desktop.scanTerminalQueuedInput = async () => { calls++; return { done: true, turnId: "rollback-terminal" }; };
  (s.runtime as unknown as { lastQueueReconciliationAt: number }).lastQueueReconciliationAt = 100_001;
  (s.runtime as unknown as { reconcileHistoricalQueuedInput(): void }).reconcileHistoricalQueuedInput();
  for (let i = 0; i < 100 && s.store.queuedInputs(s.binding.id).length; i++)
    await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal(calls, 1);
  assert.deepEqual(s.store.queuedInputs(s.binding.id), []);
});

test("historical queue scan restarts read-only verification after a malformed checkpoint", async t => {
  const s = runtimeSetup(t);
  const operationId = "malformed-history-checkpoint";
  s.store.recordOperation(operationId, s.binding, "malformed-history-inbox", s.binding.id);
  s.store.finishOperation(operationId, "accepted");
  s.store.rememberQueuedInput(s.binding.id, operationId, "native-queue-id");
  s.store.setValue(`queue-history:${s.binding.id}:${operationId}`, {
    taskKey: taskKey(s.binding), cursor: null, nextAt: "invalid",
  });
  const desktop = s.desktop as import("../src/core/codex-tasks.js").CodexTasks;
  let calls = 0;
  desktop.scanTerminalQueuedInput = async (_task, id, previous) => {
    assert.equal(id, operationId);
    assert.equal(previous, null);
    calls++;
    return { done: true, turnId: null };
  };
  (s.runtime as unknown as { reconcileHistoricalQueuedInput(): void }).reconcileHistoricalQueuedInput();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls, 1);
  assert.equal(s.store.queuedInputs(s.binding.id).length, 1, "a negative scan does not settle the ACK");
  const completed = s.store.getValue<Record<string, unknown>>(`queue-history:${s.binding.id}:${operationId}`)!;
  assert.equal(completed.lastCompletedNoTerminalProofAt, 100_000);
  assert.equal(completed.lastFailure, null);
});

test("a Desktop adapter without a native history scanner cannot invent a negative result", async () => {
  const adapter = new ConnectedDesktopTasks({ listTasks: async () => [], listProjects: async () => [] });
  await assert.rejects(adapter.scanTerminalQueuedInput({ hostId: "local", threadId: "unused" }, "queued-operation", null), DesktopUnavailableError);
});

test("bridge core consumes task state through a transport without Desktop IPC", async t => {
  const transport = new FakeStateTransport(state([{ id: "progress", type: "agentMessage", phase: "commentary", text: "Working" }]));
  const s = runtimeSetup(t, undefined, transport);
  await tickAndObserveDelivery(s.runtime);
  assert.equal(transport.subscriptions, 1);
  assert.equal(s.server.received.length, 0);
  assert.match(s.sent.at(-1)!.view.text, /^думаю\.\.\. · обновлено/u);
  await s.runtime.stop();
  assert.equal(transport.closed, true);
});

test("task observation normalizes client snapshots for the bridge core", () => {
  const snapshot = { ...state([{ type: "userMessage", id: "user", clientId: "vk-operation",
    content: [{ type: "text", text: "Fixture prompt" }] }]), requests: [questionRequest] };
  const observed = observeTaskState(snapshot, null, 200);
  assert.deepEqual(observed.inputs, [{ turnId: "fixture-turn", status: "inProgress", operationIds: ["vk-operation"] }]);
  assert.equal(observed.details.status, "approval");
  assert.equal(observed.activeTurnId, "fixture-turn");
  assert.equal(observed.latestTurnId, "fixture-turn");
  assert.equal(observed.questions.length, 1);
  assert.equal(observed.checkpoint.since, 200);
});

test("task state connections classify one start failure only once", async () => {
  const failure = new Error("fixture disconnect");
  let closed = 0;
  const transport: TaskStateTransport = {
    subscribe: (task, _onState, onError) => ({
      task,
      start: async () => { onError(failure); throw failure; },
      verifyOwner: async () => {},
      close: () => { closed++; },
    }),
    close: () => {},
  };
  const connections = new TaskStateConnections(transport, () => 100);
  const failures: Error[] = [];
  await connections.connect("binding", ref, () => {}, result => failures.push(result.error));
  assert.deepEqual(failures, [failure]);
  assert.equal(connections.has("binding"), false);
  assert.equal(closed, 1);
  await connections.stop();
});

test("task state connections ignore snapshots from a replaced generation", async () => {
  const snapshots: ((state: IpcObject, initial: boolean) => void)[] = [];
  const transport: TaskStateTransport = {
    subscribe: (task, onState) => {
      snapshots.push(onState);
      return { task, start: async () => {}, verifyOwner: async () => {}, close: () => {} };
    },
    close: () => {},
  };
  const connections = new TaskStateConnections(transport, () => 100);
  const observed: string[] = [];
  await connections.connect("binding", ref, value => observed.push(String(value.generation)), () => {});
  const replacement = { ...ref, threadId: "replacement-task" };
  await connections.connect("binding", replacement, value => observed.push(String(value.generation)), () => {});
  snapshots[0]!({ generation: "old" }, false);
  snapshots[1]!({ generation: "current" }, false);
  assert.deepEqual(observed, ["current"]);
  assert.equal(connections.matches("binding", replacement), true);
  await connections.stop();
});

test("a rejected scheduled health report cannot terminate the runtime", async t => {
  let checks = 0;
  const s = runtimeSetup(t, async () => {
    checks++;
    throw new Error("fixture health writer failure");
  });
  s.runtime.start();
  await new Promise<void>(resolve => setImmediate(resolve));
  const initialChecks = checks;
  assert.ok(initialChecks >= 1);

  s.advance(60_001);
  await s.runtime.tick();
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.ok(checks > initialChecks);
});

test("runtime audits abandoned staging without scheduling unqualified pathname recycling", async t => {
  const fileRoot = await mkdtemp(path.join(os.tmpdir(), "vkodex-runtime-stage-maintenance-"));
  const s = runtimeSetup(t, undefined, undefined, undefined, undefined, undefined, fileRoot);
  type RuntimeInternals = {
    files: {
      stagedFilePilot: { mode: "disabled" } | { mode: "single-chat"; peerId: number };
      reconcileAbandonedStageReservations(limit?: number): Promise<number>;
      auditStagedArtifactsBatch(now?: number, limit?: number): Promise<{ eligibleCount: number; ineligibleCount: number }>;
      reconcileStagedArtifactsBatch(now?: number, limit?: number): Promise<number>;
    };
  };
  const files = (s.runtime as unknown as RuntimeInternals).files;
  assert.deepEqual(files.stagedFilePilot, { mode: "disabled" });
  const abandonedLimits: number[] = [];
  const auditCalls: Array<[number | undefined, number | undefined]> = [];
  const recycleCalls: Array<[number | undefined, number | undefined]> = [];
  t.mock.method(files, "reconcileAbandonedStageReservations", async (limit?: number) => { abandonedLimits.push(limit ?? 64); return 0; });
  t.mock.method(files, "auditStagedArtifactsBatch", async (now?: number, limit?: number) => {
    auditCalls.push([now, limit]); return { eligibleCount: 0, ineligibleCount: 0 };
  });
  t.mock.method(files, "reconcileStagedArtifactsBatch", async (now?: number, limit?: number) => { recycleCalls.push([now, limit]); return 0; });
  const intervals: Array<{ callback: () => void; delay: number }> = [];
  t.mock.method(global, "setInterval", ((callback: () => void, delay?: number) => {
    intervals.push({ callback, delay: Number(delay) });
    return 0 as unknown as ReturnType<typeof setInterval>;
  }) as typeof setInterval);

  s.runtime.start();
  const tick = intervals.find(interval => interval.delay === 1_000);
  assert.ok(tick, "start keeps maintenance on the existing one-second runtime tick");
  s.advance(5 * 60_000 - 1);
  tick.callback();
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.deepEqual(abandonedLimits, []);
  assert.deepEqual(auditCalls, []);
  assert.deepEqual(recycleCalls, []);
  s.advance(1);
  tick.callback();
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.deepEqual(abandonedLimits, [8]);
  assert.deepEqual(auditCalls, [[400_000, 8]], "maintenance records bounded read-only ledger evidence");
  assert.deepEqual(recycleCalls, [], "automatic Recycle Bin moves remain off until a handle-bound deletion path is qualified");
  s.advance(-1);
  tick.callback();
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.deepEqual(abandonedLimits, [8, 8], "clock rollback schedules another bounded stage audit");
  assert.deepEqual(auditCalls, [[400_000, 8], [399_999, 8]]);
  assert.deepEqual(recycleCalls, []);
});

test("health keeps checking while the initial task subscription is still pending", async t => {
  let checks = 0;
  const s = runtimeSetup(t, async () => {
    checks++;
    throw new Error("fixture health writer failure");
  });
  s.server.onFollow = () => {}; // The owner does not deliver its initial snapshot.
  s.runtime.start();
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.ok(s.follows().includes(true));
  const initialChecks = checks;
  assert.ok(initialChecks >= 1, "health reports even while native resume is pending");
  let settled = false;
  s.advance(60_001);
  void s.runtime.tick().then(() => { settled = true; });
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(settled, false);
  assert.ok(checks > initialChecks);
});

test("reconnection shares one catalog read across subscriptions and starts them concurrently", async t => {
  const s = runtimeSetup(t);
  const tasks = [{ ...ref, title: "Fixture", workspace: "/fixture", updatedAt: 1 }];
  for (let index = 1; index <= 2; index++) {
    const task = { ...ref, threadId: `fixture-task-${index}`, title: `Fixture ${index}`, workspace: "/fixture", updatedAt: 1 };
    tasks.push(task);
    const binding = s.store.ensureBinding(task);
    s.store.setChat(binding.id, s.peerId + index, 17 + index);
  }
  let catalogReads = 0;
  s.desktop.listTasks = async () => { catalogReads++; return tasks; };
  s.server.onFollow = () => {}; // All three owners are slow to provide a snapshot.
  const pending = s.runtime.tick();
  for (let attempt = 0; attempt < 100 && s.follows().filter(Boolean).length < 3; attempt++) {
    await new Promise<void>(resolve => setImmediate(resolve));
  }
  // Panels and health may each read the catalog independently; the reconnect
  // batch itself must not add one read per attached conversation.
  assert.ok(catalogReads <= 3, `Too many catalog reads: ${catalogReads}`);
  assert.equal(s.follows().filter(Boolean).length, 3);
  await pending;
});

for (const maintenance of [false, true]) {
  test(`passive reconnect rotates past failing chats and restores active ones first (maintenance=${maintenance})`, async t => {
    const attempts: string[] = [];
    const passive: TaskStateTransport = {
      readOnly: true,
      subscribe(task) {
        attempts.push(task.threadId);
        return { task, readOnly: true, start: async () => { throw new TaskNotOpenError(); },
          verifyOwner: async () => {}, close() {} };
      },
      close() {},
    };
    const admission = maintenance
      ? { kind: "predecessor-maintenance" as const, fenceId: "fixture-fence", snapshotSha256: "a".repeat(64) } : undefined;
    const s = runtimeSetup(t, undefined, undefined, undefined, undefined, undefined, undefined, undefined, passive,
      undefined, admission);
    const tasks = Array.from({ length: 44 }, (_, i) => ({
      ...ref, threadId: i ? `reconnect-${i}` : ref.threadId, title: "Fixture", workspace: "/fixture", updatedAt: 1,
    }));
    for (const [i, task] of tasks.entries()) {
      if (i) s.store.setChat(s.store.ensureBinding(task).id, s.peerId + i, 17 + i);
    }
    s.desktop.listTasks = async () => tasks;
    const ordered = s.store.bindings();
    const busy = ordered.slice(-2);
    for (const [i, binding] of busy.entries())
      s.store.setValue("task-details:" + binding.id, { status: i ? "approval" : "running" });
    // The production one-second tick and five-second failure backoff leave the
    // first 30 chats ready again before a fixed-order scan reaches the tail.
    for (let i = 0; i < 8; i++) {
      const before = attempts.length;
      await s.runtime.tick();
      assert.ok(attempts.length - before <= 6);
      s.advance(1_000);
    }
    assert.equal(new Set(attempts).size, tasks.length, "every session got an observation attempt");
    for (const binding of busy) assert.ok(attempts.slice(0, 6).includes(binding.threadId));
    assert.equal(s.follows().filter(Boolean).length, 0, "no write-capable subscription");
  });
}

test("passive reconnect shares the last free slot with late arrivals while five starts hang", async t => {
  let release!: () => void;
  const stalled = new Promise<void>(resolve => { release = resolve; });
  const attempts: string[] = [];
  const passive: TaskStateTransport = {
    readOnly: true,
    subscribe(task) {
      attempts.push(task.threadId);
      const wait = attempts.length <= 5;
      return { task, readOnly: true, start: async () => {
        if (wait) await stalled;
        throw new TaskNotOpenError();
      }, verifyOwner: async () => {}, close() {} };
    },
    close() {},
  };
  const s = runtimeSetup(t, undefined, passive);
  const tasks = [{ ...ref, title: "Fixture", workspace: "/fixture", updatedAt: 1 }];
  s.desktop.listTasks = async () => tasks;
  function add() {
    const task = { ...tasks[0]!, threadId: `pending-${tasks.length}` };
    s.store.setChat(s.store.ensureBinding(task).id, s.peerId + tasks.length, 17 + tasks.length);
    tasks.push(task);
  }
  while (tasks.length < 15) add();
  try {
    for (let i = 0; i < 24; i++) {
      if (i === 2) add();
      await s.runtime.tick(false);
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(attempts.length, 6 + i);
      s.advance(1_000);
    }
    assert.equal(new Set(attempts).size, tasks.length);
    for (const id of attempts.slice(0, 5)) assert.equal(attempts.lastIndexOf(id), attempts.indexOf(id));
  } finally { release(); }
});

test("a stalled VK send does not hold up task reconciliation", async t => {
  const s = runtimeSetup(t);
  let release!: () => void;
  let sending = false;
  const gate = new Promise<void>(resolve => { release = resolve; });
  s.chat.send = async peerId => { sending = true; await gate; return { peerId, conversationMessageId: 1 }; };
  s.store.enqueue("stalled-vk-send", s.peerId, { text: "Fixture reply" }, s.binding.id);
  try {
    await Promise.race([
      s.runtime.tick(),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error("VK send blocked runtime update")), 200)),
    ]);
    assert.equal(sending, true);
  } finally { release(); }
});

test("a VK prompt waits only for its own subscription, not another task's resume", async t => {
  let release!: () => void;
  const slow = new Promise<void>(resolve => { release = resolve; });
  const transport: TaskStateTransport = {
    subscribe(task, onState) {
      let closed = false;
      return { task, start: async () => {
        if (task.threadId === "slow-task") await slow;
        if (!closed) onState({ ...state(), id: task.threadId }, true);
      }, verifyOwner: async () => {}, close: () => { closed = true; } };
    }, close() {},
  };
  const s = runtimeSetup(t, undefined, transport);
  const other = { ...ref, threadId: "slow-task", title: "Slow", workspace: "/fixture", updatedAt: 1 };
  const binding = s.store.ensureBinding(other); s.store.setChat(binding.id, s.peerId + 1, 18);
  s.desktop.listTasks = async () => [{ ...ref, title: "Fixture", workspace: "/fixture", updatedAt: 1 }, other];
  let submitted = false;
  s.desktop.submitWithReceipt = async () => { submitted = true; return { mode: "start", turnId: "accepted" }; };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const handling = s.runtime.handle({ eventId: "independent-prompt", peerId: s.peerId, senderId: 101, text: "Continue" });
  try {
    await Promise.race([handling, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("VK input waited for an unrelated task")), 1_000);
    })]);
    assert.equal(submitted, true);
  } finally { clearTimeout(timer); release(); await handling; }
});

test("only foreground VK input can load a cold paired chat, before one subscription and one send", async t => {
  const calls: string[] = [];
  const s = runtimeSetup(t, undefined, {
    subscribe(task, onState) {
      return { task, start: async () => { calls.push("subscribe"); onState(state(), true); }, verifyOwner: async () => {}, close: () => {} };
    }, close() {},
  });
  s.desktop.preparePairedInput = async (task, guard) => {
    assert.equal(task.threadId, s.binding.threadId);
    guard(); calls.push("prepare");
  };
  s.desktop.submitWithReceipt = async () => {
    calls.push("submit"); return { mode: "start", turnId: "accepted" };
  };
  await s.runtime.tick();
  assert.deepEqual(calls, []);
  const input = { eventId: "cold-paired", peerId: s.peerId, senderId: 101, text: "Continue" };
  await s.runtime.handle(input);
  await s.runtime.handle(input);
  assert.deepEqual(calls, ["prepare", "subscribe", "submit"]);
});

test("a cold VK input does not wait for a stalled global panel tick", async t => {
  let release!: () => void; let entered!: () => void;
  const stalled = new Promise<void>(resolve => { release = resolve; });
  const panelEntered = new Promise<void>(resolve => { entered = resolve; });
  let started = false; let submitted = false;
  const transport: TaskStateTransport = {
    subscribe(task, onState) {
      return { task, start: async () => { started = true; onState(state(), true); }, verifyOwner: async () => {}, close: () => {} };
    }, close() {},
  };
  const s = runtimeSetup(t, undefined, transport);
  const panels = (s.runtime as unknown as { manager: { panels: { tick: () => Promise<void> } } }).manager.panels;
  const originalTick = panels.tick.bind(panels);
  panels.tick = async () => { entered(); await stalled; await originalTick(); };
  s.desktop.submitWithReceipt = async () => {
    assert.equal(started, true, "target stream must start before submit");
    submitted = true; return { mode: "start", turnId: "accepted" };
  };
  const background = s.runtime.tick(false);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([panelEntered, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("panel tick did not start")), 250); })]);
    clearTimeout(timer); timer = undefined;
    await Promise.race([s.runtime.handle({ eventId: "stalled-panels", peerId: s.peerId, senderId: 101, text: "Continue" }),
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("VK input waited for global panel maintenance")), 250); })]);
    assert.equal(submitted, true);
  } finally {
    clearTimeout(timer); release(); await background;
  }
});

test("a cold VK target connects and dispatches while another binding's history poll is stalled", async t => {
  let release!: () => void; let entered!: () => void;
  const stalled = new Promise<void>(resolve => { release = resolve; });
  const pollEntered = new Promise<void>(resolve => { entered = resolve; });
  const starts: string[] = [];
  const transport: TaskStateTransport = {
    subscribe(task, onState) {
      return { task, start: async () => { starts.push(task.threadId); onState(state(), true); }, verifyOwner: async () => {}, close: () => {} };
    }, close() {},
  };
  let unrelatedId = "";
  const history: TaskHistoryRecovery = {
    enable() {}, disable() {},
    async poll(id) { if (id === unrelatedId) { entered(); await stalled; } return null; },
  };
  const s = runtimeSetup(t, undefined, transport, undefined, undefined, history);
  const unrelated = { ...ref, threadId: "stalled-history", title: "Stalled history", workspace: "/fixture", updatedAt: 1,
    rolloutPath: "C:/profiles/work/sessions/stalled-history.jsonl" };
  const other = s.store.ensureBinding(unrelated); unrelatedId = other.id; s.store.setChat(other.id, s.peerId + 1, 18);
  s.store.setValue(`task-stream-mode:${other.id}`, "detached");
  s.desktop.listTasks = async () => [{ ...ref, title: "Fixture", workspace: "/fixture", updatedAt: 1 }, unrelated];
  let submitted = false;
  s.desktop.submitWithReceipt = async () => {
    assert.ok(starts.includes(ref.threadId), "target stream must start before dispatch");
    submitted = true; return { mode: "start", turnId: "accepted" };
  };
  const background = s.runtime.tick(false);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([pollEntered, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("history poll did not start")), 250); })]);
    clearTimeout(timer); timer = undefined;
    await Promise.race([s.runtime.handle({ eventId: "cold-target", peerId: s.peerId, senderId: 101, text: "Continue" }),
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("VK input waited for unrelated history recovery")), 250); })]);
    assert.equal(submitted, true);
  } finally {
    clearTimeout(timer); release(); await background;
  }
});

test("a stalled fallback does not block another binding's background attach and later poll", async t => {
  let release!: () => void; let entered!: () => void; let started!: () => void;
  const stalled = new Promise<void>(resolve => { release = resolve; });
  const pollEntered = new Promise<void>(resolve => { entered = resolve; });
  const attachStarted = new Promise<void>(resolve => { started = resolve; });
  const enabled = new Set<string>(); let stalledPolls = 0; let survivorPolls = 0;
  let stalledId = ""; let survivorId = "";
  const history: TaskHistoryRecovery = {
    enable(id) { enabled.add(id); }, disable(id) { enabled.delete(id); },
    async poll(id) {
      if (!enabled.has(id)) return null;
      if (id === stalledId) { stalledPolls++; entered(); await stalled; }
      if (id === survivorId) survivorPolls++;
      return null;
    },
  };
  let failSurvivor!: () => void;
  const transport: TaskStateTransport = {
    readOnly: true,
    subscribe(task, onState, onError) {
      if (task.threadId === ref.threadId) failSurvivor = () => onError(new DesktopUnavailableError('Fixture observer disconnected'));
      return { task, readOnly: true, start: async () => { if (task.threadId === ref.threadId) started(); onState({ ...state([], "completed"), id: task.threadId }, true); },
        verifyOwner: async () => {}, close: () => {} };
    }, close() {},
  };
  const s = runtimeSetup(t, undefined, transport, undefined, undefined, history);
  survivorId = s.binding.id;
  const survivor = { ...ref, title: "Fixture", workspace: "/fixture", updatedAt: 1,
    rolloutPath: "C:/profiles/work/sessions/survivor.jsonl" };
  s.store.ensureBinding(survivor);
  const otherTask = { ...survivor, threadId: "stalled-fallback", title: "Stalled fallback",
    rolloutPath: "C:/profiles/work/sessions/stalled.jsonl" };
  const other = s.store.ensureBinding(otherTask); stalledId = other.id;
  s.store.setChat(other.id, s.peerId + 1, 18);
  s.store.setValue(`task-stream-mode:${other.id}`, "detached");
  s.desktop.listTasks = async () => [survivor, otherTask];
  const background = s.runtime.tick(false);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const within = async (signal: Promise<void>, reason: string) => {
    await Promise.race([signal, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(reason)), 250); })]);
    clearTimeout(timer); timer = undefined;
  };
  try {
    await within(pollEntered, "detached fallback poll did not start");
    await within(attachStarted, "unrelated background observer waited for fallback poll");
    failSurvivor();
    await within(s.runtime.tick(false), "second update waited for stalled fallback");
    assert.equal(stalledPolls, 1, "the stalled fallback must remain single-flight");
    assert.ok(survivorPolls >= 1, "a disconnected survivor must recover independently of the stalled task");
  } finally {
    clearTimeout(timer); release(); await background;
  }
});

test("rollout fallback polls no more than four detached tasks at once and rotates through all candidates", async t => {
  const enabled = new Set<string>();
  const releases = new Map<string, () => void>();
  const started: string[] = [];
  let active = 0; let maximumActive = 0;
  let startedSignal!: () => void;
  const firstWave = new Promise<void>(resolve => { startedSignal = resolve; });
  const history: TaskHistoryRecovery = {
    enable(id) { enabled.add(id); }, disable(id) { enabled.delete(id); },
    async poll(id) {
      if (!enabled.has(id)) return null;
      started.push(id); active++; maximumActive = Math.max(maximumActive, active);
      if (started.length === 4) startedSignal();
      await new Promise<void>(resolve => { releases.set(id, resolve); });
      active--;
      return null;
    },
  };
  const s = runtimeSetup(t, undefined, undefined, undefined, undefined, history);
  const tasks = Array.from({ length: 6 }, (_, index) => ({ ...ref, threadId: `fair-fallback-${index}`,
    title: `Fair fallback ${index}`, workspace: `/fair-${index}`, updatedAt: index + 1,
    rolloutPath: `C:/profiles/work/sessions/fair-fallback-${index}.jsonl` }));
  const bindings = tasks.map((task, index) => {
    const binding = s.store.ensureBinding(task);
    s.store.setChat(binding.id, s.peerId + index + 1, index + 1);
    s.store.setValue(`task-stream-mode:${binding.id}`, "detached");
    return binding;
  });
  s.desktop.listTasks = async () => tasks;
  const waitFor = async (signal: Promise<void>, reason: string) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([signal, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(reason)), 250); })]);
    } finally { if (timer) clearTimeout(timer); }
  };
  try {
    await s.runtime.tick(false);
    await waitFor(firstWave, "four detached fallback polls did not start");
    assert.equal(active, 4);
    assert.equal(maximumActive, 4);
    assert.equal(new Set(started).size, 4);

    for (const id of [...releases.keys()]) releases.get(id)!();
    await new Promise(resolve => setImmediate(resolve));
    await s.runtime.tick(false);
    for (let attempt = 0; attempt < 20 && started.length < bindings.length; attempt++) await new Promise(resolve => setImmediate(resolve));

    assert.equal(maximumActive, 4);
    assert.deepEqual(new Set(started), new Set(bindings.map(binding => binding.id)));
  } finally {
    for (const release of releases.values()) release();
  }
});

test("active native chats pick up agent replies before the next final during a long history rotation", async t => {
  const listeners = new Map<string, (snapshot: IpcObject, initial: boolean) => void>();
  const passive: TaskStateTransport = {
    readOnly: true,
    subscribe(task, onState) {
      return { task, readOnly: true, start: async () => {
        listeners.set(task.threadId, onState);
        onState({ ...state(), id: task.threadId }, true);
      }, verifyOwner: async () => {}, close() {} };
    }, close() {},
  };
  const replies = new Set<string>(), polled: string[] = [];
  const history: TaskHistoryRecovery = {
    enable() {}, disable() {}, async poll() { return null; },
    async pollAgentMessages(id, task, checkpoint) {
      polled.push(id);
      if (!replies.delete(id)) return null;
      return { checkpoint, events: [{ type: "agentCommunication", id: "agent-mail:" + id,
        turnId: "fixture-turn", text: "Reply for " + task.threadId }] };
    },
  };
  const s = runtimeSetup(t, undefined, undefined, undefined, undefined, history, undefined, undefined, passive);
  const tasks = Array.from({ length: 52 }, (_, i) => ({ ...ref, threadId: `native-${i}`, title: "Chat",
    workspace: "/fixture", updatedAt: i, rolloutPath: `C:/fixture/${i}.jsonl` }));
  tasks.forEach((task, i) => s.store.setChat(s.store.ensureBinding(task).id, s.peerId + i + 1, i + 18));
  // Pick the end of the actual rotation, independent of random binding IDs.
  const all = s.store.bindings().filter(b => b.rolloutPath);
  const live = all.slice(-2);
  for (const b of all.slice(0, -2)) s.store.setValue("task-stream-mode:" + b.id, "detached");
  s.desktop.listTasks = async () => tasks.filter(task => live.some(b => b.threadId === task.threadId));
  await tickAndObserveDelivery(s.runtime);
  for (const b of live) {
    assert.ok(listeners.has(b.threadId));
    replies.add(b.id);
  }
  // Two connected turns stay busy throughout one 52 / 4 history rotation.
  // Prioritising them must not displace any of the ordinary reads.
  for (let i = 1; i < 13; i++) {
    s.advance(1_000);
    await tickAndObserveDelivery(s.runtime);
    if (i === 1) assert.equal(replies.size, 0);
  }
  assert.equal(new Set(polled).size, all.length);
  for (const b of live) listeners.get(b.threadId)!({ ...state([
    { type: "userMessage", id: "prompt", content: [{ type: "inputText", text: "Request" }] },
    { type: "agentMessage", id: "done", phase: "final_answer", text: "Final for " + b.threadId },
  ], "completed"), id: b.threadId }, false);
  s.advance(1_000);
  await tickAndObserveDelivery(s.runtime);
  for (const b of live) {
    const messages = s.sent.filter(x => x.peerId === b.peerId).map(x => x.view.text.split("\n")[0])
      .filter(text => text === "Reply for " + b.threadId || text === "Final for " + b.threadId);
    assert.deepEqual(messages, ["Reply for " + b.threadId, "Final for " + b.threadId]);
  }
});

test("busy fallback chats share a fast rotation without starving passive history or agent messages", async t => {
  const polls: string[] = [], mail: string[] = [];
  const history: TaskHistoryRecovery = {
    enable() {}, disable() {},
    async poll(id) { polls.push(id); return null; },
    async pollAgentMessages(id) { mail.push(id); return null; },
  };
  const s = runtimeSetup(t, undefined, undefined, undefined, undefined, history);
  const tasks = Array.from({ length: 49 }, (_, i) => ({ ...ref, threadId: `work-${i}`,
    title: "Work", workspace: "/fixture", updatedAt: i + 1, rolloutPath: `C:/work/sessions/${i}.jsonl` }));
  const ids = tasks.map((task, i) => {
    const { id } = s.store.ensureBinding(task);
    s.store.setChat(id, s.peerId + i + 1, i + 18);
    s.store.setValue("task-stream-mode:" + id, "detached");
    s.store.setValue("task-details:" + id, { status: i >= tasks.length - 2 ? "running" : "idle" });
    return id;
  });
  s.desktop.listTasks = async () => tasks;
  for (let i = 0; i < 17; i++) {
    const start = polls.length;
    await s.runtime.tick(false);
    await new Promise(resolve => setImmediate(resolve));
    const wave = polls.slice(start);
    assert.equal(wave.length, 4);
    assert.equal(new Set(wave).size, wave.length);
    if (i % 2 === 1) for (const id of ids.slice(-2)) assert.ok(polls.slice(-8).includes(id));
    s.advance(1_000);
  }
  assert.deepEqual(new Set(polls), new Set(ids));
  assert.deepEqual(new Set(mail), new Set(ids));
});

test("a stalled panel refresh does not block background attach or terminal release", async t => {
  let release!: () => void; let entered!: () => void; let started!: () => void; let released!: () => void;
  const stalled = new Promise<void>(resolve => { release = resolve; });
  const panelEntered = new Promise<void>(resolve => { entered = resolve; });
  const attachStarted = new Promise<void>(resolve => { started = resolve; });
  const oldReleased = new Promise<void>(resolve => { released = resolve; });
  const starts: string[] = []; const closes: string[] = [];
  const transport: TaskStateTransport = {
    subscribe(task, onState) {
      return { task, start: async () => { starts.push(task.threadId); if (task.threadId === "new-observer") started();
        onState({ ...state(), id: task.threadId }, true); }, verifyOwner: async () => {}, close: () => {
          closes.push(task.threadId); if (task.threadId === ref.threadId) released();
        } };
    }, close() {},
  };
  const passive: TaskStateTransport = { readOnly: true, subscribe: (task, onState, onError) => ({
    ...transport.subscribe(task, onState, onError), readOnly: true,
  }), close() {} };
  const s = runtimeSetup(t, undefined, transport, undefined, undefined, undefined, undefined, undefined, passive);
  // Exercise release of a foreground command stream, not a passive observer.
  await (s.runtime as unknown as { connectBinding(binding: Binding, task: typeof ref): Promise<void> }).connectBinding(s.binding, ref);
  await s.runtime.tick();
  const previous = s.store.getValue<import("../src/core/codex-tasks.js").TaskDetails>(`task-details:${s.binding.id}`)!;
  s.store.setValue(`task-details:${s.binding.id}`, { ...previous, status: "idle" });
  const next = { ...ref, threadId: "new-observer", title: "New observer", workspace: "/fixture", updatedAt: 1 };
  const binding = s.store.ensureBinding(next); s.store.setChat(binding.id, s.peerId + 1, 18);
  s.desktop.listTasks = async () => [{ ...ref, title: "Fixture", workspace: "/fixture", updatedAt: 1 }, next];
  const panels = (s.runtime as unknown as { manager: { panels: { tick: () => Promise<void> } } }).manager.panels;
  const originalTick = panels.tick.bind(panels);
  panels.tick = async () => { entered(); await stalled; await originalTick(); };
  const background = s.runtime.tick(false);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([panelEntered, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("panel refresh did not start")), 250); })]);
    clearTimeout(timer); timer = undefined;
    await Promise.race([attachStarted, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("background attach waited for panel refresh")), 250); })]);
    clearTimeout(timer); timer = undefined;
    await Promise.race([oldReleased, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("terminal release waited for panel refresh")), 250); })]);
    clearTimeout(timer); timer = undefined;
    assert.ok(closes.includes(ref.threadId), "terminal observer release must also pass the stalled panel");
    assert.deepEqual(starts, [ref.threadId, next.threadId]);
    await Promise.race([s.runtime.tick(true, binding.id), new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("scoped tick waited for unrelated panel refresh")), 250);
    })]);
    clearTimeout(timer); timer = undefined;
  } finally {
    clearTimeout(timer); release(); await background;
  }
});

test("a stalled creator inspection does not block another binding's background observer", async t => {
  let release!: () => void; let entered!: () => void; let started!: () => void;
  const stalled = new Promise<void>(resolve => { release = resolve; });
  const inspectEntered = new Promise<void>(resolve => { entered = resolve; });
  const attachStarted = new Promise<void>(resolve => { started = resolve; });
  const transport: TaskStateTransport = {
    readOnly: true,
    subscribe(task, onState) {
      return { task, readOnly: true, start: async () => { if (task.threadId === "other-observer") started();
        onState({ ...state(), id: task.threadId }, true); }, verifyOwner: async () => {}, close: () => {} };
    }, close() {},
  };
  const s = runtimeSetup(t, undefined, transport);
  const otherTask = { ...ref, threadId: "other-observer", title: "Other observer", workspace: "/fixture", updatedAt: 1 };
  const other = s.store.ensureBinding(otherTask); s.store.setChat(other.id, s.peerId + 1, 18);
  s.desktop.listTasks = async () => [{ ...ref, title: "Fixture", workspace: "/fixture", updatedAt: 1 }, otherTask];
  s.desktop.isCreationActive = task => task.threadId === ref.threadId;
  s.desktop.inspectTask = async () => { entered(); await stalled; throw new Error("fixture creator inspection finished"); };
  const background = s.runtime.tick(false);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([inspectEntered, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("creator inspection did not start")), 250); })]);
    clearTimeout(timer); timer = undefined;
    await Promise.race([attachStarted, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("unrelated observer waited for creator inspection")), 250); })]);
  } finally {
    clearTimeout(timer); release(); await background;
  }
});

test("a foreground target attach prevents a delayed catalog refresh from creating a second stream", async t => {
  let release!: () => void; let entered!: () => void;
  const listed = new Promise<void>(resolve => { release = resolve; });
  const listEntered = new Promise<void>(resolve => { entered = resolve; });
  let signalStart!: () => void;
  const startEntered = new Promise<void>(resolve => { signalStart = resolve; });
  const starts: string[] = [];
  const transport: TaskStateTransport = {
    subscribe(task, onState) {
      return { task, start: async () => { starts.push(task.threadId); signalStart(); onState(state(), true); }, verifyOwner: async () => {}, close: () => {} };
    }, close() {},
  };
  const s = runtimeSetup(t, undefined, transport);
  let reads = 0;
  s.desktop.listTasks = async () => { reads++; if (reads === 1) { entered(); await listed; } return [{ ...ref, title: "Fixture", workspace: "/fixture", updatedAt: 1 }]; };
  s.desktop.submitWithReceipt = async () => {
    assert.deepEqual(starts, [ref.threadId], "foreground must own exactly one target stream before dispatch");
    return { mode: "start", turnId: "accepted" };
  };
  const background = s.runtime.tick(false);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([listEntered, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("catalog refresh did not start")), 250); })]);
    clearTimeout(timer); timer = undefined;
    const handling = s.runtime.handle({ eventId: "catalog-race", peerId: s.peerId, senderId: 101, text: "Continue" });
    await Promise.race([startEntered, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("foreground target waited for catalog refresh")), 250); })]);
    clearTimeout(timer); timer = undefined;
    release(); await handling;
    assert.equal(starts.filter(id => id === ref.threadId).length, 1);
  } finally {
    clearTimeout(timer); release(); await background;
  }
  assert.equal(starts.filter(id => id === ref.threadId).length, 1);
});

test("a VK input never dispatches after its binding transfers while target connection is pending", async t => {
  let release!: () => void; let entered!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  const started = new Promise<void>(resolve => { entered = resolve; });
  const transport: TaskStateTransport = {
    subscribe(task, onState) {
      return { task, start: async () => { entered(); await pending; onState(state(), true); }, verifyOwner: async () => {}, close: () => {} };
    }, close() {},
  };
  const s = runtimeSetup(t, undefined, transport);
  const source = s.store.getBinding(s.binding.id)!;
  const target = { ...ref, threadId: "transferred-target", title: "Transferred", workspace: "/target", sourceId: "work", updatedAt: 2 };
  let catalog: readonly DesktopTask[] = [{ ...ref, title: "Fixture", workspace: "/fixture", updatedAt: 1 }];
  s.desktop.listTasks = async () => catalog;
  const submitted: string[] = [];
  s.desktop.submitWithReceipt = async request => { submitted.push(request.task.threadId); return { mode: "start", turnId: "accepted" }; };
  const handling = s.runtime.handle({ eventId: "transfer-during-connect", peerId: s.peerId, senderId: 101, text: "Continue" });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([started, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("target connection did not start")), 250); })]);
    clearTimeout(timer); timer = undefined;
    const transfer: TaskTransferRecord = { id: "transfer-during-connect", bindingId: source.id, startedAt: 100_000,
      source, targetSourceId: "work", targetProjectId: null, phase: "targetCreated", version: 2 };
    s.store.beginTransfer(transfer); s.store.switchTransfer(transfer, target, 100_001); catalog = [target];
    release(); await handling;
    assert.deepEqual(submitted, []);
  } finally {
    clearTimeout(timer); release(); await handling;
  }
});

test("a late fallback poll cannot overwrite the live checkpoint acquired for a VK input", async t => {
  let release!: () => void; let entered!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  const pollEntered = new Promise<void>(resolve => { entered = resolve; });
  const staleCheckpoint = { since: 1, lastObservedAt: 1, activeAtAttach: [], active: [], seen: {} };
  const history: TaskHistoryRecovery = {
    enable() {}, disable() {},
    async poll() {
      entered(); await pending;
      return { events: [{ type: "final" as const, id: "stale-final", turnId: "stale-turn", text: "Stale fallback answer" }],
        historyRebuilt: false, checkpoint: staleCheckpoint, failure: null };
    },
  };
  let started = false;
  const transport: TaskStateTransport = {
    subscribe(task, onState) {
      return { task, start: async () => { started = true; onState(state(), true); }, verifyOwner: async () => {}, close: () => {} };
    }, close() {},
  };
  const s = runtimeSetup(t, undefined, transport, undefined, undefined, history);
  const detached = { ...ref, title: "Fixture", workspace: "/fixture", updatedAt: 1,
    rolloutPath: "C:/profiles/work/sessions/fresh-connection.jsonl" };
  s.store.ensureBinding(detached);
  s.store.setValue(`task-stream-mode:${s.binding.id}`, "detached");
  s.desktop.listTasks = async () => [detached];
  s.desktop.submitWithReceipt = async () => {
    assert.equal(started, true); return { mode: "start", turnId: "accepted-turn" };
  };
  const background = s.runtime.tick(false);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([pollEntered, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("fallback poll did not start")), 250); })]);
    clearTimeout(timer); timer = undefined;
    await Promise.race([s.runtime.handle({ eventId: "fresh-connection", peerId: s.peerId, senderId: 101, text: "Continue" }),
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("foreground connection waited for fallback poll")), 250); })]);
    const liveCheckpoint = s.store.getValue<import("../src/core/task-observation.js").TaskObservationCheckpoint>(`projection:${s.binding.id}`);
    assert.ok(liveCheckpoint);
    release(); await background;
    assert.deepEqual(s.store.getValue(`projection:${s.binding.id}`), liveCheckpoint);
    assert.equal(s.store.pendingDeliveries().some(item => item.view.text.includes("Stale fallback answer")), false);
    assert.equal(s.sent.some(item => item.view.text.includes("Stale fallback answer")), false);
  } finally {
    clearTimeout(timer); release(); await background;
  }
});

test("a rejected target stream start sends no prompt and releases the reacquire gate", async t => {
  let attempts = 0; let submitted = 0;
  const transport: TaskStateTransport = {
    subscribe(task, onState) {
      return { task, start: async () => {
        attempts++;
        if (attempts === 1) throw new TaskNotOpenError();
        onState(state(), true);
      }, verifyOwner: async () => {}, close: () => {} };
    }, close() {},
  };
  const s = runtimeSetup(t, undefined, transport);
  s.desktop.submitWithReceipt = async () => { submitted++; return { mode: "start", turnId: "accepted" }; };
  const pending = (s.runtime as unknown as { pendingReacquire: Set<string> }).pendingReacquire;
  await s.runtime.handle({ eventId: "rejected-stream", peerId: s.peerId, senderId: 101, text: "Continue" });
  assert.equal(submitted, 0);
  assert.equal(pending.has(s.binding.id), false);
  await s.runtime.handle({ eventId: "rejected-stream-retry", peerId: s.peerId, senderId: 101, text: "Continue" });
  assert.equal(submitted, 1);
  assert.equal(pending.has(s.binding.id), false);
});

test("detach remains available without acquiring an unavailable target stream", async t => {
  let subscriptions = 0;
  const transport: TaskStateTransport = {
    subscribe(task) {
      subscriptions++;
      return { task, start: async () => { throw new Error("target stream must not be acquired for /detach"); }, verifyOwner: async () => {}, close: () => {} };
    }, close() {},
  };
  const s = runtimeSetup(t, undefined, transport);
  await s.runtime.handle({ eventId: "detach-without-owner", peerId: s.peerId, senderId: 101, text: "/detach" });
  assert.equal(subscriptions, 0);
  assert.equal(s.store.getBinding(s.binding.id)!.attached, false);
});

test("an active creator accepts its protected input without a competing task stream", async t => {
  let subscriptions = 0; let submitted = 0;
  const transport: TaskStateTransport = {
    subscribe(task) {
      subscriptions++;
      return { task, start: async () => { throw new Error("active creator must not acquire a competing stream"); }, verifyOwner: async () => {}, close: () => {} };
    }, close() {},
  };
  const s = runtimeSetup(t, undefined, transport);
  s.desktop.isCreationActive = () => true;
  s.desktop.submitWithReceipt = async () => { submitted++; return { mode: "start", turnId: "creator-turn" }; };
  await s.runtime.handle({ eventId: "creator-protected", peerId: s.peerId, senderId: 101, text: "Continue" });
  assert.equal(subscriptions, 0);
  assert.equal(submitted, 1);
});

test("the durable VK inbox claim exists before a target stream finishes acquiring", async t => {
  let release!: () => void; let entered!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  const started = new Promise<void>(resolve => { entered = resolve; });
  let submitted = 0;
  const transport: TaskStateTransport = {
    subscribe(task, onState) {
      return { task, start: async () => { entered(); await pending; onState(state(), true); }, verifyOwner: async () => {}, close: () => {} };
    }, close() {},
  };
  const s = runtimeSetup(t, undefined, transport);
  s.desktop.submitWithReceipt = async () => { submitted++; return { mode: "start", turnId: "accepted" }; };
  const input = { eventId: "durable-before-stream", peerId: s.peerId, senderId: 303, text: "/continue-from-member" };
  const inboxKey = JSON.stringify([input.peerId, input.eventId]);
  const handling = s.runtime.handle(input);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([started, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("target stream did not start")), 250); })]);
    clearTimeout(timer); timer = undefined;
    assert.equal(s.store.inputState(inboxKey), "processing");
    assert.equal(submitted, 0);
    release(); await handling;
    assert.equal(submitted, 1);
  } finally {
    clearTimeout(timer); release(); await handling;
  }
});

test("terminal observation closes its subscription even while final VK delivery is stalled", async t => {
  let publish!: (snapshot: IpcObject, initial: boolean) => void; let closes = 0;
  const transport: TaskStateTransport = {
    subscribe(task, onState) {
      publish = onState;
      return { task, start: async () => onState(state(), true), verifyOwner: async () => {}, close: () => { closes++; } };
    }, close() {},
  };
  const s = runtimeSetup(t, undefined, transport);
  // Background recovery cannot acquire this command transport anymore.
  await (s.runtime as unknown as { connectBinding(binding: Binding, task: typeof ref): Promise<void> }).connectBinding(s.binding, ref);
  await s.runtime.tick();
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  s.chat.send = async peerId => { await pending; return { peerId, conversationMessageId: 100 }; };
  s.store.enqueue("final-durable", s.peerId, { text: "Durable final" }, s.binding.id);
  try {
    await s.runtime.tick(false);
    publish(state([], "completed"), false);
    assert.equal(closes, 1);
    assert.ok(s.store.pendingDeliveries().some(value => value.view.text === "Durable final"));
  } finally { release(); }
});

test("native owner request handling is opt-in and declines requests by default", async () => {
  const server = new Server(); const client = new DesktopIpcClient(() => server, 100);
  const request = { type: "request", requestId: "owner-read", sourceClientId: "follower", method: "thread-owner-discovery",
    version: 1, params: { hostId: "local", conversationId: "isolated" } };
  try {
    await client.connect();
    server.send({ type: "client-discovery-request", requestId: "discover", request });
    server.send(request);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(server.received.find(message => message.type === "client-discovery-response"), {
      type: "client-discovery-response", requestId: "discover", response: { canHandle: false },
    });
    assert.equal(server.received.find(message => message.requestId === "owner-read")?.error, "no-handler-for-request");
  } finally { client.close(); }
});

test("opt-in native owner rechecks scope/version and returns the native response envelope", async () => {
  const server = new Server(); let allowed = true; let handled = 0;
  const client = new DesktopIpcClient(() => server, 100, {
    canHandle: request => allowed && (request.hostId === undefined || request.hostId === "local")
      && request.method === "thread-owner-discovery" && request.version === 1
      && request.params.hostId === "local" && request.params.conversationId === "isolated",
    handle: async () => { handled++; return { supportsUntrustedAppInput: false }; },
  });
  const request = { type: "request", requestId: "owner-read", sourceClientId: "follower", method: "thread-owner-discovery",
    version: 1, params: { hostId: "local", conversationId: "isolated" } };
  try {
    await client.connect();
    for (const [index, value] of [request, { ...request, version: 2 },
      { ...request, params: { hostId: "local", conversationId: "production" } },
      { ...request, hostId: "remote-host" }, { ...request, hostId: 1 },
      { ...request, sourceClientId: null }].entries()) {
      server.send({ type: "client-discovery-request", requestId: `discover-${index}`, request: value });
    }
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(server.received.filter(message => message.type === "client-discovery-response")
      .map(message => (message.response as IpcObject).canHandle), [true, false, false, false, false, false]);
    server.send(request);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(server.received.find(message => message.requestId === "owner-read"), {
      type: "response", requestId: "owner-read", resultType: "success", method: "thread-owner-discovery",
      handledByClientId: "bridge-client", result: { supportsUntrustedAppInput: false },
    });
    server.send({ ...request, requestId: "other-target", targetClientId: "other-client" });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(server.received.find(message => message.requestId === "other-target")?.error, "no-handler-for-request");
    allowed = false;
    server.send({ ...request, requestId: "revoked" });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(handled, 1);
    assert.equal(server.received.find(message => message.requestId === "revoked")?.error, "no-handler-for-request");
  } finally { client.close(); }
});

test("IPC observer failures do not close the connection or suppress other consumers", async () => {
  const server = new Server(); const client = new DesktopIpcClient(() => server, 100);
  let events = 0; let disconnects = 0;
  client.onBroadcast(() => { throw new Error("bad observer"); });
  client.onBroadcast(() => { events++; });
  client.onDisconnect(() => { throw new Error("bad cleanup"); });
  client.onDisconnect(() => { disconnects++; });
  try {
    await client.connect();
    const pending = client.request("thread-owner-discovery", 1, { conversationId: "fixture-task" });
    server.send({ type: "broadcast", method: "fixture-event", targetClientIds: ["bridge-client"] });
    await pending;
    assert.equal(events, 1);
    assert.equal(server.destroyed, false);
    assert.equal(disconnects, 0);
    client.close();
    assert.equal(disconnects, 1);
  } finally { client.close(); }
});

test("IPC delivers untargeted broadcasts and ignores empty, foreign, or malformed targets", async () => {
  const server = new Server(); const client = new DesktopIpcClient(() => server, 100);
  const seen: string[] = [];
  client.onBroadcast(() => { throw new Error("bad observer"); });
  client.onBroadcast(message => { seen.push(String(message.method)); });
  try {
    await client.connect();
    server.send({ type: "broadcast", method: "untargeted-omitted" });
    server.send({ type: "broadcast", method: "untargeted-null", targetClientIds: null });
    server.send({ type: "broadcast", method: "targeted-self", targetClientIds: ["bridge-client"] });
    server.send({ type: "broadcast", method: "targeted-empty", targetClientIds: [] });
    server.send({ type: "broadcast", method: "targeted-other", targetClientIds: ["other-client"] });
    server.send({ type: "broadcast", method: "targeted-malformed", targetClientIds: "bridge-client" });
    server.send({ type: "broadcast", method: "targeted-mixed-number", targetClientIds: ["bridge-client", 42] });
    server.send({ type: "broadcast", method: "targeted-mixed-null", targetClientIds: ["bridge-client", null] });
    server.send({ type: "broadcast", method: "targeted-empty-id", targetClientIds: ["bridge-client", ""] });
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(seen, ["untargeted-omitted", "untargeted-null", "targeted-self"]);
    assert.equal(server.destroyed, false);
  } finally { client.close(); }
});

test("native owner errors are redacted and late results never reach a replacement connection", async () => {
  const first = new Server(); const second = new Server(); const servers = [first, second];
  let finish!: (result: IpcObject) => void; let receivedSignal: AbortSignal | null = null;
  const failureCategories: string[] = [];
  const client = new DesktopIpcClient(() => servers.shift()!, 100, {
    canHandle: () => true,
    onRequestFailure: category => { failureCategories.push(category); },
    handle: async (request, signal) => {
      if (request.params.fail) throw new Error("PRIVATE BACKEND DETAILS");
      receivedSignal = signal;
      return new Promise<IpcObject>(resolve => { finish = resolve; });
    },
  });
  const request = { type: "request", requestId: "error", sourceClientId: "follower", method: "read", version: 1, params: { fail: true } };
  try {
    await client.connect(); first.send(request);
    await new Promise(resolve => setImmediate(resolve));
    const error = first.received.find(message => message.requestId === "error");
    assert.equal(error?.error, "error-handling-request");
    assert.equal(JSON.stringify(error).includes("PRIVATE"), false);
    assert.deepEqual(failureCategories, ["unclassified"]);
    first.send({ ...request, requestId: "late", params: {} });
    await new Promise(resolve => setImmediate(resolve));
    client.close();
    assert.equal((receivedSignal as AbortSignal | null)?.aborted, true);
    await client.connect(); finish({ ok: true });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(first.received.some(message => message.requestId === "late"), false);
    assert.equal(second.received.some(message => message.requestId === "late"), false);
  } finally { client.close(); }
});

test("native owner IPC diagnostics classify fixed admission refusals without exposing request or error data", async () => {
  const server = new Server();
  const categories: string[] = [];
  const client = new DesktopIpcClient(() => server, 100, {
    canHandle: () => true,
    onRequestFailure: category => { categories.push(category); },
    handle: async request => {
      if (request.params.kind === "settings")
        throw new Error("Native repeated admission refused: effective settings changed");
      if (request.params.kind === "owner")
        throw new Error("Native repeated admission refused: owner not confirmed");
      if (request.params.kind === "shape") throw new ManagedNativeQueueRefusal('request-shape');
      if (request.params.kind === "baseline") throw new ManagedNativeQueueRefusal('baseline');
      throw new Error("PRIVATE C:\\Users\\admin\\secret.txt token=top-secret");
    },
  });
  try {
    await client.connect();
    for (const kind of ["settings", "owner", "shape", "baseline", "unexpected"]) {
      server.send({ type: "request", requestId: kind, sourceClientId: "private-source-id",
        method: "thread-follower-set-queued-follow-ups-state", version: 1, params: { kind } });
    }
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(categories, ["settings-refused", "owner-refused", "queue-shape-refused",
      "queue-baseline-refused", "unclassified"]);
    assert.deepEqual(server.received.filter(message => ["settings", "owner", "shape", "baseline", "unexpected"].includes(String(message.requestId)))
      .map(message => message.error), Array(5).fill("error-handling-request"));
    assert.equal(JSON.stringify(categories).includes("PRIVATE"), false);
    assert.equal(JSON.stringify(server.received).includes("top-secret"), false);
  } finally { client.close(); }
});

test("IPC abort callbacks cannot write to a closing connection and can reconnect immediately", async () => {
  const first = new Server(); const second = new Server(); const servers = [first, second];
  let reconnect: Promise<void> | undefined;
  let rejectedWrite: Promise<void> | undefined;
  let finish!: (result: IpcObject) => void;
  const client = new DesktopIpcClient(() => servers.shift()!, 100, {
    canHandle: () => true,
    handle: async (_request, signal) => {
      signal.addEventListener("abort", () => {
        rejectedWrite = assert.rejects(client.request("closing-mutation", 1, {}, { mutating: true }), DesktopUnavailableError);
        reconnect = client.connect();
      }, { once: true });
      return new Promise<IpcObject>(resolve => { finish = resolve; });
    },
  });
  try {
    await client.connect();
    first.send({ type: "request", requestId: "pending-owner", sourceClientId: "follower", method: "read", version: 1, params: {} });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(typeof finish, "function");
    client.close();
    await rejectedWrite;
    await reconnect;
    assert.equal(first.received.some(message => message.method === "closing-mutation"), false);
    assert.equal(second.received.filter(message => message.method === "initialize").length, 1);
    await client.request("thread-owner-discovery", 1, { conversationId: ref.threadId });
    finish({ ok: true });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(second.received.some(message => message.requestId === "pending-owner"), false);
  } finally { client.close(); }
});

test("IPC decoding accepts fragmented headers and multiple frames without trusting frame lengths", () => {
  const decoder = new FrameDecoder(); const one = encodeFrame({ type: "one" }); const two = encodeFrame({ type: "two" });
  assert.deepEqual(decoder.push(one.subarray(0, 2)), []);
  assert.deepEqual(decoder.push(Buffer.concat([one.subarray(2), two])), [{ type: "one" }, { type: "two" }]);
  const huge = Buffer.alloc(4); huge.writeUInt32LE(256 * 1024 * 1024 + 1);
  assert.throws(() => new FrameDecoder().push(huge), /256 МиБ/u);
  assert.throws(() => new FrameDecoder().push(Buffer.from([0, 0, 0, 0])), /размер/u);
  const invalid = Buffer.from("[]"); const header = Buffer.alloc(4); header.writeUInt32LE(invalid.length);
  assert.throws(() => new FrameDecoder().push(Buffer.concat([header, invalid])), /Invalid IPC frame/u);
});

test("IPC decoding accepts large UTF-8 frames in chunks and continues with the next frame", () => {
  const text = "я".repeat(5 * 1024 * 1024) + "end";
  const payload = Buffer.from(JSON.stringify({ text })); const header = Buffer.alloc(4); header.writeUInt32LE(payload.length);
  // Construct the desktop's wire frame independently of the bridge's encoder.
  const input = Buffer.concat([header, payload, encodeFrame({ type: "after-large-frame" })]);
  const decoder = new FrameDecoder(); const messages: IpcObject[] = [];
  for (let offset = 0; offset < input.length; offset += 65_537) messages.push(...decoder.push(input.subarray(offset, offset + 65_537)));
  assert.equal(messages.length, 2);
  assert.equal(messages[0]!.text, text);
  assert.deepEqual(messages[1], { type: "after-large-frame" });
});

test("turn input requests normalize missing text_elements before native dispatch", async () => {
  const server = new Server(); const client = new DesktopIpcClient(() => server, 100);
  const original = { conversationId: ref.threadId, turnStart: { request: { input: [
    { type: "text", text: "hello" }, { type: "text", text: "kept", text_elements: [{ placeholder: "aeon-continuation" }] },
    { type: "localImage", path: "C:/fixture.png" },
  ] } } };
  try {
    await client.connect(); await client.request("thread-follower-start-turn", 2, original);
    const sent = server.received.find(message => message.method === "thread-follower-start-turn")!;
    assert.deepEqual(((sent.params as IpcObject).turnStart as IpcObject).request, { input: [
      { type: "text", text: "hello", text_elements: [] }, { type: "text", text: "kept", text_elements: [{ placeholder: "aeon-continuation" }] },
      { type: "localImage", path: "C:/fixture.png" },
    ] });
    assert.deepEqual(original.turnStart.request.input[0], { type: "text", text: "hello" });
    const before = server.received.length;
    await assert.rejects(client.request("thread-follower-steer-turn", 1, { input: null as unknown as never }), /input/u);
    await assert.rejects(client.request("thread-follower-steer-turn", 1, { input: [{ type: "text", text: "bad", text_elements: null as unknown as never }] }), /text_elements/u);
    await assert.rejects(client.request("thread-follower-steer-turn", 1, { input: [{ type: "text", text: "bad", text_elements: "bad" as unknown as never }] }), /text_elements/u);
    assert.equal(server.received.length, before);
    await client.request("thread-follower-steer-turn", 1, { input: [{ type: "text", text: "steer" }] });
    const steer = server.received.find(message => message.method === "thread-follower-steer-turn")!;
    assert.deepEqual((steer.params as IpcObject).input, [{ type: "text", text: "steer", text_elements: [] }]);
    await client.request("unrelated-method", 2, { input: [{ type: "text", text: "untouched" }] });
    const unrelated = server.received.find(message => message.method === "unrelated-method")!;
    assert.deepEqual(unrelated.params, { input: [{ type: "text", text: "untouched" }] });
  } finally { client.close(); }
});

test("runtime connects a large task and mirrors progress without forwarding tool output", async t => {
  const s = runtimeSetup(t);
  s.server.dataState = state([
    { id: "prompt", type: "userMessage", content: [{ type: "text", text: "Inspect this task" }] },
    { id: "command", type: "commandExecution", output: "x".repeat(24 * 1024 * 1024) },
    { id: "old-progress", type: "agentMessage", phase: "commentary", text: "Progress before connecting" },
  ]);
  await tickAndObserveDelivery(s.runtime);
  assert.deepEqual(s.follows(), [true]);
  assert.equal(s.server.destroyed, false);
  assert.match(s.sent[0]!.view.text, /^думаю\.\.\. · обновлено \d{2}:\d{2}:\d{2}$/u);
  s.server.send({ type: "broadcast", method: "thread-stream-state-changed", version: 11, sourceClientId: "owner", targetClientIds: ["bridge-client"], params: {
    hostId: ref.hostId, conversationId: ref.threadId, change: { type: "patches", baseRevision: 1, revision: 2, patches: [
      { op: "add", path: ["turnHistory", "history", "entitiesByKey", "tail", "items", 3], value: { id: "progress", type: "agentMessage", phase: "commentary", text: "Progress after connecting" } },
    ] },
  } });
  await new Promise(resolve => setImmediate(resolve));
  await tickAndObserveDelivery(s.runtime);
  assert.equal(s.sent.at(-2)!.view.text, "Progress after connecting");
  assert.match(s.sent.at(-1)!.view.text, /^думаю\.\.\. · обновлено \d{2}:\d{2}:\d{2}$/u);
});

test("runtime reports the actual connection failure without leaking malformed IPC contents", async t => {
  const s = runtimeSetup(t);
  const oversized = Buffer.alloc(4); oversized.writeUInt32LE(256 * 1024 * 1024 + 1);
  s.server.onFollow = () => s.server.push(oversized);
  await tickAndObserveDelivery(s.runtime);
  assert.equal(s.sent.length, 1);
  assert.match(s.sent[0]!.view.text, /256 МиБ/u);
  assert.doesNotMatch(s.sent[0]!.view.text, /Открой её/u);

  const broken = new Server(); const client = new DesktopIpcClient(() => broken, 50); t.after(() => client.close());
  const content = Buffer.from('{"private-data"'); const header = Buffer.alloc(4); header.writeUInt32LE(content.length);
  broken.onFollow = () => broken.push(Buffer.concat([header, content]));
  const subscription = new TaskSubscription(client, ref, () => assert.fail("Malformed state accepted"), () => {});
  await assert.rejects(subscription.start(100), error => error instanceof DesktopUnavailableError && /прочитать/u.test(error.message) && !error.message.includes("private-data"));
});

test("diagnostic runtime preserves the swallowed discovery failure and emits zero prompt dispatch", async t => {
  const s = runtimeSetup(t); s.server.rejectDiscovery = true;
  const records: DiagnosticRecord[] = [];
  await withDiagnosticSink(record => { records.push(record); }, () => s.runtime.handle({
    peerId: s.peerId, senderId: s.access.ownerId, eventId: "message:99001", text: "never send this fixture" }));
  const cause = records.find(record => record.event === "connection.result" && record.outcome === "failure");
  assert.equal(cause?.errorType, "TaskNotOpenError");
  assert.ok(cause?.connectionAttemptId);
  assert.ok(cause?.attemptId);
  assert.equal(records.find(record => record.event === "input.result")?.outcome, "not-dispatched");
  assert.equal(records.some(record => record.event === "input.adapter"), false);
  assert.equal(JSON.stringify(records).includes("never send this fixture"), false);
});

test("diagnostic IPC client rejects a snapshot above its smaller inbound limit before allocation", async t => {
  assert.throws(() => new FrameDecoder(0), RangeError);
  assert.throws(() => new DesktopIpcClient(() => new Server(), 50, null, 256 * 1024 * 1024 + 1), RangeError);
  const server = new Server();
  const client = new DesktopIpcClient(() => server, 50, null, 1024);
  t.after(() => client.close());
  const oversized = Buffer.alloc(4); oversized.writeUInt32LE(1025);
  server.onFollow = () => server.push(oversized);
  const subscription = new TaskSubscription(client, ref, () => assert.fail("Oversized snapshot accepted"), () => {});
  await assert.rejects(subscription.start(100), error => error instanceof DesktopUnavailableError && /1024 байт/u.test(error.message));
  assert.equal(server.received.some(message => String(message.method).startsWith("thread-follower-")), false);
});

test("runtime silently retries desktop discovery while a task owner is loading", async t => {
  const s = runtimeSetup(t); s.server.rejectDiscovery = true;
  s.store.setValue(`task-details:${s.binding.id}`, { status: "running", workspace: "/fixture", model: null, effort: null, nextModel: null, nextEffort: null, context: null });
  await s.runtime.tick();
  assert.equal(s.sent.length, 0);
  assert.equal(s.store.getBinding(s.binding.id)!.attached, true);
  assert.equal(s.store.getValue<{ status: string }>(`task-details:${s.binding.id}`)!.status, "unavailable");
  assert.equal(s.server.received.filter(message => message.method === "thread-owner-discovery").length, 1);

  s.advance(5_001); await s.runtime.tick();
  assert.equal(s.sent.length, 0);
  assert.equal(s.server.received.filter(message => message.method === "thread-owner-discovery").length, 2);
});

test("runtime animates an active task between desktop events and stops when its turn completes", async t => {
  const s = runtimeSetup(t); await tickAndObserveDelivery(s.runtime);
  s.advance(20_000); await tickAndObserveDelivery(s.runtime);
  assert.match(s.edits.at(-1)!.view.text, /^думаю\.\. · обновлено \d{2}:\d{2}:\d{2}$/u);
  s.server.dataState = state([], "completed"); s.server.snapshot();
  await new Promise(resolve => setImmediate(resolve)); s.advance(3_000); await tickAndObserveDelivery(s.runtime);
  assert.equal(s.edits.at(-1)!.view.text, "Готово.");
  const count = s.edits.length; s.advance(); await tickAndObserveDelivery(s.runtime); assert.equal(s.edits.length, count);
});

test("revision patches apply atomically and reject gaps, invalid paths, and prototype pollution", () => {
  const revision = new RevisionedState();
  revision.accept({ type: "snapshot", revision: 1, conversationState: { rows: [{ text: "a" }] } });
  revision.accept({ type: "patches", baseRevision: 1, revision: 2, patches: [{ op: "replace", path: ["rows", 0, "text"], value: "b" }, { op: "add", path: ["rows", 1], value: { text: "c" } }] });
  assert.deepEqual(revision.current, { rows: [{ text: "b" }, { text: "c" }] });
  assert.throws(() => revision.accept({ type: "patches", baseRevision: 1, revision: 3, patches: [] }), /gap/u);
  assert.throws(() => revision.accept({ type: "patches", baseRevision: 2, revision: 3, patches: [{ op: "replace", path: ["rows", 0, "text"], value: "corrupt" }, { op: "add", path: ["__proto__", "polluted"], value: true }] }));
  assert.equal(revision.currentRevision, 2); assert.deepEqual(revision.current, { rows: [{ text: "b" }, { text: "c" }] });
  assert.equal(Object.hasOwn({}, "polluted"), false);
});

test("subscription uses honest client registration and filters other tasks and owners", async t => {
  const server = new Server(); const client = new DesktopIpcClient(() => server, 50); t.after(() => client.close());
  let updates = 0;
  const subscription = new TaskSubscription(client, ref, () => { updates++; }, () => {});
  server.onFollow = () => { server.snapshot(11, "other-owner"); server.snapshot(11, "owner", "other-task"); server.snapshot(); };
  await withDiagnosticSink(() => { throw new Error("Diagnostic sink unavailable"); }, () => subscription.start(100));
  assert.equal(updates, 1);
  assert.deepEqual(server.received[0]!.params, { clientType: "vkodex" });
  subscription.close();
  assert.ok(server.received.some(message => message.method === "thread-stream-following-changed" && isObject(message.params) && message.params.following === false));
});

test("subscription diagnostics retain the owner discovery refusal before translating it", async t => {
  const server = new Server(); server.rejectDiscovery = true;
  const client = new DesktopIpcClient(() => server, 50); t.after(() => client.close());
  const records: DiagnosticRecord[] = [];
  const subscription = new TaskSubscription(client, { ...ref, threadId: "private-task-identifier" },
    () => assert.fail("Missing owner delivered state"), () => {});
  await withDiagnosticSink(record => { records.push(record); }, async () => {
    await assert.rejects(subscription.start(100), TaskNotOpenError);
  });
  assert.ok(records.some(record => record.event === "subscription.stage" && record.stage === "discover-owner"
    && record.outcome === "failure" && record.reason === "no-client-found"));
  assert.equal(records.some(record => record.stage === "snapshot"), false);
  assert.equal(server.received.filter(message => message.method === "thread-owner-discovery").length, 1);
  assert.equal(server.received.some(message => String(message.method).startsWith("thread-follower-")), false);
  assert.doesNotMatch(JSON.stringify(records), /private-task-identifier|handledByClientId|params/u);
});

test("subscription diagnostics keep their initiating scope for later wire callbacks", async t => {
  const server = new Server(); const client = new DesktopIpcClient(() => server, 50); t.after(() => client.close());
  const records: DiagnosticRecord[] = [], unrelated: DiagnosticRecord[] = [];
  let failures = 0;
  const subscription = new TaskSubscription(client, ref, () => {}, () => { failures++; });
  const attemptId = "123e4567-e89b-42d3-a456-426614174000";
  await withDiagnosticSink(record => { records.push(record); }, () => diagnosticScope({ attemptId }, () => subscription.start(100)));
  assert.ok(records.some(record => record.stage === "ready" && record.outcome === "success"));
  await withDiagnosticSink(record => { unrelated.push(record); }, () => diagnosticScope({
    attemptId: "123e4567-e89b-42d3-a456-426614174001",
  }, async () => {
    server.snapshot(999);
    await new Promise(resolve => setImmediate(resolve));
  }));
  assert.equal(failures, 1);
  assert.equal(unrelated.length, 0);
  assert.ok(records.some(record => record.stage === "protocol-mismatch" && record.attemptId === attemptId));
  assert.ok(records.every(record => record.attemptId === attemptId));
});

test("runtime rediscovers a replaced owner on a surviving IPC broker and recovers only its final", async t => {
  const s = runtimeSetup(t);
  s.server.dataState = state([{ id: "old-progress", type: "agentMessage", phase: "commentary", text: "Old progress" }]);
  await tickAndObserveDelivery(s.runtime);
  s.server.ownerId = "replacement-owner";
  s.server.dataState = state([
    { id: "old-progress", type: "agentMessage", phase: "commentary", text: "Old progress" },
    { id: "final", type: "agentMessage", phase: "final_answer", text: "Recovered final" },
  ], "completed");
  s.advance(); await tickAndObserveDelivery(s.runtime);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(s.server.destroyed, false);
  s.advance(5_001); await tickAndObserveDelivery(s.runtime);
  assert.equal(s.store.getValue<{ status: string }>(`task-details:${s.binding.id}`)?.status, "idle");
  assert.equal(s.sent.filter(message => message.view.text.startsWith("Recovered final")).length, 1);
  assert.equal(s.sent.some(message => message.view.text === "Old progress"), false);
  // A delayed snapshot from the former owner cannot revive its running turn.
  s.server.dataState = state(); s.server.snapshot(11, "owner");
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(s.store.getValue<{ status: string }>(`task-details:${s.binding.id}`)?.status, "idle");
  assert.equal(s.server.received.some(message => String(message.method).startsWith("thread-follower-")), false);
});

test("a missing owner stops the thinking indicator although the broker socket is still open", async t => {
  const s = runtimeSetup(t); await s.runtime.tick();
  s.server.rejectDiscovery = true;
  s.advance(); await s.runtime.tick();
  await new Promise(resolve => setImmediate(resolve));
  s.advance(1_000); await s.runtime.tick();
  assert.equal(s.server.destroyed, false);
  assert.equal(s.store.getValue<{ status: string }>(`activity:${s.binding.id}`)?.status, "unavailable");
  assert.equal(s.store.getValue<{ status: string }>(`task-details:${s.binding.id}`)?.status, "unavailable");
});

test("events from a closed IPC socket cannot close or corrupt the replacement connection", async t => {
  const old = new Server(); const next = new Server(); let connects = 0;
  const client = new DesktopIpcClient(() => connects++ === 0 ? old : next, 100); t.after(() => client.close());
  await client.connect(); client.close(); await client.connect();
  old.emit("data", Buffer.from([0, 0, 0, 0]));
  old.emit("error", new Error("late socket error"));
  const reply = await client.request("thread-owner-discovery", 1, { hostId: ref.hostId, conversationId: ref.threadId });
  assert.equal(reply.handledByClientId, "owner"); assert.equal(next.destroyed, false);
});

test("systemError overrides orphaned history, reports usage limits once and permits a new turn", async t => {
  const s = runtimeSetup(t); await s.runtime.tick();
  s.server.dataState = {
    id: ref.threadId, hostId: ref.hostId, resumeState: "resumed", threadRuntimeStatus: { type: "systemError" },
    turns: [
      { turnId: "orphan", turnStartedAtMs: 10, status: "inProgress", items: [] },
      { turnId: "fixture-turn", turnStartedAtMs: 100, status: "failed", items: [{ type: "error", errorInfo: "usageLimitExceeded", message: "PRIVATE ERROR SENTINEL" }] },
    ],
  };
  s.server.snapshot(); await new Promise(resolve => setImmediate(resolve)); await s.runtime.tick();
  const details = taskDetails(s.server.dataState);
  assert.equal(details.status, "failed"); assert.equal(details.failure, "usageLimit");
  assert.equal(s.store.getValue<{ status: string }>(`activity:${s.binding.id}`)?.status, "failed");
  s.server.snapshot(); await new Promise(resolve => setImmediate(resolve)); s.advance(); await s.runtime.tick();
  assert.equal(s.sent.filter(message => message.view.text.includes("исчерпан лимит")).length, 1);
  assert.equal(JSON.stringify(s.sent).includes("PRIVATE ERROR SENTINEL"), false);
  const server = new Server(); server.dataState = s.server.dataState;
  const task = { ...ref, title: "Fixture", workspace: "/fixture", updatedAt: 1 };
  const adapter = new ConnectedDesktopTasks({ listTasks: async () => [task], listProjects: async () => [] }, () => new DesktopIpcClient(() => server, 100));
  await adapter.submit({ operationId: "retry", task, text: "Continue" });
  assert.equal(server.received.filter(message => message.method === "thread-follower-start-turn").length, 1);
  assert.equal(server.received.some(message => message.method === "thread-follower-steer-turn"), false);
});

test("runtime waits for a delayed owner user item before mirroring its answer", async t => {
  const s = runtimeSetup(t);
  s.server.dataState = state();
  await tickAndObserveDelivery(s.runtime);
  s.server.send({ type: "broadcast", method: "thread-stream-state-changed", version: 11,
    sourceClientId: "owner", targetClientIds: ["bridge-client"], params: {
      hostId: ref.hostId, conversationId: ref.threadId,
      change: { type: "patches", baseRevision: 1, revision: 2, patches: [
        { op: "add", path: ["turnHistory", "history", "entitiesByKey", "tail", "items", 0],
          value: { id: "early-answer", type: "agentMessage", phase: "commentary", text: "Answer first in snapshot" } },
      ] },
    } });
  await new Promise(resolve => setImmediate(resolve));
  await tickAndObserveDelivery(s.runtime);
  assert.equal(s.sent.some(item => item.view.text === "Answer first in snapshot"), false);

  s.server.send({ type: "broadcast", method: "thread-stream-state-changed", version: 11,
    sourceClientId: "owner", targetClientIds: ["bridge-client"], params: {
      hostId: ref.hostId, conversationId: ref.threadId,
      change: { type: "patches", baseRevision: 2, revision: 3, patches: [
        { op: "add", path: ["turnHistory", "history", "entitiesByKey", "tail", "items", 0],
          value: { id: "late-input", type: "userMessage", content: [{ type: "text", text: "Original request" }] } },
      ] },
    } });
  await new Promise(resolve => setImmediate(resolve));
  await tickAndObserveDelivery(s.runtime);
  assert.deepEqual(s.sent.map(item => item.view.text).filter(text => text.includes("Original request") || text.includes("Answer first")), [
    "## user request\n\nOriginal request", "Answer first in snapshot",
  ]);
});

test("server overload is reported separately from a generic Codex system error", () => {
  const details = taskDetails({
    id: ref.threadId, hostId: ref.hostId, resumeState: "resumed", threadRuntimeStatus: { type: "systemError" },
    turns: [{ turnId: "fixture-turn", turnStartedAtMs: 100, status: "failed",
      items: [{ type: "error", errorInfo: "server_overloaded", message: "PRIVATE CAPACITY DETAIL" }] }],
  });
  assert.equal(details.status, "failed");
  assert.equal(details.failure, "serverOverloaded");
});

test("first-turn creation output survives a runtime restart before its VK binding exists", async () => {
  const access = { ownerId: 101, groupId: 202 };
  const peerId = 2_000_000_017;
  const task: DesktopTask = { ...ref, title: "Created through VK", workspace: "/fixture", projectId: null, updatedAt: 1 };
  const listeners = new Set<(update: import("../src/desktop/contracts.js").TaskCreationUpdate) => void>();
  const creator: DesktopTaskCreator = {
    createTask: async () => task,
    interrupt: async () => false,
    details: () => null,
    isActive: () => false,
    onUpdate: listener => { listeners.add(listener); return () => listeners.delete(listener); },
  };
  const desktop = new ConnectedDesktopTasks({ listTasks: async () => [task], listProjects: async () => [] },
    () => new DesktopIpcClient(() => new Server(), 100), undefined, undefined, undefined, { creator });
  const store = new BridgeStore();
  const sent: View[] = [];
  const chat: BridgeChat = {
    send: async (sentPeerId, view) => { assert.equal(sentPeerId, peerId); sent.push(view); return { peerId, conversationMessageId: sent.length }; },
    edit: async () => {}, delete: async () => {},
    createConversation: async () => { throw new Error("Unexpected chat creation"); },
    renameConversation: async () => { throw new Error("Unexpected chat rename"); },
    inviteLink: async () => { throw new Error("Unexpected invitation"); },
    uploadDocument: async () => { throw new Error("Unexpected upload"); },
  };
  const runtime1 = new DesktopBridgeRuntime(access, desktop, chat, store,
    runtimeAdapters(new DesktopTaskStateTransport(new DesktopIpcClient(() => new Server(), 100))));
  const update = { task, event: { type: "final" as const, id: "creation-final", turnId: "creation-turn", text: "Durable first answer" },
    details: { status: "idle" as const, workspace: "/fixture", model: "model-a", effort: "high", nextModel: null, nextEffort: null, context: null } };
  for (const listener of listeners) listener(update);
  assert.equal(store.pendingCreation(task).length, 1);
  await runtime1.stop();

  const binding = store.ensureBinding(task); store.setChat(binding.id, peerId, 17);
  const server = new Server(); server.dataState = { ...state([], "completed"), threadRuntimeStatus: { type: "idle" } };
  const runtime2 = new DesktopBridgeRuntime(access, desktop, chat, store,
    runtimeAdapters(new DesktopTaskStateTransport(new DesktopIpcClient(() => server, 100))));
  try {
    await tickAndObserveDelivery(runtime2);
    assert.ok(sent.some(view => view.text.includes("Durable first answer")));
    assert.equal(store.pendingCreation(task).length, 0);
  } finally {
    await runtime2.stop(); store.close();
  }
});

test("a transient command subscription cannot disable the durable task stream when it closes", async t => {
  const server = new Server(); const client = new DesktopIpcClient(() => server, 50); t.after(() => client.close());
  const subscription = new TaskSubscription(client, ref, () => {}, () => {}, false);
  server.onFollow = () => server.snapshot();
  await subscription.start(100); subscription.close();
  const follows = server.received.filter(message => message.method === "thread-stream-following-changed")
    .map(message => (message.params as IpcObject).following);
  assert.deepEqual(follows, [true]);
});

test("shared desktop observers keep one native follow until the last lease closes", async t => {
  const server = new Server(); const client = new DesktopIpcClient(() => server, 50);
  const transport = new DesktopTaskStateTransport(client); t.after(() => transport.close());
  const aStates: IpcObject[] = []; const bStates: IpcObject[] = [];
  const first = transport.subscribe(ref, state => aStates.push(state), () => {});
  const second = transport.subscribe(ref, state => bStates.push(state), () => {});
  await first.start(100); await second.start(100);
  const follows = () => server.received.filter(message => message.method === "thread-stream-following-changed")
    .map(message => (message.params as IpcObject).following);
  first.close();
  assert.equal(follows().includes(false), false, "closing one observer must not unfollow the remaining observer");
  assert.deepEqual(follows(), [true]);
  const aCount = aStates.length; const bCount = bStates.length;
  server.snapshot(); await new Promise(resolve => setImmediate(resolve));
  assert.equal(aStates.length, aCount); assert.equal(bStates.length, bCount + 1);
  second.close();
  assert.deepEqual(follows(), [true, false]);
});

test("a late desktop observer receives an isolated initial snapshot without another native follow", async t => {
  const server = new Server(); const transport = new DesktopTaskStateTransport(new DesktopIpcClient(() => server, 50));
  t.after(() => transport.close());
  const first = transport.subscribe(ref, snapshot => { snapshot.title = "mutated by first observer"; }, () => {});
  await first.start(100);
  const seen: Array<{ title: unknown; initial: boolean }> = [];
  const second = transport.subscribe(ref, (snapshot, initial) => seen.push({ title: snapshot.title, initial }), () => {});
  await second.start(100);
  assert.deepEqual(seen, [{ title: undefined, initial: true }]);
  assert.deepEqual(server.received.filter(message => message.method === "thread-stream-following-changed")
    .map(message => (message.params as IpcObject).following), [true]);
  first.close(); second.close();
});

test("closing one desktop lease during the shared start leaves the other waiting", async t => {
  const server = new Server(); server.onFollow = () => {};
  const transport = new DesktopTaskStateTransport(new DesktopIpcClient(() => server, 50)); t.after(() => transport.close());
  const first = transport.subscribe(ref, () => assert.fail("Closed lease received state"), () => {});
  const seen: boolean[] = [];
  const second = transport.subscribe(ref, (_state, initial) => seen.push(initial), () => {});
  const firstStart = first.start(100); const secondStart = second.start(100);
  await new Promise(resolve => setImmediate(resolve));
  first.close();
  await assert.rejects(firstStart, /отменена/u);
  assert.equal(server.received.some(message => message.method === "thread-stream-following-changed"
    && (message.params as IpcObject).following === false), false);
  server.snapshot(); await secondStart;
  assert.deepEqual(seen, [true]);
  second.close();
  assert.deepEqual(server.received.filter(message => message.method === "thread-stream-following-changed")
    .map(message => (message.params as IpcObject).following), [true, false]);
});

test("a desktop observer callback failure cannot break its sibling", async t => {
  const server = new Server(); const transport = new DesktopTaskStateTransport(new DesktopIpcClient(() => server, 50));
  t.after(() => transport.close());
  const errors: string[] = []; const seen: boolean[] = [];
  const first = transport.subscribe(ref, () => { throw new Error("observer failed"); }, error => { errors.push(error.message); throw error; });
  const second = transport.subscribe(ref, (_state, initial) => seen.push(initial), () => assert.fail("Sibling failed"));
  await first.start(100); await second.start(100);
  server.snapshot(); await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(errors, ["observer failed", "observer failed"]);
  assert.deepEqual(seen, [true, false]);
  first.close(); second.close();
});

test("desktop leases fail closed for conflicting source identity on the same wire task", async t => {
  const server = new Server(); server.dataState = { ...state(), rolloutPath: "C:/profiles/work/sessions/task.jsonl" };
  const transport = new DesktopTaskStateTransport(new DesktopIpcClient(() => server, 50)); t.after(() => transport.close());
  const first = transport.subscribe({ ...ref, sourceId: "work", rolloutPath: "C:/profiles/work/sessions/task.jsonl" }, () => {}, () => {});
  await first.start(100);
  for (const task of [
    { ...ref, sourceId: "other", rolloutPath: "C:/profiles/work/sessions/task.jsonl" },
    { ...ref, sourceId: "work", rolloutPath: "C:/profiles/other/sessions/task.jsonl" },
  ]) {
    const conflicting = transport.subscribe(task, () => assert.fail("Conflicting source observed state"), () => {});
    await assert.rejects(conflicting.start(100), /другой каталог/u);
    conflicting.close();
  }
  const rotated = transport.subscribe({ ...ref, sourceId: "work", rolloutPath: "C:/profiles/work/archived_sessions/next.jsonl" },
    () => {}, () => {});
  await rotated.start(100);
  assert.deepEqual(server.received.filter(message => message.method === "thread-stream-following-changed")
    .map(message => (message.params as IpcObject).following), [true]);
  rotated.close(); first.close();
});

test("a desktop observer joining a recovery gap waits for the new verified snapshot", async t => {
  const server = new Server(); const transport = new DesktopTaskStateTransport(new DesktopIpcClient(() => server, 50));
  t.after(() => transport.close());
  const first = transport.subscribe(ref, () => {}, () => {}); await first.start(100);
  server.onFollow = () => {};
  server.send({ type: "broadcast", method: "thread-stream-state-changed", version: 11, sourceClientId: "owner", targetClientIds: ["bridge-client"],
    params: { hostId: ref.hostId, conversationId: ref.threadId, change: { type: "patches", baseRevision: 999, revision: 1000, patches: [] } } });
  await new Promise(resolve => setImmediate(resolve));
  const seen: boolean[] = [];
  const second = transport.subscribe(ref, (_state, initial) => seen.push(initial), () => {});
  let settled = false; const starting = second.start(100).finally(() => { settled = true; });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(settled, false); assert.equal(seen.length, 0);
  const followsBeforeClose = server.received.filter(message => message.method === "thread-stream-following-changed")
    .map(message => (message.params as IpcObject).following);
  second.close(); await assert.rejects(starting, /отменена/u);
  assert.deepEqual(server.received.filter(message => message.method === "thread-stream-following-changed")
    .map(message => (message.params as IpcObject).following), followsBeforeClose);
  const survivor = transport.subscribe(ref, (_state, initial) => seen.push(initial), () => {});
  const survivorStart = survivor.start(100);
  server.snapshot(); await survivorStart;
  assert.deepEqual(seen, [true]);
  survivor.close(); first.close();
});

test("a shared desktop disconnect reaches both leases and a later lease can reconnect", async t => {
  const servers: Server[] = [];
  const transport = new DesktopTaskStateTransport(new DesktopIpcClient(() => {
    const server = new Server(); servers.push(server); return server;
  }, 50));
  t.after(() => transport.close());
  const failures: string[] = [];
  const first = transport.subscribe(ref, () => {}, error => failures.push(`first: ${error.name}`));
  const second = transport.subscribe(ref, () => {}, error => failures.push(`second: ${error.name}`));
  await first.start(100); await second.start(100);
  servers[0]!.destroy(); await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(failures, ["first: TaskConnectionLostError", "second: TaskConnectionLostError"]);
  await assert.rejects(first.verifyOwner(100), DesktopUnavailableError);
  await assert.rejects(second.verifyOwner(100), DesktopUnavailableError);
  first.close(); second.close();
  const recovered: boolean[] = [];
  const third = transport.subscribe(ref, (_state, initial) => recovered.push(initial), () => {});
  await third.start(100);
  assert.equal(servers.length, 2); assert.deepEqual(recovered, [true]);
  third.close();
});

test("closing a subscription during connection, discovery or its first snapshot cannot reopen it", async t => {
  for (const phase of ["connect", "discovery", "snapshot"]) {
    const server = new Server(); const client = new DesktopIpcClient(() => server, 100);
    t.after(() => client.close());
    const subscription = new TaskSubscription(client, ref, () => assert.fail("Cancelled subscription delivered state"), () => assert.fail("Explicit cancellation is not a disconnection"));
    if (phase === "discovery") server.onDiscovery = () => subscription.close();
    if (phase === "snapshot") server.onFollow = () => subscription.close();
    const starting = subscription.start(1_000);
    if (phase === "connect") subscription.close();
    await assert.rejects(starting, /отменена/u);
    server.snapshot();
    await new Promise(resolve => setImmediate(resolve));
    const follows = server.received.filter(message => message.method === "thread-stream-following-changed").map(message => (message.params as IpcObject).following);
    assert.deepEqual(follows, phase === "snapshot" ? [true, false] : []);
  }
});

test("periodic ticks keep an attached task subscribed", async t => {
  const s = runtimeSetup(t);
  await s.runtime.tick();
  s.advance(); await s.runtime.tick();
  assert.equal(s.store.getBinding(s.binding.id)!.attached, true);
  assert.deepEqual(s.follows(), [true]);
});

test("runtime clears a legacy privacy pause without checking membership", async t => {
  const s = runtimeSetup(t);
  s.store.setPaused(s.binding.id, true);
  await s.runtime.tick();
  assert.equal(s.store.getBinding(s.binding.id)!.paused, false);
  assert.deepEqual(s.follows(), [true]);
});

test("a runtime restart clears legacy pause but does not reauthorize a detached control binding", async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), "vkodex-control-runtime-"));
  const file = path.join(home, "bindings.sqlite");
  const store = new BridgeStore(file);
  const access = { ownerId: 101, groupId: 202 };
  try {
    store.assertOwner(access.ownerId, access.groupId);
    store.assertPrimaryHome(home);
    const readers = [17, 18].map(n => {
      const threadId = randomUUID(), peerId = 2_000_000_000 + n;
      const { id } = store.ensureBinding({ hostId: "local", threadId, title: "Test", workspace: home, updatedAt: 1 });
      store.setChat(id, peerId, n);
      const source = controlBindingSource(file, home, threadId, peerId);
      const reader = openBindingReader(source, home, file, [threadId]);
      return { id, reader, allowed: () => reader.controls(threadId, id) };
    });
    const fixture = runtimeSetup(t);
    const client = new DesktopIpcClient(() => new Server(), 100);
    const runtime = new DesktopBridgeRuntime(access, fixture.desktop, fixture.chat, store,
      runtimeAdapters(new DesktopTaskStateTransport(client)));
    try {
      assert.deepEqual(readers.map(r => r.allowed()), [true, true]);
      store.setPaused(readers[0]!.id, true);
      store.stopStreaming(readers[1]!.id);
      assert.deepEqual(readers.map(r => r.allowed()), [false, false]);
      runtime.start();
      await runtime.tick();
      assert.deepEqual(readers.map(r => r.allowed()), [true, false]);
    } finally {
      await runtime.stop();
      for (const { reader } of readers) reader.close();
    }
  } finally {
    store.close();
    await rm(home, { recursive: true });
  }
});

test("Desktop v13 snapshots and patches preserve the existing task subscription", async t => {
  const server = new Server();
  server.dataState = { ...state(), title: "Desktop v13 task", rolloutPath: "C:/profiles/primary/sessions/task.jsonl", latestThreadSettings: {} };
  server.onFollow = () => server.snapshot(13);
  const client = new DesktopIpcClient(() => server, 50); t.after(() => client.close());
  const observed: IpcObject[] = [];
  const subscription = new TaskSubscription(client, { ...ref, rolloutPath: "C:/profiles/primary/sessions/task.jsonl" },
    value => observed.push(value), error => assert.fail(error.message));
  t.after(() => subscription.close());
  await subscription.start(100);
  assert.equal(observed.length, 1);
  assert.deepEqual(subscription.current?.latestThreadSettings, {});
  server.send({ type: "broadcast", method: "thread-stream-state-changed", version: 13, sourceClientId: "owner",
    targetClientIds: ["bridge-client"], params: { hostId: ref.hostId, conversationId: ref.threadId,
      change: { type: "patches", baseRevision: 1, revision: 2, patches: [{ op: "replace", path: ["title"], value: "Updated v13 title" }] } } });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(subscription.current?.title, "Updated v13 title");
  assert.equal(observed.length, 2);
  assert.equal(server.received.some(message => ["thread-follower-start-turn", "thread-follower-steer-turn"].includes(String(message.method))), false);
});

test("unsupported stream version fails closed without silently accepting state", async t => {
  const server = new Server(); const client = new DesktopIpcClient(() => server, 50); t.after(() => client.close());
  server.onFollow = () => server.snapshot(999);
  const subscription = new TaskSubscription(client, ref, () => assert.fail("Unsupported state was delivered"), () => {});
  await assert.rejects(subscription.start(100), /Версия событий/u);
});

test("a source-bound subscription rejects a different rollout before exposing any events", async t => {
  const server = new Server(); server.dataState = { ...state(), rolloutPath: "C:/profiles/primary/sessions/task.jsonl" };
  const client = new DesktopIpcClient(() => server, 50); t.after(() => client.close());
  const subscription = new TaskSubscription(client, { ...ref, sourceId: "work", rolloutPath: "C:/profiles/work/sessions/task.jsonl" }, () => assert.fail("Wrong-source events leaked"), () => {});
  const records: DiagnosticRecord[] = [];
  await withDiagnosticSink(record => { records.push(record); }, async () => {
    await assert.rejects(subscription.start(100), /другой копии/u);
  });
  assert.ok(records.some(record => record.stage === "source-validation" && record.outcome === "failure"
    && record.reason === "source-mismatch"));
  assert.doesNotMatch(JSON.stringify(records), /profiles|task\.jsonl|turnHistory|entitiesByKey/u);
  assert.equal(server.received.some(message => ["thread-follower-start-turn", "thread-follower-steer-turn"].includes(String(message.method))), false);
});

test("source matching accepts equivalent Windows paths and rejects unknown rollout locations", async () => {
  const server = new Server(); server.dataState = { ...state(), rolloutPath: "\\\\?\\C:\\Profiles\\WORK\\sessions\\task.jsonl" };
  const client = new DesktopIpcClient(() => server, 50);
  const subscription = new TaskSubscription(client, { ...ref, sourceId: "work", rolloutPath: "c:/profiles/work/sessions/task.jsonl" }, () => {}, () => {});
  try { await subscription.start(100); assert.ok(subscription.current); } finally { subscription.close(); client.close(); }
  const unavailable = new Server(); const otherClient = new DesktopIpcClient(() => unavailable, 50);
  const withoutPath = new TaskSubscription(otherClient, { ...ref, sourceId: "work" }, () => assert.fail("Unverified source"), () => {});
  try { await assert.rejects(withoutPath.start(100), /путь её истории/u); } finally { withoutPath.close(); otherClient.close(); }
});

test("source matching accepts a new rollout file for the same thread and CODEX_HOME", async t => {
  const selected = "C:/Users/test/.codex/sessions/2026/08/29/rollout-thread.jsonl";
  const live = "C:/Users/test/.codex/sessions/2026/08/29/rollout-thread_continuation.jsonl";
  const server = new Server(); server.dataState = { ...state(), rolloutPath: live }; let updates = 0;
  const client = new DesktopIpcClient(() => server, 50); t.after(() => client.close());
  const subscription = new TaskSubscription(client, { ...ref, rolloutPath: selected }, () => { updates++; }, () => {});
  try {
    await subscription.start(100);
    assert.equal(updates, 1);
    assert.equal(subscription.current?.rolloutPath, live);
  } finally { subscription.close(); }
});

test("source matching accepts active and archived rollouts from the same CODEX_HOME", async t => {
  const selected = "C:/Users/test/.codex/archived_sessions/rollout-thread.jsonl";
  const live = "C:/Users/test/.codex/sessions/2026/08/29/rollout-thread.jsonl";
  const server = new Server(); server.dataState = { ...state(), rolloutPath: live };
  const client = new DesktopIpcClient(() => server, 50); t.after(() => client.close());
  const subscription = new TaskSubscription(client, { ...ref, rolloutPath: selected }, () => {}, () => {});
  try { await subscription.start(100); assert.ok(subscription.current); } finally { subscription.close(); }
});

test("a pathless post-edit snapshot refreshes to the catalog rollout and projects rebuilt history without replay", async t => {
  const expected = "C:/profiles/work/sessions/task.jsonl";
  const server = new Server(); let follows = 0;
  const staleHistory = { id: ref.threadId, hostId: ref.hostId, rolloutPath: "C:/profiles/work/sessions/old.jsonl", turns: [{
    turnId: "old-turn", turnStartedAtMs: 100, status: "completed", items: [
      { type: "userMessage", id: "old-user", content: [{ type: "text", text: "Original request" }] },
      { type: "agentMessage", id: "old-final", phase: "final_answer", text: "Previously delivered answer" },
    ],
  }] };
  const attached = projectSnapshot({ id: ref.threadId, hostId: ref.hostId,
    rolloutPath: "C:/profiles/work/sessions/old.jsonl", turns: [] }, null, 50);
  const beforeEdit = projectSnapshot(staleHistory, attached.checkpoint, 100);
  assert.deepEqual(beforeEdit.events.filter(event => event.type !== "status").map(event => event.text),
    ["Original request", "Previously delivered answer"]);

  server.dataState = { ...staleHistory };
  delete server.dataState.rolloutPath;
  server.onFollow = () => {
    follows++;
    if (follows === 2) server.dataState = { id: ref.threadId, hostId: ref.hostId,
      rolloutPath: "\\\\?\\C:\\Profiles\\WORK\\sessions\\task.jsonl", turns: [{
        turnId: "rebuilt-turn", turnStartedAtMs: 100, status: "completed", items: [
          { type: "userMessage", id: "new-user-id", content: [{ type: "text", text: "Original request" }] },
          { type: "agentMessage", id: "new-final-id", phase: "final_answer", text: "Previously delivered answer" },
        ],
      }, {
        turnId: "edited-turn", turnStartedAtMs: 200, status: "completed", items: [
          { type: "userMessage", id: "edited-user", content: [{ type: "text", text: "Corrected request" }] },
          { type: "agentMessage", id: "edited-final", phase: "final_answer", text: "Corrected answer" },
        ],
      }] };
    server.snapshot();
  };
  const client = new DesktopIpcClient(() => server, 50); t.after(() => client.close());
  const accepted: IpcObject[] = [];
  const subscription = new TaskSubscription(client, { ...ref, sourceId: "work", rolloutPath: expected }, snapshot => { accepted.push(snapshot); }, () => {});
  try {
    await subscription.start(100);
    assert.equal(follows, 2); assert.equal(accepted.length, 1);
    assert.equal(subscription.current?.rolloutPath, "\\\\?\\C:\\Profiles\\WORK\\sessions\\task.jsonl");
    const projected = projectSnapshot(accepted[0]!, beforeEdit.checkpoint, 300);
    assert.deepEqual(projected.events.filter(event => event.type !== "status").map(event => [event.type, event.text]), [
      ["user", "Corrected request"], ["final", "Corrected answer"],
    ]);
  } finally { subscription.close(); }
});

test("a transient mismatched snapshot is never exposed and refreshes to the selected task copy", async t => {
  const expected = "C:/profiles/work/sessions/task.jsonl";
  const server = new Server(); let follows = 0; let updates = 0;
  server.dataState = { ...state(), rolloutPath: "C:/profiles/other/sessions/task.jsonl" };
  server.onFollow = () => {
    follows++;
    if (follows === 2) server.dataState = { ...server.dataState, rolloutPath: expected };
    server.snapshot();
  };
  const client = new DesktopIpcClient(() => server, 50); t.after(() => client.close());
  const subscription = new TaskSubscription(client, { ...ref, sourceId: "work", rolloutPath: expected }, () => { updates++; }, () => {});
  try {
    await subscription.start(100);
    assert.equal(follows, 2); assert.equal(updates, 1);
    assert.equal(subscription.current?.rolloutPath, expected);
  } finally { subscription.close(); }
});

test("a verified subscription tolerates a reduced rename snapshot without changing task identity", async t => {
  const expected = "C:/profiles/work/sessions/task.jsonl";
  const server = new Server(); server.dataState = { ...state(), rolloutPath: expected }; let updates = 0;
  const client = new DesktopIpcClient(() => server, 50); t.after(() => client.close());
  const subscription = new TaskSubscription(client, { ...ref, sourceId: "work", rolloutPath: expected }, () => { updates++; }, () => {});
  try {
    await subscription.start(100);
    server.dataState = { ...server.dataState }; delete server.dataState.rolloutPath; server.snapshot();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(updates, 2);
    assert.equal(server.received.filter(message => message.method === "thread-stream-following-changed" && isObject(message.params) && message.params.following === true).length, 1);
  } finally { subscription.close(); }
});

test("a task copy that never reports its rollout path remains blocked", async t => {
  const server = new Server(); server.dataState = { ...state() }; let follows = 0;
  server.onFollow = () => { follows++; server.snapshot(); };
  const client = new DesktopIpcClient(() => server, 50); t.after(() => client.close());
  const subscription = new TaskSubscription(client, { ...ref, sourceId: "work", rolloutPath: "C:/profiles/work/sessions/task.jsonl" }, () => assert.fail("Unverified source leaked"), () => {});
  try {
    await assert.rejects(subscription.start(50), /не сообщил путь истории/u);
    assert.equal(follows, 2);
  } finally { subscription.close(); }
});

test("duplicate IDs route by source and never send into the other loaded copy", async () => {
  const primary = { ...ref, title: "Primary", workspace: "/project-a", updatedAt: 1, rolloutPath: "C:/profiles/primary/task.jsonl" };
  const extra = { ...primary, sourceId: "work", title: "Work", workspace: "/project-b", rolloutPath: "C:/profiles/work/task.jsonl" };
  for (const selected of [primary, extra]) {
    const server = new Server(); server.dataState = { ...state(), rolloutPath: extra.rolloutPath };
    const adapter = new ConnectedDesktopTasks({ listTasks: async () => [primary, extra], listProjects: async () => [] }, () => new DesktopIpcClient(() => server, 50));
    const request = adapter.submit({ task: selected, operationId: "fixture-operation", text: "Follow up" });
    if (selected === primary) await assert.rejects(request, /другой копии/u); else await request;
    assert.equal(server.received.filter(message => message.method === "thread-follower-steer-turn").length, selected === extra ? 1 : 0);
  }
});

test("revision gap requests a fresh snapshot instead of continuing a corrupted stream", async t => {
  const server = new Server(); const client = new DesktopIpcClient(() => server, 50); t.after(() => client.close());
  let updates = 0; const subscription = new TaskSubscription(client, ref, () => { updates++; }, () => {});
  await subscription.start(100);
  server.send({ type: "broadcast", method: "thread-stream-state-changed", version: 11, sourceClientId: "owner", targetClientIds: ["bridge-client"], params: { hostId: "local", conversationId: ref.threadId, change: { type: "patches", baseRevision: 900, revision: 901, patches: [] } } });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(updates, 2);
  assert.equal(server.received.filter(message => message.method === "thread-stream-following-changed" && isObject(message.params) && message.params.following).length, 2);
  subscription.close();
});

for (const mutating of [false, true]) {
  test(`targeted IPC ${mutating ? "write" : "read"} requires the addressed owner's receipt`, async () => {
    for (const receiptOwner of ["replacement-owner", undefined, null, "", 42]) {
      const server = new Server();
      const client = new DesktopIpcClient(() => server, 100);
      try {
        await client.connect();
        const send = server.send.bind(server);
        server.send = message => send(message.type === "response"
          ? { ...message, handledByClientId: receiptOwner } : message);
        await assert.rejects(client.request("fixture-operation", 1, {}, { targetClientId: "owner", mutating }),
          error => mutating ? error instanceof UncertainActionError
            : error instanceof DesktopUnavailableError && !(error instanceof UncertainActionError));
        assert.equal(server.received.filter(message => message.method === "fixture-operation").length, 1);
        // A bad receipt invalidates this operation, not other tasks on the pipe.
        server.send = send;
        const next = await client.request("fixture-read", 1, {}, { targetClientId: "owner" });
        assert.equal(next.handledByClientId, "owner");
        assert.equal(server.destroyed, false);
      } finally { client.close(); }
    }
  });
}

test("a different owner's response cannot consume a targeted pending request", async t => {
  const server = new Server(); const client = new DesktopIpcClient(() => server, 100);
  t.after(() => client.close()); await client.connect();
  const send = server.send.bind(server);
  server.send = message => {
    if (message.type !== "response") { send(message); return; }
    send({ ...message, handledByClientId: "replacement-owner" });
    setImmediate(() => send(message));
  };
  const response = await client.request("fixture-operation", 1, {}, { targetClientId: "owner", mutating: true });
  assert.equal(response.handledByClientId, "owner");
  assert.equal(server.received.filter(message => message.method === "fixture-operation").length, 1);
});

test("timeouts and disconnected writes are uncertain and never retried by IPC", async t => {
  const server = new Server(); server.answerWrites = false;
  const client = new DesktopIpcClient(() => server, 10); t.after(() => client.close()); await client.connect();
  await assert.rejects(client.request("thread-follower-steer-turn", 1, {}, { mutating: true }), UncertainActionError);
  assert.equal(server.received.filter(message => message.method === "thread-follower-steer-turn").length, 1);
  const pending = client.request("thread-follower-steer-turn", 1, {}, { mutating: true }); client.close();
  await assert.rejects(pending, UncertainActionError);
});

test("active-task submit uses the existing task and inherits its model and permissions", async () => {
  const server = new Server();
  const task = { ...ref, title: "Fixture", workspace: "/fixture", updatedAt: 1 };
  const adapter = new ConnectedDesktopTasks({ listTasks: async () => [task], listProjects: async () => [] }, () => new DesktopIpcClient(() => server, 50));
  await adapter.submit({ operationId: "client-message-fixture", task: ref, text: "A follow-up", author: { id: 999, name: "Second User" } });
  const request = server.received.find(message => message.method === "thread-follower-steer-turn")!;
  assert.equal(request.targetClientId, "owner");
  assert.equal((request.params as IpcObject).conversationId, ref.threadId);
  assert.equal((request.params as IpcObject).clientUserMessageId, "client-message-fixture");
  const attributed = ((request.params as IpcObject).input as IpcObject[])[0]!.text;
  assert.match(String(attributed), /Автор VK \(атрибуция\): "Second User", id=999/u);
  assert.match(String(attributed), /^A follow-up\n\n\[VKodex · служебное\]/u);
  assert.match(String(attributed), /без Markdown\/HTML/u);
  assert.match(String(attributed), /До следующего прямого запроса из Codex/u);
  for (const forbidden of ["model", "approvalPolicy", "sandbox", "permissions", "serviceTier"]) assert.equal(Object.hasOwn(request.params as object, forbidden), false);
  assert.ok(server.destroyed);
});

test("desktop submits image and document attachments in both active and idle tasks", async () => {
  for (const status of ["inProgress", "completed"]) {
    const server = new Server(); server.dataState = state([], status);
    const task = { ...ref, title: "Fixture", workspace: "/fixture", updatedAt: 1 };
    const adapter = new ConnectedDesktopTasks({ listTasks: async () => [task], listProjects: async () => [] }, () => new DesktopIpcClient(() => server, 50));
    const imagePath = path.resolve("fixture-image.png"), filePath = path.resolve("fixture-notes.txt"), outboxDir = path.resolve("fixture-outbox");
    await adapter.submit({ task: ref, operationId: "files-fixture", text: "", outboxDir, inputFiles: [
      { path: imagePath, originalName: "image.png", kind: "image", sizeBytes: 1 },
      { path: filePath, originalName: "notes.txt", kind: "file", sizeBytes: 1 },
    ] });
    const request = server.received.find(message => message.method === (status === "inProgress" ? "thread-follower-steer-turn" : "thread-follower-start-turn"))!;
    const params = request.params as IpcObject;
    const input = (status === "inProgress" ? params.input : ((params.turnStart as IpcObject).request as IpcObject).input) as IpcObject[];
    assert.deepEqual(input[1], { type: "localImage", path: imagePath });
    assert.ok(String(input[0]!.text).includes(JSON.stringify(filePath))); assert.ok(String(input[0]!.text).includes(JSON.stringify(outboxDir)));
    if (status === "inProgress") assert.deepEqual(params.attachments, [{ label: "notes.txt", path: filePath, fsPath: filePath }]);
  }
});

test("desktop rechecks access immediately before forwarding a prepared request", async () => {
  const server = new Server(); const task = { ...ref, title: "Fixture", workspace: "/fixture", updatedAt: 1 };
  const adapter = new ConnectedDesktopTasks({ listTasks: async () => [task], listProjects: async () => [] }, () => new DesktopIpcClient(() => server, 50));
  await assert.rejects(adapter.submit({ task: ref, operationId: "fixture", text: "Text", beforeSend: async () => { throw new ActionRejectedError("Detached"); } }), /Detached/u);
  assert.equal(server.received.some(message => /thread-follower-(?:start|steer)-turn/u.test(String(message.method))), false);
});

test("model choice updates only next-turn model and effort through the actual owner", async () => {
  const server = new Server(); const task = { ...ref, title: "Fixture", workspace: "/fixture", updatedAt: 1 };
  const adapter = new ConnectedDesktopTasks({ listTasks: async () => [task], listProjects: async () => [], listModels: async () => [{ id: "fixture-model", title: "Fixture", efforts: ["high"], defaultEffort: "high" }] }, () => new DesktopIpcClient(() => server, 50));
  await adapter.selectModel(ref, "fixture-model", "high");
  const request = server.received.find(message => message.method === "thread-follower-update-thread-settings")!;
  assert.equal(request.targetClientId, "owner"); assert.equal(request.version, 2);
  assert.deepEqual(request.params, { conversationId: ref.threadId, threadSettings: { model: "fixture-model", effort: "high" } });
  assert.equal(server.received.filter(message => ["thread-follower-start-turn", "thread-follower-steer-turn"].includes(String(message.method))).length, 0);
  assert.ok(server.destroyed);
});

test("unavailable model/effort is rejected before IPC and malformed settings reply is uncertain", async () => {
  const server = new Server(); const task = { ...ref, title: "Fixture", workspace: "/fixture", updatedAt: 1 };
  const adapter = new ConnectedDesktopTasks({ listTasks: async () => [task], listProjects: async () => [], listModels: async () => [{ id: "fixture-model", title: "Fixture", efforts: ["high"], defaultEffort: "high" }] }, () => new DesktopIpcClient(() => server, 50));
  await assert.rejects(adapter.selectModel(ref, "unknown", "high"), ActionRejectedError);
  await assert.rejects(adapter.selectModel(ref, "fixture-model", "invalid"), ActionRejectedError);
  assert.equal(server.received.length, 0);
  server.settingsReply = {};
  await assert.rejects(adapter.selectModel(ref, "fixture-model", "high"), UncertainActionError);
  assert.equal(server.received.filter(message => message.method === "thread-follower-update-thread-settings").length, 1);
});

test("rename confirms the catalog and live title separately without executing a turn", async () => {
  for (const liveUpdate of [false, true]) {
    const server = new Server(); server.dataState = { ...state(), title: "Old title" };
    let task = { ...ref, title: "Old title", workspace: "/fixture", updatedAt: 1 }; let writes = 0;
    const adapter = new ConnectedDesktopTasks({ listTasks: async () => [task], listProjects: async () => [] }, () => new DesktopIpcClient(() => server, 50), {
      rename: async (_ref, title) => {
        writes++; task = { ...task, title };
        if (liveUpdate) { server.dataState = { ...server.dataState, title }; server.snapshot(); }
      }, archive: async () => {}, markdown: async () => "", assignProject: async () => {},
    });
    assert.deepEqual(await adapter.renameTask(ref, "New title"), { liveTitleUpdated: liveUpdate });
    assert.equal(writes, 1);
    assert.equal(server.received.some(message => /turn|thread\/resume|thread\/start/u.test(String(message.method))), false);
  }
});

test("rename rejects an unconfirmed catalog or a mismatched source without changing another copy", async () => {
  for (const sourceMismatch of [false, true]) {
    const server = new Server(); server.dataState = { ...state(), title: "Old title", rolloutPath: "/primary/history.jsonl" };
    const task = { ...ref, title: "Old title", workspace: "/fixture", updatedAt: 1, rolloutPath: sourceMismatch ? "/extra/history.jsonl" : "/primary/history.jsonl" }; let writes = 0;
    const adapter = new ConnectedDesktopTasks({ listTasks: async () => [task], listProjects: async () => [] }, () => new DesktopIpcClient(() => server, 50), {
      rename: async () => { writes++; }, archive: async () => {}, markdown: async () => "", assignProject: async () => {},
    });
    await assert.rejects(adapter.renameTask(task, "New title"));
    assert.equal(writes, sourceMismatch ? 0 : 1);
  }
});

test("metadata archive refuses an active desktop turn without invoking metadata or interruption", async () => {
  const server = new Server(); const task = { ...ref, title: "Fixture", workspace: "/fixture", updatedAt: 1 }; let archives = 0;
  const adapter = new ConnectedDesktopTasks({ listTasks: async () => [task], listProjects: async () => [] }, () => new DesktopIpcClient(() => server, 50), { rename: async () => {}, archive: async () => { archives++; }, markdown: async () => "", assignProject: async () => {} });
  await assert.rejects(adapter.archiveTask(ref), ActionRejectedError);
  assert.equal(archives, 0);
  assert.equal(server.received.some(message => String(message.method).includes("interrupt")), false);
});

test("interrupt targets the active desktop turn and requires a confirmed turn id", async () => {
  const server = new Server(); const task = { ...ref, title: "Fixture", workspace: "/fixture", updatedAt: 1 };
  const adapter = new ConnectedDesktopTasks({ listTasks: async () => [task], listProjects: async () => [] }, () => new DesktopIpcClient(() => server, 50));
  await adapter.interrupt(ref);
  const request = server.received.find(message => message.method === "thread-follower-interrupt-turn")!;
  assert.equal(request.version, 4); assert.equal(request.targetClientId, "owner");
  assert.deepEqual(request.params, { conversationId: ref.threadId, mode: "user-stop", expectedTurnId: "fixture-turn" });
});

test("model listing alone cannot confirm a change when the client has no settings channel", async () => {
  const task = { ...ref, title: "Fixture", workspace: "/fixture", updatedAt: 1 };
  const adapter = new ConnectedDesktopTasks({
    listTasks: async () => [task], listProjects: async () => [],
    listModels: async () => [{ id: "gpt-6.3-astra", title: "Astra", efforts: ["high"], defaultEffort: "high" }],
  }, () => { throw new DesktopUnavailableError(); });
  await assert.rejects(adapter.selectModel(ref, "gpt-6.3-astra", "high"),
    (e: unknown) => e instanceof ActionRejectedError && e.message.includes("Модель не менялась"));
});

test("model settings v2 refusal is rejected without retry or starting a turn", async () => {
  const server = new Server(); server.settingsReply = { applied: false };
  const task = { ...ref, title: "Fixture", workspace: "/fixture", updatedAt: 1 };
  const adapter = new ConnectedDesktopTasks({ listTasks: async () => [task], listProjects: async () => [], listModels: async () => [{ id: "fixture-model", title: "Fixture", efforts: ["high"], defaultEffort: "high" }] }, () => new DesktopIpcClient(() => server, 50));
  await assert.rejects(adapter.selectModel(ref, "fixture-model", "high"), ActionRejectedError);
  assert.equal(server.received.filter(message => message.method === "thread-follower-update-thread-settings").length, 1);
  assert.equal(server.received.some(message => /thread-follower-(?:start|steer)-turn/u.test(String(message.method))), false);
});

test("model settings fall back to v1 only after explicit pre-dispatch version rejection", async () => {
  for (const rejection of ["request-version-mismatch", "no-client-found"]) {
  const server = new Server(); server.settingsVersion = 1; server.settingsReply = { ok: true };
  server.settingsVersionError = rejection;
  const task = { ...ref, title: "Fixture", workspace: "/fixture", updatedAt: 1 };
  const adapter = new ConnectedDesktopTasks({ listTasks: async () => [task], listProjects: async () => [], listModels: async () => [{ id: "fixture-model", title: "Fixture", efforts: ["high"], defaultEffort: "high" }] }, () => new DesktopIpcClient(() => server, 50));
  await adapter.selectModel(ref, "fixture-model", "high");
  assert.deepEqual(server.received.filter(message => message.method === "thread-follower-update-thread-settings").map(message => message.version), [2, 1]);
  assert.equal(server.received.some(message => /thread-follower-(?:start|steer)-turn/u.test(String(message.method))), false);
  }
});

test("a pending /stop cannot cross a detach and reattach during owner discovery", async t => {
  const s = runtimeSetup(t);
  let rotated = false;
  s.server.onDiscovery = () => {
    if (rotated) return;
    rotated = true;
    s.store.stopStreaming(s.binding.id);
    s.store.setAttached(s.binding.id, true);
  };
  await s.runtime.handle({ eventId: "stale-stop", peerId: s.peerId, senderId: s.access.ownerId, text: "/stop" });
  assert.equal(rotated, true);
  assert.equal(s.server.received.filter(message => message.method === "thread-follower-interrupt-turn").length, 0);
});

test("interrupt reaches a unique task when owner discovery works but snapshots are silent", async () => {
  const task = { ...ref, title: "Fixture", workspace: "/fixture", updatedAt: 1 };
  const servers: Server[] = [];
  const adapter = new ConnectedDesktopTasks({ listTasks: async () => [task], listProjects: async () => [] }, () => {
    const server = new Server(); server.onFollow = () => {}; servers.push(server);
    return new DesktopIpcClient(() => server, 30);
  });
  await adapter.interrupt(ref);
  const requests = servers.flatMap(server => server.received).filter(message => message.method === "thread-follower-interrupt-turn");
  assert.equal(requests.length, 1);
  assert.equal(requests[0]!.version, 3);
  assert.deepEqual(requests[0]!.params, { conversationId: ref.threadId, mode: "user-stop" });
});

test("snapshot-free interrupt checks the original route after owner discovery", async () => {
  const task = { ...ref, title: "Fixture", workspace: "/fixture", updatedAt: 1 };
  const servers: Server[] = [];
  let detached = false;
  const adapter = new ConnectedDesktopTasks({ listTasks: async () => [task], listProjects: async () => [] }, () => {
    const server = new Server();
    server.onFollow = () => server.destroy();
    if (servers.length) server.onDiscovery = () => { detached = true; };
    servers.push(server);
    return new DesktopIpcClient(() => server, 30);
  });
  await assert.rejects(adapter.interrupt(ref, () => {
    if (detached) throw new ActionRejectedError("stale destination");
  }), /stale destination/u);
  assert.equal(detached, true);
  assert.equal(servers.flatMap(server => server.received).some(message => message.method === "thread-follower-interrupt-turn"), false);
});

test("snapshot-free interrupt refuses an ambiguous thread copied across catalogs", async () => {
  const primary = { ...ref, title: "Primary", workspace: "/fixture", updatedAt: 1 };
  const copy = { ...primary, sourceId: "work", title: "Work copy" };
  const servers: Server[] = [];
  const adapter = new ConnectedDesktopTasks({ listTasks: async () => [primary, copy], listProjects: async () => [] }, () => {
    const server = new Server(); server.onFollow = () => {}; servers.push(server);
    return new DesktopIpcClient(() => server, 30);
  });
  await assert.rejects(adapter.interrupt(primary), error => error instanceof ActionRejectedError && /копии/u.test(error.message));
  assert.equal(servers.flatMap(server => server.received).some(message => message.method === "thread-follower-interrupt-turn"), false);
});

function interruptSetup(replies: ("success" | "error" | "malformed-stopped")[]) {
  const task = { ...ref, title: "Fixture", workspace: "/fixture", updatedAt: 1 };
  const servers: Server[] = []; const plan = [...replies];
  const adapter = new ConnectedDesktopTasks({ listTasks: async () => [task], listProjects: async () => [] }, () => {
    const server = new Server();
    if (servers.length) server.dataState = servers.at(-1)!.dataState;
    server.interruptReply = () => plan.shift() ?? "success";
    servers.push(server);
    return new DesktopIpcClient(() => server, 50);
  });
  return { adapter, requests: () => servers.flatMap(server => server.received).filter(message => message.method === "thread-follower-interrupt-turn") };
}

test("interrupt confirms a stopped turn after losing the operation result", async () => {
  const s = interruptSetup(["malformed-stopped"]);
  await s.adapter.interrupt(ref);
  assert.equal(s.requests().length, 1);
});

test("an internal IPC error on interrupt is not proof of rejection even if the same turn is still visible", async () => {
  const s = interruptSetup(["error", "success"]);
  await assert.rejects(s.adapter.interrupt(ref), UncertainActionError);
  const requests = s.requests();
  assert.deepEqual(requests.map(message => (message.params as IpcObject).expectedTurnId), ["fixture-turn"]);
});

test("interrupt reports an actionable error when the same turn remains active", async () => {
  const s = interruptSetup(["error", "error"]);
  await assert.rejects(s.adapter.interrupt(ref), error => error instanceof UncertainActionError && /всё ещё выполняется/u.test(error.message));
  assert.equal(s.requests().length, 1);
});

test("project move writes Codex metadata and confirms the catalog without starting a turn", async () => {
  const server = new Server(); server.dataState = state([], "completed");
  let task: DesktopTask = { ...ref, title: "Fixture", workspace: "/fixture", projectId: "project-a", updatedAt: 1 };
  const writes: (string | null)[] = [];
  const adapter = new ConnectedDesktopTasks({
    listTasks: async () => [task], listProjects: async () => [],
    resolveProject: async id => ({ rawProjectId: id === "legacy-b" ? "project-b" : id, sourceId: "", project: { id: id === "legacy-b" ? "project-b" : id } }),
  }, () => new DesktopIpcClient(() => server, 50), {
    rename: async () => {}, archive: async () => {}, markdown: async () => "",
    assignProject: async (_ref, projectId) => { writes.push(projectId); task = { ...task, projectId }; },
  });
  await adapter.moveTask(ref, "project-b");
  assert.deepEqual(writes, ["project-b"]); assert.equal(task.projectId, "project-b");
  await adapter.moveTask(ref, "legacy-b");
  assert.deepEqual(writes, ["project-b", "project-b"]);
  assert.equal(server.received.some(message => /turn/u.test(String(message.method))), false);
  let databaseWrites = 0;
  const databaseOnly = new ConnectedDesktopTasks({
    listTasks: async () => [{ ...task, projectId: null }], listProjects: async () => [],
    resolveProject: async id => ({ rawProjectId: id, sourceId: "" }),
  }, () => assert.fail("Project assignment must not start or focus a task"), {
    rename: async () => {}, archive: async () => {}, markdown: async () => "",
    assignProject: async () => { databaseWrites++; },
  });
  await assert.rejects(databaseOnly.moveTask(ref, "project-b"),
    error => error instanceof UncertainActionError && /назначение в приложении не подтверждено/u.test(error.message));
  assert.equal(databaseWrites, 1);
});

test("project move requires both visible catalog and native metadata to confirm the same target", async () => {
  for (const [visibleProjectId, nativeProjectId] of [["old-project", "new-project"], ["new-project", "old-project"]] as const) {
    let writes = 0;
    const adapter = new ConnectedDesktopTasks({
      listTasks: async () => [{ ...ref, title: "Fixture", workspace: "/fixture", projectId: visibleProjectId, updatedAt: 1 }],
      listProjects: async () => [],
      resolveProject: async () => ({ rawProjectId: "new-project", sourceId: "", project: { id: "new-project" } }),
    }, () => assert.fail("Project confirmation must not open a task"), {
      rename: async () => {}, archive: async () => {}, markdown: async () => "",
      assignProject: async () => { writes++; },
      read: async () => ({ title: "Fixture", projectId: nativeProjectId }),
    });
    await assert.rejects(adapter.moveTask(ref, "new-project"), ProjectAssignmentUnconfirmedError);
    assert.equal(writes, 1);
  }
});

test("project creation returns the selected catalog identity after native metadata returns a raw ID", async () => {
  for (const [sourceId, rawId, visibleId] of [
    ["work", "raw-target", JSON.stringify(["work", "raw-target"])],
    ["", "primary-target", "primary-target"],
  ] as const) {
    const metadataCalls: string[] = [];
    const adapter = new ConnectedDesktopTasks({
      listTasks: async () => [],
      listProjects: async requestedSourceId => requestedSourceId === sourceId ? [{
        id: visibleId, title: "Project", workspace: "/project", workspaceRoots: ["/project"],
      }] : [],
    }, () => new DesktopIpcClient(), {
      rename: async () => {}, archive: async () => {}, markdown: async () => "", assignProject: async () => {},
      createProject: async actualSourceId => {
        metadataCalls.push(actualSourceId);
        return { id: rawId, title: "Project", workspace: "/project", workspaceRoots: ["/project"] };
      },
    });

    const created = await adapter.createProject(sourceId, "Project", ["/project"], "fixture-idempotency-key");
    assert.equal(created.id, visibleId);
    assert.deepEqual(metadataCalls, [sourceId]);
  }
});

test("project creation becomes uncertain when its post-create catalog read fails", async () => {
  let creates = 0;
  const adapter = new ConnectedDesktopTasks({
    listTasks: async () => [],
    listProjects: async () => { throw new DesktopUnavailableError("fixture catalog unavailable"); },
  }, () => new DesktopIpcClient(), {
    rename: async () => {}, archive: async () => {}, markdown: async () => "", assignProject: async () => {},
    createProject: async () => {
      creates++;
      return { id: "raw-target", title: "Project", workspace: "/project", workspaceRoots: ["/project"] };
    },
  });

  await assert.rejects(adapter.createProject("work", "Project", ["/project"], "fixture-idempotency-key"), UncertainActionError);
  assert.equal(creates, 1);
});

test("compatibility canary confirms the supported Desktop stream versions through an open task", async () => {
  for (const version of [11, 13]) {
    const task = { ...ref, title: "Fixture", workspace: "/fixture", updatedAt: 1 }; const servers: Server[] = [];
    const adapter = new ConnectedDesktopTasks({ listTasks: async () => [task], listProjects: async () => [] }, () => {
      const server = new Server(); server.onFollow = () => server.snapshot(version);
      servers.push(server); return new DesktopIpcClient(() => server, 100);
    });
    const status = await adapter.checkCompatibility();
    assert.equal(status.state, "ok"); assert.match(status.message, /v11.*v13/u); assert.equal(servers.length, 2);
  }
});

test("a transient named-pipe initialize refusal remains unverified and can recover", async () => {
  const task = { ...ref, title: "Fixture", workspace: "/fixture", updatedAt: 1 };
  let connections = 0;
  const adapter = new ConnectedDesktopTasks({ listTasks: async () => [task], listProjects: async () => [] }, () => {
    connections++;
    return new DesktopIpcClient(() => {
      if (connections === 1) throw new Error("fixture pipe temporarily unavailable");
      return new Server();
    }, 100);
  });
  const first = await adapter.checkCompatibility();
  assert.equal(first.state, "unverified");
  assert.match(first.message, /Named pipe.*initialize/u);
  assert.equal(adapter.compatibility().state, "unverified");
  const recovered = await adapter.checkCompatibility();
  assert.equal(recovered.state, "ok");
  assert.equal(connections, 3, "the second probe and its stream check use fresh sockets");
});

test("an observed incompatible stream version still fails compatibility", async () => {
  const task = { ...ref, title: "Fixture", workspace: "/fixture", updatedAt: 1 };
  const adapter = new ConnectedDesktopTasks({ listTasks: async () => [task], listProjects: async () => [] }, () => {
    const server = new Server(); server.onFollow = () => server.snapshot(10);
    return new DesktopIpcClient(() => server, 100);
  });
  const status = await adapter.checkCompatibility();
  assert.equal(status.state, "failed");
  assert.match(status.message, /несовместима/u);
});

test("App Server creator rejects unavailable project assignment before starting a thread", async () => {
  let started = 0;
  const creator = new AppServerTaskCreator({
    resolveProject: async () => assert.fail("No workspace should be prepared"),
    sourceHome: () => assert.fail("No profile should be opened"),
    listTasks: async () => assert.fail("No task should exist"),
    listModels: async () => [{ id: "model-a", title: "Model A", efforts: ["high"], defaultEffort: "high" }],
  }, {
    assertProjectAssignmentAvailable: () => { throw new ActionRejectedError("Project assignment unavailable"); },
    rename: async () => {}, archive: async () => {}, markdown: async () => "", assignProject: async () => {},
  }, (() => { started++; throw new Error("No App Server should start"); }) as never);
  await assert.rejects(creator.createTask({ operationId: "unavailable-project", projectId: "visible",
    title: "Test", prompt: "Test", model: "model-a", effort: "high", environment: "local" }),
  /Project assignment unavailable/u);
  assert.equal(started, 0);
});

test("App Server creator leaves a new projectless thread unassigned", async () => {
  const workspace = process.cwd();
  const task: DesktopTask = { hostId: "local", threadId: "projectless-thread", title: "Initial", workspace,
    projectId: null, rolloutPath: path.join(workspace, "projectless-rollout.jsonl"), updatedAt: 1 };
  let assignmentCalls = 0;
  const creator = new AppServerTaskCreator({
    resolveProject: async () => assert.fail("Projectless creation must not resolve a project"),
    sourceHome: () => path.resolve("fixture-home"), listTasks: async () => [task],
    listModels: async () => [{ id: "model-a", title: "Model A", efforts: ["high"], defaultEffort: "high" }],
  }, {
    assertProjectAssignmentAvailable: () => assert.fail("Projectless creation needs no assignment gate"),
    rename: async () => {}, archive: async () => {}, markdown: async () => "",
    assignProject: async () => { assignmentCalls++; },
  }, () => ({ startThread: () => ({ runStreamed: async () => ({ events: (async function* () {
    yield { type: "thread.started", thread_id: task.threadId } as const;
    yield { type: "turn.started" } as const;
    yield { type: "turn.completed", usage: { input_tokens: 1, cached_input_tokens: 0, output_tokens: 1 } } as const;
  })() }) }) }) as never);
  const created = await creator.createTask({ operationId: "projectless-create", projectId: null, workspace,
    title: "Projectless", prompt: "Initial", model: "model-a", effort: "high", environment: "local" });
  assert.equal(created.threadId, task.threadId);
  assert.equal(assignmentCalls, 0);
});

test("App Server creator materializes a new task with its atomic first turn", async () => {
  const profileRoot = path.resolve("fixture-app-server-home"); const workspace = path.resolve("fixture-project"); const worktree = path.resolve("fixture-project_worktree");
  const metadata: string[] = []; const calls: { readonly options: unknown; readonly prompt: string }[] = [];
  const catalogTask: DesktopTask = { hostId: "local", threadId: "created-thread", title: "Initial", workspace: worktree,
    projectId: "visible", rolloutPath: path.join(profileRoot, "sessions", "created.jsonl"), sourceId: "work", updatedAt: 1 };
  const creator = new AppServerTaskCreator({
    resolveProject: async () => ({ project: { id: "visible", title: "Project", workspace }, rawProjectId: "raw", sourceHome: profileRoot, sourceId: "work", sourceLabel: ".codex-work" }),
    sourceHome: () => profileRoot, listTasks: async () => [catalogTask],
    listModels: async () => [{ id: "model-a", title: "Model A", efforts: ["high"], defaultEffort: "high" }],
  }, {
    rename: async (_task, title) => { metadata.push(`name:${title}`); }, archive: async () => {}, markdown: async () => "",
    assignProject: async (_task, projectId) => { metadata.push(`project:${projectId}`); },
  }, () => ({ startThread: (options: unknown) => ({ runStreamed: async (prompt: string) => {
    calls.push({ options, prompt });
    async function* events() {
      yield { type: "thread.started", thread_id: "created-thread" } as const;
      yield { type: "turn.started" } as const;
      yield { type: "turn.completed", usage: { input_tokens: 1, cached_input_tokens: 0, output_tokens: 1 } } as const;
    }
    return { events: events() };
  } }) }) as never, async () => worktree);
  const task = await creator.createTask({ operationId: "create-op", projectId: "visible", sourceId: "work", title: "Created", prompt: "Initial prompt", model: "model-a", effort: "high", environment: "worktree" });
  assert.equal(calls.length, 1);
  assert.match(calls[0]?.prompt ?? "", /^Initial prompt\n\n\[VKodex · служебное\]/u);
  assert.match(calls[0]?.prompt ?? "", /без Markdown\/HTML/u);
  assert.match(calls[0]?.prompt ?? "", /До следующего прямого запроса из Codex/u);
  assert.equal(task.threadId, "created-thread"); assert.equal(task.sourceId, "work"); assert.equal(task.workspace, worktree);
  assert.deepEqual(metadata, ["project:raw", "name:Created"]);
});

test("an idle restart observes natively without a writer lease and accepts a later VK prompt", async t => {
  const s = runtimeSetup(t);
  s.store.setValue(`task-details:${s.binding.id}`, { status: "idle", workspace: "/fixture", model: null, effort: null, nextModel: null, nextEffort: null, context: null });
  s.store.setValue(`task-stream-mode:${s.binding.id}`, "detached");
  await s.runtime.tick();
  assert.deepEqual(s.follows(), [true]);
  assert.equal(s.store.getValue<{ owner: string }>(`task-lease:${s.binding.id}`)?.owner, 'external');
  assert.equal(s.server.received.some(message => ["thread-follower-start-turn", "thread-follower-steer-turn"].includes(String(message.method))), false);
  await s.runtime.handle({ eventId: "vk-lease-reacquire", peerId: s.peerId, senderId: 101, text: "Continue" });
  await new Promise(resolve => setImmediate(resolve));
  await s.runtime.tick();
  assert.ok(s.follows().length >= 1);
  assert.equal(s.store.getValue(`task-stream-mode:${s.binding.id}`), "attached");
});

test("a saved pre-dispatch route failure is probed until ownership recovers without replaying input", async t => {
  const s = runtimeSetup(t);
  s.store.setValue(`task-details:${s.binding.id}`, { status: "idle", workspace: "/fixture", model: null, effort: null, nextModel: null, nextEffort: null, context: null });
  s.store.setValue(`task-stream-mode:${s.binding.id}`, "detached");
  s.store.setValue(`route-failure:${s.binding.id}`, { at: 1, kind: "no-active-owner", origin: "command", streamGeneration: 0 });
  await s.runtime.tick();
  assert.ok(s.follows().length >= 1);
  assert.equal(s.store.getValue(`route-failure:${s.binding.id}`), null);
  assert.equal(s.server.received.some(message => ["thread-follower-start-turn", "thread-follower-steer-turn"].includes(String(message.method))), false);
});

test("an observed live owner without input offers an explicit queue without opening or submitting", async t => {
  const s = runtimeSetup(t, undefined, undefined, async () => "active");
  s.server.rejectDiscovery = true;
  let queued = 0;
  Object.assign(s.desktop, { canQueueWithoutLiveConnection: () => true, queue: async () => { queued++; return "q"; } });
  await s.runtime.handle({ eventId: "no-command-channel", peerId: s.peerId, senderId: 101, text: "Fixture" });
  const response = s.sent.find(m => m.peerId === s.peerId)?.view.text ?? "";
  assert.match(response, /канал ввода недоступен/u);
  assert.match(response, /\/queue/u);
  assert.doesNotMatch(response, /\/open/u);
  assert.equal(queued, 0);
  assert.equal(s.store.routeFailure(s.binding.id)?.origin, "command");
  assert.ok(!s.server.received.some(m => String(m.method).includes("-turn")));
});

test("a closed idle task discovered in the background does not fabricate a rejected command", async t => {
  const passive: TaskStateTransport = { readOnly: true,
    subscribe: task => ({ task, readOnly: true, start: async () => { throw new TaskNotOpenError(); },
      verifyOwner: async () => {}, close() {} }),
    close() {} };
  const s = runtimeSetup(t, undefined, undefined, undefined, undefined, undefined, undefined, undefined, passive);
  s.store.setValue(`task-details:${s.binding.id}`, { status: "idle", workspace: "/fixture", model: null, effort: null, nextModel: null, nextEffort: null, context: null });
  await s.runtime.tick();
  assert.equal(s.store.getValue(`route-failure:${s.binding.id}`), null);
  s.server.rejectDiscovery = true;
  await s.runtime.handle({ eventId: "closed-command", peerId: s.peerId, senderId: 101, text: "Fixture" });
  assert.equal(s.store.routeFailure(s.binding.id)?.origin, "command");
});

test("a VK prompt keeps an idle reacquisition leased until turn/start is dispatched", async t => {
  const s = runtimeSetup(t, undefined, new FakeStateTransport(state([], "completed")));
  await s.runtime.handle({ eventId: "vk-idle-reacquire", peerId: s.peerId, senderId: 101, text: "Continue" });
  assert.ok(s.server.received.some(message => ["thread-follower-start-turn", "thread-follower-steer-turn"].includes(String(message.method))),
    "the completed initial snapshot must not release the stream before the VK turn is sent");
});

test("App Server creator rejects a model absent from its own CLI before creating a task", async () => {
  let started = 0;
  const profileRoot = path.resolve("fixture-app-server-home");
  const creator = new AppServerTaskCreator({
    resolveProject: async () => assert.fail("Unsupported model must be rejected before workspace preparation"),
    sourceHome: () => profileRoot, listTasks: async () => [],
    listModels: async task => {
      assert.equal(task?.sourceId, "work");
      return [{ id: "gpt-5.6-sol", title: "5.6 Sol", efforts: ["high"], defaultEffort: "high" }];
    },
  }, {
    rename: async () => {}, archive: async () => {}, markdown: async () => "", assignProject: async () => {},
  }, (() => { started++; throw new Error("The unsupported model must not create a task"); }) as never);
  await assert.rejects(creator.createTask({ operationId: "unsupported-model", projectId: "visible", sourceId: "work",
    title: "Test", prompt: "Test", model: "gpt-6-astra", effort: "high", environment: "local" }),
  /не поддерживает выбранную модель/u);
  assert.equal(started, 0);
});

test("App Server creator never inherits an unsupported Desktop default model", async () => {
  let started = 0;
  const creator = new AppServerTaskCreator({
    resolveProject: async () => assert.fail("No workspace or project should be prepared"),
    sourceHome: () => assert.fail("No profile should be opened"),
    listTasks: async () => assert.fail("No task should exist"),
  } as never, { rename: async () => {}, archive: async () => {}, markdown: async () => "", assignProject: async () => {} },
  (() => { started++; throw new Error("No App Server should start"); }) as never);
  await assert.rejects(creator.createTask({ operationId: "missing-model", projectId: null,
    workspace: path.resolve("fixture-workspace"), title: "Test", prompt: "Test", environment: "local" }),
  /Выбери модель/u);
  assert.equal(started, 0);
});

test("App Server creator requires a profile model inventory before creating a task", async () => {
  let started = 0;
  const creator = new AppServerTaskCreator({
    resolveProject: async () => assert.fail("No project should be prepared"),
    sourceHome: () => assert.fail("No profile should be opened"),
    listTasks: async () => assert.fail("No task should exist"),
  } as never, { rename: async () => {}, archive: async () => {}, markdown: async () => "", assignProject: async () => {} },
  (() => { started++; throw new Error("No App Server should start"); }) as never);
  await assert.rejects(creator.createTask({ operationId: "missing-inventory", projectId: null,
    workspace: path.resolve("fixture-workspace"), title: "Test", prompt: "Test", model: "gpt-5.6-sol", environment: "local" }),
  /Список моделей/u);
  assert.equal(started, 0);
});

test("transfer history digest covers every page and ignores fork-assigned item IDs", async () => {
  const pages = (firstText: string, itemId: string) => async (params: IpcObject): Promise<IpcObject> => params.cursor
    ? { data: [{ id: "last", status: "completed", items: [{ id: "agent-2", type: "agentMessage", text: "Final" }] }], nextCursor: null }
    : { data: [{ id: "first", status: "completed", items: [{ id: itemId, type: "userMessage", content: [{ type: "text", text: firstText }] }] }], nextCursor: "second" };
  const source = await completedHistoryDigest("source", "last", pages("Original", "source-item"));
  assert.equal(source, await completedHistoryDigest("target", "last", pages("Original", "fork-item")));
  assert.notEqual(source, await completedHistoryDigest("target", "last", pages("Changed", "fork-item")));
  await assert.rejects(completedHistoryDigest("source", "wrong-boundary", pages("Original", "source-item")), ActionRejectedError);
});

test("transfer RPC assembles a large fragmented response without repeatedly copying the prefix", async () => {
  const stdin = new PassThrough(); const stdout = new PassThrough(); const stderr = new PassThrough();
  const child = Object.assign(new EventEmitter(), { stdin, stdout, stderr, pid: undefined, exitCode: null, signalCode: null });
  stdin.on("data", (chunk: Buffer) => {
    const request = JSON.parse(chunk.toString("utf8")) as IpcObject;
    if (request.id === 1) setImmediate(() => stdout.write(`${JSON.stringify({ id: 1, result: {} })}\n`));
    if (request.id === 2) setImmediate(() => {
      const frame = Buffer.from(`${JSON.stringify({ id: 2, result: { padding: "x".repeat(20 * 1024 * 1024) } })}\n`);
      for (let offset = 0; offset < frame.length; offset += 64 * 1024) stdout.write(frame.subarray(offset, offset + 64 * 1024));
    });
  });
  const rpc = new TransferRpc("unused", () => child as never, 5_000);
  const result = await rpc.call("thread/list", {});
  assert.equal((result.padding as string).length, 20 * 1024 * 1024);
});

test("transfer digest retries oversized read-only pages without dropping turns", async () => {
  const calls: number[] = [];
  const page = async (params: IpcObject): Promise<IpcObject> => {
    calls.push(params.limit as number);
    if ((params.limit as number) > 10) throw new TransferPageTooLargeError();
    return params.cursor
      ? { data: [{ id: "last", status: "completed", items: [{ type: "agentMessage", text: "Done" }] }], nextCursor: null }
      : { data: [{ id: "first", status: "completed", items: [{ type: "userMessage", text: "Keep" }] }], nextCursor: "last" };
  };
  const expected = await completedHistoryDigest("source", "last", async params => params.cursor
    ? { data: [{ id: "last", status: "completed", items: [{ type: "agentMessage", text: "Done" }] }], nextCursor: null }
    : { data: [{ id: "first", status: "completed", items: [{ type: "userMessage", text: "Keep" }] }], nextCursor: "last" });
  assert.equal(await completedHistoryDigest("source", "last", page), expected);
  assert.deepEqual(calls, [100, 50, 25, 12, 6, 6]);
  const oversized = async (): Promise<IpcObject> => { throw new TransferPageTooLargeError(); };
  await assert.rejects(completedHistoryDigest("source", "last", oversized), /Один ход истории Codex превышает предел чтения/u);
});

test("transfer history digest ignores non-portable App Server projection items", async () => {
  const page = (items: IpcObject[]) => async (): Promise<IpcObject> => ({
    data: [{ id: "last", status: "completed", items }], nextCursor: null,
  });
  const visible = [
    { id: "user", type: "userMessage", content: [{ type: "text", text: "Keep me" }] },
    { id: "agent", type: "agentMessage", text: "Done" },
  ];
  const withoutPlaceholder = await completedHistoryDigest("target", "last", page(visible));
  for (const type of ["reasoning", "fileChange", "contextCompaction", "webSearch", "commandExecution", "newProjectionType"]) {
    assert.equal(await completedHistoryDigest("source", "last", page([
      visible[0]!, { id: `projection-${type}`, type, summary: [{ text: "private" }], content: [], changes: [] }, visible[1]!,
    ])), withoutPlaceholder);
  }
  assert.equal(await completedHistoryDigest("source", "last", page([
    { ...visible[0]!, clientId: "source-profile-operation" }, { ...visible[1]!, delivery: { state: "source" } },
  ])), withoutPlaceholder);
  assert.notEqual(await completedHistoryDigest("source", "last", page([
    { ...visible[0]!, content: [{ type: "text", text: "Changed" }] }, visible[1]!,
  ])), withoutPlaceholder);
  assert.notEqual(await completedHistoryDigest("source", "last", page([
    visible[0]!, { ...visible[1]!, text: "Changed" },
  ])), withoutPlaceholder);
});

test("transfer history compares reconstructed user text and media without losing substantive content", async () => {
  const page = (content: IpcObject[]) => async (): Promise<IpcObject> => ({ data: [{ id: "last", status: "completed", items: [
    { type: "userMessage", content }, { type: "agentMessage", text: "Done", phase: "final_answer" },
  ] }], nextCursor: null });
  const image = { type: "image", url: "data:image/png;base64,AAAA", detail: null };
  const original = await completedHistoryDigest("source", "last", page([
    { type: "text", text: "\n", text_elements: [] }, image,
  ]), { version: 3 });
  assert.equal(original, await completedHistoryDigest("target", "last", page([
    { type: "image", image_url: image.url },
  ]), { version: 3 }));
  assert.notEqual(original, await completedHistoryDigest("target", "last", page([
    { type: "text", text: "Describe this" }, image,
  ]), { version: 3 }));
  assert.notEqual(original, await completedHistoryDigest("target", "last", page([
    { type: "image", url: "data:image/png;base64,BBBB" },
  ]), { version: 3 }));
  assert.notEqual(original, await completedHistoryDigest("target", "last", page([
    { type: "image", url: image.url, detail: "low" },
  ]), { version: 3 }));
});

test("legacy transfer digest remains available for in-flight checkpoints", async () => {
  const page = (clientId: string, withTool: boolean) => async (): Promise<IpcObject> => ({
    data: [{ id: "last", status: "completed", items: [
      { id: "user", type: "userMessage", clientId, content: [{ type: "text", text: "Keep me" }] },
      ...(withTool ? [{ id: "tool", type: "webSearch", query: "local projection" }] : []),
      { id: "agent", type: "agentMessage", text: "Done" },
    ] }], nextCursor: null,
  });
  assert.notEqual(await completedHistoryDigest("source", "last", page("source", true), { version: 1 }),
    await completedHistoryDigest("target", "last", page("target", false), { version: 1 }));
  assert.equal(await completedHistoryDigest("source", "last", page("source", true), { version: 2 }),
    await completedHistoryDigest("target", "last", page("target", false), { version: 2 }));
});

test("a switched target may have newer turns while the copied boundary stays identical", async () => {
  const list = async (): Promise<IpcObject> => ({ data: [
    { id: "boundary", status: "completed", items: [{ id: "original", type: "userMessage", text: "Move me" }] },
    { id: "new-turn", status: "inProgress", items: [] },
  ], nextCursor: null });
  const original = await completedHistoryDigest("source", "boundary", async () => ({ data: [
    { id: "boundary", status: "completed", items: [{ id: "copied", type: "userMessage", text: "Move me" }] },
  ], nextCursor: null }));
  assert.equal(await completedHistoryDigest("target", "boundary", list, { allowNewerTurns: true }), original);
  await assert.rejects(completedHistoryDigest("source", "boundary", list), ActionRejectedError);
  await assert.rejects(completedHistoryDigest("target", "missing", list, { allowNewerTurns: true }), ActionRejectedError);
});

test("legacy archived transfer verifies the source and target history prefix", async () => {
  const source = { hostId: "local", threadId: "source", sourceId: "work" };
  const target = { hostId: "local", threadId: "target", title: "Copied", workspace: "/target", updatedAt: 1 };
  const checkpoint = { lastTurnId: "boundary", rolloutPath: "/old/source.jsonl", size: 1, mtimeMs: 1 };
  let archived = true; let targetText = "Original"; let sourceNewTurn = false; let ancestor = "source";
  const transfer = new AppServerTaskTransfer({ sourceHome: (task: typeof source) => task.sourceId ? "/work" : "/base" } as never,
    { isArchived: async () => archived } as never,
    (_home: string) => ({ call: async (method: string, params: IpcObject) => method === "thread/read"
      ? { thread: { id: "target", forkedFromId: ancestor } }
      : { data: params.itemsView === "summary"
      ? [{ id: params.threadId === "source" && !sourceNewTurn ? "boundary" : "later", status: "completed", items: [] }]
      : [{ id: "boundary", status: "completed", items: [{ id: params.threadId === "source" ? "source-item" : "target-item",
        type: "userMessage", text: params.threadId === "source" ? "Original" : targetText }] },
        ...(params.threadId === "target" ? [{ id: "later", status: "inProgress", items: [] }] : [])], nextCursor: null } }) as never);
  await transfer.verifyArchivedPair(source, target, checkpoint);
  ancestor = "unrelated";
  await assert.rejects(transfer.verifyArchivedPair(source, target, checkpoint), TransferConflictError);
  ancestor = "source";
  targetText = "Changed";
  await assert.rejects(transfer.verifyArchivedPair(source, target, checkpoint), TransferConflictError);
  targetText = "Original"; sourceNewTurn = true;
  await assert.rejects(transfer.verifyArchivedPair(source, target, checkpoint), TransferConflictError);
  sourceNewTurn = false; archived = false;
  await assert.rejects(transfer.verifyArchivedPair(source, target, checkpoint), TransferConflictError);
});

test("return transfer verifies fork-of-fork lineage, attributes and archived history", async () => {
  // Return leg of A→B→A: the source B itself descends from A, and the new
  // target in A descends from B. App Server reports the older ancestor A,
  // while the copied rollout proves that B is the final inherited session.
  const root = await mkdtemp(path.join(os.tmpdir(), "vkodex-return-transfer-"));
  const sourceHome = path.join(root, "source-B"); const targetHome = path.join(root, "target-A");
  await mkdir(sourceHome); await mkdir(targetHome);
  const sourcePath = path.join(sourceHome, "archived-B.jsonl"); const targetPath = path.join(targetHome, "return-copy.jsonl");
  const source = { hostId: "local", threadId: "thread-B", sourceId: "B", rolloutPath: sourcePath };
  const target = { hostId: "local", threadId: "thread-A-return", sourceId: "A", title: "Returned", workspace: "D:\\GitStorageG\\RaceLineCalc", rolloutPath: targetPath, updatedAt: 1 };
  const checkpoint = { lastTurnId: "boundary-B", rolloutPath: path.join(sourceHome, "before-archive.jsonl"), size: 1, mtimeMs: 1,
    semanticDigest: "stale-before-archive-projection", semanticDigestVersion: 3 as const,
    workspace: "D:\\GitStorageG\\RaceLineCalc", model: "gpt-6-astra", effort: "high" };
  let archived = true; let ancestor: string | undefined = "thread-A"; let targetText = "Original B history";
  let sourceContext = { model: "gpt-6-astra", effort: "high", cwd: "D:\\GitStorageG\\RaceLineCalc" };
  const targetContext = { model: "gpt-6-astra", effort: "high", cwd: "D:\\GitStorageG\\RaceLineCalc" };
  await writeFile(sourcePath, JSON.stringify({ type: "session_meta", payload: { id: "thread-B", forked_from_id: "thread-A" } }) + "\n");
  await writeFile(targetPath, ["thread-A-return", "thread-A", "thread-B"].map(id =>
    JSON.stringify({ type: "session_meta", payload: { id } })).join("\n") + "\n");
  const transfer = new AppServerTaskTransfer({ sourceHome: (task: typeof source | typeof target) => task.threadId === source.threadId ? sourceHome : targetHome } as never, {
    isArchived: async () => archived,
    archivedRolloutPath: async () => sourcePath,
  } as never, (_home: string) => ({ call: async (method: string, params: IpcObject) => method === "thread/read"
    ? { thread: { id: target.threadId, forkedFromId: ancestor } }
    : { data: params.itemsView === "summary"
      ? [{ id: "boundary-B", status: "completed", items: [] }]
      : [{ id: "boundary-B", status: "completed", items: [{ id: params.threadId === source.threadId ? "s" : "t", type: "userMessage",
        text: params.threadId === source.threadId ? "Original B history" : targetText }] }], nextCursor: null } }) as never,
    undefined, undefined, async rollout => rollout === sourcePath ? sourceContext : targetContext);
  await transfer.verifyArchivedPair(source, target, checkpoint);
  sourceContext = { ...sourceContext, model: "gpt-6-sol" };
  await assert.rejects(transfer.verifyArchivedPair(source, target, checkpoint), TransferConflictError);
  sourceContext = { ...sourceContext, model: "gpt-6-astra", effort: "low" };
  await assert.rejects(transfer.verifyArchivedPair(source, target, checkpoint), TransferConflictError);
  sourceContext = { ...sourceContext, effort: "high", cwd: "D:\\GitStorageG\\Other" };
  await assert.rejects(transfer.verifyArchivedPair(source, target, checkpoint), TransferConflictError);
  sourceContext = { ...sourceContext, cwd: checkpoint.workspace }; ancestor = "unrelated";
  await writeFile(targetPath, ["thread-A-return", "thread-A", "older-thread"].map(id =>
    JSON.stringify({ type: "session_meta", payload: { id } })).join("\n") + "\n");
  await assert.rejects(transfer.verifyArchivedPair(source, target, checkpoint), TransferConflictError);
  await writeFile(targetPath, ["thread-A-return", "thread-A", "thread-B"].map(id =>
    JSON.stringify({ type: "session_meta", payload: { id } })).join("\n") + "\n");
  ancestor = "thread-A"; targetText = "Changed return transcript";
  await assert.rejects(transfer.verifyArchivedPair(source, target, checkpoint), TransferConflictError);
  targetText = "Original B history"; ancestor = undefined;
  await writeFile(targetPath, ["thread-A-return", "thread-A", "older-thread"].map(id =>
    JSON.stringify({ type: "session_meta", payload: { id } })).join("\n") + "\n");
  await assert.rejects(transfer.verifyArchivedPair(source, target, checkpoint), TransferConflictError);
  archived = false;
  await assert.rejects(transfer.verifyArchivedPair(source, target, checkpoint), TransferConflictError);
});

test("accepted input reconciliation finds the native client ID across paginated turns", async () => {
  const list = async (params: IpcObject): Promise<IpcObject> => params.cursor
    ? { data: [{ id: "accepted-turn", status: "completed", items: [{ type: "userMessage", clientId: "vk-operation" }] }], nextCursor: null }
    : { data: [{ id: "newer-turn", status: "completed", items: [{ type: "userMessage", clientId: "another-operation" }] }], nextCursor: "older" };
  assert.equal(await findAcceptedInputTurn("thread", "vk-operation", list), "accepted-turn");
  assert.equal(await findAcceptedInputTurn("thread", "missing", list), null);
  await assert.rejects(findAcceptedInputTurn("thread", "missing", async () => ({ data: [], nextCursor: "loop" })), DesktopUnavailableError);
});

test("terminal queue reconciliation searches beyond the recent turn window and refuses incomplete history", async () => {
  const calls: IpcObject[] = [];
  const list = async (params: IpcObject): Promise<IpcObject> => {
    calls.push(params);
    const index = Number(params.cursor ?? 0);
    return { data: [{ id: `turn-${index}`, status: "completed", itemsView: params.itemsView,
      items: [{ type: "userMessage", clientId: index === 125 ? "old-queue-id" : `other-${index}` }] }],
      nextCursor: index === 125 ? null : String(index + 1) };
  };
  let cursor: import("../src/core/codex-tasks.js").QueuedInputHistoryCursor | null = null;
  let turnId: string | null = null;
  for (let scanNumber = 0; scanNumber < 130; scanNumber++) {
    const before = calls.length;
    const result = await scanTerminalQueuedInputTurn("thread", "old-queue-id", list, cursor);
    assert.ok(calls.length - before <= 4, "a scan reads two bounded summary pages and exact candidate proof");
    if (result.done) { turnId = result.turnId; break; }
    cursor = result.cursor;
  }
  assert.equal(turnId, "turn-125");
  assert.ok(calls.length > 126);
  assert.ok(calls.every(call => call.threadId === "thread" && call.sortDirection === "asc" &&
    (call.itemsView === "summary" && (call.limit === 12 || call.limit === 1) || call.itemsView === "full" && call.limit === 1)));
  let positiveReads = 0;
  assert.deepEqual(await scanTerminalQueuedInputTurn("thread", "old-queue-id", async params => {
    positiveReads++;
    return { data: [{ id: "exact-terminal", status: "completed", itemsView: params.itemsView,
      items: [{ type: "userMessage", clientId: "old-queue-id" }] }], nextCursor: "older" };
  }), { done: true, turnId: "exact-terminal" });
  assert.equal(positiveReads, 2, "a summary candidate needs exactly one full-view proof");
  await assert.rejects(scanTerminalQueuedInputTurn("thread", "old-queue-id", async () => ({
    data: [{ id: "incomplete", status: "completed", itemsView: "summary",
      items: [{ type: "userMessage", clientId: "old-queue-id" }, null] }], nextCursor: null,
  })), DesktopUnavailableError);
  const first = await scanTerminalQueuedInputTurn("thread", "old-queue-id", list);
  assert.equal(first.done, false);
  if (!first.done) {
    await assert.rejects(scanTerminalQueuedInputTurn("thread", "old-queue-id", async params =>
      params.cursor ? list(params) : { data: [{ id: "new-head", status: "completed", itemsView: "summary", items: [] }],
        nextCursor: "different" }, first.cursor), DesktopUnavailableError);
  }
  await assert.rejects(scanTerminalQueuedInputTurn("thread", "old-queue-id", async () => ({
    data: [{ id: "active", status: "inProgress", itemsView: "summary",
      items: [{ type: "userMessage", clientId: "old-queue-id" }] }], nextCursor: null,
  })), DesktopUnavailableError);
  await assert.rejects(scanTerminalQueuedInputTurn("thread", "old-queue-id", async () => ({
    data: [], nextCursor: "missing-page",
  })), DesktopUnavailableError);
  await assert.rejects(scanTerminalQueuedInputTurn("thread", "old-queue-id", async () => ({
    threadId: "different-thread", data: [{ id: "wrong", status: "completed", itemsView: "summary",
      items: [{ type: "userMessage", clientId: "old-queue-id" }] }], nextCursor: null,
  })), DesktopUnavailableError);
});

test("historical queue reconciliation can prove a recent terminal ACK without scanning from the oldest turn", async () => {
  const calls: IpcObject[] = [];
  const list = async (params: IpcObject): Promise<IpcObject> => {
    calls.push(params);
    assert.equal(params.threadId, "thread");
    assert.equal(params.sortDirection, "desc");
    const start = Number(String(params.cursor ?? "0").replace(/^d/u, ""));
    const limit = Number(params.limit);
    const data = Array.from({ length: limit }, (_, offset) => {
      const index = 99 - start - offset;
      return { id: `turn-${index}`, status: "completed", itemsView: params.itemsView,
        items: [{ type: "userMessage", clientId: index === 97 ? "queued-id" : `other-${index}` }] };
    });
    return { threadId: "thread", data, nextCursor: `d${start + limit}` };
  };
  assert.equal(await findRecentTerminalQueuedInputTurn("thread", "queued-id", list), "turn-97");
  assert.deepEqual(calls.map(call => [call.itemsView, call.limit, call.cursor]), [
    ["summary", 5, undefined], ["summary", 1, undefined], ["summary", 1, "d1"], ["full", 1, "d2"],
  ]);
});

test("recent queue shortcut never settles an active or unconfirmed candidate", async () => {
  const active = await findRecentTerminalQueuedInputTurn("thread", "queued-id", async params => ({
    data: [{ id: "active", status: "inProgress", itemsView: params.itemsView,
      items: [{ type: "userMessage", clientId: "queued-id" }] }], nextCursor: null,
  }));
  assert.equal(active, null);
  await assert.rejects(findRecentTerminalQueuedInputTurn("thread", "queued-id", async params => ({
    data: [{ id: "candidate", status: "completed", itemsView: params.itemsView,
      items: [{ type: "userMessage", clientId: params.itemsView === "full" ? "different" : "queued-id" }] }],
    nextCursor: null,
  })), DesktopUnavailableError);
  await assert.rejects(findRecentTerminalQueuedInputTurn("thread", "queued-id", async () => ({
    data: [{ id: "candidate", status: "completed", itemsView: "summary", items: [null] }], nextCursor: null,
  })), DesktopUnavailableError);
});

test("terminal queue reconciliation survives appended turns but rejects a changed oldest page", async () => {
  const turns = Array.from({ length: 45 }, (_, index) => ({ id: `turn-${index}`, status: "completed",
    itemsView: "full", items: [{ type: "userMessage", clientId: index === 40 ? "queued-id" : `other-${index}` }] }));
  const calls: IpcObject[] = [];
  const list = async (params: IpcObject): Promise<IpcObject> => {
    calls.push(params);
    assert.equal(params.sortDirection, "asc");
    const index = Number(params.cursor ?? 0);
    return { data: turns.slice(index, index + 1).map(turn => ({ ...turn, itemsView: params.itemsView })),
      nextCursor: index + 1 < turns.length ? String(index + 1) : null };
  };
  const first = await scanTerminalQueuedInputTurn("thread", "queued-id", list);
  assert.equal(first.done, false);
  if (first.done) return;
  turns.push({ id: "active-new", status: "inProgress", itemsView: "full",
    items: [{ type: "userMessage", clientId: "unrelated-active" }] });
  let result = await scanTerminalQueuedInputTurn("thread", "queued-id", list, first.cursor);
  for (let scanNumber = 0; !result.done && scanNumber < 45; scanNumber++)
    result = await scanTerminalQueuedInputTurn("thread", "queued-id", list, result.cursor);
  assert.deepEqual(result, { done: true, turnId: "turn-40" });
  assert.ok(calls.length <= 83, "each continuation rechecks only the oldest page");

  const prefix = await scanTerminalQueuedInputTurn("thread", "missing", list);
  assert.equal(prefix.done, false);
  if (prefix.done) return;
  turns[0] = { id: "turn-0", status: "completed", itemsView: "full",
    items: [{ type: "userMessage", clientId: "edited-prefix" }] };
  await assert.rejects(scanTerminalQueuedInputTurn("thread", "missing", list, prefix.cursor), DesktopUnavailableError);
});

test("historical queue scan batches summaries but settles only after exact full terminal proof", async () => {
  const turns = Array.from({ length: 25 }, (_, index) => ({ id: `turn-${index}`, status: "completed",
    items: [{ type: "userMessage", clientId: index === 24 ? "queued-id" : `other-${index}` }] }));
  const calls: IpcObject[] = [];
  const list = async (params: IpcObject): Promise<IpcObject> => {
    calls.push(params);
    const index = Number(params.cursor ?? 0), limit = Number(params.limit);
    const data = turns.slice(index, index + limit).map(turn => ({ ...turn, itemsView: params.itemsView }));
    return { threadId: "thread", data, nextCursor: index + limit < turns.length ? String(index + limit) : null };
  };
  const first = await scanTerminalQueuedInputTurn("thread", "queued-id", list);
  assert.equal(first.done, false);
  if (first.done) return;
  assert.equal(first.cursor.scanVersion, 3);
  assert.equal(calls.filter(call => call.itemsView === "full").length, 0);
  const found = await scanTerminalQueuedInputTurn("thread", "queued-id", list, first.cursor);
  assert.deepEqual(found, { done: true, turnId: "turn-24" });
  assert.equal(calls.filter(call => call.itemsView === "full").length, 1);
  assert.ok(calls.filter(call => call.itemsView === "summary").every(call => call.limit === 12 || call.limit === 1));

  await assert.rejects(scanTerminalQueuedInputTurn("thread", "queued-id", async params => {
    const page = await list(params);
    if (params.itemsView === "full") return { ...page, data: [{ id: "turn-24", status: "completed",
      itemsView: "full", items: [{ type: "userMessage", clientId: "different-id" }] }] };
    return page;
  }, first.cursor), DesktopUnavailableError);
});

test("historical queue scan replays an interior summary candidate to its opaque full-view cursor", async () => {
  const calls: IpcObject[] = [];
  const list = async (params: IpcObject): Promise<IpcObject> => {
    calls.push(params);
    const start = Number(params.cursor ?? 0), limit = Number(params.limit);
    const data = Array.from({ length: Math.min(limit, 24 - start) }, (_, offset) => {
      const index = start + offset;
      return { id: `turn-${index}`, status: "completed", itemsView: params.itemsView,
        items: [{ type: "userMessage", clientId: index === 18 ? "queued-id" : `other-${index}` }] };
    });
    return { data, nextCursor: start + data.length < 24 ? String(start + data.length) : null };
  };
  const first = await scanTerminalQueuedInputTurn("thread", "queued-id", list);
  assert.equal(first.done, false);
  if (first.done) return;
  assert.deepEqual(await scanTerminalQueuedInputTurn("thread", "queued-id", list, first.cursor),
    { done: true, turnId: "turn-18" });
  assert.deepEqual(calls.filter(call => call.itemsView === "full").map(call => call.cursor), ["18"]);
  assert.equal(calls.filter(call => call.itemsView === "summary" && call.limit === 1).length, 7);

  await assert.rejects(scanTerminalQueuedInputTurn("thread", "queued-id", async params => {
    const page = await list(params);
    if (params.itemsView === "summary" && params.limit === 1 && params.cursor === "15")
      return { ...page, data: [{ id: "different-turn", status: "completed", itemsView: "summary", items: [] }] };
    return page;
  }, first.cursor), DesktopUnavailableError);
});

test("version-two full-history cursor is rescanned from oldest summary without settling on absence", async () => {
  const legacy = { scanVersion: 2, headDigest: "a".repeat(64), cursor: "old-v2-page",
    seenCursors: ["old-v2-page"], pages: 1 } as unknown as
    import("../src/core/codex-tasks.js").QueuedInputHistoryCursor;
  const calls: IpcObject[] = [];
  const result = await scanTerminalQueuedInputTurn("thread", "missing", async params => {
    calls.push(params);
    return { data: [{ id: "oldest", status: "completed", itemsView: "summary",
      items: [{ type: "userMessage", clientId: "another-id" }] }], nextCursor: null };
  }, legacy);
  assert.deepEqual(result, { done: true, turnId: null });
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.cursor, undefined);
  assert.equal(calls[0]?.itemsView, "summary");
});

test("historical queue scan rejects oversized native and persisted opaque cursors", async () => {
  await assert.rejects(scanTerminalQueuedInputTurn("thread", "missing", async () => ({
    data: [{ id: "oldest", status: "completed", itemsView: "summary", items: [] }],
    nextCursor: "x".repeat(1_025),
  })), DesktopUnavailableError);
  const prior = { scanVersion: 3, headDigest: "a".repeat(64), cursor: "x".repeat(1_025),
    seenCursors: ["x".repeat(1_025)], pages: 1 } as unknown as
    import("../src/core/codex-tasks.js").QueuedInputHistoryCursor;
  await assert.rejects(scanTerminalQueuedInputTurn("thread", "missing", async () =>
    assert.fail("invalid persisted cursor must reject before native reads"), prior), DesktopUnavailableError);
  const cursors = Array.from({ length: 1_025 }, (_, index) => `${index}-`.padEnd(1_024, "x"));
  const excessive = { scanVersion: 3, headDigest: "a".repeat(64), cursor: cursors.at(-1),
    seenCursors: cursors, pages: cursors.length } as unknown as
    import("../src/core/codex-tasks.js").QueuedInputHistoryCursor;
  await assert.rejects(scanTerminalQueuedInputTurn("thread", "missing", async () =>
    assert.fail("oversized persisted history must reject before native reads"), excessive), DesktopUnavailableError);
});

test("historical queue scan waits before a mutable active turn without losing the safe cursor", async () => {
  const list = async (params: IpcObject): Promise<IpcObject> => ({ data: [
    { id: "oldest", status: "completed", itemsView: "summary", items: [] },
    ...(params.limit === 1 ? [] : [{ id: "active", status: "inProgress", itemsView: "summary", items: [] }]),
  ], nextCursor: params.limit === 1 ? "later" : "after-active" });
  const result = await scanTerminalQueuedInputTurn("thread", "queued-operation", list);
  assert.equal(result.done, false);
  if (!result.done) assert.deepEqual({ cursor: result.cursor.cursor, pages: result.cursor.pages },
    { cursor: "later", pages: 1 });
  await assert.rejects(scanTerminalQueuedInputTurn("thread", "queued-operation", async () => ({
    data: [{ id: "active", status: "inProgress", itemsView: "summary", items: [] }], nextCursor: null,
  })), MutableQueuedInputTurnError);
});

test("historical queue scan proves an older terminal ACK before an unrelated active turn", async () => {
  const calls: IpcObject[] = [];
  const turns = Array.from({ length: 9 }, (_, index) => ({ id: `turn-${index}`,
    status: index === 8 ? "inProgress" : "completed",
    items: [{ type: "userMessage", clientId: index === 2 ? "queued-operation" : `other-${index}` }] }));
  const list = async (params: IpcObject): Promise<IpcObject> => {
    calls.push(params);
    const start = Number(params.cursor ?? 0), end = start + Number(params.limit);
    return { threadId: "thread", data: turns.slice(start, end).map(turn => ({ ...turn, itemsView: params.itemsView })),
      nextCursor: end < turns.length ? String(end) : null };
  };
  assert.equal(await findRecentTerminalQueuedInputTurn("thread", "queued-operation", async params => {
    assert.equal(params.sortDirection, "desc");
    return { data: turns.slice(-5).reverse().map(turn => ({ ...turn, itemsView: "summary" })), nextCursor: "older" };
  }), null, "the old ACK is outside the recent-tail shortcut");
  assert.deepEqual(await scanTerminalQueuedInputTurn("thread", "queued-operation", list),
    { done: true, turnId: "turn-2" });
  assert.equal(calls.filter(call => call.itemsView === "full").length, 1,
    "settlement still requires the exact terminal turn in full view");
});

test("historical queue scan refuses ambiguous or changed proof beside an active turn", async t => {
  for (const failure of ["duplicate-in-active", "duplicate-in-full", "full-in-progress", "changed-full-id", "unknown-active-status"]) {
    await t.test(failure, async () => {
      const turns = Array.from({ length: 9 }, (_, index) => ({ id: `turn-${index}`,
        status: index === 8 ? "inProgress" : "completed",
        items: [{ type: "userMessage", clientId: index === 2 ? "queued-operation" : `other-${index}` }] }));
      if (failure === "duplicate-in-active") turns[8]!.items[0]!.clientId = "queued-operation";
      if (failure === "unknown-active-status") turns[8]!.status = "unknown";
      const list = async (params: IpcObject): Promise<IpcObject> => {
        const start = Number(params.cursor ?? 0), end = start + Number(params.limit);
        const data = turns.slice(start, end).map(turn => ({ ...turn, itemsView: params.itemsView }));
        if (params.itemsView === "full") {
          if (failure === "full-in-progress") data[0]!.status = "inProgress";
          if (failure === "changed-full-id") data[0]!.id = "changed-turn";
          if (failure === "duplicate-in-full") data[0]!.items = [
            { type: "userMessage", clientId: "queued-operation" },
            { type: "userMessage", clientId: "queued-operation" }];
        }
        return { threadId: "thread", data, nextCursor: end < turns.length ? String(end) : null };
      };
      await assert.rejects(scanTerminalQueuedInputTurn("thread", "queued-operation", list), DesktopUnavailableError);
    });
  }
});

test("recent terminal queue proof refuses the same client ID in an active turn", async () => {
  let reads = 0;
  const turns = [
    { id: "active", status: "inProgress", items: [{ type: "userMessage", clientId: "queued-operation" }] },
    { id: "terminal", status: "completed", items: [{ type: "userMessage", clientId: "queued-operation" }] },
  ];
  await assert.rejects(findRecentTerminalQueuedInputTurn("thread", "queued-operation", async params => {
    reads++;
    const start = Number(params.cursor ?? 0), end = start + Number(params.limit);
    return { data: turns.slice(start, end).map(turn => ({ ...turn, itemsView: params.itemsView })),
      nextCursor: end < turns.length ? String(end) : null };
  }), DesktopUnavailableError);
  assert.equal(reads, 1, "ambiguous summary evidence must refuse before hydration");
});

test("terminal queue reconciliation restarts an unversioned legacy cursor from oldest history", async () => {
  const legacy = { headDigest: "a".repeat(64), cursor: "old-descending-page",
    seenCursors: ["old-descending-page"], pages: 1 } as unknown as
    import("../src/core/codex-tasks.js").QueuedInputHistoryCursor;
  const calls: IpcObject[] = [];
  const result = await scanTerminalQueuedInputTurn("thread", "queued-id", async params => {
    calls.push(params);
    assert.equal(params.cursor, undefined, "a legacy checkpoint must not skip the oldest page");
    return { data: [{ id: "terminal", status: "completed", itemsView: params.itemsView,
      items: [{ type: "userMessage", clientId: "queued-id" }] }], nextCursor: null };
  }, legacy);
  assert.deepEqual(result, { done: true, turnId: "terminal" });
  assert.equal(calls.length, 2, "legacy scan restarts at oldest summary and confirms a candidate in full view");
});

test("semantic transfer checkpoints ignore harmless file metadata changes but retain legacy checks", async () => {
  const file = path.resolve("fixture-source.jsonl");
  const transfer = new AppServerTaskTransfer({ sourceHome: () => path.dirname(file) } as never,
    { rename: async () => {}, archive: async () => {}, markdown: async () => "", assignProject: async () => {} });
  transfer.checkpoint = async () => ({ lastTurnId: "last", rolloutPath: file, size: 200, mtimeMs: 20, semanticDigest: "same-content",
    semanticDigestVersion: 2, workspace: path.dirname(file), model: "model-a", effort: "high" });
  const task = { hostId: "local", threadId: "source" };
  const expected = { lastTurnId: "last", rolloutPath: file, size: 100, mtimeMs: 10, semanticDigest: "same-content",
    semanticDigestVersion: 2 as const, workspace: path.dirname(file), model: "model-a", effort: "high" };
  await transfer.verifySource(task, expected);
  await assert.rejects(transfer.verifySource(task, { ...expected, effort: "medium" }), TransferConflictError);
  await assert.rejects(transfer.verifySource(task, { lastTurnId: "last", rolloutPath: file, size: 100, mtimeMs: 10, semanticDigest: "different" }), TransferConflictError);
  await assert.rejects(transfer.verifySource(task, { lastTurnId: "last", rolloutPath: file, size: 100, mtimeMs: 10 }), TransferConflictError);
});

test("early rollout match and parse failure release their input streams", async t => {
  const matchedInput = new PassThrough();
  const invalidContextInput = new PassThrough();
  t.after(() => { matchedInput.destroy(); invalidContextInput.destroy(); });
  matchedInput.write(`${JSON.stringify({ type: "session_meta", payload: { id: "source" } })}\n`);
  assert.equal(await rolloutContainsThread("unused-fixture", "source", () => matchedInput), true);
  assert.equal(matchedInput.destroyed, true, "early match must close the underlying file stream");

  invalidContextInput.write('{"type":"turn_context","payload":\n');
  await assert.rejects(readTransferContext("unused-fixture", "turn", () => invalidContextInput), TransferConflictError);
  assert.equal(invalidContextInput.destroyed, true, "parse failure must close the underlying file stream");
});

test("rollout reader cleanup fails closed without masking a primary parse failure", async t => {
  class FaultyCloseStream extends PassThrough {
    override _destroy(_error: Error | null, callback: (error?: Error | null) => void): void {
      callback(Object.assign(new Error("fixture close failure"), { code: "EIO" }));
    }
  }
  const matchedInput = new FaultyCloseStream();
  const invalidContextInput = new FaultyCloseStream();
  t.after(() => { matchedInput.destroy(); invalidContextInput.destroy(); });
  matchedInput.write(`${JSON.stringify({ type: "session_meta", payload: { id: "source" } })}\n`);
  assert.equal(await rolloutContainsThread("unused-fixture", "source", () => matchedInput), false,
    "a failed close cannot be reported as verified lineage");

  invalidContextInput.write('{"type":"turn_context","payload":\n');
  await assert.rejects(readTransferContext("unused-fixture", "turn", () => invalidContextInput), TransferConflictError);
});

test("early rollout readers release Windows file handles before return", { skip: process.platform !== "win32" }, async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), "vkodex-rollout-reader-"));
  t.after(() => {
    const script = "$ErrorActionPreference='Stop'; $target=[IO.Path]::GetFullPath($env:VKODEX_TEST_RECYCLE_TARGET); $root=[IO.Path]::GetFullPath($env:TEMP).TrimEnd('\\')+'\\'; if(-not $target.StartsWith($root,[StringComparison]::OrdinalIgnoreCase)){throw 'Unexpected recycle target'}; Add-Type -AssemblyName Microsoft.VisualBasic; [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteDirectory($target,[Microsoft.VisualBasic.FileIO.UIOption]::OnlyErrorDialogs,[Microsoft.VisualBasic.FileIO.RecycleOption]::SendToRecycleBin,[Microsoft.VisualBasic.FileIO.UICancelOption]::ThrowException)";
    const result = spawnSync("powershell.exe", ["-NoLogo", "-NoProfile", "-Command", script],
      { env: { ...process.env, VKODEX_TEST_RECYCLE_TARGET: home }, encoding: "utf8", timeout: 60_000, windowsHide: true });
    assert.equal(result.status, 0, "Windows rollout fixture must be moved to Recycle Bin");
  });
  const trailing = " ".repeat(2 * 1024 * 1024);
  const matchedPath = path.join(home, "matched.jsonl");
  const matchedReplacement = path.join(home, "matched-replacement.jsonl");
  await writeFile(matchedPath, `${JSON.stringify({ type: "session_meta", payload: { id: "source" } })}\n${trailing}`);
  await writeFile(matchedReplacement, "replacement\n");
  assert.equal(await rolloutContainsThread(matchedPath, "source"), true);
  await rename(matchedReplacement, matchedPath);

  const invalidPath = path.join(home, "invalid.jsonl");
  const invalidReplacement = path.join(home, "invalid-replacement.jsonl");
  await writeFile(invalidPath, `{"type":"turn_context","payload":\n${trailing}`);
  await writeFile(invalidReplacement, "replacement\n");
  await assert.rejects(readTransferContext(invalidPath, "turn"), TransferConflictError);
  await rename(invalidReplacement, invalidPath);
});

test("transfer verifies workspace, model and effort from the target rollout before switching", async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), "vkodex-transfer-settings-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const rollout = path.join(home, "target.jsonl");
  const writeContext = (model: string, effort: string) => writeFile(rollout, `${JSON.stringify({ type: "turn_context",
    payload: { turn_id: "boundary", cwd: home, model, effort } })}\n`);
  await writeContext("model-a", "high");
  const target: DesktopTask = { ...ref, threadId: "target", sourceId: "work", title: "Fixture", workspace: home,
    rolloutPath: rollout, updatedAt: 1 };
  const transfer = new AppServerTaskTransfer({ sourceHome: () => home,
    listSources: () => [{ id: "work", label: "work" }], listTasks: async () => [target], listProjects: async () => [] },
  { rename: async () => assert.fail("Verification is read-only"), archive: async () => {}, markdown: async () => "", assignProject: async () => {},
    read: async () => ({ title: target.title, projectId: null }) },
  () => ({ call: async method => method === "thread/read"
    ? { thread: { id: target.threadId, forkedFromId: ref.threadId } }
    : { data: [{ id: "boundary", status: "completed" }] } }));
  const request: TransferTaskRequest = { operationId: "settings", startedAt: 1, task: { ...ref, title: target.title },
    targetSourceId: "work", projectId: null, checkpoint: { lastTurnId: "boundary", rolloutPath: path.join(home, "source.jsonl"),
      size: 1, mtimeMs: 1, workspace: home, model: "model-a", effort: "high" } };
  await transfer.verifyTarget(request, target);
  await writeContext("model-a", "medium");
  await assert.rejects(transfer.verifyTarget(request, target), /Модель, effort или рабочая папка копии/u);
});

test("an in-flight v1 transfer verifies a portable target without trusting profile-local projections", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vkodex-transfer-v1-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const sourceHome = path.join(root, "source"); const targetHome = path.join(root, "target");
  await mkdir(sourceHome, { recursive: true }); await mkdir(targetHome, { recursive: true });
  const rollout = path.join(targetHome, "target.jsonl");
  await writeFile(rollout, `${JSON.stringify({ type: "turn_context",
    payload: { turn_id: "boundary", cwd: root, model: "model-a", effort: "high" } })}\n`);
  const source = { ...ref, threadId: "source", sourceId: "work", title: "Fixture" };
  const target: DesktopTask = { ...ref, threadId: "target", title: "Fixture", workspace: root, rolloutPath: rollout, updatedAt: 1 };
  let targetText = "Done";
  const transfer = new AppServerTaskTransfer({ sourceHome: task => task.sourceId === "work" ? sourceHome : targetHome,
    listSources: () => [{ id: "", label: ".codex" }, { id: "work", label: ".codex-work" }],
    listTasks: async () => [target], listProjects: async () => [] },
  { rename: async () => {}, archive: async () => {}, markdown: async () => "", assignProject: async () => {},
    read: async () => ({ title: target.title, projectId: null }) },
  () => ({ call: async (method: string, params: IpcObject) => method === "thread/read"
    ? { thread: { id: "target", forkedFromId: "source" } }
    : params.itemsView === "summary" ? { data: [{ id: "boundary", status: "completed", items: [] }] }
    : { data: [{ id: "boundary", status: "completed", items: [
      { id: "user", type: "userMessage", clientId: params.threadId, content: [{ type: "text", text: "Prompt" }] },
      ...(params.threadId === "source" ? [{ id: "tool", type: "webSearch", query: "local projection" }] : []),
      { id: "agent", type: "agentMessage", text: params.threadId === "target" ? targetText : "Done", phase: "final_answer" },
    ] }, ...(params.threadId === "target" ? [{ id: "newer", status: "inProgress", items: [] }] : [])], nextCursor: null } }) as never);
  const request: TransferTaskRequest = { operationId: "legacy-v1", startedAt: 1, task: source,
    targetSourceId: "", projectId: null, checkpoint: { lastTurnId: "boundary", rolloutPath: path.join(sourceHome, "source.jsonl"),
      size: 1, mtimeMs: 1, semanticDigest: "saved-v1-digest", workspace: root, model: "model-a", effort: "high" } };
  await transfer.verifyTarget(request, target);
  targetText = "Changed";
  await assert.rejects(transfer.verifyTarget(request, target), TransferConflictError);
});

test("an in-flight v2 transfer verifies a rebuilt media message without replacing its saved source boundary", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vkodex-transfer-v2-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const sourceHome = path.join(root, "source"); const targetHome = path.join(root, "target");
  await mkdir(sourceHome, { recursive: true }); await mkdir(targetHome, { recursive: true });
  const rollout = path.join(targetHome, "target.jsonl");
  await writeFile(rollout, `${JSON.stringify({ type: "turn_context",
    payload: { turn_id: "boundary", cwd: root, model: "model-a", effort: "high" } })}\n`);
  const source = { ...ref, threadId: "source", sourceId: "work", title: "Fixture" };
  const target: DesktopTask = { ...ref, threadId: "target", title: "Fixture", workspace: root, rolloutPath: rollout, updatedAt: 1 };
  const sourceItems = [{ type: "userMessage", content: [
    { type: "text", text: "\n", text_elements: [] }, { type: "image", url: "data:image/png;base64,AAAA" },
  ] }];
  let targetImage = "data:image/png;base64,AAAA";
  const list = (threadId: string): Promise<IpcObject> => Promise.resolve({ data: [{ id: "boundary", status: "completed", items: threadId === "source"
    ? sourceItems : [{ type: "userMessage", content: [{ type: "image", image_url: targetImage }] }] }], nextCursor: null });
  const savedV2 = await completedHistoryDigest("source", "boundary", () => list("source"), { version: 2 });
  const transfer = new AppServerTaskTransfer({ sourceHome: task => task.sourceId === "work" ? sourceHome : targetHome,
    listSources: () => [{ id: "", label: ".codex" }, { id: "work", label: ".codex-work" }],
    listTasks: async () => [target], listProjects: async () => [] },
  { rename: async () => {}, archive: async () => {}, markdown: async () => "", assignProject: async () => {},
    read: async () => ({ title: target.title, projectId: null }) },
  () => ({ call: async (method: string, params: IpcObject) => method === "thread/read"
    ? { thread: { id: target.threadId, forkedFromId: source.threadId } }
    : params.itemsView === "summary" ? { data: [{ id: "boundary", status: "completed", items: [] }] }
      : list(String(params.threadId)) }) as never);
  const request: TransferTaskRequest = { operationId: "saved-v2", startedAt: 1, task: source,
    targetSourceId: "", projectId: null, checkpoint: { lastTurnId: "boundary", rolloutPath: path.join(sourceHome, "source.jsonl"),
      size: 1, mtimeMs: 1, semanticDigest: savedV2, semanticDigestVersion: 2, workspace: root, model: "model-a", effort: "high" } };
  await transfer.verifyTarget(request, target);
  targetImage = "data:image/png;base64,BBBB";
  await assert.rejects(transfer.verifyTarget(request, target), TransferConflictError);
});

test("desktop transfer delegates from the catalog without opening an idle source task", async () => {
  const server = new Server(); server.dataState = { ...state([], "completed"), rolloutPath: path.resolve("source.jsonl") };
  const source: DesktopTask = { ...ref, title: "Fixture", workspace: "/fixture", updatedAt: 1, rolloutPath: path.resolve("source.jsonl") };
  const target: DesktopTask = { ...source, threadId: "target", sourceId: "work", rolloutPath: path.resolve("target.jsonl") };
  const forkRequests: TransferTaskRequest[] = [];
  const adapter = new ConnectedDesktopTasks({ listTasks: async () => [source], listProjects: async () => [], listSources: () => [{ id: "", label: ".codex" }, { id: "work", label: ".codex-work" }] },
    () => new DesktopIpcClient(() => server, 50), undefined, undefined, undefined, { transfer: { fork: async request => { forkRequests.push(request); return target; } } });
  const result = await adapter.transferTask!({ operationId: "move", startedAt: 1, task: source, targetSourceId: "work", projectId: null });
  assert.equal(result.threadId, "target"); assert.equal(forkRequests.length, 1);
  assert.equal(server.received.length, 0);
});

test("transfer source archival verifies exact persisted state without launching the source", async () => {
  const source: DesktopTask = { ...ref, title: "Fixture", workspace: "/fixture", updatedAt: 1, rolloutPath: path.resolve("source.jsonl") };
  let tasks: DesktopTask[] = [source]; let archives = 0;
  const adapter = new ConnectedDesktopTasks({ listTasks: async () => tasks, listProjects: async () => [] },
    () => assert.fail("transfer finalization must not connect to or launch the source task"), {
      rename: async () => {}, archive: async task => { assert.equal(task.threadId, source.threadId); archives++; tasks = []; },
      markdown: async () => "", assignProject: async () => {},
      isArchived: async () => archives > 0,
    });
  await adapter.archiveTransferredSource(source);
  assert.equal(archives, 1);
});

test("App Server transfer rejects unavailable project assignment before staging or fork", async () => {
  let catalogCalls = 0;
  const transfer = new AppServerTaskTransfer({
    sourceHome: () => { catalogCalls++; throw new Error("No source lookup expected"); },
    listSources: () => { catalogCalls++; return []; },
    listTasks: async () => { catalogCalls++; return []; },
    listProjects: async () => { catalogCalls++; return []; },
  }, {
    assertProjectAssignmentAvailable: () => { throw new ActionRejectedError("Project assignment unavailable"); },
    rename: async () => {}, archive: async () => {}, markdown: async () => "", assignProject: async () => {},
  });
  await assert.rejects(transfer.fork({ operationId: "blocked-transfer", startedAt: 1, task: {
    hostId: "local", threadId: "source-thread", title: "Source", rolloutPath: path.resolve("source.jsonl"),
  }, targetSourceId: "work", projectId: "target-project" }), /Project assignment unavailable/u);
  assert.equal(catalogCalls, 0);
});

test("App Server transfer forks a fixed completed boundary into the target profile", async () => {
  const targetHome = path.resolve("fixture-target-home"); const rollout = path.join(targetHome, "sessions", "target.jsonl");
  let target: DesktopTask = { hostId: "local", threadId: "target-thread", sourceId: "work", sourceLabel: ".codex-work",
    title: "Initial prompt", workspace: path.resolve("fixture-project"), projectId: "target-project", rolloutPath: rollout, updatedAt: 2 };
  const calls: { method: string; params: IpcObject }[] = []; const metadata: string[] = [];
  let cleanups = 0;
  const transfer = new AppServerTaskTransfer({
    sourceHome: () => targetHome,
    listSources: () => [{ id: "", label: ".codex" }, { id: "work", label: ".codex-work" }],
    listTasks: async () => [target],
    listProjects: async (sourceId?: string) => { assert.equal(sourceId, "work"); return [{ id: "target-project", title: "Target", workspace: target.workspace }]; },
  } as never, {
    rename: async (_task, title) => { metadata.push(`name:${title}`); target = { ...target, title }; }, archive: async () => {}, markdown: async () => "",
    assignProject: async (_task, projectId) => { metadata.push(`project:${projectId}`); },
  }, () => ({ call: async (method: "thread/fork" | "thread/list" | "thread/turns/list", params: IpcObject) => {
    calls.push({ method, params });
    if (method === "thread/turns/list") return { data: [{ id: "completed-turn", status: "completed" }] };
    if (method === "thread/list") return { data: [] };
    return { thread: { id: target.threadId, cwd: target.workspace, path: rollout, updatedAt: 2, name: null } };
  } }), async () => ({ path: path.join(targetHome, ".vkodex-transfer-staging", "transfer-op", "source.jsonl"),
    model: "model-a", effort: "high", cwd: path.resolve("fixture-project"), cleanup: async () => { cleanups++; } }));
  const result = await transfer.fork({ operationId: "transfer-op", startedAt: 1_000, task: {
    hostId: "local", threadId: "source-thread", title: "Moved task", rolloutPath: path.resolve("source.jsonl"),
  }, targetSourceId: "work", projectId: "target-project" });
  assert.equal(result.threadId, target.threadId); assert.equal(result.sourceId, "work");
  assert.deepEqual(calls.map(call => call.method), ["thread/turns/list", "thread/fork"]);
  assert.deepEqual(calls[1]!.params, { threadId: "source-thread", path: path.join(targetHome, ".vkodex-transfer-staging", "transfer-op", "source.jsonl"),
    lastTurnId: "completed-turn", model: "model-a", cwd: path.resolve("fixture-project"), config: { model_reasoning_effort: "high" },
    threadSource: "user", excludeTurns: true, deferGoalContinuation: true });
  assert.deepEqual(metadata, ["name:Moved task", "project:target-project"]);
  assert.equal(cleanups, 1);
});

test("a definite native fork rejection clears the durable submission marker after empty reconciliation", async () => {
  const home = path.resolve("fixture-target-home");
  const markers: string[] = [];
  let cleanups = 0;
  const transfer = new AppServerTaskTransfer({
    sourceHome: () => home,
    listSources: () => [{ id: "work", label: ".codex-work" }],
    listTasks: async () => [], listProjects: async () => [],
  }, { rename: async () => {}, archive: async () => {}, markdown: async () => "", assignProject: async () => {} },
  () => ({ call: async method => method === "thread/turns/list"
    ? { data: [{ id: "boundary", status: "completed" }] }
    : Promise.reject(new ActionRejectedError("Native fork rejected the staged history.")) }),
  async () => ({ path: path.join(home, "source.jsonl"), cleanup: async () => { cleanups++; } }));
  await assert.rejects(transfer.fork({ operationId: "rejected-fork", startedAt: 1, task: {
    hostId: "local", threadId: "source", title: "Source", rolloutPath: path.resolve("source.jsonl"),
  }, targetSourceId: "work", projectId: null,
  onForkSubmitted: () => markers.push("submitted"), onForkRejected: () => markers.push("rejected") }),
  ActionRejectedError);
  assert.deepEqual(markers, ["submitted", "rejected"]);
  assert.equal(cleanups, 1);
});

test("an unresolved native fork retains its staged rollout and cannot submit a second fork", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vkodex-uncertain-fork-stage-"));
  const sourceHome = path.join(root, "source"); const targetHome = path.join(root, "target");
  const sourcePath = path.join(sourceHome, "sessions", "source.jsonl");
  await mkdir(path.dirname(sourcePath), { recursive: true }); await mkdir(targetHome);
  await writeFile(sourcePath, `${JSON.stringify({ type: "session_meta", payload: { id: "source" } })}\n`);
  const stagedPath = path.join(targetHome, ".vkodex-transfer-staging", "uncertain-op", "source.jsonl");
  let forkCalls = 0; let recycleCalls = 0; let forkSubmitted = false; const markers: string[] = [];
  const transfer = new AppServerTaskTransfer({
    sourceHome: task => task.sourceId === "work" ? sourceHome : targetHome,
    listSources: () => [{ id: "", label: ".codex" }, { id: "work", label: ".codex-work" }],
    listTasks: async () => [], listProjects: async () => [],
  }, { rename: async () => {}, archive: async () => {}, markdown: async () => "", assignProject: async () => {} },
  () => ({ call: async method => {
    if (method === "thread/turns/list") return { data: [{ id: "boundary", status: "completed" }] };
    if (method === "thread/fork") { forkCalls++; throw new UncertainActionError(); }
    throw new Error(`unexpected RPC: ${method}`);
  } }),
  (source, sourceRoot, targetRoot, operation, turn) => stageTransferRollout(source, sourceRoot, targetRoot, operation, turn,
    async directory => { recycleCalls++; await rename(directory, path.join(root, "recycled-stage")); }));
  const request: TransferTaskRequest = { operationId: "uncertain-op", startedAt: Date.now(), task: {
    hostId: "local", threadId: "source", sourceId: "work", title: "Source", rolloutPath: sourcePath,
  }, targetSourceId: "", projectId: null,
  onForkSubmitted: () => { markers.push("submitted"); forkSubmitted = true; }, onForkRejected: () => markers.push("rejected") };
  await assert.rejects(transfer.fork(request), UncertainActionError);
  assert.equal(JSON.parse(await readFile(stagedPath, "utf8")).payload.id, "source");
  assert.equal(recycleCalls, 0);
  await assert.rejects(transfer.fork({ ...request, forkSubmitted }), TransferConflictError);
  assert.equal(JSON.parse(await readFile(stagedPath, "utf8")).payload.id, "source");
  assert.equal(forkCalls, 1);
  assert.deepEqual(markers, ["submitted"]);
});

test("transfer staging materializes a paginated fork's inherited and resumed rollout prefix", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vkodex-segments-"));
  const sourceHome = path.join(root, "source"); const targetHome = path.join(root, "target");
  const sessions = path.join(sourceHome, "sessions");
  await mkdir(sessions, { recursive: true }); await mkdir(targetHome, { recursive: true });
  const record = (ordinal: number, type: string, payload: IpcObject) => JSON.stringify({ ordinal, type, payload });
  const base = path.join(sessions, "rollout-parent.jsonl");
  const resumed = path.join(sessions, "rollout-parent_resume.jsonl");
  const leaf = path.join(sessions, "rollout-child.jsonl");
  await writeFile(base, [record(0, "session_meta", { id: "parent", history_mode: "paginated" }),
    record(1, "event_msg", { type: "task_started", turn_id: "initial" }),
    record(2, "turn_context", { turn_id: "initial", model: "model-a", cwd: root }),
    record(3, "event_msg", { type: "stale_writer_record" })].join("\n") + "\n");
  await writeFile(resumed, [record(3, "session_meta", { id: "parent", history_mode: "paginated" }),
    record(4, "turn_context", { turn_id: "boundary", model: "model-b", cwd: root }),
    record(5, "event_msg", { type: "item_completed", item: { type: "AgentMessage", content: [{ type: "Text", text: "Done" }] } })].join("\n") + "\n");
  await writeFile(leaf, [record(6, "session_meta", { id: "child", forked_from_id: "parent", history_mode: "paginated" }),
    record(7, "event_msg", { type: "thread_settings_applied" })].join("\n") + "\n");
  const recycled: string[] = [];
  const staged = await stageTransferRollout(leaf, sourceHome, targetHome, "segmented", "boundary",
    async directory => { recycled.push(directory); await rename(directory, path.join(root, "recycled-stage")); });
  const rows = (await readFile(staged.path, "utf8")).trim().split("\n").map(line => JSON.parse(line) as IpcObject);
  assert.deepEqual(rows.map(row => row.ordinal), [0, 1, 2, 3, 4, 5, 6, 7]);
  assert.equal(rows[3]!.type, "session_meta"); // Replaced stale writer row.
  assert.equal((rows[5]!.payload as IpcObject).type, "agent_message");
  assert.equal(staged.model, "model-b");
  await staged.cleanup();
  assert.deepEqual(recycled, [path.join(targetHome, ".vkodex-transfer-staging", "segmented")]);
});

test("transfer staging rejects a missing inherited segment before submitting a fork", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vkodex-segments-gap-"));
  const sourceHome = path.join(root, "source"); const targetHome = path.join(root, "target");
  const sessions = path.join(sourceHome, "sessions");
  await mkdir(sessions, { recursive: true }); await mkdir(targetHome, { recursive: true });
  const leaf = path.join(sessions, "rollout-child.jsonl");
  await writeFile(leaf, `${JSON.stringify({ ordinal: 5, type: "session_meta", payload: {
    id: "child", forked_from_id: "missing", history_mode: "paginated" } })}\n`);
  const recycled: string[] = [];
  await assert.rejects(stageTransferRollout(leaf, sourceHome, targetHome, "missing-parent", "boundary",
    async directory => { recycled.push(directory); await rename(directory, path.join(root, "recycled-failed-stage")); }), TransferConflictError);
  assert.deepEqual(recycled, [path.join(targetHome, ".vkodex-transfer-staging", "missing-parent")]);
});

test("transfer staging refuses an existing operation directory without replacing its file", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vkodex-stage-existing-"));
  const sourceHome = path.join(root, "source"); const targetHome = path.join(root, "target");
  const source = path.join(sourceHome, "sessions", "rollout.jsonl");
  const directory = path.join(targetHome, ".vkodex-transfer-staging", "existing-op");
  const destination = path.join(directory, "source.jsonl");
  await mkdir(path.dirname(source), { recursive: true });
  await mkdir(directory, { recursive: true });
  await writeFile(source, `${JSON.stringify({ type: "session_meta", payload: { id: "source" } })}\n`);
  await writeFile(destination, "prior stage must survive");
  await assert.rejects(stageTransferRollout(source, sourceHome, targetHome, "existing-op", "boundary"));
  assert.equal(await readFile(destination, "utf8"), "prior stage must survive");
});

test("transfer staging preserves its directory when recycling is unconfirmed", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vkodex-stage-recycle-failed-"));
  const sourceHome = path.join(root, "source"); const targetHome = path.join(root, "target");
  const source = path.join(sourceHome, "sessions", "rollout.jsonl");
  await mkdir(path.dirname(source), { recursive: true }); await mkdir(targetHome);
  await writeFile(source, `${JSON.stringify({ type: "session_meta", payload: { id: "source" } })}\n`);
  const staged = await stageTransferRollout(source, sourceHome, targetHome, "recycle-failed", "boundary",
    async () => { throw new Error("fake recycler unavailable"); });
  await assert.rejects(staged.cleanup(), /fake recycler unavailable/u);
  assert.equal((await readFile(staged.path, "utf8")).includes("session_meta"), true);
});

test("transfer staging does not recycle a directory with an unexpected entry", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vkodex-stage-foreign-"));
  const sourceHome = path.join(root, "source"); const targetHome = path.join(root, "target");
  const source = path.join(sourceHome, "sessions", "rollout.jsonl");
  await mkdir(path.dirname(source), { recursive: true }); await mkdir(targetHome);
  await writeFile(source, `${JSON.stringify({ type: "session_meta", payload: { id: "source" } })}\n`);
  let calls = 0;
  const staged = await stageTransferRollout(source, sourceHome, targetHome, "foreign-entry", "boundary",
    async () => { calls++; });
  const foreign = path.join(path.dirname(staged.path), "foreign.txt");
  await writeFile(foreign, "keep me");
  await assert.rejects(staged.cleanup(), TransferConflictError);
  assert.equal(calls, 0);
  assert.equal(await readFile(foreign, "utf8"), "keep me");
});

test("transfer staging does not recycle a replacement operation directory", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vkodex-stage-swapped-"));
  const sourceHome = path.join(root, "source"); const targetHome = path.join(root, "target");
  const source = path.join(sourceHome, "sessions", "rollout.jsonl");
  await mkdir(path.dirname(source), { recursive: true }); await mkdir(targetHome);
  await writeFile(source, `${JSON.stringify({ type: "session_meta", payload: { id: "source" } })}\n`);
  let calls = 0;
  const staged = await stageTransferRollout(source, sourceHome, targetHome, "swapped", "boundary",
    async () => { calls++; });
  const directory = path.dirname(staged.path);
  await rename(directory, path.join(root, "original-stage"));
  await mkdir(directory);
  await writeFile(path.join(directory, "source.jsonl"), "replacement must survive");
  await assert.rejects(staged.cleanup(), TransferConflictError);
  assert.equal(calls, 0);
  assert.equal(await readFile(path.join(directory, "source.jsonl"), "utf8"), "replacement must survive");
});

test("transfer compatibility keeps Responses history and exposes paginated user and agent items to the target app", () => {
  const session = transferCompatibleRecord({ type: "session_meta", payload: { id: "source", history_mode: "paginated" } }) as IpcObject;
  assert.equal((session.payload as IpcObject).history_mode, "legacy");
  const user = transferCompatibleRecord({ type: "event_msg", payload: { type: "item_completed", item: { type: "UserMessage", client_id: "client",
    content: [{ type: "text", text: "hello", text_elements: [] }, { type: "image", image_url: "data:image/png;base64,current" },
      { type: "image", url: "data:image/png;base64,legacy" }, { type: "local_image", path: "C:\\current.png" },
      { type: "localImage", path: "C:\\legacy.png" }, { type: "audio", audio_url: "data:audio/wav;base64,current" },
      { type: "audio", url: "data:audio/wav;base64,legacy" }, { type: "local_audio", path: "C:\\current.wav" },
      { type: "localAudio", path: "C:\\legacy.wav" }] } } }) as IpcObject;
  assert.deepEqual(user.payload, { type: "user_message", client_id: "client", message: "hello",
    images: ["data:image/png;base64,current", "data:image/png;base64,legacy"],
    local_images: ["C:\\current.png", "C:\\legacy.png"],
    audio: ["data:audio/wav;base64,current", "data:audio/wav;base64,legacy"],
    local_audio: ["C:\\current.wav", "C:\\legacy.wav"], text_elements: [] });
  const agent = transferCompatibleRecord({ type: "event_msg", payload: { type: "item_completed", item: { type: "AgentMessage", phase: "final_answer",
    content: [{ type: "Text", text: "done" }] } } }) as IpcObject;
  assert.deepEqual(agent.payload, { type: "agent_message", message: "done", phase: "final_answer", memory_citation: null });
  const response = { type: "response_item", payload: { type: "message", role: "user" } };
  assert.equal(transferCompatibleRecord(response), response);
});

test("App Server transfer reconciles a lost fork response without creating a duplicate", async () => {
  const targetHome = path.resolve("fixture-target-home"); const rollout = path.join(targetHome, "sessions", "recovered.jsonl");
  let forks = 0;
  const target: DesktopTask = { hostId: "local", threadId: "recovered-thread", sourceId: "work", title: "Moved task",
    workspace: path.resolve("fixture-project"), projectId: null, rolloutPath: rollout, updatedAt: 100_001 };
  const transfer = new AppServerTaskTransfer({
    sourceHome: () => targetHome, listSources: () => [{ id: "work", label: ".codex-work" }], listTasks: async () => [target],
    resolveProject: async () => assert.fail("No project expected"),
  } as never, { rename: async () => {}, archive: async () => {}, markdown: async () => "", assignProject: async () => {} }, () => ({
    call: async (method: "thread/fork" | "thread/list" | "thread/read") => {
      if (method === "thread/fork") { forks++; throw new Error("must not fork"); }
      if (method === "thread/read") return { thread: { id: target.threadId, forkedFromId: "source-thread" } };
      return { data: [{ id: target.threadId, cwd: target.workspace, path: rollout, name: target.title,
        createdAt: 100, updatedAt: 101, forkedFromId: "source-thread" }] };
    },
  }), undefined, async () => true);
  const result = await transfer.fork({ operationId: "same-op", startedAt: 100_000, task: {
    hostId: "local", threadId: "source-thread", title: "Moved task", rolloutPath: path.resolve("source.jsonl"),
  }, targetSourceId: "work", projectId: null });
  assert.equal(result.threadId, target.threadId); assert.equal(forks, 0);
});

test("fork reconciliation never adopts a different direct ancestor with similar history", async () => {
  const home = path.resolve("fixture-target-home");
  const target: DesktopTask = { hostId: "local", threadId: "other-fork", sourceId: "work", title: "Moved task",
    workspace: path.resolve("fixture-project"), rolloutPath: path.join(home, "sessions", "candidate.jsonl"), updatedAt: 100_001 };
  let forks = 0;
  const transfer = new AppServerTaskTransfer({ sourceHome: () => home,
    listSources: () => [{ id: "work", label: "work" }], listTasks: async () => [target], listProjects: async () => [] },
  { rename: async () => assert.fail("Unrelated fork must not be renamed"), archive: async () => {}, markdown: async () => "", assignProject: async () => {} },
  () => ({ call: async method => {
    if (method === "thread/fork") { forks++; throw new Error("Unexpected duplicate fork"); }
    assert.equal(method, "thread/read");
    return { thread: { id: target.threadId, forkedFromId: "different-source" } };
  } }), undefined, async () => true);
  await assert.rejects(transfer.fork({ operationId: "lost-fork", startedAt: 100_000,
    task: { hostId: "local", threadId: "source-thread", title: target.title, rolloutPath: path.resolve("source.jsonl") },
    targetSourceId: "work", projectId: null }), /из другого источника/u);
  assert.equal(forks, 0);
});

test("a v2 transfer with an unacknowledged fork never adopts an unrelated descendant or submits another fork", async () => {
  const home = path.resolve("fixture-target");
  const transfer = new AppServerTaskTransfer({ sourceHome: () => home,
    listSources: () => [{ id: "work", label: "work" }], listTasks: async () => assert.fail("No heuristic descendant adoption"),
    listProjects: async () => [] },
  { rename: async () => assert.fail("No metadata write"), archive: async () => {}, markdown: async () => "", assignProject: async () => {} },
  () => ({ call: async () => assert.fail("No repeated fork") }));
  await assert.rejects(transfer.fork({ operationId: "unacknowledged", startedAt: 1, task: { ...ref, title: "Fixture", rolloutPath: path.join(home, "source.jsonl") },
    targetSourceId: "work", projectId: null, forkSubmitted: true,
    checkpoint: { lastTurnId: "boundary", rolloutPath: path.join(home, "source.jsonl"), size: 1, mtimeMs: 1 } }), TransferConflictError);
});

test("transfer verification rejects inferred project success when native metadata disagrees", async () => {
  const home = path.resolve("fixture-target");
  const target: DesktopTask = { ...ref, threadId: "new-thread", sourceId: "work", title: "Fixture", workspace: home, rolloutPath: path.join(home, "sessions", "target.jsonl"), projectId: null, updatedAt: 1 };
  const transfer = new AppServerTaskTransfer({ sourceHome: () => home,
    listSources: () => [{ id: "work", label: "work" }], listTasks: async () => [target], listProjects: async () => [] },
  { rename: async () => assert.fail("Verification is read-only"), archive: async () => {}, markdown: async () => "", assignProject: async () => {},
    read: async () => ({ title: "Fixture", projectId: "unexpected-native-project" }) },
  () => ({ call: async method => method === "thread/read"
    ? { thread: { id: target.threadId, forkedFromId: ref.threadId } }
    : { data: [{ id: "boundary", status: "completed" }] } }));
  await assert.rejects(transfer.verifyTarget({ operationId: "verify", startedAt: 1, task: { ...ref, title: "Fixture" }, targetSourceId: "work", projectId: null,
    checkpoint: { lastTurnId: "boundary", rolloutPath: path.join(home, "source.jsonl"), size: 1, mtimeMs: 1 } }, target), DesktopUnavailableError);
});

test("transfer verification rejects a native fork of another source before switching VK", async () => {
  const home = path.resolve("fixture-target");
  const target: DesktopTask = { ...ref, threadId: "new-thread", sourceId: "work", title: "Fixture", workspace: home,
    rolloutPath: path.join(home, "sessions", "target.jsonl"), updatedAt: 1 };
  const transfer = new AppServerTaskTransfer({ sourceHome: () => home,
    listSources: () => [{ id: "work", label: "work" }], listTasks: async () => [target], listProjects: async () => [] },
  { rename: async () => assert.fail("Verification is read-only"), archive: async () => {}, markdown: async () => "", assignProject: async () => {},
    read: async () => assert.fail("Wrong fork must fail before metadata inspection") },
  () => ({ call: async method => {
    assert.equal(method, "thread/read");
    return { thread: { id: target.threadId, forkedFromId: "unrelated-source" } };
  } }));
  await assert.rejects(transfer.verifyTarget({ operationId: "wrong-fork", startedAt: 1,
    task: { ...ref, title: "Fixture" }, targetSourceId: "work", projectId: null,
    checkpoint: { lastTurnId: "boundary", rolloutPath: path.join(home, "source.jsonl"), size: 1, mtimeMs: 1 } }, target),
  /из другого источника/u);
});

test("transfer verification accepts a paginated branch whose final inherited session is the source", async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), "vkodex-transfer-lineage-"));
  const rollout = path.join(home, "target.jsonl");
  const source = "source-leaf";
  const target: DesktopTask = { hostId: "local", threadId: "new-thread", sourceId: "work", title: "Fixture",
    workspace: home, rolloutPath: rollout, updatedAt: 1 };
  try {
    await writeFile(rollout, [
      { type: "session_meta", payload: { id: target.threadId } },
      { type: "session_meta", payload: { id: "ancestor" } },
      { type: "session_meta", payload: { id: source, forked_from_id: "ancestor" } },
    ].map(record => JSON.stringify(record)).join("\n") + "\n");
    const transfer = new AppServerTaskTransfer({ sourceHome: () => home,
      listSources: () => [{ id: "work", label: "work" }], listTasks: async () => [target], listProjects: async () => [] },
    { rename: async () => {}, archive: async () => {}, markdown: async () => "", assignProject: async () => {},
      read: async () => ({ title: target.title, projectId: null }) },
    () => ({ call: async method => method === "thread/read"
      ? { thread: { id: target.threadId, forkedFromId: "ancestor" } }
      : { data: [{ id: "boundary", status: "completed" }] } }));
    await transfer.verifyTarget({ operationId: "assembled-fork", startedAt: 1,
      task: { ...ref, threadId: source, title: target.title }, targetSourceId: "work", projectId: null,
      checkpoint: { lastTurnId: "boundary", rolloutPath: rollout, size: 1, mtimeMs: 1 } }, target);
  } finally { await rm(home, { recursive: true, force: true }); }
});

test("transfer verification falls back to exact persisted messages when native projections differ", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vkodex-transfer-rollout-digest-"));
  const sourceHome = path.join(root, "source"); const targetHome = path.join(root, "target");
  const sourcePath = path.join(sourceHome, "source.jsonl"); const targetPath = path.join(targetHome, "target.jsonl");
  await mkdir(sourceHome); await mkdir(targetHome);
  const records = (id: string, message: string, clientId?: string, mode?: string) => [
    { type: "session_meta", payload: { id, ...(mode ? { history_mode: mode } : {}) } },
    { type: "turn_context", payload: { turn_id: "boundary" } },
    { type: "event_msg", payload: { type: "user_message", message: "Prompt", ...(clientId ? { client_id: clientId } : {}) } },
    { type: "event_msg", payload: { type: "agent_message", message, phase: "final_answer" } },
    { type: "event_msg", payload: { type: "task_complete" } },
  ].map(record => JSON.stringify(record)).join("\n") + "\n";
  try {
    await writeFile(sourcePath, records("source-thread", "Answer", "original-client"));
    await writeFile(targetPath, records("target-thread", "Answer"));
    const target: DesktopTask = { hostId: "local", threadId: "target-thread", sourceId: "target", title: "Fixture",
      workspace: root, rolloutPath: targetPath, updatedAt: 1 };
    let fullReads = 0;
    const transfer = new AppServerTaskTransfer({ sourceHome: task => task.sourceId === "target" ? targetHome : sourceHome,
      listSources: () => [{ id: "target", label: "target" }], listTasks: async () => [target], listProjects: async () => [] },
    { rename: async () => {}, archive: async () => {}, markdown: async () => "", assignProject: async () => {},
      read: async () => ({ title: target.title, projectId: null }) },
    () => ({ call: async (method, params) => method === "thread/read"
      ? { thread: { id: target.threadId, forkedFromId: "source-thread" } }
      : params.itemsView === "summary" ? { data: [{ id: "boundary", status: "completed" }] }
        : (fullReads++, { data: [{ id: "boundary", status: "completed", items: [{ type: "agentMessage", text: "Native projection differs", phase: "final_answer" }] }], nextCursor: null }) }));
    const request: TransferTaskRequest = { operationId: "rollout-digest", startedAt: 1,
      task: { hostId: "local", threadId: "source-thread", sourceId: "source", title: target.title, rolloutPath: sourcePath },
      targetSourceId: "target", projectId: null,
      checkpoint: { lastTurnId: "boundary", rolloutPath: sourcePath, size: 1, mtimeMs: 1, semanticDigest: "different-native-digest", semanticDigestVersion: 3 } };
    await transfer.verifyTarget(request, target);
    await writeFile(targetPath, records("target-thread", "Changed answer"));
    await assert.rejects(transfer.verifyTarget(request, target), /Переносимая переписка копии не совпадает/u);
    await writeFile(sourcePath, records("source-thread", "Answer", "original-client", "paginated"));
    await writeFile(targetPath, records("target-thread", "Answer", undefined, "legacy"));
    const previousReads = fullReads;
    await transfer.verifyTarget(request, target);
    assert.equal(fullReads, previousReads, "cross-mode verification should not rebuild a large native projection");
    await writeFile(targetPath, records("target-thread", "Answer", undefined, "legacy") + [
      { type: "turn_context", payload: { turn_id: "newer-turn" } },
      { type: "event_msg", payload: { type: "user_message", message: "Continued after the copy" } },
      { type: "event_msg", payload: { type: "agent_message", message: "Still running", phase: "commentary" } },
    ].map(record => JSON.stringify(record)).join("\n") + "\n");
    await transfer.verifyTarget(request, target);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("transfer verification accepts matching lineage and older clients without lineage", async () => {
  const home = path.resolve("fixture-target");
  const target: DesktopTask = { ...ref, threadId: "new-thread", sourceId: "work", title: "Fixture", workspace: home,
    rolloutPath: path.join(home, "sessions", "target.jsonl"), updatedAt: 1 };
  for (const lineage of [ref.threadId, undefined]) {
    const transfer = new AppServerTaskTransfer({ sourceHome: () => home,
      listSources: () => [{ id: "work", label: "work" }], listTasks: async () => [target], listProjects: async () => [] },
    { rename: async () => assert.fail("Verification is read-only"), archive: async () => {}, markdown: async () => "", assignProject: async () => {},
      read: async () => ({ title: target.title, projectId: null }) },
    () => ({ call: async method => method === "thread/read"
      ? { thread: { id: target.threadId, ...(lineage ? { forkedFromId: lineage } : {}) } }
      : { data: [{ id: "boundary", status: "completed" }] } }));
    await transfer.verifyTarget({ operationId: "confirmed-fork", startedAt: 1,
      task: { ...ref, title: target.title }, targetSourceId: "work", projectId: null,
      checkpoint: { lastTurnId: "boundary", rolloutPath: path.join(home, "source.jsonl"), size: 1, mtimeMs: 1 } }, target);
  }
});

test("a projectless transfer accepts catalog project inference from its workspace", async () => {
  const targetHome = path.resolve("fixture-target-home"); const rollout = path.join(targetHome, "sessions", "inferred.jsonl");
  const target: DesktopTask = { hostId: "local", threadId: "inferred-thread", sourceId: "work", sourceLabel: ".codex-work",
    title: "Moved task", workspace: path.resolve("fixture-project"), projectId: "inferred-project", rolloutPath: rollout, updatedAt: 100_001 };
  let projectWrites = 0;
  const transfer = new AppServerTaskTransfer({
    sourceHome: () => targetHome, listSources: () => [{ id: "work", label: ".codex-work" }], listTasks: async () => [target],
    resolveProject: async () => assert.fail("No explicit project expected"),
  } as never, {
    rename: async () => {}, archive: async () => {}, markdown: async () => "", assignProject: async () => { projectWrites++; },
  }, () => ({ call: async method => method === "thread/read"
    ? { thread: { id: target.threadId, forkedFromId: "source-thread" } }
    : assert.fail("Existing copy must not be forked again") }), undefined, async () => true);
  const result = await transfer.fork({ operationId: "projectless-inferred", startedAt: 100_000, existingTarget: target,
    task: { hostId: "local", threadId: "source-thread", title: target.title, rolloutPath: path.resolve("source.jsonl") },
    targetSourceId: "work", projectId: null });
  assert.equal(result.projectId, "inferred-project");
  assert.equal(projectWrites, 0);
});

test("a saved target with wrong native ancestor is rejected before metadata writes", async () => {
  const home = path.resolve("fixture-target-home");
  const target: DesktopTask = { hostId: "local", threadId: "saved-copy", sourceId: "work", title: "Wrong name",
    workspace: home, rolloutPath: path.join(home, "sessions", "target.jsonl"), updatedAt: 1 };
  const transfer = new AppServerTaskTransfer({ sourceHome: () => home,
    listSources: () => [{ id: "work", label: ".codex-work" }], listTasks: async () => [target], listProjects: async () => [] },
  { rename: async () => assert.fail("Wrong fork must not be renamed"), archive: async () => {}, markdown: async () => "",
    assignProject: async () => assert.fail("Wrong fork must not be assigned") },
  () => ({ call: async method => {
    assert.equal(method, "thread/read");
    return { thread: { id: target.threadId, forkedFromId: "unrelated" } };
  } }), undefined, async () => true);
  await assert.rejects(transfer.fork({ operationId: "saved-wrong-fork", startedAt: 1, existingTarget: target,
    task: { hostId: "local", threadId: "source", title: "Correct name", rolloutPath: path.resolve("source.jsonl") },
    targetSourceId: "work", projectId: null }), /из другого источника/u);
});

test("a fork identity survives rejected project metadata and retry prepares that same target", async () => {
  const home = path.resolve("fixture-target-home"); const visibleProject = JSON.stringify(["work", "native-project"]);
  let target: DesktopTask | undefined; let saved: DesktopTask | undefined; let forks = 0; let rejectProject = true;
  const transfer = new AppServerTaskTransfer({
    sourceHome: () => home, listSources: () => [{ id: "work", label: ".codex-work" }],
    listTasks: async () => target ? [target] : [], listProjects: async () => [],
    resolveProject: async id => {
      assert.equal(id, "legacy-project");
      return { project: { id: visibleProject, title: "Project", workspace: home }, rawProjectId: "native-project", sourceHome: home, sourceId: "work", sourceLabel: ".codex-work" };
    },
  }, {
    rename: async (_task, title) => { target = { ...target!, title }; }, archive: async () => {}, markdown: async () => "",
    assignProject: async (_task, projectId) => {
      assert.equal(saved?.threadId, "one-fork"); assert.equal(projectId, "native-project");
      if (rejectProject) throw new ActionRejectedError("fixture metadata rejection");
      target = { ...target!, projectId: visibleProject };
    },
  }, () => ({ call: async method => {
    if (method === "thread/turns/list") return { data: [{ id: "terminal", status: "failed" }] };
    if (method === "thread/read") return { thread: { id: "one-fork", forkedFromId: ref.threadId } };
    assert.equal(method, "thread/fork"); forks++;
    target = { hostId: "local", threadId: "one-fork", sourceId: "work", title: "Initial", workspace: home, rolloutPath: path.join(home, "sessions", "target.jsonl"), projectId: null, updatedAt: 100_000 };
    return { thread: { id: target.threadId, cwd: home, path: target.rolloutPath } };
  } }), async () => ({ path: path.join(home, "staged.jsonl"), cleanup: async () => {} }), async () => true);
  const request: TransferTaskRequest = { operationId: "same-operation", startedAt: 100_000, task: { ...ref, title: "Preserved title", rolloutPath: path.resolve("source.jsonl") },
    targetSourceId: "work", projectId: "legacy-project", onForkCreated: task => { saved = task; } };
  await assert.rejects(transfer.fork(request), /metadata rejection/u);
  assert.equal(forks, 1); assert.equal(saved!.threadId, "one-fork");
  assert.equal(target!.title, request.task.title, "A rejected project assignment must not leave the fork with its initial prompt as title");
  rejectProject = false;
  const result = await transfer.fork({ ...request, existingTarget: saved! });
  assert.equal(forks, 1); assert.equal(result.threadId, "one-fork");
  assert.equal(result.title, request.task.title); assert.equal(result.projectId, visibleProject);
});

test("transfer does not confirm a project from an acknowledged database write alone", async () => {
  const home = path.resolve("fixture-target-home");
  const target: DesktopTask = { ...ref, threadId: "saved-copy", sourceId: "work", sourceLabel: ".codex-work", title: "Preserved title",
    workspace: home, rolloutPath: path.join(home, "sessions", "target.jsonl"), projectId: null, updatedAt: 1 };
  let writes = 0; let saved: DesktopTask | undefined;
  const transfer = new AppServerTaskTransfer({
    sourceHome: () => home, listSources: () => [{ id: "work", label: ".codex-work" }], listTasks: async () => [target],
    listProjects: async () => [{ id: "target-project", title: "Project", workspace: home }],
  }, {
    rename: async () => {}, archive: async () => assert.fail("Unconfirmed project must not archive the source"), markdown: async () => "",
    assignProject: async () => { writes++; },
  }, () => ({ call: async method => method === "thread/read"
    ? { thread: { id: target.threadId, forkedFromId: ref.threadId } }
    : assert.fail("Existing copy must not be forked again") }),
  async () => assert.fail("Existing copy must not be staged again"), async () => true);
  await assert.rejects(transfer.fork({ operationId: "same-operation", startedAt: 1, existingTarget: target,
    task: { ...ref, title: target.title, rolloutPath: path.resolve("source.jsonl") }, targetSourceId: "work", projectId: "target-project",
    onForkCreated: task => { saved = task; } }),
  error => error instanceof UncertainActionError && /назначение в приложении не подтверждено/u.test(error.message));
  assert.equal(writes, 1); assert.equal(saved?.threadId, target.threadId);
});

function fixedCreator(created: DesktopTask, create: () => void = () => {}): DesktopTaskCreator {
  return {
    createTask: async () => { create(); return created; }, interrupt: async () => false,
    details: () => null, isActive: () => false, onUpdate: () => () => {},
  };
}

test("new task creation is delegated once to the atomic creator", async () => {
  const created: DesktopTask = { ...ref, title: "Created", workspace: "/fixture", projectId: null, rolloutPath: "/codex/sessions/created.jsonl", updatedAt: 1 };
  const server = new Server(); let creations = 0;
  const adapter = new ConnectedDesktopTasks({ listTasks: async () => [created], listProjects: async () => [] },
    () => new DesktopIpcClient(() => server, 100), undefined, undefined, undefined, { creator: fixedCreator(created, () => { creations++; }) });
  const task = await adapter.createTask({ operationId: "initial-op", projectId: null, workspace: "/fixture", title: "Created", prompt: "Initial prompt", model: "model-a", effort: "high", environment: "local" });
  assert.equal(task.threadId, ref.threadId); assert.equal(creations, 1);
  assert.equal(server.received.some(message => message.method === "thread-follower-start-turn"), false);
});

test("an active first turn opens its configured client without waiting for impossible follower ownership", async () => {
  const created: DesktopTask = { ...ref, title: "Created", workspace: "/fixture", projectId: null, rolloutPath: "/codex/sessions/created.jsonl", updatedAt: 1 };
  const server = new Server(); let opens = 0;
  const creator = fixedCreator(created); creator.isActive = () => true;
  const adapter = new ConnectedDesktopTasks({ listTasks: async () => [created], listProjects: async () => [] },
    () => new DesktopIpcClient(() => server, 50), undefined, undefined, undefined, {
      creator, launcher: { open: async task => { assert.equal(task.threadId, created.threadId); opens++; } },
    });
  await adapter.ensureOpen(created);
  assert.equal(opens, 1); assert.equal(server.received.length, 0);
});

test("a rejected creation is not retried or replaced with a follower turn", async () => {
  const server = new Server(); const created: DesktopTask = { ...ref, title: "Created", workspace: "/fixture", projectId: null, updatedAt: 1 };
  let creations = 0;
  const creator = fixedCreator(created, () => { creations++; });
  creator.createTask = async () => { creations++; throw new ActionRejectedError("bad workspace"); };
  const adapter = new ConnectedDesktopTasks({ listTasks: async () => [created], listProjects: async () => [] },
    () => new DesktopIpcClient(() => server, 50), undefined, undefined, undefined, { creator });
  await assert.rejects(adapter.createTask({ operationId: "initial-op", projectId: null, workspace: "/fixture", title: "Created", prompt: "Initial", environment: "local" }), ActionRejectedError);
  assert.equal(creations, 1); assert.equal(server.received.some(message => message.method === "thread-follower-start-turn"), false);
});

test("a generic desktop discovery rejection never launches a client or starts a substitute turn", async () => {
  const server = new Server(); server.rejectDiscovery = true;
  server.discoveryError = "private backend error";
  const task = { ...ref, title: "New projectless task", workspace: "/fixture", updatedAt: 1 };
  let opens = 0;
  const adapter = new ConnectedDesktopTasks({ listTasks: async () => [task], listProjects: async () => [] },
    () => new DesktopIpcClient(() => server, 100), undefined, undefined, undefined,
    { launcher: { open: async () => { opens++; } } });
  await assert.rejects(adapter.submitWithReceipt({ operationId: "unloaded-operation", task, text: "Continue safely" }), DesktopRequestRejectedError);
  assert.equal(server.received.some(message => message.method === "thread-follower-start-turn" || message.method === "thread-follower-steer-turn"), false);
  assert.equal(opens, 0);
});

test("fresh input reopens a task after desktop restart, then reuses its live owner", async () => {
  const task = { ...ref, title: "Existing task", workspace: "/fixture", updatedAt: 1, rolloutPath: "/fixture/sessions/task.jsonl" };
  const servers: Server[] = [];
  let loaded = true;
  let opens = 0;
  let accessChecks = 0;
  const adapter = new ConnectedDesktopTasks({ listTasks: async () => [task], listProjects: async () => [] }, () => {
    const server = new Server(); servers.push(server);
    server.rejectDiscovery = !loaded;
    server.dataState = { ...state([], "completed"), rolloutPath: task.rolloutPath, resumeState: "resumed" };
    return new DesktopIpcClient(() => server, 100);
  }, undefined, undefined, undefined, { launcher: { open: async opened => {
    assert.deepEqual(opened, task); assert.ok(accessChecks > 0); loaded = true; opens++;
  } } });
  const submit = (operationId: string) => adapter.submitWithReceipt({ operationId, task, text: "Continue", beforeSend: async () => { accessChecks++; } });
  await submit("before-restart");
  assert.equal(opens, 0);
  loaded = false; accessChecks = 0;
  assert.deepEqual(await submit("after-restart"), { mode: "start", turnId: "next-turn" });
  assert.equal(opens, 1);
  await submit("already-connected");
  assert.equal(opens, 1);
  const writes = servers.flatMap(server => server.received).filter(message => message.method === "thread-follower-start-turn");
  assert.equal(writes.length, 3);
  assert.deepEqual(writes.map(message => ((message.params as IpcObject).turnStart as IpcObject).request).map(request => (request as IpcObject).clientUserMessageId), ["before-restart", "after-restart", "already-connected"]);
});

test("reopening cannot send input to a different rollout or bypass a cancelled binding", async () => {
  const task = { ...ref, title: "Existing task", workspace: "/fixture", updatedAt: 1, rolloutPath: "/selected/sessions/task.jsonl" };
  for (const cancelled of [false, true]) {
    const servers: Server[] = [];
    let opened = false;
    const adapter = new ConnectedDesktopTasks({ listTasks: async () => [task], listProjects: async () => [] }, () => {
      const server = new Server(); servers.push(server); server.rejectDiscovery = !opened;
      server.dataState = { ...state([], "completed"), rolloutPath: "/other/sessions/task.jsonl" };
      return new DesktopIpcClient(() => server, 100);
    }, undefined, undefined, undefined, { launcher: { open: async () => { opened = true; } } });
    await assert.rejects(adapter.submitWithReceipt({ operationId: "blocked", task, text: "Continue", beforeSend: async () => {
      if (cancelled) throw new ActionRejectedError("binding cancelled");
    } }), cancelled ? /binding cancelled/ : /другой копии/);
    assert.equal(opened, !cancelled);
    assert.equal(servers.flatMap(server => server.received).some(message => message.method === "thread-follower-start-turn"), false);
  }
});

test("read-only task operations never invoke the configured launcher", async () => {
  const server = new Server(); server.rejectDiscovery = true;
  const task = { ...ref, title: "Unloaded", workspace: "/fixture", updatedAt: 1 };
  let opens = 0;
  const adapter = new ConnectedDesktopTasks({ listTasks: async () => [task], listProjects: async () => [] },
    () => new DesktopIpcClient(() => server, 100), undefined, undefined, undefined,
    { launcher: { open: async () => { opens++; } } });
  await assert.rejects(adapter.inspectTask(task), TaskNotOpenError);
  assert.equal(opens, 0);
});

test("native observation recovery opens only after an exact missing-owner discovery, without following or writing", async () => {
  for (const scenario of ["missing", "found", "malformed", "rejected", "disconnect", "budget-exhausted"] as const) {
    const server = new Server();
    server.rejectDiscovery = scenario === "missing" || scenario === "rejected" || scenario === "budget-exhausted";
    if (scenario === "rejected") server.discoveryError = "private backend error";
    if (scenario === "malformed") server.ownerId = "";
    if (scenario === "disconnect") server.onDiscovery = () => server.destroy();
    const task = { ...ref, title: "Existing", workspace: "/fixture", updatedAt: 1 };
    let opens = 0, guards = 0;
    const adapter = new ConnectedDesktopTasks({ listTasks: async () => [task], listProjects: async () => [] },
      () => new DesktopIpcClient(() => server, 100), undefined, undefined, undefined,
      { launcher: { canOpenNativeObservation: () => true, open: async () => { opens++; } } });
    const result = await adapter.openNativeObservation(task, () => { guards++; }, () => scenario !== "budget-exhausted");
    assert.equal(result, scenario === "missing" ? "opened" : scenario === "found" ? "owner-present" : scenario === "budget-exhausted" ? "activation-unconfirmed" : "discovery-unavailable", scenario);
    assert.equal(opens, scenario === "missing" ? 1 : 0, scenario);
    assert.ok(guards >= 3);
    assert.deepEqual(server.received.filter(message => message.type === "request").map(message => message.method),
      ["initialize", "thread-owner-discovery"]);
    assert.equal(server.received.some(message => message.method === "thread-stream-following-changed"), false);
  }
});

test("native observation recovery cancels after scope change and refuses unqualified launchers before IPC", async () => {
  const task = { ...ref, title: "Existing", workspace: "/fixture", updatedAt: 1 };
  let clients = 0, opens = 0;
  const make = (qualified: boolean, listed = [task]) => new ConnectedDesktopTasks(
    { listTasks: async () => listed, listProjects: async () => [] },
    () => {
      clients++;
      const server = new Server(); server.rejectDiscovery = true;
      server.onDiscovery = () => { invalid = true; };
      return new DesktopIpcClient(() => server, 100);
    }, undefined, undefined, undefined, { launcher: {
      canOpenNativeObservation: () => qualified, open: async () => { opens++; },
    } });
  let invalid = false;
  const assertCurrent = () => { if (invalid) throw new ActionRejectedError("Scope changed"); };
  assert.equal(await make(false).openNativeObservation(task, assertCurrent), "unsupported");
  assert.equal(await make(true, []).openNativeObservation(task, assertCurrent), "unsupported");
  assert.equal(clients, 0);
  await assert.rejects(make(true).openNativeObservation(task, assertCurrent), ActionRejectedError);
  assert.equal(opens, 0);
});

test("native observation recovery rejects a changed catalog home and a missing-client handshake error", async () => {
  const task = { ...ref, title: "Existing", workspace: "/fixture", updatedAt: 1,
    rolloutPath: path.resolve("fixture-primary/sessions/task.jsonl") };
  let opens = 0, clients = 0;
  class MissingHandshakeClient extends DesktopIpcClient {
    override async connect(): Promise<void> { throw new DesktopRequestRejectedError("no-client-found"); }
  }
  let listed = { ...task, rolloutPath: path.resolve("fixture-secondary/sessions/task.jsonl") };
  const adapter = new ConnectedDesktopTasks({ listTasks: async () => [listed], listProjects: async () => [] },
    () => { clients++; return new MissingHandshakeClient(); }, undefined, undefined, undefined,
    { launcher: { canOpenNativeObservation: () => true, open: async () => { opens++; } } });
  assert.equal(await adapter.openNativeObservation(task, () => {}), "unsupported");
  assert.equal(clients, 0);
  listed = task;
  assert.equal(await adapter.openNativeObservation(task, () => {}), "discovery-unavailable");
  assert.equal(clients, 1);
  assert.equal(opens, 0);
});

test("native observation recovery rechecks the catalog after the missing-owner probe", async () => {
  const task = { ...ref, title: "Existing", workspace: "/fixture", updatedAt: 1,
    rolloutPath: path.resolve("fixture-primary/sessions/task.jsonl") };
  let listed = task, opens = 0;
  const server = new Server(); server.rejectDiscovery = true;
  server.onDiscovery = () => { listed = { ...task, rolloutPath: path.resolve("fixture-other/sessions/task.jsonl") }; };
  const adapter = new ConnectedDesktopTasks({ listTasks: async () => [listed], listProjects: async () => [] },
    () => new DesktopIpcClient(() => server, 100), undefined, undefined, undefined,
    { launcher: { canOpenNativeObservation: () => true, open: async () => { opens++; } } });
  assert.equal(await adapter.openNativeObservation(task, () => {}), "unsupported");
  assert.equal(opens, 0);
});

test("the Desktop owner must still show the exact interruption before a restart write", async () => {
  for (const [status, id] of [["interrupted", "later"], ["inProgress", "fixture-turn"], ["completed", "fixture-turn"], ["interrupted", "fixture-turn"]] as const) {
    const server = new Server(); server.dataState = state([], status);
    const task = { ...ref, title: "Fixture", workspace: "/fixture", updatedAt: 1 };
    const adapter = new ConnectedDesktopTasks({ listTasks: async () => [task], listProjects: async () => [] }, () => new DesktopIpcClient(() => server, 50));
    const submit = adapter.submitWithReceipt({ operationId: "restore", task: ref, text: "Continue", restartTurnId: id });
    const expected = status === "interrupted" && id === "fixture-turn";
    if (expected) assert.deepEqual(await submit, { mode: "start", turnId: "next-turn" });
    else await assert.rejects(submit, ActionRejectedError);
    assert.deepEqual(server.received.filter(m => m.method === "thread-follower-steer-turn" || m.method === "thread-follower-start-turn")
      .map(m => m.method), expected ? ["thread-follower-start-turn"] : []);
  }
});

test("an idle or unloaded task starts the next turn through its owner with inherited settings", async () => {
  for (const [status, runtimeStatus] of [["completed", "idle"], ["interrupted", "idle"], ["failed", "idle"], ["completed", "notLoaded"]] as const) {
    const server = new Server(); server.dataState = { ...state([], status), resumeState: "resumed", threadRuntimeStatus: { type: runtimeStatus } };
    const task = { ...ref, title: "Fixture", workspace: "/fixture", updatedAt: 1 };
    const adapter = new ConnectedDesktopTasks({ listTasks: async () => [task], listProjects: async () => [] }, () => new DesktopIpcClient(() => server, 50));
    await adapter.submit({ operationId: "message", task: ref, text: "Continue" });
    const request = server.received.find(message => message.method === "thread-follower-start-turn")!;
    assert.equal(adapter.capabilities.startTurn, true);
    assert.equal(adapter.capabilities.createTask, false);
    assert.equal(request.version, 2);
    assert.equal(request.targetClientId, "owner");
    assert.deepEqual(request.params, {
      conversationId: ref.threadId,
      turnStart: {
        request: { threadId: ref.threadId, clientUserMessageId: "message", input: [{ type: "text", text: withVkResponseFormat("Continue"), text_elements: [] }] },
        context: { inheritThreadSettings: true },
      },
    });
    assert.equal(server.received.some(message => message.method === "thread-follower-steer-turn" || message.method === "thread/start" || message.method === "thread/resume"), false);
    assert.ok(server.destroyed);
  }
});

test("submission waits for a large task's delayed initial desktop snapshot", async () => {
  const server = new Server();
  server.dataState = { ...state([], "completed"), resumeState: "resumed", threadRuntimeStatus: { type: "systemError" } };
  server.onFollow = () => setTimeout(() => server.snapshot(), 2_100);
  const task = { ...ref, title: "Large task", workspace: "/fixture", updatedAt: 1 };
  const adapter = new ConnectedDesktopTasks({ listTasks: async () => [task], listProjects: async () => [] },
    () => new DesktopIpcClient(() => server, 100));
  await adapter.submit({ operationId: "after-large-snapshot", task, text: "Continue" });
  assert.equal(server.received.filter(message => message.method === "thread-follower-start-turn").length, 1);
});

test("submission waits for a transient active snapshot to settle before starting the next turn", async () => {
  const server = new Server();
  server.dataState = { ...state([], "completed"), resumeState: "resumed", threadRuntimeStatus: { type: "active" } };
  server.onFollow = () => {
    server.snapshot();
    setTimeout(() => {
      server.dataState = { ...state([], "completed"), resumeState: "resumed", threadRuntimeStatus: { type: "idle" } };
      server.snapshot();
    }, 20);
  };
  const task = { ...ref, title: "Fixture", workspace: "/fixture", updatedAt: 1 };
  const adapter = new ConnectedDesktopTasks({ listTasks: async () => [task], listProjects: async () => [] },
    () => new DesktopIpcClient(() => server, 100), undefined, undefined, undefined, { stateSettleMs: 200 });
  await adapter.submit({ operationId: "message", task: ref, text: "Continue" });
  assert.equal(server.received.filter(message => message.method === "thread-follower-start-turn").length, 1);
  assert.equal(server.received.some(message => message.method === "thread-follower-steer-turn"), false);
});

test("a legacy submission honors the returned gate on the final access check", async () => {
  const server = new Server();
  server.dataState = state([], "completed");
  const task = { ...ref, title: "Fixture", workspace: "/fixture", updatedAt: 1 };
  const adapter = new ConnectedDesktopTasks({ listTasks: async () => [task], listProjects: async () => [] },
    () => new DesktopIpcClient(() => server, 100));
  let checks = 0;
  await assert.rejects(adapter.submitWithReceipt({ task, operationId: "stale", text: "test", beforeSend: async () => {
    const attempt = ++checks;
    return () => { if (attempt === 2) throw new ActionRejectedError("stale at dispatch"); };
  } }), /stale at dispatch/u);
  assert.equal(checks, 2);
  assert.equal(server.received.some(m => m.method === "thread-follower-start-turn" || m.method === "thread-follower-steer-turn"), false);
});

test("submission waits for resynchronization between access checks and sends only from the fresh state", async () => {
  const server = new Server(); server.dataState = state([], "completed");
  let follows = 0; let checks = 0;
  server.onFollow = () => {
    if (++follows === 1) server.snapshot();
    else setTimeout(() => { server.dataState = state([], "inProgress"); server.snapshot(); }, 25);
  };
  const task = { ...ref, title: "Fixture", workspace: "/fixture", updatedAt: 1 };
  const adapter = new ConnectedDesktopTasks({ listTasks: async () => [task], listProjects: async () => [] },
    () => new DesktopIpcClient(() => server, 100));
  const receipt = await adapter.submitWithReceipt({ operationId: "resync-message", task, text: "Continue", beforeSend: async () => {
    if (++checks !== 2) return;
    for (const revision of [901, 902]) server.send({ type: "broadcast", method: "thread-stream-state-changed", version: 11, sourceClientId: "owner", targetClientIds: ["bridge-client"],
      params: { hostId: ref.hostId, conversationId: ref.threadId, change: { type: "patches", baseRevision: revision - 1, revision, patches: [] } } });
    await new Promise(resolve => setTimeout(resolve, 1));
  } });
  assert.deepEqual(receipt, { mode: "steer", turnId: "fixture-turn" });
  assert.equal(follows, 2);
  assert.equal(server.received.filter(message => message.method === "thread-follower-start-turn").length, 0);
  assert.equal(server.received.filter(message => message.method === "thread-follower-steer-turn").length, 1);
});

test("a connection lost before writing is reattached once without reopening the application", async () => {
  const servers: Server[] = []; let checks = 0; let opens = 0;
  const task = { ...ref, title: "Fixture", workspace: "/fixture", updatedAt: 1 };
  const adapter = new ConnectedDesktopTasks({ listTasks: async () => [task], listProjects: async () => [] }, () => {
    const server = new Server(); server.dataState = state([], "completed"); servers.push(server);
    return new DesktopIpcClient(() => server, 100);
  }, undefined, undefined, undefined, { launcher: { open: async () => { opens++; } } });
  const receipt = await adapter.submitWithReceipt({ operationId: "connection-loss", task, text: "Continue", beforeSend: async () => {
    if (++checks !== 2) return;
    servers[0]!.destroy();
    await new Promise<void>(resolve => setImmediate(resolve));
  } });
  assert.deepEqual(receipt, { mode: "start", turnId: "next-turn" });
  assert.equal(servers.length, 2); assert.equal(opens, 0);
  assert.equal(servers[0]!.received.some(message => message.method === "thread-follower-start-turn"), false);
  assert.equal(servers[1]!.received.filter(message => message.method === "thread-follower-start-turn").length, 1);
});

test("pre-send retries are bounded and protocol failures retain their cause", async () => {
  for (const protocolFailure of [false, true]) {
    const servers: Server[] = []; let checks = 0; let opens = 0;
    const task = { ...ref, title: "Fixture", workspace: "/fixture", updatedAt: 1 };
    const adapter = new ConnectedDesktopTasks({ listTasks: async () => [task], listProjects: async () => [] }, () => {
      const server = new Server(); server.dataState = state([], "completed"); servers.push(server);
      return new DesktopIpcClient(() => server, 100);
    }, undefined, undefined, undefined, { launcher: { open: async () => { opens++; } } });
    await assert.rejects(adapter.submitWithReceipt({ operationId: "failure", task, text: "Continue", beforeSend: async () => {
      if (++checks % 2 !== 0) return;
      if (protocolFailure) servers.at(-1)!.snapshot(10);
      else servers.at(-1)!.destroy();
      await new Promise<void>(resolve => setImmediate(resolve));
    } }), protocolFailure ? /Версия событий/ : DesktopUnavailableError);
    assert.equal(servers.length, protocolFailure ? 1 : 2);
    assert.equal(opens, 0);
    assert.equal(servers.flatMap(server => server.received).some(message => message.method === "thread-follower-start-turn"), false);
  }
});

test("editing with Companion v1 and no Desktop owner never emulates an edit with another start", async () => {
  const task = { ...ref, threadId: randomUUID(), title: "Test", workspace: os.tmpdir(), updatedAt: 1 };
  const methods: string[] = [];
  const routes = new CompanionRoutes([{ protocol: 1, home: os.tmpdir(), client: "Codex Desktop",
    port: 18889, token: randomBytes(32).toString("base64url"), threads: [task.threadId] }], [{ id: "", home: os.tmpdir() }], () => ({
    async start() { assert.fail("unexpected connection"); },
    async request(method) {
      methods.push(method);
      if (method === "thread/resume")
        return { thread: { id: task.threadId, status: { type: "idle" } }, initialTurnsPage: { data: [] } };
      assert.equal(method, "turn/start");
      return { turn: { id: "original" } };
    },
    onNotification: () => () => {}, onServerRequest() {}, async close() {},
  }));
  try {
    let lookups = 0;
    const adapter = new ConnectedDesktopTasks({ listTasks: async () => [task], listProjects: async () => [] },
      () => { lookups++; throw new TaskNotOpenError(); }, undefined, undefined, undefined, { companions: routes });
    const initial = { task, operationId: "vk-operation", text: "Old" };
    assert.deepEqual(await adapter.submitWithReceipt(initial), { mode: "start", turnId: "original" });
    assert.equal(lookups, 0);
    await assert.rejects(adapter.editLastUserTurn({ ...initial, expectedOperationId: initial.operationId,
      expectedTurnId: "original", text: "New" }), TaskNotOpenError);
    assert.equal(lookups, 1);
    assert.deepEqual(methods, ["thread/resume", "turn/start"]);
  } finally { await routes.close(); }
});

test("editing the last standalone VK turn uses the desktop owner and returns the replacement identity", async () => {
  const server = new Server();
  server.dataState = { id: ref.threadId, hostId: ref.hostId, resumeState: "resumed", threadRuntimeStatus: { type: "idle" }, turns: [{
    turnId: "fixture-turn", turnStartedAtMs: 100, status: "completed",
    params: { clientUserMessageId: "vk-operation", input: [{ type: "text", text: "Old request" }] },
    items: [{ type: "userMessage", id: "user", clientId: "vk-operation", content: [{ type: "text", text: "Old request" }] }],
  }] };
  const task = { ...ref, title: "Fixture", workspace: "/fixture", updatedAt: 1 };
  const adapter = new ConnectedDesktopTasks({ listTasks: async () => [task], listProjects: async () => [] }, () => new DesktopIpcClient(() => server, 100));
  const result = await adapter.editLastUserTurn({ task: ref, operationId: "vk-operation", expectedOperationId: "vk-operation", expectedTurnId: "fixture-turn", text: "Corrected request" });
  const request = server.received.find(message => message.method === "thread-follower-edit-last-user-turn")!;
  assert.equal(request.version, 1); assert.equal(request.targetClientId, "owner");
  assert.deepEqual(request.params, { conversationId: ref.threadId, turnId: "fixture-turn", message: withVkResponseFormat("Corrected request") });
  assert.deepEqual(result, { turnId: "replacement-turn", operationId: "replacement-operation" });
});

test("editing cannot adopt a manual turn, appended duplicate or different history as a replacement", async () => {
  for (const shape of ["manual", "append", "history", "steered", "no-id", "old-id", "mismatched-item"]) {
    const server = new Server();
    const prefix = { turnId: "before", turnStartedAtMs: 1, status: "completed", items: [] };
    const target = { turnId: "fixture-turn", turnStartedAtMs: 100, status: "completed",
      params: { clientUserMessageId: "vk-operation", input: [{ type: "text", text: "Old" }] }, items: [] };
    server.dataState = { id: ref.threadId, hostId: ref.hostId, resumeState: "resumed",
      threadRuntimeStatus: { type: "idle" }, turns: [prefix, target] };
    server.editSnapshot = (_, updated) => {
      const last = (updated.turns as IpcObject[])[0]!;
      const params = last.params as IpcObject;
      if (shape === "manual") params.input = [{ type: "text", text: "Typed in Desktop" }];
      if (shape === "steered") last.items = [{ type: "steeringUserMessage" }];
      if (shape === "mismatched-item") last.items = [{ type: "userMessage", clientId: "manual", content: params.input }];
      if (shape === "no-id") delete params.clientUserMessageId;
      if (shape === "old-id") params.clientUserMessageId = "vk-operation";
      return { ...updated, turns: [shape === "history" ? { ...prefix, turnId: "elsewhere" } : prefix,
        ...(shape === "append" ? [target] : []), last] };
    };
    const task = { ...ref, title: "Fixture", workspace: "/fixture", updatedAt: 1 };
    const adapter = new ConnectedDesktopTasks({ listTasks: async () => [task], listProjects: async () => [] },
      () => new DesktopIpcClient(() => server, 100));
    const result = await adapter.editLastUserTurn({ task: ref, operationId: "vk-operation",
      expectedOperationId: "vk-operation", expectedTurnId: "fixture-turn", text: "Corrected" });
    assert.deepEqual(result, { turnId: null, operationId: null }, shape);
    assert.equal(server.received.filter(message => message.method === "thread-follower-edit-last-user-turn").length, 1);
  }
});

for (const stage of ["before-stop", "after-stop", "completed", "after-edit", "input-after-edit"] as const) {
  test(`editing rechecks the live owner and history at the write boundary: ${stage}`, async () => {
    const server = new Server();
    const active = stage === "before-stop" || stage === "after-stop";
    const target = { turnId: "fixture-turn", turnStartedAtMs: 100, status: active ? "inProgress" : "completed",
      params: { clientUserMessageId: "vk-operation", input: [{ type: "text", text: "Old" }] }, items: [] };
    server.dataState = { id: ref.threadId, hostId: ref.hostId, resumeState: "resumed",
      threadRuntimeStatus: { type: active ? "active" : "idle" }, turns: [target] };
    const changeOwner = () => { server.ownerId = "other-renderer"; };
    server.onFollow = () => {
      server.snapshot();
      if (stage === "before-stop") server.onDiscovery = changeOwner;
      if (stage === "completed") server.rejectDiscovery = true;
    };
    server.interruptReply = () => {
      server.dataState = { ...server.dataState, threadRuntimeStatus: { type: "idle" }, turns: [{ ...target, status: "interrupted" }] };
      server.snapshot();
      if (stage === "after-stop") server.onDiscovery = changeOwner;
      return "success";
    };
    server.editSnapshot = (_, replacement) => {
      if (stage === "after-edit") server.onDiscovery = changeOwner;
      if (stage === "input-after-edit") server.onDiscovery = () => {
        server.dataState = { ...replacement, turns: [{ ...target, turnId: "manual" }] };
        server.snapshot();
      };
      return replacement;
    };
    const task = { ...ref, title: "Fixture", workspace: "/fixture", updatedAt: 1 };
    const adapter = new ConnectedDesktopTasks({ listTasks: async () => [task], listProjects: async () => [] },
      () => new DesktopIpcClient(() => server, 100));
    const result = adapter.editLastUserTurn({ task: ref, operationId: "vk-operation",
      expectedOperationId: "vk-operation", expectedTurnId: "fixture-turn", text: "Corrected" });
    const sent = stage === "after-edit" || stage === "input-after-edit";
    if (sent) assert.deepEqual(await result, { turnId: null, operationId: null });
    else await assert.rejects(result, stage === "after-stop" ? UncertainActionError : ActionRejectedError);
    assert.equal(server.received.filter(message => message.method === "thread-follower-interrupt-turn").length, stage === "after-stop" ? 1 : 0);
    assert.equal(server.received.filter(message => message.method === "thread-follower-edit-last-user-turn").length, sent ? 1 : 0);
  });
}

test("losing the owner after an acknowledged edit stop blocks a second stop through inbox recovery", async t => {
  const { store, binding, server, runtime, access, peerId } = runtimeSetup(t);
  const target = { turnId: "fixture-turn", turnStartedAtMs: 100, status: "inProgress",
    params: { clientUserMessageId: "vk-operation", input: [{ type: "text", text: "Old" }] }, items: [] };
  server.dataState = { id: ref.threadId, hostId: ref.hostId, resumeState: "resumed",
    threadRuntimeStatus: { type: "active" }, turns: [target] };
  server.onFollow = () => server.snapshot();
  server.interruptReply = () => {
    server.dataState = { ...server.dataState, threadRuntimeStatus: { type: "idle" },
      turns: [{ ...target, status: "interrupted" }] };
    server.snapshot();
    server.onDiscovery = () => { server.ownerId = "other-renderer"; };
    return "success";
  };
  store.saveEditableRequest(binding.id, { messageId: 41, senderId: access.ownerId, mode: "start",
    turnId: target.turnId, operationId: "vk-operation", text: "Old" });
  const edit = { peerId, senderId: access.ownerId, eventId: "message-edit:41:1", editOfMessageId: 41,
    text: "Correction", vkEditedAt: 11 };
  const receipt = JSON.stringify([peerId, edit.eventId]);
  await runtime.handle(edit);
  assert.equal(store.inputState(receipt), "uncertain");
  assert.equal(store.editableRequest(binding.id)?.mode, "unconfirmed");
  store.recover();
  await runtime.handle(edit);
  await runtime.handle({ ...edit, eventId: "message-edit:41:2", vkEditedAt: 12, text: "Later edit" });
  assert.equal(store.inputState(receipt), "uncertain");
  assert.equal(store.editableRequest(binding.id)?.mode, "unconfirmed");
  assert.equal(store.isReplacedTurn(binding, target.turnId), false);
  assert.deepEqual(server.received.filter(m => String(m.method).startsWith("thread-follower-"))
    .map(m => m.method), ["thread-follower-interrupt-turn"]);
});

test("editing never classifies a transport failure at either write as a preflight refusal", async () => {
  for (const active of [true, false]) {
    const server = new Server();
    const target = { turnId: "fixture-turn", turnStartedAtMs: 100, status: active ? "inProgress" : "completed",
      params: { clientUserMessageId: "vk-operation" }, items: [] };
    server.dataState = { id: ref.threadId, hostId: ref.hostId, resumeState: "resumed",
      threadRuntimeStatus: { type: active ? "active" : "idle" }, turns: [target] };
    const task = { ...ref, title: "Fixture", workspace: "/fixture", updatedAt: 1 };
    const client = new DesktopIpcClient(() => server, 100);
    const request = client.request.bind(client);
    const writes: string[] = [];
    const failure = new DesktopUnavailableError();
    client.request = async (method, version, params, options) => {
      if (!options?.mutating) return request(method, version, params, options);
      writes.push(method);
      throw failure;
    };
    const adapter = new ConnectedDesktopTasks({ listTasks: async () => [task], listProjects: async () => [] }, () => client);
    await assert.rejects(adapter.editLastUserTurn({ task: ref, operationId: "vk-operation",
      expectedOperationId: "vk-operation", expectedTurnId: "fixture-turn", text: "Corrected" }), error => error === failure);
    assert.deepEqual(writes, [active ? "thread-follower-interrupt-turn" : "thread-follower-edit-last-user-turn"]);
  }
});

test("editing reports explicit stop and edit version refusals without falling back or replaying writes", async () => {
  for (const stage of ["stop", "edit", "edit-after-stop"]) {
    const server = new Server();
    const active = stage !== "edit";
    const target = { turnId: "fixture-turn", turnStartedAtMs: 100, status: active ? "inProgress" : "completed",
      params: { clientUserMessageId: "vk-operation" }, items: [] };
    server.dataState = { id: ref.threadId, hostId: ref.hostId, resumeState: "resumed",
      threadRuntimeStatus: { type: active ? "active" : "idle" }, turns: [target] };
    const stop = "thread-follower-interrupt-turn", edit = "thread-follower-edit-last-user-turn";
    server.rejectVersionOf = stage === "stop" ? stop : edit;
    server.interruptReply = () => {
      server.dataState = { ...server.dataState, threadRuntimeStatus: { type: "idle" }, turns: [{ ...target, status: "interrupted" }] };
      server.snapshot();
      return "success";
    };
    const task = { ...ref, title: "Fixture", workspace: "/fixture", updatedAt: 1 };
    const adapter = new ConnectedDesktopTasks({ listTasks: async () => [task], listProjects: async () => [] },
      () => new DesktopIpcClient(() => server, 100));
    const expected = stage === "stop" ? /остановку/ : stage === "edit" ? /замену запроса/ : /остановки принят/;
    await assert.rejects(adapter.editLastUserTurn({ task: ref, operationId: "vk-operation",
      expectedOperationId: "vk-operation", expectedTurnId: "fixture-turn", text: "Corrected" }),
      error => error instanceof (stage === "edit-after-stop" ? UncertainActionError : ActionRejectedError) && expected.test(error.message));
    const writes = server.received.filter(m => m.type === "request" && String(m.method).startsWith("thread-follower-"));
    assert.deepEqual(writes.map(m => m.method), stage === "stop" ? [stop] : active ? [stop, edit] : [edit]);
  }
});

test("editing an active turn requires observed termination and renewed authority before replacing it", async () => {
  for (const shape of ["still-running", "revoked", "before-stop", "before-edit", "stopped"]) {
    const server = new Server();
    const target = { turnId: "fixture-turn", turnStartedAtMs: 100, status: "inProgress",
      params: { clientUserMessageId: "vk-operation", input: [{ type: "text", text: "Old" }] }, items: [] };
    server.dataState = { id: ref.threadId, hostId: ref.hostId, resumeState: "resumed",
      threadRuntimeStatus: { type: "active" }, turns: [target] };
    let interrupted = false;
    server.interruptReply = () => {
      interrupted = true;
      if (shape !== "still-running") {
        server.dataState = { ...server.dataState, threadRuntimeStatus: { type: "idle" }, turns: [{ ...target, status: "interrupted" }] };
        server.snapshot();
      }
      return "success";
    };
    const task = { ...ref, title: "Fixture", workspace: "/fixture", updatedAt: 1 };
    const adapter = new ConnectedDesktopTasks({ listTasks: async () => [task], listProjects: async () => [] },
      () => new DesktopIpcClient(() => server, 100));
    const result = adapter.editLastUserTurn({ task: ref, operationId: "vk-operation",
      expectedOperationId: "vk-operation", expectedTurnId: "fixture-turn", text: "Corrected",
      beforeSend: async () => {
        if (interrupted && shape === "revoked") throw new ActionRejectedError("Revoked");
        return () => {
          if (shape === (interrupted ? "before-edit" : "before-stop")) throw new ActionRejectedError("Route changed");
        };
      } });
    if (shape === "stopped") assert.equal((await result).turnId, "replacement-turn");
    else await assert.rejects(result, shape === "before-stop" ? ActionRejectedError : UncertainActionError);
    assert.equal(server.received.filter(message => message.method === "thread-follower-interrupt-turn").length, shape === "before-stop" ? 0 : 1);
    assert.equal(server.received.filter(message => message.method === "thread-follower-edit-last-user-turn").length, shape === "stopped" ? 1 : 0);
  }
});

test("editing never stops a task with another live input or an outstanding question", async () => {
  for (const shape of ["pending", "question", "disconnected"]) {
    const server = new Server();
    const target = { turnId: "fixture-turn", turnStartedAtMs: 100, status: "inProgress",
      params: { clientUserMessageId: "vk-operation" }, items: [] };
    server.dataState = { id: ref.threadId, hostId: ref.hostId, resumeState: shape === "disconnected" ? "resuming" : "resumed",
      threadRuntimeStatus: { type: "active" }, requests: shape === "question" ? [{ id: "request" }] : [],
      turns: [target, ...(shape === "pending" ? [{ turnId: null, status: "inProgress", items: [] }] : [])] };
    const task = { ...ref, title: "Fixture", workspace: "/fixture", updatedAt: 1 };
    const adapter = new ConnectedDesktopTasks({ listTasks: async () => [task], listProjects: async () => [] },
      () => new DesktopIpcClient(() => server, 100));
    await assert.rejects(adapter.editLastUserTurn({ task: ref, operationId: "vk-operation",
      expectedOperationId: "vk-operation", expectedTurnId: "fixture-turn", text: "Corrected" }), ActionRejectedError);
    assert.ok(!server.received.some(message => message.method === "thread-follower-edit-last-user-turn"
      || message.method === "thread-follower-interrupt-turn"), shape);
  }
});

test("editing never rewrites an older or already-steered turn", async () => {
  for (const stateOverride of [
    { turnId: "another-turn", params: { clientUserMessageId: "vk-operation" }, items: [] },
    { turnId: "fixture-turn", params: { clientUserMessageId: "vk-operation" }, items: [{ type: "steeringUserMessage" }] },
  ]) {
    const server = new Server();
    server.dataState = { id: ref.threadId, hostId: ref.hostId, resumeState: "resumed", threadRuntimeStatus: { type: "idle" }, turns: [{
      turnStartedAtMs: 100, status: "completed", ...stateOverride,
    }] };
    const task = { ...ref, title: "Fixture", workspace: "/fixture", updatedAt: 1 };
    const adapter = new ConnectedDesktopTasks({ listTasks: async () => [task], listProjects: async () => [] }, () => new DesktopIpcClient(() => server, 100));
    await assert.rejects(adapter.editLastUserTurn({ task: ref, operationId: "vk-operation", expectedOperationId: "vk-operation", expectedTurnId: "fixture-turn", text: "Corrected" }), ActionRejectedError);
    assert.equal(server.received.some(message => message.method === "thread-follower-edit-last-user-turn"), false);
  }
});

test("editing refuses if another turn becomes latest while the old turn is being interrupted", async () => {
  const server = new Server();
  const oldTurn = { turnId: "fixture-turn", turnStartedAtMs: 100, status: "inProgress",
    params: { clientUserMessageId: "vk-operation", input: [{ type: "text", text: "Old request" }] },
    items: [{ type: "userMessage", id: "old-user", clientId: "vk-operation",
      content: [{ type: "text", text: "Old request" }] }],
  };
  server.dataState = { id: ref.threadId, hostId: ref.hostId, resumeState: "resumed",
    threadRuntimeStatus: { type: "active" }, turns: [oldTurn] };
  server.interruptReply = () => {
    server.dataState = { id: ref.threadId, hostId: ref.hostId, resumeState: "resumed",
      threadRuntimeStatus: { type: "active" }, turns: [oldTurn, {
        turnId: "newer-turn", turnStartedAtMs: 200, status: "inProgress",
        params: { clientUserMessageId: "newer-operation", input: [{ type: "text", text: "New request" }] },
        items: [],
      }] };
    server.snapshot();
    return "success";
  };
  const task = { ...ref, title: "Fixture", workspace: "/fixture", updatedAt: 1 };
  const adapter = new ConnectedDesktopTasks({ listTasks: async () => [task], listProjects: async () => [] },
    () => new DesktopIpcClient(() => server, 100));
  await assert.rejects(adapter.editLastUserTurn({ task: ref, operationId: "vk-operation",
    expectedOperationId: "vk-operation", expectedTurnId: "fixture-turn", text: "Corrected" }),
    error => error instanceof UncertainActionError && /не последний запрос/u.test(error.message));
  assert.equal(server.received.filter(message => message.method === "thread-follower-interrupt-turn").length, 1);
  assert.equal(server.received.some(message => message.method === "thread-follower-edit-last-user-turn"), false);
});

test("an explicit idle runtime ignores an orphaned in-progress history turn", async () => {
  const server = new Server();
  server.dataState = {
    id: ref.threadId, hostId: ref.hostId, resumeState: "resumed", threadRuntimeStatus: { type: "idle" },
    turns: [
      { turnId: "orphan", turnStartedAtMs: 100, status: "inProgress", items: [] },
      { turnId: "latest", turnStartedAtMs: 200, status: "completed", items: [] },
    ],
  };
  const task = { ...ref, title: "Fixture", workspace: "/fixture", updatedAt: 1 };
  const adapter = new ConnectedDesktopTasks({ listTasks: async () => [task], listProjects: async () => [] },
    () => new DesktopIpcClient(() => server, 50), undefined, undefined, undefined, { stateSettleMs: 5 });
  await adapter.submit({ operationId: "message", task: ref, text: "Continue" });
  assert.equal(server.received.filter(message => message.method === "thread-follower-start-turn").length, 1);
  assert.equal(server.received.some(message => message.method === "thread-follower-steer-turn"), false);
  const projected = projectSnapshot(server.dataState, null, 300);
  assert.deepEqual(projected.checkpoint.active, []);
  assert.equal(projected.events.some(event => event.type === "status" && event.status === "running"), false);
});

test("an idle owner accepts one new start after a completed turn absorbed its optimistic user message", async () => {
  const server = new Server();
  const input = [{ type: "text", text: "Previous request" }];
  const pending = { turnId: null, status: "inProgress", turnStartedAtMs: 102, items: [],
    params: { threadId: ref.threadId, clientUserMessageId: "optimistic-id", input } };
  const completed = { turnId: "finished-turn", status: "completed", turnStartedAtMs: 100,
    params: { threadId: ref.threadId, clientUserMessageId: "native-start-id" },
    items: [{ type: "userMessage", id: "server-item", clientId: "optimistic-id", content: input }] };
  server.dataState = { ...state([], "completed"), resumeState: "resumed", threadRuntimeStatus: { type: "idle" },
    turnHistory: { history: { entitiesByKey: { completed, optimistic: pending } } } };
  const task = { ...ref, title: "Fixture", workspace: "/fixture", updatedAt: 1 };
  const adapter = new ConnectedDesktopTasks({ listTasks: async () => [task], listProjects: async () => [] },
    () => new DesktopIpcClient(() => server, 100), undefined, undefined, undefined, { stateSettleMs: 5 });
  assert.equal((await adapter.submitWithReceipt({ operationId: "next-vk-input", task, text: "Next request" })).mode, "start");
  assert.equal(server.received.filter(m => m.method === "thread-follower-start-turn").length, 1);
  assert.equal(server.received.some(m => m.method === "thread-follower-steer-turn"), false);
  // The composer can later attach pending follow-ups to the same local row.
  const steering = { type: "steeringUserMessage", id: "follow-up", status: "pending", targetTurnId: null };
  const composer = { ...pending, items: [steering] };
  const withFollowUp = { ...server.dataState, turnHistory: { history: { entitiesByKey: { completed, composer } } } };
  assert.equal(summarizeTurnState(withFollowUp).progress, "orphaned");
  assert.deepEqual(composer.items, [steering]);
  for (const unconfirmed of [
    { ...pending, params: { ...pending.params, clientUserMessageId: "different-id" } },
    { ...pending, turnId: "another-active-turn" },
    { ...pending, items: [{ type: "reasoning", id: "new-work" }] },
  ]) {
    const snapshot = { ...server.dataState, turns: [unconfirmed] };
    assert.equal(summarizeTurnState(snapshot).progress, "ambiguous");
  }
  assert.equal(summarizeTurnState({ ...server.dataState, threadRuntimeStatus: { type: "active" } }).progress, "live");
});

test("an idle runtime with a possibly current in-progress turn fails closed", async () => {
  const server = new Server();
  server.dataState = {
    id: ref.threadId, hostId: ref.hostId, resumeState: "resumed", threadRuntimeStatus: { type: "idle" },
    turns: [{ turnId: "possibly-current", turnStartedAtMs: 200, status: "inProgress", items: [] }],
  };
  const task = { ...ref, title: "Fixture", workspace: "/fixture", updatedAt: 1 };
  const adapter = new ConnectedDesktopTasks({ listTasks: async () => [task], listProjects: async () => [] },
    () => new DesktopIpcClient(() => server, 50), undefined, undefined, undefined, { stateSettleMs: 5 });
  await assert.rejects(adapter.submit({ operationId: "message", task: ref, text: "Continue" }), error => error instanceof ActionRejectedError && /противоречивое состояние/u.test(error.message));
  assert.equal(server.received.some(message => message.method === "thread-follower-start-turn" || message.method === "thread-follower-steer-turn"), false);
});

test("resuming a goal returns either its new turn or the proven already-active turn", async () => {
  for (const status of ["completed", "inProgress"] as const) {
    const server = new Server(); server.dataState = { ...state([], status), resumeState: "resumed", threadRuntimeStatus: { type: status === "inProgress" ? "active" : "idle" } };
    const task = { ...ref, title: "Fixture", workspace: "/fixture", updatedAt: 1 };
    const adapter = new ConnectedDesktopTasks({ listTasks: async () => [task], listProjects: async () => [] }, () => new DesktopIpcClient(() => server, 50));
    const receipt = await adapter.continueGoal(ref, `goal-resume-${status}`);
    const starts = server.received.filter(message => message.method === "thread-follower-start-turn");
    assert.equal(starts.length, status === "completed" ? 1 : 0);
    if (status === "completed") {
      const request = starts[0]!;
      assert.equal(request.version, 2); assert.equal(request.targetClientId, "owner");
      const params = request.params as IpcObject;
      assert.equal(params.conversationId, ref.threadId);
      assert.deepEqual(((params.turnStart as IpcObject).request as IpcObject).input, []);
      assert.equal(typeof ((params.turnStart as IpcObject).request as IpcObject).clientUserMessageId, "string");
      assert.deepEqual((params.turnStart as IpcObject).context, { inheritThreadSettings: true });
      assert.deepEqual(receipt, { mode: "started", turnId: "next-turn" });
    } else {
      assert.deepEqual(receipt, { mode: "alreadyRunning", turnId: "fixture-turn" });
    }
    assert.equal(server.received.some(message => message.method === "thread-follower-steer-turn"), false);
    assert.ok(server.destroyed);
  }
});

test("goal continuation refuses an active placeholder without a confirmed turn ID", async () => {
  const server = new Server();
  server.dataState = { id: ref.threadId, hostId: ref.hostId, resumeState: "resumed",
    threadRuntimeStatus: { type: "active" }, turns: [{ turnId: null, status: "inProgress", items: [] }] };
  const task = { ...ref, title: "Goal fixture", workspace: "/fixture", updatedAt: 1 };
  const adapter = new ConnectedDesktopTasks({ listTasks: async () => [task], listProjects: async () => [] },
    () => new DesktopIpcClient(() => server, 50));
  await assert.rejects(adapter.continueGoal(task, "goal-resume-placeholder"), ActionRejectedError);
  assert.equal(server.received.some(message => message.method === "thread-follower-start-turn" ||
    message.method === "thread-follower-steer-turn"), false);
});

test("goal continuation does not report success when no live owner accepts a turn", async () => {
  const server = new Server(); server.rejectDiscovery = true;
  const task = { ...ref, title: "Unloaded goal", workspace: "/fixture", updatedAt: 1 };
  const adapter = new ConnectedDesktopTasks({ listTasks: async () => [task], listProjects: async () => [] },
    () => new DesktopIpcClient(() => server, 100));
  await assert.rejects(adapter.continueGoal(task, "goal-resume-absent"), TaskNotOpenError);
  assert.equal(server.received.some(message => message.method === "thread-follower-start-turn"), false);
});

test("goal continuation waits for the same safe native admission state as a normal turn", async () => {
  for (const overrides of [
    { resumeState: "resuming" },
    { threadRuntimeStatus: { type: "active" } },
    { requests: [{ id: "pending-approval" }] },
    { turns: [], turnHistory: null },
  ]) {
    const server = new Server(); server.dataState = { ...state([], "completed"), ...overrides };
    const task = { ...ref, title: "Goal fixture", workspace: "/fixture", updatedAt: 1 };
    const adapter = new ConnectedDesktopTasks({ listTasks: async () => [task], listProjects: async () => [] },
      () => new DesktopIpcClient(() => server, 50), undefined, undefined, undefined, { stateSettleMs: 5 });
    await assert.rejects(adapter.continueGoal(task, "goal-resume-unready"), ActionRejectedError);
    assert.equal(server.received.some(message => message.method === "thread-follower-start-turn"), false);
    assert.ok(server.destroyed);
  }
});

test("goal continuation starts once after a live owner finishes restoring its state", async () => {
  const server = new Server();
  server.dataState = { ...state([], "completed"), resumeState: "resuming", threadRuntimeStatus: { type: "idle" } };
  server.onFollow = () => {
    server.snapshot();
    setTimeout(() => {
      server.dataState = { ...server.dataState, resumeState: "resumed" };
      server.send({ type: "broadcast", method: "thread-stream-state-changed", version: 11,
        sourceClientId: server.ownerId, targetClientIds: ["bridge-client"], params: { hostId: "local",
          conversationId: ref.threadId, change: { type: "snapshot", revision: 2, conversationState: server.dataState } } });
    }, 10);
  };
  const task = { ...ref, title: "Goal fixture", workspace: "/fixture", updatedAt: 1 };
  const adapter = new ConnectedDesktopTasks({ listTasks: async () => [task], listProjects: async () => [] },
    () => new DesktopIpcClient(() => server, 100), undefined, undefined, undefined, { stateSettleMs: 100 });
  await adapter.continueGoal(task, "goal-resume-restored");
  assert.equal(server.received.filter(message => message.method === "thread-follower-start-turn").length, 1);
  assert.ok(server.destroyed);
});

test("lost goal-start acknowledgment remains uncertain and is not retried", async () => {
  const server = new Server();
  server.dataState = { ...state([], "completed"), resumeState: "resumed", threadRuntimeStatus: { type: "idle" } };
  server.disconnectOnStart = true;
  const task = { ...ref, title: "Goal fixture", workspace: "/fixture", updatedAt: 1 };
  const adapter = new ConnectedDesktopTasks({ listTasks: async () => [task], listProjects: async () => [] },
    () => new DesktopIpcClient(() => server, 50));
  await assert.rejects(adapter.continueGoal(task, "goal-resume-uncertain"), UncertainActionError);
  assert.equal(server.received.filter(message => message.method === "thread-follower-start-turn").length, 1);
});

test("goal continuation sends the caller's stable operation ID to the native owner", async () => {
  const server = new Server();
  server.dataState = { ...state([], "completed"), resumeState: "resumed", threadRuntimeStatus: { type: "idle" } };
  const task = { ...ref, title: "Goal fixture", workspace: "/fixture", updatedAt: 1 };
  const adapter = new ConnectedDesktopTasks({ listTasks: async () => [task], listProjects: async () => [] },
    () => new DesktopIpcClient(() => server, 50));
  await adapter.continueGoal(task, "goal-resume-fixture");
  const starts = server.received.filter(message => message.method === "thread-follower-start-turn");
  assert.equal(starts.length, 1);
  assert.equal((((starts[0]!.params as IpcObject).turnStart as IpcObject).request as IpcObject).clientUserMessageId, "goal-resume-fixture");
});

test("starting placeholders without a turn ID are steered rather than mistaken for idle tasks", async () => {
  for (const canonical of [true, false]) {
    const server = new Server();
    const placeholder = { turnId: null, status: "inProgress", items: [] };
    server.dataState = { id: ref.threadId, hostId: ref.hostId, turns: canonical ? [] : [placeholder], ...(canonical ? { turnHistory: { history: { entitiesByKey: { pending: placeholder } } } } : {}) };
    const task = { ...ref, title: "Fixture", workspace: "/fixture", updatedAt: 1 };
    const adapter = new ConnectedDesktopTasks({ listTasks: async () => [task], listProjects: async () => [] }, () => new DesktopIpcClient(() => server, 50));
    await adapter.submit({ operationId: "message", task: ref, text: "Follow-up" });
    assert.equal(server.received.filter(message => message.method === "thread-follower-steer-turn").length, 1);
    assert.equal(server.received.some(message => message.method === "thread-follower-start-turn"), false);
  }
});

test("pending desktop requests reject input even while a turn is active", async () => {
  const server = new Server(); server.dataState = { ...state(), requests: [{ id: "pending-approval" }] };
  const task = { ...ref, title: "Fixture", workspace: "/fixture", updatedAt: 1 };
  const adapter = new ConnectedDesktopTasks({ listTasks: async () => [task], listProjects: async () => [] }, () => new DesktopIpcClient(() => server, 50));
  await assert.rejects(adapter.submit({ operationId: "message", task: ref, text: "Continue" }), error => error instanceof ActionRejectedError && /подтверждение или вопрос/u.test(error.message));
  assert.equal(server.received.some(message => message.method === "thread-follower-steer-turn" || message.method === "thread-follower-start-turn"), false);
  assert.ok(server.destroyed);
});

test("unconfirmed idle state and pending questions never start a new turn", async () => {
  for (const overrides of [
    { resumeState: "resuming" },
    { resumeState: "needs_resume" },
    { threadRuntimeStatus: { type: "active" } },
    { requests: [{ id: "pending-approval" }] },
    { turns: [], turnHistory: null },
  ]) {
    const server = new Server(); server.dataState = { ...state([], "completed"), ...overrides };
    const task = { ...ref, title: "Fixture", workspace: "/fixture", updatedAt: 1 };
    const adapter = new ConnectedDesktopTasks({ listTasks: async () => [task], listProjects: async () => [] },
      () => new DesktopIpcClient(() => server, 50), undefined, undefined, undefined, { stateSettleMs: 5 });
    await assert.rejects(adapter.submit({ operationId: "message", task: ref, text: "Continue" }), ActionRejectedError);
    assert.equal(server.received.some(message => String(message.method).startsWith("thread-follower-")), false);
    assert.ok(server.destroyed);
  }
});

test("a failed or malformed start acknowledgment is uncertain and never retried as start or steer", async () => {
  for (const mode of ["disconnect", "rejection", "missing-turn", "empty-turn-id"] as const) {
    const server = new Server(); server.dataState = state([], "completed");
    server.disconnectOnStart = mode === "disconnect";
    server.rejectStart = mode === "rejection";
    if (mode === "missing-turn") server.startResult = { turnId: "wrong-response-shape" };
    if (mode === "empty-turn-id") server.startResult = { turn: { id: "" } };
    const task = { ...ref, title: "Fixture", workspace: "/fixture", updatedAt: 1 };
    const adapter = new ConnectedDesktopTasks({ listTasks: async () => [task], listProjects: async () => [] }, () => new DesktopIpcClient(() => server, 50));
    await assert.rejects(adapter.submit({ operationId: "message", task: ref, text: "Continue" }), error => error instanceof UncertainActionError && !error.message.includes("private backend error"));
    assert.equal(server.received.filter(message => message.method === "thread-follower-start-turn").length, 1);
    assert.equal(server.received.some(message => message.method === "thread-follower-steer-turn"), false);
    assert.ok(server.destroyed);
  }
});

test("invalid text is rejected before opening a desktop connection", async () => {
  let connections = 0;
  const task = { ...ref, title: "Fixture", workspace: "/fixture", updatedAt: 1 };
  const adapter = new ConnectedDesktopTasks({ listTasks: async () => [task], listProjects: async () => [] }, () => { connections++; return new DesktopIpcClient(); });
  for (const text of [" ", "x".repeat(64_001)]) await assert.rejects(adapter.submit({ operationId: "message", task: ref, text }), ActionRejectedError);
  assert.equal(connections, 0);
});

test("snapshot projection baselines all initial history and reasoning, then emits stable new events", () => {
  const initial = state([
    { type: "userMessage", id: "initial", content: [{ type: "text", text: "Initial prompt" }] },
    { type: "reasoning", id: "private", content: "Never mirror reasoning" },
    { type: "agentMessage", id: "progress", phase: "commentary", text: "Working" },
    { type: "agentMessage", id: "answer", phase: "final_answer", text: "Partial" },
  ]);
  const first = projectSnapshot(initial, null, 200);
  assert.equal(first.events.some(event => event.type === "user" || event.type === "progress" || event.type === "final"), false);
  assert.equal(JSON.stringify(first.events).includes("reasoning"), false);
  assert.equal(projectSnapshot(initial, first.checkpoint).events.length, 0);
  const completed = state([
    { type: "userMessage", id: "new-user", clientId: "operation", content: [{ type: "text", text: "Desktop message" }] },
    { type: "agentMessage", id: "answer", phase: "final_answer", text: "Full answer" },
  ], "completed");
  const next = projectSnapshot(completed, first.checkpoint);
  assert.ok(next.events.some(event => event.type === "final" && event.text === "Full answer"));
  assert.ok(next.events.some(event => event.type === "user" && event.operationId === "operation"));
  assert.equal(projectSnapshot(completed, next.checkpoint).events.length, 0);
});

test("a reconnected subscription recovers new finals but not accumulated progress", () => {
  const attached = projectSnapshot(state([], "completed"), null, 100);
  const missed = {
    id: ref.threadId, hostId: ref.hostId, turns: [], turnHistory: { history: { entitiesByKey: {
      old: { turnId: "old", turnStartedAtMs: 50, status: "completed", items: [
        { type: "agentMessage", id: "old-final", phase: "final_answer", text: "Before linking" },
      ] },
      missed: { turnId: "missed", turnStartedAtMs: 200, status: "completed", items: [
        { type: "userMessage", id: "direct-user", content: [{ type: "text", text: "Sent in Codex while offline" }] },
        ...Array.from({ length: 100 }, (_, index) => (
          { type: "agentMessage", id: `old-${index}`, phase: index === 99 ? "final_answer" : "commentary", text: `Old ${index}` }
        )),
      ] },
      current: { turnId: "current", turnStartedAtMs: 300, status: "inProgress", items: [
        { type: "agentMessage", id: "accumulated", phase: "commentary", text: "Accumulated while offline" },
      ] },
    } } },
  };
  const reconnected = projectSnapshot(missed, attached.checkpoint, 400, { rebaseline: true });
  assert.deepEqual(reconnected.events.filter(event => event.type !== "status"), [
    { type: "user", id: "direct-user", turnId: "missed", text: "Sent in Codex while offline" },
    { type: "final", id: "old-99", turnId: "missed", text: "Old 99" },
  ]);
  assert.equal(projectSnapshot(missed, reconnected.checkpoint, 450, { rebaseline: true }).events.length, 0);
  const updated = structuredClone(missed);
  const current = (updated.turnHistory as IpcObject).history as IpcObject;
  const entities = current.entitiesByKey as IpcObject;
  (entities.current as IpcObject).items = [...((entities.current as IpcObject).items as unknown[]),
    { type: "agentMessage", id: "fresh", phase: "commentary", text: "Fresh after reconnect" }];
  const next = projectSnapshot(updated, reconnected.checkpoint, 500);
  assert.deepEqual(next.events.filter(event => event.type === "progress").map(event => event.text), ["Fresh after reconnect"]);
});

test("a reconnect recovers only the undelivered final of a turn accepted from VK", () => {
  const attached = projectSnapshot(state([], "completed"), null, 100);
  const completed = state([
    { type: "userMessage", id: "request", clientId: "operation", content: [{ type: "text", text: "From VK" }] },
    { type: "agentMessage", id: "progress", phase: "commentary", text: "Accumulated progress" },
    { type: "agentMessage", id: "answer", phase: "final_answer", text: "Recovered answer" },
  ], "completed");
  const completedHistory = (completed.turnHistory as IpcObject).history as IpcObject;
  ((completedHistory.entitiesByKey as IpcObject).tail as IpcObject).turnId = "accepted-turn";
  const baseline = projectSnapshot(completed, attached.checkpoint, 300, { rebaseline: true });
  assert.equal(baseline.events.length, 0);
  const recovered = projectSnapshot(completed, baseline.checkpoint, 400, {
    rebaseline: true, recoverFinalTurnIds: ["accepted-turn"], finalRecorded: () => false,
  });
  assert.deepEqual(recovered.events.filter(event => event.type !== "status"), [
    { type: "final", id: "answer", turnId: "accepted-turn", text: "Recovered answer" },
  ]);
  assert.equal(projectSnapshot(completed, recovered.checkpoint, 500, {
    rebaseline: true, recoverFinalTurnIds: ["accepted-turn"], finalRecorded: () => true,
  }).events.length, 0);
});

test("a newer failed turn stops an older thinking indicator despite a stale active runtime", async t => {
  const s = runtimeSetup(t); await s.runtime.tick();
  s.server.dataState = {
    id: ref.threadId, hostId: ref.hostId, resumeState: "resumed", threadRuntimeStatus: { type: "active" },
    turns: [
      { turnId: "orphan", turnStartedAtMs: 100, status: "inProgress", items: [] },
      { turnId: "latest", turnStartedAtMs: 200, status: "failed", items: [{ type: "error", errorInfo: "internal" }] },
    ],
  };
  s.server.snapshot(); await new Promise(resolve => setImmediate(resolve)); await s.runtime.tick();
  assert.equal(taskDetails(s.server.dataState).status, "failed");
  assert.deepEqual(projectSnapshot(s.server.dataState, null, 300).checkpoint.active, []);
  assert.equal(s.store.getValue<{ status: string }>(`activity:${s.binding.id}`)?.status, "failed");
  const edits = s.edits.length;
  s.advance(20_000); await s.runtime.tick();
  assert.equal(s.edits.length, edits);
});

test("snapshot projection preserves live heartbeat commentary without replaying completed heartbeat history", () => {
  const initial = projectSnapshot(state([], "completed"), null, 100);
  const prompt = `<heartbeat><automation_id>monitor</automation_id><current_time_iso>2026-09-19T17:00:00Z</current_time_iso><instructions>Check.</instructions></heartbeat>`;
  const completed = state([
    { type: "userMessage", id: "scheduler", content: [{ type: "text", text: prompt }] },
    { type: "agentMessage", id: "progress", phase: "commentary", text: "Internal progress" },
    { type: "agentMessage", id: "answer", phase: "final_answer", text: "<heartbeat><automation_id>monitor</automation_id><decision>DONT_NOTIFY</decision><message>Quiet.</message></heartbeat>" },
  ], "completed");
  const next = projectSnapshot(completed, initial.checkpoint, 200);
  assert.deepEqual(next.events.filter(event => event.type !== "status"), []);
  assert.deepEqual(projectSnapshot(completed, next.checkpoint, 250).events, [],
    "an upgrade cannot replay previously suppressed completed heartbeat commentary");
  const partial = projectSnapshot(state([
    { type: "agentMessage", id: "partial-progress", phase: "commentary", text: "Still quiet" },
    { type: "agentMessage", id: "technical-progress", phase: "commentary", text: "<heartbeat><automation_id>monitor</automation_id><decision>DONT_NOTIFY</decision><message>Quiet.</message></heartbeat>" },
  ]), next.checkpoint, 300);
  assert.deepEqual(partial.events.filter(event => event.type !== "status"), [
    { type: "progress", id: "partial-progress", turnId: "fixture-turn", text: "Still quiet" },
  ]);
  assert.deepEqual(projectSnapshot(state([
    { type: "agentMessage", id: "partial-progress", phase: "commentary", text: "Still quiet" },
  ]), partial.checkpoint, 400).events, []);
});

test("a reconnect recovers the terminal status of an accepted interrupted turn", () => {
  const attached = projectSnapshot(state([], "completed"), null, 100);
  const interrupted = state([
    { type: "userMessage", id: "request", clientId: "operation", content: [{ type: "text", text: "From VK" }] },
  ], "interrupted");
  const history = (interrupted.turnHistory as IpcObject).history as IpcObject;
  ((history.entitiesByKey as IpcObject).tail as IpcObject).turnId = "accepted-turn";
  const baseline = projectSnapshot(interrupted, attached.checkpoint, 300, { rebaseline: true });
  assert.equal(baseline.events.length, 0);
  const recovered = projectSnapshot(interrupted, baseline.checkpoint, 400, {
    rebaseline: true, recoverFinalTurnIds: ["accepted-turn"], finalRecorded: () => false,
  });
  assert.deepEqual(recovered.events, [
    { type: "status", id: "status:accepted-turn", turnId: "accepted-turn", status: "interrupted" },
  ]);
});

test("editing a Codex message does not replay history rebuilt with new item ids", () => {
  const attached = projectSnapshot({ id: ref.threadId, hostId: ref.hostId, rolloutPath: "C:/profiles/work/sessions/base.jsonl", turns: [] }, null, 100);
  const beforeEdit = { id: ref.threadId, hostId: ref.hostId, rolloutPath: "C:/profiles/work/sessions/base.jsonl", turns: [{
    turnId: "live-turn", turnStartedAtMs: 200, status: "completed", items: [
      { type: "userMessage", id: "01a-live-user", content: [{ type: "text", text: "Original request" }] },
      { type: "agentMessage", id: "msg_live_progress", phase: "commentary", text: "Existing progress" },
      { type: "agentMessage", id: "msg_live_final", phase: "final_answer", text: "Existing final" },
    ],
  }] };
  const delivered = projectSnapshot(beforeEdit, attached.checkpoint, 300);
  assert.deepEqual(delivered.events.filter(event => event.type !== "status").map(event => event.type), ["user", "progress", "final"]);

  // The desktop edit route serializes the already delivered live msg_* events
  // again as canonical item-* events. Only genuinely changed content may pass.
  const afterEdit = { id: ref.threadId, hostId: ref.hostId, rolloutPath: "C:/profiles/work/sessions/edited.jsonl", turns: [{
    turnId: "rebuilt-turn", turnStartedAtMs: 200, status: "completed", items: [
      { type: "userMessage", id: "item-7597", content: [{ type: "text", text: "Original request" }] },
      { type: "agentMessage", id: "item-7599", phase: "commentary", text: "Existing progress" },
      { type: "agentMessage", id: "item-7809", phase: "final_answer", text: "Existing final" },
    ],
  }, {
    turnId: "edited-turn", turnStartedAtMs: 400, status: "completed", items: [
      { type: "userMessage", id: "01a-edited-user", content: [{ type: "text", text: "Original request" }] },
      { type: "agentMessage", id: "msg_edited_final", phase: "final_answer", text: "New final" },
    ],
  }] };
  const rebuilt = projectSnapshot(afterEdit, delivered.checkpoint, 500);
  assert.deepEqual(rebuilt.events.filter(event => event.type !== "status").map(event => [event.type, event.text]), [
    ["final", "New final"],
  ]);
  assert.equal(projectSnapshot(afterEdit, rebuilt.checkpoint, 600).events.length, 0);

  const secondEdit = structuredClone(afterEdit);
  secondEdit.rolloutPath = "C:/profiles/work/sessions/edited-again.jsonl";
  secondEdit.turns[1]!.items = [
    { type: "userMessage", id: "01a-second-edit-user", content: [{ type: "text", text: "Edited request" }] },
    { type: "agentMessage", id: "msg_second_edit_final", phase: "final_answer", text: "Newest final" },
  ];
  const editedAgain = projectSnapshot(secondEdit, rebuilt.checkpoint, 650);
  assert.deepEqual(editedAgain.events.filter(event => event.type !== "status").map(event => [event.type, event.text]), [
    ["user", "Edited request"], ["final", "Newest final"],
  ]);

  const repeated = structuredClone(secondEdit);
  repeated.turns.push({ turnId: "legitimate-repeat", turnStartedAtMs: 700, status: "inProgress", items: [
    { type: "userMessage", id: "new-repeat", content: [{ type: "text", text: "Edited request" }] },
  ] });
  assert.deepEqual(projectSnapshot(repeated, editedAgain.checkpoint, 800).events.filter(event => event.type === "user").map(event => event.id), ["new-repeat"]);
});

test("accepted steering metadata correlates a server message with the originating VK operation", () => {
  const initial = projectSnapshot(state(), null, 200);
  const next = projectSnapshot(state([
    { type: "userMessage", id: "server-message", content: [{ type: "text", text: "Follow-up" }] },
    { type: "steeringUserMessage", id: "steer", status: "accepted", serverUserMessageId: "server-message", clientUserMessageId: "operation" },
  ]), initial.checkpoint);
  assert.ok(next.events.some(event => event.type === "user" && event.operationId === "operation"));
});

test("projection excludes commands, tool calls and file changes entirely", () => {
  const result = projectSnapshot(state([
    { type: "commandExecution", id: "command", command: "secret-command", aggregatedOutput: "secret-output", status: "completed", exitCode: 0 },
    { type: "mcpToolCall", id: "tool", arguments: { secret: "secret-argument" } },
    { type: "fileChange", id: "files", changes: [{ path: "/fixture/source.ts", diff: "secret-diff" }], status: "completed" },
  ]), null, 200);
  assert.doesNotMatch(JSON.stringify(result.events), /secret/u);
  assert.doesNotMatch(JSON.stringify(result.events), /source\.ts|Команда|Файлы/u);
  assert.equal(result.events.some(event => event.type === "progress"), false);
});

test("catalog includes legacy and API-created user tasks but excludes archived and subagent tasks", t => {
  const db = new Database(":memory:"); t.after(() => db.close());
  db.exec(`CREATE TABLE threads (id TEXT, name TEXT, title TEXT, cwd TEXT, thread_source TEXT, source TEXT, archived INTEGER, updated_at_ms INTEGER, updated_at INTEGER, is_pinned INTEGER, recency_at_ms INTEGER);
    INSERT INTO threads VALUES ('main', 'Renamed by user', 'Old title', '/fixture', 'user', 'vscode', 0, 1000, 1, 0, 1000);
    INSERT INTO threads VALUES ('api', 'Created through API', '', '/fixture', 'agent_created_thread', 'vscode', 0, 900, 1, 0, 900);
    INSERT INTO threads VALUES ('agent', 'Agent', 'Agent', '/fixture', 'subagent', 'vscode', 0, 2000, 2, 0, 2000);
    INSERT INTO threads VALUES ('archived', 'Archived', 'Archived', '/fixture', 'user', 'vscode', 1, 3000, 3, 0, 3000);
    INSERT INTO threads VALUES ('legacy-vscode', 'Legacy VS Code', '', '/fixture', NULL, 'vscode', 0, 800, 1, 0, 800);
    INSERT INTO threads VALUES ('legacy-cli', 'Legacy CLI', '', '/fixture', NULL, 'cli', 0, 700, 1, 0, 700);
    INSERT INTO threads VALUES ('legacy-exec', 'Legacy exec', '', '/fixture', NULL, 'exec', 0, 600, 1, 0, 600);
    INSERT INTO threads VALUES ('legacy-archived', 'Legacy archived', '', '/fixture', NULL, 'vscode', 1, 5000, 5, 0, 5000);
    INSERT INTO threads VALUES ('legacy-subagent', 'Legacy subagent', '', '/fixture', NULL, 'subagent', 0, 4000, 4, 0, 4000);`);
  const before = db.prepare("SELECT * FROM threads ORDER BY id").all();
  const tasks = readTaskCatalog(db);
  assert.deepEqual(tasks.map(task => [task.threadId, task.title]), [
    ["main", "Renamed by user"], ["api", "Created through API"],
    ["legacy-vscode", "Legacy VS Code"], ["legacy-cli", "Legacy CLI"], ["legacy-exec", "Legacy exec"],
  ]);
  assert.deepEqual(db.prepare("SELECT * FROM threads ORDER BY id").all(), before);
  assert.equal(tasks[0]!.hostId, "local");
});

test("session index selects the newest title even if its records arrive out of order", () => {
  const index = [
    { id: "task", thread_name: "Latest desktop title", updated_at: "2026-01-03T12:00:00Z" },
    { id: "task", thread_name: "Older title", updated_at: "2026-01-01T12:00:00Z" },
    { id: "other", thread_name: "Other task", updated_at: "2026-01-02T12:00:00Z" },
    { id: "task", thread_name: "Final desktop title", updated_at: "2026-01-03T12:00:00Z" },
  ].map(row => JSON.stringify(row)).join("\n");
  assert.deepEqual([...parseTaskTitles(index)], [["task", "Final desktop title"], ["other", "Other task"]]);
});

test("session index ignores blank, malformed and incomplete records without losing valid names", () => {
  const index = [
    JSON.stringify({ id: "task", thread_name: "Desktop title", updated_at: "2026-01-01T00:00:00Z" }),
    JSON.stringify({ id: "task", thread_name: "   ", updated_at: "2026-01-02T00:00:00Z" }),
    JSON.stringify({ id: "task", thread_name: "Invalid date", updated_at: "broken" }),
    JSON.stringify({ id: "other", thread_name: 42, updated_at: "2026-01-01T00:00:00Z" }),
    "null", "[]", "", "malformed", '{"id":"partial"',
  ].join("\n");
  assert.deepEqual([...parseTaskTitles(index)], [["task", "Desktop title"]]);
});

test("desktop index overrides SQLite names and initial prompts without changing the database", t => {
  const db = new Database(":memory:"); t.after(() => db.close());
  db.exec("CREATE TABLE threads (id TEXT, name TEXT, title TEXT, cwd TEXT, thread_source TEXT, source TEXT, archived INTEGER, updated_at_ms INTEGER, updated_at INTEGER, is_pinned INTEGER, recency_at_ms INTEGER)");
  const insert = db.prepare("INSERT INTO threads VALUES (?, ?, ?, '/fixture', 'user', 'vscode', 0, 1000, 1, 0, 1000)");
  insert.run("indexed", "Stale database name", "private initial prompt\nwith details");
  insert.run("unnamed", null, "private initial prompt\nwith details");
  insert.run("long", "  ", "x".repeat(300));
  insert.run("short", null, "Short legacy title");
  const before = db.prepare("SELECT * FROM threads ORDER BY id").all();
  const titles = parseTaskTitles(JSON.stringify({ id: "indexed", thread_name: "Renamed in desktop", updated_at: "2026-01-01T00:00:00Z" }));
  const tasks = readTaskCatalog(db, 100, titles);
  const names = new Map(tasks.map(task => [task.threadId, task.title]));
  assert.equal(names.get("indexed"), "Renamed in desktop");
  assert.equal(names.get("unnamed"), "Без названия · unnamed");
  assert.equal(names.get("long"), "Без названия · long");
  assert.equal(names.get("short"), "Short legacy title");
  assert.doesNotMatch(JSON.stringify(tasks), /private initial prompt/u);
  assert.deepEqual(db.prepare("SELECT * FROM threads ORDER BY id").all(), before);
});


test("native questions distinguish blocking requests, async questions, and approvals", () => {
  const snapshot = { ...state([{ type: "agentMessage", id: "ask-1", delivery: "async", text: "", questions: [{ title: "Choose", options: ["One", "Two"] }] }]),
    requests: [questionRequest, { ...questionRequest, id: 43, completed: true }, { id: 99, method: "item/commandExecution/requestApproval", params: {} }] };
  const questions = pendingCodexQuestions(snapshot);
  assert.equal(questions.length, 2);
  assert.equal(questions[0]!.requestId, 42);
  assert.equal(questions[1]!.kind, "async");
  const q = questions[1]!.questions[0]!;
  assert.equal(q.id, JSON.stringify(["request_user_input_async", "ask-1", 0]));
  const text = asyncQuestionReply([{ questionItemId: q.id, question: q.title, answer: "Two" }]);
  assert.equal(parseAsyncQuestionReply([{ type: "text", text }])[0]!.answer, "Two");
  const asyncItem = { type: "agentMessage", id: "ask-1", delivery: "async", text: "", questions: [{ title: "Choose", options: ["One", "Two"] }] };
  assert.equal(pendingCodexQuestions(state([asyncItem, { type: "steeringUserMessage", status: "pending", input: [{ type: "text", text }] }])).length, 1);
  assert.equal(pendingCodexQuestions(state([asyncItem, { type: "steeringUserMessage", status: "accepted", input: [{ type: "text", text }] }])).length, 0);
  assert.equal(pendingCodexQuestions(state([asyncItem], "completed")).length, 0);
  assert.equal(taskDetails(state([asyncItem])).status, "running");
});

test("a Desktop async notification reaches VK during the turn without question controls", async t => {
  const s = runtimeSetup(t);
  s.store.setBindingDisplayMode(s.binding.id, "final-only");
  const old = { type: "agentMessage", id: "previous-notice", delivery: "async", phase: "final_answer",
    text: "Previous notification", questions: null, completedAtMs: 1_500 };
  const live = { ...old, id: "notice", text: "The run is still active.", completedAtMs: 2_500 };
  const baseline = observeTaskState(state([old]), null, 2_000);
  const observed = observeTaskState(state([old, live]), baseline.checkpoint, 3_000);
  assert.deepEqual(observed.questions, []);
  assert.deepEqual(observed.events.filter(event => event.type !== "status"), [
    { type: "message", id: "notice", turnId: "fixture-turn", text: live.text },
  ]);
  assert.equal(observed.details.status, "running");
  assert.deepEqual(observeTaskState(state([old, live]), observed.checkpoint, 4_000).events, []);
  const mirror = new TaskMirror(s.store);
  mirror.acceptObservation(s.binding.id, observed.events, observed.inputTurnIds);
  mirror.acceptObservation(s.binding.id, observed.events, observed.inputTurnIds);
  await tickAndObserveDelivery(s.runtime, false);
  assert.deepEqual(s.sent.filter(item => item.peerId === s.peerId), [{ peerId: s.peerId, view: { text: live.text } }]);
  assert.deepEqual(s.store.finalDeliveries(s.binding.id, "fixture-turn"), []);
});

test("an upgraded Desktop checkpoint does not replay previously delivered async text", () => {
  const old = { type: "agentMessage", id: "previous-notice", delivery: "async", phase: "final_answer",
    text: "Previously shown as a question", questions: null, completedAtMs: 1_500 };
  const legacyCheckpoint = { since: 1_000, lastObservedAt: 2_000, activeAtAttach: ["fixture-turn"], seen: {} };
  const observed = observeTaskState(state([old]), legacyCheckpoint, 3_000);
  assert.equal(observed.events.some(event => event.type === "message"), false);
  assert.deepEqual(observed.questions, []);
});

test("blocking question answers use the owner request ID and native answer map", async () => {
  const server = new Server(); server.dataState = { ...state(), requests: [questionRequest] };
  const desktop = new ConnectedDesktopTasks({ listTasks: async () => [{ ...ref, title: "Fixture", workspace: "/fixture", updatedAt: 1 }], listProjects: async () => [] }, () => new DesktopIpcClient(() => server, 100));
  let gated = false;
  await desktop.answerQuestions(ref, pendingCodexQuestions(server.dataState)[0]!, { choice: "custom answer" }, "answer-op", async () => { gated = true; });
  assert.ok(gated);
  const write = server.received.find(m => m.method === "thread-follower-submit-user-input")!;
  assert.equal(write.version, 1);
  assert.deepEqual(write.params, { conversationId: ref.threadId, requestId: 42, response: { answers: { choice: { answers: ["custom answer"] } } } });
  assert.equal(server.received.some(m => m.method === "thread-follower-start-turn" || m.method === "thread-follower-steer-turn"), false);
});

test("async answers use Codex's question-reply envelope and never start a new turn", async () => {
  const server = new Server(); server.dataState = state([{ type: "agentMessage", id: "async-q", delivery: "async", text: "", questions: [{ title: "Question?" }] }]);
  const question = pendingCodexQuestions(server.dataState)[0]!;
  const desktop = new ConnectedDesktopTasks({ listTasks: async () => [{ ...ref, title: "Fixture", workspace: "/fixture", updatedAt: 1 }], listProjects: async () => [] }, () => new DesktopIpcClient(() => server, 100));
  const questionId = JSON.stringify(["request_user_input_async", "async-q", 0]);
  await desktop.answerQuestions(ref, question, { [questionId]: "Yes" }, "async-op", async () => {});
  const write = server.received.find(m => m.method === "thread-follower-steer-turn")!;
  const p = write.params as IpcObject;
  assert.equal(p.clientUserMessageId, "async-op");
  assert.deepEqual(parseAsyncQuestionReply(p.input), [{ questionItemId: questionId, question: "Question?", answer: "Yes" }]);
  assert.equal(server.received.some(m => m.method === "thread-follower-start-turn"), false);
});

test("a new task outside a control profile cannot steer or resume a different owner turn", async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), "vkodex-control-input-"));
  const file = path.join(home, "vkodex.sqlite");
  const store = new BridgeStore(file);
  t.after(async () => { store.close(); await rm(home, { recursive: true }); });
  store.assertOwner(101, 202);
  store.assertPrimaryHome(os.tmpdir());
  const { sourceId } = bindingSource(file, home);
  const bind = (chat: number) => {
    const task = { ...ref, sourceId, threadId: randomUUID(), title: "Work", workspace: home, updatedAt: 1,
      rolloutPath: path.join(home, "sessions", chat + ".jsonl") };
    store.setChat(store.ensureBinding(task).id, 2_000_000_000 + chat, chat);
    return task;
  };
  const selected = bind(14);
  const routes = new CompanionRoutes([{ protocol: 1, home, client: "VS Code", port: 18889,
    token: randomBytes(32).toString("base64url"), threads: [selected.threadId], allowGoalResume: true,
    bindingSource: controlBindingSource(file, home, selected.threadId, 2_000_000_014) }], [{ id: sourceId, home }],
    () => ({ async start() { assert.fail("unexpected connection"); }, async request() { assert.fail("unexpected RPC"); },
      onNotification: () => () => {}, onServerRequest() {}, async close() {} }), file);
  try {
    const task = bind(15);
    assert.equal(routes.forTask(task), undefined);
    for (const kind of ["steer", "answer", "restart", "start"] as const) await t.test(kind, async () => {
      const server = new Server();
      const items = kind === "answer" ? [{ type: "agentMessage", id: "async-q", delivery: "async", text: "", questions: [{ title: "Question?" }] }] : [];
      server.dataState = { ...state(items, kind === "restart" ? "interrupted" : kind === "start" ? "completed" : "inProgress"),
        id: task.threadId, rolloutPath: task.rolloutPath };
      server.onFollow = () => server.snapshot(11, server.ownerId, task.threadId);
      const desktop = new ConnectedDesktopTasks({ listTasks: async () => [task], listProjects: async () => [] },
        () => new DesktopIpcClient(() => server, 100), undefined, undefined, undefined, { companions: routes });
      // The owner has moved on but its next snapshot has not reached the follower.
      const beforeSend = async () => {
        server.dataState = { ...task, id: task.threadId, turns: [{ turnId: "manual", turnStartedAtMs: 200,
          status: kind === "restart" ? "completed" : "inProgress", items: [] }] };
      };
      const input = { task, text: "One prompt", operationId: "op" };
      if (kind === "start") {
        assert.deepEqual(await desktop.submitWithReceipt(input), { mode: "start", turnId: "next-turn" });
        return;
      }
      const refused = (err: unknown) => err instanceof ActionRejectedError && /Companion/u.test(err.message);
      if (kind === "answer") {
        const question = pendingCodexQuestions(server.dataState)[0]!;
        await assert.rejects(desktop.answerQuestions(task, question, { [question.questions[0]!.id]: "Yes" }, "reply", beforeSend), refused);
      } else if (kind === "restart") {
        await assert.rejects(desktop.submitWithReceipt({ ...input, restartTurnId: "fixture-turn", beforeSend }), refused);
      } else {
        await assert.rejects(desktop.submitConnectedWithReceipt({ ...input, beforeSend }), refused);
      }
      assert.equal(server.received.some(m => m.method === "thread-follower-steer-turn" || m.method === "thread-follower-start-turn"), false);
    });
  } finally { await routes.close(); }
});

test("closed or changed native questions cannot become ordinary prompts", async () => {
  for (const changed of [false, true]) {
    const server = new Server();
    const question = pendingCodexQuestions({ ...state(), requests: [questionRequest] })[0]!;
    server.dataState = { ...state(), requests: changed ? [{ ...questionRequest, params: { ...questionRequest.params, questions: [{ id: "choice", question: "Changed question?", options: [] }] } }] : [] };
    const desktop = new ConnectedDesktopTasks({ listTasks: async () => [{ ...ref, title: "Fixture", workspace: "/fixture", updatedAt: 1 }], listProjects: async () => [] }, () => new DesktopIpcClient(() => server, 100));
    await assert.rejects(desktop.answerQuestions(ref, question, { choice: "Yes" }, "op", async () => {}), ActionRejectedError);
    assert.equal(server.received.some(m => String(m.method).startsWith("thread-follower-")), false);
  }
});

test("task state diagnostics distinguish explicit route evidence from unknown and advance local generation", async () => {
  let attempt = 0;
  let now = 100;
  const transport: TaskStateTransport = {
    subscribe(task) {
      const kind = attempt++ === 0 ? "native-observer" as const : "unknown" as const;
      return { task, start: async () => {}, verifyOwner: async () => {},
        diagnostic: () => kind === "native-observer" ? { kind, nativeOwnerClientId: "native-owner" } : { kind }, close: () => {} };
    }, close() {},
  };
  const connections = new TaskStateConnections(transport, () => now);
  const pending = connections.connect("binding", ref, () => {}, () => {});
  assert.deepEqual(connections.diagnostic("binding"), { kind: "unknown", routeGeneration: 1 });
  await pending;
  assert.deepEqual(connections.diagnostic("binding"), { kind: "native-observer", nativeOwnerClientId: "native-owner", routeGeneration: 1 });
  now += 45_001;
  assert.deepEqual(connections.diagnostic("binding"), { kind: "unknown", routeGeneration: 1 }, "stale verification cannot retain route evidence");
  await connections.connect("binding", { ...ref, threadId: "replacement" }, () => {}, () => {});
  assert.deepEqual(connections.diagnostic("binding"), { kind: "unknown", routeGeneration: 2 });
  await connections.stop();
});

test("task state owner evidence is reverified after the wall clock moves backwards", async () => {
  let now = 1_000;
  let verifications = 0;
  const transport: TaskStateTransport = {
    subscribe(task) {
      return { task, start: async () => {}, verifyOwner: async () => { verifications++; },
        diagnostic: () => ({ kind: "native-observer" }), close: () => {} };
    }, close() {},
  };
  const connections = new TaskStateConnections(transport, () => now);
  await connections.connect("binding", ref, () => {}, () => {});
  assert.equal(connections.connected("binding"), true);
  now = 999;
  assert.equal(connections.connected("binding"), false);
  assert.deepEqual(connections.diagnostic("binding"), { kind: "unknown", routeGeneration: 1 });
  connections.maintain("binding");
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(verifications, 1);
  assert.equal(connections.connected("binding"), true);
  await connections.stop();
});

test("task state reconnect gate does not remain delayed after the wall clock moves backwards", () => {
  let now = 1_000;
  const transport: TaskStateTransport = { subscribe: () => { throw new Error("unused"); }, close() {} };
  const connections = new TaskStateConnections(transport, () => now);
  connections.postpone("binding", 30_000);
  assert.equal(connections.canAttempt("binding"), false);
  now = 999;
  assert.equal(connections.canAttempt("binding"), true);
  connections.postpone("binding", 30_000);
  now = 30_998;
  assert.equal(connections.canAttempt("binding"), false);
  now = 30_999;
  assert.equal(connections.canAttempt("binding"), true);
});

test("Desktop state stream reports native observer route and only its discovered native owner id", async t => {
  const server = new Server(); const client = new DesktopIpcClient(() => server, 100); t.after(() => client.close());
  const transport = new DesktopTaskStateTransport(client); t.after(() => transport.close());
  server.ownerId = "native-owner"; server.onFollow = () => server.snapshot();
  const stream = transport.subscribe(ref, () => {}, () => {});
  await stream.start();
  assert.deepEqual(stream.diagnostic?.(), { kind: "native-observer", nativeOwnerClientId: "native-owner" });
  stream.close();
  assert.deepEqual(stream.diagnostic?.(), { kind: "unknown" });
});
