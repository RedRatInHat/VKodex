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
import { commission, directoryId, inspectPilotHost, verifiedChildren, verifyCreationSource, verifyCreationUpgrade,
  verifyInputUpgrade, verifyModelSource, verifyProtocolSource } from "../dist/src/opencode/pipe.js";
import { checkpointDigest } from "../dist/src/opencode/session.js";
import { relayDigest } from "../dist/src/opencode/desktop-plugin.js";
import { desktopWitness, existingProjectID, pilotPin, pilotProtocol, pinHash, renewalScope } from "../dist/src/opencode/pilot.js";
import { combined, hasInputCapabilities, inputCapabilities, projectInputs } from "../dist/src/opencode/capabilities.js";

const base = fileURLToPath(new URL("../", import.meta.url));
const fs = new DefaultFilesystem();

const sha = data => createHash("sha256").update(data).digest("hex");
const shape = z.object({ pid: z.number().int().positive(), birthTicks: z.string().regex(/^\d+$/) }).strict();
const projectScope = z.object({
  directory: z.string(), directoryId: z.string().regex(/^\d+:\d+$/u),
  projectID: existingProjectID, sessionID: pilotPin.shape.target.shape.sessionID,
  prefixIds: desktopWitness.shape.prefixIds.unwrap(),
}).strict();
const renewedProject = projectScope.extend({ projectID: z.literal("global"),
  prefixIds: z.union([z.tuple([]), projectScope.shape.prefixIds]) });
const header = z.object({ existing: z.union([projectScope, renewedProject]).optional(), source: z.string().uuid(), app: shape, host: shape,
  createdLinks: z.literal(true).optional(), createdCapabilities: z.literal(true).optional(),
  renewalOf: z.string().regex(/^[a-f0-9]{64}$/u).optional(),
  protocol: z.literal(pilotProtocol), expires: z.null(),
  relaySha256: z.string().regex(/^[0-9a-f]{64}$/), pluginSha256: z.string().regex(/^[0-9a-f]{64}$/) }).strict();
function check(ok) { if (!ok) throw Error("Invalid pilot environment"); }
const write = (p, content) => fs.writeExclusive(p, Buffer.from(content));
const json = (p, obj) => write(p, JSON.stringify(obj, null, 2));
const safeName = source => "opencode-pilot-" + source;
const entryName = code => "opencode-" + code + ".mjs";
async function exists(file) {
  try { await lstat(file); return true; }
  catch (error) { if (error.code === "ENOENT") return false; throw error; }
}

function markers(source) {
  const suffix = source.replaceAll("-", "").toUpperCase();
  const answer = "VKODEX_CHECK_" + suffix;
  const replies = ["FIRST", "SECOND", "LOCAL"].map(k => "VKODEX_" + k + "_" + suffix);
  const ask = marker => "Isolated test. Do not use tools, read files or delegate. Reply exactly " + marker;
  return { prompt: ask(answer), answer, replies, inputs: replies.slice(0, 2).map(ask), manual: ask(replies[2]) };
}

async function checkedDirectory(directory, { allowCheckoutRoot = false } = {}) {
  check(process.platform === "win32" && /^[A-Za-z]:[\\/]/.test(directory));
  const root = await realpath(directory);
  check(!path.relative(directory, root) && path.dirname(root) !== root && (await lstat(root)).isDirectory());
  const rel = path.relative(await realpath(base), root);
  check((allowCheckoutRoot && rel === "") || rel.startsWith(".." + path.sep) || path.isAbsolute(rel));
  return root;
}

const external = directory => checkedDirectory(directory);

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

async function publishPlugin(root, stage, nextStart) {
  const entry = nextStart ? "nextStartPlugin" : "projectPlugin";
  const data = await bundle({
    stdin: { resolveDir: base, contents: 'import { ' + entry + ' } from "./dist/src/opencode/project-plugin.js";' +
      "export const VKodexPilot = " + entry + "(" + JSON.stringify(stage) + ");" },
  });
  const pluginSha256 = sha(data);
  const module = path.join(root, entryName(pluginSha256));
  await fs.writeExclusive(module, data);
  return { module, pluginSha256 };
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
async function priorApproval(directory, peer) {
  check(/^[1-9]\d{9}$/u.test(peer));
  const root = await external(directory);
  check(/^opencode-pilot-[a-f0-9-]{36}$/u.test(path.basename(root)));
  const read = async name => Buffer.from(await fs.readProtectedFile(path.join(root, name))).toString("utf8");
  // Read historical receipts only. Old plugins lack the wait guard or
  // attachment proof, so activate() still requires the current protocol.
  const stage = z.union([header, header.extend({ protocol: z.literal("vkodex.opencode/12") }), header.extend({
    protocol: z.enum(["vkodex.opencode/8", "vkodex.opencode/9", "vkodex.opencode/10", "vkodex.opencode/11"]),
    expires: z.number().int().positive(),
  })])
    .parse(JSON.parse(await read("stage.json")));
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
    JSON.stringify(witness.prefixIds ?? []) === JSON.stringify(stage.existing.prefixIds));
  const record = { pin, root, stage, token };
  // The original registration remains the sole authority. Only the new
  // executable paths and checksums can come from the transition receipt.
  const update = path.join(root, "protocol-13");
  const receipt = path.join(update, "prepared.json");
  if (stage.protocol !== "vkodex.opencode/12" || !await exists(receipt)) return record;
  check(await external(update) === update);
  const proof = header.pick({ pluginSha256: true, relaySha256: true }).extend({
    origin: z.string(), checkpoint: z.string(), protocol: z.literal(pilotProtocol),
  }).strict().parse(JSON.parse(Buffer.from(await fs.readProtectedFile(receipt)).toString("utf8")));
  check(proof.origin === stageIdentity(record));
  return { ...record, stage: { ...stage, protocol: proof.protocol, pluginSha256: proof.pluginSha256,
    relaySha256: proof.relaySha256, previousPlugin: stage.pluginSha256 }, checkpoint: proof.checkpoint };
}

async function inspect(file, directory, peer) {
  const { pin: { target, ownerText, witness } } = await priorApproval(directory, peer);
  const { inspectOpenCodeJournal } = await import("../dist/src/opencode/inspection.js");
  return inspectOpenCodeJournal(file, target, ownerText, witness.prefixIds);
}

function stageIdentity({ stage, token, pin }) {
  return sha(JSON.stringify([stage, token, pinHash(pin)]));
}

async function verifyStageFiles(root, stage) {
  if (stage.previousPlugin) root = await external(path.join(root, "protocol-13"));
  const entry = path.join(root, entryName(stage.pluginSha256));
  const stat = await lstat(entry);
  check(stat.isFile() && stat.nlink === 1 &&
    sha(await readFile(entry)) === stage.pluginSha256 &&
    await relayDigest(path.join(root, "runtime/relay.mjs")) === stage.relaySha256);
  return pathToFileURL(entry).href;
}

async function verifyProjectEntry(root, stage, replaced) {
  const expected = await verifyStageFiles(root, stage);
  const config = path.join(stage.existing?.directory ?? path.join(root, "project"), "opencode.json");
  const stat = await lstat(config);
  check(stat.isFile() && stat.nlink === 1 && stat.size <= 1_048_576);
  const { plugin } = JSON.parse(await readFile(config, "utf8"));
  check(Array.isArray(plugin) && plugin.filter(item => item === expected).length === 1);
  const excluded = [];
  if (stage.previousPlugin) excluded.push(path.join(root, entryName(stage.previousPlugin)));
  if (replaced) {
    excluded.push(fileURLToPath(await verifyStageFiles(replaced.root, replaced.stage)));
    if (replaced.stage.previousPlugin) excluded.push(path.join(replaced.root, entryName(replaced.stage.previousPlugin)));
  }
  if (excluded.length) {
    excluded.push(fileURLToPath(expected));
    for (const item of plugin) {
      if (item === expected) continue;
      const ref = Array.isArray(item) ? item[0] : item;
      check(typeof ref === "string");
      const entry = /^file:/i.test(ref) ? fileURLToPath(ref) : path.resolve(path.dirname(config), ref);
      check(excluded.every(old => path.relative(old, entry)));
    }
  }
  return expected;
}

// Old Desktop prompts may have proof only in the sealed renewal. A protocol
// switch cannot manufacture that proof or extend it past the original window.
// On attach, verifyPreviousWindow also checks the actual text, part and reply.
function checkProtocolHistory(member, { binding, checkpoint, window }) {
  const unpinned = checkpoint.observed.filter(row => !row.settled);
  if (!unpinned.length) return;
  const evidence = member.renewal;
  check(evidence && evidence.bindingId === binding.id && window?.observed === evidence.observed);
  const observed = checkpoint.observed.slice(0, evidence.observed);
  check(observed.length === evidence.observed && checkpointDigest({ ...checkpoint, observed }) === evidence.checkpoint);
  check(checkpoint.observed.slice(evidence.observed).every(row => row.settled));
  check(unpinned.length === evidence.legacy.length && unpinned.every((row, i) => row.id === evidence.legacy[i].id));
}

// Prepare an immutable plugin beside a permanent protocol-12 registration.
// Nothing here replaces opencode.json, rotates private state or writes to SQLite.
// Recheck all sessions before cutover, including children with their own controls.
async function protocolUpdate(prepare, file, directory, peer, hostId) {
  check(pilotProtocol === "vkodex.opencode/13" && path.isAbsolute(file) && /^[1-9]\d{0,8}$/u.test(hostId));
  const record = await priorApproval(directory, peer);
  const { pin, root, stage, token } = record;
  check(pin.expires === null && !await exists(path.join(root, "stopped")));
  const prepared = !!stage.previousPlugin;
  check(prepared || stage.protocol === "vkodex.opencode/12");
  check(prepare || prepared);
  const priorPath = path.join(root, entryName(stage.previousPlugin ?? stage.pluginSha256));
  if (prepare && prepared) {
    await verifyStageFiles(root, stage);
    await verifyProjectEntry(root, header.extend({ protocol: z.literal("vkodex.opencode/12") })
      .parse(JSON.parse(Buffer.from(await fs.readProtectedFile(path.join(root, "stage.json"))).toString("utf8"))));
  } else await verifyProjectEntry(root, stage);
  const { registrations, recheckRegistrations } = await verifyProtocolSource(root, pinHash(pin), token, Number(hostId));
  const { inspectBinding, requireIdle } = await import("../dist/src/opencode/inspection.js");
  const { default: Database } = await import("better-sqlite3");
  const snapshot = () => {
    const db = new Database(file, { readonly: true, fileMustExist: true, timeout: 2500 });
    try {
      return db.transaction(() => sha(JSON.stringify(registrations.map(({ pin: member, revision, recheck }) => {
        recheck();
        const { target, ownerText, witness } = member;
        const inspected = inspectBinding(db, target, ownerText, witness.prefixIds, witness.receipt);
        const { summary, binding } = inspected;
        requireIdle(summary);
        checkProtocolHistory(member, inspected);
        return [pinHash(member), revision, binding, summary.checkpoint.digest, summary.operations];
      }))))();
    } finally { db.close(); }
  };
  const checkpoint = snapshot();
  const output = path.join(root, "protocol-13");
  if (!prepared) {
    check(!await exists(output));
    await fs.ensureProtectedDirectory(output);
    const loader = { root, project: pin.target.directory, existing: stage.existing, pid: pin.pid, ppid: pin.ppid,
      expires: null, pairing: path.join(root, "private"), executable: process.execPath, ...await stageRelay(output) };
    const { pluginSha256 } = await publishPlugin(output, loader, false);
    check(stageIdentity(await priorApproval(directory, peer)) === stageIdentity(record));
    await verifyProjectEntry(root, stage);
    await recheckRegistrations();
    check(snapshot() === checkpoint);
    await json(path.join(output, "prepared.json"), { origin: stageIdentity(record), checkpoint,
      protocol: pilotProtocol, pluginSha256, relaySha256: loader.relaySha256 });
  }
  const current = await priorApproval(directory, peer);
  check(current.stage.previousPlugin && current.checkpoint === checkpoint && pinHash(current.pin) === pinHash(pin));
  const plugin = await verifyStageFiles(root, current.stage);
  if (!prepare) await verifyProjectEntry(root, current.stage);
  await recheckRegistrations();
  check(snapshot() === checkpoint);
  return { previous: pathToFileURL(priorPath).href, plugin, registrations: registrations.length, selected: !prepare };
}

// An optional host ID adds a protected registration check. Neither mode starts
// a listener, grants permissions or asserts live provider availability.
async function accessPlan(file, directory, peer, request, hostId, replaced = false) {
  check(path.isAbsolute(file));
  const { pin, root, stage, token } = await priorApproval(directory, peer);
  check(stage.protocol === pilotProtocol && !await exists(path.join(root, "stopped")));
  check(stage.existing && directoryId(pin.target.directory) === stage.existing.directoryId);
  if (replaced) await verifyStageFiles(root, stage);
  else await verifyProjectEntry(root, stage);
  let predecessor;
  if (hostId !== undefined || request.createSession || request.inputs) {
    check(/^[1-9]\d{0,8}$/u.test(hostId));
    const args = [path.join(root, "private"), pinHash(pin), token, Number(hostId)];
    if (request.inputs) predecessor = await verifyInputUpgrade(...args);
    else if (request.createSession) predecessor = await verifyCreationUpgrade(...args);
    else await verifyModelSource(...args);
  }
  const { planRenewedModelAccess, planCreationUpgrade, planInputUpgrade } = await import("../dist/src/opencode/model-access.js");
  const children = request.inputs ? await verifiedChildren(root, pin, Number(hostId)) : [];
  const { default: Database } = await import("better-sqlite3");
  const db = new Database(file, { readonly: true, fileMustExist: true, timeout: 2500 });
  try {
    const plan = request.inputs ? planInputUpgrade(db, pin, predecessor.history, request.inputs, children.map(c => c.pin)) :
      request.createSession ? planCreationUpgrade(db, pin, predecessor.history) :
      planRenewedModelAccess(db, pin, request);
    const receipt = { checkpoint: plan.change.checkpoint, previous: pinHash(pin),
      candidate: pinHash(plan.pin), revision: plan.change.expected.permissionRevision ?? 0,
      modelCount: plan.change.models.ids.length, ...(request.createSession && { createSession: true }),
      ...(request.inputs && { inputs: plan.change.inputs, control: predecessor.revision,
        children: plan.change.project.members.map(({ pin, checkpoint }, i) =>
          ({ approval: pinHash(pin), checkpoint: checkpointDigest(checkpoint), control: children[i].revision })) }) };
    const recheck = request.inputs ? () => {
      predecessor.recheck();
      for (const child of children) child.recheck();
    } : undefined;
    return { receipt, pin, token, root, stage, plan, recheck };
  } finally { db.close(); }
}

async function inspectAccess(request, file, directory, peer, hostId) {
  const { receipt } = await accessPlan(file, directory, peer, request, hostId);
  return { scope: hostId ? "journal-and-registration" : "journal-only", ...receipt };
}

// Keep the current registration intact. The new Desktop will report its
// own activation through the existing next-start handshake.
async function prepareAccess(request, parent, hostId, appId, previous, peer, file) {
  const { pin, receipt } = await accessPlan(file, previous, peer, request, hostId);
  const stage = await prepare(parent, hostId, appId, { previous: pin, nextStart: true });
  await json(path.join(stage.root, "model-plan.json"), receipt);
  return stage;
}

async function pairAccess(request, apply, directory, previous, peer, file) {
  const root = await external(directory);
  const read = async name => JSON.parse(Buffer.from(await fs.readProtectedFile(path.join(root, name))).toString("utf8"));
  const stage = header.parse(await read("stage.json"));
  if (request.createSession) check(stage.createdLinks);
  if (request.inputs) check(stage.createdCapabilities);
  const old = await accessPlan(file, previous, peer, request, request.createSession || request.inputs ? stage.host.pid : undefined, true);
  check(stage.existing && stage.existing.directoryId === old.stage.existing.directoryId &&
    stage.renewalOf === old.receipt.previous && JSON.stringify(await read("model-plan.json")) === JSON.stringify(old.receipt));
  await verifyProjectEntry(root, stage, old);
  const source = { directory: path.join(old.root, "private"), activation: old.token, approval: old.receipt.previous,
    ...(request.createSession && { addCreation: true }), ...(request.inputs && { changeInputs: true }) };
  const { pin } = old.plan;
  const candidate = pilotPin.parse({ ...pin, pid: stage.host.pid, ppid: stage.app.pid });
  const children = (old.plan.change.project?.members ?? []).map(({ pin }) =>
    pilotPin.parse({ ...pin, pid: stage.host.pid, ppid: stage.app.pid }));
  async function verifyChildren() {
    const current = await verifiedChildren(root, candidate, stage.host.pid);
    check(current.length === children.length && current.every((c, i) => pinHash(c.pin) === pinHash(children[i])));
  }
  if (apply) {
    if (!request.createSession && !request.inputs)
      await verifyModelSource(source.directory, source.approval, source.activation, stage.host.pid);
    const { activateModelAccess } = await import("../dist/src/opencode/model-activation.js");
    if (request.inputs) await verifyChildren();
    return activateModelAccess(file, path.join(root, "private"), pinHash(candidate), old.plan.change, old.recheck);
  }
  const paired = await activate("pair-renewal", root, peer, pin.target.sessionID, pin.witness.selection.agent,
    pin.witness.selection.model.providerID, pin.witness.selection.model.modelID,
    { old: old.pin, renewal: pin.renewal, upgrade: { pin, source } });
  // The parent is disabled. Each previously bound child gets an independent
  // new local pairing and keeps its exact old audience, witness and grant.
  if (request.inputs) {
    for (const child of children)
      await installChild(root, candidate, child, stage.host, stage.app, old.recheck);
    await verifyChildren();
    old.recheck();
  }
  return paired;
}

async function expired(directory, peer) {
  const { pin, root, stage } = await priorApproval(directory, peer);
  const { target } = pin;
  check(pin.expires !== null && pin.expires <= Date.now() && await external(target.directory) === target.directory);
  check(!await exists(path.join(root, "stopped")));
  if (stage.existing) check(directoryId(target.directory) === stage.existing.directoryId);
  return pin;
}

// Read only the original stage's public approval and an independent, local
// list of known Desktop text hashes. No old connection key is read or reused.
async function pairRenewal(directory, peer, previous, file, evidence) {
  const old = await expired(previous, peer);
  check(path.isAbsolute(file) && path.isAbsolute(evidence));
  const legacy = renewalScope.shape.legacy.parse(JSON.parse(Buffer.from(await fs.readProtectedFile(evidence)).toString("utf8")));
  const { inspectBinding, requireIdle } = await import("../dist/src/opencode/inspection.js");
  const { default: Database } = await import("better-sqlite3");
  const db = new Database(file, { readonly: true, fileMustExist: true, timeout: 2500 });
  let renewal;
  try {
    renewal = db.transaction(() => {
      const { summary, id, checkpoint, window } = inspectBinding(db, old.target, old.ownerText, old.witness.prefixIds);
      requireIdle(summary);
      const priorTag = old.renewal ? pinHash(old) : null;
      check(window !== undefined && (window?.tag ?? null) === priorTag && (!old.renewal || old.renewal.bindingId === id));
      const unpinned = checkpoint.observed.filter(item => !item.settled);
      check(unpinned.length === legacy.length && unpinned.every((item, i) => item.id === legacy[i].id));
      return { bindingId: id, previous: priorTag, checkpoint: summary.checkpoint.digest,
        observed: summary.checkpoint.observed, legacy };
    })();
  } finally { db.close(); }
  return activate("pair-renewal", directory, peer, old.target.sessionID, old.witness.selection.agent,
    old.witness.selection.model.providerID, old.witness.selection.model.modelID, { old, renewal });
}

// A desktop that already cached the project can miss the first plugin
// installation. Carry only the challenge and scope of a *never loaded*
// registration. A commissioned plugin must use the renewal path.
async function prepareProjectRestart(parent, directory) {
  const root = await external(directory);
  const file = name => path.join(root, name);
  const prior = header.parse(JSON.parse(Buffer.from(await fs.readProtectedFile(file("stage.json"))).toString("utf8")));
  const scope = projectScope.parse(prior.existing);
  check(!prior.renewalOf && path.basename(root) === safeName(prior.source) &&
    directoryId(scope.directory) === scope.directoryId && await exists(file("stopped")));
  for (const name of ["detected", "private", "next-start.json", "renewal"]) check(!await exists(file(name)));
  await verifyProjectEntry(root, prior);
  return prepare(parent, String(prior.host.pid), String(prior.app.pid), { unpaired: prior, nextStart: true },
    scope.directory, scope.projectID, scope.sessionID, scope.prefixIds.join(","));
}

async function prepare(parent, hostId, appId, { previous, nextStart, unpaired } = {}, existingProject, projectID, sessionID, prefix) {
  const dir = await external(parent);
  let existing;
  if (previous) {
    const { target } = previous;
    const scope = target.projectID === "global" ? renewedProject : projectScope;
    existing = scope.parse({ directory: target.directory, projectID: target.projectID, sessionID: target.sessionID,
      directoryId: directoryId(target.directory), prefixIds: previous.witness.prefixIds ?? [] });
  }
  if (existingProject !== undefined) {
    // An existing session can belong to VKodex itself. Only read the
    // project identity here. The registration and fragment stay external.
    const directory = await checkedDirectory(existingProject, { allowCheckoutRoot: true });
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
  const expected = nextStart ? await inspectPilotHost(host.pid) : undefined;
  if (unpaired) check(unpaired.host.birthTicks === host.birthTicks && unpaired.app.birthTicks === app.birthTicks &&
    unpaired.existing.directoryId === existing.directoryId);
  if (expected) check((previous || unpaired) && expected.app.pid === app.pid && expected.app.birthTicks === app.birthTicks &&
    expected.host.birthTicks === host.birthTicks);
  const source = previous?.ownerText.source ?? unpaired?.source ?? randomUUID();
  const root = path.join(dir, safeName(source));
  if (unpaired) check(!await exists(root));
  if (previous) {
    const rel = path.relative(previous.target.directory, root);
    check(rel === ".." || rel.startsWith(".." + path.sep) || path.isAbsolute(rel));
    check(!await exists(root));
  }
  await fs.ensureProtectedDirectory(root);
  if (previous) await write(path.join(root, "renewal"), "pending");
  const project = existing?.directory ?? path.join(root, "project");
  if (!existing) await mkdir(project);
  const stage = { root, project, existing, pid: host.pid, ppid: app.pid, expires: null,
    pairing: path.join(root, "private"), executable: process.execPath, ...await stageRelay(root) };
  const { module, pluginSha256 } = await publishPlugin(root, stage, nextStart);
  const record = header.parse({ existing, source, host, app, expires: stage.expires, createdLinks: true, createdCapabilities: true,
    ...(previous ? { renewalOf: pinHash(previous) } : {}),
    protocol: pilotProtocol, relaySha256: stage.relaySha256, pluginSha256 });
  if (expected) await json(path.join(root, "next-start.json"), { ...record, programs: expected.programs });
  else await json(path.join(root, "stage.json"), record);
  const config = existing ? path.join(root, "plugin-fragment.json") : path.join(project, "opencode.json");
  await json(config, { $schema: "https://opencode.ai/config.json", plugin: [pathToFileURL(module).href] });
  const { prompt, answer } = markers(source);
  return { root, project, ...(existing ? { config } : {}), prompt, answer, expires: stage.expires, pluginSha256 };
}

// Only the local operator can designate the next Desktop. The plugin cannot
// select itself. A process observation grants no rights to use the session.
async function armNextStart(command, directory, hostId, appId) {
  const root = await external(directory);
  check(/^opencode-pilot-[a-f0-9-]{36}$/.test(path.basename(root)) &&
    [hostId, appId].every(v => /^[1-9]\d{0,8}$/.test(v)));
  await fs.ensureProtectedDirectory(root);
  const file = name => path.join(root, name);
  const pending = header.extend({ programs: z.object({ host: z.string(), app: z.string() }).strict() })
    .parse(JSON.parse(Buffer.from(await fs.readProtectedFile(file("next-start.json"))).toString("utf8")));
  const { programs, ...prior } = pending;
  if (command === "arm-project") {
    check(!prior.renewalOf);
    projectScope.parse(prior.existing);
  } else check(prior.renewalOf);
  check(prior.existing && path.basename(root) === safeName(prior.source) &&
    directoryId(prior.existing.directory) === prior.existing.directoryId);
  const original = await readWindowsProcessIdentityAsync(prior.host.pid);
  check(!original || original.birthTicks !== prior.host.birthTicks);
  await verifyProjectEntry(root, prior);
  const fresh = await inspectPilotHost(Number(hostId));
  check(fresh.app.pid === Number(appId) && BigInt(fresh.host.birthTicks) > BigInt(prior.host.birthTicks) &&
    fresh.programs.host === programs.host && fresh.programs.app === programs.app);
  for (const name of ["stopped", "detected", "private", "stage-ready", "stage.json"]) check(!await exists(file(name)));
  await json(file("stage.json"), header.parse({ ...prior, host: fresh.host, app: fresh.app }));
  await write(file("stage-ready"), "ready");
  return { host: fresh.host.pid, app: fresh.app.pid };
}

async function activate(command, directory, peer, sessionID, agent, providerID, modelID, ...options) {
  const root = await external(directory);
  check(/^opencode-pilot-[a-f0-9-]{36}$/.test(path.basename(root)));
  await fs.ensureProtectedDirectory(root);
  const file = name => path.join(root, name);
  const read = async name => Buffer.from(await fs.readProtectedFile(file(name))).toString("utf8");
  const pending = command === "stop" && await exists(file("next-start.json"));
  const raw = JSON.parse(await read(pending ? "next-start.json" : "stage.json"));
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
  const running = async () => !await exists(file("stopped"));
  check(await running() && /^[1-9]\d{9}$/.test(peer));
  const token = z.string().uuid().parse(await read("detected"));
  await verifyStageFiles(root, stage);
  const { prompt, answer, inputs, replies, manual } = markers(stage.source);
  const resume = command === "pair-renewal" ? options[0] : undefined;
  const upgrade = resume?.upgrade;
  check(!!upgrade === await exists(file("model-plan.json")));
  const explicit = command === "pair-owner-capabilities"
    ? inputCapabilities.extend({ createSession: z.literal(true).optional() })
      .refine(v => v.createSession ? hasInputCapabilities(v) : combined(v)).parse(JSON.parse(options[2])) : undefined;
  if (explicit?.createSession) check(stage.createdCapabilities);
  const compact = resume ? !!resume.old.ownerText.compact : command === "pair-owner-compact";
  const models = resume ? !!(upgrade || resume.old.ownerText.models) : command === "pair-owner-model";
  const files = resume ? !!resume.old.ownerText.files : command === "pair-owner-files";
  const createSession = resume ? !!resume.old.ownerText.createSession : command === "pair-owner-create";
  const normal = !!explicit || compact || models || files || createSession || command === "pair-owner" || !!resume;
  if (normal && !resume) check(options.slice(0, 2).every(id => /^[1-9]\d*$/.test(id)));
  const prefix = options[models || explicit ? 3 : normal ? 2 : 0];
  const existing = stage.existing;
  // Earlier global renewal stages had no digest. A prepared project renewal
  // must never be mistaken for a fresh pairing of the same directory.
  const legacy = existing?.projectID === "global" && !stage.renewalOf && !existing.prefixIds.length;
  check((!!stage.renewalOf || legacy) === !!resume);
  if (resume) {
    const old = resume.old;
    check(existing && old.ownerText.source === stage.source && old.target.directory === existing.directory &&
      old.target.projectID === existing.projectID &&
      JSON.stringify(old.witness.prefixIds ?? []) === JSON.stringify(existing.prefixIds) &&
      (legacy ? !compact && !models && !files : stage.renewalOf === pinHash(old)));
  }
  if (existing) check(sessionID === existing.sessionID && prefix === undefined &&
    directoryId(existing.directory) === existing.directoryId);
  const prefixIds = existing?.prefixIds ?? prefix?.split(",");
  const pin = pilotPin.parse(resume ? {
    ...(upgrade?.pin ?? resume.old), renewal: resume.renewal, pid: stage.host.pid, ppid: stage.app.pid, expires: stage.expires,
  } : {
    pid: stage.host.pid, ppid: stage.app.pid, expires: normal ? null : Date.now() + 3_600_000, texts: normal ? [] : inputs,
    ...(normal ? { ownerText: { source: stage.source, peerId: Number(peer),
      ownerId: Number(options[0]), groupId: Number(options[1]), ...explicit, ...(compact ? { compact: true } : {}),
      ...(files ? { files: true } : {}),
      ...(createSession ? { createSession: true } : {}),
      ...(models ? { models: { providerID, ids: options[2].split(",") } } : {}) } } : {}),
    target: { directory: existing?.directory ?? file("project"), sessionID, projectID: existing?.projectID ?? "global", version: "1.18.21" },
    witness: { prompt, answer, ...(prefixIds ? { prefixIds } : {}),
      selection: { agent, model: { providerID, modelID } } },
  });
  const pairing = file("private");
  const folder = existing?.directoryId ?? (normal ? directoryId(pin.target.directory) : undefined);
  await commission(pairing, { pin, staged: true, directoryId: folder, source: stage.source, peerId: Number(peer),
    ...(normal ? { activation: token } : {}),
    host: stage.host, app: stage.app, replies: normal ? [] : replies }, upgrade?.source);
  await json(file("approval-" + token + ".json"), pin);
  check(await running());
  if (normal) await json(file("ready-" + token), { enabled: !upgrade, revision: randomUUID() });
  else await write(file("ready-" + token), "ready");
  if (upgrade) return { pairing, mode: upgrade.source.changeInputs ? "owner-text-inputs" :
    upgrade.source.addCreation ? "owner-text-create" : "owner-text-model",
    enabled: false, expires: null };
  if (explicit) return { pairing, mode: "owner-text-capabilities", capabilities: explicit, expires: stage.expires };
  return normal ? { pairing, mode: models ? "owner-text-model" : compact ? "owner-text-compact" : files ? "owner-text-files" : createSession ? "owner-text-create" : "owner-text", expires: stage.expires } :
    { pairing, inputs, replies, manual, expires: pin.expires };
}

// Install only an independent, protected address. The plugin and relay are
// already installed in the source project. Binding still belongs to VK.
async function pairCreated(directory, originalPeer, file, ticket, peer, hostId, capabilities) {
  check(path.isAbsolute(file) && /^[1-9]\d{9}$/.test(peer) && /^[1-9]\d{0,8}$/.test(hostId));
  const id = z.string().uuid().parse(ticket);
  const { pin, root, stage, token } = await priorApproval(directory, originalPeer);
  check(stage.createdLinks && stage.protocol === pilotProtocol && pin.ownerText?.createSession);
  const requested = capabilities === undefined ? {} :
    inputCapabilities.refine(hasInputCapabilities).parse(JSON.parse(capabilities));
  if (hasInputCapabilities(requested)) check(stage.createdCapabilities);
  const approval = pinHash(pin);
  const verify = async () => {
    await verifyProjectEntry(root, stage);
    await verifyCreationSource(path.join(root, "private"), approval, token, Number(hostId));
  };
  await verify();
  const { planCreatedAccess } = await import("../dist/src/opencode/created-access.js");
  const { default: Database } = await import("better-sqlite3");
  const { host, app } = await inspectPilotHost(Number(hostId));
  const db = new Database(file, { readonly: true, fileMustExist: true, timeout: 2500 });
  try {
    const plan = () => pilotPin.parse({ ...planCreatedAccess(db, pin, id, Number(peer), requested), pid: host.pid, ppid: app.pid });
    const candidate = plan();
    const pairing = await installChild(root, pin, candidate, host, app, async () => {
      await verify();
      check(pinHash(plan()) === pinHash(candidate));
    });
    return { pairing, mode: "created", enabled: true, bound: false };
  } finally { db.close(); }
}

async function installChild(root, parent, candidate, host, app, verify) {
  const { source: id, peerId } = candidate.ownerText;
  const child = path.join(root, safeName(id));
  check(!await exists(child));
  const pairing = path.join(child, "private");
  await fs.ensureProtectedDirectory(child);
  await commission(pairing, { pin: candidate, staged: true, directoryId: directoryId(parent.target.directory),
    source: id, peerId, activation: id, host, app, replies: [] });
  await json(path.join(child, "stage.json"), { source: id, protocol: pilotProtocol });
  await json(path.join(child, "approval-" + id + ".json"), { approval: pinHash(parent), pin: candidate });
  await verify();
  check(!await exists(path.join(child, "stopped")));
  await json(path.join(child, "ready-" + id), { enabled: true, revision: randomUUID() });
  return pairing;
}

try {
  const [command, ...args] = process.argv.slice(2);
  check((["prepare-protocol", "check-protocol"].includes(command) && args.length === 4) ||
    (command === "prepare-project-restart" && args.length === 2) ||
    (command === "prepare-project" && args.length === 7) || (command === "pair-created" && [6, 7].includes(args.length)) ||
    (["prepare-renewal", "pair-renewal"].includes(command) && args.length === 5) ||
    (command === "inspect-models" && [5, 6].includes(args.length)) ||
    (command === "prepare-models" && args.length === 8) ||
    (["pair-models", "activate-models"].includes(command) && args.length === 6) ||
    (command === "prepare-creation" && args.length === 6) ||
    (["inspect-creation", "pair-creation", "activate-creation"].includes(command) && args.length === 4) ||
    (command === "prepare-inputs" && args.length === 7) ||
    (["inspect-inputs", "pair-inputs", "activate-inputs"].includes(command) && args.length === 5) ||
    (command === "prepare-renewal" && args.length === 6 && args[5] === "--next-start") ||
    (["arm-renewal", "arm-project", "prepare", "trace", "inspect"].includes(command) && args.length === 3) || (command === "pair" && [6, 7].includes(args.length)) ||
    (["pair-owner-model", "pair-owner-capabilities"].includes(command) && [9, 10].includes(args.length)) ||
    (["pair-owner", "pair-owner-compact", "pair-owner-files", "pair-owner-create"].includes(command) && [8, 9].includes(args.length)) || (["stop", "prepare-data"].includes(command) && args.length === 1));
  let request;
  if (command.endsWith("-inputs")) request = { inputs: projectInputs.parse(JSON.parse(args.pop())) };
  if (command.endsWith("-creation")) request = { createSession: true };
  if (command.endsWith("-models")) {
    const [providerID, ids] = args.splice(command === "inspect-models" ? 3 : args.length - 2, 2);
    request = { providerID, ids: ids.split(",") };
  }
  const result = command === "prepare-data" ? await prepareData(args[0]) : command === "trace"
    ? (await import("../dist/src/opencode/journal.js")).traceOpenCode(args[0], Number(args[1]), Number(args[2]))
    : command === "inspect" ? await inspect(...args)
    : ["prepare-protocol", "check-protocol"].includes(command) ? await protocolUpdate(command === "prepare-protocol", ...args)
    : command === "pair-created" ? await pairCreated(...args)
    : request && command.startsWith("inspect-") ? await inspectAccess(request, ...args)
    : request && command.startsWith("prepare-") ? await prepareAccess(request, ...args)
    : request ? await pairAccess(request, command.startsWith("activate-"), ...args)
    : command === "prepare-renewal" ? await prepare(...args.slice(0, 3), { previous: await expired(args[3], args[4]), nextStart: args[5] === "--next-start" })
    : command === "prepare-project-restart" ? await prepareProjectRestart(...args)
    : ["arm-renewal", "arm-project"].includes(command) ? await armNextStart(command, ...args)
    : command === "pair-renewal" ? await pairRenewal(...args)
    : ["prepare", "prepare-project"].includes(command) ? await prepare(...args.slice(0, 3), undefined, ...args.slice(3)) : await activate(command, ...args);
  console.log(JSON.stringify(result));
} catch {
  console.error("OpenCode pilot refused. Check build, directory, process identities, project load and one-time pairing.");
  process.exitCode = 1;
}
