import { pendingAsyncQuestions, questionGroup, type CodexQuestion, type CodexQuestions } from "../core/codex-questions.js";
import { isObject, type IpcObject } from "./ipc-client.js";
import { activeTurnsFromState } from "./projector.js";

export type { CodexQuestion, CodexQuestions } from "../core/codex-questions.js";
export { asyncQuestionReply, parseAsyncQuestionReply, type AsyncQuestionAnswer } from "../core/codex-questions.js";

/** Only live questions. Historical tool calls and approvals are never actionable. */
export function pendingCodexQuestions(state: IpcObject): CodexQuestions[] {
  const result: CodexQuestions[] = [];
  for (const request of (Array.isArray(state.requests) ? state.requests : []).filter(isObject)) {
    if (request.method !== "item/tool/requestUserInput" || request.completed === true || !isObject(request.params)) continue;
    const p = request.params;
    if ((typeof request.id !== "string" && typeof request.id !== "number") || typeof p.turnId !== "string" || !Array.isArray(p.questions) || !p.questions.length) continue;
    const questions: CodexQuestion[] = [];
    for (const q of p.questions) {
      if (!isObject(q) || typeof q.id !== "string" || typeof q.question !== "string") continue;
      questions.push({ id: q.id, title: q.question, secret: q.isSecret === true,
        options: (Array.isArray(q.options) ? q.options : []).filter(isObject).filter(o => typeof o.label === "string")
          .map(o => ({ label: String(o.label), ...(typeof o.description === "string" ? { description: o.description } : {}) })) });
    }
    if (questions.length !== p.questions.length || new Set(questions.map(q => q.id)).size !== questions.length) continue;
    result.push(questionGroup({ kind: "blocking", key: JSON.stringify(["blocking", p.turnId, request.id]), turnId: p.turnId, requestId: request.id, questions }));
  }
  for (const turn of activeTurnsFromState(state)) {
    const items = (turn.items as unknown[]).filter(isObject);
    result.push(...pendingAsyncQuestions(String(turn.turnId), items));
  }
  return result;
}
