# FastDownload 1.2.0 技术调研报告

- 调研日期：2026-12-19
- 范围：Windows 图形化安装/升级/回滚、Native Messaging 自动连接、开源下载管理器实现对比
- 结论：采用 **Inno Setup 6.7.4** 生成图形安装程序；运行时桥接与管理组件采用 **.NET Framework 4.8（Windows 10 1903+/11 自带）** 编写，不打包或要求 PowerShell 7；扩展通过 Edge Native Messaging + 精确授权生产 host 自动连接，保留手动 RPC 兼容路径。

## 1. 对比项目与核验信息

以下版本、提交和许可证均于 2026-12-19 通过 GitHub API/仓库源码及官方文档核验。未复制任何许可证不兼容代码；表中的项目仅用于架构与安装机制参考。

| 项目 | 维护状态与核验版本 | 许可证 | 关键源码/机制 | 对 FastDownload 的启示 |
|---|---|---|---|---|
| NSIS | `nsis-dev/nsis` 活跃；`master` 提交 `a96303eae3115221471bb127fa916a13d8bf9ecd`（2026-11-10） | zlib/libpng；bzip2 模块为 bzip2 许可证；LZMA 模块为 CPL 1.0（附静态/动态链接例外） | `Examples/install-per-user.nsi`：`RequestExecutionLevel User`、`SetShellVarContext Current`、HKCU 卸载项、`InstallDirRegKey HKCU`、`WriteUninstaller`；`Docs/src/silent.but` 定义静默安装 | 非管理员按用户安装的成熟模式；但示例脚本没有内置事务回滚，需要完全自行备份/恢复、处理覆盖失败与卸载残留；插件/脚本组合增加维护面 |
| Inno Setup | `jrsoftware/issrc` 活跃；稳定版 `is-6_7_4`（2026-10-28）和 `is-7_1_1`（2026-10-28），预览 `is-7_2_0_0`；`main` 提交 `dc47b555e51186bc4652ca88bbba6dfc04435b43` | Inno Setup License（允许免费及商业使用、修改与再分发；源码再分发保留版权声明，二进制再分发保留版权/网址，修改版需标注） | `Examples/64Bit.iss`：`ArchitecturesAllowed=x64compatible`、`ArchitecturesInstallIn64BitMode=x64compatible`；`Examples/CodePrepareToInstall.iss`：`PrepareToInstall` 事件；`PrivilegesRequired=lowest`；`Files/Languages/ChineseSimplified.isl`（blob `d0d44258f51aa3127fc0d1167a7c8be328a9bdcf`） | 直接提供中文向导、按用户权限安装、自定义目录、卸载器、静默参数、安装日志与 `PrepareToInstall` 回滚挂点；编译器许可证允许发布生成的 Setup，无需支付版税 |
| Gopeed | `GopeedLab/gopeed` 活跃；最新 Release `v2.0.0`（2026-11-25）；`main` 提交 `62ec7a6f618e7eebdc2de658380130bd80a1739c` | GPL-3.0 | `.github/workflows/build.yml` 使用 Inno Setup 生成 Windows 安装器（写入 `setup.iss` 并调用 `iscc.exe setup.iss`，同时复制 `ChineseSimplified.isl`）；PR #1211 “ci(windows): provide standalone installer exe in release assets”（2025-12-29 **已合并**）保留安装器 EXE 作为 Release 资产；浏览器扩展 `GopeedLab/browser-extension` 使用 `@gopeed/rest` 客户端与远程设置，不是 Native Messaging | 下载管理器采用“图形安装器 + 便携 ZIP”双分发是成熟做法；Go/Flutter/WebView 运行时体积大且 GPL-3.0 传染性不适合直接嵌入本项目；其扩展以 REST 接入，说明 Native Messaging 需自行设计严格授权边界 |
| Motrix | `agalwood/Motrix` 活跃；最新 Release `v2.6.1`（2026-12-15）；`main` 提交 `5e87a46779342927ff51c8746238dec15c081dd4`；`LICENSE` 为 MIT（GitHub 自动识别为 Other，文件正文为 MIT） | MIT | `electron-builder.json`：Windows 目标 `nsis` + `zip`，`oneClick:false`、`allowToChangeInstallationDirectory:true`、`deleteAppDataOnUninstall:false`、`perMachine:false`；`build/installer.nsh` 以 `HKCU`/`SHELL_CONTEXT` 管理协议注册，并在卸载宏中删除 Chrome/Edge/Firefox 的 `app.motrix.bridge` Native Messaging 注册键；`packages/native-host/src/caller.rs` 只提取/校验调用方身份形状，allowlist 在下游服务器判定，附有测试；native-host README 说明安装器只注册内置官方扩展 ID，不跟随用户自定义 ID | 按用户 NSIS、安装目录可选、卸载默认保留 AppData、Native Host 注册精确清理、生产/开发身份分离，都值得借鉴；但 Electron + Node + SQLite 运行时约百 MB，依赖和维护面远大于本项目，且其原生主机为 Rust 重实现，不适合直接复用 |
| Prism Launcher | `PrismLauncher/PrismLauncher` 活跃；最新 Release `12.0.0`（2026-12-01）；`develop` 提交 `ca9f06ffbd768a261913b4b8791a84550c901584` | GPL-3.0-only | `program_info/win_install.nsi.in`：NSIS + MUI2，`Unicode true`、`RequestExecutionLevel user`、`InstallDir "$LOCALAPPDATA\Programs\..."`、`InstallDirRegKey HKCU`、`SimpChinese` 等语言、写入 HKCU 卸载键、单独卸载页；`launcher/updater/` 使用独立更新器下载新版本 | 验证了按用户安装、自定义目录、中文界面的可行性；但其 NSIS 脚本没有安装失败事务回滚，更新器与安装器分离；GPL-3.0 代码不适用于直接复制到本项目 |

### 1.1 相关 Issues / PR 核验

- **Gopeed PR #1211**：<https://github.com/GopeedLab/gopeed/pull/1211>，状态 `closed`，`merged=true`，合并时间 `2025-12-29T09:36:27Z`，作者 `r6SHsRLF`，分支 `feat/windows-release-exe` → `main`。变更目的为保留生成的 Windows 独立安装器 EXE 在 Release 资产中，避免发布流程删除它；与本项目“安装器 + 备用方案均为正式交付物”的结论一致。
- 通过 GitHub 搜索 API 对 Motrix/Gopeed/Prism 的安装器 issue 做补充检索时，接口返回 404/未能稳定返回结果；因此本报告不对未读取的 issue 作结论，仅以已读取的源码、PR #1211 与官方文档作为依据。

## 2. Microsoft Edge Native Messaging 官方约束

来源：Microsoft Learn “Native messaging”（页面更新时间 2026-09-02）：<https://learn.microsoft.com/en-us/microsoft-edge/extensions/developer-guide/native-messaging>；协议细节同页引用 Chromium 文档。检索日期 2026-12-19。

1. **扩展权限**：扩展 `manifest.json` 必须声明 `nativeMessaging` 权限；`connectNative` / `sendNativeMessage` 只能在扩展页面或 Service Worker 使用，不能在 content script 直接使用。
2. **Host 清单**：JSON 必须含 `name`、`description`、`path`、`type: "stdio"`、`allowed_origins`。`name` 只能使用小写字母、数字、下划线、点。`allowed_origins` 必须精确列出 `chrome-extension://<扩展ID>/`；Edge 文档明确商店扩展 ID 可能与侧载 ID 不同。
3. **Windows 注册位置**：安装器需创建 `HKCU\SOFTWARE\Microsoft\Edge\NativeMessagingHosts\<name>`（或 HKLM），默认值指向清单完整路径。Edge 搜索顺序先 HKCU 的 Edge、Chromium、Chrome，再 HKLM（含 WOW6432Node）；若 Edge 键存在，后续位置不再查询。
4. **进程与协议**：每个 host 是独立进程，使用 `stdin`/`stdout` 交换 UTF-8 JSON；每条消息前有 32 位 native-endian 长度。官方文档规定 host→browser 单条消息最大 1 MB，browser→host 最大 4 GB；调试输出必须写 `stderr`，不能污染 `stdout`。
5. **调用方身份**：Windows 上 host 第一个参数是调用方 origin（`chrome-extension://<id>/`），并可能附有 `--parent-window=<十进制句柄>`；host 应自行校验 origin，不能只依赖浏览器侧清单。
6. **企业策略**：Edge 的 `NativeMessagingAllowlist` / `NativeMessagingBlocklist` 可阻止主机；安装器不能绕过组织策略。
7. **安全结论**：生产 host 只注册 Edge HKCU 精确键，清单只允许官方 ID；host 运行时再次校验 origin + 参数形状；只暴露固定白名单命令；不提供任意文件/命令接口；secret 仅在已授权 origin 的 `connect` 成功响应中返回。开发测试使用独立 `.dev` host 名称、独立可执行文件和编译期固定开发扩展 ID，不进入生产安装包。

## 3. 安装器方案决策

### 3.1 候选方案

| 方案 | 优点 | 缺点/风险 | 结论 |
|---|---|---|---|
| NSIS | 体积小、按用户安装成熟、脚本可控、zlib 许可证宽松 | 无内置事务回滚；需自行实现备份/恢复、卸载器/注册/安装日志；复杂 UI 与插件增加维护成本；本机未预装 | 作为备选，不采用 |
| Inno Setup 6.7.4 | 官方中文语言文件、标准向导/卸载器、`PrivilegesRequired=lowest`、`PrepareToInstall` 回滚挂点、LZMA2 压缩、日志与静默安装、Gopeed 等采用 | 原生脚本能力有限，复杂逻辑需调用外部 helper；生成的安装器未签名仍会触发 SmartScreen | **采用** |
| electron-builder NSIS（Motrix 模式） | 生态成熟、自动更新 | 需要 Electron/Node 运行时，体积与攻击面大；不适用于当前轻量本机组件 | 不采用 |
| 自研 WinForms 安装器 | 完全可控、无安装器依赖 | 开发/测试成本高，需自建卸载注册、回滚、压缩、向导与可访问性；不够标准 | 不采用 |

### 3.2 运行时与许可

- 管理器和 Native Host 使用 C# 5 语法、.NET Framework 4.x 自带 `csc.exe` 编译，目标为系统自带的 .NET Framework 4.8；不打包 .NET、不下载运行时，无额外运行时许可证/体积问题。
- `aria2c.exe` 原样复用 1.1.1 官方安装包内的 FastDownload-patched aria2 1.37.0（SHA-256 `79CB...F389`），不重写下载核心；其许可证、对应源码归档、补丁、SBOM 随安装器一并交付。
- Inno Setup 6.7.4 官方发布包 SHA-256 已核对为 `a549929319f9120716677c685535ca4671e4b937b5fdc87e2585f32d8eb30e8c`；其生成的安装器按 Inno Setup License 可自由分发应用，无需版税。
- 未引入 Electron、Go、Rust 或 PowerShell 7 运行时进入安装包。

## 4. 1.2.0 架构与安装/回滚设计

1. **Setup（Inno，用户态）**：`PrivilegesRequired=lowest`，默认 `{localappdata}\FastDownload`，中文向导，任务页选择开机启动，完成页可打开 Edge 加载项商店。
2. **安装前 `prepare`**：运行 `{tmp}` 中的 Manager 副本，记录原版本、引擎运行状态、HKCU Native Host/启动项、旧计划任务，停止本安装目录的 aria2，完整快照到 `%LOCALAPPDATA%\FastDownload-SetupBackups\root-<hash>\snapshot`（ACL 限制当前用户）。
3. **文件复制**：Inno 写入程序文件；不携带 `config\aria2.conf`、`config\secret.txt`、`data\session.txt` 等运行时数据，因此升级/修复天然保留配置、历史、任务和用户下载目录。
4. **安装后 `finalize`**：确保配置/Secret、强制 RPC 仅回环、校验 aria2 二进制哈希、启动受管引擎并等待 RPC、注册 Native Host（HKCU Edge 精确键）、按任务写 HKCU Run、移除归本应用所有的旧 `FastDownload aria2` 计划任务、写版本清单。
5. **失败回滚**：`finalize` 任一阶段失败时 Manager 调用 `rollback`，Inno 再次调用幂等回滚；恢复快照文件、HKCU 注册值、旧计划任务 XML，并以直接启动旧 `aria2c.exe` 的方式恢复原运行状态（不依赖 PowerShell 7）。全新安装失败时删除新目录并清理孤立卸载项。安装器在 `DeinitializeSetup` 对“准备完成但未 finalize”的异常退出再次执行回滚。
6. **修复/卸载**：重复运行 Setup 即为修复/升级；卸载器先调用 `uninstall-cleanup` 停止服务、移除 HKCU Native Host/启动项/旧任务，默认保留 config/data，交互式询问是否同时清理设置和历史（不删除用户下载目录）。
7. **ZIP 备用**：保留 1.1.1 的 ZIP/脚本安装方式与离线扩展包；1.2.0 图形安装器不取代其兼容路径。

## 5. 官方来源清单（访问日期 2026-12-19）

- Inno Setup 源码与许可证：<https://github.com/jrsoftware/issrc>、<https://github.com/jrsoftware/issrc/blob/main/license.txt>、`Examples/CodePrepareToInstall.iss`、`Examples/64Bit.iss`、`Files/Languages/ChineseSimplified.isl`
- Inno Setup 6.7.4 Release 资产：<https://github.com/jrsoftware/issrc/releases/tag/is-6_7_4>
- NSIS 许可证与按用户安装示例：<https://github.com/nsis-dev/nsis/blob/master/COPYING>、<https://github.com/nsis-dev/nsis/blob/master/Examples/install-per-user.nsi>
- Gopeed：<https://github.com/GopeedLab/gopeed>、<https://github.com/GopeedLab/gopeed/releases/tag/v2.0.0>、`.github/workflows/build.yml`、PR #1211
- Gopeed 浏览器扩展：<https://github.com/GopeedLab/browser-extension>、`background/index.ts`、`options/components/RemoteSettings.tsx`
- Motrix：<https://github.com/agalwood/Motrix>、<https://github.com/agalwood/Motrix/releases/tag/v2.6.1>、`electron-builder.json`、`build/installer.nsh`、`packages/native-host/README.md`、`packages/native-host/src/caller.rs`
- Prism Launcher：<https://github.com/PrismLauncher/PrismLauncher>、<https://github.com/PrismLauncher/PrismLauncher/releases/tag/12.0.0>、`program_info/win_install.nsi.in`、`launcher/updater/PrismExternalUpdater.cpp`
- Edge Native Messaging：<https://learn.microsoft.com/en-us/microsoft-edge/extensions/developer-guide/native-messaging>
- Edge Native Messaging 策略：<https://learn.microsoft.com/en-us/deployedge/microsoft-edge-policies/nativemessagingallowlist>
