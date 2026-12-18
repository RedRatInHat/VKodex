import { randomUUID } from "node:crypto";
import { lstat, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { desktopPilot, type DesktopLoader } from "./desktop-plugin.js";
import { readControl } from "./connection-control.js";
import { pinCurrent, pilotPin, type PluginHost } from "./pilot.js";
import { z } from "zod";

type Stage = Omit<DesktopLoader, "pin"> & {
  root: string; project: string; pid: number; ppid: number;
  existing?: { projectID: string; sessionID: string; prefixIds: string[] };
};

async function exists(target: string) {
  try { await lstat(target); return true; }
  catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return false; throw e; }
}

// This module is bundled for one project. Previously existing sessions are
// pinned before activation, including their history prefix. Until local pairing
// the loader never calls the SDK, reads a session, or creates a child process.
export function projectPlugin(stage: Stage) {
  return async (host: PluginHost) => {
    const original = process.pid === stage.pid && process.ppid === stage.ppid;
    const current = () => process.platform === "win32" &&
      host.project.id === (stage.existing?.projectID ?? "global") && path.isAbsolute(host.directory) &&
      !path.relative(stage.project, host.directory);
    if (!current()) return {};
    const file = (name: string) => path.join(stage.root, name);
    let token: string;
    const revoke = file("stopped");
    if (await exists(revoke)) return {};
    const detected = file("detected");
    const reload = await exists(detected);
    try {
      if (reload) {
        const meta = await lstat(detected);
        if (!meta.isFile() || meta.nlink !== 1 || meta.size !== 36) return {};
        token = z.string().uuid().parse(await readFile(detected, "utf8"));
        if (!await exists(file("ready-" + token))) return {};
      } else {
        if (!original) return {};
        token = randomUUID();
        await writeFile(detected, token, { flag: "wx" });
      }
    } catch { return {}; }
    let stopped = false;
    let timer: NodeJS.Timeout | undefined;
    type Hooks = { dispose?: () => Promise<void>; event?: (raw: unknown) => Promise<void> };
    let active: Hooks | undefined;
    let approved: ReturnType<typeof pilotPin.parse> | undefined;
    const ready = file("ready-" + token);
    const dispose = async () => {
      stopped = true;
      clearTimeout(timer);
      await active?.dispose?.();
    };
    const check = async () => {
      try {
        if (stopped || !current() || await exists(revoke)) return await dispose();
        if (!approved && await exists(ready)) {
          const approval = file("approval-" + token + ".json");
          const meta = await lstat(approval);
          if (!meta.isFile() || meta.isSymbolicLink() || meta.nlink !== 1 || meta.size > 64_000) return await dispose();
          const pin = pilotPin.parse(JSON.parse(await readFile(approval, "utf8")));
          if (!pinCurrent(pin) || (pin.expires !== null && (reload || !original)) ||
            pin.pid !== stage.pid || pin.ppid !== stage.ppid ||
            pin.target.directory !== stage.project || pin.target.projectID !== host.project.id ||
            (stage.existing && (pin.target.sessionID !== stage.existing.sessionID ||
              JSON.stringify(pin.witness.prefixIds ?? []) !== JSON.stringify(stage.existing.prefixIds))) ||
            stopped || !current() || await exists(revoke)) return await dispose();
          approved = pin;
        }
        if (approved && !pinCurrent(approved)) return await dispose();
        let enabled = false;
        // The first ready file may still be flushing. Fail closed during
        // an unreadable decision and keep observing the local marker only.
        if (approved) {
          try { enabled = approved.expires !== null || readControl(ready).enabled; }
          catch { enabled = false; }
        }
        if (active && !enabled) {
          await active.dispose?.();
          active = undefined;
        }
        if (!active && enabled && approved && !stopped) {
          active = await desktopPilot({ pin: approved, pairing: stage.pairing, relay: stage.relay,
            relaySha256: stage.relaySha256, executable: stage.executable })(host);
          if (stopped || await exists(revoke)) return await dispose();
        }
        if (!stopped) {
          timer = setTimeout(() => { void check(); }, 500);
          timer.unref();
        }
      } catch { await dispose(); }
    };
    void check();
    return { event: async (raw: unknown) => { if (!stopped) await active?.event?.(raw); }, dispose };
  };
}
