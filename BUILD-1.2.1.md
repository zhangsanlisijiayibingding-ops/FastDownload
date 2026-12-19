# FastDownload 1.2.1 构建说明

本说明覆盖 1.2.1 Windows 图形安装程序与本机组件；aria2 对应源码、补丁和 GPL/第三方合规构建说明见 `SOURCE-AND-BUILD.md`。

## 1. 构建环境

- Windows 10 1903+ / Windows 11 x64。
- Windows 自带 .NET Framework 4.x C# 编译器 `C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe`（运行时使用系统自带 .NET Framework 4.8）。
- Inno Setup 6.7.4 或更高版本（本版本以 6.7.4 验证；官方安装包 SHA-256 `a549929319f9120716677c685535ca4671e4b937b5fdc87e2585f32d8eb30e8c`）。编译器不随产品分发，用户无需安装 Inno Setup。
- PowerShell 7（仅旧 ZIP/脚本备用安装路径需要；编译后的 Manager/NativeHost/Setup 运行时不依赖 PowerShell 7）。
- Node.js 22+（仅扩展单元/静态/集成测试使用，不随产品分发）。
- 1.1.1 官方安装包中的 `payload/aria2c.exe`（SHA-256 `79CB8706019AE0BE40D33AEB81A943ECEFDCD4F9AB9FAB675AC97E131991F389`），或通过 `-Aria2Path` 指定相同二进制的路径。1.2.1 **不重新编译或替换 aria2**。

## 2. 编译 C# 组件

```powershell
pwsh -NoProfile -ExecutionPolicy Bypass -File .\installer\build-native.ps1 -Configuration Release
```

输出到 `native\dist\`：

- `FastDownload.Manager.exe`（WinExe）：安装/升级/修复/回滚、服务管理、ACL、代理 watcher、启动项幂等写入、Native Host 注册与卸载清理。
- `FastDownload.NativeHost.exe`：生产 Native Messaging Host，仅允许官方 Edge 扩展 ID `mfcdlgoeofmeagflclgafbfbfclbhaio` 与固定命令 `status`/`connect`/`start`/`repair`。
- `FastDownload.NativeHost.Dev.exe`：开发主机（独立注册名与固定开发扩展 ID，不进入生产安装包）。

源码：`native/FastDownload.Core.cs`、`native/FastDownload.Proxy.cs`、`native/FastDownload.Manager.cs`、`native/FastDownload.NativeHost.cs`。不依赖 NuGet 或额外 .NET 运行时，只引用 .NET Framework 自带程序集。

测试构建使用 `-Configuration Test`（Manager 带 `TEST_BUILD`，支持隔离存储/故障注入）；最终发布不得使用 Test 版二进制。

### 2.1 1.2.1 原生修复点

- `AppVersion = "1.2.1"`；`install-manifest.json` 输出 `extension-1.2.1` 快照路径与 `FastDownload-1.2.1-Setup-x64`。
- `RegisterStartup(bool enabled)` 改为幂等：真实注册表中，启用且 `HKCU\...\Run\FastDownload` 已等于目标命令时直接返回；禁用且值不存在时直接返回。仅当需要变化时写/删注册表。
- TestBuild 的隔离路径 `.test-state/startup.json` 增加 `writes` 计数，仅用于验证“相同值不重复写入”；不进入生产 manifest。

## 3. 编译图形安装包

```powershell
pwsh -NoProfile -ExecutionPolicy Bypass -File .\installer\build.ps1 -Configuration Release -InnoCompiler "C:\Program Files (x86)\Inno Setup 6\ISCC.exe"
```

若本机未安装 Inno Setup，可下载官方 6.7.4 安装器并校验上述 SHA-256 后，以 `/PORTABLE=1 /VERYSILENT /SUPPRESSMSGBOXES /NORESTART /DIR=<临时目录>` 便携解压，再用 `-InnoCompiler` 指向解压目录中的 `ISCC.exe`。

脚本会：

1. 调用 `build-native.ps1` 生成 Release 原生组件。
2. 重建 `build\staging\`：校验并复制 aria2c.exe、管理器/Native Host、配置模板、扩展、脚本、文档、测试、许可证、补丁、aria2 对应源码与 SBOM。
3. 检查暂存 `extension\manifest.json` 版本为 `1.2.1` 且含 `nativeMessaging`、`native-config.js` 使用生产 host 名。
4. 使用 `installer\FastDownload.iss` 编译 `dist\FastDownload-1.2.1-Setup-x64.exe`。

构建说明：

- 本版本最终发布基准安装包 SHA-256：`1efe9d3b9ff84de951942a0eb34d087d03e0703b73b5db54d6d0bf9addba4ea8`（10,084,754 字节）。仅当 1.2.1 源文件/脚本/内嵌文档未变时才能复现同一哈希；发布后不要为同一版本重建并覆盖 Release 附件。
- `installer\FastDownload.iss` 关键设置：
  - `PrivilegesRequired=lowest`：以普通用户权限运行，写入 `%LOCALAPPDATA%` 与 HKCU 应用注册项。
  - `UsePreviousTasks=yes`：升级/修复恢复上次任务选择。
  - `[Tasks]` 的 `startup` 任务不带 `checkedonce`：修复 1.2.0 升级时把已选启动项强制取消的问题。
  - `CloseApplications=no` 且 `RestartApplications=no`：不让 Inno RestartManager 去关闭无法响应关闭消息的 `FastDownload.Manager.exe proxy-watch` / `aria2c.exe`；统一由 `PrepareToInstall` 调用 `Manager.exe prepare` 停止代理守护、保存会话并关闭本安装目录的受管 aria2，失败则由 `Manager.exe rollback` 恢复。
  - 安装器/C# 组件未代码签名，SmartScreen 可能提示未知发布者。

## 4. 生产扩展 ZIP 与开发扩展

生产扩展源位于 `extension\`（`manifest.json` 版本 `1.2.1`，权限/主机权限与 1.2.0 相同）。发布用 ZIP 必须保持 `manifest.json` 在压缩包根目录，不包含开发 `key`：

```powershell
Compress-Archive -Path .\extension\* -DestinationPath .\dist\FastDownload-1.2.1-edge-extension.zip -Force
```

本地开发扩展使用固定开发 ID，不用于正式安装包：

```powershell
pwsh -NoProfile -ExecutionPolicy Bypass -File .\tools\Build-DevExtension.ps1
```

开发 Native Host 可通过 `tools\Register-DevHost.ps1` 注册到 `com.fastdownload.bridge.dev`，测试后用 `tools\Unregister-DevHost.ps1` 移除。

## 5. ZIP 备用安装包

`FastDownload-1.2.1-windows-x64-zip-installer.zip` 保留旧 PowerShell 7.6 ZIP/脚本安装路径作为备用：解压后以 PowerShell 7 运行 `scripts\Install-FastDownload.ps1` 或 `Install-FastDownload.cmd`。该备用路径不注册生产 Native Host，不包含图形安装器的自动连接/回滚/修复向导；普通用户应使用正式图形安装程序。

## 6. 测试

```powershell
node tests\Test-Release-1.2.1.mjs
node tests\Test-Manifest.mjs
node tests\Test-StaticImports.mjs
node tests\Test-NativeOnboarding.mjs
node tests\Test-ChecksumOptions.mjs
node tests\Test-AdaptiveController.mjs
node tests\Test-FilenameAndTime.mjs
node tests\Test-BackgroundMock.mjs
node tests\Test-Privacy.mjs
node tests\Test-Verification.mjs
node tests\Test-History.mjs
node tests\Test-Session-Snapshot.mjs
node tests\Test-HttpResume.mjs
node tests\Test-LinkRefresh.mjs
node tests\Test-AutoIntercept-Mock.mjs
node tests\Test-History-Background.mjs
node tests\Test-History-UI.mjs
node tests\Test-Popup-Verification-Sync.mjs
pwsh -NoProfile -ExecutionPolicy Bypass -File .\tests\Test-Installer-Lifecycle.ps1
```

测试结果与限制见 `docs/TEST-REPORT-1.2.1.md`；最终发布验收与证据见交付目录的 `FINAL-ACCEPTANCE-REPORT-1.2.1.md` 与 `evidence/release-1.2.1/`。
