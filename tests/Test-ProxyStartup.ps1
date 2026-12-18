#requires -Version 7.0
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$ProjectRoot = Split-Path -Parent $PSScriptRoot
. (Join-Path $ProjectRoot 'scripts\Aria2Common.ps1')

$results = @()
function Record {
    param([string]$Name, [bool]$Pass, [string]$Detail = '')
    $script:results += [pscustomobject]@{ Name = $Name; Result = if ($Pass) { 'PASS' } else { 'FAIL' }; Detail = $Detail }
    $color = if ($Pass) { 'Green' } else { 'Red' }
    Write-Host ("[{0}] {1}{2}" -f $(if ($Pass) { 'PASS' } else { 'FAIL' }), $Name, $(if ($Detail) { ' — ' + $Detail } else { '' })) -ForegroundColor $color
}

function New-Settings {
    param([int]$Port = 23456, [switch]$Disabled, [string]$Server = '')
    if (-not $Server) { $Server = "127.0.0.1:$Port" }
    return [pscustomobject]@{
        ProxyEnable = $(if ($Disabled) { 0 } else { 1 })
        ProxyServer = $Server
    }
}

function New-Listener {
    param([int]$Port, [int]$OwnerPid, [string]$Address = '127.0.0.1')
    return [pscustomobject]@{
        LocalAddress = $Address
        LocalPort = $Port
        State = 'Listen'
        OwningProcess = $OwnerPid
    }
}

function New-CoreProcess {
    param([int]$ProcessId, [string]$ConfigPath)
    return [pscustomobject]@{
        ProcessId = $ProcessId
        Name = 'core.exe'
        ExecutablePath = 'D:\FlyBird\core.exe'
        ConfigPath = $ConfigPath
        CommandLine = ('"D:\FlyBird\core.exe" -d "D:\FlyBird\data" -f "' + $ConfigPath + '"')
    }
}

$script:listenerMap = @{}
$script:processMap = @{}
$ListenerProvider = {
    param([int]$Port)
    if ($script:listenerMap.ContainsKey($Port)) { return @($script:listenerMap[$Port]) }
    return @()
}
$ProcessResolver = {
    param([int]$ProcessId)
    if ($script:processMap.ContainsKey($ProcessId)) {
        return [pscustomobject]@{ ProcessName = $script:processMap[$ProcessId]; Path = $(if($script:processMap[$ProcessId] -eq 'core'){'D:\FlyBird\core.exe'}else{'C:\Windows\System32\not-core.exe'}) }
    }
    return [pscustomobject]@{ ProcessName = 'unknown'; Path = 'C:\Windows\System32\unknown.exe' }
}
$TcpTrue = { param($HostName, $Port) $true }

function Invoke-Resolution {
    param(
        [object]$Settings,
        [object[]]$Processes = @(),
        [scriptblock]$ConfigReader = $null,
        [int]$MaxWaitSeconds = 0
    )
    $script:listenerMap = @{}
    $script:processMap = @{}
    if ($Processes.Count -eq 0 -and $null -ne $Settings -and $Settings.ProxyEnable -eq 1) {
        $Processes = @($mainProc)
        if ($null -eq $ConfigReader) { $ConfigReader = $Reader }
    }
    $systemPid = if ($Processes.Count -gt 0) { [int]$Processes[0].ProcessId } else { 5001 }
    if ($null -ne $Settings -and $Settings.ProxyEnable -eq 1) {
        $raw = [string]$Settings.ProxyServer
        if ($raw -match '=') {
            $httpPort = 0
            foreach ($part in $raw.Split(';')) {
                $kv = $part.Split('=', 2)
                if ($kv.Count -eq 2 -and $kv[0].Trim() -ieq 'http') { $httpPort = [int](($kv[1].Trim() -split ':')[-1]) }
            }
            if ($httpPort -gt 0) {
                $script:listenerMap[$httpPort] = New-Listener -Port $httpPort -OwnerPid $systemPid
                $script:processMap[$systemPid] = 'core'
            }
        }
        else {
            $port = [int]($raw -split ':')[-1]
            if ($port -gt 0) {
                $script:listenerMap[$port] = New-Listener -Port $port -OwnerPid $systemPid
                $script:processMap[$systemPid] = 'core'
            }
        }
    }
    foreach ($proc in @($Processes)) {
        $confText = if ($null -ne $ConfigReader) { & $ConfigReader $proc.ConfigPath } else { "mixed-port: 24567`n" }
        $m = [regex]::Match([string]$confText, '(?m)^mixed-port\s*:\s*(\d+)')
        if ($m.Success) {
            $port = [int]$m.Groups[1].Value
            $script:listenerMap[$port] = New-Listener -Port $port -OwnerPid $proc.ProcessId
            $script:processMap[$proc.ProcessId] = 'core'
        }
    }
    return Resolve-FastDownloadProxy -MaxWaitSeconds $MaxWaitSeconds -RetryIntervalMs 0 -SystemProxySettings $Settings -Processes $Processes -ConfigReader $ConfigReader -ProcessResolver $ProcessResolver -TcpTest $TcpTrue -ListenerProvider $ListenerProvider
}

$mainConf = 'C:\Users\test\AppData\Local\com.fnjs.clash\data\clash\config.yaml'
$extraConf = 'C:\Users\test\AppData\Local\com.fnjs.clash\data\clashExtra\config.yaml'
$mainProc = New-CoreProcess -ProcessId 5001 -ConfigPath $mainConf
$extraProc = New-CoreProcess -ProcessId 5002 -ConfigPath $extraConf
$Reader = {
    param([string]$Path)
    if ($Path -like '*clashExtra*') { return "mixed-port: 24568`n" }
    return "mixed-port: 24567`n"
}

# 1. 系统代理正常
try {
    $r = Invoke-Resolution -Settings (New-Settings -Port 23456)
    Record 'system proxy resolves dynamic HTTP/HTTPS' ($r.Source -eq 'system' -and $r.HttpProxy -eq 'http://127.0.0.1:23456' -and $r.HttpsProxy -eq 'http://127.0.0.1:23456') "$($r.HttpProxy) / $($r.HttpsProxy)"
}
catch { Record 'system proxy resolves dynamic HTTP/HTTPS' $false $_.Exception.Message }

# 2. 随机端口变化
try {
    $a = Invoke-Resolution -Settings (New-Settings -Port 23457)
    $b = Invoke-Resolution -Settings (New-Settings -Port 23458)
    Record 'random proxy port changes follow current settings' ($a.HttpPort -eq 23457 -and $b.HttpPort -eq 23458 -and $a.HttpProxy -ne $b.HttpProxy) "$($a.HttpProxy) -> $($b.HttpProxy)"
}
catch { Record 'random proxy port changes follow current settings' $false $_.Exception.Message }

# 3. ProxyEnable=0 回退主 Core
try {
    $r = Invoke-Resolution -Settings (New-Settings -Disabled -Server '127.0.0.1:23456') -Processes @($mainProc) -ConfigReader $Reader
    Record 'ProxyEnable=0 falls back to FlyBird main core' ($r.Source -eq 'flybird-main' -and $r.HttpPort -eq 24567) "$($r.Source) $($r.HttpProxy)"
}
catch { Record 'ProxyEnable=0 falls back to FlyBird main core' $false $_.Exception.Message }

# 4. 主 Core 与 extra Core 同时存在
try {
    $candidate = Get-FastDownloadMainCoreCandidate -Processes @($mainProc, $extraProc) -ConfigReader $Reader
    $r = Invoke-Resolution -Settings (New-Settings -Disabled -Server '127.0.0.1:23456') -Processes @($mainProc, $extraProc) -ConfigReader $Reader
    Record 'main core selected and clashExtra excluded' ($candidate.ProcessId -eq 5001 -and $candidate.ConfigPath -notlike '*clashExtra*' -and $r.HttpPort -eq 24567) "mainPid=$($candidate.ProcessId) port=$($r.HttpPort)"
}
catch { Record 'main core selected and clashExtra excluded' $false $_.Exception.Message }

# 5. 代理端口不存在
try {
    $script:listenerMap = @{}
    $failed = $false
    try {
        Resolve-FastDownloadProxy -MaxWaitSeconds 0 -RetryIntervalMs 0 -SystemProxySettings (New-Settings -Disabled -Server '127.0.0.1:23456') -Processes @($mainProc) -ConfigReader $Reader -ProcessResolver $ProcessResolver -TcpTest $TcpTrue -ListenerProvider $ListenerProvider | Out-Null
    }
    catch { $failed = $_.Exception.Message -match 'No listener|No healthy' }
    Record 'missing proxy port is rejected' $failed
}
catch { Record 'missing proxy port is rejected' $false $_.Exception.Message }

# 6. 监听进程身份不正确
try {
    $script:listenerMap = @{}
    $script:processMap = @{}
    $script:listenerMap[24567] = New-Listener -Port 24567 -OwnerPid 5001
    $script:processMap[5001] = 'not-core'
    $failed = $false
    try {
        Resolve-FastDownloadProxy -MaxWaitSeconds 0 -RetryIntervalMs 0 -SystemProxySettings (New-Settings -Disabled -Server '127.0.0.1:23456') -Processes @($mainProc) -ConfigReader $Reader -ProcessResolver $ProcessResolver -TcpTest $TcpTrue -ListenerProvider $ListenerProvider | Out-Null
    }
    catch { $failed = $_.Exception.Message -match 'not an allowed|No healthy' }
    Record 'wrong listener process is rejected' $failed
}
catch { Record 'wrong listener process is rejected' $false $_.Exception.Message }

# 7-9. 5s/20s/30s 等待行为（虚拟时钟）
function Invoke-WaitCase {
    param([int]$ReadyAt, [int]$MaxWaitSeconds)
    $script:testNow = [datetime]'2026-01-01T00:00:00'
    $script:testStart = $script:testNow
    $script:testAttempts = 0
    $now = { $script:testNow }
    $sleep = { param($Milliseconds) $script:testNow = $script:testNow.AddMilliseconds($Milliseconds) }
    $attempt = {
        $script:testAttempts++
        if ($script:testNow -ge $script:testStart.AddSeconds($ReadyAt)) { return [pscustomobject]@{ Ready = $true } }
        throw 'not ready'
    }
    try {
        $value = Wait-FastDownloadProxy -Attempt $attempt -MaxWaitSeconds $MaxWaitSeconds -RetryIntervalMs 1000 -SleepAction $sleep -GetNow $now
        return [pscustomobject]@{ Success = $true; Attempts = $script:testAttempts; Value = $value }
    }
    catch {
        return [pscustomobject]@{ Success = $false; Attempts = $script:testAttempts; Error = $_.Exception.Message }
    }
}
try {
    $w5 = Invoke-WaitCase -ReadyAt 5 -MaxWaitSeconds 30
    Record 'VPN ready after 5s succeeds' ($w5.Success -and $w5.Attempts -eq 6) "attempts=$($w5.Attempts)"
}
catch { Record 'VPN ready after 5s succeeds' $false $_.Exception.Message }
try {
    $w20 = Invoke-WaitCase -ReadyAt 20 -MaxWaitSeconds 30
    Record 'VPN ready after 20s succeeds' ($w20.Success -and $w20.Attempts -eq 21) "attempts=$($w20.Attempts)"
}
catch { Record 'VPN ready after 20s succeeds' $false $_.Exception.Message }
try {
    $w30 = Invoke-WaitCase -ReadyAt 31 -MaxWaitSeconds 30
    Record 'VPN unavailable after 30s fails closed' ((-not $w30.Success) -and $w30.Attempts -eq 31 -and $w30.Error -match 'within 30s') "attempts=$($w30.Attempts)"
}
catch { Record 'VPN unavailable after 30s fails closed' $false $_.Exception.Message }

# 10. 格式/地址/端口/歧义输入
try {
    $socks = Get-FastDownloadSystemProxy -Settings ([pscustomobject]@{ ProxyEnable = 1; ProxyServer = 'socks=127.0.0.1:1080' })
    $pac = Get-FastDownloadSystemProxy -Settings ([pscustomobject]@{ ProxyEnable = 0; ProxyServer = '127.0.0.1:23456'; AutoConfigURL = 'http://127.0.0.1/pac.js' })
    $remote = ConvertTo-FastDownloadProxyEndpoint -Value '192.0.2.10:8080'
    $ipv6 = ConvertTo-FastDownloadProxyEndpoint -Value '[::1]:23456'
    $badPort = ConvertTo-FastDownloadProxyEndpoint -Value '127.0.0.1:70000'
    Record 'invalid/socks/pac/remote/bad port are rejected' ((-not $socks.Available) -and (-not $pac.Available) -and ($null -eq $remote) -and ($null -eq $badPort) -and ($ipv6.Address -eq 'http://[::1]:23456')) "socks=$($socks.Reason); pac=$($pac.Reason)"
}
catch { Record 'invalid/socks/pac/remote/bad port are rejected' $false $_.Exception.Message }
try {
    $failed = $false
    try { Get-FastDownloadMainCoreCandidate -Processes @($mainProc, $mainProc) -ConfigReader $Reader | Out-Null }
    catch { $failed = $_.Exception.Message -match 'ambiguous' }
    Record 'ambiguous main cores are rejected' $failed
}
catch { Record 'ambiguous main cores are rejected' $false $_.Exception.Message }
try {
    $separate = Get-FastDownloadSystemProxy -Settings ([pscustomobject]@{ ProxyEnable = 1; ProxyServer = 'http=127.0.0.1:26472;https=127.0.0.1:26473' })
    Record 'protocol-specific system proxies are parsed separately' ($separate.Available -and $separate.HttpEndpoint.Port -eq 26472 -and $separate.HttpsEndpoint.Port -eq 26473)
}
catch { Record 'protocol-specific system proxies are parsed separately' $false $_.Exception.Message }
try {
    $compare = Test-FastDownloadProxyOption -Options ([pscustomobject]@{ 'http-proxy' = 'http://127.0.0.1:23456/'; 'https-proxy' = 'http://127.0.0.1:23456/' }) -ExpectedHttpProxy 'http://127.0.0.1:23456' -ExpectedHttpsProxy 'http://127.0.0.1:23456'
    Record 'effective proxy comparison normalizes trailing slash' ($compare.Matches) "actual=$($compare.ActualHttp)"
}
catch { Record 'effective proxy comparison normalizes trailing slash' $false $_.Exception.Message }

# === Isolated aria2 / Start-FastDownload tests ===
$Aria2Source = if ($env:FD_ARIA2_BIN) { $env:FD_ARIA2_BIN } else { Join-Path $env:LOCALAPPDATA 'FastDownload\bin\aria2c.exe' }
$Pwsh = (Get-Command pwsh -ErrorAction Stop).Source
if (-not (Test-Path -LiteralPath $Aria2Source)) { throw "aria2c.exe not found for isolated tests: $Aria2Source" }

function Get-FreeTcpPort {
    $listener = [System.Net.Sockets.TcpListener]::new([System.Net.IPAddress]::Loopback, 0)
    $listener.Start()
    $port = ([System.Net.IPEndPoint]$listener.LocalEndpoint).Port
    $listener.Stop()
    return $port
}

function New-IsolatedRoot {
    param([int]$RpcPort, [string]$Secret = 'proxy-test-secret')
    $dir = Join-Path ([System.IO.Path]::GetTempPath()) ('fd-proxy-e2e-' + [guid]::NewGuid().ToString('N'))
    foreach ($sub in @('scripts', 'bin', 'config', 'downloads')) {
        New-Item -ItemType Directory -Path (Join-Path $dir $sub) -Force | Out-Null
    }
    Copy-Item -Path (Join-Path $ProjectRoot 'scripts\*.ps1') -Destination (Join-Path $dir 'scripts') -Force
    Copy-Item -LiteralPath $Aria2Source -Destination (Join-Path $dir 'bin\aria2c.exe') -Force
    $conf = @(
        'enable-rpc=true',
        'rpc-listen-all=false',
        "rpc-listen-port=$RpcPort",
        "rpc-secret=$Secret",
        ('dir=' + ((Join-Path $dir 'downloads') -replace '\\', '/')),
        'continue=true',
        'max-tries=1',
        'log-level=error'
    ) -join "`n"
    Set-Content -LiteralPath (Join-Path $dir 'config\aria2.conf') -Value $conf -Encoding UTF8
    return [pscustomobject]@{ Root = $dir; RpcPort = $RpcPort; Secret = $Secret }
}

function Invoke-IsolatedStart {
    param([object]$Iso, [switch]$AllowDirect, [switch]$StaleEnv)
    $stdout = Join-Path $Iso.Root 'start.stdout.txt'
    $stderr = Join-Path $Iso.Root 'start.stderr.txt'
    $oldHttp = $env:HTTP_PROXY
    $oldHttps = $env:HTTPS_PROXY
    if ($StaleEnv) {
        $env:HTTP_PROXY = 'http://127.0.0.1:1'
        $env:HTTPS_PROXY = 'http://127.0.0.1:1'
    }
    try {
        $args = @('-NoProfile', '-NonInteractive', '-File', (Join-Path $Iso.Root 'scripts\Start-FastDownload.ps1'), '-Quiet')
        if ($AllowDirect) { $args += '-AllowDirect' }
        $p = Start-Process -FilePath $Pwsh -ArgumentList $args -WorkingDirectory $Iso.Root -WindowStyle Hidden -PassThru -RedirectStandardOutput $stdout -RedirectStandardError $stderr
        $p.WaitForExit()
        return [pscustomobject]@{
            ExitCode = $p.ExitCode
            StdOut = if (Test-Path -LiteralPath $stdout) { Get-Content -LiteralPath $stdout -Raw } else { '' }
            StdErr = if (Test-Path -LiteralPath $stderr) { Get-Content -LiteralPath $stderr -Raw } else { '' }
        }
    }
    finally {
        $env:HTTP_PROXY = $oldHttp
        $env:HTTPS_PROXY = $oldHttps
    }
}

function Get-IsolatedPid {
    param([object]$Iso)
    $pidFile = Join-Path $Iso.Root 'data\aria2.pid'
    if (-not (Test-Path -LiteralPath $pidFile)) { return 0 }
    return [int](Get-Content -LiteralPath $pidFile -Raw).Trim()
}

function Stop-Isolated {
    param([object]$Iso)
    try { Invoke-Aria2Rpc -Method 'aria2.shutdown' -Secret $Iso.Secret -Port $Iso.RpcPort -TimeoutSec 2 | Out-Null } catch {}
    Start-Sleep -Milliseconds 300
    $procId = Get-IsolatedPid -Iso $Iso
    if ($procId -gt 0) {
        for ($i = 0; $i -lt 50; $i++) {
            $p = Get-Process -Id $procId -ErrorAction SilentlyContinue
            if (-not $p) { break }
            if ($i -eq 0) { try { Stop-Process -Id $procId -Force -ErrorAction SilentlyContinue } catch {} }
            Start-Sleep -Milliseconds 100
        }
    }
    for ($i = 0; $i -lt 50; $i++) {
        if (-not (Test-Path -LiteralPath $Iso.Root)) { return }
        try { Remove-Item -LiteralPath $Iso.Root -Recurse -Force -ErrorAction Stop; return } catch { Start-Sleep -Milliseconds 100 }
    }
}

$realProxy = Get-FastDownloadSystemProxy
if (-not $realProxy.Available) { throw 'The isolated E2E tests require the current Windows system proxy to be available.' }

# 11. 显式 -AllowDirect
$iso = $null
try {
    $iso = New-IsolatedRoot -RpcPort (Get-FreeTcpPort)
    $run = Invoke-IsolatedStart -Iso $iso -AllowDirect -StaleEnv
    if ($run.ExitCode -ne 0) { throw "start failed: $($run.StdErr)" }
    $opts = Invoke-Aria2Rpc -Method 'aria2.getGlobalOption' -Secret $iso.Secret -Port $iso.RpcPort -TimeoutSec 3
    $direct = Test-FastDownloadProxyOption -Options $opts -ExpectedHttpProxy '' -ExpectedHttpsProxy ''
    Record 'AllowDirect emits warning and disables both proxies' ($run.StdOut + $run.StdErr -match 'WARNING: FastDownload is starting without VPN proxy\.' -and $direct.Matches -and -not $opts.'http-proxy' -and -not $opts.'https-proxy') "warning=$($run.StdOut -match 'WARNING:') http=[$($opts.'http-proxy')]"
}
catch { Record 'AllowDirect emits warning and disables both proxies' $false $_.Exception.Message }
finally { if ($iso) { Stop-Isolated -Iso $iso } }

# 12. 正常启动 + 命令行覆盖旧 Process 环境 + RPC 生效值
$iso = $null
try {
    $iso = New-IsolatedRoot -RpcPort (Get-FreeTcpPort)
    $run = Invoke-IsolatedStart -Iso $iso -StaleEnv
    if ($run.ExitCode -ne 0) { throw "start failed: $($run.StdErr)" }
    $opts = Invoke-Aria2Rpc -Method 'aria2.getGlobalOption' -Secret $iso.Secret -Port $iso.RpcPort -TimeoutSec 3
    $cmp = Test-FastDownloadProxyOption -Options $opts -ExpectedHttpProxy $realProxy.HttpEndpoint.Address -ExpectedHttpsProxy $realProxy.HttpsEndpoint.Address
    Record 'CLI proxy overrides stale HTTP_PROXY/HTTPS_PROXY' ($cmp.Matches) "effective HTTP=$($cmp.ActualHttp) HTTPS=$($cmp.ActualHttps)"
    Record 'RPC reports both effective proxy options' ($opts.'http-proxy' -and $opts.'https-proxy' -and $opts.'http-proxy' -ne 'http://127.0.0.1:1') "HTTP=$($opts.'http-proxy') HTTPS=$($opts.'https-proxy')"
    $before = Get-IsolatedPid -Iso $iso
    $run2 = Invoke-IsolatedStart -Iso $iso
    $after = Get-IsolatedPid -Iso $iso
    $version = Invoke-Aria2Rpc -Method 'aria2.getVersion' -Secret $iso.Secret -Port $iso.RpcPort -TimeoutSec 3
    Record 'existing aria2 is not restarted' ($run2.ExitCode -eq 0 -and $before -gt 0 -and $before -eq $after -and $version.version) "pid=$before->$after"
}
catch { Record 'CLI proxy overrides stale HTTP_PROXY/HTTPS_PROXY' $false $_.Exception.Message }
finally { if ($iso) { Stop-Isolated -Iso $iso } }

# 13. 已有 aria2 代理不一致只警告、不重启
$iso = $null
$proc = $null
try {
    $iso = New-IsolatedRoot -RpcPort (Get-FreeTcpPort)
    $conf = Join-Path $iso.Root 'config\aria2.conf'
    $p = Start-Process -FilePath (Join-Path $iso.Root 'bin\aria2c.exe') -ArgumentList @("--conf-path=$conf", '--http-proxy=http://127.0.0.1:1', '--https-proxy=http://127.0.0.1:1') -WorkingDirectory $iso.Root -WindowStyle Hidden -PassThru
    $proc = $p
    $deadline = (Get-Date).AddSeconds(15)
    while ((Get-Date) -lt $deadline) {
        try { Invoke-Aria2Rpc -Method 'aria2.getVersion' -Secret $iso.Secret -Port $iso.RpcPort -TimeoutSec 1 | Out-Null; break } catch { Start-Sleep -Milliseconds 200 }
    }
    New-Item -ItemType Directory -Path (Join-Path $iso.Root 'data') -Force | Out-Null
    Set-Content -LiteralPath (Join-Path $iso.Root 'data\aria2.pid') -Value $p.Id -Encoding utf8 -NoNewline
    $run = Invoke-IsolatedStart -Iso $iso
    $alive = -not $p.HasExited
    $warning = ($run.StdOut + $run.StdErr) -match 'does not match the current VPN proxy'
    Record 'proxy mismatch only warns and does not restart' ($run.ExitCode -eq 0 -and $alive -and $warning) "exit=$($run.ExitCode) alive=$alive warning=$warning"
    if (-not $p.HasExited) { try { Stop-Process -Id $p.Id -Force -ErrorAction SilentlyContinue } catch {} }
}
catch { Record 'proxy mismatch only warns and does not restart' $false $_.Exception.Message }
finally {
    if ($proc -and -not $proc.HasExited) { try { Stop-Process -Id $proc.Id -Force -ErrorAction SilentlyContinue } catch {} }
    if ($iso) {
        try { Remove-Item -LiteralPath (Join-Path $iso.Root 'data\aria2.pid') -Force -ErrorAction SilentlyContinue } catch {}
        Stop-Isolated -Iso $iso
    }
}

$failed = @($results | Where-Object { $_.Result -eq 'FAIL' })
Write-Host ''
Write-Host ("Summary: {0} passed, {1} failed" -f ($results.Count - $failed.Count), $failed.Count) -ForegroundColor $(if ($failed.Count) { 'Red' } else { 'Green' })
if ($failed.Count -gt 0) { exit 1 }
exit 0
