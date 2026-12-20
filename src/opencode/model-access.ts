import { isDeepStrictEqual } from "node:util";
import type { Database } from "better-sqlite3";
import { replacePermissions } from "../bridge/application-access.js";
import { accessScope, admissionRecord, readOpenCodeAccess } from "./access.js";
import { inspectBinding, requireIdle } from "./inspection.js";
import type { OpenCodeBinding } from "./journal.js";
import { modelGrant, type ModelGrant } from "./models.js";
import { pilotPin, pinHash, renewalForPin, type PilotPin } from "./pilot.js";

// The local creation upgrade changes only the protected pairing. The
// original text window, catalog and model permission revision stay in place.
export function planCreationUpgrade(db: Database, original: PilotPin, history: Pick<PilotPin, "pid" | "ppid">) {
  const old = pilotPin.parse(original);
  const owner = old.ownerText;
  if (old.expires !== null || !old.renewal || !owner?.models || owner.createSession)
    throw Error("Expected a renewed OpenCode model pairing");
  const { models } = owner;
  const pin = pilotPin.parse({ ...old, ownerText: { ...owner, createSession: true } });
  const prior = renewalForPin(old, history)!;
  const renewal = renewalForPin(pin, { ...history, beforeCreation: true })!;
  if (!prior.textWindow || prior.textWindow !== renewal.textWindow) throw Error("Changed OpenCode text window");
  return db.transaction(() => {
    const prefixIds = old.witness.prefixIds ?? [];
    const { summary, binding, window, legacyTextCount } = inspectBinding(db, old.target, owner, prefixIds);
    requireIdle(summary);
    if (!binding.permissionRevision || !legacyTextCount || !isDeepStrictEqual(binding.models, models) ||
        binding.id !== prior.bindingId || !window || window.tag !== prior.textWindow)
      throw Error("Changed OpenCode registration or model permission");
    return { pin, change: { expected: binding, checkpoint: summary.checkpoint.digest, window: window.tag,
      prefixIds, models, createSession: true as const } };
  })();
}

export type ModelAccessChange = {
  expected: OpenCodeBinding;
  checkpoint: string;
  window: string | null;
  prefixIds?: readonly string[];
  models: ModelGrant | null;
};

// Inspect a permanent text pairing without creating a window or changing
// permissions. The original process IDs are part of the historical receipt.
// Current Desktop processes are verified separately at commissioning.
export function planRenewedModelAccess(db: Database, original: PilotPin, requested: ModelGrant) {
  const old = pilotPin.parse(original);
  const owner = old.ownerText;
  if (old.expires !== null || !old.renewal || !owner || owner.models || owner.files || owner.compact)
    throw Error("Expected a renewed OpenCode text pairing");
  const models = modelGrant.parse(requested);
  const pin = pilotPin.parse({ ...old, ownerText: { ...owner, models } });
  const renewal = renewalForPin(pin);
  const tag = pinHash(old);
  if (!renewal || renewal.textWindow !== tag) throw Error("Changed OpenCode renewal");
  return db.transaction(() => {
    const prefixIds = old.witness.prefixIds ?? [];
    const { summary, binding, window } = inspectBinding(db, old.target, owner, prefixIds);
    requireIdle(summary);
    if (binding.id !== renewal.bindingId || window?.tag !== tag)
      throw Error("Changed OpenCode history window");
    const change: ModelAccessChange = { expected: binding, checkpoint: summary.checkpoint.digest, window: tag, prefixIds, models };
    return { pin, change };
  })();
}

// Explicit local maintenance, never a VK command or a startup side effect.
// This changes the journal's allowed set alone. The plugin and the router
// must still present a matching, independently pinned model list.
export function replaceModelAccess(db: Database, change: ModelAccessChange): OpenCodeBinding {
  const b = change.expected;
  const models = modelGrant.nullable().parse(change.models);
  if (db.inTransaction || db.readonly || !b.ownerText || b.files || b.compact ||
      isDeepStrictEqual(b.models ?? null, models)) throw Error("Invalid model permission change");
  return db.transaction(() => {
    const { summary, address, binding, checkpoint, window, legacyTextCount } = inspectBinding(db, b.target,
      { peerId: b.peerId, source: b.source, ownerId: b.owner, groupId: b.group, models: b.models }, change.prefixIds);
    requireIdle(summary);
    if (!isDeepStrictEqual(binding, b) || summary.checkpoint.digest !== change.checkpoint ||
        (window?.tag ?? null) !== change.window) throw Error("Stale OpenCode model permission change");
    const revision = replacePermissions(db, accessScope(b.id, address), b.permissionRevision,
      { catalog: models ?? b.models, select: models !== null });
    // Only the original text-only prefix used the smaller history format.
    // Every later change retains this cut even when models are disabled.
    const prefix = legacyTextCount ?? (b.models ? 0 : checkpoint.ids.length + checkpoint.observed.length);
    db.prepare("INSERT INTO bridge_values(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value")
      .run("oc-window:" + b.id, JSON.stringify(admissionRecord(window, revision, prefix)));
    // UI credentials expire together. Keep the durable VK ordering fence,
    // the actual model in Desktop, and proof of already dispatched messages.
    db.prepare("UPDATE bridge_values SET value='null' WHERE key IN (?,?)")
      .run("oc-model-card:" + b.id, "oc-model-choice:" + b.id);
    const current = readOpenCodeAccess(db, b.id, address);
    const result = current.binding;
    if (result.permissionRevision !== revision || !isDeepStrictEqual(result.models ?? null, models) ||
        current.legacyTextCount !== prefix || !isDeepStrictEqual(current.window, window))
      throw Error("OpenCode permission verification failed");
    return result;
  }).exclusive();
}
