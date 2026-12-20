import { randomUUID } from "node:crypto";
import { lstat, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { desktopPilot, type DesktopLoader } from "./desktop-plugin.js";
import { creationPolicy } from "./creation.js";
import { createdLinks } from "./created-links.js";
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

type Hooks = { dispose?: () => Promise<void>; event?: (raw: unknown) => Promise<void> };

function matchesProject(stage: Stage, host: PluginHost) {
  return process.platform === "win32" && host.project.id === (stage.existing?.projectID ?? "global") &&
    path.isAbsolute(host.directory) && !path.relative(stage.project, host.directory);
}

// Desktop can restore the project before the operator knows the new host PID.
// Only the two process IDs come from the local registration. The module,
// project, session, relay and pairing path stay fixed in the installed bundle.
export function nextStartPlugin(stage: Stage) {
  return async (host: PluginHost) => {
    if (!stage.existing || !matchesProject(stage, host)) return {};
    const policy = creationPolicy();
    const registration = path.join(stage.root, "stage.json");
    const stopped = path.join(stage.root, "stopped");
    let active: Hooks | undefined;
    let disposed = false;
    let timer: NodeJS.Timeout | undefined;
    const dispose = async () => {
      disposed = true;
      clearTimeout(timer);
      await active?.dispose?.();
    };
    const load = async () => {
      if (disposed || !matchesProject(stage, host) || await exists(stopped)) return;
      // The writer flushes stage.json before publishing this marker.
      if (!await exists(path.join(stage.root, "stage-ready"))) {
        if (!disposed) timer = setTimeout(() => { void load().catch(dispose); }, 500).unref();
        return;
      }
      const meta = await lstat(registration);
      if (!meta.isFile() || meta.nlink !== 1 || meta.size > 64_000) return;
      const identity = z.object({ pid: z.number().int().positive() });
      const pair = z.object({ host: identity, app: identity }).parse(JSON.parse(await readFile(registration, "utf8")));
      if (disposed) return;
      active = await projectPlugin({ ...stage, pid: pair.host.pid, ppid: pair.app.pid }, policy)(host);
      if (disposed) await active.dispose?.();
    };
    await load().catch(dispose);
    return { config: policy.config, event: async (raw: unknown) => { if (!disposed) await active?.event?.(raw); }, dispose };
  };
}

// This module is bundled for one project. Previously existing sessions are
// pinned before activation, including their history prefix. Until local pairing
// the loader never calls the SDK, reads a session, or creates a child process.
export function projectPlugin(stage: Stage, initialPolicy?: ReturnType<typeof creationPolicy>) {
  return async (host: PluginHost) => {
    const policy = initialPolicy ?? creationPolicy();
    const original = process.pid === stage.pid && process.ppid === stage.ppid;
    const current = () => matchesProject(stage, host);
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
    let active: Hooks | undefined;
    let approved: ReturnType<typeof pilotPin.parse> | undefined;
    let links: ReturnType<typeof createdLinks> | undefined;
    const connect = (pin: DesktopLoader["pin"], pairing: string) =>
      desktopPilot({ pin, pairing, relay: stage.relay, relaySha256: stage.relaySha256, executable: stage.executable })({
        ...host, privateCreation: () => !stopped && current() && policy.privateOnly(),
      });
    const ready = file("ready-" + token);
    const dispose = async () => {
      stopped = true;
      clearTimeout(timer);
      await links?.dispose();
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
        if (links && (!enabled || !policy.privateOnly())) {
          await links.dispose();
          links = undefined;
        }
        if (!active && enabled && approved && !stopped) {
          active = await connect(approved, stage.pairing);
          if (stopped || await exists(revoke)) return await dispose();
        }
        if (!stopped && enabled && approved?.ownerText?.createSession && policy.privateOnly()) {
          links ??= createdLinks(stage.root, approved, connect);
          await links.refresh();
        }
        if (!stopped) {
          timer = setTimeout(() => { void check(); }, 500);
          timer.unref();
        }
      } catch { await dispose(); }
    };
    void check();
    return { config: policy.config, event: async (raw: unknown) => {
      if (!stopped) await Promise.all([active?.event?.(raw), links?.event(raw)]);
    }, dispose };
  };
}
