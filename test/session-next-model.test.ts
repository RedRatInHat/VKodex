import { strict as assert } from "node:assert";
import { test, type TestContext } from "node:test";
import { applicationStore } from "../src/bridge/application-store.js";
import type { View } from "../src/bridge/contracts.js";
import type { SessionContext, SessionReceipt } from "../src/bridge/session-input.js";
import { nextMessageModels } from "../src/bridge/session-next-model.js";
import { BridgeStore } from "../src/bridge/store.js";

function fixture(t: TestContext, route: Partial<SessionReceipt> = {}) {
  const store = new BridgeStore(":memory:");
  t.after(() => store.close());
  const binding = { id: "s", revision: 1, peerId: 2_000_000_008, floor: 1 };
  const create = (app: string) => nextMessageModels(applicationStore(store, app, { ownerId: 13, groupId: 9 },
    () => true), binding, () => 100);
  const models = create("first");
  const views: View[] = [];
  let reads = 0;
  const select = (position: number, argument: string, ids = ["a", "b"], enabled = true) => {
    const context: SessionContext = {
      origin: "message", key: String(position), sentAt: 10, position, current: () => true,
      receipt: { peerId: binding.peerId, provider: "first", bindingId: binding.id, revision: 1,
        address: "test", operationId: String(position), at: 10, blocked: false, ...route },
    };
    return models.choose(context, { kind: "model", argument, button: undefined }, {
      controls: { prefix: "first", application: "Example", models: enabled, compact: false },
      delivery: "card", floor: binding.floor, deadline: 200, grant: { providerID: "p", ids: ["a", "b"] },
      position: async () => assert.fail("Text has its own position"),
      reply(view) { views.push(view); },
      async observe() {
        reads++;
        return { after: "msg", epoch: "current", current: "a", ids, valid: () => true };
      },
    });
  };
  return { create, models, views, select, reads: () => reads };
}

test("a foreign receipt cannot open a model card or make a selection", async t => {
  for (const route of [{ provider: "second" }, { bindingId: "other" }, { peerId: 2_000_000_099 },
    { revision: 2 }, { permissionRevision: 1 }]) {
    const { select, views, reads, models } = fixture(t, route);
    await select(3, "");
    await select(4, "p/b");
    assert.equal(reads(), 0);
    assert.equal(views.length, 0);
    assert.equal(models.choice(), null);
  }
});

test("both the model list and its confirmation return to the original session window", async t => {
  const { select, views } = fixture(t, { window: "b".repeat(64) });
  await select(3, "");
  await select(4, "p/b");
  assert.equal(views.length, 2);
  for (const view of views) assert.ok(view.buttons?.some(b => b.action === "first:home:" + "b".repeat(32)));
});

test("a delayed refusal or another registration cannot replace a later one-use choice", async t => {
  const { create, select, models } = fixture(t);
  await select(3, "p/a");
  const first = models.choice()!;
  assert.equal(first.id, "a");
  assert.equal(create("second").choice(), null);
  assert.ok(models.submit(4, first));
  assert.equal(models.choice(), null);
  await select(6, "p/b");
  models.refused(4, first);
  const latest = create("first").choice()!;
  assert.equal(latest.id, "b");
  assert.equal(models.submit(7, null), false);
  assert.equal(models.submit(7, first), false);
  assert.ok(models.submit(7, latest));
  models.refused(7, latest);
  assert.equal(models.choice()?.until, 0);
  models.reset();
  await select(5, "p/a");
  assert.equal(models.choice(), null);
});

test("the one-use model menu does not call an unavailable client or advertise an unapproved catalog", async t => {
  const { select, views, reads, models } = fixture(t);
  await select(4, "p/a", ["a"], false);
  await select(5, "p/other");
  assert.equal(reads(), 0);
  await select(6, "", ["a", "other"]);
  assert.equal(reads(), 1);
  assert.ok(views.every(view => !view.text.includes("other") && view.buttons?.length === 1));
  assert.equal(models.choice(), null);
});
