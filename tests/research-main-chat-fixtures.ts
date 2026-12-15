/**
 * 科研主对话重设计（docs/design-research-main-chat.md §11）测试数据构造器。
 *
 * 约定：
 * - 一律在系统临时目录（os.tmpdir）内派生最小真实格式夹具，不改 tests/fixtures/、不碰用户真实科研项目或 CLI 配置目录；
 * - F1：综述（本地演示库 126 条含 98 全文 + 新增 360 条 = 486 条，去重保留 312 条 → 96 纳入 / 204 排除 / 12 待定；
 *       96 篇纳入中 88 篇已有全文、8 篇缺全文；另有 1 份待审检索报告、无额外待办）；
 * - F3：工作区与路径隔离（项目 A、B 均有同名「文献检索」步；项目 A 同时准备活跃未合入、已保存保留副本、
 *       已保存并归档、归档未采纳四种工作区状态；根目录与各副本放入不同题录并记录初始 SHA-256 哈希；
 *       另附含中文、空格、Windows 盘符大小写与跨盘工作区目录的路径变体）。
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathKey } from "../src/path-utils.ts";
import { PIPELINE_TEMPLATES } from "../src/pipeline-presets.ts";
import {
  includedMdLine,
  recordToEndnoteRis,
  recordToZoteroRis,
  syncIncludedSummary,
  type IncludedRecord,
} from "../src/screening-review.ts";
import type {
  ProjectConfigReadDto,
  ProjectDto,
  ProjectStepDto,
  RuntimeCapabilitiesDto,
  RunDto,
  SessionMetaDto,
  WorkspaceDto,
} from "../src/types.ts";

const MINIMAL_PDF = "%PDF-1.4\n% Mesa R0 test fixture minimal PDF\n%%EOF\n";

export const LEDGER_REL_FILES = [
  "papers/included.json",
  "papers/included.md",
  "papers/to-fetch.md",
  "papers/to-fetch.ris",
  "papers/endnote-import.ris",
  "papers/screening.md",
] as const;

export type LedgerRelFile = (typeof LEDGER_REL_FILES)[number];

function writeLf(absPath: string, content: string): void {
  mkdirSync(dirname(absPath), { recursive: true });
  writeFileSync(absPath, content.replace(/\r\n/g, "\n"), "utf8");
}

export function sha256Text(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

export function sha256File(absPath: string): string {
  return createHash("sha256").update(readFileSync(absPath)).digest("hex");
}

/** 计算指定根目录下科研台账 6 件套的 SHA-256 指纹快照（不存在的文件记为 null） */
export function hashLedgerFiles(rootDir: string): Record<LedgerRelFile, string | null> {
  const out = {} as Record<LedgerRelFile, string | null>;
  for (const rel of LEDGER_REL_FILES) {
    const abs = join(rootDir, ...rel.split("/"));
    out[rel] = existsSync(abs) ? sha256File(abs) : null;
  }
  return out;
}

function defaultRuntimeCapabilities(): RuntimeCapabilitiesDto {
  return {
    agent: "claude-code",
    fields: {
      maxOutputTokens: "supported",
      reasoningEffort: "supported",
      customHeaders: "supported",
    },
    effortOptions: ["low", "medium", "high"],
    readonly: { supported: true, reason: null },
    headlessWrite: { supported: true, reason: null },
    headlessFollowup: { supported: true, reason: null },
    runtimeKinds: ["local_cli", "headless"],
    supportTier: 1,
    tierNote: "一等支持",
  };
}

function makeRecord(opts: {
  id: string;
  title: string;
  decision: "included" | "excluded" | "pending";
  reason: string;
  doi: string;
  source?: string;
  year?: string;
  pdf?: string;
  kind?: "review" | "research" | "other";
  borderline?: boolean;
}): IncludedRecord {
  return {
    id: opts.id,
    title: opts.title,
    decision: opts.decision,
    reason: opts.reason,
    authors: "Zhang, W.; Li, H.; Chen, Y.",
    year: opts.year ?? "2025",
    source: opts.source ?? "Nature Catalysis",
    url: `https://doi.org/${opts.doi}`,
    volume: "8",
    issue: "3",
    pages: "210-224",
    date: "2025-03-15",
    epubDate: "2025-02-20",
    articleType: opts.kind === "review" ? "Review" : "Article",
    issn: "2520-1158",
    journalAbbreviation: "Nat. Catal.",
    abstract: `Operando and long-term alkaline water electrolysis evaluation for ${opts.title}.`,
    keywords: "alkaline water electrolysis; non-precious catalyst; industrial current density",
    language: "en",
    ...(opts.pdf ? { pdf: opts.pdf } : {}),
    ...(opts.kind ? { kind: opts.kind } : {}),
    ...(opts.borderline ? { borderline: true } : {}),
  };
}

function formatIncludedMarkdown(records: readonly IncludedRecord[]): string {
  const included = records.filter((r) => r.decision === "included");
  const pending = records.filter((r) => r.decision === "pending");
  const lines = [
    "# 纳入与待确认文献清单",
    "",
    `终判纳入 ${included.length} 篇 / 待确认 ${pending.length} 篇`,
    "",
    "## 已纳入文献",
    "",
    ...included.map((r) => `- ${includedMdLine(r)}`),
  ];
  if (pending.length > 0) {
    lines.push("", "## 待确认清单", "", ...pending.map((r) => `- [待确认] ${includedMdLine(r)} — ${r.reason}`));
  }
  lines.push("");
  return syncIncludedSummary(lines.join("\n"), records);
}

/**
 * 后端 `src-tauri/src/lit_watch.rs` 中 `to_fetch_progress` → `match_papers_pdfs` 的简化模拟：
 * 仅覆盖「DOI 尾段匹配」与「规范化标题包含匹配（短边 ≥8 字符）」两条规则，
 * 不含 `download_inbox::catch_idents` 下载收件箱捕获、通用文件名按标题改名及项目资源登记；
 * R0 计数基线（F1/F2 的 `papers/*.pdf` 全文探测）只依赖这两条规则。
 */
export function matchPapersInDir(
  projectRoot: string,
  items: readonly { title: string; url: string }[],
): (string | null)[] {
  const papersDir = join(projectRoot, "papers");
  if (!existsSync(papersDir)) return items.map(() => null);
  const pdfFiles = readdirSync(papersDir).filter((f) => f.toLowerCase().endsWith(".pdf"));
  const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9\u4e00-\u9fa5]+/g, "");
  return items.map((item) => {
    const doiTail = item.url.replace(/^https?:\/\/(?:dx\.)?doi\.org\//i, "").split("/").pop()?.toLowerCase() ?? "";
    const titleNorm = norm(item.title);
    for (const file of pdfFiles) {
      const stem = file.replace(/\.pdf$/i, "");
      const stemLower = stem.toLowerCase();
      const stemNorm = norm(stem);
      if (doiTail && doiTail.length >= 6 && stemLower.includes(doiTail)) return file;
      if (titleNorm.length >= 8 && (stemNorm.includes(titleNorm) || titleNorm.includes(stemNorm))) return file;
    }
    return null;
  });
}

export interface F1ReviewFixture {
  baseDir: string;
  projectRoot: string;
  searchWorktreePath: string;
  notesWorktreePath: string;
  isWindows: boolean;
  project: ProjectDto;
  configRead: ProjectConfigReadDto;
  steps: ProjectStepDto[];
  searchWorkspace: WorkspaceDto;
  notesWorkspace: WorkspaceDto;
  workspaces: WorkspaceDto[];
  mainRun: RunDto;
  runs: RunDto[];
  mainSession: SessionMetaDto;
  records: IncludedRecord[];
  toFetchText: string;
  missingRecords: IncludedRecord[];
  pendingRecords: IncludedRecord[];
  initialSearchHashes: Record<LedgerRelFile, string | null>;
  /** 构造绑定到本临时目录的 Tauri invoke 桩（按路径真读写盘上台账与 papers/*.pdf） */
  createTauriInvokeStub: (overrides?: {
    onInvoke?: (cmd: string, args: Record<string, unknown>) => unknown;
  }) => {
    calls: Array<{ cmd: string; args: Record<string, unknown> }>;
    invoke: (cmd: string, args?: Record<string, unknown>) => Promise<unknown>;
  };
  cleanup: () => void;
}

const F1_PAYWALL_JOURNALS = [
  "J. Am. Chem. Soc.",
  "Angew. Chem. Int. Ed.",
  "Energy Environ. Sci.",
  "Adv. Energy Mater.",
  "ACS Catal.",
  "Nat. Energy",
  "Adv. Mater.",
  "Nano Lett.",
] as const;

/**
 * 按规格 §11 构造 F1（碱性电解水非贵金属催化剂综述）：
 * - 本地演示库 126 条（98 篇带全文）+ 数据库新增 360 条 = 486 条，去重保留 312 条；
 * - 96 已纳入、204 已排除、12 待定；
 * - 96 篇已纳入中：
 *   - inc-001..inc-085（85 篇）：初始即有全文，included.json 带 pdf 字段且项目根 papers/ 下有对应 PDF；
 *   - inc-086（1 篇）：to-fetch.md 第 1 条标 `✓`，included.json 带 pdf 字段且项目根 papers/ 下有 inc-086.pdf；
 *   - inc-087（1 篇）：to-fetch.md 第 2 条标 `[已补 2026-12-14]`，included.json 带 pdf 字段且项目根 papers/ 下有 inc-087.pdf；
 *   - inc-088（1 篇）：用户后补进 `<projectRoot>/papers/f1-inc-088.pdf`，to-fetch.md 第 3 条尚未打勾、included.json 未补 pdf 字段；
 *     因此真实已有全文 = 85 + 1 + 1 + 1 = 88 篇；
 *   - inc-089..inc-096（8 篇）：to-fetch.md 第 4..11 条，真实缺全文 8 篇；
 *   - to-fetch.md 末尾在 `---` 分隔线后带 1 条精读跟进引用线索（用于暴露右栏 parseSimpleToFetch 不认 `[已补]`、不探 `papers/`、不停在 `---` 的三套口径差异）；
 * - 另有 1 份待审检索报告（`searchWorkspace` 活跃未合入且 `readyToMerge=true`，含 `papers/screening.md`），无额外待办。
 */
export function createF1ReviewFixture(opts?: { isWindows?: boolean }): F1ReviewFixture {
  const isWindows = opts?.isWindows ?? process.platform === "win32";
  const baseDir = mkdtempSync(join(tmpdir(), "mesa-rmc-f1-"));
  const projectRoot = join(baseDir, "alkaline-her-review");
  const searchWorktreePath = join(baseDir, "worktrees", "lit-search");
  const notesWorktreePath = join(baseDir, "worktrees", "lit-notes");

  mkdirSync(join(projectRoot, "papers"), { recursive: true });
  mkdirSync(join(searchWorktreePath, "papers"), { recursive: true });
  mkdirSync(join(notesWorktreePath, "notes"), { recursive: true });

  writeLf(
    join(projectRoot, ".ccode", "project.toml"),
    [
      'id = "00000000-0000-4000-8000-0000000000f1"',
      'work_mode = "research"',
      'topic = "碱性电解水非贵金属催化剂工业电流密度长期稳定性综述"',
      'artifact_dir = "artifacts"',
      "",
    ].join("\n"),
  );

  // 1. 构造 312 条筛选记录：96 纳入 + 204 排除 + 12 待定
  const records: IncludedRecord[] = [];
  const missingRecords: IncludedRecord[] = [];
  const pendingRecords: IncludedRecord[] = [];

  for (let n = 1; n <= 96; n += 1) {
    const tag = String(n).padStart(3, "0");
    const doi = `10.1000/f1-inc-${tag}`;
    const fileName = `f1-inc-${tag}.pdf`;
    const kind: "review" | "research" = n <= 12 ? "review" : "research";
    const recordedInJson = n <= 87;
    const existsOnDisk = n <= 88;
    const journal = n >= 89 ? F1_PAYWALL_JOURNALS[(n - 89) % F1_PAYWALL_JOURNALS.length] : "Nature Catalysis";
    if (existsOnDisk) {
      writeLf(join(projectRoot, "papers", fileName), MINIMAL_PDF);
    }
    const rec = makeRecord({
      id: `f1-inc-${tag}`,
      title: `Alkaline Non-Precious Catalyst Stability Study ${tag}`,
      decision: "included",
      reason: "符合工业电流密度（>=500 mA/cm2）碱性析氢稳定性纳入标准",
      doi,
      source: journal,
      year: n % 2 === 0 ? "2025" : "2024",
      pdf: recordedInJson ? `papers/${fileName}` : undefined,
      kind,
    });
    records.push(rec);
    if (n >= 89) missingRecords.push(rec);
  }

  for (let n = 1; n <= 204; n += 1) {
    const tag = String(n).padStart(3, "0");
    records.push(
      makeRecord({
        id: `f1-exc-${tag}`,
        title: `Acidic PEM Noble Metal Screening Study ${tag}`,
        decision: "excluded",
        reason: "排除：酸性介质或贵金属铂基体系，不在碱性非贵金属综述范围内",
        doi: `10.1000/f1-exc-${tag}`,
        source: "Electrochimica Acta",
        year: "2023",
      }),
    );
  }

  for (let n = 1; n <= 12; n += 1) {
    const tag = String(n).padStart(2, "0");
    const missingDuration = n <= 4;
    const rec = makeRecord({
      id: `f1-pen-${tag}`,
      title: `Borderline Alkaline NiMo Electrode Durability Candidate ${tag}`,
      decision: "pending",
      reason: missingDuration
        ? "待确认：工业电流密度达标，但正文与补充材料均没有报告恒电流测试时长"
        : "待确认：NiMo 载体含微量 Ru 掺杂（0.2 wt%），需人工界定是否归入非贵金属主线",
      doi: `10.1000/f1-pen-${tag}`,
      source: n % 2 === 0 ? "ACS Catalysis" : "Applied Catalysis B",
      year: "2025",
      kind: "research",
      borderline: true,
    });
    records.push(rec);
    pendingRecords.push(rec);
  }

  // 2. 构造 to-fetch.md（11 条主体：#1 ✓、#2 [已补]、#3 已落盘 papers/f1-inc-088.pdf、#4..#11 真缺全文 8 篇；--- 后 1 条跟进线索）
  const rec86 = records[85]!;
  const rec87 = records[86]!;
  const rec88 = records[87]!;
  const toFetchLines = [
    "# 待获取全文清单",
    "",
    `1. ✓ ${rec86.title} — ${rec86.source} (${rec86.year}) — ${rec86.url}`,
    `2. [已补 2026-12-14] ${rec87.title} — ${rec87.source} (${rec87.year}) — ${rec87.url}`,
    `3. ${rec88.title} — ${rec88.source} (${rec88.year}) — ${rec88.url}`,
    ...missingRecords.map((rec, idx) => `${idx + 4}. ${rec.title} — ${rec.source} (${rec.year}) — ${rec.url}`),
    "",
    "---",
    "",
    "## 待跟进引用线索",
    "",
    "1. Follow-up Industrial Electrolyzer Stack Clue — Joule (2025) — https://doi.org/10.1000/f1-clue-001",
    "",
  ];
  const toFetchText = toFetchLines.join("\n");

  const screeningMd = [
    "# 文献检索与筛选报告",
    "",
    "## 验收摘要",
    "",
    "1. 回答了什么：完成碱性电解水非贵金属催化剂在工业电流密度下长期稳定性的文献盘库与系统检索筛选。",
    "2. 关键证据/复现入口：本地演示库 126 条（其中 98 篇带全文），数据库新增原始记录 360 条，合计 486 条，去重保留 312 条；筛选为 96 已纳入、204 已排除、12 待定（详见 `papers/included.json`）。",
    "3. 尚未验证：96 篇已纳入文献中 88 篇已有全文、8 篇付费墙文献缺全文（详见 `papers/to-fetch.md`）。",
    "4. 影响结论的未决问题：12 篇边界文献待人工确认（其中 4 篇未报告测试时长）。",
    "5. 需要人决定什么：已纳入 96 篇，其中 8 篇没有拿到全文，需要你下载放进项目根 papers/；另请逐篇确认 12 篇待定文献。",
    "",
    "质量状态：已生成待审",
    "",
    "## 核心问题与边界",
    "",
    "聚焦工业电流密度（>=500 mA/cm2）条件下碱性电解水非贵金属催化剂的失活机理与长期运行稳定性。",
    "",
    "检索日期：2026-12-15",
    "覆盖缺口声明：已覆盖本地 Zotero 演示库与 OpenAlex / Crossref，未检索专利库。",
    "",
  ].join("\n");

  const zoteroRis = missingRecords.map((r) => recordToZoteroRis(r)).join("\n");
  const endnoteRis = missingRecords.map((r) => recordToEndnoteRis(r)).join("\n");

  writeLf(join(searchWorktreePath, "papers", "included.json"), `${JSON.stringify(records, null, 2)}\n`);
  writeLf(join(searchWorktreePath, "papers", "included.md"), formatIncludedMarkdown(records));
  writeLf(join(searchWorktreePath, "papers", "to-fetch.md"), toFetchText);
  writeLf(join(searchWorktreePath, "papers", "to-fetch.ris"), zoteroRis);
  writeLf(join(searchWorktreePath, "papers", "endnote-import.ris"), endnoteRis);
  writeLf(join(searchWorktreePath, "papers", "screening.md"), screeningMd);

  const reviewTemplate = PIPELINE_TEMPLATES.find((t) => t.id === "review")!;
  const steps: ProjectStepDto[] = structuredClone(reviewTemplate.steps);

  const project: ProjectDto = {
    id: "00000000-0000-4000-8000-0000000000f1",
    path: projectRoot,
    name: "碱性电解水综述",
    createdAt: "2026-12-14T08:00:00Z",
    lastOpenedAt: "2026-12-15T08:00:00Z",
    workMode: "research",
    defaultAgent: "claude-code",
    defaultProfiles: { "claude-code": "p-claude" },
  };

  const configRead: ProjectConfigReadDto = {
    config: {
      topic: "碱性电解水非贵金属催化剂工业电流密度长期稳定性综述",
      settings: ["综述深度：标准检索档", "写作语言：英文"],
      artifactDir: "artifacts",
      resources: [],
      steps,
      litSource: "zotero",
      workMode: "research",
    },
    warnings: [],
    version: "v-f1-initial",
  };

  const searchWorkspace: WorkspaceDto = {
    id: "ws-f1-search",
    repoPath: projectRoot,
    repoName: "碱性电解水综述",
    name: steps[0]!.workspaceName,
    branch: "mesa/lit-search",
    worktreePath: searchWorktreePath,
    baseBranch: "main",
    portBase: 18100,
    status: "active",
    createdAt: "2026-12-14T09:00:00Z",
    archivedAt: null,
    mergedAt: null,
    staleUpstream: null,
    setupResult: null,
    projectId: project.id,
  };

  const notesWorkspace: WorkspaceDto = {
    id: "ws-f1-notes",
    repoPath: projectRoot,
    repoName: "碱性电解水综述",
    name: steps[1]!.workspaceName,
    branch: "mesa/lit-notes",
    worktreePath: notesWorktreePath,
    baseBranch: "main",
    portBase: 18200,
    status: "active",
    createdAt: "2026-12-14T11:00:00Z",
    archivedAt: null,
    mergedAt: null,
    staleUpstream: null,
    setupResult: null,
    projectId: project.id,
  };

  const reuseKey = `project-main:${pathKey(projectRoot, isWindows)}`;
  const mainRun: RunDto = {
    id: "run-f1-main",
    projectRoot,
    taskKind: "chat",
    taskRef: null,
    isolationPath: projectRoot,
    runtime: "local_cli",
    agent: "claude-code",
    profileId: "p-claude",
    permission: "write_tree",
    reuseKey,
    sessionId: "sess-f1-main",
    internal: false,
    sentinel: false,
    createdAt: "2026-12-14T08:05:00Z",
    closedAt: null,
    status: "running",
    exitCode: null,
    closeReason: null,
    taskId: "",
    customRuntimeId: null,
    capabilities: defaultRuntimeCapabilities(),
  };

  const mainSession: SessionMetaDto = {
    agent: "claude-code",
    sessionId: "sess-f1-main",
    projectPath: projectRoot,
    title: "碱性电解水综述主对话",
    createdAt: "2026-12-14T08:05:00Z",
    updatedAt: "2026-12-15T08:10:00Z",
    filePath: join(baseDir, "sess-f1-main.jsonl"),
    tokenUsage: null,
    cliVersion: "1.0.0",
    pinned: true,
    archived: false,
    customTitle: null,
    tags: [],
    alive: true,
    chainCount: 1,
    workspace: null,
    stepName: null,
    summary: "围绕工业电流密度下碱性析氢催化剂检索结果展开确认",
    live: false,
    source: "cli",
    internal: false,
    handoffFromAgent: null,
    handoffFromSession: null,
    taskId: null,
    taskName: null,
  };

  const initialSearchHashes = hashLedgerFiles(searchWorktreePath);
  const workspaces = [searchWorkspace, notesWorkspace];
  const runs = [mainRun];

  function createTauriInvokeStub(overrides?: {
    onInvoke?: (cmd: string, args: Record<string, unknown>) => unknown;
  }) {
    const calls: Array<{ cmd: string; args: Record<string, unknown> }> = [];
    let revCounter = 1;
    const revisions = new Map<string, string>();
    const revOf = (abs: string) => {
      const key = resolve(abs);
      let rev = revisions.get(key);
      if (!rev) {
        rev = `rev-${revCounter++}`;
        revisions.set(key, rev);
      }
      return rev;
    };

    const invoke = async (cmd: string, rawArgs: Record<string, unknown> = {}): Promise<unknown> => {
      calls.push({ cmd, args: rawArgs });
      if (overrides?.onInvoke) {
        const custom = await overrides.onInvoke(cmd, rawArgs);
        if (custom !== undefined) return custom;
      }
      if (cmd === "list_projects") return [project];
      if (cmd === "list_sessions") return [structuredClone(mainSession)];
      if (cmd === "read_project_config") return structuredClone(configRead);
      if (cmd === "list_workspaces") return structuredClone(workspaces);
      if (cmd === "run_list") return structuredClone(runs);
      if (cmd === "run_find") {
        const hit = runs.find(
          (r) =>
            (rawArgs.reuseKey && r.reuseKey === rawArgs.reuseKey) ||
            (r.agent === rawArgs.agent && r.sessionId === rawArgs.sessionId),
        );
        return structuredClone(hit ?? null);
      }
      if (cmd === "get_session_conversation_page") {
        return { messages: [], cursor: null, hasMore: false };
      }
      if (cmd === "to_fetch_progress" || cmd === "to_fetch_progress_readonly") {
        const root = String(rawArgs.projectRoot ?? projectRoot);
        const items = (rawArgs.items as { title: string; url: string }[] | undefined) ?? [];
        return matchPapersInDir(root, items);
      }
      if (cmd === "read_research_ledger" || cmd === "read_file_preview") {
        const abs = resolve(String(rawArgs.path ?? ""));
        if (!existsSync(abs)) throw new Error(`文件不存在: ${abs}`);
        const text = readFileSync(abs, "utf8");
        return { text, truncated: false, revision: revOf(abs), readOnlyReason: null };
      }
      if (cmd === "save_research_ledger") {
        const abs = resolve(String(rawArgs.path ?? ""));
        const expected = rawArgs.expectedRevision;
        if (expected && existsSync(abs) && expected !== revOf(abs)) {
          throw new Error(`台账版本冲突: ${abs}`);
        }
        writeLf(abs, String(rawArgs.content ?? rawArgs.text ?? ""));
        const nextRev = `rev-${revCounter++}`;
        revisions.set(abs, nextRev);
        return nextRev;
      }
      if (cmd === "drop_fetch_line") {
        const abs = resolve(String(rawArgs.path ?? ""));
        if (!existsSync(abs)) throw new Error(`文件不存在: ${abs}`);
        const doi = String(rawArgs.doi ?? "").trim().replace(/^doi:\s*/i, "").toLowerCase();
        const title = String(rawArgs.title ?? "").trim();
        const next = readFileSync(abs, "utf8")
          .split("\n")
          .filter((line) => {
            const lower = line.toLowerCase();
            const hit = (doi && lower.includes(doi)) || (title && line.includes(title));
            return !hit;
          })
          .join("\n");
        writeLf(abs, next);
        revisions.set(abs, `rev-${revCounter++}`);
        return true;
      }
      if (cmd === "set_fetch_abstract_only") {
        const abs = resolve(String(rawArgs.path ?? ""));
        const rootDir = resolve(String(rawArgs.root ?? projectRoot));
        if (!abs.toLowerCase().startsWith(rootDir.toLowerCase())) {
          throw new Error("路径超出项目根目录，拒绝读写");
        }
        if (!existsSync(abs)) throw new Error(`文件不存在: ${abs}`);
        const expected = String(rawArgs.expectedRevision ?? "");
        if (!expected || expected !== revOf(abs)) {
          throw new Error("文件已被 Agent 或其他程序修改，未覆盖磁盘内容。请重新打开清单再改。");
        }
        const rawDoi = String(rawArgs.doi ?? "").trim();
        const doiMatch = rawDoi.match(/10\.\d{4,9}\/\S+/i);
        const targetDoi = doiMatch
          ? doiMatch[0].replace(/[?#].*$/, "").replace(/[.,;)]+$/g, "").toLowerCase()
          : "";
        const normTitle = (s: string) => s.replace(/[^\p{L}\p{N}]+/gu, "").toLowerCase();
        const targetTitleNorm = normTitle(String(rawArgs.title ?? ""));
        const abstractOnly = Boolean(rawArgs.abstractOnly);
        const lines = readFileSync(abs, "utf8").split("\n");
        let seenEntry = false;
        let afterDivider = false;
        let matched = false;
        const nextLines = lines.map((line) => {
          if (matched || afterDivider) return line;
          const trimmed = line.trim();
          if (seenEntry && /^(?:-{3,}|\*{3,}|_{3,})$/.test(trimmed)) {
            afterDivider = true;
            return line;
          }
          const m = /^(\s*(?:\d+[.、)]\s+|[-*+]\s+))(✓\s*)?(.*)$/.exec(line);
          if (!m) return line;
          seenEntry = true;
          if (m[2]) return line;
          let body = (m[3] ?? "").trim();
          if (/^(?:\[|【)\s*已补[^\]】]*(?:\]|】)/.test(body)) return line;
          body = body.replace(/^(?:(?:\[|【)\s*(?:仅摘要|跳过)[^\]】]*(?:\]|】)\s*)+/, "");
          const lineDoiMatch = body.match(/10\.\d{4,9}\/\S+/i);
          const lineDoi = lineDoiMatch
            ? lineDoiMatch[0].replace(/[?#].*$/, "").replace(/[.,;)]+$/g, "").toLowerCase()
            : "";
          const titleSeg = body.split(/\s+—\s+|\s+--\s+/)[0] ?? body;
          const hit =
            targetDoi && lineDoi
              ? targetDoi === lineDoi
              : Boolean(targetTitleNorm && normTitle(titleSeg) === targetTitleNorm);
          if (!hit) return line;
          matched = true;
          return abstractOnly ? `${m[1]}[仅摘要] ${body}` : `${m[1]}${body}`;
        });
        if (!matched) {
          throw new Error("待获取清单中未找到对应条目");
        }
        let updated = nextLines.join("\n");
        updated = updated.replace(/还没有全文的 \d+ 篇/, () => {
          let seen = false;
          let open = 0;
          for (const l of nextLines) {
            const t = l.trim();
            if (seen && /^(?:-{3,}|\*{3,}|_{3,})$/.test(t)) break;
            const em = /^(\d+[.、)]\s+)(✓\s*)?(.*)$/.exec(t);
            if (!em) continue;
            seen = true;
            const b = (em[3] ?? "").trim();
            if (em[2] || /^(?:\[|【)\s*(?:已补|仅摘要|跳过)/.test(b)) continue;
            open += 1;
          }
          return `还没有全文的 ${open} 篇`;
        });
        writeLf(abs, updated);
        const nextRev = `rev-${revCounter++}`;
        revisions.set(abs, nextRev);
        return { text: updated, truncated: false, revision: nextRev, readOnlyReason: null };
      }
      if (cmd === "list_dir") {
        const dir = resolve(String(rawArgs.path ?? projectRoot));
        if (!existsSync(dir)) return [];
        return readdirSync(dir, { withFileTypes: true }).map((d) => ({
          name: d.name,
          path: join(dir, d.name),
          isDir: d.isDirectory(),
          size: 0,
        }));
      }
      if (cmd === "journal_metrics_status") return { available: true, journalCount: 8 };
      if (cmd === "lookup_journal_metrics") {
        const queries = (rawArgs.queries as { venue?: string; doi?: string }[] | undefined) ?? [];
        return queries.map((_q, idx) => ({
          impactFactor: (12.0 + idx * 2.5).toFixed(1),
          casQuartile: (idx % 2) + 1,
          top: idx >= queries.length - 4,
        }));
      }
      if (cmd === "journal_metrics_lookup") {
        const names = (rawArgs.journals as string[] | undefined) ?? [];
        return Object.fromEntries(
          names.map((name, idx) => [
            name,
            { journal: name, impactFactor: 28.5 - idx * 2.1, casQuartile: 1, isTop: true },
          ]),
        );
      }
      if (cmd === "list_human_task_states") {
        return steps.flatMap((s) =>
          (s.humanTasks ?? []).map((t) => ({
            step: s.name,
            title: t.title,
            guidance: t.guidance ?? "",
            target: "",
            timing: t.timing ?? "after",
            detected: true,
            done: false,
          })),
        );
      }
      if (cmd === "list_skills") return [];
      if (cmd === "home_dir") return join(baseDir, "home");
      if (cmd === "workspace_health") {
        const id = typeof rawArgs.id === "string" ? rawArgs.id : "";
        return {
          uncommitted: false,
          conflict: false,
          staleBase: false,
          readyToMerge: id ? id === searchWorkspace.id : true,
          worktreeHead: "a".repeat(40),
        };
      }
      return /exist|list|files|refs|paths|search/i.test(cmd) ? [] : null;
    };

    return { calls, invoke };
  }

  return {
    baseDir,
    projectRoot,
    searchWorktreePath,
    notesWorktreePath,
    isWindows,
    project,
    configRead,
    steps,
    searchWorkspace,
    notesWorkspace,
    workspaces,
    mainRun,
    runs,
    mainSession,
    records,
    toFetchText,
    missingRecords,
    pendingRecords,
    initialSearchHashes,
    createTauriInvokeStub,
    cleanup: () => rmSync(baseDir, { recursive: true, force: true }),
  };
}

export interface F3CorpusSeed {
  tag: string;
  dir: string;
  records: IncludedRecord[];
  toFetchText: string;
  initialHashes: Record<LedgerRelFile, string | null>;
}

export type F3WorkspaceStateKey =
  | "activeUnmerged"
  | "savedKeepCopy"
  | "savedArchived"
  | "archivedUnadopted";

export interface F3WorkspaceCase {
  key: F3WorkspaceStateKey;
  label: string;
  workspace: WorkspaceDto;
  corpus: F3CorpusSeed;
  /** R12 / A09 期望的唯一台账写入根 */
  expectedWriteRoot: string;
  /** R12 期望的台账读取顺序 */
  expectedReadRoots: string[];
  /** 是否已被正式采纳合入项目根（归档未采纳为 false） */
  adoptedToProject: boolean;
}

export interface F3WorkspacesFixture {
  baseDir: string;
  stepName: "文献检索";
  projectA: {
    root: string;
    project: ProjectDto;
    configRead: ProjectConfigReadDto;
    rootCorpus: F3CorpusSeed;
    cases: Record<F3WorkspaceStateKey, F3WorkspaceCase>;
  };
  projectB: {
    root: string;
    project: ProjectDto;
    configRead: ProjectConfigReadDto;
    rootCorpus: F3CorpusSeed;
    activeWorkspace: WorkspaceDto;
    activeCorpus: F3CorpusSeed;
  };
  /** 含中文、空格、Windows 盘符大小写差异与跨盘工作区目录的路径变体 */
  pathVariants: {
    /** 真实临时目录（含中文与空格） */
    realChineseSpaceRoot: string;
    /** 同一路径改成正斜杠 */
    realForwardSlashRoot: string;
    /** Windows 下翻转盘符大小写（如 C:\ ↔ c:\），非 Windows 下附加大小写等价的显式 Windows 样本 */
    realFlippedDriveRoot: string | null;
    /** 显式跨平台可测的 Windows 盘符大小写与跨盘目录样本（配合 isWindows: true 在三平台一致断言） */
    windowsSamples: {
      upperDriveRoot: string;
      lowerDriveSlashSameRoot: string;
      lowerDriveChildWorktree: string;
      crossDriveWorktree: string;
    };
  };
  cleanup: () => void;
}

function writeDistinctCorpus(dir: string, tag: string): F3CorpusSeed {
  mkdirSync(join(dir, "papers"), { recursive: true });
  const records: IncludedRecord[] = [
    makeRecord({
      id: `${tag}-inc-1`,
      title: `[${tag}] Alkaline Catalyst Confirmed Paper 1`,
      decision: "included",
      reason: `${tag} 已纳入条目`,
      doi: `10.1000/${tag.toLowerCase()}-inc-1`,
    }),
    makeRecord({
      id: `${tag}-pen-1`,
      title: `[${tag}] Borderline Pending Paper 1`,
      decision: "pending",
      reason: `${tag} 待确认条目`,
      doi: `10.1000/${tag.toLowerCase()}-pen-1`,
      borderline: true,
    }),
    makeRecord({
      id: `${tag}-pen-2`,
      title: `[${tag}] Borderline Pending Paper 2`,
      decision: "pending",
      reason: `${tag} 待确认条目 2`,
      doi: `10.1000/${tag.toLowerCase()}-pen-2`,
      borderline: true,
    }),
  ];

  const toFetchText = [
    `# 待获取全文（${tag}）`,
    "",
    `1. [${tag}] Alkaline Catalyst Confirmed Paper 1 — Nature Catalysis (2025) — https://doi.org/10.1000/${tag.toLowerCase()}-inc-1`,
    `2. [${tag}] Paywalled Stability Paper 2 — ACS Catal. (2025) — https://doi.org/10.1000/${tag.toLowerCase()}-pay-2`,
    "",
  ].join("\n");

  const screeningText = [
    `# 文献检索报告（${tag}）`,
    "",
    "## 验收摘要",
    `来源标识：${tag}`,
    "质量状态：已生成待审",
    "",
    "检索日期：2026-12-15",
    "",
  ].join("\n");

  writeLf(join(dir, "papers", "included.json"), `${JSON.stringify(records, null, 2)}\n`);
  writeLf(join(dir, "papers", "included.md"), formatIncludedMarkdown(records));
  writeLf(join(dir, "papers", "to-fetch.md"), toFetchText);
  writeLf(join(dir, "papers", "to-fetch.ris"), `${recordToZoteroRis(records[0]!)}\n`);
  writeLf(join(dir, "papers", "endnote-import.ris"), `${recordToEndnoteRis(records[0]!)}\n`);
  writeLf(join(dir, "papers", "screening.md"), screeningText);

  return {
    tag,
    dir,
    records,
    toFetchText,
    initialHashes: hashLedgerFiles(dir),
  };
}

function makeSearchStep(stepName: "文献检索"): ProjectStepDto {
  const reviewStep = PIPELINE_TEMPLATES.find((t) => t.id === "review")!.steps[0]!;
  return {
    ...structuredClone(reviewStep),
    name: stepName,
    workspaceName: "lit-search",
  };
}

function flipWindowsDriveCase(p: string): string | null {
  if (!/^[A-Za-z]:/.test(p)) return null;
  const first = p[0]!;
  const flipped = first === first.toUpperCase() ? first.toLowerCase() : first.toUpperCase();
  return `${flipped}${p.slice(1)}`;
}

/**
 * 按规格 §11 构造 F3（同名步骤项目隔离 + 四种工作区状态 + 路径方言变体）：
 * - 项目 A 与项目 B 均含同名步骤「文献检索」（workspaceName 同为 `lit-search`）；
 * - 项目 A 同时准备四种工作区状态，且项目根与四个副本各自拥有互不相同的题录与初始 SHA-256 哈希：
 *   1. `activeUnmerged`：活跃未合入（`status="active"`, `mergedAt=null`）；
 *   2. `savedKeepCopy`：已保存保留副本（`status="active"`, `mergedAt="2026-12-14T09:00:00Z"`）；
 *   3. `savedArchived`：已保存并归档（`status="archived"`, `mergedAt="2026-12-14T10:00:00Z"`）；
 *   4. `archivedUnadopted`：归档未采纳（`status="archived"`, `mergedAt=null`）；
 * - 目录名直接覆盖中文与空格，并导出盘符大小写翻转、正反斜杠混用及跨盘工作区目录样本。
 */
export function createF3WorkspacesFixture(): F3WorkspacesFixture {
  const baseDir = mkdtempSync(join(tmpdir(), "mesa-rmc-f3-"));
  const stepName = "文献检索" as const;
  const step = makeSearchStep(stepName);

  const rootA = join(baseDir, "项目 A 碱性电解水 综述");
  const rootB = join(baseDir, "项目 B 质子交换膜 综述");

  writeLf(
    join(rootA, ".ccode", "project.toml"),
    'id = "00000000-0000-4000-8000-00000000f3a0"\nwork_mode = "research"\nartifact_dir = "artifacts"\n',
  );
  writeLf(
    join(rootB, ".ccode", "project.toml"),
    'id = "00000000-0000-4000-8000-00000000f3b0"\nwork_mode = "research"\nartifact_dir = "artifacts"\n',
  );

  const rootCorpusA = writeDistinctCorpus(rootA, "PROJ-A-ROOT");
  const wtActiveDir = join(baseDir, "工作区 副本", "项目 A 活跃未合入");
  const wtSavedKeepDir = join(baseDir, "工作区 副本", "项目 A 已保存保留副本");
  const wtSavedArchDir = join(baseDir, "工作区 副本", "项目 A 已保存并归档");
  const wtArchUnadoptedDir = join(baseDir, "工作区 副本", "项目 A 归档未采纳");

  const corpusActive = writeDistinctCorpus(wtActiveDir, "PROJ-A-ACTIVE-UNMERGED");
  const corpusSavedKeep = writeDistinctCorpus(wtSavedKeepDir, "PROJ-A-SAVED-KEEP");
  const corpusSavedArch = writeDistinctCorpus(wtSavedArchDir, "PROJ-A-SAVED-ARCHIVED");
  const corpusArchUnadopted = writeDistinctCorpus(wtArchUnadoptedDir, "PROJ-A-ARCHIVED-UNADOPTED");

  const mkWsA = (
    id: string,
    worktreePath: string,
    status: "active" | "archived",
    mergedAt: string | null,
    archivedAt: string | null,
  ): WorkspaceDto => ({
    id,
    repoPath: rootA,
    repoName: "项目 A 碱性电解水 综述",
    name: "lit-search",
    branch: `mesa/${id}`,
    worktreePath,
    baseBranch: "main",
    portBase: 18300,
    status,
    createdAt: "2026-12-14T08:00:00Z",
    archivedAt,
    mergedAt,
    staleUpstream: null,
    setupResult: null,
    projectId: "00000000-0000-4000-8000-00000000f3a0",
  });

  const cases: Record<F3WorkspaceStateKey, F3WorkspaceCase> = {
    activeUnmerged: {
      key: "activeUnmerged",
      label: "活跃未合入",
      workspace: mkWsA("ws-a-active-unmerged", wtActiveDir, "active", null, null),
      corpus: corpusActive,
      expectedWriteRoot: wtActiveDir,
      expectedReadRoots: [wtActiveDir, rootA],
      adoptedToProject: false,
    },
    savedKeepCopy: {
      key: "savedKeepCopy",
      label: "已保存保留副本",
      workspace: mkWsA("ws-a-saved-keep", wtSavedKeepDir, "active", "2026-12-14T09:00:00Z", null),
      corpus: corpusSavedKeep,
      expectedWriteRoot: rootA,
      expectedReadRoots: [rootA],
      adoptedToProject: true,
    },
    savedArchived: {
      key: "savedArchived",
      label: "已保存并归档",
      workspace: mkWsA(
        "ws-a-saved-archived",
        wtSavedArchDir,
        "archived",
        "2026-12-14T10:00:00Z",
        "2026-12-14T10:05:00Z",
      ),
      corpus: corpusSavedArch,
      expectedWriteRoot: rootA,
      expectedReadRoots: [rootA],
      adoptedToProject: true,
    },
    archivedUnadopted: {
      key: "archivedUnadopted",
      label: "归档未采纳",
      workspace: mkWsA("ws-a-archived-unadopted", wtArchUnadoptedDir, "archived", null, "2026-12-14T11:00:00Z"),
      corpus: corpusArchUnadopted,
      expectedWriteRoot: rootA,
      expectedReadRoots: [rootA],
      adoptedToProject: false,
    },
  };

  const rootCorpusB = writeDistinctCorpus(rootB, "PROJ-B-ROOT");
  const wtBActiveDir = join(baseDir, "工作区 副本", "项目 B 活跃未合入");
  const activeCorpusB = writeDistinctCorpus(wtBActiveDir, "PROJ-B-ACTIVE-UNMERGED");
  const activeWorkspaceB: WorkspaceDto = {
    id: "ws-b-active-unmerged",
    repoPath: rootB,
    repoName: "项目 B 质子交换膜 综述",
    name: "lit-search",
    branch: "mesa/ws-b-lit-search",
    worktreePath: wtBActiveDir,
    baseBranch: "main",
    portBase: 18400,
    status: "active",
    createdAt: "2026-12-14T08:30:00Z",
    archivedAt: null,
    mergedAt: null,
    staleUpstream: null,
    setupResult: null,
    projectId: "00000000-0000-4000-8000-00000000f3b0",
  };

  const projectADto: ProjectDto = {
    id: "00000000-0000-4000-8000-00000000f3a0",
    path: rootA,
    name: "项目 A 碱性电解水 综述",
    createdAt: "2026-12-14T08:00:00Z",
    lastOpenedAt: "2026-12-15T08:00:00Z",
    workMode: "research",
    defaultAgent: "claude-code",
  };
  const projectBDto: ProjectDto = {
    id: "00000000-0000-4000-8000-00000000f3b0",
    path: rootB,
    name: "项目 B 质子交换膜 综述",
    createdAt: "2026-12-14T08:30:00Z",
    lastOpenedAt: "2026-12-15T08:30:00Z",
    workMode: "research",
    defaultAgent: "claude-code",
  };

  const mkConfig = (topic: string, version: string): ProjectConfigReadDto => ({
    config: {
      topic,
      settings: [],
      artifactDir: "artifacts",
      resources: [],
      steps: [structuredClone(step)],
      workMode: "research",
    },
    warnings: [],
    version,
  });

  return {
    baseDir,
    stepName,
    projectA: {
      root: rootA,
      project: projectADto,
      configRead: mkConfig("碱性电解水非贵金属催化剂", "v-f3-a"),
      rootCorpus: rootCorpusA,
      cases,
    },
    projectB: {
      root: rootB,
      project: projectBDto,
      configRead: mkConfig("质子交换膜电解水低铱催化剂", "v-f3-b"),
      rootCorpus: rootCorpusB,
      activeWorkspace: activeWorkspaceB,
      activeCorpus: activeCorpusB,
    },
    pathVariants: {
      realChineseSpaceRoot: rootA,
      realForwardSlashRoot: rootA.replace(/\\/g, "/"),
      realFlippedDriveRoot: flipWindowsDriveCase(rootA),
      windowsSamples: {
        upperDriveRoot: "C:\\Users\\Researcher\\课题 A 碱性电解水 综述",
        lowerDriveSlashSameRoot: "c:/users/researcher/课题 A 碱性电解水 综述/",
        lowerDriveChildWorktree: "c:\\Users\\Researcher\\课题 A 碱性电解水 综述\\.worktrees\\文献检索 副本",
        crossDriveWorktree: "D:\\Mesa Worktrees\\课题 A 碱性电解水 综述\\lit-search 跨盘副本",
      },
    },
    cleanup: () => rmSync(baseDir, { recursive: true, force: true }),
  };
}
