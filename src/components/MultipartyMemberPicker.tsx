import { useEffect, useMemo, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { History, Lock, Search, Sparkles, UserPlus } from "lucide-react";
import { Modal } from "./Modal";
import { useAppStore } from "../store";
import { IS_WINDOWS } from "../hotkeys";
import { pathWithin, samePath } from "../path-utils";
import { sessionDisplayTitle } from "../quick-chat";
import {
  dedupeMemberNickname,
  MAX_MULTIPARTY_MEMBERS,
  nextMemberId,
  type MultipartyMemberDto,
  type SpeakingEligibilityDto,
} from "../multiparty";
import type { Gateway, Profile, SessionMetaDto } from "../types";

type PickerTab = "fresh" | "session";

function modelsForConnection(
  connId: string,
  profiles: readonly Profile[],
  gateways: readonly Gateway[],
): string[] {
  if (connId.startsWith("gw:")) {
    const gwId = connId.slice(3);
    const gw = gateways.find((g) => g.id === gwId);
    return (gw?.models ?? [])
      .filter((m) => m.id.trim() && m.status !== "stale")
      .map((m) => m.id.trim());
  }
  const prof = profiles.find((p) => p.id === connId);
  return (prof?.models ?? []).map((m) => m.trim()).filter(Boolean);
}

function defaultNicknameFor(item: SpeakingEligibilityDto, model: string): string {
  if (model.trim()) {
    const tail = model.split("/").pop() ?? model;
    if (tail.length <= 18) return tail;
  }
  return item.name;
}

/**
 * 拉入只读成员弹窗（聊天层多人对话第一期）：
 * - 新开成员：选已通过物理只读校验的连接（直连网关 / 按量 API / 四家只读官方 CLI）与模型；
 * - 拉进已有会话：从历史会话中选一段，以 M1 只读摘录带入其近期上下文，绝不改写原会话文件。
 * 官方登录的 Antigravity CLI 与非只读官方 CLI 一律置灰并明示原因。
 */
export default function MultipartyMemberPicker({
  open,
  cwd,
  existingMembers,
  onClose,
  onAddMember,
}: {
  open: boolean;
  cwd?: string | null;
  existingMembers: readonly MultipartyMemberDto[];
  onClose: () => void;
  onAddMember: (member: MultipartyMemberDto) => Promise<string | null> | void;
}) {
  const profiles = useAppStore((s) => s.profiles);
  const gateways = useAppStore((s) => s.gateways);
  const sessions = useAppStore((s) => s.sessions);

  const [tab, setTab] = useState<PickerTab>("fresh");
  const [loading, setLoading] = useState(false);
  const [eligibility, setEligibility] = useState<SpeakingEligibilityDto[]>([]);
  const [selectedConnId, setSelectedConnId] = useState("");
  const [model, setModel] = useState("");
  const [nickname, setNickname] = useState("");
  const [note, setNote] = useState("");
  const [sessionQuery, setSessionQuery] = useState("");
  const [selectedSession, setSelectedSession] = useState<SessionMetaDto | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    if (!open) return;
    let alive = true;
    setError(null);
    setNote("");
    setSessionQuery("");
    setSelectedSession(null);
    setLoading(true);
    invoke<SpeakingEligibilityDto[]>("multiparty_speaking_eligibility")
      .then((list) => {
        if (!alive) return;
        setEligibility(list);
        const firstOk = list.find((x) => x.eligible);
        if (firstOk) {
          setSelectedConnId(firstOk.id);
          const ms = modelsForConnection(firstOk.id, profiles, gateways);
          const m0 = ms[0] ?? "";
          setModel(m0);
          setNickname(dedupeMemberNickname(defaultNicknameFor(firstOk, m0), existingMembers));
        } else {
          setSelectedConnId("");
          setModel("");
          setNickname("");
        }
      })
      .catch((e) => {
        if (!alive) return;
        setError(String(e));
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
    // 每次打开重拉一次最新只读资格
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  const sortedEligibility = useMemo(() => {
    const ok = eligibility.filter((x) => x.eligible);
    const blocked = eligibility.filter((x) => !x.eligible);
    return { ok, blocked };
  }, [eligibility]);

  const selectedConn = useMemo(
    () => eligibility.find((x) => x.id === selectedConnId) ?? null,
    [eligibility, selectedConnId],
  );

  const availableModels = useMemo(
    () => (selectedConnId ? modelsForConnection(selectedConnId, profiles, gateways) : []),
    [selectedConnId, profiles, gateways],
  );

  const filteredSessions = useMemo(() => {
    const q = sessionQuery.trim().toLowerCase();
    const list = sessions
      .filter((s) => !s.archived && Boolean(s.filePath))
      .filter((s) => {
        if (!q) return true;
        const title = sessionDisplayTitle(s).toLowerCase();
        return (
          title.includes(q) ||
          s.agent.toLowerCase().includes(q) ||
          (s.projectPath ?? "").toLowerCase().includes(q)
        );
      });
    // 当前目录会话优先
    return [...list]
      .sort((a, b) => {
        if (cwd) {
          const aHere =
            Boolean(a.projectPath) &&
            (samePath(a.projectPath, cwd, IS_WINDOWS) || pathWithin(a.projectPath, cwd, IS_WINDOWS));
          const bHere =
            Boolean(b.projectPath) &&
            (samePath(b.projectPath, cwd, IS_WINDOWS) || pathWithin(b.projectPath, cwd, IS_WINDOWS));
          if (aHere !== bHere) return aHere ? -1 : 1;
        }
        return (b.updatedAt || "").localeCompare(a.updatedAt || "");
      })
      .slice(0, 30);
  }, [sessions, sessionQuery, cwd]);

  function handleSelectConnection(item: SpeakingEligibilityDto) {
    if (!item.eligible) return;
    setSelectedConnId(item.id);
    const ms = modelsForConnection(item.id, profiles, gateways);
    const nextModel = ms[0] ?? "";
    setModel(nextModel);
    if (tab === "fresh" || !selectedSession) {
      setNickname(dedupeMemberNickname(defaultNicknameFor(item, nextModel), existingMembers));
    }
    setError(null);
  }

  function handlePickSession(s: SessionMetaDto) {
    setSelectedSession(s);
    const title = sessionDisplayTitle(s);
    const short = title.length > 14 ? title.slice(0, 14) : title;
    setNickname(dedupeMemberNickname(short || s.agent, existingMembers));
    // 优先沿用该会话原来的连接（前提是通过物理只读校验），否则保持当前已选合法连接
    if (s.profileId) {
      const match = eligibility.find((e) => e.id === s.profileId && e.eligible);
      if (match) {
        setSelectedConnId(match.id);
        const ms = modelsForConnection(match.id, profiles, gateways);
        setModel(ms[0] ?? "");
      }
    }
    setError(null);
  }

  async function handleConfirm() {
    if (submitting) return;
    if (existingMembers.length >= MAX_MULTIPARTY_MEMBERS) {
      setError(`每个对话最多拉入 ${MAX_MULTIPARTY_MEMBERS} 位只读成员`);
      return;
    }
    if (!selectedConn || !selectedConn.eligible) {
      setError("请选择一条支持物理只读的连接");
      return;
    }
    if (tab === "session" && !selectedSession) {
      setError("请先从下方选择一段已有会话");
      return;
    }
    const cleanName = nickname.trim();
    if (!cleanName) {
      setError("请填写成员昵称（用于 @ 点名）");
      return;
    }
    const member: MultipartyMemberDto = {
      id: nextMemberId(existingMembers),
      name: cleanName,
      agent: selectedConn.agent,
      profileId: selectedConn.id,
      model: model.trim(),
      effort: null,
      note: note.trim() ? note.trim() : null,
      sourceSession:
        tab === "session" && selectedSession
          ? {
              agent: selectedSession.agent,
              sessionId: selectedSession.sessionId,
              filePath: selectedSession.filePath,
              title: sessionDisplayTitle(selectedSession),
            }
          : null,
    };
    setSubmitting(true);
    setError(null);
    try {
      const err = await onAddMember(member);
      if (err) {
        setError(err);
      } else {
        onClose();
      }
    } catch (e) {
      setError(String(e));
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <Modal
      open={open}
      onClose={onClose}
      size="md"
      title={
        <span className="inline-flex items-center gap-2">
          <UserPlus size={15} strokeWidth={1.8} aria-hidden="true" />
          <span>拉人一起聊（只读成员）</span>
        </span>
      }
      description="拉入的成员只在你 @ 点名时以只读方式作答，绝不改文件；每人每句最多作答 1 轮。"
      footer={
        <div className="flex items-center justify-between gap-2">
          <span className="text-micro text-l4">
            已拉 {existingMembers.length} / {MAX_MULTIPARTY_MEMBERS} 位
          </span>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={onClose}
              className="rounded-md border border-hairline px-3 py-1.5 text-xs text-l2 hover:bg-hover hover:text-l1"
            >
              取消
            </button>
            <button
              type="button"
              disabled={submitting || !selectedConn?.eligible || (tab === "session" && !selectedSession)}
              onClick={() => void handleConfirm()}
              className="rounded-md border border-cta-bd bg-cta px-3 py-1.5 text-xs font-medium text-cta-text hover:brightness-105 disabled:opacity-45"
            >
              {submitting ? "正在拉入…" : "拉入本对话"}
            </button>
          </div>
        </div>
      }
    >
      <div className="space-y-4">
        {/* 两种拉人方式切换 */}
        <div role="tablist" aria-label="拉人方式" className="grid grid-cols-2 gap-1.5 rounded-lg bg-inset p-1">
          <button
            type="button"
            role="tab"
            aria-selected={tab === "fresh"}
            onClick={() => {
              setTab("fresh");
              setError(null);
            }}
            className={`inline-flex items-center justify-center gap-1.5 rounded-md px-2.5 py-1.5 text-xs font-medium transition-colors ${
              tab === "fresh" ? "bg-canvas text-l1 shadow-xs" : "text-l3 hover:text-l1"
            }`}
          >
            <Sparkles size={12.5} strokeWidth={1.8} aria-hidden="true" />
            <span>新开成员</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === "session"}
            onClick={() => {
              setTab("session");
              setError(null);
            }}
            className={`inline-flex items-center justify-center gap-1.5 rounded-md px-2.5 py-1.5 text-xs font-medium transition-colors ${
              tab === "session" ? "bg-canvas text-l1 shadow-xs" : "text-l3 hover:text-l1"
            }`}
          >
            <History size={12.5} strokeWidth={1.8} aria-hidden="true" />
            <span>拉进已有会话</span>
          </button>
        </div>

        {/* 方式二：选择已有会话 */}
        {tab === "session" && (
          <div className="space-y-2">
            <p className="rounded-lg border border-hairline bg-inset/60 px-3 py-2 text-micro leading-5 text-l3">
              第一期采用只读摘录方式（每次点名自动带入该会话最近上下文，上限 12K 字），绝不改写原会话文件。
            </p>
            <div className="relative">
              <Search
                size={13}
                strokeWidth={1.8}
                aria-hidden="true"
                className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-l4"
              />
              <input
                type="text"
                value={sessionQuery}
                onChange={(e) => setSessionQuery(e.target.value)}
                placeholder="搜索历史对话标题或目录…"
                className="h-8 w-full rounded-lg border border-field bg-canvas pl-8 pr-2.5 text-xs text-l1 outline-none focus:border-cta"
              />
            </div>
            <div className="max-h-36 space-y-1 overflow-y-auto rounded-lg border border-hairline bg-canvas/50 p-1.5">
              {filteredSessions.length === 0 ? (
                <p className="py-4 text-center text-micro text-l4">没有匹配的历史会话</p>
              ) : (
                filteredSessions.map((s) => {
                  const picked =
                    selectedSession?.agent === s.agent && selectedSession?.sessionId === s.sessionId;
                  return (
                    <button
                      key={`${s.agent}:${s.sessionId}`}
                      type="button"
                      onClick={() => handlePickSession(s)}
                      className={`flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs transition-colors ${
                        picked ? "bg-cta/15 text-l1" : "text-l2 hover:bg-hover"
                      }`}
                    >
                      <History size={12} strokeWidth={1.8} aria-hidden="true" className="shrink-0 text-l4" />
                      <span className="min-w-0 flex-1 truncate">{sessionDisplayTitle(s)}</span>
                      <span className="shrink-0 font-mono text-micro text-l4">{s.agent}</span>
                    </button>
                  );
                })
              )}
            </div>
          </div>
        )}

        {/* 选择只读说话连接 */}
        <div className="space-y-1.5">
          <div className="flex items-center justify-between">
            <span className="text-xs font-medium text-l1">
              {tab === "session" ? "选择替它作答的只读连接" : "选择只读连接"}
            </span>
            {loading && <span className="text-micro text-l4">正在核对只读能力…</span>}
          </div>
          <div className="max-h-44 space-y-1 overflow-y-auto rounded-lg border border-hairline bg-canvas/50 p-1.5">
            {sortedEligibility.ok.length === 0 && !loading && (
              <p className="px-2 py-3 text-xs text-warn-text">
                暂无支持物理只读的连接。请先在连接页配置直连网关、按量 API，或安装 Claude Code / Codex / Kimi / Grok CLI。
              </p>
            )}
            {sortedEligibility.ok.map((item) => {
              const active = item.id === selectedConnId;
              return (
                <button
                  key={item.id}
                  type="button"
                  data-eligible-conn={item.id}
                  onClick={() => handleSelectConnection(item)}
                  className={`flex w-full items-center justify-between gap-2 rounded-md px-2.5 py-1.5 text-left text-xs transition-colors ${
                    active ? "bg-cta/15 font-medium text-l1" : "text-l2 hover:bg-hover"
                  }`}
                >
                  <span className="min-w-0 truncate">{item.name}</span>
                  <span className="shrink-0 rounded bg-inset px-1.5 py-0.5 text-micro text-l3">
                    {item.mode === "direct" ? "直连只读" : "只读 CLI"}
                  </span>
                </button>
              );
            })}
            {sortedEligibility.blocked.length > 0 && (
              <div className="mt-1 border-t border-hairline/70 pt-1.5">
                <p className="px-2 pb-1 text-micro text-l4">不可作为只读说话成员的连接</p>
                {sortedEligibility.blocked.map((item) => (
                  <div
                    key={item.id}
                    data-blocked-conn={item.id}
                    aria-disabled="true"
                    className="rounded-md px-2.5 py-1.5 opacity-60"
                  >
                    <div className="flex items-center gap-1.5 text-xs text-l3">
                      <Lock size={11} strokeWidth={1.8} aria-hidden="true" className="shrink-0" />
                      <span className="truncate">{item.name}</span>
                    </div>
                    {item.reason && (
                      <p className="mt-0.5 pl-4 text-micro leading-4 text-l4">{item.reason}</p>
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>

        {/* 模型、昵称与可选视角 */}
        <div className="grid grid-cols-2 gap-3">
          <label className="space-y-1">
            <span className="block text-xs text-l2">@ 点名昵称</span>
            <input
              type="text"
              value={nickname}
              onChange={(e) => setNickname(e.target.value)}
              placeholder="例如：Claude / 审查"
              className="h-8 w-full rounded-lg border border-field bg-canvas px-2.5 text-xs text-l1 outline-none focus:border-cta"
            />
          </label>
          <label className="space-y-1">
            <span className="block text-xs text-l2">模型</span>
            {availableModels.length > 0 ? (
              <select
                value={model}
                onChange={(e) => setModel(e.target.value)}
                className="h-8 w-full rounded-lg border border-field bg-canvas px-2 text-xs text-l1 outline-none focus:border-cta"
              >
                {availableModels.map((m) => (
                  <option key={m} value={m}>
                    {m}
                  </option>
                ))}
              </select>
            ) : (
              <input
                type="text"
                value={model}
                onChange={(e) => setModel(e.target.value)}
                placeholder="默认模型（可留空）"
                className="h-8 w-full rounded-lg border border-field bg-canvas px-2.5 text-xs text-l1 outline-none focus:border-cta"
              />
            )}
          </label>
        </div>

        <label className="block space-y-1">
          <span className="block text-xs text-l2">视角说明（可选）</span>
          <input
            type="text"
            value={note}
            onChange={(e) => setNote(e.target.value)}
            placeholder="例如：侧重并发安全与边界条件 / 从审稿人视角挑逻辑漏洞"
            className="h-8 w-full rounded-lg border border-field bg-canvas px-2.5 text-xs text-l1 outline-none focus:border-cta"
          />
        </label>

        {error && (
          <p role="alert" className="rounded-lg border border-warn-bd/60 bg-warn-bg/40 px-3 py-2 text-xs text-warn-text">
            {error}
          </p>
        )}
      </div>
    </Modal>
  );
}
