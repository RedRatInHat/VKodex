import { fork, type ChildProcess, type ForkOptions } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { DesktopRequests } from "./interaction.js";
import { bindPilotChild } from "./pilot-ipc.js";
import { pilotPin, pinCurrent, pinHash, type PilotPin, type PluginHost } from "./pilot.js";

export type DesktopLoader = {
  pin: PilotPin; pairing: string; executable: string; relay: string; relaySha256: string;
};

// The worker is resolved relative to import.meta.url. Pin the complete set,
// including the module type, and disallow a sibling .ts selecting source mode.
export async function relayDigest(relay: string) {
  const directory = path.dirname(relay);
  const expected = ["managed-worker-powershell-worker.js", "package.json", "relay.mjs"];
  const root = await lstat(directory);
  if (!root.isDirectory() || root.isSymbolicLink() || path.basename(relay) !== "relay.mjs" ||
    JSON.stringify((await readdir(directory)).sort()) !== JSON.stringify(expected))
    throw Error("Unexpected OpenCode relay layout");
  const digest = createHash("sha256");
  for (const name of expected) {
    const file = path.join(directory, name);
    const meta = await lstat(file);
    if (!meta.isFile() || meta.isSymbolicLink() || meta.nlink !== 1 || !meta.size || meta.size > 8_000_000)
      throw Error("Invalid OpenCode relay component");
    digest.update(createHash("sha256").update(await readFile(file)).digest());
  }
  return digest.digest("hex");
}

// The trusted project entry supplies fixed absolute paths. Incoming VK data
// cannot select an executable, project, environment or session.
export function desktopPilot(options: DesktopLoader) {
  const pin = pilotPin.parse(options.pin);
  const { pairing, executable, relay, relaySha256 } = options;
  if (![pairing, executable, relay].every(p => /^[A-Za-z]:[\\/]/u.test(p)) ||
    path.basename(executable).toLowerCase() !== "node.exe" || !/^[a-f0-9]{64}$/u.test(relaySha256))
    throw Error("Invalid pilot loader");
  return async (host: PluginHost) => {
    const allowed = () => process.platform === "win32" && pinCurrent(pin) &&
      (pin.expires === null || (process.pid === pin.pid && process.ppid === pin.ppid)) &&
      host.project.id === pin.target.projectID && path.isAbsolute(host.directory) && !path.relative(pin.target.directory, host.directory);
    if (!allowed()) return {};
    // Only Desktop observes permission events. A replacement relay has a
    // new epoch but the same live tools. Never share this across loaders.
    const observations = pin.ownerText ? new DesktopRequests(pin.target.sessionID) : undefined;
    let disposed = false, attempts = 0;
    let child: ChildProcess | undefined;
    let active: ReturnType<typeof bindPilotChild> | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const dispose = async () => {
      disposed = true;
      clearTimeout(timer);
      await active?.dispose();
      if (child?.connected) child.disconnect();
    };
    const start = async () => {
      if (disposed || child || !allowed()) return;
      try {
        if (await relayDigest(relay) !== relaySha256 || disposed || !allowed()) return;
        const launch: ForkOptions & { windowsHide: true } = { cwd: path.dirname(relay), execPath: executable, execArgv: [],
          stdio: ["ignore", "ignore", "ignore", "ipc"], windowsHide: true, env: { SystemRoot: process.env.SystemRoot } };
        const next = fork(relay, [pairing, pinHash(pin)], launch);
        child = next;
        next.once("error", () => { if (next.connected) next.disconnect(); });
        next.once("close", () => {
          if (child !== next) return;
          child = undefined;
          active = undefined;
          if (disposed || !allowed()) return;
          // No commands survive a disconnect. The new epoch must still
          // attach from the bridge checkpoint and verify live history.
          attempts = Math.min(15, attempts + 1);
          timer = setTimeout(() => { void start(); }, 2000 * attempts);
          timer.unref();
        });
        // Count consecutive connection failures, not successful bridge restarts.
        active = bindPilotChild(host, pin, next, () => { if (child === next) attempts = 0; }, observations);
      } catch { await dispose(); }
    };
    await start();
    return { event: async (event: unknown) => {
      if (disposed || !allowed()) return;
      if (active && child?.connected) await active.event(event);
      else observations?.event(event);
    }, dispose };
  };
}
