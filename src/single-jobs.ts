/**
 * 「只做一件事」（2026-12-27）：不套流程，点了把开场白填进主对话输入框，人补上材料再发。
 * 开场白只写要什么、能不能动文件、结果放哪；怎么做归技能（没装技能也照样能做）。
 * 要填的空放最后几行，光标正好停在那里。纯数据，配 tests/single-jobs.test.ts。
 */
export interface SingleJob {
  id: string;
  label: string;
  /** 悬停说明：会得到什么 */
  hint: string;
  /** 开场白点名的内置技能 */
  skills: readonly string[];
  prompt: string;
}

const DRAFT = "稿子（拖进来或写路径，不写就用项目里最新的一份）：";

export const SINGLE_JOBS: readonly SingleJob[] = [
  {
    id: "mock-review",
    label: "模拟审稿",
    hint: "从审稿人的角度挑最可能被退稿的问题，只看不改",
    skills: ["research-writing", "review-writing"],
    prompt: [
      "从审稿人的角度把这份稿子通读一遍，挑出最可能让它被退的问题，最要命的排前面，每条写清在哪、为什么、怎么解决。",
      "有 research-writing 技能就按里面审稿的做法（综述用 review-writing）。只看不改，结果直接回在对话里。",
      "想投的期刊：",
      DRAFT,
    ].join("\n"),
  },
  {
    id: "stats",
    label: "查统计",
    hint: "查样本量、检验方法、p 值和多重比较，只看不改",
    skills: ["stats-check"],
    prompt: [
      "检查这份稿子的统计：n 指的是什么、检验选得对不对、p 值和置信区间能不能对上、该校正的多重比较有没有校正。",
      "有 stats-check 技能就按它做。只看不改，结果直接回在对话里，分开列要改的和要我补的信息。",
      DRAFT,
    ].join("\n"),
  },
  {
    id: "citations",
    label: "核对引用",
    hint: "查文献存不存在、题录对不对、正文和文献表对不对得上",
    skills: ["bib-check"],
    prompt: [
      "逐条核对这份稿子的引用：文献存不存在、题录对不对、正文和文献表对不对得上。原文支不支持那句话单独列，没读到原文的写「没核对」。",
      "有 bib-check 技能就按它做。只看不改，结果直接回在对话里。",
      DRAFT,
    ].join("\n"),
  },
  {
    id: "figure",
    label: "画一张投稿图",
    hint: "从你的数据画一张能投稿的图，附可重跑的脚本",
    skills: ["figure-forge"],
    prompt: [
      "用这份数据画一张投稿用的图。先说这张图要让读者相信什么、用什么图型，我同意了再画。",
      "有 figure-forge 技能就按它做。原始数据不改，图和脚本放 output/quick/。",
      "目标期刊：",
      "想说明什么：",
      "数据文件（拖进来或写路径）：",
    ].join("\n"),
  },
  {
    id: "read-paper",
    label: "精读一篇文献",
    hint: "讲清问题、做法、结果撑不撑得住结论，关键数字带页码",
    skills: ["lit-notes"],
    prompt: [
      "读这篇文献，讲清它回答什么问题、怎么做的、结果撑不撑得住结论、对我的课题有什么用。关键数字写明页码或图表号。",
      "有 lit-notes 技能就按它的轻量模式做。直接在对话里讲，先不存笔记。",
      "我最关心的：",
      "文献（拖进来或写路径）：",
    ].join("\n"),
  },
  {
    id: "slides",
    label: "做组会幻灯片",
    hint: "先给故事线和逐页大纲，你同意了再做成幻灯片",
    skills: ["slides-deck"],
    prompt: [
      "把这些材料做成组会幻灯片。先给我故事线和逐页大纲，我同意了再做。数字和图只用材料里已有的。",
      "有 slides-deck 技能就按它做。",
      "讲多久、讲给谁听：",
      "材料（拖进来或写路径）：",
    ].join("\n"),
  },
];
