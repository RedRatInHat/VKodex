import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createdLinks } from "../src/opencode/created-links.js";
import { pinHash, type PilotPin } from "../src/opencode/pilot.js";

test("one OpenCode project isolates created links, skips foreign approvals and honours revocation", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "approved-"));
  const selection = { agent: "build", model: { providerID: "provider", modelID: "small" } };
  const parent = {
    pid: 8, ppid: 7, expires: null, texts: [],
    target: { sessionID: "ses_parent", directory: root, projectID: "global", version: "1.18.21" },
    ownerText: { source: randomUUID(), peerId: 2000000001, ownerId: 42, groupId: 101, createSession: true as const },
    witness: { prompt: "control", answer: "ok", selection },
  };
  async function issue(n: number, approval = pinHash(parent), ownerId = 42) {
    const id = randomUUID(), sessionID = "ses_child" + n;
    const dir = path.join(root, "opencode-pilot-" + id);
    await mkdir(dir);
    const pin = { ...parent, target: { ...parent.target, sessionID },
      ownerText: { source: id, peerId: 2000000001 + n, ownerId, groupId: 101 },
      witness: { selection, fromSessionID: parent.target.sessionID,
        receipt: { ticket: { id, at: 1 }, result: { state: "created", sessionID } } } };
    await writeFile(path.join(dir, "approval-" + id + ".json"), JSON.stringify({ approval, pin }));
    const toggle = (enabled: boolean) => writeFile(path.join(dir, "ready-" + id),
      JSON.stringify({ enabled, revision: randomUUID() }));
    await toggle(true);
    return { dir, toggle };
  }
  const a = await issue(1), b = await issue(2);
  await issue(3, "c".repeat(64));
  await issue(4, undefined, 99);
  await mkdir(path.join(root, "opencode-pilot-" + randomUUID()));
  const started: string[] = [], closed: string[] = [], events: string[] = [];
  let rejectPrevious!: (error: Error) => void;
  const pending = new Promise<never>((_, reject) => { rejectPrevious = reject; });
  const active = createdLinks(root, parent, async (pin: PilotPin, pairing: string) => {
    const id = pin.target.sessionID;
    assert.equal(pairing, path.join(id.endsWith("1") ? a.dir : b.dir, "private"));
    started.push(id);
    return { dispose: async () => { closed.push(id); }, event: async raw => {
      if (raw === "old") return pending;
      events.push(id);
    } };
  });
  await active.refresh();
  await active.refresh();
  assert.deepEqual(started.sort(), ["ses_child1", "ses_child2"]);
  await a.toggle(false);
  await active.refresh();
  await active.event({});
  assert.deepEqual(events, ["ses_child2"]);
  assert.deepEqual(closed, ["ses_child1"]);
  await a.toggle(true);
  await writeFile(path.join(b.dir, "stopped"), "operator");
  await active.refresh();
  assert.equal(started.length, 3);
  assert.equal(closed.length, 2);
  const old = active.event("old");
  await a.toggle(true);
  await active.refresh();
  rejectPrevious(Error("previous connection closed"));
  await old;
  await active.event({});
  assert.deepEqual(events, ["ses_child2", "ses_child1"]);
  await active.dispose();
  await active.refresh();
  assert.equal(closed.length, 4);
  assert.equal(started.length, 4);
});
