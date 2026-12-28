# Edge 扩展安装、商店更新与本地开发版说明（1.1.1）

> **历史归档（仅适用于 1.1.1）**：本文记录 1.1.1 时期的本地解压扩展、开发测试与回滚方式，**不是 FastDownload 1.2.1 的普通安装或升级流程**。普通用户请阅读 [1.2.1 快速入门](QUICK-START-1.2.1.md) 和 [1.2.1 Windows 安装步骤](INSTALL-WINDOWS-1.2.1.md)：Windows 程序优先从 [Gitee 1.2.1 发布页](https://gitee.com/zhangsanlis-fourth-operation/FastDownload/releases/tag/v1.2.1) 下载，Edge 扩展优先从 [Microsoft Edge 加载项商店](https://microsoftedge.microsoft.com/addons/detail/fastdownload/mfcdlgoeofmeagflclgafbfbfclbhaio) 安装。1.2.1 正式安装器注册的生产 Native Messaging 主机只允许官方商店扩展 ID，自动连接不需要手动复制 RPC Secret；Gitee Release 的扩展 ZIP 只是离线备用，本地解压会得到不同扩展 ID，不能使用该自动连接。

在 1.1.1 时期，普通用户从 Microsoft Edge 加载项商店安装/更新 **FastDownload 1.1.1**（Store ID `0RDCKF410B1K`，扩展 ID `mfcdlgoeofmeagflclgafbfbfclbhaio`）。当时商店版本通过 Edge 自动更新，不需要开发者模式，也不需要手动加载解压目录。本说明同时保留该时期的本地开发版/回滚操作记录，仅在 Microsoft Edge 界面中执行，不直接修改 Edge 配置、不覆盖 LevelDB。

## 1. 商店版更新到 1.1.1

1. 在 Windows 上运行 1.1.1 配套安装包（`Install-FastDownload.cmd` 或 `scripts\Install-FastDownload.ps1`），升级本机 aria2 与安装目录源码；不会清除用户下载文件、历史、RPC Secret 或站点授权。从 1.1.0 升级时，安装器会先备份旧配置，并用新模板生成默认 `remote-time=false` 的 `aria2.conf`。
2. 打开 `edge://extensions`，对商店版 **FastDownload** 点击“检查更新”，或在扩展发布后等待 Edge 自动更新；扩展卡片应显示 **1.1.1**。
3. 更新后原有的 `chrome.storage.local`（RPC 设置、历史、`siteAuthRules`）保留；设置页“下载参数”新增 **保留服务器文件修改时间**，默认关闭。新任务默认使用本地下载时间，并修复 URL 百分号编码文件名；无需手动修改 aria2 配置或运行终端命令。
4. 若此前未开启“CDN 域名检测”，在站点授权规则或弹窗提示中允许可选 `webRequest` 权限；仅当实际跳转到外部 CDN 时才按精确域名请求权限。
5. 若需要在弹窗使用“自动接管浏览器下载”，首次开启时按 Edge 提示允许可选 `downloads` 权限。

## 2. 本地开发版（非商店安装）

本地开发版从 `%LOCALAPPDATA%\FastDownload\extension` 通过开发者模式“加载解压缩的扩展/加载已解压的扩展程序”加载，扩展 ID 通常为 `kpgpkegjgceifcmmncnjnpfgekhilmka`，与商店版 ID 不同、存储按 ID 隔离，仅用于开发/测试/回滚。

| 项目 | 商店版 | 本地开发版 |
|---|---|---|
| 版本/身份 | FastDownload `1.1.1`（使商店发布后的版本） | FastDownload `1.1.1`（源码构建） |
| 扩展 ID | `mfcdlgoeofmeagflclgafbfbfclbhaio` | `kpgpkegjgceifcmmncnjnpfgekhilmka`（按路径） |
| 安装/更新 | Edge 扩展商店自动更新 | `edge://extensions` 开发者模式加载，修改后点“重新加载” |
| 存储 | 商店扩展 ID 对应的 `Local Extension Settings` | 独立存储目录（按新 ID） |

## 3. 本地开发版操作步骤

1. 在 Edge 地址栏打开 `edge://extensions`，打开 **开发人员模式**。
2. 点击 **加载解压缩的扩展**，选择 `%LOCALAPPDATA%\FastDownload\extension`（确认目录下有 `manifest.json`）。
3. 如出现“关闭开发人员模式下的扩展”，选择 **以后再说** 或保留扩展。
4. 获取 RPC Secret：`pwsh -NoProfile -File "$env:LOCALAPPDATA\FastDownload\scripts\Show-Secret.ps1"`（复制到剪贴板，不打印；不要粘贴到聊天/截图）。
5. 打开本地版设置页，RPC 地址保持 `http://127.0.0.1:6800/jsonrpc`，粘贴 Secret，点击 **测试连接** 应显示 `aria2 1.37.0 在线`，保存设置。
6. 若同时保留商店版，请避免两个 FastDownload 同时启用自动接管；测试完成后关闭不需要的一个开关即可回滚。

## 4. 1.1.0 起支持的能力（站点授权与外部 CDN）；1.1.1 行为保持一致

1. 设置页 **站点授权（可选）** 支持 HTTPS 站点地址、`Bearer Token`（自定义请求头模式因跨域重定向风险已禁用）；同站子域名默认不勾选，仅在签名 CDN 跳转被权限阻止时显式允许。
2. Token 只保存在本机 `chrome.storage.local` 的 `siteAuthRules`（扩展私有但非加密，仅同扩展上下文可访问）；不发送到云端，不写入历史、URL、日志或错误消息；可在设置页删除规则，或在站点账户页撤销 Token，并在 `edge://extensions` 网站访问权限中撤销 host 权限。
3. `webRequest` 是**可选权限**，仅在保存站点授权或点击“启用 CDN 域名检测”时由用户手势请求；扩展只在自身预检观察存在时惰性安装监听，过滤 HTTPS URL、严格匹配待观察 URL/多跳链与扩展自身 `initiator`，观察结束立即移除，不监听空闲浏览活动、不读取 Cookie/headers。
4. 如果链接跳转到外部 CDN 且尚未授权，弹窗会先提示 **启用 CDN 域名检测**，再提示 **允许访问 CDN 域名 `<实际域名>`**，仅请求该精确 HTTPS origin；拒绝或失败时不提交 aria2，并保留 **用浏览器原生下载** 回退。
5. 预检错误会区分缺少站点权限、未启用 CDN 检测、缺少 CDN 域名权限、登录/授权失败、签名过期、网络错误、超时和内部异常；异常信息经脱敏，不会出现 `redactText is not defined`。

## 5. 回滚步骤

1. 商店版：可在 `edge://extensions` 停用 1.1.1；若需恢复旧文件/存储，请使用维护者另行保管的发布前备份（不要直接覆盖正在使用的 LevelDB，先关闭 Edge）。
2. 本地开发版：关闭本地开发版开关或移除该解压扩展，重新启用商店版；不要删除用户下载文件和历史。

## 说明

- 商店版与本地开发版共享同一电脑上的本机 aria2 RPC，但扩展本地存储按扩展 ID 隔离；不要同时配置两个版本启用自动接管。
- 安装包、源码包、未签名二进制说明、许可证、补丁、对应源码归档、SBOM 与构建说明随正式发布包提供。
