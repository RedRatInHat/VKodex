import { execFileSync, spawn } from "node:child_process";
import { realpathSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { serveOwnerChannel } from "./owner-channel.js";
import { OwnerTransport, type OwnerReceiptTrace } from "./owner-transport.js";
import { comparablePath } from "./paths.js";
import { companionSpec, readCompanionProfile } from "./companion-profile.js";

interface LauncherConfig {
  version: 1; codexHome: string; nativeExecutable: string; extensionRegistry?: string; receiptDiagnostics?: boolean;
  companion?: { profile: string; releases: readonly { version: string; binary: string }[] };
}
interface ReceiptOutput {
  readonly writableLength: number;
  write(line: string, callback?: (error?: Error | null) => void): boolean;
  on(event: "error", listener: (error: Error) => void): unknown;
}

/** Opt-in metadata on stderr only; never wait for logging on the protocol path. */
export function createOwnerReceiptTraceSink(enabled = false,
  output: ReceiptOutput = process.stderr,
): ((event: Readonly<OwnerReceiptTrace>) => void) | undefined {
  if (!enabled) return undefined;
  let dropped = 0, bytes = 0, disabled = false;
  // Writable failures are asynchronous too; a callback alone does not consume
  // its error event. Losing diagnostics must not terminate the native launcher.
  try { output.on("error", () => { disabled = true; }); } catch { return undefined; }
  const processStartedAt = new Date(Date.now() - process.uptime() * 1000).toISOString();
  return event => {
    try {
      if (disabled) return;
      if (output.writableLength >= 256 * 1024 || bytes >= 8 * 1024 * 1024) { dropped++; return; }
      const line = `VKodex receipt trace ${JSON.stringify({ ...event, pid: process.pid, processStartedAt,
        sinkDroppedEvents: dropped })}\n`;
      const size = Buffer.byteLength(line);
      if (bytes + size > 8 * 1024 * 1024) { dropped++; return; }
      output.write(line, error => { if (error) { disabled = true; dropped++; } });
      bytes += size;
    } catch { dropped++; }
  };
}

/** Resolve the installed extension, not whichever stale version sorts last on disk. */
export async function resolveOwnerExecutable(config: Pick<LauncherConfig, "nativeExecutable" | "extensionRegistry">): Promise<string> {
  if (!config.extensionRegistry) return config.nativeExecutable;
  if (!path.isAbsolute(config.extensionRegistry)) throw new Error("Invalid extension registry path.");
  const entries: unknown = JSON.parse(await readFile(config.extensionRegistry, "utf8"));
  if (!Array.isArray(entries)) throw new Error("Invalid extension registry.");
  const matches = entries.filter(entry => entry?.identifier?.id === "openai.chatgpt");
  if (matches.length !== 1) throw new Error("Expected exactly one installed Codex extension.");
  const entry = matches[0];
  const location = entry.relativeLocation;
  if (typeof location !== "string" || !/^openai\.chatgpt-[a-z0-9.-]+$/iu.test(location)) throw new Error("Invalid Codex extension location.");
  const directory = path.join(path.dirname(config.extensionRegistry), location);
  const manifest = JSON.parse(await readFile(path.join(directory, "package.json"), "utf8"));
  if (manifest.publisher !== "openai" || manifest.name !== "chatgpt" || manifest.version !== entry.version) throw new Error("Codex extension identity mismatch.");
  // Keep the platform-specific suffix selected at installation, not a different binary.
  const executable = path.join(directory, "bin", path.basename(path.dirname(config.nativeExecutable)), path.basename(config.nativeExecutable));
  if (!(await stat(executable)).isFile()) throw new Error("Codex executable is not a file.");
  return executable;
}

export function ownerEnvironment(source: NodeJS.ProcessEnv, home: string): NodeJS.ProcessEnv {
  // This process is launched by the IDE, not by a bridge worker. Preserve its
  // LSP/MCP, proxy and authentication environment; remove only VK bridge values.
  return { ...Object.fromEntries(Object.entries(source).filter(([key]) => !/^VK_/iu.test(key) && !/^VKODEX_/iu.test(key) && key !== "BOT_DATA_DIR")), CODEX_HOME: home };
}

export function parseCodexCliVersion(result: string): string {
  // An IDE may ship a patch of an alpha. Never pair it with the base alpha or a stable release.
  const version = /^codex-cli (\d+\.\d+\.\d+(?:-alpha\.\d+(?:\.\d+)?)?)$/u.exec(result.trim())?.[1];
  if (!version) throw new Error("Unknown Codex version.");
  return version;
}

function cliVersion(binary: string): string {
  const result = execFileSync(binary, ["--version"], {
    windowsHide: true, encoding: "utf8", timeout: 5000, maxBuffer: 4096, stdio: ["ignore", "pipe", "ignore"],
  });
  return parseCodexCliVersion(result);
}

/** Pair only the primary stdio server. Keep ordinary extension commands native.
 * A new IDE version must still start even if its companion is not installed yet. */
export function resolveOwnerServer(
  native: string, home: string, companion: LauncherConfig["companion"], version = cliVersion,
): { executable: string; spec?: string } {
  if (!companion) return { executable: native };
  const profile = readCompanionProfile(companion.profile);
  if (profile.client !== "VS Code" || comparablePath(realpathSync.native(profile.home)) !== comparablePath(realpathSync.native(home)))
    throw new Error("The companion must be paired with this VS Code profile.");
  const required = version(native);
  const matches = companion.releases.filter(r => r.version === required);
  const binary = matches[0]?.binary;
  if (matches.length !== 1 || !binary || !path.isAbsolute(binary) || version(binary) !== required)
    throw new Error("Missing or incorrect VKodex-Codex version for the installed extension.");
  return { executable: binary, spec: companionSpec(profile) };
}

export async function runOwnerLauncher(configFile: string, args: readonly string[]): Promise<number> {
  const value: unknown = JSON.parse(await readFile(configFile, "utf8"));
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid launcher configuration.");
  const config = value as LauncherConfig;
  if (config.version !== 1 || ![config.codexHome, config.nativeExecutable].every(p => typeof p === "string" && path.isAbsolute(p) && !/[\x00-\x1f]/u.test(p))) throw new Error("Invalid launcher paths.");
  if (config.receiptDiagnostics !== undefined && typeof config.receiptDiagnostics !== "boolean") throw new Error("Invalid receipt diagnostics flag.");
  const serverIndex = args.indexOf("app-server");
  const hasSubcommand = args.slice(serverIndex + 1).some(arg => ["daemon", "proxy", "generate-ts", "generate-json-schema", "help"].includes(arg));
  const adapt = serverIndex >= 0 && !hasSubcommand && !args.some(arg => ["--help", "-h", "--version", "--listen"].includes(arg) || arg.startsWith("--listen="));
  const native = await resolveOwnerExecutable(config);
  const env = ownerEnvironment(process.env, config.codexHome);
  let executable = native;
  if (adapt && config.companion) {
    try {
      const server = resolveOwnerServer(native, config.codexHome, config.companion);
      if (server.spec) {
        executable = server.executable;
        env.VKODEX_COMPANION_SPEC = server.spec;
      }
    } catch {
      process.stderr.write("VKodex-Codex disabled. Check the VS Code pairing and install the matching companion version. Using the extension CLI.\n");
    }
  }
  const child = spawn(executable, [...args], {
    windowsHide: true,
    stdio: adapt ? ["pipe", "pipe", "inherit"] : "inherit",
    env,
  });
  let transport: OwnerTransport | undefined;
  let channel: Awaited<ReturnType<typeof serveOwnerChannel>> | undefined;
  // Unlike metadata writer release, a stdio proxy must drain the final response
  // before exiting; Windows can emit process exit well before pipe close.
  const exited = new Promise<number>((resolve, reject) => { child.once("error", reject); child.once("close", code => resolve(code ?? 1)); });
  // Attach the rejection handler immediately; spawn failure can race registry creation.
  void exited.catch(() => {});
  try {
    if (adapt && child.stdin && child.stdout) {
      transport = new OwnerTransport(child.stdin, child.stdout, process.stdin, process.stdout, 30_000,
        createOwnerReceiptTraceSink(config.receiptDiagnostics));
      try { channel = await serveOwnerChannel(config.codexHome, transport); }
      catch { process.stderr.write("VKodex owner channel unavailable; native client transport remains connected.\n"); }
    }
    return await exited;
  } finally {
    transport?.close();
    await channel?.close().catch(() => {});
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  void runOwnerLauncher(process.argv[2] ?? "", process.argv.slice(3)).then(code => {
    // The parent can keep stdin open after native exit. No owner remains to serve it.
    process.exit(code);
  }, () => {
    process.stderr.write("VKodex owner launcher failed. Check its local configuration and native executable.\n");
    process.exit(1);
  });
}
