import { strict as assert } from "node:assert";
import { test } from "node:test";
import { reconcilePublicEvents, type PublicFact } from "../src/bridge/session-events.js";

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
