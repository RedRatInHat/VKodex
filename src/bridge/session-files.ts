import type { ApplicationStore } from "./application-store.js";
import type { BridgeChat, BridgeInput, OwnerAccess } from "./contracts.js";
import { downloadVkFile, FILE_LIMITS } from "./files.js";
import { checkSessionAudience } from "./session-audience.js";

export interface SessionFileLimits {
  readonly maxFiles: number;
  readonly maxBytes: number;
  readonly deadline: number;
  /** Verify that the originally selected native client still owns this read. */
  check(): void;
}

/** Only the gateway can resolve a one-use batch. Never expose VK URLs,
 * filenames or partial downloads to the application. */
export function sessionFileReader(chat: BridgeChat, access: OwnerAccess, store: ApplicationStore, now: () => number) {
  return async (input: BridgeInput, limits: SessionFileLimits) => {
    const { maxFiles, maxBytes, deadline } = limits;
    const key = JSON.stringify([input.peerId, input.eventId]);
    if (!chat.pilotFiles || !input.hasAttachments || !input.pilotFileBatch || input.senderId !== access.ownerId ||
        !Number.isSafeInteger(maxFiles) || maxFiles < 1 || maxFiles > FILE_LIMITS.maxFiles ||
        !Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > FILE_LIMITS.maxTotalBytes ||
        !Number.isSafeInteger(deadline)) throw Error("Invalid attachment batch");
    const check = () => {
      if (store.inputState(key) !== "preparing" || !store.currentInput(input) || now() >= deadline)
        throw Error("Inactive attachment batch");
      limits.check();
    };
    check();
    const remote = await chat.pilotFiles(input);
    check();
    if (!remote.length || remote.length > maxFiles) throw Error("Invalid attachment count");
    let remaining = maxBytes;
    const files = [];
    for (const file of remote) {
      const size = file.sizeBytes;
      if (!remaining || (size !== undefined && (!Number.isSafeInteger(size) || size < 1 || size > remaining)))
        throw Error("Invalid attachment size");
      await checkSessionAudience(chat, access, input.peerId);
      check();
      const bytes = await downloadVkFile(file.url, remaining, Math.min(FILE_LIMITS.timeoutMs, deadline - now()));
      check();
      if (!bytes.length || (size !== undefined && bytes.length !== size)) throw Error("Incomplete attachment");
      remaining -= bytes.length;
      files.push({ bytes, image: file.kind === "image" });
    }
    return files;
  };
}
