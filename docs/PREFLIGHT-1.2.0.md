# FastDownload 1.2.0 最终发布前专项回归与基线说明

- 日期：2026-12-19
- 发布基准安装包：`FastDownload-1.2.0-Setup-x64.exe`
- 最终 Hash：`947758692fca590df519f58fc168a960d51128df5953c083ac438c841845a5eb`（10,065,731 字节）

## 1. 基准哈希

`dist\FastDownload-1.2.0-Setup-x64.exe` 与交付目录的 Release 安装包哈希一致；本机已安装 1.2.0 的 `Manager.exe` / `NativeHost.exe` 与构建 staging 一致。本轮只修订文档/构建说明/发布脚本与发布资产，不修改最终 Setup 的字节。

## 2. 最后修改专项回归

| 专项 | 验证结果 |
|---|---|
| .NET `proxy-watch` | 隔离 root 中 `auto` 模式识别系统代理并启动引擎（`http-proxy=https://...` 与目标一致）；将临时 `proxy.json` 切为 `direct` 后 watcher 在空闲时通过 `aria2.changeGlobalOption` 切直连，`runtime-state.json=direct/direct`，引擎 PID/watcher PID 均未变化；再切回 `auto` 后恢复代理，PID 仍不变。生产本机升级后同样为 `proxy/auto/system`，仅 1 个 aria2 + 1 个 Manager proxy-watch |
| 卸载保护 / `remove-data` | 隔离 root：配置外部自定义下载目录并在 `config/`、`data/`、`test-downloads/` 放入用户文件；`uninstall-cleanup --remove-data --isolated-test` 后仅已知 FastDownload 配置/会话/日志/注册状态被清理，外部下载文件、测试下载文件及未知用户文件保留；旧版递归删除风险已消除 |
| Native Host | 生产 host：官方 origin `status` 返回 installed/engineRunning/connected/compatible=true、无 `rpcSecret`；`connect` 返回回环 URL 与 64 位 Secret；开发 origin 被拒绝（exit 2）；`.dev` host/manifest/注册键均不在生产安装目录/注册表；生产清单 `allowed_origins` 仅官方 ID |
| 自定义安装路径 | 隔离 TestBuild 安装到带中文与空格的 `%TEMP%` 自定义路径成功（exit 0）；版本 1.2.0；仅受管 aria2 与 Manager 进程启动 |
| 目录联接 / 重解析点 | 在隔离安装根下用目录联接（junction）替换 `backups` 与 `data` 并放入目标用户文件；执行 `remove-data` 后两个联接目标中的用户文件均保留，`backups` 联接仅移除链接，`data` 联接因有未知用户文件而保留，`config` 内未知用户文件保留，已知 `aria2.conf` 被清理 |
| PowerShell 7 依赖 | 隔离 PATH 仅保留 `C:\Windows\System32;C:\Windows` 启动 TestBuild 安装/运行自定义路径成功；安装路径下仅有 aria2 + Manager，未观察到由安装器/Manager 启动的外部 `pwsh` 子进程；C# 源码中仅用 WMI 识别旧 watcher 进程名，不存在 `Process.Start("pwsh")` 路径；最终图形安装器无需 PowerShell 7 |
| 旧扩展/数据保护 | 正式本机升级后旧 `extension` 25 个文件逐字节未变；`config/aria2.conf`、`config/secret.txt`、`config/proxy.json`、`data/session.txt` 与备份哈希一致；真实 Edge 扩展存储快照存在，旧扩展路径/ID 未变 |
| Git 基线 | 1.2.0 提交直接基于 `v1.1.1`（`6614416`）之上，旧提交与旧标签保留，`v1.2.0` 为同提交的 annotated tag；不重写历史、不强制推送 |

## 3. 未验证/发布限制

- 真实 Windows 重启后的 HKCU Run 开机自启动尚未验证（按用户要求不自行重启）。
- 无真正干净的 Windows 10/11（无 FastDownload/aria2/PowerShell 7）测试环境；不声称已完成该环境验收。
- 安装器/C# 组件/aria2 未签名，SmartScreen 可能提示。
- Edge 商店审核结果取决于 Microsoft；提交后实际状态以 Partner Center 为准。
