# FastDownload 1.1.0 发布说明

发布日期：2026-12-18

FastDownload 是一个完全本地运行的浏览器下载管理器：Microsoft Edge / Chrome Manifest V3 扩展提供中文界面，本机 aria2 1.37.0 负责下载。扩展通过仅回环的 JSON-RPC (`http://127.0.0.1:6800/jsonrpc`) 与本机 aria2 通信，使用安装器生成的随机 RPC Secret。

## 系统要求

- Windows 10/11 x64
- PowerShell 7.6 LTS（运行安装/启停脚本需要；Windows 不自带）
- Microsoft Edge 120+ 或 Chrome 120+（本版本商店发布面向 Microsoft Edge）
- 普通用户需安装配套 Windows 安装包 `FastDownload-1.1.0-windows-x64-installer.zip`；扩展本身不包含 aria2，二者需配套使用。

## 安装与更新

1. 解压 `FastDownload-1.1.0-windows-x64-installer.zip`，双击 `Install-FastDownload.cmd`（或使用 PowerShell 7 运行 `scripts\Install-FastDownload.ps1`）。安装器会校验并安装内置的 FastDownload-patched aria2 1.37.0，安装到 `%LOCALAPPDATA%\FastDownload`，注册当前用户自启任务并启动本机 aria2。
2. 在 Microsoft Edge 扩展商店安装或更新 FastDownload 1.1.0（Store ID `0RDCKF410B1K`）。
3. 在扩展设置页粘贴安装器生成的 RPC Secret（可用 `Show-Secret.ps1` 复制到剪贴板，不显示在终端），点击“测试连接”并保存。

## 1.1.0 主要变更

- 站点授权（可选）：仅在本地 `chrome.storage.local` 保存用户配置的 HTTPS 站点与 Bearer Token；默认精确 origin，同站子域名需显式勾选；自定义认证请求头模式禁用。Token 不写入 URL、历史、状态或日志，aria2 永不接收 Token。
- 匿名优先的 Range 预检（`Range: bytes=0-0`，`credentials: omit`）：公开文件不发送 Token；需要认证时只由扩展向配置站点发送 Bearer Token；跨域重定向只把不含凭据的最终 HTTPS 签名地址交给 aria2；同源直接返回认证文件时拒绝交给 aria2 并回退浏览器原生下载。
- 外部 CDN 兼容：可选 `webRequest` 仅在扩展自身预检期间惰性安装 HTTPS 监听，严格匹配待观察 URL/多跳链与扩展 `initiator`，预检结束立即移除；发现实际 CDN 域名后只请求精确 `https://<host>/*` 权限，不申请所有网站访问权限；失败时保留浏览器原生下载回退。
- 细化错误分类：缺少站点权限、未启用 CDN 检测、缺少 CDN 域名权限、原站 401/403、跨域签名过期、登录/HTML 页面、网络错误（含 `net::ERR_*`）、超时与经脱敏的内部异常。
- 自动会话快照刷新：终态通知和周期历史同步后，仅在 aria2 `active`/`waiting`/`paused` 队列全部为空时调用 `aria2.saveSession`，清除已完成任务可能残留的过期签名 URI；存在未完成任务时严格跳过，保留断点续传、控制文件、stopped 历史与已完成文件。
- 安全与权限：浏览器扩展静态权限保持最小（`contextMenus`、`storage`、`alarms`；静态 host 仅本机回环）；`downloads`、`webRequest` 和站点/CDN host 权限均为可选且按用户手势与精确 origin 请求；`data` 目录、session、日志及备份仅当前 Windows 用户可访问；安装包内置未签名 aria2 同时附带对应源码、补丁、许可证、SBOM 与构建说明。
- 修复 `background.js` 缺少 `redactText` 导入导致的运行时 `ReferenceError`，并增加静态导入检查及真实 Edge 异常路径回归。

## 配套下载引擎与兼容性

- 内置下载引擎：FastDownload-patched aria2 1.37.0（上游 `02f2d0d8472b3c38c29b4dba8c75ebd5fdd2899a` + write-cache/`changeUri` 生命周期修复）。
- 二进制 SHA-256：`094F77495F474929C19902EFA0CBF4406EDF3331CF51FD1A363DBC5713592864`（11,346,432 字节，`NotSigned`）。
- 核心补丁 SHA-256：`2F35C9A39D15AA2B6E2EA954CFA6CCA0AB72F6C964DE90D584A158C7D61F32FF`。
- 对应源码归档、补丁、构建脚本、许可证与依赖清单随安装包和源码包提供（见 `SOURCE-AND-BUILD.md`、`THIRD_PARTY_LICENSES.md`、`licenses/`、`patches/`、`source/`、`sbom.cdx.json`）。
- **未签名风险**：内置 `aria2c.exe` 没有代码签名（Authenticode `NotSigned`，未购买或伪造证书）；Windows SmartScreen 可能提示未签名。请通过发布包 `SHA256SUMS.txt` 校验完整性并阅读 `docs/UNSIGNED-BINARY-NOTICE.md`。

## 隐私与数据

- 不收集遥测、广告标识、账户数据或浏览历史，不出售用户数据，无远程脚本/CDN。
- 设置、历史、站点授权及临时任务状态保存在本机扩展存储或本机 aria2 数据目录；带签名的下载 URL 在扩展持久化/状态/错误/界面展示层脱敏。
- 完整权限与隐私说明见 `docs/PRIVACY-PERMISSIONS.md`。
