import { isDeepStrictEqual } from "node:util";
import type { Database } from "better-sqlite3";
import { z } from "zod";
import { readPermissions } from "../bridge/application-access.js";
import type { OpenCodeBinding } from "./journal.js";
import { modelGrant, type ModelGrant } from "./models.js";
import { sessionHistoryLimit } from "./session.js";

const admission = z.object({ tag: z.string().regex(/^[a-f0-9]{64}$/u), floor: z.number().int().safe().positive(),
  observed: z.number().int().nonnegative() }).strict();
export type Admission = z.infer<typeof admission>;

// Unchanged peers retain their exact v1 document. A v1 client has a strict
// admission decoder, so it cannot use the original grants of a v2 peer.
const versioned = z.object({
  version: z.literal(2), permissionRevision: z.number().int().safe().positive(), window: admission.nullable(),
  legacyTextCount: z.number().int().min(0).max(sessionHistoryLimit),
}).strict();
const rights = z.object({ catalog: modelGrant, select: z.boolean() }).strict();

// A plugin may continue to verify its own current model after the owner
// has disabled changes from VK. The text-only plugin enforces its witness.
export function matchesModelPin(b: Pick<OpenCodeBinding, "models" | "modelCatalog">, pin: ModelGrant | undefined) {
  return isDeepStrictEqual(b.models, pin) ||
    (!b.models && !!b.modelCatalog && isDeepStrictEqual(b.modelCatalog, pin));
}

function decode(value: unknown) {
  if (value && typeof value === "object" && "version" in value) return versioned.parse(value);
  return { window: admission.nullable().parse(value), permissionRevision: undefined, legacyTextCount: undefined };
}

export function readAdmission(value: unknown, b: OpenCodeBinding) {
  const { permissionRevision, window, legacyTextCount } = decode(value);
  if (permissionRevision !== b.permissionRevision || (window && window.floor <= b.floor))
    throw Error("Invalid OpenCode window");
  return { window, legacyTextCount };
}

export function admissionRecord(window: Admission | null, permissionRevision?: number, legacyTextCount?: number) {
  return permissionRevision === undefined ? admission.parse(window) :
    versioned.parse({ version: 2, permissionRevision, window, legacyTextCount });
}

export function accessScope(id: string, address: string) {
  return { provider: "opencode", id, address };
}

export function readOpenCodeAccess(db: Database, id: string, address: string) {
  const base = JSON.parse(address) as OpenCodeBinding;
  if (base.id !== id || "permissionRevision" in base || "modelCatalog" in base || (base.models !== undefined &&
      (!base.ownerText || base.compact || base.files || !modelGrant.safeParse(base.models).success)))
    throw Error("Invalid original OpenCode scope");
  const stored = db.prepare("SELECT value FROM bridge_values WHERE key=?").pluck().get("oc-window:" + id) as string | undefined;
  const { permissionRevision, window, legacyTextCount } = decode(stored === undefined ? null : JSON.parse(stored));
  if (window && window.floor <= base.floor) throw Error("Invalid OpenCode window");
  const record = readPermissions(db, accessScope(id, address), permissionRevision);
  if (!record) return { binding: base, window, legacyTextCount };
  if (!base.ownerText || base.compact || base.files || (base.models ? legacyTextCount !== 0 : !legacyTextCount))
    throw Error("Incompatible OpenCode scope");
  const { catalog, select } = rights.parse(record.rights);
  const binding: OpenCodeBinding = { ...base, permissionRevision: record.revision };
  if (select) binding.models = catalog;
  else {
    delete binding.models;
    binding.modelCatalog = catalog;
  }
  return { binding, window, legacyTextCount };
}
