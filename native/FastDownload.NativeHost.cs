using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Text;
using System.Text.RegularExpressions;

namespace FastDownload.Native
{
    public static class NativeHostProgram
    {
#if DEV_HOST
        // Developer-only build: accepts exactly one fixed development extension key.
        // Production installer never ships this binary or its manifest.
        private const string AllowedOrigin = "chrome-extension://mdepjigkckcbbhihcngihnhbdlcfpieo/";
#else
        // Production build: accepts exactly the official FastDownload Edge store extension ID.
        private const string AllowedOrigin = AppConstants.OfficialOrigin;
#endif

        public static int Main(string[] args)
        {
            try
            {
                if (!ValidateCaller(args))
                {
                    TryWriteError("FastDownload local host rejected the caller.");
                    return 2;
                }
                string root = AppDomain.CurrentDomain.BaseDirectory.TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar);
                EngineService engine = new EngineService(root, false);
                return Serve(engine);
            }
            catch
            {
                TryWriteError("FastDownload local host stopped after an internal error.");
                return 1;
            }
        }

        private static void TryWriteError(string message)
        {
            try { Console.Error.WriteLine(message); } catch { }
        }

        private static bool ValidateCaller(string[] args)
        {
            if (args == null || args.Length == 0) return false;
            if (!string.Equals(args[0], AllowedOrigin, StringComparison.Ordinal)) return false;
            for (int i = 1; i < args.Length; i++)
            {
                if (!Regex.IsMatch(args[i] ?? string.Empty, "^--parent-window=\\d+$", RegexOptions.CultureInvariant)) return false;
            }
            return true;
        }

        private static int Serve(EngineService engine)
        {
            using (Stream input = Console.OpenStandardInput())
            using (Stream output = Console.OpenStandardOutput())
            {
                byte[] header = new byte[4];
                while (true)
                {
                    if (!ReadExact(input, header, 4)) return 0;
                    int length = BitConverter.ToInt32(header, 0);
                    if (length <= 0 || length > AppConstants.MaxNativeRequestBytes)
                    {
                        WriteFrame(output, Error("BAD_REQUEST", "请求格式无效。"));
                        return 0;
                    }
                    byte[] payload = new byte[length];
                    if (!ReadExact(input, payload, length)) return 0;
                    string json = Encoding.UTF8.GetString(payload);
                    Dictionary<string, object> request;
                    try { request = JsonUtil.DeserializeObject(json); }
                    catch
                    {
                        WriteFrame(output, Error("BAD_REQUEST", "请求格式无效。"));
                        return 0;
                    }
                    object commandObj = null;
                    request.TryGetValue("command", out commandObj);
                    string command = Convert.ToString(commandObj, CultureInfo.InvariantCulture) ?? string.Empty;
                    Dictionary<string, object> response = Dispatch(engine, command);
                    if (!WriteFrame(output, response)) return 0;
                    if (command != "status" && command != "connect" && command != "start" && command != "repair")
                    {
                        return 0;
                    }
                }
            }
        }

        private static Dictionary<string, object> Dispatch(EngineService engine, string command)
        {
            if (command == "status") return BuildStatus(engine);
            if (command == "connect") return Connect(engine);
            if (command == "start")
            {
                EngineStartResult started = engine.StartOrReuse(15000);
                if (!started.Ok) return Error(started.ErrorCode ?? "ENGINE_START_FAILED", Friendly(started.ErrorCode));
                Dictionary<string, object> ok = BuildStatus(engine);
                ok["ok"] = true;
                ok["started"] = true;
                return ok;
            }
            if (command == "repair")
            {
                try
                {
                    EngineStatus repaired = engine.RepairLocalService();
                    Dictionary<string, object> ok = StatusFromEngineStatus(engine, repaired);
                    ok["repaired"] = true;
                    return ok;
                }
                catch (InvalidOperationException ex)
                {
                    return Error(ex.Message ?? "REPAIR_FAILED", Friendly(ex.Message));
                }
                catch
                {
                    return Error("REPAIR_FAILED", "无法自动修复，请重新运行安装程序。");
                }
            }
            return Error("UNSUPPORTED_COMMAND", "不支持的操作。");
        }

        private static Dictionary<string, object> Connect(EngineService engine)
        {
            EngineStartResult started = engine.StartOrReuse(15000);
            if (!started.Ok)
            {
                return Error(started.ErrorCode ?? "ENGINE_START_FAILED", Friendly(started.ErrorCode));
            }
            Dictionary<string, object> d = new Dictionary<string, object>();
            d["ok"] = true;
            d["protocolVersion"] = AppConstants.NativeVersion;
            d["appVersion"] = AppConstants.AppVersion;
            d["hostVersion"] = AppConstants.AppVersion;
            d["rpcUrl"] = started.RpcUrl;
            d["rpcSecret"] = started.RpcSecret;
            d["engineVersion"] = started.EngineVersion ?? string.Empty;
            d["minEngineVersion"] = AppConstants.Aria2MinVersion;
            d["engineRunning"] = true;
            d["connected"] = true;
            d["compatible"] = true;
            d["installed"] = true;
            return d;
        }

        private static Dictionary<string, object> BuildStatus(EngineService engine)
        {
            EngineStatus status = engine.GetStatus();
            return StatusFromEngineStatus(engine, status);
        }

        private static Dictionary<string, object> StatusFromEngineStatus(EngineService engine, EngineStatus status)
        {
            NativeStatusPayload p = new NativeStatusPayload();
            p.Ok = true;
            p.AppVersion = AppConstants.AppVersion;
            p.HostVersion = AppConstants.AppVersion;
            p.Installed = status.Installed;
            p.EngineRunning = status.EngineRunning;
            p.Connected = status.Connected;
            p.Compatible = status.Compatible;
            p.NeedsRepair = status.NeedsRepair;
            p.EngineVersion = status.EngineVersion;
            p.MinEngineVersion = AppConstants.Aria2MinVersion;
            if (!status.Installed) p.ErrorCode = "NOT_INSTALLED";
            else if (status.AuthFailed) p.ErrorCode = "RPC_AUTH_MISMATCH";
            else if (status.EngineRunning && !status.Compatible) p.ErrorCode = "ENGINE_OUTDATED";
            else if (status.NeedsRepair) p.ErrorCode = "NEEDS_REPAIR";
            Dictionary<string, object> d = p.ToDictionary();
            d["rpcPortLoopbackOnly"] = true;
            return d;
        }

        private static string Friendly(string code)
        {
            if (code == "ENGINE_OUTDATED") return "本地下载引擎版本过旧，请升级到 FastDownload 1.2.1。";
            if (code == "ENGINE_NOT_INSTALLED") return "尚未安装 FastDownload 本地下载引擎。";
            if (code == "ENGINE_BINARY_INVALID") return "本地下载引擎文件不完整，请使用安装程序修复。";
            if (code == "RPC_AUTH_MISMATCH" || code == "RPC_PORT_CONFLICT") return "本地服务未正确连接，请点击“修复本地服务”。";
            return "本地下载服务未能启动，请点击“修复本地服务”或重新运行安装程序。";
        }

        private static Dictionary<string, object> Error(string code, string message)
        {
            Dictionary<string, object> d = new Dictionary<string, object>();
            d["ok"] = false;
            d["errorCode"] = code ?? "UNKNOWN";
            d["message"] = message ?? "操作未完成。";
            return d;
        }

        private static bool ReadExact(Stream stream, byte[] buffer, int count)
        {
            int offset = 0;
            while (offset < count)
            {
                int n = stream.Read(buffer, offset, count - offset);
                if (n <= 0) return false;
                offset += n;
            }
            return true;
        }

        private static bool WriteFrame(Stream stream, Dictionary<string, object> message)
        {
            try
            {
                byte[] body = Encoding.UTF8.GetBytes(JsonUtil.Serialize(message));
                if (body.Length > 1024 * 1024) return false;
                byte[] header = BitConverter.GetBytes(body.Length);
                stream.Write(header, 0, header.Length);
                stream.Write(body, 0, body.Length);
                stream.Flush();
                return true;
            }
            catch { return false; }
        }
    }
}
