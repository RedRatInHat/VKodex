// Local test operator only. Run after npm run build. No production config,
// VK API, global OpenCode config or credential stores. For an existing
// project only a separate configuration fragment is prepared outside it.
import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, readFile, realpath } from "node:fs/promises";
import { isBuiltin } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import { z } from "zod";
import { DefaultFilesystem } from "../dist/src/desktop/managed-worker-private-state.js";
import { prepareProviderDataDirectory } from "../dist/src/desktop/runtime-lease.js";
import { readWindowsProcessIdentityAsync } from "../dist/src/desktop/windows-process-identity.js";
import { commission, directoryId } from "../dist/src/opencode/pipe.js";
import { relayDigest } from "../dist/src/opencode/desktop-plugin.js";
import { pilotPin, pilotProtocol } from "../dist/src/opencode/pilot.js";

const base = fileURLToPath(new URL("../", import.meta.url));
const fs = new DefaultFilesystem();

const sha = data => createHash("sha256").update(data).digest("hex");
const shape = z.object({ pid: z.number().int().positive(), birthTicks: z.string().regex(/^\d+$/) }).strict();
const projectScope = z.object({
  directory: z.string(), directoryId: z.string().regex(/^\d+:\d+$/u),
  projectID: z.string().regex(/^[a-f0-9]{40}$/u), sessionID: pilotPin.shape.target.shape.sessionID,
  prefixIds: pilotPin.shape.witness.shape.prefixIds.unwrap(),
}).strict();
const header = z.object({ existing: projectScope.optional(), source: z.string().uuid(), app: shape, host: shape,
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

// No child of a loaded plugin may import code from a later checkout build.
// SQLite is imported by a separate claim reader, never used in the relay.
// If a runtime dependency on that reader appears, the builtin check fails.
async function bundle(input) {
  const result = await build({ ...input, absWorkingDir: base,
    platform: "node", format: "esm", target: "es2023", bundle: true, write: false, logLevel: "silent", metafile: true,
    plugins: [{ name: "no-bridge-db", setup(api) {
      api.onResolve({ filter: /^better-sqlite3$/ }, ({ path }) => ({ path, external: true, sideEffects: false }));
    } }],
  });
  check(!result.warnings.length && result.outputFiles.length === 1 &&
    Object.values(result.metafile.outputs).every(output => output.imports.every(item => isBuiltin(item.path))));
  return result.outputFiles[0].contents;
}

async function stageRelay(root) {
  const directory = path.join(root, "runtime");
  await mkdir(directory);
  const relay = path.join(directory, "relay.mjs");
  const helper = "managed-worker-powershell-worker.js";
  await json(path.join(directory, "package.json"), { type: "module" });
  await fs.writeExclusive(path.join(directory, helper), await bundle({ entryPoints: ["dist/src/desktop/" + helper] }));
  await fs.writeExclusive(relay, await bundle({ entryPoints: ["dist/src/opencode/relay.js"] }));
  return { relay, relaySha256: await relayDigest(relay) };
}

async function prepareData(parent) {
  const root = path.join(await external(parent), "vkodex-provider-data-" + randomUUID());
  await fs.ensureProtectedDirectory(root);
  const dataDirectory = path.join(root, "data");
  prepareProviderDataDirectory(dataDirectory);
  return { dataDirectory, status: "empty" };
}

// A read-only snapshot of the journal for one operator-approved pairing.
// A stopped or expired stage remains useful for inspection. Do not commission
// a plugin, load its private pairing or touch the live process here.
async function inspect(file, directory, peer) {
  check(path.isAbsolute(file) && /^[1-9]\d{9}$/u.test(peer));
  const root = await external(directory);
  check(/^opencode-pilot-[a-f0-9-]{36}$/u.test(path.basename(root)));
  const read = async name => Buffer.from(await fs.readProtectedFile(path.join(root, name))).toString("utf8");
  const stage = header.parse(JSON.parse(await read("stage.json")));
  check(path.basename(root) === safeName(stage.source));
  const token = z.string().uuid().parse(await read("detected"));
  const pin = pilotPin.parse(JSON.parse(await read("approval-" + token + ".json")));
  const { ownerText, target, witness } = pin;
  const { prompt, answer } = markers(stage.source);
  check(ownerText?.source === stage.source && ownerText.peerId === Number(peer) &&
    pin.pid === stage.host.pid && pin.ppid === stage.app.pid && pin.expires === stage.expires &&
    witness.prompt === prompt && witness.answer === answer &&
    target.directory === (stage.existing?.directory ?? path.join(root, "project")) &&
    target.projectID === (stage.existing?.projectID ?? "global"));
  if (stage.existing) check(target.sessionID === stage.existing.sessionID &&
    JSON.stringify(witness.prefixIds) === JSON.stringify(stage.existing.prefixIds));
  const { inspectOpenCodeJournal } = await import("../dist/src/opencode/inspection.js");
  return inspectOpenCodeJournal(file, target, ownerText, witness.prefixIds);
}

async function prepare(parent, hostId, appId, existingProject, projectID, sessionID, prefix) {
  const dir = await external(parent);
  let existing;
  if (existingProject !== undefined) {
    const directory = await external(existingProject);
    const rel = path.relative(directory, dir);
    check(rel === ".." || rel.startsWith(".." + path.sep) || path.isAbsolute(rel));
    existing = projectScope.parse({ directory, directoryId: directoryId(directory), projectID, sessionID,
      prefixIds: prefix.split(",") });
  }
  const [host, app] = await Promise.all([hostId, appId].map(id => {
    check(/^[1-9]\d{0,8}$/.test(id));
    return readWindowsProcessIdentityAsync(Number(id));
  }));
  check(host && app && host.pid !== app.pid);
  const source = randomUUID();
  const root = path.join(dir, safeName(source));
  await fs.ensureProtectedDirectory(root);
  const project = existing?.directory ?? path.join(root, "project");
  if (!existing) await mkdir(project);
  const stage = { root, project, existing, pid: host.pid, ppid: app.pid, expires: Date.now() + 3_600_000,
    pairing: path.join(root, "private"), executable: process.execPath, ...await stageRelay(root) };
  const data = await bundle({
    stdin: { resolveDir: base, contents: 'import { projectPlugin } from "./dist/src/opencode/project-plugin.js";' +
      "export const VKodexPilot = projectPlugin(" + JSON.stringify(stage) + ");" },
  });
  const pluginSha256 = sha(data);
  const module = path.join(root, entryName(pluginSha256));
  await fs.writeExclusive(module, data);
  await json(path.join(root, "stage.json"), header.parse({ existing, source, host, app, expires: stage.expires,
    protocol: pilotProtocol, relaySha256: stage.relaySha256, pluginSha256 }));
  const config = existing ? path.join(root, "plugin-fragment.json") : path.join(project, "opencode.json");
  await json(config, { $schema: "https://opencode.ai/config.json", plugin: [pathToFileURL(module).href] });
  const { prompt, answer } = markers(source);
  return { root, project, ...(existing ? { config } : {}), prompt, answer, expires: stage.expires, pluginSha256 };
}

async function activate(command, directory, peer, sessionID, agent, providerID, modelID, ...options) {
  const root = await external(directory);
  check(/^opencode-pilot-[a-f0-9-]{36}$/.test(path.basename(root)));
  await fs.ensureProtectedDirectory(root);
  const file = name => path.join(root, name);
  const read = async name => Buffer.from(await fs.readProtectedFile(file(name))).toString("utf8");
  const raw = JSON.parse(await read("stage.json"));
  // An upgrade must not disable revocation of an older pairing. A stop
  // marker never loads a plugin, opens a channel or grants a capability.
  if (command === "stop") {
    const prior = z.object({ source: z.string().uuid(), protocol: z.string().regex(/^vkodex\.opencode\/[1-9]\d*$/u) }).parse(raw);
    check(path.basename(root) === safeName(prior.source));
    await write(file("stopped"), "operator");
    return { requested: "stop", root };
  }
  const stage = header.parse(raw);
  check(path.basename(root) === safeName(stage.source));
  const running = async () => {
    try { await lstat(file("stopped")); return false; }
    catch (error) { return error.code === "ENOENT"; }
  };
  check(await running() && stage.expires > Date.now() && /^[1-9]\d{9}$/.test(peer));
  const token = z.string().uuid().parse(await read("detected"));
  check(await relayDigest(file("runtime/relay.mjs")) === stage.relaySha256 &&
    sha(await readFile(file(entryName(stage.pluginSha256)))) === stage.pluginSha256);
  const { prompt, answer, inputs, replies, manual } = markers(stage.source);
  const compact = command === "pair-owner-compact";
  const models = command === "pair-owner-model";
  const normal = compact || models || command === "pair-owner";
  if (normal) check(options.slice(0, 2).every(id => /^[1-9]\d*$/.test(id)));
  const prefix = options[models ? 3 : normal ? 2 : 0];
  const existing = stage.existing;
  if (existing) check(sessionID === existing.sessionID && prefix === undefined &&
    directoryId(existing.directory) === existing.directoryId);
  const prefixIds = existing?.prefixIds ?? prefix?.split(",");
  const pin = pilotPin.parse({
    pid: stage.host.pid, ppid: stage.app.pid, expires: stage.expires, texts: normal ? [] : inputs,
    ...(normal ? { ownerText: { source: stage.source, peerId: Number(peer),
      ownerId: Number(options[0]), groupId: Number(options[1]), ...(compact ? { compact: true } : {}),
      ...(models ? { models: { providerID, ids: options[2].split(",") } } : {}) } } : {}),
    target: { directory: existing?.directory ?? file("project"), sessionID, projectID: existing?.projectID ?? "global", version: "1.18.21" },
    witness: { prompt, answer, ...(prefixIds ? { prefixIds } : {}),
      selection: { agent, model: { providerID, modelID } } },
  });
  const pairing = file("private");
  await commission(pairing, { pin, staged: true, directoryId: existing?.directoryId, source: stage.source, peerId: Number(peer), host: stage.host, app: stage.app, replies: normal ? [] : replies });
  await json(file("approval-" + token + ".json"), pin);
  check(await running());
  await write(file("ready-" + token), "ready");
  return normal ? { pairing, mode: models ? "owner-text-model" : compact ? "owner-text-compact" : "owner-text", expires: stage.expires } :
    { pairing, inputs, replies, manual, expires: stage.expires };
}

try {
  const [command, ...args] = process.argv.slice(2);
  check((command === "prepare-project" && args.length === 7) ||
    (["prepare", "trace", "inspect"].includes(command) && args.length === 3) || (command === "pair" && [6, 7].includes(args.length)) ||
    (command === "pair-owner-model" && [9, 10].includes(args.length)) ||
    (["pair-owner", "pair-owner-compact"].includes(command) && [8, 9].includes(args.length)) || (["stop", "prepare-data"].includes(command) && args.length === 1));
  const result = command === "prepare-data" ? await prepareData(args[0]) : command === "trace"
    ? (await import("../dist/src/opencode/journal.js")).traceOpenCode(args[0], Number(args[1]), Number(args[2]))
    : command === "inspect" ? await inspect(...args)
    : ["prepare", "prepare-project"].includes(command) ? await prepare(...args) : await activate(command, ...args);
  console.log(JSON.stringify(result));
} catch {
  console.error("OpenCode pilot refused. Check build, directory, process identities, project load and one-time pairing.");
  process.exitCode = 1;
}
