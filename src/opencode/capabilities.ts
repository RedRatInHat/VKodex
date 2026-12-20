import { z } from "zod";
import { modelGrant } from "./models.js";

// Keep the order of the original signed fields. An absent right never
// follows from another right (e.g. selecting a model does not grant files).
export const inputCapabilities = z.object({
  compact: z.literal(true).optional(), models: modelGrant.optional(), files: z.literal(true).optional(),
}).strict();
type Capabilities = z.infer<typeof inputCapabilities>;

export function combined({ compact, files, models }: Capabilities) {
  return [compact, files, models].filter(Boolean).length > 1;
}

export function validInputScope({ ownerText, compact, files, models }: Capabilities & { ownerText?: true }) {
  if (ownerText === undefined) return compact === undefined && files === undefined && models === undefined;
  return ownerText === true && inputCapabilities.safeParse({ compact, files, models }).success;
}
