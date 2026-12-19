using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Text;

namespace FastDownload.Native
{
    public static class ManagerProgram
    {
        public static int Main(string[] args)
        {
            Dictionary<string, string> opts = ParseOptions(args);
            string command = opts.ContainsKey("_command") ? opts["_command"] : string.Empty;
            string logPath = opts.ContainsKey("log") ? opts["log"] : null;
            try
            {
                string root = opts.ContainsKey("root") ? opts["root"] : AppDomain.CurrentDomain.BaseDirectory.TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar);
                bool isolated = opts.ContainsKey("isolated-test") && (opts["isolated-test"] == "1" || string.Equals(opts["isolated-test"], "true", StringComparison.OrdinalIgnoreCase));
                string backupBase = opts.ContainsKey("backup-base") ? opts["backup-base"] : null;
                EngineService service = new EngineService(root, isolated);
                int port;
                if (isolated && opts.ContainsKey("port") && int.TryParse(opts["port"], NumberStyles.Integer, CultureInfo.InvariantCulture, out port))
                {
                    service.SetIsolatedPort(port);
                }
                string output = opts.ContainsKey("output") ? opts["output"] : null;
                bool startup = opts.ContainsKey("startup") && !(opts["startup"] == "0" || string.Equals(opts["startup"], "false", StringComparison.OrdinalIgnoreCase));
                if (command == "proxy-watch")
                {
                    return service.RunProxyWatcher();
                }
#if TEST_BUILD
                if (isolated && opts.ContainsKey("test-fault") && !string.IsNullOrEmpty(opts["test-fault"]))
                {
                    Environment.SetEnvironmentVariable("FASTDOWNLOAD_TEST_FAULT", opts["test-fault"]);
                }
#endif

                if (command == "prepare")
                {
                    FsUtil.ValidateInstallRoot(service.Root);
                    if (isolated)
                    {
                        string envFault = Environment.GetEnvironmentVariable("FASTDOWNLOAD_TEST_FAULT");
                        if (envFault == "prepare") throw new InvalidOperationException("TEST_FAULT_prepare");
                    }
                    string backupDir;
                    service.PrepareForInstall(backupBase, out backupDir);
                    AppendLog(logPath, "prepare ok");
                    return 0;
                }
                if (command == "finalize")
                {
                    FsUtil.ValidateInstallRoot(service.Root);
                    string backupDir = service.BackupDirForBase(backupBase);
                    service.FinalizeInstall(backupDir, startup);
                    AppendLog(logPath, "finalize ok");
                    return 0;
                }
                if (command == "rollback")
                {
                    FsUtil.ValidateInstallRoot(service.Root);
                    string backupDir = service.BackupDirForBase(backupBase);
                    service.RollbackInstall(backupDir);
                    AppendLog(logPath, "rollback ok");
                    return 0;
                }
                if (command == "uninstall-cleanup")
                {
                    FsUtil.ValidateInstallRoot(service.Root);
                    bool removeData = opts.ContainsKey("remove-data") && opts["remove-data"] != "0" && !string.Equals(opts["remove-data"], "false", StringComparison.OrdinalIgnoreCase);
                    service.UninstallCleanup(removeData);
                    AppendLog(logPath, removeData ? "uninstall-cleanup ok (remove-data)" : "uninstall-cleanup ok (preserve-data)");
                    return 0;
                }
                if (command == "status")
                {
                    WriteOutput(output, JsonUtil.Serialize(service.GetStatus()));
                    return 0;
                }
                if (command == "repair")
                {
                    EngineStatus status = service.RepairLocalService();
                    WriteOutput(output, JsonUtil.Serialize(status));
                    return 0;
                }
                if (command == "start")
                {
                    EngineStartResult started = service.StartOrReuse(18000);
                    WriteOutput(output, JsonUtil.Serialize(started));
                    if (started.RpcSecret != null) started.RpcSecret = null;
                    return started.Ok ? 0 : 1;
                }
                if (command == "stop")
                {
                    bool stopped = service.StopManagedEngine();
                    WriteOutput(output, "{\"stopped\":" + (stopped ? "true" : "false") + "}");
                    return 0;
                }
                if (command == "autostart")
                {
                    if (!File.Exists(service.ConfigPath) || !File.Exists(service.Aria2Path)) return 0;
                    EngineStartResult started = service.StartOrReuse(18000);
                    return started.Ok ? 0 : 1;
                }
                AppendLog(logPath, "unknown command");
                return 64;
            }
            catch (Exception ex)
            {
                string code = SafeErrorMessage(ex);
                AppendLog(logPath, "error: " + code);
                return 1;
            }
        }

        private static string SafeErrorMessage(Exception ex)
        {
            if (ex == null) return "UNKNOWN";
            string msg = ex.Message ?? "UNKNOWN";
            // Manager errors are fixed codes or short non-secret diagnostics. Strip line breaks for log hygiene.
            msg = msg.Replace("\r", " ").Replace("\n", " ").Trim();
            if (msg.Length > 240) msg = msg.Substring(0, 240);
            return msg;
        }

        private static void AppendLog(string path, string message)
        {
            if (string.IsNullOrWhiteSpace(path)) return;
            try
            {
                string dir = Path.GetDirectoryName(path);
                if (!string.IsNullOrEmpty(dir) && !Directory.Exists(dir)) Directory.CreateDirectory(dir);
                File.AppendAllText(path, DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss", CultureInfo.InvariantCulture) + " " + message + Environment.NewLine, new UTF8Encoding(false));
            }
            catch { }
        }

        private static void WriteOutput(string path, string text)
        {
            if (string.IsNullOrWhiteSpace(path)) return;
            FsUtil.WriteUtf8NoBom(path, text);
        }

        private static Dictionary<string, string> ParseOptions(string[] args)
        {
            Dictionary<string, string> opts = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
            if (args == null || args.Length == 0) return opts;
            opts["_command"] = args[0];
            for (int i = 1; i < args.Length; i++)
            {
                string a = args[i] ?? string.Empty;
                if (!a.StartsWith("--", StringComparison.Ordinal)) continue;
                string body = a.Substring(2);
                int eq = body.IndexOf('=');
                if (eq >= 0)
                {
                    opts[body.Substring(0, eq)] = body.Substring(eq + 1);
                }
                else if (i + 1 < args.Length && !string.IsNullOrEmpty(args[i + 1]) && !args[i + 1].StartsWith("--", StringComparison.Ordinal))
                {
                    opts[body] = args[i + 1];
                    i++;
                }
                else
                {
                    opts[body] = "1";
                }
            }
            return opts;
        }
    }
}
