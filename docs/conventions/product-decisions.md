# 产品决策与子系统细则（从 AGENTS.md 拆出）

> 本文档承接从根目录 `AGENTS.md` 拆出的「已确认的产品决策」「子系统实现细则」与「测试/CI/发版细则」，
> 以保证 `AGENTS.md` 始终控制在 24 KB 单文件加载上限以内、不被任何 CLI / Agent 平台截断。
> **按需用关键词 Grep 检索，不要通读全文**；更深层的领域规范以各主题 `docs/conventions/*.md` 为准。

---

## 一、已确认的产品决策（用户拍板，勿擅自更改；细则在所指文件里）

- **对外定位（2026-11-07 用户拍板）**：主线是给研究生和科研人员的 AI 科研工作台（科研流程、出处可查不编造、AI 干活人拍板），十家 CLI 控制台是底层能力；README / 介绍 / 宣传先讲科研，CLI 只在「底下 / 同时也是」一段带过，不作首要卖点。见 `docs/architecture.md` §10 同日条。
- **可选独立定时核心与分轮跟进（2026-11-13）**：默认关闭，只有人已批准的定时任务按原连接/模型/授权续跑；等人退出进程、预约复查限轮数/期限/软预算，坏回执和不明执行不重做，成果仍人工评审。桌面退出不停止核心，更新/卸载先停；不接管普通目标、交互终端和手机窗口循环，不开放公网。细则 `pipeline.md`「分轮跟进与独立后台」。
- **十家 Agent 与展名身份**：应用展示名 **Mesa**（内部身份仍 `ccode`：bundle ID `com.ccode.dev`、项目 `.ccode/`、`~/ccode/`、Codex provider `ccode`/`ccode-<短id>`，禁止把内部路径/安装身份跟着展示名一起改）；十个 agent 全部支持（CodeBuddy Code、Cursor CLI、Grok Build、Antigravity CLI 见 `agent-integration-matrix.md` §7/§8/§9/§9b；grok：MCP 只读不分发、技能强制 copy；「设为全局默认」2026-09-01 起支持，写 `~/.grok/config.toml`；agy：启动生成会话级 `--settings` 文件合入用户自定义模型、仅官方 Google 账号支持「设为全局默认」、MCP/技能/hooks 写 `~/.gemini/config/` 不碰 Gemini CLI 的 `~/.gemini/skills/`、暂不进进程级只读场景）。
- **OpenCode 1.x / 2.x 两版都支持（2026-11-04）**：按 `--version` 大版本分开走（`agents::opencode_v2`），以 2.x 为主、不做共存；2.x 启动与无头调用一律私有服务，禁止连它的共享后台服务（注入的密钥会留在服务里）。细则 `agent-integration-matrix.md` §5「OpenCode 2」行、`safety.md` 旁路条。
- **CLI 支持分级（2026-11-02，2026-11-14 补入 agy）**：一等 Claude Code、Codex、Kimi、Antigravity CLI——新功能（跨厂商复核、分轮续跑、核验接入等）先在这四家做全；其余六家维护级：能启动、能注入连接、能看会话、金丝雀不红，新功能尽力而为，做不到的在界面写明原因（走 `AgentSpec` 能力表，不硬编码；进程级只读仍按能力表单独判定）。不删任何一家。
- **核验与研究记录（2026-11-02）**：核验结果只有通过 / 拦下 / 待你判断三档，要读懂内容的检查永不自动通过、不打总分；Run 事实与核验记录落项目 `.ccode/`（与验收账本同口径不进 git）；不做「降 AI 率」。设计稿 `docs/design-research-moat.md`，细则 `pipeline.md`「核验记录」。
- **少占注意力（2026-11-02）**：人工请求按固定字段写进 `.ccode/help-wanted.md`，收件箱卡片点选即答、经原对话送达；只有七类必须停下来问；「以后同类照此办」写进项目知识「已定 / 不做」，Mesa 不替人自动回答。事件规则只由人写、新建默认只记录、Run 记依据、只开流程外的活、不自动采纳；不做模型路由 / 模型研判。设计稿 `docs/design-attention-dispatch.md`，细则 `pipeline.md`「人工请求」「事件规则」。
- **项目助手（2026-11-04）**：项目里问进度、查报错、问规划、要修复建议只有这一个入口；只解释不动手——不开终端、不派活、不传话、不替人拍板，要动手只给跳到原入口的按钮；问出错原因、接活起草前可在项目里**只读**查看文件（Claude Code / Codex / Kimi Code / Grok Build，进程级只读）。要动手时只起草**派活单**，人点「派出去」才交给那一步的 AI 或另起目标去做（同「AI 提议、人批准一次」，做完照常评审 / 验收）；按后面步骤的新结论回头补 / 改前面的步骤时起草**补料单**，人点「退回去补」才走步骤卡同一条退回补料的路（2026-11-06 流程贯通），项目助手自己永远不写文件。Mesa 自己的后台失败按项目记成出错记录供它判断「是不是 Mesa 的问题」；出错记录与问答记录放配置目录不进项目。连接走 Agent 分工 `assistant` 槽。问「怎么用 Mesa」只翻说明书不读项目记录：**`docs/guide/user-guide.md` 编译期打包进后端供它检索**，改说明书的标题或段首加粗引导句后要跑 `cd src-tauri && cargo test project_assistant`（常问话题的锚点有测试守着）。设计稿 `docs/design-project-assistant.md`。
  - **真只读持久 Agent 重构（2026-11-24）**：撤除前端 17 路拼装 `project-snapshot.ts` 与脆弱路由，项目状态收口到 Rust 唯一真源（`assistant_state.rs` + `assistant_project_brief`）；第一档 CLI（Claude Code / Codex，含其下第三方网关）通过临时 0600 `mesa_helper assistant-mcp`（8 只读 + 4 提议工具，零用户配置污染）运行进程级只读持久会话（`project_assistant_chat`，会话标 `internal`，清空记录/换模型重置），提议落结构化 `turn.proposals` 经 `resolveTurnParts` 供桌面 / 飞书 / 桌宠同口径渲染；其余第二档 CLI 直连 Rust 真源上下文 + 说明书检索回落；全程不直接改文件或跑 shell，仍由用户点击确认卡执行。
  - **接活不补浅层（2026-11-05）**：科研需求不按场景逐个加专门功能（组会、周报、实验规划一类不做专门按钮 / 页面），统一由项目助手按「问 / 做 / 定 / 常做 / 改流程 / 范围外」接住，「做」起草完整任务合同；课题组的具体做法沉淀成任务包与项目知识；内置科研任务在 `builtin-tasks.ts`，不是流程模板。科研通则唯一出处 `RESEARCH_ORDER_RULES`。记录与记忆分开（2026-11-05）：问答记录只丢普通问答、派过活的不丢；记忆只经人点「记进项目知识」；派活回音只进问答与收件箱、不弹窗。细则 `pipeline.md`「项目助手接活」，设计稿 `docs/design-assistant-intake.md`。
  - **界面去噪与移除「换个查法」（2026-11-24 用户拍板）**：窄栏里严禁平铺低频管理钮与内部路由术语——撤掉每轮回答底部的「依据：这个项目的记录 · $花费 · 没答到点上？换个查法」（`retryIntents` 移除；完整依据、翻出轮数、连接与花费收进回答顶部时间戳悬停，底部仅在引用说明书小节时露出可点的「参考说明书」链接）；回答右上角悬停才露极轻 `⋯` 菜单（仅放「复制回答 / 据此起草派活 / 进文件核对或借用只读 Agent 查文件」）；「等你的事」与「现在的情况」合并为顶部唯一可折叠状态条；搜索/筛选（含仅派活）、项目知识、整理与清空统一收进顶栏图标，输入框下面只留模型入口；已有对话后常用问题收进输入框左侧图标按需展开；派活单编辑态核心 4 栏直出、其余 6 栏折进「更多合同项」。
- **科研项目不先套流程（2026-11-08）**：新科研项目默认落在「目标」，注册后不弹选模板；模板只是写整篇综述 / 论文时的可选路线（目标空态「套一整套流程…」、项目设置、编辑器追加），项目助手只指路不代套。新能力（报告规范、模拟审稿等）优先做成技能 / 核验 / 随时能叫的任务，不只塞进某套模板。细则 `pipeline.md` 同名条。（2026-11-30 补，未落地：建项目表单多问一句「要写整篇综述、论文或学位论文吗？」，默认否；选是直接去选模板——不弹选模板、不默认套，见 `docs/design-expert-roster.md` §23 K8。）
- **任务包（2026-11-03）**：用户自定义科研任务打成包（参数、步骤合同、随包技能、核验脚本、可选触发），**不含跑在 Mesa 进程里的代码**；包里的核验判「通过」降为待你判断，只能加必问不能减，改不动隔离 / 评审 / 核验 / 密钥 / 长度预算；不自动推荐或套用；本机自建与 zip 分享放开、公开分发仍暂缓；导入先预览、人确认才装，导入的首次加进项目再确认脚本。旧「我的模板」已并进我的任务、不留两套；内置模板仍在 `pipeline-presets.ts`，「另存为我的版本」记 `based_on`，差异比较前三份步骤一律经后端归一。设计稿 `docs/design-task-packs.md`，细则 `pipeline.md`「任务包」。
- **综述回路（2026-11-05）**：综述前三步可来回走——回头只有「退回补料」（人点才生效）、下游「待跟进」人逐步点、增量不重做、轮次只看不回滚；综述模板精读第一轮综述精读 + 研究论文全部速读（速读表即大局，不标「核心」，要写进正文的由大纲点名精读）；可写点 AI 只给证据不判能不能写；大纲一问一答定框架。设计稿 `docs/design-review-loop.md`，细则 `pipeline.md`「综述回路」。（2026-11-27 项目群拍板：落地后「人点才生效」在授权清单内例外，落地前照旧，见下「项目群与步骤负责人」。）
- **文件版本（2026-11-12）**：人选文件，后续评审保存进项目时内容变了才留版，另可手动留存并备注；不全量自动备份，不改变开工、验收、跟进与同名不覆盖规则。步骤卡只留短入口，内容复用右侧文件栏、选择复用聊天文件树，不另开预览弹窗；查看已有 Git 历史不要求先勾留存。旧版只读、可另存，不替换现稿、不回滚流程。细则 `pipeline.md`「按文件留存版本」。
- **流程贯通（2026-11-06）**：步骤是轮流打磨同几份资料，不是一次过的关卡——任何入口开一轮前先并入项目最新内容，「待跟进」按最后一次并入判（本步保存不算）；从哪一步（含做到一半）、经项目助手说一句都能回头；补料单可勾一条下游链，上一步保存后下一步自动跟进（每步仍评审保存，不自动保存、Mesa 关着不自动开）；在途的补料链在步进器卡底部一行看走到哪（「资料全貌」2026-11-11 撤掉）。设计稿 `docs/design-flow-weave.md`，细则 `pipeline.md`「综述回路」。（2026-11-27 项目群拍板：不做项「步骤间靠留言传话、AI 自己决定回头」落地后在授权清单内例外，落地前照旧。）
- **按大纲的节转回路（2026-11-11）**：补文献以大纲的节为单位——「补文献…」一张单两栏「找新文献 / 精读已有的」，Mesa 拆给检索、精读按序走；从大纲补检来的新篇直接精读；覆盖篇数由 Mesa 按笔记状态数、AI 只判够 / 薄；积累清单可挂节。设计稿 `docs/design-outline-loop.md`，细则 `pipeline.md`「综述回路」。（2026-11-27 项目群拍板：不做项「AI 自己发单」落地后在授权清单内例外，落地前照旧。）
- **项目群与步骤负责人（2026-11-27 拍板，未落地）**：项目助手抽屉升级为项目群；有流程项目里每个步骤的工作区 AI 就是这一步的**负责人**（界面用步骤名），审稿人是唯一不挂步骤的只读成员。
  你 @ 负责人点「交给他做」，你写的话即批准，不出起草卡；「问他一句」只读、答案只进群。负责人之间问事走项目内传话、群里折叠一行；要对方干活用 `mesa_helper rework` 提补料单，
  **单的类由 Mesa 按目标步的步骤类型机械认**，授权清单「负责人可以自己办的事」内的自动发出（默认：补检文献、补读笔记、保存后下游跟进、问事、定稿重跑核对与渲染自己办；退回改大纲 / 初稿、重出分析、改清洗规则要你点；重跑实验、改研究设计永远要你点），
  封顶写在程序里（一件事最多牵动 4 步、每项目每天自动 3 张、同时 1 件、链上负责人再提的单进「等你的事」）。保存进项目仍只由人点：先逐步审，整件审先做技术验证；
  初稿、定稿每轮做完自动请审稿人只读看一遍（不判通过、不打分）；线程从现有补料单、轮次、派活记录现算，不新建项目文件；链只在 Mesa 开着时走。
  无流程项目的独立专家与多路派活以后做。设计稿 `docs/design-expert-roster.md`（§15 拍板清单）。
  **负责人是岗位（2026-11-30）**：用户追问「每个步骤所有操作不变，专家的意义在哪」后改定——负责人对这一步交的东西长期负责；每步一个由 Mesa 管的待办箱（你交代的、别的负责人提的单、上游保存、新全文、核验拦下），
  能一起做的合成一轮、审一次；开工前它带建议来问；交给你前按核验自己改最多两次；交差写三段并通知下游；步骤卡变工位，原按钮收进「我自己来」；授权清单加「保存后自动往下走、新全文自动补读、交前自己改」。
  **项目页群为主（2026-11-30）**：有流程项目页签改为项目群（默认）/ 文件 / 定时任务 / 成员，撤「科研任务」：步进器变项目群顶上的花名册，左栏「要你做的」是全项目唯一一份轮到你的清单（并入原「等你的事」），右栏是群；
  每位负责人一个负责人页（工位 + 私聊：开工前即商量、开工后即交代），私聊里交代的活进群开线程、商量不进；方案研讨改在群里 @ 几位开；「Agent 分工」改名「成员」；
  加专家第一版做只读顾问 + 流程外能动手的专家（单路目标），三种加法（内置挑 / 说一句起草 / 导入）；定时任务挂到成员、结果进它的待办。设计稿 §17。
  **开工聊出来、卡片进对话、按成员绑定（2026-11-30）**：每步开第一轮前负责人在私聊里带建议来问，聊完发开工卡，第一步你点开工、后面没要定的按授权清单直接开；私聊里 @ 人默认「拉进来一起聊」（只读、接话封顶 4 次），研讨要明确点「请他们各自想」；
  执行卡片进对话、一张卡一个对象，「要你做的」改成对话顶上的索引按钮；花名册用步进器画法、点圆圈就地展开工位与私聊。Agent 绑定改为按成员：成员主绑定 + 任务绑定（商量 / 分路 / 定时职责 / 被请进研讨），
  **商量跟随成员绑定，推翻 2026-10-15「商量类不吃步骤绑定」**（落地前照 `agent-binding.md` 现行口径）。设计稿 §20。
  **整体三栏（2026-11-30，借鉴 Orca 与 T3 Code）**：中间始终是对话，右侧工作面板「概况 · 文件 · 改动」，工位进概况（取代同日「点圆圈就地展开」与「要你做的」按钮），「要你」是概况角标；
  侧栏成员行带状态与最后一句、成员下挂轮次与分路、底部「在做 N」与各家 5 小时额度条；聊天层过程折叠、动作行 + 对象胶囊、分路块、定时标记、输入框 `@ / $` 记号与上下文行；
  负责人运行中你发的话默认「排到下一轮」进待办，「插一句」才立即送进当前对话。设计稿 §22。
  **走查卡点（2026-11-30）**：从建项目走到定稿 28 步、14 处卡点，改法按推荐定（设计稿 §23）。其中两条碰旧规则：建项目多问一句是否写整篇（补充上面「科研项目不先套流程」）；授权清单加「撞额度停了，额度恢复后自动重开」，默认关。
  付费墙全文保持手动下（同日用户再定）：Mesa 不代下、不批量打开出版商页面、不经 Zotero / EndNote 批量找全文（用户实测程序代下会被出版商封 IP），只把待获取清单按「必须下 / 建议下 / 可以不下」排序、提醒时机跟大纲走；
  订阅库由检索出检索式、你导出 RIS；负责人来问前先查「已定方向」，已定的不再问。
  **侧栏收紧与执行原则（2026-11-30）**：侧栏一行一个、状态只用 `RunCaret` 四态、只列在做 / 要你 / 没看完的负责人（其余「另外 N 位」）、审稿人顾问不进、不挂子行、项目行用合并光标不加数字、不加「在做」分组与额度条（守 2026-10-24 撤「运行」行）；
  **落地先用 Mesa 现有设计，过时或不合适的才重新设计**，每期开工前列复用盘点表。设计稿 §22.2、§24。
  **工作台改为「专家团」页（2026-11-30）**：项目群下工作台的等你拍板 / 正在进行 / 定时任务都与顶栏「待处理」、侧栏光标、项目群重复，用户也不看；改为开项目的起点：一个团就是一套流程模板以团的样子摆出来（内置六套 + 我的团 + 不套流程），不新建团文件；「用这个团开项目」只问文件夹，进项目群后由项目助手问课题；拍板队列（行内审批、5 秒撤销、键盘）搬进「待处理」浮层、按项目分组；跨项目定时总览与离开摘要不留；默认打开上次待的地方，**推翻「默认打开工作台」**；「科研项目不先套流程」不变。新增 P1w 期，排在 P1a 后。设计稿 §25（落地前照 `codex-style-ui.md` §5 现行）。
  **Agent 调 Agent 与合规底线（2026-12-01）**：调度由 Mesa 的程序做，不设一直在线的协调 Agent；Agent 只能提「委派单」（补料单、交代统一结构，内容是交接书），Mesa 校验后按授权清单与封顶决定开不开，用官方 CLI 与用户自己的登录拉起，做完回执只发一次、不叫醒 AI；子任务权限不宽于发起方、只有一层、权限确认只给人。项目助手能动手：某一步的东西发单给负责人，管理类文件起草后你点才写，不属于任何一步的活自己在隔离副本里做、你验收写回。**合规底线**（授权清单不能放开）：只拉起未修改的官方 CLI 用用户自己的登录；不读取、保存、刷新、转发订阅令牌，不拿令牌直连厂商接口，不伪装客户端标识；一人一号，不做号池、不为绕额度换号、不预热额度窗口；按人的节奏跑，撞额度就停；无人值守槽位绑订阅登录时提示换 API Key；委派内容不许含密钥；不内置共享账号、不中转额度。现有订阅余量 / 多官方账号读令牌的做法另起整改。设计稿 §26（落地前照 `agent-workbench.md`「项目内协作」现行）。
- **科研流程补全（2026-11-07）**：实验分「计算 / 实验室」两种方式（实验室实验由人做，AI 管协议、处理规则、数据登记与质控，绝不编造测量值）；定量文献走数据抽取表（末两列固定出处与页码）；定稿前检索超 14 天给「更新检索」入口（走退回补料）；Word 批注由 Mesa 抽成意见清单再回流各步；初稿默认顺序写、先定写作规范、引言结论最后写，综述大稿才由人在开工弹层勾分路并统稿。设计稿 `docs/design-research-completion.md`，细则 `pipeline.md`「科研流程补全」。
- **科研做图（2026-11-05）**：交付能改的源文件加重建过程——示意图由 AI 写图纸出 PPTX + SVG，出图模型只画无字图标、不写字；核验三档不打总分；人改过的文件为准，AI 只在其上局部改；不做 Mesa 内画图编辑器。设计稿 `docs/design-research-figures.md`，细则 `pipeline.md`「科研做图」。
- **项目体检与老项目升级（2026-11-18）**：入口拦人必须同时给出口（`scenarios.rs` 不变式测试守着）；会动 git / 工作副本的入口先过 `doctorGate` / `diagnose_impl`；新发现的乱操作先加进 `Mess` 复现再补体检，不在入口各自打补丁；改项目结构必须在 `project_upgrade.rs` 加一级并放老项目样本；标签上的旧 Run 只在 `runs::carried_run_id` 判能否沿用，旧记录不许挡开对话；发版前在 Mesa Dev 重启后走一遍步骤卡入口。细则 `pipeline.md` 同名节。
- **配置切换双模式**：默认启动注入环境变量（零污染），另提供「设为全局默认」（写配置文件，先备份）。
- **内嵌终端联动**：终端为内嵌形态，且**与结构化会话视图联动**（同一会话双栏观看）。
- **会话标题（2026-09-10）**：展示格式 `MMDD|类型|主题`；自动起名只写 Mesa 侧 `custom_title`（`title_source=auto`），不写回 CLI 源文件、不覆盖人手改的标题（`title_source=user`）；续链合并为一条；设置里可关。细则见 `terminal.md`（搜 `MMDD|类型|主题`）。
- **研讨（2026-11-11）**：同一个问题请二到四位不同模型族的 AI **只读**作答，第一轮各答各的、再交叉补充；Mesa 只排对照条、核依据路径，不判谁对；结论只经人「记进项目知识」，动手只经项目助手派活单。成员差别看模型族、能不能看项目看 CLI 外壳。不做 AI 私聊 / 分身 / 联合群 / 投票。可以不放项目（2026-11-24：记在随手聊目录，结论只复制带走）。细则 `pipeline.md`「研讨」，设计稿 `docs/design-group-consult.md`。
- **聊天里换一家接着做（2026-11-10）**：接回 / 运行中的对话能换 Agent，换 = 接力（写交接简报，接手那家开新会话或接回它原来那段），不改各家会话文件、换的那一刻不调 AI；接力关系按简报文件名记（`relay_links`），一段接力对话在列表只占一行。细则 `pipeline.md`「接力与提炼接力」，设计稿 `docs/design-chat-relay.md`。
- **项目列表与费用统计**：项目列表从各 agent 历史会话自动聚合并分类，辅以手动添加；token/费用统计随 P3 顺带做，不提前；三平台（macOS/Windows/Linux）同步支持，功能不得以平台为由裁剪。
- **Agent Workspace（v3.221 / v3.235）**：以 Project 为家。人负责目标，系统给环境（文件地图、规则、上下文）和验收门；Agent 自己规划。CLI 是第一种 Runtime。用户不面对 Run。**并行三层（2026-11-03 改写）**：Run 内部 CLI 自己的子 agent 不限制；Mesa 层的拆分由 AI 提议、人批准一次才开；免批准的自动展开只限模板 / 任务包声明过、能机械分片的（几路由数据定、每路只写自己的文件、有预算、合成一次评审）；不做自动模型路由。项目内工作者可互相「看一眼」与传话（留记录、可撤回），跨项目不直连。细则 `agent-workbench.md`「项目内协作」、设计稿 `docs/design-project-coordination.md`。科研/编程两套 worktree 库不合并。工作台「正在进行」只列交互活；关标签后按 `runId` 找回。定时隔离产物经评审才进主仓。改工作台/目标/验收前必读 `docs/conventions/agent-workbench.md`。
- **开源与许可（2026-10-12）**：Apache-2.0；**版权落款 `泽塔前沿科技（杭州）有限公司`**（七处署名）；商业中转预设不进开源默认表；厂商图标只给官方域名，第三方中转站一律首字占位；**改动依赖后必须 `npm run gen:notices`**；对外发布修改版须换名换图标（`TRADEMARKS.md`）。细则 `docs/conventions/open-source.md`。
- **用量页活跃度热力图（2026-10-12）**：色阶锚 `--color-cta`；着色/活跃/streak 恒只算非 internal 用量，「显示内部活动」开关不改色不改统计。细则 `design-system.md`「活跃度热力图」。
- **定时雷达（2026-10-13）**：雷达文献＝项目内日常积累，不进科研流程——绝不写 `papers/included.md`、`notes/index.json`、`references.bib`；雷达台账全 gitignored、不影响合并；**精读接续铁律**：某篇已有笔记时在原笔记上续写，「标注」「译段」「我的想法」与用户手写内容原样保留、不另起平行笔记。细则 `pipeline.md`「评审与采纳口径」「双台账」。
- **设为全局写入规则（2026-10-30）**：切全局只动「新对话默认」，老对话要用的渠道 / 模型只加不删（2026-10-31，Codex / OpenCode / Kimi / Grok 已落地，含 Mesa 开的会话离开 Mesa 续聊）；写到 CLI 实际读的目录（认 `CODEX_HOME` 等搬迁变量）、与启动注入同源、只管自己写的键且先清再写、写前说清会被什么盖掉、用户能改的写用户层、官方切回只撤 Mesa 写的、被引用的文件不随连接删、密钥能引用就不写明文、金丝雀「全局配置」层每天复核。改任一家写计划前读 `profiles.md` §12 开头九条。
- **关窗口留在后台（2026-10-31）**：关主窗口默认只藏窗口（Mac 程序坞叫回、Windows 收托盘），设置可改回关窗即退出；退出只经 `window_close::request_quit`（Mac 禁用预置 `quit()`）。细则 `terminal.md`「关窗与退出」。
- **终局方向（2026-11-08）**：执行离开笔记本（SSH 远程执行 → 常驻后端 → 官方云端）、授权在前核验在后（开工圈定目录 / 联网 / 身份 / 预算 / 时限，越界才找人）、对外的门由 Mesa 管（凭证不给 AI，经 `mesa_helper` 出门计数记账）、长期活 AI 起草人批准一次；维持不做模型路由、语音朗读通话、接管屏幕。
  - **Mesa 不代下全文（2026-11-09 HER 实测后整个撤掉）**：能免费下的由检索步脚本按开放获取版本规则下，付费墙一律由人点「官网」用学校账号下；不设下载队列、不经学校订阅、不让浏览器扩展在后台去取，再放开须重新拍板并先在真实项目干跑（细则 `pipeline.md`「机构访问通道」）。§11.5 daemon 化、手机扩大授权、对外 MCP 入口逐期再拍板；在常驻后端落地前，新的长循环一律写在后端、不再加进前端窗口。设计稿 `docs/design-autonomy-roadmap.md`。
- **从手机添加（2026-10-20）**：手机→桌面**单向**、**Mesa 开着才收**、只走局域网；配对永远要人点开始；收到的先进暂存区，**人点了才进项目**且只走已有入口。改这块前读 `docs/design-phone-drop.md` 与 `safety.md` 同名条。
- **桌宠（2026-11-09）**：小桌待在桌面上跨项目报信，是桌面、手机之外的第三个出口：「等你的事」「做完 / 出错」只照搬调度台与「现在的情况」的取数（主窗口 `desk-pet-host.ts` 拼，不在 Rust 另判），能点什么同手机档（`assistant-ops.ts`），只在桌面的一律「去看看」；话由 Mesa 按记录拼；新来一件才冒一句、可设不说话、默认关；动作默认安静（换状态动一下就停，Mesa 在前台时不动）；问小桌走与手机同一条 `askProjectAssistant`；桌宠开着且会说话时等确认 / 人工请求不再另弹系统通知。设计稿 `docs/design-desk-pet.md`。
- **手机上用项目助手（2026-11-06）**：经用户自建的飞书机器人长连接（只出不进、不自建服务器），只听绑定的一个人；手机只做动作分级 auto / tap 两档（`assistant-ops.ts` 唯一真源），确认命令、评审采纳、写回、删除只在桌面；调度台转达是原话、不经 AI 改写；一件活卡在哪只经 `run-blocker.ts`（新卡法只改这一处）；项目助手的话不当事实（`guardClaims`），结果只由 Mesa 按记录说。设计稿 `docs/design-assistant-dispatch-desk.md`，细则 `safety.md`「飞书通道」。
- **手机工作台（2026-11-24 用户拍板）**：定位为「`127.0.0.1` 本地加密 PWA 服务 + 可插拔 HTTPS 通道（Tailscale Serve 推荐 / 自定义 HTTPS 隧道）」，与局域网明文「从手机添加」彻底物理隔离（不做“受信任 Wi-Fi 明文只读开关”）、与飞书推送互补共存。项目概览 / 步骤详情 / 人工请求答复 / 流式项目助手多轮会话 / 只读文件与脱敏 Git Diff 预览 / 跨网传资料全部直连 Rust 唯一真源（无 WebView 快照依赖，将来常驻后端可直接平滑迁移）；仅「派出去」走桌面桥复核 `assistant-ops.ts` 手机权限；高危操作（确认命令 / 评审采纳写回 / 删除）仍坚守桌面执行。细则 `safety.md`「手机工作台」。
- **聊天层原生模式（2026-11-26 用户拍板，同日扩至全十家）**：在「终端是事实来源、聊天是同一进程另一层」之外加**原生模式**——CLI 跑协议模式（Codex app-server、Qwen Dual Output、OpenCode 1.x/2.x HTTP API、Claude `-p` 双向 stream-json、其余六家走 ACP），没有 TUI 的家由 `mesa_helper stdio-bridge` 承接 PTY 生命周期，聊天层是这段会话的主人，审批 / 提问表单 / 计划确认都是带编号的一问一答，不读屏、不替人按键。**终端模式保留且默认**，原生模式全十家标「测试版」按对话选，并在设置 → AI 与 Agent 提供可选开关 **新建对话默认开启原生模式**（默认关）。两种模式经同一份会话记录接续：能双客户端的家（Codex、OpenCode 1.x/2.x、Qwen）同进程两种看法；其余只在回合空闲且经后台任务提醒确认后停进程按会话 id 接回，切换后核对模型 / 思考档 / 权限档；支持协议热切权限的家原地生效不重启。**两条连接资格护栏（前后端双重挡）**：**Claude 原生模式只开放 API 密钥 / 中转网关连接**（Anthropic 条款不允许第三方产品提供 claude.ai 登录）；**Antigravity（`agy`）原生模式只开放官方 Google 登录账号**（上游 ACP 暂不认第三方自定义模型）。由此推翻 `design-chat-structured-channels.md` §11「ACP 不进交互聊天层」与 §12「切换界面就杀进程不借」两条。探针记录与细则 `docs/design-chat-native-mode.md`。

---

## 二、子系统实现细则（涉及对应模块时检索）

- **参考实现（长期有效）**：`.reference/` 下三个开源项目浅克隆，设计新机制前（不是修 bug、改文案）先查有没有成熟方案可借鉴：
  - `.reference/cc-switch`（Tauri2+React+SQLite）：provider 预设/一键导入、双向同步回写保护、本地代理与故障转移、原子写入、测速、托盘速切、导入导出
  - `.reference/waveterm`（Electron+Go+SQLite）：block/workspace 对象模型与持久化、"named = saved" 留存语义、badge 注意力标记与 hooks 联动、滚动缓冲区序列化恢复、namespaced meta 键体系
  - `.reference/vscode`（blobless 浅克隆）：Explorer 文件树、编辑器 tab 与 split、面板布局、终端标签列表；目录索引在 `src/vs/workbench/contrib/`
  - 借鉴原则：学机制和取舍，不抄代码；冲突时以 `docs/architecture.md` 为准（不走本地代理主线、会话解析坚持只读）。镜像可随时 `git -C .reference/<repo> pull` 更新。
- **审计收口硬约束（2026-09-08）**：配置读改写持进程锁＋OS 文件锁，失败不得无锁继续；拆层迁移以 pending 恢复日志最终删除为完成，私有临时文件创建即 0600。PTY 全局锁内禁止阻塞写入，诊断输出不得同步落库卡回显。新建/恢复都兑现 discuss 权限，缺能力拒绝；原生退出负责进程回收。生产 CSP 不得因调试置空，Vite 脚本显式选择 `vite.config.ts`。细则与未验收范围见 `safety.md` / `terminal.md` / `docs/audit-remediation.md`。
- **gitignored 科研产物最终落点（2026-09-09 口径 C）**：最终落点是项目根，但分两类走法——文献 PDF 与人工导入属**原始资料**，直写项目根 `papers/`；清洗后数据、实验结果、渲染成品等 **Agent 派生产物**写工作区产物目录或 `output/`（不进 git），评审时经 `workspace_review_deliverables` 冻结非 Git 文件，合并只由 `apply_delivery_review` 带回所审副本（同名冲突点名交人、保护路径跳过；人在评审页逐个勾掉的不带回；有未接收产物不得归档——人勾掉且仍是那一版的除外，见 `pipeline.md`「逐个勾掉不带回」）。派生产物直写项目根 = 未验收产物。`TASK.md` 必须给出项目根绝对路径（读提货单、写 `papers/`）。
- **Codex 全局写入不碰 `~/.codex/auth.json`（v3.249 / v3.250）**：「设为全局」与客户端接力的渠道补写（`register_codex_client_provider_named`）都只写 `config.toml` 的 provider 块；共用渠道 `custom` 与补给老对话的 `ccode-<短id>` 块认证都用 `auth.command`（`mesa_helper` 现取，不落明文；找不到 helper 才退回 `experimental_bearer_token`；与 `env_key` / bearer 不能并存，见 `profiles.md`「Codex 客户端续聊」）。禁止写 `http_headers`（MCP 字段，写在 provider 上客户端加载失败报 `Model provider not found`）。禁止退回 `requires_openai_auth=true` + 改 `auth.json`。API 连接「设为全局」一律写共用渠道名 `custom`（2026-10-28，与 cc-switch 同名）；官方账号不进 `custom`，撤 `model_provider` 回内置 openai（中转历史接不到官方，见 `profiles.md` §12）。
- **各 CLI 会话/配置目录只读例外清单**：例外仅限用户显式操作——设为全局默认、hooks 精确注意力开关（2026-10-20 起只剩 Gemini / Kimi / Grok；其余五家启动时注入，以前写过的启动时收回）、Gemini 认证方式一键设成 API Key（只改这一项、先备份，2026-10-27）、会话删除、工作树文件删除（走系统回收站）、会话导入、内部对话保留期清理（只删 Mesa 自己的后台对话，`internal_sessions.rs`）、会话瘦身（仅 Claude Code，写前完整备份，`session_slim.rs`）、连接页「编辑配置文件」（2026-11-01：密钥以可还原占位给前端，写入走设为全局同一把锁与批次备份，`config_editor.rs`）。每类的备份 / 白名单口径见 `safety.md`。
- **用量历史永久保留（2026-10-17 用户拍板）**：会话文件消失（CLI 自己清理 / 内部对话清理）不得删 `usage_daily` 行，重建只撤 `seen:` 标记；只有用户在 Mesa 亲手删除对话才 `forget_session_usage`。用量表版本升级**禁止整表清空**，只清有 `seen:` 标记、能从文件重抽的行（不落盘调用的 `ephemeral-*` 行与已消失会话的行重抽不回来）。
- **接第三方 API 只换渠道与模型（2026-11-18 用户拍板）**：Mesa 启动与「设为全局」后在外部用同一口径——只写地址、密钥、模型（及让选择器列出模型的清单），提示词、回答长短、思考档、输出上限等一律照 CLI 官方默认；只有中转接不住必须关的才动。写进别家配置的值先拿假网关或上游实测核对官方实发的样子，不凭旧注释或旧版本。细则 `profiles.md` §6.4。
- **一次性内部调用不落盘**：`ai_prompt_impl` 对 Claude Code 用 `-p --output-format json --no-session-persistence`、Codex 用 `exec --ephemeral --json`，花费从输出直接记账（`record_ephemeral_usage`）；定时任务等事后要回看的无头运行照旧落盘。
- **聊天层取数（2026-10-20，`chat_channel.rs`）**：优先 CLI 自带的结构化旁路，其次会话文件，最后读屏；旁路**不写用户配置**（只用启动参数 / 环境变量 / Mesa 目录下的临时文件），起不来照旧启动；hook 只记录、不阻塞、不替用户决定，审批只在用户点按钮后经 CLI 官方通道回；口令 / 令牌只经环境变量。改任一家旁路或升级 CLI 前先跑 `scripts/e2e-model-routing/README.md`「聊天层结构化旁路」两层核对。各家走法（Codex app-server、OpenCode 服务、OSC 7501 程序状态及其 Windows 不接）见 `terminal.md` / `safety.md` 同名条、`agent-integration-matrix.md` §14、`docs/design-chat-structured-channels.md`。
- **CLI 金丝雀（2026-10-21）**：`.github/workflows/cli-canary.yml` 每天装最新版十家 CLI 比指纹；红了是 CLI 变了、不是 Mesa 回退，不挡主线 CI。适配（或判定无需适配）后在**同一平台**跑 `--accept`，把新指纹连同改动一起提交；基线 `version` 随包进 Mesa（`src/cli-verified.ts`；装好的 Mesa 另半天一次从 main 取指纹没变的前移，`cli_verified.rs`，2026-11-04），**上游新出的结构化通道由金丝雀「上游通道雷达」开 issue 提醒、结论记 `scripts/cli-canary/upstream.json`**（2026-11-04），CI 会把只前进了版本的基线自动提交回 main，本地推送前先 pull。维护流程见 `docs/agent-skills/mesa-cli-canary/SKILL.md` 与 `scripts/cli-canary/README.md`；**仓库维护技能放 `docs/agent-skills/`，不进 `src-tauri/resources/skills/`**（那里随应用分发给用户）。
- **非对话模型与出图（2026-10-23）**：出图 / 视频 / 向量等模型按名分类（`image_gen.rs` ↔ `src/model-kinds.ts` 镜像，共读 `tests/fixtures/model-kinds.json`），不得成为 Agent 对话模型（启动闸 `agents::validate_launch_compatibility`）。默认出图模型编辑处只在连接页；聊天「出图」胶囊可给单个对话另选（2026-11-24，按标签记，出图工具经 `MESA_IMAGE_TAB` 现读，顺序 `--model` > 本对话 > 默认）。Agent 经随包 `mesa_helper image` 出图，密钥由 helper 自取、不进 Agent env，PTY 只注入 `MESA_IMAGE_TOOL` 与标签 `MESA_IMAGE_TAB`；找随包 helper 一律走 `image_gen::find_bundled_helper`。细则 `profiles.md` / `safety.md` 同名条。
- **子进程环境来自登录 shell（2026-10-27）**：从访达打开时 `shell_env::import_login_shell_env` 在起线程前读一次 `$SHELL -i -l -c` 的环境，所有子进程继承；**API 密钥 / 端点类变量不从 shell 带入**（由 Mesa 连接配置注入）。改过滤表或启动顺序前读 `environment.md` 同名条。
- **二进制与 Python 解析细则**：统一走 `agents::resolve_binary`（先 which，miss 按 `agent_specs.rs::binary_candidate_dirs` 兜底，禁直接 `which::which` 或裸名 spawn）；PATH 上第一个可能是占位程序时（Windows 商店 `python`、macOS 缺 CLT `/usr/bin/python3`）改用 `agents::resolve_binary_all` 逐个试跑。**Python 一律走 `dep_check::usable_python()`**，禁 `resolve_binary("python3")`；给 Agent 的指令/技能里写 `python3` 时同时注明「Windows 上改用 `python`」。Agent 起的 Python 在 Windows 由 `process::agent_python_io_env` 补 `PYTHONIOENCODING=utf-8`，禁补 `PYTHONUTF8`；Agent 加 `-I` / `-E` 时该变量失效，Windows 任务书固定带「本机 Python」节提示改加 `-X utf8`（2026-10-22，`task-md.ts`）。**Agent 跑 Python 用 `MESA_PYTHON`**（2026-11-10）：注入体检认出/一键安装的 Python 绝对路径，启动时去掉继承的 conda「已激活」变量，细则 `environment.md` 同名条。
- **题录与期刊指标工具链**：检索/精读题录只经 `lit-search/scripts/lit_records.py` 从 `papers/included.json` 出（`included.md`、`to-fetch.md`、两份 RIS、`references.bib` 均由它生成，禁让 Agent 手写或自写补字段脚本）；RIS 拼法与 `screening-review.ts risBody` 双端镜像（`tests/lit-records.test.ts` 逐条比对），改一边两边同改；「待补」「待核」「无期号」不得进任何 RIS / 文献库字段（「无期号」= Crossref 有卷没期，不是缺口，2026-10-23）。**影响因子 / 分区只经 `lit_records.py impact` 从 Mesa 期刊指标表出**（2026-11-10，helper `journal` / `MESA_JOURNAL_TOOL`），AI 不凭记忆估，查不到写「表中无此刊」进待确认，不进 RIS / 引文库。
- **`quarto render` 约定**：模板 run 脚本与技能统一 `--output-dir ../output`、不带 `--output`（稿件在一级目录写 `../output`，项目根稿件写 `output`，更深目录不放稿件）；项目根不放 `_quarto.yml`；存量项目 run 命令存在 `.ccode/project.toml`，改模板不会自动更新。PDF 走 xelatex 时 header 必须带 ActualText 开关（`manuscript_font.py` 写），否则分号文本层变 `U+037E`。
- **客户端接力（2026-10-18）**：对话 / 项目交给 agent 自己的 GUI 客户端打开，一律走 `client_open.rs`，**前端不得自己拼深链**；判断全在发深链之前（只读预检），读不到的不假装知道，会话 id / 写进 TOML 的块名后端校验后才拼，按钮文案如实写能打开到哪一层，没装客户端就不显示。改这块或新增客户端前读 `docs/design-client-handoff.md`。
- **PTY 通道与子进程约束**：PTY 输出走前端交给 `pty_subscribe` 的通道（带流控确认 `pty_ack`），退出与后台信号走 `pty-exit-<id>` / `pty-signal-<id>` 事件（`terminal.md`「终端输出走通道 + 流控」）；子进程不继承 Mesa 自己的 `PWD`（后台删掉、PTY 设成工作目录；`opencode run` 按 PWD 取目录）；前端往 shell 写 `cd` 走 `pty_cd`（按标签的 shell 方言），不自己拼。

---

## 三、测试、CI 与发版细则

- **分层测试基线、增量 `tsc` 与沙箱 Matplotlib 字体缓存（2026-11-23 用户拍板）**：日常改局部 UI、文案或单一模块小问题时，前端只跑相关测试文件 + `npm run typecheck`（`tsconfig.json` 开启 `incremental: true` 写 `node_modules/.tmp/tsconfig.app.tsbuildinfo`，省去每次 `vite build` 打包 Monaco/Mermaid 的 50 秒耗时），Rust 只跑对应模块 `cargo test <模块>`；仅跨模块契约、双端镜像、构建/依赖改动或发版前跑全量 `npm test` + `npm run build` + `cargo test`。`tests/check-scripts.test.ts` 固定 `MPLCONFIGDIR` 到 `/tmp/mesa-mpl-cache` 并从 `~/.matplotlib` 预拷 `fontlist-*.json`，避免沙箱下 `~/.matplotlib` 只读导致每个 Python 子进程新建随机临时目录重扫 macOS 全系统字体（将 `fig_lint` 测试耗时从 143 秒降至 5 秒内）。
- **CI 矩阵与平台依赖（2026-09-22 修订）**：push 到 `main` 即触发 test job（`npm test` + `cargo test` + `npm run build`；当前矩阵 macOS + Windows——Linux 本版本未开发，移出测试与发版矩阵，恢复时把 `ubuntu-latest` 加回 `build.yml`）；`[skip ci]` 只用于纯文档等不可能影响构建的提交；平台专属 crate（如 `objc2`、`windows-sys`）必须放 `[target.'cfg(...)'.dependencies]` 段。
- **UI 组件测试打包口径（2026-09-22）**：tests 用 esbuild 内联打包 `.tsx` 组件（`research-*-ui.test.ts` 模式）时，组件图拉进 monaco css、Vite `?worker`/`?url`/`?raw`（如 `AgentIcon` 厂商 svg）、pdfjs 时按桩处理：`.css` 配 empty loader，query 后缀路径桩成惰性 `data:` URL **字符串**（pdfjs 校验 `workerSrc` 必须是字符串），JSDOM globals 补空壳 `DOMMatrix`。新组件测试照抄口径。
- **CI 测试防坑**：禁墙钟时序硬断言；JSDOM 节点进断言由 `npm test` 预加载的 `tests/dom-safe-assert.ts` 兜住（只管 equal/strictEqual/notEqual/notStrictEqual，节点**禁进 `deepEqual`**，先 map 成字符串；`package.json` 的 `--import` 不得删，`dom-safe-assert.test.ts` 守着）；组件在下一帧（rAF）挪焦点/滚动的，断言前先等那一帧；unix 专属语义（symlink/PTY/脚本）测试加 `#[cfg(unix)]`；路径断言用 `Path::ends_with`；**测试禁触系统 UI/回收站**（`trash` 等走 Finder AppleScript 的调用在测试态必须经隔离缝直删）。
- **git 推送、仓库归属与发版打包**：推送走 SSH:443 + repo deploy key；发版推 tag 后先用 `gh run list --workflow build.yml` 确认是否已产生该 tag 的 push run，已触发则只保留该 run，30 秒内未触发才执行 `gh api repos/Zeta-Techs/mesa/actions/workflows/build.yml/dispatches -f ref=<tag>`（禁止并行写同一 Release；workflow 已配 `permissions: contents: write`）。仓库在公司组织 `Zeta-Techs/mesa`（2026-10-27 由 `hongtongzhou-design/ccode` 转入），再转移时推送命令、updater endpoint、README 与代码链接同步改；**个人账号下永远不要再建名为 `ccode` 的仓库**（会截断 GitHub 自动跳转）。
- **发版三处同步与更新说明**：`package.json` / `src-tauri/Cargo.toml` / `src-tauri/tauri.conf.json` 的 `version` 必须与 git tag `vX.Y.Z` 的 `X.Y.Z` 一致（Tauri updater 只认 `tauri.conf.json` 与 `latest.json`）。发版前刷新随包模型能力库：`npm run gen:model-db`（连不上 models.dev 时带 `HTTPS_PROXY`），随版本提交 `src-tauri/data/model-db-snapshot.json`（细则 `profiles.md`「能力库与价目怎么认模型」）。更新说明来自 `CHANGELOG.md`（`scripts/release-notes.mjs` 优先 `## v<版本>`、其次 `## 未发布`；段内有 `**全部改动**` 时只取它前面的「本版要点」），发版前必须写好，事后改 Release 正文不进 `latest.json`。

---

## 四、协作与文档写法细则

- **动真实数据先干跑 + 未发布不养闲机器（2026-10-13 历史实证与边界）**：迁移命令审查全过但用户一点才暴露 `git add` 拒收被忽略文件；未发布期间只服务假想老用户的界面机器不留（实证：文献台账迁移命令 + 界面整体移除）；2026-10-26 拍板收窄：v0.1.0 只是测试版、存量迁移不重建（`pipeline.md`「双台账·存量收口」仅作历史归档）；2026-11-18 起已有打包版用户，老项目 `.gitignore` 补 Mesa 忽略行这类只追加的兼容照做（见 `pipeline.md`「合并闸门台账豁免」补充段），发布前检查项见 `docs/architecture.md` §12。
- **外部桌面软件协作（2026-11-16 实证）**：`EndNote 2025.app` 自带 `EndNote.sdef` 原生 `import` 与建群组接口此前未查，且未真机点验手动导入默认锁在 `PDF File or Folder` 导致选 XML 点导入无反应。细则 `docs/conventions/pipeline.md`「科研外部工具与交付合同」。
- **说明书写法（2026-09-18 / 10-09 / 10-20 拍板）**：`docs/guide/user-guide.md` 是面向使用者的产品说明书，对「你」说话；保留小标题（如「安装时可能碰到的唯一拦路虎（Mac）」）；每节同一口气——解决什么问题、打开会看见什么、一步一步怎么点、怎样才算做成、常见卡在哪；内部词第一次出现用白话带过。不要功能清单、文首流水账或无小标题长段；白话不等于口语俚语（「找场子」「糊涂账」一类词不得出现，语气专业）。**术语以说明书 §14.1「常用词对照」为准**：两份文档同一概念只用一个词；界面按钮原名照写并在首次出现时括号解释，不在文档里单方面改按钮名；界面文字改名后两份文档与 §14.1 同批改。文中 `【配图】` / `【配视频】` 是后补素材位，改用法时同步改说明。版本叙事写 `CHANGELOG.md`。
