# Inspect only process metadata. Do not open the browser profile or report command lines.
function Get-DesktopProfileStatus {
  param([object[]]$Clients, [int]$ServerParentId, [string]$ExpectedDirectory)
  if (!$Clients -or !$ExpectedDirectory -or $ServerParentId -le 0) {return 'profile-unknown'}
  $roots = @($Clients | Where-Object { $_.CommandLine -and $_.CommandLine -notmatch '(?:^|\s)--type=' })
  if ($roots.Count -gt 1) {return 'multiple-desktops'}
  if ($roots.Count -ne 1) {return 'profile-unknown'}
  $root = $roots[0]
  $byId = @{}
  foreach ($client in $Clients) { $byId[[int]$client.ProcessId] = $client }
  $current = $ServerParentId
  for ($depth = 0; $current -ne $root.ProcessId; ++$depth) {
    if (!$byId.ContainsKey($current) -or $depth -ge $Clients.Count) {return 'profile-unknown'}
    $current = [int]$byId[$current].ParentProcessId
  }
  $observed = $false
  foreach ($child in $Clients) {
    if ($child.ParentProcessId -ne $root.ProcessId) {continue}
    if ($child.CommandLine -notmatch '(?:^|\s)--user-data-dir=(?:"([^"]+)"|([^\s"]+))(?=\s|$)') {continue}
    $dir = [string]$Matches[1] + [string]$Matches[2]
    if ($dir.TrimEnd('\') -ne $ExpectedDirectory.TrimEnd('\')) {return 'profile-mismatch'}
    $observed = $true
  }
  if (!$observed) {return 'profile-unknown'}
  return 'verified'
}
