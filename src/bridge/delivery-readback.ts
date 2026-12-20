import type { BridgeInput, Delivery, HealthCheckResult, OwnerAccess } from "./contracts.js";
import { standaloneManagerInput } from "./manager-buttons.js";
import type { BridgeStore } from "./store.js";

interface DeniedReceipt { readonly delivery: Delivery; readonly nonce: string }

/** Recovery only allows another read of the original VK message. */
export function readbackCode(command: string, text: string) {
  const value = text.trim();
  const prefix = command + " verify ";
  if (!value.startsWith(prefix)) return;
  const code = value.slice(prefix.length);
  return /^[a-f0-9]{16}$/u.test(code) ? code : undefined;
}

export function readbackNotice(command: string, entry?: DeniedReceipt) {
  if (!entry) return "";
  const where = entry.delivery.peerId > 2_000_000_000 ? "в беседе " + entry.delivery.peerId : "в личном менеджере";
  return "VK запретил сверку доставки " + where + " (код 15). Повторной отправки не будет. " +
    "После восстановления доступа проверь квитанцию командой\n" +
    command + " verify " + entry.nonce + "\n\n";
}

export function readbackHealth(command: string, denied: number, current: HealthCheckResult): HealthCheckResult {
  if (!denied) return current;
  return { ...current, state: current.state === "failed" ? "failed" : "degraded",
    detail: "VK запретил сверку доставки (код 15). Остановлено проверок — " + denied +
      ". После восстановления доступа открой " + command + " в личном менеджере. " + current.detail };
}

/** The caller resolves the delivery in its current scope under the same transaction. */
export function permitReadback(store: BridgeStore, access: OwnerAccess, input: BridgeInput, command: string, entry: DeniedReceipt) {
  const id = JSON.stringify([input.peerId, input.eventId]);
  const receipt = store.inputReceipt(id);
  if (store.inputState(id) !== "processing" || receipt?.provider !== "unbound" ||
      receipt.senderId !== access.ownerId || receipt.peerId !== access.ownerId) return false;
  const request = store.originalInput(input);
  const position = Number(/^message:(\d+)$/u.exec(request.eventId)?.[1]);
  if (request.peerId !== access.ownerId || request.senderId !== access.ownerId || !store.currentInput(request) ||
      !Number.isSafeInteger(position) || position < 1 || request.action !== undefined || !standaloneManagerInput(request) ||
      readbackCode(command, request.text) !== entry.nonce) return false;
  const denial = store.readbackDenial(entry.delivery, access);
  if (!denial || denial.nonce !== entry.nonce) return false;
  store.setValue(denial.key, null);
  return true;
}

export function nativeDenials(store: BridgeStore, access: OwnerAccess): DeniedReceipt[] {
  const result: DeniedReceipt[] = [];
  for (const delivery of store.pendingDeliveries("unconfirmed")) {
    if (store.deliveryProvider(delivery.key) !== undefined || store.presentationSuppressed(delivery)) continue;
    const nonce = store.readbackDenial(delivery, access)?.nonce;
    if (!nonce) continue;
    const binding = delivery.bindingId ? store.getBinding(delivery.bindingId) : store.byPeer(delivery.peerId);
    if (delivery.peerId === access.ownerId ? delivery.bindingId !== null :
        !binding?.attached || binding.peerId !== delivery.peerId) continue;
    result.push({ delivery, nonce });
  }
  return result;
}

export function resumeNativeReadback(store: BridgeStore, access: OwnerAccess, input: BridgeInput, nonce: string) {
  return store.atomic(() => {
    const matches = nativeDenials(store, access).filter(entry => entry.nonce === nonce);
    return matches.length === 1 && permitReadback(store, access, input, "/health", matches[0]!);
  });
}
