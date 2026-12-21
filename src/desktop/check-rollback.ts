import { lstatSync, realpathSync } from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import { assertRollbackQueuesEmpty } from "../bridge/application-schema.js";
import { acquireRuntimeLease, RuntimeAlreadyRunningError } from "./runtime-lease.js";

// Run the outgoing binary's check after shutdown, before changing the pin.
// This command never opens BridgeStore (which can migrate and recover inputs).
function check(file: string | undefined) {
  if (!file || process.argv.length !== 3 || !path.isAbsolute(file) || path.basename(file) !== "vkodex.sqlite")
    throw Error("Expected an absolute path to vkodex.sqlite");
  const stat = lstatSync(file);
  if (!stat.isFile() || stat.nlink !== 1 || path.relative(file, realpathSync.native(file))) throw Error("Unexpected bridge journal");
  const lease = acquireRuntimeLease(path.dirname(file));
  try {
    const db = new Database(file, { fileMustExist: true, readonly: true, timeout: 0 });
    try {
      db.transaction(() => {
        const tables = db.prepare("SELECT name FROM main.sqlite_schema WHERE type='table' AND name=?");
        for (const name of ["bridge_bindings", "bridge_values", "bridge_delivery", "bridge_input_batches"])
          if (!tables.get(name)) throw Error("Unrecognised bridge journal");
        assertRollbackQueuesEmpty(db);
      }).deferred();
    } finally { db.close(); }
  } finally { lease.close(); }
}

try {
  check(process.argv[2]);
  console.log("Input batches and VK receipt conflicts checked. Verify target compatibility separately.");
} catch (error) {
  console.error(error instanceof RuntimeAlreadyRunningError ? "Stop VKodex before checking rollback." :
    error instanceof Error && error.message.startsWith("Cannot roll back with ") ? error.message :
    "Rollback check failed. Supply the absolute path to the offline vkodex.sqlite journal.");
  process.exitCode = 1;
}
