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

function deliveredMenu(t: TestContext, provider: string, hidden = false) {
  const db = new BridgeStore(":memory:", { applications: [{ key: provider }] });
  t.after(() => db.close());
  const store = applicationStore(db, provider, { ownerId: 3, groupId: 4 }, () => true);
  const target = store.bind({ sourceId: "src", threadId: "one", peerId: 2_000_000_011 }, "Example", 0);
  let reads = 0;
  const session = (revision = 1, permissionRevision = 1) => {
    const binding = { ...target, revision, permissionRevision, floor: 0 };
    const models = nextMessageModels(store, binding, () => 100);
    const request = (position: number, argument: string, button?: string) => {
      const key = "oc:" + position;
      const context: SessionContext = {
        origin: button ? "button" : "message", position, key, sentAt: 1, current: () => true,
        receipt: { peerId: target.peerId, provider, bindingId: target.id, revision, permissionRevision,
          address: "test", operationId: key, at: 1, blocked: false },
      };
      return models.choose(context, { kind: "model", argument, button }, {
        controls: { prefix: "example", application: "Example", models: true, compact: false },
        delivery: key, floor: 0, deadline: 200, grant: { providerID: "p", ids: ["a", "b"] },
        position: async () => hidden ? "hidden" as const : position,
        reply(view) { store.outbox.session(key, target.id, view); },
        async observe() {
          reads++;
          return { after: "msg", epoch: "unchanged", current: "a", ids: ["a", "b"], valid: () => true };
        },
      });
    };
    return { models, request };
  };
  async function display() {
    await session().request(5, "");
    const [d] = store.outbox.pending();
    assert.ok(d);
    db.delivered(d, { peerId: target.peerId, conversationMessageId: 6 });
    return d.view.buttons!.find(b => b.label === "2. b")!.action;
  }
  function confirm(position: number, peerId = target.peerId) {
    const [d] = store.outbox.pending();
    assert.ok(d);
    db.delivered(d, { peerId, conversationMessageId: position });
  }
  return { session, display, confirm, reads: () => reads };
}

for (const provider of ["demo", "opencode"]) {
  test("an old confirmation cannot unlock a hidden model button in " + provider, async t => {
    const { session, display, confirm } = deliveredMenu(t, provider, true);
    const button = await display();
    await session().request(8, "", button);
    confirm(6);
    const { models, request } = session();
    assert.equal(models.awaitingConfirmation(), true);
    assert.equal(models.submit(10, models.choice()), false);
    await request(15, "p/a");
    assert.equal(models.awaitingConfirmation(), false);
    assert.equal(models.choice()?.id, "a");
    assert.equal(models.submit(16, models.choice()), true);
  });

  test("a hidden VK counter needs a delivered model confirmation in " + provider, async t => {
    const { session, display, confirm } = deliveredMenu(t, provider, true);
    const button = await display();
    await session().request(8, "", button);
    const { models } = session();
    assert.equal(models.submit(99, models.choice()), false);
    assert.equal(models.submit(99, null), false);
    confirm(12);
    const choice = session().models.choice();
    assert.equal(choice?.id, "b");
    for (const early of [6, 7, 10, 12]) {
      assert.equal(models.precedesChoice(early), true);
      assert.equal(models.submit(early, choice), false);
    }
    assert.equal(models.submit(13, choice), true);
    assert.equal(session().models.choice(), null);
    assert.equal(models.submit(12, null), false);
  });

  test("model buttons verify the delivered card in the " + provider + " namespace", async t => {
    const { session, display } = deliveredMenu(t, provider);
    const button = await display();
    await session().request(8, "", button);
    assert.equal(session().models.choice()?.id, "b");
  });
}

for (const [reason, revision, grant] of [["renewal", 2, 1], ["regrant", 1, 3]] as const) {
  test("a model button cannot survive " + reason + " on the same client", async t => {
    const { session, display, reads } = deliveredMenu(t, "opencode");
    const button = await display();
    const later = session(revision, grant);
    await later.request(8, "", button);
    assert.equal(later.models.choice(), null);
    assert.equal(reads(), 1);
  });

  test("a one-use model choice cannot survive " + reason + " on the same client", async t => {
    const { session } = deliveredMenu(t, "demo");
    await session().request(9, "p/a");
    const previous = session().models.choice();
    assert.equal(previous?.id, "a");
    const { models } = session(revision, grant);
    assert.equal(models.submit(12, previous), false);
    assert.equal(models.submit(12, models.choice()), false);
    assert.equal(models.submit(12, null), false);
  });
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
