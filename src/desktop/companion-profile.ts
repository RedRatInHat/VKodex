import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";

export interface CompanionProfile {
  readonly protocol: 1;
  readonly client: string;
  readonly home: string;
  readonly port: number;
  readonly token: string;
  readonly threads: readonly string[];
  readonly allowModelSelection?: boolean;
}

export function validateProfile(value: unknown): CompanionProfile {
  const p = value as Partial<CompanionProfile> | null;
  if (
    !p ||
    p.protocol !== 1 ||
    typeof p.home !== "string" ||
    !path.isAbsolute(p.home) ||
    typeof p.client !== "string" ||
    !/^[a-z0-9][a-z0-9 _-]{0,79}$/iu.test(p.client) ||
    p.client.trim() !== p.client ||
    p.client === "vkodex-companion-v1" ||
    typeof p.port !== "number" ||
    !Number.isInteger(p.port) ||
    p.port < 1024 ||
    p.port > 65535 ||
    typeof p.token !== "string" ||
    !/^[a-zA-Z0-9_-]{43}$/u.test(p.token) ||
    (p.allowModelSelection !== undefined && typeof p.allowModelSelection !== "boolean") ||
    !Array.isArray(p.threads) ||
    p.threads.length < 1 ||
    p.threads.length > 64 ||
    p.threads.some((id) => typeof id !== "string" || !/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u.test(id)) ||
    new Set(p.threads).size !== p.threads.length
  )
    throw new Error("Invalid VKodex-Codex v1 profile");
  return p as CompanionProfile;
}

export function readCompanionProfile(file: string): CompanionProfile {
  if (!path.isAbsolute(file)) throw new Error("Use an absolute path for a VKodex-Codex profile");
  try {
    return validateProfile(JSON.parse(readFileSync(file, "utf8").replace(/^\uFEFF/u, "")));
  } catch {
    throw new Error("Cannot read VKodex-Codex v1 profile");
  }
}

/** Launchers share the same public spec. Only the bridge holds the bearer. */
export function companionSpec(profile: CompanionProfile): string {
  const { protocol, client, home, port, threads, token, allowModelSelection } = validateProfile(profile);
  return JSON.stringify({
    protocol, client, home, port, threads,
    tokenSha256: createHash("sha256").update(token).digest("hex"),
    ...(allowModelSelection === true ? { allowModelSelection: true } : {}),
  });
}
