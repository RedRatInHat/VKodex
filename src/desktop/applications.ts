import { assertApplicationKey } from "../bridge/application-schema.js";
import type { ApplicationRegistration } from "../bridge/applications.js";
import type { BridgeStore } from "../bridge/store.js";
import type { PredecessorMaintenanceAdmission } from "./predecessor-maintenance.js";
import type { RuntimeLease } from "./runtime-lease.js";

/** Describing an adapter must not open the client or acquire a subscription. */
export interface DesktopApplication {
  readonly key: string;
  readonly configured: boolean;
  offline(unavailable: boolean): ApplicationRegistration;
  open(warn: (message: string) => void): Promise<ApplicationRegistration>;
}

export async function prepareDesktopApplications(
  definitions: readonly DesktopApplication[],
  context: {
    store: BridgeStore;
    lease: Pick<RuntimeLease, "supportsApplications">;
    startupAdmission: PredecessorMaintenanceAdmission | undefined;
    warn(message: string): void;
  },
): Promise<ApplicationRegistration[]> {
  const { lease, store, startupAdmission } = context;
  if (startupAdmission) return [];
  const warn = (message: string) => {
    try { context.warn(message); } catch { /* Diagnostics cannot stop other clients. */ }
  };
  // Reserve offline commands and old addresses even when the native client is
  // absent. Validate the complete list before any loader acquires resources.
  const keys = new Set<string>();
  const registrations = definitions.map(app => {
    assertApplicationKey(app.key);
    if (keys.has(app.key)) throw Error("Duplicate desktop application");
    keys.add(app.key);
    const offline = app.offline(app.configured);
    if (offline.key !== app.key || offline.storage?.enabled)
      throw Error("Invalid offline application");
    return offline.storage ? offline : { ...offline, storage: { enabled: false, open: () => undefined } };
  });
  for (const [i, app] of definitions.entries()) {
    if (!app.configured) continue;
    if (!lease.supportsApplications) {
      warn(app.key + " disabled. Prepare a compatible runtime data directory first.");
      continue;
    }
    try {
      const opened = await app.open(warn);
      if (opened.key !== app.key) {
        await opened.close?.();
        throw Error("Mismatched application");
      }
      registrations[i] = opened;
    } catch {
      // Errors may contain credentials, paths or titles from the native client.
      warn(app.key + " is unavailable. Check the local connection.");
    }
  }
  try {
    store.initializeApplications(registrations);
    return registrations;
  } catch (error) {
    for (const app of registrations) {
      try { await app.close?.(); } catch { /* Release all other listeners too. */ }
    }
    throw error;
  }
}
