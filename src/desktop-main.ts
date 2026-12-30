import { desktopOpenCode } from "./opencode/application.js";
import { prepareDesktopApplications } from "./desktop/applications.js";
import { mkdir, readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import path from "node:path";
import { localDataRoot } from "./core/paths.js";
import { inspect } from "node:util";
import { loadDesktopBridgeConfig, type DesktopBridgeConfig } from "./bridge/config.js";
import { BridgeRuntime } from "./bridge/runtime.js";
import { BridgeStore } from "./bridge/store.js";
import { MultiDesktopCatalog } from "./desktop/multi-catalog.js";
import { LocalDesktopCatalog } from "./desktop/catalog.js";
import { ConnectedDesktopTasks } from "./desktop/desktop-tasks.js";
import { LocalComposerSampling } from "./desktop/composer-sampling.js";
import { AppServerTaskCreator } from "./desktop/app-server-creator.js";
import { AppServerTaskTransfer } from "./desktop/app-server-transfer.js";
import { SourceTaskLauncher } from "./desktop/launcher.js";
import { ProfileAccountUsage, ProfileDesktopGoals, ProfileDesktopMetadata } from "./desktop/metadata.js";
import { createDesktopLogger } from "./desktop/logging.js";
import { createDiagnosticLog, type DiagnosticLog } from "./desktop/diagnostic-log.js";
import { prepareRunDiagnosticDirectory } from "./desktop/diagnostic-private-directory.js";
import { installDiagnosticSink } from "./bridge/diagnostics.js";
import { writeRuntimeProcessState } from "./desktop/process-state.js";
import { acceptRestart, restartTarget } from "./desktop/restart-request.js";
import { readRestartIntent } from "./desktop/restart-intent.js";
import { DesktopVkGateway } from "./platforms/vk/desktop-gateway.js";
import { DesktopTaskStateTransport } from "./desktop/state-transport.js";
import { CompanionRoutes } from "./desktop/companion.js";
import { observeTaskState } from "./desktop/task-observation.js";
import { RolloutTaskHistoryRecovery } from "./desktop/history-recovery.js";
import { createAppServerProfileOwner, createDetachedAppServerProfileOwner } from "./codex/app-server-profile-owner.js";
import { observeAppServerTaskState } from "./codex/app-server-task-state.js";
import { inspectThroughOwner } from "./desktop/owner-channel.js";
import { ManagedOwnerRouteResolver } from "./bridge/managed-owner-route-resolver.js";
import { ManagedClaimBoundVkIngress } from "./bridge/managed-claim-bound-vk-ingress.js";
import { inspectManagedRestartTurn } from "./bridge/managed-owner-observed-task-state-transport.js";
import { createDesktopRouting } from "./desktop/desktop-routing.js";
import { sameTask } from "./core/codex-tasks.js";
import type { AppServerStreamDiagnostic } from "./codex/app-server-task-state.js";
import { loadPredecessorMaintenance } from "./desktop/predecessor-maintenance.js";
import { acquireRuntimeLease, acquireVkGatewayLease, RuntimeAlreadyRunningError } from "./desktop/runtime-lease.js";

const formatFatalDetail = (value: unknown): string => {
  const detail = value instanceof Error ? (value.stack ?? value.message) : inspect(value, { depth: 4, breakLength: 120 });
  return detail.slice(0, 32_768);
};
const bootstrapDataDir = path.resolve(process.env.BOT_DATA_DIR || "./data/desktop");
await mkdir(bootstrapDataDir, { recursive: true, mode: 0o700 });
const logger = createDesktopLogger(bootstrapDataDir);
let config: DesktopBridgeConfig;
try { config = loadDesktopBridgeConfig(); }
catch (error) {
  logger.fatal({ error: formatFatalDetail(error) }, "VKodex desktop bridge configuration is invalid");
  process.exit(1);
}
// Admit exactly one runtime before opening bridge state, replaying ingress,
// constructing owners or starting transports. Losers must not alter lifecycle.
let runtimeLease: ReturnType<typeof acquireRuntimeLease>;
let releaseGateway: () => void;
try {
  releaseGateway = acquireVkGatewayLease(config.access.groupId);
  runtimeLease = acquireRuntimeLease(config.dataDir);
} catch (error) {
  if (error instanceof RuntimeAlreadyRunningError) logger.error(error.message);
  else logger.fatal({ error: formatFatalDetail(error) }, "VKodex runtime lease could not be acquired");
  process.exit(1);
}
// This separate channel never serializes request bodies or exceptions. Only a
// new dedicated leaf can receive a private ACL; existing Codex/data ACLs are untouched.
const diagnosticDataRoot = localDataRoot();
const diagnosticDirectory = path.isAbsolute(diagnosticDataRoot) && path.normalize(diagnosticDataRoot) === diagnosticDataRoot
  ? await prepareRunDiagnosticDirectory(path.join(diagnosticDataRoot, "VKodex", "diagnostic-runs")) : null;
let disabledDiagnosticDrops = 0;
const diagnosticLog: DiagnosticLog = diagnosticDirectory
  ? await createDiagnosticLog(diagnosticDirectory)
  : { write: () => { disabledDiagnosticDrops++; }, flush: async () => {},
    status: () => ({ state: "disabled", written: 0, dropped: disabledDiagnosticDrops, failed: 0 }) };
let entrySha256: string | undefined;
try { entrySha256 = createHash("sha256").update(await readFile(new URL(import.meta.url))).digest("hex"); }
catch { /* Missing build evidence cannot turn diagnostics into a startup dependency. */ }
installDiagnosticSink(diagnosticLog.write, entrySha256 ? { entrySha256 } : undefined);
try { logger.info({ diagnostics: diagnosticLog.status(), diagnosticDirectory }, "Private lifecycle diagnostics initialized"); }
catch { /* Even the ordinary status channel is observational. */ }
let lastDiagnosticLoss = "";
const diagnosticStatusTimer = setInterval(() => {
  const status = diagnosticLog.status();
  const loss = JSON.stringify([status.state, status.dropped, status.failed]);
  if (loss !== lastDiagnosticLoss && (status.state !== "ready" || status.dropped || status.failed)) {
    lastDiagnosticLoss = loss;
    try { logger.warn({ diagnostics: status }, "Lifecycle diagnostics are incomplete; missing events are not absence of work"); }
    catch { /* Do not stop healthy task transport because a status log failed. */ }
  }
}, 60_000);
diagnosticStatusTimer.unref();
const store = new BridgeStore(path.join(config.dataDir, "vkodex.sqlite"));
store.assertOwner(config.access.ownerId, config.access.groupId);
store.assertPrimaryHome(config.codexHome);
const gateway = new DesktopVkGateway(config, undefined, undefined, logger);
const catalog = new MultiDesktopCatalog(config.codexHomes,
  home => new LocalDesktopCatalog(home, config.projectCatalogMode));
const suggestionSampling = new LocalComposerSampling(task => catalog.sourceHome(task), store);
let suggestionCleanupTimer: ReturnType<typeof setInterval> | undefined;
let suggestionCleanup: Promise<void> | undefined;
function recoverSuggestionCopies(): void {
  suggestionCleanup ??= suggestionSampling.recover()
    .catch(() => logger.warn("Composer suggestion copy cleanup is pending"))
    .finally(() => { suggestionCleanup = undefined; });
}
const metadata = new ProfileDesktopMetadata(task => catalog.sourceHome(task), undefined, undefined, config.projectCatalogMode);
const launcher = new SourceTaskLauncher(config.codexSources, task => catalog.sourceHome(task));
const creator = new AppServerTaskCreator(catalog, metadata);
const transfer = new AppServerTaskTransfer(catalog, metadata);
const sourceIds = catalog.listSources();
const companions = CompanionRoutes.fromFiles(process.env.VKODEX_COMPANION_FILES,
  config.codexSources.map((source, index) => ({ ...source, id: sourceIds[index]!.id })), path.join(config.dataDir, "vkodex.sqlite"));
const desktop = new ConnectedDesktopTasks(catalog, undefined, metadata,
  new ProfileAccountUsage(config.codexHomes, task => catalog.sourceHome(task), undefined, () => catalog.listSources()), new ProfileDesktopGoals(task => catalog.sourceHome(task)),
  { launcher, creator, transfer, ...(companions ? { companions } : {}) });
// Validate and persist the startup gate BEFORE owners, command callbacks,
// gateway ingress, batch restoration or restart recovery become available.
const startupAdmission = await loadPredecessorMaintenance(store, config.dataDir,
  config.codexSources.flatMap((source, index) => source.owner === "app-server" ? [sourceIds[index]!.id] : []),
  process.env.VKODEX_PREDECESSOR_SNAPSHOT_SHA256);
const applications = await prepareDesktopApplications([
  desktopOpenCode(process.env),
], { store, lease: runtimeLease, startupAdmission, warn: message => logger.warn(message) });

const recordAppServerDiagnostic = (task: import("./core/codex-tasks.js").TaskRef, event: AppServerStreamDiagnostic): void => {
  // The transport has a task, not a VK binding. Record only for exact attached matches.
  const binding = store.bindings().find(candidate => candidate.attached && sameTask(candidate, task));
  if (!binding) return;
  try { store.recordConnectionDiagnostic(binding.id, { at: Date.now(), ...event }, task); }
  catch { /* A diagnostic write must never affect a live Codex turn. */ }
};
const detachedProfileBase = process.env.LOCALAPPDATA && path.isAbsolute(process.env.LOCALAPPDATA)
  ? path.join(process.env.LOCALAPPDATA, "VKodex", "owner-private") : null;
const appServerOwners = config.codexSources.flatMap((source, index) => {
  const resolveProject = async (projectId: string) => {
    const resolved = await catalog.resolveProject(projectId);
    return { rawProjectId: resolved.rawProjectId, ...(resolved.sourceId ? { sourceId: resolved.sourceId } : {}) };
  };
  if (source.owner === "app-server")
    return [createAppServerProfileOwner(sourceIds[index]!.id, source.home, resolveProject, recordAppServerDiagnostic, !!startupAdmission)];
  if (source.owner === "detached-app-server") {
    if (!detachedProfileBase) throw new Error("Independent profile owner requires Windows user-local storage");
    return [createDetachedAppServerProfileOwner(sourceIds[index]!.id, source.home,
      detachedProfileBase, source.detachedThreadIds!, resolveProject, recordAppServerDiagnostic)];
  }
  return [];
});
const nativeStates = new DesktopTaskStateTransport();
const desktopStates = companions?.observe(nativeStates) ?? nativeStates;
// The private base is reserved for managed workers; an absent endpoint or
// unqualified claim stays exclusive but unavailable. No worker is launched here.
const managedResolver = new ManagedOwnerRouteResolver({ store,
  bridgeStorePath: path.resolve(config.dataDir, "vkodex.sqlite"),
  privateBaseDirectory: path.resolve(config.dataDir, "managed-workers") });
const { tasks, states, passiveStates } = createDesktopRouting(desktop, desktopStates, appServerOwners, store,
  managedResolver, async task => (await inspectThroughOwner(catalog.sourceHome(task), task.threadId)) !== null,
  new ManagedClaimBoundVkIngress(store, managedResolver));
const observe = (state: import("./core/task-state.js").TaskState,
  previous: import("./core/task-observation.js").TaskObservationCheckpoint | null, now?: number,
  options?: import("./core/task-observation.js").TaskObservationOptions) => state.kind === "app-server"
    ? observeAppServerTaskState(state, previous, now, options) : observeTaskState(state, previous, now, options);
const runtime = new BridgeRuntime(config.access, tasks, gateway, store,
  { states, ...(passiveStates ? { passiveStates } : {}), observe, history: new RolloutTaskHistoryRecovery(), suggestionSampling,
    applications,
    ...(startupAdmission ? { startupAdmission } : {}),
    inspectExternalOwner: task => inspectThroughOwner(catalog.sourceHome(task), task.threadId),
    ...(companions && { inspectNativeRestartTurn: (task, turnId) => companions.inspectRestartTurn(task, turnId) }),
    inspectManagedRestartTurn: (task, snapshot) => managedResolver.owns(task)
      ? inspectManagedRestartTurn(managedResolver, task, snapshot)
      : Promise.resolve("unclaimed" as const) }, undefined,
  path.join(config.dataDir, "files"), path.join(config.dataDir, "health.json"), config.healthIntervalMs, undefined, config.projectlessRoot, config.inboundFileLimits,
  config.stagedFilePilot);
const startedAt = Date.now();
let exitReason = "process_exit";
let stopping = false;
let stopPoll: NodeJS.Timeout | undefined;
let recoveryRetry: NodeJS.Timeout | undefined;
const shutdown = async (): Promise<void> => {
  if (stopping) return;
  stopping = true;
  clearInterval(stopPoll);
  clearTimeout(recoveryRetry);
  clearInterval(diagnosticStatusTimer);
  clearInterval(suggestionCleanupTimer);
  logger.info({ reason: exitReason }, "VKodex desktop bridge is stopping");
  await gateway.stop().catch(() => {});
  await runtime.stop().catch(() => {});
  await companions?.close();
  await suggestionCleanup;
  await Promise.allSettled(appServerOwners.map(owner => owner.close()));
  try { store.close(); } catch { /* Process is already stopping. */ }
  let diagnosticFlushTimer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([diagnosticLog.flush(), new Promise<void>(resolve => {
    diagnosticFlushTimer = setTimeout(resolve, 250);
  })]).catch(() => {});
  if (diagnosticFlushTimer) clearTimeout(diagnosticFlushTimer);
};
writeRuntimeProcessState(config.dataDir, { status: "running", pid: process.pid, at: startedAt, startedAt });
process.once("exit", code => {
  writeRuntimeProcessState(config.dataDir, { status: "stopped", pid: process.pid, at: Date.now(), startedAt, exitCode: code, reason: exitReason });
  // The final state write precedes release so an exiting predecessor cannot
  // overwrite a successor's running state. Early bootstrap failure/crash is
  // also safe: OS process teardown releases the lock without a stale PID lease.
  runtimeLease.close();
  releaseGateway();
});
process.once("SIGINT", () => { exitReason = "SIGINT"; void shutdown(); });
process.once("SIGTERM", () => { exitReason = "SIGTERM"; void shutdown(); });

let fatal = false;
const fatalShutdown = (reason: "uncaught_exception" | "unhandled_rejection", detail: unknown): void => {
  if (fatal) return;
  fatal = true; exitReason = reason;
  logger.fatal({ reason, error: formatFatalDetail(detail) }, "VKodex desktop bridge stopped unexpectedly");
  const hardStop = setTimeout(() => process.exit(1), 5_000);
  void shutdown().finally(() => { clearTimeout(hardStop); process.exit(1); });
};
process.once("uncaughtException", error => fatalShutdown("uncaught_exception", error));
process.once("unhandledRejection", reason => fatalShutdown("unhandled_rejection", reason));
try {
  logger.info("VKodex desktop bridge is starting");
  await gateway.start((input, ingress) => runtime.handle(input, ingress), store);
  gateway.startReconciliation(store, runtime.gatewayHistory);
  runtime.start();
  if (!startupAdmission) {
    recoverSuggestionCopies();
    suggestionCleanupTimer = setInterval(recoverSuggestionCopies, 60_000);
    suggestionCleanupTimer.unref();
  }
  // A controlled bridge restart leaves a one-shot intent next to the private
  // database. Recover it only after VK and the task streams are live; the
  // durable inbox event ID makes a second startup idempotent.
  const recover = async (retry?: { id: string; version: 1 | 2 }) => {
    if (stopping) return;
    const intent = retry ?? await readRestartIntent(config.dataDir).catch(() => null);
    try { await runtime.recoverRestartIntent(config.dataDir, intent ?? undefined); }
    catch (error) {
      if (!retry) logger.warn({ error: formatFatalDetail(error) }, "VKodex restart recovery is waiting for a task owner");
      // A long native turn may still be active on the first retry. Keep
      // observing only this exact v2 intent. Never loop automatic input.
      if (intent && !stopping && (!retry || intent.version === 2))
        recoveryRetry = setTimeout(() => void recover({ id: intent.id, version: intent.version }), retry ? 120_000 : 30_000).unref();
    }
  };
  await recover();
  if (!stopping) {
    const self = restartTarget(startedAt);
    let checking = false;
    stopPoll = setInterval(async () => {
      if (checking || stopping) return;
      checking = true;
      try {
        if (await acceptRestart(config.dataDir, self)) {
          exitReason = "controlled_restart";
          await shutdown();
        }
      } catch (error) {
        clearInterval(stopPoll);
        logger.warn({ error: formatFatalDetail(error) }, "Controlled restart failed, check the restart journal");
      } finally { checking = false; }
    }, 1_000).unref();
    writeRuntimeProcessState(config.dataDir, { ...self, status: "running", at: Date.now() });
  }
  logger.info("VKodex desktop bridge and VK Long Poll are ready");
} catch (error) {
  exitReason = "startup_error";
  logger.fatal({ error: formatFatalDetail(error) }, "VKodex desktop bridge could not start");
  await shutdown();
  process.exitCode = 1;
}
