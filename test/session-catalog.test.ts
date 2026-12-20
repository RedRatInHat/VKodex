import { strict as assert } from "node:assert";
import { test } from "node:test";
import { sessionCatalog, type CatalogEntry } from "../src/bridge/session-catalog.js";

const picker = sessionCatalog({ name: "One", command: "/one", prefix: "a" });
const second = sessionCatalog({ name: "Two", command: "/two", prefix: "b" });

function entry(n: number, project = 1): CatalogEntry {
  return { projectKey: "private-" + project, projectLabel: "Project", title: "Session " + n,
    shortId: "same", code: n.toString(16).padStart(16, "0"), status: "idle" };
}

test("one picker for commands and buttons, stale groups fail after session removal", () => {
  const entries = [entry(1), entry(2), entry(3, 2)];
  const view = picker.render(entries);
  assert.doesNotMatch(JSON.stringify(view), /private-/u);
  const choice = view.buttons![0]!;
  const project = picker.selection("", choice.action);
  assert.ok(project?.kind === "project");
  assert.deepEqual(picker.selection("/one project " + project.code), project);
  assert.equal(second.selection("", choice.action), undefined);
  assert.equal(second.selection("/one project " + project.code), undefined);
  assert.equal(picker.hasProject(entries.slice().reverse(), project.code), true);
  const list = picker.render(entries, project.code);
  assert.match(list.text, /Session 1/u);
  assert.doesNotMatch(list.text, /Session 3/u);
  const pick = picker.selection("", list.buttons![0]!.action);
  assert.deepEqual(pick, { kind: "session", code: entries[0]!.code });
  assert.deepEqual(picker.selection("/one " + entries[0]!.code), pick);
  assert.equal(picker.selection("/one " + entries[0]!.code, "invalid"), undefined);
  assert.equal(picker.selection("", list.buttons!.at(-1)!.action)?.kind, "home");
  assert.equal(picker.render(entries.slice(1), project.code).buttons, undefined);
});

test("an ambiguous choice, unbounded catalog or malformed action cannot create a selector", () => {
  assert.throws(() => picker.render([entry(1), entry(1, 2)]));
  assert.throws(() => picker.render([{ ...entry(1), code: "bad" }]));
  assert.throws(() => picker.render(Array.from({ length: 11 }, (_, i) => entry(i))));
  assert.throws(() => sessionCatalog({ name: "One", command: "/one|two", prefix: "a" }));
  assert.equal(picker.selection("/one 0000000000000001 extra"), undefined);
  assert.equal(picker.selection("", "a:pick:"), undefined);
});
