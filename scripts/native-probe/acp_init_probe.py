"""ACP 版本协商探针：只做 initialize 握手，分别发 protocolVersion 2 与 1，打印对方回的 protocolVersion / agentInfo / loadSession 或错误。
不开会话，回包后即结束进程树（Windows 用 taskkill /T）。用法：python acp_init_probe.py [kimi gemini grok cursor codebuddy agy]
（缺省六家全测；PROBE_CWD 指定 CLI 的工作目录，默认当前目录）。2026-11-28 结果见 docs/design-chat-native-mode.md「ACP 协议版本协商」。"""
import json, os, shutil, subprocess, sys, threading, queue, time

CMDS = {
    "kimi": ["kimi", "acp"],
    "gemini": ["gemini", "--acp"],
    "grok": ["grok", "agent", "--no-leader", "stdio"],
    "cursor": ["cursor-agent", "acp"],
    "codebuddy": ["codebuddy", "--acp"],
    "agy": ["agy", "acp"],
}


def probe(agent, version):
    argv = CMDS[agent]
    exe = shutil.which(argv[0]) or shutil.which(argv[0] + ".cmd")
    if not exe:
        return {"error": "not found"}
    p = subprocess.Popen([exe, *argv[1:]], stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                         cwd=os.environ.get("PROBE_CWD", os.getcwd()))
    q = queue.Queue()

    def rd():
        for line in p.stdout:
            q.put(line)
    threading.Thread(target=rd, daemon=True).start()
    msg = {"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {
        "protocolVersion": version,
        "clientCapabilities": {"fs": {"readTextFile": False, "writeTextFile": False}, "terminal": False},
        "clientInfo": {"name": "mesa", "title": "Mesa", "version": "0"}}}
    if version >= 2:  # 与 acp.rs initialize_params 一致：v2 请求同时带 v2 的 info / capabilities
        msg["params"]["info"] = {"name": "mesa", "version": "0"}
        msg["params"]["capabilities"] = {}
    p.stdin.write((json.dumps(msg) + "\n").encode()); p.stdin.flush()
    deadline = time.time() + 60
    out = {"timeout": True}
    while time.time() < deadline:
        try:
            line = q.get(timeout=1)
        except queue.Empty:
            if p.poll() is not None:
                out = {"exited": p.returncode}
                break
            continue
        try:
            m = json.loads(line.decode("utf-8", "replace"))
        except Exception:
            continue
        if m.get("id") == 1:
            r = m.get("result")
            if r is not None:
                out = {"protocolVersion": r.get("protocolVersion"),
                       "agentInfo": r.get("agentInfo"),
                       "loadSession": (r.get("agentCapabilities") or {}).get("loadSession")}
            else:
                out = {"error": m.get("error")}
            break
    if os.name == "nt":
        subprocess.run(["taskkill", "/T", "/F", "/PID", str(p.pid)], capture_output=True)
    else:
        p.kill()
    return out


if __name__ == "__main__":
    res = {}
    for a in sys.argv[1:] or CMDS:
        res[a] = {f"sent_v{v}": probe(a, v) for v in (2, 1)}
        print(a, json.dumps(res[a], ensure_ascii=False), flush=True)
