# FastDownload 1.2.1 测试与验收报告

- 测试日期：2026-12-19
- 结论：1.2.1 的两项稳定性修复在隔离安装生命周期测试、真实 Edge 弹窗实时刷新测试和现有核心回归测试中通过；最终 Release 安装包在本机的升级验收结果另见交付目录 `docs/FINAL-ACCEPTANCE-REPORT-1.2.1.md` / `evidence/release-1.2.1/`。
- 安装器生命周期测试使用 `TestBuild` 变体（`dist\test\FastDownload-1.2.1-Setup-x64-test.exe`）。它与 Release 安装器共享同一 Setup 脚本和业务二进制，额外包含独立测试 AppId、HKCU 状态写入重定向、故障注入与测试环境变量；测试过程不触碰真实生产 Run/Native Host、不停止或替换本机正式安装。TestBuild 与最终 Release 的确切哈希记录在交付目录 `SHA256SUMS-1.2.1.txt` 与验收证据中。
- **真实验收期间发现并修复的附加缺陷**：首次在真实 1.2.0 上运行 1.2.1 Release 候选时，Inno 默认 `CloseApplications=yes` 调用 RestartManager 关闭正在运行的 `FastDownload.Manager.exe proxy-watch` 与 `aria2c.exe` 失败，静默安装按默认 Abort 退出（exit 5），安装器自动回滚并恢复 1.2.0。已按 Inno 官方文档将 `CloseApplications=no`，由 `PrepareToInstall` 的 `Manager prepare` 负责停止受管进程后重测；本报告以下 TestBuild 结果为修复后的重跑结果，最终 Release 本机升级结果记录在交付目录 `docs/FINAL-ACCEPTANCE-REPORT-1.2.1.md` / `evidence/real-upgrade-acceptance.json`，首次失败尝试证据保留在 `evidence/real-upgrade-attempt1-failed.json`。

## 1. 测试环境

| 项目 | 实际值 |
|---|---|
| 操作系统 | Windows 10 家庭中文版 x64，Build 26300 |
| 物理内存 | 约 16 GB |
| 既有 FastDownload | 本机 `%LOCALAPPDATA%\FastDownload` 为正式 1.2.0，测试期间保持运行；生命周期测试前后核对 Run/LenovoDisabled/StartupApproved/NativeHost/生产 manifest 与进程均未变化 |
| PowerShell | 本机存在 PowerShell 7.7.1；产品运行时不依赖 PowerShell 7；1.2.1 未在无 PowerShell 7 的干净系统验证 |
| .NET Framework | Release 534296（4.8.1 系列，系统自带） |
| 浏览器 | Microsoft Edge 稳定版；弹窗测试使用独立 headless profile，不读取或修改默认用户 profile 的扩展存储 |
| 构建工具 | `C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe`；Inno Setup 6.7.4 从官方 Release 资产下载，SHA-256 `a549929319f9120716677c685535ca4671e4b937b5fdc87e2585f32d8eb30e8c` 校验一致，便携解压到临时工具目录，不安装到系统目录、不随产品分发 |
| 干净 Windows 环境 | **不可用**：未启用 Windows Sandbox/VM、未重启、未卸载已有软件；不能声明在“从未安装 FastDownload/aria2/PowerShell 7”的系统上通过 |

## 2. 单元、静态与核心回归测试

命令在 `FastDownload-1.2.0-dev` 根目录执行，逐测试完整日志位于交付目录 `evidence/release-1.2.1/test-logs/`，汇总见 `test-logs/summary.json`。

| 测试文件 | 结果 | 说明 |
|---|---|---|
| `tests/Test-Release-1.2.1.mjs`（新增） | 7 passed, 0 failed | 版本统一；安装器 `UsePreviousTasks=yes` / 无 `checkedonce` / `CloseApplications=no` / `extension-1.2.1` 快照；`RegisterStartup` 幂等与隔离 `writes` 计数；弹窗 `storage.onChanged` 刷新路径；`updateVerificationState` 无网络/定时器调用 |
| `tests/Test-Manifest.mjs` | 9 passed, 0 failed | manifest 版本 `1.2.1`；权限集与 1.2.0 完全一致，无新增/扩大权限 |
| `tests/Test-StaticImports.mjs` | 4 passed, 0 failed | 扩展 JS 静态语法、本地导入与导出符号检查 |
| `tests/Test-NativeOnboarding.mjs` | 8 passed, 0 failed | 首次使用状态机、手动模式、host 不可用 fail-closed、命令白名单校验 |
| `tests/Test-ChecksumOptions.mjs` | 13 assertions passed, 0 failed | 校验和选项回归 |
| `tests/Test-AdaptiveController.mjs` | existing + 14 stability assertions passed, 0 failed | 智能连接数控制回归 |
| `tests/Test-FilenameAndTime.mjs` | 6 passed, 0 failed | 文件名解码与时间戳回归（含真实 aria2） |
| `tests/Test-BackgroundMock.mjs` | 21 passed, 0 failed | Service Worker 后台流程 mock 回归 |
| `tests/Test-Privacy.mjs` | 16 passed, 0 failed | URL 脱敏与隐私边界回归 |
| `tests/Test-Verification.mjs` | 18 passed, 0 failed | 校验状态机回归 |
| `tests/Test-History.mjs` | 30 passed, 0 failed | 历史存储回归 |
| `tests/Test-Session-Snapshot.mjs` | 8 passed, 0 failed | 会话快照回归 |
| `tests/Test-HttpResume.mjs` | 17 passed, 0 failed | 断点续传/下载选项回归 |
| `tests/Test-LinkRefresh.mjs` | 15 scenarios passed, 0 failed | 链接刷新保护回归 |
| `tests/Test-AutoIntercept-Mock.mjs` | 34 passed, 0 failed | 自动接管状态机 mock 回归 |
| `tests/Test-History-Background.mjs` | 16 passed, 0 failed | 后台历史处理回归 |
| `tests/Test-History-UI.mjs` | 6 passed, 0 failed | 真实 Edge 扩展页面历史 UI 回归 |

说明：依赖既有生产 aria2 长流程、旧夹具或真实用户 profile 的专项 E2E（如 `Test-Handoff-E2E`、`Test-AutoIntercept`、`Test-AuthCompat-E2E` 等）未在 1.2.1 全量重跑，本报告不将其虚报为通过；1.2.0 发布前结果见 `docs/TEST-REPORT-1.2.0.md`，1.2.1 未修改这些功能路径。

## 3. 缺陷一：安装器启动项偏好生命周期测试（TestBuild）

脚本：`tests/Test-Installer-Lifecycle.ps1`；证据：`evidence/release-1.2.1/installer-lifecycle-results.json`。测试根目录位于 `%TEMP%\opencode\fd-1.2.1-acceptance\lifecycle`，使用独立测试端口 16941–16944，不写真实 HKCU Run/Native Host。

**结果：53 passed, 0 failed。** 主要断言：

| 场景 | 结果 |
|---|---|
| 全新安装 `/TASKS=startup` | 版本 1.2.1；`install-manifest.json` 的 `extensionDir` 指向 `extension-1.2.1`，无 `extension-1.2.0` 快照；启动状态 `enabled=true`、`writes=1`；官方 origin 的隔离 Native Host 注册只含官方 ID；恰好 1 个受管 aria2、1 个 proxy-watch、端口在监听；setup-state `Finalized=true` |
| 升级（不带 `/TASKS`） | `startup` 保持选中且仍为 `enabled=true`、manifest `startupEnabled=true`；相同 Run 值不重复写入，`writes` 保持 1；`installedAt` 更新、`PreviousVersion=1.2.1`；Secret 哈希不变；单引擎/单守护 |
| Manager 修复 | 引擎运行；启动状态不变、`writes` 保持 1；manifest `installedAt` 不变 |
| Setup 修复（不带 `/TASKS`） | 启动状态仍为开启、`writes` 保持 1、Secret 不变 |
| 显式取消 `/TASKS=!startup` | `enabled=false`、`value=null`、`writes=2`、manifest `startupEnabled=false`；引擎仍正常启动 |
| 取消后再次升级（不带 `/TASKS`） | 启动状态保持关闭、`value=null`、`writes` 保持 2、manifest 为 false（不会擅自开启） |
| 重新显式启用 `/TASKS=startup` | `enabled=true`、命令匹配、`writes=3`、manifest 为 true、Secret 不变 |
| 卸载测试安装 | 受管 aria2/proxy-watch 停止、端口释放；隔离 `.test-state/startup.json`、程序文件与测试卸载项移除 |
| 附加场景 `char-default`（全新安装不带 `/TASKS`） | 全新默认开启、`writes=1`；连续两次不带 `/TASKS` 的静默升级均保持开启且 `writes` 保持 1 |
| 附加场景 `char-startup`（全新显式 `startup`） | 连续两次不带 `/TASKS` 的静默升级均保持开启且 `writes` 保持 1（直接覆盖 `checkedonce` 回归） |
| 附加场景 `char-nostart`（全新 `!startup`） | 全新关闭、`writes=1`；连续两次不带 `/TASKS` 的静默升级均保持关闭且 `writes` 保持 1 |
| 真实环境与生产保护 | 每个阶段及全部结束时，真实 `HKCU\...\Run`、`Run\LenovoDisabled`、`StartupApproved\Run`、Native Host 注册、生产卸载项摘要均未变化；生产 1.2.0 manifest 哈希、aria2/Manager PID 与 6800 端口监听均未变化 |

说明：`writes` 是仅存在于 TestBuild 隔离状态文件 `.test-state/startup.json` 的测试计数，不写入生产 manifest；用于验证“相同值不重复写入”的幂等分支。生产注册表分支（`ReadStartupRegistryValue()` 相等时提前返回）由最终 Release 安装包的本机升级验收另行覆盖。

## 4. 缺陷二：弹窗验证标签实时同步测试（真实 Edge）

脚本：`tests/Test-Popup-Verification-Sync.mjs`；证据：`evidence/release-1.2.1/popup-verification-live-sync.json`，截图 `evidence/release-1.2.1/popup-live-sync-verified.png`。

测试在隔离 Edge headless profile 中加载构建后的 1.2.1 扩展（版本 1.2.1），打开 `popup.html` 页面后设置不随刷新保留的 `window.__popupLiveSyncMarker`，再通过另一个扩展页面（`options.html`）写入/删除 `chrome.storage.local.lastAutoIntercept`，在不重载、不重建弹窗 target 的前提下轮询 DOM。

**结果：9 passed, 0 failed。**

| 断言 | 实际结果 |
|---|---|
| 加载的构建扩展版本 | `1.2.1`，隔离 profile 扩展 ID `ikjnjinchjhabkdkfpppjalkeoenflno` |
| 弹窗注册 `storage.onChanged` 监听 | 通过（target `57D4C6283664E176C2C473AA72B31595`） |
| 初始清除 `lastAutoIntercept` 后标签状态 | `hidden=true`、文本为空 |
| 写入 `{verified:true, ok:true}` 后弹窗保持打开 | 约 3 ms 内显示“已验证”、`hidden=false`；`window.__popupLiveSyncMarker` 仍为 `kept-without-reload`，target ID 未变 |
| 再写入 `{verificationFailed:true}` | 约 3 ms 内替换为“验证失败，浏览器备用下载已保留”，未重载 |
| 清除 `lastAutoIntercept` | 标签即时隐藏，未重载 |
| 运行时异常 | 弹窗页面 0 个未捕获异常 |
| 额外网络/消息 | 测试只从另一扩展页面执行 `chrome.storage.local.set/remove`；未发送任何 runtime message，未触发 RPC/HTTP 请求 |

## 5. 构建与资源一致性检查

- 构建脚本 `installer/build.ps1` 校验暂存扩展 `manifest.json` 版本为 `1.2.1` 且含 `nativeMessaging`；校验 aria2 缓存哈希 `79CB...F389` 不变；不重新编译 aria2。
- 源码静态检查确认 `installer/FastDownload.iss`、`installer/build.ps1`、原生版本常量、`VERSION`、`extension/manifest.json` 与用户文案全部指向 `1.2.1`。
- 历史 1.2.0 发布资产未修改或重传；历史文档（`RELEASE-NOTES-1.2.0.md` 等）保留。
- 最终 Release 安装包及其 ZIP/源码/扩展包的 SHA-256 在构建完成后写入 `SHA256SUMS-1.2.1.txt` 与交付报告；安装包内嵌文档不写最终安装包自身哈希，避免循环依赖。

## 6. 未覆盖 / 不能声称通过的项

- 真正干净 Windows 10/11 环境首次安装（当前主机已有 FastDownload、aria2、PowerShell 7、.NET 4.8.1）。
- 图形向导逐页人工点击（Setup 使用静默模式验收；中文语言文件已编译）。
- 真实重启后的开机自启动（HKCU Run 值已核对，但本轮不重启电脑）。
- 代码签名 / SmartScreen 白名单 / Microsoft Defender 白名单（未购买或伪造证书，未关闭安全防护）。
- 与 1.2.1 无关的既有长流程 E2E 全量重跑。
- Edge 加载项商店审核时长与结果（提交后由 Microsoft 审核，实际状态以 Partner Center/商店页面为准）。
