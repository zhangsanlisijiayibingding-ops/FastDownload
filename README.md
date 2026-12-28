# FastDownload

> FastDownload 1.2.1 稳定性修复版：修复安装升级时保留开机启动偏好，以及弹窗实时同步后台验证状态。Edge 加载项商店公开版本现为 1.2.1。普通用户请先阅读 [1.2.1 快速入门](docs/QUICK-START-1.2.1.md)，或查看 [Windows 安装步骤](docs/INSTALL-WINDOWS-1.2.1.md)；技术细节见 [发布说明](docs/RELEASE-NOTES-1.2.1.md)、[测试报告](docs/TEST-REPORT-1.2.1.md) 和 [研究记录](docs/RESEARCH-1.2.1.md)。

一个**完全本地、完全独立于 IDM** 的浏览器下载管理器。它用 aria2 作为下载引擎，
用 Microsoft Edge Manifest V3 扩展提供中文界面，支持右键下载、批量链接、任务进度、
暂停/继续/取消、断点续传和可选的浏览器下载接管。

- 原生 HTML / CSS / JavaScript，无第三方运行时依赖、无远程 CDN、无广告、无跟踪或遥测。
- RPC 只监听 `127.0.0.1:6800`，使用独立随机 Secret。
- 默认不读取浏览器 Cookie，不申请全站权限。
- 不需要管理员权限，不修改其他下载软件或 AI 工具配置。

> 本项目是独立实现，与 Internet Download Manager（IDM）无任何代码、配置或商业关联。

## 功能

- aria2 JSON-RPC 下载引擎：`split=8`、`max-connection-per-server=8`、
  `max-concurrent-downloads=3`、`min-split-size=10M`。
- 断点续传、下载会话保存、服务重启后恢复未完成任务。
- 扩展弹窗：单个/批量 HTTP(S) 链接、任务名称、大小、百分比、实时速度、剩余时间。
- 任务管理：暂停、继续、取消、清除记录、重复任务跳过；普通模式下活动任务可手动每次增加 4 个连接（最高 16），aria2 会短暂重新配置并从已下载位置继续。
- 可选智能连接数：新任务从 1 个连接开始，按约 30 秒采样吞吐量并逐步试探；只有达到最低约 3%–10% 的速度增益才保留新增连接，否则回退。连续低速时逐步减小连接数，检测到服务器不接受新增连接后停止探测。默认关闭，只管理 FastDownload 登记的任务；浏览器后台调度可能延迟采样。
- 右键菜单：在链接、视频或音频元素上使用 FastDownload 下载。
- 可选自动接管：仅处理明确的 HTTP/HTTPS 文件下载；aria2 开始传输后浏览器下载保持暂停作为
  备用副本，只有确认 aria2 文件完成后才清理备用任务；失败时恢复浏览器下载。
- 持久化状态只保存脱敏 URL；重复任务检测使用 URL 的 SHA-256 指纹，不保存原始签名链接。
- 自动接管使用 `alarms` 定期恢复，Service Worker 休眠后可继续检查；不会扩大 host 权限。
- 浅色/深色主题，本机在线/离线状态。
- 中文界面。

## 架构

```text
浏览器扩展 (MV3)
   ├─ 右键菜单 / 弹窗 / 设置页
   ├─ JSON-RPC（仅 127.0.0.1）
   └─ 可选：chrome.downloads 自动接管
             │
             ▼
       aria2c (loopback RPC)
             │
             ▼
   %USERPROFILE%\Downloads（默认）
```

- 扩展源码：`extension/`
- 安装/启停脚本：`scripts/`
- aria2 配置模板：`config/aria2.conf.template`
- 自动化测试：`tests/`
- 开发文档：`docs/`

更详细的设计见 [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)。

## 环境要求

- Windows 10 版本 1903 或更高版本，或 Windows 11 x64；安装器会检查系统自带的 .NET Framework 4.8。
- Microsoft Edge 120+（Manifest V3；1.2.1 正式 Native Messaging 集成面向 Edge 商店扩展）。
- 普通用户运行图形安装程序不需要单独安装 PowerShell 7。
- PowerShell 7.6+ 仅用于仓库中的源码/脚本安装、状态诊断及高级维护命令（这些脚本不属于普通用户安装流程）。
- **配套下载引擎**：Windows 安装包已内置 FastDownload-patched aria2 1.37.0（`aria2c.exe`，`NotSigned`，SHA-256 `79CB8706019AE0BE40D33AEB81A943ECEFDCD4F9AB9FAB675AC97E131991F389`），不依赖开发者电脑路径；如果直接运行源码目录且缺少 `payload\aria2c.exe`，安装器才会回退到 GitHub Releases 下载官方 aria2 1.37.0 并校验 SHA-256。
- 测试/开发需要 Node.js 22+ 和 Edge（见 [docs/TESTING.md](docs/TESTING.md)）

## 安装

### 普通用户（推荐：Windows 图形安装程序）

1. 国内用户优先打开 [Gitee 1.2.1 国内镜像](https://gitee.com/zhangsanlis-fourth-operation/FastDownload/releases/tag/v1.2.1)；也可以使用 [GitHub 1.2.1 正式发布页](https://github.com/zhangsanlisijiayibingding-ops/FastDownload/releases/tag/v1.2.1)。
2. 下载 **`FastDownload-1.2.1-Setup-x64.exe`**。也可[直接从 Gitee 下载 Windows 安装程序](https://gitee.com/zhangsanlis-fourth-operation/FastDownload/releases/download/v1.2.1/FastDownload-1.2.1-Setup-x64.exe)。普通用户只需要这个 Windows x64 图形安装程序，不要误选源码包、Edge 扩展 ZIP 或备用 ZIP 安装包。
3. 建议同时下载校验文件：[Gitee SHA256SUMS-1.2.1.txt](https://gitee.com/zhangsanlis-fourth-operation/FastDownload/releases/download/v1.2.1/SHA256SUMS-1.2.1.txt)（也可从 GitHub Release 获取），并核对安装程序。1.2.1 安装程序 SHA-256：`1efe9d3b9ff84de951942a0eb34d087d03e0703b73b5db54d6d0bf9addba4ea8`。可在安装程序所在目录运行：

   ~~~powershell
   Get-FileHash -Algorithm SHA256 .\FastDownload-1.2.1-Setup-x64.exe
   ~~~

   如果哈希不匹配，请不要运行该文件。
4. 双击安装程序，按中文向导完成安装。默认目录为 `%LOCALAPPDATA%\FastDownload`；安装程序以当前用户权限运行，不需要管理员权限。
5. 在安装任务页按需选择是否“登录 Windows 时自动启动 FastDownload 下载服务”。安装完成页可以勾选打开 Microsoft Edge 加载项商店。
6. 从 [Microsoft Edge 加载项商店](https://microsoftedge.microsoft.com/addons/detail/fastdownload/mfcdlgoeofmeagflclgafbfbfclbhaio) 安装 FastDownload，点击“获取”并确认添加。
7. 点击 Edge 工具栏中的 FastDownload 图标。1.2.1 会通过本机 Native Messaging 主机检测并尝试连接服务；正常情况下无需手动复制 RPC Secret。

安装包内置 FastDownload-patched aria2 1.37.0，不需要另外下载 aria2、不需要手动解压 ZIP，也不需要为了普通安装单独安装 PowerShell 7。默认下载目录为 `%USERPROFILE%\Downloads`。

> **Windows 安全提示：** 安装程序、C# 组件与内置 `aria2c.exe` 未进行代码签名（NotSigned），SmartScreen 可能提示未知发布者。请只从正式 Release 下载并核对 SHA-256；不要为此关闭 Windows Defender 或其他安全防护。

### 首次连接

- 如果弹窗显示服务未启动，点击 **启动下载服务**。
- 如果已经安装但连接异常，点击 **修复本地服务**，然后重新检测。
- 如果弹窗提示没有安装组件，请确认 Windows 图形安装程序已完成运行。
- 1.2.1 默认通过 Native Messaging 自动连接；只有主动切换到“设置 → 高级连接设置 → 手动连接（兼容）”时，才需要使用本机 RPC 地址和 Secret。

### 从源码目录或备用 ZIP 安装（高级用户）

源码目录中的脚本安装方式以及 `FastDownload-1.2.1-windows-x64-zip-installer.zip` 是备用/高级路径，不是普通用户首选。ZIP/脚本方式依赖 PowerShell 7.6+，不注册 1.2.1 图形安装器中的生产 Native Host 自动连接流程；请先阅读 [1.2.1 Windows 安装步骤](docs/INSTALL-WINDOWS-1.2.1.md) 和随包构建/许可证文档。普通用户请使用上面的 `.exe` 图形安装程序。

## 加载扩展

### Edge（官方商店安装，推荐）

Windows 安装程序可从 Gitee 镜像下载；浏览器扩展仍建议打开 [Microsoft Edge 加载项商店中的 FastDownload](https://microsoftedge.microsoft.com/addons/detail/fastdownload/mfcdlgoeofmeagflclgafbfbfclbhaio)，点击 **获取** 并确认添加。当前公开页面版本为 **1.2.1**（以商店页面实际显示为准）。也可以在地址栏打开 `edge://extensions`，确认 FastDownload 已安装并启用。

Edge 商店负责扩展更新；Windows 本机下载服务不会联网自动更新，后续版本请从 [Gitee Releases](https://gitee.com/zhangsanlis-fourth-operation/FastDownload/releases)（国内镜像）或 [GitHub Releases](https://github.com/zhangsanlisijiayibingding-ops/FastDownload/releases) 手动下载对应安装程序。

> Gitee Release 也提供 Edge 扩展 ZIP，但它不是商店安装的等价替代品。解压后本地加载会产生不同的扩展 ID，不能使用正式安装器注册给 Edge 商店扩展 ID 的 Native Messaging 自动连接。普通用户请优先使用 Edge 加载项商店；只有了解手动 RPC 兼容模式的高级用户才考虑离线加载。

### Edge 开发者本地加载（仅开发/测试/回滚）

普通用户不要使用此方式替代商店安装。开发者可按项目开发脚本构建独立开发扩展，再打开 `edge://extensions`，开启“开发人员模式”，点击“加载解压缩的扩展”并选择开发扩展目录。开发扩展具有独立 ID 和独立存储；正式安装器注册的是官方 Edge 商店扩展使用的生产 Native Host，不能将本地开发扩展当作普通生产安装。

## RPC 连接方式

### 自动连接（默认）

1.2.1 正式图形安装器会安装配套下载引擎和生产 Native Messaging 主机。Edge 商店扩展打开后会检测本机服务并自动连接。普通用户不需要查看、复制或粘贴 RPC Secret。

### 手动连接（高级兼容模式）

如果确实需要手动连接，在扩展设置页打开 **高级连接设置**，切换到 **手动连接（兼容）**：

- RPC 地址：`http://127.0.0.1:6800/jsonrpc`
- RPC Secret：本机安装目录配置中的秘密值。可在 PowerShell 7.6+ 中运行下面的脚本，将 Secret 复制到剪贴板（不会在终端打印）：

  ~~~powershell
  pwsh -NoProfile -File "$env:LOCALAPPDATA\FastDownload\scripts\Show-Secret.ps1"
  ~~~

将 Secret 粘贴到扩展设置页，点击 **测试连接**，确认显示 `aria2 1.37.0 在线`，再点击 **保存设置**。用完后清空剪贴板。不要将 Secret 发到聊天、截图、网页、网盘或代码仓库。

RPC 只应监听本机回环地址 `127.0.0.1`，不要改为 `0.0.0.0` 或公网 IP。

## 文件名与修改时间（1.1.1）

- URL 最后路径段包含 percent-encoding（任意语言字符、空格、符号等）时，扩展会解码并安全规范化文件名后交给 aria2，不再把 `%E8...` 编码串保存到磁盘。普通未编码地址保持 aria2 原生命名行为；非法 Windows 字符会替换为 `_`，保留设备名会加前缀，过长名称会截断并保留扩展名（如 `.bin`、`.safetensors`），路径穿越输入会被安全处理。
- 服务器返回 `Content-Disposition` 文件名时优先使用服务器文件名，不用 URL 解码名覆盖；对于已有 host 权限的 origin（本地回环或用户已授权的站点）会在提交前做一次不携带凭据的匿名 `Range: bytes=0-0` 预检来尊重该响应头，其他站点仍按 URL 解码名保存。
- 内置 aria2 1.37.0 在 `content-disposition-default-utf8=true` 下对普通 `filename=` 参数的百分号编码（如 LiblibAI CDN 的 `attachment;filename=%E9%BA%A6...`）做通用 UTF-8 解码，并拒绝 NUL、无效 UTF-8、路径分隔符与目录穿越。
- 新用户默认使用**本地下载时间**；设置页“下载参数”中的 **保留服务器文件修改时间** 选项默认关闭。开启后，新任务才会保留服务器返回的 `Last-Modified` 等文件时间。无需手动修改 `aria2.conf` 或执行终端命令。
- 从 1.1.0 升级时，安装器会更新配置模板；即使旧 `aria2.conf` 暂时仍为 `remote-time=true`，扩展也会为每个新任务传递 `remote-time=false`，因此升级后新下载依然默认显示本地时间。
- 这些文件名与修改时间处理从 1.1.1 开始提供，1.2.1 继续保留。普通用户请使用 1.2.1 Windows 图形安装程序，并通过 Edge 加载项商店安装当前正式扩展。

## 智能连接数（可选）

默认关闭。在设置页启用 **智能连接数** 后：

- 每个新任务先以 1 个连接启动；连接上限取「分片数」和「单服务器最大连接」中的较小值。
- 后台通过 `chrome.alarms` 约每 30 秒采样一次，按实际已下载字节数计算吞吐量，再逐个增加连接进行探测。
- 新增连接达到动态吞吐量增益门槛时保留；没有明显收益时恢复到探测前连接数。
- 连续两个有效采样窗口的速度低于当前最佳速度的 80% 时，逐步减少一个连接。
- 如果服务器持续不接受目标连接数，控制器会降低安全上限并停止继续探测；任务结束后清除对应状态和 alarm。
- 只调整 FastDownload 创建并登记的任务，不修改其他 aria2 任务。关闭开关后，已登记任务会恢复创建时的连接上限；RPC 暂时不可用时保留状态并在后台重试。
- 智能模式与手动「加速 +4」互斥；启用后隐藏手动加速按钮。`minSplitSize` 最小允许值为 `1M`。

这是保守的逐步探测策略，不承诺所有服务器或网络都能提升速度；对于单连接已达到线路上限的任务，增加连接可能没有收益。

## 自动接管（可选）

默认关闭。开启方式：

1. 设置页打开 **自动接管浏览器下载**。
2. 保存设置。
3. 浏览器请求可选的 `downloads` 权限时选择允许。

行为：

- 只接管 `http://` 和 `https://` 的明确文件下载。
- 不处理 `blob:`、`data:`、`file:` 或扩展内部下载。
- 先暂停浏览器下载并提交 aria2；不能把“aria2 收到任务”或“首字节”当成最终成功。
- aria2 实际开始传输后，浏览器下载仍保持暂停，作为可恢复的备用副本。
- 只有 aria2 `status=complete` 且完成长度一致时，才取消并清理浏览器备用任务。
- HTTP 401/403、任务失败、任务移除、超时、任务始终未开始或磁盘空间不足时，恢复浏览器
  下载；浏览器处于 `interrupted` 且 `canResume=true` 时也会尝试恢复。恢复请求返回后
  必须重新读取 DownloadItem，只有观察到浏览器真正开始传输才继续；失败时有限次退避重试，
  并持续监控到浏览器完成或明确失败。
- 浏览器恢复开始后 pending 保持在 `browser-recovering`，不会因为 `resume()` Promise
  返回就提前清除；只有浏览器文件完成才结束监控。
- 持久化记录使用 `chrome.storage.local`，`chrome.storage.session` 只作缓存；`alarms`
  定期驱动恢复，`downloads.onChanged` 唤醒浏览器状态变化。
- 无法恢复浏览器下载时保留状态并记录原因，不删除原始记录或宣称恢复成功。
- 同一 URL 的 aria2 活动/等待任务会被去重；最近提交记录使用 SHA-256 指纹。
- 不读取 Cookies、浏览历史或页面内容。
- 扩展持久化状态和错误信息中的 URL 会被脱敏，不保存查询参数、签名、凭据或令牌路径。

## 需要登录授权的站点（Phase 13.2.1 / 13.2.2）

Civitai 等站点的大多数模型下载需要登录或 API Token。aria2 是独立下载引擎，没有浏览器登录 Cookie，因此会出现 `Authorization failed.`（HTTP 401）。UA 或 Referer 不能作为身份凭证，扩展也不会读取或导出浏览器 Cookie。

推荐做法（可选站点授权）：

1. 打开扩展设置页，找到 **站点授权（可选）**。
2. 站点地址必须填写 `https://civitai.com`（仅支持 HTTPS，明文 HTTP 会被拒绝），认证方式保持 **Bearer Token**，粘贴从 Civitai 账户页面生成的个人 API Token。
3. 同站子域名默认**不勾选**（只允许精确 origin）。如果 Civitai 下载跳转到 `b2.civitai.com` 等同站签名 CDN 且预检被跨域权限阻止，再手动勾选“同时允许该站点的子域名”并保存。
4. 点击 **保存站点授权**，在 Edge 弹出的可选权限提示中允许访问该站点（及手动勾选的子域名）和仅用于观察本扩展自身预检重定向的可选 `webRequest` 权限。Token 只保存在本机 `chrome.storage.local`，不会写入 URL、下载历史、状态记录或日志。
5. 之后通过弹窗、右键“使用 FastDownload 下载”或自动接管添加链接。若站点 307 跳转到**外部 CDN 域名**（如 Civitai 的 `civitai-delivery-worker-prod.*.r2.cloudflarestorage.com`），且该域名尚未授权，弹窗会先提示 **启用 CDN 域名检测**，随后提示 **允许访问 CDN 域名 `<实际域名>`**；点击后只请求该精确 HTTPS CDN origin（`https://<host>/*`），不会请求所有网站权限。授权通过后自动重试当前链接；拒绝或失败时保留“用浏览器原生下载”回退。
6. 如果预检仍失败，界面会区分缺少站点权限、未启用 CDN 检测、缺少 CDN 域名权限、登录/授权失败（401/403）、CDN 签名过期/无效（跨域 401/403）、网络错误（含 `net::ERR_*` 原因）、超时和程序内部错误，不会把不同问题混成同一提示。

安全解析流程与边界：

- 仅支持经过验证的 **Bearer Token**（`Authorization` 头）；自定义认证请求头模式（如 `X-API-Key`）因 Edge/Chromium 会在跨域重定向时转发这类头，已暂时禁用。
- 扩展先匿名探测（`Range: bytes=0-0`，`credentials: 'omit'`）；公开文件不需要 Token，仍直接交给 aria2；本次 Civitai `2615702` 即匿名 307 到 R2 后由扩展解析最终签名地址，aria2 不接收 Token。
- 需要认证时，仅由扩展自身向配置的精确 HTTPS origin 发送 Token；跨域重定向时浏览器会移除 `Authorization`，最终只接受 HTTPS 目标，且只有不含凭据的最终签名地址会提交给 aria2（aria2 永远不会收到 Token）。
- 可选 `webRequest` 仅用于观察扩展自身预检请求的 `onBeforeRedirect` / `onErrorOccurred`：监听器只在预检观察存在时惰性安装，仅过滤 HTTPS URL，并严格按待观察 URL、多跳链和扩展自身 `initiator` 匹配；最后一个观察结束后立即移除监听器，空闲时不监听任何浏览活动，也不读取页面内容、请求头或 Cookie。发现实际 CDN origin 后，弹窗才按实际域名调用 `chrome.permissions.request` 请求该精确 HTTPS host 权限；不会申请 `<all_urls>` 静态权限。
- 401/403/登录页跳转/CDN 签名过期/网络错误/明文 HTTP 重定向会显示明确原因，并提供 **用浏览器原生下载** 回退；自动接管遇到认证或 CDN 权限失败会保留浏览器原生下载并在弹窗顶部提示及提供权限按钮。
- 如果文件由原站点直接返回且需要 Token（没有跨域签名跳转），为避免 aria2 在后续重定向中转发 Token，扩展不会交给 aria2，而会提示使用浏览器原生下载。
- 右键菜单新增 **用浏览器原生下载（需要登录/授权时）**，可直接复用浏览器自身登录态。
- `chrome.storage.local` 中的 Token 仅对同一扩展 ID 的扩展页面/Service Worker 可见（manifest 无 `externally_connectable`、`web_accessible_resources` 或 content script），但它是**本地非加密存储**；能访问当前 Windows 用户配置目录或进程内存的本机程序仍可能读取，请保护设备账户并在不用时删除规则/撤销 Token。

详情见 [docs/FAQ-TROUBLESHOOTING.md](docs/FAQ-TROUBLESHOOTING.md)。

## 高级维护：旧 ZIP/脚本安装方式（PowerShell 7.6+）

以下命令仅适用于通过旧 ZIP/脚本方式部署的用户及维护者。使用 1.2.1 Windows 图形安装程序的普通用户不需要执行这些命令；启动或修复服务请使用扩展弹窗中的对应按钮，更新请运行新版正式图形安装程序。

```powershell
$FD = Join-Path $env:LOCALAPPDATA 'FastDownload'

# 状态
pwsh -NoProfile -File "$FD\scripts\Get-FastDownloadStatus.ps1"

# 启动 / 停止
pwsh -NoProfile -File "$FD\scripts\Start-FastDownload.ps1"
pwsh -NoProfile -File "$FD\scripts\Stop-FastDownload.ps1"

# 更新旧 ZIP/脚本安装方式（图形安装版请运行正式 Release 的 Setup-x64.exe）
pwsh -NoProfile -ExecutionPolicy Bypass -File .\scripts\Install-FastDownload.ps1

# 卸载（不会删除 Downloads 中的文件）
pwsh -NoProfile -ExecutionPolicy Bypass -File "$FD\scripts\Uninstall-FastDownload.ps1"
```

更新扩展文件后，在扩展管理页点击 FastDownload 卡片上的“重新加载”。扩展设置在
`chrome.storage.local` 中，重新加载不会丢失；任务状态来自 aria2，会自动恢复。

## VPN 与代理模式（Phase 13.2）

FastDownload 不再无限等待 VPN，也不强依赖飞鸟 VPN。默认 `auto` 模式：检测到飞鸟主 VPN 核心健康代理时自动使用；仅有残留 `clashExtra` 辅助核心或未运行主核心时立即直连；主核心存在但端口未就绪时最多等待 `waitSeconds`（默认 15 秒）。`proxy` 模式要求健康代理，代理不可用时明确启动失败且**不会静默直连**；`direct`（或 `-AllowDirect`）为手动直连。后台 watcher 在无活动/等待任务时通过 aria2 RPC 热更新代理（不重启 aria2），存在活动/等待任务时保持当前路径并报告 `rebind-pending`。

```powershell
$FD = Join-Path $env:LOCALAPPDATA 'FastDownload'
# 设置策略（auto / proxy / direct）
pwsh -NoProfile -File "$FD\scripts\Set-FastDownloadProxyMode.ps1" -Mode auto -WaitSeconds 15 -WatchIntervalSeconds 5
# 查看运行状态、当前有效代理与 watcher
pwsh -NoProfile -File "$FD\scripts\Get-FastDownloadStatus.ps1"
Get-Content "$FD\data\fastdownload-service.log" -Tail 30
```

详情见 [docs/VPN-PROXY.md](docs/VPN-PROXY.md)、[docs/FAQ-TROUBLESHOOTING.md](docs/FAQ-TROUBLESHOOTING.md)，
未签名说明见 [docs/UNSIGNED-BINARY-NOTICE.md](docs/UNSIGNED-BINARY-NOTICE.md)。

## 安全

- RPC 绑定 `127.0.0.1:6800`，不开放公网端口，不创建防火墙规则。
- 独立 256 位随机 Secret；错误 Secret 被 aria2 拒绝。
- `config\secret.txt`、`config\aria2.conf`、aria2 的 `data` 目录（session/日志）以及
  相关配置/会话备份仅当前用户可访问；安装/启动脚本会分别设置目录继承权限、已有文件的
  显式 FullControl ACE、移除其他用户的显式 Allow/Deny ACE，并在创建 session/日志后再次
  校验。安装/卸载脚本创建的备份目录也限制为当前用户 ACL。
- 扩展必需权限只有 `contextMenus`、`storage`、`alarms`；`downloads`、`webRequest`（仅在
  保存站点授权或启用 CDN 域名检测时由用户手势请求，只观察扩展自身预检重定向）以及站点授权/
  实际 CDN 域名所需的 `https://host/*` 都是可选权限，不请求所有网站权限。
- 静态 host 权限仍只有 `127.0.0.1` 和 `localhost`；静态 permissions 中没有 `cookies`、
  `history`、`tabs`、`webRequest`、`downloads` 或 `<all_urls>`。
- 站点授权 Token 只保存在本机 `chrome.storage.local`（不同步、非加密；仅同扩展上下文可访问），
  不会写入 URL、下载历史、pending、`lastAction`/`lastAutoIntercept`、错误消息或日志；aria2 永远只收到不含 Token 的 URL。
- 无遥测、远程脚本或远程字体。
- 下载 URL 的原始值只用于提交给本机 aria2；扩展持久化的 pending、`lastAction` 和
  `lastAutoIntercept` 只保存脱敏展示 URL、任务 GID 或 SHA-256 指纹，错误信息也会移除
  URL 凭据和查询参数；`chrome.storage.session` 只作缓存。
- aria2 的 `data\session.txt` 为断点续传需要保存原始 URI，`data` 目录、session 和日志
  已显式限制为当前用户 ACL；这仍是本地明文边界，不应上传或公开。
- **会话快照自动刷新**：下载完成/失败/移除等终态通知以及每分钟历史同步后，扩展会先检查
  aria2 队列；仅当 `active`、`waiting`、`paused` 都为空时调用标准 RPC `aria2.saveSession`
  刷新会话快照，清除已完成任务可能残留的过期签名 URL，同时保留 stopped 历史。只要仍有
  活动、暂停或等待任务，就跳过刷新，不重写 session、不触碰 `.aria2` 控制文件，确保断点
  续传能力不受影响；RPC 失败也不影响历史同步和下载状态，下次同步会重试。
- 卸载脚本只接受规范化后精确等于 `%LOCALAPPDATA%\FastDownload` 的目录，并保留
  `ShouldProcess` / `-WhatIf` 语义；不会删除相邻目录或路径穿越目标。

安全模型和报告方式见 [SECURITY.md](SECURITY.md)。

## 测试

```powershell
# URL 隐私、脱敏、SHA-256 去重与动态连接 RPC（纯 Mock）
node .\tests\Test-Privacy.mjs

# 静态导入/导出/未定义调用检查（防止 redactText 等运行时 ReferenceError）
node .\tests\Test-StaticImports.mjs

# 站点授权规则、匿名/Token 预检、跨域凭据防护与失败分类（纯 Node.js）
node .\tests\Test-SiteAuth.mjs

# 隔离 Edge + aria2 认证兼容性 E2E（本地 HTTPS 服务器，不连接已安装服务）
node .\tests\Test-AuthCompat-E2E.mjs

# 缺失外部 CDN host 权限、精确域名授权、浏览器回退与 redactText 异常路径 E2E
node .\tests\Test-CdnPermission-E2E.mjs

# 双源自定义凭据头重定向探针 + 站点授权禁用/HTTPS/默认精确 origin 回归
node .\tests\Test-CustomHeader-Redirect.mjs

# 智能连接数策略与设置校验（纯 Node.js 单元测试）
node .\tests\Test-AdaptiveController.mjs

# 新状态机：monitoring、失败恢复、完成清理、addUri 竞态
node .\tests\Test-AutoIntercept-Mock.mjs

# background 的 local pending、alarm、downloads.onChanged
node .\tests\Test-BackgroundMock.mjs

# manifest 权限不扩大
node .\tests\Test-Manifest.mjs

# 会话快照刷新专项：active/waiting/paused 不触碰，空闲时清理签名快照，真实 aria2 重启续传
node .\tests\Test-Session-Snapshot.mjs

# 1.1.1 文件名解码与修改时间专项：通用 percent-encoding、真实 aria2 本地时间/保留服务器时间
node .\tests\Test-FilenameAndTime.mjs

# 卸载路径与 ShouldProcess
pwsh -NoProfile -File .\tests\Test-UninstallPath.ps1

# aria2 data/session/log 与备份 ACL（临时目录，含外部 ACE 清理）
pwsh -NoProfile -File .\tests\Test-DataAcl.ps1

# 隔离 E2E：临时 aria2 + 临时 Edge profile + 本地 HTTP 服务
node .\tests\Test-Handoff-E2E.mjs
```

发布前门禁运行上述 Mock/ACL/隔离 E2E；原有 `Test-Extension.mjs`、
`Test-AutoIntercept.mjs` 和 `Test-FastDownloadService.ps1` 仍依赖已安装服务/扩展，属于
可选手工 E2E，不属于隔离门禁。测试说明和限制见 [docs/TESTING.md](docs/TESTING.md)。

## 第三方组件与许可证

- 本项目源码：MIT，见 [LICENSE](LICENSE)。
- aria2：GPL v2，Windows 安装包内置 FastDownload-patched aria2 1.37.0（`NotSigned`）及对应源码归档、补丁、许可证与构建说明；源码仓库本身不包含 aria2 二进制。
- 测试工具使用 Node.js（MIT）和 PowerShell（MIT）；浏览器本身为各自厂商的专有软件。
- 无第三方 JavaScript 运行时库或远程 CDN。

完整清单见 [THIRD_PARTY_LICENSES.md](THIRD_PARTY_LICENSES.md)。

## 维护方式

FastDownload 为个人业余免费开源项目，采用不定期维护方式。

本项目不承诺固定更新周期、问题修复时间或技术支持。欢迎提交 Issue 和 Pull Request，但开发者可能无法及时处理所有反馈。

- Issue 跟踪：<https://github.com/zhangsanlisijiayibingding-ops/FastDownload/issues>
- 不提供额外付费服务；后续正式版本发布由维护者确认。

## 当前版本

- 当前稳定版本：**1.2.1**（Windows 图形安装程序与 Edge 商店扩展）。
- **国内用户优先下载（Gitee）**：
  - 发布页：[FastDownload 1.2.1](https://gitee.com/zhangsanlis-fourth-operation/FastDownload/releases/tag/v1.2.1)。
  - Windows 安装程序：[`FastDownload-1.2.1-Setup-x64.exe`](https://gitee.com/zhangsanlis-fourth-operation/FastDownload/releases/download/v1.2.1/FastDownload-1.2.1-Setup-x64.exe)。
  - 安装包校验文件：[`SHA256SUMS-1.2.1.txt`](https://gitee.com/zhangsanlis-fourth-operation/FastDownload/releases/download/v1.2.1/SHA256SUMS-1.2.1.txt)。
- 备用下载（GitHub）：
  - 发布页：[FastDownload 1.2.1](https://github.com/zhangsanlisijiayibingding-ops/FastDownload/releases/tag/v1.2.1)。
  - Windows 安装程序：[`FastDownload-1.2.1-Setup-x64.exe`](https://github.com/zhangsanlisijiayibingding-ops/FastDownload/releases/download/v1.2.1/FastDownload-1.2.1-Setup-x64.exe)。
  - 安装包校验文件：[`SHA256SUMS-1.2.1.txt`](https://github.com/zhangsanlisijiayibingding-ops/FastDownload/releases/download/v1.2.1/SHA256SUMS-1.2.1.txt)。
- Edge 扩展：[Microsoft Edge 加载项商店](https://microsoftedge.microsoft.com/addons/detail/fastdownload/mfcdlgoeofmeagflclgafbfbfclbhaio)（商店页面当前显示 1.2.1）。
- 发布附件还包括 Edge 扩展 ZIP、备用 Windows ZIP 安装包、源码包、构建说明、许可证、发布说明和 SHA-256 校验文件。
- 配套 aria2：FastDownload-patched aria2 1.37.0（NotSigned；SHA-256 `79CB8706019AE0BE40D33AEB81A943ECEFDCD4F9AB9FAB675AC97E131991F389`）。

## 许可

MIT License。欢迎提交 issue 和 pull request，但请先阅读 [SECURITY.md](SECURITY.md)，
不要在公开 issue 中粘贴 Secret、Token、Cookie 或带签名的下载 URL。
