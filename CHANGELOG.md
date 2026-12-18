# Changelog

## 1.1.1 - 2026-12-18（修复版本）

- 通用文件名修复：当下载 URL 最后路径段含 percent-encoding（中文、空格、符号等任意站点/语言）时，扩展解码并规范化文件名后通过 aria2 `out` 提交，不再把 `%E8...` 编码串保存为文件名；非法 Windows 字符、保留设备名、过长名称（截断时保留扩展名）和路径穿越输入均安全处理，未编码的普通地址仍沿用 aria2 原生规则。服务器返回 `Content-Disposition` 文件名时优先保留服务器文件名（在已有 host 权限的 origin 上通过匿名单字节 Range 预检读取），不覆盖其他网站的正常命名。
- 修改时间默认使用本地下载时间：`config/aria2.conf.template` 默认 `remote-time=false`，扩展也按新任务传递 `remote-time=false`，因此全新安装与从 1.1.0 升级（即使旧配置为 `remote-time=true`）的新下载都会显示本地时间。
- 设置页新增 **保留服务器文件修改时间** 开关，默认关闭；需要时可为新任务保留服务器 `Last-Modified` 时间，无需手改 aria2 配置或终端命令。
- 新增 `tests/Test-FilenameAndTime.mjs` 覆盖通用解码/清理/防穿越纯函数及真实 aria2：默认本地时间、全局 `remote-time=true` 下按任务覆盖、开启保留服务器时间、解码后的 UTF-8/空格/符号文件名。
- 内置 aria2 Content-Disposition 百分号解码最小修复：真实 LiblibAI CDN 的 `attachment;filename=%E9%BA%A6...` 现可保存为中文文件名；保留路径穿越/无效 UTF-8 与 NUL 拒绝，aria2 二进制新 SHA-256 `79CB8706019AE0BE40D33AEB81A943ECEFDCD4F9AB9FAB675AC97E131991F389`，补丁、源码归档与 SBOM 同步更新。
- 版本统一更新为 1.1.1；已有下载文件、历史与站点授权不受升级影响。

## 1.1.0 - 2026-12-18（正式发布）

- Release 1.1.0: unify extension manifest, VERSION, Windows installer and user docs to `1.1.0`; package the FastDownload-patched aria2 1.37.0 (`NotSigned`, SHA-256 `094F7749...`) inside the Windows installer with license/source/patches/SBOM compliance materials; publish the extension package as `FastDownload-1.1.0-edge-extension.zip` and update the existing Microsoft Edge Add-ons listing (Store ID `0RDCKF410B1K`) from 1.0.0 to 1.1.0 without creating a duplicate project.
- Phase 13.2.1: diagnose Civitai `Authorization failed.` as missing authentication (aria2 error 24 / HTTP 401; aria2 has no browser login cookie or API token; right-click Referer/UA alone are insufficient).
- Add optional per-site authorization (`siteAuthRules` in `chrome.storage.local`) with Bearer Token only, HTTPS-only origins, default exact-origin matching (same-site subdomains unchecked by default and opt-in only), masked UI, no Cookie export, and no new static permissions; optional host permission is requested only when saving a site rule.
- Add anonymous-first credential-safe preflight (`extension/lib/site-auth.js`): only `Authorization` is sent (verified stripped on cross-origin redirects); custom credential headers are disabled after dual-origin E2E proved `X-API-Key`/`X-Custom-Token` are forwarded to the redirect target; plaintext HTTP origins and redirects are rejected; only a credential-free HTTPS final signed URL is submitted to aria2, and aria2 never receives the token. Same-origin direct token downloads are refused for aria2 with browser-native fallback guidance.
- Add clear 401/403/404/410/login-HTML/expired-link handling, browser-native fallback action in popup, context-menu browser fallback item, and popup auto-intercept notices; auto-intercept keeps browser download intact when preflight fails and recovers it with reason on aria2 auth errors.
- Add `tests/Test-SiteAuth.mjs` (19/19), isolated HTTPS `tests/Test-AuthCompat-E2E.mjs` (16/16), dual-origin `tests/Test-CustomHeader-Redirect.mjs` (7/7), and updated `tests/Test-Manifest.mjs` (7/7) covering public/auth flows, signed-link marker redaction, custom-header redirect risk, disabled custom-header rules, HTTPS-only, default exact origin, and SHA-256 verification; see `docs/PHASE13.2.1-CREDENTIAL-AUDIT.md`, `docs/PHASE13.2.1-RESEARCH.md` and `docs/PHASE13.2.1-REPORT.md`.
- Credential audit: production `Test-Extension.mjs` (18/18) now deletes only the test run's own records/GIDs via per-record UI instead of clicking global clear-history; no global aria2 stopped-result/history clearing is used. Token storage access scope (extension-private `chrome.storage.local`, non-encrypted) and signed-link risks in aria2 logs/session (current-user ACL plaintext residual risk) are documented in `docs/PHASE13.2.1-CREDENTIAL-AUDIT.md`.
- Phase 13.2.2: fix missing `redactText` import in `background.js` that caused `ReferenceError: redactText is not defined` on context-menu/auto-intercept preflight failures and masked real errors; add `tests/Test-StaticImports.mjs` (4/4) static syntax/import/undefined-call checker.
- Fix external CDN redirect compatibility for Civitai `2615702?fileId=2503211` (307 to Cloudflare R2 without CORS): add optional `webRequest` (not static) to observe only the extension's own preflight redirect chain and error events, discover the actual CDN host, and request exact `https://<cdn-host>/*` permission from a user gesture in the popup; never request all-sites access, never persist signed URLs, and keep browser-native fallback.
- Differentiate preflight failures: missing site permission, missing CDN discovery permission, missing CDN host permission, original-site 401/403 auth failure, cross-origin CDN 401/403 (`signed-link-expired`), login/HTML target, network error with `net::ERR_*` detail, timeout, and internal exception (redacted via `redactText`); never submit aria2 on failure or leak Token/Cookie/Referer.
- Add popup CDN permission button, background `lastAction`/`lastAutoIntercept` CDN origin/host status integration and auto-retry; extend `tests/Test-SiteAuth.mjs` (20/20), `tests/Test-BackgroundMock.mjs` (21/21), `tests/Test-AuthCompat-E2E.mjs` (16/16), and new `tests/Test-CdnPermission-E2E.mjs` (8/8) covering missing CDN permission, multi-hop chains, browser fallback, auto-intercept fallback, privacy and no `redactText` runtime exception; real Edge verified Civitai `2615702` download (`hassakuV3_4.safetensors`, 6,938,065,408 bytes, SHA-256 `1618edb443d9c641fb01c4961f5875d5f01b1a851fd9f2ea64623ceac82257e0`) and low-traffic probes; see `docs/PHASE13.2.2-REPORT.md`.
- Phase 13.2.2 final wrap-up: automatically refresh aria2 `save-session` snapshots after terminal notifications and periodic history sync only when the `active`/`waiting`/`paused` queue is empty (`aria2.saveSession`), clearing stale expired signed URLs without touching unfinished tasks, `.aria2` control files, resume capability, stopped history, completed files or site-auth settings; keep refresh failures best-effort.
- Tighten `webRequest` observation to lazy `https://*/*` listeners installed only during an active preflight, strict extension-`initiator` matching and removal after the last observation; extend `Test-SiteAuth.mjs` (21/21) and `Test-Manifest.mjs` (8/8) to lock down this scope.
- Harden `Protect-FastDownloadData`/`Protect-FastDownloadFile` to remove foreign explicit ACEs so session file/logs and their backups remain current-user-only; extend `Test-DataAcl.ps1` (79 passed) and add `Test-Session-Snapshot.mjs` (8/8, real temp aria2 pause/restart Range resume + idle snapshot clear); archive logs and refresh RC `SHA256SUMS.txt` after local commit.
- Add explicit VPN proxy modes `auto` / `proxy` / `direct` with `config\proxy.json`, bounded wait (`waitSeconds`), fail-closed `proxy` mode (never silently falls back to direct), and manual direct mode warning.
- Detect FlyBird main core vs residual `clashExtra` helper core, verify loopback listener ownership/TCP health, read dynamic `mixed-port`/system proxy without hard-coded VPN ports.
- Add detached proxy watcher (`Watch-FastDownloadProxy.ps1`): hot-rebind via `aria2.changeGlobalOption` without restarting aria2 when no active/waiting tasks; block rebind and report `rebind-pending` while tasks are active; safe VPN stop/start and dynamic port recovery.
- Record structured runtime state (`data\runtime-state.json`), service log (`data\fastdownload-service.log`), and expose mode/state/effective proxy/watcher fields in `Get-FastDownloadStatus.ps1`; add `Set-FastDownloadProxyMode.ps1`.
- Fix `Test-FastDownloadProxyEndpoint` `$Pid` parameter collision with PowerShell read-only `$PID`; add isolated runtime fixture tests (`Test-ProxyRuntime.ps1`, 15/15) for helper-only, bounded wait, dynamic port, active-task protection, VPN stop/start and logs.
- Phase 13.1/13.2 security: cross-locator resume requires trusted SHA-256; browser probe uses `redirect: 'manual'` and refuses all redirects; pre-fetch permission check (`probe-permission-denied`); popup requests old/new origin permissions; installer backup ACL fix.
- Add user docs: VPN & proxy guide, FAQ/troubleshooting, Edge local upgrade steps, unsigned binary notice, Phase 13.2 research/upgrade reports.
- Edge: new extension source installed in `%LOCALAPPDATA%\FastDownload\extension`; old Edge profile extension copy (`mfcdl...`) preserved untouched for rollback; new unpacked ID `kpgpkegjgceifcmmncnjnpfgekhilmka` requires user manual "Load unpacked" + RPC Secret entry (see `docs/EDGE-LOCAL-UPGRADE.md`).

- Redesign auto-interception around a durable monitoring state: the browser
  download stays paused as a fallback until aria2 reports a complete file.
- Add `alarms`-driven monitoring and `downloads.onChanged` wakeups; persist
  authoritative pending state in `chrome.storage.local` and use
  `chrome.storage.session` only as a cache.
- Restore the paused browser download on aria2 error/removal/incomplete
  completion, and retain `restore-failed` rather than claiming success when the
  browser item is unavailable.
- Recover `interrupted + canResume=true` browser items after browser restart,
  verify the real download state after `downloads.resume`, retry with a bounded
  backoff, and keep a `browser-recovering` pending state until completion.
- Apply ACLs separately to the data directory and every existing file: explicit
  current-user FullControl ACEs, inherited ACEs for new files, and an ACL gate
  before aria2 starts.
- Track `submitting` state and URL SHA-256 fingerprints so an `addUri` that
  returns before the GID is persisted can be adopted without resubmission.
- Keep URL redaction idempotent and hide short opaque token-like path stems.
- Remove raw signed URLs from extension storage; persist only redacted display
  URLs, hashes and necessary IDs, and redact URL credentials from error display.
- Restrict aria2 `data`, session and logs to the current user's ACL while
  documenting the aria2 session plaintext-URI boundary.
- Restrict uninstall to the exact normalized `%LOCALAPPDATA%\FastDownload` path
  and reject reparse-point roots.
- Add an opt-in adaptive connection controller: start new tasks at one connection, probe one connection at a time, keep only measurable throughput gains, shrink sustained slowdowns, and stop probing when a server connection cap is detected.
- Persist adaptive task state by aria2 GID only; use a 30-second `chrome.alarms` cadence with restart recovery and cleanup on terminal task states.
- Enforce aria2's 1 MiB minimum for `min-split-size` and keep manual +4 boost separate from adaptive mode.
- Add deterministic adaptive-policy unit tests and isolated E2E coverage for 403 connection caps, adaptive TCP concurrency and manual-boost isolation.
- Add deterministic mock, ACL and isolated aria2/browser E2E tests.

## 1.0.0

- Initial public source baseline.
- Manifest V3 extension with popup, options page, context menu, and local aria2 JSON-RPC.
- Batch HTTP/HTTPS submissions, task status, progress, speed, ETA, pause/resume/cancel.
- Loopback-only aria2 configuration with generated RPC secret and session persistence.
- Optional browser download interception with submit-first/failure-recovery behavior.
- PowerShell install, start, stop, status, secret-display, and uninstall scripts.
- Service, extension E2E, and auto-intercept test suites.
