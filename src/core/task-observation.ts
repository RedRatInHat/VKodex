import type { CodexQuestions } from "./codex-questions.js";
import type { TaskDetails, TaskEvent } from "./codex-tasks.js";
import type { TaskState } from "./task-state.js";
import type { ComposerPrediction } from "./composer-prediction.js";

/** Last complete LF-terminated rollout record committed with projected events. */
export interface RolloutCursorCheckpoint {
  readonly version: 1;
  readonly offset: number;
  readonly anchorLength: number;
  readonly anchorSha256: string;
}

export interface TaskObservationCheckpoint {
  readonly since: number;
  readonly lastObservedAt?: number;
  /** Excludes async notifications already seen by older bridge versions as question cards. */
  readonly asyncMessagesSince?: number;
  readonly activeAtAttach: readonly string[];
  readonly active?: readonly string[];
  readonly seen: Readonly<Record<string, string>>;
  readonly semanticByIdentity?: Readonly<Record<string, string>>;
  readonly rolloutPath?: string;
  /** Valid only for rolloutPath; never contains source file bytes. */
  readonly rolloutCursor?: RolloutCursorCheckpoint;
  /** Same rolloutPath as the cursor; frozen across bounded reads and restart.
   * This legacy key now protects all live activity from receipt backfill. */
  readonly heartbeatProgressWindow?: Readonly<{ since: number; activeTurnIds: readonly string[] }>;
  /** Durable heartbeat origin for private scheduler input/final envelopes; not a live-progress mute. */
  readonly quietTurnIds?: readonly string[];
}

export interface TaskObservationOptions {
  /** Activation/attachment boundary for confirmed inter-agent sends exposed by the native client. */
  readonly agentMessagesSince?: number;
  readonly delegationsSince?: number;
  readonly rebaseline?: boolean;
  readonly recoverFinalTurnIds?: readonly string[];
  readonly finalRecorded?: (eventId: string) => boolean;
}

export interface TaskObservedInput {
  readonly turnId: string;
  readonly status: string;
  readonly operationIds: readonly string[];
}

export interface TaskObservation {
  readonly checkpoint: TaskObservationCheckpoint;
  readonly events: readonly TaskEvent[];
  readonly details: TaskDetails;
  readonly questions: readonly CodexQuestions[];
  readonly inputs: readonly TaskObservedInput[];
  /** Turns whose user input is present in this snapshot, even if it was part of the baseline. */
  readonly inputTurnIds: readonly string[];
  readonly latestTurnId: string;
  readonly prediction?: ComposerPrediction;
  readonly activeTurnId: string | null;
}

export type TaskStateObserver = (state: TaskState, previous: TaskObservationCheckpoint | null,
  now?: number, options?: TaskObservationOptions) => TaskObservation;
