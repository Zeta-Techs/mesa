# 多栏协作桌设计（真多输入框 + Agent 自主跨栏指挥）

> 日期：2026-12-09 · 状态：用户拍板执行（取代单框「拉入只读成员」）  
> 适用范围：Mesa 运行页多栏并排协作（2～4 栏独立完整对话 + 跨栏异步/同步指挥与回传闭环）。

## 1. 核心形态：真多栏完整对话 + 跨栏指挥与回传

- **画面形态**：在现有运行页分屏基础上扩为 **2～4 栏并排**（支持多栏任意列缝零重绘拖拽、双击栏头专注放大 + 44px 状态竖条与关窗重启自动复桌）。每一栏都是完整独立的 `TerminalView + ChatSurface` 真会话——各自拥有完整输入框、模型菜单、权限档、分支工作树、审批卡、终端与全部工具能力，十家 CLI（含官方登录 Antigravity CLI、Claude Code、Codex）一律原生满血可用。
- **跨栏指挥（替代人肉复制粘贴）**：Mesa 在本机启动仅监听 `127.0.0.1` 的鉴权协作代理（`desk_broker.rs`，随机令牌 + `0600` 本地发现文件 `<config_root>/desk-broker.json`，退出时清除），并通过随包工具 `mesa_helper desk`（注入 `MESA_DESK_TOOL` 与 `MESA_DESK_TAB` 到十家 CLI；Windows 简报同时给出 PowerShell 与 Git Bash 写法）打通栏间收发：
  - `mesa_helper desk list`：查看同桌全部栏位（昵称、是否具指挥权、Agent/模型、只读强制等级 `hard/soft/writable`、独立分支/共享目录与共用同伴、当前空闲/运行中/等你批准状态）。
  - `mesa_helper desk read <昵称> [--diff] [--file <路径>]`：只读查看对方最新回复与 Git 改动摘要；加 `--diff` 时直接复用 `peek.rs` 的智能限流片段逻辑（自动跳过 `.ccode/` 与 >150 行的生成大文件、总行数封顶 120/300 行、全量脱敏，支持 `--file` 查看单个文件或未暂存新文件），不打断对方。
  - `mesa_helper desk send <昵称> "<消息>" [--scope <允许路径>] [--verify "<验收命令>"] [--batch <批次名>] [--wait | --no-wait] [--timeout 600]`：默认**异步投递 + 完工自动核验回信**（立即返回不阻塞指挥栏，支持同轮并行向多位同伴派活并按 `--batch` 或 1.5s 邻近完工合并回信）；每张派活单走统一派活单内核 `agent_dispatch.rs` 建档记入 `runs` 账本（`task_kind = "agent_dispatch"`）并以 `0600` 落盘 `<config_root>/desk-deliveries.json`（退出保留、重启出合并恢复条由人点重派或忽略），对方在**真实可见的对话框里**跑完这一轮后，Mesa 自动基于派发基线计算增量改动（显式 `-c core.quotepath=false` 保持中文文件名原样）、核查 `--scope` 越界与软只读越权写盘、在目标工作树以 60s 限时进程树运行 `--verify` 命令，将 `passed / failed / unverifiable` 机械结论置顶在回信首行连同本轮真实回复送回指挥栏；显式 `--wait` 同步等待超时后亦自动转为完工异步回信不丢结果。
  - `mesa_helper desk ask "<问题>" [--to <指挥昵称>] [--no-wait]` 与 `desk answer [<单号或昵称>] "<答复>"`：子栏施工中途遇到需求歧义或阻塞时，无需结束整轮或盲猜，可在当前回合内上报提问（每任务封顶 3 次防死循环）；顶条亮出提问直跳胶囊、指挥栏栏头支持用户一键直接拍板回复或转交指挥栏作答，答复后立即唤醒子栏继续干活。
- **两种使用方式兼得**：
  1. **自主指挥闭环**：在主指挥栏（如左栏 Agy，即便处于原生 `discuss` 硬只读模式也专放行单条干净的 `mesa_helper desk|peek|tell` 协调命令；开桌编队里只读槽位落到 `agy` 时默认勾选独立工作树做物理兜底）说一句「先跟中栏 Claude 商量方案，定完派右栏 Codex 在分支里改完跑测试，失败让它修到绿再报给我」，指挥栏自行调用 `mesa_helper desk send --scope ... --verify ...` 推进全流程，用户在屏幕上看清每一栏实时进展；内置代码攻关 4 栏、**科研写稿与盲核 3 栏**（跨厂商异构盲审 `bib-check` / `stats-check` + 独立分支 `quarto render` 编译复现）、辩论+施工 3 栏与文稿共创 3 栏；
  2. **随时人工接管、一键传话与收桌纪要**：随时在任意栏输入框直接打字，或点每栏顶头「转给同伴」按钮把最新回复一键送入/预填进另一栏；发生过跨栏互动后点退出（或顶条 **⋯ → 生成本桌决策纪要…**）自动汇总生成可编辑的决策与核验纪要，**仅在用户点击保存时**才脱敏写入 `.ccode/local/desk-notes/`（免脏 Git）。

## 2. 机械护栏（统一沉入 `agent_dispatch.rs` + `desk_broker.rs` 硬执行）

1. **指挥权可自由切换 + 十家 CLI 只读能力表**：默认第 1 栏为主指挥（`canCommand = true`）；顶部协作条与每栏顶头可一键点选谁有指挥权，或切「全员互发」。无权限栏调用 `send` 直接拒收；改名自动查重防同名遮蔽。十家 CLI 按 `(agent_id, permission_tier, native_mode)` 机械区分硬只读（原生聊天层 ACP/协议拦截或进程级只读沙箱）、软只读（终端 TUI 无沙箱提示词只读，完工若改动工作区直接标机械核验未通过）与可写。
2. **派活审批两档可控**：
   - **默认「派活先点放行」**：目标栏顶部立刻亮出「来自 [某栏] 的跨栏指令」横幅，展示原文、允许修改范围与完工验收命令，提供 **放行执行 / 改一句再发 / 拒绝**；拒收时回退轮次计数并回信通知发起方。
   - **「自动指挥」档**：本桌授权范围内自动直达目标栏（遇到高风险工具审批照常在目标栏弹审批卡并在顶条亮出直跳胶囊给你拍板）。
3. **轮次硬上限 + 额度预检与花费护栏 + 一键总暂停 + 离桌清理**：默认单桌协作上限 **20 次**（点顶条往来记录胶囊可一键切 **20 次 / 50 次 / 不限**），同时支持单桌按量 API 花费护栏（**不限 / \$2 / \$5 / \$10**，实时读取缓存会话花费）并在派活前预检目标栏是否已命中 100% 套餐限额或鉴权受阻防空跑撞墙；点 **总暂停** 立即拒收新指令并唤醒全部在途等待；目标栏离桌、切换对话或重新开桌时自动清理孤儿指令、关闭对应 `runs` 账本并通知发起方。
4. **防文件冲突**：一键开桌时，顾问栏默认走「先出方案 / 只读」权限，动手栏可直接在 Git 仓库中新建/绑定独立分支工作树（分支名含栏序号与随机后缀防中文撞名，复用 `coding_create_worktree` / `coding_merge_into_base` / `coding_remove_worktree`），清理前实时校验未提交改动与未合入提交，绝不静默强删。
5. **含密钥硬拒收、脱敏与零脏盘**：派活正文或 `--verify` 命令一旦检出疑似 API 密钥或访问令牌即刻 HTTP 400 硬拒收（对齐 `delegation.rs` 合规红线）；所有回传摘要与改动片段出站前均经 `sessions::redact_sensitive_text` 脱敏；发现文件 `0600` 仅本机回环可用且退出即清；绝不修改任何 CLI 原始会话文件。
6. **与后台项目群委派的明确边界**：2026-12-01「委派回执不叫醒后台 AI」约束的是无人值守项目群 `delegation`（防无头后台死循环烧钱）；多栏协作桌由用户亲手开桌、全程并排可见且受先放行、20 次上限与总暂停保护，完工回信置顶机械核验结果唤醒可见指挥栏属预期交互设计。

## 3. 代码落点（严守红线 7，不撑大 `TerminalPage.tsx`）

- 后端：`src-tauri/src/agent_dispatch.rs`（统一派活单公共内核：密钥拒收、十家只读能力表、Git 基线增量、`--scope`/`--verify` 机械核验与 `runs` 账本，供 `tell` / `delegation` 渐进复用）、`src-tauri/src/desk_broker.rs` + `desk_broker/{http,cli,support,tests}.rs`、`src-tauri/src/peek.rs`（`render_workspace_diff_preview` 限流片段复用）、`src-tauri/src/chat_channel/acp.rs`（`discuss` 档安全放行单条 `mesa_helper desk|peek|tell`）、`src-tauri/src/bin/mesa_helper.rs`（`desk` 子命令）、`src-tauri/src/pty.rs`（注入 `MESA_DESK_TOOL` / `MESA_DESK_TAB`）。
- 前端：`src/collab-desk.ts`（纯状态与首句协作简报构建）、`src/collab-desk-layout.ts`（多栏列宽、专注竖条、工作树与端口归属纯逻辑）、`src/components/CollabDeskBar.tsx`（36px 顶部控制条）、`src/components/CollabDeskPaneHead.tsx`（32px 栏头、局部计时与放行横幅）、`src/components/CollabDeskLauncher.tsx`（一键开桌弹层与攻关编队）、`src/components/GitWorktreeMergeBar.tsx`（独立分支合回与安全清理条）、`src/components/useCollabDesk.tsx`（房间同步、事件投递、零重绘拖缝与回合收尾回传）、`src/components/useCollabDeskWatchdog.ts`（单次截止时间卡死监测与换模型原地重跑）；`TerminalPage.tsx` 仅做多栏渲染与最小接线。
