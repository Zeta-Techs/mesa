import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { FileUp, ShieldAlert, Sparkles, UserPlus } from "lucide-react";
import {
  buildExpertDraftPrompt,
  composeDomainExpertInstructions,
  EMPTY_DOMAIN_ANCHORS,
  expertRoleLabel,
  formatStrippedNotice,
  MAX_PROJECT_EXPERTS,
  readExpertDraftReply,
  TEMPLATE_BUILTIN_IDS,
  uniqueExpertId,
  type DomainExpertAnchors,
  type ExpertDto,
  type ExpertImportPreviewDto,
} from "../experts";
import { toast } from "../toast";
import { Modal } from "./Modal";
import {
  compactPrimaryActionClass,
  fieldClass,
  ghostActionClass,
  rowActionClass,
  secondaryActionClass,
} from "./PageFrame";

type TabMode = "builtin" | "draft" | "import";

const ADVISOR_BOUNDARY = "只读提供意见，绝不修改项目文件";
const SPECIALIST_BOUNDARY = "在隔离副本里单路完成交代的活，验收后才写回项目";

interface FormState {
  name: string;
  role: "advisor" | "specialist";
  summary: string;
  boundary: string;
  deliver: string;
  instructions: string;
  /** 起草 / 模板给的标识，添加时按它取不撞名的标识 */
  idHint: string;
  scopeDirs: string[];
}

const emptyForm = (): FormState => ({
  name: "",
  role: "advisor",
  summary: "",
  boundary: ADVISOR_BOUNDARY,
  deliver: "",
  instructions: "",
  idHint: "",
  scopeDirs: [],
});

function formOf(e: ExpertDto): FormState {
  return {
    name: e.name,
    role: e.role === "specialist" ? "specialist" : "advisor",
    summary: e.summary,
    boundary: e.boundary,
    deliver: e.deliver,
    instructions: e.instructions,
    idHint: e.id,
    scopeDirs: e.scopeDirs ?? [],
  };
}

/**
 * 「添加专家」弹框（design-expert-roster §17.7 三种加法）：
 * ① 从内置挑选：按项目类型给（科研：统计 / 作图 / 方法学 / 领域模板 + 四位能动手；编程：代码审查、安全审查；办公：文稿把关、数据核对），
 *    只读与能动手分两段；模板先填领域再添加；
 * ② 起草一位：说一句让 AI 先填好表（调一次 AI，项目默认那条连接），或直接自己填；
 * ③ 导入角色文件（`.claude/agents/*.md` / `.codex/agents/*.toml` / 别的项目的专家文件），模型、工具、权限设置不带进来。
 * 添加绝不覆盖已有的同标识专家（撞了自动另取标识）；传 `editing` 时是编辑那一位，只有表单。
 * 编程、办公项目（没有科研步骤）只请只读的：能动手的专家只在项目群里接活（docs/design-team-project-shell.md §3 ⑥）。
 */
export default function AddExpertModal({
  open,
  projectRoot,
  existing,
  workMode = "research",
  allowSpecialist = true,
  editing = null,
  draftProfileId = null,
  layer = "base",
  onClose,
  onSaved,
}: {
  open: boolean;
  projectRoot: string;
  /** 项目里已有的专家（算名额、判重名） */
  existing: readonly ExpertDto[];
  /** 项目类型：决定内置给哪几位 */
  workMode?: string;
  /** false：只请只读专家（编程、办公项目，或研讨里现加） */
  allowSpecialist?: boolean;
  /** 编辑已有的那一位 */
  editing?: ExpertDto | null;
  /** 「AI 起草」用哪条连接（项目默认）；不传走设置里的 AI 功能连接 */
  draftProfileId?: string | null;
  /** 从研讨弹层（overlay）里打开时要压在它上面 */
  layer?: "base" | "overlay";
  onClose: () => void;
  onSaved: (expert: ExpertDto) => void;
}) {
  const [tab, setTab] = useState<TabMode>("builtin");
  const [catalog, setCatalog] = useState<ExpertDto[]>([]);
  const [busy, setBusy] = useState(false);
  const [importPath, setImportPath] = useState("");
  const [preview, setPreview] = useState<ExpertImportPreviewDto | null>(null);
  const [form, setForm] = useState<FormState>(emptyForm);
  const [fromDomainTemplate, setFromDomainTemplate] = useState(false);
  const [domainAnchors, setDomainAnchors] = useState<DomainExpertAnchors>(EMPTY_DOMAIN_ANCHORS);
  const [formNote, setFormNote] = useState<string | null>(null);
  const [request, setRequest] = useState("");
  const [drafting, setDrafting] = useState(false);

  useEffect(() => {
    if (!open) return;
    setTab(editing ? "draft" : "builtin");
    setImportPath("");
    setPreview(null);
    setRequest("");
    setFormNote(null);
    setFromDomainTemplate(false);
    setDomainAnchors(EMPTY_DOMAIN_ANCHORS);
    setForm(editing ? formOf(editing) : emptyForm());
  }, [open, editing]);

  useEffect(() => {
    if (!open || editing) return;
    let stale = false;
    invoke<ExpertDto[]>("experts_builtin_catalog", { workMode })
      .then((list) => !stale && setCatalog(list))
      .catch(() => !stale && setCatalog([]));
    return () => {
      stale = true;
    };
  }, [open, editing, workMode]);

  const existingIds = existing.map((e) => e.id);
  const atCap = !editing && existing.length >= MAX_PROJECT_EXPERTS;
  const shown = allowSpecialist ? catalog : catalog.filter((item) => item.role !== "specialist");
  const groups = [
    {
      key: "advisor",
      title: "只读",
      hint: "给意见、进研讨，不改任何文件",
      items: shown.filter((item) => item.role !== "specialist"),
    },
    {
      key: "specialist",
      title: "能动手",
      hint: "在隔离副本里做流程外的单件活，你验收后才写回；在项目群里对助手说「交给某某做…」派活",
      items: shown.filter((item) => item.role === "specialist"),
    },
  ];
  const importDraft = preview ? fitRole(preview.draft, allowSpecialist) : null;
  const importClash = importDraft ? existing.find((e) => e.id === importDraft.id) : undefined;
  const set = <K extends keyof FormState>(key: K, value: FormState[K]) =>
    setForm((cur) => ({ ...cur, [key]: value }));

  async function save(draft: ExpertDto) {
    if (busy) return;
    setBusy(true);
    try {
      const saved = await invoke<ExpertDto>("experts_save", {
        projectRoot,
        // 编辑保留原来的只读 / 能动手，不按这个项目的口径改写
        draft: editing ? draft : fitRole(draft, allowSpecialist),
        replace: Boolean(editing),
      });
      toast(editing ? `已保存「${saved.name}」` : `已请「${saved.name}」进本项目`, "success");
      onSaved(saved);
      onClose();
    } catch (reason) {
      toast(`${editing ? "保存" : "添加"}专家失败：${String(reason)}`, "error");
    } finally {
      setBusy(false);
    }
  }

  function startFromTemplate(item: ExpertDto) {
    setForm({ ...formOf(item), name: "", summary: item.summary.replace(/（可按课题自改）$/, "") });
    setFromDomainTemplate(item.id === "domain-advisor");
    setDomainAnchors(EMPTY_DOMAIN_ANCHORS);
    setFormNote(`照「${item.name}」填好了，填上领域名和下面三项小同行锚点（选填），审稿会更精准。`);
    setTab("draft");
  }

  function updateAnchor<K extends keyof DomainExpertAnchors>(key: K, value: string) {
    setDomainAnchors((prev) => {
      const next = { ...prev, [key]: value };
      setForm((cur) => ({
        ...cur,
        instructions: composeDomainExpertInstructions(cur.instructions, next),
      }));
      return next;
    });
  }

  async function runDraft() {
    const req = request.trim();
    if (!req || drafting) return;
    setDrafting(true);
    setFormNote(null);
    const prompt = buildExpertDraftPrompt({ request: req, workMode, allowSpecialist });
    try {
      let raw: string;
      try {
        raw = await invoke<string>("ai_prompt", { profileId: draftProfileId, fnKey: "expert-draft", prompt });
      } catch (reason) {
        if (!draftProfileId || !String(reason).includes("不支持无头调用")) throw reason;
        raw = await invoke<string>("ai_prompt", { profileId: null, fnKey: "expert-draft", prompt });
      }
      const d = readExpertDraftReply(raw, allowSpecialist);
      if (!d) {
        setFormNote("AI 没按格式回，没填上。换个说法再试一次，或直接自己填。");
        return;
      }
      setForm({
        name: d.name,
        role: d.role,
        summary: d.summary,
        boundary: d.boundary || (d.role === "specialist" ? SPECIALIST_BOUNDARY : ADVISOR_BOUNDARY),
        deliver: d.deliver,
        instructions: d.instructions,
        idHint: d.id,
        scopeDirs: [],
      });
      setFormNote("AI 起草好了，看一遍、改一改再添加。");
    } catch (reason) {
      setFormNote(`起草失败：${String(reason)}`);
    } finally {
      setDrafting(false);
    }
  }

  async function pickImportFile() {
    try {
      const picked = await openDialog({
        multiple: false,
        filters: [{ name: "角色文件", extensions: ["md", "toml", "txt"] }],
      });
      if (typeof picked !== "string" || !picked.trim() || busy) return;
      setImportPath(picked);
      setBusy(true);
      try {
        setPreview(await invoke<ExpertImportPreviewDto>("experts_import_file", { filePath: picked }));
      } catch (reason) {
        toast(`读不了这个角色文件：${String(reason)}`, "error");
        setPreview(null);
      } finally {
        setBusy(false);
      }
    } catch (reason) {
      toast(`选择文件失败：${String(reason)}`, "error");
    }
  }

  const role = editing && !allowSpecialist ? form.role : allowSpecialist ? form.role : "advisor";
  const formReady = Boolean(form.name.trim() && form.summary.trim() && form.instructions.trim());

  const intro = editing ? undefined : (
    <>
      每个项目最多 {MAX_PROJECT_EXPERTS} 位，已有 {existing.length} 位
      {atCap ? "，已满：先在成员页移除一位再添加。" : "。"}
      {!allowSpecialist && "这个项目的专家都只读：只给意见，不改任何文件。"}
    </>
  );

  return (
    <Modal
      open={open}
      title={editing ? `编辑「${editing.name}」` : "添加专家"}
      description={intro}
      onClose={onClose}
      size="lg"
      layer={layer}
    >
      <div className="space-y-3 text-xs">
        {!editing && (
          <div className="flex items-center gap-1.5 border-b border-hairline pb-2" role="tablist">
            {(
              [
                ["builtin", "从内置挑选", Sparkles],
                ["draft", "起草一位", UserPlus],
                ["import", "导入角色文件", FileUp],
              ] as const
            ).map(([key, label, Icon]) => (
              <button
                key={key}
                type="button"
                role="tab"
                aria-selected={tab === key}
                onClick={() => setTab(key)}
                className={`inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs font-medium transition-colors ${
                  tab === key ? "bg-inset text-l1" : "text-l3 hover:bg-hover hover:text-l1"
                }`}
              >
                <Icon size={13} strokeWidth={1.8} aria-hidden="true" />
                <span>{label}</span>
              </button>
            ))}
          </div>
        )}

        {tab === "builtin" && !editing && (
          <div className="max-h-[52vh] space-y-4 overflow-auto pr-1">
            {groups.map(
              (group) =>
                group.items.length > 0 && (
                  <section key={group.key} aria-label={group.title}>
                    <p className="mb-1.5 text-micro text-l3">
                      <span className="font-medium text-l2">{group.title}</span>
                      <span>：{group.hint}</span>
                    </p>
                    <ul className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                      {group.items.map((item) => {
                        const already = existingIds.includes(item.id);
                        const template = TEMPLATE_BUILTIN_IDS.includes(item.id);
                        return (
                          <li
                            key={item.id}
                            className="flex flex-col justify-between rounded-xl border border-hairline p-3"
                          >
                            <div>
                              <span className="font-medium text-l1">{item.name}</span>
                              <p className="mt-1 text-micro leading-4 text-l2">{item.summary}</p>
                              {item.deliver && (
                                <p className="mt-1 text-micro leading-4 text-l4">交付：{item.deliver}</p>
                              )}
                              <p className="mt-0.5 text-micro leading-4 text-l4">边界：{item.boundary}</p>
                            </div>
                            <div className="mt-2.5 flex justify-end">
                              <button
                                type="button"
                                disabled={busy || atCap || (already && !template)}
                                onClick={() => (template ? startFromTemplate(item) : void save(item))}
                                className={rowActionClass}
                              >
                                {template ? "填好领域…" : already ? "已添加" : "添加"}
                              </button>
                            </div>
                          </li>
                        );
                      })}
                    </ul>
                  </section>
                ),
            )}
          </div>
        )}

        {tab === "draft" && (
          <div className="space-y-3">
            {!editing && (
              <div className="space-y-1.5">
                <div className="flex items-center gap-2">
                  <input
                    aria-label="说一句要什么样的专家"
                    value={request}
                    onChange={(e) => setRequest(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" && !e.nativeEvent.isComposing) {
                        e.preventDefault();
                        void runDraft();
                      }
                    }}
                    placeholder="说一句要什么样的专家，如：帮我把关临床试验的统计设计"
                    className={`${fieldClass} flex-1`}
                  />
                  <button
                    type="button"
                    disabled={drafting || !request.trim()}
                    onClick={() => void runDraft()}
                    className={secondaryActionClass}
                  >
                    {drafting ? "起草中…" : "AI 起草"}
                  </button>
                </div>
                <p className="text-micro text-l4">调一次 AI 把下面填好，你看过再添加；也可以直接自己填。</p>
              </div>
            )}
            {formNote && <p className="text-micro text-l3">{formNote}</p>}
            <form
              className="space-y-2.5"
              onSubmit={(e) => {
                e.preventDefault();
                if (!formReady) return;
                void save({
                  id: editing ? editing.id : uniqueExpertId(form.idHint, form.name, existingIds),
                  name: form.name.trim(),
                  role,
                  permission: role === "specialist" ? "work" : "discuss",
                  summary: form.summary.trim(),
                  boundary: form.boundary.trim(),
                  deliver: form.deliver.trim(),
                  scopeDirs: form.scopeDirs,
                  instructions: form.instructions.trim(),
                });
              }}
            >
              <FieldRow label="名称">
                <input
                  required
                  aria-label="专家名称"
                  value={form.name}
                  onChange={(e) => set("name", e.target.value)}
                  placeholder="岗位名称，如：临床统计顾问"
                  className={fieldClass}
                />
              </FieldRow>
              {allowSpecialist && (
                <FieldRow label="方式">
                <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-micro text-l2">
                  <label className="inline-flex cursor-pointer items-center gap-1.5">
                    <input
                      type="radio"
                      name="expert-role"
                      checked={form.role === "advisor"}
                      onChange={() =>
                        setForm((cur) => ({
                          ...cur,
                          role: "advisor",
                          boundary: cur.boundary === SPECIALIST_BOUNDARY ? ADVISOR_BOUNDARY : cur.boundary,
                        }))
                      }
                    />
                    <span>只读：只给意见、进研讨</span>
                  </label>
                  <label className="inline-flex cursor-pointer items-center gap-1.5">
                    <input
                      type="radio"
                      name="expert-role"
                      checked={form.role === "specialist"}
                      onChange={() =>
                        setForm((cur) => ({
                          ...cur,
                          role: "specialist",
                          boundary: cur.boundary === ADVISOR_BOUNDARY ? SPECIALIST_BOUNDARY : cur.boundary,
                        }))
                      }
                    />
                    <span>能动手：在隔离副本里做单件活，验收后写回</span>
                  </label>
                </div>
                </FieldRow>
              )}
              <FieldRow label="职责">
                <input
                  required
                  aria-label="一句话职责"
                  value={form.summary}
                  onChange={(e) => set("summary", e.target.value)}
                  placeholder="一句话说明他负责什么…"
                  className={fieldClass}
                />
              </FieldRow>
              <FieldRow label="边界">
                <input
                  aria-label="不做什么"
                  value={form.boundary}
                  onChange={(e) => set("boundary", e.target.value)}
                  placeholder="他绝不做什么…"
                  className={fieldClass}
                />
              </FieldRow>
              <FieldRow label="交付">
                <input
                  aria-label="交付什么"
                  value={form.deliver}
                  onChange={(e) => set("deliver", e.target.value)}
                  placeholder="他交什么（可不填）…"
                  className={fieldClass}
                />
              </FieldRow>
              {fromDomainTemplate && !editing && (
                <div className="space-y-2 rounded-xl border border-hairline bg-inset/50 p-2.5">
                  <p className="text-micro font-medium text-l2">小同行专业锚点（选填，填完自动写进下方工作规范）</p>
                  <FieldRow label="目标刊/基金">
                    <input
                      aria-label="目标刊物或基金"
                      value={domainAnchors.targetVenue}
                      onChange={(e) => updateAnchor("targetVenue", e.target.value)}
                      placeholder="如：Nature Energy / 国自然 E0208 青基 C 类"
                      className={fieldClass}
                    />
                  </FieldRow>
                  <FieldRow label="常识红线">
                    <input
                      aria-label="本领域常识红线"
                      value={domainAnchors.redlines}
                      onChange={(e) => updateAnchor("redlines", e.target.value)}
                      placeholder="如：非锂体系严禁出现 Li+；微量掺杂不得称高熵"
                      className={fieldClass}
                    />
                  </FieldRow>
                  <FieldRow label="切割边界">
                    <input
                      aria-label="须切割边界的前期或竞品工作"
                      value={domainAnchors.boundaryWork}
                      onChange={(e) => updateAnchor("boundaryWork", e.target.value)}
                      placeholder="如：须与本人已发表前期论文、合作者在研项目划清增量"
                      className={fieldClass}
                    />
                  </FieldRow>
                </div>
              )}
              <FieldRow label="工作规范" top>
                <textarea
                  required
                  rows={4}
                  aria-label="工作规范"
                  value={form.instructions}
                  onChange={(e) => set("instructions", e.target.value)}
                  placeholder="他重点看什么、怎样给意见或交付…（不写模型名与密钥）"
                  className={`${fieldClass} !h-auto py-2`}
                />
              </FieldRow>
              <div className="flex justify-end gap-2 pt-1">
                <button type="button" onClick={onClose} className={ghostActionClass}>
                  取消
                </button>
                <button
                  type="submit"
                  disabled={busy || atCap || !formReady}
                  className={`${compactPrimaryActionClass} disabled:opacity-50`}
                >
                  {editing ? "保存" : "添加"}
                </button>
              </div>
            </form>
          </div>
        )}

        {tab === "import" && !editing && (
          <div className="space-y-3">
            <p className="text-micro text-l3">
              可以选 Claude Code、Codex 的角色文件（<code className="font-mono">.claude/agents</code>、
              <code className="font-mono">.codex/agents</code> 里的），也可以选别的项目里请过的专家。
            </p>
            <div className="flex min-w-0 items-center gap-2">
              <button
                type="button"
                disabled={busy}
                onClick={() => void pickImportFile()}
                className={secondaryActionClass}
              >
                选择文件…
              </button>
              {importPath && (
                <span className="min-w-0 truncate text-micro text-l3" title={importPath}>
                  {importPath.split(/[\\/]/).pop()}
                </span>
              )}
            </div>

            {preview && importDraft && (
              <div className="space-y-2 rounded-xl border border-hairline p-3">
                <div className="flex items-center justify-between gap-2">
                  <span className="font-medium text-l1">{importDraft.name}</span>
                  <span className="rounded-full bg-inset px-2 py-0.5 text-micro text-l3">
                    {expertRoleLabel(importDraft.role)}
                  </span>
                </div>
                <p className="text-micro text-l2">{importDraft.summary}</p>
                {importDraft.role !== preview.draft.role && (
                  <p className="text-micro text-l3">原文件是能动手的角色，这个项目里按只读请进来。</p>
                )}
                {importClash && (
                  <p className="text-micro text-l3">
                    和已有的「{importClash.name}」标识相同，会存成新的一位，不覆盖他。
                  </p>
                )}
                {formatStrippedNotice(preview.strippedFields) && (
                  <p className="flex items-start gap-1.5 rounded-lg border border-warn-text/30 px-2.5 py-1.5 text-micro text-warn-text">
                    <ShieldAlert size={13} strokeWidth={1.8} className="mt-0.5 shrink-0" aria-hidden="true" />
                    <span>{formatStrippedNotice(preview.strippedFields)}</span>
                  </p>
                )}
                <div className="flex justify-end">
                  <button
                    type="button"
                    disabled={busy || atCap}
                    onClick={() =>
                      void save({
                        ...importDraft,
                        id: uniqueExpertId(importDraft.id, importDraft.name, existingIds),
                      })
                    }
                    className={`${compactPrimaryActionClass} disabled:opacity-50`}
                  >
                    添加
                  </button>
                </div>
              </div>
            )}
          </div>
        )}
      </div>
    </Modal>
  );
}

/** 表单一行：左边短标签（与卡片上的「交付 / 边界」同名），右边输入；填满后也看得出哪栏是哪栏 */
function FieldRow({ label, top = false, children }: { label: string; top?: boolean; children: React.ReactNode }) {
  return (
    <div className={`grid grid-cols-[4.5rem_minmax(0,1fr)] gap-2 ${top ? "items-start" : "items-center"}`}>
      <span className={`text-micro text-l3 ${top ? "pt-2" : ""}`}>{label}</span>
      {children}
    </div>
  );
}

/** 只请只读专家的项目：能动手的角色按只读请进来（边界改成只读那句，不带隔离副本的交付与目录） */
function fitRole(draft: ExpertDto, allowSpecialist: boolean): ExpertDto {
  if (allowSpecialist || draft.role !== "specialist") return draft;
  return {
    ...draft,
    role: "advisor",
    permission: "discuss",
    boundary: ADVISOR_BOUNDARY,
    deliver: "",
    scopeDirs: [],
  };
}
