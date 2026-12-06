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
}

export interface ExpertTeamViewModel {
  id: string;
  source: "builtin" | "pack";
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
}

export const MEMBER_BOUNDARY_NEVER_LINE =
  "只改本步预期产物，动别的步骤只提补料单；涉及研究问题、实验设计、口径变更与清单外请求必先问你；绝不替你保存进项目。";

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
    hint: "普通项目工作区，只放文件夹与对话；有需要随时可以请专家团",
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

export function buildPackTeam(pack: TaskPackDto): ExpertTeamViewModel {
  const members = buildMembersFromSteps(pack.steps);
  const humanTaskTotal = pack.steps.reduce(
    (sum, s) => sum + (s.humanTasks?.length ?? 0),
    0,
  );
  return {
    id: `pack:${pack.id}`,
    source: "pack",
    name: pack.name,
    description: pack.description || "你保存或导入的自定义专家团",
    fieldTested: true,
    deliverableSummary: buildDeliverableSummary(pack.description, pack.steps),
    members,
    reviewerLine: TEAM_REVIEWER_LINE,
    humanTaskTotal,
    globalSettings: [],
    steps: pack.steps,
    projectSettings: [],
    pack,
  };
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

export function teamTagline(team: Pick<ExpertTeamViewModel, "builtin" | "description">): string {
  const line = team.builtin ? BUILTIN_TEAM_TAGLINE[team.builtin.id] : undefined;
  if (line) return line;
  const first = team.description.split(/[。\n]/)[0]?.trim() ?? "";
  return first || "你保存或导入的自定义专家团";
}

/** 推荐新建项目时的默认文件夹名：去首尾空白与非法路径字符 */
export function sanitizeProjectDirName(name: string): string {
  return name.trim().replace(/[<>:"/\\|?*]+/g, "-").replace(/\s+/g, " ");
}
