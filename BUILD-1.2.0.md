# FastDownload 1.2.0 构建说明

本说明覆盖 1.2.0 新增的 Windows 图形安装程序与本机组件；aria2 对应源码、补丁和 GPL/第三方合规构建说明见 `SOURCE-AND-BUILD.md`。

## 1. 构建环境

- Windows 10 1903+ / Windows 11 x64。
- Windows 自带 .NET Framework 4.x C# 编译器：
  `C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe`（仅编译时需要；运行时使用系统自带 .NET Framework 4.8）。
- Inno Setup 6.7.4 或更高版本（官方下载；本版本以 6.7.4 验证，官方安装包 SHA-256 `a549929319f9120716677c685535ca4671e4b937b5fdc87e2585f32d8eb30e8c`）。构建机需安装编译器；分发的 `FastDownload-1.2.0-Setup-x64.exe` 已包含 Inno Setup 运行时，不要求用户安装。
- PowerShell 7（仅构建脚本需要；生成的产品 Manager/NativeHost/Setup 不依赖 PowerShell 7）。
- Node.js 22+（仅运行扩展单元/静态/兼容测试使用，不随产品分发）。
- 1.1.1 官方安装包中的 `FastDownload-1.1.1/payload/aria2c.exe`（SHA-256 `79CB8706019AE0BE40D33AEB81A943ECEFDCD4F9AB9FAB675AC97E131991F389`），或通过 `-Aria2Path` 指定相同二进制的路径。本版本不重编译 aria2。

## 2. 构建本机 C# 组件

```powershell
pwsh -NoProfile -ExecutionPolicy Bypass -File .\installer\build-native.ps1 -Configuration Release
```

生成到 `native\dist\`：

- `FastDownload.Manager.exe`：WinExe，管理引擎/配置/ACL/代理 watcher/Native Host 注册/卸载清理。
- `FastDownload.NativeHost.exe`：生产 Native Messaging Host，编译期仅允许官方 Edge 扩展 ID。
- `FastDownload.NativeHost.Dev.exe`：仅开发用 Host，编译期仅允许固定开发扩展 ID。

源码：`native/FastDownload.Core.cs`、`native/FastDownload.Proxy.cs`、`native/FastDownload.Manager.cs`、`native/FastDownload.NativeHost.cs`。不引入 NuGet/第三方 .NET 包，仅引用 .NET Framework 自带程序集（`System`、`System.Core`、`System.Web.Extensions`、`System.Security`、`System.Management`）。

测试构建可运行 `-Configuration Test`：Manager 以 `TEST_BUILD` 编译，额外支持隔离测试 AppId/故障注入/测试状态重定向；测试构建不用于生产分发。

## 3. 构建图形安装程序

```powershell
pwsh -NoProfile -ExecutionPolicy Bypass -File .\installer\build.ps1 -Configuration Release -InnoCompiler "C:\Program Files (x86)\Inno Setup 6\ISCC.exe"
```

脚本会：

1. 调用 `build-native.ps1` 编译 Release 本机组件；
2. 组装 `build\staging\`：bin/aria2c（校验 SHA-256）、配置模板、Manager/NativeHost、extension、脚本、文档、许可证、补丁、aria2 对应源码、SBOM；
3. 使用 `installer\FastDownload.iss` 调用 `ISCC.exe` 生成 `dist\FastDownload-1.2.0-Setup-x64.exe`。

发布说明：

- 最终发布基准安装包 SHA-256：`947758692fca590df519f58fc168a960d51128df5953c083ac438c841845a5eb`（10,065,731 字节）。仅当 1.2.0 源文件/脚本/文档未变时才能复现同一哈希；发布后不要为同一版本重建并覆盖 Release 附件。
- `installer\FastDownload.iss` 默认 `PrivilegesRequired=lowest`，写入 HKCU 与 `%LOCALAPPDATA%`，不请求管理员权限；不签名、不关闭 SmartScreen。

## 4. 构建扩展 ZIP 与开发扩展

生产扩展源位于 `extension\`（`manifest.json` 版本 1.2.0，仅新增 `nativeMessaging`）。发布用 ZIP 应保持 `manifest.json` 在压缩包根目录，不包含开发 `key`；示例：

```powershell
Compress-Archive -Path .\extension\* -DestinationPath .\dist\FastDownload-1.2.0-edge-extension.zip -Force
```

本地开发扩展（独立固定开发 ID `mdepjigkckcbbhihcngihnhbdlcfpieo`，不含于发布安装包）：

```powershell
pwsh -NoProfile -ExecutionPolicy Bypass -File .\tools\Build-DevExtension.ps1
```

开发 Native Host 仅通过 `tools\Register-DevHost.ps1` 注册独立的 `com.fastdownload.bridge.dev` 键；测试后运行 `tools\Unregister-DevHost.ps1` 移除。不要将开发 key、开发扩展或 `.dev` 清单加入生产发布资产。

## 5. 备用 ZIP 安装包

`FastDownload-1.2.0-windows-x64-zip-fallback.zip` 保留旧 PowerShell 7.6 ZIP/脚本安装路径作为备用：解压后以 PowerShell 7 运行 `scripts\Install-FastDownload.ps1` 或 `Install-FastDownload.cmd`。该备用路径不注册生产 Native Host，自动连接需使用图形安装程序或另行注册开发/生产 Host；普通用户应使用正式图形安装程序。

## 6. 测试

```powershell
node tests\Test-Manifest.mjs
node tests\Test-StaticImports.mjs
node tests\Test-NativeOnboarding.mjs
node tests\Test-ChecksumOptions.mjs
node tests\Test-AdaptiveController.mjs
node tests\Test-FilenameAndTime.mjs
node tests\Test-BackgroundMock.mjs
# 其余历史测试见 docs/TESTING.md；Native Host 安全测试需针对隔离安装根目录：
python tests\Test-NativeHost-Security.py <installed-root> <dev-host-exe>
```

测试限制与最新结果见 `docs/TEST-REPORT-1.2.0.md`、`docs/REAL-UPGRADE-REPORT.md`（发布页交付说明中提供本机升级报告副本）。
