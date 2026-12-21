//! 本地离线语音识别（按需下载共享 `sherpa-onnx` 运行时 + 三档模型自选）。
//!
//! 档位（运行时只需下载一次，切换已下载模型即时生效）：
//! - 轻量：`Whisper Tiny (INT8)`（~99 MB）——老机器 / 磁盘紧张 / 超快响应；
//! - 标准（默认推荐）：`SenseVoice-Small (INT8)`（~226 MB）——中英混说、自动标点、CPU 速度最快；
//! - 质量最好：`Whisper Large-v3-Turbo (INT8)`（~989 MB）——长段英文与专业术语准确率最高。
//!
//! 全部文件落盘 `ccode_home/speech/`（遵循用户「数据与存储」盘符选择）；
//! 运行时归档严格校验官方 SHA-256，模型优先走 `hf-mirror.com` 失败回落 `huggingface.co`；
//! 音频全程本机识别，临时 WAV 通过 `TempFileGuard` 立即删除。

use base64::Engine as _;
use serde::{Deserialize, Serialize};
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
pub const DEFAULT_MODEL_ID: &str = "sense-voice-int8-2025-09-09";
const CONFIG_FILE: &str = "config.json";
const MAX_WAV_BYTES: usize = 20 * 1024 * 1024;
const INFER_TIMEOUT: Duration = Duration::from_secs(90);
const PROGRESS_EVENT: &str = "local-speech-progress";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum ModelArch {
    SenseVoice,
    Whisper,
}

#[derive(Debug, Clone, Copy)]
pub(crate) struct ModelFileSpec {
    pub name: &'static str,
    pub bytes: u64,
}

#[derive(Debug, Clone, Copy)]
pub(crate) struct ModelSpec {
    pub id: &'static str,
    pub tier: &'static str,
    pub label: &'static str,
    pub summary: &'static str,
    pub arch: ModelArch,
    pub repo: &'static str,
    pub recommended: bool,
    pub files: &'static [ModelFileSpec],
}

const SENSE_VOICE_FILES: &[ModelFileSpec] = &[
    ModelFileSpec { name: "tokens.txt", bytes: 315_894 },
    ModelFileSpec { name: "model.int8.onnx", bytes: 237_115_547 },
];

const WHISPER_TINY_FILES: &[ModelFileSpec] = &[
    ModelFileSpec { name: "tiny-tokens.txt", bytes: 816_730 },
    ModelFileSpec { name: "tiny-encoder.int8.onnx", bytes: 12_937_772 },
    ModelFileSpec { name: "tiny-decoder.int8.onnx", bytes: 89_855_401 },
];

const WHISPER_TURBO_FILES: &[ModelFileSpec] = &[
    ModelFileSpec { name: "turbo-tokens.txt", bytes: 816_730 },
    ModelFileSpec { name: "turbo-encoder.int8.onnx", bytes: 674_716_297 },
    ModelFileSpec { name: "turbo-decoder.int8.onnx", bytes: 361_080_764 },
];

pub(crate) const MODEL_CATALOG: &[ModelSpec] = &[
    ModelSpec {
        id: "whisper-tiny-int8",
        tier: "轻量",
        label: "Whisper Tiny (INT8)",
        summary: "体积最小、响应极快，适合老机器或磁盘空间紧张",
        arch: ModelArch::Whisper,
        repo: "csukuangfj/sherpa-onnx-whisper-tiny",
        recommended: false,
        files: WHISPER_TINY_FILES,
    },
    ModelSpec {
        id: DEFAULT_MODEL_ID,
        tier: "标准",
        label: "SenseVoice-Small (INT8)",
        summary: "中英混说、自动标点、CPU 速度最快，日常科研口述首选",
        arch: ModelArch::SenseVoice,
        repo: "csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8-2025-09-09",
        recommended: true,
        files: SENSE_VOICE_FILES,
    },
    ModelSpec {
        id: "whisper-turbo-int8",
        tier: "质量最好",
        label: "Whisper Large-v3-Turbo (INT8)",
        summary: "英文学术长句与专业术语准确率最高，需约 1 GB 空间",
        arch: ModelArch::Whisper,
        repo: "csukuangfj/sherpa-onnx-whisper-turbo",
        recommended: false,
        files: WHISPER_TURBO_FILES,
    },
];

impl ModelSpec {
    pub fn total_bytes(&self) -> u64 {
        self.files.iter().map(|f| f.bytes).sum()
    }
}

pub(crate) fn find_model_spec(id: &str) -> Option<&'static ModelSpec> {
    MODEL_CATALOG.iter().find(|m| m.id == id)
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct RuntimeAsset {
    pub file_name: &'static str,
    pub approx_bytes: u64,
    pub sha256: &'static str,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SpeechConfig {
    active_model_id: String,
    language: String,
}

impl Default for SpeechConfig {
    fn default() -> Self {
        Self {
            active_model_id: DEFAULT_MODEL_ID.to_string(),
            language: "auto".to_string(),
        }
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalSpeechProgressDto {
    pub model_id: String,
    pub phase: String,
    pub message: String,
    pub downloaded_bytes: u64,
    pub total_bytes: u64,
    pub percent: u8,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalSpeechModelDto {
    pub id: String,
    pub tier: String,
    pub label: String,
    pub summary: String,
    pub bytes: u64,
    pub needs_bytes: u64,
    pub installed: bool,
    pub installed_bytes: u64,
    pub recommended: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalSpeechStatusDto {
    pub supported: bool,
    pub ready: bool,
    pub runtime_ready: bool,
    pub model_ready: bool,
    pub active_model_id: String,
    pub language: String,
    pub model_label: String,
    pub runtime_version: String,
    pub runtime_bytes: u64,
    pub download_bytes: u64,
    pub installed_bytes: u64,
    pub install_dir: String,
    pub downloading: bool,
    pub downloading_model_id: Option<String>,
    pub progress: Option<LocalSpeechProgressDto>,
    pub last_error: Option<String>,
    pub models: Vec<LocalSpeechModelDto>,
}

#[derive(Default)]
struct DownloadState {
    active: bool,
    model_id: Option<String>,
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

fn model_dir(root: &Path, model_id: &str) -> PathBuf {
    root.join("models").join(model_id)
}

fn read_config(root: &Path) -> SpeechConfig {
    let raw = fs::read_to_string(root.join(CONFIG_FILE)).unwrap_or_default();
    let parsed: SpeechConfig = serde_json::from_str(&raw).unwrap_or_default();
    let active_model_id = if find_model_spec(&parsed.active_model_id).is_some() {
        parsed.active_model_id
    } else {
        DEFAULT_MODEL_ID.to_string()
    };
    SpeechConfig {
        active_model_id,
        language: sanitize_language(Some(&parsed.language)).to_string(),
    }
}

fn write_config(root: &Path, cfg: &SpeechConfig) -> Result<(), String> {
    fs::create_dir_all(root).map_err(|e| format!("创建语音目录失败: {e}"))?;
    let json = serde_json::to_string_pretty(cfg).map_err(|e| e.to_string())?;
    let tmp = root.join(format!("{CONFIG_FILE}.tmp"));
    fs::write(&tmp, json).map_err(|e| format!("写入语音配置失败: {e}"))?;
    fs::rename(&tmp, root.join(CONFIG_FILE)).map_err(|e| format!("保存语音配置失败: {e}"))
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
    for cand in [base.join("bin").join(target), base.join(target)] {
        if cand.is_file() {
            return Some(cand);
        }
    }
    for entry in fs::read_dir(base).ok()?.flatten() {
        let p = entry.path();
        if !p.is_dir() {
            continue;
        }
        for cand in [p.join("bin").join(target), p.join(target)] {
            if cand.is_file() {
                return Some(cand);
            }
        }
    }
    None
}

fn model_files_ready(dir: &Path, spec: &ModelSpec) -> bool {
    spec.files.iter().all(|f| {
        let min_len = (f.bytes / 2).max(1024);
        dir.join(f.name)
            .metadata()
            .is_ok_and(|m| m.is_file() && m.len() >= min_len)
    })
}

fn dir_size(path: &Path) -> u64 {
    let Ok(meta) = fs::metadata(path) else {
        return 0;
    };
    if meta.is_file() {
        return meta.len();
    }
    fs::read_dir(path)
        .map(|it| it.flatten().map(|e| dir_size(&e.path())).sum())
        .unwrap_or(0)
}

fn build_status(root: &Path) -> LocalSpeechStatusDto {
    let asset = current_runtime_asset();
    let cfg = read_config(root);
    let rt_dir = runtime_dir(root);
    let runtime_ready = find_runtime_bin(&rt_dir).is_some();
    let runtime_bytes = asset.as_ref().map_or(0, |a| a.approx_bytes);
    let runtime_disk = dir_size(&rt_dir);

    let mut total_models_disk = 0u64;
    let models: Vec<LocalSpeechModelDto> = MODEL_CATALOG
        .iter()
        .map(|spec| {
            let mdir = model_dir(root, spec.id);
            let installed = model_files_ready(&mdir, spec);
            let installed_bytes = dir_size(&mdir);
            total_models_disk = total_models_disk.saturating_add(installed_bytes);
            let missing_model = if installed { 0 } else { spec.total_bytes() };
            let missing_rt = if runtime_ready { 0 } else { runtime_bytes };
            LocalSpeechModelDto {
                id: spec.id.to_string(),
                tier: spec.tier.to_string(),
                label: spec.label.to_string(),
                summary: spec.summary.to_string(),
                bytes: spec.total_bytes(),
                needs_bytes: missing_model.saturating_add(missing_rt),
                installed,
                installed_bytes,
                recommended: spec.recommended,
            }
        })
        .collect();

    let active_spec = find_model_spec(&cfg.active_model_id).unwrap_or(&MODEL_CATALOG[1]);
    let active_ready = model_files_ready(&model_dir(root, active_spec.id), active_spec);
    let active_download = models
        .iter()
        .find(|m| m.id == active_spec.id)
        .map_or(active_spec.total_bytes(), |m| m.needs_bytes);
    let st = download_state().lock().unwrap_or_else(|e| e.into_inner());
    LocalSpeechStatusDto {
        supported: asset.is_some(),
        ready: runtime_ready && active_ready,
        runtime_ready,
        model_ready: active_ready,
        active_model_id: active_spec.id.to_string(),
        language: cfg.language,
        model_label: active_spec.label.to_string(),
        runtime_version: SHERPA_VERSION.to_string(),
        runtime_bytes,
        download_bytes: active_download,
        installed_bytes: runtime_disk.saturating_add(total_models_disk),
        install_dir: root.to_string_lossy().into_owned(),
        downloading: st.active,
        downloading_model_id: st.model_id.clone(),
        progress: st.progress.clone(),
        last_error: st.last_error.clone(),
        models,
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

/// 按模型架构构造 `sherpa-onnx-offline` 参数（纯函数便于单测核对两套参数格式）。
pub(crate) fn build_infer_args(
    spec: &ModelSpec,
    mdl_dir: &Path,
    language: &str,
    threads: usize,
    wav_path: &Path,
) -> Vec<String> {
    let mut args = Vec::with_capacity(8);
    match spec.arch {
        ModelArch::SenseVoice => {
            args.push(format!("--sense-voice-model={}", mdl_dir.join(spec.files[1].name).display()));
            args.push(format!("--sense-voice-language={language}"));
            args.push("--sense-voice-use-itn=1".to_string());
            args.push(format!("--tokens={}", mdl_dir.join(spec.files[0].name).display()));
        }
        ModelArch::Whisper => {
            args.push(format!("--whisper-encoder={}", mdl_dir.join(spec.files[1].name).display()));
            args.push(format!("--whisper-decoder={}", mdl_dir.join(spec.files[2].name).display()));
            args.push(format!("--tokens={}", mdl_dir.join(spec.files[0].name).display()));
            // Whisper 空串表示自动检测语种
            args.push(format!("--whisper-language={}", if language == "auto" { "" } else { language }));
            args.push("--whisper-task=transcribe".to_string());
        }
    }
    args.push(format!("--num-threads={threads}"));
    args.push(wav_path.to_string_lossy().into_owned());
    args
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

fn model_urls(repo: &str, file_name: &str) -> [String; 2] {
    [
        format!("https://hf-mirror.com/{repo}/resolve/main/{file_name}"),
        format!("https://huggingface.co/{repo}/resolve/main/{file_name}"),
    ]
}

fn runtime_url(asset: &RuntimeAsset) -> String {
    format!(
        "https://github.com/k2-fsa/sherpa-onnx/releases/download/{SHERPA_VERSION}/{}",
        asset.file_name
    )
}

#[allow(clippy::too_many_arguments)]
async fn download_to_file_with_fallback(
    app: &tauri::AppHandle,
    model_id: &str,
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
    let client = crate::net::client(crate::net::Route::Outbound, Some(Duration::from_secs(45 * 60)))?;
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
                                model_id: model_id.to_string(),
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
        st.model_id = None;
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
pub async fn local_speech_select(
    model_id: Option<String>,
    language: Option<String>,
) -> Result<LocalSpeechStatusDto, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = speech_root()?;
        let mut cfg = read_config(&root);
        if let Some(id) = model_id {
            if find_model_spec(&id).is_none() {
                return Err(format!("未知的本地语音模型：{id}"));
            }
            cfg.active_model_id = id;
        }
        if let Some(lang) = language {
            cfg.language = sanitize_language(Some(&lang)).to_string();
        }
        write_config(&root, &cfg)?;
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
pub async fn local_speech_remove(model_id: Option<String>) -> Result<LocalSpeechStatusDto, String> {
    tauri::async_runtime::spawn_blocking(move || {
        if download_state().lock().unwrap_or_else(|e| e.into_inner()).active {
            return Err("正在下载中，请先取消下载后再移除".into());
        }
        let root = speech_root()?;
        if let Some(id) = model_id {
            let Some(spec) = find_model_spec(&id) else {
                return Err(format!("未知的本地语音模型：{id}"));
            };
            let target = model_dir(&root, spec.id);
            if target.exists() {
                fs::remove_dir_all(&target).map_err(|e| format!("移除模型失败: {e}"))?;
            }
            let mut cfg = read_config(&root);
            if cfg.active_model_id == spec.id {
                if let Some(next) = MODEL_CATALOG
                    .iter()
                    .find(|m| m.id != spec.id && model_files_ready(&model_dir(&root, m.id), m))
                {
                    cfg.active_model_id = next.id.to_string();
                    let _ = write_config(&root, &cfg);
                }
            }
        } else {
            for sub in ["runtime", "models", "tmp"] {
                let p = root.join(sub);
                if p.exists() {
                    fs::remove_dir_all(&p).map_err(|e| format!("移除本地语音文件失败: {e}"))?;
                }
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
pub async fn local_speech_download(
    app: tauri::AppHandle,
    model_id: Option<String>,
) -> Result<LocalSpeechStatusDto, String> {
    let asset = current_runtime_asset().ok_or("当前系统架构暂不支持内置本地语音模型")?;
    let root = speech_root()?;
    let target_id = match model_id {
        Some(id) => id,
        None => read_config(&root).active_model_id,
    };
    let spec = find_model_spec(&target_id)
        .ok_or_else(|| format!("未知的本地语音模型：{target_id}"))?;

    {
        let mut st = download_state().lock().unwrap_or_else(|e| e.into_inner());
        if st.active {
            return Err("本地语音模型正在下载中".into());
        }
        st.active = true;
        st.model_id = Some(spec.id.to_string());
        st.last_error = None;
        st.progress = None;
    }
    CANCEL_FLAG.store(false, Ordering::SeqCst);
    let _active_guard = DownloadActiveGuard;

    let res: Result<(), String> = async {
        let rt_dir = runtime_dir(&root);
        let mdl_dir = model_dir(&root, spec.id);
        let need_rt = find_runtime_bin(&rt_dir).is_none();
        let pending_files: Vec<ModelFileSpec> = spec
            .files
            .iter()
            .copied()
            .filter(|f| {
                let min_len = (f.bytes / 2).max(1024);
                !mdl_dir
                    .join(f.name)
                    .metadata()
                    .is_ok_and(|m| m.is_file() && m.len() >= min_len)
            })
            .collect();

        let grand_total = (if need_rt { asset.approx_bytes } else { 0 })
            + pending_files.iter().map(|f| f.bytes).sum::<u64>();
        let mut done = 0u64;

        if need_rt {
            let tmp_dir = root.join("tmp");
            fs::create_dir_all(&tmp_dir).map_err(|e| format!("创建临时目录失败: {e}"))?;
            let archive_path = tmp_dir.join(asset.file_name);
            let _archive_guard = TempFileGuard(archive_path.clone());
            let got = download_to_file_with_fallback(
                &app,
                spec.id,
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
                    model_id: spec.id.to_string(),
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
        for file in pending_files {
            let label = if file.name.ends_with(".txt") {
                "词表".to_string()
            } else {
                spec.label.to_string()
            };
            let got = download_to_file_with_fallback(
                &app,
                spec.id,
                &model_urls(spec.repo, file.name),
                &mdl_dir.join(file.name),
                "model",
                &label,
                done,
                grand_total,
                file.bytes,
            )
            .await?;
            done = done.saturating_add(got);
        }

        let mut cfg = read_config(&root);
        cfg.active_model_id = spec.id.to_string();
        write_config(&root, &cfg)?;

        emit_progress(
            &app,
            LocalSpeechProgressDto {
                model_id: spec.id.to_string(),
                phase: "done".into(),
                message: format!("{} 已就绪并设为当前模型", spec.label),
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
        let cfg = read_config(&root);
        let spec = find_model_spec(&cfg.active_model_id).unwrap_or(&MODEL_CATALOG[1]);
        let rt_dir = runtime_dir(&root);
        let mdl_dir = model_dir(&root, spec.id);
        let bin = find_runtime_bin(&rt_dir).ok_or("本地语音识别运行时未安装，请先到设置下载")?;
        if !model_files_ready(&mdl_dir, spec) {
            return Err(format!("当前模型「{}」尚未下载，请先到设置下载", spec.label));
        }

        let tmp_dir = root.join("tmp");
        fs::create_dir_all(&tmp_dir).map_err(|e| format!("创建临时录音目录失败: {e}"))?;
        let wav_path = tmp_dir.join(format!("dictate-{}.wav", uuid::Uuid::new_v4()));
        let _wav_guard = TempFileGuard(wav_path.clone());
        fs::write(&wav_path, &wav_bytes).map_err(|e| format!("写入临时录音失败: {e}"))?;

        let lang = match language.as_deref() {
            Some(l) if !l.trim().is_empty() => sanitize_language(Some(l)),
            _ => sanitize_language(Some(&cfg.language)),
        };
        let threads = std::thread::available_parallelism()
            .map(|n| n.get().clamp(2, 4))
            .unwrap_or(2);
        let args = build_infer_args(spec, &mdl_dir, lang, threads, &wav_path);

        let mut cmd = crate::process::background_command(&bin);
        cmd.args(&args).stdout(Stdio::piped()).stderr(Stdio::piped());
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
    fn model_catalog_has_light_standard_best_tiers() {
        assert_eq!(MODEL_CATALOG.len(), 3);
        let tiers: Vec<&str> = MODEL_CATALOG.iter().map(|m| m.tier).collect();
        assert_eq!(tiers, vec!["轻量", "标准", "质量最好"]);
        assert!(MODEL_CATALOG[0].total_bytes() < MODEL_CATALOG[1].total_bytes());
        assert!(MODEL_CATALOG[1].total_bytes() < MODEL_CATALOG[2].total_bytes());
        assert!(MODEL_CATALOG[1].recommended);
    }

    #[test]
    fn build_infer_args_matches_sense_voice_and_whisper_cli() {
        let dir = Path::new("/m");
        let wav = Path::new("/tmp/a.wav");
        let sv = build_infer_args(&MODEL_CATALOG[1], dir, "zh", 4, wav);
        assert!(sv.iter().any(|a| a.starts_with("--sense-voice-model=")));
        assert!(sv.contains(&"--sense-voice-language=zh".to_string()));
        assert!(sv.contains(&"--sense-voice-use-itn=1".to_string()));

        let wh = build_infer_args(&MODEL_CATALOG[2], dir, "auto", 2, wav);
        assert!(wh.iter().any(|a| a.starts_with("--whisper-encoder=")));
        assert!(wh.iter().any(|a| a.starts_with("--whisper-decoder=")));
        assert!(wh.contains(&"--whisper-language=".to_string()));
        assert!(wh.contains(&"--whisper-task=transcribe".to_string()));
    }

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
        assert_eq!(parse_sherpa_output(json, "").unwrap(), "帮我看一下这个报错。");
        assert_eq!(parse_sherpa_output("loading...\n", &format!("log\n{json}\ndone")).unwrap(), "帮我看一下这个报错。");
        assert!(parse_sherpa_output("no json", "err").is_err());
    }

    #[test]
    fn validate_wav_header_and_language_whitelist() {
        assert!(validate_wav_header(&[]).is_err());
        let mut fake = vec![0u8; 44];
        fake[0..4].copy_from_slice(b"RIFF");
        fake[8..12].copy_from_slice(b"WAVE");
        assert!(validate_wav_header(&fake).is_ok());
        fake[8..12].copy_from_slice(b"NOPE");
        assert!(validate_wav_header(&fake).is_err());
        assert_eq!(sanitize_language(Some("en")), "en");
        assert_eq!(sanitize_language(Some("bad;--flag")), "auto");
    }
}
