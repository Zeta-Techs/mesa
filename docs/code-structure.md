# 代码地图（源码逐文件注释）

> 2026-09-22 自 AGENTS.md「代码结构」整节迁入（原文未改）。
> **改源文件前在本文件 Grep 该文件名，读它的条目**（不必通读全图）——条目里是职责边界、红线和双端镜像口径，不是目录装修。
> 迁移新文件进本图时保持在 AGENTS.md 时代的老规矩：一行职责 + 只在非显而易见处写注释。


```
docs/                        # 架构方案 + 九 CLI 适配参考（规格）
  conventions/               # 主题化约定细则（改动对应领域前必读，见「关键约定」索引）
src/                         # 前端 React + TS + Tailwind v4（vite 插件接入）
  pages/                     # 侧栏八页 + 运行页：专家团（内部 id workbench，P1w 取代旧工作台） 项目⛁（workspaces，v3.92 起 UI 页名「项目」） 运行⌨（terminal） 对话◔ 连接⇄（profiles） 技能✦ MCP⌗ 用量◫（stats） 设置⛭
pages/ExpertTeamsPage.tsx    # 模板库页（P1w §25，挂载在 page==="workbench"）：顶部首次使用引导（0 项目时显）＋左列研究流程 / 岗位协作（TeamCard：名字、一句用途、步骤链，选中只靠描边）/ 我的任务（复用 MyPacksSection）＋右栏模板详情（一行概况 teamStatLine、投稿返修开关、步骤分工点开看交付与待办、审稿人只读、贯穿全程设定、可折叠边界、所需工具）＋底部「用这个模板开项目」（openNewProject 带 teamId）与「用到已有项目」三个按钮（TeamActionModals）（tests/expert-teams-ui.test.ts）
pages/McpPage.tsx          # MCP 页（matrix §10 调研落地）：五列网格清单（名称｜类型｜配置｜分发｜行内操作＋启用开关，列模板 MCP_GRID 表头与数据行共用）＋添加/编辑弹层（stdio 命令/参数与 remote url/headers 两形态、env/headers 键值对编辑、${VAR} 密钥引用不落明文）＋内置预设（MCP_PRESETS，含 Blender 本机探测 applyBlenderMcpProbe 与 setup 步引导不代装）＋行首健康状态点（未检测不渲染；清单沉淀的上次结果带「上次检测」前缀与实时结果区分）＋收编候选（discover_mcp_servers，相对路径命令收编时后端先落绝对路径）。分发只写用户级（项目级有审批闸）；展示纯逻辑全在 mcp-display.ts。唯一挂载 App.tsx page==="mcp"（懒加载）
pages/ProfilesPage.tsx     # 连接页：按 agent 分组的连接清单（五列：名称｜端点｜模型｜状态｜操作；组折叠记 localStorage ccode.profiles.collapsed，空组默认折叠；状态列/标记胶囊/诊断在组件内）＋添加/编辑连接整页面板 ProfileModal（PagePanel，2026-11-01 由弹层改来；导出供 UI 测试挂载）＋官方账号登录/登出引导（登出走 CLI 自己的 logout、Mesa 不删 auth 文件）＋三层验证 ValidationDialog、启动计划预览 PreviewDialog、「设为全局默认」GlobalWritePreviewDialog（脱敏预览）→ GlobalApplyDialog＋漂移检查 check_global_drift 组头胶囊＋CLI 安装与更新（check_agent_updates、winget 安装帮助、interactiveTui 自更新经 update-routing 开终端）＋导入导出 v2；网关库 GatewayLibrary（同为整页面板，与 ProfileModal 层层返回）与出图模型 ImageGenPanel 唯一挂载在本页（页尾）。行状态纯逻辑在 profile-connection-ui.ts。唯一挂载 App.tsx page==="profiles"（懒加载）
pages/SettingsPage.tsx     # 设置页：左导航＋分区内容，SETTING_NAV 十四档顺序即导航顺序（id 与 settings-search.ts SettingSectionId 一一对应，搜索命中经 CommandPalette / settingsSectionReq 深链定位分区）；通用排版积木与外观/顶栏/依赖体检子块抽在 components/SettingsPrimitives.tsx，快捷键录制/终端 Shell/一键卸载/自定义运行时抽在 components/SettingsHotkeysAndRuntime.tsx，「用量与预算」分区抽在 components/SettingsStatsBudgetSection.tsx，「数据与存储」本机占用与研究历史分区抽在 components/SettingsStorageSection.tsx；调色板/聊天排版/罩色等与 settings.rs KNOWN_* 白名单逐表镜像——加选项两头同步，否则静默回落。唯一挂载 App.tsx（支持聊天层悬浮大窗 modal 与整页 page）；「更新与关于」分区是应用更新安装入口（更新提示本体走收件箱 update:）
components/SettingsPrimitives.tsx # 设置页通用排版积木与独立外观子块（2026-12-08 自 SettingsPage.tsx 拆出）：SubHeading / Card / CardRow / Row / RowGroup / groupRows 版式原子，ColorChip / ThemeTile / TerminalPreview / AppIconPicker 外观预览件，DepStatusLine 依赖体检单行与 NoticesOverlay 开源许可浮层，TopbarQuickActionsSettingsCard 顶栏快捷操作排序与开关卡
components/SettingsHotkeysAndRuntime.tsx # 设置页快捷键与运行时管理子块（2026-12-08 自 SettingsPage.tsx 拆出）：HotkeyCapture / HotkeysSection 窗口级互斥快捷键录制与冲突校验、TerminalShellRow 本机可用 Shell 选择、UninstallRow 二次输原名确认卸载、CustomRuntimeBlock 自定义 Runtime 增删改表单
components/SettingsStatsBudgetSection.tsx # 设置页「用量与预算」分区与持久编辑状态控制器（useSettingsStatsBudget / SettingsStatsBudgetSection，自 SettingsPage.tsx 拆出）：汇率、每日花费安全上限启用开关与金额分离校验（防非法/空值误解除上限、回车失焦合并单次保存）以及自定义定价表格按请求代次与编辑版本锁防异步覆盖
components/SettingsInputRows.tsx # 设置里的输入行（2026-12-24）：发送键（SendKeyRow，聊天分区）、听写词典（DictationTermsRow，通用分区，失焦保存）
components/SettingsLocalPrefRows.tsx # 设置里与菜单同步的本机偏好（2026-12-24）：自动收尾旧对话（同侧栏 ⋯ 菜单）、提交信息风格（同状态栏提交菜单），都经 local-pref.ts
components/SettingsReadingRows.tsx # 设置 → 聊天里的阅读行（2026-12-24）：正文宽度、代码字体与字号（ReadingLayoutRows）、过程详细程度（ChatProcessRow）
components/SettingsSystemRows.tsx # 设置 → 通用里的系统类行（2026-12-24）：登录时启动（状态从系统现查，不存 Mesa 设置）、一轮做完时提醒、运行时保持唤醒与用电池时也保持
components/SettingsThemeSection.tsx # 设置 → 外观「主题与配色」（2026-12-24 自 SettingsPage.tsx 拆出）：内置十四套深浅两排、跟随开关、「我的配色」色卡增删改名、调色条、复制 / 导入配色
components/SettingsStorageSection.tsx # 设置页「数据与存储」本机占用、可再生缓存清理与研究历史分项管理区块（自 SettingsPage.tsx 拆出，R30）：默认一键清缓存仅选 tmp 且保护未发草稿附件，独立列出侧聊/回退点/固定会话备份的项目、日期、用途与回收站恢复路径，占用或扫描不完整时如实反馈
pages/TerminalPage.tsx     # 运行页：标签（Tab）管理、页面级布局、跨标签的请求与持久化；一个标签的内容交给 TerminalView；对外的 TabStatus 等类型从 TerminalView 转出（老导入路径不变）
pages/TerminalView.tsx     # 运行页里一个标签：xterm 终端 + 聊天层 + 右栏（文件 / 改动 / 预览）+ 启动、会话联动与注意力；2026-11-07 从 TerminalPage.tsx 原样拆出（终端配色 XTERM_BG_FG 在这里，tests/theme-tokens.test.ts 读它；对外 TabStatus / FocusTabActions / SessionLinkState 等接口已外抽至 terminal-view-types.ts 并重导出）；未启动终端居中启动面板见 components/TerminalLaunchPanel.tsx
                             # 定时任务不是侧栏页（2026-09-13 用户移除）：只是项目「定时任务」页签；
                             #   页切快捷键（hotkeys.ts PAGE_HOTKEY_DEFS）、设置页「启动时进入」与 settings.rs KNOWN_PAGES 同为九页清单，
                             #   全局 page id schedules 仅作旧值重定向（App.tsx 转项目定时任务页签），SchedulesPage.tsx 已删
pages/SessionsPage.tsx     # 对话管理页（App page==="sessions"）：按 Agent / 项目 / 范围筛选列表 + 回放，正文搜索 search_sessions / locate_session_matches（语法与高亮在 session-search.ts），
                             # 批量管理、导出 Markdown / 会话包（export_sessions，导入在 SessionImportModal）、复制恢复命令（session_resume_command，Windows 出 PowerShell 方言）、
                             # 起名与摘要（ai_retitle_all_sessions / ai_summarize_session）、换 Agent 接力（RelayPicker）、瘦身（SessionSlimDialog）、挂进研讨（consult_attach_session）
pages/SkillsPage.tsx       # 技能页（App page==="skills"）：技能库列表 + 右侧详情、目录 / ZIP / GitHub 导入（冲突覆盖先备份）、新建与编辑 SKILL.md、按 Agent 分发、
                             # 内置技能更新（check / preview / apply_builtin_skill_update）、AI 优化另存（optimize_skills_draft）、给项目步骤挂技能（update_step_skills）
pages/StatsPage.tsx        # 用量页（App page==="stats"）：get_usage_stats / usage_trend / top_sessions 六个分布页签（DistList 一份渲染）、订阅余量（plan_quota_overview，
                             # 重置卡 plan_use_reset_card）、网关余额（gateway_balance_overview）、活跃度热力图；rebuild_usage_index 重建索引
pages/WorkspacesPage.tsx   # 项目页（App page==="workspaces"）：项目列表与当前项目主区、添加 / 新建项目（顶上 ProjectTeamPicker 选请谁来做，研究流程团注册后 team-apply 套上；register_project、默认位置、云同步盘提示 cloud_sync_provider）、
                             # 工作方式切换 set_work_mode、按工作方式挂 ProjectGroup（科研）/ CodingProjectView（编程）/ 办公视图、模板选择 TemplatePickModal、
                             # 定时任务页签 ProjectSchedulesView；selectWorkspacesForRefresh / workspaceState 是导出给测试的纯逻辑
components/ChatSurface.tsx # 聊天层（TerminalView 唯一挂载，约 2790 行）：状态编排、输入框（ChatComposer）、科研主对话换模型接续预览面板挂载（MainChatHandoffPanel）、等待 / 确认 / 额度满等决策、
                             # 拖放附件、只读分叉与「先出方案」只读（方案就绪卡已外抽至 NativePlanReadyCard.tsx）、商量任务书对话里的「开始」（discuss-step-start.ts）、打开终端处理与看实时输出
components/NativePlanReadyCard.tsx # 原生模式（Codex / ACP）先出方案收尾方案卡（自 ChatSurface.tsx 外抽）：展示章节数与无重启切出先出方案开工动作（帮我批准 / 请求批准 / 继续讨论），支持展开章节逐段批注并一键打包发回修改方案
components/ChatTimeline.tsx # 聊天层消息时间线与滚动区（从 ChatSurface 外抽，2026-12-09）：会话记录渲染（StableConversationView）、科研空项目主对话空态设定卡挂载（ResearchMainStartCard）、主对话后台开工状态卡挂载（ResearchKickoffStatusCards）、主对话实时子任务会话进度条挂载（MainChatSubsessionStrip）、主对话原生回执卡挂载（MainChatReceiptCards）、主对话受控提议原生操作卡挂载（MainChatActionCards）、主对话 S11 下一步研究邀请卡挂载（MainChatAdoptionInviteCard）、主对话 S12 补料版本差异与下游影响清单卡挂载（MainChatImpactCard）与同一时间线就地任务块挂载（InlineTaskBlocksHost，均仅 UI 状态不写 CLI 会话文件）、
components/ChatTurnOutcome.tsx # 一轮失败 / 中断后的那一行（ChatTimeline 挂）：中文原因、重试上一句、展开原文
                             # 额度续发与决策卡、独立订阅滚动管家的底部双层渐隐与「回到最新」浮钮（ChatScrollChrome），共享活跃回合手动展开 callId 并协调全屏唯一 M▁ 主角，挂载 LiveTurnTimeline、ChatLiveTail 与多人对话槽位
components/ReviewReplyCard.tsx # 原消息会审回执与单席追问。复用主对话输入框，按项目、会话、会审和席位隔离草稿，核对连接与费用后单席投递。
components/ResearchMainStartCard.tsx # 科研项目主对话空态设定卡与讨论邀请（ChatTimeline 挂载，T06/T07/T08a/T09）：仅在无步骤、无消息的科研主对话（project-main:）展示「想从哪里开始？」（撰写综述标英文、研究论文、数据分析、处理已有稿件、更多），原地展开主题/用途/写作语言/文献来源与折叠「更多设定」，取消/先不设零落盘，同步锁防连点与防重复套用；应用后按文献来源衔接原地导入，再展示讨论邀请卡（「预览任务书」经 TaskDraftInlineModal 只读渲染不建文件，「一起讨论」先调 seedTaskDraftIfEmpty 再将主对话版 discussOpeningPrompt 填入输入框且失败可原地重试，「直接开始」经 useStepKickoff + KickoffHost 原地展开 S07 选择并后台开工留在主对话；tests/research-main-chat-setup-ui.test.ts、tests/research-main-chat-taskbook-ui.test.ts、tests/research-main-chat-kickoff-ui.test.ts）
components/ChatLiveTail.tsx # 聊天层高频流式热区（2026-12-11 从 ChatSurface / ChatTimeline 外抽）：独立承载 60fps 正文/思考双通道匀速放字、1s 耗时计时与 800ms 状态防抖，AI 每帧吐字不牵连 ChatSurface 与历史对话重画，支持原生通道工具后二次思考与前置正文并存
components/ChatComposer.tsx # 聊天输入框（ChatSurface / ChatImageGen）：附件（选文件 pick_attachment_files、拖放粘贴、从手机添加 phone_drop_set_status）、@引用项目文件
                             # （list_recent_files / search_files）、图片标注与「接着改」、出图模式（ComposerImageGen）、收件人路由标记条槽位（recipientBar）、统一待发批注条（ChatAnnotationTray）、发送前资料预览（PreSendContextPreview）、M07 慢摘录按草稿键防串与跨项目旧引用拦截、存为提示词；useToneFlash / useFlashOnSeq 给外部闪一下提示
components/PreSendContextPreview.tsx # 输入框上方零费用「发送前资料与背景预览」面板（R11 / V11A、V11B）：按收件人展示本次实际附带（正文/摘录/路径/图像/首句自动背景）、工具可按权限读取范围（目录/权限/技能/MCP/CLI 目录规则/不可观测第三方内部状态标「不可见」）、截断与读取异常（6000 字省略、超长必需规则、记忆读取失败时标「上下文不完整」）及已排除项原因（tests/composer-drafts.test.ts）
components/ComposerRecipientBar.tsx # 主对话输入框上方「发给 · <步骤名>」收件人路由横条与薄接入 Hook（useChatComposerRecipient，T10/T11）：按收件人派生隔离 draftKey 实现主对话与任务草稿互不串稿，发送走 sendToWorkspace 单次后台投递（主对话 CLI 零接收，未勾「持续和这个任务聊」发完下一微拍回主对话），任务已结束/项目已切换/权限变化时保留文字并转为「需重新确认」；科研主对话向主模型发非斜杠消息前经 prepareMainSendText 调用 main_chat_state_delta 前置拼接脱敏〔Mesa 状态〕增量（tests/research-main-chat-inline-task-ui.test.ts、tests/research-main-chat-followup-ui.test.ts）
components/MainChatReceiptCards.tsx # 科研主对话原生回执卡与自动跟进宿主（ChatTimeline 挂载，T11/T13/T14a）：仅在已登记科研项目主对话（project-main:）按本机事件 250ms 去抖即时刷新与活跃任务 15s 有限复核（无活跃任务或隐藏/收起即停表，全程零模型调用、不写 CLI 会话文件），渲染等你回答/完成/待审阅/有冲突/已停止或失败/状态未知 · 可核对、T13 采纳三态回执以及 T14a 操作卡已执行回执（action_executed）卡片并同步刷新 T03 研究清单（tests/research-main-chat-followup-ui.test.ts、tests/research-main-chat-adoption-ui.test.ts）
components/CitationEvidenceCard.tsx # 稿件阅读视图里点引用弹出的依据卡（FilePreviewEditor 挂载）：登记的原文摘录、看原文第 N 页、看笔记；对不上的写明
components/EvidenceReturnBar.tsx # 从引用跳到 PDF 后页顶的返回条：原句在不在这一页、回到稿件原来的行
components/MainChatReturnNote.tsx # 离开 4 小时以上回到科研主对话时的小结（ChatTimeline 挂载，在顶部卡片滚动区之外；切到 Mesa 其他页面也算离开）：上次离开 / 离开前 / 离开后 / 下一步，读不全不出，规则见 main-chat-return.ts
components/MainChatActionCards.tsx # 科研主对话受控提议原生操作卡与定时草案卡宿主（ChatTimeline 挂载，T14a/T18/R49）：仅消费受控提议通道签发 mca- ID 且经 Rust 校验的卡片（模型消息正文伪造文本不进入此组件），以及用户在主对话显式输入的周期跟进意图（仅匹配 role=user 纯文本）；渲染白名单操作卡（其中 suggest_template 只在对话末尾打开模板设定、点过即收；其中 schedule_draft 原地嵌入可编辑 ScheduleDraftCard，独立会审 collaborate 原地嵌入来源明确且可编辑的 MainChatReviewProposalCard，revisit/propose_rework 内嵌「在原对话继续 / 新开干净对话」二选一按钮组）、白名单外/越界「这个操作 Mesa 不代办」只读说明卡与版本变化过期卡（只打开当前最新状态不执行旧动作），点击按幂等键合并连点并先调 prepare_main_chat_action_execution 二次重验（tests/research-main-chat-actions-ui.test.ts、tests/research-overview-schedule-ui.test.ts、tests/main-chat-interaction-fixtures.test.ts）
components/MainChatSubsessionStrip.tsx # 主对话子任务会话实时进度条与回访二选一选择组件（ChatTimeline 与 MainChatActionCards 挂载，2026-12-21）：按真实活跃工作区与子标签在主对话顶部紧凑展示等你处理（带具体原因）/进行中/本轮已答完/未保存进项目的子任务并支持一键「切去查看」「去审阅」（空闲零高度，不标绿）；导出 `MainChatRevisitChoiceActions` 供回访/补充/返工卡原地展示「在原对话继续」与「新开干净对话」双选项（tests/main-chat-subsessions-ui.test.ts）
components/MainChatRevisitActions.tsx # 回访 / 返工操作卡的二选一按钮容器（MainChatActionCards 挂载）：用 use-step-kickoff 的 probeStepKickoffState 判断这一步有没有对话在写，按钮给不给「新开」与 S07 可选项一致（tests/step-kickoff-result-ui.test.ts）
components/MainChatReviewProposalCard.tsx # 主对话内嵌来源明确且可编辑的独立会审建议卡（MainChatActionCards 挂载，R49 / V49A、V49B）：先完成当前回答且普通问答零分类调用不弹卡（I05），展示真实来源（你的指令 / 主对话建议 / 本地核验异常）与原因，原地编辑参审席位、参审资料版本、阅读范围与预计首轮调用预算（编辑自增 revision 并刷新真实可读范围，I07），支持「启动独立会审」「调整席位和资料」与「只用当前回答」（同回合相同证据不重复打扰，I06），流式未收尾或「先讨论，别启动」时保持静默（tests/main-chat-interaction-fixtures.test.ts）
components/ProjectAutoCollabPanel.tsx # 项目设置和主对话共用协作模式、有效授权及活动面板，按项目重读 Rust 台账，停止或撤销保留已发请求。
components/AutoCollabAuthorizationForm.tsx # 从主对话会审预览确认席位、选段、预算与到期时间，送 Rust 验证文本指纹与真实连接报价后保存授权。
components/useMainChatAutoCollab.ts # 在主对话回答结束后匹配项目授权与有效建议，交由 Rust 重新核验并启动，项目或会话切换后丢弃过期结果。
components/ScheduleDraftCard.tsx # 主对话内嵌可编辑定时草案与就地管理卡（MainChatActionCards 挂载，T18 / A40）：原地编辑项目、数据源、关键词、时区、时间与重复规则、带时区下次运行、是否用 AI、连接与模型、预计成本与联网风险标识、结果存放位置与暂停方式；取消零建单，确认按幂等键防连点只建 1 项并记 T11 回执，修改走最小差异补丁原样保留未触碰的 grant/连接/跟进授权字段，支持停用/恢复、查看运行历史与确认睡眠漏跑报告（tests/research-overview-schedule-ui.test.ts）
components/ProjectOverviewPane.tsx # 右栏「项目概览」可扩展分区面板（TerminalPage 右栏 overview 标签挂载，对话顶栏整体进度与右栏「＋ → 概览」入口，T18 / A41，预留 R28 扩展）：按开放分区展示研究/项目目标、整体进度、T05 同源资料数量、已确认最近决定（排除模型未确认推测）、T17a 需重核成果、带时区与风险/成本标识的定时任务及人工事项（不含全局用量与热力图）；支持在当前工作空间打开文件、原地处理人工事项与定时结果（留/排并采纳或确认漏跑）后回到概览并向主对话写入 T11 原生回执，后台刷新不抢主对话焦点且不覆盖编辑草稿（tests/research-overview-schedule-ui.test.ts）
  components/ResearchAdvancedFlowGate.tsx # 科研项目日常流程步进器退场引导与「高级流程编辑」按需展开门控（WorkspacesPage 科研分支挂载，T19b / A42、A43）：默认展示主对话工作空间直达卡（主对话、项目概览、清单与任务书、右侧文件栏），步骤增删重排、模板切换与交付合同收纳在「展开高级流程编辑」折叠区，并承接主对话「更多（⋯）→ 高级流程与项目设置」自动展开
components/MainChatHandoffPanel.tsx # 科研主对话换模型「带着项目进展接续」原地交接逐项勾选预览面板（ChatSurface 挂载，T14b）：仅在已登记科研项目的 project-main: 主对话且选定接力目标时展开（非科研项目与普通子会话/随手聊不展示），调用 main_chat_handoff_items 按 8 类分组渲染复选框（默认勾选前 7 类，第 8 类「未确认推测」单独成组、默认不勾选并标「不会写进长期知识」），确认时只把勾选条目 includeIds 交给后端 relay_prepare 重新读取拼装，启动失败或点取消均留在原会话且不切换主对话指向（tests/research-main-chat-handoff-ui.test.ts）
components/MainChatAdoptionInviteCard.tsx # 科研主对话 S11 下一步研究邀请卡（ChatTimeline 挂载，T13）：流程最后一步存好、出的是稿件时改问要不要接投稿或返修（template-flow followUpAfterLast）；其余仅在科研采纳三态为 succeeded 且项目流程存在后续步骤时展示正式版本（T12 v<n> + 短哈希 + 保存时间）、本步成果计数（检索步纳入/全文/仅摘要，其他步可核对产物）与仅摘要引用边界（「以下 N 篇只有摘要，只能引用摘要层面的结论」+ 可折叠题名列表）；读改写项目根 .ccode/local/adoption-invites.json 支持关窗重开还原、重开重读计数不一致时提示「保存后清单有变化」（不改原数字）及讨论下一步任务书（seedTaskDraftIfEmpty 原地播种 + appendUpstreamAcceptance resultVersion）/ 确认开工（useStepKickoff + KickoffHost S07 不绕门槛）/ 稍后三动作；确认开工在对话真的开起来（onKickoffSucceeded）后才标记已处理（tests/research-main-chat-adoption-ui.test.ts、tests/step-kickoff-result-ui.test.ts）
components/MainChatImpactCard.tsx # 科研主对话 S12 补料版本差异、下游影响清单与选定范围跟进链原生状态卡（ChatTimeline 挂载，T17a/T17b）：仅在已登记科研项目的 project-main: 主对话按原始数据只读现算（不写 CLI 会话文件、不缓存数字为正式依据）；采纳前保持正式篇数不变并单列候选差异（如「候选比正式多 15 篇，待审」），取不到上一版正式清单时明确显示「无法判断是否最新」与原因，采纳后展示「正式清单 X → Y：新增/补齐/删除」、需你确认的歧义记录、按「精读笔记 / 大纲 / 稿件」分组可展开到文件与行号的影响清单（支持点开定位）、默认仅勾「精读新增」与「补读并复核」的跟进勾选项，并支持一键按勾选范围建立跟进链挂载 FollowupChainStatusPanel（tests/research-impact-ui.test.ts、tests/research-followup-chain-ui.test.ts）
components/FollowupChainStatusPanel.tsx # 主对话补料跟进链状态、逐项授权展示与执行期上游输入冻结/变更决策面板（MainChatImpactCard 挂载，T17b）：复用 step-loop.ts 的 chainNext / chainWhere 与授权开场提示词，展示已批准步骤顺序与可写边界（如「检查大纲」只产出 outline-check.md 检查结果，禁止改写正文或外发）、已冻结输入快照版本、执行期上游再变与上游改判（verdictChanges / verdictNote）差异提醒与「继续旧目标 / 按新版重开」二选一，前一项验收后才开放下一项且候选绝不自动合并保存（tests/research-followup-chain-ui.test.ts）
components/InlineTaskBlock.tsx # 主对话时间线就地任务块（InlineTaskBlocksHost）与右栏 T03 清单「正在进行」回访区块（ChecklistInProgressSection，T10）：经 session_file_sig 限频门控只读拉取 get_session_conversation_page / get_session_conversation_rest 并复用 ConversationView（默认最近 4 条可展开全部，收起态零正文刷新，纯界面元素不写主对话 CLI 会话文件）；头部展示步骤名、执行者、独立工作区路径与真实派生状态，提供补充要求、继续（四态回访防第二写者）、进入对话、停止与收起（tests/research-main-chat-inline-task-ui.test.ts）
components/ChatAnnotationTray.tsx # 聊天输入框上方的统一待发批注折叠条（ChatComposer 挂载）：紧凑展示「N 条批注」与最新摘要，展开后支持逐条行内编辑、定位跳回文件与单条删除，随消息结构化统一发出
components/ComposerMenuRow.tsx # 输入框「+」菜单的一行（ChatComposer 用）
components/ComposerAura.tsx # 输入框上方用量悬停光学刻度仪表与状态外壳（ChatComposer / TerminalLaunchPanel / ProjectAssistantPanel / OwnerDmView 共用，1.8s 沿框完全访问扫光 + 输入框宠物挂载与避让）：包裹待发队列与输入盒，宠物开启时右侧自动留白避让刻度与读数
components/ComposerPet.tsx  # 输入框右上沿边栖息互动宠物（纯像素动作 + 右键菜单）：像素黑猫 / 像素小桌机，点一下逗它、连点 3 下极光共振、拖拽散步、点或拖摆件递给它、发送探头 / 完成 ✓ / 报错 ! 情绪反馈、2–3 分钟空闲自主伸懒腰或短溜达、键盘高速连敲火星与深夜自动暖灯，展开菜单或有弹条时淡退让位，看用量时只有被拖离右角才淡退；菜单在 ComposerPetMenu.tsx，像素图元在 ComposerPetArt.tsx，摆放记忆在 composer-pet-desk.ts，纯逻辑在 composer-pet.ts（tests/composer-pet.test.ts）
components/ComposerPetMenu.tsx # 输入框宠物右键菜单（ComposerPet 专用，纯展示）：五件摆件与「自动」一排直接选、换形象、回右角、隐藏；宠物靠左端时改左对齐
components/ComposerPetArt.tsx # 输入框栖息宠物纯像素 SVG 图元（ComposerPet 专用）：五件桌角微道具、身前迷你机械键盘、咖啡 / 绿植 / 星月递送短动效与任务完成 ✓ / 报错 ! 极简像素徽标
components/NewChatOverviewCard.tsx # 新对话居中科研概览卡（2026-12-06）：概览（6 格 KPI + 26 周紧凑热力图 + 趣味文献换算）/ 模型（前 5 排行）/ 配额（订阅窗口 + 网关余额）三标签，全量直连现有后端用量与配额接口，支持右上收起与跳转明细；纯逻辑在 new-chat-overview.ts（tests/new-chat-overview.test.ts）
                             # 平时与打字完全素净；仅悬停底部上下文 / 订阅额度 / 钱包圆环时展开完整 64 格刻度与极简读数浮行，切到「完全访问」沿圆角外框从容扫过一圈 1.8s 警示微光；导出 useComposerMeterPreview，纯逻辑见 composer-aura.ts
components/ChatRelayCard.tsx # 对话里的接力分隔卡（ConversationView）：顶行直接提供「查看原对话」（跳对话页打开前序完整会话）与「交接简报 / 补充简报」文件预览，点开经 relay_segment 展开前一段最后几条记录
components/RelayPicker.tsx  # 「换 Agent 接着做」两层菜单（ChatModelMenu / AgentModelPicker / SessionsPage）：先选家、再选这家怎么接（哪条连接的哪个模型）；AgentMark 行首标
components/TerminalStatusBar.tsx # 终端页底栏（TerminalView）：cwd、模型与思考档、session_usage 用量与上下文、改动摘要 GitSummary、提交信息生成与推送（git_push）；配色取 xterm 主题
components/GitPanel.tsx    # 改动面板（TerminalPage 右栏 / SessionsPage / 底栏摘要 GitSummary）：git_status 分组、逐文件 diff 与逐 hunk 暂存（apply_hunk）、丢弃 / 取消暂存、
components/GitWorktreeMergeBar.tsx # 独立分支工作树合回条（挂载在 GitPanel 顶部）：复用 coding_merge_into_base / coding_remove_worktree / git_abort_merge，提供一键合回主分支、合并后顺手清理临时工作树与分支、以及冲突时一键让 AI 解冲突或撤销合并（tests/collab-desk-ui.test.ts）
                             # AI 写提交信息（ai_commit_message）、提交与推送、合并冲突态（git_abort_merge）、提货单登记（register_artifact）、图片改动双栏（ImagePairView）
components/ImagePairView.tsx # 图片改动左右对比（GitPanel / WorkspaceReviewView）：git_image_pair 取基准版与当前版，棋盘格底；isImagePath 与后端 git_info::is_image_path 同一清单
components/WorkspaceReviewView.tsx # 评审覆盖层（TerminalPage 挂，4200+ 行）：科研步骤与右栏签字台共用统一审阅锁（正在审阅 · <步骤名> v<n>，后台变化仅出漂移提醒与「载入新版本 / 重新核验」不静默换视图，过期候选禁用保存）、工作区改动 diff、交付物清单（workspace_review_deliverables）、健康检查拦截（workspace_health）、
                             # 冲突文件、台账机械比对建议（conflict_hint）、基础检查（check_citation_health / research_checks_read）、科研验收（ResearchAcceptancePanel）、
                             # 保存进项目与提交、运行记录与产物（run_get / run_artifacts）；评审冻结口径见 conventions/review-freeze.md
components/WorkspaceReviewSubpanes.tsx # 自 WorkspaceReviewView 外抽的差异对照表（DiffSide / DiffTable / DiffFileSection）、改动文件树（ChangeTree / GroupedReviewFiles）、交付物预览窗格（DeliveryReviewPane，透传 revealLine/revealNonce 与完整相对路径批注）、冲突选边区（ConflictFileSection）与主仓内联提交面板（MainRepoCommitPanel）
components/WritingDraftGatePanel.tsx # 综述初稿稿件区试写与统稿面板，逐节显示签字、失效、原文条件与修订意见（R45）（tests/writing-draft-ui.test.ts）
components/OutlineQuestionMatrixPanel.tsx # 大纲核对中按章节、问题或论文核对原文条件与证据，持久化作者裁决并可跳回补全文（R44）
components/AdoptionOutcomeBanners.tsx # 科研采纳结果横幅（T13，WorkspaceReviewView 与 RightPaneResearchSignoff 共用）：AdoptionPartialRecoveryBanner（部分成功「文件已进入项目，验收记录未写下」三段恢复点 + 幂等「补记验收记录」+「打开项目文件夹」）、WorkspaceReviewPostMergeBar（自 WorkspaceReviewView 外抽合入后状态与下一步备注栏，编程工作区保持原行为）
components/CodingProjectView.tsx # 编程项目页（WorkspacesPage / TerminalPage）：coding_overview 分支地图（基准 / 已检出 / 未检出）、事实胶囊（领先落后、远程、冲突）、
                             # 建删工作树与车道（coding_create_worktree / coding_upsert_lane）、开 PR（coding_open_pr）、合进基准与删分支、自定义 Runtime 开工；口径 conventions/coding-git.md
components/ProjectGroup.tsx # 科研项目主区（WorkspacesPage 唯一挂载，2700+ 行）：步进器与研究流程（PipelineEditor / TemplatePicker）、步骤卡区 TaskCardsSection、开工宿主 KickoffHost（useStepKickoff）、
                             # 资源发现与导入（discover_resources / import_human_deliverable / Zotero 进料）、恢复工作区、不使用研究流程（set_pipeline_opt_out）、任务包草稿
components/ResearchOverlaysHost.tsx # 科研项目在项目群/文件/定时任务/成员页签下挂载项目设置抽屉、流程编辑器与历史记录的轻量宿主（替代旧 `<ProjectGroup surfaceHidden>`，零步骤与 Git 后台轮询）
components/TaskCardsSection.tsx # 步骤卡（ProjectGroup）：一步的状态、继续 / 新开一轮 / 回头组（补料、跟进）、聊想法与方案研讨、接力（relay_prepare）、内置技能更新提示、
                             # 精读步未读篇数与上一步收尾提醒、Word 批注导入（docx_comments_import）；流程线细节交给 StepFlow
components/StepFlow.tsx    # 步骤内协同流程线（TaskCardsSection，6700+ 行；`humanOnly` 只出人工事项，嵌在负责人工位 OwnerStationPane「要你」区，待获取 / 待确认 / 逐条决定等清单不另写一份，且点开直接进大窗口、行内那份隐藏挂着只报计数）：把一步里人和 Agent 的动作排成节点链——任务书草稿、人工事项（HumanTasksList）、待获取清单进度
                             # （to_fetch_progress）、学校图书馆下载（inst_browser_open）、Zotero / EndNote 进出、研究台账与项目知识、保存后可做；节点就绪口径在 step-node-actions.ts
components/HumanTasksList.tsx # 人工事项清单与共享逻辑 useHumanTasks（KickoffConfirmDialog / StepFlow；OwnerStationPane 只取状态计数，`acceptDrops: false` 免得和嵌着的流程线重复接拖放）：勾选状态、拖文件交付（import_human_deliverable，扩展名分类与后端
                             # classify_extension 同口径）、检索结果固定落点 SEARCH_IMPORTS_DIR、RegisterOfferRow 顺手登记资源
components/KickoffConfirmDialog.tsx # 开工确认弹层（KickoffHost 唯一挂载，主对话 / 右栏 / ProjectGroup 共用，1600+ 行）：支持常规开工、缺 TASK.md 的「在原工作区补写任务书并继续」与已有会话的「继续原任务」三态（保留决策门、上游未保存门与研究工具预检），读入 / 产出 / 执行连接 / 思考档 / 技能 / 权限 / 任务书一行一项，分路计划（fan_out_plan）、
                             # 上次花费、未提交改动软门、人工事项、技能与工具预检（ResearchToolPreflight / FigureVisionNotice）、上游验收提醒（research-acceptance.ts）
components/KickoffHost.tsx  # 正式开工共用宿主与主对话后台开工状态卡（T09/T10，ProjectGroup / ResearchMainStartCard / RightPaneTaskDraftSection 挂载 KickoffHost，ChatTimeline 挂载 ResearchKickoffStatusCards）：原地渲染 S07 执行方式选择（「在这里做」与「新对话执行」按步骤类型标出推荐项 /「继续原任务」/「在原工作区补写任务书并继续」/「稍后」）、TASK.md 写盘失败定位条（「打开工作区目录」reveal_in_folder +「重试补写」）、Portal 挂载 KickoffConfirmDialog，以及「新对话执行」时不写 CLI 会话文件的可收起 Mesa 状态卡（「进入对话」切到后台任务标签；tests/research-main-chat-kickoff-ui.test.ts、tests/research-main-chat-inline-task-ui.test.ts）
components/ResearchToolPreflight.tsx # 开工前只读检查本步技能与外部工具（research_tool_preflight）：全就绪一行小字；库里有、没启用的（not-enabled）不拦，名单经 onPending 交弹层随「确认开始」启用；库里没有的才成块拦下
components/FigureVisionNotice.tsx # 开工弹层「技能」行下一行小字：步骤要拼图而所选模型看不了图（model_capabilities）时提醒，不拦开工
components/StepSkillsChips.tsx # 步骤技能胶囊（KickoffConfirmDialog / PipelineEditor）：挂载 / 必需 / 可选、推荐 MCP 标记，可编辑时从已安装技能里选
components/PipelineEditor.tsx # 研究流程编辑器（ProjectGroup）：逐步改简报、输入、人工事项、决策暂停策略、技能；从模板 / 我的任务追加（apply_pipeline_template）；草稿口径在 pipeline-step-draft.ts
components/TemplatePickModal.tsx # 「套一整套流程」两屏弹层（WorkspacesPage）：选模板（内置 + 我的任务）→ 过一遍全局设定（共用 TemplateSettingFieldRow，投稿返修选首投 / 返修与轮次、课题主题）→ apply_pipeline_template；关闭/先不套零落盘，同步锁防连点且已套过同模板提示已套用不重复追加
components/ResearchTemplateStarter.tsx # 主对话「想从哪里开始？」（ResearchMainStartCard 用）：内置模板、我的任务包与「只做一件事」一组，只选不写盘；已有流程的项目打 /模板 出同一张「接着做什么？」，套过的标「已在流程里」
components/ResearchTemplateSettingsCard.tsx # 主对话里原地展开的模板设定卡（ResearchMainStartCard 用）：主题、手上已有什么、用途、写作语言、文献来源在前，其余折叠；项目里已定过的设定只列出不重问
components/FlowResumeRow.tsx # 主对话空态的接续提示（ResearchMainStartCard 用）：做到第几步、回到在做的那步或准备下一步；综述另走 ReviewEntryStart
components/ResearchInviteCard.tsx # 套好模板后的第一步邀请卡（ResearchMainStartCard 用）：一起讨论 / 直接开始 / 预览任务书 / 稍后
components/TemplateSettingFieldRow.tsx # 模板全局设定单行控件（TemplatePickModal 与 ResearchMainStartCard 共用）：短选项胶囊/带说明卡片、非封闭题「其他…」自填输入与命中项追问框
components/FuseDraftModal.tsx # 把一张想法卡融进任务书草稿（TaskCardsSection）：fuse_card_into_draft 用「结论提炼」连接提炼要点，追加不覆盖（append_step_draft）
components/ArtifactChecklist.tsx # 产物清单（ProjectGroup / StepFlow / 评审页 / 收尾包等六处）：按步骤的 expectedArtifacts（loadArtifactRows）列已产出 / 尚未产出、行内预览、系统应用打开、OS 级拖出（DragOutHandle）
components/AcceptanceLogList.tsx # 项目设置里的验收记录（ProjectSettingsDrawer）：科研 / 编程 / 目标共用的只读账本列表
components/ProjectSchedulesView.tsx # 项目「定时任务」页签（WorkspacesPage）：文献雷达（LitWatchCard）+ 本项目定时任务（ScheduleSection）+ 其他项目只读总览；独立后台状态 15 秒重读
components/ScheduleSection.tsx # 定时任务列表与编辑（ProjectSchedulesView，2300+ 行）：周期 / 盯目录事件两类、授权预览（grant_preview）、巡检技能草稿起草与提交、任务记忆读写
components/LitWatchCard.tsx # 文献雷达卡（2500+ 行）：订阅关键词（SubscriptionsModal）、命中列表与趋势柱、精读 / 加入清单、解读、期刊指标（journal_metrics_status / 下载更新）、立即巡检
components/ReaderOverlay.tsx # 沉浸阅读区（TerminalPage）：PDF（PdfContinuousView）+ 笔记（ensure_paper_note 建档不覆盖）+ 阅读会话，划词翻译 / 生词 / 截图 / 批注写回笔记，抽查核对档（SpotCheckPanel）
components/SpotCheckPanel.tsx # 阅读区抽查核对档（ReaderOverlay）：第几篇可切、全文 / 仅摘要对照、问题单；状态按项目存本机（useSpotCheck）
components/SpotReadingFieldPanel.tsx # 抽查问题单内的五类字段快照，逐篇经 Rust 配对已登记原件，按同一批次预览字段纠偏和单位换算
components/PdfPreview.tsx  # PDF 单页渲染与字节读取（read_pdf_bytes，8 份 / 64MB LRU 缓存）：openPdfDocument 是预览与连续滚动共用的唯一入口；pdf.js 整体懒加载
components/PdfContinuousView.tsx # PDF 连续滚动阅读（文件预览、阅读区、办公预览等六处）：查找、高亮与批注、生词、选区浮条、并排对照（PdfParallelBridge），按页缓存尺寸
components/DocxPreview.tsx # Word 预览（mammoth 渲染，read_docx_bytes）：显示不出来的公式 / 修订 / 批注由 docx_features 数出来提示，可用 Word 打开、图送进聊天标注
components/XlsxPreview.tsx # 表格预览（read_sheet_preview，32MB 封顶、GBK 等编码后端认）：加载更多、框选、排序、磁盘换版就地重读
components/ImagePreview.tsx # 图片预览（文件预览 / 灯箱 / 办公预览等）：缩放、框选加意见（ImageMarkDialog）、聊天模式右栏集成 ImageRegionOverlay 原位直接拖框就地批注、顶栏区隔「画笔 / 裁剪」与「出图改图」
components/ImageRegionOverlay.tsx # 右侧图片预览原位拖框批注层（ImagePreview 聊天模式挂载）：在图片上直接拖出蓝色区域框并在框旁就地写批注，汇入聊天框上方统一「N 条批注」待发条；支持点击任意已有框原地修改/单删及拖拽挪位与右下角改尺寸，发送时合并烘焙为单张带匹配编号的标注图发给 Agent
components/OfficePreviewModal.tsx # 办公文件预览弹层（从手机添加、目标页、评审页）：按类型懒加载各预览、超长只显示前半并明说、用系统应用打开、问 AI
components/SessionSlimDialog.tsx # 「瘦身会话」确认弹层（SessionsPage）：先说清动什么、不动什么、备份在哪，点了才 session_slim_apply；开着的标签要先关
components/Modal.tsx       # 全站对话框壳 Modal / 抽屉 Sheet：Esc、遮罩、焦点只给最上层、两档层级（z-40 / z-60）、滚动边界
components/ToastHost.tsx   # 全局提示条（App）：同 key 顶替、常驻不挤、按字数延长停留，首句结果其余说明
inst-access.ts             # 学校图书馆（机构访问）前端纯逻辑（LitWatchCard / StepFlow / SettingsPage）：inst_session_status 状态镜像与文案、CARSI 入口、打开目标 instOpenTarget
research-acceptance.ts     # 上游科研验收提醒的一行（KickoffConfirmDialog / UpstreamResearchAcceptance / pipeline-start.ts）：upstreamAcceptanceState（正式版状态）/ upstreamPendingReturnNote（不属于正式版的退回）/ upstreamAcceptanceUsable / upstreamAcceptanceNote / appendUpstreamAcceptance；前两者与 research_quality/upstream.rs 镜像，共读 tests/fixtures/upstream-acceptance-labels.json
  components/                # WorkspaceReviewView、PipelineEditor（含「＋ 从模板追加」）、ProjectGroup、ArtifactChecklist（本步文件清单：点文件一律经 showProjectFile 开在项目页右侧文件栏（2026-11-11，取代就地弹层 / 跳运行页）+
                             # 拖出手柄（GripVertical）经 tauri-plugin-drag 做 OS 级文件拖出——WebView HTML5 拖拽出不了窗口）、TaskCardsSection、FileTree、
                             # FilePreviewEditor、PdfPreview/DocxPreview/XlsxPreview/ImagePreview、ImagePairView、GitPanel、RelayPicker（换 Agent 那组两层选择：先一家一行，再怎么接 + 按连接分组的模型；聊天模型屏与对话页回放头部共用）、ChatRelayCard（聊天里接力那句前面的卡：前面由谁做 / 你离开期间谁做了几轮，点开摆前一段交出前的几轮、看交接简报）、SessionSlimDialog（会话瘦身确认弹层：先讲清动什么、结果页给备份位置与「客户端里需归档再恢复」提醒；提示条与菜单项在 SessionsPage 回放头部）、
                             #   PDF 字节模块级 LRU 缓存（loadPdfBytes，上限 8 份）：预览⇄阅读区重挂载不再重走
                             #   read_pdf_bytes IPC+atob+解析三程，骨架期只剩 pdf.js 解析一程；PdfPageView 页内标记层 marks
                             #   （查找/标注/跳转一闪：按摘句重定位、页内百分比矩形、文本层之前不接指针，scrollTo nonce 居中）、
                             # KickoffConfirmDialog（开工确认弹层：TASK.md 预览/编辑（草稿优先）+ 旧简报并入兜底 + 技能区（含 MCP 归处标记）+ 人工事项区 + 主仓提醒 +
                             # 上一步收尾软门：紧邻上一步非可选 after 事项未勾 → 「确认开始」二击变「仍要开工」才开，只确认不阻断）+
                             # 未存进历史软门（2026-09-20）：未提交改动与本步 inputs 相交（相交判定 src/kickoff-dirty-gate.ts）→ 列文件 +
                             # 就地「存进历史」（git_commit 只提交命中子集）/二击开工；不相交仍只是主仓提醒行（想法期实验改动留在主仓合法）；
                             # 2026-10-17 版式：KickoffRow 标签列（读入/产出/执行/思考档/技能/权限/任务书）同列对齐，按钮字号靠容器继承；
                             # 上游未保存软门：unsavedUpstream（ProjectGroup 按步进器状态算）置顶 + 「去评审」，与收尾软门共用二击；
                             # 工作区名在标题行，不挂弹层 title（会悬浮压正文））、
                             # ResearchToolPreflight（开工技能/工具只读预检：全部就绪只出一行「已启用到 X」，没启用的一行「开始时启用 N 项」、点「确认开始」经 skill-install.ts enableStepSkills 启用，库里没有的才展开块）、
                             # FigureVisionNotice（开工弹层「技能」行下：步骤挂 review-figures 而所选模型能力库查到不能看图 / 查不到时提醒一行，文案在 figure-vision.ts）、
                             # StepSkillsChips（步骤推荐技能 chip 区：只读/可编辑两态 + 产物冲突/跨步骤链路 ⚠ 警告行；bare = 不画标题行，供开工弹层标签列用）、
                             # HumanTasksList（人工事项清单 + useHumanTasks 共享逻辑；待确认清完且未手动取消才自动勾）、StepFlow（步骤内协同流程线；付费墙行已登录显示「已登录」，未登录才是「登录学校账号」（直接调起浏览器，点「登录好了」记本机标记，见 inst-access）；拖进待获取清单按文件名、DOI、PDF 元数据里的 DOI 和 PDF 内标题对条目）、
                             # ScheduleSection（定时任务：唯一挂载点是项目「定时任务」页签 ProjectSchedulesView；
                             #   onSchedulesChanged = 任务集变更回调，定时任务页里喂 ProjectSchedulesView 的版本号桥；
                             #   2026-10-23：CadenceFields 五种周期（每天/工作日/每周/每 N 小时/仅手动）三个弹层共用；行内「下次 …」、
                             #   已自动暂停 + 重新打开；历史行跳过 ↷ / 无新内容淡显不给去评审 / 补跑·手动小标 / 看过程（setOpenSessionReq）；
                             #   ⋯ 带附言运行（RunWithNoteModal）、跨轮记忆（MemoryModal，仅非雷达）；编辑弹层管积压闸门与单次上限；
                             #   落盘弹层预填 AI 周期建议；showOthers = 底部「其他项目的定时任务」只读总览，只 ProjectSchedulesView 开；
                             #   同日使用收口：workMode 定新建默认种类（非科研不列文献雷达）与空态示例；行上去掉技能名和连接下拉，
                             #   第二行「上次 …」带去评审 / 看过程；运行配置收进「更多设置」；新建 / 落盘后 trialFor 提示试跑）、
                             # LitWatchCard（「◔ 文献雷达」卡片：近 8 周趋势（全部缺巡检日时可按巡检日补记）+
                             #   命中固定两行（标题一行；第二行摘要+徽章+日期+加入积累，解读/来源/⋯ 悬停才现；无获取全文）+
                             #   书标三态：加入积累只写账不跳转；已积累点击＝展开「积累 N」抽屉定位该篇（移出只走抽屉 ✕）；
                             #   仅在正典（不在积累账）点击＝打开已存全文或说明去处——精读/笔记/全文入口统一在抽屉，
                             #   「精读」有笔记（list_paper_notes×noteLinkForPaper）显「继续精读」+
                             #   待人工下载：官网/等待收货+取消/关联/✓已存/打开 papers/ +
                             #   新命中默认两行对齐精读清单密度（摘要点开才见）+
                             #   期刊徽章（IF/中科院分区/TOP，数据源 journal_metrics.rs）+ 新命中按日期/按关键词分组切换 +
                             #   卡头期刊指标表入口常驻（未装=↓下载 / 已装=↻重下即更新）+ 卡头「筛选」弹层
                             #   （litWatchFilter：IF/分区/TOP 三条件，被筛掉条目「查看全部」临时态），唯一挂载点 ProjectSchedulesView（项目「定时任务」页签，仅科研工作方式渲染）；
                             #   空态入口只认有任务的卡（2026-10-12）：没订阅时若有雷达巡检出「还没订阅读+订阅关键词」，
                             #   连雷达巡检都没有则整块不渲染——订阅无任务不跑，定时任务页只留「＋ 定时巡检」主路；
                             #   schedulesVersion prop = 同页任务列表增删改的桥（新建/删除不发 scheduler-run-done，靠它重拉））、
                             # ReaderOverlay（沉浸阅读区全屏覆盖层，v3.96：三栏「笔记｜PDF｜Agent 终端」，fixed inset-0 z-40，
                             #   左右栏收起＝栏块常挂载负 margin 滑出（ccode-reader-panel，宽度不变：Monaco/xterm 零重排零搬移，
                             #   PDF 适配重算在 PdfContinuousView 停稳防抖收口；禁止改回条件卸载），
                             #   Esc 退出级联最优先（焦点在右栏时归右栏），底下终端/PTY 保持挂载；右栏 = 阅读会话标签的 xterm 宿主
                             #   与聊天层宿主（data-chat-host）一起搬进同一槽位，标题行「聊天/终端」切 surface（ccode.readerSurface 记忆，
                             #   peek 靠槽位 data-reader-surface 的 App.css 规则摆位），注入由 TerminalPage 供给（聊天层时不发送的进聊天输入框）；
                             #   跨页进入的退出回来源页（setReaderReq 在 store 层自动记 fromPage、closeReader 回跳）+
                             #   退出同时直接关阅读会话标签、不弹确认（正在生成的回应一并中断；requestCloseTab 的「进程活着」
                             #   判定对常驻交互式 CLI 恒真、每次退出都会弹，故不走它；2026-09-20 用户拍板）+
                             #   进入启动占位：标签派出前不闪「未在运行」卡、CLI 开屏前 xterm 黑底用遮面盖住（PDF 栏加载给页形骨架；
                             #   遮面重启触发器 = agentTabId——关掉旧标签重进后旧 startedAt 会原样带回来，
                             #   以它为触发器不重新挂遮面会露裸黑 xterm））+
                             #   PdfContinuousView（连续滚动 PDF 栏：±2 页虚拟化懒渲染、选段浮动条（译/高亮/◈问 AI/＋生词/⋯ 批注·直接发送）、▦ 圈选截图、
                             #   ⌘+点击段落对照（结果进同款浮卡）、进度记忆/护眼反色/术语淡高亮、
                             #   ⌘/Ctrl+滚轮与触控板双指捏合对准指针缩放；2026-10-18：查找条（findHotkey 接线才拦 ⌘F，
                             #   capture 相止传播）/目录（PDF 自带书签）/页码点击跳页/标注列表与高亮小卡/外部 jumpReq（页码·图表）/
                             #   页内标记 marks 按页 memo 交 PdfPageView）、
                             #   2026-11-19：文内链接悬停预览与返回阅读位置、对话回答页码核对（onQuoteChecker）、双语对照接线（parallel：
                             #   交文档、报视口顶、按请求滚、页盒里画段落框 .ccode-para-mark、报鼠标所指；PdfParallelBridge）、
                             #   阅读区 2026-10-18 补齐：笔记 watcher 自订一份（标注高亮与「让 AI 起草」显隐看盘上笔记）、
                             #   reader_paper_title 顶栏真实题名、标注增删/在笔记里看/笔记→PDF 跳转接线、译文浮窗 bounds（PDF 栏边界）、
                             #   spotCheck prop = 精读步抽查核对档（2026-10-23：pdfPath/notePath 按篇由 spot_check_item 解析，工作区笔记只读，
                             #   右栏换问题单、不派阅读会话；口径 terminal.md「抽查核对档」）、
                             # SpotCheckPanel（抽查核对档的部件：useSpotCheck 状态 hook（当前篇/已看/解析缓存/问题单）、
                             #   SpotCheckStrip 顶栏下切篇条、SpotAbstractPane 无 PDF 时中栏摘要、SpotCheckPanel 右栏问题单与两个收尾按钮）、
                             # TemplatePickModal（「套一整套流程」选择层，由无流程科研项目的目标空态经 WorkspacesPage 打开，
                             # 注册后不再自动弹：顶部课题主题 + 六套内置模板 + 我的任务 + 全局设定屏；「先不套」/关闭零落盘，课题主题仅在应用时一并写入）、
                             # CodingProjectView（编程左分支地图右会话可收：基准作根、工作树/未检出分支经轨道挂主干；工作树事后分组、行内图标动作）、
                             # FuseDraftModal（「◈ 融合进任务书」预览编辑弹层：AI 融合稿可改后确认才写草稿）、
                             # TerminalStatusBar（终端底部常驻状态栏：未启动只留状态点 + 📂 目录胶囊；
                             #   进程起来后才有模型/思考档可点切 + git 芯片/保存/推送 + 时长/token；阅读区搬进右栏时不出 git 胶囊；
                             #   窄于 560px 自动收掉连接名/思考档/token、模型与目录截断，防叠字；
                             #   聊天变体留左右两格 chatMetaRef 给 ChatSurface portal 挂「权限 · 项目 | 模型」，2026-10-23） 等
  App.tsx                    # 应用壳：标题栏（收件箱/帮助/命令面板）、三段式侧栏（快速入口/项目树/系统段）、主区 page 驱动挂载、
                             #   全局快捷键、启动过渡、跨实例同步、通知、确认框宿主。侧栏顶部（2026-10-27 用户拍板）：无品牌行，收展钮与「搜索对话和项目」放大镜在标题栏左组（红绿灯右边，openRailSearch 置 store 的 railSearchReq，
                             #   收着时先拉探出层）；侧栏最上是快速入口（新对话 ⌘N / 新项目 ⇧⌘N / 专家团 ⌘1 / 对话管理），中段项目树（ProjectTree，课题下挂主对话与历史对话），
                             #   底部挂载各家额度圆环条（RailQuotaStrip）与「设置与工具」单入口弹出菜单（连接 / 技能 / MCP / 用量 / 设置聊天层悬浮大窗 / 帮助 / 反馈，2026-12-04）；收起态=图标条（项目树不可用，展开后才有）。
                             #   主区：page==="workbench" 显示专家团页（ExpertTeamsPage）、page==="workspaces" 显示选中课题详情（选中经 selectProjectReq
                             #   一次性请求由项目页消费——与收件箱/对话页/统计页跳转同一条链，禁再拿它当持久选中态渲染）。
                             #   壳与标题栏/侧栏/缝透明，桌面磨砂从窗口底透上来；
                             #   顶栏帮助菜单（HELP_MENU：命令面板左侧 ? 钮，分组下拉，关闭范式同收件箱；首项「上手引导」）；
                             #   侧栏系统段上方「上手引导」行（useOnboardingRail，引导进行中才渲染，点开全屏向导）
  components/AgentIcon.tsx   # 十家 Agent 产品图标（src/assets/agent-icons/，lobe-icons MIT）：内联 SVG（currentColor 跟主题）、渐变 id 按实例改前缀、认不出首字占位；连接页左栏与 Agent 节标题用
  components/ExternalEditorIcon.tsx # 工作概览外部编辑器与系统文件管理器图标（2026-12-07）：Antigravity / Cursor 复用 AgentIcon，VS Code / 访达 / Zed / Windsurf / Trae / Sublime Text / Xcode 使用自绘极简矢量标，不新增第三方资产依赖
  components/UsageFilterBar.tsx # 用量页 Agent 与项目自绘浮层筛选栏（2026-12-07）：替代系统原生 <select>，Agent 行带官方图标与会话数，项目浮层支持搜索并按「我的项目 / 随手聊（合并全部 scratch*）/ 其他目录（默认折叠）」分组
session-mention.ts           # 输入框 @引用旧对话纯逻辑（2026-12-07，tests/session-mention.test.ts）：同项目优先检索历史对话、剥离 @查询、从已脱敏分页消息抽末尾核心问答并格式化跨会话上下文块
local-pref.ts                # 本机偏好的读写与同步（useLocalPref，2026-12-24）：同一项在两处能改时用，一处改了另一处当场跟着变
dictation-dictionary.ts      # 听写词典（2026-12-24）：离线模型与系统听写都不收热词，识别出文字后按词典改写，useVoiceDictation 两条路径共用；
                             #   长度上限与 settings.rs 同值（tests/dictation-dictionary.test.ts）
send-key.ts                  # 聊天输入框的发送键（2026-12-24）：composerEnterAction 判一次回车是发送 / 立即发送 / 换行，按钮与排队说明的键名也由这里给；
                             #   主输入框、侧边对话、排队消息编辑、项目群共用，新的聊天输入框不要自己判 Enter；档位与 settings.rs KNOWN_SEND_KEYS 镜像（tests/send-key.test.ts）
voice-dictation.ts           # 语音输入与识别片段整理纯逻辑（2026-12-07，tests/voice-dictation.test.ts）：Web Speech API 兼容探测、assembleSpeechTranscript 消除 WKWebView 累计覆写与首尾重叠重复、确定性去口语词与标点规范及权限指引；applyLiveDictation 只改写听写自己显示的那一段，用户前后补打的字保留
local-speech.ts              # 本地离线语音识别纯逻辑（2026-12-21，tests/local-speech.test.ts）：两档模型/识别语言 DTO 与常量、16kHz 单声道 16-bit PCM WAV 编码与重采样、base64 分块编码及本地模型 / 系统听写分流判定
git-diff-views.ts            # 改动面板多文件连续通读与提交记录展示纯逻辑（2026-12-07，tests/git-diff-views.test.ts）：大型差异判定、多文件展开/上限裁剪与中文相对时间格式化
  components/OrderScheduleRow.tsx # 派活单「建成定时任务（先不启用）」（2026-11-08）：create_paused_schedule 一键建（Mesa 按单子生成技能、enabled=false），
                             #   就地「启用 / 停用 / 改一改 / 撤销」与技能全文；按「项目 + 派出时刻」记在 localStorage，定时任务页删掉了就回到可再建
  components/PageFrame.tsx   # 页面公共件：PageFrame/PageHeader（旧管理页外壳）、按钮类、SegTabs（pill / boxed 分段控件）、Toggle、NoticeBar…；
                             # 2026-10-29 起加管理页借鉴 Claude 设置页的件：PaneSearch（细边搜索）、PaneSplit（左栏 + 内容，内容区窄于 48rem 上下排）、
                             # PaneNav（可拖宽二级栏，宽度按 storageKey 记 localStorage；inline = PaneSplit 里的吸顶左列，narrow 定窄了整宽放上面还是藏起）、PaneNavGroup/Item
  components/ImageGenPanel.tsx # 出图模型一块（连接页最下方，唯一编辑处；设置页只显示现状跳过来）：组头 + 一行与连接行同列模板
                             #   （gridClass 由连接页传入）；更换走 ImageModelPicker；「试出与对比」自写描述、1–4 个模型并行出图、
                             #   估算进度条、「用这个」；最近用过 / 各模型耗时存 localStorage；setImageGenModel 供连接行「改作出图模型」
  components/ChatImageGen.tsx # 聊天「出图」模式（2026-11-24）：useChatImageGen 给 ChatSurface 用——这个对话选的出图模型（image_gen_chat_sync/set，
                             #   选回连接页默认 = 清掉）、发前检查（没工具 / 没模型拦，没开 image-gen 给「打开」）、发出去那一行（ComposerImageGen.directive）、
                             #   一轮结束后查 image_gen_chat_calls 认出「没调用出图工具」（missedNotice）、图下模型名（captions → ChatImageCaptionContext）、
                             #   斜杠 /image（画图）；ImageGenPill 是输入框「+」旁边的小胶囊（ComposerImageGen.pill，2026-11-24 用户选：不在框上方另起一条），
                             #   换模型复用 ImageModelPicker（note 写连接页默认）、「最近用过」与连接页共用一份；ImageGenIssueLine 只在有问题时框里一行小字；
                             #   对比几个（compare / pickMulti，最多 MAX_COMPARE，只在前端，按标签存 localStorage）：headerAction「对比几个 / 只用一个」，onEditImage 挑中结果回单个模型；
                             #   出图进度 ImageGenProgress（生成中每 2 秒读调用记录，inflightCalls 每条一根估算进度，耗时与连接页共用 ccode.imageGen.durations）
                             #   （tests/chat-image-gen-ui.test.ts）
  components/ChatOutlineButton.tsx # 长对话左缘「圆点 + 页胶囊」刻度轨与问答书签预览（2026-12-10 定稿并精修）：满 4 轮或有标记时在聊天区左缘（隐形热区贴齐 x=0、避开右侧滚动条）出现；一轮一颗 5px 圆点（柔和白点 = 当前、强调色 = 已标记、提亮强调色 = 当前且已标记保持 5px 零靶心外扩；GPU 缩放 + ±1 邻点轻磁吸波纹），长对话只展开当前页、其余每页一根 3×10px 竖胶囊（胶囊间与胶囊到圆点净空一致为 6px），页外标记独立亮在胶囊内侧；斜向移入浮卡用安全三角锥防串台，支持按住轨道上下拖着扫读、松手直达并经 flashOutlineLanding 给目标气泡约 2s 落点柔光提示；单卡与清单卡均支持一键「放到右侧对照」及「对照已标记」；导出 useOutlineMarks / flashOutlineLanding 供主聊天与项目群/私聊复用（tests/chat-outline-ui.test.ts）
  components/ChatComparePane.tsx # 聊天层右侧临时「对照」页签与 useChatCompare（2026-12-10 方案 A）：经 compareSlot portal 嵌入统一右栏（按需临时打开、不持久占栏），并排展示选定的 1～N 轮完整问答（复用 ChatMarkdown 保留代码块/表格/公式、支持自由划词复制），提供选轮次多选、一键载入全部已标记、整组/单轮复制、填入主输入框、定位原处与移出对照（tests/chat-outline-ui.test.ts）
  components/ChatAsideCard.tsx # 聊天页「侧边提问 / 问它一句（不打断）」（Side Question，2026-11-25；2026-12-01 接入统一右栏嵌入态 embedded；R21 升级按线程独立选模型、PDF/文件来源锚点与过期确认门禁及「带回草稿 / 加入批注 / 提议记忆 / 独立继续」四项转正动作）：useChatAside + ChatAsidePane，默认独立可拖宽分栏，传 embedded=true 时无缝嵌入统一右侧工作栏「侧边对话」页签（去重边框/拖柄/收起钮），支持主对话与 PDF 选区「问侧聊」带来源预填草稿（不自动发送）及一键「回原文」（tests/chat-aside-ui.test.ts）
  collab-desk.ts             # 多栏协作桌（真多输入框 + Agent 自主跨栏指挥，2026-12-09，设计稿 docs/design-collab-desk.md）纯逻辑与 DTO 类型定义：默认昵称去重、首句跨栏指挥简报生成（自动适配 macOS/Linux/Windows `$MESA_DESK_TOOL`）、最新助手回复抽取、异步完工自动回信格式化与 90s 卡死检测指纹、3 栏/2 栏推荐预设与栏位裁剪（tests/collab-desk.test.ts）
  collab-desk-layout.ts      # 多栏协作桌布局与卡片解析纯逻辑：2～4 栏任意列缝比例计算与拖拽重排、专注放大与 44px 状态竖条 Flex 布局、协作桌成员与视图偏好元数据 localStorage 持久化恢复，以及指挥栏 `mesa_helper desk send|read|list` 命令行解析（tests/collab-desk.test.ts）
  collab-desk-membership.ts  # 多栏协作桌成员变更与布局变更分离纯逻辑（T15）：成员名单仅由显式动作（开桌、加入对话、分屏组入、移出、结束协作及标签永久关闭）更新，布局动作（列表/多栏切换、调换列序、切入隐藏成员、窗口缩放、切项目）仅改 `viewMode`/`paneOrder`；含项目作用域隔离判定、可见栏与隐藏成员派生、纯粹结束协作状态变换及按 `tabId + runId + generation + grantRevision` 绑定的全桌快照构建与待放行身份校验（tests/research-collab-desk-layout-ui.test.ts）
  components/CollabDeskBar.tsx # 多栏协作桌 36px 顶部控制条（单栏占 0px，切到其他项目自动隐藏）：展示实时跨栏指挥动态、「另有 N 位」后台运行成员切换菜单、同项目非成员「加入协作」与单栏「停止任务」、列表视图/恢复多栏切换（列表态常显协作进行中与轮次/花费）、派活先放行/自动切换、轮次上限与往来记录浮层、总暂停及独立的「结束协作」（tests/collab-desk-ui.test.ts、tests/research-collab-desk-layout-ui.test.ts）
  components/CollabDeskHistoryPopover.tsx # 多栏协作桌「本桌往来记录」浮层：按轮次展示跨栏指令、状态、耗时、对方真实回传摘要与 Git 改动清单，支持点击聚焦对应栏位（tests/collab-desk-ui.test.ts）
  components/CollabDeskPaneHead.tsx # 多栏协作桌 32px 栏头与跨栏指令待放行横幅：支持就地改栏位昵称、点击皇冠自由切换跨栏指挥权、点击分支胶囊直开右侧 Git 改动面板、相邻栏位调换位置、单栏忙碌「停止任务」、显式从协作桌移出、一键把最新回复转给同伴栏，以及「派活先放行」下的放行/改一句/拒绝横幅（tests/collab-desk-ui.test.ts、tests/research-collab-desk-layout-ui.test.ts）
  components/CollabDeskLauncher.tsx # 多栏协作桌启动弹层：一键开「3 栏经典桌」「2 栏商讨桌」「攻关编队（代码攻关 4 栏 / 科研写稿与盲核 3 栏 / 辩论+施工 / 文稿共创，跨厂商异构选型）」或零重启「组合已开对话」（默认仅预勾当前项目已开对话），内置「常用桌」本地记忆保存/一键复原，支持每栏选 Agent/模型/权限/独立 Git 分支与指挥模式；勾选独立工作树的席位在创建失败时严格暂停该席启动（不回退共享目录可写），提供单席重试、改为只读加入与确认共享目录可写三种恢复出口（tests/collab-desk-ui.test.ts、tests/research-collab-desk-layout-ui.test.ts）
  components/CollabDeskSummaryModal.tsx # 多栏协作桌「收桌决策纪要」预览与按需保存弹窗：自动汇总各栏分工、跨栏指令、机械核验结果与改动清单，支持编辑、一键复制与点保存脱敏写入 `.ccode/local/desk-notes/`（tests/collab-desk-ui.test.ts）
  components/useCollabDesk.tsx # 多栏协作桌运行态控制器与开桌执行器（挂在 TerminalPage，不撑大 TerminalPage.tsx）：按 tabId 查找成员快照渲染栏头与状态竖条、核对待放行接收会话代次、实时同步全桌快照到 Rust `desk_broker.rs`、监听跨栏事件投递真实会话并在完工后回传回复（tests/research-collab-desk-layout-ui.test.ts）
  components/useCollabDeskGrid.tsx # 协作桌多栏列缝零重绘拖拽、专注放大与 44px 状态竖条 Flex 布局及隐藏成员聚焦唤醒子 Hook（自 useCollabDesk.tsx 拆出）
  components/useCollabDeskLayout.ts # 协作桌成员名单与窗口自适应布局同步子 Hook（T15，自 useCollabDesk.tsx 拆出）：接入 computeSpaceLayout 与窗口宽度监听派生可见栏数与「另有 N 位」隐藏成员，维护项目作用域隔离与真实成员持久化，执行纯粹的结束协作、调换列序与显式加入/移出（tests/research-collab-desk-layout-ui.test.ts）；joinSplitTabs 先读最新工作副本判断两段对话的项目归属，不同项目只作临时并排（plainSplit），不改成员名单
  components/PlainSplitPaneHead.tsx # 不同项目两段对话临时并排时的栏头（useCollabDesk 渲染）：只标哪段、在哪个目录与收起，不带传话与指挥操作
  components/useCollabDeskMessaging.ts # 协作桌快照同步（useCollabDeskBrokerSync）、跨栏投递去重、回合完工监听、批次防抖回信与中途提问事件处理子 Hook（自 useCollabDesk.tsx 拆出）
  components/useCollabDeskWatchdog.ts # 协作桌 90 秒静默卡死监测（单次截止时间调度，零每秒整页重绘）与停止/换模型原地重跑控制器（自 useCollabDesk.tsx 拆出）
  independent-review.ts      # 独立会审与跨会话统一送达纯逻辑与类型契约（T16a / T16b）：项目内候选对话过滤（默认锚定当前主对话、不预勾其他项目）、异构厂商双只读评审选型与单模型降级提醒、20 轮上限钳制、首轮盲审提示词（含 `mesa-task-edits` 结构化任务书修改代码块约定与最小示例）与建议放进主对话输入框格式化、模型邀请提示词构造，以及与 Rust `desk_broker/review.rs`、`review_writeback.rs`、`unified_delivery.rs` 同口径的意见台账摘要和唯一通道选择器（tests/research-independent-review-ui.test.ts、tests/research-review-writeback-ui.test.ts）
  bounded-auto-collab.ts     # 项目协作模式、授权与逐席预算预检。与 desk_broker/auto_collab.rs 双端镜像，共读 tests/fixtures/bounded-auto-collab.json。
  components/CollabMenuButton.tsx # 对话顶栏「协作」下拉菜单按钮与协作弹窗集中宿主（CollabDeskModalsHost，T16a / T16b）：主动作收敛为「加入已有对话 / 邀请新模型 / 独立会审」三项，次级位置提供「会审记录与结果」「历史研讨记录」（列出本项目旧研讨并直达原 ConsultView）与「预设与常用桌…」（tests/research-independent-review-ui.test.ts、tests/research-review-writeback-ui.test.ts）
  components/IndependentReviewModal.tsx # 「协作」三项主动作发起表单弹窗（T16a / T16b）：加入本项目已有对话、邀请新模型与发起独立会审（默认绑定主对话当前步骤任务书，可改选其他步骤或「不针对任务书」，默认当前主对话主持 + 两位固定只读评审，勾选项目内共享文件，受 20 轮与花费上限约束）（tests/research-independent-review-ui.test.ts、tests/research-review-writeback-ui.test.ts）
  components/IndependentReviewPanel.tsx # 独立会审意见台账、阶段授权推进、结构化结果卡与跨会话统一送达状态查看面板及「未送达」告警横幅（UndeliveredMessagesBanner，T16a / T16b）：首轮盲审期间遮蔽意见防交叉泄露，支持授权进入质疑或汇总、对绑定任务书的结构化建议逐条勾选「预览写回」（标记已采纳版本）及将任意/非任务书建议「放进主对话输入框」（不自动发送），缺席或仅一方完成时醒目标注「有限意见」与缺席者且不渲染共识区块（tests/research-independent-review-ui.test.ts、tests/research-review-writeback-ui.test.ts）
  components/ReviewWritebackModal.tsx # 独立会审结构化建议写回预览与冲突核对弹窗及「历史研讨记录」查看弹窗（LegacyConsultHistoryModal，T16b）：展示「任务书在会审后已被更新」与基线版本差异、逐条展示后端判定的「可应用 / 冲突（含原因）/ 已采纳」、支持冲突条目改写并重新判定或放弃、仅将最终确认条目经单次 CAS 写回任务书草稿（预览后被改整体拒绝并引导重新预览），以及复用 `consult_list` 打开项目历史研讨记录（tests/research-review-writeback-ui.test.ts）
  components/useIndependentReview.ts # 独立会审运行期回合完成/中断自动入账、目标任务书绑定、主对话输入框预填、旧研讨计数与统一送达前端协调子 Hook（T16a / T16b，自 useCollabDesk.tsx 拆出）（tests/research-independent-review-ui.test.ts、tests/research-review-writeback-ui.test.ts）
  project-peer-coord.ts      # 同项目并行多标签协调纯逻辑与 DTO：先开对话的后进同伴一次性动态提醒封装/剥离、文件领地与改动重叠按同伴聚合
  components/useProjectPeerCoord.tsx # 同项目多标签协调运行态控制器（自 TerminalPage.tsx 外抽）：监听 `project-mail-wake` 与 `.ccode` 非递归监听实现秒级留话送达、拉取同伴与撞车快照、为先开对话动态注入一次新同伴进场提醒
  components/RightPaneTabBar.tsx # 运行页统一右侧工作栏顶栏（Scheme D，2026-12-01；2026-12-11 融入 42px 窗口顶栏右侧并支持单文件模块标签升格）：按需动态标签条 + `+` 两组添加浮层（带实况数字、定时任务已开启数与快捷键）+ 恒定固定「新窗口 / 铺满 / 收起」；全关后安静显示「新建工作视图」
  components/RightPaneFileBar.tsx # 运行页右栏第 2 层统一文件上下文条（2026-12-11）：路径面包屑胶囊、图片/文档响应式快捷动作（窄宽自动折叠文字防裁切）、外部打开、更多菜单、右侧文件树开关及多模块并行时的紧凑文件切换条
  components/OverviewQuickModals.tsx # 工作概览「指令 / 记忆」居中紧凑弹窗宿主（App 顶层挂一份，2026-12-21）：对齐 Claude 风格弹窗，「指令」支持原地切换编辑「此项目的所有成员（AGENTS.md / CLAUDE.md）」「仅限我自己（Mesa 项目规则）」与「个人指令 ›」；「记忆」支持原地查阅/快录「本项目记忆」与「个人研究档案」（含附带开关），无需离开当前对话跳设置大窗
  components/RightPaneOverview.tsx # 运行页工作概览 100% 同源双态视图（2026-12-01；2026-12-07 打通外部编辑器、项目脚本与 Git 分支；2026-12-21 升级 Claude 三段式风格，支持 `variant="pane"` 独立窄侧栏与 `variant="popover"` 贴钮浮窗完全同源）：「环境」（目录与外部编辑器、Git 分支切换、指令/记忆轻弹窗入口、手机远程开关）+「连接器」（已启用 MCP 列表与直达）+「更改」（单行 `+N −M` 配右侧组合操作胶囊或本轮改动文件）+ 按需运行态/项目定时任务/子 Agent 与后台任务
  components/RightPaneOverviewPane.tsx # 运行页独立无标签窄概览侧栏（`OverviewInspectorDrawer`，288px，直接包裹 `RightPaneOverview variant="pane"` 与浮窗 100% 同源）、自适应触发钮（`OverviewTriggerButton`）与任务栏完整项目概览壳（`RightPaneOverviewPane`，2026-12-21）：右侧任务栏关闭时在 42px 顶栏下方独立展开无标签实况侧栏，右侧任务栏已打开时点「工作概览」自动贴齐中栏触发按钮正下方弹出轻量浮窗不打断当前侧栏任务
  components/RightPaneLauncher.tsx # 运行页右栏空态启动页（2026-12-01；2026-12-21 升级「打开」2×3 工具卡片格）：圆角搜索/地址直达框（search_files 与 :PORT/URL 跳转）+ 「打开」6 张实况工具卡片 + 完整项目概览与活跃后台任务行 + 本轮修改文件快捷芯片
  components/RightPaneTerminal.tsx # 运行页辅助终端（2026-12-01；2026-12-07 支持 runRequest 一键起带脚本名的专属标签并执行命令）：基于 shell_spawn + pty_subscribe/pty_ack 懒启动当前目录多标签 Shell，选区一键「发给主对话 / 问侧边对话」，支持右栏与主对话底抽屉无缝停靠切换
  components/RightPanePreview.tsx # 运行页本地预览面板（2026-12-01）：单条 36px 地址胶囊集成 portwatch 监听端口与本地 .html（HtmlPreview 沙箱），支持桌面/手机视口切换、带地址问 AI、一键「验收」（已配浏览器 MCP 时把当前地址、视口和验收要求发入主对话；未配时轻提示一键跳 MCP 页 Playwright 预设）与系统浏览器打开
  components/SubagentTranscript.tsx # 右栏子 Agent 展开后的完整过程：只读，还在跑时 3 秒重读一次（tests/background-tasks-panel.test.ts）
  components/RightPaneTasks.tsx # 运行页后台任务与本地端口面板（2026-12-01；T03 科研项目迁入 HostJobsPanel；R04 分源消费 runsState/portsState 展示最后成功时间与显式重试）：按需汇总当前对话子 Agent、对话内后台命令、active_background_runs 与 list_listening_ports，支持全部/子 Agent/任务/端口筛选、展开输出、直达本地预览与停止；科研项目在「全部 / 任务」筛选下一并承载本机长作业与限流恢复票据
  components/useScopedBackgroundTasks.ts # 工作台后台任务与监听端口分源轮询 Hook（自 TerminalPage.tsx 外抽，R04 / M08）：接入 background-tasks-state 按项目作用域与请求代次独立维护任务与端口快照，切项目隔离旧缓存并丢弃乱序响应
  components/RightPaneResearchSignoff.tsx # 运行页右栏科研签字台与任务清单（M1b，2026-12-14；T03/T05 默认落「任务与清单」并同源消费 useResearchChecklist，顶部汇总与底部内联待获取列表统一锚定检索步读源与 R12 写根，步骤状态区分已采纳/独立副本进行中/归档未采纳/未开始，归档未采纳副本只读展示；T04a/T04b 待确认文献与待获取全文均原地开大窗 PendingConfirmModal / PaywallModal，点 PDF 走聊天右栏文件，切项目/切步骤取消在途读写并丢弃迟到响应；T08a 挂载 RightPaneTaskDraftSection 承载焦点步骤任务书阅读与编辑；T10 挂载 ChecklistInProgressSection 承载「正在进行」四态继续回访）：承载科研项目的「任务与清单」与「审阅与签字」（锁定候选对象、独立重跑核验与四段科学差异、批量返工单、侧边意见带回与带期望候选编号的采纳合并），同屏单挂载互锁
  components/RightPaneSchedules.tsx # 运行页右栏「定时任务」完整详情面板与项目定时摘要 Hook（2026-12-21）：提供 `useProjectSchedulesSummary` 供主对话概览浮层与右栏菜单共用，并直接在右栏挂载 `ProjectSchedulesView` 支持不离开主对话启停、运行、新建定时任务与管理文献雷达
  components/RightPaneSignoffParts.tsx # 右栏签字台子组件（自 RightPaneResearchSignoff 外抽）：ResearchStepList（「任务与清单」最上面的研究步骤主线）、SignoffScreeningSummary（签检索步先列纳入文献）、SignoffCandidateReceiptView（核验结果、数值与引用变动、侧聊带回意见；通过项与来源说明收进「核验记录」）、ToFetchInlineList、GuidanceActions与 RightPaneSignoffTabBody（签字采纳内页）；SignoffNoProject 为对话不属于项目时的空状态
  components/useSignoffRequest.tsx # 签字台接「去审阅」请求（tests/research-signoff-target-ui.test.ts）：重读步骤与工作区后再锁定到指定步骤，保存中不切换；SignoffTargetMissing 在找不到对象时请人重新选，不代选第一步
  components/RightPaneTaskDraftSection.tsx # 主对话右栏「任务与清单」内页的「任务书」阅读、编辑、开工、模型提议裁决、改动历史与双版本标签区块（T08a / T08b / T09，RightPaneResearchSignoff 挂载）：默认聚焦第一个未开工步骤（支持切步），未生成草稿时提示尚未生成且读取/展开零落盘；焦点步骤未开工或活跃工作区缺 TASK.md 时提供「开工」按钮（经 useStepKickoff + KickoffHost 原地展开 S07 选择并后台开工留在主对话）；焦点步骤活跃工作区根下存在 TASK.md 时展示「执行中的版本」（只读）与「下轮草稿」（可编辑且绝不改工作区 TASK.md）双标签；接入 TaskDraftProposalsHistory 展示模型提议裁决、改动历史与最近一次快照差异高亮，编辑保存经 use-task-draft-editor 走 CAS 并在冲突时接入 TaskDraftConflictCompare（tests/research-main-chat-taskbook-ui.test.ts、tests/research-main-chat-taskbook-history-ui.test.ts、tests/research-main-chat-kickoff-ui.test.ts）
  components/TaskDraftProposalsHistory.tsx # 右栏任务书的最近一次改动行级轻微高亮条（TaskDraftRecentDiffStrip）、模型提议列表（原文与建议左右对照、逐条采用/忽略/撤回及损坏 JSON 报错重试）与可展开改动历史面板（显示来源、时间、提议理由并支持连续 CAS 撤销，T08b）
  components/TaskDraftConflictCompare.tsx # 任务书多窗口并发编辑冲突提示与左右按行差异对照组件（T08a / T08b，导出 TaskDraftSideBySideTable 供冲突对照与模型提议「原文 / 建议」对照共用）：复用 tool-activity.ts 的 lineDiff 并排标出差异，仅提供「用我的版本覆盖」（带最新磁盘 revision 走 CAS，再变则重进对照）与「放弃我的改动，载入磁盘版」，杜绝静默覆盖
  components/TaskDraftInlineModal.tsx # 步骤任务书（TASK.md）原地只读预览与内联编辑弹层（自 StepFlow 外抽，ResearchMainStartCard S04 只读预览与 StepFlow 内联编辑共用，T08a / T08b）：支持 Markdown/公式渲染、未保存关闭确认，并复用 use-task-draft-editor 共用保存与冲突对照状态机
  components/ProjectProgressSection.tsx # 概览里的「整体进度」：分段进度条加逐步列表，点已保存的打开成果、点在做的去审阅与签字、点其余的去任务与清单（tests/research-progress-ui.test.ts）
  components/ResearchProgressButton.tsx # 科研项目对话顶栏的整体进度「4 / 8」，点开右栏概览；没有研究步骤不出现（tests/research-progress-ui.test.ts）
  components/ResearchChecklistButton.tsx # 科研项目对话顶栏「清单 n」文献事项按钮（T03，2026-12-15；数字不含待审成果，那部分归「待处理」）：仅在科研项目对话出现，与右栏「任务与清单」共享 useResearchChecklist 快照（读取失败显式提示），点击展开右栏并直达「任务与清单」页签
  components/HostJobsPanel.tsx # 本机长跑托管及可选限流恢复票据面板；启动 / 停止 / 核对后发 HOST_JOBS_CHANGED_EVENT 让顶部提示条马上重读（T03 自 WorkspaceFlowStrip 外抽，2026-12-15）：非科研项目挂在顶部工作指引展开区，科研项目挂在右栏「后台任务」
  components/WorkspaceFlowStrip.tsx # 运行页顶部工作空间指引与受控限流恢复条（M2a-2 / M2a-3，2026-12-14；T03 收起科研常驻条）：编程与日常目标项目保留折叠式工作指引、智能新开建议、限流恢复票据与 HostJobsPanel；科研项目常态不渲染，仅在存在限流票据、运行/异常长作业或边算边写隔离需确认时显示单行提示直达右栏「后台任务」
                             #   （宽屏经 asideSlot portal 挂进 pane-body 右列与左侧主对话+主状态栏平级并排，可拖宽记 localStorage，窄容器自动叠加）；
                             #   单行页签顶栏（+ 新建 / × 关单条 / 带回 / 升为主对话 / 清空 / 收起）+ 与左侧同高单行输入盒 + 32px 底栏（带主对话/仅侧聊开关 + 只读徽标 + AsideModelPicker 独立模型选择器）；
                             #   联动顶栏开合按钮与微点状态；支持 `/btw <问题>` 直发 / 斜杠 `/btw`（Tab 补全）/「+」菜单 / 主对话选区浮条「问侧聊」呼出、ChatMarkdown 渲染、单条/整条带回主输入框、升级为独立主对话标签与按主会话持久化恢复（tests/chat-aside-ui.test.ts）
  components/AcpQueuedBubbles.tsx # 原生 ACP 七家（Kimi / Gemini / CodeBuddy / Grok / Cursor / Antigravity / Qwen）的 Mesa 侧排队气泡（2026-11-30）：
                             #   挂在 ChatSurface 滚动流最底（当前轮实时回复下方），展示每条待发消息与附件卡、气泡内原地编辑器（IME 护栏、保留出图抬头与附件路径、回合已结束时显示「保存并发送」）、撤回与队首「立即发送 / 发送」
  components/LiveTurnTimeline.tsx # 原生活跃回合实时工具时间线（2026-11-30；2026-12-11 与过程行视觉统一）：
                             #   去掉独立圆角框与转圈，直接复用 ConversationView 的平铺过程行、DiffView / OutputView 与 M▁ 五态单主角光标；渲染进行中/刚结束步骤、流式输出尾段、ACP 行内 diff 与子 Agent 折叠进展，已落盘普通步骤按 callId 自动让位并经共享 expandedCallIds 跨落盘继承展开态
  components/TurnDiffCard.tsx # 每轮改动摘要卡（2026-11-30）：
                             #   挂在已完成并修改过文件的助手回答下方，默认折叠成「本轮改动 · N 个文件 +X −Y」，展开支持逐文件 diff、跳转预览/改动面板以及对任意差异行写行内批注并一键带入输入框
  components/CheckpointRewindDialog.tsx # 聊天回合工作区检查点回退确认弹窗与状态控制器（useCheckpointRewind，2026-11-30 / R03；2026-12-24 起可勾「对话一起退回」，tests/conversation-rewind-ui.test.ts）：
                             #   展示带磁盘文件指纹的 checkpoint_preview 差异文件清单（支持按文件勾选恢复子集）、绑定预览凭据提交回退并在外部编辑导致预览过期时拦截提示「重新预览最新差异」、展示回退前可恢复备份回执与部分失败明细，并可选同时把原提问放回输入框修改
  components/TerminalRewind.tsx # 终端 ⋯「回退到某一步…」（2026-12-25，tests/terminal-rewind-ui.test.ts）：列出有快照的提问，选一句进 CheckpointRewindDialog，只恢复文件
  components/ImageModelMark.tsx # 聊天出图模式里出图模型的标识：vendorForModel 认得出画 VendorIcon，认不出 / 没选画 Lucide Palette（不用图片图标，
                             #   放「+」旁像附件）；胶囊、「+」菜单「画图」、消息上方「出图 · 模型」三处共用；尺寸只收 12/13/14（Tailwind 类名写死）
  components/ImageModelPicker.tsx # 出图模型选择浮层：搜索 → 最近用过 → 推荐（各家最新）→ 按家族折叠；下方放不下翻到上方；
                             #   多网关时行尾写 gatewayLabel（「Codex 网关」，网关名常与 Agent 同名）；note / headerAction = 搜索框下一行说明与右侧小按钮
  components/InternalSessionsCard.tsx # 设置「数据与存储」→ Mesa 内部对话：条数/体积/最早、自动清理开关、保留天数、立即清理
  components/InsertMenuItems.tsx # 「插入技能/MCP」菜单条目：运行页收缩行、标签栏 ✦（仅终端层）、聊天输入框 ＋ 三处共用（只画 <li>，浮层由调用方定位）
  components/ConversationView.tsx # 对话渲染（聊天层 / 对话页回放 / 项目对话预览共用）：气泡与正文、一轮过程收在「已工作 X 分 Y 秒」下（过程行文件名经 `onOpenFile` 开右侧预览，只聊天层传），
components/SessionImportModal.tsx  # 会话导入向导弹层（SessionsPage 唯一挂载）：选 .ccode-sessions.zip → import_sessions_inspect 预览（逐条目标目录预填、按注册项目认 cwd、可逐条 EntryDecision）→ import_sessions_apply；Codex 内联 provider 会话顺带写客户端 provider 定义块（有密钥的绑定预选）；状态文案在 session-transfer.ts
                             #   展开为动作行（点行看差异 / 命令输出 / 思考），异常可直达输出；引用追问保留来源，搜索展开过程并钉住虚拟窗口；working 由聊天层传（进行中不收起）；
                             #   AI 回复不截断、用户长消息 UserText 量行收起；字号走聊天阶梯类（design-system「聊天正文排版」）
  components/ChatMarkdown.tsx # AI 回复 Markdown（共用 chat-markdown-html 的独立 Marked 实例、原始 HTML 转义）：长回复分节小标题按级别排、ChatCodeBlock（用户气泡里的
                             #   围栏代码同一套）、上屏后 useChatDecorations 跑表格壳 / 代码高亮 / 公式 / 引用胶囊 / 文件链接，支持 ```mesa-card 结构化卡片（ChatCards.tsx）与 ```mermaid 懒加载流程图（MermaidDiagrams.tsx），音频播放条、视频卡（ChatVideoCard：同 MediaPreview 经 grant_media_url 放行后 asset 流式播放，读不到不出卡）、图片卡
                             #   （图片卡点击：聊天层经 ChatImageEditContext 进输入框标注台接着改；只读视图有工作目录走右栏预览，随手聊弹 ChatImageViewer）
  components/ChatCards.tsx   # 聊天层风格 A（主题建筑感）结构化交互与显示卡片（ChatMarkdown 消费、ChatSurface 提供 ChatCardReplyContext）：10 类卡片（metrics / compare / steps / timeline / chart / drafts / links / quiz / form / scale），compare 支持列排序/筛选/复制表格，chart 支持图例开关与复制 CSV；全部跟随当前主题 --color-cta 与 14 套深浅主题自适应；外链仅放行 http(s) 经 openUrl 打开，form 提交直发当前对话、只读回放降级一键复制；纯解析逻辑在 chat-cards.ts
  components/ChatVisualCard.tsx # 对话内嵌可交互 HTML / SVG 沙盒卡片（ChatMarkdown 消费，2026-12-07）：复用 mesa-html:// 不透明源隔离协议，自动注入主题变量与高度回传，支持预览/源码切换、放大弹窗与复制源码；切分与拼装纯逻辑在 visual-reply.ts
  components/ChatLivePreview.tsx # 聊天流式预览渲染：StreamingMarkdown（结构化旁路 Codex / Qwen / OpenCode 原始 Markdown 分块冻结 + 末尾未闭合语法补全 + 行内 MesaCaret）与 LiveScreenPreview（读屏来源按 xterm 单元格还原标题 / 粗体 / 斜体 / 行内代码 / 代码块 / 等宽表格，按 useRevealedText 字符数精准裁切；tests/chat-live-preview-ui.test.ts）
  components/MergeConflictView.tsx # 保存撞车的对比合并：Monaco diff 左磁盘只读、右我的可改，保存右边以磁盘版本为基线，再撞车刷新左边
components/HistoryOverlay.tsx  # 「保存历史」全宽只读覆盖层（ProjectGroup）：project_history 的 first-parent 主线 git log 翻成白话时间线（翻译层 history-view.ts），merge commit 的「保存进项目」按工作区名换步骤名；工作区分支过程提交不单列、成果经「✓ 保存进项目」体现；Esc 关，缺 Git 就地 GitInstallOffer 装好重读
  components/SlidesPreview.tsx # PowerPoint 逐页大纲（标题 / 要点 / 第一张图 / 备注 / 首页缩略图）+ 看原样（PDF）
                             #   schematic-forge 渲出的 PPTX：figurePreview 显示同名 PNG，PPTX 更新时标「生成时的预览」
  components/OfficePdfView.tsx # Word / 幻灯经 LibreOffice 转出的 PDF 视图（原文件改了重转）
components/SelectionFloatBar.tsx  # 选区浮动动作条（PdfPreview / FilePreviewEditor / PdfContinuousView 共用）：在选区末端下方显示可键盘聚焦的动作，浮条获焦时以 FloatingSelectionText 保留选段；pinned=true 时保留输入状态。FloatBarOverflow 承载低频动作。
components/ParagraphReviewEntryButton.tsx # 在稿件与大纲预览、编辑器选区提供「审我这一段」入口，从鼠标或键盘保留的选区接入只读侧聊
components/SelectionCommentBar.tsx # 右栏文档（Markdown 阅读态 / PDF / Monaco 代码与编辑态）划选就地批注与快捷键组件：InlineCommentForm 就地批注输入、useReadOnlySelectionHotkeys（只读区 C 批注 / ⌘L 引用）、MonacoSelectionCommentFloat（代码编辑区划选批注与带行号 ⌘L 引用，不劫持单键 C）
  components/NotebookPreview.tsx # Jupyter 笔记本按单元预览（Markdown / 高亮代码 / 输出文字图表格报错），「源码」切回编辑器
components/HtmlPreview.tsx  # 本地 HTML 沙箱预览（FilePreviewEditor 唯一消费者）：整页经 html_preview_put 换 mesa-html 地址进不透明源 iframe（HTML_IFRAME_SANDBOX），脚本照跑、隔离靠协议给的 CSP；相对 CSS / 脚本经 read_file_preview 内联、本地图换 data URL；编辑器只读到 256KB 时另读整份再渲染（自包含报告动辄几 MB，截半排不出来）；拼装纯逻辑在 html-preview.ts
  components/MediaPreview.tsx # 音视频预览：grant_media_url 放行后经 asset 协议流式播放，放不了的编码提示系统打开
  components/UnsupportedPreview.tsx # 本来就不在 Mesa 里预览的文件（二进制 / 旧版 doc、rtf）：中性说明 + 系统打开 / 在文件夹中显示
components/PreviewErrorState.tsx  # 文件预览统一失败态（Pdf/Docx/Xlsx/Slides/Image/Html/Notebook 预览与 FilePreviewEditor 八处共用）：原因 + 重试 + 可复制的文件类型；带路径的（二进制等无法内嵌）另给「用系统应用打开 / 在文件夹中显示」
  components/MdFrontmatterCard.tsx # md 阅读态开头 YAML 头小卡（只展示，超 6 项折叠，双击回编辑态第 1 行）
components/MdToc.tsx  # md 阅读态浮动目录（FilePreviewEditor）：顶部 28px sticky 条（子 layout 父 ref 未挂，自己取 parent 当滚动容器），≥3 标题才出，MutationObserver 跟正文变化；扫描与定位在 md-toc.ts
components/MermaidDiagrams.tsx  # md 阅读态 mermaid 围栏渲染（FilePreviewEditor 唯一消费者，lazy chunk——无围栏不加载，检测在 mermaid-blocks.ts）：securityLevel strict + sanitizeMermaidSvg 二次清洗、主题随亮暗、点开 Lightbox 缩放；渲染失败留原文回退不吞源码
  components/ChatImageViewer.tsx # 对话图片看大图弹层（Modal + ImagePreview variant="lightbox"：标题「文件名 · 尺寸 · 大小」经 onMeta，不套内层面板，缩放在底部浮条）：随手聊没有右栏预览时用
  components/ChatImageStage.tsx # 输入框上方的看图标注台（design-chat-layer §4.7）：盖住对话区、不挡输入框；
                             #   意见框 / 画笔 / 箭头 / 打码 / 裁剪 + 撤销清空，标注存原图坐标交回输入框；
                             #   onQuickText 给了 = 从对话里点进来接着改的图：改图提示 + 「移除背景 / 调整画幅」写进输入框（不直接发）；
                             #   MarkupLayer = 标注的 SVG 画法（标注台与缩略图共用，几何与导出同源 image-markup.ts）；
                             #   size = 已知原图宽高（借聊天图片缓存时给），区域在上屏前量（随台子高度重量）、量好前不画图（免得撑出滚动条量错），不淡入；
                             #   输入框收「改这张图」用 layout effect，灯箱里点「标注 / 改图」与灯箱收起同一帧（2026-11-24 逐帧打点核实）
components/ImageMarkDialog.tsx  # 审阅给一张图加意见的弹层（2026-11-13）：在图上拖红框（可多个）+ 一句话，加入意见时带红框的图经 exportMarkup + saveClipboardImage 存盘、路径随意见交给 AI（拼图出错这类划不了字的问题）；几何与导出沿用聊天标注同一套 image-markup.ts；审阅态点正文图（FilePreviewEditor）或图片预览「框选加意见」（ImagePreview）进
  pages/ConsultPage.tsx      # 研讨页（2026-11-11）：不在导航里的主区页，只放 store.consultOpen 那一场的 ConsultView；showConsult（侧栏研讨行、「去看看」、工作台进行中的研讨）打开它；没打开的给空态与「请几家研讨…」
  components/ProjectTree.tsx # 侧栏项目树（展开态）：一节一节平铺——置顶对话 / 其他打开的（这两节可折叠，记 ccode.railCollapsedSections，收起保留数量与状态）/ 随手聊，再是「项目」标签行（只报计数、只数课题，2026-10-26 挪进滚动区、排在随手聊下面；添加入口 2026-10-27 挪到侧栏顶部「新项目」）与课题；
                             #   store 的 railSearchReq（标题栏放大镜 / ⇧⌘F 置位，挂载时也领——探出层的树比请求晚挂；2026-10-27 起树里不再占一行）开 RailSearchPalette（对话和项目一起搜，料由 searchSources 现组：置顶 / 随手聊 / 各课题的全部对话，
                             #   不受「展开更多」限额），树本身不再就地筛。树滚动区顶 6px / 底 12px 渐隐（底部留 12px 内边距），项目标签左缘对齐导航图标；置顶 / 其他打开的标题前置折叠箭头。`liftCurrent`（只 App 里探出层传）时正聊着的课题（currentKey 对应行）整块提到随手聊上面、不参与拖动排序；展开侧栏不提（2026-10-25 用户）。分三层：分节标签 RAIL_SECTION_LABEL / 课题行最前
                             #   renderFolderToggle（文件夹图标，悬停换箭头，点它开合）+ 课题名 13px 加粗 l2 分组标题 / 随手聊与各项目下子对话统一经外层 `ml-3.5 border-l pl-1.5` 缩进并挂细引导线（2026-12-18），长标题经 RailTitle 悬停自然滚动展示全文
                             #   工作区清单（课题的工作副本）在开着的对话出现认不出归属的目录时重读一次（reposTick；开步刚建的副本），
                             #   重读后仍认不出的签名不变、不反复读
  components/RailTitle.tsx   # 侧栏对话标题悬停自然滚动组件（2026-12-18）：无省略号，短标题零遮罩、溢出长标题常态右缘柔淡，鼠标停留 260ms 后按匀速向左平顺滚出全文并驻留 1.3s 再滑回起点，移开随时丝滑复位，尊重 prefers-reduced-motion
  components/CoachTip.tsx    # 一次性悬浮气泡（2026-10-27 侧栏多选起用）：只管画（标题 / 正文 kbd / 按钮 / ×、小三角朝左 / 下 / 上）；showFloatingCoach = 挂 body 浮在锚点旁（右边或下面，量过自己再摆、同时只有一个、点外面 / Esc / 指定滚动区滚动 / 窗口变大小收起）；何时出由 coach-tips.ts 管；样式 App.css .ccode-coach
  components/shortcut-nudges.tsx # 用鼠标做了本有快捷键的事时提醒快捷键：关对话到第 2 段 → ⌘W / Ctrl+Shift+W（侧栏 × / ⋯ 与对话头 ⋯ 共用一份计数，确认框开着不出）；对话头 >_ 聊天 ↔ 终端点到第 3 下 → 切换快捷键（tests/shortcut-nudges-ui.test.ts）
  components/RailSearchPalette.tsx # 「搜索对话和项目」弹层（2026-10-24 照 Claude 客户端；R34 接入当前/全部项目范围与按需正文检索门禁）：Modal + body portal 管焦点，combobox/listbox 管结果选择；打开由宿主回调，状态与关键词筛选在 rail-search.ts，慢响应防串项目与查看零自动附带在 cross-project-lit-reuse.ts
  order-schedule.ts          # 派活单「定时」一栏 → 定时任务周期（parseOrderCadence：每周X / 每天 / 工作日 / 每 N 小时 + 时刻，认不出回落每周一 9:00 标 guessed）+ cadenceLabel（tests/order-schedule.test.ts）
  team-apply.ts              # 研究流程团与项目专家团请进项目单一出处（2026-12-04 从专家团页抽出，R22 升级）：applyTeamToProject / executeConfirmedFlowTemplateChange（经并排比较确认后加到研究流程，已有流程默认追加、可选整套替换；空项目或不支持零副作用）/ listSelectableTeams（tests/workspaces-select.test.ts、tests/expert-teams-ui.test.ts）
  expert-team-actions.ts     # 专家团库按目标/职责/交付物检索与分类筛选、技能/MCP 依赖缺项核查，以及「临时使用」「保存到项目」「加到流程」三项互不越界独立动作与新旧流程并排比较纯逻辑（R22 / V22A / V22B）（tests/expert-teams.test.ts、tests/expert-teams-ui.test.ts）
  expert-preset-version.ts   # 专家角色契约（所需输入/停止询问条件/依赖技能）往返编码、同一 Agent 双职责指令差异预览与同模型族相关性标注、无密/无项目正文/无授权预设导出与导入重选本机连接、项目固定版本升级本地差异保留及批量套用逐席回执与仅重试未完成项纯逻辑（R23 / V23A / V23B）（tests/project-agents.test.ts、tests/project-agents-ui.test.ts）
  collab-controlled-dispatch.ts # 多会话列表↔并排布局与执行解耦审计、受控跨栏派发校验（指定收件人/材料版本/单层委派/权限不扩张/预算轮次/投递未知单动作暂停）及「分头 + 指定主持 + 条件接力（等待人工采纳再启动下游）」状态机（R24 / V24A / V24B）（tests/collab-desk.test.ts、tests/collab-desk-ui.test.ts）
  project-add.ts             # 「新项目」两条路单一出处（2026-10-27，2026-11-14 移除示例课题）：openNewProject / openAddExistingFolder 与 projectAddMenuItems，侧栏顶部按钮菜单、⇧⌘N、命令面板共用
  project-lifecycle.ts       # 项目新建、仅打开（零写盘）、登记为项目与重新定位纯逻辑（R06 / V06A / V06B）：目录预检归一化、目标路径与按需模板影响预览、路径别名复用、复制项目身份冲突与零写盘打开请求构造（tests/workspace-resume.test.ts）
  project-exit-transfer.ts   # 项目归档、退出分层管理、受控复制、跨盘搬迁与跨机移交试读纯逻辑及 DTO（R09 / V09A / V09B）：三档复制范围与默认排除项、云同步目录识别（与 projects/exit_transfer.rs 镜像）、活跃/归档分组分流及移动/回收站门禁判定（tests/session-transfer.test.ts）
  rail-search.ts             # 搜索弹层纯逻辑（打开请求走 store 的 railSearchReq，不在这里；R34 支持当前项目优先与项目范围过滤）：空查询=最近对话 50 段；有查询=命中项目在前、命中对话在后（当前项目优先，标题命中先于只命中文件夹名），多词全中；可按真实光标状态筛运行中 / 等确认 / 未读
  cross-project-lit-reuse.ts # 跨项目找回分层检索与文献题录复用纯逻辑（R34 / V34A / V34B）：当前项目决定与标题优先的分层工作现场搜索（tieredWorkspaceSearch）、切项目防串慢返回代次门禁（createProjectScopedQueryGate）、仅查看零自动附带守卫（openSearchHitForViewing）、同名不同 DOI 防误并与有依据预印本—正式版关联聚类（clusterCrossProjectPapers）及默认仅将正式版题录加入目标项目积累账预览计划（buildCrossProjectLitReusePlan）（tests/rail-search.test.ts）
                             #   （2026-10-23 照 Claude 客户端侧栏，不再按工作方式分组；置顶 / 课题 / 未添加三段，段内可拖动排序）
                             #   （注册项目 + list_workspaces 推导的「未添加」仓库段；重拉触发=store.projectsVersion 管理动作代数
                             #   与 projectPaths 签名变化）。行点击=onSelect(repoPath)（App 侧 setSelectProjectReq+setPage）；
                             #   行右键=重命名/复制路径/从 Mesa 移除/清除痕迹/删除目录，动作自持（invoke+confirmDialog+toast），
                             #   完成后 loadProjects+bumpProjectsVersion 通知本树与项目页重拉；
                             #   课题对话列表最上面挂研讨行（2026-11-11，consult_list + consult-event 重读，挂哪几场 consult.ts sidebarConsults、光标 consultCaret，点了 showConsult）；课题 ⋯「请几家研讨…」→ openConsult；研讨页时 currentKey 取研讨所在项目
                             #   2026-10-23 挂对话（纯逻辑 sidebar-chats.ts）：最上面「随手聊」、节头名字后的箭头开合对话（默认只展开运行页
                             #   正看着的那个，人手开关记 ccode.projectTreeChats）、每个展开文件夹固定默认列 5 段（folderChatLimit，不按侧栏空位自动补满，2026-12-04）+ 「显示更多 / 收起」（不写段数，10-31），行尾运行状态光标（RunCaret，收着也报）；
                             #   点对话 openConversation（只看不起进程）；点课题名进项目页并展开它的对话（10-24）；行尾悬停 ＋（startProjectChat / openQuickChat）与 ⋯ 平时不占宽（随手聊的 ⋯：对话页看全部随手聊 / 归档 7 天没动的，2026-10-26）；置顶一节的对话行尾小字写所属课题（originOfChat，悬停让位给 ⋯）；收着的课题之间只隔 1px、展开的那节上下留 pt-3（10-27）；对话多选（⌘/Ctrl 点、⇧ 点、⇧↑↓，选中铺 .ccode-rail-picked，树底「已选 N 段」条 + 选中行右键同一份批量菜单：置顶 / 归档，10-27；一段段归档 / 置顶到第 2 次贴下一段出 CoachTip 提醒、第一次选上一段时条上面教怎么接着选，各一次）；来回点两段提醒 ⌃Tab（noteSwitch）、⋯ 关对话计入 ⌘W 提醒（shortcut-nudges）；
                             #   对话行尾 ⋯ 与右键：在右侧分屏打开 / 关掉这段对话（Mesa 里开着才有）/ 重命名 / 归档 / 在对话页查看；行尾只一格：悬停时 ⋯ 原地顶替运行光标、不放 ×（10-31）；删除走菜单就地二次确认（10-31）；会话列表自己保鲜（展开拉一次、看得见时每分钟）；拖动按整块（tabDragShift）；
                             #   2026-10-24 第二期（运行页标签条退场）：开着、列表里还没有的挂在文件夹最上面（openTabRows，带 ×，经 store.requestCloseTab 关），
                             #   不在任何项目里的单列「其他打开的」（展开态没有「运行」行了，在跑靠各行行尾的光标 + 折起项目头上的光标）
                             #   （2026-10-17）根节点 flex-1 吃满父 flex 列（否则长列表被 aside overflow-hidden 裁掉不滚动）；
                             #   搜索框 .ccode-rail-search 玻璃薄雾、课题 >5 个才出；active=page 是项目页才铺选中底，
                             #   否则当前课题只加粗；
                             #   （projectRailStatus 复用），待处理黄点归顶栏收件箱不在此算。选中高亮吃 contextLabel.projectPath
                             #   （项目页唯一写入方的当前项目镜像，单一事实源）。「＋ 添加项目」经 store.addProjectOpenReq
                             #   一次性请求交项目页（完整注册流程在那里），同时 setPage("workspaces") 保证消费方已挂载。
  components/RenameProjectModal.tsx # 重命名项目弹窗（register_project 幂等 upsert）：从 WorkspacesPage 拆出（页面是懒加载 chunk，
components/ProjectIdentityHeader.tsx  # 项目页身份头（WorkspacesPage 唯一消费者）：注册名/路径（~ 折叠）/工作方式与课题主题就地编辑（写 project.toml）、config 警告行、未注册给「添加到 Mesa」；⋯ 菜单（设置/编辑器/历史/从 Mesa 移除）经 ProjectChromeAction 一次性请求 chromeReq 驱动，动作由页面执行
                             #   侧栏树在主 chunk，静态引入会把整页拖进主包），树右键与页面共用同一份
  navigation.ts              # 侧栏左下角工具页清单 RAIL_TOOL_ITEMS（连接 / 工具库（聚合 skills 与 mcp）/ 用量）
navigation-icons.ts        # 九页＋新对话/新项目/搜索/定时任务的 Lucide 图标表 NAV_ICONS（图标单一出处）：侧栏三段（App.tsx）、navigation.ts 工具菜单、命令面板、连接页 agent 分组头共用——换图标只改这里（2026-10-27 用户拍板「对话管理」统一 NAV_ICONS.sessions 弃放大镜）
ipc.ts                     # 类型化 Tauri invokeCommand 封装：命令名受 src/generated/commands.gen.ts（scripts/gen-commands.mjs 从 lib.rs 自动提取）编译期约束
types.ts                   # 共享 DTO 与小闭集总表（全前端 100+ 文件 import，已逐步接入 src/generated/dto.gen.ts ts-rs 编译期生成类型统一再导出）：Profile/ComboSurfaceDto（逐字段通道表）/Gateway*、会话（SessionMetaDto/瘦身/搜索/导入导出）、工作区（评审冻结/合并/PR/产物）、人工事项、任务卡、用量（含活跃度四列口径）、MCP、定时任务、目标 Run/评审快照等后端 DTO，另出十家 agent id 清单与 AGENT_PROTOCOLS。纯类型＋常量、不放逻辑
  App.css                    # 主题令牌与壳层样式。侧栏罩色：展开 42%、图标态 28%、选中行 88%；Linux 与减少透明度回落实心
  feedback.ts                # 反馈与提需求纯逻辑（2026-11-02 加 localStatsText：本机使用计数一行，勾选才进自动附带段与负载）：类型闭集/环境行/正文与主题拼装/mailto 与网页邮箱链接/端点负载/截图常量（≤3 张 ≤2MB）/发送方式闭集与默认（记本机 ccode.feedback.channel）/附件注记（tests/feedback.test.ts）
  components/FeedbackModal.tsx # 反馈表单弹层（帮助菜单、诊断弹窗「附到反馈」、设置→关于三入口）：端点已配只走端点，否则用户选发送方式（邮件应用/网页邮箱/邮箱直发）；附件=截图缩略图+诊断包（默认经 CompactDiagnosticsPreviewPanel 预览并附上不含日志与研究内容的精简诊断包，完整诊断包另选，后端按路径白名单自读）；邮件类通道附件落盘+交接提示（清空/保留草稿由人定）；邮箱直发配置视图（保存并测试、结果就地显示、首存失败回滚授权码）
  components/CompactDiagnosticsPreviewPanel.tsx # 反馈弹层精简诊断预览与按段剔除组件（R37）：默认不含日志、本机路径、私密标题与研究内容，取消零落盘零外发；提供「完整诊断包（另选）」显式入口
  components/UpdateNotes.tsx # 更新说明渲染（Markdown→浅底框，原始 HTML 转义、链接/图片只留文字）；设置→更新卡片与帮助「检查更新」弹窗共用
  components/UpdateProgressBar.tsx # 更新下载进度条（总大小未知画不定进度、已知按真实字节，不用固定宽度占位）＋ UpdateInstallProgress 整块进度（分段文案 + 百分比 + 条，下完保持满格换字）；设置→更新卡片与帮助「检查更新」弹窗共用
components/BackgroundTasksPanel.tsx  # 设置页「后台任务」卡（SettingsPage 唯一挂载）：active_background_runs 2 秒轮询列 Mesa 替你跑的无头 Agent（定时任务、起名摘要等），run_cancel 停单条——给无头任务一个人能停的出口，不用干等超时（tests/background-tasks-panel.test.ts）
  components/ChatBetaBadge.tsx # 聊天层说明（useChatBeta + ChatBetaNotes）：仅在兼容模式（测试版/简化）或本机 CLI 新于核对版本时在模型菜单右上角显示统一 Info 图标，提供版本提醒与「改用终端模式打开 / 切到终端」兜底；正常原生聊天不常驻
  components/HelpDialogs.tsx # 帮助菜单三个内容弹窗：诊断与日志（日志按级别筛/计数/复制 + 导出诊断包 → 附到反馈）、检查更新（打开即查；状态/更新说明/下载进度/安装，安装走 useAppUpdateInstall）、关于（图标/版本复制/更新状态只读 store/仓库与许可入口，许可页同弹窗切换）；快捷键速查曾短暂存在后按「不与命令面板/设置/说明书重复」删除（2026-10-12）
  components/InboxPopover.tsx # 顶栏「待处理」胶囊（macOS / Windows）与页内条（Linux）共用的收件箱下拉列表（P1w 升级接管拍板队列）：按项目分组、行内允许/拒绝、悬停收起、键盘 J/K/↑/↓/Enter/A/R/E/Esc、统一 ccode-composer-popover 材质与常驻顶栏计数头，含开发版预览开关（tests/inbox-popover-ui.test.ts、tests/expert-teams-ui.test.ts）
  use-inbox-queue.ts         # 待处理浮层拍板队列 hook（P1w）：合并收件箱 + pending_review 待验收目标，浮层打开时订阅 chat_channel_snapshot / chat-channel-* 提供行内审批与模块级 5 秒撤销窗口
  components/ThirdPartyNotices.tsx # 「开源许可与致谢」内容区（帮助→关于、设置→关于共用）：致谢与数据来源（Markdown 阅读版式，许可全文收进 details，链接交系统浏览器）/ 组件许可（可搜索）两页签；清单读一次进程内缓存
  third-party-notices.ts     # 随包许可清单解析纯逻辑：依赖表拆组拆行（跳过代码块里的 ##、丢弃文件头生成说明）+ 按名字/许可搜索（tests/third-party-notices.test.ts 含真文件格式守卫）
  components/MesaMark.tsx    # Mesa 光标标志的字标版（去底板，M 跟文字色、光标品牌琥珀 + 深色底余辉，viewBox 裁到图形、底边即基线）；聊天空态问候在用。
                             # MesaStatusMark = 聊天状态 M▁ 字标本体（五态光标物理编舞：thinking/read/write/cmd/steady，ConversationView 进行中步骤与 MesaStatusLead 共用）；
                             # MesaStatusLead = 聊天生成中那一行的 M▁ + 结构化状态词（纵轴翻牌 + 文件名虚下划线 / 命令胶囊 / 增删数，样式 App.css .ccode-status-lead）；
                             # MesaCaret = 实时预览末尾的插入符
  components/MesaThinkingDots.tsx # 聊天「回到最新」浮钮生成中的三枚琥珀光标：每 3.2s 随机换队形（jump-formations.ts），位置走 CSS translate 过渡，呼吸在 App.css .ccode-jump-dots；减弱动态效果时不换队
  components/CommandPalette.tsx # ⌘K 面板：默认列表 快速操作/最近项目（list_projects 前 5）/页面（快捷键跟随设置）/外观/帮助；设置分区（SETTINGS_SEARCH_INDEX）、单个主题、较早项目、外链只在搜索时出现；「切换主题…」进主题网格（与设置页主题卡同长相、7 列深浅上下对齐、方向键四向移动、当前打勾；色样懒加载 App.css?raw；跟随系统只列与系统同深浅的一排并走 pickThemeNow）；输入法组词 Enter 不执行、↑↓ 循环、键盘移动跟随滚动；帮助类动作经 onHelp 交 App 的同一批弹窗（「上手引导」直接调 openOnboardingGuide）
settings-search.ts         # 设置页搜索索引单一出处（SettingSectionId 与 SettingsPage SETTING_NAV 一一对应）：每档带别名——写用户会打的词不写字段名（搜「代理」落「网络」、「卡顿」落「终端」）；searchSettings 四档排序＝档名命中 > 别名全等 > 别名包含 > 复合词拆半两半都命中（「依赖体检」这类连打词）；只搜到档不做逐行高亮——开关类设置高亮一半控件比多看一个分区更费解（CommandPalette 设置分区消费；tests/settings-search.test.ts）
  profiles-pane.ts           # 连接页左栏「打开某一项」请求的 localStorage 键（设置页「去连接页设置」→ 出图模型）；单独成文件，免得设置页静态引用整个连接页
  money-format.ts            # 金额千分位两位小数 groupedMoney（用量页费用、网关余额共用；币种与 ≥ ~ 前缀由调用方拼）
rel-time.ts                # 相对时间白话 relTime（刚刚/N 分钟前/N 小时前/N 天前，超 30 天回落日期）＋悬浮绝对时间 absTime：白话双层（相对为主、绝对降为悬浮 title），定时任务行/雷达卡/验收账/内部对话卡/侧栏搜索等列表行共用（tests/rel-time.test.ts）
                             # shortWhen：列表统一的「什么时候」（7 天内相对、更早「9月10日」、跨年带年份；nowMs 显式传，工作台用）
  project-tree.ts            # 侧栏项目树置顶与组内顺序纯逻辑：togglePin / splitPinned（置顶段按先后、移出原分组）/ parsePins（坏数据当空表）/ applyOrder + reorderGroup（拖动排序，只比同组相对先后）；
                             #   localStorage ccode.projectTreePins；tests/project-tree.test.ts
  pricing-rows.ts            # 设置页「自定义定价」表格 ↔ pricing.json 及预算/定价编辑防呆纯逻辑：parsePricingFile / serializePricingRows（只有两价且美元的行写回老格式
                             #   [输入, 输出]，填了缓存价或人民币写对象，与 pricing.rs parse_entry 同口径）、pricingRowProblem 行内校验、resolveDailySpendGuardCommit 每日花费上限校验与 shouldApplyPricingRead / resolvePricingSaveCompletion 版本并发锁；tests/pricing-rows.test.ts
  usage-dist.ts              # 用量页分布区纯逻辑：shareOf/barWidthPct/sharePctLabel、visibleDistRows（先露 10 行、≤12 行不折）、
                             #   toTsv（复制表格，格内换行/制表符压空格）；tests/usage-dist.test.ts。StatsPage 的 DistList 统一渲染六个页签
  usage-analytics.ts         # 用量页高级汇总纯逻辑（2026-12-07）：tokenCompositionSegments（输入/缓存读/缓存写/输出构成细条占比）、effectiveCacheSavings（缓存节省金额口径）、groupUsageProjectFilters、buildMultiAgentTrend（与总览同口径的按 Agent 趋势矩阵）与 buildSmoothLinePath（单调三次平滑样条曲线）；tests/usage-analytics.test.ts
  phone-drop.ts              # 从手机添加纯逻辑（docs/archive/design/design-phone-drop.md）：条目动作可用性（其他文件不放进项目）、放进哪个项目
                             #   （对话目录所在科研/办公项目最长匹配，否则最近打开；编程不放）、状态/收件箱/停止原因文案、
                             #   已配对手机的「上次用」行（tests/phone-drop.test.ts）
  phone-drop-store.ts        # 从手机添加界面状态（独立 zustand）：接收状态、收到的列表、弹层、目标输入框；后端三事件只在
                             #   usePhoneDropEvents（App 挂一次）里接，输入框只从 deliveries 取自己那份（防多监听器各改各的）；
                             #   starting 期间丢弃旧会话迟到的「已停止」事件；openForComposer：有已配对手机就直接开始接收不弹窗；
                             #   没有目标输入框时收到东西自动弹窗（onArrive 交 App 发系统通知）
  screen-capture.ts          # 跨窗口「随手抓一屏」前端状态与来源标注（2026-12-07）：formatCaptureContextLine（拼前台应用名与窗口标题），
                             #   useScreenCaptureStore 衔接 ChatComposer「＋ → 随手抓屏」、命令面板与系统托盘事件（tests/screen-capture.test.ts）
  session-secrets.ts         # 防泄露「临时口令输入卡」变量名校验与无明文通知拼装（2026-12-07）：validateSecretVarName（拒系统/Agent 保留键）与 formatSecretInjectedNotice（tests/session-secrets.test.ts）
  components/SecretInputModal.tsx # 聊天输入框「＋ → 注入临时口令」弹层：掩码录入临时脚本口令、查看脱敏尾号列表与一键撤销，明文不经对话历史
  components/ProjectFilePicker.tsx # 聊天输入框「＋ → 引用项目文件」弹层：list_recent_files 最近改过的在前、search_files 搜整个项目（只留文件）、
                             #   每次打开是列表（可换网格）、滚到看得见才画缩略图（file-thumb.ts）、点行多选、双击直接添加；添加 = ChatComposer addPathAttachments（同「文件或图片」）
  prompts.ts                 # 常用提示词纯逻辑（2026-10-30）：promptLabel（没名称拿正文首行）/ promptPreview / filterPrompts（名称前缀优先，/ 面板用）/
                             #   applyPrompt（/ 时整段替换，「+」时空框直填、有字另起一行）/ moveId；tests/prompts.test.ts
  agent-instructions.ts      # 十家 Agent 独立指令编辑、版本行级对比与通道投递分级纯逻辑（R13）：与 agent_instructions.rs 共读 tests/fixtures/agent-instruction-channels.json，零费用本地组合预览与提示词不可提权提醒（tests/agent-instructions.test.ts）
  instruction-layering.ts    # 七层指令叠加（个人→Agent→连接→项目→角色→任务→本轮）、结构化偏好优先级与本轮忽略、必需规则冲突与越权零扩权核查、双项目同角色差异对比及任务冻结快照/断线重试核查客户端（R14；tests/project-agents.test.ts）
  main-chat-capability.ts    # 主对话真实运行能力探查客户端、换 Agent 能力差异解释、项目身份会话生命周期状态机与跨项目上下文隔离守卫（R47 · V47A/V47B，全程 0 隐形分类模型调用；tests/project-context-load.test.ts）
  components/InstructionLayerPreviewCard.tsx # 七层指令叠加、结构化偏好勾选忽略、运行中任务冻结快照/下一轮补充说明与双项目同角色差异预览卡片（R14，复用于 Agent 指令页与发送前预览）
  components/AgentInstructionEditorPanel.tsx # 连接页「Agent 指令」单栏页（R13 / R14）：默认只露「所有 Agent 共用」「只给某一家」两个输入框和一个保存（一次存完所有改过的 Agent 与连接）；更多设置（共用 / 系统级 / 按连接）、实际发出去的内容（场景 / 项目 / 角色 / 双项目对照、计费试跑、技术细节）、历史版本默认折叠；新开对话会被拦时在输入框下直接提示
  components/InstructionGlobalSync.tsx # 「同步到它自己的全局指令」的界面：这家原有全局指令（只看）、没对上时的提示与留哪份、「更多设置」里的开关行、行级对照（历史版本共用）；写盘全在后端
  instruction-sync.ts        # 全局指令同步的状态类型（镜像 agent_instructions/global_sync.rs）与 `useInstructionSync`：读各家文件现状、问选中连接是否已能读到，窗口重新聚焦时重读
  prompt-store.ts            # 常用提示词界面状态（独立 zustand，全应用一份）：首次用到才 list_prompts、增删改排走后端再替换；管理弹窗开关 + 带输入框原文的 draft
  components/PromptManager.tsx # 常用提示词管理弹窗（App 全局一处；入口：聊天输入框「+」组头「管理」/「把输入框存成提示词」）：列表 ↑↓/编辑/删除，编辑就地换表单
  components/PhoneDropDialog.tsx # 从手机添加弹层（App 全局一处；入口：聊天输入框「+」/ ⌘K / 收件箱「手机」）：二维码（后端 SVG，
                             #   data: URL 进 img）+ 地址复制 + 换地址（电脑名 / 各网卡 IP）+ 「扫了打不开？」；有已配对手机时顶上是状态卡、
                             #   二维码收进「配对新手机」、已配对的手机折叠（移除）；收到的列表带 96px 缩略图（读一次画小图只留小图，
                             #   模块级缓存）、点开走 OfficePreviewModal（displayName 用原名、↑↓ 翻、右下一个后续动作）、文字就地展开；
                             #   从输入框打开的「收起」接收继续，⌘K 打开的「完成」即停止
  components/ClientOpenDialog.tsx # useClientOpen 钩子 + 确认层（R38 补 requested_open 两阶段接手确认）：对话页底栏/右键菜单与工作台项目行共用；预检有 note/warn/fix/block 先弹层，发出深链后记为已请求打开并保留原会话返回路径，确认外部接手后才结案（异常留在原任务零自动换号零重复执行）
  external-terminal-dirs.ts  # 外部终端弹窗目录记忆纯逻辑（ccode.externalTerminalDirs）：默认预填上次打开的项目（过滤/折回内部隔离 worktree 与 scratch），合并手动浏览打开过的目录、已注册项目与 CLI 最近仓库生成「最近项目」（tests/external-terminal-dirs.test.ts）
  components/ExternalTerminalDialog.tsx # 外部终端打开/继续弹窗（ProfilesPage / SessionsPage / ProjectTree 共用）：选工作文件夹（默认上次打开的项目，最近项目一键点选 + 系统目录浏览，目录逻辑在 external-terminal-dirs.ts）、启动模型与思考档位、「默认权限 / 完全访问」档位（可勾选记住为默认），底栏一键打开外部终端或复制带文件夹与权限的启动/继续命令
  components/OfficialLoginModal.tsx # 官方账号卡片式登录弹窗（2026-12-07，ProfilesPage 挂载）：展示登录方式选择、打开浏览器登录主钮、一次性设备码复制、回调粘贴提交、脱敏过程日志与终端兜底入口，纯逻辑在 official-login.ts（tests/official-login.test.ts）
  runtime-overrides.ts       # 单条连接运行环境覆盖纯逻辑（2026-12-07）：引号感知 CLI 启动参数拆分/格式化（parseCliArgs / formatCliArgs）、各家已实证配置目录搬迁变量映射（与后端 agents::config_dir_env_for_agent 对齐）、摘要统计（tests/runtime-overrides.test.ts）
components/AskAiModal.tsx  # 「问 AI」弹层（App 全局挂一份，store.askAiReq）：选 Agent/连接/模型，可勾「设为默认」（记忆存取在 ask-ai.ts）；beginAskAi = 三处共用入口（ScheduleSection / ProjectGroup / ProjectFilesView），先拼项目上下文包（composeLaunchPrompt），上次的选择仍有效就直连进终端不弹窗；startProjectChat 只委托 quick-chat-launch 的 openProjectChat（侧栏项目行「＋」与项目页「＋ 新对话」共用）
  components/FileTypeMark.tsx # 全站统一文件类型图标：FileTypeGlyph（代码/标记/配置类自动用无底框 IDE 风格彩色矢量符号，含 M↓/React/TS·测试/JS/Rust/Python/{}/TOML/TeX 等，办公/科研沿用 Lucide 语义线条，浅色主题由 .ccode-file-glyph 压暗）
                             #   + FileTypeMark（15px 槽）+ FileSymbolMark（16px 槽，供 TurnDiffCard 等清单使用）
  components/DiffFileTree.tsx # 改动面板层级目录文件树（从 GitPanel 外抽）：顶部常驻胶囊筛选框 + 垂直缩进引导线 + 专业文件符号 + 绿增/蓝改/红删状态文件名与无框 5px 语义状态圆点 + 窄栏底部单文件顶条（DiffActiveFileBar）
  components/DiffBody.tsx    # 改动面板 diff 正文（从 GitPanel 外抽）：2px 语义细条 · 紧凑行号/符号槽 · 复用 code-highlight 按文件后缀懒加载克制语法高亮并与 pairIntraline 行内增删高亮无损共存 · 无衬线块头 · 行级批注编辑
  components/PagePanel.tsx  # 整页面板外壳（连接页添加 / 编辑连接、网关库）：盖住内容区、fixed 对齐 .ccode-app-main、右侧滑入；‹ 返回 / Esc、
                             #   底栏常驻、内容居中单列；打开时主内容区 inert，hidden 时藏起不卸载（design-system「整页面板」）
  components/MonacoField.tsx # 表单里的受控 Monaco 输入框（编辑连接「配置」视图，ProfilesPage 懒加载）；没设过 MonacoEnvironment / 主题时自己补
  components/CliSetupDialog.tsx # 「插件、钩子与规则」只读一览：挂在应用外壳，openCliSetup(agent, cwd) 打开（「＋」菜单与连接页 ⋯ 两处；tests/session-options-ui.test.ts）
  components/ConfigFileEditorDialog.tsx # 连接页 Agent ⋯「编辑配置文件…」弹层（ProfilesPage 懒加载）：按文件分页签的 Monaco 编辑器，每文件一个 model；
                             #   没设过 MonacoEnvironment / 主题时自己补（单独打开时文件预览可能还没加载）；保存后只刷新这一页
  components/ConfirmDialog.tsx # 全局确认/提示框（confirmDialog/alertDialog，126 处共用）：语气图标 + 结构化正文（标题/对照表/注意条，
  components/SystemPermissionDialog.tsx # 全局系统隐私/通知权限引导弹层（openSystemPermissionGuide / SystemPermissionDialogHost）与设置页「系统权限」集中状态卡（SystemPermissionsPanel）；实时查状态、切回自动复检、一键拉起原生授权或跳对应系统设置页
  components/LocalSpeechSettingsCard.tsx # 设置页「通用 → 本地语音识别」按需下载卡（2026-12-21）：两档模型（轻量 / 标准推荐）独立下载、切换、取消与移除，含共享运行时状态、进度条与识别语言下拉
                             #   解析在 confirm-dialog.ts）+ 危险钮 dangerActionClass、按钮动词推断、危险默认焦点给取消
  components/DoctorDialog.tsx # 项目体检闸门（docs/archive/design/design-project-doctor.md）：doctorGate(id, intent, 步骤名) 先调 workspace_doctor，不拦就放行，
                             #   还拦着的弹框逐条列出、一键处理（click，点前 confirmDialog）或去哪处理（goto），「处理好了，继续」重查放行；z-60
  components/ContextMenu.tsx # 全站右键 / ⋯ 菜单（25 处共用）：fixed 全屏遮罩 + 视口钳制浮层、图标列按需、danger 沉底、
                             #   键盘导航；条目形状与分组整理在 context-menu.ts（口径见 design-system「右键 / ⋯ 菜单统一口径」）
  shell-context.ts           # 顶栏运行活动分工（shellContextPlacement：展开态不重复放，图标态与隐藏态统一放顶栏活动芯片）+ 运行摘要
                             #   runActivitySummary（shell 不算、待确认排首、外部 live 会话回落计数；tests/shell-context.test.ts）
  components/RunCaret.tsx    # 运行状态光标（M▁ 那一道，样式 App.css .ccode-run-caret）；place row / inline / free，decorative 不念
  components/RunActivity.tsx # 活动芯片/岛胶囊 RunActivityButton（titlebar / island；展开侧栏「运行」行尾那份 10-24 随该行撤掉）+ agent 列表浮层（portal 到 body，点行直达那段对话）；useRunActivity 供岛上休眠面（图标态「运行」图标 2026-10-24 撤掉）
  context-menu.ts            # ContextMenuItem 类型 + normalizeMenuItems（危险项自动补分隔、收首尾/连续分隔线；tests/context-menu.test.ts）
  components/LaunchMenu.tsx  # 启动栏下拉菜单组件：portal 到 body、分组标题、键盘导航，替代原生 select
                             # （Agent/配置/模型三段共用；隐藏配置沉「已停用（可手选）」组）
  components/StepEvidenceChip.tsx # 步骤卡证据徽标：读当前步骤报告，显示质量状态与未决标记计数（解析在 step-evidence.ts）
  components/StepLoop.tsx    # 综述回路补料表单（docs/archive/design/design-review-loop.md §4）：ReworkDialog 只收字段，恢复 / 并入 / 写单 / 开对话由 TaskCardsSection 编排；litTargets 分「补料」/「修改」两套说法，修改不问篇数；chainOptions 补完后接着跟进的下游勾选（tests/rework-dialog-ui.test.ts）
                             # StepFlow 分组三行：本步主要计数在节点标题旁、细项与回路入口同排；检索/精读/大纲各按既有材料取数，其他步骤无空统计（tests/step-progress-ui.test.ts）；TaskCardsSection 长标题与角色状态可换行
components/FileVersions.tsx  # 文件版本短入口与右侧栏内容（步骤卡、项目预览、终端预览共用）：FileSelectionTree 按目录选文件，当前内容直接预览、Git历史按需查询不以留存为门槛；旧版另存直显并交后端系统保存窗口（前端不填目标路径）、更多走标准ContextMenu，人选后续保留/手动留存、备注/确认删除、只读查看/现稿优先对照（file_version_compare，历史互比/刷新可用）/另存，不派活、不替换现稿（tests/file-versions-ui.test.ts）
components/TextVersionCompare.tsx # 文本版本只读对照：默认单栏红删绿增（lineDiff + pairIntraline）、可切 Monaco 左右对照；两种只看改动，左右模式窄栏回落单栏、同步滚动，主题同预览；不提供合并或保存（tests/version-compare-ui.test.ts）
components/ImageVersionCompare.tsx # 冻结图片只读双栏对照：两图共用倍率、按比例同步滚动/拖动、窗口适应与100%，不改图片；字节读取沿用白名单（tests/version-compare-ui.test.ts）
components/FileTree.tsx      # 聊天文件树与共享节点；承载新建、另存、资料导入与外部只读引用分组；FileSelectionTree 用同一节点呈现版本清单目录树（包含已删除文件路径），只选择不读写真实目录、不挂文件操作菜单
  components/FileMaterialModal.tsx # 右栏与项目文件视图共用的新建/从对话创建/另存为弹窗与资料导入弹窗（复制进项目 / 引用原位置 / 只用于本次提问 + 逐项回执与仅重试失败项 + Zotero/待获取清单入口复用）（tests/project-files-ui.test.ts）
  components/ExternalLinksTreeSection.tsx # 右栏与项目文件视图共用的外部只读引用分组（引用/断链状态、重定位、安全解除引用）与右键菜单构建（tests/project-files-ui.test.ts）
  components/PathMoveImpactModal.tsx # 重命名与移动前的链接影响预览弹窗、行内关联复核定位横幅（PathMoveFollowupBanner）、四种版本覆盖范围说明卡（VersionScopeSummaryCard）与共用控制器（usePathMoveController）（tests/file-versions-ui.test.ts）
components/ProjectFilePreview.tsx  # 项目文件预览按类型分流；版本入口原位切换 FileVersionsPanel，未保存编辑先确认，历史预览传只读原因且不嵌套版本操作，hideReadOnlyToolbar 交文本预览隐藏重复标题栏
components/FilePreviewEditor.tsx  # 文件阅读与Monaco编辑；版本宿主可用 hideReadOnlyToolbar 隐藏只读阅读态工具栏，保留正文、目录和查找快捷键，可编辑预览不受影响
components/ResearchDecisionFields.tsx  # 开工弹层「你的决定」决策字段（KickoffConfirmDialog）：题目带选项的直接点选，不带的选状态再写一句范围，经 setDecisionAnswer 写回任务书文本（解析/格式化与 step-decisions.ts 同一出处）；证据版本变了旧 approve/prepare 标过期不沿用（tests/research-panels.test.ts）
components/ResearchEvidencePanel.tsx  # 开工与评审共用的只读报告查看（KickoffConfirmDialog / WorkspaceReviewView）：按模式扫报告、逐节 details 展开看原文（256KB 预览通道），onFingerprint 回 evidenceFingerprint 供决策绑定证据版本；注明「状态为报告自述，未经系统质量认证」（tests/research-panels.test.ts）
components/TemplatePicker.tsx  # 研究流程模板选择器（内联面板；ProjectGroup 空流程引导与「更换模板」共用的唯一实例）：内置 PIPELINE_TEMPLATES（每行「另存为我的版本」记 based_on）+ 我的任务（MyPacksSection），投稿与返修模板另选初稿/返修与轮次；内置选中只抛 steps（TemplatePickItem），我的任务抛整个包（onApplyPack），写回 project.toml 与覆盖确认归父组件；打开时把现在的内置经 normalize_pack_steps 归一，没改过的我的版本直接跟新版——目标空态「套一整套流程…」打开的是另一个 TemplatePickModal（带全局设定屏）
  components/MyPacksSection.tsx # 模板库「我的任务」一栏：使用 / 导出 zip / 删除 / 导入…；「内置有更新」展开逐步看内置旧版 → 新版（你改过的附你的版本），勾选后 save_task_pack 带新 based_on
  components/ImportPackDialog.tsx # 导入任务包预览：步骤、参数、触发、检查结果、随包技能与库里同名比对、随包每个文件全文；装进我的任务 / 不装（删暂存）
  components/HelpRequestCards.tsx # 人工请求卡片：问题、类别、选项按钮（带后果与「建议」）、自由回答、「以后同类照此办」记为已定 / 不做；「请几家研讨这一问」（helpConsultSeed 预填、只开研讨弹层，不回填答案）
  components/HelpRequestDialog.tsx # 人工请求弹层（全局挂在 App，消费 store.helpViewReq）：收件箱 / 工作台队列 / 流程线「回答问题」/ 对话页那一行都原地弹；
                             # 「交给 Agent 继续」先 help_delivery_prepare 存问答快照，再按原 Run/Agent/会话接回；不明发送只能人核对后确认重发
  components/PackDraftsDialog.tsx # 跟 AI 写我的任务：new 起头表单（建草稿 + beginAskAi 开对话）；list 草稿检查（拦下 / 提醒）、按默认参数预览每一步任务书、
                             # 回对话接着改、装进我的任务、装进并加到这个项目试跑、丢弃
  components/Select.tsx # 全站下拉框：写法与原生 `<select>/<option>/<optgroup>` 一致，点开是 PageFrame `MenuSelect` 的统一菜单；桌宠小窗例外（菜单会被窗口裁掉）。测试 tests/select-ui.test.ts，操作助手 tests/select-menu.ts
  components/SavePackForm.tsx # 另存为我的任务（项目设置 → 研究流程）：选步骤、加参数（显示命中几处、选类型，原文不合类型不让存）、同名覆盖先确认，保存走 save_task_pack
  components/PackParamInput.tsx # 任务包参数的一格（2026-11-04）：按 kind 给下拉 / 数字 / 是否 / 相对路径输入，不合规就地红字；流程编辑器两处共用
  components/ReviewDecisionList.tsx # 步骤上的审查/待核实清单：逐条接受、拒绝、修改，写回报告后再接回对话
components/ResearchAcceptancePanel.tsx  # 科研验收决定表单（评审页 WorkspaceReviewView 与目标页 ProjectUserTasksView 共用；检索步 screening 变体换措辞）：接受/有条件接受/退回三档，research_source 锁证据版本——上游变了列 stale 点名重验，research_save_acceptance 落验收账，可勾「关联本次复现记录」（版本不一致提示重跑，不把运行结束当科学通过）（tests/research-acceptance-panel.test.ts）
components/ResearchProfileSection.tsx  # 设置「研究档案」分区：生效状态 + 附带开关 + AI 拿到的原文预览、与项目长期知识 / 项目说明的区别、按分类列条目（修改 / 作废都要依据）、新增栏、跨项目文献总表
components/ResearchRecordPanel.tsx  # 项目设置「规则与验收」里的研究记录：有记录才出现、展开列最近 30 次运行、三颗导出按钮（research_export），导完点文件名在访达里显示（tests/research-record.test.ts）
components/OutlineCoverageCompare.tsx  # 核验清单末尾「覆盖检查对照」：AI 写的 / Mesa 数的逐节并排，默认收起、展开先只列对不上的节，点节名跳到大纲那一节（outline-check.ts 的 rows；2026-11-11 从大纲预览上方挪来）
components/ReviewAskAiMenu.tsx  # 评审页「请 AI 看看 ▾」：项目助手先看一遍 / 另一家复核引用 / 请几家研讨收进一个菜单，每项一句说明；行尾小入口（换复核方）的浮层点击不算点到菜单外
components/CheckList.tsx   # 评审页「基础检查」行展开的核验清单（2026-11-02）：按 拦下 / 待你判断 / 通过 分组，通过默认收起；每条标来源（checkSourceLabel：Mesa 核对 / 核验脚本 / 任务包脚本 / AI 判断）；拦下 / 待你判断每条可「加进意见」（checkReviewNote）；children 挂在列表下（覆盖检查对照）；末尾固定写「通过≠论断被支持」（tests/research-review-ui.test.ts）；待你判断的条目可「请几家研讨这一条」（onConsult，评审页传入）
components/ResearchReproductionPanel.tsx  # 复现运行面板（评审页 WorkspaceReviewView 与目标页 ProjectUserTasksView）：从报告抽复现约定（parseReproductionContract：MESA_REPRODUCE / reproduce 子命令）+ 项目脚本拼可运行清单，research_run_reproduce 在工作区执行——确认框写明不是只读沙箱、约定输出写 ~/ccode/reproductions/；入口版本变了拒跑要求重新审阅（tests/research-panels.test.ts）
components/UpstreamResearchAcceptance.tsx  # 开工弹层「上游验收状态与结论范围」（KickoffConfirmDialog）：research_upstream_acceptances 列上游验收行（白话 upstreamAcceptanceNote），有效行一键「引用依据，当前仅允许准备」写 prepare 答案并绑当前证据版本——引用既有依据不自动批准本步；正式版被退回、依据变了或有归属不明的退回时不给引用
components/WatchRunReview.tsx  # 定时雷达单次运行评审（WorkspaceReviewView 里 taskKind=watch 的运行，历史行「去评审」进入）：watch_run_snapshot 只看冻结证据（before/initial/after）、watch_run_entries 只列该次新命中、逐条留下/排除（watch_run_decide）后采纳把留下的并进项目（排除的不写、已收过不重复加）；locked=已采纳只读重开，决定文件坏了 fail-closed 点名（tests/watch-run-review.test.ts）
  components/HandbackPanels.tsx # 定稿步「打开清单 / 打开填写」展开的面板：许可清单一篇一行（文章页、状态下拉即存、原图文件夹），投稿声明一节一框离开即存
components/ResearchToolFields.tsx  # 步骤编辑器里的科研工具下拉组（PipelineEditor 唯一消费者）：稿件载体/文献库等 select（Zotero 与 EndNote 二选一的白话说明在此），字段表与默认值单一出处 research-tool-fields.ts / research-tools.ts；折叠态已选过非默认交付自动展开，不把既有选择藏起来（tests/research-tool-ui.test.ts 经 PipelineEditor）
components/TemplateUpgradePanel.tsx # 研究流程编辑器里的「内置模板更新」：选模板 → 每步列改了哪几项、看差异（中文字段、不露 JSON）→ 勾选换成新版只改草稿，保存才写进项目（tests/template-upgrade-ui.test.ts）
  components/PendingConfirmList.tsx # 检索步文献清单：待确认纳入/排除/原地一键撤销、已纳入移出、已排除恢复；行上现查 IF/分区/TOP；支持 beforeWrite 写入前目标重验与切项目迟到响应丢弃；T05 区分缺失/无权限/超大截断/JSON 损坏四类读取错误态并提供重试，关联 RIS/to-fetch 局部写失败时明确列出失败文件并仅重试未成功项；
                             #   综述回路三期：清单里有人标过类型时，作者行后加类型小标签（点一下综述→研究论文→其他），只改 included.json 的 kind（patchIncludedKind）
  components/PendingConfirmModal.tsx # 项目页（StepFlow）与聊天页（RightPaneResearchSignoff）共用的「文献清单 · 核对待确认篇目」大窗组件（T04a，2026-12-15）：统一封装 Modal、PendingConfirmList、批量纳入页脚与 useHumanTasks 自动勾选，支持 loadPendingConfirmTarget 实时目标解析、切项目自动关窗及写入前重验
  components/PaywallModal.tsx # 项目页（StepFlow）与聊天页（RightPaneResearchSignoff）共用的「待获取全文清单」正文（PaywallListBody）、学校图书馆访问按钮（PaywallInstAccessButtons）与大窗组件（T04b，2026-12-15）：支持关键词搜索、仅看未下、三档优先级筛选与文献传递清单复制、按影响因子/新加排序、出版社官网、复制 DOI、手动关联与拖入 PDF 自动匹配、跳过（仅摘要）及滚动/焦点记忆；大窗打开期间声明独占拖放仲裁，切项目自动关窗并在写入前重验检索步目标
  components/ZoteroImportPanel.tsx # 项目页（ProjectGroup）与主对话（ResearchMainStartCard S03、RightPaneResearchSignoff「清单 → 导入文献资料」）共用的 Zotero 与本地资料原地导入界面（T07，2026-12-16）：提供 ZoteroLibraryModal、ZoteroImportStatusNotice、ZoteroSyncRetryNotice、ResearchMaterialsImportModal 与行内面板，支持按分类或整库（先展示条目范围二次确认）只读导入、自定义数据目录与链接附件基目录、缺全文标题展开列表、无库三出口回退及本地目录只读登记/题录文件导入
components/ScreeningReviewPanel.tsx  # 检索步评审面板（WorkspaceReviewView 检索步）：included.json 计数与清单、待获取计数、检索日志摘录（screening-review.ts），pane=list/process 两栏；待确认清空经 onPendingCleared 供步骤卡自动勾「核对待确认篇目」（tests/screening-review-ui.test.ts）
components/ScreeningCalibrationSection.tsx # 检索步清单内的试筛校准，三列清单计数、异质样本、重复题录来源对照与纳排规则影响预览
components/ReviewNotesSidebar.tsx  # 评审页右侧「批注与验改」栏（WorkspaceReviewView）：科研步骤展示项目根结构化行级批注（正文划选/核验清单/侧聊显式「加入本次审阅」三来源、待发送/已发送/已处理/需重新定位四状态、点击直跳原文行号）并保留「总体意见」框，编程等工作区维持结构化卡片清单与纯文本双视图及上一轮逐条验改勾选
components/ReviewSendBackPanel.tsx # 科研步骤发回修改前核对与防重面板（T12，WorkspaceReviewView 挂）：核对目标会话（默认原执行会话，可切新开会话选连接并附最小交接简报）、待发批注清单（文件/版本哈希/定位片段）与当前候选版本 v 号，双目标附言草稿独立保存切换不串，已发批次幂等防重
                             #   指标表状态与排序跟在「纳入所选 / 排除所选」右侧，没有待确认时单独靠右
  components/ProjectFilesView.tsx # 项目面「文件」页：左目录树右预览（v3.231 三态合一）。watch_dir/fs-changed 自动跟上
components/FileKindFilters.tsx  # 文件页类型筛选胶囊（ProjectFilesView 唯一消费者）：全/文档/表格/幻灯/PDF/图片/其他带计数（OFFICE_FILTERS 在 work-mode.ts），「最近修改」是与类型筛选互斥的单选；只写字不画图标（2026-10-26 用户拍板：类型图标行与页面图标同形、一排里图标和字混着认不准）
components/FolderGroupedList.tsx  # 按文件夹分组的资源列表通用件（ResourceListSection、LitWatchCard 共用）：folder-groups.ts 建树、展开状态按 scope 记 localStorage、reveal 展开父链揭示指定路径；useFolderChrome = 展开状态共享 hook，ListPreviewToggle = 列表⇄预览切换钮
components/PortsSection.tsx  # 编程项目页「端口」区（CodingProjectView 唯一挂载）：list_listening_ports 按仓库根过滤（filterPortsForRepo），按归属着点（工作区/项目/范围/其他），kill_port_process 终止——非 Mesa 起的进程先危险确认；无端口无错误整块不渲染
components/ProjectAgentsView.tsx  # 项目页「成员」页签（WorkspacesPage 唯一挂载）：三种团同一段序 项目默认 → 项目助手（含动手）→ 工作单元（科研步骤成员 / 目标 / 开工）→ 专家（三种团都有，编程办公只读）→ 其他用途（精读 reader、问 AI discuss、项目对话 chat，槽位清单与后端 PROJECT_AGENT_BINDING_SLOTS 同源）→ 定时任务（写 schedules.json 不进项目槽位）→ 遗留；2026-12-08 起严格只读岗位（项目助手、审稿人、只读专家、负责人商量/请教）在筛选面板置顶支持直连网关（gw:<id>），可写/定时槽位保持完整 CLI 连接；步骤槽与悬空坏行、页头一键「全部跟随默认」；名册与解析单一出处 project-agents.ts（tests/project-agents-ui.test.ts）
components/ProjectSurfaceTabs.tsx  # 项目面页签条（WorkspacesPage）：页签集合按工作方式出（project-surface.ts projectSurfaceTabsForMode：三种团同序 工作面 / 文件 / 定时任务 / 成员，第一个名同侧栏入口行；framed = 这一页自己是满高框，目标页用）；方向键只挪焦点不切换——几个页签各自拉真实数据，按住扫过一排会连发请求，Enter/Space 才切；键盘数学在 tab-keys.ts（tests/tab-keys.test.ts）
                             # Agent 产物（与终端树同一套，监听失败退回手动刷新）；刷新 = 根 + 已展开目录全部重读；
                             # 预览三宿主（侧栏/窄屏/窗口弹层）同屏只挂一份（窗口态侧栏不双挂）；未保存编辑在换文件/
                             # 关预览/关窗口前经 confirmLoseDirty 确认（dirtyRef 由 ProjectFilePreview.onDirtyChange 上报）；
                             # 右键菜单（打开终端/新建文件夹/复制路径/删除走回收站 fs_delete_path）、「最近」视图（officeDocs
                             # 后端已按修改时间降序）、搜索/筛选态预览头「定位」退回树视图展开父链；2000/400 截断点名；
                             # 多选（只选文件，⌘/Ctrl 加减 + Shift 连选，批量条 问 AI / 加入积累 / 移动 / 删除，右键选中行出批量菜单）、
                             # PDF 行阅读状态（pdfLitState，三份清单 1.5s 防抖重读）、收起文件夹行尾数量（list_dir withCounts）
  components/CloseoutPack.tsx # 项目卡「完结文件」：按脉络列出已写出的文件，点开到右侧文件栏；定稿步聚焦时默认展开、最终稿带拖出手柄
components/GoalStorageModal.tsx  # 目标「释放副本空间」弹层（ProjectUserTasksView 目标详情）：task_storage_review 只有显式打开才扫磁盘（列表轮询不递归统计副本），task_cleanup 分工作副本/历史冻结两档、危险确认 focusCancel、中断的清理 pending 下次接着办（revision 守卫）；归档不等于清理的口径写在确认文案里（tests/goal-storage-ui.test.ts）
components/ProjectUserTasksView.tsx  # 项目「目标」页（WorkspacesPage tasks 页签；没套流程的科研项目由 ProjectGroup embed 同一份，空态给「问项目助手」与「套一整套流程…」（onPickTemplate）；有流程的科研项目在步骤下 compactWhenEmpty 再挂一份，没记过目标时只留「新建目标」一行入口）：目标分桶时间线（进行中/待验收/已完成）、新建/编辑/启动/就地停止（2026-10-26：交互运行杀这条 Run 的终端进程、无头发取消，有成果照旧进待验收）、归档与恢复、goal-review-ready 事件即时刷新（否则 2.5s 轮询）；科研目标验收挂 ResearchAcceptancePanel、复现挂 ResearchReproductionPanel、「释放副本空间」进 GoalStorageModal（tests/project-user-tasks-ui.test.ts）
components/ResourceListSection.tsx  # 项目卡资源面板（ProjectGroup，默认标题「文献」）：FolderGroupedList 按夹分组，文献行带精读状态胶囊（pdfLitState 同一套状态词）、笔记直连（noteLinkForPaper）与「已积累」标（lit-list / lit-watch 纯逻辑）；office 文件点开 OfficePreviewModal，问 AI / 沉浸阅读入口由调用方注入
  internal-sessions.ts       # 设置页「Mesa 内部对话」卡片纯逻辑：保留天数档、体积白话、立即清理确认文案（tests/internal-sessions.test.ts）
  notice-text.ts             # 提示条 / 浮动提示正文分层（首句=结果标题，其余按句成说明行）+ 停留时长（tests/notice-text.test.ts）
  toast.ts                   # 右下角浮动提示总线：toast(msg, tone, { actions, sticky, key }) / dismissToast(key)；带动作按钮、
exit-animation.ts          # 弹层退场与折叠动效（apple-motion 手感批 2026-10-12，约束 design-system「动效口径」）：useExitRender（open→false 后保持挂载 150ms 播 ccode-exiting 逆向退场、退场中重开取消卸载、closeNow 给 commit 路径选中即散）、useAnimatedDismiss（父级控制挂载的弹层把纯 dismiss 推迟成先退场再 onClose）、PageFrame Collapse 五阶段（0fr/1fr 行轨、open 停稳不裁切焦点环）；reduced-motion 时长取 0 立即卸载不留静态残影（Modal/命令面板/右键菜单/抽屉/灵动岛组件等共用；tests/exit-animation.test.ts）
                             #   常驻不自动消失、同 key 顶替旧的（上手引导「下一步」只留一条）。ToastHost 渲染，满员先挤会自动消失的
  onboarding.ts              # 上手引导纯逻辑（2026-10-20；2026-10-29 改三步；R12 接入真实四态；R33 扩展 skipConnect 免打扰持久化）：三步表（connect / chat / project）与文案、完成判定（支持按连接四态校验本机可启动与已收到真实回复，排除外部历史与中断回复）、connectStage、stepTransitionDir、
                             #   试聊场景预设（ONBOARDING_CHAT_STARTERS）、已有网关兼容匹配（compatibleGatewaysForAgent）、进度/当前步、新完成集合、首次判定、完成提示与「两个小提示」、localStorage ccode.onboarding 存取（tests/onboarding.test.ts）
  first-use-discovery.ts     # 首次使用分场景路由与按需发现纯逻辑（R33）：区分无项目、已有目录无账号、已选科研与老用户回上次位置（classifyFirstUseScenario），跳过连接/拒绝引导/离线免打扰门控（shouldSuppressOnboardingNag），随手聊确认分配独立目录转项目并保留草稿（planScratchToProjectConversion），独立沙盒示例规划与安全清理校验（planSandboxSampleProject / canCleanSandboxSamplePath），以及普通空白对话不恢复常驻顶部工作指引门控（shouldRenderWorkspaceFlowBanner）（tests/chat-empty-start.test.ts）
  components/OnboardingWizard.tsx # 全屏上手向导：覆盖标题栏的全窗口层（首帧实底 + 内容微上浮入场、方向感知切步过渡、跳转动作 closeNow 无叠影；Esc 避让展开下拉），三屏；接上 AI 首屏提供免账号「先打开本地资料」入口并按数据落到「装 Agent / 选官方账号或 API Key / 连接就绪或待补齐四态展示（ConnectionReadinessStrip + 就地修复）」，连接已添加时按需出 BuiltinSkillsCard；聊第一句自动避开仅出图/探测失败/缺账号连接，仅在点击发送后发起请求；项目一屏按回答排卡（tests/onboarding-ui.test.ts）
  connect-official.ts        # 向导的官方账号接入：probeOfficial（只读 official_account_status，ready / login / none）、connectOfficialAccount（一键加官方连接）、startOfficialLogin（开终端登录标签）
  components/OnboardingGuide.tsx # 上手引导外壳：OnboardingHost（App 根部；首次判定、新装自动弹向导一次、窗口回前台重检已装 CLI 并复探官方账号、步骤完成提示与小提示）+ useOnboardingRail / OnboardingRing（平滑过渡进度环，侧栏行点开向导）+ openOnboardingGuide（帮助菜单 / ⌘K）
components/ErrorBoundary.tsx  # 顶层错误边界（App 根部包一层）：前端崩溃时显示错误栈而不是整窗白屏（webview 没有控制台可看的定位手段），componentDidCatch 经 log_event 落应用日志；「尝试恢复」清错误态重渲染
  agent-install.ts           # Agent 安装共用件：AgentCmdResult、diagnose / installToolHelp（isWindows 显式传参，连接页与向导共用）+ useAgentInstall（上手向导就地安装：install_method_preview 先亮命令、事件监听、装完 loadAll；连接页自己的安装 / 更新流程仍在 ProfilesPage）
  agent-update-ui.ts         # 连接页 Agent 更新状态纯逻辑（tests/agent-update-ui.test.ts）：左栏紧凑徽标流转（新版 → 排队 → 更新 → 已更新 / 已最新 / 已取消 / 失败）、组头右上角状态、统一进度/结果卡标题与清洗版本号、交互输入提示检测、日志摘要提取及批量更新候选筛选
  components/AgentUpdateCard.tsx # 连接页 CLI 安装/更新进度与结果卡及 useAgentUpdates 状态机：区分排队/下载/核对/完成/已取消/失败，默认折叠日志与交互输入行、实时计时与随时取消，装完单点原地刷新 store 版本号不卡结束态
  agent-install-notes.ts     # 装 Agent 前后的 Windows 提醒（纯函数，tests 同名）：winget 依赖 VC++ 运行库会弹管理员确认的名单、winget 不走出网代理、Claude 缺 Git；winget 失败输出的中英文识别（diagnose 先调它）
  components/GatewayQuickForm.tsx # 上手向导里的精简「服务商 + API Key」接入：兼容已有网关免重贴密钥一键测试并绑定，或 MenuSelect 选预设 / 自填地址 → API Key（支持明文切换）→ 自动拉目录 → 单独测试连接或回车测试并保存；自定义多槽位去网关库（tests/onboarding-ui.test.ts）
  skill-preview.ts           # 技能页预览：SKILL.md 拆 frontmatter 字段 + 正文（正文 marked 渲染）（tests/skill-preview.test.ts）
  reasoning-effort.ts        # 网关思考档：逗号多选 + @开场默认；单词旧值=单档；状态栏当前档 currentEffort（屏上 > 本次覆盖 > 开场档）
                             # 与 PTY 输出认档 detectEffortInOutput（Claude Code 三种成句形态）；读回模型 detectModelInOutput（回显句）/
                             # detectModelOnScreen（整行底栏只从可视区读，Codex 差量重绘）；拼帧尾巴 outputTail（tests/reasoning-effort.test.ts）
  vendor-icon.ts             # 端点主机 → 厂商标识（官方域名后缀表，不认第三方中转；localhost:11434=Ollama），网关取槽顺序首个命中；
                             # 官方账号连接按 Agent 认厂商（vendorForOfficialAgent）；
                             # 单色图标集合（currentColor 的要 mask 渲染）；tests/vendor-icon.test.ts
  components/VendorIcon.tsx  # 厂商小图标：单色用 mask 按文字色画、彩色用 img、认不出给首字占位；素材 assets/vendor-icons/（署名见 THIRD-PARTY）
  agent-model-usage.ts       # 连接弹层「怎么用这些模型」的规格类型（后端 connection_form.rs 下发）、取过的规格缓存、保存前按规格过滤 roleModelsForSave
                             #   （tests/agent-model-usage.test.ts 共读 tests/fixtures/connection-forms.json，连组件一起测）
  components/AgentModelUsage.tsx # 连接弹层「〈Agent〉怎么用这些模型」：按规格画角色下拉、显示名、说明；有别名槽时交给 ClaudeModelMapping，这里不按 Agent 写分支
  components/ModelDisplayNames.tsx # 改模型在 CLI 选择器里的显示名（收成一行，点开逐个填），AgentModelUsage 与 ClaudeModelMapping 共用
  components/ClaudeModelMapping.tsx # 连接弹层 Claude Code「怎么用这些模型」映射表（角色 → 模型、1M 就地写能力声明）
  components/EffectPreview.tsx # 连接弹层底部「实际生效的设置」：preview_effect 逐项对照表（启动 vs 设为全局，按已保存的连接算）+ 原始参数折叠行
  components/GatewayLibrary.tsx # 连接页网关库：五槽/密钥/获取模型/按槽体检/逐模型策略三态；
                             # 思考档勾多档，开场默认单选（reasoning-effort.ts）
                             # Base URL 主输入（2026-08-31）：空槽与仍等于旧主值的槽跟随主输入、手改即脱离；
                             # 全部测速按 URL 去重（同址只探一次，摘要前端镜像给同址槽）
                             # 2026-10-31 起用全站 Modal：保存 / 取消常驻底栏、Esc 走 confirmDiscard、编辑态标题「‹ 网关库 / 编辑」；
                             # 模型区手填 / 移除 / 「已设参数」；列表行状态点（connection-form.ts gatewayHealth）与「测试」；
                             # 「用这个网关的连接」：onAddConnection / onEditProfile 交给 ProfilesPage 开添加 / 编辑连接弹层（库内不再自建绑定）；
  components/GatewayAutoConfig.tsx # 网关库「一键配置各 CLI」弹窗（Modal，挂在 GatewayLibrary 的 PagePanel 里——主内容区 inert）：每个已装 CLI 一行、名单一个模型一个槽（ModelSlot：平铺模型名、超 4 个收「+N」；可搜索换 / 去掉 / ＋ / 设为默认，弹出层 portal 到 body、捕获阶段收 Esc 与点外）→ 逐条 bindGateway 带逐家进度动画，可选写 defaultProfiles；只建连接不写 CLI 文件
                             # initialNew = 打开即进新建表单；新建保存后「用这个网关的连接」滚进视野，改已有网关保存弹 toast
  components/GatewayDeleteImpactModal.tsx # 网关库移除前全消费者影响确认与迁移弹窗（R15）：逐项列出受影响的 Agent 连接、内置 AI 直连、出图默认网关、项目岗位绑定、目标任务与定时计划，支持迁移至其他网关后再删，依赖源扫描失败时显示未知并保留原连接
  components/HoverTip.tsx      # 应用内 tooltip 共享件（v3.93 提取自 ProjectGroup）：useHoverTip + HoverTip，
                             # portal 到 body（免疫祖先 opacity/transform 的 fixed 包含块问题）、滚动/缩放即关、
                             # up 参数支持锚点上方弹出（行内动作栏 tooltip 专用）；PageFrame 的 RowAction 内置上方 tooltip
  components/ProjectAssistantPanel.tsx # 项目助手抽屉与项目群/编程/目标嵌入主区（2026-12-04 对齐聊天层 UI、2026-12-08 复用 TeamComposerTools 补齐「＋」菜单/随手抓一屏/引用项目文件/提示词/语音输入/草稿暂存/看图标注台与框沿栖息宠物）：bg-chat-canvas、sticky .ccode-chat-fade、.ccode-chat-column、带悬停复制/编辑重发的聊天层气泡、回答底栏快捷操作 + ChatSelectionBar、ComposerAura + .ccode-composer-box、32px 底栏嵌 ChatSlotModelMenu 直写 assistant 槽；保留 @负责人、问他们/交给他们做、@文件、截图与全部派活/补料/知识卡
  components/useVoiceDictation.ts # 语音口述输入统一 hook（2026-12-21，自 TeamComposerTools 抽出）：已下载本地模型时优先离线 PCM 录音转写，未下载时 macOS 沿用 Web Speech、Windows/Linux 引导下载模型或 Win + H；每次识别带请求号与草稿标识，取消/发送/换收件人/卸载后迟到结果丢弃（tests/voice-dictation-draft-ui.test.ts）
  components/TeamComposerTools.tsx # 项目群与负责人私聊共用的聊天层输入与浏览工具集（2026-12-08）：「＋」菜单（文件或图片 / 随手抓一屏 / ProjectFilePicker 引用项目文件 / 常用提示词 / 草稿暂存）、语音口述（经 useVoiceDictation.ts 转发）、草稿暂存条（composer-drafts.ts）、缩略图与 ChatImageStage 看图标注台（含发送前 exportMarkup 落盘）、ComposerPet 框沿栖息宠物、ChatOutlineButton 左缘提问刻度轨与 ⌘F/Ctrl+F 站内查找；ProjectAssistantPanel 与 OwnerDmView 共用
  components/ProjectGroupView.tsx # 项目群主视图（P0–P5，docs/archive/design/design-expert-roster.md）：顶栏复用 22px 无字步进器花名册（StepperChain / StepperCell，点击进负责人私聊 OwnerDmView）+ 重启后待续走确认卡 + 老项目温和提示；中列嵌入 ProjectAssistantPanel + GroupWelcomeCard；右栏挂 GroupOverviewPane（待办、在办线程、传话放行、流程外单路活、定时与文件预览）；点击线程在主区切 GroupThreadPage
  components/GoalsTeamView.tsx # 目标页（日常工作与岗位并行「项目策划与交付团」，docs/archive/design/design-team-project-shell.md §4.1）：顶上目标条 + 岗位专家条 RoleRosterBar + 中间多专家项目群对话（@岗位专家问答与并行派活、底部并行任务实况 SpecialistActivityStrip）+ 右栏 GoalsOverviewPane；原页面收进「全部」
  components/GoalsOverviewPane.tsx # 目标页右栏概况：要你（去验收 / 看看）/ 在做 / 没开始 / 做完（最近 5 个 +「看全部」）+ 今天花费，外壳用 OverviewAside
  components/CodingTeamView.tsx # 编程页（代码项目与岗位并行「软件研发专家团」，docs/archive/design/design-team-project-shell.md §4.1–4.2）：顶上车道条 + 岗位专家条 RoleRosterBar + 中间多专家项目群对话（@岗位专家问答、独立 Git 分支并行派活与底部实况 SpecialistActivityStrip）+ 右栏 CodingOverviewPane；原 CodingProjectView 收进「全部」
  components/CodingOverviewPane.tsx # 编程页右栏概况：要你（合并冲突去处理 / 等确认去看看 / 有新提交看改动）/ 在做 / 闲着 + 看全部 + 今天花费，外壳用 OverviewAside
  components/RoleTeamWidgets.tsx # 岗位并行「项目专家团」共用组件与状态（2026-12-08）：useRoleTeamState（拉取 .ccode/experts/*.md 与 specialist_tasks、自动认领 run_own、群内 @岗位专家 1 跳问答与 @动手专家直接并行开工）、RoleRosterBar（岗位 Bot 状态条与一键 @/添加专家）与 SpecialistActivityStrip（群聊底部多路并行实况与验收/进分支/看改动/停下/重试）
  components/GroupThreadPage.tsx # 线程详情页（主区打开 + 右栏基础信息 / 文件）：顶部返回 + 步骤链行（全页仅在当前等你审步骤放 1 枚主 CTA「去评审」）；时间线将负责人开口气泡与 Mesa 核对动作行并排；底部围绕本线程问项目助手 + 幽灵钮「停掉这件事」
  components/GroupActionLine.tsx # 动作行（方案 A 无左竖线轻量行）：`◇ [真实时间] 主体 动词 [可点对象胶囊]`，缺时间戳不渲染、不补造
  components/GroupWelcomeCard.tsx # 新项目开场卡 + 30 秒四格导览 + 路线图 + 未填项目全局设定点选（复用 setting-choices.ts），支持留在群里直接开始第 1 步或进工位细调，可一键「知道了」持久化收起
  components/GroupCoordinatorCards.tsx # 项目群统筹协作卡（2026-12-08）：QuestionBubble（用户提问气泡）、AppliedSettingsCard（自动更新项目全局设定明细与一键撤销）、RememberBundleCard（多条长期规矩合并成单张勾选卡 + 一键全部记下/撤销）、GroupLiveActivityStrip（步骤实况与交棒回主流）、MemberVoicesBlock（统筹唤出专家实名冒泡与进工位/直接开工）
  components/ProjectFilePaneHost.tsx # 项目页文件栏宿主（2026-11-11，App 挂一份）：读 store.projectFilePane，与项目助手同用 #ccode-assistant-dock、按 dockFront 轮流（轮到别人只藏不卸载）；
                             # 双行紧凑栏头（文件名 + 来源路径上下叠放）+ 贴边内容区：高频动作只留文件树图标（展开左侧 FileSelectionTree）、↑↓ 翻文件、在新窗口打开、⋯ 更多菜单（问 AI / 沉浸阅读 / 文件版本 / 在文件页签看 / 系统默认打开 / 访达定位 / 复制路径）与 DockSwitch；支持 line/nonce 透传行号定位；版本请求在同一栏 lazy 挂 FileVersionsPanel；预览 lazy 加载（启动包不带 pdfjs）
  components/ProjectAssistantHost.tsx # 项目后台桥接与只读历史宿主（App 挂一份，T19d / A42、A43；2026-12-21 导出 `useHasLegacyAssistantHistory` 供运行页 `⋯` 菜单按需仅在存在旧记录时露面）：常驻承载飞书 im-bridge、手机工作台 mobile-workbench-bridge、桌宠 desk-pet-host 与派活回音巡检；桌面日常提问统一经 assistant-actions 转入项目主对话，仅在显式查阅旧问答与诊断（openAssistantHistory）时以只读历史模式渲染 ProjectAssistantPanel（零独立付费聊天调用）
  components/GuideSectionModal.tsx # 在应用里看说明书一节（assistant_guide_section，随版本打包），另给「在浏览器里看最新版」
  components/AssistantDesk.tsx # 项目助手顶上的「等你的事」：就地点选项 / 写一句送过去，等确认的带路回对话；20 秒刷新
  components/RouteCheckCard.tsx # 设置 → 网络「线路体检」（挂在 Row 的 extra 全宽区）：route_check_agents 列有探测点的 Agent，收进无分隔线的 bg-canvas/55 柔和内槽，每行带官方 AgentIcon、清晰字重层级、状态点 + 出口地区、服务确认/住宅/机房/原生 IP 分层微徽标与右对齐等宽用时，探测主机进 HoverTip；出网代理保存后自动重测
  components/MobileWorkbenchCard.tsx # 设置 → AI 与 Agent →「手机工作台（端到端加密 PWA）」：127.0.0.1 本机服务开关与预览、Cloudflare Tunnel 一键自动下载与开关 / Tailscale CLI 诊断与手机节点离线提示及专属 HTTPS 端口一键开关 / 自定义 HTTPS 隧道配置、5 分钟一次性二维码配对与最多 8 台设备管理；底部嵌入 GuestSharePanel 管理单项目只读围观链接与批注队列
  components/GuestSharePanel.tsx # 给导师/同门的「只读围观链接」管理段（2026-12-07，R37 补四类对外边界对照、单选可分享文本固定版本快照与真实出站预览，嵌于 MobileWorkbenchCard）：创建/撤销单项目或单文本带有效期只读链接、「预览对方所见」同源出站预览、审阅访客批注队列（待处理/已采纳/已答复/暂缓/已忽略）并勾选「带回主对话草稿」；纯逻辑在 guest-share.ts 与 outbound-boundaries.ts
  components/FeishuSettingsCard.tsx # 设置 → AI 与 Agent →「手机上的项目助手（飞书）」：App ID / Secret、打开、立即重连、测试连接、发测试卡片自检、绑定 6 位码倒计时与复制、步骤与目标通知 / 夜间免打扰开关、一键复制权限配置 JSON
  components/RememberCard.tsx # 对话与项目助手起草的「记下这个决定？」卡片（R10）：支持选范围（本项目 / 仅这轮）及「记进项目知识 / 改成项目规则 / 暂不保存」，命中现有规则或记忆冲突时并排展示并提供「从下轮替换 / 仅本轮例外 / 保留原决定」
  components/AssistantProposalCards.tsx # 项目助手 MCP 起草、点了才落盘的两张卡：专家卡（请进项目 → experts_save）与管理类改动卡（任务书草稿追加 / 长期要求写入；定时与授权清单只复制草稿并带去对应页）
  components/ConsultView.tsx  # 研讨回放（2026-11-11）：useConsult（consult_read + consult-event 事件：started/done/idle 重读、step/text 只更新进行中）；第一轮并排卡片（有人还在答时只写「已答完 · 等其他几家」）、各家结论对照条（原话、不判谁对）、交叉与追问流、点名胶囊输入框；记进项目知识复用 RememberCard，起草派活单经 openAssistant 交给项目助手；MemberAvatar = 成员所选模型的厂商图标
  components/ProjectSettingsHost.tsx # 统一悬浮项目设置大窗全局宿主（挂 App，2026-12-21 彻底替代整页 WorkspacesPage）：消费 store.projectSettingsReq（侧栏项目右键「项目设置」、主对话 ⋯、缺失目录重定位），复用 .ccode-settings-modal 居中悬浮壳面统一收纳基本信息、AI 规则与记忆、任务偏好（ProjectAgentsView）、定时任务（ProjectSchedulesView）、高级流程（就地叠开 PipelineEditor / TemplatePickModal / HistoryOverlay 与工作副本清理）与记录管理
  components/ConsultHost.tsx  # 研讨发起请求转接宿主（挂 App，T19d / A42）：旧独立研讨发起弹层 ConsultStartDialog 退场后，消费遗留或快捷 consultReq 统一规范化为独立会审种子并带入目标项目主对话拉起 IndependentReviewModal（历史研讨记录经「协作 → 历史研讨记录」保留只读回看）
  components/ResearchAdvancedFlowGate.tsx # 科研项目日常步进器退场引导与「高级流程编辑」按需展开门控（T19b / A42、A43）：项目管理页科研分支默认展示主对话直达卡并折叠步进器，从主对话「更多（⋯）→ 高级流程与项目设置」或「项目设置」进入时自动展开高级流程编辑器
  components/ConsultListSection.tsx # 对话页列表顶上「研讨」一组：不混进会话行（键、↑↓、批量勾选只认会话），成员模型图标叠
  components/SavePackModal.tsx # 弹层版另存为我的任务（挂 body，表单里不嵌表单）：派活单验收后「存成我的任务…」、内置科研任务「另存为我的版本…」共用，里面是 SavePackForm
  components/ReworkOrderCard.tsx # 项目助手起草的补料单卡片（2026-11-06 流程贯通 §4）：退回到 / 因为 / 要补 / 为什么 / 线索 / 规模，「看一看，退回去补…」打开步骤卡同一个 ReworkDialog（initial 预填），
                             #   发走 step-round.ts sendReworkRound，发过记 dispatched（mode=resume）并每 10 秒看进度；退回大纲 / 初稿叫修改单
  components/WorkOrderCard.tsx # 项目助手起草的派活单卡片：交给谁 / 标题 / 要做 / 怎样算做完，v2 可省栏（依据材料、交付物、假设、要停下来问的、按任务、技能）有才显示，可「改一改」（依据材料一行一个，存回走 parseOrderPaths），「派出去」交页面执行；派过显示结果、不再派
  components/MesaBuddy.tsx   # 项目助手与桌宠的三纯矢量形象（2026-11-20；2026-12-06 新增像素小桌机）：cat（默认，13×10 极简双色像素黑猫）、bot（11×11 多色像素小桌机）与 monolith（无底座 OLED 精工仪，干活态仅底槽单轨扫描），
                             # 随 settings.buddyStyle（或外部显式 prop）切换；motion 三档 lively / calm / still，支持点击互动与减弱动态效果；项目助手面板与独立桌宠窗共用
  pet/PetApp.tsx             # 桌宠小窗（pet/index.html 入口 pet/main.tsx + pet/pet.css，desk_pet.rs 建窗）：小桌 + 琥珀角标 + 冒一句 + 「要你看一眼」小卡片 + 右键系统菜单；
                             # 清单收主窗口的 desk-pet:feed，点的事发 desk-pet:act 回主窗口办，「去看看」走 desk_pet_open；平时窗口只有小桌大，展开时往屏幕里侧长、小桌不动；
                             # 小桌的「家」只在第一次与拖完时记（收起面板时读位置会读到展开窗口的左上角）；卡片底部问项目助手；
                             # 先载 App.css 用主窗口同一套主题令牌（挂 data-theme，自定义主题按深浅退回沉浸黑），卡片带指向小桌的尾巴、按项目分组、整行点了去看看
  file-viewer/FileViewerApp.tsx # 独立文件查看窗口（file-viewer/index.html 入口 file-viewer/main.tsx，file_window.rs 建窗）：按需懒载 ProjectFilePreview、FileVersionsPanel 与 FileSelectionTree（过 entryGuardPlugin），
                             # 双行紧凑栏头 + ⋯ 更多菜单（文件版本 / 系统默认打开 / 访达定位 / 复制路径）；收 file-viewer:state 实时切换文件与行号、跟主窗口同步主题与缩放、关窗前拦截未保存改动、支持左侧文件树收折与 ↑↓ 翻文件；跨窗口未保存草稿经 file-draft-handoff localStorage 5 秒交接
  components/MesaBuddyIcon.tsx # 小桌的线条小图标（笑脸气泡，currentColor），项目助手入口按钮、Agent 分工卡片用；与精灵图分开，别的页面不把图打进测试包
  components/WorkbenchApprovalPanel.tsx # 待处理浮层审批详情：完整展示通道已提供的请求 / 已知对话目录 / 单问回复范围，动作交回待处理队列同一条延迟发送与原对话入口
  components/ProjectSettingsDrawer.tsx # 统一项目设置抽屉（三方式共用四段结构，2026-11-16 重构）：SettingsDrawerShell 外壳（title / headerActions / docked 等，工作台任务、审批详情、项目助手、文件栏复用）+
                             #   ① SettingsBasicSection「基本信息」（项目名就地重命名、课题主题/项目简介就地编辑、路径复制与打开文件夹、工作方式切换 set_work_mode）+
                             #   ② SettingsRulesSection「AI 规则与项目记忆」（ProjectRulesPanel + ProjectMemoryPanel + ProjectInjectionPanel）+
                             #   ③ children 模式专属（科研的研究流程 + 文献与数据）+
                             #   ④ SettingsRecordsAndManageSection「记录与管理」（只读验收记录 AcceptanceLogList + 研究记录与导出 ResearchRecordPanel + 从 Mesa 移除）（tests/project-settings-drawer-ui.test.ts）
  components/ProjectInjectionPanel.tsx # 项目设置「新对话附带项目背景」面板（2026-11-16 由三态模板编辑器简化为自动开关 + 预览 AI 拿到的全文；R10 补切走前自定义模板自动备份与「恢复上次自定义模板」、锁定规则超预算提示、知识读取失败告警及三类附带边界说明）：保存走 project_set_session_injection 单键原子写 + saveChain 串行化
  components/ProjectMemoryPanel.tsx  # 项目设置「项目长期知识」面板：读写 .ccode/memory.md（project_memory_read/update）与待确认候选（project_memory_resolve_candidate）——按「本次带入 → 待确认（含并排冲突三选一）→ 已确认 / 需复核 → 历史」分层展示来源版本、6000 字截取被省略条目明细及撤回后需人工复核的已验收成果；仅科研项目展示「提升到研究档案」（tests/project-memory-panel.test.ts）
  components/MemberEffectiveConfig.tsx # 模板库展开成员时的「在某项目里会用」：只读展示，改在项目的成员设置里
  components/OutdatedRuleSaves.tsx # 项目长期知识里的「按旧规则保存的成果」列表：只提示不改成果，没有记录的写「无法判断」（tests/project-memory-panel.test.ts）
  components/ProjectRulesPanel.tsx  # 项目设置「规则」面板：待填设定项拆分为独立输入框、隐藏保留科研工具机器键、检测仓库根 AGENTS.md/CLAUDE.md 并提供一键预览；无流程科研与工作项目提供保护路径勾选与项目技能池（编程与有流程科研不展示技能池）（tests/project-rules-panel.test.ts）
  components/ActivityHeatmap.tsx  # 用量页「活跃度」热力图区块（2026-10-12）：真 table role=grid + CSS 格子（几何全在
                             #   App.css .ccode-heat*，档位色 --heat-1..4 令牌）；去年同月 1 日到今天、与 range 解耦；
                             #   单模布局（2026-10-16）：胶囊全在卡头一行（标题后、窗口范围前），网格吃满卡宽；
                             #   格子边长 9–28 按设备像素分档、观察器回调 flushSync 与卡片同帧到位，主区恒收成内容宽居中；统计行+少多色阶常驻网格下方；
                             #   布局观察满宽哨兵（禁止观察 hug 主区，防抖动）
                             #   挂在 StatsPage empty 三元之外（页面空态是 range 口径）；共享单例 tooltip
                             #   （pointerover 委托 + 键盘焦点同款触发）+ roving tabindex 方向键漫游；
                             #   二期同日实装：点格/回车下钻日详情浮层（usage_day_detail 按日缓存、内滚不关、
                             #   z-60 弹层档；会话行直跳结构化会话视图、日期出口 sessionScopeReq kind:day）+
                             #   按 agent 筛选胶囊（usage_activity_agents 年矩阵一次拉、切胶囊纯前端过滤，
                             #   分档/活跃/峰值/连续随胶囊重算，streak 限所选年）；
                             #   数据自持（usage_activity 全历史非零日，refreshKey 由页级刷新驱动）
  pipeline-presets.ts        # 内置流水线模板 PIPELINE_TEMPLATES（六套，含 v3.97「LaTeX 论文」）；分路声明 LIT_NOTES_FANOUT（精读）/ DATA_CLEAN_FANOUT（清洗按数据集，2026-11-04）；
pipeline-append.ts         # 「＋ 从模板追加」冲突与防重判定（PipelineEditor / TemplatePickModal / ResearchMainStartCard 消费，与后端 apply_pipeline_template 追加同口径）：isTemplateAlreadyApplied 识别已套用过同一模板避免重复追加或误弹改名；同名步骤交付相容（expectedArtifacts 被旧步包含）可直接复用，不相容的 renameConflictingSteps 改名「步骤名（模板名）·N」防撞名——显示名不等于步骤身份（tests/pipeline-append.test.ts）
pipeline-upgrade.ts        # 模板升级候选 pipelineUpgradeCandidates：名称与工作区名同时一致才配对，两边先过 canonicalStep（编辑器保存口径）再逐字段比，写法差异不算更新；describeUpgradeField 把差异翻成中文「原来 → 新版」/ 去掉新增 / 简报按行比。只提出候选、不自动改写已有项目（TemplateUpgradePanel 与项目页提示消费；tests/pipeline-upgrade.test.ts）
pipeline-step-draft.ts     # 研究流程编辑器的步骤草稿与写回口径 toDraft / toStep（PipelineEditor 拆出）：编辑器不改的字段（谁来做 role、分路 fanOut、任务包溯源 / 参数 / 核验）必须原样带回，漏带 = 一保存就丢；canonicalStep = 来回一趟，模板更新比较用
                             #   bestTemplateMatch（项目不记模板 id，按步骤名+工作区名对上最多、至少两步）+ templateUpdateNotice（按项目研究工具 withResearchTools 换算后比，签名供「不用了」，tests/pipeline-upgrade.test.ts）
                             #   每套 projectRules 纪律不同，settingsForTemplateApply 不落空表格
  lit-project.ts             # 文献-only 项目：建议添加目录 / 家目录禁入 / 「整理为笔记」摘录落点（notesExcerptTarget：
                             #   lit-notes 工作区名或挂 lit-notes 技能的步骤；工作区没在跑时调用方写项目根 notes/excerpts.md）
  task-md.ts                 # TASK.md 拼装纯函数（项目根/产物目录绝对路径）；pipeline-start 再导出
task-md-sections.ts        # TASK.md「文献来源」段单一出处（renderTaskMd 模板拼装与就地同步 upsert 共用）：zotero/endnote/folder 才有段（search/空＝默认从零系统检索，不必写），把检索步定性成「盘点＋查漏补缺」并立三条执行纪律、置于简报之前；upsertLitSourceSection 项目配置改文献来源后同步进已存任务书（内容文件一旦编辑就是快照，这段是改变检索性质的硬前提必须跟配置走；search 时删段、无变化原样返回不写盘）；upsertPendingSettingsSection「待确认的全局设定」跟项目规则走、已填的删掉（ProjectGroup / TaskCardsSection 消费；tests/task-md-lit-source.test.ts）
  pipeline-start.ts          # 一键开步共享链路（renderTaskMd/gatherTaskMdExtras 单一出处，弹层预览与落盘共用；支持 existingWorkspace 在已有未合入工作区就地补写 TASK.md 并启动而不重复 create_workspace，写盘失败绝不启动 Agent 且报错附带工作树路径）；
                             # 工作区→终端交接单一出处 buildWorkspaceTerminalRequest（reuseKey 找回同工作区标签 +
                             # 无 prompt 时 resume 最近会话；步骤绑定换了 Agent 则不接回，见 keepWorkspaceResume）
  goal-run.ts                # 普通目标/「验收后写入」共享启动链（审计 §4.10）：prepareGoalRun 先拼上下文
                             # （packGoal/goalLine 可覆盖）再 task_prepare_run（contextText 冻结快照）；
                             # goalRunTerminalFields 出终端请求公共字段；页面只补 model/预览等自有字段
  workspace-resume.ts        # 「去终端」resume 挑选纯逻辑（workspace 名 + 仓库路径匹配，排除归档/内部/live；
                             # keepWorkspaceResume：步骤绑定是另一家 Agent 时不接回；
                             # workspaceCarrySource：换 Agent 继续时要不要问带简报。tests/workspace-resume.test.ts）
  presets.ts                 # 端点预设表（provider 级一份多槽：PROVIDER_PRESETS 各协议槽端点 + 推荐模型 ≤3 + 适用 Agent；
                             #   presetsForAgent 按 Agent 协议槽派生下拉；加供应商 = 加一条；仍只收官方/公开端点——
                             #   商业中转不进默认表，2026-10-12 拍板，tests/presets.test.ts 钉住）
  preset-flow.ts             # 一键接入纯逻辑：推荐模型与目录求交（intersectCatalog，不整目录预填）、「同时绑到」
                             #   协议兼容目标推导（extraBindTargets，复用 apiKindOf；多协议 Agent 优先 openai）、
                             #   多 Agent 槽位拼装（gatewayDraftSlots：主槽=表单地址，预设分槽值优先于同址回落）
                             #   （tests/preset-flow.test.ts；约定见 conventions/profiles.md「一键接入」）
  mcp-presets.ts             # MCP 内置预设表（加预设 = 加一条；密钥一律 ${VAR} 引用；
                             #   remote 填 url/headers，stdio 填 command/args/env，`{home}` 打开表单时展开为家目录、
                             #   `{browser_captures}` 展开为 Mesa 托管浏览器截图目录；需本机安装的用 setup 步骤与只读探测引导，不代装；
                             #   含 Playwright / Chrome DevTools 浏览器验收、Context7 最新库文档、GitHub 官方托管、DBHub 数据库探查等预设，
                             #   按上游真实 engines.node 做分预设版本校验 checkNodeRequirement 与 applyNodeMcpProbe / applyBrowserMcpProbe / isBrowserMcpName）
  mcp-display.ts             # MCP 页展示纯逻辑：协议徽章固定识别色（stdio 紫/remote 蓝）+ 命令路径智能缩略
                             # （家目录折 ~、段数>3 且 >28 字符才砍中段留首尾）+ 收编条目判定与删除影响面
                             # （isAdoptedMcp/mcpDeleteImpact/mcpOriginLabel，tests/mcp-display.test.ts）+
                             # 分发状态徽标 mcpDistBadge（modified/missing/disabled_externally 三异常态文案与识别色）+
                             # 命令路径告警徽标 mcpCmdPathBadge（relative/missing）与收编解析附注 mcpPathResolveNote
  mcp-args.ts                # MCP 参数数组无损编辑、只读与未知字段合并保留、目标脱敏配置差异预览及按目标+版本唯一备份还原客户端（R17 · V17A/V17B；tests/mcp-display.test.ts）
  components/McpArgsAndSafetyPanel.tsx # MCP 逐项参数数组编辑器（保留空格路径/中文/空参数/引号/只读属性与扩展字段）与行内目标配置差异预览、同名同秒唯一备份还原（含外部修改保护）及无密钥模板导出面板（R17）
  tool-library.ts            # 工具库共用范围筛选（关键词/目标 Agent/来源/当前项目/需处理）、从对话跳去修复依赖再返回原输入框选区与附件的往返上下文及当前会话工具真实可用性分级（可调用/待重载/缺项/仅项目推荐/无法会话级强隔离）（R18 · V18A/V18B；tests/tool-library.test.ts）
  components/ToolLibraryHeaderBar.tsx # 工具库统一顶栏：技能与 MCP 服务页签互切、共用目标 Agent/来源/当前项目筛选器与一键重置筛选，以及从对话跳入修复依赖后的「返回刚才的对话」提示横幅（R18）
  project-tool-binding.ts    # 项目按版本选用工具与职责客户端：请求序号门控 createBindingRequestGate（丢弃迟到旧响应防覆盖新选择）、按修改项增量提交绑定、升级/删除依赖影响预览及部分失败草稿保留 retainUnfinishedProjectSelection（R19 · V19A/V19B；tests/project-tool-binding.test.ts）
  components/ProjectToolBindingModal.tsx # 项目步骤与版本按项挂载弹层（并发冲突保留草稿待核对）及工具升级/删除依赖影响预览与选择性升级、多版本并存边界提示、删除前一键解绑弹层（R19）
  session-builtin-tools.ts   # 会话内置工具（Mesa 内置只读与待确认提案动作）客户端与外部同名工具来源区分辅助（R48 · V48A/V48B；tests/chat-channel.test.ts）
  run-overview.ts            # 运行中聚合视图纯逻辑（按「要你管」排序）+ 项目列表状态点 projectRailStatus + 单个标签的状态表 runTabState / 一组标签里最要紧的一个 mostPressingTab（子任务会话条用）
                             # + tabRunInput（标签折成 terminalRunInputs 一行；没上报状态先用开标签时的 Agent / 目录 / 要接的会话，侧栏不闪「新对话」）
  run-model.ts               # Project→Task→Run 前端镜像：inferTaskKind / canonicalizeReuseKey（与 runs.rs 共读
                             # tests/fixtures/run-task-kind.json）/ 任务入口键判定 isTaskReuseKey / compareRunIdentity（tests/run-model.test.ts）
  project-tasks.ts           # 人声明任务：资料范围（不带入/勾选/整个项目）/ 嵌套路径剪枝 /
human-task-completion.ts   # 人工事项完成判定闭集与落点兼容（PipelineEditor 编辑人工事项消费）：exists 出现即检测 / manual 必须人工确认 / all 全部目标满足（仅后端支持的「目录/末段通配」，跨目录 * 不认）/ no_placeholders、decisions_cleared（只读单个文本文件，不能用于目录/通配）；落点可省＝行内处理；normalizeCompletion 把改型后判不完的组合收敛成 exists，别存一个后端永远判不完的配置（tests/human-task-completion.test.ts）
                             # 声明步骤过滤（不含会话自动登记）/ 审核回流文案 / 目标短名 goalShortTitle 与全文 goalFullText /
                             # 保护文件夹勾选（验收写回保持原样，不是另存副本；tests/project-tasks.test.ts）
  project-agents.ts          # 项目 Agents 名册：每家默认配置 / 项目选用的模型 / 项目默认 / 声明步骤归属
                             # （不自动分派；tests/project-agents.test.ts）
  discuss-prompt.ts          # 「跟 AI 商量一下」的开场指令（苏格拉底式，480 字以内、按用户对 AI 说话的口吻写：一次一问、定了写进已定方向、AI 自己的推断先问再写；surface="main-chat" 时说开始就出启动卡，独立标签回 Mesa 点「开始」）与按步骤工作区名的提问方向 DISCUSS_FOCUS；商量对话的标签复用键 discussReuseKey / parseDiscussReuseKey（单一出处）
  task-draft-ops.ts          # 步骤任务书草稿（.ccode/drafts/<工作区名>.md）只读预览（previewTaskDraft，零写盘）、按需播种（seedTaskDraftIfEmpty，带 source="seed" 写入）、模板拼装元数据收集（gatherTaskMdExtras / buildTaskMdPreview）、右栏焦点步骤与活跃执行工作区定位（pickFocusTaskDraftStep / findActiveExecutingWorkspace）、简洁阅读摘要（summarizeTaskDraftForRead）及最近一次快照差异行提取（computeRecentSnapshotChanges）（tests/task-draft-ops.test.ts）
  template-start-request.ts  # 「在主对话末尾打开模板设定」总线（/模板、AI 模板卡、写完接投稿共用，ResearchMainStartCard 接住）与从聊过的话里找主题 topicFromChat；只打开卡片不写项目（tests/template-start-request.test.ts）
  flow-resume.ts             # 按项目自己的步骤判断做到哪、接着做哪步 flowPosition（任何模板通用）、逐步列出整条流程 buildFlowProgress（概览与顶栏共用），以及只有综述五步时才按综述阶段判断 isReviewOnlyFlow（tests/flow-resume.test.ts）
  single-jobs.ts             # 起步卡「只做一件事」的清单与开场白 SINGLE_JOBS（模拟审稿、查统计、核对引用等），只填进输入框，做法归技能（tests/single-jobs.test.ts）
  start-points.ts            # 手上已有材料的人从哪步做起：各模板「已有什么 → 从哪步 → 放哪」START_POINTS、写进项目设定的那一行 startPointLine 与读回 coveredByStart（flow-resume / main-chat-return / 设定卡 / 邀请卡 / 右栏清单与任务书 / 保存后的下一步共用，tests/start-points.test.ts；与后端 start_points.rs 镜像）
  template-flow.ts           # 项目现有步骤与内置模板的关系：哪几套已在流程里、投稿接首投还是第几轮返修、接在后面时加哪些步骤 planFlowAppend、最后一步存好后还能接什么 followUpAfterLast（tests/template-flow.test.ts、tests/template-start-request.test.ts）
  use-template-command.ts    # 科研主对话输入框 /模板 命令（ChatSurface 用），别处返回 null
  use-template-settings-form.ts # 主对话设定卡的填写状态 Hook（ResearchMainStartCard / ResearchTemplateSettingsCard 共用）：选了哪套模板、各项回答、已定设定识别 settledSettings；只管表单不读写项目
  use-fold-after-reply.ts    # 对话末尾引导卡没人理、又发了新消息就收成一行（ResearchMainStartCard 用；tests/research-template-entry-ui.test.ts）
  use-task-draft-editor.ts   # 任务书草稿保存与多窗口 CAS 冲突处理共用 Hook（T08b，RightPaneTaskDraftSection 与 TaskDraftInlineModal 共用）：封装 expectedRevision 提交、冲突时最新磁盘版拉取、覆盖保存（source="override"）与切项目代次丢弃
  use-step-kickoff.ts        # 科研步骤正式开工共用状态与动作 Hook（T09/T10，自 ProjectGroup 外抽，ProjectGroup / ResearchMainStartCard / RightPaneTaskDraftSection 共用）：模块级按「项目路径 + 步骤工作区名」在途表 coalesceStepKickoff 合并同 tick 双击不重复 create_workspace；开工前探测已有未合入工作区与 TASK.md / 可恢复会话（evaluateStepRecoveryProbe → deriveS07KickoffOptions，结合 task-revisit.ts 的 recommendStepExecutionPlacement 同时输出「在这里做」与「新对话执行」及推荐项）；openS07Choice 返回真实结果 S07OpenResult，认不出步骤、读取失败或新开时已有对话在写都不打开；主动补齐上游工作区健康探测以统一计算 unsavedUpstreamSteps，主对话/右栏确认后均以 background: true 开后台真实工作区标签留在主对话，按所选方式插入就地任务块或顶部 Mesa 状态卡并刷新研究清单（tests/research-main-chat-kickoff-ui.test.ts、tests/research-main-chat-inline-task-ui.test.ts）
  kickoff-status-cards.ts    # 主对话 Mesa 开工状态卡内存仓（自 use-step-kickoff.ts 外抽，KickoffHost 渲染）：按项目存、按步骤去重，不写 CLI 会话文件
  composer-recipient.ts      # 主对话输入框收件人路由纯状态机与作用域订阅存储（T10）：默认收件人「主对话」与任务收件人「发给 · <步骤名>」切换、按收件人隔离草稿键 composerDraftKeyForRecipient、「持续和这个任务聊」sticky 开关，以及任务结束/项目切换/权限变化三重重新确认拦截与放行签名（evaluateRecipientValidity / resolveComposerSendDecision；tests/research-main-chat-inline-task-ui.test.ts）
  task-revisit.ts            # 科研主对话「在这里做 / 新对话执行」推荐（recommendStepExecutionPlacement）、就地任务块状态派生（deriveInlineTaskStatus，不编百分比，含无凭据断线 unknown 状态）、内联任务块内存表与四态回访继续判定及执行（decideTaskRevisit / probeTaskRevisitDecision / executeResumableTaskRevisit / executeConfirmedTaskHandoff：活跃只展开防第二写者 → 已关闭可恢复接回原会话 → 已归档/不可恢复先展示原因依据、确认后经 relay_prepare 或 build_handoff_brief 生成交接简报另开；tests/research-main-chat-inline-task-ui.test.ts）
  main-chat-followup.ts      # 科研主对话自动跟进、事件幂等键生成与断线凭据对账纯逻辑（T11）：基于运行记录、标签运行态、help-wanted 条目与工作区健康度纯本地派生回执候选（deriveMainChatFollowupEvents）、断线后有退出凭据 vs 无凭据状态未知对账（reconcileDisconnectedTaskState）、发言附带状态增量门控（shouldAttachMesaStateDelta）及刷新节奏常量 FOLLOWUP_EVENT_DEBOUNCE_MS / FOLLOWUP_ACTIVE_RECHECK_MS（tests/research-main-chat-followup-ui.test.ts）
  main-chat-return.ts        # 回到主对话的小结纯逻辑：离开多久算「回来」（4 小时）、离开前后与下一步各写什么、上次看到的时间存 localStorage（tests/main-chat-return.test.ts）
  main-chat-actions.ts       # 科研主对话原生操作卡模型、受控动作白名单展示派生、十家 CLI 零污染 MCP 挂接分档（classifyMainChatCliMcp）、签发 ID 防伪校验（isMesaIssuedActionCard）、幂等键（buildActionIdempotencyKey）与按幂等键在途连点合并（coalesceMainChatActionExecution；tests/research-main-chat-actions-ui.test.ts）
  main-chat-subsessions.ts   # 主对话子任务会话状态聚合、一键并排请求总线与回访二选一文案纯逻辑（2026-12-21）：按 resolveProjectRoot 最具体的项目归属，从运行标签与活跃未合入工作区派生等你处理/进行中/本轮已答完/未保存列表，单个标签的状态取 run-overview.ts 的 runTabState、提供 `requestSplitWithSubsession` 一键把子会话与主对话并排成多栏，并为主对话回访/返工卡提供「在原对话继续 / 新开干净对话」选择文案（有对话在写时不给新开）与按步骤工作区路径认原对话的 findOriginalConversation（tests/main-chat-subsessions-ui.test.ts）
  main-chat-review-proposal.ts # 主对话独立会审建议卡来源分级（user_explicit / controlled_tool_proposal / local_verification_anomaly）、普通问答零分类调用与先答后卡门禁（I05）、纯文本防伪与流式未收尾/「先讨论，别启动」静默抑制（V49B）、同回合「只用当前回答」免重复打扰证据签名（I06），以及席位/资料/范围原地编辑（revision 自增、真实可读范围求并、首轮调用上限重算，I07；tests/main-chat-interaction-fixtures.test.ts）
  review-launch-guard.ts     # 独立会审批准令牌构建（绑定 proposalId + revision + originConversationId + 材料版本 + 只读范围 + 预算护栏）、零副作用前置校验（拦截材料换版 I10、仅摘录无法隔离 I09、工作区消失 M02、非法预算 M04 与连接未知 M05）、同进程并发请求合并及跨端原会话↔操作号↔会审 ID 双向关联反查（R50 / V50A、V50B；tests/main-chat-interaction-fixtures.test.ts）
  review-reconciliation.ts   # 独立会审执行状态重读对账（区分调度 done/idle 与真实落盘，写失败或回执丢失标「结果待核对」禁宣称全员完成且零自动重跑，I11 / I13）、跨重启盲审恢复及按 attempt 尝试号门控单席故障重试（旧 attempt 迟到失败丢弃不覆盖新回复，I12；R51 / V51A、V51B；tests/main-chat-interaction-fixtures.test.ts）
  review-return-routing.ts   # 独立会审与研讨原会话绑定回传路由（跨同名项目切换仅更新原项目原会话 1 张卡与 1 次未读，I14）、单席精确追问 vs 全员讨论隔离草稿簿与跨轮共享边界提示（I15）、同名顾问/未解析收件人阻断广播与繁忙队列按收件人分批防串人（I16），以及局部采纳写入前目标草稿 CAS 校验（换版/删除/读失败零覆盖、零自动付费总结，I17；R52 / V52A、V52B；tests/main-chat-interaction-fixtures.test.ts）
  main-chat-handoff.ts       # 科研主对话换模型「带着项目进展接续」纯逻辑与契约类型（T14b）：8 类交接分类规格与默认勾选计算（computeDefaultHandoffCheckedIds：1–7 类默认勾、第 8 类未确认推测默认不勾）、分组与勾选状态变换、只传稳定 ID 的请求构建（buildSelectedHandoffRequest）以及向后兼容的 relay_prepare 参数组装（buildRelayPrepareInvokeArgs，非科研主对话不带 projectHandoff 键；tests/research-main-chat-handoff-ui.test.ts）
  discuss-step-start.ts      # 商量对话回复里的「开始」点了 → 按复用键认项目与任务书、反查步骤，经 stepStartReq 让 StepFlow 打开开工确认（不替人开工）
  setting-choices.ts         # 模板全局设定的填写形态与主对话设定分区：短选项判定为点选（parseSettingLine）、选项白话说明与追问合并、四项文献来源 LIT_SOURCE_CHOICES、主对话首屏入口 MAIN_CHAT_PRIMARY_STARTERS、首屏四项/更多设定拆分 partitionMainChatSettings 与应用后讨论邀请 buildPostApplyInvitation（tests/setting-choices.test.ts）
  project-doctor.ts          # 项目体检前端纯逻辑：DoctorReport 类型、拦人的排前、goto 出口白话（gotoHint）、评审页已有入口的状态码（REVIEW_HANDLED_CODES）、
                             #   同一入口 5 秒内过过闸门不重跑（开一轮编排连过几道闸门）；tests/project-doctor.test.ts
  project-context.ts         # 项目环境包：名称/规则/顶层文件地图（启动注入）；包与第一句的拼接 composeLaunchPrompt / 拆开 splitLaunchPrompt
                             #   （气泡折「已附项目说明」、↑ 取回、工作台「上次停在」只认人话；Rust 镜像 sessions.rs strip_mesa_launch_pack）；
                             #   会话包 = 身份+目录+规则+跟用户走；目标包才带当前目标/技能/尚未完成/验收写回；
                             #   空表格不进规则，有流程用模板纪律、无流程用工作方式默认条；
                             #   段落先拼成命名分块（packSections，空块为 ""）再拼版式——自动包与对话注入自定义模板
                             #   （renderSessionInjection，{{课题主题}} 等占位符开对话时填入、
                             #   未知占位符原样保留、空块消隐）共用同一出处，三态只管 session 包（2026-10-16 拍板）；
                             #   文件地图同类文件 ≥6 个折成一行、规则机器键换白话、撤掉的占位符渲染为空、
                             #   Windows 本机 Python 提示 WINDOWS_PYTHON_HINTS 与 task-md 共用（2026-10-26）
                             # （tests/project-context.test.ts）
  coding-lanes.ts            # 编程车道覆盖层：有树无行按分支现算、theme 分组、空闲/Agent；
coding-git.ts              # 编程页 Git/GitHub 前端纯逻辑（与 coding.rs 双端镜像，parseGitRemoteUrl 两侧共读 tests/fixtures/git-remote-urls.json；isWindows 显式传参禁读 navigator）：parseGitRemoteUrl（scp/https/ssh 语法、拒 `-` 开头与控制字符与 ..、hostKind=github 仅精确认 github.com）、shouldWarnEnterPrimaryBase（主仓/基准入口警示，口径 conventions/coding-git.md）、cwdIsCodingWorktree（走 path-utils 同口径）、远程分支选择行 remotePickerRows、「再开一条」预填 nextLaneBranchName（feature/x→feature/x-2）（CodingProjectView 与 TerminalPage 消费；tests/coding-git.test.ts）
                             # arrangeBranchMap 分支地图（基准作根 / 其余树分组 / 未检出分支单列）
                             # （tests/coding-lanes.test.ts）
  agent-caps.ts              # 能力表前端消费：定时任务禁选未验证无头；Grok 标「会批准全部操作」
                             #   （Windows 上 Codex 的沙箱提示与「了解并开启」在 components/CodexWinSandboxNotice.tsx：说明文字单一出处，
                             #   确认才写设置 codexWinSandboxConsent；定时任务弹层与设置页共用）
                             # （tests/agent-caps.test.ts）
  work-mode.ts               # 项目工作方式（科研/编程/办公）与编程状态归类、办公文档类型/预览形态；
                             # 顶栏课题主题可见性 headerShowsTopic（科研项目含无流程都展示，身份四件套之一）
                             # （lockWorkModeFromConfig / codingFactChips / codingDivergenceLabel（领先·落后文案） /
                             #   groupByWorkMode 项目栏分段（projectSwitchRows 收起态切换菜单行已随 2026-10-16 拆栏删除）；tests/work-mode.test.ts）
  session-title.ts           # 会话列表展示标题清洗（去 URL/绝对路径/中断/resume/未命名，取首句；不写回源文件）；
                             # autoTitleMilestone = 聊天中途校正标题的节点（用户第 3、第 8 句，TerminalPage 触发）
                             # （tests/session-title.test.ts）
  project-status.ts          # 工作区要你管排序 / 笔记过滤 / 办公继续上次与问 AI 建议
                             # / 本项目会话过滤（filterProjectSessions，排除无头 AI / 问 AI / 阅读注入 / 已归档；默认全部列出）
                             # （tests/project-status.test.ts）
  mac-titlebar.ts            # macOS Overlay 顶栏左边距：窗口态红绿灯让 78pt（按界面缩放反算成 calc(78px / var(--ccode-ui-zoom))），全屏取消
  ui-zoom.ts                 # 界面缩放档位（80–150%，两端与 ui_zoom.rs 常量对齐）/ ⌘= ⌘- 判键 / 归档；没有复位键（⌘0 是光标移到侧栏）（tests/ui-zoom.test.ts）
  device-pixel-ratio.ts      # 像素比变化统一监听：媒体查询 + resize 两路（WKWebView 缩放不发媒体查询 change）；useDevicePixelRatio 共用一份监听（终端补位、PDF 页重画用）
                             # （macOverlayPadClass / useMacFullscreen；tests/mac-titlebar.test.ts）；
                             # useMacFullscreenState 另给「全屏动画中」：原生预告先翻状态，onResized 查询经 resolveFullscreen 对账
  folder-groups.ts           # 项目页分级文件夹树（本层文件与子夹并列；可剥 papers/notes/data）
project-kind.ts            # 项目类型现算、项目类型选项与档案卡锁定规则（tests/project-kind.test.ts）
project-surface.ts         # 项目档案页签闭集与持久化。旧 group 值回落到 tasks（tests/project-surface.test.ts）
group-ask.ts               # @ 负责人/专家胶囊文字、多选开合与 MemberReply 契约（tests/group-ask.test.ts）
project-group.ts           # 项目群纯逻辑（P0，docs/archive/design/design-expert-roster.md）：Rust project_group.rs DTO 镜像、步骤短名与防撞单字头像、把 terminalRunInputs（run-blocker.ts 同源）叠加为实时「在做 / 等你确认」并即时置顶进「要你」、合轮花费格式化、22px 步进器状态映射与开场卡全局设定解析（tests/project-group.test.ts）
coding-team.ts             # 编程页纯逻辑（docs/archive/design/design-team-project-shell.md §4.2）：开工单分支名（branchNameProblem 与 git check-ref-format 常见规则一致、suggestOrderBranch）、车道条与概况分档（在做 / 等确认 / 有提交等你看 / 闲着，合并冲突进要你）、codingDispatchStatus（开工单进展与回音阶段：有新提交 / 说完了没提交 = review，关了没提交 = stopped，补过做完又不领先或工作树没了 = accepted）
coding-launch.ts           # 编程对话共用入口：gateCodingAutoStart（连接停用 / 删了降为预填）、codingLaunchFor、openCodingLane（同树复用 lane:路径 标签，新分支带目标版背景 + 首句）、openLaneChanges（右栏 Git）、readCodingOverview（4 秒内同仓复用一次 coding_overview）；CodingProjectView 建树 / 进入、开工单派出、进展卡共用
owner-dm.ts                # 负责人私聊纯逻辑（P1a，docs/archive/design/design-expert-roster.md §17.4 / §20 / §23）：OwnerDm DTO 镜像、K6 已定方向总表（合并项目 settings 与步骤草稿已答）、/开工 /停下 @成员 输入解析、开工前商量与真实干活轮次时间线拼接、运行中三态发送与历史同类花费格式化（tests/owner-dm.test.ts；视图组件：OwnerDmView.tsx 已对接专属只读命令 owner_dm_chat 与全部留原地干活，内嵌 components/OwnerLiveRunCard.tsx 实时订阅 chat-channel-<tabId> 展示工具流/计划/流式正文与原地审批按钮，另有 OwnerDmCards.tsx / OwnerStationPane.tsx，）
project-assistant-inflight.ts # 项目助手统筹提问与项目群 @成员群问的外部在途托管：按项目路径独立隔离流式增量、历史与知识计数缓存，防切项目串屏锁框，群问停止联动 owner_dm_cancel 真杀后台进程并回填原草稿
owner-inbox.ts             # 负责人岗位行为纯逻辑（P1b，docs/archive/design/design-expert-roster.md §7.2–§7.9、§23 K1/K5）：待办箱 DTO 镜像、同类合轮分组与 §7.3 按件退回验证口径（实验步不合轮）、接着做/新开一轮阈值判定、合轮开场话拼装、固定三段交差说明解析、工位事实计数格式化、K1 待获取三档与纯文本文献传递清单、K5 三大订阅库检索式提取与起手模板（tests/owner-inbox.test.ts / ）
delegation.ts              # 负责人提单、授权清单与防失控封顶纯逻辑（P2 §8 / §26）：DTO 镜像、三档授权清单元数据、toggleDelegationKind 与专家团「默认能自己办的事」摘要（tests/delegation.test.ts）
components/DelegationSettings.tsx  # 成员页签「负责人授权清单」面板（P2 §8.3 / §18.3）：老项目一键按推荐开启、暂停自动总开关、默认自己办/默认要你点/永远要你点（锁死）三档与硬封顶说明（tests/delegation-ui.test.ts）
reviewer.ts                # 只读审稿人、长期要求沉淀与 K12 转载许可提前提醒纯逻辑（P3 §9 / §7.7 / K12）：DTO 镜像、INSPECT_AGENTS 四家校验、初稿/定稿自动审触发判定、审稿缓存版本键（tests/reviewer.test.ts）
components/ReviewerGroupPanel.tsx  # 评审页只读审稿人意见组与 K12 原图转载许可提前提醒面板（tests/reviewer-ui.test.ts）
components/SubmissionReviewPanel.tsx # 综述定稿审阅的论证席与证据席、按原文位置逐条裁决，以及复现面板的投稿阻塞清单（tests/reviewer-ui.test.ts）
components/RememberRuleCard.tsx    # §7.7 / #63「记住你的口径」长期要求沉淀卡，支持同步写入自定义任务包或引导 SavePackModal 另存（tests/reviewer-ui.test.ts）
experts.ts                 # 项目顾问与流程外专家纯逻辑（P4 §17.6–17.7 / 附录 A）：DTO 镜像、6 位上限、禁止键剥除文案、标识去重、领域锚点拼装与 AI 起草提示词/解析（tests/experts.test.ts）
components/ProjectTeamPicker.tsx   # 新建项目弹窗里的「同时套用模板」：默认收成一行，展开后用 MenuSelect 选研究流程 / 岗位协作 / 我的任务 + 一句说明 teamChoiceHint，点「先不用」退回普通项目（tests/workspaces-select.test.ts）
components/ProjectLifecycleModalBody.tsx # 新建项目 / 仅打开（零写盘）/ 登记为项目弹窗主体（R06 / V06A / V06B，自 WorkspacesPage 外抽）：联动 inspect_project_dir 只读预检、模板影响预览、路径别名回原主对话、复制身份分流及新建取消空幽灵目录清理（tests/workspace-resume.test.ts、tests/workspaces-select.test.ts）
components/ProjectExitTransferModal.tsx  # 项目归档与恢复、三档复制项目、跨盘复制校验移动、跨机移交包导出预览、新目录「先试读」导入恢复与危险区移到回收站统一交互弹窗及设置分区动作组（ProjectExitManageActions，R09 / V09A / V09B）（tests/session-transfer.test.ts）
components/AddExpertModal.tsx      # 「添加专家」弹框（成员页与研讨弹框的「＋ 添加专家…」共用）：从内置挑选（按 workMode 取，只读 / 能动手分两段，领域模板先填领域）/ 起草一位（ai_prompt 调一次 AI 填表，或自己填）/ 导入 .claude/agents/*.md 或 .codex/agents/*.toml（明示不带进来的设置）；添加撞标识另取标识绝不覆盖，传 editing 是编辑那一位（replace，保留原角色）；allowSpecialist=false 只请只读的，能动手的按只读落盘（tests/experts-ui.test.ts、tests/project-agents-ui.test.ts）
components/TeamActionModals.tsx    # 专家团页「请进已有项目」三项独立动作弹层（R22 / V22A / V22B）：临时使用确认弹层（仅向主对话填入一次性核查草稿，零项目配置写入）、保存岗位到项目弹层（逐席写入 .ccode/experts 保留已有同名岗位、零自动开聊）与「加到流程」并排比较弹层（默认接在后面，可选整套替换；取消/不支持/空项目零副作用）（tests/expert-teams-ui.test.ts）
p5-group.ts                # 流程外专家单路任务（拼派活单、进度行）、定时职责归属解析与 §26.6 无人值守合规提示纯逻辑（P5 §17.7–17.8 / §26.4–26.6）（tests/p5-specialist-schedule.test.ts）
                             # 展开路径 persist（默认全收起，跟随上次；tests/folder-groups.test.ts）
expert-teams.ts            # 模板库纯逻辑（P1w §25）：把 PIPELINE_TEMPLATES（含投稿/返修模式轮次）与任务包转成模板卡片与成员视图模型（防撞单字头像、成员「不做什么」边界、审稿人只读说明、不套流程三卡）（tests/expert-teams.test.ts）
effective-config.ts        # 成员实际生效的设置写成给人看的几句（复用 project-agents.ts 解析，注明来源）与上次运行用的是谁（tests/effective-config.test.ts）
use-last-run-lines.ts      # 成员设置用：读运行记录与工作区，给出每一步的上次运行一行
research-onboarding.ts     # 按项目和流程步骤保存 Zotero 导入与任务书讨论进度，重开时从导入台账和现有步骤恢复邀请。phase：settings = 在别处套好步骤、待补设定（team-apply.ts 与 noteStepsApplied 写入），接在后面的一段只看它自己的第一步开没开工，不受前面进展影响；parked = 聊开或「稍后」、空对话里可找回，done = 已开工。
review-entry-routing.ts    # 综述主对话、选区与专家团库共用的分流与续接规划，按所选任务、活动任务和已采纳产物判定阶段（tests/review-entry-routing.test.ts）
review-entry-project.ts    # 主对话与专家团复用的只读项目盘点，从已登记文件、配置步骤、任务、运行与工作区生成材料范围和在途任务候选
components/ReviewEntryStart.tsx # 主对话引导卡的综述任务书预填与阶段续接入口，展示推荐阶段、现有任务和本次材料
  workbench-queue.ts         # 拍板队列纯逻辑（2026-10-27 起，P1w 改由顶栏待处理浮层复用）：收件箱条目 + 待验收目标分三档稳定排序、groupQueueRowsByProject 按项目分组并按最急等级排、
                             # 行内能做的只有两种——旁路能回复的待确认允许 / 拒绝、信息类（BULK_READABLE）收起；
                             # 键盘 J/K/回车/A/R/E（queueKeyAction，当前行做不了的键不吞）、按键记选中行；
                             # createDeferred 撤销窗口（QUEUE_UNDO_MS 5 秒后才送出，挂模块不挂组件，隐藏按请求 id 区分同一 Run 的下一问）（tests/workbench-queue.test.ts）
  lit-watch.ts               # 文献雷达纯逻辑：日分组/直链转换/雷达筛选（entryPassesFilter
                             # 与 lit_watch.rs 双端镜像，选了条件但查不到指标不算通过；快筛解读 watchExplainPrompt /
                             # parseWatchExplain 五节学术口径；卡片展开按项目记忆（默认收起）；
                             # tests/lit-watch.test.ts）
  md-image-hydrate.ts        # md 阅读/聊天图片占位水合：每次 layout 扫 data-md-src，本地图走 image-cache
  md-pdf-refs.ts             # md 阅读视图里把 p.3/第 3 页/Fig. 2/Table 1 包成可点引用（每次布局幂等重扫，跳过 a/code/公式；
                             # 标注行/译段引用块带上原文）+ 点中取跳转请求 + focusMdText（滚到含某段文字的块并闪）；
                             # 阅读区笔记栏（FilePreviewEditor onPdfRef/focusText）与右栏对话回答（quotesNearRef：原句取页码旁引号）接线（tests/reader-note.test.ts）
  doc-thumb.ts               # 聊天附件文件卡：哪些能出预览（docThumbKind）、类型字（docTypeLabel）、HTML 排进一张纸出 SVG foreignObject 图片地址（htmlPageThumb）、表格前几行（read_sheet_preview）；
                             #   docThumb 按类型分派，pdf.js / mammoth 各自动态 import
  docx-thumb.ts              # Word（docx）附件首页预览：read_docx_bytes → mammoth → sanitizeDocumentHtml → htmlPageThumb
  pdf-thumb.ts               # 聊天附件卡的 PDF 首页缩略图（read_pdf_bytes + pdf.js 画第一页出 data URL，按像素比出图封顶 3 倍，失败 null）；输入框按需动态 import，不进主包
  pdf-search.ts              # PDF 文本检索纯逻辑（2026-10-18）：页文本组装与归一（文本项原样拼、行尾补空格、断词复原、
                             # 大小写/弯引号/短横线/连字）——页级计数与页内高亮同一口径；命中→文本项分段、同行碎矩形合并、
                             # 标注重定位候选 quoteSearchCandidates（原样→去词内连字符→前 60 字）、图表定位 locateFigure（行首图注优先）、
                             # 目录拍平与落点高度、文内链接悬停预览区域与「返回阅读位置」判定（tests/pdf-search.test.ts）
  pdf-paragraphs.ts          # PDF 页 → 段落（双语对照切段，纯逻辑）：文本项并视觉行（上下标同行、旋转水印丢掉）→ 按字号 / 换栏 / 空行 / 句末＋没写满或缩进断段，
                             # 没写完且非大写开头接续；页眉页脚不进；图里小字记 fragment；编号小节标题认成 heading；段落哈希作译文缓存键；
                             # documentParagraphs 整篇再过一遍：题录 meta、参考文献起往后 reference、跨页没写完的段并进上一页（下页那截 continued）（tests/pdf-paragraphs.test.ts）
  reader-parallel.ts         # 双语对照纯逻辑：翻译顺序、分批（不跨页 ≤2500 字、哈希去重）、批前后文、视口顶 → 锚点段、鼠标 → 段落、进度（tests/reader-parallel.test.ts）
  pdf-figure-crop.ts         # 对照窗自动框图（纯逻辑）：graphicBoxesFromOps 从 getOperatorList 取图片 / 路径外框，cropFigureRegion 按图注往上（表往下按横线）聚块并进轴标，认不出 null 退整页（tests/pdf-figure-crop.test.ts）
  note-pdf-pair.ts           # md 笔记配不配得上本篇 PDF（reader_for_note 结果按路径缓存 30 秒、同路径并发只问一次 + useNotePaired）：
                             # 「沉浸阅读」入口只给配得上的——FilePreviewEditor 预览右上角、ProjectFilesView 文件行悬停、FileTree 右键（2026-10-25；tests/note-pdf-pair.test.ts）
  reader-note.ts             # 笔记 ↔ PDF 纯逻辑（2026-10-18）：「## 标注」行格式与解析（与 reader.rs 双端镜像，两侧共读 tests/fixtures/note-annotations.json）、
                             # 八小节是否全空（让 AI 起草入口）与起草指令、页码/图表引用识别、对话回答里页码旁的原句 quoteNearRef、标注 toast 口径（tests/reader-note.test.ts）
  agent-binding 体系（2026-10-15 定稿，全文 docs/conventions/agent-binding.md）：
  project-agents.ts          # 绑定纯逻辑单一出处：slotPrefs（discuss 槽>项目默认）/ taskBindingLaunch /
                             #   resolveStepLaunch（步骤槽>discuss）/ resolveTaskModel（目标三档回落）/
                             #   goalDefaultProfile（未绑目标开工用哪条，新建目标弹层摘要同源）/
                             #   workspaceLaunchChain（手选>步骤>wsLast 三链）/ stepSlotKey /
                             #   projectResumeProfileId / sessionProjectResumeProfileId（接回旧对话按所属项目预填连接，各入口同口径）/
                             #   CHAT_BINDING_SLOT（项目对话）/ DISCUSS_BINDING_SLOT（问 AI·聊想法）
  render-gate.ts            # 通用并发槽 RenderGate（限并发 + FIFO + 槽位直接移交）：PDF 位图重渲过闸逐页错开，
                             # 停稳换挡后的补渲不再挤同一帧（tests/render-gate.test.ts）
  reader.ts                  # 沉浸阅读区纯逻辑：分栏钳制与像素换算（含收起滑动量 readerPanelSlideMargin，栏宽不变负 margin 滑出）/
                             # 圈选命中与 canvas 映射/截图注入格式/
                             # glossary 表格契约（与 reader.rs 双端镜像，改动需同步）/段落边界提取/术语匹配/
                             # 进度与护眼存储键/译文浮窗尺寸键（readerTlCard，240×140 下限、拖过才落键）与摆位 readerTlWinPlace/悬浮球边长 READER_TL_BALL_SIZE/
                             # PDF 适配宽度 nextFitScale（亚像素门槛，防滚动条槽振荡闪白）/
                             # 手势缩放 clampPdfScale、pdfWheelZoomFactor（组件绑定共享在
                             # components/use-pdf-zoom.ts：布局倍率即时重排、渲染倍率 renderScale 延迟重绘、
                             # 锚点实测修正不用公式，连续滚动与单页预览同一套；对齐官方 pdf.js viewer，
                             # 勿退回整层 transform 跟手）/
                             # 画布像素上限 pdfCanvasOutputScale /
                             # 阅读会话复用键 readerReuseKey（按篇：`reader:<项目根>\n<PDF>`，与 runs.rs reader_pdf_of_key 双端镜像）
                             # 与这篇以前的精读对话 readerSessionFor（再点精读接回它，2026-11-06）（tests/reader.test.ts）
  draft-review.ts            # 写作步评审机械红线（摘要待核实/G编号/待绘制/叠号）、划选批注追加（含图的标注图路径）与退回提示词
  review-lock.ts             # 统一审阅锁与实时漂移比对纯逻辑（T12，WorkspaceReviewView 与 RightPaneResearchSignoff 共用 SignoffTargetLock）：createSignoffTargetLock、bindCandidateToLock、extractDeliverableHashes、formatReviewingHeaderTitle（正在审阅 · <步骤名> v<n>）与 compareReviewLock 三类核验后变化判定（tests/research-main-chat-review-ui.test.ts）
  adoption-outcome.ts        # 科研候选采纳三态分类、幂等回执构造、流程下一步定位、S11 邀请与上游正式版本播种协调器（T13，WorkspaceReviewView 与 RightPaneResearchSignoff 共用）：classifyAdoptionOutcome / classifyAdoptionError 三分（仅 merged && ledgerWritten && versionId 为 succeeded 才显示已保存）、buildAdoptionReceiptInput（adopted / adopt_partial / adopt_failed 单张幂等回执）、resolveNextWorkflowStep、compareAdoptionLiveFacts（重开计数变化检测）、buildAdoptionUpstreamAcceptance / injectUpstreamAdoptionSection（正式版本接入 appendUpstreamAcceptance resultVersion）、finalizeResearchAdoption 与 retryResearchAdoptionLedger（tests/research-main-chat-adoption-ui.test.ts）
  research-impact.ts         # 科研补料版本差异共读比对核心、下游影响只读查询与跟进范围选择持久化（T17a，与后端 research_impact.rs 共读 tests/fixtures/research-impact-f2.json 并供 step-loop.ts / research-checklist.ts 复用同一口径）：按 id → 归一 DOI → bibKey 优先级分类新增/补齐（仅摘要升级有全文，不计新增）/删除/未变，标识冲突或仅标题/文件名相近统一列入 ambiguous（需你确认，不自动合并）；封装 research_version_diff / research_downstream_impact 调用与前端跟进勾选记忆（tests/research-impact-ui.test.ts）
  research-followup.ts       # 科研补料选定范围跟进链流转、逐项授权提示词拼装与输入快照命令封装（T17b）：复用 step-loop.ts 的 chainNext / chainWhere / followupPrompt / catchUpPrompt 派生链进度与受限开工指令（「仅补读」走 catchUpPrompt、「检查大纲」限定只输出 outline-check.md），封装建立跟进链、冻结输入开工、上游再变处理（继续旧目标 / 按新版重开）、动作授权预检、检查项核验结案与停止跟进链调用（tests/research-followup-chain-ui.test.ts）
  schedule-draft.ts          # 主对话定时草案纯逻辑（T18 / A40）：用户消息周期跟进意图提取（严格忽略模型气泡与代码块）、受控 schedule_draft 卡片表单装配、支持固定时钟与固定时区注入的下次运行推算、AI/联网/预算风险摘要、最小差异 update_schedule 补丁生成（保护未触碰的 grant/profileId/model/followup 授权字段）及睡眠漏跑待确认提取（tests/research-overview-schedule-ui.test.ts）
  project-overview.ts        # 右栏「项目概览」可扩展分区描述符与数据装配纯逻辑（T18 / A41，预留 R28 扩展）：统一装配目标、整体进度、T05 同源资料数、已确认最近决定、T17a 需重核成果、带时区与风险标签的定时任务、人工事项、项目内非打断式风险提示及概览动作 T11 原生回执输入；空分区不输出，人工事项按当前步骤分成直接列出与收起两层（tests/project-overview.test.ts、tests/research-overview-schedule-ui.test.ts）
  project-route-plan.ts      # 统一项目目的地路由纯函数规划器（T19a / A42、A43）：与 DOM/Tauri 解耦，按项目类型与跳转意图分流主对话+右栏模块 vs 编程/日常目标工作面 vs 显式项目管理，目标目录缺失或步骤已删时返回说明计划绝不静默新建空项目（tests/project-route.test.ts）
  project-route.ts           # 统一项目目的地路由运行时派发器（T19a / A42、A43）：执行目录/步骤存在性校验、拉起 openProjectMain 与右栏模块展开，并接管收件箱与旧深链项目跳转（tests/project-route.test.ts）
  advanced-flow-gate.ts      # 科研项目「高级流程编辑」一次性展开请求轻量总线（T19b / A42、A43）：连接主对话顶栏「更多（⋯）」及「项目设置」与项目管理页高级流程编辑器按需展开
  independent-review-seed.ts # 旧研讨请求转接 T16 独立会审预填种子归一化器（T19d / A42）：将遗留 openConsult 的问题、材料、关联步骤与候选连接池规范化为 IndependentReviewModal 预填种子并发布订阅通知
  main-chat-prefill.ts       # 项目主对话输入框外部诊断/提问草稿预填轻量总线（T19d / A42）：承接报错提示「问问为什么」、快捷键与只读历史助手面板带入主对话的草稿（仅预填不自动发送）
  review-annotations.ts      # 结构化行级审阅批注模型、定位片段构造与无猜测重定位、退回 Markdown 拼装及发回防重纯逻辑（T12）：reviewWorkspaceSlug 与后端 projects::draft_step_slug 双端镜像（共读 tests/fixtures/review-workspace-slugs.json）、sha256HexUtf8、buildAnnotationAnchor、relocateAnnotation（唯一命中更新行号、上下文消歧、0 命中或多命中标 needs_relocate）、formatCombinedReviewNotesMd 与 coalesceReviewSendBack 在途合并防重（tests/research-main-chat-review-ui.test.ts）
  review-marks.ts            # 审阅「已加过意见的段落」高亮（2026-11-13）：意见栏引文（reviewNoteQuotes 解析）→ 正文 Range 反查（空白折叠、跨块补空格），CSS 自定义高亮标出、不改正文 DOM（tests/review-marks.test.ts）
  review-notes.ts            # 评审退回意见的本机存放（按工作副本）；研讨页「加进退回意见」追加后发事件让开着的评审页读回
  review-checklist.ts        # 评审退回意见的结构化解析（划字/框图/机检/手动批注）、行内修改/删除与上一轮逐条验改勾选持久化（tests/review-checklist.test.ts）
  manuscript-files.ts        # 正文 vs 写作配套文件（2026-11-11）：MANUSCRIPT_HELPER_NAMES（与 mesa_checks.py / cite_check.py 同一份，fixture manuscript-helpers.json 比对）、isManuscriptHelper / isManuscriptBody、manuscriptSourcePath（按主稿名挑，不按顺序；没有正文退回 outline.md）
  md-path.ts                 # 阅读版式覆盖的 md 族（md/markdown/mdx/qmd）与 html 判定
  md-toc.ts                  # md 浮动目录：≥3 标题才出、slug/展开 details
  md-code-chrome.ts          # 阅读态代码块语言名 + 复制（lucide Copy 图标）；mermaid 围栏打标；decorateMdTables 聊天表格横滚壳 + 数字列
                             # （isNumericCell，只给聊天用：笔记双击定位按 table 节点配对）
  md-block-map.ts            # md 渲染块→源码行映射（阅读态双击段落跳编辑态定位）：lexer raw
                             # 累积算行（无参调用，带 options 丢 md-math 扩展）+ 上屏 DOM 惰性
                             # 配对（md-code/md-mermaid 归一 pre），失败回落纯切换
                             # （tests/md-block-map.test.ts，含 parse→清洗→装饰全链路）
  md-edit.ts                 # md 行内/行级格式编辑纯逻辑：加粗/斜体/删除线/行内代码标记切换、
                             # 列表·任务·引用前缀整组切换、回车续列表、链接包裹；
                             # 编辑器格式行与 ⌘B 等快捷键同一套（tests/md-edit.test.ts）
  mermaid-blocks.ts          # mermaid 围栏检测（无围栏不加载 chunk）
  mermaid-sanitize.ts        # mermaid SVG 二次清洗（strict + 剥脚本/链接）
  html-preview.ts            # html 沙箱预览：stylesheet / 本地脚本内联、本地图、补文档骨架
document-html.ts           # DOMPurify 文档清洗：sanitizeDocumentHtml（md 阅读版式/聊天 Markdown/docx/幻灯/笔记本/更新说明/许可浮层等渲染共用——白名单标签，链接只放行本地与 http(s)/mailto/tel，class 只留 md-* 有限集防文档借 fixed/inset/z-index 盖工作台，checkbox 一律禁用）（html 文件预览 2026-11-20 起不再消毒，隔离见 html_preview.rs）；本地路径只决定能否读文件、不决定其中 HTML 可信（tests/document-html.test.ts）
  md-find.ts                 # md 阅读态页内查找：按块拼文字找、跨行内元素逐节点包 mark、清除复原；跳过 .md-cite（tests/md-find.test.ts）
  code-font.ts               # 代码字体与字号（2026-12-24）：代码块、工具输出、改动差异、文件预览共用；字体写根元素内联 --font-mono、字号写 --ccode-code-fs，
                             #   没调过两个都不写；编辑器经 followCodeFont 跟随。终端不跟（terminal-font.ts 见到内联值就用自己的回退链）；
                             #   字号档与 settings.rs KNOWN_CODE_FONT_SIZES 镜像（tests/code-font.test.ts）
  chat-process.ts            # 「过程详细程度」四档（简洁 / 常规 / 显示思考 / 详尽）、对话 ⋯ 里的换档组与展开状态：人点开、点收起过的各记一份，其余按默认；
                             #   ConversationView 与 LiveTurnTimeline 共用，档位与 settings.rs KNOWN_CHAT_PROCESS 镜像（tests/chat-process.test.ts）
  editor-font.ts             # 文件预览编辑器字号（本机存储 + CustomEvent 广播，10–22 一档一像素）（tests/editor-font.test.ts）
  md-render.ts               # 文档版 md 渲染：splitMdFrontmatter 拆 YAML 头（画成 MdFrontmatterCard）、脚注扩展只在 withDocMode 内生效，
                             # renderMarkdownDocument / lexMarkdownDocument 渲染与块映射同口径（tests/md-render.test.ts）
  md-math.ts                 # md 阅读版式公式渲染（批次 E）：marked 扩展按 Pandoc 口径切分 $/$$
                             # （边界规则/转义/代码块不渲染/货币不误判）+ renderMathInto 懒加载
                             # katex+CSS（独立 chunk 不进主包，失败回落原文，tests/md-math.test.ts）；mathExtensions 全局注册，
                             # chatMathExtensions 另认 \( \) / \[ \]（只给聊天 Marked 实例，占位一律写成 $ 形式）
                             # splitInlineMath 给不走 Markdown 的纯文本切公式段（阅读区译文浮窗，同一定界口径，\$ 还原）
  task-cards.ts              # 任务卡纯逻辑：按步骤分桶/卡片排序/会话按卡分组/卡片 kind（idea 想法卡 / draft 讨论卡）过滤；
                             # 「＋ 话题」占位按当前步骤给例子（ideaTopicPlaceholder，综述大纲不写对照实验）
                             # （tests/task-cards.test.ts）
  step-flow.ts               # 步骤内协同流程线与步骤运行态推导纯逻辑：种子→before→agent→during→after→评审节点链，deriveStepStatus / stepStatusToRunStatus / resolvePendingConfirmStepTarget 供项目页（ProjectGroup / StepFlow）与聊天页原地文献清单共用
  step-next-actions.ts       # 步骤收尾「下一步建议」导航卡纯逻辑（.ccode/next-actions.json 解析、主线动作随状态切换、优先补全文匹配）
citation-style-choice.ts   # 流程线「更换引用样式」纯逻辑（StepFlow 唯一消费）：样式族闭集（编号方括号/编号上标/作者-年）与各形 ask 文案、按期刊重排指令（先读作者须知再对照 references.bib 里该刊近作，不一致停下来问不猜）、styleFamilyOf 按 csl 判定核对换的样式落没落、target-journal.md 读写与「沿用已定」唯一来源 parseTargetJournal、topJournals；旧任务名「填写引用样式」照认（isCitationStyleTask，step-node-actions 也用）。格式只在定稿步定，起草步固定编号制（tests/citation-style-choice.test.ts）
step-node-actions.ts       # 步骤节点行的动作选择纯逻辑（StepFlow 消费；从组件里 190 行 switch 抽出——「给不给入口」是行为不是版式，改错用户只看到按钮消失不报错，付费墙/EndNote 入口都这么坏过）：stepNodeAction 按节点 kind 走有序判据——去笔记夹、资料库同步刻意排在就绪门之前（未就绪按钮在但灰着占位，普通 after 事项未就绪干脆不出现，重排会抹掉这层语义）；stepNodeReady 就绪口径三处共用（给入口/压暗/说明文字），分叉会出现压暗行里躺着可点按钮；文献类交付（落点 papers/）统一引到「文献与数据」按来源高亮进料口；行内点选与域稿不交文件、AI 写好人来填的给「打开/交给 AI」（2026-10-24）（tests/step-node-actions.test.ts）
                             # （v3.97 起 after 档一律进主干，可选项带徽标但不抢当前节点；
                             #   「确定文献来源」= 选了非默认来源或这一步已开工（默认检索开工后不再钉住当前）；
                             #   demoReadPaperResource：「开读这一篇」仅示例课题精读步，普通模板只显示「开始」；
                             #   tests/step-flow.test.ts）
  skill-conflicts.ts         # 技能接口对账纯逻辑：产物冲突（skillOutputConflicts，outputs 两两相交）+
skill-install.ts           # 技能导入只读预检摘要、逐目标回执汇总与就地安装/单目标精确修复纯逻辑及 IPC 封装（R16）：planSkillInstall 分没启用 / 副本过期 / 库里没有三类，runSkillInstall 修复漂移副本时仅重写目标 Agent（不波及其他副本）；提供导入预检、目标形态探查与选择性修复客户端（tests/skill-install.test.ts）
  components/SkillImportAndTargetPanel.tsx # 技能导入前只读检视面板（说明、脚本清单、依赖状态、同名与自建冲突，0 脚本执行）与技能详情区逐目标形态校验/单副本选择性修复及逐目标回执卡片（R16 · V16A/V16B）
skill-diff.ts              # 内置技能「本机与新版对照」diff（SkillsPage 消费）：换行统一 LF 再比（Windows 本机副本常是 CRLF，不统一整份都算改了），复用 tool-activity 的 lineDiff，中间连续未改行折「⋯」、改动前后各留 2 行 ctx；无增删返回空不画（tests/skill-diff.test.ts）
                             # 跨步骤链路（skillChainWarnings：inputs 找供给/outputs 对账预期产物，
                             # 支持 * 通配与目录/文件互含，推断接口打标；多阶段技能按 stageOutputs 只比本阶段文件；tests/skill-conflicts.test.ts）
  schedule-tasks.ts          # 定时任务纯逻辑：周期白话/相对时间/按 projectRoot 过滤（tests/schedule-tasks.test.ts）；
                             # 2026-10-23：周期闭集与间隔/上限选项、slotLabel/nextRunLabel、跳过白话与悬停提示、补跑小标、
                             # 无新内容不通知（shouldNotifyRunDone）、补跑通知文案、待处理「定时任务」候选（scheduleInboxCandidates：
                             # 其他巡检待评审只认 noop===false 的新记录 + 自动暂停）、其他项目总览过滤；
                             # lastRunBrief / lastRunAction：任务行「上次 …」一句话与入口；
  schedule-skill.ts          # 定时巡检种类：文献雷达 + 分类「巡检」的技能；新建种子 prompt / 草稿路径
                             # （给了 scheduleRelPath 时种子请 AI 顺带写周期建议 JSON，2026-10-23）；
                             # defaultScheduleKind / scheduleExamples：按工作方式给新建默认种类与空态示例
                             # （value 用目录名不是 UUID；tests/schedule-skill.test.ts）
  fan-out.ts                 # 分几路纯逻辑：laneReuseKey（ws:<工作树>#lane-<k>）、lanePrompt（只做这几条、不碰共享文件与会写它的命令、做完写标记）、
                             # mergePrompt、fanOutSummary（开工弹层那一行）、FanOutPending / allLanesDone（终端页 20 秒一轮，到齐开收尾）、
                             # lanesToHeal（2026-11-10：没做完、没标签、从没起过运行的路补开一次，FanOutPending.laneRequests 存各路请求）（tests/fan-out.test.ts）
  terminal-queue.ts          # openTerminalInTurn：一次开几个标签时交一个、等终端页收下再交下一个（派活与分几路共用）
  split-draft.ts             # 项目默认连接读取 projectDefaultProfile（一次性读 store 过滤软停用，供项目助手派活复用）
  project-assistant.ts       # 项目助手前端纯逻辑（2026-11-04，docs/archive/design/design-project-assistant.md；提示词与快照 2026-11-24 起归后端 project_assistant.rs）：
                             # classifyQuestion 本地分流 howto / project / mixed / chat / general / request（previousTurnHint 接着上一轮）、wantsInspect / isReviewAsk / REVIEW_RE；
                             # 回答解析：parseAssistantAnswer（[[看这一步:N]] 等动作标记只认白名单、按钮文字前端生成、最多三个）、parseClarify（:::问）、parseWorkOrder / parseOrderPaths
                             # / workOrderMessage（派活单，RESEARCH_ORDER_RULES 科研通则唯一出处）、parseReworkOrder（:::补料，退回目标须在「从」之前）、parseRemember；
                             # assistantErrorText（没问成译白话）、splitAnswerLead、localReply、guardClaims（tests/project-assistant.test.ts）
  project-map.ts             # 项目地图残余：MapEntry 类型与 formatSize（地图正文 2026-11-24 起由后端 assistant_project_brief 拼）（tests/project-map.test.ts）
  run-blocker.ts             # 一件活「卡在哪」的唯一出处（2026-11-06）：runBlocker 把信任 / 等确认 / 菜单 / 等待屏 / 启动失败 / 登录 / 连接 / 十分钟没出字 / 目标说完一轮归成一个，按要紧程度取一，写手机能否直接点；blockerShortLabel 给一行条目用的短说法；终端页写进 terminalRunInputs.blocker（tests/run-blocker.test.ts）
  assistant-queue.ts         # 调度台「等你的事」纯逻辑（2026-11-06）：buildDeskItems（人工请求 / 对话里在问 / 等确认，looksLikeQuestion）、relayText（原话转达只加一行来源）、deskSummary（tests/assistant-queue.test.ts）
  assistant-desk.ts          # 调度台取数与转达（调 invoke）：loadDesk、replyDesk（人工请求写回作答再交给那一步；对话问题原话送进去）、focusConfirm、addProjectKnowledge（记规矩，桌面卡片与飞书共用）
  help-delivery.ts           # 人工回答投递发送链：领取持久快照、聊天发送成功才确认；失败/终端人工操作/确认失败不重发（tests/help-delivery.test.ts）
  assistant-ops.ts           # 项目助手动作分级唯一真源：auto / tap / desktop，opAllowed（手机只做前两档）、actionOp；rework（发补料单）= desktop（tests/im-route.test.ts）
  im-route.ts                # 总助手路由：帮助 / 项目 / 等我的 / 进展（status） / 切到 / 点名项目 / 回第 N 步与回：… / 默认项目 / 说不清给项目按钮 / 夜间免打扰时段判定 isImQuietHour；只认点名不猜（tests/im-route.test.ts）
  im-cards.ts                # 飞书卡片 JSON（全带 update_multi 供 PATCH 原地更新）：thinkingCard / askErrorCard、answerCard（追问选项、派出去、记进项目知识及已处理态）、deskCard（>4 选项分行、自定回答、写一句回它、顺手记进项目知识）、projectListCard、projectStatusCard、milestoneCard、replyPickCard、selfTestDoneCard、phoneText（tests/im-cards.test.ts）
  mobile-workbench.ts        # 手机工作台（2026-11-24）纯逻辑与 DTO：Cloudflare / Tailscale 状态标签与手机节点离线预警、Tailscale 命令预览、HTTPS 端口与自定义基址校验及配对倒计时格式化（tests/mobile-workbench.test.ts）
  mobile-workbench-bridge.ts # 手机工作台 ↔ 桌面事件桥（挂 ProjectAssistantHost）：监听 mobile-workbench-assistant-updated / help-updated 刷新桌面状态，接收 mobile-workbench-dispatch 经 assistant-ops phone 档校验与 assistant-dispatch-claim 原子领取后单次调用 dispatchWorkOrder 并回传 mobile_workbench_bridge_reply
  assistant-dispatch-claim.ts # 跨端（桌面 / 手机工作台 / 飞书 / 桌宠）派活单「先原子领取、后单次执行、异常留待核对」统一协调器（R32 / V32A / V32B）：调用 assistant_claim_dispatch 与 assistant_resolve_dispatch_claim 防并发双发，回执丢失/写回失败/超时/重启均锁定 pending_verify 不自动重发
  guest-share.ts             # 只读围观链接前端纯逻辑（2026-12-07，R37 扩展固定版本/范围预览与五态批注标签）：有效期选项、剩余时长格式化与导师批注转 AI 修改指令（tests/guest-share.test.ts）
  outbound-boundaries.ts     # 四类对外边界矩阵（离线交付/导师只读评阅/个人手机/维护方精简诊断）、精简诊断强脱敏与取消零外发守卫、导师批注勾选带回主对话草稿纯逻辑（R37，tests/guest-share.test.ts、tests/diagnostics.test.ts）
  im-bridge.ts               # 飞书通道前端桥（调 invoke）：听 feishu-message / feishu-card-action 并回执 feishu_ack_inbound，支持左滑引用回复（parentId）与免前缀待回目标，思考占位卡流式更新后原地换成回答卡，按钮点击后 feishu_update_card 原地置已完成；主动推送 pushNewHelp / pushNewGrants / pushStuck / pushMilestones / imPushEcho（夜间免打扰与桌宠勿扰联动），唤醒重连 reconnectImIfNeeded
  assistant-echo.ts          # 派活回音纯逻辑（2026-11-05）：echoText（做完 / 失败 / 停了各一句、带去处标记，已验收不说）、echoInboxItems（没看过的进收件箱「项目助手」asst:）、本机已看记录 ccode.assistantEchoSeen（tests/assistant-echo.test.ts）
  assistant-echo-watch.ts    # 派活回音巡视（调 invoke）：pollAssistantEchoes 每分钟 assistant_open_dispatches → dispatchStatus.phase → assistant_echo，刷新 store.assistantEchoes、到新回音 bumpAssistantEchoTick；seeAssistantEchoes 打开项目助手即算看过
  work-order-pack.ts         # 接活三期：workOrderToStep / builtinTaskStep（派活单、内置科研任务 → 一步步骤合同）、artifactPaths（交付物认路径）、suggestPackParams（时间范围 / 日期 / 时长 / 这次的文件预填成参数）、workOrderScheduleIntent（做成定时任务的描述）（tests/work-order-pack.test.ts）
  builtin-tasks.ts           # 内置科研任务（2026-11-05；11-08 加审改已有稿件，引文域只体检；11-24 加审稿意见回复与换刊适配与投稿材料）：组会汇报 / 进展周报 / 实验规划 / 审改已有稿件 / 审稿意见回复 / 换刊适配与投稿材料的做法数据；不是流程模板、不进 pipeline-presets。findBuiltinTask、builtinTaskMethod（派活单附上的做法）、builtinTaskGoalText（新建目标当模板）（tests/builtin-tasks.test.ts）
  project-assistant-run.ts   # 项目助手前端薄封装（2026-11-24 重构，删除原 project-snapshot.ts 与 17 路拼装）：gatherBriefInput 单次调 Rust 唯一真源 assistant_project_brief 再叠加实时终端状态（working/confirm）；
                             # assistantConnection（assistant 槽 > 项目默认 > AI 功能连接）、readonlyInspectFallback（不可只读连接时的临时借用）、planAsk（等待文案）；
                             # askProjectAssistant 直连 Rust project_assistant_chat（第一档 Claude Code / Codex / Kimi Code ACP 持久只读 Agent + MCP 工具与结构化 proposals；第二档直连 Rust 真源上下文回落）
  assistant-actions.ts       # 项目助手回答按钮与全局唤起执行（看第 N 步→projectFocusReq 跳项目页对应负责人/步骤、拆目标→项目任务页、去评审、确认后留话、商量、报告…）；resolveCurrentAssistantTarget / toggleProjectAssistant 按当前对话目录与团项目表定位（自动跳过纯对话文件夹，不再误跳专家团页）；常驻侧栏时跳转不关面板
  assistant-brief.ts         # 项目助手「现在的情况」卡与按状态换的常用问题（2026-11-08，纯逻辑；setReviewingStep 评审页开着哪一步）：briefLines（出错 / 等确认 / 待评审 / 核验待判断 / 目标待验收与上次打开以来的保存、完成）、quickAsks（出错→为什么、待评审→先帮你过一遍、没流程→想做什么）、reviewPrereadFocus（评审前只读看一遍的重点，评审页同用）、knowledgeDraftFocus（项目知识还是空的时提议从项目文件起草，最多五条 :::记下，人逐条点）、summaryDue / summaryFocus（聊满 10 轮提议整理定下的事，点了才调 AI）；取数在 project-assistant-run gatherBriefInput，不调 AI（tests/assistant-brief.test.ts）
  file-window-open.ts        # 独立文件查看窗口（file-viewer）的通用零 store 入口：openFileInWindow / popOutFileToWindow（自动经 file-draft-handoff 交接未保存改动），供对话页右栏、文件树右键菜单、项目文件页签、步骤评审与项目文件栏统一复用
  project-file-open.ts       # 项目页打开文件的唯一入口 showProjectFile（2026-11-11）与独立窗口入口 openProjectFileInWindow（2026-11-14，内部调 file-window-open.ts）：本步文件、步骤卡、收尾包、文献雷达、资料列表与版本入口都调它；独立文件窗口开着时 showProjectFile 直接同步过去不再弹主窗侧栏；换文件或切换版本模式有没保存的改动先问；轻模块，调用方不必拉进预览组件
  project-file-pane.ts       # 文件栏纯逻辑：宽度 360–960、dockedFilePaneWidth（主区留 520 即可按剩余宽度收窄并排停靠，保笔记本屏幕常驻不关）、dockOccupant（与项目助手轮流谁在前）、neighborFile（↑↓）、filePaneShouldClose（只在项目页换项目时收、脏不收）；versions 请求只切展示模式不改现稿（tests/project-file-pane.test.ts）
  assistant-dock.ts          # 项目助手常驻侧栏纯逻辑（2026-11-05；12-04 补 resolveAssistantTarget）：clampAssistantWidth（340–640）、canDockAssistant（主区留 720）、assistantWhere（此刻在看哪）、resolveAssistantTarget / LAST_ASSISTANT_PROJECT_KEY（按当前对话 cwd / 项目页 / 历史记录解析团项目并过滤纯对话文件夹）、assistantProjectDisplayName、assistantDayLabel / sameLocalDay（问答记录按天分隔）（tests/assistant-dock.test.ts）
  session-tail.ts            # 某一步最近那段对话里 AI 最后说的话（find_session + get_session_conversation_page 最后一页），aiReportsFailure 标出错；30 秒缓存
  assistant-main-bridge.ts   # 项目助手与主对话贯通桥接纯逻辑（R26）：收敛动作注册表与退役工具拦截（delegate / run_own / consult_create）、昨日/最近进度本地事实快照与原任务返回定位、请原人继续优先复用存活运行（结合 R32 operationId 跨端单次认领）及同名收件人歧义/权限不足/离线/状态未知五类边界可执行下一步指引（tests/project-assistant.test.ts）
  assistant-dispatch.ts      # 另有 stepWorkspace / liveRunIn / liveRunsIn、DispatchResult / DispatchRecord、dispatchStatus（派出去的活现在怎样）； 派活单执行（调 invoke）：第 N 步 → AI 开着就 mail_send 留话（同工作副本多活跃运行防串人拦截）、没开着就 buildWorkspaceTerminalRequest 接回带单自动开跑；
                             # 新目标 → task_create + prepareGoalRun + openTerminalInTurn（项目默认 Agent、隔离副本）；全走已有入口；
                             # 编程项目的新目标 = 开工单（mode branch）：coding_create_worktree 从基准开分支 + coding_upsert_lane 车道名 + openCodingLane 首句发单子；进展走 codingDispatchStatus；
                             # v2：依据材料作 inputPaths、技能只留已装的、resolveBasedOn 取内置科研任务 / 我的任务的做法，科研项目附科研通则
  desk-pet.ts                # 桌宠报信纯逻辑：等你的事 / 现在的情况 → 桌宠条目（键、能点什么、去看看去哪）、新来的比对、冒哪一句、反应与样子先后；
                             # 第二期：petSpeaksInstead（桌宠开着时等确认 / 人工请求不另弹系统通知，勿扰键主窗口与小窗共用）、defaultAskProject、deskOnlyNotes（tests/desk-pet.test.ts）
  desk-pet-host.ts           # 桌宠的主窗口一侧（ProjectAssistantHost 挂）：每 20 秒跨项目（最多 8 个）拼清单发给小窗，按「等你的事」原路办小窗点的事，收 desk-pet:open 跳过去；问小桌（desk-pet:ask）交给那个项目的项目助手，边想边回 ask-progress，答完 ask-done
  buddy-sprite.ts            # 项目助手与桌宠形象纯数据：BuddyStyle（cat / bot / monolith，默认 cat）、13×10 桌角黑猫与 11×11 像素小桌机 10 态逐帧矩阵（含 typing 交替拍键，左走由右走镜像生成）与帧时序/安静档停帧规则（tests/buddy-sprite.test.ts）
  composer-pet.ts            # 输入框栖息宠物纯交互状态：黑猫/小桌机切换、五件桌角微道具与深夜暖灯陪读、递物吸附判定与五件互动结算、连点计数、任务结束情绪判定、2–3 分钟自主动作与连敲火星检测、水平拖拽钳位与姿势优先级仲裁（tests/composer-pet.test.ts）
  composer-pet-desk.ts       # 输入框宠物的摆放记忆（选的摆件 / 装备 / 位置）：localStorage 存盘 + useSyncExternalStore 快照，几个输入框共用一份；认不出的内容回默认（tests/composer-pet-desk.test.ts）
  new-chat-overview.ts       # 新对话居中科研概览卡纯逻辑：时间窗截断、6 格 KPI 与非 internal 模型排行汇总、26 周紧凑热力图与学术/名著用量换算（tests/new-chat-overview.test.ts）
  buddy-time.ts              # 小桌跟着时间换样子：buddyDayPart（早上 6–11 / 白天 / 傍晚 18–22 / 夜深 22–6）、buddyMood（大图姿势、头像姿势、桌上道具、开场白）（tests/buddy-time.test.ts）
  run-failure.ts             # 运行出错白话：runFailureReason（退出码白话 + 关闭原因）、latestRunFailure（某目录最近一次运行出错才算；「应用上次异常退出」不算这一步的）（tests/run-failure.test.ts）
  mesa-errors.ts             # Mesa 出错记录纯逻辑：shouldRecordFailure（终端收发 / 插件 / 取消不记）、isRoutineFailure（探文件的「没找到」，配上红色提示才记，后端同口径）、attributeProject（参数里的路径落在项目根或其工作副本）（tests/mesa-errors.test.ts）
  mesa-error-capture.ts      # Mesa 出错记录的安装（main-app.tsx 启动时一次）：tauri-core-shim 的失败钩子按项目记 mesa_error_record，3 秒内的红色提示补到同一条；归不到项目的不记；同一处 10 分钟内只送一次
  tauri-core-shim.ts         # `@tauri-apps/api/core` 的薄包装（vite.config.ts 精确别名指到这里）：invoke 失败先通知出错记录再原样抛出，其余导出原样转出；rawInvoke 不经钩子。
  safe-listen.ts             # React useEffect 安全的 Tauri 事件监听包装（safeListen）：解决组件在 listen() Promise 返回前卸载/切依赖导致的永久监听泄露（tests/safe-listen.test.ts）
                             # Tauri 注入的 __TAURI_INTERNALS__.invoke 不可改写，只能在导入层包；node / esbuild 测试不走别名
  pack-add.ts                # 我的任务加进项目的唯一出处 addPackToProject（编辑器 / 模板库 / 新项目选择层 / 草稿试跑共用）：packStepsForProject
                             # （与 task_packs.rs steps_for_project 同口径）+ adaptPack（按项目研究工具设置 withResearchTools，项目设定套工具行）（tests/pack-add.test.ts）
  peek.ts                    # 看一眼前端纯逻辑：openPeerCount（开工时数同项目开着的其他工作）、peekContextLine（项目说明里那一句）、peekSectionLines（有才带任务书「同项目的其他工作」一节，
                             # 按平台写 "$MESA_PEEK_TOOL" / & $env:MESA_PEEK_TOOL，Windows 另附 Git Bash 写法）（tests/peek.test.ts）
  help-requests.ts           # 人工请求纯逻辑：要人管的条目（没答 / 答了未送）、收件箱一行、忽略签名、helpConsultSeed（这一问带进研讨的问题与材料）、
                             # （任务书「项目知识」改由后端 project_memory_for_ai 给，2026-11-08）（tests/help-requests.test.ts）
  task-pack-author.ts        # 跟 AI 写的种子提示词 buildPackAuthorPrompt（包格式与闭集的唯一真源）、检查结果 splitIssues / issueLine / buildPackFixPrompt
                             # （tests/task-pack-author.test.ts）
  pack-builtin.ts            # 任务包第四期：内置另存为我的版本 basedOnFor、builtinKey、builtinUpdate（当时的内置 vs 现在的内置，标我改没改过；三份步骤须先经后端归一）、
                             # mergeBuiltinUpdate（按勾选换新版 / 插入新加的 / 拿掉去掉的）、rebased（tests/pack-builtin.test.ts）
  task-packs.ts              # 2026-11-04 参数类型：PARAM_KIND_LABEL、paramValueProblem（与 projects.rs param_value_problem 同口径），不合规的当没填；
                             #   goalTextFromPack / packSkillNames（新建目标用我的任务当模板）、packMcpNote（推荐的 MCP 那一句）
                             # 第四期：importedScriptsNote（导入的包首次加进项目前再问一次的话）
  method-pack-extract.ts     # 沉淀与分享个人工作方法纯逻辑（R35 / V35A / V35B）：按复用意图推荐最轻保存形式（recommendMethodSaveTarget）、从已完成记录自动抽取路径/阈值占位参数并剥离旧项目资源/个人登录连接 ID/本机路径与历史回答（extractReusableMethodFromRecord）、导出/导入/跨项目执行前四类风险预检（auditMethodPackPreflight：私人路径、可执行脚本、缺失参数、新增权限）及跨项目重填参数实例化守卫（applyMethodPackToTargetProject）（tests/task-packs.test.ts）
                             # 第三期：packCheckFile / checkCommand / checkSectionLines（任务书「本步核验」）、triggerSummary / triggerDefaultOn；
                             # 任务包前端纯逻辑：applyStepParams（拼任务书 / 显示时 {param:键} 换取值，未填写明缺哪项）、parameterize（另存时把值改成参数，长的先换，
                             # machine: 验收行不动）、nextParamKey；替换范围与 task_packs.rs step_texts 一致（tests/task-packs.test.ts）
  inbox.ts                   # 收件箱分类胶囊纯逻辑（net: = 线路，route-watch 现算合并）：key 前缀→类别、分组、help dismiss 签名、人工请求通知 edge-trigger（tests/inbox.test.ts）；
  inbox-aggregate.ts         # 全局「待处理」收件箱纯聚合逻辑（冲突/待确认/外部活跃会话/文献雷达/定时任务/待评审/待核验/人工请求/技能适配/配置故障/缺失 Git，含同一轮定时运行跨雷达/产物/工作树与主对话回执单待办去重，R28 / V28A），供 useAppInbox 与 ProjectOverviewPane 消费（tests/inbox-aggregate.test.ts）
  log-tail-excerpt.ts        # 超长输出首尾保留折叠（foldLogKeepHeadAndTail）、失败命令重试草稿独立尾部错误预算（buildRetryDraftWithTailErrorBudget）、末行连接/鉴权故障回修跳转识别（detectConnectionFailureRecoveryAction）与诊断样本敏感字段递归清洗（sanitizeDiagnosticSamplePayload，R28 / V28A、V28B，关闭 M17；tests/inbox-aggregate.test.ts）
  components/useAppInbox.ts  # App 级零 DOM 全局待处理订阅 Hook：经单次 Rust 命令 `app_inbox_snapshot` 与事件驱动维护 store.inboxItems/helpPending 与隐藏窗人工请求通知，彻底替代开机强制隐藏挂载 WorkspacesPage
                             #   sched: = 「定时任务」类（其他巡检待评审 / 自动暂停，不进一键已读；2026-10-23）；
                             #   phone: 类别（从手机添加还没处理的）与 update: 一样由 store.ts visibleInboxItems 现算合并
  app-update.ts              # 应用自更新展示纯逻辑：收件箱字段/合并、检查失败文案、http(s) 代理、下载 → 安装 → 重启分段文案、上次检查时刻
  app-update-install.ts      # 「下载并安装」hook（设置→更新、帮助菜单更新弹窗、左下角 Mesa 入口与隐藏侧栏顶栏共用，R38 补下载后安装前二次重检与稍后提醒）：先查后台任务要人点头、进度累计（每 100ms 刷一次）并报所在段；download 完成后再次重查托管长作业、活动运行、待发队列与未存编辑器（长作业自动延后安装，其余支持「稍后提醒」），确认后才存回放 + prepare_app_exit + install + relaunch；模块级闸防双下载
  offline-handoff-update-guard.ts # 断网本地阅读与草稿批注恢复、升级下载后安装前二次重检与稍后提醒、外部客户端深链两阶段接手结案及五类异常留在原任务（零自动换号零重复执行）纯逻辑（R38，tests/app-update.test.ts、tests/client-open.test.ts）
  diagnostics.ts             # 前端诊断：WebGL 探针/软件渲染判定、monaco 取消拒绝识别、诊断包前端采集；应用日志展示纯逻辑（UTC→本机时间、错误/警告短标、计数、复制文本）（tests/diagnostics.test.ts）
                             # （tests/app-update.test.ts）；真正 check()/安装在 store.ts
  chat-step-drag.ts          # 对话菜单移出步骤与接力会话归属更新（tests/chat-step-drag.test.ts）
  chat-relay.ts              # 聊天里换一家接着做（docs/archive/design/design-chat-relay.md）：接力抬头拆分（splitRelayPrompt / userSaid，与 relay_brief.rs 共读 tests/fixtures/relay-prompts.json）、
                             #   换配置层接力组两层（relayAgentRows 一家一行 → relayModeRows 用过的那家「接回 / 新开」）、输入框上那条 notice 文案
  chat-handoff.ts            # 聊天⇄终端交接：卡住时的一句话 CHAT_NO_SESSION_TEXT、斜杠会不会打开选择器、
                             # 聊天头状态 chatHeaderStatus（未开始不写「等待会话文件」，tests/chat-handoff.test.ts）；
                             # 本地乐观消息放回解析结果的位置 placePendingUsers（排队中的接末尾，其余插在发送后的第一条新回复前）；
                             # 轮询读回内容没变时沿用原数组 keepSameMessages（对话区不必重画）；一轮停下后留预览多久 settleHoldMs（这一轮还没正文落盘留到追上、20 秒封顶，否则 4 秒）；
                             # messageKey / chatMessageKey 有来源 id 用 id；HOOKS_AGENTS 键是 agent id（2026-10-20 改正 claude-code）
  chat-status.ts             # 生成中那一行「这一轮在做什么」（2026-10-21，2026-11-15 升级，规则见 design-system「生成中那一行」）：旁路 activity / thinking
                             # > 会话里还没回结果的调用（已有那一行时 M▁ 直接领衔该行，状态栏不重复）/ 计划进行中一项（activeForm）/ 刚落盘的思考
                             # > CLI 自己报的现状 statusLine（程序状态旁路，只等于「在等 / 在想」的不用）> 「思考中」（一发出就写）；
                             # settleStatus 状态字最短停留 800ms、statusCaretMotion / activityCaretMotion 五态光标编舞、chatStatusParts 结构化语义片段；
  native-ask.ts              # 原生模式的提问表单（各家题目由后端 chat_channel/ask.rs 统一成同一结构；2026-11-26，tests/native-ask.test.ts）：AskUserQuestion 题目结构 → 终端模式同一种 ClaudeAsk 表单，表单操作 → 已选 / 最终答案（单题单选选了就交，多题多选到确认页交）
  chat-fidelity.ts           # 聊天层对十家能做到哪一步（2026-10-22，tests/chat-fidelity.test.ts，docs/archive/design/design-chat-fidelity.md）：CHAT_FIDELITY 分档
                             # 单一出处、parseVersion / verifiedVersion（本平台基线优先）/ versionTrust（比核对过的新 = newer）/
                             # baselineKey（OpenCode 2.x 比 opencode2 那份基线）；nativeModeAvailable = 能开「原生模式」的家（全十家均已接入：7 家 ACP + Claude API/网关双向 stream-json + Codex/OpenCode 无头服务；Claude 官方订阅与 agy 第三方网关回落兼容模式，
                             # docs/archive/design/design-chat-native-mode.md）
  cli-verified.ts            # 已核对 CLI 版本：构建时 import.meta.glob 读金丝雀基线的 version（测试里兜成空表），与后端 cli_verified_advanced 联网前移的取较新；useCliNewer 给降级用
vite-env.d.ts              # Vite client 类型引用一行：import.meta.glob（cli-verified.ts 构建期读金丝雀基线用）与 import.meta.env 的 TS 类型来源
__conv-harness.tsx         # 本地截图 harness（非产品代码，.gitignore 钉死不进仓）：内嵌一段真会话 JSON 按 ?s= 参数切十片挂 ConversationView，供开发用 Vite 17575＋headless Chrome 截对话组件（memory「组件截图 harness」流程）；验完即删，tsc 会扫到它、别提交
  text-reveal.ts             # 聊天实时预览匀速显示（2026-10-22，tests/text-reveal.test.ts）：revealStep 按积压放字、shownAfterRetarget
                             # 「接着长才匀速、换了一段整段」、safeCut 不切开字形、useRevealedText（rAF + 兜底节拍）；ChatSurface 消费
                             # thinkingHeadline 取 `**小标题**` 或第一句（tests/chat-status.test.ts）；ChatSurface 消费
  chat-channel.ts            # 结构化旁路快照的前端纯逻辑：回合状态 → 注意力、会话跟随（lock / switch / hint）、实时文字、
                             # 审批卡标题 / 预览（命令 / 差异）/ 可回复的按钮、hooks 审批「屏上回到输入框 = 已答」（hooksApprovalAnswered）
                             # （tests/chat-channel.test.ts）；TerminalView 的 applyChannel 消费
  session-options.ts         # CLI 会话选项 → 界面写法：认识的写中文，不认识的照原文，只有开关两档的画开关
  slash-commands.ts          # 聊天斜杠命令保守常用集（未全量调研的 agent 只给 /help；tests/slash-commands.test.ts）
  ime-guard.ts               # 输入法组词期间 Enter / Esc 守卫与 createImeLock 跨帧锁（WKWebView 确认或取消候选时 isComposing 已假；tests/ime-guard.test.ts）
  notify.ts                  # 长任务 OS 通知：「待确认」跃迁 + 未聚焦 + 30s 去抖；「一轮做完」按 turnDoneNotify（默认不发，2026-12-24），两种各算各的间隔（notifyKind）；
                             #   注意：通知插件桌面端无动作按钮/正文点击回调（App.tsx registerActionTypes/onAction 仅移动端生效，
                             #   2026-09-15 核对插件源码）——桌面点通知只激活窗口，「待确认」跳转由 App.tsx 窗口获焦时的
                             #   右下角提醒条补位（点「去处理」直达终端标签，按待确认集合去重）
  mesa-git-exemptions.json   # Mesa 不进 git 的过程文件与台账路径单一真源（workspaceTransient/ledgerAnyState/ledgerUntrackedOnly/gitExcludeLines），前后端共用（Rust include_str!、前端直接 import）；新过程文件统一放 .ccode/local/
  git-status-groups.ts       # 改动列表状态分组/白话双层纯逻辑（含冲突 unmerged 组）；isWorkspaceTransientPath/commitWorthyFiles/userDirtyFiles（全部读自 mesa-git-exemptions.json）/
path-utils.ts              # 前端路径方言层（AGENTS「路径比较」条的前端口径，与后端 paths.rs path_key/path_within 同规则）：normSep/stripVerbatim（存量库里仍有 \\?\ verbatim 记录，显示与比较前都要过一道）/pathKey（Windows 折叠大小写，只用于比较不回写）/samePath/pathWithin（段边界含根自身）、normalizeStatusKeys＋hasChangedInside（git 装饰表键归一与文件夹变更点）、parentDir（Windows 盘符根保留）、abbrevHome（~ 折叠显示）、revealFolderLabel 平台叫法；isWindows/isMac 显式传参禁模块内读平台（跨页广泛消费；tests/path-utils.test.ts）
                             #   userWorkDirtyFiles（再剔 Mesa 自有档案 .ccode/·.gitignore，项目页提醒与开工弹层用）
                             #   userDirtyFiles 与后端 is_untracked_ledger_file 共读 tests/fixtures/ledger-exemptions.json（两边不一致 = 评审顶上与提交面板说法打架）
  file-icons.ts              # 文件类型图标纯逻辑：扩展名 → 图形种类（FileGlyph）+ 固定识别色（另按整名认点开头配置文件、按 .bak 段认备份副本）；
agent-colors.ts            # agent 识别色唯一在用色相表 AGENT_BRAND（固定 hex 不随主题变，同 file-icons「固定识别色」先例）：对话页列表行胶囊（agentBrandBadgeStyle＝色字+同色 10% 淡底、无描边）与统计页进度条/圆点、项目任务/Agents 视图、模型菜单、会话导入弹层共用；未知 agent 按 id 哈希取 HSL 兜底（确定性、不撞令牌池）。v3.92 调色口径：低饱和中明度雾面、十家 hue 拉开；v3.94 起旧令牌色表 AGENT_COLORS 已随「进度条改绑品牌色」拍板删除——新增 agent 在这里加一行，别撞色
                             # 未收录返回 null，画通用文件图标，不留空槽；图形到 Lucide 的映射与渲染在 components/FileTypeMark.tsx；
                             # isPreviewableImagePath（png/jpg/gif/webp/svg，tests/file-icons.test.ts）
  project-files.ts           # 文件页纯逻辑：预览形态分流 / 类型筛选（recent 是视图不参与类型收窄）/
                             # folderCountLabel（文件夹行数量）/ rangeSelect（Shift 连选）/ batchAskPrompt（多选问 AI 开场白）/
                             # 展开链 ancestorDirsToReveal / 上下文件步进 / 沉浸阅读判据唯一落点 /
                             # inTypingContext（方向键只在非打字焦点接管，Monaco/输入框放行；tests/project-files.test.ts）
  doc-visual-check.ts        # 成品文档视觉自检纯逻辑（2026-12-02）：PDF / Word / PPT 可检判定、幻灯片专项识别、缺失依赖错因识别与预渲染页面图自检提示词构造（tests/doc-visual-check.test.ts）
  data-peek.ts               # 超大表格与实验数据只读探查纯逻辑（2026-12-02）：可探查扩展名判定、体积格式化、缺失依赖识别与结构化字段画像提示词构造（tests/data-peek.test.ts）
  sheet-preview.ts           # Excel 预览纯逻辑：列字母 / 单元格引用 / 截断文案 /
                             #   合并区 sheetCellHidden（tests/sheet-preview.test.ts）；
                             #   排序 compareSheetCells / sortedRowOrder、框选 normRange / rangeTsv（tests/sheet-sort.test.ts）
  editor-languages.ts        # monaco 语言注册（批次 E）：monaco-editor 0.56 ESM 不带 latex，
                             # 自带紧凑 Monarch 定义覆盖 .tex/.sty/.cls/.bib（tests/editor-languages.test.ts）
  workspace-visibility.ts    # 步骤工作区与流程外工作区可见性过滤纯逻辑（filterFocusedStepWorkspaces / filterOutsideFlowWorkspaces，
                             # 步骤工作区归当前步骤卡下方、不塞进流程之外；tests/workspace-visibility.test.ts）
  git-commit-message.ts      # 空提交信息的本地默认信息生成
  diff-intraline.ts          # 改动面板（GitPanel）diff 纯逻辑：块头白话「第 N 行 · 上下文」、每行行号（加行与上下文取新行号、删行取旧行号）、成对删加行的行内高亮区间（去同头同尾，整句重写不标）；评审页 diff 解析在 diff-view.ts
  main.tsx                   # 主窗口入口（index.html）：只懒加载 main-app.tsx 再调 boot()，不得静态 import 任何模块——否则与文件查看 / 桌宠窗口
                             #   共用的模块会被打进入口块，那边一引就执行入口顶层、渲染整个 Mesa（entryGuardPlugin 守着「入口不得引到另一个入口」）
  main-app.tsx               # 主窗口启动 boot()：平台标记、Windows WebView2 收口、出错记录、渲染 App；顶层只做声明不执行动作
  main-history-save.ts       # 科研步骤卡一键「存进历史」：冲突拦截 / 白话说明 / 路径（tests/main-history-save.test.ts）
  text-fences.ts             # 纯文本消息（用户气泡）的围栏代码拆分 splitFenced：只认行首的 ``` / ~~~，行中间的三个反引号是行内写法不开围栏（旧实现按任意位置切会吞掉后面整段）；未收尾按代码到结尾（tests/text-fences.test.ts）
  chat-image.ts              # 消息里的图片行（tests/chat-image.test.ts）：整行图片路径 imagePathFromLine、改图的「原图：」「标注图：」行
                             # labeledImageFromLine / attachmentLines（Claude Code 只把单独一行的路径升级成图片附件，带前缀不升级）、
                             # 要不要模型看图 composerImageKind（plain / marks / null，ChatModelMenu 据此出看不了图的提示）
  chat-image-gen.ts          # 聊天出图模式纯逻辑（tests/chat-image-gen.test.ts）：发出去那一行 imageGenDirective / splitImageGenDirective
                             #   （与 Rust sessions::strip_image_gen_directive 镜像；chat-relay.ts userSaid 剥掉它）、发前检查 imageGenIssue /
                             #   imageGenBlocks、calledSince（这一轮调过出图工具没有）、captionsByPath（图 → 模型，键 pathKey）、
                             #   producerOf（这张图是哪次调用出的）、inflightCalls / finishedDurations / waitedText（出图进度）；对比时那一行点名几个模型（「A、B 各出一版对比」）
                             #   schematicSourceOf：figures/<图名>/<图名>.png 认作示意图，接着改时 attachmentLines 加「图纸：」「可编辑文件：」两行
  chat-outline.ts            # 长对话左缘「圆点 + 页胶囊」刻度轨与问答书签纯逻辑（tests/chat-outline.test.ts）：extractChatOutline（抽每轮用户提问与稳定 markKey、剥附件路径噪点、抽 AI 最终答复纯文本摘要与时间戳、过滤系统续聊句）/ findOutlineTurnIndex / splitOutlinePages（从最新一轮往回每 15 轮切页、零头并页）/ buildOutlineRailSegments（只有一页全展开；否则只展开当前页、其余每页一根胶囊且每侧封顶 4 根，页外标记独立为强调色圆点）/ computeOutlineRailHeight / computeSegmentCardTop / groupOutlineItemsByTime（按自然日归组）/ pickVisibleOutlineMessageIndex / formatOutlineTimestamp / formatOutlineShortTime / formatOutlineShortDate / outlineMarkScopeKey / readOutlineMarks / toggleOutlineMark / migrateOutlineMarks
  quota-resume.ts            # 普通对话撞限额/限流后手动一次性预约「重置后自动续发」纯逻辑（tests/quota-resume.test.ts）：planResetAtForAgent / parseResetTimestampFromError / extractLastUserPrompt / formatResumeCountdown
  nav-history.ts             # 全局前进/后退导航历史栈（createNavHistory / pushNavHistory / stepNavHistory / navHistoryShortcutDirection，支持 ⌘[/⌘] 或 Alt+←/→ 与鼠标侧键）+ 标签关闭在途活动防误关守卫（tabCloseBlockers / formatTabCloseWarning，覆盖原生回合、待审批、ACP 排队、子 Agent/后台命令、侧边对话思考与 PTY）（tests/nav-history.test.ts）
  overview-actions.ts        # 工作概览快捷动作纯逻辑（tests/overview-actions.test.ts）：pickPreferredEditor（记住上次外部编辑器）、validateBranchName / filterGitBranches（分支过滤与合法性校验）、validateRunScriptDraft（项目脚本表单校验）
  chat-aside.ts              # 聊天页「侧边提问 / 问它一句（不打断）」纯逻辑（tests/chat-aside.test.ts）：parseBtwInput（主框 `/btw` 与 `/btw 问题` 识别）、
                             #   多线程管理（createAsideThread / asideThreadTitleFromQuestion / removeAsideThread / summarizeAsidePane / clampAsidePaneWidth）、
                             #   上下文开关、按线程独立模型与来源锚点持久化转换（threadIncludesParentContext / buildAsideStorageKey / toPersistedAsideThreads / hydratePersistedAsideThreads / maxAsideThreadSeq）、
                             #   带来源与溯源抬头的交接文案拼装（formatAsideThreadForMain / formatAsideThreadForPromote / formatSelectionForAside）、
                             #   侧边独立模型选择（buildAsideModelGroups / resolveAsideModelOverride）、canAskAside、asideMethodHint、asideModeBadge 与兜底记录拼接 buildFallbackTranscript
  aside-fork-relay.ts        # 侧聊来源锚点与四项转正动作、原生分叉 vs「依据交接摘要新开」规划、接力预检及同目录单写者守卫纯逻辑（R21，tests/chat-aside.test.ts / tests/chat-aside-ui.test.ts）：
                             #   formatAsideSourceLabel、isAsideSourceStale、mergeAsideIntoMainDraft、buildAsideAnnotationPayload、buildAsideMemoryProposalInput、recordAsidePromotion / findAsidePromotionOrigin 升级溯源台账、checkSingleWriterGuard、describePermissionTransition、planForkExecution / extractHandoffBriefManifest / formatHandoffSummaryForkDraft 与 evaluateRelayPreflight
  chat-cards.ts              # 聊天层 ```mesa-card 围栏切分、10 类卡片 JSON 严格校验（fail-closed 回退原 Markdown；safeCardUrl 仅放行 http/https）与交互表单回传文案拼装 formatCardFormReply（tests/chat-cards.test.ts）
  visual-reply.ts            # 对话内嵌交互式 HTML/SVG 围栏识别与沙盒文档拼装（splitVisualBlocks / buildVisualSandboxDocument）、对比表智能数值排序/筛选/Markdown 导出与图表 CSV 导出（tests/visual-reply.test.ts）
  chat-reply.ts              # 聊天长回复按小标题分段（带级别；识别代码围栏；有 ## 时冒号行不当标题）、正文里像文件路径的段（fileRefPath /
                             # findFileRefs，真假由 existing_files 核实）与本机音频（mentionedAudioFiles → ChatMarkdown 播放条）、本机视频（mentionedVideoFiles → 视频卡）、本机图片（mentionedImageFiles → 正文下图片卡，兼容含空格绝对路径；extractToolResultImagePaths → MCP 工具结果直显截图卡，读不到不出卡）、
                             # 确认按钮是否给出（tests/chat-reply.test.ts）
  mid-turn-send.ts           # 生成中再发一句：各家 CLI 把这句插进这一轮还是排到轮后、「立即发送」按哪个键（Esc / 回车 / Ctrl+S），
                             # 原生 ACP 七家走 `mesa_queue`（Mesa 侧队列），排队气泡与占位字的写法；依据 matrix §14「生成中再发一句」逐家实测（tests/mid-turn-send.test.ts）
  acp-queue.ts               # 原生 ACP 七家与三家原生通道 Mesa 侧发送队列纯状态机（2026-11-30 / R20 扩展，tests/acp-queue.test.ts）：
                             # 入队、FIFO 出队判定（completed 自动续发 / cancelled·failed·切模式暂停 / sendingNowId 打断后立即发出 / 编辑队首暂缓）、会话归属持久化与重启/停止强制暂停、canDrainBoundAcpQueue 防跨会话补发、claimSingleAcpQueueDispatch 单次发送去重、失败插回队首及原地编辑 payload 拆分还原
  session-tree-queue.ts      # 会话树状态分级、reportSession 队列同步与关闭视图/停止执行/归档分离纯逻辑（R20，tests/acp-queue.test.ts / tests/idle-stop.test.ts / tests/rail-search.test.ts）：
                             # sameSessionLinkReport（纳入 acpQueue 即时刷新）、buildProtectedTabSet 空闲与退出回收共享队列保留保护、deriveSessionExecutionState（等确认/正在执行/待发/已停显式徽标）、planCloseViewOutcome / describeSessionArchiveImpact 与未落盘队列转存输入草稿
  live-turn.ts               # 原生活跃回合实时工具时间线纯逻辑（2026-11-30，tests/live-turn.test.ts）：
                             # 从当前回合已落盘消息提取 callId 去重，分组主会话与子 Agent 步骤并输出 leadRunningCallId 供全屏唯一 M▁ 主角协调，复用 lineDiff 与输出尾段截断
  turn-diff.ts               # 每轮改动摘要卡纯逻辑（2026-11-30，tests/turn-diff.test.ts）：
                             # 聚合已完成助手回合中 edit/write/delete 成功工具，合并同文件多处改动与行数统计
  inline-review.ts           # 文件改动与方案行内批注纯逻辑（2026-11-30，tests/turn-diff.test.ts）：
                             # Markdown 方案按标题/段落拆分与多条批注结构化格式化回传
  turn-checkpoints.ts        # 聊天回合工作区检查点纯逻辑与 DTO 类型（2026-11-30，tests/turn-checkpoints.test.ts）：
                             # 会话键推导、用户回合序号映射、分页兜底匹配、清单去重合并与回退动作/摘要文案；typedCheckpointAt 按时间把终端里发的快照对回提问
  use-turn-checkpoints.ts    # 一个标签的回合快照 Hook（2026-12-25 自 TerminalView 抽出）：聊天发送、启动首句与终端里直接发送三处拍摄、读清单
  terminal-submit.ts         # 从写进 PTY 的字节认「在终端里发出了一句」（2026-12-25，tests/terminal-submit.test.ts）：跟一行有没有字、括号粘贴、各家提交键、菜单挂着不算
  chat-cite.ts               # 聊天回复里的 [@key] 引用段（与 citation.rs extract_cite_keys 同口径）、胶囊字样 citeLabel、带五档证据深度与待核对原因的 citeTipText、cite_lookup 30 秒缓存
  evidence-provenance.ts     # 来源证据五档深度分级（仅题录 / 仅摘要 / 全文 / 已定位段落 / 人工已核实）、查看位置返回栈（EvidenceJumpReturnStack，影响卡查看来源后返回原位置用，V27A）、同名 PDF / 换版 / 页码越界缺页 / 仅摘要支撑具体数值的「待核对」判定及新材料零自动改写已交付稿件守卫（R27 / V27B；tests/chat-cite.test.ts）
  chat-inline-refs.ts        # 回复上屏后的就地加工：文件路径 → .md-file-link（existing_files 核实、15 秒缓存）、引用键 → .md-cite-item
  citation-evidence.ts       # 依据卡纯逻辑：点中的引用在源文件第几行、标题与位置怎么写、跳转上下文（tests/citation-evidence.test.ts）
  use-evidence-jump.ts       # 运行页里从稿件引用跳到 PDF 再返回的状态（TerminalPage 用）
                             # （先键名占位再换作者年份）、商量对话里的「开始」→ .md-step-start（linkStepStart，只在商量对话调）；只动 DOM，sanitize 之后做（tests/chat-inline-refs.test.ts）
  code-highlight.ts          # 代码块语法高亮：highlight.js 核心 + 二十几种语言按需 import，只认围栏写明的语言；颜色在 App.css .hljs-*
  paste-guard.ts             # 终端粘贴防线：剪收尾回车、shell 多行先确认、备用屏原样（tests/paste-guard.test.ts）
  terminal-links.ts          # 终端行绝对/相对路径与行列号（`:行:列`、句尾标点不吞、lookbehind 起点
                             # 让行首边界字符后的路径也命中；相对候选点击时经 terminal_link_target 终审）
                             # ＋ hitCellRange 把字符下标换算成单元格列号（逐格自算，宽字符不错位）（tests/terminal-links.test.ts）
  terminal-notify.ts         # OSC 9 / 777 通知标题（777 三段式取标题）与 OSC 9;4 进度解析
                             # （parseOsc9Progress → 标签条徽章），从画面文字里抽走（tests/terminal-notify.test.ts）
  system-notification.ts     # 系统通知唯一出口：权限申请（macOS 首次弹窗、被拒静默）+ 一律带平台提示音；
  system-permissions.ts      # 系统隐私/通知权限引导目录、状态徽标与错误归类纯逻辑（tests/system-permissions.test.ts）：覆盖麦克风、语音识别、录屏、辅助功能、自动化与通知
                             # 等确认 / 雷达完成 / 人工请求 / 手机投递四类都从这里走，别处禁直接 sendNotification
  notification-sound.ts      # 平台 → 通知声音名纯函数（Mac Hero / Windows Default / Linux XDG）：三家桌面后端
                             # 不指定就静音、名字认不得也静音（tests/notification-sound.test.ts 锁名单与「src/ 无旁路」）
  terminal-replay.ts         # 重启回放取缓冲尾部纯文本（tests/terminal-replay.test.ts）
exit-code.ts               # pty-exit-<id> 退出码白话（TerminalPage 唯一消费）：0/126/127 与 128+信号惯例（130=Ctrl-C、137=SIGKILL…）→ label/short/tone；-1 是后端「原因未知」哨兵（pty_kill/回收/wait 超时都发它），文案中性不染红、code 给 null 不显示假数字；回落 shell 提示的括号子句 exitCodeClause 只在非正常退出给（tests/exit-code.test.ts）
  terminal-protocols.ts      # 内嵌终端协议：Kitty 键盘查询识别与剥离（应答由后端 term_query.rs 写回；只宣布 flags 5；无修饰功能键保持传统
                             # 序列、只改写 Esc；带修饰方向键走 CSI 1;mod 字母形）、弹栈认层数、
                             # XTVERSION 两问法统一 DCS 应答、XTGETTCAP 答 Ms、OSC 52 限长写剪贴板、
                             # Kitty 贴图按文件头认 MIME 且支持 m=1 分块、通知/贴图/剪贴板共用
                             断帧 pending 管线（tests/terminal-protocols.test.ts）
  clipboard-image.ts         # 图片落盘的唯一前端入口 saveClipboardImage：终端 / 聊天输入框 / 文件预览 / 沉浸阅读截图四处共用，
                             # 字节作请求体原样走 IPC、扩展名放请求头（禁回 JSON 数字数组，5MB 截图要编出 18.7MB JSON）
  terminal-input.ts          # 终端输入侧纯逻辑：shell 路径转义 escapeShellPath、拖入多路径拼接 joinDroppedPaths、
                             # dropHitsRect、Kimi CSI-u 序列、
                             # Shift+标点补发（229 只补 ASCII 标点，中文上屏不补，避免一字两遍）、
                             # Shift+Enter 换行改写 ptyShiftEnterRewrite（Claude/Grok/CodeBuddy ESC+CR，Codex/Cursor CSI-u）、
                             # ⌘←/⌘→/⌘⌫ 照 iTerm 改写成 Ctrl+A/E/U 的 macLineEditKey、
                             # 剪贴板图片条目判定/MIME→扩展名/粘贴反馈文案（tests/terminal-input.test.ts）
  terminal-welcome.ts        # 终端未启动空态：isTerminalIdle / 目录短名 welcomeCwdShown / 标签名 idleTabTitle / 输入框目录芯片 cwdChipLabel
terminal-cwd.ts            # 目录读取错误统一人话（FileTree / TerminalPage 消费）：ENOENT 等归「目录不存在或已移动：路径」，其余剥「读取目录失败：」前缀给「目录不可用：…」——底层错误串不直接暴露在界面，可恢复的（建目录/挪回来）不吓人
                             # （tests/terminal-welcome.test.ts）
  terminal-wheel-scroll.ts    # 触控板/滚轮合帧：capture 阶段截住 wheel，同帧多枚合成一枚再派回深层 target
                             # （滚动卡顿修复 2026-09-21，拍板记录 architecture.md §10；tests/terminal-wheel-scroll.test.ts）
  terminal-row-reuse.ts       # DOM 渲染器滚动按行挪位：视口平移不到一屏且行文字未变时挪已有节点、只重画新进行
                             # （滚轮卡顿修复 2026-09-22，WebGL 无逐行 DOM 自动空操作；tests/terminal-row-reuse.test.ts）
  launch-menu.ts              # 启动栏下拉菜单视口定位 placeDownMenu：只从锚点下沿向下长，空间不够缩短高度
                             # （tests/launch-menu.test.ts）
  tab-working.ts             # 终端标签「生成中」虚线圆：PTY 出字才转；启动注入等回复期间 TUI 开屏不熄灭；会话已落完助手正文；PTY 仍出字时 Codex 中途 done 不得停转圈
                             # 立刻停，sticky working 不得续命；armed 回合不因 PTY 2s 静默熄灭（推理思考间隙≠回合结束，
                             # armed 只由会话层收尾/确认/退出清，未 armed 的 working 仍 2s 静默熄灭兜底——2026-09-15 修正
                             # 「终端还在出字、标签与聊天层却无运行态」）；完全静默 120s 硬上限熄灭转圈但保留 armed（PTY
                             # 再出字即复亮，2026-09-19：思考/执行期间 TUI 动画仍在出字，完全无声=回合已结束或链路冻结）；
                             # 收尾判定被 ptyLive（8s 窗）推迟时 scheduleSettleRetry 保证 PTY_LIVE_MS+1s 后强制重判一次
                             # ——否则会话文件再无新写入时签名门拦住轮询、转圈永久冻结（2026-09-19 综述大纲跑完实测）；
                             # 出字时间戳记任意 agent 输出（焦点重绘抑制窗内也记，
                             # 防切聊天瞬间被静默计时器误杀）；动画禁 CSS rotate（WKWebView 转轴圆心晃）、也禁 dashoffset
                             # 关键帧（主线程重绘，xterm 出字满载时一卡一卡）——8 段虚线按相位差闪 opacity（合成器线程，
                             # 2026-09-15 实测重做）（tests/tab-working.test.ts）
  terminal-tab-persistence.ts # 终端标签重启恢复白名单（不含 PTY/密钥/env，含按对话记的 nativeMode）；退出时做到一半的标签 id 另存一键（pickCutOffTabs）
  official-model-names.ts    # 官方账号模型别名的显示：用后端 official_model_aliases 实测表把别名显示成完整型号，测不出原样（启动仍传别名）
  agent-group-order.ts       # 连接页 Agent 分组顺序与组内连接顺序：存下的 id 列表合并默认顺序、只在看得见的项之间挪（localStorage）
  tab-drag.ts                # 标签条拖拽排序纯逻辑（侧栏项目树、连接页分组共用）：位移钳制 + 目标槽位判定（>= 中线守末槽边界）+ 高矮不一的块的让位 / 吸附
                             # （tabDragShift / tabDragSettleDx，侧栏项目树展开对话后用；tests/tab-drag.test.ts）
  tab-surface.ts             # 打开对话先显示聊天还是终端（2026-10-22，2026-11-30 新对话同步跟设置，tests/tab-surface.test.ts）：设置 openSurface 默认值 +
                             # pendingTerminal 落标签定层（shell 恒终端 / 写死照写 / 复用不动 / 新开跟设置）+ shouldSyncBlankTabSurface（切换设置同步空白未启动标签）+ forkSurface（分叉跟设置）+ historyGoesToTerminal（旧对话直接进终端）；进对话的入口（含新对话）禁写死 surface
  terminal-palettes.ts       # 终端调色板共享表（设置页与终端同源）：四套深色 + 四套配对浅色 twin，
terminal-font.ts           # 终端字体族单一出处（设置页下拉与 xterm 建链共用，禁页面各自拼字体串）：TERMINAL_FONT_CHOICES（加字体＝加一条；ui-monospace 是 macOS 拿系统等宽 SF Mono 的唯一写法、SF Mono 需自装并如实标注）；terminalFontStack＝已选族名排最前＋共享回退链（读 App.css --font-mono 与全局等宽同一出处，MONO_FALLBACK_STACK 字面量仅供无 DOM/读空兜底，测试比对防漂移），去重不去末位 monospace；2026-09-21 实测：回退链里 ui-monospace 必须排在 Menlo 之前否则永远落 Menlo，默认 JetBrains Mono 对齐 Ghostty 自带（tests/terminal-font.test.ts）
                             # ANSI 16 色 + 光标 + 选区全在表内；resolvePaletteId 按主题亮暗自动换 twin；
                             # 没选过 / "auto" = 跟随主题（themeDefaultPalette：深色 One Dark、暮紫 Catppuccin、浅色 Light+）
                             # （新增调色板须同步 settings.rs KNOWN_PALETTES，否则被静默丢弃，tests/terminal-palettes.test.ts）
  upstream-note.ts           # brew 最新但上游 npm 更高版本的提示
update-routing.ts          # CLI 自更新路由 interactiveUpdatePrefill（ProfilesPage 消费）：interactiveTui 家（opencode upgrade、0.43.0 以前的 kimi upgrade 这类方向键选择界面；本机版本带免确认参数的由后端 unattended_self_update 改跑、不置 interactiveTui）配置页行输入（updater_write 只应答 [y/n]）操作不了，命中时返回预填完整终端的自更新命令（与官方账号登录同款开终端机制）；未命中返回 null 走原 run_streaming_pty 实时终端，普通渠道行为不变（tests/update-routing.test.ts）
  trust-prompt.ts            # 启动「是否信任这个目录」菜单识别（读 xterm 可视区文本；认 Claude / Kimi / CodeBuddy 方框 / Gemini 四种形态，信任只选范围最窄的那项）+ 代答按键序列（方向键挪到目标项再回车）；认不出返回 null，卡住时聊天层出「终端在等你」卡
  chat-style.ts              # 聊天层阅读体验：字号档 / 字体 / 行内代码强调色 / 滚动条 / 正文宽度五张表（与 settings.rs KNOWN_CHAT_* 逐表镜像）+ 壳上内联变量 chatStyleVars（标准/系统档不写变量）；
                             # 颜色与滚动条行为都在 App.css（data-chat-accent / data-chat-scrollbar / .ccode-chat-scroll / .ccode-chat-user，tests/chat-style.test.ts）
  profile-connection-ui.ts   # 连接页行状态列（profileStatusCell：只说要处理的例外，2026-10-31）、能测的行悬停给「测试」（canProbeProfile，测过的也给，用来重测）、同组重名（duplicateNameIds）、「同步目录」是否出现、官方账号连接冲突分档（agentConflictState / MESA_OVERRIDES_OFFICIAL，2026-11-24）
  chat-empty-start.ts        # 聊天空态纯逻辑（2026-12-04 撤除输入框下方整排起手提示 / 接着做 / 请几家研讨胶囊，保持新会话界面干净）：目录展开（resolveChatCwd）+ 目录类型识别（starterContextFor）+ 时段问候（chatGreeting）；UI 在 components/ChatEmptyStart.tsx（仅恢复占位标签渲染「这段对话还没接回」一行链接；输入框居中版式在 ChatSurface）；输入框目录芯片文字在 terminal-welcome.ts cwdChipLabel，右下「模型 · 思考」菜单在 components/ChatModelMenu.tsx（2026-12-07 方案 1：左轨纯 Agent 图标 + 右上角 ★|🔍 合体速达直打秒搜 + 配置微卡带 + 模型列表 + 底部星光尘轨 / 对话中跨家接力底舱，纯逻辑在 chat-model-picker.ts），左下权限四档在 components/ChatPermissionBadge.tsx，对话末尾「等你决定」卡在 components/ChatDecisionCard.tsx（所有弹出卡片一个骨架 CardShell，主按钮 ⌘↵；口径 design-system.md 对话页 ③，设计稿 docs/archive/design/design-chat-layer.md）
  chat-slot-model.ts         # 项目群 / 团队对话 / 负责人私聊底栏「模型 · 思考」菜单纯逻辑（2026-12-04，2026-12-08 增加直连网关 direct-api 能力项）：按槽位过滤可用连接、挑默认连接、格式化底栏芯片文字、生成 set_project_agent_binding 写回载荷（tests/chat-slot-model.test.ts）；UI 在 components/ChatSlotModelMenu.tsx 与 components/model-menu-shared.tsx（ChatModelMenu 与 ChatSlotModelMenu 共用的官方别名、模型能力查询、弹层测高翻转、收藏与排序同步、无感直打搜索判定、搜索顶栏/配置微卡及 EffortSlider / AutoEffortCrystal，tests/chat-slot-model-ui.test.ts）
  model-caps-label.ts        # 模型菜单每行右侧的能力灰字（200K · 思考 · 看图），数据来自 model_capabilities
model-caps-override.ts     # 网关库模型行「能力声明」编辑表单纯逻辑（GatewayLibrary 消费，model_registry.rs 用户覆盖层的表单入口）：thinking/vision 三态 ""=未声明（查询链继续向下）/"true"/"false" 显式声明，context 正整数校验与 Rust validate_override 同口径；output/api_backend 不进表单（output 的用户旋钮是策略字段 max output）由调用方往返保留；全空表单＝没有声明，保存降级为清除（tests/model-caps-override.test.ts）
  （scripts/e2e-model-routing/：假网关 + 驱动，用 agents.rs 的 e2e_dump_launch_plans 生成的真实启动计划拉起各家 CLI，核对请求里的模型与路径；
   chat-capture.py 按权限四档拉起、发 TRIGGER_SLOW / TRIGGER_TOOL / 切换命令逐帧抓屏，聊天层第三期逐家核实用（2026-10-20 起
   Windows 走 ConPTY / pywinpty；TRIGGER_ASK / TRIGGER_ASK2 回 Claude 提问表单、APPROVE_KEYS 每按一键记一帧，假网关认 SUGGESTION MODE 回猜的下一句）；capture-check.ts 把抓屏交给 tui-menu / live-reply 解析器看读不读得出；live-replay.ts 用真 xterm.js
   回放抓屏的原始输出（CAP_RAW=1）、逐块读屏接预览，数重复 / 漏行；resume-drive.py 用 e2e_dump_resume_plans 按内嵌终端的恢复口径给本机真实老对话出计划、拉起真 CLI 接着问一句（能分叉的先分叉，Codex 用副本，不写原对话）；见其 README）
  （scripts/cli-canary/：CLI 金丝雀——canary.py 串起假网关 E2E_DUMP、chat_channel 的 e2e_channel（E2E_CLEAN_HOME / E2E_KEEP 留会话原件与
   解析结果）、chat-capture 抓屏，抽指纹与 baseline/<平台>/<agent>.json 比，报告附两版之间更新日志的相关条目；
   .github/workflows/cli-canary.yml 每天在 macOS / Windows 跑；2026-10-22 起九家、2026-11-14 加入 agy（十家）：有旁路的家跑旁路端到端（Kimi 2026-11-04、agy 2026-11-14 加入；
   Windows 上 Grok / Kimi / agy / Gemini 2026-12-25 加入，会话文件由 newest_home_transcript 从临时 HOME 取），Gemini 在 macOS 只抓屏，Cursor 连不上假网关，只核对参数与 ACP 握手（cursor_phase，2026-12-24）；判红只看 Mesa 用得着的变化（matters，单测 test_canary.py）；基线 version 随包进应用（src/cli-verified.ts）；2026-10-30 加「全局配置」层：global_phase 用
   global_config 的 e2e_write_global_config 把真写计划写进临时 HOME、不经 Mesa 起 CLI，核对模型与密钥；2026-11-04 加「上游通道雷达」：
   upstream_phase 看伪终端探询 / --help / 更新日志里的结构化通道线索，与 upstream.json 的结论比，新线索不算红、upstream_issue.py 开 / 追加 issue（2026-11-25 起由工作流的 upstream-radar 任务在两平台跑完后按顺序发）；
   2026-11-26 加原生层：native_phase 用 e2e_channel 的 E2E_NATIVE 跑发出 + 审批、发出 + 停止两趟（Codex、Qwen、OpenCode、Kimi、Claude Code；Qwen 无停止），只进检查；见其 README）
  （scripts/native-probe/：聊天层原生模式第 0 步探针（2026-11-26，docs/archive/design/design-chat-native-mode.md）——prepare.py 起假网关并按 e2e_dump_launch_plans
   出计划；claude_probe.py 驱动 claude -p 双向 stream-json（can_use_tool 审批 / 提问表单 / 计划模式 / 斜杠命令 / 续接）；acp_probe.py 是通用 ACP 客户端
   （initialize / session/new|load / prompt / request_permission，Kimi、agy 实测）；acp_init_probe.py 只做 initialize 握手，对六家 ACP 分别发 v2 / v1 看回哪一版（2026-11-28 版本协商）；qwen_acp_probe.py 是 Qwen 改走 ACP 前的实测（2026-11-30：模式 / 配置项、审批选项、停止、切档、会话文件、接回）；tui_resume.py 在伪终端里用 TUI 接回协议会话，看请求带不带旧轮；不进任何测试基线）
  （docs/agent-skills/：维护 Mesa 仓库本身的 Agent 技能（不随应用分发），装法见同目录 README；mesa-cli-canary = 金丝雀日常维护；
   mesa-neat = 整理收尾（文档 / 代码地图 / 记忆对齐，删无调用方命令与只剩测试在用的前端代码），docs/agent-skills/mesa-neat/scripts/inventory.mjs 只读盘点）
  （scripts/screen-corpus/：抓屏语料库——corpus.ts 读一屏（菜单 / 信任 / 实时预览 / 输入框）、add-from-capture.ts 从抓屏挑三屏存进
   tests/fixtures/screens/<agent>/，tests/screen-corpus.test.ts 逐份重读；规则见 tests/fixtures/screens/README.md）
  （scripts/chat-replay/：聊天层回放台——timeline.ts 把抓屏原文按 Mesa 读屏节奏变成实时预览序列、surface.mjs 用它驱动真 ChatSurface
   （JSDOM，Tauri 打桩）并按会话文件落盘时机接上最终消息，每 40ms 判重复 / 闪没 / 消失 / 等你卡；box-check.ts 逐块判输入框认没认出；见其 README）
  （scripts/chat-layout-measure/：聊天区量测——本机真实对话（sessions.rs 的 ignored 测试 dump_chat_layout_samples 写进 harness.local/）
   在屏外真 WKWebView（host.swift）里跑聊天层，逐帧看切过去之后字动没动（switch）、往上翻有没有错位（scroll）；改聊天区后跑，只在 Mac；见其 README）
  （scripts/mirror-latest-json.mjs：应用内更新国内镜像——把 Release 的 latest.json 下载地址改写成镜像地址，签名原样、缺签名拒绝；
   .github/workflows/mirror-release.yml 在 Release 发布时调用，build.yml 打包时按仓库变量 UPDATE_MIRROR_BASE 把镜像加到 updater 地址最前；
   开通步骤 docs/release.md）
  （scripts/app-sandbox.sh + scripts/app-smoke/：打包版新用户沙盒与自动点验（只在 Mac）——app-sandbox.sh 用空家目录（--home 可换）、
   访达双击同款环境另起一个装好的 Mesa.app；smoke.sh 在沙盒里经无障碍接口（ax.swift，按控件文字 AXPress，不动鼠标键盘）
   走第一次打开 → 各页 → 新建项目 → 各类文件预览（深浅主题各一遍）→ 诊断页，查整页报错与应用日志 error，出报告和截图；
   开发版的新用户沙盒是 scripts/dev-sandbox.sh）
  （scripts/buddy-sprite/：项目助手「小桌」精灵图的重孵材料——基准图、各行描述、帧位排布参考、extract.py 切帧、assemble.py 拼图出联系表；步骤见其 README）
  （scripts/dev-sandbox.sh：新用户沙盒——空家目录跑开发版（17577）或 --app 跑打好的程序；Windows 另设 MESA_SANDBOX_HOME（src-tauri/crates/mesa-session-parse/src/dirs.rs）
   与 USERPROFILE / APPDATA / LOCALAPPDATA，--debug-port 开 WebView2 远程调试）
  （scripts/win-package-smoke/：Windows 打包版自动点验——run.sh 按安装布局摆好 target/release 的程序、make_samples.py 生成各类型样例项目、
   在沙盒里起程序，smoke.mjs 经 cdp.mjs（WebView2 远程调试）走首次打开 / 侧栏各页 / 逐个打开文件 / 各套主题，收页面异常、console.error、
   CSP 拦截与「界面渲染出错」，逐步截图写 report.json；见 environment.md「打包版自动点验」）
  composer-assist.ts         # 聊天输入框的纯逻辑：@ 引用（mentionQueryAt / applyMention，带空格加引号）、斜杠面板 Mesa 组（MesaCommand / filterMesaCommands）、
                             # ↑ 一路往回翻（userTextHistory）、上下文圆环数据（lastContextTokens）；Mesa 组的内容由 TerminalPage mesaCommandsFor 组装，
                             # ↑ 取回跳过项目上下文包（splitLaunchPrompt）（tests/composer-assist.test.ts）
  composer-drafts.ts         # 聊天输入框按对话与收件人整组持久化草稿及暂存箱（localStorage `mesa.composer.drafts.v1` / `stash.v1`：正文、选区、附件、引用摘录、待发批注、跨会话引用、收件人标签与项目根原子读写，`session:*` 优先 / `tab:*` 自动迁移，M07 慢摘录回填原键与跨项目旧引用剥离 auditDraftProjectIsolation）与紧凑文件体积格式化（formatByteSize）（tests/composer-drafts.test.ts）
  pre-send-preview.ts        # 发送前资料与背景本地零费用预览纯逻辑（R11）：组装实际附带、工具可按权限读取范围、截断/读取异常完整性核查与已排除项原因（tests/composer-drafts.test.ts）
  notebook.ts                # .ipynb 解析（nbformat 4）：单元 / 输出归一、相邻流合并、svg 转图、traceback 去 ANSI（tests/notebook.test.ts）
  pdf-organize.ts            # PDF 选段「整理为笔记」：写 notes/excerpts.md，精读步在跑时写工作区并预填终端（运行页与项目文件页共用）
  office-convert.ts          # LibreOffice 转换器探测（进程内只问一次）/ 转 PDF / docxDroppedSummary（tests/office-convert.test.ts）
  file-ops.ts                # 文件页 / 文件树文件操作：名字输入行（新建文件 / 文件夹 / 重命名）、复制一份、移动到…（系统选文件夹）、拖入复制与落点判定（tests/file-ops.test.ts）
  file-material-ops.ts       # 右栏新建与资料导入纯逻辑：伪二进制扩展名黑名单校验（与 fs_tree/material_ops.rs 镜像）、对话 HTML/Markdown 表格转标准 CSV、仅重试失败项筛选、来源统计与跨面板新建事件总线（tests/project-files-ui.test.ts）
  version-scope.ts           # 文件版本与路径移动影响纯逻辑及 DTO（R08）：编辑器撤销 / 文件版本留存 / 整轮对话检查点 / Git 提交历史四种机制的实际覆盖边界、工作区候选写回说明、忙碌写者错误判定与移动影响确认判定（tests/file-versions-ui.test.ts）
  file-watch.ts              # 预览跟随磁盘变化：fileStamp（file_stamp 大小+修改时间）/ stampKey / useFileVersion（watch_file 单文件监听，改一次加一）（tests/file-watch.test.ts）
file-preview.ts            # 预览保存快照纯逻辑（FilePreviewEditor 用）：previewSaveCompletion 保存期间继续输入只更新磁盘基线、dirty 按当前内容重算（后输入不得标成已保存）；非 UTF-8 认出的编码（GBK/Big5/UTF-16LE…）保存按它写回，encodingLabel 给人话名（gb18030/GBK 都叫 GBK）（tests/file-preview.test.ts）
  image-view.ts              # 图片预览纯计算：imageFitScale（适应窗口，小图不放大）/ formatBytes（tests/image-view.test.ts）
  file-draft-handoff.ts      # 预览换宿主（侧栏 ⇄ 窗口 ⇄ 窄屏）带上没保存的修改：arm 5 秒内卸载才寄存，取一次即清（tests/image-view.test.ts）
  image-cache.ts             # 读过的本地图按路径缓存成 blob URL（条数 + 字节双上限 LRU，淘汰即 revoke；同路径读取去重），
                             # 聊天图片卡、md 内嵌图与 ImagePreview（看大图灯箱 / 文件预览）共用，切回会话首帧就有图；首次读走二进制通道 read_image_raw（不经 base64）、上屏前先 decode；带磁盘戳，revalidateImageUrl 后台核戳换新图（tests/image-cache.test.ts）；
                             # 预解码顺带记宽高、字节数与有没有透明像素（cachedImageDims / cachedImageBytes / cachedImageAlpha，缩成 64px 数 alpha）：
                             # 灯箱首帧按最终尺寸摆，不先按原尺寸铺再缩；棋盘格只垫在有透明的图下面（2026-11-24）；
                             # retainImageUrl / releaseImageUrl（createUrlLeases）：输入框借缓存地址进标注台，借着时淘汰不释放，还回再释放
  image-markup.ts            # 输入框图片标注纯逻辑：标注类型（原图像素坐标）、线宽 / 徽标 / 箭头几何、意见框编号与消息圈码、
                             # 裁剪范围、paintMarkup 导出绘制（与 MarkupLayer 预览同源）、exportMarkup 生成新图字节（tests/image-markup.test.ts）
  chat-permission.ts         # 输入框权限菜单纯逻辑（2026-10-22）：按连接记住完全访问（rememberChatPermission / profilePermissionMode，只管聊天对话，2026-11-13）；⇧Tab 轮换跳过没有的档（nextPermissionTier）；
                             # 符号「界线」在 components/ChatPermissionBadge.tsx PermissionGlyph（tests/chat-permission.test.ts）
  plan-approval.ts           # 计划模式方案确认那一屏（2026-10-26，Claude / CodeBuddy / Gemini / Kimi / Qwen / OpenCode，tests/plan-approval.test.ts + fixtures/plan-screens.json）：
                             # 认屏（isPlanMenu：旁路结束计划工具、屏上标题或问句）、选项说成中文并标开工后哪一档（planChoice：go / revise / stay / leave / other，
                             # 认不出照原文；openFirst = Kimi Revise 先回车）、方案原文三级来源（旁路 > latestPlanText 会话里写进 plans/ 的调用 > screenPlan 屏上）；
                             # 卡片是 ChatDecisionCard PlanCard，按键走 TerminalPage answerMenu(index, MenuAnswer)，开工后 onPlanLeft 改标签权限；
                             # planCardChoices：只讨论的目标 / 聊想法（PendingTerminal.discussOnly → ChatSurface planStartBlocked）不给开工
  file-thumb.ts              # 任意项目文件的缩略图（「引用项目文件」网格）：图片读原图、PDF / Word 走 doc-thumb 整页、表格 / CSV / 文字排 4:3 小纸；
                             #   键带修改时间的缓存、同时最多画三张；画不出返回 null 由调用方画类型色块（tests/file-thumb.test.ts）
  project-file-pick.ts       # 「引用项目文件」弹层纯逻辑：行内日期（fileDateLabel）、所在文件夹、搜索结果去文件夹、勾选顺序（tests/project-file-pick.test.ts）
  chat-project-picker.ts     # 输入框项目弹层纯逻辑：最近 6 个 / 搜索 12 个、类型与项目默认、随手聊 / 主目录固定行（pickerRows）；UI 在 components/ChatProjectPicker.tsx，
                             # 选了项目带项目默认由 TerminalPage pickDir 做（chat 槽 > 项目默认，project-agents.ts projectChatLaunch）（tests/chat-project-picker.test.ts）
  chat-branch-picker.ts      # 新对话「分支 / 工作树」选择器纯逻辑（方案 A 护主仓）：跳过随手聊与主目录、已有工作树排序与相对/家目录缩写路径、未建树本地分支单列、留空自动命名 `chat/MMdd-HHmm` 与校验；UI 在 components/ChatBranchPicker.tsx（ChatSurface 与 TerminalLaunchPanel 共用，调 coding_overview / coding_create_worktree / coding_remove_worktree，非主目录工作树支持菜单内就地确认删除并自动切回主仓）（tests/chat-branch-picker.test.ts）
  jump-formations.ts         # 聊天「回到最新」浮钮三枚光标（MesaThinkingDots）的队形表（一行 / 三角 / 倒三角 / 一摞 / 台阶 / 竖排圆点 / 折行）+ 随机挑下一个（不重复）+ 按总路程最短分配格子（换队不交叉）（tests/jump-formations.test.ts）
  launch-combos.ts           # 模型菜单「最近在这个项目用过」：按工作目录记 Agent + 连接 + 模型 + 思考档，最多 3 套，localStorage 只存 id（tests/launch-combos.test.ts）
  chat-model-picker.ts       # 聊天模型菜单方案 1 纯逻辑（2026-12-07）：收藏搭配持久化与多标签同步（ccode.chatFavoriteCombos）、左栏 Agent 自定义排序（ccode.chatAgentOrder，支持拖拽/右键/键盘同步）与主/扩展分组（partitionRailAgents）、配置微卡实时余量/余额摘要（profileCardQuota）、跨 Agent/配置/模型全库多词检索（searchPickerEntries）（tests/chat-model-picker.test.ts）
  effort-depth.ts            # 思考档深度 0..1 与一句白话（effortDepth / effortGloss / effortValleyY）；小 M 画在 components/EffortMark.tsx（tests/effort-depth.test.ts）
  token-format.ts            # 聊天变体状态栏的 token 中文计数（千分位 / 万 / 亿，fmtTokensZh）；终端变体仍用 k / M（tests/token-format.test.ts）
  approval-risk.ts           # 审批卡风险行（2026-11-29）：commandRisks 按段认删文件 / 强推 / 丢改动 / 提权 / 下载即执行 / 改磁盘 / 改权限 / 删库，browserMcpRisks 认浏览器 MCP 访问外网 / 执行脚本 / 上传文件，databaseMcpRisks 认数据库 MCP 删表 / 删记录 / 写数据（剥单引号字面量，纯 SELECT 零误报），githubMcpRisks 认 GitHub 删分支 / 合并推送 / 对外发评论与 Issue，approvalRisk 另判项目外路径与看不见的字符；有风险 noAlways = 不给「本会话都允许」（纯函数，tests/approval-risk.test.ts）
  chat-decision.ts           # 「等你决定」卡的纯逻辑：连接出问题 → 卡片（connIssueDecision：同家连接最多三个「换到 X」按钮 / 去添加连接 / 先不换，提示按错误种类给另一条路）；Grok 卡在官方登录上 → grokLoginDecision（退出官方登录接着聊 / 先不管）；方案确认卡的认屏与选项在 plan-approval.ts
  connection-snippet.ts      # 编辑连接「配置」视图的表单 ⇄ 片段字段：fieldsFromForm / applyFieldsToForm、gatewayOwnedChanges（地址、密钥、请求参数归网关，改了拦）、snippetFileTag（「打开文件」定位哪个文件）（tests/connection-snippet.test.ts）
  config-file-editor.ts      # 「编辑配置文件」弹层的纯逻辑：ConfigFileDto、formatJsonText（只格式化严格 JSON）、fileHint、dirtyTags（tests/config-file-editor.test.ts）
  connection-form.ts         # 添加连接 / 网关库共用的表单纯逻辑：probeHint（失败下一步）、gatewayMissingSlot（网关缺不缺这家 Agent 的协议地址）、saveBlocker（保存前缺什么）、
                             #   gatewayHealth（网关库行状态）、modelHasPolicy、manualModelError（手填模型校验）
  role-models.ts             # 连接的「模型分工」归一与 Claude 别名映射（哪家有哪几项由后端规格定，见 agent-model-usage.ts）：claudeAliasMap / claudeCustomOption 与 agents.rs claude_slot_models /
                             #   claude_custom_option 双端镜像（共读 tests/fixtures/claude-slots.json）；explicitClaudeRoles 把旧绑定按名单顺序转成显式映射
  help-links.ts              # 仓库与使用手册外链（REPO_URL / userGuideUrl）；仓库转 org 时与 updater endpoint、README 同步改
  popover-side.ts            # 聊天输入框小弹层往哪边开（pickPopoverSide：下面放得下就往下，贴底时往上）
  agent-model-groups.ts      # 「选 Agent · 连接 · 模型」两层菜单的分组 groupByAgent（先按 Agent 再按连接，保持传入顺序；tests/agent-model-groups.test.ts）；UI 在 components/AgentModelPicker.tsx（复核方 ▾、研讨「再请一位」共用，行样子同 RelayPicker，弹层挂 body 用 fixed 定位不被工具条 / 弹层裁）
  client-open.ts             # 客户端接力前端纯逻辑：目标 DTO、needsDialog（全部通过才免弹层）、检查项排序、主按钮文案、按钮/弹层标题措辞（项目级写「打开项目」）；预检与深链全在后端 client_open.rs
  switch-strategy.ts         # 运行中换模型 / 思考档走命令还是重开接回：SWITCH_PERSISTS 记哪几家的切换命令会写回自己的全局配置（实测表），
                             # 会写回且启动时注得进的改走 relaunchWith（runtime-model-effort.ts 消费；tests/switch-strategy.test.ts）
  auto-compact.ts            # 上下文卡「自动压缩阈值」纯逻辑（2026-12-24）：标签状态 → 圆环要的标签信息 contextTarget、下拉选项、压缩点换算、说明文案、改完没重开的对话仍按旧值算 autoCompactAtRun（tests/auto-compact.test.ts）
  context-live.ts            # 上下文卡两个取数 hook：useLiveContext（通道连着时每轮落地 / 点开浮层向 CLI 要一次分类）、useAutoCompact（读写阈值、判断要不要重开）；后端是 chat_channel/context_usage.rs 与 auto_compact.rs
  components/AutoCompactControl.tsx # 上下文卡底部的「自动压缩阈值」下拉框：写 CLI 配置的家先确认，改完给「现在重开」（tests/context-ring-ui.test.ts）
  components/ContextDetails.tsx # 上下文卡的延迟加载行与逐项明细（一次展开一类）
  components/ChatContextRing.tsx # 聊天输入框里的上下文圆环：把标签状态、旁路快照、还没启动时选的连接拼成 ContextRing 的参数
  components/SessionOptions.tsx # 模型菜单底部「这段对话的选项」：开关或下拉，改不成说明原因（tests/session-options-ui.test.ts）
  components/LiveMcpStatus.tsx # 「＋」菜单里这段对话的 MCP 连接状态、重连与登录（登录后隔 3 秒看一次，最多 3 分钟）；打开菜单时问一次，问不到不显示（tests/session-options-ui.test.ts）
  components/GoalBar.tsx     # 输入框上方的目标条：状态、用量、暂停 / 继续 / 清除（tests/goal-bar-ui.test.ts）
  components/ContextRing.tsx # 上下文用量圆环：模型芯片左边（状态栏在时由聊天底栏展示，14px MicroRing；7 家有逐轮用量的 CLI 常显 0% 起，Grok/CodeBuddy/Cursor 不占位；模型窗口未知时以 token 读数触发）与终端底栏右区共用；接入输入框 onMeterPreview 时改为「悬停在输入框上方光学刻度尺实时点亮读数、点击才展开完整详情浮层」（终端底栏等未接输入框处保留悬停直出浮层），全 7 家零等待秒出纯本地估算分类色条、缓存复用/本步新增拆解与压缩次数，Antigravity 同步秒读本地子智能体库，Claude/Qwen 在继续/运行会话空闲后静默校准一次 `/context` 并由 projectCalibratedBreakdown 跨轮实时投射（历史预览不起进程、无手动校准按钮）
  components/ChatQuotaRing.tsx # 聊天底栏「订阅余量 / 网关余额」静默单环（紧挨上下文圆环右侧、模型芯片左侧，不画竖线）：14px MicroRing + 窗口标签（5h / 7d）+ 最紧窗口**剩余**百分比（2026-12-03 起写剩余；2026-12-04 起预付钱包与限额密钥统一走 MicroRing + 余额，比例由 chat-quota.ts walletRingRemainPct 计算）；接入输入框 onMeterPreview 时改为「悬停在输入框上方光学刻度尺实时点亮读数、点击才展开 .ccode-float-surface 详情卡」（顶栏「X 用量」+ 更新时间、右侧套餐档位与刷新；每窗「N 限额 …… 剩余积分」+ 40 格剩余刻度条 QuotaTicks +「剩余 N% …… planResetClock 短重置时刻」）；复用 store.planQuotaRows / walletBalanceRows 与本地快照秒出，并导出 ensurePlanQuotaFresh / ensureWalletBalanceFresh / fetchPlanQuota / fetchWalletBalance / QuotaTicks 供侧栏各家用量条共用
  rail-quota.ts              # 侧栏底部「各家用量圆环」纯逻辑与样式偏好（2026-12-04，2026-12-18 支持全部圆环/极简单环双样式）：buildRailQuotaItems 汇总各家订阅套餐与合并后的钱包网关并遵守用量页隐藏/排序偏好与隐私遮罩，compactWalletCaption 紧凑金额格式，shouldFetchRailQuotas 按本机配置与已装 CLI 按需拉取，railQuotaScrollMask 提供多环溢出渐隐遮罩，pickPrimaryRailQuotaItem / sortRailQuotaItemsForOverview 负责单环选主与总览排序，getRailQuotaStyleSnapshot / setRailQuotaStyle / subscribeRailQuotaStyle / normalizeRailQuotaStyle 持久化 `multi`（全部圆环）与 `single`（极简单环）偏好（tests/rail-quota.test.ts）
  wallet-budget.ts           # 预付钱包「自设参考满额」纯逻辑与本地同步快照（2026-12-04 方案 A）：walletBudgetKey 按站点+账户归属，parseWalletBudgetInput 清洗输入，resolveWalletMeter 统一侧栏/聊天底栏/详情卡口径（默认纯余额+三色状态不造假百分比，设了参考满额后按 余额÷满额 算比例与 20%/5% 告警，单把限额密钥始终走真实上限）（tests/wallet-budget.test.ts）
  components/WalletBudgetInlineEditor.tsx # 钱包详情卡内联「设参考满额」编辑行（RailQuotaStrip 与 ChatQuotaRing 共用，改完立即全站同步，清空即回纯余额模式）
  components/RailQuotaStrip.tsx # 侧栏底部用量圆环组件（提供 useRailQuotaItems 与 useRailQuotaStyle 供 App 底栏与设置页共用）：支持「全部圆环（multi，默认）」与「极简单环（single，方案 A）」双样式（在设置 → 外观 → 侧栏用量圆环或浮层顶栏一键切换），两者均无分隔线并靠底栏右侧对齐。全部圆环展示各家 24px / 2px 绿黄红进度环 + 12px 原彩厂商/NewAPI 图标（不显示底部百分比文字，与横排设置齐高；多环支持横/纵滑与边缘渐隐遮罩，悬停/点击单环展开 40 格刻度/钱包详情卡）；极简单环永远只留 1 颗 16px / 2px 纯净空心哨兵环（视觉 15px 与左侧齿轮等高，无环心图标，健康中性灰、偏紧亮黄、耗尽亮红；多账号告急优先选主；1 家直出 40 格详情卡，多家弹「各家用量总览」浮层并支持展开明细与一键刷新）；无额度时不占位并与设置菜单互斥
  chat-quota.ts              # 聊天底栏余量微环纯逻辑（resolveChatQuotaView / profileQuotaKind，tests/chat-quota.test.ts）
  context-breakdown.ts       # 上下文浮层纯逻辑：逐轮用量支持表（contextUsageSupported，7 家常显 0% 起）、纯前端秒算分类（estimateLocalBreakdown）、单次校准跨轮投射（projectCalibratedBreakdown）、后端分类策略（localBackendBreakdown / headlessBreakdownSupported / breakdownSupported）、标签状态 → 读取参数（breakdownRequest）、imageWeightNote（Codex 会话图片 8MB 变慢 / 13MB 可能卡住，借 ClawChat 实测）
                             # 分类中文名、行与横条（contextView：四大类各一色、小类同灰、顺序固定；配色 SERIES 经 dataviz 校验器验过，改色先重验）；
  prompt-cache.ts            # 回到长对话时「缓存多半已过期、下一句整段重读」的提示（coldCacheHint / coldCacheAt）：只 Claude Code，订阅约 1 小时、API 密钥约 5 分钟、
                             # 不足 5 万 token 不提；只提示不改发送（聊天输入框上方「先压缩 / 照常发送」，tests/prompt-cache.test.ts）
  runtime-model-effort.ts    # 运行中切模型 / 思考档的共用 hook（useRuntimeModelEffort）：终端底栏与聊天「模型 · 思考」芯片同用一份；切过的模型名按 ptyId 存模块级表，两处实例同步
  route-check.ts             # 线路体检前端纯逻辑：DTO 与 route_check.rs 对齐、代理来源文案、体检卡目标（每家第一条官方连接）、启动预检确认框文案、
                             #   后台复查目标 runningOfficialTargets、收件箱 net: 文案 routeInboxFields、修复选择 pickRouteFix（tests/route-check.test.ts）
  route-watch.ts             # 线路体检副作用层：useRouteWatch（App 挂载，官方会话在跑时 5 分钟复查、写 store.routeAlerts）、findRouteFix / applyRouteFix（换代理或打开代理软件后重测）
  conn-issue.ts              # 认终端画面里的连接错误（额度 / 限流 / 钥匙 / 服务 / 网络不通 / 模型）：七家实录形态的 detectConnIssues、按次数判新错误的 newestConnIssue、给人看的 connIssueText
  turn-failure.ts            # 一轮失败的中文原因（唯一翻译处）：从网关错误 JSON 取出原句，额度 / 限流 / 密钥 / 模型 / 网络等换成中文与下一步，其余只说出错、原文留给展开看
  terminal-quote.ts          # 终端选中文字交给对话 / 存笔记的排版：quoteForChat（每行「> 」）、askAboutText、clipNoteEntry（notes/clips.md 小节）
  chat-markdown-html.ts      # 聊天正文共享 Marked 实例与安全 HTML 转换（renderChatMarkdownHtml：原始 HTML 转义、http(s) 图片占位防外泄、反引号中文短语去代码框、公式扩展），ChatMarkdown 与 ChatLivePreview 共用
  live-markdown.ts           # 结构化旁路流式 Markdown 纯逻辑（tests/live-markdown.test.ts）：splitStreamingMarkdownBlocks（顶层分块不切围栏/块公式）、completeStreamingMarkdown（末尾未闭合围栏 / 粗体 / 斜体 / 删除线 / 行内代码 / 半截链接图片稳态补全）、unsyncedMarkdownTail
  live-reply.ts              # 聊天实时预览：按每家画面布局（LAYOUTS：Claude / Codex / Qwen / Gemini / Grok / Kimi / Antigravity，抓屏定的）抽出这一轮正在写的段落
                             # （extractLiveReply，传入 rowCells 时同步抽出 LiveStyledLine 单元格样式）+ 长回复滚出屏后按屏顶位置接到上一次后面（mergeLiveReply / mergeLiveReplyStyled，不要求尾巴逐字相同）+ 按匀速显示字符上限裁切样式行（sliceStyledLines）+ 剔掉会话文件已有的行（unsyncedTail / unsyncedTailOffset）+ 剔掉开头被读成回复的分段提问回显（dropAskedEchoOffset）+ 屏上有没有输入框（terminalHasInputBox；Claude / Qwen / Grok 输入框上沿可能写着会话名、Claude 还有输入历史，promptTopRule / BOX_TOP，prompt-suggestion.ts 同用）+ Claude/CodeBuddy 转圈行已生成 token 数（claudeOutputTokens）+ Claude 这一轮还在跑（claudeTurnActiveOnScreen，「esc to interrupt」）+ 正在想的那一框（extractLiveThinking）；
                             # CodeBuddy / OpenCode / Cursor 返回 null。新增一家先抓屏、样本进测试
  menu-key-nav.ts            # 聊天输入框小弹层的键盘操作（useMenuKeyNav：打开聚焦当前项、↑↓/Home/End、关闭还焦点）
tab-keys.ts                # 标签栏/分段控件键盘导航三件（tabNavDelta 方向键位移、nextTabIndex 环形回卷且无选中从 0 起步、tabStopIndex 游标 tabindex 整排只停一次）：PageFrame SegTabs 与 ProjectSurfaceTabs 共用，调用方只决定「按键即切」还是「按键后等 Enter」
  auto-load-older.ts         # 回放往上翻自动加载更早一页（useAutoLoadOlder：对话页 / 项目对话 / 聊天层共用；只认用户滚动，
                             # 不满一屏自动补页）+ wasPrepended（聊天层前插判定，最新窗后滑不算）
  idle-preload.ts            # 启动后空闲时依次预载大块（preloadInIdle：一次一块、失败静默；App 里列运行页 / 项目页 / 文件预览编辑器 / PDF 阅读）
  virtual-window.ts          # 长对话只画视野附近（useVirtualWindow：搜索 pin 变更即时换窗，上下两块占位、按代码块/表格/图片/改动卡结构估高 + 按列宽分桶的跨重挂实测高度 LRU、按依赖精确量高不再无条件重排、adjustTopPad 防止 start>0 提前塌成 0 撞顶；跟底时钉在末尾 tailWindow、藏起来时不量不换；planWindow / remapWindow / tailWindow / adjustTopPad 纯逻辑可测）
  stable-props.ts            # memoWithLatestFunctions：父组件每次传新闭包时仍能跳过重画（比较时函数算相等、交出去的是转发到最新闭包的固定函数）；终端页每标签的聊天层 / 状态栏、聊天层里的对话区在用
  polling.ts                 # 定时刷新统一口径（usePolling / pollEvery：窗口隐藏时停、回前台补一次、上一次没回来不叠；createPoller 纯逻辑可测）
session-refresh.ts         # 会话列表刷新协调器 createSessionRefreshCoordinator（store.ts 唯一挂载）：普通刷新复用在途请求不叠轮；强制刷新开新代次，旧请求晚回不覆盖新列表（成功与失败两路同口径，旧请求的失败也不暴露给新调用者，等最新请求返回当前列表）（tests/session-refresh.test.ts）
  progressive-rows.ts        # 长列表分段渲染（useProgressiveRows：先画 150 行，离底三屏接下一段，换筛选回第一段；选中项在后面画到它）；对话页列表在用
  drag-select.ts             # 按住拖选（dragSelection：按下那行定勾上 / 去掉，锚点到当前行整段改、拖回头的行回到按下前；edgeScrollStep 贴边自动滚）；对话页批量管理在用
  run-caret.ts               # 运行状态光标三态（working 灰色呼吸 / idle 淡灰 / confirm 琥珀）：注意力 → 光标、几个合成取最要紧；Mesa 停下的会话熄掉列表里的旧 live（quietStoppedSessions，store setLiveSession 记停下时刻，2026-10-31）；
                             # 凡说「这段对话的 Agent 现在怎样」都用它，不再画绿点 / 黄点（组件 components/RunCaret.tsx）
  reading-anchor.ts          # 阅读位置自己锚（useReadingAnchor：对话页 / 聊天层；滚动时 O(1) 热路径记眼睛看着的那块及逻辑消息键，隐藏切回或虚拟窗口回收后优先按逻辑键还原、内容变尺寸绘制前挪回；
                             # 红线：滚动容器 [overflow-anchor:none]，不按 scrollHeight 差值补，不交回浏览器自带锚定）
  chat-scroll-controller.ts  # 聊天滚动区唯一协调者（useChatScrollController / useChatScrollChrome，2026-12-11）：分离用户向上意图与离底位置（向上滚轮/触控/按键当场脱底不吸回、预约 rAF 贴底二次校验、显式识别 init/prepend/append 杜绝后台补页误报「有新消息」、浮层细粒度订阅零牵连 ChatSurface 重画；tests/chat-scroll-controller.test.ts）
  model-history.ts           # 「这份连接能选哪些模型」：连接名单 + 按 Agent+连接记的手填历史；开聊前选择器、启动栏、模型芯片同源
model-vendors.ts           # 获取模型下拉按厂商分组折叠（大网关 400+ 模型平铺没法选；GatewayLibrary 与连接编辑弹层消费）：vendorOf 从模型 id 推断厂商（openrouter 风格取斜杠前段，否则取开头「字母+数字」段——宁粗勿错，仅用于展示分组）、组内按名排序、「其他」恒末，visibleVendorGroups 支持按厂商筛选＋子串过滤（tests/model-vendors.test.ts）
  image-models.ts            # 出图模型的家族归类、「最新在前」排序、各家推荐、耗时估算与进度（到结果前不满格）、gatewayLabel；纯逻辑
  model-kinds.ts             # 模型分类（出图/视频/向量/重排/语音/审核 = 不能对话）+ isImageGenModel；与 image_gen.rs 镜像，
                             #   两侧测试共读 tests/fixtures/model-kinds.json。连接目录面板隐藏、对话菜单置灰、启动栏过滤都用它
  chat-model-eligibility.ts  # 统一聊天模型资格筛选与连接四态就绪纯逻辑（R12）：主聊、侧聊、交叉复核与独立会审共用 splitChatModels 前置筛选（chatEligibleModelsForProfile / isProfileChatCandidate / isProfileAutoDefaultEligible）、首个可对话槽索引（firstChatModelIndex）与连接四态推导（已配置 / 本机可启动 / 最近成功 / 未知，区分真实回复、探测通过、外部旧历史与首条中断）（tests/cross-review.test.ts、tests/onboarding.test.ts）
  components/ConnectionReadinessStrip.tsx # 连接四态就绪徽标条（R12）：在上手向导呈现（连接页 2026-12-22 起只标例外）「已配置 / 本机可启动 / 最近成功或未知」、模型用途、计费方式及针对性修复动作按钮
  tui-menu.ts                # 认屏上的 TUI 选择菜单（parseTuiMenu / sameTuiMenu / menuEchoesText）：切换命令后 5 秒、启动后 20 秒、
                             # 以及这一轮没结束前都扫屏，切换确认与七家工具审批按原文给按钮；剥方框边与滚动条、Grok 单选改写成序号行、
                             # 没有 ❯、当前项只靠序号颜色的编号菜单（OpenCode，colorMarkedMenu，要有按键提示且恰好一行颜色不同）、
                             # 折行并回上一项、问句取贴着选项的发问行；回显的 /命令、⎿ 续行、用户刚发的编号清单、上下被横线夹住的输入框草稿都不算菜单
  tui-ask.ts                 # Claude 提问表单（AskUserQuestion）按表单读（parseClaudeAsk：题签 / 当前题靠底色 / 问句 / 选项与说明 / 勾选 / 「自己写」 / Submit（多题未完时写 Next） 行 /
                             # Chat about this / 确认页）、要按的键（askAnswerKeys）、哪一下算交卷（askFinishes：卡片当场收起、到确认页替人确认）、多选先照按键结果画（askAfter）、给通用菜单流程的摘要（askMenu）；
                             # 卡片在 components/ChatDecisionCard.tsx AskCard（tests/tui-ask.test.ts）
  prompt-suggestion.ts       # Claude「猜你下一句」：输入框那一行除第一个字外全是灰字才算（readPromptSuggestion），排除 Try "…" 等固定提示；
                             # 聊天输入框空着时当占位字显示、Tab 填入（tests/prompt-suggestion.test.ts）
  screen-cells.ts            # xterm 当前屏按 baseY 取文字与单元格样式（activeScreenLines / activeScreenCells，不跟回滚位置 viewportY 走）+ 一行转成每个字的样子（灰 / 反色 / 底色 / 字色 / 斜体，lineCells）：只看文字认不出的读屏用（猜的下一句、提问表单当前题、Kimi 选择器的说明行、Kimi 收起的思考 italicLine；tests/screen-cells.test.ts）
  cli-notices.ts             # 认得出的 CLI 中途通知：classifierBillingNotice（Claude auto mode 分类器计费说明，取网关名）+ 中文说明 + 「以后自动略过」开关（localStorage，只这一条；ChatSurface 出卡、TerminalView 扫屏替按、SettingsPage 开关；tests/kickoff-permission.test.ts）
  tui-panel.ts               # parseTuiNotice：没有输入框 + 「Enter to continue」= 要按回车才继续的通知（Claude 中途弹的计费说明），
                             #   聊天层给「继续」卡（回车），认出时不再当面板；
                             # 认「终端里开着一个面板」（parseTuiPanel：没有该家输入框 + Esc to cancel/close 一类关闭提示；/cost、/usage 的 Settings 面板）：
                             # 与菜单同一次扫屏，认出菜单时不算面板；聊天层给「结果在终端面板里」卡，不再挂「正在生成回复」（tests/tui-panel.test.ts）
  terminal-wait.ts           # 「终端在等你」通用卡（2026-10-27，取代自动弹出底部终端）：waitScreenOf 摘终端那一块（去字符画 / 方框竖边、最多 16 行、
                             # 数序号、接折行网址、认要输入文字）、waitKeyBytes 卡上按键的字节；Claude Code 首次启动配色 / 安全须知两屏认法
                             # （claudeFirstRunStep、claudeThemeTarget：Mac 选 Auto，Windows 按主题明暗）；一启动就退出的最后几行与原因（exitTail /
                             # launchFailureHint）；Gemini 存密钥屏 / Cursor 登录屏（specialScreenOf）、Gemini 认证方式被拦（launchBlockOf，GEMINI_AUTH_MARK 与 agents.rs 同字）。卡片画在 ChatDecisionCard ScreenCard，扫屏与替人按键在 TerminalPage（tests/terminal-wait.test.ts，样本 tests/fixtures/terminal-wait/）
  sidebar-chats.ts           # 侧栏项目树挂对话纯逻辑（2026-10-23；2026-12-07 补齐项目 14 天旧对话收尾 staleProjectChats 与可选自动收尾 staleAutoSettleChats 活跃保护）：每个文件夹列哪几段（projectChats / scratchChats：按最近活动，
                             # 归档 / 内部 / 源文件不在的 / 没起名也没说过话的空对话不列；精读对话默认不列，项目菜单「显示精读对话」按课题打开：READER_CHATS_SHOWN_KEY / hasReaderChats，2026-11-06；模板对话（stepName 非空）默认显示，项目菜单「隐藏模板对话 / 显示模板对话」按课题收起或恢复：STEP_CHATS_HIDDEN_KEY / hasStepChats，2026-11-20）、随手聊多少天没动的（staleScratchChats，节头 ⋯ 一键归档）、对话与文件夹的运行状态（chatDot / folderDot / scratchDot：run-caret 三态，文件夹取最要紧的）、
                             # 正在看的标签归哪个文件夹（currentFolderKey，工作树归主仓）、展开默认（folderOpen）、短标题去「MMDD|类型|」、挂在课题下再去开头重复的课题名
                             # （sidebarChatTitle）、单个文件夹列几段（folderChatLimit：固定默认最多 5 段 + 手动 extra，2026-12-04 取消按空位自动补满；expandedExtra：
                             # 「显示更多」在眼下段数上多 10 段）、开着但列表里还没有的标签挂到哪（openTabRows，10-24）、
                             # 置顶对话（CHAT_PINS_KEY / parseChatPins / toggleChatPin / pinnedChats，10-24，localStorage，与「保留」快照无关；多选一起钉 pinPicked，10-27）、项目内置顶（PROJECT_CHAT_PINS_KEY / parseProjectChatPins / isProjectPinned / toggleProjectChatPin / splitProjectPinned：stepName 非空的流程对话自动钉、人手取消记 dropped，别的人手钉记 pinned；课题最上面全列、不进默认 5 段限额，11-05）、分叉挂在原对话下面（forkParentKey 认 forkedFrom 与同家接力 handoffFrom*、nestForks 一家子按最近那段排、foldForks 收起不列但留正看着的，FORK_FOLDS_KEY，10-31）、多选（nextPicked：⌘ 点加减、⇧ 点从起点整段换上，10-27）、
                             # 项目内对话平铺，主对话与人手置顶的对话排在前面
                             # （tests/sidebar-chats.test.ts；界面 ProjectTree，tests/project-tree-chats-ui.test.ts）
  coach-tips.ts              # 一次性提醒气泡的登记与规矩（2026-10-27）：各条出过记 localStorage、一次打开 Mesa 最多主动出一条（followUp 不占）；
                             # 该不该出的计数纯函数：noteSingleAct（多选 B）、noteChatOpen（来回点两段 → ⌃Tab）、noteRepeat（鼠标关对话 → ⌘W、>_ 来回切 → 聊天 / 终端切换键）（tests/coach-tips.test.ts）
  chat-unread.ts             # 跑完了没看的对话（2026-10-24）：注意力 working → done 那一刻没在看就记，看到即消；会话键优先、标签键认出会话后挪
                             # （nextUnread；App 维护 store.unreadChats，ProjectTree 在那一行行尾挂蓝色光标（2026-10-28 起标题不再变亮）；tests/chat-unread.test.ts）
  new-project-parent.ts      # 新建项目建在哪（2026-10-31）：记上次的上级文件夹（localStorage）、同步盘提醒文案；回落与网盘判定在 fs_tree.rs default_project_parent / cloud_sync_provider（tests/new-project-parent.test.ts）
  skill-list-display.ts      # 技能页列表按用途分（2026-10-31）：「Mesa 内置」用途小节名单与 usageGroupOf（行首图标也按它取）（新增内置技能要登记，tests/skill-list-display.test.ts 逐个核对）
  file-tree-width.ts         # 文件页分栏时左侧文件树宽度（2026-11-20）：16rem 起、给预览至少留 24rem、默认 22rem，localStorage 记偏好；没开预览时文件树铺满不看它（tests/file-tree-width.test.ts）
  rail-width.ts              # 应用侧栏宽度（2026-10-24）：14–26rem、默认 18rem、窗口小时上限收到窗宽 40%，localStorage 记偏好（tests/rail-width.test.ts）
  start-page.ts              # 「启动时进入」五种去处（P1w 2026-12-02 更新）：上次待的地方（默认，无项目回专家团）/ 专家团 / 上次的对话 / 上次的项目 / 新对话，旧存值当上次待的地方；与 settings.rs KNOWN_START_PAGES 同步；App 写入 localStorage ccode.lastPlace（含项目路径与负责人私聊步序）与 ccode.lastProject（tests/start-page.test.ts）
  run-layout.ts              # 运行页两块宽度（2026-10-24，文件树并进右栏后由三块变两块）：对话 ≥ 360、右栏默认 460 / ≥ 360，偏好与实际分开，不够时只压右栏
                             # （runLayout；tests/run-layout.test.ts）
  right-pane.ts              # 统一右侧工作栏（Scheme D，2026-12-01）纯状态逻辑：按需动态标签开合/切换/全关回空态、辅助终端右栏⇄底栏停靠切换、空态启动页输入分类（:PORT/localhost/URL vs 文件搜索）、文件树噪音目录过滤、会话工具调用改过文件提取（BlockDto tool_use）、Diff 行级批注格式化与端口归属排序（tests/right-pane.test.ts、tests/right-pane-ui.test.ts）
  background-tasks-state.ts  # 后台任务与本地监听端口分源查询状态机（R04 / M08）：分别维护任务与端口的最后成功列表、成功时间戳与失败信息，单路失败保留 lastGood 且不影响另一路，双路失败禁止误显零任务，按项目作用域键与请求序号隔离切项目及乱序慢响应（tests/background-tasks-panel.test.ts）
  idle-stop.ts               # 空闲对话的后台进程自动收（2026-10-24 用户拍板 A）：普通对话（isPlainChatTab）Agent 回完话、没在看、输入框没字，
                             # 满 30 分钟（IDLE_STOP_MS）该收哪些（idleStopPass 维护开始空闲时刻）；纯终端 / 步骤 / 车道 / 阅读 / 自定义运行时不收
                             # （tests/idle-stop.test.ts；TerminalPage 每分钟一检）；Agent 退出、退回 shell 的普通对话（isExitedAgentTab / exitedCollectPass，
                             # 退回满 EXITED_GRACE_MS）切走时与每分钟检查时收，shell 里有命令在跑（pty_shell_busy）不收（10-26）
  quick-chat.ts              # 快速开聊与主对话恢复纯逻辑：默认选择 pickQuickChatDefault（记住的 → 同家另一条 → 上次启动 → 装了的第一家）、
                             # 空白标签 isBlankChatTab（再点只复用没说过话的）、新对话入口的复用键 isNewChatKey（quickchat: / 项目 ＋ 的 <类型>:<项目>:project:<uuid>）、
                             # 项目主对话复用键与恢复判定 projectMainReuseKey / isProjectMainKeyFor / pickLatestProjectMainRun / decideProjectMainAction（按 createdAt 取最近一段、区分等待扫描/恢复/新建/读取失败）、
                             # Windows 上 Codex 在主目录启动前要不要确认 codexSandboxCoversHome（完全访问不提醒）、
                             # 连接页「新对话」chatChoiceForProfile（点哪条用哪条，模型取名单第一个，不看记住的默认）、
                             # 随手聊目录 isScratchCwd、从列表点开对话时能顺手收掉的标签 isThrowawayTab（只看没说 / 空白新对话、输入框没字）
                             # （tests/quick-chat.test.ts；随手聊历史列表 10-23 撤，挂进侧栏 sidebar-chats.ts）
  quick-chat-launch.ts       # 快速开聊派发入口 openQuickChat（不弹窗，四个入口共用；每个标签自带 quickchat:<uuid> 复用键 + reuseBlank）、
                             # openProjectMain（打开/恢复项目主对话：按项目合并在途请求、冷启动复用在途 loadSessions 等待扫描、读取失败弹带「重试」提示且不误建空白主对话）、
                             # openChatWithProfile（连接页行上「新对话」：同一落点但点名要这条连接，reseedBlank 把已有空白标签的输入框改过去）、
                             # saveQuickChatChoice（随手聊发第一句后记 Agent/连接/模型/思考档，不记文件夹和权限）、scratchDir（随手聊目录绝对路径，缓存；研讨不放项目时用）、
                             # openConversation（列表里点一段对话：侧栏项目树 / 工作台 / 对话页「继续」——resumeLazy 只看不起进程、
                             # 发第一句才接回，源文件不在的去对话页；split = 右侧分屏）、resumeSessionInTerminal（接着聊一段旧对话的底层派发：
                             # Mesa 标签持着就切过去；连接 / 模型 / 思考档用这段对话上次的（session_resume_config）；Mesa 自己最后写的不弹外部终端提醒）、
                             # prefetchConversation / conversationPageFor（侧栏对话行悬停就预取接回身份与记录页，缓存规则在 conversation-prefetch.ts）、
                             # 只看的对话点开前最多等 350ms 把记录页 + 更早整段取好再切（prepareRecord），cachedConversationPage / Rest 给标签第一帧同步摆、
                             # openProjectChat（项目 ＋ 新对话，10-24：空白对话、发第一句才启动、每次新开，项目说明在 TerminalView 发第一句时按目录现拼附在第一句前）
  conversation-prefetch.ts   # 点开对话前的预取缓存（2026-10-24 切对话卡顿）：接回身份 OneShotPrefetch 用一次就扔、10 秒过期（Run 发第一句后才登记，
                             #   留久了会分裂出新 Run）；记录页 VersionedCache 按会话 updatedAt 认，24 段 LRU；peek 取已回来的现成结果（tests/conversation-prefetch.test.ts）
  confirm-dialog.ts          # 确认框键盘语义：Esc 取消（组词期忽略），普通框 Enter 激活焦点钮，危险框（danger）仅在确认钮已获焦且非连发、非组词时才响应 Enter（tests/confirm-dialog.test.ts）
  custom-runtime.ts          # 自定义运行时默认 cwd：仅空目录/scratch 启用（tests/custom-runtime.test.ts）
  unbind-impact.ts           # 解绑连接与移除网关前消费者清点、迁移与依赖扫描失败保护（R15）：统一覆盖 Agent 连接、内置 AI 直连（gw:*）、出图默认网关、项目默认/岗位绑定、目标任务与定时计划，扫描失败显式标「未知」并保留原连接（tests/unbind-impact.test.ts）
  cost-accounting.ts         # 用量统计、协作桌与任务摘要的统一费用拆账展示格式化与 IPC 调用封装（R15）：拆分按量已计价、官方订阅额度内与缺价格未知范围（缺价格绝不记作免费，tests/unbind-impact.test.ts）
  gateway-slot.ts            # Agent→协议槽与目录刷新优先槽（与 slot_for_agent 双端镜像，tests/gateway-slot.test.ts）
  gateway-option.ts          # 网关选择器行（主机/协议槽/模型数，同址补密钥尾号）+ addConnectionDefaults（「＋ 添加连接」默认：
                             #   没有连接在用的网关取最后建的、预选「选用已有网关」；Agent 挑已装且网关填了其协议槽的，
                             #   有 Claude Code 先选它）（tests/gateway-option.test.ts）
  command-palette.ts         # 命令面板过滤与排序纯逻辑：searchOnly 默认不列、得分（标题全等/开头/「前缀：名字」开头/包含 > 别名 > 散字兜底）、组按最高分排且组内连续、matchedKeyword（tests/command-palette.test.ts）
  stats-insight.ts           # 统计页花费环比 / 会话标题回落纯逻辑；compact/fmtCost 统计页统一数字方言（tests/stats-insight.test.ts）
stats-trend.ts             # 用量页「每日用量」折线的自适应日期轴纯逻辑（折线路径与交互态留在 StatsPage，手绘 SVG 不引图表库）：≤45 天按 MM-DD 均匀抽稀，更久按月首点标「M月」（跨年带「YY年M月」）；天数按 UTC 日界算避开时区/夏令时误差（tests/stats-trend.test.ts）
  usage-activity.ts          # 活跃度热力图纯逻辑：周一开头滚动网格（去年同月 1 日到今天，不翻年；整年网格
                             #   buildYearGrid/yearBounds/future 标记随 2026-10-15 时间窗改口移除）/ 月份标签避让 /
                             #   非零天四分位分档（GitHub 同构）/ streaks（今天宽限，跨年不断档）/ yearStats / 中文日期短语 /
                             #   布局：heatCellPx 9–28 夹紧、整数倍屏按 1/dpr 分档（2026-10-16 单模，rail/wide 三档判定已撤销）；
                             #   口径铁律：着色、活跃、streak 恒只算非 internal（official 计入），着色量=四类合计（tests/usage-activity.test.ts）
  gateway-balance.ts         # 网关余额卡纯逻辑：主机命中 / 站点币种金额 / 已用百分比 /
                             #   聊天底栏钱包浮层明细 walletPopoverDetail（站点域名、累计已用、密钥额度、到期）+ walletUpdatedAgo /
                             #   大数字拆币种符号 splitBalanceAmount（整串 2xl 头重脚轻、tokens 更长）/
                             #   同站账户合并 groupWalletAccounts（**分组键 = origin + account，不能只按
                             #   origin**：同站两个账户必须分开；认不出账户的行并进本站第一组不丢行）+
                             #   walletAccountTitle（单网关用网关名，多网关/并排时标「站点 · 账户」）+
                             #   walletTokenQuota（三条分支合一：token 数据 > billing 提升值 > null；
                             #   **回落提升值必须带 source !== "wallet"**，否则拿钱包余额冒充密钥额度）+
                             #   walletExpirySoon（只有临近/已过期才在卡面露到期，0 = 无到期不算 1970）+
                             #   walletUnlimitedLine（不限额度也要把已用说出来）+
                             #   walletUnlimitedFill（开口条：同卡已用的 log1p 比，最长停在 95，已用 ≤ 0 不画）
                             #   （tests/gateway-balance.test.ts；与 gateway_balance.rs WALLET_HOSTS 双端镜像）
  quota-swipe.ts             # 订阅余量 / 网关余额卡收起态 GPU 连续轮播滑切（useQuotaSwipe，2026-10-31；2026-11-25 流畅度重构）：
                             #   containerRef 挂原生非被动 wheel 监听（{ passive: false } + preventDefault 防 WKWebView 横向回弹打架），
                             #   trackRef 为全量收起卡片横排轨道，rAF 合并写同构 translate3d(calc(-idx*100% + px))，零 opacity 闪灭；
                             #   手势判定在 plan-quota planWheelStep；含 mergePartialPlanRows（渐进结果原地刷新缓存行）与 carouselDragOffset；减弱动态效果时只切不动
  plan-quota.ts              # 订阅余量卡纯逻辑（用量页，与 gateway-balance.ts 并排的第二张卡）：
                             #   供应商显示名/切换标签/窗口名/重置倒计时/重置卡；
                             #   含本机轻量筛选与排序偏好（QuotaDisplayPrefs / applyQuotaDisplayPrefs / toggleQuotaHidden / moveQuotaOrder，全部隐藏时防呆保留）；
  official-accounts.ts       # 多官方账号前端纯逻辑（2026-11-21，tests/official-accounts.test.ts）：supportsMultiOfficial（Claude/Codex/Antigravity）、
                             #   needsRelayOnSameAgentSwitch（跨官方号或跨隔离目录必须走接力简报而非原 session_id 直连）、
                             #   isQuotaExhaustedError / isPlanRowExhausted / pickAlternateAccountForLimit（满额轻提示条自动推荐同厂剩余最多未满账号）
                             #   **双窗同构**（2026-09-21）：最紧的窗口走大数字 + 通栏粗条，另一窗收成一行
                             #   （名称 + 随行拉长的条 + 百分比贴条尾 + 绝对值 + 倒计时；条与密钥行共用，见 StatsPage SecondaryUsageTrack），
                             #   最紧的窗口排第一（planWindowsByTightness / planPrimaryWindowIndex，并列取靠前者）——
                             #   本机实测 5 小时 0%、周 100%，固定锚 5 小时会把爆掉的周额度藏住；
                             #   planResetRemain：卡面只写「还有 28 小时 51 分」，时刻放悬停（formatResetPoint）；
                             #   quotaTone：分档 → 条/数字同一套颜色令牌（正常档**不着色**，一片彩字反而看不出该管哪个）；
                             #   绝对值走 formatQuotaPoints（手写千分位）+ planRemainingQuotaPair（剩余 / 总量，超发封底 0；
                             #   与 planRemainingPercent / planWindowCaption「5 小时剩余 / 本周剩余」统一按剩余口径展示；
                             #   MiniMax 只回百分比就不显示）；
                             #   重置卡两列平铺不套内卡（auto-fit），名称「5 小时重置卡 / 周重置卡」，
                             #   张数做微型胶囊；期限卡面只写日期，时刻悬停；3 天内/已过期标黄；
                             #   planResetCardHighlight：只给最紧且 ≥90%（剩 ≤10%）的那张按钮上强调色，**不禁用**另一张；
                             #   planWindowUnused：窗口一点没用（剩余 100%）**只劝退，不禁用按钮**——用户拍板 2026-09-21
                             #   「看着劝退吧 不拦截」。落地：①确认框写剩余 X% ②剩余 100% 确认按钮改「仍要用」；
                             #   **重置卡里不写「已用 X%」**（用量已经在上面两个窗口）；
                             #   planLevelLabel 全小写等级首字母大写（智谱实测回 level:"max"）
                             #   （tests/plan-quota.test.ts）
  hotkeys.ts                 # 快捷键组合串纯逻辑 + 页切清单 PAGE_HOTKEY_DEFS（顺序 / 字同侧栏，10-24 重排）+ 新对话 / 在侧栏里选对话 / 聊天↔终端 / 项目助手（⌘J，执行在 assistant-actions toggleProjectAssistant）默认绑定
                             # + globalHotkeyAllowed（Win / Linux 焦点在终端里不抢 Ctrl+N 等）+ FIXED_HOTKEYS（设置页只读列出）
  themes.ts                  # 主题清单单一出处 + isLightTheme() 亮暗判定单一出处 + DEFAULT_THEME_ID（首装琥珀，与 settings.rs 同步）（禁另造判定；
chrome-opacity.ts          # 侧栏/顶栏罩色挡位（CHROME_OPACITIES 0–100 六档，100=主题原样也是缺省、0=全透文字直接压壁纸，由 hint 讲明不硬拦）：挡位数是「各主题罩色基数的倍率」不是不透明度；与 settings.rs KNOWN_CHROME_OPACITIES 白名单镜像（前端加选项 Rust 没跟上会被静默落回默认＝选了没反应）；chromeOpacityScale 只出倍率，42/78/28 基数留在 App.css（--ccode-chrome-scale，App.tsx 写入）；挡位不走滑块——能看清文字的下限只能一档一档比出来（App 与设置页消费；tests/chrome-opacity.test.ts）
                             #   custom / custom-light 不进十四套清单）
  theme-follow.ts            # 主题跟随系统深浅：深浅各记一套（themeDark / themeLight，主题键 = 内置 id 或 card:<色卡 id>），缺省取同名 twin；
                             #   followTarget（系统变了换哪套）/ pickTheme（设置页点选）/ pickThemeNow（顶栏与命令面板点选）/ enableFollow；
                             #   theme 始终是生效值；themeFollowsSystem ↔ settings.rs theme_follows_system 镜像（tests/theme-follow.test.ts）
  motion-pref.ts             # 设置「动态效果」：运行时把样式表里的 prefers-reduced-motion 条件换成恒真 / 恒假（含后加载的样式表），
                             #   prefersReducedMotion() 是脚本动画的唯一判断；主窗、文件查看窗、桌宠各自调用；档位与 settings.rs KNOWN_MOTION 镜像（tests/motion-pref.test.ts）
  theme-swatch.ts            # 设置页主题色卡预览色：从 App.css 源文本抽 rail/canvas/cta/l1，
                             #   禁止临时切 data-theme 再 getComputedStyle（tests/theme-swatch.test.ts）
  custom-theme.ts            # 自定义主题：三色种子派生全套令牌（含热力图四档 OKLCH 梯子）+ 另存色卡列表 + 配色文字导入导出；
                             # paintTheme 把主题与「提高对比度」画到根元素（主窗与文件查看窗共用）
                             # （tests/custom-theme.test.ts）
  profile-copy.ts            # profile 跨 agent 复制纯逻辑
  resume-profile.ts          # 恢复会话的 profile 挑选纯逻辑：codex 内联 provider 会话（rollout 记
                             # model_provider="ccode" 或派生名 ccode-<网关短id>）按网关挑绑定；
                             # openai→官方账号（未登录改网关）；其他名字（客户端 custom 等）只挑网关、不掉进官方；
                             # 软停用（hiddenProfiles）跳过停用项——wishedId 指向停用项同样跳过，全停用时回落含停用项池不拦死
                             # （tests/resume-profile.test.ts）
  combo-field.ts             # 网关库逐模型策略三态（edit/readonly/hidden）纯逻辑（tests/combo-field.test.ts）
  ask-ai.ts                  # 项目区「问 AI」：选 Agent/配置/模型，可设为默认（tests/ask-ai.test.ts）
  ai-profile-choice.ts       # 设置页「AI 专用配置」选项拼装：支持直连网关（gw:<gateway_id>，过滤编程套餐与非对话模型）与 Agent 连接，每个模型各占一项，value 用
                             # 不可见分隔符拼 profile id 与模型名；agentLabel 把内部 id 换展示名（tests/ai-profile-choice.test.ts）
  settings-storage.ts        # 设置「本机占用」卡纯逻辑：按归属分组（Mesa 数据 / 工作副本）、组根 ~ 折叠、相对名、
                             #   总计与「≥」下限标记、快照清理确认文案（tests/settings-storage.test.ts）
  chat-navigation.ts        # 聊天引用与检索纯逻辑：上游 id / 完整内容签名核对引用来源和原文区间，歧义不定位；makeFileQuote 支持右侧文档/代码/PDF 引用；搜索命中覆盖文本与工具块，向前分页保持命中键（tests 同名）
  chat-annotations.ts       # 统一待发批注池纯逻辑与 Zustand 状态库（useChatAnnotationsStore，tests/chat-annotations.test.ts）：统一承接右侧文档/代码/PDF 划选批注与图片原位框选批注，按对话作用域隔离并随 composer-drafts 持久化，提供结构化发送拼装与按文件高亮筛选
  components/ChatSearch.tsx # 活跃聊天搜索条：标明已读取范围、按消息切换命中、按需加载历史，定位交给 ChatSurface / ConversationView
  chat-copy.ts              # 聊天正文按渲染后的样子取纯文本：公式还原 $TeX$（renderMathInto 记的 data-tex）、表格制表符分列、代码块保留缩进、按钮 / 代码块头栏 / data-copy-skip 不带；选区扩到整条公式、整表复制、富文本那份清类名（tests 同名）
  components/ChatSelectionBar.tsx # 选中对话文字时浮在选区上的小条（复制 / 复制 LaTeX / 复制表格 / 引用追问）并接管该对话容器内的 ⌘C；ConversationView 片段末尾挂一个隐形锚认容器（不能夹在虚拟窗口两块占位之间）
  conversation-tools.ts      # 对话按「轮」整理：助手一轮的过程（思考 / 工具调用+结果配对 / 中途说明）收成 turn 段、过程后的正文切成回答；
                             #   turnToolEntries 保留行位置供异常定位；连着的读/搜并成「查阅」，最后一轮进行中（working 或有没回结果的调用）不切回答；时长、收起摘要（tests 同名）
                             # 2026-10-20：调用与结果按 callId 配对（没有 id 退回先后）；turnPlan / planEntries = 计划卡（各家待办参数收成一份，一轮取最后一次）
  tool-activity.ts           # 一次工具调用 → 一行动作（编辑 文件 目录 +N −M / 运行 命令 / 搜索 …）；`activityFile` 给过程行文件名的预览路径 / 根 / 起始行：十家工具名归类、常见参数键取对象、
                             #   Codex 补丁拆文件与脚本模式取 cmd、行级差异 lineDiff、结果状态只看开头（tests/tool-activity.test.ts）
                             # 2026-10-20：commandCategory（借 vibe-kanban）——只读命令（cat / sed -n / rg / ls …）归进查阅，改文件 / 取网页 / 其余照旧算运行；
                             #   unwrapPowerShell 剥 Windows 上 Codex 的 `pwsh.exe -Command '…'` 外壳（chat-channel displayCommand 共用），
                             #   完整 cmdlet 名（Get-Content …）任何时候认、别名（gc / type …）只在确认是 PowerShell 时认
  dep-check.ts               # 依赖体检前端镜像：DTO 判定与 DOM/Tauri 解耦（tests 同名）
  dep-install.tsx            # 依赖一键安装管线 useDepInstall + 日志块 DepInstallLog + 缺 Git 就地安装出口
                             #   GitInstallOffer（改动面板 / 历史浮层 / 开步报错条共用）
  stream-text.ts             # 流式命令输出的 \r 展开（镜像 updater.rs collapse_cr）：后端保留 \r 原样推，
                             #   前端存原文、显示前对全文展开；依赖安装 / CLI 更新 / 字体安装三处日志共用
  windows-shell.ts           # Windows WebView2 默认行为收口纯判定（刷新/打印/查找/后退快捷键、鼠标侧键、默认右键、
                             #   Win11 判定）；挂载在 main-app.tsx 的 boot()，仅 Windows
  gateway-autoconfig.ts      # 一键配置纯逻辑（tests/gateway-autoconfig.test.ts）：型号认厂商 / 取版本号、各家最新旗舰与轻量、
                             #   单厂商网关全配这家 / 聚合网关原厂 CLI 配原厂模型、多厂商行不预选默认；只比版本号，不排厂商名次；
                             #   轻量先看名字、再看同代单价（≤ 旗舰 1/5，后端 usage.rs model_input_prices 给价）
  gateway-draft.ts           # 网关库槽位纯逻辑（gatewayProbeModel / probeCandidateRank 与 profile_validation.rs probe_candidate_rank 双端镜像）：effectiveSlotUrl 主输入跟随/脱离、slotsFollowMaster、firstProbeableSlot
gateway-catalog.ts         # 网关目录刷新合并 mergeGatewayCatalog（GatewayLibrary 消费）：fetch_gateway_catalog 回来的目录只并元数据，逐模型策略（temperature/topP/maxOutputTokens/reasoningEffort）保留未保存的本地值；手工添加的模型（source=user）来源与状态以本地为准不被目录覆盖（tests/gateway-catalog.test.ts）
  goal-review.ts             # 目标验收弹层分组与文案：科研按文献/笔记/数据/论文、工作按文档/表格/幻灯（tests/goal-review.test.ts）
  history-view.ts            # 历史时间线白话翻译层（✓保存进项目/⚙自动保存/◔保存，hash/分支名降为二级）
  step-review.ts             # 科研步骤评审档案闭集 screening/files/acceptance/default；一张审阅壳按类型拼区块（tests/step-review.test.ts）
  step-evidence.ts           # 步骤卡证据徽标纯逻辑：从报告文本解析质量状态与 [待核实]/[待确认] 计数
                             #   （stepEvidenceSummaryOf：未决标记只数稿件正文，审查报告/改动记录里「描述」的不算）
                             # （报告自述，不是系统认证；tests/step-evidence.test.ts）
  review-save-copy.ts        # 科研保存链白话：保存进项目；不是编程合进基准、不是科研验收决定
  kickoff-inputs.ts          # 开步确认弹层「上一步接到的输入」芯片；isDeclaredStepInput 排除已声明输入，不进未登记列表；fulltextGap = 已纳入文献还差多少篇 PDF；
kickoff-launch.ts          # 开工启动挑选纯逻辑：pickKickoffLaunch（指定绑定 > 记忆三元组 > 名册第一条；模型只在同一条连接名单里才沿用记忆值——别家连接的模型名带过来会启动失败）、codingTerminalLaunch（编程开工/进入工作树：项目绑了 Agents 直接拉起 autoStart）、kickoffLaunchLabel；开工项目级记忆 ccode.kickoffLast.<projectRoot>（2026-09-15 B1：与问 AI 的 ccode.askAi 彻底分键、此前两处互相覆写 useDefault；effort 是本次覆盖不入记忆；缺失时只读回落 loadAskAiRemembered 首跑预填不回写）；开工权限档 KickoffPermission / pickKickoffPermission（本项目上次 ask|auto > 本机设置 > auto > ask，完全访问不记）与 ccode.kickoffPerm.<root>（KickoffConfirmDialog / ProjectGroup / CodingProjectView / pipeline-start 消费；tests/kickoff-launch.test.ts）
                             #   unsavedUpstreamSteps：前面哪些步骤（进行中/待评审/有冲突）的产物与本步必读输入重叠、还没保存进项目
                             #   （模式按首个 * 前缀互相覆盖判定，宁多认；tests/kickoff-upstream.test.ts）
  lit-list.ts                # 无流程科研文献/笔记列表：展示名、编号、状态与过滤纯逻辑；pdfLitState + LIT_STATE_LABELS（文件页 PDF 行与资源列表同一套状态词）
  model-switch.ts            # 各 CLI 多模型注入能力表 + 启动栏提示纯逻辑（对应 agent_specs.model_switch）；
                             # runtimeModelSwitch 按连接收窄运行中切模型（Kimi 接口连接只带一个模型，/model 别名换不了）
  titlebar-fit.ts            # 顶栏收纳档位纯逻辑：按整条、右栏、侧栏宽算剩余空间，分 0–3 档
  components/TitlebarFit.tsx # 量顶栏宽度并写 .ccode-titlebar[data-fit]（App 挂），App.css 按档逐级收起文字；不看被收起的内容，避免来回跳
  topbar-quick-actions.ts    # 顶栏右上角可自定义快捷操作纯逻辑与本地同步快照（2026-12-04）：7 项（从手机添加 / 问项目助手 / 命令面板 / 深浅外观 / 切换主题 / 常用提示词 / 隐藏侧栏），默认露出前 3 项，支持开关、排序、全关极简、一键深浅切换目标计算与跨组件 useSyncExternalStore 订阅（tests/topbar-quick-actions.test.ts）
  components/TopbarQuickActions.tsx # 顶栏右上角纯图标快捷操作栏（App 挂，紧邻 #ccode-titlebar-chat-actions 前）：统一 size-7 纯图标钮、手机接收绿点、「问项目助手」多团项目直弹小选单、「切换主题」七列迷你窗口色卡浮层（内置 7 深 7 浅成对对齐 + 跟随系统 + 我的配色，卡下置名无截断无遮挡 tooltip，点击连续试色不弹通知）、任意图标右键就地勾选与排序；与「设置 → 外观 → 顶栏快捷操作」共享快照实时同步
  components/RailPeek.tsx    # 探出完整侧栏（2026-12-21 对齐 Claude 客户端）：图标态 / 完全隐藏时，悬停顶栏左上侧栏图标（140ms）、图标栏项目与对话区（120ms）、隐藏态窗口左边缘（280ms）或按 ⌘0，完整侧栏（主入口 + ProjectTree + 底坞）从窗口最左沿（left=0、顶栏下沿到底边、无空隙）无缝滑出盖在画布之上（App 挂、store.railPeekOpen）；
                             #   放大镜不探出整栏：App 另挂一棵 display:none 的树只托搜索弹层（store.railSearchHost，弹层关了 onSearchClosed 撤）；
                             #   鼠标离开、Esc、点外面或点击左上侧栏图标固定展开时收起；开着菜单、搜索或在改名时离开不收；Esc 返回原焦点；useRailPeekTrigger 管悬停触发并在 pointerDown 时清定时防点击竞态；动画由 data-shown 驱动 transform + opacity（App.css .ccode-rail-peek）
  nav-capsule.ts             # 侧栏三态（展开 / 图标 / 完全隐藏）纯状态迁移与启动形态解析（tests/nav-capsule.test.ts）
  components/WindowControls.tsx # Windows 自绘窗口按钮（最小化/最大化-还原/关闭，46px 宽、关闭悬停红）；仅 Windows 渲染，
components/PdfFigurePeek.tsx  # 沉浸阅读区对照窗（2026-11-05）：PdfContinuousView 渲染、portal 到 body 的整窗浮窗（可拖到笔记 / 对话栏上），把一块页内区域（圈选「钉住对照」）或某张图所在整页（正文 / 笔记点 Fig. N，先滚到图注）按区域单独渲染；几项并存是标签，拖头换位、右下角改大小（记 ccode.readerPeekFloat），窗内 ⌘/Ctrl+滚轮只缩这扇窗；几何纯逻辑在 reader.ts（clampPdfPeekWin 等，tests/reader.test.ts），UI 测试 tests/figure-peek-ui.test.ts；导出 PdfRegionThumb（正文图号悬停小图）
components/ReaderTranslatePanel.tsx  # 沉浸阅读区译文浮窗（2026-11-06 用户选「只留浮窗」，取代右栏原位 + 「译」悬浮球）：挂覆盖层根、只在 PDF 栏里（bounds）；摆位请求 TlPlace（划词选区或原文段外框）换 key 就按 readerTlWinPlace 摆到原文段下方 / 上方；拖表头换位、拖右下角改大小（readerTlCard 记住，双击复位）；Mesa 图标样「译」悬浮球 ReaderTlBall 贴窗左侧与窗一体（拖球或表头一起走，点球收起 / 展开）；表头 原文 / 存进笔记 / 复制 / ⋯（问这段、历史——在窗里列）/ ×（彻底关、连球收掉，PDF 顶栏「译文 N」再开）；onDisplay 报正文摆着哪条供 PDF 标原文段（tests/reader-translate-ui.test.ts）
                             #   App 标题栏与 ReaderOverlay 顶栏（盖住标题栏）各挂一份；对应 Rust lib.rs setup 的 set_decorations(false)
components/ReaderParallelPane.tsx   # 沉浸阅读区「双语对照」译文栏（2026-11-19）：PDF 文档到手逐页切段（pdf-paragraphs）、按 reader-parallel 调度
                                    # 打开文献就翻全文（双语关着时 hidden 只不画）、三批并行、编号行批量协议；两边按段落锚点同步（程序滚动 250ms 静默），PDF 上画段落框经 onMarks 交回；
                                    # 存进笔记 / 问这段 / 重译 / 重试；译文按段落哈希缓存（内存 + 项目 .ccode/reader-translations/，已存的读完才开翻）（tests/reader-parallel-ui.test.ts）
  acceptance-log.ts          # 验收账本文案：kind → 人话（进主仓 ≠ 科学验收）；acceptanceEntryRow = 设置抽屉验收记录一行
                             #   （lit-watch→文献雷达、版本短号进悬浮、系统备注「定时巡检采纳」不重复；AcceptanceLogList 渲染）
  project-context-load.ts    # 启动环境说明拼装：读档案卡和顶层目录（loadProjectContextPack / loadProjectContextPackDetailed）；
                             #   session 包按档案卡对话注入配置分叉（off=空串 / 其余=自动生成，兼容旧 custom 模板渲染），知识读取失败显式标注不伪装为空记忆，超长锁定规则提前返回预算警告；
                             #   sessionOverride 只给设置面板预览用，开对话一律读盘
  project-memory-lifecycle.ts # 项目记忆与规则生命周期纯逻辑（R10）：五类信息边界、五段生命周期分组（本次带入/已确认/待确认/需复核/历史）、6000 字截取省略明细、锁定规则预算评估与六类会话通道 off 模式隔离矩阵（tests/project-memory-panel.test.ts）；affectedArtifactsText 在需复核文件到上限时注明可能还有
  step-kind.ts               # 步骤类型（2026-11-06 流程贯通推到全部模板）：stepKind 按技能槽与专属产物归 search / notes / outline / clean / design / experiment / analysis /
                             #   writing / final / other；ROUND_CLAUSE 回头 / 跟进开场话按类补的做法、chainDefaultOff（实验默认不进链）（tests/step-kind.test.ts）
  notes-progress.ts          # 精读进度：notes/index.json 按 reviewStatus=reviewed（旧索引的 done/read 同义）数已写笔记、按 fulltextStatus 分全文/仅摘要，
                             #   outlineProgress（「定框架记录」答了几问、「覆盖检查」薄几节）与 sectionTableRows（按 ## 标题取表格行，补料单预填共用）；
                             #   StepFlow 精读步「AI 干活」行下一行进度（工作区优先、项目根兜底）；spotCheckPicks =
                             #   「抽查 3 篇笔记」三篇候选（全文/仅摘要各取中间一篇再从尾部补，确定性，带 included.json id；tests/notes-progress.test.ts）；
                             #   searchProgress = 检索步篇数（included.json：纳入/待确认/有 pdf 字段算已有全文）、figurePlan = 大纲用图计划
                             #   （outline.md「拼 图N」去重 +「仅引用 [@键] Fig」+ 表计划「表 N（」去重，技能样例里的「凑不成则仅引用」与「附表」不算），StepFlow LedgerCountLine 显示；
                             #   outline.md 不在台账白名单（白名单同时管写回），走 read_file_preview 只读；
                             #   excludedIncludedIds：included.json 里 decision=excluded 的篇不进进度分母
  draft-check.ts             # 初稿 / 定稿核对（2026-11-11）：主稿 ↔ 引文库 / 纳入清单 / 笔记索引 / figures / sections.json / 写作规范 / 大纲 → 核验项（checker=mesa）；
                             #   键解析、库里重复键、标题编号、图表编号、图注出处移植自 cite_check.py / ms_check.py，规则一致（tests/draft-check.test.ts 跑脚本对照）；
                             #   pickManuscript 支持 manuscript/、proposal/、chapters/、submission/formatted.md、analysis-report.md 及论文大纲 manuscript/outline.md，supersededWritingIds 去掉写作扫描里同一件事
  step-checks.ts             # 其余科研步骤与跨步台账的 Mesa 核对（2026-11-14）：检索 included.json 结构/重号、数据登记与清洗台账及 same-ids 对账、实验设计与执行矩阵/manifest 对账、
                             #   结果分析 JSON/manifest/断链图、返修意见编号对账、verification-decisions 待裁决、numbers.json 数字追溯与 CI 算术自洽（tests/step-checks.test.ts 跑脚本对照）
  notes-check.ts             # 精读核对（2026-11-11）：笔记索引 ↔ 笔记文件 / 引文库 / 纳入清单 / 抽取表 / 速读表对不上的 → 核验项（checker=mesa，只拦下 / 待你判断）；
                             #   完整笔记按八段标题数（FULL_NOTE_MIN=6）且排除阅读区空骨架（isUntouchedNote）与雷达日常笔记，「写完了」用 notes-progress isReviewedRow 同一份判断（tests/notes-check.test.ts）
  outline-check.ts           # 大纲核对（2026-11-11 综述回路三期）：outline.md + 笔记索引 + 引文库 + 纳入清单 → 覆盖检查每节 Mesa 数的可写正文 / 仅线索 / 最新年份
                             #   （与 AI 写的并排）与核验项（键不在引文库、引了已排除的 = 拦下；分档与笔记不符、重复列键、同块子图两用、拼图用了综述的图（reviewKeys 按 kind=review）、篇数对不上 = 待你判断；不出通过，
                             #   checker=mesa）；outlineThinStatus = 步骤卡「薄 n 节 / 补料已到」；mergeMesaChecks 把核对项排进核验清单前面并去重脚本同类错项。只算不读文件（tests/outline-check.test.ts）
  evidence-question-matrix.ts # 按研究问题聚合支持、反例、不可比较与信息不足，合并同数据集并限制低证据主张自动起草（R44 / V44A / V44B）（tests/evidence-question-matrix.test.ts）
  writing-draft.ts          # 综述试写与逐节/批量统稿候选门禁：保留证据条件与来源版本，材料变化只停相关章节，超范围、无效引用和字数不足不自动采纳（R45 / V45A / V45B）（tests/writing-draft.test.ts）
  writing-draft-gate.ts      # 写作审阅端读取真实大纲、试写稿、纳排与全文定位，构造逐节版本，提交作者校准及保存前封存；Rust 合并守卫在 workspaces/writing_gate.rs
  spot-check.ts              # 抽查核对档纯逻辑：SpotCheckSession（readerReq.spotCheck 外形）、问题单按 base 记 localStorage、
                             #   spotCheckFocus 每篇要看什么、buildSpotCheckPrompt 交回这一步 AI 的消息（按篇分组带出处，tests/spot-check.test.ts）
  structured-reading-review.ts # 从 Markdown 小节、表格与键值行提取结构化精读字段，保留缺失五态、来源版本、定位、一手全文判定与纠偏范围（R43）（tests/structured-reading-review.test.ts）
  stepper-status.ts          # 步进器圆下状态小字的文案与色（待开始/检查中不写，进行中按终端注意力细分等你确认/等你查看；最近一次运行出错且没人在干活写「出错了」、原因放 title；
                             #   已完成后上游又保存过（WorkspaceDto.staleUpstream）写橙字「待跟进」，只提醒不阻断；
                             #   ProjectGroup 状态带唯一出处，tests/stepper-status.test.ts）
  cross-review.ts            # 跨厂商复核（2026-11-02）：一等 Agent 名单（镜像 agent_specs.rs TIER1_AGENTS，测试逐字比对）、modelFamily / producerFamilies（按模型族判「另一家」）、reviewerOptions（连接 × 模型全部可选项，标同模型族与维护级）、pickCrossReviewer（默认挑哪一个）、复核标签键与首条指令（tests/cross-review.test.ts）
  consult.ts                 # 研讨纯逻辑（2026-11-11）：DTO 类型、INSPECT_AGENTS（镜像 consult.rs）、memberOptions（能看项目按 CLI 外壳定）、pickDefaultMembers（先保证模型族不同）、memberNames（按模型族起名，同族加短模型名）、pickExpertOption（请专家进研讨默认用哪条连接：成员页绑过的优先，否则不同家且能看项目）、contrastRows / round1Revealed / toProjectRel / estimateCost / adoptionReason（提升到研究档案的依据）/ workbenchLiveConsults + liveConsultState（工作台露出）/ stepConsultQuestion（步骤卡预填问题，列没答的决策项）/ discussCarryText（结论带回商量放进输入框的一段）/ initialConsultRoot + isScratchConsult（不放项目的研讨记在随手聊目录，2026-11-24）（tests/consult.test.ts）
  research-profile.ts        # 研究档案纯逻辑（有效条目按分类分组、生效状态、分类例句、文献总表筛选，tests/research-profile.test.ts）
  research-record.ts         # 研究记录面板纯逻辑（运行一行的写法、三个导出的按钮与说明，tests/research-record.test.ts）
  research-delivery-quality.ts # 成果质量三态（运行/核验/采纳）与五档交付复现清单（附原件/仅哈希/仅属性/缺失/跳过）展示及离线目录差异回溯纯逻辑（R36，tests/research-quality.test.ts）
  research-signoff.ts        # 唯一签字台与右栏科研模块纯逻辑（M1b，2026-12-14，tests/research-signoff.test.ts）：转出 review-lock.ts 统一 SignoffTargetLock、R12 保存后待获取文献台账锚定项目根（isStepSavedToRoot）与步骤采纳四态展示（deriveStepAdoptionDisplay 区分已采纳与归档未采纳）、同屏单挂载互锁、批量返工单、侧边带回意见格式化与收件箱「待你签」计数
  research-signoff-request.ts # 「去审阅」唯一入口（tests/research-signoff-target-ui.test.ts）：requestResearchSignoff 带项目与步骤/工作区打开右栏科研模块签字页，请求存 60 秒等签字台取用；resolveSignoffStep 按工作区路径→工作区名→步骤名认步骤
  use-research-review-session.ts # 科研工作区统一审阅会话 Hook（T12，WorkspaceReviewView 唯一消费者）：固化审阅锁与候选版本序号、后台只读探测实时漂移（probe_candidate_live）与重新核验、读写项目根结构化批注并自动跑文件变更重定位、双目标附言草稿隔离、relay_prepare 最小交接简报单次缓存与现有退回通道防重投递
  research-checklist.ts      # 科研主对话「清单」事项组派生与顶部异常单行提示纯逻辑（T03/T05，2026-12-15，tests/research-checklist.test.ts）：固定按检索步定位台账读源与 R12 写根、同源计算纳入/全文/仅摘要/缺全文/待确认/待审成果及分隔线前待获取条目列表、显式保留读取与语法失败态，以及限流票据/活跃或异常长作业/隔离需确认单行提示判定
  use-research-checklist.ts  # 科研主对话「清单」按项目去重加载与订阅 Hook（T03/T05，2026-12-15，tests/research-main-chat-baseline.test.ts）：顶栏「清单 n」与右栏「任务与清单」共享同一份快照缓存，合并同项目并发请求并丢弃迟到响应，在清单写入、inst-papers-changed、对话运行结束等时机自动重算，并提供 requestResearchPaneTab 一击切回「任务与清单」子页签
  use-paywall-list.ts        # 待获取全文清单状态、快照缓存、期刊影响因子查询、仅摘要文件落盘（调 set_fetch_abstract_only 读写 [仅摘要] 前缀并只读兼容旧 localStorage）、拖入/关联 PDF 匹配与滚动焦点记忆 Hook（T04b/T05，2026-12-15）：提供 loadPaywallTarget 实时检索步定位、按代次丢弃跨项目迟到响应及写入前目标重验
  use-zotero-import.ts       # Zotero 只读进料与本地目录/题录导入共用状态动作 Hook（T07，2026-12-16，tests/research-main-chat-import-ui.test.ts）：统一封装探测、选数据目录与链接附件基目录、整库范围确认、导入后基于磁盘最新配置的 CAS 步骤工具适配（至多重试 3 次，绝不回写导入前旧快照）、逐步记录 TASK.md 同步成败并支持仅对失败步或未完成同步单独重试，以及本地目录只读资源发现登记与检索结果文件导入
  drag-drop-arbitration.ts   # 窗口级整窗拖放独占仲裁纯逻辑（T04b，2026-12-15，tests/drag-drop-arbitration.test.ts）：上层大窗打开期间通过 claimExclusiveDragDrop 声明独占其命中区域，ChatSurface / TerminalView / ProjectFilesView / HumanTasksList / PaywallListBody 五处监听经 canHandleDragDrop 统一仲裁，避免大窗拖入 PDF 同时落入底层聊天附件栏
  workspace-flow.ts          # 唯一工作空间入口路由、首开引导卡、0-token 惰性回执卡、智能续聊/新开建议与书面交接单格式化（M2a-2，2026-12-14，tests/workspace-flow.test.ts）
  host-jobs.ts               # M4a 本机长跑托管协议类型、退出弹窗分列文案与状态徽章/停机守卫纯逻辑（2026-12-15，tests/host-jobs.test.ts）
  space-layout.ts            # 运行页空间 1/2/3 栏自适应布局（支持 SpaceViewMode auto/list/multi，手动选列表或多栏优先、窗口宽度仅在 auto 决定）、列表↔多栏无损切换（R08/R13）、待评审只读卡（R07）、三级破缓存标注、盲审对照卡与改档原子判定调用（M2b/T15，tests/space-layout.test.ts、tests/research-collab-desk-layout-ui.test.ts）
  research-checks.ts         # 核验清单纯逻辑（research_checks_read 的 DTO、三档分组顺序、按钮文案、位置 / 摘录写法、checkConsultSeed（待你判断一条带进研讨的问题与材料）；不汇总打分，tests/research-checks.test.ts）
  research-report.ts         # 研究报告节抽取/相对路径解析（只认显式报告节，不认 TASK 指令或推断结论）
  research-report-load.ts    # 研究文件读取：readResearchFile（256 KB 预览通道）/ readResearchLedger·saveResearchLedger；loadOutlineCheck / outlineThinWithNotes 给大纲核对取数，loadNotesCheck 给精读核对取数，loadDraftCheck / loadStepMesaChecks 给其余各步 Mesa 核对统一取数
                             #   （纳入清单、待获取、RIS、笔记索引、引文库整份读写，见 fs_tree.rs 台账白名单）+ 报告扫描
                             #   + 全文篇数对照 papers/：searchCountLineWithFiles / missingToFetchWithFiles（经 to_fetch_progress，
                             #   步骤卡、评审清单两处同一口径，台账 pdf 字段只在脚本跑时写、不能单靠它）
  screening-review.ts        # 检索/筛选评审主面：计数/待拍板/筛选决定、表默认 pending、文件分组；included.md/json 不与表并列摊 diff；
                             #   IncludedRecord.kind（综述回路三期，只在 json、不进 RIS）；patchIncludedKind 只动 kind；KIND_LABEL / nextKind
                             #   displayCitationTitle 只改清单显示（苹果字符、拆开的化学式），不回写 json
                             # 移出：notePathForRecord / bibMentionsRecord 只提示不删；
                             # 接口缓存、脚本、.gitignore 进「过程」，不进非 Git 产物清单；
                             # pendingConfirmCleared = 有篇且无 pending，步骤卡据此自动勾「核对待确认篇目」（tests/screening-review.test.ts）
                             # risBody / includedMdLine 与检索步脚本 lit_records.py 的 ris_block / md_line 同一拼法（双端镜像，
                             #   tests/lit-records.test.ts 逐条比对）；「待补」不进任何 RIS 标签（filled）
  screening-calibration.ts   # 试筛校准，读取纳入清单真实字段、去重依据与全文核对结果，按类别取代表样本并保护人工排除（R42）（tests/screening-calibration.test.ts）
  review-file-groups.ts      # 精读/写作评审文件分组：笔记/稿件/引文/待获取/过程（tests/review-file-groups.test.ts）
  closeout-pack.ts           # 项目卡完结清单：最终稿 / 源稿 / 图 / 文献 / 核对 / 笔记（tests/closeout-pack.test.ts）；
                             #   索引里没有的笔记（沉浸阅读建的）按 list_paper_notes 来源行配 PDF、题名取 PDF 文件名
  research-tool-fields.ts    # 科研工具字段表 / 默认值 / 档案卡键读写与 readableResearchToolSetting（机器键→界面说法）；纯模块不引
                             #   React / Tauri，上下文包从这里取，research-tools.ts 原样转出
  research-tools.ts          # 科研工具注入 withResearchTools；researchToolStageOutputs 给开工提醒的分阶段文件（与挂载同一份表）；定稿步同时挂 output/endnote.docx 与 output/zotero.docx（LaTeX 不挂）；
                             #   示意图默认「图纸」（illustration=schematic）：实验设计 / 方法步挂 schematic-forge（只挂技能、不设必需）；
                             #   实验方式 experiment=lab（2026-11-07）：问在设计步，设计与执行两步追加实验室合同节、执行步加协议 / 处理规则产物与两项人工事项
  skill-contracts.ts         # 用户用自己的技能顶替内置技能后，任务书补的一节「换了技能后仍照着写的格式」：界面与下一步按字面读的表头、小节、字段，和要跑的内置检查脚本；内置照旧时不出现（tests/skill-contracts.test.ts 与内置技能逐字核对）
  skill-slots.ts             # 技能位单一出处：{skill:锚名} 占位解析（provides 优先、名字兜底）、行为键判定、provides 映射 hook；锚名闭集见 pipeline.md（tests/skill-slots.test.ts）
                             # 域稿不再挂成定稿步人工事项（入口在完结文件，2026-10-24）；老档案的域稿行不挂文献库同步按钮；来源只认 lit_source
  review-decisions.ts        # 审查报告 R/S 与待核实 V 的拆条、接受/拒绝/修改写回、点完后的继续提示；哪一行算条目开头与后端 decision_list.rs 共读 tests/fixtures/review-item-heads.json
  handback-tasks.ts          # AI 写好、人来填再交回的人工事项（转载许可清单、投稿声明）：按标题认，给「打开」「交给 AI」与交回的话
  handback-files.ts          # 上面两份文件的结构化读写：许可清单表格逐行拆、只改状态格；投稿声明按 ## 分节，空节写回「待填」
                             # （tests/review-decisions.test.ts）
  academic-mcp.ts            # 检索步「配置学术检索 MCP」：预设名、登录注入；登录态由 academic_mcp_login_status 回一句现状（tests/academic-mcp.test.ts）
  session-filter.ts          # 对话页筛选纯逻辑 + 列表行项目名 sessionProjectLabel（Claude 编码目录名经 claudeProjectDirName 认回项目；tests/session-filter.test.ts）；
                             #   PROJECT_SESSION_EXCLUDE_HINTS = 侧栏 / 工作台 / 任务卡不列的按钮拉起会话（问 AI、沉浸阅读），接力简报 2026-10-24 起照列
  session-search.ts          # 对话搜索纯逻辑：分词、元数据即时过滤、正文命中合并排序；parseSearchQuery 与后端 parse_query
                             #   共读 tests/fixtures/session-search-query.json（改语法先改夹具，两边测试都要绿）
  session-slim.ts            # 会话瘦身纯逻辑（撞网关 413）：提示条/菜单项出现条件、拦路原因（Mesa 终端在跑 / 最近一分钟有写入）、瘦身后体积预告、结果文案（tests/session-slim.test.ts）
  session-transfer.ts        # 会话导入向导纯逻辑：状态文案、目标目录预填、可否执行
  ledger-commit.ts           # 已保存步骤在项目根改清单（纳入 / 移出 / 类型 / 待获取）后统一提交：invoke commit_project_ledger，只认 papers/ 六个清单文件，失败只报不撤（tests/ledger-commit.test.ts）
  step-loop.ts               # 综述回路二期纯逻辑：补料轮 / 跟进轮开场指令（补料单原文写进指令；isSearch / 精读由调用方按技能槽判，引擎不认识检索）、
                             #   coverageReworkDrafts / groupCoverageDrafts：大纲覆盖检查薄节 → 补料单预填（补检→检索、补读→精读）
                             #   notesFollowupIds（纳入里没写完笔记的 id）、followupFiles（剔 .ccode 与积累台账）、轮次起因说法、可退回的上游、
                             #   manuscriptMergePair / followupDiffLines：跟进时给出上游改动的起止提交，稿子接稿子的步骤交给 merge-upstream 按句并、
                             #   latestNote / withLatestNote 开场话尾附「新并进来的文件」、chainNext / chainWhere 补料链下一步谁跟进（2026-11-06 流程贯通）、reworkPath（步进器卡底部补料链那一行）/ reworkWaiting（发单步骤写「等补料」）、
                             #   catchUpProbes / catchUpPrompt：精读补读轮（索引里没全文的篇 → to_fetch_progress 对 papers/，2026-11-10）、
                             #   searchRefreshHint / searchRefreshDraft 定稿前更新检索的入口判定与补料单预填、commentsPrompt / commentReworkDrafts 意见回流（2026-11-07）（tests/step-loop.test.ts）
  step-round.ts              # 在某一步「开一轮」的共同编排（2026-11-06 流程贯通）：pickStepWorkspace / ensureActive（恢复）/ assertRoundable（在忙、有没保存产出不叠一轮）/
                             #   boundStepLaunch / launchRound / recordRound / litKind；sendReworkRound = 退回补料整条路（步骤卡、项目助手补料单共用）。调 invoke，无单测
  step-latest.ts             # 开一轮前并入项目最新内容（流程贯通 §3）：bringLatest = 落后才并（health.behind + workspace_incoming）→ AI 在忙报错 →
                             #   commitLeftovers 问没提交的 → syncStep；继续 / 新开一轮 / 补料 / 跟进 / 评审退回修改 / 项目助手派活共用（调 invoke，无单测）
  step-decisions.ts          # 决策项：答案落任务书草稿固定小节；isTaskMdStub = 空/仅决策/仅评审沉淀不算可执行正文，resolveTaskMdSource 走模板拼装并接沉淀（decisionGate/orderedAnswers/parseDecisions，tests/step-decisions.test.ts）
  terminal-resume.ts         # 终端会话恢复的标签复用与配置挑选纯逻辑（2026-09-08 审计修复）；接着聊用会话自己的连接 resumeProfileChoice、
                             # 模型在连接名单里才带 resumeModelChoice、最近一分钟的写入是不是 Mesa 自己刚停掉的 lastWriteIsMesas（2026-10-24）
  terminal-view-types.ts     # TerminalView 对外共享的状态与动作接口定义（自 TerminalView.tsx 原样外抽并重导出）：TabStatus、FocusTabActions、LaunchPickState、RelayPickState、RelayPrepareDto、SessionLinkState、ConnIssueState、QuotaLimitHint 等
  unmount-guard.ts           # 卸载收尾推一拍（deferUnlessRemounted）：开发热更新 / StrictMode 拆了又挂上的不算关标签，不杀进程（2026-11-28，tests/unmount-guard.test.ts）
  terminal-geometry.ts       # 启动前收不收栏、没量到格子就不起进程、起来之后谁可以改行列
  terminal-renderer.ts       # 用哪种渲染器：设置「终端渲染」（自动 = WebGL，两个平台同；只有「兼容（DOM）」不走）；
                             # webglLetterSpacing = WebGL 单元格宽就近取整的补位（tests/terminal-renderer.test.ts）
  store.ts                   # zustand 状态。applyTheme 同步原生窗口外观；Windows 上同时把整窗 Mica 切到 micaDark/micaLight
src-tauri/
  build.rs                   # 构建脚本：mesa_helper 占位、tauri-build；MSVC 下应用 manifest 改由链接器嵌进
                             #   所有链接产物（含 lib 测试 exe，否则 cargo test 报 0xc0000139），别退回 tauri_build::build()
  windows-app-manifest.xml   # Windows 应用 manifest（Common-Controls 6.0，与 tauri-build 默认相同），build.rs 交给链接器
src-tauri/src/
  （大模块的单元测试在同名目录下：sessions/、agents/、projects/、workspaces/、global_config/、usage/、runs/、skills/、scheduler/
   里的 tests.rs 等（2026-11-07 从主文件搬出，主文件只留 `#[cfg(test)] mod tests;`）；这些模块新增测试写进对应文件，不再往主文件里塞）
  agent_specs.rs             # 各家原生分叉参数 fork（ForkSpec，2026-10-31，matrix「原生分叉」表；pty_spawn 的 forkSessionId 用）；
                             # agent_config_root_with：各家用户级配置目录唯一解析（搬迁变量；GEMINI_CLI_HOME 顶替家目录），设为全局 / MCP / 技能同源；
                             # AgentSpec 中央注册表：一个 CLI 一张规格（detect/launch_plan/env/技能分发/安装更新/官方账号 login/readonly_args 只读模式参数/permission_args 原生权限档（聊天权限徽标，agents::permission_launch_args）/
                             #   model_switch 运行中切模型（claude/gemini/kimi/grok 带参直切；codex/opencode 唤选择器——两家 CLI 无带参直切：
                             #   codex /model 无内联参数（源码 supports_inline_args 不含 Model）、opencode /models run 无参，2026-09-15 实证；
                             #   状态栏 picker 档点芯片即唤选择器、不摆模型假菜单）与
                             #   effort_levels 思考档槽位（claude /effort 五档、kimi on/off、qwen 0.22.0
                             #   /effort 五档实证；codex 待实机）；
                             #   能力表三字段 fail-loud（原因即用户可见文案，后端报错与前端置灰同源）：
                             #   set_global（cursor 不支持）/ mcp_write（十家全部支持）/
                             #   skill_dist（cursor/grok 强制 copy）——global_config/mcp.rs/skills.rs 全部改查表，
                             #   前端经 agent_capabilities command 读表置灰）；
                             #   请求策略通道表 request_policy_support（逐字段按入口记账：
                             #   inject=启动注入 / persist=仅设为全局 / tui=仅会话内命令 / unsupported / unknown；
                             #   只认二进制/配置 schema 实证，调研录 matrix §9 第 8 条；agents.rs
                             #   apply_request_policy_env 按表注入启动 env，未实证一律不注）；
                             #   resolve_binary 兜底候选目录 binary_candidate_dirs 同在本模块（macOS 含 /Library/TeX/texbin、/Applications/quarto/bin；Linux /opt/quarto/bin；Windows Program Files\Quarto\bin）
  ask_aside.rs               # 问它一句 / 侧边提问（不打断，2026-11-11 起；2026-11-25 扩展聊天页与全 10 家 Agent；2026-12-01 接入流式步骤/取消与 Codex 常驻 app-server 无落盘分叉；2026-12-07 补齐 include_parent_context 独立快问与按主会话 0600 脱敏持久化）：chat_ask_aside / chat_ask_aside_cancel 共用 execute_aside——
                             #   include_parent_context=false 时走 execute_aside_standalone（跳过分叉与主对话副本，仅送侧聊历史与当前问题，how="standalone"）；
                             #   include_parent_context=true 时 Claude Code 经 ai::with_fork_session 原生分叉只读回答（不落盘），运行中的 Codex 优先复用主对话常驻 app-server 走 thread/fork (ephemeral + read-only + approvalPolicy=never)，已关闭 Codex / Kimi / Grok 走同家只读记忆副本，其余 6 家借项目助手/默认只读连接读脱敏副本代答（无只读 CLI 时回落纯文本按记录答）；
                             #   aside_threads_load / aside_threads_save / aside_threads_delete 将非空侧边线程按 session_key SHA-256 存入 config_root/aside-threads/*.json（0600 原子写 + 出入站脱敏 + 256 KB 上限 + 空列表自动删文件，主会话删除时经 delete_persisted_threads_for_session 同步清理）；fork_real_run 真跑钉住原会话不变
  desk_broker.rs             # 多栏协作桌本机回环指挥代理（2026-12-09，设计稿 docs/design-collab-desk.md）：仅绑 `127.0.0.1:0` + 每栏独立作用域 Bearer 令牌（`MESA_DESK_TOKEN` 仅注进对应子进程，0600 `<config_root>/desk-broker.json` 只落唤醒专用 `wakeToken`，退出即清）；同步等待目标真实会话完成并回传脱敏回复与 `GIT_OPTIONAL_LOCKS=0` 改动摘要；硬守指挥权、禁自发、目标忙碌/待批防撞车、暂停门控、放行/自动双档与硬轮次上限；推送脱敏 `desk:history-entry` 往来记录；提供 async+spawn_blocking 命令（desk_sync_state / desk_approve_delivery / desk_reject_delivery / desk_complete_delivery / desk_stop_all 等）
  desk_broker/auth.rs        # 协作桌每栏作用域身份与授权令牌登记表（2026-12-14）：绑定栏位、Run、执行代次、协作桌号、授权修订号、允许操作与目标；重开立即吊销旧代次令牌，服务端彻底无视客户端自报请求头
  desk_broker/adjudication.rs # 协作桌成员状态兼容表、R07 待评审只读卡、R09 后端改档原子判定与三级破缓存标注、R08/R13 过期同步拒绝、盲审隔离屏障与短轮询提醒（M2b，2026-12-14）
  desk_broker/cli.rs         # `mesa_helper desk list|read|send|ask|answer` 子命令客户端（标准库直连 `127.0.0.1`，读取 `MESA_DESK_TOKEN` 鉴权，不受系统代理干扰）
  desk_broker/http.rs        # 协作桌本机回环 HTTP 路由（`/list`、`/read`、`/send`、`/ask`、`/answer` 与统一栏位状态文案，自 desk_broker.rs 拆出）
  desk_broker/persistence.rs # 协作桌在途派活单 `0600` 落盘持久化（`<config_root>/desk-deliveries.json`）、关窗/重启后的合并恢复重派与收桌决策纪要按需脱敏保存（`desk_save_summary_note`）
  desk_broker/questions.rs   # 协作桌同伴中途提问与卡壳上报通道（`desk ask` / `desk answer` + `desk_answer_question`，含密钥硬拒收、每任务 3 次提问上限与超时转异步补投）
  desk_broker/review.rs      # 独立会审本体、目标任务书与发起基线 `revision` 绑定（旧记录缺字段兼容按「不针对任务书」读）、意见台账（first_valid_wins 去重、阶段推进后迟到、中断缺席且丢弃半截残留、单席失败 retry_reset 递增 attempt）、有限意见/部分意见与禁声称共识硬护栏、结构化结果卡（含已采纳建议版本映射）及项目根 `.ccode/local/independent-reviews.json` 脱敏持久化命令（T16a / T16b / R25，验收 A35、A36、V25A、V25B）
  desk_broker/review_barrier.rs # 独立会审运行期内存首轮盲审隔离屏障（拦截用户授权前跨栏互读及主持转发同伴意见）、评审席固定只读改档拒绝与协作桌统一送达入队/撤回桥接（T16a，自 desk_broker/review.rs 拆出）
  desk_broker/review_integrity.rs # 独立会审盲审隔离诚实度核验（检测共享会话历史、共享可写目录、无法强制硬隔离与底层同模型族相关性并诚实降级剥离冒称严格盲审字样）与部分意见覆盖标签推导（R25，自 desk_broker/review.rs 拆出）
  desk_broker/review_launch_guard.rs # 独立会审批准校验、持久关联先行落盘（`.ccode/local/review-launch-associations.json`）与跨端（桌面 / 手机工作台）持锁原子单次启动守卫（`independent_review_claim_and_launch` / `independent_review_lookup_association`，R50 / V50A、V50B、I08–I10）
  desk_broker/auto_collab.rs # 项目级手动 / 建议 / 受限自动协作的七要素授权、固定连接与预算判定；未知报价、范围扩大、到期、超轮次、撤销和停止统一安全暂停并保留活动记录（R53 / V53A、V53B、I18–I20）
  desk_broker/review_reconcile.rs # 独立会审执行期磁盘重读对账（`independent_review_reconcile_execution`）、跨重启首轮盲审隔离恢复与按 `(slotId, attempt)` 尝试号门控的事件入账及单席故障重试（`independent_review_record_attempt_event` / `independent_review_retry_seat`，R51 / V51A、V51B、I11–I13）
  outline_claim_decisions.rs # 核对活跃大纲、逐论断引用、早期笔记索引与正式纳入清单；确认论断前核对配对原文，双端约定见 evidence-question-matrix.ts（R44 / V44B）
  desk_broker/support.rs     # 协作桌只读 Git 改动与零子进程 `.git/HEAD` 分支识别、栏位解析、脱敏历史事件构造与 HTTP 辅助
  review_writeback.rs        # 独立会审结构化修改解析（仅解析台账已计入的首轮正式意见中的 `mesa-task-edits` 块，与 `task_drafts` 共用字段校验并保持稳定建议 ID）、写回预览（基线 `revision` 变更检测与历史快照差异、可应用/冲突各原因/已采纳逐条权威判定）及单次 CAS 锁内写回任务书草稿（拒绝部分写入，记 `review` 来源快照支持撤销，不触碰模型提议 `.json`，全链路出站脱敏）（T16b，验收 A36）
  desk_broker/auto_collab/dispatch.rs # 持锁领取逐席请求，按授权发送选段，结算已发请求并写入独立会审与活动台账。
  desk_broker/auto_collab/followup.rs # 原会话单席追问按材料版本、固定连接和本次报价预览复核。持锁领取后仅投递目标席，回执写回同一会审台账。
  desk_broker/mobile_review.rs # 手机工作台独立会审查询、预览、受控发起与撤销服务（A04）：强制绑定已登记项目与 `source=phone`/`selected_excerpts`，复用桌面同一预览、`.ccode/local/review-launch.lock` 领取守卫与撤销止损，出站连接与回执严格脱敏。
  unified_delivery.rs        # 跨会话消息统一身份（messageId + 发送方 + 接收方 + 唯一通道 `desk` / `project_mail`）与单通道送达状态机（待放行 / 已送达 / 未送达 + 脱敏原因 / 已撤回）：同协作桌成员只走桌内投递、否则同项目走项目内传话，按 messageId 幂等防双发，送达失败明确标 `undelivered` 且绝不改走另一通道重发，撤回同步联动 `mail-state.json`（T16a）
  peek/coord.rs              # 同项目多对话文件领地登记（`mesa_helper peek claim`，落盘 `.ccode/local/peer-claims.json`）与跨工作树/同目录文件撞车快照（`project_peer_coord_snapshot`，单对话零 Git 子进程直返）
  agent_dispatch.rs          # 跨 Agent 统一派活单公共内核（2026-12-09）：统一收敛协作桌 `desk`、同项目留话 `tell` 与项目群委派单 `rework` 的含密钥硬拒收、长度/嵌套层数护栏、十家 CLI 硬/软只读能力表、派发基线增量 Git 统计、`--scope` 越界核查、`--verify` 限时进程树机械验收（passed/failed/unverifiable 三态）及 `runs` 账本统一建档与收尾
  agent_dispatch_git.rs # 跨 Agent 派活的 Git 基线采集与内容指纹增量核对（含 ignored 文件/目录与非 Git 目录 fail-closed，2026-12-15 从 agent_dispatch.rs 拆出）
  agents/agy_models.rs       # Antigravity CLI 会话级 `--settings` 生成（config_root/agy-settings/ 0600 落盘与 >7 天清扫）及 Antigravity / Cursor 动态思考档位模型族解析（2026-12-08 自 agents.rs 拆出）
  agents/external_terminal.rs # 外部终端一次性 0600 启动包装、会话标题与接回命令行（Unix sh / Windows PowerShell）、Codex 客户端 provider 列表及 `mesa_helper launch` 命令格式化（2026-12-08 自 agents.rs 拆出）
  agents/external_os.rs      # 外部终端跨平台进程拉起与转义（macOS Ghostty / iTerm / Terminal.app AppleScript、Windows cmd/PowerShell 包装、Linux 终端模拟器回退及提炼接力命令行，2026-12-08 自 agents.rs 拆出）
  agents/codebuddy_models.rs # CodeBuddy 的模型条目：设为全局（models.json）与开对话（环境变量）共用；思考能力何时声明、模型分工的两个环境变量都在这里（2026-12-24）
  agents/side_models.rs      # Codex、OpenCode 的旁路模型：子 Agent 模型的启动参数与全局写法，磁盘上别的连接留下的小模型 / 子 Agent 模型在启动时怎么盖掉（2026-12-24）
  agents/gateway_compat.rs   # 网关兼容选项 → 各家的键：Claude / Qwen / OpenCode 的请求超时与 Claude 两个开关，启动注入与「设为全局」共用（2026-12-24）
  agents/official_auth.rs    # 官方账号只读登录态探测（auth 文件与套餐识别）与 CLI 本地配置文件残留密钥冲突备份清理（2026-12-08 自 agents.rs 拆出）
  agy_readonly.rs            # Antigravity CLI 官方账号物理只读核查通道（未修改 `agy acp` default 模式 + 宿主 fail-closed 硬拒所有写/执行审批 + 多模态图与流式推送，供 ai::ai_inspect_readonly 调度）
  agents.rs                  # 适配器分发入口 + resolve_binary 二进制解析（GUI 短 PATH 兜底；Windows 最后再查注册表 PATH，接住 winget 无开发者模式时只改 PATH 的安装；resolve_binary_all 列全部候选给占位程序场景）+ readonly_launch_args（聊想法只读注入）；
                             # 官方账号 Codex：apply_official_inject 必带 -c model_provider="openai"（内置 ChatGPT 渠道；磁盘
                             #   config.toml 的网关默认会盖过订阅，不得省略；只影响本进程、不写 model_providers 块）；
                             #   login_cmd = login --device-auth（CLI 自带设备码，不抄 cc-switch 的 in-app OAuth）；
                             # codex 内联 provider 参数 codex_inline_provider_args 单一出处（启动注入与外部恢复命令共用：
                             #   新会话 provider 名 ccode-<网关短id>；旧 rollout 仍记 model_provider="ccode"，外部恢复缺 -c 定义报 provider not found；定义只含
                             #   base_url/env_key 引用不含密钥）；
                             #   网关启动另加 -c web_search="disabled" 与 service_tier="auto"（盖 ChatGPT
                             #   登录默认；官方账号不注；不写 config.toml）；不注 features.apps=false（0.154 会把
                             #   Consensus/Undermind 收成 mcp__<名> 占位，unsupported call）；内置 codex_apps 改关
                             #   plugins.codex-app-tools@openai-bundled.enabled=false（mcp_servers.codex_apps.enabled=false
                             #   报 invalid transport）；禁止 enable_mcp_apps；
                             # grok GROK_CONFIG overlay 单一出处 grok_config_overlay：白名单（grok-build OVERLAY_ALLOW_PATHS，
                             #   fail-closed）只放行 [models] 全局块——allowed_models 收敛 + 请求策略五项全局默认（headers 走
                             #   $VAR 引用不落密文）+ 有启动模型时写 default（1.0.34 实证：开会话前先拿 config.toml 的
                             #   [models].default 比对 allowed_models，不匹配直接拒启动，GROK_DEFAULT_MODEL 偏好在这道门之后才
                             #   生效——全局 default 常是别家绑定「设为全局默认」留下的，故必须覆盖；memory：2026-09-20）；
                             #   [model.<id>] 不在白名单，api_backend/context_window 由中转 /models 目录
                             #   条目 apiBackend/contextWindow 或 config.toml 提供（调研录 matrix §9 第 8 条）；
                             # 选择器显示名统一「配置名 · 模型」（claude _NAME 槽 / codex catalog display_name /
                             #   kimi KIMI_MODEL_DISPLAY_NAME / opencode provider+models name）；
                             # claude 不写 CLAUDE_CODE_SUBAGENT_MODEL（保留 Task 参数/frontmatter/inherit 原生选择链），
                             #   用 --settings 只覆盖本次连接的非敏感模型选择；
                             # claude 非 Claude 模型写 ENABLE_TOOL_SEARCH=false（弱模型拿 ToolSearch 搜内置工具、搜不到就不干活）；
                             # claude 长上下文声明 CLAUDE_CODE_MAX_CONTEXT_TOKENS + CLAUDE_CODE_AUTO_COMPACT_WINDOW
                             #   同值成对（启动注入与设为全局同键同条件；Claude 自家模型只认权威层，非 Claude 模型用声明层）；
                             # codex catalog 的 base_instructions = 本机 Codex 对未登记模型的默认提示词原文：按版本取一次缓存到
                             #   <配置根>/catalogs/codex-base-instructions-<版本>.md（一次性 CODEX_HOME 跑 codex exec、密钥变量故意不给，
                             #   会话首行 session_meta 取原文、发请求前就退出，不联网）；取不到用随包 codex_base_instructions.md 兜底；
                             #   不得换回一句话占位：模型会不知道 apply_patch，改文件全走 Set-Content / 重定向，没有差异；
                             #   Windows 另拼 codex_windows_patch_note.md（只认整条 bash heredoc 的 apply_patch）
  codex_base_instructions.md # Codex 0.163 默认系统提示词原文（Apache-2.0，THIRD-PARTY 有条目），只在取不到本机原文时兜底
  codex_windows_patch_note.md # Windows 上 apply_patch 的调用口径（Mesa 自写，英文给模型看）
  model_aliases.rs           # 官方账号模型别名 → 本机 CLI 实测的完整型号（Claude Code、Gemini）：假接口记下 `claude -p --model X` /
                             # `gemini -p -m X` 请求的型号，按 CLI 版本缓存（official-model-aliases.json），版本变了后台重测；
                             # 别名名单 = tests/fixtures/{claude,gemini}-model-aliases.json（金丝雀共读）
  model_registry.rs          # 模型能力注册表（查表统一写法 model_key；逐个型号的层只认同一型号、按系列的层最长前缀；
                             # 公共库 = models.dev + LiteLLM 合并、OpenRouter 兜底，随包快照 data/model-db-snapshot.json 补缺）：逐字段查询链 = 用户覆盖 > 网关实测缓存（fetch_models 顺带沉淀
                             # OpenRouter 风格 /models 元数据）> 公共能力库（配置页 ⋯ 下载，models.dev 优先
                             # OpenRouter 回落，download_model_db/model_db_status）> 内置前缀表 > 关键词兜底；
                             # 字段 thinking/context/output/vision 全 Option（这层不知道就继续向下找，
                             # 显式 false 只在数据源如实给出时生效）；kimi capabilities/max_context_size、
                             # codex catalog、opencode reasoning/limit/modalities 全从这条链出；
                             # limit.output 兜底 8192（1.18 起 schema 必填）；宁缺毋滥（收错比漏报有害）；
                             # **声明层访问器（2026-09-26）**：model_context_size_declared_for /
                             #   model_output_limit_declared_for / model_supports_vision_declared_for /
                             #   model_thinking_declared_for——只认链上显式值，兜底层（fallback_context_size、
                             #   关键词 thinking、内置表确知多模态清单）不算。写进别人家 CLI 配置的值一律走这批，
                             #   分流：可省略的未知就不写（codex catalog 三键、codex -c 两键、kimi env 上下文），
                             #   必填的写保守下限（kimi config.toml max_context_size、opencode limit.*）；
                             #   确知多模态清单已收进 BUILTIN_CAPS（capsv），「不在表里」= 不知道而非纯文本；
                             # 字段新增 api_backend（grok 目录 apiBackend，闭集只收 chat_completions/responses/
                             #   messages；仅权威层有值，model_api_backend_for 供预览说实话）；
                             # fetch 沉淀解析兼容 grok 目录别名（contextWindow/context_window/_meta.totalContextTokens）；
                             # 文件型加载器 cfg!(test) 下不读本机真实缓存（链语义由 chain_field 单测覆盖）；
                             # model_context_size_authoritative_for = 仅权威层（用户覆盖+网关实测）的 context
                             #   访问器——grok 设为全局写 [model.*].context_window 专用（估值层不配覆盖中转目录）；
                             # 用户覆盖层有写入通道（2026-09-19）：网关库模型行「能力声明」编辑 →
                             #   set/clear/list_model_capability_override（原子写、前缀归一小写、api_backend
                             #   不进 UI 但往返保留；细则 conventions/profiles.md §6.1）；
                             # 下载公共库顺带提取定价（models.dev cost / LiteLLM / OpenRouter pricing → 条目 cost 字段，
                             #   DbPrice 带缓存读 / 写价，落盘格式号 DB_FORMAT=2、本机旧文件启动重下），db_price_table 供 usage.rs 定价链消费
  capability_manifest.rs     # 能力写入清单（**不驱动写入**，只做记账与机器检查；`#[cfg(test)]` 模块，正式构建不编译）：全表 WRITES 记「哪个 agent ×
                             #   哪个目标键 × 该键的 requiredness/completeness/harm × 依据强度」，
                             #   未知时动作**不存**、由 action() 从三个属性推——存下来会与属性漂移，
                             #   而漂移的表比没有表更坏。三档动作：Omit（可选就整个不写）/
                             #   ConservativeFloor（必填未知也写，但写下限并说清是下限）/
                             #   UnionWithDefault（完备声明 + 写少更坏 ⇒ 只加不减）。
                             # 为什么要有它：注册链前四层答「确知吗」、兜底层只答「给个数」，
                             #   把估值当声明写进别人家配置会**压低**真实能力（codex -c model_context_window
                             #   是硬覆盖，1M 窗口被按 128K 提前压缩）；更隐蔽的是完备声明键，
                             #   少写一个成员 = 断言「不支持」——kimi env KIMI_MODEL_CAPABILITIES 缺省集
                             #   ["image_in","thinking"] **不含 tool_use**，旧代码「非思考模型就不写」
                             #   静默剥夺了工具能力（根因：把「不知道」当成「假」；memory：2026-09-26）。
                             # 免除名单 NO_CAPABILITY_WRITES 带**理由**（NoConfigSurface / PolicyOnly），
                             #   不用裸字符串——空理由等于没记账；coverage_* 五条测试：
                             #   every_agent_is_accounted_for（新增第十家 CLI 时红，逼一次显式决策）/
                             #   no_stale_excuses / no_orphan_rows /
                             #   conservative_floor_is_never_used_for_a_complete_declaration /
                             #   kimi_env_capabilities_must_union_with_the_cli_default
  capability_golden.rs       # 能力写入的黄金样本测试装置（数据在 src-tauri/tests/golden/capability_writes.json）：
                             #   断的不是「某函数返回了什么」而是**用户可见的最终形态**——启动 env 表与
                             #   写盘的 toml/json 文本；单测各断自己那一段（agents.rs 断 env、global_config.rs
                             #   断 toml）互相不知道对方存在，kimi 那条错的注释正是这样活下来的。
                             # 放 crate 内而非 tests/ 目录：写入点私有/pub(crate)，集成测试够不到；
                             #   tests/golden/ 只是**数据**的位置约定，Cargo 只认 .rs 不会多出空 target。
                             # 期望值人工核对过二进制（不是跑一遍录下来）；golden_file_is_self_consistent
                             #   要求 id 唯一、why 非空、至少一条期望——防「加了一例但什么都没断」。
  profiles.rs                # 网关+绑定：gateways.json / bindings.json；keys.json 键=网关 id（0600）；
  profiles/gateway_impact.rs # 网关移除前全量实际消费者枚举、一键迁移改绑与依赖扫描失败保护（R15）：统一扫描 bindings.json、settings.json（内置 AI 直连 gw:* 与出图默认网关）、app.db（projects/tasks）与 schedules.json，任一源读取失败标记 unknown 并拒绝删除保留原网关与密钥
                             # list 物化成 Profile 视图（binding id 复用旧 profile id）；删除绑定=解绑不清密钥；
                             # 绑定级 api_backend 字段（grok 专用，仅设为全局写 [model.*] 消费；闭集校验 +
                             #   导出/导入 v2 随绑定走、非 grok 导入丢弃）；
                             # 有绑定的网关禁删；导出/导入 v2；见 docs/conventions/profiles.md
                             # 认证变量闭集 AUTH_BEARING_ENV 单一出处（无密钥校验 auth_bearing_env_name 与
                             #   导出剔除 sensitive_env_name 同源，防两处名单漂移；OPENCODE_CONFIG_CONTENT
                             #   这类内嵌整份凭据、名字无 KEY/TOKEN 的项只能靠闭集兜住）；
                             # 解绑清 settings 五字段（含 default_profiles / hidden_profiles）；schedules 的
                             #   profile_id 不置空——运行时硬 pin 拒绝静默换供应商，前端解绑前列受影响任务；
                             # §2 唯一约束单一入口 has_duplicate_binding(…, skip_id, candidate)：新建/复制/编辑/
                             #   导入 v2 四条路同一判据（编辑排除自身；选择没动时放行 update_selection_conflicts，
                             #   防历史重复对连改名都存不了——别当冗余删掉），漏一条就能「改一次模型」绕过；
                             #   导入另过 validate_profile_fields（agent 白名单/协议闭集/apiBackend/extraEnv 名），
                             #   不合格进 skippedSlots 原文列出，脏模型列表归一后才落盘
  combo.rs                   # Agent×模型×槽×体检求交器，DTO 下发；网关库走多 Agent 并集；
                             # 逐字段通道种类 channel_*（inject>persist>tui>unsupported>unknown 并集）随 DTO 下发，
                             #   inject_*_allowed 只认 inject，apply_to_profile 保留 persist 字段（设为全局要写）；
                             #   协议维度门控 channel_status_for（kimi effort 仅 kimi 协议通道，非 kimi 协议绑定按 unknown 计）；
                             #   混注提示覆盖思考与采样两种不一致（换模不重注）；
                             # policy_channel_note 通道形态说明（qwen 仅设为全局 / grok overlay 边界）随 DTO 下发
  drift.rs                   # 全局配置漂移：只比对 Mesa 写入键的子集，无关字段不算漂移
  gateway_store.rs           # 网关/绑定落盘与迁移；materialize 单一漏斗把绑定+网关物化成 Profile（gemini/claude-code
                             #   剥槽位末尾版本段——两家 CLI 自拼 /v1beta、/v1/messages，口径见 profiles.md §2 归一段）；
                             #   每槽体检摘要 latest-per-slot（摘要可按槽，绑定状态徽标
                             #   必须按「绑定默认模型 + URL/密钥指纹」取体检，禁「该槽最近一条」株连，§8）
  provider_id.rs             # provider 名 ccode-<网关短id> 单一出处；LEGACY="ccode" 仅旧 rollout
  tray.rs                    # 系统托盘：按 Agent 列绑定一键设为全局；选中态 dry-run 子集比对；不改启动栏默认；cc-switch 挡路时不写盘，发 `tray:set-global` 让连接页弹确认；「打开 Mesa」/ 双击、「退出 Mesa」走 window_close.rs；「在桌面上显示小桌」勾选项（与设置同一项，desk_pet::sync）
  profile_validation.rs      # profile 三层验证：本地解析 → CLI 预检 → 最小 API 请求（脱敏）；
                             # 网关体检探针 probe_gateway_slot（逐槽，绕过 CLI 直连端点发 max_tokens=16 最小请求：
                             # 基础鉴权/裸流式 SSE 检测/带策略参数对比降级定位/自定义 Header 接受度，
                             # matrix §9 第 8 条）；编程套餐端点（is_coding_plan_url）走 probe_mode 只读模型列表、
                             # 不发对话（2026-12-01，safety.md 编程套餐密钥红线）；请求策略字段校验（范围、claude effort 闭集、
                             # Header 名禁引号冒号、环境变量名 POSIX 字符集）
  cli_verified.rs            # 已核对 CLI 版本联网前移：include_str! 随包本平台金丝雀基线，半天一次取 main 上的基线，指纹（除 version/checks）
                             #   一样才认更新的版本；缓存 <config>/ccode/cli-verified-cache.json，按 Mesa 版本作废；
                             #   只在部分平台有基线的（opencode2，暂只有 darwin）放 BUNDLED_EXTRA
  conflict_hint.rs           # 文献台账冲突的机械比对：included.json 按篇三方比（共同祖先 / 这一步 / 项目里），一边已含另一边全部改动就建议选它并白话说多了什么；
                             #   由它生成的 included.md / to-fetch.md / 两份 RIS 跟它选同一边；只建议不选边（workspaces::conflict_content_impl 调用）
  client_open.rs             # 客户端接力（设计 docs/conventions/client-handoff.md）：Mesa 的一条对话/一个项目交给该 agent 的 GUI 客户端接着做。
                             # 探测（macOS 读 Info.plist 的 URL scheme + 版本，Windows 查 HKCR 的 scheme、版本取当前用户应用包仓库的
                             #   MSIX 包全名（两家 Windows 客户端都是 MSIX，2026-10-20 本机核实），30 秒缓存）→ 纯函数 build_plan 预检
                             #   （ok/note/warn/fix/block；Codex 查 state_<N>.sqlite 的 threads 表与 config.toml 的 provider 定义块，
                             #   Claude 查 transcript 文件与连接是否网关；Kimi 桌面版只有项目级，给「只认设为全局的连接」note、min_version 门槛）
                             #   → client_open_list / client_open_plan / client_open_launch。
                             #   红线：客户端侧失败看不见，判断全在发深链前；launch 每次现算、修复只能选预检候选；会话 id / 块名后端校验后才进 URL / TOML；
                             #   读不到就不假装知道（Unknown 不出检查项）；深链模板与客户端规格数据在 agent_specs.rs 的 ClientSpec
  codex_continuity.rs        # Codex 客户端续聊（2026-10-31）：切全局只动默认，老对话要用的只加不删。只读对话表 state_<N>.sqlite，
                             #   给出现过的 ccode-<短id> 补渠道定义（auth.command = mesa_helper codex-token <网关id>，不落明文；
                             #   Mesa 旧明文块顺带改写），重建 Mesa 专用全局模型目录 codex-global.json（当前默认 + 老对话的模型，
                             #   官方模型照抄 models_cache.json）；check 体检 / layer 供设为全局与「补齐」；helper 拷到 <配置根>/bin/；
                             #   启动只刷目录文件、不碰 config.toml。红线：auth 与 env_key / bearer 不能并存（agents 启动见到 auth 不注 env_key）
  global_config/display_names.rs # Gemini、Kimi「设为全局」时把用户改过的模型显示名写进它们自己的模型定义（2026-12-24）
  global_config.rs           # 「设为全局默认」：agent 级事务批次写入（备份/回滚/恢复）；Codex 一律写共用渠道 custom；
                             # 目标目录一律 cli_dir（= agent_specs::agent_config_root_with，认 CODEX_HOME 等搬迁变量；测试态不读环境）；
                             # 官方账号走 plan_official_writes（各家撤 API 键交回登录，整份比对 disk_equals_plans）；写成功即记
                             # settings.active_global_profiles（配置页「全局生效」徽标数据源），恢复后清除；
                             # 恢复分两档——撤销上次写入（UI 名；最近批次，每 tag 轮换留 5 份）与恢复初始状态
                             #   （backups/<agent>/original/ 永久快照，首次 apply 时落、不参与轮换，
                             #   has_original_backup/restore_original_backup）；
                             # editable_config_files / write_user_edit：连接页「编辑配置文件」的清单与写入口（config_editor.rs 调用，同锁同批次）；
                             # codex 渠道定义块补写 register_codex_client_provider_named（客户端接力「写入并打开」与会话导入调用；连接页入口 2026-10-19 已删）：只写 config.toml provider 定义块
                             #   （顶层 model_provider/model 不动、不记 active_global）；认证与「设为全局」
                             #   共用 experimental_bearer_token（ChatGPT 自带 Codex 的 ModelProviderInfo 认这个字段），
                             #   **不写 auth.json**，也不写 http_headers（MCP 字段，写在 provider 上客户端加载失败报 not found）；
                             #   requires_openai_auth = false；写块时清掉旧 env_key / http_headers；
                             #   逆操作只删定义块；codex_client_registered_profiles 供连接页菜单同位状态化；
                             # gemini 双文件：.env 之外必须加写 settings.json 的 selectedType=gemini-api-key
                             #   （v3.147 审计：缺它 gemini ≥0.46 headless auth 报错起不来，JSONC 容错读），
                             #   并登记 modelConfigs.modelDefinitions 让自定义模型进 /model 选择器
                             #   （experimental.dynamicModelConfiguration 开关，requiresRestart，只写不删）；
                             # qwen 条目级 generationConfig.samplingParams（snake_case 线格式，逐模型取值；
                             #   配了就跳过 CLI 的 max_tokens 自动钳制）；
                             # kimi 的 [models.*] 随写 display_name（配置名·模型，选择器 label 优先它）
                             # 与 capabilities（补集写入：恒含 tool_use，保留缺省里未被声明为假的成员；
                             #   未确知不猜——完备声明语义见 conventions/profiles.md 硬规则）；
                             # grok（2026-09-01 起）写 ~/.grok/config.toml：顶层 api_key + [endpoints].models_base_url +
                             #   [models].default 与请求策略全局默认（通用键只设不删，防误清用户手写值）；
                             #   每个绑定模型写 [model.<id>]（name；段键自动加引号）；有「API 后端」或
                             #   权威层上下文再写 api_backend/context_window——api_backend 在 Mesa 侧的唯一通道
                             #   （overlay 白名单不放行 [model.*]）。同段补推理菜单（1.0.40）：
                             #   supports_reasoning_effort + reasoning_efforts（value/label/description，
                             #   四档对齐内置 grok-4.6；已有菜单不覆盖）。中转目录把模型标成
                             #   supports_reasoning_effort=false 时改回 true，否则菜单写了也不出。
                             #   中转目录不带 reasoning_efforts 时不写这段则 /effort 不出
  projects.rs                # 2026-11-03：StepDto 加 pack / params（StepParamDto，project.toml 里 pack = "…" 与 [[steps.params]]），normalize_step_params；
                             # 项目档案卡（§11.3）：project.toml 读写、注册、资源登记/发现、一键开步、append_workspace_inbox、
                             # 摘记 append_project_clip（notes/clips.md，与文献摘录 excerpts.md 共用写入内核 append_notes_file_at；
                             #   手机文字走 append_clip_at；新建文件头 2026-10-20 起为通用「摘记」）、
                             #   槽位专属绑定（task_bindings 列：reader=沉浸阅读对话，set/get_project_agent_binding；删连接时连带清理）、
                             # 稳定项目身份（档案卡顶层 `id` 跟随文件夹；register_at 同一 id 新路径 = 移动重连
                             # 改路径不建新行；write_config_at 保证卡片带 id；list 回填旧行）、
                             # update_step_skills（步骤推荐技能读-改-原子写）、append_pipeline_steps_at（apply_pipeline_template 追加用：重名跳过、全跳过不落盘、
                             # 追加成功自动清 pipeline_opt_out）、set_pipeline_opt_out（「不使用研究流程」显式标记读-改-原子写）、
                             # 任务书草稿路径清洗（draft_step_slug / draft_rel_path，append_step_draft；任务书整份读写、提议与历史快照已外抽至 task_drafts.rs）、旧简报一次性并入草稿（list_legacy_briefs）、
                             # 任务卡 kind（idea/draft，旧卡按 step 推断）、fuse_card_into_draft（想法卡会话 ×
                             # 当前步骤草稿 → AI 融合稿，出站 redact_and_cap 不写盘）、
                             # update_lit_watch_filter（雷达筛选读-改-原子写，全空归一 None）、
                             # 验收接受账本（.ccode/acceptance-log.jsonl append-only，按 run_id 去重幂等；
                             #   目标页只读展示最近若干条；task_list 默认不含归档，task_unarchive 恢复）
                             # project-status.json 只是其「最近摘要」投影；目标删除不动账本与摘要）、
                             # 项目移除两档（移除注册 / delete_project_dir；原 purge_project_traces 已彻底移除）；
                             # 2026-10-13 双台账：科研 .gitignore 模板直带积累台账面（reading-list/inbox/watch-seen/
                             # watch-followup/watch-explains/pending-registrations/acceptance-log×2/.ccode/watch/）；
                             # 迁移命令曾实现后按「未发布无用即删」移除（存量已手工迁完，重建序列见 pipeline.md）
  project_upgrade.rs         # 项目结构版本与逐级升级（docs/archive/design/design-project-doctor.md 第二件）：档案卡 layout = N，UPGRADES 有序表（第 1 级补 .gitignore 的 Mesa 忽略行），
                             #   commit_bootstrap_at 前调 upgrade_at；新建档案卡 stamp_current。改项目结构必加一级 + tests/fixtures/projects/ 样本
  project_memory.rs          # 项目知识 .ccode/memory.md：结构化块只记人工确认（revision 比对 + active/superseded/revoked 状态机；
                             # 作废/替代条目不注入，Agent 结论不自动采纳；原文历史保留并留备份）；
                             # knowledge_for_ai = 交给 AI 的唯一一份（已定 / 不做优先、6000 字封顶、带来源版本与 omittedItems/staleItems 明细、待重新确认只汇一句），
                             # context_at（开对话 / 目标冻结）与 project_memory_for_ai（任务书 / 项目助手 / 设置预览）都走它
  project_memory/lifecycle.rs # 项目记忆与规则生命周期扩展（R10）：子目录与隔离 Git 工作树按真实路径与 project_id 反查所属主项目根（防同名项目串入）、.ccode/local/memory-candidates.json 待确认提议与记忆/规则双向冲突并排裁决（仅本轮例外/从下轮替换/保留原决定/改成项目规则防双存）、撤回受影响成果只读扫描、自定义背景模板备份恢复与 session_auto_context_allowed
  project_memory/rule_usage.rs # 保存成果时记下当时生效的规则，规则修订或作废后查出最近一次保存还用旧规则的成果；旧记录没有规则名单一律算「没有记录」
  pty.rs                     # PtyManager：spawn_tracked 公共拉起，agent/shell 复用；pty_shell_busy = 退回的 shell 里有没有命令在跑（unix 前台进程组 / Windows 子进程）；
                             #   开 PTY 用前端传入的 cols/rows（缺省 24×80），避免 resume 先窄后宽把旧帧留进滚动记录；
                             # terminal_link_target = 终端相对路径点击的终审（cwd 拼 + ~ 展开 + 存在性）；
                             # pty_report_terminal_colors = Windows 底色告知（win32-input-mode 记录逐条投递，
                             #   条间 2ms；ConPTY 双向吞 OSC 的实测结论见 conventions/terminal.md，别改回 OSC）
                             # pty_spawn / shell_spawn / pty_spawn_custom / pty_attach_lazy_tui / pty_kill 是 async 命令、在后台线程干活（*_sync 是原体），
                             #   四种拉起经 SPAWN_LOCK 逐个进行（2026-10-21，conventions/terminal.md「会等待的命令不占主线程」）；
                             #   PtyEntry 拆出 LivePty（live: Option<LivePty>）与 LazyTuiConfig::{Codex, OpenCode}：Codex / OpenCode 聊天模式无头起后台服务时 live=None、记录 headless_pid，
                             #   切终端 / 执行 TUI 独有斜杠或 ! 命令时经 pty_attach_lazy_tui 在同一 pty_id 原地补建 PTY 并零重启挂上远程 TUI（2026-12-01）；
                             # 输出：发送线程 route_output → OutputSink（前端 pty_subscribe 交来的 Channel + 隐藏期 backlog，同锁）；
                             #   ≥8KB 的帧发原始字节；FlowGate 流控（pty_ack 确认，未确认超 10 万字读线程停读，5 秒失联放行）；
                             # 内置终端 shell 可选（2026-10-20，设置 terminal_shell）：shell_candidates 只列本机找得到的
                             #   （Windows PowerShell / PowerShell 7 / Git Bash / cmd；macOS zsh / bash / fish），interactive_shell 选不上回落
                             #   login_shell_argv；run 脚本不走这里（script_shell_argv）。Windows 跟随 cd：attach_cwd_tracking 给
                             #   PowerShell 包 prompt、给 Git Bash 设 PROMPT_COMMAND，把当前目录写进 <config>/ccode/pty-cwd/<uuid>.txt，
                             #   process_cwd 先读它、没有再读进程 PEB（cmd）；文件随标签退出删、启动清残留；pty_cd 按标签的 shell 方言写 cd
  pty_encode.rs              # 写进 PTY 的字节怎么编码（2026-12-25 自 pty.rs 抽出）：bracketed paste 包裹、win32 按键记录、OSC 7501 应答分组、
                             #   InputModes / ModeScanner 从输出流认 ?2004h 与 ConPTY 的 ?9001h 宣告（没宣告不用按键记录）；
                             # conpty_input_pieces = Windows 输入里的 emoji 改送只按下的 win32 记录（Codex 的 crossterm 拼不了
                             #   ConPTY 的按下+抬起代理对，会整个丢字；2026-10-21，见 conventions/terminal.md）
  term_query.rs              # 终端能力查询（DA1 / XTVERSION / Kitty / modifyOtherKeys / XTGETTCAP）在 PTY 读线程当场应答，
                             #   跨块半截续扫；应答表与 terminal-protocols.ts 双端镜像（前端只剥查询不回写）；Kitty 推栈 / 弹栈不应答；
                             #   OSC 7501 探询只后端答、只对 program-status 旁路的标签答（QueryScanner::new(true)）
  program_status.rs          # OSC 7501 程序状态（2026-10-22）：探询应答串、报告解析（只认根记录，msg base64 限长去控制字符）、
                             #   跨块扫描 ReportScanner；pty.rs 读线程用，映射成旁路事件在 chat_channel::map_program_status
  title_status.rs            # 从窗口标题读状态（2026-12-25）：Gemini 各平台、Grok 在 Windows；TitleScanner 跨块找 OSC 0 / 2、滤掉 Grok 失焦闪烁；
                             #   StatusSource / StatusScanner = PTY 读线程读 OSC 7501 还是标题，产出同一种 program_status::Report
  pty_input.rs               # 每个终端独立的有界输入队列：一个不读 stdin 的 CLI 不得占住 PTY 全局锁；
                             #   一个请求可分段写（段间 2ms，回执等待随段数加长）
  context_breakdown.rs       # 上下文分类明细（2026-10-20；2026-12-08 加文件指纹内存缓存）：用标签同一套启动参数在后台跑 CLI 自带的 /context（Claude Code `-p --resume --no-session-persistence`，
                             # 关 hooks；Qwen `-p --resume`），解析分类表；不调用模型、不改会话文件；同会话文件长度与修改时间未变时直接命中缓存免重起 CLI。只有这两家能无头跑，其余家前端只显示总量
  auto_compact.rs            # 自动压缩阈值（2026-12-24）：launch 档按「Agent/模型」记在应用设置里，agents::launch_plan 收尾时 apply 带进这一个进程；cli 档（Gemini / Grok / Kimi 官方账号）改用户配置文件里的一个键，走 global_config::write_user_edit；命令 auto_compact_state / auto_compact_set（单测 auto_compact/tests.rs）
  stdio_bridge.rs            # 原生模式的 stdio 桥（2026-11-26，docs/archive/design/design-chat-native-mode.md）：mesa_helper stdio-bridge -- <CLI>，连回 Mesa 的 127.0.0.1 一次性口（令牌经 MESA_BRIDGE_TOKEN），接 CLI 标准输入输出，标准错误打到终端页；不监听、不读密钥
  chat_channel/claude_native.rs # 原生模式的 Claude Code（2026-11-26，只对 API 密钥 / 中转网关连接）：prepare（桥里起 claude -p 双向 stream-json）、run（读 system / stream_event / assistant / user / control_request / result）、map_message / result_events / permission_reply / session_only（纯函数，单测）、send / cancel（interrupt）/ reply（带提问表单答案）
  chat_channel/acp.rs        # 原生模式的 ACP 客户端（2026-11-26 首家 Kimi，现覆盖 Kimi / Gemini / CodeBuddy / Grok / Cursor / Antigravity 官方号 / Qwen ≥0.28.4 七家）：prepare（PTY 改起桥）、run（等桥连回、initialize 先发 v2 协商并回落 v1（negotiate，2026-11-28）/ session/new|load|resume / set_mode / 模型核对）、map_update / approval_event / pick_option / normalize_permission / idle_end_events / turn_busy（纯函数，单测；v1 / v2 消息形状与回合占用按 AcpState.protocol 分支）、send / cancel / reply
  chat_channel/acp_ext.rs    # ACP 标准之外各家自己的请求（2026-12-24）：六家「方案写好了」收成同一张方案卡（plan_exit / ask_plan / reply_plan，意见带不回去的家等这一轮结束当下一句发）、Cursor 的方案 / 待办 / 子任务扩展方法、CodeBuddy 提问答案的 resolveInterruption
  chat_channel/ask.rs        # 弹问与提问（2026-12-24）：各家「请用户选一项 / 填点东西」的请求（Claude elicitation、ACP elicitation/create、Grok 两个扩展方法、Codex MCP 弹问、OpenCode question、CodeBuddy 藏在审批里的 AskUserQuestion、Cursor ask_question）→ 同一种提问表单，答案按各家形状回；open / withdraw / cancel_all / try_reply，解析与回包是纯函数（单测样本取自实测）
  chat_channel/dto.rs        # 聊天层快照的全部数据结构（前端 src/chat-channel.ts 同形；2026-12-24 自 chat_channel.rs 拆出）
  chat_channel/extras.rs     # 各家原生通道多给的状态（2026-12-24）：后台任务真实状态与单独停止（命令 chat_channel_stop_task）、过载重试与压缩过程的说法；各家通知 → ExtrasPatch 都是纯函数，Qwen / Codex 不通知的由 poll_tasks 问
  chat_channel/session_options.rs # CLI 自己给的会话选项（2026-12-24）：ACP configOptions 与 Claude 输出风格、Claude 与 Codex 的快速模式 → SessionOptionDto，改动走 session/set_config_option 或 apply_flag_settings；CodeBuddy 模型的积分倍率也在这里取（命令 chat_channel_set_option）
  chat_channel/mcp_live.rs   # 这段对话里 MCP 的真实连接与重连（2026-12-24）：直接问正在跑的 CLI，五家回包转成 LiveMcpDto；不接对话内开关（命令 chat_channel_mcp_status / chat_channel_mcp_reconnect）；登录三家（chat_channel_mcp_login，只放行 http/https 网址）
  chat_channel/native_commands.rs # Codex 与 OpenCode 1.x 原生模式的斜杠命令、`!` 命令、思考档与快速模式（2026-12-24）：对话开好后问一次技能 / 命令 / 模型目录；前端按 isChannelCommand 决定走接口还是进终端
  chat_channel/goal.rs       # CLI 自己的目标与 Codex 代码审查（2026-12-24）：Codex thread/goal/*、Qwen goal 控制接口 → GoalDto；拦下 Codex 的 /goal、/review；停止时一并暂停（命令 chat_channel_goal）
  chat_channel/steer.rs      # ACP 家生成中插话（2026-12-24）：Kimi / Grok 扩展方法、CodeBuddy 同轮再发一次、Qwen 每步来取；没赶上的在这一轮结束后补发
  chat_channel/rewind.rs     # 连对话一起退回到某一句（2026-12-24）：五家接口各不相同，文件一律不动；Claude 只能从最后一句往回逐句退（命令 chat_channel_rewind）
  chat_channel/context_usage.rs # 对话开着时直接向 CLI 要上下文分类（2026-12-24）：Claude 控制请求、Qwen / Grok 的 ACP 扩展方法、CodeBuddy 用量帧，四个解析器都转成 ContextBreakdownDto；Grok 不推用量，回合结束后 poll_total 问一次总量（单测 context_usage/tests.rs，样本取自实测回包）
  chat_channel/child.rs      # 子 Agent 在自己的线程 / 会话里跑（Codex、OpenCode 共用，2026-12-24）：认下子线程、把它的步骤挂到起它的那次调用下面、它要审批时主对话已结束就替它开一轮（origin 写明是谁要的），答完再收
  chat_channel/codex_ws.rs   # Codex app-server 本机最小 RFC 6455 WebSocket 客户端（握手、客户端掩码编码、分片拼接与 ping/pong，不另引外部依赖；2026-12-08 自 chat_channel.rs 拆出）
  chat_channel/codex_rpc.rs  # Codex app-server 状态结构（CodexState / CodexHeadlessBoot / CodexPendingApproval）、无头建线、权限与协作模式请求及结构化审批决策解析（2026-12-08 自 chat_channel.rs 拆出）
  chat_channel/codex_events.rs # Codex app-server 通知与服务端请求 → Mesa `ChannelEvent` 映射纯函数 `map_codex`（2026-12-08 自 chat_channel.rs 拆出）；item_tool / item_status / item_output 把各种条目统一成一步，child_event 处理子线程
  chat_channel/opencode_events.rs # OpenCode 1.x / 2.x 事件流 → `ChannelEvent`（`map_opencode` / `map_opencode2`，2026-12-24 自 chat_channel.rs 拆出）：含子会话的审批与步骤、待办、压缩；2.x 的子会话请求号写成 `ses/per`，split_request 拆回复地址
  chat_channel.rs            # 聊天层原生协议与结构化旁路（2026-10-20，docs/archive/design/design-chat-structured-channels.md & docs/archive/design/design-chat-native-mode.md）：pty_spawn 起进程前
                             #   prepare 按家改参数（原生模式下 7 家 ACP 与 Claude API/网关走 stdio_bridge，兼容与终端模式下 Claude / CodeBuddy --settings hooks、Qwen <0.28.4 Dual Output、OpenCode 1.x --port + 口令、
                             #   OpenCode 1.x/2.x 聊天模式无头起私有 serve（prepare_opencode_headless：1.x start_opencode1_server / 2.x start_opencode2_server，
                             #   SSE 连上后主动建线或核实接回，支持同连接模型热切 opencode_set_model 与 /compact，按需挂 TUI 走 opencode_attach_args：1.x attach / 2.x --server；终端与分叉照旧直接起 TUI）、
                             #   Codex 聊天模式无头起私有 app-server（prepare_codex_headless，initialize 声明 experimentalApi 接收 availableDecisions 结构化审批，
                             #   协议内走 thread/start|resume、thread/settings/update 热切模型/思考档/权限、thread/compact/start 压缩上下文；
                             #   按需挂 TUI 时 codex_attach_args 区分已落 rollout 传 resume <tid> 与 0 轮空白线程直起接管；终端模式与分叉照旧直接起 TUI --remote），
                             #   start 起读取线程（状态日志 / 事件文件追加读、OpenCode SSE（1.x map_opencode / 2.x map_opencode2）、Codex ws 客户端，手写最小 WebSocket），
                             #   Tracker = 回合状态机（幂等开始 / 结束、审批、实时文字、会话跟随），快照推 chat-channel-<tabId>；
                             #   快照另带 activity（正在跑的工具，track_activity 按开始 / 结束登记，参数 slim_input 截断脱敏）与 thinking
                             #   （ACP / Claude 原生、Codex item/reasoning/summaryTextDelta、Qwen thinking_delta、OpenCode reasoning part）；出站 outbound 脱敏实时文字与思考；
                             #   审批 DTO 由 approval_from_tool 统一出（ExitPlanMode 另给 plan 方案原文与方案文件路径，2026-10-26）；
                             #   chat_channel_reply 经官方通道回审批；chat_channel_interrupt 核对会话与回合后经 OpenCode / Codex / ACP / Claude 原生官方接口停止；
                             #   chat_channel_send = 原生模式经各家官方通道发起这一轮（ACP session/prompt、Claude stream-json、Codex turn/start、OpenCode POST prompt）；chat_channel_settle_from_transcript（Claude 被拒绝 / Esc 打断不发 Stop、Kimi 2.6.1 起一轮说完都不发 Stop，
                             #   按会话文件里这一轮之后的收尾标记收回合）；chat_channel_settle_interrupted（按了 Esc、屏上确认停了才调：
                             #   还没出字就打断时会话文件也不留收尾）；close_for_pty 随 PTY 退出收旁路；e2e::e2e_channel（ignored）=
                             #   真 CLI + 假网关端到端（scripts/e2e-model-routing/README.md，三平台同一份）；
                             #   Windows 专属（terminal.md 旁路条⑦–⑪）：官方账号 hooks 写 settings.json 传路径、Claude hooks 后台跑时
                             #   Tracker::async_hooks 按身份对账（apply_async_tool）、app-server spawn_tied_to_app、收旁路先杀后删；
                             #   app-server 在旁路目录记 codex-server.pid（进程号 + 启动时间），prune_channel_dirs 启动时按它收主人已不在的服务（2026-11-10）
  terminal_replay.rs         # 终端画面回放：<config>/ccode/terminal-replay/replay-<标签>.txt，
                             # 单份 256KB、出站先 redact_sensitive_text、0600；重启占位标签读回，不是会话档案；
                             # prune_terminal_replays 启动后只留当前标签集合（清崩溃残留孤儿）
  clipboard.rs               # 剪贴板图片落盘（save_clipboard_image）：<config>/ccode/tmp/paste-* 白名单扩展名 +
                             # 50MB 上限 + 每次顺带清理 7 天前残留（机制约定见 conventions/terminal.md「输入侧」）；is_pasted_image（项目助手只收这里的图，2026-11-05）；
                             # 字节是请求体原样（tauri::ipc::Request，postMessage 退路收 JSON 数组）、扩展名在 x-image-ext 头，后台线程落盘；
                             # read_clipboard_files = 文件管理器复制文件的粘贴（mac NSPasteboard / win CF_HDROP / linux 空）
  screen_capture.rs          # 跨窗口「随手抓一屏」进输入框（2026-12-07）：capture_screen_context 异步命令与托盘 trigger_from_tray；
                             #   macOS 走 screencapture -i/-x + osascript 只读探测前台窗口，Windows 走 PowerShell System.Drawing；
                             #   落盘复用 clipboard::paste_dir（paste-cap-*）与 7 天清理、PNG 魔数校验，测试态严禁触碰系统截屏 UI
  session_secrets.rs         # 防泄露「临时口令输入卡」后端（2026-12-07）：按目录/全局内存保存脚本临时口令 + 0600 临时 env 文件（撤销与退出覆零删除、启动清残留）；
                             #   严格拒绝系统/加载器/Agent 认证保留键；注入 pty.rs / ai.rs 子进程环境并汇入 profiles::stored_secrets 自动脱敏
  local_speech.rs            # 本地离线语音识别（2026-12-21）：按需下载并 SHA-256 校验共享 sherpa-onnx v2.0.4 运行时 + 两档模型自选（Whisper Tiny / SenseVoice-Small，优先 hf-mirror.com 回落 huggingface.co）与语言配置（config.json）落 ccode_home/speech/，支持 local_speech_select、逐个取消/移除与 16kHz WAV 本机转写（TempFileGuard 即用即删）
  system_permissions.rs      # 系统隐私/通知权限探测与设置页深链跳转（2026-12-07）：check_system_permissions / request_system_permission / open_system_permission_settings；
                             #   macOS 只读查 AVFoundation / Speech / CGPreflightScreenCaptureAccess / AXIsProcessTrusted，拉起前校验 Info.plist 防 TCC SIGABRT，缺失或已拒直跳对应系统设置页；配套 src-tauri/Info.plist 权限声明
  sessions.rs                # 会话浏览（2026-11-10 起 SessionMetaDto 拍平带 SessionStepMeta：stepIndex 按档案卡步骤顺序 apply_step_index、；session_image_bytes（Codex 会话里内嵌图片累计字节，按文件大小与修改时间缓存）
                             #   stepRole / laneNo / laneDone 由 runs::apply_step_runs 照 Run 复用键认；titleByUser = title_source=user）：十 agent 会话扫描/解析（Codex .zst、OpenCode SQLite/JSON、Antigravity CLI transcript_full.jsonl + 只读 conversation_summaries.db）、session_meta、pin 快照、
                             # 各家会话根目录唯一入口 SessionRoots（配置根经 agent_specs::agent_config_root_with 认搬迁变量，
                             #   另认 QWEN_RUNTIME_DIR / runtimeOutputDir、CURSOR_DATA_DIR；扫描、删除白名单、导入、瘦身同源，禁写 home.join(".xxx")，2026-11-01）、
                             #   各家会话文件的解析一家一个子模块 sessions/{claude,codex,gemini,qwen,kimi,codebuddy,cursor,grok,opencode,agy}.rs
                             #   （2026-11-07 拆出；子模块 use super::*，父模块 use <家>::* 接回，改某家解析只开那一个文件）、
  sessions/subagent.rs       # 子 Agent 的完整对话（2026-12-24）：按派出它的那次调用找到它自己的记录，四家各有对应关系；回前端前脱敏，最多 400 条（命令 get_subagent_conversation）
  sessions/body.rs           # 会话正文「现在这条线」（2026-12-24）：接上 Codex 引用的前段、剔掉 Claude / CodeBuddy / Qwen 撤掉的轮次，再交给分页与解析；也管「界面上这一句在文件里是哪条」
  sessions/claude.rs 等十份   # 各家会话格式解析，一家一份（claude.rs、codex.rs、gemini.rs、qwen.rs、opencode.rs、kimi.rs、agy.rs 留在主包，纯逻辑零 Tauri 依赖的 codebuddy.rs、cursor.rs、grok.rs 连同会话共享 DTO / JSONL 与 zstd 窗口读取 / 标题清洗 / 密钥打码原语及跨平台 dirs.rs、paths.rs、util.rs 已拆至独立 Workspace 子包 src-tauri/crates/mesa-session-parse）：
                             #   标题候选、正文与工具块、用量、时间、文件元数据；OpenCode 读 SQLite（opencode_db_candidates），agy 最大（多数据根与 brain/ 目录）
scan_persist.rs            # 扫描缓存落盘层（2026-10-16，app.db scan_meta_cache）：sessions.rs 六张 meta 缓存表（plain/chained/claude/kimi/snapshot/kimi_snapshot）按「键＋文件指纹」整表落盘，新进程首轮扫描前 load_once 装回——指纹未变的文件一个字节不重读（实测冷扫描 3.2s→约 0.8s）。schema 演进靠 SCAN_CACHE_VER 整表作废（serde 对缺字段静默取默认值，逐行跳过拦不住，对照 usage.rs USAGE_SCHEMA_VERSION 先例；SessionMetaDTO 增删/改派生字段必须 bump）、真坏行逐行跳过自愈、app.db 打不开/写不进静默退回无落盘绝不阻塞扫描主路径；save_once 首轮扫描后落一次、out 为空不落（防把好数据清成空表）。已知局限（当日实测口径）：plain 表「每段整表替换」的既有语义使落盘只对 chained/claude/kimi 完整生效，gemini 等明文段每进程重走 seek 头窗读（亚秒级，改共享热路径不值）；opencode_db/grok_summary 不落盘（外部状态指纹、解析便宜）；消费点仅 sessions.rs 两处（首轮扫描前后）
                             # 会话连接与启动模型 / 思考档记录（set_session_profile，launch_model / launch_effort 列）与接着聊默认配置
                             #   session_resume_config（模型取文件最后一轮、Codex 思考档取 rollout，读不到用启动记录，2026-10-24）、
                             # 列表标题与起名去掉 Mesa 塞的项目上下文包（strip_mesa_launch_pack）、
                             # Codex 归档 zst 懒解压（read_head_only：列表只要头窗元数据、头窗满即停，
                             #   归档 token_usage 宁缺毋滥给 None，2026-10-16）+
                             # 会话删除、注意力分类（session_tail_state）、步骤名映射（RX3a）、
                             # Claude 接续链（merge_claude_chains，2026-10-21）：id 取文件名，直线接续并成链尾一条、
                             #   真分叉单列 forked_from；被并掉的成员进 ScanResult.hidden_members 供用量逐文件算、
                             # Mesa 发起的分叉登记（session_forks 表、record_session_fork，2026-10-31）：扫描时登记的新会话去掉上游指针
                             #   不按接续并进原对话（Claude / Codex / Grok 三套链），apply_session_forks 把 forked_from 指回原对话那一行、
                             # Claude 斜杠命令 / ! 命令及本地输出拆成 command / command_output 块（claude_command_block，
                             #   剥 ANSI；本地输出行在尾态里算 settled，2026-10-17）、
                             # codex rollout 元信息 model_provider 记进 SessionMetaDto.provider（恢复按它挑兼容 profile，
                             #   前端 pickResumeProfile 单一出处：ccode 或 ccode-<短id> 前缀按网关挑绑定）、
                             # sessions_for_card（融合进任务书的按卡取会话：与列表同一归属口径）；
                             # 标签认领会话（register_session_claim / claim_session_for）；claim_session_successor：没有旁路报换会话的家
                             #   （Gemini / Kimi / Grok 默认）/clear 后另开新文件，同 agent 同目录只有这一个标签登记时改认更新、启动前没有、
                             #   没人认领过的会话（多个标签不猜），前端 linkTick 在无旁路会话时每轮问一次；
                             # Grok 回放优先读 chat_history.jsonl（parse_grok_history）：文字 + tool_calls → tool_use 块（带 call_id）+
                             #   tool_result 并进发起调用的助手消息；updates.jsonl 回落（parse_grok）只取文字；
                             # 无头 AI 按 session id 标 session_meta.internal（雷达解读/定时巡检不进本项目会话，
                             # 禁止把项目路径写入 usage_provenance.internal）
  session_search.rs          # 会话正文搜索：多关键词按「命中多少 + 落在哪」打分、同分按更新时间；正文不进前端；
                             #   索引 session_search_doc（用户/回复分列、全文不截断、脱敏后存）+ FTS5 trigram detail=column
                             #   （长词拆三元组 AND、一两字走 LIKE，候选再按原文核对）；建不完的交后台线程，结果带 pending；
                             #   单字词有更长词时不驱动候选（SEARCH_INDEX_VER 变更即整表重建）；
                             #   摘录锚点 best_anchor：整句 > 驱动词窗内种数最多 > 任一词首现；命中位置不在搜索时算，
                             #   打开结果时 locate_session_matches 现算整段对话全部命中（只认已列出的对话文件，前端
                             #   上一处/下一处按 around 重新取页）；搜索语法 parse_query（引号整句必须出现、agent/role/
                             #   after/before 及中文键，前端 session-search.ts parseSearchQuery 双端镜像，
                             #   两侧测试共读 tests/fixtures/session-search-query.json）
  session_slim.rs            # 会话瘦身（仅 Claude Code，撞网关 413 Request body too large）：inspect 只读估算下次请求体大小与较早截图数（<8MB 免扫描，
                             #   压缩边界之前不算）；apply 原地把较早的 base64 截图/文档换文字占位、留最近 6 张，没动的行逐字节原样，写前完整备份
                             #   到 <配置目录>/ccode/backups/session-slim/、最近 60 秒有写入拒绝、复核源文件未变、tmp+rename 保持 mtime；
                             #   不另存副本（会撞 sessionId、用量重复计）；安全口径 safety.md 例外清单第 7 条；干跑用 ignored 的 real_data_dry_run
  session_transfer.rs        # 会话包导出/导入（.ccode-sessions.zip，八家不含 opencode 与 agy）：原文打包装、导入时改写 cwd（含子目录前缀，
                             #   分隔符按目标机方言重接）并按 B 机目录重建落位；zip-slip/大小/后缀/白名单；同 id 跳过不覆盖（导出同会话去重；Claude id 按文件名，同 sessions.rs）；
                             #   Mesa 元数据写 app.db；Claude 附属目录 <id>/（subagents/tool-results/custom-title.json，32MB/128MB 封顶，
                             #   不跟符号链接，导入尽力而为 + tool-results 路径重映射）；各家目录名规则以 CLI 源码为准：
                             #   claude/qwen 非字母数字→- 按 UTF-16 码元、codebuddy compressWorkspacePathName、cursor workspace-paths、
                             #   kimi 新版 wd_<slug>_<sha256(斜杠化路径)[:12]> + wire.jsonl workspaceId 同步 + session_index.jsonl、
                             #   gemini 先查 projects.json 已登记 slug、grok URL 编码 cwd；cursor 续聊靠自家 store.db，导入只给提示
  task_packs.rs              # 任务包（2026-11-03 第一期，docs/archive/design/design-task-packs.md）：「我的任务」库在配置目录 packs/<id>/（pack.toml + skills/ 用户技能快照），
                             # pack.toml 的 [[steps]] 借 projects::render_config / parse_config 与项目档案卡同一写法；save_at 先写临时目录再整目录换上、
                             # 校验 {param:键} 都有定义；add_task_pack_to_project 先 skills::install_pack_skills 补装库里缺的、再走 apply_pipeline_template_at 原子追加，
                             # 每一步带 pack 与 params（定义连同取值）；删除走回收站
                             # 第二期：check_pack / check_structure 机器校验（拦下 / 提醒）、check_task_pack；草稿 start/list/check/install/discard_task_pack_draft
                             # 第三期：PackTriggerDto（[trigger]）与步骤 checks 的校验；add_task_pack_to_project 带 with_trigger 时 create_trigger → scheduler::create_schedule_for_pack；
                             #   覆盖另存沿用旧版本随包技能与触发
                             # 第四期：TaskPackDto.based_on（based-on.json）/ imported / scripts；SaveExtras 覆盖时沿用；normalize_steps / normalize_pack_steps；
                             #   export_task_pack、preview/install/discard_task_pack_import（暂存在配置目录 pack-imports/<token>/）；
                             #   add_task_pack_to_project 带 strategy（append / replace）与 scripts_reviewed（导入的包没确认过拒加，加成去标记）
                             # （<项目>/.ccode/pack-drafts/<id>/，exclude_in_git 不进 git）
  skills/builtin.rs          # 内置技能清单：随包 SKILL.md、脚本、references/ 参考文件的 include_str! 登记表（BUILTIN_SKILLS / BUILTIN_SUPPORT），
                             #   新增随包文件只改这里；漏登记由 skills/tests.rs 拦。SKILL.md 只留每次都用的要求，少见情形放同目录 references/ 按需读
  skills.rs                  # 技能库（§6.13）：SSOT 库 + symlink/copy 分发（cursor/grok 固定 copy）、四路导入、ZIP 导出、卸载备份、
                             # 漂移检测 resync、create_skill/update_skill_content；provides 解析（frontmatter 闭集位声明，
                             #   compose_skill_md 重写链保留——曾在这里剥过字段）；「AI 优化另存」两阶段命令
                             #   （optimize_skills_draft 多源合成出稿不写盘 + create_user_skill 权威名落库带 derivedFrom 溯源）；
                             #   skills/optimize_review.rs = ◈ 优化「原地改」留底与验收：begin_skill_optimize 开终端前把库目录
                             #   拷进 <config>/ccode/skill-optimize/<名>/（按技能 id 认，未验收再开一轮沿用最早底稿），list 现算
                             #   optimizeReview；skill_optimize_review 出改前改后对照；finish_skill_optimize 保留 / 撤回（撤回先把
                             #   改后版本进 skill-backups），两者都按 SKILL.md 刷简介并 resync 复制件；删技能顺手清底稿；
                             #   skills/distribution.rs = 技能导入只读预检、五类来源与逐目标分发形态核查及单副本选择性修复（R16）：
                             #   preview_skill_import 静态列出说明/脚本/依赖/冲突（0 脚本执行），inspect_skill_targets 区分链接/副本/断链/用户自建同名与项目选用，
                             #   distribute_or_repair_skill_targets 仅修复选中副本并保护同名自建目录不覆盖；
                             #   skills/project_binding.rs = 项目级工具与职责版本锁定台账（.ccode/local/tool-bindings.json + .ccode/local/pinned-skills/<名>/）
                             #   与按修改项增量合并 mutate_project_tool_bindings（重读最新配置，不重叠项无损并发合并，同项冲突拒写返回最新快照）（R19）；
                             #   研究步骤开工校验固定技能并复制到工作区 .ccode/local/step-skill-snapshots/，由 TASK.md 引用。项目可核对两版摘要后切回已登记的上一版；
                             #   skills/slots.rs = 点选让自己的技能顶替内置技能位（set_skill_slot，记在 skills.json 的 pickedSlots，不改 SKILL.md）、开 Agent 时注入的技能路径（MESA_LIT_RECORDS / MESA_SKILLS）
                             #   skills/upgrade_impact.rs = 工具升级/删除前跨项目步骤、定时计划、任务包与活动运行影响预检 preview_tool_upgrade_or_delete_impact
                             #   及按勾选项目选择性升级/删除前一键解绑 apply_selective_tool_upgrade_or_unbind（未选项目保留原版本与冻结快照，活动运行标待重载，明示全局 CLI 单版本边界）（R19）；
                             #   apps 表是创建时快照，
                             #   list 时现算补齐注册表新 agent 的缺键（否则一键应用永远漏新 agent，不写盘）；
                             #   contentDigest = 库目录清单哈希（与漂移检测同口径），项目上下文/执行快照按它记技能版本；内置技能种子（seed_builtin_skills：
                             # include_str! 内嵌 src-tauri/resources/skills/ 26 个内置技能（含 image-gen、nsfc-grant-writer 等），启动幂等播种，不覆盖/不复活用户改动；
                             #   删除内置技能先落逐技能墓碑 .builtin-skill-tombstones（删除失败也不留「删了没记」），
                             #   种子版本升级补播跳过墓碑项——墓碑机制前的老删除靠 skill-backups 同名备份回填墓碑）、
                             # 内置技能更新（check_builtin_skill_updates 种子逐字节比对 + apply_builtin_skill_update
                             # 覆盖前备份 SKILL.md.bak-<yyyymmdd> 后原子写入；2026-10-16 一次性数据收口：存量库早期
                             # 以 local 进库的 14 个内置技能翻回 builtin 标签（备份 skills.json.bak-source-flip-*，
                             # 逐条验证过内容即种子血统），source 单一口径成立——归组/更新检测/更新应用/删除墓碑
                             # 全只认 source=builtin，local 同名＝用户自有豁免；quarto-render 随包 ieee.csl，以及 Quarto 起不了子进程时的替代渲染 render_without_quarto.py + quarto_compat.lua〔tests/render-without-quarto.test.ts〕）、
                             # 技能接口契约（frontmatter inputs/outputs
                             # 解析进 SkillDto，list 时现算；外部技能未声明时 infer_interface_from_body 正文推断兜底、
                             #   打 interface_inferred 标不回写；前端 skill-conflicts.ts 判定产物冲突 + 跨步骤链路
                             #   （skillChainWarnings：inputs 找供给/outputs 对账预期产物）+ StepSkillsChips 警告行）；
                             # ◈ 适配到流水线（adapt_skill_to_pipeline 出稿 FN_DISTILL + build_adapt_prompt 规范路径表
                             #   单一出处 → write_skill_md 确认落盘，name 强制沿用库中条目；update_content_impl
                             #   interface=None 时保留已声明 inputs/outputs 不静默丢弃）；
                             # 技能内容红线（2026-08-20 确立，2026-10-31 放宽）：SKILL.md 约 150 行内；确定性的活（题录、渲染、格式桥接等）
                             #   用随包 scripts/ 固定脚本，SKILL.md 只写何时调用、怎么读结果；仍禁 JSON 中间件/lint 体系、
                             #   产出文件名与流水线接口（TASK.md 内联口径）不动、升级后同步 cp 进技能库（种子改完库不追平，见种子更新机制）；
                             # 删除保护（2026-09-03）：来源口径 = source 字段单一出处（builtin/ccode/local/zip/github/discovered，
                             #   ccode 为 create_skill 后加，旧自建记 local 无法区分、前端 fail-safe 按非自建提示）；
                             #   删除弹层（SkillsPage DeleteSkillModal）列影响面 + 内置不复活警告 + 导入来源，
                             #   delete_impl 先备份库目录进 skill-backups（留 5 份）再卸载；纯逻辑在 src/skill-delete.ts
                             #   （tests/skill-delete.test.ts）
  mcp_blender.rs             # Blender 官方 MCP 本机安装探测（只读：Blender 版本/插件文件/uv/仓库/TCP 9876）
  mcp_browser.rs             # 本地 Node/npx 与浏览器验收 MCP（Playwright / Chrome DevTools / DBHub 等）只读本机探测（`probe_node_mcp_setup` 仅探 Node/npx 与真实版本串，`probe_browser_mcp_setup` 区分任意 Chromium/Playwright 缓存与本机 Google Chrome）+ 托管截图目录 `<config_root>/browser-captures`（入 pdf.rs 读图白名单、启动自动清理 7 天旧图）
  mcp.rs                     # MCP 清单与分发（§6.15，规格 matrix §10）：统一模型→十家全部可写映射（codex/grok 均走 TOML 保格式读-改-原子写；agy 写 ~/.gemini/config/mcp_config.json，与桌面客户端共用，远程 serverUrl）、读-改-写一个键/段 + 备份 +
                             # 原子写 + 读回校验、JSONC 容错读、密钥引用转写（不落明文；引用值可存 mcp-keys.json，启动/体检注入）、stdio 裸命令名 resolve_binary
                             #   绝对化 + node shim 深化、相对路径命令拒写（跨 agent 必挂，报错引导改绝对路径）；
                             #   全局启用开关（enabled 字段：停用=移除各 agent 条目但保留 apps 映射，重开按原样重投；
                             #   停用期间编辑/拨开单 agent 开关只更新清单记意图，不动 agent 配置）+
                             #   连通性检测 check_mcp_server（stdio 拉起 initialize 握手 / remote POST 探活，每次尝试 8s 上限；
                             #   stdio 帧格式自适应：先发规范的 NDJSON 换行帧，server 秒退/首帧非法/超时再换
                             #   Content-Length 头帧重试一次，回包读取器两种帧都认；
                             #   env/header 的 $VAR 引用检测时先查 mcp-keys.json 再查宿主环境（scan_env_refs 整值+内嵌同口径）；
                             #   结果带 status 细分闭集 handshake/reachable/auth/not_found/error——401/403/404 判失败）；
                             #   明文密钥安全闸（审计收口 2026-09-08）：保存/粘贴导入/分发一律拒绝，只接受 $VAR 引用，
                             #   历史明文条目不删不崩但编辑/分发被拦至改成引用，移除方向不拦；
                             #   mcp/config_safety.rs = R17 按 (agent, versionId) 唯一目标配置备份还原（解决同名 settings.json/mcp.json 同秒碰撞，还原前核查外部编辑）、
                             #   未知扩展字段与 readonly 属性往返保留、目标配置脱敏差异预览及零秘密值可分享模板导出；
                             #   重命名受保护迁移（新名写好后移除各 agent 旧名条目）；
                             #   codex stdio env 改名引用（TARGET=${SOURCE}）明确拒写；
                             #   origin 来源标记（ccode/imported:<agent>/imported:json，空串=未知按收编对待；
                             #   收编条目删除默认仅从清单移除 keep_agent_configs，不动 agent 配置）；
                             #   外部状态同步 mcp_distribution_status 五态（off/ok/modified/missing/disabled_externally，只读、
                             #   探测失败按 ok 不报警；disabled_externally 仅 codex/grok 的 enabled 键与 codebuddy
                             #   disabledMcpServers 三家实证产出，codebuddy 分发/移除时顺带自清名单本条目）；
                             #   批量体检 check_all_mcp_servers（分波并发每波 4 个、一次性返回）+ 结果沉淀 last_check
                             #   （读-改-写只动该字段、编辑保留旧值）+ stdio 启动超时 startup_timeout_ms
                             #   （clamp 8s–30s 只被体检消费，收编 codex/grok startup_timeout_sec 带入）+
                             #   $VAR 预检 mcp_missing_env_refs（只读，前端保存/分发前非阻断警告）；
                             #   相对路径命令（./ ../ 开头）先解后拦（resolve_relative_candidates：基准序 = 条目绝对
                             #   cwd → 来源 agent 配置家目录 → 实证插件目录（仅 codex computer-use/plugins），收编/导入
                             #   命中存绝对路径 + cwd 规范化、不命中 fail-open 收进清单，分发试解失败才拒写）+
                             #   命令路径探测 mcp_command_path_status（ok/relative/missing 闭集，$VAR 引用不判）+
                             #   resolve_mcp_command_fix 一键修复候选（origin 推断来源 agent）
  internal_sessions.rs       # Mesa 内部对话保留期清理：统计 / 立即清理 / 开机后台每日一次；只删 internal + ccode-ai 临时目录或雷达隔离目录 + 未保留
                             # + 定时历史没引用（scheduler::referenced_sessions，「看过程」要用；2026-10-23），
                             # 永久删除、用量行保留；顺扫 ~/.claude/projects 下 ccode-ai 空壳目录（2026-10-17）
  session_builtin_tools.rs   # 把内置工具接入当前会话（R48 · V48A/V48B）：按会话用途（assistant/main_chat/readonly_discuss/plaintext_compatible）与细粒度权限开关开放最小可调用集合，由单一注册表 1:1 驱动 tools/list、direct_agent 工具集、模型提示说明与处理器拦截；原生工具会话与纯文本兼容会话共进同一 MainChatActionCardDto 待确认提案预览（0 自动执行），硬性拦截退役动作（delegate/run_own）、外部用户 MCP 同名接管、已关闭权限及文献/外部文件提示词注入指令并保留人工入口
  usage.rs                   # 用量统计（§6.11）：usage 事件提取、usage_daily 按天聚合、任务成本归因、订阅口径、
                             # 子模块 usage/indexing.rs（全量增量重建、批量 seen:% 预加载与单会话状态栏增量刷新 refresh_single_session_in，
                             #   共用 usage_write_lock 写锁与单会话原子事务）；
  usage/cost_accounting.rs   # 统计页、多栏协作桌与任务会话的统一费用拆账（R15）：共用用户 pricing.json 与汇率链，严格分离官方订阅额度内（official!=0）、按量已计价与缺价格未知范围（缺价格绝不记作免费，供预算护栏阻断未知计价续派）
                             # 复用提取器给接着聊取会话最后一轮的模型 last_session_model / Codex 思考档 last_codex_effort（2026-10-24）、
                             # model_input_prices（同一条定价链取输入单价，网关库一键配置认名字看不出的轻量档）、
                             # rebuild_locked 进程互斥（与单会话刷新共用写锁，防并发交错写翻倍，
                             #   三个全量调用点 rebuild_usage_index/get_usage_stats 首跑/usage_activity 走 rebuild_locked）；
                             # session_usage 单会话聚合（终端状态栏 token 段，经 sessions::find_session_meta_for_usage 定位单文件做增量索引，不触发全机重扫）；
                             # usage_activity 活跃度热力图：全历史非零日序列（day×agent×model 聚合 +
                             #   day×model 走 Bucket::cost 计价），先增量 rebuild 再查询、失败 stale=true 回落；
                             #   冷启动兜底（2026-10-15）：rebuild 超 USAGE_REBUILD_BUDGET_MS 先出旧数（refreshing=true），
                             #   后台刷完（USAGE_REBUILD_IN_FLIGHT 单飞）发 usage-activity-refreshed 前端补拉一次——
                             #   事件只在「等的人超时离开」时发，前端每周期最多自动补拉一回，三闸防事件→补拉自激环；
                             #   二期：usage_day_detail 单日明细（总量+按 agent 分解+会话列表，internal 沉底、
                             #   标题过 redact_sensitive_text，不触发 rebuild）+ usage_activity_agents
                             #   年矩阵（day×agent 四类合计，胶囊筛选用）；
                             # usage_trend / top_sessions：花费折线与最贵会话均跟随页顶范围，官方账号与 internal 不计费不进榜，
                             # 自定义标题出站前过 redact_sensitive_text；总额卡与折线/榜单同一计费范围，
                             # 官方/internal 的 token 量单列展示不计费（v3.255）；
                             # provenance v7 起按会话级登记（official 用启动 hint/恢复目标写 session_id 行，
                             #   启动时不知 id 的 agent 由重建索引按 session_meta.profile_id 解析认证方式兜底；
                             #   旧项目级行只回填 created_at 之前已存在的会话，不粘住新会话）；
                             #   session_meta.internal（无头 AI/定时巡检按会话 id 登记）纳入用量索引；
                             # 定价链 PriceChain 三层：用户 pricing.json > 公共能力库 cost > 内置表 BUILTIN_PRICING；
                             #   每层存 Price（输入 / 输出 / 缓存读 / 缓存写 / 1 小时缓存写；公共库与自定义价带缓存价，缺的按输入折算：读 1 折、写全价，
                             #   1 小时写恒 2 倍；人民币自定义价按汇率折美元）；Claude 的 1 小时缓存写单列 cache_write_1h，
                             #   usage_pricing_preview 给设置页说「不填时按什么价 · 管到哪些模型」
                             #   （高层任意前缀命中即胜、同层最长前缀优先——用户写短前缀即覆盖低层细分代；
                             #   内置表口径 2026-08-31 各官方页，跨代改价给新代加更长前缀、旧价留给老会话归属）
  subscription_quota.rs      # 订阅余量查询（用量页「订阅余量」卡，多供应商一张卡可切换，2026-09-19）；
                             #   编程套餐识别的唯一出处 is_coding_plan_url（网关测试不直连、后台自动挑连接排除也用它；
                             #   与前端 plan-quota.ts gatewayHasPlanQuota 共读 tests/fixtures/coding-plan-urls.json）：
                             #   智谱 / Kimi For Coding（api.kimi.com 国内 / api.kimi.ai 国际）/ MiniMax（minimaxi.com·minimax.cn 国内、
                             #   minimax.io 国际；国内额度恒查 api.minimaxi.com）三家；官方账号行由 official_quota.rs 并发查、排在网关行后，
                             #   共用 DTO / 缓存 / settle_fresh 失败回落；「去控制台」地址随行下发（DTO console_url，前端不拼）（火山方舟未接——控制面 OpenAPI 需 IAM AK/SK
                             #   签名，与网关单密钥模型不符，待网关加 AK/SK 字段后单批做）。
                             #   智谱额度 GET /api/monitor/usage/quota/limit（limits[] type∈TOKENS_LIMIT|CREDIT_LIMIT、
                             #   unit 3=5h/6=周锚定禁按重置时间排序、percentage=已用；cc-switch/CodingPlanQuota 口径）+
                             #   重置卡 GET|POST /api/biz/customer-package-reset/{list,use}（OmniRoute 口径：信封
                             #   success+code∈{0,200} fail-closed、双桶截断不当 0 张、code 1001=密钥失效、
                             #   卡条目多别名 + status consumed/redeemed/… 不可用 + 无时区时间戳分区域：bigmodel.cn 北京时间 +8（用户官网比对实测修正）、z.ai UTC；
                             #   DTO 暴露每类最早过期时间（临期提示 + use 优先消费最早过期的卡））；
                             #   Kimi GET api.kimi.com/coding/v1/usages（limits[] 多模型 5h 窗取 utilization 最紧、
                             #   usage=周窗、used=limit-remaining）；MiniMax GET /v1/api/openplatform/coding_plan/remains
                             #   （general 条目、字段是剩余百分比要反转、周桶仅 current_weekly_status==1）；
                             #   窗口 DTO 除 used_percent/resets_at 外另有 used/total 绝对值（2026-09-21）：
                             #   智谱 limits[].currentValue/usage 就是已用/总量积分（实测周窗 140023/140000 超发
                             #   如实透传不在解析层钳），Kimi limit/remaining 是配额点数，MiniMax 只回百分比 → None；
                             #   **只有字段真的给了才带**（缺 limit 不拿兜底 1.0 当总量），前端两个都有值才显示；
                             #   parse_zhipu_quota 用 PlanWindow 直接装中间态——它自带 window 字段，
                             #   归周窗时**必须改窗名**（旧版是 push 时才贴标签，漏改会让两根条都写「5 小时」）；
                             #   智谱 5h 窗实测不回 nextResetTime → 认 None 不编时间；
                             #   重置卡仅智谱支持（DTO reset_cards_supported，其余家不渲染该行）；
                             #   团队版 = 网关 headerEnv 带 bigmodel-organization/project 隐式识别（?type=2 + 两头）；
                             #   Bearer 鉴权（裸 key 亦通，智谱两者都认）；密钥只在 Rust 层出 keys.json 绝不进 DTO；
                             #   用卡（plan_use_reset_card）是消费性写操作——显式命令 + 前端确认弹窗，成功作废缓存；
                             #   2 分钟进程内缓存（对齐用量页可见期自动轮询，页面不可见即停）+ 瞬时失败回落上次成功值
                             #   标 fromCache；无后台轮询；不注出网代理；
                             #   复用 reqwest Client（连接池，勿退回每请求新建 Client = 每次重新握手）；
                             #   plan_quota_overview 网关与官方账号全并发，经 QuotaPartialSink 按完成顺序渐进发 `plan-quota-partial` 事件（快的不等慢的）
  official_accounts.rs       # 多官方账号管理（2026-11-21，docs/archive/design/design-multi-official-accounts.md）：OfficialAccountMode（Default / IsolatedDir）
                             #   与 OfficialAccountRef；六家目录隔离（CLAUDE_CONFIG_DIR / CODEX_HOME / GROK_HOME / KIMI_CODE_HOME / GEMINI_CLI_HOME /
                             #   CODEBUDDY_CONFIG_DIR）创建/探测/删除与会话根枚举（隔离号探测并发跑，只看登录在不在，邮箱 / 套餐问官方 CLI
                             #   或读非令牌字段，不解 id_token）；Antigravity 只看登录凭据在不在（不读内容）。
                             #   红线：不收集 / 保存 / 刷新官方订阅令牌（safety.md「官方订阅令牌红线」）；旧版 agy 托管快照多号 2026-12-01 撤下，
                             #   retire_agy_snapshots 启动时删 official-accounts/agy-accounts.json、把旧 managedSnapshot 连接改成普通官方连接（幂等）
  official_quota.rs          # 订阅余量卡的官方账号行（2026-10-31 起；2026-12-01 改为只经官方 CLI，safety.md「官方订阅令牌红线」）：
                             #   每个账号一个独立并发任务 + 2 分钟缓存前置 + 流式推送；Claude（默认 + 隔离 CLAUDE_CONFIG_DIR）：auth status 认登录、
                             #   `-p /usage` 文字解析 5 小时 / 本周（parse_claude_usage_text，本机时区）；Codex（默认 + 隔离 CODEX_HOME）：
                             #   auth.json 只看 tokens 段在不在，app-server account/read + rateLimits/read，重置卡 use_codex_reset_card 经 consume；
                             #   Antigravity 默认 `agy --print /usage` 仅映射自家 Gemini 桶；Grok / Kimi 登录在只出「暂不提供」行（note）；
                             #   后台自动查须配出网代理，没配只出说明行、手动 ⟳ 才查。不读令牌、不直连厂商接口
  official_cli.rs            # 拉起官方 CLI 取官方账号信息（2026-12-01，取代 official_renew.rs）：outbound_for（后台查须配出网代理，用户显式操作才放行无代理）、
                             #   Claude auth status / `-p /usage`（须为本地命令）/ auth logout，Codex app-server stdio JSON-RPC 会话（CodexAppServer）；
                             #   清网关变量、固定家目录运行；Mesa 不碰令牌，续期由 CLI 自己做
  official_login.rs          # 官方账号卡片式登录会话（2026-12-07）：按 Agent 登录方式（Codex browser/device、Claude claudeai/sso、agy acp --login 等）
                             #   拉起本机未修改官方 CLI 的 PTY 会话，从去 ANSI 输出提取公开登录链接与一次性设备码（日志行经 redact_sensitive_text 脱敏），
                             #   支持提交回调输入、取消与退出应用清理（shutdown），绝不读/存/刷新 OAuth 令牌；无独立登录子命令的家返回 needsTerminal 兜底
  gateway_balance.rs         # 网关余额查询（用量页「网关余额」卡，与订阅余量并列，2026-09-20）：
                             #   New API 兼容预付钱包，出卡零配置（槽 URL 主机命中 zetatechs.com 即出；加站点 = WALLET_HOSTS 加一条）；
                             #   公开 GET {origin}/api/status 取 quota_display_type / quota_per_unit；
                             #   钱包优先：keys.json `{id}#wallet` 系统访问令牌（cc-switch PAT，不是推理 sk-）打
                             #   GET {origin}/api/user/self，带 New-Api-User 等兼容头（all-api-hub 口径）；
                             #   无令牌再试推理密钥（多数站 401 不当成密钥失效）→ /api/usage/token/ → billing；
                             #   source=wallet|token；不限额度且无钱包数字时改口去网关库填令牌；
                             #   DTO 带 account（/api/user/self 的 display_name→username，**绝不取 email**）与
                             #   token_name（/api/usage/token 的 name）：account 是前端「同站合并成一张卡」的分组键，
                             #   同站两个账户必须分成两张卡，拆掉它就会把两个账户的余额混一张；
                             #   「去钱包」={origin}/wallet；密钥只出 keys.json 不进 DTO；2 分钟缓存 + 瞬时失败回落；
                             #   不注出网代理；不做 usage script / 探测全部网关
                             #   **等待结构（2026-09-21 用户实测「刷新很慢、不如智谱那个快」后重做，勿退回）**：
                             #   多网关并发 spawn 再按序收（三网关顺序 ≈2.1s → 并发 ≈0.66s，本机实测中位）；
                             #   /api/status 按 origin 进程缓存 10 分钟（同源多网关只打一次，失败回落旧值再回落内置默认）；
                             #   「密钥额度」端点写尾斜杠 /api/usage/token/——不带斜杠该站 301，跟一跳白多一个 RTT；
                             #   改等待结构前先量单请求 TTFB（本机 status ≈1.0–1.5s / self ≈0.8s / token ≈0.7–2.0s），
                             #   慢的是串行 × 网关数，不是某一路慢
  pricing.rs                 # pricing.json 读写与校验（定价链最高层，原子写）；parse_entry / parse_entries 是条目唯一解析口径
                             #   （老格式 [输入, 输出] 或 {input, output, cacheRead?, cacheWrite?, currency?}），写入校验与 usage.rs 算费共用
  cli_permission.rs          # 各家 CLI 本机默认权限的只读探查（cli_default_permission：Claude permissions.defaultMode、Codex approval_policy/sandbox_mode → 白话一句），返回 {tier, short, detail}（tier = 对应权限菜单哪一档；Codex 因 Mesa 强制 workspace-write 只看 approval_policy），聊天权限菜单标「本机设置」用；不改任何 CLI 设置
  app_icon.rs                # 设置 → 外观「应用图标」：跟随系统 / 深色 / 浅色，只换运行中的程序坞（NSApp）、主窗与托盘图标；图像由 scripts/gen-icons.mjs 生成在 icons/runtime/，打包图标不归这里管
  about.rs                   # 「关于」分区后端：read_third_party_notices（include_str! 嵌随包许可清单）+ build_info（平台/架构/渠道）；清单由 scripts/gen-third-party-notices.mjs 生成，改依赖后必须 npm run gen:notices 再提交
  feedback.rs                # 反馈通道后端：FEEDBACK_ENDPOINT 常量（None=mailto 回落，公司端点上线改这一行）+ submit_feedback（POST JSON，15s 超时，表单+环境行+截图 Base64）+ save_feedback_images（邮件通道截图落盘 Downloads/ccode-exports/mesa-feedback-<时间>/）+ 邮箱直发（send_feedback_smtp：lettre+rustls，截图与诊断包真实附件；授权码经 profiles::set_shared_key 存 keys.json 键 feedback-smtp，0600 持锁；配置存 settings feedbackSmtp）。诊断包附件只收路径、后端经 checked_diagnostics_path 白名单（导出目录 + ccode-diagnostics-*.zip + 非链接 + ≤20MB）自读。端点启用前需验证 8MB 级 JSON 的 IPC 与超时。submit_feedback 的 chatSnapshot 经 chat_snapshot_text 纯函数去控制字符、按已存密钥与常见前缀打码、超长留尾（供项目助手「报告给开发者」附带问答记录）
  settings.rs                # 应用设置（settings.json）：字体/scrollback/渲染器（terminal_renderer：auto/dom/webgl，Mac 默认清晰、Windows 默认流畅，读时闭集过滤）/汇率/镜像/主题/OS 通知/精确注意力
                             # （hooks_attention 按 agent map，旧 claude_hooks_attention 仅反序列化兼容迁移）
                             # /会话自动命名开关（auto_title_sessions 默认开，关 = ai.rs 起名/补名命令全停；
                             #   闸门读 auto_title_sessions_enabled）
                             # /底部状态栏统一开关（status_bar 默认开，终端/聊天两层同进退；关 = 都不渲染，
                             #   切层不改终端行列数，invisible 占位机制退役；旧 status_bar_in_chat=false 读时迁移为关）；
                             # terminal_color_report 默认开（Windows：ConPTY 吞掉 OSC 底色查询，浅色主题下
                             # 主动把前景/底色推给 gemini/qwen；白名单外的 agent 推了会变输入框乱码，
                             # 见 docs/conventions/terminal.md）；
                             # hidden_profiles = 软停用（自动路径跳过、手动可用；v3.142 起不再是纯展示偏好）；
                             # active_global_profiles = 「设为全局」追踪（agent→profile id，record/clear_active_global
                             # 维护、不走 patch、clear_profile_refs 同步清引用；只代表「上次由 Mesa 写入」非绝对生效态）；
                             # outbound_proxy = 出网代理（注入官方账号启动与组头登录；2026-09-19 起下载侧同源注入——
                             #   agent 安装/更新、依赖安装、字体下载走 download_proxy_env（大小写成对，curl 只认小写 http_proxy），
                             #   更新检查的 npm view/brew info 同注；国内镜像主机（TUNA/南大 ghcr）并入 NO_PROXY 直连不绕代理；
                             #   用户环境已带任一代理变量时不覆盖。网关启动仍不走；extra_env 同名键覆盖；校验 http(s)/socks5，空串清除）
  settings/storage.rs        # 应用本机占用统计、可再生缓存清理与孤儿工作树扫描（自 settings.rs 拆出，R30）：app_storage_usage_in 分项提取侧聊/回退点/会话备份关联项目与日期，clear_storage_entry_in 支持草稿引用路径保护、不完整扫描拦截与可注入回收站回调（测试零触真实系统回收站）
  grok_login.rs              # Grok 卡在续期过期的 xAI 官方登录上（2026-10-26）：grok_login_check 读 auth.json 判过期 +
                             #   日志 network_unreachable / 启动时探 auth.x.ai 判卡住（只读）；grok_logout 跑 CLI 自己的
                             #   grok logout 后重读确认清掉（别的标签占锁没清掉要报错）；$GROK_HOME 优先
  html_preview.rs            # 本地 HTML 预览专用协议 mesa-html（2026-11-20）：html_preview_put / release 登记整页换一次性令牌，
                             #   serve 按令牌吐页面并附隔离 CSP（sandbox 无 same-origin、connect-src 'none'）；红线：IPC 只靠主框架注入挡住，
                             #   禁开「所有框架」注入脚本（safety.md「本地 HTML 预览」）
  hooks.rs                   # 精确注意力标记（八家 hooks 桥接）：BRIDGE_SPECS 每 agent 一张桥接规格（claude/qwen/
                             # codebuddy/gemini/kimi/grok/codex/agy；cursor 无「等待确认」等价事件、opencode 无 shell hooks
                             #   形态，两家未接入），写各家 hooks 配置（备份留 10 份 + 原子写 + marker 合并/移除 +
                             #   损坏拒写；grok 整文件归 Mesa、外来文件拒覆盖；agy 写 ~/.gemini/config/hooks.json 命名组 mesa-attention），机制调研录 matrix §12；
                             # 事件日志解析双信封（snake_case/camelCase）+ 事件名去下划线小写归一 + grok Stop 只认
                             #   reason=end_turn + 会话归属双键匹配（session_id==文件主名 或 transcript_path==完整路径），
                             #   10 分钟 TTL 回落尾部推断不变；Stop / AfterAgent 判 settled（确定收尾，同会话文件
                             #   turn_duration / task_complete）；settings 字段 hooks_attention: map<agent,bool>
                             #   （旧 claude_hooks_attention 仅保留反序列化兼容迁移）；
                             #   session_confirm_detail（2026-08-24）：confirm 时从 payload 提取「在等什么」摘要
                             #   （message/tool_name/title 尽力而为），聊天层审批卡片用；
                             # 2026-10-20：hook 命令整行一次写入、记 CCODE_TAB_ID（日志第二段，旧格式照读）、payload 截 64KB
                             # 2026-10-20 二：Windows 上每次启动注入的两家（Claude / CodeBuddy）有原生 hook 程序就用它——
                             #   native_hook_exe 找随包的 mesa_helper（hook 模式，经 image_gen::find_bundled_helper，开发态在 target/debug/deps/），试跑 --probe 确认；
                             #   找到就同步跑（launch_hooks_async 返回 false），找不到照旧 PowerShell 脚本 + 后台；写全局配置的四家（gemini/kimi/grok/agy）
                             #   用 global_hook_command：helper 拷成 hooks-state/ccode-hook.exe、路径不加引号（三种宿主都认），不行退回 .ps1
                             #   （PostToolUse 2KB，截断按字段名兜底）；launch_hooks_value = Claude / CodeBuddy 每次启动注入的 hooks；
                             #   launch_injected 五家设置页不给开关、precise_enabled 门控；migrate_launch_injected 启动收回以前写的全局条目；
                             #   launch_hooks_async（只 Windows 的 Claude Code：hooks 带 async + 另挂 PermissionRequest）；
                             #   Windows 共用脚本 ccode-hook.ps1 只删回车换行、写日志撞车重试，正文改了启动时替换；
                             #   状态日志 / 备份目录走 storage::config_root（测试可重定向）；
                             #   real_data_dry_run_migrate（ignored）= 对真实配置的拷贝干跑
  grant.rs                   # 授权范围（2026-11-08，design-autonomy-roadmap.md §4）：Grant（联网档 mesa_only / academic / open + 每次预算）→
                             #   plan_for 按家给权限参数与人话摘要（Claude sandbox 段 + Bash 整体放行 + WebFetch 按域名 + --max-budget-usd；
                             #   Codex workspace-write + 联网开关 + writable_roots；其余写明做不到）、merge_claude_settings 并进 --settings 覆盖文件、
                             #   grant_preview 命令；调用方 ai::run_agent_task_granted（定时任务），预算旁路 ai::BudgetWatch
  inst_access.rs             # 机构访问通道（2026-09-16）：人登录一次、系统复用会话——登录窗（Tauri WebviewWindow
                             #   label=inst-login）Cookie 落 0600 inst-session.json（值绝不出站，状态 DTO 只有
                             #   域名/条数/时间）；EZproxy/OpenAthens 前缀 ?url= 改写（settings institutional_prefix，
                             #   书签式前缀自动剥尾部 url=，「官网」按钮经 proxy_wrap_pub 套前缀）；落地页 citation_pdf_url meta + 常见 PDF 链接
                             #   形态提取；fetch_via_session_ex 手动逐跳跟重定向（每跳按 host 重算 Cookie 头，登录窗取 PDF 用）。
                             #   硬边界：不存机构账号密码/不做无人值守自动登录；scheduler/无头不携带会话。
                             #   2026-11-09 程序化取全文整条撤掉（fetch_paper_fulltext 阶梯、fetch_via_channel、oa_pdf_url_for、代下队列）。
                             #   登录窗轮询走独立线程（Windows cookie API 在主线程同步调用会死锁）。
                             #   窗内 PDF 落盘走**单一下载漏斗**（2026-09-16 终局，勿再加拦截层/页→本机回传）：
                             #   builder 注册 on_download（Requested 把落点改写 <config>/ccode/tmp/inst-dl/、
                             #   Finished 按 url→落点 map 对账读文件 → %PDF- 魔数校验 → 多槽暂存（唯一文件名，
                             #   inst-pdf-relayed → App 层 inst_save_relayed_pdf 落 papers/）；页侧 LOGIN_INIT_SCRIPT
                             #   常驻 ⤓ 胶囊（2s 周期重检直链）+ __mesaGrab（a[download] 按钮 → 合成
                             #   a[download] 走 WKDownload → fetch 魔数校验）；点 /doi/pdf/ 拦住改保存
                             #   （WKWebView 内联 PDF 无保存入口）；/doi/epdf/ 放行（Wiley/ACS 阅读页）；
                             #   直链存成网页则改开阅读页。on_navigation 拦 pdfish 后 Rust 用窗口会话直拉（绕过
                             #   页内 CORS，MDPI 的 mdpi-res.com 等 CDN），失败再回落页侧 grab；about:blank
                             #   document-start 刷浅底防开窗黑屏。wry：download 属性走下载委托、application/pdf
                             #   主框架导航被内联渲染——结论记 pipeline.md「机构访问通道」。
                             #   ScienceDirect（2026-09-16 晚）：不放 citation_pdf_url、PDF 链接是 PII 路径不含
                             #   DOI（通用探测两条路全落空）、View PDF 是 JS 弹层按钮——mesaSdPdfUrl 三级
                             #   （#pdfLink href → 内嵌 JSON pdfDownload.urlMetadata token 直链 → 按 PII 构造
                             #   /pdfft?download=true）；**SD 终局（三形态实测 + wry 源码）**：下载式请求
                             #   （a[download]/WKDownload action）被回 HTML、普通导航被 wry 内联渲染白屏
                             #   （wry navigation_policy_response 只看 canShowMIMEType、无视 Content-Disposition）、
                             #   blob 下载 Finished 挂起——唯一通道 = 页内 fetch 取字节 + mesaChunkRelay
                             #   分片回传（块长 61440=3 的倍数——65536 时非末块 btoa 自带 == 填充、拼接
                             #   解码必挂；先 mesa-chunk://b/{total} begin 握手、Rust 只收握手后 60s 内
                             #   块数吻合的分片，逐块解码；mesa-chunk://c/{seq}/{total}/{b64} 合成锚点导航，
                             #   Rust on_navigation 收片取消导航，不受 CSP/混合内容限制；收齐解码校验走既有
                             #   inst-pdf-relayed 入库链；Zotero Connector 页内取字节带外送回的 webview 等价物）；
                             #   胶囊创建即上文案（空胶囊=黑圈）；View PDF 命中后 closest('a[href]') 沿祖先找
                             #   href、未检出直链 1.5s 宽限重测。SD 交互终态（用户拍板「进 View PDF 再下载」）：
                             #   SD 页面不拦 View PDF（mesaIsSdPage）、grab 不点站方下载控件——让站方阅读器
                             #   打开，mesaPdfUrl 内嵌扫描（iframe/object/embed）取 PDF 地址走分片回传。
                             #   页侧通用分型层（同日深夜，按清单出版商收口，只加失败救援不动已通路）：
                             #   mesaVerifiedGrab 验证式抓取（同源 pdfish 先 fetch 验明正身，验明后对真实 URL
                             #   合成 a[download] 走 WKDownload——**禁 blob→a[download] 落盘**：macOS 上
                             #   Requested 后 Finished 挂死（20:33 实测），__mesaDownloading 有 90s 看门狗；
                             #   HTML 中间页由 mesaIntermediaryNext 解析 meta refresh/redirect-message/
                             #   iframe·embed·object 内嵌 pdfish 再取，≤3 跳；Wiley/ACS 型 /doi/pdf/ 经
                             #   mesaViewerUrl 非空跳过）；mesaPdfUrl 第二遍单链采用（RSC articlepdf 只带
                             #   DOI 后缀/IEEE arnumber 不含 DOI 前缀——文章页全页唯一 PDF 链才用）；
                             #   Rust got-html 回救 __mesaGrabVerified（拿到网页时页侧解析重试，Wiley 型仍走 epdf）。
                             #   出版商分型纪律（用户指令，勿顾此失彼）：每家期刊 PDF 供给形态不同（已实证
                             #   通用meta/DOI内链/Wiley-epdf/MDPI-CDN直拉/编号链(RSC·IEEE)/中间页(SD·IEEE)/
                             #   SD复合/签名直链八型），为一家修问题只动该家命中的最窄分支、禁改通用路径，
                             #   收尾逐一回归各型——细则见 pipeline.md「机构访问通道」⑦。
                             #   收货通道 A/B/C（同日深夜用户定稿「让真实浏览器干浏览器的事」，Mesa 只收货）：
                             #   A download_inbox.rs 监听系统下载目录 + Chrome/Edge/Firefox 自定义默认下载目录收 PDF，另读 Chromium 系 History 库的下载记录补「另存到别处」（只在有登记时、副本只读即删，见 safety.md）（inst_browser_open 调起系统浏览器
                             #   + 登记归属，六层过滤链收货进既有入库链——高置信命中收完进回收站、
                             #   兜底关联（文件名没对上号）原件留在下载夹并弹 inst-pdf-attention 横幅；
                             #   终端只印启动/失败/收货结果，不去重跳过刷屏——macOS 一次落盘连发多条
                             #   FSEvent）；B 浏览器会话复用
                             #   （设置页「学校图书馆」主路径「登录学校账号」，内嵌窗留回落）；~~C 浏览器扩展 + native messaging~~ 2026-11-09 撤掉
                             #   （extension/、browser_bridge.rs、helper 的消息循环一并删除）。bin/mesa_helper.rs 现只按子命令分派：
                             #   2026-10-20 起有 `hook <日志> <截断字节>` 模式：Windows 上给 CLI hooks 写状态日志，只用标准库，见 hooks.rs；
                             #   2026-10-23 起另有 `image …` 出图模式：调 ccode_lib::helper_image，唯一会读 keys.json 的模式，见 image_gen.rs；
                             #   2026-11-03 起另有 `peek agents|runs|changes` 看一眼模式：调 ccode_lib::helper_peek，只读 app.db，见 peek.rs；
                             #   2026-11-05 起另有 `svg-render` 科研做图模式：调 ccode_lib::helper_svg_render，图纸 SVG 转 PNG / PDF，不联网不读密钥，见 svg_render.rs）
                             #   内嵌窗漏斗保留——细则见 pipeline.md ⑧
  fonts.rs                   # 终端字体打包与 brew 一键安装（Maple/Sarasa/Iosevka）
  direct_llm.rs              # 无头 AI 直连 HTTP 模型引擎（2026-12-08）：面向用户自带按量 API Key / 网关（`AccountType::Api` 与 `gw:<gateway_id>`），统一经全局 keep-alive `reqwest::Client` 直连四大协议（OpenAI Chat / Anthropic Messages / OpenAI Responses / Gemini GenerateContent），支持 SSE 流式输出、精确用量与消费护栏（`gateway_balance::check_gateway_spend_guard`）、`CaptureHandle` 即时取消、代理回退与轻任务思考档降档；严格跳过官方订阅（`AccountType::Official`）、编程套餐端点（`is_coding_plan_url`）、Cursor 私有协议与含自定义 `extra_args` 的连接
  direct_agent.rs            # 内置物理只读多轮工具引擎（2026-12-08）：在 Rust 进程内直接驱动 `direct_llm` 工具调用环（零 CLI 启动、零 `mesa_helper` 子进程），内置路径沙箱锁死的 `read_file` / `glob_files` / `grep_files` 三件纯只读文件工具，并支持额外结构化提议工具（供负责人私聊 `run_direct_owner_dm` 直出 `propose_draft_plan` / `propose_kickoff_ready` / `propose_task` 卡片）、供项目助手进程内直调 `assistant_mcp::McpSession`（持久化多轮历史 `direct-session.json`）以及审稿人 / 研讨 / 群内 `@负责人` 与 `@专家` / 侧边提问走 `run_direct_readonly_inspect` 高速只读查项目
  ai.rs                      # 2026-12-08：纯文本无头调用与 `ai_inspect_readonly` 对 `gw:*` 及合资格 API 连接优先走 `direct_llm` / `direct_agent` 直连快路；CLI 回落全面瘦身（Claude `--tools "" --strict-mcp-config --setting-sources ""` + `disableAllHooks: true`，Grok 禁写/禁搜索/禁子 Agent，轻任务降思考档）；`retitle_all_sessions_impl` 升级 4 路分批并发补名；`ai_prompt` / `ai_commit_message` / `ai_summarize_session` 支持可选 `stream_id` 推 `ai-stream-<id>` 流式文本；
  ai_effort.rs         # 思考档按档超时查表、流式 thinking_tokens/rate_limit_event 解析与引擎层无头续聊参数校验（独立体验批，2026-12-14，挂载为 ai::ai_effort）
                             # 2026-11-14：inspect_readonly_args 扩至 claude-code / codex / kimi（0600 临时 --agent-file）/ grok（dontAsk + read-only + --tools + --deny use_tool，不传 --add-dir）；parse_oneshot_output 补 kimi / grok / agy 结构化输出与单次用量（落盘 CLI 不写 record_ephemeral_usage 防双计）；ai_prompt_impl_full 对显式指定或 consult / project-assistant 放行 agy，resolve_profile_from 自动回落跳过 agy（2026-12-01 起整档跳过编程套餐连接，只剩套餐时报错）；
                             # 2026-11-04：ai_prompt_impl_full（项目助手：effort 只压已设的思考档 lower_effort、on_line 逐行回调；Claude 走 claude_stream_args 的 stream-json）、feed_lines 切行；
                             # 2026-11-02：run_agent_task 跑的期间登记锁定的会话（headless_session_of，跑完即撤），卡住检测据此看会话文件有没有在长；
                             # 无头 AI 调用层（一次性调用对 claude/codex 不落盘 + JSON 记账：headless_oneshot_args / parse_oneshot_output）：一次性 prompt + 提交信息/摘要/PR 描述/冲突建议/提炼接力简报/评审沉淀起草（只写下一步还没有的约束，无新约束返回空）；
                             # 会话自动起名：先判手改/临时标题再读对话；材料指纹 title_basis 没变不问 AI；步骤 / 工作区会话附背景
                             #   （title_background：项目名、步骤名、TASK.md 标题与课题主题）；去重参照 pick_reference_titles（相近优先、最近补满）；
                             # resolve_profile_from 最近使用回落跳过官方账号（OAuth 过期会甩 CLI 日志；显式/专用仍尊重）；
                             # 失败走 summarize_headless_error，不把 stderr 整段回给前端；401 invalid_api_key 按
                             #   「报错 URL host × 绑定 base_url host」细分：发去 api.openai.com 而配置是网关 = 渠道路由错
                             #   （引导重设全局默认），网关自己拒 = 密钥错（引导重填），该判定必须先于 401+unauthorized
                             #   归官方账号失效的笼统分支；
                             # headless_task_args/run_agent_task 供 scheduler 复用（定时任务要写项目文件，codex 用 -s workspace-write）；
                             #   run_agent_task 收尾时把会话 id（锁定的 --session-id 或输出里抠到的）记到 Run 上（定时历史「看过程」用）；
                             # 会话自动命名（ai_auto_title_session early/final + ai_retitle_all_sessions 补名去重）：
                             #   settings::auto_title_sessions_enabled 关 = 两命令入口直接跳过（最终闸门在此，前端跳过只为省白跑），
                             #   补名批循环逐轮复查闸门（中途关掉即停）；retitle impl 闸门收进参数是关停语义的单测锚点
  schedule_events.rs         # 事件规则的目录事件源：validate_folder（项目内相对目录、不碰 .git/.ccode）、list_files（跳点开头与符号链接，5000 个 / 6 层上限）、
                             # diff（连着两次 tick 大小+修改时间不变才算落稳）、scan_folder（快照存配置目录 schedule-events/<id>.json，首次只记底）、reset
  scheduler.rs               # 定时雷达（v3.75；v3.79 起技能可选；v3.218 新建巡检技能：草稿 .ccode/drafts/watch-*，确认才入库分发）：
                             # 分轮跟进：任务级授权/持久初始评审基线/waiting/later，原身份续跑、不播种半成品、失败暂停；核心与桌面复用同一执行路径
                             # 2026-11-12 在途事件批次与 pending 同次落盘，调 CLI 前关联 Run、收尾同次写历史；不明执行保留事件并暂停，未执行批次退回
                             #   2026-11-08 create_paused_schedule：派活单一键建（order_skill_md 按单子生成 SKILL.md、不调 AI，建好 enabled=false）；
                             # 2026-11-02 事件规则：Schedule.event（folder/radar/phone × record/run）+ pending_events；tick 先 scan_event_sources、flush_recorded_events，
                             #   直接跑档进 collect_due，跑起来 take_pending_events；push_project_event 给雷达采纳与手机投递用；RunRecord.origin 记规则版本与文件；
                             #   2026-11-04 每周花费上限 EventRule.weekly_cap_usd：flush_recorded_events 锁外按近 7 天历史会话算花费（usage::sessions_cost_usd），到了 apply_cost_cap 记一行只记录；
                             # 2026-10-20：Windows 上 Codex 用非提权沙箱时任务说明追加「读写文件用绝对路径」（codex_win_unelevated_note）；
                             #   沙箱覆盖参数本身由 ai.rs codex_win_sandbox_for_run 加（用户确认过、自己没配才加），判定在 agent_specs.rs
                             # schedules.json（每日/每周+时分，本地时区）、60s tick + 启动补跑
                             # （漏跑 coalesce 只补一次）、执行模型 2026-10-16 起跨项目并行（due 各自 spawn；同项目 project_lock 互斥防并行写坏追加台账，tick 在跑 ≤2 防启动尖峰；手动立即跑不占额度但受同项目互斥；拉起发 scheduler-run-started、ScheduleDto.queued 支撑「排队中」；锁序恒 任务锁→项目锁、sched_lock 恒叶子）、
                             # 无头拉起 agent 在任务隔离 worktree 跑技能（每轮先从主仓播种：收件箱/跟进/引文与只读种子 included.*/reading-list 镜像、watch-seen 取并集——seed_watch_isolation，2026-10-17 取代「没有才拷」；项目根只用于归属与采纳；非 Git 项目明确失败；显式 sentinel 才允许主仓写入；人点「采纳进项目」才把本轮新增并进主仓——watch_review::adopt_at 按条目追加、watch_path_denied 硬排除流程正典、lit_watch::adopt_watch_pdfs 只拷本轮新下未排除的 PDF；未钉连接按项目默认取连接（pick_project_default）；2026-10-13 起：已采纳记录明确拒绝重采纳（find_run_record）、run_marked_adopted 是 decide 的后端闸门；历史行可删（schedule_run_delete：账行/事件/历史行/冻结证据），删任务/移项目必级联（purge_schedule_side_effects，worktree 走回收站）；默认 lit-watch，prompt 按技能分派（lit-watch 文案明锁不写 included/index/references.bib）：
                             # lit-watch 专用文案不动、其他技能通用模板，非 lit-watch 跑前检查已分发，30 分钟超时（2026-10-03 由 600s 提高））、
                             # 历史留 20 条、跑完发 scheduler-run-done 事件（App.tsx 全局监听弹 OS 通知，复用长任务通知开关）；
                             # RunRecord.newEntries 新命中计数；2026-09-29 起界面不再写关联步骤，保存时清掉旧 linkedStep
                             # （跑 lit-watch 前后数 inbox.md `## ` 标题数取差，超时/失败不记；项目配了雷达筛选时
                             # 前后各数一次过滤后条目取差，推送/收件箱胶囊只算符合筛选的）
                             # 2026-10-23 运行管理（细则 pipeline.md「定时雷达 · 运行管理」）：Cadence/latest_slot/next_slot 五种周期；
                             # last_slot_at + apply_skip 跳过记账（同因合并、同刻幂等）；classify_trigger 准点/补跑（应用没开、电脑睡过）+
                             # missed_before 只数 7 天；run_context_prompt 把原定时刻/上次成功/附言写进任务说明；RunRecord 记 agent+session_id
                             # （referenced_sessions 给内部对话清理豁免）、noop、trigger、note；gate_reason 积压闸门（只认带 trigger 的新记录）；
                             # apply_run_record 定时触发连续 3 次失败 / 钉的连接被删 → 自动暂停，reenable 清原因并把已处理拨到当前；
                             # AwakeGuard 运行期间防空闲睡眠（macOS caffeinate -w / Windows SetThreadExecutionState）；
                             # 跨轮记忆 .ccode/watch/<id>/memory.md（seed_memory 新者为准、adopt_memory 采纳带回、schedule_memory_read/write）；
                             # run_schedule_now(note)；每任务 timeout_minutes；草稿 .schedule.json 周期建议（read_schedule_suggestion 闭集校验，
                             # commit_watch_skill_draft 收人确认的周期）
  scheduler/project_ops.rs   # 项目归档、搬迁与跨机移交对 schedules.json 的联动操作（R09，自 scheduler.rs 外抽）：按项目统计启用/暂停计划、归档显式暂停计划（恢复绝不自动重启）、搬迁同步更新 project_root 及跨机移交包暂停态计划导出/导入
  followup.rs                # 跟进授权限额与 mesa-receipt 闭集校验、仅补闭合 fence 的确定性格式修补，不调 AI 或执行工具
  background_core.rs         # 同二进制 --mesa-core 无窗口独立定时核心：默认关闭、OS 单实例锁、私有启停/手动启动/取消记录，退出等执行与调度收尾
  lit_watch.rs               # 文献雷达应用层（v3.95）：巡检产物解析 DTO（notes/inbox.md 有效文献块含 watch-run 批次标记日期、上限 500 条；
                             # 漏写批次时 stamp_undated_inbox 只插入标记行：冻结前按本次完成日、打开雷达时按最近已采纳成功巡检；
                             # repair_watch_batch_dates 供空态「按巡检日补记」，已有任一条带日期则不写；
                             # papers/watch-followup.md 付费墙待办、watchlist.md 订阅读写整表写回保留注释行（整表写只来自弹层「保存」；「编辑源文件」前走 ensure_watch_subscriptions_file，存在不动）、included.md 精读清单
                             # 增删去重）+（原白名单下载 download_paper_pdf 已无入口，2026-12-01 删除：仅 http/https、60MB 流式上限、%PDF- 魔数校验、
                             # adopt_watch_pdfs：采纳时把隔离树 papers/ 里主仓没有的 %PDF- 拷进项目根并登记，同名不覆盖；
                             #
                             # 落 papers/ 自动登记 project.toml 资源）+ attach_paper_pdf 关联本地 PDF（付费墙手动下载后
                             # 一步复制进 papers/ 并登记，源文件同口径校验、复制非移动）；门槛 = 注册项目根 + canonicalize + 读-改-原子写；
                             # 雷达筛选判定 metrics_pass_filter / count_inbox_entries_matching（scheduler 推送计数用，
                             # 口径见 conventions/pipeline.md「雷达筛选」）；
                             # 快筛解读落 `.ccode/watch-explains.json`（规范化标题去重，list 出口挂 WatchEntryDto.explain，
                             # 不写 inbox.md）；2026-10-13 双台账：papers/reading-list.md 积累账（list/add/remove_reading_list_entry，
                             # 行格式与 included.md 同构、去重域=两账并集）+ freeze_reading_list_intake 开工冻结为工作区
                             # .ccode/handoff-lit-intake.md（best-effort、agent 读定格副本不回写活文件）+ PDF 资源登记相位感知
                             # （register_pdf 遇 active/creating 工作区不写 project.toml，改记 .ccode/pending-registrations.json
                             # 按 path 覆盖去重；replay_pending_registrations 在项目打开/工作区归档时回放登记）；
                             # 待获取清单 PDF 匹配进度 to_fetch_progress（命中通用文件名时按标题改名并登记）与只读计数版 to_fetch_progress_readonly（async + spawn_blocking 调 match_papers_pdfs_readonly，不改文件名、不写配置）
  journal_metrics.rs         # 期刊指标表（雷达徽章、评审清单影响因子、检索技能按 IF 筛的唯一数据源；helper `journal` 子命令 +
                             # MESA_JOURNAL_TOOL 给 lit_records.py impact 用，同一套 resolve_metrics，不在 Python 另写匹配）：config_dir/ccode/journal-metrics/ 下 JCR2025-UTF8.csv +
                             # FQBJCR2025-UTF8.csv（来源 github.com/hitfyd/ShowJCR，用户本机下载、禁内置分发）合并成
                             # HashMap（normalize_title 规范化精确匹配，miss 时剥末尾出版商括号尾巴（「(Wiley)」「（ACS）」可多级）
                             # 重试，仍 miss = None 不虚构；前端 lit-watch.ts sourceDisplayName 同口径剥尾，两处同步），RwLock 进程内缓存；
                             # list_watch_entries 出口 enrichment 进 WatchEntryDto.metrics（展示时现算不落 inbox.md，
                             # 旧条目装表即生效）；lookup_journal_metrics 给检索清单按刊名优先、ISSN 兜底批量现查（不写项目文件）；
                             # download_journal_metrics（jsDelivr→raw 回落、.tmp 原子落盘、完清缓存）+
                             # journal_metrics_status（含 downloadedAt：两份 CSV 取较新 mtime）+ check_journal_metrics_update
                             # （GitHub commits API 按数据目录查最近 commit，与本地 mtime 比对出 hasUpdate，前端静默失败）
  research_quality.rs        # 科研复现运行记录与验收决定：独立输出 ~/ccode/reproductions/；验收写 .ccode/research-acceptance.json，不替代 Git 合并
  research_quality/upstream.rs # 每一步最新裁决归到哪一版：证据对得上项目根 → 正式版的裁决，确认是另一版 → 新一轮候选，对不上 → 归属待核对；只保存未裁决用 source 标出，不新增判定值。供开工弹层、任务书上游段落（upstream_acceptances_at）与主对话交接摘要（step_acceptances_at，含最后一步）共用；状态文案与前端 research-acceptance.ts 镜像
  candidate_checks.rs        # 科研可信候选身份与 Mesa 独立核验收据（M1a，2026-12-14；T12 补只读实况探测 probe_candidate_live）：Git/非 Git 候选+派生产物+共享输入 SHA-256 身份、非 Git 超限大文件未覆盖清单（R04）、独立内置核验器与私有目录 `mesa_verified` 权威收据（R05）、改动后旧收据/旧签字立即失效并接入 `workspaces.rs` 合并门（R06 / A27）
  recovery_tickets.rs  # 受控限流恢复票据与明示热接棒（M2a-3，2026-12-14，过 R11）：独立于 scheduler 雷达补跑，missed_closed/missed_asleep 禁自动补跑、原子 CAS 单胜出领取与余量/代次前置核对
  host_jobs/                 # M4 长跑托管子系统（2026-12-15，过 R14–R16/R19）：mod.rs 账本命令与更新互斥；spec.rs 不可变 attempts/ 目录、资源键重叠判定与 run_execution_attempts 窄表；identity.rs 三平台原生高精度启动时间与 hostjobs/locks 独立永久锁；supervisor.rs --mesa-hostjob 独立监工、Windows 按版本和二进制摘要选用 shim、自持防休眠与受控整树停机；probe.rs 声明式只读探针（0 子进程、probe.jsonl 环形缓冲）与零 Token 弹性看守；authoring.rs 边算边写三级诚实隔离、冻结脚本副本与防误操作 PATH 提醒桩；artifacts.rs CheckpointReceipt 校验、原生 clonefile/reflink、attempt_artifact_refs 关联表（SSH 节点、暂存清理与 CLI 路径自检 2026-12-25 撤除）；tests.rs / tests_m4b.rs 红队矩阵（R14–R19）
  workspaces/trial_merge.rs # 合并门方案 ② 窄版安全试合（M2a-1，2026-12-14，过 R01 四组子反例）：九条硬前置预检、capture_git 拍帧兜底、字节级保全校验与失败无损回退（禁盲目 merge --abort）
  workspaces/writing_gate.rs # 综述作者逐节裁决、试写校准和起草方式私有台账；保存前独立复核大纲范围、项目纳排、逐节绑定的笔记与全文版本（R45，workspaces/writing_gate/tests.rs）
  projects/config_lock.rs   # 项目档案卡写锁（2026-12-15 自 projects.rs 外抽）：project_config_lock 进程互斥 + OS 文件锁；update_config_at 持锁读-改-写，lit_watch / 项目助手改设置 / 步骤技能 / 工作方式等档案卡写回统一走它，调用方不得已持锁
  projects/lifecycle.rs     # 项目目录只读预检 inspect_project_dir、带复制身份策略的登记 register_with_policy_at、身份核验重定位 relocate_project 与新建取消空目录清理 cleanup_empty_new_project_dir（R06 / V06A / V06B）
  projects/exit_transfer.rs # 项目退出状态预检、归档与恢复（归档可选暂停计划、恢复绝不自行重启付费计划）、三档受控复制（铸造新 id 并排除私密记录）、跨盘安全移动（写者与嵌套子项目门禁、复制-SHA256逐项校验-切登记-中断零丢源）及回收站失败零降级保护（R09 / V09A / V09B）
  projects/transfer_bundle.rs # 项目跨机移交包导出预览与打包（mesa-project-transfer.json 校验清单、分项授权、外部引用仅留清单、出站脱敏）及新目录「先试读」恢复（零写盘 SHA-256 完整性核对、单独标出不可续聊会话项、随包计划保持暂停不自启、缺凭据不自动调用）（R09 / V09A / V09B）
  sci_diff.rs                # 四段归因模型与科研文档科学差异（M1a，2026-12-14）：明确人工/主对话/子会话/混合来源不明四段分流与两栏展示（守 R02/R03），`.md`/`.tex`/`.qmd` 数字事实与引用键结构化比对（跳代码块/注释/交叉引用/化学式）及金样例测试
  research_record.rs         # 2026-11-08：last_step_run_cost（开工弹层「上次做这一步约 $X」，同步骤同连接已结束能计价的最近一次）。
                             # 2026-11-03：核验文件分三种来源 CheckSource（内置脚本固定文件 / pack- 任务包脚本：检查器记成文件名、通过降待判断 / 其余 Agent）；
                             # 核验记录与研究记录（2026-11-02）：research_checks_read 读 <工作目录>/.ccode/checks/ 顶层 *.jsonl（三档状态，
                             # 认不出的行计 skipped 不猜；runs/ 是存档不读）；record_run_closed 在 Run 关闭后（close_run_with_result /
                             # 崩溃补收）把运行事实追加进项目 .ccode/record.jsonl（runId 去重、record.lock）、核验项存档 checks/runs/<runId>.jsonl、
                             # 整份重写 .ccode/ai-usage.md（AI 使用声明事实底稿）；append_jsonl_line 是项目 JSONL 账本的通用追加（验收账本共用）
  （核验公共）resources/mesa_checks.py  # 核验项写法（三档 status、整份重写 .ccode/checks/<名>.jsonl、summary 退出码），随包复制进各技能 scripts/
  （技能脚本）research-writing/scripts/num_check.py  # 数字追溯：manuscript/numbers.json 登记的正文数字到 JSON 键路径 / CSV 行列取值，按显示位数比舍入；
                             #   --coverage 列未登记小数与百分数（tests/check-scripts.test.ts）
  （技能脚本）stats-check/scripts/stat_check.py  # 统计自洽：t/F/χ²/r/z 按统计量舍入区间重算双侧 p（纯标准库 Beta / Gamma），估计值在不在自己的 CI；
                             #   只拦算术不一致，不评方法
  （技能脚本）figure-forge/scripts/fig_check.py  # 图重建与证据包核验：figures/manifest.json 逐张重跑未手改的脚本（.py/.R/.jl，5 分钟上限；
                             #   比对 output_hashes 跳过人手改过的成品防静默覆盖，--force-rebuild 才重跑），核对原始输入 SHA-256、
                             #   逐面板像素来源分类（禁止实拍照片局部修饰/AI 改动）与源数据表存在性；--coverage 列稿件引用了却没登记的图
  （技能脚本）figure-forge/scripts/fig_lint.py  # 数据图画后自检（2026-11-05）：子进程里给 matplotlib savefig 挂钩子、照常跑 manifest 登记的脚本，
                             #   保存那一刻查缺字（warnings + logging 两路）、文字出界 / 相交（只算真正画出来的刻度标签）、字号下限、SVG 转曲、JPEG，
                             #   灰度预览进 .ccode/checks/fig-lint/；kind=schematic 的登记不归它（fig_check 同样跳过）
  （技能脚本）figure-forge/scripts/fig_evidence.py  # 数据图证据包、源数据表与声明汇总（2026-12-10）：record 登记原始输入 SHA-256、参数、人工决策、
                             #   面板来源、软件版本与 output_hashes；source-data 按「一图一文件、每面板一页」导出期刊 .xlsx（无 openpyxl 走标准库 OOXML）
                             #   并支持 --origin-pack 导出 Mac 友好 Origin 三行表头 CSV 与风格包；disclose 离线汇总方法段、可用性与逐图 AI 清单草稿
  （技能脚本）figure-forge/scripts/fig_integrity.py  # 投稿前图像防重复初筛（2026-12-10）：查稿件重复引用、SHA-256 完全重复、8 向感知哈希缩放/翻转复用
                             #   与子块/单图内部象限裁切复用（排除 manifest 同源多格式副本）；结果进 .ccode/checks/fig-integrity.jsonl，明确不替代 Proofig
  （技能参考）blender-research/references/  # pipelines-and-parts.md（两套渲染管线、9 类构件与锚点名）/ scripting-pitfalls.md（手写脚本避坑）/ batch-assets.md（成套素材批量管线）
  （技能参考）endnote-bridge/references/  # import-file.md（导入字段与上下标）/ docx-fields.md（域稿格式与排查）/ existing-drafts.md（Word 增删写回、已有稿体检）
  （技能参考）schematic-forge/references/  # figure-json.md（图纸语法、范例、内置图元）/ layout-styles.md（版式与视觉预设）/ image-model.md（出图模型无字底图）/ compose-and-replicate.md（组图、复刻、课题组风格）
  （技能脚本）schematic-forge/scripts/  # 科研示意图（2026-11-05，docs/archive/design/design-research-figures.md；2026-11-14 顶刊图层与原语升级；2026-12-07 editorial-indigo 极简白底升级）：figlib.py 图纸读取 /
                             #   内置 6 套顶刊配色（PALETTES，含 editorial-indigo）/ 字体库（系统字体按族名索引、缓存进临时目录）/ 量字排版（中西文分段选字体、显式断行、4% 余量）/
                             #   归一化图像锚点（hero_panel.anchors）/ 二次贝塞尔弯曲与分叉耦合反应箭头 / 参数化科学曲线（energy_steps、volcano_curve、dos_lobe）/
                             #   3D 径向高光球（sphere）与晶格团簇阵列（lattice）/ 胶囊标题卡片（header_card、线性渐变、微投影、chevron）/ 45° 圆点引出线（callout）；
                             #   render_figure.py 图纸 → SVG + 原生可编辑 OOXML PPTX（a:gradFill 线性与径向渐变、a:outerShdw 投影、a:quadBezTo / a:cubicBezTo 曲线、
                             #   图标内部 id 隔离并挂 svgBlip 原件）+ PNG / PDF（MESA_FIGURE_TOOL 先试跑 --probe，不认退 LibreOffice）；render.json 记输出哈希，
                             #   人改过的 PPTX / SVG 拒绝覆盖（退出码 4，--force 才重出）；--wrap 单图包成一页；
                             #   schematic_check.py 三档检查（局部 WCAG / Michelson 对比度达标的浅色背板与主视觉留白区放行 CROSS / ONIMG，纯化学分子式 / 阶段号 /
                             #   标准坐标轴免检 SOURCE，近灰度提醒合并为单条 GRAY-PAIR）；asset_sheet.py 支持无字 2.5D 主视觉底图提示词（hero）、0..1 坐标网格（grid）
                             #   与品红底多图标素材板切分（prompt / split / key）；pptx_edit.py 人改过的 PPTX 局部改；measure_text.py / overlay.py 复刻量字号与叠图比对；
                             #   style_profile.py 通用课题组风格卡（2026-12-10 升级，同时随包进 figure-forge：支持 SVG / PDF / PNG 提边框、刻度、字体、线宽、配色与面板字母，
                             #   导出统一 theme + data_plot 与 .mplstyle，并支持 --update 从人手精修成品图回写更新）；icons/ 89 个多层半透明科研图元 + index.json
  （技能参考）nsfc-grant-writer/  # 国家自然科学基金通用写作与三专家模拟函评内置技能（2026-12-07，2026-12-10 并入实战经验）：SKILL.md（2026–2027 新提纲硬红线、
                             #   十一项写作法则（含无预实验写法）、零幻觉核验与他稿逐条交叉核验、申请人专属决策红线与【待申请人核定】占位、函评材料禁令、三角色盲审与轻量模式）+
                             #   references/nsfc-2026-templates.md（章节骨架/图表四锚点/风险应对/切割边界表/收尾模板/文献交叉核验台账/AI 使用事实清单）+
                             #   references/anti-ai-and-review.md（AI 穿帮指纹/空话替换字典/P0–P1/小同行审校漏洞清单/模拟函评与五维自检表）；随 BUILTIN_SKILLS / BUILTIN_SUPPORT 内嵌并归入「写作与成稿」
  （技能脚本）blender-research/scripts/  # Blender 三维示意随包脚本：build_scene.py（参数 JSON 单场景 / 批量 assets）+ scene_illus.py（illustration / editorial-pbr 管线、
                             #   相机、成图自检、锚点 sidecar）+ apparatus_kit.py（9 类构件与 bmesh 原语）；2026-12-10 增成套素材批量管线（tests/research-tool-scripts.test.ts）：
                             #   atom_geom.py（宿主 numpy 原子几何：岩盐 / 晶面截角 / 冠状 S8 / NeRF 链 / 简谐弛豫 / 四面体补氢，出 xyz + json + 几何报告）、
                             #   atoms_blender.py（按元素合并网格、模板实例化的球棍 / 空间填充 + 统一元素配色与色差检查）、asset_kit.py（逐段材质 lathe / 高度场结节膜 / 凸包棱柱 /
                             #   六方棒阵与壁锚定颗粒 / 荧光 XAS 几何 / 原点建模放置 / 透明材质自检）、asset_pack.py（Blender 侧素材包模板与示例）、
                             #   render_batch.py（逐件子进程 + 只羽化带地面阴影件 + manifest + 白底预览拼图）、icon_kit.py（SVG 线条图标与 lint）
  （技能脚本）bib-check/scripts/cite_check.py  # 引用核验固定脚本（2026-11-02，tests/cite-check.test.ts）：refs（引用键 / 重复键 / 句中点名作者对号——自解析 author 字段、
                             #   不走 bridge.parse_bibtex（读不懂的写法会报错），整句找、离线也做；联网按批查 DOI 指向与
                             #   Crossref updates 撤稿更正（匿名列表查询只放行一个并发，排队发）；单条引文读不懂只影响它自己）/ quotes（manuscript/evidence.json 的原文摘录到 PDF 全文逐字找，归一口径镜像 src/pdf-search.ts）；
                             #   结果写 .ccode/checks/cite-*.jsonl 三档核验项，只证「原文有这段话」，支持与否永远交人；随包带 bridge.py
  （技能脚本）lit-search/scripts/merge_upstream.py  # 稿子接稿子的按句三方合并（2026-12-25，lit_records.py merge-upstream 调用，随它一起落在 lit-search / lit-notes 旁边，
                             #   换掉写作技能也能跑）：起点版上游稿、现在的上游稿、本步的稿拆句后走 git merge-file；本步改过的句子留着，两边都改的列进
                             #   .ccode/local/merge-upstream.md 由 AI 逐处写；--check 逐句报「上游旧说法又回来了」，退出码 1
  （技能脚本）lit-search/scripts/candidate_pool.py  # 检索候选池（2026-12-25，lit_records.py search / screen 调用，随它落在 lit-search / lit-notes 旁边）：search 从 OpenAlex
                             #   逐页取进 papers/candidates.json（断了接着取、--update 只取上次以后的、--refs-of / --cited-by 引文扩展），与 included.json 一起去重；
                             #   screen 分批给候选、写回判定（纳入与待确认进 included.json，人定过的 manualDecision 不改），检索日志的数从池里现数
  （技能脚本）lit-search/scripts/section_pack.py  # 按节取材料（2026-12-25，lit_records.py section-pack 调用，同上随包）：照大纲某一节的引用键给笔记路径、速读 / 抽取行、摘要、证据综合表行；
                             #   不带 --section 给各节证据一览，点名读过全文却没有一节用到的篇。大纲没有「拟引用」行（换了技能）时按引用键算
  （技能脚本）lit-search/scripts/lit_records.py  # 题录固定脚本：impact（经 $MESA_JOURNAL_TOOL 查 Mesa 期刊指标表写 impactFactor / casQuartile / casTop，
                                                 # 查不到写「表中无此刊」，不估）/ write 接着上一版编号的新篇在 to-fetch.md 开头记「某天新加：第 x–y 篇」
                                                 # （step-flow.ts parseToFetchItems 读成 addedOn，步骤卡标「新加」）/ enrich（Crossref 为准 + OpenAlex 关键词 + ISO 4，接口缓存在系统临时目录）/
                             #   check 拦 kind 不是 review/research/other；angles-facts（2026-11-05）= 纳入综述的时效对照表（截至年取 index cutoffYear，没写按发表年）
                             #   fetch（开放获取只取正式版或已录用稿，预印本服务器按来源级别）/ write（included.md、to-fetch.md、两份 RIS 只从 json 出）/
                             #   check / bib（精读步从 json 写 references.bib，不另查）。依赖同目录 bridge.py（endnote-bridge 那一份）与
                             #   journal-abbreviations.csv；skills/builtin.rs BUILTIN_SUPPORT 给 lit-search 与 lit-notes 各放一份
  （技能脚本）research-writing/scripts/ms_check.py  # 投稿前检查（2026-11-08，tests/ms-check.test.ts）：md / qmd / tex / docx 只读；作者名 ↔ 邮箱（拼音首字母算对上、
                             #   差一两个字母交人）、标题编号（number-sections + 手写拦下；docx 自动 / 手打混用交人；没有标题样式时按整段加粗短段认标题）、
                             #   图表编号重复跳号（拦下）、图注出处、重复词与固定语病、单位 / 连接号 / 英美拼写、结论节；写 ms-check.jsonl；
                             #   skills/builtin.rs 给 research-writing 与 review-writing 各放一份
  （技能脚本）endnote-bridge/scripts/audit_docx.py  # 已有 Word + EndNote 稿的只读体检（2026-11-08，tests/endnote-audit.test.ts）：marks（标黄 /
                             #   修订 / 批注 / 文档属性里的名字 / ~$ 锁文件）/ cites（域数据能否解析、截断、LF 换行；点名作者对号按整句找；混用 db-id、
                             #   库内重复、域内篇数 ≠ 显示编号、编号顺序、文献表条数、手写 Ref. N）。fldData 换行只能看原始字节（XML 解析会折掉 \r）；
                             #   红线：绝不写 docx，结果写 .ccode/checks/cite-docx.jsonl 与 output/endnote-audit.md 清单；随包带 mesa_checks.py
  endnote.rs                 # EndNote 出库：references.bib 经 endnote-bridge/scripts/bridge.py 生成
                             # library_match.py：定稿域稿与库体检只读本机 .enl（优先同目录较新的 .Data/sdb/sdb.eni 活动库）/ zotero.sqlite，DOI 唯一才写入记录号或条目地址
                             # papers/endnote-import.xml、endnote-library.ris、.enw。RIS 同步写 ID + LB（EndNote 标签列），缩写等于全称时不重发 J2；
                             # 作者一人一行，期刊/缩写/卷/期/页/日期/ISSN/摘要/关键词随 bib 字段写入；没有的不编造。按钮「同步到 EndNote」把 RIS 放到下载并 open -a 交给 EndNote。
                             # endnote_library_choices：「选这个 EndNote 库」的候选（Windows 读 EndNote 最近打开的库登记、macOS 问 Spotlight 家目录里的 .enl（打开过的按上次打开排前）+ 文稿/桌面顶层 .enl），只列不挑
  zotero.rs                  # Zotero 进料口（只读适配器，§10「否决 Zotero 式文献库」）：读本机库（zotero_inspect / zotero_import，read_items_with_base）转成流水线产物；
                             #   进库走 RIS / BibTeX 原生导入（zotero_open_import / zotero_open_papers），不往 Zotero 写库
  zotero/import_ledger.rs    # Zotero 导入批次台账（.ccode/local/zotero-imports.json）与幂等落盘子模块（T07，2026-12-16）：同一库、同一分类（或整库）且同一组条目 key 已导入过时不重复生成批次文件或登记资源并返回 alreadyImported 标记（补设链接附件基目录解析出新全文时就地升级原批次），0 条可导入报错且零文件落盘，同时汇总缺全文条目标题列表
  library_attach.rs          # 「同步到文献库」三档（只导条目 / 带 PDF / 带 PDF 和笔记，2026-11-10）：按引文库每条的键找全文（included.json 的 pdf 字段 →
                             #   lit_watch::match_papers_pdfs_readonly，待获取清单同口径的只读版）与精读笔记（notes/index.json 的 bibKey 或 id），
                             #   写临时 JSON 交 bridge.py / zotero_rtf.py --attach 写 L1（全文）、N1（Zotero 笔记 HTML）、RN（EndNote 研究笔记，摊成一段）；
                             #   write_endnote_plan 对路径含连续空格的 PDF 在系统临时目录建单空格硬链/副本（防 EndNote RefMan RIS 折叠空格后漏挂全文并把路径写进 Notes）；
                             #   排除篇不找。红线：只读项目文件，不改名、不登记资源
  research_tools.rs          # 科研外部工具开工 preflight（research_tool_preflight）：Zotero 本地只读接口（只管 AI 现查库，导入与「同步到 Zotero」不走它）/ Origin 平台门槛
                             #   （只做 Windows 实机，非 Windows 必需技能=阻塞）/ Blender 探测 / EndNote 桥 /
                             #   Quarto 能否真跑（quarto-render 步骤预报，不阻塞，dep_check::probe_quarto）；
                             #   只探测，不安装、不写个人库、不启动 GUI
  reader.rs                  # 沉浸阅读区后端（v3.96）：ensure_paper_note 建档 notes/<slug>.md（精读八小节对齐 lit-notes 技能口径 + 机管「译段」「我的想法」两节（「标注」首次高亮时建），已存在不覆盖；
                             # 建档前先扫 notes/ 头部「来源行」配对已有精读笔记，命中即复用不另建，空模板 slug 笔记顺带清回收站
                             # （锚点相对/绝对都认：agent 实测几乎全写成项目根绝对路径，配对统一解析成 canonical 再比，2026-09-20）；
                             # pair_pdf_at 笔记→配对 PDF（来源行锚点优先；无锚点回落笔记 stem ×「type=paper 资源 + papers/ 顶层 PDF」
                             # 做 normalize_title 互相包含（2026-09-20 起 papers/ 直扫：agent 直下全文没走登记通道也能配），多命中取最长，无命中返回 None；lit_watch.rs normalize_title 提 pub(crate) 复用）+
                             # reader_for_note 归属反查版（注册项目根直含 / 工作区 worktree 映射主仓副本，未合并明确报错）+
                             # spot_check_item 抽查核对档一篇（2026-10-23：笔记限 base/notes，base 为本项目工作区即只读——不映射主仓；
                             # PDF 项目根配对优先、再看 included.json pdf 字段；题名/摘要取 included.json，「待补」「待核」不算）+
                             # read_image_bytes 图片通道（png/jpg/jpeg/gif/webp/svg、20MB，白名单判定复用 pdf.rs 内核；read_image_raw 同校验、二进制 IPC 回原始字节）+
                             # read_audio_bytes 聊天层音频通道（mp3/wav/m4a/aac/aiff/flac/ogg、20MB、文件头校验，同一套白名单）+
                             # reader_tl_cache_load/put 双语对照译文缓存（2026-11-19：.ccode/reader-translations/<PDF 键>.json，{段落哈希:译文}，
                             #   键名白名单、单段 2 万字 / 单篇 8MB 上限、进程锁 + 原子写、info/exclude 不进 git）+
                             # save_reader_capture 圈选截图落 notes/assets/（PNG 魔数 + 同秒重名 -2/-3；写入内核 write_notes_asset
                             #   与 phone_drop 共用）/ append_note_image
                             # （追加进「我的想法」小节）+ 生词本 notes/glossary.md（list/append 术语小写去重/remove）+
                             # append_note_translation（「译段」小节）+ append/remove_note_annotation（「标注」小节：一行一条高亮/批注，
                             # 建在「译段」前、同处再标只更新批注、删空连标题删；格式与 src/reader-note.ts 双端镜像）+
                             # reader_paper_title（paper_title_for：配对笔记 H1→index.json→included.json→included.md/reading-list→雷达收件箱，
                             # 截断文件名按 ≥24 字前缀认；新建档笔记标题同口径）；门槛 = gated_root 注册项目根 + canonicalize + 原子写
  citation.rs                # 引用健康检查：.md 引用键（[@key]/多键/[-@key]）对照 references.bib（白名单同 pdf.rs 口径）；
  citation/evidence.rs       # 稿件里一处引用的依据（cite_evidence）：按稿件、行号与该行现在的引用键匹配 manuscript/evidence.json，核对 PDF 指纹，给出 PDF 与笔记位置；只读
                             # cite_lookup：聊天引用胶囊按键取作者姓 / 年份 / 题名（会话目录往上到白名单根找 bib，只读，8MB 上限）
  handoff.rs                 # 接力（§11.3 机制四）：简报生成（脱敏+64KB；AI 提炼接力 2026-11-11 已删）、handoff_links 接力链登记/固化（只剩同一家分叉用）；
                             # build_handoff_brief 的 until_text = 聊天层「从这里分叉」，按正文截到那条助手回复（cut_messages_at，认不出报错不给全文）
                             # 2026-11-10 起简报写法统一走 relay_brief（render_handoff_brief 只是薄包装），时间线连同接力过的前几家（relay::timeline_from_messages）
  relay.rs                   # 聊天里换一家 Agent 接着做（docs/archive/design/design-chat-relay.md）：relay_links 按简报文件名记接力关系（parent 交到第几条、child 认出后补）；
                             #   timeline 认接力抬头往回追前几家拼整条时间线；relay_prepare 写整份 / 补充简报回抬头（支持可选 project_handoff 按勾选条目 ID 委托 main_chat_handoff 拼装科研主对话交接简报，不传时与既有输出逐字一致），relay_options 算换回是接回还是建议新开，
                             #   relay_segment 给聊天里展开前一段，apply_relay_chains 让一段接力对话在列表只占一行（代表 = 最后接手那段，其余进 relaySegments）
  relay_brief.rs             # 交接简报写法（整份 / 补充 / 分叉共用）：按轮切、用户原话全收、最近几轮原文、更早的一轮一行再并区间、「没写进来的」账目；
                             #   记录围栏、阅读约定；接力抬头 RELAY_HEAD 拼与拆（前端 chat-relay.ts 镜像，共读 tests/fixtures/relay-prompts.json）
  relay_facts.rs             # 每轮改了哪些文件、跑了什么命令：按家认工具名（只核实 Claude Code / Codex / Kimi），失败命令附最后 20 行，碰凭据文件的输出不附
  route_check.rs             # 官方账号线路体检（docs/archive/design/design-outbound-route.md 一期）：resolve_proxy 按启动注入顺序定代理来源（连接 extra_env > 设置 > 登录 shell 继承），
                             #   probe 经该代理访问 agent_specs RouteProbe 的 cdn-cgi/trace 取 loc 与延迟（无代理显式 no_proxy，SOCKS 不测），
                             #   judge 纯函数判 pass / block / review；结果按 agent|profile 进程内缓存，启动预检传 max_age 300；
                             #   二期：出口记忆 route-history.json（usual_region 纯函数）、route_accept_region、route_proxy_apps / route_open_proxy_app（只开白名单路径）；
                             #   三期：route_exit_type（完整出口 IP 只在内存 LAST_ADDR，查 ipinfo.io，classify_exit 纯函数）；
                             #   ask_service 不带密钥问服务方（read_anthropic_keyless / read_openai_compliance 纯函数），明确答复优先于地区名单
  runs.rs                    # 2026-11-18：开对话经 open_for_interactive_spawn → open_interactive_with，标签上的旧 Run 能否沿用只在 carried_run_id 判（旧记录不挡路，另登记）；
                             # （2026-11-10 step_role_of / apply_step_runs：discuss: = 商量、#lane-k = 第 k 路、ws: 同工作区更早开过分路 = 收尾否则干活，
                             #   分路做完看 .ccode/fanout/lane-k.done；只供侧栏显示）一次干活身份（app.db runs 表）：交互 pty_spawn 必有 id，无头 internal；
                             # 精读对话标记 apply_reader_runs（task_kind=reader 且登记了会话 → 会话列表 reader / readerPdf，2026-11-06）；
                             # 关标签不删行；收件箱 action.run 可恢复；登录标签不建行；
                             # Run 可以没有 Goal（2026-09-09，§4.7）：scratch/reader/办公文件闲聊
                             # task_id 落 NULL，不再 ensure_task_at 强制登记；自动登记只留
                             # pipeline_step/coding_lane/watch（run_needs_task）；
                             # 普通目标开工写评审基线（写失败即开工失败）、收尾触发冻结、
                             # 预览/采纳绑定冻结快照（失败清理只删本次新建目录 cleanup_failed_prepare）
                             # 新建/编辑目标共用 normalize_goal_scope / normalize_goal_launch；task_update 只改未跑过的 pending 目标
  runs/goal_storage.rs       # 普通目标副本的显式清理：归档、项目成果与接受账本不在删除范围（两步各需确认）
  task_drafts.rs             # 步骤任务书草稿读写、改动历史快照与撤销、模型提议逐条裁决与工作区执行版只读查看（T08b，自 projects.rs 外抽）：read_task_draft / write_task_draft（带可选 source 同锁记快照）、task_draft_history（最近 50 份快照与 external 外部改写补记）、undo_task_draft（带 expected_revision CAS 连续回退）、read_task_proposals / resolve_task_proposal（模型写 .ccode/local/task-proposals/<slug>.json，采用/忽略/撤回状态旁路写 .state.json，before 不匹配零写入）、read_workspace_task_md（校验已登记工作树与固定根下 TASK.md 只读）
  main_chat_receipts.rs      # 科研主对话回执台账、脱敏状态增量与 S11 下一步邀请持久化（T11/T13/T14a）：项目锁内经符号链接越界保护与 atomic_write 读改写 .ccode/local/main-chat-receipts.json（支持 awaiting_answer/completed/review_ready/failed/conflict/unknown_status/adopted/adopt_partial/adopt_failed/action_executed，最多保留 200 条）与 .ccode/local/adoption-invites.json（record_adoption_invite / get_active_adoption_invite / resolve_adoption_invite，供关窗重开还原下一步邀请及 research_quality::upstream_acceptances_at 带入上游正式版本号）
  main_chat_action_targets.rs # 主对话受控提议的目标解析（自 main_chat_actions.rs 拆出）：项目内相对路径、流程步骤、内置研究模板（选用模板卡只认六套内置 id，点了只打开设定卡）与「什么时候该递模板卡」的一行提示
  main_chat_actions.rs       # 科研主对话零污染 MCP 挂接、权威本地进展上下文与受控提议原生操作卡校验（T14a）：按 CLI 零污染挂接 `mesa_helper assistant-mcp --mode main-chat`（Claude 临时 --mcp-config 用完即删、Codex -c mcp_servers.mesa.*、OpenCode OPENCODE_CONFIG_CONTENT 合入 mcp.mesa、ACP 7 家 session mcpServers，纯终端无临时参数回落说明包）；main_chat_project_context 汇总项目概览、T13 正式版本、T11 回执、已确认长期知识与单列「待重新确认」（Rust 脱敏+截断）；list_main_chat_action_cards / prepare_main_chat_action_execution / record_main_chat_action_outcome / dismiss_main_chat_action_card 核验通道令牌、项目路径范围、动作白名单、目标存在性与来源版本（过期判 stale 只读查看，幂等键防重并记 T11 回执）
  main_chat_handoff.rs       # 科研主对话换模型「带着项目进展接续」权威条目枚举与勾选项拼装（T14b）：main_chat_handoff_items 按 8 类（已确认目标与限定条件、当前任务与正式版本、可引用资料、未解决问题含单列待重新确认知识、禁止范围、相关会话链接、上段对话摘要、默认不勾且标「不会写进长期知识」的未确认推测）列出稳定 ID 与 Rust 脱敏摘要；render_project_handoff_brief_at 仅按前端传回的 includeIds 重新读取本地数据拼装并脱敏，取消勾选的资料同步从对话轮次、工具记录与 Git 状态中彻底剔除清洗确保零出现
  research_impact.rs         # 科研补料版本差异与下游影响清单只读命令与比对核心（T17a，预留 R27 成果过期通用命名，前后端共读 tests/fixtures/research-impact-f2.json）：DTO 契约、按 id → 归一 DOI → bibKey 优先级五趟比对（标题/文件名仅作线索进 ambiguous）、Tauri 命令 research_version_diff / research_downstream_impact 及全量出站 redact_sensitive_text 脱敏
  research_impact/version_diff.rs # 项目级文献清单只读数据源读取、未合入候选副本识别与经 GIT_OPTIONAL_LOCKS=0 只读 git show 提取上一正式版本（缺少验收提交或历史对象时返回 freshness=unknown「无法判断是否最新」与原因，自 research_impact.rs 拆出）
  research_impact/downstream.rs # 补料采纳后的下游影响清单只读推算（自 research_impact.rs 拆出）：只读定位受影响的精读笔记、notes/index.json、references.bib、大纲与稿件文件行号及缺失/证据不足说明，生成默认仅勾「精读新增」与「补读并复核」的跟进选项
  research_impact/figures.rs # 影响清单「图与数据」一组：只读 numbers.json / figures/manifest.json / 拼图记录，核对图用到的文献与数据、正文登记过的数字；没有记录如实单列（数字比对与前端 step-checks 共读 tests/fixtures/number-trace.json）
  research_impact/passages.rs # 受影响段落：把清单里的稿件位置换成整段（按空行分段），比对改动有没有超出这些段落（只看文字，不看换行符）
  research_followup.rs       # 科研补料按勾选范围建立跟进链、逐项授权越权拒绝与开工输入快照冻结（T17b）：复用 step_loop 的补料单与补料链（仅纳入已勾选步骤，同版本同范围幂等防重）；Rust 强校验逐项可写白名单与禁止全文改写/禁止外发（「检查大纲」只准产出 outline-check.md）；开工冻结输入快照至 .ccode/local/followup-snapshots/ 与工作区 .ccode/local/frozen-inputs/，执行期上游再变时原快照保留并提供 keep_frozen / restart_with_latest 二选一，候选不自动保存且须前一项正式验收后才解锁下一项
  research_followup/planner.rs # 按用户在补料影响清单勾选的范围匹配项目步骤、拼装逐项授权范围与幂等建立跟进链（自 research_followup.rs 拆出，T17b）
  research_followup/snapshot.rs # 跟进链步骤开工输入快照冻结（含上游内容哈希、纳入篇数、验收版本锚点与工作区 .ccode/local/frozen-inputs/ 副本）、执行期上游变化只读比对与工作区受保护原稿基线指纹（自 research_followup.rs 拆出，T17b）；检查类步骤开工时记检查报告的指纹与修改时间，结案前核对报告存在、非空且是本次开工后写的；上游漂移比对把文件变化与 verdicts.rs 的裁决变化合成同一份提示
  research_followup/verdicts.rs # 开工快照里的上游裁决与最新裁决比较（4.5）：只认正式版裁决与归属不明的退回，新候选被退回不算；带「继续旧目标」用的改判指纹，旧快照写明无法比较
  research_followup/local_revision.rs # 「只改受影响段落」（draft_local_revision）：可写白名单、开工前核对底稿同版与段落未变、进行中列出越界改动；只报告不回退
  review_records.rs          # 科研工作区结构化行级审阅批注、候选版本序号与发回记录台账（T12）：在 project_config_lock 内经符号链接越界校验与 atomic_write 读改写项目根 .ccode/local/review-records/<工作区 slug>.json（绝不写进 AI 可写工作副本，slug 复用 projects::draft_step_slug），提供 read_review_record、record_review_version、upsert_review_annotation、update_review_annotations_batch、delete_review_annotation、mark_review_annotations_sent 与 save_review_send_draft
  task_review.rs             # 普通目标评审证据（规格 conventions/review-freeze.md）：开工基线哈希、
                             # 收尾冻结 payload 副本（拒绝改写）、采纳三向判定（项目现读 vs 基线 vs 冻结内容，
                             # 删除永不写回、>64MB 不自动采纳）；纯文件事实不碰数据库，编排在 runs.rs
  review_contract.rs         # 评审契约纯逻辑（本文件禁 git/文件拷贝/merge）：四条写回链 kind 常量（goal_adopt/
                             # pipeline_merge/coding_merge/watch_adopt）、seq/SHA 断言、apply_lock 项目锁、
                             # pending 恢复单（write/read/clear + recover_fact 补账只重放原事实不编造）、
                             # result_readiness 派生可审；2026-10-13 起承载合并闸门台账豁免 is_untracked_ledger_file
                             # （reading-list/watch-explains/pending-registrations 只豁免 ??；notes/*.md（index.json 除外）、
                             # notes/assets/（沉浸阅读截图，2026-10-17）、inbox/watch-seen/watch-followup/acceptance-log×2 双态全豁免）——workspaces 合并闸门与
                             # 开工脏文件点名、coding 改动计数、projects 迁移前置四处共用
  custom_runtime.rs          # 自定义 Runtime：用户登记命令，直接在已校验的隔离目录中运行；相对路径拒写；无密钥/会话/MCP；不支持恢复
  runtime.rs                 # Runtime 稳定边界：RuntimeKind（local_cli / headless / custom）只描述能力 capabilities（能否恢复 / 停止 / 流式 / 评审），不带 CLI 细节；runs.rs runtime_capabilities 用
  artifacts.rs               # Run 的只读产物证据聚合（run_artifacts）与交付物匹配 expected_match（workspaces.rs 评审用）；不引入第二套可编辑的评审状态机
  coding.rs                  # 编程项目 git 原语：worktree list / 从基准或已有本地·远程分支建树（~/ccode/worktrees）、
                             # origin 身份 + 相对上游 behind、fetch / pull --ff-only / push、合并进基准、
                             # Desktop CLI 打开该树 / gh --web 开 PR（CodingOpDto；不走科研工作区库）；overview 按树/分支并行 git
  fan_out.rs                 # 一步按数据分几路（2026-11-03 四期）：items_at 从项目内 JSON 按 filter 挑条目（全局序号）、shard 均匀切（不到两路一路、封顶 max）、
                             # fan_out_plan（开工弹层预览 / 开工切片，顺手把 .ccode/fanout/ 写进 info/exclude）、fan_out_done（数各路做完标记）
  mobile_workbench.rs        # 手机工作台本地加密 PWA 服务（2026-11-24，资源内嵌 resources/mobile-workbench/ + 真 PNG 主屏图标）：物理隔离于 phone_drop，仅绑 127.0.0.1；支持 Cloudflare Quick Tunnel（首次自动下载官方 cloudflared 到配置 bin/、http2 协议托管、断线监听与退出清理）、Tailscale CLI 探查（含 iOS/Android 手机在线节点统计）与专属端口 serve 开关（默认 8443，永不 reset，退出清理、重启自动恢复）及自定义 HTTPS 隧道；内置 `/api/reviews`、`/api/reviews/preview`、`/api/reviews/launch`、`/api/reviews/revoke` 路由接入桌面同源独立会审预览、原子领取与撤销；
                             #   0600 mobile-workbench.json 仅存设备令牌 SHA-256（≤8 台）、5 分钟一次性配对码换 HttpOnly Cookie、POST 强验 X-Mesa-CSRF 与 Origin、无内联严格 CSP（放行同源 Blob PDF 预览）；
                             #   直连 Rust 真源提供项目列表 / 概览与 SSE / 步骤详情 / 人工请求与定时任务授权审批 / 流式项目助手问答 / 项目知识保存 / 只读文件与主仓+活跃工作副本脱敏 Git Diff / 跨网按课题传资料（复用 phone-inbox/），仅派活经桌面事件桥；另分发 `/guest` 与 `/api/guest/*` 给 guest_share.rs；
                             #   命令 mobile_workbench_status / _public_url（供飞书卡片零阻塞附「在手机工作台打开」直跳链接） / _set_config / _cloudflare_tunnel / _tailscale_serve / _pair_start / _pair_cancel / _remove_device / _bridge_reply
  guest_share.rs             # 给导师/同门看的「只读围观链接」（2026-12-07，R37 补服务端单文件/选集范围强制隔离、默认固定版本快照与 guest_share_preview_outbound 同源出站预览）：零云端中转复用 mobile_workbench 通道；0600 guest-shares.json 仅存令牌 SHA-256（最多 16 条、强制有效期、随时撤销），令牌经 URL fragment + X-Mesa-Guest-Token 头不进代理日志；批注记录所看版本并限流进入待处理队列绝不自动执行
  feishu.rs                  # 飞书机器人通道（2026-11-06，docs/archive/design/design-assistant-dispatch-desk.md；2026-11-15 体验与重连加固）：只出不进的长连接（同步 tungstenite 跑在 feishu-ws 线程，手写 pbbp2 帧编解码、
                             #   45s 上限心跳、2s→5s→15s 阶梯快重连、分片重组 / ack 照官方 Go SDK ws 客户端），兼容 text 与 post 富文本（剥 @_user_N）及 parent_id 引用回复，6 秒前端回执看门狗防静默丢消息；
                             #   REST 取 tenant token、发文字与卡片、PATCH 原地更新卡片（is_safe_message_id 校验）；配置 feishu.json（App ID / 开关 / 绑定的 open_id / notify_milestones / quiet_night，0600），
                             #   Secret 进 keys.json「feishu:<app_id>」不回显；配对 6 位码 10 分钟（带倒计时快照）、错 5 次作废；只认绑定人的私聊，按 event_id / message_id 去重；
                             #   事件 feishu-message / feishu-card-action / feishu-status；命令 feishu_ack_inbound / feishu_config_get / _set / feishu_prefs_set / feishu_reconnect / pair_start / unbind / send_text / send_card / feishu_update_card / feishu_send_test_card / test
  （2026-11-06 目标无头）runs.rs 加 task_run_headless、goal_headless_block_reason / headless_goal_target / launch_goal_headless、GOAL_HEADLESS_TIMEOUT（90 分钟），
                             #   端到端测试 goal_headless_end_to_end_in_isolated_home（子进程 + 临时 HOME + /bin/sh 假 Agent，覆盖成功 / 接着做 / 失败 / 停止）；
                             #   ai.rs 拆出 build_headless_command（定时任务与目标共用）、run_goal_headless_to_exit；process.rs capture_command_streaming_both（stdout + stderr 都流）
  assistant_state.rs         # 项目助手 Rust 唯一真源（2026-11-24）：直读 app.db / project.toml / workspaces / checks / human_tasks / schedules / consults / closeout / memory / mesa_errors，统一过滤 pipeline_step 内部任务、应用异常退出、已保存步骤历史失败与已归档副本目录消失噪点；提供 project_overview / step_detail / list_files / recent_errors / project_knowledge / recent_consults / render_compact_context 与 Tauri 命令 assistant_project_brief（桌面顶部状态条 / 飞书 / 桌宠同源）
  start_points.rs            # 手上已有材料、从中间做起的项目：读项目设定那一行，给出起点前面不用做的步骤（assistant_state 总览与 project_group 成员共用；与前端 start-points.ts 镜像，mirror-contracts.json 对账）
  assistant_mcp.rs           # 项目助手本地只读 + 提议 stdio MCP Server（2026-11-24，2026-12-08 升级 `ask` 即时直读回答与 `consult` 直连网关支持，经 mesa_helper assistant-mcp 启停或由 direct_agent 进程内直调）：零外部依赖纯 Rust JSON-RPC 2.0，暴露 9 个只读工具（含 group_status / `ask` 默认 `mode=instant` 直读秒回并无直连时回落待办箱 / `consult` 跨厂商与直连网关会诊）与 4 个严格 schema / 路径校验的提议工具（propose_work_order / propose_rework / propose_memory / suggest_actions），仅写本轮 0600 proposals.json，绝不改项目文件或 CLI 配置；propose_work_order 在编程项目里 goal = 开工单，可带 branch（order_branch 只留编程新目标上 git 认的写法）
  project_assistant.rs       # 项目助手（2026-11-04；2026-11-24 升级真 Agent 持久会话；2026-12-01 一档经 Kimi ACP 扩至三家；2026-12-08 接入内置只读直连引擎）：Mesa 出错记录 mesa_error_record / mesa_errors_read_sync（同处错 10 分钟内只加次数、30 天 / 500 条）、问答记录 assistant_log_read / _clear（200 轮，keep_dispatches 保留在途与最近 50 条派活线索及回音供线程与过程报告回溯，清空同步重置 session.json 与 direct-session.json）、持久会话引擎 project_assistant_chat（合资格按量 API 连接或 `gw:*` 直连网关优先走 `direct_agent::run_direct_project_assistant` 进程内只读工具循环 + 内存直调 `McpSession`，零 CLI 启动；官方订阅/编程套餐/Cursor 回落第一档 Claude Code / Codex / Kimi Code 经 ai::ai_assistant_agent + 临时 mesa_helper assistant-mcp 多轮续接，或第二档直连 assistant_state::render_compact_context + guide_search 回落），
  project_assistant/dispatch_claim.rs # 跨端派活单原子领取与异常待核对台账（R32 / V32A / V32B）：持 records.lock 读写 dispatch-claims.json，暴露 assistant_claim_dispatch 与 assistant_resolve_dispatch_claim，保证手机与桌面同时点击同一派活单仅单次启动且异常/超时/重启转入 pending_verify 零自动重发
  project_group.rs           # 项目群后端只读派生、界面状态、P1a/P1b 负责人私聊与 2026-12-08 专属直读问答/群内 @成员 引擎（docs/archive/design/design-expert-roster.md §10 / §17.4 / §20）：从 .ccode/rework/*.json + chain/<id>.json、step-rounds.jsonl、acceptance-log.jsonl、checks/、help-wanted.md、assistant.jsonl 与 owner-inbox 现算步骤负责人（含 inboxPendingCount 与 factStats）、在办/已收起线程（上限 50 件）与重启待续走列表；`build_owner_unified_context` 融合任务书草稿、待办箱、私聊历史、群内 `@` 发言与近期干活轮次，`owner_dm_chat` / `owner_dm_cancel` 驱动负责人私聊直连只读与结构化提议卡，`group_ask_member` 统一承接群内 `@负责人` 与 `@专家` 实时流式问答；出站统一 redact_sensitive_text 脱敏；界面状态存 group.json，私聊存 owner-dm/<工作区键>.jsonl；暴露 12 个 async Tauri 命令与 mesa_helper kickoff-ready / propose-task 子命令
  owner_inbox.rs             # 负责人待办箱、交前自查、下游自动通知与工位事实计数（P1b §7.2–§7.9）：落 .ccode/local/owner-inbox/<步骤键>.jsonl（只追加、持锁读写、出站脱敏、防路径穿越），支持四类来源与去重、pending→in_round→done 与失败自动释放、merge_workspace 合并后自动完结并通知下游、交前自查（dry_run 只读窥探、正式返工最多 2 次、崩溃/撞额度/停下不扣次）、工位事实计数与重启前待办扫描；暴露 5 个 async Tauri 命令（owner_inbox_list/add/claim/release、owner_self_check_eval）
  delegation.rs              # 负责人自己提单（`mesa_helper rework`）、授权清单 `[group.delegation]` 与硬编码防失控封顶（P2 §8 / §26）：按工作树 `same_path` 认发单方、按目标 `stepKind` 机械判单类、禁指下游/自指、密钥扫描拒收、单件≤4步/每天≤3单/同项目≤1件/跨项目全局≤2件/链上仅一层/每步日≤4轮硬封顶、连续 3 次原样批准建议放开；暴露 7 个 async Tauri 命令与 `helper_rework_cli`
  reviewer.rs                # 只读审稿人、长期要求沉淀与 K12 转载许可提前提醒（P3 §9 / §7.7 / K12；2026-12-08 接入流式推送 `reviewer-stream-<id>`、内置只读直连引擎与直连网关 `gw:<id>` 槽位）：只读审阅（`direct_agent::run_direct_readonly_inspect` / `ai::ai_inspect_readonly` + 前后工作区状态校验）、同提交去重缓存（`.ccode/local/reviewer-cache.json`）、支持 `INSPECT_AGENTS` 四家、合资格按量 API 连接及直连网关、步骤简报「本步补充要求」写入与同步我的团（#63）、直接引原图扫描；暴露 5 个 async Tauri 命令
  reviewer/submission.rs     # 综述定稿的同版只读双席、授权后单次调用、持锁意见及裁决、未变章节复用和当前语气、声明与导出核对
  reviewer/submission/dispatch.rs # 定稿审阅逐席领取与分批派发、位置对账、已有意见及原始回执留存。
  reviewer/submission/evidence.rs # 使用内置引用核对脚本从 PDF 查回稿件摘录，按版本缓存受保护收据；K12 逐项许可状态核对
  reviewer/submission/revision_edits.rs # 将历史阻塞意见锚定在原稿位置，对照新版定位并核对同版独立证据席及作者裁决
  reviewer/submission/tests.rs # 综述定稿的同版评审、换版定位、作者裁决、原件缺失与语气回归
  experts.rs                 # 项目顾问与流程外专家管理（P4 §17.6–17.7 & 附录 A）：`.ccode/experts/<id>.md` 读写、内置目录按项目类型给（科研 8 位 / 编程代码审查、安全审查 / 办公文稿把关、数据核对，`builtin_catalog_for`）、添加撞标识拒收（`replace` 才覆盖）、移除时清掉 `expert:<id>` 绑定、导入 `.claude/agents/*.md` / `.codex/agents/*.toml` 自动剥除 model/tools/sandbox/hooks 并明示、顾问强锁只读 `discuss`、每项目上限 6 位与密钥拦截、流程外专家单路任务状态落盘；暴露 8 个 async Tauri 命令
  login_start.rs             # 登录时启动（2026-12-24）：只写 / 只删系统登录启动项里 Mesa 自己这一条（Windows Run 键、macOS LaunchAgent 用 open 打开应用包、Linux autostart）；
                             #   真实状态在系统里，不进 settings.json；开发版身份不登记。Windows 的值名与安装包产品名同为 Mesa，卸载时由安装包清掉
  sleep_guard.rs             # 全应用引用计数防睡眠守卫（P1a K2；2026-12-24 起受 AwakePolicy 管：总开关、只在插电时，后者有任务在跑期间每分钟看一次电源）：统一管理后台定时/无头租约（SleepLease，供 scheduler::AwakeGuard 复用）与前台运行会话计数（sleep_guard_set_interactive）；macOS 单例 caffeinate -i -w <pid>，Windows 专用后台守护线程持 SetThreadExecutionState；单测跳过真实 OS 调用
  consult.rs                 # 历史研讨记录读取与追问回放（2026-11-11；2026-12-16 T19d 退役新研讨创建命令 consult_create / consult_cost_stats，新发起统一并入 desk_broker/review.rs 独立会审）：记录 .ccode/consults/<id>.jsonl（meta / msg / title 行，同 id 消息后写覆盖、人改的标题不被自动覆盖）；回答尾段解析（结论 / 依据 / 没把握的）、依据路径核对（ok / missing / unseen）、@ 解析、[PASS]、提示词；保留 consult_list / consult_read / consult_send / consult_stop / consult_retry / consult_rename / consult_delete / consult_existing_files / consult_attach_session / consult_record_adoption 供「协作 → 历史研讨记录」、对话管理页及研究档案采纳记录只读回看与清理
                             # 都在配置目录 project-assistant/<项目路径哈希>/，不写项目；
                             # 带 inspect 时走 ai::ai_inspect_readonly（项目根进程级只读：Claude Code / Codex / Kimi Code / Grok Build）；带 images（粘贴目录里的图、≤4）也走这条：
                             #   Codex `--image=a,b`，Claude / Kimi 图所在目录 --add-dir + 提示词点名 Read / ReadMediaFile，Grok read-only 下点名 read_file（ai::image_prompt_note），别家明说换连接；
                             # 边生成边推：StreamState 读 Claude / Kimi / Agy stream-json、Codex --json、Grok streaming-json 行，emit assistant-stream-<id>（整段脱敏后的回答 + 正在做的一步，文字 120ms 一推；和上一步相同的不再推；shell 命令经 command_step 说成「读 a.md、b.md」「搜「…」」「列项目文件」「核对数据与字段」「看改动差异」，认不出的才照原样写「查看：…」，研讨卡片同用）；project_assistant_cancel 经 ai::with_run_hook + process::cancel_capture 停在跑提问（不落半截记录）；
                             # 派活回音（2026-11-05）：trim_log 超上限只丢普通问答（派过活的轮次与回音留着）；派活时写 root.txt 记项目；assistant_open_dispatches 各项目还在跟的派活（14 天内、未验收）；
                             #   assistant_echo 同一阶段只补一次回音（echo_of，accepted 只记不说）；
                             # project_file_map（2026-11-05 接活）：项目根下文件清单（路径、大小、修改时间），不读内容，跳隐藏 / 依赖目录 / 符号链接，4000 条 8 层封顶；assistant_missing_paths 核对派活单依据材料相对路径存在性（文件与目录都认）；
                             # assistant_log_append 记本地现答的寒暄；assistant_mark_dispatched 把派活记到那一轮；assistant_guide_section 说明书一节原文；回答带 costUsd。没有改项目文件、派活、传话的口子。
                             # guide_search：说明书编译期读进来（include_str docs/guide/user-guide.md），按段切、汉字两两字组 + idf 打分，
                             # GUIDE_TOPICS 把常问的「怎么用」指到对应小节（锚点有测试守着，改说明书标题记得同步）
  project_mail.rs            # 项目内传话（2026-11-03 二期；2026-11-11 来回上限 RELAY_CAP + mark_held + mail_release）：发件箱 = 发话方工作目录 .ccode/outbox.jsonl（helper 写，peek.rs tell），collect 汇总同项目各 Run
                             # 的发件箱（from 须是工作目录在此的 Run、to 须同项目、7 天内），送达状态记配置目录 mail-state.json；mail_list / mail_take（取走并记已送）/
                             # mail_requeue / mail_send（项目助手与负责人私聊留话，记 mail-state.json from_you，from = you）；delivery_text 是送进对话的那段话（你的在前）
  peek.rs                    # 看一眼（2026-11-03 项目内协作一期，docs/archive/design/design-project-coordination.md）：mesa_helper peek agents / runs / changes / mail / said（对方最后一轮，2026-11-19），tell（二期，写发件箱），
                             # 经 runs::peek_context / peek_events 只读打开 app.db；同伴 = 同项目、非内部、非登录、开着或 3 天内结束、最多 12 个；
                             # 改动对项目根当前分支的分叉点（项目根自己对 HEAD），.ccode/ 不算，没 --file 时只给改得少的文本片段（≤150 行改动、120 行上限）；
                             # 事件不含 run.output（终端原始字节）；输出整段 redact_sensitive_text。注入 MESA_PEEK_TOOL / MESA_RUN_ID 在 pty.rs；
                             # 2026-11-04 changed_files_of：不是 Git 的隔离副本（非 Git 项目的目标）
                             #   走 runs::live_copy_changes（与评审页没冻结时现算同口径、只读），改过的记 NO_LINES「~」不给行数；无头 / 定时运行的注入在 ai::run_agent_task
  help_requests.rs           # 人工请求（.ccode/help-wanted.md）：固定字段解析（建议 / A–D 选项与后果 / 不回时 / 类别 / 依据；单行旧写法照读）、
  inbox_snapshot.rs          # 全局顶栏「待处理」单次异步快照命令（app_inbox_snapshot）：一次 spawn_blocking 聚合项目、活跃工作区健康态、待核验产物、定时任务与人工请求，替代开机隐藏挂载 WorkspacesPage
                             # list_help_requests 扫未归档工作树 + 主仓根（出站脱敏，id 按原文算）、help_request_answer 写「已答：」行
                             # （可同时记进项目知识「已定 / 不做」）；help_delivery_prepare/take/ack 持久问答快照与原执行身份、实际发送后逐条标「已送」，重启不盲目重发；文件锁放 Mesa 配置目录
  step_loop.rs               # 综述回路二期（docs/archive/design/design-review-loop.md §4–§6）：补料单 .ccode/rework/<id>.json、开轮起因 .ccode/step-rounds.jsonl（只追加，时间后端写）——
                             #   followed_at（每个工作区最近一次并入的时间：sync / ack / followup / rework，stale_upstream_for 用；ack = 点了跟进但没要跟进的，不算一轮；
                             #   comments / catchup 是一轮但不算并入）；
                             #   record_sync：workspace_sync_base / 完成解冲突成功后记 kind=sync（只记流程步骤的工作区，不算一轮，2026-11-06）；
                             #   补料链：ReworkDraft.chain + .ccode/rework/chain/<id>.json（rework_chain_claim 原子认领 / skip / stop，锁里读改写）
                             #   都不进 git、合并闸门豁免；saved_round_origin 为文件留存提供轮次起因（按轮查看的旧界面与命令已删，
                             #   step_rounds_at / round_changes 只留作测试读取轮次的工具）；
                             #   step_followup_scope 只读算基准分支在本工作区之后改过的文件（HEAD...base）。恢复 / 并入 / 开对话复用已有命令，本文件不做 git 写
  file_versions.rs           # 文件版本：项目 .ccode/versions 索引与内容寻址副本，进程锁+OS锁读改写；已提交内容引用 Git blob，未提交文本/非Git文件独立留存，采纳按原提交/冻结内容记录且失败不改流程；历史按需读验收账本+Git无需跟踪或写索引，临时标识预览/比较/另存前复核归属；只读预览复制到配置 tmp、文本对照脱敏，file_version_compare 同时支持历史与磁盘现稿（有界/读后核验、图片双侧私有冻结缓存）、另存目标由Rust系统保存窗口选出（可在项目外），拒覆盖/内部目录/保护路径，删除按引用计数回收
  turn_checkpoints/attribution.rs # 检查点查找与签字台候选的发送前事实，按工作目录和回合绑定
  turn_checkpoints/restore.rs # 检查点预览当前磁盘 SHA-256 指纹与 previewToken 计算、恢复前预期预览凭据重验、选定文件子集过滤、回退前安全备份（_restore_backups/receipt.json）以及 Git / 非 Git 按目标恢复与部分失败核算（R03）
  turn_checkpoints.rs        # 聊天回合工作区检查点（2026-11-30 / R03，异步命令 checkpoint_capture / checkpoint_list / checkpoint_preview / checkpoint_restore）：清单、非 Git blob 与回退前安全备份（_restore_backups）存 Mesa config_dir/ccode/checkpoints（每会话上限 30 条，绝不碰 CLI 会话目录与项目 .git/index / HEAD）；预览计算当前磁盘 SHA-256 指纹与 previewToken，恢复前重验同目录活动写者与完整预览指纹（外部改写或新增文件零修改中止）、支持选定文件子集恢复、留存可查备份回执并精确核算部分写入失败；cwd 恰为 Git 根时用私有临时 GIT_INDEX_FILE + git write-tree / checkout-index -f --stdin -z，非 Git 目录走 SHA-256 文件快照（≤5 MB/文件、≤500 文件 / 50 MB、拒符号链接与穿越）
  workspaces.rs              # 任务工作区（§6.10）：worktree + ccode/<name> 分支 CRUD、files-to-copy、CCODE_PORT、
                             #   子模块 decision_list.rs（裁决清单是否逐条拍完板，与 src/review-decisions.ts 同口径）、delivery_gc.rs（非 Git 科研产物快照跨同工作区硬链接去重、归档/删除回收与开机孤儿清理）、
                             #   子模块 doctor.rs（项目体检：diagnose_impl 列异常、自动处理 / 一键 fix_impl / goto，命令 workspace_doctor / workspace_doctor_fix；
                             #   heal_missing_worktree：pty_spawn 前把恢复出的标签指着的、已没了的工作副本放回来）、
                             #   scenarios.rs（仅测试：乱操作 Mess × 入口的不变式测试、现状普查、真实项目整条流程干跑）；live_repo_in 主文件夹定位优先工作区记下的文件夹
                             #   2026-11-18：解析 status --porcelain 一律 run_git_porcelain（run_git 会 trim 掉首行前导空格）；健康度报残留 index.lock / 主文件夹没做完的 git 操作 / 当前分支，
                             #   workspace_repair_main 一键清锁 / abort / 切回基准；合并前 settle_main_overlaps 先存与本步重叠的豁免改动
                             #   2026-11-05：restore 不清 merged_at；stale_upstream_for 多收 followed（跟进过的时间）；clear_human_task_checks 开新一轮清手动勾；decisions_clear
                             #   2026-11-06：stale_upstream_for 按最后一次并入判（本步保存不算）；workspace_incoming 列基准侧多出的文件（HEAD...base）ed 判定工作区有文件只看工作区
                             # setup/archive 钩子、评审合并（health/merge/PR）、artifacts.yaml、
                             # 人工事项状态（human_task_checks 勾选 + human_target_hit 落点检测 + human_target_count 命中计数/to-fetch 清单计数——
                             # 计数口径与前端 step-flow.ts parseToFetchItems 双端镜像：编号/列表行都算，裸行须带「 — DOI」尾巴，说明行与「待补」不算）、import_human_deliverable
                             # 交付导入（复制落点 + 登记提货单；v3.74 起 step/title 可选 + target_override 固定落点，
                             # 无步骤语境 = papers/imports/ 检索结果导入落主仓）
                             # 非 Git 产物冻结/带回（workspace_review_deliverables / apply_delivery_review）；验收记录成功后交 file_versions 留存所选文件，不改合并/归档结果；run_git_bytes 只读获取 Git 二进制；workspace_delivery_skip 逐个勾掉不带回
                             # （skipped.json 按 SHA-256 记，归档守卫对勾掉的同一版放行，见 pipeline.md）
  portwatch.rs               # 端口监控：LISTEN 列表、归属标注（cwd 最长前缀，回落 CCODE_PORT 段）、校验后 SIGTERM
  ws_settings.rs             # .ccode/settings.toml 三层合并（用户→仓库→local）；开步自动写 quarto 渲染脚本，含 upsert_project_run_scripts / delete_project_run_script
  git_exec.rs                # 后台 Git 子进程统一执行器：统一走 agents::resolve_binary("git")、GIT_TERMINAL_PROMPT=0、只读命令 GIT_OPTIONAL_LOCKS=0、core.quotepath=false、Windows longpaths 与限时进程树回收
  net.rs                     # 统一 HTTP 出站客户端池与四类线路路由表（Gateway / Outbound / ProcessEnv / Loopback）：统一挂载设置页出网代理与 outbound_no_proxy、复用 TLS 连接池并随设置即时刷新；红线：任何线路都不读操作系统代理设置（reqwest 0.13 默认会读），没显式代理时经 `with_env_proxies` 只认进程环境变量，自建客户端走 `client_builder()`，换显式代理前先 `.no_proxy()`
  util.rs                    # 后端无 Tauri 通用小工具库：UNIX 毫秒/秒时间、civil_from_days UTC ISO8601、SHA-256 十六进制、serde default_true 与零分配 UTF-8 字符边界安全截断
  git_exemptions.rs          # Mesa 过程文件与台账 git 豁免单一真源（编译期读 src/mesa-git-exemptions.json）：is_workspace_transient / is_accumulation_ledger / is_untracked_only_ledger 与 sync_git_exclude（批量写 <git_common_dir>/info/exclude，主仓与全部 worktree 生效）
  git_info.rs                # git 状态/累计 diff/逐 hunk/勾选提交临时索引；git_list_branches / git_switch_branch / git_create_branch 本地分支列举、切换与新建；
                             # MERGE_HEAD → merging + git_abort_merge；porcelain 冲突码归 U
  fs_tree.rs                 # 文件树与文件操作（删除走系统回收站 trash；重要路径删除保护，canonicalize 双校验；list_external_editors / open_in_external_editor 白名单外部编辑器自动探测与直开；
                             # list_dir 可选 withCounts：文件夹带 child_count（同一套隐藏规则，数到 1000 封顶，默认不数）；
                             # existing_files：聊天回复里提到的路径哪些是 cwd 内的文件（只看元数据，返回原样路径 + 规范化绝对路径）；
                             # list_recent_files：项目里最近改过的文件（不限类型，跳过点开头与依赖 / 构建目录，扫 2 万个后按修改时间取前 300；只读元数据），
                             #   与 list_office_docs 共用 office_walk（exts=None 不限类型）；
                             # drop_ris_record / drop_fetch_line / set_fetch_abstract_only：移出或标记仅摘要时整份改写超过 256 KB 的 RIS 与 to-fetch.md（set_fetch_abstract_only 带版本校验按 DOI 或规范化标题在分隔线前加/去 `[仅摘要]` 前缀；to-fetch.md 开头「还没有全文的 N 篇」按分隔线前未打 ✓、未标 `[已补]`、未标 `[仅摘要]/[跳过]` 的条目重算）
                             # read_research_ledger / save_research_ledger：科研台账整份读写（16 MB 上限，白名单
                             #   papers/included.json|included.md|to-fetch.md|to-fetch.ris|endnote-import.ris|screening.md、
                             #   notes/index.json、references.bib；带版本防覆盖，与预览保存同锁）——预览通道 256 KB 截断，
                             #   两百篇带摘要的纳入清单就超；台账读写禁止回落预览通道
                             #   家目录直下系统目录标 isSystem 供前端置灰）
                             # fs_create_file / fs_rename_path / fs_move_path / fs_duplicate_path / fs_import_paths：与删除同口径的文件操作，
                             #   拖入只复制 attach_grants::user_supplied 登记过的源
                             # read_file_preview 非 UTF-8 用 chardetng 认编码（UTF-16 认 BOM），save_file_preview 按 encoding 写回、表示不了的字拒绝；台账通道不认编码
                             # watch_file：单文件监听（非递归盯所在文件夹、只认这个文件名，300ms 防抖），预览跟随磁盘变化
  fs_tree/material_ops.rs    # 右栏文件新建、另存、资料导入与外链巡检（R07）：伪二进制空白新建与跨后缀伪装拦截（fs_create_file_with_content / fs_save_as_file）、导入前来源与内容哈希预检（fs_inspect_import_sources）、复制/只读引用批量执行与逐项回执（fs_execute_material_import）、外部引用可达性检测与断链重定位/安全解除引用（fs_inspect_external_links / project_relocate_resource / project_unlink_resource，全程零修改原文件）
  fs_tree/move_impact.rs     # 文件或目录重命名/移动前的关联引用影响预检与安全同步改写（R08）：活动可写运行/长作业检测、启用定时计划扫描、.ccode/project.toml 资源与步骤输入引用更新、Markdown/Quarto 非围栏相对链接确定性重写（保留 #anchor 与 ?query）及脚本/围栏待人工复核定位列表（fs_inspect_path_move_impact / fs_apply_move_with_rewrites）
  docx_comments.rs           # 导师 / 合作者意见回流（2026-11-07）：docx_comments_import 从 .docx 抽批注（批注人、日期、文字、被批注原文）写意见清单进步骤工作副本，
                             #   只读源文件、不经 AI、同名不覆盖；render_sheet 表头与 step-loop.ts commentReworkDrafts 是契约（tests 在文件内）
  office_view.rs             # Office 预览补强：docx_features（mammoth 丢掉的公式 / 修订 / 批注 / 页眉页脚计数）、slides_outline（pptx 逐页大纲）、
                             #   office_converter / office_to_pdf（LibreOffice 转 PDF 到 config tmp，白名单内，超时杀树）、
                             #   render_doc_visual_pages / prune_old_doc_visuals（将 PDF/Word/PPT 逐页渲染 PNG 到 config tmp/doc-visual 供视觉自检，7 天启动清理）、
                             #   peek_data_file（调用随包 data_peek.py 对 CSV/Excel/Parquet/JSONL/SQLite 做带上限只读画像）
                             #   slides_outline 另带 figure_preview（同目录有 render.json 才认、PPTX 比 PNG 新标 stale，figure_preview_for）
  pdf.rs                     # PDF/docx 字节读取：read_pdf_bytes 白名单 + canonicalize + 上限，base64 传输
                             #   （白名单根含 ccode/tmp 粘贴图与 phone_drop 暂存区，精确路径含 attach_grants 登记的文件）；
                             #   grant_media_url：白名单通过后 asset_protocol_scope().allow_file 只放行这一个音视频文件；
                             #   collect_whitelist / whitelisted_target 供只要路径的调用方复用；file_stamp = 大小 + 修改毫秒（预览缓存换版判定）
  attach_grants.rs           # 用户亲手交来的文件（拖进窗口的原生事件 / pick_attachment_files 选择器）进程内登记，供读取白名单按精确路径放行；
                             #   拖进来的文件夹另登记一张表，user_supplied 供「拖进文件页 = 复制」判定；
                             #   前端传来的路径不登记（红线）
  prompts.rs                 # 常用提示词（2026-10-30）：配置根 prompts.json 的增删改排（storage::atomic_write + config_lock("prompts")）；正文只去首尾空行、
                             #   上限 20000 字 / 名称 60 字 / 500 条；不写任何 CLI 配置目录
  agent_instructions.rs      # 十家 Agent 独立指令库、版本历史与通道投递分级（R13）：独立落盘配置根 agent-instructions.json（不改写 CODEX_BASE_INSTRUCTIONS；各家全局指令文件只经 global_sync 写），支持个人默认、十家独立指令与版本管理、连接级继承/追加/停用、十家×四路径落点诚实分类（system_append / first_message / cli_managed / unverified）及严格系统级启动门禁
  agent_instructions/layering.rs # 七层指令快照冻结、单次「下一轮补充说明」生命周期与断线恢复前原生会话送达核查（R14）：独立落盘配置根 instruction-runtime-ledger.json（零触碰 CLI 目录），按 run_id 冻结任务启动有效指令版本、按 session_id 及 session_forks 继承链去重，断线 unknown 先查原生会话记录防重发与防重复付费启动，必需规则冲突或越权诉求不扩大运行时能力
  agent_instructions/capability.rs # 主对话真实运行能力只读探查（R47）：结合 CLI 安装版本、账号类型、原生/终端通道、随包 mesa_helper 可达性、项目稳定身份与长期知识新鲜度判定指令落点、内置工具真实挂载状态与未提供项（0 隐形分类模型调用），供 main_chat_actions 与发送前预览共用
  agent_instructions/global_sync.rs # 「同步到它自己的全局指令」：九家文件位置、带标记段落的写入 / 替换 / 撤走（标记外逐字节不动）、别处改过不覆盖、独立备份、隔离账号拷贝跟随；`covers_*` 读盘判定 Mesa 要不要再附带，`settle` 与前端 buildLocalInstructionPreview 共读 tests/fixtures/agent-instruction-sync.json
  agent_instructions/global_sync_tests.rs # global_sync 单测（临时目录）与真实文件副本干跑 `dry_run_on_copied_home`（--ignored）
  phone_drop.rs              # 从手机添加（2026-10-20，docs/archive/design/design-phone-drop.md；安全口径 safety.md 同名条）：人点了才在各张局域网
                             #   网卡的私网 IPv4 上同端口起 tiny_http 收件服务（单线程轮询；令牌在路径、Host 校验、错令牌/未知路径同一个 404、只收不出），
                             #   2026-10-21 记住这台手机：/p/<配对令牌>/ 扫码即配对（pair）→ /d/<设备令牌>/ 主屏网页；配对簿
                             #   phone-devices.json 只存令牌 SHA-256、最多 8 台、可移除，另记固定端口与地址偏好；电脑 mDNS 名
                             #   （mdns_hostname）作二维码主机，start_with 可注入网卡/电脑名/暂存区/配对簿供测试，
                             #   同日常驻等候：配对簿 standby 开且有配对手机时 ensure_standby 随 Mesa 开着只认 /d/，主动接收结束自动转回，
                             #   比网卡换绑（Win/Linux 变更通知 + 兜底轮询，macOS 4 秒轮询）；命令 phone_drop_sync / phone_drop_set_standby，
                             #   停止 / 30 分钟无新内容 / 退出（lib.rs ExitRequested）即关；手机页 resources/phone-drop/ 三文件 include_str!；
                             #   收到的落 <配置根>/phone-inbox/（索引 items.json 进程锁+文件锁+原子写，7 天清理，.part 1 小时）；
                             #   place_into 只走已有入口（PDF save_paper_bytes / 图片 reader::write_notes_asset / 文字 projects::append_clip_at，
                             #   编程项目与其他文件拒）；事件 phone-drop-state / -incoming / -item；ignored 测试 live_lan_session 供真机点验
  sheet_preview.rs           # Excel/ODS 预览：同一套白名单读字节，calamine 抽指定工作表（200×256）+
                             #   xlsx 合并区（load_merged_regions，裁进窗口）
  ccode_home.rs              # 工作副本家目录（默认 ~/ccode，可在设置换到别的盘，实际根 <所选>/ccode）：current()
                             #   只管新建落点，all_roots()/all_sub() 管「是不是 Mesa 自己的」判定；进程内缓存，
                             #   测试态恒默认；validate_base 校验、next_history 维护曾用根。红线见 architecture §10 2026-10-18
  storage.rs                 # 本机文件持久化原语：跨进程读改写锁、私有临时文件（0600）、安全替换
  dirs.rs                    # 系统目录唯一入口（家目录 / AppData / 文稿 / 下载 / 桌面），代码一律 crate::dirs::…（Cargo 里 dirs 改名 os_dirs，
                             #   直接写 dirs:: 编译不过）；Windows 上设了 MESA_SANDBOX_HOME 就全换到它下面（新用户沙盒，生产构建同样认）
  ui_zoom.rs                 # 界面缩放 + 最小窗口尺寸：webview 原生 zoom（改 devicePixelRatio，画布重画才清楚，不用 CSS zoom）；最小尺寸 = 网页 720×480 × 缩放，封顶最小屏可用区 90%；update_settings 带 uiZoom 时与开机 setup 调
  uninstall.rs               # 一键卸载：Mesa 独占目录（配置 ccode/、~/ccode/、本机数据 ccode/、
                             #   com.ccode.dev 的网页数据）移入回收站。课题文件夹与各 CLI 数据不动；移目录前先收回
                             #   各家技能目录里指向技能库的软链（skills）与全局配置里带标记的 hook 条目（hooks）
  updater.rs                 # CLI 安装/更新（brew TUNA、npm_for 同目录 npm、Windows winget 渠道：claude/codex/opencode/kimi/grok 五家有官方包）+ 应用自身 Tauri updater；
                             #   run_streaming_pty/run_streaming/emit_done/winget_args 为 pub(crate)，dep_check 复用同一管线；
                             #   支持排队与运行中实时取消（cancel_agent_update，VecDeque 队列）、阶段事件（agent-update-phase-*）、同份 npm 合并并行批量更新（update_agents_batch，失败自动逐个兜底）与单点缓存刷新（不砸其余 9 家）；
                             #   查新版走复用 HTTP 连接池直查 npm dist-tags / 官网清单 / 脚本与批量 brew info，brew 一律 NO_AUTO_UPDATE 并由 refresh_brew_meta(_with) 节流刷新（检查 6 小时、升级 10 分钟）
  watch_review.rs            # 定时巡检产物评审：工作目录可复用，但评审和采纳只读每次执行冻结的副本
                             #   （freeze_at 返回这轮改动数＝契约文件变化 + 新 PDF，0 = 无新内容；2026-10-23）
                             #   （2026-10-13 起：new_hits_of 评审只列该次新命中=after−initial；watch_run_decide 校验冻结证据并对已采纳运行拒绝；
                             #   决定存隔离树 .ccode/watch-review.json，文件损坏时写入 fail-closed）
                             #   **采纳按条目追加合并**（2026-10-17）：四类台账 ledger_merge＝主仓当前 + 本轮新增
                             #   （收件箱/跟进的切块在 lit_watch inbox_append_delta / followup_append_delta，已见逐行并集、
                             #   引文按键），排除只对本轮新命中生效；自定义契约产出仍整文件写入并查冲突；流程正典
                             #   （scheduler::watch_path_denied）展开与采纳都跳过；pdfsInitial/pdfsAfter 记本轮新下的 PDF
                             #   （基线文件 + 技能产出契约，与 task_review.rs 同构不合并）
  dep_check.rs               # 依赖体检 + 一键安装（git/node/quarto/tex/pymupdf/pillow/pptx；三个 Python 库一次 pip 装齐）：check_dependencies（git 三态
                             #   ok/missing/clt_stub，quarto 要 --version 有版本号才 ok、否则 broken，TeX 认 xelatex/tectonic/pdflatex 任一，
                             #   拼图库问 python 能否导入）
                             #   + install_dependency（quarto 走 brew --cask / winget Posit.Quarto；tex 装 tectonic；
                             #   pymupdf/pillow 走 python -m pip，externally-managed 再加 --user；Linux 只给指引）；
                             #   缺 git 走收件箱 dep: 类别常驻提醒（不造横幅）；agent_python_env：起 Agent 注入 MESA_PYTHON（同体检那个 Python，2026-11-10）；
                             #   2026-10-20：macOS 没有 Homebrew 时 Node.js / Python / Quarto 走官方 .pkg（mac_pkg_url 从各家版本索引挑
                             #   地址，curl 下载后 osascript「with administrator privileges」跑 installer，Mesa 碰不到密码）；
                             #   TeX 两平台都可由 Quarto 装 TinyTeX（install_tex_via_quarto，Windows 写 PATH、macOS 不写）
  desk_pet.rs                # 桌宠小窗：按设置建 / 关 / 重排（透明无边框置顶、不进任务栏、所有桌面可见、不抢焦点；权限单独 capabilities/desk-pet.json），
                             # 记位置（拔了外接屏回主屏右下角）、右键隐藏、「去看看」叫回主窗口发 desk-pet:open；建窗命令一律 async；清单不在这里拼（主窗口 desk-pet-host.ts）
  file_window.rs             # 独立文件查看窗口（label `file-viewer`，src/file-viewer/index.html，权限 capabilities/file-viewer.json）：file_viewer_open（async 防 Windows WebView2 死锁）/ file_viewer_state / file_viewer_is_open，
                             # 最小内尺寸 480×360 支持笔记本左右半屏贴靠，随 ui_zoom 同步原生缩放，关窗销毁清状态；DTO 统一 camelCase 对齐前端
  window_close.rs            # 关窗与退出：主窗口关窗默认藏到后台（Mac 程序坞叫回、Windows 收托盘 + 首次通知），退出唯一入口 request_quit（前端确认、1.5 秒无回执原生兜底）；禁用预置 quit()；Windows / Linux 单实例回调与更新重启前放锁（release_single_instance）
  win_snap.rs                # Windows 11 贴靠布局：自绘最大化按钮悬停够久，替用户按一次 Win+Z（只在 Win11、Mesa 在前台时）；is_windows_11 直接读注册表（建窗也用，不起子进程）
  main_window.rs             # 主窗口创建：配置里 create:false，setup 一开头按同一份配置建；Windows 建窗即去标题栏，Win11 注入 __MESA_BOOT_GLASS__ 让启动页首帧透出 Mica；Windows 建好先 DWM 隐身，index.html 首帧画好调 boot_window_painted 露出，1 秒兜底
  research_profile.rs        # 研究档案（2026-11-02）：用户层 research-profile.md（复用 project_memory 的 parse / render / 状态机，goalName=分类，
                             # 七类固定）、改前留 research-profile-history/；context_text 由 read_project_memory 附在项目知识后（可关、约 1500 字上限），
                             # research_profile_context 单给流程步骤任务书「研究档案（跨项目）」一节；
                             # research_profile_papers 只读各注册项目 included.json / notes/index.json 按 DOI / 题名去重；
                             # research_profile_suggestions 找跨项目 / 反复出现的意见（只提议），research_profile_ignore 记忽略
  figure_evidence.rs         # 图表证据包与合规声明聚合（2026-12-10）：只读 figures/manifest.json、figures/*/render.json 与 blender-manifest.json，
                             # 与 figure-forge/scripts/fig_evidence.py 同口径；供 research_export 输出逐图合规明细、中英方法段与代码/源数据可用性声明、
                             # 过程报告图表溯源表及复现包附件（课题组风格卡、图纸与期刊 Source Data 工作簿，带路径穿越校验）
  research_export.rs         # 研究记录查看与三个导出（2026-11-02，2026-12-10 接入图级证据包，R36 补五档交付清单与无 Mesa 离线比对）：research_record_read / research_delivery_manifest / research_verify_delivery_dir；research_export(kind) 写「下载/ccode-exports」——
                             # AI 使用声明草稿（中英，按记录与图级证据包统计工具 / 模型 / 用途 / 图表方法段与可用性声明）、复现包 zip（代码 / 环境 / 登记文件 /
                             # 风格卡 / 源数据表 / 研究记录与核验存档 + README-OFFLINE.md 无 Mesa 离线可读说明 + DELIVERY-MANIFEST.json，数据目录只记 SHA-256，文本出包前脱敏）、研究过程报告 HTML（时间线、人的决定计数、
                             # 图表溯源明细、核验摘要、人机分工）；不含对话原文
  delivery_manifest.rs       # 成果质量三态（运行/核验/采纳）、五档交付复现清单（附原件/仅哈希/仅属性/缺失/跳过）、无 Mesa 离线阅读说明生成与解压空目录篡改差异定位证据回溯（R36，位于 research_export/）
  local_stats.rs             # 本机使用计数（2026-11-02）：只记次数（研究记录、采纳、核验三档、导出），存配置目录 local-stats.json；
                             # 测试态不落盘；只在反馈弹层用户勾选时随反馈发出
  logbuf.rs                  # 诊断日志环形缓冲
  mac_fullscreen.rs          # macOS 订阅 NSWindow 将进 / 将出全屏通知，emit window:fullscreen-will-change（只报不改；前端壳底色借此跟系统动画淡变）
  diagnostics.rs             # 诊断包：系统/WebView/GPU/输入法、功能开关、日志、进程生命周期采集与 ZIP 导出；R37 新增 preview_compact_diagnostics / export_compact_diagnostics_bundle；bundle_dir/BUNDLE_FILE_PREFIX 是反馈附件闸门的同一出处
  compact.rs                 # 精简诊断预览与导出（R37，位于 diagnostics/）：默认不含原始日志与研究内容，强清洗私密标题/项目名、三平台本机路径与密钥，支持按段剔除字段
  cli_setup.rs               # 一家 CLI 的插件 / 钩子 / 记忆文件 / 权限规则（2026-12-24）：只读配置文件与目录，不启动 CLI；文字先脱敏，读不懂的文件单独报（命令 cli_setup_overview）
  config_editor.rs           # 连接页「编辑配置文件」：config_files_read / config_file_save。密钥换成可还原占位（«已隐藏密钥 ···末4位 #哈希»）才出 Rust，
                             #   保存时重读磁盘按哈希还原、核版本、按格式校验，写盘只经 global_config::write_user_edit（同锁同批次备份）。
                             #   红线：不给前端原值、不加「显示密钥」；可编辑清单 = global_config::editable_config_files（不含 Codex auth.json）
  effect_preview.rs          # 「实际生效的设置」对照表（preview_effect）：拿连接自己的地址 / 模型 / 密钥 / 窗口 / 请求参数去启动计划与设为全局后的文件里找落点，
                             #   不按家写映射；值出站前脱敏，密钥只给尾号与取法
  connection_form.rs         # 连接表单规格：每家「怎么用这些模型」有哪几项（后台小模型 / 子 Agent / 别名槽 / 显示名 / API 后端）、说明文案、在哪条路上生效；
                             #   随 agent_capabilities 下发。与注入 / 写盘互锁在 global_config/form_contract_tests.rs，前端共读夹具 tests/fixtures/connection-forms.json
  connection_snippet.rs      # 编辑连接弹层「配置」视图：connection_snippet_render / _parse，把一条连接按这家 CLI 格式（JSON / TOML）渲染成片段、解析回连接字段。
                             #   十家映射一张表（原生键 + mesa 小节），只收连接的键、多余的报错指去「编辑配置文件」；纯函数，不读写文件、不碰密钥原值
  config_dump.rs             # 生效配置自省（只读，不建/不改任何用户配置文件）：
                             # export_effective_config（落 ~/Downloads/ccode-exports/ccode-effective-config-<时间戳>.json）——
                             # 快照含 generatedAt/appVersion/appSettings（with_defaults 完整 DTO）/profiles（仅 keyHint 尾号、
                             # 剔除 extra_env，绝无密钥）/hooksAttention/capabilities（复用 agent_capabilities）/
                             # workspaceSettings（传 root 时 ws_settings 三层合并终值 + 每键来源层标注）；
                             # 整份出站前过 sessions::redact_sensitive_text；设置页「诊断」区「生效配置快照」卡片消费
  shell_env.rs               # unix：从访达打开时读一次登录 shell 环境写进本进程（$SHELL -i -l -c + env -0 夹标记，5 秒超时回落；
                             #   SHLVL 已有＝从终端启动不读）；凭据类 / shell 自身 / Mesa 自管的键不带（should_import，单测钉住 agent_specs 净化表）；
                             #   各家配置目录搬迁变量（CODEX_HOME 等）与会话目录变量（OPENCODE_DB / QWEN_RUNTIME_DIR / CURSOR_DATA_DIR）照带；
                             #   clear_conda_activation：启动时去掉继承的 conda 激活变量，子进程 shell 才会重新激活（2026-11-10）
  process.rs                 # 2026-11-04：capture_command_streaming（等待循环里把 stdout 新到的字节交给回调，完整输出照旧返回；capture_command_for 是它不带回调的版本）；
                             # 2026-11-02：捕获登记带 activity（读到 stdout / stderr 即记 Unix 毫秒），capture_last_activity_ms 给定时任务卡住检测用；
                             # 后台子进程统一创建（Windows CREATE_NO_WINDOW 防 conhost 闪窗；三平台都删掉继承的 PWD——
                             #   opencode run 按 PWD 取目录，2026-10-20；PTY 那边 spawn_tracked 把 PWD 设成工作目录；
                             #   子进程 PATH 走 child_path：Windows 补注册表里新出现的目录、macOS / Linux 补候选目录里新出现的，
                             #   都追加在末尾，Mesa 开着时装的 Git / Node / Quarto / Python 不用重启就认得）+
                             # pty_command（Windows .cmd/.bat shim 深化：npm 系 CLI 解析出 JS 入口改 node 直启，
                             #   npm.cmd 走固定布局 special case；指向原生 exe 的 shim（npm 装的 Claude Code / OpenCode）
                             #   exe_from_cmd_shim 直启、无扩展名 node 脚本（CodeBuddy）认 shebang 后 node 直启——
                             #   Agent 参数不得过 cmd（2026-10-20，environment.md）；Cursor CLI 的 Windows 启动器 cursor-agent.cmd
                             #   （转手 PowerShell 脚本挑最新版本目录）由 cursor_entry_from_launcher 照同一挑法直启自带 node.exe + index.js；
                             #   解析失败才回落 cmd /c call；updater 与终端拉起共用）+
                             # BackgroundCommand::spawn_tied_to_app（Windows：挂进 app_lifetime_job「句柄关即全杀」任务组，
                             #   聊天层 Codex app-server 用，Mesa 崩溃不留孤儿）
  models.rs                  # fetch_models 拉目录（候选链 model_list_candidates：gemini 先剥版本段再拼 /v1beta/models，
                             #   strip_trailing_version_segment / ends_with_version_segment 版本段判据单一出处）+ 目录缓存 + 共享 DTO
  image_gen.rs               # 出图模型：model_kind 分类（与 src/model-kinds.ts 镜像）+ non_chat_launch_error（启动闸，
                             #   agents::validate_launch_compatibility 调）+ 按模型选接口出图（Gemini 原生→退对话接口 / 其余
                             #   OpenAI 出图接口）+ 改图 --image（Seedream 出图接口带 image / 其余 /images/edits 手拼 multipart，
                             #   不认再退带 image；Gemini inlineData）+ 出图选项 --quality/--resolution/--transparent 按家族翻译
                             #   （openai_options / gemini_body；网关 4xx 拒收去掉选项重出一次；Seedream 恒关水印）+ 出完按实图核对
                             #   画幅/分辨率/透明底记 note（check_images，透明像素经 png crate 数）+ Gemini 多张手写 join_all 并发 + 设置页命令（image_gen_candidates/status/test）+ helper 入口 helper_image_cli；
                             #   红线：密钥只在本进程用、下载图片地址不带鉴权头、Target 不派生 Debug；helper_exe 试跑
                             #   `image --probe` 通过才把路径作 MESA_IMAGE_TOOL 注入 PTY（pty.rs spawn_tracked；Codex app-server 经 pty_agent_env 同样拿到）；
                             #   find_bundled_helper 是随包 helper 的唯一查找口（同目录 → deps/ → 上一层），hooks 的原生 hook 也走它
                             #   resolve_target 顺序 --model > 本对话选的（image_gen_chat）> 连接页默认；--list 首行写本对话选的
  image_gen_chat.rs          # 聊天出图模式（2026-11-24）：对话里选的出图模型 <配置根>/image-gen-chats.json（按标签 id，带会话 id 供侧栏重开找回，
                             #   上限 300、config_lock 读改写、原子替换）+ 出图调用记录 image-gen-calls.jsonl（start/done/failed，不记描述与密钥，
                             #   无标签不记，超 512 KB 滚 .1）；MESA_IMAGE_TAB 由 pty.rs 从 link_claim_id 注入 PTY 与 Codex app-server；
                             #   别的标签接回活进程时记 redirects（启动标签 → 持有标签，pty_adopt_tab 调 redirect_tab），读选择 / 查调用都跟着转；
                             #   命令 image_gen_chat_sync / image_gen_chat_set / image_gen_chat_calls
  svg_render.rs              # 科研做图（2026-11-05，docs/archive/design/design-research-figures.md §4.3.1）：mesa_helper svg-render 把图纸 SVG 转 PNG（resvg，--dpi 按 mm/in/pt
                             #   物理尺寸换算、写 pHYs；--width-px 出冷读缩略图）与 PDF（svg2pdf，文字嵌子集字体可选中、不转曲，页面即物理尺寸）；
                             #   字体 = --font-dir + 系统字体，去掉 macOS LastResort（否则整行被换成问号方框、缺字也查不出），中文缺字优先回落
                             #   CJK_FALLBACK 列表；诊断 note: font-fallback（font-family 列的族一个都没装）/ missing-glyph（排版结果字形号 0）；
                             #   退出码 0 / 2 参数错 / 3 读取解析渲染写入失败。不联网、不读密钥；TOOL_ENV=MESA_FIGURE_TOOL 与出图同一个 helper
                             #   路径，pty.rs spawn_tracked 与 pty_agent_env 注入
  ts_bindings.rs             # 前后端共享 DTO ts-rs 生成与只读防漂移单测：MESA_WRITE_TS=1 刷新 src/generated/dto.gen.ts，常规 cargo test 只读校验一致性
  lib.rs                     # 模块与 Tauri command 注册；退出收尾 shutdown_for_exit 由 ExitRequested 与更新前的 prepare_app_exit 共用（只做一次）
  main.rs                    # 可执行入口：带 --mesa-core 时跑独立后台核心（background_core::run），否则启动应用；release 下 windows_subsystem 不弹控制台
```
