[CmdletBinding()]
param(
  [string]$TaskName = "VKodex",
  [switch]$NoStart
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

$projectRoot = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot "..")).Path
$runtimePath = Join-Path $env:LOCALAPPDATA "VKodex\runtime\VKodex.exe"
$environmentFile = Join-Path $projectRoot ".env"
$entryPoint = Join-Path $projectRoot "dist\src\desktop-main.js"
$supervisor = Join-Path $projectRoot "scripts\run-windows-supervisor.ps1"
$launcherSource = Join-Path $projectRoot "scripts\VKodexSupervisor.cs"
$iconPath = Join-Path $projectRoot "docs\logo.ico"

foreach ($required in @($runtimePath, $environmentFile, $entryPoint, $supervisor, $launcherSource, $iconPath)) {
  if (-not (Test-Path -LiteralPath $required -PathType Leaf)) {
    throw "Required VKodex file is missing: $required"
  }
}

$compiler = @(
  (Join-Path $env:WINDIR "Microsoft.NET\Framework64\v4.0.30319\csc.exe"),
  (Join-Path $env:WINDIR "Microsoft.NET\Framework\v4.0.30319\csc.exe")
) | Where-Object { Test-Path -LiteralPath $_ -PathType Leaf } | Select-Object -First 1
if (-not $compiler) { throw "The Windows .NET Framework C# compiler is unavailable." }
function Get-Sha256Prefix([string]$Path, [int]$Length) {
  $stream = [System.IO.File]::OpenRead($Path)
  $sha256 = [System.Security.Cryptography.SHA256]::Create()
  try {
    return [System.BitConverter]::ToString($sha256.ComputeHash($stream)).Replace("-", "").Substring(0, $Length)
  } finally {
    $sha256.Dispose()
    $stream.Dispose()
  }
}
$launcherVersion = (@($launcherSource, "$PSScriptRoot\VKodexTabs.cs", "$PSScriptRoot\VKodexTabsTray.cs",
  "$PSScriptRoot\build-windows-launcher.ps1", $iconPath) | ForEach-Object { Get-Sha256Prefix $_ 12 }) -join '-'
$launcherPath = Join-Path $env:LOCALAPPDATA "VKodex\runtime\VKodexSupervisor-$launcherVersion.exe"
if (-not (Test-Path -LiteralPath $launcherPath -PathType Leaf)) {
  & (Join-Path $PSScriptRoot 'build-windows-launcher.ps1') -Destination $launcherPath
  if ($LASTEXITCODE -ne 0 -or -not (Test-Path -LiteralPath $launcherPath -PathType Leaf)) {
    throw "VKodexSupervisor.exe could not be built."
  }
}

function Stop-OrphanedBridgeProcesses {
  $snapshot = @(Get-CimInstance Win32_Process -ErrorAction SilentlyContinue)
  $roots = @($snapshot | Where-Object {
    $_.Name -ieq "powershell.exe" -and
    $_.CommandLine -and
    $_.CommandLine.IndexOf($supervisor, [System.StringComparison]::OrdinalIgnoreCase) -ge 0
  })
  if ($roots.Count -eq 0) { return }
  $rootIds = @($roots | ForEach-Object { [int]$_.ProcessId })

  # Stop the restart loop first. Never kill its whole descendant tree: a Codex
  # client opened by the launcher may contain unrelated tasks and browser tabs.
  foreach ($root in $roots) {
    $current = Get-CimInstance Win32_Process -Filter "ProcessId = $($root.ProcessId)" -ErrorAction SilentlyContinue
    if ($current -and $current.CreationDate -eq $root.CreationDate -and $current.ExecutablePath -ieq $root.ExecutablePath) {
      Stop-Process -Id $root.ProcessId -Force -ErrorAction SilentlyContinue
    }
  }
  $runtimes = @($snapshot | Where-Object {
    $rootIds -contains [int]$_.ParentProcessId -and
    $_.ExecutablePath -ieq $runtimePath -and
    $_.CommandLine -and
    $_.CommandLine.IndexOf($entryPoint, [System.StringComparison]::OrdinalIgnoreCase) -ge 0
  })
  foreach ($runtime in $runtimes) {
    # Recheck identity in case a PID was reused after taking the snapshot.
    $current = Get-CimInstance Win32_Process -Filter "ProcessId = $($runtime.ProcessId)" -ErrorAction SilentlyContinue
    if ($current -and $current.CreationDate -eq $runtime.CreationDate -and $current.ExecutablePath -ieq $runtimePath) {
      Stop-Process -Id $runtime.ProcessId -Force -ErrorAction SilentlyContinue
    }
  }
}

$existingTask = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
if ($null -ne $existingTask) {
  Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
  $deadline = (Get-Date).AddSeconds(15)
  do {
    Start-Sleep -Milliseconds 250
    $oldLauncher = Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | Where-Object { $_.Name -like "VKodexSupervisor-*.exe" }
  } while ($oldLauncher -and (Get-Date) -lt $deadline)
  if ($oldLauncher) { throw "The previous VKodex supervisor did not stop." }
}
Stop-OrphanedBridgeProcesses

$identity = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
$arguments = "`"$projectRoot`""
$action = New-ScheduledTaskAction -Execute $launcherPath -Argument $arguments -WorkingDirectory $projectRoot
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $identity
$principal = New-ScheduledTaskPrincipal -UserId $identity -LogonType Interactive -RunLevel Limited
$settings = New-ScheduledTaskSettingsSet `
  -StartWhenAvailable `
  -RestartCount 999 `
  -RestartInterval (New-TimeSpan -Minutes 1) `
  -ExecutionTimeLimit ([TimeSpan]::Zero) `
  -MultipleInstances IgnoreNew `
  -AllowStartIfOnBatteries `
  -DontStopIfGoingOnBatteries

Register-ScheduledTask `
  -TaskName $TaskName `
  -Action $action `
  -Trigger $trigger `
  -Principal $principal `
  -Settings $settings `
  -Description "VKodex bridge: autostart and restart after process failure." `
  -Force | Out-Null

if (-not $NoStart) {
  Start-ScheduledTask -TaskName $TaskName
}

Write-Output "Scheduled task '$TaskName' installed for $identity."
