//! 本地离线语音识别（按需下载 `sherpa-onnx` 运行时 + `SenseVoice-Small INT8` 模型）。
//!
//! 设计要点：
//! - 零安装包膨胀：模型（~226 MB）与静态运行时（~29–61 MB）只在用户点击下载后落入
//!   `ccode_home/speech/`（遵循用户「数据与存储」盘符选择）；
//! - 零 Python / ffmpeg 依赖：运行时为官方预编译 `sherpa-onnx-offline` 可执行文件，
//!   下载压缩包严格校验 SHA-256，模型两件套优先走 `hf-mirror.com` 失败回落 `huggingface.co`；
//! - 隐私与安全：音频仅在本机识别，临时 WAV 通过 `TempFileGuard` 立即删除；
//!   下载、删除与推理全部 `async fn` + 流式/后台线程，绝不阻塞主线程或 PTY 输出。

use base64::Engine as _;
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::fs::{self, File};
use std::io::{BufWriter, Read, Write};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};
use tauri::Emitter;

pub const SHERPA_VERSION: &str = "v2.0.4";
pub const MODEL_ID: &str = "sense-voice-int8-2025-09-09";
pub const MODEL_LABEL: &str = "SenseVoice-Small (INT8)";
const MODEL_REPO: &str = "csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8-2025-09-09";
const MODEL_ONNX_NAME: &str = "model.int8.onnx";
const MODEL_ONNX_BYTES: u64 = 237_115_547;
const MODEL_TOKENS_NAME: &str = "tokens.txt";
const MODEL_TOKENS_BYTES: u64 = 315_894;
const MAX_WAV_BYTES: usize = 20 * 1024 * 1024;
const INFER_TIMEOUT: Duration = Duration::from_secs(90);
const PROGRESS_EVENT: &str = "local-speech-progress";

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct RuntimeAsset {
    pub file_name: &'static str,
    pub approx_bytes: u64,
    pub sha256: &'static str,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalSpeechProgressDto {
    pub phase: String,
    pub message: String,
    pub downloaded_bytes: u64,
    pub total_bytes: u64,
    pub percent: u8,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalSpeechStatusDto {
    pub supported: bool,
    pub ready: bool,
    pub runtime_ready: bool,
    pub model_ready: bool,
    pub model_label: String,
    pub runtime_version: String,
    pub download_bytes: u64,
    pub installed_bytes: u64,
    pub install_dir: String,
    pub downloading: bool,
    pub progress: Option<LocalSpeechProgressDto>,
    pub last_error: Option<String>,
}

#[derive(Default)]
struct DownloadState {
    active: bool,
    progress: Option<LocalSpeechProgressDto>,
    last_error: Option<String>,
}

fn download_state() -> &'static Mutex<DownloadState> {
    static STATE: OnceLock<Mutex<DownloadState>> = OnceLock::new();
    STATE.get_or_init(|| Mutex::new(DownloadState::default()))
}

static CANCEL_FLAG: AtomicBool = AtomicBool::new(false);

/// 按平台返回固定的 `sherpa-onnx` 预编译共享库归档与 SHA-256（来自 GitHub Release 官方摘要）。
pub(crate) fn runtime_asset_for(os: &str, arch: &str) -> Option<RuntimeAsset> {
    match (os, arch) {
        ("windows", "x86_64") => Some(RuntimeAsset {
            file_name: "sherpa-onnx-v2.0.4-win-x64-shared-MT-Release-no-tts.tar.bz2",
            approx_bytes: 32_400_000,
            sha256: "156c0bc9d11c2e487988af145b1884e52b407930e4fbe5f0ff16fb65c7a639a8",
        }),
        ("windows", "aarch64") => Some(RuntimeAsset {
            file_name: "sherpa-onnx-v2.0.4-win-arm64-shared-MT-Release-no-tts.tar.bz2",
            approx_bytes: 30_500_000,
            sha256: "ccf41308d53f7ffea7b17a8c41d8e0022b81be7500f80ed53b5bc01659414912",
        }),
        ("macos", "aarch64" | "x86_64") => Some(RuntimeAsset {
            file_name: "sherpa-onnx-v2.0.4-osx-universal2-shared-no-tts.tar.bz2",
            approx_bytes: 64_000_000,
            sha256: "45b7e718e7cc33421b1f19351578b8fbe74badc7672e58eb1f61314254c93a0d",
        }),
        ("linux", "x86_64") => Some(RuntimeAsset {
            file_name: "sherpa-onnx-v2.0.4-linux-x64-shared-no-tts.tar.bz2",
            approx_bytes: 41_800_000,
            sha256: "cfcec5d93bf52bd3d4653fe766a6cf6018ca2986563a4245617b9353c1eb1327",
        }),
        ("linux", "aarch64") => Some(RuntimeAsset {
            file_name: "sherpa-onnx-v2.0.4-linux-aarch64-shared-cpu.tar.bz2",
            approx_bytes: 43_800_000,
            sha256: "e17a7c8a8871863f7d6ea5521d33b1ac9700dbf5ee131772834fbe17a1eced4e",
        }),
        _ => None,
    }
}

fn current_runtime_asset() -> Option<RuntimeAsset> {
    runtime_asset_for(std::env::consts::OS, std::env::consts::ARCH)
}

fn speech_root() -> Result<PathBuf, String> {
    Ok(crate::ccode_home::current()?.join("speech"))
}

fn runtime_dir(root: &Path) -> PathBuf {
    root.join("runtime").join(SHERPA_VERSION)
}

fn model_dir(root: &Path) -> PathBuf {
    root.join("models").join(MODEL_ID)
}

fn bin_file_name() -> &'static str {
    if cfg!(windows) {
        "sherpa-onnx-offline.exe"
    } else {
        "sherpa-onnx-offline"
    }
}

/// 在解压目录（最多 2 层）中定位 `sherpa-onnx-offline[.exe]`。
fn find_runtime_bin(base: &Path) -> Option<PathBuf> {
    let target = bin_file_name();
    let direct = base.join("bin").join(target);
    if direct.is_file() {
        return Some(direct);
    }
    let root_bin = base.join(target);
    if root_bin.is_file() {
        return Some(root_bin);
    }
    for entry in fs::read_dir(base).ok()?.flatten() {
        let p = entry.path();
        if !p.is_dir() {
            continue;
        }
        let nested = p.join("bin").join(target);
        if nested.is_file() {
            return Some(nested);
        }
        let nested_root = p.join(target);
        if nested_root.is_file() {
            return Some(nested_root);
        }
    }
    None
}

fn model_files_ready(dir: &Path) -> bool {
    let onnx = dir.join(MODEL_ONNX_NAME);
    let tokens = dir.join(MODEL_TOKENS_NAME);
    onnx.metadata().is_ok_and(|m| m.is_file() && m.len() >= MODEL_ONNX_BYTES / 2)
        && tokens.metadata().is_ok_and(|m| m.is_file() && m.len() >= 1024)
}

fn dir_size(path: &Path) -> u64 {
    let Ok(meta) = fs::metadata(path) else {
        return 0;
    };
    if meta.is_file() {
        return meta.len();
    }
    let Ok(entries) = fs::read_dir(path) else {
        return 0;
    };
    entries
        .flatten()
        .map(|e| dir_size(&e.path()))
        .sum()
}

fn build_status(root: &Path) -> LocalSpeechStatusDto {
    let asset = current_runtime_asset();
    let rt_dir = runtime_dir(root);
    let mdl_dir = model_dir(root);
    let runtime_ready = find_runtime_bin(&rt_dir).is_some();
    let model_ready = model_files_ready(&mdl_dir);
    let installed_bytes = dir_size(&rt_dir).saturating_add(dir_size(&mdl_dir));
    let download_bytes = asset
        .as_ref()
        .map_or(0, |a| a.approx_bytes)
        .saturating_add(MODEL_ONNX_BYTES + MODEL_TOKENS_BYTES);
    let st = download_state().lock().unwrap_or_else(|e| e.into_inner());
    LocalSpeechStatusDto {
        supported: asset.is_some(),
        ready: runtime_ready && model_ready,
        runtime_ready,
        model_ready,
        model_label: MODEL_LABEL.to_string(),
        runtime_version: SHERPA_VERSION.to_string(),
        download_bytes,
        installed_bytes,
        install_dir: root.to_string_lossy().into_owned(),
        downloading: st.active,
        progress: st.progress.clone(),
        last_error: st.last_error.clone(),
    }
}

fn emit_progress(app: &tauri::AppHandle, dto: LocalSpeechProgressDto) {
    {
        let mut st = download_state().lock().unwrap_or_else(|e| e.into_inner());
        st.progress = Some(dto.clone());
    }
    let _ = app.emit(PROGRESS_EVENT, dto);
}

fn validate_wav_header(bytes: &[u8]) -> Result<(), String> {
    if bytes.len() < 44 {
        return Err("录音数据过短，未检测到有效音频".into());
    }
    if bytes.len() > MAX_WAV_BYTES {
        return Err("单次录音超过 20 MB 上限，请分段口述".into());
    }
    if &bytes[0..4] != b"RIFF" || &bytes[8..12] != b"WAVE" {
        return Err("音频格式无效（需要 16kHz 单声道 WAV）".into());
    }
    Ok(())
}

fn sanitize_language(raw: Option<&str>) -> &'static str {
    match raw.map(str::trim).unwrap_or("auto") {
        "zh" => "zh",
        "en" => "en",
        "ja" => "ja",
        "ko" => "ko",
        "yue" => "yue",
        _ => "auto",
    }
}

fn strip_sense_voice_tags(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    let mut rest = raw;
    while let Some(start) = rest.find("<|") {
        out.push_str(&rest[..start]);
        if let Some(end) = rest[start + 2..].find("|>") {
            rest = &rest[start + 2 + end + 2..];
        } else {
            out.push_str(&rest[start..]);
            rest = "";
            break;
        }
    }
    out.push_str(rest);
    out.trim().to_string()
}

/// 解析 `sherpa-onnx-offline` 的输出（兼容其把 JSON 打到 stdout 或 stderr 的构建差异）。
pub(crate) fn parse_sherpa_output(stdout: &str, stderr: &str) -> Result<String, String> {
    for src in [stdout, stderr] {
        for line in src.lines().rev() {
            let trimmed = line.trim();
            if !trimmed.starts_with('{') || !trimmed.ends_with('}') {
                continue;
            }
            if let Ok(val) = serde_json::from_str::<serde_json::Value>(trimmed) {
                if let Some(text) = val.get("text").and_then(|v| v.as_str()) {
                    return Ok(strip_sense_voice_tags(text));
                }
            }
        }
    }
    let combined = format!("{stdout}\n{stderr}");
    if let Some(start) = combined.rfind('{') {
        if let Some(end) = combined[start..].find('}') {
            let slice = &combined[start..=start + end];
            if let Ok(val) = serde_json::from_str::<serde_json::Value>(slice) {
                if let Some(text) = val.get("text").and_then(|v| v.as_str()) {
                    return Ok(strip_sense_voice_tags(text));
                }
            }
        }
    }
    Err("本地语音识别未返回有效文字结果".into())
}

fn sha256_file_hex(path: &Path) -> Result<String, String> {
    let mut f = File::open(path).map_err(|e| format!("读取下载文件失败: {e}"))?;
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 64 * 1024];
    loop {
        let n = f.read(&mut buf).map_err(|e| format!("校验下载文件失败: {e}"))?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    Ok(format!("{:x}", hasher.finalize()))
}

fn model_urls(file_name: &str) -> [String; 2] {
    [
        format!("https://hf-mirror.com/{MODEL_REPO}/resolve/main/{file_name}"),
        format!("https://huggingface.co/{MODEL_REPO}/resolve/main/{file_name}"),
    ]
}

fn runtime_url(asset: &RuntimeAsset) -> String {
    format!(
        "https://github.com/k2-fsa/sherpa-onnx/releases/download/{SHERPA_VERSION}/{}",
        asset.file_name
    )
}

async fn download_to_file_with_fallback(
    app: &tauri::AppHandle,
    urls: &[String],
    dest: &Path,
    phase: &str,
    label: &str,
    offset_bytes: u64,
    grand_total: u64,
    expected_bytes: u64,
) -> Result<u64, String> {
    let parent = dest.parent().ok_or("无效下载路径")?;
    fs::create_dir_all(parent).map_err(|e| format!("创建目录失败: {e}"))?;
    let part = dest.with_extension("part");
    let client = crate::net::client(crate::net::Route::Outbound, Some(Duration::from_secs(30 * 60)))?;
    let mut last_err = String::new();

    for url in urls {
        if CANCEL_FLAG.load(Ordering::SeqCst) {
            let _ = fs::remove_file(&part);
            return Err("已取消下载".into());
        }
        let resp = match client.get(url).send().await {
            Ok(r) if r.status().is_success() => r,
            Ok(r) => {
                last_err = format!("下载失败（HTTP {}）：{url}", r.status());
                continue;
            }
            Err(e) => {
                last_err = format!("下载失败：{e}");
                continue;
            }
        };
        let file_total = resp.content_length().unwrap_or(expected_bytes);
        let file = File::create(&part).map_err(|e| format!("创建临时文件失败: {e}"))?;
        let mut writer = BufWriter::new(file);
        let mut downloaded = 0u64;
        let mut last_emit = Instant::now() - Duration::from_secs(1);
        let mut resp = resp;
        let mut chunk_err = None;

        loop {
            if CANCEL_FLAG.load(Ordering::SeqCst) {
                drop(writer);
                let _ = fs::remove_file(&part);
                return Err("已取消下载".into());
            }
            match resp.chunk().await {
                Ok(Some(chunk)) => {
                    if let Err(e) = writer.write_all(&chunk) {
                        chunk_err = Some(format!("写入下载文件失败: {e}"));
                        break;
                    }
                    downloaded += chunk.len() as u64;
                    if last_emit.elapsed() >= Duration::from_millis(200) {
                        last_emit = Instant::now();
                        let cur = offset_bytes.saturating_add(downloaded);
                        let denom = grand_total.max(offset_bytes.saturating_add(file_total)).max(1);
                        let pct = ((cur as f64 / denom as f64) * 100.0).min(99.0) as u8;
                        emit_progress(
                            app,
                            LocalSpeechProgressDto {
                                phase: phase.to_string(),
                                message: format!("正在下载{label}…"),
                                downloaded_bytes: cur,
                                total_bytes: denom,
                                percent: pct,
                            },
                        );
                    }
                }
                Ok(None) => break,
                Err(e) => {
                    chunk_err = Some(format!("下载中断：{e}"));
                    break;
                }
            }
        }
        if let Some(err) = chunk_err {
            drop(writer);
            let _ = fs::remove_file(&part);
            last_err = err;
            continue;
        }
        writer.flush().map_err(|e| format!("落盘失败: {e}"))?;
        drop(writer);
        if dest.exists() {
            let _ = fs::remove_file(dest);
        }
        fs::rename(&part, dest).map_err(|e| format!("保存下载文件失败: {e}"))?;
        return Ok(downloaded);
    }

    Err(if last_err.is_empty() {
        format!("下载{label}失败")
    } else {
        last_err
    })
}

fn system_tar_program() -> PathBuf {
    #[cfg(windows)]
    {
        if let Ok(sys_root) = std::env::var("SystemRoot") {
            let sys_tar = PathBuf::from(sys_root).join("System32").join("tar.exe");
            if sys_tar.is_file() {
                return sys_tar;
            }
        }
    }
    PathBuf::from("tar")
}

fn extract_runtime_archive(archive: &Path, dest: &Path) -> Result<(), String> {
    if dest.exists() {
        let _ = fs::remove_dir_all(dest);
    }
    fs::create_dir_all(dest).map_err(|e| format!("创建运行时目录失败: {e}"))?;
    let out = crate::process::background_command(system_tar_program())
        .args(["-xjf"])
        .arg(archive)
        .arg("-C")
        .arg(dest)
        .output()
        .map_err(|e| format!("调用 tar 解压失败: {e}"))?;
    if !out.status.success() {
        let stderr = String::from_utf8_lossy(&out.stderr);
        return Err(format!("解压运行时失败: {}", stderr.trim()));
    }
    let bin = find_runtime_bin(dest).ok_or("解压后未找到 sherpa-onnx-offline 可执行文件")?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if let Ok(meta) = fs::metadata(&bin) {
            let mut perms = meta.permissions();
            perms.set_mode(perms.mode() | 0o755);
            let _ = fs::set_permissions(&bin, perms);
        }
    }
    #[cfg(not(unix))]
    let _ = bin;
    Ok(())
}

struct TempFileGuard(PathBuf);
impl Drop for TempFileGuard {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.0);
    }
}

struct DownloadActiveGuard;
impl Drop for DownloadActiveGuard {
    fn drop(&mut self) {
        let mut st = download_state().lock().unwrap_or_else(|e| e.into_inner());
        st.active = false;
    }
}

#[tauri::command]
pub async fn local_speech_status() -> Result<LocalSpeechStatusDto, String> {
    tauri::async_runtime::spawn_blocking(|| {
        let root = speech_root()?;
        Ok(build_status(&root))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub fn local_speech_cancel() {
    CANCEL_FLAG.store(true, Ordering::SeqCst);
}

#[tauri::command]
pub async fn local_speech_remove() -> Result<LocalSpeechStatusDto, String> {
    tauri::async_runtime::spawn_blocking(|| {
        if download_state().lock().unwrap_or_else(|e| e.into_inner()).active {
            return Err("正在下载中，请先取消下载后再移除".into());
        }
        let root = speech_root()?;
        for sub in ["runtime", "models", "tmp"] {
            let p = root.join(sub);
            if p.exists() {
                fs::remove_dir_all(&p).map_err(|e| format!("移除本地语音文件失败: {e}"))?;
            }
        }
        let mut st = download_state().lock().unwrap_or_else(|e| e.into_inner());
        st.progress = None;
        st.last_error = None;
        drop(st);
        Ok(build_status(&root))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn local_speech_download(app: tauri::AppHandle) -> Result<LocalSpeechStatusDto, String> {
    let asset = current_runtime_asset().ok_or("当前系统架构暂不支持内置本地语音模型")?;
    let root = speech_root()?;
    {
        let mut st = download_state().lock().unwrap_or_else(|e| e.into_inner());
        if st.active {
            return Err("本地语音模型正在下载中".into());
        }
        st.active = true;
        st.last_error = None;
        st.progress = None;
    }
    CANCEL_FLAG.store(false, Ordering::SeqCst);
    let _active_guard = DownloadActiveGuard;

    let res: Result<(), String> = async {
        let rt_dir = runtime_dir(&root);
        let mdl_dir = model_dir(&root);
        let need_rt = find_runtime_bin(&rt_dir).is_none();
        let need_onnx = !mdl_dir
            .join(MODEL_ONNX_NAME)
            .metadata()
            .is_ok_and(|m| m.is_file() && m.len() >= MODEL_ONNX_BYTES / 2);
        let need_tokens = !mdl_dir
            .join(MODEL_TOKENS_NAME)
            .metadata()
            .is_ok_and(|m| m.is_file() && m.len() >= 1024);

        let grand_total = (if need_rt { asset.approx_bytes } else { 0 })
            + (if need_onnx { MODEL_ONNX_BYTES } else { 0 })
            + (if need_tokens { MODEL_TOKENS_BYTES } else { 0 });
        let mut done = 0u64;

        if need_rt {
            let tmp_dir = root.join("tmp");
            fs::create_dir_all(&tmp_dir).map_err(|e| format!("创建临时目录失败: {e}"))?;
            let archive_path = tmp_dir.join(asset.file_name);
            let _archive_guard = TempFileGuard(archive_path.clone());
            let got = download_to_file_with_fallback(
                &app,
                &[runtime_url(&asset)],
                &archive_path,
                "runtime",
                "语音识别运行时",
                done,
                grand_total,
                asset.approx_bytes,
            )
            .await?;
            done = done.saturating_add(got);

            emit_progress(
                &app,
                LocalSpeechProgressDto {
                    phase: "verify".into(),
                    message: "正在校验并解压语音识别运行时…".into(),
                    downloaded_bytes: done,
                    total_bytes: grand_total.max(done),
                    percent: ((done as f64 / grand_total.max(done).max(1) as f64) * 100.0).min(99.0) as u8,
                },
            );
            let archive_chk = archive_path.clone();
            let rt_target = rt_dir.clone();
            let expected_sha = asset.sha256;
            tauri::async_runtime::spawn_blocking(move || {
                let actual = sha256_file_hex(&archive_chk)?;
                if !actual.eq_ignore_ascii_case(expected_sha) {
                    return Err(format!("运行时校验失败（期望 {expected_sha}，实际 {actual}）"));
                }
                extract_runtime_archive(&archive_chk, &rt_target)
            })
            .await
            .map_err(|e| e.to_string())??;
        }

        fs::create_dir_all(&mdl_dir).map_err(|e| format!("创建模型目录失败: {e}"))?;
        if need_tokens {
            let got = download_to_file_with_fallback(
                &app,
                &model_urls(MODEL_TOKENS_NAME),
                &mdl_dir.join(MODEL_TOKENS_NAME),
                "model",
                "词表",
                done,
                grand_total,
                MODEL_TOKENS_BYTES,
            )
            .await?;
            done = done.saturating_add(got);
        }
        if need_onnx {
            let got = download_to_file_with_fallback(
                &app,
                &model_urls(MODEL_ONNX_NAME),
                &mdl_dir.join(MODEL_ONNX_NAME),
                "model",
                MODEL_LABEL,
                done,
                grand_total,
                MODEL_ONNX_BYTES,
            )
            .await?;
            done = done.saturating_add(got);
        }

        emit_progress(
            &app,
            LocalSpeechProgressDto {
                phase: "done".into(),
                message: "本地语音模型已就绪".into(),
                downloaded_bytes: done,
                total_bytes: done.max(grand_total),
                percent: 100,
            },
        );
        Ok(())
    }
    .await;

    if let Err(ref e) = res {
        let mut st = download_state().lock().unwrap_or_else(|e| e.into_inner());
        st.last_error = Some(e.clone());
    }
    res?;
    Ok(build_status(&root))
}

#[tauri::command]
pub async fn local_speech_transcribe(
    wav_base64: String,
    language: Option<String>,
) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let wav_bytes = base64::engine::general_purpose::STANDARD
            .decode(wav_base64.trim())
            .map_err(|e| format!("解码录音数据失败: {e}"))?;
        validate_wav_header(&wav_bytes)?;

        let root = speech_root()?;
        let rt_dir = runtime_dir(&root);
        let mdl_dir = model_dir(&root);
        let bin = find_runtime_bin(&rt_dir).ok_or("本地语音识别运行时未安装，请先到设置下载")?;
        if !model_files_ready(&mdl_dir) {
            return Err("本地语音模型未就绪，请先到设置下载".into());
        }

        let tmp_dir = root.join("tmp");
        fs::create_dir_all(&tmp_dir).map_err(|e| format!("创建临时录音目录失败: {e}"))?;
        let wav_path = tmp_dir.join(format!("dictate-{}.wav", uuid::Uuid::new_v4()));
        let _wav_guard = TempFileGuard(wav_path.clone());
        fs::write(&wav_path, &wav_bytes).map_err(|e| format!("写入临时录音失败: {e}"))?;

        let threads = std::thread::available_parallelism()
            .map(|n| n.get().clamp(2, 4))
            .unwrap_or(2);
        let mut cmd = crate::process::background_command(&bin);
        cmd.arg(format!("--sense-voice-model={}", mdl_dir.join(MODEL_ONNX_NAME).display()))
            .arg(format!("--sense-voice-language={}", sanitize_language(language.as_deref())))
            .arg("--sense-voice-use-itn=1")
            .arg(format!("--tokens={}", mdl_dir.join(MODEL_TOKENS_NAME).display()))
            .arg(format!("--num-threads={threads}"))
            .arg(&wav_path)
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        if let Some(bin_parent) = bin.parent() {
            cmd.current_dir(bin_parent);
            if let Some(lib_dir) = bin_parent.parent().map(|p| p.join("lib")) {
                if lib_dir.is_dir() {
                    #[cfg(target_os = "linux")]
                    cmd.env("LD_LIBRARY_PATH", &lib_dir);
                    #[cfg(target_os = "macos")]
                    cmd.env("DYLD_LIBRARY_PATH", &lib_dir);
                }
            }
        }

        let mut child = cmd.spawn().map_err(|e| format!("启动本地语音识别失败: {e}"))?;
        let pid = child.id();
        let out_pipe = child.stdout.take();
        let err_pipe = child.stderr.take();
        let out_handle = std::thread::spawn(move || {
            let mut buf = Vec::new();
            if let Some(mut r) = out_pipe {
                let _ = r.read_to_end(&mut buf);
            }
            buf
        });
        let err_handle = std::thread::spawn(move || {
            let mut buf = Vec::new();
            if let Some(mut r) = err_pipe {
                let _ = r.read_to_end(&mut buf);
            }
            buf
        });
        let deadline = Instant::now() + INFER_TIMEOUT;
        let status = loop {
            match child.try_wait() {
                Ok(Some(st)) => break st,
                Ok(None) if Instant::now() < deadline => {
                    std::thread::sleep(Duration::from_millis(50));
                }
                Ok(None) => {
                    crate::pty::kill_process_tree(pid);
                    let _ = child.wait();
                    let _ = out_handle.join();
                    let _ = err_handle.join();
                    return Err("本地语音识别超时（超过 90 秒）".into());
                }
                Err(e) => {
                    let _ = out_handle.join();
                    let _ = err_handle.join();
                    return Err(format!("等待本地语音识别失败: {e}"));
                }
            }
        };
        let stdout_bytes = out_handle.join().unwrap_or_default();
        let stderr_bytes = err_handle.join().unwrap_or_default();
        let stdout = String::from_utf8_lossy(&stdout_bytes);
        let stderr = String::from_utf8_lossy(&stderr_bytes);
        if !status.success() {
            return Err(format!("本地语音识别失败：{}", stderr.trim()));
        }
        parse_sherpa_output(&stdout, &stderr)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn runtime_asset_table_covers_supported_desktop_targets() {
        for (os, arch) in [
            ("windows", "x86_64"),
            ("windows", "aarch64"),
            ("macos", "aarch64"),
            ("macos", "x86_64"),
            ("linux", "x86_64"),
            ("linux", "aarch64"),
        ] {
            let asset = runtime_asset_for(os, arch).expect("target should be supported");
            assert!(asset.file_name.ends_with(".tar.bz2"));
            assert_eq!(asset.sha256.len(), 64);
        }
        assert!(runtime_asset_for("freebsd", "x86_64").is_none());
    }

    #[test]
    fn parse_sherpa_output_handles_stdout_stderr_and_tags() {
        let json = r#"{"lang":"<|zh|>","emotion":"<|NEUTRAL|>","event":"<|Speech|>","text":"<|zh|><|withitn|>帮我看一下这个报错。"}"#;
        assert_eq!(
            parse_sherpa_output(json, "").unwrap(),
            "帮我看一下这个报错。"
        );
        assert_eq!(
            parse_sherpa_output("loading...\n", &format!("log\n{json}\ndone")).unwrap(),
            "帮我看一下这个报错。"
        );
        assert!(parse_sherpa_output("no json", "err").is_err());
    }

    #[test]
    fn validate_wav_header_checks_magic_and_size() {
        assert!(validate_wav_header(&[]).is_err());
        let mut fake = vec![0u8; 44];
        fake[0..4].copy_from_slice(b"RIFF");
        fake[8..12].copy_from_slice(b"WAVE");
        assert!(validate_wav_header(&fake).is_ok());
        fake[8..12].copy_from_slice(b"NOPE");
        assert!(validate_wav_header(&fake).is_err());
    }

    #[test]
    fn sanitize_language_whitelists_known_codes() {
        assert_eq!(sanitize_language(Some("zh")), "zh");
        assert_eq!(sanitize_language(Some("en")), "en");
        assert_eq!(sanitize_language(Some("bad;--flag")), "auto");
        assert_eq!(sanitize_language(None), "auto");
    }
}
