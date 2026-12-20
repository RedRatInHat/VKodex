import type { HealthCheckResult } from "./contracts.js";

export interface HealthProbe {
  readonly label: string;
  readonly failureName: string;
  readonly current?: () => boolean;
  run(): Promise<readonly HealthCheckResult[]>;
}

/** Materialize public fields inside the probe boundary. Never retain a
 * client's result object, extra properties or getters in a saved report. */
export function publicHealthResult(result: HealthCheckResult, expectedName?: string): HealthCheckResult {
  const { name, state, detail } = result;
  if (typeof name !== "string" || !name.trim() || (expectedName !== undefined && name !== expectedName) ||
      !["ok", "degraded", "failed"].includes(state) || typeof detail !== "string")
    throw Error("Invalid health response");
  return { name, state, detail };
}

export function withTimeout<T>(work: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("health check timeout")), timeoutMs);
    timer.unref();
  });
  return Promise.race([work, timeout]).finally(() => { if (timer) clearTimeout(timer); });
}

/** Individual RPC deadlines belong to the client. A failed or malformed
 * probe cannot discard the other checks or stop notification processing. */
export async function runHealthProbes(probes: readonly HealthProbe[], pending: (labels: string[]) => void) {
  const active = new Set(probes);
  const report = () => pending([...active].map(probe => probe.label));
  report();
  const groups = await Promise.all(probes.map(async probe => {
    try {
      if (probe.current?.() === false) return [];
      return (await probe.run()).map(result => publicHealthResult(result));
    } catch {
      return [{ name: probe.failureName, state: "failed", detail: "Не удалось проверить подключение." } satisfies HealthCheckResult];
    } finally {
      active.delete(probe);
      report();
    }
  }));
  // Keep the lifetime predicate until all probes, including unrelated
  // slower clients, have finished. A revoked success must not clear an alert.
  return groups.map((checks, index) => ({ checks, current: probes[index]!.current }));
}
