# FastDownload 1.1.0 权限与隐私说明（商店隐私政策文本依据）

## 1. 静态权限保持最小化

扩展 `extension/manifest.json` 的安装时静态权限保持为：

- `contextMenus`：右键菜单“使用 FastDownload 下载”。
- `storage`：保存本地设置、下载历史与临时去重状态（仅扩展本地存储，不上传服务器）。
- `alarms`：Service Worker 被回收后的定时恢复/历史同步。
- `host_permissions`：仅 `http://127.0.0.1/*` 与 `http://localhost/*`，用于访问本机 aria2 JSON-RPC（默认 6800 端口，可在设置中修改，仅允许回环地址）。
- `optional_permissions: ["downloads", "webRequest"]`：`downloads` 仅在用户开启“自动接管浏览器下载”时请求；`webRequest` 仅在保存站点授权或用户点击“启用 CDN 域名检测”时由用户手势请求，仅用于观察本扩展自身预检请求的重定向链/错误。监听器仅在预检进行期间惰性安装（HTTPS 过滤、精确待观察 URL/多跳链、扩展自身 `initiator` 严格匹配），观察结束后移除，不用于页面抓包、空闲监听或 Cookie 读取。关闭或拒绝后不影响普通手动下载。

安装时**不授予**任何外部网站 host 权限，也不授予 `webRequest`、`downloads`、`cookies`、`tabs`、`history`、`management` 等可选权限；静态权限中不含 `<all_urls>`。站点 origin 与实际 CDN origin 只在用户点击保存/授权按钮后按实际域名请求。

## 2. 可选 host 权限（Phase 10.2-A2 新增，Phase 13.0 收紧审查）

`optional_host_permissions: ["http://*/*", "https://*/*"]` 仅用于以下用户触发场景：

1. 用户点击“更新链接”时的只读 HTTP Range 探测；仅在提交对话框（用户手势）时请求，且只请求**实际涉及的新链接 origin 与该任务旧链接 origin** 的 `http(s)://hostname/*` 范围（match pattern 不含端口，匹配该主机的任意端口），不请求无关站点。
2. 用户在设置页保存站点授权时，只请求该精确 HTTPS 站点 origin（及用户显式勾选的同站子域名）。
3. 预检实际跳转到外部 CDN origin 且用户点击“允许访问 CDN 域名 `<host>`”时，只请求该精确 `https://<host>/*` origin，不申请所有网站访问权限。
- 权限由浏览器按 origin 持久化保存；可在 Edge 的“扩展 → FastDownload → 网站访问权限”中随时撤销。撤销后下次更新链接会重新按需请求。
- 拒绝或无法探测时的行为：弹窗在用户拒绝可选权限后不再调用 probe（不向该 origin 发起 fetch）；同源同路径且任务已配置可信 SHA-256 的旧签发链接刷新仍可工作；跨源/跨路径更新会被安全拒绝并保留原任务、原 partial 文件与暂停状态，不会降级为未验证续传。此外 `probeHttpResource` 在扩展上下文中发请求前会检查 `chrome.permissions.contains`，未授权直接返回 `probe-permission-denied`，连 CORS 预检请求也不会发出。
- 探测请求参数固定：`GET`、`Range: bytes=0-0`、`Cache-Control: no-cache`、`Accept-Encoding: identity`、`credentials: omit`、`cache: no-store`、超时有界（默认 8 秒，弹窗 5 秒）。真实隔离 Edge 抓包确认实际到达服务器的请求头包含 `range: bytes=0-0`、`cache-control: no-cache`、`accept-encoding: identity`，且不含 `Cookie` 或 `Authorization`；不携带页面或扩展中的秘密。
- 重定向：探测使用 `redirect: 'manual'`，**不会自动跟随任何重定向**；浏览器返回不透明重定向或 3xx 响应时立即取消并判定 `probe-redirect-blocked`，不向重定向目标发起请求（同源与跨源重定向均拒绝；用户需填写重定向后的最终下载地址）。若底层 fetch 实现忽略 manual 模式，仍保留最终 `response.url` origin 的纵深防御检查（`probe-cross-origin-redirect`）。
- 普通下载、自动接管、aria2 下载任务不新增任何请求头或 host 权限；探测不会修改 aria2 的下载请求头/分段策略。

## 3. 数据与日志隐私

- 不收集遥测、不上传统计、不加载远程脚本/字体/CDN，无第三方前端 SDK。
- RPC Secret 仅保存于 `chrome.storage.local`，不写入日志/错误提示；RPC URL 只允许回环地址。
- 历史记录、错误信息、探测错误与通知经 `redactUrl`/`redactText` 处理，不显示下载 URL 的查询签名、Cookie、Authorization、JWT 或临时凭据；不持久化原始签名下载链接。
- 浏览器备用下载与 aria2 任务失败处理不会把未验证文件标记为完整内容验证通过；`sha256-verified` 是唯一 `verified: true` 状态。

## 4. 扩展商店与用户文档更新要求

- 商店权限说明必须与本文件及 manifest 保持一致：
  - `contextMenus`：右键菜单下载入口；`storage`：本机设置/历史/站点授权；`alarms`：Service Worker 回收后的任务/历史恢复。
  - 可选 `downloads`（仅自动接管需要时由用户手势请求）；
  - 可选 `webRequest`（仅观察扩展自身下载预检的跳转域名/错误，按实际 CDN 域名请求精确 host 权限；预检结束即移除监听）；
  - 可选 `http://*/*`、`https://*/*`（按 origin 请求：更新链接时的单字节 Range 探测、用户保存的站点授权、实际跳转到的 CDN 域名）；
  - 静态 host 权限仅 `http://127.0.0.1/*` 与 `http://localhost/*`（本机 aria2 RPC）。
- 商店隐私政策 URL 必须指向可公开访问且内容与本节一致的隐私声明；本文件作为 1.1.0 隐私政策/权限说明文本依据。
- 本扩展不收集遥测、广告标识、浏览历史或账户数据，也不出售个人数据；所有下载任务仅在本机浏览器与本机 aria2 之间传输，站点 API Token 仅保存在本机扩展存储并在用户配置的请求中使用。
- 本扩展需要用户在 Windows 上安装并运行 FastDownload 配套安装包（含本机 aria2 1.37.0）；扩展本身不包含下载引擎，也不依赖远程服务器。

## 5. Phase 13.2 代理状态与 Edge 本地升级说明

- 服务运行状态 `data\runtime-state.json` 与服务日志 `data\fastdownload-service.log` 仅记录代理模式、状态（`proxy`/`direct`/`waiting-proxy`/`rebind-pending`/`rebind-failed`/`startup-failed`/`rpc-error`/`stopped`）、本机回环代理地址、PID、任务计数与错误原因；**不保存 RPC Secret、Cookie、Authorization 或带凭据的 URL**。`config\proxy.json` 仅保存 `mode`、`waitSeconds`、`watchIntervalSeconds`。
- 代理运行策略只读取本机进程命令/回环监听与当前用户 WinINET 代理注册表值，不写系统代理；不执行 PAC，不读取远程订阅/代理节点凭据。
- Edge 新旧扩展 ID 不同的本地升级使用 Edge 支持的“Load unpacked”手动方式（见 `EDGE-LOCAL-UPGRADE.md`）：不修改 Edge 配置文件、不覆盖旧扩展的 LevelDB；旧版存储备份保留，回滚时关闭新版并重新启用旧版。新扩展拥有独立 `chrome.storage.local`，需按文档重新输入 RPC Secret（旧版备份中无 durable history；其余设置与默认一致）。

## 6. 站点授权与认证下载（Phase 13.2.1 / 13.2.2，含凭据专项审查）

- **可选站点授权**：设置页“站点授权（可选）”允许用户为需要个人 API Token 的站点保存规则：`origin`（精确 scheme+host+port，**仅允许 HTTPS，包括回环地址也拒绝明文 HTTP**）、认证方式（**仅支持 Bearer Token**；自定义请求头模式因跨域重定向风险已暂时禁用）、`token`、是否允许同站子域名（**默认关闭，仅用户显式勾选时才请求同站子域名权限**，用于安全解析 `b2.civitai.com` 等同站签名 CDN 跳转）。最多 32 条，仅保存在 `chrome.storage.local`（不使用 `chrome.storage.sync`），不发送到云端。
- **Token 脱敏边界与存储性质**：Token 不写入源码、URL 查询参数、下载历史、pending、`lastAction`/`lastAutoIntercept`、错误消息或日志；设置页列表不回显 Token，保存后清空输入框，编辑同站点规则时留空可复用已存 Token。manifest 未声明 `externally_connectable`、`web_accessible_resources` 或 `content_scripts`，Token 仅同一扩展 ID 的扩展页面/Service Worker 可访问。**`chrome.storage.local` 是本地非加密存储**：能访问当前 Windows 用户配置目录或进程内存的本机程序仍可能读取，请保护设备账户并在不用时删除规则/撤销 Token。
- **权限最小化**：不新增静态 `cookies`、`history`、`tabs`、`webRequest`、`downloads` 或 `<all_urls>` 权限；静态 host 仍只有 `http://127.0.0.1/*` 与 `http://localhost/*`（本机 RPC）。保存站点授权时通过 `chrome.permissions.request` 请求该 HTTPS 站点（及用户显式勾选的同站子域名）与可选 `webRequest`。遇到未覆盖的 CDN 跳转时，扩展只观察**自身预检请求**的 `onBeforeRedirect` / `onErrorOccurred` 事件并从重定向链中发现实际 CDN origin，再由用户手势通过 `chrome.permissions.request({ origins: ["https://<实际CDN域名>/*"] })` 请求该精确 HTTPS origin 权限；不会申请所有网站访问权限，不读取全部浏览历史或页面内容。IP 字面量不生成通配子域名模式。删除规则不会自动撤销已授予的站点/CDN 权限；用户可在 Edge 扩展管理页手动撤销。
- **凭据使用方式**：所有带 Token 的请求只由扩展自身的 `fetch` 预检发出（`credentials: 'omit'`、`redirect: 'follow'`、`Range: bytes=0-0`、不读取 Cookie）；请求只向规则精确匹配的 HTTPS origin 附加 `Authorization: Bearer ...`。双源 Edge 实测确认 `Authorization` 在跨 origin 重定向时会被移除，而 `X-API-Key` 等自定义凭据头会被转发到目标源，因此自定义请求头模式已被禁用，旧规则在加载时丢弃且不会发起任何网络请求。最终只接受 HTTPS 目标，只有不含凭据的最终签名 URL 会交给 aria2。**aria2 不会收到 Token。**
- **同源直接返回的保护**：如果认证文件由配置的同一 origin 直接返回（无跨域签名跳转），扩展拒绝把该请求交给 aria2，因为 aria2 会把自定义 `--header` 转发到后续任何重定向目标；此时扩展提示并允许用户使用浏览器原生下载或改用签名地址。
- **公开文件优先匿名**：即使站点已配置 Token，扩展先执行不带凭据的匿名 Range 预检；公开可下载文件不会发送 Token，仍走 aria2。Civitai 的匿名 307 跳转到外部 R2 时，只有最终不含凭据的签名 URL 会交给 aria2。对于 URL 最后路径段含 percent-encoding 的下载，如果该 origin 已有静态或用户授予的 host 权限（本机回环或用户已授权站点），扩展可在提交前做一次匿名 `Range: bytes=0-0` 预检以读取 `Content-Disposition` 并让服务器文件名优先；请求不携带 Token/Cookie，未授权 origin 不发起额外请求，不申请新权限。
- **错误分类与 CDN 权限**：预检失败时区分 `auth-permission-required`（缺少站点权限）、`cdn-permission-discovery-required`（未启用可选 `webRequest` 检测）、`cdn-permission-required`（检测到实际 CDN 域名但缺少其精确 host 权限）、`auth-required`/`auth-forbidden`（401/403 原站鉴权失败）、`signed-link-expired`（跨域 CDN 返回 401/403 的签名过期/无效）、`auth-login-required`（登录/HTML 页面）、`auth-network-error`（含 `net::ERR_*` 网络原因）、`auth-timeout`（超时）以及 `internal-error`（程序内部异常，仍经 `redactText` 脱敏）。未覆盖的 CDN 域名、登录页与 HTTP 重定向均不会提交 aria2；自动接管遇到这些失败会保留浏览器原生下载并在弹窗顶部提示。
- **临时签名下载链接保护与残留边界**：扩展的 history、pending、`lastAction`/`lastAutoIntercept`、错误信息、任务详情/标题/复制信息均对查询串与签名标记脱敏；`Test-AuthCompat-E2E` 与 `Test-CdnPermission-E2E` 校验 `SIGNED_*` / `?sig=` / Token 标记不进入扩展本地存储和弹窗 DOM。`lastAction`/`lastAutoIntercept` 仅保存脱敏展示 URL、任务 GID 或 SHA-256 指纹以及 CDN origin/host（不含签名路径或查询串）。aria2 自身的 `data\session.txt` 会为未完成任务保存原始 URI；扩展在终态通知和周期历史同步后，仅在 `active`/`waiting`/`paused` 队列均为空时调用 `aria2.saveSession` 自动刷新会话快照，避免已结束任务的过期签名 URI 长期残留，同时不清除 stopped 历史；有未完成任务时严格跳过，不重写 session、不触碰 `.aria2` 控制文件，以保留断点续传。`Test-Session-Snapshot.mjs` 在临时 aria2 中验证活动/等待/暂停任务不被刷新、暂停任务重启后 Range 续传且 SHA-256 一致、空闲后签名快照刷新为 0 字节且 stopped 历史保留。`data\aria2.stdout.log` 在错误时可能记录带查询串的 URL（历史仅发现失败 Civitai API URL，无签名/Token 模式）；两者均限制为当前 Windows 用户 ACL 的本地明文边界，`Protect-FastDownloadData`/`Protect-FastDownloadFile` 移除其他主体 ACE，备份文件同样按当前用户保护；不放入扩展备份，且未配置 aria2 日志文件、日志级别为 `error`。`data` 目录、日志、session 与相关备份仍应视为敏感材料，不要上传或公开。
- **不绕过访问限制**：匿名/Token 探测只发送合法的站点认证头，不伪造 Cookie、不绕过登录/付费/权限控制；浏览器原生回退仅重新打开用户本来要下载的 URL，由浏览器按自身权限与登录态处理。
