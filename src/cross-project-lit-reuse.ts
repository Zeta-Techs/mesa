/**
 * 跨项目找回分层搜索、慢查询防串项目门禁、查看零自动附带与跨项目文献题录复用纯逻辑（R34 / V34A / V34B）。
 */
import { pathKey, pathWithin, samePath } from "./path-utils.ts";

export type SearchProjectScope = "current_project" | "all_projects";

export type WorkspaceSearchSourceKind =
  | "decision"
  | "chat_title"
  | "project"
  | "chat_body"
  | "file"
  | "annotation"
  | "evidence";

export interface WorkspaceSearchCandidate {
  id: string;
  kind: WorkspaceSearchSourceKind;
  projectRoot: string;
  projectName: string;
  title: string;
  snippet?: string | null;
  updatedAt?: string | null;
  actionLabel?: string;
}

export interface TieredWorkspaceSearchInput {
  query: string;
  currentProjectRoot?: string | null;
  scope: SearchProjectScope;
  /** 是否按需展开正文、文件、批注与证据层（默认先查当前项目决定与标题） */
  includeDeepContent?: boolean;
  /** 排除的私密目录清单 */
  excludedPrivatePaths?: readonly string[];
  /** 后台尚未建完索引的对话条数 */
  pendingSessionIndexCount?: number;
  /** 某类索引尚未建立的名称（如 "文件全文索引"） */
  unbuiltScopes?: readonly string[];
  candidates: readonly WorkspaceSearchCandidate[];
  isWindows?: boolean;
}

export interface RankedWorkspaceSearchHit extends WorkspaceSearchCandidate {
  tier: 1 | 2;
  inCurrentProject: boolean;
  canSelectForCrossProjectImport: boolean;
}

export interface TieredWorkspaceSearchResult {
  hits: RankedWorkspaceSearchHit[];
  unindexedScopes: string[];
  deepContentExpanded: boolean;
}

function queryTokens(query: string): string[] {
  return query
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);
}

function isTierOneKind(kind: WorkspaceSearchSourceKind): boolean {
  return kind === "decision" || kind === "chat_title" || kind === "project";
}

function tierKindOrder(kind: WorkspaceSearchSourceKind): number {
  switch (kind) {
    case "decision":
      return 0;
    case "chat_title":
      return 1;
    case "project":
      return 2;
    case "evidence":
      return 3;
    case "chat_body":
      return 4;
    case "file":
      return 5;
    case "annotation":
      return 6;
  }
}

/**
 * 分层检索工作现场：
 * 1. 默认先在当前项目查已确认决定与标题（tier 1），再按需查对话正文、文件、批注与证据（tier 2）；
 * 2. `scope === "current_project"` 时严禁混入其他项目材料；切到 `"all_projects"` 后当前项目仍排在前，且才允许跨项目选用材料；
 * 3. 私密目录（`excludedPrivatePaths`）一律排除；未建完索引的范围如实列入 `unindexedScopes`。
 */
export function tieredWorkspaceSearch(
  input: TieredWorkspaceSearchInput,
): TieredWorkspaceSearchResult {
  const isWindows = input.isWindows ?? false;
  const tokens = queryTokens(input.query);
  const includeDeep = Boolean(input.includeDeepContent);
  const excluded = input.excludedPrivatePaths ?? [];
  const curRoot = input.currentProjectRoot?.trim() || null;

  const unindexedScopes: string[] = [];
  if (!includeDeep) {
    unindexedScopes.push("对话正文、文件、批注与核验证据（可按需展开搜索）");
  }
  if ((input.pendingSessionIndexCount ?? 0) > 0) {
    unindexedScopes.push(`还有 ${input.pendingSessionIndexCount} 段对话正在建立正文索引`);
  }
  for (const s of input.unbuiltScopes ?? []) {
    if (s.trim()) unindexedScopes.push(s.trim());
  }

  if (tokens.length === 0) {
    return { hits: [], unindexedScopes, deepContentExpanded: includeDeep };
  }

  const matched: RankedWorkspaceSearchHit[] = [];
  for (const c of input.candidates) {
    if (excluded.some((priv) => priv && pathWithin(c.projectRoot, priv, isWindows))) {
      continue;
    }
    const inCurrent = Boolean(curRoot && samePath(c.projectRoot, curRoot, isWindows));
    if (input.scope === "current_project" && curRoot && !inCurrent) {
      continue;
    }
    const tier: 1 | 2 = isTierOneKind(c.kind) ? 1 : 2;
    if (tier === 2 && !includeDeep) continue;

    const hay = `${c.title}\n${c.snippet ?? ""}\n${c.projectName}`.toLowerCase();
    if (!tokens.every((t) => hay.includes(t))) continue;

    matched.push({
      ...c,
      tier,
      inCurrentProject: inCurrent,
      canSelectForCrossProjectImport: input.scope === "all_projects" && !inCurrent,
    });
  }

  matched.sort((a, b) => {
    if (a.inCurrentProject !== b.inCurrentProject) return a.inCurrentProject ? -1 : 1;
    if (a.tier !== b.tier) return a.tier - b.tier;
    const ko = tierKindOrder(a.kind) - tierKindOrder(b.kind);
    if (ko !== 0) return ko;
    return (b.updatedAt ?? "").localeCompare(a.updatedAt ?? "");
  });

  return {
    hits: matched,
    unindexedScopes,
    deepContentExpanded: includeDeep,
  };
}

export interface ScopedQueryTicket {
  seq: number;
  projectScopeKey: string;
  query: string;
}

export interface ProjectScopedQueryGate {
  issue(projectRoot: string | null | undefined, scope: SearchProjectScope, query: string): ScopedQueryTicket;
  accept(
    ticket: ScopedQueryTicket,
    currentProjectRoot: string | null | undefined,
    currentScope: SearchProjectScope,
    currentQuery: string,
  ): { accepted: boolean; reason?: "project_switched" | "query_changed" | "stale_generation" };
}

/**
 * 异步检索代次与项目身份门禁（V34B）：
 * 切换项目、切换搜索范围或输入新词后，旧的慢返回一律丢弃，绝不串入新项目结果列表。
 */
export function createProjectScopedQueryGate(isWindows = false): ProjectScopedQueryGate {
  let latestSeq = 0;
  let latestScopeKey = "";
  let latestQuery = "";

  const makeScopeKey = (root: string | null | undefined, scope: SearchProjectScope) =>
    `${scope}::${root ? pathKey(root, isWindows) : "__none__"}`;

  return {
    issue(projectRoot, scope, query) {
      latestSeq += 1;
      latestScopeKey = makeScopeKey(projectRoot, scope);
      latestQuery = query.trim();
      return {
        seq: latestSeq,
        projectScopeKey: latestScopeKey,
        query: latestQuery,
      };
    },
    accept(ticket, currentProjectRoot, currentScope, currentQuery) {
      const curScopeKey = makeScopeKey(currentProjectRoot, currentScope);
      if (ticket.projectScopeKey !== curScopeKey) {
        return { accepted: false, reason: "project_switched" };
      }
      if (ticket.query !== currentQuery.trim()) {
        return { accepted: false, reason: "query_changed" };
      }
      if (ticket.seq !== latestSeq) {
        return { accepted: false, reason: "stale_generation" };
      }
      return { accepted: true };
    },
  };
}

/**
 * 点开查看跨项目或本项目检索结果时的副作用守卫（V34B）：
 * 「查看」只打开原对象定位阅读，绝不自动发送给模型，也绝不把原项目内容塞进当前输入框草稿或附件。
 */
export function openSearchHitForViewing<TDraft>(
  hit: Pick<WorkspaceSearchCandidate, "id" | "projectRoot" | "kind">,
  activeComposerDraft: TDraft,
): {
  mode: "view_only";
  targetId: string;
  targetProjectRoot: string;
  sentToModel: false;
  attachedToComposer: false;
  composerDraftAfter: TDraft;
} {
  return {
    mode: "view_only",
    targetId: hit.id,
    targetProjectRoot: hit.projectRoot,
    sentToModel: false,
    attachedToComposer: false,
    composerDraftAfter: activeComposerDraft,
  };
}

// ===== 跨项目文献身份识别、预印本关联与默认仅题录复用 =====

export type PaperVersionKind = "published" | "preprint";
export type PaperEditorialNotice = "corrected" | "retracted" | null;

export interface CrossProjectPaperRecord {
  recordId: string;
  projectRoot?: string;
  projectName: string;
  title: string;
  authorsYear?: string;
  venue?: string;
  doiOrLink?: string;
  /** 有明确依据的关联预印本标识（如 arXiv ID 或预印本 DOI） */
  preprintIdOrDoi?: string | null;
  /** 有明确依据的关联正式发表 DOI */
  publishedDoi?: string | null;
  /** 有明确依据的更正或撤稿标记 */
  editorialNotice?: PaperEditorialNotice;
  hasNote?: boolean;
  hasFullTextPdf?: boolean;
  hasVerifiedExcerpts?: boolean;
}

export interface NormalizedCrossProjectPaper extends CrossProjectPaperRecord {
  canonicalDoi: string | null;
  arxivId: string | null;
  versionKind: PaperVersionKind;
  normalizedTitle: string;
}

export interface PreprintPublishedRelation {
  preprintRecordId: string;
  preprintIdentifier: string;
  publishedRecordId: string;
  publishedDoi: string;
  evidence: string;
}

export interface PaperWorkCluster {
  clusterId: string;
  title: string;
  preferredVersion: NormalizedCrossProjectPaper;
  versions: NormalizedCrossProjectPaper[];
  projects: string[];
  preprintRelation: PreprintPublishedRelation | null;
  editorialNotice: PaperEditorialNotice;
  /** 存在题名相同但因 DOI 不同而被拆开的兄弟簇标记 */
  disambiguatedByDoi: boolean;
}

export function normalizePaperTitleForMatch(title: string): string {
  return title
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fff]+/g, "");
}

/** 提取规范化小写 DOI（`10.xxxx/...`），剔除 URL 前缀与末尾标点 */
export function normalizeCanonicalDoi(raw: string | null | undefined): string | null {
  if (!raw) return null;
  let t = raw.trim();
  if (!t || t === "待补") return null;
  t = t
    .replace(/^https?:\/\/(?:dx\.)?doi\.org\//i, "")
    .replace(/^doi:\s*/i, "")
    .trim()
    .replace(/[.,;)\]}]+$/, "");
  const m = /(10\.\d{4,9}\/[^\s"<>]+)$/i.exec(t);
  const candidate = (m ? m[1] : t).replace(/[.,;)\]}]+$/, "").toLowerCase();
  const slash = candidate.indexOf("/");
  if (slash <= 3 || !candidate.startsWith("10.")) return null;
  const registrant = candidate.slice(3, slash);
  if (!/^\d+$/.test(registrant) || slash === candidate.length - 1) return null;
  return candidate;
}

/** 提取规范化 arXiv 主标识（去版本号 `v1`/`v2` 以便匹配同一预印本链路） */
export function extractArxivId(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const s = raw.trim();
  if (!s) return null;
  const fromDoi = /10\.48550\/arxiv\.(\d{4}\.\d{4,5})(?:v\d+)?/i.exec(s);
  if (fromDoi) return fromDoi[1].toLowerCase();
  const fromPrefix = /arxiv[:/]+(?:abs\/|pdf\/)?(\d{4}\.\d{4,5})(?:v\d+)?/i.exec(s);
  if (fromPrefix) return fromPrefix[1].toLowerCase();
  if (/^\d{4}\.\d{4,5}(?:v\d+)?$/i.test(s)) {
    return s.replace(/v\d+$/i, "").toLowerCase();
  }
  return null;
}

export function detectPaperVersionKind(input: {
  canonicalDoi: string | null;
  arxivId: string | null;
  venue?: string | null;
}): PaperVersionKind {
  const doi = input.canonicalDoi ?? "";
  const venue = (input.venue ?? "").toLowerCase();
  if (
    Boolean(input.arxivId && (!doi || doi.startsWith("10.48550/arxiv."))) ||
    doi.startsWith("10.48550/arxiv.") ||
    doi.startsWith("10.1101/") ||
    doi.startsWith("10.26434/") ||
    doi.startsWith("10.21203/") ||
    /\b(arxiv|biorxiv|medrxiv|chemrxiv|preprint|预印本)\b/i.test(venue)
  ) {
    return "preprint";
  }
  return "published";
}

function normalizePaperRecord(rec: CrossProjectPaperRecord): NormalizedCrossProjectPaper {
  const canonicalDoi = normalizeCanonicalDoi(rec.doiOrLink);
  const arxivId = extractArxivId(rec.doiOrLink) ?? extractArxivId(rec.preprintIdOrDoi);
  const versionKind = detectPaperVersionKind({
    canonicalDoi,
    arxivId,
    venue: rec.venue,
  });
  return {
    ...rec,
    canonicalDoi,
    arxivId,
    versionKind,
    normalizedTitle: normalizePaperTitleForMatch(rec.title),
  };
}

function hasExplicitPreprintEvidence(
  a: NormalizedCrossProjectPaper,
  b: NormalizedCrossProjectPaper,
): { preprint: NormalizedCrossProjectPaper; published: NormalizedCrossProjectPaper; evidence: string } | null {
  const checkOrdered = (
    pre: NormalizedCrossProjectPaper,
    pub: NormalizedCrossProjectPaper,
  ): string | null => {
    if (pre.versionKind !== "preprint" || pub.versionKind !== "published") return null;
    const pubPreDoi = normalizeCanonicalDoi(pub.preprintIdOrDoi);
    const pubPreArxiv = extractArxivId(pub.preprintIdOrDoi);
    const prePubDoi = normalizeCanonicalDoi(pre.publishedDoi);
    if (pubPreDoi && pre.canonicalDoi && pubPreDoi === pre.canonicalDoi) {
      return `正式版记录声明关联预印本 DOI ${pre.canonicalDoi}`;
    }
    if (pubPreArxiv && pre.arxivId && pubPreArxiv === pre.arxivId) {
      return `正式版记录声明关联 arXiv:${pre.arxivId}`;
    }
    if (prePubDoi && pub.canonicalDoi && prePubDoi === pub.canonicalDoi) {
      return `预印本记录声明正式发表 DOI ${pub.canonicalDoi}`;
    }
    return null;
  };

  const forward = checkOrdered(a, b);
  if (forward) return { preprint: a, published: b, evidence: forward };
  const backward = checkOrdered(b, a);
  if (backward) return { preprint: b, published: a, evidence: backward };
  return null;
}

/**
 * 聚合跨项目文献条目：
 * - 优先按可靠标识（规范 DOI / 同一 arXiv ID）归并；
 * - 题名相同但 DOI 不同且无明确预印本—正式版关联依据的两篇论文严禁合并（`disambiguatedByDoi = true`）；
 * - 有明确依据的预印本与正式版归入同一作品簇，默认推荐正式版（`preferredVersion`）并保留 `preprintRelation`；
 * - 一方有 DOI、另一方缺 DOI 的同名条目不自动合并，防止无依据串并。
 */
export function clusterCrossProjectPapers(
  records: readonly CrossProjectPaperRecord[],
): PaperWorkCluster[] {
  const normalized = records
    .filter((r) => Boolean(r.title?.trim()))
    .map(normalizePaperRecord);

  const groups: NormalizedCrossProjectPaper[][] = [];
  const relations: Array<{ preprint: NormalizedCrossProjectPaper; published: NormalizedCrossProjectPaper; evidence: string } | null> = [];

  for (const item of normalized) {
    let targetIdx = -1;
    let foundRelation: { preprint: NormalizedCrossProjectPaper; published: NormalizedCrossProjectPaper; evidence: string } | null = null;

    for (let i = 0; i < groups.length; i += 1) {
      const grp = groups[i];
      // 1) 完全相同的规范 DOI
      if (item.canonicalDoi && grp.some((g) => g.canonicalDoi === item.canonicalDoi)) {
        targetIdx = i;
        break;
      }
      // 2) 同为同一 arXiv 预印本（无冲突正式版 DOI）
      if (
        item.arxivId &&
        item.versionKind === "preprint" &&
        grp.some((g) => g.arxivId === item.arxivId && g.versionKind === "preprint")
      ) {
        targetIdx = i;
        break;
      }
      // 3) 显式预印本 <-> 正式版关联依据
      for (const member of grp) {
        const rel = hasExplicitPreprintEvidence(item, member);
        if (rel) {
          targetIdx = i;
          foundRelation = rel;
          break;
        }
      }
      if (targetIdx >= 0) break;

      // 4) 双方均无任何可靠标识（无 DOI 且无 arXiv）时，仅在规范标题与作者年份一致时归并
      if (
        !item.canonicalDoi &&
        !item.arxivId &&
        grp.every((g) => !g.canonicalDoi && !g.arxivId) &&
        grp.some(
          (g) =>
            g.normalizedTitle === item.normalizedTitle &&
            (g.authorsYear ?? "").trim().toLowerCase() === (item.authorsYear ?? "").trim().toLowerCase(),
        )
      ) {
        targetIdx = i;
        break;
      }
    }

    if (targetIdx >= 0) {
      groups[targetIdx].push(item);
      if (foundRelation && !relations[targetIdx]) {
        relations[targetIdx] = foundRelation;
      }
    } else {
      groups.push([item]);
      relations.push(null);
    }
  }

  const titleCounts = new Map<string, number>();
  for (const grp of groups) {
    const t = grp[0].normalizedTitle;
    titleCounts.set(t, (titleCounts.get(t) ?? 0) + 1);
  }

  return groups.map((grp, idx) => {
    const sortedVersions = [...grp].sort((a, b) => {
      if (a.versionKind !== b.versionKind) return a.versionKind === "published" ? -1 : 1;
      return (b.authorsYear ?? "").localeCompare(a.authorsYear ?? "");
    });
    const preferred = sortedVersions[0];
    const rel = relations[idx];
    const projects = Array.from(new Set(grp.map((g) => g.projectName).filter(Boolean)));
    const notice =
      grp.find((g) => g.editorialNotice === "retracted")?.editorialNotice ??
      grp.find((g) => g.editorialNotice === "corrected")?.editorialNotice ??
      null;

    return {
      clusterId:
        preferred.canonicalDoi
          ? `doi:${preferred.canonicalDoi}`
          : preferred.arxivId
            ? `arxiv:${preferred.arxivId}`
            : `title:${preferred.normalizedTitle}:${idx}`,
      title: preferred.title,
      preferredVersion: preferred,
      versions: sortedVersions,
      projects,
      preprintRelation: rel
        ? {
            preprintRecordId: rel.preprint.recordId,
            preprintIdentifier:
              rel.preprint.canonicalDoi ??
              (rel.preprint.arxivId ? `arXiv:${rel.preprint.arxivId}` : rel.preprint.recordId),
            publishedRecordId: rel.published.recordId,
            publishedDoi: rel.published.canonicalDoi ?? rel.published.doiOrLink ?? "",
            evidence: rel.evidence,
          }
        : null,
      editorialNotice: notice,
      disambiguatedByDoi: (titleCounts.get(preferred.normalizedTitle) ?? 0) > 1,
    };
  });
}

export interface CrossProjectReuseSelection {
  bibliography: boolean;
  notes: boolean;
  fullTextPdf: boolean;
  verifiedExcerpts: boolean;
}

export interface CrossProjectLitReusePlan {
  allowed: boolean;
  blockReason?: string;
  targetProjectRoot: string;
  targetProjectName: string;
  sourceProjects: string[];
  selectedVersion: NormalizedCrossProjectPaper;
  preprintRelation: PreprintPublishedRelation | null;
  selection: CrossProjectReuseSelection;
  /** 目标写入位置固定为积累账（不影响当前运行已冻结的清单，进入下一轮复查） */
  destinationLedger: "papers/reading-list.md";
  mutatesFrozenInFlightIntake: false;
  readingListPayload: {
    projectRoot: string;
    title: string;
    authorsYear: string;
    source: string;
    link: string;
  };
  excludedByDefault: string[];
  previewSummary: string;
}

/**
 * 生成跨项目文献带入预览与落盘计划（V34A / V34B）：
 * - 必须在 `scope === "all_projects"` 下才能选用其他项目文献；
 * - 默认选择正式发表版本（`preferredVersion`），若存在有依据的预印本关联则在来源栏保留关联标注；
 * - **默认只勾选 `bibliography: true`（仅将题录加入目标项目 `papers/reading-list.md`）**，不静默复制原项目笔记、全文或摘录，且不改动当前进行中已冻结的清单。
 */
export function buildCrossProjectLitReusePlan(input: {
  cluster: PaperWorkCluster;
  targetProjectRoot: string;
  targetProjectName: string;
  searchScope: SearchProjectScope;
  selectedVersionRecordId?: string | null;
  selectionOverride?: Partial<CrossProjectReuseSelection>;
  isWindows?: boolean;
}): CrossProjectLitReusePlan {
  const isWindows = input.isWindows ?? false;
  const chosen =
    (input.selectedVersionRecordId
      ? input.cluster.versions.find((v) => v.recordId === input.selectedVersionRecordId)
      : null) ?? input.cluster.preferredVersion;

  const selection: CrossProjectReuseSelection = {
    bibliography: input.selectionOverride?.bibliography ?? true,
    notes: input.selectionOverride?.notes ?? false,
    fullTextPdf: input.selectionOverride?.fullTextPdf ?? false,
    verifiedExcerpts: input.selectionOverride?.verifiedExcerpts ?? false,
  };

  const sameTargetAsOnlySource =
    Boolean(chosen.projectRoot) &&
    input.cluster.versions.every(
      (v) => v.projectRoot && samePath(v.projectRoot, input.targetProjectRoot, isWindows),
    );

  let allowed = true;
  let blockReason: string | undefined;
  if (input.searchScope !== "all_projects") {
    allowed = false;
    blockReason = "请先切到「全部项目」范围后再选择跨项目文献";
  } else if (!input.targetProjectRoot.trim()) {
    allowed = false;
    blockReason = "请先选择要带入的目标项目";
  } else if (sameTargetAsOnlySource) {
    allowed = false;
    blockReason = "该文献来自当前同一项目，无需跨项目导入";
  } else if (!selection.bibliography) {
    allowed = false;
    blockReason = "跨项目复用至少需包含规范题录";
  }

  const venueBase = chosen.venue?.trim() || (chosen.versionKind === "preprint" ? "预印本" : "待补");
  const sourceWithPreprintLink =
    chosen.versionKind === "published" && input.cluster.preprintRelation
      ? `${venueBase}（关联预印本 ${input.cluster.preprintRelation.preprintIdentifier}）`
      : venueBase;

  const link = chosen.canonicalDoi
    ? `https://doi.org/${chosen.canonicalDoi}`
    : chosen.doiOrLink?.trim() || "";

  const excludedByDefault: string[] = [];
  if (!selection.notes) excludedByDefault.push("原项目精读笔记");
  if (!selection.fullTextPdf) excludedByDefault.push("原项目本地 PDF 全文");
  if (!selection.verifiedExcerpts) excludedByDefault.push("原项目已核实摘录");

  return {
    allowed,
    blockReason,
    targetProjectRoot: input.targetProjectRoot,
    targetProjectName: input.targetProjectName,
    sourceProjects: input.cluster.projects,
    selectedVersion: chosen,
    preprintRelation: input.cluster.preprintRelation,
    selection,
    destinationLedger: "papers/reading-list.md",
    mutatesFrozenInFlightIntake: false,
    readingListPayload: {
      projectRoot: input.targetProjectRoot,
      title: chosen.title.trim(),
      authorsYear: chosen.authorsYear?.trim() || "",
      source: sourceWithPreprintLink,
      link,
    },
    excludedByDefault,
    previewSummary: `从「${input.cluster.projects.join("、") || "其他项目"}」带入${
      chosen.versionKind === "published" ? "正式发表版" : "预印本"
    }《${chosen.title}》到「${input.targetProjectName}」积累清单（默认仅加入题录，不影响当前运行已冻结清单）`,
  };
}
