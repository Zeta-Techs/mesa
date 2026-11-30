"""Qwen Code ACP 探针（2026-11-30，只连假网关）：原生模式由 Dual Output 改走 `qwen --acp` 前的实测。
先跑 prepare.py 起假网关、生成 plans.json，再把 plans.json 里 qwen 的 QWEN_CODE_SYSTEM_SETTINGS_PATH 那份文件拷成
<探针目录>/qwen-settings.json（Mesa 过一会儿会清掉原件）。用法：python -I -X utf8 qwen_acp_probe.py <探针目录>
测：initialize / session/new 报的模式、模型、配置项；默认档审批请求形状；回合中再发一句；切模式；会话文件落点；
新进程 session/load 接回；--approval-mode default 的审批选项；0.5 秒 session/cancel；YOLO / plan 档跑命令。
结果写 <探针目录>/qwen-acp-report.json，记录见 docs/design-chat-native-mode.md「Qwen 改走 ACP」。"""
import json, os, shutil, subprocess, sys, tempfile, threading, queue, time

P = os.path.abspath(sys.argv[1])
PLANS = json.load(open(os.path.join(P, "plans.json"), encoding="utf-8"))
QWEN = shutil.which("qwen") or shutil.which("qwen.cmd")
plan = PLANS["qwen"]
out = {}


def env_for(home):
    env = {k: v for k, v in os.environ.items() if not k.startswith(("OPENAI_", "QWEN_", "DASHSCOPE_"))}
    for k in ("http_proxy", "https_proxy", "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "all_proxy"):
        env.pop(k, None)
    env.update(HOME=home, USERPROFILE=home, NO_PROXY="127.0.0.1", no_proxy="127.0.0.1")
    for k, v in plan["env"]:
        env[k] = v
    env["QWEN_CODE_SYSTEM_SETTINGS_PATH"] = os.path.join(P, "qwen-settings.json")
    return env


class Client:
    def __init__(self, args, home, work, tag):
        self.log = open(os.path.join(P, f"wire-{tag}.log"), "w", encoding="utf-8")
        self.p = subprocess.Popen([QWEN, *args], env=env_for(home), cwd=work, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                  stderr=open(os.path.join(P, f"stderr-{tag}.log"), "w", encoding="utf-8"),
                                  text=True, encoding="utf-8", bufsize=1)
        self.q = queue.Queue()
        self.next_id = 0
        self.notes = []
        self.requests = []
        self.replies = {}
        self.auto = None  # 审批自动回：kind
        threading.Thread(target=self._pump, daemon=True).start()

    def _pump(self):
        for line in self.p.stdout:
            self.log.write("<< " + line)
            self.log.flush()
            line = line.strip()
            if not line:
                continue
            try:
                m = json.loads(line)
            except ValueError:
                continue
            if "method" in m and "id" in m:
                self.requests.append(m)
                if m["method"] == "session/request_permission" and self.auto:
                    opts = m["params"].get("options") or []
                    pick = next((o for o in opts if o.get("kind") == self.auto), None)
                    res = {"outcome": {"outcome": "selected", "optionId": pick["optionId"]}} if pick else {"outcome": {"outcome": "cancelled"}}
                    self.send({"jsonrpc": "2.0", "id": m["id"], "result": res})
                elif m["method"] != "session/request_permission":
                    self.send({"jsonrpc": "2.0", "id": m["id"], "error": {"code": -32601, "message": "not supported"}})
            elif "method" in m:
                self.notes.append(m)
            elif "id" in m:
                self.replies[m["id"]] = m

    def send(self, obj):
        s = json.dumps(obj, ensure_ascii=False)
        self.log.write(">> " + s + "\n")
        self.log.flush()
        self.p.stdin.write(s + "\n")
        self.p.stdin.flush()

    def start(self, method, params):
        self.next_id += 1
        self.send({"jsonrpc": "2.0", "id": self.next_id, "method": method, "params": params})
        return self.next_id

    def wait(self, rid, timeout=60):
        end = time.time() + timeout
        while time.time() < end:
            if rid in self.replies:
                return self.replies[rid]
            time.sleep(0.05)
        return {"error": "timeout"}

    def call(self, method, params, timeout=60):
        return self.wait(self.start(method, params), timeout)

    def close(self):
        try:
            self.p.stdin.close()
        except Exception:
            pass
        if os.name == "nt":
            subprocess.run(["taskkill", "/T", "/F", "/PID", str(self.p.pid)], capture_output=True)
        else:
            self.p.kill()
        self.log.close()


def kinds(notes):
    ks = []
    for n in notes:
        u = (n.get("params") or {}).get("update") or {}
        k = u.get("sessionUpdate") or n.get("method")
        if u.get("sessionUpdate") in ("tool_call", "tool_call_update"):
            k += f"[{u.get('kind')},{u.get('status')}]"
        if not ks or ks[-1] != k:
            ks.append(k)
    return ks


home = tempfile.mkdtemp(prefix="qwen-acp-")
work = os.path.join(home, "work")
os.makedirs(work)
init_params = {"protocolVersion": 2, "clientCapabilities": {"fs": {"readTextFile": False, "writeTextFile": False}, "terminal": False},
               "clientInfo": {"name": "mesa", "title": "Mesa", "version": "0"}, "info": {"name": "mesa", "version": "0"}, "capabilities": {}}
args = ["--acp", *plan["args"]]
c = Client(args, home, work, "a")
out["argv"] = args
init = c.call("initialize", init_params)
out["initialize"] = init.get("result") or init
sess = c.call("session/new", {"cwd": work, "mcpServers": []}, 90)
r = sess.get("result") or sess
out["session_new"] = {k: r.get(k) for k in ("sessionId", "modes", "models", "configOptions")} if isinstance(r, dict) else r
sid = r.get("sessionId") if isinstance(r, dict) else None

if sid:
    # 1. 默认模式下跑命令：看审批请求的形状，回 allow_once
    c.auto = "allow_once"
    c.notes.clear(); c.requests.clear()
    res = c.call("session/prompt", {"sessionId": sid, "prompt": [{"type": "text", "text": "TRIGGER_TOOL 写一个探针文件"}]}, 120)
    out["tool_turn"] = {"result": res.get("result") or res, "updates": kinds(c.notes),
                        "permission": [q["params"] for q in c.requests if q["method"] == "session/request_permission"][:1],
                        "probe_file": os.path.exists(os.path.join(work, "mesa_probe.txt"))}
    # 2. 回合中再发一句 + 停止
    c.notes.clear()
    slow = c.start("session/prompt", {"sessionId": sid, "prompt": [{"type": "text", "text": "TRIGGER_SLOW 慢慢说"}]})
    time.sleep(1.5)
    second = c.start("session/prompt", {"sessionId": sid, "prompt": [{"type": "text", "text": "插一句：顺便说下时间"}]})
    time.sleep(1.0)
    c.send({"jsonrpc": "2.0", "method": "session/cancel", "params": {"sessionId": sid}})
    out["cancel_turn"] = {"first": c.wait(slow, 30), "second": c.wait(second, 30), "updates": kinds(c.notes)[:12]}
    # 3. 切模式（逐个试会话给出的模式）后再跑命令：看还问不问
    modes = [m.get("id") for m in ((out["session_new"].get("modes") or {}).get("availableModes") or [])]
    out["set_mode"] = {}
    for m in modes:
        out["set_mode"][m] = c.call("session/set_mode", {"sessionId": sid, "modeId": m}, 20)
    yolo = next((m for m in modes if m and ("yolo" in m.lower())), None)
    if yolo:
        c.call("session/set_mode", {"sessionId": sid, "modeId": yolo}, 20)
        c.requests.clear(); c.notes.clear()
        os.path.exists(os.path.join(work, "mesa_probe.txt")) and os.remove(os.path.join(work, "mesa_probe.txt"))
        res = c.call("session/prompt", {"sessionId": sid, "prompt": [{"type": "text", "text": "TRIGGER_TOOL 再写一次"}]}, 120)
        out["yolo_turn"] = {"result": res.get("result") or res, "permission_asked": any(q["method"] == "session/request_permission" for q in c.requests),
                            "probe_file": os.path.exists(os.path.join(work, "mesa_probe.txt"))}
c.close()
# 4. 会话文件落在哪
found = []
for root, _, files in os.walk(os.path.join(home, ".qwen")):
    for f in files:
        if sid and sid in f:
            found.append(os.path.relpath(os.path.join(root, f), home))
out["session_files"] = found
# 5. 新进程接回
if sid:
    c2 = Client(args, home, work, "b")
    c2.call("initialize", init_params)
    c2.notes.clear()
    ld = c2.call("session/load", {"sessionId": sid, "cwd": work, "mcpServers": []}, 90)
    out["session_load"] = {"ok": "result" in ld, "error": ld.get("error"), "replayed": len(c2.notes), "kinds": kinds(c2.notes)[:10]}
    c2.close()

def fresh(tag, extra):
    home = tempfile.mkdtemp(prefix="qwen-acp-")
    work = os.path.join(home, "work"); os.makedirs(work)
    c = Client(["--acp", *plan["args"], *extra], home, work, tag)
    c.call("initialize", init_params)
    r = c.call("session/new", {"cwd": work, "mcpServers": []}, 90).get("result") or {}
    return c, r.get("sessionId"), r, work

init_params = {"protocolVersion": 2, "clientCapabilities": {"fs": {"readTextFile": False, "writeTextFile": False}, "terminal": False},
               "clientInfo": {"name": "mesa", "title": "Mesa", "version": "0"}, "info": {"name": "mesa", "version": "0"}, "capabilities": {}}
# A. --approval-mode default：当前模式与审批选项
c, sid, r, work = fresh("d", ["--approval-mode", "default"])
out["default_flag_mode"] = (r.get("modes") or {}).get("currentModeId")
c.auto = "allow_once"
c.call("session/prompt", {"sessionId": sid, "prompt": [{"type": "text", "text": "TRIGGER_TOOL 写一个探针文件"}]}, 120)
out["default_permission_options"] = [q["params"].get("options") for q in c.requests if q["method"] == "session/request_permission"][:1]
c.close()
# B. 停止：发出 0.5 秒就 cancel
c, sid, r, work = fresh("c", ["--approval-mode", "default"])
c.notes.clear()
t0 = time.time()
rid = c.start("session/prompt", {"sessionId": sid, "prompt": [{"type": "text", "text": "TRIGGER_SLOW 慢慢说"}]})
time.sleep(0.5)
c.send({"jsonrpc": "2.0", "method": "session/cancel", "params": {"sessionId": sid}})
res = c.wait(rid, 30)
out["cancel"] = {"result": res.get("result") or res, "seconds": round(time.time() - t0, 2), "updates": kinds(c.notes)[:8]}
# C. 不停时这一轮要多久（对照）
c.notes.clear(); t0 = time.time()
res = c.call("session/prompt", {"sessionId": sid, "prompt": [{"type": "text", "text": "TRIGGER_SLOW 再慢慢说"}]}, 60)
out["slow_full_seconds"] = round(time.time() - t0, 2)
c.close()
# D. 新会话切 yolo 再跑命令
c, sid, r, work = fresh("y", ["--approval-mode", "default"])
out["set_yolo"] = c.call("session/set_mode", {"sessionId": sid, "modeId": "yolo"}, 20)
c.requests.clear()
c.call("session/prompt", {"sessionId": sid, "prompt": [{"type": "text", "text": "TRIGGER_TOOL 写一个探针文件"}]}, 120)
out["yolo"] = {"permission_asked": any(q["method"] == "session/request_permission" for q in c.requests), "probe_file": os.path.exists(os.path.join(work, "mesa_probe.txt"))}
# E. 新会话切 plan 再跑命令
c2, sid2, r2, work2 = fresh("p", ["--approval-mode", "default"])
c2.call("session/set_mode", {"sessionId": sid2, "modeId": "plan"}, 20)
c2.auto = None
c2.requests.clear()
rid = c2.start("session/prompt", {"sessionId": sid2, "prompt": [{"type": "text", "text": "TRIGGER_TOOL 写一个探针文件"}]})
res = c2.wait(rid, 40)
out["plan"] = {"result": res.get("result") or res, "permission_asked": [q["params"].get("toolCall", {}).get("kind") for q in c2.requests if q["method"] == "session/request_permission"],
               "probe_file": os.path.exists(os.path.join(work2, "mesa_probe.txt"))}
c.close(); c2.close()
json.dump(out, open(os.path.join(P, "qwen-acp-report.json"), "w", encoding="utf-8"), ensure_ascii=False, indent=1)
print(json.dumps(out, ensure_ascii=False, indent=1)[:6000])
