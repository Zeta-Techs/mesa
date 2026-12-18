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

// ============================================================================
// F2 补料与下游影响夹具（§11 F2，供 T17a A37 / A38 与 T17b 复用）
// ============================================================================

import {
  compareIncludedRecords,
  formatCandidateDiffHeadline,
  normalizeBareDoi,
  parseNormalizedIncludedRecords,
  type ImpactFollowupOptionDto,
  type ImpactGroupDto,
  type ImpactItemDto,
  type ImpactLocationDto,
  type ResearchImpactReportDto,
  type ResearchVersionDiffDto,
} from "../src/research-impact.ts";

export interface F2SupplementFixture {
  baseDir: string;
  projectRoot: string;
  searchWorktreePath: string;
  cliSessionFilePath: string;
  isWindows: boolean;
  project: ProjectDto;
  configRead: ProjectConfigReadDto;
  steps: ProjectStepDto[];
  searchWorkspace: WorkspaceDto;
  notesWorkspace: WorkspaceDto;
  outlineWorkspace: WorkspaceDto;
  draftWorkspace: WorkspaceDto;
  workspaces: WorkspaceDto[];
  mainRun: RunDto;
  mainSession: SessionMetaDto;
  shaL1: string;
  shaL2: string;
  gitHistoryIncludedBySha: Map<string, string>;
  /** 计算项目根下所有非台账业务文件（笔记/引文库/大纲/稿件）与 CLI 会话文件的 SHA-256 快照 */
  hashDownstreamAndSessionFiles: () => Record<string, string>;
  /** 模拟审阅通过并正式采纳当前检索候选副本进项目根（切换正式清单并登记 L2 验收账本） */
  adoptSearchCandidate: (opts?: { omitGitCommit?: boolean; omitAcceptanceLog?: boolean }) => void;
  createTauriInvokeStub: (overrides?: {
    onInvoke?: (cmd: string, args: Record<string, unknown>) => unknown;
  }) => {
    calls: Array<{ cmd: string; args: Record<string, unknown> }>;
    invoke: (cmd: string, args?: Record<string, unknown>) => Promise<unknown>;
  };
  cleanup: () => void;
}

function lineMentionsKey(line: string, bibKey: string): boolean {
  if (!bibKey) return false;
  const escaped = bibKey.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(`(?:^|[^A-Za-z0-9])@${escaped}(?![A-Za-z0-9_:-]|\\.[A-Za-z0-9_:-])`);
  return re.test(line);
}

export function createF2SupplementFixture(opts?: {
  scenario?: "a37" | "a38";
  isWindows?: boolean;
}): F2SupplementFixture {
  const scenario = opts?.scenario ?? "a37";
  const isWindows = opts?.isWindows ?? process.platform === "win32";
  const baseDir = mkdtempSync(join(tmpdir(), `mesa-rmc-f2-${scenario}-`));
  const projectRoot = join(baseDir, "alkaline-her-f2-review");
  const searchWorktreePath = join(baseDir, "worktrees", "lit-search");
  const notesWorktreePath = join(baseDir, "worktrees", "lit-notes");
  const outlineWorktreePath = join(baseDir, "worktrees", "outline");
  const draftWorktreePath = join(baseDir, "worktrees", "draft");
  const cliSessionFilePath = join(baseDir, "cli-sessions", "main-chat-f2.jsonl");

  mkdirSync(join(projectRoot, "papers"), { recursive: true });
  mkdirSync(join(projectRoot, "notes"), { recursive: true });
  mkdirSync(join(projectRoot, "manuscript"), { recursive: true });
  mkdirSync(join(searchWorktreePath, "papers"), { recursive: true });

  writeLf(
    cliSessionFilePath,
    '{"role":"user","content":"先看工业电流密度下的长期稳定性文献进展"}\n',
  );

  const sharedFixtureRaw = JSON.parse(
    readFileSync(join(process.cwd(), "tests", "fixtures", "research-impact-f2.json"), "utf8"),
  ) as {
    cases: Array<{
      name: string;
      base?: Array<Record<string, unknown>>;
      inheritBaseFrom?: string;
      baseOverrides?: Array<Record<string, unknown>>;
      targetDropBaseIds?: string[];
      targetAppend: Array<Record<string, unknown>>;
    }>;
  };
  const a37Case = sharedFixtureRaw.cases.find((c) => c.name === "a37_supplement_104_to_119")!;
  const chosenCase =
    scenario === "a38"
      ? sharedFixtureRaw.cases.find((c) => c.name === "a38_complete_remove_and_ambiguity")!
      : a37Case;

  const baseRecords = structuredClone(a37Case.base ?? []);
  for (const ov of chosenCase.baseOverrides ?? []) {
    const idx = baseRecords.findIndex((r) => r.id === ov.id);
    if (idx >= 0) baseRecords[idx] = structuredClone(ov);
  }
  const dropSet = new Set(chosenCase.targetDropBaseIds ?? []);
  const targetRecords = [
    ...baseRecords.filter((r) => !dropSet.has(String(r.id ?? ""))),
    ...structuredClone(chosenCase.targetAppend),
  ];

  // L1：102 份全文 PDF 已落盘，2 份（f2-abs-103、f2-abs-104）批准仅摘要
  for (const rec of baseRecords) {
    if (typeof rec.pdf === "string" && rec.pdf.trim()) {
      writeLf(join(projectRoot, ...rec.pdf.split("/")), MINIMAL_PDF);
    }
  }
  if (scenario === "a38") {
    // A38：给原本仅摘要的两篇补上真实 PDF，新增篇目 PDF 也落入 papers/
    writeLf(join(projectRoot, "papers", "f2-abs-103.pdf"), MINIMAL_PDF);
    writeLf(join(projectRoot, "papers", "f2-abs-104.pdf"), MINIMAL_PDF);
  }
  for (const rec of chosenCase.targetAppend) {
    if (typeof rec.pdf === "string" && rec.pdf.trim()) {
      writeLf(join(projectRoot, ...rec.pdf.split("/")), MINIMAL_PDF);
    }
  }

  const l1JsonText = `${JSON.stringify(baseRecords, null, 2)}\n`;
  const l2JsonText = `${JSON.stringify(targetRecords, null, 2)}\n`;
  const l1ToFetchMd = [
    "# 待获取全文清单",
    "",
    "1. [仅摘要] Paywalled Industrial Stack Degradation 103 — Nat. Energy (2025) — https://doi.org/10.1000/f2-abs-103",
    "2. [仅摘要] Paywalled Diaphragm Ohmic Drop Analysis 104 — Joule (2025) — https://doi.org/10.1000/f2-abs-104",
    "",
  ].join("\n");

  writeLf(join(projectRoot, "papers", "included.json"), l1JsonText);
  writeLf(join(projectRoot, "papers", "to-fetch.md"), l1ToFetchMd);
  writeLf(join(searchWorktreePath, "papers", "included.json"), l2JsonText);
  writeLf(
    join(searchWorktreePath, "papers", "to-fetch.md"),
    scenario === "a38" ? "# 待获取全文清单\n\n（已全部补齐）\n" : l1ToFetchMd,
  );
  writeLf(
    join(searchWorktreePath, "papers", "screening.md"),
    "# 文献检索与筛选报告\n\n## 补料轮（2026-12-16）\n\n质量状态：已生成待审\n检索日期：2026-12-16\n",
  );

  // 下游已消费 L1 的精读索引、笔记、引文库、大纲与初稿
  const notesIndexRows = baseRecords
    .filter((r) => r.decision === "included")
    .map((r) => {
      const id = String(r.id ?? "");
      const bibKey = String(r.bibKey ?? "");
      const isAbs = id === "f2-abs-103" || id === "f2-abs-104";
      const notePath =
        id === "f2-inc-050"
          ? "notes/050-nimo-dissolution.md"
          : id === "f2-abs-103"
            ? "notes/103-stack-degradation.md"
            : id === "f2-abs-104"
              ? "notes/104-ohmic-drop.md"
              : "";
      return {
        id,
        bibKey,
        fulltextStatus: isAbs ? "abstract-only" : "fulltext",
        reviewStatus: notePath ? "reviewed" : "pending",
        skimmed: !notePath,
        notePath,
      };
    });
  writeLf(join(projectRoot, "notes", "index.json"), `${JSON.stringify(notesIndexRows, null, 2)}\n`);
  writeLf(
    join(projectRoot, "notes", "050-nimo-dissolution.md"),
    "# Alkaline NiMo Dissolution Mechanism 050\n\n- 引用键：[@Her2025_050]\n- 主要结论：工业高碱度下钼酸盐溶出速率。\n",
  );
  writeLf(
    join(projectRoot, "notes", "103-stack-degradation.md"),
    "# Paywalled Industrial Stack Degradation 103\n\n> 仅摘要·待全文\n- 引用键：[@HerAbs2025_103]\n",
  );
  writeLf(
    join(projectRoot, "notes", "104-ohmic-drop.md"),
    "# Paywalled Diaphragm Ohmic Drop Analysis 104\n\n> 仅摘要·待全文\n- 引用键：[@HerAbs2025_104]\n",
  );
  writeLf(
    join(projectRoot, "notes", "handoff.md"),
    "# 写作约束\n\n- [@HerAbs2025_103] 与 [@HerAbs2025_104] 仅摘要，不得写成已确立定量结论。\n",
  );
  writeLf(
    join(projectRoot, "references.bib"),
    [
      "@article{Her2025_001,",
      "  title = {Alkaline Catalyst Stability Study 001},",
      "  doi = {10.1000/f2-inc-001}",
      "}",
      "@article{Her2025_050,",
      "  title = {Alkaline NiMo Dissolution Mechanism 050},",
      "  doi = {10.1000/f2-inc-050}",
      "}",
      "@article{HerAbs2025_103,",
      "  title = {Paywalled Industrial Stack Degradation 103},",
      "  doi = {10.1000/f2-abs-103}",
      "}",
      "@article{HerAbs2025_104,",
      "  title = {Paywalled Diaphragm Ohmic Drop Analysis 104},",
      "  doi = {10.1000/f2-abs-104}",
      "}",
      "",
    ].join("\n"),
  );
  writeLf(
    join(projectRoot, "outline.md"),
    [
      "# 碱性电解水非贵金属催化剂长期稳定性综述大纲",
      "",
      "## 定框架记录",
      "",
      "## 3.2 工业电流密度下的活性位溶出机理",
      "- 拟引用（可写）：[@Her2025_001; @Her2025_050]",
      "- 拟引用（线索）：[@HerAbs2025_103]",
      "",
      "## 覆盖检查",
      "| 节 | 可写正文篇数 | 仅线索篇数 | 最新一篇年份 | 判断 | 建议 |",
      "|---|---|---|---|---|---|",
      "| 3.2 | 2 | 1 | 2025 | 够 | — |",
      "",
    ].join("\n"),
  );
  writeLf(
    join(projectRoot, "manuscript", "draft.md"),
    [
      "# Long-Term Durability of Non-Precious Alkaline Water Electrolysis Catalysts",
      "",
      "## 3.2 Active-Site Leaching at Industrial Current Density",
      "High-current durability benchmarks confirm structural reconstruction [@Her2025_001].",
      "Molybdate leaching under concentrated KOH was quantified in detail [@Her2025_050].",
      "The abstract reports stack voltage drift over 2000 h [@HerAbs2025_103] [待核实].",
      "",
    ].join("\n"),
  );

  const shaL1 = "1111111111111111111111111111111111111104";
  const shaL2 = "2222222222222222222222222222222222220119";
  const gitHistoryIncludedBySha = new Map<string, string>([[shaL1, l1JsonText]]);

  const writeAcceptanceEntries = (entries: Array<Record<string, unknown>>) => {
    writeLf(
      join(projectRoot, ".ccode", "acceptance-log.jsonl"),
      entries.map((e) => JSON.stringify(e)).join("\n") + (entries.length ? "\n" : ""),
    );
  };
  const l1LogEntry = {
    kind: "pipeline_merge",
    goalName: "lit-search / mesa/ws-f2-search",
    sceneRef: "ws-f2-search",
    decidedAt: "2026-12-15T10:00:00Z",
    versionId: shaL1,
    reviewedSha: shaL1,
    paths: ["papers/included.json", "papers/to-fetch.md"],
  };
  writeAcceptanceEntries([l1LogEntry]);

  const reviewTemplate = PIPELINE_TEMPLATES.find((t) => t.id === "review")!;
  const steps: ProjectStepDto[] = structuredClone(reviewTemplate.steps);

  const project: ProjectDto = {
    id: "00000000-0000-4000-8000-0000000000f2",
    path: projectRoot,
    name: "碱性电解水综述 F2",
    createdAt: "2026-12-14T08:00:00Z",
    lastOpenedAt: "2026-12-16T08:00:00Z",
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
    version: "v-f2-1",
  };

  const searchWorkspace: WorkspaceDto = {
    id: "ws-f2-search",
    repoPath: projectRoot,
    repoName: project.name,
    name: "lit-search",
    branch: "mesa/ws-f2-search",
    worktreePath: searchWorktreePath,
    baseBranch: "main",
    portBase: 18500,
    status: "active",
    createdAt: "2026-12-15T08:00:00Z",
    archivedAt: null,
    mergedAt: null,
    staleUpstream: null,
    setupResult: null,
    projectId: project.id,
  };
  const notesWorkspace: WorkspaceDto = {
    id: "ws-f2-notes",
    repoPath: projectRoot,
    repoName: project.name,
    name: "lit-notes",
    branch: "mesa/ws-f2-notes",
    worktreePath: notesWorktreePath,
    baseBranch: "main",
    portBase: 18510,
    status: "archived",
    createdAt: "2026-12-15T11:00:00Z",
    archivedAt: "2026-12-15T13:00:00Z",
    mergedAt: "2026-12-15T13:00:00Z",
    staleUpstream: null,
    setupResult: null,
    projectId: project.id,
  };
  const outlineWorkspace: WorkspaceDto = {
    id: "ws-f2-outline",
    repoPath: projectRoot,
    repoName: project.name,
    name: "outline",
    branch: "mesa/ws-f2-outline",
    worktreePath: outlineWorktreePath,
    baseBranch: "main",
    portBase: 18520,
    status: "archived",
    createdAt: "2026-12-15T14:00:00Z",
    archivedAt: "2026-12-15T16:00:00Z",
    mergedAt: "2026-12-15T16:00:00Z",
    staleUpstream: null,
    setupResult: null,
    projectId: project.id,
  };
  const draftWorkspace: WorkspaceDto = {
    id: "ws-f2-draft",
    repoPath: projectRoot,
    repoName: project.name,
    name: "draft",
    branch: "mesa/ws-f2-draft",
    worktreePath: draftWorktreePath,
    baseBranch: "main",
    portBase: 18530,
    status: "archived",
    createdAt: "2026-12-15T17:00:00Z",
    archivedAt: "2026-12-15T20:00:00Z",
    mergedAt: "2026-12-15T20:00:00Z",
    staleUpstream: null,
    setupResult: null,
    projectId: project.id,
  };
  const workspaces: WorkspaceDto[] = [
    searchWorkspace,
    notesWorkspace,
    outlineWorkspace,
    draftWorkspace,
  ];

  const mainKey = `project-main:${pathKey(projectRoot, isWindows)}`;
  const mainRun: RunDto = {
    id: "run-f2-main",
    agent: "claude-code",
    profileId: "p-claude",
    projectId: project.id,
    projectRoot,
    workspaceId: null,
    isolation: "root",
    isolationPath: projectRoot,
    runtime: "local_cli",
    reuseKey: mainKey,
    sessionId: "sess-f2-main",
    status: "running",
    createdAt: "2026-12-16T08:00:00Z",
    closedAt: null,
    exitCode: null,
    summary: "碱性电解水综述主对话",
    internal: false,
    taskKind: "chat",
  };
  const mainSession: SessionMetaDto = {
    agent: "claude-code",
    id: "sess-f2-main",
    title: "碱性电解水综述 F2",
    projectPath: projectRoot,
    createdAt: "2026-12-16T08:00:00Z",
    updatedAt: "2026-12-16T08:05:00Z",
    messageCount: 2,
    filePath: cliSessionFilePath,
    workspace: null,
    internal: false,
    handoffFromAgent: null,
    handoffFromSession: null,
    taskId: null,
    taskName: null,
  };

  function hashDownstreamAndSessionFiles(): Record<string, string> {
    const trackedRel = [
      "notes/index.json",
      "notes/050-nimo-dissolution.md",
      "notes/103-stack-degradation.md",
      "notes/104-ohmic-drop.md",
      "notes/handoff.md",
      "references.bib",
      "outline.md",
      "manuscript/draft.md",
    ];
    const out: Record<string, string> = {
      __cliSession: sha256File(cliSessionFilePath),
    };
    for (const rel of trackedRel) {
      const abs = join(projectRoot, ...rel.split("/"));
      if (existsSync(abs)) out[rel] = sha256File(abs);
    }
    return out;
  }

  function adoptSearchCandidate(adoptOpts?: {
    omitGitCommit?: boolean;
    omitAcceptanceLog?: boolean;
  }) {
    const candInc = readFileSync(join(searchWorktreePath, "papers", "included.json"), "utf8");
    const candFetch = readFileSync(join(searchWorktreePath, "papers", "to-fetch.md"), "utf8");
    writeLf(join(projectRoot, "papers", "included.json"), candInc);
    writeLf(join(projectRoot, "papers", "to-fetch.md"), candFetch);
    searchWorkspace.status = "archived";
    searchWorkspace.archivedAt = "2026-12-16T10:00:00Z";
    searchWorkspace.mergedAt = "2026-12-16T10:00:00Z";
    if (!adoptOpts?.omitGitCommit) {
      gitHistoryIncludedBySha.set(shaL2, candInc);
      gitHistoryIncludedBySha.set(`${shaL2}^1`, l1JsonText);
    }
    if (adoptOpts?.omitAcceptanceLog) {
      writeAcceptanceEntries([]);
    } else {
      writeAcceptanceEntries([
        l1LogEntry,
        {
          kind: "pipeline_merge",
          goalName: "lit-search / mesa/ws-f2-search",
          sceneRef: "ws-f2-search",
          decidedAt: "2026-12-16T10:00:00Z",
          versionId: shaL2,
          reviewedSha: shaL2,
          paths: ["papers/included.json", "papers/to-fetch.md"],
        },
      ]);
    }
  }

  function computeVersionDiffFromDisk(): ResearchVersionDiffDto {
    const formalPath = join(projectRoot, "papers", "included.json");
    const formalText = existsSync(formalPath) ? readFileSync(formalPath, "utf8") : null;
    const hasActiveCand =
      searchWorkspace.status === "active" &&
      !searchWorkspace.mergedAt &&
      existsSync(join(searchWorktreePath, "papers", "included.json"));

    const probeFoundIds = (jsonText: string): Set<string> => {
      const recs = parseNormalizedIncludedRecords(jsonText, { onlyIncluded: true }) ?? [];
      const missing = recs.filter((r) => !r.hasFulltext);
      const hits = matchPapersInDir(
        projectRoot,
        missing.map((r) => ({
          title: r.title,
          url: r.doi ? `https://doi.org/${r.doi}` : "",
        })),
      );
      const ids = new Set<string>();
      missing.forEach((r, idx) => {
        if (hits[idx] && r.id) ids.add(r.id);
      });
      return ids;
    };

    if (hasActiveCand) {
      const candText = readFileSync(join(searchWorktreePath, "papers", "included.json"), "utf8");
      const candRecs =
        parseNormalizedIncludedRecords(candText, {
          onlyIncluded: true,
          foundFulltextIds: probeFoundIds(candText),
        }) ?? [];
      if (!formalText) {
        return {
          mode: "no_formal_baseline",
          freshness: "no_baseline",
          freshnessLabel: "尚无正式版本",
          formalCount: 0,
          candidateCount: candRecs.length,
          added: [],
          completed: [],
          removed: [],
          unchangedCount: 0,
          ambiguous: [],
          hasChanges: false,
          headline: `首轮候选 ${candRecs.length} 篇待审`,
        };
      }
      const formalRecs =
        parseNormalizedIncludedRecords(formalText, { onlyIncluded: true }) ?? [];
      const cmp = compareIncludedRecords(formalRecs, candRecs);
      const hasChanges =
        cmp.added.length > 0 ||
        cmp.completed.length > 0 ||
        cmp.removed.length > 0 ||
        cmp.ambiguous.length > 0;
      return {
        mode: "candidate_vs_formal",
        freshness: "candidate_pending",
        freshnessLabel: "候选待审（下游仍用正式版本）",
        stepName: steps[0]?.name ?? null,
        workspaceName: searchWorkspace.name,
        candidateWorktreePath: searchWorktreePath,
        formalCount: formalRecs.length,
        candidateCount: candRecs.length,
        added: cmp.added,
        completed: cmp.completed,
        removed: cmp.removed,
        unchangedCount: cmp.unchangedCount,
        ambiguous: cmp.ambiguous,
        hasChanges,
        headline: formatCandidateDiffHeadline(formalRecs.length, candRecs.length, cmp),
      };
    }

    if (!formalText) {
      return {
        mode: "no_formal_baseline",
        freshness: "no_baseline",
        freshnessLabel: "尚无正式版本",
        formalCount: 0,
        added: [],
        completed: [],
        removed: [],
        unchangedCount: 0,
        ambiguous: [],
        hasChanges: false,
        headline: "尚无正式清单",
      };
    }

    const currentRecs =
      parseNormalizedIncludedRecords(formalText, {
        onlyIncluded: true,
        foundFulltextIds: probeFoundIds(formalText),
      }) ?? [];
    const logPath = join(projectRoot, ".ccode", "acceptance-log.jsonl");
    const searchPrefix = `${searchWorkspace.name} / `;
    const logLines = existsSync(logPath)
      ? readFileSync(logPath, "utf8")
          .split(/\r?\n/)
          .filter(Boolean)
          .map((l) => JSON.parse(l) as Record<string, unknown>)
          .filter(
            (e) =>
              e.kind === "pipeline_merge" &&
              (e.sceneRef === searchWorkspace.id ||
                String(e.goalName ?? "").startsWith(searchPrefix) ||
                (Array.isArray(e.paths) &&
                  e.paths.some((p) => String(p).replace(/\\/g, "/") === "papers/included.json"))),
          )
      : [];

    if (logLines.length === 0) {
      return {
        mode: "formal_vs_previous",
        freshness: "unknown",
        freshnessLabel: "无法判断是否最新",
        freshnessReason:
          "未找到验收保存记录（.ccode/acceptance-log.jsonl 中无该步骤的合并记录），无法读取上一版正式清单",
        stepName: steps[0]?.name ?? null,
        workspaceName: searchWorkspace.name,
        formalCount: currentRecs.length,
        added: [],
        completed: [],
        removed: [],
        unchangedCount: 0,
        ambiguous: [],
        hasChanges: false,
        headline: "无法判断是否最新",
      };
    }

    const latest = logLines[logLines.length - 1]!;
    const latestSha = String(latest.versionId ?? "");
    if (!gitHistoryIncludedBySha.has(latestSha) && logLines.length >= 2) {
      return {
        mode: "formal_vs_previous",
        freshness: "unknown",
        freshnessLabel: "无法判断是否最新",
        freshnessReason: `Git 历史中找不到验收记录指向的提交 ${latestSha.slice(0, 8)}，无法读取上一版正式清单`,
        stepName: steps[0]?.name ?? null,
        workspaceName: searchWorkspace.name,
        formalCount: currentRecs.length,
        currentVersionId: latestSha,
        added: [],
        completed: [],
        removed: [],
        unchangedCount: 0,
        ambiguous: [],
        hasChanges: false,
        headline: "无法判断是否最新",
      };
    }

    if (logLines.length === 1 && !gitHistoryIncludedBySha.has(`${latestSha}^1`)) {
      return {
        mode: "initial_formal",
        freshness: "initial",
        freshnessLabel: "首个正式版本",
        formalCount: currentRecs.length,
        currentVersionId: latestSha,
        added: [],
        completed: [],
        removed: [],
        unchangedCount: currentRecs.length,
        ambiguous: [],
        hasChanges: false,
        headline: `首个正式清单已保存（共 ${currentRecs.length} 篇）`,
      };
    }

    const prevSha =
      (gitHistoryIncludedBySha.has(`${latestSha}^1`) ? `${latestSha}^1` : null) ??
      String(logLines[logLines.length - 2]?.versionId ?? "");
    const prevRaw = gitHistoryIncludedBySha.get(prevSha);
    if (!prevRaw) {
      return {
        mode: "formal_vs_previous",
        freshness: "unknown",
        freshnessLabel: "无法判断是否最新",
        freshnessReason: `无法从 Git 历史读取上一版 papers/included.json（提交 ${prevSha.slice(0, 8)} 对象缺失）`,
        formalCount: currentRecs.length,
        currentVersionId: latestSha,
        added: [],
        completed: [],
        removed: [],
        unchangedCount: 0,
        ambiguous: [],
        hasChanges: false,
        headline: "无法判断是否最新",
      };
    }

    const prevRecs = parseNormalizedIncludedRecords(prevRaw, { onlyIncluded: true }) ?? [];
    const cmp = compareIncludedRecords(prevRecs, currentRecs);
    const parts = [
      `新增 ${cmp.added.length}`,
      `补齐 ${cmp.completed.length}`,
      `删除 ${cmp.removed.length}`,
    ];
    if (cmp.ambiguous.length > 0) parts.push(`需你确认 ${cmp.ambiguous.length}`);
    return {
      mode: "formal_vs_previous",
      freshness: "compared",
      freshnessLabel: "已对比上一正式版本",
      stepName: steps[0]?.name ?? null,
      workspaceName: searchWorkspace.name,
      formalCount: currentRecs.length,
      previousFormalCount: prevRecs.length,
      currentVersionId: latestSha,
      previousVersionId: prevSha,
      added: cmp.added,
      completed: cmp.completed,
      removed: cmp.removed,
      unchangedCount: cmp.unchangedCount,
      ambiguous: cmp.ambiguous,
      hasChanges:
        cmp.added.length > 0 ||
        cmp.completed.length > 0 ||
        cmp.removed.length > 0 ||
        cmp.ambiguous.length > 0,
      headline: `正式清单 ${prevRecs.length} → ${currentRecs.length}：${parts.join("、")}`,
    };
  }

  function computeDownstreamImpactFromDisk(): ResearchImpactReportDto {
    const diff = computeVersionDiffFromDisk();
    if (diff.mode !== "formal_vs_previous" || diff.freshness !== "compared") {
      return {
        diff,
        hasDownstreamArtifacts: true,
        reuseUnchangedNote: null,
        groups: [],
        followupOptions: [],
        stateDeltaSummary: diff.headline,
      };
    }

    const indexRaw = readFileSync(join(projectRoot, "notes", "index.json"), "utf8");
    const indexArr = JSON.parse(indexRaw) as Array<Record<string, unknown>>;
    const bibRaw = readFileSync(join(projectRoot, "references.bib"), "utf8");
    const outlineRaw = readFileSync(join(projectRoot, "outline.md"), "utf8");
    const draftRaw = readFileSync(join(projectRoot, "manuscript", "draft.md"), "utf8");

    const scanLines = (rel: string, content: string, bibKey: string, doi: string): ImpactLocationDto[] => {
      const doiNorm = normalizeBareDoi(doi);
      const out: ImpactLocationDto[] = [];
      content.split(/\r?\n/).forEach((ln, idx) => {
        if (
          (bibKey && lineMentionsKey(ln, bibKey)) ||
          (doiNorm && ln.toLowerCase().includes(doiNorm))
        ) {
          out.push({ file: rel, line: idx + 1, exists: true, snippet: ln.trim() });
        }
      });
      return out;
    };

    const notesItems: ImpactItemDto[] = [];
    diff.added.forEach((a, idx) => {
      notesItems.push({
        id: `notes:added:${a.recordKey}:${idx}`,
        category: "notes",
        changeKind: "added_need_read",
        recordKey: a.recordKey,
        bibKey: a.bibKey || null,
        title: `新增待补读：《${a.title}》`,
        basis: `记录 ${a.recordKey} 为本轮新纳入文献（papers/included.json${a.sourceLine ? ` 第 ${a.sourceLine} 行` : ""}），尚未建立精读笔记`,
        advisoryOnly: false,
        locations: [{ file: "papers/included.json", line: a.sourceLine ?? 1, exists: true, snippet: a.title }],
      });
    });

    diff.completed.forEach((c, idx) => {
      const rec = c.target;
      const idxHit = indexArr.find(
        (r) => r.id === rec.id || r.id === c.base.id || (rec.bibKey && r.bibKey === rec.bibKey),
      );
      const notePath = typeof idxHit?.notePath === "string" ? idxHit.notePath : "";
      const locs: ImpactLocationDto[] = [{ file: "notes/index.json", line: 1, exists: true }];
      if (notePath) {
        locs.push({
          file: notePath,
          line: 1,
          exists: existsSync(join(projectRoot, ...notePath.split("/"))),
        });
      }
      notesItems.push({
        id: `notes:completed:${rec.recordKey}:${idx}`,
        category: "notes",
        changeKind: "completed_need_reread",
        recordKey: rec.recordKey,
        bibKey: rec.bibKey || c.base.bibKey || null,
        title: `补齐全文待补读复核：《${rec.title}》`,
        basis: `记录 ${rec.recordKey} 原为仅摘要，现已补齐全文（${rec.pdf}，按 ${c.matchedBy} 匹配）${notePath ? `；需在原笔记 ${notePath} 上补读并复核证据` : ""}`,
        advisoryOnly: false,
        locations: locs,
      });
    });

    const outlineItems: ImpactItemDto[] = [];
    const manuscriptItems: ImpactItemDto[] = [];

    diff.removed.forEach((rem, idx) => {
      const idxHit = indexArr.find((r) => r.id === rem.id || (rem.bibKey && r.bibKey === rem.bibKey));
      const bibKey = rem.bibKey || (typeof idxHit?.bibKey === "string" ? idxHit.bibKey : "");
      const notePath = typeof idxHit?.notePath === "string" ? idxHit.notePath : "";
      const locs: ImpactLocationDto[] = [];
      if (idxHit) locs.push({ file: "notes/index.json", line: 1, exists: true });
      if (notePath) {
        locs.push({
          file: notePath,
          line: 1,
          exists: existsSync(join(projectRoot, ...notePath.split("/"))),
        });
      }
      bibRaw.split(/\r?\n/).forEach((ln, lineIdx) => {
        if (bibKey && ln.includes(`{${bibKey},`)) {
          locs.push({ file: "references.bib", line: lineIdx + 1, exists: true, snippet: ln.trim() });
        }
      });
      if (locs.length > 0) {
        notesItems.push({
          id: `notes:removed:${rem.recordKey}:${idx}`,
          category: "notes",
          changeKind: "removed_residual",
          recordKey: rem.recordKey,
          bibKey: bibKey || null,
          title: `已删除记录残留笔记与引文：《${rem.title}》`,
          basis: `记录 ${rem.recordKey} 已从正式清单移出，仍保留 ${locs.map((l) => l.file).join("、")}`,
          advisoryOnly: false,
          locations: locs,
        });
      }

      const outlineHits = scanLines("outline.md", outlineRaw, bibKey, rem.doi);
      if (outlineHits.length > 0) {
        outlineItems.push({
          id: `outline:removed:${rem.recordKey}`,
          category: "outline",
          changeKind: "removed_citation",
          recordKey: rem.recordKey,
          bibKey: bibKey || null,
          title: `大纲仍引用已删除记录 @${bibKey}（outline.md）`,
          basis: `已从正式清单移出的记录 ${rem.recordKey}（@${bibKey}）在 outline.md ${outlineHits.map((h) => `第 ${h.line} 行`).join("、")} 出现引用`,
          advisoryOnly: false,
          locations: outlineHits,
        });
      }

      const msHits = scanLines("manuscript/draft.md", draftRaw, bibKey, rem.doi);
      if (msHits.length > 0) {
        manuscriptItems.push({
          id: `manuscript:removed:${rem.recordKey}`,
          category: "manuscript",
          changeKind: "removed_citation",
          recordKey: rem.recordKey,
          bibKey: bibKey || null,
          title: `稿件仍引用已删除记录 @${bibKey}（manuscript/draft.md）`,
          basis: `已从正式清单移出的记录 ${rem.recordKey}（@${bibKey}）在 manuscript/draft.md ${msHits.map((h) => `第 ${h.line} 行`).join("、")} 出现引用；系统不会静默改稿`,
          advisoryOnly: false,
          locations: msHits,
        });
      }
    });

    if (diff.added.length > 0 || diff.completed.length > 0) {
      outlineItems.push({
        id: "outline:advisory:outline.md",
        category: "outline",
        changeKind: "manual_review_advisory",
        title: "建议人工复核大纲章节覆盖（outline.md）",
        basis: "新增或补齐文献读完后可能改变相关小节的证据分布，建议人工复核大纲（系统不对文字结论的科学影响做机械判定）",
        advisoryOnly: true,
        locations: [{ file: "outline.md", line: 9, exists: true }],
      });
      manuscriptItems.push({
        id: "manuscript:advisory:manuscript/draft.md",
        category: "manuscript",
        changeKind: "manual_review_advisory",
        title: "建议人工复核稿件结论与引用（manuscript/draft.md）",
        basis: "新笔记可能涉及的稿件结论仅建议人工复核；系统不对文字结论的科学影响做机械判定，也不会未经授权改写初稿",
        advisoryOnly: true,
        locations: [{ file: "manuscript/draft.md", line: 1, exists: true }],
      });
    }

    const groups: ImpactGroupDto[] = [
      {
        key: "notes",
        label: "精读笔记",
        summary: `新增 ${diff.added.length} 篇待补读；其余 ${diff.unchangedCount} 篇复用既有笔记`,
        items: notesItems,
      },
      {
        key: "outline",
        label: "大纲",
        summary: outlineItems.some((i) => !i.advisoryOnly)
          ? "定位到已删除记录在大纲中的引用行号"
          : "建议补读后人工复核大纲章节覆盖",
        items: outlineItems,
      },
      {
        key: "manuscript",
        label: "稿件",
        summary: manuscriptItems.some((i) => !i.advisoryOnly)
          ? "定位到已删除记录在稿件中的引用行号，不自动改稿"
          : "新笔记可能涉及的结论建议人工复核",
        items: manuscriptItems,
      },
    ];

    const followupOptions: ImpactFollowupOptionDto[] = [];
    if (diff.added.length > 0) {
      followupOptions.push({
        id: "read_added",
        label: `精读新增 ${diff.added.length} 篇`,
        description: `仅补读新纳入的 ${diff.added.length} 篇，其余 ${diff.unchangedCount} 篇未变文献复用既有笔记`,
        defaultChecked: true,
        targetStepName: steps[1]?.name ?? null,
      });
    }
    if (diff.completed.length > 0) {
      followupOptions.push({
        id: "reread_completed",
        label: `补读并复核 ${diff.completed.length} 篇`,
        description: "对原本仅摘要、现已补到全文的文献补读正文并复核既有证据",
        defaultChecked: true,
        targetStepName: steps[1]?.name ?? null,
      });
    }
    followupOptions.push(
      {
        id: "check_outline",
        label: "检查大纲",
        description: "核对大纲中受影响的引用键与章节覆盖（默认不自动勾选）",
        defaultChecked: false,
        targetStepName: steps[2]?.name ?? null,
      },
      {
        id: "check_draft_citations",
        label: "检查初稿引用",
        description: "核对初稿中的受影响引用键与待复核段落（默认不自动勾选，绝不静默改稿）",
        defaultChecked: false,
        targetStepName: steps[3]?.name ?? null,
      },
    );

    const reuseUnchangedNote =
      diff.unchangedCount > 0
        ? `其余 ${diff.unchangedCount} 篇未变文献直接复用既有笔记，无需重读`
        : null;

    return {
      diff,
      hasDownstreamArtifacts: true,
      reuseUnchangedNote,
      groups,
      followupOptions,
      stateDeltaSummary: `${diff.headline}${reuseUnchangedNote ? `（${reuseUnchangedNote}）` : ""}`,
    };
  }

  function createTauriInvokeStub(overrides?: {
    onInvoke?: (cmd: string, args: Record<string, unknown>) => unknown;
  }) {
    const calls: Array<{ cmd: string; args: Record<string, unknown> }> = [];
    const invoke = async (cmd: string, rawArgs: Record<string, unknown> = {}): Promise<unknown> => {
      calls.push({ cmd, args: rawArgs });
      if (overrides?.onInvoke) {
        const custom = await overrides.onInvoke(cmd, rawArgs);
        if (custom !== undefined) return custom;
      }
      if (cmd === "list_projects") return [structuredClone(project)];
      if (cmd === "list_sessions") return [structuredClone(mainSession)];
      if (cmd === "read_project_config") return structuredClone(configRead);
      if (cmd === "list_workspaces") return structuredClone(workspaces);
      if (cmd === "run_list") return [structuredClone(mainRun)];
      if (cmd === "research_version_diff") return computeVersionDiffFromDisk();
      if (cmd === "research_downstream_impact") return computeDownstreamImpactFromDisk();
      if (cmd === "to_fetch_progress" || cmd === "to_fetch_progress_readonly") {
        const root = String(rawArgs.projectRoot ?? projectRoot);
        const items = (rawArgs.items as { title: string; url: string }[] | undefined) ?? [];
        return matchPapersInDir(root, items);
      }
      if (cmd === "read_research_ledger" || cmd === "read_file_preview") {
        const abs = resolve(String(rawArgs.path ?? ""));
        if (!existsSync(abs)) throw new Error(`文件不存在: ${abs}`);
        return { text: readFileSync(abs, "utf8"), truncated: false, revision: "rev-f2", readOnlyReason: null };
      }
      if (cmd === "workspace_health") {
        const id = typeof rawArgs.id === "string" ? rawArgs.id : "";
        const isUnmergedSearch =
          id === searchWorkspace.id && searchWorkspace.status === "active" && !searchWorkspace.mergedAt;
        return {
          uncommitted: false,
          ahead: isUnmergedSearch ? 1 : 0,
          conflict: false,
          staleBase: false,
          readyToMerge: isUnmergedSearch,
          worktreeHead: "b".repeat(40),
        };
      }
      if (cmd === "get_session_conversation_page") {
        return { messages: [], cursor: null, hasMore: false };
      }
      if (cmd === "home_dir") return join(baseDir, "home");
      if (cmd === "cli_default_permission") return { tier: null };
      if (cmd === "combo_surface") return {};
      if (cmd === "git_status") return { isRepo: true, files: [] };
      return /exist|list|files|refs|paths|search/i.test(cmd) ? [] : null;
    };
    return { calls, invoke };
  }

  return {
    baseDir,
    projectRoot,
    searchWorktreePath,
    cliSessionFilePath,
    isWindows,
    project,
    configRead,
    steps,
    searchWorkspace,
    notesWorkspace,
    outlineWorkspace,
    draftWorkspace,
    workspaces,
    mainRun,
    mainSession,
    shaL1,
    shaL2,
    gitHistoryIncludedBySha,
    hashDownstreamAndSessionFiles,
    adoptSearchCandidate,
    createTauriInvokeStub,
    cleanup: () => rmSync(baseDir, { recursive: true, force: true }),
  };
}
