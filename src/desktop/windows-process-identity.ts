import { execFile, spawnSync } from 'node:child_process';
import path from 'node:path';
import { powerShellEnvironment } from './windows-powershell-environment.js';
import type { ProcessIdentity } from '../codex/managed-worker-registry.js';

/** Read-only birth identity. Absence differs from an inaccessible/failed query.
 * A later termination must still bind its action to the same OS process handle. */
function processIdentityQuery(pid: number): { executable: string; script: string; modulePath: string } {
  if (!Number.isSafeInteger(pid) || pid <= 0 || pid > 2_147_483_647)
    throw new TypeError('Invalid process ID');
  if (process.platform !== 'win32' || !process.env.SystemRoot || !path.win32.isAbsolute(process.env.SystemRoot))
    throw new Error('Windows process identity unavailable');
  const directory = path.win32.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0');
  // Avoid command discovery in the isolated relay. Only the PID lookup may
  // report absence. Failure reading StartTime is an unknown identity.
  const script = "$ErrorActionPreference='Stop';" +
    `try{$p=[Diagnostics.Process]::GetProcessById(${pid})}` +
    "catch [ArgumentException]{[Console]::Out.Write('ABSENT');exit 0}catch{exit 2};" +
    "try{[Console]::Out.Write($p.StartTime.ToUniversalTime().Ticks.ToString([Globalization.CultureInfo]::InvariantCulture))}" +
    "catch{exit 2}finally{$p.Dispose()}";
  return { executable: path.win32.join(directory, 'powershell.exe'), script,
    modulePath: path.win32.join(directory, 'Modules') };
}

function parsedIdentity(pid: number, stdout: string | undefined, stderr: string | undefined): ProcessIdentity | null {
  const value = stdout?.trim();
  if (stderr?.trim() || (value !== 'ABSENT' && !/^[1-9]\d{0,23}$/u.test(value ?? '')))
    throw new Error('Windows process identity unavailable');
  return value === 'ABSENT' ? null : Object.freeze({ pid, birthTicks: value! });
}

export function readWindowsProcessIdentity(pid: number, timeoutMs = 10_000): ProcessIdentity | null {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > 10_000)
    throw new TypeError('Invalid process identity timeout');
  const query = processIdentityQuery(pid);
  const result = spawnSync(query.executable,
    ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', query.script], {
      encoding: 'utf8', windowsHide: true, timeout: timeoutMs, maxBuffer: 4096,
      env: powerShellEnvironment(query.modulePath),
    });
  if (result.error || result.status !== 0)
    throw new Error('Windows process identity unavailable');
  return parsedIdentity(pid, result.stdout, result.stderr);
}

/** The background reconciler must not block bridge ticks while PowerShell
 * checks a process birth identity. It uses the same read-only query and bound. */
export async function readWindowsProcessIdentityAsync(pid: number): Promise<ProcessIdentity | null> {
  const result = await runQuery(processIdentityQuery(pid));
  return parsedIdentity(pid, result.stdout, result.stderr);
}

function runQuery(query: ReturnType<typeof processIdentityQuery>) {
  return new Promise<{ stdout: string; stderr: string }>((resolve, reject) => {
    execFile(query.executable, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', query.script], {
      encoding: 'utf8', windowsHide: true, timeout: 10_000, maxBuffer: 4096,
      env: powerShellEnvironment(query.modulePath),
    }, (error, stdout, stderr) => {
      if (error) reject(new Error('Windows process identity unavailable'));
      else resolve({ stdout, stderr });
    });
  });
}

/** Read just the supplied host and its actual parent. Reject a recycled PID
 * or a parent which started after its child. Never request command lines. */
export async function readWindowsProcessPair(pid: number) {
  const query = processIdentityQuery(pid);
  query.script = "$ErrorActionPreference='Stop';[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false);" +
    `$h=[Diagnostics.Process]::GetProcessById(${pid});$null=$h.Handle;` +
    `$pp=([wmi]"Win32_Process.Handle='${pid}'").ParentProcessId;` +
    "$a=[Diagnostics.Process]::GetProcessById($pp);$null=$a.Handle;" +
    "if($h.Id -eq $a.Id -or $h.StartTime -lt $a.StartTime){exit 2};" +
    "foreach($p in @($h,$a)){[Console]::WriteLine($p.Id);" +
    "[Console]::WriteLine($p.StartTime.ToUniversalTime().Ticks);[Console]::WriteLine($p.MainModule.FileName)};" +
    "if($a.HasExited -or $h.HasExited){exit 2}";
  const { stdout, stderr } = await runQuery(query);
  const fields = stdout.trimEnd().split(/\r?\n/u);
  if (stderr.trim() || fields.length !== 6 || fields[0] !== String(pid))
    throw Error('Windows process pair unavailable');
  function member(index: number) {
    const id = fields[index]!, image = fields[index + 2]!;
    const identity = parsedIdentity(Number(id), fields[index + 1], '');
    if (!identity || !/^[1-9]\d{0,9}$/u.test(id) || !path.win32.isAbsolute(image))
      throw Error('Windows process pair unavailable');
    return { ...identity, image };
  }
  return { host: member(0), app: member(3) };
}
