import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { FileUp, ShieldAlert, Sparkles, UserPlus } from "lucide-react";
import {
  expertRoleLabel,
  formatStrippedNotice,
  MAX_PROJECT_EXPERTS,
  type ExpertDto,
  type ExpertImportPreviewDto,
} from "../experts";
import { toast } from "../toast";
import { Modal } from "./Modal";
import {
  compactPrimaryActionClass,
  fieldClass,
  ghostActionClass,
  secondaryActionClass,
} from "./PageFrame";

type TabMode = "builtin" | "import" | "custom";

/**
 * §17.7「＋ 请一位专家」弹框（三种办法）：
 * ① 从内置挑选（4 位只读顾问 + 4 位流程外专家）；
 * ② 导入现成角色文件（`.claude/agents/*.md` / `.codex/agents/*.toml`，自动剥除 model/tools/sandbox 并明示）；
 * ③ 自定义 / 按助手起草填入保存进 `.ccode/experts/<id>.md`。
 * 编程、办公项目（没有科研步骤）只请只读的：能动手的专家只在项目群里接活，那里的活走开工单 / 派活单
 * （docs/design-team-project-shell.md §3 ⑥）——内置里不列能动手的，导入的按只读请进来，自定义不给「能动手」。
 */
export default function AddExpertModal({
  open,
  projectRoot,
  existingIds,
  allowSpecialist = true,
  onClose,
  onSaved,
}: {
  open: boolean;
  projectRoot: string;
  existingIds: string[];
  /** false：只请只读专家（编程、办公项目） */
  allowSpecialist?: boolean;
  onClose: () => void;
  onSaved: (expert: ExpertDto) => void;
}) {
  const [tab, setTab] = useState<TabMode>("builtin");
  const [catalog, setCatalog] = useState<ExpertDto[]>([]);
  const [busy, setBusy] = useState(false);

  // 导入预览状态
  const [importPath, setImportPath] = useState("");
  const [importPreview, setImportPreview] = useState<ExpertImportPreviewDto | null>(null);

  // 自定义表单状态
  const [id, setId] = useState("");
  const [name, setName] = useState("");
  const [role, setRole] = useState<"advisor" | "specialist">("advisor");
  const [summary, setSummary] = useState("");
  const [boundary, setBoundary] = useState("只读提供意见，绝不修改项目文件");
  const [instructions, setInstructions] = useState("");

  useEffect(() => {
    if (!open) return;
    invoke<ExpertDto[]>("experts_builtin_catalog")
      .then(setCatalog)
      .catch(() => setCatalog([]));
  }, [open]);

  const atCap = existingIds.length >= MAX_PROJECT_EXPERTS;
  const shownCatalog = allowSpecialist ? catalog : catalog.filter((item) => item.role !== "specialist");
  const importDraft = importPreview ? fitRole(importPreview.draft, allowSpecialist) : null;

  async function saveDraft(draft: ExpertDto) {
    if (busy) return;
    setBusy(true);
    try {
      const saved = await invoke<ExpertDto>("experts_save", {
        projectRoot,
        draft: fitRole(draft, allowSpecialist),
      });
      toast(`已请「${saved.name}」进入本项目（${saved.relPath ?? ".ccode/experts/"}）`, "success");
      onSaved(saved);
      onClose();
    } catch (reason) {
      toast(`保存专家失败：${String(reason)}`, "error");
    } finally {
      setBusy(false);
    }
  }

  async function handlePickImportFile() {
    try {
      const picked = await openDialog({
        multiple: false,
        filters: [{ name: "角色文件", extensions: ["md", "toml", "txt"] }],
      });
      if (typeof picked === "string" && picked.trim()) {
        setImportPath(picked);
        await runImportPreview(picked);
      }
    } catch (reason) {
      toast(`选择文件失败：${String(reason)}`, "error");
    }
  }

  async function runImportPreview(pathOverride?: string) {
    const p = (pathOverride ?? importPath).trim();
    if (!p || busy) return;
    setBusy(true);
    try {
      const prev = await invoke<ExpertImportPreviewDto>("experts_import_file", { filePath: p });
      setImportPreview(prev);
    } catch (reason) {
      toast(`解析角色文件失败：${String(reason)}`, "error");
      setImportPreview(null);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal open={open} title="添加专家" onClose={onClose} size="lg">
      <div className="space-y-3 text-xs">
        <p className="text-micro text-l3">
          每个项目最多添加 {MAX_PROJECT_EXPERTS} 位专家（当前已有 {existingIds.length}/
          {MAX_PROJECT_EXPERTS} 位）。文件存放在 <code className="font-mono">.ccode/experts/</code>
          ，不写模型与密钥，用哪家连接在成员页绑定。
        </p>
        {!allowSpecialist && (
          <p className="text-micro text-l3">
            这个项目的专家都是只读的：只给意见，不改任何文件；要动手的活在项目对话里起草开工单或派活单。
          </p>
        )}

        <div className="flex items-center gap-1.5 border-b border-hairline pb-2" role="tablist">
          {(
            [
              ["builtin", "从内置挑选", Sparkles],
              ["import", "导入现成角色", FileUp],
              ["custom", "自定义填写", UserPlus],
            ] as const
          ).map(([key, label, Icon]) => (
            <button
              key={key}
              type="button"
              role="tab"
              aria-selected={tab === key}
              onClick={() => setTab(key)}
              className={`inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs font-medium transition-colors ${
                tab === key
                  ? "bg-inset text-l1"
                  : "text-l3 hover:bg-hover hover:text-l1"
              }`}
            >
              <Icon size={13} strokeWidth={1.8} aria-hidden="true" />
              <span>{label}</span>
            </button>
          ))}
        </div>

        {tab === "builtin" && (
          <ul className="grid max-h-[52vh] grid-cols-1 gap-2 overflow-auto pr-1 sm:grid-cols-2">
            {shownCatalog.map((item) => {
              const already = existingIds.includes(item.id);
              return (
                <li
                  key={item.id}
                  className="flex flex-col justify-between rounded-xl border border-hairline p-3"
                >
                  <div>
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-medium text-l1">{item.name}</span>
                      <span className="rounded-full bg-inset px-2 py-0.5 text-micro text-l3">
                        {expertRoleLabel(item.role)}
                      </span>
                    </div>
                    <p className="mt-1 text-micro leading-4 text-l2">{item.summary}</p>
                    <p className="mt-1 text-micro text-l4">边界：{item.boundary}</p>
                  </div>
                  <div className="mt-2.5 flex justify-end">
                    <button
                      type="button"
                      disabled={busy || already || atCap}
                      onClick={() => void saveDraft(item)}
                      className={`${compactPrimaryActionClass} disabled:opacity-50`}
                    >
                      {already ? "已在项目中" : atCap ? "已达 6 位上限" : "添加"}
                    </button>
                  </div>
                </li>
              );
            })}
          </ul>
        )}

        {tab === "import" && (
          <div className="space-y-3">
            <p className="text-micro text-l3">
              支持导入 <code className="font-mono">.claude/agents/*.md</code>、
              <code className="font-mono">.codex/agents/*.toml</code> 或自定义 Markdown
              角色文件；模型、工具、沙箱与密钥字段会被自动剥除。
            </p>
            <div className="flex items-center gap-2">
              <input
                type="text"
                aria-label="角色文件路径"
                value={importPath}
                onChange={(e) => setImportPath(e.target.value)}
                placeholder="输入路径或点右侧选择文件…"
                className={`${fieldClass} flex-1`}
              />
              <button
                type="button"
                disabled={busy}
                onClick={() => void handlePickImportFile()}
                className={secondaryActionClass}
              >
                选文件…
              </button>
              <button
                type="button"
                disabled={busy || !importPath.trim()}
                onClick={() => void runImportPreview()}
                className={ghostActionClass}
              >
                预览解析
              </button>
            </div>

            {importPreview && importDraft && (
              <div className="space-y-2 rounded-xl border border-hairline p-3">
                <div className="flex items-center justify-between gap-2">
                  <span className="font-medium text-l1">
                    {importDraft.name}（{importDraft.id}）
                  </span>
                  <span className="rounded-full bg-inset px-2 py-0.5 text-micro text-l3">
                    {expertRoleLabel(importDraft.role)}
                  </span>
                </div>
                <p className="text-micro text-l2">{importDraft.summary}</p>
                {importDraft.role !== importPreview.draft.role && (
                  <p className="text-micro text-l3">原文件是能动手的角色，这个项目里按只读请进来。</p>
                )}
                {formatStrippedNotice(importPreview.strippedFields) && (
                  <p className="flex items-start gap-1.5 rounded-lg border border-warn-text/30 px-2.5 py-1.5 text-micro text-warn-text">
                    <ShieldAlert size={13} strokeWidth={1.8} className="mt-0.5 shrink-0" aria-hidden="true" />
                    <span>{formatStrippedNotice(importPreview.strippedFields)}</span>
                  </p>
                )}
                <div className="flex justify-end">
                  <button
                    type="button"
                    disabled={busy || atCap}
                    onClick={() => void saveDraft(importDraft)}
                    className={`${compactPrimaryActionClass} disabled:opacity-50`}
                  >
                    确认添加
                  </button>
                </div>
              </div>
            )}
          </div>
        )}

        {tab === "custom" && (
          <form
            className="space-y-2.5"
            onSubmit={(e) => {
              e.preventDefault();
              void saveDraft({
                id: id.trim() || `expert-${Date.now().toString(36)}`,
                name: name.trim(),
                role: allowSpecialist ? role : "advisor",
                permission: allowSpecialist && role === "specialist" ? "work" : "discuss",
                summary: summary.trim(),
                boundary: boundary.trim(),
                deliver: "",
                scopeDirs: [],
                instructions: instructions.trim(),
              });
            }}
          >
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              <input
                required
                aria-label="专家名称"
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="岗位名称，如：临床统计顾问"
                className={fieldClass}
              />
              <input
                aria-label="英文标识"
                value={id}
                onChange={(e) => setId(e.target.value)}
                placeholder="标识（英文/数字，如 clinical-stat）"
                className={fieldClass}
              />
            </div>
            {allowSpecialist ? (
            <div className="flex items-center gap-4 text-micro text-l2">
              <label className="inline-flex cursor-pointer items-center gap-1.5">
                <input
                  type="radio"
                  name="expert-role"
                  checked={role === "advisor"}
                  onChange={() => {
                    setRole("advisor");
                    setBoundary("只读提供意见，绝不修改项目文件");
                  }}
                />
                <span>只读（只问事、审阅、进研讨）</span>
              </label>
              <label className="inline-flex cursor-pointer items-center gap-1.5">
                <input
                  type="radio"
                  name="expert-role"
                  checked={role === "specialist"}
                  onChange={() => {
                    setRole("specialist");
                    setBoundary("在隔离副本里单路完成交代的活，验收后才写回项目");
                  }}
                />
                <span>能动手（在隔离副本里做单件活，验收后写回）</span>
              </label>
            </div>
            ) : (
              <p className="text-micro text-l2">只读（只问事、审阅、进研讨）</p>
            )}
            <input
              required
              aria-label="一句话职责"
              value={summary}
              onChange={(e) => setSummary(e.target.value)}
              placeholder="一句话说明他负责什么…"
              className={fieldClass}
            />
            <input
              aria-label="不做什么边界"
              value={boundary}
              onChange={(e) => setBoundary(e.target.value)}
              placeholder="写清不做什么的红线边界…"
              className={fieldClass}
            />
            <textarea
              required
              rows={4}
              aria-label="具体工作规范"
              value={instructions}
              onChange={(e) => setInstructions(e.target.value)}
              placeholder="写明他的审查要点或工作规范（不要写模型名与 API Key）…"
              className={`${fieldClass} !h-auto py-2`}
            />
            <div className="flex justify-end gap-2 pt-1">
              <button type="button" onClick={onClose} className={ghostActionClass}>
                取消
              </button>
              <button
                type="submit"
                disabled={busy || atCap || !name.trim() || !summary.trim() || !instructions.trim()}
                className={`${compactPrimaryActionClass} disabled:opacity-50`}
              >
                {atCap ? "已达 6 位上限" : "添加"}
              </button>
            </div>
          </form>
        )}
      </div>
    </Modal>
  );
}

/** 只请只读专家的项目：能动手的角色按只读请进来（边界改成只读那句，不带隔离副本的交付与目录） */
function fitRole(draft: ExpertDto, allowSpecialist: boolean): ExpertDto {
  if (allowSpecialist || draft.role !== "specialist") return draft;
  return {
    ...draft,
    role: "advisor",
    permission: "discuss",
    boundary: "只读提供意见，绝不修改项目文件",
    deliver: "",
    scopeDirs: [],
  };
}
