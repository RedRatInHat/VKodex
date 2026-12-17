import assert from "node:assert/strict";
import { once } from "node:events";
import { PilotClient } from "../src/opencode/pilot-client.ts";
import { prepareText } from "../src/opencode/session.ts";

const [hello] = await once(process, "message");
assert.equal(hello.kind, "connected");
assert.equal(hello.pid, process.ppid);
let wakes = 0;
const client = new PilotClient(hello.epoch, msg => process.send(msg), () => { wakes++; }, 5_000);
process.on("message", frame => client.receive(frame));
process.once("disconnect", () => client.close());
try {
  await client.attach();
  const before = await client.read();
  assert.deepEqual(before.finals, []);
  const body = prepareText("marker", before.selection);
  await client.submit(body);
  const result = await client.read();
  assert.equal(result.admission, "confirmed");
  assert.deepEqual(result.finals, [{ id: "msg_reply", parentID: body.messageID, text: "ok" }]);
  assert.equal(wakes, 1);
} finally {
  client.close();
  if (process.connected) process.disconnect();
}
