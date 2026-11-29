import assert from "node:assert/strict";
import test from "node:test";
import { BridgeStore } from "../src/bridge/store.js";
import { LocalComposerSampling } from "../src/desktop/composer-sampling.js";

const task = { hostId: "local", sourceId: "second", threadId: "parent" };
const home = "D:/accounts/second";
const sampleJournal = "composer-sampling:pending-copies";

test("composer sampling pins the completed source turn and cleans up just its own copy even if the sample has no usable text", async t => {
  const store = new BridgeStore(); t.after(() => store.close());
  let marker: unknown;
  const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
  const sampling = new LocalComposerSampling(ref => { assert.equal(ref.sourceId, "second"); return home; }, store, () => ({
    close: async () => {},
    request: async (method, params = {}) => {
      calls.push({ method, params });
      const copy = { id: "copy", threadSource: marker, forkedFromId: "parent", model: "test", reasoningEffort: "low" };
      switch (method) {
        case "thread/read": return { thread: params.threadId === "parent"
          ? { id: "parent", path: home + "/sessions/rollout.jsonl", model: "test", reasoningEffort: "low" } : copy };
        case "thread/turns/list": return { data: [{ id: "finished", status: "completed" }] };
        case "thread/fork":
          marker = params.threadSource;
          assert.deepEqual(store.getValue<Array<{marker: string}>>(sampleJournal)!.map(item => item.marker), [marker]);
          assert.equal(params.lastTurnId, "finished"); assert.equal(params.deferGoalContinuation, true);
          assert.equal(params.sandbox, "read-only"); assert.equal(params.approvalPolicy, "never");
          return { thread: { ...copy, threadSource: marker } };
        case "thread/sample":
          assert.equal(params.threadId, "copy"); assert.equal(params.expectedTurnId, "finished");
          assert.equal(params.disableMcp, true);
          return { sourceTurnId: "different-turn", text: '{"suggestion":"must not surface"}' };
        case "thread/archive": assert.equal(params.threadId, "copy"); return {};
        default: throw new Error("Unexpected RPC " + method);
      }
    },
  }), () => ({ id: "copy", archived: 0 }));
  assert.equal(await sampling.generate(task, "finished"), null);
  assert.equal(calls.filter(call => call.method === "thread/sample").length, 1);
  assert.equal(calls.filter(call => call.method === "thread/archive").length, 1);
  assert.deepEqual(store.getValue(sampleJournal), []);
});

test("restart cleanup reconciles an unacknowledged suggestion fork and preserves a copy someone continued", async t => {
  const store = new BridgeStore(); t.after(() => store.close());
  const abandoned = { marker: "tracked-one", task, turnId: "one" };
  const adopted = { marker: "tracked-two", task, turnId: "two" };
  const rows = new Map([["tracked-one", "copy-one"], ["tracked-two", "copy-two"]]);
  store.setValue(sampleJournal, [abandoned, adopted]);
  const archives: unknown[] = [];
  const sampling = new LocalComposerSampling(() => home, store, () => ({
    close: async () => {},
    request: async (method, params = {}) => {
      switch (method) {
        case "thread/read": return { thread: { id: params.threadId, forkedFromId: "parent",
          threadSource: params.threadId === "copy-one" ? abandoned.marker : adopted.marker } };
        case "thread/turns/list": return { data: [{ id: params.threadId === "copy-one" ? "one" : "new-user-turn", status: "completed" }] };
        case "thread/archive": archives.push(params.threadId); return {};
        default: throw new Error("Unexpected RPC " + method);
      }
    },
  }), (_home, marker) => ({ id: rows.get(marker)!, archived: 0 }));
  await sampling.recover();
  assert.deepEqual(archives, ["copy-one"]);
  assert.deepEqual(store.getValue(sampleJournal), []);
});
