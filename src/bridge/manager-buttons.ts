import { randomUUID } from "node:crypto";
import type { ApplicationStore } from "./application-store.js";
import type { BridgeInput, Button, OwnerAccess } from "./contracts.js";
import type { CatalogControls } from "./session-catalog.js";

interface Scope {
  readonly destination: string;
  readonly bindingId?: string;
  readonly generation?: number;
  readonly controlRevision?: string;
}

export type ManagerReceipt<Kind extends string, Proof extends object> = Scope & Proof & {
  readonly kind: Kind;
  readonly owner: number;
  readonly until: number;
};

// Preserve the original flat VK receipt. Scope protects the current destination;
// operation-specific evidence (e.g. a journal head) is checked by the adapter.
export function managerButtons<Kind extends string, Proof extends object>(
  catalog: CatalogControls, labels: Readonly<Record<Kind, string>>,
  store: Pick<ApplicationStore, "getValue" | "setValue">, access: OwnerAccess, now: () => number,
) {
  type Receipt = ManagerReceipt<Kind, Proof>;
  const prefix = catalog.prefix + ":";
  function read(token: string | undefined) {
    if (!token?.startsWith(prefix) ||
        !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(token.slice(prefix.length))) return;
    const value = store.getValue<Receipt>(token);
    if (!value || value.owner !== access.ownerId || typeof value.destination !== "string" || !value.destination ||
        typeof value.kind !== "string" || !Object.hasOwn(labels, value.kind) ||
        !Number.isSafeInteger(value.until) || value.until <= now()) return;
    return value;
  }

  return {
    issue(kind: Kind, scope: Scope, proof: Proof, label = labels[kind]): Button {
      const action = prefix + randomUUID();
      const record: Receipt = { ...proof, ...scope, kind, owner: access.ownerId, until: now() + 600_000 };
      store.setValue(action, record);
      return { action, label };
    },
    destination: (token: string) => read(token)?.destination,
    resolve(input: BridgeInput, scope: Scope): Receipt {
      const value = read(input.action);
      if (!value || input.peerId !== access.ownerId || input.senderId !== access.ownerId ||
          input.editOfMessageId !== undefined || input.hasAttachments || input.attachments?.length || input.attachmentError ||
          value.destination !== scope.destination || value.bindingId !== scope.bindingId ||
          value.generation !== scope.generation || value.controlRevision !== scope.controlRevision)
        throw Error("Stale private manager button");
      return value;
    },
  };
}
