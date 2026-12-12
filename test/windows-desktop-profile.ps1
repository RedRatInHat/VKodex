$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot '..\scripts\desktop-profile.ps1')
$standard = 'C:\Users\A B\AppData\Roaming\Codex\web\Codex'
function New-TestClient([int]$Number, [int]$Parent, [string]$Flags) {
  [pscustomobject]@{ ProcessId=$Number; ParentProcessId=$Parent; CommandLine='"C:\Program Files\ChatGPT.exe" '+$Flags }
}
$main = New-TestClient 10 1 ''
$utility = New-TestClient 20 10 '--type=utility'
$renderer = New-TestClient 30 10 ('--type=renderer --user-data-dir="'+$standard+'" --other')
$alias = New-TestClient 40 10 '--type=renderer --user-data-dir=C:\Users\VKLab\AppData\Roaming\Codex\web\chatgpt-desktop'
$second = New-TestClient 50 2 '--single-argument codex://threads/example'
$loop = New-TestClient 60 60 '--type=utility'
function Assert-Profile([object[]]$Clients,[int]$ServerParent,[string]$Status){
  $actual = Get-DesktopProfileStatus -Clients $Clients -ServerParentId $ServerParent -ExpectedDirectory $standard
  if ($actual -ne $Status) { throw "Expected $Status, got $actual" }
}
Assert-Profile @($main,$utility,$renderer) 20 'verified'
Assert-Profile @($main,$renderer) 10 'verified'
Assert-Profile @($main,$utility,$alias) 20 'profile-mismatch'
Assert-Profile @($main,$renderer,$alias) 10 'profile-mismatch'
Assert-Profile @($main,$renderer,$second) 10 'multiple-desktops'
Assert-Profile @($main,$utility) 20 'profile-unknown'
Assert-Profile @($main,$renderer) 90 'profile-unknown'
Assert-Profile @($main,$renderer,$loop) 60 'profile-unknown'
Assert-Profile @() 0 'profile-unknown'
Write-Output 'Desktop profile checks passed'
