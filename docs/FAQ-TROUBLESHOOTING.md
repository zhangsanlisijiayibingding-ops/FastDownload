# FastDownload 常见问题与故障排查

## 1. 服务与 RPC

### Q：`Get-FastDownloadStatus.ps1` 显示 RPC 离线或服务未运行？
1. 运行状态脚本并查看 `RuntimeState/RuntimeStateReason/RuntimeStateMessage`，或查看 `data\fastdownload-service.log` 最近 30 行。
2. 若 `runtime-state.json` 为 `startup-failed`：
   - `reason=port-not-listening` / `listener-owner-mismatch` / `proxy-unhealthy` / `config-error`：代理模式下代理不可用或配置错误，服务按 fail-closed 未启动（不会静默直连）。确认飞鸟主 VPN 已连接，或改用 `auto`/`direct` 模式。
   - `reason=config-error`：检查 `config\proxy.json` 的 JSON 格式；`mode` 仅允许 `auto`/`proxy`/`direct`，`waitSeconds` 0–300，`watchIntervalSeconds` 1–300。
3. 若 `runtime-state.json` 为 `waiting-proxy`：代理模式等待主 VPN 代理；连接主 VPN 后 watcher 会自动恢复绑定。
4. 若计划任务 `FastDownload aria2` 卡在 Running 且没有 aria2 进程：旧版本在 VPN 离线时会无限等待；Phase 13.2 已改为有界等待。可运行 `Stop-FastDownload.ps1 -Quiet` 后确认日志，再运行 `Start-FastDownload.ps1`。若仍卡住，检查 `data\proxy-watch.pid` 指向的 watcher 与启动脚本进程，不要误杀其他程序。

### Q：`Start-FastDownload.ps1 -Quiet` 返回非零？
- 查看 `data\fastdownload-service.log` 与 `data\runtime-state.json`；`proxy` 模式在无健康代理时是预期失败且不会直连。
- `auto` 模式在无飞鸟主核心时立即直连（reason `helper-only`/`main-core-not-running`）；如想强制代理，设置 `mode=proxy` 并先连接 VPN。

### Q：RPC Secret 丢失/忘记？
运行 `scripts\Show-Secret.ps1`（复制到剪贴板，不在终端打印），再到扩展设置页粘贴并测试连接。不要把 Secret 粘贴到聊天、截图或 issue。

## 2. VPN / 代理

### Q：飞鸟未开启也能用 FastDownload 吗？
可以。默认 `auto` 模式检测不到主 VPN 核心时立即直连；也可显式设置 `mode=direct`。不使用 VPN 的用户不受影响。

### Q：如何确认当前 aria2 是否走代理？
- `Get-FastDownloadStatus.ps1` 的 `EffectiveHttpProxy/EffectiveHttpsProxy`；
- 或 RPC `aria2.getGlobalOption` 的 `http-proxy`/`https-proxy`；
- 日志 `data\fastdownload-service.log` 的 `state=proxy`/`state=direct`/`rebound` 记录。

### Q：VPN 换端口后是否要重启 FastDownload？
不需要。watcher 会在无活动/等待任务时通过 `aria2.changeGlobalOption` 热更新；有活动任务时保持当前路径，完成后自动重绑定（状态 `rebind-pending`）。若需要立即生效且当前无任务，可等待一个 `watchIntervalSeconds` 周期或重启服务。

### Q：为什么出现 `rebind-pending` 一直不变？
因存在 active/waiting 下载任务，watcher 按设计不切换网络路径、不重启 aria2。等任务完成或取消后自动重绑定；如任务长期处于等待，可手动暂停/取消不再需要的任务后再观察。不要删除 `data\session.txt` 来强行切换。

### Q：为什么 `proxy` 模式启动失败但 `auto` 模式能启动？
这是安全设计：`proxy` 模式要求代理，代理不可用时明确失败（`startup-failed`）；`auto` 模式允许无 VPN 时直连并明确记录原因。根据需求选择模式。

## 3. Edge / Chrome 扩展

### Q：Edge 中已有 FastDownload，为什么还需要重新加载/配置？
Edge 当前安装的是旧本地扩展副本（ID `mfcdlgoeofmeagflclgafbfbfclbhaio`），其安装方式不支持用安装目录新源码原位热更新。Phase 13.2 新版通过 Edge 支持的“加载解压缩的扩展”作为独立本地测试版安装，新 ID 为 `kpgpkegjgceifcmmncnjnpfgekhilmka`，两者存储按 ID 隔离。请按 [EDGE-LOCAL-UPGRADE.md](EDGE-LOCAL-UPGRADE.md) 操作；**不要直接改 Edge 配置文件或旧扩展的 LevelDB**。

### Q：新版选项页能直接读到旧版设置吗？
不能直接读旧 ID 的 `chrome.storage.local`。旧版备份存储中只有基础设置（`rpcUrl` 默认同值、`downloadDir=""`、`split=8`、`maxConnectionPerServer=8`、`minSplitSize="10M"`、`autoIntercept=false`、`pollIntervalMs=1200`），没有 durable history 记录；因此在新版设置页只需重新粘贴 RPC Secret（并保存），其余默认值一致。旧扩展存储备份保留用于回滚。

### Q：旧扩展是否必须卸载？
不需要也不建议直接卸载。加载新版并验证可用后，在 `edge://extensions` 中将旧版 FastDownload 的开关**关闭**即可（保留以回滚），不要点“删除”。确认只启用一个 FastDownload，避免两个扩展同时启用自动接管。

### Q：弹窗显示离线？
检查：
1. 服务是否在线：`Get-FastDownloadStatus.ps1`；
2. RPC Secret 是否正确（重新运行 `Show-Secret.ps1` 并粘贴保存）；
3. 地址必须是 `http://127.0.0.1:6800/jsonrpc`（扩展只允许本机回环地址，不支持远程 RPC）；
4. 开发人员模式扩展在 Edge 重启后若被停用，按提示保留/重新启用；
5. 点弹窗“重试”或重新打开弹窗，观察是否恢复在线。

### Q：Civitai 下载提示 `Authorization failed.` 或 HTTP 401/403？
这是缺少站点身份验证，不是代理或 Referer 问题。Civitai 大多数模型需要登录或 API Token；aria2 没有浏览器登录 Cookie，UA/Referer 也不能代替凭证。建议：
1. 在 Civitai 账户页面生成个人 API Token；
2. 打开 FastDownload 设置页 → **站点授权（可选）**；
3. 站点地址填 `https://civitai.com`（仅支持 HTTPS，明文 HTTP 会被拒绝），认证方式保持 **Bearer Token**，粘贴 Token。同站子域名默认不勾选；如果下载跳转到 `b2.civitai.com` 等同站签名 CDN 且预检被权限阻止，再手动勾选“同时允许该站点的子域名”。点击 **保存站点授权**，在 Edge 权限提示中允许访问该站点（及手动勾选的子域名）和可选 `webRequest`（仅观察本扩展自身下载预检的重定向域名）；
4. 再用弹窗或右键“使用 FastDownload 下载”。若链接 307 跳转到外部 CDN 域名（例如 Civitai 的 `civitai-delivery-worker-prod.*.r2.cloudflarestorage.com`），弹窗会先提示 **启用 CDN 域名检测**，随后提示 **允许访问 CDN 域名 `<实际域名>`**；点击后只请求该精确 HTTPS origin（`https://<host>/*`），不会申请所有网站权限。授权通过后自动重试；
5. 如果拒绝权限或预检失败，不会提交 aria2；可点击 **用浏览器原生下载**，或右键选择“用浏览器原生下载（需要登录/授权时）”。
扩展只在本地预检中向原站点使用 Token，跨域跳转时浏览器会剥离 Authorization，aria2 只会收到不含 Token 的签名地址。自定义认证请求头（如 `X-API-Key`）模式因跨域重定向时会转发凭据已暂时禁用；请仅使用 Bearer Token。若仍返回原站 401，检查 Token 是否有效/被撤销；原站 403 可能是无权访问；跨域 CDN 返回 401/403 会提示“CDN 签名下载地址被拒绝（签名可能已过期或无效）”，请重新获取下载链接。不要把 Token 发到聊天、截图或 issue。

### Q：弹窗提示“启用 CDN 域名检测”或“站点跳转到 CDN 域名，但扩展尚未获得该域名的访问权限”怎么办？
这是站点 307 重定向到了外部 CDN 域名（例如 Civitai 的 Cloudflare R2）。扩展先需要可选的 `webRequest` 权限观察**自己发出的预检请求**的跳转域名，再按实际发现的 CDN 域名请求精确 HTTPS origin（`https://<host>/*`）权限；它不会申请所有网站访问权限，也不会读取浏览历史或 Cookie。请按弹窗提示依次点击 **启用 CDN 域名检测** 与 **允许访问 CDN 域名 `<host>`** 并在 Edge 权限提示中允许；授权后会重新预检当前链接，成功才提交 aria2。若选择拒绝，或该 CDN 仍返回登录/错误页面，未提交 aria2 且可使用浏览器原生下载。可随时在 `edge://extensions` 的 FastDownload 网站访问权限中撤销该 CDN 权限。

### Q：需要浏览器登录 Cookie 的站点或同源直出认证文件怎么办？
FastDownload 不读取/导出浏览器 Cookie。弹窗或右键菜单新增 **用浏览器原生下载**（右键菜单为“用浏览器原生下载（需要登录/授权时）”），会复用浏览器自身登录态。若文件由原站点直接返回且仅接受请求头 Token，为避免 aria2 在后续重定向中转发 Token，扩展不会交给 aria2，而会提示使用浏览器原生下载。自动接管遇到 401 会恢复浏览器下载，并在弹窗顶部显示原因。

### Q：站点授权 Token 存在哪里？如何撤销？
Token 只保存在本机 `chrome.storage.local` 的 `siteAuthRules`，不会写入下载历史、URL、日志或错误消息，也不会同步到云端。它仅对同一扩展 ID 的扩展上下文可见（未声明 `externally_connectable`/`web_accessible_resources`），但 **`chrome.storage.local` 不是加密存储**：能访问当前 Windows 用户配置目录或进程内存的本机程序仍可能读取，请保护设备账户。可在设置页删除对应规则；如需撤销站点访问权限，可在 `edge://extensions` → FastDownload → 详细信息/网站访问权限中移除，或在 Civitai 账户页撤销 API Token。

### Q：临时签名链接失败（HTTP 403/404/410）？
链接可能已过期或签名无效，失败任务会显示原因；请回到原网站重新获取下载地址，或直接使用浏览器原生下载/右键备用下载。不要把带签名的完整 URL 粘贴到公开 issue。

### Q：`data\session.txt` 会不会长期保留过期签名链接？
不会长期保留已完成任务的旧快照：扩展在下载完成/失败/移除等终态通知和每分钟历史同步后，先确认 aria2 没有 `active`、`waiting` 或 `paused` 任务，再调用标准 RPC `aria2.saveSession` 刷新会话快照（`force-save=false` 下队列为空即写入空快照），并保留 stopped 历史。正在下载、暂停或等待中的任务不会被本次刷新触碰，也不会重写其会话或 `.aria2` 控制文件，断点续传不受影响；如果这些任务仍存在，扩展会跳过刷新，等队列空闲后的终态通知/下次同步再清理。该文件及备份仍只允许当前 Windows 用户访问，不要上传或公开。

### Q：提示“程序内部错误（站点授权解析）”或旧版出现 `redactText is not defined`？
旧版 `background.js` 缺少 `redactText` 导入，会在右键/自动接管预检失败时抛出 `ReferenceError` 并掩盖真实原因。Phase 13.2.2 已修复，并新增 `Test-StaticImports.mjs` 静态检查导入/导出/未定义本地调用。请确认 Edge 扩展已同步并重新加载为最新版；若仍出现“程序内部错误”，界面会显示经 `redactText` 脱敏后的异常信息且不会提交 aria2，可记录脱敏提示用于排查。不要附带 Token 或带签名的完整 URL。

## 4. 下载与校验

### Q：如何确认文件完整？
在弹窗“文件完整性校验（可选）”粘贴对应文件的 64 位 SHA-256 后再添加任务；校验通过才显示完整验证。多文件批量时不能填单个文件校验值。未提供可信 SHA-256 的续传/备用只能标为部分验证或未验证，不等于完整校验。

### Q：HTTP 链接更新提示重定向被拒绝？
探测使用 `redirect: 'manual'`，不会跟随任何 HTTP 重定向（防止探测请求未经授权到达其他 origin）。请提交重定向后的最终下载地址；同源同路径且已配置可信 SHA-256 的旧签发链接刷新仍可用，跨源/跨路径需要可信 SHA-256 并会最终完整校验。

### Q：删除记录/清除历史会删除文件吗？
不会。扩展只移除 aria2 结果/本地历史记录，不调用文件删除 API；用户下载目录中的文件保留。需要删除文件请用户自行在资源管理器操作。

## 5. 升级、备份与回滚

- 升级前先确认无活动下载任务（`Get-FastDownloadStatus.ps1` 的 Active/Waiting 为 0），并保留 `backups\` 或外部完整备份。
- 回滚旧版服务脚本/aria2 时使用 `%LOCALAPPDATA%\FastDownload\backups\<timestamp>`（Phase 13.1/13.2 备份）；回滚说明见 `docs\PHASE13.1-LOCAL-UPGRADE.md` 与 `docs\PHASE13.2-REPORT.md`。
- 回滚 Edge 扩展：关闭新版开关，重新启用旧版 FastDownload（保留旧存储 ID `mfcdl...` 与备份）。不要删除旧版扩展。
