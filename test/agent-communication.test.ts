import assert from "node:assert/strict";
import { appendFile, mkdtemp, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { TaskMirror } from "../src/bridge/mirror.js";
import { BridgeStore } from "../src/bridge/store.js";
import { RolloutTaskHistoryRecovery } from "../src/desktop/history-recovery.js";
import type { AgentMessageCheckpoint } from "../src/core/task-history.js";

const meta = { turn_id: "turn" };
const record = (type: string, payload: object) => JSON.stringify({ timestamp: new Date(10_000).toISOString(), type, payload }) + "\n";
const response = (item: object) => record("response_item", { internal_chat_message_metadata_passthrough: meta, ...item });
const native = (item: object, thread = "thread") => record("event_msg", { type: "item_completed", thread_id: thread, turn_id: "turn", item });
const agentCall = (id: string, name: string, text: string) => response({ type: "function_call", namespace: "collaboration",
  name, call_id: id, arguments: JSON.stringify({ target: "qa", message: text }) });
const activity = (id: string, kind: string, thread = "thread") => native({ type: "SubAgentActivity", id, kind, agent_path: "/root/qa" }, thread);
const input = (id: string, text: string) => response({ id, type: "agent_message", author: "/root/qa", recipient: "/root",
  content: [{ type: "input_text", text }] });

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "vkodex-mail-"));
  const rolloutPath = join(root, "rollout.jsonl");
  await writeFile(rolloutPath, "");
  return { task: { hostId: "local", threadId: "thread", rolloutPath }, checkpoint: { scope: "scope", since: 0, rolloutPath } satisfies AgentMessageCheckpoint };
}

test("an open Windows journal with an old file timestamp still delivers newly recorded mail", async () => {
  const { task, checkpoint } = await fixture();
  await appendFile(task.rolloutPath, input("new", "Recent message."));
  await utimes(task.rolloutPath, new Date(1_000), new Date(1_000));
  const observed = await new RolloutTaskHistoryRecovery().pollAgentMessages("binding", task, { ...checkpoint, since: 9_000 }, 11_000);
  assert.deepEqual(observed?.events.map(e => e.id), ["agent-mail:new"]);
});

test("outgoing agent calls are confirmed in the same thread and turn across a bridge restart", async () => {
  const { task, checkpoint } = await fixture();
  await appendFile(task.rolloutPath, agentCall("1", "spawn_agent", "Check the timing.")
    + agentCall("2", "followup_task", "Check once more.") + agentCall("3", "send_message", "Prepare the report.")
    + agentCall("failed", "send_message", "Not delivered.") + activity("1", "interacted") + activity("3", "interacted", "other")
    + response({ type: "function_call_output", call_id: "failed", output: "failed" }));
  const staged = await new RolloutTaskHistoryRecovery().pollAgentMessages("binding", task, checkpoint, 11_000);
  assert.deepEqual(staged?.events, []);
  assert.equal(staged?.checkpoint.pending?.length, 3);
  await appendFile(task.rolloutPath, activity("1", "started") + activity("2", "interacted") + activity("3", "interacted")
    + activity("3", "interacted") + activity("failed", "interacted"));
  const after = await new RolloutTaskHistoryRecovery().pollAgentMessages("binding", task, staged!.checkpoint, 12_000);
  assert.deepEqual(after?.events.map(e => e.text), [
    "Агенты · этот агент → /root/qa\n\nCheck the timing.", "Агенты · этот агент → /root/qa\n\nCheck once more.",
    "Агенты · этот агент → /root/qa\n\nPrepare the report.",
  ]);
  assert.equal(after?.checkpoint.pending, undefined);
  assert.equal(await new RolloutTaskHistoryRecovery().pollAgentMessages("binding", task, after!.checkpoint, 13_000), null);
});

test("native delegation, a worker reply and an acknowledged Codex chat send expose only their message bodies", async () => {
  const { task, checkpoint } = await fixture();
  const collab = { type: "CollabAgentToolCall", id: "legacy", sender_thread_id: "thread", receiver_thread_ids: ["child"],
    receiver_agents: [{ thread_id: "child", agent_nickname: "Ada" }], tool: "send_input", status: "completed", prompt: "Review it.",
    agents_states: { child: { completed: "tool state" } } };
  const mcp = { type: "McpToolCall", id: "handoff", server: "codex_app", tool: "send_message_to_thread", status: "completed",
    arguments: { threadId: "target", prompt: "Please check.", model: "private option" },
    result: { isError: false, content: [{ type: "text", text: '{"threadId":"target"}' }], _meta: { extra: "private" } } };
  const notice = "<subagent_notification>\n" + JSON.stringify({ agent_path: "Ada", status: { completed: "Reviewed." } }) + "\n</subagent_notification>";
  const noticeItem = { type: "message", role: "user", id: "notification", content: [{ type: "input_text", text: notice }] };
  await appendFile(task.rolloutPath, native(collab) + native({ ...collab, id: "wait", tool: "wait" }) + native({ ...collab, id: "unfinished", status: "inProgress" })
    + response(noticeItem) + response({ ...noticeItem, internal_chat_message_metadata_passthrough: { ...meta,
      content_item_kinds: ["multi_agent.subagent_notification"], content_item_metadata: [{ provenance: { type: "tool", namespace: "multi_agent_v1" } }] } })
    + native(mcp) + native({ ...mcp, id: "error", result: { ...mcp.result, isError: true } })
    + native({ ...mcp, id: "wrong-target", arguments: { threadId: "other", prompt: "wrong" } })
    + native({ ...mcp, id: "other-tool", server: "other" }) + response({ type: "reasoning", id: "private", summary: "hidden" })
    + input("first-final", "Message Type: FINAL_ANSWER\nTask name: /root\nSender: /root/qa\nPayload:\nVerified.\n\nReady."));
  const result = await new RolloutTaskHistoryRecovery().pollAgentMessages("binding", task, checkpoint, 11_000);
  assert.deepEqual(result?.events.map(e => e.text), ["Агенты · этот агент → Ada\n\nReview it.", "Агенты · Ada → этот агент\n\nReviewed.",
    "Агенты · этот чат → target\n\nPlease check.", "Агенты · /root/qa → /root\n\nVerified.\n\nReady."]);
});

test("agent mail respects final-only changes, stable identity, and genuinely repeated messages", async t => {
  const { task, checkpoint } = await fixture();
  await appendFile(task.rolloutPath, input("1", "Ready") + input("2", "Ready") + input("3", "Other"));
  const result = await new RolloutTaskHistoryRecovery().pollAgentMessages("binding", task, checkpoint, 11_000);
  const [one, two, three] = result!.events;
  const store = new BridgeStore(); t.after(() => store.close());
  const binding = store.ensureBinding({ ...task, title: "Agent mail", workspace: "/test", updatedAt: 0 });
  store.setChat(binding.id, 2_000_000_001, 1);
  const mirror = new TaskMirror(store);
  mirror.accept(binding.id, one!);
  store.setBindingDisplayMode(binding.id, "final-only");
  mirror.accept(binding.id, two!);
  assert.equal(store.pendingDeliveries().length, 0);
  store.setBindingDisplayMode(binding.id, "standard");
  for (const event of [one!, two!, three!, three!]) mirror.accept(binding.id, event);
  assert.deepEqual(store.pendingDeliveries().map(row => row.view), [{ text: "Агенты · /root/qa → /root\n\nOther", silent: true }]);
  mirror.accept(binding.id, { ...three!, id: "agent-mail:4" });
  assert.equal(store.pendingDeliveries().length, 2);
});

test("cross-thread mail uses only the recipient's completed native item, including after restart", async () => {
  const { task, checkpoint } = await fixture();
  const source = "11111111-1111-4111-8111-111111111111";
  const output = "<codex_delegation>\n  <source_thread_id>" + source + "</source_thread_id>\n" +
    "  <input>Check &lt;main&gt; &amp; &amp;lt;literal&amp;gt;\nLine 2.</input>\n</codex_delegation>";
  const item = { type: "FunctionCallOutput", id: "fco_1", namespace: "codex_app", name: "send_message_to_thread", output };
  const raw = response({ ...item, type: "function_call_output" });
  const old = native({ ...item, id: "old" }).replace(new Date(10_000).toISOString(), new Date(7_000).toISOString());
  await appendFile(task.rolloutPath, old + raw + native(item, "other") + native({ ...item, namespace: "other" })
    + native({ ...item, name: "read_thread" }) + native({ ...item, call_id: "tool-result" })
    + native({ ...item, status: "failed" }) + native({ ...item, output: "private output" })
    + native({ ...item, output: output.replace(source, "bad sender") }) + native({ ...item, output: output + "suffix" })
    + native({ ...item, output: output.replace("</input>", "</input><private>hidden</private>") })
    + native({ ...item, output: [output] }) + response({ type: "message", role: "user", content: [{ type: "input_text", text: output }] })
    + record("event_msg", { type: "item_started", thread_id: task.threadId, turn_id: "turn", item }));
  const first = await new RolloutTaskHistoryRecovery().pollAgentMessages("binding", task,
    { ...checkpoint, delegationsSince: 8_000 }, 10_001);
  assert.deepEqual(first?.events, []);
  assert.equal(first?.checkpoint.delegationsSince, 8_000);
  await appendFile(task.rolloutPath, native(item) + native({ ...item, id: "fco_2", namespace: "codex_tui",
    output: output.replaceAll("\n", "\r\n") }));
  const second = await new RolloutTaskHistoryRecovery().pollAgentMessages("binding", task, first!.checkpoint, 10_002);
  assert.deepEqual(second?.events, ["fco_1", "fco_2"].map((id, i) => ({
    type: "agentCommunication", id: "agent-mail:" + id, turnId: "turn",
    text: "Агенты · " + source + " → этот чат\n\nCheck <main> & &lt;literal&gt;" + (i ? "\r\n" : "\n") + "Line 2.",
  })));
  assert.equal(await new RolloutTaskHistoryRecovery().pollAgentMessages("binding", task, second!.checkpoint, 10_003), null);
});

test("an addressed encrypted-only body still reports the exchange without publishing a header or ciphertext", async () => {
  const { task, checkpoint } = await fixture();
  const header = { type: "input_text", text: "Message Type: MESSAGE\nTask name: /root\nSender: /root/qa\nPayload:\n" };
  const record = { type: "agent_message", id: "sealed", author: "/root/qa", recipient: "/root" };
  await appendFile(task.rolloutPath, response({ ...record, content: [header, { type: "encrypted_content", encrypted_content: "private" }] })
    + response({ ...record, id: "empty", content: [header] })
    + response({ ...record, id: "mixed", content: [{ ...header, text: header.text + "Visible message." }, { type: "encrypted_content", encrypted_content: "private" }] }));
  const result = await new RolloutTaskHistoryRecovery().pollAgentMessages("binding", task, checkpoint, 11_000);
  assert.deepEqual(result?.events.map(e => e.text), ["Агенты · /root/qa → /root\n\nCodex не передал открытый текст сообщения.",
    "Агенты · /root/qa → /root\n\nVisible message."]);
});

test("opaque content in a text field is withheld from pending state and from VK for both directions", async () => {
  const { task, checkpoint } = await fixture();
  const sealed = "gAAAAA" + "B".repeat(92) + "==";
  const notice = "Codex не передал открытый текст сообщения.";
  await appendFile(task.rolloutPath, agentCall("sealed-call", "followup_task", sealed)
    + input("sealed-reply", "Message Type: MESSAGE\nTask name: /root\nSender: /root/qa\nPayload:\n" + sealed)
    + input("mixed-reply", "Первый пункт.\n" + sealed + "\nВторой пункт."));
  const staged = await new RolloutTaskHistoryRecovery().pollAgentMessages("binding", task, checkpoint, 11_000);
  assert.deepEqual(staged?.checkpoint.pending?.map(p => p.text), [notice]);
  assert.deepEqual(staged?.events.map(e => e.text), ["Агенты · /root/qa → /root\n\n" + notice,
    "Агенты · /root/qa → /root\n\nПервый пункт.\n" + notice + "\nВторой пункт."]);
  await appendFile(task.rolloutPath, activity("sealed-call", "interacted"));
  const sent = await new RolloutTaskHistoryRecovery().pollAgentMessages("binding", task, staged!.checkpoint, 12_000);
  assert.deepEqual(sent?.events.map(e => e.text), ["Агенты · этот агент → /root/qa\n\n" + notice]);
});
