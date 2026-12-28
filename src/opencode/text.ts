import { protectedText } from "../lib/text.js";

export function ordinaryInput(text: string): boolean {
  return text.length <= 8192 && !!text.trim() && !text.trimStart().startsWith("/") &&
    !/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/u.test(text) && !protectedText(text);
}
