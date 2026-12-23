import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { CheckCircle2, Download, Loader2, Trash2, X } from "lucide-react";
import { IS_MAC, IS_WINDOWS } from "../hotkeys";
import {
  LOCAL_SPEECH_PROGRESS_EVENT,
  SPEECH_LANGUAGE_OPTIONS,
  formatBytesMb,
  type LocalSpeechModelDto,
  type LocalSpeechProgressDto,
  type LocalSpeechStatusDto,
} from "../local-speech";
import { safeListen } from "../safe-listen";
import { confirmDialog } from "./ConfirmDialog";
import { toast } from "../toast";
import Select from "./Select";

/** 设置页「通用 → 本地语音识别」卡片：轻量 / 标准两档模型自选与语言偏好。 */
export default function LocalSpeechSettingsCard() {
  const [status, setStatus] = useState<LocalSpeechStatusDto | null>(null);
  const [busyModelId, setBusyModelId] = useState<string | null>(null);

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
              downloadingModelId: progress.phase !== "done" ? progress.modelId : null,
              progress,
            }
          : cur,
      );
    });
  }, []);

  async function downloadModel(model: LocalSpeechModelDto) {
    setBusyModelId(model.id);
    try {
      const next = await invoke<LocalSpeechStatusDto>("local_speech_download", { modelId: model.id });
      setStatus(next);
      toast(`已启用「${model.label}」，点击输入框麦克风即可离线口述`);
    } catch (e) {
      const msg = String(e);
      if (!msg.includes("已取消")) toast(msg, "error");
      await refresh();
    } finally {
      setBusyModelId(null);
    }
  }

  async function selectModel(model: LocalSpeechModelDto) {
    try {
      const next = await invoke<LocalSpeechStatusDto>("local_speech_select", { modelId: model.id });
      setStatus(next);
    } catch (e) {
      toast(String(e), "error");
    }
  }

  async function selectLanguage(language: string) {
    try {
      const next = await invoke<LocalSpeechStatusDto>("local_speech_select", { language });
      setStatus(next);
    } catch (e) {
      toast(String(e), "error");
    }
  }

  async function cancelDownload() {
    try {
      await invoke("local_speech_cancel");
    } catch {
      // 忽略取消指令异常
    }
  }

  async function removeModel(model: LocalSpeechModelDto) {
    if (
      !(await confirmDialog(
        `移除「${model.label}」？之后可随时重新下载，不影响聊天记录与项目文件。`,
        { danger: true },
      ))
    ) {
      return;
    }
    setBusyModelId(model.id);
    try {
      const next = await invoke<LocalSpeechStatusDto>("local_speech_remove", { modelId: model.id });
      setStatus(next);
      toast(`已移除「${model.label}」`);
    } catch (e) {
      toast(String(e), "error");
    } finally {
      setBusyModelId(null);
    }
  }

  const anyDownloading = Boolean(status?.downloading || busyModelId);
  const pct = status?.progress?.percent ?? 0;

  return (
    <div
      id="startup-local-speech"
      data-setting-id="startup:local-speech"
      className="space-y-2.5 rounded-lg border border-hairline bg-strip px-3.5 py-3"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-micro leading-relaxed text-l3">
          两档模型共用同一份运行引擎（只需下一次）。音频仅在本机转写、不上传云端，临时录音识别后立即删除。
          {IS_WINDOWS ? "未下载前也可按 Win + H 使用系统听写。" : IS_MAC ? "未下载时沿用 macOS 系统听写。" : ""}
        </p>
        <label className="flex shrink-0 items-center gap-1.5 text-micro text-l2">
          <span>识别语言</span>
          <Select
            aria-label="识别语言"
            value={status?.language ?? "auto"}
            onChange={(e) => void selectLanguage(e.target.value)}
            className="rounded-md border border-field bg-canvas px-2 py-1 text-xs text-l1"
          >
            {SPEECH_LANGUAGE_OPTIONS.map((opt) => (
              <option key={opt.id} value={opt.id}>
                {opt.label}
              </option>
            ))}
          </Select>
        </label>
      </div>

      <div className="space-y-1.5">
        {(status?.models ?? []).map((model) => {
          const isActive = status?.activeModelId === model.id && model.installed && status.runtimeReady;
          const isThisDownloading = status?.downloading && status.downloadingModelId === model.id;
          const isThisBusy = busyModelId === model.id;
          return (
            <div
              key={model.id}
              data-speech-model={model.id}
              className={`rounded-md border px-3 py-2 transition-colors ${
                isActive ? "border-cta/50 bg-cta/5" : "border-hairline/80 bg-canvas/50"
              }`}
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="min-w-0 flex-1 space-y-0.5">
                  <div className="flex flex-wrap items-center gap-1.5 text-xs font-medium text-l1">
                    <span
                      className={`rounded px-1.5 py-0.5 text-micro ${
                        model.recommended ? "bg-cta/12 text-cta" : "bg-hover text-l2"
                      }`}
                    >
                      {model.tier}
                      {model.recommended ? " · 推荐" : ""}
                    </span>
                    <span>{model.label}</span>
                    <span className="text-micro font-normal text-l4">
                      {model.installed
                        ? formatBytesMb(model.installedBytes)
                        : !status?.runtimeReady
                          ? `约 ${formatBytesMb(model.needsBytes)}（含首次引擎）`
                          : `约 ${formatBytesMb(model.bytes)}`}
                    </span>
                    {isActive && (
                      <span className="inline-flex items-center gap-0.5 text-micro font-normal text-ok-text">
                        <CheckCircle2 size={11} strokeWidth={2} aria-hidden="true" />
                        当前使用
                      </span>
                    )}
                  </div>
                  <p className="text-micro text-l3">{model.summary}</p>
                </div>

                <div className="flex shrink-0 items-center gap-1.5">
                  {isThisDownloading ? (
                    <button
                      type="button"
                      onClick={() => void cancelDownload()}
                      className="inline-flex items-center gap-1 rounded-md border border-field px-2.5 py-1 text-micro text-l2 hover:bg-hover hover:text-l1"
                    >
                      <X size={11} strokeWidth={2} aria-hidden="true" />
                      取消
                    </button>
                  ) : model.installed && status?.runtimeReady ? (
                    <>
                      {!isActive && (
                        <button
                          type="button"
                          disabled={anyDownloading}
                          onClick={() => void selectModel(model)}
                          className="rounded-md border border-field px-2.5 py-1 text-micro text-l1 hover:bg-hover disabled:opacity-50"
                        >
                          使用
                        </button>
                      )}
                      <button
                        type="button"
                        disabled={anyDownloading}
                        onClick={() => void removeModel(model)}
                        aria-label={`移除 ${model.label}`}
                        className="inline-flex items-center gap-1 rounded-md border border-field px-2 py-1 text-micro text-l3 hover:bg-err-text/10 hover:text-err-text disabled:opacity-50"
                      >
                        <Trash2 size={11} strokeWidth={1.8} aria-hidden="true" />
                        移除
                      </button>
                    </>
                  ) : (
                    <button
                      type="button"
                      disabled={anyDownloading || status?.supported === false}
                      onClick={() => void downloadModel(model)}
                      className={`inline-flex items-center gap-1 rounded-md px-2.5 py-1 text-micro font-medium disabled:opacity-50 ${
                        model.recommended
                          ? "bg-cta text-cta-text hover:opacity-90"
                          : "border border-field bg-canvas text-l1 hover:bg-hover"
                      }`}
                    >
                      {isThisBusy ? (
                        <Loader2 size={11} strokeWidth={2} className="animate-spin" aria-hidden="true" />
                      ) : (
                        <Download size={11} strokeWidth={2} aria-hidden="true" />
                      )}
                      下载
                    </button>
                  )}
                </div>
              </div>

              {isThisDownloading && status?.progress && (
                <div className="mt-2 space-y-1">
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
            </div>
          );
        })}
      </div>

      {status?.installDir && (
        <p className="truncate font-mono text-micro text-l4" title={status.installDir}>
          存放位置：{status.installDir}
          {status.installedBytes > 0 ? ` · 共占用 ${formatBytesMb(status.installedBytes)}` : ""}
        </p>
      )}
      {status?.lastError && !status.downloading && (
        <p className="text-micro text-err-text">{status.lastError}</p>
      )}
    </div>
  );
}
