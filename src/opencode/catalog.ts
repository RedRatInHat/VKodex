import { createHash } from "node:crypto";
import { basename, isAbsolute } from "node:path";
import { z } from "zod";
import { VK_MAX_INLINE_BUTTONS, type OwnerAccess, type View } from "../bridge/contracts.js";
import type { OpenCodePilot } from "./router.js";

// An operator pin is the only discovery source. No listing of unapproved
// projects, and no fallback to a similarly named project after a restart.
type CatalogEntry = Pick<OpenCodePilot, "source" | "target" | "peerId">;
export function catalogConflicts(pilots: readonly CatalogEntry[]) {
  const conflicts = new Set<number>();
  if (!pilots.length || pilots.length > VK_MAX_INLINE_BUTTONS) throw Error("Invalid OpenCode catalog size");
  for (const [index, pilot] of pilots.entries()) {
    const { peerId, source, target } = pilot;
    if (!Number.isSafeInteger(peerId) || peerId <= 2_000_000_000 || !z.string().uuid().safeParse(source).success ||
        !isAbsolute(target.directory) || !target.projectID || target.version !== "1.18.21" ||
        !/^ses_[a-zA-Z0-9]{1,124}$/u.test(target.sessionID)) throw Error("Invalid OpenCode catalog");
    // The catalog is limited to one VK keyboard. Check every entry, even
    // rejected ones, so transitive collisions cannot select a winner.
    if (pilots.some((p, j) => index !== j && (p.peerId === peerId || p.source === source ||
        p.target.sessionID === target.sessionID))) conflicts.add(index);
  }
  return conflicts;
}

export function checkCatalog(pilots: readonly CatalogEntry[]) {
  if (catalogConflicts(pilots).size) throw Error("Ambiguous or invalid OpenCode catalog");
}

export function ownerFeatures({ ownerText }: Pick<OpenCodePilot, "ownerText">) {
  return [...(ownerText ? ["owner-text"] : []), ...(ownerText?.compact ? ["compact"] : []),
    ...(ownerText?.models ? ["models", ownerText.models] : []), ...(ownerText?.files ? ["files"] : [])];
}

export function entryCode(pilot: Pick<OpenCodePilot, "source" | "target" | "peerId" | "ownerText">, access: OwnerAccess) {
  const { directory, projectID, sessionID, version } = pilot.target;
  const identity = [access.ownerId, access.groupId, pilot.peerId, pilot.source, directory, projectID, sessionID, version,
    ...ownerFeatures(pilot)];
  return createHash("sha256").update(JSON.stringify(identity)).digest("hex").slice(0, 16);
}

export function projectLabel(pilot: OpenCodePilot) {
  const name = basename(pilot.target.directory).replace(/[\p{Cc}\p{Cf}]/gu, "").trim() || "Проект";
  return [...name].slice(0, 50).join("");
}

// A VK button should still identify the same session after a restart in
// a different catalog order. Never use the parent path to disambiguate.
function shortName(name: string, limit: number) {
  if (name.length <= limit) return name;
  return name.slice(0, limit - 1).replace(/[\uD800-\uDBFF]$/u, "") + "…";
}

export function catalogView(entries: ReadonlyArray<{ pilot: OpenCodePilot; code: string; status: string }>): View {
  if (!entries.length) return { text: "Нет доступных подключений OpenCode." };
  const lines = ["OpenCode · выбери проект и сессию"];
  const suffixes = entries.map(({ pilot }) => pilot.target.sessionID.slice(4).slice(-8));
  const buttons = entries.map(({ pilot, code, status }, index) => {
    const project = projectLabel(pilot);
    const suffix = suffixes[index]!;
    const ref = suffixes.indexOf(suffix) === suffixes.lastIndexOf(suffix) ? suffix : "#" + code;
    const label = shortName(project, 40 - ref.length - 3) + " · " + ref;
    lines.push("", shortName(project, 50) + " · " + pilot.target.sessionID + " — " + status, "/opencode " + code);
    return { label, action: "oc:pick:" + code };
  });
  return { text: lines.join("\n"), buttons };
}
