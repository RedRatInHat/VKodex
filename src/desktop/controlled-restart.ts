import { writeFile } from "node:fs/promises";
import path from "node:path";
import { loadDesktopBridgeConfig } from "../bridge/config.js";
import { parseRestartRecoveryPolicy } from "./restart-intent.js";
import { requestRestart, restartProgress } from "./restart-request.js";

async function main(): Promise<void> {
  const policy = parseRestartRecoveryPolicy(process.argv.slice(2));
  const { dataDir } = loadDesktopBridgeConfig();
  const request = await requestRestart(dataDir, policy);
  process.stdout.write(`Requested cooperative restart of VKodex instance ${request.restartInstance}.\n`);
  let deadline = Date.now() + 120_000;
  let replacement: string | undefined;
  for (;;) {
    await new Promise(resolve => setTimeout(resolve, 1_000));
    const progress = restartProgress(dataDir, request);
    if (progress && replacement && replacement !== progress.next.restartInstance)
      throw new Error("VKodex changed instances during restart verification. Check the supervisor and journal.");
    if (progress?.complete) {
      process.stdout.write(`VKodex reported a restart with PID ${progress.next.pid}. Restart receipt verified (${policy}). Check Health for current availability.\n`);
      return;
    }
    if (progress && !replacement) {
      replacement = progress.next.restartInstance;
      deadline = Date.now() + 120_000;
      process.stdout.write(`VKodex reported a new instance (PID ${progress.next.pid}). Waiting for the recovery receipt.\n`);
    }
    if (Date.now() < deadline) continue;
    const status = progress ? "started_recovery_pending" : "restart_unconfirmed";
    await writeFile(path.join(dataDir, "controlled-restart-status.json"), JSON.stringify({
      status, at: Date.now(), oldPid: request.pid, newPid: progress?.next.pid, intentId: request.restartInstance,
    }, null, 2) + "\n", { encoding: "utf8", mode: 0o600 });
    if (progress) throw new Error("VKodex reported a new instance but recovery is still pending. " +
      (policy === "reconcile-only" ? "A running Desktop or VS Code turn can keep the receipt open. " : "") +
      "Check Health and the restart journal. Do not repeat the restart.");
    throw new Error("VKodex restart is not confirmed. Inspect the supervisor and restart journal before any further action.");
  }
}

await main().catch(error => { process.stderr.write(`${error instanceof Error ? error.message : "Controlled restart failed"}\n`); process.exitCode = 1; });
