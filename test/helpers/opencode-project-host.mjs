// Disposable Desktop process for the bundled plugin. No real SDK or profile.
import { readFile } from "node:fs/promises";
import path from "node:path";
import { once } from "node:events";

const [{ project, prompt, answer, privateCreation, projectID = "global" }] = await once(process, "message");
const { plugin } = JSON.parse(await readFile(path.join(project, "opencode.json"), "utf8"));
const { VKodexPilot } = await import(plugin[0]);
const sessionID = "ses_Restart";
const child = async () => JSON.parse(await readFile(path.join(project, "created.json"), "utf8").catch(() => "null"));
const hooks = await VKodexPilot({ directory: project, project: { id: projectID }, client: {
  provider: { list: async () => ({ data: { connected:
    (await readFile(path.join(project, "no-catalog"), "utf8").catch(() => "")) === "offline" ? [] : ["qa"],
    all: [{ id: "qa", models: { v1: { id: "v1" }, v2: { id: "v2" }, other: { id: "other" } } }] } }) },
  session: {
  list: async () => ({ data: [await child()].filter(Boolean) }),
  create: async () => { throw Error("Activation must not create a session"); },
  get: async ({ path }) => ({ data: path.id !== sessionID ? await child() :
    { id: sessionID, projectID, directory: project, version: "1.18.21" } }),
  status: async () => ({ data: {} }),
  messages: async ({ path }) => ({ data: path.id !== sessionID ? [] : [
    ...(projectID === "global" ? [] : [
      { info: { id: "msg_original", sessionID, role: "user", agent: "build", model: { providerID: "qa", modelID: "v1" } }, parts: [] },
      { info: { id: "msg_cancelled", sessionID, role: "assistant", parentID: "msg_original", time: { completed: 1 } }, parts: [] },
    ]),
    { info: { id: "msg_a", sessionID, role: "user", model: { providerID: "qa", modelID: "v1" }, agent: "build" },
      parts: [{ id: "prt_a", type: "text", messageID: "msg_a", sessionID, text: prompt }] },
    { info: { id: "msg_b", sessionID, role: "assistant", parentID: "msg_a", finish: "stop", time: { completed: 1 } },
      parts: [{ id: "prt_b", type: "text", messageID: "msg_b", sessionID, text: answer, time: { end: 1 } }] },
  ] }),
  promptAsync: async () => { throw Error("Unexpected replay"); },
  summarize: async () => { throw Error("Activation must not compact a session"); },
} } });
if (privateCreation === true) await hooks.config({ share: "disabled" });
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
