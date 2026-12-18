# FastDownload VPN 与代理使用说明（Phase 13.2）

## 1. 运行策略（`config\proxy.json`）

FastDownload 支持三种明确策略，默认 `auto`。配置文件不存在时使用默认值：`mode=auto`、`waitSeconds=15`、`watchIntervalSeconds=5`。可用脚本修改并持久化：

```powershell
$FD = Join-Path $env:LOCALAPPDATA 'FastDownload'
pwsh -NoProfile -File "$FD\scripts\Set-FastDownloadProxyMode.ps1" -Mode auto -WaitSeconds 15 -WatchIntervalSeconds 5
# 也支持 -Mode proxy（强制代理，不降级直连）或 -Mode direct（手动直连）
```

| 模式 | 启动行为 | VPN 不可用时 | 运行中 VPN 启停/端口变化 |
|---|---|---|---|
| `auto`（默认） | 检测到飞鸟主核心健康代理则使用代理；仅残留 `clashExtra` 辅助核心或未运行主核心时立即直连（不等待）；主核心存在但端口暂不可用时最多等待 `waitSeconds` 秒，仍不可用则以显式日志/状态直连 | 有界等待后明确记录原因并直连（仅 `auto` 模式允许） | 由后台 watcher 检测；无活动/等待任务时通过 `aria2.changeGlobalOption` 热更新代理或直连，不重启 aria2 |
| `proxy`（强制代理） | 必须检测到健康的主 VPN/系统代理；等待最多 `waitSeconds` 秒 | **启动失败（非零退出、状态 `startup-failed`），绝不启动直连** | VPN 断开时进入 `waiting-proxy`，保持原代理配置，不切直连；VPN 恢复/新端口出现时热更新代理 |
| `direct`（或 `-AllowDirect`） | 不检测代理，直接启动 aria2（清空 HTTP(S)_PROXY 环境变量，输出警告） | 直接启动 | watcher 仍运行以记录状态；不会自动加代理 |

- `auto` 模式使用飞鸟主核心配置中的 `mixed-port`（动态读取，不硬编码固定端口），并验证监听仅绑定回环地址、监听进程 PID 与 `core.exe` 身份/路径一致且 TCP 可连接。`clashExtra` 辅助核心（残留进程）会被明确识别为 `helper-only`，不会被当成 VPN 代理。
- 若系统代理启用（`ProxyEnable=1` 且为合法回环 HTTP 端点），仍要求监听归属于飞鸟主核心；当前环境 `ProxyEnable=0` 时使用飞鸟主核心的 `mixed-port`。
- `proxy` 模式不会静默降级为直连；`auto` 模式在无代理时直连也会在 `data\fastdownload-service.log` 与 `data\runtime-state.json` 中写明原因。
- 不使用 VPN 的用户可直接使用默认 `auto`（无主核心时立即直连）或 `direct`，飞鸟 VPN 不是强制依赖。

## 2. 运行中重绑定与活动任务保护

`Start-FastDownload.ps1` 启动 aria2 后会同时启动受控后台进程 `Watch-FastDownloadProxy.ps1`（`Stop-FastDownload.ps1` 会先停止 watcher 再停止 aria2）。

- watcher 按 `watchIntervalSeconds` 检测当前有效代理/端口与 `aria2.getGlobalOption` 中实际 `http-proxy`/`https-proxy` 是否一致。
- **存在活动（`active`）或等待（`waiting`）下载任务时，不重启 aria2、不终止任务、不调用 `changeGlobalOption` 切换网络路径**，状态记录为 `rebind-pending` 并说明 active/waiting 数量；任务结束后自动重新评估并热更新。
- 无活动/等待任务时通过 `aria2.changeGlobalOption` 热更新 `http-proxy`/`https-proxy`（aria2 1.37.0 支持），随后用 `getGlobalOption` 复核；**不重启 aria2**，避免无限重启。
- `proxy` 模式 VPN 停止且无活动任务时，保持代理配置并进入 `waiting-proxy`；VPN 以新端口恢复后自动绑定新端口。

## 3. 状态与日志

- 状态文件：`%LOCALAPPDATA%\FastDownload\data\runtime-state.json`（`state`: `proxy` / `direct` / `waiting-proxy` / `rebind-pending` / `rebind-failed` / `startup-failed` / `rpc-error` / `stopped`，包含 `mode`、`source`、`httpProxy`、`httpsProxy`、`activeCount`、`waitingCount`、`reason`、`message`、PID、watcher PID）。不保存 RPC secret。
- 日志文件：`%LOCALAPPDATA%\FastDownload\data\fastdownload-service.log`（状态转换、等待/失败原因、热重绑定记录，不记录 Secret 或带凭据 URL）。
- 查看命令：

```powershell
pwsh -NoProfile -File "$FD\scripts\Get-FastDownloadStatus.ps1"
pwsh -NoProfile -File "$FD\scripts\Get-FastDownloadStatus.ps1" -Json
Get-Content "$FD\data\runtime-state.json"
Get-Content "$FD\data\fastdownload-service.log" -Tail 30
```

## 4. 常见场景

- **飞鸟未连接/主核心未运行**：默认 `auto` 会立即直连并记录 `helper-only` 或 `main-core-not-running`；如需强制走 VPN，先用飞鸟连接主 VPN，再执行 `Set-FastDownloadProxyMode.ps1 -Mode proxy`（或保持 `auto` 等待 watcher 自动切换）。
- **VPN 主核心存在但端口尚未监听**：`auto` 有界等待 `waitSeconds`，`proxy` 在超时后以 `startup-failed` 退出并且不会启动直连。
- **VPN 运行中换端口**：watcher 检测到新的 `mixed-port` 并在任务空闲时热更新，aria2 PID 不变。
- **有下载任务时 VPN 变化**：保持当前路径直至任务完成，之后自动重绑定；日志明确记录 `rebind-pending`。
- **手动直连**：使用 `Start-FastDownload.ps1 -AllowDirect` 或 `Set-FastDownloadProxyMode.ps1 -Mode direct`；`-AllowDirect` 只影响本次启动，手动直连会输出明确警告。

## 5. 限制与边界

- 仅识别飞鸟主核心（`core.exe -f ...\clash\config.yaml` 或等价非 `clashExtra` 配置）与注册表中的本机回环 HTTP 系统代理；不读取/修改远程代理凭据，不执行 PAC，不支持 SOCKS 直连。
- 不修改系统代理、不启动/关闭 VPN、不影响其他网络软件。
- VPN 切换发生在活动任务期间时不会中断任务；任务可能继续使用旧代理路径直到完成，这是有意的任务保护行为。
