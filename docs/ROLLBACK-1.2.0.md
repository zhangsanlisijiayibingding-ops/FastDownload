# FastDownload 1.2.0 回滚与恢复方案

## 1. 自动回滚触发时机

1. **Inno [Code] `PrepareToInstall` 失败**：Manager `prepare` 返回非 0，Inno 不复制文件并显示错误；现有 1.1.x/1.2.x 安装不被改动。
2. **文件复制/安装阶段中断或异常**：`Prepared=true` 且 `Finalized=false`，`DeinitializeSetup` 调用幂等 `rollback` 恢复快照并清理新注册。
3. **`finalize` 失败**（配置、引擎启动、RPC 健康检查、Native Host/启动项注册、版本清单写入任一失败）：Manager 捕获后立即回滚，Inno 再次调用 `rollback`（幂等），显示错误并中止向导。
4. **全新安装失败**：删除新安装目录、清理 Setup 写入的孤立 HKCU 卸载注册项、不保留 Native Host/启动项；用户下载目录不受影响。
5. **升级失败**：删除新文件、恢复旧版本快照、恢复 HKCU Native Host/启动项、恢复旧计划任务 XML（若原存在），并在原引擎升级前处于运行状态时直接启动旧 `aria2c.exe --conf-path=<旧配置>` 恢复服务（不依赖 PowerShell 7）。

## 2. 备份内容与位置

- 位置：`%LOCALAPPDATA%\FastDownload-SetupBackups\root-<安装路径哈希12位>\`
- `snapshot\`：升级/修复前安装目录的完整副本，排除 `backups\` 与测试专用 `.test-state\`；包含旧版二进制、脚本、配置、Secret、data/session、文档与旧卸载器（若有）。
- `legacy-task.xml`：旧 `FastDownload aria2` 计划任务 XML（若存在）。
- `setup-state.json`：原版本、原引擎是否运行、原 HKCU Native Host 清单路径、原 Run 启动值、旧任务是否存在、是否 finalize/rollback。
- 备份根目录/文件 ACL 仅当前用户；失败回滚后保留快照供排查；成功安装后保留最近一次备份，可手动删除整个 `FastDownload-SetupBackups` 目录。

## 3. 幂等与状态规则

- `rollback` 读取 `setup-state.json`：`Finalized=true` 时拒绝回滚已成功安装（避免误把正常安装降级）；`RolledBack=true` 直接返回成功。
- 回滚前再次停止当前安装目录受管 aria2；快照恢复时保留运行期 `backups\`，删除 `.test-state\` 并复制快照文件。
- 若恢复后的目录没有 `unins000.exe`（例如从 1.1.x ZIP 升级失败回到旧版），清理 InstallLocation 等于本安装目录的 1.2.0 Inno 卸载项，避免孤立“已安装应用”。

## 4. 人工恢复/降级步骤

若安装失败且自动回滚异常（例如断电/强制结束进程）：

1. 不要先手动清空安装目录或 `FastDownload-SetupBackups`。
2. 重新运行同一个 1.2.0 安装程序，会自动重新准备并覆盖修复；或继续以下手动步骤。
3. 退出 Edge 中已连接的 FastDownload 扩展，结束本安装目录的 `aria2c.exe`（不要在任务管理器结束其他 aria2/其他下载器）。
4. 打开 `%LOCALAPPDATA%\FastDownload-SetupBackups\root-<哈希>\snapshot`，把其中内容复制回原安装目录（先保留一份当前目录副本）。
5. 若原安装是 1.1.x：可重新运行 1.1.1 官方 ZIP 安装脚本指向原安装目录（需 PowerShell 7，`-NoAutostart` 可避免重建任务），或直接以 `bin\aria2c.exe --conf-path=config\aria2.conf` 启动旧引擎；旧配置/Secret/会话已在快照中恢复。
6. 检查 `HKCU\Software\Microsoft\Edge\NativeMessagingHosts\com.fastdownload.bridge`：1.1.x 回滚后应删除该键（若存在且默认值指向本安装目录）；1.2.x 恢复则确认默认值指向 `native-host\com.fastdownload.bridge.json`。
7. 检查 `HKCU\Software\Microsoft\Windows\CurrentVersion\Run` 中的 `FastDownload` 值；不需要开机启动时删除。
8. 在 Windows“已安装的应用”确认没有重复/孤立的 FastDownload 条目；最后启动旧服务并验证 `http://127.0.0.1:<端口>/jsonrpc` 的认证连接和会话任务。

## 5. 扩展侧回滚

- 生产 Edge 商店版本未被本次开发改动；商店用户无需回滚扩展。
- 开发测试扩展（`tools\Build-DevExtension.ps1` 生成）只用于隔离环境：在 `edge://extensions` 移除开发版，随后使用 `tools\Unregister-DevHost.ps1 -InstallDir "<测试安装目录>"` 删除 `.dev` 注册键，恢复商店 1.1.1 扩展。生产 `com.fastdownload.bridge` 键不受影响。

## 6. 已在隔离环境验证的回滚场景

- 全新安装，`finalize` 在 `after-register` 故障点失败：新目录被删除、无残留 Native Host/启动测试状态、无孤立卸载项、Setup 正常退出。
- 1.1.1 升级，`finalize` 在 `after-register` 故障点失败：旧版 1.1.1 文件、Secret、配置、会话恢复；旧引擎在 16862 端口重新上线；暂停任务 `0b9ab855a5a2fabc` 仍在等待队列；用户下载目录文件保留；无 1.2.0 Manager/NativeHost/测试状态/Uninstaller 残留。
- 更详细的测试环境、命令与限制见 `docs/TEST-REPORT-1.2.0.md`。
