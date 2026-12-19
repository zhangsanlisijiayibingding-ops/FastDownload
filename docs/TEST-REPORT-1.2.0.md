# FastDownload 1.2.0 隔离测试报告

- 测试日期：2026-12-19
- 结论：核心功能、自动连接、首次引导、安装/升级/修复/回滚/安全卸载及新旧兼容在隔离环境中通过；**未在真正干净的 Windows 系统上执行验收，不能声明“干净系统完全通过”**。
- 说明：安装器功能测试使用 `TestBuild` 变体（`dist\test\FastDownload-1.2.0-Setup-x64-test.exe`），其与 Release 安装器共享同一 Setup 脚本和业务二进制，额外包含独立测试 AppId、HKCU 状态写入重定向、故障注入和测试环境变量；最终 Release 安装器只做了构建、哈希、资源打包与差异核对，未在本机默认路径执行（遵守“等待本机升级授权”的限制）。

## 1. 测试环境与限制

| 项目 | 实际值 |
|---|---|
| 操作系统 | Windows 10 家庭中文版 x64，Build 26300 |
| 物理内存 | 约 16 GB |
| 既有 FastDownload | 本机 `%LOCALAPPDATA%\FastDownload` 已安装并运行正式 1.1.1；全部测试未停止、未修改该实例及其 `aria2c.exe` |
| PowerShell | 本机存在 PowerShell 7.7.1；新产品代码不调用 pwsh，但本机无法证明“系统未安装 PowerShell 7” |
| .NET Framework | Release 534296（4.8.1 系列，系统自带） |
| 浏览器 | Microsoft Edge（本机稳定版），通过独立 `--user-data-dir` 启动，不触碰用户配置文件 |
| 构建工具 | Inno Setup 6.7.4 官方安装包，SHA-256 `a549929319f9120716677c685535ca4671e4b937b5fdc87e2585f32d8eb30e8c`，仅以当前用户方式安装至临时工具目录，不随产品分发 |
| 干净 Windows 环境 | **不可用**：没有可用的独立 Windows Sandbox/VM；查询/启用 Windows Sandbox 可选功能需要管理员权限，本次未修改系统功能、未重启、未卸载已有软件。因此无法在“从未安装 FastDownload、aria2 或 PowerShell 7”的系统上测试 |

### 1.1 未覆盖 / 不能声称通过的项

- 真正干净 Windows 10 1903+ / Windows 11 上的首次运行（当前本机已有 FastDownload 1.1.1、aria2、PowerShell 7 与 .NET 4.8.1）。
- 最终 Release 安装器在本机默认位置的实际安装（避免覆盖用户现有 1.1.1；只测试了隔离 TestBuild）。
- 图形向导页面的逐页人工点击验收；中文语言文件已编译进 Setup，静默/隔离安装已验证，但未录制完整交互式向导流程。
- Edge 扩展商店上架/更新 1.2.0（按约束不修改商店）。
- 代码签名、SmartScreen 白名单、长期运行/自动更新、真实关机重启后的开机自启动（测试构建隔离模式不写真实 Task Scheduler/HKCU Run）。
- 1.1.1 受管计划任务 `FastDownload aria2` 的真实迁移：隔离环境无旧任务；代码按任务名查询/备份/移除并在回滚恢复，但未在系统计划任务中实际创建测试任务。

## 2. 单元与静态测试

测试命令在 `FastDownload-1.2.0-dev` 根目录执行，日志保存在 `build\evidence\js-unit-tests.log`。

| 测试文件 | 结果 |
|---|---|
| `tests/Test-Manifest.mjs` | 9 passed, 0 failed（版本 1.2.0、仅新增必要 `nativeMessaging`、host/可选权限未扩大） |
| `tests/Test-StaticImports.mjs` | 4 passed, 0 failed |
| `tests/Test-NativeOnboarding.mjs`（新增） | 8 passed, 0 failed（5 类首次使用状态、手动模式、host 不可用 fail-closed、connect 仅接受回环 HTTP、拒绝非白名单命令、连接模式迁移） |
| `tests/Test-ChecksumOptions.mjs` | 13 assertions passed, 0 failed |
| `tests/Test-AdaptiveController.mjs` | existing + 14 stability assertions passed, 0 failed |
| `tests/Test-FilenameAndTime.mjs` | 6 passed, 0 failed（包含真实 aria2 验证） |
| `tests/Test-BackgroundMock.mjs` | 21 passed, 0 failed |
| `tests/Test-Privacy.mjs` | 16 passed, 0 failed |
| `tests/Test-Verification.mjs` | 18 passed, 0 failed |
| `tests/Test-History.mjs` | 30 passed, 0 failed |
| `tests/Test-Session-Snapshot.mjs` | 8 passed, 0 failed |
| `tests/Test-HttpResume.mjs` | 17 passed, 0 failed |
| `tests/Test-LinkRefresh.mjs` | 15 scenarios passed, 0 failed |
| `tests/Test-AutoIntercept-Mock.mjs` | 34 passed, 0 failed |
| `tests/Test-History-UI.mjs`（真实 Edge/扩展页面） | 6 passed, 0 failed（修复了旧版离线历史回归：已有本地 Secret 的旧用户离线时仍显示正常界面与持久历史） |
| `tests/Test-History-Background.mjs` | 16 passed, 0 failed |

说明：`Test-Handoff-E2E`、`Test-Admin*` 等依赖既有真实 aria2/Edge 状态、长流程或旧测试夹具的专项 E2E 未全部重跑；未将它们虚报为通过。

## 3. Native Messaging 安全测试

脚本：`tests/Test-NativeHost-Security.py`，针对实际安装的 `FastDownload.NativeHost.exe` 与开发主机 `FastDownload.NativeHost.Dev.exe`，日志见 `build\evidence\native-host-security.log`。

| 检查项 | 结果 |
|---|---|
| 生产 host 拒绝非官方 origin、缺失 origin、额外参数（exit 2，未进入协议读取） | 通过 |
| 官方 origin 下 `status`、`start` 返回状态且不含 `rpcSecret`/secret | 通过 |
| 官方 origin 下 `connect` 返回 `http://127.0.0.1:<port>/jsonrpc` 与 64 位本地 secret，且响应不含额外能力字段 | 通过 |
| 任意命令（例如 `exec`）被拒绝为 `UNSUPPORTED_COMMAND`，未知命令后进程正常退出 | 通过 |
| 长度为 0/非法帧被拒绝为 `BAD_REQUEST` | 通过 |
| 开发 host 拒绝生产扩展 origin，只接受独立固定开发 origin | 通过 |
| 最终结果 | 13 passed, 0 failed（最终 TestBuild 重跑记录） |

## 4. Edge 扩展首次引导与自动连接（真实 Edge）

使用独立 profile 与固定开发扩展（`dev-extension`，key 对应固定开发 ID `mdepjigkckcbbhihcngihnhbdlcfpieo`；生产扩展不含该 key，生产与开发 host 分离）。

| 场景 | 实际结果 | 证据 |
|---|---|---|
| 全新安装 + 正在运行的隔离引擎，扩展首次打开弹窗 | 自动探测并连接 16850 端口，保存回环 RPC 地址与随机 Secret；`#onboarding` 隐藏，进入正常下载任务界面，状态“在线”，无 pageerror | `build\evidence\edge-auto-connected.png` |
| 已安装但引擎已停止 | 显示“下载服务没有在运行”，主按钮“启动下载服务”、次按钮“修复本地服务”，不显示 RPC/端口/Secret；点击“启动下载服务”后自动连接并进入正常界面 | `edge-onboarding-stopped.png`、`edge-onboarding-connected.png` |
| 未安装（无 Native Host 注册、新 profile 无 Secret） | 显示“先安装 FastDownload 下载引擎”，提供“Gitee 国内下载”“GitHub 下载”按钮；状态“未安装”，无技术 RPC 字段 | `edge-onboarding-not-installed.png` |
| 高级设置页（自动模式） | 自动连接卡片、状态“已连接”；RPC 地址/Secret 折叠在默认关闭的“高级连接设置”中；高级下载参数折叠；无 pageerror；点击“立即连接”成功 | `edge-options-auto.png` |
| 手动连接兼容模式（无 Native Host 注册） | 预设 `connectionMode=manual` + 本地 RPC 地址/Secret 后，弹窗正常在线并显示已有任务，不依赖 Native Host | `edge-manual-fallback-connected.png` |
| 旧 1.1.1 扩展 + 新 1.2.0 引擎（手动 Secret） | 在线，正常读取升级后保留的暂停任务 `legacy-paused.bin`，无 pageerror | `edge-old111-ext-new120-engine.png` |
| 新 1.2.0 扩展 + 旧 1.1.1 引擎（手动兼容） | 在线，正常读取暂停任务，无 pageerror | `edge-new120-ext-old111-engine.png` |

- 开发用固定 key 和 `tools\Register-DevHost.ps1` 仅用于隔离验收；测试结束时删除 `.dev` HKCU 注册键和开发扩展，不注册生产 host。
- 真实 Edge 测试启用了 `--no-proxy-server`，使用独立 profile；未更改系统代理/VPN/远程控制软件。

## 5. 安装程序隔离测试（TestBuild）

测试源：`dist\test\FastDownload-1.2.0-Setup-x64-test.exe`；每个场景使用 `%TEMP%\opencode\fd-setup-test` 下的独立目录、独立 RPC 端口（16850–16880）与隔离 `--startup` 测试状态；不会写入真实生产 Native Host/Run 键。

| 场景 | 步骤 | 结果 |
|---|---|---|
| 全新安装 | 空目录静默安装，`/PORT=16850 /TASKS=startup` | 退出码 0；安装树完整（Manager/NativeHost/bin aria2/config template/extension/docs/licenses/patches/source）；`install-manifest.json` 版本 1.2.0；引擎 RPC 16880/16850 实测 1.37.0 在线；Secret 64 位随机且 `aria2.conf`/`secret.txt` 仅当前用户可访问；`.test-state` 记录 Native Host 注册指向 `native-host\com.fastdownload.bridge.json` 且 `allowed_origins` 仅官方 ID；启动测试状态已启用 |
| 从 1.1.1 升级 | 用官方 1.1.1 ZIP 安装器在隔离目录生成真实 1.1.1 安装；启动 1.1.1 引擎并加入暂停任务 `841f5bd5ca7d19b4`；运行 1.2.0 TestBuild 指向同一目录/端口 16860 | 退出码 0；版本变为 1.2.0；Secret、`aria2.conf` 自定义标记/max-tries、会话文件哈希均未改变；用户下载目录已有文件保留；升级后暂停任务 GID 仍存在；Native Host/启动测试状态已建立 |
| 从 1.1.0 升级 | 用官方 1.1.0 ZIP 安装包生成隔离 1.1.0 安装，启动并加入暂停任务 `9bd38c4eeb58d181`；运行 1.2.0 TestBuild 端口 16861 | 退出码 0；版本 1.2.0；Secret/config/session 哈希不变；用户文件保留；暂停任务仍在；旧官方 aria2 1.37.0 被 1.2.0 安装包内 patched 1.37.0 替换并通过 RPC |
| 修复（覆盖安装） | 在已升级 1.2.0 的 1.1.1 来源目录再次运行 TestBuild 端口 16860 | 退出码 0；版本 1.2.0；Secret/config/session 哈希不变；暂停任务 `841f5bd5ca7d19b4` 仍在 |
| 全新安装失败回滚 | 空目录运行 TestBuild，`/FAULT=after-register`（引擎启动后、注册后故障注入） | 新目录被删除；无残留测试注册/启动状态、无遗留 1.2.0 卸载项；`setup-state.json` `RolledBack=true`；Setup 静默退出；无新增受管 aria2 进程 |
| 升级失败回滚（1.1.1） | 隔离 1.1.1 目录运行中（端口 16862、暂停任务 `0b9ab855a5a2fabc`）运行 TestBuild `/FAULT=after-register` | 恢复版本 1.1.1；1.2.0 Manager/NativeHost/test-state/Uninstaller 不残留；旧引擎恢复在线（16862，aria2 1.37.0）；暂停任务 GID 仍在；用户下载文件保留；`RolledBack=true` |
| 安全卸载（默认保留数据） | 全新安装后运行 `unins000.exe /VERYSILENT`（无删除数据开关） | 退出后 Manager/NativeHost/bin/extension/docs 等程序文件与卸载器移除；`config\secret.txt`、`config\aria2.conf`、`data\session.txt`、测试下载目录及用户文件保留；Native Host/启动测试状态已清理；对应 aria2 进程停止；HKCU 测试卸载项移除 |
| Manager 清理用户数据路径（真实升级后的边界加固） | 对隔离安装直接调用 `FastDownload.Manager.exe uninstall-cleanup --remove-data --isolated-test`；配置 `dir=` 指向外部自定义下载目录，并在 `config/`、`data/`、`test-downloads/` 放入模拟用户文件 | 返回 0；仅已知 FastDownload 配置/会话/日志/Native Host/启动测试状态被清理；外部自定义下载目录文件、`test-downloads` 文件以及放在 `config/`、`data/` 内的未知用户文件全部保留；不再递归删除整个 `config/`/`data/`。卸载器交互式“是/否”提示未自动化点击 |

说明：卸载器静默模式始终保守保留配置/历史；交互式卸载才会询问是否同时删除设置和历史。测试中曾尝试通过自定义静默参数/env 驱动物化删除路径，但 Inno 卸载器多阶段参数传递未按预期保留，最终未将其计为自动化通过项；该路径由 Manager 直接调用验证，建议正式发布前在干净环境补一次交互式卸载实测。

## 5.1 代理策略迁移专项验证（正式升级前发现并修复）

首次只读核验发现正式 1.1.1 正以 `config\proxy.json` 的 `auto` 模式跟随系统代理运行（旧实现由 PowerShell 7 watcher 维护）。1.2.0 初版候选若直接替换会丢失该代理策略，因此升级前增加了最小 .NET 实现并重新生成候选包：

- 隔离目录加载 `proxy.json` `auto`：Manager 检测到本机系统代理（`127.0.0.1:24982`、本地代理端口 TCP 健康），启动 aria2 时应用代理参数；首个 `runtime-state.json` 为 `state=proxy, mode=auto, source=system`，aria2 `getGlobalOption` 的 `http-proxy`/`https-proxy` 与目标一致；仅一个 aria2 与一个 `proxy-watch` 进程。
- 运行中将隔离 `proxy.json` 改为 `direct`：watcher 在任务为空时通过 `aria2.changeGlobalOption` 切换为直连，`runtime-state.json` 变为 `state=direct, mode=direct`，`getGlobalOption` 代理为空，引擎 PID 与 watcher PID 保持不变（未重启）。
- 再改回 `auto`：watcher 自动恢复系统代理，`state=proxy`，引擎 PID 仍不变。
- `Manager stop` 后受管 aria2 与 proxy-watch 均退出，仅保留本机正式 1.1.1 的原始 aria2 进程（PID 33644）。
- 该修复仅使用 Windows 自带 .NET Framework 4.8 与系统管理/回环接口，不要求 PowerShell 7，不修改系统代理/VPN 配置。正式 1.1.1 的 `runtime-state.json` 显示 `proxy/auto/system`，新实现与该现场状态一致。

## 6. 权限与网络边界验证

- `extension/manifest.json` 对比 1.1.1：静态权限仅新增 `nativeMessaging`；`host_permissions` 仍为 `http://127.0.0.1/*` 与 `http://localhost/*`；`optional_permissions` 仍为 `downloads`、`webRequest`；无 `externally_connectable`、`web_accessible_resources`、`content_scripts`、遥测或远程脚本。
- `Test-Manifest`、`Test-StaticImports` 验证无 `<all_urls>`、无新增全站/历史/Cookie/Tabs 权限；Native Host 安全测试验证命令白名单与 origin 拒绝。
- 安装/测试未修改系统代理、VPN、RustDesk、防火墙、SmartScreen/Defender；未购买证书或服务。
- 隔离安装的 RPC 使用非默认测试端口（16850+），避免干扰本机正式 1.1.1 的 6800 端口；正式配置模板保持 `rpc-listen-all=false`、`rpc-allow-origin-all=false`、端口 6800。

## 7. 缺陷与修复记录

1. Inno 6.7 的 `[Run]` 执行 URL 标志拼写为 `shellexec` 而非 `shellexecute`；首次编译失败后修正并成功出包。
2. 安装失败弹窗在 `/SUPPRESSMSGBOXES` 下仍阻塞静默测试；改为 `SuppressibleMsgBox` 后静默失败路径退出正常。
3. 全新安装失败后 Inno 卸载注册项可能孤立；回滚增加按 `InstallLocation` 精确清理 1.2.0/测试 AppId 的孤立项，并在升级回滚后目录无 `unins000.exe` 时同样清理。
4. 旧版本扩展已有手动 Secret 但本机 RPC 离线时，首次引导曾隐藏已有历史；调整为旧凭据存在时保留经典离线界面与历史读取，修复 `Test-History-UI` 回归（6/6 通过）。
5. Native Host `connect` 响应去除多余 `command` 字段，测试验证不暴露额外能力信息。
6. 早期测试构建未清理测试 `.test-state\startup.json`；更新安装后的最终清理逻辑在 TestBuild 中验证通过；移除数据路径的特殊卸载器参数未可靠保留，已如实列为未自动化覆盖并改由 Manager 直接调用验证。
7. 真实 1.2.0 升级后的卸载复审发现 `remove-data` 会递归删除整个 `config\`/`data\`，理论上可能误删用户放入这些路径的文件或自定义下载目录；已改为固定文件名清理已知配置/会话/日志，保留任何未知用户文件与所有下载目录，并在隔离目录验证通过后重新生成候选包。

## 8. 测试结论

- 隔离环境可验证的安装、升级、修复、回滚、自动连接、首次引导、手动兼容、权限边界与核心下载功能回归均通过。
- **不得宣称“干净 Windows 环境全部通过”**：当前主机不是干净系统，且 Release 安装器未在本机默认路径执行；正式发布前需在干净 Windows 10 1903+/11 普通用户环境补测全新安装、无 PowerShell 7 环境、交互式卸载和真实开机自启，并取得本机升级/发布授权。
