import { isDeepStrictEqual } from "node:util";
import type { Database } from "better-sqlite3";
import { replacePermissions } from "../bridge/application-access.js";
import { accessScope, admissionRecord, readOpenCodeAccess } from "./access.js";
import { inputFlags, projectInputs, type ProjectInputs } from "./capabilities.js";
import { inspectProjectChildren } from "./created-access.js";
import { inspectBinding, requireIdle } from "./inspection.js";
import type { OpenCodeBinding } from "./journal.js";
import { modelGrant, type ModelGrant } from "./models.js";
import { inputTransition, pilotPin, pinHash, renewalForPin, type PilotPin, type TextOrigin, type OwnerText } from "./pilot.js";

// The local creation upgrade changes only the protected pairing. The
// original text window, catalog and model permission revision stay in place.
export function planCreationUpgrade(db: Database, original: PilotPin, history: TextOrigin) {
  const owner = original.ownerText;
  if (!owner || owner.createSession || owner.files || owner.compact) throw Error("Expected a model-only project");
  const plan = planProjectUpgrade(db, original, history, { ...owner, createSession: true }, { ...history, beforeCreation: true });
  return { pin: plan.pin, change: { ...plan.change, createSession: true as const } };
}

export function planInputUpgrade(db: Database, original: PilotPin, history: TextOrigin, requested: ProjectInputs,
  children: readonly PilotPin[] = []) {
  const owner = original.ownerText;
  const inputs = inputFlags(projectInputs.parse(requested));
  if (!owner) throw Error("Expected an OpenCode project");
  const { compact, files, ...unchanged } = owner;
  const next = { ...unchanged, ...inputs };
  const origin = inputTransition(original, history, { ...original, ownerText: next });
  return db.transaction(() => {
    const plan = planProjectUpgrade(db, original, history, next, origin);
    const members = projectMembers(db, plan.pin, children);
    const project = { pin: plan.pin, members };
    return { pin: plan.pin, change: { ...plan.change, inputs, project } };
  })();
}

function projectMembers(db: Database, pin: PilotPin, children: readonly PilotPin[]) {
  return inspectProjectChildren(db, pin, children).map(({ binding, checkpoint }, i) =>
    ({ pin: children[i]!, binding, checkpoint }));
}

type Project = ReturnType<typeof planInputUpgrade>["change"]["project"];

function planProjectUpgrade(db: Database, original: PilotPin, history: TextOrigin, next: OwnerText, nextHistory: TextOrigin) {
  const old = pilotPin.parse(original);
  const owner = old.ownerText;
  if (old.expires !== null || !old.renewal || !owner?.models)
    throw Error("Expected a renewed OpenCode model pairing");
  const { models } = owner;
  const pin = pilotPin.parse({ ...old, ownerText: next });
  const prior = renewalForPin(old, history)!;
  const renewal = renewalForPin(pin, nextHistory)!;
  if (!prior.textWindow || prior.textWindow !== renewal.textWindow) throw Error("Changed OpenCode text window");
  return db.transaction(() => {
    const prefixIds = old.witness.prefixIds ?? [];
    const { summary, binding, window, legacyTextCount } = inspectBinding(db, old.target, owner, prefixIds);
    requireIdle(summary);
    if (!binding.permissionRevision || !legacyTextCount || !isDeepStrictEqual(binding.models, models) ||
        binding.id !== prior.bindingId || !window || window.tag !== prior.textWindow)
      throw Error("Changed OpenCode registration or model permission");
    return { pin, change: { expected: binding, checkpoint: summary.checkpoint.digest, window: window.tag,
      prefixIds, models } };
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
  if (b.files || b.compact ||
      isDeepStrictEqual(b.models ?? null, models)) throw Error("Invalid model permission change");
  return commitAccess(db, change, models, {});
}

export function replaceInputAccess(db: Database, change: ModelAccessChange & { inputs: ProjectInputs; project?: Project }): OpenCodeBinding {
  const b = change.expected;
  const inputs = inputFlags(projectInputs.parse(change.inputs));
  if (!b.models || !b.permissionRevision || !change.window || !isDeepStrictEqual(b.models, change.models) ||
      isDeepStrictEqual(inputFlags(b), inputs)) throw Error("Invalid project input change");
  return commitAccess(db, change, b.models, inputs, change.project);
}

function commitAccess(db: Database, change: ModelAccessChange, models: ModelGrant | null, inputs: ProjectInputs,
  project?: Project): OpenCodeBinding {
  const b = change.expected;
  if (db.inTransaction || db.readonly || !b.ownerText) throw Error("Invalid OpenCode permission transaction");
  return db.transaction(() => {
    const { summary, address, binding, checkpoint, window, legacyTextCount } = inspectBinding(db, b.target,
      { peerId: b.peerId, source: b.source, ownerId: b.owner, groupId: b.group, models: b.models, ...inputFlags(b),
        ...(project?.pin.ownerText?.createSession && { createSession: true }) }, change.prefixIds);
    requireIdle(summary);
    if (!isDeepStrictEqual(binding, b) || summary.checkpoint.digest !== change.checkpoint ||
        (window?.tag ?? null) !== change.window) throw Error("Stale OpenCode model permission change");
    if (project && !isDeepStrictEqual(projectMembers(db, project.pin, project.members.map(m => m.pin)), project.members))
      throw Error("Changed OpenCode child sessions");
    const revision = replacePermissions(db, accessScope(b.id, address), b.permissionRevision,
      { catalog: models ?? b.models, select: models !== null, ...inputs }, inputs.files || inputs.compact ? 2 : undefined);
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
        !isDeepStrictEqual(inputFlags(result), inputs) ||
        current.legacyTextCount !== prefix || !isDeepStrictEqual(current.window, window))
      throw Error("OpenCode permission verification failed");
    return result;
  }).exclusive();
}
