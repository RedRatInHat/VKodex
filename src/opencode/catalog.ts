import { createHash } from "node:crypto";
import { basename, isAbsolute } from "node:path";
import { z } from "zod";
import { sessionCatalog, type CatalogEntry as SessionEntry } from "../bridge/session-catalog.js";
import { VK_MAX_INLINE_BUTTONS, type OwnerAccess, type View } from "../bridge/contracts.js";
import type { OpenCodePilot } from "./router.js";
import { protectedText } from "./text.js";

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
    ...(ownerText?.models ? ["models", ownerText.models] : []), ...(ownerText?.files ? ["files"] : []),
    ...(ownerText?.createSession ? ["new-session"] : [])];
}

export function entryCode(pilot: Pick<OpenCodePilot, "source" | "target" | "peerId" | "ownerText">, access: OwnerAccess) {
  const { directory, projectID, sessionID, version } = pilot.target;
  const identity = [access.ownerId, access.groupId, pilot.peerId, pilot.source, directory, projectID, sessionID, version,
    ...ownerFeatures(pilot)];
  return createHash("sha256").update(JSON.stringify(identity)).digest("hex").slice(0, 16);
}

export function projectLabel(pilot: OpenCodePilot) {
  const name = basename(pilot.target.directory).replace(/[\p{Cc}\p{Cf}]/gu, "").trim() || "Проект";
  return protectedText(name) ? "Проект" : [...name].slice(0, 50).join("");
}

type Entry = { pilot: OpenCodePilot; code: string };

// "global" can designate unrelated folders. Keep the complete project key
// private and provide only approved display values to the common picker.
function sessionEntry({ pilot, code, status }: Entry & { status?: string }): SessionEntry {
  const { directory, projectID, version, sessionID } = pilot.target;
  return {
    projectKey: JSON.stringify([directory, projectID, version]), projectLabel: projectLabel(pilot),
    title: sessionID, shortId: sessionID.slice(4).slice(-8), code, status: status ?? "",
  };
}

export const picker = sessionCatalog({ name: "OpenCode", command: "/opencode", prefix: "oc" });

export function hasCatalogProject(entries: readonly Entry[], code: string) {
  return picker.hasProject(entries.map(sessionEntry), code);
}

export function catalogView(entries: readonly (Entry & { status: string })[], projectCode?: string): View {
  return picker.render(entries.map(sessionEntry), projectCode);
}
