#requires -Version 7.6
[CmdletBinding()]
param(
    [switch]$Json
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'Aria2Common.ps1')

$Root = Split-Path -Parent $PSScriptRoot
$conf = Join-Path $Root 'config\aria2.conf'
$port = Get-FastDownloadRpcPort -Root $Root
$taskName = 'FastDownload aria2'

$proc = Get-FastDownloadProcess -Root $Root
$listener = Test-FastDownloadLoopbackOnly -Port $port
$task = $null
try {
    $task = Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
}
catch { $task = $null }
$taskInfo = $null
try {
    $taskInfo = Get-ScheduledTaskInfo -TaskName $taskName -ErrorAction SilentlyContinue
}
catch { $taskInfo = $null }

$secretConfigured = $false
$secret = $null
try {
    $secret = Get-FastDownloadSecret -Root $Root
    $secretConfigured = [bool]$secret
}
catch { $secretConfigured = $false }

$rpcOnline = $false
$version = $null
$globalStat = $null
$globalOptions = $null
$rpcError = $null
if ($listener.Listening -and $secretConfigured) {
    try {
        $version = Invoke-Aria2Rpc -Method 'aria2.getVersion' -Secret $secret -Port $port -TimeoutSec 3
        $globalStat = Invoke-Aria2Rpc -Method 'aria2.getGlobalStat' -Secret $secret -Port $port -TimeoutSec 3
        $globalOptions = Invoke-Aria2Rpc -Method 'aria2.getGlobalOption' -Secret $secret -Port $port -TimeoutSec 3
        $rpcOnline = $true
    }
    catch {
        $rpcError = $_.Exception.Message
    }
}
$effectiveHttpProxy = ''
$effectiveHttpsProxy = ''
if ($globalOptions) {
    $optProps = @($globalOptions.PSObject.Properties | ForEach-Object { $_.Name })
    if ($optProps -contains 'http-proxy') { $effectiveHttpProxy = Get-FastDownloadNormalizedProxy -Value ([string]$globalOptions.'http-proxy') }
    if ($optProps -contains 'https-proxy') { $effectiveHttpsProxy = Get-FastDownloadNormalizedProxy -Value ([string]$globalOptions.'https-proxy') }
}
$proxyConfig = $null
try { $proxyConfig = Read-FastDownloadProxyConfig -Root $Root } catch { $proxyConfig = $null }
$runtimeState = Get-FastDownloadRuntimeState -Root $Root
$watcher = Get-FastDownloadWatcherProcess -Root $Root

$sessionFile = Join-Path $Root 'data\session.txt'
$sessionLines = 0
if (Test-Path -LiteralPath $sessionFile) {
    $sessionLines = @((Get-Content -LiteralPath $sessionFile -ErrorAction SilentlyContinue) | Where-Object { $_.Trim() }).Count
}

$result = [pscustomobject]@{
    ServiceRunning    = [bool]($proc -or $listener.Listening)
    ProcessId         = if ($proc) { $proc.Id } else { $null }
    RpcOnline        = $rpcOnline
    RpcUrl           = "http://127.0.0.1:$port/jsonrpc"
    RpcPort          = $port
    Listening        = $listener.Listening
    LoopbackOnly     = $listener.LoopbackOnly
    ListenAddresses  = $listener.Addresses
    Aria2Version     = if ($version) { $version.version } else { $null }
    DownloadDir      = Get-FastDownloadConfigValue -ConfigPath $conf -Key 'dir'
    SessionTasks     = $sessionLines
    SecretConfigured = $secretConfigured
    ActiveDownloads  = if ($globalStat) { [int]$globalStat.numActive } else { $null }
    WaitingDownloads = if ($globalStat) { [int]$globalStat.numWaiting } else { $null }
    StoppedDownloads = if ($globalStat) { [int]$globalStat.numStopped } else { $null }
    DownloadSpeed    = if ($globalStat) { [long]$globalStat.downloadSpeed } else { $null }
    AutostartTask    = if ($task) { [string]$task.State } else { 'NotInstalled' }
    LastTaskResult   = if ($taskInfo) { $taskInfo.LastTaskResult } else { $null }
    LastRunTime      = if ($taskInfo) { $taskInfo.LastRunTime } else { $null }
    RpcError         = $rpcError
    ProxyMode        = if ($proxyConfig) { $proxyConfig.mode } else { 'auto' }
    ProxyWaitSeconds = if ($proxyConfig) { [int]$proxyConfig.waitSeconds } else { 15 }
    WatchIntervalSeconds = if ($proxyConfig) { [int]$proxyConfig.watchIntervalSeconds } else { 5 }
    ProxyConfigPath  = Join-Path $Root 'config\proxy.json'
    EffectiveHttpProxy = $effectiveHttpProxy
    EffectiveHttpsProxy = $effectiveHttpsProxy
    RuntimeState     = if ($runtimeState) { [string]$runtimeState.state } else { $null }
    RuntimeStateUpdatedAt = if ($runtimeState) { [string]$runtimeState.updatedAt } else { $null }
    RuntimeStateReason = if ($runtimeState) { [string]$runtimeState.reason } else { $null }
    RuntimeStateMessage = if ($runtimeState) { [string]$runtimeState.message } else { $null }
    WatcherRunning   = [bool]$watcher
    WatcherPid       = if ($watcher) { $watcher.Id } else { $null }
    ServiceLogPath   = Join-Path $Root 'data\fastdownload-service.log'
}

if ($Json) {
    $result | ConvertTo-Json -Depth 5
}
else {
    Write-Output 'FastDownload status'
    Write-Output "  Service running : $($result.ServiceRunning)"
    Write-Output "  Process ID      : $($result.ProcessId)"
    Write-Output "  RPC online      : $($result.RpcOnline)  ($($result.RpcUrl))"
    Write-Output "  Loopback only   : $($result.LoopbackOnly)  [$($result.ListenAddresses -join ', ')]"
    Write-Output "  aria2 version   : $($result.Aria2Version)"
    Write-Output "  Autostart task  : $($result.AutostartTask)"
    Write-Output "  Proxy mode      : $($result.ProxyMode)  (wait $($result.ProxyWaitSeconds)s, watch $($result.WatchIntervalSeconds)s)"
    Write-Output "  Runtime state   : $(if ($result.RuntimeState) { $result.RuntimeState } else { 'unknown' })$(if ($result.RuntimeStateReason) { "  [$($result.RuntimeStateReason)]" } else { '' })$(if ($result.WatcherRunning) { "  (watcher PID $($result.WatcherPid))" } else { '  (watcher not running)' })"
    if ($rpcOnline) {
        Write-Output ("  Effective proxy : HTTP='{0}' HTTPS='{1}'" -f $result.EffectiveHttpProxy, $result.EffectiveHttpsProxy)
    }
    Write-Output "  Download dir    : $($result.DownloadDir)"
    Write-Output "  Session tasks   : $($result.SessionTasks)"
    Write-Output "  Secret          : $(if ($result.SecretConfigured) { 'configured (hidden)' } else { 'MISSING' })"
    if ($rpcOnline) {
        Write-Output ("  Active/Waiting  : {0} / {1}" -f $result.ActiveDownloads, $result.WaitingDownloads)
        Write-Output ("  Download speed  : {0}/s" -f (Format-FastDownloadBytes -Bytes $result.DownloadSpeed))
    }
    elseif ($result.RpcError) {
        Write-Output "  RPC error       : $($result.RpcError)"
    }
}

if ($rpcOnline) { exit 0 }
exit 2
