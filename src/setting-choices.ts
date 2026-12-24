/**
 * 模板全局设定的填写形态（2026-11-04 用户拍板：选择题改点选）。
 * 设定行仍是「问题：（A / B / C）」一行文字（项目规则里的空位、下游读法都不变）；
 * 括号里是几个短选项时，填写屏把它们画成可点的选项，另加「其他…」自填；
 * 括号里是说明或示例（含标点、以「如」开头）时照旧是输入框。
 */

export interface SettingField {
  q: string;
  hint: string;
  /** 可点选的选项；null = 自由填写 */
  options: string[] | null;
}

const MAX_OPTION_LEN = 12;

export function parseSettingLine(line: string): SettingField {
  const trimmed = line.trim();
  const i = trimmed.indexOf("：");
  if (i < 0) return { q: trimmed, hint: "", options: null };
  const q = trimmed.slice(0, i);
  const hint = trimmed.slice(i + 1).replace(/^（|）$/g, "");
  return { q, hint, options: choicesFromHint(hint) };
}

function choicesFromHint(hint: string): string[] | null {
  if (!hint || /^如/.test(hint)) return null;
  const parts = hint.split(" / ").map((p) => p.trim());
  if (parts.length < 2 || parts.length > 5) return null;
  if (parts.some((p) => !p || p.length > MAX_OPTION_LEN || /[；，。、;,]/.test(p))) return null;
  return parts;
}

/**
 * 选项卡片上的一行白话（按问题名；有说明的题画成带说明的卡片）。这里是给人看的，
 * 写「选了会怎样」，不写给 AI 的纪律（「篇幅不是凑数」「严格检索不是系统综述」在任务书和技能里）。
 * closed = 只能在给定选项里选（下游按选项原文判断，如检索步认「严格检索档」），不给自定义项。
 * custom = 非 closed 卡片题的通栏自定义卡片文案（如文献数据抽取表的「自己指定列…」）。
 */
export interface SettingNotesDef {
  options: Record<string, string>;
  closed?: boolean;
  custom?: { label: string; note?: string; placeholder?: string };
}

export const SETTING_NOTES: Record<string, SettingNotesDef> = {
  综述深度: {
    options: {
      标准档: "以一个主要文献库检索，逐篇筛选。适合大多数综述",
      严格检索档: "再顺着已选文献的参考文献和被引文献补查，并记下完整检索过程。适合要写检索方法的投稿，耗时明显更长",
    },
    closed: true,
  },
  文献数据抽取表: {
    options: {
      "让 AI 提议列": "精读开工时 AI 按课题提议 6–10 列（含单位与测试条件）问你一次，你定了才开始填。适合要做性能对照表的定量领域",
      不需要: "不建抽取表，对照表照旧回笔记里找数",
    },
    custom: {
      label: "自己指定列…",
      note: "直接写出要抽取的指标列，精读时照表逐篇填",
      placeholder: "如 催化剂、过电位@10 mA/cm²、Tafel 斜率、稳定性",
    },
  },
};

/** 点选「其他…」时按问题给的输入框提示（未列出的题回落到「写你自己的答案」） */
export const SETTING_CUSTOM_PLACEHOLDERS: Record<string, string> = {
  去向: "如 会议特邀综述 / 课题组内部报告",
  综述角度: "如 聚焦近五年原位表征在 HER 机制中的应用",
  读者与文风: "如 偏方法对比，兼顾刚进方向的研究生",
  目标篇幅: "如 约 5000 词 / 12 页双栏",
};

export function customPlaceholderFor(q: string): string {
  return SETTING_NOTES[q]?.custom?.placeholder ?? SETTING_CUSTOM_PLACEHOLDERS[q] ?? "写你自己的答案";
}

/** 选了这个选项时追问的一项（可不填）；填了按 tag 并进同一行答案，如「投期刊（目标期刊：Chemical Reviews）」 */
export interface SettingFollowUpDef {
  option: string;
  label: string;
  tag: string;
  placeholder: string;
}

export const SETTING_FOLLOW_UPS: Record<string, SettingFollowUpDef> = {
  去向: {
    option: "投期刊",
    label: "目标期刊（可选）",
    tag: "目标期刊",
    placeholder: "如 Chemical Reviews；AI 会对照它的篇幅与格式要求",
  },
  综述角度: {
    option: "聚焦某个子问题",
    label: "具体聚焦什么（可选）",
    tag: "具体",
    placeholder: "如 酸性介质下非贵金属催化剂的稳定性",
  },
};

export function answerWithFollowUp(q: string, answer: string, followUp: string): string {
  const fu = SETTING_FOLLOW_UPS[q];
  const extra = followUp.trim();
  if (!fu || answer.trim() !== fu.option || !extra) return answer;
  return `${answer.trim()}（${fu.tag}：${extra}）`;
}

/** 非期刊去向时隐藏「按期刊要求」，避免去向与目标篇幅冲突 */
const NON_JOURNAL_DESTINATIONS = new Set(["毕业论文一章", "课程作业"]);

export function isSettingOptionHidden(
  q: string,
  opt: string,
  answersByQ: Readonly<Record<string, string>>,
): boolean {
  if (q === "目标篇幅" && opt === "按期刊要求") {
    return NON_JOURNAL_DESTINATIONS.has((answersByQ["去向"] ?? "").trim());
  }
  return false;
}

export interface LitSourceChoice {
  id: "search" | "zotero" | "endnote" | "folder";
  label: string;
  note: string;
}

/** 主对话设定卡与流程线共用的四项文献来源（对应后端 project.toml `lit_source`） */
export const LIT_SOURCE_CHOICES: readonly LitSourceChoice[] = [
  { id: "search", label: "让 Agent 检索", note: "不用准备，开工即检索" },
  { id: "zotero", label: "我有 Zotero 库", note: "只读引用本地 Zotero 题录与附件" },
  { id: "endnote", label: "我有 EndNote 库", note: "把导出的 XML 或 RIS 放进项目" },
  { id: "folder", label: "我已有 PDF / 题录", note: "使用项目内已有 PDF 或题录文件" },
];

export interface MainChatStarterItem {
  key: string;
  label: string;
  templateId: string;
  badge?: string;
  summary: string;
}

/** 科研主对话空态「想从哪里开始？」首屏四项（S01）；其余内置模板归入「更多」 */
export const MAIN_CHAT_PRIMARY_STARTERS: readonly MainChatStarterItem[] = [
  {
    key: "review",
    label: "撰写综述",
    templateId: "review",
    badge: "英文",
    summary: "文献检索 → 精读 → 大纲 → 初稿 → 定稿",
  },
  {
    key: "research-paper",
    label: "研究论文",
    templateId: "research-paper",
    summary: "文献与空白 → 实验设计 → 执行与分析 → IMRaD 成稿",
  },
  {
    key: "data-processing",
    label: "数据分析",
    templateId: "data-processing",
    summary: "数据登记与检查 → 清洗整理 → 探索性分析 → 报告",
  },
  {
    key: "manuscript",
    label: "处理已有稿件",
    templateId: "submission-rebuttal",
    summary: "首投期刊适配与投稿材料，或按轮次审稿返修",
  },
];

const PURPOSE_SETTING_KEYS = new Set([
  "去向",
  "目标期刊",
  "报告给谁看",
  "学位类型与学校模板",
  "目标期刊或学校",
]);

const LANGUAGE_SETTING_KEYS = new Set([
  "语种",
  "论文语种",
  "篇幅与语种",
  "写作语言",
]);

export interface MainChatSettingPartition {
  /** 「用途」对应的 projectSettings 下标；<0 表示模板无此项 */
  purposeIndex: number;
  /** 「写作语言」对应的 projectSettings 下标；<0 表示模板无此项（固定英文或独立补充） */
  languageIndex: number;
  /** 其余 projectSettings 下标 */
  moreIndices: number[];
  /** 其余项是否收进「更多设定」：只剩一两项时直接摆出来，不让人多点一次（数据处理的「数据放在哪」） */
  foldMore: boolean;
  /** 模板是否固定英文写作（内置 review 英文综述禁止选中文伪装） */
  fixedEnglish: boolean;
}

/** 将模板的 projectSettings 拆分为首屏「用途 / 写作语言」与折叠区「更多设定」（S02） */
export function partitionMainChatSettings(
  templateId: string,
  parsedSettings: readonly SettingField[],
): MainChatSettingPartition {
  const fixedEnglish = templateId === "review";
  const purposeIndex = parsedSettings.findIndex((f) => PURPOSE_SETTING_KEYS.has(f.q));
  const languageIndex = fixedEnglish
    ? -1
    : parsedSettings.findIndex(
        (f, idx) => idx !== purposeIndex && LANGUAGE_SETTING_KEYS.has(f.q),
      );
  const moreIndices: number[] = [];
  for (let i = 0; i < parsedSettings.length; i += 1) {
    if (i !== purposeIndex && i !== languageIndex) moreIndices.push(i);
  }
  return { purposeIndex, languageIndex, moreIndices, foldMore: moreIndices.length > 2, fixedEnglish };
}

/** 「主题」输入框的提示：按模板问该问的事 */
export function topicPlaceholder(templateId: string): string {
  switch (templateId) {
    case "review":
      return "这篇综述主要回答什么问题？（如 碱性电解水非贵金属催化剂的工业电流密度稳定性）";
    case "data-processing":
      return "想从这份数据里弄清什么？";
    case "submission-rebuttal":
    case "latex-paper":
      return "稿件题目";
    default:
      return "这项研究主要回答什么问题？";
  }
}

/** 应用模板后的 S04 讨论邀请文案与主对话输入框预填开场白（不自动发送、不落盘草稿） */
export function buildPostApplyInvitation(
  firstStep: { name: string; workspaceName?: string | null } | undefined,
  topic?: string | null,
): { question: string; openerPrompt: string } {
  const ws = (firstStep?.workspaceName ?? "").trim();
  const isLitSearch = ws === "lit-search" || ws === "lit-survey-search";
  const stepName = firstStep?.name.trim() || "第一步";
  const cleanTopic = (topic ?? "").trim();
  const question = isLitSearch
    ? "要先讨论检索范围和筛选标准吗？"
    : `要先讨论「${stepName}」的范围和要求吗？`;
  const openerPrompt = isLitSearch
    ? cleanTopic
      ? `我们先围绕「${cleanTopic}」讨论一下文献检索范围和纳入/排除筛选标准：核心研究问题怎么界定，时间范围、研究对象与排除边界怎么划？请一次问我一个关键问题。`
      : "我们先讨论一下文献检索范围和纳入/排除筛选标准：核心研究问题怎么界定，时间范围、研究对象与排除边界怎么划？请一次问我一个关键问题。"
    : cleanTopic
      ? `我们先围绕「${cleanTopic}」讨论一下「${stepName}」这一步的范围、输入材料和关键要求。请一次问我一个关键问题。`
      : `我们先讨论一下「${stepName}」这一步的范围、输入材料和关键要求。请一次问我一个关键问题。`;
  return { question, openerPrompt };
}
