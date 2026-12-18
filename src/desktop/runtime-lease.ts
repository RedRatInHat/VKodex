import Database from "better-sqlite3";
import { lstatSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

export class RuntimeAlreadyRunningError extends Error {
  constructor() {
    super("Another VKodex runtime already holds this data directory.");
    this.name = "RuntimeAlreadyRunningError";
  }
}

export interface RuntimeLease { readonly supportsOpenCode: boolean; close(): void }

const leaseName = "runtime-lease.sqlite";
const providerFormat = "providers-v1\n";

// An explicit offline preparation step. Never move, remove or replace the
// lock of an existing installation, even when it appears idle. Legacy
// runtimes require a regular file at this exact path before opening state.
export function prepareProviderDataDirectory(dataDirectory: string): void {
  if (!path.isAbsolute(dataDirectory)) throw new TypeError("Runtime data directory must be absolute");
  mkdirSync(dataDirectory, { mode: 0o700 });
  const directory = path.join(dataDirectory, leaseName);
  mkdirSync(directory, { mode: 0o700 });
  writeFileSync(path.join(directory, "format"), providerFormat, { flag: "wx", mode: 0o600, flush: true });
}

function leaseLocation(dataDirectory: string) {
  const entry = path.join(dataDirectory, leaseName);
  const stat = lstatSync(entry, { throwIfNoEntry: false });
  if (!stat || stat.isFile()) return { filename: entry, supportsOpenCode: false };
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new TypeError("Invalid runtime lease location");
  const marker = path.join(entry, "format");
  const format = lstatSync(marker);
  if (!format.isFile() || format.nlink !== 1 || format.size !== providerFormat.length ||
    readFileSync(marker, "utf8") !== providerFormat) throw new TypeError("Unknown runtime data format");
  const filename = path.join(entry, "exclusive.sqlite");
  const lock = lstatSync(filename, { throwIfNoEntry: false });
  if (lock && (!lock.isFile() || lock.nlink !== 1)) throw new TypeError("Invalid provider runtime lease");
  return { filename, supportsOpenCode: true };
}

/** Keep the OS-backed SQLite write lock for the entire process lifetime.
 * This database is separate from bridge state; a crash releases the lock without
 * trusting a PID file or expiring a lease underneath a healthy runtime. */
export function acquireRuntimeLease(dataDirectory: string): RuntimeLease {
  if (!path.isAbsolute(dataDirectory)) throw new TypeError("Runtime data directory must be absolute");
  mkdirSync(dataDirectory, { recursive: true, mode: 0o700 });
  const { filename, supportsOpenCode } = leaseLocation(dataDirectory);
  const db = new Database(filename, { timeout: 0 });
  try { db.exec("BEGIN IMMEDIATE"); }
  catch (error) {
    db.close();
    if (error instanceof Error && "code" in error && ["SQLITE_BUSY", "SQLITE_LOCKED"].includes(String(error.code))) {
      throw new RuntimeAlreadyRunningError();
    }
    throw error;
  }
  let closed = false;
  return { supportsOpenCode, close() {
    if (closed) return;
    db.close(); // Closing rolls back and releases the file lock.
    closed = true;
  } };
}
