#requires -Version 7.6
Set-StrictMode -Version Latest

$script:FastDownloadRpcId = 0

function Get-FastDownloadRoot {
    param([string]$ScriptRoot = $PSScriptRoot)
    return (Split-Path -Parent $ScriptRoot)
}

function Resolve-FastDownloadInstallRoot {
    param(
        [Parameter(Mandatory)][string]$Root,
        [string]$LocalAppData = $env:LOCALAPPDATA
    )
    if ([string]::IsNullOrWhiteSpace($LocalAppData)) {
        throw 'LOCALAPPDATA is not set; refusing to resolve the FastDownload install root.'
    }
    if ([string]::IsNullOrWhiteSpace($Root)) {
        throw 'The FastDownload install root is empty.'
    }
    $base = [System.IO.Path]::GetFullPath($LocalAppData)
    $base = [System.IO.Path]::TrimEndingDirectorySeparator($base)
    $expected = [System.IO.Path]::GetFullPath((Join-Path $base 'FastDownload'))
    $expected = [System.IO.Path]::TrimEndingDirectorySeparator($expected)
    $resolved = [System.IO.Path]::GetFullPath($Root)
    $resolved = [System.IO.Path]::TrimEndingDirectorySeparator($resolved)
    if (-not [string]::Equals($resolved, $expected, [System.StringComparison]::OrdinalIgnoreCase)) {
        throw "Refusing to uninstall from an unexpected path: $resolved (expected $expected)"
    }
    return $resolved
}

function Get-FastDownloadConfigValue {
    param(
        [Parameter(Mandatory)][string]$ConfigPath,
        [Parameter(Mandatory)][string]$Key,
        [string]$Default = $null
    )
    if (-not (Test-Path -LiteralPath $ConfigPath)) { return $Default }
    $pattern = '(?m)^\s*' + [regex]::Escape($Key) + '\s*=\s*(.+?)\s*$'
    $m = [regex]::Match((Get-Content -LiteralPath $ConfigPath -Raw), $pattern)
    if ($m.Success) { return $m.Groups[1].Value.Trim() }
    return $Default
}

function Get-FastDownloadSecret {
    param([Parameter(Mandatory)][string]$Root)
    $secretFile = Join-Path $Root 'config\secret.txt'
    if (Test-Path -LiteralPath $secretFile) {
        $value = (Get-Content -LiteralPath $secretFile -Raw).Trim()
        if ($value) { return $value }
    }
    $conf = Join-Path $Root 'config\aria2.conf'
    $value = Get-FastDownloadConfigValue -ConfigPath $conf -Key 'rpc-secret'
    if ($value) { return $value }
    throw 'RPC secret is missing. Run Install-FastDownload.ps1 first.'
}

function Get-FastDownloadRpcPort {
    param([Parameter(Mandatory)][string]$Root)
    $conf = Join-Path $Root 'config\aria2.conf'
    $raw = Get-FastDownloadConfigValue -ConfigPath $conf -Key 'rpc-listen-port' -Default '6800'
    $port = 0
    if (-not [int]::TryParse($raw, [ref]$port)) { $port = 6800 }
    return $port
}

function Invoke-Aria2Rpc {
    param(
        [Parameter(Mandatory)][string]$Method,
        [object[]]$Params = @(),
        [int]$TimeoutSec = 8,
        [string]$Secret,
        [int]$Port = 0
    )
    if (-not $Secret) {
        throw 'Internal error: RPC secret was not supplied to Invoke-Aria2Rpc.'
    }
    if ($Port -le 0) { $Port = 6800 }
    $script:FastDownloadRpcId++
    $allParams = @("token:$Secret") + @($Params)
    $payload = @{
        jsonrpc = '2.0'
        id      = "fastdownload-$($script:FastDownloadRpcId)"
        method  = $Method
        params  = $allParams
    } | ConvertTo-Json -Depth 12 -Compress
    try {
        # Local aria2 RPC must never inherit HTTP_PROXY/HTTPS_PROXY or a
        # Windows system proxy, even when NO_PROXY is missing.
        $response = Invoke-RestMethod -Uri "http://127.0.0.1:$Port/jsonrpc" `
            -Method Post -ContentType 'application/json; charset=utf-8' `
            -Body ([Text.Encoding]::UTF8.GetBytes($payload)) -TimeoutSec $TimeoutSec -NoProxy
    }
    catch {
        throw "Cannot reach aria2 RPC at 127.0.0.1:$Port : $($_.Exception.Message)"
    }
    if ($response.PSObject.Properties.Name -contains 'error' -and $null -ne $response.error) {
        $code = $response.error.code
        $message = $response.error.message
        throw "aria2 RPC error ${code}: $message"
    }
    if (-not ($response.PSObject.Properties.Name -contains 'result')) {
        throw 'aria2 RPC returned a response without a result field.'
    }
    return $response.result
}

function Wait-FastDownloadRpc {
    param(
        [Parameter(Mandatory)][string]$Secret,
        [int]$Port = 6800,
        [int]$TimeoutSec = 20
    )
    $deadline = (Get-Date).AddSeconds($TimeoutSec)
    $last = $null
    while ((Get-Date) -lt $deadline) {
        try {
            return (Invoke-Aria2Rpc -Method 'aria2.getVersion' -Secret $Secret -Port $Port -TimeoutSec 2)
        }
        catch {
            $last = $_.Exception.Message
            Start-Sleep -Milliseconds 400
        }
    }
    throw "aria2 RPC did not become ready within ${TimeoutSec}s. Last error: $last"
}

function Get-FastDownloadRegistryProxySettings {
    param([string]$Path = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Internet Settings')
    try {
        return Get-ItemProperty -Path $Path -ErrorAction Stop
    }
    catch {
        return $null
    }
}

function Test-FastDownloadLoopbackAddress {
    param([string]$Address)
    if ([string]::IsNullOrWhiteSpace($Address)) { return $false }
    $value = $Address.Trim().Trim('[', ']')
    $ip = $null
    if ([System.Net.IPAddress]::TryParse($value, [ref]$ip)) {
        return [System.Net.IPAddress]::IsLoopback($ip)
    }
    return [string]::Equals($value, 'localhost', [System.StringComparison]::OrdinalIgnoreCase)
}

function ConvertTo-FastDownloadProxyEndpoint {
    param(
        [AllowEmptyString()][string]$Value,
        [ValidateSet('http', 'https')][string]$Protocol = 'http'
    )
    if ([string]::IsNullOrWhiteSpace($Value)) { return $null }
    $raw = $Value.Trim()
    $hostName = $null
    $port = 0
    if ($raw -match '://') {
        $uri = $null
        if (-not [System.Uri]::TryCreate($raw, [System.UriKind]::Absolute, [ref]$uri)) { return $null }
        if ($uri.Scheme -ne 'http') { return $null }
        if (-not [string]::IsNullOrEmpty($uri.UserInfo)) { return $null }
        if ($uri.AbsolutePath -notin @('', '/')) { return $null }
        if (-not [string]::IsNullOrEmpty($uri.Query) -or -not [string]::IsNullOrEmpty($uri.Fragment)) { return $null }
        $hostName = $uri.Host.Trim('[', ']')
        $port = $uri.Port
    }
    else {
        if ($raw -match '@' -or $raw -match '[/?#]') { return $null }
        if ($raw -match '^\[([^\]]+)\]:(\d+)$') {
            $hostName = $Matches[1]
            $port = [int]$Matches[2]
        }
        elseif ($raw -match '^([^:]+):(\d+)$') {
            $hostName = $Matches[1]
            $port = [int]$Matches[2]
        }
        else {
            return $null
        }
    }
    if ([string]::IsNullOrWhiteSpace($hostName)) { return $null }
    if ($port -lt 1 -or $port -gt 65535) { return $null }
    $ip = $null
    if ([System.Net.IPAddress]::TryParse($hostName, [ref]$ip)) {
        if (-not [System.Net.IPAddress]::IsLoopback($ip)) { return $null }
        $hostName = $ip.ToString()
    }
    elseif (-not [string]::Equals($hostName, 'localhost', [System.StringComparison]::OrdinalIgnoreCase)) {
        return $null
    }
    $displayHost = if ($hostName.Contains(':')) { "[$hostName]" } else { $hostName }
    return [pscustomobject]@{
        Protocol = 'http'
        Host     = $hostName
        Port     = $port
        Address  = "http://${displayHost}:$port"
    }
}

function Get-FastDownloadSystemProxy {
    param([object]$Settings)
    if ($null -eq $Settings) {
        $Settings = Get-FastDownloadRegistryProxySettings
    }
    $unavailable = {
        param([string]$Reason, [object]$Http = $null, [object]$Https = $null)
        return [pscustomobject]@{
            Available    = $false
            HttpEndpoint = $Http
            HttpsEndpoint = $Https
            Reason       = $Reason
        }
    }
    if ($null -eq $Settings) {
        return (& $unavailable 'Cannot read the current-user Internet Settings registry key.')
    }
    $props = @($Settings.PSObject.Properties | ForEach-Object { $_.Name })
    $enabled = $false
    if ($props -contains 'ProxyEnable') {
        try { $enabled = ([int]$Settings.ProxyEnable -eq 1) } catch { $enabled = $false }
    }
    if (-not $enabled) {
        $reason = 'System proxy is disabled (ProxyEnable is not 1).'
        if (($props -contains 'AutoConfigURL') -and -not [string]::IsNullOrWhiteSpace([string]$Settings.AutoConfigURL)) {
            $reason = 'System proxy is disabled; PAC (AutoConfigURL) is not executed.'
        }
        return (& $unavailable $reason)
    }
    $raw = if ($props -contains 'ProxyServer') { [string]$Settings.ProxyServer } else { '' }
    if ([string]::IsNullOrWhiteSpace($raw)) {
        $reason = 'ProxyEnable is 1 but ProxyServer is empty.'
        if (($props -contains 'AutoConfigURL') -and -not [string]::IsNullOrWhiteSpace([string]$Settings.AutoConfigURL)) {
            $reason = 'ProxyServer is empty; PAC (AutoConfigURL) is not executed.'
        }
        return (& $unavailable $reason)
    }
    $httpRaw = $null
    $httpsRaw = $null
    if ($raw -match '=') {
        foreach ($part in $raw.Split(';')) {
            if ([string]::IsNullOrWhiteSpace($part)) { continue }
            $eq = $part.IndexOf('=')
            if ($eq -lt 1) { return (& $unavailable 'System ProxyServer has an invalid protocol-specific format.') }
            $name = $part.Substring(0, $eq).Trim().ToLowerInvariant()
            $value = $part.Substring($eq + 1).Trim()
            switch ($name) {
                'http' { $httpRaw = $value }
                'https' { $httpsRaw = $value }
                'socks' { }
                'socks5' { }
                default { }
            }
        }
    }
    else {
        $httpRaw = $raw.Trim()
        $httpsRaw = $raw.Trim()
    }
    $http = ConvertTo-FastDownloadProxyEndpoint -Value $httpRaw -Protocol 'http'
    $https = ConvertTo-FastDownloadProxyEndpoint -Value $httpsRaw -Protocol 'https'
    if ($null -eq $http -or $null -eq $https) {
        $reason = 'System ProxyServer is not a complete pair of valid loopback HTTP endpoints.'
        if ($null -eq $httpRaw -and $null -eq $httpsRaw) {
            $reason = 'System ProxyServer has no HTTP or HTTPS endpoint (SOCKS-only is not supported).'
        }
        return (& $unavailable $reason $http $https)
    }
    return [pscustomobject]@{
        Available     = $true
        HttpEndpoint  = $http
        HttpsEndpoint = $https
        Reason        = ''
    }
}

function Get-FastDownloadMainCoreCandidate {
    param(
        [object[]]$Processes,
        [scriptblock]$ConfigReader
    )
    if ($null -eq $Processes) {
        $Processes = @(Get-CimInstance Win32_Process -Filter "Name = 'core.exe'" -ErrorAction SilentlyContinue)
    }
    $candidates = @()
    foreach ($proc in @($Processes)) {
        $procProps = @($proc.PSObject.Properties | ForEach-Object { $_.Name })
        $procName = if ($procProps -contains 'Name') { [System.IO.Path]::GetFileNameWithoutExtension([string]$proc.Name) } else { '' }
        if ($procName -and $procName -ine 'core') { continue }
        $exePath = if ($procProps -contains 'ExecutablePath') { [string]$proc.ExecutablePath } else { '' }
        if ([string]::IsNullOrWhiteSpace($exePath)) { continue }
        if ([System.IO.Path]::GetFileName($exePath) -ine 'core.exe') { continue }
        $cmd = if ($procProps -contains 'CommandLine') { [string]$proc.CommandLine } else { '' }
        if ([string]::IsNullOrWhiteSpace($cmd)) { continue }
        $m = [regex]::Match($cmd, '(?i)(?:^|\s)(?:-f|--conf)\s+(?:"([^"]+)"|(\S+))')
        if (-not $m.Success) { continue }
        $configPath = if ($m.Groups[1].Success) { $m.Groups[1].Value } else { $m.Groups[2].Value }
        if ([string]::IsNullOrWhiteSpace($configPath)) { continue }
        if ($configPath -match '(?i)(^|[\\/])clashExtra([\\/]|$)') { continue }
        $procId = if ($procProps -contains 'ProcessId') { [int]$proc.ProcessId } else { 0 }
        if ($procId -le 0) { continue }
        $candidates += [pscustomobject]@{
            ProcessId       = $procId
            ProcessName     = 'core'
            ExecutablePath  = $exePath
            ConfigPath      = $configPath
        }
    }
    if ($candidates.Count -eq 0) {
        throw 'FlyBird main core.exe was not uniquely identified (no non-clashExtra config candidate was found).'
    }
    if ($candidates.Count -gt 1) {
        $ids = ($candidates | ForEach-Object { $_.ProcessId }) -join ', '
        throw "FlyBird main core.exe is ambiguous; refusing to select a port. Candidates: $ids."
    }
    $candidate = $candidates[0]
    $reader = $ConfigReader
    if ($null -eq $reader) {
        $reader = { param($path) Get-Content -LiteralPath $path -Raw -ErrorAction Stop }
    }
    try {
        $text = [string](& $reader $candidate.ConfigPath)
    }
    catch {
        throw "Cannot read FlyBird main core config '$($candidate.ConfigPath)': $($_.Exception.Message)"
    }
    $pattern = '(?m)^[ \t]*mixed-port[ \t]*:[ \t]*["'']?(\d+)["'']?[ \t]*(?:#.*)?\r?$'
    $portMatches = [regex]::Matches($text, $pattern)
    if ($portMatches.Count -eq 0) {
        throw "FlyBird main core config '$($candidate.ConfigPath)' has no mixed-port value."
    }
    if ($portMatches.Count -gt 1) {
        throw "FlyBird main core config '$($candidate.ConfigPath)' has duplicate or ambiguous mixed-port definitions."
    }
    $port = [int]$portMatches[0].Groups[1].Value
    if ($port -lt 1 -or $port -gt 65535) {
        throw "FlyBird main core mixed-port is invalid: $port."
    }
    return [pscustomobject]@{
        ProcessId      = $candidate.ProcessId
        ProcessName    = 'core'
        ExecutablePath = $candidate.ExecutablePath
        ConfigPath     = $candidate.ConfigPath
        Port           = $port
    }
}

function Test-FastDownloadProxyEndpoint {
    param(
        [string]$HostName = '127.0.0.1',
        [Parameter(Mandatory)][int]$Port,
        [int]$ExpectedProcessId = 0,
        [string]$ExpectedProcessPath = '',
        [string[]]$AllowedProcessNames = @('core'),
        [object[]]$Listeners = $null,
        [scriptblock]$ProcessResolver = $null,
        [scriptblock]$TcpTest = $null,
        [int]$TcpTimeoutMs = 2000
    )
    $unhealthy = {
        param([string]$Reason, [object]$OwnerPid = $null, [string]$ProcessName = '')
        return [pscustomobject]@{
            Healthy     = $false
            HostName    = $HostName
            Port        = $Port
            Pid         = $OwnerPid
            ProcessName = $ProcessName
            Reason      = $Reason
        }
    }
    if (-not (Test-FastDownloadLoopbackAddress -Address $HostName)) {
        return (& $unhealthy 'Proxy address is not a loopback address.')
    }
    if ($Port -lt 1 -or $Port -gt 65535) {
        return (& $unhealthy 'Proxy port is outside 1-65535.')
    }
    if ($null -eq $Listeners) {
        $Listeners = @(Get-FastDownloadListener -Port $Port)
    }
    $Listeners = @($Listeners)
    if ($Listeners.Count -eq 0) {
        return (& $unhealthy 'No listener exists on the proxy port.')
    }
    $nonLoopback = @($Listeners | Where-Object { -not (Test-FastDownloadLoopbackAddress -Address ([string]$_.LocalAddress)) })
    if ($nonLoopback.Count -gt 0) {
        return (& $unhealthy 'The listener is not bound exclusively to a loopback address.')
    }
    $owners = @($Listeners | ForEach-Object { [int]$_.OwningProcess } | Select-Object -Unique)
    if ($owners.Count -ne 1) {
        return (& $unhealthy 'The proxy port has an ambiguous listening PID.')
    }
    $ownerPid = [int]$owners[0]
    if ($ExpectedProcessId -gt 0 -and $ownerPid -ne $ExpectedProcessId) {
        return (& $unhealthy "Listener PID $ownerPid does not match the expected core PID $ExpectedProcessId." $ownerPid)
    }
    $proc = $null
    try {
        if ($null -ne $ProcessResolver) { $proc = & $ProcessResolver $ownerPid }
        else { $proc = Get-Process -Id $ownerPid -ErrorAction Stop }
    }
    catch {
        return (& $unhealthy "Cannot inspect listener PID $ownerPid." $ownerPid)
    }
    if ($null -eq $proc) {
        return (& $unhealthy "Listener PID $ownerPid has no process object." $ownerPid)
    }
    $processName = [string]$proc.ProcessName
    if ($AllowedProcessNames.Count -gt 0 -and $processName -notin $AllowedProcessNames) {
        return (& $unhealthy "Listener process '$processName' is not an allowed proxy core." $ownerPid $processName)
    }
    if (-not [string]::IsNullOrWhiteSpace($ExpectedProcessPath)) {
        $procProps = @($proc.PSObject.Properties | ForEach-Object { $_.Name })
        $actualPath = if ($procProps -contains 'Path') { [string]$proc.Path } elseif ($procProps -contains 'ExecutablePath') { [string]$proc.ExecutablePath } else { '' }
        if ([string]::IsNullOrWhiteSpace($actualPath) -or -not [string]::Equals([System.IO.Path]::GetFullPath($actualPath), [System.IO.Path]::GetFullPath($ExpectedProcessPath), [System.StringComparison]::OrdinalIgnoreCase)) {
            return (& $unhealthy "Listener process path '$actualPath' does not match the expected core executable." $ownerPid $processName)
        }
    }
    $tcpOk = $false
    try {
        if ($null -ne $TcpTest) {
            $tcpOk = [bool](& $TcpTest $HostName $Port)
        }
        else {
            $client = [System.Net.Sockets.TcpClient]::new()
            try {
                $task = $client.ConnectAsync($HostName, $Port)
                if ($task.Wait($TcpTimeoutMs) -and $client.Connected) { $tcpOk = $true }
            }
            finally {
                $client.Dispose()
            }
        }
    }
    catch {
        $tcpOk = $false
    }
    if (-not $tcpOk) {
        return (& $unhealthy 'TCP connection to the proxy failed.' $ownerPid $processName)
    }
    return [pscustomobject]@{
        Healthy     = $true
        HostName    = $HostName
        Port        = $Port
        Pid         = $ownerPid
        ProcessName = $processName
        Reason      = ''
    }
}

function Get-FastDownloadProxyAttempt {
    param(
        [object]$SystemProxySettings,
        [object[]]$Processes,
        [scriptblock]$ConfigReader,
        [scriptblock]$ProcessResolver,
        [scriptblock]$TcpTest,
        [scriptblock]$ListenerProvider,
        [string[]]$AllowedProcessNames = @('core')
    )
    $getListeners = {
        param([int]$CandidatePort)
        if ($null -ne $ListenerProvider) { return (& $ListenerProvider $CandidatePort) }
        return @(Get-FastDownloadListener -Port $CandidatePort)
    }
    $failures = [System.Collections.Generic.List[string]]::new()
    $core = $null
    $fatalCoreError = $false
    try {
        $core = Get-FastDownloadMainCoreCandidate -Processes $Processes -ConfigReader $ConfigReader
    }
    catch {
        $coreMessage = $_.Exception.Message
        $failures.Add("FlyBird main core identity: $coreMessage")
        if ($coreMessage -match '(?i)ambiguous|duplicate|has no mixed-port|mixed-port is invalid|Cannot read FlyBird') {
            $fatalCoreError = $true
        }
    }
    $system = Get-FastDownloadSystemProxy -Settings $SystemProxySettings
    if ($system.Available -and $null -ne $core) {
        $httpListeners = & $getListeners $system.HttpEndpoint.Port
        $httpsListeners = & $getListeners $system.HttpsEndpoint.Port
        $httpHealth = Test-FastDownloadProxyEndpoint -HostName $system.HttpEndpoint.Host -Port $system.HttpEndpoint.Port -ExpectedProcessId $core.ProcessId -ExpectedProcessPath $core.ExecutablePath -AllowedProcessNames $AllowedProcessNames -Listeners $httpListeners -ProcessResolver $ProcessResolver -TcpTest $TcpTest
        $httpsHealth = Test-FastDownloadProxyEndpoint -HostName $system.HttpsEndpoint.Host -Port $system.HttpsEndpoint.Port -ExpectedProcessId $core.ProcessId -ExpectedProcessPath $core.ExecutablePath -AllowedProcessNames $AllowedProcessNames -Listeners $httpsListeners -ProcessResolver $ProcessResolver -TcpTest $TcpTest
        if ($httpHealth.Healthy -and $httpsHealth.Healthy) {
            return [pscustomobject]@{
                HttpProxy   = $system.HttpEndpoint.Address
                HttpsProxy  = $system.HttpsEndpoint.Address
                HttpPort    = $system.HttpEndpoint.Port
                HttpsPort   = $system.HttpsEndpoint.Port
                Source      = 'system'
                Pid         = $httpHealth.Pid
                ProcessName = $httpHealth.ProcessName
            }
        }
        $failures.Add("system proxy HTTP: $($httpHealth.Reason)")
        $failures.Add("system proxy HTTPS: $($httpsHealth.Reason)")
    }
    elseif (-not $system.Available) {
        $failures.Add("system proxy unavailable: $($system.Reason)")
    }
    else {
        $failures.Add('system proxy cannot be identity-verified because the FlyBird main core was not uniquely identified.')
    }
    if ($null -ne $core) {
        $endpoint = ConvertTo-FastDownloadProxyEndpoint -Value ("http://127.0.0.1:" + $core.Port) -Protocol 'http'
        if ($null -eq $endpoint) {
            $failures.Add("FlyBird main core mixed-port is not a valid loopback HTTP endpoint: $($core.Port)")
        }
        else {
            $coreListeners = & $getListeners $endpoint.Port
            $health = Test-FastDownloadProxyEndpoint -HostName $endpoint.Host -Port $endpoint.Port -ExpectedProcessId $core.ProcessId -ExpectedProcessPath $core.ExecutablePath -AllowedProcessNames $AllowedProcessNames -Listeners $coreListeners -ProcessResolver $ProcessResolver -TcpTest $TcpTest
            if ($health.Healthy) {
                return [pscustomobject]@{
                    HttpProxy   = $endpoint.Address
                    HttpsProxy  = $endpoint.Address
                    HttpPort    = $endpoint.Port
                    HttpsPort   = $endpoint.Port
                    Source      = 'flybird-main'
                    Pid         = $health.Pid
                    ProcessName = $health.ProcessName
                }
            }
            $failures.Add("FlyBird main core: $($health.Reason)")
        }
    }
    $error = [System.Exception]::new("No healthy local VPN HTTP proxy was found. " + ($failures -join '; '))
    if ($fatalCoreError) { $error.Data['FastDownloadFatalProxyConfig'] = $true }
    throw $error
}

function Wait-FastDownloadProxy {
    param(
        [Parameter(Mandatory)][scriptblock]$Attempt,
        [int]$MaxWaitSeconds = 30,
        [int]$RetryIntervalMs = 1000,
        [scriptblock]$SleepAction = $null,
        [scriptblock]$GetNow = $null
    )
    $nowProvider = if ($null -ne $GetNow) { $GetNow } else { { Get-Date } }
    $deadline = (& $nowProvider).AddSeconds([Math]::Max(0, $MaxWaitSeconds))
    $last = 'no proxy attempt has run'
    while ($true) {
        try {
            $result = & $Attempt
            if ($null -ne $result) { return $result }
        }
        catch {
            $last = $_.Exception.Message
        }
        if ((& $nowProvider) -ge $deadline) { break }
        if ($null -ne $SleepAction) { & $SleepAction $RetryIntervalMs }
        elseif ($RetryIntervalMs -gt 0) { Start-Sleep -Milliseconds $RetryIntervalMs }
    }
    throw "No healthy local VPN HTTP proxy was found within ${MaxWaitSeconds}s. Last error: $last"
}

function Resolve-FastDownloadProxy {
    param(
        [int]$MaxWaitSeconds = 30,
        [int]$RetryIntervalMs = 1000,
        [object]$SystemProxySettings,
        [object[]]$Processes,
        [scriptblock]$ConfigReader,
        [scriptblock]$ProcessResolver,
        [scriptblock]$TcpTest,
        [scriptblock]$ListenerProvider,
        [string[]]$AllowedProcessNames = @('core'),
        [scriptblock]$SleepAction = $null,
        [scriptblock]$GetNow = $null
    )
    $attempt = {
        Get-FastDownloadProxyAttempt -SystemProxySettings $SystemProxySettings -Processes $Processes -ConfigReader $ConfigReader -ProcessResolver $ProcessResolver -TcpTest $TcpTest -ListenerProvider $ListenerProvider -AllowedProcessNames $AllowedProcessNames
    }
    return Wait-FastDownloadProxy -Attempt $attempt -MaxWaitSeconds $MaxWaitSeconds -RetryIntervalMs $RetryIntervalMs -SleepAction $SleepAction -GetNow $GetNow
}

function Wait-FastDownloadProxyForStart {
    param(
        [Parameter(Mandatory)][scriptblock]$Attempt,
        [int]$TimeoutSeconds = 0,
        [scriptblock]$OnWait = $null,
        [scriptblock]$SleepAction = $null,
        [scriptblock]$GetNow = $null
    )
    $nowProvider = if ($null -ne $GetNow) { $GetNow } else { { Get-Date } }
    $startedAt = & $nowProvider
    $lastLogAt = $null
    $lastMessage = ''
    $attemptIndex = 0
    $delays = @(1, 2, 5, 10)
    while ($true) {
        $message = ''
        try {
            $result = & $Attempt
            if ($null -ne $result) { return $result }
        }
        catch {
            if ($null -ne $_.Exception.Data -and $_.Exception.Data['FastDownloadFatalProxyConfig'] -eq $true) { throw }
            $message = $_.Exception.Message
        }
        $now = & $nowProvider
        $elapsed = ($now - $startedAt).TotalSeconds
        if ($TimeoutSeconds -gt 0 -and $elapsed -ge $TimeoutSeconds) {
            throw "VPN proxy was not ready within ${TimeoutSeconds}s. Last error: $message"
        }
        $logNow = ($null -eq $lastLogAt) -or ($message -ne $lastMessage) -or (($now - $lastLogAt).TotalSeconds -ge 30)
        if ($logNow -and $null -ne $OnWait) {
            $null = & $OnWait $message
            $lastLogAt = $now
            $lastMessage = $message
        }
        $delaySeconds = if ($attemptIndex -lt $delays.Count) { $delays[$attemptIndex] } else { 10 }
        $attemptIndex++
        $sleepMs = $delaySeconds * 1000
        if ($TimeoutSeconds -gt 0) {
            $remainingMs = [int](($TimeoutSeconds - $elapsed) * 1000)
            if ($remainingMs -le 0) {
                throw "VPN proxy was not ready within ${TimeoutSeconds}s. Last error: $message"
            }
            if ($sleepMs -gt $remainingMs) { $sleepMs = $remainingMs }
        }
        if ($null -ne $SleepAction) { $null = & $SleepAction $sleepMs }
        elseif ($sleepMs -gt 0) { Start-Sleep -Milliseconds $sleepMs }
    }
}

function Test-FastDownloadOwnedProcessIdentity {
    param(
        [object]$Process,
        [string]$ExpectedPath = ''
    )
    if ($null -eq $Process) { return [pscustomobject]@{ Valid = $false; Reason = 'No process object was supplied.'; Pid = $null; ExecutablePath = '' } }
    try { if ($Process.HasExited) { return [pscustomobject]@{ Valid = $false; Reason = 'The owned process has already exited.'; Pid = [int]$Process.Id; ExecutablePath = '' } } } catch { return [pscustomobject]@{ Valid = $false; Reason = 'Cannot inspect the owned process.'; Pid = $null; ExecutablePath = '' } }
    $procId = [int]$Process.Id
    $current = Get-Process -Id $procId -ErrorAction SilentlyContinue
    if ($null -eq $current) { return [pscustomobject]@{ Valid = $false; Reason = "Owned PID $procId no longer exists."; Pid = $procId; ExecutablePath = '' } }
    $currentPath = ''
    try { $currentPath = [string]$current.Path } catch { $currentPath = '' }
    $recordedPath = ''
    try { $recordedPath = [string]$Process.Path } catch { $recordedPath = '' }
    $expected = if (-not [string]::IsNullOrWhiteSpace($ExpectedPath)) { $ExpectedPath } else { $recordedPath }
    if ([string]::IsNullOrWhiteSpace($expected) -or [string]::IsNullOrWhiteSpace($currentPath) -or -not [string]::Equals([System.IO.Path]::GetFullPath($currentPath), [System.IO.Path]::GetFullPath($expected), [System.StringComparison]::OrdinalIgnoreCase)) {
        return [pscustomobject]@{ Valid = $false; Reason = "Executable path does not match the owned process ($currentPath)."; Pid = $procId; ExecutablePath = $currentPath }
    }
    try {
        if ($current.StartTime.Ticks -ne $Process.StartTime.Ticks) {
            return [pscustomobject]@{ Valid = $false; Reason = 'Process start time does not match the owned process.'; Pid = $procId; ExecutablePath = $currentPath }
        }
    }
    catch {
        return [pscustomobject]@{ Valid = $false; Reason = 'Cannot verify process start time.'; Pid = $procId; ExecutablePath = $currentPath }
    }
    return [pscustomobject]@{ Valid = $true; Reason = ''; Pid = $procId; ExecutablePath = $currentPath; StartTime = $current.StartTime }
}

function Get-FastDownloadOwnedProcessSnapshot {
    param([object]$Process,[string]$ExpectedPath = '')
    if ($null -eq $Process) { return $null }
    $procId = [int]$Process.Id
    $startTime = $null
    $path = ''
    $handle = $null
    try { $startTime = $Process.StartTime } catch { }
    try { $path = [string]$Process.Path } catch { }
    try { $handle = $Process.Handle } catch { }
    return [pscustomobject]@{
        Pid            = $procId
        ExecutablePath = if ($path) { $path } else { $ExpectedPath }
        StartTime      = $startTime
        Handle         = $handle
        HasExited      = try { [bool]$Process.HasExited } catch { $true }
    }
}

function Test-FastDownloadProcessOwnsListener {
    param(
        [object]$Process,
        [int]$Port,
        [string]$ExpectedPath = ''
    )
    $listeners = @(Get-FastDownloadListener -Port $Port)
    if ($listeners.Count -eq 0) { return [pscustomobject]@{ OwnsListener = $false; ListenerExists = $false; OwnerPid = $null; OwnerPath = ''; Reason = 'No listener exists on the RPC port.' } }
    $owners = @($listeners | ForEach-Object { [int]$_.OwningProcess } | Select-Object -Unique)
    if ($owners.Count -ne 1) { return [pscustomobject]@{ OwnsListener = $false; ListenerExists = $true; OwnerPid = $null; OwnerPath = ''; Reason = 'The RPC port has an ambiguous listening PID.' } }
    $ownerPid = [int]$owners[0]
    $owner = Get-Process -Id $ownerPid -ErrorAction SilentlyContinue
    $ownerPath = ''
    try { $ownerPath = [string]$owner.Path } catch { $ownerPath = '' }
    if ($null -eq $Process -or $ownerPid -ne [int]$Process.Id) {
        return [pscustomobject]@{ OwnsListener = $false; ListenerExists = $true; OwnerPid = $ownerPid; OwnerPath = $ownerPath; Reason = "RPC port is owned by PID $ownerPid, not the process created by this start." }
    }
    $identity = Test-FastDownloadOwnedProcessIdentity -Process $Process -ExpectedPath $ExpectedPath
    if (-not $identity.Valid) {
        return [pscustomobject]@{ OwnsListener = $false; ListenerExists = $true; OwnerPid = $ownerPid; OwnerPath = $ownerPath; Reason = $identity.Reason }
    }
    if ($ExpectedPath -and $ownerPath -and -not [string]::Equals([System.IO.Path]::GetFullPath($ownerPath), [System.IO.Path]::GetFullPath($ExpectedPath), [System.StringComparison]::OrdinalIgnoreCase)) {
        return [pscustomobject]@{ OwnsListener = $false; ListenerExists = $true; OwnerPid = $ownerPid; OwnerPath = $ownerPath; Reason = "RPC listener path '$ownerPath' does not match '$ExpectedPath'." }
    }
    return [pscustomobject]@{ OwnsListener = $true; ListenerExists = $true; OwnerPid = $ownerPid; OwnerPath = $ownerPath; Reason = '' }
}

function Stop-FastDownloadOwnedProcess {
    param(
        [object]$Process,
        [string]$ExpectedPath = '',
        [int]$Port = 0,
        [int]$TimeoutMs = 5000
    )
    $identity = Test-FastDownloadOwnedProcessIdentity -Process $Process -ExpectedPath $ExpectedPath
    if (-not $identity.Valid) {
        return [pscustomobject]@{ Stopped = $false; Reason = $identity.Reason }
    }
    try {
        $Process.Kill()
    }
    catch {
        return [pscustomobject]@{ Stopped = $false; Reason = "Owned process Kill failed: $($_.Exception.Message)" }
    }
    try {
        $exited = $Process.WaitForExit($TimeoutMs)
    }
    catch {
        $exited = $false
    }
    try { $stillAlive = -not $Process.HasExited } catch { $stillAlive = $false }
    if (-not $exited -or $stillAlive) {
        return [pscustomobject]@{ Stopped = $false; Reason = 'Owned process did not exit after Kill.' }
    }
    if ($Port -gt 0) {
        $ownership = Test-FastDownloadProcessOwnsListener -Process $Process -Port $Port -ExpectedPath $ExpectedPath
        if ($ownership.ListenerExists -and $ownership.OwnerPid -eq [int]$Process.Id) {
            return [pscustomobject]@{ Stopped = $false; Reason = 'Owned process exited but still owns the RPC port.' }
        }
    }
    return [pscustomobject]@{ Stopped = $true; Reason = '' }
}

function Get-FastDownloadNormalizedProxy {
    param([AllowNull()][AllowEmptyString()][string]$Value)
    if ([string]::IsNullOrWhiteSpace($Value)) { return '' }
    try {
        $uri = [System.Uri]$Value.Trim()
        if ($uri.Scheme -notin @('http', 'https')) { return $Value.Trim().TrimEnd('/').ToLowerInvariant() }
        $hostName = $uri.Host.Trim('[', ']').ToLowerInvariant()
        $displayHost = if ($hostName.Contains(':')) { "[$hostName]" } else { $hostName }
        return "$($uri.Scheme.ToLowerInvariant())://${displayHost}:$($uri.Port)"
    }
    catch {
        return $Value.Trim().TrimEnd('/').ToLowerInvariant()
    }
}

function Test-FastDownloadProxyOption {
    param(
        [Parameter(Mandatory)]$Options,
        [AllowNull()][AllowEmptyString()][string]$ExpectedHttpProxy,
        [AllowNull()][AllowEmptyString()][string]$ExpectedHttpsProxy
    )
    $props = @($Options.PSObject.Properties | ForEach-Object { $_.Name })
    $actualHttp = if ($props -contains 'http-proxy') { [string]$Options.'http-proxy' } else { '' }
    $actualHttps = if ($props -contains 'https-proxy') { [string]$Options.'https-proxy' } else { '' }
    $actualHttpNorm = Get-FastDownloadNormalizedProxy -Value $actualHttp
    $actualHttpsNorm = Get-FastDownloadNormalizedProxy -Value $actualHttps
    $expectedHttpNorm = Get-FastDownloadNormalizedProxy -Value $ExpectedHttpProxy
    $expectedHttpsNorm = Get-FastDownloadNormalizedProxy -Value $ExpectedHttpsProxy
    return [pscustomobject]@{
        Matches      = ($actualHttpNorm -eq $expectedHttpNorm -and $actualHttpsNorm -eq $expectedHttpsNorm)
        ActualHttp   = $actualHttpNorm
        ActualHttps  = $actualHttpsNorm
        ExpectedHttp = $expectedHttpNorm
        ExpectedHttps = $expectedHttpsNorm
    }
}

function ConvertTo-FastDownloadWindowsArgument {
    param([AllowEmptyString()][string]$Value)
    if ([string]::IsNullOrEmpty($Value)) { return '""' }
    if ($Value -notmatch '[\s"]') { return $Value }
    $builder = [System.Text.StringBuilder]::new()
    [void]$builder.Append('"')
    $backslashes = 0
    foreach ($ch in $Value.ToCharArray()) {
        if ($ch -eq '\') { $backslashes++; continue }
        if ($ch -eq '"') {
            if ($backslashes -gt 0) { [void]$builder.Append(('\' * (2 * $backslashes + 1))) }
            [void]$builder.Append('"')
            $backslashes = 0
            continue
        }
        if ($backslashes -gt 0) { [void]$builder.Append(('\' * $backslashes)); $backslashes = 0 }
        [void]$builder.Append($ch)
    }
    if ($backslashes -gt 0) { [void]$builder.Append(('\' * (2 * $backslashes))) }
    [void]$builder.Append('"')
    return $builder.ToString()
}

function Join-FastDownloadWindowsArguments {
    param([string[]]$Arguments)
    return (($Arguments | ForEach-Object { ConvertTo-FastDownloadWindowsArgument -Value $_ }) -join ' ')
}

function Start-FastDownloadAria2Process {
    param(
        [Parameter(Mandatory)][string]$FilePath,
        [Parameter(Mandatory)][string[]]$Arguments,
        [Parameter(Mandatory)][string]$WorkingDirectory,
        [Parameter(Mandatory)][string]$StdoutPath,
        [Parameter(Mandatory)][string]$StderrPath,
        [switch]$ClearProxyEnvironment
    )
    $psi = [System.Diagnostics.ProcessStartInfo]::new()
    $psi.FileName = $FilePath
    $psi.WorkingDirectory = $WorkingDirectory
    $psi.UseShellExecute = $false
    $psi.CreateNoWindow = $true
    $psi.WindowStyle = [System.Diagnostics.ProcessWindowStyle]::Hidden
    $psi.RedirectStandardInput = $false
    $psi.RedirectStandardOutput = $false
    $psi.RedirectStandardError = $false
    $props = @($psi.PSObject.Properties | ForEach-Object { $_.Name })
    $proxyNames = @('HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy', 'NO_PROXY', 'no_proxy')
    if ($ClearProxyEnvironment) {
        if ($props -contains 'Environment') {
            foreach ($name in $proxyNames) { if ($psi.Environment.ContainsKey($name)) { [void]$psi.Environment.Remove($name) } }
        }
        else {
            foreach ($name in $proxyNames) { if ($psi.EnvironmentVariables.ContainsKey($name)) { [void]$psi.EnvironmentVariables.Remove($name) } }
        }
    }
    $hasArgumentList = $props -contains 'ArgumentList'
    if ($hasArgumentList) {
        foreach ($argument in $Arguments) { $psi.ArgumentList.Add([string]$argument) }
    }
    else {
        $psi.Arguments = Join-FastDownloadWindowsArguments -Arguments $Arguments
    }
    $hasFileHandles = ($props -contains 'StandardOutputHandle') -and ($props -contains 'StandardErrorHandle')
    if ($hasArgumentList -and $hasFileHandles) {
        $outStream = [System.IO.FileStream]::new($StdoutPath, [System.IO.FileMode]::Create, [System.IO.FileAccess]::Write, [System.IO.FileShare]::ReadWrite)
        $errStream = [System.IO.FileStream]::new($StderrPath, [System.IO.FileMode]::Create, [System.IO.FileAccess]::Write, [System.IO.FileShare]::ReadWrite)
        try {
            $psi.StandardOutputHandle = $outStream.SafeFileHandle
            $psi.StandardErrorHandle = $errStream.SafeFileHandle
            $proc = [System.Diagnostics.Process]::Start($psi)
        }
        finally {
            $outStream.Dispose()
            $errStream.Dispose()
        }
    }
    elseif ($hasArgumentList) {
        # .NET 10 / PowerShell 7.6 LTS: ProcessStartInfo.ArgumentList exists,
        # but StandardOutputHandle/StandardErrorHandle do not. Use redirected
        # pipes and asynchronous drain tasks instead of Start-Process, whose
        # redirection can deadlock under high-volume child output.
        $psi.RedirectStandardOutput = $true
        $psi.RedirectStandardError = $true
        $outStream = [System.IO.FileStream]::new($StdoutPath, [System.IO.FileMode]::Create, [System.IO.FileAccess]::Write, [System.IO.FileShare]::ReadWrite)
        $errStream = [System.IO.FileStream]::new($StderrPath, [System.IO.FileMode]::Create, [System.IO.FileAccess]::Write, [System.IO.FileShare]::ReadWrite)
        try {
            $proc = [System.Diagnostics.Process]::Start($psi)
            if ($null -eq $proc) { throw 'aria2 process creation returned no process object.' }
            if (-not (Get-Variable -Name FastDownloadProcessDrains -Scope Script -ErrorAction SilentlyContinue)) {
                $script:FastDownloadProcessDrains = [System.Collections.Generic.List[object]]::new()
            }
            $outTask = $proc.StandardOutput.BaseStream.CopyToAsync($outStream)
            $errTask = $proc.StandardError.BaseStream.CopyToAsync($errStream)
            $script:FastDownloadProcessDrains.Add([pscustomobject]@{ Task = $outTask; Stream = $outStream; Source = $proc.StandardOutput.BaseStream; ProcessId = $proc.Id })
            $script:FastDownloadProcessDrains.Add([pscustomobject]@{ Task = $errTask; Stream = $errStream; Source = $proc.StandardError.BaseStream; ProcessId = $proc.Id })
        }
        catch {
            try { $outStream.Dispose() } catch {}
            try { $errStream.Dispose() } catch {}
            throw
        }
    }
    else {
        # Windows PowerShell 5.1 / older .NET fallback. Start-Process uses the
        # same explicitly quoted Windows argument string and supports redirection.
        $argumentString = $psi.Arguments
        $saved = @{}
        if ($ClearProxyEnvironment) {
            foreach ($name in $proxyNames) {
                $saved[$name] = [Environment]::GetEnvironmentVariable($name, 'Process')
                [Environment]::SetEnvironmentVariable($name, $null, 'Process')
            }
        }
        try {
            $proc = Start-Process -FilePath $FilePath -ArgumentList $argumentString -WorkingDirectory $WorkingDirectory `
                -WindowStyle Hidden -PassThru -RedirectStandardOutput $StdoutPath -RedirectStandardError $StderrPath
        }
        finally {
            if ($ClearProxyEnvironment) {
                foreach ($name in $proxyNames) { [Environment]::SetEnvironmentVariable($name, $saved[$name], 'Process') }
            }
        }
    }
    if ($null -eq $proc) { throw 'aria2 process creation returned no process object.' }
    return $proc
}

function Wait-FastDownloadProcessDrains {
    param([int]$ProcessId = 0, [int]$TimeoutMs = 5000)
    if (-not (Get-Variable -Name FastDownloadProcessDrains -Scope Script -ErrorAction SilentlyContinue)) { return }
    $entries = @($script:FastDownloadProcessDrains | Where-Object { $ProcessId -le 0 -or $_.ProcessId -eq $ProcessId })
    if ($entries.Count -eq 0) { return }
    $tasks = @($entries | ForEach-Object { $_.Task })
    try { [void][System.Threading.Tasks.Task]::WaitAll([System.Threading.Tasks.Task[]]$tasks, $TimeoutMs) } catch { }
    foreach ($entry in $entries) {
        if ($entry.Task.IsCompleted) {
            try { $entry.Stream.Dispose() } catch {}
            try { $entry.Source.Dispose() } catch {}
            [void]$script:FastDownloadProcessDrains.Remove($entry)
        }
    }
}

function Wait-FastDownloadOwnedRpc {
    param(
        [Parameter(Mandatory)][object]$Process,
        [Parameter(Mandatory)][string]$ExpectedPath,
        [int]$Port,
        [string]$Secret,
        [int]$TimeoutSec = 20
    )
    $deadline = (Get-Date).AddSeconds($TimeoutSec)
    $last = 'RPC was not queried yet.'
    while ((Get-Date) -lt $deadline) {
        try { if ($Process.HasExited) { throw "aria2 process exited with code $($Process.ExitCode)." } } catch {
            if ($_.Exception.Message -like 'aria2 process exited*') { throw }
        }
        $ownership = Test-FastDownloadProcessOwnsListener -Process $Process -Port $Port -ExpectedPath $ExpectedPath
        if ($ownership.OwnsListener) {
            try { return (Invoke-Aria2Rpc -Method 'aria2.getVersion' -Secret $Secret -Port $Port -TimeoutSec 2) }
            catch { $last = $_.Exception.Message }
        }
        elseif ($ownership.ListenerExists) {
            throw "RPC port $Port is owned by another process: $($ownership.Reason)"
        }
        Start-Sleep -Milliseconds 300
    }
    throw "aria2-owned RPC did not become ready within ${TimeoutSec}s. Last error: $last"
}


function Get-FastDownloadListener {
    param([int]$Port = 6800)
    return @(Get-NetTCPConnection -State Listen -LocalPort $Port -ErrorAction SilentlyContinue)
}

function Test-FastDownloadLoopbackOnly {
    param([int]$Port = 6800)
    $listeners = @(Get-FastDownloadListener -Port $Port)
    $nonLoopback = @($listeners | Where-Object {
            $_.LocalAddress -notin @('127.0.0.1', '::1')
        })
    return [pscustomobject]@{
        Listening     = ($listeners.Count -gt 0)
        LoopbackOnly  = ($listeners.Count -gt 0 -and $nonLoopback.Count -eq 0)
        Addresses     = @($listeners | Select-Object -ExpandProperty LocalAddress -Unique)
        NonLoopback   = @($nonLoopback | Select-Object -ExpandProperty LocalAddress -Unique)
    }
}

function Get-FastDownloadProcess {
    param([Parameter(Mandatory)][string]$Root)
    $pidFile = Join-Path $Root 'data\aria2.pid'
    $exe = Join-Path $Root 'bin\aria2c.exe'
    if (-not (Test-Path -LiteralPath $pidFile)) { return $null }
    $raw = (Get-Content -LiteralPath $pidFile -Raw -ErrorAction SilentlyContinue)
    if (-not $raw) { return $null }
    $procId = 0
    if (-not [int]::TryParse($raw.Trim(), [ref]$procId)) { return $null }
    $proc = Get-Process -Id $procId -ErrorAction SilentlyContinue
    if (-not $proc) { return $null }
    try {
        if ($proc.Path -ne $exe) { return $null }
    }
    catch { return $null }
    return $proc
}

function Remove-FastDownloadForeignAcl {
    param(
        [Parameter(Mandatory)][string]$Target,
        [Parameter(Mandatory)][string]$CurrentSid
    )
    $acl = Get-Acl -LiteralPath $Target -ErrorAction Stop
    $foreignSids = @($acl.Access | ForEach-Object {
        try { $_.IdentityReference.Translate([System.Security.Principal.SecurityIdentifier]).Value }
        catch { $_.IdentityReference.ToString() }
    } | Where-Object { $_ -and $_ -ne $CurrentSid } | Select-Object -Unique)
    foreach ($foreignSid in $foreignSids) {
        & icacls.exe $Target /remove:g "*$foreignSid" 2>&1 | Out-Null
        & icacls.exe $Target /remove:d "*$foreignSid" 2>&1 | Out-Null
    }
}

function Protect-FastDownloadData {
    param([Parameter(Mandatory)][string]$Path)
    if (-not (Test-Path -LiteralPath $Path)) { return }
    $rootItem = Get-Item -LiteralPath $Path -Force -ErrorAction Stop
    if (-not $rootItem.PSIsContainer) { throw "Data ACL target is not a directory: $Path" }

    $sid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value
    function Set-OneAcl {
        param([string]$Target, [bool]$Directory)
        $grant = if ($Directory) { "*${sid}:(OI)(CI)(F)" } else { "*${sid}:(F)" }
        & icacls.exe $Target /grant:r $grant 2>&1 | Out-Null
        if ($LASTEXITCODE -ne 0) { throw "Failed to grant current user ACL on $Target (exit $LASTEXITCODE)" }
        & icacls.exe $Target /inheritance:r 2>&1 | Out-Null
        if ($LASTEXITCODE -ne 0) { throw "Failed to remove inheritance on $Target (exit $LASTEXITCODE)" }
        # /grant:r only replaces the current user's ACE. Explicit grants for
        # other principals (for example inherited from an old backup copy) must
        # also be removed so signed session URLs/logs stay current-user-only.
        Remove-FastDownloadForeignAcl -Target $Target -CurrentSid $sid
        $acl = Get-Acl -LiteralPath $Target -ErrorAction Stop
        $hasFull = @($acl.Access | Where-Object {
            $_.AccessControlType -eq 'Allow' -and
            $_.FileSystemRights -match 'FullControl' -and
            $(try { $_.IdentityReference.Translate([System.Security.Principal.SecurityIdentifier]).Value -eq $sid } catch { $false })
        }).Count -gt 0
        if (-not $hasFull) { throw "Current user FullControl ACE missing on $Target" }
        $foreignAllow = @($acl.Access | Where-Object {
            $_.AccessControlType -eq 'Allow' -and
            -not $(try { $_.IdentityReference.Translate([System.Security.Principal.SecurityIdentifier]).Value -eq $sid } catch { $false })
        })
        if ($foreignAllow.Count -gt 0) { throw "Non-current-user allow ACE remains on $Target" }
    }

    Set-OneAcl -Target $rootItem.FullName -Directory $true
    $children = @(Get-ChildItem -LiteralPath $rootItem.FullName -Recurse -Force -ErrorAction Stop)
    foreach ($item in $children) {
        if ($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint) { continue }
        Set-OneAcl -Target $item.FullName -Directory ([bool]$item.PSIsContainer)
    }
    Assert-FastDownloadDataAcl -Path $Path
}

function Assert-FastDownloadDataAcl {
    param([Parameter(Mandatory)][string]$Path)
    if (-not (Test-Path -LiteralPath $Path)) { throw "Data ACL target is missing: $Path" }
    $sid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value
    $rootItem = Get-Item -LiteralPath $Path -Force -ErrorAction Stop
    $targets = @($rootItem) + @(Get-ChildItem -LiteralPath $rootItem.FullName -Recurse -Force -ErrorAction Stop)
    foreach ($target in $targets) {
        if ($target.Attributes -band [System.IO.FileAttributes]::ReparsePoint) { continue }
        $acl = Get-Acl -LiteralPath $target.FullName -ErrorAction Stop
        $hasFull = @($acl.Access | Where-Object {
            $_.AccessControlType -eq 'Allow' -and
            $_.FileSystemRights -match 'FullControl' -and
            $(try { $_.IdentityReference.Translate([System.Security.Principal.SecurityIdentifier]).Value -eq $sid } catch { $false })
        }).Count -gt 0
        $foreignAllow = @($acl.Access | Where-Object {
            $_.AccessControlType -eq 'Allow' -and
            -not $(try { $_.IdentityReference.Translate([System.Security.Principal.SecurityIdentifier]).Value -eq $sid } catch { $false })
        })
        if ($acl.Access.Count -eq 0 -or -not $hasFull -or $foreignAllow.Count -gt 0) {
            throw "ACL validation failed (empty DACL, foreign allow ACE, or missing current-user FullControl): $($target.FullName)"
        }
    }
}

function Format-FastDownloadBytes {
    param([double]$Bytes)
    if ($Bytes -lt 1024) { return ('{0:N0} B' -f $Bytes) }
    if ($Bytes -lt 1MB) { return ('{0:N1} KiB' -f ($Bytes / 1KB)) }
    if ($Bytes -lt 1GB) { return ('{0:N1} MiB' -f ($Bytes / 1MB)) }
    return ('{0:N2} GiB' -f ($Bytes / 1GB))
}

function Protect-FastDownloadFile {
    param([Parameter(Mandatory)][string]$Path)
    $sid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value
    & icacls.exe $Path /inheritance:r /grant:r "*${sid}:(F)" 2>&1 | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "Failed to set ACL on $Path" }
    Remove-FastDownloadForeignAcl -Target $Path -CurrentSid $sid
}

function Get-FastDownloadHelperCoreProcesses {
    param([object[]]$Processes)
    if ($null -eq $Processes) {
        $Processes = @(Get-CimInstance Win32_Process -Filter "Name = 'core.exe'" -ErrorAction SilentlyContinue)
    }
    $helpers = @()
    foreach ($proc in @($Processes)) {
        $procProps = @($proc.PSObject.Properties | ForEach-Object { $_.Name })
        $procName = if ($procProps -contains 'Name') { [System.IO.Path]::GetFileNameWithoutExtension([string]$proc.Name) } else { '' }
        if ($procName -and $procName -ine 'core') { continue }
        $exePath = if ($procProps -contains 'ExecutablePath') { [string]$proc.ExecutablePath } else { '' }
        if ([string]::IsNullOrWhiteSpace($exePath)) { continue }
        if ([System.IO.Path]::GetFileName($exePath) -ine 'core.exe') { continue }
        $cmd = if ($procProps -contains 'CommandLine') { [string]$proc.CommandLine } else { '' }
        if ([string]::IsNullOrWhiteSpace($cmd)) { continue }
        $m = [regex]::Match($cmd, '(?i)(?:^|\s)(?:-f|--conf)\s+(?:"([^"]+)"|(\S+))')
        if (-not $m.Success) { continue }
        $configPath = if ($m.Groups[1].Success) { $m.Groups[1].Value } else { $m.Groups[2].Value }
        if ($configPath -notmatch '(?i)(^|[\\/])clashExtra([\\/]|$)') { continue }
        $procId = if ($procProps -contains 'ProcessId') { [int]$proc.ProcessId } else { 0 }
        $helpers += [pscustomobject]@{ ProcessId = $procId; ExecutablePath = $exePath; ConfigPath = $configPath }
    }
    return @($helpers)
}

function Get-FastDownloadProxyDiagnostic {
    param(
        [object]$SystemProxySettings,
        [object[]]$Processes,
        [scriptblock]$ConfigReader,
        [scriptblock]$ProcessResolver,
        [scriptblock]$TcpTest,
        [scriptblock]$ListenerProvider,
        [string[]]$AllowedProcessNames = @('core')
    )
    $getListeners = {
        param([int]$CandidatePort)
        if ($null -ne $ListenerProvider) { return (& $ListenerProvider $CandidatePort) }
        return @(Get-FastDownloadListener -Port $CandidatePort)
    }
    $allProcesses = if ($null -ne $Processes) { @($Processes) } else { @(Get-CimInstance Win32_Process -Filter "Name = 'core.exe'" -ErrorAction SilentlyContinue) }
    $helpers = @(Get-FastDownloadHelperCoreProcesses -Processes $allProcesses)
    $failures = [System.Collections.Generic.List[string]]::new()
    $core = $null
    $fatalCoreError = $false
    try {
        $core = Get-FastDownloadMainCoreCandidate -Processes $allProcesses -ConfigReader $ConfigReader
    }
    catch {
        $coreMessage = $_.Exception.Message
        $failures.Add("FlyBird main core identity: $coreMessage")
        if ($coreMessage -match '(?i)ambiguous|duplicate|has no mixed-port|mixed-port is invalid|Cannot read FlyBird') {
            $fatalCoreError = $true
        }
    }
    $system = Get-FastDownloadSystemProxy -Settings $SystemProxySettings
    if ($system.Available -and $null -ne $core) {
        $httpListeners = & $getListeners $system.HttpEndpoint.Port
        $httpsListeners = & $getListeners $system.HttpsEndpoint.Port
        $httpHealth = Test-FastDownloadProxyEndpoint -HostName $system.HttpEndpoint.Host -Port $system.HttpEndpoint.Port -ExpectedProcessId $core.ProcessId -ExpectedProcessPath $core.ExecutablePath -AllowedProcessNames $AllowedProcessNames -Listeners $httpListeners -ProcessResolver $ProcessResolver -TcpTest $TcpTest
        $httpsHealth = Test-FastDownloadProxyEndpoint -HostName $system.HttpsEndpoint.Host -Port $system.HttpsEndpoint.Port -ExpectedProcessId $core.ProcessId -ExpectedProcessPath $core.ExecutablePath -AllowedProcessNames $AllowedProcessNames -Listeners $httpsListeners -ProcessResolver $ProcessResolver -TcpTest $TcpTest
        if ($httpHealth.Healthy -and $httpsHealth.Healthy) {
            return [pscustomobject]@{
                Available = $true; Source = 'system'; HttpProxy = $system.HttpEndpoint.Address; HttpsProxy = $system.HttpsEndpoint.Address
                HttpPort = $system.HttpEndpoint.Port; HttpsPort = $system.HttpsEndpoint.Port; Pid = $httpHealth.Pid
                ReasonCode = 'healthy'; Reason = ''; MainCoreRunning = $true; MainCorePid = $core.ProcessId
                HelperCoreCount = $helpers.Count; Fatal = $false; Failures = @()
            }
        }
        $failures.Add("system proxy HTTP: $($httpHealth.Reason)")
        $failures.Add("system proxy HTTPS: $($httpsHealth.Reason)")
    }
    elseif (-not $system.Available) {
        $failures.Add("system proxy unavailable: $($system.Reason)")
    }
    else {
        $failures.Add('system proxy cannot be identity-verified because the FlyBird main core was not uniquely identified.')
    }
    if ($null -ne $core) {
        $endpoint = ConvertTo-FastDownloadProxyEndpoint -Value ("http://127.0.0.1:" + $core.Port) -Protocol 'http'
        if ($null -eq $endpoint) {
            $failures.Add("FlyBird main core mixed-port is not a valid loopback HTTP endpoint: $($core.Port)")
        }
        else {
            $coreListeners = & $getListeners $endpoint.Port
            $health = Test-FastDownloadProxyEndpoint -HostName $endpoint.Host -Port $endpoint.Port -ExpectedProcessId $core.ProcessId -ExpectedProcessPath $core.ExecutablePath -AllowedProcessNames $AllowedProcessNames -Listeners $coreListeners -ProcessResolver $ProcessResolver -TcpTest $TcpTest
            if ($health.Healthy) {
                return [pscustomobject]@{
                    Available = $true; Source = 'flybird-main'; HttpProxy = $endpoint.Address; HttpsProxy = $endpoint.Address
                    HttpPort = $endpoint.Port; HttpsPort = $endpoint.Port; Pid = $health.Pid
                    ReasonCode = 'healthy'; Reason = ''; MainCoreRunning = $true; MainCorePid = $core.ProcessId
                    HelperCoreCount = $helpers.Count; Fatal = $false; Failures = @()
                }
            }
            $failures.Add("FlyBird main core: $($health.Reason)")
        }
    }
    $joined = $failures -join '; '
    $reasonCode = if ($fatalCoreError) { 'config-error' }
        elseif ($null -eq $core) {
            if ($helpers.Count -gt 0) { 'helper-only' } else { 'main-core-not-running' }
        }
        elseif ($joined -match 'No listener') { 'port-not-listening' }
        elseif ($joined -match 'does not match the expected core PID|not an allowed proxy core|does not match the expected core executable') { 'listener-owner-mismatch' }
        elseif ($joined -match 'TCP connection') { 'tcp-unhealthy' }
        else { 'proxy-unhealthy' }
    return [pscustomobject]@{
        Available = $false; Source = 'none'; HttpProxy = ''; HttpsProxy = ''; HttpPort = 0; HttpsPort = 0; Pid = $null
        ReasonCode = $reasonCode; Reason = $joined; MainCoreRunning = ($null -ne $core)
        MainCorePid = if ($null -ne $core) { $core.ProcessId } else { $null }
        HelperCoreCount = $helpers.Count; Fatal = $fatalCoreError; Failures = @($failures)
    }
}

function Read-FastDownloadProxyConfig {
    param([Parameter(Mandatory)][string]$Root)
    $path = Join-Path $Root 'config\proxy.json'
    $cfg = [ordered]@{ mode = 'auto'; waitSeconds = 15; watchIntervalSeconds = 5; configPath = $path; exists = $false }
    if (-not (Test-Path -LiteralPath $path)) { return [pscustomobject]$cfg }
    try {
        $raw = Get-Content -LiteralPath $path -Raw -Encoding UTF8 -ErrorAction Stop
        if ([string]::IsNullOrWhiteSpace($raw)) { throw 'file is empty' }
        $json = $raw | ConvertFrom-Json -ErrorAction Stop
    }
    catch {
        throw "Invalid proxy configuration '$path': $($_.Exception.Message)"
    }
    $props = @($json.PSObject.Properties | ForEach-Object { $_.Name })
    if ($props -contains 'mode') {
        $mode = ([string]$json.mode).Trim().ToLowerInvariant()
        if ($mode -notin @('auto', 'proxy', 'direct')) { throw "Invalid proxy mode '$($json.mode)' in '$path'. Expected auto, proxy, or direct." }
        $cfg.mode = $mode
    }
    if ($props -contains 'waitSeconds') {
        $wait = 0
        if (-not [int]::TryParse([string]$json.waitSeconds, [ref]$wait) -or $wait -lt 0 -or $wait -gt 300) { throw "Invalid waitSeconds in '$path'. Expected 0-300." }
        $cfg.waitSeconds = $wait
    }
    if ($props -contains 'watchIntervalSeconds') {
        $interval = 0
        if (-not [int]::TryParse([string]$json.watchIntervalSeconds, [ref]$interval) -or $interval -lt 1 -or $interval -gt 300) { throw "Invalid watchIntervalSeconds in '$path'. Expected 1-300." }
        $cfg.watchIntervalSeconds = $interval
    }
    $cfg.exists = $true
    return [pscustomobject]$cfg
}

function Write-FastDownloadServiceLog {
    param(
        [Parameter(Mandatory)][string]$Root,
        [Parameter(Mandatory)][string]$Message
    )
    try {
        $dataDir = Join-Path $Root 'data'
        New-Item -ItemType Directory -Path $dataDir -Force | Out-Null
        $log = Join-Path $dataDir 'fastdownload-service.log'
        if ((Test-Path -LiteralPath $log) -and ((Get-Item -LiteralPath $log).Length -gt 1048576)) {
            Move-Item -LiteralPath $log -Destination ($log + '.1') -Force -ErrorAction SilentlyContinue
        }
        $line = '{0} {1}' -f (Get-Date).ToString('yyyy-MM-ddTHH:mm:ss.fffK'), $Message
        Add-Content -LiteralPath $log -Value $line -Encoding UTF8
    }
    catch { }
}

function Get-FastDownloadRuntimeState {
    param([Parameter(Mandatory)][string]$Root)
    $path = Join-Path $Root 'data\runtime-state.json'
    if (-not (Test-Path -LiteralPath $path)) { return $null }
    try { return (Get-Content -LiteralPath $path -Raw -Encoding UTF8 | ConvertFrom-Json -ErrorAction Stop) }
    catch { return $null }
}

function Set-FastDownloadRuntimeState {
    param(
        [Parameter(Mandatory)][string]$Root,
        [Parameter(Mandatory)][object]$State
    )
    try {
        $dataDir = Join-Path $Root 'data'
        New-Item -ItemType Directory -Path $dataDir -Force | Out-Null
        $path = Join-Path $dataDir 'runtime-state.json'
        $obj = [ordered]@{ updatedAt = (Get-Date).ToString('o') }
        if ($State -is [System.Collections.IDictionary]) {
            foreach ($key in $State.Keys) { $obj[[string]$key] = $State[$key] }
        }
        else {
            foreach ($prop in $State.PSObject.Properties) { $obj[$prop.Name] = $prop.Value }
        }
        $obj['updatedAt'] = (Get-Date).ToString('o')
        $tmp = "$path.tmp-$PID"
        $obj | ConvertTo-Json -Depth 6 | Set-Content -LiteralPath $tmp -Encoding UTF8
        Move-Item -LiteralPath $tmp -Destination $path -Force
    }
    catch {
        Write-FastDownloadServiceLog -Root $Root -Message "Failed to write runtime state: $($_.Exception.Message)"
    }
}

function Get-FastDownloadWatcherProcess {
    param([Parameter(Mandatory)][string]$Root)
    $pidFile = Join-Path $Root 'data\proxy-watch.pid'
    if (-not (Test-Path -LiteralPath $pidFile)) { return $null }
    $raw = (Get-Content -LiteralPath $pidFile -Raw -ErrorAction SilentlyContinue)
    if (-not $raw) { return $null }
    $watchPid = 0
    if (-not [int]::TryParse($raw.Trim(), [ref]$watchPid)) { return $null }
    $proc = Get-Process -Id $watchPid -ErrorAction SilentlyContinue
    if (-not $proc) { Remove-Item -LiteralPath $pidFile -Force -ErrorAction SilentlyContinue; return $null }
    try {
        $cim = Get-CimInstance Win32_Process -Filter "ProcessId = $watchPid" -ErrorAction Stop
        if ($null -eq $cim -or [string]$cim.CommandLine -notmatch 'Watch-FastDownloadProxy\.ps1') { return $null }
    }
    catch { return $null }
    return $proc
}

function Stop-FastDownloadWatcher {
    param([Parameter(Mandatory)][string]$Root)
    $pidFile = Join-Path $Root 'data\proxy-watch.pid'
    $proc = Get-FastDownloadWatcherProcess -Root $Root
    if (-not $proc) {
        Remove-Item -LiteralPath $pidFile -Force -ErrorAction SilentlyContinue
        return $null
    }
    $watchPid = $proc.Id
    Stop-Process -Id $watchPid -Force -ErrorAction SilentlyContinue
    $deadline = (Get-Date).AddSeconds(5)
    while ((Get-Date) -lt $deadline) {
        if (-not (Get-Process -Id $watchPid -ErrorAction SilentlyContinue)) { break }
        Start-Sleep -Milliseconds 100
    }
    Remove-Item -LiteralPath $pidFile -Force -ErrorAction SilentlyContinue
    return [pscustomobject]@{ Stopped = (-not (Get-Process -Id $watchPid -ErrorAction SilentlyContinue)); Pid = $watchPid }
}

function Start-FastDownloadWatcher {
    param(
        [Parameter(Mandatory)][string]$Root,
        [switch]$Quiet,
        [ValidateRange(0, 300)][int]$IntervalSeconds = 0
    )
    $existing = Get-FastDownloadWatcherProcess -Root $Root
    if ($existing) { return [pscustomobject]@{ Started = $false; AlreadyRunning = $true; Process = $existing } }
    $script = Join-Path $Root 'scripts\Watch-FastDownloadProxy.ps1'
    if (-not (Test-Path -LiteralPath $script)) { throw "Proxy watcher script not found: $script" }
    $pwshPath = (Get-Process -Id $PID).Path
    $dataDir = Join-Path $Root 'data'
    New-Item -ItemType Directory -Path $dataDir -Force | Out-Null
    $argList = @('-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-ExecutionPolicy', 'Bypass', '-File', "`"$script`"")
    if ($Quiet) { $argList += '-Quiet' }
    if ($IntervalSeconds -gt 0) { $argList += @('-IntervalSeconds', [string]$IntervalSeconds) }
    $stdout = Join-Path $dataDir 'proxy-watch.stdout.log'
    $stderr = Join-Path $dataDir 'proxy-watch.stderr.log'
    $proc = Start-Process -FilePath $pwshPath -ArgumentList $argList -WorkingDirectory $Root -WindowStyle Hidden -PassThru -RedirectStandardOutput $stdout -RedirectStandardError $stderr
    $pidFile = Join-Path $dataDir 'proxy-watch.pid'
    $deadline = (Get-Date).AddSeconds(6)
    while ((Get-Date) -lt $deadline) {
        if (Test-Path -LiteralPath $pidFile) {
            $watchPid = 0
            try { $watchPid = [int](Get-Content -LiteralPath $pidFile -Raw -ErrorAction Stop).Trim() } catch { }
            if ($watchPid -gt 0) {
                $watchProc = Get-Process -Id $watchPid -ErrorAction SilentlyContinue
                if ($watchProc) { return [pscustomobject]@{ Started = $true; AlreadyRunning = $false; Process = $watchProc } }
            }
        }
        if ($proc.HasExited) { break }
        Start-Sleep -Milliseconds 150
    }
    $errText = ''
    try { $errText = (Get-Content -LiteralPath $stderr -Raw -ErrorAction SilentlyContinue) } catch { }
    throw "Proxy watcher failed to start. $errText"
}
