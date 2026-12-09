# Agent 绑定体系（按用途 / 步骤 / 任务 / 日程绑专属配置）

> 2026-10-15 定稿并全部落地（B1–B5），设计全文与验证过程见 `docs/audits/agent-binding-design-2026-10-15.md`。
> 改任何「谁用什么配置启动」的路径前必读本文；改配置解析顺序须同步 `tests/project-agents.test.ts` / `tests/kickoff-launch.test.ts` 基线。
> **2026-12-02 P1a 落地（`docs/archive/design/design-expert-roster.md` §20.5 拍板第 38 条）**：有流程科研项目改为**按成员绑定**——主绑定 `step:<步骤名>`（干活默认）与子任务覆写 `step:<步骤名>#discuss | #lane | #schedule | #consult`；步骤内商量与负责人私聊跟随成员（`step:<名>#discuss > step:<名> > 项目默认`，正式推翻 2026-10-15「商量类不吃步骤绑定」）；步骤「继续」链去掉 `discuss` 中间层（`step:<名> > 项目默认`）；步骤名禁止包含 `#`；旧 `discuss` 槽只留给自由聊想法 / 文件问 AI。

## 解析塔（统一心智）

```
本次手选（弹层/启动栏改的，永远最高）
L4 实体绑定   step:<步骤名> 槽 / 目标 tasks.agent+profile_id+model / 日程 schedule.profile_id+model
L3 用途槽位   reader（精读）/ chat（项目对话）/ discuss（问 AI 与聊想法）/ assistant（项目助手，只做无头问答）
L2 项目默认   defaultAgent + defaultProfiles/defaultModels（Agents 名册）+ defaultPresets（各家思考强度 / 权限预设）
L1 记忆       ccode.wsLast（目录）/ ccode.kickoffLast.<projectRoot>（开工）/ ccode.askAi（问 AI）/ ccode.quickChat
L0 全局设置   settings.defaultProfiles / ai_profile_id / ai_profiles[fn]（含 translate、watch-explain）
```

**项目默认预设（2026-11-20）**：`projects.default_presets`（Agent → `{effort?, permissionTier?}`，权限只收 `ask | auto | full`，写 `set_project_default_preset`、
自动拉起入口现读 `get_project_default_presets`）。按 Agent 生效：哪个入口最终启动的是这家，就补上这家的预设；专属绑定里**留空**的项
（弹层的「跟随默认」「按默认」）也按它补，绑定里设了的不动（`withProjectPreset`）。入口口径：项目对话（chat 槽 > 项目默认）带思考强度与权限；
问 AI / 聊想法与项目助手只带思考强度（固定只读）；开工弹层与自动拉起的步骤入口——思考强度：步骤槽 > 项目默认（接回旧会话的不改）；
权限：步骤槽 > 项目默认 > 本项目上次（`pickKickoffPermission` 第四参，项目默认的完全访问照带，因为设时已二次确认）。定时任务不吃预设。

规则：上层失效回落下层；**agent 恒随 profile 所属 CLI**（不单独绑工具；严格只读槽位另允许 `gw:<gateway_id>` 直连网关，此时 `agent = "direct-api"` 走 Rust 内置物理只读引擎 `direct_agent`）；密钥只在连接/网关，实体只存引用；显式绑定尊重停用项；绑定连接或网关被删 → 写侧级联清理（`clear_project_default_profile` 对任意槽键通用）+ 读侧回落。

## 存储与命令

- 槽位绑定：SQLite `projects.task_bindings`（`slot → {profile, model?, effort?, permissionTier?}`）。白名单 `reader` / `chat` / `discuss` / `assistant` / `assistant#work` / `reviewer` + `step:<步骤名>`、`step:<步骤名>#discuss|#lane|#schedule|#consult` 与 `expert:<id>`（`valid_agent_binding_slot` / `parse_step_binding_slot`；步骤名禁止含 `#`，前后端双拦；**直连网关 `gw:<gateway_id>` 仅对严格只读槽开放**：`assistant`、`reviewer`、`discuss`、`step:*#discuss`、`step:*#consult` 及只读 `expert:<id>`，可写与定时槽位由 `slot_allows_direct_gateway` 硬拦截；`reviewer` 槽只读且在 CLI 连接下限定为 `INSPECT_AGENTS` 五家 `claude-code / codex / kimi / grok / agy`，亦可直接绑 `gw:<gateway_id>`；`assistant#work` 与能动手的 `expert:<id>` 为单路动手槽、拒绝 `discuss` 档与 `gw:*`，并在绑定订阅登录或编程套餐连接时给出 §26.6 非阻断提示）；写 `set_project_agent_binding`（模型须在名单；`effort` 校验合法档名，含 `assistant` 与 `#discuss` 等只读槽；`permissionTier` 按槽职责校验——`chat` / `reader` 接 `discuss | ask | auto | full`、`step:<名>` / `#lane` / `assistant#work` / 能动手的 `expert:<id>` 接写树三档 `ask | auto | full`、`discuss` / `assistant` / `reviewer` / `#discuss` / `#consult` / `#schedule` 及只读 `expert:<id>` 忽略权限预设）、读 `get_project_agent_binding`（无白名单校验）。
- 目标绑定：`tasks` 表 `agent + profile_id + model`（创建时写入，没开始过的目标可经 `task_update` 改；新建目标弹层不点 Agent/连接/模型就存空＝跟随项目默认，未绑目标开工与弹层摘要共用 `goalDefaultProfile`；model 列**追加队尾**——map_task 按位置索引，插中间静默串列，有回归测试钉住）。
- 日程绑定：`schedules.json` `profile_id + model`（`#[serde(default)]` 兼容旧档；UpdateSchedulePatch 的 model 走 `Option<Option>+空串清空`，与 profileId 同口径；行内换配置连带清 model）。

## 指派表（谁吃哪层——改前对照，防漏改防误改）

| 入口 | 归属 |
|---|---|
| 开工弹层（KickoffConfirmDialog） | **步骤绑定**（预选来源，含 `step:` 槽预设的 `effort` 与 `permissionTier`；弹层内可见选择即最终值） |
| 任务卡「继续」（「AI 干活」行；仅当这一步的 Agent 没在出字/等确认。与「去终端看看」互斥。聚焦步骤自己的工作区卡片不重复这颗按钮） | **步骤绑定 > 项目默认**（2026-12-02 P1a 起去掉旧 `discuss` 中间层；上次工作区对话是同一家 Agent 就接回它——`resumeSession` + `CONTINUE_RESUME_PROMPT`，步骤绑定的连接作 autoLaunchProfileId 预填；没有可接的新开会话，预填 `CONTINUE_STEP_PROMPT`。「新开一轮」只在有可接对话时出现，不接回、不问带不带。按步骤名现读 step: 槽。分流纯逻辑 `workspace-resume.ts continueRoute`）。上次工作区会话是另一家 Agent 时先问：带上 = 简报写入工作区 `.ccode/handoff-*.md`（用户原话与助手正文逐条原文；配了提炼才追加结论，且模型不得改写用户原话。未配提炼则只有原文），`mark_handoff` 的目录用仓库路径（扫描后 project_path 是仓库），新会话首条是读简报再做到完成标准；不带 = 现在这条空白继续 |
| 「去终端看看」 | 只在 Agent 正在出字或等确认时出现，回到那次对话 |
| 评审退回修改 / help-wanted 去终端回答 / 整理为笔记（仅精读工作区在跑时；否则只写项目根摘录、不拉起）/ 步骤行「让 Agent 按决定继续」「更换引用样式」（2026-10-24：预填取步骤绑定 > 商量 / 项目默认，与任务卡「继续」同口径；原先不带，接回时模型落到连接名单第一个） | **步骤绑定**（执行面；resume 优先。显式要接回的，以及「去终端回答」，仍回原会话；绑定只在没有可接回的会话时作新开预填，并带上 `step:` 槽预设的 `effort` 与 `permissionTier`） |
| 侧栏项目行 ＋ / 项目页「新对话」（2026-10-24 起项目「对话」页撤掉，对话挂在侧栏项目下） | **chat 槽 > 项目默认**（新开空白对话一并预填 `chat` 槽预设的 `effort` 与 `permissionTier`，含自动开与输入栏起步态）。已有对话的继续仍用原会话 agent；agent 与 chat 槽相同才用该槽连接预填 |
| 负责人私聊 / 步骤内商量（任务书讨论） | **按成员走：`step:<步骤名>#discuss > step:<步骤名> > 项目默认`**（2026-12-02 P1a 落地 §20.5，推翻 2026-10-15 口径；固定只读；私聊底栏可经 `ChatSlotModelMenu` 就地切换 Agent / 连接 / 模型 / 思考强度并直写 `step:<步骤名>#discuss` 槽，一键「跟随成员默认」清槽，不动干活主槽；若老项目曾绑 `discuss` 槽，成员页仅温和提示不弹迁移） |
| MCP 登录 / 自由聊想法（onDiscuss）/ 文件·资源·文档问 AI | **discuss 槽 > 项目默认**（不吃 chat 槽；`discuss` 槽有 `effort` 预设时透传给 AskAiModal 与直接拉起，只读权限恒为 `discuss`） |
| 编程进树/建树（CodingProjectView） | 项目默认，**不动** |
| 快速开聊 | 全局记忆 ccode.quickChat，**不进塔** |
| 接力/提炼接力/外部恢复 | 会话连续性优先，**不进塔** |
| resume（继续会话：侧栏点对话、工作台「最近对话」、对话页「继续」） | 恒用会话原 agent。连接：**这段对话上次用的（还在、没停用）> 所属项目的 chat 槽（agent 相同）> 项目给这家的默认 > 终端页回落**；模型 / 思考档同取上次的。所属项目按会话目录 = 项目根认（`sessionProjectResumeProfileId`），**各入口同一口径**（2026-10-24：原先只有侧栏带项目预填，工作台 / 对话页点同一段对话会落到别的连接）。改了项目绑定不改写已有对话上次的连接。步骤 / 任务卡「继续」接回时绑定连接作 autoLaunchProfileId 预填、绑定模型一并带上（agent 匹配才采纳；2026-10-23：只带连接时模型落到连接名单第一个，接回的对话被悄悄换模型） |
| 定时任务（雷达/自定义巡检）执行 | **日程钉的连接 > 项目默认 > 设置页 AI 专用 / 最近使用**（见下「日程未钉连接」） |
| 工作台「项目助手」与项目群 / 团队对话（2026-11-04，无头一问一答，不开会话；2026-12-04 补思考强度与就地选模） | **assistant 槽（含 effort）> 项目默认（含 defaultPresets[agent].effort）> settings.ai_profiles[project-assistant] / AI 专用**（`projectAssistantLaunch`；项目默认那家不支持无头时退回 AI 专用，绑了槽的不偷换；输入框底栏 `ChatSlotModelMenu` 就地切换直写 `assistant` 槽，一键「跟随项目默认」清槽，与成员页双向同步）。开工弹层、步骤解析塔、商量类都不读 assistant 槽 |
| AI 无头功能（摘要/起名/提交/翻译/雷达解读 watch-explain…） | settings.ai_profiles[fn]，全局按功能，与项目塔无关 |

派生钉死（TaskCardsSection / OwnerDmView）：`stepDiscussLaunch = resolveMemberTaskLaunch(stepName, "discuss")`（`step:<名>#discuss > step:<名> > projectLaunch`）；`stepLaunch = resolveStepLaunch(stepName, projectLaunch)`（去掉旧 `discuss` 中间层）；自由想法卡与文件问 AI 保持 `discussLaunch = discuss 槽 ?? projectLaunch`。

## 关键机制

- **开工弹层的权限档（2026-11-06，2026-11-15 补步骤预设）**：「权限」一行可选 请求批准 / 帮我批准 / 完全访问（这家 `permissionModes` 没有的不列；一档都没有 = 按本机设置、不给选）。
  预选优先级：`step:` 槽预设的 `permissionTier`（在这家支持档位里时优先，含经二次确认存进专属绑定的 `full`）> `pickKickoffPermission`（本项目上次 `ccode.kickoffPerm.<root>` 只记 ask / auto > CLI 本机设置 `cli_default_permission` > auto > ask）。
  完全访问走 `confirmPermissionChoice` 二次确认、不写进项目级 `kickoffPerm`（只有勾选「存为本步骤默认」或在 Agents 页专属绑定显式选定时，才存入该 `step:` 槽）。值经 `KickoffLaunch.permissionMode` → `buildWorkspaceTerminalRequest` 标签种子
  （`permission: write_tree` + `permissionMode`；同一工作区复用的闲置标签 reseed 时一并换上）→ pty_spawn 只加在这次命令行，不写 CLI 配置。分路各路同一档。
  不经开工弹层、自动拉起的步骤入口（继续、跟进更新、派活、退回修改：`buildWorkspaceTerminalRequest` 带 `autoStart` 且没传 `launch.permissionMode`）
  先读该步 `step:` 槽预设的 `permissionTier`，未设再按 `pickKickoffPermission` 预选（2026-11-10 HER：Kimi「继续」不带档，落回 CLI 默认每条命令都问）；
  不自动拉起的（「去终端看看」）不预选，启动栏按本机设置。各家档表经 `wireWorkspaceLaunchGuard` 的 `permissionModes` 接进来。

- **开工弹层两态勾选**「存为本步骤默认」：勾=写槽（含连接、模型、思考强度与权限档位）；不勾=槽原样不动（临时换一次不毁绑定）；清槽唯一入口在 Agents 页步骤组行内。勾选框初值=槽存在且当前选择（含思考与权限预设）==槽值；偏离时自动摘勾并披露「已存默认 X；本次用 Y」。
- **开工记忆拆键**：确认无条件写项目级 `ccode.kickoffLast.<projectRoot>`（预填+折叠判定 `!(stepBinding || preferredAgent || kickoffLast)`）；弹层停写 ccode.askAi（那是 AskAiModal 自管的键）。kickoffLast 缺失时只读回落 askAi 记忆做首跑预填（不回写）。
- **工作区配置三链**：`workspaceLaunchChain`（launch > stepLaunch > wsLast）纯函数单一出处——buildWorkspaceTerminalRequest 与 organizePdfExcerpt 共用，勿在别处手拼。归属判定 `cfg.steps.find(s => s.workspaceName === ws.name)` **first-match**（wsStepMap 是 last-wins，勿混用）。
- **步骤名是槽键**：编辑器+write_project_config 双端查重（重名会让绑定/坏行归堆错乱）；改名/换模板绑定可能悬空 → Agents 页步骤组坏行（⚠ 前缀）可清；摘要行「N 步 · M 已专属 · K 失效」组头常显。
- **日程例外**：pinned profile 失效 fail-loud 不换供应商（铁律只管连接层）；model 不在名单回落名单第一 + 运行历史 summary 前缀披露（无人值守不静默换档）。
- **日程未钉连接＝跟随项目默认（2026-10-17 审查修复）**：旧口径未钉直接跳到 L0（设置页 AI 专用配置 → 最近用过的连接），跳过项目默认，Agents 页又只写「自动」——无人值守的雷达用哪家看你最近在别处点了什么。现按塔回落：L4 未钉 → **L2 项目默认**（`scheduler::pick_project_default`，与前端 `projectAgentLaunch` 同口径：默认 Agent 的绑定连接还在就用它、否则该 Agent 第一条；模型取名册点选的、不在名单取第一）→ 项目没设默认、或默认那家不能无头写盘（能力表）才回落 L0，回落原因写进运行历史 summary 前缀。界面下拉第一项改叫「跟随项目默认」，Agents 页未钉卡片写出实际会用的连接（`scheduleFallback`）。
- **「成员」页签（原 Agents 分工页，2026-11-15 分层筛选与预设；2026-12-03 三种团统一五段序；2026-12-08 只读槽开放直连网关）**：三种团统一采用固定五段序——① **项目默认**（顶部聚光灯卡片 `本项目用哪家 Agent`，可预设思考强度与权限，底栏胶囊一键切默认 CLI）→ ② **项目助手**（支持 `gw:<gateway_id>` 直连网关与十家 CLI 连接；含流程外单路动手槽 `assistant#work`）→ ③ **工作单元**（有流程科研为 **科研步骤成员** `step:<名>` 及按需展开的 `#discuss|#lane|#schedule|#consult` 子任务细配 + 已有 **目标**；无流程科研为 **新建目标**；工作项目为 **工作目标**；编程项目为 **开工** 工作树列表）→ ④ **专家**（有流程科研为 **审稿人与额外专家**：`reviewer` 槽限直连网关或 `INSPECT_AGENTS` 五家 `claude-code / codex / kimi / grok / agy`，额外专家 `expert:<id>` 按只读/能动手分列且只读专家同样支持直连网关或 `INSPECT_AGENTS`；编程/工作项目只请只读专家）→ ⑤ **其他用途**（科研底部 **负责人授权清单** 折叠条、存在定时任务时才露出的 **定时任务** 折叠条，以及遗留绑定清理；`＋ 新对话`、`沉浸阅读` 与文件 `问 AI` 已收归各自输入框右下角就地切换，不再在成员页重复堆卡）。卡片点开采用与聊天层同源的一屏式分层筛选面板（`SlotBindingPopover` / `ChatSlotModelMenu`）：顶部「跟随项目默认」一键清槽 → 只读槽左栏直连网关 + Agent 品牌标筛选 → 连接胶囊 → 可搜模型列表（显 `model_capabilities` 能力小字） → 底部动态展示「思考强度预设」与按槽位职责匹配的「权限预设」（选「完全访问」须过 `confirmPermissionChoice` 二次确认）。页头右侧「全部跟随项目默认」清掉项目助手与步骤主/子槽（审稿人、专家与定时任务不动）。

## 测试钉住面

`tests/project-agents.test.ts`（slotPrefs/resolveStepLaunch/resolveTaskModel/workspaceLaunchChain/taskBindingLaunch）、`tests/kickoff-launch.test.ts`（pickKickoffLaunch 链/kickoffLast 往返）、`tests/project-agents-ui.test.ts`（名册+绑定区，read_project_config 桩）、`research-kickoff-ui.test.ts`（弹层 invoke catch 降级）、cargo（槽位白名单/步骤重名/tasks model 列位/旧 schedules.json 兼容）。

## 2026-10-15 审查修复批拍板（四项，用户按推荐裁定）

- **①停用连接的启动语义＝A**：显式绑定指向停用（隐藏）连接时照常拉起 + 启动披露一句（与 Agents 页换绑侧同向）；连接被删才 fail-loud 引导重绑。目标启动侧已按此实现（goalBoundLaunch）。
- **②编程侧自由搭配＝C2a 推荐形态起步**：进入/建树默认即点即拉起；解析连接停用/失效时降为预填不自动拉起+提示（gateCodingAutoStart）。lane: 槽（C2b 终态）未开，需要时另立拍板。
- **③office/coding 遗留绑定＝可见可清**：Agents 页「遗留绑定（仅清理）」组（reader/step: 槽）。
- **④归并后 workspace 标签＝分支名**：编程工作树会话归并主仓行、workspace 列填分支名（与科研「仓库+工作区名」同构；只认 ~/ccode/worktrees/ 下的树，科研先归并防抢）。

同批落地：task_set_launch / update_schedule 写侧三件套（连接存在、agent 恒随 profile、模型在名单）；删连接级联清 tasks 引用（schedules 不清——fail-loud 铁律，读侧标失效）；profile_usage_refs 删前清点；Agents 页目标/定时卡死引用坏行。
