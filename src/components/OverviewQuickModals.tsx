import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import {
  Check,
  ChevronLeft,
  ChevronRight,
  Plus,
  Trash2,
  X,
} from "lucide-react";
import type { AgentInstructionStoreDto } from "../agent-instructions";
import { createImeLock } from "../ime-guard";
import {
  effectiveProjectRules,
  isSettingPlaceholder,
  settingParts,
  uniqueRuleLines,
} from "../project-context";
import {
  partitionMemoryLifecycle,
  type MemoryCandidateDto,
} from "../project-memory-lifecycle";
import {
  activeProfileGroups,
  profileStatus,
  type ResearchProfileDto,
} from "../research-profile";
import { useAppStore } from "../store";
import { toast } from "../toast";
import type { ProjectConfigReadDto } from "../types";
import { confirmDialog } from "./ConfirmDialog";
import type { DirEntryDto } from "./FileTree";
import { Modal } from "./Modal";
import { Toggle } from "./PageFrame";
import Select from "./Select";

export type OverviewQuickModalKind = "instructions" | "memory";

export interface OverviewQuickModalReq {
  kind: OverviewQuickModalKind;
  /** 已登记项目根路径（随手聊为 null） */
  projectRoot: string | null;
  /** 面板标题里的展示名（如项目名或「随手聊」） */
  projectLabel: string;
}

type Listener = (req: OverviewQuickModalReq) => void;
const listeners = new Set<Listener>();

/** 从工作概览的「指令 / 记忆」行原地弹出精简编辑弹窗，无需跳去整页设置 */
export function openOverviewQuickModal(req: OverviewQuickModalReq): void {
  for (const fn of listeners) fn(req);
}

interface FilePreviewRes {
  text: string;
  truncated: boolean;
  revision: string | null;
  readOnlyReason: string | null;
  encoding: string | null;
}

interface ProjectMemoryDoc {
  revision: string;
  legacyText: string;
  entries: Array<{
    meta: {
      id: string;
      createdAt: string;
      goalName: string;
      sourceVersion: string | null;
      state: string;
      replaces: string | null;
      reason: string;
    };
    text: string;
    stalePaths: string[];
  }>;
  candidates?: MemoryCandidateDto[];
}

const TOOL_SETTING_PREFIX = "科研工具/";
const PROFILE_CATEGORIES = [
  "研究方向",
  "常用方法",
  "写作偏好",
  "数据处理习惯",
  "导师意见",
  "其他",
] as const;

/** 拆出项目设置里的自由规则行，保存时原样保留科研工具与模板占位项 */
function splitProjectRuleLines(lines: readonly string[]): {
  preserved: string[];
  freeText: string;
} {
  const preserved: string[] = [];
  const free: string[] = [];
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith(TOOL_SETTING_PREFIX) || isSettingPlaceholder(line)) {
      preserved.push(line);
      continue;
    }
    free.push(line);
  }
  return { preserved, freeText: free.join("\n") };
}

function mergeProjectRuleLines(preserved: readonly string[], freeText: string): string[] {
  const free = freeText
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  // 保持已有科研工具行与占位槽不丢失，仅替换用户自由编写的规则行
  const toolLines = preserved.filter((line) => line.startsWith(TOOL_SETTING_PREFIX));
  const slotLines = preserved
    .filter((line) => !line.startsWith(TOOL_SETTING_PREFIX))
    .map((line) => {
      const { q, answer } = settingParts(line);
      return `${q}：${answer || "（待填）"}`;
    });
  return uniqueRuleLines([...slotLines, ...free, ...toolLines]);
}

function InstructionsQuickModal({
  projectRoot,
  projectLabel,
  onClose,
}: {
  projectRoot: string | null;
  projectLabel: string;
  onClose: () => void;
}) {
  const hasProject = Boolean(projectRoot);
  const [view, setView] = useState<"project" | "personal">(hasProject ? "project" : "personal");
  const [scope, setScope] = useState<"shared" | "private">("shared");

  // 共享仓库指令（AGENTS.md / CLAUDE.md）
  const [sharedDocName, setSharedDocName] = useState("AGENTS.md");
  const [sharedDocPath, setSharedDocPath] = useState<string | null>(null);
  const [sharedRevision, setSharedRevision] = useState<string | null>(null);
  const [sharedEncoding, setSharedEncoding] = useState<string | null>(null);
  const [sharedReadOnly, setSharedReadOnly] = useState<string | null>(null);
  const [sharedSaved, setSharedSaved] = useState("");
  const [sharedDraft, setSharedDraft] = useState("");

  // 仅限本项目 Mesa 规则（不改 git 仓库文件）
  const [privatePreserved, setPrivatePreserved] = useState<string[]>([]);
  const [privateSaved, setPrivateSaved] = useState("");
  const [privateDraft, setPrivateDraft] = useState("");

  // 全局个人默认指令
  const [personalSaved, setPersonalSaved] = useState("");
  const [personalDraft, setPersonalDraft] = useState("");

  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const imeRef = useRef(createImeLock());
  useEffect(() => () => imeRef.current.dispose(), []);

  const loadSharedDoc = useCallback(async (root: string) => {
    const top = await invoke<DirEntryDto[]>("list_dir", {
      path: root,
      showHidden: false,
    }).catch(() => [] as DirEntryDto[]);
    const agentsDoc = top.find((e) => !e.isDir && /^AGENTS\.md$/i.test(e.name));
    const claudeDoc = top.find((e) => !e.isDir && /^CLAUDE\.md$/i.test(e.name));
    const hit = agentsDoc ?? claudeDoc ?? null;
    if (!hit) {
      setSharedDocName("AGENTS.md");
      setSharedDocPath(null);
      setSharedRevision(null);
      setSharedEncoding(null);
      setSharedReadOnly(null);
      setSharedSaved("");
      setSharedDraft("");
      return;
    }
    setSharedDocName(hit.name);
    setSharedDocPath(hit.path);
    const preview = await invoke<FilePreviewRes>("read_file_preview", {
      path: hit.path,
      root,
      requireWithinRoot: true,
    });
    setSharedRevision(preview.revision);
    setSharedEncoding(preview.encoding);
    setSharedReadOnly(
      preview.readOnlyReason ?? (preview.truncated ? "文件超出预览上限，请在编辑器中修改" : null),
    );
    setSharedSaved(preview.text);
    setSharedDraft(preview.text);
  }, []);

  const loadPrivateRules = useCallback(async (root: string) => {
    const read = await invoke<ProjectConfigReadDto>("read_project_config", { path: root });
    const savedLines = uniqueRuleLines(read.config.settings ?? []);
    const effective = savedLines.length
      ? savedLines
      : effectiveProjectRules(
          read.config.settings,
          read.config.workMode,
          read.config.rulesOwned,
        );
    const split = splitProjectRuleLines(effective);
    setPrivatePreserved(split.preserved);
    setPrivateSaved(split.freeText);
    setPrivateDraft(split.freeText);
  }, []);

  const loadPersonal = useCallback(async () => {
    const dto = await invoke<AgentInstructionStoreDto>("get_agent_instructions");
    const body = dto?.personalDefault ?? "";
    setPersonalSaved(body);
    setPersonalDraft(body);
  }, []);

  useEffect(() => {
    let alive = true;
    setLoading(true);
    setError(null);
    const task =
      view === "personal"
        ? loadPersonal()
        : !projectRoot
          ? loadPersonal()
          : scope === "shared"
            ? loadSharedDoc(projectRoot)
            : loadPrivateRules(projectRoot);
    void task
      .catch((e) => {
        if (alive) setError(`读取指令失败：${String(e)}`);
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [view, scope, projectRoot, loadSharedDoc, loadPrivateRules, loadPersonal]);

  const activeDraft =
    view === "personal"
      ? personalDraft
      : scope === "shared"
        ? sharedDraft
        : privateDraft;
  const activeSaved =
    view === "personal"
      ? personalSaved
      : scope === "shared"
        ? sharedSaved
        : privateSaved;
  const dirty = activeDraft !== activeSaved;
  const readOnlyReason = view === "project" && scope === "shared" ? sharedReadOnly : null;

  const setActiveDraft = (value: string) => {
    setError(null);
    if (view === "personal") setPersonalDraft(value);
    else if (scope === "shared") setSharedDraft(value);
    else setPrivateDraft(value);
  };

  const handleSave = async () => {
    if (saving || loading || !dirty || readOnlyReason) return;
    setSaving(true);
    setError(null);
    try {
      if (view === "personal") {
        await invoke("save_personal_instruction", { body: personalDraft });
        setPersonalSaved(personalDraft);
        toast("已保存个人指令", "success");
      } else if (projectRoot && scope === "shared") {
        if (sharedDocPath && sharedRevision != null) {
          const nextRev = await invoke<string>("save_file_preview", {
            path: sharedDocPath,
            root: projectRoot,
            text: sharedDraft,
            expectedRevision: sharedRevision,
            encoding: sharedEncoding,
          });
          setSharedRevision(nextRev);
          setSharedSaved(sharedDraft);
          toast(`已保存 ${sharedDocName}`, "success");
        } else {
          const createdPath = await invoke<string>("fs_create_file_with_content", {
            root: projectRoot,
            destDir: projectRoot,
            name: sharedDocName,
            content: sharedDraft,
            conflictPolicy: "reject",
          });
          setSharedDocPath(createdPath);
          const refreshed = await invoke<FilePreviewRes>("read_file_preview", {
            path: createdPath,
            root: projectRoot,
            requireWithinRoot: true,
          }).catch(() => null);
          setSharedRevision(refreshed?.revision ?? null);
          setSharedSaved(sharedDraft);
          toast(`已创建并保存 ${sharedDocName}`, "success");
        }
      } else if (projectRoot && scope === "private") {
        const latest = await invoke<ProjectConfigReadDto>("read_project_config", {
          path: projectRoot,
        });
        const nextRules = mergeProjectRuleLines(privatePreserved, privateDraft);
        await invoke("write_project_config", {
          path: projectRoot,
          config: {
            ...latest.config,
            settings: nextRules,
            rulesOwned: true,
          },
          expectedVersion: latest.version ?? null,
        });
        setPrivateSaved(privateDraft);
        toast("已保存本项目规则", "success");
      }
    } catch (e) {
      setError(`保存失败：${String(e)}`);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div
      data-testid="overview-instructions-modal"
      className="flex flex-col gap-3.5 px-6 py-5"
      onKeyDown={(e) => {
        if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s") {
          e.preventDefault();
          void handleSave();
        }
      }}
    >
      {/* 顶栏 */}
      <div className="flex items-center justify-between gap-3">
        {view === "personal" && hasProject ? (
          <button
            type="button"
            onClick={() => {
              setError(null);
              setView("project");
            }}
            className="inline-flex items-center gap-1 rounded-md px-1 -ml-1 py-0.5 text-base font-medium text-l1 transition-colors hover:bg-hover"
          >
            <ChevronLeft size={16} strokeWidth={1.8} className="text-l3" aria-hidden="true" />
            <span>个人指令</span>
          </button>
        ) : (
          <h2 className="truncate text-base font-medium text-l1">
            {view === "personal" ? "个人指令" : `${projectLabel} 的指令`}
          </h2>
        )}
        <button
          type="button"
          onClick={onClose}
          aria-label="关闭"
          className="flex size-7 shrink-0 items-center justify-center rounded-md text-l3 transition-colors hover:bg-hover hover:text-l1"
        >
          <X size={15} strokeWidth={1.8} aria-hidden="true" />
        </button>
      </div>

      {/* 范围切换胶囊（项目内两档，与 Claude 弹窗同构） */}
      {view === "project" && hasProject && (
        <div className="space-y-1.5">
          <div
            role="tablist"
            aria-label="指令作用范围"
            className="inline-flex items-center rounded-lg bg-inset p-0.5"
          >
            <button
              type="button"
              role="tab"
              aria-selected={scope === "shared"}
              onClick={() => {
                setError(null);
                setScope("shared");
              }}
              className={`rounded-md px-3 py-1 text-xs font-medium transition-colors ${
                scope === "shared"
                  ? "bg-canvas text-l1 shadow-xs"
                  : "text-l3 hover:text-l1"
              }`}
            >
              此项目的所有成员
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={scope === "private"}
              onClick={() => {
                setError(null);
                setScope("private");
              }}
              className={`rounded-md px-3 py-1 text-xs font-medium transition-colors ${
                scope === "private"
                  ? "bg-canvas text-l1 shadow-xs"
                  : "text-l3 hover:text-l1"
              }`}
            >
              仅限我自己
            </button>
          </div>
          <p className="text-xs text-l3">
            {scope === "shared"
              ? "提交后将与团队成员共享。"
              : "仅在本机 Mesa 打开此项目时自动附带，不修改仓库共享文档。"}
          </p>
        </div>
      )}

      {view === "personal" && (
        <p className="text-xs text-l3">
          跨所有项目与随手聊默认生效的个人指令。
        </p>
      )}

      {/* Markdown 编辑区 */}
      <div className="overflow-hidden rounded-xl border border-hairline bg-inset/55 focus-within:border-field">
        {loading ? (
          <div className="flex h-64 items-center justify-center text-xs text-l4">
            读取中…
          </div>
        ) : (
          <textarea
            value={activeDraft}
            readOnly={Boolean(readOnlyReason)}
            data-unsaved-editor={dirty ? "true" : undefined}
            aria-label={view === "personal" ? "个人指令正文" : "项目指令正文"}
            onChange={(e) => setActiveDraft(e.target.value)}
            onCompositionStart={imeRef.current.onCompositionStart}
            onCompositionEnd={imeRef.current.onCompositionEnd}
            onKeyDown={(e) => {
              if (imeRef.current.blocksKey(e)) return;
            }}
            placeholder={
              view === "personal"
                ? "例如：默认使用中文回复；改代码前先阅读相关测试与架构约定…"
                : scope === "shared"
                  ? "编写项目级规范与协作要求（保存为仓库根目录 AGENTS.md）…"
                  : "每行一条仅自己使用的项目规则，例如：\n引用格式：APA\n输出中文"
            }
            className="ccode-chat-scroll h-64 w-full resize-none bg-transparent p-3.5 font-mono text-xs leading-6 text-l1 outline-none placeholder:text-l4 read-only:opacity-70"
          />
        )}
      </div>

      {/* 底部来源文件 + 切换个人指令 / Agent 细配 */}
      <div className="flex items-center justify-between gap-2 text-xs text-l3">
        <span className="truncate font-mono text-micro text-l4">
          {view === "personal"
            ? "个人默认指令"
            : scope === "shared"
              ? `${sharedDocName}${sharedDocPath ? "" : "（保存时创建）"}`
              : "项目规则（Mesa）"}
        </span>
        {view === "project" ? (
          <button
            type="button"
            data-testid="instructions-switch-personal"
            onClick={() => {
              setError(null);
              setView("personal");
            }}
            className="inline-flex shrink-0 items-center gap-0.5 text-xs text-l3 transition-colors hover:text-l1"
          >
            <span>个人指令</span>
            <ChevronRight size={13} strokeWidth={1.8} aria-hidden="true" />
          </button>
        ) : (
          <button
            type="button"
            onClick={() => {
              onClose();
              useAppStore.getState().setPage("profiles");
            }}
            className="inline-flex shrink-0 items-center gap-0.5 text-xs text-l3 transition-colors hover:text-l1"
          >
            <span>按 Agent 细配</span>
            <ChevronRight size={13} strokeWidth={1.8} aria-hidden="true" />
          </button>
        )}
      </div>

      {(error || readOnlyReason) && (
        <p className="text-xs leading-relaxed text-err-text">{error ?? readOnlyReason}</p>
      )}

      {/* 底部保存动作 */}
      <div className="flex items-center justify-end gap-2 pt-0.5">
        <button
          type="button"
          disabled={!dirty || saving || loading || Boolean(readOnlyReason)}
          onClick={() => void handleSave()}
          className="inline-flex h-8 items-center justify-center rounded-lg bg-cta px-4 text-xs font-medium text-cta-text transition-colors hover:brightness-110 disabled:cursor-not-allowed disabled:bg-inset disabled:text-l4 disabled:hover:brightness-100"
        >
          {saving ? "保存中…" : "保存"}
        </button>
      </div>
    </div>
  );
}

function MemoryQuickModal({
  projectRoot,
  projectLabel,
  onClose,
}: {
  projectRoot: string | null;
  projectLabel: string;
  onClose: () => void;
}) {
  const hasProject = Boolean(projectRoot);
  const [tab, setTab] = useState<"project" | "personal">(hasProject ? "project" : "personal");

  // 项目记忆
  const [memDoc, setMemDoc] = useState<ProjectMemoryDoc | null>(null);
  const [memDraft, setMemDraft] = useState("");

  // 个人研究档案
  const [profile, setProfile] = useState<ResearchProfileDto | null>(null);
  const [profileCat, setProfileCat] = useState<string>(PROFILE_CATEGORIES[0]);
  const [profileDraft, setProfileDraft] = useState("");

  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const imeRef = useRef(createImeLock());
  useEffect(() => () => imeRef.current.dispose(), []);

  const loadProjectMem = useCallback(async (root: string) => {
    const doc = await invoke<ProjectMemoryDoc>("project_memory_read", { path: root });
    setMemDoc(doc);
  }, []);

  const loadPersonalProfile = useCallback(async () => {
    const dto = await invoke<ResearchProfileDto>("research_profile_read");
    setProfile(dto);
  }, []);

  useEffect(() => {
    let alive = true;
    setLoading(true);
    setError(null);
    const task =
      tab === "project" && projectRoot ? loadProjectMem(projectRoot) : loadPersonalProfile();
    void task
      .catch((e) => {
        if (alive) setError(`读取记忆失败：${String(e)}`);
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [tab, projectRoot, loadProjectMem, loadPersonalProfile]);

  const lifecycle = useMemo(
    () => partitionMemoryLifecycle(memDoc, null),
    [memDoc],
  );
  const activeProjectEntries = useMemo(
    () => [...lifecycle.confirmedFresh, ...lifecycle.needsReviewStale],
    [lifecycle],
  );
  const pendingCandidates = lifecycle.pendingCandidates;

  const profileGroups = useMemo(
    () => (profile ? activeProfileGroups(profile) : []),
    [profile],
  );
  const pStatus = useMemo(() => (profile ? profileStatus(profile) : null), [profile]);

  async function addProjectMemory() {
    const trimmed = memDraft.trim();
    if (!projectRoot || !memDoc || !trimmed || busy) return;
    setBusy(true);
    setError(null);
    try {
      const updated = await invoke<ProjectMemoryDoc>("project_memory_update", {
        path: projectRoot,
        expectedRevision: memDoc.revision,
        id: null,
        action: "add",
        text: trimmed,
        reason: "在概览记忆窗录入",
      });
      setMemDoc(updated);
      setMemDraft("");
      toast("已记入本项目记忆", "success");
    } catch (e) {
      setError(`保存失败：${String(e)}`);
    } finally {
      setBusy(false);
    }
  }

  async function revokeProjectMemory(id: string) {
    if (!projectRoot || !memDoc || busy) return;
    const ok = await confirmDialog("作废这条项目记忆？之后新对话将不再自动附带。", {
      focusCancel: true,
    });
    if (!ok) return;
    setBusy(true);
    setError(null);
    try {
      const updated = await invoke<ProjectMemoryDoc>("project_memory_update", {
        path: projectRoot,
        expectedRevision: memDoc.revision,
        id,
        action: "revoke",
        text: "",
        reason: "在概览记忆窗移除",
      });
      setMemDoc(updated);
    } catch (e) {
      setError(`移除失败：${String(e)}`);
    } finally {
      setBusy(false);
    }
  }

  async function resolveCandidate(candidate: MemoryCandidateDto, accept: boolean) {
    if (!projectRoot || busy) return;
    setBusy(true);
    setError(null);
    try {
      await invoke("project_memory_resolve_candidate", {
        path: projectRoot,
        candidateId: candidate.id,
        resolution: accept ? "confirm" : "ignore",
        text: candidate.text,
        reason: accept ? "在概览记忆窗确认采纳" : "在概览记忆窗忽略",
      });
      await loadProjectMem(projectRoot);
    } catch (e) {
      setError(`处理候选失败：${String(e)}`);
    } finally {
      setBusy(false);
    }
  }

  async function toggleProfileInject(on: boolean) {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await invoke("research_profile_set_inject", { inject: on });
      await loadPersonalProfile();
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  }

  async function addProfileItem() {
    const trimmed = profileDraft.trim();
    if (!profile || !trimmed || busy) return;
    setBusy(true);
    setError(null);
    try {
      await invoke("research_profile_update", {
        expectedRevision: profile.doc.revision,
        id: null,
        action: "add",
        category: profileCat,
        text: trimmed,
        reason: "在概览记忆窗录入",
      });
      setProfileDraft("");
      await loadPersonalProfile();
      toast("已加入个人研究档案", "success");
    } catch (e) {
      setError(`保存失败：${String(e)}`);
    } finally {
      setBusy(false);
    }
  }

  async function revokeProfileItem(id: string, category: string) {
    if (!profile || busy) return;
    const ok = await confirmDialog("移除这条个人研究档案？之后新对话不再自动附带。", {
      focusCancel: true,
    });
    if (!ok) return;
    setBusy(true);
    setError(null);
    try {
      await invoke("research_profile_update", {
        expectedRevision: profile.doc.revision,
        id,
        action: "revoke",
        category,
        text: "",
        reason: "在概览记忆窗移除",
      });
      await loadPersonalProfile();
    } catch (e) {
      setError(`移除失败：${String(e)}`);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div data-testid="overview-memory-modal" className="flex flex-col gap-3.5 px-6 py-5">
      {/* 顶栏 */}
      <div className="flex items-center justify-between gap-3">
        <h2 className="truncate text-base font-medium text-l1">
          {hasProject ? `${projectLabel} 的记忆` : "个人研究档案"}
        </h2>
        <button
          type="button"
          onClick={onClose}
          aria-label="关闭"
          className="flex size-7 shrink-0 items-center justify-center rounded-md text-l3 transition-colors hover:bg-hover hover:text-l1"
        >
          <X size={15} strokeWidth={1.8} aria-hidden="true" />
        </button>
      </div>

      {/* 项目记忆 / 个人研究档案切换 */}
      {hasProject && (
        <div
          role="tablist"
          aria-label="记忆范围"
          className="inline-flex self-start items-center rounded-lg bg-inset p-0.5"
        >
          <button
            type="button"
            role="tab"
            aria-selected={tab === "project"}
            onClick={() => {
              setError(null);
              setTab("project");
            }}
            className={`rounded-md px-3 py-1 text-xs font-medium transition-colors ${
              tab === "project" ? "bg-canvas text-l1 shadow-xs" : "text-l3 hover:text-l1"
            }`}
          >
            本项目记忆
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === "personal"}
            onClick={() => {
              setError(null);
              setTab("personal");
            }}
            className={`rounded-md px-3 py-1 text-xs font-medium transition-colors ${
              tab === "personal" ? "bg-canvas text-l1 shadow-xs" : "text-l3 hover:text-l1"
            }`}
          >
            个人研究档案
          </button>
        </div>
      )}

      {tab === "project" && projectRoot ? (
        <>
          <p className="text-xs text-l3">
            已确认的项目结论、数据口径与长期约定，新对话开工时自动带入。
          </p>

          {/* 快速记一条 */}
          <div className="flex items-center gap-1.5">
            <input
              value={memDraft}
              disabled={busy || loading}
              onChange={(e) => setMemDraft(e.target.value)}
              onCompositionStart={imeRef.current.onCompositionStart}
              onCompositionEnd={imeRef.current.onCompositionEnd}
              onKeyDown={(e) => {
                if (imeRef.current.blocksKey(e)) return;
                if (e.key === "Enter" && memDraft.trim()) {
                  e.preventDefault();
                  void addProjectMemory();
                }
              }}
              placeholder="新增一条本项目长期记忆，回车保存…"
              aria-label="新增项目记忆"
              className="h-8 min-w-0 flex-1 rounded-lg border border-field bg-inset/50 px-2.5 text-xs text-l1 outline-none placeholder:text-l4 focus:border-l3"
            />
            <button
              type="button"
              disabled={!memDraft.trim() || busy || loading}
              onClick={() => void addProjectMemory()}
              className="inline-flex h-8 shrink-0 items-center gap-1 rounded-lg bg-cta px-3 text-xs font-medium text-cta-text transition-colors hover:brightness-110 disabled:bg-inset disabled:text-l4"
            >
              <Plus size={13} strokeWidth={2} aria-hidden="true" />
              记住
            </button>
          </div>

          {/* 待确认候选 */}
          {pendingCandidates.length > 0 && (
            <div className="space-y-1.5 rounded-xl border border-hairline bg-strip/60 p-2.5">
              <div className="text-micro font-medium text-l2">
                待确认建议（{pendingCandidates.length}）
              </div>
              {pendingCandidates.slice(0, 3).map((cand) => (
                <div key={cand.id} className="flex items-start gap-2 text-xs text-l1">
                  <span className="min-w-0 flex-1 leading-relaxed">{cand.text}</span>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void resolveCandidate(cand, true)}
                    className="inline-flex h-6 shrink-0 items-center gap-0.5 rounded-md border border-field bg-canvas px-2 text-micro text-l1 hover:bg-hover"
                  >
                    <Check size={11} strokeWidth={2} aria-hidden="true" />
                    采纳
                  </button>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void resolveCandidate(cand, false)}
                    className="inline-flex h-6 shrink-0 items-center rounded-md px-1.5 text-micro text-l3 hover:bg-hover hover:text-l1"
                  >
                    忽略
                  </button>
                </div>
              ))}
            </div>
          )}

          {/* 生效条目列表 */}
          <div className="ccode-chat-scroll max-h-64 min-h-36 overflow-y-auto rounded-xl border border-hairline bg-inset/40 p-2">
            {loading ? (
              <div className="flex h-32 items-center justify-center text-xs text-l4">
                读取中…
              </div>
            ) : activeProjectEntries.length === 0 ? (
              <div className="flex h-32 items-center justify-center text-xs text-l4">
                还没有已确认的项目记忆
              </div>
            ) : (
              <div className="space-y-1">
                {activeProjectEntries.map((entry) => (
                  <div
                    key={entry.meta.id}
                    className="group flex items-start gap-2 rounded-lg px-2.5 py-2 text-xs text-l1 transition-colors hover:bg-hover"
                  >
                    <div className="min-w-0 flex-1 space-y-0.5">
                      <p className="whitespace-pre-wrap leading-relaxed">{entry.text}</p>
                      {(entry.meta.goalName || entry.meta.createdAt) && (
                        <p className="text-micro text-l4">
                          {[entry.meta.goalName, entry.meta.createdAt.slice(0, 10)]
                            .filter(Boolean)
                            .join(" · ")}
                        </p>
                      )}
                    </div>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void revokeProjectMemory(entry.meta.id)}
                      title="作废此条记忆"
                      aria-label="作废此条记忆"
                      className="mt-0.5 flex size-6 shrink-0 items-center justify-center rounded-md text-l4 opacity-0 transition-opacity hover:bg-canvas hover:text-err-text group-hover:opacity-100 focus-visible:opacity-100"
                    >
                      <Trash2 size={12} strokeWidth={1.8} aria-hidden="true" />
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>

          {error && <p className="text-xs text-err-text">{error}</p>}

          <div className="flex items-center justify-between gap-2 text-xs text-l3">
            <span className="text-micro text-l4">
              共 {activeProjectEntries.length} 条生效记忆
            </span>
            <button
              type="button"
              onClick={() => {
                onClose();
                useAppStore.getState().setProjectSettingsReq({
                  path: projectRoot,
                  tab: "rules",
                  nonce: Date.now(),
                });
              }}
              className="inline-flex items-center gap-0.5 text-xs text-l3 transition-colors hover:text-l1"
            >
              <span>完整记忆管理</span>
              <ChevronRight size={13} strokeWidth={1.8} aria-hidden="true" />
            </button>
          </div>
        </>
      ) : (
        <>
          <div className="flex items-center justify-between gap-3 rounded-xl border border-hairline bg-inset/45 px-3 py-2">
            <div className="flex items-center gap-2 text-xs text-l1">
              <span
                aria-hidden="true"
                className={`size-1.5 shrink-0 rounded-full ${
                  pStatus?.tone === "on" ? "bg-ok-text" : "bg-l4"
                }`}
              />
              <span>
                {pStatus?.tone === "on"
                  ? `跨项目生效：${pStatus.count} 条会附给 AI`
                  : pStatus?.tone === "off"
                    ? `已暂停附带（共 ${pStatus.count} 条）`
                    : "跨项目研究背景（尚无条目）"}
              </span>
            </div>
            {profile && (
              <Toggle
                label="附给 AI"
                checked={profile.settings.inject}
                onChange={(on) => void toggleProfileInject(on)}
              />
            )}
          </div>

          <div className="flex items-center gap-1.5">
            <Select
              value={profileCat}
              onChange={(e) => setProfileCat(e.target.value)}
              aria-label="档案分类"
              className="h-8 shrink-0 rounded-lg border border-field bg-inset/50 px-2 text-xs text-l1 outline-none focus:border-l3"
            >
              {(profile?.categories?.length ? profile.categories : PROFILE_CATEGORIES).map((cat) => (
                <option key={cat} value={cat}>
                  {cat}
                </option>
              ))}
            </Select>
            <input
              value={profileDraft}
              disabled={busy || loading}
              onChange={(e) => setProfileDraft(e.target.value)}
              onCompositionStart={imeRef.current.onCompositionStart}
              onCompositionEnd={imeRef.current.onCompositionEnd}
              onKeyDown={(e) => {
                if (imeRef.current.blocksKey(e)) return;
                if (e.key === "Enter" && profileDraft.trim()) {
                  e.preventDefault();
                  void addProfileItem();
                }
              }}
              placeholder="新增个人偏好或背景，回车保存…"
              aria-label="新增个人研究档案"
              className="h-8 min-w-0 flex-1 rounded-lg border border-field bg-inset/50 px-2.5 text-xs text-l1 outline-none placeholder:text-l4 focus:border-l3"
            />
            <button
              type="button"
              disabled={!profileDraft.trim() || busy || loading}
              onClick={() => void addProfileItem()}
              className="inline-flex h-8 shrink-0 items-center gap-1 rounded-lg bg-cta px-3 text-xs font-medium text-cta-text transition-colors hover:brightness-110 disabled:bg-inset disabled:text-l4"
            >
              添加
            </button>
          </div>

          <div className="ccode-chat-scroll max-h-60 min-h-32 overflow-y-auto rounded-xl border border-hairline bg-inset/40 p-2">
            {loading ? (
              <div className="flex h-28 items-center justify-center text-xs text-l4">
                读取中…
              </div>
            ) : profileGroups.length === 0 ? (
              <div className="flex h-28 items-center justify-center text-xs text-l4">
                还没有个人研究档案条目
              </div>
            ) : (
              <div className="space-y-1">
                {profileGroups.flatMap((g) =>
                  g.entries.map((entry) => (
                    <div
                      key={entry.meta.id}
                      className="group flex items-start gap-2 rounded-lg px-2.5 py-2 text-xs text-l1 transition-colors hover:bg-hover"
                    >
                      <span className="mt-0.5 shrink-0 rounded-md bg-canvas px-1.5 py-0.5 text-micro text-l3">
                        {g.category}
                      </span>
                      <span className="min-w-0 flex-1 whitespace-pre-wrap leading-relaxed">
                        {entry.text}
                      </span>
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => void revokeProfileItem(entry.meta.id, g.category)}
                        title="移除此条"
                        aria-label="移除此条"
                        className="mt-0.5 flex size-6 shrink-0 items-center justify-center rounded-md text-l4 opacity-0 transition-opacity hover:bg-canvas hover:text-err-text group-hover:opacity-100 focus-visible:opacity-100"
                      >
                        <Trash2 size={12} strokeWidth={1.8} aria-hidden="true" />
                      </button>
                    </div>
                  )),
                )}
              </div>
            )}
          </div>

          {error && <p className="text-xs text-err-text">{error}</p>}

          <div className="flex items-center justify-between gap-2 text-xs text-l3">
            <span className="text-micro text-l4">跨项目复用的个人研究背景</span>
            <button
              type="button"
              onClick={() => {
                onClose();
                useAppStore.getState().setSettingsSectionReq("profile");
                useAppStore.getState().setSettingsOpen(true);
              }}
              className="inline-flex items-center gap-0.5 text-xs text-l3 transition-colors hover:text-l1"
            >
              <span>完整研究档案</span>
              <ChevronRight size={13} strokeWidth={1.8} aria-hidden="true" />
            </button>
          </div>
        </>
      )}
    </div>
  );
}

/** 工作概览轻弹窗宿主（App 顶层挂一份）：承接「指令」「记忆」的居中紧凑弹窗，不跳转设置大窗 */
export default function OverviewQuickModalHost() {
  const [req, setReq] = useState<OverviewQuickModalReq | null>(null);

  useEffect(() => {
    const handler: Listener = (next) => setReq(next);
    listeners.add(handler);
    return () => {
      listeners.delete(handler);
    };
  }, []);

  return (
    <Modal
      open={req !== null}
      title={req?.kind === "memory" ? "记忆" : "指令"}
      bare
      size="md"
      panelClassName="max-w-[34rem] rounded-2xl border border-hairline bg-canvas shadow-2xl"
      onClose={() => setReq(null)}
    >
      {req?.kind === "instructions" && (
        <InstructionsQuickModal
          key={`inst-${req.projectRoot ?? "scratch"}`}
          projectRoot={req.projectRoot}
          projectLabel={req.projectLabel}
          onClose={() => setReq(null)}
        />
      )}
      {req?.kind === "memory" && (
        <MemoryQuickModal
          key={`mem-${req.projectRoot ?? "scratch"}`}
          projectRoot={req.projectRoot}
          projectLabel={req.projectLabel}
          onClose={() => setReq(null)}
        />
      )}
    </Modal>
  );
}
