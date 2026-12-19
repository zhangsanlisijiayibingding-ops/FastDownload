# FastDownload 1.2.1 发布说明

> 版本定位：稳定性修复版；发布日期：2026-12-19。
> 本说明适用于 `FastDownload-1.2.1-Setup-x64.exe` 与扩展 `1.2.1`。1.2.0 及更早版本的发布资产与历史文档保持不变。

## 修复内容

### 1. 安装器升级/修复保留开机启动偏好

- 修复 1.2.0 安装器的一个缺陷：在已安装旧版的情况下，静默或交互式重新运行安装器且未显式传入 `/TASKS` 时，`startup` 任务因带 `checkedonce` 被强制取消，导致用户原有开机启动项被删除。
- `installer/FastDownload.iss` 显式设置 `UsePreviousTasks=yes`，并移除 `startup` 任务的 `checkedonce`：
  - 全新安装：默认勾选“登录 Windows 时自动启动 FastDownload 下载服务”。
  - 升级/修复且未传 `/TASKS`：沿用上一次安装器保存的任务选择（选中的保持选中，取消的保持取消）。
  - `/TASKS=startup`、`/TASKS=!startup`、`/MERGETASKS=...` 仍可按需显式覆盖。
- `FastDownload.Manager.exe` 的启动项写入改为幂等：`HKCU\Software\Microsoft\Windows\CurrentVersion\Run\FastDownload` 已等于目标命令时不再重复写入；启动项已不存在且本次为取消时不再重复删除。这样可避免升级/修复时无谓改写 Run 值，防止第三方启动项防护把它误判为“重新添加”而拦截。
- 该项修复不改变 `StartupApproved\Run`，不修改其他软件启动项，也不要求关闭安全软件。

### 3. 修复真实升级时的进程关闭流程

- 真实验收发现：在 1.2.0 正常运行（包含 `FastDownload.Manager.exe proxy-watch` 与受管 `aria2c.exe`）时运行安装器，Inno Setup 默认的 `CloseApplications=yes` 会先调用 Windows RestartManager 尝试关闭占用待替换文件的程序；上述无交互守护/引擎进程无法被 RestartManager 正常关闭，静默模式下安装器默认选择 Abort（退出码 5）并回滚。
- 修复：`installer/FastDownload.iss` 设置 `CloseApplications=no`（并保持 `RestartApplications=no`），不再让 RestartManager 处理这些进程；继续由 `PrepareToInstall` 调用 `FastDownload.Manager.exe prepare`，先停止代理守护、保存会话并优雅关闭本安装目录的受管 aria2、备份现有安装，再由安装器替换文件。失败时仍由原有 `rollback` 恢复。
- 修复后重新运行 TestBuild 隔离生命周期测试与最终 Release 在真实 1.2.0→1.2.1 上的本机升级验收，结果记录在测试报告与交付证据中。

### 2. 弹窗实时同步后台验证状态

- 修复 1.2.0 中的一个界面缺陷：弹窗保持打开时，如果后台自动接管任务完成后把 `lastAutoIntercept.verified` 等验证结果写入 `chrome.storage.local`，弹窗的验证标签会停留在旧状态（通常保持隐藏），必须关闭再打开弹窗或刷新后才能看到“已验证”。
- `extension/popup.js` 在已有的 `chrome.storage.onChanged` 监听中，当 `area === 'local'` 且 `changes.lastAutoIntercept` 发生变化时调用现有 `updateVerificationState()`：
  - 后台完成验证后，保持打开的弹窗立即显示“已验证”、校验失败、部分验证通过等对应状态。
  - 后续结果变化或清除 `lastAutoIntercept` 时，标签同步更新/隐藏。
- 本次仅补一条事件驱动路径，**不新增** `setInterval`、定时轮询、页面刷新、runtime 消息、RPC 请求或网络请求，也不改变后台自动接管与 SHA-256 校验逻辑。

## 兼容性与数据保留

- 版本号统一为 `1.2.1`：`VERSION`、`extension/manifest.json`、安装器版本资源、`FastDownload.Manager.exe`/`FastDownload.NativeHost.exe` 版本常量与构建脚本。
- 不新增功能、不新增权限：
  - 静态权限保持 `contextMenus`、`storage`、`alarms`、`nativeMessaging`；
  - `host_permissions` 保持 `http://127.0.0.1/*`、`http://localhost/*`；
  - `optional_permissions` 保持 `downloads`、`webRequest`；
  - 无 `<all_urls>`、无遥测、无远程脚本、无 Cookie 读取。
- RPC 协议、aria2 1.37.0 补丁二进制（SHA-256 `79CB...F389`）及 Native Messaging 命令白名单（`status`/`connect`/`start`/`repair`，仅官方扩展 ID）保持不变。
- 升级/修复保留已有 `config\aria2.conf`、RPC Secret、`config\proxy.json`、下载目录、`data\session.txt`、历史及用户下载文件。
- 1.2.1 扩展快照写入 `{app}\extension-1.2.1`；不会覆盖已有的 `{app}\extension`（旧本地解压扩展目录），也不会删除已有的 `{app}\extension-1.2.0`。
- 1.2.0 官方商店扩展与本机 1.2.1 引擎/Native Host 协议兼容，可继续自动连接；Edge 加载项商店的 1.2.1 更新是否已生效，以商店页面显示为准。

## 发布资产

发布页（GitHub / Gitee `v1.2.1` Release）提供同一组文件，校验值以发布页附带的 `SHA256SUMS-1.2.1.txt` 为准：

- `FastDownload-1.2.1-Setup-x64.exe`：标准中文 Windows 图形安装程序（x64）。
- `FastDownload-1.2.1-edge-extension.zip`：1.2.1 Edge 扩展包（`manifest.json` 位于压缩包根目录，不含开发用 `key`）。
- `FastDownload-1.2.1-windows-x64-zip-installer.zip`：PowerShell 7 ZIP/脚本备用安装包（不注册 Native Host 自动连接，仅作离线/兼容备用）。
- `FastDownload-1.2.1-source.zip`：源代码归档。
- `CHANGELOG.md`、`BUILD-1.2.1.md`、`SOURCE-AND-BUILD.md`、`LICENSE`、`THIRD_PARTY_LICENSES.md`、`THIRD_PARTY_LICENSES-1.2.1-ADDENDUM.md`、`RELEASE-NOTES-1.2.1.md`、`SHA256SUMS-1.2.1.txt`。

## 已测试与已知限制

- 已完成的调研、回归测试、真实 Edge 弹窗实时刷新测试、安装器隔离生命周期测试（含启动偏好继承/显式覆盖/幂等写入）与最终 Release 本机升级验收记录见：
  - `docs/RESEARCH-1.2.1.md`
  - `docs/TEST-REPORT-1.2.1.md`
  - `docs/INSTALL-WINDOWS-1.2.1.md`
- 安装程序、C# 组件和内置 `aria2c.exe` 均未代码签名；Windows SmartScreen 可能提示未知发布者，请核对发布页 `SHA256SUMS-1.2.1.txt` 并遵循组织安全策略，不要为此关闭系统安全防护。
- 不包含联网自动更新；后续版本需用户手动下载安装。
- 与 1.2.0 相同，本机不是“从未安装过 FastDownload/aria2/PowerShell 7”的绝对干净 Windows 环境；真实重启后的开机自启动也未在本轮重启验证，相关范围详见测试报告。
- 启动项保留的是安装器上次保存的任务选择，并在 Run 值已相同时跳过重复写入。若用户在安装器之外直接删除 HKCU Run 值但安装器任务仍保持选中，安装器仍会按选中任务尝试恢复启动项（与常规安装器行为一致）。
