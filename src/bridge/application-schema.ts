import type { Database } from "better-sqlite3";
import { assertPriorPermissionFormat } from "./application-access.js";

const base = `id TEXT PRIMARY KEY, host_id TEXT NOT NULL, thread_id TEXT NOT NULL, title TEXT NOT NULL,
  peer_id INTEGER UNIQUE, chat_id INTEGER, chat_state TEXT NOT NULL DEFAULT 'planned',
  attached INTEGER NOT NULL DEFAULT 1, paused INTEGER NOT NULL DEFAULT 0,
  source_id TEXT NOT NULL DEFAULT '', source_label TEXT, rollout_path TEXT`;
const unique = "UNIQUE(host_id, thread_id, source_id)";
export const bindingColumns = base + ",\n  " + unique;

export function hasProvider(db: Database): boolean {
  return (db.pragma("table_info(bridge_bindings)") as { name: string }[]).some(c => c.name === "provider");
}

export function assertApplicationKey(key: string): void {
  if (typeof key !== "string" || !/^[a-z][a-z0-9_-]{0,47}$/u.test(key) || key === "unbound" || key === "codex")
    throw Error("Invalid application key");
}

const legacyProvider = "provider TEXT NOT NULL DEFAULT 'codex' " +
  "CHECK ((provider = 'codex' AND host_id <> '@opencode') OR (provider = 'opencode' AND host_id = '@opencode' AND attached = 0))";
const legacyGuard = "CREATE TRIGGER protect_provider BEFORE UPDATE ON bridge_bindings WHEN OLD.provider <> NEW.provider OR OLD.provider = 'opencode' " +
  "BEGIN SELECT RAISE(ABORT, 'Immutable OpenCode binding'); END";

const applicationProvider = `provider TEXT NOT NULL DEFAULT 'codex' CHECK (
  (provider = 'codex' AND host_id NOT GLOB '@*') OR
  (provider NOT IN ('codex', 'unbound') AND length(provider) BETWEEN 1 AND 48
    AND instr(provider, char(0)) = 0 AND provider GLOB '[a-z]*' AND provider NOT GLOB '*[^a-z0-9_-]*'
    AND host_id = '@' || provider AND attached = 0 AND peer_id > 2000000000 AND peer_id IS NOT NULL
    AND length(thread_id) > 0 AND length(source_id) > 0))`;
const applicationGuard = `CREATE TRIGGER protect_provider BEFORE UPDATE ON bridge_bindings
  WHEN OLD.provider <> NEW.provider OR OLD.provider <> 'codex'
  BEGIN SELECT RAISE(ABORT, 'Immutable application binding'); END`;

type Format = "legacy" | "applications";
const formats = {
  legacy: { provider: legacyProvider, guard: legacyGuard },
  applications: { provider: applicationProvider, guard: applicationGuard },
};

/** Only for the first installation. Existing stores change format offline. */
export function installProviderColumn(db: Database, format: Format): void {
  const match = format === "legacy" ? "@opencode" : "@*";
  if (db.prepare("SELECT 1 FROM bridge_bindings WHERE host_id GLOB ?").get(match)) throw Error("Reserved host in use");
  db.exec("ALTER TABLE bridge_bindings ADD COLUMN " + formats[format].provider + ";" + formats[format].guard);
}

export function assertProviderSupported(db: Database, key: string) {
  if (currentFormat(db).format === "legacy" && key !== "opencode")
    throw Error("The existing application catalog requires an offline upgrade");
}

function definition(format: Format, quoted: boolean) {
  const name = quoted ? '"bridge_bindings"' : "bridge_bindings";
  return "CREATE TABLE " + name + " (" + base + ", " + formats[format].provider + ",\n  " + unique + ")";
}

function currentFormat(db: Database) {
  const schema = db.prepare("SELECT name, sql FROM main.sqlite_schema WHERE tbl_name='bridge_bindings' AND sql IS NOT NULL")
    .all() as { name: string; sql: string }[];
  const table = schema.find(item => item.name === "bridge_bindings")?.sql;
  const guard = schema.find(item => item.name === "protect_provider")?.sql;
  // Never replace an unrecognised schema, index or trigger. In particular,
  // a pinned helper or another client may have its own migration in flight.
  if (schema.length === 2 && table) {
    const quoted = table.startsWith('CREATE TABLE "bridge_bindings"');
    for (const format of ["legacy", "applications"] as const) {
      if (table === definition(format, quoted) && guard === formats[format].guard) return { format, quoted };
    }
  }
  throw Error("Unexpected binding schema");
}

/** Check even when a binary downgrade needs no binding schema change. Older
 * releases cannot see sealed work or remember contradictory VK receipts.
 * Catalog-only migration fixtures and old stores can lack the newer tables. */
export function assertRollbackQueuesEmpty(db: Database, checkPermissions = assertPriorPermissionFormat): void {
  const exists = db.prepare("SELECT 1 FROM main.sqlite_schema WHERE type='table' AND name=?");
  if (exists.get("bridge_sealed_input_batches") && db.prepare("SELECT 1 FROM main.bridge_sealed_input_batches LIMIT 1").get())
    throw Error("Cannot roll back with sealed inputs");
  if (exists.get("bridge_input_batches") && db.prepare("SELECT 1 FROM main.bridge_input_batches LIMIT 1").get())
    throw Error("Cannot roll back with pending input batches");
  if (exists.get("bridge_values")) checkPermissions(db);
  if (exists.get("bridge_values") && db.prepare("SELECT 1 FROM main.bridge_values WHERE key GLOB 'vk-receipt-conflict:*' LIMIT 1").get() &&
      db.prepare(`SELECT 1 FROM main.bridge_delivery d JOIN main.bridge_values v ON v.key='vk-receipt-conflict:' || d.peer_id || ':' || d.id
        WHERE d.first_view IS NOT NULL AND d.handle IS NULL AND d.revision > d.delivered_revision LIMIT 1`).get())
    throw Error("Cannot roll back with conflicting VK receipts");
}

/** Explicit maintenance on an offline database. Never called on ordinary open.
 * Keep the existing table name for inbound foreign keys. Rebuild only this
 * table, preserving even its rowids, peer uniqueness and source-scoped keys. */
export function migrateBindingProviders(db: Database, target: Format): void {
  if (db.inTransaction || db.readonly) throw Error("Binding migration requires an idle writable database");
  const foreignKeys = db.pragma("foreign_keys", { simple: true });
  db.pragma("foreign_keys = OFF");
  try {
    if (db.pragma("foreign_keys", { simple: true })) throw Error("Cannot isolate binding migration");
    db.transaction(() => {
      const { format, quoted } = currentFormat(db);
      if (target === "legacy") assertRollbackQueuesEmpty(db);
      if (format === target) return;
      if (target === "legacy" && db.prepare("SELECT 1 FROM bridge_bindings WHERE provider NOT IN ('codex','opencode') LIMIT 1").get())
        throw Error("Cannot roll back with additional application bindings");
      if ((db.pragma("foreign_key_check") as unknown[]).length) throw Error("Existing binding references are invalid");
      // All DDL comes from this binary. No SQL from a saved catalog is executed.
      db.exec(`CREATE TEMP TABLE saved_bridge_bindings AS SELECT rowid AS original_rowid, * FROM main.bridge_bindings;
        DROP TABLE main.bridge_bindings;
        ${definition(target, quoted)};
        INSERT INTO main.bridge_bindings(rowid,id,host_id,thread_id,title,peer_id,chat_id,chat_state,attached,paused,
          source_id,source_label,rollout_path,provider) SELECT * FROM temp.saved_bridge_bindings;
        ${formats[target].guard};`);
      if (currentFormat(db).format !== target ||
          db.prepare("SELECT * FROM temp.saved_bridge_bindings EXCEPT SELECT rowid, * FROM main.bridge_bindings").get() ||
          db.prepare("SELECT rowid, * FROM main.bridge_bindings EXCEPT SELECT * FROM temp.saved_bridge_bindings").get() ||
          (db.pragma("foreign_key_check") as unknown[]).length) throw Error("Binding migration verification failed");
      db.exec("DROP TABLE temp.saved_bridge_bindings");
    }).exclusive();
  } finally {
    db.pragma("foreign_keys = " + (foreignKeys ? "ON" : "OFF"));
  }
}
