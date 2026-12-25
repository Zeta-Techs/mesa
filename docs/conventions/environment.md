# 本机环境档案（踩坑记录）

> 2026-09-22 自 AGENTS.md「本机环境档案」迁入（原文未改）。
> **涉网络下载、跨平台行为、构建异常、装依赖、开第二开发实例前必读**。
> git/CI 提交纪律与 dev 端口规则留在 AGENTS.md（每会话都要用）。


- **网络：访问 GitHub/raw/formulae.brew.sh 很慢**。必须用镜像：crates → rsproxy（已配）；rustup → TUNA；brew 元数据 → `HOMEBREW_API_DOMAIN` 指 TUNA（仍有效）；brew bottle → **平铺镜像已死**（TUNA/中科大/腾讯/阿里 2026-09-19 实测 403/404，`HOMEBREW_BOTTLE_DOMAIN` 形同虚设），改 `HOMEBREW_ARTIFACT_DOMAIN=https://ghcr.nju.edu.cn`（南大 ghcr 代理，bottle 实测 6.7MB/s vs ghcr 直连 73KB/s；**但有代理时不设**（2026-11-06，`brew_env_pairs` 的 proxy 参数，代理 = 继承的 `*_proxy` 变量或设置页出网代理）：南大对没缓存过的新 bottle 要现回源、直连 ~210KB/s，继承来的代理不会把南大放进 NO_PROXY、经 Clash 0 字节卡死；qwen-code 0.26.7 77MB 南大 400 秒未完 vs 经代理直连 ghcr 整套 fetch 7.5 秒，CLI 发版勤、更新碰上的几乎都是新包；非 ghcr URL 代理 404 后 brew 自动回落原地址，已在 updater.rs 内置）；npm 如变慢 → `registry.npmmirror.com`。ghcr/GitHub Release 直连仅 ~73KB/s，tap/cask 大包（如 opencode 46MB）直连仍要十几分钟——注意：**CLI 子进程（curl/brew/npm）不读 macOS 系统代理，只认环境变量**，Mesa 下载侧已按设置页「出网代理」注入（`download_proxy_env`），镜像主机进 NO_PROXY 直连；更新超时改「10 分钟无输出闲置判死 + 30 分钟硬上限」。**brew 7 下 cask 只打一行 `Fetching downloads for:`、不出进度**（2026-11-03：claude-code 275MB 经代理 143KB/s，10 分钟无输出被判死，其实已下到一大半），所以 brew 另看缓存 `downloads/*.incomplete` 在不在长（`updater::brew_incomplete_bytes`）：长了算有动静、在更新面板用 `\r` 原地刷「下载中：已下载 X MB · Y KB/s」，下载一直在长时硬上限放到 3 小时。判死时先按 ppid 杀掉另起进程组的子孙（`pty::kill_descendants`——brew 拉起的 curl 自成一组，只杀进程组会留孤儿接着下、占着下载锁，之后每次更新等锁 180 秒失败），再杀进程组。
- **brew 异常先 `brew doctor`**，别先怀疑应用代码。
- **TinyTeX 补宏包（`tlmgr install`）走默认源会失败**：本机 2026-10-29 实测默认源 `tlnet.yihui.org` 拉 `texlive.tlpdb` 报 checksum digest disagree。改带 `--repository https://mirrors.tuna.tsinghua.edu.cn/CTAN/systems/texlive/tlnet`；镜像版本比本机 tlmgr 新时先同源 `tlmgr update --self` 再装。Quarto 装的 TinyTeX 自带 latexmk、biber、bibtex，不带 ctex（中文稿要补装）。
- **macOS 钥匙串对未签名开发构建会因 cdhash 失配丢条目**——密钥存储弃用钥匙串，改 0600 `keys.json`（勿改回）。
- **管道输出块缓冲**：brew/npm 检测到非 TTY 会块缓冲导致"无输出"假象——安装/更新命令必须在 PTY 里跑（别退回管道）。
- **Homebrew 7 安装默认问 `[y/n]`**（2026-09-30 实证：诊断页装 tectonic 停在 “Do you want to proceed?”）。应用内 brew 一律设 `HOMEBREW_NO_ASK=1`，等价 `--yes`。pip 安装加 `--no-input`。诊断页那一行没有输入框。若环境变量没盖住、日志里仍出现 `[y/n]`，安装读端再自动写一次 `y`，最多 5 次。Git、Node、Quarto、TeX、字体和 CLI 更新走同一条 brew 管线。PyMuPDF 与 Pillow 走 pip。winget 本来就带 `--disable-interactivity`。
- **诊断页一键安装**（2026-09-30）：Quarto 走 `brew install --cask quarto` / winget `Posit.Quarto`。TeX 装 tectonic（`brew install tectonic` / winget `TectonicTypesetting.Tectonic`），已有 xelatex 或 pdflatex 不再装。PyMuPDF 与 Pillow 走 `python3 -m pip install`，碰到 externally-managed-environment 再加 `--user`，不使用 `--break-system-packages`。Linux 只给 apt 或官网指引，不代跑 sudo。
- **从访达打开的 Mesa 读一次登录 shell 的环境**（2026-10-27 用户拍板，照 VS Code `getResolvedShellEnv`）：launchd 只给短 PATH、
  没有 LANG，`.zshrc` / `.zprofile` 里的 conda、Homebrew、版本管理器都没有（本机实测安装版 python3 落到 Xcode 自带、没有 PyMuPDF，
  node 是 v26 而终端是 v22）。`lib.rs::run()` 起线程前依次：`process::ensure_utf8_locale` → `shell_env::import_login_shell_env`
  → `agents::extend_process_path`（兜底，shell PATH 里没有的候选目录补在末尾）。读法：`$SHELL -i -l -c` 打印两个随机标记夹着的
  `/usr/bin/env -0`，带 `MESA_RESOLVING_ENVIRONMENT=1`，5 秒超时整组收掉并回落；进程已有 `SHLVL`（从终端启动，开发版即此）、
  Windows、nu / xonsh / pwsh 不读。**凭据类不带**：`_API_KEY` `_KEY` `_TOKEN` `_SECRET` `_PASSWORD` 等后缀、十家 Agent 的变量前缀
  （`ANTHROPIC_` `OPENAI_` `CLAUDE_` …，单测钉住 agent_specs 的净化表全被拦），shell 自身与 Mesa 自管的键也不带。
  **例外：各家配置目录的搬迁变量要带**（`CLAUDE_CONFIG_DIR` `CODEX_HOME` `GEMINI_CLI_HOME` `QWEN_HOME` `KIMI_CODE_HOME`
  `KIMI_SHARE_DIR` `CODEBUDDY_CONFIG_DIR` `GROK_HOME`，2026-10-30；OpenCode 会话库位置 `OPENCODE_DB`、Qwen 运行时目录 `QWEN_RUNTIME_DIR`、Cursor 会话目录 `CURSOR_DATA_DIR` 2026-11-01 补）：不是凭据，不带的话 Mesa 与终端里的 CLI 读的不是同一个目录。
  应用日志记一行用时与个数，不记名字和值。**验收不用打包**：只起 Vite（`npm run dev -- --host 127.0.0.1`）后
  `launchctl submit -l com.ccode.gui-probe -- <仓库>/src-tauri/target/debug/ccode`，拿到的就是 launchd 环境；`launchctl remove` 收掉
  （submit 的任务退出会被拉起）。启动 Agent 子进程等新调用点不需另做什么，继承进程环境即可。
  **内置终端的交互 shell 启动前清掉 conda 激活状态**（`CONDA_SHLVL` / `CONDA_PREFIX[_n]` / `CONDA_DEFAULT_ENV` / `CONDA_PROMPT_MODIFIER`，
  `pty.rs is_conda_activation_var`）：shell 自己会跑 rc 的 conda 初始化，继承的「已激活」让它跳过激活，而 `/etc/zprofile` 的 path_helper
  已把 PATH 重排，终端里 python3 就落到 /usr/bin（2026-10-27 实测）。~~Agent 与后台命令不经 rc，照旧继承。~~
  **2026-11-10 改到 Mesa 启动时整进程去掉**（`shell_env::clear_conda_activation`，起线程前、读登录 shell 之后；开发版从终端启动也做）：
  Codex 跑命令用登录 shell 加 rc 快照，同样跳过激活、`python3` 落到 /usr/bin，HER 分路精读报 No module named 'fitz'
  （`codex exec` 带这四个变量复现、去掉即落回 conda）。conda 本体位置（`CONDA_EXE` 等）不去。
- **Agent 跑 Python 用 `MESA_PYTHON`**（2026-11-10）：只排 PATH 救不回来——Agent 经登录 shell 跑命令，`/etc/zprofile` 的 path_helper
  把 `/etc/paths` 里的系统目录挪到最前，继承来的顺序全被打乱。所以起 Agent（PTY、无头运行、Codex app-server）时注入
  `MESA_PYTHON` = `dep_check::agent_python_env`（与体检显示、一键安装同一个 Python，`usable_python` 每次重找都刷新缓存），
  任务书与项目说明的「本机 Python」节各平台都写「跑 Python 用它、技能里的 `python3 …` 也换」（`project-context.ts pythonHints`），
  为空才退回 `python3` / `python`。技能文本不改（技能在 Mesa 外也用）。
- **Windows 装 Agent 走 winget 的三个坑**（2026-10-31 本机实证 + winget 源码核对）：
  ①**没开开发者模式就没有 Links 链接**：winget portable 包本该在 `%LOCALAPPDATA%\Microsoft\WinGet\Links` 建符号链接，
  普通用户（开发者模式关、非管理员，新用户的默认状态）建不了，winget 改把 `WinGet\Packages\<包>_…` 写进用户 PATH
  （输出「已修改路径环境变量」；`PortableInstaller.cpp` 的回落）。已在跑的 Mesa 进程 PATH 拿不到它，所以 Windows 上
  `agents::resolve_binary` 在候选目录也 miss 后再读一次注册表 PATH（`process::child_path`）——不要把 `WinGet\Packages\*`
  逐个塞进候选目录。②**portable 不等于免管理员**：winget 会装清单里的依赖，Codex、Grok 依赖 `Microsoft.VCRedist.2015+`
  （只有全机安装，弹 UAC），Kimi 依赖 `Git.Git`；依赖变了改 `src/agent-install-notes.ts` 的名单。③**winget 不读
  `HTTPS_PROXY`**：代理只认系统代理或管理员设的 DefaultProxy，`--proxy` 要管理员先开 ProxyCommandLineOptions，Mesa 的
  出网代理对它无效，界面提示改说「打开系统代理」。实测装卸后 winget 会把用户 PATH 从 REG_SZ 改成 REG_EXPAND_SZ、末尾多一个分号。
- **GUI 应用 PATH 很短**：打包应用可能找不到 npm 装的 CLI（开发模式不受影响）；统一经 `agents::resolve_binary` 候选目录兜底解析。
  **只找到 CLI 不够**（2026-10-27 本机实证）：npm 装的 Codex / Gemini / CodeBuddy 是 `#!/usr/bin/env node` 脚本，子进程沿用
  Finder 给的 `/usr/bin:/bin:/usr/sbin:/sbin:/usr/local/bin` 找不到 Homebrew 的 node，一起就退 127，打包版标签一片空白。
  所以 macOS / Linux 启动时先 `agents::extend_process_path`：把候选目录里存在的追加到本进程 PATH 末尾（原有顺序不动、不重复），
  之后起的 Agent、app-server、MCP 服务器和它们再起的工具都继承这份；必须在起任何线程之前调。官网 pkg 装的 node 落在
  `/usr/local/bin`，所以别人的机器没事、Apple 芯片 + Homebrew 的机器才出事——验收这类问题要在 Homebrew node 的机器上看打包版。
  Mesa 开着时用户新装的程序同理（PATH 只在启动时读一次）：新增依赖要给它的默认安装落点进候选目录，装完不重启也认得——
  如 PowerShell 7（`%ProgramFiles%\PowerShell\7`）、「仅为我安装」的 Git Bash（`%LOCALAPPDATA%\Programs\Git\bin`，`agents::git_bash_default_paths`）（2026-10-21）。
  **子进程那一侧在 Windows 上同样要补**（2026-10-29 排查打包版）：Windows 进程的 PATH 只在启动时从注册表拼一次，一键补齐装的 Git / Node.js
  写进了注册表，Mesa 起的 Agent、内置终端、MCP 服务器继承的仍是旧 PATH，Agent 里 `git` `node` `npx` 全都找不到、重启 Mesa 才好
  （开发机看不出来：工具早就装好了）。`process::child_path` 读注册表（系统 + 用户）PATH，把新出现的目录补在子进程 PATH 末尾，
  `background_command`、`pty_command`、内置终端 shell、安装命令统一走它；新增绕开这几个入口直接 `CommandBuilder::new` 起长期子进程的地方也要接上。
  **macOS / Linux 同一入口**（2026-10-30 合入 Windows 修复时补）：启动时 `extend_process_path` 只补**当时已存在**的候选目录，Mesa 开着时
  一键补齐装出来的新目录（`/Applications/quarto/bin`、`Python.framework`、`~/Library/TinyTeX/bin/…`）不在 PATH 上；`child_path` 在 unix 上
  按 `binary_candidate_dirs` 再补一次（全是固定路径，十几次 stat）。新增依赖的默认落点进候选目录，两个平台就都不用重启。
- **macOS GUI 应用默认软文件描述符上限只有 256**（2026-11-24 打包版实证：`launchctl limit maxfiles` 为 `256 unlimited`，而终端启动的开发版 `ulimit -Sn` 为 `1048575`）。Mesa 常驻 WebKit/Tauri/SQLite/PTY 已占约 70 个 FD，遇到多个活跃工作区并发跑 9 路并行 `git` 的 `workspace_health` 会撞 `Too many open files (os error 24)`（`EMFILE`），导致工作区偶发显示「检查失败」且重试仍失败。启动起线程前由 `process::raise_nofile_limit()`（`lib.rs::run` 与 `background_core::run`）把软上限抬到 `min(rlim_max, 10240)`（已在目标之上不动），前端 `WorkspacesPage` 同步给 `workspace_drift` / `workspace_health` 设并发上限（4 / 3），并在详情弹窗透出真实失败原因。
- **macOS GUI 应用也没有 LANG**（2026-10-27 本机实证：打包版 Mesa 与它起的 Codex 进程环境里只有短 PATH 和 `__CF_USER_TEXT_ENCODING`）。
  子进程都跑在 C 语言环境：`lsof` 把中文路径转义成 `\xe7…`、`ls` 显示 `????`、zsh 里打中文变 `<e7>`。启动时最先
  调 `process::ensure_utf8_locale`（再读 shell 环境，rc 里自己设了 LANG 的以 rc 为准）：LANG / LC_ALL / LC_CTYPE 都没有才补 `LANG=<系统地区>.UTF-8`（NSLocale，本机无该 locale 回落 en_US.UTF-8），
  同「终端」App 的默认做法。此外**解析外部程序输出里的路径时不依赖 locale**：进程 cwd 走 sysinfo（proc_pidinfo / /proc），不起 lsof。
  开发版从终端启动、继承了 LANG，这类问题只在打包版出现，验收要看打包版。
- **Windows 正式版没有父控制台**：后台 `git/cmd/netstat/tasklist/CLI --version` 等若直接 `Command::new` 会反复创建
  `conhost.exe` 闪窗；所有不需要独立可见窗口的命令必须走 `process::background_command`，统一加 `CREATE_NO_WINDOW`
  并在 spawn/wait 边界登记脱敏参数与生命周期。该包装和进程扫描（2 秒一次；2026-10-29 由 250ms 放宽——每次枚举全系统要 8–15ms，250ms 常驻约占一个核的 3%）只在 Windows 生效；macOS/Linux 直接返回标准
  `Command`、不启动诊断监控线程。只有用户明确打开的外部终端允许保留可见窗口。
  Windows 外部终端由设置页二选一：`cmd`（默认）走 `start cmd.exe /K <binary> <args>`，密钥在父进程
  环境块经 start 继承，不经 PowerShell；`powershell` 走 `start powershell.exe -NoExit -File wrapper`。
  复合 start 行必须 `raw_arg` 直投。启动热路径禁止同步跑 icacls。
- **本机 CLI 安装情况**：claude/codex/gemini/qwen/opencode/codebuddy 均已装（brew 或 npm，检测见 updater.rs 报告）；kimi 为新版（~/.kimi-code）。
- **macOS 的 `/usr/bin/git` 是 CLT stub**：没装 Xcode 命令行工具时 which 也能命中它，直接跑会弹系统安装窗、
  还会被版本探测的 5s 超时杀掉——判定必须先用 `xcode-select -p`（background_command）探 CLT 在不在，
  stub 场景禁跑 `git --version`（dep_check.rs 的 clt_stub 三态就是这么来的，别退回直接探测）。
- **Xcode 许可未同意会让热更新窗口消失**：`xcode-select -p` 指向 `/Applications/Xcode.app` 时，未 `sudo xcodebuild -license` 则 `xcrun --sdk macosx --show-sdk-path` 失败、Rust 链接退出 69，`tauri:dev` 只剩 Vite 占 17575、Mesa Dev 窗口没了。本机已装 CLT 时开发编译改 `DEVELOPER_DIR=/Library/Developer/CommandLineTools`，不要改端口、不要另起配置外实例。用户同意 Xcode 许可后可去掉该变量。
- **Windows npm 系 CLI 是 .cmd 批处理 shim**：CreateProcess/ConPTY 直接起报 os error 193；同目录还有同名无扩展名
  shell 脚本，`find_in_dirs` 必须 exe/cmd 优先于裸名（裸名只兜底）。且 ConPTY 里 npm 会发 DSR 光标位置查询
  （ESC[6n）并读 stdin 等回答，无人应答永久挂起——`run_streaming_pty` 的 reader 代答 ESC[24;120R。
  shim 深化（解析 JS 入口改 node 直启）统一在 `process.rs`：`pty_command`（PTY）与 `background_command`（后台）
  双入口同一口径，npm.cmd 自身走固定布局 special case。
  **2026-10-20 补齐两种 shim**：npm 装的 Claude Code、OpenCode 的 shim 直接调原生 exe（`"%dp0%\…\bin\claude.exe" %*`）→
  直启那个 exe（`exe_from_cmd_shim`）；CodeBuddy 的入口是无扩展名的 node 脚本 → 确认首行 node shebang 后 node 直启。
  **硬约束：Agent CLI 的参数不得经 `cmd /c call` 传**——cmd 不认 `\"`，引号按开关切换：引号里的 `|` `&` 跑到外面被当管道 /
  命令分隔、`%变量%` 被展开（实测把整条 PATH 塞进了首条消息）、`^` 被加倍、多行参数只剩第一行。实测后果：官方账号的
  Claude 带内联 `--settings`（hooks matcher 含 `|`）直接起不来；聊天层随启动带的首条消息多行被截断。cmd 包装只作认不出
  shim 时的最后兜底；Windows 上给 CLI 的 JSON 设置一律落文件传路径（chat_channel prepare 的 settings.json）。
- **Windows 硬化规则（2026-10-19 全量排查定稿）**：
  - 路径：`fs::canonicalize` 在 Windows 产出 `\\?\` 前缀，存库 / 回给前端 / 写进给 Agent 的指令前一律走
    `paths::canonicalize_plain`；跨来源比较一律 `paths::same_path` / `path_within`；前端相对化用 `path-utils.relativeUnder`。
  - 删工作区：Windows 不能删除正被进程当作 cwd 的目录（`git worktree remove --force` 会删一半），有任何终端
    （含普通 shell）开在工作树里先拒绝并点名，不强删（`pty::ensure_workspace_free`）。
  - 原子写：`storage::replace` 只对 os error 5/32/33（杀毒、索引、OneDrive 短暂占用）有限重试；git 调用一律带
    `core.longpaths=true`（`git_info::PLATFORM_GIT_CONFIG`）。
  - 命令输出：禁止按本地化文案判断成败（中文 Windows 是 GBK），用退出码；PowerShell 脚本开头先切 UTF-8；
    `clip.exe` 写 UTF-16LE+BOM；每个 **Mesa 自己起的** Python 子进程带 `PYTHONUTF8=1` / `PYTHONIOENCODING=utf-8`；
    **Agent 起的 Python**（PTY 子进程与无头 Agent 运行）由 `process::agent_python_io_env` 只补 `PYTHONIOENCODING=utf-8`（用户自设则不动）——
    不补 `PYTHONUTF8`，它连 `open()` 默认编码一起改，会让 Agent 读 GBK 数据文件的脚本变样（2026-10-21：管道里打印 `²` 报 UnicodeEncodeError、
    中文读回乱码）；netstat 按列位置解析且
    同时查 `tcp` 与 `tcpv6`；Windows 上结束进程一律 `kill_process_tree` / `taskkill /T /F`。
  - Windows 上一般没装 poppler：Claude Code 读 PDF 要 `pdftoppm` 转页图，直接报错，Agent 只能抽文字层、图看不到
    （2026-10-23 HER 精读步）。读 PDF 的步骤（lit-notes / review-figures、输入里提到 PDF、或项目资源挂着 PDF——大纲步同日实证）在 Windows 任务书「本机 Python」节
    多带一行：PyMuPDF 抽字，看图先 `get_pixmap` 存成图片再读（`task-md.ts`；PyMuPDF 是依赖检查里的一项）。
    macOS 默认同样没有 poppler（Claude Code 的报错本身就叫人 `brew install poppler`；论文多超过 10 页，Read 必须按页读，
    就要 pdftoppm），所以 macOS / Linux 任务书单列「读 PDF」一节，写成「报 pdftoppm is not installed 时改用 PyMuPDF」（2026-10-25 合并 Windows 分支时补）。
  - 把文件交给外部文献软件导入（2026-10-23 Windows 实测）：「用 Zotero 打开」在 Windows 上是拿路径当裸参数起 zotero.exe，
    Zotero 命令行只认 `-file <路径>` / `-url file:///…`，裸参数不理——Zotero 开了、不导入；所以 Windows 直起 `zotero.exe -url file:///…`
    （`zotero.rs hand_file_to_zotero`；URL 百分号编码成纯 ASCII——用 `-file <中文路径>` 时转给已开着的 Zotero 那一程路径变样，
    弹了导入确认又报「不支持所选文件的格式」）。
    **Zotero 6 导不进任何 RIS / BibTeX**（同日用户调试日志实证）：它自动更新来的 2026 年格式转换器在 Firefox 60 内核上解析失败
    （RIS.js 字符串里有 U+2028、BibTeX.js 正则用了新写法），导入一律「不支持所选文件的格式」。同步前读 application.ini 的版本，
    低于 7 直接提示升级、不交文件（`zotero.rs installed_zotero_version`；Zotero 7 起 ini 在 app/ 子目录，两处都看）。插件 .xpi 在 Windows 上没有命令行装法，只给路径让人在插件管理里从文件装。
    EndNote 可能装在 D 盘等非默认目录，只扫 Program Files 找不到：先查注册表（App Paths、`.enw` 打开命令、
    ISI ResearchSoft 各版本的 CFDIR，`process::reg_string` 只读），`EndNote.exe <文件>` 即 Direct Export，自动认 RIS。
  - 写进 CLI 配置的 Windows hooks 不得含内联 PowerShell、`$` 或单引号（会被 bash / PowerShell / cmd 宿主吞掉），
    逻辑放 `.ps1`、命令只带双引号路径与一个截断字节数（`ccode-hook.ps1` 与 unix 命令同语义：记「unix 秒 + 标签号 `CCODE_TAB_ID`」前缀、超 Cap 截断；聊天层启动注入每次启动 `ensure_win_hook_script` 保证脚本在且正文是当前版）；读任何 CLI 配置（JSON / TOML）先 `mcp::strip_bom`；读失败报错，不得当文件不存在。
  - 外部 cmd 拉起用 `/S /K "<整行>"` + 外层 `^` 转义；带 `%` 或换行的参数走 `.cmd` 包装，只有包装里才把 `%` 翻倍。
  - 内嵌终端的 PowerShell 带 `-ExecutionPolicy Bypass`（仅本进程）；复制给用户粘贴的命令写 `.exe` / `.cmd` 绝对路径，
    不写裸名（裸名先命中 npm 的 `.ps1`，被 Restricted 策略拦）；往 shell 写命令以 `\r` 结尾、单引号用 `''` 转义。
  - 界面：自绘标题栏恒在最上，页内全屏层（z-30 等非模态层）在 Windows 从标题栏下沿起铺，模态弹窗遮罩（`.ccode-modal-backdrop`）与整窗覆盖层（`ccode-covers-titlebar`，如沉浸阅读）从 `top: 0` 整窗均匀压暗（2026-12-21 对齐 macOS 与主流桌面客户端，消除顶部 42px 亮条割裂；沉浸阅读自带拖拽区与 `WindowControls`）；WebView2 的刷新 / 打印 / 查找 / 后退快捷键与默认右键
    由 `windows-shell.ts` 收口；Windows 10 无 Mica 时 `data-material=none` 回实心底。
    **z-30 全屏页（全屏阅读 / 编辑、流水线编辑器、保存历史）三个平台都从标题栏下沿起铺**（2026-10-25，macOS 上它们的头一行与红绿灯、
    右上帮助 / ⌘K / 待处理叠字）；新增全屏页照用 `fixed inset-0 z-30`，要盖标题栏的才加 `ccode-covers-titlebar` 并自己给红绿灯让位。
- **Windows 二批（2026-10-20，用户「全部做」）**：
  - hooks 原生小程序：每次启动注入的 Claude Code / CodeBuddy 的 hook 命令用随包的 `mesa_helper hook`（~0.1 秒，PowerShell 约 1.2 秒），
    找到就同步跑；**开发态** `target/debug/mesa_helper.exe` 会被 tauri-build 的 0 字节占位反复覆盖，要用就先
    `cargo build --bin mesa_helper`（真身在 `target/debug/deps/`，`hooks::native_hook_exe` 会去那里找），没建就退回 PowerShell 脚本。
    出图工具（`MESA_IMAGE_TOOL`）同一个 helper、同一个查找口 `image_gen::find_bundled_helper`（2026-10-26：出图曾漏找 deps/，
    开发版设置卡一直报「没找到随包的出图工具」）；新加用 helper 的地方一律走它，不另写查找。**三平台同病**（同日 Mac 实测）：
    tauri-build 拿 `binaries/` 里的 sidecar 覆盖 `target/debug/mesa_helper`——没打过包是 0 字节占位，打过包是那次的旧 release
    （开发版会一直用着旧 helper）；macOS / Linux 上 deps/ 里的真身名字带哈希（`mesa_helper-<哈希>`）。所以开发态（debug 构建）
    先按修改时间找 deps/ 里 cargo 建的那份，`cargo test` 的同名测试壳试跑 `--probe` 认不出来自动跳过。
    ~~浏览器桥（`browser_bridge::helper_exe_path`，写进 NativeMessagingHosts 清单）同样先走它、试跑 `browser-bridge --probe`~~（2026-11-09 浏览器扩展与桥整个撤掉；当日记录：
    旧口径直接取 target/debug/mesa_helper，装进浏览器的是 11-07 打包的旧 helper，扩展永远「未连接」；同日代下队列撤掉后探针从 `paper` 改为 `browser-bridge`，认的是会把扩展心跳记进 `browser-bridge-seen` 的新版）；
    开发态改了 helper 或扩展后：`cargo build --bin mesa_helper`，再到设置点一次「安装…」、浏览器扩展卡上点一次重新加载。
    写进全局配置的三家（Gemini / Kimi / Grok）用拷到 `hooks-state/ccode-hook.exe` 的那份、程序路径**不加引号、用正斜杠**——
    Gemini 在 PowerShell 里跑 hook，双引号开头的命令它不认；这种写法 cmd /s /c、powershell -Command、bash -c 都认（实测）。
    路径带空格或 `&()%` 之类就退回 `.ps1`。启动时开关已开的几家按当前该用的写法重写一次（写前备份）。
  - 内置终端 shell 可选（设置 → 终端），`cd` 后的目录靠 shell 写记录文件（PowerShell 包 prompt、Git Bash 用 PROMPT_COMMAND 跑 `pwd -W`），
    cmd 读进程 PEB——PowerShell 的 Set-Location 不改进程工作目录，读 PEB 拿不到。
  - Cursor CLI 有 Windows 原生安装器：`irm 'https://cursor.com/install?win32=true' | iex`，装到 `%LOCALAPPDATA%\cursor-agent`，
    `cursor-agent.cmd` 转手 PowerShell 再起 `versions\<版本>\node.exe index.js`；Mesa 直启后两者（`--version` 2.6 秒 → 0.9 秒）。
  - Codex 无头 `exec -s workspace-write` 在 Windows 上靠 Codex 自己的沙箱：`config.toml` 没有 `[windows] sandbox` 时命令一律
    「blocked by policy」，定时任务跑不了命令；`unelevated` 能跑（第一次约 20–30 秒，给工作树每个文件加一条给沙箱身份的「修改」权限，
    主仓与 .git 不动），但 Codex 0.163 下 shell 起在 PowerShell 自己的安装目录（5.1 / 7 都是），相对路径写被拒、绝对路径正常；
    `elevated` 正常但要管理员初始化，Codex 没有命令行能做。用户确认（设置 `codex_win_sandbox_consent`）后 Mesa 给定时运行加
    `-c windows.sandbox="unelevated"` 并在任务说明里要求写绝对路径；用户自己配了照用户的（agent_specs.rs / ai.rs / scheduler.rs）。
    核对时用临时 CODEX_HOME；用真实 CODEX_HOME 跑会往 `~/.codex/cap_sid` 记下工作目录。**不要**在测试里配 `elevated`（初始化会弹 UAC）。
  - 本机跑 `npm test`：PATH 上第一个 `python` 是应用商店占位（退出码 9009），依赖 Python 的十几条测试会红；把
    `%LOCALAPPDATA%\Programs\Python\Python313` 放到 PATH 前面再跑。不是代码问题。
  - Agent 在 Git Bash 里用 heredoc（`<<'EOF'`）生成含 `\\` 的源码或脚本时反斜杠会被吞一半（2026-10-20 实证：写进去的 `'\\'`
    变成 `'\'`、`\b` 变成退格符），含反斜杠的改动用编辑工具直接改。
- **Windows 上 Python 的 `tempfile` 目录在 Codex 沙箱里写不进（2026-12-25 实证）**：Python 3.12.4 起 `mkdtemp` / `TemporaryDirectory`
  把目录权限收紧到本人和系统，沙箱的受限令牌连自己刚建的目录都进不去（`[WinError 5] 拒绝访问`），替代渲染、Word 字体模板、示意图渲染都中过。
  随包脚本一律用 `scratch_dir`（Windows 上普通 `mkdir`，权限照上级目录继承；其他系统仍用 `tempfile`），`tests/repo-hygiene.test.ts` 守门。
- **Windows 上 Codex 的 elevated 沙箱看不到用户目录里的工具（2026-10-21 实证）**：Codex 配置 `[windows] sandbox = "elevated"`
  （较安全的一档）时，命令以 Codex 建的本地账户 `CodexSandboxOffline` / `CodexSandboxOnline` 运行，
  这个账户读不了 `C:\Users\<你>\`。装在用户目录里的程序——python.org 默认的「仅为我安装」Python（`%LOCALAPPDATA%\Programs\Python`）、
  它带的 `py` 启动器、winget 用户范围的包——在 Codex 里一律 `not recognized`，直接按全路径跑报「拒绝访问」；
  装在 `C:\Program Files` 的（Node、Git、全机 Python）照常能用。外部终端跑 Codex 同样如此，与 Mesa 无关。
  解决：工具装成全机（Python 安装器勾 *Install for all users*，或 `InstallAllUsers=1 PrependPath=1`，需管理员确认）；
  或用户自己把 Codex 改成 `sandbox = "unelevated"`（用本人账号加受限令牌，能读用户目录，隔离弱一档）——**Mesa 不改这项**，
  只有定时任务经用户确认后临时加 `-c windows.sandbox="unelevated"`（agent_specs.rs）。
  连带两点：①系统 PATH 里 `WindowsApps`（应用商店 python 占位）排在用户 PATH 之前，「仅为我安装」的 Python 即使不在沙箱里，
  `python` 也先命中占位；全机安装带 PrependPath 会排到占位前面。②Mesa 诊断页「一键补齐」装 Python 原走 winget `--scope user`
  （免管理员确认），装出来的正是这种 Codex elevated 沙箱看不到的 Python——同日改为 `--scope machine` +
  `InstallAllUsers=1 PrependPath=1`（dep_check.rs，弹一次管理员确认，同 Node）。PyMuPDF / Pillow 同理：普通权限的 pip
  写不进全机 Python 的 site-packages，会自己退到 `%APPDATA%\Python`（沙箱同样看不到），所以 Python 在 `%ProgramFiles%`
  下时经 `Start-Process -Verb RunAs` 以管理员跑 pip（`dep_check::pip_elevated`：输出写日志、边等边推界面；用户点「否」
  没有日志，退回普通权限装）。手动核对 `cargo test --lib pip_elevated_real -- --ignored --nocapture`（会弹 UAC）。
  **同一沙箱的 HTTPS（2026-10-21 实证，上游未修：openai/codex#17459 / #46726 / #50582）**：沙箱账户不加载用户配置文件，
  走 Windows Schannel 的 HTTPS 全部报 `SEC_E_NO_CREDENTIALS`——`curl.exe`、`Invoke-WebRequest` / `Invoke-RestMethod`、`git` https
  （联网档 `CodexSandboxOnline` 与 `unelevated` 档都一样；连接本身是通的，模型常误判成「沙箱禁网」）；自带 OpenSSL 的 Node `fetch`、
  Python `urllib` 正常。Mesa 在 Windows 附加给 Codex 的说明（`codex_windows_patch_note.md`）写明这条、让它改用 Node / Python
  或申请跳出沙箱：同一问题（查 crates.io 上 Tauri 版本）从 9 条命令多数失败降到 3 条（首条因没带 User-Agent 被拒，已补进说明）。
  本机已于当日改为全机安装 3.13.15（`C:\Program Files\Python313`，含 pillow / pymupdf），沙箱里 `python` / `py` 均可用。
- **Windows 跑 `cargo test` 报 0xc0000139（STATUS_ENTRYPOINT_NOT_FOUND，2026-10-22 本机实证，2026-10-25 已从根上修）**：tauri-build 把应用
  manifest 编进资源、只链给 bin，lib 测试 exe 没有 manifest，comctl32 落到 5.82，缺 `TaskDialogIndirect`，进程一启动就退，一条测试都不跑。
  CI 的 Windows runner 也会碰上（10-21～10-24 主线 build 的 Windows cargo test 有五次就是这样红的，有的 runner 镜像不触发）。
  现在 `src-tauri/build.rs` 在 MSVC 下改由链接器把同一份 manifest（`src-tauri/windows-app-manifest.xml`，与 tauri-build 默认那份相同）
  嵌进所有链接产物，资源里不再放；应用 exe 的 manifest 与原来一致（mt.exe 核对过），`/MANIFESTUAC:NO` 免得链接器多补 trustInfo。
  **不要退回 `tauri_build::build()`**；要改应用 manifest 就改那份 xml。
- **本机内嵌终端用的是 WezTerm 的 ConPTY，别人电脑不是**（2026-10-29 排查打包版）：portable-pty 先按 DLL 搜索顺序找 `conpty.dll`，
  找到就用它和同目录的 `OpenConsole.exe`，找不到才用系统自带的。本机系统 PATH 里有 `C:\Program Files\WezTerm`，开发版和打包版都走 WezTerm 那套
  （进程树里能看到 `WezTerm\OpenConsole.exe`）；没装 WezTerm 的用户走 Windows 自带的。要按别人电脑的样子测，把 WezTerm 从 PATH 里拿掉再起
  （`e2e_channel` 同理）。当日在 Windows 11（26200）上用 `e2e_channel` 对比两套：Claude Code / Codex / Qwen / CodeBuddy / OpenCode 的旁路状态、
  审批菜单、信任菜单、输入框与实时预览读屏结果一致，输出的模式开关、OSC 0 / 7501、24 位色也一致（系统自带那套退出时多发 `?1004l` `?9001l`）。
  **Windows 10 自带的 ConPTY 版本老得多，没测过**（手上没有这样的机器）。2026-12-25 把能在 Windows 11 上核实的核实了：系统自带与 WezTerm 两套
  都会一起来就发 `ESC[?9001h`，标题、OSC 7501 报告、按键记录编码的应答结果一致。Mesa 从此只在见到这句宣告后才用按键记录（`pty_encode.rs`），
  老的 ConPTY 不宣告就照原样写字节：最坏是表情、Codex 的多行换行和浅色底色识别退回不处理，不会往输入框里打出乱码。
- **Windows PDF 预览白屏**：WebView2 + 全局 `color-scheme:dark` 下，pdf.js 默认不透明 2d canvas 与
  `.textLayer { color-scheme:only light }` 会合成整页白块；经典滚动条改 clientWidth 再叠加
  `key={renderKey}` 会拆掉 canvas 振荡闪白。渲染前必须先绑 `alpha:true` 上下文，页宿主锁定 light
  color-scheme，适配宽度走 `nextFitScale` + `scrollbar-gutter: stable`，Windows 关掉 ImageDecoder。
  细则见 `docs/conventions/terminal.md`，勿退回 `page.render({ canvas })` 不预绑上下文、勿把
  ResizeObserver 当强制重挂信号。
- **conda 里的 quarto 在 Apple 芯片上跑不起来**（2026-10-17 本机实证）：miniconda base 装的 quarto 1.9.38 只带
  x86_64 的 deno（`bin/tools/aarch64/deno` 缺失），`quarto --version` 退出码 0 却不输出版本，`quarto pandoc`
  直接报错——综述/论文的渲染与字体脚本都会失败，`tests/manuscript-font.test.ts` 也会红。conda base 在 PATH 前面时
  它会盖过官方版。用官方 pkg（`brew install --cask quarto`，要管理员密码）并 `conda remove quarto` 去掉这个壳；
  依赖体检对它报「跑不起来」（`dep_check::quarto_status`），不再只看文件在不在。
  **官方 pkg 的 PATH 链接可能静默缺失**（2026-10-18 实证）：pkg 往 `/usr/local/bin` 建 `quarto` 链接，Apple 芯片
  机器上这个目录常不存在，装完 PATH 上找不到 quarto（本体在 `/Applications/quarto/bin`）。Mesa 解析已把该目录
  列进候选（`agent_specs::binary_candidate_dirs`），但终端里的 Agent 只认 PATH——开工工具检查会报「不在 PATH 上」；
  本机已 `ln -s /Applications/quarto/bin/quarto ~/.local/bin/quarto`。**brew 下 GitHub Release 大包要带代理**：
  本机系统代理在 127.0.0.1:10808，终端里的 brew/curl 不读系统代理，直连 GitHub 18MB 就断（HTTP/2 PROTOCOL_ERROR），
  `https_proxy=http://127.0.0.1:10808 http_proxy=… brew install --cask quarto` 秒下。
  **卸掉 conda 版 quarto 后要从新终端重启 Mesa**：conda 的激活脚本导出过 `QUARTO_SHARE_PATH`、`QUARTO_DENO`
  等十来个变量，卸载后已经在跑的进程（`tauri dev` 和它拉起的 Mesa、Mesa 里开的终端与 Agent）仍带着，官方版
  quarto 认这些变量，`--version` 读不到、渲染也会失败。依赖体检会点名这些残留变量（`dep_check::stale_quarto_env`）。
- **启动包守卫（2026-10-26）**：`vite build` 里的 `entryGuardPlugin`（vite.config.ts）检查入口连同它静态引入的块，出现
  monaco / mermaid / xterm / pdfjs / mammoth / xlsx 就让构建失败。报错时别加白名单：找到那条静态引用改成 `lazy` / 动态 `import()`。
  `manualChunks` 新增大 vendor 块时，入口也要用的小件（`vite/preload-helper`、`dompurify` 这类）先单独成块，否则会被收进大块、
  入口为一个小函数静态带上整块（当日实证：入口为 `__vitePreload` 带上 3.9MB monaco、为 dompurify 带上 2.6MB mermaid）。
  挂在 App 上的弹层（如「从手机添加」→ 文件预览弹层）里的预览组件一律懒加载。
  **打包版 CSS 会压缩颜色值**（2026-10-29 实证）：`#111111` 变 `#111`、`#ffffff` 变 `#fff`，开发版不压缩。用 `getComputedStyle` 读 CSS 变量
  交给第三方库的颜色要先规范化：Monaco 只认 `#rrggbb`，三位写法直接抛「Illegal value for token color」，打包版在文件树打开文件整页崩（`custom-theme.ts` 的 `monacoEditorColors`）。
  **懒加载 / 预载的第三方 CSS 可能带全局规则**：`pdf_viewer.css` 有 `:root { color-scheme: light dark }`，插在 App.css 之后同权重会盖掉应用的
  配色模式（原生控件改跟系统明暗走）；App.css 用 `:root:root` 钉住（2026-10-26）。新增预载 / 懒加载的库先查它的 CSS 有没有 `:root`、`html`、`body`、`*` 规则。
- **dev 端口为 17575**（`vite.config.ts` + `tauri.conf.json` devUrl 两处同步；勿改回 1420——Codex 桌面版 NetworkService 占用）。vite 撞已占端口静默退出；**stdin EOF 也自杀**——后台拉起必须 `tail -f /dev/null | npm run tauri:dev`。
  **agent 不得自行改端口、加 `--port`/`--strictPort` 参数或另起配置外的 dev 实例**；17575 被占时先报出占用方（Windows 用
  `netstat -ano | findstr :17575`）交用户处理，不静默换端口。
  **双 clone 并行开发的第二实例**：已入库 `src-tauri/tauri.dev.17576.conf.json`（`npm run tauri:dev:17576`，devUrl
  127.0.0.1:17576，窗口标题带「 :17576」后缀；identifier 与主实例相同、共享配置目录；Windows / Linux 上单实例按 identifier 认，两份同 identifier 的开发实例开不了第二个，Mac 不受影响）。验收三锚点缺一不可：
  用户指定的**仓库路径**（两个 clone 内容相同，开工先 `git rev-parse --show-toplevel` 自报并与用户指定路径对照）+
  **窗口标题**（17575 实例 = 「Mesa Dev - 热更新」，17576 实例 = 「Mesa Dev - 热更新 :17576」）+ **devUrl 端口**。
  用户指定了哪个实例就只核验哪个，其余窗口不算数；还要第三实例时照此加 conf 文件（端口连续顺延），不即兴改配置。
  **新用户沙盒实例（2026-10-20）**：`scripts/dev-sandbox.sh`（`--reset` 清空重来）+ `src-tauri/tauri.dev.17577.conf.json`
  （devUrl 17577，窗口标题「Mesa Dev - 新用户沙盒 :17577」，**identifier 独立 `com.ccode.dev.sandbox`**——网页存储不与主实例
  共用）。脚本把 `HOME` / `CFFIXED_USER_HOME` 指到 `~/.ccode-sandbox/home`：Mesa 数据、各 CLI 会话与配置、新建项目默认位置全空，
  用来走「第一次打开」（上手引导、CLI 首次启动画面）；工具链变量（CARGO_HOME / RUSTUP_HOME / npm 缓存）指回真实家目录，
  `CARGO_TARGET_DIR` 独立在 `~/.ccode-sandbox/target`（共用主 target 会因嵌入配置不同来回重编、抢构建锁），首次构建要几分钟。
  不隔离：系统里已装的 Agent（PATH 照旧）、沙盒里点「安装」装的系统级 CLI、API 请求计费。清理 = `rm -rf ~/.ccode-sandbox`。
  **打包版新用户沙盒与自动点验（2026-10-29，只在 Mac）**：开发版复现不了的问题（压缩后的 CSS、生产 CSP、随包 helper、
  访达启动的短环境）只能拿打包产物验。`scripts/app-sandbox.sh [--app <Mesa.app>] [--home <目录>] [--reset]` 用空家目录另起一个
  装好的应用，和正在用的 Mesa 并存（同 identifier 也行：`CFFIXED_USER_HOME` 实测能把网页存储挪进沙盒）；
  `scripts/app-smoke/smoke.sh [--app …]` 在沙盒里自动点一遍并出报告（`<家目录>/../smoke-report/report.md` + 截图），
  验刚打的包用 `npm run tauri -- build --bundles app --config '{"bundle":{"createUpdaterArtifacts":false}}'`（本机没有 updater 私钥）。
  踩过的坑：① `open` 会把调用方整份环境变量带给新进程，必须先 `env -i` 清成 launchd 给的几项，否则测到的是终端环境；
  ② 网页内容的无障碍树要窗口**激活过一次**才建，之前只看得到空的 AXGroup（smoke.sh 开头 raise 一次）；
  ③ **锁屏时**拿不到窗口内容（AXWindows 回一个 AXApplication），先解锁再跑；④ 点击走 AXPress 按控件文字，不发鼠标键盘事件，
  不会点进别的应用（区别于 System Events 按坐标点）。不隔离：钥匙串里的登录、Finder 移入的回收站（进真实 `~/.Trash`）、
  TCC 授权（按应用签名记，与家目录无关；沙盒里的下载 / 文稿文件夹不是系统保护的那几个，授权弹窗在沙盒里测不到）。
  **Windows 同一脚本（2026-10-29，在 Git Bash 里跑）**：Windows 上 Mesa 找目录走系统已知文件夹、不看 HOME，脚本另设 `MESA_SANDBOX_HOME`
  （`src-tauri/crates/mesa-session-parse/src/dirs.rs`：家目录、AppData、文稿、下载、桌面全换到它下面；**生产构建同样认**，点验的就是打出来的包）并把
  `USERPROFILE` / `APPDATA` / `LOCALAPPDATA` 指进沙盒给各家 CLI 用（npm 全局目录随 APPDATA 进沙盒）。为此系统目录一律走 `crate::dirs`，
  Cargo 里 `dirs` 改名 `os_dirs`，直接写 `dirs::` 编译不过。`--app <程序>` 不起开发版、直接在沙盒里跑打好的程序，WebView2 数据目录经
  `WEBVIEW2_USER_DATA_FOLDER` 挪进沙盒（打包版按 bundle id 放在真实 LOCALAPPDATA，与已装的 Mesa 同一处）；`--debug-port` 开 WebView2 远程调试。
- **打包版自动点验（Windows，2026-10-29）**：先 `npx tauri build --config '{"bundle":{"createUpdaterArtifacts":false}}'`（本机没有更新签名私钥），
  再 `scripts/win-package-smoke/run.sh`：按安装后的布局摆好 `target/release` 的程序（不跑安装包——它会改写已装 Mesa 的卸载登记与快捷方式）、
  清空沙盒、生成各类型样例项目、在沙盒里起程序，经 WebView2 远程调试走首次打开 → 侧栏各页 → 逐个打开文件 → 各套主题，
  收页面异常、console.error、CSP 拦截、「界面渲染出错」与「无法预览」，逐步截图，结果在 `~/.ccode-sandbox/smoke-out/report.json`。
  只点不改：不发消息、不装东西；只关沙盒里那一份程序。改了打包配置（CSP、资源、sidecar）或编辑器 / 预览后发版前跑一遍。
  首轮实证：安装版打开代码文件没有语法色、行号错位（Tauri 给 style-src 注入 nonce 使 `'unsafe-inline'` 失效，见 safety.md CSP 条），
  开发版一切正常——这类问题只在打包版出现，验收看打包版。
