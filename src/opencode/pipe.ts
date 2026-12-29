import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { lstat } from "node:fs/promises";
import { lstatSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { createServer, connect, type TLSSocket } from "node:tls";
import { z } from "zod";
import { DefaultFilesystem, WindowsDpapiProtector } from "../desktop/managed-worker-private-state.js";
import { readWindowsProcessIdentityAsync, readWindowsProcessPair } from "../desktop/windows-process-identity.js";
import { PilotClient } from "./pilot-client.js";
import { readControl, type ConnectionControl } from "./connection-control.js";
import { inputTransition, MAX_PILOT_CONNECTIONS, permitsInput, pilotHello, pilotPin, pinCurrent, pinHash, renewalForPin } from "./pilot.js";
import { hasInputCapabilities } from "./capabilities.js";
import { protectedText } from "../lib/text.js";
import type { OpenCodePilot } from "./router.js";
import { catalogConflicts } from "./catalog.js";
import { approvedChildren } from "./created-links.js";

// One Windows commissioning, separate from both providers' credentials.
// The inherited child and the bridge read the same user-protected local pin.
// Only the pin's hash crosses the inherited channel. No TCP listener.
const positive = z.number().int().positive().safe();
const identity = z.object({ pid: positive, birthTicks: z.string().regex(/^\d{1,24}$/) }).strict();
const markers = z.array(z.string().min(1).max(2048)).max(32);
const config = z.object({ pin: pilotPin, host: identity, app: identity, source: z.string().uuid(),
  activation: z.string().uuid().optional(),
  peerId: positive.refine(v => v > 2_000_000_000), replies: markers, staged: z.literal(true).optional(),
  directoryId: z.string().regex(/^\d+:\d+$/u).optional() }).strict()
  .refine(pair => !pair.directoryId || !!pair.staged &&
    (pair.pin.expires === null || !!pair.pin.witness.prefixIds?.length || !!pair.pin.renewal))
  .refine(pair => !!pair.directoryId || (!pair.pin.renewal && pair.pin.expires !== null))
  .refine(pair => !!pair.activation === (pair.pin.expires === null))
  .refine(pair => pair.pin.ownerText ? pair.staged === true && pair.replies.length === 0 &&
    pair.pin.ownerText.source === pair.source && pair.pin.ownerText.peerId === pair.peerId : pair.replies.length > 0);
type Pair = z.infer<typeof config>;
const programs = z.object({ host: z.string().min(1), app: z.string().min(1) }).strict();
const sealed = z.object({ config, programs: programs.optional(), secret: z.string().regex(/^[a-f0-9]{64}$/),
  textProcess: z.object({ pid: positive, ppid: positive, beforeCreation: z.literal(true).optional(),
    beforeInputs: z.literal(true).optional() }).strict().optional() })
  .strict().refine(pair => !pair.textProcess?.beforeCreation || pair.config.pin.ownerText?.createSession)
  .refine(pair => !pair.textProcess?.beforeInputs || pair.config.pin.ownerText?.files || pair.config.pin.ownerText?.compact)
  .refine(pair => (pair.config.pin.expires === null) === !!pair.programs &&
    (!pair.textProcess || (pair.programs && pair.config.pin.renewal && pair.config.pin.ownerText?.models)));
const file = "opencode-pilot.v1.dpapi";


// Compare identities in the Node operator, relay and bridge. The Desktop
// plugin separately verifies the project/session identity supplied by its SDK.
export function directoryId(directory: string) {
  checkPath(directory);
  const stat = lstatSync(directory, { bigint: true });
  if (!stat.isDirectory() || !stat.ino || path.relative(directory, realpathSync.native(directory)))
    throw Error("Changed OpenCode project");
  return String(stat.dev) + ":" + String(stat.ino);
}

function programId(image: string) {
  const stat = lstatSync(image, { bigint: true });
  const resolved = realpathSync.native(image);
  if (!stat.isFile() || !stat.ino || path.relative(image, resolved))
    throw Error("Changed Desktop image");
  return JSON.stringify([resolved.toLowerCase(), String(stat.dev), String(stat.ino)]);
}

export async function inspectPilotHost(pid: number) {
  const { host, app } = await readWindowsProcessPair(pid);
  return {
    host: { pid: host.pid, birthTicks: host.birthTicks },
    app: { pid: app.pid, birthTicks: app.birthTicks },
    programs: { host: programId(host.image), app: programId(app.image) },
  };
}

// At commissioning record both programs from the actual parent-child pair.
// Later the application may be offline when the gateway starts. Authenticate
// a new incarnation on both sides only when the local relay connects.
async function verifyHost(pid: number, expected: z.infer<typeof programs> | Pair) {
  const { host, app, programs: observed } = await inspectPilotHost(pid);
  if ("pin" in expected) {
    if (host.pid !== expected.host.pid || app.pid !== expected.app.pid ||
      host.birthTicks !== expected.host.birthTicks || app.birthTicks !== expected.app.birthTicks)
      throw Error("Changed Desktop process");
  } else if (observed.host !== expected.host || observed.app !== expected.app) throw Error("Changed Desktop program");
  return observed;
}

async function validate(pair: Pair) {
  const { pin, app, host } = pair;
  if (pair.directoryId && directoryId(pin.target.directory) !== pair.directoryId) throw Error("Project replaced");
  if (pin.pid !== host.pid || pin.ppid !== app.pid || app.pid === host.pid || !pinCurrent(pin))
    throw Error("Invalid pilot");
  if (pin.expires === null) return;
  const [a, b] = await Promise.all([readWindowsProcessIdentityAsync(host.pid), readWindowsProcessIdentityAsync(app.pid)]);
  if (a?.birthTicks !== host.birthTicks || b?.birthTicks !== app.birthTicks) throw Error("Changed pilot");
}

function checkPath(directory: string) {
  if (process.platform !== "win32" || !/^[a-z]:[\\/]/i.test(directory) ||
    path.resolve(directory) !== path.normalize(directory) || path.dirname(directory) === directory)
    throw Error("Invalid pilot location");
}

// Deliberately not exposed to VK. Never rotate/replace a live operator pin.
export async function commission(directory: string, value: unknown,
  original?: { directory: string; activation: string; approval: string; addCreation?: true; changeInputs?: true }): Promise<void> {
  checkPath(directory);
  const pair = config.parse(value);
  await validate(pair);
  const approved = pair.pin.expires === null ? await verifyHost(pair.host.pid, pair) : undefined;
  // Only a verified predecessor can supply the historical process IDs.
  // Recompute the complete old pin from the candidate before sealing it.
  let textProcess;
  if (original?.changeInputs) {
    if (original.addCreation || !approved) throw Error("Invalid input upgrade");
    const prior = await verifyInputUpgrade(original.directory, original.approval, original.activation, pair.host.pid);
    textProcess = inputTransition(prior.pin, prior.history, pair.pin);
  } else if (original?.addCreation) {
    const prior = await verifyCreationUpgrade(original.directory, original.approval, original.activation, pair.host.pid);
    const { pin } = pair;
    if (!approved || !pin.ownerText?.createSession || !pin.ownerText.models || !pin.renewal ||
        pinHash({ ...pin, ...prior.process, ownerText: { ...pin.ownerText, createSession: undefined } }) !== original.approval)
      throw Error("Changed creation upgrade scope");
    textProcess = { ...prior.history, beforeCreation: true as const };
  } else if (original) {
    textProcess = await verifyModelSource(original.directory, original.approval, original.activation, pair.host.pid);
    if (!approved || renewalForPin(pair.pin, textProcess)?.textWindow !== original.approval)
      throw Error("Changed model upgrade scope");
  }
  const fs = new DefaultFilesystem();
  await fs.ensureProtectedDirectory(directory);
  const raw = Buffer.from(JSON.stringify({ config: pair, programs: approved, textProcess,
    secret: randomBytes(32).toString("hex") }));
  try {
    const blob = await new WindowsDpapiProtector().protect(raw);
    await fs.writeExclusive(path.join(directory, file), blob);
  } finally { raw.fill(0); }
}

// The local stop marker and the project loader are independent of the
// gateway's event loop. Recheck at the point of use, including delivery.
function permitted(directory: string, pair: Pair): boolean {
  if (!pinCurrent(pair.pin)) return false;
  if (!pair.staged) return true;
  try {
    return (!pair.directoryId || directoryId(pair.pin.target.directory) === pair.directoryId) &&
      path.basename(directory) === "private" &&
      path.basename(path.dirname(directory)) === "opencode-pilot-" + pair.source &&
      lstatSync(path.join(directory, file)).isFile() &&
      !lstatSync(path.join(path.dirname(directory), "stopped"), { throwIfNoEntry: false });
  } catch { return false; }
}

async function readPair(directory: string, signal?: AbortSignal) {
  checkPath(directory);
  const fs = new DefaultFilesystem();
  if (!(await lstat(directory)).isDirectory()) throw Error("Invalid pilot location");
  signal?.throwIfAborted();
  await fs.ensureProtectedDirectory(directory);
  signal?.throwIfAborted();
  const target = path.join(directory, file);
  if ((await lstat(target)).nlink !== 1) throw Error("Invalid pilot pin");
  signal?.throwIfAborted();
  const blob = await fs.readProtectedFile(target);
  signal?.throwIfAborted();
  const raw = await new WindowsDpapiProtector().unprotect(blob);
  try {
    signal?.throwIfAborted();
    const pair = sealed.parse(JSON.parse(Buffer.from(raw).toString("utf8")));
    await validate(pair.config);
    signal?.throwIfAborted();
    if (!permitted(directory, pair.config)) throw Error("Revoked pilot");
    const ready = pair.config.activation && path.join(path.dirname(directory), "ready-" + pair.config.activation);
    if (ready) readControl(ready);
    return { settings: pair.config, approved: pair.programs, textProcess: pair.textProcess, ready, key: Buffer.from(pair.secret, "hex"),
      pipe: "\\\\.\\pipe\\vkodex-opencode-" + pair.config.source };
  } finally { raw.fill(0); }
}

// Local preflight. Confirm that the visible historical approval and the
// protected registration agree. A later Desktop may use a different PID.
// Only the program identities are checked here, not a live SDK session.
export async function verifyModelSource(directory: string, approval: string, activation: string, hostPid: number) {
  return (await verifySource(directory, approval, activation, hostPid, "model")).process;
}

export async function verifyCreationSource(directory: string, approval: string, activation: string, hostPid: number) {
  return (await verifySource(directory, approval, activation, hostPid, "creation")).process;
}

export async function verifyCreationUpgrade(directory: string, approval: string, activation: string, hostPid: number) {
  const { process, history } = await verifySource(directory, approval, activation, hostPid, "add-creation");
  if (!history || history.beforeCreation || history.beforeInputs) throw Error("Missing original text process");
  return { process, history };
}

export async function verifyInputUpgrade(directory: string, approval: string, activation: string, hostPid: number) {
  const { pin, history, revision, recheck } = await verifySource(directory, approval, activation, hostPid, "change-inputs");
  if (!history) throw Error("Missing original text process");
  return { pin, history, revision, recheck };
}

// A protocol-only update cannot add a grant or substitute a different root.
export async function verifyProtocolSource(root: string, approval: string, activation: string, hostPid: number) {
  const { pin, revision, recheck } = await verifySource(path.join(root, "private"), approval, activation, hostPid, "protocol");
  const children = await verifiedChildren(root, pin, hostPid);
  const registrations = [{ pin, revision, recheck }, ...children];
  // A saved control can detect revocation, but not a newly paired session.
  // Check the complete set again immediately before each journal comparison.
  async function recheckRegistrations() {
    const current = await verifiedChildren(root, pin, hostPid);
    if (current.length !== children.length || current.some((child, index) =>
      child.revision !== children[index]!.revision || pinHash(child.pin) !== pinHash(children[index]!.pin)))
      throw Error("Changed OpenCode protocol registrations");
    for (const registration of registrations) registration.recheck();
  }
  return { registrations, recheckRegistrations };
}

// Operator rotations must account for every prior approval. A partial
// directory read is safe for startup discovery but never for a transfer.
export async function verifiedChildren(root: string, parent: Pair["pin"], hostPid: number) {
  if (!parent.ownerText?.createSession) return [];
  const children = approvedChildren(root, parent);
  const ids = await children.ids(true);
  if (ids.size >= MAX_PILOT_CONNECTIONS) throw Error("Too many OpenCode registrations");
  const result = [];
  for (const id of ids) {
    const child = await children.read(id);
    if (!child?.control.enabled) throw Error("Inactive OpenCode child registration");
    const source = await verifySource(child.pairing, pinHash(child.pin), id, hostPid, "child");
    if (source.revision !== child.control.revision) throw Error("Changed OpenCode child control");
    result.push({ pin: source.pin, revision: source.revision, recheck: source.recheck });
  }
  const finalIds = await children.ids(true);
  if (ids.size !== finalIds.size || [...ids].some(id => !finalIds.has(id)))
    throw Error("Changed OpenCode child registrations");
  return result;
}

async function verifySource(directory: string, approval: string, activation: string, hostPid: number,
  use: "model" | "creation" | "add-creation" | "change-inputs" | "child" | "protocol") {
  const pair = await readPair(directory);
  try {
    const { settings, approved, ready } = pair;
    const { renewal, ownerText } = settings.pin;
    const granted = use === "protocol" ? ownerText && !("receipt" in settings.pin.witness) :
      use === "child" ? "receipt" in settings.pin.witness && settings.source === activation :
      use === "change-inputs" ? renewal && ownerText?.models :
      use === "model" ? renewal && !ownerText?.models :
      use === "add-creation" ? renewal && ownerText?.models && !ownerText.createSession : ownerText?.createSession;
    if (!approved || !ready || !settings.directoryId || !granted ||
        settings.activation !== activation || pinHash(settings.pin) !== approval)
      throw Error("Changed OpenCode registration");
    const control = readControl(ready);
    if (!control.enabled) throw Error("Disabled OpenCode registration");
    await verifyHost(hostPid, approved);
    const recheck = () => {
      const current = readControl(ready);
      if (!permitted(directory, settings) || !current.enabled || current.revision !== control.revision)
        throw Error("Changed OpenCode registration");
    };
    recheck();
    return { process: { pid: settings.pin.pid, ppid: settings.pin.ppid }, history: pair.textProcess,
      pin: settings.pin, revision: control.revision, recheck };
  } finally { pair.key.fill(0); }
}

// No certificate-based fallback: both endpoints must know the independently
// provisioned key. Neither side sends that key or accepts unauthenticated JSON.
const cipher = "DHE-PSK-AES256-GCM-SHA384";
const tls = { ciphers: cipher, minVersion: "TLSv1.2", maxVersion: "TLSv1.2" } as const;
const limit = 3_000_000;

function transport(socket: TLSSocket, receive: (value: unknown) => void) {
  if (socket.getCipher().name !== cipher || socket.isSessionReused()) throw Error("Invalid transport");
  let pending = Buffer.alloc(0);
  socket.on("data", (chunk: Buffer) => {
    try {
      if (pending.length + chunk.length > limit + 65_536) throw Error("Oversized pilot frame");
      pending = Buffer.concat([pending, chunk]);
      let end: number;
      while ((end = pending.indexOf(10)) !== -1) {
        if (end > limit) throw Error("Oversized pilot frame");
        const frame: unknown = JSON.parse(pending.subarray(0, end).toString("utf8"));
        pending = pending.subarray(end + 1);
        receive(frame);
      }
    } catch { socket.destroy(); }
  });
  return (value: unknown) => {
    const body = Buffer.from(JSON.stringify(value) + "\n");
    if (socket.destroyed || body.length > limit || socket.writableLength > limit) throw Error("Pilot unavailable");
    socket.write(body);
  };
}

// Each loaded pair reserves a listener and holds a key. Bound only the
// local listener pool, independently of catalog size and VK keyboards.
export { MAX_PILOT_CONNECTIONS };

export function pilotDirectories(single?: string, list?: string): string[] {
  if (single && list) throw Error("Conflicting OpenCode configuration");
  const dirs = list ? JSON.parse(list) as unknown : single ? [single] : [];
  return z.array(z.string().min(1)).min(1).max(MAX_PILOT_CONNECTIONS).parse(dirs);
}

type LoadedPair = Awaited<ReturnType<typeof readPair>>;
type Origin = { index: number; pin: string };
type PilotPath = { directory: string; origin?: Origin };

export async function openPilotSet(directories: readonly string[], deadline = AbortSignal.timeout(10_000)) {
  if (!directories.length || directories.length > MAX_PILOT_CONNECTIONS) throw Error("Invalid OpenCode pilot paths");
  const paths = directories.map(d => path.resolve(d).toLowerCase());
  const collisions = new Set<number>();
  paths.forEach((p, i) => { if (paths.indexOf(p) !== paths.lastIndexOf(p)) collisions.add(i); });
  // The gateway also serves Codex. Give all optional Windows checks one
  // startup window, with at most two outstanding checks. Only this function
  // opens listeners, after validating the complete set of ready slots.
  const slots: (PilotPath & { index: number; pair: LoadedPair })[] = [];
  const candidates: PilotPath[] = directories.map(directory => ({ directory }));
  // The other reader can reach the end before discovery appends children.
  // An exhausted array iterator would permanently lose those registrations.
  let next = 0;
  // Append only to the existing bounded startup queue. An approval is a
  // locator, never a substitute for opening the independent protected pair.
  const discover = async (index: number, directory: string, parent: Pair) => {
    if (!parent.pin.ownerText?.createSession || !parent.activation || !parent.directoryId ||
        collisions.has(index) || candidates.length >= MAX_PILOT_CONNECTIONS) return;
    const children = approvedChildren(path.dirname(directory), parent.pin);
    for (const id of await children.ids()) {
      if (deadline.aborted || candidates.length >= MAX_PILOT_CONNECTIONS) return;
      const child = await children.read(id).catch(() => undefined);
      if (!child || deadline.aborted || candidates.length >= MAX_PILOT_CONNECTIONS) continue;
      const normalized = path.resolve(child.pairing).toLowerCase();
      if (paths.includes(normalized)) continue;
      paths.push(normalized);
      candidates.push({ directory: child.pairing, origin: { index, pin: pinHash(child.pin) } });
    }
  };
  const load = async () => {
    while (next < candidates.length) {
      const index = next++;
      const { directory, origin } = candidates[index]!;
      if (deadline.aborted) return;
      if (paths.indexOf(paths[index]!) !== index) continue;
      try {
        const pair = await readPair(directory, deadline);
        if (deadline.aborted) { pair.key.fill(0); return; }
        if (origin && (pair.settings.activation !== pair.settings.source ||
            pinHash(pair.settings.pin) !== origin.pin)) { pair.key.fill(0); continue; }
        slots[index] = { index, directory, pair, ...(origin && { origin }) };
        if (!origin) await discover(index, directory, pair.settings);
      } catch { /* Missing/revoked slots do not grant access. */ }
    }
  };
  if (!deadline.aborted) {
    let stop!: () => void;
    const expired = new Promise<void>(resolve => { stop = resolve; });
    deadline.addEventListener("abort", stop, { once: true });
    try { await Promise.race([Promise.all([load(), load()]), expired]); }
    finally { deadline.removeEventListener("abort", stop); }
  }
  const prepared = slots.filter(Boolean);
  try {
    const conflicts = !prepared.length ? [] : catalogConflicts(prepared.map(({ pair: { settings } }) => ({
      peerId: settings.peerId, source: settings.source, target: settings.pin.target,
    })));
    for (const i of conflicts) collisions.add(prepared[i]!.index);
  } catch (error) {
    for (const { pair } of prepared) pair.key.fill(0);
    throw error;
  }
  const handles: Awaited<ReturnType<typeof listen>>[] = [];
  const opened = new Map<number, OpenCodePilot>();
  for (const { index, directory, pair, origin } of prepared) {
    if (collisions.has(index)) { pair.key.fill(0); continue; }
    try {
      const parent = origin && opened.get(origin.index);
      if (!permitted(directory, pair.settings) || (origin && !parent?.authorized?.())) throw Error("Expired pilot");
      const handle = await listen(directory, pair, parent);
      handles.push(handle);
      opened.set(index, handle.pilot);
    } catch { pair.key.fill(0); }
  }
  return {
    pilots: handles.map(handle => handle.pilot),
    unavailable: candidates.length - handles.length,
    conflicts: collisions.size,
    onChange(wake: (source: string) => void) {
      for (const handle of handles) handle.onChange(() => wake(handle.pilot.source));
    },
    close() { for (const handle of handles) handle.close(); },
  };
}

export async function openPilot(directory: string) {
  return listen(directory, await readPair(directory));
}

async function listen(directory: string, { settings, approved, textProcess, ready, key, pipe }: LoadedPair,
  parent?: OpenCodePilot) {
  const { source, peerId, pin } = settings;
  // An extended child is read through its approving project so a direct
  // path cannot bypass the project's scope or revocation.
  if (!parent && "receipt" in pin.witness && pin.ownerText && hasInputCapabilities(pin.ownerText)) {
    key.fill(0);
    throw Error("Missing OpenCode project approval");
  }
  const sockets = new Set<TLSSocket>();
  let current: PilotClient | undefined;
  let closed = false, conflict = false;
  const authorized = () => !closed && permitted(directory, settings) && (!parent || !!parent.authorized?.());
  let wake = () => {};
  const control: ConnectionControl | undefined = ready ? {
    state: () => readControl(ready),
    set(expected, enabled) {
      const before = readControl(ready);
      if (!authorized() || before.revision !== expected || before.enabled === enabled)
        throw Error("Stale OpenCode control");
      const revision = randomUUID();
      const next = ready + "." + revision;
      writeFileSync(next, JSON.stringify({ enabled, revision }), { flag: "wx", mode: 0o600, flush: true });
      renameSync(next, ready);
      if (!enabled) conflict = false;
      for (const socket of sockets) socket.destroy();
      current?.close();
      current = undefined;
      wake();
    },
  } : undefined;
  const enabled = () => {
    try { return authorized() && !conflict && (!control || control.state().enabled) &&
      (!parent || !!parent.control?.state().enabled); }
    catch { return false; }
  };
  const server = createServer({ ...tls, dhparam: "auto", handshakeTimeout: 5000,
    pskCallback: (_, id) => id === source && enabled() ? key : null }, socket => {
    socket.on("error", () => socket.destroy());
    if (!enabled()) return void socket.destroy();
    if ([...sockets].some(other => !other.destroyed)) {
      conflict = true;
      current?.close();
      for (const other of sockets) other.destroy();
      socket.destroy();
      wake();
      return;
    }
    sockets.add(socket);
    const timeout = setTimeout(() => socket.destroy(), approved ? 12_000 : 5000);
    let verifying = false;
    let client: PilotClient | undefined;
    socket.on("close", () => {
      clearTimeout(timeout);
      sockets.delete(socket);
      if (client === current) current = undefined;
      client?.close();
      wake();
    });
    try {
      const post = transport(socket, value => {
        if (verifying || !enabled()) return void socket.destroy();
        if (!client) {
          const hello = pilotHello.parse(value);
          verifying = true;
          const admit = async () => {
            if (approved) await verifyHost(hello.pid, approved);
            if (socket.destroyed || !enabled() || current) return void socket.destroy();
            client = new PilotClient(hello, post, () => wake(), 15_000, approved ? hello.pid : pin.pid, () => socket.destroy());
            clearTimeout(timeout);
            verifying = false;
            current = client;
            wake();
          };
          void admit().catch(() => socket.destroy());
        } else client.receive(value);
      });
    } catch { socket.destroy(); }
  });
  server.maxConnections = 4;
  server.on("tlsClientError", (_, socket) => socket.destroy());
  const close = () => {
    closed = true;
    current?.close();
    current = undefined;
    for (const socket of sockets) socket.destroy();
    if (server.listening) server.close();
    key.fill(0);
  };
  server.on("error", close);
  server.listen({ path: pipe, readableAll: false, writableAll: false });
  await once(server, "listening");
  const expiry = pin.expires === null ? undefined : setTimeout(close, pin.expires - Date.now());
  expiry?.unref();
  const pilot: OpenCodePilot = {
    peerId, source, target: pin.target, authorized, conflicting: () => conflict, connection: () => enabled() ? current : undefined,
    ...(control ? { control } : {}),
    ...("receipt" in pin.witness ? { creation: pin.witness.receipt } : {}),
    ...(parent && { projectParent: { source: parent.source, peerId: parent.peerId, sessionID: parent.target.sessionID } }),
    ...(pin.renewal ? { renewal: renewalForPin(pin, textProcess)! } : {}),
    ...(pin.ownerText ? { ownerText: pin.ownerText } : {}),
    permitsInput: text => permitsInput(pin, text),
    permitsOutput: text => pin.ownerText ? !protectedText(text) : settings.replies.includes(text),
  };
  return { pilot, onChange(fn: () => void) { wake = fn; }, close() { clearTimeout(expiry); close(); } };
}

export async function relay(directory: string, digest: string) {
  if (!process.send || !process.connected) throw Error("Missing inherited channel");
  const first = once(process, "message");
  const { settings, approved, ready, key, pipe } = await readPair(directory);
  const decision = ready ? readControl(ready) : undefined;
  if (decision && !decision.enabled) throw Error("OpenCode disconnected");
  if (digest !== pinHash(settings.pin) || (!approved && settings.pin.pid !== process.ppid))
    throw Error("Wrong parent");
  if (approved) await verifyHost(process.ppid, approved);
  const hello = pilotHello.parse((await first)[0]);
  const available = () => {
    if (!permitted(directory, settings)) return false;
    if (!ready) return true;
    const current = readControl(ready);
    return current.enabled && current.revision === decision?.revision;
  };
  if (hello.pid !== process.ppid || !process.connected || !available()) throw Error("Wrong pilot");
  const socket = connect({ ...tls, path: pipe,
    pskCallback: () => ({ psk: key, identity: settings.source }), checkServerIdentity: () => undefined });
  const close = () => {
    key.fill(0);
    socket.destroy();
    if (process.connected) process.disconnect();
  };
  process.once("disconnect", close);
  socket.once("close", close);
  socket.on("error", close);
  socket.setTimeout(5000, close);
  await once(socket, "secureConnect");
  socket.setTimeout(0);
  if (!socket.authorized || !process.connected) return close();
  const post = transport(socket, frame => {
    if (!process.send || !process.connected || !available()) return close();
    process.send(frame as object, (error: Error | null) => { if (error) close(); });
  });
  process.on("message", data => { try { post(data); } catch { close(); } });
  post(hello);
}
