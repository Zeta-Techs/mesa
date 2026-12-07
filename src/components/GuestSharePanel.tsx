import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { Check, Copy, Eye, Link2, MessageSquareText, Trash2 } from "lucide-react";
import type { ProjectDto } from "../types";
import { toast } from "../toast";
import { fieldClass as baseFieldClass, paneOutlineButtonClass } from "./PageFrame";
import {
  GUEST_TTL_OPTIONS,
  formatGuestCommentForAi,
  formatShareRemaining,
  type GuestCommentDto,
  type GuestShareCreatedDto,
  type GuestShareDto,
} from "../guest-share";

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
    let off: (() => void) | null = null;
    void listen("guest-share-updated", () => {
      void reload();
    }).then((f) => {
      off = f;
    });
    return () => off?.();
  }, []);

  async function handleCreate() {
    if (!projectPath) {
      toast("请先在 Mesa 里新建或添加一个项目", "info");
      return;
    }
    setCreating(true);
    try {
      const created = await invoke<GuestShareCreatedDto>("guest_share_create", {
        projectPath,
        label: label.trim(),
        ttlHours,
        allowComments,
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
    } finally {
      setCreating(false);
    }
  }

  async function handleRevoke(share: GuestShareDto) {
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

  async function handleDismissComment(shareId: string, commentId: string) {
    try {
      await invoke("guest_share_mark_comment", {
        shareId,
        commentId,
        status: "dismissed",
      });
      await reload();
    } catch (err) {
      toast(String(err), "error");
    }
  }

  const activeCount = shares.filter((s) => !s.expired).length;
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
            复用上方本地加密通道（零云端中转），为单个项目生成带有效期的只读分享链接：对方免配对即可查看脱敏进度与文档，
            留下的批注只会进下方待审队列、由你确认后再发给 AI，随时可一键撤销。
          </p>
        </div>
        <span className="text-micro text-l4">
          {activeCount > 0 ? `有效链接 ${activeCount} 条` : "暂无围观链接"}
        </span>
      </div>

      {(!serverRunning || !tunnelReady) && (
        <div className="mt-2.5 rounded-lg border border-hairline bg-canvas/55 px-3 py-2 text-micro text-l3">
          {!serverRunning
            ? "提示：请先打开上方「手机工作台」总开关并开启 Cloudflare / Tailscale / 自定义 HTTPS 通道，导师才能从外网打开生成的链接。"
            : "提示：当前还未开启外网加密通道，现在生成的链接仅限本机测试；开启上方通道后即可直接分享给导师或同门。"}
        </div>
      )}

      {/* 新建围观链接 */}
      <div className="mt-3 flex flex-wrap items-center gap-2">
        <select
          value={projectPath}
          onChange={(e) => setProjectPath(e.target.value)}
          aria-label="选择要围观的项目"
          className={`${inputClass} max-w-[14rem] text-xs`}
          disabled={projects.length === 0 || creating}
        >
          {projects.length === 0 ? (
            <option value="">暂无已注册项目</option>
          ) : (
            projects.map((p) => (
              <option key={p.path} value={p.path}>
                {p.name}
              </option>
            ))
          )}
        </select>

        <input
          type="text"
          value={label}
          onChange={(e) => setLabel(e.target.value)}
          placeholder="备注（如：给张老师看综述）"
          maxLength={60}
          className={`${inputClass} w-48 text-xs`}
        />

        <select
          value={ttlHours}
          onChange={(e) => setTtlHours(Number(e.target.value))}
          aria-label="链接有效期"
          className={`${inputClass} w-24 text-xs`}
        >
          {GUEST_TTL_OPTIONS.map((opt) => (
            <option key={opt.hours} value={opt.hours}>
              {opt.label}
            </option>
          ))}
        </select>

        <label className="inline-flex cursor-pointer items-center gap-1.5 text-xs text-l2">
          <input
            type="checkbox"
            checked={allowComments}
            onChange={(e) => setAllowComments(e.target.checked)}
            className="accent-cta"
          />
          允许留批注
        </label>

        <button
          type="button"
          disabled={creating || !projectPath}
          onClick={() => void handleCreate()}
          className={`${paneOutlineButtonClass} ml-auto`}
        >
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

                {expanded && share.comments.length > 0 && (
                  <div className="mt-2 space-y-1.5 pl-2">
                    {share.comments.map((c) => (
                      <div
                        key={c.id}
                        className={`rounded-lg border border-hairline px-2.5 py-2 ${
                          c.status === "pending" ? "bg-canvas" : "bg-canvas/45 opacity-65"
                        }`}
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="flex flex-wrap items-center gap-1.5 text-micro">
                            <span className="font-medium text-l1">{c.author}</span>
                            {c.refTitle && (
                              <span className="font-mono text-l3">@{c.refTitle}</span>
                            )}
                            <span className="text-l4">
                              {c.status === "applied"
                                ? "已采纳"
                                : c.status === "dismissed"
                                  ? "已忽略"
                                  : "待你决定"}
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
                                onClick={() => void handleDismissComment(share.id, c.id)}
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
