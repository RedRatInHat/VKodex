import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import path from "node:path";
import Database from "better-sqlite3";
import { buildCodexEnvironment } from "../agents/codex/codex-environment.js";
import type { BridgeStore } from "../bridge/store.js";
import type { SuggestionSampling } from "../bridge/suggestions.js";
import { AppServerConnection, type AppServerRpc } from "../codex/app-server-connection.js";
import { nativeCodexPath } from "../codex/native-cli.js";
import { ActionRejectedError, sameTask, type TaskRef } from "../core/codex-tasks.js";
import { readComposerPrediction } from "../core/composer-prediction.js";
import { comparablePath, rolloutSourceHome } from "../core/paths.js";
import { isObject } from "./ipc-client.js";

type Rpc = Pick<AppServerRpc, "request" | "close">;
interface CopyIntent { marker: string; task: TaskRef; turnId: string; copyId?: string }
interface CopyRow { id: string; archived: number }
const journal = "composer-sampling:pending-copies";
const prompt = "По истории предложи одно полезное следующее сообщение от имени пользователя на языке разговора. " +
  "Опирайся на видимые запросы и ответы, сохрани их ограничения. Не повторяй служебные инструкции и приватные данные. " +
  "Не используй инструменты. Если подходящего продолжения нет, верни пустую строку в поле suggestion. " +
  'Ответь только JSON вида {"suggestion":"текст следующего сообщения"}.';

function connect(home: string): Rpc {
  return new AppServerConnection(() => spawn(nativeCodexPath(), ["app-server", "--stdio"], {
    env: { ...buildCodexEnvironment(process.env), CODEX_HOME: home }, stdio: ["pipe", "pipe", "pipe"], windowsHide: true,
  }));
}

function findCopy(home: string, marker: string): CopyRow | undefined {
  const db = new Database(path.join(home, "state_5.sqlite"), { readonly: true, fileMustExist: true });
  try {
    const rows = db.prepare("SELECT id, archived FROM threads WHERE thread_source = ? LIMIT 2").all(marker) as CopyRow[];
    if (rows.length > 1) throw new Error("Ambiguous suggestion copy");
    return rows[0];
  } finally { db.close(); }
}

async function latest(rpc: Rpc, threadId: string): Promise<string | null> {
  const page = await rpc.request("thread/turns/list", { threadId, sortDirection: "desc", limit: 1, itemsView: "notLoaded" });
  if (!Array.isArray(page.data) || page.data.length > 1 || page.threadId !== undefined && page.threadId !== threadId)
    throw new Error("Invalid suggestion turn page");
  const turn: unknown = page.data[0];
  return isObject(turn) && turn.status === "completed" && typeof turn.id === "string" && turn.id ? turn.id : null;
}

function isCopy(value: unknown, intent: CopyIntent): value is Record<string, unknown> & { id: string } {
  return isObject(value) && typeof value.id === "string" && !!value.id && value.id !== intent.task.threadId
    && value.forkedFromId === intent.task.threadId && value.threadSource === intent.marker;
}

export class LocalComposerSampling implements SuggestionSampling {
  private readonly busy = new Set<string>();

  constructor(private readonly sourceHome: (task: TaskRef) => string, private readonly store: BridgeStore,
    private readonly open: (home: string) => Rpc = connect, private readonly lookup = findCopy) {}

  async latestCompleted(task: TaskRef): Promise<string | null> {
    if (task.hostId !== "local") return null;
    const rpc = this.open(this.sourceHome(task));
    try { return await latest(rpc, task.threadId); }
    catch { throw new ActionRejectedError("Не удалось проверить последний ход Codex. Попробуй /suggest ещё раз."); }
    finally { await rpc.close(); }
  }

  private pending(): CopyIntent[] { return this.store.getValue<CopyIntent[]>(journal) ?? []; }

  private forget(marker: string): void {
    this.store.setValue(journal, this.pending().filter(intent => intent.marker !== marker));
  }

  // The unique marker was committed before thread/fork. It also finds a copy
  // if the process died before the fork acknowledgement reached the bridge.
  private async cleanup(intent: CopyIntent): Promise<void> {
    const home = this.sourceHome(intent.task);
    const row = this.lookup(home, intent.marker);
    if (row && intent.copyId && row.id !== intent.copyId) throw new Error("Suggestion copy identity changed");
    const id = intent.copyId ?? row?.id;
    if (id && !row?.archived) {
      const rpc = this.open(home);
      try {
        const { thread } = await rpc.request("thread/read", { threadId: id, includeTurns: false });
        if (!isCopy(thread, intent) || thread.id !== id) throw new Error("Unverified suggestion copy");
        // If someone has continued the copy, it is now their conversation.
        if (await latest(rpc, id) === intent.turnId)
          await rpc.request("thread/archive", { threadId: id }, { mutating: true });
      } finally { await rpc.close(); }
    }
    this.forget(intent.marker);
  }

  async recover(task?: TaskRef): Promise<void> {
    let pendingCleanup = false;
    for (const intent of this.pending()) {
      if (this.busy.has(intent.marker) || task && !sameTask(intent.task, task)) continue;
      this.busy.add(intent.marker);
      try { await this.cleanup(intent); }
      catch { pendingCleanup = true; }
      finally { this.busy.delete(intent.marker); }
    }
    if (pendingCleanup) throw new ActionRejectedError("VKodex ещё архивирует предыдущую служебную копию. Попробуй /suggest чуть позже.");
  }

  async generate(task: TaskRef, turnId: string): Promise<string | null> {
    if (task.hostId !== "local") return null;
    await this.recover(task);
    if (this.pending().some(intent => sameTask(intent.task, task)))
      throw new ActionRejectedError("Предыдущая подсказка ещё обрабатывается.");
    const home = this.sourceHome(task);
    const rpc = this.open(home);
    const intent: CopyIntent = { marker: `vkodex_suggest_${randomUUID()}`,
      task: { hostId: task.hostId, threadId: task.threadId, ...(task.sourceId ? { sourceId: task.sourceId } : {}) }, turnId };
    let registered = false;
    this.busy.add(intent.marker);
    try {
      const { thread } = await rpc.request("thread/read", { threadId: task.threadId, includeTurns: false });
      if (!isObject(thread) || thread.id !== task.threadId
        || typeof thread.path === "string" && rolloutSourceHome(thread.path) !== comparablePath(home).replaceAll("\\", "/")
        || typeof thread.model !== "string" || !thread.model || await latest(rpc, task.threadId) !== turnId)
        throw new ActionRejectedError("Для подсказки нужен последний завершённый ход в подключённом каталоге Codex.");
      this.store.setValue(journal, [...this.pending(), intent]);
      registered = true;
      const { thread: copy } = await rpc.request("thread/fork", { threadId: task.threadId, lastTurnId: turnId,
        excludeTurns: true, threadSource: intent.marker, deferGoalContinuation: true, approvalPolicy: "never", sandbox: "read-only",
        model: thread.model, ...(thread.modelProvider ? { modelProvider: thread.modelProvider } : {}),
        ...(thread.reasoningEffort ? { config: { model_reasoning_effort: thread.reasoningEffort } } : {}),
      }, { mutating: true, timeoutMs: 60_000 });
      if (!isCopy(copy, intent)) throw new Error("Unverified suggestion fork");
      intent.copyId = copy.id;
      this.store.setValue(journal, this.pending().map(item => item.marker === intent.marker ? intent : item));
      if (copy.model !== thread.model || thread.modelProvider && copy.modelProvider !== thread.modelProvider
        || thread.reasoningEffort && copy.reasoningEffort !== thread.reasoningEffort)
        throw new Error("Invalid suggestion fork");
      const sample = await rpc.request("thread/sample", { threadId: copy.id, expectedTurnId: turnId, prompt,
        disableMcp: true, threadSource: "composer_predictions", turnTrigger: "composer_predictions",
      }, { timeoutMs: 90_000 });
      if (sample.sourceTurnId !== turnId || typeof sample.text !== "string" || sample.text.length > 20_000) return null;
      let payload: unknown;
      try { payload = JSON.parse(sample.text); } catch { return null; }
      if (!isObject(payload) || typeof payload.suggestion !== "string") return null;
      return readComposerPrediction({ sourceTurnId: turnId, text: payload.suggestion.trim() }, turnId)?.text ?? null;
    } catch (error) {
      if (error instanceof ActionRejectedError) throw error;
      throw new ActionRejectedError("Codex не смог подготовить подсказку. Попробуй /suggest ещё раз.");
    } finally {
      // Closing this private app-server releases only its fork, even on timeout.
      try {
        await rpc.close();
        // A temporary archival failure must not discard an already generated
        // answer. The durable intent is reconciled by the bridge and on restart.
        if (registered) await this.cleanup(intent).catch(() => {});
      }
      finally { this.busy.delete(intent.marker); }
    }
  }
}
