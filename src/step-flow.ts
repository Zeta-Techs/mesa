import type {
  HumanTaskStateDto,
  ProjectStepDto,
  WorkspaceDriftDto,
  WorkspaceDto,
  WorkspaceHealthDto,
} from "./types.ts";
import { samePath } from "./path-utils.ts";
import { REVIEW_SAVE } from "./review-save-copy.ts";
import { isCitationStyleTask } from "./citation-style-choice.ts";
import { stepHeldActiveByAgent, type RunOverviewInput } from "./run-overview.ts";

/** 步骤内协同流程线（v3.71）的纯逻辑：把「这一步里人和 Agent 的动作」按先后排成有序节点链，
 *  全部状态派生（无状态机）。节点顺序 = 讨论种子 → before 人工事项 → agent 执行
 *  → during 人工事项（并行段） → after 人工事项（v3.97 起一律进主干——收尾项是流程的一步，
 *  沉到可选分隔线下会让用户以为它不存在） → 评审保存进项目。
 *  「当前节点」= 第一个未完成节点（currentNodeKey），组件高亮并就地展开其操作区；
 *  **可选人工事项不参与当前节点判定**——不做也能跑完，让它当「当前」会把指示卡死。
 *  例外：agent 节点的「开始/恢复工作区/去终端看看」不受当前节点门控——开始始终可用，
 *  讨论种子与开始前事项只提醒不拦（同 KickoffConfirmDialog 口径）。 */

/** 步骤执行状态的外部输入（由调用方从工作区派生：ProjectGroup 与聊天原地清单共用 deriveStepStatus 口径） */
export type StepRunStatus =
  | "pending" // 未开始（无工作区或已归档）
  | "active" // agent 进行中
  | "review" // agent 做完了待评审（含阻塞——阻塞也走评审入口）
  | "done"; // 已保存进项目

/** 步骤六态（从绑定工作区的 health/drift 与实时终端运行态派生，纯函数无双状态机） */
export type StepStatusKey =
  | "pending"
  | "active"
  | "review"
  | "blocked"
  | "done"
  | "checking";

/** 六态映射到流程线与清单读写共用的四态 `StepRunStatus` */
export function stepStatusToRunStatus(key: StepStatusKey): StepRunStatus {
  if (key === "done") return "done";
  if (key === "review" || key === "blocked") return "review";
  if (key === "active" || key === "checking") return "active";
  return "pending";
}

/**
 * 项目页（ProjectGroup）与聊天页（PendingConfirmModal 等）唯一步骤状态推导纯函数：
 * `workspaces` 应为当前项目的工作区列表；优先匹配同名 `active` 工作区，其次回退同名归档记录判定是否已保存归档。
 */
export function deriveStepStatus(
  step: ProjectStepDto,
  workspaces: readonly WorkspaceDto[],
  health: Record<string, WorkspaceHealthDto | undefined>,
  drift: Record<string, WorkspaceDriftDto | undefined> = {},
  liveInputs: RunOverviewInput[] = [],
  isWindows = false,
): { key: StepStatusKey; ws?: WorkspaceDto } {
  const ws =
    workspaces.find((w) => w.name === step.workspaceName && w.status === "active") ??
    workspaces.find((w) => w.name === step.workspaceName);
  if (step.seedComplete && (!ws || ws.status === "archived")) {
    return { key: "done", ws };
  }
  if (ws && ws.status === "archived" && ws.mergedAt) return { key: "done", ws };
  if (!ws || ws.status === "archived") return { key: "pending", ws };
  const h = health[ws.id];
  const d = drift[ws.id];
  if (d?.canResolveMerge === true || h?.conflict === true) {
    return { key: "blocked", ws };
  }
  const ahead = h?.ahead ?? 0;
  const savedAndClean = ws.status === "active" && !!ws.mergedAt && !!h && ahead === 0 && !h.uncommitted;
  const canLeaveActive = savedAndClean || (h != null && ahead > 0);
  if (stepHeldActiveByAgent(ws.worktreePath, canLeaveActive, liveInputs, isWindows)) {
    return { key: "active", ws };
  }
  if (savedAndClean) return { key: "done", ws };
  if (!h) return { key: ws.mergedAt ? "done" : "checking", ws };
  if (ahead > 0) return { key: "review", ws };
  if (h.uncommitted) return { key: "active", ws };
  return { key: "active", ws };
}

export interface PendingConfirmStepTarget {
  projectRoot: string;
  stepName: string;
  workspaceName: string;
  runStatus: StepRunStatus;
  /** 未保存步骤（runStatus !== "done"）下的活跃工作区；已保存步骤（runStatus === "done"）为 undefined */
  dataWs: WorkspaceDto | undefined;
  commitToProject: boolean;
  pendingTaskTitle: string | null;
}

/**
 * 按与项目页 StepFlow 完全一致的规则定位检索步待确认清单目标：
 * - `runStatus` 由 `deriveStepStatus` → `stepStatusToRunStatus` 派生；
 * - `activeWs` 只取同项目且 `status === "active"` 的同名工作区；
 * - `dataWs = runStatus === "done" ? undefined : activeWs`，`commitToProject = runStatus === "done"`。
 */
export function resolvePendingConfirmStepTarget(input: {
  projectRoot: string;
  steps: readonly ProjectStepDto[];
  workspaces: readonly WorkspaceDto[];
  health: Record<string, WorkspaceHealthDto | undefined>;
  drift?: Record<string, WorkspaceDriftDto | undefined>;
  liveInputs?: RunOverviewInput[];
  stepName?: string;
  isWindows?: boolean;
}): PendingConfirmStepTarget | null {
  const isWindows = input.isWindows ?? false;
  const step = input.stepName
    ? input.steps.find((s) => s.name === input.stepName)
    : input.steps.find((s) => (s.humanTasks ?? []).some((h) => isPendingConfirmTaskTitle(h.title)));
  if (!step) return null;
  const pendingTask = (step.humanTasks ?? []).find((h) => isPendingConfirmTaskTitle(h.title));
  if (!input.stepName && !pendingTask) return null;
  const mine = input.workspaces.filter((w) => samePath(w.repoPath, input.projectRoot, isWindows));
  const st = deriveStepStatus(
    step,
    mine,
    input.health,
    input.drift ?? {},
    input.liveInputs ?? [],
    isWindows,
  );
  const runStatus = stepStatusToRunStatus(st.key);
  const activeWs = mine.find((w) => w.name === step.workspaceName && w.status === "active");
  const commitToProject = runStatus === "done";
  const dataWs = commitToProject ? undefined : activeWs;
  return {
    projectRoot: input.projectRoot,
    stepName: step.name,
    workspaceName: step.workspaceName,
    runStatus,
    dataWs,
    commitToProject,
    pendingTaskTitle: pendingTask?.title ?? null,
  };
}

export interface PaywallStepTarget {
  projectRoot: string;
  stepName: string;
  workspaceName: string;
  runStatus: StepRunStatus;
  /** 未保存步骤（runStatus !== "done"）下的活跃工作区；已保存步骤（runStatus === "done"）为 undefined */
  dataWs: WorkspaceDto | undefined;
  commitToProject: boolean;
  paywallTaskTitle: string | null;
}

/**
 * 按与项目页 StepFlow 及 `resolvePendingConfirmStepTarget` 完全一致的规则定位检索步待获取全文清单目标：
 * - `runStatus` 由 `deriveStepStatus` → `stepStatusToRunStatus` 派生；
 * - `activeWs` 只取同项目且 `status === "active"` 的同名工作区；
 * - `dataWs = runStatus === "done" ? undefined : activeWs`，`commitToProject = runStatus === "done"`。
 */
export function resolvePaywallStepTarget(input: {
  projectRoot: string;
  steps: readonly ProjectStepDto[];
  workspaces: readonly WorkspaceDto[];
  health: Record<string, WorkspaceHealthDto | undefined>;
  drift?: Record<string, WorkspaceDriftDto | undefined>;
  liveInputs?: RunOverviewInput[];
  stepName?: string;
  isWindows?: boolean;
}): PaywallStepTarget | null {
  const isWindows = input.isWindows ?? false;
  const step = input.stepName
    ? input.steps.find((s) => s.name === input.stepName)
    : input.steps.find((s) => (s.humanTasks ?? []).some((h) => isPaywallTaskTitle(h.title)));
  if (!step) return null;
  const paywallTask = (step.humanTasks ?? []).find((h) => isPaywallTaskTitle(h.title));
  if (!input.stepName && !paywallTask) return null;
  const mine = input.workspaces.filter((w) => samePath(w.repoPath, input.projectRoot, isWindows));
  const st = deriveStepStatus(
    step,
    mine,
    input.health,
    input.drift ?? {},
    input.liveInputs ?? [],
    isWindows,
  );
  const runStatus = stepStatusToRunStatus(st.key);
  const activeWs = mine.find((w) => w.name === step.workspaceName && w.status === "active");
  const commitToProject = runStatus === "done";
  const dataWs = commitToProject ? undefined : activeWs;
  return {
    projectRoot: input.projectRoot,
    stepName: step.name,
    workspaceName: step.workspaceName,
    runStatus,
    dataWs,
    commitToProject,
    paywallTaskTitle: paywallTask?.title ?? null,
  };
}

/** 某步骤台账/产物的唯一读源顺序（单一出处，消除 StepFlow / TaskCardsSection 分散判断）：
 *  - 未保存且存在活跃工作副本时：工作副本优先，回落项目根；
 *  - 已保存（done）或无活跃工作副本时：一律以项目根为准（不再误读旧工作副本）。 */
export function stepDataRoots(
  ws: { status?: string; worktreePath?: string; mergedAt?: string | null } | undefined,
  runStatus: StepRunStatus,
  projectPath: string,
): string[] {
  if (runStatus !== "done" && !ws?.mergedAt && ws?.status === "active" && ws.worktreePath) {
    return ws.worktreePath === projectPath ? [projectPath] : [ws.worktreePath, projectPath];
  }
  return [projectPath];
}

/**
 * 「去评审」：待评审必给；进行中只在 Agent 正在出字/等确认时藏起来。
 * CLI 收完这一轮后进程还坐在提示符上，步骤仍是进行中——精读/大纲就是这样给入口的。
 */
export function reviewActionVisible(
  runStatus: StepRunStatus,
  agentBusy = false,
): boolean {
  if (runStatus === "review") return true;
  if (runStatus === "active") return !agentBusy;
  return false;
}

export interface StepFlowNode {
  key: string;
  kind: "discuss" | "input" | "human" | "agent" | "review";
  /** 版式分区：main = 主干（必须发生的先后链）；optional = 可选补充（沉到分隔线下）。
   *  可选项不进主干还有个要紧的副作用——它们不再抢「当前节点」：
   *  一个永远不打勾的可选项会把当前指示卡死在那儿，后面的节点永远轮不到 */
  section: "main" | "optional";
  label: string;
  /** 引导小字（落点说明/时机说明） */
  hint?: string;
  done: boolean;
  /** 显示在主干但不抢当前节点（默认即有效答案：稿件载体 Markdown、Blender 不需要） */
  skipCurrent?: boolean;
  /** human 节点对应的人工事项（勾选/提交产物回传用） */
  human?: HumanTaskStateDto;
  /** 保存进项目之后才用得上的收尾（同步文献库、继续精读、导入文件）：可选区里单独归到「保存后可做」 */
  afterSave?: boolean;
}

export interface StepFlow {
  nodes: StepFlowNode[];
  /** 第一个未完成节点的 key；全部完成为 null */
  currentKey: string | null;
}

function isPaperPdfPath(path: string): boolean {
  return path.replace(/\\/g, "/").toLowerCase().endsWith(".pdf");
}

/**
 * 「开读这一篇」只给示例课题的精读步（检索步 `seedComplete` + 当前步挂 lit-notes + 已有 PDF）。
 * 普通模板即使登记了文献，流程线也只显示「开始」——不得按「有 PDF」给所有步骤挂这个按钮。
 */
export function demoReadPaperResource<T extends { type: string; path: string }>(args: {
  steps: Array<{ name: string; seedComplete?: boolean; skills: string[] }>;
  focusStepName?: string | null;
  resources: T[];
  /** 名字→provides 映射（缺省回落名字匹配：内置 lit-notes 行为不变） */
  providesByName?: Record<string, string[]>;
}): T | undefined {
  if (!args.focusStepName) return undefined;
  if (!args.steps.some((s) => s.seedComplete)) return undefined;
  const focus = args.steps.find((s) => s.name === args.focusStepName);
  if (!stepFillsAnySlot(focus?.skills, ["lit-notes"], args.providesByName)) return undefined;
  return args.resources.find((r) => r.type === "paper" && isPaperPdfPath(r.path));
}

/** 可选分区已经标明「可选」，标题里再写「（可选）」是重复。 */
import { stepFillsAnySlot } from "./skill-slots.ts";

export function stripOptionalTitlePrefix(title: string): string {
  return title.replace(/^（可选）\s*/, "");
}

/**
 * 人工事项在流程线上的标签。引用样式只有一种形态「更换」——
 * 旧档案里还可能是「填写引用样式」，按同一件事显示。
 */
export function humanTaskLabel(h: { title: string; optional?: boolean }): string {
  if (isCitationStyleTask(h.title)) return "更换引用样式";
  return h.optional ? stripOptionalTitlePrefix(h.title) : h.title;
}

export function buildStepFlow(args: {
  step: ProjectStepDto;
  /** 本步骤的人工事项派生状态（已按步骤过滤） */
  states: HumanTaskStateDto[];
  /** 本步骤任务书草稿已起草（.ccode/drafts/<步骤>.md，讨论种子节点的完成口径） */
  hasDraft: boolean;
  /** 项目当前的文献来源（input 节点完成口径）：非空且非 search = 已交代清楚 */
  litSource?: string;
  runStatus: StepRunStatus;
  /** 还没拍板的决策项数量（草稿「已定方向」小节回填后算出）：
   *  只要还有没答的，本节点就不算完事——只写了一条答案草稿就存在了，
   *  拿 hasDraft 当完成口径会在还剩几题没答时就打勾 */
  pendingDecisions?: number;
  /** 本步要问的科研工具。稿件载体是开工前提，排在 Agent 前；其余不挡主动作，沉到可选区。 */
  toolAsks?: Array<{ key: string; label: string }>;
  /** 精读保存后出现文献库同步。检索步的 RIS 还不齐，不在那里同步。 */
  endnoteExport?: boolean;
  /** 精读步：保存进项目之后，EndNote 底下出现「继续精读笔记」，进沉浸阅读。不是人工事项。 */
  continueNotes?: boolean;
  /** 这一步的对话还开着、AI 已经说完了（不在出字也不在等确认）：「AI 干活」算做完，
   *  当前节点落到「保存进项目」——轮到人评审了，竖线不再停在 AI 那一行 */
  agentIdle?: boolean;
}): StepFlow {
  const { step, states, hasDraft, runStatus } = args;
  const pendingDecisions = args.pendingDecisions ?? 0;
  const nodes: StepFlowNode[] = [];
  const humans = (timing: string) => states.filter((s) => s.timing === timing);

  // 0.5 输入准备：文献从哪来（模板声明 asksLitSource 的步骤才有）。
  //     独立成节点、排在 Agent 之前——它是**开工的前提**（决定 AI 要不要去检索），
  //     挂在 Agent 节点内容区会让「开始」按钮出现在它上方，变成「先出发再问路」（用户实测）。
  //     完成口径：选了非默认来源，或这一步已经开工——开工即按当时的来源执行了。
  //     默认「让 Agent 检索」不落值，旧口径只认非 search，AI 跑完待评审了「当前」
  //     竖线还钉在这一行，真正该做的「去评审」反而不是当前（2026-10-17 用户截图）。
  if (step.asksLitSource) {
    nodes.push({
      key: "input",
      kind: "input",
      section: "main",
      label: "确定文献来源",
      hint: undefined,
      done:
        ((args.litSource ?? "").trim() !== "" && args.litSource !== "search") ||
        runStatus !== "pending",
    });
  }
  // 0.6 稿件载体会换本步正式稿、实验方式会换设计与执行的写法（2026-11-07），是开工前提，排在 Agent 前（与「确定文献来源」同形）。
  //     Origin / Blender / 库交付不是这一步的主工作，不插在步骤前面。
  for (const ask of (args.toolAsks ?? []).filter((item) => item.key === "manuscript" || item.key === "experiment")) {
    nodes.push({
      key: `tool:${ask.key}`,
      kind: "input",
      section: "main",
      label: ask.label,
      // 开工即按当时的选择执行了：收成完成态，选择写在行尾（同「确定文献来源」，2026-11-13 步骤卡统一设计稿）
      done: runStatus !== "pending",
      skipCurrent: true,
    });
  }
  // 1. 「先定几件事」：**有东西要定才出现**（v3.89 修，用户反馈「有点空」）。
  //    v3.89 把整篇级决策移到项目层、把要看数据才能定的改为按需问之后，
  //    检索这类步骤的开工前决策项归零——节点只剩一个「跟 AI 商量」按钮，
  //    白占流程线一格还让人以为漏了什么。
  //    判定用**声明**（decisions/seeds 是否配置）而非「是否答完」：答完就消失会让
  //    流程线在你眼前少一格，比空着更让人不安。
  //    想法区（discussContent）随之改挂 Agent 节点——它本来就是「开工前想清楚要干嘛」，
  //    贴着 Agent 节点比单独占一格更贴切。
  const decisions = step.decisions ?? [];
  const seeds = step.discussionSeeds ?? [];
  const hasSomethingToSettle = decisions.length > 0 || seeds.length > 0;
  if (hasSomethingToSettle) {
    nodes.push({
      key: "discuss",
      kind: "discuss",
      section: "main",
      // 开工即算定过：没定的由 AI 在对话里问，竖线不再停在这一行（2026-11-13 步骤卡统一设计稿）
      label:
        pendingDecisions > 0 && runStatus === "pending"
          ? `先定几件事（还有 ${pendingDecisions} 件）`
          : "先定几件事",
      done: (hasDraft && pendingDecisions === 0) || runStatus !== "pending",
    });
  }
  // 2. before 人工事项
  for (const h of humans("before")) {
    nodes.push({
      key: `human:${h.title}`,
      kind: "human",
      section: h.optional ? "optional" : "main",
      label: humanTaskLabel(h),
      hint: undefined,
      done: h.done,
      human: h,
    });
  }
  // 3. agent 执行：完成 = 有待评审产出或已合并
  nodes.push({
    key: "agent",
    kind: "agent",
    section: "main",
    // 步骤名已在卡片头上，这里不再重复（step-panel R3）
    label: "AI 干活",
    hint: undefined,
    done: runStatus === "review" || runStatus === "done" || (runStatus === "active" && args.agentIdle === true),
  });
  // 4. during 人工事项（与 Agent 并行段）
  for (const h of humans("during")) {
    nodes.push({
      key: `human:${h.title}`,
      kind: "human",
      section: h.optional ? "optional" : "main",
      label: humanTaskLabel(h),
      hint: undefined,
      done: h.done,
      human: h,
    });
  }
  // 5. after 人工事项（agent 干完才轮到人）。
  //    付费墙这类收尾进主干、排在评审前（v3.97：沉到可选区会让人以为不存在）。
  //    EndNote 交差依赖「保存进项目」后的 xml，排在评审后、可选区，免得开工前像要先勾。
  const afterMain: typeof states = [];
  const afterEndnote: typeof states = [];
  for (const h of humans("after")) {
    if (h.optional && isEndnoteTaskTitle(h.title)) afterEndnote.push(h);
    else afterMain.push(h);
  }
  for (const h of afterMain) {
    nodes.push({
      key: `human:${h.title}`,
      kind: "human",
      section: "main",
      label: humanTaskLabel(h),
      hint: undefined,
      done: h.done,
      human: h,
    });
  }
  // 6. 评审保存（护城河：每步成果人工核对后才写入项目）
  nodes.push({
    key: "review",
    kind: "review",
    section: "main",
    label: REVIEW_SAVE.reviewNodeLabel,
    hint:
      runStatus === "review"
        ? REVIEW_SAVE.reviewHintReady
        : runStatus === "active"
          ? REVIEW_SAVE.reviewHintActive
          : undefined,
    done: runStatus === "done",
  });
  for (const h of afterEndnote) {
    if (runStatus === "pending") continue;
    nodes.push({
      key: `human:${h.title}`,
      kind: "human",
      section: "optional",
      label: stripOptionalTitlePrefix(h.title),
      hint: runStatus === "done"
        ? "保存进项目之后，打开导入文件。"
        : "先保存进项目，才会有导入文件。",
      done: h.done,
      human: h,
      afterSave: true,
    });
  }
  if (args.endnoteExport && afterEndnote.length === 0) {
    nodes.push({
      key: "endnote-export",
      kind: "human",
      section: "optional",
      label: "同步到文献库",
      hint: runStatus === "done"
        ? "同一个库同步一次即可。Zotero 弹窗勾「导入到新分类」建课题分类；EndNote 进 Imported References。"
        : "先保存进项目，再同步文献库。",
      done: false,
      skipCurrent: true,
      afterSave: true,
    });
  }
  if (args.continueNotes) {
    nodes.push({
      key: "continue-notes",
      kind: "human",
      section: "optional",
      label: "继续精读笔记",
      hint: runStatus === "done"
        ? "到文件页打开 notes/。点一篇笔记进沉浸阅读；开大纲前没存进历史的改动会再问你一次。"
        : "保存进项目后可用。",
      done: false,
      skipCurrent: true,
      afterSave: true,
    });
  }
  for (const ask of (args.toolAsks ?? []).filter((item) => item.key !== "manuscript" && item.key !== "experiment")) {
    nodes.push({
      key: `tool:${ask.key}`,
      kind: "input",
      section: "optional",
      label: ask.label,
      done: false,
      skipCurrent: true,
    });
  }

  // 当前节点只在主干里找，且跳过可选项：可选人工事项不做也能跑完这一步，
  // 让它当「当前」会把指示卡死在那儿，后面的节点永远轮不到
  const current = nodes.find(
    (n) =>
      n.section === "main" &&
      !n.done &&
      !n.skipCurrent &&
      !(n.kind === "human" && n.human?.optional),
  );
  return { nodes, currentKey: current?.key ?? null };
}

/** 「同步到文献库」导入哪些（2026-11-10 用户拍板三档，人选，默认只导条目）。
 *  id 与后端 library_attach::AttachMode::parse 对齐；全文与笔记由 Mesa 按引文库在 papers/、notes/ 里找 */
export type LibrarySyncAttach = "items" | "pdf" | "notes";
export const LIBRARY_SYNC_ATTACH: { id: LibrarySyncAttach; label: string; title: string }[] = [
  { id: "items", label: "只导条目", title: "只导题录。PDF 自己从 papers 拖到库里那一条上" },
  { id: "pdf", label: "带 PDF", title: "papers 里对得上的全文一起导入，文献软件会复制一份进库" },
  { id: "notes", label: "带 PDF 和笔记", title: "再把精读笔记导成那一条下面的笔记" },
];
/** 选了带笔记才出现：只告知，不替人解决（用户原话：「告知用户这个问题就行了，至于怎么解决让用户自己决定」） */
export const LIBRARY_SYNC_NOTES_CAVEAT =
  "笔记按副本导入，后续修改不自动同步，重导会多出一份。";

/** 能接回本步上次商量会话时改「继续讨论」，否则「跟 AI 商量一下」。 */
export function discussChatLabel(discussed: boolean): string {
  return discussed ? "继续讨论" : "跟 AI 商量一下";
}

/** 付费墙补充任务（检索步 after 事项）：就地挂「待获取清单」展开入口。
 *  判定与 isAcademicMcpTaskTitle 同款按标题关键词——模板任务名「下载付费墙文献全文」。 */
export function isPaywallTaskTitle(title: string): boolean {
  return title.includes("付费");
}

/**
 * 「核对待确认篇目」——文献筛选的 pending 判定入口。
 *
 * 判据是**裸词**「待确认」，不能只看 substring：数据类模板把这三个字当正文术语用
 * （「解答「待确认」字段的业务含义」「拍板 [待确认] 清洗规则」，都是必办事项），
 * 它们要的是普通引导文案，不是文献篇目核对入口。旧实现 `title.includes("待确认")`
 * 会把这两条也判进来，给它们挂上「逐篇纳入或排除」的提示与清单面板。
 * 区分点是形态：包在引号/方括号里的「待确认」是内容术语，裸露的才是这件事本身。
 */
const QUOTED_PENDING = /[「『\[【]待确认[」』\]】]/;
export function isPendingConfirmTaskTitle(title: string): boolean {
  return title.includes("待确认") && !QUOTED_PENDING.test(title);
}

/** 精读步「抽查 3 篇笔记」：就地挂三篇候选（StepFlow SpotCheckPicks）。按标题关键词识别，
 *  与付费墙/待确认同款口径（模板常量 SPOT_CHECK_TASK_TITLE）。 */
export function isSpotCheckTaskTitle(title: string): boolean {
  return title.includes("抽查");
}

export function isEndnoteTaskTitle(title: string): boolean {
  return title.includes("EndNote");
}

/** 还缺几篇：条目里去掉已勾 ✓ 的、已对照上 papers/ 的，以及用户标记跳过/仅摘要的。 */
export function missingToFetchCount(
  text: string,
  doneByLine: Record<number, string>,
  skippedKeys?: ReadonlySet<string>,
): number {
  return parseToFetchItems(text).filter(
    (i) => !i.done && !doneByLine[i.line] && !isToFetchSkipped(i, skippedKeys),
  ).length;
}

/** 已存篇数：清单勾 ✓ 或对照上 papers/ 的都算。 */
export function toFetchSavedCount(
  items: ToFetchItem[],
  doneByLine: Record<number, string>,
): number {
  return items.filter((i) => i.done || Boolean(doneByLine[i.line])).length;
}

/** 已跳过（仅摘要即可）篇数：不含已补齐的（后来补到 PDF 时自动按已存算）。 */
export function toFetchSkippedCount(
  items: ToFetchItem[],
  doneByLine: Record<number, string>,
  skippedKeys?: ReadonlySet<string>,
): number {
  return items.filter(
    (i) => !i.done && !doneByLine[i.line] && isToFetchSkipped(i, skippedKeys),
  ).length;
}

/** 待获取条目的稳定身份键（优先规范 DOI，退化为去标点小写标题；行号重排后不丢失跳过状态）。 */
export function toFetchItemKey(item: Pick<ToFetchItem, "title" | "url">): string {
  const doi = item.url ? doiFromToFetchUrl(item.url) : null;
  if (doi) return `doi:${doi}`;
  const norm = item.title.replace(/[^\p{L}\p{N}]+/gu, "").toLowerCase();
  return norm ? `title:${norm}` : "";
}

export function isToFetchSkipped(
  item: ToFetchItem,
  skippedKeys?: ReadonlySet<string>,
): boolean {
  if (item.skipped) return true;
  if (!skippedKeys || skippedKeys.size === 0) return false;
  const key = toFetchItemKey(item);
  return Boolean(key && skippedKeys.has(key));
}

const TO_FETCH_SKIPPED_STORE_PREFIX = "ccode.toFetchSkipped.v1:";

export function readToFetchSkipped(projectPath: string): Set<string> {
  try {
    const raw = localStorage.getItem(`${TO_FETCH_SKIPPED_STORE_PREFIX}${projectPath}`);
    if (!raw) return new Set();
    const arr = JSON.parse(raw);
    return new Set(Array.isArray(arr) ? arr.filter((x): x is string => typeof x === "string") : []);
  } catch {
    return new Set();
  }
}

export function writeToFetchSkipped(
  projectPath: string,
  keys: ReadonlySet<string>,
): void {
  try {
    localStorage.setItem(
      `${TO_FETCH_SKIPPED_STORE_PREFIX}${projectPath}`,
      JSON.stringify([...keys]),
    );
  } catch {
    /* 隐私模式或空间满时静默退化 */
  }
}

/** 已存条目对应的项目内相对路径。文件名来自 to_fetch_progress，只取末段。 */
export function toFetchPaperRel(fileName: string): string {
  const name = fileName.replace(/\\/g, "/").split("/").pop()?.trim() ?? "";
  return name ? `papers/${name}` : "";
}

/** 切走文件页会卸掉任务页：已存对照先记在进程内，回来第一帧不要全变成未获取。 */
const toFetchDoneMemo = new Map<string, Record<number, string>>();

export function rememberToFetchDone(
  root: string,
  map: Record<number, string>,
): void {
  toFetchDoneMemo.set(root, { ...map });
}

export function recalledToFetchDone(root: string): Record<number, string> {
  const hit = toFetchDoneMemo.get(root);
  return hit ? { ...hit } : {};
}

/** 从 to-fetch 行的 DOI/链接抽出可对照的 DOI；没有则 null。 */
export function doiFromToFetchUrl(url: string): string | null {
  const t = url.trim().replace(/^doi:\s*/i, "");
  const fromOrg = /(?:dx\.)?doi\.org\/(10\.\d{4,9}\/\S+)/i.exec(t);
  const raw = fromOrg?.[1] ?? (/^(10\.\d{4,9}\/\S+)$/i.test(t) ? t : "");
  if (!raw) return null;
  const doi = raw.replace(/[?#].*$/, "").replace(/[.,;)]+$/g, "").toLowerCase();
  return /^10\.\d{4,9}\/\S+$/i.test(doi) ? doi : null;
}

/** to-fetch.md 单条待获取条目（lit-search 技能口径：`N. [✓ ] 标题 — DOI`） */
export interface ToFetchItem {
  /** 行号（1 起，条目身份键） */
  line: number;
  title: string;
  /** 末段的 DOI/链接（「官网」按钮按它打开文章页；没有链接的条目为空） */
  url: string;
  /** 已补齐（编号后有 ✓） */
  done: boolean;
  /** 用户在清单里标了跳过 / 仅摘要即可（如 `[跳过]`、`[仅摘要]` 前缀） */
  skipped?: boolean;
  /** 行里写出的期刊全称。DOI 后面再挂刊名、缩写时从这里取，不进 url。 */
  venue: string;
  /** 清单开头「YYYY-MM-DD 新加：第 x–y 篇」点到的篇：哪天新加的（lit_records.py added_notes，2026-11-10） */
  addedOn?: string;
}

const ADDED_NOTE = /^(\d{4}-\d{2}-\d{2}) 新加：第 (.+) 篇。$/;

/** 「第 50–52、55 篇」→ 编号 → 日期（与 lit_records.py number_ranges 同一写法） */
function parseAddedNotes(lines: readonly string[]): Map<number, string> {
  const out = new Map<number, string>();
  for (const raw of lines) {
    const m = ADDED_NOTE.exec(raw.trim());
    if (!m) continue;
    for (const part of (m[2] ?? "").split("、")) {
      const [a, b] = part.split("–").map((x) => Number(x.trim()));
      if (!Number.isInteger(a)) continue;
      const end = Number.isInteger(b) ? (b as number) : (a as number);
      for (let n = a as number; n <= end && n - (a as number) < 500; n += 1) out.set(n, m[1]!);
    }
  }
  return out;
}

/** 从一段里取出能打开的 DOI 或 http 链接。刊名、缩写、OA 标记留在后面。 */
export function linkTokenFromSegment(segment: string): string {
  const marked = segment.match(
    /(?:https?:\/\/\S+|doi:\s*10\.\d{4,9}\/\S+|10\.\d{4,9}\/\S+)/i,
  );
  if (!marked) return "";
  return marked[0]
    .replace(/^doi:\s*/i, "")
    .replace(/[.,;）)]+$/g, "")
    .trim();
}

/** DOI 后面紧跟的期刊全称。缩写和〔OA〕不拿来对指标表。 */
export function venueFromSegment(segment: string, link: string): string {
  let rest = segment;
  if (link) {
    const at = rest.indexOf(link);
    rest = at >= 0 ? rest.slice(at + link.length) : rest;
  }
  rest = rest.replace(/〔[^〕]*〕/g, " ").replace(/\[[^\]]*\]/g, " ");
  rest = rest.replace(/^[\s—–\-]+/, "").trim();
  const cut = rest.split(/〔|\[/)[0]?.trim() ?? "";
  return cut;
}

/** 解析 to-fetch.md 的条目行，兼容三代格式（2026-09-16 放宽：老项目清单是裸行，
 *  只认编号会让旧格式解析出 0 条、回落纯文本预览，按钮整个不出现）：
 *  - 新（2026-09-15 规范）：`N. [✓ ] 标题 — DOI` 连续编号；
 *  - 旧列表符号：`- 标题 — DOI`；
 *  - 旧裸行：`标题 — DOI`（无编号无符号——必须带「 — DOI/链接」尾巴才认，挡住说明文字）。
 *  ✓ 记 done；末段不像 DOI/http 链接则 url 留空（获取钮不摆）。
 *  全空时调用方回落原文预览 */
/** 精读步补齐后写在标题前的标记：`[已补 2026-09-24]`、`[已补·全文已在项目根 …]`、`【已补】` */
const TO_FETCH_DONE_PREFIX = /^(?:\[|【)\s*已补[^\]】]*(?:\]|】)\s*/;
/** 跳过 / 仅摘要标记：`[跳过]`、`[仅摘要]`、`【跳过 · 414页】` */
const TO_FETCH_SKIPPED_PREFIX = /^(?:\[|【)\s*(?:跳过|仅摘要)[^\]】]*(?:\]|】)\s*/;

export function parseToFetchItems(text: string): ToFetchItem[] {
  const out: ToFetchItem[] = [];
  const lines = text.split("\n");
  const added = parseAddedNotes(lines);
  for (let i = 0; i < lines.length; i += 1) {
    const line = (lines[i] ?? "").trim();
    // 条目开始后的分隔线（---）之后是别的内容（如精读汇总的「待跟进引用线索」），不是待获取
    //（2026-10-18 实测：42 条待获取 + 66 条线索被数成 108）
    if (out.length > 0 && /^(?:-{3,}|\*{3,}|_{3,})$/.test(line)) break;
    const item = parseToFetchLine(line, i);
    if (item) {
      const num = /^(\d+)[.、)]/.exec(line)?.[1];
      const on = num ? added.get(Number(num)) : undefined;
      out.push(on ? { ...item, addedOn: on } : item);
    }
  }
  return out;
}

function parseToFetchLine(line: string, i: number): ToFetchItem | null {
  if (!line || line.startsWith("#")) return null;
  let body = line;
  let done = false;
  const numbered = /^(\d+)[.、)]\s+(✓\s*)?(.+)$/.exec(line);
  const bulleted = /^[-*+]\s+(✓\s*)?(.+)$/.exec(line);
  if (numbered) {
    done = Boolean(numbered[2]);
    body = numbered[3] ?? "";
  } else if (bulleted) {
    done = Boolean(bulleted[1]);
    body = bulleted[2] ?? "";
  }
  body = body.trim().replace(/^(?:\[\s*\]|【\s*】)\s*/, "");
  // 「[已补 …]」前缀：已补齐，标题里不带这段（带着会对不上 papers/ 里的 PDF）
  const donePrefix = TO_FETCH_DONE_PREFIX.exec(body);
  if (donePrefix) {
    done = true;
    body = body.slice(donePrefix[0].length).trim();
  }
  let skipped = false;
  const skippedPrefix = TO_FETCH_SKIPPED_PREFIX.exec(body);
  if (skippedPrefix) {
    skipped = true;
    body = body.slice(skippedPrefix[0].length).trim();
  }
  if (!body) return null;
  const segs = body.split(/\s+—\s+|\s+--\s+/);
  let url = "";
  let venue = "";
  let linkAt = -1;
  for (let s = 1; s < segs.length; s += 1) {
    const token = linkTokenFromSegment(segs[s] ?? "");
    if (!token) continue;
    url = token;
    venue = venueFromSegment(segs[s] ?? "", token);
    const next = (segs[s + 1] ?? "").trim();
    if (!venue && next && !linkTokenFromSegment(next)) {
      venue = venueFromSegment(next, "");
    }
    linkAt = s;
    break;
  }
  if (linkAt < 1) {
    // 编号/列表行没链接也保留（url 空占位）；裸行必须带链接尾巴才算条目
    if (!numbered && !bulleted) return null;
    return skipped
      ? { line: i + 1, title: body, url: "", done, skipped: true, venue: "" }
      : { line: i + 1, title: body, url: "", done, venue: "" };
  }
  // 标题 = 链接段之前的全部（标题内含「 — 」不丢字）
  const title = segs.slice(0, linkAt).join(" — ").trim();
  return skipped
    ? { line: i + 1, title, url, done, skipped: true, venue }
    : { line: i + 1, title, url, done, venue };
}

/** 本步上次商量会话：活着的优先，否则最近一条。归档 / 无头不计。 */
export function pickDiscussResume<
  T extends {
    stepName?: string | null;
    workspace?: string | null;
    archived?: boolean;
    internal?: boolean;
    live?: boolean;
    updatedAt?: string | null;
    agent: string;
    sessionId: string;
  },
>(sessions: readonly T[], stepName: string): T | null {
  const name = stepName.trim();
  if (!name) return null;
  // 只认在项目根开的商量会话（workspace 为空）：步骤开工后的 git worktree 执行会话也带同一个 stepName，不能当成商量接回
  const hits = sessions.filter(
    (session) =>
      !session.archived &&
      !session.internal &&
      !session.workspace &&
      session.stepName === name,
  );
  if (hits.length === 0) return null;
  const live = hits.find((session) => session.live);
  if (live) return live;
  return [...hits].sort((a, b) =>
    (b.updatedAt ?? "").localeCompare(a.updatedAt ?? ""),
  )[0] ?? null;
}
