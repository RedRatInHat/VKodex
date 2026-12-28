import { createHash } from "node:crypto";
import type { Button, View } from "./contracts.js";
import { typedButton } from "./contracts.js";
import { readbackCode } from "./delivery-readback.js";
import { pageSize } from "./interactive-view.js";

export interface CatalogEntry {
  /** Private opaque identity. Never included in rendered text or VK callbacks. */
  readonly projectKey: string;
  /** The adapter supplies only public labels and a pre-scoped, opaque token. */
  readonly projectLabel: string;
  readonly code: string;
  readonly title: string;
  /** Optional compact display when shortId uniquely identifies this session. */
  readonly compactTitle?: string;
  readonly shortId: string;
  readonly status: string;
}

export interface CatalogControls {
  readonly name: string;
  readonly command: string;
  readonly prefix: string;
  readonly newSession?: boolean;
}

export interface SessionLink {
  readonly code: string;
  readonly title: string;
  readonly command: string;
}

// Resolve the address before exposing any private input to an application.
// Slash commands and callback prefixes have distinct namespaces.
export function catalogRequest(text: string, action?: string) {
  action ??= typedButton(text);
  if (action !== undefined) {
    const prefix = /^([a-z][a-z0-9_-]{0,47}):/u.exec(action)?.[1];
    return prefix ? { prefix, action } : undefined;
  }
  const value = text.trim();
  // A full /new <source> <project> ... belongs to the native task manager.
  const create = /^\/(?:new ([a-z][a-z0-9_-]{0,47})|([a-z][a-z0-9_-]{0,47}) new)(?: ([a-f0-9]{16}))?$/iu.exec(value);
  if (create) return { command: "/" + (create[1] ?? create[2])!.toLowerCase(),
    create: { alias: !!create[1], code: create[3]?.toLowerCase() } };
  const command = /^(\/[a-z][a-z0-9_-]{0,47})(?:\s|$)/iu.exec(value)?.[1];
  return command ? { command: command.toLowerCase() } : undefined;
}

export function catalogButton({ name, prefix }: CatalogControls): Button {
  return { label: name, action: prefix + ":menu" };
}

export function sessionButton({ prefix }: CatalogControls, code: string, label: string): Button {
  if (!/^[a-f0-9]{16}$/u.test(code)) throw Error("Invalid catalog selection");
  return { label, action: prefix + ":pick:" + code };
}

export function validCatalog({ command, prefix }: CatalogControls) {
  return /^\/[a-z][a-z0-9_-]{0,47}$/u.test(command) && /^[a-z][a-z0-9_-]{0,47}$/u.test(prefix);
}

export type CatalogSelection =
  | { kind: "home" }
  | { kind: "session"; code: string }
  | { kind: "project"; code: string }
  | { kind: "page"; page: number; project?: string; version?: string }
  | { kind: "new-page"; page: number; version?: string };

interface CreationRequest { alias: boolean; code?: string | undefined; label?: string }

export function sameProjectLabel(entry: CatalogEntry, label: string) {
  return entry.projectLabel.toLowerCase() === label.toLowerCase();
}

// A VK button should still identify the same session after a restart in
// a different catalog order. Never use the parent path to disambiguate.
function shortName(name: string, limit: number) {
  if (name.length <= limit) return name;
  return name.slice(0, limit - 1).replace(/[\uD800-\uDBFF]$/u, "") + "…";
}

function projects(entries: readonly CatalogEntry[]) {
  if (new Set(entries.map(e => e.code)).size !== entries.length ||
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

function duplicates(values: readonly string[]) {
  const seen = new Set<string>(), repeated = new Set<string>();
  for (const value of values) {
    if (seen.has(value)) repeated.add(value);
    seen.add(value);
  }
  return repeated;
}

export function sessionCatalog(controls: CatalogControls) {
  if (!validCatalog(controls)) throw Error("Invalid catalog controls");
  const { name, command, prefix } = controls;
  const home = catalogButton(controls).action;
  const newTarget = new RegExp("^" + prefix + ":new:([a-f0-9]{16})$", "u");
  const newProject = new RegExp("^" + command + " new project ([^\\r\\n]{1,50})$", "iu");
  const newPage = new RegExp("^" + command + " new page ([1-9][0-9]{0,7})$", "iu");
  const newJump = new RegExp("^" + prefix + ":newpage:([a-f0-9]{16}):([1-9][0-9]{0,7})$", "u");
  const choice = new RegExp("^" + prefix + ":(pick|project):([a-f0-9]{16})$", "u");
  const direct = new RegExp("^" + command + "\\s+(?:(project)\\s+)?([a-f0-9]{16})$", "iu");
  const named = new RegExp("^" + command + " +(project|session) +([^\\p{Cc}\\p{Zl}\\p{Zp}]{1,128})$", "iu");
  const pageAction = new RegExp("^" + prefix + ":page:(root|[a-f0-9]{16}):([a-f0-9]{16}):([1-9][0-9]{0,7})$", "u");
  const pageCommand = new RegExp("^" + command + "\\s+(?:project\\s+([a-f0-9]{16})\\s+)?page\\s+([1-9][0-9]{0,7})$", "iu");

  /** Parsing a code does not imply that the target is still visible. */
  function selection(text: string, action?: string, visible?: () => readonly CatalogEntry[]): CatalogSelection | undefined {
    action ??= typedButton(text);
    if (controls.newSession) {
      const nav = action === undefined ? newPage.exec(text.trim()) : newJump.exec(action);
      if (nav) return { kind: "new-page", page: Number(nav.at(-1)), ...(action && { version: nav[1]! }) };
    }
    if (action !== undefined) {
      const nav = pageAction.exec(action);
      if (nav) return { kind: "page", page: Number(nav[3]), version: nav[2]!,
        ...(nav[1] === "root" ? {} : { project: nav[1]! }) };
    } else {
      const nav = pageCommand.exec(text.trim());
      if (nav) return { kind: "page", page: Number(nav[2]), ...(nav[1] ? { project: nav[1].toLowerCase() } : {}) };
    }
    const match = action === undefined ? direct.exec(text.trim()) : choice.exec(action);
    if (match) return { kind: match[1]?.toLowerCase() === "project" ? "project" : "session",
      code: match[2]!.toLowerCase() };
    if (action === home || (action === undefined && text.trim().toLowerCase() === command)) return { kind: "home" };

    // Only a fresh, typed lookup can use names. Never reinterpret a stale
    // code or callback, or search the private project key.
    if (action !== undefined || !visible) return;
    const lookup = named.exec(text.trim());
    if (!lookup) return;
    const entries = visible();
    const label = lookup[2]!.trim().toLowerCase();
    if (lookup[1]!.toLowerCase() === "session") {
      const matches = entries.filter(e => e.shortId.toLowerCase() === label || e.title.toLowerCase() === label);
      return matches.length === 1 ? { kind: "session", code: matches[0]!.code } : undefined;
    }
    const groups = projects(entries).filter(g => sameProjectLabel(g.sessions[0]!, label));
    if (groups.length !== 1) return;
    const { code, sessions } = groups[0]!;
    if (code) return { kind: "project", code };
    return sessions.length === 1 ? { kind: "session", code: sessions[0]!.code } : { kind: "home" };
  }

  function hasProject(entries: readonly CatalogEntry[], code: string) {
    return projects(entries).filter(p => p.code === code).length === 1;
  }

  // Use the same lookup as a typed command, across all visible projects and pages.
  function sessionLink(entry: CatalogEntry, visible: readonly CatalogEntry[]): SessionLink {
    const { code, title } = entry;
    const text = command + " session " + shortName(entry.shortId, 16);
    const target = selection(text, undefined, () => visible);
    return target?.kind === "session" && target.code === code
      ? { code, title: entry.compactTitle ?? title, command: text }
      : { code, title, command: command + " " + code };
  }

  function navigate(entries: readonly CatalogEntry[], target: CatalogSelection): View {
    const stale = { text: "Выбор недоступен. Открой " + command + "." };
    if (target.kind === "session") return stale;
    const creating = target.kind === "new-page";
    if (creating && !controls.newSession) return stale;
    const page = "page" in target ? target.page : 1;
    const project = target.kind === "project" ? target.code : target.kind === "page" ? target.project : undefined;
    const groups = projects(entries);
    if (!groups.length) return target.kind === "home" ? { text: "Нет доступных подключений " + name + "." } : stale;
    const index = project === undefined ? -1 : groups.findIndex(p => p.code === project);
    if (project !== undefined && (index < 0 || groups.findLastIndex(p => p.code === project) !== index)) return stale;
    const sessions = groups[index]?.sessions ?? entries;
    const grouped = !creating && project === undefined && groups.some(g => g.code);
    const count = grouped ? groups.length : sessions.length;
    const size = pageSize(count, project !== undefined);
    const pages = Math.ceil(count / size);
    if (!Number.isSafeInteger(page) || page < 1 || page > pages) return stale;
    // Button offsets are valid only for this application and ordered
    // membership. Status and display labels can change between clicks.
    const order = createHash("sha256").update(JSON.stringify([prefix, command, entries.map(e => [e.projectKey, e.code])]));
    const revision = (scope?: string) => order.copy().update(creating ? "new" : scope ?? "root").digest("hex").slice(0, 16);
    if ("version" in target && target.version !== revision(project)) return stale;
    const go = (n: number, scope?: string) => creating ? [prefix, "newpage", revision(), n].join(":")
      : [prefix, "page", scope ?? "root", revision(scope), n].join(":");
    const offset = (page - 1) * size;
    const { lines, buttons } = grouped ? projectList(groups, offset, size, entries)
      : sessionList(sessions, offset, size, entries, project === undefined ? undefined : sessions[0]!.projectLabel, creating);
    if (pages > 1) {
      const jump = command + (creating ? " new" : project ? " project " + project : "") + " page ";
      lines.push("", "Страница " + page + "/" + pages);
      if (page > 1) lines.push("Назад · " + jump + (page - 1));
      if (page < pages) lines.push("Далее · " + jump + (page + 1));
      if (page > 1) buttons.push({ label: "← Назад", action: go(page - 1, project) });
      if (page < pages) buttons.push({ label: "Далее →", action: go(page + 1, project) });
    }
    if (project !== undefined) {
      const rootPage = Math.floor(index / pageSize(groups.length, false)) + 1;
      buttons.push({ label: "Все проекты", action: rootPage === 1 ? home : go(rootPage) });
    }
    return { text: lines.join("\n"), buttons };
  }

  function projectList(groups: ReturnType<typeof projects>, offset: number, size: number, visible: readonly CatalogEntry[]) {
    const lines = [name + " · выбери проект", "В скобках указано число сессий.", command + " project <название проекта>"];
    const rows = groups.map(({ sessions, code }) => {
      const first = sessions[0]!;
      const suffix = code ? " (" + sessions.length + ")" : " · " + shortName(first.shortId, 16);
      const label = shortName(first.projectLabel, 40 - suffix.length) + suffix;
      return { first, code, label };
    });
    const repeated = duplicates(rows.map(row => row.label));
    const buttons: Button[] = rows.slice(offset, offset + size).map(({ first, code, label }) => {
      if (repeated.has(label))
        label = shortName(label, 20) + " · #" + (code ?? first.code);
      const text = command + " project " + first.projectLabel;
      const target = selection(text, undefined, () => visible);
      const exact = code ? target?.kind === "project" && target.code === code
        : target?.kind === "session" && target.code === first.code;
      lines.push("", label + (code ? "" : " — " + shortName(first.status, 80)),
        exact ? text : code ? command + " project " + code : sessionLink(first, visible).command);
      return { label, action: code ? prefix + ":project:" + code : prefix + ":pick:" + first.code };
    });
    return { lines, buttons };
  }

  function sessionList(entries: readonly CatalogEntry[], offset: number, size: number, visible: readonly CatalogEntry[],
    projectName?: string, creating = false) {
    const lines = creating ? [name + " · выбери проект для новой сессии", command + " new project <название проекта>"]
      : [projectName ? name + " · " + shortName(projectName, 50) + " · выбери сессию" : name + " · выбери проект и сессию",
        command + " session <обозначение с кнопки или полное имя>"];
    if (!creating && !projectName) lines.push(command + " project <название проекта>");
    const suffixes = entries.map(entry => shortName(entry.shortId, 16));
    const repeated = duplicates(suffixes);
    const buttons: Button[] = entries.slice(offset, offset + size).map((entry, index) => {
      const { projectLabel: project, code, status } = entry;
      const link = sessionLink(entry, visible);
      const suffix = suffixes[offset + index]!;
      const ref = repeated.has(suffix) ? "#" + code : suffix;
      const label = shortName(project, 40 - ref.length - 3) + " · " + ref;
      lines.push("", shortName(project, 50) + " · " + shortName(link.title, 128) + " — " + shortName(status, 80),
        creating ? creationCommand(entry, entries) : link.command);
      return creating ? { label, action: prefix + ":new:" + code } : sessionButton(controls, code, label);
    });
    return { lines, buttons };
  }

  function render(entries: readonly CatalogEntry[], projectCode?: string) {
    return navigate(entries, projectCode === undefined ? { kind: "home" } : { kind: "project", code: projectCode });
  }

  function creation(text: string, action?: string): CreationRequest | undefined {
    if (!controls.newSession) return;
    action ??= typedButton(text);
    if (action !== undefined) {
      const code = newTarget.exec(action)?.[1];
      return code ? { alias: false, code } : undefined;
    }
    const label = newProject.exec(text.trim())?.[1]?.trim();
    if (label) return { alias: false, label };
    const request = catalogRequest(text);
    return request?.command === command ? request.create : undefined;
  }

  // Use the complete creation list, including other pages. A name is a
  // shortcut to a preview only if it resolves to the same route as the button.
  function creationCommand(entry: CatalogEntry, visible: readonly CatalogEntry[]) {
    const text = command + " new project " + entry.projectLabel;
    const label = creation(text)?.label;
    if (label && label === entry.projectLabel && !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(label)) {
      const matches = visible.filter(e => sameProjectLabel(e, label));
      if (matches.length === 1 && matches[0]!.code === entry.code) return text;
    }
    return command + " new " + entry.code;
  }

  const verify = (text: string) => readbackCode(command, text);
  return { render, navigate, hasProject, selection, sessionLink, creation, creationCommand, verify, home, controls };
}
