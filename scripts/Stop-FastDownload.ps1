#requires -Version 7.6
[CmdletBinding()]
param(
    [switch]$Force,
    [switch]$Quiet
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'Aria2Common.ps1')

$Root = Split-Path -Parent $PSScriptRoot
$pidFile = Join-Path $Root 'data\aria2.pid'
$exe = Join-Path $Root 'bin\aria2c.exe'
$port = Get-FastDownloadRpcPort -Root $Root

function Write-Result {
    param([string]$Message)
    if (-not $Quiet) { Write-Output $Message }
}

$watcher = Stop-FastDownloadWatcher -Root $Root
if ($watcher) {
    Write-FastDownloadServiceLog -Root $Root -Message "watcher stopped pid=$($watcher.Pid) (reason=service-stop)"
    Write-Result "Proxy watcher stopped (PID $($watcher.Pid))."
}

$secret = $null
try { $secret = Get-FastDownloadSecret -Root $Root } catch { $secret = $null }

$proc = Get-FastDownloadProcess -Root $Root
if (-not $proc) {
    $listeners = @(Get-FastDownloadListener -Port $port)
    if ($listeners.Count -gt 0) {
        $owners = @($listeners | Select-Object -ExpandProperty OwningProcess -Unique)
        throw "Port $port is in use by PID $(($owners -join ', ')), but it is not the FastDownload instance. Refusing to stop it."
    }
    Remove-Item -LiteralPath $pidFile -Force -ErrorAction SilentlyContinue
    $stoppedMode = 'unknown'
    try { $stoppedMode = (Read-FastDownloadProxyConfig -Root $Root).mode } catch { }
    Set-FastDownloadRuntimeState -Root $Root -State ([ordered]@{
        state = 'stopped'; mode = $stoppedMode; source = 'none'; httpProxy = ''; httpsProxy = ''
        pid = $null; watcherPid = $null; activeCount = 0; waitingCount = 0; reason = 'service-stop'; message = 'FastDownload aria2 is not running.'
    })
    Write-FastDownloadServiceLog -Root $Root -Message 'stop requested: FastDownload aria2 was not running'
    Write-Result 'FastDownload aria2 is not running.'
    exit 0
}

if ($secret) {
    try {
        Invoke-Aria2Rpc -Method 'aria2.saveSession' -Secret $secret -Port $port -TimeoutSec 5 | Out-Null
        Write-Result 'Session saved.'
    }
    catch {
        Write-Warning "Could not save session through RPC: $($_.Exception.Message)"
    }
    try {
        Invoke-Aria2Rpc -Method 'aria2.shutdown' -Secret $secret -Port $port -TimeoutSec 5 | Out-Null
    }
    catch {
        if (-not $Force) {
            Write-Warning "Graceful shutdown RPC failed: $($_.Exception.Message)"
        }
    }
}

$deadline = (Get-Date).AddSeconds(12)
while ((Get-Date) -lt $deadline) {
    $proc.Refresh()
    if ($proc.HasExited) { break }
    Start-Sleep -Milliseconds 300
}

$proc.Refresh()
if (-not $proc.HasExited) {
    if ($Force) {
        Write-Warning 'aria2 did not exit gracefully; forcing process termination (session may lose the last few seconds).'
        Stop-Process -Id $proc.Id -Force -ErrorAction SilentlyContinue
    }
    else {
        Write-Warning 'aria2 is still exiting. Run Stop-FastDownload.ps1 -Force if it does not stop.'
        exit 3
    }
}

Remove-Item -LiteralPath $pidFile -Force -ErrorAction SilentlyContinue
$stoppedMode = 'unknown'
try { $stoppedMode = (Read-FastDownloadProxyConfig -Root $Root).mode } catch { }
Set-FastDownloadRuntimeState -Root $Root -State ([ordered]@{
    state = 'stopped'; mode = $stoppedMode; source = 'none'; httpProxy = ''; httpsProxy = ''
    pid = $null; watcherPid = $null; activeCount = 0; waitingCount = 0; reason = 'service-stop'; message = ''
})
Write-FastDownloadServiceLog -Root $Root -Message "service stopped pid=$($proc.Id)"
Write-Result 'FastDownload aria2 stopped.'
