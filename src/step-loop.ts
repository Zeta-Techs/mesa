/** 综述回路二期（docs/design-review-loop.md §4–§6，2026-11-05 拍板）的纯逻辑：
 *  补料轮 / 跟进轮的开场指令、精读跟进的增量篇目、轮次起因的说法、可退回的上游步骤。
 *  引擎不认识「检索」「综述」：哪一步算检索、算精读由调用方按技能槽判定后传进来（isSearch / isNotes）。 */

import { KEEP_WORKING_CLAUSE } from "./step-decisions.ts";
import { sectionTableRows } from "./notes-progress.ts";
import {
  extractRecordsArray,
  findMatchingRecordByPriority,
  normalizeBareDoi,
  parseNormalizedIncludedRecords,
} from "./research-impact.ts";
import { ROUND_CLAUSE } from "./step-kind.ts";

export interface ReworkDraft {
  fromStep: string;
  toStep: string;
  toWorkspaceId: string;
  toWorkspaceName: string;
  topics: string[];
  reason: string;
  clues: string;
  scale: number | null;
  /** 补料链（2026-11-06 流程贯通 §6）：退回目标保存后接着自动跟进的下游步骤名，按顺序；空 = 只补这一步 */
  chain?: string[];
  /** 同一张补文献单上「精读已有的」那几条（2026-11-11 按大纲的节转回路①）：退回检索时随单存，链上的精读跟进时一起做 */
  reads?: string[];
  /** 采纳后基于已保存正式版本建立下游跟进链时的锚定保存时间（T17b）：存在时首跳从已采纳的 `toStep` 直接就绪，后续步骤仍须等前一步新验收保存 */
  anchorSavedAt?: string | null;
}

/** 补料链上一步「开过」的记录；skipped = 算出来没有要跟进的（记了 ack），链从它的上一步接着往下 */
export interface ChainStartDto {
  step: string;
  at: string;
  skipped?: boolean;
}

export interface ReworkDto extends ReworkDraft {
  id: string;
  sentAt: string;
  relPath: string;
  /** 链走到哪（rework_list 读上；发单时还没有） */
  chainState?: { started: ChainStartDto[]; stopped: boolean };
}

/**
 * 补料链下一步该谁跟进（纯逻辑，2026-11-06 流程贯通 §6）：从退回目标起往下走，链上每一步要等它的「上一步」
 * 在开了之后又保存过才轮到它；开过而 skipped 的不算上一步（它没改东西）。轮到谁返回 { step, prev, savedAt }，
 * 还在等某一步保存 / 链走完 / 停掉 / 没有链返回 null。savedAt：某一步最近一次保存进项目的时间（没保存过 null）。
 */
export function chainNext(
  rework: Pick<ReworkDto, "toStep" | "sentAt" | "chain" | "chainState" | "anchorSavedAt">,
  savedAt: (step: string) => string | null,
): { step: string; prev: string; savedAt: string } | null {
  if (!rework.chain?.length || rework.chainState?.stopped) return null;
  let prev = rework.toStep;
  let since = rework.sentAt;
  let atAnchor = Boolean(rework.anchorSavedAt);
  for (const step of rework.chain) {
    const started = rework.chainState?.started.find((s) => s.step === step);
    if (started) {
      if (!started.skipped) {
        prev = step;
        since = started.at;
        atAnchor = false;
      }
      continue;
    }
    const saved = savedAt(prev);
    if (!saved) return null;
    const ready = atAnchor
      ? Date.parse(saved) >= Date.parse(rework.anchorSavedAt!)
      : Date.parse(saved) > Date.parse(since);
    return ready ? { step, prev, savedAt: saved } : null;
  }
  return null;
}

/** 链上正轮到 step 跟进的补料单（按大纲的节转回路①②）：人手动点「跟进更新」时也要按单做——带上「精读已有的」几条、
 *  为大纲补检来的新篇直接精读——并记链已开，别等保存后链自动又开一遍。只认轮到它的（检索还没保存时不提前读） */
export function chainTurns<R extends Pick<ReworkDto, "id" | "toStep" | "sentAt" | "chain" | "chainState">>(
  reworks: R[],
  step: string,
  savedAt: (step: string) => string | null,
): R[] {
  return reworks.filter((r) => chainNext(r, savedAt)?.step === step);
}

/** 这一步发出的补料单还没走完（2026-11-11 HER：大纲中途存档的提交让它显示「待评审」，其实在等补料）：
 *  退回目标还没在发单之后保存，或链还在等某一步评审保存 / 轮到某一步跟进。链停掉的只看退回目标补完没有 */
export function reworkWaiting(
  reworks: Pick<ReworkDto, "fromStep" | "toStep" | "sentAt" | "chain" | "chainState" | "anchorSavedAt">[],
  step: string,
  savedAt: (step: string) => string | null,
): boolean {
  return reworks.some((r) => {
    if (r.fromStep !== step) return false;
    const saved = savedAt(r.toStep);
    const targetSaved = r.anchorSavedAt
      ? !!saved && Date.parse(saved) >= Date.parse(r.anchorSavedAt)
      : !!saved && Date.parse(saved) > Date.parse(r.sentAt);
    if (!targetSaved) return true;
    const where = chainWhere(r, savedAt);
    return where.kind === "waiting" || where.kind === "next";
  });
}

/** 步进器卡底部「补文献：检索 ✓ → 精读 等你评审 → 大纲 之后点继续」那一行（2026-11-11 用户拍板去掉资料全貌，只留它独有的这件）：
 *  退回目标、链上各步、发起步各走到哪。补完且链走完 / 停掉 / 没有链时返回 null，不列。
 *  keyOf：某一步的状态键（review / active / checking / blocked / done / pending） */
export interface ReworkPathStep {
  name: string;
  state: "done" | "now" | "later";
  note: string;
}

export function reworkPath(
  r: Pick<ReworkDto, "fromStep" | "toStep" | "sentAt" | "chain" | "chainState" | "anchorSavedAt">,
  savedAt: (step: string) => string | null,
  keyOf: (step: string) => string | undefined,
): { steps: ReworkPathStep[]; chainActive: boolean } | null {
  const saved = savedAt(r.toStep);
  const targetDone = !!saved && (r.anchorSavedAt ? Date.parse(saved) >= Date.parse(r.anchorSavedAt) : Date.parse(saved) > Date.parse(r.sentAt));
  const where = chainWhere(r, savedAt);
  if (targetDone && (where.kind === "none" || where.kind === "done" || where.kind === "stopped")) return null;
  const chain = where.kind === "stopped" ? [] : (r.chain ?? []);
  const seq = [r.toStep, ...chain.filter((st) => st !== r.toStep)];
  if (!seq.includes(r.fromStep)) seq.push(r.fromStep);
  const current = !targetDone ? r.toStep : where.kind === "waiting" || where.kind === "next" ? where.step : r.toStep;
  const at = seq.indexOf(current);
  const nowNote = (name: string) => {
    if (where.kind === "next" && where.step === name) return "轮到跟进";
    switch (keyOf(name)) {
      case "review":
        return "等你评审";
      case "active":
      case "checking":
        return "在做";
      case "blocked":
        return "有冲突";
      default:
        return "在补";
    }
  };
  const steps = seq.map((name, i): ReworkPathStep => {
    if (i < at) return { name, state: "done", note: "✓" };
    if (i === at) return { name, state: "now", note: nowNote(name) };
    return { name, state: "later", note: name === r.fromStep && !chain.includes(name) ? "之后点继续" : "之后跟进" };
  });
  return { steps, chainActive: where.kind === "waiting" || where.kind === "next" };
}

/** 链现在卡在哪（补料链那一行 / 等补料判定用）：等某一步保存、轮到某一步跟进、走完了、停掉了 */
export function chainWhere(
  rework: Pick<ReworkDto, "toStep" | "sentAt" | "chain" | "chainState" | "anchorSavedAt">,
  savedAt: (step: string) => string | null,
): { kind: "none" } | { kind: "stopped" } | { kind: "done" } | { kind: "waiting"; step: string } | { kind: "next"; step: string } {
  if (!rework.chain?.length) return { kind: "none" };
  if (rework.chainState?.stopped) return { kind: "stopped" };
  const next = chainNext(rework, savedAt);
  if (next) return { kind: "next", step: next.step };
  let prev = rework.toStep;
  let since = rework.sentAt;
  let atAnchor = Boolean(rework.anchorSavedAt);
  for (const step of rework.chain) {
    const started = rework.chainState?.started.find((s) => s.step === step);
    if (!started) return { kind: "waiting", step: prev };
    if (!started.skipped) {
      prev = step;
      since = started.at;
      atAnchor = false;
    }
  }
  const saved = savedAt(prev);
  const finished =
    !!saved &&
    (atAnchor
      ? Date.parse(saved) >= Date.parse(rework.anchorSavedAt!)
      : Date.parse(saved) > Date.parse(since));
  return finished ? { kind: "done" } : { kind: "waiting", step: prev };
}

export type RoundCause = "first" | "rework" | "followup" | "fresh" | "manual" | "comments" | "catchup" | "inbox";

export type DiffLine = { kind: "add" | "del" | "ctx" | "gap"; text: string };

export interface FollowupScopeDto {
  behind: number;
  files: string[];
  /** 上游这次改动的起止提交；没有要跟进的为空串 */
  from?: string;
  to?: string;
}

/** 补料单从表单文字拆出主题：一行一条，去掉行首的 -、*、序号（「3.2 失活机理」的节号不是序号，留着） */
export function parseTopics(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map((line) => line.replace(/^\s*(?:[-*•]|\d+[、)）]|\d+\.(?!\d))\s*/, "").trim())
    .filter(Boolean);
}

/** 补文献单（按大纲的节转回路①）两栏怎么发：有「找新文献」就退回检索，「精读已有的」随单存、链上强制带精读；
 *  只有精读已有的就退回精读。链按 chainOptions 的步骤顺序，只留人勾的（强制的精读除外）。两栏都空或目标不存在返回 null */
export function litOrder(opts: {
  search?: string;
  notes?: string;
  searchRows: string[];
  readRows: string[];
  chainOptions: Record<string, string[]>;
  picked: string[];
}): { target: string; topics: string[]; reads: string[]; chain: string[] } | null {
  const { search, notes, searchRows, readRows, chainOptions, picked } = opts;
  if (search && searchRows.length > 0) {
    const reads = notes ? readRows : [];
    const options = chainOptions[search] ?? [];
    let chain = options.filter((st) => picked.includes(st) || (reads.length > 0 && st === notes));
    if (reads.length > 0 && notes && !chain.includes(notes)) chain = [notes, ...chain];
    return { target: search, topics: searchRows, reads, chain };
  }
  if (notes && readRows.length > 0) {
    return { target: notes, topics: readRows, reads: [], chain: (chainOptions[notes] ?? []).filter((st) => picked.includes(st)) };
  }
  return null;
}

/** 补料轮的开场指令：补料单原文写进去（不靠 AI 去读项目根的文件），只补单上的。
 *  isNotes = 退回精读（「补读」）：点名的篇写成完整精读笔记——任务书里「研究论文只速读、不写单篇笔记」对它们不适用，
 *  否则 AI 照任务书只补速读行（2026-11-05 排查）；精读步没有「主要报告」，不叫它往报告末尾追加。 */
/** 点名精读的篇写成完整笔记（补料轮与链上跟进共用） */
const FULL_NOTES_CLAUSE =
  "写成完整精读笔记：一篇一个单篇笔记文件，写法照技能；notes/index.json 里那几篇改 reviewStatus=reviewed、填 notePath、去掉 skimmed，单上带了节号的同步填进 forSections（如 [\"3.3\"]，可用 lit_records.py index-update 批量更新）；" +
  "项目里有 notes/extraction.md 且这篇含可抽取定量指标的，一并补进或纠错 notes/extraction.md；" +
  "**被点名补读的这几篇**若经全文核实发现其原有 notes/skim.md 速读行有数值/单位或事实错漏，**必须同步纠错该行**（不留已知错行）。" +
  "任务书里「研究论文只速读、不写单篇笔记」对这几篇不适用；**未点名**的其他篇笔记和速读行一字不动。";

export function reworkPrompt(
  rework: Pick<ReworkDto, "fromStep" | "topics" | "reason" | "clues" | "scale" | "relPath" | "reads">,
  opts: { isSearch: boolean; isNotes?: boolean; projectRoot: string; date: string; clause?: string; fromWorktreePath?: string | null; intake?: boolean },
): string {
  const lit = opts.isSearch || !!opts.isNotes;
  const lines = [
    lit
      ? `这是一轮补料：「${rework.fromStep}」退回来的，只补下面列的，不重做整步。`
      : `这是一轮修改：「${rework.fromStep}」退回来的，只改下面列的，不重做整步。`,
    lit ? "要补：" : "要改：",
    ...rework.topics.map((t, i) => `${i + 1}. ${t}`),
    `为什么：${rework.reason}`,
  ];
  if (rework.clues.trim()) lines.push(`线索：${rework.clues.trim()}`);
  if (rework.scale) lines.push(`规模：这次大致不超过 ${rework.scale} 篇。`);
  lines.push("先读 TASK.md 的完成标准和决策暂停策略，它们照旧有效。");
  // 补检、补读要知道这一节拿来写什么（2026-11-06）：项目最新内容开轮前已并进工作副本，大纲和可写点清单就在手边；只读不改
  if (opts.isSearch || opts.isNotes) {
    const outlineHint = opts.fromWorktreePath?.trim()
      ? `（若项目根尚无 outline.md，发起步「${rework.fromStep}」的未合并大纲位于 ${joinRoot(opts.fromWorktreePath.trim(), "outline.md")}，直接只读查看确认各节写作目的与 forSections，不必跨目录盲找）`
      : "";
    lines.push(
      `项目里有 outline.md 的，先看单上这些节在大纲里要写什么、已经用了哪些文献${outlineHint}；有 notes/angles.md 的也看对应角度。按这些去` +
        (opts.isSearch ? "找" : "读") +
        "，大纲和可写点清单本轮不改。",
    );
  }
  if (opts.isSearch && (rework.reads?.length ?? 0) > 0) {
    lines.push(
      `单上另有 ${rework.reads!.length} 条要精读已有的文献，不在这一轮做：这一步保存进项目后，精读那一步把新纳入的和这几条一起读。`,
    );
  }
  if (opts.isSearch) {
    lines.push("线索里点名了种子文献（例如某几篇综述）的，按技能「引用扩展」从它们的参考文献和被引里找，只收和单上主题对得上的。");
    lines.push("更新检索跑文献脚本 search --update：沿用原来的检索式，只取上次检索以后的，判过的不再出现。");
    if (opts.intake)
      lines.push("单上写了带上雷达积累的，读工作副本里的 .ccode/handoff-lit-intake.md（这一轮开始时刚取的），清单里还没有的按 TASK.md 的进料规则写进清单；单上没写就不看它。");
  }
  lines.push(
    opts.isSearch
      ? "已纳入、已判定的文献不重筛、不改判定；新找到的按原纳入标准筛，纳入的追加进 papers/included.json（单上带了节号的，在新条目的 forSections 填对应节号数组，如 [\"3.3\"]，供精读与大纲对账），再按技能跑 lit_records.py write 重出清单。" +
          `在 papers/screening.md 末尾追加「## 补料轮（${opts.date}）」一节：补了什么、检索式、候选数与纳入数、没拿到全文的原因。`
      : opts.isNotes
        ? `单上点名的篇（或这些主题下该精读的篇）${FULL_NOTES_CLAUSE}收尾跑 lit_records.py bib 补 references.bib；notes/handoff.md 的写作约束按新笔记改到现在成立的样子（新补的约束加上，不再成立的删掉），不记改动经过；最后在对话里列出补了哪几篇、改了哪些文件。`
        : "在本步已有产物上修改，用户确认过的内容不推翻；" +
          `在本步主要报告末尾追加「## 修改轮（${opts.date}）」一节，写清改了什么、改了哪些文件；稿件要渲染成 PDF 或 Word 的，这一节写进 manuscript/section-status.md 或 changelog.md，不进正文。` +
          (opts.clause ? opts.clause : ""),
    `补料单原件：${joinRoot(opts.projectRoot, rework.relPath)}。`,
    KEEP_WORKING_CLAUSE,
  );
  return lines.join("\n");
}

function joinRoot(root: string, rel: string): string {
  const sep = root.includes("\\") && !root.includes("/") ? "\\" : "/";
  return `${root.replace(/[\\/]+$/, "")}${sep}${sep === "\\" ? rel.replace(/\//g, "\\") : rel}`;
}

/** 精读跟进的增量：纳入里**索引还没有这一行**的 id（上游新加的篇，与后端 `research_impact` 共用 `id → doi → bibKey` 判定口径）。
 *  索引里记了 pending 的不算——那是只速读过、等大纲点名精读的研究论文（综述精读第一轮，2026-11-05）或缺全文的篇，跟进不顺带把它们全读了。
 *  读不懂的 JSON 返回 null（界面改按文件列表说）。 */
export function notesFollowupIds(includedText: string, indexText: string | null): string[] | null {
  const includedRows = parseNormalizedIncludedRecords(includedText, { onlyIncluded: true });
  if (!includedRows) return null;
  const indexRows =
    indexText != null
      ? (parseNormalizedIncludedRecords(indexText, { onlyIncluded: false }) ?? [])
      : [];
  const out: string[] = [];
  for (const row of includedRows) {
    const key = row.id || row.bibKey || row.doi;
    if (!key) continue;
    if (!findMatchingRecordByPriority(row, indexRows)) {
      out.push(key);
    }
  }
  return out;
}

/** 精读这边还留着、检索那边已经排除或移出的篇（与后端 `research_impact` 共用 `id → doi → bibKey` 比对口径）：
 *  笔记索引里还有它，或引文库里还有它的 DOI / 引用键。跟进时交给 AI 从写作约束、可写点清单、索引里撤掉（引文库由 lit_records.py bib 移出）。 */
export function notesDroppedIds(includedText: string, indexText: string | null, bibText: string | null): string[] {
  const allRows = parseNormalizedIncludedRecords(includedText, { onlyIncluded: false });
  if (!allRows) return [];
  const indexRows =
    indexText != null
      ? (parseNormalizedIncludedRecords(indexText, { onlyIncluded: false }) ?? [])
      : [];
  const bib = (bibText ?? "").toLowerCase();
  const out: string[] = [];
  const seen = new Set<string>();

  // 1. 清单中显式标为 excluded、但索引或 references.bib 仍留着的记录
  for (const row of allRows) {
    if (row.decision !== "excluded" && row.decision !== "exclude") continue;
    const key = row.id || row.bibKey || row.doi;
    if (!key || seen.has(key)) continue;
    const doi = row.doi || normalizeBareDoi(row.id);
    const inIndex = findMatchingRecordByPriority(row, indexRows) !== null;
    const inBib =
      Boolean(doi && bib.includes(doi)) ||
      Boolean(row.bibKey && bib.includes(`{${row.bibKey.toLowerCase()},`));
    if (inIndex || inBib) {
      seen.add(key);
      out.push(key);
    }
  }

  // 2. 从纳入清单中直接删除（既不在 included 也不在 pending / excluded）、但笔记索引中仍残留的记录
  const activePool = allRows.filter(
    (r) => r.decision !== "excluded" && r.decision !== "exclude",
  );
  for (const idxRow of indexRows) {
    const key = idxRow.id || idxRow.bibKey || idxRow.doi;
    if (!key || seen.has(key)) continue;
    if (
      findMatchingRecordByPriority(idxRow, activePool) === null &&
      findMatchingRecordByPriority(idxRow, allRows) === null
    ) {
      seen.add(key);
      out.push(key);
    }
  }
  return out;
}

/** 补读候选（2026-11-10 HER 实测：缺全文的篇按摘要写了笔记，人后来在官网下到了全文，没有入口让 AI 回头补读）：
 *  索引里 fulltextStatus 为 abstract-only / unavailable 的篇，按 `id → doi → bibKey` 关联纳入清单里的标题与 DOI，交 to_fetch_progress 对照 papers/ 有没有全文。
 *  读不懂的 JSON 返回 null（不给入口） */
export interface CatchUpProbe {
  id: string;
  bibKey: string;
  notePath: string;
  title: string;
  url: string;
  kind?: string;
  skimmed?: boolean;
  /** 若该篇此前已核实当前 papers/ 里那份只是 Supporting Information，记下那个文件名；
   *  只有换成别的文件（真补了正文）才重新触发补读；未记文件名时直接跳过以免死循环。 */
  supportingInfoFile?: string;
}

export function catchUpProbes(includedText: string, indexText: string): CatchUpProbe[] | null {
  const indexRows = parseNormalizedIncludedRecords(indexText, { onlyIncluded: false });
  const includedRows = parseNormalizedIncludedRecords(includedText, { onlyIncluded: false });
  if (!indexRows || !includedRows) return null;
  const str = (v: unknown) => (typeof v === "string" ? v.trim() : "");
  const out: CatchUpProbe[] = [];
  for (const idxRow of indexRows) {
    const r = idxRow.raw;
    if (!["abstract-only", "unavailable"].includes(str(r.fulltextStatus)) || !idxRow.id) continue;
    const siOnly = r.supportingInfoOnly === true;
    const siFile = str(r.supportingInfoFile) || str(r.supportingInfoPdf);
    // 已核实为仅 Supporting Information 且未指定排除文件名时，不再反复拿同一份 SI 催用户补读
    if (siOnly && !siFile) continue;
    const matched = findMatchingRecordByPriority(idxRow, includedRows);
    const paper = matched?.raw;
    const rawDoi = str(paper?.doi);
    const kind = str(r.kind) || str(paper?.kind);
    out.push({
      id: idxRow.id,
      bibKey: str(r.bibKey),
      notePath: str(r.notePath),
      title: str(paper?.title),
      url: rawDoi
        ? `https://doi.org/${rawDoi.replace(/^https?:\/\/(dx\.)?doi\.org\//i, "")}`
        : str(paper?.url),
      ...(kind ? { kind } : {}),
      ...(r.skimmed === true ? { skimmed: true } : {}),
      ...(siFile ? { supportingInfoFile: siFile.replace(/^papers[\\/]/i, "") } : {}),
    });
  }
  return out;
}

/** 补读轮的开场指令：只补读这几篇；区分综述/已有笔记 vs 初轮仅速读研究论文，并内置 SI-only、防爆与脚本工具链 */
export function catchUpPrompt(hits: { probe: CatchUpProbe; pdf: string }[]): string {
  const lines = hits.map(({ probe, pdf }) => {
    const name = probe.bibKey || probe.id;
    const tag = probe.notePath
      ? `，原笔记 ${probe.notePath}`
      : probe.kind === "review"
        ? "，综述"
        : probe.skimmed
          ? "，初轮仅速读"
          : "";
    return `- ${name}（${probe.id}${tag}）：全文 papers/${pdf}`;
  });
  const batchRule =
    hits.length > 5
      ? [
          `本轮共 ${hits.length} 篇（>5 篇），必须分批处理（每批 4–5 篇读完立刻落盘更新，不要攒齐全部再写）；若派子 agent 读 PDF，每篇只返回 ≤400 字结构化抽取卡片（含关键数值、条件与页码），严禁把整篇全文原文回传主上下文。`,
        ]
      : [];
  return [
    `有 ${hits.length} 篇原来没有全文（notes/index.json 里 fulltextStatus 是 abstract-only 或 unavailable），现在项目根 papers/（$MESA_PAPERS_DIR）里有了：`,
    ...lines,
    "本轮是增量补读（范围与粒度以本条指令为准，优先覆盖 TASK.md 中的首轮全量要求；定稿输出如 endnote.docx/zotero.docx 与文献库同步不归本轮）。这一轮只补读这几篇，别的篇一字不动。先跑 `\"$MESA_PYTHON\" \"$MESA_LIT_RECORDS\" extract-text --keys <bibKeys> --out-dir .ccode/local/pdf-texts`（`$MESA_LIT_RECORDS` 为空时用技能目录里的 `scripts/lit_records.py`）抽取清洗后的纯文本（脚本自动跨 worktree 定位项目根/Zotero PDF、清除控制字符并自动检测 Supporting Information；精读只读清单，不跑 write）。",
    "若脚本报某篇为 `SI_ONLY`（仅 Supporting Information、正文仍缺），不要将 `fulltextStatus` 改为 `fulltext`（保持原状，并在 notes/index.json 对应条记 `\"supportingInfoOnly\": true` 与 `\"supportingInfoFile\": \"<脚本返回的 supportingInfoFile>\"` 免得后续拿同一份 SI 反复派单）；若引用 SI 中实测值，必须注明「来源：SI（正文仍缺）」。",
    "补读粒度（避免状态双轨）：① 综述（kind=review）或已有单篇笔记（notePath 非空）或用户/大纲明确点名的篇：在原笔记上续写（综述没有笔记的按技能新写），按全文补齐、改正各段，改了的注明「按全文改」，「标注」「译段」「我的想法」与用户手写内容原样保留；② 其余初轮仅速读的研究论文（skimmed=true 且 notePath 为空）：**不强行新建单篇八段笔记**，读全文后只更新 notes/skim.md（把「全文」改为「有」并补关键结论与代表图/表）、notes/extraction.md（补定量指标及全文页码）与 notes/index.json（只改 fulltextStatus=fulltext，保持 skimmed=true、notePath=\"\"）。",
    ...batchRule,
    "更新宽表（notes/skim.md / notes/extraction.md）优先用 `\"$MESA_PYTHON\" \"$MESA_LIT_RECORDS\" table --file <表> --get / --upsert` 按 @bibKey 精确读写（避免整份读大表和单元格未转义 `|` 拆列）；核对并补齐 references.bib 的题录字段；可写点清单受影响的在 notes/angles.md 补一句；notes/handoff.md 写作约束里这几篇「仅摘要 / 题录」的那条删掉，按全文改了结论、要下游照着写的，把那条约束改成新结论，不记补读经过。",
    "收尾运行 `\"$MESA_PYTHON\" \"$MESA_LIT_RECORDS\" validate` 一键核对 included.json / index.json / 来源 PDF / 宽表 / references.bib / handoff / angles 闭环，不再手写校验脚本。",
    KEEP_WORKING_CLAUSE,
  ].join("\n");
}

/** 跟进只看课题产物：Mesa 自己的过程文件、积累台账不算「上游新增」 */
export function followupFiles(files: string[]): string[] {
  return files.filter(
    (f) =>
      !f.startsWith(".ccode/") &&
      f !== "papers/reading-list.md" &&
      f !== "notes/inbox.md" &&
      !f.startsWith("papers/watch-"),
  );
}

const ID_CAP = 40;
const FILE_CAP = 30;

/** 开一轮前并进来的新内容，附在开场指令末尾（2026-11-06 流程贯通 §3）；没有就空串 */
export function latestNote(files: string[]): string {
  if (files.length === 0) return "";
  const shown = files.slice(0, FILE_CAP).map((f) => `- ${f}`);
  if (files.length > FILE_CAP) shown.push(`- …另有 ${files.length - FILE_CAP} 个`);
  return [
    "项目里有这一步还没用上的新内容，开始前已经并进本工作区（多是别的步骤保存进项目的，例如文献清单、笔记、大纲）：",
    ...shown,
    "跟本步有关的照着用，无关的不用管；本步已有的、用户确认过的内容不推翻。",
  ].join("\n");
}

/** 指令后面接上并入说明（没有就原样） */
export function withLatestNote(prompt: string, files: string[]): string {
  const note = latestNote(files);
  return note ? `${prompt}\n\n${note}` : prompt;
}

/** 检索后来排除的篇在精读这边怎么撤：索引、速读/抽取宽表、写作约束、可写点清单、引文库全撤；单篇笔记文件是读过的记录，留着不删 */
function droppedClause(ids: string[]): string {
  const shown = ids.slice(0, ID_CAP).join("、");
  const more = ids.length > ID_CAP ? ` 等 ${ids.length} 篇（以 papers/included.json 里 decision=excluded 为准）` : "";
  return (
    `检索那一步后来排除了 ${ids.length} 篇，精读这边还留着：${shown}${more}。这些篇不再进综述，清理范围一次到位：` +
    "① 从 notes/index.json 里删掉它们那几行；" +
    "② notes/skim.md 与 notes/extraction.md（若存在且有对应行）删掉它们那几行（可用 `\"$MESA_PYTHON\" \"$MESA_LIT_RECORDS\" table --file <表> --remove <bibKeys>`）；" +
    "③ notes/handoff.md 写作约束里提到它们的条目删掉或改写；" +
    "④ notes/angles.md 里拿它们当依据的句子改掉或删掉；" +
    "⑤ references.bib 里的条目由 `\"$MESA_PYTHON\" \"$MESA_LIT_RECORDS\" bib` 移出，它点名了哪些稿件还在引用这些键的，写进本步验收摘要交用户处理，本步不改稿件。" +
    "单篇笔记文件留着不删。"
  );
}

/** 稿子的先后：本步的稿只认离它最近的一份上游 */
const MANUSCRIPT_CHAIN = [
  /^manuscript\/revised-r\d+\.md$/,
  /^submission\/formatted\.md$/,
  /^manuscript\/[\w-]+-final\.md$/,
  /^manuscript\/(?:[\w-]+-)?draft\.md$/,
];

/** 稿子接稿子的步骤（初稿→定稿、定稿→投稿格式稿、上一版→返修稿）：上游稿改过时按句并进本步的稿 */
export function manuscriptMergePair(
  files: string[],
  artifacts: string[],
): { upstream: string; into: string } | null {
  const into = artifacts.find((p) => MANUSCRIPT_CHAIN.slice(0, 3).some((re) => re.test(p)));
  if (!into) return null;
  for (const re of MANUSCRIPT_CHAIN) {
    const upstream = files.find((p) => p !== into && re.test(p));
    if (upstream) return { upstream, into };
  }
  return null;
}

/** 上游这次具体改了哪几句。没有这几行，AI 会拿整份上游稿和本步的稿比，把本步改掉的旧说法整段搬回来；
 *  光写「别整段搬」或只给差异都拦不住（2026-12-25 同一起点三遍，每遍都丢约 20 句），所以稿子接稿子交给脚本按句并。 */
function followupDiffLines(
  files: string[],
  range?: { from?: string; to?: string },
  merge?: { upstream: string; into: string } | null,
): string[] {
  const sha = /^[0-9a-f]{7,64}$/;
  if (!range?.from || !range.to || !sha.test(range.from) || !sha.test(range.to)) return [];
  const [from, to] = [range.from.slice(0, 12), range.to.slice(0, 12)];
  const lines: string[] = [];
  if (merge) {
    const cmd = '"$MESA_PYTHON" "$MESA_LIT_RECORDS" merge-upstream';
    lines.push(
      `先跑 \`${cmd} --from ${from} --to ${to} --upstream ${merge.upstream} --into ${merge.into}\`：它按句把上游改动并进 ${merge.into}，本步改过的句子留着；两边都改过的列在 .ccode/local/merge-upstream.md，逐处写进本步现在的说法里，别拿 ${merge.upstream} 的段落去换。` +
        `稿子全部改完再跑 \`${cmd} --check\`，报出来的旧说法改到没有为止。`,
    );
  }
  const paths = files.length > 0 && files.length <= FILE_CAP ? ` -- ${files.map((f) => `"${f}"`).join(" ")}` : "";
  lines.push(
    `上游这次具体改了哪几句，用 \`git diff --word-diff ${from} ${to}${paths}\` 看，只跟这份差异；上游文件和本步产物之间的其他不同是本步自己改过的，不动。`,
  );
  return lines;
}

/** 跟进轮的开场指令。notesIds 非 null = 精读步：只给这些篇写笔记；否则按改动文件说。 */
export function followupPrompt(opts: {
  upstream: string;
  notesIds: string[] | null;
  /** 精读步：检索后来排除、精读这边还留着的篇（notesDroppedIds） */
  droppedIds?: string[];
  files: string[];
  /** 上游这次改动的起止提交（FollowupScopeDto）：有就让 AI 照差异改，不拿整份上游文件和本步产物比 */
  range?: { from?: string; to?: string };
  /** 上游稿与本步的稿（manuscriptMergePair）：有就按句并 */
  merge?: { upstream: string; into: string } | null;
  /** 这一类步骤回头时的做法（step-kind.ts ROUND_CLAUSE）；按改动文件跟进时接在后面 */
  clause?: string;
  /** 精读步：补文献单上点名「精读已有的」（chainTurns），和新纳入的一起做 */
  reads?: string[];
  /** 精读步：这次新纳入的是为大纲这几节补检来的（退回检索的单子从大纲发起，按大纲的节转回路②）：研究论文也直接精读 */
  sections?: string[];
  /** 精读步：同时新到了全文的篇目（一轮合办：跟进上游 + 顺带补读，省得单开两轮撞车） */
  catchUp?: { probe: CatchUpProbe; pdf: string }[];
}): string {
  // 定稿步的成品就是这些输出，稿子变了它们也得跟着重出；别的步骤才排除
  const outputs = opts.clause === ROUND_CLAUSE.final ? "" : "，定稿输出如 endnote.docx/zotero.docx 与文献库同步不归本轮";
  const head = `上游「${opts.upstream}」保存过新内容，本轮是增量跟进（范围与粒度以本条指令为准，优先覆盖 TASK.md 中的首轮全量要求${outputs}），只跟进新增/变动的部分，不重做整步。项目里的新内容已经并进本工作区。`;
  if (opts.notesIds) {
    const lines = [head];
    if (opts.notesIds.length > 0) {
      const shown = opts.notesIds.slice(0, ID_CAP).join("、");
      const more = opts.notesIds.length > ID_CAP ? ` 等 ${opts.notesIds.length} 篇（以 papers/included.json 为准）` : "";
      lines.push(
        `纳入清单里新加了 ${opts.notesIds.length} 篇，笔记索引里还没有：${shown}${more}。`,
        (opts.sections ?? []).length > 0
          ? [
              "这些篇是大纲为下面几节补检来的：",
              ...opts.sections!.map((t, i) => `${i + 1}. ${t}`),
              ...(opts.sections!.some((t) => !/^\s*§?\d/.test(t))
                ? ["上面没写节号的，按 papers/included.json 里这几篇的纳入理由和大纲判断它撑哪几节。"]
                : []),
              `只处理这些篇（先跑 \`"$MESA_PYTHON" "$MESA_LIT_RECORDS" pdfs\` 认 PDF）：综述写综述卡；研究论文也直接${FULL_NOTES_CLAUSE}` +
                "每篇在 notes/index.json 记 forSections（优先沿用 papers/included.json 那条的 forSections，没有的按上面哪几节写节号）。没全文的按摘要写并标「仅摘要·待全文」。",
            ].join("\n")
          : "只处理这些篇，写法照 TASK.md 与技能（先跑 `\"$MESA_PYTHON\" \"$MESA_LIT_RECORDS\" pdfs` 认 PDF）：任务书要研究论文只速读的，就在 notes/skim.md 补行；综述写综述卡。已有笔记和速读行一字不动。",
      );
    }
    const reads = opts.reads ?? [];
    if (reads.length > 0) {
      lines.push(
        "补文献单上还点名精读这些（和上面新纳入的一起做）：",
        ...reads.map((t, i) => `${i + 1}. ${t}`),
        `这几条点到的篇（或这些节下该精读的篇）${FULL_NOTES_CLAUSE}`,
      );
    }
    const dropped = opts.droppedIds ?? [];
    if (dropped.length > 0) lines.push(droppedClause(dropped));
    const catchUp = opts.catchUp ?? [];
    if (catchUp.length > 0) {
      lines.push("本轮顺带合办新到全文补读（同一轮完成，不必单开一轮）：", catchUpPrompt(catchUp));
    }
    lines.push(
      "收尾跑 `\"$MESA_PYTHON\" \"$MESA_LIT_RECORDS\" bib` 更新 references.bib，更新 notes/index.json 与 notes/handoff.md（只留现在仍成立的写作约束）" +
        (opts.notesIds.length > 0 || reads.length > 0 || catchUp.length > 0 ? "；有可写点清单的，新篇改变了哪个角度就在 notes/angles.md 里补一句" : "") +
        "，最后跑 `\"$MESA_PYTHON\" \"$MESA_LIT_RECORDS\" validate` 校验闭环。",
      KEEP_WORKING_CLAUSE,
    );
    return lines.join("\n");
  }
  const shown = opts.files.slice(0, FILE_CAP).map((f) => `- ${f}`);
  if (opts.files.length > FILE_CAP) shown.push(`- …另有 ${opts.files.length - FILE_CAP} 个`);
  return [
    head,
    "这些文件在本步上次保存之后改过：",
    ...shown,
    ...followupDiffLines(opts.files, opts.range, opts.merge),
    "先读这些改动，只修改受它们影响的部分；本轮之前没做完的（还没问完的问、没写的节）照 TASK.md 接着做；用户确认过的内容不推翻。在本步主要产物末尾追加「## 本轮改了什么」一节，逐条写改了哪里、因为上游哪处变化；产物是要渲染成 PDF 或 Word 的稿件时，这一节写进 manuscript/section-status.md 或 changelog.md，不进正文。",
    ...(opts.clause ? [opts.clause] : []),
    KEEP_WORKING_CLAUSE,
  ].join("\n");
}

/** 跟进确认框里的一句规模话 */
export function followupScale(opts: {
  upstream: string;
  notesIds: string[] | null;
  droppedIds?: string[];
  files: string[];
  reads?: string[];
  sections?: string[];
  catchUpCount?: number;
}): string {
  if (opts.notesIds) {
    const n = opts.notesIds.length;
    const d = opts.droppedIds?.length ?? 0;
    const r = opts.reads?.length ?? 0;
    const c = opts.catchUpCount ?? 0;
    if (n === 0 && d === 0 && r === 0 && c === 0) return "";
    const parts = [
      n > 0
        ? (opts.sections?.length ?? 0) > 0
          ? `新纳入 ${n} 篇是为大纲补检来的，AI 把它们都写成完整笔记，已有笔记和速读行不动`
          : `新纳入 ${n} 篇，AI 只处理这 ${n} 篇（按任务书精读或补速读行），已有笔记和速读行不动、只速读过的不顺带精读`
        : "",
      r > 0 ? `补文献单上点名精读 ${r} 条，写成完整笔记` : "",
      d > 0 ? `后来排除 ${d} 篇，AI 把它们从交棒的写作约束、可写点清单、索引和引文库里撤掉，笔记留着` : "",
      c > 0 ? `同时顺带补读新到的 ${c} 篇全文（合在同一轮完成）` : "",
    ].filter(Boolean);
    return `「${opts.upstream}」有更新：${parts.join("；")}。`;
  }
  return opts.files.length > 0
    ? `「${opts.upstream}」有更新：项目里 ${opts.files.length} 个文件在这一步上次保存之后改过，AI 只改受影响的部分。`
    : "";
}

/** 跟进确认框（确认框文案要短，design-system.md）：问句标题 + 一两句后果。并入、恢复这类机制不写；
 *  上一轮没保存时只写「一起评审、不能只退回一轮」这个后果（2026-11-10 用户：弹窗文案尽可能简洁） */
export function followupConfirmText(opts: {
  notesIds: string[] | null;
  droppedIds?: string[];
  files: string[];
  unsaved: boolean;
  reads?: string[];
  catchUpKeys?: string[];
}): string {
  const n = opts.notesIds?.length ?? 0;
  const d = opts.notesIds ? (opts.droppedIds?.length ?? 0) : 0;
  const r = opts.notesIds ? (opts.reads?.length ?? 0) : 0;
  const c = opts.notesIds ? (opts.catchUpKeys?.length ?? 0) : 0;
  const body =
    n > 0 && d > 0
      ? `跟进新纳入的 ${n} 篇、撤下后来排除的 ${d} 篇？\n\nAI 只读新纳入的，排除的从写作约束和引文库撤掉，已有笔记不动。`
      : n > 0
        ? `跟进新纳入的 ${n} 篇？\n\nAI 只读这 ${n} 篇，已有笔记不动。`
        : d > 0
          ? `撤下后来排除的 ${d} 篇？\n\nAI 把它们从写作约束和引文库撤掉，笔记留着。`
          : r > 0
            ? `精读补文献单上点名的 ${r} 条？\n\nAI 把这几条写成完整笔记，已有笔记不动。`
            : `跟进上游改过的 ${opts.files.length} 个文件？\n\nAI 只改受影响的部分。`;
  let head = r > 0 && (n > 0 || d > 0) ? `${body}\n\n补文献单上点名精读的 ${r} 条也一起做，写成完整笔记。` : body;
  if (c > 0) {
    const shown = opts.catchUpKeys!.slice(0, 4).join("、") + (c > 4 ? ` 等 ${c} 篇` : "");
    head += `\n\n同时顺带补读新到的 ${c} 篇全文（${shown}），合在同一轮完成。`;
  }
  return opts.unsaved ? `${head}\n\n注意：上一轮还没保存，两轮会一起评审，不能只退回其中一轮。` : head;
}

/** 补读确认框：问句标题 + 哪几篇；待评审（未保存）态一并提示两轮一起评审 */
export function catchUpConfirmText(
  names: string[],
  opts?: { unsaved?: boolean; stepName?: string },
): string {
  const head = opts?.stepName
    ? `在「${opts.stepName}」里补读 ${names.length} 篇新到的全文？`
    : `补读 ${names.length} 篇新到的全文？`;
  const body = `${head}\n\nAI 在原笔记上续写：${names.join("、")}。别的篇不动。`;
  return opts?.unsaved
    ? `${body}\n\n注意：精读步上一轮还没保存，补读完成后两轮会一起评审。`
    : body;
}

export function roundCauseLabel(cause: RoundCause): string {
  switch (cause) {
    case "first":
      return "首轮";
    case "rework":
      return "退回补料";
    case "followup":
      return "跟进更新";
    case "fresh":
      return "新开一轮";
    case "manual":
      return "接着改";
    case "comments":
      return "处理批注";
    case "catchup":
      return "补读全文";
    case "inbox":
      return "处理待办";
  }
}

/** 可退回的上游：本步之前、有工作区名的步骤，近的在前（默认上一步） */
export function reworkTargets<T extends { name: string; workspaceName?: string | null }>(
  steps: T[],
  index: number,
): T[] {
  return steps
    .slice(0, Math.max(0, index))
    .filter((s) => !!s.workspaceName)
    .reverse();
}

/** 「11-05 14:03」：轮次列表的时间（本地时区） */
export function roundTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const p = (n: number) => String(n).padStart(2, "0");
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

/** 大纲「## 覆盖检查」里还没处理的薄节 → 补料单预填（综述回路三期 §9.3）。
 *  建议写「补检：…」的退回检索、「补读：…」的退回精读；别的写法归 other，交人选。 */
export interface CoverageDraft {
  target: "search" | "read" | "other";
  topic: string;
  reason: string;
}

/** 篇数格里只取数：AI 常把键列进括号（「3（@a @b @c）」），整格搬进原因会把补料单的「为什么」撑成一大段（2026-11-11 HER） */
function countCell(cell: string): string {
  const n = cell.match(/^\s*(\d+)/);
  return n ? n[1] : cell.replace(/[（(][^）)]*[）)]/g, "").trim();
}

export function coverageReworkDrafts(outlineText: string): CoverageDraft[] {
  const rows = sectionTableRows(outlineText, "覆盖检查") ?? [];
  const out: CoverageDraft[] = [];
  for (const row of rows) {
    const [section = "", body = "", hint = "", latest = "", verdict = "", advice = ""] = row;
    if (!/^薄/.test(verdict) || /不补/.test(verdict)) continue;
    // 冒号可省：HER 大纲实测写成「补读同 4.3/5.2（不重复计）」，不认就掉进「归不到」让人另选
    const m = advice.match(/^(补检|补读)\s*[：:]?\s*(.*)$/);
    const target = m ? (m[1] === "补检" ? "search" : "read") : "other";
    const what = (m ? m[2] : advice).trim();
    out.push({
      target,
      topic: `${section}${what ? `：${what}` : ""}`,
      reason: `覆盖检查：这一节可写正文 ${countCell(body) || "?"} 篇、仅线索 ${countCell(hint) || "?"} 篇，最新一篇 ${latest || "?"}`,
    });
  }
  return out;
}

/** 预填按退回目标分组：主题一行一条；一节时原因写它的篇数，几节时只列是哪几节（各节篇数在大纲表里，补料单上写一句就够） */
export function groupCoverageDrafts(drafts: CoverageDraft[], target: CoverageDraft["target"]): { topics: string; reason: string } | null {
  const picked = drafts.filter((d) => d.target === target);
  if (picked.length === 0) return null;
  return {
    topics: picked.map((d) => d.topic).join("\n"),
    reason:
      picked.length === 1
        ? picked[0].reason
        : `大纲覆盖检查里这 ${picked.length} 节是薄的：${picked.map((d) => d.topic.split("：")[0].match(/^[\d.]+/)?.[0] ?? d.topic.split("：")[0]).join("、")}`,
  };
}

/** 归不到任何退回目标的薄节（建议没写「补检」「补读」，或对应的上游步骤不存在）：不能悄悄丢掉，
 *  补料单上单列一块让人自己决定退回哪一步（2026-11-05 排查）。一条一行：「节：建议（原因）」 */
export function unplacedCoverageDrafts(drafts: CoverageDraft[], has: { search: boolean; read: boolean }): string[] {
  return drafts
    .filter((d) => d.target === "other" || (d.target === "search" && !has.search) || (d.target === "read" && !has.read))
    .map((d) => `${d.topic}（${d.reason.replace(/^覆盖检查：/, "")}）`);
}

/** 回路进行中「下一步去哪」（2026-11-05，用户反馈「跑完一个节点就不会弄了」）：流程进度条上方一行。
 *  ① 前面某步在补一轮（进行中 / 待评审 / 有冲突），后面已有做完或停在半途等补料的步骤 → 先把它做完、评审保存；
 *  ② 否则第一个「已完成或待评审、且上游又保存过」的步骤 → 去那一步点「跟进更新」。
 *  都不是返回 null。只认状态，不认模板。 */
export function loopHint(
  steps: { name: string }[],
  statuses: { key: string; staleUpstream?: string | null }[],
): { index: number; text: string } | null {
  let lastReached = -1;
  for (let i = statuses.length - 1; i >= 0; i--) {
    const k = statuses[i]?.key;
    if (k === "done" || k === "review" || k === "active" || k === "blocked") {
      lastReached = i;
      break;
    }
  }
  for (let i = 0; i < lastReached; i++) {
    const key = statuses[i]?.key;
    if (key === "active" || key === "review" || key === "blocked") {
      const name = steps[i]?.name ?? "";
      const what =
        key === "review"
          ? "这一轮做完了，去评审、保存进项目"
          : key === "blocked"
            ? "有冲突要先处理"
            : "正在补一轮，做完去评审、保存进项目";
      return { index: i, text: `回头补的这一轮在「${name}」：${what}；保存后，后面的步骤会显示「待跟进」，再依次去跟进。` };
    }
  }
  const i = statuses.findIndex((s) => (s.key === "done" || s.key === "review") && !!s.staleUpstream);
  if (i >= 0) {
    const name = steps[i]?.name ?? "";
    return { index: i, text: `「${statuses[i].staleUpstream}」有更新：下一步到「${name}」点「跟进更新」。` };
  }
  return null;
}

/**
 * 更新检索的入口（2026-11-07 科研流程补全 §2；2026-12-25 放宽）：检索那一步已保存、隔了 days 天没再保存时，返回它与保存时间。
 * 定稿还没保存过的按 14 天提醒；一个课题会做好几个月、定稿后也会回来更新，所以精读、大纲、写作和已保存的定稿隔 60 天也给。
 * 检索那一步正在补（没处于已完成）时不提示。纯逻辑。
 */
export function searchRefreshHint(
  steps: readonly { name: string }[],
  kinds: readonly string[],
  keys: readonly (string | undefined)[],
  savedAt: (name: string) => string | null,
  focusIndex: number,
  now: number,
): { step: string; savedAt: string; days: number } | null {
  if (!["notes", "outline", "writing", "final"].includes(kinds[focusIndex] ?? "")) return null;
  const days = kinds[focusIndex] === "final" && keys[focusIndex] !== "done" ? 14 : 60;
  const i = kinds.findIndex((k, idx) => k === "search" && idx < focusIndex);
  if (i < 0 || keys[i] !== "done") return null;
  const saved = savedAt(steps[i].name);
  if (!saved) return null;
  const age = Math.floor((now - Date.parse(saved)) / 86_400_000);
  return age >= days ? { step: steps[i].name, savedAt: saved, days: age } : null;
}

/** 更新检索的补料单预填 */
export function searchRefreshDraft(savedAt: string): { topics: string; reason: string } {
  const d = new Date(savedAt);
  const day = Number.isNaN(d.getTime()) ? savedAt.slice(0, 10) : `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  return {
    topics: `更新检索：${day} 以来新发表的文献（按 papers/screening.md 检索日志里的原检索式与纳入标准，只补这段时间的）\n带上雷达积累：我攒下的、清单里还没有的一起判`,
    reason: "补上上次检索以后新发表的工作",
  };
}

// ===== 导师 / 合作者意见回流（2026-11-07 科研流程补全 §4） =====

/** 导入 Word 批注后处理意见那一轮的开场话：清单原路径写进去，AI 逐条填类别 / 去向 / 处理；上游的事不自己改 */
export function commentsPrompt(relPath: string, count: number, date: string): string {
  return [
    `这是一轮处理意见：我导入了 ${count} 条 Word 批注（导师 / 合作者的），清单在 ${relPath}（每行：编号 / 批注人 / 原文 / 意见 / 类别 / 去向 / 处理）。`,
    "先读 TASK.md 的完成标准和决策暂停策略，它们照旧有效。逐条处理：",
    "1. 填「类别」：改文字 / 补分析 / 补文献 / 改结构 / 要讨论。",
    "2. 本步能改的：「去向」写「本步」，直接改稿，「处理」写改在哪一节哪一段；不采纳的也写「本步」，「处理」写有依据的理由。",
    "3. 要前面步骤做的（补检索、补读、补算、改大纲 / 设计 / 清洗规则）：「去向」写「退回：步骤名」（步骤名照流程线上的原名），「处理」写要补 / 改什么；不自己改上游交的文件，Mesa 会按这一列预填退回单。",
    "4. 「要讨论」的写进人工请求问用户，不替用户拍板；用户确认过的内容不推翻。",
    `全部过完，在本步主要报告末尾追加「## 意见处理（${date}）」：几条已改、几条待退回（退到哪几步）、几条要讨论、几条不采纳。`,
    KEEP_WORKING_CLAUSE,
  ].join("\n");
}

/** 意见清单里「去向」写了「退回：步骤名」的行，按退回目标归成补料单预填（targets：可退回的步骤名）。
 *  表头列是 docx_comments.rs render_sheet 的契约：编号 / 批注人 / 原文 / 意见 / 类别 / 去向 / 处理 */
export function commentReworkDrafts(sheet: string, targets: readonly string[]): Record<string, { topics: string; reason: string }> {
  const out: Record<string, { ids: string[]; topics: string[] }> = {};
  for (const line of sheet.split(/\r?\n/)) {
    const t = line.trim();
    if (!t.startsWith("|")) continue;
    const cells = t.replace(/^\|/, "").replace(/\|$/, "").split("|").map((c) => c.trim());
    if (cells.length < 7 || !/^C\d+$/.test(cells[0])) continue;
    const m = cells[5].match(/^退回[:：]\s*(.+)$/);
    if (!m) continue;
    const name = m[1].replace(/[「」]/g, "").trim();
    const target = targets.find((x) => x === name) ?? targets.find((x) => name.includes(x) || x.includes(name));
    if (!target) continue;
    const what = cells[6] || cells[3];
    (out[target] ??= { ids: [], topics: [] }).ids.push(cells[0]);
    out[target].topics.push(`${cells[0]} ${what}`.slice(0, 200));
  }
  return Object.fromEntries(
    Object.entries(out).map(([k, v]) => [k, { topics: v.topics.join("\n"), reason: `导师 / 合作者意见 ${v.ids.join("、")} 要前面这一步补或改` }]),
  );
}

// ===== 补文献弹窗大纲速览与待读全文候选（2026-11-22：不用凭记忆回想大纲章节或 @bibKey） =====

export interface OutlineChapterChoice {
  /** 节号，如 "2" 或 "3.2" */
  num: string;
  /** 完整标题，如 "2. 研究对象定界与证据分级" */
  label: string;
  /** 一级章 (2) 或二级小节 (3) */
  level: 2 | 3;
  /** 覆盖检查表对应行的可写/线索篇数、最新年份与判断（若有） */
  writable?: number | null;
  hint?: number | null;
  latest?: string;
  verdict?: string;
}

export interface PendingFulltextChoice {
  bibKey: string;
  author: string;
  year: string;
  venue: string;
  title: string;
}

const OUTLINE_META_HEADING_RE = /(?:覆盖检查|框架推演|证据综合|定框架记录|验收摘要|本轮改了什么|参考文献|核心论断|论断定义)/;

function cleanInlineMd(s: string): string {
  return s
    .replace(/<\/?(?:sub|sup|i|b|em|strong)>/gi, "")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
}

function firstAuthorSurname(raw: unknown): string {
  const first = Array.isArray(raw) ? raw[0] : typeof raw === "string" ? raw.split(/\s+and\s+|;/i)[0] : "";
  if (typeof first !== "string") return "";
  const t = first.trim();
  if (!t) return "";
  if (t.includes(",")) return t.split(",")[0].trim();
  const parts = t.split(/\s+/);
  return parts[parts.length - 1] ?? t;
}

function parseCountCell(cell: string | undefined): number | null {
  const m = (cell ?? "").trim().match(/^(\d+)/);
  return m ? Number(m[1]) : null;
}

/** 从 outline.md 抽出带编号的一级章与二级小节，并拼上「## 覆盖检查」里的篇数与判断，供补文献弹窗左栏点选 */
export function parseOutlineChaptersForRework(outline: string): OutlineChapterChoice[] {
  const covByNum = new Map<string, { writable: number | null; hint: number | null; latest: string; verdict: string }>();
  for (const row of sectionTableRows(outline, "覆盖检查") ?? []) {
    const label = (row[0] ?? "").trim();
    const m = label.match(/^(?:第\s*)?(\d+(?:\.\d+)*)/);
    if (!m) continue;
    covByNum.set(m[1], {
      writable: parseCountCell(row[1]),
      hint: parseCountCell(row[2]),
      latest: (row[3] ?? "").trim(),
      verdict: (row[4] ?? "").trim(),
    });
  }
  const out: OutlineChapterChoice[] = [];
  let inFence = false;
  for (const raw of outline.split(/\r?\n/)) {
    if (/^\s*(```|~~~)/.test(raw)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const hm = raw.match(/^(#{2,3})\s+(.+?)\s*$/);
    if (!hm) continue;
    const level = hm[1].length as 2 | 3;
    const title = cleanInlineMd(hm[2].replace(/\s+#+$/, ""));
    if (OUTLINE_META_HEADING_RE.test(title)) continue;
    const nm = title.match(/^(?:第\s*)?(\d+(?:\.\d+)*)(?:\s*章|[.、\s]|$)/);
    if (!nm) continue;
    const num = nm[1];
    const cov = covByNum.get(num);
    out.push({
      num,
      label: title,
      level,
      ...(cov ? cov : {}),
    });
  }
  return out;
}

/** 从 notes/index.json（可选拼 papers/included.json 的作者、年份、期刊与标题）抽出已有全文、尚未精读的篇，供补文献弹窗人类可读列表点选 */
export function parsePendingFulltextForRework(indexJson: string, includedJson?: string | null): PendingFulltextChoice[] {
  let idx: unknown[] | null = null;
  try {
    idx = extractRecordsArray(JSON.parse(indexJson));
  } catch {
    return [];
  }
  if (!idx) return [];
  const metaByKey = new Map<string, { author: string; year: string; venue: string; title: string }>();
  if (includedJson) {
    try {
      const inc = extractRecordsArray(JSON.parse(includedJson));
      for (const row of inc ?? []) {
        const r = row as Record<string, unknown>;
        const id = typeof r.id === "string" ? r.id.trim().toLowerCase() : "";
        const bk = typeof r.bibKey === "string" ? r.bibKey.trim().toLowerCase() : "";
        const author = firstAuthorSurname(r.authors ?? r.author);
        const year = r.year != null ? String(r.year).trim() : "";
        const venue = cleanInlineMd(
          typeof r.journalAbbreviation === "string" && r.journalAbbreviation.trim()
            ? r.journalAbbreviation
            : typeof r.venue === "string"
              ? r.venue
              : "",
        );
        const title = cleanInlineMd(typeof r.title === "string" ? r.title : "");
        const rec = { author, year, venue, title };
        if (id) metaByKey.set(id, rec);
        if (bk) metaByKey.set(bk, rec);
      }
    } catch {
      /* 忽略题录解析异常 */
    }
  }
  const out: PendingFulltextChoice[] = [];
  const seen = new Set<string>();
  for (const row of idx) {
    const r = row as Record<string, unknown>;
    const bk = typeof r.bibKey === "string" ? r.bibKey.trim() : "";
    if (!bk || seen.has(bk.toLowerCase())) continue;
    const ft = typeof r.fulltextStatus === "string" ? r.fulltextStatus.trim().toLowerCase() : "";
    const rev = typeof r.reviewStatus === "string" ? r.reviewStatus.trim().toLowerCase() : "";
    if (ft !== "fulltext") continue;
    if (rev === "reviewed" || rev === "done" || rev === "completed") continue;
    seen.add(bk.toLowerCase());
    const id = typeof r.id === "string" ? r.id.trim().toLowerCase() : "";
    const meta = metaByKey.get(bk.toLowerCase()) ?? (id ? metaByKey.get(id) : undefined);
    out.push({
      bibKey: bk,
      author: meta?.author ?? "",
      year: meta?.year ?? "",
      venue: meta?.venue ?? "",
      title: meta?.title ?? "",
    });
  }
  return out;
}
