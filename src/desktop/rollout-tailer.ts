import { open, stat } from "node:fs/promises";
import { createHash } from "node:crypto";
import { normalize } from "node:path";
import type { TaskEvent, TaskRef } from "./contracts.js";
import type { RolloutCursorCheckpoint } from "../core/task-observation.js";
import { ROLLOUT_ACTIVITY_MAX_AGE_MS } from "../core/task-history.js";
import { isAutomationHeartbeatInput, visibleAutomationHeartbeatOutput } from "../core/automation-heartbeat.js";

interface Cursor { readonly offset: number; readonly pending: Buffer; readonly anchor: Buffer;
  readonly durable: RolloutCursorCheckpoint | null; }

interface RolloutRecord {
  readonly timestamp: number;
  readonly event?: TaskEvent;
  readonly quietTurnId?: string;
}

type RecordProjection = (recordType: string, payload: Record<string, unknown>, timestamp: number) => TaskEvent | null;

/**
 * Incremental reader for the append-only Codex rollout. It is deliberately a
 * recovery transport: live IPC remains the primary source. When a renderer
 * reports an owner but never publishes a stream snapshot, this lets the bridge
 * mirror new visible assistant messages without replaying old conversation.
 */
export class RolloutTailer {
  private readonly cursors = new Map<string, Cursor>();
  private readonly quiet = new Map<string, readonly string[]>();
  private readonly generations = new Map<string, number>();

  constructor(private readonly initialWindowBytes = 8 * 1024 * 1024, private readonly maxReadBytes = 16 * 1024 * 1024,
    private readonly maxRecordBytes = 32 * 1024 * 1024) {
    if (!Number.isInteger(initialWindowBytes) || initialWindowBytes <= 0) throw new RangeError("Initial rollout window must be positive");
    if (!Number.isInteger(maxReadBytes) || maxReadBytes <= 0) throw new RangeError("Maximum rollout read must be positive");
    if (!Number.isInteger(maxRecordBytes) || maxRecordBytes <= 0) throw new RangeError("Maximum rollout record must be positive");
  }

  clear(task: TaskRef): void {
    const key = this.key(task);
    this.generations.set(key, (this.generations.get(key) ?? 0) + 1);
    this.cursors.delete(key);
    this.quiet.delete(key);
  }
  quietTurnIds(task: TaskRef): readonly string[] { return this.quiet.get(this.key(task)) ?? []; }
  durableCursor(task: TaskRef): RolloutCursorCheckpoint | null { return this.cursors.get(this.key(task))?.durable ?? null; }

  /** Restore only a verified complete-record boundary. Invalid tokens leave the normal since scan in charge. */
  async restore(task: TaskRef, token: RolloutCursorCheckpoint): Promise<boolean> {
    const key = this.key(task);
    if (this.cursors.has(key) || !task.rolloutPath || !validToken(token)) return false;
    const generation = this.generations.get(key) ?? 0;
    const path = rolloutPath(task.rolloutPath);
    try {
      const info = await stat(path);
      if (!info.isFile() || token.offset > info.size) return false;
      const anchor = Buffer.allocUnsafe(token.anchorLength);
      const handle = await open(path, "r");
      let bytesRead: number;
      try { ({ bytesRead } = await handle.read(anchor, 0, anchor.length, token.offset - anchor.length)); }
      finally { await handle.close(); }
      if (bytesRead !== anchor.length || anchor.at(-1) !== 0x0a || digest(anchor) !== token.anchorSha256
        || (this.generations.get(key) ?? 0) !== generation) return false;
      this.cursors.set(key, { offset: token.offset, pending: Buffer.alloc(0), anchor, durable: token });
      return true;
    } catch { return false; }
  }

  /** Recover an unfinished turn at a verified cursor without replaying its transcript. */
  async runningAtCursor(task: TaskRef, token: RolloutCursorCheckpoint, now: number,
    window?: Readonly<{ since: number; activeTurnIds: readonly string[] }>): Promise<TaskEvent | null> {
    if (!task.rolloutPath || !validToken(token)) return null;
    const path = rolloutPath(task.rolloutPath);
    const length = Math.min(token.offset, 4 * 1024 * 1024);
    const start = token.offset - length;
    const handle = await open(path, "r");
    try {
      const info = await handle.stat();
      if (now - info.mtimeMs >= ROLLOUT_ACTIVITY_MAX_AGE_MS) return null;
      const bytes = Buffer.allocUnsafe(length);
      const { bytesRead } = await handle.read(bytes, 0, length, start);
      if (bytesRead !== length || length < token.anchorLength
        || digest(bytes.subarray(length - token.anchorLength)) !== token.anchorSha256) return null;
      const lines = bytes.toString("utf8").trimEnd().split("\n");
      if (start > 0) lines.shift();
      const last = lines.at(-1);
      if (!last) return null;
      const latest: unknown = JSON.parse(last);
      const timestamp = isObject(latest) && typeof latest.timestamp === "string" ? Date.parse(latest.timestamp) : NaN;
      if (!Number.isFinite(timestamp) || timestamp > now || now - timestamp >= ROLLOUT_ACTIVITY_MAX_AGE_MS) return null;
      for (let i = lines.length - 1; i >= 0; i--) {
        const line = lines[i]!;
        if (!/"type"\s*:\s*"(?:task_started|task_complete|task_failed|task_aborted|turn_aborted)"|"phase"\s*:\s*"final(?:_answer)?"/u.test(line)) continue;
        const record = parseRecord(line);
        if (!record) continue;
        const event = record.event;
        if (event?.type === "final") return null;
        if (event?.type === "status" && window && record.timestamp < window.since
          && !window.activeTurnIds.includes(event.turnId)) return null;
        if (event?.type === "status") return event.status === "running" ? event : null;
      }
      return null;
    } catch { return null; }
    finally { await handle.close(); }
  }

  async poll(task: TaskRef, since: number, knownQuietTurns: readonly string[] = [],
    window: Readonly<{ since: number; activeTurnIds: readonly string[]; acceptedTurnIds?: ReadonlySet<string>;
      activitySince?: number }> = { since, activeTurnIds: [] },
    project?: RecordProjection): Promise<readonly TaskEvent[]> {
    const key = this.key(task);
    const generation = this.generations.get(key) ?? 0;
    const current = (): boolean => (this.generations.get(key) ?? 0) === generation;
    const quietTurns = new Set([...this.quietTurnIds(task), ...knownQuietTurns]);
    this.quiet.set(key, [...quietTurns].slice(-256));
    if (!task.rolloutPath || !Number.isFinite(since)) return [];
    const path = rolloutPath(task.rolloutPath);
    let info;
    try { info = await stat(path); } catch { return []; }
    if (!current()) return [];
    if (!info.isFile() || info.size <= 0) return [];

    const saved = this.cursors.get(key);
    const fresh = !saved || saved.offset > info.size || !await this.matchesAnchor(path, saved);
    if (!current()) return [];
    const start = fresh ? await this.initialOffset(path, info.size, since) : saved.offset;
    if (!current()) return [];
    if (start >= info.size) return [];
    const length = Math.min(this.maxReadBytes, info.size - start);
    const buffer = Buffer.allocUnsafe(length);
    const handle = await open(path, "r");
    let bytesRead = 0;
    try { ({ bytesRead } = await handle.read(buffer, 0, length, start)); } finally { await handle.close(); }
    if (!current()) return [];
    if (bytesRead === 0) return [];
    const data = saved && !fresh && saved.pending.length
      ? Buffer.concat([saved.pending, buffer.subarray(0, bytesRead)]) : buffer.subarray(0, bytesRead);

    // A single tool record may span multiple bounded reads. Keep its bytes
    // until LF rather than repeatedly reading the same first block forever.
    const last = data.lastIndexOf(0x0a);
    const pending = last < 0 ? data : data.subarray(last + 1);
    if (pending.length > this.maxRecordBytes) throw new RolloutRecordTooLargeError();
    const complete = last < 0 ? Buffer.alloc(0) : data.subarray(0, last);
    if (complete.length > this.maxRecordBytes && !complete.includes(0x0a)) throw new RolloutRecordTooLargeError();
    if (last < 0) {
      this.cursors.set(key, { offset: start + bytesRead, pending: Buffer.from(pending),
        anchor: this.anchor(buffer, bytesRead), durable: saved && !fresh ? saved.durable : null });
      return [];
    }
    const lines = complete.toString("utf8").split("\n");
    const events: TaskEvent[] = [];
    for (const line of lines) {
      if (Buffer.byteLength(line) > this.maxRecordBytes) throw new RolloutRecordTooLargeError();
      const record = parseRecord(line, project, since);
      if (record?.quietTurnId) quietTurns.add(record.quietTurnId);
      if (record?.event && record.timestamp >= since) {
        const event = record.event;
        const activity = event.type === "progress" || event.type === "status" && event.status === "running";
        if (activity && window.activitySince !== undefined && record.timestamp < window.activitySince) continue;
        if (record.timestamp < window.since && !window.activeTurnIds.includes(event.turnId)) {
          // Only an outstanding operation can justify reading an older
          // outcome. Replaying starts would create a new VK indicator for
          // each historical turn, even when its answer was deduplicated.
          if (!window.acceptedTurnIds?.has(event.turnId)
            || !(event.type === "final" || event.type === "status" && event.status !== "running")) continue;
        }
        if (event.type === "progress" && quietTurns.has(event.turnId)) {
          const text = visibleAutomationHeartbeatOutput(event.text);
          if (text) events.push({ ...event, text });
        } else events.push(event);
      }
    }
    this.quiet.set(key, [...quietTurns].slice(-256));
    const offset = start + bytesRead - pending.length;
    const anchor = data.subarray(Math.max(0, last + 1 - 64), last + 1);
    const durable: RolloutCursorCheckpoint = { version: 1, offset, anchorLength: anchor.length,
      anchorSha256: digest(anchor) };
    this.cursors.set(key, { offset: start + bytesRead, pending: Buffer.from(pending),
      anchor: this.anchor(buffer, bytesRead), durable });
    return events;
  }

  private anchor(buffer: Buffer, length: number): Buffer { return Buffer.from(buffer.subarray(Math.max(0, length - 64), length)); }

  private async matchesAnchor(path: string, cursor: Cursor): Promise<boolean> {
    if (cursor.anchor.length === 0 || cursor.offset < cursor.anchor.length) return false;
    const buffer = Buffer.allocUnsafe(cursor.anchor.length);
    const handle = await open(path, "r");
    try {
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, cursor.offset - buffer.length);
      return bytesRead === buffer.length && buffer.equals(cursor.anchor);
    } finally { await handle.close(); }
  }

  private async initialOffset(path: string, size: number, since: number): Promise<number> {
    // A fixed tail window can silently skip a final when a busy task appends
    // more than that window during an outage. Expand backwards until the first
    // complete record predates the recovery boundary. Codex rollouts are
    // chronological append-only logs; if a probe cannot be parsed, scan from
    // the beginning instead of guessing a safe offset.
    let window = Math.min(this.initialWindowBytes, size);
    const handle = await open(path, "r");
    try {
      while (window < size) {
        const start = size - window;
        const length = Math.min(this.maxReadBytes, window);
        const buffer = Buffer.allocUnsafe(length);
        const { bytesRead } = await handle.read(buffer, 0, length, start);
        const data = buffer.subarray(0, bytesRead);
        const first = data.indexOf(0x0a) + 1;
        const last = first > 0 ? data.indexOf(0x0a, first) : -1;
        if (last < first) {
          window = Math.min(size, window * 2);
          continue;
        }
        try {
          const record = JSON.parse(data.subarray(first, last).toString("utf8")) as { timestamp?: unknown };
          const timestamp = typeof record.timestamp === "string" ? Date.parse(record.timestamp) : NaN;
          if (!Number.isFinite(timestamp)) return 0;
          if (timestamp < since) return start + first;
        } catch { return 0; }
        window = Math.min(size, window * 2);
      }
      return 0;
    } finally { await handle.close(); }
  }

  private key(task: TaskRef): string { return JSON.stringify([task.sourceId ?? "", task.threadId, task.rolloutPath ?? ""]); }
}

function digest(bytes: Buffer): string { return createHash("sha256").update(bytes).digest("hex"); }

function validToken(value: unknown): value is RolloutCursorCheckpoint {
  if (!value || typeof value !== "object") return false;
  const token = value as Partial<RolloutCursorCheckpoint>;
  return token.version === 1 && Number.isSafeInteger(token.offset) && token.offset! > 0
    && Number.isSafeInteger(token.anchorLength) && token.anchorLength! >= 1 && token.anchorLength! <= 64
    && token.anchorLength! <= token.offset! && typeof token.anchorSha256 === "string"
    && /^[a-f0-9]{64}$/u.test(token.anchorSha256);
}

export class RolloutRecordTooLargeError extends Error {
  constructor() { super("Codex rollout record exceeds the bounded recovery reader"); this.name = "RolloutRecordTooLargeError"; }
}

function rolloutPath(value: string): string {
  // Win32 extended-length paths work for the app but Node's fs promises is more
  // reliable with the ordinary absolute spelling when this process is started
  // from a scheduled task.
  return normalize(value.replace(/^\\\\\?\\/u, ""));
}

function parseRecord(line: string, project?: RecordProjection, since = 0): RolloutRecord | null {
  let record: unknown;
  try { record = JSON.parse(line) as unknown; } catch { return null; }
  if (!isObject(record) || typeof record.timestamp !== "string" || !isObject(record.payload) || typeof record.type !== "string") return null;
  const timestamp = Date.parse(record.timestamp);
  if (!Number.isFinite(timestamp)) return null;
  const payload = record.payload;
  if (project) {
    const event = timestamp >= since ? project(record.type, payload, timestamp) : null;
    return event ? { timestamp, event } : null;
  }
  if (record.type === "response_item") {
    const item = payload;
    if (item.type === "message" && item.role === "user" && Array.isArray(item.content)) {
      const text = item.content.filter(isObject).filter(part => part.type === "input_text" && typeof part.text === "string")
        .map(part => part.text as string).join("\n");
      const turnId = turnIdFrom(item);
      return turnId && isAutomationHeartbeatInput(text) ? { timestamp, quietTurnId: turnId } : null;
    }
    if (item.type !== "message" || item.role !== "assistant" || typeof item.id !== "string") return null;
    const phase = typeof item.phase === "string" ? item.phase : undefined;
    const text = outputText(item.content);
    const turnId = turnIdFrom(item);
    if (!text || !turnId) return null;
    if (phase === "commentary") return { timestamp, event: { type: "progress", id: item.id, turnId, text } };
    if (phase === "final" || phase === "final_answer") {
      const visible = visibleAutomationHeartbeatOutput(text);
      return visible ? { timestamp, event: { type: "final", id: item.id, turnId, text: visible,
        ...(visible !== text ? { showMenu: false as const } : {}) } } : null;
    }
    return null;
  }
  if (record.type === "event_msg") {
    const event = payload;
    // Only the canonical, completed native user item is an accepted input.
    // Model-context role=user records have no such provenance and stay private.
    if (event.type === "item_completed" && isObject(event.item) && event.item.type === "UserMessage"
      && typeof event.item.id === "string" && event.item.id && typeof event.turn_id === "string" && event.turn_id
      && Array.isArray(event.item.content)) {
      const text = event.item.content.filter(isObject).filter(part => part.type === "text" && typeof part.text === "string")
        .map(part => part.text as string).join("\n");
      if (isAutomationHeartbeatInput(text)) return { timestamp, quietTurnId: event.turn_id };
      if (!text) return null;
      const clientId = typeof event.item.client_id === "string" && event.item.client_id ? event.item.client_id : null;
      return { timestamp, event: { type: "user", id: event.item.id, turnId: event.turn_id, text,
        ...(clientId ? { operationId: clientId } : {}) } };
    }
    if (typeof event.turn_id !== "string" || !event.turn_id) return null;
    const status = event.type === "task_started" ? "running"
      : event.type === "task_complete" ? "completed"
      : event.type === "turn_aborted" || event.type === "task_aborted" ? "interrupted"
      : event.type === "task_failed" ? "failed" : null;
    if (!status) return null;
    const id = status === "completed" ? `status:${event.turn_id}` : `status:${event.turn_id}:${status}`;
    return { timestamp, event: { type: "status", id, turnId: event.turn_id, status } };
  }
  return null;
}

function turnIdFrom(item: Record<string, unknown>): string | null {
  if (isObject(item.internal_chat_message_metadata_passthrough) && typeof item.internal_chat_message_metadata_passthrough.turn_id === "string") {
    return item.internal_chat_message_metadata_passthrough.turn_id;
  }
  return typeof item.turn_id === "string" ? item.turn_id : null;
}

function outputText(value: unknown): string | null {
  if (!Array.isArray(value)) return null;
  const text = value.filter(isObject).filter(part => part.type === "output_text" && typeof part.text === "string")
    .map(part => part.text as string).join("\n");
  return text || null;
}

function isObject(value: unknown): value is Record<string, unknown> { return !!value && typeof value === "object" && !Array.isArray(value); }
