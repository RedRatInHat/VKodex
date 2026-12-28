// Pinned native runtime. This helper never launches an independent App Server.
import { execFileSync, spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { copyFileSync, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const pin = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).vkodexCodex;
const [action, ...args] = process.argv.slice(2);
const privateDir = path.join(homedir(), ".vkodex-companions");
const win = process.platform === "win32";
const cli = win ? "codex.exe" : "codex";
const helpers = win
  ? ["codex-code-mode-host", "codex-windows-sandbox-service", "codex-windows-sandbox-setup", "codex-command-runner"]
  : [];
const output = (cmd, argv, cwd) =>
  execFileSync(cmd, argv, {
    cwd,
    windowsHide: true,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"],
  }).trim();
const run = (cmd, argv, cwd) => execFileSync(cmd, argv, { cwd, windowsHide: true, stdio: "inherit" });
const versionPattern = /^\d+\.\d+\.\d+(?:-alpha\.\d+(?:\.\d+)?)?$/u;
function cliVersion(file) {
  const prefix = "codex-cli ";
  const line = output(file, ["--version"]);
  const version = line.slice(prefix.length);
  if (!line.startsWith(prefix) || !versionPattern.test(version)) throw new Error("Unrecognized Codex CLI version.");
  return version;
}

function releaseFor(version) {
  const releases = [pin, ...pin.additionalReleases].filter((r) => r.version === version);
  if (releases.length !== 1 || !/^[a-f0-9]{40}$/.test(releases[0].commit)) {
    throw new Error("No unique VKodex-Codex pin for CLI " + version + ". Update VKodex before launching.");
  }
  const { commit, ref } = releases[0];
  const base = path.join(homedir(), ".cache", "vkodex-codex", commit);
  return { version, commit, ref, base, binary: path.join(base, "bin", cli) };
}

function selectRelease(args) {
  if (args[0] === "--version") {
    const version = args[1];
    if (!versionPattern.test(version)) throw new Error("Expected --version X.Y.Z or X.Y.Z-alpha.N[.N]");
    args.splice(0, 2);
    return releaseFor(version);
  }
  const bundled = win && windowsDesktop("bundled");
  return releaseFor(bundled ? cliVersion(bundled) : pin.version);
}

async function install({ commit, base, binary, version }, [source, ...extra]) {
  if (extra.length || source?.startsWith("--")) throw new Error("Expected install [--version X.Y.Z] [checkout]");
  const dir = source ? path.resolve(source) : path.join(base, "src");
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true });
    run("git", ["init", "--quiet"], dir);
    run("git", ["config", "core.longpaths", "true"], dir);
    run("git", ["remote", "add", "origin", pin.repository], dir);
    run("git", ["fetch", "--depth=1", "origin", commit], dir);
    run("git", ["checkout", "--detach", commit], dir);
  }
  if (output("git", ["rev-parse", "HEAD"], dir) !== commit || output("git", ["status", "--porcelain"], dir)) {
    throw new Error("Expected a clean VKodex-Codex checkout at " + commit);
  }
  const cwd = path.join(dir, "codex-rs");
  const target = path.resolve(process.env.CARGO_TARGET_DIR || path.join(base, "target"));
  // With debug assertions, a late tool result after compaction panics in
  // codex-core instead of being filtered from the next model request.
  const build = [
    "build", "--locked", "--release",
    "--config", "profile.release.debug-assertions=false",
    "--target-dir", target,
    "-p", "codex-cli", "--bin", "codex",
  ];
  if (win) {
    build.push(
      "-p", "codex-windows-sandbox",
      "-p", "codex-windows-sandbox-service",
      "-p", "codex-code-mode-host",
      ...helpers.flatMap((name) => ["--bin", name]),
    );
  }
  run("cargo", build, cwd);
  // A shared Cargo target can be rebuilt for another client's CLI. Keep each
  // installed executable and its Windows helpers in the matching revision.
  const built = path.join(target, "release");
  if (cliVersion(path.join(built, cli)) !== version) throw new Error("Unexpected build version.");
  const dest = path.dirname(binary);
  mkdirSync(dest, { recursive: true });
  for (const name of [...helpers.map((name) => name + ".exe"), cli]) {
    copyFileSync(path.join(built, name), path.join(dest, name));
  }
  console.log(binary);
}

async function pair([home, client, ...threads]) {
  const { validateProfile } = await import("../dist/src/desktop/companion-profile.js");
  const options = new Set();
  while (["--allow-model-selection", "--allow-goal-resume", "--allow-last-text-edit"].includes(threads[0])) {
    const flag = threads.shift();
    if (options.has(flag)) throw new Error("Duplicate pairing option");
    options.add(flag);
  }
  const allowModelSelection = options.has("--allow-model-selection");
  const allowGoalResume = options.has("--allow-goal-resume");
  const allowLastTextEdit = options.has("--allow-last-text-edit");
  const { prepareCompanionDirectory } = await import("../dist/src/desktop/diagnostic-private-directory.js");
  if (!home || !path.isAbsolute(home) || !threads.length)
    throw new Error("pair <absolute-home> <client> [--allow-model-selection] <thread-id> [...] or [--allow-goal-resume] [--allow-last-text-edit] [--control-chat <thread-id> <peer-id>] --bound-chats <absolute-vkodex.sqlite> [--fixed-threads <thread-id> ...]");
  let control;
  if (threads[0] === "--control-chat") {
    if (!(allowLastTextEdit || allowGoalResume) || !/^[1-9][0-9]{9}$/u.test(threads[2] ?? ""))
      throw new Error("Expected an explicit control permission, thread ID and VK peer ID");
    control = { threadId: threads[1], peerId: Number(threads[2]) };
    threads = threads.slice(3);
  }
  if ((allowLastTextEdit || allowGoalResume) && threads[0] !== "--bound-chats")
    throw new Error("Last-message edits and goal resumption require --bound-chats");
  let bindingSource;
  if (threads[0] === "--bound-chats") {
    const fixed = control && threads[2] === "--fixed-threads" && threads.length > 3;
    if ((!fixed && threads.length !== 2) || !threads[1] || !path.isAbsolute(threads[1]))
      throw new Error("Expected the absolute path of the bridge database and optional fixed threads for a control chat");
    const bindings = await import("../dist/src/desktop/companion-bindings.js");
    const root = realpathSync.native(home);
    bindingSource = control
      ? bindings.controlBindingSource(threads[1], root, control.threadId, control.peerId)
      : bindings.bindingSource(threads[1], root);
    threads = fixed ? threads.slice(3) : [];
  }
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
    ...(bindingSource ? { bindingSource } : {}),
    ...(allowModelSelection ? { allowModelSelection } : {}),
    ...(allowGoalResume ? { allowGoalResume } : {}),
    ...(allowLastTextEdit ? { allowLastTextEdit } : {}),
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
      ...(mode === "bundled" ? [] : ["-Application", application, "-Binary", binary, "-Port", String(port)]),
    ],
    { encoding: "utf8", windowsHide: true, timeout: mode === "verify" ? 90000 : 15000 },
  );
  const { status, entry } = JSON.parse(output);
  if (mode === "bundled") {
    if (status === "package-missing") return undefined;
    if (status === "bundled-cli" && path.isAbsolute(entry) && path.basename(entry) === cli) return entry;
    throw new Error("Cannot identify the Desktop CLI.");
  }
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
  const { readCompanionProfile, companionSpec } = await import("../dist/src/desktop/companion-profile.js");
  if (![file, binary, application].every((p) => p && path.isAbsolute(p))) {
    throw new Error("launch <absolute-profile> <absolute-fork-cli> <absolute-application> [args...]");
  }
  const profile = readCompanionProfile(file);
  const { protocol, client, home, port } = profile;
  if (protocol !== pin.protocol) throw new Error("Unsupported pairing protocol");
  const desktop = client === "Codex Desktop";
  if (desktop || ["chatgpt.exe", "chatgpt-desktop.exe"].includes(path.basename(application).toLowerCase())) {
    if (client !== "Codex Desktop") throw new Error("Unexpected Desktop client name");
    if (argv.length || process.env.CODEX_ELECTRON_USER_DATA_PATH) {
      throw new Error("Desktop pairing requires the normal UI profile without extra launch arguments.");
    }
  }
  if (client === "VS Code") throw new Error("Use prepare-owner-launcher.ps1 -CompanionProfile for VS Code.");
  // For Windows Desktop the path is only used to identify the package and bundled CLI.
  // Launching ChatGPT.exe directly can open an entirely different browser profile.
  const entry = desktop && win ? windowsDesktop("preflight", application, binary, port) : application;
  const version = cliVersion(binary);
  releaseFor(version);
  if (client === "Codex Desktop" && win) {
    const bundled = cliVersion(path.join(path.dirname(application), "resources", cli));
    if (version !== bundled) {
      throw new Error("Desktop CLI " + bundled + " does not match fork " + version + ". Run npm run companion:install.");
    }
  }
  if (checkOnly) {
    console.log("Pairing and CLI versions checked. No application started.");
    return;
  }
  const env = {
    ...process.env,
    CODEX_HOME: home,
    CODEX_CLI_PATH: binary,
    VKODEX_COMPANION_SPEC: companionSpec(profile),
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
  if (action === "resolve") {
    const release = selectRelease(args);
    if (args.length) throw new Error("Expected resolve [--version X.Y.Z]");
    console.log(JSON.stringify(release));
  } else if (action === "install") {
    const release = selectRelease(args);
    await install(release, args);
  } else if (action === "pair") await pair(args);
  else if (action === "launch") await launch(args);
  else if (action === "check") await launch(args, true);
  else throw new Error("Expected resolve, install, pair, check or launch");
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
