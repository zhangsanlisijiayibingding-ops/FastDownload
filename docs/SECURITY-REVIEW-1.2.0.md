# FastDownload 1.2.0 安全审查报告

- 审查日期：2026-12-19
- 范围：图形安装程序、Manager、Native Messaging 主机、扩展自动连接/首次引导、升级/回滚/卸载
- 结论：在明确边界和已知残余风险下可进入隔离验收；正式公开发布前仍建议完成独立代码审计和代码签名（本次未购买证书）。

## 1. 保护对象与信任边界

| 对象 | 信任边界 | 保护措施 |
|---|---|---|
| RPC Secret | 仅本机当前用户与官方扩展 | 文件 ACL 仅当前用户；状态/错误/日志不返回；仅授权 origin 的 `connect` 成功响应返回；仍保存在既有受保护配置与 `chrome.storage.local` |
| 站点 Token / 历史 / 下载 URL | 仅扩展本地存储 | Native Host 不读取、不处理站点 Token/历史/URL；不新增 Cookie/History/Tabs 权限 |
| 用户下载文件 | 用户目录 | 安装/升级/修复/卸载不删除下载目录；隔离下载测试目录仅属测试参数 |
| Native Host 注册与开机启动 | HKCU | 仅写当前用户 Edge NativeMessagingHosts 精确键和 Run 精确值；卸载/回滚按所有权清理 |
| 安装包/引擎二进制 | 本地文件系统 | 安装前备份；aria2 二进制固定 SHA-256 校验；安装器/Setup 未签名风险已记录 |

## 2. Native Messaging 主机安全控制

1. **生产/开发隔离**
   - 生产 `FastDownload.NativeHost.exe` 编译期只接受 `chrome-extension://mfcdlgoeofmeagflclgafbfbfclbhaio/`；清单 `allowed_origins` 仅此一项。
   - 开发用 `FastDownload.NativeHost.Dev.exe` 单独编译，只接受固定开发 ID `mdepjigkckcbbhihcngihnhbdlcfpieo`；开发注册名 `com.fastdownload.bridge.dev`，由 `tools/Register-DevHost.ps1` 单独写入，生产安装包不包含开发主机和开发注册项。
   - 开发主机注册脚本只能写 `.dev` 键，不能覆盖生产 `com.fastdownload.bridge` 键。
2. **调用方校验**：检查第一个参数必须严格等于编译期允许的 origin；仅允许附加 `--parent-window=<数字>`；缺失、错误或额外观测参数直接 stderr 报错并退出，不读取 stdin/Secret。
3. **最小协议面**：只接受 `status`、`connect`、`start`、`repair`；不存在任意命令执行、文件读取、路径参数、URL 参数、shell 调用或 RPC 方法透传。命令外的 JSON 字段被忽略；非法帧长（≤0 或 >64 KiB）、非法 JSON、未知命令均拒绝。响应上限 1 MiB。
4. **回环限制**：RPC 地址由 host 固定为 `http://127.0.0.1:<config-port>/jsonrpc`，端口只取受保护 `aria2.conf` 的 `rpc-listen-port`；HTTP 客户端禁用代理（`Proxy=null`）、禁止自动重定向、设置短超时。扩展端 `nativeConnect` 再次验证 URL 必须为 `http:` 且为回环地址后才保存。
5. **Secret 不泄露**：`status`/`start`/`repair` 与所有错误响应不含 secret；`connect` 仅在认证成功且 origin 合法时返回；host 不写 stdout 除带长度前缀的协议帧外的任何内容，stderr 仅输出通用错误，不含路径/Secret/Token。
6. **配置加固**：`EnsureConfig` 总是将已有配置中的 `rpc-listen-all=true`、`rpc-allow-origin-all=true` 纠正为 `false`，补齐/同步 `rpc-secret`，保留用户其他自定义项；Secret、配置、data、备份、Native Host 清单使用当前用户 ACL。
7. **受管进程边界**：停止/重启只针对 `<install root>\bin\aria2c.exe` 以及由本安装目录配置启动的受管进程；不操作其他 aria2 实例；启动前验证 patched aria2 SHA-256。
8. **卸载数据清理边界**：`remove-data` 只按固定文件名删除本应用生成的 `config\`（`aria2.conf`、模板、`secret.txt`、`proxy.json`）与 `data\`（会话、运行状态、日志、PID）文件，以及应用自有的 `.test-state`、备份目录；不递归删除包含未知文件的 `config\`/`data\`，不删除默认或自定义下载目录及其中的文件。卸载器不会触碰 Edge 用户配置或扩展存储；需要彻底清除浏览器内扩展数据时由用户在 Edge 中移除扩展。
9. **代理策略守护边界**：`proxy-watch` 由安装目录内 Manager 进程承载，使用本安装路径哈希命名互斥量和 PID 文件，只处理本安装目录的受管 aria2；只读 HKCU Internet Settings / `config\proxy.json` 与本地 loopback 代理/核心状态，不写入系统代理或 VPN 配置；只通过已认证回环 `aria2.changeGlobalOption` 切换本引擎代理，不发送外部网络请求、不读取用户下载内容。`proxy.json` 无效时记录 `startup-failed` 并拒绝启动，不会静默走直连。

## 3. 扩展权限与数据边界

| 项目 | 变化 | 审查结论 |
|---|---|---|
| `nativeMessaging` | 新增静态权限 | 自动连接所必需，权限范围仅为本机 Native Host 通信；不增加网站/文件/历史访问 |
| `host_permissions` | 不变（仅本机回环 HTTP） | 未扩大到 `<all_urls>` 或外部网站 |
| `optional_permissions` / `optional_host_permissions` | 不变 | 自动接管、站点授权仍由用户按需授权 |
| `externally_connectable` / `web_accessible_resources` / `content_scripts` | 未添加 | 不暴露扩展内部入口给网页 |
| 遥测/远程脚本 | 未添加 | 延续 1.1.1 无遥测、无远程代码边界 |
| 本地开发授权 | 固定 dev key + 独立 dev host | 生产 host 不读取 dev 配置、不接受 dev origin |
| 旧本地解压扩展路径 | 升级不覆盖 `{app}\extension`；新快照在 `{app}\extension-1.2.0` | 防止已有 1.1.1 解压扩展被静默换包，避免其 ID/存储与新测试扩展混用；开发验证使用独立浏览器 profile，避免两个扩展同时接管下载 |

- `connectNative` 的 `rpcSecret` 只保存在扩展 `chrome.storage.local`，与 1.1.1 手动模式同一存储边界；UI 不回显、日志不打印、错误经过 `redactText`/友好映射。
- 默认连接模式为 `auto`；已有手动设置不会被覆盖为失效状态：host 不可用时自动模式会尝试已保存的本地 Secret，手动模式完全绕过自动探测，兼容备用成立。

## 4. 安装程序与本地组件安全

1. **无管理员权限**：Inno `PrivilegesRequired=lowest`；默认安装到 `%LOCALAPPDATA%\FastDownload`；只写 HKCU。不会注册 Windows 服务、修改防火墙、代理、VPN、系统 PATH 或管理员级计划任务。
2. **最小运行组件**：Setup 内置 aria2（已校验哈希）、Manager、Native Host、既有 PowerShell 兼容脚本/文档/许可证；管理器与 Host 为 .NET Framework 4.8 C#，不动态下载代码。
3. **第三方许可**：保留 MIT、GPL/第三方许可、补丁与对应源码归档；Inno Setup 编译器不随产品分发，Setup 输出按 Inno Setup License 允许分发。
4. **安装输入边界**：Inno 只在 `prepare/finalize/rollback` 传入固定参数；Manager 对 root 进行绝对路径/受保护目录校验，拒绝危险路径作为安装根；用户可控文本不传入 shell；aria2 启动使用固定可执行路径和参数数组，不经过 cmd/pwsh。
5. **安装中断/失败**：`prepare` 先生成完整快照并安全停止旧引擎；`finalize` 失败幂等回滚文件/注册/旧任务并尝试恢复旧引擎；`DeinitializeSetup` 对 fail/cancel 后未 finalize 的退出再兜底回滚。回滚代码与测试结果见 `docs/ROLLBACK-1.2.0.md`、`docs/TEST-REPORT-1.2.0.md`。
6. **未签名风险**：Setup、Manager、Native Host 与内置 `aria2c.exe` 均未签名；不伪造签名、不要求禁用 SmartScreen/Defender；README/安装页提示用户校验 SHA-256 并遵循组织策略。

## 5. 未继承/未采用的高风险模式

- 未使用第三方 GitHub 加速代理、网盘或未知下载站。
- 未内嵌 Electron/Go/Rust 大运行时，未采用自动更新器（减少远程代码/供应链面）。
- 未让扩展直接调用任意本地 CLI；未将 RPC 监听从 127.0.0.1 改为 `0.0.0.0`；未关闭 `rpc-secret`。
- 未在没有用户确认/授权的情况下修改公共 GitHub/Gitee 仓库、Edge 商店或本机默认 FastDownload 安装。

## 6. 残余风险与发布前建议

| 风险 | 影响 | 缓解/建议 |
|---|---|---|
| 二进制/安装器未签名 | SmartScreen 提示、供应链信任不足 | 正式发布前由合法证书签名；在此之前公布并核对 SHA-256、发布源码与可复现构建说明 |
| 同用户恶意进程可读取 Secret/扩展存储 | 本机同权限边界内无法彻底防止 | 依赖 Windows 用户隔离与磁盘保护；不把 Secret 暴露到日志/UI/网页是所有本机应用的共同边界 |
| Edge 企业策略阻止 Native Host | 自动连接不可用 | 扩展显示未安装/未连接指引；保留手动连接备用，不绕过策略 |
| 旧 Edge 商店扩展仍为 1.1.1 | 商店用户暂时无法自动连接 | 商店更新需单独发布授权；1.2.0 引擎/自动 host 不改变旧扩展手动连接路径 |
| 未取得干净 Windows VM/沙盒 | 无法证明绝对干净系统 | 在测试报告中明确限制；正式发布前在干净 Windows 10 1903+ / Windows 11 普通用户环境补测 |
| 安装器非管理员但可写用户目录 | 安装目录/备份含 Secret，依赖 ACL | 安装/备份目录 ACL 仅当前用户；同用户篡改安装目录属于本机账户已失陷场景，建议正式版加签名与安装目录完整性校验 |
| 回滚备份保留在 `%LOCALAPPDATA%\FastDownload-SetupBackups` | 占用少量空间且含配置副本 | 目录 ACL 保护；安装成功且验证后可手动清理；卸载“同时删除数据”路径会清理隔离备份 |
