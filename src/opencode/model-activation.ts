import { lstatSync, realpathSync } from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import Database from "better-sqlite3";
import { acquireRuntimeLease } from "../desktop/runtime-lease.js";
import { inspectBinding, recordedInputs, requireIdle } from "./inspection.js";
import { replaceModelAccess, type ModelAccessChange } from "./model-access.js";
import { openPilot } from "./pipe.js";
import { firstUnanswered } from "./session.js";

// Local maintenance only. Own the same data lease as VKodex before opening
// the replacement pipe. No VK gateway, prompt or startup recovery runs here.
export async function activateModelAccess(file: string, directory: string, tag: string, change: ModelAccessChange) {
  const stat = lstatSync(file);
  if (!path.isAbsolute(file) || path.basename(file) !== "vkodex.sqlite" || !stat.isFile() || stat.nlink !== 1 ||
      path.relative(file, realpathSync.native(file))) throw Error("Unexpected bridge journal");
  const lease = acquireRuntimeLease(path.dirname(file));
  try {
    if (!lease.supportsApplications) throw Error("Application journal required");
    const db = new Database(file, { fileMustExist: true, timeout: 2500 });
    try {
      const handle = await openPilot(directory);
      try { return await confirm(db, handle, tag, change); }
      finally { handle.close(); }
    } finally { db.close(); }
  } finally { lease.close(); }
}

async function confirm(db: Database.Database, handle: Awaited<ReturnType<typeof openPilot>>,
  tag: string, { expected, window, checkpoint, prefixIds, models }: ModelAccessChange) {
  const { pilot } = handle;
  const { control, renewal, ownerText } = pilot;
  if (!control || !ownerText || !models || !window || !renewal || renewal.tag !== tag ||
      renewal.textWindow !== window || renewal.bindingId !== expected.id ||
      !isDeepStrictEqual(ownerText.models, models) || !isDeepStrictEqual(pilot.target, expected.target))
    throw Error("Different OpenCode model registration");
  const { models: _models, ...text } = ownerText;
  const prior = db.transaction(() => inspectBinding(db, pilot.target, text, prefixIds))();
  requireIdle(prior.summary);
  if (!isDeepStrictEqual(prior.binding, expected) || prior.window?.tag !== window ||
      prior.summary.checkpoint.digest !== checkpoint) throw Error("Stale model plan");
  const state = control.state();
  if (state.enabled) throw Error("Expected an inactive candidate");
  control.set(state.revision, true);
  const started = control.state();
  let committed = false;
  try {
    const timeout = AbortSignal.timeout(15_000);
    while (!pilot.connection() && !pilot.conflicting?.() && !timeout.aborted) await delay(100);
    const client = pilot.connection();
    if (!client) throw Error("Model registration unavailable");
    let changed = false;
    handle.onChange(() => { changed = true; });
    const saved = prior.checkpoint;
    const prefix = prior.legacyTextCount ?? saved.ids.length + saved.observed.length;
    const attached = await client.attach(saved, undefined, prefix);
    if (!isDeepStrictEqual(attached, saved)) throw Error("Different Desktop history");
    const snap = await client.read([], true);
    if (changed || client !== pilot.connection() || !pilot.authorized?.() || control.state().revision !== started.revision ||
        snap.status !== "idle" || snap.unresolved || !isDeepStrictEqual(snap.checkpoint, saved) ||
        firstUnanswered(recordedInputs(db, expected.id), snap) || !isDeepStrictEqual(snap.models?.ids, models.ids))
      throw Error("Unconfirmed OpenCode catalog or session");
    const next = replaceModelAccess(db, { expected, checkpoint, window, models, ...(prefixIds && { prefixIds }) });
    committed = true;
    return { enabled: true, revision: next.permissionRevision, modelCount: models.ids.length };
  } finally {
    if (!committed && control.state().revision === started.revision && started.enabled)
      control.set(started.revision, false);
  }
}
