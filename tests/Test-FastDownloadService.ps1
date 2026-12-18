#requires -Version 7.0
[CmdletBinding()]
param(
    [string]$Root = (Join-Path $env:LOCALAPPDATA 'FastDownload')
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
. (Join-Path $Root 'scripts\Aria2Common.ps1')

$port = Get-FastDownloadRpcPort -Root $Root
$secret = Get-FastDownloadSecret -Root $Root
$testDir = Join-Path $Root 'tests\downloads'
New-Item -ItemType Directory -Path $testDir -Force | Out-Null
$results = [System.Collections.Generic.List[object]]::new()
$testGids = [System.Collections.Generic.List[string]]::new()
$smallUrl = 'https://speed.cloudflare.com/__down?bytes=1048576'
# GitHub release assets support HTTP Range and are stable. Cloudflare's speed
# endpoint returns 200 to a Range request, so it is unsuitable for resume tests.
$pauseUrl = 'https://github.com/aria2/aria2/releases/download/release-1.37.0/aria2-1.37.0-win-64bit-build1.zip'
$sessionUrl = 'https://github.com/aria2/aria2/releases/download/release-1.37.0/aria2-1.37.0-win-64bit-build1.zip'
$defaultTestFile = Join-Path $env:USERPROFILE 'Downloads\fd-test-default.bin'

function Add-Result {
    param([string]$Name, [bool]$Passed, [string]$Detail = '')
    $results.Add([pscustomobject]@{ Test = $Name; Result = $(if ($Passed) { 'PASS' } else { 'FAIL' }); Detail = $Detail })
    $color = if ($Passed) { 'Green' } else { 'Red' }
    Write-Host ("[{0}] {1}{2}" -f $(if ($Passed) { 'PASS' } else { 'FAIL' }), $Name, $(if ($Detail) { " — $Detail" } else { '' })) -ForegroundColor $color
}

function Wait-Task {
    param(
        [string]$Gid,
        [scriptblock]$Condition,
        [int]$TimeoutSec = 45,
        [string]$Label = 'task condition'
    )
    $deadline = (Get-Date).AddSeconds($TimeoutSec)
    $last = $null
    while ((Get-Date) -lt $deadline) {
        try {
            $task = Invoke-Aria2Rpc -Method 'aria2.tellStatus' -Params @($Gid) -Secret $secret -Port $port -TimeoutSec 4
            $last = $task
            if (& $Condition $task) { return $task }
        }
        catch {
            $last = $null
        }
        Start-Sleep -Milliseconds 350
    }
    $state = if ($last) { "$($last.status), completed=$($last.completedLength)" } else { 'no response' }
    throw "Timed out waiting for $Label ($state)"
}

function Add-TestTask {
    param(
        [string]$Url,
        [hashtable]$Options
    )
    $opts = @{
        dir              = $testDir
        'max-tries'      = '2'
        'retry-wait'     = '1'
    }
    foreach ($k in $Options.Keys) { $opts[$k] = $Options[$k] }
    $gid = Invoke-Aria2Rpc -Method 'aria2.addUri' -Params @(@($Url), $opts) -Secret $secret -Port $port
    $testGids.Add($gid)
    return $gid
}

function Cleanup-TestTask {
    param([string]$Gid)
    if (-not $Gid) { return }
    try { Invoke-Aria2Rpc -Method 'aria2.forceRemove' -Params @($Gid) -Secret $secret -Port $port -TimeoutSec 3 | Out-Null } catch {}
    Start-Sleep -Milliseconds 200
    try { Invoke-Aria2Rpc -Method 'aria2.removeDownloadResult' -Params @($Gid) -Secret $secret -Port $port -TimeoutSec 3 | Out-Null } catch {}
}

Write-Host 'FastDownload service acceptance tests' -ForegroundColor Cyan
Write-Host 'Using public test files only (Cloudflare / GitHub Release / httpbin); no private files.' -ForegroundColor DarkGray

try {
    # 1. Live service
    try {
        $version = Invoke-Aria2Rpc -Method 'aria2.getVersion' -Secret $secret -Port $port -TimeoutSec 4
        Add-Result 'aria2 RPC online' $true "aria2 $($version.version)"
    }
    catch {
        Add-Result 'aria2 RPC online' $false $_.Exception.Message
        throw 'Service is not available; remaining tests cannot run.'
    }

    # 2. Config values
    $conf = Join-Path $Root 'config\aria2.conf'
    $expected = [ordered]@{
        'max-connection-per-server' = '8'
        'split'                     = '8'
        'max-concurrent-downloads'  = '3'
        'min-split-size'            = '10M'
        'continue'                  = 'true'
        'rpc-listen-all'            = 'false'
        'rpc-allow-origin-all'      = 'false'
    }
    $bad = @()
    foreach ($key in $expected.Keys) {
        $actual = Get-FastDownloadConfigValue -ConfigPath $conf -Key $key
        if ($actual -ne $expected[$key]) { $bad += "$key=$actual" }
    }
    Add-Result 'aria2 config values' ($bad.Count -eq 0) $(if ($bad.Count) { $bad -join ', ' } else { '8/8/3/10M + resume + loopback' })

    # 3. Loopback-only listener
    $loop = Test-FastDownloadLoopbackOnly -Port $port
    Add-Result 'RPC listens on loopback only' ($loop.Listening -and $loop.LoopbackOnly) ($loop.Addresses -join ', ')

    # 4. Wrong secret rejected
    try {
        $body = @{ jsonrpc = '2.0'; id = 'fd-auth-test'; method = 'aria2.getVersion'; params = @('token:wrong-secret-for-test') } | ConvertTo-Json -Compress
        $resp = Invoke-WebRequest -Uri "http://127.0.0.1:$port/jsonrpc" -Method Post -ContentType 'application/json' -Body $body -SkipHttpErrorCheck -TimeoutSec 5
        $content = if ($resp.Content -is [byte[]]) { [Text.Encoding]::UTF8.GetString($resp.Content) } else { [string]$resp.Content }
        $rejected = ($resp.StatusCode -eq 400) -and ($content -match 'Unauthorized')
        Add-Result 'Wrong RPC secret rejected' $rejected "HTTP $($resp.StatusCode)"
    }
    catch {
        Add-Result 'Wrong RPC secret rejected' $false $_.Exception.Message
    }

    # 5. Small file completes and matches reported size
    $smallGid = Add-TestTask -Url $smallUrl -Options @{ out = 'fd-test-small.bin' }
    $smallTask = Wait-Task -Gid $smallGid -Condition { param($t) $t.status -eq 'complete' } -TimeoutSec 90 -Label 'small download completion'
    $smallPath = Join-Path $testDir 'fd-test-small.bin'
    $smallOk = (Test-Path -LiteralPath $smallPath) -and ((Get-Item -LiteralPath $smallPath).Length -eq [long]$smallTask.totalLength) -and ([long]$smallTask.totalLength -gt 0)
    Add-Result 'Small public download completes' $smallOk ("$(Format-FastDownloadBytes -Bytes ([long]$smallTask.totalLength))")
    Cleanup-TestTask -Gid $smallGid

    # 6. Pause / resume with rate limit
    $pauseGid = Add-TestTask -Url $pauseUrl -Options @{ out = 'fd-test-pause.bin'; 'max-download-limit' = '80K' }
    $active = Wait-Task -Gid $pauseGid -Condition { param($t) $t.status -eq 'active' -and [long]$t.completedLength -gt 0 } -TimeoutSec 45 -Label 'pause test progress'
    Invoke-Aria2Rpc -Method 'aria2.pause' -Params @($pauseGid) -Secret $secret -Port $port | Out-Null
    $paused = Wait-Task -Gid $pauseGid -Condition { param($t) $t.status -eq 'paused' } -TimeoutSec 20 -Label 'paused state'
    $pausedBytes = [long]$paused.completedLength
    Start-Sleep -Seconds 2
    $afterPause = Invoke-Aria2Rpc -Method 'aria2.tellStatus' -Params @($pauseGid) -Secret $secret -Port $port
    $pauseStable = ([long]$afterPause.completedLength - $pausedBytes) -lt 65536
    Add-Result 'Pause stops progress' $pauseStable ("paused at $(Format-FastDownloadBytes -Bytes $pausedBytes)")

    Invoke-Aria2Rpc -Method 'aria2.unpause' -Params @($pauseGid) -Secret $secret -Port $port | Out-Null
    $resumed = Wait-Task -Gid $pauseGid -Condition { param($t) $t.status -eq 'active' } -TimeoutSec 20 -Label 'resumed state'
    $afterResume = Wait-Task -Gid $pauseGid -Condition {
        param($t) $t.status -eq 'active' -and [long]$t.completedLength -gt [long]$resumed.completedLength
    } -TimeoutSec 30 -Label 'resume progress'
    $resumeOk = ([long]$afterResume.completedLength -gt [long]$resumed.completedLength)
    Add-Result 'Resume continues download' $resumeOk ("now $(Format-FastDownloadBytes -Bytes ([long]$afterResume.completedLength)), $(Format-FastDownloadBytes -Bytes ([long]$afterResume.downloadSpeed))/s")
    Cleanup-TestTask -Gid $pauseGid

    # 7. Service restart restores an unfinished task
    $sessionGid = Add-TestTask -Url $sessionUrl -Options @{ out = 'fd-test-session.bin'; 'max-download-limit' = '80K' }
    $sessionActive = Wait-Task -Gid $sessionGid -Condition { param($t) $t.status -eq 'active' -and [long]$t.completedLength -gt 65536 } -TimeoutSec 45 -Label 'session test progress'
    Invoke-Aria2Rpc -Method 'aria2.pause' -Params @($sessionGid) -Secret $secret -Port $port | Out-Null
    $beforeRestart = Wait-Task -Gid $sessionGid -Condition { param($t) $t.status -eq 'paused' } -TimeoutSec 20 -Label 'session task paused'
    $beforeBytes = [long]$beforeRestart.completedLength
    $sessionPath = Join-Path $testDir 'fd-test-session.bin'
    $controlPath = "$sessionPath.aria2"

    & (Join-Path $Root 'scripts\Stop-FastDownload.ps1') -Quiet | Out-Null
    Start-Sleep -Seconds 1
    Add-Result 'Service stop for restart test' (-not (Test-FastDownloadLoopbackOnly -Port $port).Listening)
    & (Join-Path $Root 'scripts\Start-FastDownload.ps1') -Quiet | Out-Null
    Wait-FastDownloadRpc -Secret $secret -Port $port -TimeoutSec 20 | Out-Null
    $restored = Wait-Task -Gid $sessionGid -Condition { param($t) $t.status -in @('paused', 'waiting', 'active') } -TimeoutSec 25 -Label 'restored session task'
    $sessionFile = Join-Path $Root 'data\session.txt'
    $sessionSaved = (Test-Path -LiteralPath $sessionFile) -and ((Get-Content -LiteralPath $sessionFile -Raw) -match [regex]::Escape($sessionGid))
    $filesKept = (Test-Path -LiteralPath $sessionPath) -and (Test-Path -LiteralPath $controlPath)
    Add-Result 'Restart restores unfinished task' ($restored -and $sessionSaved -and $filesKept) ("gid $($sessionGid.Substring(0,8))… restored from session; $(Format-FastDownloadBytes -Bytes $beforeBytes) on disk")

    Invoke-Aria2Rpc -Method 'aria2.unpause' -Params @($sessionGid) -Secret $secret -Port $port | Out-Null
    # aria2 reports 0 completed immediately after loading a paused session task;
    # the control file is applied when it starts, so wait for the old offset.
    $afterRestart = Wait-Task -Gid $sessionGid -Condition {
        param($t) $t.status -in @('active', 'waiting', 'complete') -and [long]$t.completedLength -ge $beforeBytes
    } -TimeoutSec 45 -Label 'post-restart byte offset'
    $continued = Wait-Task -Gid $sessionGid -Condition {
        param($t) $t.status -eq 'active' -and [long]$t.completedLength -gt [long]$afterRestart.completedLength
    } -TimeoutSec 30 -Label 'post-restart continuation'
    Add-Result 'Resume after restart preserves bytes' (([long]$afterRestart.completedLength -ge $beforeBytes) -and ([long]$continued.completedLength -gt [long]$afterRestart.completedLength))
    Cleanup-TestTask -Gid $sessionGid

    # 8. Default directory (small 1 KiB file)
    $defaultUrl = 'https://httpbin.org/bytes/1024'
    $defaultGid = Invoke-Aria2Rpc -Method 'aria2.addUri' -Params @(@($defaultUrl), @{ out = 'fd-test-default.bin'; 'max-tries' = '2' }) -Secret $secret -Port $port
    $testGids.Add($defaultGid)
    $defaultTask = Wait-Task -Gid $defaultGid -Condition { param($t) $t.status -eq 'complete' } -TimeoutSec 45 -Label 'default directory download'
    $defaultOk = (Test-Path -LiteralPath $defaultTestFile) -and ((Get-Item -LiteralPath $defaultTestFile).Length -gt 0)
    Add-Result 'Default Downloads directory works' $defaultOk
    Cleanup-TestTask -Gid $defaultGid
}
catch {
    Add-Result 'Test run aborted' $false $_.Exception.Message
}
finally {
    foreach ($gid in $testGids) { Cleanup-TestTask -Gid $gid }
    Remove-Item -LiteralPath $defaultTestFile -Force -ErrorAction SilentlyContinue
    foreach ($name in @('fd-test-small.bin', 'fd-test-pause.bin', 'fd-test-session.bin')) {
        Remove-Item -LiteralPath (Join-Path $testDir $name) -Force -ErrorAction SilentlyContinue
        Remove-Item -LiteralPath (Join-Path $testDir "$name.aria2") -Force -ErrorAction SilentlyContinue
    }
    # Leave the service running after the test, with the test tasks removed from the session.
    try {
        if (-not (Test-FastDownloadLoopbackOnly -Port $port).Listening) {
            & (Join-Path $Root 'scripts\Start-FastDownload.ps1') -Quiet | Out-Null
        }
        # Test GIDs are removed individually above; preserve unrelated stopped-task history.
        Invoke-Aria2Rpc -Method 'aria2.saveSession' -Secret $secret -Port $port -TimeoutSec 5 | Out-Null
    }
    catch {}
}

Write-Host ''
$results | Format-Table -AutoSize
$failed = @($results | Where-Object { $_.Result -eq 'FAIL' })
Write-Host ("Summary: {0} passed, {1} failed" -f ($results.Count - $failed.Count), $failed.Count) -ForegroundColor $(if ($failed.Count) { 'Red' } else { 'Green' })
if ($failed.Count -gt 0) { exit 1 }
exit 0
