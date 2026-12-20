import assert from "node:assert/strict";
import type { View } from "../../src/bridge/contracts.js";

interface PublicationHarness {
  peer: number;
  request(text: string): Promise<void>;
  observe(phase: "progress" | "final", text: string): Promise<void>;
  recover(): Promise<void>;
  sent(): readonly { peerId: number; view: View }[];
  requests(): readonly string[];
}

/** Feed verified public events through each application's real projection and
 * VK delivery worker. A recovery re-observes the same native history. */
export async function exercisePublication(h: PublicationHarness) {
  const prompt = "Сверь результат проверки";
  const progress = "Проверяю последнее изменение";
  const final = "Проверка завершена успешно";
  const visible = () => h.sent().filter(m => m.view.text.includes(progress) || m.view.text.includes(final));
  await h.request(prompt);
  await h.observe("progress", progress);
  assert.equal(visible().length, 1);
  const early = visible()[0]!;
  assert.equal(early.peerId, h.peer);
  assert.ok(early.view.text.includes(progress));
  assert.equal(early.view.silent, true, "progress must be quiet");
  assert.equal(early.view.buttons?.length ?? 0, 0);
  await h.recover();
  assert.equal(visible().length, 1);
  await h.observe("final", final);
  assert.equal(visible().length, 2);
  const last = visible()[1]!;
  assert.equal(last.peerId, h.peer);
  assert.ok(last.view.text.includes(final));
  assert.ok(!last.view.silent);
  assert.ok(last.view.buttons?.some(button => button.label === "Меню"));
  await h.recover();
  assert.deepEqual(visible(), [early, last]);
  assert.deepEqual(h.requests(), [prompt]);
}
