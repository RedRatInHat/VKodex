import type { ChildProcess } from "node:child_process";
import type { DesktopRequests } from "./interaction.js";
import { connectPilot, type PilotFrame, type PilotPin, type PluginHost } from "./pilot.js";

// The paired project loader provides its own fresh child with private IPC.
// This module never resolves paths or starts executables from incoming data.
export function bindPilotChild(host: PluginHost, pin: PilotPin, child: ChildProcess,
  onAttached?: () => void, observations?: DesktopRequests) {
  const close = () => { if (child.connected) child.disconnect(); };
  if (!child.pid || !child.connected || !child.channel) throw Error("pilot IPC unavailable");
  function post(payload: object) {
    child.send(payload, error => { if (error) connection.dispose(); });
  }
  const connection = (() => {
    try {
      // The sealed grant retains its original digest. The relay and gateway
      // verify this incarnation against the commissioned program identities.
      const local = pin.expires === null ? { ...pin, pid: process.pid, ppid: process.ppid } : pin;
      return connectPilot(host, local, { available: () => child.connected, close, post(frame: PilotFrame) {
        post(frame);
        if (frame.kind === "attached") onAttached?.();
      } }, observations);
    } catch (error) {
      close();
      throw error;
    }
  })();

  child.once("disconnect", connection.dispose);
  child.once("exit", connection.dispose);
  child.on("error", connection.dispose);
  child.on("message", request => { void connection.receive(request).catch(connection.dispose); });
  try { post(connection.hello); }
  catch (error) { connection.dispose(); throw error; }
  return {
    event: async (raw: unknown) => { connection.event(raw); },
    dispose: async () => { connection.dispose(); },
  };
}
