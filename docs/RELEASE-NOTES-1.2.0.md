# FastDownload 1.2.0 发布说明

> 发布日期：2026-12-19。已发布到 GitHub 与 Gitee（两处附件完全一致）；Edge 加载项商店 1.2.0 扩展更新已提交审核，实际状态以 Microsoft Edge 加载项商店页为准。

## 目标

以已正式发布的 1.1.1 为稳定基线，在不重写 aria2 下载核心、不取消 RPC 认证、不开放非回环监听的前提下，补齐 Windows 图形化安装/升级体验与扩展首次使用自动连接。

## Windows 图形化安装程序

- 生成标准 Windows 安装程序 `FastDownload-1.2.0-Setup-x64.exe`（Inno Setup 6.7.4 编译）。
- 简体中文图形向导，支持一键安装和自定义安装目录，默认目录为 `%LOCALAPPDATA%\FastDownload`。
- 以当前普通用户权限运行，不请求管理员权限；安装、升级和卸载只写当前用户目录与 HKCU 应用注册项。
- 安装包内置完整 FastDownload-patched aria2 1.37.0（沿用 1.1.1 官方二进制，SHA-256 `79CB...F389`）以及 .NET Framework 4.8 编译的本地管理/自动连接组件；不要求用户另外安装 PowerShell 7、手动解压 ZIP 或执行命令。
- 支持全新安装、升级（1.1.0/1.1.1 ZIP 安装及 1.2.x）、重复运行修复、安全卸载。
- 安装选项包含“登录 Windows 时自动启动下载服务”；安装完成页可勾选打开 Microsoft Edge 官方加载项商店页面。
- 自动生成并保护 RPC Secret（仅当前用户 ACL）；升级/修复保留已有 Secret、`aria2.conf` 自定义项、会话/暂停任务、历史与用户下载目录。
- 安装前自动备份现有安装；准备、配置或最终启动失败时回滚文件、启动项与 Native Host 注册，并恢复原引擎运行状态。
- 保留现有 ZIP 安装脚本与离线扩展包作为兼容备用方案；1.2.0 开始普通用户推荐使用图形安装程序。
- **代理策略保留**：Manager 内置 .NET 代理策略与 `proxy-watch` 守护，不再依赖 PowerShell 7 的旧代理 watcher。启动时按 `config\proxy.json`（`auto` / `proxy` / `direct`，默认 `auto`）与系统代理/本地核心状态应用代理参数；运行中在无活动/等待任务时通过 `aria2.changeGlobalOption` 跟随代理变化，不重启引擎、不中断任务；有任务时标记 `rebind-pending` 并保持当前网络路径。运行时状态/日志继续写入 `data\runtime-state.json` 与 `data\fastdownload-service.log`，兼容旧版排障方式。

## 自动连接（Native Messaging）

- 新增生产用 `FastDownload.NativeHost.exe`，通过 Edge Native Messaging stdio 协议与扩展通信。
- 生产主机清单只允许官方 Edge 商店扩展 ID `mfcdlgoeofmeagflclgafbfbfclbhaio`；运行时会再次校验调用方 origin，拒绝缺失、格式错误或非授权 origin。
- 仅接受四个固定命令：`status`、`connect`、`start`、`repair`；不支持任意命令、文件读取或系统命令执行。
- 自动检测本机引擎、启动/修复受管 aria2 进程并验证 RPC 版本；仅在授权扩展请求 `connect` 成功时返回本机回环 RPC 地址与 Secret，状态与错误响应不含 Secret。
- 本地开发使用独立的 `.dev` Native Host 清单、固定开发扩展 ID 和单独编译的 `FastDownload.NativeHost.Dev.exe`；生产安装包不包含开发主机或开发扩展 ID。
- 手动连接方式完整保留在“高级连接设置”中；旧版扩展/已有手动 Secret 仍可连接 1.2.0 引擎。

## 扩展首次使用引导与界面

- 首次打开弹窗按实际状态显示：
  - 未安装：提供 Gitee 国内下载和 GitHub 下载按钮。
  - 已安装但服务未运行：提供“启动下载服务”“修复本地服务”。
  - 已运行但尚未连接：自动尝试连接一次，失败时提供明确操作。
  - 下载引擎过旧：提示运行 1.2.0 安装程序升级。
  - 已连接：进入原有下载主界面。
- 默认界面不显示 RPC、端口、Secret 等技术字段；高级设置可展开手动连接和高级下载参数。
- 保留自动接管、代理/下载目录、智能连接数、站点授权等全部原有能力与选项。
- 服务设置页新增“自动连接 / 手动连接（兼容）”切换、即时连接状态与普通用户可理解的错误提示。
- 后台 Service Worker 在自动模式下可复用已认证的本地引擎连接；不会自动启动已停止的引擎，不修改手动模式。

## 权限变化

| 权限 | 1.1.1 | 1.2.0 | 说明 |
|---|---|---|---|
| `nativeMessaging` | 无 | **新增（静态）** | 自动连接本机受信任组件所必需；不会授予网站或文件访问权 |
| `contextMenus` / `storage` / `alarms` | 有 | 不变 | 原有功能 |
| `downloads` / `webRequest` | 可选 | 不变 | 仍按用户操作单独授权 |
| `http://127.0.0.1/*` / `http://localhost/*` | 有 | 不变 | 仅本机回环 RPC |
| 其他网站 host 权限 | 无 | 无 | 不新增全站或遥测权限 |

## 兼容性与已知限制

- **扩展商店审核状态**：1.2.0 扩展包已提交 Microsoft Edge 加载项商店审核；审核通过前商店版本仍为 1.1.1，继续采用原有手动 Secret 方式，可与未改变 RPC 协议的 1.2.0 引擎配合使用。自动连接需要安装 1.2.0 扩展。
- **已有解压扩展目录保留**：1.1.x 可能把 `{app}\extension` 直接作为 Edge“加载解压缩的扩展”目录（真实本机 Edge Default profile 使用本地 ID `kpgpkegjgceifcmmncnjnpfgekhilmka`）。1.2.0 安装器不再覆盖已存在 manifest 的 `{app}\extension`，而是把 1.2.0 扩展快照写到 `{app}\extension-1.2.0`；只有全新安装才会把 `{app}\extension` 作为初始目录。这样已有 1.1.1 扩展代码、ID 与浏览器存储保持不变。
- **未签名**：安装程序、Native Host、Manager 和内置 `aria2c.exe` 均未购买或伪造代码签名证书；Windows SmartScreen 可能提示未知发布者，请核对发布包 SHA-256 并遵循组织安全策略。本项目不要求禁用 SmartScreen/Defender。
- **无自动更新**：1.2.0 安装程序不包含联网自动更新；后续版本仍由用户下载安装。
- **未取得干净 Windows 测试环境**：本机已有正式 1.1.1、PowerShell 7 和 .NET 4.8，无法在不改动现有环境的前提下证明“从未安装 FastDownload/aria2/PowerShell 7”的绝对干净系统；已通过隔离目录、隔离测试构建及无 PowerShell 依赖代码路径验证，详见 `docs/TEST-REPORT-1.2.0.md`。
- **回滚**：安装失败自动回滚；详细机制、备份位置与人工恢复步骤见 `docs/ROLLBACK-1.2.0.md`。
