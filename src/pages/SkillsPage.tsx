import {
  CheckCheck,
  Download,
  Eye,
  FileDown,
  Folder,
  FolderSearch,
  Import,
  Layers,
  Link,
  MoreHorizontal,
  Pencil,
  Plus,
  RefreshCw,
  Tag,
  Trash2,
  WandSparkles,
  Workflow,
  X,
  BookOpen,
  ChartColumn,
  ListChecks,
  PenLine,
  Puzzle,
  type LucideIcon,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { marked } from "marked";
import { sanitizeDocumentHtml } from "../document-html";
import { splitSkillFrontmatter } from "../skill-preview";
import { skillFileDiff } from "../skill-diff";
import { DiffView } from "../components/ConversationView";
import { invoke } from "@tauri-apps/api/core";
import { open, save } from "@tauri-apps/plugin-dialog";
import { openUrl } from "@tauri-apps/plugin-opener";
import { navigateToProjectDestination } from "../project-route";
import { invalidateSkillProvides } from "../skill-slots.ts";
import { AGENTS } from "../types";
import { useAppStore } from "../store";
import ContextMenu from "../components/ContextMenu";
import { Modal } from "../components/Modal";
import { HoverTip, useHoverTip } from "../components/HoverTip";
import { confirmDialog } from "../components/ConfirmDialog";
import { toast } from "../toast";
import {
  isBuiltinSkill,
  skillDeleteImpact,
  skillOriginLabel,
} from "../skill-delete";
import {
  Checkbox,
  compactPrimaryActionClass,
  EmptyState,
  fieldClass,
  FoldMark,
  LoadingRows,
  MenuSelect,
  PageFrame,
  PageHeader,
  PageToolbar,
  PaneSearch,
  primaryActionClass,
  quietActionClass,
  RowAction,
  rowActionClass,
  secondaryActionClass,
  SegTabs,
  Toggle,
  hoverRevealClass,
  dangerActionClass,
  NoticeBar,
} from "../components/PageFrame";
import AgentIcon from "../components/AgentIcon";
import type {
  DiscoveredSkillDto,
  ProjectConfigReadDto,
  ProjectDto,
  ProjectStepDto,
  SkillDto,
  SkillImportResultDto,
  SkillPathDto,
  SkillUpdateDto,
} from "../types";
import { groupByUsage, usageGroupOf } from "../skill-list-display";
import { previewSkillImport, type SkillImportPreviewDto } from "../skill-install";
import {
  SkillImportPreviewPanel,
  SkillTargetDistributionCard,
} from "../components/SkillImportAndTargetPanel";
import ToolLibraryHeaderBar from "../components/ToolLibraryHeaderBar";
import {
  filterSkillsBySharedScope,
  getToolLibrarySharedFilter,
  registerToolLibraryPageNavigator,
  resetToolLibrarySharedFilter,
  subscribeToolLibraryFilter,
  updateToolLibrarySharedFilter,
} from "../tool-library";

/** 行首图标按用途取（与连接页、MCP 页行首 16px 线条图标同口径）；没登记的用拼图 */
const USAGE_ICONS: Record<string, LucideIcon> = {
  文献: BookOpen,
  数据与作图: ChartColumn,
  写作与成稿: PenLine,
  审查与校对: ListChecks,
};

const SOURCE_LABEL: Record<string, string> = {
  builtin: "内置",
  ccode: "自建",
  local: "本地",
  zip: "ZIP",
  github: "GitHub",
  discovered: "发现",
};

/** 详情面板描述：空描述或纯符号/标点（无字母数字）视为异常描述，不展示原文 */
function displayDescription(desc: string): string | null {
  const t = desc.trim();
  if (!t) return null;
  return /[\p{L}\p{N}]/u.test(t) ? t : null;
}

const GITHUB_PRESETS = [
  "anthropics/skills",
  "ComposioHQ/awesome-claude-skills",
];

/** GitHub 来源的来源链接：仓库根；有子目录拼 /tree/<ref>/<subdir>（ref 缺省用 HEAD） */
function skillRepoUrl(skill: SkillDto): string | null {
  if (skill.source !== "github" || !skill.repo) return null;
  const base = `https://github.com/${skill.repo}`;
  if (!skill.repoSubdir) return base;
  return `${base}/tree/${skill.repoRef ?? "HEAD"}/${skill.repoSubdir}`;
}

/** 应用列单元格：「N 个 Agent」/「未用」，agent 名收进 tooltip，点击进右侧详情。
 *  部分应用不画点（2026-10-31 用户：琥珀点像出了问题），由行尾「应用到全部」图标钮表达 */
function AppliedCell({
  skill,
  installedIds,
  onOpen,
}: {
  skill: SkillDto;
  /** 本机装了的 Agent（检测还没回来时为 null：不判「漏装」） */
  installedIds: ReadonlySet<string> | null;
  onOpen: () => void;
}) {
  const appliedNames = AGENTS.filter((a) => skill.apps[a.id]).map((a) => a.label);
  const missingNames = skillMissingAgentNames(skill, installedIds);
  const anchorRef = useRef<HTMLButtonElement>(null);
  const { tip, show, hide } = useHoverTip(anchorRef);
  const has = appliedNames.length > 0;
  return (
    <button
      ref={anchorRef}
      type="button"
      onClick={(event) => {
        event.stopPropagation();
        onOpen();
      }}
      onMouseEnter={has ? show : undefined}
      onMouseLeave={hide}
      className="flex h-7 items-center gap-1.5 whitespace-nowrap rounded-md px-2 text-left text-xs hover:bg-hover"
    >
      <span className={has ? "text-l3 hover:text-l1" : "text-l4 hover:text-l2"}>
        {has ? `${appliedNames.length} 个 Agent` : "未分发"}
      </span>
      {has && (
        <HoverTip
          tip={tip}
          text={`已用：${appliedNames.join("、")}${
            missingNames.length ? `\n还没用：${missingNames.join("、")}` : ""
          }\n点击在右侧管理`}
        />
      )}
    </button>
  );
}

/** 本机装了却还没分发到的 Agent 名（检测还没回来时为空：不判「漏装」） */
function skillMissingAgentNames(
  skill: SkillDto,
  installedIds: ReadonlySet<string> | null,
): string[] {
  return installedIds
    ? Object.entries(skill.apps)
        .filter(([id, on]) => !on && installedIds.has(id))
        .map(([id]) => AGENTS.find((a) => a.id === id)?.label ?? id)
    : [];
}

/** 行内徽标悬浮底座：纯展示锚点 + 共享 HoverTip（原生 title 在 WKWebView 渲染白块且不稳定，
 *  与 MCP 页 HealthDot / 本页 AppliedCell 同一口径）；非交互元素，事件直接挂在自身 span 上 */
function TipBadge({
  text,
  className,
  children,
}: {
  text: string;
  className: string;
  children?: ReactNode;
}) {
  const anchorRef = useRef<HTMLSpanElement>(null);
  const { tip, show, hide } = useHoverTip(anchorRef);
  return (
    <span
      ref={anchorRef}
      onMouseEnter={show}
      onMouseLeave={hide}
      className={className}
    >
      {children}
      <HoverTip tip={tip} text={text} />
    </span>
  );
}

/** 来源标签纯文本：GitHub 来源为 owner/repo[/subdir]，其余来源保留类型标签。
 *  行级来源列已拆除（2026-08-25 设计评审：逐行重复分组标题信息是噪音）——
 *  用于组头「单来源组」标注；具体可点击的仓库链接在预览面板 */
function sourceLabel(skill: SkillDto): string {
  return skill.repo
    ? skill.repo + (skill.repoSubdir ? `/${skill.repoSubdir}` : "")
    : (SOURCE_LABEL[skill.source] ?? skill.source);
}

/** 把用户粘贴的 GitHub 网址/简写统一解析为 { repo, branch, subdir }：
 *  支持 owner/repo、github.com/owner/repo、https://github.com/owner/repo.git、
 *  /tree/<branch>/<subdir> 形式 */
function parseGithubInput(raw: string): {
  repo: string;
  branch: string | null;
  subdir: string | null;
} {
  let s = raw
    .trim()
    .replace(/\/+$/, "")
    .replace(/\.git$/, "");
  s = s.replace(/^https?:\/\//, "").replace(/^github\.com\//, "");
  const parts = s.split("/").filter(Boolean);
  const repo = parts.slice(0, 2).join("/");
  let branch: string | null = null;
  let subdir: string | null = null;
  if (parts[2] === "tree" && parts.length > 3) {
    branch = parts[3];
    if (parts.length > 4) subdir = parts.slice(4).join("/");
  } else if (parts.length > 2) {
    subdir = parts.slice(2).join("/");
  }
  return { repo, branch, subdir };
}

function ImportModal({
  initialGithub,
  onClose,
  onDone,
}: {
  initialGithub?: { repo: string; branch: string; subdir: string };
  onClose: () => void;
  onDone: (msg: string) => void;
}) {
  const [tab, setTab] = useState<"dir" | "zip" | "github">(
    initialGithub ? "github" : "dir",
  );
  const [repo, setRepo] = useState(initialGithub?.repo ?? "");
  const [branch, setBranch] = useState(initialGithub?.branch ?? "");
  const [subdir, setSubdir] = useState(initialGithub?.subdir ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<SkillImportResultDto | null>(null);
  const [lastRequest, setLastRequest] = useState<{
    cmd: string;
    args: Record<string, unknown>;
  } | null>(null);
  const [renameTargets, setRenameTargets] = useState<Record<string, string>>(
    {},
  );
  const [importPreview, setImportPreview] = useState<SkillImportPreviewDto | null>(null);

  function summary(value: SkillImportResultDto): string {
    const parts = [
      value.added.length ? `新增 ${value.added.length}` : "",
      value.updated.length ? `覆盖更新 ${value.updated.length}` : "",
      value.skipped.length ? `跳过 ${value.skipped.length}` : "",
      value.conflicts.length ? `冲突 ${value.conflicts.length}` : "",
    ].filter(Boolean);
    return parts.length ? parts.join(" · ") : "未发现可导入技能";
  }

  async function run(
    cmd: string,
    args: Record<string, unknown>,
    resolutions: Record<string, string> | null = null,
  ) {
    setBusy(true);
    setError(null);
    try {
      const next = await invoke<SkillImportResultDto>(cmd, {
        ...args,
        resolutions,
      });
      setLastRequest({ cmd, args });
      // 冲突「另存为」成功的技能计入 next.added，必须并入首轮新增
      const combined = result
        ? {
            added: [...new Set([...result.added, ...next.added])],
            updated: [...new Set([...result.updated, ...next.updated])],
            skipped: next.skipped.filter(
              (name) => !result.added.includes(name),
            ),
            conflicts: next.conflicts,
          }
        : next;
      setResult(combined);
      setRenameTargets(
        Object.fromEntries(
          combined.conflicts.map((conflict) => [
            conflict.name,
            renameTargets[conflict.name] ?? `${conflict.name}-copy`,
          ]),
        ),
      );
      if (combined.added.length > 0 || combined.updated.length > 0) {
        onDone(summary(combined));
      }
      if (combined.conflicts.length === 0) {
        if (combined.added.length === 0 && combined.updated.length === 0) {
          onDone(summary(combined));
        }
        onClose();
      }
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  }

  async function resolveConflicts(action: "overwrite" | "skip" | "rename") {
    if (!lastRequest || !result) return;
    const resolutions: Record<string, string> = {};
    for (const name of result.added) resolutions[name] = "skip";
    for (const conflict of result.conflicts) {
      resolutions[conflict.name] =
        action === "rename"
          ? `rename:${(renameTargets[conflict.name] ?? "").trim()}`
          : action;
    }
    await run(lastRequest.cmd, lastRequest.args, resolutions);
  }

  async function pickDir() {
    const path = await open({ directory: true, multiple: false });
    if (!path) return;
    setBusy(true);
    setError(null);
    try {
      const prev = await previewSkillImport("dir", path);
      setImportPreview(prev);
      setResult(null);
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  }

  async function pickZip() {
    const path = await open({
      multiple: false,
      filters: [{ name: "ZIP", extensions: ["zip"] }],
    });
    if (!path) return;
    setBusy(true);
    setError(null);
    try {
      const prev = await previewSkillImport("zip", path);
      setImportPreview(prev);
      setResult(null);
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal
      open
      title="导入技能"
      onClose={() => {
        if (!busy) onClose();
      }}
      dismissOnBackdrop={!busy}
      size="md"
      footer={
        <>
          <button type="button" onClick={onClose} disabled={busy} className={secondaryActionClass}>
            关闭
          </button>
          {tab === "dir" && (
            <button type="button" onClick={pickDir} disabled={busy} className={primaryActionClass}>
              {busy ? "导入中…" : "选择目录…"}
            </button>
          )}
          {tab === "zip" && (
            <button type="button" onClick={pickZip} disabled={busy} className={primaryActionClass}>
              {busy ? "导入中…" : "选择 ZIP…"}
            </button>
          )}
          {tab === "github" && (
            <button
              type="button"
              onClick={() => {
                const parsed = parseGithubInput(repo);
                void run("import_skills_from_github", {
                  repo: parsed.repo,
                  branch: branch.trim() || parsed.branch,
                  subdir: subdir.trim() || parsed.subdir,
                });
              }}
              disabled={busy || !repo.trim()}
              className={primaryActionClass}
            >
              {busy ? "下载中…" : "导入"}
            </button>
          )}
        </>
      }
    >
        <div className="mb-4">
          <SegTabs<typeof tab>
            variant="boxed"
            size="sm"
            value={tab}
            onChange={setTab}
            items={[
              { id: "dir", label: "本地目录" },
              { id: "zip", label: "ZIP 文件" },
              { id: "github", label: "GitHub 仓库" },
            ]}
          />
        </div>
        {tab === "dir" && (
          <p className="text-xs text-l3">
            选择包含技能说明文件（SKILL.md）的文件夹。
          </p>
        )}
        {tab === "zip" && (
          <p className="text-xs text-l3">选择技能打包的 .zip 文件。</p>
        )}
        {tab === "github" && (
          <div>
            <div className="mb-2 flex flex-wrap gap-1.5">
              {GITHUB_PRESETS.map((p) => (
                <button
                  key={p}
                  type="button"
                  onClick={() => setRepo(p)}
                  className="rounded-md bg-inset px-2 py-0.5 text-xs text-l3 hover:bg-hover hover:text-l1"
                >
                  {p}
                </button>
              ))}
            </div>
            <label className="mb-2 block text-sm">
              <span className="mb-1 block text-xs text-l3">仓库</span>
              <input
                className={fieldClass}
                placeholder="anthropics/skills 或 https://github.com/owner/repo"
                value={repo}
                onChange={(e) => setRepo(e.target.value)}
              />
            </label>
            <div className="flex gap-2">
              <label className="block flex-1 text-sm">
                <span className="mb-1 block text-xs text-l3">分支（可选）</span>
                <input
                  className={fieldClass}
                  placeholder="main"
                  value={branch}
                  onChange={(e) => setBranch(e.target.value)}
                />
              </label>
              <label className="block flex-1 text-sm">
                <span className="mb-1 block text-xs text-l3">
                  子目录（可选）
                </span>
                <input
                  className={fieldClass}
                  placeholder="skills/pdf"
                  value={subdir}
                  onChange={(e) => setSubdir(e.target.value)}
                />
              </label>
            </div>
          </div>
        )}
        {importPreview && tab !== "github" && (
          <SkillImportPreviewPanel
            preview={importPreview}
            busy={busy}
            onCancelPreview={() => setImportPreview(null)}
            onConfirmImport={(resolutions) => {
              const cmd =
                importPreview.sourceKind === "zip"
                  ? "import_skills_from_zip"
                  : "import_skills_from_dir";
              const path = importPreview.sourcePath;
              setImportPreview(null);
              void run(cmd, { path }, Object.keys(resolutions).length > 0 ? resolutions : null);
            }}
          />
        )}
        {busy && tab !== "github" && !result && !importPreview && (
          <p className="mt-2 text-xs text-l3">导入中…</p>
        )}
        {result && (
          <div className="mt-3 rounded-lg border border-field ccode-well p-3 text-xs">
            <p className="text-l2">{summary(result)}</p>
            {result.added.length > 0 && (
              <p className="mt-1 break-words text-l2">
                <span className="text-ok-text">新增</span>：{result.added.join("、")}
              </p>
            )}
            {result.updated.length > 0 && (
              <p className="mt-1 break-words text-l2">
                <span className="text-warn-text">已覆盖</span>：{result.updated.join("、")}
              </p>
            )}
            {result.skipped.length > 0 && (
              <p className="mt-1 break-words text-l3">
                已跳过：{result.skipped.join("、")}
              </p>
            )}
            {result.conflicts.length > 0 && (
              <div className="mt-2 space-y-2 border-t border-hairline pt-2">
                {result.conflicts.map((conflict) => (
                  <div
                    key={conflict.name}
                    className="grid grid-cols-[1fr_150px] items-center gap-2"
                  >
                    <span
                      className="min-w-0 truncate text-warn-text"
                      title={conflict.name}
                    >
                      {conflict.name}
                      {conflict.updateAvailable
                        ? " · GitHub 更新"
                        : " · 同名冲突"}
                    </span>
                    <input
                      value={renameTargets[conflict.name] ?? ""}
                      onChange={(event) =>
                        setRenameTargets((current) => ({
                          ...current,
                          [conflict.name]: event.target.value,
                        }))
                      }
                      aria-label={`${conflict.name} 另存为名称`}
                      className="rounded-md border border-field bg-canvas px-2 py-1 text-xs text-l2 outline-none focus:border-l4"
                    />
                  </div>
                ))}
                <p className="text-l4">
                  覆盖会先备份旧文件；另存为使用右侧名称。
                </p>
                <div className="flex justify-end gap-2">
                  <button
                    type="button"
                    onClick={() => void resolveConflicts("skip")}
                    disabled={busy}
                    className={quietActionClass}
                  >
                    跳过冲突
                  </button>
                  <button
                    type="button"
                    onClick={() => void resolveConflicts("rename")}
                    disabled={
                      busy ||
                      result.conflicts.some(
                        (item) => !renameTargets[item.name]?.trim(),
                      )
                    }
                    className={secondaryActionClass}
                  >
                    全部另存为
                  </button>
                  <button
                    type="button"
                    onClick={() => void resolveConflicts("overwrite")}
                    disabled={busy}
                    className={primaryActionClass}
                  >
                    备份并覆盖
                  </button>
                </div>
              </div>
            )}
          </div>
        )}
        {error && <NoticeBar tone="err" className="mt-2">{error}</NoticeBar>}
    </Modal>
  );
}

function DiscoverModal({
  items,
  onClose,
  onDone,
}: {
  items: DiscoveredSkillDto[];
  onClose: () => void;
  onDone: (msg: string) => void;
}) {
  const [checked, setChecked] = useState<Set<string>>(
    new Set(items.map((i) => i.path)),
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function importSelected() {
    setBusy(true);
    setError(null);
    try {
      const r = await invoke<SkillImportResultDto>("import_discovered", {
        paths: [...checked],
      });
      const conflictNote = r.conflicts.length
        ? `，${r.conflicts.length} 个与库中同名被跳过（可在「导入」中选择覆盖或另存为）`
        : "";
      onDone(`已导入 ${r.added.length} 个技能${conflictNote}`);
      onClose();
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal
      open
      title="从其他 Agent 导入技能"
      onClose={() => {
        if (!busy) onClose();
      }}
      dismissOnBackdrop={!busy}
      size="md"
      footer={
        <>
          <button type="button" onClick={onClose} disabled={busy} className={secondaryActionClass}>
            取消
          </button>
          {items.length > 0 && (
            <button
              type="button"
              onClick={importSelected}
              disabled={busy || checked.size === 0}
              className={primaryActionClass}
            >
              {busy ? "导入中…" : `导入选中（${checked.size}）`}
            </button>
          )}
        </>
      }
    >
        {items.length === 0 ? (
          <p className="py-4 text-center text-sm text-l3">
            各 Agent 目录里没有发现尚未导入 Mesa 的技能
          </p>
        ) : (
          <div className="max-h-64 overflow-auto">
            {items.map((it) => (
              <Checkbox
                key={it.path}
                checked={checked.has(it.path)}
                onChange={(isChecked) => {
                  setChecked((prev) => {
                    const next = new Set(prev);
                    if (isChecked) next.add(it.path);
                    else next.delete(it.path);
                    return next;
                  });
                }}
                align="start"
                className="border-b border-hairline py-2 text-sm last:border-b-0"
                label={
                  <span className="min-w-0">
                    <span className="mr-2 text-l1">{it.name}</span>
                    <span className="rounded-md bg-inset px-1.5 py-0.5 text-micro text-l3">
                      {AGENTS.find((a) => a.id === it.fromAgent)?.label ?? it.fromAgent}
                    </span>
                    <span
                      className="block truncate text-xs text-l3"
                      title={it.description}
                    >
                      {it.description}
                    </span>
                  </span>
                }
              />
            ))}
          </div>
        )}
        {error && <NoticeBar tone="err" className="mt-2">{error}</NoticeBar>}
    </Modal>
  );
}

/** 删除确认弹层（删除保护，与 MCP 收编条目弹层同思路但语义不同——技能删除没有
 *  「保留 Agent 侧副本」选项：分发出去的本就是 Mesa 管的链接/带标记副本，删除即回收）：
 *  所有技能列出影响面（apps 已分发的 Agent）；内置种子额外警告不会复活；
 *  外部导入提示来源；删除前库目录自动备份（delete_impl 先备份再卸载，保留最近 5 份）。 */
function DeleteSkillModal({
  skill,
  derivedChildren,
  onClose,
  onConfirm,
}: {
  skill: SkillDto;
  /** 从本技能合成的新技能名单（纯提示：独立副本，不受删除影响） */
  derivedChildren: string[];
  onClose: () => void;
  onConfirm: () => Promise<void>;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const impact = skillDeleteImpact(skill.apps, AGENTS);
  const origin = skillOriginLabel(skill);

  async function submit() {
    setBusy(true);
    setError(null);
    try {
      await onConfirm();
      onClose();
    } catch (reason) {
      setError(String(reason));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal open title={`删除技能「${skill.name}」？`} onClose={onClose} size="md">
        {isBuiltinSkill(skill.source) && (
          <p className="mb-1 text-xs leading-5 text-warn-text">
            这是内置技能：删除后不会随启动恢复（内置技能只在种子升级时补播缺失的，
            不复活已删除的）。
          </p>
        )}
        {origin && (
          <p className="mb-1 text-xs leading-5 text-l3">来源：{origin}。</p>
        )}
        {impact.length > 0 && (
          <p className="mb-1 text-xs leading-5 text-l3">
            将从以下 Agent 的技能目录移除：{impact.join("、")}
            （只移除 Mesa 分发的副本/链接，你自己放的同名内容不受影响）。
          </p>
        )}
        {derivedChildren.length > 0 && (
          <p className="mb-1 text-xs leading-5 text-l3">
            有技能从它合成：{derivedChildren.join("、")}
            （独立副本，不受本次删除影响）。
          </p>
        )}
        <p className="mb-1 text-xs leading-5 text-l4">
          删除前会把技能库目录自动备份（每个技能保留最近 5 份），需要时可从备份手动找回。
        </p>
        {error && <NoticeBar tone="err" className="mb-2">{error}</NoticeBar>}
        <div className="mt-4 flex justify-end gap-2">
          {/* 焦点默认给取消（HIG：破坏性动作不做默认按钮），与全局确认框同口径 */}
          <button
            type="button"
            onClick={onClose}
            autoFocus
            className={secondaryActionClass}
          >
            取消
          </button>
          <button
            type="button"
            onClick={() => void submit()}
            disabled={busy}
            className={dangerActionClass}
          >
            {busy ? "删除中…" : "删除"}
          </button>
        </div>
    </Modal>
  );
}

/** 编辑预填：剥掉 SKILL.md 的 frontmatter 只留正文（frontmatter 由表单字段在保存时重新生成） */
function stripFrontmatter(text: string): string {
  const m = text.match(/^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/);
  return m ? text.slice(m[0].length).replace(/^(\r?\n)+/, "") : text;
}

/** 新建/编辑技能（RX3b）：名称=目录名（编辑时锁定）、描述一句话、正文即 SKILL.md 主体。
 *  保存走后端 create_skill / update_skill_content（覆盖前自动备份旧库目录）。 */
function SkillEditorModal({
  mode,
  skill,
  initialBody,
  onClose,
  onDone,
}: {
  mode: "create" | "edit";
  skill?: SkillDto;
  initialBody?: string;
  onClose: () => void;
  /** editedId 用于保存后刷新正在展示的预览面板 */
  onDone: (msg: string, editedId?: string) => void;
}) {
  const [name, setName] = useState(skill?.name ?? "");
  const [description, setDescription] = useState(skill?.description ?? "");
  const [content, setContent] = useState(initialBody ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit() {
    setBusy(true);
    setError(null);
    try {
      if (mode === "create") {
        await invoke("create_skill", {
          name: name.trim(),
          description: description.trim(),
          content,
        });
        onDone(`已创建技能「${name.trim()}」，打开 Agent 开关即可分发`);
      } else if (skill) {
        await invoke("update_skill_content", {
          name: skill.name,
          content,
          description: description.trim(),
        });
        onDone(`已保存「${skill.name}」（旧版本已自动备份）`, skill.id);
      }
      onClose();
    } catch (reason) {
      setError(String(reason));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal
      open
      title={mode === "create" ? "新建技能" : `编辑技能：${skill?.name}`}
      onClose={onClose}
      size="lg"
    >
        <label className="mb-2 block text-sm">
          <span className="mb-1 block text-xs text-l3">
            名称（即目录名，单个安全名称）
          </span>
          <input
            className={fieldClass}
            value={name}
            onChange={(e) => setName(e.target.value)}
            disabled={mode === "edit"}
            placeholder="如 paper-notes"
          />
        </label>
        <label className="mb-2 block text-sm">
          <span className="mb-1 block text-xs text-l3">
            描述（一句话，列表与步骤推荐里展示）
          </span>
          <input
            className={fieldClass}
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            placeholder="这个技能帮 Agent 做什么"
          />
        </label>
        <label className="mb-3 block text-sm">
          <span className="mb-1 block text-xs text-l3">
            正文（SKILL.md 主体，frontmatter 由名称/描述自动生成）
          </span>
          <textarea
            className={`${fieldClass} h-56 resize-y font-mono text-xs`}
            value={content}
            onChange={(e) => setContent(e.target.value)}
            placeholder="把你的工作方法写在这里：步骤、规范、注意事项……"
          />
        </label>
        {mode === "edit" && (
          <p className="mb-2 text-xs text-l4">
            保存会先备份当前版本（保留最近 5 份），SKILL.md 之外的辅助文件不受影响。
          </p>
        )}
        {error && <NoticeBar tone="err" className="mb-2">{error}</NoticeBar>}
        <div className="flex justify-end gap-2">
          <button
            onClick={onClose}
            className={secondaryActionClass}
          >
            取消
          </button>
          <button
            onClick={() => void submit()}
            disabled={busy || !name.trim() || !content.trim()}
            className={primaryActionClass}
          >
            {busy ? "保存中…" : mode === "create" ? "创建" : "保存"}
          </button>
        </div>
    </Modal>
  );
}

/** ◈ 优化技能（RX3b）：去向二选一——原地改（开终端让 Agent 直改库文件，现状行为）｜
 *  另存为新技能（多选源技能 → AI 按人的优化方向合成出稿 → 预览/再编辑 → 确认落库，
 *  源技能零触碰）。一个入口一个主 CTA，按钮文案随去向切换。 */
function OptimizeModal({
  skill,
  skillLib,
  onClose,
  onConfirm,
  onCreated,
}: {
  skill: SkillDto;
  skillLib: SkillDto[] | null;
  onClose: () => void;
  /** 原地改路径：意见 → 开终端（现状行为不变） */
  onConfirm: (opinion: string) => Promise<void>;
  /** 另存路径：新技能落库后回调（预览面板/刷新由父级处理） */
  onCreated: (created: SkillDto) => Promise<void>;
}) {
  const [mode, setMode] = useState<"terminal" | "new">("terminal");
  const [opinion, setOpinion] = useState("");
  const [sources, setSources] = useState<Set<string>>(new Set([skill.id]));
  const [draft, setDraft] = useState<{ name: string; content: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit() {
    setBusy(true);
    setError(null);
    try {
      if (mode === "terminal") {
        await onConfirm(opinion.trim());
        onClose();
        return;
      }
      // 另存：第一阶段出稿（不写盘）
      const ids = [...sources];
      const dto = await invoke<{ name: string; content: string }>("optimize_skills_draft", {
        ids,
        direction: opinion.trim(),
      });
      setDraft({ name: dto.name || "", content: dto.content });
    } catch (reason) {
      setError(String(reason));
    } finally {
      setBusy(false);
    }
  }

  async function confirmCreate() {
    if (!draft) return;
    setBusy(true);
    setError(null);
    try {
      const created = await invoke<SkillDto>("create_user_skill", {
        fullText: draft.content,
        name: draft.name.trim(),
        derivedFrom: (skillLib ?? [])
          .filter((s) => sources.has(s.id))
          .map((s) => s.name),
      });
      await onCreated(created);
      onClose();
    } catch (reason) {
      // 撞名错误在另存语境下指错方向（“改用编辑内容”会引导覆盖源技能）：补一句本语境指引
      const msg = String(reason);
      setError(msg.includes("已存在") ? `${msg}——换个新技能名再试；源技能不要动` : msg);
    } finally {
      setBusy(false);
    }
  }

  if (mode === "new" && draft) {
    return (
      <Modal
        open
        title={`优化另存：${skill.name}`}
        onClose={() => {
          if (!busy) onClose();
        }}
        dismissOnBackdrop={!busy}
        size="lg"
        footer={
          <>
            <button
              type="button"
              onClick={() => {
                setDraft(null);
                setError(null);
              }}
              disabled={busy}
              className={secondaryActionClass}
            >
              返回重选
            </button>
            <button
              type="button"
              onClick={() => void confirmCreate()}
              disabled={busy || !draft.content.trim() || !draft.name.trim()}
              className={primaryActionClass}
            >
              {busy ? "保存中…" : "保存为新技能"}
            </button>
          </>
        }
      >
        <p className="mb-3 text-xs text-l3">
          以下是 AI 生成的新技能内容，可直接微调；确认后保存为独立新技能，原技能保持不变。
        </p>
        <label className="mb-3 block">
          <span className="mb-1 block text-xs text-l3">新技能名（可改）</span>
          <input
            className={fieldClass}
            value={draft.name}
            onChange={(e) => setDraft({ ...draft, name: e.target.value })}
          />
        </label>
        <textarea
          className={`${fieldClass} min-h-64 flex-1 resize-y font-mono text-xs`}
          value={draft.content}
          onChange={(e) => setDraft({ ...draft, content: e.target.value })}
        />
        {error && <NoticeBar tone="err" className="mt-2">{error}</NoticeBar>}
      </Modal>
    );
  }

  return (
    <Modal
      open
      title={`优化技能：${skill.name}`}
      onClose={() => {
        if (!busy) onClose();
      }}
      dismissOnBackdrop={!busy}
      size="md"
      footer={
        <>
          <button type="button" onClick={onClose} disabled={busy} className={secondaryActionClass}>
            取消
          </button>
          <button
            type="button"
            onClick={() => void submit()}
            disabled={busy || !opinion.trim() || (mode === "new" && sources.size === 0)}
            className={primaryActionClass}
          >
            {busy
              ? mode === "terminal"
                ? "打开中…"
                : "AI 出稿中…"
              : mode === "terminal"
                ? "开终端优化"
                : `AI 合成（${sources.size} 个源）`}
          </button>
        </>
      }
    >
        <div className="mb-3">
          <SegTabs<typeof mode>
            variant="boxed"
            size="sm"
            fill
            value={mode}
            onChange={setMode}
            items={[
              { id: "terminal", label: "原地改（开终端）" },
              { id: "new", label: "另存为新技能（AI 出稿）" },
            ]}
          />
        </div>
        {mode === "terminal" ? (
          <p className="mb-3 text-xs text-l3">
            打开终端让 Agent 按你的意见直接改这个技能。改之前 Mesa 先留一份备份，改完回到技能页点这一行的「看优化改动」，可决定保留或撤回。
          </p>
        ) : (
          <>
            <p className="mb-3 text-xs text-l3">
              AI 按你的优化方向把勾选的技能合成一份新技能；出稿后可预览修改，确认后才保存，原技能保持不变。
            </p>
            <div className="mb-3 max-h-64 overflow-auto rounded-lg border border-hairline">
              {(skillLib ?? []).map((s) => (
                <Checkbox
                  key={s.id}
                  disabled={busy}
                  checked={sources.has(s.id)}
                  onChange={(checked) => {
                    const next = new Set(sources);
                    if (checked) next.add(s.id);
                    else next.delete(s.id);
                    setSources(next);
                  }}
                  className="border-b border-hairline px-3 py-2 text-sm last:border-b-0"
                  label={
                    <span className="text-l2">
                      {s.name}
                      {isBuiltinSkill(s.source) && (
                        <span className="ml-2 text-xs text-l4">内置</span>
                      )}
                    </span>
                  }
                />
              ))}
            </div>
          </>
        )}
        <textarea
          autoFocus
          className={`${fieldClass} h-24 resize-y`}
          value={opinion}
          onChange={(e) => setOpinion(e.target.value)}
          placeholder={
            mode === "terminal"
              ? "优化意见，如：补充中文输出格式约定；把检查清单精简到 5 条"
              : "优化方向，如：把我的检索习惯融进内置流程，保留严格档；检查清单按我们组的口径重写"
          }
        />
        {error && <NoticeBar tone="err" className="mt-2">{error}</NoticeBar>}
    </Modal>
  );
}

/** 技能文件逐个对照（内置技能「本机与新版」、◈ 优化「改前与改后」共用）：只画改了的行，可展开两份全文。 */
function SkillFileDiffList({
  files,
  beforeLabel,
  afterLabel,
}: {
  files: { path: string; before: string; after: string; opaque?: boolean }[];
  beforeLabel: string;
  afterLabel: string;
}) {
  return (
    <div className="mt-2 space-y-1.5">
      {files.map((file) => {
        // 只画改了的行（「有差异」三个字看不出改了哪；换行符不同不算改动）
        const diff = skillFileDiff(file.before, file.after);
        const same = !file.opaque && diff.added + diff.removed === 0;
        return (
          <details key={file.path} className="rounded-md border border-hairline bg-canvas">
            <summary className="flex cursor-pointer items-center gap-2 px-2.5 py-1.5 text-l2 hover:bg-hover">
              <span className="min-w-0 flex-1 truncate font-mono">{file.path}</span>
              <span className={same ? "text-l4" : "text-warn-text"}>
                {file.opaque
                  ? "改过（不是文本或太大，不显示内容）"
                  : same
                    ? "未变"
                    : !file.before
                      ? `新增文件 ${diff.added} 行`
                      : !file.after
                        ? `删掉的文件 ${diff.removed} 行`
                        : `${afterLabel} +${diff.added} 行 −${diff.removed} 行`}
              </span>
            </summary>
            {!same && !file.opaque && (
              <div className="border-t border-hairline p-2">
                <p className="mb-1 text-micro text-l4">
                  绿底是{afterLabel}加上的，红底是{afterLabel}去掉的；没改的段落折成 ⋯
                </p>
                <DiffView lines={diff.lines} />
              </div>
            )}
            {!file.opaque && (
              <details className="border-t border-hairline">
                <summary className="cursor-pointer px-2.5 py-1 text-micro text-l4 hover:text-l2">
                  对照两份全文
                </summary>
                <div className="grid grid-cols-2 gap-2 border-t border-hairline p-2">
                  <div className="min-w-0">
                    <div className="mb-1 text-micro text-l4">{beforeLabel}</div>
                    <pre className="max-h-64 overflow-auto whitespace-pre-wrap break-all rounded-sm ccode-well p-2 font-mono text-l3">
                      {file.before || "（尚无）"}
                    </pre>
                  </div>
                  <div className="min-w-0">
                    <div className="mb-1 text-micro text-l4">{afterLabel}</div>
                    <pre className="max-h-64 overflow-auto whitespace-pre-wrap break-all rounded-sm ccode-well p-2 font-mono text-l2">
                      {file.after || "（已删除）"}
                    </pre>
                  </div>
                </div>
              </details>
            )}
          </details>
        );
      })}
    </div>
  );
}

/** ◈ 适配到流水线：成稿在后台生成。这里只预览已有稿，确认才写回。 */
function AdaptModal({
  skill,
  initialContent,
  initialError,
  unchanged = false,
  onClose,
  onSaved,
  onRetry,
}: {
  skill: SkillDto;
  initialContent: string | null;
  initialError: string | null;
  unchanged?: boolean;
  onClose: () => void;
  onSaved: () => Promise<void>;
  onRetry: () => void;
}) {
  const [content, setContent] = useState(initialContent ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(initialError);

  async function confirm() {
    if (!content.trim()) return;
    setBusy(true);
    setError(null);
    try {
      await invoke("write_skill_md", { name: skill.name, fullText: content });
      await onSaved();
      onClose();
    } catch (reason) {
      setError(String(reason));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal
      open
      title={`◈ 适配到流水线：${skill.name}`}
      onClose={onClose}
      size="lg"
    >
        <p className="mb-3 text-xs text-l3">
          AI 按流水线路径约定（papers/、notes/、references.bib
          等）改写技能，并补写 inputs/outputs 接口声明；可再手动改，确认后才写回技能库。
        </p>
        {unchanged ? (
          <p className="mb-3 text-xs text-l3">
            这份技能的路径和顶位声明已经符合流水线，没有重写。下面是原文，确认会原样写回。
          </p>
        ) : null}
        {content.trim() ? (
          <textarea
            className={`${fieldClass} mb-3 min-h-64 flex-1 resize-y font-mono text-xs`}
            value={content}
            onChange={(e) => setContent(e.target.value)}
          />
        ) : (
          <p className="py-8 text-center text-sm text-l4">还没有适配稿。</p>
        )}
        {error && <NoticeBar tone="err" className="mb-2">{error}</NoticeBar>}
        <div className="flex justify-end gap-2">
          <button
            onClick={onClose}
            className={secondaryActionClass}
          >
            取消
          </button>
          {error && (
            <button
              onClick={onRetry}
              disabled={busy}
              className={secondaryActionClass}
            >
              重试
            </button>
          )}
          <button
            onClick={() => void confirm()}
            disabled={busy || !content.trim()}
            className={primaryActionClass}
          >
            {busy ? "处理中…" : "确认写回技能库"}
          </button>
        </div>
    </Modal>
  );
}

/** 挂载到步骤（反向入口）：选项目 → 选步骤，把当前技能追加进 project.toml steps[].skills。
 *  已挂载的步骤置灰；写回走 update_step_skills（读-改-原子写）。 */
function BindToStepModal({
  skill,
  onClose,
  onBound,
}: {
  skill: SkillDto;
  onClose: () => void;
  onBound: (msg: string) => void;
}) {
  const [projects, setProjects] = useState<ProjectDto[] | null>(null);
  const [projectsError, setProjectsError] = useState<string | null>(null);
  const [projectPath, setProjectPath] = useState("");
  const [steps, setSteps] = useState<ProjectStepDto[] | "loading" | "error">(
    "loading",
  );
  const [stepsTick, setStepsTick] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  function loadProjects() {
    setProjects(null);
    setProjectsError(null);
    invoke<ProjectDto[]>("list_projects")
      .then((list) => {
        setProjects(list);
        if (list.length > 0) setProjectPath((cur) => cur || list[0].path);
      })
      .catch((reason) => setProjectsError(String(reason)));
  }

  useEffect(() => {
    loadProjects();
  }, []);

  useEffect(() => {
    if (!projectPath) return;
    setSteps("loading");
    setError(null);
    invoke<ProjectConfigReadDto>("read_project_config", { path: projectPath })
      .then((read) => setSteps(read.config.steps))
      .catch((reason) => {
        // 读取失败不能伪装成“没有步骤”或一直“读取中”。
        setSteps("error");
        setError(`读取项目研究流程失败：${String(reason)}`);
      });
  }, [projectPath, stepsTick]);

  async function bind(step: ProjectStepDto) {
    if (busy || step.skills.includes(skill.name)) return;
    setBusy(true);
    setError(null);
    try {
      await invoke("update_step_skills", {
        projectRoot: projectPath,
        stepName: step.name,
        skills: [...step.skills, skill.name],
      });
      onBound(`已挂载到「${step.name}」`);
      onClose();
    } catch (reason) {
      setError(String(reason));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal
      open
      title={`挂载到步骤：${skill.name}`}
      onClose={() => {
        if (!busy) onClose();
      }}
      dismissOnBackdrop={!busy}
      size="md"
      footer={
        <button type="button" onClick={onClose} disabled={busy} className={secondaryActionClass}>
          关闭
        </button>
      }
    >
        <p className="mb-3 text-xs text-l3">
          把这项技能挂到项目研究流程的某一步；下次开工时该步骤会自动带上它。
        </p>
        {projectsError ? (
          <div className="py-6 text-center">
            <p className="text-sm text-err-text">读取项目列表失败：{projectsError}</p>
            <button
              type="button"
              className={`${secondaryActionClass} mt-2`}
              onClick={() => loadProjects()}
            >
              重试
            </button>
          </div>
        ) : projects === null ? (
          <p className="py-6 text-center text-sm text-l4">读取项目列表…</p>
        ) : projects.length === 0 ? (
          <p className="py-6 text-center text-sm text-l4">
            还没有添加项目——先新建项目并配好研究流程
          </p>
        ) : (
          <>
            <div className="mb-2.5">
              <MenuSelect
                aria-label="选择项目"
                value={projectPath}
                onChange={setProjectPath}
                options={projects.map((p) => ({ value: p.path, label: p.name }))}
              />
            </div>
            <div className="max-h-56 overflow-auto rounded-lg border border-field">
              {steps === "loading" ? (
                <p className="px-3 py-4 text-center text-xs text-l4">
                  读取步骤…
                </p>
              ) : steps === "error" ? (
                <div className="px-3 py-4 text-center">
                  <button
                    type="button"
                    className={rowActionClass}
                    onClick={() => setStepsTick((n) => n + 1)}
                  >
                    重新读取步骤
                  </button>
                </div>
              ) : steps.length === 0 ? (
                <p className="px-3 py-4 text-center text-xs text-l4">
                  该项目还没有研究流程步骤
                </p>
              ) : (
                steps.map((step) => {
                  const mounted = step.skills.includes(skill.name);
                  return (
                    <button
                      key={step.name}
                      type="button"
                      disabled={mounted || busy}
                      onClick={() => void bind(step)}
                      title={
                        mounted ? "该步骤已挂载此技能" : `挂载到「${step.name}」`
                      }
                      className="flex w-full items-center justify-between px-3 py-2 text-left text-sm text-l2 hover:bg-hover disabled:opacity-50"
                    >
                      <span className="min-w-0 truncate">{step.name}</span>
                      <span className="shrink-0 text-micro text-l4">
                        {mounted ? "已挂载" : "挂载"}
                      </span>
                    </button>
                  );
                })
              )}
            </div>
          </>
        )}
        {error && <NoticeBar tone="err" className="mt-2">{error}</NoticeBar>}
    </Modal>
  );
}

export default function SkillsPage({ visible }: { visible: boolean }) {
  const [skills, setSkills] = useState<SkillDto[]>([]);
  const [loading, setLoading] = useState(true);
  const [catCollapsed, setCatCollapsed] = useState<Set<string>>(new Set());
  function toggleCat(cat: string) {
    setCatCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(cat)) next.delete(cat);
      else next.add(cat);
      return next;
    });
  }
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [modal, setModal] = useState<
    | {
        kind: "import";
        github?: { repo: string; branch: string; subdir: string };
      }
    | { kind: "discover" }
    | null
  >(null);
  const [discovered, setDiscovered] = useState<DiscoveredSkillDto[]>([]);
  const [applying, setApplying] = useState<Record<string, boolean>>({});
  const [preview, setPreview] = useState<{
    skill: SkillDto;
    content: string;
  } | null>(null);
  const [rowMenu, setRowMenu] = useState<{
    x: number;
    y: number;
    skill: SkillDto;
  } | null>(null);
  const [topMenu, setTopMenu] = useState<{ x: number; y: number } | null>(null);
  const [updates, setUpdates] = useState<Record<string, SkillUpdateDto>>({});
  const [checkingUpdates, setCheckingUpdates] = useState(false);
  // 内置技能新版提示：加载时 best-effort 检测；更新失败行内报错（按技能名记录）
  const [builtinUpdates, setBuiltinUpdates] = useState<string[]>([]);
  // ◈ 优化原地改的改前改后对照（技能行「看优化改动」打开）
  const [optimizeReview, setOptimizeReview] = useState<{
    skill: SkillDto;
    startedAt: string;
    files: { path: string; before: string; after: string; opaque: boolean }[];
  } | null>(null);
  const [optimizeFinishing, setOptimizeFinishing] = useState(false);
  const [builtinPreview, setBuiltinPreview] = useState<{ name: string; revision: string; files: { path: string; current: string; proposed: string }[] } | null>(null);
  const [builtinApplying, setBuiltinApplying] = useState<string | null>(null);
  const [builtinErrors, setBuiltinErrors] = useState<Record<string, string>>(
    {},
  );
  // ◈ 技能翻译（英文技能友好）：ai_prompt 一次性调用，译文随会话缓存（skill.id → 译文），
  // 只读展示不写库文件；切换技能各自缓存
  const [translations, setTranslations] = useState<Record<string, string>>({});
  const [translating, setTranslating] = useState(false);
  const [showOriginal, setShowOriginal] = useState(false);
  const translation = preview
    ? (translations[preview.skill.id] ?? null)
    : null;
  // SKILL.md 预览默认按 Markdown 渲染（frontmatter 拆成字段表）；「源码」切回原文等宽
  const [skillSourceView, setSkillSourceView] = useState(false);
  const shownSkillText = preview
    ? translation && !showOriginal
      ? translation
      : preview.content
    : "";
  const skillDoc = useMemo(() => {
    const { fields, body } = splitSkillFrontmatter(shownSkillText);
    return {
      // name / description 面板顶部已经写过，不再列一遍
      fields: fields.filter((f) => f.key !== "name" && f.key !== "description"),
      html: sanitizeDocumentHtml(
        marked.parse(body, { gfm: true, breaks: false, async: false }) as string,
      ),
    };
  }, [shownSkillText]);

  async function toggleTranslation() {
    if (!preview) return;
    if (translation) {
      setShowOriginal((v) => !v);
      return;
    }
    setTranslating(true);
    try {
      // 超出 8KB 截断（长文档翻核心部分），prompt 显式要求保留 Markdown 结构
      const text = preview.content.slice(0, 8192);
      const zh = await invoke<string>("ai_prompt", {
        profileId: null,
        fnKey: "translate",
        prompt: `把以下技能文档翻译为中文，保持 Markdown 结构与代码块原样，只输出译文，不要任何解释：\n\n${text}`,
      });
      setTranslations((m) => ({ ...m, [preview.skill.id]: zh.trim() }));
      setShowOriginal(false);
    } catch (reason) {
      setError(`翻译失败：${String(reason)}`);
    } finally {
      setTranslating(false);
    }
  }
  // 技能编辑器（RX3b）：create=空白表单；edit=预填名称/描述/正文（名称锁定）
  const [editor, setEditor] = useState<
    | { mode: "create" }
    | { mode: "edit"; skill: SkillDto; body: string }
    | null
  >(null);
  // ◈ 优化：内联收集意见后开终端让 Agent 改写 SKILL.md
  const [optimize, setOptimize] = useState<SkillDto | null>(null);
  // ◈ 适配到流水线（AI 改写稿预览确认）与反向挂载到步骤
  const [adapt, setAdapt] = useState<SkillDto | null>(null);
  const skillAdaptJobs = useAppStore((s) => s.skillAdaptJobs);
  const skillAdaptOpenId = useAppStore((s) => s.skillAdaptOpenId);
  const startSkillAdapt = useAppStore((s) => s.startSkillAdapt);
  const markSkillAdaptOpened = useAppStore((s) => s.markSkillAdaptOpened);
  const clearSkillAdapt = useAppStore((s) => s.clearSkillAdapt);
  const setSkillAdaptOpenId = useAppStore((s) => s.setSkillAdaptOpenId);

  useEffect(() => {
    if (!skillAdaptOpenId) return;
    const skill = skills.find((item) => item.id === skillAdaptOpenId);
    if (!skill) return;
    setAdapt(skill);
    markSkillAdaptOpened(skill.id);
    setSkillAdaptOpenId(null);
  }, [markSkillAdaptOpened, setSkillAdaptOpenId, skillAdaptOpenId, skills]);

  function openAdapt(skill: SkillDto) {
    const job = skillAdaptJobs[skill.id];
    if (job?.status === "running") {
      toast(`「${skill.name}」的适配稿还在生成`);
      return;
    }
    if (job?.status === "ready" && job.content) {
      markSkillAdaptOpened(skill.id);
      setAdapt(skill);
      return;
    }
    if (job?.status === "error") {
      setAdapt(skill);
      return;
    }
    startSkillAdapt({ id: skill.id, name: skill.name });
    toast(`正在后台生成「${skill.name}」的适配稿，完成后在待你处理里通知`);
  }
  const [bindSkill, setBindSkill] = useState<SkillDto | null>(null);
  const setPendingTerminal = useAppStore((s) => s.setPendingTerminal);
  const setPage = useAppStore((s) => s.setPage);
  const agents = useAppStore((s) => s.agents);
  // 列表「N 个 Agent」判部分应用用：检测数据没回来时不判
  const installedAgentIds = useMemo(
    () =>
      agents.length ? new Set(agents.filter((a) => a.binaryPath).map((a) => a.id)) : null,
    [agents],
  );

  async function refresh() {
    try {
      const list = await invoke<SkillDto[]>("list_skills");
      setSkills(list);
      // 技能库刚变过：失效行为键用的 provides 缓存（导入/新建/编辑/更新/删除都经 refresh 回刷）
      invalidateSkillProvides();
      // 预览面板跟随最新数据（resync/分类等变化），技能消失时关闭预览
      setPreview((prev) => {
        if (!prev) return prev;
        const fresh = list.find((item) => item.id === prev.skill.id);
        return fresh ? { ...prev, skill: fresh } : null;
      });
      setError(null);
    } catch (e) {
      setError(String(e));
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    if (visible) void refresh();
  }, [visible]);

  // 内置技能新版检测：失败必须可见，避免把“检查失败”误认为“没有更新”
  useEffect(() => {
    if (!visible) return;
    invoke<string[]>("check_builtin_skill_updates")
      .then((names) => {
        setBuiltinUpdates(names);
        useAppStore.getState().setBuiltinSkillUpdates(names);
      })
      .catch((reason) => {
        setBuiltinUpdates([]);
        useAppStore.getState().setBuiltinSkillUpdates([]);
        setError(`检查内置技能更新失败：${String(reason)}`);
      });
  }, [visible]);

  /** 一键更新内置技能为官方最新版（覆盖前自动备份）；成功移出提示条并刷新列表 */
  async function onApplyBuiltinUpdate(name: string, expectedRevision: string) {
    if (builtinApplying) return;
    setBuiltinApplying(name);
    setBuiltinErrors((prev) => ({ ...prev, [name]: "" }));
    try {
      const synced = await invoke<string[]>("apply_builtin_skill_update", { name, expectedRevision });
      setBuiltinUpdates((prev) => {
        const next = prev.filter((n) => n !== name);
        useAppStore.getState().setBuiltinSkillUpdates(next);
        return next;
      });
      const labels = synced.map((id) => AGENTS.find((a) => a.id === id)?.label ?? id);
      setNotice(
        `内置技能「${name}」已更新到最新版（原文件已备份）` +
          (labels.length ? `，并同步给 ${labels.join("、")}` : ""),
      );
      setError(null);
      await refresh();
    } catch (e) {
      setBuiltinErrors((prev) => ({ ...prev, [name]: String(e) }));
    } finally {
      setBuiltinApplying(null);
    }
  }

  /** 全部更新：逐个现取 revision 再采用（同单个更新，覆盖前各自备份）；失败的留在提示条里并就地报错 */
  async function onApplyAllBuiltinUpdates() {
    if (builtinApplying || builtinUpdates.length === 0) return;
    if (
      !(await confirmDialog(
        `把 ${builtinUpdates.length} 个内置技能更新到最新版？\n\n你自己改过的内容会被覆盖（先自动备份）。`,
        { confirmText: "备份并全部更新" },
      ))
    ) return;
    setBuiltinApplying("*");
    const done: string[] = [];
    const failed: Record<string, string> = {};
    const synced = new Set<string>();
    for (const name of builtinUpdates) {
      try {
        const { revision } = await invoke<{ revision: string }>("preview_builtin_skill_update", { name });
        const agents = await invoke<string[]>("apply_builtin_skill_update", { name, expectedRevision: revision });
        agents.forEach((id) => synced.add(id));
        done.push(name);
      } catch (e) {
        failed[name] = String(e);
      }
    }
    setBuiltinUpdates((prev) => {
      const next = prev.filter((n) => !done.includes(n));
      useAppStore.getState().setBuiltinSkillUpdates(next);
      return next;
    });
    setBuiltinErrors((prev) => ({ ...prev, ...failed }));
    const labels = [...synced].map((id) => AGENTS.find((a) => a.id === id)?.label ?? id);
    const failedCount = Object.keys(failed).length;
    if (done.length) {
      setNotice(
        `已更新 ${done.length} 个内置技能（原文件已备份）` +
          (labels.length ? `，并同步给 ${labels.join("、")}` : "") +
          (failedCount ? `；${failedCount} 个未更新，原因见提示条` : ""),
      );
    }
    if (failedCount && !done.length) setError(`${failedCount} 个内置技能更新失败，原因见提示条`);
    setBuiltinApplying(null);
    if (done.length) await refresh();
  }

  /** 切换某 Agent 的应用开关（apply_skill），按钮级 spinner */
  async function toggleApp(skill: SkillDto, agent: string) {
    const key = `${skill.id}:${agent}`;
    if (applying[key]) return;
    setApplying((prev) => ({ ...prev, [key]: true }));
    try {
      await invoke("apply_skill", {
        id: skill.id,
        agent,
        enabled: !skill.apps[agent],
      });
      setSkills((prev) =>
        prev.map((s) =>
          s.id === skill.id
            ? { ...s, apps: { ...s.apps, [agent]: !s.apps[agent] } }
            : s,
        ),
      );
      // 乐观更新后拉取最新 appModes/staleCopies
      await refresh();
      setError(null);
    } catch (e) {
      setError(String(e));
    } finally {
      setApplying((prev) => ({ ...prev, [key]: false }));
    }
  }

  /** 一键应用：把技能分发到所有尚未启用的 agent（仅限该技能 apps 表中列出的，即规格声明了技能目录的）。
   *  未安装的 Agent 跳过并告知——CLI 不在时分发只会往它的配置目录塞没人读的副本
   *  （如这台电脑没装的 cursor-agent）。detect 数据未就位（agents 为空）时不过滤，退回旧行为 */
  async function applyAllAgents(skill: SkillDto) {
    const key = `${skill.id}:__all__`;
    if (applying[key]) return;
    const known = new Set(agents.map((a) => a.id));
    const installed = new Set(
      agents.filter((a) => a.binaryPath).map((a) => a.id),
    );
    const pending = Object.keys(skill.apps).filter((a) => !skill.apps[a]);
    const filterOn = agents.length > 0;
    const targets = filterOn
      ? pending.filter((a) => !known.has(a) || installed.has(a))
      : pending;
    const skipped = filterOn
      ? pending.filter((a) => known.has(a) && !installed.has(a))
      : [];
    if (skipped.length > 0) {
      setNotice(
        `已跳过未安装的 ${skipped.map((a) => AGENTS.find((g) => g.id === a)?.label ?? a).join("、")}`,
      );
    }
    if (targets.length === 0) return;
    setApplying((prev) => ({ ...prev, [key]: true }));
    try {
      for (const agent of targets) {
        await invoke("apply_skill", { id: skill.id, agent, enabled: true });
      }
      // 乐观更新后拉取最新 appModes/staleCopies
      await refresh();
      setError(null);
    } catch (e) {
      setError(String(e));
      await refresh();
    } finally {
      setApplying((prev) => ({ ...prev, [key]: false }));
    }
  }

  const [catEdit, setCatEdit] = useState<{ id: string; value: string } | null>(
    null,
  );
  // Enter 提交未完成时 input 失焦会触发第二次提交，用 guard 挡住
  const catSubmitting = useRef(false);

  async function submitCategory(id: string, value: string) {
    if (catSubmitting.current) return;
    catSubmitting.current = true;
    try {
      await invoke("set_skill_category", {
        id,
        category: value.trim() || null,
      });
      setCatEdit(null);
      await refresh();
    } catch (e) {
      setError(String(e));
    } finally {
      catSubmitting.current = false;
    }
  }

  const [tagEdit, setTagEdit] = useState<{ id: string; value: string } | null>(
    null,
  );
  const tagSubmitting = useRef(false);

  async function submitTags(id: string, value: string) {
    if (tagSubmitting.current) return;
    tagSubmitting.current = true;
    try {
      // 逗号/空格分隔（含中文逗号），去空去重，超 4 个截断；留空 = 清除全部标签
      const tags = [
        ...new Set(
          value
            .split(/[,，\s]+/)
            .map((t) => t.trim())
            .filter(Boolean),
        ),
      ].slice(0, 4);
      await invoke("set_skill_tags", { id, tags });
      setTagEdit(null);
      await refresh();
    } catch (e) {
      setError(String(e));
    } finally {
      tagSubmitting.current = false;
    }
  }

  async function onView(skill: SkillDto) {
    try {
      const content = await invoke<string>("read_skill_md", { id: skill.id });
      setPreview({ skill, content });
      setError(null);
    } catch (e) {
      setError(String(e));
    }
  }

  /** 编辑内容：读 SKILL.md 剥掉 frontmatter 预填编辑器表单 */
  async function onEdit(skill: SkillDto) {
    try {
      const full = await invoke<string>("read_skill_md", { id: skill.id });
      setEditor({ mode: "edit", skill, body: stripFrontmatter(full) });
      setError(null);
    } catch (e) {
      setError(String(e));
    }
  }

  /** ◈ 优化：先给库里这份留底（改完能对照、能撤回），再以技能库目录为 cwd 开终端，
   *  预填「阅读 + 按意见优化」指令（Agent 直接改写库文件）。留底失败不开终端。 */
  async function confirmOptimize(skill: SkillDto, opinion: string) {
    try {
      const target = await invoke<SkillPathDto>("begin_skill_optimize", {
        id: skill.id,
      });
      setPendingTerminal({
        cwd: target.dir,
        extraEnv: {},
        title: `优化技能 ${skill.name}`,
        reuseKey: `skill-opt:${skill.id}`,
        initialPrompt: `阅读 ${target.mdPath}，按以下意见优化它：\n${opinion}\n\n改完列一下改了哪些地方。`,
      });
      setPage("terminal");
    } catch (e) {
      setError(`打开技能优化终端失败：${String(e)}`);
    }
  }

  /** ◈ 优化原地改的验收：打开改前改后对照 */
  async function openOptimizeReview(skill: SkillDto) {
    try {
      const dto = await invoke<{
        startedAt: string;
        files: { path: string; before: string; after: string; opaque: boolean }[];
      }>("skill_optimize_review", { id: skill.id });
      setOptimizeReview({ skill, ...dto });
      setError(null);
    } catch (e) {
      setError(String(e));
    }
  }

  /** 保留改动（顺带同步复制件）或撤回到改前（改后的版本进备份） */
  async function finishOptimize(skill: SkillDto, keep: boolean) {
    if (
      !keep &&
      !(await confirmDialog(
        `把「${skill.name}」退回到这次优化之前的样子？改后的版本会放进技能备份，需要时还能找回。`,
        { confirmText: "撤回" },
      ))
    ) {
      return;
    }
    setOptimizeFinishing(true);
    try {
      const agents = await invoke<string[]>("finish_skill_optimize", { id: skill.id, keep });
      const synced = agents.length ? `，已同步给 ${agents.join("、")}` : "";
      setNotice(keep ? `已保留「${skill.name}」的优化${synced}` : `已撤回「${skill.name}」的优化${synced}`);
      setOptimizeReview(null);
      setError(null);
      await refresh();
    } catch (e) {
      setError(String(e));
    } finally {
      setOptimizeFinishing(false);
    }
  }

  /** 副本过期：把库里的最新版本重新分发到漂移的 Agent 副本 */
  async function onResync(skill: SkillDto) {
    try {
      const agents = await invoke<string[]>("resync_skill_copies", {
        id: skill.id,
      });
      setNotice(agents.length ? `已同步：${agents.join("、")}` : "副本已同步");
      setError(null);
      await refresh();
    } catch (e) {
      setError(String(e));
    }
  }

  // 删除确认改走 DeleteSkillModal 弹层（影响面/来源/内置警告/备份说明集中在弹层里）
  const [deleteTarget, setDeleteTarget] = useState<SkillDto | null>(null);

  async function confirmDelete(skill: SkillDto) {
    await invoke("delete_skill", { id: skill.id });
    if (preview?.skill.id === skill.id) setPreview(null);
    await refresh();
  }

  // 一键应用 GitHub 更新：按安装时记录的 repo/ref/subdir 下载并覆盖（自动备份），只动该技能
  const [applyingUpdate, setApplyingUpdate] = useState<string | null>(null);
  async function onApplyUpdate(skill: SkillDto) {
    if (applyingUpdate) return;
    if (
      !(await confirmDialog(
        `把技能「${skill.name}」更新到最新版？\n\n本机的会被覆盖（先自动备份）。`,
      ))
    )
      return;
    setApplyingUpdate(skill.id);
    try {
      await invoke("apply_skill_update", { id: skill.id });
      setNotice(`技能「${skill.name}」已更新到 GitHub 最新版本`);
      setUpdates((prev) => {
        const next = {
          ...prev,
          [skill.id]: {
            ...prev[skill.id],
            updateAvailable: false,
            message: "已是 GitHub 最新版本",
          },
        };
        useAppStore
          .getState()
          .setExternalSkillUpdates(
            Object.values(next)
              .filter((u) => u.updateAvailable)
              .map((u) => skills.find((s) => s.id === u.id)?.name ?? u.id),
          );
        return next;
      });
      setError(null);
      await refresh();
    } catch (e) {
      setError(String(e));
    } finally {
      setApplyingUpdate(null);
    }
  }

  async function onExport(ids: string[], defaultName: string) {
    try {
      const destPath = await save({
        defaultPath: defaultName,
        filters: [{ name: "ZIP", extensions: ["zip"] }],
      });
      if (!destPath) return;
      const out = await invoke<string>("export_skills", { ids, destPath });
      setNotice(`已导出：${out}`);
      setError(null);
    } catch (e) {
      setError(String(e));
    }
  }

  async function onDiscover() {
    try {
      const items = await invoke<DiscoveredSkillDto[]>("discover_unmanaged");
      setDiscovered(items);
      setModal({ kind: "discover" });
      setError(null);
    } catch (e) {
      setError(String(e));
    }
  }

  async function onCheckUpdates() {
    setCheckingUpdates(true);
    setNotice("正在检查 GitHub 更新…");
    try {
      const items = await invoke<SkillUpdateDto[]>("check_skill_updates");
      setUpdates(Object.fromEntries(items.map((item) => [item.id, item])));
      useAppStore
        .getState()
        .setExternalSkillUpdates(
          items
            .filter((item) => item.updateAvailable)
            .map((item) => skills.find((s) => s.id === item.id)?.name ?? item.id),
        );
      setNotice(
        items.length ? "GitHub 技能更新检查完成" : "没有可检查的 GitHub 技能",
      );
      setError(null);
    } catch (reason) {
      setNotice(null);
      setError(String(reason));
    } finally {
      setCheckingUpdates(false);
    }
  }

  // 存量回填：自动分类（#15）落地前导入的 GitHub 技能没有分类，按仓库名补上；已有分类不动
  async function onBackfillCategories() {
    try {
      const n = await invoke<number>("backfill_skill_categories");
      setNotice(
        n ? `已按仓库名补充分类：${n} 个技能` : "没有需要补充分类的 GitHub 技能",
      );
      setError(null);
      if (n) await refresh();
    } catch (e) {
      setError(String(e));
    }
  }

  const appliedCount = skills.filter((s) =>
    Object.values(s.apps).some(Boolean),
  ).length;
  // 技能一多（内置 14 + 自建 + GitHub 导入）就只能靠肉眼在分组里找（v3.88 补搜索）。
  // 范围 = 名称 + 描述 + 分类 + 来源，正文搜索留二期（要后端支持）
  const [sharedFilter, setSharedFilter] = useState(getToolLibrarySharedFilter);
  const [toolProjects, setToolProjects] = useState<ProjectDto[]>([]);
  const [projectSkillNames, setProjectSkillNames] = useState<Set<string> | null>(null);
  useEffect(() => subscribeToolLibraryFilter(setSharedFilter), []);
  useEffect(() => {
    if (!visible) return;
    registerToolLibraryPageNavigator((p) => setPage(p));
    void invoke<ProjectDto[]>("list_projects").then(setToolProjects).catch(() => {});
  }, [visible, setPage]);
  useEffect(() => {
    if (sharedFilter.projectPath === "all") {
      setProjectSkillNames(null);
      return;
    }
    let stale = false;
    void invoke<ProjectConfigReadDto>("read_project_config", { path: sharedFilter.projectPath })
      .then((res) => {
        if (stale) return;
        const set = new Set<string>(res.config.skills ?? []);
        for (const st of res.config.steps ?? []) for (const s of st.skills ?? []) set.add(s);
        setProjectSkillNames(set);
      })
      .catch(() => { if (!stale) setProjectSkillNames(null); });
    return () => { stale = true; };
  }, [sharedFilter.projectPath]);
  const query = sharedFilter.query;
  // 「哪些步骤在用」反查（v3.88）：打开预览时扫一次已注册项目的 project.toml，
  // null = 查询中。纯读，不轮询；单个项目读失败静默跳过（未注册/档案卡缺失是常态）
  const [skillUsage, setSkillUsage] = useState<
    { projectPath: string; projectName: string; step: string }[] | null
  >(null);

  useEffect(() => {
    if (!preview) {
      setSkillUsage(null);
      return;
    }
    let stale = false;
    const name = preview.skill.name;
    setSkillUsage(null);
    void (async () => {
      const hits: { projectPath: string; projectName: string; step: string }[] = [];
      try {
        const projects = await invoke<ProjectDto[]>("list_projects");
        for (const p of projects) {
          try {
            const read = await invoke<ProjectConfigReadDto>(
              "read_project_config",
              { path: p.path },
            );
            for (const st of read.config.steps)
              if (st.skills.includes(name))
                hits.push({ projectPath: p.path, projectName: p.name, step: st.name });
          } catch {
            /* 未注册/档案卡缺失是常态，跳过 */
          }
        }
      } catch {
        /* 列不出项目就当没有 */
      }
      if (!stale) setSkillUsage(hits);
    })();
    return () => {
      stale = true;
    };
  }, [preview]);
  const [statusFilter, setStatusFilter] = useState<"all" | "applied" | "attention">("all");
  const skillNeedsAttention = (sk: SkillDto) =>
    (sk.staleCopies ?? []).length > 0 ||
    Boolean(updates[sk.id]?.updateAvailable) ||
    Boolean(sk.optimizeReview?.changed) ||
    builtinUpdates.includes(sk.name);
  const attentionCount = skills.filter(skillNeedsAttention).length;
  const q = query.trim().toLowerCase();
  const hasActiveScopeFilter =
    Boolean(q) ||
    statusFilter !== "all" ||
    sharedFilter.targetAgent !== "all" ||
    sharedFilter.sourceFilter !== "all" ||
    sharedFilter.projectPath !== "all";
  const matched = filterSkillsBySharedScope(
    skills,
    { ...sharedFilter, attentionOnly: sharedFilter.attentionOnly || statusFilter === "attention" },
    { projectSkillNames, needsAttention: skillNeedsAttention },
  ).filter((sk) => statusFilter !== "applied" || Object.values(sk.apps).some(Boolean));

  return (
    <div className="relative flex h-full">
      {/* 2026-10-29：分类组去卡片，组标题改粗体节标题，技能行去掉重复图标；页头与宽度维持原样 */}
      <div className="min-w-0 flex-1 overflow-auto">
        <PageFrame width="wide">
          <PageHeader
            title="技能"
            meta={`${skills.length} 个 · 已启用 ${appliedCount}`}
            actions={
              <>
                <button
                  type="button"
                  onClick={() => setEditor({ mode: "create" })}
                  className={`${primaryActionClass} gap-1`}
                >
                  <Plus size={13} strokeWidth={2.2} aria-hidden="true" />
                  <span>创建技能</span>
                </button>
                <button
                  type="button"
                  aria-haspopup="menu"
                  aria-expanded={Boolean(topMenu)}
                  onClick={(event) => {
                    const rect = event.currentTarget.getBoundingClientRect();
                    setTopMenu({ x: rect.right, y: rect.bottom + 4 });
                  }}
                  title="更多技能操作"
                  aria-label="更多技能操作"
                  className="flex h-8 w-8 items-center justify-center rounded-md text-l3 hover:bg-hover hover:text-l1"
                >
                  <MoreHorizontal size={15} strokeWidth={1.8} aria-hidden="true" />
                </button>
              </>
            }
          />
          <ToolLibraryHeaderBar
            activeTab="skills"
            projects={toolProjects}
            onSwitchTab={(t) => setPage(t === "skills" ? "skills" : "mcp")}
          />
          {!loading && skills.length > 0 && (
            <PageToolbar>
              <SegTabs
                variant="boxed"
                size="sm"
                value={statusFilter}
                onChange={setStatusFilter}
                items={[
                  { id: "all", label: `全部 ${skills.length}` },
                  { id: "applied", label: `已启用 ${appliedCount}` },
                  {
                    id: "attention",
                    label: (
                      <span className="inline-flex items-center gap-1.5">
                        {attentionCount > 0 && (
                          <span className="size-1.5 rounded-full bg-warn-text" aria-hidden="true" />
                        )}
                        待同步/更新 {attentionCount}
                      </span>
                    ),
                  },
                ]}
              />
              <div className="ml-auto flex items-center gap-2">
                {hasActiveScopeFilter && (
                  <span className="shrink-0 text-micro tabular-nums text-l4">
                    {matched.length} / {skills.length}
                  </span>
                )}
                <PaneSearch
                  className="w-60 max-w-full"
                  value={query}
                  onChange={(v) => updateToolLibrarySharedFilter({ query: v })}
                  placeholder="搜索技能（名称 / 描述 / 分类）"
                  label="搜索技能"
                />
              </div>
            </PageToolbar>
          )}
          {optimizeReview && (
            <section
              className="mb-3 rounded-md ccode-well p-3 text-xs"
              aria-label="技能优化改动"
            >
              <h3 className="text-sm font-medium text-l1">
                {optimizeReview.skill.name}：这次优化改了什么
              </h3>
              <p className="mt-0.5 text-l4">
                开终端优化前 Mesa 留了一份改前的样子。保留就用改后的版本，并同步给已启用这项技能的 Agent；
                撤回就退回改前，改后的版本放进技能备份。
              </p>
              {optimizeReview.files.length ? (
                <SkillFileDiffList files={optimizeReview.files} beforeLabel="改前" afterLabel="改后" />
              ) : (
                <p className="mt-2 text-l3">只有换行符不同，内容没变。</p>
              )}
              <div className="mt-3 flex items-center justify-end gap-2">
                <button
                  type="button"
                  className={secondaryActionClass}
                  onClick={() => setOptimizeReview(null)}
                >
                  稍后再看
                </button>
                <button
                  type="button"
                  className={secondaryActionClass}
                  disabled={optimizeFinishing}
                  onClick={() => void finishOptimize(optimizeReview.skill, false)}
                >
                  撤回这次优化
                </button>
                <button
                  type="button"
                  className={primaryActionClass}
                  disabled={optimizeFinishing}
                  onClick={() => void finishOptimize(optimizeReview.skill, true)}
                >
                  {optimizeFinishing ? "处理中…" : "保留改动"}
                </button>
              </div>
            </section>
          )}
          {builtinPreview && (
            <section
              className="mb-3 rounded-md ccode-well p-3 text-xs"
              aria-label="内置技能更新预览"
            >
              <h3 className="text-sm font-medium text-l1">
                {builtinPreview.name}：本机与新版对照
              </h3>
              <p className="mt-0.5 text-l4">
                不会自动覆盖。采用新版前会先备份本机文件；你自己改过的内容不会自动合并。
                采用后会顺带把新版拷给已启用这项技能的 Agent（它们用的是复制件），不用再点「同步副本」。
              </p>
              <SkillFileDiffList
                files={builtinPreview.files.map((f) => ({ path: f.path, before: f.current, after: f.proposed }))}
                beforeLabel="本机"
                afterLabel="新版"
              />
              <div className="mt-3 flex items-center justify-end gap-2">
                <button
                  type="button"
                  className={secondaryActionClass}
                  onClick={() => setBuiltinPreview(null)}
                >
                  保留本机版本
                </button>
                <button
                  type="button"
                  className={primaryActionClass}
                  disabled={builtinApplying !== null}
                  onClick={async () => {
                    if (
                      await confirmDialog(
                        "将备份本机文件再更新所列技能文件。自改内容不会自动合并，确认采用新版？",
                        { confirmText: "备份并更新" },
                      )
                    ) {
                      await onApplyBuiltinUpdate(builtinPreview.name, builtinPreview.revision);
                      setBuiltinPreview(null);
                    }
                  }}
                >
                  {builtinApplying ? "更新中…" : "备份并采用新版"}
                </button>
              </div>
            </section>
          )}
          {builtinUpdates.length > 0 && (
            <div className="mb-3 rounded-lg bg-chat-bubble px-3.5 py-2.5 text-xs text-l3">
              <div className="flex items-start justify-between gap-3">
                <p>
                  内置技能有新版：{builtinUpdates.join("、")}（共{" "}
                  {builtinUpdates.length}{" "}
                  个）——更新会用官方最新版覆盖库内副本，原文件自动备份为
                  SKILL.md.bak
                </p>
                <button
                  type="button"
                  disabled={builtinApplying !== null}
                  onClick={() => void onApplyAllBuiltinUpdates()}
                  className={`${secondaryActionClass} shrink-0`}
                >
                  {builtinApplying === "*" ? "更新中…" : "全部更新"}
                </button>
              </div>
              <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1.5">
                {builtinUpdates.map((name) => (
                  <span key={name} className="inline-flex items-center gap-1.5">
                    <span className="text-l2">{name}</span>
                    <button
                      type="button"
                      disabled={builtinApplying !== null}
                      onClick={() => { void invoke<{ revision: string; files: { path: string; current: string; proposed: string }[] }>("preview_builtin_skill_update", { name }).then((preview) => setBuiltinPreview({ name, ...preview })).catch((e) => setBuiltinErrors((prev) => ({ ...prev, [name]: String(e) }))); }}
                      className={rowActionClass}
                    >
                      {builtinApplying === name ? "更新中…" : "查看差异"}
                    </button>
                    {builtinErrors[name] ? (
                      <span className="text-err-text">
                        {builtinErrors[name]}
                      </span>
                    ) : null}
                  </span>
                ))}
              </div>
            </div>
          )}
          {error && <NoticeBar tone="err" className="mb-3" onDismiss={() => setError(null)}>{error}</NoticeBar>}
          {notice && <NoticeBar className="mb-3" onDismiss={() => setNotice(null)}>{notice}</NoticeBar>}
          {loading ? (
            <LoadingRows />
          ) : skills.length === 0 ? (
            <EmptyState
              title="还没有技能"
              detail="导入现有技能，或把自己的研究方法新建为可复用技能。"
              action={
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => setEditor({ mode: "create" })}
                    className={primaryActionClass}
                  >
                    创建技能
                  </button>
                  <button
                    type="button"
                    onClick={() => setModal({ kind: "import" })}
                    className={secondaryActionClass}
                  >
                    导入技能
                  </button>
                </div>
              }
            />
          ) : (
            <div>
              {matched.length === 0 && (
                <EmptyState
                  compact
                  title={q ? `没有匹配「${query.trim()}」的技能` : "当前筛选下没有技能"}
                  detail="换个关键词，或切换回「全部」查看所有技能。"
                  action={
                    <button
                      type="button"
                      onClick={() => {
                        resetToolLibrarySharedFilter();
                        setStatusFilter("all");
                      }}
                      className={secondaryActionClass}
                    >
                      显示全部
                    </button>
                  }
                />
              )}
              <div>
                {[
                  ...new Set(matched.map((skill) => skill.category ?? "未分类")),
                ]
                  .sort((a, b) => (a === "未分类" ? 1 : b === "未分类" ? -1 : 0))
                  .map((category) => {
                  const categorySkills = matched.filter(
                    (skill) => (skill.category ?? "未分类") === category,
                  );
                  const distinctSources = [
                    ...new Set(categorySkills.map((s) => sourceLabel(s))),
                  ];
                  const groupSource =
                    distinctSources.length === 1 &&
                    !category.includes(distinctSources[0]!)
                      ? distinctSources[0]
                      : null;
                  return (
                    <section key={category} className="mt-5 first:mt-2">
                      <button
                        type="button"
                        onClick={() => toggleCat(category)}
                        aria-label={
                          catCollapsed.has(category) ? `展开 ${category}` : `收起 ${category}`
                        }
                        aria-expanded={!catCollapsed.has(category)}
                        className="flex min-h-8 w-full items-center gap-2 rounded-lg px-1 text-left hover:bg-hover/50"
                      >
                        <span className="text-l4">
                          <FoldMark open={!catCollapsed.has(category)} />
                        </span>
                        <span className="text-base font-semibold text-l1">{category}</span>
                        <span className="text-xs tabular-nums text-l4">
                          {categorySkills.length} 个
                        </span>
                        {groupSource && (
                          <span
                            className="rounded-sm bg-inset px-1.5 py-0.5 font-mono text-micro text-l4"
                            title={`来源：${groupSource}`}
                          >
                            {groupSource}
                          </span>
                        )}
                        {category === "未分类" && (
                          <span className="ml-auto text-micro text-l4">
                            行内 ⋯ →「设置分类」即可归档
                          </span>
                        )}
                      </button>
                      {!catCollapsed.has(category) && (
                        <div className="pt-1.5">
                        {(category === "Mesa 内置"
                          ? groupByUsage(categorySkills)
                          : [{ label: null, skills: categorySkills }]
                        ).map((sub) => (
                        <div key={sub.label ?? ""} className={sub.label ? "mt-3.5 first:mt-0" : undefined}>
                        {sub.label && (
                          <div className="px-1 pb-1.5 text-micro font-medium tracking-wide text-l3">
                            {sub.label}
                          </div>
                        )}
                        <ul className="ccode-well divide-y divide-hairline overflow-hidden rounded-xl border border-hairline">
                          {sub.skills.map((skill) => {
                            const stale = (skill.staleCopies ?? []).length > 0;
                            const update = updates[skill.id];
                            const selected = preview?.skill.id === skill.id;
                            return (
                              <li
                                key={skill.id}
                                onClick={() => void onView(skill)}
                                className={`group relative grid min-h-12 cursor-pointer grid-cols-[16px_minmax(0,1fr)_auto_7rem] items-center gap-x-3 py-2.5 pl-3.5 pr-2.5 transition-colors ${
                                  selected
                                    ? "bg-chat-bubble"
                                    : "hover:bg-hover/65"
                                }`}
                              >
                                {selected && (
                                  <span
                                    aria-hidden="true"
                                    className="absolute inset-y-2 left-0 w-0.5 rounded-full bg-l2"
                                  />
                                )}
                                {(() => {
                                  const Icon = USAGE_ICONS[usageGroupOf(skill.name)] ?? Puzzle;
                                  return (
                                    <Icon
                                      size={15}
                                      strokeWidth={1.7}
                                      className={selected ? "text-l1" : "text-l3"}
                                      aria-hidden="true"
                                    />
                                  );
                                })()}
                                <div className="min-w-0">
                                  <div className="flex min-w-0 items-center gap-1.5">
                                    <span className="min-w-0 truncate text-sm font-medium text-l1">
                                      {skill.name}
                                    </span>
                                    {skill.mentionsMcp && (
                                      <TipBadge
                                        text="这份技能正文里提到了配合使用的 MCP 工具"
                                        className="shrink-0 rounded-md bg-inset px-1.5 py-0.5 font-mono text-micro text-l3"
                                      >
                                        MCP
                                      </TipBadge>
                                    )}
                                    {(skill.tags ?? []).slice(0, 4).map((tag) => (
                                      <span
                                        key={tag}
                                        className="h-5 max-w-24 shrink-0 truncate rounded-full bg-inset px-2 text-micro leading-5 text-l3"
                                      >
                                        {tag}
                                      </span>
                                    ))}
                                    {!stale && update?.updateAvailable && (
                                      <TipBadge
                                        className="size-1.5 shrink-0 rounded-full bg-warn-text"
                                        text={update.message}
                                      />
                                    )}
                                    {stale && (
                                      <button
                                        type="button"
                                        onClick={(event) => {
                                          event.stopPropagation();
                                          void onResync(skill);
                                        }}
                                        title={`把库里的最新版重新拷到：${(skill.staleCopies ?? []).join("、")}`}
                                        className="shrink-0 rounded-full bg-warn px-2 py-0.5 text-micro font-medium text-warn-text hover:brightness-105"
                                      >
                                        同步副本
                                      </button>
                                    )}
                                    {skill.optimizeReview?.changed && (
                                      <button
                                        type="button"
                                        onClick={(event) => {
                                          event.stopPropagation();
                                          void openOptimizeReview(skill);
                                        }}
                                        title="终端里的 Agent 改过这个技能：看改前改后，保留或撤回"
                                        className="shrink-0 rounded-full border border-field bg-inset px-2 py-0.5 text-micro font-medium text-l1 transition-colors hover:bg-hover"
                                      >
                                        看优化改动
                                      </button>
                                    )}
                                  </div>
                                  {(() => {
                                    const desc = displayDescription(
                                      skill.description,
                                    );
                                    return desc ? (
                                      <div className="mt-0.5 truncate text-xs text-l3" title={desc}>
                                        {desc}
                                      </div>
                                    ) : null;
                                  })()}
                                  {catEdit?.id === skill.id && (
                                    <input
                                      autoFocus
                                      onClick={(event) => event.stopPropagation()}
                                      value={catEdit.value}
                                      onChange={(event) =>
                                        setCatEdit({
                                          id: skill.id,
                                          value: event.target.value,
                                        })
                                      }
                                      onKeyDown={(event) => {
                                        if (event.key === "Enter")
                                          void submitCategory(
                                            skill.id,
                                            catEdit.value,
                                          );
                                        if (event.key === "Escape")
                                          setCatEdit(null);
                                      }}
                                      onBlur={() =>
                                        void submitCategory(
                                          skill.id,
                                          catEdit.value,
                                        )
                                      }
                                      placeholder="分类名（留空=未分类）"
                                      className="mt-1 w-full rounded-sm border border-field bg-canvas px-1.5 py-0.5 text-xs text-l2 outline-none"
                                    />
                                  )}
                                  {tagEdit?.id === skill.id && (
                                    <input
                                      autoFocus
                                      onClick={(event) => event.stopPropagation()}
                                      value={tagEdit.value}
                                      onChange={(event) =>
                                        setTagEdit({
                                          id: skill.id,
                                          value: event.target.value,
                                        })
                                      }
                                      onKeyDown={(event) => {
                                        if (event.key === "Enter")
                                          void submitTags(
                                            skill.id,
                                            tagEdit.value,
                                          );
                                        if (event.key === "Escape")
                                          setTagEdit(null);
                                      }}
                                      onBlur={() =>
                                        void submitTags(skill.id, tagEdit.value)
                                      }
                                      placeholder="标签（逗号/空格分隔，最多 4 个，留空=清除）"
                                      className="mt-1 w-full rounded-sm border border-field bg-canvas px-1.5 py-0.5 text-xs text-l2 outline-none"
                                    />
                                  )}
                                </div>
                                <AppliedCell
                                  skill={skill}
                                  installedIds={installedAgentIds}
                                  onOpen={() => void onView(skill)}
                                />
                                {/* 行内高频操作（2026-08-24 起与 MCP 页同口径）：裸图标钮 hover 淡入，
                                    不套胶囊容器——实体栏压在列表行上层级脱节；tooltip 挂按钮上方（RowAction）。
                                    每行是独立 grid：数量列与操作列定宽（操作列容得下四个钮），
                                    多出「应用到全部」的行不把「N 个 Agent」挤歪 */}
                                <div className="flex items-center justify-end">
                                  <div className={`flex items-center ${hoverRevealClass} focus-within:opacity-100`}>
                                    {(() => {
                                      // 与抽屉「一键应用」同一函数：只分发给本机装了的
                                      const missing = skillMissingAgentNames(skill, installedAgentIds);
                                      if (missing.length === 0) return null;
                                      return (
                                        <RowAction
                                          icon={<CheckCheck size={14} strokeWidth={1.8} aria-hidden="true" />}
                                          tip={`应用到全部：${missing.join("、")}`}
                                          label={`把 ${skill.name} 应用到全部已装 Agent`}
                                          onClick={(e) => {
                                            e.stopPropagation();
                                            void applyAllAgents(skill);
                                          }}
                                        />
                                      );
                                    })()}
                                    <RowAction
                                      icon={<Pencil size={14} strokeWidth={1.8} aria-hidden="true" />}
                                      tip="编辑内容"
                                      label={`编辑 ${skill.name}`}
                                      onClick={(e) => {
                                        e.stopPropagation();
                                        void onEdit(skill);
                                      }}
                                    />
                                    <RowAction
                                      icon={<WandSparkles size={14} strokeWidth={1.8} aria-hidden="true" />}
                                      tip="优化：开终端让 Agent 按你的意见改写"
                                      label={`优化 ${skill.name}`}
                                      onClick={(e) => {
                                        e.stopPropagation();
                                        setOptimize(skill);
                                      }}
                                    />
                                    <RowAction
                                      icon={<MoreHorizontal size={14} strokeWidth={1.8} aria-hidden="true" />}
                                      tip="更多操作"
                                      label={`${skill.name} 更多操作`}
                                      onClick={(e) => {
                                        e.stopPropagation();
                                        const rect =
                                          e.currentTarget.getBoundingClientRect();
                                        setRowMenu({
                                          x: rect.right,
                                          y: rect.bottom + 4,
                                          skill,
                                        });
                                      }}
                                    />
                                  </div>
                                </div>
                              </li>
                            );
                          })}
                        </ul>
                        </div>
                        ))}
                        </div>
                      )}
                    </section>
                  );
                })}
              </div>
            </div>
          )}
        </PageFrame>
      </div>

      {/* SKILL.md 预览抽屉面板 */}
      {preview && (
        <aside
          aria-label={`${preview.skill.name} 预览`}
          className="ccode-skill-preview flex w-[clamp(370px,35vw,470px)] max-w-full shrink-0 flex-col border-l border-hairline bg-canvas text-sm"
        >
          <div className="ccode-drawer-head shrink-0 px-4 pb-3 pt-3.5">
            <div className="flex items-start justify-between gap-2">
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-2">
                  <h2 className="truncate text-base font-semibold text-l1">
                    {preview.skill.name}
                  </h2>
                  <span className="shrink-0 rounded-md bg-inset px-1.5 py-0.5 text-micro text-l3">
                    {SOURCE_LABEL[preview.skill.source] ?? preview.skill.source}
                  </span>
                </div>
                {preview.skill.category && (
                  <div className="mt-0.5 truncate text-xs text-l4">
                    {preview.skill.category}
                  </div>
                )}
              </div>
              <button
                type="button"
                onClick={() => setPreview(null)}
                title="关闭预览"
                aria-label="关闭预览"
                className="flex size-7 shrink-0 items-center justify-center rounded-md text-l3 hover:bg-hover hover:text-l1"
              >
                <X size={15} strokeWidth={1.8} aria-hidden="true" />
              </button>
            </div>
            <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
              {(preview.skill.staleCopies ?? []).length > 0 && (
                <button
                  type="button"
                  onClick={() => void onResync(preview.skill)}
                  className={compactPrimaryActionClass}
                  title={`分发给 Agent 的复制件过期：${(preview.skill.staleCopies ?? []).join("、")}`}
                >
                  <RefreshCw size={12} strokeWidth={2} className="mr-1" aria-hidden="true" />
                  同步副本
                </button>
              )}
              {updates[preview.skill.id]?.updateAvailable && (
                <button
                  type="button"
                  onClick={() => void onApplyUpdate(preview.skill)}
                  disabled={applyingUpdate === preview.skill.id}
                  className={compactPrimaryActionClass}
                  title={updates[preview.skill.id].message}
                >
                  {applyingUpdate === preview.skill.id ? "正在更新…" : "应用更新"}
                </button>
              )}
              <button
                type="button"
                onClick={() => void onEdit(preview.skill)}
                className={`${rowActionClass} gap-1`}
              >
                <Pencil size={12} strokeWidth={1.8} aria-hidden="true" />
                编辑
              </button>
              <button
                type="button"
                onClick={() => setOptimize(preview.skill)}
                className={`${rowActionClass} gap-1`}
                title="开终端让 Agent 按你的意见改写"
              >
                <WandSparkles size={12} strokeWidth={1.8} aria-hidden="true" />
                优化
              </button>
              <button
                type="button"
                onClick={() => setBindSkill(preview.skill)}
                className={`${rowActionClass} gap-1`}
                title="选项目与步骤，把这项技能挂进研究流程"
              >
                <Plus size={12} strokeWidth={2} aria-hidden="true" />
                挂载到步骤
              </button>
            </div>
          </div>

          <div className="min-h-0 flex-1 space-y-3 overflow-y-auto px-4 py-3.5">
            {/* 卡片 ①：简介、来源与流程引用 */}
            <div className="ccode-well space-y-2.5 rounded-xl border border-hairline p-3.5">
              <div className="text-sm leading-relaxed text-l2">
                {displayDescription(preview.skill.description) ?? (
                  <span className="text-l4">暂无描述</span>
                )}
              </div>

              {(Boolean(preview.skill.derivedFrom?.length) || Boolean(preview.skill.repo)) && (
                <div className="flex flex-wrap items-center gap-x-2 gap-y-1 border-t border-hairline pt-2 text-xs text-l3">
                  {preview.skill.derivedFrom?.length ? (
                    <span>
                      从{" "}
                      {preview.skill.derivedFrom
                        .filter((d) => skills.some((s) => s.name === d.name))
                        .map((d) => d.name)
                        .join("、")}{" "}
                      合成
                    </span>
                  ) : null}
                  {preview.skill.repo &&
                    (() => {
                      const url = skillRepoUrl(preview.skill);
                      return url ? (
                        <button
                          type="button"
                          onClick={() => void openUrl(url)}
                          className="font-mono text-xs text-l2 underline decoration-field underline-offset-2 hover:text-l1"
                          title={`在浏览器打开 ${url}`}
                        >
                          {preview.skill.repo}
                          {preview.skill.repoSubdir ? `/${preview.skill.repoSubdir}` : ""}
                        </button>
                      ) : (
                        <span className="font-mono text-xs text-l2" title={preview.skill.repo}>
                          {preview.skill.repo}
                          {preview.skill.repoSubdir ? `/${preview.skill.repoSubdir}` : ""}
                        </span>
                      );
                    })()}
                </div>
              )}

              <div className="border-t border-hairline pt-2">
                <div className="mb-1 flex items-center justify-between">
                  <span className="text-micro font-medium text-l4">流程步骤引用</span>
                </div>
                {skillUsage === null ? (
                  <span className="text-xs text-l4">查询中…</span>
                ) : skillUsage.length === 0 ? (
                  <span className="text-xs text-l4" title="删除它不会影响现有研究流程">
                    当前没有流程步骤在用
                  </span>
                ) : (
                  <ul className="flex flex-wrap gap-1.5">
                    {skillUsage.map((u) => (
                      <li key={`${u.projectPath}/${u.step}`}>
                        <button
                          type="button"
                          onClick={() => {
                            void navigateToProjectDestination({
                              projectRoot: u.projectPath,
                              focus: "step",
                              stepName: u.step,
                            });
                          }}
                          title={`在主对话查看 ${u.projectName} · ${u.step}`}
                          className="inline-flex max-w-full items-center gap-1 rounded-md border border-hairline bg-inset/70 px-2 py-1 text-left text-micro hover:bg-hover"
                        >
                          <span className="shrink-0 text-l3">{u.projectName}</span>
                          <span className="text-l4">·</span>
                          <span className="truncate font-medium text-l1">{u.step}</span>
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            </div>

            {/* 卡片 ②：应用到各 Agent 矩阵 */}
            <div className="ccode-well rounded-xl border border-hairline p-3.5">
              <div className="mb-2.5 flex items-center gap-2">
                <span className="text-xs font-semibold text-l2">
                  应用到 Agent
                </span>
                <span
                  className="text-micro tabular-nums text-l4"
                  title="已应用 / 全部 CLI"
                >
                  {Object.values(preview.skill.apps).filter(Boolean).length} / {AGENTS.length}
                </span>
                {(() => {
                  const allKey = `${preview.skill.id}:__all__`;
                  const installedIds = new Set(
                    agents.filter((a) => a.binaryPath).map((a) => a.id),
                  );
                  const remaining = Object.keys(preview.skill.apps).filter(
                    (a) =>
                      !preview.skill.apps[a] &&
                      (agents.length === 0 || installedIds.has(a)),
                  ).length;
                  if (remaining === 0) return null;
                  return (
                    <button
                      type="button"
                      onClick={() => void applyAllAgents(preview.skill)}
                      disabled={applying[allKey]}
                      title={`分发到剩余 ${remaining} 个已安装的 Agent`}
                      className={`${compactPrimaryActionClass} ml-auto`}
                    >
                      {applying[allKey] ? "应用中…" : "一键应用"}
                    </button>
                  );
                })()}
              </div>
              <div className="divide-y divide-hairline">
                {AGENTS.map((agent) => {
                  const enabled = !!preview.skill.apps[agent.id];
                  const key = `${preview.skill.id}:${agent.id}`;
                  const notInstalled =
                    agents.length > 0 &&
                    !agents.some((a) => a.id === agent.id && a.binaryPath);
                  const mode = enabled
                    ? (preview.skill.appModes ?? {})[agent.id]
                    : undefined;
                  const busy = Boolean(applying[key] || applying[`${preview.skill.id}:__all__`]);
                  return (
                    <div
                      key={agent.id}
                      className="flex min-h-9 items-center gap-2 py-1.5 text-xs"
                      title={
                        enabled
                          ? `${mode === "copy" ? "复制副本（支持同步检测）" : "快捷链接"}；关闭后不再分发给 ${agent.label}${notInstalled ? "（本机未安装）" : ""}`
                          : notInstalled
                            ? `本机未安装 ${agent.label}，可提前开启分发`
                            : `开启后 ${agent.label} 可直接使用这项技能`
                      }
                    >
                      <AgentIcon
                        agent={agent.id}
                        label={agent.label}
                        size={14}
                        className={enabled ? "" : "opacity-55"}
                      />
                      <span className={`min-w-0 flex-1 truncate ${enabled ? "font-medium text-l1" : notInstalled ? "text-l4" : "text-l2"}`}>
                        {agent.label}
                      </span>
                      {notInstalled && (
                        <span className="shrink-0 text-micro text-l4">未装</span>
                      )}
                      <Toggle
                        checked={enabled}
                        disabled={busy}
                        label={`${preview.skill.name} · ${agent.label}`}
                        onChange={() => void toggleApp(preview.skill, agent.id)}
                      />
                    </div>
                  );
                })}
              </div>
            </div>

            <SkillTargetDistributionCard
              skillId={preview.skill.id}
              refreshToken={`${preview.skill.contentDigest ?? ""}:${JSON.stringify(preview.skill.apps)}:${(preview.skill.staleCopies ?? []).join(",")}`}
              onAfterMutate={(headline) => {
                setNotice(headline);
                void refresh();
              }}
            />

            {/* 卡片 ③：SKILL.md 正文 */}
            <div className="ccode-well rounded-xl border border-hairline p-3.5">
              <div className="mb-3 flex items-center gap-2 border-b border-hairline pb-2.5">
                <span className="font-mono text-xs font-semibold text-l2">SKILL.md</span>
                <SegTabs<"render" | "source">
                  variant="boxed"
                  size="sm"
                  value={skillSourceView ? "source" : "render"}
                  onChange={(v) => setSkillSourceView(v === "source")}
                  items={[
                    { id: "render", label: "排版" },
                    { id: "source", label: "源码" },
                  ]}
                />
                <button
                  type="button"
                  disabled={translating}
                  onClick={() => void toggleTranslation()}
                  className="ml-auto inline-flex h-7 items-center gap-1 rounded-md border border-hairline bg-inset/60 px-2 text-micro text-l2 hover:bg-hover hover:text-l1 disabled:opacity-50"
                >
                  {!translating && !translation && (
                    <WandSparkles size={11} strokeWidth={1.8} aria-hidden="true" />
                  )}
                  <span>
                    {translating
                      ? "翻译中…"
                      : translation
                        ? showOriginal
                          ? "显示译文"
                          : "显示原文"
                        : "翻译为中文"}
                  </span>
                </button>
              </div>
              {skillSourceView ? (
                <pre className="whitespace-pre-wrap break-all font-mono text-xs leading-6 text-l2">
                  {shownSkillText}
                </pre>
              ) : (
                <>
                  {skillDoc.fields.length > 0 && (
                    <dl className="mb-3 grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 rounded-lg border border-hairline bg-inset/55 px-3 py-2 text-xs">
                      {skillDoc.fields.map((f) => (
                        <div key={f.key} className="contents">
                          <dt className="font-mono text-l4">{f.key}</dt>
                          <dd className="min-w-0 break-words text-l2">{f.value || "—"}</dd>
                        </div>
                      ))}
                    </dl>
                  )}
                  <div
                    className="md-body"
                    dangerouslySetInnerHTML={{ __html: skillDoc.html }}
                  />
                </>
              )}
            </div>
          </div>
        </aside>
      )}

      {editor && (
        <SkillEditorModal
          mode={editor.mode}
          skill={editor.mode === "edit" ? editor.skill : undefined}
          initialBody={editor.mode === "edit" ? editor.body : undefined}
          onClose={() => setEditor(null)}
          onDone={(msg, editedId) => {
            setNotice(msg);
            // 正在预览的技能被编辑后，面板内容同步刷新
            if (editedId && preview?.skill.id === editedId) {
              void onView(preview.skill);
            }
            void refresh();
          }}
        />
      )}
      {optimize && (
        <OptimizeModal
          skill={optimize}
          skillLib={skills}
          onClose={() => setOptimize(null)}
          onConfirm={(opinion) => confirmOptimize(optimize, opinion)}
          onCreated={async (created) => {
            // 落库即终点：刷新 + 失效行为键映射（新技能的 provides 立即可点亮流程入口）；
            // 挂步骤/分发只指路不代做——打开既有反向挂载弹层
            await refresh();
            invalidateSkillProvides();
            setNotice(`已创建「${created.name}」；挂载到步骤走 ⋯ 菜单，分发用右侧开关`);
            try {
              const content = await invoke<string>("read_skill_md", { id: created.id });
              setPreview({ skill: created, content });
            } catch {
              /* 预览失败不影响落库结果 */
            }
          }}
        />
      )}
      {adapt && (
        <AdaptModal
          skill={adapt}
          initialContent={skillAdaptJobs[adapt.id]?.content ?? null}
          initialError={skillAdaptJobs[adapt.id]?.error ?? null}
          unchanged={skillAdaptJobs[adapt.id]?.unchanged === true}
          onClose={() => setAdapt(null)}
          onRetry={() => {
            setAdapt(null);
            startSkillAdapt({ id: adapt.id, name: adapt.name }, true);
            toast(`正在重新生成「${adapt.name}」的适配稿`);
          }}
          onSaved={async () => {
            clearSkillAdapt(adapt.id);
            setNotice(`技能「${adapt.name}」已按流水线口径适配（原文件已备份）`);
            await refresh();
          }}
        />
      )}
      {bindSkill && (
        <BindToStepModal
          skill={bindSkill}
          onClose={() => setBindSkill(null)}
          onBound={(msg) => setNotice(msg)}
        />
      )}
      {deleteTarget && (
        <DeleteSkillModal
          skill={deleteTarget}
          derivedChildren={skills
            .filter((s) => s.derivedFrom?.some((d) => d.name === deleteTarget.name))
            .map((s) => s.name)}
          onClose={() => setDeleteTarget(null)}
          onConfirm={() => confirmDelete(deleteTarget)}
        />
      )}
      {modal?.kind === "import" && (
        <ImportModal
          initialGithub={modal.github}
          onClose={() => setModal(null)}
          onDone={(msg) => {
            setNotice(msg);
            void refresh();
          }}
        />
      )}
      {modal?.kind === "discover" && (
        <DiscoverModal
          items={discovered}
          onClose={() => setModal(null)}
          onDone={(msg) => {
            setNotice(msg);
            void refresh();
          }}
        />
      )}
      {topMenu && (
        <ContextMenu
          x={topMenu.x}
          y={topMenu.y}
          alignRight
          onClose={() => setTopMenu(null)}
          items={[
            {
              icon: Import,
              label: "导入技能",
              onSelect: () => setModal({ kind: "import" }),
            },
            ...(skills.length
              ? [
                  {
                    icon: FileDown,
                    label: "导出全部 ZIP",
                    onSelect: () =>
                      void onExport(
                        skills.map((skill) => skill.id),
                        "ccode-skills.zip",
                      ),
                  },
                ]
              : []),
            { separator: true },
            {
              icon: FolderSearch,
              label: "从其他 Agent 导入技能",
              onSelect: () => void onDiscover(),
            },
            {
              icon: RefreshCw,
              label: checkingUpdates
                ? "正在检查 GitHub 更新…"
                : "检查 GitHub 更新",
              onSelect: () => {
                if (!checkingUpdates) void onCheckUpdates();
              },
            },
            {
              icon: Layers,
              label: "无分类 GitHub 技能按仓库归组",
              onSelect: () => void onBackfillCategories(),
            },
          ]}
        />
      )}
      {rowMenu && (
        <ContextMenu
          x={rowMenu.x}
          y={rowMenu.y}
          alignRight
          onClose={() => setRowMenu(null)}
          items={[
            {
              icon: Eye,
              label: "查看详情",
              onSelect: () => void onView(rowMenu.skill),
            },
            {
              icon: Pencil,
              label: "编辑内容",
              onSelect: () => void onEdit(rowMenu.skill),
            },
            { separator: true },
            {
              icon: WandSparkles,
              label: "优化",
              hint: "AI",
              onSelect: () => setOptimize(rowMenu.skill),
            },
            {
              icon: Workflow,
              label: "适配到流水线",
              hint: "AI",
              onSelect: () => openAdapt(rowMenu.skill),
            },
            {
              icon: Link,
              label: "挂载到步骤",
              onSelect: () => setBindSkill(rowMenu.skill),
            },
            { separator: true },
            {
              icon: Folder,
              label: "设置分类",
              onSelect: () =>
                setCatEdit({
                  id: rowMenu.skill.id,
                  value: rowMenu.skill.category ?? "",
                }),
            },
            {
              icon: Tag,
              label: "设置标签",
              onSelect: () =>
                setTagEdit({
                  id: rowMenu.skill.id,
                  value: (rowMenu.skill.tags ?? []).join("，"),
                }),
            },
            { separator: true },
            ...((rowMenu.skill.staleCopies ?? []).length > 0
              ? [
                  {
                    icon: RefreshCw,
                    label: "重新分发副本",
                    onSelect: () => void onResync(rowMenu.skill),
                  },
                ]
              : []),
            {
              icon: FileDown,
              label: "导出 ZIP",
              onSelect: () =>
                void onExport([rowMenu.skill.id], `${rowMenu.skill.name}.zip`),
            },
            ...(updates[rowMenu.skill.id]?.updateAvailable
              ? [
                  {
                    icon: Download,
                    label: "一键应用 GitHub 更新",
                    onSelect: () => void onApplyUpdate(rowMenu.skill),
                  },
                ]
              : []),
            ...(rowMenu.skill.repo
              ? [
                  {
                    icon: Import,
                    label: updates[rowMenu.skill.id]?.updateAvailable
                      ? "导入 GitHub 更新"
                      : "重新从 GitHub 导入",
                    onSelect: () =>
                      setModal({
                        kind: "import",
                        github: {
                          repo: rowMenu.skill.repo!,
                          branch: rowMenu.skill.repoRef ?? "",
                          subdir: rowMenu.skill.repoSubdir ?? "",
                        },
                      }),
                  },
                ]
              : []),
            {
              icon: Trash2,
              label: "删除",
              danger: true,
              onSelect: () => setDeleteTarget(rowMenu.skill),
            },
          ]}
        />
      )}
    </div>
  );
}
