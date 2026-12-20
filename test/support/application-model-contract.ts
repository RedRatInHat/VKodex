import assert from "node:assert/strict";
import type { BridgeInput, View } from "../../src/bridge/contracts.js";

interface ModelControls {
  /** Labels come from the expected public UI, never from the actions under test. */
  readonly open: string;
  readonly path: readonly [string, ...string[]];
  readonly primary: string;
  readonly alternate: string;
  dispatch(input: Pick<BridgeInput, "eventId" | "action" | "text">): Promise<View | undefined>;
  setAccess(enabled: boolean): Promise<void>;
  effects(): { selected: string | null; prompts: number; reads: number; writes?: number };
}

/** Every adapter uses the same inbox events, with its own public labels and
 * supported arguments. Replays must not even reread the model catalog. */
export async function exerciseModelControls(h: ModelControls) {
  let serial = 100;
  async function send(text: string, action?: string) {
    serial += 10;
    const event = { eventId: action ? "callback:" + serial : "message:" + serial, text, ...(action ? { action } : {}) };
    const view = await h.dispatch(event);
    assert.ok(view, "missing response to " + (action ? "button" : text));
    const before = h.effects();
    assert.equal(before.prompts, 0);
    assert.equal(await h.dispatch(event), undefined);
    assert.deepEqual(h.effects(), before);
    return view;
  }
  const button = (view: View, label: string) => {
    const matches = view.buttons?.filter(b => b.label === label);
    assert.equal(matches?.length, 1, "expected one button for " + label);
    return matches![0]!.action;
  };
  async function option(view: View) {
    let token = button(view, h.path[0]);
    for (const label of h.path.slice(1)) token = button(await send("", token), label);
    return token;
  }
  const help = await send("/help");
  assert.match(help.text, /^\/models\b/mu);
  assert.match(help.text, /^\/model\b/mu);
  const list = await send("", button(await send("/menu"), h.open));
  const direct = await send("/models");
  assert.equal(list.text, direct.text);
  assert.deepEqual(list.buttons?.map(b => b.label), direct.buttons?.map(b => b.label));
  const blocked = await option(direct);
  await h.setAccess(false);
  const denied = h.effects();
  await send("", blocked);
  await send("/model " + h.alternate);
  await send("/models");
  assert.doesNotMatch((await send("/help")).text, /^\/models?\b/mu);
  assert.ok(!(await send("/menu")).buttons?.some(b => b.label === h.open));
  assert.deepEqual(h.effects(), denied);

  await h.setAccess(true);
  const stale = await option(await send("/models"));
  await send("/model " + h.primary);
  const first = h.effects();
  assert.equal(first.selected, h.primary);
  await send("", stale);
  assert.deepEqual(h.effects(), first, "an older card cannot replace a newer command");

  const fresh = await option(await send("", button(await send("/menu"), h.open)));
  await send("", fresh);
  assert.equal(h.effects().selected, h.alternate);
  await send("/model " + h.alternate);
  assert.equal(h.effects().selected, h.alternate);
}
