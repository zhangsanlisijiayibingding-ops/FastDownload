# FastDownload 1.2.1 技术调研与修复复核

- 调研/复核日期：2026-12-19
- 范围：安装器升级/修复时保留用户开机启动偏好；扩展弹窗自动同步后台自动接管验证状态
- 结论：1.2.1 只做最小修复，不新增功能、权限或轮询；安装器依赖 `UsePreviousTasks=yes` 恢复上次任务选择，移除 `checkedonce`，并在本机组件中跳过对相同启动项的重复写入；弹窗通过 `chrome.storage.onChanged` 事件调用现有 `updateVerificationState()` 刷新标签，不增加定时器或网络请求。

> 说明：本报告记录 2026-12-19 核验的官方文档、源码、Issues/PR 与版本信息。下面项目的许可证仅用于比较机制，未复制任何代码；`vcmi`、`uBlock` 等 GPL 项目只阅读公开源码，不引入本项目。

## 1. 缺陷一：安装器启动项偏好

### 1.1 Inno Setup 官方文档与源码核验

核验版本：`jrsoftware/issrc` 标签 `is-6_7_4`（Release 发布于 `2026-10-28T19:24:58Z`，annotated tag 对象 `bd24eaa852bc9f73f45aee2daa815e8baf89d745`；GitHub 搜索返回源码提交 `dc47b555e51186bc4652ca88bbba6dfc04435b43`）。许可证：Inno Setup License。

- **`[Tasks]` 的 `checkedonce`**（官方文档 <https://jrsoftware.org/inno-setup/documentation/topic_taskssection.htm>）：原文为 “Instructs Setup that this task should be unchecked initially when Setup finds a previous version of the same application is already installed.”，并注明若 `UsePreviousTasks` 为 `no`，该标记实际上失效。
- **`[Setup]` 的 `UsePreviousTasks`**（<https://jrsoftware.org/inno-setup/documentation/topic_setup_useprevioustasks.htm>）：默认值为 `yes`；安装启动时会在注册表查找同一应用的先前安装，并把上次任务选择作为向导默认值。
- **命令行参数 `/TASKS` 与 `/MERGETASKS`**（<https://jrsoftware.org/inno-setup/documentation/topic_setupcmdline.htm>）：`/TASKS` 只选中列出的任务并取消其余任务；`/MERGETASKS` 在默认/上次任务基础上合并，且文档说明 `UsePreviousTasks=yes` 时会在恢复上次任务之后应用命令行选择。
- **Inno Setup 6.7.4 源码** `Projects/Src/Setup.WizardForm.pas`（blob 历史最后提交 `5101314a9b9c4cf4e23ee013100ba73788c0dbab`，2026-10-11；文件：<https://github.com/jrsoftware/issrc/blob/is-6_7_4/Projects/Src/Setup.WizardForm.pas>）：
  - 第 1370–1375 行：仅当 `UsePreviousTasks` 为真时读取 `Inno Setup: Selected Tasks` 与 `Inno Setup: Deselected Tasks`。
  - 第 1510–1519 行：恢复上次选择时，若任务名在 `PrevSelectedTasks` 中，第 1516 行执行 `TasksList.Checked[I] := not(toCheckedOnce in TaskEntry.Options)`。也就是说，**上次已勾选的任务只要带 `checkedonce`，升级时就会被强制设为未勾选**；随后第 1523–1530 行才应用命令行任务覆盖。
  - 这与本机 1.2.0 隔离测试观察一致：全新安装 `/TASKS=startup` 后，不带 `/TASKS` 重跑安装器时启动项被取消（`startup=true → false`），因为任务行含 `Flags: checkedonce`。

### 1.2 同类成熟项目比较

| 项目 | 核验版本/提交（2026-12-19） | 许可证 | 启动项/任务相关做法 | 结论与对本项目的启示 |
|---|---|---|---|---|
| **Devolutions/UniGetUI** | 最新 Release `v2027.1.0`（2026-12-09）；`UniGetUI.iss` 提交 `b55825d4189c068ba10526d3846c30872715fa83`（2026-12-10）；约 27.9k stars，活跃 | MIT | `UsePreviousTasks=yes`；在 `[Code]` 中读取 `StartupApproved\Run` 与自定义 `AutostartState`，区分用户删除/关闭启动项与写入失败；静默更新不重写用户已关闭/删除的启动项 | 与“升级不能擅自翻转启动偏好”最直接相关；说明仅依赖安装器任务勾选还不够，安装器后续对 Run 键的重复写入同样可能破坏偏好或触发安全软件。1.2.1 增加“值相同则不写注册表”的幂等保护 |
| **Bill-Stewart/SyncthingWindowsSetup** | 最新 Release `v2.1.1`（2026-10-15）；`Syncthing.iss` 提交 `abeaed9768de4332452b99916df2a9b95d95864c`（2026-10-15）；约 4.8k stars，活跃 | MPL-2.0 | `Syncthing.iss` 第 65 行 `UsePreviousTasks=yes`；第 187–194 行 `startatlogon` / `startatlogon\acpoweronly` 任务只使用 `checkablealone`、`dontinheritcheck unchecked`，启动任务本身**不写 `checkedonce`** | 长期维护的启动项安装器选择依赖任务持久化而非升级时强制取消，和本项目修复方向一致 |
| **mentebinaria/retoolkit** | 最新 Release `2026.04`（2026-05-16）；`src/installer/retoolkit.iss` 提交 `3b9ddb80cb5d6aee0900cc71d12eba67d65918bd`（2026-08-20）；约 5.3k stars，活跃 | Apache-2.0 | `[Tasks]` 的 `cmddesktop`、`msstorepython`、`wub` 不带 `checkedonce`，依赖 Inno 默认的 `UsePreviousTasks` 行为 | 符合“让 Inno 恢复上次任务选择”的常规用法；没有引入自定义任务重置逻辑 |
| **vcmi/vcmi** | 最新 Release `1.7.5`（2026-08-15）；`CI/wininstaller/installer.iss` 提交 `d1508f58a895cd2553fb731bd5616e02e0d8f8a8`（2026-12-06）；约 6.1k stars，活跃 | GPL-2.0（只读参考，不复制代码） | `[Tasks]` 的桌面/开始菜单任务默认选中，文件关联/组件使用 `unchecked`，不把可选任务标记为 `checkedonce` | 可选任务用 `unchecked` 明确默认值，避免升级时因 `checkedonce` 产生与“用户上次选择”冲突 |

### 1.3 Issues / PR 核验与未解决项

- **UniGetUI PR #4982** “Preserve autostart choice across installer updates”：<https://github.com/Devolutions/UniGetUI/pull/4982>，状态 `closed`、`merged=true`，合并于 `2026-06-22T20:55:27Z`，合并提交 `8100aa1d6d923f0eb93bc12ee518d35627d998cb`。改动为在 `PrepareToInstall` 中保存用户是否已通过启动项开关禁用，并在后续写入中抑制重新开启。关联 Issue **#5024** “[BUG] No way to disable UniGetUI autostart”：<https://github.com/Devolutions/UniGetUI/issues/5024>，状态 `closed`、`state_reason=completed`，2026-07-08 关闭。
- **UniGetUI PR #5993** “Remember a user's startup choice across updates”：<https://github.com/Devolutions/UniGetUI/pull/5993>，状态 `closed`、`merged=true`，合并于 `2026-12-10T20:56:30Z`，合并提交 `b55825d4189c068ba10526d3846c30872715fa83`（也是当前 `UniGetUI.iss` 的最新提交，2026-12-10）。PR 说明修复 #5926：此前每次安装器运行都会重写 `HKCU\...\Run\WingetUI`，导致已删除或已关闭的启动项在更新后恢复，且覆盖 Windows 的 12 字节 `StartupApproved` 值；新方案用每用户 `AutostartState`（`registered` / `removed` / `failed`）区分“用户删除”和“写入失败”。**已知限制（PR 中明确）**：升级前已删除、但当时尚未记录状态的 per-machine 安装，Active Setup 可能在版本变化时再添加一次，此后才会记住。
- **SyncthingWindowsSetup Issue #31**：<https://github.com/Bill-Stewart/SyncthingWindowsSetup/issues/31>，状态 `closed`、`state_reason=not_planned`，2024-06-05 关闭；内容为电池供电时未自动启动的排查，和 Inno 任务持久化无关，不构成本次修复依据。
- **Inno Setup 上游 Issues/PR 检索**：通过 GitHub Search API 对 `repo:jrsoftware/issrc` 检索 `UsePreviousTasks`、`checkedonce`、`"previous tasks"`、`tasks upgrade`，结果均为 0 条；因此没有可引用的上游未解决 Issue/PR。结论完全依据 6.7.4 官方文档与源码行本身，不把搜索无结果误写成“上游没有问题”。

### 1.4 修复设计

1. **`installer/FastDownload.iss`**：
   - `[Setup]` 显式保留 `UsePreviousTasks=yes`（与 Inno 默认一致，但明确声明升级/修复时恢复上次任务选择）。
   - `[Tasks]` 的 `startup` 任务继续作为首次安装默认选中项，但移除 `Flags: checkedonce`。
   - 结果：全新安装默认勾选；升级/修复不带 `/TASKS` 时，上次选中的 `startup` 保持选中，上次取消的保持未选中；`/TASKS=startup` 与 `/TASKS=!startup` 仍可显式覆盖。静默安装与交互式安装使用同一 Inno 任务恢复逻辑。
2. **`native/FastDownload.Core.cs` 的 `RegisterStartup`**：
   - 真实注册表路径：启用且 `HKCU\...\Run\FastDownload` 已等于目标命令时直接返回；禁用且值本就不存在时直接返回；只有值需要变化时才写/删。
   - 作用：修复/升级不再无谓重写相同的 Run 值，避免第三方启动项防护（如本机联想电脑管家）把一次冗余写入当成“被重新添加”而拦截，也避免影响其他启动项状态。
   - 隔离测试路径 `.test-state/startup.json` 同步记录 `writes` 计数，便于验证相同值不会产生额外写入；不改变生产 manifest 字段。
3. **不引入**：不新增任务、不修改卸载清项范围、不更改 `StartupApproved`、不读取或写入其他软件启动项，也不引入外部计划任务。

### 1.5 真实升级验收补充发现：RestartManager 与自定义关闭流程

- 首次在真实 1.2.0 安装上运行 1.2.1 Release 候选时，安装器在 Inno 的 `CloseApplications=yes` 阶段尝试通过 Windows RestartManager 关闭占用待替换文件的程序；正在运行的 `FastDownload.Manager.exe proxy-watch` 与 `aria2c.exe` 无法响应 RestartManager 的关闭请求，静默模式下安装器按默认 Abort 退出（exit 5），随后 `DeinitializeSetup` 调用 `Manager rollback` 成功恢复 1.2.0。
- 官方文档 `[Setup]: CloseApplications`（<https://jrsoftware.org/inno-setup/documentation/topic_setup_closeapplications.htm>，2026-12-19 访问）明确：`yes`/`force` 时，交互式安装会暂停并询问，静默安装会“always close and restart such applications”；底层使用 Windows Restart Manager，`force` 则强制关闭。它并不了解 FastDownload 自己的受管引擎、会话保存与代理守护生命周期。
- 因此 1.2.1 设置 `CloseApplications=no`（保持 `RestartApplications=no`），完全交由现有 `PrepareToInstall` 调用 `FastDownload.Manager.exe prepare`：`PrepareForInstall` 的 `StopManagedEngine()` 先停止 proxy-watch、调用 `aria2.saveSession` 并 `aria2.shutdown`，必要时仅终止本安装目录内的全部 `aria2c.exe`，再快照、替换文件；失败时用 `rollback` 恢复。此调整避免 RestartManager 在自定义准备逻辑之外强行中止升级，同时不扩大对非本安装目录进程的操作范围。

## 2. 缺陷二：弹窗验证标签不实时刷新

### 2.1 官方 API 文档

- Chrome Extensions Storage API（`chrome.storage.onChanged`）：<https://developer.chrome.com/docs/extensions/reference/api/storage>（2026-12-19 经 Context7 `/websites/developer_chrome_extensions_reference_api` 查询到同页内容）。`onChanged` 在一个或多个存储项变化时触发，回调参数为 `(changes, areaName)`；`changes` 以被修改的键为属性，包含 `oldValue` / `newValue`；官方示例按 `areaName` 与键名过滤后更新界面/状态。
- MDN `storage.StorageArea.onChanged`：<https://developer.mozilla.org/en-US/docs/Mozilla/Add-ons/WebExtensions/API/storage/StorageArea/onChanged>（2026-12-19 访问 HTTP 200，页面标题 `storage.StorageArea.onChanged - Mozilla | MDN`）。

### 2.2 成熟扩展的实现模式

| 项目 | 核验版本/提交（2026-12-19） | 许可证 | 事件监听做法 | 说明 |
|---|---|---|---|---|
| **openstyles/stylus** | `src/js/prefs.js` 提交 `3eee16e821238b7d16efd7d53aa3676e6a1c4cc1`（2026-11-21）；约 7.1k stars，活跃 | GPL-3.0（只读参考） | `chrome.storage.sync.onChanged || chrome.storage.onChanged` 监听器（约 314–319 行），按 `area` 与 `STORAGE_KEY` 过滤，更新内存设置并通知订阅者 | 用存储变更事件驱动跨上下文同步，不通过定时拉取；与本项目 `area === 'local'` + 单键过滤一致 |
| **Smile4ever/Neat-URL** | `log.js` 提交 `5c76ac8028177ddd7a211191c09c536c165ee494`（2026-10-24）；约 673 stars | GitHub 未识别 SPDX（`NOASSERTION`，只读参考，不复制代码） | `browser.storage.onChanged.addListener((changes, area) => ...)`（约 123–128 行），仅当 `area` 与 `LOG_KEY`/`LOG_SINCE_KEY` 匹配时取 `newValue` 并重新渲染 | 日志页面本身只注册一次 `load()`，随后由变更事件增量刷新；说明“初始化读取 + onChanged 刷新”是常见且低成本的 UI 同步模式 |

### 2.3 修复设计

- 现状：`extension/popup.js` 的 `init()` 已注册 `chrome.storage.onChanged`，但只在 `lastAutoIntercept` 变化时调用 `updateAutoNotice()`，没有调用 `updateVerificationState()`；弹窗初始化时只调用一次 `updateVerificationState()`。因此后台 Service Worker 在弹窗保持打开期间把 `lastAutoIntercept.verified` 写为 `true` 后，`#verificationState` 仍保持隐藏/旧文本；关闭重开才恢复。
- 修复：在同一个 `storage.onChanged` 回调中增加：
  - 条件：`area === 'local' && changes?.lastAutoIntercept`
  - 动作：`updateVerificationState().catch(() => {})`
  - 保留原有 `updateAutoNotice()` 调用与历史刷新分支。
- 行为：`updateVerificationState()` 只读取一次 `chrome.storage.local.get('lastAutoIntercept')` 并更新 DOM 文本/`hidden` 类；**不增加 `setInterval`、不新增定时器、不调用任何 RPC/HTTP、不发送 runtime 消息、不增加权限或网络请求**。事件是浏览器在本地存储写入时触发，弹窗打开期间即使后台 Service Worker 休眠后由下载事件唤醒写入，也能即时刷新。
- 已有 `updateAutoNotice()` 同样由 `lastAutoIntercept`/`lastAction` 驱动；本次只补齐验证状态这一条缺失路径，不改后台自动接管/校验逻辑。

## 3. 回归与验收关注点

1. **安装器隔离生命周期（TestBuild）**：
   - 全新安装不带 `/TASKS` 默认启动项开启；
   - 全新 `/TASKS=!startup` 后，不带 `/TASKS` 升级保持关闭；
   - 全新 `/TASKS=startup`（或缺省开启）后，不带 `/TASKS` 升级/修复保持开启；检查 `.test-state/startup.json` 的 `writes` 不因相同值重复增加；
   - 显式 `/TASKS=startup` / `/TASKS=!startup` 仍能覆盖并持久化；
   - 真实 `HKCU\Run`、`LenovoDisabled`、`StartupApproved\Run` 与生产安装/进程在 TestBuild 测试前后不变。
2. **弹窗实时同步（真实 Edge/CDP）**：
   - 打开扩展弹窗页面，初始无验证标签；
   - 在不重开/不刷新页面的前提下写入 `lastAutoIntercept`（先无 `verified`，再 `verified=true`，再测试其他状态），断言 `#verificationState` 即时显示“已验证”等对应文本；
   - 对比修复前后：修复前保持 hidden/旧文本，修复后无需刷新；
   - 记录 `setInterval`/轮询无新增、无测试发送 runtime 消息、无额外网络监听。
3. **既有回归**：运行 1.2.0 已验证的 Node 单元测试集合与安装器基本能力测试，确认无新权限、无核心下载/校验逻辑改动。

## 4. 来源清单（访问日期均为 2026-12-19）

- Inno Setup `[Tasks]`：<https://jrsoftware.org/inno-setup/documentation/topic_taskssection.htm>
- Inno Setup `UsePreviousTasks`：<https://jrsoftware.org/inno-setup/documentation/topic_setup_useprevioustasks.htm>
- Inno Setup 命令行参数：<https://jrsoftware.org/inno-setup/documentation/topic_setupcmdline.htm>
- Inno Setup `CloseApplications`：<https://jrsoftware.org/inno-setup/documentation/topic_setup_closeapplications.htm>
- Inno Setup 6.7.4 Release：<https://github.com/jrsoftware/issrc/releases/tag/is-6_7_4>
- Inno Setup 源码 `Setup.WizardForm.pas`：<https://github.com/jrsoftware/issrc/blob/is-6_7_4/Projects/Src/Setup.WizardForm.pas>
- UniGetUI：<https://github.com/Devolutions/UniGetUI>、<https://github.com/Devolutions/UniGetUI/releases/tag/v2027.1.0>、<https://github.com/Devolutions/UniGetUI/blob/b55825d4189c068ba10526d3846c30872715fa83/UniGetUI.iss>
- UniGetUI PR #4982：<https://github.com/Devolutions/UniGetUI/pull/4982>；Issue #5024：<https://github.com/Devolutions/UniGetUI/issues/5024>
- UniGetUI PR #5993：<https://github.com/Devolutions/UniGetUI/pull/5993>
- SyncthingWindowsSetup：<https://github.com/Bill-Stewart/SyncthingWindowsSetup>、<https://github.com/Bill-Stewart/SyncthingWindowsSetup/releases/tag/v2.1.1>、<https://github.com/Bill-Stewart/SyncthingWindowsSetup/blob/abeaed9768de4332452b99916df2a9b95d95864c/Syncthing.iss>、Issue #31：<https://github.com/Bill-Stewart/SyncthingWindowsSetup/issues/31>
- retoolkit：<https://github.com/mentebinaria/retoolkit>、<https://github.com/mentebinaria/retoolkit/releases/tag/2026.04>、<https://github.com/mentebinaria/retoolkit/blob/3b9ddb80cb5d6aee0900cc71d12eba67d65918bd/src/installer/retoolkit.iss>
- vcmi：<https://github.com/vcmi/vcmi>、<https://github.com/vcmi/vcmi/releases/tag/1.7.5>、<https://github.com/vcmi/vcmi/blob/d1508f58a895cd2553fb731bd5616e02e0d8f8a8/CI/wininstaller/installer.iss>
- Chrome Storage API：<https://developer.chrome.com/docs/extensions/reference/api/storage>
- MDN `storage.StorageArea.onChanged`：<https://developer.mozilla.org/en-US/docs/Mozilla/Add-ons/WebExtensions/API/storage/StorageArea/onChanged>
- Stylus：<https://github.com/openstyles/stylus>、<https://github.com/openstyles/stylus/blob/3eee16e821238b7d16efd7d53aa3676e6a1c4cc1/src/js/prefs.js>
- Neat-URL：<https://github.com/Smile4ever/Neat-URL>、<https://github.com/Smile4ever/Neat-URL/blob/5c76ac8028177ddd7a211191c09c536c165ee494/log.js>
