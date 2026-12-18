#requires -Version 7.6
[CmdletBinding()]
param(
    [ValidateSet('auto', 'proxy', 'direct')][string]$Mode = 'auto',
    [ValidateRange(-1, 300)][int]$WaitSeconds = -1,
    [ValidateRange(-1, 300)][int]$WatchIntervalSeconds = -1
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'Aria2Common.ps1')

$Root = Split-Path -Parent $PSScriptRoot
$configPath = Join-Path $Root 'config\proxy.json'
$currentMode = 'auto'
$currentWait = 15
$currentInterval = 5
if (Test-Path -LiteralPath $configPath) {
    try {
        $existing = Read-FastDownloadProxyConfig -Root $Root
        $currentMode = $existing.mode
        $currentWait = [int]$existing.waitSeconds
        $currentInterval = [int]$existing.watchIntervalSeconds
    }
    catch {
        Write-Warning "Existing proxy config is invalid and will be replaced: $($_.Exception.Message)"
    }
}
$nextMode = $Mode.ToLowerInvariant()
$nextWait = if ($WaitSeconds -ge 0) { $WaitSeconds } else { $currentWait }
$nextInterval = if ($WatchIntervalSeconds -ge 0) { $WatchIntervalSeconds } else { $currentInterval }
if ($nextInterval -lt 1) { $nextInterval = 1 }
$configDir = Split-Path -Parent $configPath
New-Item -ItemType Directory -Path $configDir -Force | Out-Null
$json = [ordered]@{
    mode = $nextMode
    waitSeconds = $nextWait
    watchIntervalSeconds = $nextInterval
} | ConvertTo-Json -Depth 3
$tmp = "$configPath.tmp-$PID"
Set-Content -LiteralPath $tmp -Value $json -Encoding utf8
Move-Item -LiteralPath $tmp -Destination $configPath -Force
Write-FastDownloadServiceLog -Root $Root -Message "proxy config updated: mode=$nextMode waitSeconds=$nextWait watchIntervalSeconds=$nextInterval"
if (Get-FastDownloadProcess -Root $Root) {
    try {
        $watcher = Start-FastDownloadWatcher -Root $Root -Quiet -IntervalSeconds $nextInterval
    }
    catch {
        Write-Warning "Proxy watcher could not be started: $($_.Exception.Message)"
    }
}
Write-Output "Proxy mode: $nextMode"
Write-Output "Wait seconds: $nextWait"
Write-Output "Watch interval seconds: $nextInterval"
Write-Output "Config: $configPath"
