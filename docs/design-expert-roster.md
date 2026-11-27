# Mesa 设计稿：项目群与专家团——群当外壳，派活单当里子，Mesa 记账

> 状态：**最终方案，待拍板**（2026-11-27；同日上午的初稿「专家名册与多路派活」被本稿整篇替换，拍板清单见 §17）。
> 起因：用户想把 Mesa 推进成「一个项目总管统筹项目、调度几位专职专家协作」，追问「专家团不是直接拉好一个群组吗」，并要求「不用管以前的排版，在现有基础上往产品最合适的方向发展」。
> 本稿先逐个看了海外、国内、科研三类共二十多个产品（§1），再对照 Mesa 现有零件（§2），给出最终形态。
> 前置（改到对应处先读）：`docs/design-assistant-intake.md`（派活单 v2、不挑模型）、`docs/design-project-coordination.md`（看一眼、传话、并行三层）、
> `docs/design-assistant-dispatch-desk.md`（调度台、动作分级）、`docs/design-group-consult.md`（研讨）、`docs/design-autonomy-roadmap.md`（授权范围、第 6 期常驻后端）、
> `docs/conventions/agent-binding.md`（解析塔、槽位白名单）、`docs/conventions/review-freeze.md`（采纳三向判定）。

## 0. 一句话

每个项目有一个**项目群**，成员是你、项目助手（组长）和几位**专家**；常用的几位专家可以存成一个**专家团**，召唤时说一句话就行。
群里**一件事一个线程**：要几位专家一起看一个问题，就开一场只读研讨；要专家动手，就由项目助手起草一路或多路派活单，你点一下开跑，各路在各自的隔离副本里干。
线程里谁在干、改了什么、撞没撞文件、等不等你验收，全部由 Mesa 从运行记录里算出来，写成**系统消息**，不靠 AI 汇报。
专家的岗位、红线、负责目录、权限写在项目里的一份 `.md`；用哪家、哪个模型由你在 Agent 分工里绑，不写进文件。

## 1. 调研：别人怎么做（2026-11-27 逐个核对）

### 1.1 五类做法

| 类型 | 代表 | 做法要点 | Mesa 取 | 不取 |
|---|---|---|---|---|
| **本地多 CLI 控制台** | Orca、Paseo、T3 Code、Emdash、Conductor、Vibe Kanban（已宣布停止维护） | 用你本机已登录的各家 CLI，每件事一个 worktree，看 diff、开 PR。Orca 的编排层有 Run / Task / Dispatch / Message / 决策关卡五个对象，worker 干完自报 `worker_done`，可再开下级 worker（默认 4 层），仍是实验功能；Paseo 用技能做「交接 / 顾问 / 委员会」三种协作；T3 Code 同一线程中途换家接力、手机上批准命令；Emdash 往 CLI 配置里写带标记的钩子拿状态 | 隔离副本、跨家接力、只读顾问、钩子 / 程序状态拿状态 | worker 自报完成当真相；嵌套派生；协调 AI 自己拆自己开 |
| **总管 + 专家团** | Grok Bot、Paperclip、Gas Town、Orkas、OpenClaw + Agency Agents、Oh My OpenCode、Ruflo、DeerFlow | Grok Bot：一个「参谋长」统筹几个专职 bot，同账号的 bot 共用一台云电脑和登录态，规则写成自然语言交给审核 agent 判 allow / block / ask。Paperclip：组织架构图、定时醒来、每人月预算。Gas Town：市长拆活成一批（convoy）派给工人，工作项存进 Git 账本（Beads），每个工人一个 worktree，崩溃重启不丢，合并走批量验证队列。Orkas：总指挥用 `dispatch_to`（派出等结果）、`hand_off_to`（交给专家直接回你）、`run_worker`（不带上下文的匿名小活）三种派法。Agency Agents：两百多个岗位 `.md`（name / description / color + 正文） | 账本由程序记、崩溃不丢；岗位写成文件；「派出等结果 / 专家直接回你 / 匿名分片」三种派法 | 层级汇报、定时自己找活、共用登录态的云电脑、规则只是一段提示词就当护栏 |
| **官方自带** | Claude Code agent teams、Codex subagents、Kimi Agent Swarm | Claude：领队 + 队友，共用一张任务清单、能互发消息，官方提醒两个队友改同一个文件会互相覆盖；Codex：角色写成 `.codex/agents/*.toml`，文件里带模型、思考档、沙箱；Kimi：总管不带预设角色，最多开几百个子 agent | 共享任务清单 = 程序账本；只读角色用沙箱兜底 | 文件里写死模型（只认自家）；无角色的大规模并行 |
| **国内办公 Agent** | 腾讯 WorkBuddy、豆包（任务模式 / 豆包工作 / 飞书里的豆包工作伙伴）、阿里 MuleRun Messages、钉钉千问办公、飞书 aily | WorkBuddy 三层：技能 = 会做什么、专家 = 以谁的身份做（人设 + 方法论 + 工具链，对话里引导创建，分享即复制）、专家团 = **预先组好的固定团队**，团长拆活并行交付，积分约为单专家 3–5 倍。豆包工作伙伴：**独立身份、权限跟着身份走**（不借个人账号，按群和资源授权，跨职级去找上级要），群里 @ 或文档评论里 @，按职责主动提醒、推进，团队共享记忆。MuleRun：自定义专家 Agent（职责边界、领域、风格），**每个项目 / 议题 / 任务一个独立线程**，管理者一处看所有线程 | 专家团预先组好；一件事一个线程；专家带身份与权限；对话里引导起草专家 | 执行前不确认；AI 按职责自己找活 |
| **科研** | Virtual Lab（Stanford，Nature 2025）、Google AI co-scientist、Kosmos | Virtual Lab：PI 智能体组一支专家队伍 + 一位专挑毛病的「科学评论员」，分**团队会**（几位一起讨论、评论员挑刺、PI 收尾）和**单独会**（只叫一位干一件事），人定议程。Kosmos：数据分析与文献检索智能体并行，靠程序维护的结构化「世界模型」共享，报告里每条结论都能追到出自哪次分析、哪篇文献。co-scientist：生成 / 反思 / 排名 / 进化 / 元评审几个角色，锦标赛打分 | 团队会 = 研讨、单独会 = 派活；常驻一位只读审稿人；结论追到出处 | AI 给假设打分排名 |

终端底座另有 Superlogical Rex（闭源，会话放在服务端、合盖不断，推 OSC 7501 程序状态协议，Claude Code 等已跟进）与 cmux（开源，基于 Ghostty，OSC 9/99/777 + 钩子做通知环）。
Mesa 已在 2026-10-22 落地 OSC 7501（`program_status.rs`），常驻后端归自治路线图第 6 期。

### 1.2 收敛出来的共同点

1. **群或对话只是外壳，底下都有一张程序维护的任务清单**：Claude 的共享任务清单、Orca 的 Task 表、Gas Town 的 Beads、Kosmos 的世界模型。没有一家靠 AI 记进度。
2. **能动手的成员各干各的**：一个 worktree 或一个会话一人；同一个文件不让两人同时改。
3. **角色写成文件**：但 Claude、Codex 都把模型写进文件，只认自家。
4. **群聊一定有轮数上限**：防 AI 之间无限互相叫醒（ClawChat、Slack 上的几家都是）。
5. **分歧在谁拆活、谁开工**：编程工具多让总管自己拆自己开，靠 git / PR 兜底；国内办公 Agent 直接干；科研的 Virtual Lab 是人定议程、人拍板。

### 1.3 实测踩出来的坑（有出处的）

- **人变成传话的**：Grok Bot 重度用户开到约 17 个 bot；人一般只盯得住 3–5 个，每个都单独交代就成了传话人。
- **额度一起爆**：Grok Bot 所有 bot 共用一份周额度，有用户周用量显示不到一半就被限；WorkBuddy 专家团积分是单专家 3–5 倍。
- **共用登录态**：Grok Bot 同账号的 bot 共用一台机器，一个登录了其他都能用；文档自己承认安全措施只能降低提示注入风险。
- **忘了硬约束**：Grok Bot 订票案例只查了一家就问要不要订，忘了「比几个平台」的原话。
- **自报不等于做完**：Orca worker 用消息自报完成；豆包专业版 36 氪实测 4 个办公任务 3 个没做成。
- **撞文件**：Claude agent teams 官方文档提醒两个队友改同一个文件会覆盖。
- **管理过重**：Paperclip 社区反馈「伺候 AI 公司的汇报流程比自己干还累」。

### 1.4 出处

Orca（github.com/stablyai/orca、orca.dev/docs/cli/orchestration）、Paseo（github.com/getpaseo/paseo）、T3 Code（github.com/pingdotgg/t3code）、Emdash（github.com/generalaction/emdash）、
Conductor（conductor.build）、Vibe Kanban（github.com/BloopAI/vibe-kanban）、Grok Bot（i10x.ai、dev.to「Three Months With Grok Bot」、xiaohu.ai）、Paperclip（github.com/paperclipai/paperclip）、
Gas Town（github.com/gastownhall/gastown）、Orkas（github.com/Orkas-AI/Orkas）、OpenClaw（github.com/openclaw/openclaw）、Agency Agents（github.com/msitarzewski/agency-agents）、
Oh My OpenCode（github.com/code-yeongyu/oh-my-opencode，已更名 oh-my-openagent）、Ruflo（github.com/ruvnet/ruflo）、DeerFlow（github.com/bytedance/deer-flow）、
Claude Code agent teams（code.claude.com/docs/en/agent-teams）、Codex subagents（developers.openai.com/codex/subagents）、Kimi Agent Swarm（kimi.com/help/agent/agent-swarm）、
WorkBuddy（cloud.tencent.com/document/product/1831/134393、workbuddy.cn 专家中心）、豆包工作伙伴（tech.ifeng.com/c/8wRK1odH5qG、zhidx.com/p/593862.html、allagent.wiki）、
豆包专业版实测（36kr.com/p/3867006268750725）、MuleRun Messages（news.qq.com/rain/a/20260603A08KLA00）、千问办公 2.0（ithome.com/1/024/350.htm）、
Virtual Lab（med.stanford.edu 2025-07、github.com/zou-group/virtual-lab）、co-scientist（research.google 博客）、Kosmos（arXiv 2511.02824）、Rex / OSC 7501（terminaltrove.com、stackness.dev）、cmux（github.com/manaflow-ai/cmux）。
多数是厂商文档与媒体报道，不是独立评测；豆包工作伙伴目前只对少数企业开放，只看了报道。

## 2. Mesa 现状（2026-11-27 核对代码，改代码前以代码为准）

项目群要的零件，Mesa 已经有一大半：

1. **项目助手**是项目页右侧抽屉（`ProjectAssistantPanel.tsx`，主区够宽时常驻、否则浮层，⌘J），问答记录在配置目录 `project-assistant/<项目键>/assistant.jsonl`（200 轮）；
   2026-11-24 起第一档（Claude Code / Codex）是真 Agent 持久会话（`project_assistant.rs project_assistant_chat` + 本地 stdio MCP `assistant_mcp.rs`，8 个只读工具、4 个提议工具，提议只写本轮 0600 `proposals.json`，人点卡片才执行），
   其余家走文本块兜底（`:::派活`）。顶上有「等你的事」（`AssistantDesk.tsx`）。Rust 单一真源 `assistant_state.rs`。
2. **派出的活**记在那一轮问答上（`DispatchRecordDto`：交给第几步 / 新目标、mail / resume / goal、taskId…）；**派活回音**由程序写（`assistant-echo.ts`：做完 / 失败 / 停了各一句、进收件箱，`assistant-echo-watch.ts` 每分钟巡视）。
   ——项目群的「系统消息」已有雏形，只是没有线程、没有成员。
3. **拆成几个目标同时做**：批准后的回报存在前端 localStorage（`src/split-batch.ts`，每项目 3 批、7 天过期），项目助手、手机工作台、独立后台都看不到；
   拆分方案批准后走交互终端（`SplitPlanDialog.tsx` → `openTerminalInTurn`），各路都用项目默认那一条连接。
4. **两条开工链**：单张派活单派新目标走无头（`assistant-dispatch.ts` → `prepareGoalRun` → `task_run_headless`，不能无头的退回终端）。留话（`mail_send`）靠终端页送达，**无头运行中途收不到留话**。
5. **无头能力**（`runs.rs goal_headless_block_reason` + `agent_specs.rs headless_write_cap`）：可写目标 Qwen 不能无头；Claude Code / Grok / agy 无头会批准全部操作，Codex 只写副本；
   只讨论的目标无头只有 Claude Code / Codex。无头总时限 90 分钟。
6. **只读**：进程级只读有保证的四家 `INSPECT_AGENTS`（`consult.rs`）= Claude Code / Codex / Kimi / Grok；`ai::ai_inspect_readonly` 可指定任意目录只读查看。
7. **研讨**：记录在项目 `.ccode/consults/<id>.jsonl`，研讨页单独一页（`ConsultPage` / `ConsultView`），对话页列表顶上一组；成员 2–4 位、按连接选（`consult_create(members: Vec<MemberInput>)`），按模型族起名；
   第一轮互相看不见、交叉 ≤2 轮、人追问后 @ 接力默认 2 次封顶。
8. **绑定**：`projects.task_bindings`（槽位 → 连接 / 模型 / 思考档 / 权限档），白名单 `reader / chat / discuss / assistant` + `step:` 前缀（`projects.rs valid_agent_binding_slot`），删连接时级联清掉引用它的任意槽位；
   前端解析 `project-agents.ts`（`taskBindingLaunch` / `resolveStepLaunch` / `goalBoundLaunch`）。
9. **改动与采纳**：`peek.rs changed_files_of` 给一段工作改了哪些文件；采纳 `task_adopt_outputs` 走 review-freeze 三向判定，项目里那个文件开工后被改过就拦。
10. **状态**：卡在哪的判断只有一个出处 `run-blocker.ts`；连接出问题的识别 `conn-issue.ts` 只读终端屏幕；原生聊天模式全十家仍是测试版；OSC 7501 在 Windows 被 ConPTY 吞掉。
11. **定时任务**（`scheduler.rs`、`background_core.rs`）：人建、人批准；独立后台只跑定时任务。完整常驻后端是自治路线图第 6 期。

## 3. 设计原则

### 3.1 守住的（本稿不得违背）

1. **群当外壳，账本当骨架**：线程里的事实（谁在跑、改了什么、撞文件、等验收）全部由程序从目标与 Run 现算，AI 写不了系统消息。
2. **AI 只提议，开跑你点一下**：项目助手起草，你批准；不做 AI 自己拆、自己开、自己合，也不做 AI 按职责自己找活。
3. **专家带身份和权限，模型由你绑**：岗位、红线、负责目录、只读 / 可写写在专家文件；连接、模型写在绑定。文件里不许写模型、账号、完全访问。
4. **项目助手永远不写文件**：起草专家、专家团、派活单都只出确认卡。
5. **动手的各干各的**：每一路一个隔离副本、逐路写回、撞了标出来；不同文件之间的逻辑冲突查不出来就不假装能查。
6. **话与事实分开**：汇报卡由程序算，不自动调 AI 总结；不让 AI 打分、排名、投票，谁对由你判。
7. **编程项目不在本稿**：编程走工作树分支 + Lane + PR，后续单独设计；项目群里的专家与多路派活 v1 不在编程项目出现。
8. **不加花费上限**（2026-11-10 用户否决），只做并发与额度提醒；跨项目不直连；「只在桌面」那一档动作仍只在桌面。

### 3.2 这次放开的旧决定（用户 2026-11-27「不用管以前的排版」）

| 旧决定 | 新口径 | 理由 |
|---|---|---|
| 研讨成员按模型族区分、按连接选（2026-11-11） | 成员可以直接点专家；同一家模型的两位同场时提示一句 | Virtual Lab 的团队会按岗位组队；岗位不同，看问题的角度就不同 |
| 研讨至少两位 | 在项目群里只点名一位专家时允许一位（交叉轮自动为 0） | 对应 Virtual Lab 的「单独会」、Paseo 的「顾问」：只想听一位专家的意见 |
| 研讨只是单独一页 | 项目里的研讨进项目群成为线程，研讨页保留为宽屏详情页；随手聊里的研讨不变 | 一件事一个线程，群里看得到所有在办的事 |
| 接棒也是人点（`design-assistant-intake.md` §3.7） | 批准多路单时可勾「前几路都写回后自动开汇总那一路」，默认不勾 | 每一路写回仍是你逐路点的，自动的只是「开下一路」这一下 |
| 项目助手不点名由谁做 | 只在你提了需求时、只在草稿里点名「由哪位专家做」；专家用哪家是你绑的 | 等同「人写的选择」，AI 仍不挑模型 |
| 「拆成几个目标同时做」（拆分方案整套） | 退役，由项目助手的多路派活单取代 | 两套拆法并存只会让人困惑，旧的那套各路都只能用同一条连接 |

## 4. 名词

| 词 | 意思 | 落到 |
|---|---|---|
| 项目群 | 一个项目里你、项目助手和专家在一起的地方，就是升级后的项目助手抽屉 | `ProjectAssistantPanel.tsx` |
| 专家 | 项目里一个固定岗位：做什么、带哪些技能、负责哪些目录、守哪些红线、只读还是可写 | `.ccode/experts/<id>.md` + 绑定槽 `expert:<id>` |
| 专家团 | 预先组好的几位专家 + 分工习惯，召唤时项目助手只在团里排活 | `.ccode/teams/<id>.md` |
| 线程 | 群里的一件事：一场研讨，或一次派活（一路或多路） | 研讨记录 / app.db `work_batches` |
| 一路 | 一次派活里的一件事，等于一条目标（各自隔离副本、各自验收） | `work_batch_lanes` → `tasks` |
| 汇总那一路 | 要等前面几路写回项目后才开的一路 | `depends_on` 非空 |
| 系统消息 | 线程里由 Mesa 现算的事实一行（开了、跑完、撞文件、等验收），样式不同于对话 | 现算，不存文字 |
| 汇报卡 | 一次派活收场时 Mesa 算出来的一张卡 | `work_batch_report` |
| 履历 | 一位专家在这个项目里最近做过什么、结果怎样，从账本现算 | `work_batch_lanes.expert_id` |

「专家」「专家团」「项目群」进说明书 §14.1；界面上不出现「lane」「batch」「thread」字样。不叫「课题组」：说明书里「课题组」指你真实的课题组（如「课题组风格」）。

## 5. 用起来什么样

**场景 A：几位专家一起看一个问题（研讨）**
你在项目群里输入「@审稿人 @作图 图 2 用箱线图还是小提琴图，n 只有 6」，发送按钮显示「请他们研讨」。点了就开一场只读研讨，成员是这两位专家（各带岗位说明，用的是各自绑的连接）。
群里出一张研讨卡：几位、答完没有、各家结论一句；点开进研讨页看完整对照、追问。结论要记就点「记进项目知识」，要动手就点「起草派活单」。

**场景 B：派给一位专家（单派）**
「@数据 把第二批的批次效应先校正一下」，发送按钮显示「派给他做」。项目助手看过项目后回一张派活卡：交给谁、在哪个副本、用哪条连接哪个模型（来自专家绑定）、怎样算做完。你点「开工」。
群里多一个线程：开了、跑完了、改了 4 个文件、等你验收。点「验收」走原来的评审写回。

**场景 C：召唤专家团（多路）**
「@数据组 三批数据各做一遍质控，最后汇总成报告」。项目助手只在数据组里排活，出一张多路派活单：三路各洗一批交给「数据」，第四路「写报告」交给「写作」、等前三路，审稿人列为每路交付后的建议复核人。
同一条连接上路数太多会提醒撞额度。你点「批准开跑」，可以顺手勾「前三路都写回后自动开第四路」。
线程里一路一行进度；跑完出汇报卡：谁能验收、哪两路改了同一个文件（红）、谁越出负责目录（黄）、核验几条没过、哪些文件写回会被拦。全绿的几路可以「一起验收」。

**场景 D：中途插话**
线程里「@第二路 别删离群点，只标出来」。那一路在终端里跑的，作为留话直接送到；在后台跑的，线程里写明「它在后台跑，送不进去；等它交付后，退回修改时会带上这句」。不假装送到了。

**场景 E：有一路没做成**
汇报卡给三个按钮：「只用已写回的两路开汇总」「重开第 x 路」「继续等」。撞额度停的那一路标「撞额度，可重开」，可以先给那位专家换条连接再重开。

## 6. 项目群界面

### 6.1 位置与布局

项目群就是升级后的项目助手抽屉，入口、⌘J、常驻 / 浮层规则都不变（宽 340–640，`assistant-dock.ts`）。从上到下：

1. **成员栏**：项目助手 + 各位专家的头像一排，头像下一个小状态点：闲 / 在跑 N 路 / 等你验收 N 路（从账本现算）。最右「＋」：请专家、建专家团。
   点头像出**专家卡**：名字、一句话、只读 / 可写、负责的目录、用的连接与模型（来源：专属 / 跟随项目默认）、履历最近 5 条；按钮「派给他做」「请他看看」「编辑文件」。
2. **等你的事**（原 `AssistantDesk`）：多收三类：可以开汇总了、有一路撞额度停了、某路等你验收超过一天（§11.6）。
3. **主流**：你和项目助手的对话照旧，按天分隔；每开一件事，在那个时间点插一张**线程卡**（标题、几路、每路状态胶囊、最新一条系统消息），卡片实时更新。
   顶部一个「在办 N 件」胶囊，点了只看没收起的线程卡。
4. **输入框**：钉底；打 `@` 弹成员菜单（专家团在前、专家在后、末尾「所有专家」）；发送按钮随 @ 的对象变（§6.4）。

### 6.2 消息的三种样子

| 样子 | 谁写 | 长相 |
|---|---|---|
| 对话 | 你、项目助手、研讨里的专家 | 现有气泡；专家的话带专家头像，名字后面小字写用的模型族 |
| 系统消息 | Mesa（现算） | 小号一行、左侧图标、无头像、不能编辑、不能引用成「AI 说的」；例：「第 2 路跑完，改了 3 个文件，核验 1 条没过」 |
| 卡片 | Mesa | 派活卡、汇报卡、研讨卡、专家起草卡——都要你点 |

### 6.3 线程

- **派活线程**：点线程卡进入（抽屉内二级视图，左上返回）。顶部各路一行（名字 · 专家 · 连接与模型 · 后台 / 终端 · 状态）；下面按时间排系统消息、你在这件事里说的话、项目助手的回答、汇报卡；
  底部按钮随状态变（验收 / 一起验收 / 开汇总 / 重开 / 请审稿人看一遍）；输入框里不 @ 就是问项目助手这件事（带上这件事的账本），@ 某一路就是对那一路插话（场景 D）。
- **研讨线程**：线程卡只显示摘要（几位、答完没有、各家结论一句）；点开进研讨页（`ConsultPage`，宽屏并排对照仍在那里），不在抽屉里硬塞对照表。
- **交给某一步的派活**：步骤有自己的工作区和对话，照旧挂在那一轮问答上显示状态（现有 `DispatchRecord` + 回音），不进账本、不开线程。
- 线程收起：各路都验收 / 归档后自动收起；也可以手动「知道了」收起。收起的进「在办」以外的历史，保留最近 50 件。

### 6.4 @ 与发送按钮（人选，不让 AI 猜「问」还是「做」）

| 点了谁 | 发送按钮默认 | 下拉里另一个 |
|---|---|---|
| 不点名 | 发给项目助手（现状） | — |
| 一位只读专家 | 请他看看（一位成员的研讨，P4） | — |
| 一位可写专家 | 派给他做（项目助手起草一路派活卡） | 请他看看 |
| 几位专家 / 所有专家 | 请他们研讨 | 派给他们做（项目助手只在这几位里排多路） |
| 一个专家团 | 派给这个团（项目助手只在团里排多路） | 请他们研讨 |

「请他看看」「请他们研讨」点了就开（只读、花钱少，与现在点「开始研讨」同级）；「派给…」只是让项目助手起草，开跑还要在卡片上点。
P4 之前没有「请他看看」：点名一位只读专家时按钮是「派给他做」，起草的是一条只讨论的目标（无头只认 Claude Code / Codex，§2 第 5 条）。

## 7. 专家

### 7.1 文件与格式

位置：项目根 `.ccode/experts/<id>.md`。**Mesa 只从项目根读**，不读隔离副本里的那份；不写 `info/exclude`，跟着项目走。落地时核对采纳的保护路径覆盖 `.ccode/experts/` 与 `.ccode/teams/`，没覆盖就补上。

```markdown
---
name: 数据
summary: 数据清洗、批次校正、探索分析与统计检验
permission: auto
skills: [data-clean, data-eda, stats-check]
owns: [cleaning/, analysis/, eda-report.md]
icon: table
---

## 职责
负责清洗规则、探索分析与统计检验的脚本和产物。

## 红线
- 原始数据只读，不原地修改。
- 数字由脚本算出，脚本留在交付物里；不编造数字。

## 交差标准
交回脚本和清洗 / 分析报告，报告里每个数字能对到脚本输出。
```

### 7.2 字段与校验（Rust `experts.rs`，手写解析，与 `skills.rs parse_skill_md_text` 同做法，不引 YAML 依赖）

| 字段 | 规则 |
|---|---|
| id | 取文件名，`[a-z0-9-]{1,40}`；项目内唯一 |
| `name` | 必填，≤ 20 字，项目内不重名（也不与专家团重名，@ 菜单要分得清） |
| `summary` | 必填，≤ 60 字 |
| `permission` | `discuss`（界面叫「只读」）/ `ask` / `auto`，缺省 `auto`。**`full` 不许写进文件**：完全访问只能在绑定里选，照旧二次确认 |
| `skills` | ≤ 8 个技能名；派出时只留技能库里有的，跳过的写进卡片 |
| `owns` | ≤ 12 条项目相对路径式样：`dir/` 前缀、具体文件、或带 `*` / `**`；绝对路径、`..`、`~` 一律拒（同 `sanitize_rel_path`） |
| `icon` | 可省；从一组固定的线条图标名里选（落地时按 design-system 定清单），省了用名字首字 |
| 正文 | ≤ 2000 字；建议「职责 / 红线 / 交差标准」三节，不认识的小节原样保留 |
| 整个文件 | ≤ 8 KB；BOM、CRLF 容忍，写回统一 LF |
| 禁止的键 | `agent` / `model` / `profile` / `profileId` / `effort` / `provider` / `sandbox` / 任何 `key` / `token` / `secret` 类键：拒绝并说明「用哪家在 Agent 分工里绑，不写进文件」 |

坏文件不连累别人：那位专家标「文件有问题：原因」，其他照常。

### 7.3 内置起步专家（Rust 常量 `expert_builtin_list`）

只是模板：点「请进项目」才复制成项目自己的文件，之后随便改。

| id | 名字 | permission | skills | owns | 红线要点 |
|---|---|---|---|---|---|
| `lit` | 文献 | auto | lit-search, lit-notes, lit-watch, bib-check | `papers/` `notes/` `references.bib` | 未读完不写笔记；严禁编造文献；几路同时精读时引文库只由汇总那一路写 |
| `data` | 数据 | auto | data-clean, data-eda, stats-check | `cleaning/` `analysis/` `eda-report.md` | 原始数据只读；数字脚本算；不编造 |
| `figure` | 作图 | auto | figure-forge, schematic-forge, review-figures | `figures/` | 图由脚本生成；不生成冒充实验结果的图 |
| `writer` | 写作 | auto | research-writing, review-writing, proposal-writer, rebuttal-crafter | `manuscript/` | 引用只用 `references.bib` 已有键；无依据标 [待核实]；润色只改表达不改观点 |
| `reviewer` | 审稿人 | discuss | stats-check, bib-check | （无） | 只读不改；每条意见给文件与位置；不判通过、不打分 |

### 7.4 怎么请专家进来

成员栏「＋」或 Agent 分工「专家」组「＋」：

1. **从内置请进**（§7.3）。
2. **让项目助手起草**：在群里说「帮我请一位做单细胞注释的专家」，项目助手按 WorkBuddy 那样问清「是谁、做什么、不做什么、怎样算交差」后出 `propose_expert` 起草卡（§7.6），你点「存进项目专家」。
3. **从别的项目导入**：列已注册项目的专家，勾选后复制；绑定不跟着走，导进来跟随项目默认。同名问「换个名字 / 覆盖」，覆盖走回收站。
4. **从现成的角色文件导入**：`.claude/agents/*.md`（name / description + 正文）、`.codex/agents/*.toml`（name / description + 指令正文）、Agency Agents 的 `.md`（name / description + 正文）。
   导入时丢掉 `model`、`tools`、`sandbox` 一类字段，起草卡上写明丢了哪些；Codex 文件里沙箱是只读的导成只读专家；字段名以落地时各家官方文档为准。导入同样只出起草卡，你点了才存。

### 7.5 绑定：槽位 `expert:<id>`

- **后端**：`valid_agent_binding_slot` 认 `expert:` 前缀 + 合法 id；只读专家的槽位不能设成写文件的档（拒：「这位专家是只读的，要写文件请先改专家文件」）；可写专家收 `ask / auto / full`。
  删连接的级联清理按「任意槽位」清，天然覆盖 `expert:`（补一条测试钉住）；`expert_delete` 同一命令里清掉槽位。
- **前端**：`project-agents.ts` 加 `expertSlotKey(id)` 与 `resolveExpertLaunch(...)`（与 `resolveStepLaunch` 同构，没绑回落项目默认）。
- **解析塔**（写进 `agent-binding.md`）：**单子上手改 > `expert:<id>` > `step:` > 项目默认**。
- **钉住**：批准那一刻解析出的连接与模型写进目标（`tasks.profile_id` / `model`），专家 id 与文件哈希写进账本；之后改绑定不影响已开的目标，研究记录说得清谁用什么做的。
- **绑哪家**：只读专家用来审阅副本或当研讨成员时能看项目的只有 `INSPECT_AGENTS` 四家，其余家只看材料；当一路「只讨论的目标」无头跑只能是 Claude Code / Codex。
  可写专家绑定弹层里写一行「后台跑时：Codex 只写副本；Claude Code / Grok / agy 会批准全部操作，命令不限在副本里（写回仍要你验收）」，推荐可写专家优先绑 Codex。
- **头像角标**：只读专家头像带「只读」角标；可写专家不带。豆包工作伙伴那种「一眼看出这位能动什么」靠专家卡的「负责的目录」一行。

### 7.6 专家进任务书与履历

目标要求原文（`workOrderGoalText` 之后）加一节，由纯函数 `expertBriefSection(expert, owns, history)` 生成：

```text
## 你在这件事里的岗位：数据
<专家正文：职责 / 红线 / 交差标准>
你负责的目录：cleaning/、analysis/、eda-report.md。别处要改的，在交付说明里写明改了什么、为什么。
你在这个项目里最近做过：11-25「第一批质控」已写回；11-26「批次校正」退回修改过一次。
```

- 叠用：技能 = 单子点名 ∪ 专家 ∪「按任务」带的，去重；红线与「要停下来问的」只加不减，排在科研通则之后，不替代七类必问。
- `owns` 只是声明（§11.4）：文案写「负责」，不写「只准改」。
- **履历**只取账本里这位专家最近 5 路的标题 + 结果（已写回 / 退回修改 / 失败 / 待验收）+ 日期，程序拼，不调 AI 总结；专家卡上同样显示。

### 7.7 项目助手：名册工具与起草专家

- 只读工具 **`expert_roster`**：本项目专家与专家团（id、名字、summary、只读 / 可写、技能、owns、绑定一行、能不能当只读审阅、团的成员与分工）。能力清单（`assistant-capabilities.ts`）同步多一块。
- 提议工具 **`propose_expert`**（每轮最多 2 张，写进 `AssistantProposalsDto.experts`）：`{ id?, replaces?, fromBuiltin?, importedFrom?, name, summary, permission, skills, owns, icon?, body }`。
  校验与文件解析同一套，不合格把原因回给项目助手让它改。`ExpertProposalCard` 显示渲染后的文件（改已有专家时显示差异），你点「存进项目专家」才调 `expert_save`；存完提示「去给它绑连接」。动作分级 `save_expert` = tap。

## 8. 专家团

### 8.1 文件与格式

位置：项目根 `.ccode/teams/<id>.md`，同专家文件的读写口径。

```markdown
---
name: 数据组
summary: 数据清洗、作图与复核
members: [data, figure, reviewer]
finisher: writer
reviewer: reviewer
---

先由「数据」按批次分几路清洗；「作图」等对应那一路写回后再开；
每路交付后建议请「审稿人」看一遍；需要出报告时最后一路交给「写作」。
```

| 字段 | 规则 |
|---|---|
| `name` / `summary` | 同专家；不与专家重名 |
| `members` | 2–6 位本项目专家 id；不在名册里的标「团里的 X 不在了」，召唤时跳过并写进卡片 |
| `finisher` | 可省；汇总那一路默认交给谁，可以不在 `members` 里（如上例的写作）但必须是项目专家 |
| `reviewer` | 可省；必须是只读专家；每路交付后汇报卡上的「请审稿人看一遍」默认点他 |
| 正文 | ≤ 1000 字分工习惯，原样交给项目助手；不是脚本，项目助手照着排、你在卡片上看 |

### 8.2 内置起步专家团

| id | 名字 | members | finisher | reviewer | 分工要点 |
|---|---|---|---|---|---|
| `review-team` | 综述组 | lit, writer, reviewer | writer | reviewer | 文献按主题分几路精读；写作最后汇总成稿；引文库只由汇总那一路写 |
| `data-team` | 数据组 | data, figure, reviewer | writer | reviewer | 数据按批次分路；作图等数据写回再开 |
| `rebuttal-team` | 返修组 | writer, lit, reviewer | writer | reviewer | 审稿意见按条分路：补文献的给文献、改稿的给写作，最后写作出回复信 |

请进专家团时，缺的成员一并从内置请进（卡片列出会新建哪几位）。

### 8.3 召唤

`@专家团 + 一句话` → 项目助手这一轮的上下文多一段：团的成员、分工正文、各位的履历一行。它照常看项目、问清楚，再出 `propose_work_batch`（带 `team`）。
校验时各路的 `expert` 必须在团的 `members` ∪ `finisher` 里（§10.2）。

## 9. 账本与线程（P0）

### 9.1 表

新模块 `src-tauri/src/work_batch.rs`，`ensure_schema` 由 `runs::ensure_schema` 末尾调（同 `goal_storage`）。

```sql
CREATE TABLE IF NOT EXISTS work_batches (
  id TEXT PRIMARY KEY,
  project_root TEXT NOT NULL,
  project_id TEXT,
  title TEXT NOT NULL,
  basis TEXT NOT NULL DEFAULT '',        -- 按什么拆（拆分是科研判断时必写；单路可空）
  team_id TEXT,                          -- 召唤的专家团（快照 id）
  auto_next INTEGER NOT NULL DEFAULT 0,  -- 批准时勾了「前几路都写回后自动开汇总那一路」
  source TEXT NOT NULL,                  -- assistant | split（P0–P1 过渡期旧拆分入口仍写）
  assistant_turn_at TEXT,                -- 来自项目助手哪一轮问答
  created_at TEXT NOT NULL,
  reported_at TEXT,                      -- 收场汇报写过（只写一次）
  closed_at TEXT                         -- 收起
);
CREATE TABLE IF NOT EXISTS work_batch_lanes (
  batch_id TEXT NOT NULL,
  lane_key TEXT NOT NULL,                -- 批次内短键 [a-z0-9-]{1,12}
  seq INTEGER NOT NULL,
  name TEXT NOT NULL,
  task_id TEXT NOT NULL,                 -- 一路 = 一条目标
  expert_id TEXT,
  expert_rev TEXT,                       -- 批准时专家文件内容 SHA-256 前 12 位
  depends_on TEXT NOT NULL DEFAULT '[]', -- 同批 lane_key 数组
  run_mode TEXT NOT NULL DEFAULT 'headless', -- headless | terminal
  owns TEXT NOT NULL DEFAULT '[]',
  launch_note TEXT NOT NULL DEFAULT '',  -- 开没开起来、为什么退回终端、是不是按预授权自动开的
  PRIMARY KEY (batch_id, lane_key)
);
CREATE TABLE IF NOT EXISTS work_lane_msgs (
  id TEXT PRIMARY KEY,
  batch_id TEXT NOT NULL,
  lane_key TEXT NOT NULL,
  at TEXT NOT NULL,
  text TEXT NOT NULL,                    -- 你对这一路插的话，进库前脱敏
  delivered_at TEXT,                     -- 空 = 还没送到（后台那一路，等退回修改时带上）
  delivered_via TEXT                     -- mail | rework
);
CREATE INDEX IF NOT EXISTS idx_batch_lanes_task ON work_batch_lanes(task_id);
CREATE INDEX IF NOT EXISTS idx_batch_lanes_expert ON work_batch_lanes(expert_id);
CREATE INDEX IF NOT EXISTS idx_batches_project ON work_batches(project_root, created_at);
```

只存「批准那一刻定下的事」和你说的话，**状态一律现算**。没收起的全留；收起的每项目留最近 50 件，更早的删批次行（目标不受影响）。

### 9.2 状态派生（纯函数 `derive_lane_state`，前后端同口径，Rust 为准）

| 状态 | 条件 | 显示 |
|---|---|---|
| `waiting` | 目标 `pending`、有依赖、依赖里有没写回的且没有失败的 | 等第 a、b 路 |
| `ready` | 目标 `pending`、依赖全部已写回 | 可以开了 |
| `blocked` | 目标 `pending`、依赖里有失败 / 停了 / 归档 / 找不到 | 前面那路没做成 |
| `queued` / `running` | 同目标 | 排队中 / 在做 |
| `review` | `pending_review` | 待验收 |
| `adopted` | `completed` | 已写回 |
| `failed` / `stopped` | 同目标；最近 Run 带连接问题标记时加 `rateLimited` | 失败（撞额度，可重开） |
| `gone` | 目标被删或归档 | 目标不在了 |

线程状态：有路在 `queued/running` → `live`；开了的路都收场 → `settled`；全部 `adopted/gone` → `done`；任一 `failed/stopped/blocked/rateLimited` → 加 `attention`。

**系统消息**同样现算：开工 / 收场取 Run 的起止时间，待验收 / 写回取目标的状态变化时间，撞文件与越界取 §11.3–11.4 的判定；拿不到时间戳的只显示当前状态，不补造时间。

### 9.3 命令与只读工具（全部 `async fn` + `spawn_blocking`）

- `work_batch_create(projectRoot, input)`：一个事务里建各路目标（复用 runs 建目标的同一函数，钉住连接与模型）与账本行，返回各路 `taskId`。P0 先给旧拆分入口与单张派活单用。
- `work_batch_lane_note` / `work_batch_list(projectRoot, includeClosed)` / `work_batch_get(batchId)`（带现算状态与系统消息）/ `work_batch_close`。
- `work_lane_msg_add(batchId, laneKey, text)` / `work_lane_msgs_take(batchId, laneKey)`（退回修改时取走没送到的话、记 `delivered_at`）。
- 项目助手 MCP 加只读工具 **`batch_status`**（可选 `batchId`，默认只给没收起的），`project_overview` 加一行「在办的事」；手机工作台概览、调度台、桌宠读同一函数。
- **单张派活单派新目标**也写账本（一路的线程），`DispatchRecordDto` 加 `batchId`；派活回音（`assistant-echo-watch.ts` / `assistant_echo`）对有 `batchId` 的改读账本，交给某一步的照旧。
- 项目助手问答 `AssistantTurnDto` 加可选 `threadId`：在线程里问的那几轮带上它，主流里折叠成「在『三批质控』里问了 2 句」，线程里展开。

### 9.4 旧 localStorage

不迁移：读到 `ccode.splitBatch.*` 直接删，`split-batch.ts` 与测试一并删除（`batchProgress` 的文案口径搬进 `src/work-batch.ts`）。

## 10. 派活与开跑（P1 单路点名专家，P2 多路与专家团）

### 10.1 提议工具

- **单路**：现有 `propose_work_order` 加可选 `expert`（只对派新目标有效）。
- **多路**：新 `propose_work_batch`：

```json
{
  "title": "≤40 字",
  "basis": "按什么拆，≤400 字",
  "team": "可省：召唤的专家团 id",
  "autoNext": false,
  "lanes": [
    { "key": "a", "expert": "data", "runMode": "headless", "dependsOn": [], "owns": [],
      "order": { "title": "…", "task": "…", "inputs": ["…"], "deliver": "…", "done": "…",
                 "basedOn": "…", "skills": ["…"], "assumptions": "…", "mustAsk": "…" } }
  ]
}
```

`order` 是派活单 v2 的新目标字段（不收 `target` / `step` / `schedule`）；`owns` 省了取专家的；`runMode` 缺省 `headless`；`autoNext` 只是草稿默认值，卡片上你说了算。与 `work_order` / `rework_order` 本轮互斥。

### 10.2 校验（Rust，不合格把原因回给项目助手）

- 编程项目拒。2–6 路；超过 4 路接受但卡片提醒。**每一路都是新目标**；交给某一步的活仍用单张派活单，能按数据机械切的（几篇文献、几个数据集）提示改用模板的分路（`fan_out`）。
- `key` 唯一；`dependsOn` 只指同批、不指自己、不成环、**依赖只一层**、至少一路没有依赖。
- `expert` 必须在名册里；带 `team` 时必须在团的 `members` ∪ `finisher` 里。不在就回可用 id。
- 路径按 `sanitize_rel_path` 清洗；几路 `owns` 交叠时接受但返回提醒。

### 10.3 派活卡 `WorkBatchCard`（单路就是现有 `WorkOrderCard` 多一栏专家）

- **头**：标题、按什么拆、召唤的专家团、「N 路同时开、M 路等前面，用到 K 条连接」。
- **每路一行**：名字 · 专家头像 · 实际连接与模型（带来源：专属 / 项目默认 / 本单改过）· 后台 / 终端 · 等第几路 · 负责的目录；点开即 `WorkOrderCard` 编辑态。
- **拦下**：解析不出连接；只读的一路无头但绑的不是 Claude Code / Codex；隔离输入超预算（`task_input_estimate`）。
- **提醒**：负责的目录交叠；超过 4 路；同一条连接同时跑的路数（含已在跑的，跨项目一起数）≥ 3；某路没写怎样算做完；可写的一路后台跑且绑的不是 Codex（一行写明「会批准全部操作，命令不限在副本里」）。
- **勾选**：每路前一个勾，勾掉的不开；底部「前几路都写回后自动开汇总那一路」（默认取草稿的 `autoNext`，草稿没写就不勾）。
- **按钮**：批准开跑 / 让它改（意见连同草稿发给项目助手重写）/ 不做了。动作分级：单路 = tap（同现状）；多路 `approve_batch` = desktop（手机上只显示摘要「请在电脑上批准」）。

### 10.4 批准后（`assistant-batch.ts approveWorkBatch`）

1. 每路解析出连接与模型（纯函数 `resolveLaneLaunch`）；目标要求 = `workOrderGoalText(order)` + `expertBriefSection`。
2. `work_batch_create` 一个事务建目标与账本行。
3. 没有依赖的路逐个开：`prepareGoalRun` → 后台且这家能无头 → `task_run_headless`；否则开终端并把原因记进 `launch_note`（如「Qwen 不能无头写文件，改在终端里跑」）。
4. 有依赖的路只建目标、不开。勾了自动开的：依赖全部写回时（你点验收那一刻 + 回音巡视兜底，Mesa 开着才会开）自动开，`launch_note` 记「前几路都写回了，按你批准时的勾选自动开了」；依赖里有失败的不自动开，走 §11.5。

### 10.5 运行方式

- **后台（默认）**：不卡信任菜单、手机看得到进度、以后能交给常驻后端；代价是中途插话送不进去（场景 D 的口径），卡片和线程写明。绑定里的 `ask / auto` 只对终端那几路有意义。
- **终端**：要中途插话的那一路在卡片上切成终端；照旧能互相看一眼、留话（`RELAY_CAP` 不变），线程里 @ 它就是留话。
- **撞额度**：无头 Run 收尾时按 `conn-issue.ts` 同一套规则认退出输出里的额度 / 限流错误（Rust 侧镜像一份纯函数，进 code-structure 双端镜像），记事件 `run.conn_issue`，这一路标「撞额度，可重开」，不静默。
- **不排队**：同连接超阈值只提醒，不自动把后几路排到前一路结束再开（开工时机由你定）。

### 10.6 「拆成几个目标同时做」收口（P2）

- 工作台那一行改成：写一句要做什么 → 打开项目群，输入框预填「把这件事拆成几路同时做：……」并发出。
- 删除：`split_plan.rs`、`split-plan.ts`、`split-draft.ts` 里只服务拆分的部分（`projectDefaultProfile` 搬到 `project-agents.ts`）、`SplitPlanDialog.tsx`、`suggest_actions` 的 `split`。老项目 `.ccode/split-plans/` 留底文件不动。
- **第二档不做文本兜底**：项目助手用的不是 Claude Code / Codex 时，@ 专家团与「派给他们做」置灰，写「多路派活要项目助手用 Claude Code 或 Codex 的连接」并带去 Agent 分工；单路派活照旧能用。

## 11. 收尾（P3）

### 11.1 什么时候出汇报卡

回音巡视加线程：线程第一次到 `settled`，或任一路到 `failed / stopped / rateLimited / blocked`，在线程里出汇报卡、主流里那张线程卡更新、进调度台，按已有里程碑通知推到手机 / 飞书。不调 AI、不花钱。

### 11.2 卡片内容（`work_batch_report(batchId)` 现算）

| 每路 | 来源 |
|---|---|
| 状态 | §9.2 |
| 改了哪些文件（数量、前 30 个） | `changed_files_of`；已写回的取 `tasks.adopted_paths` |
| 和哪几路改了同一个文件（红） | §11.3 |
| 越出负责目录的文件（黄） | §11.4 |
| 核验三档计数 | 副本 `.ccode/checks/*.jsonl`（同 `peek runs`） |
| 写回会被拦的文件 | 采纳三向判定的只读预演（§11.3） |
| 审稿人看过几处 | §11.7 的事件 |

卡底固定一句：「只查同一个文件；不同文件之间的逻辑冲突查不出来，靠汇总那一路和核验。」

### 11.3 撞文件

1. 每路取改动集合（修改 ∪ 新增，去掉 `.ccode/`），路径一律 `paths::path_key` 归一。
2. 建 `path_key → 改它的路` 的表，两路以上的标红。**有依赖关系的两路不算撞**，显示灰色「接着改」。
3. **写回预演**：从 `task_review.rs check_adoption` 抽出只读预演（不加采纳锁、不写文件），列出「项目里这个文件在这一路开工后变了，写回会被拦」。兜底仍是采纳时的三向判定。

### 11.4 越界

负责范围 = 批准时的 `owns` ∪ 交付物里写到的路径（`artifactPaths(order.deliver)`），`owns` 为空不查；`dir/` 按前缀、`*` 不跨 `/`、`**` 跨段，比较前 `path_key`。范围外的标黄，只提示不拦。

### 11.5 接棒与前置失败

| 情况 | 卡片按钮（都要你点） |
|---|---|
| 都齐了 | **开汇总这一路**（勾了预授权的已自动开，这里显示「已开」）：整仓复制拿到写回后的项目根，任务书末尾加「前面几路已写回：<名字>：<路径>」 |
| 有缺、其余齐了 | **只用已写回的 N 路开汇总**（任务书写明缺哪路、相关部分跳过并在交付说明里写明）/ **重开第 x 路**（`resumeDispatchedGoal`，可先换专家或连接）/ **继续等** |
| 还有在等的 | 「等你验收第 x 路」，带去验收 |

「开汇总」「重开」动作分级 = tap。

### 11.6 一起验收与程序提醒

- **一起验收**：汇报卡上「一起验收全绿的 N 路」。全绿 = 待验收、不和别的路（非依赖关系）撞文件、没越界、核验没有没过的、写回预演不拦。
  点了先弹确认（列出各路与文件数），然后逐路调 `task_adopt_outputs`，每路照旧过三向判定；某路被拦就停在那里，已写回的不回滚，卡片写清停在哪。动作分级同单路验收。
- **程序提醒**（系统消息 + 等你的事 + 收件箱，同一状态只提醒一次）：某路待验收超过 24 小时；某路撞额度停了；汇总那一路可以开了；前置有一路没做成。不调 AI。

### 11.7 审稿人看一遍还没写回的副本

- **入口**：汇报卡上待验收那一路的「请审稿人看一遍 ▾」（召唤的专家团有 `reviewer` 时默认点他）、目标验收弹层同一个按钮。只列只读且绑定落在 `INSPECT_AGENTS` 四家的专家，其余置灰写原因。
- **调用链**：`invoke("expert_review_goal", { projectRoot, taskId, expertId })` → Rust（`async` + `spawn_blocking`）：副本必须还在 → 解析绑定 → 校验四家 →
  提示词 = 专家正文 + 这一路「怎样算做完」+ 改动文件清单 +「只列值得人看的地方（文件、位置、为什么），不判通过、不打分，一处一行」→ `ai::ai_inspect_readonly(project_root = 这一路的隔离副本)` →
  按行解析成条目 → 记在这一路 Run 上的事件 `expert.review`（专家 id、文件哈希、Agent、模型、条目、花费，出 Rust 前脱敏）→ 线程里出一条专家消息。
- **不写进副本**：结论只作「待你判断」，不进核验通过、不替你采纳。

## 12. 研讨进群（P4）

- **成员可以是专家**：`consult_create` 的 `MemberInput` 加可选 `expertId`；Rust 按专家绑定解析连接与模型（同 §7.5），成员显示名 = 专家名、图标 = 专家头像 + 模型族小角标，
  该成员的开场提示词在现有口径前加专家正文（岗位、红线）。研讨照旧只读：可写专家在研讨里同样只读。能不能看项目仍看外壳是否在 `INSPECT_AGENTS`。专家与普通「按连接选」的成员可以混着来。
- **同族提示**：两位专家落在同一模型族时，发起前一行提示「两位都用 Claude，答案可能相近」，不拦。
- **一位成员**：只在项目群里点名一位专家时允许（`MIN_MEMBERS` 对这种来源放到 1，交叉轮强制 0，追问与 @ 接力照旧）。发起弹层与其它入口仍至少两位。
- **群里显示**：项目群主流按时间并入本项目的研讨记录（读现有研讨列表），一场研讨一张研讨卡；点开进研讨页。随手聊里的研讨不进任何项目群。
- 研讨结论「记进项目知识」「起草派活单」「带回商量」「加进退回意见」都不变。

## 13. 定时职责（P4）

- 定时任务可以点名一位专家：用这位专家的绑定与岗位说明跑，结果在项目群里开一个线程（「文献监控 · 12-01 那一次」），专家卡履历里记一条。
- 建定时任务仍是你建、你批准（项目助手可以起草带 `schedule` 的派活单并点名专家，同现有 `OrderScheduleRow`）；定时隔离、事件规则口径不变（`agent-workbench.md`「定时隔离」）。
- 这是本稿里唯一的「主动」：到点干的是你批准过的那件事，不是 AI 自己找活。

## 14. 不做

- AI 不经批准自己拆、自己开、自己合；AI 按职责自己找活；AI 自动给某路换专家或模型。
- 层级（组长之上再有总管、专家之间互相派活）；专家之间私聊；AI 之间不封顶的接力。
- 自动调 AI 写进度、写汇报、写履历；让 AI 手写进度文件当真相；AI 打分、排名、投票。
- 全局专家库（先项目级，用顺了再议）；专家 / 专家团文件里写连接、模型、密钥、完全访问。
- 共用登录态的云电脑；花费上限；同一连接自动排队。
- 编程项目的项目群专家与多路派活。
- 检测不同文件之间的逻辑冲突。

## 15. 分期、改动面与测试

| 期 | 内容 | 后端 | 前端 | 测试 |
|---|---|---|---|---|
| P0 账本与线程 | 账本表；单张派活单与旧拆分入口写账本；回音读账本；群里出线程卡与线程页；`batch_status` | 新 `work_batch.rs`（表、create / list / get / close / lane_note / lane_msgs、`derive_lane_state`、系统消息现算）；`runs.rs` 调 schema；`lib.rs` 注册；`assistant_state.rs` 概览；`assistant_mcp.rs` 加 `batch_status`；`project_assistant.rs` 的 `DispatchRecordDto.batchId`、`AssistantTurnDto.threadId`；`mobile_workbench.rs` 读账本 | 新 `work-batch.ts`；`ThreadCard.tsx`、`ThreadView.tsx`；`ProjectAssistantPanel` 主流插线程卡、「在办」胶囊；`assistant-echo-watch.ts` 认 `batchId`；`SplitPlanDialog` / `SplitPlanRow` 改写账本；删 `split-batch.ts` | cargo `work_batch::`（各状态派生、依赖缺 / 齐、清理、事务回滚、系统消息时间戳缺失）；`tests/work-batch.test.ts`、线程卡 UI 测试；删 `split-batch.test.ts` |
| P1 专家 | 专家文件、内置模板、绑定槽、成员栏与专家卡、起草与导入、单路点名专家、@ 一位可写专家「派给他做」、履历 | 新 `experts.rs`（解析 / 校验 / list / save / delete / import / builtin / 外部格式转换）；`projects.rs` 槽位与权限档；`assistant_mcp.rs` 加 `expert_roster`、`propose_expert`，`propose_work_order` 加 `expert` | 新 `experts.ts`（`expertSlotKey`、`resolveExpertLaunch`、`expertBriefSection`、履历文案）；`MemberBar.tsx`、`ExpertCard.tsx`、`ExpertProposalCard.tsx`、Agent 分工「专家」组；`assistant-ops.ts` 加 `save_expert`；输入框 @ 菜单与发送按钮（单个可写专家） | cargo `experts::`（禁止键、`full` 拒、超长、坏文件、CRLF、三种外部格式样本）、槽位与删连接级联、提议校验；`experts.test.ts`、`project-agents.test.ts` 补解析塔、成员栏 UI 测试 |
| P2 多路与专家团 | `propose_work_batch`、派活卡、专家团文件与模板、@ 多位 / 专家团、预授权自动开、对某一路插话、拆分方案退役 | `assistant_mcp.rs` 加 `propose_work_batch`；`work_batch_create` 建多路目标；新 `teams.rs`；无头输出认连接问题（Rust 镜像 `conn-issue`）；删 `split_plan.rs` | 新 `assistant-batch.ts`（`resolveLaneLaunch`、`batchIssues`、`approveWorkBatch`、自动开判定）、`WorkBatchCard.tsx`；`assistant-ops.ts` 加 `approve_batch`；@ 菜单补多位与专家团；线程里 @ 某一路；`SplitPlanRow` 改预填；删 `split-plan.ts`、`SplitPlanDialog.tsx` | cargo 提议校验（成环、两层依赖、未知专家、团外专家、编程项目拒）、团文件校验、连接问题镜像样本；`assistant-batch.test.ts`（解析来源、拦下 / 提醒、同连接计数、自动开只在依赖全写回时）、派活卡 UI 测试 |
| P3 收尾 | 汇报卡、撞文件、越界、写回预演、一起验收、前置失败分支、审稿人看一遍、程序提醒 | `work_batch_report`；从 `check_adoption` 抽只读预演；`expert_review_goal`；提醒去重 | `WorkBatchReportCard.tsx`；验收弹层「请审稿人看一遍」；一起验收确认与逐路结果 | cargo 撞文件与越界（大小写、Windows 分隔符、`**`、依赖豁免）、写回预演与真采纳一致、审阅不改副本字节；前端一起验收中途被拦、前置失败分支纯函数测试 |
| P4 研讨进群与定时职责 | 研讨成员可以是专家、一位成员、群里研讨卡；定时任务点名专家 | `consult.rs`（`MemberInput.expertId`、一位成员口径、开场提示词加岗位）；`scheduler.rs` 任务带 `expertId` | `consult.ts`、`ConsultStartDialog` 选专家；群里研讨卡；@ 只读专家「请他看看」、@ 几位「请他们研讨」 | cargo 研讨专家成员解析、一位成员交叉轮为 0；研讨卡 UI 测试 |
| 以后 | 常驻后端接管后台各路、手机上批准开跑 | 并入自治路线图第 6 期，先出 §10 决策草案改 architecture §11.5「daemon 化」否决 | | |

**顺序**：P0 → P1 → P2 → P3 依次做（都改 `assistant_mcp.rs` / `assistant_state.rs` / `ProjectAssistantPanel.tsx`，不要两个会话同时改）；P4 的 `consult.rs` 部分可以与 P3 并行，群里研讨卡等 P3 合进去再做。
改 Tauri 命令签名与共用 DTO 的那几期按 AGENTS.md 跑三样全量基线。改 `src-tauri` 前确认用户没有在跑的会话（会重启 Mesa Dev）。

## 16. 验收（每期在真实项目副本上用真 CLI 跑，按「动真实数据先干跑」）

- **P0**：旧入口批准三路 → 重启 Mesa Dev 后线程还在；项目助手问「这件事到哪了」用 `batch_status` 答对；单张派活单派新目标后群里出线程卡、跑完回音照旧；手机工作台看得到。
- **P1**：请进「数据」、绑 Codex 某模型；删掉那条连接后槽位被清、专家卡写「跟随项目默认」；在群里让项目助手起草一位专家并存；导入一个 `.claude/agents/*.md` 和一个 Agency Agents 文件，`model` 被丢且卡片写明；
  手写 `model:` 或 `permission: full` 的文件被拒；「@数据 …」→ 派活卡上专家与连接来源正确，任务书里有岗位一节和履历，目标钉住了专家的连接。
- **P2**：「@数据组 三批数据质控再汇总」→ 3 + 1 路，三路分别交给 Codex / Claude Code / Kimi 绑定的专家；批准时勾自动开 → 三路逐个验收后第四路自动开、`launch_note` 写明；
  某位专家绑 Qwen 时那一路自动改终端并写原因；同一连接 4 路出提醒；后台那一路 @ 插话显示「等交付后带上」，退回修改时这句进了任务书；编程项目被拒；项目助手用 Kimi 时专家团置灰并给说明。
- **P3**：三路收场出汇报卡且没有记 AI 花费；故意让两路改同一文件 → 标红，先写回一路后另一路的写回预演与真采纳都拦；越界标黄；一起验收中途有一路被拦 → 停在那里、前面的不回滚；
  让一路失败 → 三个按钮可用；审稿人（Claude Code）看一路副本 → 条目都是待你判断，副本文件哈希前后一致，Run 上有 `expert.review`；待验收超过 24 小时出一次提醒、不重复。
- **P4**：「@审稿人 @作图 …」开出两位专家的研讨，各自用绑定的连接、开场带岗位；「@审稿人 这段写得怎么样」开出一位成员的研讨；两位同族时出提示；定时任务点名「文献」后结果在群里开线程。
- 每期都列「未验」：Windows 真机、Grok / agy 当专家、手机端各按钮。

## 17. 拍板清单

| # | 事项 | 建议 |
|---|---|---|
| 1 | 名字：项目群（不用「课题组」）、专家、专家团；项目群就是升级后的项目助手抽屉，不另开页面 | 采纳 |
| 2 | 专家文件 `.ccode/experts/`、专家团文件 `.ccode/teams/`，跟着项目走、只从项目根读 | 采纳 |
| 3 | 文件里不许写模型、账号、`full`；完全访问只能在绑定里选并二次确认 | 采纳 |
| 4 | 发送按钮按 @ 的对象决定「请他看看 / 请他们研讨 / 派给…」，不让 AI 猜是问还是做 | 采纳 |
| 5 | 线程里的事实全部现算，只存批准时定下的事和你说的话 | 采纳 |
| 6 | 研讨成员可以是专家（推翻 2026-11-11「按模型族」）；项目群里点名一位专家时允许一位成员 | 采纳 |
| 7 | 项目里的研讨进项目群成为线程，研讨页保留为详情页；随手聊里的研讨不变 | 采纳 |
| 8 | 接棒可预授权：勾了「前几路都写回后自动开汇总那一路」才自动开，默认不勾 | 采纳 |
| 9 | 全绿的几路可以一起验收，每路照旧过三向判定，被拦就停 | 采纳 |
| 10 | 默认后台跑；要中途插话的那一路切终端；后台那一路的插话等退回修改时带上 | 采纳 |
| 11 | 可写专家后台跑时逐路写明风险，推荐优先绑 Codex；不强制 | 采纳 |
| 12 | 内置 5 位专家（文献、数据、作图、写作、审稿人）与 3 个专家团（综述组、数据组、返修组） | 采纳；你实际课题里常用的岗位可以再加 |
| 13 | 履历从账本现算，进专家卡和任务书，最近 5 条 | 采纳 |
| 14 | 程序提醒：待验收超过 24 小时、撞额度、可以开汇总、前置失败，同一状态只提醒一次 | 采纳 |
| 15 | 定时任务可以点名专家，是唯一的「主动」 | 采纳 |
| 16 | 多路派活与专家团只在项目助手用 Claude Code / Codex 时可用，第二档不做文本兜底 | 采纳；代价：项目助手用别家的项目要换连接 |
| 17 | 多路整批批准只在桌面；单路、开汇总、重开为 tap | 采纳 |
| 18 | 同连接并发 ≥ 3 只提醒，不自动排队；不加花费上限 | 采纳 |
| 19 | 撤掉拆分方案整套；旧 localStorage 批次不迁移 | 采纳 |
| 20 | 审稿人结论记在 Run 事件上，不写进副本、不进核验通过 | 采纳 |
| 21 | 编程项目 v1 不出现专家与多路派活 | 采纳 |
| 22 | 按 P0 → P1 → P2 → P3 → P4 做；常驻后端随自治路线图第 6 期 | 采纳 |

拍板后要改写的既有条文（各记 architecture §10 一条）：
- `docs/design-group-consult.md` 与 `pipeline.md`「研讨」：成员可以是专家、一位成员、进项目群；`product-decisions.md` §一「研讨」一条同步。
- `docs/design-assistant-intake.md` §3.7「不做自动链式调度」（加预授权例外）与 §7「单子不挑模型」（细化为「单子只点名专家，专家绑定由人配」）。
- `docs/design-project-coordination.md` §11「拆成几路做」入口（由多路派活单取代）。

## 18. 落地后要同步的文档

- `docs/guide/user-guide.md`：项目助手一章改写为项目群（成员栏、线程、@ 与发送按钮、系统消息）；Agent 分工加「专家」；研讨加「点名专家」；定时任务加「交给哪位专家」；改写「拆成几个目标同时做」；§14.1 加「项目群」「专家」「专家团」。
- `CHANGELOG.md` 未发布段；`docs/conventions/agent-binding.md`（槽位白名单、解析塔）；`docs/conventions/pipeline.md`「项目助手接活」「研讨」与 `agent-workbench.md`「项目内协作」；
  `docs/code-structure.md`（新文件、删文件、`conn-issue` 双端镜像）；`docs/conventions/product-decisions.md` 与 architecture §10（拍板条目）。

## 19. 待定（2026-11-27 讨论，未拍板；执行前逐条取舍）

用户：「以上讨论的建议你都可以先记着，等最终要执行的时候看看哪些可以用得上」。本节不改前文，执行时再决定并进哪一节。

### 19.1 重读后的六处修改建议

1. **交付时专家开口**：一路交付时，把专家自己写的交付说明作为他的一条发言放进线程，下面紧跟一行 Mesa 核对（「他说做完了 · Mesa 核对：改了 3 个文件，核验 1 条没过」）。不多调 AI；自报与核对并排，对上 §1.3「自报不等于做完」。
2. **专家越用越懂**：退回修改或验收时写了意见，项目助手可起草专家文件改稿卡（`propose_expert` 带 `replaces`，给红线 / 交差标准加一条），人点才改。不做专家常驻会话（每路在不同副本、上下文越滚越长、额度翻倍）。
3. **后台默认按绑定**：绑 Codex 的路默认后台；其余家默认终端（按绑定的 `ask / auto`），要后台人自己切。依据：`agent_specs.rs headless_write_cap` 注明 Claude Code / Grok / agy 无头「自动批准全部工具，不限课题目录」，自治路线图期 3 记「目标无头运行仍全权限」（§7.5、§10.3 原写「只在副本里」，已更正）。
4. **@ 之后并排两个按钮**「请他看看」「派给他做」，不用会变的发送按钮加下拉；只读专家只出前一个。
5. **多路线程页在主区打开**（同研讨页），抽屉里只放线程卡：340px 放不下每路「名字 · 专家 · 连接与模型 · 后台 / 终端 · 状态」。
6. **P0 不动旧拆分**：只让单张派活单写账本，旧拆分原样留到 P2 删；多路账本逻辑先用 cargo 测试钉住。

另一条待拍板：专家团上加「每路交付后自动请审稿人看一遍」预授权勾（只读、花钱少、默认不勾，同「自动开汇总那一路」一级）。倾向 P3 做；与「不自动调 AI」相冲，由用户定。

### 19.2 流程项目：步骤负责人（用户 2026-11-27 提出，讨论中）

用户原意：科研流程每个步骤是一个工作区，每步有一位专家掌控这一步，有需求只跟他说；步骤之间的专家能互相沟通，或在群里跟项目助手说一句；
补什么文献、补读什么精读笔记不用人来协调、点很多按钮，由专家自己做，人只负责审阅结果。与本稿 §3.1 第 2 条、§6.3「交给某一步的派活不进账本」、§14「专家之间私聊」相反，需重新拍板。

讨论中的方向：

- **步骤即岗位**：流程项目的成员栏 = 各步骤负责人 + 审稿人。步骤已有工作区、可续的对话、任务书、技能与 `step:` 槽，负责人只是给它名字和头像；一套流程模板就是一个预先组好的专家团。§7 的独立专家退到流程外的目标与跨步骤的审稿人。
- **跟他说就行**：@ 某步负责人 + 一句话 = 交给这一步。人自己写的话即批准，不再出起草卡；走现有 `sendToWorkspace`（先并入最新、AI 在忙就留话）。
- **负责人之间沟通分两种**：问事、告知（不动文件）走现有项目内传话（`mesa_helper tell`，`RELAY_CAP`=4）与看一眼，进群显示、可撤回；要对方干活（补检、补读、重跑）走补料单，由步骤 AI 自己起草（现在任务书只让它写进报告、提醒人点）。
- **事前授权、事后核验**（自治路线图 §0、原则 5：保存进项目仍由人点，只是次数变少、粒度变粗）：项目里一张「专家之间可以自己办的事」。
  授权内的单自动发出，群里开线程写明「按你的授权自动发出」，随时可停。**默认值与封顶用户 2026-11-27 「先这样」定**（随整份方案拍板时再进 `product-decisions.md` 与 architecture §10）：

  | 档 | 事 | 谁会发起 | 理由 |
  |---|---|---|---|
  | 自己办（做完照常等你审） | 补检文献 | 精读 / 大纲 / 初稿负责人；或人在群里跟项目助手说 | 只追加新篇，已纳入的不重筛、不改判定（综述回路「增量不重做」） |
  | 自己办 | 补读、补写精读笔记 | 同上 | 只读点名的几篇，已有笔记不重写 |
  | 自己办 | 人保存后下游跟进 | Mesa | 现有补料链即如此 |
  | 自己办 | 问事、告知（不改文件） | 任一负责人 | 同一对来回 `RELAY_CAP`=4 照旧 |
  | 自己办 | 定稿重跑核对与渲染 | 定稿负责人 | 机械活，不改内容 |
  | 要你点（默认不勾，人可改成自己办） | 退回去改大纲 | 初稿负责人 | 框架是人一问一答定的 |
  | 要你点 | 退回去改初稿 | 定稿负责人、审稿人 | 会改论述 |
  | 要你点 | 重出分析的数和图 | 初稿负责人 | 结论里的数会变 |
  | 要你点 | 改清洗规则 | 分析负责人 | 从原始数据重跑，下游的数全变 |
  | 永远要你点（清单不给勾） | 重跑实验 | — | 费时费钱；同现有 `chainDefaultOff` |
  | 永远要你点 | 改研究设计 | — | 不为结果改主指标 |
  | 谁都不能 | 改纳入 / 排除判定、重写人确认过的大纲段落、保存进项目、扩大这张清单 | — | — |

  封顶：一件事最多牵动 4 步；每项目每天最多自动发 3 张单，超出的进「等你的事」；每项目同一时间只有 1 件自动的事在办（两件会抢同几步）；
  一件事收场前，牵动到的负责人不再自动发新单（防两步互相叫）。
- **审阅粒度（用户 2026-11-27 定：先逐步，再整件）**：
  第一步做 (a) 逐步审——照旧每步审过保存后下一步才开，但这件事的几次审阅收进同一个线程按序点；
  验证过后再做 (b) 整件审——链上下游接在上游没保存的那一轮后面跑完，最后整件审一次，整件收或整件退（上游被退，下游跟着作废），(b) 开工前先做技术验证（步骤工作树能不能接在别的步骤未保存的分支上）。
  本条随整份方案拍板时再进 `product-decisions.md` 与 architecture §10。
- **仍归人**：保存进项目（即审阅结果）、七类必问、越出授权的单、扩大授权、重跑实验。
- **要改写的旧条文**：`pipeline.md`「流程贯通」不做项「步骤间靠留言传话、AI 自己决定回头」与「按大纲的节转回路」不做项「AI 自己发单」（授权内例外）；补料单「人点退回去补才生效」（授权内例外）；本稿 §6.3、§14 对应条。
- **风险**：链式自动发单撞额度；AI 爱喊「不够」→ 篇数照旧由 Mesa 数（`outline-check`），AI 只判够 / 薄，再加每日上限；Mesa 关着链不走（常驻后端前）；目标步骤在忙或有没保存的产出时按现有「两道拦」排着。
