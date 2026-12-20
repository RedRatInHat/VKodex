import { strict as assert } from "node:assert";
import { test } from "node:test";
import { sessionActions } from "../src/bridge/session-actions.js";

test("the same policy removes buttons and denies stale callbacks and commands after permission loss", () => {
  let permission = true;
  const actions = sessionActions([
    { key: "model", command: "/model", label: "Model", arguments: "optional", description: "select", available: () => permission },
    { key: "status", command: "/status", label: "Status", available: () => true },
  ]);
  const buttons = () => actions.buttons((label, action) => ({ label, action }));
  const token = buttons()[0]!.action;
  assert.equal(actions.help()[0], "/model — select");
  assert.deepEqual(actions.callback(token), actions.command("/model"));
  assert.deepEqual(actions.command("/model  a high"), { key: "model", argument: "a high", status: "ready" });
  permission = false;
  assert.deepEqual(buttons(), [{ label: "Status", action: "status" }]);
  assert.deepEqual(actions.help(), []);
  assert.equal(actions.callback(token)?.status, "unavailable");
  assert.equal(actions.command("/model a")?.status, "unavailable");
  assert.equal(actions.command("/status x")?.status, "invalid");
  assert.equal(actions.command("/statusx"), undefined);
  assert.equal(actions.callback("constructor"), undefined);
});

test("ambiguous, hidden and incomplete controls never mint extra buttons", () => {
  const item = { key: "pick", label: "Pick", command: "/pick", available: () => "command" as const };
  const actions = sessionActions([{ ...item, arguments: "required" }]);
  assert.equal(actions.command("/pick")?.status, "invalid");
  assert.equal(actions.command("/pick x")?.status, "ready");
  assert.equal(actions.callback("pick")?.status, "unavailable");
  assert.deepEqual(actions.buttons(() => { throw Error("hidden"); }), []);
  assert.throws(() => sessionActions([item, { ...item, key: "other" }]));
  assert.throws(() => sessionActions([item, { ...item, command: "/other" }]));
});
