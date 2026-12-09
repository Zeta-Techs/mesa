import { useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { safeLocalGet, safeLocalSet } from "../settings-storage";
import { Plus, Sparkles, X } from "lucide-react";
import { Modal } from "./Modal";
import AgentModelPicker from "./AgentModelPicker";
import AddExpertModal from "./AddExpertModal";
import { compactFieldClass, fieldClass, primaryActionClass, quietActionClass } from "./PageFrame";
import { MemberAvatar } from "./ConsultView";
import type { SearchResultDto } from "./FileTree";
import { useAppStore, selectHiddenProfiles } from "../store";
import { IS_WINDOWS } from "../hotkeys";
import { saveClipboardImage } from "../clipboard-image";
import { imageExtFromMime } from "../terminal-input";
import { DISCUSS_BINDING_SLOT, slotPrefs } from "../project-agents";
import { expertSlotKey, MAX_PROJECT_EXPERTS, type ExpertDto } from "../experts";
import {
  BLIND_REVIEW_PANELS,
  buildStepConsultRoles,
  DEFAULT_CROSS_ROUNDS,
  estimateCost,
  findBlindReviewRole,
  MAX_IMAGES,
  familyName,
  INSPECT_AGENTS,
  initialConsultRoot,
  isScratchConsult,
  MAX_MATERIALS,
  MAX_MEMBERS,
  MIN_MEMBERS,
  memberNames,
  memberOptions,
  pickBlindReviewAssignments,
  pickDefaultMembers,
  pickExpertOption,
  sameFamilies,
  toProjectRel,
  usdText,
  type BlindReviewPanelPreset,
  type ConsultDto,
  type ConsultMaterial,
  type CostStat,
  type MemberOption,
  type StepConsultRole,
} from "../consult";
import { AGENTS, type ProjectConfigReadDto, type ProjectDto } from "../types";

const agentLabel = (id: string) => AGENTS.find((a) => a.id === id)?.label ?? id;
const LAST_KEY = (root: string) => `consultLast:${root}`;
const QUICK_MATERIAL_CANDIDATES = [
  "outline.md",
  "notes/angles.md",
  "notes/handoff.md",
  "papers/screening.md",
  "manuscript/draft.md",
  "manuscript/style-sheet.md",
  "manuscript/sections.json",
  "design.md",
];

/**
 * 发起研讨（2026-11-11，docs/design-group-consult.md §4.1）：问题、材料、请谁、交叉几轮，一屏填完。
 * 请谁默认：「问 AI / 聊想法」那条连接打头，之后每位模型族不同、同族里优先外壳能看项目的；记住上次选的。
 * 本项目请过专家时（2026-12-04 三期）：「本项目的专家」一点就请进来，每张成员卡也能换成某位专家的身份——
 * 连接与模型还是卡上那条，按专家的说明只读作答。那一行末尾「＋ 添加专家…」就地加一位只读专家（名册空着也有），加完直接请进来。
 */
export default function ConsultStartDialog({
  open,
  onClose,
  projects,
  scratchRoot = null,
  initial,
  onCreated,
}: {
  open: boolean;
  onClose: () => void;
  projects: { path: string; name: string }[];
  /** 随手聊目录（不放项目时记录写这里，2026-11-24）；拿不到给 null，只能选项目 */
  scratchRoot?: string | null;
  initial: {
    projectRoot?: string | null;
    question?: string;
    materials?: ConsultMaterial[];
    /** 评审页发起：成员读这一步的工作副本（产物还没带回项目根），记录照样写在项目里 */
    readRoot?: string;
    readLabel?: string;
    /** 步骤卡发起：是哪一步（换了项目就不带） */
    step?: string;
    /** 步骤发起时的候选材料相对路径（存在的文件会自动附进材料区） */
    autoMaterials?: string[];
  } | null;
  /** members：几家在答（开始后的提示里写） */
  onCreated: (projectRoot: string, id: string, members: number) => void;
}) {
  const profiles = useAppStore((s) => s.profiles);
  const hidden = useAppStore(selectHiddenProfiles);
  const options = useMemo(() => memberOptions(profiles, hidden), [profiles, hidden]);
  const [root, setRoot] = useState("");
  const [question, setQuestion] = useState("");
  const [materials, setMaterials] = useState<ConsultMaterial[]>([]);
  const [picked, setPicked] = useState<MemberOption[]>([]);
  /** 成员卡（option key）→ 以哪位专家或步骤视角的身份作答 */
  const [personas, setPersonas] = useState<Record<string, string>>({});
  const [experts, setExperts] = useState<ExpertDto[]>([]);
  const [stepRoles, setStepRoles] = useState<StepConsultRole[]>([]);
  const [expertBindings, setExpertBindings] = useState<ProjectDto["taskBindings"]>({});
  const [rootWorkMode, setRootWorkMode] = useState("research");
  const [addExpertOpen, setAddExpertOpen] = useState(false);
  const [cross, setCross] = useState(DEFAULT_CROSS_ROUNDS);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [fileQuery, setFileQuery] = useState("");
  const [hits, setHits] = useState<SearchResultDto[]>([]);
  const [quickFiles, setQuickFiles] = useState<string[]>([]);
  /** 粘贴 / 拖进来的图（二期）：先落 Mesa 的粘贴目录，开始研讨时后端拷进项目 attachments */
  const [images, setImages] = useState<{ path: string; url: string }[]>([]);
  const [imageNote, setImageNote] = useState<string | null>(null);
  async function addImageFile(file: File) {
    if (images.length >= MAX_IMAGES) {
      setImageNote(`一次最多附 ${MAX_IMAGES} 张图`);
      return;
    }
    try {
      const path = await saveClipboardImage(await file.arrayBuffer(), imageExtFromMime(file.type));
      setImages((cur) => (cur.length >= MAX_IMAGES ? cur : [...cur, { path, url: URL.createObjectURL(file) }]));
      setImageNote(null);
    } catch (reason) {
      setImageNote(`图没贴上：${String(reason)}`);
    }
  }
  const qRef = useRef<HTMLTextAreaElement>(null);
  const readRoot = initial?.readRoot || null;
  const fileRoot = readRoot ?? root;
  /** 不放项目：记录写随手聊目录，材料从那里搜 */
  const scratch = !readRoot && !!root && isScratchConsult(root, IS_WINDOWS);
  const where = scratch ? "随手聊目录" : "项目";
  /** 以往研讨每位每次的平均花费（各已添加项目合起来）：打开弹层时读一次 */
  const [costStats, setCostStats] = useState<CostStat[]>([]);
  useEffect(() => {
    if (!open) return;
    let stale = false;
    const roots = [...projects.map((p) => p.path), ...(scratchRoot ? [scratchRoot] : [])];
    void invoke<CostStat[]>("consult_cost_stats", { projectRoots: roots })
      .then((s) => {
        if (!stale) setCostStats(s);
      })
      .catch(() => {});
    return () => {
      stale = true;
    };
    // 只在打开时读
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  // 打开时按入口预填；成员按上次选的，没有就按默认挑法
  useEffect(() => {
    if (!open) return;
    setRoot(initialConsultRoot(initial?.projectRoot, initial?.readRoot, projects, scratchRoot, IS_WINDOWS));
    setQuestion(initial?.question ?? "");
    setMaterials(initial?.materials?.slice(0, MAX_MATERIALS) ?? []);
    setCross(DEFAULT_CROSS_ROUNDS);
    setError(null);
    setFileQuery("");
    setImages([]);
    setImageNote(null);
    // projects 每次渲染是新数组，只在打开 / 换入口时重置
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, initial]);

  // 本项目请过的专家（随手聊没有），连同成员页给他们绑的连接
  useEffect(() => {
    if (!open || !root || scratch) {
      setExperts([]);
      return;
    }
    let stale = false;
    void invoke<ExpertDto[]>("experts_list", { projectRoot: root })
      .then((list) => !stale && setExperts(list))
      .catch(() => !stale && setExperts([]));
    void invoke<ProjectDto[]>("list_projects")
      .then((list) => {
        if (stale) return;
        const project = list.find((p) => p.path === root);
        setExpertBindings(project?.taskBindings ?? {});
        setRootWorkMode(project?.workMode ?? "research");
      })
      .catch(() => {});
    return () => {
      stale = true;
    };
  }, [open, root, scratch]);

  // 从科研步骤发起研讨时，读取步骤链生成「下游把关 + 本步方案」角色视角预设
  const activeStep = initial?.step && initial.projectRoot === root ? initial.step : null;
  useEffect(() => {
    if (!open || !root || scratch || !activeStep) {
      setStepRoles([]);
      return;
    }
    let stale = false;
    void invoke<ProjectConfigReadDto>("read_project_config", { path: root })
      .then((read) => {
        if (!stale) setStepRoles(buildStepConsultRoles(read.config.steps ?? [], activeStep));
      })
      .catch(() => {
        if (!stale) setStepRoles([]);
      });
    return () => {
      stale = true;
    };
  }, [open, root, scratch, activeStep]);

  useEffect(() => {
    if (!open || !root) return;
    let stale = false;
    setPersonas({});
    const last = (() => {
      try {
        return JSON.parse(safeLocalGet(LAST_KEY(root)) ?? "[]") as string[];
      } catch {
        return [];
      }
    })();
    const fromLast = last.map((k) => options.find((o) => o.key === k)).filter((o): o is MemberOption => !!o);
    if (fromLast.length >= MIN_MEMBERS) {
      setPicked(fromLast.slice(0, MAX_MEMBERS));
      return;
    }
    void invoke<ProjectDto[]>("list_projects")
      .then((list) => {
        if (stale) return;
        const project = list.find((p) => p.path === root);
        const prefs = slotPrefs(profiles, project, DISCUSS_BINDING_SLOT);
        const first =
          options.find((o) => o.profileId === prefs.preferredProfile && (!prefs.preferredModel || o.model === prefs.preferredModel)) ?? null;
        setPicked(pickDefaultMembers(options, first?.key ?? null));
      })
      .catch(() => !stale && setPicked(pickDefaultMembers(options, null)));
    return () => {
      stale = true;
    };
  }, [open, root, options, profiles]);

  // 材料：在项目里搜文件
  useEffect(() => {
    if (!open || !fileRoot || !fileQuery.trim()) {
      setHits([]);
      return;
    }
    const t = window.setTimeout(() => {
      void invoke<SearchResultDto[]>("search_files", { root: fileRoot, query: fileQuery.trim(), showHidden: false })
        .then((r) => setHits(r.filter((x) => !x.isDir).slice(0, 8)))
        .catch(() => setHits([]));
    }, 150);
    return () => window.clearTimeout(t);
  }, [open, fileRoot, fileQuery]);

  // 快捷材料：探测当前项目/工作副本中真实存在的核心文档，免得盲搜文件名；
  // 从步骤发起且带候选材料时，把真实存在的前 3 份自动附进材料区（用户可随时点 × 去掉）
  const autoMaterialSeed = useMemo(
    () => (activeStep ? (initial?.autoMaterials ?? []) : []),
    [activeStep, initial?.autoMaterials],
  );
  useEffect(() => {
    if (!open || !fileRoot) {
      setQuickFiles([]);
      return;
    }
    let stale = false;
    const probePaths = Array.from(new Set([...autoMaterialSeed, ...QUICK_MATERIAL_CANDIDATES]));
    void invoke<string[]>("consult_existing_files", { root: fileRoot, paths: probePaths })
      .then((found) => {
        if (stale) return;
        setQuickFiles(found);
        if (autoMaterialSeed.length > 0 && (initial?.materials?.length ?? 0) === 0) {
          const autoHits = autoMaterialSeed.filter((p) => found.includes(p)).slice(0, 3);
          if (autoHits.length > 0) {
            setMaterials((cur) => {
              if (cur.length > 0) return cur;
              return autoHits.map((path) => ({ path, range: "" }));
            });
          }
        }
      })
      .catch(() => {
        if (!stale) setQuickFiles([]);
      });
    return () => {
      stale = true;
    };
  }, [open, fileRoot, autoMaterialSeed, initial?.materials]);

  const expertOf = (o: MemberOption) => experts.find((e) => e.id === personas[o.key]) ?? null;
  const stepRoleOf = (o: MemberOption) => stepRoles.find((r) => r.id === personas[o.key]) ?? null;
  const panelRoleOf = (o: MemberOption) => findBlindReviewRole(personas[o.key]);
  const names = memberNames(picked).map(
    (n, i) => panelRoleOf(picked[i])?.name ?? stepRoleOf(picked[i])?.name ?? expertOf(picked[i])?.name ?? n,
  );
  const assigned = new Set(picked.map((p) => personas[p.key]).filter(Boolean));
  const freeExperts = experts.filter((e) => !assigned.has(e.id));
  const freeStepRoles = stepRoles.filter((r) => !assigned.has(r.id));
  const showBlindPanels = rootWorkMode !== "coding" && rootWorkMode !== "office" && options.length >= MIN_MEMBERS;
  const applyBlindPanel = (panel: BlindReviewPanelPreset) => {
    const { picked: nextPicked, personas: nextPersonas } = pickBlindReviewAssignments(panel, options);
    if (nextPicked.length < MIN_MEMBERS) return;
    setPicked(nextPicked);
    setPersonas(nextPersonas);
    setCross(1);
    const curQ = question.trim();
    const isPresetQ = !curQ || BLIND_REVIEW_PANELS.some((p) => p.defaultQuestion === curQ);
    if (isPresetQ) setQuestion(panel.defaultQuestion);
  };
  const dropMember = (key: string) => {
    setPicked((ps) => ps.filter((p) => p.key !== key));
    setPersonas((cur) => {
      const next = { ...cur };
      delete next[key];
      return next;
    });
  };
  const inviteExpert = (e: ExpertDto) => {
    const o = pickExpertOption(options, picked, expertBindings?.[expertSlotKey(e.id)]);
    if (!o || picked.length >= MAX_MEMBERS) return;
    setPicked((ps) => [...ps, o]);
    setPersonas((cur) => ({ ...cur, [o.key]: e.id }));
  };
  const inviteStepRole = (r: StepConsultRole) => {
    const o = pickExpertOption(options, picked, null);
    if (!o || picked.length >= MAX_MEMBERS) return;
    setPicked((ps) => [...ps, o]);
    setPersonas((cur) => ({ ...cur, [o.key]: r.id }));
  };
  const dupFamilies = sameFamilies(picked);
  const est = estimateCost(picked, cross, costStats);
  const estMoneyShort = est.usd != null ? ` · 约 ${usdText(est.usd)}` : "";
  const estMoneyFull =
    est.usd != null ? `，按以往研讨约 ${usdText(est.usd)}${est.guessed ? `（${est.guessed} 位没有记录，按平均估）` : ""}` : "";
  const canStart = !!root && question.trim().length > 0 && picked.length >= MIN_MEMBERS && !busy;
  const allSame = picked.length >= 2 && new Set(picked.map((p) => p.family ?? p.key)).size === 1;
  const availQuickFiles = quickFiles.filter((p) => !materials.some((m) => m.path === p)).slice(0, 5);

  function addMaterial(path: string) {
    const rel = toProjectRel(path, fileRoot);
    if (!rel) {
      setError(`材料只能是这个${where}里的文件`);
      return;
    }
    setMaterials((ms) => (ms.some((m) => m.path === rel) || ms.length >= MAX_MATERIALS ? ms : [...ms, { path: rel, range: "" }]));
    setFileQuery("");
    setHits([]);
  }

  async function start() {
    if (!canStart) return;
    setBusy(true);
    setError(null);
    try {
      const dto = await invoke<ConsultDto>("consult_create", {
        projectRoot: root,
        question: question.trim(),
        materials,
        members: picked.map((o, i) => {
          const ex = expertOf(o);
          const sr = stepRoleOf(o);
          const pr = panelRoleOf(o);
          const roleBrief = pr?.roleBrief ?? sr?.roleBrief;
          return {
            name: names[i],
            family: o.family,
            agent: o.agentId,
            profileId: o.profileId,
            model: o.model,
            expert: ex?.id ?? null,
            ...(roleBrief ? { roleBrief } : {}),
          };
        }),
        crossRounds: cross,
        relayLimit: null,
        readRoot,
        readLabel: initial?.readLabel ?? null,
        images: images.map((i) => i.path),
        step: initial?.step && initial.projectRoot === root ? initial.step : null,
      });
      safeLocalSet(LAST_KEY(root), JSON.stringify(picked.map((p) => p.key)));
      onCreated(root, dto.consult.meta.id, dto.consult.meta.members.length);
    } catch (reason) {
      setError(String(reason));
    } finally {
      setBusy(false);
    }
  }

  const optionLabel = (o: MemberOption) =>
    `${familyName(o.family) ?? o.profileName} · ${o.model || "默认模型"} · ${o.profileName}（${agentLabel(o.agentId)}${o.canRead ? "" : "，只看材料"}）`;

  return (
    <>
    <Modal
      // 评审覆盖层（z-50）上也能打开：压在最上层
      layer="overlay"
      open={open}
      onClose={onClose}
      size="lg"
      title="方案研讨"
      initialFocusRef={qRef}
      description="请几家不同模型独立作答再交叉补充，只看不改。"
      footer={
        <div className="flex w-full items-center gap-2">
          <span
            className="min-w-0 flex-1 truncate text-micro text-l4"
            title={
              picked.length >= MIN_MEMBERS
                ? `大约 ${est.calls} 次调用（${picked.length} 位 × ${1 + cross} 轮）${estMoneyFull}，追问另算`
                : undefined
            }
          >
            {picked.length >= MIN_MEMBERS
              ? `${picked.length} 位 × ${1 + cross} 轮（约 ${est.calls} 次调用${estMoneyShort}）`
              : `至少请 ${MIN_MEMBERS} 位`}
          </span>
          <button type="button" onClick={onClose} className={quietActionClass}>
            取消
          </button>
          <button type="button" disabled={!canStart} onClick={() => void start()} className={primaryActionClass}>
            {busy ? "正在开始…" : "开始研讨"}
          </button>
        </div>
      }
    >
      <div
        className="space-y-4"
        onPaste={(e) => {
          const files = Array.from(e.clipboardData.files).filter((f) => f.type.startsWith("image/"));
          if (!files.length) return;
          e.preventDefault();
          for (const f of files) void addImageFile(f);
        }}
        onDragOver={(e) => {
          if (Array.from(e.dataTransfer.items).some((it) => it.type.startsWith("image/"))) e.preventDefault();
        }}
        onDrop={(e) => {
          const files = Array.from(e.dataTransfer.files).filter((f) => f.type.startsWith("image/"));
          if (!files.length) return;
          e.preventDefault();
          for (const f of files) void addImageFile(f);
        }}
      >
        {readRoot && (
          <div className="rounded-lg bg-inset px-3 py-2 text-xs text-l2">
            看的是 <span className="text-l1">{initial?.readLabel ?? "工作副本"}</span>：这一步交的东西还没带回项目，成员读这一份；记录照样存在项目里。
          </div>
        )}
        {projects.length + (scratchRoot ? 1 : 0) > 1 && !readRoot && (
          <Field label="项目" hint={scratch ? "记录存在随手聊里，结论复制带走" : undefined}>
            <select value={root} onChange={(e) => setRoot(e.target.value)} className={`${compactFieldClass} w-full`}>
              {scratchRoot && <option value={scratchRoot}>不放项目（随手聊）</option>}
              {projects.map((p) => (
                <option key={p.path} value={p.path}>
                  {p.name}
                </option>
              ))}
            </select>
          </Field>
        )}

        <Field label="问题">
          <textarea
            ref={qRef}
            value={question}
            onChange={(e) => setQuestion(e.target.value)}
            rows={3}
            maxLength={4000}
            placeholder="比如：亚组按测序平台分站得住吗？还是该改回按地区？"
            className={`${fieldClass} resize-y leading-relaxed`}
          />
        </Field>

        <Field label="材料" hint="可选行号或节号，支持粘贴截图">
          <div className="space-y-1.5">
            {materials.map((m, i) => (
              <div key={m.path} className="flex items-center gap-2 rounded-lg border border-hairline bg-canvas px-2 py-1">
                <code className="min-w-0 flex-1 truncate font-mono text-xs text-l1" title={m.path}>
                  {m.path}
                </code>
                <input
                  value={m.range}
                  onChange={(e) => setMaterials((ms) => ms.map((x, j) => (j === i ? { ...x, range: e.target.value } : x)))}
                  placeholder="全文"
                  className="h-6 w-24 rounded-md border border-transparent bg-transparent px-1.5 text-xs text-l3 outline-none placeholder:text-l4 hover:border-field focus:border-field"
                />
                <button
                  type="button"
                  aria-label={`去掉 ${m.path}`}
                  onClick={() => setMaterials((ms) => ms.filter((_, j) => j !== i))}
                  className="rounded-md p-0.5 text-l4 hover:bg-hover hover:text-l1"
                >
                  <X size={13} strokeWidth={1.8} aria-hidden="true" />
                </button>
              </div>
            ))}
            {images.length > 0 && (
              <div className="flex flex-wrap items-center gap-2 pt-0.5" aria-label="附的图">
                {images.map((img, i) => (
                  <span key={img.path} className="group relative">
                    <img src={img.url} alt={`图 ${i + 1}`} className="size-12 rounded-md border border-hairline object-cover" />
                    <button
                      type="button"
                      aria-label={`去掉图 ${i + 1}`}
                      onClick={() => setImages((cur) => cur.filter((x) => x.path !== img.path))}
                      className="absolute -right-1.5 -top-1.5 flex size-4 items-center justify-center rounded-full bg-raised text-l3 ring-1 ring-hairline hover:text-l1"
                    >
                      <X size={10} strokeWidth={2} aria-hidden="true" />
                    </button>
                  </span>
                ))}
                <span className="text-micro text-l4">仅支持看图的成员可见</span>
              </div>
            )}
            {imageNote && <div className="text-micro text-warn-text">{imageNote}</div>}
            {materials.length < MAX_MATERIALS && (
              <div className="space-y-1.5">
                <div className="relative">
                  <input
                    value={fileQuery}
                    onChange={(e) => setFileQuery(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" && hits[0]) {
                        e.preventDefault();
                        addMaterial(hits[0].path);
                      }
                    }}
                    placeholder={`＋ 搜${where}里的文件加进来`}
                    className={`${compactFieldClass} w-full`}
                  />
                  {hits.length > 0 && (
                    <div className="absolute inset-x-0 top-8 z-10 overflow-hidden rounded-lg border border-hairline bg-raised py-1 shadow-lg">
                      {hits.map((h) => (
                        <button
                          key={h.path}
                          type="button"
                          onClick={() => addMaterial(h.path)}
                          className="flex w-full items-center gap-2 px-2.5 py-1 text-left text-xs text-l2 hover:bg-hover hover:text-l1"
                        >
                          <span className="truncate font-mono text-xs">{h.rel}</span>
                        </button>
                      ))}
                    </div>
                  )}
                </div>
                {availQuickFiles.length > 0 && (
                  <div className="flex flex-wrap items-center gap-1">
                    <span className="text-micro text-l4">常用：</span>
                    {availQuickFiles.map((rel) => (
                      <button
                        key={rel}
                        type="button"
                        onClick={() =>
                          setMaterials((ms) =>
                            ms.some((m) => m.path === rel) || ms.length >= MAX_MATERIALS ? ms : [...ms, { path: rel, range: "" }],
                          )
                        }
                        className="rounded-full border border-hairline bg-canvas/70 px-2 py-0.5 font-mono text-micro text-l2 transition-colors hover:bg-hover hover:text-l1"
                        title={`加入材料：${rel}`}
                      >
                        ＋ {rel}
                      </button>
                    ))}
                  </div>
                )}
              </div>
            )}
          </div>
        </Field>

        <Field
          label="请谁"
          hint={
            stepRoles.length > 0
              ? "建议 2–4 位不同模型；可拉下游步骤视角把关，或挂上项目专家身份只读作答"
              : experts.length > 0
                ? "建议 2–4 位不同模型；专家用卡上那条连接、按他的说明只读作答"
                : "建议 2–4 位不同模型"
          }
        >
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
            {picked.map((o, i) => (
              <div key={o.key} className="relative rounded-lg border border-cta-bd bg-canvas p-2 pr-6 ring-1 ring-inset ring-cta-bd/40">
                <div className="flex items-center gap-1.5">
                  <MemberAvatar member={{ family: o.family, name: names[i] }} size={20} />
                  <span className="min-w-0 truncate text-xs font-medium text-l1">{names[i]}</span>
                </div>
                <div className="mt-1 truncate text-micro text-l3" title={optionLabel(o)}>
                  {o.model || "默认模型"} · {agentLabel(o.agentId)}
                </div>
                {!o.canRead && <div className="mt-0.5 text-micro text-warn-text">仅看材料</div>}
                {o.family && dupFamilies.has(o.family) && <div className="mt-0.5 text-micro text-warn-text">同家模型</div>}
                {(experts.length > 0 || stepRoles.length > 0 || panelRoleOf(o)) && (
                  <select
                    aria-label={`${names[i]} 以谁的身份答`}
                    value={personas[o.key] ?? ""}
                    onChange={(e) => {
                      const id = e.target.value;
                      setPersonas((cur) => {
                        const next = { ...cur };
                        if (id) next[o.key] = id;
                        else delete next[o.key];
                        return next;
                      });
                    }}
                    title="指定这张卡以哪个盲审角色、步骤视角或哪位专家的身份只读作答"
                    className="mt-1 h-5 w-full truncate rounded border border-transparent bg-transparent px-0.5 text-micro text-l3 outline-none hover:border-field focus:border-field"
                  >
                    <option value="">模型本身</option>
                    {panelRoleOf(o) && (
                      <option value={panelRoleOf(o)!.id}>盲审 · {panelRoleOf(o)!.name}</option>
                    )}
                    {stepRoles
                      .filter((r) => r.id === personas[o.key] || !assigned.has(r.id))
                      .map((r) => (
                        <option key={r.id} value={r.id}>
                          视角 · {r.name}
                        </option>
                      ))}
                    {experts
                      .filter((ex) => ex.id === personas[o.key] || !assigned.has(ex.id))
                      .map((ex) => (
                        <option key={ex.id} value={ex.id}>
                          专家 · {ex.name}
                        </option>
                      ))}
                  </select>
                )}
                <button
                  type="button"
                  aria-label={`不请 ${names[i]}`}
                  title={`移除 ${names[i]}`}
                  onClick={() => dropMember(o.key)}
                  className="absolute right-1 top-1 rounded-md p-0.5 text-l4 transition-colors hover:bg-hover hover:text-l1"
                >
                  <X size={12} strokeWidth={1.8} aria-hidden="true" />
                </button>
              </div>
            ))}
            {picked.length < MAX_MEMBERS && (
              // 两层小菜单（先一家、再连接 · 模型），同聊天层换 Agent；原生下拉一次摊开几十行太长（2026-11-11 用户）
              <AgentModelPicker
                options={options
                  .filter((o) => !picked.some((p) => p.key === o.key))
                  .map((o) => {
                    const dup = o.family ? picked.find((p) => p.family === o.family) : undefined;
                    return dup ? { ...o, warn: `与 ${names[picked.indexOf(dup)]} 同一家模型` } : o;
                  })}
                onPick={(o) => setPicked((ps) => [...ps, o])}
                title="再请一位"
                hint="模型最好和已请的不是同一家。"
                agentNote={(id) =>
                  INSPECT_AGENTS.includes(id)
                    ? null
                    : { short: "只看材料", long: `只看材料：这家看不到${where}里的文件，只看上面这几份的摘录`, warn: true }
                }
                ariaLabel="再请一位"
                triggerClassName="flex min-h-[4.5rem] items-center justify-center gap-1 rounded-lg border border-dashed border-field text-xs text-l3 hover:bg-hover hover:text-l1"
              >
                <Plus size={13} strokeWidth={1.8} aria-hidden="true" />
                <span className="text-xs">再请一位</span>
              </AgentModelPicker>
            )}
          </div>
          {showBlindPanels && (
            <div className="mt-2 flex flex-wrap items-center gap-1" aria-label="一键组建多专家盲审组">
              <span className="text-micro text-l4">一键盲审组：</span>
              {BLIND_REVIEW_PANELS.map((panel) => {
                const active = panel.roles.every((r) => assigned.has(r.id));
                return (
                  <button
                    key={panel.id}
                    type="button"
                    onClick={() => applyBlindPanel(panel)}
                    title={panel.description}
                    className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-micro transition-colors ${
                      active
                        ? "border-cta-bd bg-cta/12 text-cta"
                        : "border-hairline bg-canvas/70 text-l2 hover:bg-hover hover:text-l1"
                    }`}
                  >
                    <Sparkles size={10} strokeWidth={1.8} aria-hidden="true" />
                    <span>{panel.label}</span>
                  </button>
                );
              })}
            </div>
          )}
          {freeStepRoles.length > 0 && options.length > 0 && (
            <div className="mt-2 flex flex-wrap items-center gap-1" aria-label="拉步骤负责人视角把关">
              <span className="text-micro text-l4">拉步骤视角把关：</span>
              {freeStepRoles.map((r) => (
                <button
                  key={r.id}
                  type="button"
                  disabled={picked.length >= MAX_MEMBERS}
                  onClick={() => inviteStepRole(r)}
                  title={
                    picked.length >= MAX_MEMBERS
                      ? `已请满 ${MAX_MEMBERS} 位，先去掉一位`
                      : `${r.summary}（自动挑一条不同家模型，只读作答）`
                  }
                  className="rounded-full border border-hairline bg-canvas/70 px-2 py-0.5 text-micro text-l2 transition-colors hover:bg-hover hover:text-l1 disabled:opacity-50"
                >
                  ＋ {r.name}
                </button>
              ))}
            </div>
          )}
          {!scratch && !!root && options.length > 0 && (freeExperts.length > 0 || experts.length < MAX_PROJECT_EXPERTS) && (
            <div className="mt-2 flex flex-wrap items-center gap-1" aria-label="本项目的专家">
              <span className="text-micro text-l4">{experts.length > 0 ? "本项目的专家：" : "本项目还没有专家："}</span>
              {freeExperts.map((e) => (
                <button
                  key={e.id}
                  type="button"
                  disabled={picked.length >= MAX_MEMBERS}
                  onClick={() => inviteExpert(e)}
                  title={
                    picked.length >= MAX_MEMBERS
                      ? `已请满 ${MAX_MEMBERS} 位，先去掉一位`
                      : `请「${e.name}」一起研讨：${e.summary}（挑一条和已请的不同家的连接，只读作答）`
                  }
                  className="rounded-full border border-hairline bg-canvas/70 px-2 py-0.5 text-micro text-l2 transition-colors hover:bg-hover hover:text-l1 disabled:opacity-50"
                >
                  ＋ {e.name}
                </button>
              ))}
              {experts.length < MAX_PROJECT_EXPERTS && (
                <button
                  type="button"
                  onClick={() => setAddExpertOpen(true)}
                  title="给这个项目加一位只读专家，加完直接请进这场研讨"
                  className="rounded-full border border-dashed border-field px-2 py-0.5 text-micro text-l3 transition-colors hover:bg-hover hover:text-l1"
                >
                  ＋ 添加专家…
                </button>
              )}
            </div>
          )}
          {options.length === 0 && <div className="mt-1.5 text-micro text-warn-text">还没有能用的连接，先到连接页加一条。</div>}
          {allSame && <div className="mt-1.5 text-micro text-warn-text">请的都是同一家模型，研讨意义不大；换一位不同家的会更有用。</div>}
        </Field>

        <div className="flex items-center gap-3">
          <span className="text-xs text-l1">看完别家后再答</span>
          <div className="inline-flex rounded-lg border border-hairline bg-canvas p-0.5">
            {[0, 1, 2].map((n) => (
              <button
                key={n}
                type="button"
                onClick={() => setCross(n)}
                className={`h-6 rounded-md px-3 text-xs ${cross === n ? "bg-seg-sel text-l1" : "text-l3 hover:text-l1"}`}
              >
                <span className="text-xs">{n === 0 ? "不用" : `${n} 轮`}</span>
              </button>
            ))}
          </div>
        </div>

        {error && <div className="text-xs text-err-text">{error}</div>}
      </div>
    </Modal>
    {/* 与研讨弹层并列（Modal 不走 portal，嵌在面板里会被面板裁切）；同为 overlay 层，后挂的压在上面 */}
    {!scratch && !!root && (
        <AddExpertModal
          open={addExpertOpen}
          layer="overlay"
          projectRoot={root}
          existing={experts}
          workMode={rootWorkMode}
          // 研讨里只用得上只读的：能动手的到成员页加
          allowSpecialist={false}
          onClose={() => setAddExpertOpen(false)}
          onSaved={(e) => {
            setExperts((cur) => [...cur.filter((x) => x.id !== e.id), e]);
            inviteExpert(e);
          }}
        />
      )}
    </>
  );
}

function Field({ label, hint, children }: { label: string; hint?: string; children: React.ReactNode }) {
  return (
    <div>
      <div className="mb-1.5 flex items-baseline gap-2">
        <span className="text-xs font-medium text-l1">{label}</span>
        {hint && <span className="min-w-0 truncate text-micro text-l4">{hint}</span>}
      </div>
      {children}
    </div>
  );
}
