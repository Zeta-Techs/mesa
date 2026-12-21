import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { CheckCircle2, Download, Loader2, Trash2, X } from "lucide-react";
import { IS_MAC, IS_WINDOWS } from "../hotkeys";
import {
  LOCAL_SPEECH_PROGRESS_EVENT,
  formatBytesMb,
  type LocalSpeechProgressDto,
  type LocalSpeechStatusDto,
} from "../local-speech";
import { safeListen } from "../safe-listen";
import { confirmDialog } from "./ConfirmDialog";
import { toast } from "../toast";

/** 设置页「通用 → 本地语音识别」卡片：按需下载/管理 `sherpa-onnx` + `SenseVoice-Small (INT8)` 离线模型。 */
export default function LocalSpeechSettingsCard() {
  const [status, setStatus] = useState<LocalSpeechStatusDto | null>(null);
  const [busy, setBusy] = useState(false);

  async function refresh() {
    try {
      const next = await invoke<LocalSpeechStatusDto>("local_speech_status");
      setStatus(next);
    } catch (e) {
      toast(`读取本地语音状态失败：${String(e)}`, "error");
    }
  }

  useEffect(() => {
    void refresh();
    return safeListen<LocalSpeechProgressDto>(LOCAL_SPEECH_PROGRESS_EVENT, (ev) => {
      const progress = ev.payload;
      setStatus((cur) =>
        cur
          ? {
              ...cur,
              downloading: progress.phase !== "done",
              progress,
            }
          : cur,
      );
    });
  }, []);

  async function startDownload() {
    setBusy(true);
    try {
      const next = await invoke<LocalSpeechStatusDto>("local_speech_download");
      setStatus(next);
      toast("本地语音模型已就绪，点击输入框麦克风即可离线口述");
    } catch (e) {
      const msg = String(e);
      if (!msg.includes("已取消")) toast(msg, "error");
      await refresh();
    } finally {
      setBusy(false);
    }
  }

  async function cancelDownload() {
    try {
      await invoke("local_speech_cancel");
    } catch {
      // 忽略取消指令异常
    }
  }

  async function removeModel() {
    if (
      !(await confirmDialog(
        "移除本地语音识别运行时与模型？之后可随时重新下载，不影响你的聊天记录与项目文件。",
        { danger: true },
      ))
    ) {
      return;
    }
    setBusy(true);
    try {
      const next = await invoke<LocalSpeechStatusDto>("local_speech_remove");
      setStatus(next);
      toast("已移除本地语音模型");
    } catch (e) {
      toast(String(e), "error");
    } finally {
      setBusy(false);
    }
  }

  const downloading = Boolean(status?.downloading || busy);
  const pct = status?.progress?.percent ?? 0;

  return (
    <div
      id="startup-local-speech"
      data-setting-id="startup:local-speech"
      className="rounded-lg border border-hairline bg-card/60 px-3.5 py-3"
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex flex-wrap items-center gap-2 text-xs font-medium text-l1">
            <span>{status?.modelLabel ?? "SenseVoice-Small (INT8)"}</span>
            {status?.ready ? (
              <span className="inline-flex items-center gap-1 rounded-full bg-ok-bg px-2 py-0.5 text-micro text-ok-text">
                <CheckCircle2 size={11} strokeWidth={2} aria-hidden="true" />
                已就绪 · {formatBytesMb(status.installedBytes)}
              </span>
            ) : status?.supported === false ? (
              <span className="rounded-full bg-hover px-2 py-0.5 text-micro text-l3">当前架构暂不支持</span>
            ) : (
              <span className="rounded-full bg-hover px-2 py-0.5 text-micro text-l3">
                未下载 · 约 {formatBytesMb(status?.downloadBytes ?? 270_000_000)}
              </span>
            )}
          </div>
          <p className="text-micro leading-relaxed text-l3">
            录音仅在本机完成转写、不上传任何云端，临时录音识别后立即删除；中英混说与标点效果较好。
            {IS_WINDOWS
              ? "未下载前也可直接按 Win + H 使用系统听写。"
              : IS_MAC
                ? "未下载时会自动沿用 macOS 系统听写。"
                : ""}
          </p>
          {status?.installDir && (
            <p className="truncate font-mono text-micro text-l4" title={status.installDir}>
              存放位置：{status.installDir}
            </p>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-2">
          {downloading && status?.downloading ? (
            <button
              type="button"
              onClick={() => void cancelDownload()}
              className="inline-flex items-center gap-1 rounded-md border border-field px-2.5 py-1.5 text-xs text-l2 hover:bg-hover hover:text-l1"
            >
              <X size={12} strokeWidth={2} aria-hidden="true" />
              取消
            </button>
          ) : status?.ready ? (
            <button
              type="button"
              disabled={busy}
              onClick={() => void removeModel()}
              className="inline-flex items-center gap-1 rounded-md border border-field px-2.5 py-1.5 text-xs text-l2 hover:bg-err-text/10 hover:text-err-text disabled:opacity-50"
            >
              <Trash2 size={12} strokeWidth={1.8} aria-hidden="true" />
              移除
            </button>
          ) : (
            <button
              type="button"
              disabled={busy || status?.supported === false}
              onClick={() => void startDownload()}
              className="inline-flex items-center gap-1.5 rounded-md bg-cta px-3 py-1.5 text-xs font-medium text-cta-ink hover:opacity-90 disabled:opacity-50"
            >
              {busy ? (
                <Loader2 size={12} strokeWidth={2} className="animate-spin" aria-hidden="true" />
              ) : (
                <Download size={12} strokeWidth={2} aria-hidden="true" />
              )}
              下载模型
            </button>
          )}
        </div>
      </div>

      {status?.downloading && status.progress && (
        <div className="mt-3 space-y-1.5">
          <div className="flex items-center justify-between text-micro text-l2">
            <span>{status.progress.message}</span>
            <span className="tabular-nums text-l3">
              {formatBytesMb(status.progress.downloadedBytes)} / {formatBytesMb(status.progress.totalBytes)} · {pct}%
            </span>
          </div>
          <div className="h-1.5 w-full overflow-hidden rounded-full bg-hover">
            <div
              className="h-full rounded-full bg-cta transition-[width] duration-200"
              style={{ width: `${Math.max(2, Math.min(100, pct))}%` }}
            />
          </div>
        </div>
      )}

      {status?.lastError && !status.downloading && (
        <p className="mt-2 text-micro text-err-text">{status.lastError}</p>
      )}
    </div>
  );
}
