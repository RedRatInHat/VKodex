import { z } from "zod";
import { protectedText } from "../lib/text.js";

// A separate local approval, never a list of arbitrary provider endpoints.
// IDs may include a namespaced model such as "org/model".
const id = z.string().min(1).max(128).regex(/^[a-zA-Z0-9][a-zA-Z0-9._:+-]*(?:\/[a-zA-Z0-9][a-zA-Z0-9._:+-]*)*$/u)
  .refine(name => !protectedText(name));
export const modelIds = z.array(id).min(1).max(6).refine(ids => new Set(ids).size === ids.length);
export const modelGrant = z.object({ providerID: id.refine(name => !name.includes("/")), ids: modelIds }).strict();
export type ModelGrant = z.infer<typeof modelGrant>;
export interface ModelProvider {
  list(options: { signal: AbortSignal }): Promise<{ data?: unknown; response?: { status: number }; error?: unknown }>;
}
export type ModelAccess = { grant: ModelGrant; provider: ModelProvider };

export function permittedModel(grant: ModelGrant, model: { providerID: string; modelID: string; variant?: string | undefined }) {
  return model.providerID === grant.providerID && model.variant === undefined && grant.ids.includes(model.modelID);
}

const catalog = z.object({
  connected: z.array(z.string()),
  all: z.array(z.object({ id: z.string(), models: z.record(z.string(), z.unknown()) })),
});
const entry = z.object({
  id: z.string(), providerID: z.string().optional(), status: z.literal("active").optional(),
  experimental: z.literal(false).optional(), attachment: z.unknown().optional(),
  modalities: z.object({ input: z.array(z.string()), output: z.array(z.string()) }).optional(),
});

// Only the project's own V1 client knows which providers are connected.
// No provider settings, headers, options or unapproved IDs cross the IPC.
export async function availableModels({ grant, provider }: ModelAccess, required: ("image" | "pdf")[] = []): Promise<string[]> {
  try {
    const signal = AbortSignal.timeout(5000);
    const result = await provider.list({ signal });
    if (signal.aborted || result.error !== undefined || (result.response && result.response.status !== 200)) return [];
    const { connected, all } = catalog.parse(result.data);
    const match = all.filter(p => p.id === grant.providerID);
    if (match.length !== 1 || connected.filter(p => p === grant.providerID).length !== 1) return [];
    const models = match[0]!.models;
    return grant.ids.filter(key => {
      if (!Object.hasOwn(models, key)) return false;
      const value = entry.safeParse(models[key]).data;
      return value && value.id === key && (!value.providerID || value.providerID === grant.providerID) &&
        (!required.length || (value.attachment === true && value.modalities &&
          required.every(mode => value.modalities!.input.includes(mode)))) &&
        (!value.modalities || (value.modalities.input.includes("text") && value.modalities.output.includes("text")));
    });
  } catch { return []; }
}
