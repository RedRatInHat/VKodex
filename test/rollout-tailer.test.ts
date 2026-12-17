import assert from "node:assert/strict";
import { appendFile, mkdtemp, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { RolloutTaskHistoryRecovery } from "../src/desktop/history-recovery.js";
import { RolloutRecordTooLargeError, RolloutTailer } from "../src/desktop/rollout-tailer.js";
import { BridgeStore } from "../src/bridge/store.js";
import { TaskMirror } from "../src/bridge/mirror.js";

const task = (rolloutPath: string) => ({ hostId: "local", threadId: "thread", rolloutPath });
const line = (timestamp: string, item: unknown) => JSON.stringify({ timestamp, type: "response_item", payload: item }) + "\n";
const message = (id: string, turnId: string, phase: string, text: string) => ({ type: "message", id, role: "assistant", phase,
  content: [{ type: "output_text", text }], internal_chat_message_metadata_passthrough: { turn_id: turnId } });
const userLine = (timestamp: string, id: string, turnId: string, text: string, clientId?: string) => JSON.stringify({
  timestamp, type: "event_msg", payload: { type: "item_completed", turn_id: turnId,
    item: { type: "UserMessage", id, content: [{ type: "text", text }], ...(clientId ? { client_id: clientId } : {}) } },
}) + "\n";

test("detached recovery observes a native user input before its answer without a VK submit", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vkodex-rollout-"));
  const rollout = path.join(root, "rollout.jsonl");
  await writeFile(rollout, userLine("2026-10-02T14:00:00.000Z", "native-user", "native-turn", "Native request", "native-client")
    + line("2026-10-02T14:00:01.000Z", message("reply", "native-turn", "commentary", "Working")));
  const recovery = new RolloutTaskHistoryRecovery();
  const ref = task(rollout);
  recovery.enable("binding", Date.parse("2026-10-02T13:59:00.000Z"));
  const first = await recovery.poll("binding", ref, null, null, new Set(), Date.parse("2026-10-02T14:00:02.000Z"));
  assert.deepEqual(first?.events, [
    { type: "user", id: "native-user", turnId: "native-turn", text: "Native request", operationId: "native-client" },
    { type: "progress", id: "reply", turnId: "native-turn", text: "Working" },
  ]);
  assert.deepEqual((await recovery.poll("binding", ref, first!.checkpoint!, null, new Set(),
    Date.parse("2026-10-02T14:00:03.000Z")))?.events, []);
});

test("rollout input observation requires canonical native identity and never exposes service context", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vkodex-rollout-"));
  const rollout = path.join(root, "rollout.jsonl");
  const canonical = JSON.parse(userLine("2026-10-02T14:00:00.000Z", "native-user", "native-turn", "Native request"));
  const invalid = [
    { ...canonical, payload: { ...canonical.payload, turn_id: null } },
    { ...canonical, payload: { ...canonical.payload, item: { ...canonical.payload.item, id: null } } },
    { ...canonical, payload: { ...canonical.payload, item: { ...canonical.payload.item, type: "DeveloperMessage" } } },
  ];
  await writeFile(rollout, invalid.map(record => JSON.stringify(record) + "\n").join("")
    + line("2026-10-02T14:00:00.000Z", { type: "message", id: "model-context", role: "user",
      content: [{ type: "input_text", text: "Service context" }],
      internal_chat_message_metadata_passthrough: { turn_id: "native-turn" } }));
  assert.deepEqual(await new RolloutTailer().poll(task(rollout), 0), []);
});

test("canonical rollout user identity survives a durable restart and preserves genuine repeated requests", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vkodex-rollout-"));
  const rollout = path.join(root, "rollout.jsonl");
  const ref = task(rollout);
  await writeFile(rollout, userLine("2026-10-02T14:00:00.000Z", "first-user", "native-turn", "Repeat", "first-client"));
  const first = new RolloutTailer();
  assert.deepEqual(await first.poll(ref, 0), [
    { type: "user", id: "first-user", turnId: "native-turn", text: "Repeat", operationId: "first-client" },
  ]);
  const restarted = new RolloutTailer();
  assert.equal(await restarted.restore(ref, first.durableCursor(ref)!), true);
  await appendFile(rollout, userLine("2026-10-02T14:00:01.000Z", "second-user", "native-turn", "Repeat", "second-client"));
  assert.deepEqual(await restarted.poll(ref, 0), [
    { type: "user", id: "second-user", turnId: "native-turn", text: "Repeat", operationId: "second-client" },
  ]);
});

test("re-enabling an active rollout observer preserves its poll throttle", async () => {
  class CountingTailer extends RolloutTailer {
    reads = 0;
    override async poll(): Promise<[]> { this.reads++; return []; }
  }
  const tailer = new CountingTailer();
  const recovery = new RolloutTaskHistoryRecovery(tailer);
  const ref = task("C:/profiles/work/sessions/detached.jsonl");
  recovery.enable("binding", 0);
  assert.ok(await recovery.poll("binding", ref, null, null, new Set(), 1_000));
  recovery.enable("binding", 0); // Called again by each bridge tick while detached.
  assert.equal(await recovery.poll("binding", ref, null, null, new Set(), 1_500), null);
  assert.equal(tailer.reads, 1);
  assert.ok(await recovery.poll("binding", ref, null, null, new Set(), 2_000));
  assert.equal(tailer.reads, 2);
});

test("rollout tailer ignores old history and incrementally reads new visible assistant messages", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vkodex-rollout-")); const rollout = path.join(root, "rollout.jsonl");
  await writeFile(rollout, line("2026-09-01T10:00:00.000Z", message("old", "old-turn", "final_answer", "old result")));
  const tailer = new RolloutTailer(1024, 1024);
  assert.deepEqual(await tailer.poll(task(rollout), Date.parse("2026-09-03T00:00:00.000Z")), []);
  await appendFile(rollout, line("2026-09-03T10:00:00.000Z", message("progress", "turn", "commentary", "working")));
  await appendFile(rollout, line("2026-09-03T10:01:00.000Z", message("final", "turn", "final_answer", "done")));
  assert.deepEqual(await tailer.poll(task(rollout), Date.parse("2026-09-03T00:00:00.000Z")), [
    { type: "progress", id: "progress", turnId: "turn", text: "working" },
    { type: "final", id: "final", turnId: "turn", text: "done" },
  ]);
  assert.deepEqual(await tailer.poll(task(rollout), Date.parse("2026-09-03T00:00:00.000Z")), []);
});

test("an old receipt recovers only its outcome without replaying finished activity across pages and restart", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vkodex-recovery-"));
  const rollout = path.join(root, "rollout.jsonl");
  const at = (n: number) => new Date(n * 1000).toISOString();
  const status = (n: number, type: string, turn_id: string) =>
    JSON.stringify({ timestamp: at(n), type: "event_msg", payload: { type, turn_id } }) + "\n";
  const prefix = status(1, "task_started", "accepted") + status(2, "task_started", "other")
    + line(at(3), message("progress", "other", "commentary", "obsolete"));
  await writeFile(rollout, prefix + status(4, "task_complete", "other")
    + line(at(5), message("old", "other", "final_answer", "other answer"))
    + line(at(6), message("missed", "accepted", "final_answer", "missed answer"))
    + status(11, "task_started", "fresh") + line(at(12), message("new", "fresh", "commentary", "new work")));
  const accepted = new Set(["accepted"]);
  const first = new RolloutTaskHistoryRecovery(new RolloutTailer(16384, Buffer.byteLength(prefix)));
  first.enable("binding", 10_000);
  const page = await first.poll("binding", task(rollout), null, 0, accepted, 15_000);
  assert.deepEqual(page?.events, []);
  const second = new RolloutTaskHistoryRecovery();
  second.enable("binding", 16_000);
  const result = await second.poll("binding", task(rollout), page!.checkpoint!, 0, accepted, 16_000);
  assert.deepEqual(result?.events.map(e => [e.turnId, e.type]), [
    ["accepted", "final"], ["fresh", "status"], ["fresh", "progress"],
  ]);
});

test("heartbeat recovery separates old quiet backlog from live work across bounded reads and restart", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vkodex-heartbeat-migration-"));
  const rollout = path.join(root, "rollout.jsonl");
  const at = (second: number) => Date.parse("2026-09-03T10:00:00.000Z") + second * 1_000;
  const stamp = (second: number) => new Date(at(second)).toISOString();
  const prefix = userLine(stamp(0), "scheduler", "old", "<heartbeat><automation_id>monitor</automation_id><current_time_iso>2026-09-03T10:00:00Z</current_time_iso><instructions>Check.</instructions></heartbeat>")
    + line(stamp(1), message("old-progress", "old", "commentary", "Old completed work"))
    + line(stamp(2), message("active-progress", "active", "commentary", "Known active work"));
  await writeFile(rollout, prefix
    + JSON.stringify({ timestamp: stamp(2.5), type: "event_msg", payload: { type: "task_complete", turn_id: "old" } }) + "\n"
    + line(stamp(3.5), message("fresh-progress", "fresh", "commentary", "Fresh scheduled work")));
  const store = new BridgeStore(); t.after(() => store.close());
  const binding = store.ensureBinding({ ...task(rollout), title: "Heartbeat migration", workspace: root, updatedAt: 1 });
  store.setChat(binding.id, 200_000_0001, 17);
  let now = at(5); const mirror = new TaskMirror(store, 3_500, () => now);
  let recovery = new RolloutTaskHistoryRecovery(new RolloutTailer(16_384, Buffer.byteLength(prefix)));
  recovery.enable(binding.id, at(0));
  const checkpoint = { since: at(0), lastObservedAt: at(3), activeAtAttach: [], active: ["active"],
    seen: {}, quietTurnIds: ["old", "active", "fresh"], rolloutPath: rollout };
  const first = (await recovery.poll(binding.id, task(rollout), checkpoint, at(0), new Set(), now))!;
  assert.deepEqual(first.events.filter(e => e.type === "progress").map(e => e.text), ["Known active work"],
    "an old receipt cannot lower the heartbeat progress migration boundary");
  store.setValue(`projection:${binding.id}`, first.checkpoint);
  mirror.acceptObservation(binding.id, first.events, [], ["active"]);
  now += 2_001; mirror.tick();
  assert.deepEqual(store.pendingDeliveries().map(d => d.view.text), ["Known active work"]);
  // A fresh reader resumes the durable cursor, but must not replace the old
  // progress cutoff with lastObservedAt=5 and lose the unread timestamp 3.5.
  recovery = new RolloutTaskHistoryRecovery(); recovery.enable(binding.id, now);
  const second = (await recovery.poll(binding.id, task(rollout), first.checkpoint!, at(0), new Set(), now))!;
  assert.deepEqual(second.events.filter(e => e.type === "progress").map(e => e.text), ["Fresh scheduled work"]);
  store.setValue(`projection:${binding.id}`, second.checkpoint);
  mirror.acceptObservation(binding.id, second.events, [], []);
  now += 2_001; mirror.tick();
  assert.deepEqual(store.pendingDeliveries().map(d => d.view.text), ["Known active work", "Fresh scheduled work"]);
  assert.deepEqual((await recovery.poll(binding.id, task(rollout), second.checkpoint!, at(0), new Set(), now))?.events, []);
});

test("rollout recovery forwards heartbeat commentary while suppressing quiet finals and scheduler inputs", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vkodex-rollout-")); const rollout = path.join(root, "rollout.jsonl");
  const quiet = "<heartbeat><automation_id>monitor</automation_id><decision>DONT_NOTIFY</decision><message>Quiet.</message></heartbeat>";
  const notify = "<heartbeat><automation_id>monitor</automation_id><decision>NOTIFY</decision><message>Needs attention.</message></heartbeat>";
  await writeFile(rollout,
    line("2026-09-03T09:59:00.000Z", { type: "message", role: "user",
      content: [{ type: "input_text", text: "<heartbeat><automation_id>monitor</automation_id><current_time_iso>2026-09-03T09:59:00Z</current_time_iso><instructions>Check.</instructions></heartbeat>" }],
      internal_chat_message_metadata_passthrough: { turn_id: "quiet-turn" } })
    + line("2026-09-03T09:59:30.000Z", message("quiet-progress", "quiet-turn", "commentary", "Private scheduler progress"))
    + line("2026-09-03T09:59:31.000Z", message("technical-progress", "quiet-turn", "commentary", quiet))
    + line("2026-09-03T10:00:00.000Z", message("quiet", "quiet-turn", "final_answer", quiet))
    + line("2026-09-03T10:01:00.000Z", message("notify", "notify-turn", "final_answer", notify)));
  const tailer = new RolloutTailer(4096, 4096);
  assert.deepEqual(await tailer.poll(task(rollout), Date.parse("2026-09-03T00:00:00.000Z")), [
    { type: "progress", id: "quiet-progress", turnId: "quiet-turn", text: "Private scheduler progress" },
    { type: "final", id: "notify", turnId: "notify-turn", text: "Needs attention.", showMenu: false },
  ]);
  assert.deepEqual(tailer.quietTurnIds(task(rollout)), ["quiet-turn"]);
  // A restarted reader can inherit heartbeat origin when the input
  // is no longer inside its read window.
  await writeFile(rollout, line("2026-09-03T10:02:00.000Z", message("late-quiet", "quiet-turn", "commentary", "Still quiet")));
  assert.deepEqual(await new RolloutTailer().poll(task(rollout), 0, ["quiet-turn"]), [
    { type: "progress", id: "late-quiet", turnId: "quiet-turn", text: "Still quiet" },
  ]);
  // An empty read must not erase policy learned by the primary transport.
  assert.deepEqual(await tailer.poll(task(rollout), 0, ["another-quiet-turn"]), [
    { type: "progress", id: "late-quiet", turnId: "quiet-turn", text: "Still quiet" },
  ]);
  assert.deepEqual(await tailer.poll(task(rollout), 0, ["new-quiet-turn"]), []);
  assert.ok(tailer.quietTurnIds(task(rollout)).includes("new-quiet-turn"));
});

test("rollout tailer expands beyond its initial tail window to recover older missed events", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vkodex-rollout-")); const rollout = path.join(root, "rollout.jsonl");
  await writeFile(rollout,
    line("2026-09-01T10:00:00.000Z", message("old", "old-turn", "final_answer", "Old answer".repeat(40)))
    + line("2026-09-03T10:00:00.000Z", message("missed", "missed-turn", "final_answer", "Missed answer"))
    + line("2026-09-03T10:01:00.000Z", message("recent", "recent-turn", "final_answer", "Recent answer")));
  const tailer = new RolloutTailer(250, 4096);
  assert.deepEqual(await tailer.poll(task(rollout), Date.parse("2026-09-03T00:00:00.000Z")), [
    { type: "final", id: "missed", turnId: "missed-turn", text: "Missed answer" },
    { type: "final", id: "recent", turnId: "recent-turn", text: "Recent answer" },
  ]);
  assert.deepEqual(await tailer.poll(task(rollout), Date.parse("2026-09-03T00:00:00.000Z")), []);
});

test("rollout tailer begins at a complete record when its lookback starts mid-line", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vkodex-rollout-")); const rollout = path.join(root, "rollout.jsonl");
  const first = line("2026-09-01T10:00:00.000Z", message("first", "old-turn", "final_answer", "Old".repeat(100)));
  const second = line("2026-09-02T10:00:00.000Z", message("second", "old-turn", "final_answer", "Still old"));
  const recent = line("2026-09-03T10:00:00.000Z", message("recent", "new-turn", "final_answer", "New answer"));
  await writeFile(rollout, first + second + recent);
  const tailer = new RolloutTailer(Buffer.byteLength(second + recent) + Math.floor(Buffer.byteLength(first) / 2), 4096);
  assert.deepEqual(await tailer.poll(task(rollout), Date.parse("2026-09-03T00:00:00.000Z")), [
    { type: "final", id: "recent", turnId: "new-turn", text: "New answer" },
  ]);
});

test("rollout tailer advances through one visible record larger than a read block", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vkodex-rollout-")); const rollout = path.join(root, "rollout.jsonl");
  const answer = "Recovered ".repeat(70);
  await writeFile(rollout, line("2026-09-03T10:00:00.000Z", message("large", "turn", "final_answer", answer)));
  const tailer = new RolloutTailer(128, 128, 2048);
  const events = [];
  for (let attempt = 0; attempt < 12; attempt++) events.push(...await tailer.poll(task(rollout), Date.parse("2026-09-03T00:00:00.000Z")));
  assert.deepEqual(events, [{ type: "final", id: "large", turnId: "turn", text: answer }]);
});

test("durable cursor resumes after a multi-block scan without replaying completed records", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vkodex-rollout-")); const rollout = path.join(root, "rollout.jsonl");
  const first = line("2026-09-03T10:00:00.000Z", message("first", "turn", "final_answer", "large ".repeat(80)));
  await writeFile(rollout, first);
  const reader = new RolloutTailer(64, 64, 2048);
  const seen = [];
  for (let i = 0; i < 20; i++) seen.push(...await reader.poll(task(rollout), 0));
  assert.deepEqual(seen.map(event => event.id), ["first"]);
  const cursor = reader.durableCursor(task(rollout));
  assert.equal(cursor?.offset, Buffer.byteLength(first));
  assert.ok(cursor && cursor.anchorLength > 0 && cursor.anchorLength <= 64);

  const restarted = new RolloutTailer(64, 64, 2048);
  assert.equal(await restarted.restore(task(rollout), cursor!), true);
  assert.deepEqual(await restarted.poll(task(rollout), 0), []);
  await appendFile(rollout, line("2026-09-03T10:01:00.000Z", message("second", "turn", "final_answer", "new")));
  const after = [];
  for (let i = 0; i < 6; i++) after.push(...await restarted.poll(task(rollout), 0));
  assert.deepEqual(after.map(event => event.id), ["second"]);
});

test("durable cursor stays before an incomplete record and resumes it after restart", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vkodex-rollout-")); const rollout = path.join(root, "rollout.jsonl");
  const first = line("2026-09-03T10:00:00.000Z", message("first", "turn", "final_answer", "first"));
  const second = line("2026-09-03T10:01:00.000Z", message("second", "turn", "final_answer", "second"));
  await writeFile(rollout, first + second.slice(0, -8));
  const reader = new RolloutTailer(4096, 4096);
  assert.deepEqual((await reader.poll(task(rollout), 0)).map(event => event.id), ["first"]);
  const cursor = reader.durableCursor(task(rollout));
  assert.equal(cursor?.offset, Buffer.byteLength(first));
  await appendFile(rollout, second.slice(-8));
  const restarted = new RolloutTailer();
  assert.equal(await restarted.restore(task(rollout), cursor!), true);
  assert.deepEqual((await restarted.poll(task(rollout), 0)).map(event => event.id), ["second"]);
});

test("changed rollout prefix rejects a stale durable cursor and falls back to the since scan", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vkodex-rollout-")); const rollout = path.join(root, "rollout.jsonl");
  await writeFile(rollout, line("2026-09-03T10:00:00.000Z", message("first", "turn", "final_answer", "old")));
  const reader = new RolloutTailer();
  await reader.poll(task(rollout), 0);
  const cursor = reader.durableCursor(task(rollout));
  await writeFile(rollout, line("2026-09-03T10:00:00.000Z", message("other", "new!", "final_answer", "new")));
  const restarted = new RolloutTailer();
  assert.equal(await restarted.restore(task(rollout), cursor!), false);
  assert.deepEqual((await restarted.poll(task(rollout), 0)).map(event => event.id), ["other"]);
});

test("oversized rollout records fail explicitly instead of leaving the recovery cursor stuck", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vkodex-rollout-")); const rollout = path.join(root, "rollout.jsonl");
  await writeFile(rollout, line("2026-09-03T10:00:00.000Z", message("too-large", "turn", "final_answer", "x".repeat(1024))));
  const tailer = new RolloutTailer(128, 128, 256);
  await tailer.poll(task(rollout), Date.parse("2026-09-03T00:00:00.000Z"));
  await tailer.poll(task(rollout), Date.parse("2026-09-03T00:00:00.000Z"));
  await assert.rejects(tailer.poll(task(rollout), Date.parse("2026-09-03T00:00:00.000Z")), RolloutRecordTooLargeError);
  await assert.rejects(tailer.poll(task(rollout), Date.parse("2026-09-03T00:00:00.000Z")), RolloutRecordTooLargeError);
});

test("clearing a task during a pending read prevents its old cursor and quiet policy from returning", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vkodex-rollout-")); const rollout = path.join(root, "rollout.jsonl");
  await writeFile(rollout,
    line("2026-09-03T09:59:00.000Z", { type: "message", role: "user",
      content: [{ type: "input_text", text: "<heartbeat><automation_id>monitor</automation_id><current_time_iso>2026-09-03T09:59:00Z</current_time_iso><instructions>Check.</instructions></heartbeat>" }],
      internal_chat_message_metadata_passthrough: { turn_id: "quiet-turn" } })
    + line("2026-09-03T10:00:00.000Z", message("final", "visible-turn", "final_answer", "Visible answer")));
  const tailer = new RolloutTailer();
  const delayed = tailer as unknown as { initialOffset(path: string, size: number, since: number): Promise<number> };
  const original = delayed.initialOffset.bind(tailer);
  let entered!: () => void; let release!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const blocked = new Promise<void>(resolve => { release = resolve; });
  delayed.initialOffset = async (...args) => { entered(); await blocked; return original(...args); };
  const ref = task(rollout);
  const oldPoll = tailer.poll(ref, 0);
  await started;
  tailer.clear(ref);
  release();
  assert.deepEqual(await oldPoll, []);
  assert.deepEqual(tailer.quietTurnIds(ref), []);
  assert.deepEqual(await tailer.poll(ref, 0), [
    { type: "final", id: "final", turnId: "visible-turn", text: "Visible answer" },
  ]);
  assert.deepEqual(tailer.quietTurnIds(ref), ["quiet-turn"]);
});
