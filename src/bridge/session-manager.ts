import type { ApplicationStore } from "./application-store.js";
import type { Button, OwnerAccess, View } from "./contracts.js";
import { managerButtons, type ManagerReceipt } from "./manager-buttons.js";
import { sessionButton, type CatalogControls } from "./session-catalog.js";

const labels = {
  "compact-warn": "Сверить сжатие", "compact-release": "Закрыть без повтора",
  bind: "Подключить", check: "Проверить доставку", wait: "Ждать", warn: "Закрыть без повтора",
  release: "Закрыть без повтора", disconnect: "Отключить", reconnect: "Подключить снова",
  "new-ask": "Новая сессия", "new-confirm": "Создать", "new-check": "Проверить создание",
};

export type SessionDecision = keyof typeof labels;
type Creation = { epoch: string; previous: string | null };
type Proof = { creation?: Creation; operation?: string; revision?: number };
export type SessionDecisionReceipt = ManagerReceipt<SessionDecision, Proof>;
type Binding = { id: string; revision: number };
type Pending = { id: string; bindingId: string; generation: number };
type Recovery = { kind: "delivery"; op: Pending & { revision: number } } | { kind: "compact"; op: Pending };

export type SessionManagerState =
  | { kind: "bind"; previous?: Binding; features?: { models: boolean; compact: boolean; files: boolean } }
  | { kind: "reconnect"; binding: Binding }
  | { kind: "review"; recovery: Recovery; confirm?: boolean }
  | { kind: "active"; binding: Binding; disconnect?: boolean;
      recovery?: Recovery | undefined;
      creation?: (Creation & { pending: boolean; preview: boolean; createdCode?: string }) | undefined };

/** The adapter attests to native state. Only the core constructs controls
 * and persists their proofs. Old callbacks retain the same flat receipts. */
export function sessionManager(catalog: CatalogControls, store: Pick<ApplicationStore, "getValue" | "setValue">,
  access: OwnerAccess, now: () => number) {
  const tokens = managerButtons<SessionDecision, Proof>(catalog, labels, store, access, now);

  function view(text: string, state: SessionManagerState, destination: string, revision?: string): View {
    const scope = { destination, ...(revision !== undefined ? { controlRevision: revision } : {}) };
    const bound = (binding: Binding) => ({ ...scope, bindingId: binding.id, generation: binding.revision });
    if (state.kind === "bind") {
      const grant = state.features;
      const extras = [grant?.models && "модели", grant?.files && "файлы", grant?.compact && "сжатие"].filter(Boolean);
      const label = state.previous ? "Возобновить доступ" : !grant ? labels.bind :
        extras.length > 1 ? "Текст, " + extras.join(", ") :
        extras.length ? "Текст и " + extras[0] : "Подключить обычный текст";
      return { text, buttons: [tokens.issue("bind", state.previous ? bound(state.previous) : scope, {}, label)] };
    }
    if (state.kind === "reconnect")
      return { text, buttons: [tokens.issue("reconnect", bound(state.binding), {})] };

    const buttons: Button[] = [];
    const recovery = state.recovery;
    if (recovery) {
      const op = recovery.op;
      if (state.kind === "active" && (op.bindingId !== state.binding.id || op.generation !== state.binding.revision))
        throw Error("Recovery belongs to another session");
      const target = { ...scope, bindingId: op.bindingId, generation: op.generation };
      const proof = { operation: op.id, revision: recovery.kind === "delivery" ? recovery.op.revision : 1 };
      const confirm = state.kind === "review" && state.confirm;
      const actions: SessionDecision[] = recovery.kind === "compact"
        ? [confirm ? "compact-release" : "compact-warn"] : confirm ? ["release"] : ["check", "wait", "warn"];
      for (const action of actions) buttons.push(tokens.issue(action, target, proof));
    }
    if (state.kind === "active") {
      const target = bound(state.binding);
      if (state.creation) {
        const { epoch, previous, pending, preview, createdCode } = state.creation;
        if (createdCode && previous && !pending) {
          // Navigation uses the current catalog, never a second creation receipt.
          buttons.push(sessionButton(catalog, createdCode, "Открыть созданную"));
          text += "\nКарточка созданной сессии — " + catalog.command + " " + createdCode;
        }
        const action = pending ? "new-check" : preview ? "new-confirm" : "new-ask";
        buttons.push(tokens.issue(action, target, { creation: { epoch, previous } }));
      }
      if (state.disconnect) buttons.push(tokens.issue("disconnect", target, {}));
    }
    return { text, ...(buttons.length ? { buttons } : {}) };
  }

  return { view, resolve: tokens.resolve, destination: tokens.destination };
}
