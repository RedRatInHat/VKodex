import type { PilotFrame, PilotRequest } from "./pilot.js";
import type { SessionBoundary, SessionSnapshot, TextInput } from "./session.js";

type Command<T> = T extends PilotRequest ? Omit<T, "epoch" | "seq" | "until"> : never;
type Reply = Exclude<PilotFrame, { kind: "changed" }>;
type Pending = { seq: number; expected: Reply["kind"]; resolve: (reply: Reply) => void; reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout> };

// Trusted private IPC only. The client has no session-discovery, authentication
// or automatic retry logic. Its caller journals before dispatch, even for P0.
export class PilotClient {
  private seq = 0;
  private closed = false;
  private pending?: Pending;
  constructor(readonly epoch: string, private readonly post: (request: PilotRequest) => void,
    private readonly wake: () => void, private readonly timeout = 15_000) {}

  receive(frame: PilotFrame) {
    if (this.closed) return;
    if (frame.epoch !== this.epoch) return this.close();
    if (frame.kind === "changed") { this.wake(); return; }
    if (!this.pending || this.pending.seq !== frame.seq || frame.kind !== this.pending.expected) return this.close();
    const { timer, resolve } = this.pending;
    clearTimeout(timer);
    delete this.pending;
    resolve(frame);
  }

  close() {
    this.closed = true;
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
      try { this.post({ ...body, epoch: this.epoch, seq, until: Date.now() + this.timeout }); }
      catch { this.close(); }
    });
    return reply as Extract<Reply, { kind: T }>;
  }

  async attach(saved?: SessionBoundary, uncertain?: TextInput): Promise<SessionBoundary> {
    const reply = await this.call({ kind: "attach", saved, uncertain }, "attached");
    return reply.boundary;
  }

  async read(): Promise<SessionSnapshot> {
    return (await this.call({ kind: "read" }, "snapshot")).snapshot;
  }

  async submit(input: TextInput): Promise<void> {
    await this.call({ kind: "submit", input }, "attempted");
  }
}
