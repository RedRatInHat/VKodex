import assert from "node:assert/strict";
import type { ApplicationRegistry } from "../../src/bridge/applications.js";
import type { BridgeInput } from "../../src/bridge/contracts.js";
import type { BridgeInbox } from "../../src/bridge/inbox.js";
import type { BridgeStore } from "../../src/bridge/store.js";

interface Target {
  readonly provider: string;
  readonly binding: string;
  readonly peerId: number;
  submitted(): readonly string[];
}

interface Harness {
  readonly targets: readonly Target[];
  readonly owner: number;
  current(): { manager: BridgeInbox; applications: ApplicationRegistry; store: BridgeStore };
  restart(): Promise<void>;
  loseConfirmation(): void;
}

/** Exercise the actual inbox, persistence and client boundaries together.
 * Only the native transport and VK are simulated by the caller. */
export async function exerciseInputContract(harness: Harness) {
  const { targets, owner } = harness;
  const providers = new Set(targets.map(target => target.provider));
  assert.ok(providers.size > 1);
  assert.equal(new Set(targets.map(target => target.peerId)).size, targets.length);
  assert.equal(new Set(targets.map(target => target.binding)).size, targets.length);
  const expected = targets.map((): string[] => []);
  const input = (target: Target, id: number): BridgeInput => ({
    peerId: target.peerId, senderId: owner, eventId: "message:" + id, text: "request " + target.peerId + " " + id,
  });
  const key = (event: BridgeInput) => JSON.stringify([event.peerId, event.eventId]);
  const assertSent = () => assert.deepEqual(targets.map(target => target.submitted()), expected);
  const handle = async (id: number, mode: "done" | "uncertain", disconnected?: string) => {
    const { manager, store } = harness.current();
    await Promise.all(targets.map(async (target, index) => {
      const event = input(target, id);
      if (target.provider !== disconnected) expected[index]!.push(event.text);
      await Promise.all([manager.handle(event), manager.handle({ ...event, text: "duplicate" })]);
      assert.equal(store.inputState(key(event)), mode);
    }));
    await manager.idle();
    assertSent();
  };

  // Same VK message number in every conversation, same event resent while busy.
  await handle(80, "done");
  const original = targets.map(target => {
    const event = input(target, 81);
    const { manager, store } = harness.current();
    manager.buffer(event, Date.now());
    const receipt = store.inputReceipt(key(event));
    assert.equal(receipt?.provider, target.provider);
    assert.equal(receipt?.bindingId, target.binding);
    return receipt;
  });
  await harness.restart();
  const { manager, store } = harness.current();
  for (const [i, target] of targets.entries()) {
    const event = input(target, 81);
    assert.deepEqual(store.inputReceipt(key(event)), original[i]);
    expected[i]!.push(event.text);
  }
  manager.recoverInputs();
  await manager.idle();
  await Promise.all(targets.map(target => manager.handle(input(target, 80))));
  assertSent();

  let id = 82;
  for (const provider of providers) {
    await harness.current().applications.disconnect(provider);
    await handle(id++, "done", provider);
    await harness.restart();
    const { manager } = harness.current();
    manager.recoverInputs();
    await manager.idle();
    await Promise.all(targets.map(target => manager.handle(input(target, id - 1))));
    assertSent();
  }

  // Losing confirmation after dispatch must not authorize a second write.
  harness.loseConfirmation();
  await handle(id, "uncertain");
  await harness.restart();
  const after = harness.current();
  after.manager.recoverInputs();
  await after.manager.idle();
  for (const target of targets) {
    await after.manager.handle(input(target, id));
    assert.equal(after.store.inputState(key(input(target, id))), "uncertain");
  }
  assertSent();
}
