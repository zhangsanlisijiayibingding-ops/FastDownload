# 第三方组件与许可证清单

FastDownload 的应用代码采用 MIT License（见 [LICENSE](LICENSE)）。FastDownload 源码仓库
本身**不包含** aria2 二进制，也不包含第三方 JavaScript 框架或远程脚本；正式 Windows
安装包内置 FastDownload-patched aria2 1.37.0 二进制，并随包提供对应源码归档、补丁、
构建脚本、许可证文本、SBOM 与构建说明。

## 运行时组件

| 组件 | 版本/来源 | 许可证 | 分发方式 |
| --- | --- | --- | --- |
| aria2（FastDownload-patched） | 1.37.0 + Phase 12.4.4 write-cache/`changeUri` 修复 + Content-Disposition 百分号解码修复（上游 `02f2d0d8472b3c38c29b4dba8c75ebd5fdd2899a` + 本地补丁） | GNU GPL v2 或更高版本（GPL-2.0-or-later） | 随 `FastDownload-1.1.1-windows-x64-installer.zip` 的 `payload\aria2c.exe` 分发；对应源码、补丁与构建脚本随安装包/源码包提供 |
| Node.js | 22+，仅测试/开发使用 | MIT | 开发者自行安装，不随包分发 |
| PowerShell | 7.6 LTS，运行安装/启停脚本 | MIT | 用户自行安装，不随包分发 |
| Google Chrome | 当前稳定版，可选宿主 | 专有软件 | 用户自行安装 |
| Microsoft Edge | 当前稳定版，可选宿主 | 专有软件 | 用户自行安装 |

### aria2（FastDownload-patched 1.37.0）

- 上游：<https://github.com/aria2/aria2>，tag `release-1.37.0`，commit `02f2d0d8472b3c38c29b4dba8c75ebd5fdd2899a`
- 二进制：`payload\aria2c.exe`，大小 `11,346,432` 字节，SHA-256：
  `79cb8706019ae0be40d33aeb81a943ecefdcd4f9ab9fab675ac97e131991f389`
- 签名状态：`NotSigned`（未购买、未伪造代码签名证书）；详见 `docs\UNSIGNED-BINARY-NOTICE.md`
- 核心修复补丁：`patches\phase1244-core-fix.patch`，SHA-256
  `3400405501a60da7cff5222b895870717046eb0316401745485ed0985ad03c79`
- 对应源码归档：`source\aria2-1.37.0-fastdownload-phase1244.tar.gz`，SHA-256
  `0D45F4862C06D618BF6A301B55C21B1E4A060F77BA190F0EAA3E04D577E99BE2`
- 构建脚本/说明：`build-phase1245-rc-mingw64.sh`、`SOURCE-AND-BUILD.md`；SBOM：`sbom.cdx.json`
- 许可证文本：`licenses\aria2\COPYING`、`licenses\aria2\LICENSE.OpenSSL` 及其他依赖许可证目录。
- GPL 合规：任何再分发内置二进制必须附带对应源码归档/补丁/构建脚本与许可证，或提供有效的书面源码获取要约；`SOURCE-AND-BUILD.md` 说明构建参数与依赖版本。
- 若直接运行源码目录且没有 `payload\aria2c.exe`，安装器回退下载官方 aria2 1.37.0
  Windows x64 资产 `aria2-1.37.0-win-64bit-build1.zip`，官方 zip SHA-256
  `67d015301eef0b612191212d564c5bb0a14b5b9c4796b76454276a4d28d9b288`。

## 开发/测试依赖

- **Node.js**：测试脚本使用内置 `http`、`fs`、`child_process`、`WebSocket` 等模块，不使用 npm 包。
- **PowerShell 7.6 LTS**：脚本使用内置 cmdlet 与 .NET 加密随机数。
- **Edge / Chrome**：仅作为扩展宿主；扩展使用标准 Manifest V3 API。
- 测试中访问的 Cloudflare、GitHub Release、httpbin 等是公开测试服务，不是项目依赖。

## 无第三方前端资源

- 无 React/Vue/jQuery 等框架。
- 无远程 CDN 脚本、远程字体、广告 SDK 或统计 SDK。
- 图标由本项目生成；界面截图由本项目生成。
- 扩展源码中没有第三方 JavaScript 包。

## 许可证兼容性说明

- 本项目 MIT 代码与 aria2 的 GPL v2 二进制是**进程级独立**关系：扩展和脚本通过本机
  JSON-RPC 调用 aria2，不链接 aria2 代码。
- 正式 Windows 安装包包含 aria2 二进制，已同时提供对应源码归档、补丁、构建脚本、
  许可证文本与 SBOM，以履行再分发义务。源码归档与安装包一起分发或按发布页面说明提供。
- 第三方组件清单与版本详见 `DEPENDENCIES.md`、`DEPENDENCY-SECURITY.md` 与 `sbom.cdx.json`。

如发现遗漏的第三方组件，请通过仓库安全渠道联系维护者。
