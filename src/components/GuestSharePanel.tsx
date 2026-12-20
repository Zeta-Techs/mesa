import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { safeListen } from "../safe-listen";
import { Check, Copy, Eye, Link2, MessageSquareText, Trash2 } from "lucide-react";
import type { ProjectDto } from "../types";
import { IS_WINDOWS } from "../hotkeys";
import { projectMainReuseKey } from "../quick-chat";
import { toast } from "../toast";
import { confirmDialog } from "./ConfirmDialog";
import { Checkbox, MenuSelect, fieldClass as baseFieldClass, paneOutlineButtonClass } from "./PageFrame";
import {
  GUEST_TTL_OPTIONS,
  formatGuestCommentForAi,
  formatGuestCommentStatusLabel,
  formatShareRemaining,
  type GuestCommentDto,
  type GuestOutboundPreviewDto,
  type GuestShareCreatedDto,
  type GuestShareDto,
} from "../guest-share";
import {
  OUTBOUND_BOUNDARIES,
  bringSelectedGuestCommentsToDraft,
} from "../outbound-boundaries";

const inputClass = baseFieldClass.replace("w-full ", "").replace("bg-canvas", "bg-transparent").replace("py-1.5", "h-8");

/**
 * 给导师 / 同门看的「只读围观链接」管理段（嵌入设置 → 手机工作台卡片内）：
 * 复用既有 127.0.0.1 + Cloudflare / Tailscale / 自定义 HTTPS 通道，零云端中转；
 * 每条链接严格绑定单个项目，只读展示脱敏进展与文本文件；批注仅入待审队列由作者决定是否转给 AI。
 */
export default function GuestSharePanel({
  tunnelReady,
  serverRunning,
}: {
  tunnelReady: boolean;
  serverRunning: boolean;
}) {
  const [projects, setProjects] = useState<ProjectDto[]>([]);
  const [shares, setShares] = useState<GuestShareDto[]>([]);
  const [projectPath, setProjectPath] = useState("");
  const [label, setLabel] = useState("");
  const [ttlHours, setTtlHours] = useState(72);
  const [allowComments, setAllowComments] = useState(true);
  const [creating, setCreating] = useState(false);
  const [fresh, setFresh] = useState<GuestShareCreatedDto | null>(null);
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [scopedFiles, setScopedFiles] = useState<string[]>([]);
  const [updateMode, setUpdateMode] = useState<"pinned" | "live">("pinned");
  const [includeRecentQa, setIncludeRecentQa] = useState(false);
  const [preview, setPreview] = useState<{ key: string; projectPath: string; data: GuestOutboundPreviewDto } | null>(null);
  const [previewBusy, setPreviewBusy] = useState(false);
  const [previewRevision, setPreviewRevision] = useState(0);
  const [selectedCommentIds, setSelectedCommentIds] = useState<Record<string, boolean>>({});
  const [showBoundaries, setShowBoundaries] = useState(false);
  const previewKey = JSON.stringify([projectPath, scopedFiles, updateMode, includeRecentQa, previewRevision]);
  const outboundPreview = preview?.key === previewKey ? preview.data : null;
  const availableFiles = preview?.projectPath === projectPath ? preview.data.availableFiles : [];

  useEffect(() => {
    void invoke<ProjectDto[]>("list_projects")
      .then((list) => {
        setProjects(list);
        setProjectPath((cur) => cur || list[0]?.path || "");
      })
      .catch(() => setProjects([]));
  }, []);

  async function reload() {
    try {
      const list = await invoke<GuestShareDto[]>("guest_share_list", { projectPath: null });
      setShares(list);
    } catch {
      /* 静默失败不干扰主卡片 */
    }
  }

  useEffect(() => {
    void reload();
    return safeListen("guest-share-updated", () => {
      void reload();
    });
  }, []);

  useEffect(() => {
    if (!projectPath) return;
    let cancelled = false;
    setPreviewBusy(true);
    void invoke<GuestOutboundPreviewDto>("guest_share_preview_outbound", {
      projectPath, scopedFiles, updateMode, includeRecentQa,
    }).then((data) => {
      if (!cancelled) setPreview({ key: previewKey, projectPath, data });
    }).catch((err) => {
      if (!cancelled) toast(String(err), "error");
    }).finally(() => {
      if (!cancelled) setPreviewBusy(false);
    });
    return () => { cancelled = true; };
  }, [projectPath, scopedFiles, updateMode, includeRecentQa, previewKey]);

  async function handleCreate() {
    if (!outboundPreview?.approvalDigest || previewBusy || creating) return;
    setCreating(true);
    try {
      const created = await invoke<GuestShareCreatedDto>("guest_share_create", {
        projectPath,
        label: label.trim(),
        ttlHours,
        allowComments,
        scopedFiles,
        updateMode,
        includeRecentQa,
        expectedApprovalDigest: outboundPreview.approvalDigest,
      });
      setFresh(created);
      setLabel("");
      await reload();
      toast(
        created.isPublicUrl
          ? "只读围观链接已生成，请立即复制保存（完整令牌不会落盘保存）"
          : "链接已生成（当前为本机地址，开启上方加密通道后发给导师即可访问）",
        "success",
      );
    } catch (err) {
      toast(String(err), "error");
      setPreviewRevision((rev) => rev + 1);
    } finally {
      setCreating(false);
    }
  }

  async function handleRevoke(share: GuestShareDto) {
    const ok = await confirmDialog(
      `撤销只读围观链接「${share.label}」？\n\n撤销后原链接会立即失效，对方无法再打开查看。`,
      { danger: true, confirmText: "撤销链接" },
    );
    if (!ok) return;
    try {
      await invoke("guest_share_revoke", { shareId: share.id });
      if (fresh?.share.id === share.id) setFresh(null);
      await reload();
      toast(`已撤销「${share.label}」，原链接立即失效`, "info");
    } catch (err) {
      toast(String(err), "error");
    }
  }

  async function handleCopyCommentForAi(share: GuestShareDto, comment: GuestCommentDto) {
    const prompt = formatGuestCommentForAi(share.projectName, comment);
    try {
      await navigator.clipboard.writeText(prompt);
      await invoke("guest_share_mark_comment", {
        shareId: share.id,
        commentId: comment.id,
        status: "applied",
      });
      await reload();
      toast("已复制成给 AI 的修改指令，可直接粘贴进对应项目对话", "success");
    } catch (err) {
      toast(String(err), "error");
    }
  }

  async function handleMarkCommentStatus(
    shareId: string,
    commentId: string,
    status: "applied" | "replied" | "deferred" | "dismissed",
  ) {
    try {
      await invoke("guest_share_mark_comment", {
        shareId,
        commentId,
        status,
      });
      await reload();
    } catch (err) {
      toast(String(err), "error");
    }
  }

  async function handleBringSelectedToDraft(share: GuestShareDto) {
    const ids = share.comments
      .filter((c) => c.status === "pending" && selectedCommentIds[c.id])
      .map((c) => c.id);
    if (ids.length === 0) {
      toast("请先勾选要带回草稿的批注", "info");
      return;
    }
    const res = bringSelectedGuestCommentsToDraft({
      projectName: share.projectName,
      projectRoot: share.projectPath,
      draftKey: projectMainReuseKey(share.projectPath, IS_WINDOWS),
      allComments: share.comments,
      selectedCommentIds: ids,
    });
    if (!res.draft) return;
    for (const cid of res.includedIds) {
      await invoke("guest_share_mark_comment", {
        shareId: share.id,
        commentId: cid,
        status: "applied",
      });
    }
    await reload();
    toast(`已将所选 ${res.includedIds.length} 条批注带回主对话草稿（未自动发送）`, "success");
  }

  const activeCount = shares.filter((s) => !s.expired && !s.fixedSnapshotMissing).length;
  const totalPendingComments = shares.reduce((sum, s) => sum + s.pendingComments, 0);

  return (
    <div className="py-3">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-[12rem] flex-1">
          <div className="flex items-center gap-1.5 text-sm font-medium text-l1">
            <Eye size={14} strokeWidth={1.8} className="text-l3" aria-hidden="true" />
            <span>给导师 / 同门的只读围观链接</span>
            {totalPendingComments > 0 && (
              <span className="rounded-full bg-cta/15 px-2 py-0.5 text-micro font-medium text-cta-pill-text">
                {totalPendingComments} 条待审批注
              </span>
            )}
          </div>
          <p className="mt-0.5 max-w-xl text-xs leading-relaxed text-l3">
            为选中的项目文件生成带有效期的只读链接。对方可查看脱敏文本，留下的批注由你确认后再发给 AI。你可以随时撤销链接。
            <button
              type="button"
              onClick={() => setShowBoundaries((v) => !v)}
              className="ml-1.5 underline hover:text-l1"
            >
              {showBoundaries ? "收起对外边界说明" : "查看四类对外边界"}
            </button>
          </p>
        </div>
        <span className="text-micro text-l4">
          {activeCount > 0 ? `有效链接 ${activeCount} 条` : "暂无围观链接"}
        </span>
      </div>
      {showBoundaries && (
        <div className="mt-2 grid gap-1.5 rounded-lg border border-hairline bg-canvas/55 p-2.5 text-micro text-l3 sm:grid-cols-2">
          {OUTBOUND_BOUNDARIES.map((b) => (
            <div key={b.kind} className="rounded border border-hairline/70 bg-surface/50 p-2">
              <div className="font-medium text-l1">{b.label}</div>
              <div className="mt-0.5">{b.deliveryForm}</div>
              <div className="mt-0.5 text-l4">控制：{b.authorControls}</div>
            </div>
          ))}
        </div>
      )}

      {(!serverRunning || !tunnelReady) && (
        <div className="mt-2.5 rounded-lg border border-hairline bg-canvas/55 px-3 py-2 text-micro text-l3">
          {!serverRunning
            ? "提示：请先打开上方「手机工作台」总开关并开启 Cloudflare / Tailscale / 自定义 HTTPS 通道，导师才能从外网打开生成的链接。"
            : "提示：当前还未开启外网加密通道，现在生成的链接仅限本机测试；开启上方通道后即可直接分享给导师或同门。"}
        </div>
      )}

      {/* 新建围观链接 */}
      <div className="mt-3 flex flex-wrap items-center gap-2">
        <MenuSelect
          value={projectPath}
          onChange={(next) => {
            setProjectPath(next);
            setScopedFiles([]);
            setIncludeRecentQa(false);
          }}
          aria-label="选择要围观的项目"
          placeholder="暂无已注册项目"
          className="w-52 max-w-full"
          disabled={projects.length === 0 || creating}
          options={projects.map((p) => ({ value: p.path, label: p.name }))}
        />

        <input
          type="text"
          value={label}
          onChange={(e) => setLabel(e.target.value)}
          placeholder="备注（如：给张老师看综述）"
          maxLength={60}
          className={`${inputClass} w-48 text-xs`}
        />

        <MenuSelect
          value={String(ttlHours)}
          onChange={(v) => setTtlHours(Number(v))}
          aria-label="链接有效期"
          className="w-28"
          options={GUEST_TTL_OPTIONS.map((opt) => ({
            value: String(opt.hours),
            label: opt.label,
          }))}
        />

        <Checkbox
          checked={allowComments}
          onChange={setAllowComments}
          label={<span className="text-xs text-l2">允许留批注</span>}
        />

        <MenuSelect
          value={updateMode}
          onChange={(v) => setUpdateMode(v === "live" ? "live" : "pinned")}
          aria-label="分享版本模式"
          className="w-32"
          options={[
            { value: "pinned", label: "固定版本（默认）" },
            { value: "live", label: "持续更新" },
          ]}
        />

        <Checkbox
          checked={includeRecentQa}
          onChange={setIncludeRecentQa}
          label={<span className="text-xs text-l2">包含近期助手问答{updateMode === "live" ? "（持续更新）" : ""}</span>}
        />
      </div>

      <div className="mt-2 rounded-lg border border-hairline p-2.5">
        <div className="font-medium text-l1 text-xs">选择可分享文件</div>
        <div className="mt-1.5 max-h-32 space-y-1 overflow-auto">
          {availableFiles.map((file) => (
            <Checkbox key={file} checked={scopedFiles.includes(file)} onChange={(checked) => {
              setScopedFiles((files) => checked ? [...files, file] : files.filter((path) => path !== file));
            }} label={<span className="break-all font-mono text-micro text-l2">{file}</span>} />
          ))}
          {!availableFiles.length && <div className="text-micro text-l3">{previewBusy ? "正在读取项目文件…" : "暂无可分享的项目文本"}</div>}
        </div>
      </div>

      {outboundPreview?.approvalDigest && (
        <div className="mt-2.5 rounded-lg border border-hairline bg-canvas/70 p-3 text-xs">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="font-medium text-l1">
              对方所见（{updateMode === "live" ? "持续更新" : `固定版本 ${outboundPreview.versionTag}`}）
            </span>
          </div>
          {outboundPreview.filePreviews.map((fp) => (
            <div key={fp.path} className="mt-2 rounded border border-hairline bg-surface/60 p-2">
              <div className="font-mono text-micro text-l3">{fp.path}{fp.truncated ? "（已截取）" : ""}</div>
              <pre className="mt-1 max-h-40 overflow-auto whitespace-pre-wrap break-words text-micro text-l2">
                {fp.text}
              </pre>
            </div>
          ))}
          {includeRecentQa && (
            <div className="mt-2 space-y-1 text-l2">
              <div className="font-medium text-l1">助手问答（{outboundPreview.recentQa.length} 条）</div>
              {outboundPreview.recentQa.map((qa, index) => (
                <div key={`${qa.at}-${index}`} className="rounded border border-hairline p-2 whitespace-pre-wrap break-words">
                  <div className="font-medium">{qa.question}</div>
                  <div>{qa.answer}</div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      <div className="mt-2 flex justify-end gap-2">
        <button type="button" disabled={previewBusy || creating || !projectPath}
          onClick={() => setPreviewRevision((rev) => rev + 1)} className={paneOutlineButtonClass}>
          <Eye size={12} strokeWidth={1.8} aria-hidden="true" />
          {previewBusy ? "预览中…" : "刷新预览"}
        </button>
        <button type="button" disabled={creating || previewBusy || !outboundPreview?.approvalDigest}
          onClick={() => void handleCreate()} className={paneOutlineButtonClass}>
          <Link2 size={12} strokeWidth={1.8} aria-hidden="true" />
          {creating ? "生成中…" : "生成只读链接"}
        </button>
      </div>

      {/* 刚生成的完整链接一次性展示卡（刷新后不重显明文令牌） */}
      {fresh && (
        <div className="mt-3 rounded-lg border border-cta/30 bg-canvas p-3 text-xs">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="font-medium text-l1">
              已生成「{fresh.share.label}」只读链接（令牌仅展示这一次）
            </span>
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                className={paneOutlineButtonClass}
                onClick={() =>
                  void navigator.clipboard
                    .writeText(fresh.shareUrl)
                    .then(() => toast("已复制只读围观链接", "info"))
                    .catch(() => toast("复制失败，请手动选中复制", "error"))
                }
              >
                <Copy size={11} strokeWidth={1.8} aria-hidden="true" />
                复制链接
              </button>
              <button
                type="button"
                className="text-micro text-l4 hover:text-l1"
                onClick={() => setFresh(null)}
              >
                收起
              </button>
            </div>
          </div>
          <div className="mt-1.5 break-all rounded border border-hairline bg-inset px-2.5 py-1.5 font-mono text-micro text-l2">
            {fresh.shareUrl}
          </div>
        </div>
      )}

      {/* 已有围观链接与批注队列 */}
      {shares.length > 0 && (
        <ul className="mt-3 divide-y divide-hairline/60 border-t border-hairline/60 pt-1">
          {shares.map((share) => {
            const expanded = expandedId === share.id || share.pendingComments > 0;
            return (
              <li key={share.id} className="py-2 text-xs">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex min-w-0 flex-wrap items-center gap-2">
                    <span className="truncate font-medium text-l1">{share.label}</span>
                    <span className="rounded bg-canvas px-1.5 py-px text-micro text-l3">
                      {share.projectName}
                    </span>
                    <span className={`text-micro ${share.expired ? "text-err-text" : "text-l4"}`}>
                      {formatShareRemaining(share.expiresAt)}
                    </span>
                    {share.comments.length > 0 && (
                      <button
                        type="button"
                        onClick={() => setExpandedId((cur) => (cur === share.id ? null : share.id))}
                        className="inline-flex items-center gap-1 rounded bg-canvas px-1.5 py-px text-micro text-l2 hover:bg-hover"
                      >
                        <MessageSquareText size={11} strokeWidth={1.8} aria-hidden="true" />
                        {share.comments.length} 条批注
                        {share.pendingComments > 0 ? `（${share.pendingComments} 待审）` : ""}
                      </button>
                    )}
                  </div>
                  <button
                    type="button"
                    onClick={() => void handleRevoke(share)}
                    className="inline-flex items-center gap-1 text-micro text-l3 hover:text-err-text"
                  >
                    <Trash2 size={11} strokeWidth={1.8} aria-hidden="true" />
                    撤销
                  </button>
                </div>

                <div className="mt-1 break-all text-micro text-l3">
                  {share.fixedSnapshotMissing
                    ? "固定版快照缺失，链接已停止访问"
                    : share.scopedFiles?.length
                      ? `${share.updateMode === "live" ? "持续更新" : "固定版本"} · ${share.scopedFiles.join("、")}${share.includeRecentQa ? " · 含近期助手问答" : ""}`
                      : "旧版持续更新 · 整个项目概况、白名单文本及近期助手问答"}
                </div>

                {expanded && share.comments.length > 0 && (
                  <div className="mt-2 space-y-1.5 pl-2">
                    {share.pendingComments > 0 && (
                      <div className="flex items-center justify-end">
                        <button
                          type="button"
                          onClick={() => void handleBringSelectedToDraft(share)}
                          className="rounded border border-hairline px-2 py-0.5 text-micro font-medium text-cta-pill-text hover:bg-hover"
                        >
                          带回主对话草稿
                        </button>
                      </div>
                    )}
                    {share.comments.map((c) => (
                      <div
                        key={c.id}
                        className={`rounded-lg border border-hairline px-2.5 py-2 ${
                          c.status === "pending" ? "bg-canvas" : "bg-canvas/45 opacity-65"
                        }`}
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="flex flex-wrap items-center gap-1.5 text-micro">
                            {c.status === "pending" && (
                              <input
                                type="checkbox"
                                checked={!!selectedCommentIds[c.id]}
                                onChange={(e) =>
                                  setSelectedCommentIds((prev) => ({
                                    ...prev,
                                    [c.id]: e.target.checked,
                                  }))
                                }
                                aria-label={`勾选批注 ${c.id}`}
                              />
                            )}
                            <span className="font-medium text-l1">{c.author}</span>
                            {c.refTitle && (
                              <span className="font-mono text-l3">@{c.refTitle}</span>
                            )}
                            {c.sourceVersion && (
                              <span className="text-l4">版本 {c.sourceVersion}</span>
                            )}
                            <span className="text-l4">
                              {formatGuestCommentStatusLabel(c.status)}
                            </span>
                          </div>
                          {c.status === "pending" && (
                            <div className="flex items-center gap-2">
                              <button
                                type="button"
                                onClick={() => void handleCopyCommentForAi(share, c)}
                                className="inline-flex items-center gap-1 text-micro font-medium text-cta-pill-text hover:underline"
                              >
                                <Check size={11} strokeWidth={2} aria-hidden="true" />
                                复制给 AI
                              </button>
                              <button
                                type="button"
                                onClick={() => void handleMarkCommentStatus(share.id, c.id, "replied")}
                                className="text-micro text-l3 hover:text-l1"
                              >
                                已答复
                              </button>
                              <button
                                type="button"
                                onClick={() => void handleMarkCommentStatus(share.id, c.id, "deferred")}
                                className="text-micro text-l3 hover:text-l1"
                              >
                                暂缓
                              </button>
                              <button
                                type="button"
                                onClick={() => void handleMarkCommentStatus(share.id, c.id, "dismissed")}
                                className="text-micro text-l4 hover:text-l1"
                              >
                                忽略
                              </button>
                            </div>
                          )}
                        </div>
                        <p className="mt-1 whitespace-pre-wrap text-xs text-l2">{c.body}</p>
                      </div>
                    ))}
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
