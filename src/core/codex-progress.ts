const browserTitle = '::browser-complete{title="';

/** Codex streams cumulative commentary, sometimes starting with a single
 * colon. Wait for the whole title before publishing it. Only a standalone
 * completion is UI metadata. Examples and other prose stay verbatim. */
export function codexProgressText(text: string): string {
  const line = text.trim();
  if (browserTitle.startsWith(line)) return "";
  if (!line.startsWith(browserTitle)) return text;
  const body = line.slice(browserTitle.length);
  const match = /^((?:[^"\\\r\n]|\\["\\])*)(?:"[ \t]*(\})?|\\)?$/u.exec(body);
  if (!match) return text;
  if (!match[2]) return "";
  const title = match[1]!.replace(/\\(["\\])/gu, "$1").trim();
  return title ? "Браузер · " + title : "";
}
