import { createHash } from "node:crypto";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { BridgeStore } from "../bridge/store.js";
import type { OwnerAccess } from "../bridge/contracts.js";
import type { SessionTarget } from "./session.js";
import { creationRecord as record, creationTicket, type CreationRecord, type CreationResult } from "./creation.js";

export type { CreationRecord } from "./creation.js";

// Both the operator's read-only inspection and the bridge use the same project key.
export function creationHistory(access: OwnerAccess, target: SessionTarget, get: (key: string) => unknown) {
  const directory = path.resolve(target.directory);
  const project = [access.groupId, access.ownerId, target.projectID,
    process.platform === "win32" ? directory.toLowerCase() : directory];
  const head = "oc-new:" + createHash("sha256").update(JSON.stringify(project)).digest("hex");
  function read(id: unknown) {
    const key = creationTicket.shape.id.parse(id);
    const op = record.parse(get(head + ":" + key));
    if (op.ticket.id !== key) throw Error("Inconsistent creation receipt");
    return op;
  }
  return {
    head,
    current() {
      const id = get(head);
      return id === null ? null : read(id);
    },
    // A later creation moves the project head, not the proof for an existing chat.
    confirms(receipt: CreationRecord, sessionID: string) {
      const { ticket, result } = record.parse(receipt);
      return "sessionID" in result && result.sessionID === sessionID && isDeepStrictEqual(read(ticket.id), receipt);
    },
  };
}

// Two session cards in the same project must not independently authorize
// two writes. The head also invalidates older confirmation keyboards.
export class CreationJournal {
  private readonly history;
  private get head() { return this.history.head; }

  constructor(private readonly store: Pick<BridgeStore, "getValue" | "setValue" | "atomic">, access: OwnerAccess, target: SessionTarget) {
    this.history = creationHistory(access, target, key => store.getValue(key));
  }

  current() { return this.history.current(); }
  confirms(receipt: CreationRecord, sessionID: string) { return this.history.confirms(receipt, sessionID); }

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
