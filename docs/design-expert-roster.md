# Mesa 设计稿：项目专家名册与多路派活——项目助手排兵布阵，Mesa 记账

> 状态：**待拍板**（2026-11-27 起草，拍板清单见 §13）。
> 起因：用户想把 Mesa 往「一个项目总管（项目助手）统筹项目 + 调度几位专职专家协作」推进，提了两条直觉：每位专家一份 `.md`；所有进度归项目助手管。
> 前置（改到对应处先读）：`docs/design-assistant-intake.md`（派活单 v2、不挑模型）、`docs/design-project-coordination.md`（看一眼、传话、并行三层）、
> `docs/design-assistant-dispatch-desk.md`（调度台、动作分级）、`docs/design-autonomy-roadmap.md`（授权范围、第 6 期常驻后端）、
> `docs/conventions/agent-binding.md`（解析塔、槽位白名单）、`docs/conventions/review-freeze.md`（采纳三向判定）。

## 0. 一句话

项目里请几位**专家**：每位一份 `.ccode/experts/<id>.md`，写岗位、技能、负责的目录、红线；用哪条连接、哪个模型由你在 Agent 分工里给它绑定，不写进文件。
你跟项目助手说一件大事，它看过项目后起草一张**多路派活单**（几路、每路交给哪位专家、谁等谁），你点一次「批准开跑」，各路在各自的隔离副本里后台跑。
进度由 Mesa 在 app.db 里**机械记账**，项目助手只读这本账给你讲局势；一批跑完，Mesa 算出一张**批次汇报卡**（谁能验收、谁和谁改了同一个文件、谁越出了负责的目录、核验几条没过），
要不要请只读专家先看一遍、要不要开汇总那一路，都是你点。

## 1. 参考与取舍（调研结论，不再重复调研）

| 参考 | 取 | 不取 |
|---|---|---|
| Grok Bot（参谋长 + 专职 Bot） | 一个总管只派活不干活；结果分档回来 | 云端 VM、总管自己决定开工 |
| OpenClaw + Agency Agents（岗位人设 `.md`） | 岗位写成可读可改的文件 | 文件里绑模型和账号 |
| Paperclip（公司组织架构 + 预算闸门） | — | 层级汇报、心跳；社区反馈管理过重 |
| Gas Town（市长 / 监工 / 临时工 + Git 账本） | 账本由程序记，不靠 AI 记忆 | 多角色层级与复杂度 |
| Orca / T3 Code / Paseo（本地多 CLI 控制台） | worktree 隔离、跨家评审 | 协调 AI 自己拆、自己合 |
| Superlogical（Rex） | OSC 7501 程序状态（Mesa 已在 2026-10-22 落地 `program_status.rs`） | 它不是编排总管，不照它做调度 |

三个已知的坑：总管对话越聊越忘约束（→ 账本归程序）；层级越深人越累（→ 只有两层：一个只读项目助手 + 一层平级专家）；
撞文件与撞额度（→ 汇报卡标撞文件、批准前按连接数并发）。

## 2. 现状（2026-11-27 核对代码，改代码前以代码为准）

1. **批次账本不在 Rust**：「拆成几个目标同时做」批准后的回报存在前端 localStorage（`src/split-batch.ts`，每项目 3 批、7 天过期），项目助手（`assistant_state.rs`）、手机工作台、独立后台都看不到。
2. **两条开工链**：项目助手的单张派活单派新目标时走无头（`assistant-dispatch.ts` → `prepareGoalRun` → `task_run_headless`，不能无头的退回终端）；
   拆分方案批准后走交互终端（`SplitPlanDialog.tsx` → `openTerminalInTurn`），各路都用项目默认那一条连接。
   留话（`mail_send`）靠终端页的 `sendMessage` 送达，**无头运行中途收不到留话**。
3. **项目助手**：Rust 单一真源 `assistant_state.rs` + 本地 stdio MCP `assistant_mcp.rs`（8 个只读工具、4 个提议工具；提议只写本轮 0600 `proposals.json`，人点卡片才执行）。
   提议工具只在第一档（Claude Code / Codex 挂 MCP）可用，其余家走文本块兜底（`:::派活`）。`propose_work_order` 对编程项目拒绝派新目标。
4. **无头能力**（`runs.rs goal_headless_block_reason` + `agent_specs.rs headless_write_cap`）：可写目标 Qwen 不能无头；Claude Code / Grok / agy 无头会批准全部操作；
   只讨论的目标无头只有 Claude Code / Codex。无头总时限 90 分钟。目标无头运行仍是全权限（自治路线图「授权范围」未覆盖目标）。
5. **只读**：进程级只读有保证的四家 `INSPECT_AGENTS`（`consult.rs`）= Claude Code / Codex / Kimi / Grok，`ai::ai_inspect_readonly` 可指定任意目录只读查看。
6. **绑定**：`projects.task_bindings`（槽位 → 连接 / 模型 / 思考档 / 权限档），白名单 `reader / chat / discuss / assistant` + `step:` 前缀（`projects.rs valid_agent_binding_slot`）；
   删连接时引用它的任意槽位一并清掉（`projects.rs` 级联清理）；前端解析 `project-agents.ts`（`taskBindingLaunch` / `resolveStepLaunch` / `goalBoundLaunch`）。
7. **改动与采纳**：`peek.rs changed_files_of` 给一段工作改了哪些文件（Git 副本按 numstat，非 Git 副本按评审同口径现算、不给行数，`.ccode/` 不计）；
   采纳 `task_adopt_outputs` 走 review-freeze 三向判定——项目里那个文件在开工后被改过，写回就拦。
8. **状态**：卡在哪的判断只有一个出处 `run-blocker.ts`；连接出问题（额度、限流、钥匙）的识别 `conn-issue.ts` 只读终端屏幕；
   原生聊天模式全十家仍是测试版、默认关；OSC 7501 在 Windows 被 ConPTY 吞掉。
9. **独立后台**（`background_core.rs`，2026-11-13）只跑人批准的定时任务；完整常驻后端是自治路线图第 6 期，需先出 §10 决策草案改 architecture §11.5「daemon 化」否决。

## 3. 硬约束（本稿不得违背）

1. **AI 不挑模型**：项目助手只在你提了需求时、只在草稿里点名「由哪位专家做」（`design-assistant-intake.md` §9 第 1 条窄放开）；专家用哪条连接是你在 Agent 分工里绑的，
   等同「人写的选择」。卡片显示每路实际会用的连接与模型和它的来源（专属 / 项目默认 / 本单改过）。
2. **人批准一次才开**；不做 AI 自己拆、自己开、自己合；接棒也是人点（`design-assistant-intake.md` §3.7「不做自动链式调度」）。
3. **话与事实分开**：汇报卡全部由程序算，不自动调 AI（2026-11-08 否决「打开时让 AI 自动总结」）。
4. **项目助手永远不写文件**：起草专家、起草多路单都只出确认卡。
5. **编程项目不在本稿**（`design-assistant-intake.md` §9 第 7 条）：编程走工作树分支 + Lane + PR，后续单独设计；专家名册在编程项目里 v1 不出现。
6. **不加花费上限**（2026-11-10 用户否决分路花费上限），只做并发提醒。
7. 跨项目不直连；手机上「只在桌面」那一档动作仍只在桌面。

## 4. 名词

| 词 | 意思 | 落到 |
|---|---|---|
| 专家 | 项目里一个固定岗位：做什么、带哪些技能、负责哪些目录、守哪些红线 | `.ccode/experts/<id>.md` + 绑定槽 `expert:<id>` |
| 多路派活单 | 项目助手起草的一张单，几路同时做的事，每路是一张派活单 v2 加专家、运行方式、要等哪几路 | MCP 提议 `propose_work_batch` |
| 批次 | 批准后的一张多路单，Mesa 记账的单位 | app.db `work_batches` |
| 一路 | 批次里的一件事，等于一条目标（各自隔离副本、各自验收） | `work_batch_lanes` → `tasks` |
| 汇总那一路 | 要等前面几路写回项目后才开的一路 | `depends_on` 非空 |
| 批次汇报卡 | 一批收场时 Mesa 算出来的一张卡 | `work_batch_report` |

「专家」进说明书 §14.1；界面上不出现「lane」「batch」字样。

## 5. P0：批次账本下沉到 app.db

### 5.1 表

新模块 `src-tauri/src/work_batch.rs`，`ensure_schema` 由 `runs::ensure_schema` 末尾调（同 `goal_storage`）。

```sql
CREATE TABLE IF NOT EXISTS work_batches (
  id TEXT PRIMARY KEY,
  project_root TEXT NOT NULL,
  project_id TEXT,
  title TEXT NOT NULL,
  basis TEXT NOT NULL DEFAULT '',        -- 按什么拆（拆分是科研判断时必写）
  source TEXT NOT NULL,                  -- assistant | split（P0–P1 期间旧入口仍写）
  assistant_turn_at TEXT,                -- 来自项目助手哪一轮问答，回音挂回去
  created_at TEXT NOT NULL,
  reported_at TEXT,                      -- 收场汇报写过（只写一次）
  closed_at TEXT                         -- 你点「知道了」或各路都验收 / 归档后收起
);
CREATE TABLE IF NOT EXISTS work_batch_lanes (
  batch_id TEXT NOT NULL,
  lane_key TEXT NOT NULL,                -- 批次内短键 [a-z0-9-]{1,12}
  seq INTEGER NOT NULL,
  name TEXT NOT NULL,
  task_id TEXT NOT NULL,                 -- 一路 = 一条目标
  expert_id TEXT,                        -- 批准时点名的专家（快照）
  expert_rev TEXT,                       -- 批准时专家文件内容 SHA-256 前 12 位（研究记录可追）
  depends_on TEXT NOT NULL DEFAULT '[]', -- 同批 lane_key 数组
  run_mode TEXT NOT NULL DEFAULT 'headless', -- headless | terminal
  owns TEXT NOT NULL DEFAULT '[]',       -- 批准时这一路负责的路径式样
  launch_note TEXT NOT NULL DEFAULT '',  -- 开没开起来、为什么退回终端
  PRIMARY KEY (batch_id, lane_key)
);
CREATE INDEX IF NOT EXISTS idx_batch_lanes_task ON work_batch_lanes(task_id);
CREATE INDEX IF NOT EXISTS idx_batches_project ON work_batches(project_root, created_at);
```

只存「批准那一刻定下的事」，**状态一律现算**（不存一份会过时的状态列）。每项目保留最近 20 批，更早且已收起的删掉（只删批次行，目标不受影响）。

### 5.2 状态派生（纯函数 `derive_lane_state`，前后端同口径，Rust 为准）

一路的状态按「目标状态 + 最近一次 Run + 依赖」现算：

| 状态 | 条件 | 卡片上 |
|---|---|---|
| `waiting` | 目标 `pending`、有依赖、依赖里有没写回的且没有失败的 | 等第 a、b 路 |
| `ready` | 目标 `pending`、依赖全部 `completed`（已写回） | 可以开了 |
| `blocked` | 目标 `pending`、依赖里有 `failed` / `stopped` / 已归档 / 找不到 | 前面那路没做成 |
| `queued` / `running` | 同目标 | 排队中 / 在做 |
| `review` | `pending_review` | 待验收 |
| `adopted` | `completed` | 已写回 |
| `failed` / `stopped` | 同目标；最近 Run 带连接问题标记时加 `rateLimited` | 失败（撞额度，可重开） |
| `gone` | 目标被删或归档 | 目标不在了 |

批次状态：有路在 `queued/running` → `live`；开了的路都到 `review/adopted/failed/stopped/gone` → `settled`（与原 `split-batch.ts` 的「都收场」同口径）；
全部 `adopted/gone` → `done`；任一 `failed/stopped/blocked/rateLimited` → 加 `attention`。

### 5.3 命令与只读工具

全部 `async fn` + `spawn_blocking`：

- `work_batch_create(projectRoot, input)`：一个事务里建各路目标（复用 runs 建目标的同一函数，钉住连接与模型，§7.4）与批次行，返回各路 `taskId`。P0 先给旧拆分入口用（`source=split`，不建目标、只登记已建好的）。
- `work_batch_lane_note(batchId, laneKey, note)`：记开工结果。
- `work_batch_list(projectRoot, includeClosed)`：带现算状态的批次列表。
- `work_batch_close(batchId)`。
- 项目助手 MCP 加只读工具 **`batch_status`**（可选 `batchId`，默认只给没收起的），与 `work_batch_list` 同一函数；`project_overview` 里加一行「在跑的批次」。
- 手机工作台概览与调度台「等你的事」读同一函数（`ready` / `blocked` / `attention` 的批次进「等你的事」）。

### 5.4 旧 localStorage

不迁移：`split-batch.ts` 文件头就写明「丢了不影响目标本身」，最多丢掉在跑批次的一次「都收场」提示。P0 上线后前端读到 `ccode.splitBatch.*` 键直接删，
`split-batch.ts` 与它的测试一并删除（`batchProgress` 的文案口径搬进 `src/work-batch.ts`）。

## 6. P1：专家名册

### 6.1 文件与格式

位置：项目根 `.ccode/experts/<id>.md`。**Mesa 只从项目根读**，不读隔离副本里的那份（各路改了副本里的专家文件也不生效）；
不写 `info/exclude`，跟着项目走（项目进 Git 就一起进）。P1 要核对采纳的保护路径覆盖 `.ccode/experts/`，没覆盖就补上。

```markdown
---
name: 数据与作图
summary: 数据清洗核对、统计检验与投稿级图表脚本
permission: auto
skills: [data-clean, data-eda, figure-forge, stats-check]
owns: [cleaning/, analysis/, figures/, eda-report.md]
---

## 职责
负责数据清洗规则、探索分析与投稿图的脚本和产物。

## 红线
- 原始数据只读，不原地修改。
- 数字由脚本算出，脚本留在交付物里；不编造数字、不生成冒充实验结果的图。

## 交差标准
交回脚本、产出图和清洗 / 分析报告，报告里每个数字能对到脚本输出。
```

### 6.2 字段与校验（Rust `experts.rs`，手写解析，与 `skills.rs parse_skill_md_text` 同做法，不引 YAML 依赖）

| 字段 | 规则 |
|---|---|
| id | 取文件名，`[a-z0-9-]{1,40}`；项目内唯一 |
| `name` | 必填，≤ 20 字，项目内不重名 |
| `summary` | 必填，≤ 60 字；进卡片和项目助手的名册 |
| `permission` | 只收 `discuss`（只读，界面叫「只读」）/ `ask` / `auto`，缺省 `auto`。**`full` 不许写进文件**：完全访问只能在绑定里选，且照旧过二次确认（防别人分享来的文件一导入就是完全访问） |
| `skills` | ≤ 8 个技能名；派出时只留技能库里有的，跳过的写进卡片 |
| `owns` | ≤ 12 条项目相对路径式样：`dir/` 前缀、具体文件、或带 `*` / `**` 的式样；绝对路径、`..`、`~` 一律拒（同 `sanitize_rel_path`） |
| 正文 | ≤ 2000 字；建议「职责 / 红线 / 交差标准」三节，不认识的小节原样保留 |
| 整个文件 | ≤ 8 KB；BOM、CRLF 容忍，写回统一 LF |
| 禁止的键 | `agent` / `model` / `profile` / `profileId` / `effort` / 任何 `key` / `token` / `secret` 类键：拒绝并说明「用哪家在 Agent 分工里绑，不写进文件」 |

读到坏文件不报整页错：那位专家标「文件有问题：原因」，其他照常。

### 6.3 内置起步角色（Rust 常量，`expert_builtin_list` 给前端）

内置的只是**起步模板**：你点「请进项目」才复制成 `.ccode/experts/<id>.md`，复制后就是项目自己的文件，可随便改（同内置任务「另存为我的版本」的思路）。

| id | 名字 | permission | skills | owns | 红线要点 |
|---|---|---|---|---|---|
| `data-figure` | 数据与作图 | auto | data-clean, data-eda, figure-forge, stats-check | `cleaning/` `analysis/` `figures/` `eda-report.md` | 原始数据只读；数字脚本算；不编造 |
| `lit-reader` | 文献检索与精读 | auto | lit-search, lit-notes, bib-check | `papers/` `notes/` `references.bib` | 未读完不写笔记；严禁编造文献；几路同时精读时引文库只由收尾一路写 |
| `writer` | 写作与润色 | auto | research-writing, review-writing | `manuscript/` | 引用只用 `references.bib` 已有键；无依据标 [待核实]；润色只改表达不改观点 |
| `reviewer` | 审稿人（只读） | discuss | stats-check, bib-check | （无） | 只读不改；每条意见给文件与位置；不判通过、不打分 |

### 6.4 绑定：槽位 `expert:<id>`

- **后端**：`valid_agent_binding_slot` 认 `expert:` 前缀 + 合法 id；权限档校验——文件写 `discuss` 的专家，槽位不能设成写文件的档（拒：「这位专家是只读的，要写文件请先改专家文件」）；
  可写专家槽位收 `ask / auto / full`。删连接的级联清理按「任意槽位」清，天然覆盖 `expert:`（P1 补一条测试钉住）；删专家（`expert_delete`）同一命令里清掉它的槽位。
- **前端**：`project-agents.ts` 加 `expertSlotKey(id)` 与 `resolveExpertLaunch(...)`（与 `resolveStepLaunch` 同构：命中绑定即用，留空的思考档 / 权限按项目默认预设补，没绑回落项目默认）。
- **解析塔**（写进 `agent-binding.md` 一处）：**单子上手改 > `expert:<id>` 槽 > `step:` 槽 > 项目默认**。v1 多路单的每一路都是新目标（§7.2），所以实际生效的是「手改 > 专家槽 > 项目默认」；
  `step:` 一层留给以后「交给第 N 步并点名专家」。
- **钉住**：批准那一刻解析出的连接与模型写进目标（`tasks.profile_id` / `model`，同 `task_set_launch`），专家 id 与文件哈希写进批次行。之后改专家绑定不影响已开的目标，研究记录能说清谁用什么做的。
- **只读专家能绑哪家**：用来审阅副本（§8.6）只能是 `INSPECT_AGENTS` 四家；当一路「只讨论的目标」无头跑只能是 Claude Code / Codex（`goal_headless_block_reason`）。绑定弹层里其余家置灰并写原因。

### 6.5 专家进任务书

目标要求原文（`workOrderGoalText` 之后）加一节，由纯函数 `expertBriefSection(expert, owns)` 生成：

```text
## 你在这件事里的岗位：数据与作图
<专家正文：职责 / 红线 / 交差标准>
你负责的目录：cleaning/、analysis/、figures/、eda-report.md。别处要改的，在交付说明里写明改了什么、为什么。
```

- 叠用规则：技能 = 单子点名 ∪ 专家 ∪ 「按任务」带的，去重、只留技能库里有的；红线与「要停下来问的」只加不减，排在科研通则之后，不替代七类必问。
- `owns` 只是声明（§8.4）：文案写「负责」，不写「只准改」——除 Codex 外系统层挡不住 CLI 写到副本外（`design-autonomy-roadmap.md` §3.1）。

### 6.6 项目助手：名册工具与 `propose_expert`

- 只读工具 **`expert_roster`**：本项目专家（id、名字、summary、只读 / 可写、技能、owns、绑定一行「Codex · <模型>（专属）」或「跟随项目默认：…」、能不能当只读审阅）。
  能力清单（`assistant-capabilities.ts`）同步多一块「项目专家」。
- 提议工具 **`propose_expert`**（每轮最多 2 张，写进 `AssistantProposalsDto.experts`）：

```json
{
  "id": "可省，省了按名字生成",
  "replaces": "可省：要改的已有专家 id",
  "fromBuiltin": "可省：基于哪个内置角色",
  "name": "≤20 字", "summary": "≤60 字",
  "permission": "discuss | ask | auto",
  "skills": ["…"], "owns": ["…"],
  "body": "≤2000 字 Markdown"
}
```

  校验与文件解析同一套；不合格直接把原因回给项目助手让它改。前端 `ExpertProposalCard` 显示渲染后的文件（改已有专家时显示与现有文件的差异），
  你点「存进项目专家」才调 `expert_save`；存完提示「去 Agent 分工给它绑连接」。动作分级：`save_expert` = tap（同「记规矩」）。

### 6.7 从别的项目导入

Agent 分工「专家」组「＋」菜单：从内置请进 / 空白新建 / 让项目助手起草 / **从别的项目导入**（列已注册项目的专家，勾选后复制文件；绑定不跟着走，导进来跟随项目默认，卡片写明）。
同名时问「换个名字 / 覆盖」，覆盖走回收站留旧文件。

### 6.8 Agent 分工页

顶部聚光灯卡与名册不动。在「专属绑定」下面加一组 **专家**，沿用两列卡片（`SlotCard` 同款）：标题是专家名，右侧「只读 / 可写」标签，下面一行 summary 与绑定胶囊（点开即 `SlotBindingPopover`），
卡片 `⋯`：编辑文件（在右侧文件栏打开）、删除。只在科研与工作项目出现；没有专家时这一组只显示一行「＋ 请几位专家」。

## 7. P2：多路派活单

### 7.1 `propose_work_batch`

```json
{
  "title": "≤40 字",
  "basis": "按什么拆，≤400 字；拆分本身是科研判断时必写",
  "lanes": [
    {
      "key": "a",
      "expert": "data-figure",
      "runMode": "headless",
      "dependsOn": [],
      "owns": [],
      "order": { "title": "…", "task": "…", "inputs": ["…"], "deliver": "…", "done": "…",
                 "basedOn": "…", "skills": ["…"], "assumptions": "…", "mustAsk": "…" }
    }
  ]
}
```

`order` 就是派活单 v2 的新目标字段（不收 `target` / `step` / `schedule`）；`expert`、`owns` 可省（`owns` 省了取专家的）；`runMode` 缺省 `headless`。
写进 `AssistantProposalsDto.workBatch`，与 `work_order` / `rework_order` 本轮互斥。

### 7.2 校验（Rust `handle_propose_work_batch`，不合格把原因回给项目助手）

- 编程项目拒（同 `propose_work_order` 的口径）。
- 2–6 路（与原 `MAX_LANES` 一致）；超过 4 路接受，但卡片提醒评审要花的注意力。
- **每一路都是新目标**；交给某一步的活仍用单张派活单（步骤有自己的工作区和对话，几路同时塞进一个步骤工作区是「同工作区分片」的事，归模板 `fan_out`）。
- `key` 批次内唯一；`dependsOn` 只能指同批的 key、不能指自己、不成环；**依赖只一层**（被依赖的路自己不能再有依赖）；至少一路没有依赖。
- `expert` 必须在名册里，不在就回可用的 id 列表。
- 路径按 `sanitize_rel_path` 清洗；几路的 `owns` 有交叠时接受但返回一句提醒。
- 选择题：内容各异的才用多路单；能按数据机械切的（几篇文献、几个数据集）提示项目助手改用模板的分路（`fan_out`），提示词里写明。

### 7.3 卡片 `WorkBatchCard`

- **头**：标题、按什么拆、一句「N 路同时开、M 路等前面，用到 K 条连接」。
- **每路一行**：名字 · 专家胶囊 · 实际连接与模型（带来源：专属 / 项目默认 / 本单改过）· 运行方式（后台 / 终端）· 等第几路 · 负责的目录。
  点开一行就是现有 `WorkOrderCard` 的编辑态（复用，外面多一圈「专家 / 运行方式 / 负责的目录」三栏）。
- **拦下**（不改不让开）：解析不出连接；只读的一路无头但绑的不是 Claude Code / Codex；隔离输入超预算（`task_input_estimate`）。
- **提醒**：几路负责的目录交叠；超过 4 路；同一条连接同时跑的路数（含这个连接上已经在跑的 Run，跨项目一起数）≥ 3——「同一条连接同时 N 路，容易撞额度（中转网关多为 5 小时额度），可以给某几路换专家或连接，或先勾掉」；某路没写怎样算做完。
- **按钮**：批准开跑（主按钮）/ 让它改（把你的意见连同这张草稿一起发给项目助手，整张重写）/ 不做了。每路前有勾选，勾掉的不开。
- **动作分级**：`approve_batch` = desktop（整批要看清每路连接，手机上只显示摘要「请在电脑上批准」）。

### 7.4 批准后（`assistant-batch.ts approveWorkBatch`）

1. 每路按 §6.4 解析出连接与模型（纯函数 `resolveLaneLaunch`）；目标要求 = `workOrderGoalText(order)` + `expertBriefSection`。
2. `work_batch_create`：一个事务建各路目标（钉住连接与模型、技能、输入输出路径）和批次行。
3. 没有依赖的路逐个开：`prepareGoalRun` → `runMode=headless` 且这家能无头 → `task_run_headless`；否则开终端，并把原因记进 `launch_note`（如「Qwen 不能无头写文件，改在终端里跑」）。
4. 有依赖的路只建目标、不开（`waiting`）。
5. 这一轮项目助手问答记 `dispatched`（`DispatchRecordDto` 加 `batchId`），回音按批次走（§8.1）。

### 7.5 运行方式要说清的

- **后台（默认）**：不会停在信任菜单、能交给以后的常驻后端、手机能看进度；代价是**中途留话送不到**，卡片和任务面板写明。
  可写的路无头跑时用的是这家无头的写法（Claude Code / Grok / agy「会批准全部操作」、Codex 只写副本），逐路把能力表的原因显示出来；
  绑定里的 `ask / auto` 只对终端那几路有意义，无头没人能批准。
- **终端**：要中途插话、传话的那一路标成终端，照旧能互相看一眼、留话（来回上限 `RELAY_CAP` 不变）。
- **撞额度**：无头 Run 收尾时，按 `conn-issue.ts` 同一套固定上下文规则认退出输出里的额度 / 限流错误（Rust 侧镜像一份纯函数，进 code-structure 双端镜像），
  记事件 `run.conn_issue`，这一路标「撞额度，可重开」，不静默。
- **不做排队**：同一连接超阈值只提醒，不自动把后几路排到前一路结束再开（那是 Mesa 替你定开工时机，留待拍板 §13 第 8 条）。

### 7.6 「拆成几个目标同时做」收口

- 工作台那一行改成：写一句要做什么 → 打开项目助手，输入框预填「把这件事拆成几路同时做：……」并直接发出，由项目助手看项目、问清楚、出多路单。
- 删除：`split_plan.rs`（四个命令）、`split-plan.ts`、`split-draft.ts` 里只服务拆分的部分（`projectDefaultProfile` 搬到 `project-agents.ts`）、`SplitPlanDialog.tsx`、`suggest_actions` 的 `split` 一档。
  老项目里的 `.ccode/split-plans/` 留底文件不动、不迁移。
- **第二档不做文本兜底**：项目助手用的不是 Claude Code / Codex 时，那一行写「拆成几路要项目助手用 Claude Code 或 Codex 的连接」并带去 Agent 分工；单张派活单照旧能用。

## 8. P3：批次汇报卡、接棒与只读专家审阅

### 8.1 什么时候出

派活回音的同一套监看（`assistant-echo-watch.ts` / 后端 `assistant_echo`）加批次：批次第一次到 `settled`，或任一路到 `failed / stopped / rateLimited / blocked`，
写一条回音（程序写的文字，`echo_of = batch:<id>`）进项目助手、进调度台，并按已有里程碑通知推到手机 / 飞书。不调 AI、不花钱。

### 8.2 卡片内容（`work_batch_report(batchId)` 现算）

| 每路 | 来源 |
|---|---|
| 状态 | §5.2 |
| 改了哪些文件（数量、前 30 个） | `changed_files_of`；已写回的取 `tasks.adopted_paths` |
| 和哪几路改了同一个文件（红） | §8.3 |
| 越出负责目录的文件（黄） | §8.4 |
| 核验三档计数 | 副本 `.ccode/checks/*.jsonl`（`research_record`，同 `peek runs`） |
| 写回会被拦的文件 | 采纳三向判定的只读预演（§8.3） |
| 只读专家看过几处 | §8.6 的事件 |

卡底固定一句：「只查同一个文件；不同文件之间的逻辑冲突查不出来，靠汇总那一路和核验。」

### 8.3 撞文件判定

1. 每路取改动集合 `C_i`（修改 ∪ 新增，去掉 `.ccode/`），路径一律用 `paths::path_key` 归一（大小写不敏感的文件系统、Windows 分隔符）。
2. 建 `path_key → 改它的路` 的表，两路以上的标红：「第 a、b 路都改了 `analysis/clean.py`」。
3. **有依赖关系的两路不算撞**（汇总那一路本来就要接着改前面的产物），显示成灰色「接着改」。
4. **写回预演**：从 `task_review.rs check_adoption` 抽出只读预演函数（不加采纳锁、不写文件），对每路改过的文件比「项目现读 vs 这一路开工基线」，
   不一致的列成「项目里这个文件在这一路开工后变了，写回会被拦」——通常就是另一路先写回了同一个文件。真正的兜底仍是采纳时的三向判定。

### 8.4 越界判定

- 这一路的负责范围 = 批准时的 `owns` ∪ 它交付物里写到的路径（`artifactPaths(order.deliver)`）。`owns` 为空不查。
- 式样匹配：`dir/` 按前缀；含 `*` 的按段匹配（`*` 不跨 `/`，`**` 跨段）；否则全等。比较前同样 `path_key`。
- 改动里不在范围内的标黄：「第 b 路改了负责范围外的 `figures/fig1.pdf`」。只提示，不拦写回。

### 8.5 接棒与前置失败

汇总那一路的依赖逐个看：已写回 = 齐；待验收 / 在做 = 还在等；失败 / 停了 / 归档 / 找不到 = 缺。

| 情况 | 卡片给的按钮（都要你点） |
|---|---|
| 都齐了 | **开汇总这一路**：`prepareGoalRun`（整仓复制，拿到的是写回后的项目根），任务书末尾加「前面几路已写回项目：<名字>：<写回的路径>」 |
| 有缺、其余齐了 | **只用已写回的 N 路开汇总**（任务书加「第 x 路没做成，这次不含它的结果；任务书里提到它的部分跳过，并在交付说明里写明」）/ **重开第 x 路**（同一条目标再开一次，复用 `resumeDispatchedGoal`）/ **继续等** |
| 还有在等的 | 只显示「等你验收第 x 路」，带去验收 |

「开汇总」「重开」动作分级 = tap（同派出派活单，手机上经桌面桥，桌面开着才行）。

### 8.6 只读专家审阅还没写回的副本

- **入口**：汇报卡上待验收那一路的「请专家看一遍 ▾」，以及目标验收弹层同一个按钮。只列 `permission: discuss` 且绑定落在 `INSPECT_AGENTS` 四家的专家，其余置灰写原因。
- **调用链**：前端 `invoke("expert_review_goal", { projectRoot, taskId, expertId })` → Rust（`async` + `spawn_blocking`）：取目标与最近 Run，副本必须还在 → 按 §6.4 解析绑定 → 校验四家 →
  提示词 = 专家正文 + 这一路的「怎样算做完」 + 改动文件清单 + 「只列值得人看的地方（文件、位置、为什么），不判通过、不打分，一处一行」→
  `ai::ai_inspect_readonly(project_root = 这一路的隔离副本, extra_dirs = [])` → 按行解析成条目（解析不出就整段作一条）→
  记在这一路 Run 上的事件 `expert.review`（专家 id、文件哈希、Agent、模型、条目、花费，出 Rust 前脱敏）→ 返回给卡片。
- **不写进副本**：副本已经冻结待评审，Mesa 不往里加文件；结论只作「待你判断」显示，不进核验通过、不替你采纳。花费按只读查看现有口径记内部活动。

## 9. P4：并入自治路线图第 6 期（本稿只列依赖，不另开支线）

- 独立后台接管批次里的无头各路（合上电脑也能跑完、收尾、出汇报卡）：要先按第 6 期出 §10 决策草案改 architecture §11.5。
- 手机上「批准开跑」「开汇总」不依赖桌面桥：同上，后台接管派活校验之后再拍板动作分级。
- 原生聊天模式的精确状态作为 `run-blocker.ts` 的一个输入（不另起卡住检测）；Windows 下程序状态旁路的替代来源。

## 10. 不做

- AI 不经批准自己拆、自己开、自己合；AI 自动给某路换模型。
- 层级（总监 → 专员）；专家之间互相派活。项目助手仍是唯一起草人，总助手仍只路由与汇总。
- 自动调 AI 写批次汇报；让 AI 手写进度文件当真相。
- 全局专家库（先项目级，用顺了再议）；专家文件里写连接、模型、密钥、完全访问。
- 编程项目的多路与专家；同一连接自动排队；花费上限。
- 检测不同文件之间的逻辑冲突（查不准就不假装）。

## 11. 各期改动面与测试

| 期 | 后端 | 前端 | 测试 |
|---|---|---|---|
| P0 | 新 `work_batch.rs`（表、create / list / close / lane_note、`derive_lane_state`）；`runs.rs` 调 schema；`lib.rs` 注册；`assistant_state.rs` 概览加批次；`assistant_mcp.rs` 加 `batch_status`；`mobile_workbench.rs` 概览读批次 | 新 `work-batch.ts`（DTO、文案纯函数）；`SplitPlanDialog` / `SplitPlanRow` 改读写命令；删 `split-batch.ts` | cargo `work_batch::`（派生各状态、依赖缺 / 齐、过期清理、事务失败回滚）；`tests/work-batch.test.ts`；删 `split-batch.test.ts` |
| P1 | 新 `experts.rs`（解析 / 校验 / list / save / delete / import / builtin）；`projects.rs` 槽位白名单与权限档；`assistant_mcp.rs` 加 `expert_roster`、`propose_expert`；`AssistantProposalsDto.experts` | 新 `experts.ts`（`expertSlotKey`、`resolveExpertLaunch`、`expertBriefSection`）；`ExpertCards.tsx`（Agent 分工）、`ExpertProposalCard.tsx`；`project-assistant.ts` 类型与 `resolveTurnParts`；`assistant-ops.ts` 加 `save_expert`；单张派活单可点名专家 | cargo `experts::`（禁止键、`full` 拒、超长、坏文件不连累、CRLF）、`projects` 槽位与删连接级联、`assistant_mcp` 提议校验；`experts.test.ts`、`project-agents.test.ts` 补解析塔、`project-agents-ui.test.ts` 补专家组 |
| P2 | `assistant_mcp.rs` 加 `propose_work_batch`；`work_batch_create` 建目标；无头输出认连接问题（Rust 镜像 `conn-issue` 规则）；删 `split_plan.rs` | 新 `assistant-batch.ts`（`resolveLaneLaunch`、`batchIssues`、`approveWorkBatch`）、`WorkBatchCard.tsx`（复用 `WorkOrderCard`）；`assistant-ops.ts` 加 `approve_batch`；`SplitPlanRow` 改预填项目助手；删 `split-plan.ts`、`SplitPlanDialog.tsx` | cargo 提议校验（成环、两层依赖、未知专家、编程项目拒）、连接问题镜像样本；`assistant-batch.test.ts`（解析来源、拦下 / 提醒、同连接计数）、卡片 UI 测试 |
| P3 | `work_batch_report`（撞文件、越界、核验计数、写回预演）；从 `check_adoption` 抽只读预演；`expert_review_goal`；批次回音 | `WorkBatchReportCard.tsx`；验收弹层加「请专家看一遍」；`assistant-echo-watch.ts` 认批次 | cargo 撞文件与越界（大小写、Windows 分隔符、`**`、依赖豁免）、写回预演与真采纳结论一致、审阅不改副本字节；前端前置失败分支纯函数测试 |

P0、P1 互不依赖，但都改 `assistant_mcp.rs` / `assistant_state.rs`，不要两个会话同时改，按 P0 → P1 顺序做；P2 依赖两者；P3 依赖 P2。改 Tauri 命令签名与共用 DTO 的那几期按 AGENTS.md 跑三样全量基线。

## 12. 验收（每期在真实项目副本上用真 CLI 跑，按「动真实数据先干跑」）

- **P0**：旧入口批准三路 → 重启 Mesa Dev 后批次还在（原来会丢）；项目助手问「这批到哪了」用 `batch_status` 答对；手机工作台看得到。
- **P1**：内置「数据与作图」请进项目、在 Agent 分工绑 Codex 某模型；删掉那条连接后槽位被清、卡片写「跟随项目默认」；项目助手起草一位专家、你点存；
  从另一个项目导入；手写 `model:` 或 `permission: full` 的文件被拒并说明原因；单张派活单点名专家，任务书里有岗位一节、目标钉住了专家的连接。
- **P2**：「三批数据质控，再汇总成报告」→ 卡片 3 + 1 路，三路分别交给 Codex / Claude Code / Kimi 绑定的专家；批准后三路后台跑、汇总那路只建不开；
  某位专家绑 Qwen 时那一路自动改终端并写原因；同一连接 4 路时出提醒；编程项目被拒；项目助手用 Kimi 时那一行给出换连接的说明。
- **P3**：三路收场出汇报卡且没有记 AI 花费；故意让两路改同一文件 → 标红，先写回一路后另一路的写回预演与真采纳都拦；越出负责目录 → 标黄；
  让一路失败 → 出三个按钮，「只用已写回的两路开汇总」后任务书里写明缺哪路；只读审稿人（Claude Code）审一路副本 → 条目都是待你判断，副本文件哈希前后一致，Run 上有 `expert.review` 事件。
- 每期都列「未验」：Windows 真机、Grok / agy 当专家、手机端各按钮。

## 13. 拍板清单

| # | 事项 | 建议 |
|---|---|---|
| 1 | 名词用「专家」（不用「角色」「岗位」） | 采纳 |
| 2 | 专家文件放 `.ccode/experts/`，跟着项目走、只从项目根读 | 采纳 |
| 3 | 文件里不许写 `full`，完全访问只能在绑定里选并二次确认 | 采纳 |
| 4 | v1 多路单的每一路只能是新目标；交给某一步仍用单张派活单 | 采纳 |
| 5 | 依赖只一层（汇总那一路不能再被别的路等） | 采纳 |
| 6 | 多路派活只在项目助手用 Claude Code / Codex 时可用，第二档不做文本兜底 | 采纳；代价：项目助手用别家的项目失去拆分入口，需换连接 |
| 7 | 整批批准只在桌面；开汇总、重开同派出派活单为 tap | 采纳 |
| 8 | 同连接并发 ≥ 3 只提醒，不自动排队 | 采纳；排队等 P4 后再议 |
| 9 | 旧 localStorage 批次不迁移，读到即删 | 采纳 |
| 10 | 只读专家审阅结论记在 Run 事件上，不写进副本、不进核验通过 | 采纳 |
| 11 | 撤掉拆分方案整套（`split_plan.rs`、`split-plan.ts`、`SplitPlanDialog`、`suggest_actions` 的 `split`） | 采纳 |
| 12 | 专家名册 v1 不在编程项目出现 | 采纳 |
| 13 | 先做 P0 + P1，跑顺后做 P2、P3；P4 随自治路线图第 6 期 | 采纳 |

拍板后要改写的既有条文（各记 architecture §10 一条）：`design-project-coordination.md` §11「拆成几路做」入口（由项目助手多路单取代）；
`design-assistant-intake.md` §3.7「能并行的带着草稿去拆成几路做」与 §7「单子不挑模型」（细化为「单子只点名专家，专家绑定由人配」）。

## 14. 落地后要同步的文档

- `docs/guide/user-guide.md`：Agent 分工加「专家」；项目助手加「让它排几路同时做」与批次汇报卡；改写「拆成几个目标同时做」；§14.1 加「专家」「多路派活单」。
- `CHANGELOG.md` 未发布段；`docs/conventions/agent-binding.md`（槽位白名单、解析塔一行）；`docs/conventions/pipeline.md`「项目助手接活」与 `agent-workbench.md`「项目内协作」；
  `docs/code-structure.md`（新文件、删文件、`conn-issue` 双端镜像）；`docs/conventions/product-decisions.md` 与 architecture §10（拍板条目）。
