import { AppServerRejectedError, AppServerUnavailableError, type AppServerRpc } from "../codex/app-server-connection.js";
import {
  ActionRejectedError, UncertainActionError, type GoalResumeGuard, type GoalResumeProof,
  type GoalResumeResult, type NativeGoalActivation, type TaskGoal, type TaskRef,
} from "../core/codex-tasks.js";
import { goalUuid, isGoalResumeProof, sameGoalProof } from "../core/goal-resume.js";
import { parseTaskGoal } from "../core/task-goals.js";
import type { CheckControl } from "./companion-bindings.js";

const refusals = new Map([
  ["declined", "Codex отклонил запуск. Обнови /goal."],
  ["busy", "В этой задаче уже выполняется ход. Новый ход не запущен."],
  ["stale", "Цель изменилась. Обнови /goal."],
  ["disabled", "Возобновление цели в этом клиенте выключено."],
  ["unavailable", "Клиент недоступен или ожидает подтверждения. Проверь /status."],
  ["previousPending", "Предыдущий запуск ещё проверяется. Дождись результата."],
  ["notResumable", "Сейчас возобновить эту цель нельзя. Обнови /goal."],
  ["exhausted", "Бюджет цели исчерпан."],
  ["deferred", "Автопродолжение отложено в Codex. Проверь цель в приложении."],
]);

function matches(task: TaskRef, proof: GoalResumeProof): boolean {
  return task.hostId === "local" && proof.sourceId === (task.sourceId ?? "") && proof.threadId === task.threadId;
}

function replyProof(reply: Record<string, unknown>): unknown {
  const { bindingId, sourceId, threadId, generation, goalId, revision } = reply;
  return { bindingId, sourceId, threadId, generation, goalId, revision };
}

function result(reply: Record<string, unknown>, operationId: string, proof: GoalResumeProof,
  writing: boolean): GoalResumeResult {
  const received = replyProof(reply);
  if (reply.operationId !== operationId || !isGoalResumeProof(received)
    || !sameGoalProof(proof, received) || reply.goal != null) throw new UncertainActionError();
  if (reply.state === "started" && typeof reply.turnId === "string" && /^[a-zA-Z0-9_-]{1,128}$/u.test(reply.turnId))
    return { state: "started", turnId: reply.turnId };
  if (reply.turnId != null) throw new UncertainActionError();
  if (reply.state === "declined" || reply.state === "pending" || reply.state === "unknown") return { state: reply.state };
  const reason = typeof reply.state === "string" && refusals.get(reply.state);
  if (writing && reason) throw new ActionRejectedError(reason);
  throw new UncertainActionError();
}

/** One Companion link, one observed generation. No launcher, task resume or generic goal writer. */
export class CompanionGoals {
  private session?: { generation: string; wire: number };

  constructor(private readonly rpc: AppServerRpc, readonly enabled: boolean, private readonly checkControl?: CheckControl) {}

  async snapshot(task: TaskRef, bindingId: string): Promise<TaskGoal | null> {
    if (!this.enabled || task.hostId !== "local") throw new ActionRejectedError("Возобновление через Companion выключено.");
    const scope = { sourceId: task.sourceId ?? "", threadId: task.threadId, bindingId };
    let wire: number | undefined;
    try {
      this.checkControl?.(scope);
      const reply = await this.rpc.request("goal/snapshot", scope, {
        onResponseEnvelope: () => { wire = this.rpc.currentInitializedSession?.()?.generation; },
      });
      this.checkControl?.(scope);
      if (wire === undefined || this.rpc.currentInitializedSession?.()?.generation !== wire ||
        reply.bindingId !== bindingId || reply.threadId !== task.threadId || reply.sourceId !== scope.sourceId ||
        !goalUuid(reply.generation) || reply.operationId != null || reply.turnId != null) throw new Error();
      if (reply.state === "absent" && reply.goal == null && reply.goalId == null && reply.revision == null) return null;
      const proof = replyProof(reply);
      const goal = parseTaskGoal(reply.goal, task.threadId);
      if (reply.state !== "ready" || !goal || !isGoalResumeProof(proof)) throw new Error();
      this.session = { generation: proof.generation, wire };
      return { ...goal, resumeProof: proof };
    } catch {
      throw new ActionRejectedError("Текущий клиент не подтвердил состояние цели. Проверь подключение и версию Companion.");
    }
  }

  async activate(task: TaskRef, operationId: string, guard: GoalResumeGuard): Promise<NativeGoalActivation> {
    const { proof } = guard;
    const session = this.session;
    if (!this.enabled || !session || !goalUuid(operationId) || !isGoalResumeProof(proof)
      || !matches(task, proof) || session.generation !== proof.generation
      || session.wire !== this.rpc.currentInitializedSession?.()?.generation)
      throw new ActionRejectedError("Подключение задачи изменилось. Обнови /goal.");
    let reply;
    this.checkControl?.(proof);
    try {
      reply = await this.rpc.request("goal/resume", { ...proof, operationId }, {
        mutating: true, expectedGeneration: session.wire, assertBeforeWrite: () => {
          this.checkControl?.(proof);
          guard.assertCurrent();
        },
      });
    } catch (error) {
      // The transport only raises Unavailable for a mutation before dispatch.
      // The private protocol uses -32600 for an explicit pre-admission refusal.
      if (error instanceof ActionRejectedError) throw error;
      if (error instanceof AppServerUnavailableError || error instanceof AppServerRejectedError && error.code === -32600)
        throw new ActionRejectedError("Запуск отклонён до передачи цели. Обнови /goal.");
      throw new UncertainActionError();
    }
    const outcome = result(reply, operationId, proof, true);
    if (outcome.state === "declined") throw new ActionRejectedError(refusals.get("declined")!);
    if (outcome.state !== "started") throw new UncertainActionError();
    return { goal: null, proof, receipt: { mode: "started", turnId: outcome.turnId } };
  }

  async read(task: TaskRef, operationId: string, proof: GoalResumeProof): Promise<GoalResumeResult> {
    // Reconnect is permitted for readback, retaining the ORIGINAL generation.
    if (!goalUuid(operationId) || !isGoalResumeProof(proof) || !matches(task, proof)) return { state: "unknown" };
    this.checkControl?.(proof);
    const reply = await this.rpc.request("goal/result", { ...proof, operationId }, { timeoutMs: 3_000 });
    this.checkControl?.(proof);
    return result(reply, operationId, proof, false);
  }
}
