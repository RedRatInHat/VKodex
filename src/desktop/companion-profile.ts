import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { comparablePath } from "./paths.js";

export interface CompanionBindingSource {
  readonly database: string;
  readonly sourceId: string;
  readonly identity: string;
  readonly primaryHome: string;
  /** Optional local restriction for goal and edit operations, including readback. */
  readonly control?: { readonly threadId: string; readonly bindingId: string; readonly peerId: number };
}

function validBindingSource(
  source: CompanionBindingSource, home: string, threads: readonly string[], controlsEnabled: boolean,
): boolean {
  if (!source || typeof source !== "object"
    || typeof source.database !== "string" || !path.isAbsolute(source.database)
    || path.basename(source.database) !== "vkodex.sqlite" || typeof source.sourceId !== "string"
    || typeof source.primaryHome !== "string" || !/^[a-f0-9]{64}$/u.test(source.primaryHome)
    || typeof source.identity !== "string" || !/^[a-f0-9]{64}$/u.test(source.identity)) return false;
  const digest = createHash("sha256").update(comparablePath(home)).digest("hex");
  if (source.sourceId !== (digest === source.primaryHome ? "" : digest.slice(0, 24))) return false;
  if (!Object.hasOwn(source, "control")) return Object.keys(source).length === 4 && threads.length === 0;
  const target = source.control;
  return controlsEnabled && Object.keys(source).length === 5 && !!target && typeof target === "object"
    && Object.keys(target).length === 3 && validThreadId(target.threadId) && validThreadId(target.bindingId)
    && Number.isSafeInteger(target.peerId) && target.peerId > 2_000_000_000 && target.peerId <= 2_147_483_647
    && (!threads.length || threads.includes(target.threadId));
}

export interface CompanionProfile {
  readonly protocol: 1;
  readonly client: string;
  readonly home: string;
  readonly port: number;
  readonly token: string;
  readonly threads: readonly string[];
  readonly bindingSource?: CompanionBindingSource;
  readonly allowModelSelection?: boolean;
  readonly allowGoalResume?: boolean;
  readonly allowLastTextEdit?: boolean;
}

export const validThreadId = (id: unknown): id is string =>
  typeof id === "string" && /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u.test(id);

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
    (p.allowGoalResume !== undefined && typeof p.allowGoalResume !== "boolean") ||
    (p.allowGoalResume === true && !p.bindingSource) ||
    (p.allowLastTextEdit !== undefined && typeof p.allowLastTextEdit !== "boolean") ||
    (p.allowLastTextEdit === true && !p.bindingSource) ||
    !Array.isArray(p.threads) ||
    (p.bindingSource === undefined ? p.threads.length < 1
      : !validBindingSource(p.bindingSource, p.home, p.threads, p.allowGoalResume === true || p.allowLastTextEdit === true)) ||
    p.threads.length > 64 ||
    p.threads.some((id) => !validThreadId(id)) ||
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
  const { protocol, client, home, port, threads, token, allowModelSelection, allowGoalResume, allowLastTextEdit, bindingSource } = validateProfile(profile);
  return JSON.stringify({
    protocol, client, home, port, threads,
    tokenSha256: createHash("sha256").update(token).digest("hex"),
    ...(bindingSource ? { bindingSource } : {}),
    ...(allowModelSelection === true ? { allowModelSelection: true } : {}),
    ...(allowGoalResume === true ? { allowGoalResume: true } : {}),
    ...(allowLastTextEdit === true ? { allowLastTextEdit: true } : {}),
  });
}
