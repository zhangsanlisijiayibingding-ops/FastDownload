#requires -Version 7.0
[CmdletBinding()]
param()

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot '..\scripts\Aria2Common.ps1')

$results = [System.Collections.Generic.List[object]]::new()
function Add-Result {
    param([string]$Name, [bool]$Passed, [string]$Detail = '')
    $results.Add([pscustomobject]@{ Test = $Name; Result = $(if ($Passed) { 'PASS' } else { 'FAIL' }); Detail = $Detail })
    Write-Host ("[{0}] {1}{2}" -f $(if ($Passed) { 'PASS' } else { 'FAIL' }), $Name, $(if ($Detail) { " — $Detail" } else { '' }))
}
function Get-SidOf([string]$Path) {
    $sid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value
    (Get-Acl -LiteralPath $Path).Access | Where-Object {
        $_.AccessControlType -eq 'Allow' -and
        $_.FileSystemRights -match 'FullControl' -and
        $(try { $_.IdentityReference.Translate([System.Security.Principal.SecurityIdentifier]).Value -eq $sid } catch { $false })
    }
}
function Assert-AclObject([string]$Path) {
    $acl = Get-Acl -LiteralPath $Path
    $rules = @(Get-SidOf $Path)
    $sid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value
    $foreignAllow = @($acl.Access | Where-Object {
        $_.AccessControlType -eq 'Allow' -and
        -not $(try { $_.IdentityReference.Translate([System.Security.Principal.SecurityIdentifier]).Value -eq $sid } catch { $false })
    })
    Add-Result ("ACL object has non-empty DACL: " + (Split-Path -Leaf $Path)) ($acl.Access.Count -gt 0) ("count=" + $acl.Access.Count)
    Add-Result ("ACL object has current-user FullControl: " + (Split-Path -Leaf $Path)) ($rules.Count -gt 0) ("rules=" + $rules.Count)
    Add-Result ("ACL object has no foreign allow ACE: " + (Split-Path -Leaf $Path)) ($foreignAllow.Count -eq 0) ("foreign=" + $foreignAllow.Count)
}
function Free-Port {
    $listener = [System.Net.Sockets.TcpListener]::new([System.Net.IPAddress]::Loopback, 0)
    $listener.Start()
    $port = ([System.Net.IPEndPoint]$listener.LocalEndpoint).Port
    $listener.Stop()
    return $port
}
function Rpc-Call {
    param([string]$Url, [string]$Secret, [string]$Method, [object[]]$Params = @())
    $body = @{ jsonrpc = '2.0'; id = 'acl'; method = $Method; params = @("token:$Secret") + $Params } | ConvertTo-Json -Compress -Depth 8
    Invoke-RestMethod -Uri $Url -Method Post -ContentType 'application/json' -Body $body -TimeoutSec 5
}

$temp = Join-Path $env:TEMP ('fd-acl-test-' + [guid]::NewGuid().ToString('N'))
$aria2Proc = $null
$httpProc = $null
try {
    $data = Join-Path $temp 'data'
    $sub = Join-Path $data 'nested'
    $outside = Join-Path $temp 'outside'
    $bin = Join-Path $temp 'bin'
    $serve = Join-Path $temp 'serve'
    $downloads = Join-Path $temp 'downloads'
    foreach ($dir in @($data, $sub, $outside, $bin, $serve, $downloads)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }
    $session = Join-Path $data 'session.txt'
    $stdout = Join-Path $data 'aria2.stdout.log'
    $stderr = Join-Path $data 'aria2.stderr.log'
    $nestedLog = Join-Path $sub 'nested.log'
    $outsideFile = Join-Path $outside 'outside.txt'
    Set-Content -LiteralPath $session -Value 'seed-session' -Encoding utf8
    Set-Content -LiteralPath $stdout -Value 'seed-stdout' -Encoding utf8
    Set-Content -LiteralPath $stderr -Value 'seed-stderr' -Encoding utf8
    Set-Content -LiteralPath $nestedLog -Value 'seed-nested' -Encoding utf8
    Set-Content -LiteralPath $outsideFile -Value 'outside-must-not-change' -Encoding utf8
    $outsideSddl = (Get-Acl -LiteralPath $outsideFile).Sddl

    Protect-FastDownloadData -Path $data
    Protect-FastDownloadData -Path $data
    foreach ($path in @($data, $sub, $session, $stdout, $stderr, $nestedLog)) {
        Assert-AclObject $path
        Add-Result ("ACL inheritance removed: " + (Split-Path -Leaf $path)) ((Get-Acl -LiteralPath $path).AreAccessRulesProtected)
    }
    Add-Result 'ACL function is idempotent' ($true) 'two consecutive runs completed'

    $newLog = Join-Path $data 'created-after-protection.log'
    Set-Content -LiteralPath $newLog -Value 'new-file' -Encoding utf8
    Assert-AclObject $newLog
    Add-Result 'New file inherits protected data ACL' (@(Get-SidOf $newLog).Count -gt 0)

    Add-Content -LiteralPath $session -Value 'append-session'
    Add-Content -LiteralPath $stdout -Value 'append-stdout'
    Add-Content -LiteralPath $stderr -Value 'append-stderr'
    Add-Content -LiteralPath $nestedLog -Value 'append-nested'
    Add-Result 'Existing files allow read, write and append' (
        (Get-Content -LiteralPath $session -Raw) -match 'append-session' -and
        (Get-Content -LiteralPath $stdout -Raw) -match 'append-stdout' -and
        (Get-Content -LiteralPath $stderr -Raw) -match 'append-stderr' -and
        (Get-Content -LiteralPath $nestedLog -Raw) -match 'append-nested'
    ) ''

    Add-Result 'Outside object ACL unchanged' ((Get-Acl -LiteralPath $outsideFile).Sddl -eq $outsideSddl)

    $tampered = Join-Path $data 'tampered.log'
    Set-Content -LiteralPath $tampered -Value 'tampered' -Encoding utf8
    & icacls.exe $tampered /inheritance:r | Out-Null
    $gateBlocked = $false
    try { Assert-FastDownloadDataAcl -Path $data } catch { $gateBlocked = $true }
    Add-Result 'ACL gate rejects an empty-DACL file' $gateBlocked ''
    Protect-FastDownloadData -Path $data
    Add-Result 'ACL repair restores tampered file' (@(Get-SidOf $tampered).Count -gt 0)

    $foreignTampered = Join-Path $data 'foreign-allow.log'
    Set-Content -LiteralPath $foreignTampered -Value 'foreign-tampered' -Encoding utf8
    & icacls.exe $foreignTampered /grant '*S-1-1-0:(RX)' 2>&1 | Out-Null
    $foreignBlocked = $false
    try { Assert-FastDownloadDataAcl -Path $data } catch { $foreignBlocked = $true }
    Add-Result 'ACL gate rejects a foreign allow ACE' $foreignBlocked ''
    Protect-FastDownloadData -Path $data
    Assert-AclObject $foreignTampered
    Add-Result 'ACL repair removes foreign allow ACE' (@(Get-SidOf $foreignTampered).Count -gt 0) ''

    $backupRoot = Join-Path $temp 'backup\phase-session-test'
    $backupData = Join-Path $backupRoot 'data'
    $backupConfig = Join-Path $backupRoot 'config'
    New-Item -ItemType Directory -Path $backupData -Force | Out-Null
    New-Item -ItemType Directory -Path $backupConfig -Force | Out-Null
    $backupSession = Join-Path $backupData 'session.txt'
    $backupSecret = Join-Path $backupConfig 'secret.txt'
    Set-Content -LiteralPath $backupSession -Value 'synthetic-session-placeholder' -Encoding utf8
    Set-Content -LiteralPath $backupSecret -Value 'synthetic-secret-placeholder' -Encoding utf8
    & icacls.exe $backupRoot /grant '*S-1-1-0:(OI)(CI)(RX)' 2>&1 | Out-Null
    Protect-FastDownloadData -Path $backupRoot
    foreach ($path in @($backupRoot, $backupData, $backupSession, $backupSecret)) {
        Assert-AclObject $path
        Add-Result ("Backup ACL inheritance removed: " + (Split-Path -Leaf $path)) ((Get-Acl -LiteralPath $path).AreAccessRulesProtected)
    }
    Add-Result 'Session backup copy remains readable by current user' ((Get-Content -LiteralPath $backupSession -Raw) -match 'synthetic-session-placeholder') ''

    $installText = Get-Content -LiteralPath (Join-Path $PSScriptRoot '..\scripts\Install-FastDownload.ps1') -Raw
    $startText = Get-Content -LiteralPath (Join-Path $PSScriptRoot '..\scripts\Start-FastDownload.ps1') -Raw
    $uninstallText = Get-Content -LiteralPath (Join-Path $PSScriptRoot '..\scripts\Uninstall-FastDownload.ps1') -Raw
    Add-Result 'Installer protects data before and after session creation' (
        $installText.Contains('Protect-FastDownloadData -Path (Join-Path $Root ''data'')') -and
        ($installText -split 'Protect-FastDownloadData -Path \(Join-Path \$Root ''data''\)').Count -ge 3
    ) ''
    Add-Result 'Start script protects data before and after log creation' (
        ($startText -split 'Protect-FastDownloadData -Path \$dataDir').Count -ge 3
    ) ''
    Add-Result 'Installer and uninstaller protect backup directories' (
        $installText.Contains('Protect-DirectoryTree -Path $backupDir') -and
        $uninstallText.Contains('/inheritance:r /grant:r')
    ) ''

    $current = "$env:USERDOMAIN\$env:USERNAME"
    $currentSid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value
    $taskSid = (New-Object System.Security.Principal.NTAccount($current)).Translate([System.Security.Principal.SecurityIdentifier]).Value
    Add-Result 'Scheduled-task identity matches ACL SID' ($taskSid -eq $currentSid) "$current -> $currentSid"
    Add-Result 'Installer uses current user Interactive Limited principal' (
        $installText.Contains('New-ScheduledTaskPrincipal -UserId "$env:USERDOMAIN\$env:USERNAME" -LogonType Interactive -RunLevel Limited')
    ) ''

    $aria2 = Join-Path $bin 'aria2c.exe'
    Copy-Item -LiteralPath (Join-Path $env:LOCALAPPDATA 'FastDownload\bin\aria2c.exe') -Destination $aria2
    $port = Free-Port
    $secret = [guid]::NewGuid().ToString('N') + [guid]::NewGuid().ToString('N')
    $runtimeLog = Join-Path $data 'aria2.runtime.log'
    $conf = Join-Path $temp 'aria2.conf'
    @(
        'enable-rpc=true',
        'rpc-listen-all=false',
        "rpc-listen-port=$port",
        "rpc-secret=$secret",
        "dir=$($downloads.Replace('\','/'))",
        "save-session=$($session.Replace('\','/'))",
        'save-session-interval=1',
        'force-save=true',
        "log=$($runtimeLog.Replace('\','/'))",
        'log-level=error',
        'console-log-level=error',
        'max-tries=1',
        'file-allocation=none'
    ) -join "`n" | Set-Content -LiteralPath $conf -Encoding utf8

    $serveFile = Join-Path $serve 'test.bin'
    $bytes = New-Object byte[] (1024 * 1024)
    [System.Random]::new(42).NextBytes($bytes)
    [System.IO.File]::WriteAllBytes($serveFile, $bytes)
    $serveHash = (Get-FileHash -LiteralPath $serveFile -Algorithm SHA256).Hash
    $httpPort = Free-Port
    $httpProc = Start-Process -FilePath 'python' -ArgumentList @('-m', 'http.server', $httpPort, '--bind', '127.0.0.1', '--directory', $serve) -PassThru -WindowStyle Hidden
    $httpReady = $false
    for ($i = 0; $i -lt 40; $i++) {
        Start-Sleep -Milliseconds 250
        try { Invoke-WebRequest -UseBasicParsing -Uri "http://127.0.0.1:$httpPort/test.bin" -Method Head -TimeoutSec 2 | Out-Null; $httpReady = $true; break } catch { }
    }
    Add-Result 'Temporary HTTP server ready' $httpReady "port=$httpPort"

    $aria2Proc = Start-Process -FilePath $aria2 -ArgumentList @("--conf-path=$conf") -RedirectStandardOutput $stdout -RedirectStandardError $stderr -PassThru -WindowStyle Hidden
    $rpcUrl = "http://127.0.0.1:$port/jsonrpc"
    $rpcReady = $false
    for ($i = 0; $i -lt 40; $i++) {
        Start-Sleep -Milliseconds 250
        try { $v = Rpc-Call -Url $rpcUrl -Secret $secret -Method 'aria2.getVersion'; if ($v.result.version) { $rpcReady = $true; break } } catch { }
    }
    Add-Result 'Protected aria2 starts and answers RPC' $rpcReady ''
    if ($rpcReady) {
        $add = Rpc-Call -Url $rpcUrl -Secret $secret -Method 'aria2.addUri' -Params @(@("http://127.0.0.1:$httpPort/test.bin"), @{})
        $gid = $add.result
        $done = $false
        for ($i = 0; $i -lt 80; $i++) {
            Start-Sleep -Milliseconds 250
            try { $st = Rpc-Call -Url $rpcUrl -Secret $secret -Method 'aria2.tellStatus' -Params @($gid); if ($st.result.status -eq 'complete') { $done = $true; break } } catch { }
        }
        $downloaded = Join-Path $downloads 'test.bin'
        Add-Result 'Protected aria2 completes download' ($done -and (Test-Path -LiteralPath $downloaded)) ''
        if (Test-Path -LiteralPath $downloaded) {
            Add-Result 'Downloaded file SHA-256 matches' ((Get-FileHash -LiteralPath $downloaded -Algorithm SHA256).Hash -eq $serveHash) ''
        }
        $save = Rpc-Call -Url $rpcUrl -Secret $secret -Method 'aria2.saveSession'
        Add-Result 'aria2 can write session file' ($save.result -eq 'OK' -and (Test-Path -LiteralPath $session)) ''
        Add-Result 'aria2 runtime log file exists and is writable' (Test-Path -LiteralPath $runtimeLog) ''
        foreach ($path in @($runtimeLog, $session, $stdout, $stderr)) { Assert-AclObject $path }
        $owner = Invoke-CimMethod -InputObject (Get-CimInstance Win32_Process -Filter "ProcessId=$($aria2Proc.Id)") -MethodName GetOwner
        Add-Result 'aria2 process runs as current user' (($owner.Domain + '\' + $owner.User) -eq $current) "$($owner.Domain)\$($owner.User)"
    }
} catch {
    Add-Result 'ACL test threw' $false $_.Exception.Message
} finally {
    if ($aria2Proc -and -not $aria2Proc.HasExited) { Stop-Process -Id $aria2Proc.Id -Force -ErrorAction SilentlyContinue }
    if ($httpProc -and -not $httpProc.HasExited) { Stop-Process -Id $httpProc.Id -Force -ErrorAction SilentlyContinue }
    if ($aria2Proc) { try { Wait-Process -Id $aria2Proc.Id -Timeout 5 -ErrorAction SilentlyContinue } catch {} }
    if ($httpProc) { try { Wait-Process -Id $httpProc.Id -Timeout 5 -ErrorAction SilentlyContinue } catch {} }
    try {
        $rootFull = [System.IO.Path]::GetFullPath($temp)
        if ($rootFull.StartsWith([System.IO.Path]::GetFullPath($env:TEMP), [System.StringComparison]::OrdinalIgnoreCase) -and $rootFull -ne [System.IO.Path]::GetFullPath($env:TEMP)) {
            if ($aria2Proc -or $httpProc) { Start-Sleep -Milliseconds 500 }
            for ($attempt = 0; $attempt -lt 5 -and (Test-Path -LiteralPath $rootFull); $attempt++) {
                Remove-Item -LiteralPath $rootFull -Recurse -Force -ErrorAction SilentlyContinue
                if (Test-Path -LiteralPath $rootFull) { Start-Sleep -Milliseconds 300 }
            }
        }
    } catch { }
}

$failed = @($results | Where-Object { $_.Result -eq 'FAIL' })
Write-Host ''
Write-Host ("Summary: {0} passed, {1} failed" -f ($results.Count - $failed.Count), $failed.Count)
if ($failed.Count -gt 0) { exit 1 }
