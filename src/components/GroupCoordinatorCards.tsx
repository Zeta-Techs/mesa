import { useEffect, useMemo, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import {
  AlertTriangle,
  ArrowRight,
  BookmarkCheck,
  BookmarkPlus,
  Check,
  CheckCircle2,
  Copy,
  GitBranch,
  PencilLine,
  Play,
  RotateCcw,
  SlidersHorizontal,
} from "lucide-react";
import { addProjectKnowledge } from "../assistant-desk";
import type { AppliedSettingsDto, MemberVoiceDto, RememberItem } from "../project-assistant";
import type { GroupMemberDto, GroupOverviewDto } from "../project-group";
import { absTime } from "../rel-time";
import { toast } from "../toast";
import type { ProjectConfigReadDto, ProjectMemoryDocumentDto } from "../types";
import ChatMarkdown from "./ChatMarkdown";
import {
  compactFieldClass,
  compactPrimaryActionClass,
  ghostActionClass,
  secondaryActionClass,
} from "./PageFrame";

/** 用户问的话：与聊天层 ConversationView 同款右侧圆角气泡，悬停露出复制与编辑重发 */
export function QuestionBubble({
  text,
  at,
  onEditResend,
}: {
  text: string;
  at?: string;
  onEditResend?: (text: string) => void;
}) {
  const [copied, setCopied] = useState(false);
  const btn =
    "inline-flex h-6 w-6 items-center justify-center rounded-md text-l3 transition-colors hover:bg-hover hover:text-l1";
  return (
    <div className="group/msg ccode-chat-user-row flex flex-col items-end">
      <div
        className="relative max-w-[70%] rounded-2xl bg-chat-bubble px-3.5 py-2 ccode-chat-user"
        title={at ? absTime(at) : undefined}
      >
        <p className="whitespace-pre-wrap break-words text-sm leading-6 text-l1">{text}</p>
        <div
          data-copy-skip=""
          className="absolute right-0 top-full mt-0.5 flex items-center gap-0.5 whitespace-nowrap opacity-0 transition-opacity group-hover/msg:opacity-100 focus-within:opacity-100"
        >
          <button
            type="button"
            className={btn}
            aria-label={copied ? "已复制" : "复制"}
            title="复制"
            onClick={() => {
              void navigator.clipboard
                ?.writeText(text)
                .then(() => {
                  setCopied(true);
                  window.setTimeout(() => setCopied(false), 1200);
                })
                .catch(() => {});
            }}
          >
            {copied ? (
              <Check size={12} strokeWidth={2} aria-hidden="true" />
            ) : (
              <Copy size={12} strokeWidth={1.8} aria-hidden="true" />
            )}
          </button>
          {onEditResend && (
            <button
              type="button"
              className={btn}
              aria-label="编辑后重发"
              title="编辑后重发：把这句放回输入框，改完再发"
              onClick={() => onEditResend(text)}
            >
              <PencilLine size={12} strokeWidth={1.8} aria-hidden="true" />
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

/** 项目群自动更新全局设定回执卡：默认展开展示刚写入的设定项，支持一键撤销恢复改前快照 */
export function AppliedSettingsCard({
  applied,
  projectPath,
  onChanged,
}: {
  applied: AppliedSettingsDto;
  projectPath: string | null;
  onChanged?: () => void;
}) {
  const [open, setOpen] = useState(true);
  const [reverted, setReverted] = useState(false);
  const [busy, setBusy] = useState(false);

  async function handleRevert() {
    if (!projectPath || busy) return;
    setBusy(true);
    try {
      const read = await invoke<ProjectConfigReadDto>("read_project_config", { path: projectPath });
      await invoke("write_project_config", {
        path: projectPath,
        config: { ...read.config, settings: applied.previousSettings },
        expectedVersion: read.version ?? null,
      });
      setReverted(true);
      toast("已撤销本次项目全局设定修改", "info");
      onChanged?.();
    } catch (reason) {
      toast(`撤销设定失败：${String(reason)}`, "error");
    } finally {
      setBusy(false);
    }
  }

  if (reverted) {
    return (
      <div className="mt-3 rounded-lg bg-inset/30 px-3 py-1.5 text-micro text-l4">
        已撤销 {applied.items.length} 项项目全局设定修改
      </div>
    );
  }

  return (
    <section
      aria-label="已自动更新项目全局设定"
      className="mt-3 rounded-xl border border-ok-text/30 bg-inset/40 px-3 py-2 text-micro text-l2"
    >
      <div className="flex flex-wrap items-center gap-2">
        <SlidersHorizontal size={13} strokeWidth={1.8} className="shrink-0 text-ok-text" aria-hidden="true" />
        <span className="min-w-0 flex-1 font-medium text-l1">
          已自动更新 {applied.items.length} 项项目全局设定
        </span>
        <div className="flex shrink-0 items-center gap-1.5">
          <button
            type="button"
            onClick={() => setOpen((v) => !v)}
            className="text-micro text-l3 hover:text-l1 hover:underline"
          >
            {open ? "收起明细" : "看改了哪"}
          </button>
          {projectPath && (
            <button
              type="button"
              disabled={busy}
              onClick={() => void handleRevert()}
              className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-micro text-l3 transition-colors hover:bg-hover hover:text-l1 disabled:opacity-40"
              title="恢复到本次修改前的项目全局设定"
            >
              <RotateCcw size={11} strokeWidth={1.8} aria-hidden="true" />
              <span>{busy ? "撤销中…" : "撤销"}</span>
            </button>
          )}
        </div>
      </div>
      {open && (
        <ul className="mt-2 space-y-1.5 border-t border-hairline/70 pt-2">
          {applied.items.map((item) => (
            <li
              key={item.key}
              className="flex items-start gap-1.5 rounded-md border border-hairline bg-canvas/70 px-2.5 py-1 text-micro leading-5"
            >
              <span className="shrink-0 text-l3">{item.key}：</span>
              <span className="min-w-0 flex-1 whitespace-pre-wrap break-words font-medium text-l1">{item.value}</span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

/**
 * 合并版项目知识卡：把单轮提议的 1–5 条长期规矩收进同一张紧凑卡片，
 * 支持勾选/微调后一键全部记下，并记住本次写入的条目编号供一键撤销，避免多张蓝按钮刷屏。
 */
export function RememberBundleCard({
  items,
  projectPath,
  onSaved,
}: {
  items: RememberItem[];
  projectPath: string | null;
  onSaved?: () => void;
}) {
  const [drafts, setDrafts] = useState<string[]>(() => items.map((it) => it.text));
  const [checked, setChecked] = useState<boolean[]>(() => items.map(() => true));
  const [editingIdx, setEditingIdx] = useState<number | null>(null);
  const [alreadySaved, setAlreadySaved] = useState<Set<string>>(() => new Set());
  const [savedIds, setSavedIds] = useState<string[]>([]);
  const [state, setState] = useState<"idle" | "busy" | "done" | "reverted">("idle");
  const [error, setError] = useState<string | null>(null);

  const itemsKey = useMemo(() => items.map((i) => i.text).join("\0"), [items]);

  useEffect(() => {
    setDrafts(items.map((it) => it.text));
    setChecked(items.map(() => true));
    setEditingIdx(null);
    setSavedIds([]);
    setState("idle");
    setError(null);
  }, [itemsKey]);

  useEffect(() => {
    if (!projectPath || items.length === 0) return;
    let stale = false;
    invoke<ProjectMemoryDocumentDto>("project_memory_read", { path: projectPath })
      .then((doc) => {
        if (stale) return;
        const active = new Set(
          doc.entries.filter((e) => e.meta.state === "active").map((e) => e.text.trim()),
        );
        setAlreadySaved(active);
        if (items.every((it) => active.has(it.text.trim()))) {
          setState("done");
        }
      })
      .catch(() => {});
    return () => {
      stale = true;
    };
  }, [projectPath, itemsKey]);

  const selectedIndices = drafts
    .map((text, idx) => ({ idx, text: text.trim() }))
    .filter(({ idx, text }) => checked[idx] && text.length > 0 && !alreadySaved.has(text));

  async function saveAll() {
    if (!projectPath || selectedIndices.length === 0 || state === "busy") return;
    setState("busy");
    setError(null);
    try {
      const before = await invoke<ProjectMemoryDocumentDto>("project_memory_read", {
        path: projectPath,
      }).catch(() => null);
      const beforeIds = new Set((before?.entries ?? []).map((e) => e.meta.id));
      for (const { text } of selectedIndices) {
        await addProjectKnowledge(projectPath, text);
      }
      const after = await invoke<ProjectMemoryDocumentDto>("project_memory_read", {
        path: projectPath,
      }).catch(() => null);
      const addedIds = (after?.entries ?? [])
        .filter((e) => e.meta.state === "active" && !beforeIds.has(e.meta.id))
        .map((e) => e.meta.id);
      setSavedIds(addedIds);
      setAlreadySaved((prev) => {
        const next = new Set(prev);
        for (const { text } of selectedIndices) next.add(text);
        return next;
      });
      setEditingIdx(null);
      setState("done");
      onSaved?.();
    } catch (reason) {
      setError(String(reason));
      setState("idle");
    }
  }

  async function revokeSaved() {
    if (!projectPath || savedIds.length === 0 || state === "busy") return;
    setState("busy");
    setError(null);
    try {
      for (const id of savedIds) {
        const doc = await invoke<ProjectMemoryDocumentDto>("project_memory_read", {
          path: projectPath,
        });
        const target = doc.entries.find((e) => e.meta.id === id && e.meta.state === "active");
        if (!target) continue;
        await invoke("project_memory_update", {
          path: projectPath,
          expectedRevision: doc.revision,
          id,
          action: "revoke",
          text: "",
          reason: "项目群一键撤销",
        });
      }
      setAlreadySaved((prev) => {
        const next = new Set(prev);
        for (const { text } of selectedIndices) next.delete(text);
        return next;
      });
      setSavedIds([]);
      setState("reverted");
      toast("已撤销本次记下的项目知识", "info");
      onSaved?.();
    } catch (reason) {
      setError(String(reason));
      setState("done");
    }
  }

  if (items.length === 0) return null;

  if (state === "reverted") {
    return (
      <div className="mt-3 rounded-lg bg-inset/30 px-3 py-1.5 text-micro text-l4">
        已撤销本次记进项目知识的 {items.length} 条规矩
      </div>
    );
  }

  if (state === "done") {
    return (
      <section
        aria-label="已记进项目知识"
        className="mt-3 flex flex-wrap items-center gap-2 rounded-xl border border-ok-text/30 bg-inset/40 px-3 py-2 text-micro text-l2"
      >
        <BookmarkCheck size={13} strokeWidth={1.8} className="shrink-0 text-ok-text" aria-hidden="true" />
        <span className="min-w-0 flex-1 font-medium text-l1">
          已记进项目知识（{items.length} 条），以后各步专家都会照办
        </span>
        {savedIds.length > 0 && (
          <button
            type="button"
            onClick={() => void revokeSaved()}
            className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-micro text-l3 transition-colors hover:bg-hover hover:text-l1"
          >
            <RotateCcw size={11} strokeWidth={1.8} aria-hidden="true" />
            <span>撤销</span>
          </button>
        )}
      </section>
    );
  }

  return (
    <section
      aria-label="记进项目知识"
      className="mt-3 rounded-xl border border-hairline bg-inset/30 px-3 py-2.5 text-xs"
    >
      <div className="mb-2 flex items-center gap-2 text-micro text-l3">
        <BookmarkPlus size={13} strokeWidth={1.8} className="shrink-0 text-l2" aria-hidden="true" />
        <span className="font-medium text-l1">
          {items.length > 1 ? `长期规矩（${items.length} 条）` : "长期规矩"}
        </span>
        <span className="truncate text-l4">记下后，各步专家都会照办</span>
      </div>
      <ul className="space-y-1.5">
        {drafts.map((text, idx) => {
          const isSaved = alreadySaved.has(text.trim());
          const isEditing = editingIdx === idx;
          return (
            <li
              key={`${idx}-${items[idx]?.text ?? ""}`}
              className="flex items-start gap-2 rounded-lg border border-hairline/70 bg-canvas/65 px-2.5 py-1.5"
            >
              {items.length > 1 && (
                <button
                  type="button"
                  role="checkbox"
                  aria-checked={isSaved || checked[idx]}
                  aria-label={`选择第 ${idx + 1} 条规矩`}
                  disabled={isSaved || state === "busy"}
                  onClick={() =>
                    setChecked((prev) => prev.map((v, i) => (i === idx ? !v : v)))
                  }
                  className={`mt-0.5 inline-flex size-4 shrink-0 items-center justify-center rounded border transition-colors ${
                    isSaved || checked[idx]
                      ? "border-cta bg-cta text-white"
                      : "border-field bg-canvas text-transparent"
                  } disabled:opacity-50`}
                >
                  <Check size={10} strokeWidth={2.4} aria-hidden="true" />
                </button>
              )}
              <div className="min-w-0 flex-1">
                {isEditing ? (
                  <textarea
                    className={`${compactFieldClass} min-h-10 w-full resize-y py-1 text-xs`}
                    value={text}
                    maxLength={300}
                    onChange={(e) =>
                      setDrafts((prev) => prev.map((v, i) => (i === idx ? e.target.value : v)))
                    }
                  />
                ) : (
                  <p className="whitespace-pre-wrap break-words text-xs leading-5 text-l1">{text}</p>
                )}
                {items[idx]?.source && (
                  <p className="mt-0.5 truncate text-micro text-l4">依据：{items[idx].source}</p>
                )}
              </div>
              {isSaved ? (
                <span className="shrink-0 text-micro text-ok-text">已记下</span>
              ) : (
                <button
                  type="button"
                  disabled={state === "busy"}
                  onClick={() => setEditingIdx((cur) => (cur === idx ? null : idx))}
                  className="shrink-0 rounded p-1 text-l4 transition-colors hover:bg-hover hover:text-l1"
                  aria-label={isEditing ? "完成修改" : "修改这条规矩"}
                  title={isEditing ? "完成修改" : "修改这条规矩"}
                >
                  <PencilLine size={11} strokeWidth={1.8} aria-hidden="true" />
                </button>
              )}
            </li>
          );
        })}
      </ul>
      {error && <p className="mt-2 break-words text-micro text-err-text">没记上：{error}</p>}
      <div className="mt-2.5 flex items-center justify-between gap-2">
        <span className="min-w-0 truncate text-micro text-l4">
          {items.length > 1 ? "取消勾选可跳过不需要的条目" : "点一下就记下，随时可撤销"}
        </span>
        <button
          type="button"
          className={compactPrimaryActionClass}
          disabled={state === "busy" || selectedIndices.length === 0}
          onClick={() => void saveAll()}
        >
          {state === "busy"
            ? "记下中…"
            : selectedIndices.length > 1
              ? `全部记进项目知识（${selectedIndices.length} 条）`
              : "记进项目知识"}
        </button>
      </div>
    </section>
  );
}

/**
 * 项目群主流底部的「专家协作实况条」：
 * 把正在干活、等你拍板、已交差待审阅交棒、或有待办待开工的步骤负责人直接带回群聊主流，
 * 避免群聊退化成单纯的客服问答窗口；全部步骤都空闲且无待办时自动隐藏不占位。
 */
export function GroupLiveActivityStrip({
  overview,
  launchingStepIndex,
  onOpenStep,
  onReviewStep,
  onKickoffStep,
  onOpenThread,
}: {
  overview: GroupOverviewDto;
  launchingStepIndex: number | null;
  onOpenStep: (stepIndex: number) => void;
  onReviewStep: (member: GroupMemberDto) => void;
  onKickoffStep: (member: GroupMemberDto) => void;
  onOpenThread: (threadId: string) => void;
}) {
  const activeMembers = overview.members.filter((m) => {
    if (m.state === "working" || m.state === "confirm" || m.state === "review") return true;
    if (m.state === "conflict" || m.state === "failed" || m.helpOpen > 0) return true;
    if ((m.inboxPendingCount ?? 0) > 0 || Boolean(m.staleUpstream)) return true;
    return false;
  });
  const activeThreads = overview.activeThreads ?? [];

  if (activeMembers.length === 0 && activeThreads.length === 0) return null;

  return (
    <section
      aria-label="团队实时进展与交接"
      className="space-y-2 rounded-xl border border-hairline bg-inset/35 px-3 py-2.5 text-xs"
    >
      <div className="flex items-center justify-between gap-2 text-micro text-l3">
        <span className="font-medium text-l2">团队实况与交接</span>
        <span className="text-l4">
          {activeMembers.filter((m) => m.state === "working").length > 0
            ? `${activeMembers.filter((m) => m.state === "working").length} 位正在干活`
            : `${activeMembers.length} 项待推进`}
        </span>
      </div>

      {activeMembers.length > 0 && (
        <ul className="space-y-1.5">
          {activeMembers.map((m) => {
            const nextMember = overview.members[m.stepIndex + 1] ?? null;
            const isWorking = m.state === "working";
            const isConfirm = m.state === "confirm" || m.helpOpen > 0;
            const isReview = m.state === "review";
            const isProblem = m.state === "failed" || m.state === "conflict";
            const isPendingStart =
              !isWorking && !isConfirm && !isReview && !isProblem && ((m.inboxPendingCount ?? 0) > 0 || Boolean(m.staleUpstream));
            const busy = launchingStepIndex === m.stepIndex;

            const toneBorder = isReview
              ? "border-ok-text/30 bg-canvas/80"
              : isConfirm
                ? "border-caution-text/35 bg-canvas/80"
                : isProblem
                  ? "border-err-text/35 bg-canvas/80"
                  : "border-hairline bg-canvas/75";

            const detail = isWorking
              ? m.liveNote || m.stateLabel || "正在按任务书执行"
              : isConfirm
                ? m.liveNote || (m.helpOpen > 0 ? `有 ${m.helpOpen} 个问题等你拍板` : "等待你的确认")
                : isReview
                  ? m.handbackSummary?.did || `已完成本轮产出，等你审阅${nextMember ? `并交给「${nextMember.shortName}」接棒` : ""}`
                  : isProblem
                    ? m.failure || (m.state === "conflict" ? "合并存在冲突待处理" : "本轮执行异常")
                    : m.staleUpstream
                      ? `上游「${m.staleUpstream}」已保存新成果${(m.inboxPendingCount ?? 0) > 0 ? ` · 另有 ${m.inboxPendingCount} 件待办` : ""}`
                      : `待办箱有 ${m.inboxPendingCount} 件交代事项`;

            return (
              <li
                key={m.id}
                className={`flex flex-wrap items-center gap-2 rounded-lg border px-2.5 py-2 ${toneBorder}`}
              >
                <span
                  className={`inline-flex size-6 shrink-0 items-center justify-center rounded-md text-micro font-medium ${
                    isWorking
                      ? "bg-cta/15 text-cta"
                      : isReview
                        ? "bg-ok-text/15 text-ok-text"
                        : isConfirm
                          ? "bg-caution-text/15 text-caution-text"
                          : isProblem
                            ? "bg-err-text/15 text-err-text"
                            : "bg-inset text-l2"
                  }`}
                >
                  {m.avatar}
                </span>
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <button
                      type="button"
                      onClick={() => onOpenStep(m.stepIndex)}
                      className="font-medium text-l1 hover:underline"
                    >
                      {m.shortName}
                    </button>
                    {isWorking && (
                      <span className="inline-flex items-center gap-1 text-micro text-cta">
                        <span className="size-1.5 animate-pulse rounded-full bg-cta" aria-hidden="true" />
                        干活中
                      </span>
                    )}
                    {isConfirm && <span className="text-micro font-medium text-caution-text">等你拍板</span>}
                    {isReview && (
                      <span className="inline-flex items-center gap-1 text-micro text-ok-text">
                        <CheckCircle2 size={11} strokeWidth={2} aria-hidden="true" />
                        已交差
                      </span>
                    )}
                    {isProblem && (
                      <span className="inline-flex items-center gap-1 text-micro text-err-text">
                        <AlertTriangle size={11} strokeWidth={2} aria-hidden="true" />
                        {m.state === "conflict" ? "待解冲突" : "出错"}
                      </span>
                    )}
                    {isReview && m.checksPassed > 0 && m.checksBlocked === 0 && (
                      <span className="text-micro text-l4">· 核验通过 {m.checksPassed}</span>
                    )}
                    {isReview && nextMember && (
                      <span className="inline-flex items-center gap-0.5 text-micro text-l3">
                        <ArrowRight size={10} strokeWidth={2} aria-hidden="true" />
                        <span>下一棒：{nextMember.shortName}</span>
                      </span>
                    )}
                  </div>
                  <p className="mt-0.5 truncate text-micro text-l3" title={detail}>
                    {detail}
                  </p>
                </div>
                <div className="flex shrink-0 items-center gap-1.5">
                  {isReview ? (
                    <button
                      type="button"
                      onClick={() => onReviewStep(m)}
                      className={compactPrimaryActionClass}
                    >
                      {nextMember ? `审阅并交棒「${nextMember.shortName}」` : "去审阅保存"}
                    </button>
                  ) : isConfirm || isProblem ? (
                    <button
                      type="button"
                      onClick={() => onOpenStep(m.stepIndex)}
                      className={secondaryActionClass}
                    >
                      {isConfirm ? "去拍板" : "去处理"}
                    </button>
                  ) : isWorking ? (
                    <button
                      type="button"
                      onClick={() => onOpenStep(m.stepIndex)}
                      className={ghostActionClass}
                    >
                      看实时进展
                    </button>
                  ) : isPendingStart ? (
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => onKickoffStep(m)}
                      className={`${compactPrimaryActionClass} gap-1`}
                    >
                      <Play size={11} strokeWidth={2} aria-hidden="true" />
                      <span>{busy ? "启动中…" : "直接开工"}</span>
                    </button>
                  ) : null}
                </div>
              </li>
            );
          })}
        </ul>
      )}

      {activeThreads.length > 0 && (
        <div className="flex flex-wrap items-center gap-1.5 border-t border-hairline/70 pt-2">
          <span className="inline-flex items-center gap-1 text-micro text-l4">
            <GitBranch size={11} strokeWidth={1.8} aria-hidden="true" />
            <span>在办接力：</span>
          </span>
          {activeThreads.slice(0, 4).map((th) => (
            <button
              key={th.id}
              type="button"
              onClick={() => onOpenThread(th.id)}
              className="inline-flex max-w-[16rem] items-center gap-1 rounded-md border border-hairline bg-canvas/70 px-2 py-0.5 text-micro text-l2 transition-colors hover:border-field hover:text-l1"
            >
              <span className="truncate">{th.title}</span>
              <span className="shrink-0 text-l4">· {th.statusLabel}</span>
            </button>
          ))}
        </div>
      )}
    </section>
  );
}

/**
 * 统筹唤出的真实专家冒泡：当项目统筹通过 `ask` 邀请某位步骤负责人或岗位专家直接表态时，
 * 界面直接以对方头像、名义和实际模型渲染这段原话，并附「进工位 / 直接开工」快捷入口。
 */
export function MemberVoicesBlock({
  voices,
  projectPath,
  onOpenOwner,
  onKickoffOwner,
}: {
  voices: readonly MemberVoiceDto[];
  projectPath: string | null;
  onOpenOwner?: (stepIndex: number) => void;
  onKickoffOwner?: (stepIndex: number) => void;
}) {
  if (voices.length === 0) return null;
  return (
    <div className="mt-3 space-y-2.5" aria-label="受邀专家实名发言">
      {voices.map((v, idx) => {
        const isStepOwner = typeof v.stepIndex === "number" && v.stepIndex >= 0 && !v.expertId;
        return (
          <section
            key={`${v.shortName}-${idx}`}
            aria-label={`${v.shortName} 的实名发言`}
            className="rounded-xl border border-hairline bg-inset/35 px-3 py-2.5"
          >
            <div className="mb-1.5 flex flex-wrap items-center gap-2">
              <span
                className="flex size-5 shrink-0 items-center justify-center rounded-full border border-field bg-canvas text-micro font-medium text-l1"
                aria-hidden="true"
              >
                {v.avatar || v.shortName.slice(0, 1)}
              </span>
              {isStepOwner && onOpenOwner ? (
                <button
                  type="button"
                  onClick={() => onOpenOwner(v.stepIndex!)}
                  className="text-xs font-medium text-l1 hover:underline"
                  title={`进入「${v.shortName}」工位`}
                >
                  {v.shortName}
                </button>
              ) : (
                <span className="text-xs font-medium text-l1">{v.shortName}</span>
              )}
              <span className="rounded bg-canvas/80 px-1.5 py-0.5 text-micro text-l3">
                受邀发言{v.modelLabel ? ` · ${v.modelLabel}` : ""}
              </span>
              {isStepOwner && (onOpenOwner || onKickoffOwner) && (
                <div className="ml-auto flex shrink-0 items-center gap-1.5">
                  {onOpenOwner && (
                    <button
                      type="button"
                      onClick={() => onOpenOwner(v.stepIndex!)}
                      className="rounded px-1.5 py-0.5 text-micro text-l3 transition-colors hover:bg-hover hover:text-l1"
                    >
                      进工位
                    </button>
                  )}
                  {onKickoffOwner && (
                    <button
                      type="button"
                      onClick={() => onKickoffOwner(v.stepIndex!)}
                      className="inline-flex items-center gap-1 rounded-md border border-cta/35 bg-cta/10 px-2 py-0.5 text-micro font-medium text-cta transition-colors hover:bg-cta/15"
                    >
                      <Play size={10} strokeWidth={2.2} aria-hidden="true" />
                      <span>直接开工</span>
                    </button>
                  )}
                </div>
              )}
            </div>
            <div className="text-xs leading-5 text-l1">
              <ChatMarkdown text={v.reply} cwd={projectPath} />
            </div>
          </section>
        );
      })}
    </div>
  );
}
