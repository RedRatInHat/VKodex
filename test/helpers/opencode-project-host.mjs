// Disposable Desktop process for the bundled plugin. No real SDK or profile.
import { readFile } from "node:fs/promises";
import path from "node:path";
import { once } from "node:events";

const [{ project, prompt, answer, privateCreation }] = await once(process, "message");
const { plugin } = JSON.parse(await readFile(path.join(project, "opencode.json"), "utf8"));
const { VKodexPilot } = await import(plugin[0]);
const sessionID = "ses_Restart";
const hooks = await VKodexPilot({ directory: project, project: { id: "global" }, client: {
  provider: { list: async () => ({ data: { connected:
    (await readFile(path.join(project, "no-catalog"), "utf8").catch(() => "")) === "offline" ? [] : ["qa"],
    all: [{ id: "qa", models: { v1: { id: "v1" }, v2: { id: "v2" }, other: { id: "other" } } }] } }) },
  session: {
  list: async () => ({ data: [] }),
  create: async () => { throw Error("Activation must not create a session"); },
  get: async () => ({ data: { id: sessionID, projectID: "global", directory: project, version: "1.18.21" } }),
  status: async () => ({ data: {} }),
  messages: async () => ({ data: [
    { info: { id: "msg_a", sessionID, role: "user", model: { providerID: "qa", modelID: "v1" }, agent: "build" },
      parts: [{ id: "prt_a", type: "text", messageID: "msg_a", sessionID, text: prompt }] },
    { info: { id: "msg_b", sessionID, role: "assistant", parentID: "msg_a", finish: "stop", time: { completed: 1 } },
      parts: [{ id: "prt_b", type: "text", messageID: "msg_b", sessionID, text: answer, time: { end: 1 } }] },
  ] }),
  promptAsync: async () => { throw Error("Unexpected replay"); },
} } });
if (privateCreation === false) {
  await hooks.config({ share: "auto" });
  process.once("message", async change => {
    await hooks.config({ share: change.privateCreation ? "disabled" : "auto" });
    process.send(true);
  });
}
process.send(!!hooks.dispose);
if (process.connected) await once(process, "disconnect");
await hooks.dispose?.();
