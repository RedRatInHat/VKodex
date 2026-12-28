import { createHash } from "node:crypto";
import { lstatSync, realpathSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import Database from "better-sqlite3";
import { assertRollbackQueuesEmpty } from "../bridge/application-schema.js";
import { openCodePermissionReader } from "../opencode/inspection.js";
import { deploymentValidationIO } from "./deployment-artifact.js";
import { deploymentBindingArguments, validateDeploymentBinding } from "./deployment-binding.js";
import { acquireRuntimeLease, RuntimeAlreadyRunningError } from "./runtime-lease.js";

const readers = [openCodePermissionReader];

// The target is data only. Compare the trusted outgoing readers with the
// authenticated inventory, never import modules from the submitted directory.
async function matchingReaders(directory: string, args: string[]) {
  const { bindingPath, expectedSha256 } = deploymentBindingArguments(args);
  const plan = await validateDeploymentBinding(bindingPath, expectedSha256);
  if (path.relative(directory, plan.dataDirectory)) throw Error("Cannot roll back with a different data directory");
  const { object, metadataFile } = deploymentValidationIO;
  const manifest = path.resolve(path.dirname(plan.entryPoint), "../../artifact-manifest.json");
  const files = object(object(await metadataFile(manifest, 16 * 1024 * 1024, plan.manifestSha256)).files);
  for (const name of ["bridge/application-access.js", ...readers.flatMap(r => r.modules)]) {
    const current = await readFile(new URL("../" + name, import.meta.url));
    const entry = files["dist/src/" + name];
    if (!entry || object(entry).sha256 !== createHash("sha256").update(current).digest("hex"))
      throw Error("Cannot roll back with a permission reader mismatch");
  }
  return (db: Database.Database) => {
    const stored = db.prepare("SELECT count(*) FROM main.bridge_values WHERE key GLOB 'application-access:*'").pluck().get();
    // Check both directions even for an empty table. A session may still
    // require a permission revision whose record is no longer present.
    try {
      if (readers.reduce((n, reader) => n + reader.inspect(db), 0) === stored) return;
    } catch { /* Never expose a stored address or parser input. */ }
    throw Error("Cannot roll back with unverified application permissions");
  };
}

// Run the outgoing binary's check after shutdown, before changing the pin.
// This command never opens BridgeStore (which can migrate and recover inputs).
async function check(file: string | undefined, args: string[]) {
  if (!file || !path.isAbsolute(file) || path.basename(file) !== "vkodex.sqlite")
    throw Error("Expected an absolute path to vkodex.sqlite");
  const stat = lstatSync(file);
  if (!stat.isFile() || stat.nlink !== 1 || path.relative(file, realpathSync.native(file))) throw Error("Unexpected bridge journal");
  const lease = acquireRuntimeLease(path.dirname(file));
  try {
    const permissions = args.length ? await matchingReaders(path.dirname(file), args) : undefined;
    const db = new Database(file, { fileMustExist: true, readonly: true, timeout: 0 });
    try {
      db.transaction(() => {
        const tables = db.prepare("SELECT name FROM main.sqlite_schema WHERE type='table' AND name=?");
        for (const name of ["bridge_bindings", "bridge_values", "bridge_delivery", "bridge_input_batches"])
          if (!tables.get(name)) throw Error("Unrecognised bridge journal");
        assertRollbackQueuesEmpty(db, permissions);
      }).deferred();
    } finally { db.close(); }
  } finally { lease.close(); }
}

try {
  await check(process.argv[2], process.argv.slice(3));
  console.log(process.argv.length === 3
    ? "Input batches and VK receipt conflicts checked. Verify target compatibility separately."
    : "Input batches, VK receipt conflicts and permission readers checked. Verify full target compatibility separately.");
} catch (error) {
  console.error(error instanceof RuntimeAlreadyRunningError ? "Stop VKodex before checking rollback." :
    error instanceof Error && error.message.startsWith("Cannot roll back with ") ? error.message :
    "Rollback check failed. Supply the absolute path to the offline vkodex.sqlite journal.");
  process.exitCode = 1;
}
