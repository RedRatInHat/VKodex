import assert from "node:assert/strict";
import type { ApplicationRegistry } from "../../src/bridge/applications.js";
import type { DeliveryWorker } from "../../src/bridge/delivery.js";
import type { BridgeStore } from "../../src/bridge/store.js";

interface DeliveryHarness {
  current(): { store: BridgeStore; worker: DeliveryWorker; applications: ApplicationRegistry };
  targets: readonly { peer: number; provider: string }[];
  text: string;
  writes(): readonly { peerId: number; randomId: number }[];
  fault(loseResponse: boolean, hideHistory: boolean): void;
  restart(): void;
  advance(): void;
}

/** Explicit failure suspends only that adapter's fresh sends and history
 * lookups. Its original rows become actionable on a healthy restart. */
export async function exerciseDeliveryDisconnect(h: DeliveryHarness, provider: string, accepted: boolean) {
  const pending = () => h.current().store.pendingDeliveries().filter(d => d.view.text === h.text);
  const all = pending();
  const parked = h.targets.filter(t => t.provider === provider).map(t => t.peer);
  assert.ok(parked.length && parked.length < h.targets.length);
  assert.deepEqual(all.map(d => d.peerId).sort(), h.targets.map(t => t.peer).sort());
  const writes = () => h.writes().filter(m => all.some(d => d.id === m.randomId)).map(m => m.peerId).sort();
  if (accepted) {
    h.fault(true, false);
    await h.current().worker.flush();
    assert.deepEqual(writes(), h.targets.map(t => t.peer).sort());
    h.fault(false, false);
    h.advance();
  }
  const held = pending().filter(d => parked.includes(d.peerId));
  const { applications, worker } = h.current();
  const closed = applications.disconnect(provider);
  await worker.flush();
  await closed;
  assert.ok(applications.health().some(c => c.name === provider && c.state === "failed"));
  assert.deepEqual(pending(), held);
  assert.deepEqual(writes(), h.targets.filter(t => accepted || t.provider !== provider).map(t => t.peer).sort());
  h.restart();
  h.advance();
  await h.current().worker.flush();
  assert.deepEqual(writes(), h.targets.map(t => t.peer).sort());
  assert.deepEqual(pending(), []);
}

/** Start with a fresh final per destination, all with the same text. Simulate
 * acceptance by VK followed by a lost response, then a gap in history. */
export async function exerciseDeliveryContract(h: DeliveryHarness) {
  const pending = () => h.current().store.pendingDeliveries().filter(d => d.view.text === h.text);
  const original = pending();
  const addresses = original.map(d => [d.peerId, d.id]);
  assert.deepEqual(original.map(d => d.peerId).sort(), h.targets.map(t => t.peer).sort());
  assert.ok(original.every(d => !d.firstView && !d.handle));
  const writes = () => h.writes().filter(m => original.some(d => d.id === m.randomId)).map(m => [m.peerId, m.randomId]);
  h.fault(true, true);
  await h.current().worker.flush();
  assert.deepEqual(writes(), addresses);
  assert.deepEqual(pending(), original.map(d => ({ ...d, firstView: d.view })));
  h.restart();
  h.fault(false, true);
  h.advance();
  await h.current().worker.flush();
  assert.deepEqual(writes(), addresses, "a missing receipt cannot authorize another send");
  assert.deepEqual(pending(), original.map(d => ({ ...d, firstView: d.view })));
  h.fault(false, false);
  h.advance();
  await h.current().worker.flush();
  assert.deepEqual(writes(), addresses);
  assert.deepEqual(pending(), []);
  for (const d of original) {
    const handle = h.current().store.deliveryHandle(d.key);
    assert.equal(handle?.peerId, d.peerId);
    assert.ok(handle && handle.conversationMessageId > 0);
  }
}
