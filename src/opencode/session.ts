import { createHash, randomBytes } from "node:crypto";
import path from "node:path";
import { z } from "zod";
import { protectedText } from "../lib/text.js";
import { DesktopRequests, desktopWait, isDesktopWait, liveTool, type LiveTool, type SubmitResult } from "./interaction.js";
import { availableModels, modelIds, permittedModel, type ModelAccess, type ModelProvider } from "./models.js";
import { fileCount, inlineFile, partID, validInlineFiles, type encodeFile } from "./attachments.js";

// Narrow view of the V1 client supplied to a project plugin. No credentials,
// server discovery, owner acquisition, session creation, or unrestricted RPC.
export interface SessionTarget {
  readonly directory: string;
  readonly sessionID: string;
  readonly projectID: string;
  readonly version: string;
}
type Result = { data?: unknown; error?: unknown; response?: { status: number; headers?: Headers } };
type Query = { path: { id: string }; signal: AbortSignal };
export interface SessionClient {
  get(options: Query): Promise<Result>;
  status(options: { signal: AbortSignal }): Promise<Result>;
  messages(options: Query & { query: { limit: number; before?: string } }): Promise<Result>;
  promptAsync(options: Query & { body: TextInput }): Promise<Result>;
  summarize?(options: Query & { body: TextInput["model"] }): Promise<Result>;
}

const model = z.object({ providerID: z.string().min(1), modelID: z.string().min(1), variant: z.string().optional() });
const context = z.object({ agent: z.string().min(1), model });
const textPart = z.object({ type: z.literal("text"), text: z.string().min(1).max(8192), id: partID }).strict();
const distinct = (parts: { id: string }[]) => parts.length <= fileCount + 1 && new Set(parts.map(p => p.id)).size === parts.length;
const plain = z.object({
  messageID: z.string().regex(/^msg_[a-f0-9]{12}[a-zA-Z0-9]{14}$/),
  agent: context.shape.agent, model: model.omit({ variant: true }).strict(),
  parts: z.tuple([textPart]),
}).strict();
export const textInputSchema = plain.extend({ parts: z.tuple([textPart], inlineFile).refine(distinct).refine(validInlineFiles) });
const fileProof = z.object({ type: z.literal("file"), id: partID, fileDigest: z.string().regex(/^[a-f0-9]{64}$/) }).strict();
export const inputProofSchema = plain.extend({ parts: z.tuple([textPart], fileProof).refine(distinct) });
export type InputProof = z.infer<typeof inputProofSchema>;
export type TextInput = z.infer<typeof textInputSchema>;
export type Selection = z.infer<typeof context>;
export type DesktopWitness = {
  prompt: string; answer: string; selection: Selection;
  /** All locally approved IDs preceding the Desktop control pair, in exact order. */
  prefixIds?: readonly string[] | undefined;
};
interface CreationWitness { title: string; created: number; selection: Selection }
const scope = z.object({ id: z.string(), projectID: z.string(), directory: z.string(), version: z.string(),
  parentID: z.never().optional(), revert: z.never().optional(),
  time: z.object({ created: z.number().optional(), updated: z.number().optional(),
    archived: z.never().optional(), compacting: z.number().optional() }).optional() });
export const privateRoot = scope.extend({ id: z.string().regex(/^ses_[a-zA-Z0-9]{1,124}$/u),
  title: z.string(), share: z.never().optional(), workspaceID: z.never().optional(),
  time: scope.shape.time.unwrap().extend({ created: z.number().int().safe().positive() }) });
const message = z.object({
  info: z.object({ id: z.string().startsWith("msg_"), sessionID: z.string(), role: z.enum(["user", "assistant"]),
    agent: z.string().optional(), model: model.optional(), parentID: z.string().optional(),
    summary: z.unknown().optional().transform(v => v === true),
    error: z.unknown().optional().transform(v => v == null ? null :
      z.object({ name: z.literal("MessageAbortedError") }).safeParse(v).success ? "aborted" as const : "failed" as const),
    finish: z.string().optional(),
    time: z.object({ completed: z.number().optional() }).optional() }),
  parts: z.array(z.object({ id: z.string().startsWith("prt_"), type: z.string(), sessionID: z.string(),
    messageID: z.string(), text: z.string().optional(), ignored: z.boolean().optional(),
    synthetic: z.boolean().optional(), time: z.object({ end: z.number().optional() }).optional() })),
});
// Only newly approved compact-capable sessions include these fields in
// their fingerprints. Do not invalidate older text-only checkpoints.
const modelMessage = message.extend({
  info: message.shape.info.extend({ providerID: z.string().optional(), modelID: z.string().optional(),
    variant: z.string().optional() }),
  parts: z.array(message.shape.parts.element.extend({ auto: z.boolean().optional() })),
});
type Parsed = z.infer<typeof modelMessage>;
type Message = Omit<Parsed, "parts"> & { parts: (Parsed["parts"][number] & { fileDigest?: string })[] };

// A text-only client did not seal the extra model and compaction fields.
// Project only its pre-existing IDs for proof comparison. Never fall back
// to a weaker projection on a mismatch or change the live model selection.
function historyEvidence(m: Message, legacyText?: ReadonlySet<string>): Message {
  if (!legacyText?.has(m.info.id)) return m;
  const { providerID: _provider, modelID: _model, variant: _variant, ...info } = m.info;
  return { info, parts: m.parts.map(({ auto: _auto, ...part }) => part) };
}
export class HistoryGap extends Error {
  override readonly name = "HistoryGap";
}
// Only raised while reading the target, before a mutating SDK call is possible.
export class SessionScopeChanged extends HistoryGap {}

// Four bounded pages in the qualified V1 profile. Cap bytes across pages,
// including private parts stripped before IPC. Keep time.created out of the
// persisted message fingerprint so existing short checkpoints remain valid.
export const sessionHistoryLimit = 256;
const limit = sessionHistoryLimit;
const pageSize = 64;
const historyByteLimit = 2_000_000;
// Leave room for V1 metadata and a short reply. A longer reply or concurrent
// Desktop append can still exceed the bound and must be reconciled normally.
const turnReserve = 4096;
function hasTurnSpace(history: { messages: Message[]; bytes: number }, input?: TextInput) {
  const payloadBytes = input ? Buffer.byteLength(JSON.stringify(input)) : 0;
  return history.messages.length + 2 <= limit && history.bytes + payloadBytes + turnReserve <= historyByteLimit;
}
const pageInfo = z.object({ info: z.object({ id: z.string(), time: z.object({ created: z.number().int().nonnegative() }) }) });
const cursorShape = z.object({ id: z.string(), time: z.number().int().nonnegative() }).strict();
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const sameDirectory = (a: string, b: string) => path.isAbsolute(a) && path.isAbsolute(b) && path.relative(a, b) === "";

// V1 FilePart can occur directly or inside a tool result. Validate the
// descriptor in SDK field order. A URL is opaque: bind inline bytes or the
// exact external reference, never open a path or fetch the resource.
const reference = z.object({ value: z.string(), start: z.number(), end: z.number() }).strict();
const position = z.object({ line: z.number(), character: z.number() }).strict();
const filePart = z.object({
  type: z.literal("file"), id: z.string().startsWith("prt_"), sessionID: z.string(), messageID: z.string(),
  mime: z.string().min(1), filename: z.string().optional(), url: z.string().min(1),
  source: z.discriminatedUnion("type", [
    z.object({ type: z.literal("file"), path: z.string(), text: reference }).strict(),
    z.object({ type: z.literal("symbol"), path: z.string(), text: reference, name: z.string(), kind: z.number(),
      range: z.object({ start: position, end: position }).strict() }).strict(),
  ]).optional(),
});
const toolFiles = z.object({ state: z.object({ attachments: z.array(filePart).optional() }).optional() });
const rawParts = z.object({ parts: z.array(z.unknown()) });

function bindFiles(m: Message, source: unknown[]) {
  const ids = new Set(m.parts.map(p => p.id));
  m.parts = m.parts.map((part, i) => {
    if (part.type === "file") {
      const file = filePart.safeParse(source[i]);
      if (!file.success) throw new HistoryGap("history gap");
      return { ...part, fileDigest: digest(file.data) };
    }
    if (part.type !== "tool") return part;
    const result = toolFiles.safeParse(source[i]);
    if (!result.success) throw new HistoryGap("history gap");
    const files = result.data.state?.attachments;
    if (!files?.length) return part;
    for (const file of files) {
      if (file.sessionID !== m.info.sessionID || file.messageID !== m.info.id || ids.has(file.id))
        throw new HistoryGap("part conflict");
      ids.add(file.id);
    }
    return { ...part, fileDigest: digest(files) };
  });
}

function data(result: Result): unknown {
  if (result.error !== undefined || (result.response && result.response.status !== 200)) throw Error("unavailable");
  return result.data;
}

export { data as sessionData, scope as sessionScope, sameDirectory };

// V1 sorts equal timestamps by ID. A caller-provided ID is a correlation
// key, never authority to replay an uncertain call.
let lastPrefix = 0;
function identifier(prefix: "msg_" | "prt_"): string {
  lastPrefix = Math.max(Date.now() * 4096 + 1, lastPrefix + 1);
  const time = lastPrefix.toString(16).slice(-12).padStart(12, "0");
  const suffix = randomBytes(14).reduce((acc, b) => acc + "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz"[b % 62], "");
  return prefix + time + suffix;
}

export function prepareText(text: string, selection: Selection) {
  return plain.parse({ messageID: identifier("msg_"), agent: selection.agent, model: selection.model,
    parts: [{ type: "text", id: identifier("prt_"), text }] });
}

export function withFiles(input: z.infer<typeof plain>, files: ReturnType<typeof encodeFile>[]): TextInput {
  return textInputSchema.parse({ ...input, parts: [input.parts[0], ...files.map(f => ({ ...f, id: identifier("prt_") }))] });
}

// Hash the same normalized SDK part on both sides of dispatch. Persist only
// the proof, which is insufficient to replay a file upload after a restart.
export function inputProof(input: TextInput, sessionID: string): InputProof {
  const [text, ...files] = input.parts;
  return inputProofSchema.parse({ ...input, parts: [text, ...files.map(f => ({
    type: f.type, id: f.id, fileDigest: digest(filePart.parse({ ...f, sessionID, messageID: input.messageID })),
  }))] });
}

function matches(input: TextInput | InputProof, selection: Selection): boolean {
  return input.agent === selection.agent && !selection.model.variant &&
    input.model.modelID === selection.model.modelID && input.model.providerID === selection.model.providerID;
}

function conflicts(messages: Message[], input: TextInput | InputProof) {
  const ids = new Set(input.parts.map(p => p.id));
  return messages.some(m => m.info.id === input.messageID || m.parts.some(p => ids.has(p.id)));
}

function admission(messages: Message[], input: InputProof): "confirmed" | "unknown" {
  const entry = messages.find(m => m.info.id === input.messageID);
  if (conflicts(messages.filter(m => m !== entry), input)) throw new HistoryGap("part conflict");
  if (!entry) return "unknown";
  if (entry.info.role !== "user" || !matches(input, context.parse(entry.info))) throw new HistoryGap("input conflict");
  for (const [i, part] of entry.parts.entries()) {
    const expected = input.parts[i];
    if (!expected || part.ignored || part.synthetic || part.type !== expected.type || part.id !== expected.id ||
        (expected.type === "text" ? part.text !== expected.text : part.fileDigest !== expected.fileDigest))
      throw new HistoryGap("content conflict");
  }
  return entry.parts.length === input.parts.length ? "confirmed" : "unknown";
}

function finalText(m: Message) {
  const { info, parts } = m;
  if (info.role !== "assistant" || info.error || info.summary || !info.time?.completed ||
    info.finish !== "stop" || parts.some(p => p.type === "tool")) return null;
  const text = visibleText(parts);
  return text ? { id: info.id, ...(info.parentID ? { parentID: info.parentID } : {}), text } : null;
}

function visibleText(parts: Message["parts"]) {
  const visible = parts.filter(p => p.type === "text" && !p.synthetic && !p.ignored);
  if (!visible.length || visible.some(p => !p.time?.end || p.text === undefined)) return null;
  const text = visible.map(p => p.text).join("");
  return text.trim() ? text : null;
}

// Only the visible preamble of a completed tool step, never a tool's data
// or any private part. Qualify the parent from this post-binding history.
function publicStep({ info, parts }: Message, parents: ReadonlyMap<string, Message>) {
  const tool = parts.findIndex(p => p.type === "tool");
  if (info.role !== "assistant" || info.error || info.summary || !info.time?.completed ||
    info.finish !== "tool-calls" || !info.parentID || !parents.has(info.parentID) || tool < 1 ||
    parts[0]?.type !== "step-start" || parts.at(-1)?.type !== "step-finish") return;
  const text = visibleText(parts.slice(0, tool))?.trim();
  if (text && !protectedText(text)) return { id: info.id, parentID: info.parentID, text };
}

// Keep V1 tool evidence out of the ordinary message projection. In particular
// a new plugin must reproduce the baseline and public hashes of older grants.
const finishedTool = z.object({
  callID: z.string().min(1), tool: z.string().min(1),
  state: z.object({ status: z.literal("completed"),
    input: z.record(z.string(), z.unknown()).transform(digest), output: z.string().transform(digest),
    time: z.object({ start: z.number().nonnegative(), end: z.number().positive() }).refine(t => t.start <= t.end) }),
});
function silentToolHash({ info, parts }: Message, source: unknown[]) {
  if (info.role !== "assistant" || info.error || info.summary || info.agent === "compaction" ||
      !info.parentID || info.finish !== "tool-calls" || !(info.time?.completed && info.time.completed > 0) ||
      parts[0]?.type !== "step-start" || parts.at(-1)?.type !== "step-finish" ||
      parts.some(p => p.synthetic || p.ignored || (p.type !== "reasoning" && p.text !== undefined))) return;
  if (!z.object({ reason: z.literal("tool-calls") }).safeParse(source.at(-1)).success) return;
  const calls = new Map<string, z.infer<typeof finishedTool>>();
  for (let i = 1; i < parts.length - 1; i++) {
    const p = parts[i]!;
    if (p.type === "reasoning" && p.time?.end) continue;
    if (p.type !== "tool") return;
    const tool = finishedTool.safeParse(source[i]);
    if (!tool.success || calls.has(tool.data.callID)) return;
    calls.set(tool.data.callID, tool.data);
  }
  if (calls.size) return digest(["silent-tool-v1", info, parts, ...calls.values()]);
}

const hash = z.string().regex(/^[a-f0-9]{64}$/);
export const boundarySchema = z.object({
  ids: z.array(z.string().startsWith("msg_")).max(limit),
  created: z.literal(true).optional(),
  fingerprint: hash,
  observed: z.array(z.object({ id: z.string().startsWith("msg_"), settled: hash.optional() }).strict()).max(limit),
}).strict().refine(b => b.created ? b.ids.length === 0 : b.ids.length > 0);
export type SessionBoundary = z.infer<typeof boundarySchema>;
// Scope of a fresh, local, operator-issued grant. The checkpoint remains
// immutable. Old manual inputs are checked separately, never backfilled.
export const renewalEvidence = z.object({
  checkpoint: hash, observed: z.number().int().min(0).max(limit),
  legacy: z.array(z.object({
    id: z.string().startsWith("msg_").max(128), partId: z.string().startsWith("prt_").max(128), sha256: hash,
  }).strict()).max(limit),
}).strict();
type RenewalEvidence = z.infer<typeof renewalEvidence>;
export const checkpointDigest = (boundary: SessionBoundary) => digest(boundarySchema.parse(boundary));

function verifyPreviousWindow(base: SessionBoundary, fresh: Message[], evidence: RenewalEvidence) {
  const observed = base.observed.slice(0, evidence.observed);
  const legacy = new Map(evidence.legacy.map(item => [item.id, item]));
  if (observed.length !== evidence.observed || checkpointDigest({ ...base, observed }) !== evidence.checkpoint ||
      legacy.size !== evidence.legacy.length || legacy.size !== observed.filter(row => !row.settled).length)
    throw new HistoryGap("history gap");
  for (const [i, row] of observed.entries()) {
    if (row.settled) continue;
    const claim = legacy.get(row.id);
    const m = fresh[i], p = m?.parts[0];
    if (!claim || !m || m.info.role !== "user" || m.parts.length !== 1 ||
        !p || p.type !== "text" || p.ignored || p.synthetic || p.id !== claim.partId || !p.text?.trim() ||
        createHash("sha256").update(p.text).digest("hex") !== claim.sha256 ||
        !observed.some((child, j) => j > i && child.settled && fresh[j] && finalText(fresh[j])?.parentID === row.id))
      throw new HistoryGap("history gap");
  }
}
export const recoveryChecks = z.array(z.object({ input: inputProofSchema, abandoned: z.boolean() }).strict()).max(limit);
export type RecoveryChecks = z.infer<typeof recoveryChecks>;
const messageID = z.string().startsWith("msg_").max(128);
// An authenticated new session can select a model before the first prompt.
// This boundary is never valid as a message ID or a compact target.
const emptyBoundary = z.string().regex(/^empty-[a-f0-9]{64}$/u);
export const modelBoundary = z.union([messageID, emptyBoundary]);
export const snapshotSchema = z.object({
  checkpoint: boundarySchema,
  models: z.object({ after: modelBoundary, ids: modelIds }).strict().optional(),
  compact: z.object({ after: messageID.optional(),
    completed: z.array(z.object({ marker: messageID, summary: messageID }).strict()).max(limit / 2),
  }).strict().optional(),
  confirmed: z.array(messageID).max(limit),
  status: z.union([z.enum(["busy", "idle", "retry", "compacting"]), desktopWait]),
  selection: context.strict(),
  admission: z.enum(["none", "confirmed", "unknown"]),
  finals: z.array(z.object({ id: messageID, parentID: messageID.optional(), text: z.string().min(1),
    verifiedModel: z.string().min(1).max(128).optional() }).strict()).max(limit),
  progress: z.array(z.object({ id: messageID, parentID: messageID, text: z.string().min(1) }).strict()).max(limit),
  outcomes: z.array(z.object({ id: messageID, parentID: messageID.optional(), state: z.enum(["aborted", "failed", "no_text", "unresolved"]) }).strict()).max(limit),
  unresolved: z.number().int().nonnegative(),
  count: z.number().int().nonnegative().max(limit),
}).strict().refine(s => {
  const seen = new Map(s.checkpoint.observed.map(item => [item.id, item.settled]));
  const ids = [...s.checkpoint.ids, ...s.checkpoint.observed.map(item => item.id)];
  const pairs = s.compact?.completed ?? [];
  const after = s.models?.after ?? s.compact?.after;
  // At a verified summary only model selection is offered. Otherwise
  // concurrent controls have to address the very same finished answer.
  const afterSummary = pairs.some(pair => pair.summary === after);
  const empty = s.checkpoint.created && !ids.length;
  if (s.compact?.after && (s.compact.after !== after || afterSummary)) return false;
  if (s.models && s.compact && !s.compact.after && !afterSummary && !empty) return false;
  if (after && ((empty ? !emptyBoundary.safeParse(after).success : after !== ids.at(-1)) ||
      s.status !== "idle" || s.unresolved || s.count + 2 > limit))
    return false;
  if (pairs.some(({ marker, summary }) => !seen.get(marker) || !seen.get(summary) ||
      ids.indexOf(summary) !== ids.indexOf(marker) + 1)) return false;
  const facts = [...pairs.flatMap(p => [p.marker, p.summary]), ...s.confirmed, ...s.finals.map(m => m.id), ...s.progress.map(m => m.id), ...s.outcomes.map(m => m.id)];
  return ids.length === s.count && new Set(ids).size === ids.length && new Set(facts).size === facts.length &&
    s.confirmed.every(id => seen.get(id)) && s.finals.every(m => seen.get(m.id) && !!m.text.trim()) &&
    s.progress.every(m => seen.get(m.id) && seen.has(m.parentID) && m.parentID !== m.id && !!m.text.trim() && !protectedText(m.text)) &&
    s.outcomes.every(m => seen.has(m.id)) && s.unresolved === s.outcomes.filter(m => m.state === "unresolved").length;
});
export type SessionSnapshot = z.infer<typeof snapshotSchema>;

// Both the router and offline permission changes must account for every
// accepted VK input. A later manual answer cannot settle an earlier input.
export function firstUnanswered(recorded: ReadonlySet<string>, snap: SessionSnapshot) {
  if (!recorded.size) return;
  const parents = new Map<string, string>();
  for (const m of snap.finals) if (m.parentID) parents.set(m.id, m.parentID);
  for (const m of snap.outcomes) if (m.state !== "unresolved" && m.parentID) parents.set(m.id, m.parentID);
  const pending = new Set<string>();
  for (const entry of snap.checkpoint.observed) {
    if (recorded.has(entry.id)) pending.add(entry.id);
    const parent = parents.get(entry.id);
    if (parent) pending.delete(parent);
  }
  return pending.values().next().value;
}

// The 1.18.21 V1 SDK passes "before" through to its messages endpoint.
// The server returns each page oldest first, starting with the newest page.
async function readPages(client: SessionClient, query: Query, schema: typeof message, legacyText?: ReadonlySet<string>,
  allowEmpty = false) {
  const messages: Message[] = [];
  const silent = new Map<string, string>();
  const running: LiveTool[] = [];
  let before: string | undefined;
  let newer: { id: string; time: number } | undefined;
  let bytes = 0;
  for (;;) {
    query.signal.throwIfAborted();
    const params = before ? { before, limit: pageSize } : { limit: pageSize };
    const result = await client.messages({ ...query, query: params });
    const raw = data(result);
    const next = result.response?.headers?.get("x-next-cursor") ?? null;
    if (!Array.isArray(raw) || (!raw.length && (!allowEmpty || before || next !== null)) || raw.length > pageSize ||
      (next !== null && raw.length !== pageSize) || messages.length + raw.length > limit)
      throw new HistoryGap("history gap");
    bytes += Buffer.byteLength(JSON.stringify(raw));
    if (bytes > historyByteLimit) throw new HistoryGap("history gap");
    if (next !== null || before) {
      for (let i = raw.length - 1; i >= 0; --i) {
        const entry = pageInfo.safeParse(raw[i]);
        if (!entry.success) throw new HistoryGap("history gap");
        const { id, time: { created: time } } = entry.data.info;
        if (newer && (time > newer.time || (time === newer.time && id >= newer.id))) throw new HistoryGap("history conflict");
        newer = { id, time };
      }
    }
    const page = z.array(schema).parse(raw);
    for (const [i, m] of page.entries()) {
      if (!m.parts.some(p => p.type === "file" || p.type === "tool")) continue;
      const source = rawParts.parse(raw[i]).parts;
      bindFiles(m, source);
      const { info } = m;
      if (info.role === "assistant" && info.parentID && !info.error && !info.summary && info.agent !== "compaction" &&
          !info.time?.completed && !info.finish) {
        for (const [index, part] of m.parts.entries()) {
          if (part.type !== "tool" || part.ignored || part.synthetic) continue;
          const tool = liveTool(source[index], info.id, info.parentID);
          if (tool) running.push(tool);
        }
      }
      const hash = silentToolHash(historyEvidence(m, legacyText), source);
      if (hash) silent.set(m.info.id, hash);
    }
    messages.unshift(...page);
    if (next === null) {
      // A lost cursor on a full page must not turn a truncated tail into a baseline.
      if (raw.length === pageSize) {
        const check = await client.messages({ ...query, query: { ...params, limit: pageSize + 1 } });
        const end = data(check);
        if (check.response?.headers?.has("x-next-cursor") || !Array.isArray(end) || end.length !== raw.length ||
          end.some((row, i) => row?.info?.id !== raw[i]?.info?.id)) throw new HistoryGap("history gap");
      }
      return { messages, bytes, silent, running };
    }
    if (messages.length >= limit) throw new HistoryGap("history capacity");
    if (!/^[A-Za-z0-9_-]{1,512}$/u.test(next)) throw new HistoryGap("history cursor");
    try {
      const cursor = cursorShape.parse(JSON.parse(Buffer.from(next, "base64url").toString("utf8")));
      if (cursor.id !== newer?.id || cursor.time !== newer.time) throw Error();
    } catch { throw new HistoryGap("history cursor"); }
    before = next;
  }
}

// A manual compact adds a user marker and a separate private summary.
// Session status alone can briefly report idle between those writes.
function compacting(messages: Message[]) {
  const markers = new Set(messages.filter(m => m.info.role === "user" && m.parts.some(p => p.type === "compaction"))
    .map(m => m.info.id));
  if (!markers.size) return false;
  const finished = new Set<string>();
  for (const { info } of messages) {
    if (info.role !== "assistant" || !info.parentID || !markers.has(info.parentID)) continue;
    if (!info.summary || info.error || (info.time?.completed && info.finish !== "stop"))
      throw new HistoryGap("unverified compaction");
    if (info.time?.completed) finished.add(info.parentID);
  }
  return finished.size !== markers.size;
}

function manualSummary(first: Message[], latest: Message[], at: number, models?: ModelAccess) {
  // Match the action's original boundary on reconnect, even if another
  // prompt has since selected a different model. Never use the marker as
  // evidence of its own selection.
  const marker = latest[at], summary = latest[at + 1], answer = latest[at - 1];
  if (!marker || !summary || !answer || !first[at + 1] || answer.info.agent === "compaction") return false;
  const prior = latest.findLastIndex((row, i) => i < at && row.info.role === "user");
  const user = latest[prior];
  if (!user || user.info.variant !== undefined || finalText(answer)?.parentID !== user.info.id ||
      digest(first[prior]) !== digest(user) || digest(first[at - 1]) !== digest(answer) ||
      digest(first[at]) !== digest(marker) || digest(first[at + 1]) !== digest(summary)) return false;
  const selection = context.safeParse(user.info).data;
  if (!selection || selection.model.variant !== undefined || (models && !permittedModel(models.grant, selection.model)) ||
      marker.info.role !== "user" || marker.parts.length !== 1 ||
      marker.parts[0]?.type !== "compaction" || marker.parts[0].auto !== false ||
      marker.info.agent !== selection.agent || marker.info.variant !== undefined || marker.info.model?.variant !== undefined ||
      marker.info.model?.providerID !== selection.model.providerID || marker.info.model.modelID !== selection.model.modelID)
    return false;
  const { info, parts } = summary;
  return info.role === "assistant" && info.parentID === marker.info.id && info.agent === "compaction" &&
    info.summary && !info.error && info.variant === undefined && info.finish === "stop" && !!info.time?.completed &&
    info.providerID === selection.model.providerID && info.modelID === selection.model.modelID &&
    !parts.some(p => p.type === "tool") && !!visibleText(parts);
}

// One existing V1 session. The caller serializes requests and owns
// persistence. A snapshot may repeat finals; their IDs are stable outbox keys.
export class OpenCodeSession {
  private boundary?: SessionBoundary;
  private created: number | undefined;
  private pending?: InputProof;
  private readonly attempted = new Set<string>();
  private inFlight = false;
  private observedTurn?: { status: SessionSnapshot["status"]; user: string | undefined };
  private ready?: { after: string; fingerprint: string; offered: readonly string[]; compact: boolean };
  private legacyText?: ReadonlySet<string>;
  constructor(private readonly client: SessionClient, private readonly target: SessionTarget,
    private readonly witness?: DesktopWitness | CreationWitness, private readonly shareProgress = false,
    private readonly allowCompact = false, private readonly models?: ModelAccess,
    private readonly renewal?: RenewalEvidence, private readonly fileProvider?: ModelProvider,
    private readonly requests = new DesktopRequests(target.sessionID)) {
    if (requests.sessionID !== target.sessionID) throw new SessionScopeChanged("different observation scope");
  }

  notice(raw: unknown) {
    return this.shareProgress && this.requests.event(raw);
  }

  private get creation() { return this.witness && "created" in this.witness ? this.witness : undefined; }

  private async sessionTime(query: Query) {
    const { sessionID, projectID, version, directory } = this.target;
    const row = data(await this.client.get(query));
    const actual = scope.safeParse(row);
    query.signal.throwIfAborted();
    if (this.creation) {
      const found = privateRoot.safeParse(row);
      if (!found.success || found.data.time.created !== this.creation.created || found.data.title !== this.creation.title)
        throw new SessionScopeChanged("created session replaced");
    }
    if (!actual.success || actual.data.id !== sessionID || actual.data.projectID !== projectID ||
      actual.data.version !== version || !sameDirectory(actual.data.directory, directory))
      throw new SessionScopeChanged("scope mismatch");
    return actual.data.time;
  }

  private async history() {
    const { sessionID } = this.target;
    const signal = AbortSignal.timeout(5000);
    const query = { path: { id: sessionID }, signal };
    const before = await this.sessionTime(query);
    const schema = this.models || this.legacyText || this.creation || this.allowCompact ? modelMessage : message;
    const { messages, bytes, silent, running } = await readPages(this.client, query, schema, this.legacyText, !!this.creation);
    const ids = new Set<string>();
    for (const m of messages) {
      if (m.info.sessionID !== sessionID || ids.has(m.info.id)) throw new HistoryGap("history conflict");
      ids.add(m.info.id);
      for (const part of m.parts) {
        if (part.sessionID !== sessionID || part.messageID !== m.info.id || ids.has(part.id)) throw new HistoryGap("part conflict");
        ids.add(part.id);
      }
    }
    const states = z.record(z.string(), z.unknown()).parse(data(await this.client.status({ signal })));
    // V1 pages and status are not a transaction. Recheck the target after
    // the last await, without fetching the potentially large pages again.
    const after = await this.sessionTime(query);
    if (before?.created !== after?.created || (this.created !== undefined && this.created !== after?.created))
      throw new SessionScopeChanged("session replaced");
    const changed = before?.updated !== after?.updated || before?.compacting !== after?.compacting;
    const state = compacting(messages) || before?.compacting || after?.compacting ? "compacting" as const :
      states[sessionID] === undefined ? "idle" as const :
      z.object({ type: z.enum(["busy", "idle", "retry"]) }).parse(states[sessionID]).type;
    let status: SessionSnapshot["status"] = state;
    if (this.shareProgress && this.boundary && running.length && state !== "compacting") {
      const fresh = messages.slice(this.boundary.ids.length);
      const open = new Map<string, number>();
      const order = new Map<string, number>();
      for (const [i, { info }] of fresh.entries()) {
        order.set(info.id, i);
        if (info.role === "user") open.set(info.id, i);
        else if (info.parentID && (info.error || (info.finish === "stop" && info.time?.completed))) open.delete(info.parentID);
      }
      const wait = this.requests.waiting(running.filter(t =>
        (open.get(t.parentID) ?? Infinity) < (order.get(t.messageID) ?? -1)));
      // A contradictory idle/retry status cannot clear an outstanding wait.
      if (wait) status = state === "busy" ? wait : "unverified";
    }
    const latest = messages.findLast(m => m.info.role === "user");
    if (!latest && (!this.creation || messages.length)) throw new HistoryGap("history gap");
    const selection = context.parse(latest?.info ?? this.creation?.selection);
    if (this.witness) {
      const original = this.witness.selection;
      const approved = this.models
        ? latest?.info.variant === undefined && selection.agent === original.agent &&
          permittedModel(this.models.grant, selection.model)
        : (!this.creation || latest?.info.variant === undefined) &&
          digest(selection) === digest(context.parse(original));
      if (!approved) throw new HistoryGap(this.creation ? "created session selection changed" : "witness mismatch");
    }
    if (this.witness && "prompt" in this.witness) {
      const prefix = this.witness.prefixIds ?? [];
      if (prefix.some((id, i) => messages[i]?.info.id !== id)) throw new HistoryGap("witness prefix mismatch");
      const [start, end] = messages.slice(prefix.length, prefix.length + 2);
      const part = start?.parts[0];
      const answer = end && finalText(end);
      if (!latest || !start || start.info.role !== "user" || start.parts.length !== 1 || !part || part.type !== "text" ||
        part.synthetic || part.ignored || part.text !== this.witness.prompt ||
        !answer || answer.text !== this.witness.answer || answer.parentID !== start.info.id ||
        digest(context.parse(start.info)) !== digest(context.parse(this.witness.selection))) throw new HistoryGap("witness mismatch");
    }
    // Keep creation identity on this link only. Existing persisted anchors
    // are still verified against the witness and exact message history.
    this.created ??= after?.created;
    // Unlike a final message ID, an empty history is not a unique position.
    // Include the creation witness and the SDK revision when available.
    const modelPosition = messages.at(-1)?.info.id ?? "empty-" + digest([this.fingerprint([]), after?.updated]);
    return { messages, bytes, silent, selection, status, changed, modelPosition, running };
  }

  async attach(saved?: SessionBoundary, uncertain?: InputProof, legacyTextCount?: number): Promise<SessionBoundary> {
    if (this.boundary) throw Error("already attached");
    if ((this.renewal || legacyTextCount !== undefined) && !saved) throw new HistoryGap("history gap");
    delete this.legacyText;
    const expected = !this.witness ? undefined : "created" in this.witness ? 0 : (this.witness.prefixIds?.length ?? 0) + 2;
    if (saved) {
      const base = boundarySchema.parse(saved);
      if (legacyTextCount !== undefined) {
        const ids = [...base.ids, ...base.observed.map(m => m.id)];
        // A renewed text session can acquire additional capabilities after
        // model selection. Its original prefix still uses the text schema.
        // Never infer this exception from file or compact access alone.
        if ((this.allowCompact || this.fileProvider) && (!this.renewal || !this.models ||
            !this.witness || !("prompt" in this.witness) || legacyTextCount < base.ids.length + this.renewal.observed ||
            (this.fileProvider && this.fileProvider !== this.models.provider)))
          throw new HistoryGap("invalid history format boundary");
        if (!this.shareProgress || !Number.isSafeInteger(legacyTextCount) ||
            (legacyTextCount !== 0 && legacyTextCount < base.ids.length) || legacyTextCount > ids.length)
          throw new HistoryGap("invalid history format boundary");
        this.legacyText = new Set(ids.slice(0, legacyTextCount));
      }
      if (expected !== undefined && base.ids.length !== expected) throw new HistoryGap("witness boundary mismatch");
      const history = await this.history();
      this.validate(history, base);
      if (this.shareProgress && history.changed) throw new HistoryGap("unstable recovery snapshot");
      if (uncertain) {
        const input = inputProofSchema.parse(uncertain);
        if (conflicts(history.messages.slice(0, base.ids.length), input)) throw new HistoryGap("pre-existing input conflict");
        this.pending = input;
        this.attempted.add(input.messageID);
      }
      this.boundary = base;
      if (this.shareProgress) this.requests.attach(history.running);
    } else {
      if (uncertain) throw Error("missing boundary");
      const a = await this.history();
      const b = await this.history();
      if ((expected !== undefined && b.messages.length !== expected) || a.changed || b.changed || a.status !== "idle" || b.status !== "idle" ||
        digest(a.messages) !== digest(b.messages) ||
        b.messages.some(m => m.info.role === "assistant" && !m.info.time?.completed)) throw Error("unstable baseline");
      this.boundary = { ids: b.messages.map(m => m.info.id), fingerprint: this.fingerprint(b.messages), observed: [],
        ...(this.creation && { created: true as const }) };
      if (this.shareProgress) this.requests.attach([]);
    }
    return structuredClone(this.boundary);
  }

  private fingerprint(messages: Message[]) {
    const { sessionID, directory, projectID, version } = this.target;
    const identity = [sessionID, path.normalize(directory), projectID, version];
    return this.creation
      ? digest([...identity, this.creation.title, this.creation.created, context.parse(this.creation.selection), messages])
      : digest([...identity, messages]);
  }

  private validate({ messages, silent }: { messages: Message[]; silent: ReadonlyMap<string, string> }, base = this.boundary) {
    const evidence = this.legacyText?.size ? messages.map(m => historyEvidence(m, this.legacyText)) : messages;
    if (!base || !!base.created !== !!this.creation || this.fingerprint(evidence.slice(0, base.ids.length)) !== base.fingerprint ||
      base.ids.some((id, i) => messages[i]?.info.id !== id)) throw new HistoryGap("history gap");
    const fresh = evidence.slice(base.ids.length);
    for (const [i, entry] of base.observed.entries()) {
      const item = fresh[i];
      if (item?.info.id !== entry.id || (entry.settled && (silent.get(entry.id) ?? digest(item)) !== entry.settled))
        throw new HistoryGap("history gap");
    }
    if (this.renewal) verifyPreviousWindow(base, fresh, this.renewal);
    return fresh;
  }

  async read(checks: RecoveryChecks = [], includeModels = false): Promise<SessionSnapshot> {
    delete this.ready;
    if (!this.boundary) throw Error("missing boundary");
    const choices = includeModels && this.models ? await availableModels(this.models) : [];
    const a = await this.history();
    const first = this.validate(a);
    const b = await this.history();
    const fresh = this.validate(b);
    if (first.some((m, i) => fresh[i]?.info.id !== m.info.id)) throw new HistoryGap("history gap");
    const observed = fresh.map((m, i) => this.boundary?.observed[i] ?? { id: m.info.id });
    const settled = new Map(observed.map(entry => [entry.id, entry]));
    // A reply can become visible before the last file part. Do not relay
    // or seal either side until both reads have the complete request.
    const recovered = recoveryChecks.parse(checks);
    const partial = new Set<string>();
    for (const candidate of [this.pending, ...recovered.map(row => row.input)]) {
      if (!candidate || candidate.parts.length === 1) continue;
      const initial = admission(first, candidate);
      const latest = admission(fresh, candidate);
      if (initial !== "confirmed" || latest !== "confirmed") partial.add(candidate.messageID);
    }
    const finals: SessionSnapshot["finals"] = [];
    const progress: SessionSnapshot["progress"] = [];
    const parents = new Map<string, Message>();
    // A previous release may have authenticated a reply without ever
    // fingerprinting its parent. Today's text cannot close that old gap.
    const previouslyAnswered = new Set(fresh.flatMap(m =>
      m.info.parentID && settled.get(m.info.id)?.settled ? [m.info.parentID] : []));
    const finalized = new Set(fresh.flatMap(m =>
      m.info.parentID && settled.get(m.info.id)?.settled && finalText(m) ? [m.info.parentID] : []));
    const silentSteps = new Map<string, { id: string; settled: string }[]>();
    const changing = new Set<string>();
    const outcomes: SessionSnapshot["outcomes"] = [];
    const compact: SessionSnapshot["compact"] = this.allowCompact && this.client.summarize ? { completed: [] } : undefined;
    let unresolved = 0;
    for (const [i, m] of fresh.entries()) {
      const { info, parts } = m;
      // Admission is still pending. Neither side is a model outcome yet,
      // so neither contributes to the snapshot's unresolved outcome count.
      if (partial.has(info.id) || (info.parentID && partial.has(info.parentID))) continue;
      if (info.role === "user") {
        if (this.shareProgress) {
          if (!first[i] || digest(first[i]) !== digest(m)) changing.add(info.id);
          else if (parts.some(p => !p.ignored && !p.synthetic &&
            (p.type === "file" || (p.type === "text" && p.text?.trim())))) parents.set(info.id, m);
        }
        continue;
      }
      if (info.summary || info.agent === "compaction") {
        const marker = fresh[i - 1];
        if (compact && marker && manualSummary(a.messages, b.messages, this.boundary.ids.length + i - 1, this.models)) {
          compact.completed.push({ marker: marker.info.id, summary: info.id });
          settled.set(marker.info.id, { id: marker.info.id, settled: digest(marker) });
          settled.set(info.id, { id: info.id, settled: digest(m) });
        }
        continue;
      }
      const item = finalText(m);
      const identity = { id: info.id, ...(info.parentID ? { parentID: info.parentID } : {}) };
      const stable = first[i] !== undefined && digest(first[i]) === digest(m);
      const step = stable && this.shareProgress ? publicStep(m, parents) : undefined;
      // Desktop-originated prompts do not have a VK admission receipt. Once
      // a public reply is stable, protect its observed parent on reconnect too.
      const parent = info.parentID ? parents.get(info.parentID) : undefined;
      if (item && stable && info.parentID && changing.has(info.parentID)) throw new HistoryGap("history gap");
      if (parent && (step || (item && stable)) && !previouslyAnswered.has(parent.info.id) && !settled.get(parent.info.id)?.settled)
        settled.set(parent.info.id, { id: parent.info.id, settled: digest(parent) });
      // A silent step can only be closed by its own subsequent, newly
      // witnessed final. Never reconstruct a missing proof after that final.
      const hash = b.silent.get(info.id);
      if (parent && hash && a.silent.get(info.id) === hash && !finalized.has(parent.info.id)) {
        const steps = silentSteps.get(parent.info.id) ?? [];
        steps.push({ id: info.id, settled: hash });
        silentSteps.set(parent.info.id, steps);
      }
      if (step) {
        progress.push(step);
        settled.set(step.id, { id: step.id, settled: digest(m) });
      } else if (item && stable) {
        const selected = parent?.info;
        if (selected && !finalized.has(selected.id) && settled.get(selected.id)?.settled) {
          for (const row of silentSteps.get(selected.id) ?? []) settled.set(row.id, row);
          finalized.add(selected.id);
        }
        const verified = this.models && selected?.model && permittedModel(this.models.grant, selected.model) &&
          selected.variant === undefined && info.variant === undefined && selected.model.providerID === info.providerID &&
          selected.model.modelID === info.modelID;
        finals.push(verified ? { ...item, verifiedModel: info.modelID } : item);
        settled.set(item.id, { id: item.id, settled: digest(m) });
      } else if (stable && info.error) {
        outcomes.push({ ...identity, state: info.error });
      } else if (stable && b.status === "idle" && info.time?.completed && info.finish === "stop" &&
        !parts.some(p => p.type === "tool" || (p.type === "text" && !p.ignored && !p.synthetic))) {
        outcomes.push({ ...identity, state: "no_text" });
      } else if ((info.time?.completed || b.status === "idle") && info.finish !== "tool-calls") {
        outcomes.push({ ...identity, state: "unresolved" });
        unresolved++;
      }
    }
    // Reconcile even after losing the entire client, without forwarding
    // manual Desktop input to the bridge. A released ID can still appear later.
    const confirmed: string[] = [];
    for (const { input, abandoned } of recovered) {
      if (conflicts(b.messages.slice(0, this.boundary.ids.length), input)) throw new HistoryGap("pre-existing input conflict");
      if (admission(first, input) === "confirmed" && admission(fresh, input) === "confirmed") {
        confirmed.push(input.messageID);
        settled.set(input.messageID, { id: input.messageID, settled: digest(fresh.find(m => m.info.id === input.messageID)) });
      }
      if (abandoned && this.pending?.messageID === input.messageID) delete this.pending;
    }
    let proof: SessionSnapshot["admission"] = "none";
    if (this.pending) {
      const input = this.pending;
      const initial = admission(first, input);
      const latest = admission(fresh, input);
      proof = initial === "confirmed" && latest === "confirmed" ? "confirmed" : "unknown";
      if (proof === "confirmed") {
        const entry = fresh.find(m => m.info.id === input.messageID);
        settled.set(input.messageID, { id: input.messageID, settled: digest(entry) });
        delete this.pending;
      }
    }
    const last = b.messages.at(-1);
    const lastUser = b.messages.findLast(m => m.info.role === "user");
    let models: SessionSnapshot["models"];
    const summarized = !!last && !!compact?.completed.some(pair => pair.summary === last.info.id);
    const empty = this.boundary.created && !last && choices.length > 0;
    const finished = lastUser && lastUser.info.variant === undefined && b.selection.model.variant === undefined &&
      last && (summarized ? choices.length > 0 : finalText(last) && last.info.agent !== "compaction") &&
      last.info.parentID === lastUser.info.id && !this.attempted.has("compact:" + last.info.id);
    if ((compact || choices.length) && !this.pending && !this.inFlight && !unresolved &&
        !a.changed && !b.changed && hasTurnSpace(a) && hasTurnSpace(b) && a.status === "idle" && b.status === "idle" &&
        (empty || finished) && a.modelPosition === b.modelPosition && digest(a.messages) === digest(b.messages)) {
      const after = b.modelPosition;
      if (compact && last && !summarized) compact.after = last.info.id;
      if (choices.length) models = { after, ids: choices };
      this.ready = { after, fingerprint: this.fingerprint(b.messages), offered: [...choices],
        compact: !!compact?.after };
    }
    this.boundary.observed = Array.from(settled.values());
    this.observedTurn = { status: b.status, user: lastUser?.info.id };
    return { checkpoint: structuredClone(this.boundary), status: b.status, selection: b.selection, confirmed,
      count: b.messages.length, admission: proof, finals, progress, outcomes, unresolved,
      ...(compact ? { compact } : {}), ...(models ? { models } : {}) };
  }

  // V1 has no client-generated id for summarize. The response is neither
  // proof of completion nor a retry signal. Only an observed pair can settle it.
  async compact(after: string, authorized: () => boolean): Promise<boolean> {
    const ready = this.ready;
    if (!this.allowCompact || !this.client.summarize || !ready?.compact || ready.after !== after ||
        this.pending || this.inFlight || this.attempted.has("compact:" + after)) return false;
    this.inFlight = true;
    delete this.ready;
    try {
      const current = await this.history();
      this.validate(current);
      if (current.changed || !hasTurnSpace(current) || current.status !== "idle" ||
          this.fingerprint(current.messages) !== ready.fingerprint || !authorized()) return false;
      const { providerID, modelID } = current.selection.model;
      this.attempted.add("compact:" + after);
      try {
        void this.client.summarize({ path: { id: this.target.sessionID }, body: { providerID, modelID },
          signal: AbortSignal.timeout(120_000) }).catch(() => {});
      } catch { /* The transport might already have dispatched the command. */ }
      return true;
    } finally { this.inFlight = false; }
  }

  async submit(candidate: TextInput, authorized: () => boolean, after?: string): Promise<SubmitResult> {
    const input = textInputSchema.parse(candidate);
    if (!this.boundary || this.pending || this.inFlight || this.attempted.has(input.messageID)) throw Error("input blocked");
    const ready = this.ready;
    delete this.ready;
    this.inFlight = true;
    try {
      // An explicit model is valid for one idle history position. Recheck
      // the live catalog first, then read the session immediately before use.
      const [, ...files] = input.parts;
      const required = files.map(f => f.mime === "application/pdf" ? "pdf" as const : "image" as const);
      if (after !== undefined) {
        if (!this.models || !ready || ready.after !== after || !ready.offered.includes(input.model.modelID) ||
            !permittedModel(this.models.grant, input.model) ||
            (files.length && (!this.shareProgress || this.fileProvider !== this.models.provider)) ||
            !(await availableModels(this.models, required)).includes(input.model.modelID)) return false;
      } else if (files.length) {
        const grant = { providerID: input.model.providerID, ids: [input.model.modelID] };
        if (!this.fileProvider || !this.shareProgress ||
          !(await availableModels({ grant, provider: this.fileProvider }, required)).includes(input.model.modelID)) return false;
      }
      const current = await this.history();
      this.validate(current);
      if (this.creation && !this.boundary.observed.length && (current.messages.length || current.status !== "idle")) return false;
      if (isDesktopWait(current.status)) return current.status;
      // Neither a just-finished turn nor a new Desktop turn may inherit
      // an input that the bridge admitted for a different operation.
      if (this.observedTurn && (this.observedTurn.status !== current.status ||
          this.observedTurn.user !== current.messages.findLast(m => m.info.role === "user")?.info.id)) return false;
      if (after !== undefined && (current.modelPosition !== after || current.status !== "idle" || current.selection.agent !== input.agent ||
          this.fingerprint(current.messages) !== ready?.fingerprint)) return false;
      // Check both revision and capacity against the final SDK read.
      if (current.changed || !hasTurnSpace(current, input)) return false;
      if ((after === undefined && !matches(input, current.selection)) || current.status === "retry" || current.status === "compacting" ||
        conflicts(current.messages, input))
        throw Error("stale selection or duplicate");
      if (!authorized()) throw Error("expired authority");
      this.attempted.add(input.messageID);
      this.pending = inputProof(input, this.target.sessionID);
      try {
        await this.client.promptAsync({ path: { id: this.target.sessionID }, body: input, signal: AbortSignal.timeout(5000) });
      } catch { /* A timeout can follow successful admission. Only the next exact read can confirm. */ }
    } finally { this.inFlight = false; }
  }
}
