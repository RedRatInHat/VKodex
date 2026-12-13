import { realpathSync } from "node:fs";
import type { CodexSourceConfig } from "../bridge/config.js";
import {
  ActionRejectedError,
  TaskNotOpenError,
  UncertainActionError,
  taskKey,
  type SubmitTaskRequest,
  type TaskRef,
} from "../core/codex-tasks.js";
import { comparablePath } from "../core/paths.js";
import type { TaskStateStream, TaskStateTransport } from "../core/task-state.js";
import { AppServerRejectedError, AppServerUnavailableError, type AppServerRpc } from "../codex/app-server-connection.js";
import { createAppServerWebSocketConnection } from "../codex/app-server-websocket-connection.js";
import { AppServerTaskExecutor } from "../codex/app-server-task-executor.js";
import { AppServerStartGate, AppServerTaskStateTransport } from "../codex/app-server-task-state.js";

import { readCompanionProfile, validateProfile, type CompanionProfile } from "./companion-profile.js";
export { readCompanionProfile, validateProfile, type CompanionProfile } from "./companion-profile.js";

// Every post-initialize RPC has a private namespace. A stock App Server must
// reject it, especially thread/resume, which could otherwise acquire a writer.
export function companionRpc(profile: CompanionProfile, threadId?: string): AppServerRpc {
  const wire = createAppServerWebSocketConnection(
    `ws://127.0.0.1:${profile.port}`,
    profile.token,
    15_000,
    undefined,
    true,
  );
  return {
    start: () => wire.start(),
    currentInitializedSession: () => wire.currentInitializedSession(),
    request: (method, params, options) => wire.request("vkodex/v1/" + method, params, options),
    onNotification: (listener) => wire.onNotification(event => {
      if (!threadId || event.params.threadId === threadId) listener(event);
    }),
    onDisconnect: (listener) => wire.onDisconnect(listener),
    onServerRequest: (handler) => wire.onServerRequest(handler),
    close: () => wire.close(),
  };
}

interface LoadedThread {
  model?: string;
  reasoningEffort?: string;
  generation: number | undefined;
}

class Link {
  readonly executor: AppServerTaskExecutor;
  readonly states: AppServerTaskStateTransport;

  constructor(
    readonly client: string,
    private readonly rpc: AppServerRpc,
    startGate: AppServerStartGate,
    private readonly allowModelSelection: boolean,
  ) {
    this.executor = new AppServerTaskExecutor(rpc);
    this.states = new AppServerTaskStateTransport(
      rpc,
      () => [],
      (task, release) => this.executor.release(task, release),
      (task, result) => {
        this.executor.acceptResumedTask(task, result);
      },
      (task) => this.executor.resumeForStream(task),
      undefined,
      startGate,
    );
  }

  async submit(request: SubmitTaskRequest) {
    if (request.inputFiles?.length || !request.text.trim() || request.text.length > 64_000)
      throw new ActionRejectedError("VKodex-Codex v1 принимает только текст до 64000 символов.");
    return this.executor.submitWithReceipt(request);
  }

  /** Only a read on this allowlisted route can request foreground activation.
   * The v1 fork deliberately uses one denial for both missing ownership and
   * denied operations. Never infer write permission from that denial. */
  private async loaded(task: TaskRef, timeoutMs: number, expectedGeneration?: number): Promise<LoadedThread | null> {
    let ownerRequired = false;
    let generation: number | undefined;
    try {
      const { thread } = await this.rpc.request("thread/read", { threadId: task.threadId, includeTurns: false }, {
        timeoutMs,
        ...(expectedGeneration !== undefined ? { expectedGeneration } : {}),
        onResponseEnvelope: reply => {
          if ("result" in reply) generation = this.rpc.currentInitializedSession?.()?.generation;
          ownerRequired = "error" in reply && reply.error.code === -32600
            && reply.error.message === "VKodex requires a permitted operation and an active owner";
        },
      });
      const view = thread as { id?: string; status?: { type?: string }; model?: string; reasoningEffort?: string } | undefined;
      if (view?.id === task.threadId) {
        if (view.status?.type === "notLoaded") return null;
        if (view.status?.type === "idle" || view.status?.type === "active") {
          return { ...view, generation: generation ?? this.rpc.currentInitializedSession?.()?.generation };
        }
      }
    } catch (error) {
      if (ownerRequired && error instanceof AppServerRejectedError && error.code === -32600
        && !error.reason && !error.requestMethod) return null;
    }
    throw new TaskNotOpenError(`Не удалось проверить задачу в ${this.client}. Проверь подключение VKodex-Codex. Команда не отправлена.`);
  }

  async prepare(task: TaskRef, launch: () => Promise<void>, assertCurrent: () => void,
    reveal: boolean, timeoutMs = 15_000): Promise<LoadedThread> {
    assertCurrent();
    const ready = await this.loaded(task, 5_000);
    assertCurrent();
    if (ready && !reveal) return ready;
    await launch();
    const deadline = performance.now() + timeoutMs;
    for (;;) {
      assertCurrent();
      const remaining = deadline - performance.now();
      if (remaining <= 0) throw new TaskNotOpenError(`${this.client} не подтвердил открытие этой задачи. Проверь каталог и привязку чата. Команда не отправлена.`);
      const current = await this.loaded(task, Math.min(5_000, Math.ceil(remaining)));
      if (current) {
        assertCurrent();
        return current;
      }
      await new Promise(resolve => setTimeout(resolve, Math.min(300, Math.max(0, deadline - performance.now()))));
    }
  }

  /** Settings belong to the primary. Never resume, retry a write, or fall back to another client. */
  async selectModel(task: TaskRef, model: string, effort: string, launch: () => Promise<void>,
    assertCurrent: () => void, timeoutMs?: number): Promise<void> {
    if (!this.allowModelSelection) {
      throw new ActionRejectedError("Для этой привязки не включена смена модели. Включи её при настройке VKodex-Codex.");
    }
    const { threadId } = task;
    const selected = (view: LoadedThread | null) => view?.model === model && view.reasoningEffort === effort;
    let current: LoadedThread;
    try {
      current = await this.prepare(task, launch, assertCurrent, false, timeoutMs);
    } catch (error) {
      if (error instanceof TaskNotOpenError) throw new ActionRejectedError(error.message + " Модель не менялась.");
      throw error;
    }
    assertCurrent();
    if (selected(current)) return;
    const { generation } = current;
    if (this.rpc.currentInitializedSession && generation === undefined)
      throw new ActionRejectedError("Подключение к владельцу потеряно до отправки настроек. Модель не менялась.");
    try {
      await this.rpc.request("thread/settings/update", { threadId, model, effort },
        { mutating: true, assertBeforeWrite: assertCurrent, ...(generation !== undefined ? { expectedGeneration: generation } : {}) });
    } catch (error) {
      if (error instanceof ActionRejectedError) throw error;
      if (error instanceof AppServerRejectedError)
        throw new ActionRejectedError(`${this.client} отклонил выбор модели. Проверь версию VKodex-Codex и доступность модели в этом клиенте.`);
      if (error instanceof AppServerUnavailableError)
        throw new ActionRejectedError("Подключение к владельцу потеряно до отправки настроек. Модель не менялась.");
      throw new UncertainActionError();
    }
    if (!selected(await this.loaded(task, 5_000, generation).catch(() => null))) throw new UncertainActionError();
  }

  async close(): Promise<void> {
    // Closing the socket rejects every pending RPC, including thread/unsubscribe.
    // Bound the wait so a stalled client cannot block bridge shutdown.
    await this.states.closeAndDrain(2_000);
    this.executor.close();
    await this.rpc.close();
  }
}

export type CompanionSource = Pick<CodexSourceConfig, "home" | "owner"> & { readonly id: string };

// Only explicit (profile, local host, thread) tuples opt in. Keep ordinary
// Desktop IPC, VS Code, detached profiles and managed-worker fences untouched.
export class CompanionRoutes {
  private readonly routes = new Map<string, Link>();
  private readonly links: Link[] = [];
  private readonly probes: { task: TaskRef; link: Link }[][] = [];

  constructor(
    profiles: readonly CompanionProfile[],
    sources: readonly CompanionSource[],
    connect: (profile: CompanionProfile, threadId: string) => AppServerRpc = companionRpc,
  ) {
    const ports = new Set<number>();
    const tokens = new Set<string>();
    const home = (p: string) => {
      try {
        return comparablePath(realpathSync.native(p));
      } catch {
        // An unrelated, offline catalog must not disable a paired client.
        return undefined;
      }
    };
    for (const profile of profiles) {
      validateProfile(profile);
      const target = home(profile.home);
      const matches = sources.filter((source) => target !== undefined && home(source.home) === target);
      const source = matches[0];
      if (!source || matches.length !== 1 || (source.owner ?? "client") !== "client")
        throw new Error("VKodex-Codex needs exactly one matching client-owned source");
      if (ports.has(profile.port) || tokens.has(profile.token))
        throw new Error("Duplicate VKodex-Codex port or credential");
      ports.add(profile.port);
      tokens.add(profile.token);
      const startGate = new AppServerStartGate();
      const probes: { task: TaskRef; link: Link }[] = [];
      this.probes.push(probes);
      for (const threadId of profile.threads) {
        const task = { hostId: "local", threadId, ...(source.id ? { sourceId: source.id } : {}) };
        if (this.routes.has(taskKey(task))) throw new Error("Multiple VKodex-Codex clients for the same task");
        // A bad frame must only interrupt its own task. Sockets open lazily.
        const link = new Link(profile.client, connect(profile, threadId), startGate, profile.allowModelSelection === true);
        this.links.push(link);
        this.routes.set(taskKey(task), link);
        probes.push({ task, link });
      }
    }
  }

  static fromFiles(raw: string | undefined, sources: readonly CompanionSource[]): CompanionRoutes | undefined {
    if (!raw?.trim()) return undefined;
    let files: unknown;
    try {
      files = JSON.parse(raw);
    } catch {
      throw new Error("VKODEX_COMPANION_FILES must be a JSON array");
    }
    if (
      !Array.isArray(files) ||
      files.length === 0 ||
      files.length > 16 ||
      files.some((p) => typeof p !== "string")
    )
      throw new Error("Invalid VKODEX_COMPANION_FILES");
    return new CompanionRoutes(files.map(readCompanionProfile), sources);
  }

  forTask(task: TaskRef): Link | undefined {
    return this.routes.get(taskKey(task));
  }

  async probe(): Promise<boolean> {
    const clients = await this.probeClients();
    return clients.length > 0 && clients.every(client => client.ready);
  }

  async probeClients(): Promise<readonly { client: string; ready: boolean }[]> {
    // A client can evict the first tab without losing the other threads.
    // Read only, stop at one confirmed task per client and remember it.
    return Promise.all(this.probes.map(async entries => {
      const client = entries[0]!.link.client;
      const deadline = performance.now() + 15_000;
      for (const entry of [...entries]) {
        if (performance.now() >= deadline) break;
        try {
          const result = await entry.link.executor.inspectTask(entry.task);
          if (result.status === "unavailable") continue;
          const index = entries.indexOf(entry);
          if (index > 0) entries.unshift(...entries.splice(index, 1));
          return { client, ready: true };
        } catch (error) {
          // A rejected read is task-specific. Do not dial every socket on outage.
          if (!(error instanceof ActionRejectedError)) break;
        }
      }
      return { client, ready: false };
    }));
  }

  observe(base: TaskStateTransport): TaskStateTransport {
    if (!base.readOnly) throw new Error("Expected a native observation transport");
    return {
      readOnly: true,
      subscribe: (task, onState, onError): TaskStateStream => {
        const link = this.forTask(task);
        if (!link) return base.subscribe(task, onState, onError);
        // The fork rejects cold resumes. The inner stream keeps its native
        // App Server event format for the existing observation projector.
        const stream = link.states.subscribe(task, onState, onError);
        return {
          task,
          readOnly: true,
          start: (timeout) => stream.start(timeout),
          verifyOwner: (timeout) => stream.verifyOwner(timeout),
          diagnostic: () =>
            stream.diagnostic?.().kind === "app-server" ? { kind: "native-observer" } : { kind: "unknown" },
          close: () => stream.close(),
        };
      },
      close: () => {
        base.close();
        for (const link of this.links) link.states.close();
      },
    };
  }

  async close(): Promise<void> {
    await Promise.allSettled(this.links.map((link) => link.close()));
  }
}
