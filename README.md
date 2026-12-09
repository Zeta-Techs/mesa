<div align="center">

<img src="src-tauri/icons/icon.png" width="96" alt="Mesa icon" />

# Mesa

**给研究生和科研人员的开源 AI 科研工作台：AI 负责干活，Mesa 负责管活和核验，你负责拍板。**

读文献 → 整数据 → 做图 → 写论文，每一步 AI 在隔离副本里做，你看过才进项目；引用只用查得到的文献，数据不编造。
底下调用 Claude Code、Codex 等编码 Agent 干活（没装的，上手向导就地装好），十家的连接、对话和终端一并管好。

<p>
  <a href="https://github.com/Zeta-Techs/mesa/actions/workflows/build.yml"><img src="https://github.com/Zeta-Techs/mesa/actions/workflows/build.yml/badge.svg" alt="Build" /></a>
  <a href="https://github.com/Zeta-Techs/mesa/releases/latest"><img src="https://img.shields.io/github/v/release/Zeta-Techs/mesa?label=release" alt="Release" /></a>
  <img src="https://img.shields.io/badge/platforms-macOS%20%C2%B7%20Windows-blue" alt="Platforms" />
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-Apache_2.0-green" alt="License: Apache-2.0" /></a>
</p>

<p>
  <a href="../../releases/latest"><b>下载</b></a> ·
  <a href="docs/guide/tutorial.md"><b>使用教程</b></a> ·
  <a href="docs/guide/user-guide.md"><b>产品说明书</b></a> ·
  <a href="CHANGELOG.md"><b>更新日志</b></a> ·
  <a href="README.en.md"><b>English</b></a>
</p>

</div>

https://github.com/user-attachments/assets/a9a7d744-3622-4427-805e-273a89e9326a

<p align="center"><sub>60 秒看完：从一摞 PDF 到一篇英文综述，每一条引用都查得到</sub></p>

<p align="center"><img src="docs/assets/readme/hero.jpg" width="900" alt="Mesa 运行页：侧栏按项目挂着对话，右边聊天层显示 AI 读文件、出图、检查的过程和生成的总结图" /></p>

## 为什么用 Mesa

- **一整条科研流程，不用自己拼提示词。** 英文综述、科研论文、数据处理、毕业论文、投稿与返修、LaTeX 排版六套流程模板，每一步有写好的任务书和验收标准，开工自动带上上一步的产物、项目里已定的结论和你的研究习惯。实验分计算和实验室两种：实验室实验由你做，AI 管协议、处理规则和数据质控。
- **AI 写的每一句都查得到出处。** 检索全程留痕，题录由脚本从检索结果生成，引用只用引文库里有的条目；核验结果只有通过、拦下、待你判断三档，要读懂内容的检查从不自动通过；也可以请另一家 AI 交叉复核摘录。
- **AI 干活，你只拍板。** 每一步在隔离的工作副本里做，你在评审页看过改动、可以逐个勾掉，点了才写回项目；跨项目要你决定的事集中在顶栏「待处理」浮层，点选即答；导师的 Word 批注抽成意见清单逐条处理；项目助手随时答「进度到哪了、为什么出错、下一步做什么」。

| | 自己用 AI（网页聊天或终端） | 用 Mesa |
|---|---|---|
| 文献从哪来 | AI 凭记忆列，常有编造 | 联网检索留痕，题录由脚本生成，DOI 查得到 |
| 正文里的引用 | 要你逐条核对 | 只用引文库已有条目，引用检查逐条对上 |
| AI 改了什么 | 直接改在你的文件里 | 改在隔离副本，你评审后才写回 |
| 下一步接着做 | 每次重新交代背景 | 任务书自动带上前面的产物、已定结论和你的研究档案 |
| 导师批注 | 手抄给 AI | Word 批注抽成意见清单，处理完回流各步 |

**同时也是一个顺手的 Agent 控制台**：Claude Code、Codex、Gemini CLI、Qwen Code、OpenCode、Kimi Code、CodeBuddy Code、Cursor CLI、Grok Build、Antigravity CLI 十家共用一套连接（默认只在启动时注入，不改各家配置文件）；聊天和真实终端是同一段对话（`⌘⇧T` 切换）；十家本地会话统一搜索、回放、接着聊；花费按项目和模型汇总。

<table>
  <tr>
    <td width="50%"><img src="docs/assets/readme/research.jpg" alt="科研流程" /><br/><sub>科研任务：步进器、当前步骤卡、待确认篇目与付费墙清单，核对后去评审</sub></td>
    <td width="50%"><img src="docs/assets/readme/reader.jpg" alt="沉浸阅读" /><br/><sub>沉浸阅读：笔记 · PDF · 终端三栏，边读边让 AI 改笔记</sub></td>
  </tr>
  <tr>
    <td><img src="docs/assets/readme/onboarding.jpg" alt="上手向导" /><br/><sub>上手向导：接上 AI、聊第一句、建项目</sub></td>
    <td><img src="docs/assets/readme/connections.jpg" alt="连接页" /><br/><sub>连接页：十家 Agent 的 API 连接与官方账号，测试通过、全局使用中一眼看清</sub></td>
  </tr>
  <tr>
    <td><img src="docs/assets/readme/radar.jpg" alt="文献雷达" /><br/><sub>文献雷达：定时巡检新文献，中文摘要、分区与影响因子，采纳前先评审</sub></td>
    <td><img src="docs/assets/readme/usage.jpg" alt="用量页" /><br/><sub>用量：订阅余量、网关余额、花费与 tokens、活跃度热力图</sub></td>
  </tr>
</table>

## 界面

侧栏从上到下 **顶部入口 → 项目树 → 底部设置与额度圆环**，启动默认进入**上次待的地方**（还没有任何项目时进入**专家团**）。最上面依次是「新对话」「新项目」「专家团」「对话管理」，窗口左上角是侧栏收展和搜索（`⌘⇧F`）。对话挂在侧栏里各自的项目下面（置顶、随手聊各一节），所有团项目展开后首行统一是「项目群」，点对话就进运行页接着聊；行尾的小光标报状态（灰色一明一暗 = 在干活，琥珀 = 等你确认）。底部有额度数据时展示各家额度圆环条，左下角「设置 / 设置与工具」向上弹出菜单，打开连接、技能、MCP、用量四个宽屏页与盖在当前对话上的悬浮「设置」大窗（14 个分区），以及帮助与发送反馈：

| 组 | 页面 | 做什么 |
|---|---|---|
| 顶部入口 | **专家团** | 开项目的起点：左栏挑选内置六套科研专家团与我的团，右栏常驻团档案看成员接力分工与边界，底部一键「用这个团开项目」或「请进已有项目」（跨项目等你决定的事集中在顶栏「待处理」浮层，支持行内处理、键盘与 5 秒撤销） |
| 顶部入口 | **新对话 / 新项目** | 按钮（不是页面）：`⌘N` 不建项目直接开一段空白对话；`⌘⇧N` 新建项目（默认普通项目，展开「同时请入专家团」选团），也可添加已有文件夹 |
| 对话主区 | **运行** | 一次摆一段对话，聊天 / 终端是同一会话两种看法：输入框里直接切模型、思考档和权限四档，「＋」与 `/` 里选常用提示词；文件树、改动面板、沉浸阅读。侧栏里没有这一行：点侧栏里的对话就进来；侧栏收成图标或隐藏时，悬停或 `⌘0` 把项目树探出来，隐藏时顶部岛上也能切对话 |
| 顶部入口 | **对话管理** | 打开对话页：十家 CLI 本地会话的搜索、结构化回放、自动起名、归档 / 导出 / 接力；可交给 Codex 客户端、Claude 桌面版接着做；列表栏可拖宽 |
| 项目树 | **项目** | 普通项目（只列对话）或请入专家团的项目。所有团项目侧栏首行与第一个页签统一叫 **项目群**，后面依次是文件、定时任务、成员；项目的对话挂在侧栏它下面 |
| 设置与工具 | **连接** | 左栏选 Agent（可拖动排序）、右栏看连接；网关 × 绑定，默认启动注入环境变量（零污染），可选「设为全局默认」；官方账号显示套餐与登录状态；出图模型单列一项 |
| 设置与工具 | **技能** | Skills 统一库，分发到各 CLI；26 个内置技能（科研、作图、出图与三维示意等） |
| 设置与工具 | **MCP** | 统一清单，一键分发到十家 CLI；要账号登录的远程 MCP 逐家显示登没登上 |
| 设置与工具 | **用量** | 卡片式：订阅余量、网关余额、花费、tokens、每日走势；按项目 / 模型 / 任务归因，官方账号显示「订阅」；活跃度热力图可点格下钻 |
| 设置与工具 | **设置** | 悬浮大窗（`⌘,` / `Ctrl+,`，按 `Esc` 回到原对话），分常用 / AI 与协作 / 系统三组共 14 个分区：外观（十四套主题 + 自定义、应用图标）、聊天、宠物与助手、终端、通用、快捷键、AI 与 Agent、手机与协作、研究档案、用量与预算、网络、诊断、数据与存储、更新与关于 |

快捷键：`⌘K` / `Ctrl+K` 命令面板，`⌘N` / `Ctrl+N` 新对话，`⌘⇧N` / `Ctrl+Shift+N` 新建项目，`⌘⇧F` / `Ctrl+Shift+F` 搜索对话和项目，`⌘0` / `Ctrl+0` 把光标放进侧栏选对话，`⌘⇧T` / `Ctrl+Shift+T` 在聊天和终端之间来回切，`⌘,` / `Ctrl+,` 打开悬浮设置，`⌘1`–`⌘8` / `Ctrl+1`–`Ctrl+8` 切页（专家团、对话管理、项目、连接、技能、MCP、用量、设置，新对话和运行不占编号），都能在设置里改。

## 功能

**科研（主线）**

- **科研流程**：六套流程模板（综述 / 论文 / 数据 / 毕业论文 / 投稿返修 / LaTeX）+ 一键开始步骤；每步在隔离副本里做、评审后写回，后面的步骤有新结论可以退回前面补料、来回打磨；不走流程的科研项目用「新建目标」（同样隔离、验收后写回）；项目助手问进度、查报错、起草派活单，人点了才派出去
- **研讨**：同一个问题请二到四家不同模型的 AI 只读作答，第一轮各答各的、再交叉补充；Mesa 排好对照、核对依据路径，不判谁对；结论经你点了才带回商量、记进项目知识或交给项目助手派活
- **我的任务**：把调顺的步骤连同自己的技能存下来，常变的值做成参数，可带核验脚本和触发；换个项目从模板追加或当新目标的模板；能导出 zip 分享，导入先预览再装；内置模板可另存为自己的版本
- **科研配套**：文献雷达（定时巡检新文献）、积累清单、期刊指标徽章、引用检查、核验记录与研究记录、跨项目研究档案、复现运行记录（与 Git 合并分开）；Zotero / EndNote 桥接
- **工作台体验**：第一次打开是全屏「上手向导」，三屏做完：接上 AI（就地装 Agent、官方账号一键接入，或选服务商 / 自填中转地址贴 Key、自动拉模型列表测试保存）→ 聊第一句 → 建第一个项目，按电脑实际情况自动打勾，帮助菜单或 `⌘K` 可再打开；常用提示词存在本机，对话输入框里点选或 `/` 搜，只填不发；收件箱聚合待确认 / 冲突 / 依赖 / 文献新命中等十一类；「新对话」随手聊（不建项目直接聊）；`⌘K` 命令面板；长任务 OS 通知；应用内自动更新

**底层：Agent 控制台**

- **编程 / 工作项目**：编程用独立工作树，合进基准或开 PR；工作项目用「新建目标」
- **连接**：Agent × 网关 × 绑定；API 配置与官方账号双轨（官方账号可测试、显示套餐，型号问本机 CLI 得来）；密钥 0600 本地存储、绝不回显；网关可设兼容选项（超时、不发实验性请求头 / 思考参数）；模型能力库随包自带、联网定期更新；CLI 安装 / 更新一键完成，Mesa 里启动的 Codex、Qwen 不再弹它们自己的更新提示
- **运行**：默认聊天层，像常见的 AI 客户端——模型 · 思考单菜单、权限四档（先出方案 / 请求批准 / 帮我批准 / 完全访问，按各家 CLI 的原生参数；先出方案在多数家是计划模式，方案看过点头就开工）、对话末尾的确认卡；底下仍是真实终端，两者是同一会话。聊天层优先取各 CLI 自带的结构化事件（hook、Codex app-server 等），不改你的 CLI 配置，取不到就回落读会话文件。xterm.js 终端；空闲 30 分钟没在看的对话自动停、点开发一句就接回；Agent 退出回落 shell、会话可恢复；Monaco 预览 / 编辑（⌘S、改动撞车时左右对比合并、GBK 等编码照原样保存）；PDF / docx / pptx / 表格 / 图片 / Jupyter 笔记本 / 音视频内嵌预览，跟着磁盘变化自动刷新，装了 LibreOffice 可看 Office 原样；选段「◈ 问 AI」；⛶ 沉浸阅读（笔记｜PDF｜终端，高亮批注记进笔记）
- **对话**：解析十个 CLI 本地会话（含外部终端里跑的）；按项目 / 步骤整理；pin 快照、标签、归档、批量删除、◈ 摘要、Markdown 导出、会话包换机导入；Claude Code 对话被截图撑爆请求体（413）时一键「瘦身」并续聊；Mesa 自己的后台对话按保留期自动清理
- **客户端接力**：对话 / 项目一键交给 Codex 客户端、Claude 桌面版接着做。打开前先预检（客户端装没装、渠道客户端认不认、对话文件还在不在、是否仍在 Mesa 终端里运行），缺 Codex 渠道定义时当场「写入并打开」。目前只有这两家有可接的客户端，其余八家不显示入口
- **定时跟进**：可选独立本机后台（默认关闭），退出桌面后处理已授权的定时任务；限定轮数、期限与累计软预算，等人释放进程、回答后原会话续跑，成果仍人工评审。不是关机也能运行的云服务。
- **技能 / MCP**：技能四路导入（目录 / ZIP / GitHub / 收编）与 ZIP 导出；内置技能在普通对话里走轻量模式，结果回在对话里，不拉着跑完整流程；MCP 预设含 Consensus、Undermind、Blender

## 安装

从 [Releases](../../releases) 下载，按你的平台选择：

| 平台 | 选哪个 | 说明 |
|---|---|---|
| macOS（Apple 芯片 M1/M2/M3/M4） | `Mesa_x.x.x_aarch64.dmg` | |
| macOS（Intel 芯片） | `Mesa_x.x.x_x64.dmg` | |
| Windows | `Mesa_x.x.x_x64-setup.exe` | 批量部署用静默安装 `setup.exe /S` |

暂不提供 Linux 安装包。

其余 `.sig`、`latest.json`、`.app.tar.gz` 是应用内自动更新用的签名文件，**不用手动下载**。

不确定自己的芯片？macOS：屏幕左上角苹果菜单 → 关于本机，看「芯片」一栏；Windows：设置 → 系统 → 关于，看「系统类型」（基本都是 x64）。

> **macOS 注意**：应用暂未做 Apple 签名公证，首次打开如提示「已损坏」，终端执行：
> ```bash
> xattr -cr /Applications/Mesa.app
> ```

> **Windows 注意**：安装包暂未做代码签名，双击 `setup.exe` 时可能弹出蓝色的「Windows 已保护你的电脑」（SmartScreen）。
> 点 **更多信息**，再点 **仍要运行** 即可继续安装。以后应用内更新不会再弹这个提示。

之后的版本更新：打开应用后若有新版本，窗口顶上的「待处理」会出现提醒，也可在「设置 → 更新与关于」查看说明并一键下载安装（完成后自动重启）。

## 文档

- [docs/guide/tutorial.md](docs/guide/tutorial.md) — 使用教程（第一次上手；英文综述按步骤走完）
- [docs/guide/user-guide.md](docs/guide/user-guide.md) — 产品说明书（查某个按钮、某种状态、某个页面；需要后补的图和视频已标位）
- [CHANGELOG.md](CHANGELOG.md) — 版本更新日志
- [docs/architecture.md](docs/architecture.md) — 架构设计与决策记录
- [docs/agent-integration-matrix.md](docs/agent-integration-matrix.md) — 十个 CLI 的 env / 配置 / 会话格式调研，以及各家桌面客户端的深链与会话存储调研（§13）
- [docs/design-client-handoff.md](docs/design-client-handoff.md) — 客户端接力设计稿（能力分档、预检模型、真机点验清单）
- [docs/design-chat-layer.md](docs/design-chat-layer.md) — 聊天层设计稿
- [docs/design-chat-structured-channels.md](docs/design-chat-structured-channels.md) — 聊天层结构化旁路设计与实测
- [AGENTS.md](AGENTS.md) — 开发约定与踩坑记录

## 开发

```bash
export PATH="$HOME/.cargo/bin:$PATH"   # Rust 不在默认 PATH 时

npm install
npm run tauri:dev      # 开发（独立窗口「Mesa Dev - 热更新」；前端 HMR + Rust 自动重启）
npm run build          # 前端构建（tsc + vite）
npm test               # 前端测试
cd src-tauri && cargo test
npm run tauri build    # 打包
```

产品对象按 **Project → Task → Run** 管理：Task 是人声明的工作单元，Run 是一次执行，终端标签只是 Run 的视图。展示名 **Mesa**；内部身份仍是 `ccode`（bundle ID `com.ccode.dev`、项目 `.ccode/`、本机 `~/ccode/`、Codex provider `ccode`），数据和配置位置不随展示名改动。

想以「第一次打开」的状态体验或测试（空家目录、独立 bundle ID、端口 17577）：`scripts/dev-sandbox.sh`（`--reset` 清空重来）。

开发预览必须用 `npm run tauri:dev`（窗口标题 **Mesa Dev - 热更新**，bundle ID `com.ccode.dev.hmr`）。不要用 `/Applications/Mesa.app` 或旧打包前端做界面验收。

推到 main 会跑 macOS 与 Windows 的测试。tag `v*` 或手动 dispatch 打 macOS（Apple 芯片、Intel）与 Windows 的安装包，并创建 Release 草稿（含自动更新签名包）。应用内看到的「更新说明」取自 `CHANGELOG.md` 对应版本段（缺则 CI 失败），发版前先写好。仓库配齐六个 `APPLE_*` secrets 后，macOS 包自动签名公证；配好更新镜像的变量与 secrets 后，Release 一发布就同步到国内镜像、之后打的包先从镜像检查更新（两者都见 [docs/release.md](docs/release.md)）。

## 反馈与参与

遇到问题或有想法，用应用内侧栏左下菜单（侧栏隐藏时点顶栏「? 帮助」）里的「**发送反馈**」表单直接提交（不需要 GitHub 账号），或到 [Issues](../../issues) 提出。缺陷请附应用内「设置 → 诊断」导出的日志。不要在反馈或 Issue 里贴 API 密钥或 token。

想改代码先看 [CONTRIBUTING.md](CONTRIBUTING.md)。安全问题的报告方式见 [SECURITY.md](SECURITY.md)。

## 现在不做

- macOS 安装包还没有 Apple 签名公证（发版流程已接好，等 Apple 开发者账号）。首次打开若提示「已损坏」，按上面的 `xattr` 命令处理。
- Windows 安装包还没有代码签名，首次安装会被 SmartScreen 拦一下，按上面的说明继续。
- 暂不提供 Linux 安装包。
- 不是系统综述工具，也不做 Meta 分析。
- 客户端接力目前只覆盖 Codex 客户端与 Claude 桌面版；其余八家要么没有读同一份会话存储的客户端，要么只能打开项目，暂不显示入口。
- 不在 PDF 文件本身上写批注（沉浸阅读的高亮批注记进笔记）；不做多人协作、SSH 远程执行、云端会话同步。

## 许可与商标

本项目按 [Apache-2.0](LICENSE) 发布，附带 [NOTICE](NOTICE)。Apache-2.0 不授予商标权：**"Mesa" 名称与图标归项目维护方，不随代码许可授权**。介绍、评测、原样转发可以直接用；对外发布修改版要换名换图标，细则见 [TRADEMARKS.md](TRADEMARKS.md)。Mesa 不是 Claude Code、Codex 等任何 CLI 的官方产品，各家名称与商标归其所有者；本项目与 [Mesa 3D 图形库](https://mesa3d.org/) 等同名项目无关联。

内嵌的 JetBrains Mono 与 KaTeX 字体按 SIL OFL 1.1 再分发；第三方组件清单见 [docs/licenses/THIRD-PARTY.md](docs/licenses/THIRD-PARTY.md)（随包版本由构建脚本生成，应用内「设置 → 更新与关于 → 开源许可与致谢」可查看）。

## 致谢

Mesa 的机制设计参考了三个开源项目（学机制与取舍，未复制代码）：

- [cc-switch](https://github.com/farion1231/cc-switch)（MIT）— provider 预设、配置同步与订阅余量口径
- [waveterm](https://github.com/wavetermdev/waveterm)（Apache-2.0）— block/workspace 对象模型与注意力标记思路
- [VS Code](https://github.com/microsoft/vscode)（MIT）— 文件树、编辑器标签与面板布局

等宽字体 [JetBrains Mono](https://www.jetbrains.com/lp/mono/)（OFL 1.1）；平台标识图标来自 [lobe-icons](https://github.com/lobehub/lobe-icons)（MIT，经 cc-switch 引入），用于标明套餐 / 网关所属平台；许可全文见 [THIRD-PARTY.md](docs/licenses/THIRD-PARTY.md)。

## 技术栈

Tauri v2 · React 19 · TypeScript · Tailwind CSS v4 · zustand · xterm.js · Monaco Editor · Rust（rusqlite / portable-pty / notify）
