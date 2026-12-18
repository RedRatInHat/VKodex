// Local test operator only. Run after npm run build. No production config,
// VK API, global OpenCode config, named user projects or credential stores.
import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, readFile, realpath } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import { z } from "zod";
import { DefaultFilesystem } from "../dist/src/desktop/managed-worker-private-state.js";
import { readWindowsProcessIdentityAsync } from "../dist/src/desktop/windows-process-identity.js";
import { commission } from "../dist/src/opencode/pipe.js";
import { pilotPin, pilotProtocol } from "../dist/src/opencode/pilot.js";

const base = fileURLToPath(new URL("../", import.meta.url));
const fs = new DefaultFilesystem();
const relay = path.join(base, "dist", "src", "opencode", "relay.js");
const sha = data => createHash("sha256").update(data).digest("hex");
const shape = z.object({ pid: z.number().int().positive(), birthTicks: z.string().regex(/^\d+$/) }).strict();
const header = z.object({ source: z.string().uuid(), app: shape, host: shape,
  protocol: z.literal(pilotProtocol), expires: z.number().int().positive(),
  relaySha256: z.string().regex(/^[0-9a-f]{64}$/), pluginSha256: z.string().regex(/^[0-9a-f]{64}$/) }).strict();
function check(ok) { if (!ok) throw Error("Invalid pilot environment"); }
const write = (p, content) => fs.writeExclusive(p, Buffer.from(content));
const json = (p, obj) => write(p, JSON.stringify(obj, null, 2));
const safeName = source => "opencode-pilot-" + source;
const entryName = code => "opencode-" + code + ".mjs";

function markers(source) {
  const suffix = source.replaceAll("-", "").toUpperCase();
  const answer = "VKODEX_CHECK_" + suffix;
  const replies = ["FIRST", "SECOND", "LOCAL"].map(k => "VKODEX_" + k + "_" + suffix);
  const ask = marker => "Isolated test. Do not use tools, read files or delegate. Reply exactly " + marker;
  return { prompt: ask(answer), answer, replies, inputs: replies.slice(0, 2).map(ask), manual: ask(replies[2]) };
}

async function external(directory) {
  check(process.platform === "win32" && /^[A-Za-z]:[\\/]/.test(directory));
  const root = await realpath(directory);
  check(!path.relative(directory, root) && path.dirname(root) !== root && (await lstat(root)).isDirectory());
  const rel = path.relative(await realpath(base), root);
  check(rel.startsWith(".." + path.sep) || path.isAbsolute(rel));
  return root;
}

async function prepare(parent, hostId, appId) {
  const dir = await external(parent);
  const [host, app] = await Promise.all([hostId, appId].map(id => {
    check(/^[1-9]\d{0,8}$/.test(id));
    return readWindowsProcessIdentityAsync(Number(id));
  }));
  check(host && app && host.pid !== app.pid);
  const source = randomUUID();
  const root = path.join(dir, safeName(source));
  await fs.ensureProtectedDirectory(root);
  const project = path.join(root, "project");
  await mkdir(project);
  const stage = { root, project, pid: host.pid, ppid: app.pid, expires: Date.now() + 3_600_000,
    pairing: path.join(root, "private"), executable: process.execPath, relay, relaySha256: sha(await readFile(relay)) };
  const result = await build({
    stdin: { resolveDir: base, contents: 'import { projectPlugin } from "./dist/src/opencode/project-plugin.js";' +
      "export const VKodexPilot = projectPlugin(" + JSON.stringify(stage) + ");" },
    platform: "node", format: "esm", target: "es2023", bundle: true, write: false, logLevel: "silent",
  });
  check(result.outputFiles.length === 1);
  const data = result.outputFiles[0].contents;
  const pluginSha256 = sha(data);
  const module = path.join(root, entryName(pluginSha256));
  await fs.writeExclusive(module, data);
  await json(path.join(root, "stage.json"), header.parse({ source, host, app, expires: stage.expires,
    protocol: pilotProtocol, relaySha256: stage.relaySha256, pluginSha256 }));
  await json(path.join(project, "opencode.json"), { plugin: [pathToFileURL(module).href] });
  const { prompt, answer } = markers(source);
  return { root, project, prompt, answer, expires: stage.expires, pluginSha256 };
}

async function activate(command, directory, peer, sessionID, agent, providerID, modelID, ...options) {
  const root = await external(directory);
  check(/^opencode-pilot-[a-f0-9-]{36}$/.test(path.basename(root)));
  await fs.ensureProtectedDirectory(root);
  const file = name => path.join(root, name);
  const read = async name => Buffer.from(await fs.readProtectedFile(file(name))).toString("utf8");
  const stage = header.parse(JSON.parse(await read("stage.json")));
  check(path.basename(root) === safeName(stage.source));
  if (command === "stop") {
    await write(file("stopped"), "operator");
    return { requested: "stop", root };
  }
  const running = async () => {
    try { await lstat(file("stopped")); return false; }
    catch (error) { return error.code === "ENOENT"; }
  };
  check(await running() && stage.expires > Date.now() && /^[1-9]\d{9}$/.test(peer));
  const token = z.string().uuid().parse(await read("detected"));
  check(sha(await readFile(relay)) === stage.relaySha256 &&
    sha(await readFile(file(entryName(stage.pluginSha256)))) === stage.pluginSha256);
  const { prompt, answer, inputs, replies, manual } = markers(stage.source);
  const compact = command === "pair-owner-compact";
  const normal = compact || command === "pair-owner";
  if (normal) check(options.slice(0, 2).every(id => /^[1-9]\d*$/.test(id)));
  const prefix = options[normal ? 2 : 0];
  const pin = pilotPin.parse({
    pid: stage.host.pid, ppid: stage.app.pid, expires: stage.expires, texts: normal ? [] : inputs,
    ...(normal ? { ownerText: { source: stage.source, peerId: Number(peer),
      ownerId: Number(options[0]), groupId: Number(options[1]), ...(compact ? { compact: true } : {}) } } : {}),
    target: { directory: file("project"), sessionID, projectID: "global", version: "1.18.21" },
    witness: { prompt, answer, ...(prefix === undefined ? {} : { prefixIds: prefix.split(",") }),
      selection: { agent, model: { providerID, modelID } } },
  });
  const pairing = file("private");
  await commission(pairing, { pin, staged: true, source: stage.source, peerId: Number(peer), host: stage.host, app: stage.app, replies: normal ? [] : replies });
  await json(file("approval-" + token + ".json"), pin);
  check(await running());
  await write(file("ready-" + token), "ready");
  return normal ? { pairing, mode: compact ? "owner-text-compact" : "owner-text", expires: stage.expires } :
    { pairing, inputs, replies, manual, expires: stage.expires };
}

try {
  const [command, ...args] = process.argv.slice(2);
  check((["prepare", "trace"].includes(command) && args.length === 3) || (command === "pair" && [6, 7].includes(args.length)) ||
    (["pair-owner", "pair-owner-compact"].includes(command) && [8, 9].includes(args.length)) || (command === "stop" && args.length === 1));
  const result = command === "trace"
    ? (await import("../dist/src/opencode/journal.js")).traceOpenCode(args[0], Number(args[1]), Number(args[2]))
    : command === "prepare" ? await prepare(...args) : await activate(command, ...args);
  console.log(JSON.stringify(result));
} catch {
  console.error("OpenCode pilot refused. Check build, directory, process identities, project load and one-time pairing.");
  process.exitCode = 1;
}
