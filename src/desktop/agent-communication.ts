import type { AgentCommunication, PendingAgentMessage } from "../core/task-history.js";
import { validThreadId } from "./companion-profile.js";
import { isObject, type IpcObject } from "./ipc-client.js";

const nonblank = (value: unknown): value is string => typeof value === "string" && !!value.trim();
const label = (value: unknown): value is string => nonblank(value) && !/[\r\n]/u.test(value);
const unavailableText = "Codex не передал открытый текст сообщения.";

/** Codex also places sealed envelopes directly in text fields, including collaboration call arguments. */
export function visibleAgentMessageText(text: string): string {
  return text.replace(/(?<![A-Za-z0-9_-])gAAAAA[A-Za-z0-9_-]{92,}={0,2}(?![A-Za-z0-9_=-])/gu, token => {
    // The encoded frame contains a version, timestamp, IV, whole ciphertext blocks and a MAC.
    const bytes = Math.floor(token.replace(/=+$/u, "").length * 3 / 4);
    return (bytes - 57) % 16 === 0 ? unavailableText : token;
  });
}

function parsedObject(value: unknown): IpcObject | null {
  if (typeof value !== "string") return null;
  try { const parsed: unknown = JSON.parse(value); return isObject(parsed) ? parsed : null; }
  catch { return null; }
}

function message(id: unknown, turnId: unknown, from: unknown, to: unknown, body: unknown): AgentCommunication | null {
  if (!nonblank(id) || !nonblank(turnId) || !label(from) || !label(to) || !nonblank(body)) return null;
  return { type: "agentCommunication", id: "agent-mail:" + id, turnId, text: "Агенты · " + from + " → " + to + "\n\n" + visibleAgentMessageText(body) };
}

function received(item: IpcObject, turnId: string): AgentCommunication | null {
  if (!Array.isArray(item.content) || !label(item.author) || !label(item.recipient)) return null;
  const body = item.content.filter(isObject).filter(part => part.type === "input_text" && typeof part.text === "string")
    .map(part => part.text).join("\n");
  const header = /^Message Type: (?:MESSAGE|FINAL_ANSWER|NEW_TASK)\r?\nTask name: ([^\r\n]+)\r?\nSender: ([^\r\n]+)\r?\nPayload:\r?\n/u.exec(body);
  const text = header && header[1] === item.recipient && header[2] === item.author ? body.slice(header[0].length) : body;
  const sealed = !text.trim() && item.content.some(part => isObject(part) && part.type === "encrypted_content");
  return message(item.id, turnId, item.author, item.recipient, sealed ? unavailableText : text);
}

function nativeSubagentReply(item: IpcObject, meta: IpcObject, turnId: string): AgentCommunication | null {
  // A user can paste the same XML. Only the native tool-provenance envelope is a reply.
  const kinds = meta.content_item_kinds;
  const metadata = meta.content_item_metadata;
  if (item.role !== "user" || !Array.isArray(kinds) || kinds.length !== 1 || kinds[0] !== "multi_agent.subagent_notification"
    || !Array.isArray(metadata) || metadata.length !== 1 || !isObject(metadata[0]) || !isObject(metadata[0].provenance)
    || metadata[0].provenance.type !== "tool" || metadata[0].provenance.namespace !== "multi_agent_v1"
    || !Array.isArray(item.content) || item.content.length !== 1 || !isObject(item.content[0])
    || item.content[0].type !== "input_text" || typeof item.content[0].text !== "string") return null;
  const wrapped = /^<subagent_notification>\s*([\s\S]*?)\s*<\/subagent_notification>$/u.exec(item.content[0].text.trim());
  const reply = parsedObject(wrapped?.[1]);
  return reply && isObject(reply.status) ? message(item.id, turnId, reply.agent_path, "этот агент", reply.status.completed) : null;
}

export function isNativeFunctionOutput(item: IpcObject): boolean {
  return item.type === "FunctionCallOutput" || item.type === "functionCallOutput";
}

// Desktop delivers cross-thread input as a completed function output in the
// recipient's transcript. Never treat pasted XML or a tool's return value as mail.
function delegatedInput(item: IpcObject, turnId: string, threadId: string): AgentCommunication | null {
  if ((item.namespace !== "codex_app" && item.namespace !== "codex_tui") || item.name !== "send_message_to_thread"
    || item.callId != null || item.call_id != null || typeof item.output !== "string"
    || (item.status != null && item.status !== "completed")) return null;
  const envelope = /^<codex_delegation>\r?\n  <source_thread_id>([^<>\r\n]+)<\/source_thread_id>\r?\n  <input>([^<>]*)<\/input>\r?\n<\/codex_delegation>$/u.exec(item.output);
  const source = envelope?.[1];
  if (!validThreadId(source) || source === threadId || !envelope?.[2]) return null;
  // Match Codex's single XML escaping pass. Leave literal "&lt;" intact.
  const text = envelope[2].replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&");
  return message(item.id, turnId, source, "этот чат", text);
}

export function nativeAgentCommunication(item: IpcObject, turnId: string, threadId: string): AgentCommunication | null {
  if (isNativeFunctionOutput(item)) return delegatedInput(item, turnId, threadId);
  if (item.status !== "completed") return null;
  if (item.type === "CollabAgentToolCall" || item.type === "collabAgentToolCall") {
    const live = item.type === "collabAgentToolCall";
    const ids = live ? item.receiverThreadIds : item.receiver_thread_ids;
    if (!(live ? item.tool === "sendInput" || item.tool === "spawnAgent" : item.tool === "send_input" || item.tool === "spawn_agent")
      || (live ? item.senderThreadId : item.sender_thread_id) !== threadId
      || !Array.isArray(ids) || !ids.length || !ids.every(label)) return null;
    const agents = live ? item.receiverThreads : item.receiver_agents;
    const names = ids.map(id => {
      const agent = Array.isArray(agents) ? agents.find(a => isObject(a) && (live ? a.threadId : a.thread_id) === id) : null;
      const nickname = live ? (isObject(agent?.thread) ? agent.thread.agentNickname : null) : agent?.agent_nickname;
      return label(nickname) ? nickname : id;
    });
    return message(item.id, turnId, "этот агент", names.join(", "), item.prompt);
  }
  if ((item.type === "McpToolCall" || item.type === "mcpToolCall") && item.server === "codex_app" && item.tool === "send_message_to_thread"
    && isObject(item.arguments) && label(item.arguments.threadId) && isObject(item.result) && item.result.isError !== true
    && Array.isArray(item.result.content)) {
    const target = item.arguments.threadId;
    const acknowledged = item.result.content.some(part => isObject(part) && part.type === "text" && parsedObject(part.text)?.threadId === target);
    if (acknowledged) return message(item.id, turnId, "этот чат", target, item.arguments.prompt);
  }
  return null;
}

/** Project only communication in this transcript. Tool calls and their acknowledgements
 * can straddle a file read or a bridge restart; only a confirmed call becomes a VK message. */
export function readAgentCommunication(threadId: string, pending: Map<string, PendingAgentMessage>,
  recordType: string, payload: IpcObject, includeDelegations = true): AgentCommunication | null {
  if (recordType === "response_item") {
    const meta = payload.internal_chat_message_metadata_passthrough;
    if (!isObject(meta) || !nonblank(meta.turn_id)) return null;
    if (payload.type === "agent_message") return received(payload, meta.turn_id);
    if (payload.type === "message") return nativeSubagentReply(payload, meta, meta.turn_id);
    if (nonblank(payload.call_id)) {
      if (payload.type === "function_call_output") pending.delete(payload.call_id);
      if (payload.type === "function_call" && payload.namespace === "collaboration" &&
        (payload.name === "send_message" || payload.name === "followup_task" || payload.name === "spawn_agent")) {
        const args = parsedObject(payload.arguments);
        if (nonblank(args?.message)) pending.set(payload.call_id, { callId: payload.call_id, turnId: meta.turn_id,
          kind: payload.name === "spawn_agent" ? "started" : "interacted", text: visibleAgentMessageText(args.message) });
      }
    }
  } else if (recordType === "event_msg" && nonblank(payload.turn_id)) {
    if (payload.type === "item_completed" && payload.thread_id === threadId && isObject(payload.item)) {
      const item = payload.item;
      if (!includeDelegations && isNativeFunctionOutput(item)) return null;
      if (item.type === "SubAgentActivity" && nonblank(item.id)) {
        const call = pending.get(item.id);
        if (call?.turnId === payload.turn_id && item.kind === call.kind && label(item.agent_path)) {
          pending.delete(item.id);
          return message(item.id, call.turnId, "этот агент", item.agent_path, call.text);
        }
      }
      return nativeAgentCommunication(item, payload.turn_id, threadId);
    }
    if (payload.type === "task_complete" || payload.type === "task_failed" || payload.type === "turn_aborted" || payload.type === "task_aborted")
      for (const [id, call] of pending) if (call.turnId === payload.turn_id) pending.delete(id);
  }
  return null;
}
