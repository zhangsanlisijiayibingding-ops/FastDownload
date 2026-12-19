param(
    [string]$Setup = '',
    [string]$OutputPath = ''
)
$ErrorActionPreference = 'Stop'
$repo = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$version = (Get-Content -Raw -Encoding UTF8 -LiteralPath (Join-Path $repo 'VERSION')).Trim()
if (-not $Setup) { $Setup = Join-Path $repo "dist\test\FastDownload-$version-Setup-x64-test.exe" }
if (-not (Test-Path -LiteralPath $Setup)) { throw "Test setup not found: $Setup" }
if (-not $OutputPath) { $OutputPath = Join-Path $env:TEMP 'opencode\fd-1.2.1-acceptance\installer-lifecycle-results.json' }
$base = Join-Path $env:TEMP 'opencode\fd-1.2.1-acceptance\lifecycle'
$prodRoot = Join-Path $env:LOCALAPPDATA 'FastDownload'
$officialId = 'mfcdlgoeofmeagflclgafbfbfclbhaio'
$officialOrigin = "chrome-extension://$officialId/"
$results = [ordered]@{ startedAt = (Get-Date).ToString('o'); version = $version; setup = $Setup; phases = @(); assertions = @() }
$script:failCount = 0
$script:passCount = 0

function Assert($name, $cond, $detail) {
    $ok = [bool]$cond
    if ($ok) { $script:passCount++ } else { $script:failCount++ }
    $script:results.assertions += [ordered]@{ name = $name; ok = $ok; detail = [string]$detail }
    $tag = if ($ok) { 'PASS' } else { 'FAIL' }
    Write-Host ("[{0}] {1} :: {2}" -f $tag, $name, $detail)
}

function Get-HexHash([string]$text) {
    $bytes = [System.Text.Encoding]::UTF8.GetBytes($text)
    $sha = [System.Security.Cryptography.SHA256]::Create()
    try { return ([BitConverter]::ToString($sha.ComputeHash($bytes))).Replace('-', '').ToLowerInvariant() } finally { $sha.Dispose() }
}

function Get-RegSnapshot {
    $runKey = Get-Item 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run' -ErrorAction SilentlyContinue
    $runPairs = @()
    if ($runKey) { $runPairs = @($runKey.GetValueNames() | Sort-Object | ForEach-Object { "$_=$($runKey.GetValue($_))" }) }
    $fastRun = if ($runKey) { [string]$runKey.GetValue('FastDownload') } else { '' }
    $ldKey = Get-Item 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run\LenovoDisabled' -ErrorAction SilentlyContinue
    $ldNames = if ($ldKey) { @($ldKey.GetValueNames()) } else { @() }
    $ldPairs = @()
    if ($ldKey) { $ldPairs = @($ldNames | Sort-Object | ForEach-Object { "$_=$($ldKey.GetValue($_))" }) }
    $nh = [string](Get-ItemProperty 'HKCU:\Software\Microsoft\Edge\NativeMessagingHosts\com.fastdownload.bridge' -ErrorAction SilentlyContinue).'(default)'
    $saKey = Get-ItemProperty 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run' -ErrorAction SilentlyContinue
    $saProp = if ($saKey) { $saKey.PSObject.Properties | Where-Object { $_.Name -eq 'FastDownload' } | Select-Object -First 1 } else { $null }
    $saHex = if ($saProp -and $saProp.Value) { [BitConverter]::ToString([byte[]]$saProp.Value) } else { '' }
    $saAll = @()
    if ($saKey) { $saAll = @($saKey.PSObject.Properties | Where-Object { $_.Name -notmatch '^PS' } | Sort-Object Name | ForEach-Object { "$($_.Name)=$([BitConverter]::ToString([byte[]]$_.Value))" }) }
    $prodUnins = [string](Get-ItemProperty 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\{B7E6E3D2-6A1C-4A2E-9A5B-7C2F4D8E1A20}_is1' -ErrorAction SilentlyContinue).InstallLocation
    return [ordered]@{
        runCount = $runPairs.Count
        runHasFastDownload = [bool]$fastRun
        fastDownloadRun = $fastRun
        runDigest = Get-HexHash ($runPairs -join "`n")
        lenovoDisabledCount = $ldNames.Count
        lenovoDisabledContainsFastDownload = ($ldNames -contains 'FastDownload')
        lenovoDisabledDigest = Get-HexHash ($ldPairs -join "`n")
        startupApprovedHasFastDownload = [bool]$saProp
        startupApprovedFastDownload = $saHex
        startupApprovedDigest = Get-HexHash ($saAll -join "`n")
        nativeHostDefault = $nh
        prodUninstallLocation = $prodUnins
    }
}

function Get-ProdSnapshot {
    $m = Get-Content -Raw -Encoding UTF8 (Join-Path $prodRoot 'install-manifest.json') | ConvertFrom-Json
    $aria = @(Get-CimInstance Win32_Process -Filter "Name='aria2c.exe'" | Where-Object { $_.ExecutablePath -and $_.ExecutablePath.StartsWith($prodRoot, [StringComparison]::OrdinalIgnoreCase) } | Select-Object -ExpandProperty ProcessId | Sort-Object)
    $mgr = @(Get-CimInstance Win32_Process -Filter "Name='FastDownload.Manager.exe'" | Where-Object { $_.ExecutablePath -and $_.ExecutablePath.StartsWith($prodRoot, [StringComparison]::OrdinalIgnoreCase) -and $_.CommandLine -match 'proxy-watch' } | Select-Object -ExpandProperty ProcessId | Sort-Object)
    $hash = (Get-FileHash -Algorithm SHA256 (Join-Path $prodRoot 'install-manifest.json')).Hash.ToLower()
    return [ordered]@{ manifestHash = $hash; version = $m.version; startupEnabled = [bool]$m.startupEnabled; installedAt = $m.installedAt; aria2Pids = $aria; proxyWatchPids = $mgr; listener6800 = [bool](Get-NetTCPConnection -LocalPort 6800 -State Listen -ErrorAction SilentlyContinue) }
}

function Invoke-Exe($file, $arguments, $timeoutSec) {
    $psi = [Diagnostics.ProcessStartInfo]::new()
    $psi.FileName = $file
    $psi.Arguments = $arguments
    $psi.UseShellExecute = $false
    $psi.WindowStyle = 'Hidden'
    $psi.EnvironmentVariables['PATH'] = 'C:\Windows\System32;C:\Windows'
    $p = [Diagnostics.Process]::Start($psi)
    $done = $p.WaitForExit($timeoutSec * 1000)
    if (-not $done) { try { $p.Kill() } catch {}; return [ordered]@{ exit = -999; timedOut = $true } }
    return [ordered]@{ exit = $p.ExitCode; timedOut = $false }
}

function Invoke-Setup($root, $backup, $port, $tasks) {
    $argLine = "/VERYSILENT /SUPPRESSMSGBOXES /NORESTART /SP- /DIR=`"$root`" /BACKUPBASE=`"$backup`" /PORT=$port"
    if ($null -ne $tasks) { $argLine += " /TASKS=$tasks" }
    return Invoke-Exe $Setup $argLine 240
}

function Invoke-Manager($root, $port, $cmd, $outFile) {
    $mgr = Join-Path $root 'FastDownload.Manager.exe'
    $argLine = "$cmd --root `"$root`" --isolated-test --port $port"
    if ($outFile) { $argLine += " --output `"$outFile`"" }
    return Invoke-Exe $mgr $argLine 90
}

function Get-RootState($root, $port) {
    $manifestPath = Join-Path $root 'install-manifest.json'
    $manifest = if (Test-Path -LiteralPath $manifestPath) { Get-Content -Raw -Encoding UTF8 -LiteralPath $manifestPath | ConvertFrom-Json } else { $null }
    $startupPath = Join-Path $root '.test-state\startup.json'
    $startup = if (Test-Path -LiteralPath $startupPath) { Get-Content -Raw -Encoding UTF8 -LiteralPath $startupPath | ConvertFrom-Json } else { $null }
    $nhPath = Join-Path $root '.test-state\native-host-registration.json'
    $nhReg = if (Test-Path -LiteralPath $nhPath) { Get-Content -Raw -Encoding UTF8 -LiteralPath $nhPath | ConvertFrom-Json } else { $null }
    $aria = @(Get-CimInstance Win32_Process -Filter "Name='aria2c.exe'" | Where-Object { $_.ExecutablePath -and $_.ExecutablePath.StartsWith($root, [StringComparison]::OrdinalIgnoreCase) } | Select-Object -ExpandProperty ProcessId | Sort-Object)
    $mgr = @(Get-CimInstance Win32_Process -Filter "Name='FastDownload.Manager.exe'" | Where-Object { $_.ExecutablePath -and $_.ExecutablePath.StartsWith($root, [StringComparison]::OrdinalIgnoreCase) -and $_.CommandLine -match 'proxy-watch' } | Select-Object -ExpandProperty ProcessId | Sort-Object)
    $listen = @(Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue | Select-Object -ExpandProperty OwningProcess)
    $snapshotManifest = Join-Path $root "extension-$version\manifest.json"
    $snapshotVersion = if (Test-Path -LiteralPath $snapshotManifest) { (Get-Content -Raw -Encoding UTF8 -LiteralPath $snapshotManifest | ConvertFrom-Json).version } else { $null }
    return [ordered]@{
        rootExists = [bool](Test-Path -LiteralPath $root)
        manifestExists = [bool]$manifest
        version = if ($manifest) { $manifest.version } else { $null }
        installer = if ($manifest) { $manifest.installer } else { $null }
        extensionDir = if ($manifest) { $manifest.extensionDir } else { $null }
        startupEnabled = if ($manifest) { [bool]$manifest.startupEnabled } else { $null }
        installedAt = if ($manifest) { $manifest.installedAt } else { $null }
        rpcPort = if ($manifest) { $manifest.aria2RpcPort } else { $null }
        startup = $startup
        extensionSnapshotVersion = $snapshotVersion
        oldExtensionSnapshotExists = [bool](Test-Path -LiteralPath (Join-Path $root 'extension-1.2.0'))
        nativeHostRegistration = $nhReg
        aria2Pids = $aria
        proxyWatchPids = $mgr
        listenPids = $listen
    }
}

function Get-TestBackupState($backupRoot, $root) {
    $h = [System.BitConverter]::ToString([System.Security.Cryptography.SHA256]::Create().ComputeHash([System.Text.Encoding]::UTF8.GetBytes($root.ToLowerInvariant()))).Replace('-', '').Substring(0, 12)
    $p = Join-Path (Join-Path $backupRoot ("root-" + $h)) 'setup-state.json'
    if (Test-Path -LiteralPath $p) { return Get-Content -Raw -Encoding UTF8 -LiteralPath $p | ConvertFrom-Json }
    return $null
}

function Get-StartupWrites($state) {
    if ($null -eq $state -or $null -eq $state.startup) { return -1 }
    return [int]$state.startup.writes
}

function Compare-Reg($baseline, $current, $label) {
    $a = ($baseline | ConvertTo-Json -Depth 6 -Compress)
    $b = ($current | ConvertTo-Json -Depth 6 -Compress)
    Assert "$label real registry unchanged (Run/LenovoDisabled/StartupApproved/NativeHost/prod-uninstall)" ($a -eq $b) "equal=$($a -eq $b)"
}

function Compare-Prod($baseline, $label) {
    $now = Get-ProdSnapshot
    $same = (($baseline | ConvertTo-Json -Depth 5 -Compress) -eq ($now | ConvertTo-Json -Depth 5 -Compress))
    Assert "$label production install/processes untouched" $same ("manifestHash=$($now.manifestHash) aria2Pids=$($now.aria2Pids -join ',') proxyWatchPids=$($now.proxyWatchPids -join ',') port6800=$($now.listener6800)")
}

function Remove-TestInstall($root) {
    $unins = Join-Path $root 'unins000.exe'
    if (-not (Test-Path -LiteralPath $unins)) { return [ordered]@{ exit = $null; skipped = $true } }
    $ur = Invoke-Exe $unins '/VERYSILENT /SUPPRESSMSGBOXES /NORESTART' 180
    Start-Sleep -Milliseconds 800
    return $ur
}

try {
    if (Test-Path -LiteralPath $base) { Remove-Item -LiteralPath $base -Recurse -Force }
    New-Item -ItemType Directory -Force -Path (Split-Path -Parent $OutputPath) | Out-Null
    $reg0 = Get-RegSnapshot
    $prod0 = Get-ProdSnapshot
    $results.baseline = [ordered]@{ registrySummary = $reg0; prod = $prod0 }
    Write-Host ("BASELINE version={0} prodHash={1} runHasFastDownload={2} lenovoDisabledContainsFastDownload={3}" -f $version, $prod0.manifestHash, $reg0.runHasFastDownload, $reg0.lenovoDisabledContainsFastDownload)

    $root = Join-Path $base 'main\FastDownload App'
    $backup = Join-Path $base 'main\backups'
    $port = 16941
    $expectedCmd = '"' + (Join-Path $root 'FastDownload.Manager.exe') + '" --autostart'

    # 1. Fresh install with explicit startup task
    $r = Invoke-Setup $root $backup $port 'startup'
    $s1 = Get-RootState $root $port
    $bs1 = Get-TestBackupState $backup $root
    $secret1 = (Get-FileHash -Algorithm SHA256 (Join-Path $root 'config\secret.txt')).Hash.ToLower()
    Assert 'fresh install exit code 0' ($r.exit -eq 0 -and -not $r.timedOut) "exit=$($r.exit) timeout=$($r.timedOut)"
    Assert "fresh: manifest $version + installer + extension-1.2.1 + startupEnabled=true" ($s1.manifestExists -and $s1.version -eq $version -and $s1.installer -eq "FastDownload-$version-Setup-x64" -and $s1.extensionDir -eq (Join-Path $root "extension-$version") -and $s1.startupEnabled -eq $true) "version=$($s1.version) installer=$($s1.installer) extensionDir=$($s1.extensionDir)"
    Assert 'fresh: embedded extension snapshot is 1.2.1 and no extension-1.2.0 snapshot is created' ($s1.extensionSnapshotVersion -eq $version -and $s1.oldExtensionSnapshotExists -eq $false) "snapshot=$($s1.extensionSnapshotVersion) oldExists=$($s1.oldExtensionSnapshotExists)"
    Assert 'fresh: startup.json enabled=true, value matches, writes=1' ($s1.startup -and $s1.startup.enabled -eq $true -and $s1.startup.value -eq $expectedCmd -and (Get-StartupWrites $s1) -eq 1) "enabled=$($s1.startup.enabled) writes=$(Get-StartupWrites $s1) value=$($s1.startup.value)"
    $origins = if ($s1.nativeHostRegistration) { @($s1.nativeHostRegistration.allowedOrigins) } else { @() }
    Assert 'fresh: isolated native-host registration recorded (official origin only)' ($s1.nativeHostRegistration -and $origins.Count -eq 1 -and $origins -contains $officialOrigin -and $s1.nativeHostRegistration.manifestPath -eq (Join-Path $root 'native-host\com.fastdownload.bridge.json')) "origins=$($origins -join ',') manifest=$($s1.nativeHostRegistration.manifestPath)"
    Assert 'fresh: setup-state Finalized=true, RolledBack=false' ($bs1 -and $bs1.Finalized -eq $true -and $bs1.RolledBack -eq $false) "Finalized=$($bs1.Finalized) RolledBack=$($bs1.RolledBack) Existed=$($bs1.Existed)"
    Assert 'fresh: exactly 1 test aria2 + 1 test proxy-watch + listener on port' (($s1.aria2Pids.Count -eq 1) -and ($s1.proxyWatchPids.Count -eq 1) -and ($s1.listenPids.Count -ge 1)) "aria2=$($s1.aria2Pids -join ',') mgr=$($s1.proxyWatchPids -join ',') listen=$($s1.listenPids -join ',')"
    Compare-Reg $reg0 (Get-RegSnapshot) 'fresh:'
    Compare-Prod $prod0 'fresh:'
    $results.phases += [ordered]@{ phase = 'fresh'; state = $s1; backupState = $bs1; secretHash = $secret1 }

    # 2. Upgrade WITHOUT /TASKS: previous startup=true must be preserved and same value must not be rewritten
    Start-Sleep -Milliseconds 900
    $r = Invoke-Setup $root $backup $port $null
    $s2 = Get-RootState $root $port
    $bs2 = Get-TestBackupState $backup $root
    $secret2 = (Get-FileHash -Algorithm SHA256 (Join-Path $root 'config\secret.txt')).Hash.ToLower()
    Assert 'upgrade(no /TASKS) exit code 0' ($r.exit -eq 0 -and -not $r.timedOut) "exit=$($r.exit) timeout=$($r.timedOut)"
    Assert 'upgrade(no /TASKS): startup stays true + command + manifest true' ($s2.startup -and $s2.startup.enabled -eq $true -and $s2.startup.value -eq $expectedCmd -and $s2.startupEnabled -eq $true) "enabled=$($s2.startup.enabled) manifestStartup=$($s2.startupEnabled) value=$($s2.startup.value)"
    Assert 'upgrade(no /TASKS): identical startup value is not rewritten (writes stays 1)' ((Get-StartupWrites $s2) -eq 1) "writes=$(Get-StartupWrites $s2)"
    Assert 'upgrade(no /TASKS): installedAt advanced and PreviousVersion is 1.2.1' ($s2.installedAt -ne $s1.installedAt -and $bs2 -and $bs2.Existed -eq $true -and $bs2.PreviousVersion -eq $version -and $bs2.Finalized -eq $true) "before=$($s1.installedAt) after=$($s2.installedAt) prev=$($bs2.PreviousVersion)"
    Assert 'upgrade(no /TASKS): config secret preserved' ($secret1 -eq $secret2) "same=$($secret1 -eq $secret2)"
    Assert 'upgrade(no /TASKS): single test aria2 + proxy-watch' (($s2.aria2Pids.Count -eq 1) -and ($s2.proxyWatchPids.Count -eq 1)) "aria2=$($s2.aria2Pids -join ',') mgr=$($s2.proxyWatchPids -join ',')"
    Compare-Reg $reg0 (Get-RegSnapshot) 'upgrade-no-tasks:'
    Compare-Prod $prod0 'upgrade-no-tasks:'
    $results.phases += [ordered]@{ phase = 'upgrade-no-tasks'; state = $s2; backupState = $bs2; secretHash = $secret2 }

    # 3. Manager repair command
    $repairOut = Join-Path $base 'main\repair.json'
    $rr = Invoke-Manager $root $port 'repair' $repairOut
    $s3 = Get-RootState $root $port
    $repairJson = if (Test-Path $repairOut) { Get-Content -Raw -Encoding UTF8 $repairOut } else { '{}' }
    Assert 'manager repair exit 0 + engine running' ($rr.exit -eq 0 -and $repairJson -match '"engineRunning"\s*:\s*true') "exit=$($rr.exit)"
    Assert 'manager repair: startup true, same value, writes still 1, manifest true' ($s3.startup.enabled -eq $true -and $s3.startup.value -eq $expectedCmd -and (Get-StartupWrites $s3) -eq 1 -and $s3.startupEnabled -eq $true) "enabled=$($s3.startup.enabled) writes=$(Get-StartupWrites $s3)"
    Assert 'manager repair: manifest installedAt unchanged' ($s3.installedAt -eq $s2.installedAt) "installedAt=$($s3.installedAt)"
    Compare-Reg $reg0 (Get-RegSnapshot) 'manager-repair:'
    Compare-Prod $prod0 'manager-repair:'
    $results.phases += [ordered]@{ phase = 'manager-repair'; state = $s3 }

    # 4. Setup repair WITHOUT /TASKS
    $r = Invoke-Setup $root $backup $port $null
    $s4 = Get-RootState $root $port
    $secret4 = (Get-FileHash -Algorithm SHA256 (Join-Path $root 'config\secret.txt')).Hash.ToLower()
    Assert 'setup repair(no /TASKS) exit 0' ($r.exit -eq 0 -and -not $r.timedOut) "exit=$($r.exit)"
    Assert 'setup repair(no /TASKS): startup true, writes still 1, secret preserved' ($s4.startup.enabled -eq $true -and $s4.startupEnabled -eq $true -and (Get-StartupWrites $s4) -eq 1 -and $secret4 -eq $secret1) "enabled=$($s4.startup.enabled) writes=$(Get-StartupWrites $s4) secretSame=$($secret4 -eq $secret1)"
    Compare-Reg $reg0 (Get-RegSnapshot) 'setup-repair:'
    Compare-Prod $prod0 'setup-repair:'
    $results.phases += [ordered]@{ phase = 'setup-repair'; state = $s4 }

    # 5. Explicit cancel startup (/TASKS=!startup)
    $r = Invoke-Setup $root $backup $port '!startup'
    $s5 = Get-RootState $root $port
    Assert 'explicit cancel startup exit 0' ($r.exit -eq 0) "exit=$($r.exit)"
    Assert 'explicit cancel startup: enabled=false, value=null, writes=2, manifest false' ($s5.startup -and $s5.startup.enabled -eq $false -and $null -eq $s5.startup.value -and (Get-StartupWrites $s5) -eq 2 -and $s5.startupEnabled -eq $false) "enabled=$($s5.startup.enabled) writes=$(Get-StartupWrites $s5) manifestStartup=$($s5.startupEnabled)"
    Assert 'explicit cancel startup: engine still started (single test aria2)' (($s5.aria2Pids.Count -eq 1) -and ($s5.proxyWatchPids.Count -eq 1)) "aria2=$($s5.aria2Pids -join ',') mgr=$($s5.proxyWatchPids -join ',')"
    Compare-Reg $reg0 (Get-RegSnapshot) 'cancel-startup:'
    Compare-Prod $prod0 'cancel-startup:'
    $results.phases += [ordered]@{ phase = 'cancel-startup'; state = $s5 }

    # 6. Upgrade WITHOUT /TASKS after user chose no startup: must stay false and not rewrite
    $r = Invoke-Setup $root $backup $port $null
    $s6 = Get-RootState $root $port
    Assert 'upgrade(no /TASKS) after cancel exit 0' ($r.exit -eq 0) "exit=$($r.exit)"
    Assert 'upgrade(no /TASKS) after cancel: startup stays false, value null, writes stays 2, manifest false' ($s6.startup.enabled -eq $false -and $null -eq $s6.startup.value -and (Get-StartupWrites $s6) -eq 2 -and $s6.startupEnabled -eq $false) "enabled=$($s6.startup.enabled) writes=$(Get-StartupWrites $s6) manifestStartup=$($s6.startupEnabled)"
    Compare-Reg $reg0 (Get-RegSnapshot) 'upgrade-after-cancel:'
    Compare-Prod $prod0 'upgrade-after-cancel:'
    $results.phases += [ordered]@{ phase = 'upgrade-after-cancel'; state = $s6 }

    # 7. Re-enable startup explicitly
    $r = Invoke-Setup $root $backup $port 'startup'
    $s7 = Get-RootState $root $port
    $secret7 = (Get-FileHash -Algorithm SHA256 (Join-Path $root 'config\secret.txt')).Hash.ToLower()
    Assert 're-enable startup exit 0' ($r.exit -eq 0) "exit=$($r.exit)"
    Assert 're-enable startup: enabled=true + value, writes=3, manifest true, secret preserved' ($s7.startup.enabled -eq $true -and $s7.startup.value -eq $expectedCmd -and (Get-StartupWrites $s7) -eq 3 -and $s7.startupEnabled -eq $true -and $secret7 -eq $secret1) "enabled=$($s7.startup.enabled) writes=$(Get-StartupWrites $s7) manifestStartup=$($s7.startupEnabled) secretSame=$($secret7 -eq $secret1)"
    Compare-Reg $reg0 (Get-RegSnapshot) 're-enable:'
    Compare-Prod $prod0 're-enable:'
    $results.phases += [ordered]@{ phase = 're-enable-startup'; state = $s7 }

    # 8. Uninstall test root
    $ur = Remove-TestInstall $root
    Start-Sleep -Seconds 1
    $s8 = Get-RootState $root $port
    $testUninsKey = (Get-ItemProperty 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\{C8F7D4E3-7B2D-4B3F-8B6C-8D3A5E9F2B31}_is1' -ErrorAction SilentlyContinue).InstallLocation
    Assert 'uninstall exit 0' ($ur.exit -eq 0) "exit=$($ur.exit)"
    Assert 'uninstall: test processes stopped and port freed' (($s8.aria2Pids.Count -eq 0) -and ($s8.proxyWatchPids.Count -eq 0) -and ($s8.listenPids.Count -eq 0)) "aria2=$($s8.aria2Pids -join ',') mgr=$($s8.proxyWatchPids -join ',') listen=$($s8.listenPids -join ',')"
    Assert 'uninstall: isolated startup state removed' (-not (Test-Path -LiteralPath (Join-Path $root '.test-state\startup.json'))) "startupJsonExists=$(Test-Path -LiteralPath (Join-Path $root '.test-state\startup.json'))"
    Assert 'uninstall: program files removed (unins000.exe gone)' (-not (Test-Path -LiteralPath (Join-Path $root 'unins000.exe'))) "uninsExists=$(Test-Path -LiteralPath (Join-Path $root 'unins000.exe'))"
    Assert 'uninstall: test uninstall registry entry removed' (-not $testUninsKey) "testUninsLocation=$testUninsKey"
    Compare-Reg $reg0 (Get-RegSnapshot) 'uninstall:'
    Compare-Prod $prod0 'uninstall:'
    $results.phases += [ordered]@{ phase = 'uninstall'; state = $s8 }

    # Extra characterization roots for default / explicit / no-startup fresh installs
    function Run-Char($label, $port, $freshTasks) {
        $rroot = Join-Path $base "$label\FastDownload App"
        $rbackup = Join-Path $base "$label\backups"
        $r1 = Invoke-Setup $rroot $rbackup $port $freshTasks
        $st1 = Get-RootState $rroot $port
        $r2 = Invoke-Setup $rroot $rbackup $port $null
        $st2 = Get-RootState $rroot $port
        $r3 = Invoke-Setup $rroot $rbackup $port $null
        $st3 = Get-RootState $rroot $port
        $freshDesc = if ($null -eq $freshTasks) { '<none>' } else { $freshTasks }
        Write-Host ("CHAR {0}: fresh(/TASKS={1}) exit={2} startup={3} writes={4}; upgrade1 exit={5} startup={6} writes={7}; upgrade2 exit={8} startup={9} writes={10}" -f $label, $freshDesc, $r1.exit, $st1.startup.enabled, (Get-StartupWrites $st1), $r2.exit, $st2.startup.enabled, (Get-StartupWrites $st2), $r3.exit, $st3.startup.enabled, (Get-StartupWrites $st3))
        $un = Remove-TestInstall $rroot
        Start-Sleep -Milliseconds 600
        $results.phases += [ordered]@{ phase = "char-$label"; freshTasks = $freshDesc; fresh = $st1; upgrade1 = $st2; upgrade2 = $st3; uninstallExit = $un.exit }
        return [ordered]@{ fresh = $st1; upgrade1 = $st2; upgrade2 = $st3; uninstallExit = $un.exit }
    }
    $c1 = Run-Char 'char-default' 16942 $null
    Assert 'char-default: fresh silent default startup=true, writes=1' ($c1.fresh.startup.enabled -eq $true -and $c1.fresh.startupEnabled -eq $true -and (Get-StartupWrites $c1.fresh) -eq 1) "startup=$($c1.fresh.startup.enabled) writes=$(Get-StartupWrites $c1.fresh)"
    Assert 'char-default: repeated silent upgrades(no /TASKS) preserve startup=true and writes=1' ($c1.upgrade1.startup.enabled -eq $true -and $c1.upgrade1.startupEnabled -eq $true -and $c1.upgrade2.startup.enabled -eq $true -and $c1.upgrade2.startupEnabled -eq $true -and (Get-StartupWrites $c1.upgrade1) -eq 1 -and (Get-StartupWrites $c1.upgrade2) -eq 1) "u1=$($c1.upgrade1.startup.enabled)/w$(Get-StartupWrites $c1.upgrade1) u2=$($c1.upgrade2.startup.enabled)/w$(Get-StartupWrites $c1.upgrade2)"

    $c2 = Run-Char 'char-startup' 16943 'startup'
    Assert 'char-startup: repeated silent upgrades(no /TASKS) preserve selected startup=true (no checkedonce regression) and writes=1' ($c2.upgrade1.startup.enabled -eq $true -and $c2.upgrade1.startupEnabled -eq $true -and $c2.upgrade2.startup.enabled -eq $true -and $c2.upgrade2.startupEnabled -eq $true -and (Get-StartupWrites $c2.upgrade1) -eq 1 -and (Get-StartupWrites $c2.upgrade2) -eq 1) "u1=$($c2.upgrade1.startup.enabled)/w$(Get-StartupWrites $c2.upgrade1) u2=$($c2.upgrade2.startup.enabled)/w$(Get-StartupWrites $c2.upgrade2)"

    $c3 = Run-Char 'char-nostart' 16944 '!startup'
    Assert 'char-nostart: fresh /TASKS=!startup -> startup=false, writes=1' ($c3.fresh.startup.enabled -eq $false -and $c3.fresh.startupEnabled -eq $false -and (Get-StartupWrites $c3.fresh) -eq 1) "startup=$($c3.fresh.startup.enabled) writes=$(Get-StartupWrites $c3.fresh)"
    Assert 'char-nostart: repeated silent upgrades(no /TASKS) preserve deselected startup=false and writes=1' ($c3.upgrade1.startup.enabled -eq $false -and $c3.upgrade1.startupEnabled -eq $false -and $c3.upgrade2.startup.enabled -eq $false -and $c3.upgrade2.startupEnabled -eq $false -and (Get-StartupWrites $c3.upgrade1) -eq 1 -and (Get-StartupWrites $c3.upgrade2) -eq 1) "u1=$($c3.upgrade1.startup.enabled)/w$(Get-StartupWrites $c3.upgrade1) u2=$($c3.upgrade2.startup.enabled)/w$(Get-StartupWrites $c3.upgrade2)"

    Compare-Reg $reg0 (Get-RegSnapshot) 'all-tests-end:'
    Compare-Prod $prod0 'all-tests-end:'
}
catch {
    Write-Host ("SCRIPT ERROR: {0}" -f $_.Exception.Message)
    $results.error = $_.Exception.Message + ' @ ' + $_.ScriptStackTrace
    $script:failCount++
}
finally {
    $results.finishedAt = (Get-Date).ToString('o')
    $results.passCount = $script:passCount
    $results.failCount = $script:failCount
    $results | ConvertTo-Json -Depth 12 | Set-Content -Encoding UTF8 -LiteralPath $OutputPath
    Write-Host ("SUMMARY pass={0} fail={1} results={2}" -f $script:passCount, $script:failCount, $OutputPath)
    if ($script:failCount -ne 0) { exit 1 }
}
