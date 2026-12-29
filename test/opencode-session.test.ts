import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { resolve } from "node:path";
import { tmpdir } from "node:os";
import { fork, type ForkOptions } from "node:child_process";
import { once } from "node:events";
import { checkpointDigest, HistoryGap, OpenCodeSession, prepareText, snapshotSchema, type SessionClient, type SessionTarget } from "../src/opencode/session.js";
import { inputProof, inputProofSchema, textInputSchema, withFiles } from "../src/opencode/session.js";
import { encodeFile, fileBytes } from "../src/opencode/attachments.js";
import { connectPilot, pilotProtocol, type PilotFrame } from "../src/opencode/pilot.js";
import { PilotClient } from "../src/opencode/pilot-client.js";
import { createOrCheck, createdSession, creationPolicy, creationTitle, type CreationClient } from "../src/opencode/creation.js";
import { bindPilotChild } from "../src/opencode/pilot-ipc.js";

const directory = resolve("opencode-qa");
const target: SessionTarget = { directory, projectID: "project-1", sessionID: "ses_A", version: "1.18.21" };
const model = { providerID: "test", modelID: "small" };
const agent = "plan";
const input = prepareText("marker", { model, agent });
function user(id = input.messageID, text = input.parts[0].text, part = input.parts[0].id) {
  return { info: { id, sessionID: "ses_A", role: "user", model, agent },
    parts: [{ type: "text", id: part, text, sessionID: "ses_A", messageID: id }] };
}
function assistant(id: string, finish = "stop", text = "ok") {
  return { info: { role: "assistant", id, sessionID: "ses_A", parentID: input.messageID,
      finish, time: { completed: 100 } },
    parts: [{ type: "text", text, id: "prt_" + id, sessionID: "ses_A", messageID: id, time: { end: 91 } }] };
}
function fixture() {
  const messages: unknown[] = [user("msg_base", "control", "prt_base")];
  const origin = { id: "ses_A", directory, projectID: "project-1", version: "1.18.21" };
  let sent = 0;
  const client: SessionClient = {
    get: async () => ({ data: origin }),
    status: async () => ({ data: {} }),
    messages: async () => ({ data: messages }),
    promptAsync: async options => {
      assert.equal(options.path.id, target.sessionID);
      assert.deepEqual(options.body, input);
      sent++;
      return { response: { status: 204 } };
    },
  };
  const session = new OpenCodeSession(client, target);
  return { session, messages, client, origin, sent: () => sent };
}

test("OpenCode V1: transport acceptance and a partial header do not acknowledge user text", async () => {
  const f = fixture();
  await f.session.attach();
  await f.session.submit(input, () => true);
  assert.equal(f.sent(), 1);
  assert.equal((await f.session.read()).admission, "unknown");
  f.messages.push({ ...user(), parts: [] });
  assert.equal((await f.session.read()).admission, "unknown");
  await assert.rejects(f.session.submit(input, () => true));
  f.messages[1] = user();
  assert.equal((await f.session.read()).admission, "confirmed");
  await assert.rejects(f.session.submit(input, () => true));
  assert.equal(f.sent(), 1);
});

const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+kMIcAAAAASUVORK5CYII=";
const inline = { id: prepareText("file", { model, agent }).parts[0].id, type: "file" as const,
  filename: "vk-1.png", mime: "image/png" as const, url: "data:image/png;base64," + png };
const payload = { ...input, parts: [input.parts[0], inline] as [typeof input.parts[0], typeof inline] };
function fileFixture(inputTypes = ["text", "image"], enabled = true) {
  const f = fixture();
  const catalog = { list: async () => ({ data: { connected: ["test"], all: [{ id: "test", models: { small:
    { id: "small", attachment: enabled, modalities: { input: inputTypes, output: ["text"] } } } }] } }) };
  let calls = 0;
  f.client.promptAsync = async ({ body }) => {
    calls++;
    assert.deepEqual(body, payload);
    return { response: { status: 204 } };
  };
  const session = new OpenCodeSession(f.client, target, undefined, true, false, undefined, undefined, catalog);
  return { ...f, session, sent: () => calls };
}

test("file admission waits for the whole prompt even if a final arrives before its image", async () => {
  const f = fileFixture();
  await f.session.attach();
  await f.session.submit(payload, () => true);
  assert.equal(f.sent(), 1);
  f.messages.push(user(), assistant("msg_done"));
  const early = snapshotSchema.parse(await f.session.read());
  assert.equal(early.admission, "unknown");
  assert.deepEqual(early.finals, []);
  assert.ok(early.checkpoint.observed.every(m => !m.settled));
  const file = { ...inline, sessionID: target.sessionID, messageID: input.messageID };
  f.messages[1] = { ...user(), parts: [...user().parts, file] };
  const snap = await f.session.read();
  assert.equal(snap.admission, "confirmed");
  assert.equal(snap.finals[0]?.text, "ok");
  assert.ok(!JSON.stringify(snap).includes(png));
  f.messages[1] = { ...user(), parts: [...user().parts, { ...file, url: file.url + "a" }] };
  await assert.rejects(f.session.read(), HistoryGap);
});

test("file admission refuses unapproved or unsupported modalities without a prompt", async () => {
  for (const f of [fixture(), fileFixture(["text", "pdf"]), fileFixture(["text", "image"], false)]) {
    await f.session.attach();
    assert.equal(await f.session.submit(payload, () => true), false);
    assert.equal(f.sent(), 0);
  }
});

test("file admission accepts only canonical, bounded inline data with neutral names and unique part IDs", () => {
  const pdf = (size: number) => encodeFile(Buffer.from("%PDF-1.4\n" + "a".repeat(size - 15) + "\n%%EOF"), 1, false);
  const good = withFiles(input, [pdf(fileBytes)]);
  assert.equal(good.parts[1]?.mime, "application/pdf");
  const proof = inputProof(good, target.sessionID);
  assert.ok(!textInputSchema.safeParse(proof).success);
  assert.ok(!inputProofSchema.safeParse(good).success);
  assert.throws(() => withFiles(input, [pdf(fileBytes + 1)]));
  assert.throws(() => withFiles(input, [pdf(fileBytes), { ...pdf(60), filename: "vk-2.pdf" }]));
  assert.throws(() => withFiles(input, Array.from({ length: 11 }, (_, i) => ({ ...pdf(60), filename: "vk-" + (i + 1) + ".pdf" }))));
  for (const edit of [{ url: "file:///qa" }, { url: "https://example.invalid" }, { id: input.parts[0].id },
    { filename: "../vk-1.png" }, { url: inline.url + "\n" }, { source: { type: "file" } },
    { url: "data:image/png;base64," + Buffer.from("text").toString("base64") }])
    assert.ok(!textInputSchema.safeParse({ ...input, parts: [input.parts[0], { ...inline, ...edit }] }).success);
  const jpeg = Buffer.from("ffd8ffe000104a46494600010100ffd9", "hex");
  const webp = Buffer.from("524946460c000000574542505650382004000000", "hex");
  assert.deepEqual(withFiles(input, [encodeFile(jpeg, 1, true), encodeFile(webp, 2, false)]).parts.slice(1)
    .map(p => p.type === "file" && p.mime), ["image/jpeg", "image/webp"]);
});

test("file admission checks capacity on the last history and refuses forged receipts after restart", async () => {
  const f = fileFixture(["text", "pdf"]);
  const checkpoint = await f.session.attach();
  const big = encodeFile(Buffer.from("%PDF-1.4\n" + "a".repeat(900_000) + "\n%%EOF"), 1, false);
  const rich = withFiles(input, [big]);
  f.messages.push(user("msg_long", "a".repeat(900_000), "prt_long"));
  assert.equal(await f.session.submit(rich, () => true), false);
  assert.equal(f.sent(), 0);
  f.messages.pop();
  const proof = inputProof(payload, target.sessionID);
  const forged = { ...inline, filename: "another.png", fileDigest: proof.parts[1]!.fileDigest,
    sessionID: target.sessionID, messageID: input.messageID };
  f.messages.push({ ...user(), parts: [...user().parts, forged] }, assistant("msg_reply"));
  const reloaded = new OpenCodeSession(f.client, target, undefined, true);
  await reloaded.attach(checkpoint);
  await assert.rejects(reloaded.read([{ input: proof, abandoned: true }]), HistoryGap);
  assert.equal(f.sent(), 0);
});

function silentStep(id = "msg_work") {
  const part = (type: string) => ({ type, id: "prt_" + id + type, sessionID: target.sessionID, messageID: id });
  const tool = { ...part("tool"), tool: "read", callID: "private-call",
    state: { status: "completed", input: { value: "private-input" }, output: "private-output", time: { start: 10, end: 20 } } };
  return { info: assistant(id, "tool-calls").info, parts: [part("step-start"),
    { ...part("reasoning"), text: "private-note", time: { start: 2, end: 9 } },
    tool, { ...part("step-finish"), reason: "tool-calls" }] as const };
}

test("silent tool step is sealed only with its public final and survives a fresh grant without replay", async () => {
  const f = fixture();
  const s = new OpenCodeSession(f.client, target, undefined, true);
  await s.attach();
  await s.submit(input, () => true);
  const step = silentStep();
  f.messages.push(user(), step);
  const early = await s.read();
  assert.equal(early.admission, "confirmed");
  assert.equal(early.checkpoint.observed[1]?.settled, undefined);
  assert.deepEqual(early.progress, []);
  assert.deepEqual(early.finals, []);
  f.messages.push(assistant("msg_done"));
  const snap = snapshotSchema.parse(await s.read());
  const saved = snap.checkpoint;
  assert.deepEqual(snap.progress, []);
  assert.deepEqual(snap.finals.map(m => m.text), ["ok"]);
  assert.deepEqual(snap.outcomes, []);
  assert.doesNotMatch(JSON.stringify(snap), /private-/);
  assert.equal(saved.observed.length, 3);
  assert.ok(saved.observed.every(row => row.settled));
  const renewed = new OpenCodeSession(f.client, target, undefined, true, false, undefined,
    { checkpoint: checkpointDigest(saved), observed: 3, legacy: [] });
  await renewed.attach(saved);
  assert.deepEqual((await renewed.read()).checkpoint, saved);
  const legacy = structuredClone(saved);
  delete legacy.observed[1]!.settled;
  const old = new OpenCodeSession(f.client, target, undefined, true);
  await old.attach(legacy);
  assert.deepEqual((await old.read()).checkpoint, legacy);
  const oldGrant = new OpenCodeSession(f.client, target, undefined, true, false, undefined,
    { checkpoint: checkpointDigest(legacy), observed: 3, legacy: [] });
  await assert.rejects(oldGrant.attach(legacy), /history gap/);
  const tool = step.parts[2];
  for (const replacement of [
    { ...step, info: { ...step.info, parentID: "msg_base" } },
    assistant(step.info.id, "stop", "late replacement"),
    { ...step, parts: step.parts.map(p => p === tool ? { ...tool, callID: "changed" } : p) },
    { ...step, parts: step.parts.map(p => p === tool ? { ...tool, state: { ...tool.state, input: { value: "changed" } } } : p) },
    { ...step, parts: step.parts.map(p => p === tool ? { ...tool, state: { ...tool.state, output: "changed" } } : p) },
    { ...step, parts: step.parts.map(p => p === tool ? { ...tool, state: { ...tool.state, status: "running" } } : p) },
  ]) {
    f.messages[2] = replacement;
    await assert.rejects(renewed.read(), /history gap/);
    await assert.rejects(new OpenCodeSession(f.client, target, undefined, true).attach(saved), /history gap/);
  }
  assert.equal(f.sent(), 1);
});

test("silent tool step cannot seal an incomplete, changing, hidden, unrelated or late record", async () => {
  const step = silentStep();
  const [start, note, tool, end] = step.parts;
  const done = assistant("msg_done");
  for (const parts of [
    [start, note, end], [start, tool], [tool, end], [start, tool, { ...end, reason: "unknown" }],
    [start, { ...tool, state: { ...tool.state, status: "running" } }, end],
    [start, { ...tool, state: { ...tool.state, status: "error" } }, end],
    [start, { ...tool, state: { ...tool.state, input: undefined } }, end],
    [start, tool, { ...tool, id: "prt_duplicate_call" }, end],
    [start, { ...tool, state: { ...tool.state, time: { start: 4 } } }, end],
    [start, { ...note, type: "text", synthetic: true }, tool, end],
    [start, { ...note, type: "text", time: {} }, tool, end],
    [start, { ...note, type: "other" }, tool, end],
  ]) {
    const f = fixture();
    const s = new OpenCodeSession(f.client, target, undefined, true);
    await s.attach();
    f.messages.push(user(), { ...step, parts }, done);
    const snap = await s.read();
    assert.equal(snap.checkpoint.observed[1]?.settled, undefined);
    assert.deepEqual(snap.progress, []);
  }
  for (const mode of ["off", "foreign", "late", "changed-call", "changed-input", "changed-output", "baseline"]) {
    const f = fixture();
    const s = new OpenCodeSession(f.client, target, undefined, mode !== "off");
    if (mode === "baseline") f.messages.push(user());
    await s.attach();
    if (mode !== "baseline") f.messages.push(user());
    if (mode === "late") f.messages.push(done);
    const index = f.messages.length;
    f.messages.push(step);
    if (mode === "foreign") f.messages.push({ ...done, info: { ...done.info, parentID: "msg_base" } });
    else if (mode !== "late") f.messages.push(done);
    if (mode.startsWith("changed-")) {
      let reads = 0;
      const changed = mode === "changed-call" ? { ...tool, callID: "other" } :
        mode === "changed-input" ? { ...tool, state: { ...tool.state, input: { value: "changed" } } } :
        { ...tool, state: { ...tool.state, output: "changed" } };
      f.client.messages = async () => ({ data: f.messages.map((m, i) => i === index && ++reads === 1
        ? { ...step, parts: [start, note, changed, end] } : m) });
    }
    const snap = await s.read();
    assert.equal(snap.checkpoint.observed.find(row => row.id === step.info.id)?.settled, undefined, mode);
    assert.deepEqual(snap.progress, []);
  }
});

test("OpenCode V1: a renewed grant compares legacy Desktop evidence on every read, without retroactive settlement", async () => {
  const f = fixture();
  const s = new OpenCodeSession(f.client, target, undefined, true);
  await s.attach();
  f.messages.push(user(), assistant("msg_old"));
  const saved = (await s.read()).checkpoint;
  delete saved.observed[0]!.settled;
  const sha = (text: string) => createHash("sha256").update(text).digest("hex");
  const proof = { id: input.messageID, partId: input.parts[0].id, sha256: sha(input.parts[0].text) };
  const renew = (legacy = [proof]) => new OpenCodeSession(f.client, target, undefined, true, false, undefined,
    { checkpoint: sha(JSON.stringify(saved)), observed: 2, legacy });
  await assert.rejects(renew([]).attach(saved), /history gap/);
  await assert.rejects(renew([proof, proof]).attach(saved), /history gap/);
  await assert.rejects(renew().attach(), /history gap/);
  const current = renew();
  await current.attach(saved);
  assert.deepEqual((await current.read()).checkpoint, saved);
  f.messages[1] = user(input.messageID, input.parts[0].text + " ");
  await assert.rejects(current.read(), /history gap/);
  f.messages[1] = user(input.messageID, input.parts[0].text, "prt_changed");
  await assert.rejects(renew().attach(saved), /history gap/);
  assert.equal(f.sent(), 0);
});

test("OpenCode V1: an answered manual prompt cannot change under its original ID on reconnect", async () => {
  const f = fixture();
  const desktop = new OpenCodeSession(f.client, target, undefined, true);
  await desktop.attach();
  f.messages.push(user(input.messageID, "partial"));
  assert.equal((await desktop.read()).checkpoint.observed[0]?.settled, undefined);
  f.messages[1] = user();
  f.messages.push(assistant("msg_local_answer"));
  const saved = (await desktop.read()).checkpoint;
  await new OpenCodeSession(f.client, target, undefined, true).attach(saved);
  f.messages[1] = user(input.messageID, "changed after the reply");
  await assert.rejects(new OpenCodeSession(f.client, target, undefined, true).attach(saved), /history gap/);
  // A release that only fingerprinted the reply cannot vouch for the text
  // that happened to be present under its parent ID on a subsequent launch.
  const old = structuredClone(saved);
  delete old.observed[0]!.settled;
  const restored = new OpenCodeSession(f.client, target, undefined, true);
  await restored.attach(old);
  assert.equal((await restored.read()).checkpoint.observed[0]?.settled, undefined);
  assert.equal(f.sent(), 0);
});

test("OpenCode V1: a stable answer does not authenticate a changing manual parent", async () => {
  const f = fixture();
  const session = new OpenCodeSession(f.client, target, undefined, true);
  await session.attach();
  const reply = assistant("msg_local");
  let reads = 0;
  f.client.messages = async () => ({ data: [...f.messages, user(input.messageID, ++reads === 1 ? "old" : "new"), reply] });
  await assert.rejects(session.read(), /history gap/);
  const next = await session.read();
  assert.equal(next.finals.length, 1);
  assert.ok(next.checkpoint.observed[0]?.settled);
});

function desktopFile(messageID = input.messageID) {
  return { type: "file", id: "prt_file", messageID, sessionID: target.sessionID,
    filename: "private-qa.png", mime: "image/png", url: "data:image/png;base64,YWJj",
    source: { type: "file", path: "/private-qa.png", text: { start: 0, end: 4, value: "local-reference" } } };
}

test("V1 binds the file on the oldest page before dispatch, without resolving external URLs", async () => {
  const f = pagedHistory(192);
  const parent = user("msg_prefix0", "local only", "prt_prefix0");
  const file = { ...desktopFile(parent.info.id), url: "file:///private-qa.png" };
  f.messages[0] = { ...parent, parts: [...parent.parts, file] };
  const saved = await f.session.attach();
  assert.doesNotMatch(JSON.stringify(saved), /private-qa|local-reference|file:/);
  file.url = "file:///another-qa.png";
  await assert.rejects(f.session.submit(input, () => true), /history gap/);
  assert.equal(f.sent(), 0);
  await assert.rejects(new OpenCodeSession(f.client, target, f.witness).attach(saved), /history gap/);
});

test("V1 Desktop image or document stays bound to its answer through renewal, including file-only input", async () => {
  for (const fileOnly of [false, true]) {
    const f = fixture();
    const s = new OpenCodeSession(f.client, target, undefined, true);
    await s.attach();
    const file = fileOnly ? { ...desktopFile(), filename: "private-qa.pdf", mime: "application/pdf",
      url: "data:application/pdf;base64,YWJj" } : desktopFile();
    const parent = (p: unknown) => ({ ...user(), parts: [...(fileOnly ? [] : user().parts), p] });
    f.messages.push(parent(file));
    assert.equal((await s.read()).checkpoint.observed[0]?.settled, undefined);
    f.messages.push(assistant("msg_answer"));
    const snap = snapshotSchema.parse(await s.read());
    const saved = snap.checkpoint;
    assert.ok(saved.observed.every(m => m.settled));
    assert.equal(snap.finals[0]?.text, "ok");
    assert.doesNotMatch(JSON.stringify(snap), /private-qa|local-reference|YWJj|base64|image\/png|application\/pdf/);
    const renew = () => new OpenCodeSession(f.client, target, undefined, true, false, undefined,
      { checkpoint: checkpointDigest(saved), observed: 2, legacy: [] });
    f.messages[1] = parent({ ...file, source: { text: file.source.text, path: file.source.path, type: "file" } });
    const grant = renew();
    await grant.attach(saved);
    assert.deepEqual((await grant.read()).checkpoint, saved);
    for (const update of [
      { url: file.url.replace("YWJj", "YWJk") }, { filename: "other" }, { mime: "image/gif" },
      { source: { ...file.source, path: "/other" } }, { source: undefined },
    ]) {
      f.messages[1] = parent({ ...file, ...update });
      await assert.rejects(grant.read(), /history gap/);
      await assert.rejects(renew().attach(saved), /history gap/);
    }
    assert.equal(f.sent(), 0);
  }
});

test("V1 changing or malformed attachments cannot qualify a stable public reply", async () => {
  const f = fixture();
  const s = new OpenCodeSession(f.client, target, undefined, true);
  await s.attach();
  const file = desktopFile();
  let reads = 0;
  f.client.messages = async () => ({ data: [...f.messages,
    { ...user(), parts: [...user().parts, ++reads === 1 ? file : { ...file, url: file.url + "AAAA" }] },
    assistant("msg_reply")] });
  await assert.rejects(s.read(), /history gap/);
  f.client.messages = async () => ({ data: [...f.messages,
    { ...user(), parts: [...user().parts, { ...file, url: undefined }] }, assistant("msg_reply")] });
  await assert.rejects(s.read(), /history gap/);
});

test("V1 tool attachments are private and their exact history is checked on reconnect", async () => {
  for (const preamble of [false, true]) {
    const f = fixture();
    const s = new OpenCodeSession(f.client, target, undefined, true);
    await s.attach();
    const step = silentStep();
    const file = desktopFile(step.info.id);
    const [start, note, call, finish] = step.parts;
    const tool = { ...call, state: { ...call.state, attachments: [file] } };
    f.messages.push(user(), { ...step, parts: [start, ...(preamble ? assistant(step.info.id, "tool-calls", "update").parts : []),
      note, tool, finish] }, assistant("msg_final"));
    const snap = await s.read();
    assert.equal(snap.progress.length, preamble ? 1 : 0);
    assert.ok(snap.checkpoint.observed.every(m => m.settled));
    assert.doesNotMatch(JSON.stringify(snap), /private-qa|local-reference|YWJj|base64/);
    await new OpenCodeSession(f.client, target, undefined, true).attach(snap.checkpoint);
    file.url = "data:image/png;base64,YWJk";
    await assert.rejects(new OpenCodeSession(f.client, target, undefined, true).attach(snap.checkpoint), /history gap/);
    file.sessionID = "ses_other";
    await assert.rejects(new OpenCodeSession(f.client, target, undefined, true).attach(), /history gap|conflict/);
  }
});

test("OpenCode V1: no retry after ambiguous call, exact history required on recovery", async () => {
  const f = fixture();
  let attempts = 0;
  f.client.promptAsync = async () => { attempts++; throw Error("not public"); };
  await f.session.attach();
  await f.session.submit(input, () => true);
  f.messages.push(user("msg_other", "marker", "prt_other"));
  assert.equal((await f.session.read()).admission, "unknown");
  await assert.rejects(f.session.submit(prepareText("another", { agent, model }), () => true));
  assert.equal(attempts, 1);
  f.messages.push(user(input.messageID, "different"));
  await assert.rejects(f.session.read(), /conflict/);
});

test("OpenCode V1: isolate scope, context, duration of authority and identity", async () => {
  for (const change of [{ id: "ses_B" }, { projectID: "other" }, { directory: directory + "2" },
    { parentID: "ses_parent" }, { version: "1.20.0" }, { time: { archived: 42 } }]) {
    const f = fixture();
    Object.assign(f.origin, change);
    await assert.rejects(f.session.attach());
    assert.equal(f.sent(), 0);
  }
  const f = fixture();
  await f.session.attach();
  await assert.rejects(f.session.submit(input, () => false));
  await assert.rejects(f.session.submit(prepareText("oops", { agent: "build", model }), () => true));
  f.messages.push({ ...assistant("msg_other"), info: { ...assistant("msg_other").info, sessionID: "ses_B" } });
  await assert.rejects(f.session.read());
  assert.equal(f.sent(), 0);
});

test("OpenCode V1: no old messages, secret parts, summaries, tool results or false finals", async () => {
  const f = fixture();
  f.messages.push(assistant("msg_prior", "stop", "old"));
  await f.session.attach();
  f.messages.push(assistant("msg_step", "tool-calls", "not final"), assistant("msg_wait", "unknown", "ambiguous"),
    { ...assistant("msg_summary"), info: { ...assistant("msg_summary").info, summary: true } },
    { ...assistant("msg_error"), info: { ...assistant("msg_error").info, error: { message: "private" } } });
  const end = assistant("msg_end");
  f.messages.push({ ...end, parts: [...end.parts, { ...end.parts[0], id: "prt_h", synthetic: true, text: "hidden" },
    { ...end.parts[0], id: "prt_r", type: "reasoning", text: "secret" }] });
  const snapshot = await f.session.read();
  assert.deepEqual(snapshot.finals, [{ id: "msg_end", parentID: input.messageID, text: "ok" }]);
  assert.equal(snapshot.unresolved, 1);
  assert.doesNotMatch(JSON.stringify(snapshot), /secret|hidden|old|private|not final|ambiguous/);
  f.messages.shift();
  await assert.rejects(f.session.read(), /gap/);
});

test("OpenCode V1: reject unstable, busy, truncated or failed baseline", async () => {
  const f = fixture();
  let i = 0;
  f.client.messages = async () => ({ data: [user("msg_" + ++i)] });
  await assert.rejects(f.session.attach());
  f.client.messages = async () => ({ data: [user()], response: { status: 200, headers: new Headers({ "X-Next-Cursor": "next" }) } });
  await assert.rejects(f.session.attach());
  f.client.messages = async () => ({ data: [user()] });
  f.client.status = async () => ({ data: { ses_A: { type: "busy" } } });
  await assert.rejects(f.session.attach());
  f.client.status = async () => ({ data: {}, error: "failed" });
  await assert.rejects(f.session.attach());
});

test("OpenCode V1: unknown after disconnect only reconciles beyond the original boundary", async () => {
  const f = fixture();
  const boundary = await f.session.attach();
  await f.session.submit(input, () => true);
  const next = new OpenCodeSession(f.client, target);
  await next.attach(boundary, input);
  assert.equal((await next.read()).admission, "unknown");
  await assert.rejects(next.submit(input, () => true));
  f.messages.push(user(), assistant("msg_1"));
  assert.equal((await next.read()).admission, "confirmed");
  f.messages.splice(1, 1);
  await assert.rejects(next.read(), /gap/);
  assert.equal(f.sent(), 1);
});

function pilot() {
  const f = fixture();
  f.messages.push({ ...assistant("msg_control"), info: { ...assistant("msg_control").info, parentID: "msg_base" } });
  const host = { directory, project: { id: target.projectID }, client: { session: f.client } };
  const pin = { target, pid: process.pid, ppid: process.ppid, expires: Date.now() + 60_000, texts: ["marker"],
    witness: { prompt: "control", answer: "ok", selection: { model, agent } } };
  const frames: PilotFrame[] = [];
  let connected = true;
  const link = { available: () => connected, post: (frame: PilotFrame) => { frames.push(frame); },
    close: () => { connected = false; } };
  return { ...f, host, pin, frames, link };
}

test("model access preserves text-era seals through IPC and never downgrades later proof on revocation", async t => {
  const f = pilot();
  const addModel = <T extends { info: object }>(m: T) => ({ ...m, info: { ...m.info, ...model } });
  f.messages[1] = addModel({ ...assistant("msg_control"), info: { ...assistant("msg_control").info, parentID: "msg_base" } });
  const text = new OpenCodeSession(f.client, target, f.pin.witness, true);
  await text.attach();
  f.messages.push(user(), addModel(silentStep()), addModel(assistant("msg_done")));
  const original = (await text.read()).checkpoint;
  assert.ok(original.observed.every(m => m.settled));
  const count = original.ids.length + original.observed.length;
  const grant = { providerID: model.providerID, ids: [model.modelID] };
  const provider = { list: async () => ({ data: { connected: [], all: [] } }) };
  const pin = { ...f.pin, texts: [], expires: null, ownerText: { source: crypto.randomUUID(),
    peerId: 2_000_000_001, ownerId: 42, groupId: 101, models: grant } };
  const host = { ...f.host, client: { ...f.host.client, provider } };
  const peer = connectPilot(host, pin, f.link);
  t.after(peer.dispose);
  const client = new PilotClient(peer.hello, req => {
    void peer.receive(req).then(() => {
      for (const frame of f.frames.splice(0)) client.receive(frame);
      if (!f.link.available()) client.close();
    });
  }, () => {}, 2000, process.pid);
  assert.deepEqual(await client.attach(original, undefined, count), original);
  assert.deepEqual((await client.read()).checkpoint, original);
  const next = addModel(assistant("msg_next"));
  next.info.parentID = "msg_user2";
  f.messages.push(user("msg_user2", "second", "prt_user2"), next);
  const expanded = (await client.read()).checkpoint;
  assert.equal(expanded.observed.length, original.observed.length + 2);
  assert.deepEqual(expanded.observed.slice(0, original.observed.length), original.observed);
  assert.ok(expanded.observed.at(-1)?.settled);
  const reconnect = (n: number) => new OpenCodeSession(f.client, target, f.pin.witness, true).attach(expanded, undefined, n);
  assert.deepEqual(await reconnect(count), expanded);
  for (const bad of [-1, 0, 1, count + 2, count + 3]) await assert.rejects(reconnect(bad), HistoryGap);
  next.info.modelID = "other";
  await assert.rejects(reconnect(count), HistoryGap);
  next.info.modelID = model.modelID;
  f.messages[4] = addModel(assistant("msg_done", "stop", "changed"));
  await assert.rejects(reconnect(count), HistoryGap);
  assert.equal(f.sent(), 0);
});

test("only a granted private OpenCode plugin advertises root creation and rechecks publication on use", async t => {
  const f = pilot();
  const policy = creationPolicy();
  const config = { share: "disabled" };
  const disabled = new PilotClient({ protocol: pilotProtocol, epoch: crypto.randomUUID(), kind: "connected", pid: process.ppid },
    () => assert.fail("no command for a legacy plugin"), () => {});
  assert.equal(disabled.createSession, undefined);
  const pin = { ...f.pin, texts: [], expires: null, ownerText: {
    source: crypto.randomUUID(), peerId: 2_000_000_001, ownerId: 42, groupId: 101, createSession: true as const,
  } };
  const ticket = { id: crypto.randomUUID(), at: Date.now() };
  const row = { ...f.origin, id: "ses_New", title: creationTitle(ticket), time: { created: ticket.at } };
  let posts = 0;
  const sdk: SessionClient & CreationClient = {
    ...f.client,
    list: async () => ({ data: posts ? [row] : [] }),
    get: async ({ path }) => ({ data: path.id === row.id ? row : f.origin }),
    create: async options => {
      assert.deepEqual(options.query, { directory });
      assert.deepEqual(options.body, { title: row.title });
      posts++;
      return { data: row };
    },
  };
  const old = process.env.OPENCODE_AUTO_SHARE;
  t.after(() => { if (old === undefined) delete process.env.OPENCODE_AUTO_SHARE; else process.env.OPENCODE_AUTO_SHARE = old; });
  process.env.OPENCODE_AUTO_SHARE = "0";
  assert.equal(policy.privateOnly(), false);
  for (const bad of [{ share: "auto" }, { autoshare: true }, { share: "unknown" }, null, []]) {
    policy.config(bad);
    assert.equal(policy.privateOnly(), false);
  }
  policy.config(config);
  const host = { ...f.host, privateCreation: policy.privateOnly, client: { session: sdk } };
  const server = connectPilot(host, pin, f.link);
  t.after(server.dispose);
  const client = new PilotClient(server.hello, req => {
    void server.receive(req).then(() => {
      for (const frame of f.frames.splice(0)) client.receive(frame);
      if (!f.link.available()) client.close();
    });
  }, () => {}, 2000, process.pid);
  await client.attach();
  assert.ok(client.createSession);
  process.env.OPENCODE_AUTO_SHARE = "true";
  assert.deepEqual(await client.createSession(ticket, "create"), { state: "refused" });
  assert.equal(posts, 0);
  process.env.OPENCODE_AUTO_SHARE = "false";
  assert.deepEqual(await client.createSession(ticket, "create"), { state: "created", sessionID: row.id });
  assert.deepEqual(await client.createSession(ticket, "check"), { state: "found", sessionID: row.id });
  assert.equal(posts, 1);
  assert.equal(f.sent(), 0);
});

function blankProject() {
  const f = fixture();
  f.messages.length = 0;
  const ticket = { id: crypto.randomUUID(), at: Date.now() - 100 };
  const receipt = { ticket, result: { state: "created", sessionID: target.sessionID } } as const;
  const row = { ...f.origin, title: creationTitle(ticket), time: { created: ticket.at + 1 } };
  const parent = { ...target, sessionID: "ses_original" };
  const entries: unknown[] = [row];
  const client: SessionClient & CreationClient = {
    ...f.client, get: async () => ({ data: row }), list: async () => ({ data: entries }),
  };
  const open = () => createdSession(client, parent, receipt, { agent, model }, () => true);
  return { ...f, open, parent, client, receipt, row, entries };
}

test("a confirmed empty OpenCode session accepts the first VK input without sending a marker", async () => {
  const f = blankProject();
  await assert.rejects(f.session.attach());
  const fresh = await f.open();
  const saved = await fresh.attach();
  assert.equal(snapshotSchema.parse(await fresh.read()).count, 0);
  assert.equal(f.sent(), 0);
  await assert.rejects(new OpenCodeSession(f.client, target).attach(saved));
  await fresh.submit(input, () => true);
  assert.equal(f.sent(), 1);
  const restored = await f.open();
  await restored.attach(saved, inputProof(input, target.sessionID));
  assert.equal((await restored.read()).admission, "unknown");
  f.messages.push(user(), assistant("msg_answer"));
  const ready = snapshotSchema.parse(await restored.read());
  assert.equal(ready.admission, "confirmed");
  assert.equal(ready.finals[0]?.text, "ok");
  assert.equal(f.sent(), 1);
  const again = await f.open();
  await again.attach(ready.checkpoint);
  const replay = await again.read();
  assert.deepEqual(replay.finals, ready.finals);
  assert.deepEqual(replay.checkpoint, ready.checkpoint);
  f.messages.length = 0;
  await assert.rejects(again.read(), HistoryGap);
});

test("a created session offers the first model without a fake message and rejects a stale empty choice", async t => {
  for (const race of [false, "input", "revision", "other"] as const) {
    const f = blankProject();
    const wire = pilot();
    const models = { providerID: "test", ids: ["small", "large"] };
    const ownerText = { source: f.receipt.ticket.id, peerId: 2_000_000_001, ownerId: 42, groupId: 101,
      models, compact: true as const };
    const witness = { receipt: f.receipt, fromSessionID: f.parent.sessionID, selection: { agent, model } };
    const pin = { ...wire.pin, expires: null, texts: [], ownerText, witness };
    const provider = { list: async () => ({ data: { connected: ["test"], all: [{ id: "test",
      models: { small: { id: "small" }, large: { id: "large" } } }] } }) };
    const host = { ...wire.host, client: { session: f.client, provider }, privateCreation: () => true };
    const sent: unknown[] = [];
    f.client.promptAsync = async ({ body }) => { sent.push(body); return { response: { status: 204 } }; };
    f.client.summarize = async () => assert.fail("cannot compact an empty session");
    const server = connectPilot(host, pin, wire.link);
    t.after(server.dispose);
    const client = new PilotClient(server.hello, req => {
      void server.receive(req).then(() => {
        for (const frame of wire.frames.splice(0)) client.receive(frame);
        if (!wire.link.available()) client.close();
      });
    }, () => {}, 2000, process.pid);
    assert.equal((await client.attach()).created, true);
    const blank = await client.read([], true);
    assert.deepEqual(blank.models?.ids, ["small", "large"]);
    assert.match(blank.models!.after, /^empty-[a-f0-9]{64}$/u);
    assert.equal(blank.compact?.after, undefined);
    assert.throws(() => snapshotSchema.parse({ ...blank, status: "busy" }));
    assert.throws(() => snapshotSchema.parse({ ...blank, models: { ...blank.models, after: "msg_fake" } }));
    assert.deepEqual(sent, []);
    const selected = { ...model, modelID: "large" };
    const first = prepareText("test", { agent, model: selected });
    if (race === "input") f.messages.push(user(), assistant("msg_local"));
    if (race === "revision") Object.assign(f.row.time, { updated: f.row.time.created + 1 });
    const position = race === "other" ? "empty-" + "a".repeat(64) : blank.models!.after;
    assert.equal(await client.submit(first, position), race ? false : undefined);
    assert.deepEqual(sent, race ? [] : [first]);
    if (!race) {
      const u = user(first.messageID, first.parts[0].text, first.parts[0].id);
      const a = assistant("msg_answer");
      f.messages.push({ ...u, info: { ...u.info, model: selected } },
        { ...a, info: { ...a.info, ...selected, parentID: first.messageID } });
      const done = await client.read([], true);
      assert.equal(done.finals[0]?.verifiedModel, "large");
      assert.equal(done.models?.after, "msg_answer");
      assert.equal(done.compact?.after, "msg_answer");
      assert.throws(() => snapshotSchema.parse({ ...done, models: blank.models }));
    }
    server.dispose();
  }
});

test("a dedicated private pilot checks a creation receipt on attach without a second create or a prompt", async t => {
  const f = blankProject();
  const wire = pilot();
  const ownerText = { source: crypto.randomUUID(), peerId: 2_000_000_001, ownerId: 42, groupId: 101 };
  const witness = { receipt: f.receipt, fromSessionID: f.parent.sessionID, selection: { agent, model } };
  const pin = { ...wire.pin, expires: null, texts: [], ownerText, witness };
  const host = { ...wire.host, client: { session: f.client }, privateCreation: () => true };
  assert.throws(() => connectPilot(host, { ...pin, target: f.parent }, wire.link));
  assert.throws(() => connectPilot(host, { ...pin, ownerText: undefined }, wire.link));
  assert.throws(() => connectPilot(host, { ...pin, ownerText: { ...ownerText, createSession: true } }, wire.link));
  assert.throws(() => connectPilot(host, { ...pin, ownerText: { ...ownerText, files: true } }, wire.link));
  assert.throws(() => connectPilot({ ...host, privateCreation: () => false }, pin, wire.link));
  let canRead = true;
  const server = connectPilot({ ...host, privateCreation: () => canRead }, pin, wire.link);
  t.after(server.dispose);
  const client = new PilotClient(server.hello, req => {
    void server.receive(req).then(() => {
      for (const frame of wire.frames.splice(0)) client.receive(frame);
      if (!wire.link.available()) client.close();
    });
  }, () => {}, 2000, process.pid);
  assert.equal(client.createSession, undefined);
  assert.equal((await client.attach()).created, true);
  assert.equal((await client.read()).count, 0);
  assert.equal(f.sent(), 0);
  await client.submit(input);
  assert.equal(f.sent(), 1);
  canRead = false;
  await assert.rejects(client.read());
});

test("an empty session needs its exact private root and rejects a competing first input", async () => {
  const f = blankProject();
  const connect = () => f.open().then(s => s.attach());
  await assert.rejects(createdSession(f.client, f.parent, { ...f.receipt, result: { state: "unknown" } },
    { agent, model }, () => true));
  await assert.rejects(createdSession(f.client, f.parent, f.receipt, { agent, model }, () => false));
  f.entries.push(f.row);
  await assert.rejects(connect());
  f.entries.pop();
  for (const patch of [{ parentID: "ses_child" }, { share: {} }, { workspaceID: "other" }, { directory: "other" },
    { title: "other" }, { id: "ses_other" }, { time: { created: f.receipt.ticket.at, archived: 100 } }]) {
    f.entries[0] = { ...f.row, ...patch };
    await assert.rejects(connect());
  }
  f.entries[0] = f.row;
  const s = await f.open();
  const saved = await s.attach();
  f.row.time.created++;
  await assert.rejects((await f.open()).attach(saved), HistoryGap);
  f.row.time.created--;
  f.messages.push(user("msg_manual", "desktop", "prt_manual"));
  await assert.rejects(connect());
  assert.equal(await s.submit(input, () => true), false);
  const manual = user("msg_manual", "desktop", "prt_manual");
  f.messages[0] = { ...manual, info: { ...manual.info, variant: "other" } };
  await assert.rejects(s.read(), HistoryGap);
  assert.equal(f.sent(), 0);
});

test("OpenCode creation checks scope, never treats an ambiguous list or missing response as permission to retry", async () => {
  const f = fixture();
  const ticket = { id: crypto.randomUUID(), at: Date.now() };
  const row = { ...f.origin, id: "ses_New", title: creationTitle(ticket), time: { created: ticket.at } };
  let posts = 0;
  let rows: unknown = [];
  let found: unknown = row;
  const sdk: SessionClient & CreationClient = {
    ...f.client,
    list: async () => ({ data: rows }),
    create: async () => { posts++; rows = [row]; throw Error("lost"); },
    get: async ({ path }) => ({ data: path.id === row.id ? found : f.origin }),
  };
  const run = (mode: "create" | "check") => createOrCheck(sdk, target, ticket, mode, () => true);
  assert.deepEqual(await run("create"), { state: "unknown" });
  assert.deepEqual(await run("check"), { state: "found", sessionID: row.id });
  for (const change of [{ parentID: "ses_Old" }, { projectID: "foreign" }, { directory: directory + "-old" },
    { share: {} }, { version: "2" }, { time: { created: ticket.at - 1 } }, { id: "ses_Other" }, { title: "other" }]) {
    found = { ...row, ...change };
    assert.deepEqual(await run("check"), { state: "unknown" });
  }
  found = row;
  rows = [row, row];
  assert.deepEqual(await run("check"), { state: "unknown" });
  assert.deepEqual(await run("create"), { state: "unknown" });
  rows = undefined;
  assert.deepEqual(await run("check"), { state: "unknown" });
  assert.deepEqual(await run("create"), { state: "refused" });
  rows = [];
  sdk.get = async () => ({ data: { ...f.origin, projectID: "different" } });
  assert.deepEqual(await run("create"), { state: "refused" });
  assert.equal(posts, 1);
});

test("owner pairing survives 59/60/61 minutes and a day, but old commands still expire", async t => {
  const start = Date.now();
  t.mock.timers.enable({ apis: ["Date"], now: start });
  const f = pilot();
  assert.throws(() => connectPilot(f.host, { ...f.pin, expires: null }, f.link));
  const ownerText = { source: crypto.randomUUID(), peerId: 2_000_000_025, ownerId: 42, groupId: 101 };
  const grant = { ...f.pin, expires: null, texts: [], ownerText };
  const p = connectPilot(f.host, grant, f.link);
  t.after(p.dispose);
  let seq = 0;
  const header = () => ({ protocol: pilotProtocol, epoch: p.epoch, seq: ++seq, until: Date.now() + 5000 });
  await p.receive({ ...header(), kind: "attach" });
  assert.equal(f.frames.at(-1)?.kind, "attached");
  for (const minutes of [59, 60, 61, 1440]) {
    t.mock.timers.setTime(start + minutes * 60_000);
    await p.receive({ ...header(), kind: "read" });
    assert.equal(f.frames.length, seq);
    assert.equal(f.frames.at(-1)?.kind, "snapshot");
    assert.ok(f.link.available());
  }
  await p.receive({ ...header(), until: start + 5000, kind: "submit", input });
  assert.equal(f.sent(), 0);
  assert.equal(f.link.available(), false);
  const fresh = pilot();
  const restarted = connectPilot(fresh.host, grant, fresh.link);
  t.after(restarted.dispose);
  assert.notEqual(restarted.epoch, p.epoch);
  await restarted.receive({ ...header(), epoch: restarted.epoch, seq: 1, kind: "attach" });
  assert.equal(fresh.frames.at(-1)?.kind, "attached");
});

test("OpenCode pilot: exact pairing, serialized operations and bounded wakeups for one session", async () => {
  const f = pilot();
  const p = connectPilot(f.host, f.pin, f.link);
  let seq = 0;
  const request = (body: object) => p.receive({ protocol: pilotProtocol, epoch: p.epoch, seq: ++seq, until: Date.now() + 5000, ...body });
  await request({ kind: "attach" });
  assert.equal(f.frames.at(-1)?.kind, "attached");
  const wake = (id: string) => p.event({ event: { type: "message.part.updated", properties: {
    part: { sessionID: id, text: "never serialize this" } } } });
  wake("ses_B");
  assert.equal(f.frames.length, 1);
  for (let i = 0; i < 1000; i++) wake("ses_A");
  assert.equal(f.frames.filter(frame => frame.kind === "changed").length, 1);
  await request({ kind: "submit", input });
  assert.equal(f.frames.at(-1)?.kind, "submit-result");
  assert.equal(f.sent(), 1);
  f.messages.push(user(), assistant("msg_1"));
  await request({ kind: "read" });
  const last = f.frames.at(-1);
  assert.ok(last?.kind === "snapshot");
  assert.equal(last.snapshot.admission, "confirmed");
  assert.equal(last.snapshot.finals[0]?.text, "ok");
  wake("ses_A");
  assert.equal(f.frames.filter(frame => frame.kind === "changed").length, 2);
  p.dispose();
  assert.equal(f.link.available(), false);
  assert.doesNotMatch(JSON.stringify(f.frames), /never serialize|"control"|prt_base/);
});

test("OpenCode V1 guard: a changed session at the end of dispatch checks is a definite non-attempt", async () => {
  for (const change of [{ id: "ses_B" }, { projectID: "other" }, { directory: directory + "2" },
    { version: "2.0" }, { parentID: "ses_parent" }, { revert: {} }, { time: { archived: 12 } },
    { time: { created: 3, updated: 2 } }, { time: { created: 1, updated: 3 } }, { time: { compacting: 11 } }]) {
    const f = pilot();
    Object.assign(f.origin, { time: { created: 1, updated: 2 } });
    const peer = connectPilot(f.host, f.pin, f.link);
    try {
      const common = { epoch: peer.epoch, until: Date.now() + 5000, protocol: pilotProtocol };
      await peer.receive({ ...common, seq: 1, kind: "attach" });
      f.client.status = async () => {
        Object.assign(f.origin, change);
        return { data: {} };
      };
      await peer.receive({ ...common, seq: 2, kind: "submit", input });
      assert.equal(f.sent(), 0, JSON.stringify(change));
      assert.deepEqual(f.frames.at(-1), { kind: "submit-result", epoch: peer.epoch, seq: 2, attempted: false });
    } finally { peer.dispose(); }
  }
});

test("OpenCode pilot: a capacity refusal leaves the same channel readable", async () => {
  const f = pilot();
  const peer = connectPilot(f.host, f.pin, f.link);
  const common = { epoch: peer.epoch, until: Date.now() + 5000, protocol: pilotProtocol };
  await peer.receive({ ...common, seq: 1, kind: "attach" });
  Object.assign(f.messages[0]!, { metadata: "x".repeat(1_997_000) });
  await peer.receive({ ...common, seq: 2, kind: "submit", input });
  assert.equal(f.sent(), 0);
  assert.deepEqual(f.frames.at(-1), { kind: "submit-result", epoch: peer.epoch, seq: 2, attempted: false });
  await peer.receive({ ...common, seq: 3, kind: "read" });
  assert.equal(f.frames.at(-1)?.kind, "snapshot");
  assert.equal(f.link.available(), true);
  peer.dispose();
});

test("OpenCode pilot: foreign process, workspace, marker or overlapping instance cannot send", async () => {
  const f = pilot();
  assert.throws(() => connectPilot(f.host, { ...f.pin, pid: 0 }, f.link));
  assert.throws(() => connectPilot(f.host, { ...f.pin, target: { ...target, version: "2.0.0" } }, f.link));
  assert.throws(() => connectPilot({ ...f.host, directory: directory + "2" }, f.pin, f.link));
  const p = connectPilot(f.host, { ...f.pin, witness: { ...f.pin.witness, prompt: "wrong" } }, f.link);
  await p.receive({ kind: "attach", protocol: pilotProtocol, epoch: p.epoch, seq: 1, until: Date.now() + 5000 });
  assert.equal(f.link.available(), false);
  assert.equal(f.sent(), 0);
  const a = pilot();
  const first = connectPilot(a.host, a.pin, a.link);
  const b = pilot();
  assert.throws(() => connectPilot(b.host, b.pin, b.link));
  assert.equal(a.link.available(), false);
  first.dispose();
});

test("OpenCode pilot: stale, expired, unsupported and out-of-order frames fail before side effects", async () => {
  for (const bad of [{ epoch: "old" }, { seq: 1 }, { until: 0 }, { kind: "abort" }, { path: "untrusted" },
    { input: prepareText("not allowed", { model, agent }) }]) {
    const f = pilot();
    const p = connectPilot(f.host, f.pin, f.link);
    const header = { protocol: pilotProtocol, epoch: p.epoch, until: Date.now() + 5000 };
    await p.receive({ kind: "attach", seq: 1, ...header });
    await p.receive({ kind: "submit", seq: 2, input, ...header, ...bad });
    assert.equal(f.sent(), 0);
    assert.equal(f.link.available(), false);
  }
});

test("OpenCode pilot: loss of authority while reading the preflight prevents the write", async () => {
  const f = pilot();
  const p = connectPilot(f.host, f.pin, f.link);
  const header = { protocol: pilotProtocol, epoch: p.epoch, until: Date.now() + 5000 };
  await p.receive({ kind: "attach", seq: 1, ...header });
  f.client.status = async () => { p.dispose(); return { data: {} }; };
  await p.receive({ kind: "submit", seq: 2, input, ...header });
  assert.equal(f.sent(), 0);
});

test("OpenCode pilot: activity during baseline, missing history and changed final invalidate the connection", async () => {
  const f = pilot();
  const p = connectPilot(f.host, f.pin, f.link);
  f.client.status = async () => {
    p.event({ event: { type: "session.status", properties: { sessionID: target.sessionID } } });
    return { data: {} };
  };
  await p.receive({ kind: "attach", protocol: pilotProtocol, seq: 1, epoch: p.epoch, until: Date.now() + 5000 });
  assert.equal(f.link.available(), false);
  assert.equal(f.frames.length, 0);
  const g = fixture();
  const boundary = await g.session.attach();
  g.messages.push(user(), assistant("msg_1"));
  await g.session.read();
  g.messages[2] = assistant("msg_1", "stop", "edited");
  await assert.rejects(g.session.read(), /gap/);
  const h = fixture();
  const changed = { ...target, directory: directory + "2" };
  h.origin.directory = changed.directory;
  await assert.rejects(new OpenCodeSession(h.client, changed).attach(boundary), /gap/);
});

test("OpenCode pilot: a cached pre-checkpoint plugin and an old client cannot exchange commands", async () => {
  const f = pilot();
  const peer = connectPilot(f.host, f.pin, f.link);
  let reads = 0;
  f.client.get = async () => { reads++; return { data: f.origin }; };
  await peer.receive({ epoch: peer.epoch, kind: "attach", seq: 1, until: Date.now() + 5000 });
  assert.equal(reads, 0);
  assert.equal(f.link.available(), false);
  const old = { kind: "connected", pid: process.ppid, epoch: peer.epoch };
  assert.throws(() => new PilotClient(old, () => {}, () => {}));
  assert.throws(() => new PilotClient({ ...old, protocol: 999 }, () => {}, () => {}));
  const prior = "vkodex.opencode/12";
  assert.throws(() => new PilotClient({ ...old, protocol: prior }, () => {}, () => {}));
  assert.throws(() => new PilotClient({ ...old, protocol: "vkodex.opencode/8" }, () => {}, () => {}));
  assert.throws(() => new PilotClient({ ...old, protocol: "vkodex.opencode/9" }, () => {}, () => {}));
  assert.throws(() => new PilotClient({ ...old, protocol: "vkodex.opencode/10" }, () => {}, () => {}));
  assert.throws(() => new PilotClient({ ...old, protocol: "vkodex.opencode/11" }, () => {}, () => {}));
  const cached = pilot();
  cached.client.get = f.client.get;
  const next = connectPilot(cached.host, cached.pin, cached.link);
  await next.receive({ epoch: next.epoch, protocol: prior, kind: "attach", seq: 1, until: Date.now() + 5000 });
  assert.equal(reads, 0);
  assert.equal(cached.link.available(), false);
});

test("OpenCode pilot: a timeout or a late response from the old connection cannot cause a second call", async () => {
  let sends = 0;
  const hello = { kind: "connected", protocol: pilotProtocol, epoch: crypto.randomUUID(), pid: process.ppid };
  const lost = new PilotClient(hello, () => { sends++; }, () => {}, 15);
  await assert.rejects(lost.submit(input), /disconnected/);
  lost.receive({ epoch: hello.epoch, seq: 1, kind: "submit-result", attempted: true });
  await assert.rejects(lost.submit(input), /unavailable/);
  const next = new PilotClient({ ...hello, epoch: crypto.randomUUID() }, () => { sends++; }, () => {});
  const read = next.read();
  next.receive({ epoch: "old", seq: 1, kind: "submit-result", attempted: true });
  await assert.rejects(read, /disconnected/);
  assert.equal(sends, 2);
});

test("OpenCode pilot: inherited IPC client can submit, observe and disconnect without a public listener",
  { timeout: 15_000 }, async t => {
    const f = pilot();
    let sent = 0;
    const options: ForkOptions & { windowsHide: true } = {
      execArgv: ["--import", "tsx"], stdio: ["ignore", "ignore", "inherit", "ipc"], windowsHide: true,
      // The test-only tsx loader needs its cache in the same scratch directory
      // as the parent, even when the system temp directory is read-only.
      env: process.platform === "win32" ? { SystemRoot: process.env.SystemRoot, TEMP: tmpdir() } : { TMPDIR: tmpdir() },
    };
    const child = fork(new URL("./opencode-pilot-child.mjs", import.meta.url), options);
    const exit = once(child, "exit");
    let attached = 0;
    const hooks = bindPilotChild(f.host, f.pin, child, () => { attached++; });
    t.after(() => hooks.dispose());
    f.client.promptAsync = async ({ body }) => {
      sent++;
      assert.equal(body.parts[0].text, "marker");
      const end = assistant("msg_reply");
      end.info.parentID = body.messageID;
      f.messages.push(user(body.messageID, body.parts[0].text, body.parts[0].id), end);
      await hooks.event({ event: { type: "message.updated", properties: { info: { sessionID: target.sessionID } } } });
      return { response: { status: 204 } };
    };
    const [code] = await exit;
    assert.equal(code, 0);
    assert.equal(sent, 1);
    assert.equal(attached, 1);
    assert.equal(child.connected, false);
    assert.equal(await hooks.dispose(), undefined);
  });

test("OpenCode V1: distinguish error, abort, unfinished text and a real completion without public text", async () => {
  const f = fixture();
  await f.session.attach();
  for (const [id, name] of [["msg_fail", "ApiError"], ["msg_stop", "MessageAbortedError"]] as const) {
    f.messages.push({ ...assistant(id), info: { ...assistant(id).info, error: { name, message: "private" } } });
  }
  f.messages.push({ ...assistant("msg_empty"), parts: [] });
  const partial = assistant("msg_partial");
  f.messages.push({ ...partial, parts: [{ ...partial.parts[0], time: {} }] });
  const snapshot = await f.session.read();
  assert.deepEqual(snapshot.outcomes, [
    { id: "msg_fail", parentID: input.messageID, state: "failed" },
    { id: "msg_stop", parentID: input.messageID, state: "aborted" },
    { id: "msg_empty", parentID: input.messageID, state: "no_text" },
    { id: "msg_partial", parentID: input.messageID, state: "unresolved" },
  ]);
  assert.deepEqual(snapshot.finals, []);
  assert.doesNotMatch(JSON.stringify(snapshot), /private/);
});

test("OpenCode V1: persisted checkpoint detects a missing or replaced confirmed item after a reconnect", async () => {
  const f = fixture();
  await f.session.attach();
  await f.session.submit(input, () => true);
  f.messages.push(user(), assistant("msg_final"));
  const state = await f.session.read();
  assert.equal(state.admission, "confirmed");
  assert.ok(state.checkpoint);
  assert.doesNotMatch(JSON.stringify(state.checkpoint), /marker|control|"ok"/);
  const next = new OpenCodeSession(f.client, target);
  await next.attach(state.checkpoint);
  assert.deepEqual((await next.read()).finals, state.finals);
  f.messages[2] = assistant("msg_final", "stop", "substituted");
  await assert.rejects(new OpenCodeSession(f.client, target).attach(state.checkpoint), /gap/);
  f.messages.splice(1);
  await assert.rejects(new OpenCodeSession(f.client, target).attach(state.checkpoint), /gap/);
});

test("OpenCode V1: an item that disappears between samples is a gap, a new header is not proof", async () => {
  const f = fixture();
  await f.session.attach();
  await f.session.submit(input, () => true);
  let reads = 0;
  f.client.messages = async () => ({ data: [...f.messages, ++reads === 1 ? { ...user(), parts: [] } : user()] });
  assert.equal((await f.session.read()).admission, "unknown");
  assert.equal((await f.session.read()).admission, "confirmed");
  f.client.messages = async () => ({ data: [...f.messages, user(), ...(reads++ === 4 ? [assistant("msg_vanish")] : [])] });
  await assert.rejects(f.session.read(), /gap/);
});

test("OpenCode V1: replay cannot bind to a pre-existing identical control input", async () => {
  const f = fixture();
  f.messages.push(user());
  const saved = await f.session.attach();
  const next = new OpenCodeSession(f.client, target);
  await assert.rejects(next.attach(saved, input), /conflict/);
  assert.equal(f.sent(), 0);
});

test("OpenCode V1: exhausted snapshot budget blocks dispatch before growing beyond readable history", async () => {
  const f = pagedHistory(252);
  await f.session.attach();
  f.messages.push(user("msg_extra", "other", "prt_extra"), assistant("msg_final"));
  assert.equal(await f.session.submit(input, () => true), false);
  assert.equal((await f.session.read()).count, 256);
  assert.equal(f.sent(), 0);
});

test("owner release keeps the first input independently verifiable after a new submission", async () => {
  const f = fixture();
  const baseline = await f.session.attach();
  await f.session.submit(input, () => true);
  const checked = [{ input, abandoned: true }];
  assert.deepEqual((await f.session.read(checked)).confirmed, []);
  const next = prepareText("other", { agent, model });
  f.client.promptAsync = async () => ({ response: { status: 204 } });
  await f.session.submit(next, () => true);
  f.messages.push(user());
  const snapshot = await f.session.read([...checked, { input: next, abandoned: false }]);
  assert.deepEqual(snapshot.confirmed, [input.messageID]);
  assert.equal(snapshot.admission, "unknown");
  const restarted = new OpenCodeSession(f.client, target);
  await restarted.attach(baseline);
  assert.deepEqual((await restarted.read(checked)).confirmed, [input.messageID]);
  f.messages[1] = user(input.messageID, "incorrect");
  await assert.rejects(restarted.read(checked), /gap|conflict/);
});

test("private IPC rejects a forged receipt and an unexpected snapshot field before returning a result", async () => {
  const f = fixture();
  await f.session.attach();
  const valid = await f.session.read();
  for (const snapshot of [
    { ...valid, confirmed: ["msg_unknown"] },
    { ...valid, finals: [{ id: "msg_base", text: "forbidden" }] },
    { ...valid, extra: "do not return" },
    { ...valid, count: 0 },
  ]) {
    const hello = { kind: "connected", protocol: pilotProtocol, epoch: crypto.randomUUID(), pid: process.ppid };
    const peer = new PilotClient(hello, () => {}, () => {});
    const reading = peer.read();
    peer.receive({ epoch: peer.epoch, seq: 1, kind: "snapshot", snapshot });
    await assert.rejects(reading);
    await assert.rejects(peer.read(), /unavailable/);
  }
});

test("an explicitly pinned existing history stays entirely behind the control pair after a reconnect", async () => {
  const f = pilot();
  f.messages.unshift(user("msg_earlier", "private prompt", "prt_earlier"), assistant("msg_old", "stop", "private answer"));
  const witness = { ...f.pin.witness, prefixIds: ["msg_earlier", "msg_old"] };
  await assert.rejects(new OpenCodeSession(f.client, target, f.pin.witness).attach());
  await assert.rejects(new OpenCodeSession(f.client, target, { ...witness, prefixIds: ["msg_other", "msg_old"] }).attach());
  const session = new OpenCodeSession(f.client, target, witness);
  const boundary = await session.attach();
  assert.deepEqual(boundary.ids, ["msg_earlier", "msg_old", "msg_base", "msg_control"]);
  assert.equal(JSON.stringify(boundary).includes("private"), false);
  assert.equal((await session.read()).finals.length, 0);
  f.messages.push(user(), assistant("msg_after", "stop", "visible"));
  await assert.rejects(new OpenCodeSession(f.client, target, witness).attach());
  const replay = new OpenCodeSession(f.client, target, witness);
  await replay.attach(boundary);
  const snapshot = await replay.read();
  assert.deepEqual(snapshot.finals.map(m => m.text), ["visible"]);
  assert.equal(JSON.stringify(snapshot).includes("private"), false);
  f.messages[0] = user("msg_earlier", "changed prompt", "prt_earlier");
  await assert.rejects(replay.read(), /gap/);
});

test("an existing chat cannot be accepted with a stale shorter checkpoint or an unverified control pair", async () => {
  const f = pilot();
  const boundary = await new OpenCodeSession(f.client, target, f.pin.witness).attach();
  const witness = { ...f.pin.witness, prefixIds: ["msg_base", "msg_control"] };
  const pair = [user("msg_new_control", "control", "prt_new_control"), {
    ...assistant("msg_new_answer"), info: { ...assistant("msg_new_answer").info, parentID: "msg_new_control" },
  }];
  f.messages.push(...pair);
  await assert.rejects(new OpenCodeSession(f.client, target, witness).attach(boundary));
  assert.equal((await new OpenCodeSession(f.client, target, witness).attach()).ids.length, 4);
  for (const data of [{ parentID: "ses_else" }, { time: { archived: 11 } }, { revert: {} }, { version: "changed" }]) {
    f.client.get = async () => ({ data: { ...f.origin, ...data } });
    await assert.rejects(new OpenCodeSession(f.client, target, witness).attach());
  }
  assert.equal(f.sent(), 0);
});

test("a fresh loader holds an inherited running tool without assuming approval or trusting an unrelated reply", async () => {
  const f = fixture();
  const saved = await f.session.attach();
  const sessionID = target.sessionID, messageID = "msg_previous", callID = "private-call";
  const part = { type: "tool", sessionID, messageID, id: "prt_tool", tool: "shell", callID,
    state: { status: "running", input: {}, time: { start: 20 } } };
  f.messages.push(user("msg_manual", "manual", "prt_manual"), {
    info: { id: messageID, sessionID, role: "assistant", parentID: "msg_manual" }, parts: [part] });
  f.client.status = async () => ({ data: { [sessionID]: { type: "busy" } } });
  const fresh = new OpenCodeSession(f.client, target, undefined, true);
  await fresh.attach(saved);
  const read = async () => snapshotSchema.parse(await fresh.read()).status;
  assert.equal(await read(), "unverified");
  fresh.notice({ event: { type: "permission.replied", properties: { sessionID, requestID: "unknown" } } });
  assert.equal(await fresh.submit(input, () => true), "unverified");
  fresh.notice({ event: { type: "permission.asked", properties: { sessionID, id: "fresh", tool: { messageID, callID } } } });
  assert.equal(await read(), "permission");
  assert.equal(await fresh.submit(input, () => true), "permission");
  f.client.status = async () => ({ data: {} });
  assert.equal(await read(), "unverified");
  assert.equal(await fresh.submit(input, () => true), "unverified");
  assert.equal(f.sent(), 0);
  f.client.status = async () => ({ data: { [sessionID]: { type: "busy" } } });
  part.state.status = "completed";
  assert.equal(await read(), "busy");
  await fresh.submit(input, () => true);
  assert.equal(f.sent(), 1);
});

test("Desktop waits require a live matching tool and cannot turn a VK response into a prompt", async t => {
  const f = pilot();
  const server = connectPilot(f.host, { ...f.pin, texts: [], ownerText: {
    source: crypto.randomUUID(), peerId: 2_000_000_001, ownerId: 42, groupId: 101,
  } }, f.link);
  t.after(server.dispose);
  const client = new PilotClient({ protocol: pilotProtocol, epoch: server.epoch, kind: "connected", pid: process.ppid },
    req => { void server.receive(req).then(() => {
      for (const frame of f.frames.splice(0)) {
        assert.doesNotMatch(JSON.stringify(frame), /private-|never-export/);
        client.receive(frame);
      }
      if (!f.link.available()) client.close();
    }); }, () => {}, 2000);
  await client.attach();
  const sessionID = target.sessionID, messageID = "msg_active", callID = "private-call";
  const running = { type: "tool", sessionID, messageID, id: "prt_active", tool: "read", callID,
    state: { status: "running", input: {}, time: { start: 10 } } };
  const question = { ...running, tool: "question", state: { ...running.state, input: { questions: [
    { question: "never-export", header: "private-header", options: [{ label: "private-label", description: "" }] },
  ] } } };
  const active = { info: { id: messageID, sessionID, role: "assistant", parentID: "msg_manual" }, parts: [running] };
  f.messages.push(user("msg_manual", "manual", "prt_manual"), active);
  f.client.status = async () => ({ data: { [sessionID]: { type: "busy" } } });
  const request = { sessionID, id: "private-id", messageID, callID, title: "private-title" };
  const emit = (type: string, properties: object) => server.event({ event: { type, properties } });
  emit("permission.updated", { ...request, sessionID: "ses_else" });
  emit("permission.updated", { ...request, id: "private-other", callID: "wrong" });
  emit("permission.updated", { ...request, id: "private-foreign", messageID: "msg_foreign" });
  active.parts = [{ ...running, tool: "question" }];
  assert.equal((await client.read()).status, "busy");
  active.parts = [question];
  assert.equal((await client.read()).status, "question");
  assert.equal(await client.submit(input), "question");
  // Dirty notifications may coalesce. Distinct requests may not.
  emit("permission.updated", request);
  emit("permission.asked", { sessionID, id: "private-second", tool: { messageID, callID } });
  emit("permission.replied", { sessionID, permissionID: request.id });
  emit("permission.replied", { sessionID: "ses_else", requestID: "private-second" });
  assert.equal((await client.read()).status, "permission");
  assert.equal(await client.submit(input), "permission");
  emit("permission.replied", { sessionID, requestID: "private-second" });
  emit("permission.updated", request);
  assert.equal((await client.read()).status, "question");
  assert.equal(f.sent(), 0);
  active.parts = [{ ...question, state: { ...question.state, status: "completed" } }];
  assert.equal((await client.read()).status, "busy");
  await client.submit(input);
  assert.equal(f.sent(), 1);
});

test("a missing checkpoint crosses the scoped IPC without returning private content or allowing a new submit", async t => {
  const f = pilot();
  const server = connectPilot(f.host, f.pin, f.link);
  t.after(server.dispose);
  const hello = { protocol: pilotProtocol, epoch: server.epoch, kind: "connected", pid: process.ppid };
  const client = new PilotClient(hello, req => {
    void server.receive(req).then(() => {
      for (const frame of f.frames.splice(0)) {
        assert.doesNotMatch(JSON.stringify(frame), /PRIVATE REPLACEMENT/);
        client.receive(frame);
      }
      if (!f.link.available()) client.close();
    });
  }, () => {}, 2000);
  await client.attach();
  f.messages.push(assistant("msg_after"));
  const before = await client.read();
  f.messages[2] = assistant("msg_after", "stop", "PRIVATE REPLACEMENT");
  await assert.rejects(client.read(), { name: "HistoryGap" });
  assert.equal(f.sent(), 0);
  assert.equal(before.checkpoint.observed.length, 1);
  await assert.rejects(client.submit(input));
  assert.equal(f.sent(), 0);
});

function pagedHistory(n: number) {
  const f = pilot();
  const prefix = Array.from({ length: n }, (_, i) => user("msg_prefix" + i, "local only", "prt_prefix" + i));
  f.messages.unshift(...prefix);
  const witness = { ...f.pin.witness, prefixIds: prefix.map(m => m.info.id) };
  let pages = 0;
  const read: SessionClient["messages"] = async ({ query }) => {
    pages++;
    const cursor = query.before;
    const all = f.messages.map((m, i) => {
      const row = m as { info: { id: string; time?: object } };
      return { ...row, info: { ...row.info, time: { ...row.info.time, created: 100 + i } } };
    });
    const stop = cursor ? all.findIndex(m => m.info.id === JSON.parse(Buffer.from(cursor, "base64url").toString()).id) : all.length;
    assert.ok(stop > 0);
    const data = all.slice(Math.max(0, stop - query.limit), stop);
    const headers = new Headers();
    if (stop > query.limit) {
      const row = data[0]!.info;
      headers.set("X-Next-Cursor", Buffer.from(JSON.stringify({ id: row.id, time: row.time.created })).toString("base64url"));
    }
    return { data, response: { status: 200, headers } };
  };
  f.client.messages = read;
  const session = new OpenCodeSession(f.client, target, witness);
  return { ...f, witness, read, session, pages: () => pages };
}

test("paged V1 history excludes an approved long prefix and recovers replies after a concurrent append", async () => {
  const f = pagedHistory(130);
  const baseline = await f.session.attach();
  assert.equal(baseline.ids.length, 132);
  assert.ok(f.pages() >= 6);
  let append = true;
  f.client.messages = async q => {
    const page = await f.read(q);
    if (append) { append = false; f.messages.push(user(), assistant("msg_after")); }
    return page;
  };
  const during = await f.session.read();
  assert.deepEqual(during.finals, []);
  assert.equal(during.count, 134);
  const reconnected = new OpenCodeSession(f.client, target, f.witness);
  await reconnected.attach(during.checkpoint);
  const result = await reconnected.read([{ input, abandoned: false }]);
  assert.deepEqual(result.confirmed, [input.messageID]);
  assert.deepEqual(result.finals.map(m => m.id), ["msg_after"]);
  assert.doesNotMatch(JSON.stringify(result), /local only/);
  f.messages.splice(67, 1);
  await assert.rejects(reconnected.read(), /gap|prefix/);
  assert.equal(f.sent(), 0);
});

test("OpenCode V1 guard: a rollback during the last page cannot publish or seal a stale reply", async () => {
  const f = pagedHistory(130);
  const base = await f.session.attach();
  f.messages.push(user(), assistant("msg_latest"));
  let samples = 0;
  f.client.messages = async q => {
    const page = await f.read(q);
    if (!page.response?.headers?.has("x-next-cursor") && ++samples === 2)
      Object.assign(f.origin, { revert: { messageID: input.messageID } });
    return page;
  };
  await assert.rejects(f.session.read(), HistoryGap);
  assert.equal(samples, 2);
  f.client.get = async () => ({ data: { ...f.origin, revert: undefined } });
  f.messages.splice(base.ids.length);
  const current = await f.session.read();
  assert.deepEqual(current.checkpoint, base);
  assert.deepEqual(current.finals, []);
});

test("OpenCode V1 guard: a session recreated under the same ID cannot inherit a live link", async () => {
  const f = fixture();
  const time = { created: 1, updated: 2 };
  Object.assign(f.origin, { time });
  await f.session.attach();
  time.created = 2;
  await assert.rejects(f.session.read(), HistoryGap);
  await assert.rejects(f.session.submit(input, () => true), HistoryGap);
  assert.equal(f.sent(), 0);
});

test("OpenCode V1 guard: restoring a checkpoint refuses an archive during status lookup", async () => {
  const f = fixture();
  const saved = await f.session.attach();
  const resumed = new OpenCodeSession(f.client, target);
  f.client.status = async () => {
    Object.assign(f.origin, { time: { archived: 5 } });
    return { data: {} };
  };
  await assert.rejects(resumed.attach(saved), HistoryGap);
  await assert.rejects(resumed.read(), /missing boundary/);
});

test("paged V1 history refuses a missing, forged, ignored or short cursor and a cumulative oversize response", async () => {
  for (const fault of ["missing", "forged", "ignored", "short", "oversize", "wrong time"]) {
    const f = pagedHistory(130);
    if (fault === "oversize") for (const [i, m] of f.messages.slice(0, 130).entries())
      f.messages[i] = user((m as ReturnType<typeof user>).info.id, "a".repeat(16_000), "prt_prefix" + i);
    f.client.messages = async q => {
      const page = await f.read(fault === "ignored" ? { ...q, query: { limit: q.query.limit } } : q);
      const headers = page.response!.headers!;
      const cursor = headers.get("x-next-cursor");
      if (cursor && fault === "missing") headers.delete("x-next-cursor");
      if (cursor && fault === "forged") headers.set("x-next-cursor", "invalid");
      if (cursor && fault === "short") (page.data as unknown[]).pop();
      if (cursor && fault === "wrong time") {
        const v = JSON.parse(Buffer.from(cursor, "base64url").toString());
        headers.set("x-next-cursor", Buffer.from(JSON.stringify({ ...v, time: v.time - 1 })).toString("base64url"));
      }
      return page;
    };
    await assert.rejects(f.session.attach(), /gap|conflict|cursor|prefix/, fault);
    assert.ok(f.pages() <= 5);
    assert.equal(f.sent(), 0);
  }
});

test("history capacity counts private bytes across pages and refuses before dispatch", async () => {
  const f = pagedHistory(130);
  Object.assign(f.messages[0]!, { metadata: "x".repeat(1_955_000) });
  await f.session.attach();
  const oversized = prepareText("я".repeat(8192), { model, agent });
  let attempted = false;
  f.client.promptAsync = async () => { attempted = true; return { response: { status: 204 } }; };
  assert.equal(await f.session.submit(oversized, () => true), false);
  assert.equal(attempted, false);
  await f.session.submit(input, () => true);
  assert.equal(attempted, true);
});

test("manual compact rechecks raw history size even when the public checkpoint did not change", async () => {
  const f = compactFixture();
  await f.session.attach();
  assert.equal((await f.session.read()).compact?.after, "msg_last");
  Object.assign(f.messages[0]!, { metadata: "x".repeat(1_997_000) });
  assert.equal(await f.session.compact("msg_last", () => true), false);
  assert.equal(f.calls(), 0);
  assert.equal((await f.session.read()).compact?.after, undefined);
});

test("a full oldest V1 page has an independently verifiable end and keeps the last two slots for a turn", async () => {
  const f = pagedHistory(126);
  assert.equal((await f.session.attach()).ids.length, 128);
  await f.session.submit(input, () => true);
  assert.equal(f.sent(), 1);
  const g = pagedHistory(252);
  await g.session.attach();
  g.messages.push(user("msg_last", "work", "prt_last"));
  assert.equal(await g.session.submit(input, () => true), false);
  assert.equal(g.sent(), 0);
  g.messages.push(assistant("msg_last_answer"));
  assert.equal((await g.session.read()).count, 256);
  g.messages.push(user("msg_over", "over", "prt_over"));
  await assert.rejects(g.session.read(), /gap|capacity/);
});

test("V1 compaction closes input until the matching summary finishes, then recovers without publishing it", async () => {
  const f = fixture();
  await f.session.attach();
  const compact = user("msg_shrink", "private", "prt_shrink");
  compact.parts[0]!.type = "compaction";
  f.messages.push(compact);
  assert.equal((await f.session.read()).status, "compacting");
  await assert.rejects(f.session.submit(input, () => true));
  const summary = assistant("msg_summary", "stop", "summary must stay in Desktop");
  const end = { ...summary, info: { ...summary.info, parentID: "msg_shrink", summary: true } };
  f.messages.push({ ...end, info: { ...end.info, time: {}, finish: undefined } });
  assert.equal((await f.session.read()).status, "compacting");
  assert.equal(f.sent(), 0);
  f.messages[2] = end;
  const snapshot = await f.session.read();
  assert.equal(snapshot.status, "idle");
  assert.doesNotMatch(JSON.stringify(snapshot), /summary must|private/);
  const recovered = new OpenCodeSession(f.client, target);
  await recovered.attach(snapshot.checkpoint);
  await recovered.submit(input, () => true);
  f.messages.push(user(), assistant("msg_post"));
  const resumed = await recovered.read();
  assert.deepEqual(resumed.finals.map(m => m.id), ["msg_post"]);
  assert.equal(resumed.admission, "confirmed");
});

test("a mutable last response on an exactly full page does not turn into a false history gap", async () => {
  const f = pagedHistory(60);
  await f.session.attach();
  f.messages.push(user(), assistant("msg_tail", "stop", "early"));
  let first = true;
  f.client.messages = async q => {
    const result = await f.read(q);
    if (first) { first = false; f.messages[63] = assistant("msg_tail", "stop", "complete"); }
    return result;
  };
  const unstable = await f.session.read();
  assert.equal(unstable.finals.length, 0);
  assert.deepEqual((await f.session.read()).finals.map(m => m.text), ["complete"]);
});

test("an unmarked assistant reply to a compaction marker can never become a public final", async () => {
  const f = fixture();
  await f.session.attach();
  const compact = user("msg_compact", "hidden", "prt_compact");
  compact.parts[0]!.type = "compaction";
  const reply = assistant("msg_unmarked", "stop", "private");
  reply.info.parentID = compact.info.id;
  f.messages.push(compact, reply);
  await assert.rejects(f.session.read(), /compaction/);
  await assert.rejects(f.session.submit(input, () => true));
  assert.equal(f.sent(), 0);
});

test("progress is gated before IPC and restricted to stable, public text before the tool invocation", async () => {
  const f = fixture();
  const owner = new OpenCodeSession(f.client, target, undefined, true);
  await owner.attach();
  await f.session.attach();
  const step = (id: string, text: string) => {
    const base = assistant(id, "tool-calls", text);
    const part = (type: string) => ({ type, messageID: id, sessionID: "ses_A", id: "prt_" + type + id });
    return { ...base, parts: [part("step-start"), { ...part("reasoning"), text: "private" }, ...base.parts,
      { ...part("tool"), state: { output: "private" } }, { ...part("text"), text: "private", time: { end: 90 } },
      part("step-finish")] };
  };
  f.messages.push(user(), step("msg_valid", "visible"), step("msg_protected", "password: sample"),
    assistant("msg_notool", "tool-calls", "private"));
  assert.deepEqual((await f.session.read()).progress, []);
  const snap = await owner.read();
  assert.deepEqual(snap.progress, [{ id: "msg_valid", parentID: input.messageID, text: "visible" }]);
  assert.doesNotMatch(JSON.stringify(snap), /private|password|sample/);
  assert.deepEqual(snap.finals, []);
});

function compactFixture(enabled = true) {
  const f = fixture();
  const last = assistant("msg_last");
  f.messages[0] = user();
  f.messages.push(last);
  let calls = 0;
  f.client.summarize = async req => {
    calls++;
    assert.deepEqual(req.path, { id: target.sessionID });
    assert.deepEqual(req.body, model);
    return { data: true };
  };
  const session = new OpenCodeSession(f.client, target, undefined, true, enabled);
  const marker = { info: { ...user().info, id: "msg_marker" },
    parts: [{ type: "compaction", auto: false, sessionID: target.sessionID, messageID: "msg_marker", id: "prt_mark" }] };
  const summary = assistant("msg_summary", "stop", "private summary text");
  return { ...f, session, calls: () => calls, marker, summary: { ...summary,
    info: { ...summary.info, ...model, agent: "compaction", summary: true, parentID: marker.info.id } } };
}

function combinedFixture(files = true) {
  const f = compactFixture();
  const selected = { ...model, modelID: "large" };
  const modalities = { input: ["text", "image", "pdf"], output: ["text"] };
  const catalog = { small: { id: "small" }, large: { id: "large", attachment: true, modalities } };
  let reads = 0;
  const provider = { list: async () => {
    reads++;
    return { data: { connected: ["test"], all: [{ id: "test", models: catalog }] } };
  } };
  const grant = { providerID: model.providerID, ids: Object.keys(catalog) };
  const session = new OpenCodeSession(f.client, target, undefined, true, true, { grant, provider },
    undefined, files ? provider : undefined);
  const rich = withFiles(prepareText("check both", { agent, model: selected }), [
    encodeFile(Buffer.from(png, "base64"), 1, true), encodeFile(Buffer.from("%PDF-1.4\nhello\n%%EOF"), 2, false),
  ]);
  const sent: unknown[] = [];
  f.client.promptAsync = async ({ body }) => { sent.push(body); return { response: { status: 204 } }; };
  return { ...f, session, catalog, rich, selected, reads: () => reads, sent, grant, provider };
}

test("renewed model sessions retain only the proven text prefix when file and compact permissions change", async () => {
  const f = combinedFixture();
  const witness = { prompt: input.parts[0].text, answer: "ok", selection: { agent, model } };
  const oldAnswer = assistant("msg_last");
  f.messages[1] = { ...oldAnswer, info: { ...oldAnswer.info, ...model } };
  const saved = await new OpenCodeSession(f.client, target, witness, true).attach();
  const renewal = { checkpoint: checkpointDigest(saved), observed: 0, legacy: [] };
  const models = { grant: f.grant, provider: f.provider };
  const earlier = new OpenCodeSession(f.client, target, witness, true, false, models, renewal);
  await earlier.attach(saved, undefined, 2);
  const final = assistant("msg_new");
  f.messages.push(user("msg_p2", "next", "prt_p2"),
    { ...final, info: { ...final.info, ...model, parentID: "msg_p2" } });
  const checkpoint = (await earlier.read()).checkpoint;
  const reopen = (compact: boolean, files: boolean, renewed = true) => new OpenCodeSession(
    f.client, target, witness, true, compact, models, renewed ? renewal : undefined, files ? f.provider : undefined);
  for (const [compact, files] of [[true, true], [true, false], [false, true]] as const) {
    const session = reopen(compact, files);
    assert.deepEqual(await session.attach(checkpoint, undefined, 2), checkpoint);
    const snapshot = await session.read([], true);
    assert.deepEqual(snapshot.checkpoint, checkpoint);
    assert.equal(snapshot.compact?.after, compact ? "msg_new" : undefined);
    assert.deepEqual(snapshot.models?.ids, f.grant.ids);
    await assert.rejects(reopen(compact, files, false).attach(checkpoint, undefined, 2), HistoryGap);
    await assert.rejects(reopen(compact, files).attach(checkpoint, undefined, 4), HistoryGap);
    await assert.rejects(reopen(compact, files).attach(checkpoint, undefined, 0), HistoryGap);
  }
  const foreign = { list: f.provider.list };
  await assert.rejects(new OpenCodeSession(f.client, target, witness, true, true, models, renewal, foreign)
    .attach(checkpoint, undefined, 2), HistoryGap);
  const later = { checkpoint: checkpointDigest(checkpoint), observed: checkpoint.observed.length, legacy: [] };
  await assert.rejects(new OpenCodeSession(f.client, target, witness, true, true, models, later)
    .attach(checkpoint, undefined, 2), HistoryGap);
  await assert.rejects(new OpenCodeSession(f.client, target, witness, true, true, undefined, renewal)
    .attach(checkpoint, undefined, 2), HistoryGap);
  await assert.rejects(new OpenCodeSession(f.client, target, undefined, true, true, models, renewal)
    .attach(checkpoint, undefined, 2), HistoryGap);
  f.messages[3] = { ...final, info: { ...final.info, ...f.selected, parentID: "msg_p2" } };
  await assert.rejects(reopen(true, true).attach(checkpoint, undefined, 2), HistoryGap);
  assert.deepEqual(f.sent, []);
  assert.equal(f.calls(), 0);
});

test("combined session offers both actions at one boundary and submits the chosen model with every file", async () => {
  const f = combinedFixture();
  await f.session.attach();
  const snap = snapshotSchema.parse(await f.session.read([], true));
  assert.deepEqual(snap.models, { after: "msg_last", ids: ["small", "large"] });
  assert.equal(snap.compact?.after, "msg_last");
  assert.throws(() => snapshotSchema.parse({ ...snap, compact: { completed: [] } }));
  assert.throws(() => snapshotSchema.parse({ ...snap, compact: { completed: [], after: "msg_wrong" } }));
  assert.equal(await f.session.submit(f.rich, () => true, "msg_last"), undefined);
  assert.deepEqual(f.sent, [f.rich]);
  assert.equal(f.reads(), 2);
  assert.equal(await f.session.compact("msg_last", () => true), false);
  assert.equal(f.calls(), 0);
});

test("combined session rejects a missing grant, changed catalog or stale choice before sending any part", async () => {
  for (const reason of ["files", "pdf", "image", "attachment", "hidden", "revoked", "history"]) {
    const f = combinedFixture(reason !== "files");
    await f.session.attach();
    if (reason === "hidden") f.catalog.large.modalities.output = [];
    await f.session.read([], reason !== "revoked");
    if (reason === "hidden") f.catalog.large.modalities.output = ["text"];
    if (reason === "image" || reason === "pdf")
      f.catalog.large.modalities.input = f.catalog.large.modalities.input.filter(t => t !== reason);
    if (reason === "attachment") f.catalog.large.attachment = false;
    if (reason === "history") f.messages.push(user("msg_desktop", "manual", "prt_desktop"));
    const payload = reason === "revoked" || reason === "hidden" ? prepareText("stale", { agent, model: f.selected }) : f.rich;
    assert.equal(await f.session.submit(payload, () => true, "msg_last"), false, reason);
    assert.deepEqual(f.sent, [], reason);
  }
});

test("combined session retains a private compact receipt across a later model change and reconnect", async () => {
  const f = combinedFixture();
  await f.session.attach();
  await f.session.read([], true);
  assert.equal(await f.session.compact("msg_last", () => true), true);
  f.messages.push(f.marker, f.summary);
  const afterCompact = snapshotSchema.parse(await f.session.read([], true));
  assert.equal(afterCompact.models?.after, "msg_summary");
  assert.equal(afterCompact.compact?.after, undefined);
  assert.equal(await f.session.compact("msg_summary", () => true), false);
  assert.equal(f.calls(), 1);
  assert.throws(() => snapshotSchema.parse({ ...afterCompact,
    compact: { ...afterCompact.compact, after: "msg_summary" } }));
  assert.equal(await f.session.submit(f.rich, () => true, "msg_last"), false);
  const next = user("msg_next", "manual", "prt_next");
  const done = assistant("msg_done");
  f.messages.push({ ...next, info: { ...next.info, model: f.selected } },
    { ...done, info: { ...done.info, ...f.selected, parentID: next.info.id } });
  const restored = combinedFixture();
  restored.messages.splice(0, restored.messages.length, ...f.messages);
  await restored.session.attach(afterCompact.checkpoint);
  const snap = snapshotSchema.parse(await restored.session.read([], true));
  assert.deepEqual(snap.compact?.completed, [{ marker: "msg_marker", summary: "msg_summary" }]);
  assert.equal(snap.models?.after, "msg_done");
  assert.equal(snap.finals[0]?.verifiedModel, "large");
  assert.doesNotMatch(JSON.stringify(snap), /private summary text/);
});

test("combined session preserves a fresh choice when a duplicate is rejected after compaction", async () => {
  const f = combinedFixture();
  await f.session.attach();
  const old = prepareText("earlier", { agent, model });
  await f.session.submit(old, () => true);
  const last = assistant("msg_done");
  f.messages.push(user(old.messageID, old.parts[0].text, old.parts[0].id),
    { ...last, info: { ...last.info, parentID: old.messageID } });
  assert.equal((await f.session.read([], true)).admission, "confirmed");
  assert.equal(await f.session.compact("msg_done", () => true), true);
  f.messages.push(f.marker, f.summary);
  assert.equal((await f.session.read([], true)).models?.after, "msg_summary");
  await assert.rejects(f.session.submit(old, () => true), /input blocked/);
  assert.equal(await f.session.submit(f.rich, () => true, "msg_summary"), undefined);
  assert.deepEqual(f.sent, [old, f.rich]);
});

test("combined session allows only one dispatch when model submission races a compact", async () => {
  for (const sendFirst of [true, false]) {
    const f = combinedFixture();
    await f.session.attach();
    await f.session.read([], true);
    const send = () => f.session.submit(f.rich, () => true, "msg_last");
    const compact = () => f.session.compact("msg_last", () => true);
    if (sendFirst) {
      const first = send();
      await assert.rejects(send(), /input blocked/);
      assert.equal(await compact(), false);
      assert.equal(await first, undefined);
    } else {
      const first = compact();
      await assert.rejects(send(), /input blocked/);
      assert.equal(await first, true);
    }
    assert.deepEqual(f.sent, sendFirst ? [f.rich] : []);
    assert.equal(f.calls(), sendFirst ? 0 : 1);
  }
});

test("combined recovery does not attribute a different model, agent or variant to a manual summary", async () => {
  for (const reason of ["different model", "agent", "marker variant", "nested variant", "summary variant", "parent"]) {
    const f = combinedFixture();
    const saved = await f.session.attach();
    const restored = combinedFixture();
    const { marker, summary } = restored;
    if (reason === "different model") {
      marker.info.model = f.selected;
      summary.info.modelID = f.selected.modelID;
    }
    if (reason === "agent") marker.info.agent = "build";
    if (reason === "marker variant") Object.assign(marker.info, { variant: "high" });
    if (reason === "nested variant") marker.info.model = Object.assign({}, model, { variant: "" });
    if (reason === "summary variant") Object.assign(summary.info, { variant: "high" });
    if (reason === "parent") summary.info.parentID = "msg_last";
    restored.messages.push(marker, summary);
    await restored.session.attach(saved);
    const snap = snapshotSchema.parse(await restored.session.read([], true));
    assert.deepEqual(snap.compact?.completed, [], reason);
    assert.equal(snap.models, undefined, reason);
    assert.doesNotMatch(JSON.stringify(snap), /private summary text/);
  }
});

test("compact cannot start on a variant that cannot be confirmed later", async () => {
  for (const nested of [true, false]) {
    const f = compactFixture();
    const row = user();
    if (nested) row.info.model = Object.assign({}, model, { variant: "" });
    else Object.assign(row.info, { variant: "high" });
    f.messages[0] = row;
    await f.session.attach();
    assert.equal((await f.session.read()).compact?.after, undefined);
    assert.equal(await f.session.compact("msg_last", () => true), false);
    assert.equal(f.calls(), 0);
  }
});

test("compact proof needs a stable finished answer to the same user on both reads, even without a model picker", async () => {
  for (const reason of ["foreign reply", "changing answer", "variant", "missing answer", "changed model"]) {
    const f = compactFixture();
    await f.session.attach();
    const parent = user("msg_new", "text", "prt_new");
    const reply = assistant("msg_reply");
    if (reason !== "foreign reply") reply.info.parentID = parent.info.id;
    if (reason === "variant") Object.assign(f.summary.info, { variant: "high" });
    if (reason === "changed model") parent.info.model = { ...model, modelID: "other" };
    f.messages.push(parent, ...(reason === "missing answer" ? [] : [reply]), f.marker, f.summary);
    let reads = 0;
    f.client.messages = async () => {
      if (++reads === 2 && reason === "changing answer") reply.parts[0]!.text = "updated";
      return { data: f.messages };
    };
    const snap = await f.session.read();
    assert.deepEqual(snap.compact?.completed, [], reason);
  }
});

test("OpenCode V1 guard: a manual change while reading the last page invalidates compact", async () => {
  const f = compactFixture();
  const time = { created: 1, updated: 2 };
  Object.assign(f.origin, { time });
  await f.session.attach();
  assert.equal((await f.session.read()).compact?.after, "msg_last");
  f.client.messages = async () => {
    time.updated++;
    return { data: f.messages };
  };
  assert.equal(await f.session.compact("msg_last", () => true), false);
  assert.equal(f.calls(), 0);
  assert.equal((await f.session.read()).compact?.after, undefined);
});

test("a change between steer and idle at the last SDK read cannot silently change the requested operation", async () => {
  for (const startBusy of [true, false]) {
    const f = fixture();
    await f.session.attach();
    let busy = startBusy;
    f.client.status = async () => ({ data: busy ? { ses_A: { type: "busy" } } : {} });
    assert.equal((await f.session.read()).status, startBusy ? "busy" : "idle");
    busy = !busy;
    assert.equal(await f.session.submit(input, () => true), false);
    assert.equal(f.sent(), 0);
  }
});

test("OpenCode V1 guard: busy updates remain readable and stable steering needs only one page", async () => {
  const f = fixture();
  const time = { created: 1, updated: 2 };
  Object.assign(f.origin, { time });
  await f.session.attach();
  f.client.status = async () => ({ data: { ses_A: { type: "busy" } } });
  let pages = 0;
  f.client.messages = async () => {
    if (++pages <= 2) time.updated++;
    return { data: f.messages };
  };
  assert.equal((await f.session.read()).status, "busy");
  await f.session.submit(input, () => true);
  assert.equal(f.sent(), 1);
  assert.equal(pages, 3);
});

test("manual compact requires a fresh stable finished answer and confirms a private summary by ID only", async () => {
  const f = compactFixture();
  await f.session.attach();
  const ready = await f.session.read();
  assert.equal(ready.compact?.after, "msg_last");
  assert.equal(await f.session.compact("msg_last", () => true), true);
  assert.equal(await f.session.compact("msg_last", () => true), false);
  assert.equal(f.calls(), 1);
  assert.deepEqual((await f.session.read()).compact?.completed, []);
  f.messages.push(f.marker);
  assert.equal((await f.session.read()).status, "compacting");
  f.messages.push(f.summary);
  const done = await f.session.read();
  assert.equal(done.status, "idle");
  assert.deepEqual(done.compact, { completed: [{ marker: "msg_marker", summary: "msg_summary" }] });
  assert.deepEqual(done.finals, []);
  assert.doesNotMatch(JSON.stringify(done), /private summary text/);
  f.summary.parts[0]!.text = "edited";
  await assert.rejects(f.session.read(), /history gap/);
});

test("manual compact refuses changed scope, busy or changed history, lost permission and unapproved callers", async () => {
  for (const mode of ["busy", "changed", "owner", "no-sdk", "off", "permission", "stale", "no-read"]) {
    const f = compactFixture(mode !== "off");
    if (mode === "no-sdk") delete f.client.summarize;
    await f.session.attach();
    if (mode !== "no-read") await f.session.read();
    if (mode === "busy") f.client.status = async () => ({ data: { ses_A: { type: "busy" } } });
    if (mode === "changed") f.messages.push(user("msg_other", "manual", "prt_other"));
    if (mode === "owner") f.origin.projectID = "changed";
    const call = f.session.compact(mode === "stale" ? "msg_unknown" : "msg_last", () => mode !== "permission");
    if (mode === "owner") await assert.rejects(call);
    else assert.equal(await call, false, mode);
    assert.equal(f.calls(), 0, mode);
  }
});

test("auto compaction, another model or a partial summary is not proof of manual compact", async () => {
  for (const mode of ["auto", "model", "partial", "empty"]) {
    const f = compactFixture();
    await f.session.attach();
    if (mode === "auto") f.marker.parts[0]!.auto = true;
    if (mode === "model") f.summary.info.modelID = "other";
    if (mode === "partial") f.summary.info.time.completed = 0;
    if (mode === "empty") f.summary.parts.length = 0;
    f.messages.push(f.marker, f.summary);
    const snap = await f.session.read();
    assert.deepEqual(snap.compact?.completed, [], mode);
    assert.doesNotMatch(JSON.stringify(snap), /private summary text/);
  }
});
