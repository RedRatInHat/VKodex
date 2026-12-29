import { randomUUID, createHash } from "node:crypto";
import path from "node:path";
import { ordinaryInput } from "./text.js";
import { DesktopRequests, desktopWait } from "./interaction.js";
import { createOrCheck, createdSession, creationRecord, creationTicket, creationMode, creationResult, type CreationClient } from "./creation.js";
import { permittedModel, type ModelGrant, type ModelProvider } from "./models.js";
import { combined, createdScope, inputCapabilities } from "./capabilities.js";
import { z } from "zod";
import {
  HistoryGap, OpenCodeSession, boundarySchema, inputProofSchema, modelBoundary, recoveryChecks, renewalEvidence, sessionHistoryLimit, snapshotSchema, textInputSchema, type DesktopWitness,
  SessionScopeChanged, type SessionClient, type SessionTarget,
} from "./session.js";

// Only the pinned project and inherited IPC child are visible to this module.
export type PluginHost = { directory: string; project: { id: string }; client: { session: SessionClient & CreationClient; provider?: ModelProvider };
  privateCreation?: () => boolean };
export type OwnerText = { source: string; peerId: number; ownerId: number; groupId: number; compact?: true | undefined;
  models?: ModelGrant | undefined; files?: true | undefined; createSession?: true | undefined };
export const renewalScope = renewalEvidence.extend({
  bindingId: z.string().uuid(), previous: z.string().regex(/^[0-9a-f]{64}$/u).nullable(),
});
export type PilotPin = {
  pid: number; ppid: number; target: SessionTarget; witness: DesktopWitness | z.infer<typeof createdWitness>;
  expires: number | null; texts: readonly string[]; ownerText?: OwnerText | undefined;
  renewal?: z.infer<typeof renewalScope> | undefined;
};
const positive = z.number().int().positive().safe();
const label = z.string().min(1).max(256);
const marker = z.string().min(1).max(2048);
const markers = z.array(marker).max(32);
export const existingProjectID = z.string().regex(/^[a-f0-9]{40}$/u);
const audience = z.object({ source: z.string().uuid(), peerId: positive.refine(v => v > 2_000_000_000),
  ownerId: positive.refine(v => v < 2_000_000_000), groupId: positive, ...inputCapabilities.shape,
  createSession: z.literal(true).optional() }).strict();
const sessionID = z.string().regex(/^ses_[a-zA-Z0-9]+$/);
const selection = z.object({ agent: label, model: z.object({ modelID: label, providerID: label }).strict() }).strict();
export const desktopWitness = z.object({ prompt: marker, answer: marker,
    prefixIds: z.array(z.string().regex(/^msg_[a-zA-Z0-9_]+$/u).max(128)).min(1).max(sessionHistoryLimit - 4)
      .refine(ids => new Set(ids).size === ids.length).optional(),
    selection }).strict();
const createdWitness = z.object({ receipt: creationRecord, fromSessionID: sessionID, selection,
  prefixIds: z.never().optional() }).strict();
export const pilotPin = z.object({
  pid: positive, ppid: positive, expires: positive.nullable(), texts: markers, ownerText: audience.optional(),
  renewal: renewalScope.optional(),
  target: z.object({ sessionID, projectID: label,
    directory: z.string().refine(v => path.isAbsolute(v)), version: z.literal("1.18.21") }).strict(),
  witness: z.union([desktopWitness, createdWitness]),
}).strict().refine(pin => pin.ownerText ? pin.texts.length === 0 : pin.texts.length !== 0 && pin.expires !== null)
  .refine(({ witness, ownerText, renewal, expires, target }) => !("receipt" in witness) ||
    (!!ownerText && expires === null && !renewal &&
      createdScope(ownerText, witness.receipt.ticket.id) && witness.fromSessionID !== target.sessionID &&
      "sessionID" in witness.receipt.result && witness.receipt.result.sessionID === target.sessionID))
  .refine(pin => !pin.ownerText?.createSession || pin.expires === null)
  .refine(pin => pin.expires === null || !pin.ownerText || !combined(pin.ownerText))
  .refine(pin => !pin.renewal || (pin.ownerText && (pin.target.projectID === "global" ||
    (pin.witness.prefixIds && existingProjectID.safeParse(pin.target.projectID).success))))
  .refine(pin => !pin.ownerText?.models || permittedModel(pin.ownerText.models, pin.witness.selection.model));

// Only explicit owner grants can outlive the initial Desktop. Diagnostic
// markers and historical numeric receipts never gain permanent authority.
export function pinCurrent(pin: PilotPin, now = Date.now()): boolean {
  return pin.expires === null ? !!pin.ownerText : pin.expires > now && pin.expires <= now + 3_600_000;
}

export function permitsInput(pin: PilotPin, text: string): boolean {
  return pin.ownerText ? ordinaryInput(text) : pin.texts.includes(text);
}

export function pinHash(pin: PilotPin) {
  return createHash("sha256").update(JSON.stringify(pilotPin.parse(pin))).digest("hex");
}

export type TextOrigin = Pick<PilotPin, "pid" | "ppid"> & {
  beforeCreation?: true | undefined;
  beforeInputs?: true | undefined;
};

// A project input rotation can replace two flags and the running process
// only. Reconstruct the entire approved predecessor, including the witness.
export function inputTransition(old: PilotPin, history: TextOrigin, next: PilotPin): TextOrigin {
  const prior = old.ownerText;
  const grant = next.ownerText;
  if (old.expires !== null || !old.renewal || !prior?.models || !grant?.models ||
      !!history.beforeInputs !== !!(prior.files || prior.compact) ||
      (prior.files === grant.files && prior.compact === grant.compact) ||
      pinHash({ ...next, pid: old.pid, ppid: old.ppid,
        ownerText: { ...grant, files: prior.files, compact: prior.compact } }) !== pinHash(old))
    throw Error("Changed project input scope");
  const { beforeInputs, ...original } = history;
  const origin = grant.files || grant.compact ? { ...original, beforeInputs: true as const } : original;
  if (renewalForPin(old, history)?.textWindow !== renewalForPin(next, origin)?.textWindow)
    throw Error("Changed project input history");
  return origin;
}

export function renewalForPin(pin: PilotPin, originalProcess?: TextOrigin) {
  if (originalProcess?.beforeCreation && (!pin.renewal || !pin.ownerText?.models || !pin.ownerText.createSession))
    throw Error("Invalid creation predecessor");
  if (originalProcess?.beforeInputs && (!pin.renewal || !pin.ownerText?.models ||
      !(pin.ownerText.files || pin.ownerText.compact))) throw Error("Invalid input predecessor");
  if (!pin.renewal) return;
  // IPC always authenticates the complete current pin. A permanent text
  // window can predate the model grant. Derive its exact former identity
  // here, never from a tag supplied in the pairing file or by the peer.
  const textWindow = pin.expires === null && pin.ownerText?.models
    ? pinHash({ ...pin, pid: originalProcess?.pid ?? pin.pid, ppid: originalProcess?.ppid ?? pin.ppid,
      ownerText: { ...pin.ownerText, models: undefined,
        ...(originalProcess?.beforeInputs && { compact: undefined, files: undefined }),
        ...(originalProcess?.beforeCreation && { createSession: undefined }) } }) : undefined;
  return { bindingId: pin.renewal.bindingId, checkpoint: pin.renewal.checkpoint,
    previous: pin.renewal.previous, tag: pinHash(pin), prefixIds: pin.witness.prefixIds,
    ...(textWindow && { textWindow }) };
}

// The Desktop module cache can survive a project reload. Negotiate the
// checkpoint contract in both directions before reading a session.
export const pilotProtocol = "vkodex.opencode/13";
export const MAX_PILOT_CONNECTIONS = 64;
const identity = { protocol: z.literal(pilotProtocol), epoch: z.string().uuid() };
export const pilotHello = z.object({ ...identity, kind: z.literal("connected"), pid: z.number().int().positive(),
  createSession: z.literal(true).optional() }).strict();
const header = { ...identity, seq: z.number().int().positive(), until: z.number().int().positive() };
const request = z.discriminatedUnion("kind", [
  z.object({ ...header, kind: z.literal("attach"), saved: boundarySchema.optional(),
    legacyTextCount: z.number().int().min(0).max(sessionHistoryLimit).optional(),
    uncertain: inputProofSchema.optional() }).strict(),
  z.object({ ...header, kind: z.literal("read"), checks: recoveryChecks.optional(), models: z.literal(true).optional() }).strict(),
  z.object({ ...header, kind: z.literal("compact"), after: z.string().startsWith("msg_").max(128) }).strict(),
  z.object({ ...header, kind: z.literal("new-session"), mode: creationMode, ticket: creationTicket }).strict(),
  z.object({ ...header, kind: z.literal("submit"), input: textInputSchema,
    after: modelBoundary.optional() }).strict(),
]);
export type PilotRequest = z.infer<typeof request>;
const reply = { epoch: identity.epoch, seq: header.seq };
export const pilotFrame = z.discriminatedUnion("kind", [
  z.object({ epoch: identity.epoch, kind: z.literal("changed") }).strict(),
  z.object({ ...reply, kind: z.literal("attached"), boundary: boundarySchema }).strict(),
  z.object({ ...reply, kind: z.literal("compact-result"), attempted: z.boolean() }).strict(),
  z.object({ ...reply, kind: z.literal("new-session-result"), result: creationResult }).strict(),
  z.object({ ...reply, kind: z.literal("submit-result"), attempted: z.boolean(), waiting: desktopWait.optional() })
    .strict().refine(r => !r.attempted || !r.waiting),
  z.object({ ...reply, kind: z.literal("history-gap") }).strict(),
  z.object({ ...reply, kind: z.literal("snapshot"), snapshot: snapshotSchema }).strict(),
]);
export type PilotFrame = z.infer<typeof pilotFrame>;
export interface PilotLink {
  available(): boolean;
  post(frame: PilotFrame): void;
  close(): void;
}

const eventScope = z.object({ sessionID: z.string() });
const notification = z.object({ event: z.object({
  type: z.string(),
  properties: z.object({
    sessionID: z.string().optional(), info: z.unknown().optional(), part: z.unknown().optional(),
  }),
}) });
function concerns(raw: unknown, sessionID: string): boolean {
  const result = notification.safeParse(raw);
  if (!result.success) return false;
  const { type, properties: props } = result.data.event;
  if (type.startsWith("session.")) {
    return props.sessionID === sessionID || z.object({ id: z.literal(sessionID) }).safeParse(props.info).success;
  }
  if (type === "question.asked" || type === "question.replied" || type === "question.rejected")
    return props.sessionID === sessionID;
  if (!type.startsWith("message.")) return false;
  return props.sessionID === sessionID || eventScope.safeParse(props.info).data?.sessionID === sessionID ||
    eventScope.safeParse(props.part).data?.sessionID === sessionID;
}

// Refuse both ends on a second activation. This is a process-local fence;
// the harness must also pin the Desktop process and authorize only one load.
const live = new Map<string, () => void>();

function refuseChangedScope(error: unknown): false {
  if (error instanceof SessionScopeChanged) return false;
  throw error;
}

export function connectPilot(host: PluginHost, config: PilotPin, link: PilotLink, observations?: DesktopRequests) {
  const pin = pilotPin.parse(config);
  const { target, witness } = pin;
  const privateProject = () => host.project.id === target.projectID && path.isAbsolute(host.directory) &&
    !path.relative(target.directory, host.directory) && host.privateCreation?.() === true;
  if (!link.available() || target.version !== "1.18.21" || process.pid !== pin.pid || process.ppid !== pin.ppid ||
    !pinCurrent(pin) ||
    !path.isAbsolute(target.directory) || !path.isAbsolute(host.directory) ||
    path.relative(target.directory, host.directory) !== "" || host.project.id !== target.projectID ||
    ("receipt" in witness && (!host.client.session.list || !privateProject()))) {
    throw Error("unpaired host");
  }
  // Do not change the hello of an existing /12 pairing. Seeing /12 alone
  // says nothing about support for creating a root in a project.
  const canCreate = !!pin.ownerText?.createSession && !!host.client.session.create &&
    !!host.client.session.list && host.privateCreation?.() === true;
  const key = target.sessionID;
  const requests = observations ?? new DesktopRequests(key);
  if (requests.sessionID !== key) throw Error("unpaired observations");
  const prev = live.get(key);
  if (prev) { prev(); link.close(); throw Error("ambiguous host"); }
  const grant = pin.ownerText?.models;
  const provider = grant || pin.ownerText?.files ? host.client.provider : undefined;
  const models = grant && provider && { grant, provider };
  if ((grant || pin.ownerText?.files) && !provider) throw Error("Model catalog unavailable");
  let session = "receipt" in witness ? undefined : new OpenCodeSession(host.client.session, target, witness, !!pin.ownerText,
    pin.ownerText?.compact === true, models, pin.renewal, pin.ownerText?.files ? provider : undefined, requests);
  const epoch = randomUUID();
  let seq = 0, closed = false, running = false, attached = false, dirty = false, failed = false;
  const expiry = pin.expires === null ? undefined : setTimeout(dispose, pin.expires - Date.now());
  expiry?.unref();
  live.set(key, dispose);

  function dispose() {
    if (closed) return;
    closed = true;
    clearTimeout(expiry);
    if (live.get(key) === dispose) live.delete(key);
    link.close();
  }
  function valid() {
    return !closed && !failed && live.get(key) === dispose && link.available() && pinCurrent(pin) &&
      (!("receipt" in witness) || privateProject());
  }
  function event(raw: unknown) {
    if (closed) return;
    // A created session may still be matching its receipt during attach.
    const notice = !!pin.ownerText && requests.event(raw);
    if (dirty || (!notice && !concerns(raw, key))) return;
    dirty = true;
    if (attached && valid()) {
      try { link.post({ epoch, kind: "changed" }); }
      catch { dispose(); }
    }
  }

  // One outstanding command. Replays, malformed requests and ambiguous state
  // close the channel. A lost reply never authorizes a replacement submit.
  async function receive(raw: unknown) {
    if (running || !valid()) return dispose();
    running = true;
    let reportGap = false;
    try {
      const op = request.parse(raw);
      const authorized = () => valid() && op.epoch === epoch && op.until > Date.now();
      if (!authorized() || op.seq !== ++seq || op.until > Date.now() + 20_000) return dispose();
      // A first-time pairing failure is deliberately indistinguishable from
      // a closed link. Scope diagnostics only to an existing checkpoint.
      reportGap = attached || (op.kind === "attach" && !!op.saved);
      const id = { epoch, seq };
      if (op.kind === "attach") {
        if (attached || (op.uncertain && (!permitsInput(pin, op.uncertain.parts[0].text) ||
          (op.uncertain.parts.length > 1 && !pin.ownerText?.files)))) return dispose();
        dirty = false;
        if ("receipt" in witness) {
          if (op.legacyTextCount !== undefined || (op.saved && !op.saved.created)) return dispose();
          session = await createdSession(host.client.session, { ...target, sessionID: witness.fromSessionID },
            witness.receipt, witness.selection, authorized,
            { compact: pin.ownerText?.compact, models, files: pin.ownerText?.files ? provider : undefined, requests });
        }
        if (!session) return dispose();
        const boundary = await session.attach(op.saved, op.uncertain, op.legacyTextCount);
        if (!authorized() || (dirty && !op.saved)) return dispose();
        attached = true;
        link.post({ ...id, kind: "attached", boundary });
        if (dirty) link.post({ epoch, kind: "changed" });
        return;
      }
      if (!attached || !session) return dispose();
      if (op.kind === "new-session") {
        if (!canCreate) return dispose();
        const result = await createOrCheck(host.client.session, target, op.ticket, op.mode, () =>
          authorized() && host.project.id === target.projectID && path.isAbsolute(host.directory) &&
          !path.relative(target.directory, host.directory) && (op.mode === "check" || host.privateCreation?.() === true));
        if (!authorized()) return dispose();
        link.post({ ...id, kind: "new-session-result", result });
        return;
      }
      if (op.kind === "read") {
        dirty = false;
        if ((op.models && !models) || (!pin.ownerText?.files && op.checks?.some(c => c.input.parts.length > 1))) return dispose();
        const snapshot = await session.read(op.checks, op.models);
        if (!authorized()) return dispose();
        link.post({ ...id, kind: "snapshot", snapshot });
        return;
      }
      if (op.kind === "compact") {
        if (!pin.ownerText?.compact) return dispose();
        const attempted = await session.compact(op.after, authorized).catch(refuseChangedScope);
        if (!authorized()) return dispose();
        link.post({ ...id, kind: "compact-result", attempted });
        return;
      }
      if (!permitsInput(pin, op.input.parts[0].text) || (op.input.parts.length > 1 && !pin.ownerText?.files)) return dispose();
      if (op.after && !models) return dispose();
      const result = await session.submit(op.input, authorized, op.after).catch(refuseChangedScope);
      if (!authorized()) return dispose();
      link.post({ ...id, kind: "submit-result", attempted: result === undefined,
        ...(typeof result === "string" ? { waiting: result } : {}) });
    } catch (error) {
      if (!reportGap || !(error instanceof HistoryGap) || !valid()) return dispose();
      // Fail closed but let the peer read the scoped error before it disconnects.
      // Never serialize exception details, source messages or SDK responses.
      failed = true;
      setTimeout(dispose, 1000).unref();
      try { link.post({ epoch, seq, kind: "history-gap" }); }
      catch { dispose(); }
    } finally { running = false; }
  }
  const hello = { kind: "connected", protocol: pilotProtocol, epoch, pid: process.pid,
    ...(canCreate ? { createSession: true } : {}) } as const;
  return { epoch, hello, receive, event, dispose };
}
