#requires -Version 7.0
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$ProjectRoot = Split-Path -Parent $PSScriptRoot
. (Join-Path $ProjectRoot 'scripts\Aria2Common.ps1')
$Pwsh = (Get-Command pwsh -ErrorAction Stop).Source
$Aria2Source = if ($env:FD_ARIA2_BIN) { $env:FD_ARIA2_BIN } else { Join-Path $env:LOCALAPPDATA 'FastDownload\bin\aria2c.exe' }
$user = "$env:USERDOMAIN\$env:USERNAME"
$results = @()
function Record { param([string]$Name,[bool]$Pass,[string]$Detail='') $script:results += [pscustomobject]@{Name=$Name;Result=if($Pass){'PASS'}else{'FAIL'};Detail=$Detail}; Write-Host ("[{0}] {1}{2}" -f $(if($Pass){'PASS'}else{'FAIL'}),$Name,$(if($Detail){' — '+$Detail}else{''})) -ForegroundColor $(if($Pass){'Green'}else{'Red'}) }
function Get-FreePort { $l=[System.Net.Sockets.TcpListener]::new([System.Net.IPAddress]::Loopback,0); $l.Start(); $p=([System.Net.IPEndPoint]$l.LocalEndpoint).Port; $l.Stop(); return $p }
function New-Iso {
    param([string]$Name,[string]$State)
    $dir=Join-Path ([System.IO.Path]::GetTempPath()) ('fd-sched-' + [guid]::NewGuid().ToString('N'))
    foreach($s in @('scripts','bin','config','downloads')){ New-Item -ItemType Directory -Path (Join-Path $dir $s) -Force | Out-Null }
    Copy-Item -Path (Join-Path $ProjectRoot 'scripts\*.ps1') -Destination (Join-Path $dir 'scripts') -Force
    Copy-Item -LiteralPath $Aria2Source -Destination (Join-Path $dir 'bin\aria2c.exe') -Force
    $port=Get-FreePort
    $conf=@('enable-rpc=true','rpc-listen-all=false',"rpc-listen-port=$port",'rpc-secret=sched-secret',('dir='+((Join-Path $dir 'downloads') -replace '\\','/')),'continue=true','max-tries=1','log-level=error') -join "`n"
    Set-Content -LiteralPath (Join-Path $dir 'config\aria2.conf') -Value $conf -Encoding UTF8
    $stateFile=Join-Path $dir 'state.txt'; Set-Content -LiteralPath $stateFile -Value $State -Encoding ascii
    $override=@"
function Get-FastDownloadProxyAttempt {
    param(`$SystemProxySettings,`$Processes,`$ConfigReader,`$ProcessResolver,`$TcpTest,`$ListenerProvider,`$AllowedProcessNames=@('core'))
    `$s = if (Test-Path -LiteralPath '$stateFile') { (Get-Content -LiteralPath '$stateFile' -Raw).Trim() } else { 'not-ready' }
    if (`$s -eq 'ready') { return [pscustomobject]@{ HttpProxy='http://127.0.0.1:23456'; HttpsProxy='http://127.0.0.1:23456'; HttpPort=23456; HttpsPort=23456; Source='fixture'; Pid=1; ProcessName='fixture' } }
    throw 'fixture VPN not ready'
}
"@
    Add-Content -LiteralPath (Join-Path $dir 'scripts\Aria2Common.ps1') -Value $override -Encoding UTF8
    return [pscustomobject]@{Root=$dir;RpcPort=$port;Secret='sched-secret';State=$stateFile;TaskName=$Name}
}
function Get-Pid { param($Iso) $f=Join-Path $Iso.Root 'data\aria2.pid'; if(Test-Path $f){return [int](Get-Content $f -Raw).Trim()}; return 0 }
function Wait-TaskState { param($Name,[string]$State,[int]$Seconds=30) $end=(Get-Date).AddSeconds($Seconds); while((Get-Date) -lt $end){ try{$t=Get-ScheduledTask -TaskName $Name -ErrorAction Stop; if([string]$t.State -eq $State){return $true}}catch{}; Start-Sleep -Milliseconds 500 }; return $false }
function Register-ReviewTask {
    param($Iso,[string]$TimeoutArgument='')
    $arg='-NoProfile -NonInteractive -File "' + (Join-Path $Iso.Root 'scripts\Start-FastDownload.ps1') + '" -Quiet' + $(if($TimeoutArgument){' '+$TimeoutArgument}else{''})
    $action=New-ScheduledTaskAction -Execute $Pwsh -Argument $arg -WorkingDirectory $Iso.Root
    $trigger=New-ScheduledTaskTrigger -AtLogOn -User $user
    $settings=New-ScheduledTaskSettingsSet -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1) -ExecutionTimeLimit (New-TimeSpan -Minutes 10) -MultipleInstances IgnoreNew
    $principal=New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited
    Register-ScheduledTask -TaskName $Iso.TaskName -Action $action -Trigger $trigger -Settings $settings -Principal $principal -Force | Out-Null
}
function Stop-Iso {
    param($Iso)
    try { Invoke-Aria2Rpc -Method 'aria2.shutdown' -Secret $Iso.Secret -Port $Iso.RpcPort -TimeoutSec 2 | Out-Null } catch {}
    Start-Sleep -Milliseconds 300
    $id=Get-Pid $Iso
    if($id -gt 0){$p=Get-Process -Id $id -ErrorAction SilentlyContinue; if($p){try{$p.Kill()}catch{}}}
    for($i=0;$i -lt 50;$i++){if(-not(Test-Path $Iso.Root)){break};try{Remove-Item -LiteralPath $Iso.Root -Recurse -Force -ErrorAction Stop;break}catch{Start-Sleep -Milliseconds 100}}
}

$iso=$null
try {
    $iso=New-Iso -Name ('FD-Phase112-Sched-' + [guid]::NewGuid().ToString('N')) -State 'not-ready'
    Register-ReviewTask -Iso $iso
    Start-ScheduledTask -TaskName $iso.TaskName
    Start-Sleep -Seconds 2
    $running=(Get-ScheduledTask -TaskName $iso.TaskName).State -eq 'Running'
    $noPid=(Get-Pid $iso) -eq 0
    Record 'Task Scheduler stays Running while VPN unavailable' ($running -and $noPid) "state=$((Get-ScheduledTask -TaskName $iso.TaskName).State) pid=$(Get-Pid $iso)"
    Start-Sleep -Seconds 43
    Set-Content -LiteralPath $iso.State -Value 'ready' -Encoding ascii
    $done=Wait-TaskState -Name $iso.TaskName -State 'Ready' -Seconds 30
    $ariaPid=Get-Pid $iso
    $v=$null; if($ariaPid -gt 0){ try {$v=Invoke-Aria2Rpc -Method 'aria2.getVersion' -Secret $iso.Secret -Port $iso.RpcPort -TimeoutSec 3} catch {} }
    Record 'Task Scheduler discovers VPN after 45s and starts temp aria2' ($done -and $ariaPid -gt 0 -and $v.version) "state=$((Get-ScheduledTask -TaskName $iso.TaskName).State) pid=$ariaPid version=$($v.version)"
    Unregister-ScheduledTask -TaskName $iso.TaskName -Confirm:$false
    Stop-Iso $iso; $iso=$null
} catch { Record 'Task Scheduler 45s wait' $false $_.Exception.Message }
finally { if($iso){ try{Unregister-ScheduledTask -TaskName $iso.TaskName -Confirm:$false -ErrorAction SilentlyContinue}catch{}; Stop-Iso $iso } }

# Timeout path (independent temp task)
$iso=$null
try {
    $iso=New-Iso -Name ('FD-Phase112-Timeout-' + [guid]::NewGuid().ToString('N')) -State 'not-ready'
    Register-ReviewTask -Iso $iso -TimeoutArgument '-ProxyWaitTimeoutSeconds 3'
    Start-ScheduledTask -TaskName $iso.TaskName
    $done=Wait-TaskState -Name $iso.TaskName -State 'Ready' -Seconds 20
    $ariaPid=Get-Pid $iso
    $info=Get-ScheduledTaskInfo -TaskName $iso.TaskName
    Record 'Task Scheduler proxy timeout exits without aria2' ($done -and $ariaPid -eq 0 -and $info.LastTaskResult -ne 0) "state=$((Get-ScheduledTask -TaskName $iso.TaskName).State) result=$($info.LastTaskResult) pid=$ariaPid"
    Unregister-ScheduledTask -TaskName $iso.TaskName -Confirm:$false
    Stop-Iso $iso; $iso=$null
} catch { Record 'Task Scheduler proxy timeout exits without aria2' $false $_.Exception.Message }
finally { if($iso){ try{Unregister-ScheduledTask -TaskName $iso.TaskName -Confirm:$false -ErrorAction SilentlyContinue}catch{}; Stop-Iso $iso } }

# Manual stop path (independent temp task)
$iso=$null
try {
    $iso=New-Iso -Name ('FD-Phase112-Stop-' + [guid]::NewGuid().ToString('N')) -State 'not-ready'
    Register-ReviewTask -Iso $iso
    Start-ScheduledTask -TaskName $iso.TaskName
    Start-Sleep -Seconds 2
    Stop-ScheduledTask -TaskName $iso.TaskName
    Start-Sleep -Seconds 1
    $notRunning=(Get-ScheduledTask -TaskName $iso.TaskName).State -ne 'Running'
    $ariaPid=Get-Pid $iso
    Record 'Task Scheduler manual stop leaves no aria2 process' ($notRunning -and $ariaPid -eq 0) "state=$((Get-ScheduledTask -TaskName $iso.TaskName).State) pid=$ariaPid"
    Unregister-ScheduledTask -TaskName $iso.TaskName -Confirm:$false
    Stop-Iso $iso; $iso=$null
} catch { Record 'Task Scheduler manual stop leaves no aria2 process' $false $_.Exception.Message }
finally { if($iso){ try{Unregister-ScheduledTask -TaskName $iso.TaskName -Confirm:$false -ErrorAction SilentlyContinue}catch{}; Stop-Iso $iso } }

$failed=@($results|Where-Object{$_.Result -eq 'FAIL'})
Write-Host ''
Write-Host ("Summary: {0} passed, {1} failed" -f ($results.Count-$failed.Count),$failed.Count) -ForegroundColor $(if($failed.Count){'Red'}else{'Green'})
if($failed.Count -gt 0){exit 1}; exit 0
