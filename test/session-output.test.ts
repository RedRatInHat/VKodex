import assert from "node:assert/strict";
import test from "node:test";
import { sessionOutput, sessionProgress } from "../src/bridge/session-output.js";

const menu = { label: "Меню", action: "menu" };

test("progress keeps every approved fragment quiet and leaves the final menu for the answer", () => {
  const options = { size: 4, exact: { maxParts: 2, allow: (text: string) => !text.includes("omit") },
    lastButtons: () => [menu] };
  assert.deepEqual(sessionProgress("abcd1234", options), [{ text: "abcd", silent: true }, { text: "1234", silent: true }]);
  assert.deepEqual(sessionProgress("abcdomit", options), []);
  assert.deepEqual(sessionOutput("end", options), [{ text: "end", buttons: [menu] }]);
});

test("session output checks an exact transcript before splitting and never issues partial controls", () => {
  const allowed: string[] = [];
  let buttons = 0;
  const output = {
    size: 4, exact: { maxParts: 2, allow(text: string) { allowed.push(text); return !text.includes("omit"); } },
    lastButtons: () => { buttons++; return [menu]; },
  };
  for (const text of ["abcomit", "abcd    ", "012345678", "abc🎯def", "", "    "]) {
    assert.deepEqual(sessionOutput(text, output), [], text);
  }
  assert.deepEqual(allowed, ["abcomit", "abcd    ", "abc🎯def", "", "    "]);
  assert.equal(buttons, 0);
  assert.deepEqual(sessionOutput("  a🎯b ", output), [{ text: "  a" }, { text: "🎯b ", buttons: [menu] }]);
  assert.equal(buttons, 1);
});

test("session output reserves a repeated prefix and a single footer without issuing empty messages", () => {
  const output = { size: 9, prefix: "> ", footer: "end", silent: true, lastButtons: () => [menu] };
  assert.deepEqual(sessionOutput(" abc🎯def ", output), [
    { text: "> abc", silent: true }, { text: "> 🎯de", silent: true }, { text: "> fend", silent: true, buttons: [menu] },
  ]);
  assert.deepEqual(sessionOutput("\n\t ", output), []);
  assert.throws(() => sessionOutput("🎯", { ...output, size: 6 }), RangeError);
});

test("each public chunk survives independent encoding at every possible UTF-16 boundary", () => {
  const text = "🎯abc⚡🧵def🚀".repeat(4);
  for (let size = 2; size <= text.length; size++) {
    for (const options of [{ size }, { size, exact: { maxParts: text.length, allow: () => true } }]) {
      const result = sessionOutput(text, options);
      assert.ok(result.every(part => part.text.length <= size && part.text.length > 0));
      assert.equal(result.map(part => Buffer.from(part.text).toString()).join(""), text);
    }
  }
});
