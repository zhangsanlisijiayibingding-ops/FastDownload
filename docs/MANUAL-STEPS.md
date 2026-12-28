# FastDownload 1.2.1 手动操作步骤

本文档面向普通用户和需要手动排查问题的用户。第一次安装请优先阅读 [1.2.1 快速入门](QUICK-START-1.2.1.md) 和 [Windows 安装步骤](INSTALL-WINDOWS-1.2.1.md)。

## 1. 普通用户安装顺序

1. 国内用户优先从 [Gitee 1.2.1 国内镜像](https://gitee.com/zhangsanlis-fourth-operation/FastDownload/releases/tag/v1.2.1) 下载；也可以使用 [GitHub Release](https://github.com/zhangsanlisijiayibingding-ops/FastDownload/releases/tag/v1.2.1)。下载 `FastDownload-1.2.1-Setup-x64.exe`，或[直接下载 Gitee 安装程序](https://gitee.com/zhangsanlis-fourth-operation/FastDownload/releases/download/v1.2.1/FastDownload-1.2.1-Setup-x64.exe)。
2. 建议同时下载 [Gitee 校验文件 SHA256SUMS-1.2.1.txt](https://gitee.com/zhangsanlis-fourth-operation/FastDownload/releases/download/v1.2.1/SHA256SUMS-1.2.1.txt)（也可从 GitHub Release 取得）。在安装程序所在目录打开 PowerShell 运行：

   ~~~powershell
   Get-FileHash -Algorithm SHA256 .\FastDownload-1.2.1-Setup-x64.exe
   ~~~

   输出的 Hash 应为 `1efe9d3b9ff84de951942a0eb34d087d03e0703b73b5db54d6d0bf9addba4ea8`，并与校验文件中 `FastDownload-1.2.1-Setup-x64.exe` 一行一致；不一致时不要运行该文件。
3. 运行中文图形安装程序并完成安装。
4. 普通用户请优先从 [Microsoft Edge 加载项商店](https://microsoftedge.microsoft.com/addons/detail/fastdownload/mfcdlgoeofmeagflclgafbfbfclbhaio) 安装和更新 FastDownload。Windows 安装程序有 Gitee 下载渠道，Edge 扩展则仍推荐通过官方商店安装；Gitee Release 的扩展 ZIP 仅作离线备用。
5. 打开 Edge 工具栏中的 FastDownload 弹窗，等待自动检测并连接本机下载服务。

普通用户不需要安装 PowerShell 7、手动解压扩展 ZIP 或复制 RPC Secret。Gitee Release 虽然也提供 Edge 扩展 ZIP，但本地加载会生成与官方商店版不同的扩展 ID，无法使用正式安装器注册给商店版的生产 Native Messaging 自动连接；离线加载属于需要手动 RPC 兼容配置的高级兼容路线，普通用户无需尝试。Windows 安装程序内置 FastDownload 配套的 aria2 下载引擎；Edge 商店中的扩展通过本机 Native Messaging 主机连接它。

## 2. 首次连接状态

1. 打开 Edge 扩展弹窗。
2. 如果已安装且服务正在运行，扩展会自动尝试连接并显示下载界面。
3. 如果提示服务未启动，点击 **启动下载服务**。
4. 如果服务已安装但连接异常，点击 **修复本地服务**，完成后重新检测。
5. 如果弹窗提示没有安装组件，请优先从 [Gitee 1.2.1 发布页](https://gitee.com/zhangsanlis-fourth-operation/FastDownload/releases/tag/v1.2.1) 下载并运行正式图形安装程序（备用：[GitHub Release](https://github.com/zhangsanlisijiayibingding-ops/FastDownload/releases/tag/v1.2.1)）。

正常自动连接时，不需要在设置页输入 RPC 地址或 Secret。

## 3. 添加并管理下载

### 从弹窗添加

1. 点击 Edge 工具栏中的 FastDownload 图标。
2. 粘贴一个或多个可直接下载的 HTTP/HTTPS 链接。
3. 点击 **添加到 FastDownload**。
4. 在任务列表中查看文件名、大小、下载进度、速度和剩余时间。

### 从网页右键添加

1. 打开包含文件直链的网页。
2. 对实际下载链接点击鼠标右键。
3. 选择 **使用 FastDownload 下载**。
4. 在弹窗中检查任务是否已出现。

### 控制任务

- 点击 **暂停** 暂停任务；点击 **继续** 恢复任务。
- 点击 **取消** 停止任务。
- 清除扩展任务记录不会删除 Downloads 文件夹中的已下载文件。
- 只有在拥有可信 SHA-256 值时，才填写文件完整性校验值；不要把“任务完成”与“已通过哈希校验”混为一谈。

默认下载目录为 `%USERPROFILE%\Downloads`。可在扩展设置页查看或修改允许用户调整的下载参数。

## 4. 可选：自动接管浏览器下载

自动接管默认关闭，不影响弹窗添加链接和右键下载。

1. 打开扩展设置页。
2. 开启 **自动接管浏览器下载** 并保存。
3. Edge 请求 `downloads` 可选权限时，按自己的需要选择允许或拒绝。
4. 仅在允许权限后，扩展才会尝试接管明确的 HTTP/HTTPS 文件下载。

接管流程保留浏览器下载作为备用，只有 aria2 确认文件下载完成且长度一致后才清理备用任务。遇到认证失败、aria2 失败或超时，会尝试恢复浏览器下载。关闭此功能并保存后，不影响普通手动下载。

## 5. 可选：需要 API Token 的站点

Civitai 等部分站点可能要求个人 API Token。普通用户无需配置此项；高级用户操作前请阅读 [常见问题与故障排查](FAQ-TROUBLESHOOTING.md) 的站点授权说明。

重要边界：

- 只配置自己有权访问的网站，并仅使用该网站官方提供的个人 API Token。
- 只支持 HTTPS 和 Bearer Token；不要使用 Cookie 导出或伪造登录态。
- Token 保存在本机 `chrome.storage.local`，这是非加密存储。保护好当前 Windows 用户账户，不要把 Token 放入截图、Issue、聊天或仓库。
- FastDownload 不读取或导出浏览器 Cookie；需要浏览器 Cookie 的站点请使用浏览器原生下载方式。

## 6. 高级：手动 RPC 连接兼容模式

1.2.1 默认使用 Native Messaging 自动连接。只有自动连接不可用、并且你明确需要兼容模式时，才使用本节。

1. 在扩展设置页打开 **高级连接设置**，切换到 **手动连接（兼容）**。
2. RPC 地址应使用本机回环地址：`http://127.0.0.1:6800/jsonrpc`。
3. RPC Secret 位于安装目录的本机配置中，不要复制或发送给他人。可在 PowerShell 7.6 或更高版本中运行下面的脚本，将 Secret 复制到剪贴板（不会将 Secret 打印到终端）：

   ~~~powershell
   pwsh -NoProfile -File "$env:LOCALAPPDATA\FastDownload\scripts\Show-Secret.ps1"
   ~~~

4. 将剪贴板内容粘贴到扩展设置的 RPC Secret 输入框，点击 **测试连接**，确认显示 `aria2 1.37.0 在线`，再点击 **保存设置**。
5. 不再需要时清空剪贴板。不要把 Secret 放入截图、Issue、聊天、网盘或代码仓库。

切勿将 RPC 监听地址改为 `0.0.0.0` 或公网 IP；FastDownload 的 RPC 服务应只监听本机回环地址。

## 7. 高级：查看服务状态

以下脚本要求 PowerShell 7.6 或更高版本。普通用户无需为正常使用执行这些命令。

~~~powershell
pwsh -NoProfile -File "$env:LOCALAPPDATA\FastDownload\scripts\Get-FastDownloadStatus.ps1"
~~~

健康状态通常应包含：

- `Service running : True`
- `RPC online : True`
- `Loopback only : True [127.0.0.1]`
- `Secret : configured (hidden)`
- `Autostart task : Ready`

如果显示离线，先回到扩展弹窗尝试 **启动下载服务** 或 **修复本地服务**。仍无法恢复时，再查看安装目录下 `data\fastdownload-service.log` 的最近记录；公开反馈前请先移除任何 Token、Secret 和完整下载 URL。

## 8. 高级：代理模式

FastDownload 默认使用 `auto` 模式；未检测到受支持的主 VPN 代理时可以直连。高级用户可选择：

- `auto`：自动检测代理；没有可用主代理时允许直连。
- `proxy`：强制代理；代理不可用时明确启动失败，不静默降级为直连。
- `direct`：手动直连。

示例（PowerShell 7.6+）：

~~~powershell
$FD = Join-Path $env:LOCALAPPDATA 'FastDownload'
pwsh -NoProfile -File "$FD\scripts\Set-FastDownloadProxyMode.ps1" -Mode auto -WaitSeconds 15 -WatchIntervalSeconds 5
pwsh -NoProfile -File "$FD\scripts\Get-FastDownloadStatus.ps1"
~~~

存在活动或等待中的下载任务时，后台 watcher 按设计不会重启 aria2 或立即切换当前网络路径。

## 9. 开发者本地加载

以下内容只适用于开发、测试或回滚，不是普通用户的安装方式：

1. 使用仓库中的 `tools\Build-DevExtension.ps1` 构建开发扩展。
2. 按开发文档注册开发 Native Host，再打开 `edge://extensions`。
3. 开启 **开发人员模式**，点击 **加载解压缩的扩展**，选择构建后的开发扩展目录。
4. 开发扩展使用独立 ID 和独立存储，与商店版分开。不要同时启用两个版本进行自动接管测试。

1.2.1 正式 Windows 安装器只注册官方 Edge 商店扩展使用的生产 Native Host；不要把普通的商店安装说明替换为开发者模式加载步骤。

## 10. 安全注意事项

- 不要把 RPC 地址改成 `0.0.0.0` 或公网 IP。
- 不要关闭 `rpc-listen-all=false` / `rpc-allow-origin-all=false`。
- 不要把 `config\secret.txt`、Secret、API Token、Cookie 或带签名的完整下载 URL 上传到网盘、Git、截图或公开 Issue。
- 不要为了加速无限提高连接数；部分服务器会限制并发连接。
- 不要手动删除 `data\session.txt`；这会影响未完成任务的断点续传。
- 卸载或清理时先阅读安装指南。默认卸载会保留本机配置、历史和下载文件。
