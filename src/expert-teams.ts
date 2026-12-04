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
 * 「不套研究流程」三张小卡（附录 B）：编程团、办公团是简单的团，请进来才有项目页；
 * 「只要对话」建的是对话文件夹，没有项目页，同普通客户端。
 */
export const NO_PIPELINE_CARDS: readonly NoPipelineCardDef[] = [
  {
    id: "coding",
    workMode: "coding",
    title: "编程团",
    hint: "按 Git 分支与工作树做代码开发，评审后合并回主分支",
  },
  {
    id: "office",
    workMode: "office",
    title: "办公团",
    hint: "按目标清单推进文档、材料整理与日常汇报",
  },
  {
    id: "chat",
    workMode: "chat",
    title: "只要对话",
    hint: "只装对话的文件夹，没有项目页；以后想请团再请",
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

function buildMembersFromSteps(steps: readonly ProjectStepDto[]): TeamMemberSummary[] {
  const pairs = steps.map((s) => ({
    shortName: shortStepName(s.name),
    name: s.name,
  }));
  const avatars = assignMemberAvatars(pairs);
  return steps.map((step, idx) => ({
    stepIndex: idx,
    name: step.name,
    shortName: pairs[idx].shortName,
    avatar: avatars[idx],
    briefOneLine: cleanBriefOneLine(step.brief),
    skills: [...(step.skills ?? [])],
    humanTaskTitles: (step.humanTasks ?? []).map((h) => h.title.trim()).filter(Boolean),
    expectedArtifacts: [...(step.expectedArtifacts ?? [])],
    neverLine: MEMBER_BOUNDARY_NEVER_LINE,
  }));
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
    const members = buildMembersFromSteps(steps);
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
