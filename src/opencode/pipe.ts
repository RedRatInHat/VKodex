import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { lstat } from "node:fs/promises";
import { lstatSync, realpathSync } from "node:fs";
import path from "node:path";
import { createServer, connect, type TLSSocket } from "node:tls";
import { z } from "zod";
import { DefaultFilesystem, WindowsDpapiProtector } from "../desktop/managed-worker-private-state.js";
import { readWindowsProcessIdentityAsync } from "../desktop/windows-process-identity.js";
import { PilotClient } from "./pilot-client.js";
import { permitsInput, pilotHello, pilotPin, pinHash } from "./pilot.js";
import { protectedText } from "./text.js";
import type { OpenCodePilot } from "./router.js";
import { checkCatalog } from "./catalog.js";
import { VK_MAX_INLINE_BUTTONS } from "../bridge/contracts.js";

// One bounded Windows commissioning, separate from both providers' credentials.
// The inherited child and the bridge read the same user-protected local pin.
// Only the pin's hash crosses the inherited channel. No TCP listener.
const positive = z.number().int().positive().safe();
const identity = z.object({ pid: positive, birthTicks: z.string().regex(/^\d{1,24}$/) }).strict();
const markers = z.array(z.string().min(1).max(2048)).max(32);
const config = z.object({ pin: pilotPin, host: identity, app: identity, source: z.string().uuid(),
  peerId: positive.refine(v => v > 2_000_000_000), replies: markers, staged: z.literal(true).optional(),
  directoryId: z.string().regex(/^\d+:\d+$/u).optional() }).strict()
  .refine(pair => !pair.directoryId || !!pair.staged && (!!pair.pin.witness.prefixIds?.length || !!pair.pin.renewal))
  .refine(pair => !pair.pin.renewal || !!pair.directoryId)
  .refine(pair => pair.pin.ownerText ? pair.staged === true && pair.replies.length === 0 &&
    pair.pin.ownerText.source === pair.source && pair.pin.ownerText.peerId === pair.peerId : pair.replies.length > 0);
type Pair = z.infer<typeof config>;
const sealed = z.object({ config, secret: z.string().regex(/^[a-f0-9]{64}$/) }).strict();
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

async function validate(pair: Pair) {
  const { pin, app, host } = pair;
  if (pair.directoryId && directoryId(pin.target.directory) !== pair.directoryId) throw Error("Project replaced");
  if (pin.pid !== host.pid || pin.ppid !== app.pid || app.pid === host.pid ||
    pin.expires <= Date.now() || pin.expires > Date.now() + 3600_000) throw Error("Expired pilot");
  const [a, b] = await Promise.all([readWindowsProcessIdentityAsync(host.pid), readWindowsProcessIdentityAsync(app.pid)]);
  if (a?.birthTicks !== host.birthTicks || b?.birthTicks !== app.birthTicks) throw Error("Changed pilot");
}

function checkPath(directory: string) {
  if (process.platform !== "win32" || !/^[a-z]:[\\/]/i.test(directory) ||
    path.resolve(directory) !== path.normalize(directory) || path.dirname(directory) === directory)
    throw Error("Invalid pilot location");
}

// Deliberately not exposed to VK. Never rotate/replace a live operator pin.
export async function commission(directory: string, value: unknown): Promise<void> {
  checkPath(directory);
  const pair = config.parse(value);
  await validate(pair);
  const fs = new DefaultFilesystem();
  await fs.ensureProtectedDirectory(directory);
  const raw = Buffer.from(JSON.stringify({ config: pair, secret: randomBytes(32).toString("hex") }));
  try {
    const blob = await new WindowsDpapiProtector().protect(raw);
    await fs.writeExclusive(path.join(directory, file), blob);
  } finally { raw.fill(0); }
}

// The local stop marker and the project loader are independent of the
// gateway's event loop. Recheck at the point of use, including delivery.
function permitted(directory: string, pair: Pair): boolean {
  if (Date.now() >= pair.pin.expires) return false;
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
    return { settings: pair.config, key: Buffer.from(pair.secret, "hex"),
      pipe: "\\\\.\\pipe\\vkodex-opencode-" + pair.config.source };
  } finally { raw.fill(0); }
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

export function pilotDirectories(single?: string, list?: string): string[] {
  if (single && list) throw Error("Conflicting OpenCode configuration");
  const dirs = list ? JSON.parse(list) as unknown : single ? [single] : [];
  return z.array(z.string().min(1)).min(1).max(VK_MAX_INLINE_BUTTONS).parse(dirs);
}

type LoadedPair = Awaited<ReturnType<typeof readPair>>;

export async function openPilotSet(directories: readonly string[], deadline = AbortSignal.timeout(10_000)) {
  if (!directories.length || directories.length > VK_MAX_INLINE_BUTTONS ||
      new Set(directories.map(d => path.resolve(d).toLowerCase())).size !== directories.length)
    throw Error("Duplicate or invalid OpenCode pilot paths");
  // The gateway also serves Codex. Give all optional Windows checks one
  // startup window, with at most two outstanding checks. Only this function
  // opens listeners, after validating the complete set of ready slots.
  const slots: { directory: string; pair: LoadedPair }[] = [];
  const queue = directories.entries();
  const load = async () => {
    for (const [index, directory] of queue) {
      if (deadline.aborted) return;
      try {
        const pair = await readPair(directory, deadline);
        if (deadline.aborted) { pair.key.fill(0); return; }
        slots[index] = { directory, pair };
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
    if (prepared.length) checkCatalog(prepared.map(({ pair: { settings } }) => ({
      peerId: settings.peerId, source: settings.source, target: settings.pin.target,
    })));
  } catch (error) {
    for (const { pair } of prepared) pair.key.fill(0);
    throw error;
  }
  const handles: Awaited<ReturnType<typeof listen>>[] = [];
  for (const { directory, pair } of prepared) {
    try {
      if (!permitted(directory, pair.settings)) throw Error("Expired pilot");
      handles.push(await listen(directory, pair));
    } catch { pair.key.fill(0); }
  }
  return {
    pilots: handles.map(handle => handle.pilot),
    unavailable: directories.length - handles.length,
    onChange(wake: (source: string) => void) {
      for (const handle of handles) handle.onChange(() => wake(handle.pilot.source));
    },
    close() { for (const handle of handles) handle.close(); },
  };
}

export async function openPilot(directory: string) {
  return listen(directory, await readPair(directory));
}

async function listen(directory: string, { settings, key, pipe }: LoadedPair) {
  const { source, peerId, pin } = settings;
  const sockets = new Set<TLSSocket>();
  let current: PilotClient | undefined;
  let locked = false;
  const authorized = () => !locked && permitted(directory, settings);
  let wake = () => {};
  const server = createServer({ ...tls, dhparam: "auto", handshakeTimeout: 5000,
    pskCallback: (_, id) => id === source && authorized() ? key : null }, socket => {
    socket.on("error", () => socket.destroy());
    if (locked || sockets.size > 0) {
      locked = true;
      current?.close();
      for (const other of sockets) other.destroy();
      socket.destroy();
      return;
    }
    sockets.add(socket);
    const timeout = setTimeout(() => socket.destroy(), 5000);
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
        if (!authorized()) return void socket.destroy();
        if (!client) {
          const hello = pilotHello.parse(value);
          client = new PilotClient(hello, post, () => wake(), 15_000, pin.pid, () => socket.destroy());
          clearTimeout(timeout);
          current = client;
          wake();
        } else client.receive(value);
      });
    } catch { socket.destroy(); }
  });
  server.maxConnections = 4;
  server.on("tlsClientError", (_, socket) => socket.destroy());
  const close = () => {
    locked = true;
    current?.close();
    current = undefined;
    for (const socket of sockets) socket.destroy();
    if (server.listening) server.close();
    key.fill(0);
  };
  server.on("error", close);
  server.listen({ path: pipe, readableAll: false, writableAll: false });
  await once(server, "listening");
  const expiry = setTimeout(close, pin.expires - Date.now());
  expiry.unref();
  const pilot: OpenCodePilot = {
    peerId, source, target: pin.target, authorized, connection: () => authorized() ? current : undefined,
    ...(pin.renewal ? { renewal: { bindingId: pin.renewal.bindingId, checkpoint: pin.renewal.checkpoint,
      previous: pin.renewal.previous, tag: pinHash(pin), prefixIds: pin.witness.prefixIds } } : {}),
    ...(pin.ownerText ? { ownerText: pin.ownerText } : {}),
    permitsInput: text => permitsInput(pin, text),
    permitsOutput: text => pin.ownerText ? !protectedText(text) : settings.replies.includes(text),
  };
  return { pilot, onChange(fn: () => void) { wake = fn; }, close() { clearTimeout(expiry); close(); } };
}

export async function relay(directory: string, digest: string) {
  if (!process.send || !process.connected) throw Error("Missing inherited channel");
  const first = once(process, "message");
  const { settings, key, pipe } = await readPair(directory);
  if (settings.pin.pid !== process.ppid || digest !== pinHash(settings.pin)) throw Error("Wrong parent");
  const hello = pilotHello.parse((await first)[0]);
  if (hello.pid !== process.ppid || !process.connected) throw Error("Wrong pilot");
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
    if (!process.send || !process.connected || !permitted(directory, settings)) return close();
    process.send(frame as object, (error: Error | null) => { if (error) close(); });
  });
  process.on("message", data => { try { post(data); } catch { close(); } });
  post(hello);
}
