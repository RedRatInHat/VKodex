import { randomUUID } from "node:crypto";
import path from "node:path";
import DatabaseConstructor, { type Database } from "better-sqlite3";
import { z } from "zod";
import type { BridgeInput, OwnerAccess } from "../bridge/contracts.js";
import type { BridgeStore } from "../bridge/store.js";
import { modelGrant, type ModelGrant } from "./models.js";
import { inspectBinding, requireIdle } from "./inspection.js";
import { HistoryGap, boundarySchema, inputProof, type InputProof, type SessionBoundary, type SessionTarget, type TextInput } from "./session.js";

export type Destination = {
  peerId: number; source: string; target: SessionTarget; owner: number; group: number; floor: number; ownerText?: true; compact?: true; models?: ModelGrant; files?: true;
};
export type OpenCodeBinding = Destination & { id: string; revision: number };
export type Renewal = { bindingId: string; checkpoint: string; previous: string | null; tag: string;
  prefixIds?: readonly string[] | undefined };
const admission = z.object({ tag: z.string().regex(/^[a-f0-9]{64}$/u), floor: z.number().int().safe().positive(),
  observed: z.number().int().nonnegative() }).strict();
type InputRoute = {
  provider: "codex" | "opencode" | "unbound";
  bindingId: string | null; revision: number; address: string;
  window?: string;
};
export type Operation = {
  id: string; key: string; bindingId: string; generation: number; revision: number;
  state: "prepared" | "dispatching" | "still_unknown" | "recorded" | "abandoned_unresolved" | "cancelled";
  input: InputProof; expires: number; epoch?: string; until?: number; abandonedAt?: number;
};
const compactAttempt = z.object({
  id: z.string().uuid(), key: z.string().min(1), bindingId: z.string().uuid(), generation: z.literal(1),
  epoch: z.string().uuid(), after: z.string().startsWith("msg_").max(128), count: z.number().int().positive(),
  at: z.number().int().positive(),
}).strict();
export type CompactAttempt = z.infer<typeof compactAttempt>;
export type Receipt = InputRoute & { inactive?: true; connection?: string | null; blocked: boolean; operationId: string; at: number; peerId: number; senderId: number };

// No schema changes on the default path. A disabled installation that has
// previously opted in still needs to recognise its peers and reject replay.
export function hasProvider(db: Database): boolean {
  return (db.pragma("table_info(bridge_bindings)") as { name: string }[]).some(c => c.name === "provider");
}

function install(db: Database) {
  if (db.prepare("SELECT 1 FROM bridge_bindings WHERE host_id = '@opencode'").get()) throw Error("Reserved host in use");
  db.exec(
    "ALTER TABLE bridge_bindings ADD COLUMN provider TEXT NOT NULL DEFAULT 'codex' " +
    "CHECK ((provider = 'codex' AND host_id <> '@opencode') OR (provider = 'opencode' AND host_id = '@opencode' AND attached = 0));" +
    "CREATE TRIGGER protect_provider BEFORE UPDATE ON bridge_bindings WHEN OLD.provider <> NEW.provider OR OLD.provider = 'opencode' " +
    "BEGIN SELECT RAISE(ABORT, 'Immutable OpenCode binding'); END;" +
    "CREATE TABLE bridge_input_routes (inbox_id TEXT PRIMARY KEY REFERENCES bridge_inbox(id), receipt TEXT NOT NULL);" +
    "CREATE TABLE opencode_sessions (binding_id TEXT PRIMARY KEY REFERENCES bridge_bindings(id), destination TEXT NOT NULL, boundary TEXT NOT NULL);"
  );
}

export class OpenCodeJournal {
  constructor(private readonly db: Database, private readonly store: BridgeStore, readonly enabled: boolean) {
    store.atomic(() => {
      if (!hasProvider(db)) {
        if (!enabled) throw Error("Missing provider schema");
        install(db);
        this.installOperations();
        // Pin legacy pending events while only their original Codex routes exist.
        const rows = db.prepare("SELECT id, payload, received_at FROM bridge_inbox WHERE payload IS NOT NULL AND state IN ('received','retryable','preparing')")
          .all() as { id: string; payload: string; received_at: number | null }[];
        for (const row of rows) this.capture(row.id, JSON.parse(row.payload) as BridgeInput, row.received_at ?? 0);
      }
      else if (enabled) this.installOperations();
    });
  }

  private installOperations() {
    this.db.exec("CREATE TABLE IF NOT EXISTS opencode_operations (id TEXT PRIMARY KEY, inbox_id TEXT NOT NULL UNIQUE REFERENCES bridge_inbox(id), " +
      "binding_id TEXT NOT NULL REFERENCES opencode_sessions(binding_id), message_id TEXT NOT NULL UNIQUE, part_id TEXT NOT NULL UNIQUE, " +
      "revision INTEGER NOT NULL, state TEXT NOT NULL, data TEXT NOT NULL);" +
      "CREATE UNIQUE INDEX IF NOT EXISTS opencode_one_writer ON opencode_operations(binding_id) WHERE state IN ('dispatching','still_unknown');");
  }

  bind(value: Destination & { boundary: SessionBoundary }): OpenCodeBinding {
    const { boundary, target, owner, group, peerId, floor, source } = value;
    const baseline = boundarySchema.parse(boundary);
    if (!this.enabled || ![owner, group, peerId, floor].every(n => Number.isSafeInteger(n) && n > 0) ||
      peerId <= 2_000_000_000 || owner >= 2_000_000_000 || !z.string().uuid().safeParse(source).success ||
      target.version !== "1.18.21" || !/^ses_[a-zA-Z0-9]+$/u.test(target.sessionID) ||
      !target.projectID || !path.isAbsolute(target.directory) || baseline.observed.length) throw Error("Invalid pilot destination");
    return this.store.atomic(() => {
      // Only an explicitly configured catalog can admit multiple destinations.
      // The persistent identities still reserve their slots when a pin is
      // absent, revoked, or unreadable. A new key must not duplicate a chat.
      const conflict = this.db.prepare("SELECT 1 FROM bridge_bindings WHERE provider='opencode' " +
        "AND (source_id=? OR thread_id=? OR peer_id=?) LIMIT 1").get(source, target.sessionID, peerId);
      if (this.recoveryFailed || conflict || !this.admitted(value) || (value.ownerText && !this.catalog) ||
        (value.compact && value.ownerText !== true) ||
        (value.files !== undefined && (value.files !== true || value.ownerText !== true || value.models || value.compact)) ||
        (value.models && (!value.ownerText || value.compact || !modelGrant.safeParse(value.models).success)) ||
        (!this.catalog && this.db.prepare("SELECT 1 FROM opencode_sessions LIMIT 1").get()))
        throw Error("OpenCode pilot already bound or unavailable");
      const binding: OpenCodeBinding = { id: randomUUID(), revision: 1, peerId, source, target, owner, group, floor,
        ...(value.ownerText ? { ownerText: true } : {}), ...(value.compact ? { compact: true } : {}),
        ...(value.files ? { files: true } : {}),
        ...(value.models ? { models: value.models } : {}) };
      // attached belongs to Codex. Preserve a hard off switch even for older
      // read-only helpers that don't know about the provider column.
      this.db.prepare("INSERT INTO bridge_bindings(id,provider,host_id,thread_id,source_id,title,peer_id,chat_id,chat_state,attached) " +
        "VALUES (?,'opencode','@opencode',?,?,'OpenCode',?,?,'ready',0)")
        .run(binding.id, target.sessionID, source, peerId, peerId - 2_000_000_000);
      this.db.prepare("INSERT INTO opencode_sessions(binding_id,destination,boundary) VALUES (?,?,?)")
        .run(binding.id, JSON.stringify(binding), JSON.stringify(baseline));
      this.store.setValue("vk-inbound-cursor:" + peerId, floor);
      return binding;
    });
  }

  private recoveryFailed = false;
  private readonly quarantined = new Set<string>();
  private catalog?: (destination: Destination) => boolean;
  private connection?: (peer: number) => string | null | undefined;

  scopeToCatalog(admit: (destination: Destination) => boolean, connection?: (peer: number) => string | null | undefined) {
    if (!this.enabled || this.catalog) throw Error("OpenCode catalog already configured or disabled");
    this.catalog = admit;
    if (connection) this.connection = connection;
  }

  private admitted(destination: Destination) {
    return this.enabled && (this.catalog?.(destination) ?? true);
  }

  ownsPeer(peerId: number): boolean {
    return !!this.db.prepare("SELECT 1 FROM bridge_bindings WHERE peer_id=? AND provider='opencode'").get(peerId);
  }

  // Optional corrupt destinations stay reserved, but never prevent recovery
  // of a different peer. The affected route reports the failure via byPeer.
  gatewayBindings(): OpenCodeBinding[] {
    if (!this.enabled) return [];
    try { return this.bindings().filter(b => this.admitted(b)); }
    catch { return []; }
  }

  // Routes can disappear between launches. Keep their outstanding work visible
  // without deserializing prompts, polling a session or making it deliverable.
  inactiveWork() {
    const admitted = new Set(this.catalog ? this.gatewayBindings().map(b => b.id) : []);
    const rows = this.db.prepare("SELECT id FROM bridge_bindings WHERE provider='opencode'").all() as { id: string }[];
    const ids = rows.map(row => row.id).filter(id => !admitted.has(id));
    if (!ids.length) return;
    const work = this.db.prepare(`WITH inactive(id) AS (SELECT value FROM json_each(?))
      SELECT
        (SELECT count(*) FROM opencode_operations WHERE binding_id IN inactive
          AND state IN ('prepared','dispatching','still_unknown')) AS inputs,
        (SELECT count(*) FROM inactive i JOIN bridge_values v ON v.key='oc-compact:'||i.id
          WHERE v.value <> 'null') AS compactions,
        (SELECT count(*) FROM inactive i JOIN bridge_values v ON v.key='oc-state:'||i.id
          WHERE json_extract(v.value,'$.awaiting.id') IS NOT NULL) AS awaiting,
        count(*) AS deliveries, min(CASE WHEN json_type(q.value)='integer' THEN CAST(q.value AS INTEGER) ELSE 0 END) AS oldest
      FROM bridge_delivery d LEFT JOIN bridge_values q ON q.key='oc-queued:'||d.key
      WHERE d.kind='send' AND d.revision>d.delivered_revision AND d.binding_id IN inactive`)
      .get(JSON.stringify(ids)) as { inputs: number; compactions: number; awaiting: number; deliveries: number; oldest: number | null };
    if (work.inputs || work.compactions || work.awaiting || work.deliveries) return work;
  }

  bindings(): OpenCodeBinding[] {
    if (this.recoveryFailed) throw Error("OpenCode recovery unavailable");
    const rows = this.db.prepare("SELECT s.destination, b.id, b.peer_id, b.source_id, b.thread_id FROM opencode_sessions s " +
      "JOIN bridge_bindings b ON b.id=s.binding_id WHERE b.provider='opencode'").all() as {
        destination: string; id: string; peer_id: number; source_id: string; thread_id: string }[];
    const valid: OpenCodeBinding[] = [];
    for (const row of rows) {
      if (this.quarantined.has(row.id)) continue;
      try {
        const b = JSON.parse(row.destination) as OpenCodeBinding;
        if (b.id !== row.id || b.peerId !== row.peer_id || b.source !== row.source_id || b.target.sessionID !== row.thread_id ||
          (b.compact !== undefined && (b.compact !== true || !b.ownerText)) ||
          (b.files !== undefined && (b.files !== true || !b.ownerText || b.models || b.compact)) ||
          (b.models !== undefined && (!b.ownerText || b.compact || !modelGrant.safeParse(b.models).success)) ||
          b.revision !== 1 || (b.ownerText !== undefined && b.ownerText !== true) || !Number.isSafeInteger(b.floor) || b.floor < 1) throw Error("Pilot destination mismatch");
        valid.push(b);
      } catch { this.quarantined.add(row.id); }
    }
    return valid;
  }

  byPeer(peer: number) {
    const current = this.bindings().find(b => b.peerId === peer);
    if (!current && this.ownsPeer(peer)) throw Error("OpenCode destination quarantined");
    return current;
  }

  private route(peer: number): InputRoute {
    const row = this.db.prepare("SELECT id,provider,host_id,source_id,thread_id FROM bridge_bindings WHERE peer_id=?")
      .get(peer) as { id: string; provider: "opencode" | "codex"; host_id: string; source_id: string; thread_id: string } | undefined;
    if (!row) return { provider: "unbound", bindingId: null, revision: 0, address: "" };
    if (row.provider === "opencode") {
      const b = this.byPeer(peer);
      if (!b || b.id !== row.id) throw Error("Pilot destination missing");
      const window = this.window(b)?.tag;
      return { provider: row.provider, bindingId: row.id, revision: b.revision, address: JSON.stringify(b),
        ...(window ? { window } : {}) };
    }
    return { provider: row.provider, bindingId: row.id, revision: this.store.streamGeneration(row.id),
      address: JSON.stringify([row.host_id, row.source_id, row.thread_id, this.store.bindingRepeaterRoute(row.id)]) };
  }

  capture(id: string, input: BridgeInput, receivedAt: number) {
    const route = this.route(input.peerId);
    // Old inbox records and callbacks have only the local receipt time.
    // A VK timestamp can shorten the existing deadline, never extend it.
    const sent = route.provider === "opencode" ? input.vkSentAtMs : undefined;
    const at = sent === undefined ? receivedAt :
      Number.isSafeInteger(sent) && sent > 0 ? Math.min(sent, receivedAt) : 0;
    const inactive = route.provider === "opencode" && !this.admitted(this.byPeer(input.peerId)!);
    const blocked = route.provider === "opencode" && (inactive ||
      !!this.compaction(route.bindingId!) || this.pending(route.bindingId!).some(op => op.state === "still_unknown"));
    const connection = route.provider === "opencode" ? this.connection?.(input.peerId) : undefined;
    const receipt: Receipt = { ...route, ...(inactive ? { inactive: true } : {}),
      ...(connection === undefined ? {} : { connection }), blocked,
      peerId: input.peerId, senderId: input.senderId, at, operationId: randomUUID() };
    this.db.prepare("INSERT INTO bridge_input_routes(inbox_id,receipt) VALUES (?,?)").run(id, JSON.stringify(receipt));
  }

  receipt(id: string): Receipt | null {
    const row = this.db.prepare("SELECT receipt FROM bridge_input_routes WHERE inbox_id=?").get(id) as { receipt: string } | undefined;
    return row ? JSON.parse(row.receipt) as Receipt : null;
  }

  // An owner may still write to a reserved VK conversation while the
  // corresponding project is not admitted. No catalog data is needed to
  // decline a fresh message privately. Never decline a possible dispatch.
  declineInactive(input: BridgeInput, receipt: Receipt, access: OwnerAccess): boolean {
    if (receipt.provider !== "opencode" || input.senderId !== access.ownerId || input.action ||
        input.conversationTitle !== undefined || input.editOfMessageId !== undefined || !this.current(input)) return false;
    const b = this.byPeer(input.peerId);
    const cmid = Number(/^message:(\d+)$/u.exec(input.eventId)?.[1]);
    if (!b || b.owner !== access.ownerId || b.group !== access.groupId || b.id !== receipt.bindingId ||
        !Number.isSafeInteger(cmid) || cmid <= b.floor || this.compaction(b.id)?.id === receipt.operationId) return false;
    const op = this.operation(receipt.operationId);
    if (op?.state === "prepared") this.move(op, "cancelled");
    return !op || op.state === "prepared" || op.state === "cancelled";
  }

  boundary(id: string): SessionBoundary {
    const row = this.db.prepare("SELECT boundary FROM opencode_sessions WHERE binding_id=?").get(id) as { boundary: string };
    return boundarySchema.parse(JSON.parse(row.boundary));
  }

  // A grant may end while the address and all previous receipts remain
  // immutable. Never rewrite the binding, its original floor or its history.
  window(b: OpenCodeBinding) {
    const value = this.store.getValue<unknown>("oc-window:" + b.id);
    if (value === null) return null;
    const window = admission.parse(value);
    if (window.floor <= b.floor) throw Error("Invalid OpenCode window");
    return window;
  }

  checkRenewal(b: OpenCodeBinding, grant: Renewal, floor?: number) {
    const previous = this.window(b);
    if (!b.ownerText || b.id !== grant.bindingId ||
        (previous?.tag ?? null) !== grant.previous || grant.previous === grant.tag) throw Error("Stale OpenCode grant");
    const { summary, id, checkpoint, last } = inspectBinding(this.db, b.target,
      { ownerId: b.owner, groupId: b.group, peerId: b.peerId, source: b.source,
        compact: b.compact, models: b.models, files: b.files }, grant.prefixIds);
    requireIdle(summary);
    if (id !== b.id || summary.checkpoint.digest !== grant.checkpoint ||
        (floor !== undefined && (floor < last || floor <= (previous?.floor ?? b.floor) ||
          floor < (this.store.getValue<number>("vk-inbound-cursor:" + b.peerId) ?? 0)))) throw new HistoryGap("Stale pilot");
    return checkpoint;
  }

  renew(b: OpenCodeBinding, grant: Renewal, floor: number) {
    this.store.atomic(() => {
      const checkpoint = this.checkRenewal(b, grant, floor);
      this.store.setValue("oc-window:" + b.id, admission.parse({ tag: grant.tag, floor, observed: checkpoint.observed.length }));
      this.store.setValue("vk-inbound-cursor:" + b.peerId, floor);
    });
  }

  advance(id: string, next: SessionBoundary): void {
    const b = boundarySchema.parse(next);
    const prev = this.boundary(id);
    if (b.fingerprint !== prev.fingerprint || JSON.stringify(b.ids) !== JSON.stringify(prev.ids) ||
      prev.observed.some((m, i) => m.id !== b.observed[i]?.id || (m.settled && m.settled !== b.observed[i]?.settled)))
      throw new HistoryGap("Stale OpenCode checkpoint");
    this.db.prepare("UPDATE opencode_sessions SET boundary=? WHERE binding_id=?").run(JSON.stringify(b), id);
  }

  operation(id: string): Operation | null {
    const row = this.db.prepare("SELECT data FROM opencode_operations WHERE id=?").get(id) as { data: string } | undefined;
    return row ? JSON.parse(row.data) as Operation : null;
  }

  deliveryFloor(b: OpenCodeBinding, key: string): number {
    const parent = this.store.getValue<string>("oc-parent:" + key);
    if (!parent) {
      // Replies to slash commands can also lose their VK acknowledgment.
      // A prior delivery with the same body must not settle this command.
      const operation = key.split(":")[3];
      if (!operation || !z.string().uuid().safeParse(operation).success) return b.floor;
      const source = this.store.getValue<string>("oc-command:" + operation);
      if (!source) return b.floor;
      const receipt = this.receipt(source);
      if (receipt?.operationId !== operation || receipt.bindingId !== b.id || receipt.revision !== b.revision)
        throw Error("Invalid VK command origin");
      return this.messageFloor(b, source);
    }
    const row = this.db.prepare("SELECT inbox_id FROM opencode_operations WHERE binding_id=? AND message_id=?")
      .get(b.id, parent) as { inbox_id: string } | undefined;
    if (!row) return b.floor; // The parent was sent directly in Desktop.
    return this.messageFloor(b, row.inbox_id);
  }

  private messageFloor(b: OpenCodeBinding, key: string) {
    const [, event] = z.tuple([z.literal(b.peerId), z.string().regex(/^message:\d+$/u)]).parse(JSON.parse(key));
    const cmid = Number(event.slice("message:".length));
    if (!Number.isSafeInteger(cmid) || cmid <= b.floor) throw Error("Invalid VK origin");
    return cmid;
  }

  // summarize has no external idempotency key. Seal the precise history
  // position before dispatch, even if both the ACK and the process are lost.
  compaction(id: string): CompactAttempt | null {
    const raw = this.store.getValue<unknown>("oc-compact:" + id);
    if (raw === null) return null;
    const op = compactAttempt.parse(raw);
    const receipt = this.receipt(op.key);
    if (op.bindingId !== id || receipt?.operationId !== op.id || receipt.bindingId !== id ||
      receipt.revision !== op.generation || this.store.inputState(op.key) !== "uncertain")
      throw Error("Inconsistent OpenCode compaction");
    return op;
  }

  sealed(id: string, after: string) {
    return this.store.getValue<string>("oc-compact-after:" + id + ":" + after) !== null;
  }

  startCompact(value: CompactAttempt) {
    const op = compactAttempt.parse(value);
    if (this.compaction(op.bindingId) || this.sealed(op.bindingId, op.after) ||
        this.store.inputState(op.key) !== "preparing") throw Error("Stale compaction");
    this.store.markInputSending([op.key]);
    this.store.finishInput(op.key, true);
    if (/^message:\d+$/u.test(JSON.parse(op.key)[1]))
      this.store.setValue("oc-command:" + op.id, op.key);
    this.store.setValue("oc-compact-after:" + op.bindingId + ":" + op.after, op.id);
    this.store.setValue("oc-compact:" + op.bindingId, op);
    return op;
  }

  finishCompact(op: CompactAttempt, result: "refused" | "released" | { marker: string; summary: string }) {
    if (this.compaction(op.bindingId)?.id !== op.id) throw Error("Stale compaction");
    this.store.setValue("oc-compact-result:" + op.id, { ...op, result });
    this.store.setValue("oc-compact:" + op.bindingId, null);
    if (result === "refused") this.store.setValue("oc-compact-after:" + op.bindingId + ":" + op.after, null);
    if (result !== "released") this.store.finishInput(op.key);
  }

  recordedIds(id: string): Set<string> {
    const rows = this.db.prepare("SELECT message_id FROM opencode_operations WHERE binding_id=? AND state='recorded'")
      .all(id) as { message_id: string }[];
    return new Set(rows.map(row => row.message_id));
  }

  pending(id: string): Operation[] {
    const rows = this.db.prepare("SELECT data FROM opencode_operations WHERE binding_id=? AND state IN ('dispatching','still_unknown','abandoned_unresolved')")
      .all(id) as { data: string }[];
    return rows.map(r => JSON.parse(r.data) as Operation);
  }

  dispatchDeadline(r: Receipt): number {
    return r.at > 0 ? r.at + 120_000 : 0;
  }

  prepare(key: string, r: Receipt, input: TextInput): Operation {
    const binding = this.byPeer(r.peerId);
    if (!binding || binding.id !== r.bindingId || (input.parts.length > 1 && !binding.files)) throw Error("Invalid input grant");
    const op: Operation = { id: r.operationId, key, bindingId: r.bindingId!, generation: r.revision, revision: 1,
      state: "prepared", input: inputProof(input, binding.target.sessionID), expires: this.dispatchDeadline(r) };
    this.db.prepare("INSERT INTO opencode_operations(id,inbox_id,binding_id,message_id,part_id,revision,state,data) VALUES(?,?,?,?,?,?,?,?)")
      .run(op.id, key, op.bindingId, input.messageID, input.parts[0].id, op.revision, op.state, JSON.stringify(op));
    return op;
  }

  move(op: Operation, state: Operation["state"], facts: Pick<Operation, "epoch" | "until" | "abandonedAt"> = {}): Operation {
    const next = { ...op, ...facts, state, revision: op.revision + 1 };
    const result = this.db.prepare("UPDATE opencode_operations SET revision=?, state=?, data=? WHERE id=? AND revision=? AND state=? AND binding_id=?")
      .run(next.revision, state, JSON.stringify(next), op.id, op.revision, op.state, op.bindingId);
    if (!result.changes) throw Error("Stale OpenCode operation");
    return next;
  }

  recover() {
    // The control marker belongs only to the original live attempt. Retire
    // it on restart even with OpenCode disabled, preserving any first_view.
    this.db.prepare("UPDATE bridge_delivery SET delivered_revision=revision WHERE binding_id IS NULL " +
      "AND kind='send' AND key GLOB 'oc:pair:*' AND delivered_revision<revision").run();
    if (!this.enabled) return;
    let bindings: OpenCodeBinding[];
    try { bindings = this.bindings(); }
    catch {
      // Failure of the entire optional table still must not prevent Codex
      // from opening its own journal. No OpenCode fallback in this process.
      this.recoveryFailed = true;
      return;
    }
    for (const binding of bindings) {
      try {
        this.store.atomic(() => {
          this.boundary(binding.id);
          this.compaction(binding.id);
          for (const op of this.pending(binding.id)) {
            if (op.bindingId !== binding.id || op.generation !== binding.revision) throw Error("Stale OpenCode operation");
            if (op.state === "dispatching") this.move(op, "still_unknown");
          }
        });
      } catch { this.quarantined.add(binding.id); }
    }
  }

  claimDelivery(id: number, revision: number, bindingId: string | null, peerId: number): boolean {
    return this.db.prepare("UPDATE bridge_delivery SET first_view=view WHERE id=? AND revision=? AND delivered_revision<revision " +
      "AND binding_id IS ? AND peer_id=? AND first_view IS NULL AND handle IS NULL AND kind='send'")
      .run(id, revision, bindingId, peerId).changes === 1;
  }

  current(input: BridgeInput): boolean {
    const current = this.route(input.peerId);
    return (input.mergedEventIds ?? [input.eventId]).every(event => {
      const r = this.receipt(JSON.stringify([input.peerId, event]));
      return !!r && r.peerId === input.peerId && r.senderId === input.senderId && r.provider === current.provider &&
        r.bindingId === current.bindingId && r.revision === current.revision && r.address === current.address &&
        r.window === current.window;
    });
  }
}

// Local acceptance probe. Use a single read-only snapshot, never open the
// migrating BridgeStore, and select only metadata, including on an active WAL.
export function traceOpenCode(file: string, peer: number, cmid: number) {
  if (!path.isAbsolute(file) || !Number.isSafeInteger(peer) || peer <= 2_000_000_000 ||
      !Number.isSafeInteger(cmid) || cmid < 1) throw Error("Invalid OpenCode trace selector");
  const db = new DatabaseConstructor(file, { readonly: true, fileMustExist: true });
  try {
    return db.transaction(() => {
      const raw = db.prepare("SELECT o.id AS operation, o.message_id AS input, o.state, o.binding_id AS binding, " +
        "json_extract(r.receipt,'$.revision') AS generation FROM opencode_operations o " +
        "JOIN bridge_bindings b ON b.id=o.binding_id JOIN bridge_input_routes r ON r.inbox_id=o.inbox_id " +
        "WHERE o.inbox_id=? AND b.peer_id=? AND b.provider='opencode' " +
        "AND json_extract(r.receipt,'$.bindingId')=b.id AND json_extract(r.receipt,'$.operationId')=o.id")
        .get(JSON.stringify([peer, "message:" + cmid]), peer);
      if (!raw) return null;
      const op = z.object({ operation: z.string().uuid(), binding: z.string().uuid(), generation: z.number().int().positive(),
        input: z.string().regex(/^msg_[a-z0-9_]{1,124}$/iu), state: z.enum(["prepared", "dispatching", "recorded",
          "still_unknown", "abandoned_unresolved", "cancelled"]) }).parse(raw);
      const prefix = "oc:" + op.binding + ":" + op.generation + ":";
      const rows = op.state !== "recorded" ? [] : db.prepare(
        "SELECT d.id, substr(d.key,?) AS suffix, d.first_view IS NOT NULL AS attempted, " +
        "d.revision=d.delivered_revision AS done, json_extract(d.handle,'$.peerId') AS recipient, " +
        "json_extract(d.handle,'$.conversationMessageId') AS cmid FROM bridge_delivery d " +
        "JOIN bridge_values proof ON proof.key='oc-parent:'||d.key AND proof.value=? " +
        "WHERE d.binding_id=? AND d.peer_id=? AND substr(d.key,1,?)=? AND d.kind='send' ORDER BY d.id")
        .all(prefix.length + 1, JSON.stringify(op.input), op.binding, peer, prefix.length, prefix) as {
          id: number; suffix: string; attempted: number; done: number; recipient: unknown; cmid: number | null }[];
      const fragments = rows.map(row => {
        const match = /^(msg_[a-z0-9_]{1,124}):(?:(progress|final):([0-9]{1,2})|(aborted|failed|no_text|withheld|model))$/iu.exec(row.suffix);
        if (!match) throw Error("Invalid OpenCode fragment");
        const delivered = row.done && row.recipient === peer && row.cmid !== null && Number.isSafeInteger(row.cmid) && row.cmid > cmid;
        return { message: match[1]!, kind: match[2] ?? match[4]!, part: Number(match[3] ?? 0), randomId: row.id,
          state: delivered ? "delivered" : row.attempted || row.done ? "unknown" : "queued",
          cmid: delivered ? row.cmid : null };
      });
      return { peer, cmid, ...op, fragments };
    })();
  } finally { db.close(); }
}
