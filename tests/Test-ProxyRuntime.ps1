#requires -Version 7.6
[CmdletBinding()]
param(
    [string]$Aria2Bin = $(if ($env:FD_ARIA2_BIN) { $env:FD_ARIA2_BIN } else { Join-Path $env:LOCALAPPDATA 'FastDownload\bin\aria2c.exe' }),
    [string]$Gcc = $(if ($env:FD_GCC) { $env:FD_GCC } else { '' })
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$Worktree = Split-Path -Parent $PSScriptRoot
$Pwsh = (Get-Process -Id $PID).Path
$Node = (Get-Command node -ErrorAction Stop).Source
$script:results = [System.Collections.Generic.List[object]]::new()
$script:processes = [System.Collections.Generic.List[object]]::new()
$Root = Join-Path $env:TEMP ('fd-p132-proxy-' + [guid]::NewGuid().ToString('N'))

function Record {
    param([string]$Name, [bool]$Ok, [string]$Detail = '')
    $script:results.Add([pscustomobject]@{ Name = $Name; Ok = $Ok; Detail = $Detail })
    Write-Output ("{0} {1}{2}" -f $(if ($Ok) { '[PASS]' } else { '[FAIL]' }), $Name, $(if ($Detail) { ' - ' + $Detail } else { '' }))
}
function Get-FreeTcpPort {
    $listener = [System.Net.Sockets.TcpListener]::new([System.Net.IPAddress]::Loopback, 0)
    $listener.Start()
    try { return ([System.Net.IPEndPoint]$listener.LocalEndpoint).Port } finally { $listener.Stop() }
}
function Invoke-ScriptProcess {
    param([string]$ScriptPath, [string[]]$Arguments = @(), [int]$TimeoutSec = 40)
    $out = Join-Path $Root ('out-' + [guid]::NewGuid().ToString('N') + '.log')
    $err = Join-Path $Root ('err-' + [guid]::NewGuid().ToString('N') + '.log')
    $all = @('-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', $ScriptPath) + $Arguments
    $p = Start-Process -FilePath $Pwsh -ArgumentList $all -WorkingDirectory $Root -WindowStyle Hidden -PassThru -RedirectStandardOutput $out -RedirectStandardError $err
    $deadline = (Get-Date).AddSeconds($TimeoutSec)
    while (-not $p.HasExited -and (Get-Date) -lt $deadline) { Start-Sleep -Milliseconds 150 }
    $timedOut = $false
    if (-not $p.HasExited) {
        $timedOut = $true
        Stop-Process -Id $p.Id -Force -ErrorAction SilentlyContinue
        try { $p.WaitForExit(3000) | Out-Null } catch { }
    }
    $stdout = if (Test-Path $out) { Get-Content -LiteralPath $out -Raw -Encoding UTF8 -ErrorAction SilentlyContinue } else { '' }
    $stderr = if (Test-Path $err) { Get-Content -LiteralPath $err -Raw -Encoding UTF8 -ErrorAction SilentlyContinue } else { '' }
    return [pscustomobject]@{ ExitCode = $(if ($timedOut) { -999 } else { $p.ExitCode }); TimedOut = $timedOut; StdOut = [string]$stdout; StdErr = [string]$stderr }
}
function Write-ProxyConfig {
    param([string]$Mode = 'auto', [int]$WaitSeconds = 2, [int]$WatchIntervalSeconds = 1)
    $path = Join-Path $Root 'config\proxy.json'
    [ordered]@{ mode = $Mode; waitSeconds = $WaitSeconds; watchIntervalSeconds = $WatchIntervalSeconds } | ConvertTo-Json | Set-Content -LiteralPath $path -Encoding UTF8
}
function Read-State {
    $p = Join-Path $Root 'data\runtime-state.json'
    if (-not (Test-Path -LiteralPath $p)) { return $null }
    try { return (Get-Content -LiteralPath $p -Raw -Encoding UTF8 | ConvertFrom-Json) } catch { return $null }
}
function Wait-State {
    param([scriptblock]$Predicate, [int]$TimeoutSec = 12, [string]$Label = 'runtime state')
    $deadline = (Get-Date).AddSeconds($TimeoutSec)
    $last = $null
    while ((Get-Date) -lt $deadline) {
        $last = Read-State
        if ($null -ne $last -and (& $Predicate $last)) { return $last }
        Start-Sleep -Milliseconds 200
    }
    $text = if ($last) { $last | ConvertTo-Json -Depth 4 -Compress } else { '<none>' }
    throw "Timed out waiting for $Label; last=$text"
}
function Invoke-IsoRpc {
    param([string]$Method, [object[]]$Params = @())
    $payload = @{ jsonrpc = '2.0'; id = 'p132'; method = $Method; params = @("token:$script:secret") + @($Params) } | ConvertTo-Json -Depth 10 -Compress
    $r = Invoke-RestMethod -Uri "http://127.0.0.1:$script:rpcPort/jsonrpc" -Method Post -ContentType 'application/json' -Body ([Text.Encoding]::UTF8.GetBytes($payload)) -TimeoutSec 8 -NoProxy
    if ($r.PSObject.Properties.Name -contains 'error' -and $null -ne $r.error) { throw "RPC $Method error: $($r.error.message)" }
    return $r.result
}
function Get-EffectiveProxy {
    $opts = Invoke-IsoRpc -Method 'aria2.getGlobalOption'
    $h = if ($opts.PSObject.Properties.Name -contains 'http-proxy') { [string]$opts.'http-proxy' } else { '' }
    $s = if ($opts.PSObject.Properties.Name -contains 'https-proxy') { [string]$opts.'https-proxy' } else { '' }
    return [pscustomobject]@{ Http = $h.TrimEnd('/'); Https = $s.TrimEnd('/'); Raw = $opts }
}
function Get-Aria2Pid {
    $pf = Join-Path $Root 'data\aria2.pid'
    if (-not (Test-Path -LiteralPath $pf)) { return 0 }
    $raw = (Get-Content -LiteralPath $pf -Raw -ErrorAction SilentlyContinue)
    $n = 0
    if ([int]::TryParse(([string]$raw).Trim(), [ref]$n)) { return $n }
    return 0
}
function Start-FakeCore {
    param([string]$Exe, [string]$ConfigPath, [int]$Port, [switch]$NoListen)
    $dir = Split-Path -Parent $ConfigPath
    New-Item -ItemType Directory -Path $dir -Force | Out-Null
    Set-Content -LiteralPath $ConfigPath -Value "mixed-port: $Port`nmode: rule`n" -Encoding ascii
    $args = @('-f', $ConfigPath)
    if ($NoListen) { $args += '-nolisten' }
    $p = Start-Process -FilePath $Exe -ArgumentList $args -WindowStyle Hidden -PassThru
    $script:processes.Add($p)
    Start-Sleep -Milliseconds 350
    if ($p.HasExited) { throw "fake core exited early ($($p.ExitCode))" }
    if (-not $NoListen) {
        $deadline = (Get-Date).AddSeconds(4)
        while ((Get-Date) -lt $deadline) {
            $c = Get-NetTCPConnection -State Listen -LocalPort $Port -OwningProcess $p.Id -ErrorAction SilentlyContinue
            if ($c) { break }
            Start-Sleep -Milliseconds 100
        }
    }
    return $p
}
function Stop-ProcessSafe {
    param([object]$Process)
    if ($Process -and -not $Process.HasExited) { try { Stop-Process -Id $Process.Id -Force -ErrorAction SilentlyContinue } catch { } }
}
function Stop-IsoService {
    $r = Invoke-ScriptProcess -ScriptPath (Join-Path $Root 'scripts\Stop-FastDownload.ps1') -Arguments @('-Quiet') -TimeoutSec 25
    return $r
}
function Start-IsoService {
    param([string[]]$Arguments = @('-Quiet'), [int]$TimeoutSec = 30)
    return Invoke-ScriptProcess -ScriptPath (Join-Path $Root 'scripts\Start-FastDownload.ps1') -Arguments $Arguments -TimeoutSec $TimeoutSec
}

$helperProc = $null
$mainProc = $null
$slowProc = $null
try {
    New-Item -ItemType Directory -Force -Path (Join-Path $Root 'bin'), (Join-Path $Root 'config'), (Join-Path $Root 'data'), (Join-Path $Root 'downloads'), (Join-Path $Root 'scripts'), (Join-Path $Root 'fake-core') | Out-Null
    Copy-Item (Join-Path $Worktree 'scripts\*.ps1') (Join-Path $Root 'scripts') -Force
    Copy-Item -LiteralPath $Aria2Bin -Destination (Join-Path $Root 'bin\aria2c.exe') -Force
    $script:rpcPort = Get-FreeTcpPort
    $script:secret = [Convert]::ToHexString([System.Security.Cryptography.RandomNumberGenerator]::GetBytes(32)).ToLowerInvariant()
    $downloads = (Join-Path $Root 'downloads') -replace '\\', '/'
    $session = (Join-Path $Root 'data\session.txt') -replace '\\', '/'
    Set-Content -LiteralPath $session -Value '' -Encoding ascii
    $conf = @(
        'enable-rpc=true', 'rpc-listen-all=false', "rpc-listen-port=$($script:rpcPort)", "rpc-secret=$($script:secret)",
        "dir=$downloads", "input-file=$session", "save-session=$session", 'save-session-interval=1', 'continue=true',
        'max-tries=1', 'retry-wait=1', 'timeout=10', 'connect-timeout=5', 'split=1', 'max-connection-per-server=1',
        'min-split-size=1M', 'auto-file-renaming=false', 'allow-overwrite=true', 'file-allocation=none',
        'log-level=error', 'console-log-level=error'
    ) -join "`n"
    Set-Content -LiteralPath (Join-Path $Root 'config\aria2.conf') -Value $conf -Encoding ascii

    $cSrc = @'
#include <winsock2.h>
#include <ws2tcpip.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <windows.h>
int main(int argc, char** argv) {
    char conf[1024] = {0}; int port = 0; int nolisten = 0;
    for (int i = 1; i < argc; i++) {
        if ((strcmp(argv[i], "-f") == 0 || strcmp(argv[i], "--conf") == 0) && i + 1 < argc) { strncpy(conf, argv[i + 1], sizeof(conf) - 1); }
        else if (strcmp(argv[i], "-nolisten") == 0) { nolisten = 1; }
    }
    if (!conf[0]) return 2;
    FILE* f = fopen(conf, "r"); if (!f) return 3;
    char line[512];
    while (fgets(line, sizeof(line), f)) {
        char* p = line; while (*p == ' ' || *p == '\t') p++;
        if (strncmp(p, "mixed-port", 10) == 0) { char* c = strchr(p, ':'); if (c) port = atoi(c + 1); }
    }
    fclose(f);
    if (port <= 0) return 4;
    if (nolisten) { while (1) Sleep(1000); }
    WSADATA w; WSAStartup(MAKEWORD(2, 2), &w);
    SOCKET s = socket(AF_INET, SOCK_STREAM, IPPROTO_TCP); if (s == INVALID_SOCKET) return 5;
    int opt = 1; setsockopt(s, SOL_SOCKET, SO_REUSEADDR, (char*)&opt, sizeof(opt));
    struct sockaddr_in a; memset(&a, 0, sizeof(a)); a.sin_family = AF_INET; a.sin_addr.s_addr = inet_addr("127.0.0.1"); a.sin_port = htons((u_short)port);
    if (bind(s, (struct sockaddr*)&a, sizeof(a)) == SOCKET_ERROR) { closesocket(s); return 6; }
    if (listen(s, SOMAXCONN) == SOCKET_ERROR) { closesocket(s); return 7; }
    while (1) { SOCKET c = accept(s, NULL, NULL); if (c == INVALID_SOCKET) break; closesocket(c); }
    closesocket(s); WSACleanup(); return 0;
}
'@
    $cPath = Join-Path $Root 'fake-core\fakecore.c'
    $coreExe = Join-Path $Root 'fake-core\core.exe'
    Set-Content -LiteralPath $cPath -Value $cSrc -Encoding ASCII
    $gccExit = 1
    if ($Gcc -and (Test-Path -LiteralPath $Gcc)) {
        $gccDir = Split-Path -Parent $Gcc
        $savedPath = $env:PATH
        try {
            $env:PATH = "$gccDir;$env:PATH"
            & $Gcc -O2 -o $coreExe $cPath -lws2_32 2>&1 | Out-Null
            $gccExit = $LASTEXITCODE
        }
        finally { $env:PATH = $savedPath }
    }
    if ($gccExit -ne 0 -or -not (Test-Path $coreExe)) { throw "Failed to compile fake core.exe fixture (gcc exit $gccExit)" }
    $mainConfig = Join-Path $Root 'fake-core\data\clash\config.yaml'
    $helperConfig = Join-Path $Root 'fake-core\data\clashExtra\config.yaml'

    # 1. Residual helper-only + auto mode -> direct immediately, no wait, helper port ignored.
    $helperPort = Get-FreeTcpPort
    $helperProc = Start-FakeCore -Exe $coreExe -ConfigPath $helperConfig -Port $helperPort
    Write-ProxyConfig -Mode auto -WaitSeconds 15 -WatchIntervalSeconds 1
    $sw = [System.Diagnostics.Stopwatch]::StartNew()
    $start = Start-IsoService
    $sw.Stop()
    $st = Read-State
    $eff = if ($start.ExitCode -eq 0) { Get-EffectiveProxy } else { $null }
    $pid1 = Get-Aria2Pid
    $statusJson = (Invoke-ScriptProcess -ScriptPath (Join-Path $Root 'scripts\Get-FastDownloadStatus.ps1') -Arguments @('-Json') -TimeoutSec 15).StdOut | ConvertFrom-Json
    Record 'helper-only residual core ignored; auto starts direct immediately' ($start.ExitCode -eq 0 -and $st.state -eq 'direct' -and $st.mode -eq 'auto' -and $st.reason -eq 'helper-only' -and $eff.Http -eq '' -and $eff.Https -eq '' -and $pid1 -gt 0 -and $sw.Elapsed.TotalSeconds -lt 12) "exit=$($start.ExitCode) elapsed=$([math]::Round($sw.Elapsed.TotalSeconds,1))s state=$($st.state) reason=$($st.reason) helperPort=$helperPort effective='$($eff.Http)'"
    Record 'runtime status exposes mode/state/watcher/effective proxy' ($statusJson.ProxyMode -eq 'auto' -and $statusJson.RuntimeState -eq 'direct' -and $statusJson.WatcherRunning -eq $true -and $statusJson.EffectiveHttpProxy -eq '') "mode=$($statusJson.ProxyMode) state=$($statusJson.RuntimeState) watcher=$($statusJson.WatcherRunning)"
    $logText = Get-Content -LiteralPath (Join-Path $Root 'data\fastdownload-service.log') -Raw -Encoding UTF8
    Record 'service log records helper-only direct decision' ($logText -match 'helper-only' -and $logText -match 'starting direct') 'log contains helper-only/starting direct'
    $stop = Stop-IsoService
    Record 'stop script stops watcher and aria2 and records stopped state' ($stop.ExitCode -eq 0 -and (Get-Aria2Pid) -eq 0 -and (Read-State).state -eq 'stopped' -and -not (Get-Process -Id $pid1 -ErrorAction SilentlyContinue)) "exit=$($stop.ExitCode) state=$((Read-State).state)"

    # 2. Explicit manual direct while main core is healthy still uses direct (no proxy).
    $mainPort1 = Get-FreeTcpPort
    $mainProc = Start-FakeCore -Exe $coreExe -ConfigPath $mainConfig -Port $mainPort1
    Write-ProxyConfig -Mode auto -WaitSeconds 2 -WatchIntervalSeconds 1
    $start = Start-IsoService -Arguments @('-AllowDirect')
    $st = Read-State
    $eff = if ($start.ExitCode -eq 0) { Get-EffectiveProxy } else { $null }
    $warning = (($start.StdOut + "`n" + $start.StdErr) -match 'WARNING: FastDownload is starting without VPN proxy\.')
    Record 'explicit direct mode bypasses healthy proxy and emits warning' ($start.ExitCode -eq 0 -and $warning -and $st.state -eq 'direct' -and $st.mode -eq 'direct' -and $eff.Http -eq '' -and $eff.Https -eq '') "exit=$($start.ExitCode) warning=$warning state=$($st.state) effective='$($eff.Http)'"
    [void](Stop-IsoService)
    Stop-ProcessSafe $mainProc

    # 3. Proxy mode with main core process present but unusable port -> bounded wait, fail closed.
    $unusablePort = Get-FreeTcpPort
    $mainProc = Start-FakeCore -Exe $coreExe -ConfigPath $mainConfig -Port $unusablePort -NoListen
    Write-ProxyConfig -Mode proxy -WaitSeconds 2 -WatchIntervalSeconds 1
    $sw = [System.Diagnostics.Stopwatch]::StartNew()
    $start = Start-IsoService -Arguments @('-Quiet')
    $sw.Stop()
    $st = Read-State
    $logText = Get-Content -LiteralPath (Join-Path $Root 'data\fastdownload-service.log') -Raw -Encoding UTF8
    Record 'proxy mode rejects unusable port with bounded wait and no direct fallback' ($start.ExitCode -ne 0 -and -not $start.TimedOut -and $sw.Elapsed.TotalSeconds -ge 1.5 -and $sw.Elapsed.TotalSeconds -lt 12 -and (Get-Aria2Pid) -eq 0 -and $st.state -eq 'startup-failed' -and $st.mode -eq 'proxy' -and $st.reason -match 'port-not-listening|unhealthy|listener' -and $logText -match 'waiting-proxy' -and $logText -match 'startup-failed') "exit=$($start.ExitCode) timedOut=$($start.TimedOut) elapsed=$([math]::Round($sw.Elapsed.TotalSeconds,1))s state=$($st.state) reason=$($st.reason)"
    Stop-ProcessSafe $mainProc

    # 4. Proxy mode healthy, runtime VPN stop does not fall back to direct; restart with new port rebinds live.
    $pMain1 = Get-FreeTcpPort
    $mainProc = Start-FakeCore -Exe $coreExe -ConfigPath $mainConfig -Port $pMain1
    Write-ProxyConfig -Mode proxy -WaitSeconds 3 -WatchIntervalSeconds 1
    $start = Start-IsoService -Arguments @('-Quiet')
    $st = Read-State
    $eff = if ($start.ExitCode -eq 0) { Get-EffectiveProxy } else { $null }
    $pidA = Get-Aria2Pid
    Record 'proxy mode starts with detected dynamic port' ($start.ExitCode -eq 0 -and $st.state -eq 'proxy' -and $st.source -eq 'flybird-main' -and $st.httpProxy -eq "http://127.0.0.1:$pMain1" -and $eff.Http -eq "http://127.0.0.1:$pMain1" -and $eff.Https -eq "http://127.0.0.1:$pMain1") "port=$pMain1 state=$($st.state) effective='$($eff.Http)'"
    Stop-ProcessSafe $mainProc
    $stWait = Wait-State -Predicate { param($s) $s.state -eq 'waiting-proxy' } -TimeoutSec 8 -Label 'waiting-proxy after VPN stop'
    $effWait = Get-EffectiveProxy
    Record 'proxy mode VPN stop enters waiting-proxy and keeps proxy (no silent direct)' ($stWait.state -eq 'waiting-proxy' -and $effWait.Http -eq "http://127.0.0.1:$pMain1" -and (Get-Aria2Pid) -eq $pidA) "state=$($stWait.state) effective='$($effWait.Http)' pidSame=$((Get-Aria2Pid) -eq $pidA)"
    $pMain2 = Get-FreeTcpPort
    $mainProc = Start-FakeCore -Exe $coreExe -ConfigPath $mainConfig -Port $pMain2
    $stNew = Wait-State -Predicate { param($s) $s.state -eq 'proxy' -and $s.httpProxy -eq "http://127.0.0.1:$pMain2" } -TimeoutSec 10 -Label 'rebind new port'
    $effNew = Get-EffectiveProxy
    Record 'proxy mode dynamic port change rebinds via changeGlobalOption without restart' ($effNew.Http -eq "http://127.0.0.1:$pMain2" -and $effNew.Https -eq "http://127.0.0.1:$pMain2" -and (Get-Aria2Pid) -eq $pidA) "newPort=$pMain2 effective='$($effNew.Http)' pidSame=$((Get-Aria2Pid) -eq $pidA)"
    [void](Stop-IsoService)
    Stop-ProcessSafe $mainProc

    # 5. Auto runtime: active task blocks rebind; after completion rebind; VPN stop -> direct; VPN start new port -> proxy; no restart.
    Write-ProxyConfig -Mode auto -WaitSeconds 2 -WatchIntervalSeconds 1
    $start = Start-IsoService -Arguments @('-Quiet')
    $st = Read-State
    $pidB = Get-Aria2Pid
    Record 'auto mode direct restart baseline for active-task protection' ($start.ExitCode -eq 0 -and $st.state -eq 'direct' -and $pidB -gt 0) "state=$($st.state) pid=$pidB"
    $slowPort = Get-FreeTcpPort
    $slowJs = Join-Path $Root 'slow-server.js'
    $js = @'
const http = require('http');
const port = Number(process.argv[2]);
const size = 2 * 1024 * 1024;
const body = Buffer.alloc(size, 0x5a);
http.createServer((req, res) => {
  if (req.url === '/slow.bin') {
    res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': String(size), 'Accept-Ranges': 'bytes', 'Content-Disposition': 'attachment; filename="slow.bin"' });
    let off = 0;
    const timer = setInterval(() => {
      if (off >= size) return;
      const part = body.subarray(off, Math.min(size, off + 65536));
      off += part.length;
      res.write(part);
      if (off >= size) { clearInterval(timer); res.end(); }
    }, 100);
    req.on('close', () => clearInterval(timer));
  } else { res.writeHead(404).end(); }
}).listen(port, '127.0.0.1');
'@
    Set-Content -LiteralPath $slowJs -Value $js -Encoding ASCII
    $slowProc = Start-Process -FilePath $Node -ArgumentList @($slowJs, [string]$slowPort) -WindowStyle Hidden -PassThru
    $script:processes.Add($slowProc)
    Start-Sleep -Milliseconds 500
    $gid = Invoke-IsoRpc -Method 'aria2.addUri' -Params @(@("http://127.0.0.1:$slowPort/slow.bin"), @{ out = 'slow.bin'; dir = (Join-Path $Root 'downloads') })
    $deadline = (Get-Date).AddSeconds(8)
    while ((Get-Date) -lt $deadline) {
        $t = Invoke-IsoRpc -Method 'aria2.tellStatus' -Params @($gid)
        if ($t.status -eq 'active') { break }
        Start-Sleep -Milliseconds 100
    }
    $pMain3 = Get-FreeTcpPort
    $mainProc = Start-FakeCore -Exe $coreExe -ConfigPath $mainConfig -Port $pMain3
    $stPending = Wait-State -Predicate { param($s) $s.state -eq 'rebind-pending' } -TimeoutSec 8 -Label 'rebind-pending with active task'
    $effPending = Get-EffectiveProxy
    Record 'active download blocks proxy rebind (no network path switch or restart)' ($stPending.state -eq 'rebind-pending' -and $stPending.activeCount -ge 1 -and $effPending.Http -eq '' -and (Get-Aria2Pid) -eq $pidB) "state=$($stPending.state) active=$($stPending.activeCount) effective='$($effPending.Http)' pidSame=$((Get-Aria2Pid) -eq $pidB)"
    $deadline = (Get-Date).AddSeconds(20)
    $complete = $false
    while ((Get-Date) -lt $deadline) {
        $t = Invoke-IsoRpc -Method 'aria2.tellStatus' -Params @($gid)
        if ($t.status -eq 'complete') { $complete = $true; break }
        Start-Sleep -Milliseconds 300
    }
    $stAfterTask = Wait-State -Predicate { param($s) $s.state -eq 'proxy' -and $s.httpProxy -eq "http://127.0.0.1:$pMain3" } -TimeoutSec 12 -Label 'rebind after task completion'
    $effAfter = Get-EffectiveProxy
    Record 'after task completes watcher rebinds to new proxy via changeGlobalOption (same PID)' ($complete -and $effAfter.Http -eq "http://127.0.0.1:$pMain3" -and $effAfter.Https -eq "http://127.0.0.1:$pMain3" -and (Get-Aria2Pid) -eq $pidB) "complete=$complete effective='$($effAfter.Http)' pidSame=$((Get-Aria2Pid) -eq $pidB)"
    Stop-ProcessSafe $mainProc
    $stDirect = Wait-State -Predicate { param($s) $s.state -eq 'direct' -and $s.httpProxy -eq '' } -TimeoutSec 10 -Label 'auto fallback direct after VPN stop'
    $effDirect = Get-EffectiveProxy
    Record 'auto mode VPN stop without active tasks rebinds to direct explicitly' ($effDirect.Http -eq '' -and $effDirect.Https -eq '' -and (Get-Aria2Pid) -eq $pidB -and $stDirect.state -eq 'direct' -and $stDirect.reason -match 'main-core-not-running|helper-only') "state=$($stDirect.state) reason=$($stDirect.reason) effective='$($effDirect.Http)' pidSame=$((Get-Aria2Pid) -eq $pidB)"
    $pMain4 = Get-FreeTcpPort
    $mainProc = Start-FakeCore -Exe $coreExe -ConfigPath $mainConfig -Port $pMain4
    $stProxy = Wait-State -Predicate { param($s) $s.state -eq 'proxy' -and $s.httpProxy -eq "http://127.0.0.1:$pMain4" } -TimeoutSec 10 -Label 'auto rebind after VPN recovery'
    $effProxy = Get-EffectiveProxy
    Record 'auto mode VPN recovery with new port rebinds live (same PID)' ($effProxy.Http -eq "http://127.0.0.1:$pMain4" -and (Get-Aria2Pid) -eq $pidB) "newPort=$pMain4 effective='$($effProxy.Http)' pidSame=$((Get-Aria2Pid) -eq $pidB)"
    [void](Stop-IsoService)
    Stop-ProcessSafe $mainProc
    Stop-ProcessSafe $slowProc

    # 6. Mode helper script + log/status coverage.
    $modeOut = Invoke-ScriptProcess -ScriptPath (Join-Path $Root 'scripts\Set-FastDownloadProxyMode.ps1') -Arguments @('-Mode', 'proxy', '-WaitSeconds', '4', '-WatchIntervalSeconds', '2') -TimeoutSec 15
    $cfgText = Get-Content -LiteralPath (Join-Path $Root 'config\proxy.json') -Raw -Encoding UTF8 | ConvertFrom-Json
    $statusStopped = (Invoke-ScriptProcess -ScriptPath (Join-Path $Root 'scripts\Get-FastDownloadStatus.ps1') -Arguments @('-Json') -TimeoutSec 15).StdOut | ConvertFrom-Json
    $logAll = Get-Content -LiteralPath (Join-Path $Root 'data\fastdownload-service.log') -Raw -Encoding UTF8
    $statesSeen = @()
    foreach ($s in 'waiting-proxy', 'startup-failed', 'direct', 'proxy', 'rebind-pending', 'rebound') { if ($logAll -match [regex]::Escape($s)) { $statesSeen += $s } }
    Record 'mode helper persists explicit strategy and logs cover proxy/direct/waiting/failed/rebind states' ($modeOut.ExitCode -eq 0 -and $cfgText.mode -eq 'proxy' -and [int]$cfgText.waitSeconds -eq 4 -and [int]$cfgText.watchIntervalSeconds -eq 2 -and $statusStopped.ProxyMode -eq 'proxy' -and $statusStopped.WatcherRunning -eq $false -and $statesSeen.Count -ge 5) "mode=$($cfgText.mode) wait=$($cfgText.waitSeconds) interval=$($cfgText.watchIntervalSeconds) statesLogged=$($statesSeen -join ',')"
}
catch {
    Record 'isolated proxy runtime test harness' $false $_.Exception.Message
    Write-Output 'DEBUG state:'; if (Test-Path (Join-Path $Root 'data\runtime-state.json')) { Get-Content (Join-Path $Root 'data\runtime-state.json') -Raw -Encoding UTF8 }
    if (Test-Path (Join-Path $Root 'data\fastdownload-service.log')) { Write-Output 'DEBUG service log tail:'; Get-Content (Join-Path $Root 'data\fastdownload-service.log') -Encoding UTF8 -Tail 30 }
}
finally {
    try { [void](Stop-IsoService) } catch { }
    foreach ($p in $script:processes) { Stop-ProcessSafe $p }
    Start-Sleep -Milliseconds 600
    try { Remove-Item -LiteralPath $Root -Recurse -Force -ErrorAction SilentlyContinue } catch { }
    $failed = @($script:results | Where-Object { -not $_.Ok }).Count
    Write-Output ''
    Write-Output ("Summary: {0} passed, {1} failed" -f ($script:results.Count - $failed), $failed)
    if ($failed -gt 0) { exit 1 }
}
