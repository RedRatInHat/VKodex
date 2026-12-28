import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import Database from "better-sqlite3";
import { z } from "zod";
import { hasProvider } from "../bridge/application-schema.js";
import { checkCatalog, entryCode } from "./catalog.js";
import { creationHistory, type CreationRecord } from "./creation-journal.js";
import { matchesModelPin, readOpenCodeAccess } from "./access.js";
import { createdScope } from "./capabilities.js";
import type { OwnerText } from "./pilot.js";
import { boundarySchema, checkpointDigest, sessionHistoryLimit, type SessionTarget } from "./session.js";

// Use the same decoder as the journal, but never initialize its recovery machinery.
// Every versioned grant must be consumed through its own original destination.
export const openCodePermissionReader = {
  modules: ["opencode/access.js", "opencode/capabilities.js", "opencode/journal.js"],
  inspect(db: Database.Database): number {
    if (!hasProvider(db) || !db.prepare("SELECT 1 FROM bridge_bindings WHERE provider='opencode' LIMIT 1").get()) return 0;
    const rows = db.prepare(`SELECT b.id,b.peer_id,b.source_id,b.thread_id,s.destination
      FROM bridge_bindings b LEFT JOIN opencode_sessions s ON b.id=s.binding_id
      WHERE b.provider='opencode' AND b.host_id='@opencode' AND b.attached=0`).iterate() as Iterable<{
        id: string; peer_id: number; source_id: string; thread_id: string; destination: string;
      }>;
    let count = 0;
    for (const row of rows) {
      const { binding } = readOpenCodeAccess(db, row.id, row.destination);
      if (binding.peerId !== row.peer_id || binding.source !== row.source_id || binding.target.sessionID !== row.thread_id ||
          binding.revision !== 1 || !Number.isSafeInteger(binding.floor) || binding.floor < 1)
        throw Error("Wrong OpenCode route");
      if (binding.permissionRevision !== undefined) count++;
    }
    return count;
  },
};

// Diagnostic only. A journal cannot establish that the old client stopped,
// the actual Desktop history matches, or today's VK audience is still safe.
// Do not open BridgeStore here: even startup recovery changes the evidence.
export function inspectOpenCodeJournal(file: string, target: SessionTarget, grant: OwnerText, prefix: readonly string[] = [],
  creation?: CreationRecord) {
  if (!path.isAbsolute(file)) throw Error("Invalid pilot inspection");
  const db = new Database(file, { readonly: true, fileMustExist: true, timeout: 2500 });
  try { return db.transaction(() => inspectBinding(db, target, grant, prefix, creation).summary)(); }
  finally { db.close(); }
}

// Also check inside the activation transaction. The public report never
// returns identifiers, old prompt hashes or a capability to activate.
export function inspectBinding(db: Database.Database, target: SessionTarget, grant: OwnerText, prefix: readonly string[] = [],
  creation?: CreationRecord) {
  const { peerId, source, ownerId, groupId } = grant;
  checkCatalog([{ peerId, source, target }]);
  if (!Number.isSafeInteger(ownerId) || ownerId <= 0 || ownerId >= 2_000_000_000 ||
      !Number.isSafeInteger(groupId) || groupId <= 0) throw Error("Invalid pilot inspection");
  const rows = db.prepare(`SELECT b.id,b.source_id,b.thread_id,s.destination,s.boundary
    FROM bridge_bindings b LEFT JOIN opencode_sessions s ON b.id=s.binding_id
    WHERE b.provider='opencode' AND b.peer_id=? AND b.host_id='@opencode' AND b.attached=0`)
    .all(peerId) as { id: string; source_id: string; thread_id: string; destination: string; boundary: string }[];
  const row = rows[0];
  if (rows.length !== 1 || !row || row.source_id !== source || row.thread_id !== target.sessionID)
    throw Error("Wrong OpenCode route");
  const id = z.string().uuid().parse(row.id);
  const { binding, window, legacyTextCount } = readOpenCodeAccess(db, id, row.destination);
  const code = entryCode({ peerId, source, target, ownerText: grant, ...(creation && { creation }) }, grant, binding);
  const expected = { id, revision: 1, peerId, source, target, owner: ownerId, group: groupId, floor: binding.floor,
    ownerText: true, ...(grant.compact ? { compact: true } : {}), ...(binding.models ? { models: binding.models } : {}),
    ...(binding.modelCatalog ? { modelCatalog: binding.modelCatalog } : {}),
    ...(grant.files ? { files: true } : {}),
    ...(binding.permissionRevision ? { permissionRevision: binding.permissionRevision } : {}) };
  if (!Number.isSafeInteger(binding.floor) || binding.floor < 1 || !matchesModelPin(binding, grant.models) ||
      !isDeepStrictEqual(binding, expected))
    throw Error("Pilot address or scope changed");
  const checkpoint = boundarySchema.parse(JSON.parse(row.boundary));
  const stored = db.prepare("SELECT value FROM bridge_values WHERE key=?").pluck();
  const read = (key: string) => JSON.parse((stored.get(key) as string | undefined) ?? "null");
  if (!!checkpoint.created !== !!creation || read("oc-creation:" + id) !== (creation?.ticket.id ?? null) ||
      (creation && (prefix.length || !createdScope(grant, creation.ticket.id) ||
        window || binding.permissionRevision || !creationHistory(grant, target, read).confirms(creation, target.sessionID))))
    throw Error("Unverified pilot creation");
  const ids = [...checkpoint.ids, ...checkpoint.observed.map(m => m.id)];
  if (checkpoint.ids.length !== (creation ? 0 : prefix.length + 2) || prefix.some((value, i) => value !== checkpoint.ids[i]) ||
      ids.length > sessionHistoryLimit || new Set(ids).size !== ids.length ||
      (legacyTextCount && (legacyTextCount < checkpoint.ids.length || legacyTextCount > ids.length)))
    throw Error("Inconsistent pilot checkpoint");
  const count = (sql: string, ...params: (string | number)[]) => db.prepare(sql).pluck().get(...params) as number;
  const operations = db.prepare(`SELECT count(*) FILTER (WHERE o.state='recorded') recorded,
    count(*) FILTER (WHERE o.state NOT IN ('recorded','cancelled')) unresolved,
    count(*) FILTER (WHERE o.state='abandoned_unresolved') abandoned,
    count(*) FILTER (WHERE json_extract(r.receipt,'$.bindingId') IS NOT o.binding_id OR
      json_extract(r.receipt,'$.operationId') IS NOT o.id OR json_extract(r.receipt,'$.revision') IS NOT 1 OR
      json_extract(r.receipt,'$.peerId') IS NOT ? OR json_extract(r.receipt,'$.provider') IS NOT 'opencode' OR
      json_extract(r.receipt,'$.senderId') IS NOT ? OR json_extract(r.receipt,'$.address') IS NOT ? OR
      (o.state='recorded' AND o.message_id NOT IN (SELECT json_extract(value,'$.id') FROM json_each(?)
        WHERE json_extract(value,'$.settled') IS NOT NULL))) inconsistent
    FROM opencode_operations o LEFT JOIN bridge_input_routes r ON r.inbox_id=o.inbox_id
    WHERE o.binding_id=?`).get(peerId, ownerId, row.destination, JSON.stringify(checkpoint.observed), id) as {
      recorded: number; unresolved: number; abandoned: number; inconsistent: number };
  // Keys are JSON [peerId,eventId]. Use the indexed prefix range; GLOB
  // with a leading '[' would scan the entire inbox of unrelated peers.
  const inbox = count("SELECT count(*) FROM bridge_inbox WHERE id >= ? AND id < ? AND state <> 'done'",
    "[" + peerId + ",", "[" + peerId + "-");
  // Include prior attempts retired at startup without a delivery handle.
  // A first_view alone never proves that VK accepted or rejected a send.
  const deliveries = db.prepare(`SELECT
    count(*) FILTER (WHERE revision<>delivered_revision AND first_view IS NULL) pending,
    count(*) FILTER (WHERE first_view IS NOT NULL AND (revision<>delivered_revision OR handle IS NULL
      OR peer_id<>CASE WHEN key GLOB 'oc-private:*' THEN ? ELSE ? END
      OR json_extract(handle,'$.peerId') IS NOT peer_id
      OR json_type(handle,'$.conversationMessageId') IS NOT 'integer'
      OR json_extract(handle,'$.conversationMessageId')<=CASE WHEN key GLOB ? THEN ? ELSE 0 END)) uncertain
    FROM bridge_delivery WHERE kind IN ('send','panel') AND (key GLOB ? OR key GLOB ? OR key GLOB ? OR key GLOB ?)`)
    .get(ownerId, peerId, "oc:" + id + ":*", binding.floor,
      "oc:" + id + ":*", "oc:pair:" + code + ":*", "oc-private:" + code + ":*", "oc-private:list:*" + code + "*") as {
      pending: number; uncertain: number };
  const status = db.prepare(`SELECT json_extract(value,'$.state') state, json_extract(value,'$.issue') issue,
    json_extract(value,'$.awaiting.id') IS NOT NULL awaiting FROM bridge_values WHERE key=?`).get("oc-state:" + id) as
    { state: string; issue: string | null; awaiting: number } | undefined;
  const summary = {
    checkpoint: { digest: checkpointDigest(checkpoint),
      observed: checkpoint.observed.length, unsettled: checkpoint.observed.filter(item => !item.settled).length },
    operations, inbox, deliveries, awaiting: status?.awaiting ?? null,
    compacting: count("SELECT count(*) FROM bridge_values WHERE key=? AND value<>'null'", "oc-compact:" + id),
    lastObservedIdle: status?.state === "idle" && status.issue === null,
  };
  const last = count("SELECT coalesce(max(json_extract(handle,'$.conversationMessageId')),0) FROM bridge_delivery WHERE peer_id=? AND handle IS NOT NULL", peerId);
  return { summary, id, checkpoint, last, binding, address: row.destination, window, legacyTextCount };
}

export function recordedInputs(db: Database.Database, id: string): Set<string> {
  const rows = db.prepare("SELECT message_id FROM opencode_operations WHERE binding_id=? AND state='recorded'")
    .all(id) as { message_id: string }[];
  return new Set(rows.map(row => row.message_id));
}

export function requireIdle(report: ReturnType<typeof inspectBinding>["summary"]) {
  if (!report.lastObservedIdle || report.inbox || report.awaiting !== 0 || report.compacting ||
      report.operations.unresolved || report.operations.inconsistent || report.deliveries.pending || report.deliveries.uncertain)
    throw Error("Pilot needs reconciliation");
}
