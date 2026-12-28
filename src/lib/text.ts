// Check the entire text before splitting it into VK fragments. The Desktop
// plugin applies the same input policy when a private command reaches the SDK.
export function protectedText(text: string): boolean {
  return /-----BEGIN [\w ]*PRIVATE KEY-----|(?:password|authorization|cookie|api[_ -]?key|access[_ -]?token|пароль)\s*[:=]|(?:Bearer\s+|sk-|vk1\.a\.|gh[pousr]_)[a-zA-Z0-9_.\/+-]{8,}/iu.test(text);
}

export function chunkText(text: string, maxLength: number, mode: "readable" | "exact" = "readable"): string[] {
  if (!Number.isSafeInteger(maxLength) || maxLength < 1) throw new RangeError("Invalid chunk size");
  const result: string[] = [];
  let remaining = mode === "exact" ? text : text.trim();

  while (remaining.length > maxLength) {
    let end = maxLength;
    if (mode === "readable") {
      const window = remaining.slice(0, maxLength + 1);
      const candidates = [window.lastIndexOf("\n\n"), window.lastIndexOf("\n"), window.lastIndexOf(" ")];
      end = candidates.find(index => index >= Math.floor(maxLength * 0.55)) ?? maxLength;
    }
    // The transport encodes each chunk independently. Keep both halves of
    // a supplementary code point in the same message.
    if (/[\uD800-\uDBFF]/u.test(remaining[end - 1]!) && /[\uDC00-\uDFFF]/u.test(remaining[end]!)) end--;
    if (!end) throw new RangeError("A code point cannot fit in this chunk");
    const part = remaining.slice(0, end);
    result.push(mode === "exact" ? part : part.trimEnd());
    remaining = remaining.slice(end);
    if (mode === "readable") remaining = remaining.trimStart();
  }

  if (remaining.length > 0) result.push(remaining);
  return result;
}

export function formatError(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}
