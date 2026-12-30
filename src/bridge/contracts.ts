import type { DesktopTask, TaskRef, TaskGoal, TransferCheckpoint, TaskDetails } from "../core/codex-tasks.js";
import type { RemoteAttachment } from "../domain/models.js";
import type { BridgeStore } from "./store.js";

export interface BindingRepeaterRoute {
  readonly hostId: "durable";
  readonly threadId: string;
}

/** The store selects the address. A client can only attest its own current admission. */
export interface HistoryAddress {
  readonly id: string;
  readonly sourceId: string;
  readonly threadId: string;
  readonly peerId: number;
}

export interface HistoryAccess {
  historyRevision(provider: string, address: HistoryAddress): string | undefined;
}

export interface MessageHandle { readonly peerId: number; readonly conversationMessageId: number }
export interface Button { readonly label: string; readonly action: string }
export interface View {
  readonly text: string; readonly buttons?: readonly Button[]; readonly silent?: boolean; readonly attachments?: readonly string[];
  /** Internal delivery metadata; VK serialization excludes it. */
  readonly activityStatus?: TaskDetails["status"] | "recovered";
  /** Local references for numbered replies to an immutable command list. Never sent to VK. */
  readonly buttonGuide?: { source: number; keyboard: string; slots: readonly number[] };
}

export const VK_MAX_INLINE_BUTTONS = 10;
export const MENU_BUTTON: Button = { label: "Меню", action: "menu" };
/** Parse one token only. Its owner, peer and lifetime are checked by the issuer. */
export function typedButton(text: string): string | undefined {
  return /^\/button\s+(\S+)$/u.exec(text.trim())?.[1];
}

export function suggestionCallback(action: string | undefined): { kind: "show" | "send"; id: string } | null {
  const match = action && /^suggest-(show|send):([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/u.exec(action);
  return match ? { kind: match[1] as "show" | "send", id: match[2]! } : null;
}

export function isSharedTaskCallback(input: BridgeInput, actions?: Pick<BridgeStore, "scopedAction">): boolean {
  if (isTaskMenuRequest(input)) return true;
  if (!input.action || input.editOfMessageId !== undefined || input.conversationTitle !== undefined
    || input.hasAttachments || input.attachments?.length) return false;
  return !!suggestionCallback(input.action) || input.peerId >= 2_000_000_000 && input.senderId > 0
    && actions?.scopedAction(input.action, input.peerId, false)?.type === "question";
}
/** Only a standalone menu request is safe to handle without prompt preparation. */
export function isTaskMenuRequest(input: BridgeInput): boolean {
  if (input.editOfMessageId !== undefined || input.conversationTitle !== undefined
    || input.hasAttachments || input.attachments?.length) return false;
  return input.action !== undefined ? input.action === MENU_BUTTON.action
    : ["/menu", "/status", "Меню"].includes(input.text.trim());
}
/** A file-specific VK rejection: automatic retries of identical bytes cannot help. */
export class FileUploadRejectedError extends Error {}
/** VK upload servers report this when the document storage is full. */
export class FileUploadStorageFullError extends Error {}
/** The document upload failed before docs.save was invoked, so one retry is safe. */
export class FileUploadPreSaveError extends Error {}
export class ChatHistoryDeniedError extends Error {}
export class ChatRateLimitError extends Error {
  constructor(readonly retryAfterMs: number) { super("VK временно ограничил частоту запросов. Отправка продолжится после паузы."); }
}

export type HealthState = "ok" | "degraded" | "failed";
export interface HealthCheckResult {
  readonly name: string;
  readonly state: HealthState;
  readonly detail: string;
}
export interface BridgeHealthSnapshot {
  readonly state: HealthState;
  readonly checkedAt: number;
  readonly pid: number;
  readonly uptimeSeconds: number;
  readonly checks: readonly HealthCheckResult[];
}

export const taskChatTitle = (title: string): string => `[VKodex] ${title}`.slice(0, 200);

export type ReceiptConflict = "duplicate" | "deleted" | "content" | "invalid-id";

/** Exclusive upper bound for the next page of a lost VK acknowledgement. */
export interface ReceiptSearch {
  readonly before: number | null;
  authorize(): Promise<void>;
  advance(before: number | null): void;
  conflict(reason: ReceiptConflict): void;
}

export interface BridgeChat {
  createConversation(title: string): Promise<{ readonly peerId: number; readonly chatId: number }>;
  /** Read-only proof for a single pending creation. A chat name alone is insufficient. */
  matchesCreatedConversation?(peerId: number, markedTitle: string, startedAt: number): Promise<boolean>;
  renameConversation(peerId: number, title: string, beforeWrite: () => Promise<void>): Promise<void>;
  inviteLink(peerId: number): Promise<string>;
  send(peerId: number, view: View, randomId: number): Promise<MessageHandle>;
  /** Authorize inside the rate-limited write slot, immediately before the VK call. */
  sendChecked?(peerId: number, view: View, randomId: number, authorize: () => Promise<void>): Promise<MessageHandle>;
  findSent?(peerId: number, view: View, randomId: number, search?: ReceiptSearch): Promise<MessageHandle | null>;
  pilotMembers?(peerId: number): Promise<readonly number[]>;
  pilotFiles?(input: BridgeInput): Promise<readonly RemoteAttachment[]>;
  pilotFloor?(peerId: number): Promise<number | "hidden">;
  verifyPilotMarker?(handle: MessageHandle, text: string, randomId: number): Promise<boolean>;
  /** Queued transports must check the revision and destination in the write slot. */
  edit(handle: MessageHandle, view: View, authorize?: () => Promise<void>): Promise<void>;
  delete(handle: MessageHandle, authorize?: () => Promise<void>): Promise<void>;
  uploadDocument(peerId: number, name: string, contents: string): Promise<string>;
  uploadFile?(peerId: number, name: string, contents: Buffer, kind: "image" | "file", traceId?: string): Promise<string>;
  /** Read-only VK API lookup for an exact document attachment. The caller
   * independently downloads and hashes the returned URL before binding it. */
  resolveDocumentAttachment?(attachment: string): Promise<{ readonly url: string; readonly sizeBytes: number }>;
  /** Remove only documents previously registered as VKodex uploads. */
  cleanupDocuments?(records: readonly VkDocumentRecord[]): Promise<readonly string[]>;
  /** Read-only operational checks. Implementations must never expose credentials in details. */
  health?(): Promise<readonly HealthCheckResult[]>;
}

export interface OwnerAccess { readonly ownerId: number; readonly groupId: number }

/** Only a whole, screened envelope can create deliveries in this namespace. */
export const SCREENED_AGENT_MAIL = "agent-communication:screened-v1";

/** Shared by live ingress, history reconciliation and pre-dispatch edit guards.
 * Other communities can be senders in a VK conversation (negative IDs). */
export function acceptsSender(input: Pick<BridgeInput, "peerId" | "senderId">, access: OwnerAccess): boolean {
  if (!Number.isSafeInteger(input.senderId) || input.senderId === 0) return false;
  return input.peerId === access.ownerId ? input.senderId === access.ownerId
    : Math.abs(input.senderId) !== access.groupId;
}

export const RESTART_EVENT_PREFIX = "restart-recovery:";

export interface BridgeInput {
  /** Internal restart event only. Keep the precondition across durable inbox replay. */
  readonly restartTurnId?: string;
  readonly mergedEventIds?: readonly string[];
  /** Original VK message time in milliseconds. OpenCode uses zero when no valid date was supplied. */
  readonly vkSentAtMs?: number;
  /** One-use lookup for a live VK event. Never put a signed URL in an OpenCode inbox record. */
  readonly pilotFileBatch?: string;
  readonly eventId: string;
  readonly peerId: number;
  readonly senderId: number;
  /** Display name resolved by the transport. Never trusted as an instruction. */
  readonly senderName?: string;
  readonly text: string;
  readonly action?: string;
  /** VK message containing the pressed keyboard. Never an ordering fence for the tap. */
  readonly callbackMessageId?: number;
  readonly hasAttachments?: boolean;
  readonly attachments?: readonly RemoteAttachment[];
  readonly attachmentError?: string;
  /** Present only for an incoming VK message_edit event. */
  readonly editOfMessageId?: number;
  /** VK update_time, in seconds, including an already updated original. */
  readonly vkEditedAt?: number;
  readonly replyToMessageId?: number;
  /** Present when the owner changed a linked VK conversation title natively. */
  readonly conversationTitle?: string;
}

export interface VkDocumentRecord {
  readonly attachment: string;
  readonly ownerId: number;
  readonly documentId: number;
  readonly name: string;
  readonly uploadedAt: number;
  readonly fileKey: string;
}

export type BindingDisplayMode = "standard" | "final-only";

export interface Binding extends TaskRef {
  readonly sourceLabel?: string;
  readonly id: string;
  readonly title: string;
  readonly peerId: number | null;
  readonly chatId: number | null;
  readonly chatState: "planned" | "creating" | "ready" | "uncertain";
  readonly attached: boolean;
  readonly paused: boolean;
}

export interface TaskTransferRecord {
  readonly id: string;
  readonly bindingId: string;
  readonly startedAt: number;
  readonly source: TaskRef & { readonly title: string };
  readonly targetSourceId: string;
  readonly targetProjectId: string | null;
  readonly phase: "forking" | "preparingTarget" | "targetCreated" | "switched" | "complete" | "cancelled" | "failed" | "uncertain";
  readonly target?: DesktopTask;
  readonly detail?: string;
  /** Legacy records are read-only until explicitly resumed by the owner. */
  readonly version?: 2;
  readonly revision?: number;
  readonly updatedAt?: number;
  readonly attempt?: number;
  readonly retryAt?: number;
  readonly blocked?: boolean;
  readonly blockedReason?: "archiveOwner" | "archiveRejected" | "archiveReadUnavailable" | "archiveUnknown" | "sourceChanged" | null;
  /** Explicit owner decision after both source and target acquired unique work. */
  readonly conflictResolution?: "keptBoth";
  /** A historical record closed from native archive + exact binding evidence,
   * not a claim that a missing legacy history checkpoint was reconstructed. */
  readonly legacyReconciled?: boolean;
  readonly checkpoint?: TransferCheckpoint;
  readonly forkSubmitted?: boolean;
  readonly goal?: TaskGoal | null;
  readonly goalPrepared?: boolean;
  /** Explicit recovery choice: the saved target was already used and its
   * independently changed goal must be preserved instead of overwritten. */
  readonly targetGoalAdopted?: boolean;
  readonly step?: "snapshot" | "fork" | "metadata" | "open" | "goal" | "verify" | "archive";
  readonly launchAttempted?: boolean;
  /** Executor that last attempted the idempotent target connection. A new
   * executor may retry after first checking whether the target is live. */
  readonly launchOwner?: string;
  readonly lease?: { readonly owner: string; readonly pid: number } | null;
}

export type TaskListFilter =
  | { readonly kind: "all" }
  | { readonly kind: "unassigned" }
  | { readonly kind: "project"; readonly projectId: string };

export type ManagerAction =
  | PanelAction
  | { readonly type: "question"; readonly bindingId: string; readonly key: string; readonly fingerprint: string; readonly index: number; readonly option: number }
  | { readonly type: "browseProjects"; readonly page: number }
  | { readonly type: "list"; readonly page: number; readonly filter?: TaskListFilter }
  | { readonly type: "open"; readonly task: DesktopTask }
  | { readonly type: "new" }
  | { readonly type: "create"; readonly draftId: string }
  | { readonly type: "resume"; readonly bindingId: string }
  | { readonly type: "detach"; readonly bindingId: string }
  | (DraftAction & { readonly draftId?: string });

export type DraftAction =
  | { readonly type: "newSources"; readonly page: number }
  | { readonly type: "newSource"; readonly sourceId: string }
  | { readonly type: "newProjects"; readonly page: number }
  | { readonly type: "project"; readonly id: string; readonly title: string }
  | { readonly type: "newProjectless" }
  | { readonly type: "newWorkspaces"; readonly page: number }
  | { readonly type: "newWorkspace"; readonly workspace: string }
  | { readonly type: "newWorkspaceAuto" }
  /** Legacy buttons from the path-only wizard now open the workspace picker. */
  | { readonly type: "newWorkspaceManual" }
  | { readonly type: "newWorkspacePath" }
  | { readonly type: "newEnvironment"; readonly environment: "local" | "worktree" }
  | { readonly type: "newModels"; readonly page: number }
  | { readonly type: "newModel"; readonly model: string }
  | { readonly type: "newEffort"; readonly model: string; readonly effort: string }
  | { readonly type: "cancel" };

export interface PanelAction {
  readonly type: "panel";
  readonly screenId: string;
  readonly bindingId?: string;
  readonly command: "home" | "applications" | "health" | "limits" | "limitsReset" | "limitsResetApply" | "projects" | "openDesktop" | "move" | "moveProject" | "moveProjectApply" | "moveSource" | "moveSourceSelect" | "moveSourceProject" | "moveSourceConfirm" | "moveSourceApply" | "moveSourceResume" | "moveSourceCancel" | "moveSourceConflict" | "moveSourceConflictApply" | "models" | "efforts" | "select" | "goal" | "goalObjective" | "goalBudget" | "goalBudgetInput" | "goalApply" | "goalPause" | "goalResume" | "goalClear" | "goalClearApply" | "rename" | "renameApply" | "renameVk" | "archive" | "archiveApply" | "share" | "path" | "link" | "export";
  readonly page?: number;
  readonly model?: string;
  readonly effort?: string;
  readonly title?: string;
  readonly projectId?: string | null;
  readonly sourceId?: string;
  readonly tokenBudget?: number | null;
}

export interface NewTaskDraft {
  readonly id: string;
  readonly stage: "source" | "project" | "workspace" | "environment" | "title" | "prompt" | "model" | "effort" | "confirm" | "creating" | "uncertain" | "created";
  readonly sourceId?: string;
  readonly sourceLabel?: string;
  readonly projectId?: string | null;
  readonly projectTitle?: string;
  readonly workspace?: string;
  readonly automaticWorkspace?: boolean;
  readonly title?: string;
  readonly prompt?: string;
  readonly model?: string;
  readonly effort?: string;
  readonly environment?: "local" | "worktree";
  readonly task?: DesktopTask;
}

export interface Delivery {
  readonly id: number;
  readonly key: string;
  readonly bindingId: string | null;
  readonly peerId: number;
  readonly kind: "send" | "commentary" | "panel" | "activity" | "delete";
  readonly view: View;
  readonly firstView: View | null;
  readonly handle: MessageHandle | null;
  readonly revision: number;
  readonly deliveredRevision: number;
}
