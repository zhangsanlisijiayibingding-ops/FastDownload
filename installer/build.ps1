[CmdletBinding()]
param(
    [ValidateSet('Release', 'Test')]
    [string]$Configuration = 'Release',
    [string]$InnoCompiler = '',
    [string]$Aria2Path = '',
    [switch]$SkipNativeBuild
)

$ErrorActionPreference = 'Stop'
$repo = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$workspace = Split-Path -Parent $repo
if (-not $InnoCompiler) {
    $candidates = @(
        $env:INNO_SETUP_HOME ? (Join-Path $env:INNO_SETUP_HOME 'ISCC.exe') : '',
        'C:\Program Files (x86)\Inno Setup 6\ISCC.exe',
        'C:\Program Files\Inno Setup 6\ISCC.exe'
    ) | Where-Object { $_ -and (Test-Path -LiteralPath $_) }
    $InnoCompiler = $candidates | Select-Object -First 1
}
if (-not $InnoCompiler -or -not (Test-Path -LiteralPath $InnoCompiler)) {
    throw '未找到 Inno Setup 6 命令行编译器 ISCC.exe。请安装 Inno Setup 6.7.4+ 并通过 -InnoCompiler 指定 ISCC.exe 路径。'
}

if (-not $SkipNativeBuild) {
    & (Join-Path $PSScriptRoot 'build-native.ps1') -Configuration $Configuration
    if ($LASTEXITCODE -ne 0) { throw 'Native build failed.' }
}

$stage = Join-Path $repo 'build\staging'
if ($Configuration -eq 'Test') { $stage = Join-Path $repo 'build\staging-test' }
if (Test-Path -LiteralPath $stage) { Remove-Item -LiteralPath $stage -Recurse -Force }
foreach ($d in @('bin', 'config', 'scripts', 'extension', 'docs', 'licenses', 'patches', 'source', 'tests')) {
    New-Item -ItemType Directory -Force -Path (Join-Path $stage $d) | Out-Null
}

# lib\payload aria2c.exe: reuse the verified 1.1.1 patched aria2 binary unchanged.
$cacheDir = Join-Path $repo 'build\cache'
New-Item -ItemType Directory -Force -Path $cacheDir | Out-Null
$cachedAria2 = Join-Path $cacheDir 'aria2c.exe'
if ($Aria2Path) {
    Copy-Item -LiteralPath $Aria2Path -Destination $cachedAria2 -Force
} elseif (-not (Test-Path -LiteralPath $cachedAria2)) {
    $installerZip = Join-Path $workspace 'FastDownload-release-assets\github-v1.1.1\FastDownload-1.1.1-windows-x64-installer.zip'
    if (-not (Test-Path -LiteralPath $installerZip)) { throw "缺少 aria2c.exe。请通过 -Aria2Path 指定，或提供 1.1.1 官方安装包：$installerZip" }
    $tmpZipDir = Join-Path $cacheDir 'extract'
    if (Test-Path -LiteralPath $tmpZipDir) { Remove-Item -LiteralPath $tmpZipDir -Recurse -Force }
    Expand-Archive -LiteralPath $installerZip -DestinationPath $tmpZipDir -Force
    $found = Get-ChildItem -LiteralPath $tmpZipDir -Recurse -Filter 'aria2c.exe' | Select-Object -First 1
    if (-not $found) { throw '1.1.1 官方安装包中未找到 payload\aria2c.exe。' }
    Copy-Item -LiteralPath $found.FullName -Destination $cachedAria2 -Force
    Remove-Item -LiteralPath $tmpZipDir -Recurse -Force -ErrorAction SilentlyContinue
}
$aria2Hash = (Get-FileHash -LiteralPath $cachedAria2 -Algorithm SHA256).Hash.ToLowerInvariant()
$expectedAria2 = '79cb8706019ae0be40d33aeb81a943ecefdcd4f9ab9fab675ac97e131991f389'
if ($aria2Hash -ne $expectedAria2) { throw "aria2c.exe SHA-256 不匹配：$aria2Hash（期望 $expectedAria2）" }
Copy-Item -LiteralPath $cachedAria2 -Destination (Join-Path $stage 'bin\aria2c.exe') -Force

$nativeOut = Join-Path $repo 'native\dist'
if ($Configuration -eq 'Test') { $nativeOut = Join-Path $repo 'native\dist-test' }
Copy-Item -LiteralPath (Join-Path $nativeOut 'FastDownload.Manager.exe') -Destination (Join-Path $stage 'FastDownload.Manager.exe') -Force
Copy-Item -LiteralPath (Join-Path $nativeOut 'FastDownload.NativeHost.exe') -Destination (Join-Path $stage 'FastDownload.NativeHost.exe') -Force

Copy-Item -LiteralPath (Join-Path $repo 'config\aria2.conf.template') -Destination (Join-Path $stage 'config\aria2.conf.template') -Force
Copy-Item -Path (Join-Path $repo 'scripts\*.ps1') -Destination (Join-Path $stage 'scripts') -Force
if (Test-Path -LiteralPath (Join-Path $repo 'Install-FastDownload.cmd')) { Copy-Item -LiteralPath (Join-Path $repo 'Install-FastDownload.cmd') -Destination (Join-Path $stage 'Install-FastDownload.cmd') -Force }
Copy-Item -Path (Join-Path $repo 'extension\*') -Destination (Join-Path $stage 'extension') -Recurse -Force
if (Test-Path -LiteralPath (Join-Path $repo 'tests')) { Copy-Item -Path (Join-Path $repo 'tests\*') -Destination (Join-Path $stage 'tests') -Recurse -Force }
foreach ($dir in @('licenses', 'patches', 'source')) {
    Copy-Item -Path (Join-Path $repo "$dir\*") -Destination (Join-Path $stage $dir) -Recurse -Force
}
$docs = @('ARCHITECTURE.md','MANUAL-STEPS.md','TESTING.md','PRIVACY-PERMISSIONS.md','PRIVACY-POLICY.md','RELEASE-NOTES-1.1.0.md','RELEASE-NOTES-1.1.1.md','RELEASE-NOTES-1.2.0.md','RELEASE-NOTES-1.2.1.md','INSTALL-WINDOWS-1.2.0.md','INSTALL-WINDOWS-1.2.1.md','RESEARCH-1.2.0.md','RESEARCH-1.2.1.md','SECURITY-REVIEW-1.2.0.md','ROLLBACK-1.2.0.md','TEST-REPORT-1.2.0.md','TEST-REPORT-1.2.1.md','VPN-PROXY.md','FAQ-TROUBLESHOOTING.md','UNSIGNED-BINARY-NOTICE.md','EDGE-LOCAL-UPGRADE.md')
foreach ($doc in $docs) {
    $src = Join-Path $repo "docs\$doc"
    if (Test-Path -LiteralPath $src) { Copy-Item -LiteralPath $src -Destination (Join-Path $stage "docs\$doc") -Force }
}
foreach ($doc in @('README.md','CHANGELOG.md','LICENSE','SECURITY.md','THIRD_PARTY_LICENSES.md','DEPENDENCIES.md','DEPENDENCY-SECURITY.md','SOURCE-AND-BUILD.md','sbom.cdx.json','VERSION')) {
    $src = Join-Path $repo $doc
    if (Test-Path -LiteralPath $src) { Copy-Item -LiteralPath $src -Destination (Join-Path $stage $doc) -Force }
}

$manifest = Get-Content -Raw -Encoding UTF8 -LiteralPath (Join-Path $stage 'extension\manifest.json') | ConvertFrom-Json
if ($manifest.version -ne '1.2.1') { throw "扩展 manifest 版本不是 1.2.1: $($manifest.version)" }
if (-not ($manifest.permissions -contains 'nativeMessaging')) { throw '扩展 manifest 缺少 nativeMessaging 权限。' }
$nativeConfig = Get-Content -Raw -Encoding UTF8 -LiteralPath (Join-Path $stage 'extension\native-config.js')
if ($nativeConfig -notmatch "com\.fastdownload\.bridge'") { throw '生产扩展 native-config.js 未使用生产 host 名。' }

# Ensure Chinese literals in the installer script are compiled as UTF-8 (BOM).
$issPath = Join-Path $PSScriptRoot 'FastDownload.iss'
$issText = Get-Content -Raw -Encoding UTF8 -LiteralPath $issPath
[IO.File]::WriteAllText($issPath, $issText, [Text.UTF8Encoding]::new($true))

$outDir = Join-Path $repo 'dist'
$outputBase = 'FastDownload-1.2.1-Setup-x64'
if ($Configuration -eq 'Test') {
    $outDir = Join-Path $repo 'dist\test'
    $outputBase = 'FastDownload-1.2.1-Setup-x64-test'
}
New-Item -ItemType Directory -Force -Path $outDir | Out-Null
$isccArgs = @('/Qp', "/DStageDir=$stage", "/DOutputDir=$outDir", "/DOutputBaseFilename=$outputBase")
if ($Configuration -eq 'Test') { $isccArgs += '/DTestBuild=1' }
& $InnoCompiler @isccArgs $issPath
if ($LASTEXITCODE -ne 0) { throw "ISCC.exe 编译失败 (exit $LASTEXITCODE)" }
$setup = Join-Path $outDir ($outputBase + '.exe')
if (-not (Test-Path -LiteralPath $setup)) { throw "安装程序未生成：$setup" }
$hash = (Get-FileHash -LiteralPath $setup -Algorithm SHA256).Hash.ToLowerInvariant()
$size = (Get-Item -LiteralPath $setup).Length
Write-Output "BUILT $setup size=$size sha256=$hash"
