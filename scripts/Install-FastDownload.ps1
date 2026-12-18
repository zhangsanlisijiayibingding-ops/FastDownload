#requires -Version 7.6
[CmdletBinding()]
param(
    [string]$InstallDir = (Join-Path $env:LOCALAPPDATA 'FastDownload'),
    [string]$DownloadDir = (Join-Path $env:USERPROFILE 'Downloads'),
    [switch]$NoAutostart,
    [switch]$NoStart,
    [switch]$ForceAria2Download,
    [string]$Aria2CandidatePath = '',
    [string]$Aria2CandidateSha256 = '',
    [string]$Aria2PatchSha256 = '',
    [int]$RpcPort = 6800,
    [switch]$IsolatedTest
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'Aria2Common.ps1')

$SourceRoot = Split-Path -Parent $PSScriptRoot
$Aria2Version = '1.37.0'
$Aria2Url = 'https://github.com/aria2/aria2/releases/download/release-1.37.0/aria2-1.37.0-win-64bit-build1.zip'
$Aria2Sha256 = '67D015301EEF0B612191212D564C5BB0A14B5B9C4796B76454276A4D28D9B288'
# Fixed release-candidate identity for non-isolated installs. Test overrides are
# accepted only together with -IsolatedTest and are never packaged for release.
$ReleaseAria2CandidateSha256 = '79cb8706019ae0be40d33aeb81a943ecefdcd4f9ab9fab675ac97e131991f389'
$ReleaseAria2PatchSha256 = '3400405501a60da7cff5222b895870717046eb0316401745485ed0985ad03c79'
if (-not $IsolatedTest -and (
    $PSBoundParameters.ContainsKey('Aria2CandidatePath') -or
    $PSBoundParameters.ContainsKey('Aria2CandidateSha256') -or
    $PSBoundParameters.ContainsKey('Aria2PatchSha256') -or
    $RpcPort -ne 6800)) {
    throw 'Candidate override and custom RPC port parameters are restricted to -IsolatedTest.'
}
if (-not $IsolatedTest -and [string]::IsNullOrWhiteSpace($Aria2CandidatePath)) {
    $bundledCandidate = Join-Path $SourceRoot 'payload\aria2c.exe'
    if (Test-Path -LiteralPath $bundledCandidate) {
        $Aria2CandidatePath = $bundledCandidate
        $Aria2CandidateSha256 = $ReleaseAria2CandidateSha256
        $Aria2PatchSha256 = $ReleaseAria2PatchSha256
    }
}
$TaskName = 'FastDownload aria2'
$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
$Root = [System.IO.Path]::GetFullPath($InstallDir)
$backupDir = Join-Path $Root "backups\$stamp"

function Write-Step {
    param([string]$Message)
    Write-Output "==> $Message"
}

function Backup-Path {
    param(
        [Parameter(Mandatory)][string]$Path,
        [Parameter(Mandatory)][string]$Label
    )
    if (-not (Test-Path -LiteralPath $Path)) { return }
    $dest = Join-Path $backupDir $Label
    New-Item -ItemType Directory -Path (Split-Path -Parent $dest) -Force | Out-Null
    Copy-Item -LiteralPath $Path -Destination $dest -Recurse -Force
    Write-Step "Backed up $Label -> $dest"
}

function New-SecureSecret {
    $bytes = [byte[]]::new(32)
    [System.Security.Cryptography.RandomNumberGenerator]::Fill($bytes)
    return (($bytes | ForEach-Object { $_.ToString('x2') }) -join '')
}

function Protect-File {
    param([string]$Path)
    $sid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value
    & icacls.exe $Path /inheritance:r /grant:r "*${sid}:(F)" | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "Failed to set ACL on $Path" }
}

function Protect-DirectoryTree {
    param([string]$Path)
    if (-not (Test-Path -LiteralPath $Path)) { return }
    # Apply directory/file-compatible ACEs individually. Using icacls /T with
    # inheritable-only flags produces an empty DACL on files on Windows 11,
    # which would make rollback backups unreadable.
    Protect-FastDownloadData -Path $Path
}

function Install-Aria2 {
    param([string]$BinDir)
    $exe = Join-Path $BinDir 'aria2c.exe'

    if (-not [string]::IsNullOrWhiteSpace($Aria2CandidatePath)) {
        if (-not (Test-Path -LiteralPath $Aria2CandidatePath)) {
            throw "aria2 candidate not found: $Aria2CandidatePath"
        }
        if ([string]::IsNullOrWhiteSpace($Aria2CandidateSha256)) {
            throw 'aria2 candidate SHA-256 is required for verified offline installation.'
        }
        $actualHash = (Get-FileHash -LiteralPath $Aria2CandidatePath -Algorithm SHA256).Hash
        if ($actualHash -ne $Aria2CandidateSha256.ToUpperInvariant()) {
            throw "aria2 candidate SHA-256 mismatch. Expected $($Aria2CandidateSha256.ToUpperInvariant()), got $actualHash"
        }
        New-Item -ItemType Directory -Path $BinDir -Force | Out-Null
        $tempExe = Join-Path $BinDir ('aria2c.candidate-' + [guid]::NewGuid().ToString('N') + '.exe')
        $backupExe = Join-Path $backupDir 'bin\aria2c.exe'
        try {
            Copy-Item -LiteralPath $Aria2CandidatePath -Destination $tempExe -Force
            $line = (& $tempExe --version 2>&1 | Select-Object -First 1)
            if ($line -notmatch [regex]::Escape($Aria2Version)) {
                throw "aria2 candidate version check failed: $line"
            }
            if (Test-Path -LiteralPath $exe) {
                New-Item -ItemType Directory -Path (Split-Path -Parent $backupExe) -Force | Out-Null
                Copy-Item -LiteralPath $exe -Destination $backupExe -Force
            }
            Copy-Item -LiteralPath $tempExe -Destination $exe -Force
            $installedLine = (& $exe --version 2>&1 | Select-Object -First 1)
            if ($installedLine -notmatch [regex]::Escape($Aria2Version)) {
                throw "Installed aria2 version check failed: $installedLine"
            }
            Write-Step "aria2 candidate installed: $installedLine (SHA-256 verified)"
            return
        }
        catch {
            if (Test-Path -LiteralPath $backupExe) {
                Copy-Item -LiteralPath $backupExe -Destination $exe -Force
                Write-Step 'aria2 upgrade failed; previous aria2c.exe restored from backup'
            }
            elseif (Test-Path -LiteralPath $exe) {
                Remove-Item -LiteralPath $exe -Force -ErrorAction SilentlyContinue
            }
            throw
        }
        finally {
            Remove-Item -LiteralPath $tempExe -Force -ErrorAction SilentlyContinue
        }
    }

    if (-not $ForceAria2Download -and (Test-Path -LiteralPath $exe)) {
        try {
            $line = (& $exe --version 2>&1 | Select-Object -First 1)
            if ($line -match [regex]::Escape($Aria2Version)) {
                Write-Step "Existing aria2 $Aria2Version found in $BinDir (reused)"
                return
            }
        }
        catch { }
    }

    New-Item -ItemType Directory -Path $BinDir -Force | Out-Null
    $temp = Join-Path ([System.IO.Path]::GetTempPath()) ("fastdownload-aria2-" + [guid]::NewGuid().ToString('N'))
    New-Item -ItemType Directory -Path $temp -Force | Out-Null
    $zip = Join-Path $temp 'aria2.zip'
    try {
        Write-Step "Downloading official aria2 $Aria2Version from GitHub Releases"
        Invoke-WebRequest -Uri $Aria2Url -OutFile $zip -UseBasicParsing -TimeoutSec 120
        $hash = (Get-FileHash -LiteralPath $zip -Algorithm SHA256).Hash
        if ($hash -ne $Aria2Sha256) {
            throw "aria2 archive SHA-256 mismatch. Expected $Aria2Sha256, got $hash"
        }
        Write-Step 'SHA-256 verified against the official release asset'
        Expand-Archive -LiteralPath $zip -DestinationPath $temp -Force
        $found = Get-ChildItem -LiteralPath $temp -Recurse -Filter 'aria2c.exe' | Select-Object -First 1
        if (-not $found) { throw 'aria2c.exe was not found inside the official archive.' }
        $payloadDir = $found.Directory.FullName
        Copy-Item -Path (Join-Path $payloadDir '*') -Destination $BinDir -Recurse -Force
        $line = (& (Join-Path $BinDir 'aria2c.exe') --version 2>&1 | Select-Object -First 1)
        if ($line -notmatch [regex]::Escape($Aria2Version)) {
            throw "Installed aria2 version check failed: $line"
        }
        Write-Step "aria2 installed: $line"
    }
    finally {
        Remove-Item -LiteralPath $temp -Recurse -Force -ErrorAction SilentlyContinue
    }
}

Write-Step "FastDownload installer source: $SourceRoot"
Write-Step "Install target: $Root"
Write-Step "Default download directory: $DownloadDir"

if (-not (Test-Path -LiteralPath $SourceRoot)) { throw "Invalid source root: $SourceRoot" }
if (-not (Test-Path -LiteralPath (Join-Path $SourceRoot 'extension\manifest.json'))) {
    throw 'extension\manifest.json is missing from the source tree.'
}

New-Item -ItemType Directory -Path $Root -Force | Out-Null
foreach ($d in @('bin', 'config', 'data', 'scripts', 'extension', 'docs', 'tests', 'backups')) {
    New-Item -ItemType Directory -Path (Join-Path $Root $d) -Force | Out-Null
}

# Stop an existing FastDownload service before replacing files. Never touch any other aria2.
$installedStop = Join-Path $Root 'scripts\Stop-FastDownload.ps1'
if (-not $IsolatedTest -and (Test-Path -LiteralPath $installedStop)) {
    Write-Step 'Stopping existing FastDownload service (if running)'
    try { & $installedStop -Quiet | Out-Null } catch { Write-Warning $_ }
}

# Back up anything this installer is about to update.
Backup-Path -Path (Join-Path $Root 'config\aria2.conf') -Label 'config\aria2.conf'
Backup-Path -Path (Join-Path $Root 'config\secret.txt') -Label 'config\secret.txt'
Backup-Path -Path (Join-Path $Root 'extension') -Label 'extension'
Backup-Path -Path (Join-Path $Root 'scripts') -Label 'scripts'

if (-not $IsolatedTest -and (Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue)) {
    New-Item -ItemType Directory -Path $backupDir -Force | Out-Null
    $taskXml = Export-ScheduledTask -TaskName $TaskName
    Set-Content -LiteralPath (Join-Path $backupDir 'scheduled-task.xml') -Value $taskXml -Encoding utf8
    Write-Step "Backed up existing scheduled task -> $(Join-Path $backupDir 'scheduled-task.xml')"
}

# Backups can contain the RPC secret (aria2.conf). Keep them user-only too.
if (Test-Path -LiteralPath $backupDir) {
    Protect-DirectoryTree -Path $backupDir
    Write-Step 'Backup directory ACL restricted to the current user'
}

Install-Aria2 -BinDir (Join-Path $Root 'bin')

$extensionDest = Join-Path $Root 'extension'
if ($SourceRoot -eq $Root) {
    Write-Step 'Installer is running from the installed tree; code copy skipped (repair/config mode)'
}
else {
    Write-Step 'Copying runtime scripts and extension'
    Copy-Item -Path (Join-Path $SourceRoot 'scripts\*.ps1') -Destination (Join-Path $Root 'scripts') -Force
    if (Test-Path -LiteralPath $extensionDest) {
        Get-ChildItem -LiteralPath $extensionDest -Force | Remove-Item -Recurse -Force
    }
    Copy-Item -Path (Join-Path $SourceRoot 'extension\*') -Destination $extensionDest -Recurse -Force
    Copy-Item -Path (Join-Path $SourceRoot 'config\aria2.conf.template') -Destination (Join-Path $Root 'config') -Force
    if (Test-Path -LiteralPath (Join-Path $SourceRoot 'tests')) {
        Copy-Item -Path (Join-Path $SourceRoot 'tests\*') -Destination (Join-Path $Root 'tests') -Recurse -Force
    }
    if (Test-Path -LiteralPath (Join-Path $SourceRoot 'docs')) {
        # Ship only user-facing documentation; internal phase/audit notes stay
        # in the release evidence directory and are not installed on disk.
        foreach ($docName in @('ARCHITECTURE.md', 'MANUAL-STEPS.md', 'TESTING.md', 'PRIVACY-PERMISSIONS.md', 'PRIVACY-POLICY.md', 'RELEASE-NOTES-1.1.0.md', 'RELEASE-NOTES-1.1.1.md', 'VPN-PROXY.md', 'FAQ-TROUBLESHOOTING.md', 'UNSIGNED-BINARY-NOTICE.md', 'EDGE-LOCAL-UPGRADE.md')) {
            $srcDoc = Join-Path $SourceRoot "docs\$docName"
            if (Test-Path -LiteralPath $srcDoc) {
                Copy-Item -LiteralPath $srcDoc -Destination (Join-Path $Root 'docs') -Force
            }
        }
    }
    foreach ($doc in @('README.md', 'CHANGELOG.md', 'LICENSE', 'SECURITY.md', 'THIRD_PARTY_LICENSES.md', 'DEPENDENCIES.md', 'DEPENDENCY-SECURITY.md', 'SOURCE-AND-BUILD.md', 'sbom.cdx.json', 'VERSION', 'build-phase1245-rc-mingw64.sh')) {
        $src = Join-Path $SourceRoot $doc
        if (Test-Path -LiteralPath $src) { Copy-Item -LiteralPath $src -Destination (Join-Path $Root $doc) -Force }
    }
    foreach ($dir in @('licenses', 'patches', 'source')) {
        $srcDir = Join-Path $SourceRoot $dir
        if (Test-Path -LiteralPath $srcDir) {
            $destDir = Join-Path $Root $dir
            if (Test-Path -LiteralPath $destDir) { Remove-Item -LiteralPath $destDir -Recurse -Force }
            Copy-Item -LiteralPath $srcDir -Destination $destDir -Recurse -Force
        }
    }
}

New-Item -ItemType Directory -Path $DownloadDir -Force | Out-Null
Protect-FastDownloadData -Path (Join-Path $Root 'data')
$configPath = Join-Path $Root 'config\aria2.conf'
$secretPath = Join-Path $Root 'config\secret.txt'
$sessionPath = Join-Path $Root 'data\session.txt'
if (-not (Test-Path -LiteralPath $sessionPath)) {
    New-Item -ItemType File -Path $sessionPath -Force | Out-Null
}
# Re-check after creating/repairing session.txt: existing files require an
# explicit ACE; new files must inherit the protected data ACL.
Protect-FastDownloadData -Path (Join-Path $Root 'data')
Write-Step 'aria2 data directory (session and logs) ACL restricted to the current user'

$secret = $null
if (Test-Path -LiteralPath $secretPath) {
    $secret = (Get-Content -LiteralPath $secretPath -Raw).Trim()
}
if (-not $secret -and (Test-Path -LiteralPath $configPath)) {
    $m = [regex]::Match((Get-Content -LiteralPath $configPath -Raw), '(?m)^\s*rpc-secret\s*=\s*(.+?)\s*$')
    if ($m.Success) { $secret = $m.Groups[1].Value.Trim() }
}
$newSecret = $false
if (-not $secret) {
    $secret = New-SecureSecret
    $newSecret = $true
}
if ($newSecret -or -not (Test-Path -LiteralPath $secretPath)) {
    Set-Content -LiteralPath $secretPath -Value $secret -Encoding utf8 -NoNewline
    Write-Step 'Generated a new 256-bit RPC secret (value not displayed)'
}

$template = Get-Content -LiteralPath (Join-Path $Root 'config\aria2.conf.template') -Raw
$config = $template.Replace('__RPC_SECRET__', $secret).
    Replace('__DOWNLOAD_DIR__', $DownloadDir).
    Replace('__SESSION_FILE__', $sessionPath).
    Replace('__RPC_PORT__', [string]$RpcPort)
Set-Content -LiteralPath $configPath -Value $config -Encoding utf8
Protect-File -Path $secretPath
Protect-File -Path $configPath
Write-Step 'aria2.conf written; secret and config ACL restricted to the current user'

$pwsh = (Get-Command pwsh -ErrorAction Stop).Source
if (-not $NoAutostart -and -not $IsolatedTest) {
    Write-Step "Registering logon autostart task '$TaskName' (limited user, no admin)"
    $action = New-ScheduledTaskAction -Execute $pwsh `
        -Argument "-NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$Root\scripts\Start-FastDownload.ps1`" -Quiet" `
        -WorkingDirectory $Root
    $trigger = New-ScheduledTaskTrigger -AtLogOn -User "$env:USERDOMAIN\$env:USERNAME"
    try { $trigger.Delay = 'PT10S' } catch {}
    $principal = New-ScheduledTaskPrincipal -UserId "$env:USERDOMAIN\$env:USERNAME" -LogonType Interactive -RunLevel Limited
    $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
        -StartWhenAvailable -MultipleInstances IgnoreNew -ExecutionTimeLimit ([TimeSpan]::Zero) `
        -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1)
    Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Principal $principal `
        -Settings $settings -Description 'FastDownload local aria2 RPC service (loopback only)' -Force | Out-Null
    Write-Step "Scheduled task registered: $TaskName"
}
else {
    Write-Step 'Skipped scheduled task registration (-NoAutostart or isolated test)'
}

if (-not $NoStart -and -not $IsolatedTest) {
    Write-Step 'Starting FastDownload service'
    $started = $false
    if (-not $NoAutostart) {
        try {
            Start-ScheduledTask -TaskName $TaskName
            $deadline = (Get-Date).AddSeconds(35)
            while ((Get-Date) -lt $deadline) {
                try {
                    $v = Invoke-Aria2Rpc -Method 'aria2.getVersion' -Secret $secret -Port 6800 -TimeoutSec 2
                    $started = $true
                    break
                }
                catch { Start-Sleep -Milliseconds 500 }
            }
        }
        catch { Write-Warning "Task start failed: $($_.Exception.Message)" }
    }
    if (-not $started) {
        & (Join-Path $Root 'scripts\Start-FastDownload.ps1') | Out-Null
    }
    $status = & (Join-Path $Root 'scripts\Get-FastDownloadStatus.ps1') -Json | ConvertFrom-Json
    if (-not $status.RpcOnline) { throw 'Installation finished but fastDownload RPC is not online. Run Get-FastDownloadStatus.ps1 for details.' }
    Write-Step "Service online: aria2 $($status.Aria2Version), RPC 127.0.0.1:6800, loopback only=$($status.LoopbackOnly)"
}
else {
    Write-Step 'Skipped service start (-NoStart or isolated test)'
}

$manifest = [ordered]@{
    product          = 'FastDownload'
    version          = '1.1.1'
    installedAt      = (Get-Date).ToString('o')
    installDir       = $Root
    extensionDir     = (Join-Path $Root 'extension')
    downloadDir      = $DownloadDir
    aria2Version     = $Aria2Version
    aria2Sha256      = $Aria2Sha256
    aria2BinarySha256 = if (Test-Path -LiteralPath (Join-Path $Root 'bin\aria2c.exe')) { (Get-FileHash -LiteralPath (Join-Path $Root 'bin\aria2c.exe') -Algorithm SHA256).Hash } else { $null }
    aria2Source      = if ($Aria2CandidatePath) { 'fastdownload-patched-1.37.0+phase1244' } else { 'official-aria2-1.37.0' }
    aria2PatchSha256 = if ($Aria2PatchSha256) { $Aria2PatchSha256 } else { $null }
    aria2Signed      = if (Test-Path -LiteralPath (Join-Path $Root 'bin\aria2c.exe')) { [string](Get-AuthenticodeSignature -LiteralPath (Join-Path $Root 'bin\aria2c.exe')).Status -eq 'Valid' } else { $false }
    aria2RpcPort     = $RpcPort
    rpcUrl           = "http://127.0.0.1:$RpcPort/jsonrpc"
    autostartTask    = if ($NoAutostart) { $null } else { $TaskName }
    secretFile       = $secretPath
}
$manifest | ConvertTo-Json -Depth 4 | Set-Content -LiteralPath (Join-Path $Root 'install-manifest.json') -Encoding utf8

Write-Output ''
Write-Output 'FastDownload installation complete.'
Write-Output "  Install dir  : $Root"
Write-Output "  Extension    : $(Join-Path $Root 'extension')"
Write-Output "  Downloads    : $DownloadDir"
Write-Output "  RPC secret   : stored in $secretPath (not displayed)"
Write-Output '  Copy secret  : run scripts\Show-Secret.ps1 (copies to clipboard)'
Write-Output '  Next         : load the unpacked extension in Chrome/Edge, then paste the secret in its settings page.'
