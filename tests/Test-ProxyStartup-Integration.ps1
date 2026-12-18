#requires -Version 7.0
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$ProjectRoot = Split-Path -Parent $PSScriptRoot
. (Join-Path $ProjectRoot 'scripts\Aria2Common.ps1')
$RealProxy = Get-FastDownloadSystemProxy
if (-not $RealProxy.Available) { throw 'Integration tests require the current Windows system proxy.' }
$Aria2Source = if ($env:FD_ARIA2_BIN) { $env:FD_ARIA2_BIN } else { Join-Path $env:LOCALAPPDATA 'FastDownload\bin\aria2c.exe' }
$Pwsh = (Get-Command pwsh -ErrorAction Stop).Source
if (-not (Test-Path -LiteralPath $Aria2Source)) { throw "aria2c.exe not found: $Aria2Source" }
$results = @()
function Record { param([string]$Name,[bool]$Pass,[string]$Detail='') $script:results += [pscustomobject]@{Name=$Name;Result=if($Pass){'PASS'}else{'FAIL'};Detail=$Detail}; Write-Host ("[{0}] {1}{2}" -f $(if($Pass){'PASS'}else{'FAIL'}),$Name,$(if($Detail){' — '+$Detail}else{''})) -ForegroundColor $(if($Pass){'Green'}else{'Red'}) }
function Get-FreePort { $l=[System.Net.Sockets.TcpListener]::new([System.Net.IPAddress]::Loopback,0); $l.Start(); $p=([System.Net.IPEndPoint]$l.LocalEndpoint).Port; $l.Stop(); return $p }
function New-IsoRoot {
    param([int]$RpcPort,[string]$Prefix='fd-int',[switch]$NoOverride)
    $dir = Join-Path ([System.IO.Path]::GetTempPath()) ($Prefix + '-' + [guid]::NewGuid().ToString('N'))
    foreach($s in @('scripts','bin','config','downloads')){ New-Item -ItemType Directory -Path (Join-Path $dir $s) -Force | Out-Null }
    Copy-Item -Path (Join-Path $ProjectRoot 'scripts\*.ps1') -Destination (Join-Path $dir 'scripts') -Force
    Copy-Item -LiteralPath $Aria2Source -Destination (Join-Path $dir 'bin\aria2c.exe') -Force
    $conf = @('enable-rpc=true','rpc-listen-all=false',"rpc-listen-port=$RpcPort",'rpc-secret=int-secret',('dir='+((Join-Path $dir 'downloads') -replace '\\','/')),'continue=true','max-tries=1','log-level=error')
    if ($NoOverride) { $conf += 'log-level=this-is-not-a-valid-level' }
    Set-Content -LiteralPath (Join-Path $dir 'config\aria2.conf') -Value ($conf -join "`n") -Encoding UTF8
    return [pscustomobject]@{Root=$dir;RpcPort=$RpcPort;Secret='int-secret';State=Join-Path $dir 'proxy-state.txt';Counter=Join-Path $dir 'proxy-counter.txt'}
}
function Add-ProxyOverride {
    param([object]$Iso)
    $code = @'
function Get-FastDownloadProxyAttempt {
    param($SystemProxySettings,$Processes,$ConfigReader,$ProcessResolver,$TcpTest,$ListenerProvider,$AllowedProcessNames=@('core'))
    $statePath = '__STATE__'
    $counterPath = '__COUNTER__'
    $state = if (Test-Path -LiteralPath $statePath) { (Get-Content -LiteralPath $statePath -Raw).Trim() } else { 'not-ready' }
    if ($state -eq 'ready') {
        return [pscustomobject]@{ HttpProxy='http://127.0.0.1:23456'; HttpsProxy='http://127.0.0.1:23456'; HttpPort=23456; HttpsPort=23456; Source='fixture'; Pid=1; ProcessName='fixture' }
    }
    if ($state -like 'sequence:*') {
        $ports = @($state.Substring(9).Split(','))
        $idx = 0
        if (Test-Path -LiteralPath $counterPath) { $idx = [int](Get-Content -LiteralPath $counterPath -Raw).Trim() }
        if ($idx -ge $ports.Count) { $idx = $ports.Count - 1 }
        Set-Content -LiteralPath $counterPath -Value ($idx + 1) -Encoding ascii
        $p = $ports[$idx]
        if ($p -eq 'not-ready') { throw 'fixture VPN not ready' }
        $port = [int]$p
        return [pscustomobject]@{ HttpProxy=("http://127.0.0.1:$port"); HttpsProxy=("http://127.0.0.1:$port"); HttpPort=$port; HttpsPort=$port; Source='fixture'; Pid=1; ProcessName='fixture' }
    }
    throw 'fixture VPN not ready'
}
'@
    $code = $code.Replace('__STATE__', $Iso.State).Replace('__COUNTER__', $Iso.Counter)
    Add-Content -LiteralPath (Join-Path $Iso.Root 'scripts\Aria2Common.ps1') -Value $code -Encoding UTF8
}
function Invoke-IsoStart {
    param([object]$Iso,[switch]$AllowDirect,[int]$TimeoutSeconds=0,[switch]$NoProxyEnv,[switch]$Wait)
    $out=Join-Path $Iso.Root 'start.out'; $err=Join-Path $Iso.Root 'start.err'
    $old=@{HTTP=$env:HTTP_PROXY;HTTPS=$env:HTTPS_PROXY;ALL=$env:ALL_PROXY;NO=$env:NO_PROXY}
    if ($NoProxyEnv) { $env:HTTP_PROXY='http://127.0.0.1:1'; $env:HTTPS_PROXY='http://127.0.0.1:1'; $env:NO_PROXY=$null }
    try {
        $argLine = '-NoProfile -NonInteractive -File "' + (Join-Path $Iso.Root 'scripts\Start-FastDownload.ps1') + '" -Quiet'
        if ($AllowDirect) { $argLine += ' -AllowDirect' }
        if ($TimeoutSeconds -gt 0) { $argLine += " -ProxyWaitTimeoutSeconds $TimeoutSeconds" }
        $p = Start-Process -FilePath $Pwsh -ArgumentList $argLine -WorkingDirectory $Iso.Root -WindowStyle Hidden -PassThru -RedirectStandardOutput $out -RedirectStandardError $err
        if ($Wait) { $p.WaitForExit(); $code=$p.ExitCode } else { $code=$null }
        return [pscustomobject]@{Process=$p;ExitCode=$code;StdOut=$(if(Test-Path $out){Get-Content $out -Raw}else{''});StdErr=$(if(Test-Path $err){Get-Content $err -Raw}else{''})}
    }
    finally { $env:HTTP_PROXY=$old.HTTP; $env:HTTPS_PROXY=$old.HTTPS; $env:ALL_PROXY=$old.ALL; $env:NO_PROXY=$old.NO }
}
function Get-IsoPid { param($Iso) $f=Join-Path $Iso.Root 'data\aria2.pid'; if(Test-Path $f){return [int](Get-Content $f -Raw).Trim()}; return 0 }
function Stop-Iso {
    param($Iso)
    try { Invoke-Aria2Rpc -Method 'aria2.shutdown' -Secret $Iso.Secret -Port $Iso.RpcPort -TimeoutSec 2 | Out-Null } catch {}
    Start-Sleep -Milliseconds 250
    $id=Get-IsoPid $Iso
    if($id -gt 0){ $p=Get-Process -Id $id -ErrorAction SilentlyContinue; if($p){try{$p.Kill()}catch{}} }
    for($i=0;$i -lt 50;$i++){ if(-not(Test-Path $Iso.Root)){break}; try{Remove-Item -LiteralPath $Iso.Root -Recurse -Force -ErrorAction Stop;break}catch{Start-Sleep -Milliseconds 100} }
}
function Test-Options { param($Iso) return Invoke-Aria2Rpc -Method 'aria2.getGlobalOption' -Secret $Iso.Secret -Port $Iso.RpcPort -TimeoutSec 3 }

# 19/20 path spaces and Chinese
foreach($case in @(@{n=19;name='spaced';prefix='FD Phase112 Space Test'},@{n=20;name='chinese';prefix='FD 中文 路径 Test'})) {
    $iso=$null
    try {
        $iso=New-IsoRoot -RpcPort (Get-FreePort) -Prefix $case.prefix
        $run=Invoke-IsoStart -Iso $iso -Wait
        if($run.ExitCode -ne 0){throw "exit=$($run.ExitCode) $($run.StdErr)"}
        $v=Invoke-Aria2Rpc -Method 'aria2.getVersion' -Secret $iso.Secret -Port $iso.RpcPort -TimeoutSec 3
        $o=Test-Options $iso
        Record ("$($case.n). path $($case.name) launches real aria2") ($v.version -and $o.'http-proxy' -and $o.'https-proxy') "version=$($v.version)"
    } catch { Record ("$($case.n). path $($case.name) launches real aria2") $false $_.Exception.Message }
    finally { if($iso){Stop-Iso $iso} }
}

# 21 VPN ready after 45s (real Start wait, fixture proxy)
$iso=$null
try {
    $iso=New-IsoRoot -RpcPort (Get-FreePort); Add-ProxyOverride $iso
    Set-Content -LiteralPath $iso.State -Value 'not-ready' -Encoding ascii
    $run=Invoke-IsoStart -Iso $iso
    Start-Sleep -Seconds 2
    if($run.Process.HasExited){throw 'start exited before VPN became ready'}
    Start-Sleep -Seconds 43
    Set-Content -LiteralPath $iso.State -Value 'ready' -Encoding ascii
    $run.Process.WaitForExit()
    $code=$run.Process.ExitCode
    $pidFile=Get-IsoPid $iso
    if($code -ne 0 -or $pidFile -le 0){throw "exit=$code pid=$pidFile $($run.StdErr)"}
    Record '21. VPN ready after 45s starts aria2' $true "pid=$pidFile"
} catch { Record '21. VPN ready after 45s starts aria2' $false $_.Exception.Message }
finally { if($iso){Stop-Iso $iso} }

# 22 continuous wait backoff and 30s log cap (virtual clock)
try {
    $script:vnow=[datetime]'2026-01-01T00:00:00'; $script:vstart=$script:vnow; $script:waits=@(); $script:logs=@(); $ok=$false
    $attempt={ $script:ok=true; if($script:vnow -ge $script:vstart.AddSeconds(42)){return [pscustomobject]@{HttpProxy='ok'}}; throw 'not ready' }
    $sleep={ param($ms) $script:waits += [int]($ms/1000); $script:vnow=$script:vnow.AddMilliseconds($ms) }
    $now={ $script:vnow }
    $log={ param($m) $script:logs += [int](($script:vnow-$script:vstart).TotalSeconds) }
    $r=Wait-FastDownloadProxyForStart -Attempt $attempt -TimeoutSeconds 50 -OnWait $log -SleepAction $sleep -GetNow $now
    Record '22. continuous wait uses 1/2/5/10/10 backoff and logs at most every 30s' ($r.HttpProxy -eq 'ok' -and ($script:waits -contains 1) -and ($script:waits -contains 2) -and ($script:waits -contains 5) -and ($script:waits -contains 10) -and (($script:logs.Count -le 2))) "waits=$($script:waits -join ',') logs=$($script:logs -join ',')"
} catch { Record '22. continuous wait uses 1/2/5/10/10 backoff and logs at most every 30s' $false $_.Exception.Message }

# 23 manual stop waiting Start (no aria2 spawned)
$iso=$null; $run=$null
try {
    $iso=New-IsoRoot -RpcPort (Get-FreePort); Add-ProxyOverride $iso; Set-Content -LiteralPath $iso.State -Value 'not-ready' -Encoding ascii
    $run=Invoke-IsoStart -Iso $iso
    Start-Sleep -Seconds 2
    if($run.Process.HasExited){throw 'start exited while proxy was unavailable'}
    try { $run.Process.Kill() } catch {}
    Start-Sleep -Milliseconds 400
    $pidFile=Get-IsoPid $iso
    Record '23. manual stop during wait leaves no aria2' ((Get-Process -Id $run.Process.Id -ErrorAction SilentlyContinue) -eq $null -and $pidFile -eq 0) "pidFile=$pidFile"
} catch { Record '23. manual stop during wait leaves no aria2' $false $_.Exception.Message }
finally { if($iso){Stop-Iso $iso} }

# 24 timeout exits safely
$iso=$null
try {
    $iso=New-IsoRoot -RpcPort (Get-FreePort); Add-ProxyOverride $iso; Set-Content -LiteralPath $iso.State -Value 'not-ready' -Encoding ascii
    $run=Invoke-IsoStart -Iso $iso -TimeoutSeconds 2 -Wait
    Record '24. ProxyWaitTimeoutSeconds exits safely without aria2' ($run.ExitCode -ne 0 -and (Get-IsoPid $iso) -eq 0) "exit=$($run.ExitCode)"
} catch { Record '24. ProxyWaitTimeoutSeconds exits safely without aria2' $false $_.Exception.Message }
finally { if($iso){Stop-Iso $iso} }

# 25/26 fake RPC listener ownership
$listenerProc=$null; $ownProc=$null
try {
    $port=Get-FreePort
    $listenerCode = '$l=[System.Net.Sockets.TcpListener]::new([System.Net.IPAddress]::Loopback,' + $port + '); $l.Start(); Start-Sleep -Seconds 20'
    $listenerProc=Start-Process -FilePath $Pwsh -ArgumentList ('-NoProfile -Command "' + $listenerCode + '"') -PassThru -WindowStyle Hidden
    Start-Sleep -Milliseconds 500
    $ownProc=Start-Process -FilePath $Pwsh -ArgumentList '-NoProfile -Command "Start-Sleep -Seconds 20"' -PassThru -WindowStyle Hidden
    $ownership=Test-FastDownloadProcessOwnsListener -Process $ownProc -Port $port -ExpectedPath $ownProc.Path
    $ownStill= -not $ownProc.HasExited
    Record '25. RPC port owned by another process is detected as not owned' ((-not $ownership.OwnsListener) -and $ownership.ListenerExists -and $ownership.OwnerPid -ne $ownProc.Id) "owner=$($ownership.OwnerPid) own=$($ownProc.Id)"
    Record '26. RPC listener PID mismatch does not stop the external listener' ($ownStill -and (-not $listenerProc.HasExited)) "ownAlive=$ownStill listenerAlive=$(-not $listenerProc.HasExited)"
} catch { Record '25. RPC port owned by another process is detected as not owned' $false $_.Exception.Message; Record '26. RPC listener PID mismatch does not stop the external listener' $false $_.Exception.Message }
finally { foreach($p in @($listenerProc,$ownProc)){ if($p -and -not $p.HasExited){try{$p.Kill()}catch{}} } }

# 27 cleanup only own process
$p1=$null; $p2=$null
try {
    $p1=Start-Process -FilePath $Pwsh -ArgumentList '-NoProfile -Command "Start-Sleep -Seconds 20"' -PassThru -WindowStyle Hidden
    $p2=Start-Process -FilePath $Pwsh -ArgumentList '-NoProfile -Command "Start-Sleep -Seconds 20"' -PassThru -WindowStyle Hidden
    $stop=Stop-FastDownloadOwnedProcess -Process $p1 -ExpectedPath $p1.Path
    Start-Sleep -Milliseconds 200
    Record '27. cleanup kills only the owned process object' ($stop.Stopped -and $p1.HasExited -and -not $p2.HasExited) "p1=$($p1.HasExited) p2=$($p2.HasExited)"
} catch { Record '27. cleanup kills only the owned process object' $false $_.Exception.Message }
finally { foreach($p in @($p1,$p2)){ if($p -and -not $p.HasExited){try{$p.Kill()}catch{}} } }

# 28 proxy changes while waiting (virtual wait)
try {
    $script:vnow=[datetime]'2026-01-01T00:00:00'; $script:vs=$script:vnow; $script:waits=@(); $script:n=0
    $attempt={ $script:n++; if($script:n -ge 3){return [pscustomobject]@{HttpProxy='http://127.0.0.1:29999'}}; throw 'not ready' }
    $sleep={ param($ms) $script:waits += [int]($ms/1000); $script:vnow=$script:vnow.AddMilliseconds($ms) }; $now={ $script:vnow }
    $r=Wait-FastDownloadProxyForStart -Attempt $attempt -TimeoutSeconds 30 -SleepAction $sleep -GetNow $now
    Record '28. proxy appearing before start is re-discovered' ($r.HttpProxy -match '29999' -and $script:n -eq 3) "attempts=$($script:n)"
} catch { Record '28. proxy appearing before start is re-discovered' $false $_.Exception.Message }

# 29 proxy changes after startup: fixture sequence old/new/stable; Start cleans own and retries
$iso=$null
try {
    $iso=New-IsoRoot -RpcPort (Get-FreePort); Add-ProxyOverride $iso
    Set-Content -LiteralPath $iso.State -Value 'sequence:23456,23457,23456,23456' -Encoding ascii
    $run=Invoke-IsoStart -Iso $iso -Wait
    $pidFile=Get-IsoPid $iso
    Record '29. proxy change after start cleans owned aria2 and retries' ($run.ExitCode -eq 0 -and $pidFile -gt 0 -and (Test-Path (Join-Path $iso.Root 'data\aria2.stdout.log'))) "exit=$($run.ExitCode) pid=$pidFile"
} catch { Record '29. proxy change after start cleans owned aria2 and retries' $false $_.Exception.Message }
finally { if($iso){Stop-Iso $iso} }

# 30 actual FlyBird multiple core identity
try {
    $core=Get-FastDownloadMainCoreCandidate
    $listeners=@(Get-NetTCPConnection -State Listen -LocalPort $core.Port -ErrorAction SilentlyContinue)
    $owner=@($listeners | Select-Object -ExpandProperty OwningProcess -Unique)
    Record '30. actual FlyBird main core identity includes path/config/PID' ($core.ProcessId -gt 0 -and $core.ConfigPath -notmatch 'clashExtra' -and $owner.Count -eq 1 -and $owner[0] -eq $core.ProcessId -and $core.ExecutablePath -match 'core\.exe$') "pid=$($core.ProcessId) port=$($core.Port)"
} catch { Record '30. actual FlyBird main core identity includes path/config/PID' $false $_.Exception.Message }

# 31/32 mixed-port parser
try {
    $proc=[pscustomobject]@{ProcessId=7001;Name='core.exe';ExecutablePath='D:\FlyBird\core.exe';CommandLine='"D:\FlyBird\core.exe" -f "C:\FlyBird\clash\config.yaml"'}
    $reader={ param($p) "`r`n# comment`r`n  mixed-port: `"24567`" # inline`r`n" }
    $c=Get-FastDownloadMainCoreCandidate -Processes @($proc) -ConfigReader $reader
    Record '31. mixed-port supports CRLF/comments/quotes/leading spaces' ($c.Port -eq 24567) "port=$($c.Port)"
} catch { Record '31. mixed-port supports CRLF/comments/quotes/leading spaces' $false $_.Exception.Message }
try {
    $proc=[pscustomobject]@{ProcessId=7002;Name='core.exe';ExecutablePath='D:\FlyBird\core.exe';CommandLine='"D:\FlyBird\core.exe" -f "C:\FlyBird\clash\config.yaml"'}
    $reader={ param($p) "mixed-port: 24567`nmixed-port: 24568`n" }
    $failed=$false; try { Get-FastDownloadMainCoreCandidate -Processes @($proc) -ConfigReader $reader | Out-Null } catch { $failed=$_.Exception.Message -match 'duplicate|ambiguous' }
    $fatal=$false
    $p2=[pscustomobject]@{ProcessId=7003;Name='core.exe';ExecutablePath='D:\FlyBird\core.exe';CommandLine='"D:\FlyBird\core.exe" -f "C:\FlyBird\clash2\config.yaml"'}
    try { Get-FastDownloadProxyAttempt -SystemProxySettings ([pscustomobject]@{ProxyEnable=0;ProxyServer='127.0.0.1:1'}) -Processes @($proc,$p2) -ConfigReader { param($x) "mixed-port: 24567`n" } | Out-Null } catch { $fatal = ($_.Exception.Data['FastDownloadFatalProxyConfig'] -eq $true) }
    Record '32. duplicate/ambiguous core configuration is rejected as fatal' ($failed -and $fatal) "fatal=$fatal" 
} catch { Record '32. duplicate mixed-port is rejected' $false $_.Exception.Message }

# 33 real IPv6 loopback TCP
$v6=$null
try {
    $v6=[System.Net.Sockets.TcpListener]::new([System.Net.IPAddress]::IPv6Loopback,0); $v6.Start(); $port=([System.Net.IPEndPoint]$v6.LocalEndpoint).Port
    $listeners=@([pscustomobject]@{LocalAddress='::1';LocalPort=$port;State='Listen';OwningProcess=$PID})
    $h=Test-FastDownloadProxyEndpoint -HostName '::1' -Port $port -AllowedProcessNames @('pwsh') -Listeners $listeners
    Record '33. real IPv6 loopback TCP health check' ($h.Healthy) "healthy=$($h.Healthy) port=$port"
} catch { Record '33. real IPv6 loopback TCP health check' $false $_.Exception.Message }
finally { if($v6){$v6.Stop()} }

# 34 real system proxy process path validation
try {
    $attempt=Get-FastDownloadProxyAttempt
    $core=Get-FastDownloadMainCoreCandidate
    Record '34. real system proxy validates FlyBird process path' ($attempt.Source -eq 'system' -and $attempt.Pid -eq $core.ProcessId -and $core.ExecutablePath -match 'core\.exe$') "source=$($attempt.Source) pid=$($attempt.Pid)"
} catch { Record '34. real system proxy validates FlyBird process path' $false $_.Exception.Message }

# 35 wrong HTTP_PROXY/no NO_PROXY does not break local RPC
$iso=$null
try {
    $iso=New-IsoRoot -RpcPort (Get-FreePort)
    $run=Invoke-IsoStart -Iso $iso -NoProxyEnv -Wait
    if($run.ExitCode -ne 0){throw "start exit=$($run.ExitCode) $($run.StdErr)"}
    $oldH=$env:HTTP_PROXY; $oldS=$env:HTTPS_PROXY; $oldN=$env:NO_PROXY
    try { $env:HTTP_PROXY='http://127.0.0.1:1'; $env:HTTPS_PROXY='http://127.0.0.1:1'; $env:NO_PROXY=$null; $v=Invoke-Aria2Rpc -Method 'aria2.getVersion' -Secret $iso.Secret -Port $iso.RpcPort -TimeoutSec 3 }
    finally { $env:HTTP_PROXY=$oldH; $env:HTTPS_PROXY=$oldS; $env:NO_PROXY=$oldN }
    Record '35. HTTP_PROXY wrong and NO_PROXY unset does not break RPC' ([bool]$v.version) "version=$($v.version)"
} catch { Record '35. HTTP_PROXY wrong and NO_PROXY unset does not break RPC' $false $_.Exception.Message }
finally { if($iso){Stop-Iso $iso} }

# 36 direct mode clears all inherited proxy env values
$out=$null; $err=$null
try {
    $dir=Join-Path ([System.IO.Path]::GetTempPath()) ('fd-int-direct-' + [guid]::NewGuid().ToString('N')); New-Item -ItemType Directory -Path $dir | Out-Null
    $scriptFile=Join-Path $dir 'show.ps1'; Set-Content -LiteralPath $scriptFile -Value 'Write-Output ("H=$env:HTTP_PROXY;A=$env:ALL_PROXY;L=$env:http_proxy;N=$env:NO_PROXY")' -Encoding UTF8
    $out=Join-Path $dir 'out.txt'; $err=Join-Path $dir 'err.txt'
    $oldH=$env:HTTP_PROXY; $oldS=$env:HTTPS_PROXY; $oldA=$env:ALL_PROXY; $oldN=$env:NO_PROXY; $oldL=$env:http_proxy
    try { $env:HTTP_PROXY='http://127.0.0.1:1'; $env:HTTPS_PROXY='http://127.0.0.1:1'; $env:ALL_PROXY='http://127.0.0.1:1'; $env:NO_PROXY='localhost'; $env:http_proxy='http://127.0.0.1:1'; $p=Start-FastDownloadAria2Process -FilePath $Pwsh -Arguments @('-NoProfile','-NonInteractive','-File',$scriptFile) -WorkingDirectory $dir -StdoutPath $out -StderrPath $err -ClearProxyEnvironment; $p.WaitForExit(); Wait-FastDownloadProcessDrains -ProcessId $p.Id -TimeoutMs 5000 }
    finally { $env:HTTP_PROXY=$oldH; $env:HTTPS_PROXY=$oldS; $env:ALL_PROXY=$oldA; $env:NO_PROXY=$oldN; $env:http_proxy=$oldL }
    $childOutput = (Get-Content -LiteralPath $out -Raw).Trim()
    Remove-Item -LiteralPath $dir -Recurse -Force -ErrorAction SilentlyContinue
    Record '36. direct mode clears inherited proxy environment for child' ($childOutput -match 'H=;A=;L=;N=') "output=$childOutput"
} catch { Record '36. direct mode clears inherited proxy environment for child' $false $_.Exception.Message; if($dir){Remove-Item -LiteralPath $dir -Recurse -Force -ErrorAction SilentlyContinue} }

# 37 abnormal aria2 exit during startup
$iso=$null
try {
    $iso=New-IsoRoot -RpcPort (Get-FreePort) -NoOverride
    $run=Invoke-IsoStart -Iso $iso -Wait
    $pidFile=Get-IsoPid $iso
    $dead = if($pidFile -gt 0){ -not (Get-Process -Id $pidFile -ErrorAction SilentlyContinue) } else { $true }
    Record '37. abnormal aria2 exit fails startup and leaves no process' ($run.ExitCode -ne 0 -and $pidFile -eq 0 -and $dead) "exit=$($run.ExitCode) pid=$pidFile"
} catch { Record '37. abnormal aria2 exit fails startup and leaves no process' $false $_.Exception.Message }
finally { if($iso){Stop-Iso $iso} }

# 38 high-volume stdout/stderr does not deadlock
$dir=$null
try {
    $dir=Join-Path ([System.IO.Path]::GetTempPath()) ('fd-int-out-' + [guid]::NewGuid().ToString('N')); New-Item -ItemType Directory -Path $dir | Out-Null
    $out=Join-Path $dir 'out.txt'; $err=Join-Path $dir 'err.txt'
    $script='1..2000 | ForEach-Object { Write-Output ("o" * 100) }; 1..2000 | ForEach-Object { Write-Error ("e" * 100) }'
    $p=Start-FastDownloadAria2Process -FilePath $Pwsh -Arguments @('-NoProfile','-NonInteractive','-Command',$script) -WorkingDirectory $dir -StdoutPath $out -StderrPath $err
    $exited=$p.WaitForExit(30000)
    Wait-FastDownloadProcessDrains -ProcessId $p.Id -TimeoutMs 5000
    $outLen=(Get-Item -LiteralPath $out).Length; $errLen=(Get-Item -LiteralPath $err).Length
    Record '38. high-volume child stdout/stderr does not deadlock' ($exited -and $outLen -gt 1000 -and $errLen -gt 1000) "exited=$exited out=$outLen err=$errLen"
} catch { Record '38. high-volume child stdout/stderr does not deadlock' $false $_.Exception.Message }
finally { if($dir){Remove-Item -LiteralPath $dir -Recurse -Force -ErrorAction SilentlyContinue} }

$failed=@($results|Where-Object{$_.Result -eq 'FAIL'})
Write-Host ''
Write-Host ("Summary: {0} passed, {1} failed" -f ($results.Count-$failed.Count),$failed.Count) -ForegroundColor $(if($failed.Count){'Red'}else{'Green'})
if($failed.Count -gt 0){exit 1}; exit 0
