#requires -Version 7.6
[CmdletBinding()]
param(
    [switch]$Quiet,
    [ValidateRange(1, 300)][int]$IntervalSeconds = 0,
    [switch]$Once
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'Aria2Common.ps1')

$Root = Split-Path -Parent $PSScriptRoot
$dataDir = Join-Path $Root 'data'
$pidFile = Join-Path $dataDir 'proxy-watch.pid'
New-Item -ItemType Directory -Path $dataDir -Force | Out-Null

$rootHash = [System.Convert]::ToHexString([System.Security.Cryptography.SHA256]::HashData([System.Text.Encoding]::UTF8.GetBytes($Root.ToLowerInvariant()))).Substring(0, 16)
$mutex = $null
$exitCode = 0
try {
    $mutex = [System.Threading.Mutex]::new($false, "Local\FastDownloadProxyWatch-$rootHash")
    if (-not $mutex.WaitOne(0)) { exit 0 }
    Set-Content -LiteralPath $pidFile -Value $PID -Encoding utf8 -NoNewline
    Write-FastDownloadServiceLog -Root $Root -Message "watcher started pid=$PID"

    $lastStateKey = ''
    $lastLogAt = [datetime]::MinValue
    $lastRpcError = ''
    while ($true) {
        $proc = Get-FastDownloadProcess -Root $Root
        if (-not $proc) {
            Write-FastDownloadServiceLog -Root $Root -Message 'watcher exiting: FastDownload aria2 process is not running'
            break
        }
        try { $config = Read-FastDownloadProxyConfig -Root $Root }
        catch {
            $msg = $_.Exception.Message
            $key = "config-error|$msg"
            if ($key -ne $lastStateKey) {
                Write-FastDownloadServiceLog -Root $Root -Message "proxy config error: $msg"
                $lastStateKey = $key
            }
            Set-FastDownloadRuntimeState -Root $Root -State ([ordered]@{
                state = 'startup-failed'; mode = 'invalid'; source = 'none'; httpProxy = ''; httpsProxy = ''
                pid = $proc.Id; watcherPid = $PID; activeCount = $null; waitingCount = $null; reason = 'config-error'; message = $msg
            })
            if ($Once) { break }
            Start-Sleep -Seconds ([Math]::Max(1, [int]($(if ($IntervalSeconds -gt 0) { $IntervalSeconds } else { 5 }))))
            continue
        }
        $interval = if ($IntervalSeconds -gt 0) { $IntervalSeconds } else { [int]$config.watchIntervalSeconds }
        $port = Get-FastDownloadRpcPort -Root $Root
        $secret = $null
        try { $secret = Get-FastDownloadSecret -Root $Root } catch { $secret = $null }

        if (-not $secret) {
            $msg = 'RPC secret is missing; proxy watcher cannot inspect aria2 state.'
            if ($msg -ne $lastRpcError) {
                Write-FastDownloadServiceLog -Root $Root -Message $msg
                $lastRpcError = $msg
            }
            Set-FastDownloadRuntimeState -Root $Root -State ([ordered]@{
                state = 'rpc-error'; mode = $config.mode; source = 'unknown'; httpProxy = ''; httpsProxy = ''
                pid = $proc.Id; watcherPid = $PID; activeCount = $null; waitingCount = $null; reason = 'secret-missing'; message = $msg
            })
            if ($Once) { break }
            Start-Sleep -Seconds $interval
            continue
        }

        $effective = $null
        $rpcError = $null
        $activeTasks = @()
        $waitingTasks = @()
        try {
            $effective = Invoke-Aria2Rpc -Method 'aria2.getGlobalOption' -Secret $secret -Port $port -TimeoutSec 4
            $activeTasks = @(Invoke-Aria2Rpc -Method 'aria2.tellActive' -Secret $secret -Port $port -TimeoutSec 4)
            $waitingTasks = @(Invoke-Aria2Rpc -Method 'aria2.tellWaiting' -Params @(0, 100) -Secret $secret -Port $port -TimeoutSec 4)
        }
        catch {
            $rpcError = $_.Exception.Message
        }
        if ($rpcError) {
            if ($rpcError -ne $lastRpcError) {
                Write-FastDownloadServiceLog -Root $Root -Message "watcher RPC error: $rpcError"
                $lastRpcError = $rpcError
            }
            Set-FastDownloadRuntimeState -Root $Root -State ([ordered]@{
                state = 'rpc-error'; mode = $config.mode; source = 'unknown'; httpProxy = ''; httpsProxy = ''
                pid = $proc.Id; watcherPid = $PID; activeCount = $null; waitingCount = $null; reason = 'rpc-unavailable'; message = $rpcError
            })
            if ($Once) { break }
            Start-Sleep -Seconds $interval
            continue
        }
        $lastRpcError = ''

        $props = @($effective.PSObject.Properties | ForEach-Object { $_.Name })
        $currentHttp = if ($props -contains 'http-proxy') { [string]$effective.'http-proxy' } else { '' }
        $currentHttps = if ($props -contains 'https-proxy') { [string]$effective.'https-proxy' } else { '' }
        $diag = Get-FastDownloadProxyDiagnostic
        $mode = $config.mode

        $targetKind = 'direct'
        $targetHttp = ''
        $targetHttps = ''
        $targetSource = 'direct'
        $targetReason = 'direct-mode'
        $waitingProxy = $false
        if ($mode -eq 'direct') {
            $targetKind = 'direct'
        }
        elseif ($diag.Available) {
            $targetKind = 'proxy'
            $targetHttp = [string]$diag.HttpProxy
            $targetHttps = [string]$diag.HttpsProxy
            $targetSource = [string]$diag.Source
            $targetReason = 'healthy-proxy'
        }
        elseif ($mode -eq 'proxy') {
            $waitingProxy = $true
            $targetKind = 'proxy-unavailable'
            $targetSource = 'none'
            $targetReason = [string]$diag.ReasonCode
        }
        elseif ($diag.Fatal) {
            $targetKind = 'config-error'
            $targetSource = 'none'
            $targetReason = [string]$diag.ReasonCode
        }
        else {
            $targetKind = 'direct'
            $targetSource = 'direct'
            $targetReason = [string]$diag.ReasonCode
        }

        $busyTasks = @($activeTasks + $waitingTasks | Where-Object { $_.status -in @('active', 'waiting') })
        $activeCount = @($activeTasks | Where-Object { $_.status -eq 'active' }).Count
        $waitingCount = @($waitingTasks | Where-Object { $_.status -eq 'waiting' }).Count

        if ($waitingProxy) {
            $stateKey = "waiting-proxy|$($diag.ReasonCode)"
            if ($stateKey -ne $lastStateKey -or ((Get-Date) - $lastLogAt).TotalSeconds -ge 60) {
                Write-FastDownloadServiceLog -Root $Root -Message "mode=proxy state=waiting-proxy reason=$($diag.ReasonCode); no direct fallback: $($diag.Reason)"
                $lastStateKey = $stateKey
                $lastLogAt = Get-Date
            }
            Set-FastDownloadRuntimeState -Root $Root -State ([ordered]@{
                state = 'waiting-proxy'; mode = $mode; source = 'none'; httpProxy = ''; httpsProxy = ''
                currentHttpProxy = Get-FastDownloadNormalizedProxy -Value $currentHttp
                currentHttpsProxy = Get-FastDownloadNormalizedProxy -Value $currentHttps
                pid = $proc.Id; watcherPid = $PID; activeCount = $activeCount; waitingCount = $waitingCount
                reason = $diag.ReasonCode; message = $diag.Reason
            })
            if ($Once) { break }
            Start-Sleep -Seconds $interval
            continue
        }
        if ($targetKind -eq 'config-error') {
            $stateKey = "rebind-failed|config-error|$($diag.Reason)"
            if ($stateKey -ne $lastStateKey -or ((Get-Date) - $lastLogAt).TotalSeconds -ge 60) {
                Write-FastDownloadServiceLog -Root $Root -Message "state=rebind-failed reason=config-error: $($diag.Reason)"
                $lastStateKey = $stateKey
                $lastLogAt = Get-Date
            }
            Set-FastDownloadRuntimeState -Root $Root -State ([ordered]@{
                state = 'rebind-failed'; mode = $mode; source = 'none'; httpProxy = $targetHttp; httpsProxy = $targetHttps
                currentHttpProxy = Get-FastDownloadNormalizedProxy -Value $currentHttp
                currentHttpsProxy = Get-FastDownloadNormalizedProxy -Value $currentHttps
                pid = $proc.Id; watcherPid = $PID; activeCount = $activeCount; waitingCount = $waitingCount
                reason = 'config-error'; message = $diag.Reason
            })
            if ($Once) { break }
            Start-Sleep -Seconds $interval
            continue
        }

        $comparison = Test-FastDownloadProxyOption -Options $effective -ExpectedHttpProxy $targetHttp -ExpectedHttpsProxy $targetHttps
        if ($comparison.Matches) {
            $stateName = if ($targetKind -eq 'proxy') { 'proxy' } else { 'direct' }
            $stateKey = "$stateName|$($targetSource)|$($comparison.ActualHttp)|$($comparison.ActualHttps)"
            if ($stateKey -ne $lastStateKey) {
                Write-FastDownloadServiceLog -Root $Root -Message "state=$stateName mode=$mode source=$targetSource httpProxy='$($comparison.ActualHttp)' httpsProxy='$($comparison.ActualHttps)' pid=$($proc.Id)"
                $lastStateKey = $stateKey
                $lastLogAt = Get-Date
            }
            Set-FastDownloadRuntimeState -Root $Root -State ([ordered]@{
                state = $stateName; mode = $mode; source = $targetSource; httpProxy = $comparison.ActualHttp; httpsProxy = $comparison.ActualHttps
                currentHttpProxy = $comparison.ActualHttp; currentHttpsProxy = $comparison.ActualHttps
                pid = $proc.Id; watcherPid = $PID; activeCount = $activeCount; waitingCount = $waitingCount
                reason = $targetReason; message = ''
            })
            if ($Once) { break }
            Start-Sleep -Seconds $interval
            continue
        }

        if ($busyTasks.Count -gt 0) {
            $stateKey = "rebind-pending|$($comparison.ActualHttp)->$targetHttp|$($comparison.ActualHttps)->$targetHttps"
            if ($stateKey -ne $lastStateKey -or ((Get-Date) - $lastLogAt).TotalSeconds -ge 60) {
                Write-FastDownloadServiceLog -Root $Root -Message "state=rebind-pending mode=$mode active=$activeCount waiting=$waitingCount current='$($comparison.ActualHttp)' target='$targetHttp' (active/waiting tasks protect current network path; no restart)"
                $lastStateKey = $stateKey
                $lastLogAt = Get-Date
            }
            Set-FastDownloadRuntimeState -Root $Root -State ([ordered]@{
                state = 'rebind-pending'; mode = $mode; source = $targetSource; httpProxy = $targetHttp; httpsProxy = $targetHttps
                currentHttpProxy = $comparison.ActualHttp; currentHttpsProxy = $comparison.ActualHttps
                pid = $proc.Id; watcherPid = $PID; activeCount = $activeCount; waitingCount = $waitingCount
                reason = 'active-tasks'; message = 'Waiting for active/waiting tasks to finish before rebinding proxy.'
            })
            if ($Once) { break }
            Start-Sleep -Seconds $interval
            continue
        }

        try {
            $changeOptions = [ordered]@{ 'http-proxy' = $targetHttp; 'https-proxy' = $targetHttps }
            Invoke-Aria2Rpc -Method 'aria2.changeGlobalOption' -Params @($changeOptions) -Secret $secret -Port $port -TimeoutSec 5 | Out-Null
            $after = Invoke-Aria2Rpc -Method 'aria2.getGlobalOption' -Secret $secret -Port $port -TimeoutSec 4
            $verify = Test-FastDownloadProxyOption -Options $after -ExpectedHttpProxy $targetHttp -ExpectedHttpsProxy $targetHttps
            if (-not $verify.Matches) { throw "aria2 effective proxy mismatch after changeGlobalOption: actual='$($verify.ActualHttp)' expected='$targetHttp'." }
            $stateName = if ($targetKind -eq 'proxy') { 'proxy' } else { 'direct' }
            Write-FastDownloadServiceLog -Root $Root -Message "rebound state=$stateName mode=$mode source=$targetSource httpProxy='$($verify.ActualHttp)' httpsProxy='$($verify.ActualHttps)' pid=$($proc.Id) (no restart; previous='$($comparison.ActualHttp)')"
            $lastStateKey = "$stateName|$($targetSource)|$($verify.ActualHttp)|$($verify.ActualHttps)"
            $lastLogAt = Get-Date
            Set-FastDownloadRuntimeState -Root $Root -State ([ordered]@{
                state = $stateName; mode = $mode; source = $targetSource; httpProxy = $verify.ActualHttp; httpsProxy = $verify.ActualHttps
                currentHttpProxy = $verify.ActualHttp; currentHttpsProxy = $verify.ActualHttps
                pid = $proc.Id; watcherPid = $PID; activeCount = $activeCount; waitingCount = $waitingCount
                reason = $targetReason; message = 'Proxy updated via aria2.changeGlobalOption.'
            })
        }
        catch {
            $msg = $_.Exception.Message
            $stateKey = "rebind-failed|$msg"
            if ($stateKey -ne $lastStateKey -or ((Get-Date) - $lastLogAt).TotalSeconds -ge 60) {
                Write-FastDownloadServiceLog -Root $Root -Message "state=rebind-failed mode=$mode target='$targetHttp' error=$msg"
                $lastStateKey = $stateKey
                $lastLogAt = Get-Date
            }
            Set-FastDownloadRuntimeState -Root $Root -State ([ordered]@{
                state = 'rebind-failed'; mode = $mode; source = $targetSource; httpProxy = $targetHttp; httpsProxy = $targetHttps
                currentHttpProxy = $comparison.ActualHttp; currentHttpsProxy = $comparison.ActualHttps
                pid = $proc.Id; watcherPid = $PID; activeCount = $activeCount; waitingCount = $waitingCount
                reason = 'changeGlobalOption-failed'; message = $msg
            })
        }
        if ($Once) { break }
        Start-Sleep -Seconds $interval
    }
}
catch {
    $exitCode = 1
    Write-FastDownloadServiceLog -Root $Root -Message "watcher error: $($_.Exception.Message)"
}
finally {
    try {
        if (Test-Path -LiteralPath $pidFile) {
            $current = (Get-Content -LiteralPath $pidFile -Raw -ErrorAction SilentlyContinue)
            if ($current -and $current.Trim() -eq [string]$PID) { Remove-Item -LiteralPath $pidFile -Force -ErrorAction SilentlyContinue }
        }
    }
    catch { }
    if ($mutex) {
        try { $mutex.ReleaseMutex() } catch { }
        $mutex.Dispose()
    }
}
exit $exitCode
