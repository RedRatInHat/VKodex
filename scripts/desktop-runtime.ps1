# Read-only package discovery and listener verification for the Windows launcher.
# Starting the raw ChatGPT.exe from WindowsApps can open another browser profile.
[CmdletBinding()]
param(
  [Parameter(Mandatory)][ValidateSet('bundled','inspect','preflight','verify')][string] $Mode,
  [string] $Application,
  [string] $Binary,
  [int] $Port
)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
function Write-Result([string] $status, [string] $entry = '') {
  [Console]::Write((ConvertTo-Json -Compress -InputObject @{status=$status; entry=$entry}))
}
function Test-PairedListener {
  $listeners = [Net.NetworkInformation.IPGlobalProperties]::GetIPGlobalProperties().GetActiveTcpListeners()
  return [bool]($listeners | Where-Object { $_.Port -eq $Port -and $_.Address.Equals([Net.IPAddress]::Loopback) })
}
$package = @(Get-AppxPackage -Name OpenAI.Codex)
if ($package.Count -ne 1) { Write-Result 'package-missing'; exit }
$package = $package[0]
$clientPath = Join-Path $package.InstallLocation 'app\ChatGPT.exe'
if ($Mode -eq 'bundled') {
  Write-Result 'bundled-cli' (Join-Path $package.InstallLocation 'app\resources\codex.exe')
  exit
}
if (!$Application) { Write-Result 'wrong-app'; exit }
if ([IO.Path]::GetFullPath($Application) -ne $clientPath) { Write-Result 'wrong-app'; exit }
$manifest = Get-AppxPackageManifest $package
$client = @($manifest.Package.Applications.Application | Where-Object {
  $_.Id -eq 'App' -and ($_.Executable -replace '/', '\') -eq 'app\ChatGPT.exe'
})
$aliasName = 'chatgpt-desktop.exe'
$aliases = @($client.Extensions.Extension | Where-Object { $_.Category -eq 'windows.appExecutionAlias' } |
  ForEach-Object { $_.AppExecutionAlias.ExecutionAlias.Alias })
if ($aliases -notcontains $aliasName) { Write-Result 'alias-missing'; exit }
$aliasesDir = Join-Path $env:LOCALAPPDATA 'Microsoft\WindowsApps'
$entry = Join-Path (Join-Path $aliasesDir $package.PackageFamilyName) $aliasName
foreach ($candidate in @($entry, (Join-Path $aliasesDir $aliasName))) {
  $item = Get-Item -LiteralPath $candidate -Force -ErrorAction SilentlyContinue
  if (!$item -or !($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
    Write-Result 'alias-missing'; exit
  }
}
if ($Mode -eq 'inspect') { Write-Result 'registered' $entry; exit }
if ($Port -lt 1024 -or $Port -gt 65535) { Write-Result 'bad-port'; exit }
if ($Mode -eq 'preflight') {
  $user = [Security.Principal.WindowsPrincipal]::new([Security.Principal.WindowsIdentity]::GetCurrent())
  if ($user.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    Write-Result 'elevated'; exit
  }
  if (Get-Process -Name ChatGPT -ErrorAction SilentlyContinue) { Write-Result 'running'; exit }
  if (Test-PairedListener) { Write-Result 'port-busy'; exit }
  Write-Result 'ready' $entry
  exit
}
# Do not send the pairing capability to a listener until the expected executable is confirmed.
$deadline = [DateTime]::UtcNow.AddSeconds(35)
while (!(Test-PairedListener)) {
  if ([DateTime]::UtcNow -ge $deadline) {
    $stock = Join-Path $package.InstallLocation 'app\resources\codex.exe'
    $bundledHash = (Get-FileHash -Algorithm SHA256 -LiteralPath $stock).Hash
    $servers = Get-CimInstance Win32_Process -Filter "Name='codex.exe'" | Where-Object {
      $_.CommandLine -match '\bapp-server\b' -and $_.ExecutablePath -and
      (Get-Process -Id $_.ParentProcessId -ErrorAction SilentlyContinue).Path -eq $clientPath
    }
    foreach ($server in $servers) {
      if ((Get-FileHash -Algorithm SHA256 -LiteralPath $server.ExecutablePath).Hash -eq $bundledHash) {
        Write-Result 'bundled'; exit
      }
    }
    Write-Result 'timeout'; exit
  }
  Start-Sleep -Milliseconds 350
}
$listener = @(Get-NetTCPConnection -LocalAddress '127.0.0.1' -LocalPort $Port -State Listen)
if ($listener.Count -ne 1) { Write-Result 'unverified'; exit }
$serverPid = [int]$listener[0].OwningProcess
$server = Get-CimInstance Win32_Process -Filter "ProcessId=$serverPid"
if (!$server -or $server.Name -ne 'codex.exe' -or $server.CommandLine -notmatch '\bapp-server\b' -or
    (Get-Process -Id $server.ParentProcessId -ErrorAction SilentlyContinue).Path -ne $clientPath) {
  Write-Result 'unverified'; exit
}
if ((Get-FileHash -Algorithm SHA256 -LiteralPath $server.ExecutablePath).Hash -ne
    (Get-FileHash -Algorithm SHA256 -LiteralPath $Binary).Hash) {
  Write-Result 'wrong-server'; exit
}
# The same signed package can run two independent profiles. The alias alone
# does not tell us which profile owns the listener.
. (Join-Path $PSScriptRoot 'desktop-profile.ps1')
$expected = Join-Path ([Environment]::GetFolderPath('ApplicationData')) 'Codex\web\Codex'
$profileDeadline = [DateTime]::UtcNow.AddSeconds(10)
do {
  $clients = @(Get-CimInstance Win32_Process -Filter "Name='ChatGPT.exe'" |
    Where-Object { $_.ExecutablePath -eq $clientPath })
  $status = Get-DesktopProfileStatus -Clients $clients -ServerParentId $server.ParentProcessId -ExpectedDirectory $expected
  if ($status -ne 'profile-unknown' -or [DateTime]::UtcNow -ge $profileDeadline) {break}
  Start-Sleep -Milliseconds 400
} while ($true)
Write-Result $status
