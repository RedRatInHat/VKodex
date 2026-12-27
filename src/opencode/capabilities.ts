import { z } from "zod";
import { modelGrant } from "./models.js";

// Keep the order of the original signed fields. An absent right never
// follows from another right (e.g. selecting a model does not grant files).
export const inputCapabilities = z.object({
  compact: z.literal(true).optional(), models: modelGrant.optional(), files: z.literal(true).optional(),
}).strict();
export type Capabilities = z.infer<typeof inputCapabilities>;

// An explicit replacement, including {} to withdraw both permissions.
// The provider, model catalog and ability to create sessions are separate.
export const projectInputs = inputCapabilities.pick({ files: true, compact: true });
export type ProjectInputs = z.infer<typeof projectInputs>;

export function inputFlags(value: ProjectInputs) {
  return { ...(value.compact && { compact: true as const }), ...(value.files && { files: true as const }) };
}

export function hasInputCapabilities({ compact, files, models }: Capabilities) {
  return !!(compact || files || models);
}

// Legacy text-only approvals can have a distinct source UUID. The local
// operator always keys extended approvals by the actual creation ticket.
export function createdScope(scope: Capabilities & { source: string; createSession?: true | undefined }, ticket: string) {
  return !scope.createSession && (!hasInputCapabilities(scope) || scope.source === ticket);
}

export function projectAllows(project: Capabilities, child: Capabilities) {
  const allowed = project.models;
  return (!child.files || !!project.files) && (!child.compact || !!project.compact) &&
    (!child.models || (!!allowed && child.models.providerID === allowed.providerID &&
      child.models.ids.every(id => allowed.ids.includes(id))));
}

export function combined({ compact, files, models }: Capabilities) {
  return [compact, files, models].filter(Boolean).length > 1;
}

export function validInputScope({ ownerText, compact, files, models }: Capabilities & { ownerText?: true }) {
  if (ownerText === undefined) return compact === undefined && files === undefined && models === undefined;
  return ownerText === true && inputCapabilities.safeParse({ compact, files, models }).success;
}
