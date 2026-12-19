# FastDownload 1.2.1 新增组件许可证与分发说明

本附页与项目根目录 `LICENSE`、`THIRD_PARTY_LICENSES.md`、`licenses/` 及 `SOURCE-AND-BUILD.md` 一同使用，不改变原有第三方组件许可证。

**1.2.1 是稳定性修复版本，未新增、升级或替换任何第三方组件、运行时、下载引擎或字体；未引入 Electron、Go、Rust、React/Vue 或第三方 .NET NuGet 依赖，也未包含远程加载脚本、遥测 SDK 或代码签名证书。** 第三方组件范围、版本、许可证与源码/构建材料与 1.2.0 相同，详见 `THIRD_PARTY_LICENSES-1.2.0-ADDENDUM.md`、`THIRD_PARTY_LICENSES.md`、`licenses/`、`patches/` 与 `source/aria2-1.37.0-fastdownload-phase1244.tar.gz`。

| 组件 | 版本/来源 | 许可证 | 1.2.1 分发/改动说明 |
|---|---|---|---|
| FastDownload Manager / Native Host（C#） | 本项目 `native/*.cs` | MIT（与项目 `LICENSE` 一致） | 源码随源码包分发；安装包内为 .NET Framework 4.8 编译产物，未引入新依赖 |
| Inno Setup | `jrsoftware/issrc` 6.7.4（官方安装包 SHA-256 `a549929319f9120716677c685535ca4671e4b937b5fdc87e2585f32d8eb30e8c`） | Inno Setup License | 仅作为构建期编译器使用，不随产品单独分发编译器；生成的 `FastDownload-1.2.1-Setup-x64.exe` 内含 Inno Setup 运行时与许可信息，完整许可见 `licenses/inno-setup/LICENSE.txt` |
| 简体中文语言文件 | Inno Setup 仓库 `Files/Languages/ChineseSimplified.isl`（blob `d0d44258f51aa3127fc0d1167a7c8be328a9bdcf`） | Inno Setup License（沿用其头部版权/署名说明） | 原样随安装器构建使用，文件头版权/署名保留于 `installer/assets/ChineseSimplified.isl` |
| .NET Framework 4.8 | Windows 10 1903+/Windows 11 自带 | Microsoft .NET Framework 许可（不随产品重分发） | 安装器与 C# 组件只使用系统自带运行时 |
| FastDownload-patched aria2 1.37.0 | `fastdownload-patched`，SHA-256 `79CB8706019AE0BE40D33AEB81A943ECEFDCD4F9AB9FAB675AC97E131991F389` | GNU GPL v2 或更高版本（GPL-2.0-or-later），附第三方组件许可证 | 1.2.1 未重新编译或替换该二进制；安装包/备用 ZIP/源码包继续提供对应源码归档、`patches/`、构建说明、SBOM 与 `licenses/` 全部材料 |
| Node.js 22+ | 开发/测试环境 | MIT | 仅用于构建与测试，不随产品分发 |
| PowerShell 7.6 | 旧版备用 ZIP/脚本安装路径 | MIT | 仅旧 ZIP 备用路径需要；图形安装器、Manager 与 Native Host 不依赖外部 PowerShell 7 |

1.2.1 的 `aria2c.exe`、补丁、对应源码归档、SBOM 与许可证文件均与 1.2.0 保持一致；最终发布资产校验值以 `SHA256SUMS-1.2.1.txt` 为准。
