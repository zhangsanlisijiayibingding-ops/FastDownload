# 安全说明

## 支持范围

当前维护版本为 **1.1.x**。安全修复会优先应用到主分支。

## 报告安全问题

请**不要**在公开 issue 中粘贴：

- RPC Secret
- GitHub Token、Cookie 或其他凭据
- 带签名参数的私有下载 URL
- 包含个人目录的日志或截图

仓库发布到 GitHub 后，请使用仓库的 **Private vulnerability reporting / Security
Advisories** 私下报告。如果该渠道尚未启用，请通过维护者公开资料中的私下联系方式联系，
并先只说明影响范围和复现条件，不要附带真实 Secret。

报告时可以提供：

- 受影响版本和操作系统
- 最小复现步骤
- 预期行为和实际行为
- 已脱敏的日志片段

## 安全模型

### 本机边界

- aria2 JSON-RPC 只监听 `127.0.0.1:6800`。
- 不开启 `rpc-listen-all`，不开启 `rpc-allow-origin-all`。
- 安装器不创建、不修改、不删除防火墙规则。
- 不监听公网端口。

### Secret 处理

- 安装时用加密安全随机数生成 256 位 Secret。
- Secret 仅保存在：
  - `%LOCALAPPDATA%\FastDownload\config\secret.txt`
  - `%LOCALAPPDATA%\FastDownload\config\aria2.conf`
  - 扩展的 `chrome.storage.local`
  - 用户主动运行 `Show-Secret.ps1` 后的剪贴板
- `secret.txt` 和 `aria2.conf` 的 ACL 仅授予当前 Windows 用户。
- 安装备份目录也限制为当前用户。
- Secret 不写入源码、README、日志、安装清单或测试输出。
- 扩展只允许连接回环地址；RPC URL 不能指向远端主机，防止 Secret 被外发。

### 扩展权限

必需权限：

- `contextMenus`：右键菜单。
- `storage`：保存本机 RPC 设置和持久 pending 状态。
- `alarms`：Service Worker 休眠后定期检查 aria2 任务和恢复流程。

可选权限：

- `downloads`：仅在用户开启“自动接管浏览器下载”时请求。
- `webRequest`：仅在保存站点授权或点击“启用 CDN 域名检测”时由用户手势请求；仅在自身预检观察存在时惰性安装监听，过滤 HTTPS、匹配扩展自身 `initiator` 与待观察 URL，观察结束立即移除，不用于抓包或读取 Cookie。

可选网站权限（`optional_host_permissions`）：

- 更新链接时只请求新旧链接的精确 origin；
- 保存站点授权时只请求该精确 HTTPS 站点 origin（及显式勾选的同站子域名）；
- 实际跳转到外部 CDN 时只请求该精确 `https://<cdn-host>/*` origin。

静态主机权限：

- `http://127.0.0.1/*`
- `http://localhost/*`

没有申请静态 `cookies`、`history`、`tabs`、`webRequest`、`downloads`、`scripting` 或 `<all_urls>`。

### URL 与日志隐私

- 原始下载 URL（可能含签名、Token 或短期凭据）只在内存中用于：
  - 提交给本机回环 aria2 的实际下载请求；
  - 与 aria2 的 `files[].uris[]` 做精确 URL 去重。
- 扩展的持久化状态不保存原始 URL：
  - `lastAction` 和 `lastAutoIntercept` 只保存脱敏展示 URL；
  - `chrome.storage.local` 的 `autoInterceptPending` 只保存展示 URL、GID、URL 的
    SHA-256 指纹、阶段和时间；
  - `chrome.storage.session` 的 `autoInterceptPendingCache` 仅是同一状态的缓存；
  - `submittedUrls` 的键是 URL 的 SHA-256 指纹，不是 URL 本身。
- 脱敏展示 URL 会删除用户名/密码、查询参数、片段和令牌样式的路径目录；疑似令牌文件名
  也会被隐藏。
- aria2 RPC 错误、自动接管错误和弹窗错误在写入存储或展示前会移除 URL 查询参数、
  `Authorization`、`Cookie`、Bearer Token、JWT 等凭据片段。
- 扩展启动时会把旧版本遗留的原始 `url` 字段和 session pending 迁移为脱敏形式，并丢弃旧的
  明文去重键。
- 边界：aria2 自身的 `data\session.txt` 为断点续传保存任务 URL。`data` 目录、session 文件
  和 stdout/stderr 日志由安装/启动脚本显式限制为当前用户 ACL；这仍是本地明文，不应上传、
  分享或打包给他人。

### 自动接管顺序

1. 浏览器创建下载。
2. 扩展暂停该下载，并保留 browser download item；不提前取消、不 `erase`。
3. 扩展先持久化 `submitting` 状态和 URL 指纹，再提交 aria2 任务（或复用已有任务）。
4. 扩展轮询 `aria2.tellStatus`。首字节只表示 aria2 已开始，浏览器副本继续暂停。
5. 进入 `monitoring` 状态，由 `chrome.alarms` 周期检查，`chrome.downloads.onChanged`
   也会触发状态复核。
6. aria2 `status=complete` 且完成长度一致后，才取消并清理浏览器备用任务。
7. aria2 `status=error`/`removed`/任务消失或完成长度不一致时，恢复浏览器下载。
   `interrupted + canResume=true` 也会调用 `downloads.resume`；必须重新读取状态并观察到
   浏览器真正开始传输，恢复请求返回本身不算成功。失败时有限次退避重试；持续失败记录
   `restore-failed` 并保留状态。
8. 恢复成功的浏览器任务进入 `browser-recovering`，pending 不提前清除，持续监控到文件
   完成或再次明确失败。RPC 暂时不可用时保留 pending，不判定成功或失败。
9. `addUri` 超时或 Worker 在 GID 写入前被回收时，恢复流程按 URL 的 SHA-256 指纹扫描
   active/waiting/stopped 任务；找到则复用，找不到也不盲目再次 `addUri`。
10. 浏览器重启后从 `chrome.storage.local` 恢复 pending；session 清空不会丢失权威状态。

扩展不读取 Cookie，不注入页面脚本，不使用远程 CDN、统计或遥测。

### 卸载路径

`Uninstall-FastDownload.ps1` 只接受规范化后精确等于 `%LOCALAPPDATA%\FastDownload` 的
安装根目录。比较使用完整路径和 `OrdinalIgnoreCase`，不再使用 `StartsWith` 前缀判断，
因此相邻目录（如 `LocalFastDownload\FastDownload`）、同名嵌套目录和路径穿越目标都会被
拒绝。卸载根目录如果是重解析点也会被拒绝。删除仍受 `ShouldProcess` / `-WhatIf` 保护。

## 运行时建议

- 不要把 `rpc-listen-all` 改为 `true`。
- 不要把 `config\secret.txt` 上传到网盘、Git、聊天或截图。
- 不要在公开 issue 中粘贴 `aria2.conf`，其中包含 Secret。
- 不要使用来源不明的 aria2 二进制；安装器会校验官方 Release 的 SHA-256。
- 更新扩展后重新加载扩展，并确认仍然只使用本机 RPC。
- 如需分享日志，先删除下载 URL 中的签名参数和个人路径。

## 已知边界

- 不提供 DRM 绕过。
- 不读取浏览器 Cookie，因此需要登录态的下载不会被自动接管。
- 自动接管依赖 Chromium 的 `downloads` API；浏览器策略禁用该 API 时不会接管。
- 自动接管等待首字节的上限为 20 秒；较慢或排队中的任务会回退到浏览器下载。
- 首字节后浏览器副本继续暂停，直到 aria2 完成或失败；如果用户在监控期间恢复浏览器，
  扩展会停止 aria2 并让浏览器继续。浏览器重启后如果 DownloadItem 为
  `interrupted` 且 `canResume=true`，扩展会尝试 resume；`canResume=false`、
  `USER_CANCELED` 或记录不存在时只能保留 `restore-failed`。
- `data` 目录使用当前用户继承 ACE；已有 session/日志文件逐个获得显式 FullControl ACE。
  ACL 校验失败会阻止启动 aria2，不会静默继续。
- 如果浏览器备用任务被用户删除、系统清理或无法 resume，扩展无法凭空恢复它；会记录
  `restore-failed` 并保留必要状态，不能宣称下载已恢复。
- `alarms` 的最小周期为 1 分钟（当前实现）；任务完成后最多约 1 分钟才清理浏览器备用任务。
- 浏览器重启后使用 local pending 恢复；如果 Chrome 下载数据库中的 item 已不可用，仍可能
  只能报告无法恢复。session cache 被清空不会影响权威状态。
- 浏览器厂商可能对命令行加载未打包扩展有限制；这不影响手动加载流程。
