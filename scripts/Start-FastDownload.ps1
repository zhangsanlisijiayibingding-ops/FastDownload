#requires -Version 7.6
[CmdletBinding()]
param(
    [switch]$Quiet,
    [switch]$AllowDirect,
    [ValidateSet('auto', 'proxy', 'direct')][string]$ProxyMode = '',
    [ValidateRange(0, 300)][int]$ProxyWaitTimeoutSeconds = -1,
    [ValidateRange(1, 300)][int]$WatchIntervalSeconds = -1
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'Aria2Common.ps1')

$Root = Split-Path -Parent $PSScriptRoot
$exe = Join-Path $Root 'bin\aria2c.exe'
$conf = Join-Path $Root 'config\aria2.conf'
$dataDir = Join-Path $Root 'data'
$pidFile = Join-Path $dataDir 'aria2.pid'
$stdout = Join-Path $dataDir 'aria2.stdout.log'
$stderr = Join-Path $dataDir 'aria2.stderr.log'
$mutex = $null

function Write-Result {
    param([string]$Message)
    if (-not $Quiet) { Write-Output $Message }
}

if (-not (Test-Path -LiteralPath $exe)) { throw "aria2c.exe not found: $exe" }
if (-not (Test-Path -LiteralPath $conf)) { throw "aria2.conf not found: $conf" }
New-Item -ItemType Directory -Path $dataDir -Force | Out-Null
Protect-FastDownloadData -Path $dataDir
foreach ($f in @($stdout, $stderr)) {
    if (-not (Test-Path -LiteralPath $f)) { New-Item -ItemType File -Path $f -Force | Out-Null }
}
$sessionFile = Join-Path $dataDir 'session.txt'
if (-not (Test-Path -LiteralPath $sessionFile)) { New-Item -ItemType File -Path $sessionFile -Force | Out-Null }
# Re-check after creating the files: existing files need explicit ACEs, while
# new files must inherit the protected data directory ACL.
Protect-FastDownloadData -Path $dataDir

$port = Get-FastDownloadRpcPort -Root $Root
$secret = Get-FastDownloadSecret -Root $Root

$directRequested = $AllowDirect -or ($ProxyMode -eq 'direct')
$mode = 'auto'
$waitSeconds = 15
$watchInterval = 5
try {
    $proxyConfig = Read-FastDownloadProxyConfig -Root $Root
    $mode = $proxyConfig.mode
    $waitSeconds = [int]$proxyConfig.waitSeconds
    $watchInterval = [int]$proxyConfig.watchIntervalSeconds
}
catch {
    if (-not $directRequested) {
        $msg = $_.Exception.Message
        Write-FastDownloadServiceLog -Root $Root -Message "startup-failed: invalid proxy config: $msg"
        Set-FastDownloadRuntimeState -Root $Root -State ([ordered]@{
            state = 'startup-failed'; mode = 'invalid'; source = 'none'; httpProxy = ''; httpsProxy = ''
            pid = $null; watcherPid = $null; activeCount = $null; waitingCount = $null; reason = 'config-error'; message = $msg
        })
        throw "FastDownload proxy configuration is invalid; aria2 was not started: $msg"
    }
}
if ($AllowDirect) { $mode = 'direct' }
elseif (-not [string]::IsNullOrWhiteSpace($ProxyMode)) { $mode = $ProxyMode.ToLowerInvariant() }
if ($ProxyWaitTimeoutSeconds -ge 0) { $waitSeconds = $ProxyWaitTimeoutSeconds }
if ($WatchIntervalSeconds -gt 0) { $watchInterval = $WatchIntervalSeconds }

function Get-FastDownloadStartTarget {
    param([string]$SelectedMode, [int]$WaitSeconds)
    if ($SelectedMode -eq 'direct') {
        return [pscustomobject]@{ Kind = 'direct'; Http = ''; Https = ''; Source = 'direct'; Reason = 'direct-mode'; Waited = $false }
    }
    $startedAt = Get-Date
    $timeoutAt = $startedAt.AddSeconds([Math]::Max(0, $WaitSeconds))
    $waitLogged = $false
    while ($true) {
        $diag = Get-FastDownloadProxyDiagnostic
        if ($diag.Available) {
            return [pscustomobject]@{ Kind = 'proxy'; Http = [string]$diag.HttpProxy; Https = [string]$diag.HttpsProxy; Source = [string]$diag.Source; Reason = 'healthy-proxy'; Waited = $waitLogged }
        }
        if ($diag.Fatal) {
            $msg = "Fatal VPN proxy configuration error ($($diag.ReasonCode)): $($diag.Reason)"
            Write-FastDownloadServiceLog -Root $Root -Message "startup-failed mode=$SelectedMode reason=$($diag.ReasonCode): $($diag.Reason)"
            Set-FastDownloadRuntimeState -Root $Root -State ([ordered]@{
                state = 'startup-failed'; mode = $SelectedMode; source = 'none'; httpProxy = ''; httpsProxy = ''
                pid = $null; watcherPid = $null; activeCount = $null; waitingCount = $null; reason = $diag.ReasonCode; message = $msg
            })
            throw "FastDownload cannot start because VPN proxy configuration is ambiguous/invalid; aria2 was not started: $msg"
        }
        if ($SelectedMode -eq 'proxy') {
            if (-not $waitLogged) {
                Write-FastDownloadServiceLog -Root $Root -Message "waiting-proxy mode=proxy timeout=${WaitSeconds}s reason=$($diag.ReasonCode): $($diag.Reason)"
                Set-FastDownloadRuntimeState -Root $Root -State ([ordered]@{
                    state = 'waiting-proxy'; mode = 'proxy'; source = 'none'; httpProxy = ''; httpsProxy = ''
                    pid = $null; watcherPid = $null; activeCount = $null; waitingCount = $null; reason = $diag.ReasonCode; message = $diag.Reason
                })
                $waitLogged = $true
            }
            if ((Get-Date) -ge $timeoutAt) {
                $msg = "VPN proxy was not ready within ${WaitSeconds}s in proxy mode ($($diag.ReasonCode)): $($diag.Reason)"
                Write-FastDownloadServiceLog -Root $Root -Message "startup-failed mode=proxy reason=$($diag.ReasonCode): $msg"
                Set-FastDownloadRuntimeState -Root $Root -State ([ordered]@{
                    state = 'startup-failed'; mode = 'proxy'; source = 'none'; httpProxy = ''; httpsProxy = ''
                    pid = $null; watcherPid = $null; activeCount = $null; waitingCount = $null; reason = $diag.ReasonCode; message = $msg
                })
                throw "FastDownload proxy mode requires a healthy VPN proxy; aria2 was not started (no direct fallback). $msg"
            }
            Start-Sleep -Milliseconds 400
            continue
        }
        # auto mode
        if ($diag.MainCoreRunning) {
            if (-not $waitLogged) {
                Write-FastDownloadServiceLog -Root $Root -Message "waiting-proxy mode=auto timeout=${WaitSeconds}s reason=$($diag.ReasonCode): $($diag.Reason)"
                Set-FastDownloadRuntimeState -Root $Root -State ([ordered]@{
                    state = 'waiting-proxy'; mode = 'auto'; source = 'none'; httpProxy = ''; httpsProxy = ''
                    pid = $null; watcherPid = $null; activeCount = $null; waitingCount = $null; reason = $diag.ReasonCode; message = $diag.Reason
                })
                $waitLogged = $true
            }
            if ((Get-Date) -ge $timeoutAt) {
                Write-FastDownloadServiceLog -Root $Root -Message "auto mode: VPN proxy unavailable after bounded wait (${WaitSeconds}s, $($diag.ReasonCode)); starting direct with explicit state"
                return [pscustomobject]@{ Kind = 'direct'; Http = ''; Https = ''; Source = 'direct'; Reason = "proxy-unavailable-after-wait:$($diag.ReasonCode)"; Waited = $true }
            }
            Start-Sleep -Milliseconds 400
            continue
        }
        Write-FastDownloadServiceLog -Root $Root -Message "auto mode: no healthy main VPN core ($($diag.ReasonCode)); starting direct without waiting"
        return [pscustomobject]@{ Kind = 'direct'; Http = ''; Https = ''; Source = 'direct'; Reason = [string]$diag.ReasonCode; Waited = $false }
    }
}

try {
    $mutex = [System.Threading.Mutex]::new($false, 'Local\FastDownloadAria2Start')
    if (-not $mutex.WaitOne(0)) {
        Write-Result 'Another FastDownload start operation is already running.'
        exit 0
    }

    $existing = Get-FastDownloadProcess -Root $Root
    if ($existing) {
        $listener = Test-FastDownloadLoopbackOnly -Port $port
        if ($listener.Listening) {
            $ownership = Test-FastDownloadProcessOwnsListener -Process $existing -Port $port -ExpectedPath $exe
            if (-not $ownership.OwnsListener) {
                Write-Warning ("FastDownload aria2 process exists but RPC port {0} is not owned by it: {1}. Existing process was not changed." -f $port, $ownership.Reason)
                exit 1
            }
            Write-Result "FastDownload aria2 is already running (PID $($existing.Id))."
            try {
                $effectiveOptions = Invoke-Aria2Rpc -Method 'aria2.getGlobalOption' -Secret $secret -Port $port -TimeoutSec 3
                $effectiveHttp = if ($effectiveOptions.PSObject.Properties.Name -contains 'http-proxy') { [string]$effectiveOptions.'http-proxy' } else { '' }
                $effectiveHttps = if ($effectiveOptions.PSObject.Properties.Name -contains 'https-proxy') { [string]$effectiveOptions.'https-proxy' } else { '' }
                Write-FastDownloadServiceLog -Root $Root -Message "start requested while running: pid=$($existing.Id) mode=$mode effectiveHttp='$effectiveHttp' effectiveHttps='$effectiveHttps'"
            }
            catch {
                Write-Warning ("Cannot read aria2 effective proxy options while aria2 is already running: {0}. Existing process was not changed." -f $_.Exception.Message)
            }
            try {
                $watcher = Start-FastDownloadWatcher -Root $Root -Quiet:$Quiet -IntervalSeconds $watchInterval
                if ($watcher -and $watcher.Process) {
                    Write-FastDownloadServiceLog -Root $Root -Message "watcher ensured pid=$($watcher.Process.Id) (already=$($watcher.AlreadyRunning))"
                }
            }
            catch {
                Write-Warning ("Proxy watcher could not be started for the running service: {0}" -f $_.Exception.Message)
                Write-FastDownloadServiceLog -Root $Root -Message "watcher-start-failed while running: $($_.Exception.Message)"
            }
            exit 0
        }
        Write-Result "FastDownload aria2 process exists (PID $($existing.Id)) but RPC is not ready yet. Waiting for its owned RPC..."
        Wait-FastDownloadOwnedRpc -Process $existing -ExpectedPath $exe -Port $port -Secret $secret -TimeoutSec 20 | Out-Null
        Write-Result "FastDownload aria2 is ready (PID $($existing.Id))."
        try { [void](Start-FastDownloadWatcher -Root $Root -Quiet:$Quiet -IntervalSeconds $watchInterval) } catch { Write-Warning ("Proxy watcher could not be started: {0}" -f $_.Exception.Message) }
        exit 0
    }

    $listeners = @(Get-FastDownloadListener -Port $port)
    if ($listeners.Count -gt 0) {
        $owners = @($listeners | Select-Object -ExpandProperty OwningProcess -Unique)
        $ownerDescriptions = foreach ($ownerPid in $owners) {
            $owner = Get-Process -Id $ownerPid -ErrorAction SilentlyContinue
            $ownerPath = ''
            try { $ownerPath = [string]$owner.Path } catch { }
            "PID $ownerPid$([string]::IsNullOrWhiteSpace($ownerPath) ? '' : ' (' + $ownerPath + ')')"
        }
        throw "Port $port is already in use by $(($ownerDescriptions -join ', ')). FastDownload will not touch another process."
    }

    if ($mode -eq 'direct') {
        Write-Output 'WARNING: FastDownload is starting without VPN proxy.'
    }
    $maxProxyStartAttempts = 3
    $proxyStartAttempt = 0
    $proc = $null
    $version = $null
    $target = $null
    while ($true) {
        $target = Get-FastDownloadStartTarget -SelectedMode $mode -WaitSeconds $(if ($proxyStartAttempt -eq 0) { $waitSeconds } else { [Math]::Min($waitSeconds, 3) })
        $expectedHttpProxy = [string]$target.Http
        $expectedHttpsProxy = [string]$target.Https
        $expectedSource = [string]$target.Source
        $expectedKind = [string]$target.Kind
        if ($expectedKind -eq 'proxy') {
            $proxyArguments = @("--http-proxy=$expectedHttpProxy", "--https-proxy=$expectedHttpsProxy")
            $clearProxyEnvironment = $false
            Write-Result "FastDownload VPN proxy ready: HTTP=$expectedHttpProxy HTTPS=$expectedHttpsProxy source=$expectedSource."
        }
        else {
            $proxyArguments = @('--http-proxy=', '--https-proxy=')
            $clearProxyEnvironment = $true
        }

        $proxyChanged = $false
        $args = @("--conf-path=$conf") + $proxyArguments
        try {
            $proc = Start-FastDownloadAria2Process -FilePath $exe -Arguments $args -WorkingDirectory $Root -StdoutPath $stdout -StderrPath $stderr -ClearProxyEnvironment:$clearProxyEnvironment
            $snapshot = Get-FastDownloadOwnedProcessSnapshot -Process $proc -ExpectedPath $exe
            if ($null -eq $snapshot -or $snapshot.Pid -le 0) { throw 'Could not record the newly created aria2 process identity.' }
            Set-Content -LiteralPath $pidFile -Value $proc.Id -Encoding utf8 -NoNewline

            $version = Wait-FastDownloadOwnedRpc -Process $proc -ExpectedPath $exe -Port $port -Secret $secret -TimeoutSec 20
            $effectiveOptions = Invoke-Aria2Rpc -Method 'aria2.getGlobalOption' -Secret $secret -Port $port -TimeoutSec 5
            $proxyComparison = Test-FastDownloadProxyOption -Options $effectiveOptions -ExpectedHttpProxy $expectedHttpProxy -ExpectedHttpsProxy $expectedHttpsProxy
            if (-not $proxyComparison.Matches) {
                throw ("aria2 effective proxy did not match the requested configuration. Requested HTTP='{0}' HTTPS='{1}'; effective HTTP='{2}' HTTPS='{3}'." -f $expectedHttpProxy, $expectedHttpsProxy, $proxyComparison.ActualHttp, $proxyComparison.ActualHttps)
            }
            if ($expectedKind -eq 'proxy') {
                $diagAfter = Get-FastDownloadProxyDiagnostic
                if (-not $diagAfter.Available) {
                    $proxyChanged = $true
                    throw "VPN proxy became unavailable during aria2 startup ($($diagAfter.ReasonCode)): $($diagAfter.Reason)"
                }
                $afterComparison = Test-FastDownloadProxyOption -Options ([pscustomobject]@{ 'http-proxy' = $expectedHttpProxy; 'https-proxy' = $expectedHttpsProxy }) -ExpectedHttpProxy $diagAfter.HttpProxy -ExpectedHttpsProxy $diagAfter.HttpsProxy
                if (-not $afterComparison.Matches) {
                    $proxyChanged = $true
                    throw "VPN proxy changed during aria2 startup. Started HTTP='$expectedHttpProxy'; current HTTP='$($diagAfter.HttpProxy)'."
                }
            }
            $listener = Test-FastDownloadLoopbackOnly -Port $port
            if (-not $listener.LoopbackOnly) {
                throw "aria2 is listening on non-loopback address(es): $($listener.NonLoopback -join ', ')."
            }
            break
        }
        catch {
            $failure = $_.Exception.Message
            $cleanupStopped = $true
            if ($null -ne $proc) {
                $cleanup = Stop-FastDownloadOwnedProcess -Process $proc -ExpectedPath $exe -Port $port
                $cleanupStopped = [bool]$cleanup.Stopped
                if (-not $cleanupStopped) {
                    Write-Warning ("Could not confirm cleanup of the aria2 process created by this start: {0}" -f $cleanup.Reason)
                }
            }
            Remove-Item -LiteralPath $pidFile -Force -ErrorAction SilentlyContinue
            if ($proxyChanged -and $cleanupStopped -and $proxyStartAttempt -lt ($maxProxyStartAttempts - 1)) {
                $proxyStartAttempt++
                Write-FastDownloadServiceLog -Root $Root -Message "proxy changed during startup; cleaned newly created aria2 and retrying attempt $($proxyStartAttempt + 1)/${maxProxyStartAttempts}: $failure"
                Write-Result "VPN proxy changed during startup; cleaned only the newly created aria2 and retrying (attempt $($proxyStartAttempt + 1)/$maxProxyStartAttempts)."
                $proc = $null
                continue
            }
            Write-FastDownloadServiceLog -Root $Root -Message "startup-failed mode=$mode reason=$($target.Reason): $failure"
            Set-FastDownloadRuntimeState -Root $Root -State ([ordered]@{
                state = 'startup-failed'; mode = $mode; source = $expectedSource; httpProxy = $expectedHttpProxy; httpsProxy = $expectedHttpsProxy
                pid = $null; watcherPid = $null; activeCount = $null; waitingCount = $null; reason = 'start-failed'; message = $failure
            })
            throw "aria2 failed to start or failed proxy/ownership verification: $failure. Check $stderr"
        }
    }

    $stateName = if ($expectedKind -eq 'proxy') { 'proxy' } else { 'direct' }
    $watcherPid = $null
    $watcherRunning = $false
    try {
        $watcher = Start-FastDownloadWatcher -Root $Root -Quiet:$Quiet -IntervalSeconds $watchInterval
        if ($watcher -and $watcher.Process) {
            $watcherPid = $watcher.Process.Id
            $watcherRunning = $true
            Write-FastDownloadServiceLog -Root $Root -Message "watcher started pid=$watcherPid (alreadyRunning=$($watcher.AlreadyRunning))"
        }
    }
    catch {
        Write-Warning ("Proxy watcher failed to start: {0}" -f $_.Exception.Message)
        Write-FastDownloadServiceLog -Root $Root -Message "watcher-start-failed: $($_.Exception.Message)"
    }
    $apiHttp = Get-FastDownloadNormalizedProxy -Value $expectedHttpProxy
    $apiHttps = Get-FastDownloadNormalizedProxy -Value $expectedHttpsProxy
    Set-FastDownloadRuntimeState -Root $Root -State ([ordered]@{
        state = $stateName; mode = $mode; source = $expectedSource; httpProxy = $apiHttp; httpsProxy = $apiHttps
        currentHttpProxy = $apiHttp; currentHttpsProxy = $apiHttps
        pid = $proc.Id; watcherPid = $watcherPid; watcherRunning = $watcherRunning
        activeCount = 0; waitingCount = 0; reason = $target.Reason; message = ''
    })
    Write-FastDownloadServiceLog -Root $Root -Message "started aria2 pid=$($proc.Id) version=$($version.version) mode=$mode state=$stateName source=$expectedSource httpProxy='$apiHttp' httpsProxy='$apiHttps' reason=$($target.Reason) watcherPid=$watcherPid"
    Write-Result "FastDownload aria2 started (PID $($proc.Id), version $($version.version), RPC 127.0.0.1:$port). mode=$mode state=$stateName source=$expectedSource"
}
finally {
    if ($mutex) {
        try { $mutex.ReleaseMutex() } catch {}
        $mutex.Dispose()
    }
}
