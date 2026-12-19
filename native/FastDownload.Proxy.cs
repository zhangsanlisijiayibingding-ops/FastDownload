using System;
using System.Collections;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Management;
using System.Net.Sockets;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using Microsoft.Win32;

namespace FastDownload.Native
{
    public sealed class ProxyConfigData
    {
        public string Mode;
        public int WaitSeconds;
        public int WatchIntervalSeconds;

        public ProxyConfigData()
        {
            Mode = "auto";
            WaitSeconds = 15;
            WatchIntervalSeconds = 5;
        }
    }

    public sealed class ProxyDecision
    {
        public string Mode;
        public bool UseProxy;
        public bool WaitingForProxy;
        public bool Fatal;
        public string HttpProxy;
        public string HttpsProxy;
        public string Source;
        public string ReasonCode;
        public string Reason;
    }

    public partial class EngineService
    {
        public string ProxyConfigPath { get { return Path.Combine(ConfigDir, "proxy.json"); } }
        public string WatcherPidPath { get { return Path.Combine(DataDir, "proxy-watch.pid"); } }
        public string RuntimeStatePath { get { return Path.Combine(DataDir, "runtime-state.json"); } }
        public string ServiceLogPath { get { return Path.Combine(DataDir, "fastdownload-service.log"); } }

        public ProxyConfigData ReadProxyConfig()
        {
            ProxyConfigData cfg = new ProxyConfigData();
            if (!File.Exists(ProxyConfigPath)) return cfg;
            try
            {
                string raw = File.ReadAllText(ProxyConfigPath, Encoding.UTF8);
                if (string.IsNullOrWhiteSpace(raw)) throw new InvalidOperationException("file is empty");
                Dictionary<string, object> d = JsonUtil.DeserializeObject(raw);
                string mode = JsonUtil.GetString(d, "mode", "auto").Trim().ToLowerInvariant();
                if (mode != "auto" && mode != "proxy" && mode != "direct") throw new InvalidOperationException("invalid proxy mode");
                cfg.Mode = mode;
                if (d.ContainsKey("waitSeconds"))
                {
                    int w;
                    if (!int.TryParse(Convert.ToString(d["waitSeconds"], CultureInfo.InvariantCulture), NumberStyles.Integer, CultureInfo.InvariantCulture, out w) || w < 0 || w > 300) throw new InvalidOperationException("invalid waitSeconds");
                    cfg.WaitSeconds = w;
                }
                if (d.ContainsKey("watchIntervalSeconds"))
                {
                    int iv;
                    if (!int.TryParse(Convert.ToString(d["watchIntervalSeconds"], CultureInfo.InvariantCulture), NumberStyles.Integer, CultureInfo.InvariantCulture, out iv) || iv < 1 || iv > 300) throw new InvalidOperationException("invalid watchIntervalSeconds");
                    cfg.WatchIntervalSeconds = iv;
                }
            }
            catch (Exception ex)
            {
                throw new InvalidOperationException("PROXY_CONFIG_INVALID: " + ex.Message);
            }
            return cfg;
        }

        private static bool IsLoopbackHost(string host)
        {
            if (string.IsNullOrEmpty(host)) return false;
            string h = host.Trim().Trim('[', ']');
            if (string.Equals(h, "localhost", StringComparison.OrdinalIgnoreCase)) return true;
            System.Net.IPAddress ip;
            return System.Net.IPAddress.TryParse(h, out ip) && System.Net.IPAddress.IsLoopback(ip);
        }

        private static string ParseProxyEndpoint(string raw)
        {
            if (string.IsNullOrWhiteSpace(raw)) return null;
            string value = raw.Trim();
            string host;
            int port;
            if (value.IndexOf("://", StringComparison.Ordinal) >= 0)
            {
                Uri uri;
                if (!Uri.TryCreate(value, UriKind.Absolute, out uri)) return null;
                if (!string.Equals(uri.Scheme, "http", StringComparison.OrdinalIgnoreCase)) return null;
                if (!string.IsNullOrEmpty(uri.UserInfo) || (uri.AbsolutePath != "/" && uri.AbsolutePath != "")) return null;
                if (!string.IsNullOrEmpty(uri.Query) || !string.IsNullOrEmpty(uri.Fragment)) return null;
                host = uri.Host.Trim('[', ']');
                port = uri.Port;
            }
            else
            {
                if (value.IndexOf('@') >= 0 || value.IndexOf('/') >= 0 || value.IndexOf('?') >= 0 || value.IndexOf('#') >= 0) return null;
                Match m = Regex.Match(value, "^\\[([^\\]]+)\\]:(\\d+)$");
                if (!m.Success) m = Regex.Match(value, "^([^:]+):(\\d+)$");
                if (!m.Success) return null;
                host = m.Groups[1].Value;
                if (!int.TryParse(m.Groups[2].Value, NumberStyles.Integer, CultureInfo.InvariantCulture, out port)) return null;
            }
            if (!IsLoopbackHost(host) || port < 1 || port > 65535) return null;
            if (string.Equals(host, "localhost", StringComparison.OrdinalIgnoreCase)) host = "127.0.0.1";
            string display = host.IndexOf(':') >= 0 ? "[" + host + "]" : host;
            return "http://" + display + ":" + port.ToString(CultureInfo.InvariantCulture);
        }

        private static void ParseSystemProxyEndpoints(out string httpRaw, out string httpsRaw, out string disableReason)
        {
            httpRaw = null;
            httpsRaw = null;
            disableReason = "system-proxy-unavailable";
            using (RegistryKey key = Registry.CurrentUser.OpenSubKey(@"Software\Microsoft\Windows\CurrentVersion\Internet Settings", false))
            {
                if (key == null) { disableReason = "system-proxy-unreadable"; return; }
                object enableObj = key.GetValue("ProxyEnable", 0);
                int enabled;
                try { enabled = Convert.ToInt32(enableObj, CultureInfo.InvariantCulture); } catch { enabled = 0; }
                if (enabled != 1) { disableReason = "system-proxy-disabled"; return; }
                string raw = Convert.ToString(key.GetValue("ProxyServer", "", RegistryValueOptions.DoNotExpandEnvironmentNames), CultureInfo.InvariantCulture);
                if (string.IsNullOrWhiteSpace(raw)) { disableReason = "system-proxy-empty"; return; }
                raw = raw.Trim();
                if (raw.IndexOf('=') >= 0)
                {
                    foreach (string part in raw.Split(';'))
                    {
                        if (string.IsNullOrWhiteSpace(part)) continue;
                        int eq = part.IndexOf('=');
                        if (eq < 1) { disableReason = "system-proxy-invalid-format"; return; }
                        string name = part.Substring(0, eq).Trim().ToLowerInvariant();
                        string value = part.Substring(eq + 1).Trim();
                        if (name == "http") httpRaw = value;
                        else if (name == "https") httpsRaw = value;
                    }
                }
                else
                {
                    httpRaw = raw;
                    httpsRaw = raw;
                }
            }
        }

        private static bool TcpHealthy(string endpoint, int timeoutMs)
        {
            if (string.IsNullOrEmpty(endpoint)) return false;
            try
            {
                Uri u = new Uri(endpoint);
                string host = u.Host.Trim('[', ']');
                if (string.Equals(host, "localhost", StringComparison.OrdinalIgnoreCase)) host = "127.0.0.1";
                using (TcpClient client = new TcpClient())
                {
                    IAsyncResult ar = client.BeginConnect(host, u.Port, null, null);
                    if (!ar.AsyncWaitHandle.WaitOne(timeoutMs)) return false;
                    client.EndConnect(ar);
                    return client.Connected;
                }
            }
            catch { return false; }
        }

        private bool TryFlybirdCoreProxy(out string endpoint, out string reason)
        {
            endpoint = null;
            reason = "main-core-not-running";
            try
            {
                List<string> candidates = new List<string>();
                using (ManagementObjectSearcher searcher = new ManagementObjectSearcher("SELECT ProcessId, Name, ExecutablePath, CommandLine FROM Win32_Process WHERE Name = 'core.exe'"))
                using (ManagementObjectCollection results = searcher.Get())
                {
                    foreach (ManagementObject mo in results)
                    {
                        string exe = Convert.ToString(mo["ExecutablePath"], CultureInfo.InvariantCulture);
                        string cmd = Convert.ToString(mo["CommandLine"], CultureInfo.InvariantCulture);
                        if (string.IsNullOrEmpty(exe) || string.IsNullOrEmpty(cmd)) continue;
                        if (!string.Equals(Path.GetFileName(exe), "core.exe", StringComparison.OrdinalIgnoreCase)) continue;
                        Match m = Regex.Match(cmd, "(?i)(?:^|\\s)(?:-f|--conf)\\s+(?:\"([^\"]+)\"|(\\S+))");
                        if (!m.Success) continue;
                        string conf = m.Groups[1].Success ? m.Groups[1].Value : m.Groups[2].Value;
                        if (string.IsNullOrEmpty(conf)) continue;
                        if (Regex.IsMatch(conf, "(?i)(^|[\\\\/])clashExtra([\\\\/]|$)")) continue;
                        if (!candidates.Contains(conf)) candidates.Add(conf);
                    }
                }
                if (candidates.Count == 0) return false;
                if (candidates.Count > 1) { reason = "main-core-ambiguous"; return false; }
                string configText;
                try { configText = File.ReadAllText(candidates[0], Encoding.UTF8); }
                catch { reason = "main-core-config-unreadable"; return false; }
                MatchCollection ports = Regex.Matches(configText, "(?m)^[ \\t]*mixed-port[ \\t]*:[ \\t]*[\"']?(\\d+)[\"']?[ \\t]*(?:#.*)?\\r?$");
                if (ports.Count != 1) { reason = "main-core-port-ambiguous"; return false; }
                int port = int.Parse(ports[0].Groups[1].Value, CultureInfo.InvariantCulture);
                string ep = ParseProxyEndpoint("http://127.0.0.1:" + port.ToString(CultureInfo.InvariantCulture));
                if (ep == null || !TcpHealthy(ep, 1200)) { reason = "main-core-port-unhealthy"; return false; }
                endpoint = ep;
                reason = "healthy";
                return true;
            }
            catch { return false; }
        }

        private bool TryResolveHealthyProxy(out string httpEndpoint, out string httpsEndpoint, out string source, out string reasonCode)
        {
            httpEndpoint = null;
            httpsEndpoint = null;
            source = "none";
            reasonCode = "system-proxy-unavailable";
            string httpRaw, httpsRaw, disableReason;
            ParseSystemProxyEndpoints(out httpRaw, out httpsRaw, out disableReason);
            string http = ParseProxyEndpoint(httpRaw);
            string https = ParseProxyEndpoint(httpsRaw);
            if (http != null && https != null)
            {
                if (TcpHealthy(http, 1200) && TcpHealthy(https, 1200))
                {
                    httpEndpoint = http;
                    httpsEndpoint = https;
                    source = "system";
                    reasonCode = "healthy";
                    return true;
                }
                reasonCode = "tcp-unhealthy";
            }
            else
            {
                reasonCode = disableReason;
            }
            string coreEndpoint, coreReason;
            if (TryFlybirdCoreProxy(out coreEndpoint, out coreReason))
            {
                httpEndpoint = coreEndpoint;
                httpsEndpoint = coreEndpoint;
                source = "flybird-main";
                reasonCode = "healthy";
                return true;
            }
            if (reasonCode == "system-proxy-unavailable" && coreReason != null) reasonCode = coreReason;
            return false;
        }

        private ProxyDecision EvaluateProxyTarget(ProxyConfigData cfg, bool waitForHealthy, out int intervalUsed)
        {
            intervalUsed = cfg.WatchIntervalSeconds;
            ProxyDecision d = new ProxyDecision();
            d.Mode = cfg.Mode;
            if (cfg.Mode == "direct")
            {
                d.UseProxy = false;
                d.HttpProxy = "";
                d.HttpsProxy = "";
                d.Source = "direct";
                d.ReasonCode = "direct-mode";
                d.Reason = "direct-mode";
                return d;
            }
            Stopwatch sw = Stopwatch.StartNew();
            string lastReason = "system-proxy-unavailable";
            while (true)
            {
                bool mainCoreRunning = Process.GetProcessesByName("core").Length > 0;
                string http, https, source, reasonCode;
                if (TryResolveHealthyProxy(out http, out https, out source, out reasonCode))
                {
                    d.UseProxy = true;
                    d.HttpProxy = http;
                    d.HttpsProxy = https;
                    d.Source = source;
                    d.ReasonCode = "healthy";
                    d.Reason = "healthy-proxy";
                    return d;
                }
                lastReason = reasonCode;
                if (cfg.Mode == "proxy")
                {
                    if (!waitForHealthy || sw.Elapsed.TotalSeconds >= cfg.WaitSeconds)
                    {
                        d.UseProxy = false;
                        d.WaitingForProxy = true;
                        d.HttpProxy = "";
                        d.HttpsProxy = "";
                        d.Source = "none";
                        d.ReasonCode = lastReason;
                        d.Reason = "proxy mode requires a healthy local proxy";
                        return d;
                    }
                    Thread.Sleep(400);
                    continue;
                }
                // auto mode
                if (!waitForHealthy || !mainCoreRunning || sw.Elapsed.TotalSeconds >= cfg.WaitSeconds)
                {
                    d.UseProxy = false;
                    d.HttpProxy = "";
                    d.HttpsProxy = "";
                    d.Source = "direct";
                    d.ReasonCode = mainCoreRunning && !waitForHealthy ? lastReason : (mainCoreRunning ? "proxy-unavailable-after-wait" : "main-core-not-running");
                    d.Reason = d.ReasonCode;
                    return d;
                }
                Thread.Sleep(400);
            }
        }

        private void AppendServiceLog(string message)
        {
            try
            {
                FsUtil.EnsureDirectory(DataDir);
                if (File.Exists(ServiceLogPath) && new FileInfo(ServiceLogPath).Length > 1048576)
                {
                    try { File.Copy(ServiceLogPath, ServiceLogPath + ".1", true); File.Delete(ServiceLogPath); } catch { }
                }
                File.AppendAllText(ServiceLogPath, DateTimeOffset.Now.ToString("yyyy-MM-ddTHH:mm:ss.fffK", CultureInfo.InvariantCulture) + " " + message + Environment.NewLine, new UTF8Encoding(false));
            }
            catch { }
        }

        private void WriteRuntimeStateDictionary(string ignored, string state, ProxyDecision target, int watcherPid, int activeCount, int waitingCount, string message, string reasonOverride, string currentHttp, string currentHttps, int enginePid)
        {
            Dictionary<string, object> d = new Dictionary<string, object>();
            d["updatedAt"] = DateTimeOffset.Now.ToString("o", CultureInfo.InvariantCulture);
            d["state"] = state;
            if (target != null)
            {
                d["mode"] = string.IsNullOrEmpty(target.Mode) ? "auto" : target.Mode;
                d["source"] = target.Source ?? "none";
                d["httpProxy"] = target.HttpProxy ?? "";
                d["httpsProxy"] = target.HttpsProxy ?? "";
                d["reason"] = reasonOverride ?? target.Reason ?? "";
            }
            else
            {
                d["mode"] = "invalid";
                d["source"] = "none";
                d["httpProxy"] = "";
                d["httpsProxy"] = "";
                d["reason"] = reasonOverride ?? "config-error";
            }
            d["currentHttpProxy"] = currentHttp ?? "";
            d["currentHttpsProxy"] = currentHttps ?? "";
            d["pid"] = enginePid;
            d["watcherPid"] = watcherPid;
            d["activeCount"] = activeCount < 0 ? null : (object)activeCount;
            d["waitingCount"] = waitingCount < 0 ? null : (object)waitingCount;
            d["message"] = message ?? "";
            string path = RuntimeStatePath;
            string tmp = path + ".tmp-" + Process.GetCurrentProcess().Id.ToString(CultureInfo.InvariantCulture);
            FsUtil.WriteUtf8NoBom(tmp, JsonUtil.Serialize(d));
            if (File.Exists(path)) File.Delete(path);
            File.Move(tmp, path);
        }

        private static string NormalizeProxyValue(string value)
        {
            if (string.IsNullOrWhiteSpace(value)) return "";
            string v = value.Trim().TrimEnd('/');
            try
            {
                Uri u = new Uri(v);
                string host = u.Host.Trim('[', ']').ToLowerInvariant();
                if (host == "localhost") host = "127.0.0.1";
                return u.Scheme.ToLowerInvariant() + "://" + host + ":" + u.Port.ToString(CultureInfo.InvariantCulture);
            }
            catch { return v.ToLowerInvariant(); }
        }

        private static string GetOptionString(Dictionary<string, object> options, string key)
        {
            object v;
            if (options != null && options.TryGetValue(key, out v) && v != null) return Convert.ToString(v, CultureInfo.InvariantCulture);
            return "";
        }

        private RpcVersionResult RpcGet(string secret, int port, string method, object[] args, out object raw)
        {
            raw = null;
            try
            {
                raw = Aria2RpcClient.CallOnPort(port, secret, method, args ?? new object[0], 3500);
                RpcVersionResult ok = new RpcVersionResult();
                ok.Kind = RpcFailureKind.None;
                return ok;
            }
            catch (RpcException ex)
            {
                RpcVersionResult r = new RpcVersionResult();
                r.Kind = ex.Kind;
                r.ErrorMessage = ex.Message;
                return r;
            }
            catch (Exception ex)
            {
                RpcVersionResult r = new RpcVersionResult();
                r.Kind = RpcFailureKind.Unreachable;
                r.ErrorMessage = ex.Message;
                return r;
            }
        }

        private int CountTasks(object raw, string status)
        {
            int count = 0;
            IEnumerable list = raw as IEnumerable;
            if (list == null || raw is string) return 0;
            foreach (object item in list)
            {
                Dictionary<string, object> task = item as Dictionary<string, object>;
                if (task != null && string.Equals(JsonUtil.GetString(task, "status", ""), status, StringComparison.OrdinalIgnoreCase)) count++;
            }
            return count;
        }

        private bool VerifyEffectiveProxy(int port, string secret, ProxyDecision target)
        {
            object raw;
            RpcVersionResult r = RpcGet(secret, port, "aria2.getGlobalOption", new object[0], out raw);
            if (!r.Authenticated) return false;
            Dictionary<string, object> options = raw as Dictionary<string, object>;
            string currentHttp = NormalizeProxyValue(GetOptionString(options, "http-proxy"));
            string currentHttps = NormalizeProxyValue(GetOptionString(options, "https-proxy"));
            string expectedHttp = target.UseProxy ? NormalizeProxyValue(target.HttpProxy) : "";
            string expectedHttps = target.UseProxy ? NormalizeProxyValue(target.HttpsProxy) : "";
            return string.Equals(currentHttp, expectedHttp, StringComparison.OrdinalIgnoreCase) && string.Equals(currentHttps, expectedHttps, StringComparison.OrdinalIgnoreCase);
        }

        private bool EnsureProxyWatcher(int waitMs)
        {
            try
            {
                if (File.Exists(WatcherPidPath))
                {
                    int pid;
                    if (int.TryParse(File.ReadAllText(WatcherPidPath, Encoding.UTF8).Trim(), out pid) && pid > 0)
                    {
                        try
                        {
                            Process existing = Process.GetProcessById(pid);
                            if (!existing.HasExited)
                            {
                                string exe = "";
                                try { exe = existing.MainModule.FileName; } catch { }
                                if (!string.IsNullOrEmpty(exe) && string.Equals(Path.GetFullPath(exe), Path.GetFullPath(ManagerPath), StringComparison.OrdinalIgnoreCase)) return true;
                                if (IsLegacyWatcherProcess(pid))
                                {
                                    try { existing.Kill(); existing.WaitForExit(4000); } catch { }
                                }
                            }
                        }
                        catch { }
                    }
                    try { File.Delete(WatcherPidPath); } catch { }
                }
                if (!File.Exists(ManagerPath)) return false;
                ProcessStartInfo psi = new ProcessStartInfo();
                psi.FileName = ManagerPath;
                psi.Arguments = "proxy-watch --root \"" + Root + "\"" + (isolatedTest ? " --isolated-test" : "");
                psi.WorkingDirectory = Root;
                psi.UseShellExecute = false;
                psi.CreateNoWindow = true;
                psi.WindowStyle = ProcessWindowStyle.Hidden;
                Process.Start(psi);
                Stopwatch sw = Stopwatch.StartNew();
                int limit = Math.Max(2500, waitMs);
                while (sw.ElapsedMilliseconds < limit)
                {
                    Thread.Sleep(150);
                    if (File.Exists(WatcherPidPath))
                    {
                        int pid;
                        if (int.TryParse(File.ReadAllText(WatcherPidPath, Encoding.UTF8).Trim(), out pid) && pid > 0)
                        {
                            try
                            {
                                Process p = Process.GetProcessById(pid);
                                if (!p.HasExited)
                                {
                                    string exe = "";
                                    try { exe = p.MainModule.FileName; } catch { }
                                    if (string.Equals(Path.GetFullPath(exe), Path.GetFullPath(ManagerPath), StringComparison.OrdinalIgnoreCase)) return true;
                                }
                            }
                            catch { }
                        }
                    }
                }
            }
            catch { }
            return false;
        }

        private bool IsLegacyWatcherProcess(int pid)
        {
            try
            {
                using (ManagementObjectSearcher searcher = new ManagementObjectSearcher("SELECT ProcessId, Name, CommandLine FROM Win32_Process WHERE ProcessId = " + pid.ToString(CultureInfo.InvariantCulture)))
                using (ManagementObjectCollection results = searcher.Get())
                {
                    foreach (ManagementObject mo in results)
                    {
                        string name = Convert.ToString(mo["Name"], CultureInfo.InvariantCulture);
                        string cmd = Convert.ToString(mo["CommandLine"], CultureInfo.InvariantCulture);
                        if (string.Equals(name, "pwsh.exe", StringComparison.OrdinalIgnoreCase) && cmd != null && cmd.IndexOf("Watch-FastDownloadProxy.ps1", StringComparison.OrdinalIgnoreCase) >= 0) return true;
                    }
                }
            }
            catch { }
            return false;
        }

        public void StopProxyWatcher()
        {
            try
            {
                if (!File.Exists(WatcherPidPath)) return;
                int pid;
                if (!int.TryParse(File.ReadAllText(WatcherPidPath, Encoding.UTF8).Trim(), out pid) || pid <= 0)
                {
                    try { File.Delete(WatcherPidPath); } catch { }
                    return;
                }
                try
                {
                    Process p = Process.GetProcessById(pid);
                    if (!p.HasExited)
                    {
                        string exe = "";
                        try { exe = p.MainModule.FileName; } catch { }
                        bool ours = !string.IsNullOrEmpty(exe) && string.Equals(Path.GetFullPath(exe), Path.GetFullPath(ManagerPath), StringComparison.OrdinalIgnoreCase);
                        if (ours || IsLegacyWatcherProcess(pid))
                        {
                            try { p.Kill(); p.WaitForExit(4000); } catch { }
                        }
                    }
                }
                catch { }
                try { File.Delete(WatcherPidPath); } catch { }
            }
            catch { }
        }

        public void StopLegacyProxyWatcherBestEffort()
        {
            try
            {
                if (!File.Exists(WatcherPidPath)) return;
                int pid;
                if (int.TryParse(File.ReadAllText(WatcherPidPath, Encoding.UTF8).Trim(), out pid) && pid > 0 && IsLegacyWatcherProcess(pid))
                {
                    try { Process p = Process.GetProcessById(pid); p.Kill(); p.WaitForExit(4000); } catch { }
                }
            }
            catch { }
        }

        public int RunProxyWatcher()
        {
            string hash;
            using (System.Security.Cryptography.SHA256 sha = System.Security.Cryptography.SHA256.Create())
            {
                byte[] h = sha.ComputeHash(Encoding.UTF8.GetBytes(Root.ToLowerInvariant()));
                hash = BitConverter.ToString(h).Replace("-", "").Substring(0, 16);
            }
            Mutex mutex = new Mutex(false, "Local\\FastDownloadProxyWatch-" + hash);
            bool owned = false;
            try
            {
                try { owned = mutex.WaitOne(0); } catch (AbandonedMutexException) { owned = true; }
                if (!owned) return 0;
                FsUtil.EnsureDirectory(DataDir);
                int selfPid = Process.GetCurrentProcess().Id;
                FsUtil.WriteUtf8NoBom(WatcherPidPath, selfPid.ToString(CultureInfo.InvariantCulture));
                try { FsUtil.ProtectFile(WatcherPidPath); } catch { }
                AppendServiceLog("watcher started pid=" + selfPid.ToString(CultureInfo.InvariantCulture));
                while (true)
                {
                    int enginePid;
                    if (!IsManagedAria2ProcessAlive(out enginePid))
                    {
                        AppendServiceLog("watcher exiting: FastDownload aria2 process is not running");
                        break;
                    }
                    ProxyConfigData cfg;
                    try
                    {
                        if (isolatedTest && !File.Exists(ProxyConfigPath))
                        {
                            cfg = new ProxyConfigData();
                            cfg.Mode = "direct";
                        }
                        else
                        {
                            cfg = ReadProxyConfig();
                        }
                    }
                    catch (Exception ex)
                    {
                        AppendServiceLog("proxy config error: " + ex.Message);
                        WriteRuntimeStateDictionary(null, "startup-failed", null, selfPid, -1, -1, ex.Message, "config-error", "", "", enginePid);
                        Thread.Sleep(5000);
                        continue;
                    }
                    string secret = null;
                    try { secret = ReadSecret(); } catch { }
                    int port = ReadRpcPort();
                    if (string.IsNullOrEmpty(secret))
                    {
                        WriteRuntimeStateDictionary(null, "rpc-error", null, selfPid, -1, -1, "RPC secret is missing; proxy watcher cannot inspect aria2 state.", "secret-missing", "", "", enginePid);
                        Thread.Sleep(cfg.WatchIntervalSeconds * 1000);
                        continue;
                    }
                    object globalRaw, activeRaw, waitingRaw;
                    RpcVersionResult gr = RpcGet(secret, port, "aria2.getGlobalOption", new object[0], out globalRaw);
                    if (!gr.Authenticated)
                    {
                        WriteRuntimeStateDictionary(null, "rpc-error", null, selfPid, -1, -1, gr.ErrorMessage ?? "rpc-unavailable", "rpc-unavailable", "", "", enginePid);
                        Thread.Sleep(cfg.WatchIntervalSeconds * 1000);
                        continue;
                    }
                    RpcGet(secret, port, "aria2.tellActive", new object[0], out activeRaw);
                    RpcGet(secret, port, "aria2.tellWaiting", new object[] { 0, 100 }, out waitingRaw);
                    int activeCount = CountTasks(activeRaw, "active");
                    int waitingCount = CountTasks(waitingRaw, "waiting");
                    bool busy = activeCount > 0 || waitingCount > 0;
                    Dictionary<string, object> options = globalRaw as Dictionary<string, object>;
                    string currentHttp = NormalizeProxyValue(GetOptionString(options, "http-proxy"));
                    string currentHttps = NormalizeProxyValue(GetOptionString(options, "https-proxy"));
                    int unusedInterval;
                    ProxyDecision target = EvaluateProxyTarget(cfg, false, out unusedInterval);
                    if (target.WaitingForProxy)
                    {
                        WriteRuntimeStateDictionary(null, "waiting-proxy", target, selfPid, activeCount, waitingCount, target.Reason, "waiting-proxy", currentHttp, currentHttps, enginePid);
                        Thread.Sleep(cfg.WatchIntervalSeconds * 1000);
                        continue;
                    }
                    string expectedHttp = target.UseProxy ? NormalizeProxyValue(target.HttpProxy) : "";
                    string expectedHttps = target.UseProxy ? NormalizeProxyValue(target.HttpsProxy) : "";
                    bool matches = string.Equals(currentHttp, expectedHttp, StringComparison.OrdinalIgnoreCase) && string.Equals(currentHttps, expectedHttps, StringComparison.OrdinalIgnoreCase);
                    if (matches)
                    {
                        string stateName = target.UseProxy ? "proxy" : "direct";
                        WriteRuntimeStateDictionary(null, stateName, target, selfPid, activeCount, waitingCount, target.Reason, target.ReasonCode, currentHttp, currentHttps, enginePid);
                        Thread.Sleep(cfg.WatchIntervalSeconds * 1000);
                        continue;
                    }
                    if (busy)
                    {
                        WriteRuntimeStateDictionary(null, "rebind-pending", target, selfPid, activeCount, waitingCount, "Waiting for active/waiting tasks to finish before rebinding proxy.", "active-tasks", currentHttp, currentHttps, enginePid);
                        Thread.Sleep(cfg.WatchIntervalSeconds * 1000);
                        continue;
                    }
                    try
                    {
                        Dictionary<string, object> change = new Dictionary<string, object>();
                        change["http-proxy"] = target.UseProxy ? target.HttpProxy : "";
                        change["https-proxy"] = target.UseProxy ? target.HttpsProxy : "";
                        object changedRaw;
                        RpcVersionResult cr = RpcGet(secret, port, "aria2.changeGlobalOption", new object[] { change }, out changedRaw);
                        if (!cr.Authenticated) throw new InvalidOperationException(cr.ErrorMessage ?? "changeGlobalOption failed");
                        if (!VerifyEffectiveProxy(port, secret, target)) throw new InvalidOperationException("effective proxy mismatch after changeGlobalOption");
                        object afterRaw;
                        RpcGet(secret, port, "aria2.getGlobalOption", new object[0], out afterRaw);
                        Dictionary<string, object> after = afterRaw as Dictionary<string, object>;
                        string newHttp = NormalizeProxyValue(GetOptionString(after, "http-proxy"));
                        string newHttps = NormalizeProxyValue(GetOptionString(after, "https-proxy"));
                        string stateName = target.UseProxy ? "proxy" : "direct";
                        AppendServiceLog("rebound state=" + stateName + " mode=" + cfg.Mode + " source=" + target.Source + " httpProxy='" + newHttp + "' httpsProxy='" + newHttps + "' pid=" + enginePid.ToString(CultureInfo.InvariantCulture));
                        WriteRuntimeStateDictionary(null, stateName, target, selfPid, activeCount, waitingCount, "Proxy updated via aria2.changeGlobalOption.", target.ReasonCode, newHttp, newHttps, enginePid);
                    }
                    catch (Exception ex)
                    {
                        AppendServiceLog("state=rebind-failed mode=" + cfg.Mode + " target='" + target.HttpProxy + "' error=" + ex.Message);
                        WriteRuntimeStateDictionary(null, "rebind-failed", target, selfPid, activeCount, waitingCount, ex.Message, "changeGlobalOption-failed", currentHttp, currentHttps, enginePid);
                    }
                    Thread.Sleep(cfg.WatchIntervalSeconds * 1000);
                }
            }
            catch (Exception ex)
            {
                AppendServiceLog("watcher error: " + ex.Message);
                return 1;
            }
            finally
            {
                try
                {
                    if (File.Exists(WatcherPidPath))
                    {
                        string current = File.ReadAllText(WatcherPidPath, Encoding.UTF8).Trim();
                        if (string.Equals(current, Process.GetCurrentProcess().Id.ToString(CultureInfo.InvariantCulture), StringComparison.Ordinal)) File.Delete(WatcherPidPath);
                    }
                }
                catch { }
                if (owned)
                {
                    try { mutex.ReleaseMutex(); } catch { }
                }
                try { mutex.Dispose(); } catch { }
            }
            return 0;
        }

        private bool IsManagedAria2ProcessAlive(out int enginePid)
        {
            enginePid = 0;
            try
            {
                string expected = Path.GetFullPath(Aria2Path);
                foreach (Process p in Process.GetProcessesByName("aria2c"))
                {
                    try
                    {
                        if (string.Equals(Path.GetFullPath(p.MainModule.FileName), expected, StringComparison.OrdinalIgnoreCase))
                        {
                            enginePid = p.Id;
                            return true;
                        }
                    }
                    catch { }
                    finally { try { p.Dispose(); } catch { } }
                }
            }
            catch { }
            return false;
        }
    }
}
