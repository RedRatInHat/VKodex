import { z } from "zod";
import type { DesktopRequests } from "./interaction.js";
import type { ModelAccess, ModelProvider } from "./models.js";
import { OpenCodeSession, privateRoot, sameDirectory, sessionData, sessionScope, type Selection,
  type SessionClient, type SessionTarget } from "./session.js";

// V1 assigns the ID itself. Only the bridge can issue a ticket, and only the
// selected plugin can supply a directory. No VK text enters the SDK payload.
export const creationTicket = z.object({
  id: z.string().uuid(), at: z.number().int().safe().positive(),
}).strict();
export type CreationTicket = z.infer<typeof creationTicket>;
export const creationMode = z.enum(["create", "check"]);
export type CreationMode = z.infer<typeof creationMode>;
export const creationResult = z.union([
  z.object({ state: z.enum(["refused", "unknown"]) }).strict(),
  z.object({ state: z.enum(["created", "found"]), sessionID: privateRoot.shape.id }).strict(),
]);
export type CreationResult = z.infer<typeof creationResult>;
export const creationRecord = z.object({ ticket: creationTicket, result: creationResult }).strict();
export type CreationRecord = z.infer<typeof creationRecord>;
export const creationTitle = (ticket: CreationTicket) => "VKodex · " + ticket.id;
type Query = { query: { directory: string }; signal: AbortSignal };
type Result = ReturnType<SessionClient["get"]>;
export interface CreationClient {
  list?(options: Query): Result;
  create?(options: Query & { body: { title: string } }): Result;
}

// OpenCode can automatically publish new roots. Retain only the decision
// from its config hook, including when Desktop loads before registration.
export function creationPolicy() {
  let allowed = false;
  return {
    config(input: unknown) {
      allowed = false;
      if (!input || typeof input !== "object" || Array.isArray(input)) return;
      const { share, autoshare } = input as { share?: unknown; autoshare?: unknown };
      allowed = (share === undefined || share === "manual" || share === "disabled") &&
        (autoshare === undefined || autoshare === false);
    },
    privateOnly() {
      const flag = process.env.OPENCODE_AUTO_SHARE;
      return allowed && (flag === undefined || flag === "0" || flag === "false");
    },
  };
}

export async function createOrCheck(client: SessionClient & CreationClient, target: SessionTarget, ticket: CreationTicket,
  mode: CreationMode, authorized: () => boolean): Promise<CreationResult> {
  const result = await resolveCreation(client, target, ticket, mode, authorized);
  return "sessionID" in result ? { state: result.state, sessionID: result.sessionID } : result;
}

// A ticket authorizes a lookup, never another create. The actual grant and VK
// destination must still be confirmed separately by the manager.
export async function createdSession(client: SessionClient & CreationClient, parent: SessionTarget, receipt: CreationRecord,
  selection: Selection, authorized: () => boolean,
  access?: { compact: true | undefined; models: ModelAccess | undefined; files: ModelProvider | undefined;
    requests: DesktopRequests }) {
  const { ticket, result } = creationRecord.parse(receipt);
  if (!("sessionID" in result)) throw Error("Missing creation receipt");
  const found = await resolveCreation(client, parent, ticket, "check", authorized);
  if (found.state !== "found" || found.sessionID !== result.sessionID || !authorized())
    throw Error("Unconfirmed session identity");
  return new OpenCodeSession(client, { ...parent, sessionID: found.sessionID },
    { title: creationTitle(ticket), created: found.created, selection: structuredClone(selection) }, true,
    !!access?.compact, access?.models, undefined, access?.files, access?.requests);
}

async function resolveCreation(client: SessionClient & CreationClient, target: SessionTarget, ticket: CreationTicket,
  mode: CreationMode, authorized: () => boolean): Promise<
    { state: "unknown" | "refused" } | { state: "created" | "found"; sessionID: string; created: number }> {
  const { directory, projectID, version } = target;
  const title = creationTitle(ticket);
  const query = { directory };
  const signal = AbortSignal.timeout(10_000);
  const current = () => !signal.aborted && authorized();
  const matches = (s: z.infer<typeof sessionScope>) => s.projectID === projectID &&
    s.version === version && sameDirectory(s.directory, directory);
  function candidate(row: unknown) {
    const r = privateRoot.safeParse(row);
    if (r.success && matches(r.data) && r.data.title === title && r.data.id !== target.sessionID &&
        r.data.time.created >= ticket.at && r.data.time.created <= Date.now()) return r.data;
  }
  const unknown = { state: "unknown" } as const;
  let sent = mode === "check";
  try {
    if (!current() || !client.list || ticket.at > Date.now() || (mode === "create" && !client.create))
      return sent ? unknown : { state: "refused" };
    const list = async () => {
      const rows = sessionData(await client.list!({ query, signal }));
      if (!Array.isArray(rows)) throw Error("OpenCode list unavailable");
      return rows.filter(r => r?.title === title);
    };
    let rows = await list();
    let acknowledged: ReturnType<typeof candidate>;
    if (!sent) {
      if (rows.length) return unknown;
      if (!current()) return { state: "refused" };
      const anchor = sessionScope.parse(sessionData(await client.get({ path: { id: target.sessionID }, signal })));
      if (!matches(anchor) || anchor.id !== target.sessionID || !current()) return { state: "refused" };
      sent = true;
      const response = await client.create!({ query, signal, body: { title } });
      acknowledged = candidate(sessionData(response));
      if (!acknowledged || !current()) return unknown;
      rows = await list();
    }
    const row = rows.length === 1 && candidate(rows[0]);
    if (!row || !current() || (acknowledged && (row.id !== acknowledged.id || row.time.created !== acknowledged.time.created)))
      return unknown;
    const item = candidate(sessionData(await client.get({ path: { id: row.id }, signal })));
    if (!item || item.id !== row.id || item.time.created !== row.time.created || !current()) return unknown;
    // A matched title alone never authorizes switching the active session.
    return { state: acknowledged ? "created" : "found", sessionID: item.id, created: item.time.created };
  } catch {
    return sent ? unknown : { state: "refused" };
  }
}
