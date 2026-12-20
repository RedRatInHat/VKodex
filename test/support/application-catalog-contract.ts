import { strict as assert } from "node:assert";
import type { View } from "../../src/bridge/contracts.js";

interface CatalogHarness {
  projects: string;
  project: RegExp;
  projectCommand(token: string): string;
  sessionCommand(token: string): string;
  send(text: string, action?: string): Promise<View>;
  configure(mode: "initial" | "reordered" | "missing"): void;
  confirm?(card: View): Promise<void>;
  linked(): readonly string[];
  address: string;
}

/** Alpha and Third share a project. Bravo belongs to another project.
 * Old tokens must never follow a position, a similar name or a local ID. */
export async function exerciseCatalogSelection(h: CatalogHarness) {
  const choice = (view: View, label: RegExp) => {
    const found = view.buttons?.filter(b => label.test(b.label));
    assert.equal(found?.length, 1, "expected one catalog choice for " + label.source);
    return found![0]!.action;
  };
  const sessions = (view: View) => {
    assert.match(view.text, /Alpha/u);
    assert.match(view.text, /Third/u);
    assert.doesNotMatch(view.text, /Bravo/u);
    return choice(view, /Alpha/u);
  };

  h.configure("initial");
  const project = choice(await h.send(h.projects), h.project);
  const alpha = sessions(await h.send("", project));
  const target = h.sessionCommand(alpha);
  h.configure("reordered");
  sessions(await h.send("", project));
  sessions(await h.send(h.projectCommand(project)));
  assert.deepEqual(h.linked(), []);

  h.configure("missing");
  for (const view of [await h.send("", alpha), await h.send(target)]) {
    assert.match(view.text, /не доступ|недоступ|не найден/iu);
    assert.doesNotMatch(view.text, /Bravo|Third/u);
  }
  assert.deepEqual(h.linked(), []);

  h.configure("reordered");
  const current = sessions(await h.send("", choice(await h.send(h.projects), h.project)));
  const card = await h.send("", current);
  assert.match(card.text, /Alpha/u);
  if (h.confirm) {
    assert.deepEqual(h.linked(), []);
    await h.confirm(card);
  }
  assert.deepEqual(h.linked(), [h.address]);
  assert.match((await h.send(h.sessionCommand(current))).text, /Alpha/u);
  assert.deepEqual(h.linked(), [h.address]);
}
