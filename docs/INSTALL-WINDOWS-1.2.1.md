# FastDownload 1.2.1 Windows 安装步骤

> 国内用户优先从 [Gitee 1.2.1 国内镜像](https://gitee.com/zhangsanlis-fourth-operation/FastDownload/releases/tag/v1.2.1) 下载，也可使用 [GitHub 1.2.1 正式发布页](https://github.com/zhangsanlisijiayibingding-ops/FastDownload/releases/tag/v1.2.1)。普通用户下载 `FastDownload-1.2.1-Setup-x64.exe`；也可[直接下载 Gitee Windows 安装程序](https://gitee.com/zhangsanlis-fourth-operation/FastDownload/releases/download/v1.2.1/FastDownload-1.2.1-Setup-x64.exe)。安装程序 SHA-256 为 `1efe9d3b9ff84de951942a0eb34d087d03e0703b73b5db54d6d0bf9addba4ea8`，应与 [Gitee 校验文件](https://gitee.com/zhangsanlis-fourth-operation/FastDownload/releases/download/v1.2.1/SHA256SUMS-1.2.1.txt) 或 GitHub Release 中的 `SHA256SUMS-1.2.1.txt` 核对。Edge 扩展仍从 [Microsoft Edge 加载项商店](https://microsoftedge.microsoft.com/addons/detail/fastdownload/mfcdlgoeofmeagflclgafbfbfclbhaio) 安装。

## 1. 系统要求

- Windows 10 1903+ 或 Windows 11 x64（需要系统自带的 .NET Framework 4.8，安装向导会检查）。
- Microsoft Edge 120+。
- 无需管理员权限、无需单独安装 PowerShell 7、无需手动解压 ZIP。
- 内置 FastDownload-patched aria2 1.37.0，无需联网下载下载引擎。
- 沿用 `config\proxy.json`（`auto`/`proxy`/`direct`）与系统代理配置，由管理器内置守护进程应用/切换代理，不修改系统代理设置。

## 2. 核对安装包

在 PowerShell 或终端中执行：

```powershell
Get-FileHash -Algorithm SHA256 .\FastDownload-1.2.1-Setup-x64.exe
```

输出应为 `1efe9d3b9ff84de951942a0eb34d087d03e0703b73b5db54d6d0bf9addba4ea8`，并且应与发布页附带的 `SHA256SUMS-1.2.1.txt` 一致。SHA-256 不匹配时不要运行，请重新获取构建产物。

## 3. 图形化安装

1. 双击 `FastDownload-1.2.1-Setup-x64.exe`。
2. 在中文向导中点击“下一步”，按需修改安装目录（默认 `%LOCALAPPDATA%\FastDownload`）。
3. 在任务页选择是否“登录 Windows 时自动启动 FastDownload 下载服务”（默认勾选）：
   - 全新安装：默认勾选；
   - 从 1.2.0/1.2.x 升级或修复：默认沿用上次安装器保存的选择，不会因内置默认值擅自把已选启动项改为取消，或把已取消项改为开启。
4. 点击“安装”。安装程序会停止旧的 FastDownload 受管服务、备份现有安装、替换程序文件、保留配置/历史/会话和用户下载目录，并启动本机服务。
5. 安装完成页可勾选“打开 Microsoft Edge 加载项商店（安装或更新 FastDownload 扩展）”。
6. 完成后点击“完成”。

安装过程不会修改系统代理、VPN、防火墙或其他 aria2 进程，不写入 `Program Files`，不创建管理员服务。

## 4. 升级与修复

- **从 1.1.0 / 1.1.1 ZIP 安装升级**：直接运行 1.2.1 安装程序并选择原安装目录（默认目录会被自动沿用）。安装程序会识别已有的 `aria2.conf`、`secret.txt`、会话和下载目录并保留。
- **从 1.2.0 图形安装升级**：直接运行 1.2.1 安装程序即可，无需卸载 1.2.0。已有启动项选择会被沿用；如果 `HKCU\...\Run\FastDownload` 已与目标命令完全一致，管理器不会再重写该值。1.2.0 的扩展快照目录 `{app}\extension-1.2.0` 保留，新的 1.2.1 快照写入 `{app}\extension-1.2.1`。
- **修复**：再次运行同一个 1.2.1 安装程序并选择当前安装目录，即可重新校验/替换程序文件并重新连接本地服务；不会清空配置、历史、任务或用户文件。
- **显式修改启动项**：
  - 静默安装传入 `/TASKS=startup` 可显式选中开机启动；
  - 传入 `/TASKS=!startup` 可显式取消开机启动；
  - 不传 `/TASKS` 时按上次任务选择恢复。
- **服务级修复**：在扩展弹窗中点击“修复本地服务”，会修复本机受管配置并重新启动引擎。
- 安装失败时安装程序会自动回滚并提示；不要强制结束安装进程。

## 5. 安装/更新 Edge 扩展

- 打开 [Microsoft Edge 加载项商店中的 FastDownload](https://microsoftedge.microsoft.com/addons/detail/fastdownload/mfcdlgoeofmeagflclgafbfbfclbhaio)，点击“获取”并确认添加；也可以点击安装完成页的商店入口。当前商店公开页面显示版本为 **1.2.1**（日后以商店页面实际显示为准）。Windows 安装程序可从 Gitee 镜像取得，但普通用户的 Edge 扩展仍应优先通过 Edge 官方商店安装和更新。
- 1.2.1 扩展快照位于 `%LOCALAPPDATA%\FastDownload\extension-1.2.1`；升级时不会覆盖已有 `%LOCALAPPDATA%\FastDownload\extension`（旧 1.1.x 本地解压扩展目录保留原 ID、原文件与存储）。
- Edge 商店 1.2.1 扩展与本机 1.2.1 引擎/Native Host 配套使用，并通过 Native Messaging 自动连接。扩展 1.2.1 不新增权限；既有连接设置、下载历史、站点授权等扩展本地存储不会因安装器升级被清空。
- 开发者可用 `tools\Build-DevExtension.ps1` 构建独立开发扩展，并通过 `edge://extensions` 的“加载解压缩的扩展”在独立测试 profile 中验证自动连接；生产安装不包含开发扩展，也不会写入开发用 Native Host 注册项。
- Gitee Release 提供的 Edge 扩展 ZIP 只是离线备用分发方式，不是商店安装的等价替代品。普通用户不要用它覆盖商店版；本地解压加载会生成与官方商店扩展 ID `mfcdlgoeofmeagflclgafbfbfclbhaio` 不同的扩展 ID（按本地加载路径计算），浏览器存储相互隔离，而且正式安装器注册的生产 Native Messaging 主机只允许官方商店扩展 ID，离线加载版无法使用默认自动连接。只有明确了解限制、确有离线备用或排障需要的高级用户，才可研究“手动连接（兼容）”这一高级兼容方式并自行配置；普通用户无需手动 RPC。

## 6. 首次连接与验证状态

- 1.2.1 扩展打开弹窗后会先检查本机服务：
  - 未检测到安装：显示 Gitee 国内下载和 GitHub 下载按钮。
  - 已安装但未启动：点击“启动下载服务”。
  - 已运行但未连接：自动尝试连接，必要时点击“修复本地服务”。
  - 引擎过旧：运行 1.2.1 安装程序升级后点击“重新检测”。
  - 连接成功：直接进入原有下载界面，无需手动复制 RPC Secret。
- 自动接管完成且后台校验结束后，弹窗里的验证标签会在弹窗保持打开时即时刷新（无需关闭重开）；该刷新只监听本地存储变化，不新增轮询或网络请求。
- **高级兼容（普通用户无需配置）**：仅当自动连接不可用且确有需要时，才在“设置 → 高级连接设置”切换到“手动连接（兼容）”，使用原有的本机 RPC 地址与 Secret；手动 RPC 不是普通安装流程的必需步骤。

## 7. 安全卸载

在 Windows“设置 → 应用 → 已安装的应用”中找到 FastDownload 并卸载，或运行安装目录中的 `unins000.exe`：

- 卸载器先停止由 FastDownload 管理的 aria2 服务，移除 Native Host 的 HKCU 注册项和开机启动项。
- 默认**保留** `config\`、`data\` 与已下载文件，避免误删历史/任务；卸载完成后可手动删除残留配置目录。
- 交互式卸载询问是否同时删除 FastDownload 的设置、历史记录和本地缓存；选择“是”时只按固定文件名清理 FastDownload 自己生成的配置/会话/日志/缓存与安全的 Setup 备份目录，不递归删除可能含用户文件的 `config\`/`data\`，并**始终不会删除默认或自定义下载目录及其中的文件**。静默卸载默认保留数据。
- 不会操作其他 aria2 进程，不删除 IDM 或其他软件配置/文件。

## 8. ZIP 备用方案

1.1.1 及已有的 ZIP/脚本安装方式仍保留在仓库中（`Install-FastDownload.cmd`、`scripts\`、官方 ZIP 备用包），用于离线/高级排障兼容。ZIP 方式依赖 PowerShell 7.6，不注册 Native Host 自动连接，并要求用户自行处理扩展连接；普通用户推荐使用 1.2.1 图形安装程序。
