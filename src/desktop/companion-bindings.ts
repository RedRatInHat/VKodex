import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import Database from "better-sqlite3";
import { comparablePath } from "../core/paths.js";
import { validThreadId, type CompanionBindingSource } from "./companion-profile.js";

// Read the committed binding, never the pending draft or the list of local
// Codex sessions. The primary applies the same constraints independently.
const eligible = ` FROM bridge_bindings b
  WHERE b.host_id='local' AND b.source_id=? AND b.attached=1 AND b.paused=0
  AND b.chat_state='ready' AND b.chat_id>0 AND b.peer_id=2000000000+b.chat_id
  AND (SELECT value FROM bridge_values WHERE key='identity')=?
  AND (SELECT value FROM bridge_values WHERE key='primary-codex-home')=?
  AND NOT EXISTS (SELECT 1 FROM managed_owner_bindings m
    WHERE m.host_id=b.host_id AND m.thread_id=b.thread_id
    AND m.source_id=b.source_id AND m.state<>'retired')`;

export function bindingSource(file: string, home: string): CompanionBindingSource {
  const database = realpathSync.native(file);
  const db = new Database(database, { readonly: true, fileMustExist: true, timeout: 300 });
  try {
    const value = db.prepare("SELECT value FROM bridge_values WHERE key=?").pluck();
    const identity: unknown = JSON.parse(String(value.get("identity")));
    const primaryHome: unknown = JSON.parse(String(value.get("primary-codex-home")));
    if (typeof identity !== "string" || typeof primaryHome !== "string") throw new Error("Bridge not initialized");
    const digest = createHash("sha256").update(comparablePath(home)).digest("hex");
    return { database, sourceId: primaryHome === digest ? "" : digest.slice(0, 24), identity, primaryHome };
  } finally { db.close(); }
}

const keys = (source: CompanionBindingSource) =>
  [source.sourceId, JSON.stringify(source.identity), JSON.stringify(source.primaryHome)];

/** Pairing only. The operator supplies the expected VK peer, the committed database supplies its binding ID. */
export function controlBindingSource(file: string, home: string, threadId: string, peerId: number): CompanionBindingSource {
  if (!validThreadId(threadId) || !Number.isSafeInteger(peerId) || peerId <= 2_000_000_000 || peerId > 2_147_483_647)
    throw new Error("Invalid control chat");
  const source = bindingSource(file, home);
  const db = new Database(source.database, { readonly: true, fileMustExist: true, timeout: 300 });
  try {
    const rows = db.prepare("SELECT b.id" + eligible + " AND b.thread_id=? AND b.peer_id=? LIMIT 2")
      .pluck().all(...keys(source), threadId, peerId);
    if (rows.length !== 1 || !validThreadId(rows[0])) throw new Error("Expected one active control binding");
    return { ...source, control: { threadId, peerId, bindingId: rows[0] } };
  } finally { db.close(); }
}

export type CheckControl = (target: { sourceId: string; threadId: string; bindingId: string }) => void;

export function openBindingReader(
  source: CompanionBindingSource, home: string, database: string, threads: readonly string[] = [],
) {
  const current = bindingSource(database, home);
  if (current.sourceId !== source.sourceId || current.identity !== source.identity || current.primaryHome !== source.primaryHome
    || comparablePath(current.database) !== comparablePath(source.database)) throw new Error("VKodex binding database mismatch");
  const db = new Database(current.database, { readonly: true, fileMustExist: true, timeout: 300 });
  try {
    const args = keys(source);
    const select = "SELECT b.thread_id" + eligible;
    const all = db.prepare<unknown[], string>(select + " ORDER BY b.id").pluck();
    const one = db.prepare(select + " AND b.thread_id=?");
    const fixed = new Set(threads);
    const allowed = (id: string) => !fixed.size || fixed.has(id);
    const target = source.control;
    const exact = target && db.prepare(select + " AND b.thread_id=? AND b.id=? AND b.peer_id=?");
    return {
      allowed,
      list: () => all.all(...args).filter(allowed),
      contains: (id: string) => allowed(id) && !!one.get(...args, id),
      controls: (id: string, bindingId: string) => !!target && target.threadId === id && target.bindingId === bindingId
        && allowed(id) && !!exact?.get(...args, id, bindingId, target.peerId),
      close: () => db.close(),
    };
  } catch (error) {
    db.close();
    throw error;
  }
}
