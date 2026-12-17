import { createHash, randomBytes } from "node:crypto";
import path from "node:path";
import { z } from "zod";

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
  messages(options: Query & { query: { limit: number } }): Promise<Result>;
  promptAsync(options: Query & { body: TextInput }): Promise<Result>;
}

const model = z.object({ providerID: z.string().min(1), modelID: z.string().min(1), variant: z.string().optional() });
const context = z.object({ agent: z.string().min(1), model });
export const textInputSchema = z.object({
  messageID: z.string().regex(/^msg_[a-f0-9]{12}[a-zA-Z0-9]{14}$/),
  agent: context.shape.agent, model: model.omit({ variant: true }).strict(),
  parts: z.tuple([z.object({ type: z.literal("text"), text: z.string().min(1).max(8192),
    id: z.string().regex(/^prt_[a-f0-9]{12}[a-zA-Z0-9]{14}$/) }).strict()]),
}).strict();
export type TextInput = z.infer<typeof textInputSchema>;
export type Selection = z.infer<typeof context>;
export type DesktopWitness = {
  prompt: string; answer: string; selection: Selection;
  /** Only for a pre-approved short session, in the order shown before the control pair. */
  prefixIds?: readonly string[] | undefined;
};
const scope = z.object({ id: z.string(), projectID: z.string(), directory: z.string(), version: z.string(),
  parentID: z.never().optional(), revert: z.never().optional(),
  time: z.object({ archived: z.never().optional(), compacting: z.never().optional() }).optional() });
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
type Message = z.infer<typeof message>;
export class HistoryGap extends Error {
  override readonly name = "HistoryGap";
}

const limit = 128;
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const sameDirectory = (a: string, b: string) => path.isAbsolute(a) && path.isAbsolute(b) && path.relative(a, b) === "";

function data(result: Result): unknown {
  if (result.error !== undefined || (result.response && result.response.status !== 200)) throw Error("unavailable");
  return result.data;
}

// V1 sorts equal timestamps by ID. A caller-provided ID is a correlation
// key, never authority to replay an uncertain call.
let lastPrefix = 0;
function identifier(prefix: "msg_" | "prt_"): string {
  lastPrefix = Math.max(Date.now() * 4096 + 1, lastPrefix + 1);
  const time = lastPrefix.toString(16).slice(-12).padStart(12, "0");
  const suffix = randomBytes(14).reduce((acc, b) => acc + "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz"[b % 62], "");
  return prefix + time + suffix;
}

export function prepareText(text: string, selection: Selection): TextInput {
  return textInputSchema.parse({ messageID: identifier("msg_"), agent: selection.agent, model: selection.model,
    parts: [{ type: "text", id: identifier("prt_"), text }] });
}

function matches(input: TextInput, selection: Selection): boolean {
  return input.agent === selection.agent && !selection.model.variant &&
    input.model.modelID === selection.model.modelID && input.model.providerID === selection.model.providerID;
}

function admission(messages: Message[], input: TextInput): "confirmed" | "unknown" {
  const part = input.parts[0];
  const entry = messages.find(m => m.info.id === input.messageID);
  if (messages.some(m => m !== entry && m.parts.some(p => p.id === part.id))) throw new HistoryGap("part conflict");
  if (!entry) return "unknown";
  if (entry.info.role !== "user" || !matches(input, context.parse(entry.info))) throw new HistoryGap("input conflict");
  if (!entry.parts.length) return "unknown";
  const [p] = entry.parts;
  if (entry.parts.length !== 1 || !p || p.type !== "text" || p.ignored || p.synthetic || p.id !== part.id ||
    p.text !== part.text) throw new HistoryGap("content conflict");
  return "confirmed";
}

function finalText(m: Message) {
  const { info, parts } = m;
  if (info.role !== "assistant" || info.error || info.summary || !info.time?.completed ||
    info.finish !== "stop" || parts.some(p => p.type === "tool")) return null;
  const visible = parts.filter(p => p.type === "text" && !p.synthetic && !p.ignored);
  if (!visible.length || visible.some(p => !p.time?.end || p.text === undefined)) return null;
  const text = visible.map(p => p.text).join("");
  if (!text.trim()) return null;
  return { id: info.id, ...(info.parentID ? { parentID: info.parentID } : {}), text };
}

const hash = z.string().regex(/^[a-f0-9]{64}$/);
export const boundarySchema = z.object({
  ids: z.array(z.string().startsWith("msg_")).min(1).max(limit),
  fingerprint: hash,
  observed: z.array(z.object({ id: z.string().startsWith("msg_"), settled: hash.optional() }).strict()).max(limit),
}).strict();
export type SessionBoundary = z.infer<typeof boundarySchema>;
export const recoveryChecks = z.array(z.object({ input: textInputSchema, abandoned: z.boolean() }).strict()).max(limit);
export type RecoveryChecks = z.infer<typeof recoveryChecks>;
const messageID = z.string().startsWith("msg_").max(128);
export const snapshotSchema = z.object({
  checkpoint: boundarySchema,
  confirmed: z.array(messageID).max(limit),
  status: z.enum(["busy", "idle", "retry"]),
  selection: context.strict(),
  admission: z.enum(["none", "confirmed", "unknown"]),
  finals: z.array(z.object({ id: messageID, parentID: messageID.optional(), text: z.string().min(1) }).strict()).max(limit),
  outcomes: z.array(z.object({ id: messageID, state: z.enum(["aborted", "failed", "no_text", "unresolved"]) }).strict()).max(limit),
  unresolved: z.number().int().nonnegative(),
  count: z.number().int().positive().max(limit),
}).strict().refine(s => {
  const seen = new Map(s.checkpoint.observed.map(item => [item.id, item.settled]));
  const ids = [...s.checkpoint.ids, ...s.checkpoint.observed.map(item => item.id)];
  const facts = [...s.confirmed, ...s.finals.map(m => m.id), ...s.outcomes.map(m => m.id)];
  return ids.length === s.count && new Set(ids).size === ids.length && new Set(facts).size === facts.length &&
    s.confirmed.every(id => seen.get(id)) && s.finals.every(m => seen.get(m.id) && !!m.text.trim()) &&
    s.outcomes.every(m => seen.has(m.id)) && s.unresolved === s.outcomes.filter(m => m.state === "unresolved").length;
});
export type SessionSnapshot = z.infer<typeof snapshotSchema>;

// One small, existing V1 session. The caller serializes requests and owns
// persistence. A snapshot may repeat finals; their IDs are stable outbox keys.
export class OpenCodeSession {
  private boundary?: SessionBoundary;
  private pending?: TextInput;
  private readonly attempted = new Set<string>();
  private inFlight = false;
  constructor(private readonly client: SessionClient, private readonly target: SessionTarget,
    private readonly witness?: DesktopWitness) {}

  private async history() {
    const { sessionID, projectID, version, directory } = this.target;
    const signal = AbortSignal.timeout(5000);
    const query = { path: { id: sessionID }, signal };
    const actual = scope.parse(data(await this.client.get(query)));
    if (actual.id !== sessionID || actual.projectID !== projectID || actual.version !== version ||
      !sameDirectory(actual.directory, directory)) throw Error("scope mismatch");
    const result = await this.client.messages({ ...query, query: { limit: limit + 1 } });
    const values = data(result);
    if (!Array.isArray(values) || values.length > limit || result.response?.headers?.has("x-next-cursor") ||
      Buffer.byteLength(JSON.stringify(values)) > 2_000_000) throw new HistoryGap("history gap");
    const messages = z.array(message).parse(values);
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
    const status = states[sessionID] === undefined ? "idle" as const :
      z.object({ type: z.enum(["busy", "idle", "retry"]) }).parse(states[sessionID]).type;
    const latest = messages.findLast(m => m.info.role === "user");
    if (!latest) throw new HistoryGap("history gap");
    const selection = context.parse(latest.info);
    if (this.witness) {
      const prefix = this.witness.prefixIds ?? [];
      if (prefix.some((id, i) => messages[i]?.info.id !== id)) throw new HistoryGap("witness prefix mismatch");
      const [start, end] = messages.slice(prefix.length, prefix.length + 2);
      const part = start?.parts[0];
      const answer = end && finalText(end);
      if (!start || start.info.role !== "user" || start.parts.length !== 1 || !part || part.type !== "text" ||
        part.synthetic || part.ignored || part.text !== this.witness.prompt ||
        !answer || answer.text !== this.witness.answer || answer.parentID !== start.info.id ||
        digest(context.parse(start.info)) !== digest(context.parse(this.witness.selection)) ||
        digest(selection) !== digest(context.parse(this.witness.selection))) throw new HistoryGap("witness mismatch");
    }
    return { messages, selection, status };
  }

  async attach(saved?: SessionBoundary, uncertain?: TextInput): Promise<SessionBoundary> {
    if (this.boundary) throw Error("already attached");
    const expected = this.witness ? (this.witness.prefixIds?.length ?? 0) + 2 : undefined;
    if (saved) {
      const base = boundarySchema.parse(saved);
      if (expected !== undefined && base.ids.length !== expected) throw new HistoryGap("witness boundary mismatch");
      const { messages } = await this.history();
      this.validate(messages, base);
      if (uncertain) {
        const input = textInputSchema.parse(uncertain);
        if (messages.slice(0, base.ids.length).some(m => m.info.id === input.messageID ||
          m.parts.some(p => p.id === input.parts[0].id))) throw new HistoryGap("pre-existing input conflict");
        this.pending = input;
        this.attempted.add(input.messageID);
      }
      this.boundary = base;
    } else {
      if (uncertain) throw Error("missing boundary");
      const a = await this.history();
      const b = await this.history();
      if ((expected !== undefined && b.messages.length !== expected) || a.status !== "idle" || b.status !== "idle" ||
        digest(a.messages) !== digest(b.messages) ||
        b.messages.some(m => m.info.role === "assistant" && !m.info.time?.completed)) throw Error("unstable baseline");
      this.boundary = { ids: b.messages.map(m => m.info.id), fingerprint: this.fingerprint(b.messages), observed: [] };
    }
    return structuredClone(this.boundary);
  }

  private fingerprint(messages: Message[]) {
    const { sessionID, directory, projectID, version } = this.target;
    return digest([sessionID, path.normalize(directory), projectID, version, messages]);
  }

  private validate(messages: Message[], base = this.boundary) {
    if (!base || !base.ids.length || this.fingerprint(messages.slice(0, base.ids.length)) !== base.fingerprint ||
      base.ids.some((id, i) => messages[i]?.info.id !== id)) throw new HistoryGap("history gap");
    const fresh = messages.slice(base.ids.length);
    for (const [i, entry] of base.observed.entries()) {
      const item = fresh[i];
      if (item?.info.id !== entry.id || (entry.settled && digest(item) !== entry.settled)) throw new HistoryGap("history gap");
    }
    return fresh;
  }

  async read(checks: RecoveryChecks = []): Promise<SessionSnapshot> {
    if (!this.boundary) throw Error("missing boundary");
    const a = await this.history();
    const first = this.validate(a.messages);
    const b = await this.history();
    const fresh = this.validate(b.messages);
    if (first.some((m, i) => fresh[i]?.info.id !== m.info.id)) throw new HistoryGap("history gap");
    const observed = fresh.map((m, i) => this.boundary?.observed[i] ?? { id: m.info.id });
    const settled = new Map(observed.map(entry => [entry.id, entry]));
    const finals: SessionSnapshot["finals"] = [];
    const outcomes: SessionSnapshot["outcomes"] = [];
    let unresolved = 0;
    for (const [i, m] of fresh.entries()) {
      const { info, parts } = m;
      if (info.role !== "assistant" || info.summary) continue;
      const item = finalText(m);
      const stable = first[i] !== undefined && digest(first[i]) === digest(m);
      if (item && stable) {
        finals.push(item);
        settled.set(item.id, { id: item.id, settled: digest(m) });
      } else if (stable && info.error) {
        outcomes.push({ id: info.id, state: info.error });
      } else if (stable && b.status === "idle" && info.time?.completed && info.finish === "stop" &&
        !parts.some(p => p.type === "tool" || (p.type === "text" && !p.ignored && !p.synthetic))) {
        outcomes.push({ id: info.id, state: "no_text" });
      } else if ((info.time?.completed || b.status === "idle") && info.finish !== "tool-calls") {
        outcomes.push({ id: info.id, state: "unresolved" });
        unresolved++;
      }
    }
    // Reconcile even after losing the entire client, without forwarding
    // manual Desktop input to the bridge. A released ID can still appear later.
    const confirmed: string[] = [];
    for (const { input, abandoned } of recoveryChecks.parse(checks)) {
      if (this.boundary.ids.includes(input.messageID)) throw new HistoryGap("pre-existing input conflict");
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
    this.boundary.observed = Array.from(settled.values());
    return { checkpoint: structuredClone(this.boundary), status: b.status, selection: b.selection, confirmed,
      count: b.messages.length, admission: proof, finals, outcomes, unresolved };
  }

  async submit(candidate: TextInput, authorized: () => boolean): Promise<void> {
    const input = textInputSchema.parse(candidate);
    if (!this.boundary || this.pending || this.inFlight || this.attempted.has(input.messageID)) throw Error("input blocked");
    this.inFlight = true;
    try {
      const current = await this.history();
      this.validate(current.messages);
      // Even a single-step reply needs space for a user and an assistant.
      if (current.messages.length + 2 > limit) throw new HistoryGap("pilot history capacity");
      if (!matches(input, current.selection) || current.status === "retry" ||
        current.messages.some(m => m.info.id === input.messageID || m.parts.some(p => p.id === input.parts[0].id)))
        throw Error("stale selection or duplicate");
      if (!authorized()) throw Error("expired authority");
      this.attempted.add(input.messageID);
      this.pending = input;
      try {
        await this.client.promptAsync({ path: { id: this.target.sessionID }, body: input, signal: AbortSignal.timeout(5000) });
      } catch { /* A timeout can follow successful admission. Only the next exact read can confirm. */ }
    } finally { this.inFlight = false; }
  }
}
