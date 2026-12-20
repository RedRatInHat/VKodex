import { createHash } from "node:crypto";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { BridgeStore } from "../bridge/store.js";
import type { OwnerAccess } from "../bridge/contracts.js";
import type { SessionTarget } from "./session.js";
import { creationRecord as record, creationTicket, type CreationRecord, type CreationResult } from "./creation.js";

export type { CreationRecord } from "./creation.js";

// Two session cards in the same project must not independently authorize
// two writes. The head also invalidates older confirmation keyboards.
export class CreationJournal {
  private readonly head: string;
  constructor(private readonly store: Pick<BridgeStore, "getValue" | "setValue" | "atomic">, access: OwnerAccess, target: SessionTarget) {
    const directory = path.resolve(target.directory);
    const project = [access.groupId, access.ownerId, target.projectID,
      process.platform === "win32" ? directory.toLowerCase() : directory];
    this.head = "oc-new:" + createHash("sha256").update(JSON.stringify(project)).digest("hex");
  }

  current(): CreationRecord | null {
    const id = this.store.getValue<string>(this.head);
    if (id === null) return null;
    const op = record.parse(this.store.getValue(this.head + ":" + id));
    if (op.ticket.id !== id) throw Error("Inconsistent creation receipt");
    return op;
  }

  // A later creation moves the project head, not the proof for an existing chat.
  confirms(receipt: CreationRecord, sessionID: string) {
    const { ticket, result } = record.parse(receipt);
    return "sessionID" in result && result.sessionID === sessionID &&
      isDeepStrictEqual(this.store.getValue(this.head + ":" + ticket.id), receipt);
  }

  reserve(previous: string | null, id: string, now: number): CreationRecord {
    return this.store.atomic(() => {
      const last = this.current();
      if ((last?.ticket.id ?? null) !== previous || last?.result.state === "unknown" ||
          this.store.getValue(this.head + ":" + id) !== null)
        throw Error("Creation already requested");
      const ticket = creationTicket.parse({ id, at: now });
      const op = { ticket, result: { state: "unknown" } } as const;
      this.store.setValue(this.head + ":" + ticket.id, op);
      this.store.setValue(this.head, ticket.id);
      return op;
    });
  }

  finish(op: CreationRecord, result: CreationResult): CreationRecord {
    return this.store.atomic(() => {
      const current = this.current();
      if (current?.ticket.id !== op.ticket.id) throw Error("Creation superseded");
      if (current.result.state !== "unknown") return current;
      const updated = record.parse({ ticket: op.ticket, result });
      this.store.setValue(this.head + ":" + op.ticket.id, updated);
      return updated;
    });
  }
}
