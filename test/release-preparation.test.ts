import assert from "node:assert/strict";
import test, { after } from "node:test";
import { execFile as execFileCallback } from "node:child_process";
import { link, mkdir, mkdtemp, readFile, realpath, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import Database from "better-sqlite3";
import { copyReleaseInventory, prepareRelease, type ReleasePreparationOptions } from "../src/desktop/release-preparation.js";
import { validateDeploymentBinding } from "../src/desktop/deployment-binding.js";

const execFile = promisify(execFileCallback);
// GitHub Actions manages RUNNER_TEMP for the job. The Windows service
// session does not reliably support the shell Recycle Bin.
const runnerTemp = process.env.GITHUB_ACTIONS === "true" ? process.env.RUNNER_TEMP : undefined;
const parent = await realpath(runnerTemp || tmpdir());
const root = await mkdtemp(path.join(parent, "vkodex-release-preparation-fixture-"));
const noopBuild = async () => {};
const ownerInputs = ["scripts/prepare-owner-launcher.ps1", "scripts/build-windows-launcher.ps1", "scripts/VKodexOwnerLauncher.cs"];

test("Windows supervisor tabs preserve encrypted checkpoints and never replay uncertain links",
  { skip: process.platform !== "win32" }, async () => {
    const home = await mkdtemp(path.join(root, "tabs-"));
    const chat = "11111111-2222-3333-4444-555555555555";
    const tabId = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
    const other = "55555555-4444-3333-2222-111111111111";
    const settings = new Database(path.join(home, ".codex-global-state.sqlite"));
    const threads = new Database(path.join(home, "state_5.sqlite"));
    try {
      threads.exec("CREATE TABLE threads (id TEXT, title TEXT, archived INT)");
      threads.prepare("INSERT INTO threads VALUES (?,?,0)").run(chat, "Fixture");
      settings.exec("CREATE TABLE settings (scope TEXT, key TEXT, value TEXT)");
      const add = settings.prepare("INSERT INTO settings VALUES (?,?,?)");
      add.run("global", "electron-renderer-content-owner", JSON.stringify("a".repeat(64)));
      const params = { browserConversationId: chat, browserTabId: tabId, restoreUrl: "https://example.org/тест?a=1#top" };
      add.run("atom", "thread-tab-routes-v1:" + chat, JSON.stringify({ version: 1,
        topology: { right: { tabIds: [tabId, other] } }, routes: [
          { tabId, kind: "browser", payloadVersion: 1, params },
          { tabId: other, kind: "browser", payloadVersion: 1, params: { ...params, browserTabId: other, browserConversationId: other } },
        ] }));
    } finally { settings.close(); threads.close(); }
    const exe = path.join(home, "tabs-test.exe");
    const compiler = path.join(process.env.WINDIR!, "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe");
    await execFile(compiler, ["/nologo", "/codepage:65001", "/r:System.Security.dll", "/r:System.Web.Extensions.dll",
      "/out:" + exe, path.resolve("scripts/VKodexTabs.cs"), path.resolve("test/support/windows-browser-tabs.cs")], { windowsHide: true });
    await execFile(exe, [home], { windowsHide: true });
  });

after(async () => {
  if (runnerTemp || process.platform !== "win32") return;
  await execFile("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
    "$ErrorActionPreference='Stop'; $target=[IO.Path]::GetFullPath($env:VKODEX_TEST_RECYCLE_TARGET); $parent=[IO.Path]::GetFullPath($env:VKODEX_TEST_RECYCLE_PARENT).TrimEnd([char]92)+[char]92; if(-not $target.StartsWith($parent,[StringComparison]::OrdinalIgnoreCase) -or [IO.Path]::GetFileName($target) -notlike 'vkodex-release-preparation-fixture-*'){throw 'Unexpected recycle target'}; Add-Type -AssemblyName Microsoft.VisualBasic; [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteDirectory($target,[Microsoft.VisualBasic.FileIO.UIOption]::OnlyErrorDialogs,[Microsoft.VisualBasic.FileIO.RecycleOption]::SendToRecycleBin,[Microsoft.VisualBasic.FileIO.UICancelOption]::ThrowException)"],
  { windowsHide: true, env: { ...process.env, VKODEX_TEST_RECYCLE_TARGET: root, VKODEX_TEST_RECYCLE_PARENT: parent } });
});

async function fixture(name: string, sdkVersion = "0.177.4", externalDependencies = false,
  omitNative = false): Promise<ReleasePreparationOptions> {
  const home = path.join(root, name);
  const source = path.join(home, "source");
  const configurationRoot = path.join(home, "config");
  const dataDirectory = path.join(home, "data");
  const output = path.join(home, "release");
  const stableRuntimePath = path.join(home, "runtime.exe");
  const launcherPath = path.join(home, "launcher.exe");
  const dependenciesRoot = externalDependencies ? path.join(home, "independent-dependencies") : path.join(source, "node_modules");
  await mkdir(source, { recursive: true });
  await mkdir(configurationRoot);
  await mkdir(dataDirectory);
  await writeFile(path.join(configurationRoot, ".env"), "SECRET_FIXTURE_DO_NOT_COPY=yes\n");
  await writeFile(stableRuntimePath, "fixture-runtime");
  await writeFile(launcherPath, "fixture-launcher");
  const nativePackage = `@openai/codex-${process.platform}-${process.arch}`;
  const cpu = process.arch === "arm64" ? "aarch64" : "x86_64";
  const suffix = process.platform === "win32" ? "pc-windows-msvc" : process.platform === "darwin" ? "apple-darwin" : "unknown-linux-musl";
  const nativeRelative = `node_modules/${nativePackage}/vendor/${cpu}-${suffix}/codex/${process.platform === "win32" ? "codex.exe" : "codex"}`;
  const packageFile = { name: "fixture", type: "module", dependencies: { "@openai/codex-sdk": sdkVersion } };
  const lockFile = { lockfileVersion: 3, packages: {
    "": { dependencies: { "@openai/codex-sdk": sdkVersion } },
    "node_modules/@openai/codex-sdk": { version: sdkVersion },
    "node_modules/@openai/codex": { version: sdkVersion },
    [`node_modules/${nativePackage}`]: { version: `${sdkVersion}-${process.platform}-${process.arch}`, optional: true },
  } };
  const content: Record<string, string> = {
    "package.json": JSON.stringify(packageFile), "package-lock.json": JSON.stringify(lockFile),
    "docs/logo.ico": "fixture-logo", "scripts/run-windows-supervisor.ps1": "throw 'fixture'\n",
    "scripts/watch-windows-bridge.ps1": "throw 'fixture'\n", "scripts/VKodexSupervisor.cs": "// fixture\n",
    "scripts/VKodexTabs.cs": "// fixture\n", "scripts/VKodexTabsTray.cs": "// fixture\n",
    "scripts/read-vk-document-token.ps1": "throw 'fixture'\n",
    "scripts/desktop-runtime.ps1": "throw 'fixture'\n",
    "scripts/desktop-profile.ps1": "throw 'fixture'\n",
    "scripts/companion.mjs": "export {}\n",
    "dist/src/desktop-main.js": "throw new Error('fixture must not run')\n",
    "dist/src/codex/native-cli.js": "throw new Error('fixture must not run')\n",
    "dist/src/desktop/deployment-plan-private.js": "export {}\n",
    "dist/src/desktop/deployment-binding.js": "export {}\n",
    "dist/src/desktop/deployment-artifact.js": "export {}\n",
    "dist/src/desktop/runtime.js": "export {}\n",
    "node_modules/@openai/codex-sdk/package.json": JSON.stringify({ name: "@openai/codex-sdk", version: sdkVersion,
      exports: { ".": { import: "./dist/index.js", types: "./dist/index.d.ts" } } }),
    "node_modules/@openai/codex-sdk/dist/index.js": "export {}\n",
    "node_modules/@openai/codex-sdk/dist/index.d.ts": "export {}\n",
    "node_modules/@openai/codex/package.json": JSON.stringify({ name: "@openai/codex", version: sdkVersion }),
    [`node_modules/${nativePackage}/package.json`]: JSON.stringify({ name: nativePackage,
      version: `${sdkVersion}-${process.platform}-${process.arch}` }),
    [nativeRelative]: "fixture-native-cli",
  };
  for (const relative of ownerInputs) content[relative] = await readFile(path.resolve(relative), "utf8");
  for (const [relative, bytes] of Object.entries(content)) {
    if (omitNative && relative.startsWith(`node_modules/${nativePackage}/`)) continue;
    if (relative.startsWith("dist/src/")) {
      const ts = path.join(source, relative.slice("dist/".length, -3) + ".ts");
      await mkdir(path.dirname(ts), { recursive: true });
      await writeFile(ts, bytes);
    }
    const file = relative.startsWith("node_modules/")
      ? path.join(dependenciesRoot, relative.slice("node_modules/".length)) : path.join(source, relative);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, bytes);
  }
  await execFile("git", ["init", source], { windowsHide: true });
  await execFile("git", ["-C", source, "add", "--", "."], { windowsHide: true });
  await execFile("git", ["-C", source, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
    "commit", "-m", "fixture"], { windowsHide: true });
  return { source, configurationRoot, dataDirectory, output, stableRuntimePath, launcherPath,
    dependenciesRoot, mode: "prepare" };
}

test("production guard rejects diagnostic text in the shipped output without printing the payload", async () => {
  const cwd = path.join(root, "build-check");
  const dir = path.join(cwd, "dist", "src", "opencode");
  await mkdir(dir, { recursive: true });
  const check = () => execFile(process.execPath, [path.resolve("scripts/assert-production-build.mjs")], { cwd });
  const file = path.join(dir, "answer.js");
  await writeFile(file, 'export const reply = "OpenCode подключён.";');
  await check();
  for (const text of ["VKOC-P4-OK", "VKOC_IND21_OK", "Пилот OpenCode подключён.", "[DEBUG] internal"]) {
    await writeFile(file, 'export const reply = "' + text + '";');
    await assert.rejects(check(), (error: Error) => error.message.includes("answer.js") && !error.message.includes(text));
  }
  await writeFile(file, "console.debug('private output');");
  await assert.rejects(check(), /answer\.js/u);
  await writeFile(file, 'export const reply = "OpenCode подключён.";');
  await writeFile(file + ".map", JSON.stringify({ sourcesContent: ["VKOC-P4-OK"] }));
  await assert.rejects(check(), /answer\.js\.map/u);
});

test("release preparation validates a pinned, secret-free release and refuses overwrite", async () => {
  const options = await fixture("success");
  const dry = await prepareRelease({ ...options, mode: "dry-run" }, noopBuild);
  assert.equal(dry.status, "ready_to_prepare");
  assert.deepEqual(dry.omittedOptionalPackages, []);
  await assert.rejects(readFile(path.join(options.output, "binding.json")), { code: "ENOENT" });
  const result = await prepareRelease(options, noopBuild);
  assert.equal(result.status, "validated_not_launched");
  const plan = await validateDeploymentBinding(result.bindingPath!, result.bindingSha256!);
  assert.equal(plan.sourceCommit, result.sourceCommit);
  assert.equal(plan.sourceTree, result.sourceTree);
  assert.equal(plan.cwd, options.configurationRoot);
  assert.equal(await readFile(path.join(options.output, "artifact", "scripts", "companion.mjs"), "utf8"), "export {}\n");
  await assert.rejects(readFile(path.join(options.output, "artifact", ".env")), { code: "ENOENT" });
  await assert.rejects(readFile(path.join(options.output, "bootstrap", ".env")), { code: "ENOENT" });
  await assert.rejects(prepareRelease(options, noopBuild), /output already exists/u);
  await writeFile(path.join(options.output, "binding.json"), "tampered", { flag: "a" });
  await assert.rejects(validateDeploymentBinding(result.bindingPath!, result.bindingSha256!), /hash mismatch/u);
});

test("the pinned artifact ships the VS Code launcher build inputs and detects same-size changes", async () => {
  const options = await fixture("owner-launcher");
  const result = await prepareRelease(options, noopBuild);
  const artifact = path.join(options.output, "artifact");
  for (const relative of ownerInputs) {
    assert.deepEqual(await readFile(path.join(artifact, relative)), await readFile(path.join(options.source, relative)));
  }
  const source = path.join(artifact, "scripts", "VKodexOwnerLauncher.cs");
  await writeFile(source, Buffer.alloc((await readFile(source)).length));
  await assert.rejects(validateDeploymentBinding(result.bindingPath!, result.bindingSha256!), /artifact hash mismatch/u);
});

test("release preparation rejects mismatched SDK before creating output", async () => {
  const options = await fixture("sdk-mismatch", "0.159.0");
  await assert.rejects(prepareRelease(options, noopBuild), /production dependency pin unavailable/u);
  await assert.rejects(readFile(path.join(options.output, "binding.json")), { code: "ENOENT" });
});

test("release preparation rejects a hard-linked runtime before creating output", async () => {
  const options = await fixture("linked-input");
  const linked = path.join(path.dirname(options.stableRuntimePath), "runtime-linked.exe");
  await link(options.stableRuntimePath, linked);
  await assert.rejects(prepareRelease(options, noopBuild), /linked or non-regular input/u);
  await assert.rejects(readFile(path.join(options.output, "binding.json")), { code: "ENOENT" });
});

test("release preparation refuses secret-like compiled output before copying it", async () => {
  const options = await fixture("compiled-secret");
  await writeFile(path.join(options.source, "dist", ".env"), "SECRET_FIXTURE_DO_NOT_COPY=yes\n");
  await assert.rejects(prepareRelease(options, noopBuild), /unexpected compiled output/u);
  await assert.rejects(readFile(path.join(options.output, "artifact", "dist", ".env")), { code: "ENOENT" });
});

test("release preparation refuses stale JS left behind by an earlier build", async () => {
  const options = await fixture("stale-output");
  await writeFile(path.join(options.source, "dist", "src", "obsolete.js"), "export {}\n");
  await assert.rejects(prepareRelease(options, noopBuild), /unexpected compiled output/u);
  await assert.rejects(readFile(path.join(options.output, "binding.json")), { code: "ENOENT" });
});

test("release preparation rejects an untracked TypeScript build input", async () => {
  const options = await fixture("untracked-build-input");
  await writeFile(path.join(options.source, "src", "untracked.ts"), "export const surprise = true;\n");
  await assert.rejects(prepareRelease(options, noopBuild), /untracked build input/u);
  await assert.rejects(readFile(path.join(options.output, "binding.json")), { code: "ENOENT" });
});

test("release preparation requires an explicitly canonical dependencies root", async () => {
  const options = await fixture("linked-dependencies-root");
  const alias = path.join(path.dirname(options.source), "linked-node-modules");
  await symlink(options.dependenciesRoot, alias, process.platform === "win32" ? "junction" : "dir");
  await assert.rejects(prepareRelease({ ...options, dependenciesRoot: alias }, noopBuild), /linked or aliased local path/u);
});

test("release preparation uses an external canonical dependency root and checks installed versions", async () => {
  const options = await fixture("external-dependencies", "0.177.4", true);
  const dry = await prepareRelease({ ...options, mode: "dry-run" }, noopBuild);
  assert.equal(dry.status, "ready_to_prepare");
  const sdkPackage = path.join(options.dependenciesRoot, "@openai", "codex-sdk", "package.json");
  const metadata = JSON.parse(await readFile(sdkPackage, "utf8")) as { version: string };
  metadata.version = "0.159.0";
  await writeFile(sdkPackage, JSON.stringify(metadata));
  await assert.rejects(prepareRelease(options, noopBuild), /installed production dependency version differs from lock/u);
});

test("release preparation refuses a missing current-platform native optional package", async () => {
  const options = await fixture("missing-current-native", "0.177.4", true, true);
  await assert.rejects(prepareRelease(options, noopBuild), /current-platform native CLI dependency missing/u);
});

test("exclusive inventory copy preserves an existing target byte-for-byte", async () => {
  const options = await fixture("existing-inventory-target");
  const destination = path.join(path.dirname(options.source), "preexisting-destination");
  await mkdir(destination);
  const target = path.join(destination, "marker.txt");
  await writeFile(target, "original-target");
  await assert.rejects(copyReleaseInventory(new Map([["marker.txt", options.stableRuntimePath]]), destination), { code: "EEXIST" });
  assert.equal(await readFile(target, "utf8"), "original-target");
});
