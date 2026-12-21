import type { Database } from "better-sqlite3";
import { creationHistory } from "./creation-journal.js";
import { inputCapabilities, projectAllows, type Capabilities } from "./capabilities.js";
import { inspectBinding, requireIdle } from "./inspection.js";
import { pilotPin, type PilotPin } from "./pilot.js";

// Local operator preflight only. Use the same connection ID on a retry,
// even if it supplies a different peer. The final bind checks VK again.
export function planCreatedAccess(db: Database, original: PilotPin, ticket: string, peerId: number, requested: Capabilities = {}) {
  const parent = pilotPin.parse(original);
  const rights = inputCapabilities.parse(requested);
  const { target, ownerText: owner, witness } = parent;
  if (parent.expires !== null || !owner?.createSession || "receipt" in witness || owner.peerId === peerId ||
      !projectAllows(owner, rights))
    throw Error("Expected an independent OpenCode destination");
  return db.transaction(() => {
    const { summary, binding } = inspectBinding(db, target, owner, witness.prefixIds);
    requireIdle(summary);
    if (!projectAllows(binding, rights)) throw Error("Requested capability is disabled");
    const stored = db.prepare("SELECT value FROM bridge_values WHERE key=?").pluck();
    const receipt = creationHistory(owner, target, key =>
      JSON.parse((stored.get(key) as string | undefined) ?? "null")).current();
    if (!receipt || receipt.ticket.id !== ticket || !("sessionID" in receipt.result))
      throw Error("Creation not confirmed");
    const { sessionID } = receipt.result;
    if (db.prepare(`SELECT 1 FROM bridge_bindings WHERE peer_id=? OR
      (provider='opencode' AND (source_id=? OR thread_id=?)) LIMIT 1`).get(peerId, ticket, sessionID))
      throw Error("OpenCode destination already reserved");
    return pilotPin.parse({
      pid: parent.pid, ppid: parent.ppid, expires: null, texts: [],
      ownerText: { source: ticket, peerId, ownerId: owner.ownerId, groupId: owner.groupId, ...rights },
      target: { ...target, sessionID },
      witness: { receipt, fromSessionID: target.sessionID, selection: witness.selection },
    });
  })();
}
