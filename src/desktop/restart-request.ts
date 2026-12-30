import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, readFileSync } from "node:fs";
import { unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { captureRestartIntentFromDatabase, parseRestartIntent, restartIntentPath, type RestartRecoveryPolicy } from "./restart-intent.js";

// A PID is diagnostic only. The lease holder alone can act on the request
// addressed to the instance it generated in memory after gateway startup.
interface Target {
  readonly pid: number;
  readonly startedAt: number;
  readonly restartInstance: string;
}
interface Request extends Target {
  readonly createdAt: number;
  readonly policy: RestartRecoveryPolicy;
}
const lifetime = 30_000;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const requestFile = (dir: string, target: Target) => path.join(dir, `restart-request.${target.restartInstance}.json`);
const receiptFile = (dir: string, target: Target) => path.join(dir, `restart-intent.completed-${target.restartInstance}.json`);
const same = (a: Target | null, b: Target) => a?.restartInstance === b.restartInstance &&
  a.pid === b.pid && a.startedAt === b.startedAt;

export function restartTarget(startedAt: number): Target {
  return { pid: process.pid, startedAt, restartInstance: randomUUID() };
}

function readTarget(dir: string): Target | null {
  try {
    const state = JSON.parse(readFileSync(path.join(dir, "runtime-process.json"), "utf8"));
    if (state.status === "running" && typeof state.restartInstance === "string" && uuid.test(state.restartInstance)
        && Number.isSafeInteger(state.pid) && state.pid > 0 && Number.isSafeInteger(state.startedAt) && state.startedAt > 0)
      return { pid: state.pid, startedAt: state.startedAt, restartInstance: state.restartInstance };
  } catch { /* A missing or partial diagnostic cannot authorize a restart. */ }
  return null;
}

export async function requestRestart(dir: string, policy: RestartRecoveryPolicy, now = Date.now()): Promise<Request> {
  const target = readTarget(dir);
  if (!target || target.startedAt > now) throw new Error("No ready VKodex instance supports cooperative restart.");
  if (existsSync(restartIntentPath(dir)) || existsSync(receiptFile(dir, target)))
    throw new Error("Resolve the existing restart before requesting another one.");
  const request = { ...target, createdAt: now, policy };
  await writeFile(requestFile(dir, target), JSON.stringify(request), { mode: 0o600, flag: "wx", flush: true });
  return request;
}

/** Called only by the instance holding both leases. A stale or malformed
 * request cannot leave a replayable snapshot for an unrelated successor. */
export async function acceptRestart(dir: string, self: Target, now = Date.now()): Promise<boolean> {
  const file = requestFile(dir, self);
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (!stat?.isFile() || stat.nlink !== 1 || stat.size > 1024 || self.pid !== process.pid) return false;
  let request: Request;
  try { request = JSON.parse(readFileSync(file, "utf8")); }
  catch { return false; } // A writer may still be flushing the request.
  if (!request || !same(request, self) || !Number.isSafeInteger(request.createdAt) ||
      request.createdAt < self.startedAt || request.createdAt > now || now - request.createdAt > lifetime ||
      (request.policy !== "resume-interrupted" && request.policy !== "reconcile-only") ||
      !same(readTarget(dir), self) || existsSync(restartIntentPath(dir))) return false;
  await captureRestartIntentFromDatabase(path.join(dir, "vkodex.sqlite"), dir, self.pid,
    now, request.policy, self.restartInstance);
  await unlink(file).catch(() => {}); // A successor never consumes this instance's file.
  return true;
}

export function restartProgress(dir: string, request: Request) {
  const next = readTarget(dir);
  if (!next || next.restartInstance === request.restartInstance || next.startedAt < request.createdAt) return null;
  const receipt = receiptFile(dir, request);
  if (!existsSync(receipt)) return { next, complete: false };
  const done = parseRestartIntent(JSON.parse(readFileSync(receipt, "utf8")));
  if (done.id !== request.restartInstance || done.sourcePid !== request.pid ||
      done.createdAt < request.createdAt || done.createdAt > next.startedAt ||
      done.version !== (request.policy === "reconcile-only" ? 2 : 1))
    throw new Error("Unexpected VKodex restart receipt.");
  return same(readTarget(dir), next) ? { next, complete: true } : null;
}
