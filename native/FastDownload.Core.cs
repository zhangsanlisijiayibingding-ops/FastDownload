using System;
using System.Collections;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Net;
using System.Security.AccessControl;
using System.Security.Cryptography;
using System.Security.Principal;
using System.Text;
using System.Text.RegularExpressions;
using System.Web.Script.Serialization;
using Microsoft.Win32;

namespace FastDownload.Native
{
    public static class AppConstants
    {
        public const string Product = "FastDownload";
        public const string AppVersion = "1.2.1";
        public const string Aria2MinVersion = "1.37.0";
        public const string Aria2ExpectedSha256 = "79CB8706019AE0BE40D33AEB81A943ECEFDCD4F9AB9FAB675AC97E131991F389";
        public const string PatchExpectedSha256 = "3400405501A60DA7CFF5222B895870717046EB0316401745485ED0985AD03C79";
        public const string OfficialExtensionId = "mfcdlgoeofmeagflclgafbfbfclbhaio";
        public const string OfficialOrigin = "chrome-extension://mfcdlgoeofmeagflclgafbfbfclbhaio/";
        public const string NativeHostName = "com.fastdownload.bridge";
        public const string DevNativeHostName = "com.fastdownload.bridge.dev";
        public const string EdgeNativeHostsRegistryRoot = @"Software\Microsoft\Edge\NativeMessagingHosts\";
        public const string RunRegistryPath = @"Software\Microsoft\Windows\CurrentVersion\Run";
        public const string RunValueName = "FastDownload";
        public const string LegacyTaskName = "FastDownload aria2";
        public const string GiteeReleaseUrl = "https://gitee.com/zhangsanlis-fourth-operation/FastDownload/releases";
        public const string GithubReleaseUrl = "https://github.com/zhangsanlisijiayibingding-ops/FastDownload/releases/latest";
        public const string EdgeStoreUrl = "https://microsoftedge.microsoft.com/addons/detail/0RDCKF410B1K";
        public const int DefaultRpcPort = 6800;
        public const int MaxNativeRequestBytes = 65536;
        public const int NativeVersion = 1;
    }

    public static class JsonUtil
    {
        public static JavaScriptSerializer Serializer()
        {
            JavaScriptSerializer s = new JavaScriptSerializer();
            s.MaxJsonLength = 8 * 1024 * 1024;
            s.RecursionLimit = 64;
            return s;
        }

        public static string Serialize(object value)
        {
            return Serializer().Serialize(value);
        }

        public static Dictionary<string, object> DeserializeObject(string json)
        {
            if (string.IsNullOrWhiteSpace(json)) return new Dictionary<string, object>();
            Dictionary<string, object> d = Serializer().Deserialize<Dictionary<string, object>>(json);
            return d ?? new Dictionary<string, object>();
        }

        public static string GetString(Dictionary<string, object> d, string key, string fallback)
        {
            object v;
            if (d != null && d.TryGetValue(key, out v) && v != null) return Convert.ToString(v, CultureInfo.InvariantCulture);
            return fallback;
        }

        public static bool GetBool(Dictionary<string, object> d, string key, bool fallback)
        {
            object v;
            if (d != null && d.TryGetValue(key, out v) && v != null)
            {
                if (v is bool) return (bool)v;
                string s = Convert.ToString(v, CultureInfo.InvariantCulture);
                if (string.Equals(s, "true", StringComparison.OrdinalIgnoreCase)) return true;
                if (string.Equals(s, "false", StringComparison.OrdinalIgnoreCase)) return false;
            }
            return fallback;
        }
    }

    public static class FsUtil
    {
        private static readonly string[] ProtectedRoots = new string[]
        {
            Environment.GetFolderPath(Environment.SpecialFolder.UserProfile),
            Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
            Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData),
            Environment.GetFolderPath(Environment.SpecialFolder.DesktopDirectory),
            Environment.GetFolderPath(Environment.SpecialFolder.Windows),
            Environment.GetFolderPath(Environment.SpecialFolder.System),
            Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles)
        };

        public static string NormalizeRoot(string root)
        {
            if (string.IsNullOrWhiteSpace(root)) throw new ArgumentException("install root is required");
            if (root.IndexOf('\r') >= 0 || root.IndexOf('\n') >= 0) throw new ArgumentException("install root contains invalid characters");
            string full = Path.GetFullPath(root.Trim().Trim('"'));
            string pathRoot = Path.GetPathRoot(full);
            if (full.Length > pathRoot.Length) full = full.TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar);
            return full;
        }

        public static void ValidateInstallRoot(string root)
        {
            string full = NormalizeRoot(root);
            string pathRoot = Path.GetPathRoot(full);
            if (string.IsNullOrEmpty(pathRoot) || !Path.IsPathRooted(full)) throw new ArgumentException("install root must be absolute");
            if (string.Equals(full, pathRoot.TrimEnd('\\'), StringComparison.OrdinalIgnoreCase)) throw new ArgumentException("install root cannot be a drive root");
            foreach (string protectedRoot in ProtectedRoots)
            {
                if (string.IsNullOrEmpty(protectedRoot)) continue;
                string p = NormalizeRoot(protectedRoot);
                if (string.Equals(full, p, StringComparison.OrdinalIgnoreCase)) throw new ArgumentException("install root cannot be a protected user or system directory");
            }
            string relative = full.Substring(pathRoot.Length);
            string[] parts = relative.Split(new char[] { '\\', '/' }, StringSplitOptions.RemoveEmptyEntries);
            if (parts.Length < 2) throw new ArgumentException("install root must be a dedicated directory with at least two path segments");
        }

        public static string Combine(string root, params string[] parts)
        {
            string p = root;
            for (int i = 0; i < parts.Length; i++) p = Path.Combine(p, parts[i]);
            return p;
        }

        public static bool IsSubPath(string path, string root)
        {
            if (string.IsNullOrEmpty(path) || string.IsNullOrEmpty(root)) return false;
            string p = Path.GetFullPath(path).TrimEnd('\\') + "\\";
            string r = Path.GetFullPath(root).TrimEnd('\\') + "\\";
            return p.StartsWith(r, StringComparison.OrdinalIgnoreCase);
        }

        public static void EnsureDirectory(string path)
        {
            if (!Directory.Exists(path)) Directory.CreateDirectory(path);
        }

        public static void WriteUtf8NoBom(string path, string text)
        {
            EnsureDirectory(Path.GetDirectoryName(path));
            File.WriteAllText(path, text ?? string.Empty, new UTF8Encoding(false));
        }

        public static string ReadUtf8(string path)
        {
            return File.ReadAllText(path, Encoding.UTF8);
        }

        private static SecurityIdentifier CurrentUserSid()
        {
            return WindowsIdentity.GetCurrent().User;
        }

        public static void ProtectFile(string path)
        {
            if (!File.Exists(path)) return;
            FileInfo fi = new FileInfo(path);
            FileSecurity security = fi.GetAccessControl();
            security.SetAccessRuleProtection(true, false);
            SecurityIdentifier me = CurrentUserSid();
            foreach (FileSystemAccessRule rule in security.GetAccessRules(true, false, typeof(SecurityIdentifier)))
            {
                if (!rule.IdentityReference.Equals(me)) security.RemoveAccessRule(rule);
            }
            security.SetAccessRule(new FileSystemAccessRule(me, FileSystemRights.FullControl, AccessControlType.Allow));
            fi.SetAccessControl(security);
        }

        public static void ProtectDirectory(string path, bool recursive)
        {
            if (!Directory.Exists(path)) return;
            DirectoryInfo di = new DirectoryInfo(path);
            DirectorySecurity security = di.GetAccessControl();
            security.SetAccessRuleProtection(true, false);
            SecurityIdentifier me = CurrentUserSid();
            foreach (FileSystemAccessRule rule in security.GetAccessRules(true, false, typeof(SecurityIdentifier)))
            {
                if (!rule.IdentityReference.Equals(me)) security.RemoveAccessRule(rule);
            }
            security.SetAccessRule(new FileSystemAccessRule(me, FileSystemRights.FullControl, InheritanceFlags.ContainerInherit | InheritanceFlags.ObjectInherit, PropagationFlags.None, AccessControlType.Allow));
            di.SetAccessControl(security);
            if (recursive)
            {
                foreach (string file in Directory.GetFiles(path, "*", SearchOption.AllDirectories)) ProtectFile(file);
            }
        }

        public static void ProtectTree(string path)
        {
            if (!Directory.Exists(path)) return;
            ProtectDirectory(path, false);
            foreach (string d in Directory.GetDirectories(path, "*", SearchOption.AllDirectories)) ProtectDirectory(d, false);
            foreach (string f in Directory.GetFiles(path, "*", SearchOption.AllDirectories)) ProtectFile(f);
        }

        public static void CopyDirectory(string source, string destination, HashSet<string> excludedTopLevelNames)
        {
            EnsureDirectory(destination);
            foreach (string dir in Directory.GetDirectories(source, "*", SearchOption.AllDirectories))
            {
                string rel = dir.Substring(source.Length).TrimStart('\\');
                string top = rel.Split(new char[] { '\\' }, 2)[0];
                if (excludedTopLevelNames != null && excludedTopLevelNames.Contains(top)) continue;
                EnsureDirectory(Path.Combine(destination, rel));
            }
            foreach (string file in Directory.GetFiles(source, "*", SearchOption.AllDirectories))
            {
                string rel = file.Substring(source.Length).TrimStart('\\');
                string top = rel.Split(new char[] { '\\' }, 2)[0];
                if (excludedTopLevelNames != null && excludedTopLevelNames.Contains(top)) continue;
                string dest = Path.Combine(destination, rel);
                EnsureDirectory(Path.GetDirectoryName(dest));
                File.Copy(file, dest, true);
            }
        }

        public static void DeleteDirectoryChildren(string root, HashSet<string> keepTopLevelNames)
        {
            if (!Directory.Exists(root)) return;
            foreach (string file in Directory.GetFiles(root))
            {
                try { File.SetAttributes(file, FileAttributes.Normal); File.Delete(file); } catch { }
            }
            foreach (string dir in Directory.GetDirectories(root))
            {
                string name = Path.GetFileName(dir);
                if (keepTopLevelNames != null && keepTopLevelNames.Contains(name)) continue;
                try { Directory.Delete(dir, true); } catch { }
            }
        }

        public static string Sha256File(string path)
        {
            using (SHA256 sha = SHA256.Create())
            using (FileStream fs = File.OpenRead(path))
            {
                byte[] hash = sha.ComputeHash(fs);
                StringBuilder sb = new StringBuilder(hash.Length * 2);
                for (int i = 0; i < hash.Length; i++) sb.Append(hash[i].ToString("x2", CultureInfo.InvariantCulture));
                return sb.ToString();
            }
        }

        public static string RandomHex(int bytes)
        {
            byte[] data = new byte[bytes];
            using (RNGCryptoServiceProvider rng = new RNGCryptoServiceProvider()) rng.GetBytes(data);
            StringBuilder sb = new StringBuilder(bytes * 2);
            for (int i = 0; i < data.Length; i++) sb.Append(data[i].ToString("x2", CultureInfo.InvariantCulture));
            return sb.ToString();
        }
    }

    public enum RpcFailureKind
    {
        None,
        Unreachable,
        Unauthorized,
        RpcError,
        ProtocolError
    }

    public sealed class RpcVersionResult
    {
        public RpcFailureKind Kind;
        public string Version;
        public string ErrorMessage;
        public bool Reachable { get { return Kind != RpcFailureKind.Unreachable; } }
        public bool Authenticated { get { return Kind == RpcFailureKind.None; } }
    }

    public sealed class RpcException : Exception
    {
        public RpcFailureKind Kind { get; private set; }
        public int RpcCode { get; private set; }
        public RpcException(RpcFailureKind kind, string message, int rpcCode) : base(message)
        {
            Kind = kind;
            RpcCode = rpcCode;
        }
    }

    public sealed class Aria2RpcClient
    {
        private readonly int port;
        private readonly string secret;

        public Aria2RpcClient(int port, string secret)
        {
            if (port < 1 || port > 65535) throw new ArgumentOutOfRangeException("port");
            this.port = port;
            this.secret = secret ?? string.Empty;
        }

        public object Call(string method, object[] parameters, int timeoutMs)
        {
            return CallOnPort(port, secret, method, parameters, timeoutMs);
        }

        public static object CallOnPort(int port, string secret, string method, object[] parameters, int timeoutMs)
        {
            string endpoint = "http://127.0.0.1:" + port.ToString(CultureInfo.InvariantCulture) + "/jsonrpc";
            Dictionary<string, object> request = new Dictionary<string, object>();
            request["jsonrpc"] = "2.0";
            request["id"] = "fastdownload-native-" + Guid.NewGuid().ToString("N");
            request["method"] = method;
            List<object> p = new List<object>();
            p.Add("token:" + (secret ?? string.Empty));
            if (parameters != null) p.AddRange(parameters);
            request["params"] = p.ToArray();
            byte[] bytes = Encoding.UTF8.GetBytes(JsonUtil.Serialize(request));

            HttpWebRequest http = (HttpWebRequest)WebRequest.Create(endpoint);
            http.Method = "POST";
            http.Proxy = null;
            http.AllowAutoRedirect = false;
            http.Timeout = timeoutMs;
            http.ReadWriteTimeout = timeoutMs;
            http.ContentType = "text/plain;charset=UTF-8";
            http.ContentLength = bytes.Length;
            http.KeepAlive = false;
            try
            {
                using (Stream stream = http.GetRequestStream()) stream.Write(bytes, 0, bytes.Length);
                using (WebResponse response = http.GetResponse())
                using (StreamReader reader = new StreamReader(response.GetResponseStream(), Encoding.UTF8))
                {
                    return ParseRpcResponse(reader.ReadToEnd());
                }
            }
            catch (WebException ex)
            {
                if (ex.Response != null)
                {
                    try
                    {
                        using (StreamReader reader = new StreamReader(ex.Response.GetResponseStream(), Encoding.UTF8))
                        {
                            return ParseRpcResponse(reader.ReadToEnd());
                        }
                    }
                    catch (RpcException) { throw; }
                    catch { throw new RpcException(RpcFailureKind.Unreachable, "rpc request failed", 0); }
                }
                throw new RpcException(RpcFailureKind.Unreachable, "rpc endpoint is not reachable", 0);
            }
            catch (IOException) { throw new RpcException(RpcFailureKind.Unreachable, "rpc endpoint is not reachable", 0); }
        }

        private static object ParseRpcResponse(string body)
        {
            Dictionary<string, object> doc;
            try { doc = JsonUtil.DeserializeObject(body); }
            catch { throw new RpcException(RpcFailureKind.ProtocolError, "invalid rpc response", 0); }
            object errorObj;
            if (doc.TryGetValue("error", out errorObj) && errorObj != null)
            {
                Dictionary<string, object> err = errorObj as Dictionary<string, object>;
                string message = err != null ? JsonUtil.GetString(err, "message", "rpc error") : "rpc error";
                int code = 0;
                if (err != null)
                {
                    object c;
                    if (err.TryGetValue("code", out c) && c != null) int.TryParse(Convert.ToString(c, CultureInfo.InvariantCulture), out code);
                }
                bool auth = code == 1 && Regex.IsMatch(message ?? string.Empty, "unauthor|forbidden|secret|token|auth", RegexOptions.IgnoreCase);
                throw new RpcException(auth ? RpcFailureKind.Unauthorized : RpcFailureKind.RpcError, message, code);
            }
            object result;
            if (doc.TryGetValue("result", out result)) return result;
            throw new RpcException(RpcFailureKind.ProtocolError, "rpc response has no result", 0);
        }

        public static RpcVersionResult TryGetVersion(int port, string secret, int timeoutMs)
        {
            RpcVersionResult result = new RpcVersionResult();
            if (string.IsNullOrEmpty(secret))
            {
                result.Kind = RpcFailureKind.Unauthorized;
                result.ErrorMessage = "secret missing";
                return result;
            }
            try
            {
                object raw = CallOnPort(port, secret, "aria2.getVersion", new object[0], timeoutMs);
                Dictionary<string, object> obj = raw as Dictionary<string, object>;
                result.Version = obj != null ? JsonUtil.GetString(obj, "version", string.Empty) : string.Empty;
                result.Kind = RpcFailureKind.None;
                return result;
            }
            catch (RpcException ex)
            {
                result.Kind = ex.Kind;
                result.ErrorMessage = ex.Message;
                return result;
            }
            catch
            {
                result.Kind = RpcFailureKind.Unreachable;
                result.ErrorMessage = "rpc endpoint is not reachable";
                return result;
            }
        }
    }

    public static class VersionUtil
    {
        public static Version ParseLoose(string text)
        {
            if (string.IsNullOrEmpty(text)) return new Version(0, 0, 0, 0);
            Match m = Regex.Match(text, @"(\d+)(?:\.(\d+))?(?:\.(\d+))?(?:\.(\d+))?");
            if (!m.Success) return new Version(0, 0, 0, 0);
            int major = int.Parse(m.Groups[1].Value, CultureInfo.InvariantCulture);
            int minor = m.Groups[2].Success ? int.Parse(m.Groups[2].Value, CultureInfo.InvariantCulture) : 0;
            int build = m.Groups[3].Success ? int.Parse(m.Groups[3].Value, CultureInfo.InvariantCulture) : 0;
            int rev = m.Groups[4].Success ? int.Parse(m.Groups[4].Value, CultureInfo.InvariantCulture) : 0;
            return new Version(major, minor, build, rev);
        }

        public static bool AtLeast(string actual, string minimum)
        {
            return ParseLoose(actual).CompareTo(ParseLoose(minimum)) >= 0;
        }
    }

    public sealed class EngineStartResult
    {
        public bool Ok;
        public string ErrorCode;
        public string ErrorMessage;
        public string EngineVersion;
        public string AppVersion;
        public string RpcUrl;
        public string RpcSecret;
        public bool AlreadyRunning;
    }

    public sealed class EngineStatus
    {
        public bool Installed;
        public bool EngineRunning;
        public bool Connected;
        public bool AuthFailed;
        public bool Compatible;
        public bool NeedsRepair;
        public bool SecretPresent;
        public string EngineVersion;
        public string MinEngineVersion;
        public string AppVersion;
        public string RpcPort;
    }

    public sealed class BackupState
    {
        public bool Existed;
        public string PreviousVersion;
        public bool EngineWasRunning;
        public bool LegacyTaskExisted;
        public bool NativeHostKeyExisted;
        public string NativeHostRegistryValue;
        public bool StartupValueExisted;
        public string StartupRegistryValue;
        public bool Finalized;
        public bool RolledBack;
        public string Root;
        public string SnapshotRoot;
    }

    public partial class EngineService
    {
        private readonly bool isolatedTest;
        private int isolatedPortOverride;

        public string Root { get; private set; }
        public string BinDir { get { return Path.Combine(Root, "bin"); } }
        public string Aria2Path { get { return Path.Combine(BinDir, "aria2c.exe"); } }
        public string ConfigDir { get { return Path.Combine(Root, "config"); } }
        public string ConfigPath { get { return Path.Combine(ConfigDir, "aria2.conf"); } }
        public string TemplatePath { get { return Path.Combine(ConfigDir, "aria2.conf.template"); } }
        public string SecretPath { get { return Path.Combine(ConfigDir, "secret.txt"); } }
        public string DataDir { get { return Path.Combine(Root, "data"); } }
        public string SessionPath { get { return Path.Combine(DataDir, "session.txt"); } }
        public string NativeHostDir { get { return Path.Combine(Root, "native-host"); } }
        public string NativeHostExePath { get { return Path.Combine(Root, "FastDownload.NativeHost.exe"); } }
        public string NativeHostManifestPath { get { return Path.Combine(NativeHostDir, AppConstants.NativeHostName + ".json"); } }
        public string ManagerPath { get { return Path.Combine(Root, "FastDownload.Manager.exe"); } }
        public string LegacyTaskPath { get { return Path.Combine(Root, "scripts", "Start-FastDownload.ps1"); } }
        public bool IsolatedTest { get { return isolatedTest; } }

        public EngineService(string root, bool isolatedTest)
        {
            Root = FsUtil.NormalizeRoot(root);
            this.isolatedTest = isolatedTest;
        }

        public void SetIsolatedPort(int port)
        {
            if (!isolatedTest) throw new InvalidOperationException("port override is only accepted in isolated test mode");
            if (port < 1024 || port > 65535) throw new ArgumentOutOfRangeException("port");
            isolatedPortOverride = port;
        }

        public string ReadSecret()
        {
            if (File.Exists(SecretPath))
            {
                string s = File.ReadAllText(SecretPath, Encoding.UTF8).Trim();
                if (s.Length > 0 && !Regex.IsMatch(s, @"[\r\n]")) return s;
            }
            if (File.Exists(ConfigPath))
            {
                string text = File.ReadAllText(ConfigPath, Encoding.UTF8);
                Match m = Regex.Match(text, @"(?m)^\s*rpc-secret\s*=\s*(.+?)\s*$");
                if (m.Success)
                {
                    string s = m.Groups[1].Value.Trim();
                    if (s.Length > 0 && !Regex.IsMatch(s, @"[\r\n]")) return s;
                }
            }
            return null;
        }

        public int ReadRpcPort()
        {
            if (isolatedTest && isolatedPortOverride > 0) return isolatedPortOverride;
            if (File.Exists(ConfigPath))
            {
                string text = File.ReadAllText(ConfigPath, Encoding.UTF8);
                Match m = Regex.Match(text, @"(?m)^\s*rpc-listen-port\s*=\s*(\d+)\s*$");
                int p;
                if (m.Success && int.TryParse(m.Groups[1].Value, NumberStyles.Integer, CultureInfo.InvariantCulture, out p) && p >= 1 && p <= 65535) return p;
            }
            return AppConstants.DefaultRpcPort;
        }

        public string RpcUrl
        {
            get { return "http://127.0.0.1:" + ReadRpcPort().ToString(CultureInfo.InvariantCulture) + "/jsonrpc"; }
        }

        public string DefaultDownloadDir
        {
            get
            {
                if (isolatedTest) return Path.Combine(Root, "test-downloads");
                return Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), "Downloads");
            }
        }

        public string ReadConfigDownloadDir()
        {
            if (File.Exists(ConfigPath))
            {
                string text = File.ReadAllText(ConfigPath, Encoding.UTF8);
                Match m = Regex.Match(text, @"(?m)^\s*dir\s*=\s*(.+?)\s*$");
                if (m.Success && m.Groups[1].Value.Trim().Length > 0) return m.Groups[1].Value.Trim();
            }
            return DefaultDownloadDir;
        }

        public bool HasValidAria2Binary(out string actualHash)
        {
            actualHash = null;
            if (!File.Exists(Aria2Path)) return false;
            actualHash = FsUtil.Sha256File(Aria2Path);
            return string.Equals(actualHash, AppConstants.Aria2ExpectedSha256, StringComparison.OrdinalIgnoreCase);
        }

        public string EnsureConfig()
        {
            FsUtil.ValidateInstallRoot(Root);
            FsUtil.EnsureDirectory(ConfigDir);
            FsUtil.EnsureDirectory(DataDir);
            FsUtil.ProtectDirectory(ConfigDir, false);
            FsUtil.ProtectDirectory(DataDir, false);
            if (!File.Exists(SessionPath)) File.WriteAllText(SessionPath, string.Empty, new UTF8Encoding(false));

            string secret = ReadSecret();
            if (string.IsNullOrEmpty(secret))
            {
                secret = FsUtil.RandomHex(32);
                FsUtil.WriteUtf8NoBom(SecretPath, secret);
            }
            secret = secret.Trim();

            if (!File.Exists(ConfigPath))
            {
                if (!File.Exists(TemplatePath)) throw new InvalidOperationException("CONFIG_TEMPLATE_MISSING");
                string template = File.ReadAllText(TemplatePath, Encoding.UTF8);
                string downloadDir = DefaultDownloadDir;
                if (!isolatedTest) FsUtil.EnsureDirectory(downloadDir);
                else FsUtil.EnsureDirectory(downloadDir);
                int port = isolatedTest && isolatedPortOverride > 0 ? isolatedPortOverride : AppConstants.DefaultRpcPort;
                string config = template.Replace("__RPC_SECRET__", secret).Replace("__DOWNLOAD_DIR__", downloadDir).Replace("__SESSION_FILE__", SessionPath).Replace("__RPC_PORT__", port.ToString(CultureInfo.InvariantCulture));
                if (config.IndexOf("__RPC_SECRET__", StringComparison.Ordinal) >= 0) throw new InvalidOperationException("CONFIG_TEMPLATE_INVALID");
                FsUtil.WriteUtf8NoBom(ConfigPath, config);
            }
            else
            {
                string config = File.ReadAllText(ConfigPath, Encoding.UTF8);
                string original = config;
                config = Regex.Replace(config, @"(?im)^\s*rpc-listen-all\s*=\s*true\s*$", "rpc-listen-all=false");
                config = Regex.Replace(config, @"(?im)^\s*rpc-allow-origin-all\s*=\s*true\s*$", "rpc-allow-origin-all=false");
                if (!Regex.IsMatch(config, @"(?im)^\s*rpc-listen-all\s*=")) config = config.TrimEnd() + Environment.NewLine + "rpc-listen-all=false" + Environment.NewLine;
                if (Regex.IsMatch(config, @"(?m)^\s*rpc-secret\s*="))
                    config = Regex.Replace(config, @"(?m)^\s*rpc-secret\s*=.*$", "rpc-secret=" + secret);
                else
                    config = config.TrimEnd() + Environment.NewLine + "rpc-secret=" + secret + Environment.NewLine;
                if (isolatedTest && isolatedPortOverride > 0)
                {
                    if (Regex.IsMatch(config, @"(?m)^\s*rpc-listen-port\s*=")) config = Regex.Replace(config, @"(?m)^\s*rpc-listen-port\s*=.*$", "rpc-listen-port=" + isolatedPortOverride.ToString(CultureInfo.InvariantCulture));
                    else config = config.TrimEnd() + Environment.NewLine + "rpc-listen-port=" + isolatedPortOverride.ToString(CultureInfo.InvariantCulture) + Environment.NewLine;
                }
                if (!Regex.IsMatch(config, @"(?m)^\s*save-session\s*=")) config = config.TrimEnd() + Environment.NewLine + "save-session=" + SessionPath + Environment.NewLine + "save-session-interval=30" + Environment.NewLine;
                if (!Regex.IsMatch(config, @"(?m)^\s*input-file\s*=")) config = config.TrimEnd() + Environment.NewLine + "input-file=" + SessionPath + Environment.NewLine;
                if (!string.Equals(original, config, StringComparison.Ordinal)) FsUtil.WriteUtf8NoBom(ConfigPath, config);
            }

            FsUtil.ProtectFile(SecretPath);
            FsUtil.ProtectFile(ConfigPath);
            FsUtil.ProtectFile(SessionPath);
            return secret;
        }

        public EngineStatus GetStatus()
        {
            EngineStatus s = new EngineStatus();
            s.AppVersion = AppConstants.AppVersion;
            s.MinEngineVersion = AppConstants.Aria2MinVersion;
            s.Installed = File.Exists(Aria2Path) && (File.Exists(ConfigPath) || File.Exists(TemplatePath));
            s.NeedsRepair = s.Installed && (!File.Exists(ConfigPath) || !File.Exists(SecretPath) || !File.Exists(ManagerPath));
            s.RpcPort = ReadRpcPort().ToString(CultureInfo.InvariantCulture);
            string secret = ReadSecret();
            s.SecretPresent = !string.IsNullOrEmpty(secret);
            if (string.IsNullOrEmpty(secret))
            {
                s.EngineRunning = false;
                s.Connected = false;
                s.Compatible = true;
                return s;
            }
            RpcVersionResult r = Aria2RpcClient.TryGetVersion(ReadRpcPort(), secret, 1800);
            s.EngineRunning = r.Reachable;
            s.Connected = r.Authenticated && r.Reachable;
            s.AuthFailed = r.Kind == RpcFailureKind.Unauthorized;
            s.EngineVersion = r.Version ?? string.Empty;
            s.Compatible = !r.Authenticated || VersionUtil.AtLeast(s.EngineVersion, AppConstants.Aria2MinVersion);
            s.NeedsRepair = s.Installed && (!s.SecretPresent || s.AuthFailed || !File.Exists(ConfigPath) || !File.Exists(ManagerPath));
            return s;
        }

        public EngineStartResult StartOrReuse(int waitMs)
        {
            EngineStartResult result = new EngineStartResult();
            result.AppVersion = AppConstants.AppVersion;
            if (!File.Exists(Aria2Path))
            {
                result.ErrorCode = "ENGINE_NOT_INSTALLED";
                result.ErrorMessage = "aria2 engine is not installed";
                return result;
            }
            string secret;
            try { secret = ReadSecret(); }
            catch { secret = null; }
            if (string.IsNullOrEmpty(secret))
            {
                result.ErrorCode = "SECRET_MISSING";
                result.ErrorMessage = "local RPC secret is missing";
                return result;
            }
            int port = ReadRpcPort();
            RpcVersionResult existing = Aria2RpcClient.TryGetVersion(port, secret, 1500);
            if (existing.Authenticated)
            {
                if (!VersionUtil.AtLeast(existing.Version, AppConstants.Aria2MinVersion))
                {
                    result.ErrorCode = "ENGINE_OUTDATED";
                    result.ErrorMessage = "local aria2 engine is older than " + AppConstants.Aria2MinVersion;
                    result.EngineVersion = existing.Version;
                    return result;
                }
                if (!EnsureProxyWatcher(4000))
                {
                    result.ErrorCode = "PROXY_WATCHER_FAILED";
                    result.ErrorMessage = "local proxy policy watcher could not be started";
                    return result;
                }
                result.Ok = true;
                result.EngineVersion = existing.Version;
                result.RpcUrl = RpcUrl;
                result.RpcSecret = secret;
                result.AlreadyRunning = true;
                return result;
            }
            if (existing.Kind == RpcFailureKind.Unauthorized)
            {
                result.ErrorCode = "RPC_AUTH_MISMATCH";
                result.ErrorMessage = "an aria2 RPC service is using a different secret";
                return result;
            }
            if (existing.Kind == RpcFailureKind.RpcError || existing.Kind == RpcFailureKind.ProtocolError)
            {
                result.ErrorCode = "RPC_PORT_CONFLICT";
                result.ErrorMessage = "local RPC port is occupied by another service";
                return result;
            }
            string actualHash;
            if (!HasValidAria2Binary(out actualHash))
            {
                result.ErrorCode = "ENGINE_BINARY_INVALID";
                result.ErrorMessage = "aria2 binary is missing or does not match the verified build";
                return result;
            }
            ProxyDecision proxyDecision = null;
            try
            {
                if (isolatedTest && !File.Exists(ProxyConfigPath))
                {
                    ProxyConfigData directCfg = new ProxyConfigData();
                    directCfg.Mode = "direct";
                    int ignoredInterval;
                    proxyDecision = EvaluateProxyTarget(directCfg, false, out ignoredInterval);
                }
                else
                {
                    ProxyConfigData proxyCfg = ReadProxyConfig();
                    int ignoredInterval;
                    proxyDecision = EvaluateProxyTarget(proxyCfg, true, out ignoredInterval);
                    if (proxyDecision.WaitingForProxy)
                    {
                        result.ErrorCode = "PROXY_UNAVAILABLE";
                        result.ErrorMessage = "proxy mode requires a healthy local proxy";
                        return result;
                    }
                }
            }
            catch (Exception ex)
            {
                result.ErrorCode = "PROXY_CONFIG_INVALID";
                result.ErrorMessage = ex.Message;
                return result;
            }
            try
            {
                ProcessStartInfo psi = new ProcessStartInfo();
                psi.FileName = Aria2Path;
                string proxyArgs = proxyDecision.UseProxy
                    ? "--http-proxy=\"" + proxyDecision.HttpProxy + "\" --https-proxy=\"" + proxyDecision.HttpsProxy + "\""
                    : "--http-proxy= --https-proxy=";
                psi.Arguments = "--conf-path=\"" + ConfigPath + "\" " + proxyArgs;
                psi.WorkingDirectory = Root;
                psi.UseShellExecute = false;
                psi.CreateNoWindow = true;
                psi.WindowStyle = ProcessWindowStyle.Hidden;
                if (!proxyDecision.UseProxy)
                {
                    foreach (string name in new string[] { "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy" })
                    {
                        try { psi.EnvironmentVariables.Remove(name); } catch { }
                    }
                }
                Process.Start(psi);
            }
            catch
            {
                result.ErrorCode = "ENGINE_START_FAILED";
                result.ErrorMessage = "could not start local aria2 engine";
                return result;
            }
            Stopwatch sw = Stopwatch.StartNew();
            int limit = Math.Max(3000, waitMs);
            RpcVersionResult last = null;
            while (sw.ElapsedMilliseconds < limit)
            {
                System.Threading.Thread.Sleep(250);
                last = Aria2RpcClient.TryGetVersion(port, secret, 1200);
                if (last.Authenticated)
                {
                    if (!VersionUtil.AtLeast(last.Version, AppConstants.Aria2MinVersion))
                    {
                        result.ErrorCode = "ENGINE_OUTDATED";
                        result.ErrorMessage = "local aria2 engine is older than " + AppConstants.Aria2MinVersion;
                        result.EngineVersion = last.Version;
                        return result;
                    }
                    if (!VerifyEffectiveProxy(port, secret, proxyDecision))
                    {
                        try { StopManagedEngine(); } catch { }
                        result.ErrorCode = "PROXY_START_MISMATCH";
                        result.ErrorMessage = "aria2 effective proxy did not match the requested proxy policy";
                        return result;
                    }
                    if (!EnsureProxyWatcher(4000))
                    {
                        try { StopManagedEngine(); } catch { }
                        result.ErrorCode = "PROXY_WATCHER_FAILED";
                        result.ErrorMessage = "local proxy policy watcher could not be started";
                        return result;
                    }
                    result.Ok = true;
                    result.EngineVersion = last.Version;
                    result.RpcUrl = RpcUrl;
                    result.RpcSecret = secret;
                    result.AlreadyRunning = false;
                    return result;
                }
            }
            result.ErrorCode = "ENGINE_START_FAILED";
            result.ErrorMessage = "local aria2 engine did not become ready in time";
            return result;
        }

        public bool StopManagedEngine()
        {
            StopProxyWatcher();
            bool wasRunning = false;
            string secret = null;
            try { secret = ReadSecret(); } catch { }
            int port = ReadRpcPort();
            if (!string.IsNullOrEmpty(secret))
            {
                try
                {
                    RpcVersionResult v = Aria2RpcClient.TryGetVersion(port, secret, 1500);
                    if (v.Authenticated)
                    {
                        wasRunning = true;
                        try { Aria2RpcClient.CallOnPort(port, secret, "aria2.saveSession", new object[0], 2500); } catch { }
                        try { Aria2RpcClient.CallOnPort(port, secret, "aria2.shutdown", new object[0], 2500); } catch { }
                        Stopwatch sw = Stopwatch.StartNew();
                        while (sw.ElapsedMilliseconds < 5000)
                        {
                            System.Threading.Thread.Sleep(200);
                            RpcVersionResult after = Aria2RpcClient.TryGetVersion(port, secret, 600);
                            if (!after.Reachable) break;
                        }
                    }
                }
                catch { }
            }
            // Only terminate aria2 processes whose executable is inside THIS install root.
            try
            {
                string expectedExe = Path.GetFullPath(Aria2Path);
                foreach (Process p in Process.GetProcessesByName("aria2c"))
                {
                    try
                    {
                        string exe = p.MainModule.FileName;
                        if (!string.Equals(Path.GetFullPath(exe), expectedExe, StringComparison.OrdinalIgnoreCase)) continue;
                        wasRunning = true;
                        try { if (!p.HasExited) { p.Kill(); p.WaitForExit(3000); } } catch { }
                    }
                    catch { }
                    finally { try { p.Dispose(); } catch { } }
                }
            }
            catch { }
            return wasRunning;
        }

        public void RegisterNativeHost()
        {
            if (!File.Exists(NativeHostExePath)) throw new InvalidOperationException("NATIVE_HOST_MISSING");
            FsUtil.EnsureDirectory(NativeHostDir);
            Dictionary<string, object> manifest = new Dictionary<string, object>();
            manifest["name"] = AppConstants.NativeHostName;
            manifest["description"] = "FastDownload local engine bridge";
            manifest["path"] = NativeHostExePath;
            manifest["type"] = "stdio";
            manifest["allowed_origins"] = new string[] { AppConstants.OfficialOrigin };
            FsUtil.WriteUtf8NoBom(NativeHostManifestPath, JsonUtil.Serialize(manifest) + Environment.NewLine);
            FsUtil.ProtectDirectory(NativeHostDir, false);
            FsUtil.ProtectFile(NativeHostManifestPath);
            if (isolatedTest)
            {
                string stateDir = Path.Combine(Root, ".test-state");
                FsUtil.EnsureDirectory(stateDir);
                Dictionary<string, object> state = new Dictionary<string, object>();
                state["registryKey"] = AppConstants.EdgeNativeHostsRegistryRoot + AppConstants.NativeHostName;
                state["manifestPath"] = NativeHostManifestPath;
                state["allowedOrigins"] = new string[] { AppConstants.OfficialOrigin };
                FsUtil.WriteUtf8NoBom(Path.Combine(stateDir, "native-host-registration.json"), JsonUtil.Serialize(state));
                return;
            }
            using (RegistryKey key = Registry.CurrentUser.CreateSubKey(AppConstants.EdgeNativeHostsRegistryRoot + AppConstants.NativeHostName))
            {
                if (key == null) throw new InvalidOperationException("NATIVE_HOST_REGISTRY_FAILED");
                key.SetValue(string.Empty, NativeHostManifestPath, RegistryValueKind.String);
            }
        }

        public void UnregisterNativeHost()
        {
            if (isolatedTest)
            {
                string state = Path.Combine(Root, ".test-state", "native-host-registration.json");
                if (File.Exists(state)) File.Delete(state);
                return;
            }
            string keyPath = AppConstants.EdgeNativeHostsRegistryRoot + AppConstants.NativeHostName;
            using (RegistryKey key = Registry.CurrentUser.OpenSubKey(keyPath, true))
            {
                if (key == null) return;
                string current = Convert.ToString(key.GetValue(string.Empty, string.Empty, RegistryValueOptions.DoNotExpandEnvironmentNames), CultureInfo.InvariantCulture);
                if (!string.IsNullOrEmpty(current) && !FsUtil.IsSubPath(current, Root)) return;
                key.DeleteValue(string.Empty, false);
            }
            Registry.CurrentUser.DeleteSubKey(keyPath, false);
        }

        public string ReadNativeHostRegistryValue()
        {
            if (isolatedTest) return null;
            using (RegistryKey key = Registry.CurrentUser.OpenSubKey(AppConstants.EdgeNativeHostsRegistryRoot + AppConstants.NativeHostName, false))
            {
                if (key == null) return null;
                return key.GetValue(string.Empty, null, RegistryValueOptions.DoNotExpandEnvironmentNames) as string;
            }
        }

        public void RestoreNativeHostRegistryValue(string value)
        {
            if (isolatedTest) return;
            string keyPath = AppConstants.EdgeNativeHostsRegistryRoot + AppConstants.NativeHostName;
            if (string.IsNullOrEmpty(value))
            {
                try { Registry.CurrentUser.DeleteSubKeyTree(keyPath, false); } catch { }
                return;
            }
            using (RegistryKey key = Registry.CurrentUser.CreateSubKey(keyPath))
            {
                if (key != null) key.SetValue(string.Empty, value, RegistryValueKind.String);
            }
        }

        public void RegisterStartup(bool enabled)
        {
            if (isolatedTest)
            {
                string stateDir = Path.Combine(Root, ".test-state");
                FsUtil.EnsureDirectory(stateDir);
                string statePath = Path.Combine(stateDir, "startup.json");
                string desiredValue = enabled ? StartupCommand() : null;
                int writes = 0;
                if (File.Exists(statePath))
                {
                    try
                    {
                        Dictionary<string, object> existing = JsonUtil.DeserializeObject(File.ReadAllText(statePath, Encoding.UTF8));
                        bool existingEnabled = JsonUtil.GetBool(existing, "enabled", false);
                        string existingValue = JsonUtil.GetString(existing, "value", null);
                        object rawWrites;
                        if (existing.TryGetValue("writes", out rawWrites) && rawWrites != null)
                        {
                            int.TryParse(Convert.ToString(rawWrites, CultureInfo.InvariantCulture), out writes);
                        }
                        if (existingEnabled == enabled && string.Equals(existingValue, desiredValue, StringComparison.Ordinal)) return;
                    }
                    catch { }
                }
                Dictionary<string, object> state = new Dictionary<string, object>();
                state["enabled"] = enabled;
                state["value"] = desiredValue;
                state["writes"] = writes + 1;
                FsUtil.WriteUtf8NoBom(statePath, JsonUtil.Serialize(state));
                return;
            }
            string current = ReadStartupRegistryValue();
            if (enabled)
            {
                if (string.Equals(current, StartupCommand(), StringComparison.Ordinal)) return;
            }
            else if (string.IsNullOrEmpty(current))
            {
                return;
            }
            using (RegistryKey key = Registry.CurrentUser.CreateSubKey(AppConstants.RunRegistryPath))
            {
                if (key == null) throw new InvalidOperationException("STARTUP_REGISTRY_FAILED");
                if (enabled) key.SetValue(AppConstants.RunValueName, StartupCommand(), RegistryValueKind.String);
                else key.DeleteValue(AppConstants.RunValueName, false);
            }
        }

        public string StartupCommand()
        {
            return "\"" + ManagerPath + "\" --autostart";
        }

        public string ReadStartupRegistryValue()
        {
            if (isolatedTest) return null;
            using (RegistryKey key = Registry.CurrentUser.OpenSubKey(AppConstants.RunRegistryPath, false))
            {
                if (key == null) return null;
                return key.GetValue(AppConstants.RunValueName, null, RegistryValueOptions.DoNotExpandEnvironmentNames) as string;
            }
        }

        public void RestoreStartupRegistryValue(string value)
        {
            if (isolatedTest) return;
            using (RegistryKey key = Registry.CurrentUser.CreateSubKey(AppConstants.RunRegistryPath))
            {
                if (key == null) return;
                if (string.IsNullOrEmpty(value)) key.DeleteValue(AppConstants.RunValueName, false);
                else key.SetValue(AppConstants.RunValueName, value, RegistryValueKind.String);
            }
        }

        public string QueryLegacyTaskXml()
        {
            if (isolatedTest) return null;
            return RunSchtasks("/Query /TN \"" + AppConstants.LegacyTaskName + "\" /XML", null);
        }

        public bool RemoveLegacyScheduledTaskIfPresent()
        {
            if (isolatedTest) return false;
            string xml = QueryLegacyTaskXml();
            if (string.IsNullOrEmpty(xml)) return false;
            RunSchtasks("/Delete /TN \"" + AppConstants.LegacyTaskName + "\" /F", null);
            return true;
        }

        public void RestoreLegacyTask(string xmlPath)
        {
            if (isolatedTest || string.IsNullOrEmpty(xmlPath) || !File.Exists(xmlPath)) return;
            RunSchtasks("/Create /TN \"" + AppConstants.LegacyTaskName + "\" /XML \"" + xmlPath + "\" /F", null);
        }

        private static string RunSchtasks(string arguments, string workingDirectory)
        {
            try
            {
                ProcessStartInfo psi = new ProcessStartInfo();
                psi.FileName = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.System), "schtasks.exe");
                psi.Arguments = arguments;
                psi.UseShellExecute = false;
                psi.CreateNoWindow = true;
                psi.RedirectStandardOutput = true;
                psi.RedirectStandardError = true;
                psi.StandardOutputEncoding = Encoding.UTF8;
                if (!string.IsNullOrEmpty(workingDirectory)) psi.WorkingDirectory = workingDirectory;
                using (Process p = Process.Start(psi))
                {
                    string output = p.StandardOutput.ReadToEnd();
                    p.WaitForExit(8000);
                    return p.ExitCode == 0 ? output : null;
                }
            }
            catch { return null; }
        }

        public string ReadInstalledVersion()
        {
            try
            {
                string manifest = Path.Combine(Root, "install-manifest.json");
                if (File.Exists(manifest))
                {
                    Dictionary<string, object> d = JsonUtil.DeserializeObject(File.ReadAllText(manifest, Encoding.UTF8));
                    string v = JsonUtil.GetString(d, "version", null);
                    if (!string.IsNullOrEmpty(v)) return v;
                }
                string versionFile = Path.Combine(Root, "VERSION");
                if (File.Exists(versionFile)) return File.ReadAllText(versionFile, Encoding.UTF8).Trim();
            }
            catch { }
            return null;
        }

        public string ExternalBackupBase
        {
            get
            {
                if (isolatedTest) return Path.Combine(Path.GetDirectoryName(Root), ".fastdownload-test-backups");
                return Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "FastDownload-SetupBackups");
            }
        }

        public string RootHash
        {
            get
            {
                using (SHA256 sha = SHA256.Create())
                {
                    return BitConverter.ToString(sha.ComputeHash(Encoding.UTF8.GetBytes(Root.ToLowerInvariant()))).Replace("-", string.Empty).Substring(0, 12);
                }
            }
        }

        public string ResolveBackupBase(string backupBase)
        {
            return string.IsNullOrWhiteSpace(backupBase) ? ExternalBackupBase : Path.GetFullPath(backupBase);
        }

        public string BackupDirForBase(string backupBase)
        {
            string resolvedBase = ResolveBackupBase(backupBase);
            return Path.Combine(resolvedBase, "root-" + RootHash);
        }

        public string PrepareForInstall(string backupBase, out string backupDir)
        {
            FsUtil.ValidateInstallRoot(Root);
            string resolvedBase = ResolveBackupBase(backupBase);
            backupDir = BackupDirForBase(resolvedBase);
            if (Directory.Exists(backupDir))
            {
                try { Directory.Delete(backupDir, true); } catch { }
            }
            FsUtil.EnsureDirectory(resolvedBase);
            FsUtil.EnsureDirectory(backupDir);
            FsUtil.ProtectDirectory(resolvedBase, false);
            FsUtil.ProtectDirectory(backupDir, false);
            BackupState state = new BackupState();
            state.Root = Root;
            state.Existed = Directory.Exists(Root);
            state.PreviousVersion = state.Existed ? ReadInstalledVersion() : null;
            state.EngineWasRunning = false;
            state.NativeHostKeyExisted = false;
            state.NativeHostRegistryValue = isolatedTest ? null : ReadNativeHostRegistryValue();
            state.NativeHostKeyExisted = !string.IsNullOrEmpty(state.NativeHostRegistryValue);
            state.StartupRegistryValue = isolatedTest ? null : ReadStartupRegistryValue();
            state.StartupValueExisted = !string.IsNullOrEmpty(state.StartupRegistryValue);
            string legacyXml = null;
            if (!isolatedTest)
            {
                legacyXml = QueryLegacyTaskXml();
                state.LegacyTaskExisted = !string.IsNullOrEmpty(legacyXml);
                if (state.LegacyTaskExisted)
                {
                    string xmlPath = Path.Combine(backupDir, "legacy-task.xml");
                    File.WriteAllText(xmlPath, legacyXml, new UTF8Encoding(false));
                    FsUtil.ProtectFile(xmlPath);
                }
            }
            if (state.Existed)
            {
                EngineStatus status = GetStatus();
                state.EngineWasRunning = status.EngineRunning;
                StopManagedEngine();
                state.SnapshotRoot = Path.Combine(backupDir, "snapshot");
                HashSet<string> excluded = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
                excluded.Add("backups");
                excluded.Add(".test-state");
                FsUtil.CopyDirectory(Root, state.SnapshotRoot, excluded);
                FsUtil.ProtectTree(state.SnapshotRoot);
            }
            WriteBackupState(backupDir, state);
            return backupDir;
        }

        private static string StatePath(string backupDir) { return Path.Combine(backupDir, "setup-state.json"); }

        public static void WriteBackupState(string backupDir, BackupState state)
        {
            FsUtil.WriteUtf8NoBom(StatePath(backupDir), JsonUtil.Serialize(state));
            FsUtil.ProtectFile(StatePath(backupDir));
        }

        public static BackupState ReadBackupState(string backupDir)
        {
            string path = StatePath(backupDir);
            if (!File.Exists(path)) return null;
            Dictionary<string, object> d = JsonUtil.DeserializeObject(File.ReadAllText(path, Encoding.UTF8));
            BackupState s = new BackupState();
            s.Existed = JsonUtil.GetBool(d, "Existed", false);
            s.PreviousVersion = JsonUtil.GetString(d, "PreviousVersion", null);
            s.EngineWasRunning = JsonUtil.GetBool(d, "EngineWasRunning", false);
            s.LegacyTaskExisted = JsonUtil.GetBool(d, "LegacyTaskExisted", false);
            s.NativeHostKeyExisted = JsonUtil.GetBool(d, "NativeHostKeyExisted", false);
            s.NativeHostRegistryValue = JsonUtil.GetString(d, "NativeHostRegistryValue", null);
            s.StartupValueExisted = JsonUtil.GetBool(d, "StartupValueExisted", false);
            s.StartupRegistryValue = JsonUtil.GetString(d, "StartupRegistryValue", null);
            s.Finalized = JsonUtil.GetBool(d, "Finalized", false);
            s.RolledBack = JsonUtil.GetBool(d, "RolledBack", false);
            s.Root = JsonUtil.GetString(d, "Root", null);
            s.SnapshotRoot = JsonUtil.GetString(d, "SnapshotRoot", null);
            return s;
        }

        public void FinalizeInstall(string backupDir, bool startupEnabled)
        {
            if (string.IsNullOrEmpty(backupDir)) throw new ArgumentException("backup directory is required");
            BackupState state = ReadBackupState(backupDir);
            if (state == null) throw new InvalidOperationException("BACKUP_STATE_MISSING");
            try
            {
                string rootFromState = FsUtil.NormalizeRoot(state.Root);
                if (!string.Equals(rootFromState, Root, StringComparison.OrdinalIgnoreCase)) throw new InvalidOperationException("BACKUP_ROOT_MISMATCH");
                EnsureConfig();
                EngineStartResult started = StartOrReuse(18000);
                if (!started.Ok) throw new InvalidOperationException(started.ErrorCode ?? "ENGINE_START_FAILED");
                TestFailureHook("after-start");
                RegisterNativeHost();
                RegisterStartup(startupEnabled);
                TestFailureHook("after-register");
                RemoveLegacyScheduledTaskIfPresent();
                WriteInstallManifest(startupEnabled, started.EngineVersion);
                TestFailureHook("after-manifest");
                state.Finalized = true;
                WriteBackupState(backupDir, state);
            }
            catch
            {
                try { RollbackInstall(backupDir); } catch { }
                throw;
            }
        }

        private static void TestFailureHook(string stage)
        {
            // Fault injection exists only in dedicated test builds (compiled with TEST_BUILD).
#if TEST_BUILD
            string fault = Environment.GetEnvironmentVariable("FASTDOWNLOAD_TEST_FAULT");
            if (!string.IsNullOrEmpty(fault) && string.Equals(fault, stage, StringComparison.OrdinalIgnoreCase)) throw new InvalidOperationException("TEST_FAULT_" + stage);
#endif
        }

        public void WriteInstallManifest(bool startupEnabled, string engineVersion)
        {
            string binaryHash = File.Exists(Aria2Path) ? FsUtil.Sha256File(Aria2Path) : null;
            Dictionary<string, object> m = new Dictionary<string, object>();
            m["product"] = AppConstants.Product;
            m["version"] = AppConstants.AppVersion;
            m["installedAt"] = DateTime.Now.ToString("o", CultureInfo.InvariantCulture);
            m["installDir"] = Root;
            m["extensionDir"] = Path.Combine(Root, "extension-1.2.1");
            m["downloadDir"] = ReadConfigDownloadDir();
            m["aria2Version"] = engineVersion ?? AppConstants.Aria2MinVersion;
            m["aria2BinarySha256"] = binaryHash;
            m["aria2Source"] = "fastdownload-patched-1.37.0+phase1244";
            m["aria2PatchSha256"] = AppConstants.PatchExpectedSha256;
            m["aria2RpcPort"] = ReadRpcPort();
            m["rpcUrl"] = RpcUrl;
            m["nativeHostName"] = AppConstants.NativeHostName;
            m["nativeHostManifest"] = NativeHostManifestPath;
            m["startupEnabled"] = startupEnabled;
            m["installer"] = "FastDownload-1.2.1-Setup-x64";
            FsUtil.WriteUtf8NoBom(Path.Combine(Root, "install-manifest.json"), JsonUtil.Serialize(m));
        }

        public void RollbackInstall(string backupDir)
        {
            if (string.IsNullOrEmpty(backupDir)) throw new ArgumentException("backup directory is required");
            BackupState state = ReadBackupState(backupDir);
            if (state == null) throw new InvalidOperationException("BACKUP_STATE_MISSING");
            if (state.RolledBack) return;
            if (state.Finalized) throw new InvalidOperationException("INSTALL_ALREADY_FINALIZED");
            string stateRoot = FsUtil.NormalizeRoot(state.Root);
            if (!string.Equals(stateRoot, Root, StringComparison.OrdinalIgnoreCase)) throw new InvalidOperationException("BACKUP_ROOT_MISMATCH");
            FsUtil.ValidateInstallRoot(Root);
            try { StopManagedEngine(); } catch { }
            if (state.Existed)
            {
                if (!string.IsNullOrEmpty(state.SnapshotRoot) && Directory.Exists(state.SnapshotRoot))
                {
                    HashSet<string> keep = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
                    keep.Add("backups");
                    FsUtil.EnsureDirectory(Root);
                    FsUtil.DeleteDirectoryChildren(Root, keep);
                    FsUtil.CopyDirectory(state.SnapshotRoot, Root, null);
                }
                // Upgrading a legacy ZIP install (1.1.x) has no previous Inno
                // uninstall entry. If finalize failed, remove the fresh Inno
                // entry created by Setup so Apps & Features does not show an
                // orphaned 1.2.x installation. A restored 1.2.x snapshot keeps
                // its own valid uninstaller and registry entry.
                if (!File.Exists(Path.Combine(Root, "unins000.exe")))
                {
                    CleanupOrphanUninstallEntries(Root);
                }
            }
            else
            {
                if (Directory.Exists(Root)) Directory.Delete(Root, true);
                CleanupOrphanUninstallEntries(Root);
            }
            if (!isolatedTest)
            {
                RestoreNativeHostRegistryValue(state.NativeHostRegistryValue);
                RestoreStartupRegistryValue(state.StartupRegistryValue);
                if (state.LegacyTaskExisted) RestoreLegacyTask(Path.Combine(backupDir, "legacy-task.xml"));
            }
            if (state.Existed && state.EngineWasRunning)
            {
                TryStartRestoredEngine();
            }
            state.RolledBack = true;
            WriteBackupState(backupDir, state);
        }

        private static void CleanupOrphanUninstallEntries(string root)
        {
            string[] appIds = new string[]
            {
                "{B7E6E3D2-6A1C-4A2E-9A5B-7C2F4D8E1A20}_is1",
                "{C8F7D4E3-7B2D-4B3F-8B6C-8D3A5E9F2B31}_is1"
            };
            string uninstallRoot = @"Software\Microsoft\Windows\CurrentVersion\Uninstall";
            foreach (string appId in appIds)
            {
                try
                {
                    string fullKey = uninstallRoot + "\\" + appId;
                    using (RegistryKey key = Registry.CurrentUser.OpenSubKey(fullKey, false))
                    {
                        if (key == null) continue;
                        string location = key.GetValue("InstallLocation", null) as string;
                        if (string.IsNullOrEmpty(location)) continue;
                        string normalized;
                        try { normalized = FsUtil.NormalizeRoot(location); } catch { continue; }
                        if (!string.Equals(normalized, FsUtil.NormalizeRoot(root), StringComparison.OrdinalIgnoreCase)) continue;
                    }
                    Registry.CurrentUser.DeleteSubKeyTree(fullKey, false);
                }
                catch { }
            }
        }

        public bool TryStartRestoredEngine()
        {
            try
            {
                if (!File.Exists(Aria2Path) || !File.Exists(ConfigPath)) return false;
                string secret = ReadSecret();
                if (string.IsNullOrEmpty(secret)) return false;
                int port = ReadRpcPort();
                RpcVersionResult before = Aria2RpcClient.TryGetVersion(port, secret, 1000);
                if (before.Authenticated) return true;
                ProcessStartInfo psi = new ProcessStartInfo();
                psi.FileName = Aria2Path;
                psi.Arguments = "--conf-path=\"" + ConfigPath + "\"";
                psi.WorkingDirectory = Root;
                psi.UseShellExecute = false;
                psi.CreateNoWindow = true;
                psi.WindowStyle = ProcessWindowStyle.Hidden;
                Process.Start(psi);
                Stopwatch sw = Stopwatch.StartNew();
                while (sw.ElapsedMilliseconds < 12000)
                {
                    System.Threading.Thread.Sleep(250);
                    RpcVersionResult r = Aria2RpcClient.TryGetVersion(port, secret, 1000);
                    if (r.Authenticated) return true;
                }
            }
            catch { }
            return false;
        }

        public EngineStatus RepairLocalService()
        {
            EnsureConfig();
            StopManagedEngine();
            EngineStartResult started = StartOrReuse(18000);
            if (!started.Ok) throw new InvalidOperationException(started.ErrorCode ?? "ENGINE_START_FAILED");
            if (!isolatedTest) RegisterNativeHost();
            return GetStatus();
        }

        public void UninstallCleanup(bool removeUserData)
        {
            FsUtil.ValidateInstallRoot(Root);
            try { StopManagedEngine(); } catch { }
            UnregisterNativeHost();
            if (!isolatedTest)
            {
                string run = ReadStartupRegistryValue();
                if (!string.IsNullOrEmpty(run) && run.IndexOf("FastDownload.Manager.exe", StringComparison.OrdinalIgnoreCase) >= 0)
                    RestoreStartupRegistryValue(null);
                RemoveLegacyScheduledTaskIfPresent();
            }
            else
            {
                string testStartup = Path.Combine(Root, ".test-state", "startup.json");
                if (File.Exists(testStartup)) File.Delete(testStartup);
            }
            if (removeUserData)
            {
                string configuredDownloadDir = DefaultDownloadDir;
                try { configuredDownloadDir = ReadConfigDownloadDir(); } catch { }
                // Remove only exact, known FastDownload state files. Never
                // recursively remove config/ or data/ because a user may have
                // selected a custom download directory inside either path.
                DeleteKnownFiles(ConfigDir, new string[] { "aria2.conf", "aria2.conf.template", "secret.txt", "proxy.json" });
                DeleteKnownFiles(DataDir, new string[] { "session.txt", "aria2.session", "runtime-state.json", "fastdownload-service.log", "fastdownload-service.log.1", "proxy-watch.pid", "proxy-watch.stdout.log", "proxy-watch.stderr.log", "aria2.pid", "aria2.stdout.log", "aria2.stderr.log", "aria2.log" });
                DeleteKnownPrefixFiles(DataDir, "runtime-state.json.tmp-");
                TryDeleteEmptyDirectory(ConfigDir);
                TryDeleteEmptyDirectory(DataDir);
                string backups = Path.Combine(Root, "backups");
                bool downloadInBackups = false;
                try { downloadInBackups = FsUtil.IsSubPath(configuredDownloadDir, backups); } catch { }
                if (!downloadInBackups && Directory.Exists(backups)) { try { Directory.Delete(backups, true); } catch { } }
                string testState = Path.Combine(Root, ".test-state");
                if (Directory.Exists(testState)) { try { Directory.Delete(testState, true); } catch { } }
                // Download directories/files (including isolated test-downloads
                // and any custom directory) are intentionally never deleted here.
                bool downloadInExternalBackups = false;
                try { downloadInExternalBackups = FsUtil.IsSubPath(configuredDownloadDir, ExternalBackupBase); } catch { }
                if (!downloadInExternalBackups)
                {
                    try
                    {
                        if (Directory.Exists(ExternalBackupBase))
                        {
                            foreach (string pattern in new string[] { "root-" + RootHash, RootHash + "-*" })
                            {
                                foreach (string d in Directory.GetDirectories(ExternalBackupBase, pattern)) { try { Directory.Delete(d, true); } catch { } }
                            }
                        }
                    }
                    catch { }
                }
            }
        }

        private static void DeleteKnownFiles(string directory, string[] names)
        {
            if (!Directory.Exists(directory)) return;
            foreach (string name in names)
            {
                try
                {
                    string p = Path.Combine(directory, name);
                    if (File.Exists(p)) File.Delete(p);
                }
                catch { }
            }
        }

        private static void DeleteKnownPrefixFiles(string directory, string prefix)
        {
            if (!Directory.Exists(directory)) return;
            try
            {
                foreach (string p in Directory.GetFiles(directory, prefix + "*")) { try { File.Delete(p); } catch { } }
            }
            catch { }
        }

        private static void TryDeleteEmptyDirectory(string directory)
        {
            try
            {
                if (Directory.Exists(directory) && Directory.GetFileSystemEntries(directory).Length == 0) Directory.Delete(directory, false);
            }
            catch { }
        }
    }

    public sealed class NativeStatusPayload
    {
        public bool Ok;
        public string AppVersion;
        public string HostVersion;
        public bool Installed;
        public bool EngineRunning;
        public bool Connected;
        public bool Compatible;
        public bool NeedsRepair;
        public string EngineVersion;
        public string MinEngineVersion;
        public string ErrorCode;

        public Dictionary<string, object> ToDictionary()
        {
            Dictionary<string, object> d = new Dictionary<string, object>();
            d["ok"] = Ok;
            d["command"] = "status";
            d["protocolVersion"] = AppConstants.NativeVersion;
            d["appVersion"] = AppVersion ?? AppConstants.AppVersion;
            d["hostVersion"] = HostVersion ?? AppConstants.AppVersion;
            d["installed"] = Installed;
            d["engineRunning"] = EngineRunning;
            d["connected"] = Connected;
            d["compatible"] = Compatible;
            d["needsRepair"] = NeedsRepair;
            d["engineVersion"] = EngineVersion ?? string.Empty;
            d["minEngineVersion"] = MinEngineVersion ?? AppConstants.Aria2MinVersion;
            if (!string.IsNullOrEmpty(ErrorCode)) d["errorCode"] = ErrorCode;
            return d;
        }
    }
}
