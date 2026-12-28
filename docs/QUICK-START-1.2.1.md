# FastDownload 1.2.1 快速入门

> 本指南面向第一次使用 FastDownload 的 Windows 用户。普通安装只需要 Windows 图形安装程序和 Microsoft Edge 扩展，不需要安装 PowerShell 7，也不需要手动复制 RPC Secret。

## 你需要准备

- Windows 10 版本 1903 或更高版本，或 Windows 11（x64）。
- Microsoft Edge 120 或更高版本。
- 网络连接，用于下载安装程序和从 Edge 加载项商店安装扩展。

FastDownload 是本机下载管理器：Windows 程序在自己的电脑上运行下载引擎，Edge 扩展负责添加和管理下载任务。它不是云下载服务。

## 一、下载并安装 Windows 程序

1. 国内用户优先打开 [Gitee 1.2.1 国内镜像](https://gitee.com/zhangsanlis-fourth-operation/FastDownload/releases/tag/v1.2.1)；也可以打开 [GitHub 1.2.1 正式发布页](https://github.com/zhangsanlisijiayibingding-ops/FastDownload/releases/tag/v1.2.1)。
2. 在发布页附件中下载 **`FastDownload-1.2.1-Setup-x64.exe`**；也可以[直接下载 Gitee Windows 安装程序](https://gitee.com/zhangsanlis-fourth-operation/FastDownload/releases/download/v1.2.1/FastDownload-1.2.1-Setup-x64.exe)。普通用户请选择这个 .exe，不要下载源码包、Edge 扩展 ZIP 或备用 ZIP 安装包。
3. 建议同时下载 [Gitee SHA256SUMS-1.2.1.txt](https://gitee.com/zhangsanlis-fourth-operation/FastDownload/releases/download/v1.2.1/SHA256SUMS-1.2.1.txt)，核对安装程序完整性。安装程序的 SHA-256 应为：

   `1efe9d3b9ff84de951942a0eb34d087d03e0703b73b5db54d6d0bf9addba4ea8`

   在安装程序所在文件夹打开 PowerShell，执行：

   ~~~powershell
   Get-FileHash -Algorithm SHA256 .\FastDownload-1.2.1-Setup-x64.exe
   ~~~

   将输出的 Hash 与上面的值及发布页校验文件进行比较；不一致时不要运行该文件。

4. 双击 `FastDownload-1.2.1-Setup-x64.exe`，按中文向导点击“下一步”并完成安装。默认安装到当前 Windows 用户的本地应用目录，不需要管理员权限。
5. 安装任务页可以选择是否在登录 Windows 时自动启动 FastDownload 下载服务。按自己的习惯选择即可。
6. 安装完成后，可以勾选打开 Microsoft Edge 加载项商店，继续安装浏览器扩展。

**关于 Windows 安全提示：** 当前安装程序及其内置组件没有代码签名，Windows SmartScreen 可能提示未知发布者。请只从上面的正式发布页下载并先核对 SHA-256；不要为了安装而关闭 Windows Defender 或其他安全防护。

## 二、安装 Edge 扩展

1. 国内用户的 Windows 安装程序优先通过 Gitee 下载；Edge 扩展请优先从 [Microsoft Edge 加载项商店中的 FastDownload](https://microsoftedge.microsoft.com/addons/detail/fastdownload/mfcdlgoeofmeagflclgafbfbfclbhaio) 安装。
2. 点击“获取”，并在浏览器弹窗中确认添加扩展。
3. 在 Edge 地址栏打开 `edge://extensions`，确认 FastDownload 已安装并处于启用状态。

截至 2026-12-28，Edge 加载项商店公开页面显示的版本为 **1.2.1**。日后版本号以商店页面实际显示为准。普通用户应通过商店安装和更新扩展，不要用 Release 中的离线 ZIP 覆盖商店版。Gitee Release 中的扩展 ZIP 用于备用分发；本地解压加载会生成不同扩展 ID，无法使用正式安装器注册给商店版 ID 的 Native Messaging 自动连接。只有了解手动 RPC 兼容模式的高级用户才应尝试离线加载。

## 三、首次打开并连接下载服务

1. 确认 Windows 安装程序已经完成安装。
2. 点击 Edge 工具栏中的 FastDownload 图标，打开扩展弹窗。
3. 1.2.1 会通过本机 Native Messaging 主机检测并尝试连接下载服务。正常连接后即可进入下载界面，不需要手动填写 RPC Secret。
4. 如果弹窗提示服务尚未启动，点击“启动下载服务”。
5. 如果显示已安装但连接异常，可以点击“修复本地服务”；修复完成后按提示重新检测。

如果弹窗提示没有安装下载服务，请回到 [Gitee 1.2.1 发布页](https://gitee.com/zhangsanlis-fourth-operation/FastDownload/releases/tag/v1.2.1) 或 [GitHub 1.2.1 发布页](https://github.com/zhangsanlisijiayibingding-ops/FastDownload/releases/tag/v1.2.1)，确认 Windows 安装程序已成功完成。不要通过下载扩展 ZIP 来替代 Windows 安装程序：扩展本身不包含下载引擎。

## 四、开始下载文件

### 方法 A：在扩展弹窗中粘贴链接

1. 复制一个可直接访问的 HTTP 或 HTTPS 文件下载链接。
2. 点击 Edge 工具栏中的 FastDownload 图标。
3. 将链接粘贴到输入框；支持一次添加多个链接。
4. 点击“添加到 FastDownload”。
5. 在任务列表中查看文件名、大小、进度、下载速度和剩余时间。

### 方法 B：使用网页右键菜单

1. 打开提供文件下载的网页。
2. 在实际下载链接上点击鼠标右键。
3. 选择“使用 FastDownload 下载”。
4. 打开 FastDownload 弹窗，查看新任务。

网页如果只提供需要登录、验证码或浏览器 Cookie 才能访问的文件，独立下载引擎可能无法直接获取。此类情况优先使用弹窗或右键菜单中的浏览器原生下载方式；不要把 Cookie、账户密码或下载链接中的临时签名发送给别人。

## 五、管理下载任务

在 FastDownload 弹窗中可以查看任务状态，并按需要使用：

- **暂停 / 继续**：暂时停止任务，之后继续下载。
- **取消**：停止当前下载任务。
- **清除记录**：清理扩展中的任务记录。清除记录不等于删除已经下载到磁盘的文件。
- **文件完整性校验（可选）**：有可信的 SHA-256 值时，可以在添加任务前填写，用于校验下载文件。

默认下载目录为当前 Windows 用户的 `Downloads` 文件夹。需要更改下载目录或其他参数时，打开扩展设置页查看对应选项。

## 六、可选功能

### 自动接管浏览器下载

该功能默认关闭。启用后，FastDownload 可以尝试接管明确的 HTTP/HTTPS 文件下载：

1. 打开扩展设置。
2. 启用“自动接管浏览器下载”并保存。
3. Edge 请求 `downloads` 可选权限时，只有在你确认允许后才会启用。

接管过程中，浏览器下载会保留备用路径；只有本机 aria2 确认下载完成后才会清理备用任务。若不需要自动接管，保持关闭即可，弹窗粘贴链接和右键菜单仍可正常使用。

### 需要登录或 API Token 的站点

部分网站需要专门授权，普通用户不必为了日常下载配置此功能。高级用户可以查看 [常见问题与故障排查](FAQ-TROUBLESHOOTING.md) 中的站点授权说明。Token 只保存在本机扩展存储，但该存储不是加密保险库；不要将 Token 发到聊天、截图、公开 Issue 或代码仓库。

## 七、更新与卸载

- **更新 Windows 程序**：以后有新版本时，国内用户优先从 [Gitee Releases](https://gitee.com/zhangsanlis-fourth-operation/FastDownload/releases) 下载对应版本的正式安装程序并运行；也可从 [GitHub Releases](https://github.com/zhangsanlisijiayibingding-ops/FastDownload/releases) 下载。1.2.1 不包含 Windows 程序联网自动更新功能。
- **更新 Edge 扩展**：由 Microsoft Edge 加载项商店管理。可以在 `edge://extensions` 检查扩展状态。
- **卸载**：进入 Windows“设置 → 应用 → 已安装的应用”，找到 FastDownload 并卸载。卸载默认保留配置、任务数据和下载文件；如需清理个人数据，请在卸载向导中仔细阅读选项。

## 常见问题

**弹窗显示服务离线怎么办？**

先确认 Windows 安装程序已成功完成，再打开弹窗点击“启动下载服务”或“修复本地服务”。如果仍然离线，查看 [常见问题与故障排查](FAQ-TROUBLESHOOTING.md)。

**是否需要单独安装 aria2 或 PowerShell？**

普通用户不需要。1.2.1 图形安装程序已经包含配套下载引擎，也不要求单独安装 PowerShell 7。

**为什么某些网站下载失败？**

可能是链接过期、服务器限制多线程、需要站点登录授权，或目标文件并非可直接下载的 HTTP/HTTPS 资源。请重新从来源网站获取有效链接；需要浏览器登录态时，使用浏览器原生下载。

**FastDownload 会上传我的下载记录吗？**

FastDownload 是本机运行的下载管理器，不提供云端下载服务，也不使用遥测、广告或跟踪 SDK。扩展不读取或导出浏览器 Cookie。详细边界见 [隐私政策](https://zhangsanlisijiayibingding-ops.github.io/fastdownload-privacy/)。

## 反馈与支持

- 项目仓库：[zhangsanlisijiayibingding-ops/FastDownload](https://github.com/zhangsanlisijiayibingding-ops/FastDownload)
- 问题反馈：[GitHub Issues](https://github.com/zhangsanlisijiayibingding-ops/FastDownload/issues)
- 发布下载（国内优先）：[Gitee Releases](https://gitee.com/zhangsanlis-fourth-operation/FastDownload/releases)；备用：[GitHub Releases](https://github.com/zhangsanlisijiayibingding-ops/FastDownload/releases)

FastDownload 是个人业余维护的免费开源项目，不承诺固定更新周期或即时技术支持。提交公开问题前，请删除 RPC Secret、API Token、Cookie 和下载 URL 中的签名参数等敏感信息。
