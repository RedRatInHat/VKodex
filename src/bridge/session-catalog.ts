import { createHash } from "node:crypto";
import { VK_MAX_INLINE_BUTTONS, type View } from "./contracts.js";

export interface CatalogEntry {
  /** Private opaque identity. Never included in rendered text or VK callbacks. */
  readonly projectKey: string;
  /** The adapter supplies only public labels and a pre-scoped, opaque token. */
  readonly projectLabel: string;
  readonly code: string;
  readonly title: string;
  readonly shortId: string;
  readonly status: string;
}

export interface CatalogControls {
  readonly name: string;
  readonly command: string;
  readonly prefix: string;
}

// A VK button should still identify the same session after a restart in
// a different catalog order. Never use the parent path to disambiguate.
function shortName(name: string, limit: number) {
  if (name.length <= limit) return name;
  return name.slice(0, limit - 1).replace(/[\uD800-\uDBFF]$/u, "") + "…";
}

function projects(entries: readonly CatalogEntry[]) {
  if (entries.length > VK_MAX_INLINE_BUTTONS || new Set(entries.map(e => e.code)).size !== entries.length ||
      entries.some(e => !e.projectKey || !/^[a-f0-9]{16}$/u.test(e.code))) throw Error("Invalid session catalog");
  const folders = new Map<string, CatalogEntry[]>();
  for (const entry of entries) {
    const key = entry.projectKey;
    const bucket = folders.get(key);
    if (bucket) bucket.push(entry);
    else folders.set(key, [entry]);
  }
  // A single project needs no extra tap. Nor does a one-session project.
  return [...folders.values()].map(sessions => {
    const group = folders.size > 1 && sessions.length > 1;
    const code = group ? createHash("sha256").update(sessions.map(s => s.code).sort().join(",")).digest("hex").slice(0, 16) : undefined;
    return { sessions, code };
  });
}

export function sessionCatalog({ name, command, prefix }: CatalogControls) {
  if (!/^\/[a-z][a-z0-9_-]*$/u.test(command) || !/^[a-z][a-z0-9_-]*$/u.test(prefix))
    throw Error("Invalid catalog controls");
  const home = prefix + ":menu";
  const choice = new RegExp("^" + prefix + ":(pick|project):([a-f0-9]{16})$", "u");
  const direct = new RegExp("^" + command + "\\s+(?:(project)\\s+)?([a-f0-9]{16})$", "iu");

  /** Parsing a code does not imply that the target is still visible. */
  function selection(text: string, action?: string) {
    const match = action === undefined ? direct.exec(text.trim()) : choice.exec(action);
    if (match) return { kind: match[1]?.toLowerCase() === "project" ? "project" as const : "session" as const,
      code: match[2]!.toLowerCase() };
    if (action === home || (action === undefined && text.trim() === command)) return { kind: "home" as const };
    return undefined;
  }

  function hasProject(entries: readonly CatalogEntry[], code: string) {
    return projects(entries).filter(p => p.code === code).length === 1;
  }

  function render(entries: readonly CatalogEntry[], projectCode?: string): View {
    const groups = projects(entries);
    if (projectCode !== undefined) {
      const matches = groups.filter(p => p.code === projectCode);
      if (matches.length !== 1) return { text: "Выбор недоступен. Открой " + command + "." };
      const sessions = matches[0]!.sessions;
      return sessionList(sessions, sessions[0]!.projectLabel);
    }
    if (!groups.some(g => g.code)) return sessionList(entries);
    const lines = [name + " · выбери проект", "В скобках указано число сессий."];
    const rows = groups.map(({ sessions, code }) => {
      const first = sessions[0]!;
      const suffix = code ? " (" + sessions.length + ")" : " · " + shortName(first.shortId, 16);
      const label = shortName(first.projectLabel, 40 - suffix.length) + suffix;
      return { first, code, label };
    });
    const buttons = rows.map(({ first, code, label }, i) => {
      if (rows.some((row, j) => i !== j && row.label === label))
        label = shortName(label, 20) + " · #" + (code ?? first.code);
      lines.push("", label + (code ? "" : " — " + first.status),
        code ? command + " project " + code : command + " " + first.code);
      return { label, action: code ? prefix + ":project:" + code : prefix + ":pick:" + first.code };
    });
    return { text: lines.join("\n"), buttons };
  }

  function sessionList(entries: readonly CatalogEntry[], projectName?: string): View {
    if (!entries.length) return { text: "Нет доступных подключений " + name + "." };
    const lines = [projectName ? name + " · " + projectName + " · выбери сессию" : name + " · выбери проект и сессию"];
    const suffixes = entries.map(entry => shortName(entry.shortId, 16));
    const buttons = entries.map(({ projectLabel: project, code, status, title }, index) => {
      const suffix = suffixes[index]!;
      const ref = suffixes.indexOf(suffix) === suffixes.lastIndexOf(suffix) ? suffix : "#" + code;
      const label = shortName(project, 40 - ref.length - 3) + " · " + ref;
      lines.push("", shortName(project, 50) + " · " + title + " — " + status, command + " " + code);
      return { label, action: prefix + ":pick:" + code };
    });
    // At least one entry is in another project, leaving room for Back.
    if (projectName) buttons.push({ label: "Все проекты", action: home });
    return { text: lines.join("\n"), buttons };
  }

  return { render, hasProject, selection, home };
}
