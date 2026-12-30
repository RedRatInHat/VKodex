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
  while (Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 1_000));
    const progress = restartProgress(dataDir, request);
    if (!progress) continue;
    if (replacement && replacement !== progress.next.restartInstance)
      throw new Error("VKodex changed instances during restart verification. Check the supervisor and journal.");
    if (progress.complete) {
      process.stdout.write(`VKodex restarted with PID ${progress.next.pid}. Restart receipt verified (${policy}).\n`);
      return;
    }
    if (!replacement) {
      replacement = progress.next.restartInstance;
      deadline = Date.now() + 120_000;
    }
  }
  const current = restartProgress(dataDir, request);
  const status = current && current.next.restartInstance === replacement && !current.complete
    ? "started_recovery_pending" : "restart_unconfirmed";
  await writeFile(path.join(dataDir, "controlled-restart-status.json"), JSON.stringify({
    status, at: Date.now(), oldPid: request.pid, newPid: current?.next.pid, intentId: request.restartInstance,
  }, null, 2) + "\n", { encoding: "utf8", mode: 0o600 });
  throw new Error("VKodex restart is not confirmed. Inspect the supervisor and restart journal before any further action.");
}

await main().catch(error => { process.stderr.write(`${error instanceof Error ? error.message : "Controlled restart failed"}\n`); process.exitCode = 1; });
