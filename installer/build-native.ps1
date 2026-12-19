[CmdletBinding()]
param(
    [ValidateSet('Release', 'Test')]
    [string]$Configuration = 'Release',
    [string]$OutDir = '',
    [switch]$IncludeDevHost
)

$ErrorActionPreference = 'Stop'
$repo = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
if (-not $OutDir) {
    $OutDir = Join-Path $repo 'native\dist'
    if ($Configuration -eq 'Test') { $OutDir = Join-Path $repo 'native\dist-test' }
}
New-Item -ItemType Directory -Force -Path $OutDir | Out-Null

$cscCandidates = @(
    (Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'),
    (Join-Path $env:WINDIR 'Microsoft.NET\Framework\v4.0.30319\csc.exe')
)
$csc = $cscCandidates | Where-Object { Test-Path -LiteralPath $_ } | Select-Object -First 1
if (-not $csc) { throw '未找到 Windows 自带的 .NET Framework 4.x C# 编译器 (csc.exe)。' }

$core = Join-Path $repo 'native\FastDownload.Core.cs'
$proxy = Join-Path $repo 'native\FastDownload.Proxy.cs'
$manager = Join-Path $repo 'native\FastDownload.Manager.cs'
$hostSource = Join-Path $repo 'native\FastDownload.NativeHost.cs'
$refs = @('/r:System.dll', '/r:System.Core.dll', '/r:System.Web.Extensions.dll', '/r:System.Security.dll', '/r:System.Management.dll')

function Invoke-Csc {
    param([string[]]$Arguments)
    & $csc @Arguments
    if ($LASTEXITCODE -ne 0) { throw "csc.exe 编译失败 (exit $LASTEXITCODE)" }
}

$managerDefines = @()
if ($Configuration -eq 'Test') { $managerDefines = @('/define:TEST_BUILD') }
$managerOut = Join-Path $OutDir 'FastDownload.Manager.exe'
Invoke-Csc (@('/nologo', '/target:winexe', '/platform:x64', '/optimize+', "/out:$managerOut") + $managerDefines + $refs + @($core, $proxy, $manager))
Write-Output "Built $managerOut"

$hostOut = Join-Path $OutDir 'FastDownload.NativeHost.exe'
Invoke-Csc (@('/nologo', '/target:exe', '/platform:x64', '/optimize+', "/out:$hostOut") + $refs + @($core, $proxy, $hostSource))
Write-Output "Built $hostOut"

if ($Configuration -eq 'Release' -or $IncludeDevHost) {
    $devOut = Join-Path $OutDir 'FastDownload.NativeHost.Dev.exe'
    Invoke-Csc (@('/nologo', '/target:exe', '/platform:x64', '/optimize+', '/define:DEV_HOST', "/out:$devOut") + $refs + @($core, $proxy, $hostSource))
    Write-Output "Built $devOut"
}
