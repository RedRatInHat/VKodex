import { createHash } from "node:crypto";

export interface CodexQuestion {
  readonly id: string;
  readonly title: string;
  readonly options: readonly { readonly label: string; readonly description?: string }[];
  readonly secret: boolean;
}

export interface CodexQuestions {
  readonly key: string;
  readonly fingerprint: string;
  readonly kind: "blocking" | "async";
  readonly turnId: string;
  readonly requestId?: string | number;
  readonly questions: readonly CodexQuestion[];
}

type Item = Record<string, unknown>;
const isObject = (value: unknown): value is Item => !!value && typeof value === "object" && !Array.isArray(value);

const OPEN = "<send_user_message_question_reply>";
const CLOSE = "</send_user_message_question_reply>";
export interface AsyncQuestionAnswer { readonly questionItemId: string; readonly question: string; readonly answer: string }

/** Exact wire format used by the installed Codex client, not a prompt wrapper. */
export function asyncQuestionReply(answers: readonly AsyncQuestionAnswer[]): string {
  return `${OPEN}\n${JSON.stringify(answers)}\n${CLOSE}`;
}

export function parseAsyncQuestionReply(input: unknown): AsyncQuestionAnswer[] {
  if (!Array.isArray(input) || input.length !== 1 || !isObject(input[0]) || input[0].type !== "text" || typeof input[0].text !== "string") return [];
  const text = input[0].text.trim();
  if (!text.startsWith(OPEN) || !text.endsWith(CLOSE)) return [];
  try {
    const parsed: unknown = JSON.parse(text.slice(OPEN.length, -CLOSE.length));
    const rows = Array.isArray(parsed) ? parsed : [parsed];
    return rows.length > 0 && rows.every(row => isObject(row) && typeof row.questionItemId === "string" && typeof row.question === "string" && typeof row.answer === "string")
      ? rows as AsyncQuestionAnswer[] : [];
  } catch { return []; }
}

export function questionGroup(value: Omit<CodexQuestions, "fingerprint">): CodexQuestions {
  return { ...value, fingerprint: createHash("sha256").update(JSON.stringify(value)).digest("hex") };
}

/** Preserve Codex's original question indices, even after a partial answer in another client. */
export function pendingAsyncQuestions(turnId: string, items: readonly Item[]): CodexQuestions[] {
  const result: CodexQuestions[] = [];
  const answered = new Set(items.flatMap(item => item.type === "userMessage" ? parseAsyncQuestionReply(item.content)
    : item.type === "steeringUserMessage" && item.status === "accepted" ? parseAsyncQuestionReply(item.input) : []).map(answer => answer.questionItemId));
  for (const item of items) {
    if (item.type !== "agentMessage" || item.delivery !== "async" || typeof item.id !== "string" || !item.id || !Array.isArray(item.questions)) continue;
    const questions: CodexQuestion[] = [];
    for (const [index, q] of item.questions.entries()) {
      if (!isObject(q) || q.isSecret === true || typeof q.title !== "string" || !q.title.trim()) continue;
      const id = JSON.stringify(["request_user_input_async", item.id, index]);
      if (answered.has(id)) continue;
      questions.push({ id, title: q.title, secret: false,
        options: (Array.isArray(q.options) ? q.options : []).filter((o): o is string => typeof o === "string").map(label => ({ label })) });
    }
    if (questions.length) result.push(questionGroup({ kind: "async", key: JSON.stringify(["async", turnId, item.id]), turnId, questions }));
  }
  return result;
}
