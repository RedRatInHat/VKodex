import { relay } from "../../dist/src/opencode/pipe.js";
import { DefaultFilesystem, WindowsDpapiProtector } from "../../dist/src/desktop/managed-worker-private-state.js";

// A failed child is not by itself proof that the wrong pin was rejected.
// Only return fixed labels, never the child exception or any pairing data.
const expected = new Map([
  ["Wrong parent", "pin-rejected"], ["Invalid pilot location", "location"],
  ["Managed worker private state directory is unsafe", "directory"],
  ["Managed worker private state protection failed", "protected-state"],
  ["Private capability directory unavailable", "permissions"],
  ["Windows process identity unavailable", "identity"], ["Changed pilot", "changed"],
  ["Expired pilot", "expired"], ["Missing inherited channel", "ipc"],
]);
let stage = "bootstrap";
for (const [type, method, name] of [[DefaultFilesystem, "ensureProtectedDirectory", "directory"],
  [WindowsDpapiProtector, "unprotect", "unprotect"]]) {
  const run = type.prototype[method];
  type.prototype[method] = async function (...args) {
    stage = name;
    const value = await run.apply(this, args);
    stage = name + "-ok";
    return value;
  };
}
let result = "unexpected-success";
try {
  if (String(process.ppid) !== process.argv[3]) result = "unexpected-parent";
  else await relay(process.argv[2], "incorrect");
} catch (error) {
  result = error instanceof Error ? expected.get(error.message) ?? "unclassified" : "unknown";
  const phase = error instanceof Error ? error.cause?.phase : undefined;
  if (phase && /^(?:timeout|spawn-throw|process-error|output-format|exit-\d+(?:-[a-z-]+)?|helper-exit-\d+)$/u.test(phase))
    result += "/" + phase;
}
if (result !== "pin-rejected") result = stage + "/" + result;
if (process.connected) process.send?.(result, () => process.disconnect());

