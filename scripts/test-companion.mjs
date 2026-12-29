// Integration test with an isolated, account-free primary over stdio and the
// VKodex bridge on the authenticated, restricted secondary connection.
import { createServer } from "node:http";
import { createServer as tcp } from "node:net";
import { spawn, execFileSync } from "node:child_process";
import { once } from "node:events";
import { randomBytes, randomUUID, createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { writeFileSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, isAbsolute } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
import { gunzipSync, zstdDecompressSync } from "node:zlib";

const repo = fileURLToPath(new URL("../", import.meta.url));
const [exe, historyMode = "paginated", client = "primary-local-test"] = process.argv.slice(2);
const goalTest = process.argv.slice(5).includes("--goal-resume");
const questionTest = process.argv.slice(5).includes("--question-race");
// Both pinned clients have the async question tool in this local catalog entry.
// All completions still come from the loopback fixture.
const questionModel = "gpt-6.2-sol";
const editTest = process.argv.slice(5).includes("--last-text-edit");
const controlTest = process.argv.slice(5).includes("--control-chat");
const fixedControl = process.argv.slice(5).includes("--fixed-threads");
const crashDuringEdit = process.argv.slice(5).includes("--crash-before-admission");
const afterAnswer = process.argv.slice(5).includes("--after-answer");
const standalone = process.argv.slice(5).includes("--standalone");
assert(isAbsolute(exe) && isAbsolute(repo));
assert(["paginated", "legacy"].includes(historyMode));
assert(!questionTest || (!goalTest && !editTest && historyMode === "paginated"), "Questions require a separate paginated test");
assert(!editTest || (!goalTest && historyMode === "paginated"), "Edits require a separate paginated test");
assert(editTest || !(crashDuringEdit || afterAnswer), "Edit options require --last-text-edit");
assert(!controlTest || editTest || goalTest, "A control chat test needs an operation");
assert(!fixedControl || controlTest, "The fixed list requires a control chat");
import { companionRpc, CompanionRoutes } from "../dist/src/desktop/companion.js";
import { companionSpec } from "../dist/src/desktop/companion-profile.js";
import { bindingSource, controlBindingSource } from "../dist/src/desktop/companion-bindings.js";
import { BridgeStore } from "../dist/src/bridge/store.js";
import { TaskPanels } from "../dist/src/bridge/panels.js";
import { AccessGate, DeliveryWorker } from "../dist/src/bridge/delivery.js";
import { TaskManager } from "../dist/src/bridge/manager.js";
import { ConnectedDesktopTasks } from "../dist/src/desktop/desktop-tasks.js";
import { DesktopTaskStateTransport } from "../dist/src/desktop/state-transport.js";
import { createDesktopRouting } from "../dist/src/desktop/desktop-routing.js";
import { observeAppServerTaskState } from "../dist/src/codex/app-server-task-state.js";
import { AppServerUncertainError } from "../dist/src/codex/app-server-connection.js";
import { asyncQuestionReply, parseAsyncQuestionReply } from "../dist/src/core/codex-questions.js";
const checks = [];
function check(name, condition, details = undefined) {
  if (!condition) throw Error("FAILED: " + name + " " + JSON.stringify(details ?? ""));
  checks.push(name);
  console.log("PASS", name, details === undefined ? "" : JSON.stringify(details));
}
async function until(name, pred, ms = 7000, interval = 25) {
  const now = Date.now();
  while (Date.now() - now < ms) {
    if (pred()) return;
    await delay(interval);
  }
  throw Error("Timeout: " + name);
}
async function bind(server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return server.address().port;
}
const temp = realpathSync.native(tmpdir());
const root = mkdtempSync(join(temp, "vkodex-mock-"));
// Include setup failures before the mock and the stdio client are started.
process.once("exit", () => {
  const resolved = realpathSync.native(root);
  assert.equal(dirname(resolved), temp);
  assert.equal(resolved, root);
  rmSync(resolved, { recursive: true, force: true, maxRetries: 5 });
});
const home = join(root, "codex-home"),
  wd = join(root, "empty-workspace");
for (const d of [home, wd, "roaming", "local", "tmp"].map((x) => (isAbsolute(x) ? x : join(root, x)))) mkdirSync(d);
const env = {};
for (const k of [
  "SystemRoot",
  "WINDIR",
  "PATH",
  "PATHEXT",
  "ComSpec",
  "PROCESSOR_ARCHITECTURE",
  "NUMBER_OF_PROCESSORS",
  "SYSTEMDRIVE",
])
  if (process.env[k]) env[k] = process.env[k];
Object.assign(env, {
  CODEX_HOME: home,
  HOME: root,
  USERPROFILE: root,
  APPDATA: join(root, "roaming"),
  LOCALAPPDATA: join(root, "local"),
  TEMP: join(root, "tmp"),
  TMP: join(root, "tmp"),
  NO_PROXY: "127.0.0.1,localhost",
  HTTP_PROXY: "http://127.0.0.1:1",
  HTTPS_PROXY: "http://127.0.0.1:1",
  ...(standalone ? { RUST_MIN_STACK: "8388608" } : {}),
});
const version = execFileSync(exe, ["--version"], { env, cwd: wd, windowsHide: true }).toString().trim();
console.log("Testing", version, "history", historyMode, "Node", process.version);
const calls = [];
let nextQuestion;
const lateCallId = "call_" + randomUUID();
let serial = 0,
  instant = false;
function reply(res, id) {
  if (res.destroyed || res.writableEnded) return;
  const item = nextQuestion ? {
    type: "function_call",
    namespace: "functions",
    name: "request_user_input_async",
    call_id: "call_test_" + nextQuestion,
    arguments: JSON.stringify({ questions: [{ title: "Check card?", options: ["One", "Two"] }] }),
  } : {
    type: "message",
    role: "assistant",
    id: "msg_" + id,
    status: "completed",
    content: [{ type: "output_text", text: "test-ack", annotations: [] }],
  };
  nextQuestion = undefined;
  res.write("data: " + JSON.stringify({ type: "response.output_item.done", output_index: 0, item }) + "\n\n");
  res.end(
    "data: " +
      JSON.stringify({
        type: "response.completed",
        response: { id: "resp_" + id, status: "completed", output: [item] },
      }) +
      "\n\n",
  );
}
const mock = createServer(async (req, res) => {
  if (req.method !== "POST" || !req.url.split("?")[0].endsWith("/responses")) {
    res.writeHead(404);
    res.end();
    return;
  }
  const chunks = [];
  for await (const ch of req) chunks.push(ch);
  let bytes = Buffer.concat(chunks);
  if (req.headers["content-encoding"] === "gzip") bytes = gunzipSync(bytes);
  if (req.headers["content-encoding"] === "zstd") bytes = zstdDecompressSync(bytes);
  const body = JSON.parse(bytes.toString()),
    n = ++serial;
  const text = JSON.stringify(body.input);
  const labels = [
    "history-seed", "after-compaction", "alpha-origin", "bravo-steer", "charlie-next", "delta-alone", "echo-return",
  ].filter((label) => text.includes(label));
  calls.push({
    n, labels, hasLateOutput: text.includes(lateCallId), model: body.model, res, reply: () => reply(res, n),
  });
  console.log("Local mock", n, labels.join(","));
  res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
  res.write(
    "data: " +
      JSON.stringify({
        type: "response.created",
        response: { id: "resp_" + n, status: "in_progress", output: [] },
      }) +
      "\n\n",
  );
  if (instant || nextQuestion) reply(res, n);
});
const mockUrl = "http://127.0.0.1:" + (await bind(mock));
writeFileSync(
  join(home, "config.toml"),
  [
    questionTest ? 'model = "' + questionModel + '"' : 'model = "mock-model"',
    'approval_policy = "on-request"',
    'sandbox_mode = "read-only"',
    'chatgpt_base_url = "' + mockUrl + '/backend-api"',
    'model_provider = "mock_provider"',
    "[model_providers.mock_provider]",
    'name = "Local mock"',
    'base_url = "' + mockUrl + '/v1"',
    'wire_api = "responses"',
    "request_max_retries = 0",
    "stream_max_retries = 0",
    ...(goalTest ? ["[features]", "goals = true"] : []),
    "[analytics]",
    "enabled = false",
    "[feedback]",
    "enabled = false",
    "",
  ].join("\n"),
);
const alloc = tcp(),
  port = await bind(alloc);
await new Promise((done) => alloc.close(done));
const token = randomBytes(32).toString("base64url");
const sha = createHash("sha256").update(token).digest("hex");
let child,
  exited,
  stderr = "",
  A,
  B,
  stream,
  executor,
  transport,
  routes;
const bound = setTimeout(() => {
  if (child?.exitCode === null) child.kill();
}, 90000);
const seenA = [],
  seenB = [],
  statuses = [],
  errors = [];
const seen = (events, method, id, status) =>
  events.some(
    (e) => e.method === method && e.params?.turn?.id === id && (!status || e.params.turn.status === status),
  );
function watch(rpc, which, events) {
  rpc.onNotification((e) => {
    events.push(e);
    if (["turn/started", "turn/completed", "thread/closed", "error"].includes(e.method))
      console.log(
        which,
        e.method,
        e.params.turn?.id?.slice(-8) ?? "",
        e.params.turn?.status ?? "",
        e.params.error?.message?.slice(0, 120) ?? "",
      );
  });
}
// Client A models just the public RPC contract, without any Desktop UI.
async function openPrimary(spec) {
  child = spawn(exe, standalone ? [] : ["app-server"], {
    env: { ...env, ...(spec ? { VKODEX_COMPANION_SPEC: JSON.stringify(spec) } : {}) },
    cwd: wd,
    windowsHide: true,
    stdio: "pipe",
  });
  const local = child;
  exited = once(local, "exit");
  local.stderr.on("data", (buf) => {
    stderr = (stderr + buf.toString()).slice(-4096);
  });
  const socket = { send: (msg) => local.stdin.write(msg + "\n") };
  const awaiting = new Map();
  let id = 0;
  createInterface({ input: local.stdout }).on("line", (buf) => {
    const e = JSON.parse(buf.toString());
    if (e.method) {
      seenA.push(e);
      return;
    }
    const req = awaiting.get(e.id);
    if (!req) return;
    awaiting.delete(e.id);
    clearTimeout(req.timer);
    if (e.error) req.reject(Error(req.method + ": " + e.error.message));
    else req.resolve(e.result);
  });
  function request(method, params) {
    return new Promise((resolve, reject) => {
      const key = ++id;
      const timer = setTimeout(() => {
        awaiting.delete(key);
        reject(Error("A timeout " + method));
      }, 8000);
      awaiting.set(key, { resolve, reject, method, timer });
      socket.send(JSON.stringify({ id: key, method, params }));
    });
  }
  await request("initialize", {
    clientInfo: { name: client, version: "0.1.0", title: "Primary synthetic client" },
    capabilities: { experimentalApi: true },
  });
  socket.send(JSON.stringify({ method: "initialized", params: {} }));
  return {
    request,
    close: async () => {
      local.stdin.end();
    },
  };
}
const txt = (text) => [{ type: "text", text, text_elements: [] }];

// Observe the isolated owner's durable handoff. Do not inject a special RPC
// or silently pass if admission has already won the race.
async function interruptPreparation(operation) {
  const { DatabaseSync } = await import("node:sqlite");
  const names = readdirSync(home).filter(name => /^state_\d+\.sqlite$/u.test(name));
  assert.equal(names.length, 1);
  const file = join(home, names[0]);
  assert.equal(realpathSync.native(file), file);
  assert.equal(dirname(realpathSync.native(root)), temp);
  const owner = child, terminal = exited;
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    db.exec("PRAGMA busy_timeout=500");
    const installed = db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='vkodex_prepared_edits_v1'");
    await until("unsubmitted edit", () => installed.get() && db.prepare(
      "SELECT 1 FROM vkodex_prepared_edits_v1 p JOIN vkodex_thread_edits_v1 e USING(operation, thread_id, fingerprint) " +
      "WHERE p.operation=? AND e.state='replaced' AND e.turn_id IS NULL",
    ).get(operation), 9000, 1);
    assert(owner === child && owner.spawnfile === exe && owner.pid > 0 && owner.exitCode === null && owner.signalCode === null);
    assert(owner.kill("SIGKILL"));
    const status = await Promise.race([terminal, delay(9000, null, { ref: false })]);
    assert(status && status[0] !== 0);
    assert(db.prepare("SELECT 1 FROM vkodex_prepared_edits_v1 WHERE operation=?").get(operation));
  } finally { db.close(); }
}

// The owner creates a durable test thread before pairing. Test both layers
// independently by issuing reads on the authenticated native connection.
async function restrictControls(profile, store, ref, bindingId) {
  if (!controlTest) return;
  await A.close();
  await exited;
  const file = profile.bindingSource.database;
  const selected = { threadId: ref.threadId, bindingId, sourceId: "" };
  profile.bindingSource = controlBindingSource(file, home, ref.threadId, 2_000_000_002);
  profile.threads = fixedControl ? [ref.threadId] : [];
  profile.allowLastTextEdit = true;
  profile.allowGoalResume = true;
  A = await openPrimary(JSON.parse(companionSpec(profile)));
  await A.request("thread/resume", { threadId: ref.threadId, excludeTurns: true });
  const fresh = await A.request("thread/start", { model: "mock-model", modelProvider: "mock_provider", historyMode, cwd: wd });
  const other = { ...ref, threadId: fresh.thread.id, title: "Other" };
  const row = store.ensureBinding(other);
  store.setChat(row.id, 2_000_000_003, 3);
  const wire = companionRpc(profile);
  const rejects = promise => assert.rejects(promise, { name: "AppServerRejectedError", code: -32600 });
  const edit = target => wire.request("edit/check", { ...target, expectedOperationId: randomUUID(), expectedTurnId: randomUUID() });
  const goal = target => wire.request("goal/snapshot", target);
  const denied = async target => {
    await rejects(goal(target));
    await rejects(edit(target));
  };
  try {
    await wire.start();
    check("selected thread has both native control checks",
      (await goal(selected)).bindingId === bindingId && (await edit(selected)).bindingId === bindingId);
    const read = threadId => wire.request("thread/read", { threadId });
    if (fixedControl) await rejects(read(other.threadId));
    else assert.equal((await read(other.threadId)).thread.id, other.threadId);
    await denied({ sourceId: "", bindingId: row.id, threadId: other.threadId });
    await denied({ ...selected, bindingId: row.id });
    check("other binding cannot inherit controls", true);
    store.setChat(bindingId, 2_000_000_004, 4);
    assert.equal((await read(ref.threadId)).thread.id, ref.threadId);
    await denied(selected);
    store.setPaused(bindingId, true);
    await rejects(read(ref.threadId));
    store.setChat(bindingId, 2_000_000_002, 2);
    await denied(selected);
    store.setPaused(bindingId, false);
    check("movement, pause and restoration checked on one native connection",
      (await goal(selected)).bindingId === bindingId && (await edit(selected)).bindingId === bindingId);
  } finally { await wire.close(); }
  return other.threadId;
}

async function checkIsolatedRecovery(profile, otherId, operationId) {
  const { DatabaseSync } = await import("node:sqlite");
  const bindingSource = controlBindingSource(profile.bindingSource.database, home, otherId, 2_000_000_003);
  const other = { ...profile, bindingSource, threads: fixedControl ? [otherId] : [] };
  A = await openPrimary(JSON.parse(companionSpec(other)));
  await A.close();
  await exited;
  const files = readdirSync(home).filter(name => /^state_\d+\.sqlite$/u.test(name));
  assert.equal(files.length, 1);
  const db = new DatabaseSync(join(home, files[0]), { readOnly: true });
  try {
    check("another control binding does not consume a prepared edit",
      !!db.prepare("SELECT 1 FROM vkodex_prepared_edits_v1 WHERE operation=?").get(operationId));
  } finally { db.close(); }
}

async function testLastTextEdit() {
  const file = join(root, "vkodex.sqlite"), peerId = 2_000_000_002;
  const access = { ownerId: 111, groupId: 222 };
  const openStore = () => {
    const store = new BridgeStore(file);
    store.assertPrimaryHome(home);
    store.assertOwner(access.ownerId, access.groupId);
    return store;
  };
  let store = openStore();
  const profile = { protocol: 1, client, home, port, token, threads: [], allowLastTextEdit: true,
    bindingSource: bindingSource(file, home) };
  const primary = () => openPrimary(JSON.parse(companionSpec(profile)));
  const forbidden = () => assert.fail("unexpected fallback or external effect");
  const sent = [], writes = [];
  const chat = {
    async sendChecked(id, view, _, claim) {
      assert.equal(id, peerId);
      await claim();
      sent.push(view);
      return { peerId, conversationMessageId: 100 + sent.length };
    },
    send: forbidden, edit: forbidden, delete: forbidden, findSent: forbidden,
  };
  let cutting = false, crashed = false, interrupted;
  const connect = async ref => {
    routes = new CompanionRoutes([profile], [{ id: "", home }], (scope, id) => {
      const wire = companionRpc(scope, id);
      return { ...wire, async request(method, params, opts) {
        if (method === "turn/start" || method === "turn/steer" || method === "edit/replace") writes.push(method);
        if (method !== "edit/replace" || !crashDuringEdit || crashed) return wire.request(method, params, opts);
        cutting = true;
        const pending = wire.request(method, params, opts).then(() => false, () => true);
        interrupted = params.operationId;
        await interruptPreparation(interrupted);
        crashed = await pending;
        throw new AppServerUncertainError();
      } };
    }, file);
    const base = new ConnectedDesktopTasks({ listTasks: async () => [ref], listProjects: async () => [] },
      forbidden, undefined, undefined, undefined, { companions: routes });
    const { tasks } = createDesktopRouting(base, { readOnly: true, subscribe: forbidden, close() {} }, [], store);
    stream = routes.forTask(ref).states.subscribe(ref, () => {}, error => { if (!cutting) assert.fail(error); });
    await stream.start();
    await stream.verifyOwner();
    return new TaskManager(access, tasks, chat, store, new AccessGate(access, store));
  };
  try {
    A = await primary();
    const start = await A.request("thread/start", { model: "mock-model", modelProvider: "mock_provider", historyMode, cwd: wd });
    const threadId = start.thread.id;
    const ref = { hostId: "local", threadId, title: "Edit fixture", workspace: wd, updatedAt: 1 };
    const history = async () => (await A.request("thread/turns/list", { threadId, limit: 10, itemsView: "full", sortDirection: "desc" })).data;
    const complete = id => until("completed", () => seen(seenA, "turn/completed", id, "completed"), 12000);
    const manual = async text => (await A.request("turn/start", { threadId, input: txt(text) })).turn.id;
    instant = true;
    const seed = await manual("history-seed");
    await complete(seed);
    const { id } = store.ensureBinding(ref);
    store.setChat(id, peerId, 2);
    const otherId = await restrictControls(profile, store, ref, id);
    let manager = await connect(ref);
    const original = { peerId, senderId: access.ownerId, eventId: "message:41", text: "alpha-origin" };
    instant = afterAnswer;
    await manager.handle(original);
    const first = store.editableRequest(id);
    check("original VK request has one native turn", first?.mode === "start" && first.turnId && first.operationId);
    await until("original reaches model", () => calls.length === 2 && seen(seenA, "turn/started", first.turnId));
    if (afterAnswer) await complete(first.turnId);
    check("requested edit boundary", (await history())[0].status === (afterAnswer ? "completed" : "inProgress"));
    instant = true;
    const change = { ...original, eventId: "message-edit:41:17", editOfMessageId: 41, vkEditedAt: 17, text: "charlie-next" };
    await manager.handle(change);
    if (crashDuringEdit) {
      const key = JSON.stringify([peerId, change.eventId]);
      check("crash retained the uncertain revision", crashed && calls.length === 2 && store.inputState(key) === "uncertain");
      stream.close();
      await routes.close();
      store.close();
      store = openStore();
      cutting = false;
      if (controlTest) await checkIsolatedRecovery(profile, otherId, interrupted);
      A = await primary();
      const resumed = await A.request("thread/resume", { threadId, excludeTurns: true });
      assert.equal(resumed.thread.id, threadId);
      assert.deepEqual((await history()).map(turn => turn.id), [first.turnId, seed]);
      manager = await connect(ref);
      await manager.reconcileEdits();
      const saved = store.editableRequest(id);
      check("restored the original without replay", saved?.mode === "start" && saved.turnId === first.turnId
        && saved.operationId === first.operationId && saved.text === original.text && saved.vkEditedAt === 17
        && !saved.pendingEdit && !store.isReplacedTurn(store.byPeer(peerId), first.turnId) && store.inputState(key) === "done");
      await new DeliveryWorker(chat, store, new AccessGate(access, store), 0, Date.now, 100).flush();
      assert.equal(sent.filter(view => view.text?.startsWith("В Codex сохранился исходный запрос.")).length, 1);
      await manager.handle({ ...change, eventId: "message-edit:41:late" });
      assert.deepEqual(writes, ["turn/start", "edit/replace"]);
      await manager.handle({ ...change, text: "echo-return", vkEditedAt: 18, eventId: "message-edit:41:18" });
    }
    const replacement = store.editableRequest(id);
    check("confirmed exactly one new turn", replacement?.mode === "start" && replacement.turnId !== first.turnId
      && replacement.operationId !== first.operationId && store.isReplacedTurn(store.byPeer(peerId), first.turnId));
    await complete(replacement.turnId);
    await manager.handle(change);
    assert.deepEqual(writes, ["turn/start", "edit/replace", ...(crashDuringEdit ? ["edit/replace"] : [])]);
    const turns = await history();
    assert.deepEqual(turns.map(turn => turn.id), [replacement.turnId, seed]);
    const inputs = turns[0].items.filter(item => item.type === "userMessage" || item.type === "steeringUserMessage");
    check("replacement keeps the original position", inputs.length === 1 && inputs[0].clientId === replacement.operationId
      && calls.length === 3 && calls[2].labels.includes(crashDuringEdit ? "echo-return" : "charlie-next")
      && !calls[2].labels.includes("alpha-origin") && (!crashDuringEdit || !calls[2].labels.includes("charlie-next")));
    stream.close();
    await routes.close();
    await complete(await manual("delta-alone"));
    check("manual input still works after disconnect", calls.length === 4 && calls[3].labels.includes("delta-alone"));
  } finally { store.close(); }
}

async function testGoalResume() {
  const file = join(root, "vkodex.sqlite");
  let store = new BridgeStore(file);
  let dropNextStart = false;
  let lostTurn;
  const access = { ownerId: 111, groupId: 222 };
  store.assertPrimaryHome(home);
  store.assertOwner(access.ownerId, access.groupId);
  const profile = { protocol: 1, client, home, port, token, threads: [], allowGoalResume: true,
    bindingSource: bindingSource(file, home) };
  const peerId = 2_000_000_002;
  const forbidden = () => assert.fail("unexpected fallback, prompt or VK transport");
  const openBridge = (profile) => {
    routes = new CompanionRoutes([profile], [{ id: "", home }], (scope, threadId) => {
      const rpc = companionRpc(scope, threadId);
      return { ...rpc, async request(method, params, options) {
        const response = await rpc.request(method, params, options);
        if (dropNextStart && method === "goal/resume" && response.state === "started") {
          dropNextStart = false;
          lostTurn = response.turnId;
          throw new AppServerUncertainError();
        }
        return response;
      } };
    }, file);
    const base = new ConnectedDesktopTasks({ listTasks: async () => [], listProjects: async () => [] },
      forbidden, undefined, undefined, { get: forbidden, set: forbidden, clear: forbidden }, { companions: routes });
    const { tasks } = createDesktopRouting(base, { readOnly: true, subscribe: forbidden, close() {} }, [], store);
    const panels = new TaskPanels(access, tasks, {}, store, new AccessGate(access, store));
    return { tasks, panels };
  };
  try {
    A = await openPrimary(JSON.parse(companionSpec(profile)));
    const fresh = await A.request("thread/start", { model: "mock-model", modelProvider: "mock_provider", historyMode, cwd: wd });
    const threadId = fresh.thread.id;
    const ref = { hostId: "local", threadId, title: "Fixture", workspace: wd, updatedAt: 1 };
    const row = store.ensureBinding(ref);
    store.setChat(row.id, peerId, 2);
    const key = "goal-continuation:" + row.id;
    const input = text => ({ peerId, senderId: access.ownerId, eventId: randomUUID(), text });
    const objective = "Complete the isolated test";
    const readProof = async () => {
      const snapshot = await tasks.goalForPanel(ref, row.id);
      assert.ok(snapshot?.resumeProof);
      return snapshot.resumeProof;
    };
    const expectRejected = async (proof, reason) => {
      const operationId = randomUUID();
      const before = calls.length;
      await assert.rejects(tasks.activateGoalWithReceipt(ref, operationId, { proof, assertCurrent() {} }), reason);
      const result = await tasks.goalResumeResult(ref, operationId, proof);
      check("refusal has its own durable outcome without a model request", result.state === "declined" && before === calls.length);
    };
    instant = true;
    const seed = (await A.request("turn/start", { threadId, input: txt("history-seed") })).turn.id;
    await until("saved thread", () => seen(seenA, "turn/completed", seed, "completed"));
    instant = false;
    await restrictControls(profile, store, ref, row.id);
    const { panels, tasks } = openBridge(profile);
    const updates = [];
    const observer = routes.forTask(ref).states.subscribe(ref, state => updates.push(state), assert.fail);
    await observer.start();
    await observer.verifyOwner();
    const resumeButton = async () => {
      await panels.text(input("/goal"));
      const button = store.pendingDeliveries().at(-1)?.view.buttons?.find(b => b.label === "Возобновить");
      assert.ok(button, "resume button missing");
      const action = store.scopedAction(button.action, peerId, false);
      return () => panels.action({ ...input(""), action: button.action }, action);
    };
    const swapControls = process.argv.slice(5).includes("--swap-goal-controls");
    let marker;
    for (const status of ["paused", "blocked"]) {
      const baseline = await A.request("thread/goal/set", { threadId, objective, status, tokenBudget: 100000, origin: "user" });
      check("primary set " + status, baseline.goal.status === status);
      if (status === "paused") {
        const stale = await readProof();
        await A.request("thread/goal/set", { threadId, status: "blocked", origin: "user" });
        await A.request("thread/goal/set", { threadId, status, origin: "user" });
        await expectRejected(stale, /изменилась/u);
        // A settings update can clear the native continuation's previous turn
        // ID. The card must still expire even if both observed IDs are null.
        for (const changeSettings of [false, true]) {
          if (changeSettings) await A.request("thread/settings/update", { threadId, effort: "high" });
          const click = await resumeButton();
          const proof = await readProof();
          const initialCalls = calls.length;
          instant = true;
          const manual = await A.request("turn/start", { threadId, input: txt("delta-alone") });
          await until("intervening manual turn", () => seen(seenA, "turn/completed", manual.turn.id, "completed"));
          instant = false;
          if (changeSettings) await A.request("thread/settings/update", { threadId, effort: "medium" });
          await assert.rejects(click(), /изменилась/u);
          await expectRejected(proof, /изменилась/u);
          const untouched = (await A.request("thread/goal/get", { threadId })).goal;
          check("old card cannot restart after manual input" + (changeSettings ? " and settings changes" : ""),
            untouched.status === "paused" && untouched.objective === objective &&
            !store.getValue(key) && calls.length === initialCalls + 1);
        }
      }
      const before = calls.length;
      dropNextStart = status === "blocked" && process.argv.slice(5).includes("--drop-goal-reply");
      if ((status === "paused") !== swapControls) {
        const click = await resumeButton();
        await click();
      } else {
        assert.ok(await panels.text(input("/goal resume")));
      }
      marker = store.getValue(key);
      if (lostTurn) {
        check("dropped acknowledgment remains uncertain", marker?.phase === "uncertain" && !marker.receipt);
      } else {
        check(status + " native receipt", marker?.phase === "accepted" && marker.receipt?.mode === "started",
          { phase: marker?.phase, mode: marker?.receipt?.mode });
      }
      const turnId = lostTurn ?? marker.receipt.turnId;
      await until("exact primary turn and model request", () => seen(seenA, "turn/started", turnId) && calls.length > before);
      await until("exact turn on bridge stream", () => updates.some(s => s.turns.some(turn => turn.id === turnId)));
      if (!lostTurn) {
        const receipt = await tasks.goalResumeResult(ref, marker.operationId, marker.proof);
        assert.deepEqual(receipt, { state: "started", turnId });
      }
      const active = (await A.request("thread/goal/get", { threadId })).goal;
      check(status + " preserves goal and starts once", active.status === "active" && active.objective === objective
        && active.tokenBudget === baseline.goal.tokenBudget && active.createdAt === baseline.goal.createdAt
        && active.tokensUsed >= baseline.goal.tokensUsed && calls.length === before + 1);
      // Pause while the mock holds the model response so automatic continuation cannot race the next test.
      await A.request("thread/goal/set", { threadId, status: "paused", origin: "user" });
      await expectRejected(await readProof(), /уже выполняется/u);
      calls.at(-1).reply();
      await until("goal turn completed", () => seen(seenA, "turn/completed", turnId, "completed"));
      assert.equal(calls.length, before + 1);
    }
    observer.close();
    await routes.close();
    await A.close();
    await exited;
    store.close();
    store = new BridgeStore(file);
    store.assertPrimaryHome(home);
    store.assertOwner(access.ownerId, access.groupId);
    const disabled = { ...profile, allowGoalResume: false };
    A = await openPrimary(JSON.parse(companionSpec(disabled)));
    await A.request("thread/resume", { threadId });
    const reopened = openBridge(disabled);
    if (lostTurn) {
      await reopened.panels.tick();
      const saved = store.getValue(key);
      check("restart reconciles exactly one lost goal receipt in the owner outbox",
        saved?.phase === "accepted" && saved.operationId === marker.operationId &&
        saved.receipt.turnId === lostTurn && store.pendingDeliveries().filter(d => d.peerId === access.ownerId).length === 1);
      marker = saved;
    }
    const result = await reopened.tasks.goalResumeResult(ref, marker.operationId, marker.proof);
    check("read original result after both sides restarted with activation disabled",
      result.state === "started" && result.turnId === marker.receipt.turnId);
    await routes.close();
    instant = true;
    const manual = (await A.request("turn/start", { threadId, input: txt("delta-alone") })).turn.id;
    await until("primary manual input", () => seen(seenA, "turn/completed", manual, "completed"));
    check("primary retains control after disconnect", calls.length === 6);
  } finally {
    await routes?.close();
    store.close();
  }
}

// A and the restricted companion share one native owner. Inject an answer
// between the last history read and the write, then reverse the client order.
async function testQuestionRace() {
  A = await openPrimary();
  const { thread } = await A.request("thread/start", { model: questionModel, modelProvider: "mock_provider", historyMode, cwd: wd });
  const threadId = thread.id;
  const task = { hostId: "local", threadId };
  instant = true;
  const seed = await A.request("turn/start", { threadId, input: txt("history-seed") });
  await until("seed", () => seen(seenA, "turn/completed", seed.turn.id, "completed"));
  await A.close();
  await exited;
  instant = false;
  const profile = { protocol: 1, client, home, port, token, threads: [threadId] };
  A = await openPrimary({ protocol: 1, client, home, port, tokenSha256: sha, threads: [threadId] });
  await A.request("thread/resume", { threadId, model: questionModel, modelProvider: "mock_provider" });
  B = companionRpc(profile);
  await B.start();
  let beforeSteer;
  const send = B.request.bind(B);
  B.request = async (method, ...args) => {
    if (method === "turn/steer" && beforeSteer) {
      const respond = beforeSteer;
      beforeSteer = undefined;
      await respond();
    }
    return send(method, ...args);
  };
  routes = new CompanionRoutes([profile], [{ home, id: "", owner: "client" }], () => B);
  const desktop = new ConnectedDesktopTasks(
    { listTasks: async () => [task], listProjects: async () => [] },
    () => assert.fail("unexpected IPC fallback"), undefined, undefined, undefined, { companions: routes },
  );
  for (const first of ["primary", "companion", "concurrent"]) {
    const start = calls.length;
    nextQuestion = first;
    const { turn } = await A.request("turn/start", { threadId, input: txt("ask-" + first) });
    await until("waiting after question", () => calls.length >= start + 2 || seen(seenA, "turn/completed", turn.id));
    const pending = await desktop.pendingQuestions(task);
    assert.equal(pending.length, 1);
    const card = pending[0];
    assert.equal(card.turnId, turn.id);
    assert.equal(card.questions.length, 1);
    // Simulate a delayed request after the primary won the idle-to-running
    // race. A secondary start must not silently steer this live turn.
    if (first === "primary") {
      const refused = { name: "AppServerRejectedError", code: -32600 };
      await assert.rejects(B.request("turn/start", {
        threadId, clientUserMessageId: randomUUID(), input: txt("delayed-vk-start"),
      }), refused);
      await assert.rejects(B.request("turn/interrupt", { threadId, turnId: seed.turn.id }), refused);
      assert.equal(seen(seenA, "turn/completed", turn.id), false);
    }
    const q = card.questions[0];
    const steer = (rpc, answer) => rpc.request("turn/steer", {
      threadId, expectedTurnId: turn.id, clientUserMessageId: randomUUID(),
      input: txt(asyncQuestionReply([{ questionItemId: q.id, question: q.title, answer }])),
    });
    const answer = () => desktop.answerQuestions(task, card, { [q.id]: "from-companion" }, randomUUID(), async () => {});
    const conflict = /Question already answered or pending/;
    let expected;
    if (first === "primary") {
      beforeSteer = () => steer(A, "from-primary");
      await assert.rejects(answer(), { name: "ActionRejectedError" });
      assert.equal(beforeSteer, undefined);
      expected = "from-primary";
    } else if (first === "companion") {
      await answer();
      await assert.rejects(steer(A, "from-primary"), conflict);
      expected = "from-companion";
    } else {
      const results = await Promise.allSettled([steer(A, "from-primary"), steer(B, "from-companion")]);
      assert.equal(results.filter(x => x.status === "fulfilled").length, 1);
      if (results[0].status === "rejected") assert.match(results[0].reason.message, conflict);
      else assert.equal(results[1].reason.name, "AppServerRejectedError");
      expected = results[0].status === "fulfilled" ? "from-primary" : "from-companion";
    }
    instant = true;
    for (const call of calls.slice(start + 1)) call.reply();
    await until("turn complete", () => seen(seenA, "turn/completed", turn.id, "completed"));
    instant = false;
    const { data } = await A.request("thread/turns/list", { threadId, limit: 1, sortDirection: "desc", itemsView: "full" });
    assert.equal(data[0].id, turn.id);
    if (first === "primary") {
      assert.equal(data[0].status, "completed");
      check("the manual turn survived a stale start and interrupt", !JSON.stringify(data[0]).includes("delayed-vk-start"));
    }
    const rows = data[0].items.flatMap(item => item.type === "userMessage" ? parseAsyncQuestionReply(item.content) : []);
    assert.deepEqual(rows, [{ questionItemId: q.id, question: q.title, answer: expected }]);
    check(first + " leaves exactly one accepted answer", true);
  }
}

async function testCompanion() {
  A = await openPrimary();
  check("first client initialized", !!A);

  const start = await A.request("thread/start", {
    model: "mock-model",
    modelProvider: "mock_provider",
    historyMode,
    cwd: wd,
  });
  const threadId = start.thread.id,
    task = { hostId: "local", threadId };
  check(
    "synthetic thread created",
    !!threadId && start.thread.historyMode === historyMode,
    start.thread.historyMode,
  );
  // A real operator selects existing chats. Seed one in the temporary profile.
  instant = true;
  const seed = (await A.request("turn/start", { threadId, input: txt("history-seed") })).turn.id;
  await until("persist test history", () => seen(seenA, "turn/completed", seed, "completed"));
  // Simulate a result arriving after compaction dropped the original call.
  // Only the synthetic primary can append history. Reopen it from disk.
  await A.request("thread/inject_items", {
    threadId,
    items: [{ type: "custom_tool_call_output", name: "exec", call_id: lateCallId, output: "late test result" }],
  });
  await A.close();
  await exited;
  A = await openPrimary();
  await A.request("thread/resume", { threadId });
  const recovered = (await A.request("turn/start", { threadId, input: txt("after-compaction") })).turn.id;
  await until("completion after a late tool result", () => seen(seenA, "turn/completed", recovered, "completed"));
  check(
    "resumed history keeps the prompt and filters the orphan output",
    calls.length === 2 &&
      calls[1].labels.includes("history-seed") &&
      calls[1].labels.includes("after-compaction") &&
      !calls[1].hasLateOutput,
  );
  await A.close();
  await exited;
  seenA.length = 0;
  calls.length = 0;
  instant = false;
  const profile = { protocol: 1, client, home, port, token, threads: [threadId], allowModelSelection: true };
  const spec = { protocol: 1, client, home, port, tokenSha256: sha, threads: [threadId], allowModelSelection: true };
  const make = () => companionRpc(profile);
  for (const mismatch of [{ client: "unpaired-client" }, { home: wd }]) {
    A = await openPrimary({ ...spec, ...mismatch });
    const unpaired = make();
    await assert.rejects(unpaired.start());
    await unpaired.close();
    await A.close();
    await exited;
    check("unpaired " + Object.keys(mismatch)[0] + " cannot listen", true);
  }
  const settings = { threadId, model: "mock-next", effort: "high" };
  A = await openPrimary({ ...spec, allowModelSelection: false });
  await A.request("thread/resume", { threadId });
  const limited = make();
  await limited.start();
  await assert.rejects(limited.request("thread/settings/update", settings), { name: "AppServerRejectedError" });
  await limited.close();
  await A.close();
  await exited;
  check("model selection requires explicit pairing permission", true);
  {
    const file = join(root, "vkodex.sqlite");
    const store = new BridgeStore(file);
    store.assertPrimaryHome(home);
    store.assertOwner(111, 222);
    const bound = { ...profile, threads: [], bindingSource: bindingSource(file, home) };
    const dynamic = new CompanionRoutes([bound], [{ id: "", home }], undefined, file);
    const peer = companionRpc(bound);
    A = await openPrimary(JSON.parse(companionSpec(bound)));
    try {
      const fresh = await A.request("thread/start", { model: "mock-model", modelProvider: "mock_provider", historyMode, cwd: wd });
      const ref = { hostId: "local", threadId: fresh.thread.id, title: "Test", workspace: wd, updatedAt: 1 };
      // Persist metadata so the chat is visible in the catalog before its first turn.
      await A.request("thread/name/set", { threadId: ref.threadId, name: ref.title });
      const read = () => peer.request("thread/read", { threadId: ref.threadId });
      await peer.start();
      const row = store.ensureBinding(ref);
      assert.equal(dynamic.forTask(ref), undefined);
      await assert.rejects(read(), { name: "AppServerRejectedError" });
      store.setChat(row.id, 2_000_000_002, 2);
      const desktop = new ConnectedDesktopTasks({ listTasks: async () => [ref], listProjects: async () => [] },
        () => assert.fail("unexpected IPC"), undefined, undefined, undefined, { companions: dynamic });
      await desktop.ensureOpen(ref);
      check("a new binding is visible to the running primary", (await read()).thread.id === ref.threadId);
      const updates = [];
      const observer = dynamic.forTask(ref).states.subscribe(ref, state => updates.push(state), assert.fail);
      await observer.start();
      await observer.verifyOwner();
      instant = true;
      const receipt = await desktop.submitConnectedWithReceipt({ task: ref, operationId: randomUUID(), text: "bound-message" });
      await until("new bound turn completed", () => seen(seenA, "turn/completed", receipt.turnId, "completed"));
      check("the original client owned the first bound turn", receipt.mode === "start" && calls.length === 1);
      await until("live completion for the new binding", () => updates.some(state =>
        state.turns.some(turn => turn.id === receipt.turnId && turn.status === "completed")));
      check("a new binding receives live completion", true);
      store.stopStreaming(row.id);
      await assert.rejects(read(), { name: "AppServerRejectedError" });
      check("detach revokes access on the same connection", !dynamic.forTask(ref));
      observer.close();
      store.setAttached(row.id, true);
      check("reattach without a restart", !!dynamic.forTask(ref) && (await read()).thread.id === ref.threadId);
    } finally {
      await dynamic.close();
      await peer.close();
      await A.close();
      await exited;
      store.close();
      seenA.length = 0;
      calls.length = 0;
      instant = false;
    }
  }
  A = await openPrimary(spec);
  const wrong = companionRpc({ ...profile, token: randomBytes(32).toString("base64url") });
  await assert.rejects(wrong.start());
  await wrong.close();
  check("wrong pairing rejected", true);
  B = make();

  for (let i = 0; ; i++) {
    try {
      await B.start();
      break;
    } catch (e) {
      if (i > 15) throw e;
      await delay(100);
    }
  }
  watch(B, "B", seenB);
  await assert.rejects(B.request("thread/resume", { threadId }), { name: "AppServerRejectedError" });
  check("cold acquisition refused", true);
  await A.request("thread/resume", { threadId });
  const other = await A.request("thread/start", {
    model: "mock-model",
    modelProvider: "mock_provider",
    historyMode,
    cwd: wd,
  });
  await assert.rejects(B.request("thread/read", { threadId: other.thread.id }), { name: "AppServerRejectedError" });
  await assert.rejects(B.request("thread/archive", { threadId }), { name: "AppServerRejectedError" });
  check("unselected thread and non-companion methods refused", true);
  const first = (await A.request("turn/start", { threadId, input: txt("alpha-origin") })).turn.id;
  await until("local model waiting", () => calls.some((c) => c.labels.includes("alpha-origin")));
  await until("A sees its initial turn", () => seen(seenA, "turn/started", first));
  check("A started a running turn", !seen(seenA, "turn/completed", first));
  routes = new CompanionRoutes([profile], [{ home, id: "", owner: "client" }], () => B);
  const desktop = new ConnectedDesktopTasks(
    { listTasks: async () => [task], listProjects: async () => [],
      listModels: async () => [{ id: settings.model, title: "Mock", efforts: ["high"], defaultEffort: "high" }] },
    undefined,
    undefined,
    undefined,
    undefined,
    { companions: routes },
  );
  executor = routes.forTask(task).executor;
  transport = routes.observe(new DesktopTaskStateTransport());
  const { tasks, states } = createDesktopRouting(desktop, transport, [], { managedOwner: () => null });
  check("profile collision cannot route to this link", !routes.forTask({ ...task, sourceId: "other" }));
  stream = states.subscribe(
    task,
    (s, initial) =>
      statuses.push({
        initial,
        turns: s.turns?.map((t) => ({ id: t.turnId ?? t.id, status: t.status })),
        status: observeAppServerTaskState(s, null).details.status,
      }),
    (e) => errors.push(e.name),
  );
  await stream.start();
  await stream.verifyOwner();
  check("passive subscription ready", stream.readOnly === true && stream.diagnostic().kind === "native-observer");
  const snap = executor.executionSnapshot(task);
  check("B joins same running turn using VKodex", snap.activeTurnId === first && statuses[0]?.initial, {
    active: snap.activeTurnId?.slice(-8),
    first: first.slice(-8),
    state: statuses[0],
  });
  check("bridge projector sees active task", statuses[0]?.status === "running");
  await assert.rejects(B.request("thread/settings/update", { ...settings, cwd: home }), { name: "AppServerRejectedError" });
  await assert.rejects(B.request("thread/settings/update", { ...settings, threadId: other.thread.id }), { name: "AppServerRejectedError" });
  await tasks.selectModel(task, settings.model, settings.effort);
  const updated = (await A.request("thread/read", { threadId, includeTurns: false })).thread;
  check("primary confirms next model and effort while the original turn continues",
    updated.model === settings.model && updated.reasoningEffort === settings.effort &&
    executor.executionSnapshot(task).activeTurnId === first && !seen(seenA, "turn/completed", first));
  const steer = await tasks.submitWithReceipt({ task, text: "bravo-steer", operationId: randomUUID() });
  check("VKodex Steer on same turn", steer.mode === "steer" && steer.turnId === first, steer.mode);
  check(
    "no extra turn/start for Steer",
    seenA.filter((e) => e.method === "turn/started").length === 1 && !seen(seenA, "turn/completed", first),
  );
  if (!calls.some((c) => c.labels.includes("bravo-steer"))) calls[0].reply();
  await until("delivery of Steer to the local model", () => calls.some((c) => c.labels.includes("bravo-steer")));
  check(
    "model received the steer text within the original turn",
    seenA.filter((e) => e.method === "turn/started").length === 1 &&
      !seen(seenA, "turn/completed", first) &&
      executor.executionSnapshot(task).activeTurnId === first,
  );
  const relayNotice = (e) =>
    e.method === "item/completed" &&
    e.params.turnId === first &&
    e.params.item?.type === "userMessage" &&
    JSON.stringify(e.params.item.content).includes("bravo-steer");
  await until("Steer user message on both subscribers", () => [seenA, seenB].every((es) => es.some(relayNotice)));
  check(
    "both clients got a single Steer user message for the same turn",
    [seenA, seenB].every((es) => es.filter(relayNotice).length === 1),
  );
  await tasks.interrupt(task);
  await until("A and B see interrupt", () =>
    [seenA, seenB].every((es) => seen(es, "turn/completed", first, "interrupted")),
  );
  check("A and B observed interrupted on first turn", true);
  const next = await tasks.submitWithReceipt({ task, text: "charlie-next", operationId: randomUUID() });
  check("VKodex starts fresh turn when idle", next.mode === "start" && !!next.turnId && next.turnId !== first);
  const second = next.turnId;
  await until(
    "both see new start",
    () =>
      [seenA, seenB].every((es) => seen(es, "turn/started", second)) &&
      calls.some((c) => c.labels.includes("charlie-next")),
  );
  check("same next turn is live for both clients", true);
  check("model change took effect only on the next turn",
    calls.filter(c => c.labels.includes("alpha-origin") && !c.labels.includes("charlie-next")).every(c => c.model === "mock-model") &&
    calls.find(c => c.labels.includes("charlie-next"))?.model === settings.model);
  for (const [m, p] of [
    ["turn/interrupt", { turnId: first }],
    ["turn/steer", { input: txt("expired-demo"), expectedTurnId: first, clientUserMessageId: randomUUID() }],
  ]) {
    let rejected;
    try {
      await B.request(m, { threadId, ...p });
    } catch (e) {
      rejected = e;
    }
    check("stale " + m + " rejected", rejected?.name === "AppServerRejectedError", { code: rejected?.code });
  }
  check("no premature completion of second turn", !seen(seenA, "turn/completed", second));
  instant = true;
  calls.at(-1).reply();
  await until("normal completion of next turn", () =>
    [seenA, seenB].every((es) => seen(es, "turn/completed", second, "completed")),
  );
  check("both clients see normal completion", true);
  await until("VKodex state has both terminal statuses", () =>
    statuses.some(
      (s) =>
        s.turns?.some((t) => t.id === first && t.status === "interrupted") &&
        s.turns?.some((t) => t.id === second && t.status === "completed"),
    ),
  );
  check("live VKodex state has both terminal statuses", !errors.length && statuses.length > 1, {
    updates: statuses.length,
    last: statuses.at(-1),
  });
  instant = false;
  const during = (await A.request("turn/start", { threadId, input: txt("echo-return") })).turn.id;
  await until(
    "B sees another A start",
    () => seen(seenB, "turn/started", during) && calls.at(-1)?.labels.includes("echo-return"),
  );
  check("B sees a fresh A turn while subscribed", executor.executionSnapshot(task).activeTurnId === during);
  const releaseA = calls.at(-1);
  const request = B.request.bind(B);
  let releaseStatus;
  B.request = async (method, params, options) => {
    const result = await request(method, params, options);
    if (method === "thread/unsubscribe" && params.threadId === threadId) releaseStatus = result.status;
    return result;
  };
  stream.close();
  transport.close();
  await routes.close();
  check("B received its unsubscribe acknowledgement before disconnect", releaseStatus === "unsubscribed");
  instant = true;
  releaseA.reply();
  await until("A survives B close while running", () => seen(seenA, "turn/completed", during, "completed"));
  check("A kept its active turn after B disconnected", !seen(seenA, "turn/completed", during, "interrupted"));
  const third = (await A.request("turn/start", { threadId, input: txt("delta-alone") })).turn.id;
  await until("remaining client can work", () => seen(seenA, "turn/completed", third, "completed"));
  check(
    "A can still start and finish after B disconnects",
    child.exitCode === null && new Set([first, second, during, third]).size === 4,
  );
  const last = make();
  B = last;
  await last.start();
  await last.request("thread/resume", { threadId });
  await A.request("thread/unsubscribe", { threadId });
  await assert.rejects(last.request("thread/read", { threadId }), { name: "AppServerRejectedError" });
  check("losing the primary subscription revokes access", true);
  const disconnected = new Promise((done) => last.onDisconnect(done));
  await A.close();
  await Promise.all([exited, disconnected]);
  check("stdio exit shuts down companion", child.exitCode === 0);
}

try {
  if (goalTest) await testGoalResume();
  else if (questionTest) await testQuestionRace();
  else if (editTest) await testLastTextEdit();
  else await testCompanion();
  console.log("ALL PASSED", checks.length);
} catch (e) {
  console.log(
    "FAILED",
    e.name,
    e.message,
    e.code ?? "",
    e.reason ?? "",
    e.stack?.split("\n").slice(1, 5).join("\n"),
  );
  console.log("stderr (tail)", stderr.replaceAll(token, "[omitted]").slice(-1500));
  process.exitCode = 1;
} finally {
  clearTimeout(bound);
  stream?.close();
  transport?.close();
  await routes?.close();
  await Promise.allSettled([A?.close(), B?.close()].filter(Boolean));
  if (child?.exitCode === null && child?.signalCode === null) child.kill();
  await exited;
  mock.closeAllConnections();
  mock.close();
}
