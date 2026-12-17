import type { TaskEvent, TaskRef } from "./codex-tasks.js";
import type { RolloutCursorCheckpoint, TaskObservationCheckpoint } from "./task-observation.js";

export const ROLLOUT_ACTIVITY_MAX_AGE_MS = 10 * 60_000;

/** Explicit outgoing messages awaiting the matching native acknowledgement. */
export interface PendingAgentMessage {
  readonly callId: string;
  readonly turnId: string;
  readonly kind: "started" | "interacted";
  readonly text: string;
}

export interface AgentMessageCheckpoint {
  readonly scope: string;
  readonly since: number;
  /** First activation of incoming cross-thread mail for this binding. */
  readonly delegationsSince?: number;
  readonly rolloutPath: string;
  readonly rolloutCursor?: RolloutCursorCheckpoint;
  readonly pending?: readonly PendingAgentMessage[];
}

export type AgentCommunication = Extract<TaskEvent, { type: "agentCommunication" }>;

export interface TaskHistoryRecoveryResult {
  readonly events: readonly TaskEvent[];
  readonly historyRebuilt: boolean;
  /**
   * Durable observation boundary after a successful recovery poll.  The
   * bridge persists it only after projecting the returned events, so a
   * restart resumes after the exact point that was observed.
   */
  readonly checkpoint?: TaskObservationCheckpoint;
  readonly failure: "recordTooLarge" | "readFailed" | "lineageUnverified" | null;
}

export interface TaskHistoryRecovery {
  pollAgentMessages?(id: string, task: TaskRef, checkpoint: AgentMessageCheckpoint, now: number):
    Promise<{ events: readonly AgentCommunication[]; checkpoint: AgentMessageCheckpoint } | null>;
  forgetAgentMessages?(id: string): void;
  enable(id: string, since: number): void;
  disable(id: string, task: TaskRef): void;
  poll(id: string, task: TaskRef, checkpoint: TaskObservationCheckpoint | null, oldestAcceptedAt: number | null,
    acceptedTurnIds: ReadonlySet<string>, now: number): Promise<TaskHistoryRecoveryResult | null>;
}
