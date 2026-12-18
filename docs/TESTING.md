# 测试说明

## 前置条件

- Windows 10/11 x64
- PowerShell 7.6 LTS（正式支持目标；Windows PowerShell 5.1 不支持）
- Node.js 22+（测试脚本使用内置 `WebSocket` 和 `http`，无需 npm install）
- Edge 120+（隔离 E2E 使用；Chrome 稳定版可能在命令行加载未打包扩展时受限）
- 第 1–2 节 E2E 需要已通过 `scripts/Install-FastDownload.ps1` 安装并启动服务；
  第 3 节隔离 E2E 使用临时 aria2 实例，不连接已安装服务

测试会使用公开测试文件和本地临时服务，不使用私人文件，不需要真实浏览器账号。

> 发布前安全门禁使用确定性 Mock/ACL 和隔离 E2E，不启动已安装 aria2、不加载已安装扩展、
> 不写入用户下载目录。

## 0. 发布前 Mock / ACL 门禁（推荐先运行）

```powershell
node .\tests\Test-Privacy.mjs
node .\tests\Test-StaticImports.mjs
node .\tests\Test-SiteAuth.mjs
node .\tests\Test-FilenameAndTime.mjs
node .\tests\Test-AutoIntercept-Mock.mjs
node .\tests\Test-BackgroundMock.mjs
node .\tests\Test-Manifest.mjs
node .\tests\Test-AdaptiveController.mjs
node .\tests\Test-History.mjs
node .\tests\Test-History-Lifecycle.mjs
node .\tests\Test-History-Background.mjs
node .\tests\Test-Session-Snapshot.mjs
pwsh -NoProfile -File .\tests\Test-UninstallPath.ps1
pwsh -NoProfile -File .\tests\Test-DataAcl.ps1
```

覆盖：

- 静态导入/导出/未定义本地函数调用检查（`Test-StaticImports.mjs`）防止 `redactText` 等运行时 `ReferenceError`。
- 签名 URL、Token、Cookie 和凭据不会进入扩展 authoritative 持久化状态；pending 在
  `chrome.storage.local`，session 仅为缓存；去重键为 SHA-256 指纹。
- 首字节后浏览器备用任务保持暂停，aria2 `complete` 后才清理；不再把首字节当作成功。
- 浏览器恢复区分 `in_progress+paused`、`interrupted+canResume=true`、恢复后仍未开始、
  再次 interrupted、`canResume=false`、`USER_CANCELED` 和 missing；恢复中保持 pending。
- HTTP 401/403、网络断开、磁盘满、RPC 失败、任务未开始、浏览器完成/中断/恢复、取消失败。
- `addUri` 返回后 gid 尚未保存的 Worker 回收竞态，按 URL 指纹查找并复用。
- alarm 唤醒、重复唤醒、local 状态在 session 清空后仍可恢复。
- 完成清理、失败恢复、无法恢复时保留 `restore-failed`。
- aria2 `data` 目录、session 和日志 ACL 限制为当前用户；已有文件逐个检查显式 ACE 并移除其他主体 ACE，新建文件继承，空 DACL/外部 Allow ACE 门禁会阻止启动；session/日志备份树同样仅当前用户可读。卸载路径安全。
- 会话快照刷新：`Test-Session-Snapshot.mjs` 覆盖 active/waiting/paused 跳过 `saveSession`、真实 aria2 暂停重启 Range 续传与 SHA-256 一致、空闲后清理过期签名快照且保留 stopped 历史；`Test-History-Background.mjs` 验证终态/周期同步只在队列空闲时触发刷新。
- `alarms` 权限存在且 host permissions 未扩大。
- 智能连接数策略：逐步探测、吞吐量不足回退、服务器连接上限识别、持续低速收缩、过期采样回滚和 `minSplitSize` 校验。
- 独立下载历史：终态写入、重复通知幂等、并发写入、容量/字节预算、损坏数据隔离、schema 迁移、URL/错误脱敏、tombstone 防回填，以及 background alarm/消息和单 WebSocket 通知路径。

这些测试不需要 `package.json` 或 `npm install`；使用 Node.js 内置模块和 PowerShell 7.6 LTS。

## 1. 服务层（可选 E2E，需要已安装服务）

> `Test-FastDownloadService.ps1` 会**停止并重新启动** FastDownload 自己的 aria2 服务来验证
> 会话恢复，并下载公开测试文件。请勿在存在重要未完成下载时运行；发布前离线门禁不包含
> 此脚本。测试结束会保存空会话并保持服务运行。

```powershell
pwsh -NoProfile -File .\tests\Test-FastDownloadService.ps1
```

验证：

- RPC 在线、版本
- `split` / 连接数 / 最小分片 / 续传 / 回环监听
- 错误 Secret 被拒绝
- 公开 HTTPS 文件下载完成
- 暂停/恢复
- 服务重启后从未完成任务偏移继续
- 默认 Downloads 目录
- 配置中的 `disable-ipv6=true`（特定网络需要）

测试文件：

- Cloudflare speed test（1 MiB）
- GitHub Release aria2 官方 zip（支持 HTTP Range）
- `httpbin.org/bytes/1024`

## 2. 扩展 UI / 任务管理（可选 E2E，需要已安装服务）

```powershell
node .\tests\Test-Extension.mjs `
  --chrome="C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe"
```

验证：

- 未打包 MV3 扩展加载
- 设置页保存 `chrome.storage.local`
- 连接测试与在线状态
- 批量添加
- 实时进度、速度、剩余时间
- 暂停/继续/取消
- 重复活动任务跳过
- 持久历史逐条删除仅清理本轮测试记录（不点击全局清空历史）
- `chrome.runtime.reload()` 后任务恢复
- 自动接管默认关闭
- 无运行时异常

UI 测试使用本地确定性 HTTP Range 服务，避免外部网络波动。截图输出到安装目录
`docs\screenshots`。

## 3. 隔离 E2E（推荐发布前）

```powershell
node .\tests\Test-Handoff-E2E.mjs

# Phase 13.2.1：站点授权/认证下载/跨域凭据防护/自动接管回退（本地 HTTPS 自签服务器+临时 aria2）
node .\tests\Test-AuthCompat-E2E.mjs

# Phase 13.2.2：缺失外部 CDN host 权限检测、精确域名授权 UI、浏览器回退与 redactText 异常路径
node .\tests\Test-CdnPermission-E2E.mjs

# Phase 13.2.1 凭据专项：双源自定义请求头重定向探针与禁用验证
node .\tests\Test-CustomHeader-Redirect.mjs

# 1.1.1 文件名/修改时间专项：隔离 Edge + 临时 aria2，旧 remote-time=true 配置下默认本地时间、解码文件名与保留服务器时间开关
node .\tests\Test-FilenameTime-E2E.mjs
```

`Test-StaticImports.mjs`（4 项）对全部扩展脚本执行 ESM 语法检查、本地导入目标/导出名校验，并扫描未导入即调用的本地导出函数（防止 `redactText is not defined` 类回归）。`Test-SiteAuth.mjs`（23 项）覆盖站点授权校验、HTTPS-only、默认精确 origin（子域名 opt-in）、自定义请求头模式禁用与旧规则 fail-closed、匿名优先预检、Token 预检、401/403/404/410、登录 HTML、跨域签名 URL、明文 HTTP 重定向拒绝、同源直出拒绝、同源重定向匿名复核、超时与 aria2 错误分类，以及可选 `webRequest` 观察多跳重定向链、登录主机归类、网络错误码和跨域 401/403 签名过期分类；新增测试验证 `webRequest` 监听器仅在预检期间安装、过滤 `https://*/*`、严格匹配扩展 `initiator`、忽略无关页面请求并在观察结束后移除，并验证公开 origin 仅在已授权时做匿名 Range 预检读取 `Content-Disposition`、无权限时不发请求，以及授权预检透传 `Content-Disposition`。`Test-Manifest.mjs`（8 项）静态确认 `webRequest` 保持可选且源码不注册 `onBeforeRequest`/`onSendHeaders`/`onHeadersReceived` 等无关监听或 `<all_urls>` 过滤器。`Test-AuthCompat-E2E.mjs`（16 项）在隔离 Edge + 临时 aria2 + 两个本地 **HTTPS 自签** origin 服务器上验证：默认 UI（仅 Bearer、无自定义头、子域名未勾选、非加密提示）、公开下载、带 Token 的跨域签名跳转（B 从未收到 Authorization/Cookie，aria2 无 header/Token 选项且 SHA-256 一致）、403 与登录页不提交 aria2、同源直出拒绝、过期链接友好提示、自动接管成功与缺少凭据时恢复浏览器下载并显示 401 提示、Token/Cookie/签名标记不进入状态/历史/本地存储与弹窗 DOM。`Test-CdnPermission-E2E.mjs`（8 项）在隔离 Edge + 临时 aria2 + 双 origin HTTPS 服务器上覆盖外部 CDN 无 CORS 场景：缺失 CDN host 权限时不提交 aria2 并给出精确域名提示、浏览器原生回退成功、自动接管保留浏览器下载并写入脱敏 CDN 警告（无 `redactText` 异常）、背景 CDN 提示与精确域名按钮、Token 与签名查询标记不进入状态/本地存储/UI。`Test-CustomHeader-Redirect.mjs`（7 项）用双源 HTTPS 探针证明 `X-API-Key`/`X-Custom-Token` 会被转发而 `Authorization` 被移除，并验证旧 header 规则加载丢弃/解析前 fail-closed。`Test-Session-Snapshot.mjs`（8 项）用 Mock 与真实临时 aria2 验证 `refreshSessionSnapshotIfIdle` 的队列保护、会话快照清理、暂停重启续传及 stopped 历史保留。`Test-FilenameAndTime.mjs`（6 项）覆盖通用 URL 百分号解码与 Windows 安全清理（多语言/空格/符号、非法字符、保留设备名、畸形编码、过长/路径穿越）、`Content-Disposition` 文件名解析与服务器文件名优先/显式 `out` 保留、旧 1.1.0 设置缺少 `preserveRemoteTime` 时默认关闭，以及真实临时 aria2 在旧配置 `remote-time=true` 下验证每任务默认本地时间、开启后保留服务器 `Last-Modified`、解码后的 UTF-8/空格/符号文件名、普通 `filename=` 百分号编码中文名解码与路径穿越拒绝。`Test-FilenameTime-E2E.mjs`（7 项）在隔离 Edge 中验证设置页默认关闭/保存/恢复参数默认值、弹窗下载提交解码文件名与默认本地时间、开启选项后保留服务器时间，以及真实 HTTP 服务器 `Content-Disposition` 文件名优先、普通 `filename=` 百分号编码中文名解码和过长编码文件名截断后保留扩展名的真实 aria2 下载。测试不读取用户浏览器 Cookie，不使用真实 Token。`Test-Extension.mjs`（18 项）连接生产 RPC 时只清理测试本地服务 URL 归属的任务，并逐条删除本轮测试历史记录，不调用全局清空历史。

该测试只使用临时目录：

- 临时复制的 `aria2c.exe` 和临时 RPC 端口
- 临时下载目录、临时 session 文件
- 临时扩展副本和临时 Edge profile
- 本地 HTTP 测试服务器

覆盖：

- 首字节后模拟网络断开，aria2 失败后恢复浏览器暂停的下载，并校验 SHA-256
- 浏览器重启后 aria2 已失败：验证 interrupted/canResume，恢复请求和 pending 保留
- aria2 完成后清理暂停的浏览器备用任务，并校验 aria2 文件 SHA-256
- HTTP Range 不支持、错误 Range、416、403、429、503 时验证 aria2/浏览器回退行为
- 两连接服务器上限下，aria2 遇到额外 HTTP 403 后仍完成文件并通过 SHA-256
- 智能连接数从 1 个实际 TCP 连接探测到 2 个，确认吞吐量收益、任务清理和 alarm 清理
- 手动加速 +4 的独立场景与智能模式隔离，验证两种模式不会相互污染
- 生产扩展不修改；测试扩展只把 `downloads` 改为必需权限

若 `aria2c.exe` 不在默认位置，可用 `FD_ARIA2_BIN` 指定；可用 `FD_EDGE` 指定浏览器。
该测试不会连接已安装的 FastDownload aria2 服务。

## 4. 旧自动接管 E2E（可选，需要已安装服务）

确定性接管逻辑已经由第 0 节的 `Test-AutoIntercept-Mock.mjs` 和
`Test-BackgroundMock.mjs` 覆盖，发布前门禁不需要运行本节的浏览器/aria2 E2E。

```powershell
node .\tests\Test-AutoIntercept.mjs
```

测试会创建一个临时扩展副本，把 `downloads` 从可选权限改为必需权限，以便在自动化浏览器中
测试接管逻辑。生产 manifest 仍然保持 `downloads`、`webRequest` 为可选权限。

验证：

- 浏览器下载被接管，aria2 文件完整；浏览器备用任务在完成通知前保持暂停
- 测试显式触发 `fastdownload:recover` 后再确认浏览器副本被取消
- 相同 URL 只有一个 aria2 任务
- aria2 停止时浏览器下载保留并完整完成
- 失败记录写入本地存储，且不包含原始签名 URL
- 测试结束后重启 aria2

生产版首次开启自动接管时的浏览器权限弹窗需要手动确认，自动化测试不代替该确认。该 E2E
会使用已安装扩展、真实 aria2 和临时下载目录；只有在确认没有重要下载任务时才运行。

## 5. 手工检查

- 在真实浏览器中加载扩展并填入 Secret。
- 右键一个普通链接，确认菜单项存在。
- 打开设置页检查浅色/深色主题。
- 暂停并继续一个真实下载。
- 重启电脑或注销登录，检查计划任务启动 aria2（可选，需用户自行执行）。
- 在 `<chrome://extensions>` / `edge://extensions` 中确认无错误徽标。

## 6. 结果解读

- Mock/ACL 测试输出 `Summary: N passed, 0 failed` 并退出 `0`。
- 隔离 E2E 输出 `Summary: N passed, 0 failed` 并退出 `0`；它验证独立 aria2 和临时浏览器。
- 服务测试退出码 `0` 表示全部通过。
- 扩展测试/自动接管测试最终输出 `Summary: N passed, 0 failed` 并退出 `0`。
- 如果失败，先检查 aria2 状态和 RPC Secret，再收集脱敏日志。
- 不要把 `aria2.conf`、`secret.txt` 或带 Token 的 URL 附到公开 issue。

## 7. Phase 12 代理恢复正式验收标准（方案 A）

正式设计决策、安装/切换/部署/回滚方案见
[docs/PHASE12-DEPLOYMENT.md](PHASE12-DEPLOYMENT.md)。

项目正式采用 **启动时等待 + 用户批准的受控重启恢复**：

- VPN 不可用时不得启动 aria2；
- Start 脚本默认持续等待 VPN 代理（`ProxyWaitTimeoutSeconds = 0` 表示无限等待）；只有用户显式指定正数时才启用最大等待秒数；
- 启动期间代理变化只清理本次启动且身份验证通过的 aria2 后重试；
- 已经运行的 aria2 不因 VPN 端口变化自动重启；
- 代理不一致只输出警告，不修改进程或任务；
- 只有用户明确批准停止/重启后才执行受控恢复；
- `-AllowDirect` 只能由用户明确指定；
- 不允许清理队列、删除 session、重置下载目录或丢失断点续传文件。

### 验收：VPN 代理端口变化后的受控恢复

1. 记录当前 aria2 PID、RPC 状态和下载队列。
2. 确认 VPN 代理端口发生变化。
3. 验证现有 aria2 不会自动重启。
4. 验证代理不一致时能够明确警告。
5. 用户批准受控停止/重启后，重新触发 FastDownload。
6. 验证 Start 脚本等待新代理端口。
7. 验证新 aria2 使用正确的代理地址。
8. 验证下载队列、session 和历史数据完整。
9. 验证断点续传状态没有丢失。

不得再将“运行中自动重启”作为当前版本验收要求。

> 参数语义：`ProxyWaitTimeoutSeconds = 0` 表示无限等待；`ProxyWaitTimeoutSeconds > 0`
> 表示指定最大等待秒数；负数由 `[ValidateRange(0, [int]::MaxValue)]` 拒绝。
> 生产计划任务使用 `Start-FastDownload.ps1 -Quiet`，不追加
> `-ProxyWaitTimeoutSeconds 30`。已运行的 aria2 不自动重启，只有用户明确批准后
> 才执行受控重启。
>
> 此前将“最长 30 秒”写成默认验收要求属于验收标准错误（P1-2），现已纠正；
> 本轮不修改 Start 脚本默认值，也不修改生产任务 Arguments。

## 8. Phase 12.3 下载历史持久化验收标准

实现说明和外部调研记录见
[docs/PHASE12.3-HISTORY.md](PHASE12.3-HISTORY.md)。本节只新增历史验收标准，
不改变第 7 节已经验证的代理恢复和断点续传标准。

### 离线门禁

```powershell
node .\tests\Test-History.mjs
node .\tests\Test-History-Lifecycle.mjs
node .\tests\Test-History-Background.mjs
node .\tests\Test-History-Aria2-WS.mjs
```

以上测试不连接生产 RPC 6800，不使用生产下载目录；其中
`Test-History-Aria2-WS.mjs` 会启动独立临时 aria2 1.37.0 实例（随机 RPC 端口和 Secret）、
临时 HTTP 服务器、临时 WebSocket，不使用生产进程或生产配置。
可选的隔离 UI 测试使用临时扩展副本、临时 Edge profile 和不存在的 RPC 端口，不加载生产扩展：

```powershell
node .\tests\Test-History-UI.mjs
```

### 必须验证的行为

- 独立存储键为 `chrome.storage.local["fastDownloadHistory"]`，历史与设置、pending、
  adaptiveTasks、session cache 分离；
- 完成、失败、已移除状态可持久化；
- 重复通知按稳定历史实例 ID 幂等；
- 同一 GID 的新 active 生命周期、不同内容或 stopped 快照缺口会产生新历史实例；不同 RPC 服务端不冲突；
- 服务实例注册表持久化，Service Worker 重启后仍能把终态映射到同一实例；
- 两个任务并发完成不会互相覆盖；
- 历史最多 1000 条并受字节预算约束，保留最新、不触碰设置；
- `storage.local` 写失败、读失败、损坏数据和未来 schema 不会破坏其他设置；
- 普通 URL、带用户名密码 URL、查询参数、Fragment、签名参数、Cookie、
  Authorization Header、RPC Secret 和未脱敏错误不进入历史；
- 浏览器重新打开、Service Worker 终止后重新启动、aria2 重启后，已保存历史仍可读取；
- aria2 RPC 离线时，popup 仍先显示本地历史；
- alarm 补录和 aria2 WebSocket 通知不会把 active/waiting/paused 错记为完成；
- 删除单条/清空历史只删除本地记录和 aria2 stopped 结果，不删除下载文件，
  不取消 active/waiting，不调用 `forceRemove`，不调用 `addUri`；
- 删除后的记录不会被下一次 `tellStopped` 同步重新导入；
- RPC 离线清空历史后写入 `pendingClear`；首次成功重连跳过并移除旧 stopped 结果，
  不默默补录；UI 明确显示离线期间历史可能不保留的安全降级说明；
- 真实 aria2 通知覆盖 `onDownloadStart`、`onDownloadPause`、`onDownloadStop`、
  `onDownloadComplete`、`onDownloadError`，并验证断线后重连与 stopped 补录；
- 不把 `force-save=true` 当作历史数据库，不修改生产 `aria2.conf`、Secret 或 session。

### 与现有功能的关系

- `autoInterceptPending` 仍是自动接管权威状态，URL 指纹去重和浏览器备用恢复不变；
- `adaptiveTasks` 仍只保存智能连接状态；
- session/`continue`/`.aria2` 断点续传仍由原启动、停止和恢复流程负责；
- 历史记录不能作为创建或重新下载任务的依据。

### 浏览器/操作系统生命周期

以下项目需要人工或隔离环境确认；本轮未通过真实生产 Edge 扩展执行：

| 场景 | 预期 |
|---|---|
| 关闭 popup | 历史仍在 `storage.local`，不依赖 popup 存活 |
| 浏览器重新打开 | 本地历史先显示，随后合并 aria2 当前任务 |
| Service Worker 终止 | 历史不丢失；下一次 alarm/启动重新同步 |
| aria2 进程重启 | 已保存历史可显示；未完成任务仍由 aria2 session 恢复 |
| aria2 RPC 暂时不可用 | 本地历史仍可显示 |
| Windows 重启 | 扩展 `storage.local` 在浏览器 profile 中保留 |
| 重复通知 | 不重复记录 |
| WebSocket 断开 | 下一次 alarm/启动重新连接并补录 stopped 结果；真实临时 aria2 已验证 |
| 同一 GID 重用/同文件重下 | 新生命周期实例产生新记录；无活动/缺口证据的完全相同终态仍是已知边界 |
| 离线清空后重连 | 旧 stopped 结果被移除且不补录；新任务正常记录 |
| 两个任务同时完成 | 两条记录均保留 |

声明：如果通知在 Service Worker 休眠期间丢失且 aria2 已完成重启，补录可能失败；
本实现不宣称绝对零丢失。
