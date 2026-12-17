import { relay } from "./pipe.js";

// Private OpenCode plugin child only. Never load bridge configuration here.
const [, , directory, digest] = process.argv;
const deadline = setTimeout(() => { if (process.connected) process.disconnect(); process.exitCode = 1; }, 20_000);
try {
  if (!directory || !digest) throw Error("Missing pairing");
  await relay(directory, digest);
} catch {
  if (process.connected) process.disconnect();
  process.exitCode = 1;
} finally { clearTimeout(deadline); }
