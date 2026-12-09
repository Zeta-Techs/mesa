# 多栏协作桌设计（真多输入框 + Agent 自主跨栏指挥）

> 日期：2026-12-09 · 状态：用户拍板执行（取代单框「拉入只读成员」）  
> 适用范围：Mesa 运行页多栏并排协作（2～3 栏独立完整对话 + 跨栏同步指挥与回传闭环）。

## 1. 核心形态：真多栏完整对话 + 跨栏同步指挥

- **画面形态**：在现有运行页分屏基础上扩为 **2～4 栏并排（默认 2～3 栏）**。每一栏都是完整独立的 `TerminalView + ChatSurface` 真会话——各自拥有完整输入框、模型菜单、权限档、分支工作树、审批卡、终端与全部工具能力，十家 CLI（含官方登录 Antigravity CLI、Claude Code、Codex）一律原生满血可用。
- **跨栏指挥（替代人肉复制粘贴）**：Mesa 在本机启动仅监听 `127.0.0.1` 的鉴权协作代理（`desk_broker.rs`，随机令牌 + `0600` 本地发现文件 `<config_root>/desk-broker.json`，退出时清除），并通过随包工具 `mesa_helper desk`（注入 `MESA_DESK_TOOL` 与 `MESA_DESK_TAB` 到十家 CLI）打通栏间同步收发：
  - `mesa_helper desk list`：查看同桌全部栏位（昵称、是否具指挥权、Agent/模型、工作目录/分支、当前空闲/运行中/等你批准状态）。
  - `mesa_helper desk read <昵称>`：只读查看对方最新回复与 Git 改动摘要（脱敏、有界），不打断对方。
  - `mesa_helper desk send <昵称> "<消息>" [--wait | --no-wait] [--timeout 600]`：默认同步等待对方在**真实可见的对话框里**跑完这一轮，然后把对方的真实最终回复 + 工作区改动摘要（`GIT_OPTIONAL_LOCKS=0`、全量脱敏）直接回传给发起方继续推理或纠偏！
- **两种使用方式兼得**：
  1. **自主指挥闭环**：在主指挥栏（如左栏 Agy）说一句「先跟中栏 Claude 商量方案，定完派右栏 Codex 在分支里改完跑测试，失败让它修到绿再报给我」，指挥栏自行调用 `mesa_helper desk send` 推进全流程，用户在屏幕上看清每一栏实时进展；
  2. **随时人工接管与一键传话**：随时在任意栏输入框直接打字，或点每栏顶头「转给同伴」按钮把最新回复一键送入/预填进另一栏。

## 2. 机械护栏（全部在 Rust `desk_broker.rs` 硬执行）

1. **指挥权可自由切换**：默认第 1 栏为主指挥（`canCommand = true`）；顶部协作条与每栏顶头可一键点选谁有指挥权，或切「全员互发」。无权限栏调用 `send` 直接拒收。
2. **派活审批两档可控**：
   - **默认「派活先点放行」**：目标栏顶部立刻亮出「来自 [某栏] 的跨栏指令」横幅，显示原文并提供 **放行执行 / 改一句再发 / 拒绝**；发起方 `--wait` 干净挂起直到你拍板。
   - **「自动指挥」档**：本桌授权范围内自动直达目标栏（遇到高风险工具审批照常在目标栏弹审批卡给你拍板）。
3. **轮次硬上限 + 一键总暂停**：默认单轮协作上限 **6 轮**（顶条实时显示 `已用 N/6 轮`，可随时点 **+6 轮** 扩容），达上限自动拦截并要求发起方向你汇报；点 **总暂停** 立即拒收新指令并唤醒全部在途等待。
4. **防文件冲突**：一键开桌时，顾问栏默认走「先出方案 / 只读」权限，动手栏可直接在 Git 仓库中新建/绑定独立分支工作树（复用 `coding_create_worktree`），物理隔离不互踩。
5. **脱敏与零脏盘**：所有跨栏消息、回传摘要与改动列表出站前均经 `sessions::redact_sensitive_text` 脱敏；发现文件 `0600` 仅本机回环可用且退出即清；绝不修改任何 CLI 原始会话文件。

## 3. 代码落点（严守红线 7，不撑大 `TerminalPage.tsx`）

- 后端：`src-tauri/src/desk_broker.rs` + `src-tauri/src/desk_broker/tests.rs`、`src-tauri/src/bin/mesa_helper.rs`（`desk` 子命令）、`src-tauri/src/pty.rs`（注入 `MESA_DESK_TOOL` / `MESA_DESK_TAB`）。
- 前端：`src/collab-desk.ts`（纯状态与首句协作简报构建）、`src/components/CollabDeskBar.tsx`（36px 顶部控制条）、`src/components/CollabDeskPaneHead.tsx`（32px 栏头与放行横幅）、`src/components/CollabDeskLauncher.tsx`（一键开桌弹层）、`src/components/useCollabDesk.tsx`（房间同步、事件投递与回合收尾回传）；`TerminalPage.tsx` 仅做多栏渲染与最小接线。
