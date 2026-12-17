import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { lstat } from "node:fs/promises";
import { lstatSync } from "node:fs";
import path from "node:path";
import { createServer, connect, type TLSSocket } from "node:tls";
import { z } from "zod";
import { DefaultFilesystem, WindowsDpapiProtector } from "../desktop/managed-worker-private-state.js";
import { readWindowsProcessIdentityAsync } from "../desktop/windows-process-identity.js";
import { PilotClient } from "./pilot-client.js";
import { pilotHello, pilotPin, pinHash } from "./pilot.js";
import type { OpenCodePilot } from "./router.js";

// One bounded Windows commissioning, separate from both providers' credentials.
// The inherited child and the bridge read the same user-protected local pin.
// Only the pin's hash crosses the inherited channel. No TCP listener.
const positive = z.number().int().positive().safe();
const identity = z.object({ pid: positive, birthTicks: z.string().regex(/^\d{1,24}$/) }).strict();
const markers = z.array(z.string().min(1).max(2048)).min(1).max(32);
const config = z.object({ pin: pilotPin, host: identity, app: identity, source: z.string().uuid(),
  peerId: positive.refine(v => v > 2_000_000_000), replies: markers, staged: z.literal(true).optional() }).strict();
type Pair = z.infer<typeof config>;
const sealed = z.object({ config, secret: z.string().regex(/^[a-f0-9]{64}$/) }).strict();
const file = "opencode-pilot.v1.dpapi";


async function validate(pair: Pair) {
  const { pin, app, host } = pair;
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
    return path.basename(directory) === "private" &&
      path.basename(path.dirname(directory)) === "opencode-pilot-" + pair.source &&
      lstatSync(path.join(directory, file)).isFile() &&
      !lstatSync(path.join(path.dirname(directory), "stopped"), { throwIfNoEntry: false });
  } catch { return false; }
}

async function readPair(directory: string) {
  checkPath(directory);
  const fs = new DefaultFilesystem();
  if (!(await lstat(directory)).isDirectory()) throw Error("Invalid pilot location");
  await fs.ensureProtectedDirectory(directory);
  const target = path.join(directory, file);
  if ((await lstat(target)).nlink !== 1) throw Error("Invalid pilot pin");
  const raw = await new WindowsDpapiProtector().unprotect(await fs.readProtectedFile(target));
  try {
    const pair = sealed.parse(JSON.parse(Buffer.from(raw).toString("utf8")));
    await validate(pair.config);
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

export async function openPilot(directory: string) {
  const { settings, key, pipe } = await readPair(directory);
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
    permitsInput: text => pin.texts.includes(text), permitsOutput: text => settings.replies.includes(text),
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
