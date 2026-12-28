import { createHash, randomUUID } from "node:crypto";
import type { AppServerRpc } from "../codex/app-server-connection.js";
import {
  ActionRejectedError, UncertainActionError, type EditLastUserTurnRequest, type EditLastUserTurnResult,
  type LastTurnEditProof, type TaskRef,
} from "../core/codex-tasks.js";
import { validThreadId } from "./companion-profile.js";
import type { CheckControl } from "./companion-bindings.js";
import { isObject } from "./ipc-client.js";

const id = (value: unknown): value is string =>
  validThreadId(value) && value !== "00000000-0000-0000-0000-000000000000";
const digest = (text: string) => createHash("sha256").update(text).digest("hex");
const historyLimit = 20;

type Target = Pick<LastTurnEditProof, "threadId" | "sourceId" | "bindingId" | "expectedTurnId" | "expectedOperationId">;

function matches(reply: Record<string, unknown>, target: Target) {
  return reply.threadId === target.threadId && reply.sourceId === target.sourceId && reply.bindingId === target.bindingId
    && reply.expectedTurnId === target.expectedTurnId && reply.expectedOperationId === target.expectedOperationId;
}

function receipt(reply: Record<string, unknown>, proof: LastTurnEditProof, writing: boolean): EditLastUserTurnResult {
  if (!matches(reply, proof) || reply.generation !== proof.generation || reply.rollout !== proof.rollout
    || reply.operationId !== proof.operationId) throw new UncertainActionError();
  if (reply.state === "started" && id(reply.turnId) && reply.turnId !== proof.expectedTurnId)
    return { operationId: proof.operationId, turnId: reply.turnId };
  if (!writing && reply.state === "changed" && reply.turnId == null)
    return { operationId: proof.operationId, turnId: null };
  if (writing && reply.turnId == null && (reply.state === "changed" || reply.state === "queued" || reply.state === "unavailable"))
    throw new ActionRejectedError("Codex отклонил правку. Проверь последний запрос, очередь и подключение.");
  throw new UncertainActionError();
}

function verifyHistory(turns: unknown, proof: LastTurnEditProof, result: EditLastUserTurnResult): EditLastUserTurnResult | null {
  // A later native input can race a lost acknowledgement. Locate the exact
  // receipt on the paired owner's bounded page, never by matching text alone.
  if (!Array.isArray(turns) || turns.length > historyLimit) return null;
  const { operationId, expectedOperationId, expectedTurnId, inputDigest } = proof;
  const original = result.turnId === null;
  const targetId = result.turnId ?? expectedTurnId;
  const seen = new Set<string>();
  let atHead = false;
  let input: Record<string, unknown> | undefined;
  for (const [index, turn] of turns.entries()) {
    if (!isObject(turn) || !id(turn.id) || seen.has(turn.id) || !Array.isArray(turn.items)
      || (!original && turn.id === expectedTurnId)) return null;
    seen.add(turn.id);
    for (const item of turn.items) {
      if (!isObject(item)) return null;
      if (item.type !== "userMessage" && item.type !== "steeringUserMessage") continue;
      if (turn.id !== targetId) {
        if (item.clientId === operationId || item.clientId === expectedOperationId) return null;
        continue;
      }
      if (input || item.type !== "userMessage" || item.clientId !== (original ? expectedOperationId : operationId)) return null;
      input = item;
      atHead = index === 0;
    }
  }
  if (!input || !Array.isArray(input.content) || input.content.length !== 1) return null;
  const content: unknown = input.content[0];
  if (!isObject(content) || content.type !== "text" || typeof content.text !== "string" || !content.text.trim()) return null;
  const observed = digest(content.text);
  if (original) return atHead ? { ...result, unchanged: { turnId: expectedTurnId, inputDigest: observed } } : null;
  if (observed !== inputDigest) return null;
  return atHead ? result : { ...result, superseded: true };
}

/** Only the paired owner can replace an input. Never fall through to turn/start, Steer or another client. */
export class CompanionEdits {
  constructor(private readonly rpc: AppServerRpc, private readonly checkControl?: CheckControl) {}

  async replace(request: EditLastUserTurnRequest, text: string, current: () => void): Promise<EditLastUserTurnResult> {
    const { task, expectedOperationId, expectedTurnId, nativeEdit } = request;
    if (!nativeEdit || task.hostId !== "local" || !id(task.threadId) || !id(expectedOperationId)
      || !id(expectedTurnId) || request.operationId !== expectedOperationId || !request.text.trim()
      || request.inputFiles?.length || request.repeaterTransport || text.length > 96_000)
      throw new ActionRejectedError("Для замены нужен подтверждённый отдельный текстовый запрос VK.");
    const target = { sourceId: task.sourceId ?? "", threadId: task.threadId, bindingId: nativeEdit.bindingId,
      expectedOperationId, expectedTurnId };
    let wire: number | undefined;
    let snapshot;
    try {
      this.checkControl?.(target);
      snapshot = await this.rpc.request("edit/check", target, {
        onResponseEnvelope: () => { wire = this.rpc.currentInitializedSession?.()?.generation; },
      });
    } catch {
      throw new ActionRejectedError("Клиент Codex не подтвердил возможность правки. Изменение осталось только в VK.");
    }
    if (!matches(snapshot, target) || snapshot.turnId != null || snapshot.operationId != null)
      throw new ActionRejectedError("Не удалось подтвердить исходный запрос в Codex.");
    if (snapshot.state === "queued") throw new ActionRejectedError("В чате есть очередь. Правка осталась только в VK.");
    if (snapshot.state !== "active" && snapshot.state !== "idle" || !id(snapshot.generation) || !id(snapshot.rollout))
      throw new ActionRejectedError("Запрос изменился, получил уточнение или больше недоступен. Правка осталась только в VK.");
    const operationId = randomUUID();
    const command = { target, generation: snapshot.generation, rollout: snapshot.rollout, operationId };
    const proof = { ...target, generation: command.generation, rollout: command.rollout, operationId, inputDigest: digest(text) };
    const check = await request.beforeSend?.();
    if (wire === undefined || wire !== this.rpc.currentInitializedSession?.()?.generation)
      throw new ActionRejectedError("Соединение Codex изменилось. Правка не отправлена.");
    let reserved = false;
    let result;
    try {
      result = await this.rpc.request("edit/replace", { ...command, text }, {
        expectedGeneration: wire, timeoutMs: 32_000, mutating: true,
        assertBeforeWrite: () => {
          current();
          check?.();
          this.checkControl?.(target);
          nativeEdit.reserve(proof);
          reserved = true;
        },
      });
    } catch (error) {
      if (reserved) throw new UncertainActionError();
      if (error instanceof ActionRejectedError) throw error;
      throw new ActionRejectedError("Не удалось подготовить правку. Запрос не отправлен.");
    }
    if (!reserved) throw new UncertainActionError();
    return receipt(result, proof, true);
  }

  async read(task: TaskRef, proof: LastTurnEditProof): Promise<EditLastUserTurnResult | null> {
    if (task.hostId !== "local" || proof.threadId !== task.threadId || proof.sourceId !== (task.sourceId ?? "")
      || ![proof.operationId, proof.generation, proof.rollout, proof.threadId, proof.expectedOperationId, proof.expectedTurnId].every(id)
      || proof.expectedOperationId === proof.operationId || !/^[a-f0-9]{64}$/u.test(proof.inputDigest)) return null;
    const { sourceId, threadId, bindingId, expectedTurnId, expectedOperationId, generation, rollout, inputDigest, operationId } = proof;
    const target = { threadId, bindingId, sourceId, expectedTurnId, expectedOperationId };
    let wire: number | undefined;
    try {
      this.checkControl?.(target);
      const reply = await this.rpc.request("edit/result", { target, generation, rollout, operationId, inputDigest }, {
        timeoutMs: 4_000, onResponseEnvelope: () => { wire = this.rpc.currentInitializedSession?.()?.generation; },
      });
      const result = receipt(reply, proof, false);
      if (wire === undefined || this.rpc.currentInitializedSession?.()?.generation !== wire) return null;
      const page = await this.rpc.request("thread/turns/list", {
        threadId, limit: historyLimit, sortDirection: "desc", itemsView: "full",
      }, { expectedGeneration: wire, timeoutMs: 5_000 });
      if (this.rpc.currentInitializedSession?.()?.generation !== wire) return null;
      this.checkControl?.(target);
      return verifyHistory(page.data, proof, result);
    } catch { return null; }
  }
}
