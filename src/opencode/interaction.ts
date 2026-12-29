import { z } from "zod";

export const desktopWait = z.enum(["question", "permission", "unverified"]);
export type DesktopWait = z.infer<typeof desktopWait>;
export function isDesktopWait(value: unknown): value is DesktopWait {
  return typeof value === "string" && Object.hasOwn(desktopWait.enum, value);
}
export type SubmitResult = void | false | DesktopWait;

const id = z.string().min(1).max(256);
const running = z.object({ type: z.literal("tool"), callID: id, tool: z.string().min(1),
  state: z.object({ status: z.literal("running"), input: z.unknown() }) });
const questionInput = z.object({ questions: z.array(z.object({
  question: z.string().trim().min(1), header: z.string(),
  options: z.array(z.object({ label: z.string(), description: z.string() })),
})).min(1) });

export type LiveTool = { messageID: string; parentID: string; callID: string; question: boolean };
const toolKey = (t: LiveTool) => JSON.stringify([t.parentID, t.messageID, t.callID]);

// The V1 plugin has no question reply API. Recognize the shape of the
// running call, without retaining the prompt, options or any tool input.
export function liveTool(raw: unknown, messageID: string, parentID: string): LiveTool | undefined {
  const tool = running.safeParse(raw);
  if (!tool.success) return;
  const { callID, state } = tool.data;
  return { messageID, parentID, callID, question: tool.data.tool === "question" && questionInput.safeParse(state.input).success };
}

const call = z.object({ messageID: id, callID: id });
const permission = z.discriminatedUnion("type", [
  z.object({ type: z.literal("permission.updated"), properties: call.extend({ id, sessionID: id }) }),
  z.object({ type: z.literal("permission.asked"), properties: z.object({ id, sessionID: id, tool: call }) }),
  z.object({ type: z.literal("permission.replied"), properties: z.object({
    sessionID: id, permissionID: id.optional(), requestID: id.optional(),
  }).refine(p => !!p.requestID !== !!p.permissionID) }),
]);
const notice = z.object({ event: permission });

// A permission event by itself is never proof of an active request. Keep
// only scoped correlations for one live Desktop loader. Replies fence late
// updates, including when the bridge is disconnected.
export class DesktopRequests {
  private readonly requests = new Map<string, z.infer<typeof call> | null>();
  private inherited?: ReadonlySet<string>;
  constructor(readonly sessionID: string) {}

  // A new loader cannot reconstruct permission events preceding its first
  // snapshot. A new relay on this same loader must not reset that boundary.
  attach(running: readonly LiveTool[]): void {
    this.inherited ??= new Set(running.map(toolKey));
  }

  event(raw: unknown): boolean {
    const parsed = notice.safeParse(raw);
    if (!parsed.success || parsed.data.event.properties.sessionID !== this.sessionID) return false;
    const { type, properties } = parsed.data.event;
    if (type === "permission.replied") {
      this.requests.set(properties.permissionID ?? properties.requestID!, null);
    } else {
      if (this.requests.has(properties.id)) return false;
      const { messageID, callID } = type === "permission.asked" ? properties.tool : properties;
      this.requests.set(properties.id, { messageID, callID });
    }
    if (this.requests.size > 256) this.requests.delete(this.requests.keys().next().value!);
    return true;
  }

  waiting(tools: LiveTool[]): DesktopWait | undefined {
    let question = false;
    let unverified = false;
    for (const tool of tools) {
      for (const request of this.requests.values()) {
        if (request?.messageID === tool.messageID && request.callID === tool.callID) return "permission";
      }
      question ||= tool.question;
      unverified ||= this.inherited?.has(toolKey(tool)) === true;
    }
    return question ? "question" : unverified ? "unverified" : undefined;
  }
}
