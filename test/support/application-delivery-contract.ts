import assert from "node:assert/strict";
import type { DeliveryWorker } from "../../src/bridge/delivery.js";
import type { BridgeStore } from "../../src/bridge/store.js";

/** Start with a fresh final per destination, all with the same text. Simulate
 * acceptance by VK followed by a lost response, then a gap in history. */
export async function exerciseDeliveryContract(h: {
  current(): { store: BridgeStore; worker: DeliveryWorker };
  peers: readonly number[];
  text: string;
  writes(): readonly { peerId: number; randomId: number }[];
  fault(loseResponse: boolean, hideHistory: boolean): void;
  restart(): void;
  advance(): void;
}) {
  const pending = () => h.current().store.pendingDeliveries().filter(d => d.view.text === h.text);
  const original = pending();
  const addresses = original.map(d => [d.peerId, d.id]);
  assert.deepEqual(original.map(d => d.peerId).sort(), [...h.peers].sort());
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
