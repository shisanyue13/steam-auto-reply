# 开发者交接说明

本文件面向继续维护、测试或二次开发的开发者/agent。面向最终用户的说明在 `README.md`。

## 状态快照

- 版本：工具包/注入器/核心脚本均为 `1.4.8`（1.4.8 同时监听多个已打开聊天标签页（含后台标签页）和多个独立聊天窗口，并支持跨窗口配置同步；1.4.7 增加对话对象卡片折叠；1.4.6 用独立 Worker 计时器修复隐藏/后台聊天窗口下页面短计时器被节流导致的发送队列积压；1.4.5 将规则匹配改为所有命中的启用规则分别触发，并让持续发送区域可折叠；1.4.4 增加规则命名/折叠、持续发送选择器、切换聊天标签页后的后台持续发送、后台切换失败检测、限流冷却后自动继续；1.4.3 将表情/贴纸选择器改为自动扫描 Steam 表情包面板并缓存结果；1.4.2 将持续发送最低间隔改为 0.3 秒并增加高频调度；1.4.1 为 1 秒；1.4.0 的核心功能是持续发送，注入器和自动启动辅助新增 Steam 调试标记的全自动配置/清理）
- 运行环境：Windows + Steam 桌面客户端；客户端注入器需要 Node.js 22+（只用内置 `fetch` / `WebSocket`）；自动启动功能依赖 Windows Script Host（`wscript.exe`）；在无法直接写 Steam 目录的账户下，开启自动启动会通过 Windows PowerShell 请求 UAC 提权
- 无第三方 npm 依赖，无构建步骤；自动化回归测试位于 `tests/rate-limit.test.mjs`（无头浏览器 + 本地 mock，不连接 Steam）和 `tests/auto-start.test.mjs`（仅 Windows，临时目录，不修改真实启动文件夹）
- 第 12–15 节记录各版本当时的状态；其中关于自动回复“只监听当前激活标签页”、持续发送“仅当前聊天 / 限流后停止 / 单把锁”和规则“只使用第一条命中”的描述已被 1.4.4 / 1.4.5 / 1.4.8 改变，当前实现以第 16、17、18、19、20 节为准
- 已在真实 Steam 客户端环境验证：
  - 1.0.0 基线：CEF 注入流程（含 `-cef-enable-debugging` 启动）、Shadow DOM 面板、当前聊天识别/规则、配置持久化、真实聊天记录解析、表情/贴纸选择器扫描
  - 1.1.1 排查期间的真实 CEF：`isSecureContext=true`、`navigator.locks` 可用，聊天窗口实际拿到了 `steam-auto-reply:replier:name:...` 锁
  - 1.1.1 排查期间（核心 1.1.0）：当前配置的「任意消息 → 贴纸」规则被 2 条入站消息各触发一次，核心日志各只有 1 条 `match` 和 1 条 `ok`，但 Steam 的 `ChatStore.m_rgChatMessages` 中每次触发都出现 2 个不同的 local echo（`UniqueKey` 不同、`unOrdinal` 不同、localEcho 均为 true）。安全测试（把 `chatView.SendChatMessage` 临时替换为计数器，不真正发送）确认：程序化点击发送按钮一次会调用 `SendChatMessage` 两次，一次来自按钮 `onClick`，一次来自 form `onSubmit`；给点击加捕获阶段 `preventDefault` 后只调用一次，发送时用模拟 Enter 也只调用一次。测试未产生任何 `messagesAdded` 或日志。
  - 1.2.0 排查期间的真实 ChatStore（窗口内仍加载 1.1.1）：在持续刷屏期间加载到窗口的 99 条自动发送贴纸中，42 条服务器确认成功，57 条 `eErrorSending=4` 且 `BHasServerAcknowledged()=false`；失败本地回显在 DOM 中为 `.msg.ChatMessageErrorSending.isCurrentUser`，错误文本位于 `.ChatMessageErrorSendingAlert`。当时核心日志仍记录 `ok`，没有停止发送；随后通过页面 API 将总开关临时关闭以止损。
  - 1.2.0 已在真实 Steam 客户端注入加载（2026-12-21 23:47）：注入器 v1.2.0 把核心注入聊天窗口；页面 API 与面板均显示 `1.2.0`，原有监听对象、规则、`cooldownMs=1000` 和总开关最终状态保留，旧配置自动补上 `mergeBursts: true`；升级前窗口里的 57 条 `.ChatMessageErrorSending` DOM 节点在重启 Steam 后变为 0，聊天窗口中的旧失败本地回显不再出现。页面 UI 的「连发保护」复选框已勾选，`getSendGateState().blocked=false`，Web Locks 已持有 `name:...` 锁。检查窗口内没有新的入站消息，因此没有在真实聊天中观察到新的限流退避/自动恢复过程。
- 1.1.0 用本地 Chromium（Edge 159）mock 页面验证：
  - 「任意消息」规则匹配文本/图片/表情/贴纸，历史消息和自己消息不触发
  - 同一个 MutationObserver 批次中出现两个内容相同的 `.msg` 节点时只回复一次
  - 两个窗口打开同一个聊天时只有一个窗口回复；另一个窗口显示「由另一个窗口负责」
  - 负责窗口关闭/停用后另一个窗口能接管
- 1.2.0 用 `tests/rate-limit.test.mjs` 在本地 Chromium mock 中验证：
  - 连发保护默认开启，3 条快速命中只发送 1 条回复；关闭后逐条发送
  - 旧的历史失败回显不会被误判为新失败
  - 发送失败会清空剩余队列、进入退避，退避结束后自动恢复
  - 已有消息的错误状态变化与新消息同批出现时仍能识别
  - mock 中模拟 Steam 的按钮 `onClick` + 表单 `onSubmit` 双路径；关闭连发保护时 3 条命中消息实际只发出 3 条回复（不是 6 条），回归验证 1.1.1 的防双提交修复
  - 1.2.0 时 18/18 项检查通过；1.4.0 扩展为 26/26，1.4.3 扩展为 30/30，1.4.4 扩展为 40/40，1.4.5 扩展为 44/44，1.4.6 扩展为 45/45，1.4.7 扩展为 47/47，1.4.8 扩展为 55/55（数量会随测试扩展变化）；新增持续发送场景见第 12 节，表情包自动扫描场景见第 15 节，后台持续发送与限流自动恢复见第 16 节，多规则同时触发见第 17 节，后台计时器节流修复见第 18 节，对话对象折叠见第 19 节，多聊天自动回复与跨窗口配置同步见第 20 节
- 1.3.0 用 `tests/auto-start.test.mjs` 在本地 Windows 环境验证（当时 3/3 项；1.4.0 扩展为 4/4）：
  - 启动控制台菜单可以开启/关闭自动启动、写/删启动项，并在关闭后显示手动启动路径与 Steam 调试提示
  - 启动项 VBS 使用 UTF-16 LE BOM，包含 `--auto-start`、端口参数和隐藏窗口启动调用
  - 后台监听能等待未使用的端口、通过 PID 锁拒绝第二个实例，在设置关闭后退出
  - 通过真实 `wscript.exe` 执行生成的启动项，能够启动隐藏的 Node 后台监听进程；测试使用临时启动目录和端口 65534
  - 1.4.0 新增验证调试标记的创建/移除和预先存在标记的保留；真正 UAC 弹窗路径未自动触发
- 1.4.0 真实客户端验证（2026-12-22）：
  - 本机 Steam 普通启动配置：HKCU Run 为 `"C:\Program Files (x86)\Steam\steam.exe" -silent`，桌面/开始菜单快捷方式没有 `-cef-enable-debugging`。1.4.0 在用户明确选择后，已由启动控制台创建 Steam 目录的 `.cef-enable-remote-debugging`、开启自动启动并写入 Windows 启动项；真实标记和启动项/设置当前均已存在。
  - 用**正常方式**启动 Steam（确认 steam.exe 命令行没有 `-cef-enable-debugging`）后，`http://127.0.0.1:8080/json/version` 可达；隐藏 watcher 自动注入聊天窗口，页面 API 显示 `version=1.4.0`，已有监听对象、规则和自动回复总开关保留，`repeatSend` 自动补为 `{kind:"text", value:"", intervalMs:60000}`；Shadow DOM 中可见持续发送的类型/内容/间隔控件和「开始持续发送」按钮。
  - 实际执行过真实启动控制台关闭/开启循环：关闭时移除了本工具创建的标记、Windows 启动项，并让 watcher 退出；再次开启时重新创建标记、启动项并启动 watcher。当前自动启动为开启状态。
  - 没有向真实好友发送测试消息，也没有为了测试在真实聊天里故意触发 Steam 限流。
- 1.4.1 真实客户端验证（2026-12-22）：
  - 将最低持续发送间隔改为 1 秒后，更新了核心与注入器版本（1.4.1），重新启动 watcher 并重载聊天窗口；页面 API 返回 `version=1.4.1`，`repeatSend` 输入框的 `min=1`，默认间隔仍为 60 秒，持续发送保持未启动。
  - 现有自动启动、调试标记和启动项仍存在，watcher 进程使用 1.4.1 注入器。未在真实好友聊天中验证 1 秒间隔的持续发送（避免真实刷屏/限流）；实际界面的 1 秒最小值与单元测试已验证。
- 1.4.2 真实客户端验证（2026-12-22）：
  - 更新核心与注入器到 1.4.2 后，重启 watcher 并重载聊天窗口；页面 API 返回 `version=1.4.2`，间隔输入框 `min=0.3`、`step=0.1`。按用户要求，当前监听对象的 `repeatSend.intervalMs` 设为 300ms；持续发送未启动。
  - 0.3 秒间隔未在真实好友聊天中实际发送；mock 已覆盖归一化、到期发送、手动停止、限流停止和冷却后不自动恢复。
- 1.4.3 真实客户端验证（2026-12-22）：
  - 重启 watcher 并重新加载聊天窗口后，页面 API 返回 `version=1.4.3`。本次验证期间聊天窗口多次重新打开；最终由 watcher 注入的正常聊天窗口（`_uid0`）版本为 1.4.3。
  - 贴纸选择器显示 19 个贴纸，而当前聊天记录 DOM 只渲染了 1 个贴纸，确认扫描读取到了聊天记录之外的面板项目。强制「重新扫描」时观察到工具点击表情包按钮并切换到「表情」分类；聊天窗口处于后台/隐藏状态时，Chromium 计时器节流会让扫描等待明显变慢（本次环境的后台 200ms 计时器约 1 秒才触发），扫描最终仍完成。
  - 注意：`Page.reload` 用在此版本的 Steam 聊天窗口上可能使窗口变成空白页，且之后无法再注入；验证时应先关闭聊天窗口并从好友列表重新打开，而不是重载页面。详见第 15 节。
- 1.4.4 / 1.4.5 真实客户端状态（2026-12-22）：
  - 1.4.4 watcher 重启后，真实聊天窗口已被用户重新打开并加载 1.4.4；1.4.5 开发期间确认该窗口仍是 1.4.4，随后把后台 watcher 再次重启为读取 1.4.5 注入器。当前已打开的聊天窗口仍需关闭并从好友列表重新打开（不要按 F5）才会载入 1.4.5。
  - 1.4.5 没有在真实聊天中发送测试消息、没有在真实环境启用两条规则同时触发，也没有在真实多标签页窗口中启动持续发送；这些行为由无头 fixture 覆盖。现有用户配置和历史日志未由本次修改改写。
- 1.4.6 诊断与升级（2026-12-22）：
  - 用户报告“有时不能回复”后，只读检查当时运行 1.4.5 的聊天窗口：窗口在后台时 `document.visibilityState=hidden`，页面 50ms 计时器实测约 1 秒，Worker 计时器约 54ms；日志连续出现「发送队列已满（30 条）」警告并长时间没有回复，恢复可见后队列发送恢复。期间也观察到一次 Steam 限流暂停（约 60 秒）和活动中的持续发送任务。
  - 已将自动回复发送等待和连发静默等待改为专用 Worker 计时器并重启后台 watcher（1.4.6 注入器）。当前聊天窗口在升级后仍需关闭并从好友列表重新打开（不要按 F5）才会载入 1.4.6；重开会清空页面内的持续发送运行时状态。没有主动向真实好友发送测试消息。
- 1.4.7 对话对象折叠（2026-12-22）：
  - 已重启后台 watcher 读取 1.4.7 注入器；检查时没有已打开的聊天窗口，打开或重新打开聊天窗口后会自动注入 1.4.7。未改写用户配置。
  - 对话对象折叠/展开交互已由无头回归 Scenario E 覆盖；由于当时没有真实聊天窗口，未进行真实 UI 点击验证。折叠只改变显示，不影响正在运行的自动回复/持续发送状态。
- 1.4.8 多聊天同时监听与跨窗口配置同步（2026-12-23）：
  - 用户确认“多个对话框”包括同一窗口内的多个聊天标签页（含后台标签页）和多个独立聊天窗口；已按两种范围实现，并新增双标签和双页面无头回归。
  - 后台 watcher 已重启为读取 1.4.8 注入器；当前已打开的主聊天窗口仍加载 1.4.7，且只有 1 个标签页，另有一个同好友 overlay（仍跳过）。需要关闭并从好友列表重新打开所有聊天窗口（不要按 F5）才会载入 1.4.8；重开会清空各窗口内的持续发送运行时状态。
  - 真实 Steam CEF 只读探测确认多个 `steamloopback.host` 页面共享同一份 `localStorage` 配置，测试键的 `storage` 事件能跨页面传递；没有在真实多标签或两个主聊天窗口中构造入站消息做端到端验证。
- 尚未完成端到端验证：
  - 真实 Windows 注销/重新登录时由「启动」文件夹 VBS 自动启动 watcher（当前已在真实启动文件夹启用自动启动并验证了正常启动 Steam + 手动启动的 watcher；实际注销登录未执行）
  - 通过管理员权限 UAC 创建/移除 Steam 调试标记（当前用户对 Steam 目录有直接写权限，真实 UAC 弹窗路径未触发；自动化测试只覆盖直接写入/移除）
  - 1.4.0/1.4.1 及后续版本持续发送在真实 Steam 中的端到端验证（本轮只验证 UI、mock 调度、限流暂停与自动继续；不能为了测试在真实好友聊天里刷屏；1.4.4 的后台发送和自动恢复也只由 mock 覆盖）
  - 1.4.6 后台/隐藏窗口下真实自动回复的完整端到端验证（本轮实测了真实页面的计时器节流差异，并用无头 fixture 注入页面计时器节流模拟发送链路；未构造真实入站消息）
  - 1.4.8 真实 Steam 多聊天标签页（含后台）和多个独立聊天窗口的自动回复/配置同步端到端验证（已用双标签页 fixture 和两个独立无头页面覆盖，但当前真实会话只有一个标签页和一个同好友 overlay）
  - 1.2.0 在真实 Steam 中的限流退避端到端（真实触发依赖 Steam 服务端限流，建议用小号或可配合的好友谨慎验证；mock 已覆盖）
  - 1.1.1/1.2.0 修复后的真实消息端到端（需要再触发一次真实入站消息确认只发出 1 条）
  - 在独立测试账号上系统验证文本、表情和贴纸三种回复类型（此次测试未由开发者手动向好友发消息）
  - Steam 网页版用户脚本的完整回归
  - 非中文/英文界面下的发送按钮标签覆盖
  - 多标签页切换后的真实 Steam 多标签窗口端到端验证（1.4.4 后台发送和自动恢复由双标签页 headless fixture 覆盖；当前真实 Steam 窗口只有一个标签页，未在真实聊天中发消息来构造多标签）
  - 真实 Steam 中两个同好友窗口的 Web Locks 接管实测（当前真实 Steam 只有一个 FriendsUI 窗口；Web Locks 可用和锁获取已实测，双窗口/接管与 1.4.4 多把锁仍来自 mock/代码推理）
- 用户此前报告的“一条消息回复两条”：1.1.0 的真实环境已抓到直接证据，根因是发送按钮所在的 form 同时绑定按钮 `onClick` 和 form `onSubmit`，程序化 click 会在 React 清空输入状态前触发两次 `SendChatMessage`，而不是此前猜测的双窗口/重复 DOM 处理（那两种仍是真实可复现的额外路径，已在 1.1.0 用 Web Locks 和同批指纹去重修复）。1.1.1 修复发送路径后还需真实消息复测。

## 文件职责

| 文件 | 职责 |
| --- | --- |
| `steam-auto-reply.user.js` | 核心脚本：面板 UI、配置/日志、当前聊天识别、MutationObserver 监听、规则匹配、发送队列、失败退避、持续发送。同时带有 UserScript 元数据，可作为 Tampermonkey 脚本加载 |
| `steam-client-inject.mjs` | Node 注入器：启动/重启 Steam 到调试模式、读取 CDP targets、探测并注入核心脚本；显示启动控制台菜单并实现 `--auto-start` 后台监听模式；协调自动启动时 Steam 调试标记的创建/清理 |
| `steam-auto-start.mjs` | Windows 自动启动辅助：设置文件、启动项 VBS、后台进程 PID 锁、通过 WScript 隐藏启动监听；检测/创建/移除 `.cef-enable-remote-debugging`，并在需要时通过 UAC 提权 |
| `启动自动回复.cmd` | Windows ASCII/CRLF 启动器，只负责检查 Node 并运行注入器 |
| `tests/rate-limit.test.mjs` | 无头浏览器回归测试：连发保护、多规则同时触发、后台计时器节流、多标签页后台自动回复、多独立聊天窗口与配置同步、失败退避、队列清理、错误状态检测、表单防双提交、持续发送、对话对象/规则/持续发送折叠、表情包选择器、双标签页后台持续发送与后台限流自动恢复。不会连接 Steam 或发送真实消息 |
| `tests/auto-start.test.mjs` | Windows 自动启动回归测试：控制台菜单、设置/启动项、后台监听生命周期、WScript 隐藏启动、调试标记创建/清理。使用临时目录和临时 Steam 路径，不修改真实启动文件夹 |
| `README.md` | 用户使用说明、限制与排查 |
| `HANDOFF.md` | 本文件 |
| `CHANGELOG.md` | 版本变更记录 |

## 运行流程

1. 手动运行时，`steam-client-inject.mjs` 先读取自动启动设置、同步启动项和后台监听状态，然后显示启动控制台菜单；`--no-prompt` 跳过菜单，`--auto-start` 直接进入后台监听路径。
2. 用户选择继续后，`ensureDebugMode()` 检查 Steam 调试端口；必要时按交互逻辑以调试模式启动 Steam 或询问是否重启。后台监听模式（`--auto-start`）不调用它，也不会启动或重启 Steam。
3. Steam 以 `-cef-enable-debugging` 启动，CEF 调试端口默认 `127.0.0.1:8080`。
4. 注入器轮询 `GET /json/list`，对每个有 URL 的 `page` target 建立 WebSocket，执行 `Runtime.evaluate` 探测：
   - 页面是否属于 Steam / 聊天上下文
   - 是否存在 `.chatHistory`
   - 是否已经安装 `window.__SteamAutoReply`
5. 若页面是聊天窗口且未安装，就把整个 `steam-auto-reply.user.js` 通过 `Runtime.evaluate` 注入。
6. 页面脚本挂载 Shadow DOM 面板，监听**当前可见聊天记录**的新增消息，命名空间/配置保存在页面 `localStorage`。
7. 命中规则后，通过修改原页面输入框的值、触发 `input` 事件，再点击 Steam 的发送按钮来发送。连续命中会先经过目标级的连发保护（1.5 秒静默窗口），再进入发送队列。
8. 所有发送失败（包括 Steam 限流）都会在已有消息出现 `.ChatMessageErrorSending` 时被监听，进入页面级退避并清空待发队列。
9. `reconcileAutoStartState()` 在手动启动时保持启动项与设置一致：关闭时删除陈旧启动项，开启时重写启动项并确保后台监听进程在运行（测试环境可通过 `STEAM_AUTO_REPLY_TEST_SKIP_WATCHER=1` 跳过实际启动）。

## 关键 DOM / 行为发现（Steam 客户端，CEF Chromium 126，2026-12）

### 1. 一个聊天窗口可能同时存在多个聊天记录

Steam 在一个聊天窗口里会保留多个 `.chatHistory`（对应多个标签页），未激活的历史记录通过祖先元素的 `display: none` 隐藏。**不能直接 `document.querySelector('.chatHistory')`**，否则会监听/读取错误的聊天，并把回复发到当前窗口的错误对象。

当前实现用 `getActiveHistory()` 选择样式可见的 `.chatHistory`，再根据它和标签栏确定当前聊天。激活标签页的按钮通常有额外背景色/类（`.ChatTabs [role="button"]`），但该表现可能随主题/版本变化。

1.4.4 起，持续发送可以在切换聊天后继续把消息发送到后台标签页。为了安全地定位后台视图，不能按标签顺序配对：

- 1.4.4 调查 Steam 源码发现，标签栏使用 `tabSet.tabs` 的数组顺序，而 `.chatDialogs` 下的聊天视图按 `GetUniqueID()` 降序排列；两者顺序不保证一致，按 DOM 顺序配对可能把消息发到错误聊天。
- 实际 DOM 是 `.ChatTabs [role="button"]` 标签和 `.chatDialogs > .chatWindow` 视图；当前实测两者各一对，但每个视图仍保留 `.chatHistory`、`.chatEntry`、textarea、发送按钮。未激活视图用祖先 `display: none` 隐藏。
- 标签按钮的 React fiber（`__reactFiber$...` 属性，向上找到组件 props）带 `props.tab`，可调用 `GetUniqueID()` / `GetTabName()`；聊天视图的 React fiber 带 `props.chatView.chat.unique_id/name`（好友聊天）或 `props.groupView.GetGroup()`（群聊）。`getChatTabViewEntries()` 用共同的唯一聊天 ID 建立标签与视图的映射，不依赖顺序。
- `findChatViewForTarget(target)` 先处理当前激活聊天（复用 `.chatWindow` 根），再按目标 `name:` 与标签名/标签显示名/视图聊天名匹配；匹配必须唯一。匹配不到或存在歧义时返回 `null`，调用方停止任务，不会猜测。
- 隐藏视图的输入框通过 `findComposerInRoot(root)` 获取；`sendReplyText(text, { viewRoot })` 会用该视图自己的 textarea 和按钮发送，并跳过当前聊天的切换检查。回退到没有 `.chatWindow` 的环境（例如网页版）时，持续发送仍按“当前聊天”模式工作，切换聊天会停止。
- 后台输入框操作只在同一页面内进行，不切换 Steam 活动标签；目标视图关闭时任务停止。目标聊天视图首次从未激活、尚未挂载 composer 时可能无法解析。

相关函数：`getActiveHistory`、`getTabEntries`、`findVisuallyActiveTab`、`resolveChatName`、`getChatInfo`、`findReactPropsMatch`、`getChatTabViewEntries`、`findChatViewForTarget`、`findComposerInRoot`、`sendReplyText`。

### 2. 聊天名称与标识

- 多标签时窗口标题可能是 `当前聊天名 + N 聊天` 这样的形式（例如 `好友A + 2 聊天`）。
- 客户端当前用显示名作为标识：`name:<显示名>`；好友改名后原监听对象可能失效，需要重新选择。
- 网页版用 URL hash 中的好友/群组 ID：`web:<friends|chat|groupchat|group>:<id>`。
- 名称解析顺序：标签名匹配窗口标题前缀 → 去掉 `+ N ...` 后的标题匹配标签 → 视觉上激活的标签（背景色/aria）→ 当前可见聊天记录中的唯一对方 → 标题兜底。
- 群聊的名称解析没有专门测试；多人聊天时“唯一对方”推导会返回空，主要依赖标题/标签名。

### 3. 消息 DOM 结构（当前版本）

```text
.chatHistory
  .ChatMessageBlock
    .ChatSpeaker (.isCurrentUser 表示自己)
      .speakerName
      .speakerTimeStamp
    .msg (.isCurrentUser 表示自己；发送失败时还有 .ChatMessageErrorSending)
      .ChatMessageErrorSendingAlert (失败文案，例如「您在短时间内发送消息过多。请稍后再试。」)
      .msgText
        <span bbcode-text="...">文本</span>
        <img src=".../economy/emoticon/<name>">
        <img src=".../economy/sticker/<type>">
```

- 消息是否为自己：`.msg.isCurrentUser` 或所在块的 `.ChatSpeaker.isCurrentUser`
- 文本：取 `.msgText` 的 `innerText`（可能包含引用等附加文本；目前不做特殊处理）
- 表情：`/economy/emoticon(?:large)?/<name>`，名称优先从 `src` 路径解码，回退到 `img.alt` / `title`
- 贴纸：`/economy/sticker/<type>`，类型经 `decodeURIComponent` 解码
- `parseMessageElement` 现在还收集 `images`（所有 img src）和 `links`（a[href]），供消息指纹和附件消息使用
- 没有 `.speakerName` 的 `.msg` 会被当成系统/非用户消息忽略；普通用户消息、贴纸和图片都有 speaker。`/me` 消息块可能不渲染外层 `.ChatSpeaker`，但 `.msg` 内部有 `.speakerName`，`block.querySelector('.speakerName')` 仍能取到
- 发送失败：`ChatStore` 中失败本地回显的特征是 `eErrorSending=4`、`BHasServerAcknowledged()=false`、`unOrdinal=-1`、`BIsLocalEcho()=true`；DOM 上 `.msg` 带 `ChatMessageErrorSending` 和 `isCurrentUser`，若存在错误文案则为 `.ChatMessageErrorSendingAlert`。1.2.0 通过这个状态识别发送失败
- 引擎使用 React；消息组件用 `UniqueKey()`（`rtTimestamp_unOrdinal`）作为 key。常规消息解析/失败检测不依赖 React fiber；1.4.4 的后台标签页目标映射会读取 React fiber 上的 `tab` / `chatView` / `groupView` props 来取得唯一聊天 ID。该内部结构可能随 Steam 更新，映射失败时后台任务会停止而不是猜测目标
- 历史消息会在 attach 时全部标记为已见；一次回调中新增 `.msg` 超过 4 条时视为加载历史、整批忽略。这是为避免切换会话/加载历史时误回复而做的保守取舍
- 错误基线：`rebaseMonitor()` 会把当前已有的 `.msg.ChatMessageErrorSending` 记入 `monitor.errorSeen`，因此旧失败不会再触发退避；新错误通过 `attributes`（`class` 变化）和新增节点两种路径检测。已有消息的错误状态变化会在“大批新消息导致 rebase”之前处理，避免漏判
- 锚点：只处理位于上一次最后一个 `.msg` 之后的新增节点；锚点断开时重建基线
- 1.1.0 新增同一 MutationObserver 批次内的重复节点去重：`handleIncomingMessage` 会把消息指纹（own/speaker/time/text/emoticons/stickers/images/links）放入每个批次的 Set，相同指纹仅处理第一条
- 1.1.0 新增 shared `leadership` 状态（见下文），消息只有在本窗口持有对应聊天的回复锁、或成功获取该锁后才会排队；获取锁前后都会重新检查规则，以应对获取锁期间的配置变化。1.4.5 起检查的是所有命中的启用规则（`findMatchingRules`），并为每条规则各生成一条回复

### 4. 官方输入格式

从 Steam 前端代码和公开资料确认：

- 表情：输入 `:名称:`（官方表情选择器插入的也是文本 `:name:`）
- 贴纸：调用 `SendChatMessage('/sticker ' + type)`，即输入 `/sticker <type>`
- 贴纸类型错误/未拥有/为空时，Steam 可能向接收方展示空消息（参见 Steam Client Beta 讨论），所以 UI 引导优先使用扫描到的列表

### 5. 输入框与发送按钮

- 输入框是受控 `textarea`（`maxLength=5000`），React 状态由原生 `value` setter + `input` 事件更新
- 中文 UI 的发送按钮是 `button[title="发送"]`，空输入时 `disabled`，有内容后启用
- 当前实现：
  - 通过 `findComposer()` 找到与当前 `.chatHistory` 最近的可见 `textarea`
  - 记录发送前按钮状态，输入后找“由禁用变启用”的按钮；也按多语言标题集合匹配
  - 输入框已有草稿时等待/跳过；发现输入框为空但发送按钮仍可用时，优先认为有未发送附件，直接跳过
  - 无法确定按钮时回退为在 textarea 上派发 `keydown Enter`
- `SEND_LABELS` 里的标签目前覆盖中文、英文及若干常见语言；若覆盖不到，依赖 disabled→enabled 的检测

### 6. CEF 调试目标

- 一个 Steam 会话会有很多内部 `page` target（supernav、菜单、共享 JS 上下文、游戏覆盖层等），不能只靠 URL/createflags 筛选
- 注入器现在探测所有 `type === 'page'` 且有 URL 的 target；空的内部 target 直接跳过
- 游戏内悬浮聊天窗口的 `window.name` 形如 `chat_ChatWindow_<n>_uid<pid>`；主客户端为 `_uid0`，非零的是游戏覆盖层/其他上下文。默认跳过非零 `uid`，避免同一好友被主窗口和悬浮窗口重复回复；`--include-overlay` 可关闭该跳过
- 注入器缓存探测结果：已安装页面约 8 秒复查，未安装聊天窗口约 1.5 秒复查，非聊天页面初始尝试几次后降低频率
- 注入器不会替换已经注入的旧脚本；更新核心脚本后，需要关闭并重新打开聊天窗口（或重启 Steam）才会载入新版本。注入器会从核心脚本元数据读取版本，探测到窗口中 `window.__SteamAutoReply.version` 与当前版本不一致时在控制台提示
- 1.2.0 核心/注入器版本为 `1.2.0`；`PROBE_EXPRESSION` 会返回窗口内的 `version`，旧版本提示逻辑使用 `staleVersionTargets` 记录已经提示过的 target，避免刷屏

### 7. 坑与测试注意事项

- **隐藏/最小化的 CEF 窗口会节流定时器**：在可见状态下测试发送最可靠。测试期间遇到过隐藏窗口内 `setTimeout` 极慢，导致 CDP `Runtime.evaluate` 超时（测试用的异步流程被拖住）。页面逻辑本身应尽量少依赖长定时器；1.2.0 的连发保护除了 `setTimeout` 还有 `tick()` 中的 `flushDueBursts()` 兜底。
- **发送失败检测依赖当前 DOM 类名**：`.msg.ChatMessageErrorSending` / `.ChatMessageErrorSendingAlert` 在 CEF Chromium 126（2026-12）验证过；Steam 更新后如果错误状态的 DOM 表达变化，`registerSteamSendFailure` 不会被触发。可用 `ChatStore` 的 `eErrorSending`/`BHasServerAcknowledged` 作为替代数据源。失败检测本身不依赖 React fiber 或 ChatStore；1.4.4 的后台目标定位另见第 1 节。
- **用 CDP 执行 `location.reload()` 加载聊天窗口不稳定**：测试中曾在 `location.reload()` 后留下停在 `about:blank` 的空聊天窗口。从好友列表重新点击该好友可以恢复聊天窗口（注入器随后会重新发现）。不要依赖 reload 作为常规的“重新注入”手段。
- 宿主页面（`document.body`）上的通用 CSS 可能覆盖 Shadow DOM `:host` 的样式；因此关键定位样式在宿主元素上又写了一份行内样式。`STYLE_TEXT` 中只包含 CSS 文本，必须由 `buildUI()` 包在 `<style>...</style>` 中再赋给 `shadow.innerHTML`。
- 聊天窗口的 `document.title` 不一定是当前激活聊天名（多标签时有数量后缀）；不要用它直接生成客户端聊天 key。
- 自动回复在发送前仍会重新确认当前聊天仍是目标，防止用户中途切换后把回复发到别的会话。持续发送在 1.4.4 后允许切换到后台，它通过解析目标视图、并让发送函数操作该视图自己的 textarea/按钮来避免发错；目标视图/输入框断开时本次发送失败并停止任务。
- 所有对实时聊天 DOM 的测试都应在**测试账号**上进行；不要在真实好友聊天上触发自动回复。

### 8. 多窗口协调、任意消息与重复回复修复（1.1.0）

**任意消息规则**

- `trigger.kind = 'any'`；`matchRule` 直接返回 true，`value` / `mode` / `ignoreCase` 不参与匹配。
- 仍然只对非自己（`isCurrentUser` 为假）且带 `.speakerName` 的 `.msg` 生效；系统提示/没有 speaker 的节点不会被匹配（详见消息 DOM 部分的说明）。
- UI 的触发类型下拉包含「任意消息」，选择后隐藏触发值输入框；回复类型仍只有 text/emoticon/sticker。
- 校验函数区分触发和回复：`isValidTriggerKind` 接受 `any`，`isValidReplyKind` 不接受。

**多窗口只回复一次（Web Locks）**

- 锁名格式：`steam-auto-reply:replier:<target key>`（例如 `name:好友昵称` 或 `web:friends:<steamid>`）。  
- 支持检测在 `detectLocksSupport()`，`leadership.supported` 为 false 时直接按单窗口方式工作。
- `syncLeadership()` 在每个 tick 根据当前激活聊天预获取锁：`navigator.locks.request(name, { ifAvailable: true }, callback)`。回调拿到锁后返回一个保持 pending 的 Promise，直到 `releaseLeadership()` 解析它；拿不到锁时记录 `blockedKey`。
- `handleIncomingMessage` 在规则命中后、真正入队前确保本窗口拿到锁（已持有则直接继续；否则 `acquireLeadership`）。拿到锁后会重新检查配置、目标、当前聊天和规则，再写日志并加入发送队列；拿不到锁则认为另一个窗口负责，直接跳过。
- 当总开关关闭、目标被禁用/删除、当前激活聊天不再是目标时释放锁。窗口关闭时浏览器会自动释放；其他窗口每个 tick 重试获取。
- `targetHasUsableRule` 要求目标至少有一条启用、触发内容有效（`any` 例外）且回复非空的规则，避免空配置窗口占锁。
- UI 使用 `leadership.blockedKey` 显示「由另一个窗口负责」，FAB 的圆点会变成 wait 状态；`getLeadershipState()` 暴露 supported/heldKey/blockedKey 供调试。
- 错误处理：Web Locks API 异常时会打印警告、把 `supported` 设为 false 并继续独立回复（fail-open），不会因为去重机制故障而停止自动回复。
- 局限：只协调同源、同一浏览器存储上下文内的页面。客户端版与网页版不同源，不能互相协调；游戏内悬浮窗口可能属于不同 CEF 存储分区；旧版脚本没有这段逻辑，不参与锁。跨窗口去重依赖 Web Locks 可用（Chromium 126 支持，当前 Steam URL 是 https）。

**同批重复 DOM 去重**

- `onHistoryMutations` 每个回调创建 `batchContext.messages` Set；`handleIncomingMessage` 计算 `messageFingerprint`（own/speaker/time/text/emoticons/stickers/images/links），同一指纹只处理第一条。
- 去重仅限同一个 MutationObserver 回调，没有跨批次/按内容时间窗的全局去重，避免把用户短时间真实发送的两条相同消息误合并。
- 时间字段只有分钟精度（`.speakerTimeStamp`）；真正的稳定消息 ID 在 Steam 内部是 `UniqueKey()`（`rtTimestamp_unOrdinal`），当前实现没有依赖 React fiber 的内部 key。

**复现与验证**

- 修复前的本地 mock：
  - 单窗口、新增 1 条消息：发送 1 条回复。
  - 两个页面（两个窗口）都打开同一聊天并各自收到同一消息：每个页面发送 1 条，共 2 条。
  - 同一个回调中插入两个内容相同的消息 DOM 节点：发送 2 条（2 个任务）。
- 修复后上述场景都只发送 1 条；两个窗口中非负责方显示「由另一个窗口负责」，负责方失效后另一方能接管。
- 这里的两个 mock 路径是额外的真实风险，但不是 2026-12-21 在用户实际环境中发现“一次回复两条”的根因；根因是 1.1.1 修复的发送表单双提交（见第 9 节）。

### 9. 1.1.1 实测：发送按钮的表单双提交导致实际双发

**现象**

1.1.0 在真实客户端里，核心日志对一条入站消息只记录一次 `match` 和一次 `ok`，但对方和自己都能在聊天记录里看到两条完全相同的 `/sticker AnimationSticker4` 回复。两条都是当前 Steam 客户端生成的 local echo：

- `ChatStore.m_rgChatMessages` 中连续出现两个对象；
- `strMessageInternal` 都是 `/sticker AnimationSticker4`；
- `rtTimestamp` 相同，`unOrdinal` 分别为 `0`、`1`（下一次触发为 `1`、`2`）；
- `BIsLocalEcho()` 都为 true，且都被服务器确认；
- `ChatStore` 中每个触发对应两个 local echo，证实不是两个窗口各发一次（当时也只有一个注入窗口、一个 `#steam-auto-reply-root`、一个注入器进程）。

**根因**

Steam 聊天输入框组件（当前版本 minified 类名 `Nv`）的结构：

```text
<form onSubmit={this.OnSubmit}>
  <textarea onKeyDown={this.OnKeyDown} ... />
  <button type="submit" onClick={() => this.OnSubmit()} title="发送">...</button>
</form>
```

- 按钮是 `type="submit"`，并且自身 `onClick` 和表单 `onSubmit` 都调用组件的 `OnSubmit`。
- `Nv.OnSubmit(e)` 会调用 `this.props.chatView.SendChatMessage(this.state.messageInput)`，随后清空输入状态。
- 程序化 `sendButton.click()` 会先触发按钮 `onClick` → `SendChatMessage #1`，随后浏览器执行 submit 按钮的默认行为，触发表单 `onSubmit` → `OnSubmit(e)` 再次读取仍未清空的 `state.messageInput` → `SendChatMessage #2`。
- 核心的 `sendReplyText` 只调用了一次 click，且只写一条 `ok` 日志，所以之前从日志看像是“核心只发了一次，但聊天里出现两条”。1.1.0 的多窗口和重复 DOM 防护都无法覆盖这个问题。

**安全测试与验证**

在真实 Steam CEF 中做了不真正发消息的点击测试：

1. 从发送按钮的 React fiber 向上找到当前聊天的 `props.chatView`；
2. 临时把 `chatView.SendChatMessage` 替换为计数器（不发送）；
3. 用与核心相同的原生 setter + input 事件写入 `/sticker AnimationSticker4`，等发送按钮可用后点击。

结果：

- 普通 `button.click()`：`SendChatMessage` 被调用 **2 次**（一次栈来自按钮 `onClick`，一次来自表单 submit 路径）；同时捕获到了 `click` 和 `submit` 事件；
- 在按钮 click 的捕获阶段临时 `preventDefault()`：只调用 **1 次**；
- 改用发送时的键盘 Enter 路径：只调用 **1 次**；
- 两种测试都没有产生新消息（`messagesAdded=0`）、没有新日志，并恢复了 `chatView.SendChatMessage`。

真实 `ChatStore` 的消息数、log 数和 UI 显示均未在测试中变化，说明修复测试本身没有向好友发测试消息。

**1.1.1 修复**

`sendReplyText` 点击发送按钮之前，给按钮挂一个只在这次点击期间有效、捕获阶段的 `click` 监听器：命中当前按钮时调用 `event.preventDefault()`，阻止浏览器对 `type=submit` 按钮执行原生表单提交；按钮的 React `onClick` 仍会正常调用一次 `OnSubmit`。点击后立即移除监听器。没有按钮时仍保留原 Enter 键回退路径。

**注意**

- 此问题对所有回复类型都存在，不只贴纸。
- 1.1.0 及更早版本的“日志里一条 ok”不能证明实际只发了一条；请以聊天记录/对方收到为准。
- 1.1.1 的修复目前在真实页面中通过拦截 `SendChatMessage` 的安全测试验证，仍需一条真实入站消息做最终端到端确认。
- 即便有 1.1.0 的 Web Locks/同批去重，也必须加载 1.1.1 的发送路径修复才能消除单窗口场景下的双发。

### 10. 1.2.0：Steam 限流、连发保护与发送失败退避

**现象**

在真实客户端加载 1.1.1 后，「任意消息 → 贴纸」规则在对方连续发消息时持续触发。Steam 随后在本地回显上显示：

> 您在短时间内发送消息过多。请稍后再试。

排查时从 `ChatStore` 读取窗口内的一段消息（共 200 条，其中 99 条是自己发出的贴纸）：

- 42 条：`eErrorSending=0`、`BHasServerAcknowledged()=true`
- 57 条：`eErrorSending=4`、`BHasServerAcknowledged()=false`、`unOrdinal=-1`

对应的 DOM 是 `.msg.ChatMessageErrorSending.isCurrentUser`，错误文案是子节点 `.ChatMessageErrorSendingAlert`。当时 1.1.1 核心日志仍为每条 `ok`，队列继续发送；因为对方消息持续到达，错误本地回显不断堆叠。为尽量止损，通过页面 API 临时把总开关设为关闭。

**根因**

- `sendReplyText()` 只等待输入框被清空就判定发送成功；Steam 的发送失败状态是服务器响应后异步回写到本地回显上的，输入框清空不等于消息被服务器接受。
- 1.1.1 没有任何失败检测或队列取消逻辑，对方每条命中消息都会继续排队发送。
- 日志中的 `ok` 只代表“输入框已清空”，不能代表 Steam 接受了消息。

**1.2.0 处理**

- **连发保护（默认开启）**：新增目标级字段 `mergeBursts`（缺失时默认 true，已有监听对象升级后会自动启用）。命中后先进入 `burstReplies` 的短时缓冲，以 `BURST_QUIET_MS = 1500` 为静默窗口：期间再次命中就更新最后一条消息并重新计时；静默满 1.5 秒后用最后一条消息重新匹配当前规则，只生成一轮回复（1.2.0 时只有第一条命中的规则生成一条回复；1.4.5 起这一轮内每条命中的启用规则仍各生成一条）。日志在真正入队时记录合并数量。可在界面上取消勾选。
- **失败检测**：`monitor.observer` 额外观察 `attributes: true, attributeFilter: ['class']`；`onHistoryMutations` 同时收集新增节点与已有消息的 `.ChatMessageErrorSending` 变化。已有错误在 `rebaseMonitor` 时进入 `monitor.errorSeen`；已有消息的错误状态变化会在“>4 条新消息视为历史加载”的分支之前处理，避免大量刷屏与错误同时发生时漏判。检测到当前用户的新错误后调用 `registerSteamSendFailure`。
- **退避**：页面级 `sendGate` 保存 `blockedUntil`、`failures`、`lastFailureAt`。失败时：
  - 清空 `queue.jobs` 和 `burstReplies`（含定时器）；
  - 首次暂停 60 秒；后续失败按 120 / 240 / 480 秒递增，封顶 900 秒（15 分钟）；距上次失败超过 10 分钟后会重置失败计数；
  - 退避期间忽略新的命中消息；`pumpQueue` 每轮循环会检查，已有队列不会继续发出；已存在的错误回显在退避期间不会重复触发/累加；
  - 面板当前状态和 FAB title 显示倒计时；`tick()` 中的 `expireSendGateIfNeeded()` 到期后写一条 `warn` 日志并恢复；
  - 失败后 `pumpQueue` 不写该次 `ok`（写日志前检查 gate）；
  - `getSendGateState()` 返回 `{ blocked, blockedUntil, remainingMs, failures }`，便于调试。
- 退避是整个窗口生效、但不修改 `config.enabled`、目标或规则；重新打开窗口/重启 Steam 会清空退避。
- **当前限制**：退避状态只存在页面内存中，不跨聊天窗口、也不与网页版共享。Steam 的限流是账号级的；同时有多个窗口/来源自动回复时，其他窗口仍可能单独发送并触发限流。后续可用 `localStorage` 或 `BroadcastChannel` 共享 `blockedUntil`。
- 1.1.1 的防表单双提交、Web Locks 和同批指纹去重全部保留。

**验证**

- `tests/rate-limit.test.mjs` 使用无头 Edge/Chrome 和本地 fixture，1.2.0 时 18/18 项通过（1.4.0 扩展持续发送场景后为 26/26），覆盖：
  - 3 条快速命中默认合并为 1 次；关闭 `mergeBursts` 后发送 3 次；
  - 发送失败清空剩余 2 条待发队列，只留下失败的那 1 次尝试；退避期间新消息不发送；模拟时间前进 61 秒后自动恢复；
  - 旧错误不触发退避；错误 class 变化与 5 条新增消息同批出现时仍能检测；
  - fixture 同时保留按钮 `onClick` 与 form `onSubmit`；关闭合并时 3 条入站消息实际只产生 3 条回复；
  - 无未捕获页面异常、无 console error/warning。
- 测试不连接 Steam、不向真实好友发送消息。
- 1.2.0 已实际加载到 Steam（2026-12-21 23:47，Windows 客户端）；检查窗口内没有新的入站消息，真实入站消息回归、真实限流触发与退避恢复仍需谨慎验证。真实失败状态由 Steam 服务端决定，不应在真实好友聊天中为测试而故意刷屏。

### 11. 1.3.0：启动控制台与「Steam 启动后自动运行本工具」

> 历史记录：本节中的「不改 Steam，只给提示」是 1.3.0 当时的选择。1.4.0 已按用户的新要求改为：开启自动启动时写入 `.cef-enable-remote-debugging`，关闭时清理本工具创建的标记；详见第 12 节。菜单行为、设置字段和自动化测试数量也在 1.4.0 扩展。

**需求与用户选择**

- 目标：Steam 启动后自动运行自动回复工具。
- 控制入口：放在手动启动工具时的控制台界面；关闭自动启动后必须显示「在哪里手动启动工具」。
- 用户选择：**Steam 启动后自动运行工具**、**后台隐藏运行**、**不改 Steam，只给提示**（不自动改启动项/快捷方式，也不写入 `.cef-enable-remote-debugging`）。

**实现选择说明**

- 没有找到 Valve 提供的受支持接口，可以让 Steam 客户端自身在启动时自动运行外部程序。Valve 的 InstallScripts 面向游戏安装/首次启动，不适用于 Steam 客户端本身。因此实现为：Windows 登录时启动隐藏的 watcher 进程，它等待 Steam 的 CEF 调试端口出现后再注入。它不会挂钩 Steam 进程启动事件，而是持续轮询端口。
- 用户明确选择不修改 Steam 启动项/快捷方式/安装目录；所以 1.3.0 不会写入 `.cef-enable-remote-debugging`，也不会改 `-cef-enable-debugging`。如果 Steam 以普通方式启动，watcher 只能等待；用户需要手动以调试参数启动 Steam，或自行修改 Steam 配置。（1.4.0 已改为：开启自动启动时自动创建该标记，不再要求用户手输调试命令；见第 12 节。）

**实现**

- `steam-auto-start.mjs` 管理：
  - 设置文件：`%APPDATA%\SteamAutoReply\settings.json`，1.3.0 字段为 `autoStartWithSteam`、`port`、`updatedAt`；1.4.0 增加 `steamDebugMarkerManaged`、`steamDebugMarkerPath`。
  - 启动入口：`%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup\SteamAutoReply.vbs`。
  - 后台进程锁：`%APPDATA%\SteamAutoReply\watcher.json`（PID + 启动时间 + 端口）。
  - 目前只支持 Windows；非 Windows 不写启动项。
- 启动入口是一个 UTF-16 LE BOM 的 VBS，内容使用 `WScript.Shell.Run` 以 `windowStyle=0` 隐藏启动：
  `node "<tool>\steam-client-inject.mjs" --auto-start --no-prompt --port <port>`。
  UTF-16 LE BOM 是为了支持项目和用户名路径里的中文，已在本机用 `wscript.exe` 实测。
- `--auto-start` 后台监听模式：
  - `main()` 在打印横幅、显示菜单、调用 `ensureDebugMode()` 之前就进入 `runAutoStartWatcher()`；它不会启动或重启 Steam。
  - 读取设置，只有 `autoStartWithSteam === true` 才启动；用 `watcher.json` 防止多个后台监听实例。PID 已死或文件损坏视为陈旧锁。
  - 每约 2.5 秒探测 `127.0.0.1:<port>/json/version`；端口可用后进入与原注入器相同的 `scanTargetsOnce()` 循环（约 1.2 秒一次），端口消失则继续等待 Steam 下次以调试模式启动。
  - 每轮读取设置；`autoStartWithSteam` 被关闭后退出并释放锁。
- 控制台菜单（`showStartupControlMenu`）：
  - 手动在交互终端运行时显示；`--no-prompt`、`--auto-start`、`--once` 时跳过；`--menu` 可强制显示（测试用）。
  - 显示自动启动当前状态、Steam 调试端口标记状态、后台监听进程状态、手动启动路径；选项：`[1]` 立即运行、`[2]` 开启/关闭全自动运行、`[3]` 查看手动启动步骤、`[0]` 退出。
  - 开启（1.4.0 行为）：检查 Steam 安装目录的 `.cef-enable-remote-debugging`，缺失时尝试直接创建，权限不足时通过 UAC 用管理员 PowerShell 创建；随后写设置（当前 `--port`）、写启动项、立即启动隐藏后台监听并等待 PID 锁。开启时不再要求用户手动输入调试命令；如果当前 Steam 已在运行但未开放调试端口，控制台会提示重新打开一次 Steam。
  - 关闭（1.4.0 行为）：先写设置 `autoStartWithSteam=false`、删除启动项；若标记由本工具创建则尝试移除（权限不足时请求 UAC），原本就存在的标记会保留；等待后台监听退出（最多 6 秒），然后输出完整的手动启动路径和 Steam 调试启动命令。
  - 主流程在菜单前调用 `reconcileAutoStartState()`：设置关闭时删除陈旧启动项并清理本工具拥有的标记；设置开启时同步设置/启动项、在后台监听不在时启动它；这里的自动路径只尝试直接写标记，不主动弹 UAC。
- 手动启动路径来自 `getAutoStartPaths()`：默认是当前工具目录下的 `启动自动回复.cmd`；控制台会显示绝对路径。`[3]` 和关闭后的信息里也会给出手动启动 Steam 的调试命令。
- 版本：注入器 `1.3.0`；核心脚本保持 `1.2.0`。本次只改注入器/启动辅助，不需要重新打开聊天窗口。页面内脚本的 `getSendGateState()` 等 API 未改。
- 本机配置与开发状态（1.3.0 时，1.4.0 已由第 12 节更新）：
  - 自动启动**没有**在真实 Windows「启动」文件夹中启用；本轮只在临时目录里测试，并且真实系统没有写入 `SteamAutoReply.vbs`。
  - 本机普通 Steam 启动（HKCU Run 和快捷方式）不带 `-cef-enable-debugging`，Steam 目录没有 `.cef-enable-remote-debugging`；1.3.0 时因此需要用户手动以调试模式启动 Steam，后台监听才会注入。
  - 当前手动启动的控制台和后台监听可以同时存在，各自扫描；页面脚本的 `installed` 标记防止重复初始化，后台监听的 PID 锁防止多个 watcher。两个注入器进程本身不会协调退出。
- 已知限制：
  - 启动入口是 Windows 登录时启动的后台进程，不是 Steam 启动事件钩子；因此它会在登录后长期等待，Steam 只要以调试端口启动即可被检测到。若 Steam 总是普通启动且用户未手动以调试模式启动，它不会注入。
  - 设置、VBS 路径依赖 Windows 与 WScript；没有在 Windows 开机/注销登录的真实流程中测试。
  - 工具目录移动、Node 路径变化后需重新运行工具或在控制台关闭再开启自动启动，刷新启动项。
  - 自动启动的后台进程和手动控制台进程不共享退出状态；关闭自动启动不会停止已经存在的页面脚本或手动控制台。
  - 1.3.0 时自动启动默认关闭，没有真实系统启动文件夹修改；1.4.0 已在本机实际启用自动启动和启动项（见第 12 节）。真正的 Windows 注销/重新登录流程仍未演练。

**验证**

- `tests/auto-start.test.mjs`，1.3.0 时 3/3 通过；1.4.0 增加调试标记测试后为 4/4。测试使用 `STEAM_AUTO_REPLY_DATA_DIR` / `STEAM_AUTO_REPLY_STARTUP_DIR` 指向临时目录，并设置临时 `STEAM_PATH`，端口使用 65534，**不修改真实启动文件夹、不连接 Steam**。
  - 用管道输入控制菜单：`2` 开启后退出，检查设置、VBS（BOM、`--auto-start`、端口、隐藏窗口参数）；再次 `2` 关闭，检查设置、启动项删除、手动启动路径和 `-cef-enable-debugging` 提示。
  - 直接用 Node 启动 `--auto-start` 后台监听，检查锁、拒绝第二个实例、关闭设置后退出。
  - 用真实 `wscript.exe` 执行临时生成的启动项，确认它能启动隐藏的 Node 后台监听并创建 PID 锁，关闭设置后进程退出。
- 测试环境变量 `STEAM_AUTO_REPLY_TEST_SKIP_WATCHER=1` 用于菜单测试跳过实际启动后台进程；不影响生产逻辑。

### 12. 1.4.0：无命令启动（自动配置 Steam 调试标记）与持续发送

**需求与选择**

- 用户要求：帮忙启动工具；让启动更方便，去掉让用户自己运行命令的部分；新增「一直发送某条信息」，并考虑 Steam 的消息拦截。
- 用户随后明确选择：写入 Steam 调试标记并开启自动启动；并要求项目开源后，其他使用者在自己的电脑上也能用同样方式完成配置。
- 因此 1.4.0 不是只在本机手工写一个标记，而是把调试标记配置、后台自动启动和标记清理都放进工具的启动控制台。用户只需在本机双击一次 `启动自动回复.cmd`，选择第 `2` 项；仓库不保存任何 Steam 路径或账号信息。

**自动配置 Steam 调试端口**

- `steam-auto-start.mjs` 新增：
  - `getSteamDebugMarkerPath(steamExe)` / `getSteamDebugMarkerState(steamExe)`；
  - `ensureSteamDebugMarker(steamExe, { allowElevation, onBeforeElevation, markerPath })`；
  - `removeSteamDebugMarker(steamExe, { allowElevation, onBeforeElevation, markerPath })`。
  - 标记文件是 Steam 安装目录下的空文件 `.cef-enable-remote-debugging`。正常启动 Steam 时它会让 Steam 开放 CEF 调试端口。
  - 优先直接 `writeFileSync` / `unlinkSync`。遇到 `EACCES` / `EPERM` / `EROFS` 且 `allowElevation` 为真时，通过 Windows PowerShell `Start-Process -Verb RunAs -Wait` 请求 UAC，运行一个 base64 编码的 PowerShell 命令来创建或删除空标记；只动这个标记，不修改 Steam 可执行文件、快捷方式或 Steam 自己的启动项。`ENOENT` 等非权限错误不触发提权。
  - UAC 路径设置 180 秒超时；用户取消 UAC 或提权失败时返回原因，控制台不会误报成功。
  - 自动路径（`reconcileAutoStartState`、后台 watcher）不会主动弹 UAC；只有用户明确在菜单选择第 `2` 项开启时才允许提权。
- 设置文件新增：
  - `steamDebugMarkerManaged`：标记是否由本工具创建，决定关闭时是否清理。
  - `steamDebugMarkerPath`：创建时记录的绝对路径，用于后续清理。
- 启动控制台第 `2` 项现在的行为：
  - **开启**：通过 `findSteamExe()`（环境变量 `STEAM_PATH` / 注册表 / 默认路径）找到 Steam 可执行文件 → 确保调试标记存在（必要时 UAC）→ 写入 `autoStartWithSteam: true` 和端口 → 写启动项 VBS → 启动隐藏后台监听。如果标记创建失败，不开启自动启动。若只是写启动项失败，会回滚设置并尝试移除刚创建的标记。成功后会提示：以后正常启动 Steam 即可、无需调试命令；如果 Steam 当时已在运行但没有调试端口，需要完全退出后重新打开一次。
  - **关闭**：写 `autoStartWithSteam: false` → 删除启动项 → 仅当 `steamDebugMarkerManaged` 为真时尝试删除标记（权限不足可请求 UAC）→ 显示手动启动路径和 Steam 调试命令。预先存在的标记不删除，并明确提示。
  - 菜单顶部显示「Steam 调试端口标记：已启用/未启用」，并在自动启动已开启但标记缺失时显示警告。
- `reconcileAutoStartState()` 在每次手动运行启动控制台前同步：
  - 如果自动启动关闭且标记是本工具创建的：尝试直接清理；失败则记录错误，保留清理字段；
  - 如果自动启动开启：直接尝试补建缺失的标记（不弹 UAC），重写启动项，按需启动后台监听。
- 已知安全边界：标记会让 CEF 调试端口在 Steam 运行期间常开且无身份认证；本机其他程序可直接控制 Steam。用户选择开启即接受该风险；关闭自动启动只移除标记，当前 Steam 会话的端口要等 Steam 重启才关闭。
- 当前机器状态（2026-12-23 部署时）：自动启动已开启；`.cef-enable-remote-debugging` 由本工具创建并存在；Windows 启动项 `SteamAutoReply.vbs` 存在；隐藏 watcher 正在运行 1.4.8（1.4.3–1.4.8 验证时已重启 watcher，见第 15、16、18、19、20 节）。通过启动控制台关闭时，标记和启动项会被移除、watcher 退出；再次开启会重新创建。
- 健壮性细节：
  - `settings.json`、`watcher.json` 和启动项 VBS 现在通过同目录临时文件 + `renameSync` 原子写入，避免并发读取到空/半截 JSON 或 VBS。这个改动来自自动启动 watcher 测试偶发读取到空 `watcher.json` 的复现。
  - WScript 启动隐藏 Node 进程在真实机器上可能需要约 4–5 秒；1.3.0 的 2.5 秒就绪等待会误报「尚未就绪」。1.4.0 将菜单和 `reconcileAutoStartState` 的等待提高到 8 秒，并改为提示「它可能仍在启动」。实机开启后已确认 watcher 在等待窗口内就绪。

**持续发送**

- 目标配置新增字段：
  - `repeatSend: { kind: 'text'|'emoticon'|'sticker', value: string, intervalMs: number }`
  - 归一化：`intervalMs` 限制在 300–86,400,000（0.3 秒–24 小时；1.4.0 时下限为 30,000，1.4.1 为 1,000，1.4.2 起改为 300），缺省 60,000；旧配置自动补齐，不影响已有规则、冷却、连发保护和总开关。
  - `kind` 使用与规则回复相同的 `formatReply` 生成 `/sticker <type>` 或 `::name:` 格式。
- 运行时结构：
  - `repeatSends: Map<targetId, state>`，state 包含 `active`、`nextAt`、`sentCount`、`lastSentAt`、`lastSummaryAt`、`startedAt`、`stopReason`、`targetName`。
  - `repeatStarting: Set<targetId>` 用于防重复启动，并让 `desiredLeadershipKey()` 在当前聊天没有自动回复规则时也为持续发送获取 Web Locks 锁。
  - 运行时状态不写入 `localStorage`，刷新/关闭聊天窗口/Steam 重启后消失。
- 启动/停止：
  - `startRepeatSend(targetId)` 检查总开关、目标启用、当前聊天、限流状态、有效内容和 Web Locks 领导权；成功后设 `nextAt = Date.now()`，状态下一次 tick（约 1 秒内）发送第一条，并在 UI/日志中记录。
  - `stopRepeatSend(targetId, reason)` 清除 active、移除该目标在队列中的 repeat 任务、写日志；`stopAllRepeatSends` 用于总开关、配置更新、删除目标和限流失败。
  - 关闭总开关、禁用目标、删除目标、导入/替换配置时立即调用停止逻辑；聊天切换、刷新、内容被清空、总开关被代码改变等条件由 `processRepeatSends()` 或队列检查兜底。
- 调度与队列：
  - `tick()` 的顺序为 `syncLeadership()` → `processRepeatSends()` → `refreshStatusUI()`。
  - `processRepeatSends` 在目标启用、当前聊天匹配、未处于限流、持有 Web Locks 且到达 `nextAt` 时调用 `enqueueRepeatSend()`；如果已有排队的 repeat 任务则不重复入队。
  - `queue` 新增 `activeJob`；任务增加 `source: 'repeat' | 'reply'`。repeat 任务与自动回复共用 `queue.jobs`、`MAX_QUEUE`、`queue.lastSentAt` 和目标 `cooldownMs`，所以冷却和顺序自然共享。
  - `pumpQueue` 对 repeat 任务不逐条写「已回复」日志；成功/失败后交给 `completeRepeatSendJob`。成功时 `sentCount += 1`、`nextAt = now + intervalMs`，首条成功和之后每 5 分钟写一次摘要；失败（例如输入框有草稿）或限流会停止持续发送并记录原因。
  - 成功发送后如果内容已被清空或目标已删除，停止而非继续调度。
  - 队列因聊天切换、总开关、目标禁用丢弃 repeat 任务时，会调用 `stopRepeatSend` 记录停止原因。
- Steam 消息拦截/限流处理：
  - `registerSteamSendFailure` 在原有清空队列、清空 burst、设置指数退避之外，统计并停止全部活动 repeat 任务。日志会写「并停止 N 个持续发送任务」；每个目标随后写停止原因。
  - 限流状态每次进入都会停止持续发送，不区分是自动回复还是持续发送触发；这是保守策略，因为 Steam 的发送频率限制是账号级、页面级退避可能被其他来源触发。
  - 冷却到期后自动回复恢复，但持续发送永远不会自动恢复，必须用户手动再次开始。UI 的状态文本会显示「已停止：Steam 限流/发送失败」；冷却中会显示剩余秒数。
  - 不实现随机延迟、内容拆分、绕过限流等规避机制；最短 0.3 秒是硬下限（1.4.2 起；1.4.1 为 1 秒，1.4.0 为 30 秒），默认 60 秒。0.3 秒间隔极易被 Steam 限流，手动开始前需要知道这一点。
- UI：
  - `buildTargetCard` 在连发保护之后、规则列表之前新增「持续发送」区域：类型下拉、内容输入框、间隔数字输入（秒）、开始/停止按钮、状态行（下次倒计时/已发送数/排队中/停止原因）。
  - 内容占位符随类型变化；规则类型改变会 re-render 目标卡以切换占位符。间隔最低 0.3 秒（1.4.2 起），输入步进 0.1，onChange 会回填被夹紧的值。
  - 关闭总开关时立即停止持续发送；禁用/删除目标、导入配置、`setConfig` 替换配置都会停止。
  - `api.getRepeatSendStates()` 返回运行时状态，供调试和测试。
- 已知限制/决策：
  - 只对当前打开的聊天有效。切换聊天会停止而不是暂停，返回该聊天也不会自动恢复；这是 1.4.0 为避免离开后返回时突然继续发送的保守设计（1.4.4 已改为在后台标签页继续，见第 16 节）。
  - 后台 tab、隐藏窗口的计时器会被 Chromium 节流；错过的发送不会补发，下一轮从实际完成时间重新计算。
  - content 为单行输入；表情/贴纸需要手动填写名称/类型，1.4.0 时尚未接规则里的选择器（1.4.4 已接，见第 16 节）。
  - 任何发送失败触发的页面级限流都会停止持续发送，即使失败来自另一条自动回复；需要用户重新点击开始（1.4.4 已改为保留任务并在冷却后自动继续，见第 16 节）。
  - 持续发送在打开聊天窗口/重新注入后不自动恢复；如未来需要「重启后自动继续」或「切换聊天时暂停/返回后继续」，应作为显式设置新增，不能默认启用。
- 测试：
  - `tests/rate-limit.test.mjs` 新增 Scenario D（26/26 通过）：
    - `repeatSend.intervalMs = 50` 被夹紧到 300（1.4.2 起；1.4.1 时 100→1000，1.4.0 时 1000→30000）；
    - 无自动回复规则的目标可以启动持续发送，并触发领导权锁；
    - 开始按钮变为停止、冻结页面时钟后按 0.3 秒间隔再次发送、状态计数正确；
    - 手动停止后不会再有发送；
    - 让下一次发送失败会触发限流，持续发送被停止且 UI/状态可读；
    - 冷却结束后持续发送不会自动恢复。
  - 测试 runner 在所有场景后显式退出：本地 Chromium 在 Windows 下偶发关闭后仍留下句柄，结果输出完毕后会等待；加入 `process.exit` 并等待 100ms，避免自动化运行挂住。
  - `tests/auto-start.test.mjs` 扩展为 4/4 通过：新增临时 Steam 目录，验证菜单开启时创建标记、关闭时只删除本工具创建的标记、预先存在的标记关闭后保留；仍使用临时数据/启动目录和端口 65534。
  - 自动测试不会触发 UAC 弹窗；UAC 路径（`Start-Process -Verb RunAs` 与编码 PowerShell 命令）仍建议在安装于 `Program Files` 的干净 Windows 账户上人工验证一次。
  - 测试不连接 Steam、不向真实好友发消息、不修改真实 Windows 启动文件夹。
- 实机验证（2026-12-22）：
  - 已在真实 Windows Steam 客户端以正常方式启动（命令行无 `-cef-enable-debugging`）验证调试标记生效：8080 端口可达，隐藏 watcher 自动注入 1.4.0。
  - 注入后页面 API 返回 `version=1.4.0`；现有监听对象、规则和总开关保留；`repeatSend` 自动补为 `{kind:"text", value:"", intervalMs:60000}`；目标卡片中出现持续发送控件、开始按钮和状态行（未启动）。`getLeadershipState()` 显示持有当前聊天锁，`getSendGateState().blocked=false`。
  - 真实关闭/开启自动启动循环成功：关闭时移除本工具创建的调试标记、删除启动项并让 watcher 退出；再次开启时重建标记/启动项并启动 watcher。当前机器自动启动为开启状态。
  - 未在真实聊天中启动持续发送来发消息，未故意触发真实限流；未触发需要 UAC 的场景；未实际执行 Windows 注销/重新登录。

### 13. 1.4.1：持续发送最低间隔改为 1 秒

**变更**

- 用户要求将持续发送最低间隔改为 1。`REPEAT_MIN_INTERVAL_MS` 从 `30000` 改为 `1000`；默认间隔仍为 60,000，最大仍为 86,400,000。配置归一化、`intervalSeconds` 输入框 `min` 和 onChange clamp 都使用该常量。
- 版本元数据与注入器版本升级到 `1.4.1`；自动启动逻辑未改。
- 1 秒间隔更容易触发 Steam 限流/消息拦截。原有安全策略全部保留：与自动回复共用发送队列/回复冷却；任何 `.ChatMessageErrorSending` 会停止持续发送并进入指数退避；冷却后不自动恢复；不绕过限流。
- README 和界面帮助中补充了「默认 60 秒、建议不要设得过短、被限流会自动停止」的提示。

**测试**

- `tests/rate-limit.test.mjs`：26/26 通过。Scenario D 现在传入 `intervalMs: 100`，断言归一化为 `1000`；在启动前把页面 `Date.now` 冻结，使用 1000ms 的假时间偏移验证下一次发送，避免真实 1 秒间隔造成测试竞态。手动停止、限流停止、冷却后不自动恢复等其余检查保持通过。
- `tests/auto-start.test.mjs`：4/4 通过（未改自动启动行为）。

**实机验证（2026-12-22）**

- 仅改核心不足以更新已注入页面：`steam-client-inject.mjs` 在进程启动时一次性读取 `CORE_SOURCE`，已注入页面也有 `installed` 防重复注入。因此需要同时重启后台 watcher 并重新加载聊天窗口。
- 本次先用新的 1.4.1 注入器分别启动「关闭自动启动」和「开启自动启动」两个菜单进程来重启 watcher（一次管道输入多个连续菜单动作时，Node readline 只处理了第一个，测试自动化应一个动作一个进程），然后再通过 CDP 重载聊天窗口。新 watcher 自动注入后，页面 API 返回 `version=1.4.1`；`repeatSend` 输入框的 `min=1`，默认值仍为 60 秒；目标、规则和现有配置正常加载，持续发送未启动。
- 自动启动保持开启，当前 watcher 使用 1.4.1 的注入器代码。
- 注意：1 秒间隔的真实发送没有在真实好友聊天中测试；这需要用户自行评估 Steam 限流风险。验证期间没有手动发送测试消息。

### 14. 1.4.2：最低间隔 0.3 秒与高频调度

**变更**

- 用户要求把持续发送间隔改为 0.3 秒。`REPEAT_MIN_INTERVAL_MS` 从 `1000` 改为 `300`；默认 60,000、最大 86,400,000 不变。输入框 `min=0.3`、`step=0.1`；配置接受小数秒并归一化为整数毫秒（`Math.round`）。
- 主 `tick()` 每 1000 毫秒才运行一次，不能可靠支持 0.3 秒周期，因此新增 `REPEAT_FAST_TICK_MS = 100` 的高频调度：
  - `syncRepeatFastTimer()` 只在存在活动持续发送任务时创建 100 毫秒定时器；最后一个任务停止时清除。
  - 定时器先检查是否有活动任务的 `nextAt` 已到期，仅在到期时调用 `processRepeatSends()`；主 tick 中的调用继续保留，作为后台节流或漏触发时的兜底。
  - `startRepeatSend()` 和 `stopRepeatSend()` 会同步该定时器的启停。
- `repeatSeconds()` 改为最多保留 3 位小数，界面输入值、开始日志可以显示 0.3；状态行的下次发送倒计时改为一位小数。`onChange` 和初始化归一化都把毫秒四舍五入为整数。
- 实际发送时间仍不是精确的 0.3 秒：调度粒度约 100 毫秒，`pumpQueue` 每次发送后有 150 毫秒等待，目标回复冷却也可能延长周期；后台/隐藏页面的计时器还会被浏览器节流。文档中明确说明这一点。
- 0.3 秒极易触发 Steam 消息拦截/限流，原有失败检测、停止所有持续发送、指数退避、冷却后不自动恢复和不绕过限流的策略完全不变。

**测试**

- `tests/rate-limit.test.mjs`：26/26 通过。Scenario D 改为传入 `intervalMs: 50`，断言归一化为 `300`；启动前冻结页面 `Date.now`，设置 300ms 假时间偏移验证第二次发送。其余手动停止、限流停止和冷却后不自动恢复检查通过。
- `tests/auto-start.test.mjs`：4/4 通过（自动启动逻辑未改）。

**实机验证（2026-12-22）**

- 更新核心/注入器到 1.4.2 后，用新的菜单进程分别关闭和开启自动启动来重启 watcher，再通过 CDP 重载聊天窗口。页面 API 返回 `version=1.4.2`，输入框 `min=0.3`、`step=0.1`。
- 按用户要求，当前监听对象的间隔输入值已设为 `0.3`（`repeatSend.intervalMs=300`），持续发送任务仍未启动。
- 没有在真实聊天中按 0.3 秒间隔实际发送，避免刷屏和触发限流；高频调度与失败停止路径由 headless fixture 覆盖。
- 当前自动启动仍为开启状态，watcher 使用 1.4.2 注入器。

### 15. 1.4.3：表情/贴纸选择器自动扫描 Steam 表情包

**问题**

- 用户反馈：选择器扫描只能得到聊天框里出现过的表情/贴纸，读不到 Steam 表情包面板中的全部项目。
- 1.4.2 的实现确实只扫描当前 DOM 中的 `img`；选择器又有全屏模态背景，用户无法在打开选择器时手动点开 Steam 表情包再「重新扫描」。因此「先打开面板再点重新扫描」的旧操作指引实际不可行。

**实现**

- `openPicker()` 打开模态后，如果 `pickerScanState.autoSucceeded` 为 false 且没有正在进行的扫描，就调用 `startPickerAutoScan()`。首次打开先显示聊天记录/已有缓存；扫描完成后重新渲染并更新数量。「重新扫描」按钮也调用同一个函数，但不受 `autoSucceeded` 限制；已有扫描 promise 时复用该 promise，避免并发。
- 缓存与状态：
  - `pickerScanCache` 是当前页面内存中的 Map，key 为 `kind:name.toLowerCase()`；只保留在本次页面生命周期，不写 `localStorage`。
  - `getPickerItems(kind)` 每次把 `scanPickerItems()`（当前 DOM，包含聊天记录）与缓存合并、去重并按名称排序。
  - `pickerScanState` 保存 `scanning`、`promise`、`autoSucceeded`、`lastError`。成功一次后本页不再自动扫描；手动「重新扫描」仍会强制刷新。失败时在选择器中显示原因。
  - 扫描期间「重新扫描」按钮禁用并显示「扫描中…」；标题和列表来自合并结果。
- 扫描 DOM 流程（`scanSteamEmojiPanel`）：
  1. 记录当前焦点元素（`getDeepActiveElement`，会穿过 Shadow DOM）。
  2. 若 `getSteamEmojiTabInfo()` 为空，查找聊天输入区的表情包按钮并点击。`findSteamEmojiButton()` 从 `findComposer()` 返回的容器向上最多 4 层查找可见按钮：先按本地化标题集合（含中文「表情包」、若干英文别名）匹配，找不到时用 SVG path 签名兜底。
  3. 轮询等待面板可见（`waitForSteamEmojiTabs`）。真实面板标签是 `span[title]` 内含 `<svg>`；**每个标签在自己的 `role=button` wrapper 中**，不能按同一父元素分组。`getSteamEmojiTabInfo()` 现在在整个页面查找可见 `span[title]`，用本地化标签集合或 SVG path 签名识别「表情」「贴纸」。
  4. 面板根从识别到的标签向上找：最近的、不是 `role=button`、带 `tabindex`、且包含至少两个标签 span 的祖先。当前 Steam 面板根有 `tabindex="0"`，并带 React `onBlur`/`onKeyDown`。不能只用当前标签的 `closest('[tabindex]')`，那会拿到单个标签的 wrapper。
  5. 依次点击「表情」「贴纸」标签（每次点击前重新查询，防止 React 重渲染后旧节点脱离）；若只识别到一个分类，则点击面板根内所有可见标签。每次点击后由 `waitForSteamEmojiItemsToSettle()` 等待面板内可见 economy/emoticon/sticker 图片数量连续 3 次（每次 200 毫秒，最多 14 次）不变，再调用 `scanPickerItems()` 合并缓存。这样分类数据分批加载时不会在固定 600 毫秒时漏项。
  6. 关闭面板：向面板根派发 `focusout`（`bubbles` 为 true，`relatedTarget` 为扫描前焦点或 `document.body`）。Steam 面板根注册了 React `onBlur`（focusout 委托），会收起面板。尝试点击表情包按钮关闭会失败：面板打开时有一层全屏 click-catcher 盖在按钮上。若 focusout 没有关闭，则回退为聚焦面板根再 `blur()`；最后在合适时把焦点还给扫描前元素。
- 当前 Steam 的图标路径签名（heuristic，可能随更新变化）：
  - 表情 smiley path 前缀：`M18 3C15.0333 3 12.1332 3.87973`
  - 贴纸 path 前缀：`M8 4C5.79086 4 4 5.79086 4 8V27`
  - 代码中同时有中文、英文和若干其他语言的标签集合；如果 UI 语言和图标都变化，自动扫描仍会失败，必须保留手动填写和聊天记录后备。
- 计时与限制：`PICKER_SCAN_TIMING` 集中配置。正常可见窗口中，两次分类切换和关闭大约数秒；聊天窗口隐藏在后台时会被 Chromium 计时器节流显著拖慢（本次真实环境后台 200 毫秒计时器约 1 秒才触发），README 已提示保持窗口可见。扫描只在用户打开选择器时运行，不改变输入框、不发送消息，也不影响自动回复/持续发送队列。
- 既有行为保持不变：`scanPickerItems()` 仍是当前 DOM 扫描 API，未改签名；自动扫描只读当前页面。核心与注入器版本升级到 1.4.3。

**测试**

- `tests/rate-limit.test.mjs` 新增 Scenario E 和 fixture：
  - fixture 在测试页面上放模拟表情包按钮（标题「表情包」、SVG）、模拟面板（`tabindex=0`）、两个标签（各自在不同 wrapper 内，标题「表情」「贴纸」）、一个 focusout 关闭监听，以及按标签切换的测试图片。
  - Scenario E 设置一个规则（贴纸触发、表情回复），点击贴纸/表情字段的「选择」；断言自动打开面板、读取两个分类、关闭面板、模态显示来自两分类的缓存；关闭后再次打开贴纸字段，断言使用缓存且不重新打开面板。
- 结果：`tests/rate-limit.test.mjs` 30/30，`tests/auto-start.test.mjs` 4/4。
- 真实 Steam 验证（2026-12-22）：
  - 重启 watcher 并重新打开聊天窗口（没有使用 `Page.reload`）后，页面注入版本为 1.4.3。
  - 贴纸选择器显示 19 个贴纸；聊天记录 DOM 只有 1 个贴纸，合并集证明面板扫描生效。强制「重新扫描」时观察到点击「表情包」按钮和「表情」标签；聊天页在后台时计时器节流导致扫描较慢，最终完成。未向好友发送测试消息，也未点选表情/贴纸。
  - 验证中一次使用 `Page.reload` 重载聊天页后，Steam 聊天窗口变成空白页；关闭并通过好友列表重新打开后恢复。后续验证不要重载聊天页，应通过关闭/重新打开聊天窗口让 watcher 注入新版。
  - 聊天窗口的 DevTools URL 不一定是 `createflags=19`：曾先出现 `about:blank?...createflags=18`，随后同一个 target 加载 `steamloopback.host`；注入器按 `type=page` 探测并用 `.chatHistory` 判定，不要按 URL flag 过滤。游戏内悬浮聊天窗口会额外出现 `_uid<pid>`，默认不注入。
  - 测试期间曾关闭并重新打开多个聊天/好友窗口；当前状态以实际 Steam 窗口为准。核心能力由 watcher 自动重新注入，不需要手动执行命令。

**后续注意**

- 面板打开、分类切换和关闭依赖 Steam 当前 React 结构与事件；Steam 更新后要复查表情包按钮、标签标题/图标、面板根 `tabindex` 以及 focusout 关闭行为。
- 如果用户报告「选择器只有聊天记录」，先确认异步扫描是否已经完成，再检查 `getSteamEmojiTabInfo()` 对当前面板的识别结果；不要直接假设是会话记录缺失。
- 若以后希望减少后台等待，可把 fixture/真实环境中的等待改为 MutationObserver 驱动；当前实现选择简单的计时器轮询，受已说明的后台节流限制。

### 16. 1.4.4：规则命名/折叠、持续发送选择器、后台继续与限流自动恢复

**需求**

- 用户要求：持续发送界面的表情/贴纸字段增加和自动回复一样的选择按钮；自动回复规则可折叠、可命名；切换聊天后持续发送继续；连续发送被 Steam 拦截后不需要用户手动重新启动。

**规则命名与折叠**

- `normalizeRule` 新增 `name`（字符串，最多 120 字符）和 `collapsed`（布尔）。旧配置自动补为空名称和未折叠。
- `buildRuleCard` 标题行改为：折叠按钮（▾/▸，带 `aria-expanded`）、规则名称输入框（placeholder 为 `规则 N`）、启用复选框、删除按钮。规则内容放入 `.sar-rule-body`，`collapsed` 为真时设置 `hidden`。
- 名称输入通过 `data-model="rule" field="name"` 走 `applyModelUpdate` 保存；折叠按钮使用 `data-action="toggle-rule-collapse"`，点击后保存并重渲染目标卡。名称只用于界面和日志识别（`ruleLogLabel`），不参与匹配。
- 折叠状态会持久化，和规则一起导入/导出。

**持续发送选择器**

- `buildTargetCard` 的持续发送内容行在 `repeatSend.kind` 为 `emoticon` 或 `sticker` 时追加「选择」按钮，`data-action="open-picker"`、`data-scope="repeat"`。
- `openPicker` / `renderPicker` / `applyPickerSelection` 现在区分 `trigger`、`reply`、`repeat` 三种上下文；`repeat` 上下文不要求规则，直接读/写 `target.repeatSend.kind` / `value`。扫描缓存与自动扫描逻辑完全复用。

**切换聊天后继续发送（核心变更）**

- 1.4.4 不再以“当前聊天 == 目标聊天”作为持续发送的运行条件。
- 映射：见第 1 节。`getChatTabViewEntries()` 用 React fiber 中标签页/视图共有的唯一聊天 ID 配对；`findChatViewForTarget()` 要求目标唯一，否则返回 `null`。
- 隐藏视图的 composer：`findComposerInRoot(root)` 只在给定 `.chatWindow` 内找 `.chatEntry` 的 textarea，并沿父级找带按钮的容器；不要求元素可见。
- 发送：`sendReplyText` 新增 `viewRoot` 选项。传入时使用该视图的 composer，并在发送前后检查 `viewRoot.isConnected`，不检查当前活跃聊天。自动回复仍走原来的当前聊天路径和 `expectedKey` 检查。
- 队列：`pumpQueue` 对 repeat 任务通过 `findChatViewForTarget(target)` 取目标视图后再发送；自动回复任务仍在当前聊天切换时取消。`processRepeatSends` 用目标视图是否存在替代当前聊天检查；目标标签页关闭才停止任务。
- 启动：`startRepeatSend` 可以在目标标签页已打开但非当前激活时启动（只要 `findChatViewForTarget` 有唯一结果），仍要求总开关开启、目标启用、内容有效、不在限流冷却中。启动前先获取该目标自己的 Web Lock。
- 后台限流/失败检测：`backgroundErrorMonitors` 为每个活动持续发送目标的历史记录单独装 MutationObserver，基线为 attach 时已有错误；检测新增错误节点和 class 状态变化。这样即使目标标签页隐藏、当前窗口的活跃监听在另一个聊天，也能触发 `registerSteamSendFailure`。它与当前聊天 monitor 可能同时看到同一错误，但 `registerSteamSendFailure` 的 `now < blockedUntil` 早退保证只记一次退避。
- 兼容回退：如果找不到 `.chatWindow`（当前网页版/旧结构），`findChatViewForTarget` 对当前目标返回 `{ root: null, currentOnly: true }`，队列仍用原来的当前聊天发送；网页版切换聊天会停止持续发送。
- 安全取舍：不按标签顺序猜测；两个同名标签导致不唯一时任务停止。`getChatTabViewEntries` 的配对基于当前真实 Steam 的 fiber props 结构（2026-12 验证）。

**Steam 限流后自动继续**

- `registerSteamSendFailure` 不再调用 `stopAllRepeatSends`。它仍清空队列、清空 burst、增加失败次数、设置指数退避，并在日志中写“N 个持续发送任务将在冷却结束后自动继续”。
- `processRepeatSends` 在 `isSendBlocked()` 时直接跳过，不改变任务 `active`。`completeRepeatSendJob` 在结果成功时正常计数；如果限流 gate 已生效，任务保留而不是停止；非限流失败仍按原逻辑停止（例如输入框草稿、发送未成功、标签页关闭）。
- `tick()` 的 `expireSendGateIfNeeded` 稍后清 gate；高频 repeat timer 和下一次 `processRepeatSends` 会在冷却结束后继续到期任务。手动停止、总开关关闭、目标禁用/删除仍会立即清除任务，不会被自动恢复。
- UI：`repeatStatusText` 在 gate 激活时显示剩余秒数和“将自动继续”；后台任务会显示“后台持续发送中”；开始/停止按钮在限流期间仍显示“停止持续发送”（因为任务未清除）。
- 后台错误检测与自动恢复由 `tests/rate-limit.test.mjs` 的 Scenario F 覆盖。

**多窗口协调（Web Locks）**

- 原来的单锁 `leadership.heldKey/releaseFn/blockedKey` 改为：
  - `locks: Map<key, { release }>`、`pending`、`blockedKeys`。
  - `desiredLeadershipKeys()` 同时收集：当前激活聊天且启用/有可用规则或持续发送任务的目标 + 所有活动/正在启动的持续发送目标。
  - 一个窗口可同时持有当前自动回复聊天和多个后台持续发送聊天的锁；提供 `isLeadershipHeld` / `isLeadershipBlocked`。
  - `getLeadershipState()` 保留当前聊天的 `heldKey`/`blockedKey`，并新增 `heldKeys`/`blockedKeys`。
- 当前自动回复仍只在持有对应聊天锁时处理入站消息；持续发送在 `leadership.supported` 时必须持有目标自己的锁才入队。
- 已知风险：多把锁、并行持续发送和真实双窗口接管还没有在真实 Steam 中验证；headless 测试只验证单页面内的锁获取与后台发送。

**测试**

- `tests/rate-limit.test.mjs` 从 30 项扩展到 40 项：
  - Scenario D 更新：限流时 repeat 任务保持 active，冷却结束后自动恢复（不再断言“不恢复”）。
  - Scenario E 扩展：规则名称输入、折叠/展开、持续发送 picker（点击 `data-scope="repeat"` 并写入 `repeatSend.value`），并确认有两个 picker 之外新增的一个 repeat picker。
  - 新 Scenario F + `multiFixtureHtml`：两个 `.ChatTabs` 按钮、两个 `.chatDialogs > .chatWindow` 视图（一个 `display:none`）、React fiber stub（`props.tab`、`props.chatView`）、每个视图自己的 `.chatEntry` composer。步骤：在 Friend A 启动持续发送 → 用 helper 把活动聊天切到 Friend B → 断言消息继续写入隐藏的 A 视图且不写 B → 在 A 隐藏视图制造 Steam 失败 → 断言 gate 和任务 active → 把假时钟推进冷却 → 断言自动继续 → 停止后在 Friend B 激活状态下重新启动 Friend A 的后台任务，断言仍发往 A。该测试也覆盖 `backgroundErrorMonitors`。
  - `injectCore()` 兼容两个 fixture 的测试 helper；测试 server 增加 `/fixture-multitab` 路由。
- `tests/auto-start.test.mjs` 保持 4/4；该测试与版本/持续发送无关。

**真实 Steam 验证状态**

- 1.4.4 已重启本机后台 watcher，使其从当前项目目录载入 1.4.4 注入器。当前已打开的聊天窗口仍加载 1.4.3，需要关闭并重新打开该聊天窗口（不要用 `Page.reload`/F5）才会载入 1.4.4；重启 watcher 没有关闭或改动现有聊天窗口。
- 1.4.4 开发期间只做了只读实机探测：确认当前正常聊天页仍是 1.4.3，`.ChatTabs` / `.chatWindow` 各 1 个；通过 React fiber 探测确认标签 `props.tab.GetUniqueID()`/`GetTabName()` 与视图 `props.chatView.chat.unique_id/name` 能在真实页面取出且相同。确认 1.4.4 不向好友发送任何消息。
- 尚未在真实 Steam 的**多标签页**窗口中启动持续发送（当前真实聊天窗口只有一个标签；为构造多标签需要新增/关闭聊天标签，可能打扰正常会话，未执行）；后台发送、后台失败检测和自动恢复由 headless Scenario F 覆盖。
- 1.4.4 未通过真实 Steam 触发限流验证自动恢复（与之前版本一致，避免对真实好友刷屏）。

### 17. 1.4.5：多条规则同时触发与可折叠持续发送

**需求**

- 用户反馈：“当两个自动回复同时出现时只会触发第一个”。在确认选项后，用户明确指的是**同一条消息同时命中多条自动回复规则**，希望所有命中的规则都各自发送回复；不是指连发保护合并消息。
- 同时要求把监听对象卡片里的「持续发送」区域也做成可折叠。

**规则匹配从“第一条”改为“所有命中”**

- 删除 `findMatchingRule`（返回第一条），改为 `findMatchingRules(target, message)`：按规则从上到下的顺序返回所有 `enabled !== false && matchRule(...)` 的规则。禁用的规则不参与。
- `handleIncomingMessage`：
  - 获取领导权前先确认存在匹配规则；
  - 获取领导权后重新检查当前聊天和规则（与旧逻辑一致），再调用 `scheduleRepliesForMessage(currentTarget, message)`。
  - 不再在拿到规则时就因某一条规则的回复为空而终止；改为逐条跳过空回复并继续其他规则。
- 新增/替换的队列函数：
  - `enqueueRuleReplies(target, message, mergedCount)`：遍历该消息的全部匹配规则，`formatReply` 为空的规则写 warn 日志并跳过；有效规则按顺序写一条 `match` 日志并 `enqueueReply`。每条规则各产生一个队列任务，共享 `MAX_QUEUE`、回复冷却和 sendGate。
  - `queueBurstReply(target, message)`：沿用原连发保护缓冲区；只把消息合并成一“轮”，仍把 `count` 累加。
  - `scheduleRepliesForMessage(target, message)`：关闭连发保护时立即调用 `enqueueRuleReplies`，开启时进入 burst。
  - `flushBurstReply`：冷却/静默期结束后，用最后一轮消息重新取 `findMatchingRules`，再调用 `enqueueRuleReplies`。因此 v1.4.5 起“连发保护”只减少消息轮次，不会把同一条消息命中的多条规则再合并成一条回复。
- 日志：每条命中的有效规则各产生 `match` 和后续 `ok`；如果多条规则命中，同一条消息会有多条规则命中日志。空回复警告也按规则逐条记录。
- 风险：多条「任意消息」规则会放大发送数量，可能更快触发 Steam 限流。UI 帮助、README 和规则提示已明确警告；仍保留回复冷却、连发保护、共享队列和失败退避，不提供绕过。`MAX_QUEUE` 仍为 30，队列满时会丢弃超出的任务并记录警告。
- API 兼容：`matchRule(message, rule)`、`formatReply`、配置字段未改；没有对外暴露 `findMatchingRule`。已有规则 ID、名称、折叠状态、启用状态保持。

**持续发送区域折叠**

- `normalizeRepeatSend` 新增 `collapsed`（布尔，默认 `false`），与 `kind/value/intervalMs` 一起保存，导入/导出保持。
- UI：`buildTargetCard` 的「持续发送」块：
  - 标题行左侧新增折叠按钮 `data-action="toggle-repeat-collapse"`，用 ▾/▸ 表示展开/折叠，并设置 `aria-expanded`；
  - 开始/停止按钮仍留在标题行，折叠后仍可直接操作；
  - 内容、间隔、提示和状态行放入 `.sar-repeat-body`，`collapsed` 时设置 `hidden`；
  - 根块增加 `sar-repeat-collapsed` 类，去掉折叠状态下的底部多余留白。
- 用户通过 `onUiClick` 的 `toggle-repeat-collapse` 分支切换状态并 `saveConfigNow()` + `renderTargets()`。
- 折叠状态不参与规则匹配；`repeatSends` 运行时任务不受折叠影响，折叠时仍在后台继续发送。

**测试**

- `tests/rate-limit.test.mjs` 从 40 项扩展到 44 项：
  - Scenario A 新增“两条启用规则 + 一条禁用规则”：`mergeBursts=false` 时单条消息实际发送 `Multi A`、`Multi B` 两条，禁用规则不发送；`mergeBursts=true` 时两条连续消息合并为一轮，但仍各发送 `Multi A`、`Multi B` 一次。
  - Scenario E 新增持续发送折叠/展开断言：`repeatSend.collapsed`、`.sar-repeat-body.hidden`、`.sar-repeat-collapsed`、开始/停止按钮仍存在；展开后恢复。
- 结果：`tests/rate-limit.test.mjs` 44/44，`tests/auto-start.test.mjs` 4/4。
- 测试健壮性：无头浏览器等待 DevTools 端口的超时从 10 秒提高到 30 秒，自动启动菜单子进程超时从 20 秒提高到 30 秒，减少 Windows 高负载时测试引擎启动慢导致的误报；两项测试分别在单独运行时均通过。
- 实机部署状态（2026-12-22）：后台 watcher 已重启为读取 1.4.5 注入器，自动启动和调试标记仍保持开启；当前真实聊天窗口仍加载 1.4.4，需要用户关闭并从好友列表重新打开（不要按 F5）才会载入 1.4.5。没有向真实好友发送消息；没有在真实页面启用多条规则或触发多条规则发送。若希望多条规则都生效，需要用户在面板中勾选每条规则的「启用」；本次没有代用户改动配置。

### 18. 1.4.6：后台计时器节流导致发送队列积压、漏回复

**用户报告与现场诊断**

- 用户报告“实际使用过程中发现脚本会出现不能回复对方的情况”。现场实机只读检查（无发送测试消息）发现：
  - 页面注入版本为 1.4.5；聊天窗口在检查期间一度处于 `document.visibilityState === 'hidden'`。
  - 在后台状态下，页面 `setTimeout(50)` 实测约 1 秒才回调（同一会话另一个聊天页面后台时 50ms 约 244ms）；Worker 内 `setTimeout(50)` 约 54ms，MessageChannel 连续 50 次往返约 0ms。
  - 一次后台期间日志出现 `发送队列已满（30 条），忽略来自 … 的一条消息` 的连续警告，同时匹配（`match`）日志继续产生、回复成功（`已回复`）日志长时间停止；窗口恢复到可见后，队列入队/发送恢复，说明是后台页面短计时器被 Chromium 节流导致发送队列处理变慢，不是固定死锁。 
  - 日志另有一次 Steam 发送失败/限流记录（失败次数 1，约 60 秒后自动结束）和队列已满警告。Steam 限流是账号级保护，冷却期间收到的新消息按设计忽略；持续发送当时还存在活动任务。这两项会增加发送压力，但不是“队列已满”警告的直接原因——队列满期间没有新的 Steam 失败日志。
- 关键的本地处理链路使用大量 50/100/150/250ms 的 `sleep`：`sendReplyText` 的发送按钮检测、发送后清空检测、队列冷却和连发静默等待。后台页面中这些短延时被放大后，两个规则任务会把队列推到 30 条上限，后续消息被丢弃，用户看到“有时不能回复”。

**实现**

- `createThrottleSafeSleep()` 提供一个模块级 `sleep()`：
  - 首次需要等待时创建 Blob Worker（`self.onmessage` 中 `setTimeout` 后回传 id），主线程只负责 Promise/Map；
  - Worker 不可用（CSP、环境限制、加载失败）时回退到页面 `setTimeout`；
  - Worker 出错时终止、释放 object URL，并结束所有待等待 Promise，保证已有流程不被拖死；
  - 这是纯等待调度，不发送消息、不读写聊天内容。
- 连发保护从 `setTimeout/clearTimeout` 改为 Worker 计时：
  - `burstReplies` 增加全局递增的 `revision`，同一目标的新消息会更新 revision 并重新调度；旧等待即使延后唤醒，也因 revision 不匹配而不会错误触发新 burst；
  - `scheduleBurstFlush(targetId, delay, revision)` 用 `sleep` 后在回调中再次验证 burst 和 revision，再调用 `flushBurstReply`；
  - `clearBurstReplies`/`dropBurstReply` 只清 Map，worker 等待自然失效。
- 所有原有 `sleep` 调用（发送、队列、表情包扫描等）都因此改用 Worker 计时。`addLog` 的日志保存/渲染、主 tick、持续发送 `setInterval` 仍使用页面计时器；它们在后台仍可能被节流，但不在自动回复每次发送的关键等待链上。
- 结果：隐藏/最小化窗口时自动回复的发送等待和连发静默窗口不再依赖页面短计时器，队列可在后台继续消耗，不会因为每秒只能回调几下的页面计时器而积满 30 条。

**测试**

- `tests/rate-limit.test.mjs` 原 Scenario A 增加一项：“background timer throttling does not stall the auto-reply queue”：
  - 在页面内把 `window.setTimeout` 替换为所有延时都放大到 5000ms 的包装，再注入一条会命中两条规则的 incoming 消息；页面主线程的短计时器若仍参与关键等待，4 秒内不会完成发送。
  - 预期 Worker 计时让连发静默（1.5 秒）和发送等待继续正常工作，4 秒内 `Multi A`、`Multi B` 两条回复都完成；测试结束后恢复 `window.setTimeout`。
  - 测试通过验证当前实现确实使用了 Worker 计时，且发送链路不再依赖页面短计时器。
- 结果：`tests/rate-limit.test.mjs` 45/45、`tests/auto-start.test.mjs` 4/4。
- 限制：没有在原真实 Steam 页面里构造一条真实入站消息来完整复测“隐藏窗口下自动回复”（会涉及真实好友消息）；只用真实页面测量了计时器行为并用无头 fixture + 页面计时器注入模拟了节流。Worker 自身在真实隐藏页面上的 50ms 计时实测为 54ms（另一个未注入的 Steam 聊天窗口）。

**部署与后续**

- 核心/注入器已升级到 1.4.6，后台 watcher 已重启为读取 1.4.6 注入器；当前已打开的聊天窗口仍加载 1.4.5，需要关闭并从好友列表重新打开（不要按 F5）才会载入 1.4.6。重新打开窗口会清空页面内的 `repeatSends` 运行时状态；诊断期间曾有一个持续发送任务在运行，最终检查时已停止，如果重开时仍有任务运行，需要在重开后重新点击开始。 
- Steam 限流导致的冷却仍按既有规则处理：冷却期间的新消息不补发；如果总发送量持续过高（例如同时运行多条规则、很短冷却、持续发送和自动回复同时开启），仍可能触发 Steam 限流。1.4.6 只修复本地发送队列被后台计时器节流的问题。
- 可选的后续改进：把主 `tick` 与持续发送高频调度也改为 Worker 计时，进一步降低后台窗口下的调度延迟；如果要支持“限流冷却期间收到的消息在冷却后补发”，需要单独设计队列与防刷策略，不能简单照做。

### 19. 1.4.7：对话对象卡片可折叠

**需求**

- 用户要求给“对话对象分支”增加折叠功能，像持续发送区域、规则卡片左侧一样放一个小三角。
- 目标是收起整个对话对象（target）的内容，方便有多个监听对象时整理列表，而不是只折叠规则或持续发送子区域。

**实现**

- `normalizeTarget` 新增 `collapsed`（布尔，默认 `false`）。旧配置自动补成展开；该字段随配置保存和导入导出。
- `buildTargetCard`：
  - 根节点在折叠时加 `sar-target-collapsed`；
  - 标题行最左侧新增按钮 `data-action="toggle-target-collapse"`，使用 ▾/▸ 和 `aria-expanded`，标题 `展开对话对象`/`收起对话对象`；
  - 标题行保留监听对象名称、当前聊天标记、启用开关和删除按钮；
  - 回复冷却、连发保护、持续发送区域、规则列表、`+ 添加规则` 按钮全部放入 `.sar-target-body`，折叠时设置 `hidden`；
  - CSS 在折叠时去掉标题行底边框。
- `onUiClick` 新增 `toggle-target-collapse` 分支：切换 `target.collapsed`，`saveConfigNow()` 后 `renderTargets()`。
- 折叠只影响显示，不改变自动回复、持续发送或跨窗口锁的运行状态；对象隐藏时仍照常工作。
- 与现有 UI 的关系：规则卡片自己的三角折叠规则内容，持续发送区域自己的三角折叠其设置，对话对象标题行三角折叠整张对象分支。

**测试**

- `tests/rate-limit.test.mjs` Scenario E 新增两项断言：
  - 点击对话对象标题行的折叠按钮后，配置 `targets[0].collapsed=true`、`.sar-target-body.hidden=true`、根节点含 `sar-target-collapsed`，同时标题行仍然存在、删除按钮仍可见；
  - 再次点击后恢复展开、配置回到 `collapsed=false`、body 不再隐藏。
- 结果：`tests/rate-limit.test.mjs` 47/47、`tests/auto-start.test.mjs` 4/4。
- 实机部署状态：后台 watcher 已重启为读取 1.4.7 注入器，自动启动和调试标记仍开启；检查时没有已打开的聊天窗口，打开或重新打开聊天窗口后会自动注入 1.4.7。未在真实聊天窗口中点击验证折叠交互。

### 20. 1.4.8：多聊天同时监听与跨窗口配置同步

**需求与诊断**

- 用户报告“脚本实际上只能对一个对话框生效，同时有多个对话框就无法生效”，并确认两种情况都要支持：
  - 同一个 Steam 聊天窗口里的多个聊天标签页，包括后台标签页；
  - 多个独立的 Steam 聊天窗口（每个窗口一个聊天）。
- 1.4.7 的限制：
  - `monitor` 只有一个，`ensureMonitoring` 只挂到当前可见的 `.chatHistory`；`onHistoryMutations` 发现历史不可见或当前聊天变化时重新挂载，因此后台标签页的消息不会触发自动回复。
  - `handleIncomingMessage`、`flushBurstReply` 和 `pumpQueue` 的自动回复路径都要求目标等于当前聊天，发送时也不传 `viewRoot`；发到后台标签页的基础设施此前只用于持续发送。
  - 每个页面只在加载时读一次 `localStorage` 配置，没有监听 `storage` 事件。多个独立窗口如果在配置修改前已经打开，会继续使用旧配置，表现为只有其中一个窗口能识别监听对象/规则。
- 补充检查：当时真实 Steam 只有一个主聊天窗口（以及一个同好友的 overlay 页面，overlay 仍按设计跳过），且该主窗口只有一个标签页。因此无法在当前真实会话中直接验证多标签/多主窗口，改用无头双标签 fixture 和双页面窗口 fixture 验证。

**实现**

- 将单个 `monitor` 改为 `historyMonitors`（按 `.chatHistory` 元素索引的 Map）：
  - `ensureMonitoring()` 遍历已启用监听对象，用 `findChatViewForTarget()` 找到每个目标当前打开的目标视图（当前标签页、后台标签页或独立窗口里的当前聊天）；对每个视图的 `.chatHistory` 各挂一个 MutationObserver。
  - 监听对象即使暂时没有可用规则也保持基线监听；规则/开关稍后启用时不会把已存在消息误判为新消息。配置关闭时卸载监听，重新开启时重建基线。
  - 监听器只在新历史首次挂载时建立基线；之后不再因标签页切换到后台而卸载/重挂。历史大量新增仍会重新建立基线，避免把加载历史当成新消息。
  - 消息处理时传 `targetId` 而不是从当前聊天反查目标；仍按目标分别做连发保护、冷却和 Web Lock 协调。
  - 发送失败检测也按每个目标监听器各自维护 `seen/errorSeen`，后台标签页发送失败会进入统一 sendGate。持续发送原有的后台错误监听保持不变，可能和自动回复监听重叠，但 sendGate 会在第一次失败后拦截后续重复记录。
- 锁与发送路径：
  - `desiredLeadershipKeys()` 改为遍历 config.targets，为所有已打开且可用规则或正在/准备持续发送的目标获取锁；一个窗口现在可以同时持有多个后台自动回复聊天的锁。
  - `flushBurstReply` 和 `pumpQueue` 对自动回复也解析目标视图；存在 `.chatWindow` 视图时用 `viewRoot` 直接操作后台输入框/按钮，不再要求目标为当前聊天；目标视图关闭或不可用时取消队列任务。
  - `sendReplyText` 原有 `viewRoot` 路径直接复用（1.4.4 为持续发送建立）。自动回复切标签页时已排队回复不再写“当前聊天已切换”而取消，而是发送到原目标标签页。
- 跨窗口配置同步：
  - 监听 `window` 的 `storage` 事件；当其他窗口写入 `CONFIG_KEY` 时，解析并替换内存配置，停止因目标被删除/禁用而失效的持续发送（其他规则变化不打断仍在运行的任务），重绘 UI、重新挂载监听、协调锁。
  - `saveConfigNow()` 在写回配置后立即调用 `ensureMonitoring()`，让规则/对象变更和 API 配置更新尽快生效；`scheduleSave` 的文本编辑路径仍由下一秒 tick 兜底。
  - 多窗口配置同步依赖同源 storage 事件；如果窗口处于不同存储分区（如 overlay），配置不会共享。当前仍默认跳过 overlay，避免同一个好友在两个界面重复回复。
- 仍存在的边界：
  - 没有打开的聊天无法接收消息；监听对象只对已打开的聊天标签页/窗口生效。
  - 限流退避仍是页面级，跨窗口不共享；多窗口同时以较高速率发送时仍可能触发 Steam 账号级限流。
  - 多个独立窗口里的配置通过 `storage` 事件同步，但如果运行时混有旧版窗口，旧版不会参与同步或文档中描述的多聊天监听。
  - Steam 页面切换标签页/加载历史时仍依赖 DOM 与 React 挂载属性；映射无法唯一识别目标时不会盲猜发送目标。

**测试**

- `tests/rate-limit.test.mjs` 新增 Scenario G（同一个聊天窗口两个标签页）5 项：
  - 两个已打开标签页都获得目标锁（说明都进入监听）；
  - 打开前已有的历史消息不触发回复；
  - 当前激活 Friend A 时，后台 Friend B 的新消息自动回复且发到 B 视图；
  - 切换到 Friend B 后，后台 Friend A 的新消息仍能自动回复；
  - 后台 A 发送失败会触发 Steam 退避。
- 新增 Scenario H（两个独立页面/聊天窗口）3 项：
  - 在窗口 A 调用 API `setConfig` 后，窗口 B 通过 `storage` 事件得到相同的两个监听对象；
  - 把窗口 A 带到前台时，窗口 B 仍自动回复自己的聊天；
  - 把窗口 B 带到前台时，窗口 A 仍自动回复自己的聊天。
  - 双窗口使用真实浏览器级 `Target.createTarget` 创建第二个页面，并注入同一核心脚本；两页共享同源 storage/Web Locks。这验证了“多个独立窗口”的协作路径，但不等同于 Steam CEF 中两个真正的主客户端窗口。
- 结果：`tests/rate-limit.test.mjs` 55/55、`tests/auto-start.test.mjs` 4/4 通过。
- 由于没有在真实 Steam 中打开多标签或多主窗口，实机验证只确认当前脚本状态；需要用户重新打开聊天窗口加载 1.4.8 后再做实际多窗口使用验证。

**部署**

- 后台 watcher 已重启为读取 1.4.8 注入器，自动启动和调试标记仍开启；当前已打开的主聊天窗口仍加载 1.4.7（单标签页），另有同好友 overlay 页面（默认跳过）。需要关闭并从好友列表重新打开所有聊天窗口（不要按 F5）才会载入 1.4.8；重开会清空页面内的持续发送运行时状态。
- 真实 Steam CEF 只读探测确认多个 `steamloopback.host` 页面共享 `localStorage`，测试键的 `storage` 事件可以跨页面送达。真实主窗口多标签页或第二个主聊天窗口未在该会话中出现，因此多聊天端到端未做实机验证。没有主动向真实好友发送测试消息。

## 配置与存储

页面 `localStorage` 键名：

- `steamAutoReply.config.v1`
- `steamAutoReply.logs.v1`

注入器/自动启动文件：

- `%APPDATA%\SteamAutoReply\settings.json`：`autoStartWithSteam`、`port`、`updatedAt`、`steamDebugMarkerManaged`、`steamDebugMarkerPath`
- `%APPDATA%\SteamAutoReply\watcher.json`：后台监听进程的 PID/端口/启动时间；进程退出时删除
- `%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup\SteamAutoReply.vbs`：登录时隐藏启动后台监听的启动项
- 测试覆盖路径：`STEAM_AUTO_REPLY_DATA_DIR` 和 `STEAM_AUTO_REPLY_STARTUP_DIR` 环境变量可把上述数据/启动目录指向临时目录；`STEAM_AUTO_REPLY_TEST_SKIP_WATCHER=1` 可在测试菜单逻辑时跳过后台进程实际启动

配置结构示例（经 `normalizeConfig` 规整后）：

```json
{
  "version": 1,
  "enabled": false,
  "targets": [
    {
      "id": "target_xxx",
      "key": "name:好友昵称",
      "name": "好友昵称",
      "enabled": true,
      "collapsed": false,
      "cooldownMs": 2000,
      "mergeBursts": true,
      "repeatSend": {
        "kind": "text",
        "value": "循环发送的内容",
        "intervalMs": 60000,
        "collapsed": false
      },
      "rules": [
        {
          "id": "rule_xxx",
          "name": "规则名称",
          "collapsed": false,
          "enabled": true,
          "trigger": {
            "kind": "text",
            "mode": "contains",
            "value": "在吗",
            "ignoreCase": true
          },
          "reply": {
            "kind": "emoticon",
            "value": "steamhappy"
          }
        }
      ]
    }
  ]
}
```

- `trigger.kind`：`text` | `emoticon` | `sticker` | `any`
- `reply.kind`：`text` | `emoticon` | `sticker`
- `trigger.mode`：`contains` | `equals`（仅文本有意义）
- `any` 触发不需要 `value`，`value` / `mode` / `ignoreCase` 会被保留但忽略
- `mergeBursts`：默认 `true`；开启时 1.5 秒内的连续命中消息合并为最后一轮，1.4.5 起这一轮中每条命中的启用规则各生成一条回复；关闭后每条命中消息分别进入队列，并按各自命中的全部启用规则发送（不推荐与「任意消息」同时关闭）
- `target.collapsed`：对话对象卡片折叠状态，默认 `false`；为真时隐藏该对象的回复冷却、连发保护、持续发送、规则列表和添加规则按钮，只保留标题行（名称、当前聊天标记、启用开关、删除按钮和折叠箭头）。
- `rule.name`：规则显示名，最多 120 字符，默认空字符串；只影响 UI/日志，不参与匹配。`rule.collapsed`：规则卡片折叠状态，默认 `false`。
- `repeatSend`：持续发送设置；`kind` 为 `text` | `emoticon` | `sticker`，`intervalMs` 归一化到 300–86,400,000，默认 60,000；`collapsed` 为持续发送区域折叠状态，默认 `false`；旧配置缺少时自动补为文本/空内容/60 秒/未折叠。`repeatSend` 是配置，运行状态不在配置里，也不持久化。
- 每条规则最多 100 条，每个配置最多 100 个监听对象（规范化时截断）
- 导入配置会强制暂停总开关，并停止当前已运行的持续发送/队列

## 页面内调试 API

页面上下文中有 `window.__SteamAutoReply`，方便继续测试：

```js
window.__SteamAutoReply.version
window.__SteamAutoReply.getConfig()
window.__SteamAutoReply.setConfig(config)
window.__SteamAutoReply.getChatInfo()
window.__SteamAutoReply.parseMessageElement(element)
window.__SteamAutoReply.matchRule(message, rule)
window.__SteamAutoReply.formatReply(reply)
window.__SteamAutoReply.scanPickerItems()
window.__SteamAutoReply.sendReplyText(text, { expectedKey, timeoutMs })
window.__SteamAutoReply.getLogs()
window.__SteamAutoReply.getLeadershipState() // { supported, heldKey, blockedKey }
window.__SteamAutoReply.getSendGateState() // { blocked, blockedUntil, remainingMs, failures }
window.__SteamAutoReply.getRepeatSendStates() // [{ targetId, targetName, active, sentCount, nextAt, stopReason }]
```

注意：

- `setConfig` 会立即替换配置并写入 `localStorage`，同时停止当前所有持续发送；测试后要恢复。
- `sendReplyText(text, { expectedKey, timeoutMs })` 会真的操作输入框并点击发送；若要做无副作用测试，需要拦截点击/Enter（注意恢复）。1.4.4 内部还可传 `viewRoot`（隐藏目标聊天视图的 `.chatWindow` 元素）以发送到后台标签页，但这不是稳定的外部 API。
- `getLeadershipState()` 在 1.4.4 起还返回 `heldKeys` 和 `blockedKeys`；`heldKey`/`blockedKey` 仍表示当前激活聊天是否持有/被占用。
- 这些 API 不是承诺稳定的公开接口；如果重新设计内部结构，可以调整。

此前的临时 CDP 探针和真实聊天内容数据已从交付物中删除。可重复运行的回归测试在 `tests/rate-limit.test.mjs` 和 `tests/auto-start.test.mjs`（均不向真实好友发送消息，自动启动测试不修改真实启动目录）；如需调试真实注入，可用注入器的 `--once` 参数。

## 建议的下一步

1. **真实发送端到端验证**：用第二账号/小号，在文本/表情/贴纸/任意消息触发 × 三种回复类型上分别测试；重点验证一次入站消息实际只产生一条回复（1.1.1 修复后）、`/sticker <type>`、表情 `:name:`、多行文本、发送后输入框清空与日志正确、1.2.0 的连发保护，以及 1.4.0 持续发送在真实 Steam 中的成功/失败路径。不要在真实好友聊天中故意刷屏触发限流。
2. 继续扩展现有自动化测试（`tests/rate-limit.test.mjs` 已覆盖连发保护、失败退避、表单双提交、持续发送、规则命名/折叠、后台上限流和后台持续发送；`tests/auto-start.test.mjs` 已覆盖控制台、自动启动和调试标记）：解析、匹配、格式化、名称解析、任意消息、重复节点、两窗口协调、全局开关关闭持续发送等纯函数/DOM 逻辑还可以加入同一个无头浏览器 fixture。真实 Steam 多标签页、双窗口接管和多把锁的并发路径优先补测。
3. 用真实 Windows 注销/重新登录流程验证当前已启用的自动启动（当前机器已启用；先确认测试后要恢复为用户期望的自动启动状态），并在一台 Steam 安装在 `Program Files` 且没有直接写权限的 Windows 账户上验证 UAC 创建/移除 `.cef-enable-remote-debugging`。测试不要在真实好友聊天中刷屏。
4. 对多标签页、群聊、好友改名、非中英文 UI 做回归。
5. 实际测试浏览器用户脚本路径（Tampermonkey/Violentmonkey），确认不同站点 CSP 下 Shadow DOM 样式与 Web Locks 能正常工作。
6. 若 Steam 更新后失效：用 DevTools 检查 `.ChatTabs`、`.chatHistory`、`.ChatMessageBlock`、`.msgText`、`ChatMessageErrorSending`、发送按钮的当前结构，更新 `getActiveHistory` / `parseMessageElement` / `findComposer` / `findSendButton`。
7. 考虑可选增强：非活动标签的消息监听（可能需要协议层或轮询聊天列表，难度更高）、更多语言的发送按钮标签、旧版本窗口的自动刷新/迁移提示。
8. 把 1.2.0 的发送退避同步到其他聊天窗口/网页版（例如用 `localStorage` 存 `blockedUntil` 或 `BroadcastChannel`），解决账号级限流但页面级退避的限制。
9. 1.4.4 已实现“切换聊天标签页后在后台继续”和“限流冷却后自动恢复”；若以后还要让持续发送在重启后继续，或增加“仅在当前聊天发送/切换时暂停”的选项，必须作为显式配置设计，并保留最低间隔和限流自动恢复策略；不要默认关闭现有的限流保护。
10. 公开发布前补充许可证（当前没有 `LICENSE`），并确认没有把个人 Steam 路径、好友显示名或聊天日志带进提交记录/发布包（当前交付物文件已做检索，未见真实用户名、设备名或好友显示名；测试和文档使用的都是通用/临时名称）。

## 参考资料

- Steam 启动参数 `-cef-enable-debugging`：<https://developer.valvesoftware.com/wiki/Command_line_options_(Steam)>
- Steamworks InstallScripts 文档（面向游戏安装，不是 Steam 客户端启动钩子；自动启动方案改用 Windows 启动项 watcher）：<https://partner.steamgames.com/doc/sdk/installscripts>
- `.cef-enable-remote-debugging` 标记和 CEF 8080 端口的社区资料（该标记让 Steam 正常启动也开放调试端口；1.4.0 在用户明确开启自动启动时创建，关闭时清理本工具创建的部分）：<https://github.com/jpietek/PenguinBurner/commit/0ee24f2a4586a1eace19b9e77271ab59aa18b1ef>
- Steamworks EResult 文档（`k_EResultRateLimitExceeded = 84`，临时频率限制）：<https://partner.steamgames.com/doc/api/steam_api>
- steam-client-rs 在聊天 `RateLimitExceeded` 时退避 60 秒的实现（1.2.0 首次退避取 60 秒的参考）：<https://docs.rs/steam-client-rs/latest/src/steam_client/client/steam_client.rs.html>
- node-steam-user 的 SteamChatRoomClient/BBCode 解析说明：<https://github.com/DoctorMcKay/node-steam-user/wiki/SteamChatRoomClient>
- Steam Client Beta 关于 `/sticker` 行为的讨论：<https://steamcommunity.com/groups/SteamClientBeta/discussions/0/3106891514122271258/>
- 通过 CDP 检查 Steam 客户端的工具与文档（思路参考）：<https://github.com/kmturley/steam-debug>
- Web Locks API（多窗口回复锁）：<https://developer.mozilla.org/en-US/docs/Web/API/Web_Locks_API>
- Steam 网页版聊天入口：<https://steamcommunity.com/chat/>
