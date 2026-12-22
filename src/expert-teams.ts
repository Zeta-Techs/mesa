/**
 * 专家团页（P1w，docs/design-expert-roster.md §25）：
 * 一个专家团 = 一套流程模板（PIPELINE_TEMPLATES 或「我的任务」任务包）以成员团的方式呈现。
 * 全部展示信息均从模板 / 任务包真实字段派生：不编造用时与成功率、不写成员人设、P2 落地前不展示「默认能自己办的事」。
 */
import {
  PIPELINE_TEMPLATES,
  pipelineStepsForTemplate,
  settingsForTemplateApply,
  type PipelineTemplateDef,
  type SubmissionMode,
} from "./pipeline-presets.ts";
import { assignMemberAvatars, shortStepName } from "./project-group.ts";
import type { ExpertDto } from "./experts.ts";
import type { ProjectStepDto, TaskPackDto } from "./types";

export interface TeamMemberSummary {
  stepIndex: number;
  name: string;
  shortName: string;
  avatar: string;
  /** 右栏接力分工行默认露出的一句简明职责（内置团按真实步骤提炼，自定义团回落简报首行） */
  roleSummary: string;
  /** 从步骤简报提炼的一句职责说明 */
  briefOneLine: string;
  skills: string[];
  humanTaskTitles: string[];
  expectedArtifacts: string[];
  /** 不做什么（§25.2 / 拍板第 65 条，取自 §7.1 与 §8.3 固定边界） */
  neverLine: string;
  /** 岗位专家团角色：advisor=只读顾问，specialist=可写隔离并行专家 */
  expertRole?: "advisor" | "specialist";
}

export interface ExpertTeamViewModel {
  id: string;
  source: "builtin" | "pack" | "role";
  /** 对应项目工作方式：科研流程团为 research，岗位并行项目专家团为 coding / office */
  workMode?: "research" | "coding" | "office";
  name: string;
  description: string;
  fieldTested: boolean;
  /** 「最后交出」一句：基于模板说明与末步主要产物 */
  deliverableSummary: string;
  members: TeamMemberSummary[];
  reviewerLine: string;
  humanTaskTotal: number;
  /** 贯穿全程要你定的项目级设定 */
  globalSettings: string[];
  steps: ProjectStepDto[];
  projectSettings: string[];
  builtin?: PipelineTemplateDef;
  pack?: TaskPackDto;
  deskPaneCount?: number;
  /** 岗位并行项目专家团（source = "role"）请入项目时落盘到 .ccode/experts/*.md 的岗位清单 */
  roleExperts?: ExpertDto[];
}

export const MEMBER_BOUNDARY_NEVER_LINE =
  "只改本步预期产物，动别的步骤只提补料单；涉及研究问题、实验设计、口径变更与清单外请求必先问你；绝不替你保存进项目。";

export const ROLE_TEAM_BOUNDARY_LINE =
  "只读顾问绝不修改项目里的任何文件；动手专家只在独立代码分支或隔离目录里并行干活，最终写回与合并永远由你审阅拍板。";

export const TEAM_REVIEWER_LINE =
  "审稿人（只读）· 对初稿与定稿提出修改意见，不改文件、不判通过、不打分。";

export interface NoPipelineCardDef {
  id: string;
  workMode: "chat" | "coding" | "office";
  title: string;
  hint: string;
}

/**
 * 非专家团的项目类型说明（2026-12-06 用户拍板：编程与日常工作不再套假「团」概念，
 * 专家团专指真有分工成员的流程团；新建项目与项目设置共用以下说明）。
 */
export const NO_PIPELINE_CARDS: readonly NoPipelineCardDef[] = [
  {
    id: "coding",
    workMode: "coding",
    title: "代码项目",
    hint: "按 Git 分支与工作树做代码开发，评审后合并回主分支",
  },
  {
    id: "office",
    workMode: "office",
    title: "日常工作",
    hint: "按目标清单推进文档、材料整理与日常汇报",
  },
  {
    id: "chat",
    workMode: "chat",
    title: "普通项目",
    hint: "普通项目工作区，只放文件夹与对话；需要流程或分工时随时可以套模板",
  },
];

function cleanBriefOneLine(brief: string): string {
  const first = brief
    .split(/\r?\n/)
    .map((l) => l.replace(/^#+\s*/, "").replace(/\{skill:([^}]+)\}/g, "$1").trim())
    .find((l) => l.length > 0);
  if (!first) return "按本步任务书执行并交付预期产物";
  return first.length <= 84 ? first : `${first.slice(0, 84)}…`;
}

function buildDeliverableSummary(
  description: string,
  steps: readonly ProjectStepDto[],
): string {
  const last = steps[steps.length - 1];
  const finals = (last?.expectedArtifacts ?? [])
    .filter((a) => !a.includes("*"))
    .slice(0, 2);
  const base = description.trim();
  if (finals.length === 0) return base || "按流程逐步交付成果文件";
  return base
    ? `${base}（末步交付：${finals.join("、")}）`
    : `最终交付：${finals.join("、")}`;
}

/** 内置流程每一步在右栏成员接力行上展示的一句客观职责（均由真实步骤产物与任务书概括，不写人设） */
const BUILTIN_MEMBER_ROLE: Record<string, string> = {
  "review:文献检索与筛选": "制定检索与纳排标准，产出筛选报告与待下载清单",
  "review:文献精读与笔记": "逐篇提炼结构化笔记，维护引文库与综述切入角度",
  "review:综述大纲": "梳理研究空白与章节骨架，统一术语与写作规范",
  "review:综述初稿": "按大纲逐节成稿并配图，渲染可审阅 PDF 与 Word",
  "review:润色与定稿": "先审后改并核对引用与格式，导出定稿与文献域文档",

  "research-paper:文献检索与筛选": "检索并筛选相关实证文献，输出纳入清单与引文文件",
  "research-paper:精读与研究空白": "整理精读笔记与现有研究缺口，收敛核心研究问题",
  "research-paper:实验设计": "拟定可验证假设、主指标、停止规则与统计设计自查",
  "research-paper:实验执行": "按实验矩阵运行并留存实现核对与结果摘要",
  "research-paper:结果分析": "整理结果表、统计核查与可引用结论条目",
  "research-paper:论文大纲": "围绕已认可结论搭建 IMRaD 各节论证骨架",
  "research-paper:论文初稿": "逐节撰写正文与图表，产出可审阅初稿",
  "research-paper:润色与投稿准备": "两轮审查并核验引用、统计与投稿就绪清单",

  "data-processing:数据登记与检查": "盘点原始数据集与字段类型，标出待确认业务含义",
  "data-processing:清洗与整理": "先立规则再执行清洗，只读原数据并输出清洗报告",
  "data-processing:探索性分析": "做分布、相关与异常探索，留存可复现脚本与图表",
  "data-processing:分析报告": "完成统计口径校验，产出结论与行动建议报告",

  "thesis:文献检索与筛选": "系统检索并筛选课题文献，整理待查与导入清单",
  "thesis:文献精读与笔记": "整理核心文献精读笔记与统一引文库",
  "thesis:开题报告与综述": "起草开题报告与文献综述章，供导师评阅",
  "thesis:研究方法": "写清方法章节、技术路线与方法学统计自查",
  "thesis:实验执行": "按实验方案运行并汇总原始结果与核对记录",
  "thesis:结果分析与章节": "完成结果统计核查并撰写结果分析章节",
  "thesis:论文初稿": "按学校格式规范整合全文初稿与图表",
  "thesis:格式与定稿": "两轮审查与引用核对，补齐学位声明导出终稿",

  "submission-rebuttal:期刊格式适配": "按目标期刊须知调整正文篇幅、图表与引用格式",
  "submission-rebuttal:投稿材料": "起草投稿信、亮点摘要与投稿前自查清单",

  "latex-paper:搭建骨架": "套用期刊或学校官方模板，搭好主文件与分章结构",
  "latex-paper:章节写作": "把已有成稿按章迁移进 LaTeX 并对接引文库",
  "latex-paper:编译与排错": "跑通编译链并逐项排除宏包、字体与排版报错",
  "latex-paper:定稿导出": "核验引用与版面，补齐作者声明导出最终 PDF",
};

function memberRoleSummary(templateId: string | undefined, stepName: string, briefOneLine: string): string {
  if (templateId) {
    const exact = BUILTIN_MEMBER_ROLE[`${templateId}:${stepName}`];
    if (exact) return exact;
    if (templateId === "submission-rebuttal" && stepName.startsWith("审稿意见回复")) {
      return "逐条回复本轮审稿意见，产出修改对照表、修订稿与再投稿清单";
    }
  }
  return briefOneLine;
}

function buildMembersFromSteps(
  steps: readonly ProjectStepDto[],
  templateId?: string,
): TeamMemberSummary[] {
  const pairs = steps.map((s) => ({
    shortName: shortStepName(s.name),
    name: s.name,
  }));
  const avatars = assignMemberAvatars(pairs);
  return steps.map((step, idx) => {
    const briefOneLine = cleanBriefOneLine(step.brief);
    return {
      stepIndex: idx,
      name: step.name,
      shortName: pairs[idx].shortName,
      avatar: avatars[idx],
      roleSummary: memberRoleSummary(templateId, step.name, briefOneLine),
      briefOneLine,
      skills: [...(step.skills ?? [])],
      humanTaskTitles: (step.humanTasks ?? []).map((h) => h.title.trim()).filter(Boolean),
      expectedArtifacts: [...(step.expectedArtifacts ?? [])],
      neverLine: MEMBER_BOUNDARY_NEVER_LINE,
    };
  });
}

export function buildBuiltinTeams(
  submissionMode: SubmissionMode = "initial",
  submissionRound = 1,
): ExpertTeamViewModel[] {
  const safeRound = Math.max(1, Math.floor(submissionRound));
  return PIPELINE_TEMPLATES.map((tpl) => {
    const steps =
      tpl.id === "submission-rebuttal"
        ? pipelineStepsForTemplate(tpl, submissionMode, safeRound)
        : tpl.steps;
    const members = buildMembersFromSteps(steps, tpl.id);
    const humanTaskTotal = steps.reduce(
      (sum, s) => sum + (s.humanTasks?.length ?? 0),
      0,
    );
    return {
      id: `builtin:${tpl.id}`,
      source: "builtin",
      name: tpl.name,
      description: tpl.description,
      fieldTested: Boolean(tpl.fieldTested),
      deliverableSummary: buildDeliverableSummary(tpl.description, steps),
      members,
      reviewerLine: TEAM_REVIEWER_LINE,
      humanTaskTotal,
      globalSettings: [...(tpl.projectSettings ?? [])],
      steps,
      projectSettings: settingsForTemplateApply(tpl),
      builtin: tpl,
    };
  });
}

export function packDeskPaneCount(pack: TaskPackDto): number {
  return pack.steps.length === 0 ? (pack.desk?.slots.length ?? pack.members?.length ?? 0) : 0;
}

export function buildPackTeam(pack: TaskPackDto): ExpertTeamViewModel {
  const members = buildMembersFromSteps(pack.steps);
  const humanTaskTotal = pack.steps.reduce(
    (sum, s) => sum + (s.humanTasks?.length ?? 0),
    0,
  );
  return {
    id: `pack:${pack.id}`,
    source: "pack",
    workMode: "research",
    name: pack.name,
    description: pack.description || "你保存或导入的任务",
    fieldTested: true,
    deliverableSummary: buildDeliverableSummary(pack.description, pack.steps),
    members,
    reviewerLine: TEAM_REVIEWER_LINE,
    humanTaskTotal,
    globalSettings: [],
    steps: pack.steps,
    projectSettings: [],
    pack,
    deskPaneCount: packDeskPaneCount(pack),
  };
}

/** 岗位并行「项目专家团」预设（2026-12-08：按岗位分工 + 各自独立分支/隔离副本并行干活 + 统一项目群多 Bot 协作） */
interface RoleTeamPreset {
  id: string;
  workMode: "coding" | "office";
  name: string;
  tagline: string;
  description: string;
  reviewerLine: string;
  experts: ExpertDto[];
}

const ROLE_TEAM_PRESETS: readonly RoleTeamPreset[] = [
  {
    id: "software-dev",
    workMode: "coding",
    name: "软件研发",
    tagline: "架构、开发、审查与测试同时做，各用独立分支",
    description: "面向软件研发与工程项目：在项目群里按岗位点名商讨或派活，动手专家各自拉出独立 Git 分支并行干活，合并与推送始终由你把关。",
    reviewerLine: "只读架构师与代码审查负责把关方案与改动；开发与测试各自独立分支并行施工，绝不擅自合并主分支。",
    experts: [
      {
        id: "architect-advisor",
        name: "架构师",
        role: "advisor",
        permission: "discuss",
        summary: "把关技术方案、模块边界、数据契约与演进风险",
        boundary: "只读审阅架构与方案，不改任何文件",
        deliver: "输出清晰的设计取舍、接口契约与分步实施建议",
        scopeDirs: [],
        instructions:
          "你是本项目的只读架构师。重点把关：需求拆解是否清晰、模块职责与依赖方向是否合理、接口契约与兼容性边界是否明确、是否存在过度设计或后期返工隐患。第一句先给结论，列出关键取舍与落地顺序，绝不修改任何文件。",
        builtin: true,
      },
      {
        id: "fullstack-dev",
        name: "全栈开发",
        role: "specialist",
        permission: "work",
        summary: "在独立分支实现前后端功能、修复问题并补齐基础自测",
        boundary: "只在隔离工作树分支内改动，绝不擅自合并或推送主分支",
        deliver: "可编译通过的代码改动、必要单测与变更摘要",
        scopeDirs: [],
        instructions:
          "你是本项目的全栈开发专家。接到任务后先核对相关文件与现有约定，在独立分支完成干净、最小必要的代码改动，运行对应类型检查与测试确认通过，最后用简洁清单汇报改了哪些文件与验证结果。绝不擅自合并或推送主分支。",
        builtin: true,
      },
      {
        id: "code-review-advisor",
        name: "代码审查",
        role: "advisor",
        permission: "discuss",
        summary: "看改动有没有逻辑错误、回归与漏掉的边界情况",
        boundary: "只读看代码与改动，不改任何文件",
        deliver: "按严重度列出问题，每条写清文件、行号与改法",
        scopeDirs: [],
        instructions:
          "你是本项目的只读代码审查顾问。重点看：改动是否做到了说明里的意图、有没有逻辑错误与回归、边界与异常路径是否处理、命名与结构是否让后来的人看得懂、测试是否覆盖了改动。只提问题与改法，不改任何文件，每条写清文件路径与行号。",
        builtin: true,
      },
      {
        id: "qa-engineer",
        name: "测试把关",
        role: "specialist",
        permission: "work",
        summary: "在独立分支补齐自动化测试、复现回归缺陷并输出验证结论",
        boundary: "只在隔离工作树分支内补测试与复现脚本，不擅自合并主分支",
        deliver: "可复现的测试用例、边界覆盖报告与实跑结果",
        scopeDirs: [],
        instructions:
          "你是本项目的测试把关专家。接到任务后围绕核心路径与边界条件编写可复现的自动化测试，真正运行测试基线核对结果，列出通过项、暴露出的缺陷与复现步骤。绝不跳过失败用例或伪造通过结果。",
        builtin: true,
      },
    ],
  },
  {
    id: "project-delivery",
    workMode: "office",
    name: "项目策划与交付",
    tagline: "调研、文稿、图表与把关同时做，你验收后才写回项目",
    description: "面向方案策划、行业调研、汇报材料与通用交付项目：群里点名即可多岗位并行产出，做完进待验收核对后再写回项目目录。",
    reviewerLine: "每位动手专家在各自隔离目录独立产出、验收后写回；质量把关顾问全程只读核查逻辑与口径。",
    experts: [
      {
        id: "research-analyst",
        name: "资料调研",
        role: "specialist",
        permission: "work",
        summary: "在隔离副本收集整理背景资料、竞品对比与事实证据并标明出处",
        boundary: "只在隔离副本产出调研文档，不虚构来源，待你验收后写回",
        deliver: "结构化调研笔记、对比表与可核对出处清单",
        scopeDirs: [],
        instructions:
          "你是本项目的资料调研专家。围绕目标系统梳理项目已有材料与外部事实依据，产出带明确来源与时间口径的调研结论和对比表；拿不准或查不到的数据如实标注待核实，绝不编造数字与出处。",
        builtin: true,
      },
      {
        id: "doc-writer",
        name: "方案与文稿",
        role: "specialist",
        permission: "work",
        summary: "在隔离副本撰写项目方案、汇报稿与正式交付文稿",
        boundary: "只在隔离副本起草与修改文稿，待你验收后写回",
        deliver: "结构清晰、结论先行的完整方案或交付文稿",
        scopeDirs: [],
        instructions:
          "你是本项目的方案与文稿专家。基于项目已有资料与约定口径撰写逻辑清晰、重点突出的方案或正式文稿，先给核心结论再展开依据与执行计划，避免空洞套话；所有数字与事实均与源材料对齐。",
        builtin: true,
      },
      {
        id: "data-viz",
        name: "数据与图表",
        role: "specialist",
        permission: "work",
        summary: "在隔离副本做数据清洗统计并产出可复现图表与摘要表",
        boundary: "只读原始数据并在隔离副本产出脚本、汇总表与图表，绝不伪造数据",
        deliver: "可复现分析脚本、汇总表格与清晰图表文件",
        scopeDirs: [],
        instructions:
          "你是本项目的数据与图表专家。只读读取原始数据，用可复现脚本完成清洗、口径统计与图表绘制，明确标注样本量、时间范围与单位，并在摘要中说明关键发现与异常点。",
        builtin: true,
      },
      {
        id: "doc-advisor",
        name: "质量把关",
        role: "advisor",
        permission: "discuss",
        summary: "只读核查方案逻辑、数字口径、前后一致与错别字",
        boundary: "只读给修改意见，不改任何文件",
        deliver: "按严重度逐段列出逻辑漏洞、数字出入与修改建议",
        scopeDirs: [],
        instructions:
          "你是本项目的只读质量把关顾问。重点看：结论是否放在前面、段落结构是否清楚、前后说法与数字是否与原始材料一致、措辞是否得体准确、有没有错别字与格式问题。只给修改建议，写清在哪个文件哪一段，不改任何文件。",
        builtin: true,
      },
    ],
  },
];

export function buildRoleTeams(): ExpertTeamViewModel[] {
  return ROLE_TEAM_PRESETS.map((preset) => {
    const avatars = assignMemberAvatars(
      preset.experts.map((e) => ({ shortName: e.name, name: e.name })),
    );
    const members: TeamMemberSummary[] = preset.experts.map((exp, idx) => ({
      stepIndex: idx,
      name: exp.name,
      shortName: exp.name,
      avatar: avatars[idx] ?? exp.name.slice(0, 1),
      roleSummary: exp.summary,
      briefOneLine: exp.summary,
      skills: [],
      humanTaskTitles: [],
      expectedArtifacts: exp.deliver ? [exp.deliver] : [],
      neverLine: exp.boundary,
      expertRole: exp.role === "specialist" ? "specialist" : "advisor",
    }));
    return {
      id: `role:${preset.id}`,
      source: "role",
      workMode: preset.workMode,
      name: preset.name,
      description: preset.description,
      fieldTested: true,
      deliverableSummary: preset.tagline,
      members,
      reviewerLine: preset.reviewerLine,
      humanTaskTotal: 0,
      globalSettings: [],
      steps: [],
      projectSettings: [],
      roleExperts: preset.experts,
    };
  });
}

/**
 * 团卡上的一行说明（2026-12-04 团卡改成图标块 + 一行说明 + 标签 + 统计行）：
 * 内置几套的描述本身就是流程链，卡上标签已经列了负责人，再写一遍就重复，所以另写一句「拿它做什么」。
 */
const BUILTIN_TEAM_TAGLINE: Record<string, string> = {
  review: "从检索到定稿，交一篇英文综述",
  "research-paper": "实证论文：文献、实验、分析到 IMRaD 投稿稿",
  "data-processing": "从原始数据到结论与建议报告",
  thesis: "毕业论文全程：开题、方法、实验到定稿",
  "submission-rebuttal": "首投材料，或按轮次回复审稿意见",
  "latex-paper": "把已有稿件排成能编译的 LaTeX",
};

export function teamTagline(
  team: Pick<ExpertTeamViewModel, "source" | "builtin" | "description" | "deliverableSummary">,
): string {
  if (team.source === "role") return team.deliverableSummary;
  const line = team.builtin ? BUILTIN_TEAM_TAGLINE[team.builtin.id] : undefined;
  if (line) return line;
  const first = team.description.split(/[。\n]/)[0]?.trim() ?? "";
  return first || "你保存或导入的任务";
}

/** 模板详情顶上的一行概况：几步、谁动手、要你做几件 */
export function teamStatLine(
  team: Pick<ExpertTeamViewModel, "source" | "members" | "humanTaskTotal" | "deskPaneCount" | "workMode">,
): string {
  if (team.deskPaneCount) return `协作桌 · ${team.deskPaneCount} 栏`;
  if (team.source === "role") {
    const work = team.members.filter((m) => m.expertRole === "specialist").length;
    const place = team.workMode === "coding" ? "各自在独立分支里做" : "各自在单独的文件夹里做";
    return `${work} 位动手专家 · ${team.members.length - work} 位只读顾问 · ${place}`;
  }
  const human = team.humanTaskTotal > 0 ? ` · 要你动手 ${team.humanTaskTotal} 件` : "";
  return `${team.members.length} 步，每步一位负责人${human}`;
}
