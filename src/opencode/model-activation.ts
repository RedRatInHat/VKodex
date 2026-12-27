import { lstatSync, realpathSync } from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import Database from "better-sqlite3";
import { acquireRuntimeLease } from "../desktop/runtime-lease.js";
import { inspectBinding, recordedInputs, requireIdle } from "./inspection.js";
import { inputFlags } from "./capabilities.js";
import { replaceInputAccess, replaceModelAccess, type ModelAccessChange, type planCreationUpgrade,
  type planInputUpgrade } from "./model-access.js";
import { openPilotSet } from "./pipe.js";
import type { OpenCodePilot } from "./router.js";
import { firstUnanswered } from "./session.js";

// Local maintenance only. Own the same data lease as VKodex before opening
// the replacement pipe. No VK gateway, prompt or startup recovery runs here.
type Change = ModelAccessChange | ReturnType<typeof planCreationUpgrade>["change"] | ReturnType<typeof planInputUpgrade>["change"];
export async function activateModelAccess(file: string, directory: string, tag: string, change: Change,
  recheck?: () => void) {
  const stat = lstatSync(file);
  if (!path.isAbsolute(file) || path.basename(file) !== "vkodex.sqlite" || !stat.isFile() || stat.nlink !== 1 ||
      path.relative(file, realpathSync.native(file))) throw Error("Unexpected bridge journal");
  const lease = acquireRuntimeLease(path.dirname(file));
  try {
    if (!lease.supportsApplications) throw Error("Application journal required");
    const db = new Database(file, { fileMustExist: true, readonly: "createSession" in change, timeout: 2500 });
    try {
      const handle = await openPilotSet([directory]);
      try { return await confirm(db, handle, tag, change, recheck); }
      finally { handle.close(); }
    } finally { db.close(); }
  } finally { lease.close(); }
}

async function confirm(db: Database.Database, handle: Awaited<ReturnType<typeof openPilotSet>>,
  tag: string, change: Change, recheck?: () => void) {
  const { expected, window, checkpoint, prefixIds, models } = change;
  const creating = "createSession" in change;
  const rotating = "inputs" in change;
  const members = rotating ? change.project.members : [];
  const [pilot, ...children] = handle.pilots;
  if (!pilot || handle.unavailable || handle.conflicts || children.length !== members.length)
    throw Error("Incomplete project registration");
  const { control, renewal, ownerText } = pilot;
  if (!control || !ownerText || !models || !window || !renewal || renewal.tag !== tag ||
      renewal.textWindow !== window || renewal.bindingId !== expected.id ||
      !isDeepStrictEqual(ownerText.models, models) || !isDeepStrictEqual(pilot.target, expected.target))
    throw Error("Different OpenCode model registration");
  if ((creating || rotating) && (!expected.permissionRevision || !isDeepStrictEqual(expected.models, models)))
    throw Error("Changed model grant");
  if (rotating ? creating || !recheck || !isDeepStrictEqual(ownerText, change.project.pin.ownerText) ||
      !isDeepStrictEqual(inputFlags(ownerText), change.inputs) :
      creating !== !!ownerText.createSession || ownerText.files || ownerText.compact)
    throw Error("Changed OpenCode project grant");
  const previous = rotating ? { ...ownerText, files: expected.files, compact: expected.compact } :
    creating ? { ...ownerText, createSession: undefined } : { ...ownerText, models: undefined };
  const inspect = db.transaction(() => {
    const old = inspectBinding(db, pilot.target, previous, prefixIds);
    requireIdle(old.summary);
    if (!isDeepStrictEqual(old.binding, expected) || old.window?.tag !== window ||
        old.summary.checkpoint.digest !== checkpoint) throw Error("Stale model plan");
    return old;
  });
  const prior = inspect();
  const state = control.state();
  if (state.enabled) throw Error("Expected an inactive candidate");
  recheck?.();
  control.set(state.revision, true);
  const started = control.state();
  let committed = false;
  try {
    const timeout = AbortSignal.timeout(15_000);
    while (handle.pilots.some(p => !p.connection()) && !handle.pilots.some(p => p.conflicting?.()) && !timeout.aborted)
      await delay(100);
    let changed = false;
    handle.onChange(() => { changed = true; });
    const checks = [];
    for (const { pin, binding, checkpoint } of members) {
      const child = children.find(p => p.source === binding.source);
      if (!child || child.peerId !== binding.peerId || child.projectParent?.source !== pilot.source ||
          !isDeepStrictEqual(child.ownerText, pin.ownerText) || !isDeepStrictEqual(child.target, pin.target) ||
          !("receipt" in pin.witness) || !isDeepStrictEqual(child.creation, pin.witness.receipt))
        throw Error("Different OpenCode child registration");
      checks.push(await checkSession(db, child, binding.id, checkpoint));
    }
    const saved = prior.checkpoint;
    const prefix = prior.legacyTextCount ?? saved.ids.length + saved.observed.length;
    checks.push(await checkSession(db, pilot, expected.id, saved, prefix));
    recheck?.();
    if (changed || checks.some(current => !current()) || control.state().revision !== started.revision)
      throw Error("Changed OpenCode registration during activation");
    // Creation authority lives in the new local registration. Never rewrite
    // the model permission, inbox cursor, or historical admission to grant it.
    const next = creating ? inspect().binding : rotating ? replaceInputAccess(db, change) :
      replaceModelAccess(db, { expected, checkpoint, window, models, ...(prefixIds && { prefixIds }) });
    committed = true;
    return { enabled: true, revision: next.permissionRevision, modelCount: models.ids.length,
      ...(creating && { createSession: true }), ...(rotating && { inputs: inputFlags(next) }) };
  } finally {
    if (!committed && control.state().revision === started.revision && started.enabled)
      control.set(started.revision, false);
  }
}

async function checkSession(db: Database.Database, pilot: OpenCodePilot, id: string,
  saved: ReturnType<typeof inspectBinding>["checkpoint"], prefix?: number) {
  const client = pilot.connection();
  const grant = pilot.ownerText;
  const state = pilot.control?.state();
  if (!state?.enabled || !grant || !client || (grant.createSession && !client.createSession))
    throw Error("Project registration unavailable");
  const attached = await client.attach(saved, undefined, prefix);
  if (!isDeepStrictEqual(attached, saved)) throw Error("Different Desktop history");
  // A text-only child rejects requests to inspect the model catalog.
  const snap = await client.read([], !!grant.models);
  if (snap.status !== "idle" || snap.unresolved || (grant.compact && !snap.compact) ||
      !isDeepStrictEqual(snap.checkpoint, saved) || firstUnanswered(recordedInputs(db, id), snap) ||
      !isDeepStrictEqual(snap.models?.ids, grant.models?.ids))
    throw Error("Unconfirmed OpenCode catalog or session");
  return () => client === pilot.connection() && pilot.authorized?.() && pilot.control?.state().revision === state.revision;
}
