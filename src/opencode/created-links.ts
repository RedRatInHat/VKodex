import path from "node:path";
import { lstat, readFile, readdir } from "node:fs/promises";
import { z } from "zod";
import { MAX_PILOT_CONNECTIONS, pilotPin, pinHash, type PilotPin } from "./pilot.js";
import { readControl } from "./connection-control.js";
import { projectAllows } from "./capabilities.js";

type Hooks = { dispose?: () => Promise<void>; event?: (raw: unknown) => Promise<void> };
type Connect = (pin: PilotPin, pairing: string) => Promise<Hooks>;
const approval = z.object({ approval: z.string(), pin: pilotPin }).strict();
const prefix = "opencode-pilot-";

// Only the local operator can add an approval beneath the protected stage.
// A child cannot provide a project, executable, relay, or another child.
export function approvedChildren(root: string, parent: PilotPin) {
  const owner = parent.ownerText;
  if (!owner?.createSession || parent.expires !== null || "receipt" in parent.witness)
    throw Error("Missing project grant");
  const digest = pinHash(parent);
  const { peerId, ownerId, groupId, ...capabilities } = owner;
  async function ids(strict = false) {
    const entries = await readdir(root, { withFileTypes: true }).catch(error => {
      if (strict) throw error;
      return [];
    });
    if (strict && entries.some(e => e.name.startsWith(prefix) &&
        (!e.isDirectory() || e.isSymbolicLink() || !z.string().uuid().safeParse(e.name.slice(prefix.length)).success)))
      throw Error("Invalid OpenCode child registration");
    return new Set(entries.filter(e => e.isDirectory() && !e.isSymbolicLink() && e.name.startsWith(prefix))
      .map(e => e.name.slice(prefix.length)).filter(id => z.string().uuid().safeParse(id).success).sort());
  }
  async function read(id: string) {
    const dir = path.join(root, prefix + z.string().uuid().parse(id));
    if (!(await lstat(dir)).isDirectory()) return;
    const revoked = await lstat(path.join(dir, "stopped")).then(() => true,
      (e: NodeJS.ErrnoException) => e.code !== "ENOENT");
    if (revoked) return;
    const control = readControl(path.join(dir, "ready-" + id));
    const file = path.join(dir, "approval-" + id + ".json");
    const st = await lstat(file);
    if (!st.isFile() || st.isSymbolicLink() || st.nlink !== 1 || st.size > 64_000) return;
    const record = approval.parse(JSON.parse(await readFile(file, "utf8")));
    const { pin } = record;
    const { target, witness, ownerText } = pin;
    if (record.approval !== digest || !("receipt" in witness) || witness.receipt.ticket.id !== id ||
        ownerText?.source !== id || ownerText.ownerId !== ownerId || ownerText.groupId !== groupId ||
        ownerText.peerId === peerId || !projectAllows(capabilities, ownerText) || witness.fromSessionID !== parent.target.sessionID ||
        witness.selection.agent !== parent.witness.selection.agent ||
        witness.selection.model.providerID !== parent.witness.selection.model.providerID ||
        witness.selection.model.modelID !== parent.witness.selection.model.modelID ||
        target.directory !== parent.target.directory || target.projectID !== parent.target.projectID ||
        target.version !== parent.target.version) return;
    return { control, pin, pairing: path.join(dir, "private") };
  }
  return { ids, read };
}

export function createdLinks(root: string, parent: PilotPin, connect: Connect) {
  const children = approvedChildren(root, parent);
  const active = new Map<string, { generation: string; hooks: Hooks }>();
  let stopped = false;
  async function detach(id: string) {
    const previous = active.get(id);
    active.delete(id);
    await previous?.hooks.dispose?.().catch(() => {});
  }
  async function load(id: string) {
    const child = await children.read(id);
    if (!child?.control.enabled) return detach(id);
    const { control, pin, pairing } = child;
    const generation = control.revision + ":" + pinHash(pin);
    if (active.get(id)?.generation === generation) return;
    await detach(id);
    if (stopped) return;
    const hooks = await connect(pin, pairing);
    if (stopped) await hooks.dispose?.();
    else active.set(id, { generation, hooks });
  }
  return {
    async refresh() {
      if (stopped) return;
      const ids = await children.ids();
      for (const id of active.keys()) if (!ids.has(id)) await detach(id);
      for (const id of ids) {
        if (stopped) break;
        if (active.size >= MAX_PILOT_CONNECTIONS - 1 && !active.has(id)) continue;
        try { await load(id); } catch { await detach(id); }
      }
    },
    async event(raw: unknown) {
      await Promise.all([...active].map(async ([id, connection]) => {
        try { await connection.hooks.event?.(raw); } catch {
          if (active.get(id) === connection) await detach(id);
        }
      }));
    },
    async dispose() {
      stopped = true;
      await Promise.all([...active.keys()].map(detach));
    },
  };
}
