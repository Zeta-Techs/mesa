"""CLI 金丝雀：九家 CLI 每次更新后，自动看 Mesa 依赖它的几层变没变、还通不通（2026-10-22 从两家扩到九家）。

各家 CLI 几乎每天一版，默认行为常常不写进更新日志就变（2026-10-21：Claude Code 新版对第三方模型藏工具搜索、
不发任务清单工具，都是用户撞上才发现）。这里把 scripts/e2e-model-routing 的假网关、Mesa 自己的旁路端到端测试、
聊天层抓屏串成一条，抽出「指纹」与基线比：

  请求    假网关收到的主对话请求：工具清单、系统提示词的小标题、开头注入的上下文标签、请求字段与关键请求头
  旁路    Mesa 的 chat_channel 端到端（真 CLI、临时 HOME）：认出会话、回合状态、审批形态
  会话    会话文件里出现的记录类型与字段；Mesa 解析器读出的对话（用户这句、工具调用与结果、回复都在）
  画面    聊天层读屏：审批菜单认不认得出、实时预览读不读得到
  Codex   本机 Codex 的默认提示词还取不取得到（Mesa 给 Codex 的 base_instructions 来源）
  全局    Mesa「设为全局」写进临时 HOME 的配置，不经 Mesa 直接拉起 CLI，请求用没用上这条连接的模型和密钥
另附「上游通道雷达」（不算红）：CLI 新出的结构化通道线索，与 upstream.json 的结论比（见下文 upstream_phase）

用法（仓库根目录）：
  python -I -X utf8 scripts/cli-canary/canary.py                 # 九家都跑（没装的跳过），和 baseline/<平台>/ 比
  python -I -X utf8 scripts/cli-canary/canary.py --accept        # 核对过、Mesa 也改好了：把这次的指纹记成新基线
  python -I -X utf8 scripts/cli-canary/canary.py --accept-unchanged  # 只有版本往前走、指纹没变：把核对版本往前挪
  python -I -X utf8 scripts/cli-canary/canary.py --accept-upstream   # 上游通道雷达里没登记的线索以「未定」写进 upstream.json
  可选：--agents codex,qwen  --out <目录>  --skip-screen（不抓屏，不需要 pyte）
退出码：0 = 没有 Mesa 用得着的变化且检查全过；1 = 有要看的变化或检查没过（看 <out>/report.md）；2 = 环境问题没跑起来。
不用任何真实密钥：请求只到本机假网关；临时 HOME 不拷本机配置（用户的 MCP / 插件会改工具清单，各台机器才可比）。
"""
import argparse, json, os, re, shutil, socket, stat, subprocess, sys, tempfile, time, urllib.request

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
E2E = os.path.join(ROOT, "scripts", "e2e-model-routing")
HERE = os.path.dirname(os.path.abspath(__file__))
PLATFORM = sys.platform if sys.platform in ("win32", "darwin") else "linux"
BIN = {"claude-code": "claude", "codex": "codex", "gemini": "gemini", "qwen": "qwen", "opencode": "opencode",
       "kimi": "kimi", "codebuddy": "codebuddy", "cursor": "cursor-agent", "grok": "grok", "agy": "agy",
       "opencode2": "opencode"}
# 金丝雀里的名字 → Mesa 的 agent id。OpenCode 1.x / 2.x 同命令名、同一个会话库，不能装在一起（2026-11-04 起两版都支持）：
# 「opencode2」是装着 2.x 时的那一份基线，Mesa 里仍是 opencode（按 --version 大版本分开走，agents::opencode_v2）
MESA_ID = {"opencode2": "opencode"}
# 要求的大版本：装的不对就当没装、跳过（CI 先装 1.x 跑一轮，再换 2.x 只跑 opencode2）
MAJOR = {"opencode": lambda m: m < 2, "opencode2": lambda m: m >= 2}


def mesa(agent):
    return MESA_ID.get(agent, agent)
# 不在 PATH 上时的常见安装位置（Kimi / Antigravity 官方安装脚本装在自己的目录里）
BIN_FALLBACK = {"kimi": "~/.kimi-code/bin/kimi", "agy": "~/.antigravity/antigravity/bin/agy"}
# 有结构化旁路的家跑 Mesa 的旁路端到端（chat_channel e2e）；Gemini 不开全局 hooks、Cursor 没有旁路，只抓屏。
# Grok、Kimi（2.4 起，2026-11-04）、Antigravity CLI（1.5.8 起，2026-11-14）的旁路是程序状态（OSC 7501），
# Windows 上 Mesa 2026-12-25 起也接（Grok 读窗口标题），但旁路端到端在那边找不到临时 HOME 里的会话文件，先仍只抓屏
PROGRAM_STATUS = {"grok", "kimi", "agy"}
CHANNEL = {"claude-code", "codebuddy", "qwen", "opencode", "opencode2", "codex"} | (set() if PLATFORM == "win32" else PROGRAM_STATUS)
# 旁路直接报会话 id 的家（程序状态不带会话 id）
SESSION_ID = CHANNEL - PROGRAM_STATUS
# Windows 上不跑旁路端到端的程序状态三家：抓屏留下临时 HOME，在里面找会话文件给 Mesa 解析器读（e2e_parse_kept_home），
# 会话层与解析器照样核对（2026-11-25 前 Windows 上这三家的会话解析没人看着）
SCREEN_SESSION = PROGRAM_STATUS - CHANNEL
# 连不上假网关的家（Cursor 只走自家云端，临时 HOME 里也没登录）：请求 / 画面都不比，只做不用登录的检查（cursor_phase）
NO_GATEWAY = {"cursor"}
# CI 标记变量不往下传：Gemini 见 CI / GITHUB_ACTIONS 就走无头模式（「No input provided via stdin」），Ink 写的界面
# （CodeBuddy、Qwen）在 CI 里不画动态画面、这一轮发不出去。金丝雀要模拟的是用户终端里的 CLI（2026-10-25 CI 首次跑完时实证）
CI_ENV = ("CI", "CONTINUOUS_INTEGRATION", "GITHUB_ACTIONS", "BUILD_NUMBER", "RUN_ID")
# 连不上厂商云端的家：出站一律指向一个不监听的本机代理（假网关在 127.0.0.1，走 NO_PROXY 不受影响）。
# Grok 1.0.70 自 2026-10-25 起，能连上 x.ai 时拿假密钥启动会自动弹设备登录、不发请求；开发机连不上 x.ai 一切照常，
# 基线也是在那种环境里接受的。CI 跟着连不上，各机器才可比（用户侧的登录风险另记 matrix §9 Grok「坑」行）
OFFLINE = {"grok"}
OFFLINE_ENV = {k: "http://127.0.0.1:9" for k in ("HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy", "ALL_PROXY", "all_proxy")}
TOOL_PROMPT = {"codex": "TRIGGER_TOOL TRIGGER_ESC 跑一下"}
DEFAULT_TOOL_PROMPT = "TRIGGER_TOOL 跑一下"
# 公开发版说明（GitHub Releases）；Claude 另取 CHANGELOG.md，没有公开说明的家不取
RELEASES = {"codex": "openai/codex", "gemini": "google-gemini/gemini-cli", "qwen": "QwenLM/qwen-code",
            "opencode": "anomalyco/opencode", "opencode2": "anomalyco/opencode", "kimi": "MoonshotAI/kimi-code"}
CHANGELOG_KEYWORDS = re.compile(
    r"env|hook|session|transcript|rollout|jsonl|tool|todo|task|config|setting|permission|approv|sandbox|app-server|"
    r"instruction|prompt|windows|stream|render|provider|gateway|base.?url|resume|/clear|third-party|model|"
    r"\bacp\b|\bosc\b|status|server|\bserve\b|remote|\bsdk\b|protocol|daemon", re.I)


def log(msg):
    print(msg, flush=True)


def cargo():
    found = shutil.which("cargo")
    if found:
        return found
    for cand in (os.path.expanduser("~/.cargo/bin/cargo.exe"), os.path.expanduser("~/.cargo/bin/cargo")):
        if os.path.exists(cand):
            return cand
    sys.exit("找不到 cargo（Rust 不在 PATH，也不在 ~/.cargo/bin）")


def free_port():
    s = socket.socket(); s.bind(("127.0.0.1", 0)); port = s.getsockname()[1]; s.close()
    return port


def run(cmd, cwd=None, env=None, timeout=600):
    """跑一个子进程，返回 (退出码, 合并输出)；超时记成 'timeout'"""
    try:
        p = subprocess.run(cmd, cwd=cwd, env=env, capture_output=True, text=True, encoding="utf-8",
                           errors="replace", timeout=timeout, stdin=subprocess.DEVNULL)
        return p.returncode, (p.stdout or "") + (p.stderr or "")
    except subprocess.TimeoutExpired as e:
        out = e.stdout.decode("utf-8", "replace") if isinstance(e.stdout, bytes) else (e.stdout or "")
        return "timeout", out


def bin_path(agent):
    found = shutil.which(BIN[agent])
    if found:
        return found
    fb = BIN_FALLBACK.get(agent)
    return os.path.expanduser(fb) if fb and os.path.exists(os.path.expanduser(fb)) else None


def version_of(agent):
    b = bin_path(agent)
    if not b:
        return None
    code, out = run([b, "--version"], timeout=60)
    m = re.search(r"\d+\.\d+\.\d+", out)
    return m.group(0) if m else None


def vtuple(v):
    return tuple(int(x) for x in re.findall(r"\d+", v or "")[:3])


# 抓屏 / e2e 的临时工作目录每次随机（Claude 审批菜单「always allow access to <目录>」会带出来），换成占位再比
WORKDIR = re.compile(r"[^\s'\"`]*?[\\/](?:cc-[\w-]+|mesa-e2e-\w+)[\\/]work")


def normalize(v):
    if isinstance(v, str):
        return WORKDIR.sub("<工作目录>", v)
    if isinstance(v, list):
        return [normalize(x) for x in v]
    if isinstance(v, dict):
        return {k: normalize(x) for k, x in v.items()}
    return v


# ---------- 指纹 ----------

HEADING = re.compile(r"^#{1,4}\s+(.+?)\s*$", re.M)
# 标题本身是带临时目录的路径（Qwen 0.27.2 起把记忆文件路径当标题注入），每次随机，只留一个占位
TEMP_PATH_HEADING = re.compile(r"mesa-e2e-\w+|cc-[\w-]+[\\/]work")


def headings(text):
    return sorted({"<临时目录下的路径>" if TEMP_PATH_HEADING.search(h) else h for h in HEADING.findall(text)})
TAG = re.compile(r"<([a-z][a-z0-9_-]{2,40})>")


def text_of(v):
    """系统提示词 / 一条输入里的全部文字"""
    if isinstance(v, str):
        return v
    if isinstance(v, list):
        return "\n".join(text_of(x) for x in v)
    if isinstance(v, dict):
        for k in ("text", "content"):
            if k in v:
                return text_of(v[k])
    return ""


def tool_names(body):
    out = []
    for t in body.get("tools") or []:
        if not isinstance(t, dict):
            continue
        # Gemini / Antigravity：工具都在一条 {"functionDeclarations": [...]} 里（2026-11-25 前只记成空名，工具增减报不出来）
        if isinstance(t.get("functionDeclarations"), list):
            out.extend(f.get("name", "") for f in t["functionDeclarations"] if isinstance(f, dict))
        elif isinstance(t.get("function"), dict):
            out.append(t["function"].get("name", ""))
        # Responses 的工具组：展开成组里的工具。Codex 0.180 把提问工具收进 message_user 组，只记组名会误报成「提问工具没了」
        elif t.get("type") == "namespace" and isinstance(t.get("tools"), list):
            out.extend(x.get("name", "") for x in t["tools"] if isinstance(x, dict))
        else:
            out.append(t.get("name") or t.get("type") or "")
    return sorted(set(out))


def forced_tool(body):
    """点名只许调某一个工具的请求：Grok 1.0.116 开聊先发一条强制 session_title 的起标题请求，带着用户同一句话、比主对话早几十毫秒"""
    choice = body.get("tool_choice")
    return isinstance(choice, dict) and choice.get("type") in ("function", "tool")


def request_fingerprint(reqs):
    """主对话请求（带工具、带这次的提问）的形状；后台小请求（标题 / 话题判断）只记路径和有没有工具"""
    main = [r for r in reqs if r["body"].get("tools") and not forced_tool(r["body"])
            and "TRIGGER_TOOL" in json.dumps(r["body"], ensure_ascii=False)]
    if not main:
        return {"main": None, "other": sorted({f'{r["path"]} tools={bool(r["body"].get("tools"))}' for r in reqs})}
    # 第一次发问那条（还没有工具结果）
    r = min(main, key=lambda x: x["t"])
    body = r["body"]
    system = text_of(body.get("system")) or text_of(body.get("instructions"))
    # 用户这句之前注入的上下文：Anthropic 在 messages 里，Responses 在 input 里
    items = body.get("messages") or body.get("input") or []
    before = []
    for it in items if isinstance(items, list) else []:
        t = text_of(it.get("content") if isinstance(it, dict) else it)
        if "TRIGGER_TOOL" in t:
            before.append(t.split("TRIGGER_TOOL")[0])
            break
        before.append(t)
    context = "\n".join(before)
    headers = {}
    for k, v in r["headers"].items():
        if k == "anthropic-beta":
            headers[k] = sorted(x.strip() for x in v.split(","))
        elif k in ("user-agent", "version"):
            headers[k] = "<有>"  # 带版本号，只看有没有
        else:
            headers[k] = v
    return {
        "main": {
            "path": r["path"],
            "model": body.get("model"),
            "tools": tool_names(body),
            "bodyKeys": sorted(body.keys()),
            "systemHeadings": headings(system),
            "contextTags": sorted(set(TAG.findall(context + "\n" + system))),
            "contextHeadings": headings(context),
            "headers": headers,
        },
        "other": sorted({f'{x["path"]} tools={bool(x["body"].get("tools"))}' for x in reqs if x is not r and x not in main}),
    }


def transcript_fingerprint(path):
    """会话文件：每种记录（type / subtype，Codex 是 type / payload.type）出现过哪些字段、哪些内容块"""
    if not os.path.exists(path):
        return None
    recs = {}
    for line in open(path, encoding="utf-8", errors="replace"):
        try:
            d = json.loads(line)
        except Exception:
            continue
        if not isinstance(d, dict):
            continue
        payload = d.get("payload") if isinstance(d.get("payload"), dict) else None
        sub = d.get("subtype") or (payload or {}).get("type")
        sig = f'{d.get("type")}/{sub}' if sub else str(d.get("type"))
        e = recs.setdefault(sig, {"keys": set(), "payloadKeys": set(), "blocks": set()})
        e["keys"].update(d.keys())
        if payload:
            e["payloadKeys"].update(payload.keys())
        content = (d.get("message") or {}).get("content") if isinstance(d.get("message"), dict) else None
        if isinstance(content, list):
            e["blocks"].update(str(b.get("type")) for b in content if isinstance(b, dict))
    return {sig: {k: sorted(v) for k, v in e.items() if v} for sig, e in sorted(recs.items())}


def parsed_fingerprint(path):
    """Mesa 解析器（sessions::conversation_impl_raw）读出的对话"""
    if not os.path.exists(path):
        return None, {}
    msgs = json.load(open(path, encoding="utf-8"))
    blocks = [(m["role"], b) for m in msgs for b in m.get("blocks", [])]
    kinds = sorted({f'{role}:{b["kind"]}' for role, b in blocks})
    tools = sorted({b.get("toolName") for _, b in blocks if b["kind"] == "tool_use" and b.get("toolName")})
    checks = {
        "解析器读到用户这句": any(r == "user" and b["kind"] == "text" and "TRIGGER_TOOL" in b["text"] for r, b in blocks),
        "解析器读到工具调用": any(b["kind"] == "tool_use" for _, b in blocks),
        "解析器读到工具结果": any(b["kind"] == "tool_result" for _, b in blocks),
        "解析器读到回复": any(r == "assistant" and b["kind"] == "text" and "done" in b["text"] for r, b in blocks),
    }
    return {"blockKinds": kinds, "toolNames": tools}, checks


# ---------- 各阶段 ----------

class Gateway:
    def __init__(self, out):
        self.port = free_port()
        self.dump = os.path.join(out, "gateway-dump.jsonl")
        self.log = os.path.join(out, "gateway.log")
        env = dict(os.environ, E2E_DUMP=self.dump)
        # stderr 留成文件：CI 上起不来时 artifact 里能看到为什么
        self.err = os.path.join(out, "gateway-stderr.log")
        self.proc = subprocess.Popen([sys.executable, "-I", "-X", "utf8", os.path.join(E2E, "gateway.py"), str(self.port), self.log],
                                     env=env, stdout=subprocess.DEVNULL, stderr=open(self.err, "w", encoding="utf-8"))
        deadline = time.time() + 30
        while time.time() < deadline and self.proc.poll() is None:
            try:
                socket.create_connection(("127.0.0.1", self.port), timeout=0.2).close()
                return
            except OSError:
                time.sleep(0.1)
        sys.exit(f"假网关没起来，见 {self.err}")

    @property
    def base(self):
        return f"http://127.0.0.1:{self.port}"

    def mark(self):
        return sum(1 for _ in open(self.dump, encoding="utf-8")) if os.path.exists(self.dump) else 0

    def since(self, mark):
        if not os.path.exists(self.dump):
            return []
        lines = open(self.dump, encoding="utf-8").read().splitlines()[mark:]
        return [json.loads(l) for l in lines if l.strip()]

    def stop(self):
        self.proc.terminate()


def make_plans(gw, out, **extra):
    """Mesa 的真实启动计划（Claude 的 --settings 文件 60 秒后会被 Mesa 清理，每个阶段前重新生成）"""
    plans = os.path.join(out, "plans.json")
    env = dict(os.environ, E2E_BASE=gw.base, E2E_OUT=plans, **extra)
    code, text = run([cargo(), "test", "--lib", "e2e_dump_launch_plans", "--", "--ignored"],
                     cwd=os.path.join(ROOT, "src-tauri"), env=env, timeout=1800)
    if code != 0 or not os.path.exists(plans):
        open(os.path.join(out, "plans-error.txt"), "w", encoding="utf-8").write(text)
        sys.exit(f"生成启动计划失败，见 {out}/plans-error.txt")
    return plans


def channel_phase(agent, gw, out, adir):
    plans = make_plans(gw, out)
    keep = os.path.join(adir, "channel")
    env = dict(os.environ, MESA_E2E_REAL_CLI="1", E2E_PLANS=plans, E2E_AGENT=mesa(agent), E2E_CLEAN_HOME="1", E2E_KEEP=keep)
    if agent in OFFLINE:
        env["E2E_EXTRA_ENV"] = ";".join(f"{k}={v}" for k, v in OFFLINE_ENV.items())
    mark = gw.mark()
    code, text = run([cargo(), "test", "--lib", "e2e_channel", "--", "--ignored", "--nocapture"],
                     cwd=os.path.join(ROOT, "src-tauri"), env=env, timeout=600)
    open(os.path.join(adir, "channel.log"), "w", encoding="utf-8").write(text)
    time.sleep(0.5)
    return code == 0, gw.since(mark), keep


def ensure_screen_deps(out):
    deps = os.environ.get("CANARY_DEPS") or os.path.join(tempfile.gettempdir(), "mesa-canary-deps")
    mods = ["pyte"] + (["winpty"] if PLATFORM == "win32" else [])
    probe = "import sys; sys.path.insert(0, sys.argv[1]); " + "; ".join(f"import {m}" for m in mods)
    if run([sys.executable, "-I", "-c", probe, deps], timeout=60)[0] != 0:
        pkgs = ["pyte"] + (["pywinpty"] if PLATFORM == "win32" else [])
        code, text = run([sys.executable, "-m", "pip", "install", "--quiet", "--target", deps, *pkgs], timeout=600)
        if code != 0:
            return None, f"装不上抓屏依赖（{' '.join(pkgs)}）：{text[-300:]}"
    return deps, None


def screen_phase(agent, gw, out, adir, deps, keep_home=None):
    plans = make_plans(gw, out)
    cap = os.path.join(adir, "screen.json")
    env = dict(os.environ, PYTE_DIR=deps, PYWINPTY_DIR=deps, CLEAN_HOME="1", TOOL_PROMPT=TOOL_PROMPT.get(agent, DEFAULT_TOOL_PROMPT),
               MSYS_NO_PATHCONV="1")
    if keep_home:
        env["CAP_KEEP"] = keep_home
    # Grok 认不认注入的密钥、为什么转去浏览器登录，只有它自己的日志看得出（2026-10-25 Windows CI 停在登录页，本机复现不了）
    if agent == "grok":
        env["GROK_LOG_FILE"] = os.path.join(adir, "grok-debug.log")
    if agent in OFFLINE:
        env["CAP_ENV"] = ";".join(filter(None, [env.get("CAP_ENV", ""), *(f"{k}={v}" for k, v in OFFLINE_ENV.items())]))
    # 有「请求批准」档就按它抓（看审批菜单）；没有这一档的家（Kimi、OpenCode）按默认启动参数
    tier = "ask" if (json.load(open(plans, encoding="utf-8")).get(mesa(agent), {}).get("permission") or {}).get("ask") else "base"
    code, text = run([sys.executable, "-I", "-X", "utf8", os.path.join(E2E, "chat-capture.py"), plans, mesa(agent), tier, cap],
                     env=env, timeout=300)
    open(os.path.join(adir, "screen.log"), "w", encoding="utf-8").write(text)
    if not os.path.exists(cap):
        return None
    node = shutil.which("node") or "node"
    code, text = run([node, "--experimental-strip-types", "--no-warnings", os.path.join(E2E, "capture-check.ts"), cap],
                     cwd=ROOT, timeout=120)
    line = next((l for l in text.splitlines() if l.startswith("{")), None)
    return json.loads(line) if line else None


# 「全局配置」层（2026-10-30）：外部终端里直接用 CLI 的无头命令。Cursor 不支持设为全局；
# agy 只支持官方 Google 账号设为全局（API 密钥 / 中转只从环境变量读，Mesa 不改用户 shell 配置），均不跑
GLOBAL_PROMPT = "say ok"
GLOBAL_CMD = {"claude-code": ["--output-format", "json", "-p"], "codex": ["exec", "--skip-git-repo-check"], "gemini": ["-p"], "qwen": ["-p"],
              "opencode": ["run"], "kimi": ["-p"], "codebuddy": ["-p"], "grok": ["-p"],
              # 2.x 不带 --standalone 会拉起常驻的共享后台服务、跑完不退（临时 HOME 里留一个进程）；读全局配置两者一样
              "opencode2": ["run", "--standalone"]}
# 外部终端的环境里不该有的：各家连接 / 密钥 / 配置目录变量（同 shell_env 的凭据口径），免得盖过写进去的配置
GLOBAL_DROP_PREFIXES = ("ANTHROPIC_", "OPENAI_", "AZURE_OPENAI_", "GEMINI_", "GOOGLE_GEMINI_", "GOOGLE_API_", "CLAUDE_",
                        "CODEX_", "KIMI_", "MOONSHOT_", "QWEN_", "DASHSCOPE_", "CODEBUDDY_", "CURSOR_", "XAI_", "GROK_",
                        "OPENCODE_", "XDG_CONFIG_HOME")


def _req_temp(r):
    b = r.get("body") or {}
    if "temperature" in b and b["temperature"] is not None:
        return b["temperature"]
    return (b.get("generationConfig") or {}).get("temperature")


def _req_max_tokens(r):
    b = r.get("body") or {}
    gc = b.get("generationConfig") or {}
    return b.get("max_tokens") or b.get("max_completion_tokens") or b.get("max_output_tokens") or gc.get("maxOutputTokens")


def _req_effort(r):
    b = r.get("body") or {}
    if isinstance(b.get("output_config"), dict) and b["output_config"].get("effort"):
        return b["output_config"]["effort"]
    if isinstance(b.get("reasoning"), dict) and b["reasoning"].get("effort"):
        return b["reasoning"]["effort"]
    return b.get("reasoning_effort") or (b.get("reasoning") if isinstance(b.get("reasoning"), str) else None)


# 各家在全局配置里已实证可落盘且外部 CLI 会随请求带出的策略项（2026-11-19 本机真 CLI + 假网关逐家实测）
GLOBAL_POLICY_EXPECT = {
    "claude-code": ("temp", "max", "effort"),
    "gemini": ("temp", "max"),
    "qwen": ("temp", "max", "effort"),
    "grok": ("temp", "max", "header"),
    "codex": ("effort", "header"),
    "codebuddy": ("max", "effort"),
    "opencode": ("temp", "header"),
    "opencode2": ("temp", "header"),
}


def _force_rm(func, path, _exc):
    """Windows：临时 HOME 里有 git 写的只读文件，rmtree 删不掉；先去掉只读再删，仍被占用的留着"""
    try:
        os.chmod(path, stat.S_IWRITE)
        func(path)
    except OSError:
        pass


def screen_session_phase(agent, adir, home):
    """抓屏留下的临时 HOME → 会话文件原件 + Mesa 解析器读出的对话（同旁路端到端的 E2E_KEEP 产物）"""
    keep = os.path.join(adir, "screen-session")
    env = dict(os.environ, E2E_AGENT=mesa(agent), E2E_PARSE_HOME=home, E2E_KEEP=keep)
    code, text = run([cargo(), "test", "--lib", "e2e_parse_kept_home", "--", "--ignored", "--nocapture"],
                     cwd=os.path.join(ROOT, "src-tauri"), env=env, timeout=1800)
    open(os.path.join(adir, "screen-session.log"), "w", encoding="utf-8").write(text)
    shutil.rmtree(home, onerror=_force_rm)
    transcript = os.path.join(keep, "transcript.jsonl")
    parsed, pchecks = parsed_fingerprint(os.path.join(keep, "parsed.json"))
    checks = {"抓屏留下会话文件": code == 0 and os.path.exists(transcript)}
    # 抓屏停在审批菜单就收（不批准）：Grok / agy 停着等批准，会话只写到工具调用；Kimi 无审批档、自己拒了才有结果和回复。
    # 工具结果 / 回复不作硬检查，解析出的块种类进指纹（parsed.blockKinds），少读了照样报变化
    pchecks = {k: v for k, v in (pchecks or {}).items() if k in ("解析器读到用户这句", "解析器读到工具调用")}
    checks.update(pchecks or {"解析器读到用户这句": False})
    return transcript_fingerprint(transcript), parsed, checks


def global_phase(agent, gw, adir):
    """Mesa 的真实设为全局写计划写进临时 HOME（e2e_write_global_config），再像用户在外面那样直接起 CLI 问一句：
    假网关收到的请求要带这条连接的模型 e2e-global、密钥 sk-e2e-global 与已落盘的策略参数。这一层抓「写了但 CLI 不读」
    （2026-10-30 审计：Grok 顶层 api_key 不读、OpenCode .jsonc 盖过 .json 一类；2026-11-19 补齐策略落盘验证）"""
    # 临时 HOME 放在用户目录下、不放系统临时目录：CodeBuddy 的家目录在系统临时目录里时不展开 models.json 的 ${VAR}
    # （2026-10-30 本机 2.178 实测，真实家目录与 /tmp 都正常），测的应是用户真实环境的行为
    parent = os.path.join(os.path.expanduser("~"), ".mesa-canary-global")
    os.makedirs(parent, exist_ok=True)
    home = tempfile.mkdtemp(prefix=f"{agent}-", dir=parent)
    work = os.path.join(home, "work")
    os.makedirs(work)
    # 写计划按搬迁变量找目录（CODEX_HOME 等）：本机设了就会写进真实配置目录，这里一并去掉
    env = {k: v for k, v in os.environ.items() if not k.upper().startswith(GLOBAL_DROP_PREFIXES)}
    env.update(
        E2E_BASE=gw.base,
        E2E_GLOBAL_HOME=home,
        E2E_AGENT=mesa(agent),
        E2E_GLOBAL_TEMP="0.35",
        E2E_GLOBAL_MAX_TOKENS="1234",
        # 用 low：几家不设时自己就发 high（CodeBuddy 2.191.6），拿 high 验等于没验
        E2E_GLOBAL_EFFORT="low",
        E2E_GLOBAL_HEADER="X-Mesa-Probe=E2E_PROBE_HDR",
    )
    # 写法按本机装的大版本分（OpenCode 2.x 写原生 providers）：测试态默认当查不到版本，这里按真 CLI 走
    if agent in MESA_ID:
        env["MESA_E2E_REAL_CLI"] = "1"
    code, text = run([cargo(), "test", "--lib", "e2e_write_global_config", "--", "--ignored", "--nocapture"],
                     cwd=os.path.join(ROOT, "src-tauri"), env=env, timeout=1800)
    open(os.path.join(adir, "global-write.log"), "w", encoding="utf-8").write(text)
    if code != 0:
        return {"全局配置：Mesa 写得出配置": False}
    # Gemini 只在受信任的文件夹里读 ~/.gemini/.env（密钥在那里）
    if agent == "gemini":
        json.dump({work: "TRUST_FOLDER"}, open(os.path.join(home, ".gemini", "trustedFolders.json"), "w", encoding="utf-8"))
    cenv = {k: v for k, v in os.environ.items() if not k.upper().startswith(GLOBAL_DROP_PREFIXES)}
    # 本机假网关不走代理（Grok 的断网代理也不能挡住它；同 e2e-model-routing 各脚本）
    cenv.update(HOME=home, USERPROFILE=home, NO_PROXY="127.0.0.1,localhost", no_proxy="127.0.0.1,localhost",
                E2E_PROBE_HDR="mesa-global-ok")
    # Windows 上 Codex 的家目录不看 USERPROFILE（取系统的用户目录）：不钉 CODEX_HOME 会读用户真实的 ~/.codex，
    # 拿本机渠道真发请求（2026-10-31 Windows 实测）。临时 HOME 下的位置与 Mesa 写计划一致
    if agent == "codex":
        cenv["CODEX_HOME"] = os.path.join(home, ".codex")
    # OpenCode 首次要装 provider 包：本机装过就复用缓存，免得每次下载（CI 上没有缓存照常下载）
    real_cache = os.path.join(os.path.expanduser("~"), ".cache")
    if mesa(agent) == "opencode" and os.path.isdir(os.path.join(real_cache, "opencode")):
        cenv["XDG_CACHE_HOME"] = real_cache
    if agent in OFFLINE:
        cenv.update(OFFLINE_ENV)
    mark = gw.mark()
    settings = os.path.join(home, ".claude", "settings.json")
    window = json.load(open(settings, encoding="utf-8")).get("env", {}).get("CLAUDE_CODE_MAX_CONTEXT_TOKENS") if agent == "claude-code" else None
    code, text = run([bin_path(agent), *GLOBAL_CMD[agent], GLOBAL_PROMPT], cwd=work, env=cenv, timeout=180)
    open(os.path.join(adir, "global-run.log"), "w", encoding="utf-8").write(f"exit {code}\n{text}")
    time.sleep(0.5)
    reqs = gw.since(mark)
    model_hit = [r for r in reqs if (r.get("body") or {}).get("model") == "e2e-global" or "/models/e2e-global" in r.get("path", "")]
    # Windows：临时 HOME 里有 git 写的只读对象文件（Codex 插件克隆、OpenCode 快照），不处理就每跑一次在用户目录里留一份（2026-10-31 本机实测）
    shutil.rmtree(home, onerror=_force_rm)
    try:
        os.rmdir(parent)
    except OSError:
        pass
    out = {
        "全局配置：外部 CLI 用的是 Mesa 写的模型": bool(model_hit),
        "全局配置：外部 CLI 带的是 Mesa 写的密钥": any(r.get("authTail") == "sk-e2e-global"[-8:] for r in model_hit),
    }
    if agent == "claude-code":
        # Claude 自己报的窗口要等于 Mesa 写的：2.1.323 起不认识的模型被当成 100 万，对话到真实上限才报「上下文超长」
        got = re.findall(r'"contextWindow":\s*(\d+)', text)
        out["全局配置：Claude 认的上下文窗口是 Mesa 写的"] = bool(window) and set(got) == {str(window)}
    expect = GLOBAL_POLICY_EXPECT.get(agent, ())
    if "temp" in expect:
        out["全局配置：外部 CLI 带的是 Mesa 写的温度"] = any(
            isinstance(_req_temp(r), (int, float)) and abs(_req_temp(r) - 0.35) < 1e-6 for r in model_hit
        )
    if "max" in expect:
        out["全局配置：外部 CLI 带的是 Mesa 写的输出上限"] = any(_req_max_tokens(r) == 1234 for r in model_hit)
    if "effort" in expect:
        out["全局配置：外部 CLI 带的是 Mesa 写的思考档"] = any(_req_effort(r) == "low" for r in model_hit)
    if "header" in expect:
        out["全局配置：外部 CLI 带的是 Mesa 写的自定义请求头"] = any(
            (r.get("headers") or {}).get("x-mesa-probe") == "mesa-global-ok" for r in model_hit
        )
    return out


# 原生模式（docs/design-chat-native-mode.md）点亮的家：双客户端的（终端照样画出这一轮）与纯协议运行时的（PTY 里是 stdio 桥）
# 注：agy 仅限官方 Google 登录、Cursor 仅走云端账号，均无法在临时 HOME 连假网关，因此不进无账号金丝雀 native_phase
# Qwen 2026-11-30 起原生模式改走 ACP（`qwen --acp`），从双客户端挪到纯协议运行时，停止也经通道（session/cancel）
NATIVE_DUAL = {"codex", "opencode", "opencode2"}
NATIVE_RUNTIME = {"kimi", "claude-code", "gemini", "codebuddy", "grok", "qwen"}
# 停止也经通道的家
NATIVE_STOP = {"codex", "opencode", "opencode2", "kimi", "claude-code", "gemini", "codebuddy", "grok", "qwen"}
# 以下两组只列本机逐家实测过的（2026-12-24）：回合中能插话的；启动时选的思考档会随请求带出的
NATIVE_STEER = {"claude-code", "codex", "qwen", "codebuddy", "grok", "opencode"}
NATIVE_EFFORT = {"claude-code", "codex", "qwen", "codebuddy", "opencode"}
# 有「后台小模型」分工的家（同 src/role-models.ts）：标题、摘要这类小请求要真的用它
NATIVE_SMALL = {"claude-code", "grok", "opencode", "qwen", "codebuddy"}


# 没有「请求批准」档的两家里，OpenCode 默认不问；Kimi 默认就问，照样要弹、要能在聊天里答
NATIVE_NO_ASK = {"opencode", "opencode2"}


def native_approval_ok(agent, ch):
    """审批这一步对不对：该问的家必须弹审批且能在聊天里答，不问的家不该弹"""
    return bool(ch.get("done")) and bool(not ch.get("approvalKind") if agent in NATIVE_NO_ASK else ch.get("approvalReplyable"))


def native_phase(agent, gw, out, adir):
    """原生模式：聊天层经通道发起这一轮、在聊天里答审批、经通道停下，一个键都不往终端里敲（macOS / Windows 双平台）。
    e2e_channel 的 E2E_NATIVE 跑三趟（「请求批准」档发出 + 审批、发出 + 插话 + 停止、「完全访问」档不再问）。双客户端的家另核对终端里的 TUI
    画出了这一轮；纯协议运行时的家要随包的 mesa_helper（stdio 桥），先 cargo build --bin mesa_helper。
    OpenCode 1.x / 2.x 认出对话要等第一句建会话：发出那趟用 E2E_RESUME 在接回的那段里经通道发。只进检查、不进指纹"""
    checks = {}
    if agent in NATIVE_RUNTIME:
        code, text = run([cargo(), "build", "--bin", "mesa_helper"], cwd=os.path.join(ROOT, "src-tauri"), timeout=1800)
        if code != 0:
            open(os.path.join(adir, "native-helper.log"), "w", encoding="utf-8").write(text)
            return {"原生：建得出 stdio 桥（mesa_helper）": False}
    runs = [("native", {"E2E_RESUME": "1"} if agent in ("opencode", "opencode2") else {})]
    if agent in NATIVE_STOP:
        steer = {"E2E_STEER_MS": "1000", "E2E_INTERRUPT_MS": "3500"} if agent in NATIVE_STEER else {"E2E_INTERRUPT_MS": "2500"}
        runs.append(("native-stop", {"E2E_PROMPT": "TRIGGER_LONG 讲长一点", **steer}))
    # 没有「请求批准」档的家（OpenCode、Kimi）两档分不出来，不跑
    if "ask" in (json.load(open(make_plans(gw, out), encoding="utf-8")).get(mesa(agent), {}).get("permission") or {}):
        runs.append(("native-full", {"E2E_TIER": "full", "E2E_PROMPT": DEFAULT_TOOL_PROMPT}))
    for name, extra in runs:
        pick = {"E2E_EFFORT": "low"} if name == "native" and agent in NATIVE_EFFORT else {}
        if name == "native" and agent in NATIVE_SMALL:
            pick["E2E_SMALL"] = "e2e-default"
        plans = make_plans(gw, out, **pick)
        mark = gw.mark()
        keep = os.path.join(adir, name)
        env = dict(os.environ, MESA_E2E_REAL_CLI="1", E2E_PLANS=plans, E2E_AGENT=mesa(agent), E2E_CLEAN_HOME="1",
                   E2E_KEEP=keep, E2E_NATIVE="1", **extra)
        if agent in OFFLINE:
            env["E2E_EXTRA_ENV"] = ";".join(f"{k}={v}" for k, v in OFFLINE_ENV.items())
        code, text = run([cargo(), "test", "--lib", "e2e_channel", "--", "--ignored", "--nocapture"],
                         cwd=os.path.join(ROOT, "src-tauri"), env=env, timeout=600)
        open(os.path.join(adir, f"{name}.log"), "w", encoding="utf-8").write(text)
        ch_path = os.path.join(keep, "channel.json")
        ch = json.load(open(ch_path, encoding="utf-8")) if os.path.exists(ch_path) else {}
        if name == "native":
            checks["原生：经通道发出"] = code == 0 and "经通道发出" in text
            if agent in NATIVE_DUAL:
                checks["原生：终端画出这一轮"] = "终端画出了通道发的这一轮：true" in text
            checks["原生：审批在聊天里答、这一轮走完"] = native_approval_ok(agent, ch)
            if agent in NATIVE_EFFORT:
                checks["原生：启动时选的思考档随请求带出"] = any(_req_effort(r) == "low" for r in gw.since(mark))
            if agent in NATIVE_SMALL:
                checks["原生：后台小模型用在小请求上"] = any((r.get("body") or {}).get("model") == "e2e-default" for r in gw.since(mark))
        elif name == "native-full":
            # 权限放宽 / 收紧都要是真的（2026-12：Kimi 新版两档含义对调，选「帮我批准」实际什么都不问）
            checks["原生：「完全访问」档不再问、命令真跑了"] = code == 0 and bool(ch.get("done")) and not ch.get("approvalKind")
        else:
            if agent in NATIVE_STEER:
                checks["原生：回合中能插话"] = "回合中经通道插话 → Ok" in text
            checks["原生：经通道停下这一轮"] = (code == 0 and "官方接口已确认停止" in text
                                              and (ch.get("statuses") or [])[-1:] == ["cancelled"])
    if agent == "codex":
        # 提问工具只在「先出方案」档能用，上面几趟碰不到；工具清单里换了名字或分组时，靠这一项分清是真没了还是只挪了位置
        code, text = run([cargo(), "test", "--lib", "e2e_codex_plan_mode_and_request_user_input", "--", "--ignored", "--nocapture"],
                         cwd=os.path.join(ROOT, "src-tauri"), env=dict(os.environ, MESA_E2E_REAL_CLI="1"), timeout=600)
        open(os.path.join(adir, "native-ask.log"), "w", encoding="utf-8").write(text)
        checks["原生：「先出方案」档的提问卡能弹、能答"] = code == 0 and "1 passed" in text
    return checks


def codex_instructions_phase(adir):
    code, text = run([cargo(), "test", "--lib", "codex_instructions_extract_real", "--", "--ignored", "--nocapture"],
                     cwd=os.path.join(ROOT, "src-tauri"), timeout=600)
    open(os.path.join(adir, "codex-instructions.log"), "w", encoding="utf-8").write(text)
    return code == 0


def claude_alias_phase(adir):
    """Claude 官方账号的模型别名（2026-10-28）：Mesa 的名单在 tests/fixtures/claude-model-aliases.json。
    ① `claude --help` 里 --model 举的别名 Mesa 都收了（新增别名时报红，如当初漏了 fable）；
    ② Mesa 的实测（model_aliases_probe_real：本机假接口记下 claude -p --model X 请求的型号）每个别名都换得出型号"""
    fixture = json.load(open(os.path.join(ROOT, "tests", "fixtures", "claude-model-aliases.json"), encoding="utf-8"))
    known = set(fixture.get("aliases") or [])
    code, help_text = run([bin_path("claude-code"), "--help"], timeout=60)
    m = re.search(r"--model <model>(.*?)(?:\n\s*-{1,2}[a-z]|\Z)", help_text or "", re.S)
    listed = set(re.findall(r"'([a-z][a-z0-9-]*)'", m.group(1))) if m else set()
    code2, text = run([cargo(), "test", "--lib", "model_aliases_probe_real", "--", "--ignored", "--nocapture"],
                      cwd=os.path.join(ROOT, "src-tauri"), timeout=600)
    open(os.path.join(adir, "model-aliases.log"), "w", encoding="utf-8").write(
        f"help 里的别名：{sorted(listed)}\nMesa 名单：{sorted(known)}\n\n{text}")
    return {
        "帮助里的模型别名 Mesa 都收了": bool(listed) and listed <= known,
        "Mesa 收的模型别名都换得出型号": code2 == 0,
    }


def gemini_alias_phase(adir):
    """Gemini 官方账号的模型别名（tests/fixtures/gemini-model-aliases.json）每个都换得出型号（model_aliases_probe_real_gemini）"""
    code, text = run([cargo(), "test", "--lib", "model_aliases_probe_real_gemini", "--", "--ignored", "--nocapture"],
                     cwd=os.path.join(ROOT, "src-tauri"), timeout=600)
    open(os.path.join(adir, "model-aliases.log"), "w", encoding="utf-8").write(text)
    return {"Mesa 收的模型别名都换得出型号": code == 0}


def agy_models_phase(adir):
    """Antigravity CLI 官方账号切全局与模型列表依赖 `agy models`（未登录时无法拉线上列表，至少核对子命令入口仍在）"""
    code, text = run([bin_path("agy"), "--help"], timeout=60)
    open(os.path.join(adir, "agy-models-help.log"), "w", encoding="utf-8").write(f"exit {code}\n{text}")
    has_sub = bool(re.search(r"^\s*models\b", text or "", re.M))
    return {"帮助里仍有 models 子命令": code == 0 and has_sub}


def cursor_phase(adir):
    """Cursor 只走自家云端、没登录发不出对话，但 Mesa 起它靠的两样不用登录就能查：命令行参数还在，`acp` 还答得上
    initialize 且仍收 cursor_login 登录（2026-12-24：此前一项检查都没有，核对版本却每天自动前移）"""
    b = bin_path("cursor")
    _, text = run([b, "--help"], timeout=60)
    init = acp_initialize([b, "acp"], adir)
    auth = [m.get("id") or m.get("methodId") for m in (init or {}).get("authMethods") or [] if isinstance(m, dict)]
    return {
        "帮助里仍有 Mesa 用的参数": all(re.search(rf"^\s*(?:-\w, )?{f}\b", text, re.M) for f in CURSOR_FLAGS),
        "原生：ACP 握手成功、仍收 cursor_login": "cursor_login" in auth,
    }


CURSOR_FLAGS = ("--plan", "--auto-review", "--force", "--resume", "--model", "--sandbox")


def acp_initialize(cmd, adir, timeout=45):
    """起一个 ACP 进程只问 initialize，返回 result；临时 HOME、断网、不发话。答不上来返回 None"""
    import threading
    home = tempfile.mkdtemp(prefix="mesa-acp-")
    env = dict(os.environ, HOME=home, USERPROFILE=home, NO_OPEN_BROWSER="1", **OFFLINE_ENV)
    p = subprocess.Popen(cmd, cwd=home, env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                         text=True, encoding="utf-8", errors="replace")
    killer = threading.Timer(timeout, lambda: kill_tree(p))
    killer.start()
    seen, result = [], None
    try:
        p.stdin.write(json.dumps({"jsonrpc": "2.0", "id": 1, "method": "initialize",
                                  "params": {"protocolVersion": 1, "clientCapabilities": {}}}) + "\n")
        p.stdin.flush()
        for line in p.stdout:
            seen.append(line)
            try:
                d = json.loads(line)
            except ValueError:
                continue
            if isinstance(d, dict) and d.get("id") == 1:
                result = d.get("result")
                break
    except OSError as e:
        seen.append(f"{e}\n")
    finally:
        killer.cancel()
        kill_tree(p)
        open(os.path.join(adir, "acp-initialize.log"), "w", encoding="utf-8").write("".join(seen))
        shutil.rmtree(home, onerror=_force_rm)
    return result


def kill_tree(p):
    """Windows 上 CLI 多是 .cmd 壳，只杀壳会把 node 留在后台"""
    if PLATFORM == "win32" and p.poll() is None:
        subprocess.run(["taskkill", "/F", "/T", "/PID", str(p.pid)], capture_output=True)
    if p.poll() is None:
        p.kill()
    p.wait()


def probe_agent(agent, gw, out, skip_screen, deps):
    adir = os.path.join(out, agent)
    os.makedirs(adir, exist_ok=True)
    fp = {"agent": agent, "platform": PLATFORM, "version": version_of(agent)}
    checks = {}
    if agent in CHANNEL:
        log(f"[{agent}] {fp['version']}：旁路端到端…")
        ok, reqs, keep = channel_phase(agent, gw, out, adir)
        checks["旁路端到端通过"] = ok
        fp["request"] = request_fingerprint(reqs)
        checks["假网关收到主对话请求"] = fp["request"]["main"] is not None
        ch_path = os.path.join(keep, "channel.json")
        ch = json.load(open(ch_path, encoding="utf-8")) if os.path.exists(ch_path) else {}
        if agent in SESSION_ID:
            checks["旁路认出会话"] = bool(ch.get("sessionId"))
        checks["旁路拿到会话文件"] = bool(ch.get("transcript"))
        checks["这一轮走完"] = bool(ch.get("done"))
        fp["channel"] = {k: ch.get(k) for k in ("kind", "statuses", "approvalKind", "approvalTool", "approvalReplyable")}
        fp["transcript"] = transcript_fingerprint(os.path.join(keep, "transcript.jsonl"))
        fp["parsed"], pchecks = parsed_fingerprint(os.path.join(keep, "parsed.json"))
        checks.update(pchecks or {"解析器读到用户这句": False})
    else:
        # 没有旁路的家：请求形状取抓屏那一趟假网关收到的（抓屏会发「跑命令」那一句）
        fp["request"] = None
        fp["channel"] = None
    if agent == "claude-code":
        log(f"[{agent}] 核对模型别名…")
        checks.update(claude_alias_phase(adir))
    if agent == "gemini":
        log(f"[{agent}] 核对模型别名…")
        checks.update(gemini_alias_phase(adir))
    if agent == "agy":
        log(f"[{agent}] 核对模型子命令…")
        checks.update(agy_models_phase(adir))
    if agent == "cursor":
        log(f"[{agent}] 核对参数与 ACP 握手…")
        checks.update(cursor_phase(adir))
    if agent == "codex":
        log(f"[{agent}] 取本机默认提示词…")
        checks["取得到 Codex 默认提示词"] = codex_instructions_phase(adir)
    # 原生模式检查（macOS / Windows 双平台均跑；只进 checks 不进指纹，不破坏已有基线对比）
    if agent in NATIVE_DUAL | NATIVE_RUNTIME:
        log(f"[{agent}] 原生模式：经通道发出、审批、停止…")
        checks.update(native_phase(agent, gw, out, adir))
    if agent in GLOBAL_CMD and agent not in NO_GATEWAY:
        log(f"[{agent}] 设为全局后在外面直接用…")
        checks.update(global_phase(agent, gw, adir))
    if agent in NO_GATEWAY:
        log(f"[{agent}] 连不上假网关，不比请求与画面")
        fp["screen"] = None
    elif skip_screen or not deps:
        fp["screen"] = None
    else:
        log(f"[{agent}] 抓屏…")
        mark = gw.mark()
        keep_home = os.path.join(adir, "screen-home") if agent in SCREEN_SESSION else None
        s = screen_phase(agent, gw, out, adir, deps, keep_home)
        if agent not in CHANNEL:
            fp["request"] = request_fingerprint(gw.since(mark))
            checks["假网关收到主对话请求"] = fp["request"]["main"] is not None
        if keep_home:
            log(f"[{agent}] 读抓屏留下的会话…")
            fp["transcript"], fp["parsed"], schecks = screen_session_phase(agent, adir, keep_home)
            checks.update(schecks)
        checks["抓屏跑完"] = s is not None
        fp["screen"] = s and {
            "menu": s.get("menu") and {"question": s["menu"]["question"], "options": s["menu"]["options"]},
            "previewReadable": (s.get("bestPreviewLines") or 0) > 0,
            "liveReplySupported": s.get("liveReplySupported"),
        }
    fp["checks"] = checks
    fp = normalize(fp)
    json.dump(fp, open(os.path.join(adir, "fingerprint.json"), "w", encoding="utf-8"), ensure_ascii=False, indent=1, sort_keys=True)
    return fp


# ---------- 比较与报告 ----------

# 判红只看 Mesa 用得着的变化（2026-12-24：此前各家改一句提示词、会话里多记一个字段都算红，60 次运行只有 3 次全绿，
# 没人再逐条看）。下面这些只写进报告，核对版本照常前移、原指纹逐字保留：
#   - 提示词里的小标题与标签；
#   - 多出来的工具、会话记录类型与字段（解析器跳过不认识的；真影响读会话，「解析器读到…」几项检查会没过）；
#   - 少掉的工具、会话记录类型与字段，而 Mesa 的代码从没提过这个名字。
# 其余都算红：请求路径、请求体字段、请求头、后台请求、旁路、审批菜单、读出的内容块变少、会话里出现新的内容块种类
PROMPT_TEXT = {"request.main.contextHeadings", "request.main.contextTags", "request.main.systemHeadings"}
_mesa_source = None


def mesa_mentions(name):
    """Mesa 的代码（不含测试与生成文件）提没提过这个名字；驼峰名另按 Rust 字段的下划线写法找，
    夹在函数名里也算（codex_request_user_input_questions）"""
    global _mesa_source
    if _mesa_source is None:
        parts = []
        for top, exts in (("src", (".ts", ".tsx")), (os.path.join("src-tauri", "src"), (".rs",))):
            for d, dirs, files in os.walk(os.path.join(ROOT, top)):
                dirs[:] = [x for x in dirs if x not in ("generated", "tests")]
                for f in files:
                    if f.endswith(exts) and not f.endswith("tests.rs"):
                        with open(os.path.join(d, f), encoding="utf-8", errors="replace") as fh:
                            parts.append(fh.read())
        _mesa_source = "\n".join(parts)
    names = {name, re.sub(r"(?<=[a-z0-9])([A-Z])", r"_\1", name).lower()}
    return any(re.search(rf"(?<![A-Za-z0-9]){re.escape(n)}(?![A-Za-z0-9])", _mesa_source) for n in names)


def matters(path, added, name):
    """指纹 `path` 下多了 / 少了 name，Mesa 用不用得着"""
    if path in PROMPT_TEXT:
        return False
    layer, _, field = path.partition(".")
    if path == "parsed.blockKinds":
        return not added
    if path == "request.main.tools":
        return not added and mesa_mentions(name)
    if layer == "transcript" and field.rpartition(".")[2] != "blocks":
        return not added and any(mesa_mentions(n) for n in {name, name.rpartition("/")[2]})
    return True


def diff(old, new, path=""):
    """结构差异 [(要不要人看, 说明)]：列表按集合比（工具清单、字段名的顺序不算变化），标量直接比"""
    out = []
    if isinstance(old, dict) and isinstance(new, dict):
        for k in sorted(set(old) | set(new)):
            p = f"{path}.{k}" if path else k
            if k not in old:
                hit = matters(path, True, k) or bool(isinstance(new[k], dict) and new[k].get("blocks"))
                out.append((hit, f"新增 `{p}`：{json.dumps(new[k], ensure_ascii=False)[:300]}"))
            elif k not in new:
                out.append((matters(path, False, k), f"消失 `{p}`（原来：{json.dumps(old[k], ensure_ascii=False)[:300]}）"))
            else:
                out.extend(diff(old[k], new[k], p))
    elif isinstance(old, list) and isinstance(new, list) and all(isinstance(x, str) for x in old + new):
        add = [x for x in new if x not in old]
        gone = [x for x in old if x not in new]
        if path == "channel.statuses":
            # running 是批准前后一闪而过的中间态，假网关秒回时抓不抓得到看时序（同一版本时有时无），只比审批 / 走完这些稳定信号
            add = [x for x in add if x != "running"]
            gone = [x for x in gone if x != "running"]
        for names, added, word in ((add, True, "多了"), (gone, False, "少了")):
            for hit in (True, False):
                some = [x for x in names if matters(path, added, x) == hit]
                if some:
                    out.append((hit, f"`{path}` {word}：{', '.join(some)}"))
    elif old != new:
        out.append((True, f"`{path}`：{json.dumps(old, ensure_ascii=False)[:200]} → {json.dumps(new, ensure_ascii=False)[:200]}"))
    return out


def fetch(url, timeout=15):
    try:
        req = urllib.request.Request(url, headers={"User-Agent": "mesa-cli-canary"})
        return urllib.request.urlopen(req, timeout=timeout).read().decode("utf-8", "replace")
    except Exception:
        return None


def changelog(agent, old, new):
    """两个版本之间的更新日志里，和 Mesa 依赖的东西沾边的行（取不到就说取不到）"""
    if not old or not new or vtuple(old) >= vtuple(new):
        return []
    if agent != "claude-code" and agent not in RELEASES:
        return ["（这家没有公开的更新日志）"]
    sections = []  # [(版本, [行])]
    if agent == "claude-code":
        text = fetch("https://raw.githubusercontent.com/anthropics/claude-code/main/CHANGELOG.md")
        cache = os.path.expanduser("~/.claude/cache/changelog.md")
        if not text and os.path.exists(cache):
            text = open(cache, encoding="utf-8", errors="replace").read()
        if not text:
            return ["（取不到更新日志）"]
        cur = None
        for line in text.splitlines():
            m = re.match(r"^##\s+v?(\d+\.\d+\.\d+)", line)
            if m:
                cur = (m.group(1), []); sections.append(cur)
            elif cur and line.strip().startswith("-"):
                cur[1].append(line.strip())
    else:
        text = fetch(f"https://api.github.com/repos/{RELEASES[agent]}/releases?per_page=40")
        if not text:
            return ["（取不到更新日志）"]
        for rel in json.loads(text):
            m = re.search(r"(\d+\.\d+\.\d+)$", rel.get("tag_name") or "")
            if m and not rel.get("prerelease"):
                sections.append((m.group(1), [l.strip() for l in (rel.get("body") or "").splitlines() if l.strip().startswith(("-", "*"))]))
    out, seen_pr = [], set()
    pr_re = re.compile(r"(?:#|/pull/)(\d+)\b")
    for ver, lines in sections:
        if vtuple(old) < vtuple(ver) <= vtuple(new):
            for l in lines:
                if not CHANGELOG_KEYWORDS.search(l):
                    continue
                # Qwen Release 同时含分类列表（- … (#123)）和底部 Full Changelog（* … /pull/123）：按 (版本, PR号) 去重
                prs = tuple(sorted(set(pr_re.findall(l))))
                if prs and (ver, prs) in seen_pr:
                    continue
                if prs:
                    seen_pr.add((ver, prs))
                out.append(f"{ver} {l}")
    return out[:80]


# ---------- 上游新通道雷达（2026-11-04 用户：「Kimi 早就能报程序状态，今天才偶然知道」）----------
# 聊天层能接近上游多少，取决于 CLI 给不给结构化通道（docs/design-chat-fidelity.md）。每次跑都看三处线索：
#   终端探询：在伪终端里起一下 CLI，看它问不问 / 报不报程序状态（OSC 7501）——只在 macOS / Linux（ConPTY 吞 OSC）；
#   命令行帮助：--help 里的 ACP、stream-json、本机服务、远程、hooks 一类开关；
#   更新日志：基线版本到这一版之间提到这些词的条目。
# 线索与 upstream.json（每家每条线索：Mesa 用上了 / 看过不接及原因）比，没登记过的就是「上游新出的」：写进报告，
# 不算红（不是 CLI 坏了，是能做得更好），CI 另开 / 追加一条 issue。核对后在 upstream.json 写上结论（--accept-upstream 先占位）。
UPSTREAM_PATH = os.path.join(HERE, "upstream.json")
UPSTREAM_SIGNALS = {
    "program-status": ("程序状态（OSC 7501）", None, r"OSC ?7501|program.?status"),
    "acp": ("ACP（Agent Client Protocol）", r"\bacp\b", r"\bACP\b|agent client protocol"),
    "stream-json": ("结构化输出（stream-json）", r"stream(ing)?-json", r"stream(ing)?-json"),
    "server": ("本机服务 / 接口", r"\bserve\b|--serve\b|app-server|exec-server|\bserver\b.*\b(daemon|headless|http|local|web)\b",
               r"app-server|\bserve\b|server mode|http api|\bSDK\b|daemon"),
    "remote": ("远程接入", r"--remote\b|remote-control|\bremote\b \[", r"remote.?control|--remote\b"),
    "hooks": ("hooks", r"\bhooks?\b", r"\bhooks?\b"),
}


def terminal_probe(agent, adir, secs=8):
    """伪终端里起一下 CLI（临时 HOME、不发话），照 Mesa 的口径答 DA1 / kitty / 程序状态探询，记它问了 / 报了什么"""
    if PLATFORM == "win32":
        return None
    import pty, select, signal
    b = bin_path(agent)
    if not b:
        return None
    home = tempfile.mkdtemp(prefix="mesa-upstream-")
    work = os.path.join(home, "work"); os.makedirs(work)
    env = {"HOME": home, "PATH": os.environ.get("PATH", ""), "TERM": "xterm-256color", "COLORTERM": "truecolor",
           "TERM_PROGRAM": "Mesa", "LANG": os.environ.get("LANG", "en_US.UTF-8")}
    # 一律断网：只看启动时问了终端什么，不能让没登录的 CLI 去拿设备码、弹浏览器
    env.update(OFFLINE_ENV)
    pid, fd = pty.fork()
    if pid == 0:
        os.chdir(work)
        os.execve(b, [b], env)
    out, end = b"", time.time() + secs
    replies = {b"\x1b[c": b"\x1b[?1;2c", b"\x1b[0c": b"\x1b[?1;2c", b"\x1b[?u": b"\x1b[?0u",
               b"\x1b[>0q": b"\x1bP>|Mesa\x1b\\",
               b"\x1b]7501;?": b"\x1b]7501;?:states=idle,working,done,blocked,error:kinds=permission,question,auth\x1b\\"}
    try:
        while time.time() < end:
            r, _, _ = select.select([fd], [], [], 0.2)
            if not r:
                continue
            try:
                chunk = os.read(fd, 65536)
            except OSError:
                break
            out += chunk
            for q, a in replies.items():
                if q in chunk:
                    os.write(fd, a)
    finally:
        try:
            os.kill(pid, signal.SIGKILL); os.waitpid(pid, 0)
        except OSError:
            pass
        shutil.rmtree(home, ignore_errors=True)
    open(os.path.join(adir, "terminal-probe.bin"), "wb").write(out)
    return {"osc7501Query": b"\x1b]7501;?" in out, "osc7501Report": b"\x1b]7501;state=" in out}


def upstream_phase(agent, adir, notes):
    """这一家此刻露出的结构化通道线索：{线索: [证据…]}；外加 notes（基线到这一版的更新日志条目）里提到的"""
    found = {}
    b = bin_path(agent)
    if b:
        _, text = run([b, "--help"], timeout=60)
        open(os.path.join(adir, "help.txt"), "w", encoding="utf-8").write(text)
        for key, (_, help_re, _) in UPSTREAM_SIGNALS.items():
            if not help_re:
                continue
            hits = [l.strip() for l in text.splitlines() if re.search(help_re, l, re.I)]
            if hits:
                found.setdefault(key, []).extend(f"--help：{h[:160]}" for h in hits[:3])
    tp = terminal_probe(agent, adir)
    if tp and (tp["osc7501Query"] or tp["osc7501Report"]):
        found.setdefault("program-status", []).append(
            "启动时" + ("问了终端 OSC 7501;?" if tp["osc7501Query"] else "直接报了 OSC 7501 状态"))
    news = []
    for line in notes:
        for key, (_, _, log_re) in UPSTREAM_SIGNALS.items():
            if re.search(log_re, line, re.I):
                news.append((key, line))
    return found, news


# 更新日志条目去掉前缀后以这些词开头，算修 bug / 测试 / 文档 / 重构这类小改动。前缀各家写法：版本号「2.1.318 - 」「0.26.8 * 」、
# PR 号「#58357 」、changeset「[#4541](…) [`3a0b86e`](…) Thanks [@x](…)! - 」、分区「[Remote Control] 」「Remote Control: 」；
# 约定式提交带作用域「fix(serve): 」。feat / Add / Added 不在里面：新增功能照旧提醒
UPSTREAM_MINOR_RE = re.compile(
    r"^(?:v?\d[\w.\-]*\s+[-*]\s+)?(?:.*?Thanks \[@[^\]]*\]\S*!\s*-\s*)?(?:#\d+\s+)?(?:\[[^\]]*\]\s*)?(?:[\w ]+:\s*)?"
    r"(fix(ed|es)?|improved?|improves|reduced|updated|tests?|docs?|perf|chore|refactor(ed)?|ci|build|style|revert(ed)?|bump(ed)?|extract(ed|s)?)\b",
    re.I,
)


def upstream_should_alert(conclusion, key, line):
    """更新日志里提到某通道的一条，要不要提醒：用上的不提醒（程序状态除外）；不接的只提醒新增功能"""
    c = str(conclusion)
    if key == "program-status":
        return True
    if c.startswith("用上"):
        return False
    if c.startswith("不接") and UPSTREAM_MINOR_RE.match(line.strip()):
        return False
    return True


def upstream_report(results, accept, proven=()):
    """results：{agent: (found, news)}；proven：这次原生模式检查全过的家。返回 (报告行, 要提醒的键)：键是没登记过的线索（agent:线索），以及更新日志里提到
    Mesa 还没用上的通道的条目（agent:线索:条目摘要）——同一条只提醒一次由 CI 按键去重。accept 时把没登记的占位写进 upstream.json"""
    import hashlib
    known = json.load(open(UPSTREAM_PATH, encoding="utf-8")) if os.path.exists(UPSTREAM_PATH) else {}
    lines, fresh, gone, pending, alert = [], [], [], [], []
    for agent, (found, news) in results.items():
        mine = known.get(agent, {})
        for key, ev in found.items():
            if key not in mine:
                fresh.append((agent, key, ev))
            elif str(mine[key]).startswith("未定"):
                pending.append((agent, key, mine[key]))
        # 只在本平台探得到的线索（程序状态要伪终端）不算「撤了」；只核对 Mesa 用上的——「不接」的多是按更新日志登记、
        # --help 里本来就没有（Claude 的 server 2026-11-07 起天天误报），不见了也不用做什么
        for key in mine:
            if not str(mine[key]).startswith("用上"):
                continue
            # 原生模式刚真跑过一遍就是还在：有几家的 --help 本来就不写这条通道（Claude 的 -p、Cursor 的 acp、Grok 的 agent stdio）
            if agent in proven and "原生" in str(mine[key]):
                continue
            if key not in found and not (key == "program-status" and PLATFORM == "win32"):
                gone.append((agent, key, mine[key]))
        for key, line in news:
            lines.append(f"- {agent} 更新日志提到{UPSTREAM_SIGNALS[key][0]}：{line[:240]}")
            # 已用上的通道（如 Claude 的 hooks）更新日志天天提，只进报告；程序状态这类新通道一律提醒。
            # 看过不接的通道，修 bug / 小改进的条目也只进报告（Claude 每版十来条 remote-control、claude -p 的 Fixed，
            # 2026-11-04 起天天开 issue）；新增功能（Added 等）才可能值得重新评估，照旧提醒
            if upstream_should_alert(mine.get(key, ""), key, line):
                alert.append(f"{agent}:{key}:{hashlib.sha1(line.encode('utf-8')).hexdigest()[:8]}")
    head = ["## 上游通道雷达（不算红）", ""]
    if fresh:
        head += ["**上游有、Mesa 还没登记的结构化通道**——聊天层可能能做得更接近上游，看完在 `scripts/cli-canary/upstream.json` 写结论：", ""]
        head += [f"- {a} · {UPSTREAM_SIGNALS[k][0]}：{'；'.join(ev)}" for a, k, ev in fresh]
        head.append("")
    if pending:
        head += ["还没定的：", ""] + [f"- {a} · {UPSTREAM_SIGNALS[k][0]}：{v}" for a, k, v in pending] + [""]
    if gone:
        head += ["登记过、这次没探到的（上游撤了，或改了名字）：", ""]
        head += [f"- {a} · {UPSTREAM_SIGNALS.get(k, (k,))[0]}：原结论「{v}」" for a, k, v in gone] + [""]
    if lines:
        head += ["更新日志里和通道有关的条目：", ""] + lines + [""]
    if not (fresh or pending or gone or lines):
        head += ["没有新线索。", ""]
    if accept and fresh:
        for a, k, _ in fresh:
            known.setdefault(a, {})[k] = f"未定（{time.strftime('%Y-%m-%d')} 发现，待评估）"
        json.dump(known, open(UPSTREAM_PATH, "w", encoding="utf-8", newline="\n"), ensure_ascii=False, indent=1, sort_keys=True)
        open(UPSTREAM_PATH, "a", encoding="utf-8", newline="\n").write("\n")
        head += [f"> 已把 {len(fresh)} 条新线索以「未定」登记进 upstream.json", ""]
    alert = sorted(set(alert) | {f"{a}:{k}" for a, k, _ in fresh})
    return head, alert


def baseline_path(agent):
    return os.path.join(HERE, "baseline", PLATFORM, f"{agent}.json")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--agents", default=",".join(BIN))
    ap.add_argument("--out")
    ap.add_argument("--accept", action="store_true", help="把这次的指纹记成新基线（检查没全过时拒绝）")
    ap.add_argument("--accept-unchanged", action="store_true",
                    help="检查全过、和基线比没有 Mesa 用得着的变化、只有版本往前走时，把基线的核对版本往前挪（随包进 Mesa，见 src/cli-verified.ts）")
    ap.add_argument("--skip-screen", action="store_true")
    ap.add_argument("--accept-upstream", action="store_true", help="把上游雷达里没登记的线索以「未定」写进 upstream.json")
    args = ap.parse_args()
    for k in [k for k in os.environ if k in CI_ENV or k.startswith("CI_")]:
        del os.environ[k]
    # Qwen 界面语言按 QWEN_CODE_LANG → LANG → 系统区域取：中文 Windows 上菜单是中文，CI 是英文，画面指纹就对不上。统一钉英文
    os.environ["QWEN_CODE_LANG"] = "en"
    agents = [a for a in args.agents.split(",") if a]
    out = args.out or os.path.join(tempfile.gettempdir(), f"mesa-canary-{time.strftime('%Y%m%d-%H%M%S')}")
    os.makedirs(out, exist_ok=True)
    unknown = [a for a in agents if a not in BIN]
    if unknown:
        log(f"不认得：{', '.join(unknown)}"); sys.exit(2)
    # 没装的跳过（报告里写明），一家都没有才算环境问题
    missing = [a for a in agents if not bin_path(a)]
    for a in [a for a in agents if a in MAJOR and a not in missing]:
        v = vtuple(version_of(a))
        if v and not MAJOR[a](v[0]):
            missing.append(a)  # 装的是另一个大版本（OpenCode 1.x / 2.x 不能并存）
    agents = [a for a in agents if a not in missing]
    if not agents:
        log(f"一家都没装：{', '.join(missing)}"); sys.exit(2)
    deps, why = (None, None) if args.skip_screen else ensure_screen_deps(out)
    if why:
        log(why)
    gw = Gateway(out)
    report = [f"# CLI 金丝雀 · {time.strftime('%Y-%m-%d %H:%M')} · {PLATFORM}", ""]
    if missing:
        report += [f"> 没装、跳过：{', '.join(missing)}", ""]
    if why:
        report += [f"> 抓屏没跑：{why}", ""]
    bad = False
    upstream = {}
    proven = set()
    try:
        for agent in agents:
            fp = probe_agent(agent, gw, out, args.skip_screen, deps)
            bp = baseline_path(agent)
            base = saved = json.load(open(bp, encoding="utf-8")) if os.path.exists(bp) else None
            failed = [k for k, v in fp["checks"].items() if not v]
            compare = {k: v for k, v in fp.items() if k not in ("version", "checks")}
            if base and fp.get("screen") is None:
                base = {**base, "screen": None}  # 这次没抓屏，不算画面变化
            if base and agent in SCREEN_SESSION and "transcript" not in fp:
                base = {k: v for k, v in base.items() if k not in ("transcript", "parsed")}  # 会话取自抓屏，同上
            changes = diff({k: v for k, v in base.items() if k not in ("version", "checks")}, compare) if base else []
            red = [c for hit, c in changes if hit]
            minor = [c for hit, c in changes if not hit]
            native = [v for k, v in fp["checks"].items() if k.startswith("原生：")]
            if native and all(native):
                proven.add(agent)
            report += [f"## {agent}", "",
                       f"- 版本：{fp['version']}（基线核对到 {base['version'] if base else '无基线'}）",
                       f"- 检查：{'全过' if not failed else '没过 —— ' + '、'.join(failed)}",
                       f"- 与基线比：{'无基线，用 --accept 建立' if not base else f'{len(red)} 处变化要看' if red else '没有要看的变化'}", ""]
            report += [f"  - {c}" for c in red]
            if minor:
                report += ["", f"  Mesa 用不着的变化（{len(minor)} 处，只记录、不算红）：", ""] + [f"  - {c}" for c in minor]
            notes = changelog(agent, base and base.get("version"), fp["version"])
            log(f"[{agent}] 上游通道雷达…")
            upstream[agent] = upstream_phase(agent, os.path.join(out, agent), [n for n in notes if not n.startswith("（")])
            if notes:
                report += ["", "### 更新日志里可能相关的条目", ""] + [f"  - {n}" for n in notes]
            report.append("")
            # 没有要看的变化时只挪版本与检查、原指纹逐字保留：不算红的差异（用不着的字段、一闪而过的 running、这次没抓屏）写进去，
            # 装好的 Mesa 按指纹逐字比（cli_verified.rs），就再也前移不了（2026-11-24 Grok 1.0.92 先例）
            record = fp if red or not saved else {**saved, "version": fp["version"], "checks": fp["checks"]}
            if args.accept:
                if failed:
                    report.append(f"> 没记成基线：检查没全过（{'、'.join(failed)}）"); bad = True
                else:
                    os.makedirs(os.path.dirname(bp), exist_ok=True)
                    json.dump(record, open(bp, "w", encoding="utf-8", newline="\n"), ensure_ascii=False, indent=1, sort_keys=True)
                    open(bp, "a", encoding="utf-8", newline="\n").write("\n")
                    report.append(f"> 已记成新基线：{os.path.relpath(bp, ROOT)}")
                report.append("")
            elif not fp["checks"]:
                report += ["> 这次一项检查都没跑，不算核对过，版本不前移", ""]
            elif args.accept_unchanged and base and not failed and not red and fp["version"] != base.get("version"):
                os.makedirs(os.path.dirname(bp), exist_ok=True)
                json.dump(record, open(bp, "w", encoding="utf-8", newline="\n"), ensure_ascii=False, indent=1, sort_keys=True)
                open(bp, "a", encoding="utf-8", newline="\n").write("\n")
                report += [f"> 没有要看的变化，核对版本前移到 {fp['version']}：{os.path.relpath(bp, ROOT)}", ""]
            elif failed or red or not base:
                bad = True
    finally:
        gw.stop()
    radar, alert = upstream_report(upstream, args.accept_upstream, proven)
    report += radar
    # CI 据此开 / 追加 issue（.github/workflows/cli-canary.yml，按键去重）：只有要提醒的才写
    if alert:
        open(os.path.join(out, "upstream-new.md"), "w", encoding="utf-8").write(
            f"<!-- upstream-keys: {','.join(alert)} -->\n平台：{PLATFORM}\n\n" + "\n".join(radar))
    text = "\n".join(report)
    open(os.path.join(out, "report.md"), "w", encoding="utf-8").write(text)
    log(text)
    log(f"\n明细：{out}")
    sys.exit(1 if bad else 0)


if __name__ == "__main__":
    main()
