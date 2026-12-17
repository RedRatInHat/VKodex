import { createWriteStream } from "node:fs";

/** Windows TTY writes can wait for the user to leave selection mode. Keep
 * one bounded, best-effort mirror per descriptor, off the event loop. */
export function consoleOutput(stream: NodeJS.WriteStream & { fd: number }) {
  if (process.platform !== "win32" || !stream.isTTY) return stream;
  return boundedMirror(createWriteStream("", { fd: stream.fd, autoClose: false, highWaterMark: 64 * 1024 }));
}

export function boundedMirror(mirror: import("node:stream").Writable) {
  let available = true;
  mirror.on("error", () => { available = false; });
  return {
    write(line: string): void {
      if (available && !mirror.writableNeedDrain && !mirror.destroyed) mirror.write(line);
    },
  };
}

export const diagnosticOutput = consoleOutput(process.stderr);
