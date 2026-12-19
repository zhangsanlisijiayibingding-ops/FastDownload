# FastDownload 1.2.0 新增组件许可证与分发说明

本补充说明与根目录 `LICENSE`、`THIRD_PARTY_LICENSES.md`、`licenses/` 及 `SOURCE-AND-BUILD.md` 一同适用；不改变原有第三方组件的许可证。

| 组件 | 来源/版本 | 许可证 | 分发方式与义务 |
|---|---|---|---|
| FastDownload Manager / Native Host（C#） | 本项目 `native/FastDownload.Core.cs`、`FastDownload.Proxy.cs`、`FastDownload.Manager.cs`、`FastDownload.NativeHost.cs` | MIT（与本项目 `LICENSE` 一致） | 随安装包和源码包分发；保留 MIT 版权与许可声明 |
| Inno Setup | `jrsoftware/issrc` 6.7.4，官方安装包 SHA-256 `a549929319f9120716677c685535ca4671e4b937b5fdc87e2585f32d8eb30e8c` | Inno Setup License（允许免费/商业使用、修改与再分发；须保留版权/网址声明，修改版须明确标注） | 仅作为构建工具使用，编译器本身不随产品分发；生成的 `Setup.exe` 内含 Inno Setup 运行时，保留其版权/网址信息，许可证全文见 `licenses/inno-setup/LICENSE.txt` |
| 简体中文语言文件 | Inno Setup 仓库 `Files/Languages/ChineseSimplified.isl`（blob `d0d44258f51aa3127fc0d1167a7c8be328a9bdcf`） | 随 Inno Setup 分发（见 Inno Setup License；翻译维护者 Zhenghan Yang） | 文件头部版权/翻译说明保留在 `installer/assets/ChineseSimplified.isl` |
| .NET Framework 4.8 | Microsoft Windows 10 1903+/Windows 11 系统组件 | Microsoft .NET Framework 许可（系统组件） | 不随安装包重新分发；C# 组件只调用系统自带 .NET Framework 4.8 |
| FastDownload-patched aria2 1.37.0 | `fastdownload-patched`，SHA-256 `79CB8706019AE0BE40D33AEB81A943ECEFDCD4F9AB9FAB675AC97E131991F389` | GNU GPL v2 或更高版本（GPL-2.0-or-later）及相关第三方许可证 | 未重新编译；随安装包/备用 ZIP 提供二进制、对应源码归档 `source/aria2-1.37.0-fastdownload-phase1244.tar.gz`、补丁 `patches/`、构建说明、SBOM 与 `licenses/` 全部许可证 |
| Node.js 22+ | 开发/测试运行时 | MIT | 仅测试/开发使用，不随安装包分发 |
| PowerShell 7.6 | 旧版 ZIP/脚本备用安装与构建脚本 | MIT | 构建脚本与旧 ZIP 备用路径使用；新版图形安装器、Manager 与 Native Host 不要求也不调用外部 PowerShell 7 |

1.2.0 未引入 Electron、Go、Rust、React/Vue 或第三方 .NET NuGet 运行时依赖；安装器不包含任何远程加载脚本、遥测 SDK 或代码签名证书。
