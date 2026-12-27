import type { Database } from "better-sqlite3";
import { creationHistory } from "./creation-journal.js";
import { inputCapabilities, projectAllows, type Capabilities } from "./capabilities.js";
import { inspectBinding, requireIdle } from "./inspection.js";
import { pilotPin, type PilotPin } from "./pilot.js";

// During a local project upgrade an omitted directory must not silently
// orphan a registered conversation. Compare against this project's tickets,
// including the ones that no longer occupy the creation menu.
export function inspectProjectChildren(db: Database, parent: PilotPin, children: readonly PilotPin[]) {
  const owner = parent.ownerText;
  if (!owner?.createSession) {
    if (children.length) throw Error("Missing OpenCode project approval");
    return [];
  }
  const get = db.prepare("SELECT value FROM bridge_values WHERE key=?").pluck();
  const history = creationHistory(owner, parent.target, key => JSON.parse((get.get(key) as string | undefined) ?? "null"));
  if (history.current()?.result.state === "unknown") throw Error("Pending OpenCode creation");
  const ids = db.prepare(`SELECT json_extract(c.value,'$') FROM bridge_bindings b
    JOIN bridge_values c ON c.key='oc-creation:'||b.id
    JOIN bridge_values op ON op.key=?||':'||json_extract(c.value,'$')
    WHERE b.provider='opencode'`).pluck().all(history.head);
  const pending = new Set(ids);
  if (pending.size !== ids.length || children.length !== ids.length) throw Error("Incomplete OpenCode child set");
  return children.map(pin => {
    const { ownerText, target, witness } = pin;
    if (!ownerText || !("receipt" in witness) || !pending.delete(witness.receipt.ticket.id) ||
        witness.fromSessionID !== parent.target.sessionID || ownerText.source !== witness.receipt.ticket.id ||
        target.directory !== parent.target.directory || target.projectID !== parent.target.projectID ||
        ownerText.groupId !== owner.groupId || ownerText.ownerId !== owner.ownerId ||
        !projectAllows(owner, ownerText)) throw Error("Changed OpenCode child grant");
    const next = inspectBinding(db, target, ownerText, [], witness.receipt);
    requireIdle(next.summary);
    return next;
  });
}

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
