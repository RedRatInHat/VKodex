import { chunkText } from "../lib/text.js";
import type { Button, View } from "./contracts.js";

interface Output {
  readonly size: number;
  readonly prefix?: string;
  readonly footer?: string;
  readonly silent?: boolean;
  readonly lastButtons?: (() => readonly Button[]) | undefined;
  /** Exact transcripts are admitted as a whole or withheld as a whole. */
  readonly exact?: { readonly maxParts: number; allow(text: string): boolean };
}

/** Public progress is always quiet, including continuation chunks. */
export function sessionProgress(text: string, { size, exact }: Pick<Output, "size" | "exact">): View[] {
  return sessionOutput(text, { size, ...(exact && { exact }), silent: true });
}

/** Build the entire delivery before issuing a keyboard or enqueuing a part.
 * Callers retain their existing event IDs, order and transactional receipts. */
export function sessionOutput(text: string, output: Output): View[] {
  const { prefix = "", footer = "", exact } = output;
  const budget = output.size - prefix.length - footer.length;
  if (!Number.isSafeInteger(budget) || budget < 2) throw new RangeError("Insufficient message space");
  if (exact && (!Number.isSafeInteger(exact.maxParts) || exact.maxParts < 1 ||
      text.length > budget * exact.maxParts || !exact.allow(text))) return [];
  const parts = chunkText(text, budget, exact ? "exact" : "readable");
  if (exact && (parts.length > exact.maxParts || parts.some(part => !part.trim()))) return [];
  return parts.map((part, index) => {
    const last = index === parts.length - 1;
    return {
      text: prefix + part + (last ? footer : ""),
      ...(output.silent ? { silent: true } : {}),
      ...(last && output.lastButtons ? { buttons: output.lastButtons() } : {}),
    };
  });
}
