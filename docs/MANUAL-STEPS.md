# 手动步骤

以下步骤需要用户在浏览器里完成。自动化测试无法代替浏览器的安全确认。

## 1. 加载扩展

> 普通用户：先按 `README.md` 的“安装”章节运行 Windows 配套安装包启动本机 aria2，再从 Microsoft Edge 扩展商店安装 **FastDownload 1.1.1**（Store ID `0RDCKF410B1K`）。以下开发者模式步骤仅用于本地测试或回滚。

### Edge（扩展商店）

1. 打开 Microsoft Edge 扩展商店中的 FastDownload 页面（`https://microsoftedge.microsoft.com/addons/detail/mfcdlgoeofmeagflclgafbfbfclbhaio`）。
2. 点击 **获取** 并确认添加；或打开 `edge://extensions`，在已安装扩展列表确认 **FastDownload 1.1.1** 已启用。
3. 打开扩展设置页，填入本机安装器生成的 RPC Secret 并点击 **测试连接**。

### Edge（开发者本地加载）

1. 地址栏打开 `edge://extensions`。
2. 开启 **开发人员模式**。
3. 点击 **加载解压缩的扩展**，选择安装目录下的 `extension`（通常为 `%LOCALAPPDATA%\FastDownload\extension`）。
4. 如果出现“关闭开发人员模式下的扩展”，选择 **以后再说** 或保留扩展，**不要**选择“关闭扩展”。
5. 本地加载版 ID 通常为 `kpgpkegjgceifcmmncnjnpfgekhilmka`，与商店版 ID `mfcdlgoeofmeagflclgafbfbfclbhaio` 不同、存储隔离；详见 [EDGE-LOCAL-UPGRADE.md](EDGE-LOCAL-UPGRADE.md)。

### Chrome（开发者本地加载）

1. 地址栏打开 `chrome://extensions`。
2. 开启右上角 **开发者模式**。
3. 点击 **加载已解压的扩展程序**。
4. 选择安装目录下的 `extension`，通常为 `%LOCALAPPDATA%\FastDownload\extension`。
5. 确认扩展卡片显示 **FastDownload 1.1.1**，没有红色错误。

> Chrome 稳定版可能不接受命令行 `--load-extension` 自动加载第三方扩展，这是浏览器的
> 安全限制；手动加载流程不受影响。

## 2. 填入 RPC Secret

在 PowerShell 7.6 LTS 中运行：

```powershell
pwsh -NoProfile -File "$env:LOCALAPPDATA\FastDownload\scripts\Show-Secret.ps1"
```

脚本只把 Secret 复制到剪贴板，不打印。

1. 点击扩展图标 → 设置（齿轮）。
2. 在 **RPC Secret** 中粘贴。
3. 点击 **测试连接**，应显示 `aria2 1.37.0 在线`。
4. 点击 **保存设置**。
5. 建议清空剪贴板。

不要把 Secret 发到聊天、截图、网页或代码仓库。

## 3. 验证右键菜单

1. 打开任意网页。
2. 在普通链接上右键。
3. 应看到 **使用 FastDownload 下载**。
4. 点击后，扩展徽标短暂显示 `↓`，弹窗中出现任务。

如果菜单没有出现，在扩展管理页确认扩展已启用，点击“重新加载”后再试。

## 4. 验证任务管理

1. 点击扩展图标。
2. 粘贴一个公开测试链接，例如：
   `https://speed.cloudflare.com/__down?bytes=1048576`
3. 点击 **添加到 FastDownload**。
4. 检查任务是否显示大小、百分比、速度、剩余时间。
5. 点击 **暂停**，状态变为“已暂停”；点击 **继续**，恢复下载。
6. 点击 **取消** 可停止任务；已经下载的临时文件可能保留在磁盘。

## 5.（可选）开启自动接管

1. 设置页打开 **自动接管浏览器下载**。
2. 点击 **保存设置**。
3. 浏览器请求 `downloads` 权限时选择允许。
4. 打开一个直接返回文件的 HTTP/HTTPS 链接测试。
5. 预期：浏览器下载被暂停并交给 aria2；aria2 离线或提交失败时，浏览器下载继续。

关闭开关并保存后，扩展会移除可选的 `downloads` 权限。

## 5.1（可选）配置需要登录/API Token 的站点（Phase 13.2.1 / 13.2.2）

1. 打开扩展设置页，找到 **站点授权（可选）**。
2. 填写 HTTPS 站点地址（例如 `https://civitai.com`；明文 HTTP 会被拒绝）、认证方式 **Bearer Token**（自定义请求头模式已禁用）和从站点账户页生成的个人 API Token。
3. 同站子域名默认**不勾选**；仅当站点通过同站 CDN（如 `b2.civitai.com`）跳转且预检被权限阻止时，才手动勾选“同时允许该站点的子域名”，点击 **保存站点授权**。在 Edge 弹出的可选权限提示中允许访问该站点（及手动勾选的子域名）和可选 `webRequest`（仅用于观察本扩展自身下载预检的重定向域名）。
4. 保存后 Token 输入框会清空，列表不会显示 Token。`chrome.storage.local` 是非加密的扩展私有本地存储，请保护 Windows 设备账户。
5. 通过弹窗或右键“使用 FastDownload 下载”测试。若链接 307 跳转到外部 CDN（如 Civitai 的 Cloudflare R2）且尚未授权，弹窗会依次提示 **启用 CDN 域名检测** 与 **允许访问 CDN 域名 `<实际域名>`**；点击并在 Edge 权限提示中允许该精确 HTTPS origin（`https://<host>/*`）后自动重试。不会请求所有网站权限。若拒绝权限、站点要求浏览器登录 Cookie，或认证文件直接由原站点返回，使用弹窗“用浏览器原生下载”或右键“用浏览器原生下载（需要登录/授权时）”。
6. 不要把 Token 粘贴到聊天、截图或 issue；可在设置页删除规则、在 Edge 扩展网站访问权限中撤销已授予的站点/CDN 权限，或在站点账户页撤销 Token。

## 6. 查看服务状态

```powershell
pwsh -NoProfile -File "$env:LOCALAPPDATA\FastDownload\scripts\Get-FastDownloadStatus.ps1"
```

健康状态应包含：

- `Service running : True`
- `RPC online : True`
- `Loopback only : True [127.0.0.1]`
- `Secret : configured (hidden)`
- `Autostart task : Ready`
- `Proxy mode / Runtime state / Watcher`（Phase 13.2 新增，表示代理或直连、等待/失败原因与后台 watcher）

## 7. 代理模式（Phase 13.2）

```powershell
$FD = Join-Path $env:LOCALAPPDATA 'FastDownload'
# auto（默认）/ proxy（强制代理，不降级直连）/ direct（手动直连）
pwsh -NoProfile -File "$FD\scripts\Set-FastDownloadProxyMode.ps1" -Mode auto -WaitSeconds 15 -WatchIntervalSeconds 5
# 查看状态与日志
pwsh -NoProfile -File "$FD\scripts\Get-FastDownloadStatus.ps1"
Get-Content "$FD\data\fastdownload-service.log" -Tail 30
```

详见 [VPN-PROXY.md](VPN-PROXY.md)。存在活动/等待任务时 watcher 不会重启 aria2 或切换网络路径。

## 8. 不要做的事

- 不要把 RPC 地址改成 `0.0.0.0` 或公网 IP。
- 不要关闭 `rpc-listen-all=false` / `rpc-allow-origin-all=false`。
- 不要把 `config\secret.txt` 上传到网盘、Git 或聊天。
- 不要为了加速把 `max-connection-per-server` 无限制调高；多数站点会拒绝。
- 不要直接删除 `data\session.txt`；否则服务重启后无法恢复未完成任务。已完成任务留下的过期签名快照由扩展在队列空闲时自动刷新，活动/暂停/等待任务不会被刷新触碰。
- 不要在公开 issue 中粘贴 Secret 或带签名的下载 URL；`data\session.txt` 及其备份按当前用户 ACL 保护，不要复制到其他位置或公开。
