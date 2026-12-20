import { createHash } from "node:crypto";
import path from "node:path";
import { z } from "zod";
import type { BridgeStore } from "../bridge/store.js";
import type { OwnerAccess } from "../bridge/contracts.js";
import type { SessionTarget } from "./session.js";
import { creationResult, creationTicket, type CreationResult } from "./creation.js";

const record = z.object({ ticket: creationTicket, result: creationResult }).strict();
export type CreationRecord = z.infer<typeof record>;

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
