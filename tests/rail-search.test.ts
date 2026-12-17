import assert from "node:assert/strict";
import test from "node:test";
import {
  buildCrossProjectLitReusePlan,
  clusterCrossProjectPapers,
  createProjectScopedQueryGate,
  openSearchHitForViewing,
  tieredWorkspaceSearch,
} from "../src/cross-project-lit-reuse.ts";
import { RAIL_SEARCH_RECENT, railSearch, type RailSearchChat, type RailSearchProject } from "../src/rail-search.ts";
import { locateExactSentenceInMessages } from "../src/session-search.ts";
import {
  deriveSessionExecutionState,
  describeSessionArchiveImpact,
  planCloseViewOutcome,
} from "../src/session-tree-queue.ts";

const chat = (key: string, title: string, folder: string, updatedAt: string | null): RailSearchChat<null> => ({
  key,
  title,
  fullTitle: `1024|功能|${title}`,
  folder,
  updatedAt,
  data: null,
});
const project = (key: string, name: string, path: string): RailSearchProject<null> => ({ key, name, path, data: null });

const CHATS = [
  chat("a", "启动动画优化", "ccode", "2026-10-23T05:00:00Z"),
  chat("b", "随手聊对话与文件夹切换", "随手聊", "2026-10-24T07:00:00Z"),
  chat("c", "出图模型不可用", "ccode", "2026-10-24T01:00:00Z"),
  chat("d", "整理数据", "Mesa 示例课题", "2026-10-20T01:00:00Z"),
];
const PROJECTS = [project("p1", "ccode", "/Users/x/Documents/Ccode"), project("p2", "Mesa 示例课题", "/Users/x/Documents/Mesa")];

test("不输入时只列最近对话，按更新时间从新到旧", () => {
  const hits = railSearch(CHATS, PROJECTS, "  ");
  assert.deepEqual(
    hits.map((h) => `${h.kind}:${h.item.key}`),
    ["chat:b", "chat:c", "chat:a", "chat:d"],
  );
});

test("不输入时最多列 RAIL_SEARCH_RECENT 段，重复的对话只列一次", () => {
  const many = Array.from({ length: RAIL_SEARCH_RECENT + 10 }, (_, i) =>
    chat(`k${i}`, `对话${i}`, "随手聊", `2026-10-${String((i % 28) + 1).padStart(2, "0")}T00:00:00Z`),
  );
  assert.equal(railSearch(many, [], "").length, RAIL_SEARCH_RECENT);
  assert.equal(railSearch([CHATS[0], CHATS[0]], [], "").length, 1);
});

test("输入后项目在前、对话在后，不分大小写", () => {
  const hits = railSearch(CHATS, PROJECTS, "CCODE");
  assert.deepEqual(
    hits.map((h) => `${h.kind}:${h.item.key}`),
    ["project:p1", "chat:c", "chat:a"],
  );
});

test("标题命中的对话排在只有文件夹名命中的前面", () => {
  const list = [chat("x", "示例数据清洗", "随手聊", "2026-10-01T00:00:00Z"), CHATS[3]];
  const hits = railSearch(list, [], "示例");
  assert.deepEqual(hits.map((h) => h.item.key), ["x", "d"]);
});

test("多个词每个都要命中，可以分别落在标题和文件夹名上", () => {
  assert.deepEqual(
    railSearch(CHATS, [], "动画 ccode").map((h) => h.item.key),
    ["a"],
  );
  assert.deepEqual(railSearch(CHATS, [], "动画 随手聊"), []);
});

test("完整标题里的类型也搜得到；项目按路径也能命中", () => {
  assert.equal(railSearch(CHATS, [], "功能").length, CHATS.length);
  assert.deepEqual(
    railSearch([], PROJECTS, "documents/mesa").map((h) => h.item.key),
    ["p2"],
  );
});


test("状态筛选与关键词同时生效；状态筛选不混入项目，未知状态不冒充在跑", () => {
  const list: RailSearchChat<null>[] = [
    { ...CHATS[0], state: "working" }, { ...CHATS[1], state: "confirm" },
    { ...CHATS[2], state: "unread" }, CHATS[3],
  ];
  assert.deepEqual(railSearch(list, PROJECTS, "", "working").map((h) => h.item.key), ["a"]);
  assert.deepEqual(railSearch(list, PROJECTS, "", "confirm").map((h) => h.item.key), ["b"]);
  assert.deepEqual(railSearch(list, PROJECTS, "ccode", "unread").map((h) => h.item.key), ["c"]);
  assert.deepEqual(railSearch(list, PROJECTS, "动画", "unread"), []);
  assert.equal(railSearch(list, PROJECTS, "", "all").length, 4);
});

test("R20 (V20A / V20B)：会话搜索覆盖置顶、已归档、待发、已停、等确认与运行中筛选，且关闭视图与停止执行、归档严格分离", () => {
  const rich: RailSearchChat<null>[] = [
    { ...CHATS[0], state: "working", queuedCount: 2 },
    { ...CHATS[1], state: "confirm", pinned: true },
    { ...CHATS[2], queuedCount: 1, queuePaused: true, stopped: true },
    { ...CHATS[3], archived: true },
  ];

  // 默认无关键词「全部」不混入已归档噪音；有关键词时跨项目搜出未归档在前、已归档在后
  assert.deepEqual(railSearch(rich, PROJECTS, "", "all").map((h) => h.item.key), ["b", "c", "a"]);
  assert.deepEqual(railSearch(rich, [], "整理数据", "all").map((h) => h.item.key), ["d"]);
  assert.deepEqual(railSearch(rich, PROJECTS, "", "archived").map((h) => h.item.key), ["d"]);
  assert.deepEqual(railSearch(rich, PROJECTS, "", "pinned").map((h) => h.item.key), ["b"]);
  assert.deepEqual(railSearch(rich, PROJECTS, "", "queued").map((h) => h.item.key), ["c", "a"]);
  assert.deepEqual(railSearch(rich, PROJECTS, "", "stopped").map((h) => h.item.key), ["c"]);

  // 状态派生：正在执行与待发并存不混淆；停止后标「已停 + 待发 N」；等确认独立标出
  const busyQueued = deriveSessionExecutionState({
    running: true,
    shell: false,
    attention: "working",
    queuedCount: 2,
    queuePaused: false,
  });
  assert.deepEqual(busyQueued.badges.map((b) => b.label), ["正在执行", "待发 2"]);

  const stoppedQueued = deriveSessionExecutionState({
    running: false,
    shell: true,
    attention: null,
    queuedCount: 1,
    queuePaused: true,
  });
  assert.deepEqual(stoppedQueued.badges.map((b) => b.label), ["已停", "待发 1"]);

  const waitingConfirm = deriveSessionExecutionState({
    running: true,
    shell: false,
    attention: "confirm",
    queuedCount: 0,
  });
  assert.deepEqual(waitingConfirm.badges.map((b) => b.label), ["等确认"]);

  // 关闭视图绝不停止后台执行或丢弃待发队列；归档在有运行/待确认/待发时明确列出影响
  assert.deepEqual(
    planCloseViewOutcome({ inSplitView: true, isRunning: true, hasPendingQueue: true, hasDraft: false }),
    { action: "detach_split_pane", stopsExecution: false, discardsQueue: false },
  );
  assert.deepEqual(
    planCloseViewOutcome({ inSplitView: false, isRunning: true, hasPendingQueue: false, hasDraft: false }),
    { action: "leave_active_view_keep_background", stopsExecution: false, discardsQueue: false },
  );
  assert.deepEqual(
    planCloseViewOutcome({ inSplitView: false, isRunning: false, hasPendingQueue: false, hasDraft: false }),
    { action: "close_idle_tab", stopsExecution: false, discardsQueue: false },
  );
  assert.equal(
    describeSessionArchiveImpact({ title: "空闲旧对话", running: false, awaitingConfirm: false, queuedCount: 0 }),
    null,
  );
  const impact = describeSessionArchiveImpact({
    title: "表2核查",
    running: true,
    awaitingConfirm: false,
    queuedCount: 2,
    hasDraft: true,
  });
  assert.match(impact ?? "", /AI 正在执行/);
  assert.match(impact ?? "", /2 条待发消息/);
  assert.match(impact ?? "", /未发送的草稿/);
});

test("R34 / V34A：先查当前项目决定与标题再按需查正文证据，凭正文独有词定位回原句，跨项目默认仅将正式版题录加入目标项目", () => {
  const candidates = [
    {
      id: "other-title",
      kind: "chat_title" as const,
      projectRoot: "/proj/battery",
      projectName: "钠电课题",
      title: "只纳入报告时长的初步讨论",
      updatedAt: "2026-12-16T10:00:00Z",
    },
    {
      id: "cur-body",
      kind: "chat_body" as const,
      projectRoot: "/proj/her",
      projectName: "HER综述",
      title: "1215|筛选|纳入标准复核",
      snippet: "经过组会复核，本轮筛选只纳入报告时长不低于 100 小时的稳定性实验。",
      updatedAt: "2026-12-16T09:00:00Z",
    },
    {
      id: "cur-decision",
      kind: "decision" as const,
      projectRoot: "/proj/her",
      projectName: "HER综述",
      title: "筛选决定：只纳入报告时长 ≥ 100 h 的文献",
      updatedAt: "2026-12-16T08:00:00Z",
    },
    {
      id: "priv-note",
      kind: "file" as const,
      projectRoot: "/proj/private-lab",
      projectName: "私密项目",
      title: "只纳入报告时长内部备忘",
    },
  ];

  // 1) 默认先在当前项目查决定与标题（未展开正文，报告未搜索范围；不混入其他项目）
  const tier1Only = tieredWorkspaceSearch({
    query: "只纳入报告时长",
    currentProjectRoot: "/proj/her",
    scope: "current_project",
    includeDeepContent: false,
    excludedPrivatePaths: ["/proj/private-lab"],
    candidates,
  });
  assert.deepEqual(
    tier1Only.hits.map((h) => h.id),
    ["cur-decision"],
  );
  assert.ok(tier1Only.unindexedScopes.some((s) => s.includes("按需展开搜索")));

  // 2) 按需展开正文与全部项目：当前项目决定与正文排在其他项目前面，私密目录仍被排除
  const expanded = tieredWorkspaceSearch({
    query: "只纳入报告时长",
    currentProjectRoot: "/proj/her",
    scope: "all_projects",
    includeDeepContent: true,
    pendingSessionIndexCount: 3,
    excludedPrivatePaths: ["/proj/private-lab"],
    candidates,
  });
  assert.deepEqual(
    expanded.hits.map((h) => h.id),
    ["cur-decision", "cur-body", "other-title"],
  );
  assert.equal(expanded.hits[0]?.canSelectForCrossProjectImport, false);
  assert.equal(expanded.hits[2]?.canSelectForCrossProjectImport, true);
  assert.ok(expanded.unindexedScopes.some((s) => s.includes("3 段对话")));

  // 3) railSearch 当前项目优先与仅当前项目范围过滤
  const scopedChats = [
    chat("other", "过电位统计口径", "钠电课题", "2026-12-16T10:00:00Z"),
    chat("cur", "过电位实验汇总", "HER综述", "2026-12-15T10:00:00Z"),
  ];
  assert.deepEqual(
    railSearch(scopedChats, [], "过电位", "all", {
      currentFolder: "HER综述",
      scope: "current_project",
    }).map((h) => h.item.key),
    ["cur"],
  );
  assert.deepEqual(
    railSearch(scopedChats, [], "过电位", "all", {
      currentFolder: "HER综述",
      scope: "all_projects",
    }).map((h) => h.item.key),
    ["cur", "other"],
  );

  // 4) 凭正文独有词精确回到原消息原句与字符偏移
  const messages = [
    {
      role: "user" as const,
      timestamp: "2026-12-15T09:00:00Z",
      blocks: [{ kind: "text" as const, text: "请帮我核对表 2 里的催化剂稳定性条件。" }],
    },
    {
      role: "assistant" as const,
      timestamp: "2026-12-15T09:01:00Z",
      blocks: [
        {
          kind: "text" as const,
          text: "核对完毕。第一批文献采用恒电位法。其中样品 Pt-Ru/C 在酸性介质中呈现独特的双峰塔菲尔斜率拐点，过电位仅 18 mV。后续将按此归档。",
        },
      ],
    },
  ];
  const loc = locateExactSentenceInMessages(messages, "双峰塔菲尔斜率拐点");
  assert.ok(loc);
  assert.equal(loc.messageIndex, 1);
  assert.equal(loc.blockIndex, 0);
  assert.equal(
    loc.sentence,
    "其中样品 Pt-Ru/C 在酸性介质中呈现独特的双峰塔菲尔斜率拐点，过电位仅 18 mV。",
  );
  assert.equal(
    messages[1].blocks[0].text.slice(loc.charStart, loc.charEnd),
    loc.sentence,
  );

  // 5) 同一篇论文的预印本与正式版有明确依据时自动推荐正式版，且跨项目带入默认只加入题录
  const clusters = clusterCrossProjectPapers([
    {
      recordId: "rec-pre",
      projectRoot: "/proj/old",
      projectName: "旧课题",
      title: " Operando spectroscopy of single-atom Pt catalysts ",
      authorsYear: "Wang H, 2024",
      venue: "arXiv",
      doiOrLink: "https://doi.org/10.48550/arXiv.2402.09876",
      hasNote: true,
      hasFullTextPdf: true,
    },
    {
      recordId: "rec-pub",
      projectRoot: "/proj/old",
      projectName: "旧课题",
      title: "Operando spectroscopy of single-atom Pt catalysts",
      authorsYear: "Wang H, 2025",
      venue: "Nature Catalysis",
      doiOrLink: "https://doi.org/10.1038/s41929-025-01234-5",
      preprintIdOrDoi: "arXiv:2402.09876",
      hasNote: true,
      hasFullTextPdf: true,
      hasVerifiedExcerpts: true,
    },
  ]);
  assert.equal(clusters.length, 1);
  assert.equal(clusters[0].preferredVersion.recordId, "rec-pub");
  assert.equal(clusters[0].preferredVersion.versionKind, "published");
  assert.ok(clusters[0].preprintRelation);
  assert.equal(
    clusters[0].preprintRelation?.preprintIdentifier,
    "10.48550/arxiv.2402.09876",
  );

  const reusePlan = buildCrossProjectLitReusePlan({
    cluster: clusters[0],
    targetProjectRoot: "/proj/her",
    targetProjectName: "HER综述",
    searchScope: "all_projects",
  });
  assert.equal(reusePlan.allowed, true);
  assert.deepEqual(reusePlan.selection, {
    bibliography: true,
    notes: false,
    fullTextPdf: false,
    verifiedExcerpts: false,
  });
  assert.equal(reusePlan.destinationLedger, "papers/reading-list.md");
  assert.equal(reusePlan.mutatesFrozenInFlightIntake, false);
  assert.equal(reusePlan.readingListPayload.link, "https://doi.org/10.1038/s41929-025-01234-5");
  assert.match(reusePlan.readingListPayload.source, /Nature Catalysis.*关联预印本/);
  assert.deepEqual(reusePlan.excludedByDefault, [
    "原项目精读笔记",
    "原项目本地 PDF 全文",
    "原项目已核实摘录",
  ]);
});

test("R34 / V34B：同名不同 DOI 不误并，无依据预印本不盲目串并，旧查询慢返回不串项目，查看零自动附带原内容", () => {
  // 1) 同名不同 DOI 的两篇论文严禁合并，并打上 disambiguatedByDoi 标记
  const sameTitleDifferentDoi = clusterCrossProjectPapers([
    {
      recordId: "p1",
      projectName: "课题甲",
      title: "Electrocatalytic Hydrogen Evolution",
      authorsYear: "Zhang Y, 2025",
      venue: "Nature",
      doiOrLink: "https://doi.org/10.1038/s41586-025-00001-1",
    },
    {
      recordId: "p2",
      projectName: "课题乙",
      title: "Electrocatalytic hydrogen evolution!",
      authorsYear: "Li M, 2026",
      venue: "Science",
      doiOrLink: "10.1126/science.abc9999",
    },
    {
      recordId: "p3-unverified-preprint",
      projectName: "课题丙",
      title: "Electrocatalytic Hydrogen Evolution",
      authorsYear: "趙 K, 2024",
      venue: "arXiv",
      doiOrLink: "arXiv:2405.11111",
    },
  ]);
  assert.equal(sameTitleDifferentDoi.length, 3, "同名不同 DOI 及无关联依据的预印本必须保持各自独立");
  assert.ok(sameTitleDifferentDoi.every((c) => c.disambiguatedByDoi));

  // 未切到全部项目范围时，禁止跨项目带入其他项目文献
  const blockedScope = buildCrossProjectLitReusePlan({
    cluster: sameTitleDifferentDoi[0],
    targetProjectRoot: "/proj/her",
    targetProjectName: "HER综述",
    searchScope: "current_project",
  });
  assert.equal(blockedScope.allowed, false);
  assert.match(blockedScope.blockReason ?? "", /全部项目/);

  // 2) 旧查询慢返回在切换项目或更新关键词后一律丢弃，绝不串项目
  const gate = createProjectScopedQueryGate(true);
  const slowTicketProjA = gate.issue("D:\\Work\\ProjA", "current_project", "塔菲尔斜率");
  // 用户切到了 ProjB 并发起新搜索
  const freshTicketProjB = gate.issue("D:\\Work\\ProjB", "current_project", "过电位");
  assert.deepEqual(
    gate.accept(slowTicketProjA, "d:/work/projb", "current_project", "过电位"),
    { accepted: false, reason: "project_switched" },
  );
  assert.deepEqual(
    gate.accept(freshTicketProjB, "d:/work/projb", "current_project", "过电位"),
    { accepted: true },
  );

  // 3) 点开「查看」跨项目结果只做只读打开，绝不自动把原项目内容塞进当前输入框草稿或发给模型
  const activeDraft = {
    text: "当前正在写的半句话",
    paths: ["/proj/her/fig1.png"],
    quote: null,
  };
  const viewed = openSearchHitForViewing(
    { id: "hit-other-1", projectRoot: "/proj/battery", kind: "chat_body" },
    activeDraft,
  );
  assert.equal(viewed.mode, "view_only");
  assert.equal(viewed.sentToModel, false);
  assert.equal(viewed.attachedToComposer, false);
  assert.deepEqual(viewed.composerDraftAfter, activeDraft);
});
