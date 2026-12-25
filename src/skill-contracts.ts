/**
 * 用户拿自己的技能顶替内置技能后，任务书里补的一节（2026-12-25）。
 * 做法听用户的技能；这里只列 Mesa 界面、机器检查和下一步按字面去读的格式，以及本步要跑的内置检查脚本——
 * 平时写在内置技能里，技能一换就没人教了。内置技能照旧挂着时这一节不出现，任务书不变长。
 * 格式与内置技能两边一起改，tests/skill-contracts.test.ts 按字面核对。
 */
import { SKILL_REF_RE, resolveSkillSlot, type SkillProvides } from "./skill-slots.ts";

interface SlotContract {
  /** when：本步交这份产物才写这一条 */
  formats: { when?: string; text: string }[];
  /** 相对内置技能目录 */
  scripts: string[];
}

const NOTE_HEADINGS = ["一句话总结", "研究问题", "方法", "主要结果", "局限", "可引用点", "与本课题的关系", "疑问与待跟进"];

export const SLOT_CONTRACTS: Record<string, SlotContract> = {
  "lit-search": { formats: [], scripts: [] },
  "lit-notes": {
    formats: [
      {
        text:
          "单篇笔记 `notes/<序号-短标题>.md`：一级标题照抄论文原标题，下面一行 `> 来源 PDF：papers/<文件名>.pdf`（`.pdf` 后不接字，没有 PDF 就改记 DOI），" +
          `小节标题一字不差：${NOTE_HEADINGS.map((h) => `\`## ${h}\``).join("、")}。没读完的不建文件。`,
      },
      {
        when: "notes/angles.md",
        text: "综述卡在「主要结果」后面多两节：`## 覆盖范围与时效`、`## 结构骨架`。",
      },
      {
        text:
          "`notes/index.json` 每篇一条：`fulltextStatus` 写 fulltext / abstract-only / unavailable，`reviewStatus` 写 pending / blocked / reviewed；" +
          "写了笔记的填 `notePath`，有全文的填 `pdfPath`，`kind` 照抄清单，综述填 `cutoffYear`，只速读的记 pending 加 `skimmed: true`。",
      },
      {
        when: "notes/skim.md",
        text: "`notes/skim.md` 表头：`| 键 | 年份 | 主题 | 研究问题 | 方法 | 主要结论 | 新在哪 | 代表图/表 | 全文 |`，键写 `@bibKey`。",
      },
    ],
    scripts: [],
  },
  "review-framework": {
    formats: [
      { text: "「定框架记录」表头：`| 问 | 问题 | 人的选择 | 日期 |`。" },
      {
        text:
          "「覆盖检查」表头：`| 节 | 可写正文篇数 | 仅线索篇数 | 最新一篇年份 | 判断 | 建议 |`；判断以「够」或「薄」开头，建议以「补检：」或「补读：」开头，不补的写 `薄·不补：理由`。",
      },
      { text: "引用只在 `- 拟引用（可写）：[@键1] [@键2]`、`- 拟引用（线索）：…` 两种列表行里计数。" },
      {
        text:
          "用图计划一张图一行：`拼 图1（论点）= (a) [@键1] Fig.2c + (b) [@键2] Fig.1b`、`重绘 图N（论点）= 数据源 notes/extraction.md（指标：…）`、" +
          "`自绘 图N（论点）= 参考 …`、`仅引用 [@键] Fig.n`。",
      },
      { text: "写完用文献脚本跑一遍 `outline-check --outline outline.md`，报的都改完。" },
    ],
    scripts: [],
  },
  "review-writing": { formats: [], scripts: ["ms_check.py"] },
  "review-figures": {
    formats: [{ text: "`figures/README.md` 一张图一节，标题下直接嵌预览图，再写论点、来源、做不成的原因。" }],
    scripts: ["extract_figure.py", "assemble_panels.py", "figure_sources.py", "figure_permissions.py"],
  },
  "research-writing": {
    formats: [
      {
        text:
          "`manuscript/numbers.json` 登记来自结果文件的数字：`{\"id\": \"N001\", \"location\": \"manuscript/<稿件>.md:<行号>\", \"value\": \"<正文里的写法>\", \"source\": \"<结果文件>\", \"path\": \"<JSON 键路径>\"}`。",
      },
    ],
    scripts: ["num_check.py", "ms_check.py"],
  },
  "bib-check": {
    formats: [
      {
        text:
          "先写原文摘录 `manuscript/evidence.json`：`{\"quotes\": [{\"id\": \"Q001\", \"location\": \"manuscript/<稿件>.md:<行号>\", \"key\": \"<bib 键>\", \"quote\": \"<原文原句>\", \"page\": 3}]}`，再跑脚本的 `refs` 和 `quotes`；拦下的照抄进报告。",
      },
    ],
    scripts: ["cite_check.py"],
  },
  "stats-check": { formats: [], scripts: ["stat_check.py"] },
  "figure-forge": {
    formats: [{ text: "每张图用 `fig_evidence.py record` 登记进 `figures/manifest.json`，不手写。" }],
    scripts: ["fig_evidence.py", "fig_lint.py", "fig_check.py"],
  },
  "schematic-forge": {
    formats: [{ text: "示意图交 `figures/<图名>/figure.json` 渲出来的 PPTX、SVG、PNG，旁边放 `brief.md` 和 `facts.md`。" }],
    scripts: ["render_figure.py", "schematic_check.py"],
  },
  "quarto-render": { formats: [], scripts: ["manuscript_font.py", "check_pdf_text.py", "citation_style.py"] },
  "endnote-bridge": { formats: [], scripts: ["sync_docx.py", "cite_docx.py"] },
  "zotero-sync": { formats: [], scripts: ["zotero_docx.py"] },
};

/** 内置技能名（技能位的闭集）；不在里面的就是用户自己的技能 */
const BUILTIN_SLOTS = new Set([
  ...Object.keys(SLOT_CONTRACTS),
  "proposal-writer", "rebuttal-crafter", "data-clean", "data-eda", "slides-deck", "lit-watch", "origin-plot", "blender-research",
]);

/** 简报直接点名、但本步没挂的内置技能（大纲步「按 lit-notes 技能精读」）：别的步骤把它换掉了，这里跟着换。
 *  返回 内置技能名 → 顶替它的技能 */
function swappedElsewhere(
  step: SwapStep,
  steps: readonly { skills: readonly string[] }[],
  provides: SkillProvides,
): Map<string, string> {
  const out = new Map<string, string>();
  for (const anchor of BUILTIN_SLOTS) {
    if (!step.brief.includes(`${anchor} 技能`) || resolveSkillSlot(anchor, step.skills, provides)) continue;
    // 任何一步还挂着内置的就不换
    const holders = steps.map((s) => resolveSkillSlot(anchor, s.skills, provides)).filter((h): h is string => !!h);
    if (holders.length > 0 && !holders.includes(anchor)) out.set(anchor, holders[0]);
  }
  return out;
}

interface SwapStep {
  brief: string;
  skills: readonly string[];
  expectedArtifacts?: readonly string[];
}

export function followSwappedSkills(
  text: string,
  step: SwapStep,
  steps: readonly { skills: readonly string[] }[],
  provides: SkillProvides,
): string {
  for (const [anchor, holder] of swappedElsewhere(step, steps, provides)) text = text.split(`${anchor} 技能`).join(`${holder} 技能`);
  return text;
}

export function swappedSkillLines(
  step: SwapStep,
  steps: readonly { skills: readonly string[] }[],
  provides: SkillProvides,
  isWindows: boolean,
): string[] {
  const own = step.skills.filter((name) => !BUILTIN_SLOTS.has(name));
  const elsewhere = swappedElsewhere(step, steps, provides);
  if (own.length === 0 && elsewhere.size === 0) return [];
  const anchors = new Set(elsewhere.keys());
  if (own.length > 0) for (const m of step.brief.matchAll(SKILL_REF_RE)) anchors.add(m[1]);
  for (const name of own) for (const slot of provides?.[name] ?? []) anchors.add(slot);
  const who: string[] = [];
  const lines: string[] = [];
  const scripts: string[] = [];
  for (const anchor of anchors) {
    const contract = SLOT_CONTRACTS[anchor];
    const holder = elsewhere.get(anchor) ?? resolveSkillSlot(anchor, step.skills, provides);
    if (!contract || holder === anchor) continue;
    if (holder) who.push(`${holder} 顶替 ${anchor}`);
    for (const f of contract.formats) if (!f.when || step.expectedArtifacts?.includes(f.when)) lines.push(`- ${f.text}`);
    for (const file of contract.scripts) scripts.push(`${anchor}/scripts/${file}`);
  }
  if (scripts.length > 0) {
    lines.push(
      `- 检查和转换脚本用 Mesa 自带的，在 \`${isWindows ? "$env:MESA_SKILLS" : "$MESA_SKILLS"}\` 下，用 MESA_PYTHON 跑：${scripts.map((s) => `\`${s}\``).join("、")}。文件不在就如实写没跑，不自己写一个代替。`,
    );
  }
  if (lines.length === 0) return [];
  return [
    "## 换了技能后仍照着写的格式",
    `${who.length > 0 ? `${who.join("，")}；上文还写着旧技能名的，一样按新技能做。` : ""}做法照新技能，它要写的内容一样不少，放进下面最接近的小节或另加小节；下面这些名字和表头，界面和下一步按字面读，一字不差。`,
    ...lines,
  ];
}
