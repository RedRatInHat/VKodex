import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { matchesInputRoute } from "../src/bridge/input-route.js";
import { taskControl, taskAction, modelMenuAction } from "../src/opencode/task-controls.js";
import { entryCode } from "../src/opencode/catalog.js";

const peerId = 2_000_000_051, senderId = 42;
const input = { eventId: "message:12", peerId, senderId, text: "" };
const binding = { id: randomUUID(), revision: 1, ownerText: true as const, source: randomUUID(), peerId,
  owner: senderId, group: 99, floor: 5, models: { providerID: "test", ids: ["v1"] },
  target: { directory: process.cwd(), version: "1.18.21", projectID: "global", sessionID: "ses_Test" } };

test("revoking and reissuing identical rights does not revive earlier receipts or batches", () => {
  const old = { provider: "opencode", bindingId: binding.id, revision: 1, address: JSON.stringify(binding),
    window: "a".repeat(64), peerId, senderId, at: 1, operationId: randomUUID(), blocked: false };
  const first = { ...old, permissionRevision: 1 };
  const current = { ...first, permissionRevision: 3 };
  assert.ok(matchesInputRoute(input, old, () => old));
  assert.equal(matchesInputRoute(input, current, () => old), false);
  assert.equal(matchesInputRoute(input, current, () => first), false);
  assert.equal(matchesInputRoute(input, old, () => current), false);
  const batch = { ...input, mergedEventIds: [input.eventId, "message:13"] };
  assert.equal(matchesInputRoute(batch, current, k => k.includes("message:13") ? current : first), false);
  assert.ok(matchesInputRoute(batch, current, () => current));
});

test("a permission revision invalidates existing task, model and private session selectors", () => {
  const current = { ...binding, permissionRevision: 2 };
  const pilot = { ...binding, ownerText: { source: binding.source, peerId, ownerId: senderId, groupId: binding.group, models: binding.models } };
  for (const tag of [undefined, "a".repeat(64)]) {
    for (const previous of [binding, { ...binding, permissionRevision: 1 }]) {
      for (const action of [modelMenuAction(previous, tag), taskAction(previous, tag, "home")]) {
        assert.equal(taskControl({ ...input, action }, current, tag)?.status, "stale");
        assert.equal(taskControl({ ...input, text: "/button " + action }, current, tag)?.status, "stale");
      }
    }
    assert.equal(taskControl({ ...input, action: modelMenuAction(current, tag) }, current, tag)?.status, "ready");
  }
  assert.notEqual(entryCode(pilot, pilot.ownerText), entryCode(pilot, pilot.ownerText, current));
});
