import type { GoalResumeProof } from "./codex-tasks.js";

export const goalUuid = (value: unknown): value is string =>
  typeof value === "string" && /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u.test(value)
    && value !== "00000000-0000-0000-0000-000000000000";

export function isGoalResumeProof(input: unknown): input is GoalResumeProof {
  if (!input || typeof input !== "object" || Array.isArray(input)) return false;
  const p = input as Record<string, unknown>;
  return Object.keys(p).length === 6 && goalUuid(p.threadId) && goalUuid(p.generation) && goalUuid(p.goalId)
    && typeof p.bindingId === "string" && /^[a-zA-Z0-9_-]{1,128}$/u.test(p.bindingId)
    && typeof p.sourceId === "string" && /^(?:[0-9a-f]{24})?$/u.test(p.sourceId)
    && typeof p.revision === "string" && /^[0-9a-f]{32}$/u.test(p.revision);
}

export function sameGoalProof(a?: GoalResumeProof, b?: GoalResumeProof): boolean {
  return a === undefined || b === undefined ? a === b :
    a.bindingId === b.bindingId && a.threadId === b.threadId && a.sourceId === b.sourceId
    && a.generation === b.generation && a.goalId === b.goalId && a.revision === b.revision;
}
