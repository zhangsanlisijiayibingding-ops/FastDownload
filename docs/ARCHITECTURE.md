# 架构说明

## 组件

```text
┌──────────────────────────────┐
│ Chrome / Edge MV3 扩展       │
│  background service worker   │
│  popup.html / options.html   │
└──────────────┬───────────────┘
               │ JSON-RPC over HTTP
               │ http://127.0.0.1:6800/jsonrpc
               ▼
┌──────────────────────────────┐
│ aria2c.exe                   │
│  loopback RPC only           │
│  session + .aria2 resume     │
└──────────────┬───────────────┘
               │ 文件写入
               ▼
      %USERPROFILE%\Downloads
```

### 扩展

- `background.js`：右键菜单、RPC 提交、自动接管调度、alarm 恢复、徽标反馈。
- `lib/intercept.js`：浏览器/aria2 状态机、监控、完成清理和失败恢复。
- `lib/privacy.js`：URL 脱敏、错误清洗和 SHA-256 指纹。
- `popup.html/js`：任务列表、批量链接、暂停/继续/取消。
- `options.html/js`：RPC 地址/Secret、下载参数（含默认关闭的“保留服务器文件修改时间”）、智能连接数和自动接管开关。
- `lib/filename.js`：对 URL 最后路径段的 percent-encoding 做通用解码与 Windows 安全规范化（截断时保留扩展名）；仅在存在可解码文件名时传递 aria2 `out` 选项，普通未编码 URL 保持 aria2 原生命名规则；若已观察到服务器 `Content-Disposition` 文件名（`contentDispositionFileName`），则抑制 `out` 让服务器文件名优先。
- `lib/site-auth.js`：带站点规则的预检结果透传 `Content-Disposition`；对已有 host 权限的公开 origin（本地回环或用户授权站点），当 URL 需要解码文件名时做一次匿名 `Range: bytes=0-0` 预检读取该响应头；无权限 origin 不发起额外请求。`popup.js`/`background.js`/`intercept.js` 将结果传入 `withDecodedUrlFileName`。
- 内置 aria2 1.37.0 补丁：`util::getContentDispositionFilename` 在 `content-disposition-default-utf8=true` 且为普通 `filename=` 参数时，对有效百分号编码序列做 UTF-8 解码（拒绝 NUL、无效 UTF-8），随后继续拒绝路径分隔符与目录穿越；修复 LiblibAI CDN 等服务器返回编码文件名的问题。
- 修改时间：`downloadOptions` 默认传 `remote-time=false`（本地下载时间），仅在用户开启“保留服务器文件修改时间”时传 `true`；配置模板默认值同样为 `remote-time=false`。
- `lib/aria2.js`：无第三方依赖的 JSON-RPC 客户端。
- `lib/settings.js`：默认设置、回环地址校验、任务参数。
- `lib/adaptive.js`：吞吐量采样、连接数探测、回退、降速收缩和服务器连接上限检测。
- `lib/format.js`：大小、速度、剩余时间、任务名和状态格式化。

弹窗每约 1.2 秒轮询 `tellActive`、`tellWaiting`、`tellStopped`。任务状态以 aria2 为准，
因此扩展重新加载或浏览器重启不会丢失任务。

### 智能连接数

- 设置默认关闭；仅新建并由 FastDownload 登记的 aria2 GID 纳入控制，不扫描或修改其他任务。
- 新任务从 1 个连接开始，目标上限为设置中的 `min(split, maxConnectionPerServer)`。
- `background.js` 使用 `chrome.alarms` 约每 30 秒采样；Service Worker 休眠、系统繁忙或浏览器调度可能延迟，不能视为精确定时器。
- `adaptiveTasks` 只保存在 `chrome.storage.local`，按 GID 记录连接上限、吞吐量采样和探测状态，不保存下载 URL。
- `lib/adaptive.js` 每次最多试探增加一个连接；吞吐量达到动态增益门槛才保留，否则恢复探测前连接数；连续低速窗口会逐步收缩连接数。
- 如果 aria2 实际连接数持续达不到目标值，控制器会降低安全上限并停止继续探测，避免反复撞击服务器连接限制。
- 每个任务完成、失败或移除后清理对应状态；关闭智能模式时，已登记任务恢复创建时的连接上限。控制器串行执行 RPC，避免多个 alarm 并发修改同一任务。

### 下载历史

- 独立历史存储在 `chrome.storage.local["fastDownloadHistory"]`，与设置、自动接管 pending、
  `adaptiveTasks` 和 session cache 分离；不由 aria2 进程内存或 session 充当历史数据库。
- `background.js` 是唯一历史写入者。它通过分页 `tellStopped` alarm 补录，并监听 aria2
  WebSocket 的 start/pause/stop/complete/error 通知；start/pause 登记任务实例，终态通知先
  通过 `tellStatus` 核实，paused/active/waiting 不进入历史。
- `lib/history.js` 的 `HistoryRepository` 使用串行写队列、稳定历史实例 ID、服务器指纹和
  幂等合并；`instances` 持久化活动/终态任务实例，使同一 GID 的新生命周期不会错误合并，
  Service Worker 重启后仍可识别同一实例。
- 容量限制为 1000 条和 4 MiB，删除使用 tombstone 防止被下一次 stopped 同步回填；GID
  在无活动观察/快照缺口证据且内容完全相同时仍是已知识别边界。
- 历史只保存脱敏展示 URL、SHA-256 URL 指纹、文件名、大小、状态、错误脱敏信息和时间戳；
  不保存原始签名 URL 或完整本地路径。
- popup 先读取本地历史，再合并 `getDashboard`；aria2 离线时仍显示本地历史。历史记录只允许
  查看、复制脱敏信息和删除，不提供暂停/继续，不作为重新下载依据。
- 删除/清空只调用 `removeDownloadResult` 处理 stopped 结果，不调用 `forceRemove`，
  不删除已下载文件，也不影响 active/waiting 队列。
- 清空历史时若 RPC 离线，写入 `pendingClear`；第一次成功重连会显式跳过并移除全部旧
  stopped 结果，不补录旧历史，离线期间完成的任务历史可能不保留，popup 会显示该降级说明。
- 已知限制：Service Worker 休眠期间通知丢失且 aria2 随后重启时，无法补回未保存历史。
  详细边界见 [docs/PHASE12.3-HISTORY.md](PHASE12.3-HISTORY.md)。
- 会话快照刷新（Phase 13.2.2 收尾）：`lib/history-sync.js` 的 `refreshSessionSnapshotIfIdle`
  在终态通知（complete/error/stop）完成历史写入后，以及每次历史 alarm 同步后调用。它先以
  `getGlobalStat` 和 `tellActive`/`tellWaiting` 双重确认没有 `active`/`waiting`/`paused` 任务，
  只有队列完全空闲才调用 `aria2.saveSession` 把可能含过期签名 URI 的周期性快照覆盖为空；
  有未完成任务时直接跳过，不重写 session、不修改任务或控制文件，保留断点续传。刷新失败被
  隔离为 best-effort，不影响历史写入/下载，下一次终态通知或同步自动重试；stopped 结果与
  扩展历史不清除。

### aria2 服务

- 由 `aria2c.exe --conf-path=...` 启动。
- RPC 仅绑定 `127.0.0.1:6800`。
- `enable-rpc=true`、`rpc-listen-all=false`、`rpc-allow-origin-all=false`。
- 默认 `split=8`、`max-connection-per-server=8`、`max-concurrent-downloads=3`、
  `min-split-size=10M`。
- `continue=true`、`save-session`/`input-file` 指向 `data\session.txt`，
  `save-session-interval=30`。
- 下载默认写入 `%USERPROFILE%\Downloads`，扩展可按任务覆盖目录。

### 脚本

- `Install-FastDownload.ps1`：优先校验并安装安装包内置的 FastDownload-patched aria2 1.37.0（固定候选/补丁 SHA-256，失败自动回滚；仅无 payload 的源码目录回退下载官方 aria2 并校验 zip 哈希）、生成 Secret、写配置、保护 ACL、注册计划任务、启动服务；安装时保护 `data` 目录并随安装树复制用户文档与 GPL/依赖合规材料。
- `Start-FastDownload.ps1`：互斥锁 + PID/端口检查，避免重复实例；启动前再次保护
  `data` 目录及 session/log ACL。
- `Stop-FastDownload.ps1`：优先 RPC `saveSession` + `shutdown`；仅在必要时强制结束
  本项目自己的进程。
- `Get-FastDownloadStatus.ps1`：服务、RPC、监听地址、会话、任务统计。
- `Uninstall-FastDownload.ps1`：停止服务、移除计划任务、备份配置、删除安装目录。

## 自动接管顺序

`background.js` 监听 `chrome.downloads.onCreated`：

1. 检查自动接管开关和可选 `downloads` 权限。
2. 过滤非 HTTP(S)、扩展自身发起的下载、最近已提交 URL（SHA-256 指纹）。
3. 暂停浏览器下载并确认暂停状态；保留 browser download item，不提前取消或 `erase`。
4. 在提交前把 `submitting` 状态和 URL 指纹写入 `chrome.storage.local`。
5. 提交 `aria2.addUri`，或复用已有任务；如果提交超时，按 URL 指纹查询 active/waiting/
   stopped 任务，找到则复用，找不到也不盲目重复提交。
6. 轮询 `aria2.tellStatus` 等待首字节。首字节后进入 `monitoring`，浏览器副本仍保持暂停。
7. `chrome.alarms` 每分钟驱动一次监控；`chrome.downloads.onChanged` 也会触发复核。
8. `status=complete` 且完成长度一致后，才取消并清理浏览器备用任务。
9. `status=error/removed`、任务消失或完成长度不一致时，恢复浏览器暂停的下载；无法恢复时
   记录 `restore-failed`。
10. RPC 暂时不可用时只更新错误信息，保留 pending，不删任务、不恢复浏览器、不判定成功。
11. `chrome.storage.local` 的 `autoInterceptPending` 是权威状态；`chrome.storage.session`
   只保存同状态的缓存。
12. 浏览器重启或 Service Worker 重启后从 local pending 恢复；alarm 在仍有 pending 时重建。

状态：

```text
pausing
  -> submitting -> submitted -> monitoring -> retiring -> (clear)
  -> (browser missing) -> restore-failed
monitoring
  -> complete -> retiring -> clear
  -> error/removed -> cleanup aria2 -> browser recovery
       -> started -> browser-recovering -> complete -> clear
       -> retryable -> browser-recovering (limited backoff)
       -> permanent -> restore-failed (retain)
  -> RPC error -> monitoring (retain)
```

## 安全边界

- 扩展的 RPC 客户端拒绝非回环主机，避免 Secret 外发。
- Secret 不出现在源码、日志或安装清单中。
- 扩展没有 Cookie、历史、全站访问权限。
- 自动接管持久化状态只保存脱敏 URL；去重键为 SHA-256 指纹，错误信息移除 URL 凭据。
- 必需权限增加 `alarms`，用于 Service Worker 休眠后的监控；host 权限不扩大。
- aria2 的 `data` 目录、session 和日志由安装/启动脚本限制为当前用户 ACL。目录授予继承
  ACE，已有文件逐个授予显式 FullControl ACE；创建 session/日志后再次校验，失败则禁止启动。
- 卸载脚本只接受规范化后精确等于 `%LOCALAPPDATA%\FastDownload` 的路径。
- aria2 不监听公网，不修改防火墙。
- 自动接管默认关闭，`downloads` 是可选权限。

## 失败与恢复

- **aria2 离线**：扩展保留浏览器原生下载；如果已有 pending，则保留状态并等待 RPC 恢复。
- **HTTP 401/403 或任务报错**：扩展清理 aria2 结果，恢复浏览器暂停或可续传的下载，并持续监控浏览器到完成。
- **浏览器恢复请求**：`downloads.resume()` 的 Promise 只表示请求被接受；必须重新读取
  `chrome.downloads.search`，观察到 `in_progress && paused=false` 才算重新开始。恢复成功后
  保持 `browser-recovering`，不提前清除 pending。
- **浏览器重启后的 interrupted**：`interrupted + canResume=true` 会尝试 resume；如果仍为
  interrupted，则在有限次数和退避内重试；`canResume=false`、`USER_CANCELED` 或 missing
  进入 `restore-failed`。
- **首字节超时**：20 秒内没有传输证据时清理任务并恢复浏览器下载。
- **浏览器下载已完成**：扩展删除已提交的 aria2 任务，避免保留两份。
- **RPC 暂时不可用**：不判定成功/失败，不删除任务，不恢复浏览器；alarm 继续重试。
- **无法恢复浏览器**：保留 `restore-failed` 状态并记录具体原因，不宣称成功。
- **扩展 service worker 重启**：从 `chrome.storage.local` 读取 pending；session 只是缓存。
- **浏览器重启**：local pending 仍在；alarm 在仍有 pending 时重建。
- **aria2 服务重启**：通过 session 文件恢复未完成任务；已暂停任务在继续时应用控制文件偏移。
- **RPC 鉴权失败**：设置页显示错误；不会静默降级为浏览器下载。

## 版本与兼容性

- Manifest V3，最低 Chrome/Edge 120。
- 目标 aria2 1.37.0；其他 1.3x 版本通常兼容，但安装器固定校验官方 1.37.0。
- 自动接管使用 Chromium 的 `downloads` API；浏览器策略禁用该 API 时不可用。

## 代理运行策略与 watcher（Phase 13.2）

- `config\proxy.json` 控制 `mode=auto|proxy|direct`、`waitSeconds`（0–300，默认 15）、`watchIntervalSeconds`（1–300，默认 5）；`Set-FastDownloadProxyMode.ps1` 负责校验与原子写入。
- `Start-FastDownload.ps1` 解析策略：`direct` 清空代理直接启动；`proxy` 在有界等待内必须获得健康主 VPN/系统代理，否则写 `startup-failed` 并非零退出（不直连）；`auto` 有健康代理用代理，仅有 `clashExtra` 辅助核心或无主核心立即直连，主核心存在但端口未就绪时有界等待后显式直连并记录原因。
- `Aria2Common.ps1` 新增 `Get-FastDownloadHelperCoreProcesses`、`Get-FastDownloadProxyDiagnostic`、运行时状态/日志与 watcher 进程管理。主代理身份校验仍要求：主 `core.exe`（非 `clashExtra` 配置）→ 配置 `mixed-port` → 监听仅回环且 OwningProcess 一致 → TCP 健康；系统代理启用时同样要求归属于该主核心。
- `Watch-FastDownloadProxy.ps1` 作为独立后台进程（`data\proxy-watch.pid`，保持单实例互斥）周期读取配置与 `aria2.getGlobalOption`：若实际代理与目标不一致且存在 `active`/`waiting` 任务，只记录 `rebind-pending`，不重启 aria2、不终止任务、不切换路径；空闲时调用 `aria2.changeGlobalOption` 热更新 `http-proxy`/`https-proxy`（空字符串清空）并复核。`proxy` 模式 VPN 消失进入 `waiting-proxy` 并保持原代理，不降级直连。
- `Stop-FastDownload.ps1` 先停止 watcher 再停止 aria2；`Get-FastDownloadStatus.ps1` 输出代理模式、运行状态/原因、实际生效代理、watcher PID 与日志路径。所有状态变化写 `data\fastdownload-service.log`（不写 Secret）。

## 需要登录授权站点的下载兼容层（Phase 13.2.1 / 13.2.2，含凭据专项审查）

- `extension/lib/site-auth.js`：站点授权规则校验/本地存储（`siteAuthRules`）、精确 HTTPS origin 匹配、默认关闭同站子域名（显式 opt-in 才生成通配权限模式）、匿名优先预检、Bearer Token 预检（自定义请求头模式已禁用；旧规则加载时丢弃并在解析阶段 fail-closed 不发起 fetch）、跨域签名地址解析、HTTPS 目标强制、登录页/401/403/404/410 分类、aria2 错误分类（401→24；403/410→22+`status=...`；404→3）。
- Phase 13.2.2 外部 CDN 兼容：当站点 307 跳转到未授权的跨域 CDN（例如 Civitai 的 Cloudflare R2，且 R2 响应无 CORS 头）时，匿名/带 Token 的 `fetch` 预检会因 CORS 失败。扩展通过可选 `webRequest` 权限仅观察自身预检请求的 `onBeforeRedirect`/`onErrorOccurred`：监听器只在预检观察存在时惰性安装，过滤 `https://*/*`，严格匹配待观察 URL、多跳重定向链和扩展自身 `initiator`，最后一个观察结束后移除；空闲时不监听浏览活动，不读取 headers/Cookie。发现实际 CDN origin 后由弹窗用户手势请求精确 `https://<cdn-host>/*` 权限；`webRequest` 不是静态权限，不持久化重定向签名 URL。重定向目标是登录/认证页时直接归类为 `auth-login-required`，不再为登录页请求 host 权限。错误分类新增 `cdn-permission-discovery-required`、`cdn-permission-required`、`signed-link-expired`（跨域 401/403）、`auth-network-error`（含 `net::ERR_*` 原因）与 `internal-error`（异常信息经 `redactText` 脱敏）。
- 凭据边界：Token 只存在于 `chrome.storage.local`（扩展私有但非加密）和扩展自身 `fetch` 的 `Authorization: Bearer ...` 请求头中；`fetch` 使用 `credentials: 'omit'`、`redirect: 'follow'`。双源 Edge 实测证明浏览器只在跨 origin 重定向移除 `Authorization`，而 `X-API-Key`/`X-Custom-Token` 等自定义头会被转发，因此仅保留 Bearer 模式；明文 HTTP origin 与 HTTP 重定向目标均被拒绝。交给 aria2 的 `targetUrl` 永远不带 Token，也不向 aria2 传递 `header` 选项。同 origin 直接认证响应会被拒绝并回退浏览器原生下载。
- 入口集成：
  - `popup.js` 手动添加：逐 URL 调用 `resolveAuthorizedDownload`；失败显示原因与“用浏览器原生下载”按钮；失败任务卡片显示中文原因及“浏览器下载”动作。
  - `background.js` 右键菜单：主菜单走同一解析流程；新增“用浏览器原生下载（需要登录/授权时）”直接打开浏览器标签页复用登录态。
  - 自动接管：`continueThresholdWait` 在暂停浏览器副本前先解析；预检失败则保留浏览器下载并记录可见警告；aria2 返回认证错误时 `intercept.js` 按 `auth-required/auth-forbidden/link-expired` 恢复浏览器下载，并在 pending/status 中保留原因供弹窗顶部提示。
- 权限与存储范围：manifest 无 `externally_connectable`、`web_accessible_resources`、`content_scripts`；Token 仅同扩展上下文可访问且为本地非加密存储；静态 permissions 仍为 `contextMenus`、`storage`、`alarms`，静态 host 仍仅本机回环；`downloads`、`webRequest`、站点 origin 与实际 CDN origin 均为可选权限，由用户手势在设置页保存或弹窗授权按钮触发请求，按实际域名请求，不申请所有网站权限，不读取浏览器 Cookie。
- 异常修复与测试：`background.js` 正确导入 `redactText`，右键/自动接管预检失败不再抛出 `ReferenceError`；新增 `tests/Test-StaticImports.mjs` 静态检查导入/导出/未定义本地调用，`tests/Test-CdnPermission-E2E.mjs` 覆盖缺失 CDN 权限、精确域名授权 UI、浏览器回退、自动接管保留浏览器下载与无 `redactText` 异常路径；`Test-AuthCompat-E2E` 继续覆盖手动/自动接管成功路径，`Test-BackgroundMock` 覆盖右键菜单失败路径。
- 签名链接与测试清理：扩展历史/状态/错误/任务详情对查询串与签名标记脱敏（`Test-AuthCompat-E2E` 校验）；aria2 自身 `data\session.txt`/错误日志的本地明文边界由当前用户 ACL 保护并在审计文档中说明；`Protect-FastDownloadData` 会移除其他主体的显式 ACE，使 session/日志/备份只保留当前用户 FullControl，`Test-DataAcl.ps1` 覆盖 session、备份与外层 Allow ACE 场景。`Test-Extension.mjs` 不再调用全局清空历史，只通过逐条“删除记录”/测试 URL 归属清理本轮测试 GID。
