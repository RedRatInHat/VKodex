import { pilotFrame, pilotHello, pilotProtocol, type PilotFrame, type PilotRequest } from "./pilot.js";
import type { SubmitResult } from "./interaction.js";
import type { CreationMode, CreationResult, CreationTicket } from "./creation.js";
import { HistoryGap, boundarySchema, type InputProof, type RecoveryChecks, type SessionBoundary, type SessionSnapshot, type TextInput } from "./session.js";

type Command<T> = T extends PilotRequest ? Omit<T, "protocol" | "epoch" | "seq" | "until"> : never;
type Reply = Exclude<PilotFrame, { kind: "changed" }>;
type Pending = { seq: number; expected: Reply["kind"]; resolve: (reply: Reply) => void; reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout> };

// Trusted private IPC only. The client has no session-discovery, authentication
// or automatic retry logic. Its caller journals before dispatch, even for P0.
export class PilotClient {
  private seq = 0;
  private closed = false;
  private pending?: Pending;
  readonly epoch: string;
  readonly createSession?: (ticket: CreationTicket, mode: CreationMode) => Promise<CreationResult>;
  readonly connectedAt = Date.now();
  constructor(hello: unknown, private readonly post: (request: PilotRequest) => void,
    private readonly wake: () => void, private readonly timeout = 15_000,
    expectedParent = process.ppid, private readonly disconnect?: () => void) {
    const handshake = pilotHello.parse(hello);
    if (handshake.pid !== expectedParent) throw Error("unexpected pilot parent");
    this.epoch = handshake.epoch;
    if (handshake.createSession) this.createSession = this.requestCreation.bind(this);
  }

  receive(raw: unknown) {
    if (this.closed) return;
    const parsed = pilotFrame.safeParse(raw);
    if (!parsed.success) return this.close();
    const frame = parsed.data;
    if (frame.epoch !== this.epoch) return this.close();
    if (frame.kind === "changed") { this.wake(); return; }
    if (!this.pending || this.pending.seq !== frame.seq) return this.close();
    if (frame.kind === "history-gap") {
      const { timer, reject } = this.pending;
      clearTimeout(timer);
      delete this.pending;
      reject(new HistoryGap("history gap"));
      return this.close();
    }
    if (frame.kind !== this.pending.expected) return this.close();
    const { timer, resolve } = this.pending;
    clearTimeout(timer);
    delete this.pending;
    resolve(frame);
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.disconnect?.();
    if (this.pending) {
      clearTimeout(this.pending.timer);
      this.pending.reject(Error("pilot disconnected"));
      delete this.pending;
    }
  }

  private async call<T extends Reply["kind"]>(body: Command<PilotRequest>, expected: T) {
    if (this.closed || this.pending) throw Error("pilot unavailable");
    const seq = ++this.seq;
    const reply = await new Promise<Reply>((resolve, reject) => {
      const timer = setTimeout(() => this.close(), this.timeout);
      this.pending = { seq, expected, resolve, reject, timer };
      try { this.post({ ...body, protocol: pilotProtocol, epoch: this.epoch, seq, until: Date.now() + this.timeout }); }
      catch { this.close(); }
    });
    return reply as Extract<Reply, { kind: T }>;
  }

  async attach(saved?: SessionBoundary, uncertain?: InputProof, legacyTextCount?: number): Promise<SessionBoundary> {
    const reply = await this.call({ kind: "attach", saved, uncertain,
      ...(legacyTextCount !== undefined ? { legacyTextCount } : {}) }, "attached");
    return boundarySchema.parse(reply.boundary);
  }

  async read(checks?: RecoveryChecks, models = false): Promise<SessionSnapshot> {
    const { snapshot } = await this.call({ kind: "read", checks, ...(models ? { models: true } : {}) }, "snapshot");
    if (snapshot.confirmed.some(id => !checks?.some(c => c.input.messageID === id))) {
      this.close();
      throw Error("Unexpected receipt");
    }
    return snapshot;
  }

  async compact(after: string): Promise<boolean> {
    return (await this.call({ kind: "compact", after }, "compact-result")).attempted;
  }

  private async requestCreation(ticket: CreationTicket, mode: CreationMode): Promise<CreationResult> {
    const { result } = await this.call({ kind: "new-session", ticket, mode }, "new-session-result");
    if (mode === "check" && result.state !== "found") return { state: "unknown" };
    return result;
  }

  async submit(input: TextInput, after?: string): Promise<SubmitResult> {
    const result = await this.call({ kind: "submit", input, after }, "submit-result");
    if (!result.attempted) return result.waiting ?? false;
  }
}
