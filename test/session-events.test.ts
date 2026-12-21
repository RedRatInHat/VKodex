import { strict as assert } from "node:assert";
import { test } from "node:test";
import { publishSessionEvents, reconcilePublicEvents, type PublicFact } from "../src/bridge/session-events.js";
import type { View } from "../src/bridge/contracts.js";

const step = { id: "s1", parentID: "p1", text: "same" };
const message = { ...step, id: "f1" };
const empty = { requireParent: true, ids: ["p1", "s1", "f1"], finals: [], progress: [], outcomes: [] };

function fixture() {
  const facts = new Map<string, PublicFact>();
  const events: string[] = [];
  const journal = {
    previous: (id: string) => facts.get(id) ?? null,
    record: (id: string, fact: PublicFact) => { facts.set(id, fact); },
    conflict(): never { throw Error("conflict"); },
    progress: (event: { id: string }) => { events.push(event.id); return true; },
    final: (event: { id: string }, repeated: boolean) => { events.push(event.id + (repeated ? "-repeat" : "")); },
    outcome: (id: string, state: string, parent?: string) => { events.push([id, state, parent].join("-")); },
  };
  return { journal, facts, events };
}

test("replaying the same public history after a restart neither duplicates events nor collapses equal answers to distinct inputs", () => {
  const { journal, events } = fixture();
  const first = { ...empty, ids: ["p1", "s1"], progress: [step] };
  reconcilePublicEvents(first, journal);
  const history = { ...first, ids: [...empty.ids, "p2", "f2"], finals: [message, { ...message, id: "f2", parentID: "p2" }] };
  reconcilePublicEvents(history, journal);
  reconcilePublicEvents(history, journal);
  assert.deepEqual(events, ["s1", "f1-repeat", "f2"]);
  const fresh = fixture();
  reconcilePublicEvents(history, fresh.journal);
  assert.deepEqual(fresh.events, ["f1", "f2"]);
});

test("no pre-boundary replies or denied progress leak into the new window", () => {
  const { journal, events, facts } = fixture();
  reconcilePublicEvents({ ...empty, ids: ["s1", "f1"], progress: [step], finals: [message] }, journal);
  reconcilePublicEvents({ ...empty, progress: [step] }, { ...journal, progress: () => false });
  assert.deepEqual(events, []);
  assert.equal(facts.size, 0);
  reconcilePublicEvents({ ...empty, finals: [message] }, journal);
  assert.deepEqual(events, ["f1"]);
});

test("terminal outcomes close progress for their own request even when earlier steps stabilize after restart", () => {
  for (const state of ["aborted", "failed", "no_text"] as const) {
    const { journal, events } = fixture();
    const outcomes = [{ id: "f1", parentID: "p1", state }];
    reconcilePublicEvents({ ...empty, outcomes }, journal);
    const history = { ...empty, ids: [...empty.ids, "s2", "p2", "s3"], outcomes,
      progress: [step, { ...step, id: "s2", text: "later" }, { ...step, id: "s3", parentID: "p2" }] };
    reconcilePublicEvents(history, journal);
    reconcilePublicEvents(history, journal);
    assert.deepEqual(events, ["f1-" + state + "-p1", "s3"]);
    const fresh = fixture();
    reconcilePublicEvents(history, fresh.journal);
    assert.deepEqual(fresh.events, ["s1", "f1-" + state + "-p1", "s3"]);
  }
});

test("an unresolved outcome does not seal public progress", () => {
  const { journal, events } = fixture();
  const outcomes = [{ id: "f1", parentID: "p1", state: "unresolved" as const }];
  reconcilePublicEvents({ ...empty, outcomes }, journal);
  reconcilePublicEvents({ ...empty, outcomes, progress: [step] }, journal);
  assert.deepEqual(events, ["f1-unresolved-", "s1"]);
});

test("unresolved can become final once, conflicting terminal events fail before delivery", () => {
  const { journal, events } = fixture();
  const pending = { ...empty, outcomes: [{ id: message.id, parentID: message.parentID, state: "unresolved" as const }] };
  reconcilePublicEvents(pending, journal);
  reconcilePublicEvents({ ...empty, finals: [message] }, journal);
  assert.throws(() => reconcilePublicEvents(pending, journal), /conflict/u);
  assert.throws(() => reconcilePublicEvents({ ...pending, finals: [message] }, journal), /conflict/u);
  assert.throws(() => reconcilePublicEvents({ ...empty, ids: ["p1", "p1"] }, journal), /conflict/u);
  assert.deepEqual(events, ["f1-unresolved-", "f1"]);
});

test("an immutable publication preserves fragment origins and issues its menu only on an admitted last chunk", () => {
  const { journal } = fixture();
  const written: { key: string; view: View; parent: string | undefined }[] = [];
  const checked: string[] = [];
  const publish = () => publishSessionEvents({
    requireParent: true, ids: ["p1", "s1", "f1", "p2", "f2", "p3", "f3", "p4", "f4"],
    progress: [step],
    finals: [{ ...message, text: "x".repeat(3501) }, { id: "f2", parentID: "p2", text: "sensitive" },
      { id: "f3", parentID: "p3", text: "forbidden" }],
    outcomes: [{ id: "f4", parentID: "p4", state: "aborted" }],
  }, {
    ...journal,
    application: "Test",
    navigation: { prefix: "ui", id: "binding", revision: 2, window: "a".repeat(64) },
    exact: { maxParts: 2, allow: text => text !== "sensitive" },
    permitsOutput: text => text !== "forbidden",
    modelEvidence(item, parent) {
      checked.push(parent);
      return item.id === "f1" ? { selected: "provider/model", confirmed: true } : undefined;
    },
    enqueue(key, view, parent) { written.push({ key, view, parent }); },
  });
  publish();
  publish();
  assert.deepEqual(checked, ["p1", "p2", "p3"]);
  assert.deepEqual(written.map(row => [row.key, row.parent]), [
    ["s1:progress:0", "p1"], ["f1:model", "p1"], ["f1:final:0", "p1"], ["f1:final:1", "p1"],
    ["f2:withheld", "p2"], ["f3:withheld", "p3"], ["f4:aborted", "p4"],
  ]);
  assert.match(written[1]!.view.text, /provider\/model/u);
  assert.equal(written[2]!.view.text + written[3]!.view.text, "x".repeat(3501));
  assert.deepEqual(written[3]!.view.buttons, [{ label: "Меню", action: "ui:home:" + "a".repeat(32) }]);
  assert.deepEqual(written.filter(row => row.view.buttons).map(row => row.key), ["f1:final:1"]);
  assert.doesNotMatch(JSON.stringify(written), /sensitive|forbidden/u);
});
