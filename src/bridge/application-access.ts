import { createHash } from "node:crypto";
import type { Database } from "better-sqlite3";
import { z } from "zod";

type Scope = { provider: string; id: string; address: string };
export type PermissionSelection = { id: string; revision: number; permissionRevision?: number };
const digest = (parts: unknown[]) => createHash("sha256").update(JSON.stringify(parts)).digest("hex");
const key = (s: Scope) => "application-access:" + JSON.stringify([s.provider, s.id]);
const scopeHash = (s: Scope) => digest([s.provider, s.id, s.address]);
const record = z.object({
  scope: z.string().regex(/^[0-9a-f]{64}$/u),
  revision: z.number().int().safe().positive(),
  rights: z.unknown(),
}).strict();

// The binding and its original input receipts predate mutable permissions.
// Missing on both sides means legacy. A missing or foreign record on just
// one side must never silently grant the original rights again.
export function readPermissions(db: Database, scope: Scope, expected: number | undefined) {
  const value = db.prepare("SELECT value FROM bridge_values WHERE key=?").pluck().get(key(scope)) as string | undefined;
  if (value === undefined && expected === undefined) return;
  const parsed = value !== undefined && record.parse(JSON.parse(value));
  if (!parsed || parsed.revision !== expected || parsed.scope !== scopeHash(scope) || parsed.rights === undefined)
    throw Error("Application permission scope changed");
  return parsed;
}

// The adapter verifies native evidence and writes the companion revision
// to its admission record in this same transaction. A revocation is a new
// record too, so restoring identical rights cannot resurrect old buttons.
export function replacePermissions(db: Database, scope: Scope, expected: number | undefined, rights: unknown) {
  if (!db.inTransaction || rights === undefined) throw Error("Invalid permission transition");
  const previous = readPermissions(db, scope, expected);
  const next = record.parse({ scope: scopeHash(scope), revision: (previous?.revision ?? 0) + 1, rights });
  db.prepare("INSERT INTO bridge_values(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value")
    .run(key(scope), JSON.stringify(next));
  return next.revision;
}

export function permissionTag(b: PermissionSelection, window?: string) {
  return b.permissionRevision === undefined ? window : digest([b.id, b.revision, window, b.permissionRevision]);
}
