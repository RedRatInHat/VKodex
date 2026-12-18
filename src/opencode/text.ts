// Check the entire text before splitting it into VK fragments. The Desktop
// plugin applies the same input policy when a private command reaches the SDK.
export function protectedText(text: string): boolean {
  return /-----BEGIN [\w ]*PRIVATE KEY-----|(?:password|authorization|cookie|api[_ -]?key|access[_ -]?token|пароль)\s*[:=]|(?:Bearer\s+|sk-|vk1\.a\.|gh[pousr]_)[a-zA-Z0-9_.\/+-]{8,}/iu.test(text);
}

export function ordinaryInput(text: string): boolean {
  return text.length <= 8192 && !!text.trim() && !text.trimStart().startsWith("/") &&
    !/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/u.test(text) && !protectedText(text);
}
