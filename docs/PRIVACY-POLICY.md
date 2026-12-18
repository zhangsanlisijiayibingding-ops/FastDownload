# FastDownload Privacy Policy / 隐私政策

Effective date: 2026-12-18 · Applies to FastDownload 1.1.0 (Microsoft Edge Add-ons extension ID `mfcdlgoeofmeagflclgafbfbfclbhaio`)

## English

FastDownload is a local download manager companion extension for Microsoft Edge. It helps users send HTTP/HTTPS download links to an aria2 engine running on the same Windows computer, manage local download history, optionally intercept browser downloads, and optionally configure per-site Bearer authorization for sites that require an API token.

**No collection or sale by the developer.** FastDownload does not include telemetry, analytics, advertising, tracking SDKs, or remote code. The developer does not collect, sell, rent, or share personal information, browsing history, download URLs, or account data. There is no developer-operated server for the extension.

**Local processing and storage.** Settings, download history, pending interception state, and optional site authorization rules (including API tokens entered by the user) are stored locally in the browser extension storage (`chrome.storage.local` / `chrome.storage.session`) on the user's device. Download URLs are sent only to the local aria2 JSON-RPC endpoint on loopback (`127.0.0.1` / `localhost`). Extension history and status redact URL credentials/query strings; temporary signed URLs may exist in aria2's local session/log data protected by the current Windows user's ACL. API tokens are stored unencrypted in local extension storage, are never sent to the developer, and are sent only by the extension's own preflight request to the exact HTTPS site the user configured (or to calculate an exact CDN permission request; the final token-free signed URL is what is handed to local aria2).

**User-directed network requests.** The extension contacts a website or CDN only when the user initiates an action (download submission, link refresh, or permission-gated preflight) and only for the site/origin involved. Optional permissions are requested by user gesture and by exact origin where applicable: `downloads` for automatic interception; `webRequest` to observe only the extension's own preflight redirect/error events while that preflight is running (listeners are removed when the preflight ends; cookies/headers are not read); and host permissions for exact site/CDN origins needed for preflight or link refresh. Static host access is limited to local loopback RPC. No cookies are read or exported.

**Data deletion and controls.** Users can delete history records, clear history, delete site authorization rules, clear the RPC secret in settings, and revoke optional site/CDN/downloads/webRequest permissions in Microsoft Edge extension settings. Removing local browser extension data or the Windows installation removes locally stored data. Users can revoke API tokens at the issuing site.

**Security.** RPC is loopback-only with a user-generated random secret; Windows data/session/log folders are restricted to the current Windows user. No method of storage or transmission is completely secure; users should protect their Windows account and device.

**Children.** FastDownload is not directed to children under 13 and does not knowingly collect information from children.

**Version history and previous versions.** This policy applies to FastDownload 1.1.0 and later. The prior policy that applied to FastDownload 1.0.0 remains available for users who have not updated yet in the "旧版本（1.0.0）隐私说明" section of the public privacy policy page (`https://zhangsanlisijiayibingding-ops.github.io/fastdownload-privacy/#v100`); it does not describe 1.1.0's optional `webRequest`, site authorization/token storage or exact-origin CDN permission features.

**Changes and contact.** Material changes will be reflected in a new version and this policy. For privacy questions, use the support contact shown on the FastDownload Microsoft Edge Add-ons listing or the project's issue tracker.

## 中文

FastDownload 是一个本地下载管理器的 Microsoft Edge 配套扩展：它把用户提交的 HTTP/HTTPS 下载链接发送给同一台 Windows 电脑上运行的 aria2 引擎，管理本地下载历史，可选接管浏览器下载，并可为需要 API Token 的站点配置本地站点授权。

**开发者不收集、不出售数据。** 本扩展不包含遥测、分析、广告、跟踪 SDK 或远程代码，也没有开发者运营的服务器。开发者不收集、出售、出租或共享个人信息、浏览历史、下载链接或账户数据。

**本地处理与存储。** 设置、下载历史、自动接管临时状态和可选的站点授权规则（包括用户输入的 API Token）仅保存在用户设备上的浏览器扩展本地存储中。下载链接只发送给本机回环地址的 aria2 JSON-RPC。扩展历史和状态会脱敏 URL 凭据/查询串；aria2 本地 session/日志中的临时签名 URL 受当前 Windows 用户 ACL 保护。API Token 在本地扩展存储中非加密保存，不会发送给开发者，只会在用户配置的精确 HTTPS 站点的扩展预检请求中使用；交给本机 aria2 的最终签名地址不含 Token。

**用户触发的网络请求。** 只有用户主动操作（提交下载、更新链接、授权后预检）时，扩展才会访问相关网站/CDN 的精确 origin。可选权限均由用户手势按需请求：`downloads` 用于自动接管；`webRequest` 仅在扩展自身预检进行期间观察重定向/错误事件，预检结束立即移除监听，不读取 Cookie/headers；网站/CDN host 权限按精确 origin 请求。静态 host 权限仅本机回环 RPC。扩展不读取或导出浏览器 Cookie。

**删除与控制。** 用户可在扩展中删除/清空历史、删除站点授权规则、清除 RPC Secret，并在 Edge 扩展设置中撤销可选权限。移除本地扩展数据或 Windows 安装可删除本地存储数据；也可在签发站点撤销 API Token。

**安全与联系。** RPC 仅监听回环地址并使用随机 Secret；Windows 数据/session/日志目录仅当前用户可访问。任何存储或传输都不能保证绝对安全，请保护 Windows 账户与设备。隐私问题请通过 FastDownload Microsoft Edge 扩展商店页面的支持联系方式或项目 issue 渠道联系。

**版本历史与旧版用户。** 本政策适用于 FastDownload 1.1.0 及后续版本。仍在使用 FastDownload 1.0.0 的旧版用户适用的原隐私说明保留在公开隐私政策页面的“旧版本（1.0.0）隐私说明”章节（`https://zhangsanlisijiayibingding-ops.github.io/fastdownload-privacy/#v100`）；旧版说明不涵盖 1.1.0 新增的可选 `webRequest`、站点授权 Token 本地存储及精确 CDN origin 权限功能。
