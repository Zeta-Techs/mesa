//! M4c 钉死 SHA-256 的 Python 3 标准库远端代理、哨兵行防 `.bashrc` 污染、8 个窄操作、
//! 远端独立脱离 SSH 监工与 `ccode/remote-inbox/<run_id>/` 隔离回收及三档信任标记（过 R20）。

use chrono::Utc;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashSet};
use std::fs::{self, File};
use std::io::Write;
use std::path::{Component, Path, PathBuf};

use super::authoring::sha256_hex;
use super::identity::{hostjob_root_dir, write_json_atomic};

pub(crate) const REMOTE_AGENT_PROTOCOL_VERSION: u32 = 1;

/// 三档可信度模型：远端任何自报 `mesa_verified` / `PASS` 最高只给 `NodeReported`，
/// 绝不跳过本机独立复核直接进签字台（守 R20 / R01 / R05 / R12）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RemoteTrustTier {
    SelfReported,
    NodeReported,
    MesaReverified,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IncomingRemoteArtifact {
    pub rel_path: String,
    pub bytes: Vec<u8>,
    pub claimed_sha256: String,
    #[serde(default)]
    pub claimed_trust: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteInboxRecord {
    pub run_id: String,
    pub attempt_id: String,
    pub node_id: String,
    pub inbox_dir: String,
    pub trust_tier: RemoteTrustTier,
    pub verification_scope: String,
    pub can_enter_signoff: bool,
    pub files: BTreeMap<String, String>,
    pub forged_claim_downgraded: bool,
    pub ingested_at: String,
}

/// 嵌入的零第三方依赖 Python 3 标准库远端代理源码（以临时脚本文件或 `python3 -I -c <source>` 隔离启动，保留 stdin 用于 JSON-RPC，仅暴露 8 个窄操作）
pub(crate) const EMBEDDED_REMOTE_AGENT_PY: &str = r#"import base64, errno, hashlib, json, os, pathlib, shutil, signal, stat, subprocess, sys, time

PROTO_VER = 1
MAX_ARTIFACT_BYTES = 32 * 1024 * 1024
MAX_MANIFEST_ITEMS = 4096
MAX_MANIFEST_BYTES = 512 * 1024 * 1024
CHILDREN = {}
ALLOWED_OPS = {
    "Hello",
    "Preflight",
    "StageInput",
    "Start",
    "Observe",
    "Stop",
    "FetchManifest",
    "FetchArtifact",
}

def safe_rel(base: pathlib.Path, rel: str) -> pathlib.Path:
    clean = rel.replace("\\", "/").strip()
    if not clean or clean.startswith("/") or "\x00" in clean:
        raise ValueError("invalid rel path")
    parts = pathlib.PurePosixPath(clean).parts
    if any(p in ("..", ".") or ":" in p for p in parts):
        raise ValueError("unsafe path segment")
    if not parts or parts[0].lower() == ".git":
        raise ValueError("forbidden .git path")
    if not parts or base.parent.is_symlink() or base.is_symlink():
        raise ValueError("symlink or empty path rejected")
    target = base
    for part in parts:
        target = target / part
        if target.is_symlink():
            raise ValueError("symlink rejected")
    return target

def bounded_artifact(path: pathlib.Path) -> bytes:
    if not path.is_file() or path.stat().st_size > MAX_ARTIFACT_BYTES:
        raise ValueError("artifact is not a regular file or exceeds 32 MiB")
    fd = os.open(path, os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0))
    with os.fdopen(fd, "rb") as stream:
        mode = os.fstat(stream.fileno()).st_mode
        if not stat.S_ISREG(mode):
            raise ValueError("artifact is not a regular file")
        data = stream.read(MAX_ARTIFACT_BYTES + 1)
    if len(data) > MAX_ARTIFACT_BYTES:
        raise ValueError("artifact exceeds 32 MiB")
    return data

def verify_private_lock_dir(lock_dir: pathlib.Path) -> dict:
    lock_dir.mkdir(parents=True, exist_ok=True)
    if os.name == "posix":
        os.chmod(lock_dir, 0o700)
        st_path = os.lstat(lock_dir)
        if stat.S_ISLNK(st_path.st_mode):
            raise ValueError("lock dir must not be symlink")
        if st_path.st_uid != os.getuid():
            raise ValueError("lock dir owner mismatch")
        if (st_path.st_mode & 0o077) != 0:
            raise ValueError("lock dir must be 0700")
        fd = os.open(str(lock_dir), os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0))
        try:
            st_fd = os.fstat(fd)
            if (st_fd.st_dev, st_fd.st_ino) != (st_path.st_dev, st_path.st_ino):
                raise ValueError("lock dir inode race detected")
        finally:
            os.close(fd)
    return {"ok": True, "path": str(lock_dir)}

def handle_req(req: dict, state_root: pathlib.Path) -> dict:
    op = req.get("op", "")
    if op not in ALLOWED_OPS:
        return {"ok": False, "error": f"unsupported op: {op}"}
    lock_dir = state_root / "locks"
    attempts_root = state_root / "attempts"
    control_dir = state_root / "control"
    attempts_root.mkdir(parents=True, exist_ok=True)
    control_dir.mkdir(parents=True, exist_ok=True)

    if op == "Hello":
        ld = verify_private_lock_dir(lock_dir)
        return {"ok": True, "protoVer": PROTO_VER, "lockDir": ld, "pid": os.getpid()}

    if op == "Preflight":
        ld = verify_private_lock_dir(lock_dir)
        usage = shutil.disk_usage(str(state_root))
        return {
            "ok": True,
            "lockDir": ld,
            "freeBytes": usage.free,
            "python": f"{sys.version_info.major}.{sys.version_info.minor}",
        }

    attempt_id = str(req.get("attemptId", "")).strip()
    if not attempt_id or not all(c.isalnum() or c in "-_" for c in attempt_id):
        return {"ok": False, "error": "invalid attemptId"}
    att_dir = attempts_root / attempt_id

    if op == "StageInput":
        att_dir.mkdir(parents=True, exist_ok=True)
        rel = str(req.get("relPath", ""))
        data = base64.b64decode(str(req.get("contentB64", "")).encode("ascii"))
        dst = safe_rel(att_dir, rel)
        dst.parent.mkdir(parents=True, exist_ok=True)
        dst.write_bytes(data)
        return {"ok": True, "bytes": len(data), "sha256": hashlib.sha256(data).hexdigest()}

    if op == "Start":
        # 按 attempt_id 幂等：若已启动过（回执丢失重发）绝不双开，直接回既有状态
        id_file = att_dir / "identity.json"
        if id_file.is_file():
            existing = json.loads(id_file.read_text(encoding="utf-8"))
            return {"ok": True, "idempotentHit": True, "identity": existing}
        verify_private_lock_dir(lock_dir)
        att_dir.mkdir(parents=True, exist_ok=True)
        cmd = req.get("command") or []
        if not isinstance(cmd, list) or not cmd:
            return {"ok": False, "error": "empty command"}
        nonce = str(req.get("nonce", "n0"))
        log_path = att_dir / "workload.log"
        # 远端独立脱离 SSH 会话的子进程（断开全部 SSH 后继续存活）
        kwargs = {"cwd": str(att_dir), "stdin": subprocess.DEVNULL}
        if os.name == "posix":
            kwargs["start_new_session"] = True
        else:
            kwargs["creationflags"] = (
                getattr(subprocess, "CREATE_NEW_PROCESS_GROUP", 0)
                | getattr(subprocess, "DETACHED_PROCESS", 0)
                | getattr(subprocess, "CREATE_NO_WINDOW", 0)
            )
        with open(log_path, "ab") as lf:
            proc = subprocess.Popen(cmd, stdout=lf, stderr=lf, **kwargs)
        CHILDREN[attempt_id] = proc
        ident = {
            "attemptId": attempt_id,
            "nonce": nonce,
            "pid": proc.pid,
            "startedAtMs": int(time.time() * 1000),
            "trustTier": "node_reported",
        }
        tmp = att_dir / "identity.json.tmp"
        tmp.write_text(json.dumps(ident), encoding="utf-8")
        os.replace(tmp, id_file)
        return {"ok": True, "idempotentHit": False, "identity": ident}

    if op == "Observe":
        id_file = att_dir / "identity.json"
        if not id_file.is_file():
            return {"ok": True, "state": "never_started"}
        ident = json.loads(id_file.read_text(encoding="utf-8"))
        pid = int(ident.get("pid", 0))
        proc = CHILDREN.get(attempt_id)
        if proc is not None:
            code = proc.poll()
            return {"ok": True, "state": "running" if code is None else "exited",
                    "exitCode": code, "identity": ident}
        alive = False
        if pid > 0:
            try:
                os.kill(pid, 0)
                alive = True
            except OSError:
                alive = False
        return {"ok": True, "state": "running" if alive else "exited", "identity": ident}

    if op == "Stop":
        nonce = str(req.get("nonce", ""))
        stop_f = control_dir / f"stop-{attempt_id}-{nonce}"
        stop_f.write_text("stop\n", encoding="utf-8")
        id_file = att_dir / "identity.json"
        if id_file.is_file():
            ident = json.loads(id_file.read_text(encoding="utf-8"))
            pid = int(ident.get("pid", 0))
            if pid > 0:
                try:
                    os.kill(pid, signal.SIGTERM)
                except OSError:
                    pass
        return {"ok": True, "stopSignaled": True}

    if op == "FetchManifest":
        if not att_dir.is_dir():
            return {"ok": True, "files": [], "trustTier": "node_reported"}
        out = []
        total = 0
        if att_dir.is_symlink() or attempts_root.is_symlink():
            raise ValueError("symlink rejected")
        for p in att_dir.rglob("*"):
            if p.is_symlink() or not p.is_file():
                continue
            if len(out) >= MAX_MANIFEST_ITEMS:
                raise ValueError("manifest exceeds file limit")
            rel = p.relative_to(att_dir).as_posix()
            src = safe_rel(att_dir, rel)
            if total + src.stat().st_size > MAX_MANIFEST_BYTES:
                raise ValueError("manifest exceeds byte limit")
            raw = bounded_artifact(src)
            total += len(raw)
            if total > MAX_MANIFEST_BYTES:
                raise ValueError("manifest exceeds byte limit")
            out.append({"relPath": rel, "sizeBytes": len(raw), "sha256": hashlib.sha256(raw).hexdigest()})
        return {"ok": True, "files": sorted(out, key=lambda item: item["relPath"]), "trustTier": "node_reported"}

    if op == "FetchArtifact":
        rel = str(req.get("relPath", ""))
        src = safe_rel(att_dir, rel)
        raw = bounded_artifact(src)
        return {
            "ok": True,
            "relPath": rel,
            "sha256": hashlib.sha256(raw).hexdigest(),
            "contentB64": base64.b64encode(raw).decode("ascii"),
            "trustTier": "node_reported",
        }

    return {"ok": False, "error": "unreachable"}

def main():
    nonce = sys.argv[1] if len(sys.argv) > 1 else "none"
    state_root = pathlib.Path(sys.argv[2] if len(sys.argv) > 2 else ".").resolve()
    sys.stdout.write(f"MESA_READY {nonce} {PROTO_VER}\n")
    sys.stdout.flush()
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            req = json.loads(line)
            resp = handle_req(req, state_root)
        except Exception as exc:
            resp = {"ok": False, "error": str(exc)}
        sys.stdout.write(json.dumps(resp) + "\n")
        sys.stdout.flush()

if __name__ == "__main__":
    main()
"#;

/// 计算嵌入远端代理源码的固定 SHA-256 摘要（与远端校验严格钉死）
pub(crate) fn embedded_remote_agent_sha256() -> String {
    sha256_hex(EMBEDDED_REMOTE_AGENT_PY.as_bytes())
}

/// 过滤远端 `.bashrc` / MOTD / 欢迎横幅污染：
/// 仅在匹配到精确哨兵行 `MESA_READY <nonce> <proto_ver>` 后才解析后续 JSON 响应行（过 R20）。
pub(crate) fn parse_sentinel_and_responses(
    raw_stdout: &str,
    expected_nonce: &str,
) -> Result<Vec<serde_json::Value>, String> {
    let sentinel = format!("MESA_READY {expected_nonce} {REMOTE_AGENT_PROTOCOL_VERSION}");
    let mut found_sentinel = false;
    let mut responses = Vec::new();
    for line in raw_stdout.lines() {
        let trimmed = line.trim();
        if !found_sentinel {
            if trimmed == sentinel {
                found_sentinel = true;
            }
            continue;
        }
        if trimmed.is_empty() {
            continue;
        }
        let val: serde_json::Value = serde_json::from_str(trimmed)
            .map_err(|e| format!("哨兵行后的远端代理 JSON 响应非法: {e}"))?;
        responses.push(val);
    }
    if !found_sentinel {
        return Err(format!(
            "远端输出缺少匹配的哨兵握手行（期望 `{sentinel}`），可能存在认证失败、环境污染或伪造响应"
        ));
    }
    Ok(responses)
}

/// 校验远端拉回文件的相对路径安全性：
/// 拒绝 `..`、绝对路径、UNC `\\`、Windows 备用数据流 `:`、`.git`、控制字符与大小写碰撞。
pub(crate) fn validate_remote_inbox_rel_path(rel: &str) -> Result<String, String> {
    if rel.contains('\0') || rel.chars().any(|c| c.is_control()) {
        return Err(format!("远端路径包含非法控制字符：{rel:?}"));
    }
    if rel.starts_with("\\\\") || rel.starts_with("//") || rel.starts_with('/') {
        return Err(format!("远端路径禁止绝对路径或 UNC 路径：{rel}"));
    }
    if rel.contains(':') {
        return Err(format!("远端路径禁止盘符或 Windows 备用数据流（ADS）：{rel}"));
    }
    let clean = rel.trim().replace('\\', "/");
    if clean.is_empty() {
        return Err("远端路径为空".into());
    }
    let p = Path::new(&clean);
    let mut first_seg: Option<String> = None;
    for c in p.components() {
        match c {
            Component::Normal(seg) => {
                let s = seg.to_string_lossy().into_owned();
                if s.is_empty() || s == "." || s == ".." {
                    return Err(format!("远端路径含非法段：{rel}"));
                }
                if first_seg.is_none() {
                    first_seg = Some(s.to_ascii_lowercase());
                }
            }
            _ => return Err(format!("远端路径禁止越界或特殊段：{rel}")),
        }
    }
    if first_seg.as_deref() == Some(".git") {
        return Err("安全拦截：远端产物禁止包含 .git 目录".into());
    }
    Ok(clean)
}

/// 将远端节点拉回的产物写入隔离区 `ccode/remote-inbox/<run_id>/`（绝不直接写主工作区）：
/// - 任何路径遍历、ADS、`.git` 或大小写碰撞立即整批拒绝；
/// - 无论远端是否自报 `"mesa_verified"` 或 `"PASS"`，一律降级并钳制在 `NodeReported`（`can_enter_signoff = false`），
///   必须由本机独立调用 `reverify_remote_inbox_locally` 后才可升级为 `MesaReverified`！
pub(crate) fn ingest_remote_artifacts_to_inbox(
    inbox_root: &Path,
    run_id: &str,
    attempt_id: &str,
    node_id: &str,
    artifacts: &[IncomingRemoteArtifact],
) -> Result<RemoteInboxRecord, String> {
    let safe_run: String = run_id
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_'))
        .collect();
    if safe_run.is_empty() {
        return Err("run_id 非法".into());
    }

    // 先做全批路径与大小写碰撞预检，任一违规写盘前直接拒绝（0 脏文件落盘）
    let mut seen_lower: HashSet<String> = HashSet::new();
    let mut validated: Vec<(String, &IncomingRemoteArtifact)> = Vec::with_capacity(artifacts.len());
    let mut forged_claim_downgraded = false;

    for art in artifacts {
        let clean = validate_remote_inbox_rel_path(&art.rel_path)?;
        let fold = clean.to_ascii_lowercase();
        if !seen_lower.insert(fold) {
            return Err(format!("安全拦截：远端产物存在大小写碰撞路径「{clean}」"));
        }
        if let Some(claim) = art.claimed_trust.as_deref() {
            if claim.eq_ignore_ascii_case("mesa_verified")
                || claim.eq_ignore_ascii_case("mesa_reverified")
            {
                forged_claim_downgraded = true;
            }
        }
        validated.push((clean, art));
    }

    let inbox_dir = inbox_root.join(&safe_run);
    fs::create_dir_all(&inbox_dir).map_err(|e| format!("创建 remote-inbox 失败: {e}"))?;

    let mut files = BTreeMap::new();
    for (clean, art) in validated {
        let actual_sha = sha256_hex(&art.bytes);
        if !art.claimed_sha256.trim().is_empty() && actual_sha != art.claimed_sha256.trim() {
            return Err(format!("远端产物「{clean}」传输哈希不匹配（防损坏/篡改）"));
        }
        let dst = inbox_dir.join(&clean);
        if let Some(p) = dst.parent() {
            fs::create_dir_all(p).map_err(|e| e.to_string())?;
        }
        let mut f = File::create(&dst).map_err(|e| format!("写入隔离区失败（{clean}）: {e}"))?;
        f.write_all(&art.bytes).map_err(|e| e.to_string())?;
        files.insert(clean, actual_sha);
    }

    let record = RemoteInboxRecord {
        run_id: safe_run,
        attempt_id: attempt_id.to_string(),
        node_id: node_id.to_string(),
        inbox_dir: inbox_dir.to_string_lossy().into_owned(),
        // 远端回执最高只到 NodeReported，绝不可直接进签字台
        trust_tier: RemoteTrustTier::NodeReported,
        verification_scope: "remote_transport_sha256_only_pending_local_reverify".into(),
        can_enter_signoff: false,
        files,
        forged_claim_downgraded,
        ingested_at: Utc::now().to_rfc3339(),
    };
    write_json_atomic(&inbox_dir.join("remote_inbox_receipt.json"), &record)?;
    Ok(record)
}

/// 本机在隔离区 `remote-inbox/<run_id>/` 上重跑独立哈希与结构复核，明确记录 `verification_scope` 后才允许升级为 `MesaReverified`。
pub(crate) fn reverify_remote_inbox_locally(
    inbox_dir: &Path,
    verification_scope: &str,
) -> Result<RemoteInboxRecord, String> {
    let rec_path = inbox_dir.join("remote_inbox_receipt.json");
    let raw = fs::read_to_string(&rec_path).map_err(|e| format!("读取远端回收记录失败: {e}"))?;
    let mut rec: RemoteInboxRecord =
        serde_json::from_str(&raw).map_err(|e| format!("解析远端回收记录失败: {e}"))?;

    for (rel, expected_sha) in &rec.files {
        let clean = validate_remote_inbox_rel_path(rel)?;
        let p = inbox_dir.join(&clean);
        let meta = fs::symlink_metadata(&p).map_err(|e| format!("复核文件丢失（{clean}）: {e}"))?;
        if meta.file_type().is_symlink() || !meta.file_type().is_file() {
            return Err(format!("复核发现非法文件类型（{clean}）"));
        }
        let bytes = fs::read(&p).map_err(|e| e.to_string())?;
        if sha256_hex(&bytes) != *expected_sha {
            return Err(format!("隔离区文件「{clean}」复核哈希不一致"));
        }
    }

    rec.trust_tier = RemoteTrustTier::MesaReverified;
    rec.verification_scope = if verification_scope.trim().is_empty() {
        "local_sha256_and_isolation_reverified".into()
    } else {
        verification_scope.trim().to_string()
    };
    rec.can_enter_signoff = true;
    write_json_atomic(&rec_path, &rec)?;
    Ok(rec)
}

pub(crate) fn default_remote_inbox_root() -> Result<PathBuf, String> {
    Ok(hostjob_root_dir()?.join("remote-inbox"))
}
