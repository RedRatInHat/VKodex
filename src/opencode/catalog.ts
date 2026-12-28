import { createHash } from "node:crypto";
import { basename, isAbsolute } from "node:path";
import { z } from "zod";
import { sessionCatalog, type CatalogEntry as SessionEntry } from "../bridge/session-catalog.js";
import type { OwnerAccess, View } from "../bridge/contracts.js";
import type { OpenCodePilot } from "./router.js";
import type { OpenCodeBinding } from "./journal.js";
import { protectedText } from "../lib/text.js";

// An operator pin is the only discovery source. No listing of unapproved
// projects, and no fallback to a similarly named project after a restart.
type CatalogEntry = Pick<OpenCodePilot, "source" | "target" | "peerId">;
export function catalogConflicts(pilots: readonly CatalogEntry[]) {
  const conflicts = new Set<number>();
  if (!pilots.length) throw Error("Invalid OpenCode catalog size");
  // Count even entries rejected for a different reason, so transitive
  // collisions cannot select a winner by changing configuration order.
  const counts = new Map<string, number>();
  const identities = pilots.map(p => ["peer:" + p.peerId, "source:" + p.source, "session:" + p.target.sessionID]);
  for (const keys of identities) for (const key of keys) counts.set(key, (counts.get(key) ?? 0) + 1);
  for (const [index, pilot] of pilots.entries()) {
    const { peerId, source, target } = pilot;
    if (!Number.isSafeInteger(peerId) || peerId <= 2_000_000_000 || !z.string().uuid().safeParse(source).success ||
        !isAbsolute(target.directory) || !target.projectID || target.version !== "1.18.21" ||
        !/^ses_[a-zA-Z0-9]{1,124}$/u.test(target.sessionID)) throw Error("Invalid OpenCode catalog");
    if (identities[index]!.some(key => counts.get(key)! > 1)) conflicts.add(index);
  }
  return conflicts;
}

export function checkCatalog(pilots: readonly CatalogEntry[]) {
  if (catalogConflicts(pilots).size) throw Error("Ambiguous or invalid OpenCode catalog");
}

export function ownerFeatures({ ownerText, creation }: Pick<OpenCodePilot, "ownerText" | "creation">) {
  return [...(ownerText ? ["owner-text"] : []), ...(ownerText?.compact ? ["compact"] : []),
    ...(ownerText?.models ? ["models", ownerText.models] : []), ...(ownerText?.files ? ["files"] : []),
    ...(ownerText?.createSession ? ["new-session"] : []), ...(creation ? ["created", creation.ticket.id] : [])];
}

export function entryCode(pilot: Pick<OpenCodePilot, "source" | "target" | "peerId" | "ownerText" | "creation">, access: OwnerAccess,
  binding?: Pick<OpenCodeBinding, "permissionRevision" | "models">) {
  const { directory, projectID, sessionID, version } = pilot.target;
  const permissionRevision = binding?.permissionRevision;
  const features = permissionRevision && pilot.ownerText
    ? ownerFeatures({ ownerText: { ...pilot.ownerText, models: binding.models } }) : ownerFeatures(pilot);
  const identity = [access.ownerId, access.groupId, pilot.peerId, pilot.source, directory, projectID, sessionID, version,
    ...features, ...(permissionRevision ? ["permissions", permissionRevision] : [])];
  return createHash("sha256").update(JSON.stringify(identity)).digest("hex").slice(0, 16);
}

export function projectLabel(pilot: OpenCodePilot) {
  const name = basename(pilot.target.directory).replace(/[\p{Cc}\p{Cf}]/gu, "").trim() || "Проект";
  return protectedText(name) ? "Проект" : [...name].slice(0, 50).join("");
}

type Entry = { pilot: OpenCodePilot; code: string };

// "global" can designate unrelated folders. Keep the complete project key
// private and provide only approved display values to the common picker.
export function sessionEntry({ pilot, code, status }: Entry & { status?: string }): SessionEntry {
  const { directory, projectID, version, sessionID } = pilot.target;
  const shortId = sessionID.slice(4).slice(-8);
  return {
    projectKey: JSON.stringify([directory, projectID, version]), projectLabel: projectLabel(pilot),
    title: sessionID, shortId, ...(sessionID !== "ses_" + shortId && { compactTitle: shortId }), code, status: status ?? "",
  };
}

export const picker = sessionCatalog({ name: "OpenCode", command: "/opencode", prefix: "oc", newSession: true });

export function catalogView(entries: readonly (Entry & { status: string })[], projectCode?: string): View {
  return picker.render(entries.map(sessionEntry), projectCode);
}
