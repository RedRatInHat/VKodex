[CmdletBinding()]
param(
  [Parameter(Mandatory=$true)][string]$CodexHome,
  [Parameter(Mandatory=$true)][string]$NativeExecutable,
  [Parameter(Mandatory=$true)][string]$Destination,
  [string]$CompanionProfile,
  [string]$RuntimeExecutable = (Join-Path $env:LOCALAPPDATA 'VKodex\runtime\VKodex.exe')
)
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$repo = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..')).Path
$homePath = (Resolve-Path -LiteralPath $CodexHome).Path
$nativePath = (Resolve-Path -LiteralPath $NativeExecutable).Path
$runtimePath = (Resolve-Path -LiteralPath $RuntimeExecutable).Path
$target = [IO.Path]::GetFullPath($Destination)
if (Test-Path -LiteralPath $target) { throw 'Choose a new installation directory; existing installations are not overwritten.' }
$files = @('owner-launcher.js', 'owner-channel.js', 'owner-transport.js', 'companion-profile.js')
foreach ($file in $files) {
  if (-not (Test-Path -LiteralPath (Join-Path $repo "dist\src\desktop\$file") -PathType Leaf)) { throw 'Run npm run build before preparing the launcher.' }
}
$corePaths = Join-Path $repo 'dist\src\core\paths.js'
$coreTaskGoals = Join-Path $repo 'dist\src\core\task-goals.js'
$coreCodexTasks = Join-Path $repo 'dist\src\core\codex-tasks.js'
if (-not (Test-Path -LiteralPath $corePaths -PathType Leaf) -or -not (Test-Path -LiteralPath $coreTaskGoals -PathType Leaf) -or -not (Test-Path -LiteralPath $coreCodexTasks -PathType Leaf)) { throw 'Run npm run build before preparing the launcher.' }
$compiler = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
if (-not (Test-Path -LiteralPath $compiler -PathType Leaf)) { throw 'The Windows .NET Framework compiler is required.' }
New-Item -ItemType Directory -Path $target | Out-Null
# Profile and registry data contain a local capability token. Do not inherit broad
# permissions from a custom deployment directory.
$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$registry = Join-Path $env:LOCALAPPDATA 'VKodex\owner-transports'
New-Item -ItemType Directory -Path $registry -Force | Out-Null
foreach ($directory in @($target, $registry)) {
  & icacls.exe $directory /inheritance:r /grant:r "*$($sid):(OI)(CI)(F)" '*S-1-5-18:(OI)(CI)(F)' | Out-Null
  if ($LASTEXITCODE -ne 0) { throw 'Could not protect the local owner transport directory.' }
}
foreach ($file in $files) { Copy-Item -LiteralPath (Join-Path $repo "dist\src\desktop\$file") -Destination (Join-Path $target $file) }
$utf8 = New-Object Text.UTF8Encoding($false)
# The installed adapter is intentionally flat for launcher compatibility, while
# goal parsing keeps its small core dependency graph in a private subdirectory.
$coreDirectory = Join-Path $target 'core'
New-Item -ItemType Directory -Path $coreDirectory | Out-Null
Copy-Item -LiteralPath $coreTaskGoals -Destination (Join-Path $coreDirectory 'task-goals.js')
Copy-Item -LiteralPath $coreCodexTasks -Destination (Join-Path $coreDirectory 'codex-tasks.js')
foreach ($file in @('owner-channel.js', 'owner-transport.js')) {
  $installed = Join-Path $target $file
  $source = [IO.File]::ReadAllText($installed)
  $source = $source.Replace('../core/task-goals.js', './core/task-goals.js').Replace('../core/codex-tasks.js', './core/codex-tasks.js')
  [IO.File]::WriteAllText($installed, $source, $utf8)
}
# desktop/paths.js is a re-export of ../core/paths.js in the repository.
# Ship the implementation as paths.js so this installation is self-contained.
Copy-Item -LiteralPath $corePaths -Destination (Join-Path $target 'paths.js')
[IO.File]::WriteAllText((Join-Path $target 'package.json'), '{"private":true,"type":"module"}', $utf8)
# Resolve the installed module graph before changing a client's CLI setting.
& $runtimePath --input-type=module -e "import { pathToFileURL } from 'node:url'; await import(pathToFileURL(process.argv[2]).href)" check (Join-Path $target 'owner-launcher.js')
if ($LASTEXITCODE -ne 0) { throw 'Owner adapter module graph is incomplete.' }
$config = @{version=1;codexHome=$homePath;nativeExecutable=$nativePath;runtimeExecutable=$runtimePath;adapterEntry=(Join-Path $target 'owner-launcher.js')}
$extensionDirectory = Split-Path (Split-Path (Split-Path $nativePath -Parent) -Parent) -Parent
$extensionRegistry = Join-Path (Split-Path $extensionDirectory -Parent) 'extensions.json'
if ((Split-Path $extensionDirectory -Leaf) -like 'openai.chatgpt-*' -and (Test-Path -LiteralPath $extensionRegistry -PathType Leaf)) {
  $config.extensionRegistry = $extensionRegistry
}
if ($CompanionProfile) {
  if (!$config.ContainsKey('extensionRegistry')) { throw 'Select a registered VS Code extension CLI.' }
  $pair = (Resolve-Path -LiteralPath $CompanionProfile).Path
  $pins = (Get-Content -LiteralPath (Join-Path $repo 'package.json') -Raw -Encoding UTF8 | ConvertFrom-Json).vkodexCodex
  $releases = @(foreach ($release in (@($pins) + @($pins.additionalReleases))) {
    if ($release.commit -cnotmatch '^[0-9a-f]{40}$') { throw 'Invalid companion revision.' }
    @{version=$release.version;binary=(Join-Path $env:USERPROFILE ".cache\vkodex-codex\$($release.commit)\bin\codex.exe")}
  })
  $config.companion = @{profile=$pair;releases=$releases}
}
$settings = Join-Path $target 'owner-launcher.json'
[IO.File]::WriteAllText($settings, ($config | ConvertTo-Json -Depth 5), $utf8)
if ($CompanionProfile) {
  $check = "import { pathToFileURL } from 'node:url'; import {readFileSync} from 'node:fs'; const c=JSON.parse(readFileSync(process.argv[1],'utf8')); const m=await import(pathToFileURL(c.adapterEntry).href); const n=await m.resolveOwnerExecutable(c); m.resolveOwnerServer(n,c.codexHome,c.companion);"
  & $runtimePath --input-type=module -e $check $settings
  if ($LASTEXITCODE -ne 0) { throw 'Confirm the VS Code pairing and install the matching version of VKodex-Codex.' }
}
$executable = Join-Path $target 'VKodexOwnerLauncher.exe'
& (Join-Path $PSScriptRoot 'build-windows-launcher.ps1') -Destination $executable -Kind Owner
if ($LASTEXITCODE -ne 0) { throw 'Owner launcher compilation failed.' }
Write-Output "Prepared: $executable"
Write-Output 'No VS Code settings or running clients were changed.'
