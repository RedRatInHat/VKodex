// Pinned native runtime. This helper never launches an independent App Server.
import { execFileSync, spawn } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const pin = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).vkodexCodex;
const [action, ...args] = process.argv.slice(2);
const privateDir = path.join(homedir(), ".vkodex-companions");
const win = process.platform === "win32";
const cli = win ? "codex.exe" : "codex";
const base = path.join(homedir(), ".cache", "vkodex-codex", pin.commit);
const output = (cmd, argv, cwd) =>
  execFileSync(cmd, argv, {
    cwd,
    windowsHide: true,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"],
  }).trim();
const run = (cmd, argv, cwd) => execFileSync(cmd, argv, { cwd, windowsHide: true, stdio: "inherit" });
function checkVersion(file) {
  if (output(file, ["--version"]) !== "codex-cli " + pin.version) {
    throw new Error("CLI version mismatch. Update the VKodex-Codex pin and retest this client.");
  }
}

async function install([source]) {
  if (!/^[a-f0-9]{40}$/.test(pin.commit)) throw new Error("Invalid source pin");
  const dir = source ? path.resolve(source) : path.join(base, "src");
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true });
    run("git", ["init", "--quiet"], dir);
    run("git", ["config", "core.longpaths", "true"], dir);
    run("git", ["remote", "add", "origin", pin.repository], dir);
    run("git", ["fetch", "--depth=1", "origin", pin.commit], dir);
    run("git", ["checkout", "--detach", pin.commit], dir);
  }
  if (output("git", ["rev-parse", "HEAD"], dir) !== pin.commit || output("git", ["status", "--porcelain"], dir)) {
    throw new Error("Expected a clean VKodex-Codex checkout at " + pin.commit);
  }
  const cwd = path.join(dir, "codex-rs");
  const target = path.resolve(process.env.CARGO_TARGET_DIR || path.join(base, "target"));
  const build = ["build", "--locked", "--target-dir", target];
  run("cargo", [...build, "-p", "codex-cli", "--bin", "codex"], cwd);
  if (win) {
    run(
      "cargo",
      [
        ...build,
        "-p",
        "codex-windows-sandbox",
        "-p",
        "codex-windows-sandbox-service",
        "-p",
        "codex-code-mode-host",
        "--bin",
        "codex-code-mode-host",
        "--bin",
        "codex-windows-sandbox-service",
        "--bin",
        "codex-windows-sandbox-setup",
        "--bin",
        "codex-command-runner",
      ],
      cwd,
    );
  }
  const file = path.join(target, "debug", cli);
  checkVersion(file);
  console.log(file);
}

async function pair([home, client, ...threads]) {
  const { validateProfile } = await import("../dist/src/desktop/companion.js");
  const { prepareCompanionDirectory } = await import("../dist/src/desktop/diagnostic-private-directory.js");
  if (!home || !path.isAbsolute(home) || !threads.length)
    throw new Error("pair <absolute-home> <client> <thread-id> [...]");
  const server = createServer((socket) => socket.destroy());
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = server.address().port;
  await new Promise((resolve) => server.close(resolve));
  const profile = validateProfile({
    protocol: pin.protocol,
    home: realpathSync.native(home),
    client,
    port,
    threads,
    token: randomBytes(32).toString("base64url"),
  });
  if (!(await prepareCompanionDirectory(privateDir))) throw new Error("Cannot secure the pairing directory");
  const file = path.join(privateDir, randomUUID() + ".companion.json");
  writeFileSync(file, JSON.stringify(profile) + "\n", { flag: "wx", mode: 0o600 });
  console.log(file);
}

function windowsDesktop(mode, application, binary, port) {
  const shell = path.join(process.env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const script = fileURLToPath(new URL("./desktop-runtime.ps1", import.meta.url));
  const output = execFileSync(
    shell,
    [
      "-NoLogo",
      "-NoProfile",
      "-NonInteractive",
      "-File",
      script,
      "-Mode",
      mode,
      "-Application",
      application,
      "-Binary",
      binary,
      "-Port",
      String(port),
    ],
    { encoding: "utf8", windowsHide: true, timeout: mode === "verify" ? 90000 : 15000 },
  );
  const { status, entry } = JSON.parse(output);
  if (
    mode === "preflight" &&
    status === "ready" &&
    typeof entry === "string" &&
    path.isAbsolute(entry) &&
    path.basename(entry) === "chatgpt-desktop.exe"
  )
    return entry;
  if (mode === "verify" && status === "verified") return;
  const errors = {
    elevated: "Use a normal, non-administrator PowerShell to keep the Desktop launch environment.",
    running: "Desktop is already running. Save work and fully quit it before launching with VKodex-Codex.",
    "port-busy": "The paired port is busy. No client was launched.",
    "alias-missing": "The Windows chatgpt-desktop.exe execution alias is unavailable. No client was launched.",
    "wrong-app": "Use the installed OpenAI.Codex package path. No client was launched.",
    "multiple-desktops": "Multiple Desktop instances detected. Save your work and quit them before retrying.",
    "profile-unknown": "Cannot confirm the Desktop browser profile. Keep VKodex disconnected.",
    "profile-mismatch": "Desktop opened a separate browser profile. Quit it and reopen ChatGPT from Start.",
    bundled: "Desktop selected its bundled CLI. No probe or message was sent.",
    timeout: "The VKodex-Codex listener did not start. No probe or message was sent.",
  };
  throw new Error(errors[status] || "Could not verify the Desktop package or the selected App Server.");
}

async function launch([file, binary, application, ...argv], checkOnly = false) {
  const { readCompanionProfile } = await import("../dist/src/desktop/companion.js");
  if (![file, binary, application].every((p) => p && path.isAbsolute(p))) {
    throw new Error("launch <absolute-profile> <absolute-fork-cli> <absolute-application> [args...]");
  }
  const { token, protocol, client, home, port, threads } = readCompanionProfile(file);
  if (protocol !== pin.protocol) throw new Error("Unsupported pairing protocol");
  const desktop = client === "Codex Desktop";
  if (desktop || ["chatgpt.exe", "chatgpt-desktop.exe"].includes(path.basename(application).toLowerCase())) {
    if (client !== "Codex Desktop") throw new Error("Unexpected Desktop client name");
    if (argv.length || process.env.CODEX_ELECTRON_USER_DATA_PATH) {
      throw new Error("Desktop pairing requires the normal UI profile without extra launch arguments.");
    }
  }
  // For Windows Desktop the path is only used to identify the package and bundled CLI.
  // Launching ChatGPT.exe directly can open an entirely different browser profile.
  const entry = desktop && win ? windowsDesktop("preflight", application, binary, port) : application;
  checkVersion(binary);
  if (client === "Codex Desktop" && win) {
    checkVersion(path.join(path.dirname(application), "resources", cli));
  }
  if (checkOnly) {
    console.log("Pairing and CLI versions checked. No application started.");
    return;
  }
  const spec = {
    protocol,
    client,
    home,
    port,
    threads,
    tokenSha256: createHash("sha256").update(token).digest("hex"),
  };
  const env = {
    ...process.env,
    CODEX_HOME: home,
    CODEX_CLI_PATH: binary,
    VKODEX_COMPANION_SPEC: JSON.stringify(spec),
  };
  for (const key of Object.keys(env)) if (/^(VK_|VKODEX_COMPANION_FILES$)/i.test(key)) delete env[key];
  // Keep the registered package entry point, but give Electron the application
  // name used by a normal launch. Verify the resulting profile separately.
  const child = spawn(entry, argv, {
    detached: true,
    stdio: "ignore",
    env,
    ...(desktop && win ? { argv0: path.resolve(application) } : {}),
  });
  await once(child, "spawn");
  child.unref();
  if (desktop && win) {
    console.log("Waiting for the packaged Desktop and the paired App Server...");
    windowsDesktop("verify", application, binary, port);
    console.log("Verified the Desktop profile, VKodex-Codex listener and executable. Open the selected chat in this window for desktop:probe.");
  } else {
    console.log("Started client process", child.pid, "Run desktop:probe after opening the selected chat.");
  }
}

try {
  if (action === "install") await install(args);
  else if (action === "pair") await pair(args);
  else if (action === "launch") await launch(args);
  else if (action === "check") await launch(args, true);
  else throw new Error("Expected install, pair, check or launch");
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
