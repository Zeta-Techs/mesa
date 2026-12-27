import type { HumanTaskDto, ProjectStepDto, StepFanOutDto } from "./types";
import {
  DRAFT_EVIDENCE_DEFAULT,
  KEEP_WORKING_CLAUSE,
} from "./step-decisions.ts";

/**
 * 内置流水线模板库（§11.3 机制二、§11.4 P1b 首启引导轻量版）：
 * 步骤是写在 project.toml 里的可编辑预设，引擎不识别「文献/论文」语义。
 * 六套内置模板覆盖综述/科研论文/数据处理/毕业论文/投稿与返修/LaTeX 论文，新增场景 = PIPELINE_TEMPLATES 加一项；
 * 用户自己的版本存成「我的任务」（任务包，task_packs.rs），选择器里与本库一起列；内置另存的记 based_on，内置升级时比差异。
 *
 * 简报写作约定（低风险准备可继续，科研决定不得以沉默代替同意）：
 * - 输入写死：明确引用上一步产物路径（合并进 main 后新工作区自带），不让 Agent 猜；
 * - 决策分层：可逆整理给默认值；问题、证据、口径、授权由人确认，未知允许阻塞。
 * - 交付写死：产物路径、格式、完成标准逐项列出，与 expectedArtifacts 对应。
 * v1 只写模板骨架；演示数据与示例 PDF 属完整版首启引导，本批不做。
 */
export interface PipelineTemplateDef {
  id: string;
  name: string;
  description: string;
  steps: ProjectStepDto[];
  /** 这套流程带给 Agent 的纪律。按模板内容写，不与工作方式默认条混用。 */
  projectRules?: string[];
  /** 全局设定的建议项（v3.89）：贯穿全程的决定——应用模板时预填进项目层，
   *  而不是塞进某一步的决策项（那属层级错配：它们决定后面每一步）。
   *  没填的保留「名称：（提示）」占位，人在项目设置里改，或让商量时的 Agent 问完再改。
   *  占位不写进 TASK.md。 */
  projectSettings?: string[];
  /** 已在真实课题上从头到尾走完过一遍。没走过的在选择器上标「未实测」，走完一套再改成 true。 */
  fieldTested?: boolean;
}

/** 未实测模板的徽标与悬停说明（三处模板选择器共用） */
export const UNTESTED_TEMPLATE_BADGE = "未实测";
export const UNTESTED_TEMPLATE_HINT =
  "这套步骤还没有在真实课题上从头到尾走过一遍，用的时候任务书可能要边走边改";

/** 应用模板时写入 settings：本模板纪律 + 全局设定。没填的保留模板里的占位行。 */
export function settingsForTemplateApply(
  tpl: Pick<PipelineTemplateDef, "projectRules" | "projectSettings">,
  filled?: readonly (string | undefined)[],
): string[] {
  const rules = (tpl.projectRules ?? [])
    .map((line) => line.trim())
    .filter(Boolean);
  const globals: string[] = [];
  for (const [i, line] of (tpl.projectSettings ?? []).entries()) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const answer = filled?.[i]?.trim();
    const sep = trimmed.indexOf("：") >= 0 ? "：" : trimmed.indexOf(":") >= 0 ? ":" : "";
    const q = sep ? trimmed.slice(0, trimmed.indexOf(sep)).trim() : trimmed;
    if (!q) continue;
    globals.push(answer ? `${q}：${answer}` : trimmed);
  }
  return [...rules, ...globals];
}

export type SubmissionMode = "initial" | "revision";

const LIT_SEARCH_ARTIFACTS = [
  "papers/screening.md",
  "papers/included.md",
  "papers/included.json",
  "papers/to-fetch.md",
  "papers/to-fetch.ris",
  "papers/endnote-import.ris",
];

const MANUSCRIPT_FINALS = [
  "manuscript/paper-final.md",
  "manuscript/review-final.md",
  "manuscript/thesis-final.md",
];


/** 初稿正文字体：有合理默认、换了只要重渲一次，不停下来问（2026-12-25 改，原先渲染前问一次）。 */
const DRAFT_TYPEFACE =
  "正文字体默认英文 Times New Roman、中文宋体，「已定方向」或项目规则写了别的就用那个，不停下来问；报告里写一句用了什么，想换说一声，重渲即可。第一次渲染前先跑内置 quarto-render 技能的 scripts/manuscript_font.py（写好 YAML，生成 manuscript/typeface.md 与 Word 模板 manuscript/reference.docx）。本机缺指定字体时停下说明，不私自换。";

/** 科研质量门复用文字，不增加编排层；报告状态不替代人的验收。 */
const QUALITY_STATUS =
  "报告开头写「## 验收摘要」五行：① 回答了什么；② 关键证据在哪、怎么复现；③ 尚未验证；④ 影响结论的未决问题；⑤ 需要人决定什么。证据对不上的句子标 [待核实]、[待补实验] 或「仅摘要」，不补成已验证。数据、方法或来源变了，重新核对后才能沿用旧结论。做完只写「已生成待审」，通过由人写。\n";

/** 分析结果里可被后文引用的结论。状态只有人能改成已认可。 */
const CLAIM_ENTRIES =
  "主要结论写进「## 结论条目」，每条一行：`- C001 | 结论一句话 | 来源：路径或 [@键] 或原文位置 | 强度：支持/部分支持/不足 | 状态：待审`。编号不重排；状态只由人改成「已认可」或「撤回」，后文只用「已认可」的。\n";

/** 人拍板后的问题与范围，供后续任务书引用。 */
const APPROVED_QUESTION =
  "主报告写「## 已批准问题与范围」：问题一句话、纳入范围、明确不纳入、批准状态（已批准或未批准）。「已定方向」里写明问题和范围的就是批准，照着记已批准、不再问；人没拍板就写未批准，后文不当成已定。\n";

/** 假设、主指标、停止规则收成可引用条目。 */
const APPROVED_DESIGN =
  "design.md 写「## 已批准设计」：假设编号（H1 起）、主指标、停止规则、批准状态（已批准或未批准）。执行和分析只对着这些编号。\n";

/** 一份稿上的章节状态和允许集，不拆成多个写作步骤。 */
/** 初稿默认顺序写（2026-11-07 用户追问分路一致性后拍板，design-research-completion.md §1）：一段对话按章节顺序写，
 *  先定写作规范，每节写完记要点 / 新术语 / 关键数带进下一节，引言、结论最后写 */
const DRAFT_ORDER =
  "先写 manuscript/style-sheet.md（术语缩写、符号单位、时态；已有就接着用），再按大纲一节一节写。每写完一节，在 section-status.md 记下要点、新术语和关键数，写下一节前读一遍。引言、结论、摘要最后写。\n";

const SECTION_STATUS =
  "动笔前写 manuscript/section-status.md：文首「## 允许集」列 references.bib 的键、已认可的结论编号、结果表里的数字；每节写要回答什么、用什么材料、还缺什么、状态。正文出现允许集以外的键、结论或数字，标 [待核实] 或 [待补实验]。\n";

/** 「同步到文献库」挂在三套模板的初稿步（2026-11-10 用户拍板从精读挪来）：大纲后还会补文献，初稿保存后清单才基本定；
 *  定稿出的两份带引用域的 Word 要库里每篇恰好一条，所以在定稿开工前同步一次。Agent 只管把引文库写对 */
const LIBRARY_SYNC_AT_DRAFT =
  "引文以 references.bib 为准；往 Zotero、EndNote 里导由人点「同步到文献库」，你不写 RIS。\n";

/** 会改已有成稿的步骤：先报告，人决定后才改。 */
const REVIEW_FIRST =
  "本步分两轮。第一轮只写审查报告，不改稿件：「## 严重问题」「## 一般问题」「## 建议」三节（没有写无），每条从 R001 编号、单独成段，先一句话点明毛病，再写位置、问题、类别（事实/引用/逻辑/数据/写作）；严重问题只放会动摇结论的，最要命的在前；改几个字就好的归一般，同类合成一条。汇总的数（N of M、范围、「均」「全部」）和文中自定的分级，逐项回对表格与笔记。写完报告就停，请人到流程线「逐条决定审查报告」那一行点选；报告里不预留「决定：」行，也别让人手改报告；已有「决定：」的条目不改编号、不拆分。第二轮只改人接受或要求修改的条目；数字、因果、样本、结论范围的改动记进 changelog 的「科学改动」。\n";

/** 没挂写作技能的步骤（LaTeX 定稿、投稿预审）怎么当审稿人；挂了的点名技能里的清单，不在任务书重写。 */
const REFEREE_READ =
  "先看图表和数据自己下判断，再看作者怎么说：比最近的工作新在哪、缺哪组对照、有没有别的解释、结论有没有超出数据";

/** 定稿步怎么问引用样式。三套稿共用这一句，避免论文/学位论文又写回「没有就问刊名」。
 *  人没换样式就按初稿编号渲；只有确认了期刊才写 submission/target-journal.md。 */
const STYLE_AT_FINAL =
  "引用样式由人在流程线「更换引用样式」里选；没选就沿用初稿编号照常渲，不停下来问，沿用编号就不要写 submission/target-journal.md。写了刊名的按该刊作者须知排，再对照 references.bib 里该刊最近 2–3 篇，两边不一致就问。";

/** 人在 EndNote 里改过的 Word，由 Agent 读回，确认后才改源稿。 */
const ENDNOTE_SYNC =
  "人在 EndNote 里改过 output/endnote.docx 或 manuscript/source.docx 之后，运行内置 endnote-bridge 技能的 scripts/sync_docx.py，只写 papers/endnote-sync-report.md。人逐条写接受或拒绝；接受的删除才从源稿去掉对应 [@键]，接受的新文献才追加进 references.bib。\n";

function styleChoiceTask(): HumanTaskDto {
  return {
    title: "更换引用样式",
    // 空落点 = 纯脑力事项：形式在流程线行内选，不交文件。
    target: "",
    guidance:
      "想换成上标、作者-年或某本期刊的格式，在这一行点选，会回到原来的对话让 AI 重渲 PDF、Word 和两份带引用域的 Word（LaTeX 稿不出这两份）。沿用初稿的方括号编号就直接勾掉。选期刊时 AI 会读该刊作者须知、对照库里该刊最近的综述，对不上会停下来问你。",
    timing: "after",
    completion: "manual",
  };
}

function endnoteSyncTask(): HumanTaskDto {
  return {
    title: "决定 EndNote 同步项",
    // guidance 是人看的人工事项文案，不走 renderTaskMd 的占位解析——
    // 先把 {skill:锚名} 解析成锚名可读形态（同 resolveSkillRefs 的空缺兜底语义）
    guidance: ENDNOTE_SYNC.trim().replace(/\{skill:([a-z0-9-]+)\}/g, "$1"),
    target: "papers/endnote-sync-report.md",
    timing: "after",
    optional: true,
    completion: "manual",
  };
}

/** 拼图是从别人论文 PDF 裁的：投稿前换出版社原图、申请转载许可，只能作者本人做（2026-10-24 用户拍板）。
 *  AI 在定稿步写清单 submission/figure-permissions.md，人逐块办完自己勾掉；不挡定稿渲染。 */
function figurePermissionTask(): HumanTaskDto {
  return {
    title: "换原图与申请转载许可",
    guidance:
      "拼图里的块是从别人论文的 PDF 裁的，投稿前要处理版权。点「打开清单」逐块办：标「要申请」的到文章页的 Request permissions（多数走 RightsLink）提交，许可只能你本人申请；开放获取（CC BY）的照清单写的出处注明即可。办一块就在清单里改一块的「状态」。期刊要出版社原图时，在文章页下载高清原图放进项目根 papers/figure-originals/。改好点「清单改好了，交给 AI」，AI 按状态改图注、有原图的块重裁重拼。全部办完勾掉这一项。",
    target: "submission/figure-permissions.md",
    timing: "after",
    completion: "manual",
  };
}

/** 综述流程到定稿就结束，后面没有投稿材料步：作者、单位、基金、利益冲突、AI 使用声明只能由作者本人填
 *  （2026-10-24 HER 实证：初稿 author 写着待补，全流程没有一处提醒）。AI 只写空白模板，不代填。 */
function declarationsTask(): HumanTaskDto {
  return {
    title: "填作者、单位与投稿声明",
    guidance:
      "点「打开填写」：在 Authors 一节写作者、单位、通讯作者邮箱，再填基金、利益冲突、作者贡献；AI 使用声明是 AI 按 Mesa 统计的 AI 使用记录（项目里 .ccode/ai-usage.md）起的草稿，核对用途、补上 Mesa 之外用过的工具后改定。AI 不代填这些。填好点「填好了，交给 AI」，AI 把作者写进稿件开头、声明并进文末，再重渲。",
    target: "submission/declarations.md",
    timing: "after",
    completion: "manual",
  };
}

/** 定稿里剩下的 [待核实] 列成一张清单给人逐条裁决（综述先有；2026-10-24 按 HER 那一轮推到论文、学位论文定稿：
 *  三套定稿都会标 [待核实]，原先只有综述把它们列出来，另两套留在稿子里没人管）。 */
function verificationListClause(
  finalMd: string,
  opts: { marker?: string; checkFile?: string; list?: string; checkItems?: string; source?: string } = {},
): string {
  // marker / checkFile / list：LaTeX 用「% TODO 待核实」与 final-check.md，数据处理写 analysis/ 下（2026-11-02 推广）；缺省即综述原文
  const marker = opts.marker ?? "[待核实]";
  const checkFile = opts.checkFile ?? "citation-check.md";
  const list = opts.list ?? "manuscript/verification-decisions.md";
  const checkItems = opts.checkItems ?? "「疑似编造/元数据存疑」";
  const source = opts.source ?? "[@键]";
  return (
    `把 ${finalMd} 里每条 ${marker}、${checkFile} 里每条${checkItems}、核验脚本拦下的和仅摘要待确认的（.ccode/checks/），列进 ${list}：` +
    `\`- V001 | 位置：文件:行 | 原文摘要：…… | 来源：${source} | 建议：…… | 裁决：待裁决 | 依据：\`。同一来源、同一种改法的并成一条，位置全列上；仅摘要的每篇一条，其中只当背景引的合成一条。审查报告决定过的、你已核清的脚本提示不列。` +
    "「建议」写你对过原文后的改法；「裁决」「依据」留给人，不代填；一条都没有就写「没有要裁决的条目」。"
  );
}

function verificationDecisionTask(
  redo = "并重渲 PDF、Word 和两份域稿",
  target = "manuscript/verification-decisions.md",
): HumanTaskDto {
  return {
    title: "逐条裁决 [待核实] 与存疑条目",
    guidance:
      `处理定稿里还标着「待核实」的句子、仅摘要待确认项，以及引用检查里疑似编造、元数据存疑的条目，没有就勾上跳过。接受＝确认保留当前写法：带「待核实」「待补实验」标记的去掉标记，尚未补全文 PDF 的仅摘要句子仍保留句内摘要级限定（如 the abstract reports），元数据存疑项维持引文库现有条目；拒绝＝删掉这句；修改＝按你写的改。暂时核不了的（比如补充材料还没拿到）选修改，写「改成摘要级表述」或「保留待核实」。点完 AI 按裁决改稿，${redo}。`,
    target,
    timing: "after",
    completion: "decisions_cleared",
  };
}

function reviewDecisionTask(target: string): HumanTaskDto {
  return {
    title: "逐条决定审查报告",
    guidance:
      "报告写出来后，在这一行逐条点接受、拒绝或修改。点完会回到原来的对话，按决定继续改稿。拒绝的不改。",
    target,
    timing: "after",
    completion: "decisions_cleared",
  };
}

/** 开放获取取哪个版本（2026-10-22 实证：简报把「作者主页 preprint」列进开放获取，项目又定了不收预印本，
 *  Agent 先下了 Research Square 的预印本再删）。版本只看接口给的版本与托管处，不靠文件名猜 */
const OA_VERSION_CLAUSE =
  "开放获取只下正式发表版或机构库里的录用稿；预印本版本只在标准允许预印本时下。";

/** 精读步 TASK 合同。写法细节以 lit-notes 技能为准；此处堵住「每篇都有文件=完成」。 */
/** 精读按篇分几路（2026-11-03 协作四期，fan-out.ts / fan_out.rs）：开工弹层勾了才分，几路由 included.json 里纳入的篇数定；
 *  各路只写自己那几篇的笔记，索引、引文库、待获取清单、交棒与验收摘要留给收尾一路 */
const LIT_NOTES_FANOUT: StepFanOutDto = {
  items: "papers/included.json",
  filter: "decision=included",
  key: "id",
  label: "title",
  per: 8,
  max: 4,
  own: "notes/<序号>-<短标题>.md（序号照上面给的写；已有同篇笔记的按本步精读技能的办法在原文件上续写）；要填抽取表的写本路的 notes/extraction-<本路号>.md（表头同 notes/extraction.md）。不跑 lit_records.py write、不改 papers/ 下的清单（归检索那一步）",
  merge:
    "按本步的精读技能收尾：用文献脚本 lit_records.py bib 写 references.bib（papers/ 下的清单归检索，不跑 write、不改）；按各路写好的笔记把 notes/index.json 与 papers/included.json 全部 id 对齐" +
    "（id、bibKey、fulltextStatus、reviewStatus、notePath）；写 notes/handoff.md 与本步验收摘要。有各路 notes/extraction-<路号>.md 的合进 notes/extraction.md（一张表，来源列统一写成 [@键]：各路有的写成 @键 少了方括号），合完删掉各路的。",
};

/** 综述精读第一轮的分路（2026-11-05 用户拍板改：综述精读 + 研究论文全部速读，design-review-loop.md §7.3）：
 *  照旧按全部纳入的篇分；各路只写自己的文件，速读行写本路的 notes/skim-<路号>.md，收尾合成 notes/skim.md */
const REVIEW_NOTES_FANOUT: StepFanOutDto = {
  ...LIT_NOTES_FANOUT,
  own:
    "综述写 notes/<序号>-<短标题>.md（写成综述卡，序号照上面给的写；已有同篇笔记的按技能的配对办法在原文件上续写）；" +
    "研究论文不写单篇笔记，只在 notes/skim-<本路号>.md 写速读行（表头照技能「速读表」，键列用 papers/included.json 的 @bibKey、没有时用 @姓+年，有全文的顺带扫图注填「代表图/表」）；要填抽取表的写本路的 notes/extraction-<本路号>.md。不跑 lit_records.py write、不改 papers/ 下的清单（归检索那一步）",
  merge:
    LIT_NOTES_FANOUT.merge +
    "把各路 notes/skim-<路号>.md 合进 notes/skim.md（一张表、按主题排，键列与 references.bib 的 @bibKey 逐条对齐），合完删掉各路的。研究论文在 index 记 reviewStatus=pending、skimmed: true。再跑 lit_records.py angles-facts，按本步简报写 notes/angles.md。",
};

/** 数据清洗按数据集分几路（2026-11-04）：数据登记一步写的 data/datasets.json，每路 1 个起、最多 4 路。
 *  各路只画像、起草本批规则与脚本（拿不准的标 [待确认]），不问人、不写 cleaning/ 顶层文件；收尾一路合规则、问人、写总入口与对账 */
const DATA_CLEAN_FANOUT: StepFanOutDto = {
  items: "data/datasets.json",
  filter: "",
  key: "id",
  label: "name",
  per: 1,
  max: 4,
  own:
    "cleaning/batches/<序号>-<数据集名>/ 下的文件：本批画像 profile.md、规则草案 rules.md（拿不准的标 [待确认]）、清洗脚本 clean.py（只读原始数据）、报告片段 report.md；" +
    "各路问不了人，去重、剔除、插补、合表、单位与编码这类关键规则只写进草案、脚本里默认不执行（留开关），收尾一路问过人再开；" +
    "处理后的数据写产物目录、文件名带序号。不写 .ccode/help-wanted.md 与 cleaning/ 顶层文件（rules.md、clean.py、manifest、报告、fields.json、rule-decisions.md），不问人",
  merge:
    "按 data-clean 技能收尾：把 cleaning/batches/ 各批规则草案合成 cleaning/rules.md（同一条合并、各批冲突的标 [待确认]）；按任务书第 1 条先报数、写 help-wanted 问人，[待确认] 列进 cleaning/rule-decisions.md；" +
    "人答过后按裁决打开各批脚本里对应的关键规则开关；cleaning/clean.py 做总入口（支持 --input/--output，依次调各批脚本）；写 cleaned-data-manifest.md、cleaning-report.md、cleaning/fields.json 与本步验收摘要。",
};

/** 综述初稿按章节分几路（2026-11-07，design-research-completion.md §1）：大纲一步交的 manuscript/sections.json 定几路；
 *  开工弹层默认不勾，人勾了才分。各路只写正文分给自己的节，引言 / 结论 / 摘要与统稿留给收尾一路 */
const REVIEW_DRAFT_FANOUT: StepFanOutDto = {
  items: "manuscript/sections.json",
  filter: "",
  key: "id",
  label: "title",
  per: 2,
  max: 4,
  own:
    "manuscript/sections/<序号>-<短标题>.md，只写分给本路的正文节（不写引言、结论与展望、摘要）。动笔前读完整份 outline.md、manuscript/style-sheet.md 与相邻节在大纲里的要点；" +
    "术语、缩写、符号按写作规范，规范里没有的新术语写在本路文件末尾「## 建议加进写作规范」，不改 style-sheet.md；引用、对照表、用图计划照任务书。" +
    "不写 manuscript/draft.md 与 section-status.md，不渲染",
  merge:
    "统稿：把 manuscript/sections/ 各路按大纲顺序合进 manuscript/draft.md，写引言、结论与展望、摘要；补节与节之间的过渡、删重复；" +
    "把各路「建议加进写作规范」并进 style-sheet.md，全文术语按规范统一，缩写只在首次出现处定义；同一篇文献在不同节引的数要一致（有 notes/extraction.md 的对照它，对不上的列进待核实）；" +
    "图表编号与交叉引用连续；写 section-status.md；再按任务书渲染与自检。合完删掉 manuscript/sections/。",
};

/** 文献数据抽取表（2026-11-07 科研流程补全 §3）：定量领域的性能对照表从这张表出，每格带出处 */
const EXTRACTION_CLAUSE =
  "项目规则「文献数据抽取表」定了列的，读每篇时填 notes/extraction.md：一个样品或条件一行，末两列「来源 [@键]」「页码 / 图表」，查不到写「—」，不估，综述里转引的注明「转引」。写「让 AI 提议列」而「已定方向」里没有列的，提 6–10 列问一次再填；写「不需要」就不建。\n";

/** 精读简报的共用写法。order = 分批时先写什么后写什么：论文 / 学位论文先精读核心篇再按摘要写其余；
 *  综述模板第一轮只写综述卡与速读表（研究论文不写单篇笔记），不能沿用「核心 / 非核心」的说法（2026-11-05） */
function litNotesWrite(order: string): string {
  return (
    "写法按 {skill:lit-notes} 技能，叙述用中文、术语留英文，不粘贴英文原文。" +
    `${order}；没读完的只在 notes/index.json 记 pending，不建占位文件，也不分批停下来等人。` +
    "已有笔记在原文件上续写，人写的内容和「标注」「译段」「我的想法」原样留着；notes/excerpts.md 的选段并进对应笔记。" +
    "references.bib 用文献脚本 lit_records.py bib 从 included.json 生成，已有条目只补空字段。人排除的（excluded）不写。" +
    "缺全文的先试开放获取：" + OA_VERSION_CLAUSE + "\n" +
    EXTRACTION_CLAUSE
  );
}

const LIT_NOTES_WRITE = litNotesWrite("先精读有 PDF 的，再按摘要写其余");
const REVIEW_LIT_NOTES_WRITE = litNotesWrite("先写综述卡，再写速读表");

const LIT_NOTES_INDEX_RECORDS =
  "machine:records:notes/index.json::id,bibKey,fulltextStatus,reviewStatus";

/** 复现入口的机器合同（research-report.ts 与 research_quality.rs 按这个声明识别），实验与 EDA 两处共用 */
const REPRODUCE_CONTRACT =
  "支持 --input/--output，前 40 行声明 # MESA_REPRODUCE: {\"interpreter\":\"python\",\"outputPlacement\":\"independent\",\"resultFile\":\"verification.json\"}；只读冻结的输入，和参考值比较后写 verification.json（ok 布尔值、checks 逐项 expected/actual/tolerance/passed、inputVersion），没验证过不得写 ok=true，失败非零退出。TASK.md 每步都换，不列进要核对哈希的输入；批准依据抄进 manifest。";

const RESOURCE_SUBSTITUTE =
  "拿不到的数据或设备，写明替代品、以及研究对象和结论范围会怎么变，人批准了才换；没批准就标阻塞。";

const EXPERIMENT_MATRIX =
  "experiments/matrix.json 每个组合一条：稳定唯一的字符串 id、configuration、status；经人批准取消的也留着。";

/** 两套实证模板的执行步：结果怎么记、失败怎么办 */
const EXPERIMENT_RESULTS =
  "原始结果和日志写产物目录，不进 git。results/summary.md 每项一行：配置、主指标数值、产物的项目根相对路径；results/matrix.json 每个计划 id 一条 id、configuration、status，新增先改计划。\n" +
  "失败的不删日志，标「失败」和原因，按 design.md 的备选方案重跑一次，还不行就记下继续。照停止规则停，看到结果以后不改主指标。\n";

const RESULT_FIGURES =
  "关键对比出图进 figures/，按 {skill:figure-forge}：脚本能重跑，主交付 SVG 或 PNG（进 git），投稿用的 PDF 副本放 output/figures/，图题写明指标和实验条件。";

const BAD_RESULTS =
  "失败和离群的单独写一节，不删不美化；程序报错、重跑、修脚本只留在日志，改变了数据、样本或方法的才写进来。结果不如预期时，把实际情况、补实验的成本和停止规则写进 .ccode/help-wanted.md 问用户，不事后改主指标。";

/** 实证稿与学位论文初稿：篇幅跟着证据走 */
const LENGTH_BY_EVIDENCE =
  "篇幅跟着证据走：哪节薄就回 analysis/、notes/ 或原文找能定位的证据，找不到就写短并标 [待核实] 或 [待补实验]。论断直接说，必要的局限写一次，不堆防御性套话。引用只用 references.bib 里已有的 [@键]，严禁编造文献。";

const DRAFT_RENDER =
  "按 {skill:quarto-render} 渲 Word 和 PDF，引用固定用编号制（`csl: citation.csl`，随包 ieee.csl），格式到定稿再问。" + DRAFT_TYPEFACE;

/** 定稿与格式适配的渲染：字体与 Word 模板沿用初稿，两份带引用域的 Word 同一次出 */
const FINAL_RENDER =
  "按 {skill:quarto-render} 渲 PDF 和 Word，字体和 Word 模板沿用 manuscript/typeface.md 与 manuscript/reference.docx，不重问；另交两份带引用域的 Word：output/endnote.docx 与 output/zotero.docx，有对不上的 [@键] 就先修再交。";

const AI_USE_DRAFT =
  "AI 使用声明按 .ccode/ai-usage.md（Mesa 按实际运行统计，那里没有的不添）起草成可直接并入稿件的一段，不抄统计明细，模型名说不准就写「模型名待作者填写」，标「待作者核对」。";

const NOTES_PDFS =
  "先跑 lit_records.py pdfs 认出项目根 papers/ 里已有的 PDF（不改名、不移动，补充材料不算全文）。纳入与否以 papers/included.json 为准；papers/ 下的清单这一步只读。";

const NOTES_FIX_META =
  "有 PDF 的对照首页，把 references.bib 里缺的摘要、错的化学式上下标改对。";

/** 接自上一套流程、或题目还没定时，检索步多说的几句（科研论文、毕业论文） */
const LIT_REUSE_UPSTREAM =
  "已有 notes/ 或 papers/included.md（接自上一套流程）时，先看检索日期、问题和标准还合不合用：合用就接着用，只补缺的；不合用的更新，人写的内容留着，已有的 references.bib 不覆盖、只补空字段。课题主题没填时，先把候选主题写进 screening.md 等人定。一篇都没有也照实交空清单和说明，不造条目。\n";

const QUESTION_GATE =
  "怎么挑研究问题：逐个比较候选——回答了会改变什么认识，最接近的证据和反例是什么，靠什么区分不同解释，要用到哪些数据和资源、总共要花多少，最小能回答到哪一步，什么情况下缩题或停下。不按热点和空白数量选题；负结果、证据不足都是正当的结论。拿不准的请人去问导师或懂方法的人。\n";

const DESIGN_GATE =
  "设计定版前要写清：版本和日期、已看过哪些数据或结果；分析单元、主比较、多大的差异才有意义、样本量依据、缺失和剔除、风险与备选方案；预设的和探索的分开。做预测的，所有拟合型预处理仅在训练折学习，按个体、时间或机构划分，不用测试结果选模型；做因果的，写识别假设和替代解释。\n" +
  "交给人批准的摘要写：几个方案、推荐哪个和依据、总成本、必要伦理或许可（不需要也写理由）。批准以后要换数据、指标、清洗、样本、矩阵或停止规则，先记下已经看到的结果和影响，人批准了才改。{skill:stats-check} 查出的关键问题没关掉，不正式跑。\n";

const EXECUTION_GATE =
  "最小试验：核对样本单位、数据流、基线和数据泄漏，指标用已知答案或独立实现对一遍，不能只测速度。命令、预期和实测、容差、修了什么写进 results/implementation-check.md。没通过不扩规模；要裁剪就回设计步改计划，不按易完成/结果好坏挑组合。\n" +
  "results/run-manifest.json 每个计划 id 一条：dataHash、codeVersion、environment（锁定的依赖和硬件）、command（含配置和随机种子）、status、outputs（路径和哈希，或失败日志），以及运行时间和重试；没跑的记 not-run 和批准依据，不编命令和结果。每次运行的输出放独立目录，不覆盖旧运行；不进 git 的材料记版本、备份在哪、怎么恢复。\n" +
  "复现入口 experiments/reproduce.py：" + REPRODUCE_CONTRACT + "它从冻结的输出重建主要结果，并核对 manifest 里的哈希；昂贵或要授权的实验不自动重跑，写明重跑要什么条件。先实际跑一遍，命令记进 implementation-check.md。\n";

const EVIDENCE_GATE =
  "结论要经得起查：计划、运行、结果三者对得上，主表主图从冻结的输出重建；关键指标至少用手算样例或独立实现复算一次，命令、版本、预期和实测、容差、未覆盖范围写进统计报告——同一个脚本重跑只说明算得一致。按设计做合理的替代分析，查异常处理对结论的影响。在同一份数据里发现的关系，补一个 p 值也还是探索。\n" +
  "结论报告里维护「主要论断—证据」表：论断 → 原始输出或原文位置 → 支持到什么范围 → 反证或未决。不显著不等于无效；只有摘要的不支撑摘要以外的细节。需要独立复核时由人指定，复核的人先不看第一份答案；有分歧凭证据由人裁决，不多数投票。\n";

const RELEASE_GATE =
  "投稿就绪由人确认：最终版本、共同作者同意、利益冲突与资助、AI 使用说明、数据代码可用性、期刊政策。关键论断没核实的，补证据、缩小说法或撤回，不能只标记了事。你不代签、不代投。\n";

function mcpLitSearchTask(): HumanTaskDto {
  return {
    title: "配置学术检索 MCP",
    guidance:
      "Consensus 在 MCP 页填 API 密钥即可，不必自己设环境变量。本机已配置时可跳过。Undermind 要先在终端登录，授权后新开检索会话；点「开始」会直接检索。不配也能用 OpenAlex。标准档不把 Semantic Scholar 当发现库。",
    target: "",
    timing: "before",
    optional: true,
    completion: "manual",
  };
}

function pendingConfirmTask(): HumanTaskDto {
  return {
    title: "核对待确认篇目",
    guidance:
      "展开后上面是待确认，下面是已纳入。待确认点纳入或排除；已纳入不想要就点移出。移出只改这一步的清单、纳入行和待获取，笔记与引文留着。没有待确认可跳过。",
    target: "",
    timing: "after",
    optional: true,
    completion: "manual",
  };
}

/** 精读步的抽查（2026-10-17 用户拍板）：精读是 role=both，但原先除了评审没有一处要人出场；
 *  AI 批量写几十上百篇，保存进项目前人挑几篇对照原文看一眼，是成本最低的质量闸。
 *  可选、不设落点：不挡评审，也不触发下一步开工的收尾软门。
 *  标题含「抽查」是 StepFlow 就地给出三篇候选的识别口径（isSpotCheckTaskTitle）。 */
export const SPOT_CHECK_TASK_TITLE = "抽查 3 篇笔记";

function notesSpotCheckTask(): HumanTaskDto {
  return {
    title: SPOT_CHECK_TASK_TITLE,
    guidance:
      "保存进项目前，打开下面挑出的 3 篇（全文精读和仅摘要各至少 1 篇）对照原文：一句话总结与主要结果对得上 PDF，可引用点的图号在原文里找得到，仅摘要的没有写成读过全文。有问题回终端让 AI 改这几篇并复查同类，不用自己重写。",
    target: "",
    timing: "after",
    optional: true,
    completion: "manual",
  };
}

function paywallPdfTask(timing: "after" | "during" = "after"): HumanTaskDto {
  return {
    title: "下载付费墙文献全文",
    // 首句动作导向（2026-09-15 用户实测原首句「拿到全文后…」让人不知从哪下手）：
    // 第一步是看清单，入口就挂在本行（StepFlow 的「待获取」折叠就地展开）
    guidance:
      "只补已纳入、缺 PDF 的篇目，落到项目根 papers/。在待获取清单里逐篇点「官网」，用学校账号下，存进「下载」文件夹会收进来。待确认先拍板，不要先下。可以跳过，但没全文的篇目精读时只能按摘要记，初稿里相关论述会标待核实——补得越全，成稿越扎实。",
    target: "papers/*.pdf",
    timing,
    optional: true,
  };
}

function litSearchHumanTasks(): HumanTaskDto[] {
  return [mcpLitSearchTask(), pendingConfirmTask(), paywallPdfTask("after")];
}

/** 精读步交给下一步的 notes/handoff.md（综述先有；2026-11-02 推到论文、学位论文的精读步，大纲 / 初稿开工先读「写作约束」）。
 *  只留现行约束、不记经过（2026-11-10 用户拍板：后面每轮都按这条改到现在成立的样子） */
const NOTES_HANDOFF =
  "写 notes/handoff.md「## 写作约束」：仅摘要或题录的键、机制上互相矛盾的几组、拼图时要再核的图，每条一行，没有写无。只留现在还成立的。\n";

/** 全量精读、不等核心篇名单（综述 2026-09-24 拍板；2026-11-02 推到论文、学位论文） */
const NOTES_READ_ALL =
  "有全文 PDF 的全部精读，不等人定核心篇名单；没有 PDF 的按摘要写短记并标「仅摘要·待全文」；摘要也没有的只在 index 记 pending，不编正文。\n";

/** 精读步的机器检查（综述同款）：笔记至少一篇、引文库在、交棒文件有写作约束 */
const NOTES_MACHINE_CHECKS = [
  "machine:count:notes/*.md>=1::except=handoff.md,glossary.md,excerpts.md,inbox.md",
  "machine:file:references.bib",
  "machine:contains:notes/handoff.md::写作约束",
];

/** 结果分析步交机器可读的主表数与图登记（2026-11-02）：后面写正文的步骤靠它做数字追溯（num_check）；
 *  图要在原始数据还读得到的这一步重跑核验（fig_check），后面的工作区没有被忽略的原始数据 */
const RESULTS_JSON_CLAUSE =
  "主表与结论用到的数字另写 analysis/results.json（指标名 → 数值，从冻结输出取，不手抄），供写正文时按 {skill:research-writing}「数字追溯」核对；数据图在 figures/manifest.json 登记生成脚本，出完按 {skill:figure-forge}「图登记与重建核验」跑 fig_check。\n";

/** 题录、开放获取、清单与两份 RIS 用技能自带的固定脚本（2026-10-22 实证：Agent 自己写一套脚本修格式，整条链重跑 26 次）。
 *  字段口径、两份 RIS 的标签分工写在 lit-search 技能与脚本里，这里只说用哪一套、改哪里、什么算做完 */
const LIT_RECORDS_SCRIPT =
  "题录、开放获取和清单都用文献脚本 lit_records.py：判定写进 papers/included.json 后依次 enrich → fetch → write → check，不另写脚本，也不手写 included.md、to-fetch.md 和两份 RIS。登记库里没有的字段留「待补」。check 不过不算完成。";

/** 检索步：付费墙全文由人下（2026-11-09 代下队列整个撤掉）——AI 不自己去出版商网站或学校通道 */
const PAYWALL_HANDOFF =
  "付费墙的文献由人下载，你不去出版商网站或学校通道。";

/** 检索步：pending 必须先经人确认，才能进 to-fetch / 下载全文。 */
const LIT_PENDING_BEFORE_FETCH =
  "只给已纳入的文献找全文，放进项目根 papers/；待确认的留在清单里由人逐篇点，不下全文、不进 to-fetch.md、也不写成人工请求。" +
  OA_VERSION_CLAUSE;

/** 标准档发现阶段不做重复劳动（2026-10-09）；看多少跟着计划纳入数走，不写死条数（2026-12-25 百篇压测：前 200 条撑不起上百篇的综述）。
 *  字段补全与两套 RIS 按 LIT_RECORDS_SCRIPT。 */
const LIT_SEARCH_NO_WASTE =
  "发现用 OpenAlex：文献脚本 search 取、screen 分批判，一条主检索式（2–4 个概念块，块内 OR、块间 AND），计划纳入超 80 篇时按核心问题分支各补一条；配了 Consensus / Undermind 就各跑一轮。标准档看到计划纳入数的 4–5 倍、至少 200 条，最近一批几乎没有新纳入才停，待确认控制在 40 篇左右；严格检索档才全部取回并做引文扩展。某个库失败就记进缺口。收尾拿最相关的 2–3 篇综述查一次漏：它们共同引用、清单里没有的补判。";

/** 积累进料口（2026-10-13 双台账拍板）：接在人工导入题录句后。工作区快照由开工时
 *  freeze_reading_list_intake 从项目根 papers/reading-list.md 冻结；积累账不回写不改删，
 *  正典仍是本工作区 papers/included.md / included.json，纳入走人审。 */
const LIT_INTAKE_CLAUSE =
  "人挑过的文献先进清单：papers/imports/ 的题录（项目根和本工作区都看）、.ccode/handoff-lit-intake.md 的积累、清单里已有的，去重后全部写进 included.json，不按年份等标准剔除；不合适的标 pending、理由写「建议排除：…」。";

/** 三套模板的检索步同一份简报：opening 说为谁找，scope 说边界里要写清什么 */
function litSearchBrief(opening: string, scope: string): string {
  return (
    opening + "按 {skill:lit-search} 技能做。主要报告是 papers/screening.md。\n" +
    `1. 先定题：screening.md 写「## 核心问题与边界」（${scope}）和纳入标准（年份、语言、来源级别、相关性）。「已定方向」写清的直接用；没写清的先在 OpenAlex 看命中数，再带着选项写进 .ccode/help-wanted.md 一次问用户：核心问题、标准、纳入规模；人答了再正式筛选。\n` +
    "2. " + LIT_INTAKE_CLAUSE + "\n" +
    "3. " + LIT_SEARCH_NO_WASTE + "\n" +
    "4. 判一批写一批，papers/included.json 每篇有 id、title、doi、decision（included / pending）、kind（review / research / other）、reason。近十年同主题的综述尽量收，下一步靠它们找可写点。pending 只留标准没说清的给人，缺信息的按技能定。\n" +
    "5. " + LIT_RECORDS_SCRIPT + LIT_PENDING_BEFORE_FETCH + PAYWALL_HANDOFF + "\n" +
    "完成标准：check 通过；别人照 screening.md 里的检索式、检索日期、命中数和没覆盖到的库，能重做一遍并得到同样的判定；验收摘要写明纳入几篇、其中几篇没有全文要人下载。\n"
  );
}

/** 英文综述（review）：文献检索 → 精读笔记 → 大纲 → 初稿 → 润色定稿。 */
const REVIEW_STEPS: ProjectStepDto[] = [
  {
    name: "文献检索与筛选",
    role: "both",
    workspaceName: "lit-search",
    // 2026-11-05 用户走 HER 综述逐条过：核心问题前移到本步（第 0 条）、标准四项给默认建议、问标准时一并问纳入规模
    // （精读步全量精读，篇数直接决定时间和花费）、收尾点明缺全文的后果；去掉科研论文的 G1 选题关卡与系统综述套话；
    // 只在任务书里真有那几段时才去读「项目资源」「提货单」
    brief:
      litSearchBrief("找出这篇综述该读的文献，", "要回答的问题、读者带走的判断、收什么不收什么") + QUALITY_STATUS,
    optionalInputs: ["notes/", "references.bib"],
    expectedArtifacts: [...LIT_SEARCH_ARTIFACTS],
    acceptanceCriteria: [
      "machine:file:papers/screening.md",
      "machine:file:papers/included.md",
      "machine:file:papers/to-fetch.md",
      "machine:optional-empty:papers/to-fetch.ris",
      "machine:optional-empty:papers/endnote-import.ris",
      "machine:contains:papers/screening.md::检索日期",
      "machine:records-allow-empty:papers/included.json::id,title,decision,reason",
    ],
    skills: ["lit-search"],
    requiredSkills: ["lit-search"],
    asksLitSource: true,
    run: [],
    humanTasks: litSearchHumanTasks(),
    decisions: [],
  },
  {
    name: "文献精读与笔记",
    role: "both",
    workspaceName: "lit-notes",
    fanOut: REVIEW_NOTES_FANOUT,
    brief:
      "把纳入的文献读成写综述能用的材料。\n" +
      REVIEW_LIT_NOTES_WRITE +
      "1. " + NOTES_PDFS + "\n" +
      "2. 综述（kind=review）逐篇精读，写成综述卡；研究论文全部速读，每篇在 notes/skim.md 占一行：问题、方法、结论、新在哪、代表图/表、有无全文。只有摘要的标「仅摘要·待全文」；连摘要都没有的只在 index 记 pending。一篇都没标 kind 时，有全文的全部精读。\n" +
      "3. notes/angles.md 找可写的角度：跑 lit_records.py angles-facts，输出贴进「## 时效对照（脚本算）」；再一条一个写候选角度——已有综述说到哪、之后的新工作说了什么、和已有综述的重合度、还缺什么文献。只摆证据，不替人选。\n" +
      "4. " + NOTES_HANDOFF +
      "5. " + NOTES_FIX_META + "\n" +
      "完成标准：notes/index.json 与 included.json 的 id 一一对应；有全文或摘要的综述都有综述卡，研究论文都在速读表里；验收摘要写明几篇只读到摘要。\n" +
      QUALITY_STATUS,
    inputs: ["papers/included.md", "papers/included.json", "papers/to-fetch.md"],
    optionalInputs: ["papers/*.pdf"],
    expectedArtifacts: ["notes/*.md", "notes/index.json", "references.bib", "notes/handoff.md", "notes/angles.md", "notes/skim.md"],
    acceptanceCriteria: [
      // handoff.md 是必交产物、glossary/excerpts 是人写的，都不算「写了笔记」；skim.md 算——
      // 一篇综述都没有时只有速读表。速读表「新在哪」、可写点「时效对照」只在标了 kind 时才有（没标走旧口径全量精读），
      // 不做机器检查，写在简报完成标准里由人看（2026-11-05 排查：旧口径与零综述两条正路都会被机器检查判不过）
      "machine:count:notes/*.md>=1::except=handoff.md,glossary.md,excerpts.md,inbox.md,angles.md,extraction.md",
      "machine:file:references.bib",
      "machine:contains:notes/handoff.md::写作约束",
      LIT_NOTES_INDEX_RECORDS,
      "machine:same-ids:papers/included.json::notes/index.json",
    ],
    skills: ["lit-notes"],
    run: [],
    humanTasks: [notesSpotCheckTask()],
    // 「继续精读笔记」不再是人工事项（2026-09-19 撤主干收尾）。保存进项目后，
    // 可选区给出入口（2026-09-20），进沉浸阅读；改完开大纲走未存进历史软门。
    // 「同步到文献库」2026-11-10 挪到初稿步（LIBRARY_SYNC_AT_DRAFT）。
    // 「精读力度怎么分」卡片已移除（v3.97，用户拍板）：力度要看到清单规模和全文到位率才定得了，
    // 开工前点卡片等于让人盲猜——与 v3.89 移除「纳入标准定多严」同一道理。
    // 改为 Agent 粗读清单后带着数字经 help-wanted.md 按需问（见上方简报第 2 条）。
    decisions: [],
  },
  {
    name: "综述大纲",
    role: "you",
    workspaceName: "outline",
    brief:
      "和人一起定出这篇综述的框架，按 {skill:review-framework} 技能做。先读 notes/handoff.md「写作约束」、notes/angles.md、综述卡和 notes/skim.md。\n" +
      "1. outline.md 顶部建「## 定框架记录」，一次只问一个（写进 .ccode/help-wanted.md 问用户），答了再问下一个；「已定方向」「上游已定方向」里定过的直接填上、不重问：① 核心问题 ② 选哪几个角度 ③ 读者带走的一句话 ④ 以哪篇综述的结构为骨架 ⑤ 章节草图 ⑥ 读完仍薄的节补不补文献。\n" +
      "2. 草图定下后，各节先挂「- 拟引用（可写）：[@键]」「- 拟引用（线索）：[@键]」（精读过全文的才算可写）。要写进正文、papers/ 里有全文、却只速读过的，当场按 lit-notes 技能精读，写完整笔记并更新 notes/index.json，不用问。再写「## 覆盖检查」表：每节几篇可写、几篇线索、够不够回答这一节的问题；读完仍薄的写「补检：方向」。人选了补，就请人在流程线点「补文献…」，停在这里等材料回来。\n" +
      "3. 展开到能直接动笔：每节写要回答的问题、要点、用图计划和表计划。按论点组织，不按材料清单罗列；结论互相矛盾的，把条件差异摆在一起。仅摘要的只能支撑摘要写明的内容，核心文献拿不到全文就收窄结论。\n" +
      "4. 附证据综合表和「## 框架推演」；另交 manuscript/sections.json（[{\"id\":\"S1\",\"title\":\"…\"}]，正文一级大章，不含引言与结论）和 manuscript/style-sheet.md 初版。只引 references.bib 里有的键。\n" +
      "完成标准：六问都有人的选择；没有未处理的薄节（人决定不补的写明理由）；每节的论点都能指到具体文献，每张图表都写明数据或原图来源。\n" +
      QUALITY_STATUS,
    expectedArtifacts: ["outline.md", "manuscript/sections.json", "manuscript/style-sheet.md"],
    acceptanceCriteria: [
      "machine:contains:outline.md::定框架记录",
      "machine:contains:outline.md::覆盖检查",
      "machine:records:manuscript/sections.json::id,title",
    ],
    inputs: ["notes/", "notes/handoff.md", "papers/included.md", "papers/included.json", "references.bib"],
    optionalInputs: ["notes/angles.md", "notes/extraction.md"],
    skills: ["review-framework"],
    run: [],
    humanTasks: [],
    // 讨论种子已移除（用户拍板，与 v3.89 检索步移除决策项同一道理）：范式锚点/卖点
    // 要看到候选范式卡片才定得了，开工前点卡片等于盲猜。2026-11-05 综述回路三期：
    // 「先报候选再融合」单问改为简报第 2 条一问一答六问（经 help-wanted 一次一问），第 3 条覆盖检查薄节退回补料。
  },
  {
    name: "综述初稿",
    role: "both",
    workspaceName: "draft",
    fanOut: REVIEW_DRAFT_FANOUT,
    brief:
      "按 outline.md 写出英文综述初稿 manuscript/draft.md，写法按 {skill:review-writing} 技能。先读 notes/handoff.md「写作约束」。\n" +
      `写到什么程度：${DRAFT_EVIDENCE_DEFAULT}，人审初稿时再拍板，开工前不问。\n` +
      "1. 还没校准过的，先写证据最足的一节当样章，请人在「稿件 → 试写校准与统稿」确认口径，再写其余各节。一级章标题保留大纲锚点（如 {#sec-s1}）。\n" +
      "2. " + DRAFT_ORDER + "笔记超过 30 篇的，每节动笔前用文献脚本 section-pack 取这一节的材料，不一次读完全部笔记。" + SECTION_STATUS +
      "3. 每段先给判断，再用证据撑：比较各家的条件，解释为什么不一致，说清楚能信到哪一步。没有更多证据就写短，不凑字数。引用只用 references.bib 里已有的 [@键]；只有摘要的写成「摘要报告了」或标 [待核实]；全文摘要只放撑得住的主张。严格检索档在 Methods 写检索策略，并写明这是叙述性综述。\n" +
      "4. 图表在写正文前做好，照大纲的用图计划：「拼」按 {skill:review-figures} 从论文 PDF 裁子图并生成 figures/sources.md；「自绘」按 {skill:schematic-forge}（三维结构用 {skill:blender-research}），正式投稿不放生图模型的像素；「重绘」按 {skill:figure-forge} 从 notes/extraction.md 出图。表格每格都有出处，查不到写「—」。做不成的，正文改成「见 [@键] Fig.n」，在 figures/README.md 写原因；README 里每张图嵌预览。不留「待绘制」。\n" +
      "5. " + DRAFT_RENDER + "\n" +
      LIBRARY_SYNC_AT_DRAFT +
      "完成标准：大纲每节都写到；每个判断都能回到笔记或原文；用图计划条条有着落；ms_check.py 与 check_pdf_text.py 通过，PDF 首页打开看过、能读。\n" +
      QUALITY_STATUS,
    inputs: ["outline.md", "notes/", "notes/handoff.md", "references.bib"],
    optionalInputs: ["papers/*.pdf", "manuscript/style-sheet.md", "manuscript/sections.json", "notes/extraction.md"],
    skills: ["review-writing", "review-figures", "schematic-forge", "blender-research", "figure-forge", "quarto-render"],
    // 「自绘」总结图（含零 AI 像素 3D blender-research）与「重绘」跨文献数据图用；可选技能，没装照常开工（同 pipeline.md「示意图技能挂上不设为必需」）
    requiredSkills: ["review-writing", "review-figures", "quarto-render"],
    expectedArtifacts: ["manuscript/draft.md", "manuscript/section-status.md", "manuscript/style-sheet.md", "manuscript/typeface.md", "manuscript/reference.docx", "figures/README.md", "figures/sources.md", "output/draft.pdf", "output/draft.docx"],
    acceptanceCriteria: [
      "machine:contains:manuscript/section-status.md::要回答",
      "machine:contains:manuscript/section-status.md::允许集",
      "machine:file:figures/README.md",
      "machine:not-contains:manuscript/draft.md::待绘制",
    ],
    run: [
      { name: "export-docx", command: "quarto render manuscript/draft.md --to docx --output-dir ../output", default: true },
      { name: "render-draft", command: "quarto render manuscript/draft.md --to pdf --output-dir ../output", default: true },
    ],
    humanTasks: [],
  },
  {
    name: "润色与定稿",
    role: "you",
    workspaceName: "polish",
    brief:
      "把初稿审成能投的定稿。上一步评审退回的问题先修。\n" +
      REVIEW_FIRST +
      "1. 第一轮：按 {skill:review-writing}「润色与定稿」先当编辑和审稿人通读，再逐条过清单，审查报告写 manuscript/review-report.md；引用核对按 {skill:bib-check} 写 manuscript/citation-check.md。只有摘要支撑的句子在报告里提议移出或降级，由人定。\n" +
      "2. 第二轮：写出 manuscript/review-final.md 和 manuscript/changelog.md。语言只改表达（语法、衔接、套话、重复立论）；发现事实错误标 [待核实]，不自行改写；疑似编造的引用不删论断，标 [待核实]。摘要里不留 [待核实]。改完再按 {skill:bib-check} 复核一遍。\n" +
      "3. " + verificationListClause("review-final.md") + "\n" +
      "4. " + FINAL_RENDER + STYLE_AT_FINAL + "\n" +
      "5. 投稿前的材料：按 {skill:review-figures} 写 submission/figure-permissions.md（每块拼图来自哪家、要不要申请许可；没有拼图写无需申请）；submission/declarations.md 固定五节 `## Authors`、`## Funding`、`## Conflicts of interest`、`## Author contributions (CRediT)`、`## AI use declaration`，前四节写「待填」，作者、基金、贡献都不代填。" + AI_USE_DRAFT + "目标期刊要图形摘要时按 schematic-forge 技能出一张。\n" +
      "人把声明填好、原图放进 papers/figure-originals/ 后回来说一声，你并进稿件重渲。\n" +
      "完成标准：引用键全部可解析；存疑的句子都列进裁决清单、裁决栏留空；PDF 和三份 Word 能打开；人裁决完之前不叫定稿。\n" +
      RELEASE_GATE + QUALITY_STATUS,
    expectedArtifacts: [
      "manuscript/review-report.md",
      "manuscript/review-final.md",
      "manuscript/changelog.md",
      "manuscript/citation-check.md",
      "manuscript/verification-decisions.md",
      "manuscript/evidence.json",
      "submission/figure-permissions.md",
      "submission/declarations.md",
      "output/review-final.pdf",
      "output/review-final.docx",
      "output/endnote.docx",
      "output/zotero.docx",
      "papers/endnote-cite-report.md",
      "papers/zotero-cite-report.md",
    ],
    acceptanceCriteria: ["machine:contains:manuscript/review-report.md::严重问题"],
    inputs: ["manuscript/draft.md", "manuscript/section-status.md", "manuscript/typeface.md", "manuscript/reference.docx", "outline.md", "notes/", "references.bib"],
    skills: ["review-writing", "bib-check", "quarto-render", "endnote-bridge", "zotero-sync", "review-figures"],
    run: [
      { name: "export-docx", command: "quarto render manuscript/review-final.md --to docx --output-dir ../output", default: true },
      { name: "render-final", command: "quarto render manuscript/review-final.md --to pdf --output-dir ../output", default: true },
    ],
    // 顺序即做事顺序（2026-10-24）：先定内容（审查报告 → 待核实），再换样式，最后是投稿前的人工事项
    humanTasks: [
      reviewDecisionTask("manuscript/review-report.md"),
      verificationDecisionTask(),
      styleChoiceTask(),
      figurePermissionTask(),
      declarationsTask(),
    ],
  },
];

/** 科研论文（research-paper）：检索筛选 → 精读与研究空白 → 实验设计 → 实验执行 → 结果分析 → 初稿 → 投稿准备 */
const RESEARCH_PAPER_STEPS: ProjectStepDto[] = [
  {
    name: "文献检索与筛选",
    role: "both",
    workspaceName: "lit-survey-search",
    brief:
      litSearchBrief("找出回答这个实证问题该读的文献，", "这项研究要回答的问题、收什么不收什么") + LIT_REUSE_UPSTREAM + QUALITY_STATUS,
    optionalInputs: ["notes/", "references.bib", "papers/included.md"],
    expectedArtifacts: [...LIT_SEARCH_ARTIFACTS],
    acceptanceCriteria: [
      "machine:file:papers/screening.md",
      "machine:file:papers/included.md",
      "machine:file:papers/to-fetch.md",
      "machine:optional-empty:papers/to-fetch.ris",
      "machine:optional-empty:papers/endnote-import.ris",
      "machine:contains:papers/screening.md::检索日期",
      "machine:records-allow-empty:papers/included.json::id,title,decision,reason",
    ],
    skills: ["lit-search"],
    requiredSkills: ["lit-search"],
    asksLitSource: true,
    run: [],
    humanTasks: litSearchHumanTasks(),
    decisions: [],
  },
  {
    name: "精读与研究空白",
    role: "both",
    workspaceName: "lit-survey-gap",
    brief:
      "读完纳入的文献，找出值得做的研究问题。\n" +
      LIT_NOTES_WRITE +
      "1. " + NOTES_PDFS + "\n" +
      "2. " + NOTES_READ_ALL +
      "3. survey/literature.md 按主题归纳研究现状；survey/gap-analysis.md 列候选研究问题，每个写清现有工作差在哪、证据在哪篇哪一处。候选之间要有实质差别，没有合理备选就只留一个。只有摘要的文献，不支撑要看全文才能下的判断。\n" +
      "4. 「已定方向」没定研究问题的，把候选、证据和你的建议写进 .ccode/help-wanted.md 问用户选哪个；没回复只保留候选、做可逆的准备，不替人定。" + APPROVED_QUESTION +
      "5. " + NOTES_HANDOFF +
      "6. " + NOTES_FIX_META + "\n" +
      "完成标准：notes/index.json 与 included.json 的 id 一一对应（待确认的、连摘要都没有的可以没有笔记）；有全文的都精读了、有摘要的都写了短记，没写完不停下来等人；每个候选问题都能指到具体文献；研究问题由人定下，候选和取舍理由查得到。\n" +
      QUESTION_GATE + QUALITY_STATUS,
    inputs: ["papers/included.md", "papers/included.json", "papers/to-fetch.md"],
    optionalInputs: ["references.bib", "papers/*.pdf", "notes/"],
    expectedArtifacts: [
      "notes/*.md",
      "notes/index.json",
      "survey/literature.md",
      "survey/gap-analysis.md",
      "references.bib",
      "notes/handoff.md",
    ],
    acceptanceCriteria: [...NOTES_MACHINE_CHECKS, LIT_NOTES_INDEX_RECORDS, "machine:same-ids:papers/included.json::notes/index.json", "machine:contains:survey/gap-analysis.md::已批准问题与范围"],
    skills: ["lit-notes"],
    run: [],
    humanTasks: [
      notesSpotCheckTask(),
      {
        title: "确认研究问题",
        guidance: "看 survey/gap-analysis.md：回答了会改变什么认识、靠什么区分不同解释、最小能回答到哪、要花多少。定下问题和范围再去设计；拿不准就问导师。",
        target: "",
        timing: "after",
        completion: "manual",
      },
    ],
    decisions: [
    ],
  },
  {
    name: "实验设计",
    role: "both",
    workspaceName: "exp-design",
    decisionMode: "hard_pause",
    brief:
      "把人确认的研究问题变成能直接执行的 design.md。默认是计算实验；选了「实验室实验」按下面的工具合同写。问卷等其他形态，先请懂这类方法的人定好采集和验证规范，不要只把矩阵改个名，也不假装跑了没做的计算。研究问题照 survey/gap-analysis.md「## 已批准问题与范围」，不重问；写着未批准的，先问清再设计。\n" +
      "1. design.md 写清：假设（主指标事先定，有几个并列的主指标就写多重比较怎么处理）、方法与关键假设、数据来源（名称、规模、怎么拿到）、对比基线（按问题选必要且公平的，不凑数量）、指标（主指标和辅指标，带公式或出处）、实验矩阵（预先选定能回答问题的组合，不强求全组合）、停止规则（什么情况不再加实验）。每个决定都给依据，引用 notes/ 笔记或 bib 键。\n" +
      "2. " + RESOURCE_SUBSTITUTE + "\n" +
      "3. 估算每项和全部实验的开销；超出本机条件的组合标「待批准裁剪」，写明裁掉后对问题和对照公平性的影响。\n" +
      "4. 末尾附风险清单：最可能失败的环节和备选方案。需要伦理批件或数据许可的列进人工事项，不编造已获批。\n" +
      "5. 按 {skill:stats-check} 的实验设计口径自查，写 analysis/stats-check-design.md：主要比较、样本量依据、剔除标准、检验方法与多重比较校正。\n" +
      "6. " + EXPERIMENT_MATRIX + "\n" +
      APPROVED_DESIGN +
      "完成标准：照着矩阵能一项一项直接跑；没定的事处理掉或写明阻塞，不靠猜填满。\n" +
      DESIGN_GATE + QUALITY_STATUS,
    expectedArtifacts: ["design.md", "analysis/stats-check-design.md", "experiments/matrix.json"],
    acceptanceCriteria: [
      "machine:file:design.md",
      "machine:contains:design.md::已批准设计",
      "machine:file:analysis/stats-check-design.md",
      "machine:records:experiments/matrix.json::id,configuration,status",
    ],
    inputs: ["survey/gap-analysis.md", "notes/", "references.bib"],
    optionalInputs: ["analysis-report.md", "artifacts/"],
    skills: ["stats-check"],
    run: [],
    humanTasks: [
      {
        title: "审阅实验设计",
        guidance:
          "看 design.md：独立样本是什么、哪些数据已经看过、什么结果算不支持假设，停止规则、预算、权限和统计问题写清没有。下一步开工时会请你写批准的是哪一版。",
        target: "",
        timing: "after",
      },
    ],
    discussionSeeds: [
      "主指标测到什么：它是否回答研究问题，何种差异有实际意义，什么结果不支持假设？",
    ],
  },
  {
    name: "实验执行",
    workspaceName: "exp-run",
    decisionMode: "hard_pause",
    brief:
      "照 design.md 把实验矩阵跑完，每一项都有结果或失败记录。\n" +
      "1. 代码放 experiments/，能重复执行，参数集中在文件头或配置文件。\n" +
      "2. 先做最小试验（见下面），过了再试跑一组，估单次耗时和内存显存。整个矩阵超出批准的预算或本机内存时，把估算和建议写进 .ccode/help-wanted.md 问用户要不要上集群；没回复只保留试跑和估算，不跑没批准的部分。\n" +
      "3. 逐项跑。只有人批准取消的才跳过，并在结果里保留 id、理由和批准依据。\n" +
      EXPERIMENT_RESULTS +
      "完成标准：矩阵每项都有结果或失败记录；代码与 results/summary.md 已提交，原始结果都在产物目录。\n" +
      EXECUTION_GATE + QUALITY_STATUS,
    // experiments/ 是实现目录，不作为完成证明；summary.md 才是矩阵逐项结果的唯一入口。
    expectedArtifacts: ["results/summary.md", "results/matrix.json", "results/implementation-check.md", "results/run-manifest.json", "experiments/reproduce.py"],
    acceptanceCriteria: [
      "machine:file:results/summary.md",
      "machine:contains:results/summary.md::配置",
      "machine:records:results/matrix.json::id,configuration,status",
      "machine:records:results/run-manifest.json::id,dataHash,codeVersion,environment,command,status,outputs",
      "machine:same-ids:experiments/matrix.json::results/matrix.json",
      "machine:same-ids:experiments/matrix.json::results/run-manifest.json",
    ],
    inputs: ["experiments/matrix.json", "design.md"],
    optionalInputs: ["analysis-report.md", "artifacts/"],
    skills: [],
    run: [],
    humanTasks: [
      {
        title: "准备数据集与算力访问",
        guidance:
          "design.md 所列数据集/模型若需申请或登录（公开数据集协议、机构集群账号等），开工前完成授权",
        target: "",
        timing: "before",
      },
      {
        title: "确认伦理/数据许可适用性与批准依据",
        guidance:
          "涉及人/动物/敏感数据时，把批件或许可说明放到项目目录并在 design.md 记录编号；不需要时也说明不适用依据，需许可但未获得时不得运行",
        target: "",
        timing: "before",
        completion: "manual",
      },
    ],
    decisions: [{ q: "批准运行的设计版本、范围及必要授权依据（未获批不得填写为已批准）", options: [] }],
  },
  {
    name: "结果分析",
    role: "both",
    workspaceName: "exp-analysis",
    brief:
      "把实验结果变成可以引用的结论，好坏都照实写。原始结果按 results/summary.md 里的路径读。\n" +
      "1. analysis/results-table.md：方法 × 指标，逐项和基线比，带不确定性；数值最高不等于重要，也不等于显著。\n" +
      "2. " + RESULT_FIGURES + "\n" +
      "3. analysis/findings.md 逐条写：结果支持、不支持，还是判断不了假设；和基线差异的可能原因。每条对应表里的具体数字，没有数据支撑的解释标 [推测]。条数看证据，「证据不足」也是结论。\n" +
      "4. " + BAD_RESULTS + "\n" +
      "5. 显著性表述按 {skill:stats-check}：p 值给具体值，附效应量与置信区间；问题写进 analysis/stats-check-results.md。\n" +
      "6. " + RESULTS_JSON_CLAUSE +
      CLAIM_ENTRIES +
      "完成标准：每条结论都能回到表里的数字；figures/ 里每张图都能由脚本重建。\n" +
      EVIDENCE_GATE + QUALITY_STATUS,
    inputs: ["experiments/reproduce.py", "results/run-manifest.json", "results/matrix.json", "results/implementation-check.md", "design.md", "results/summary.md"],
    optionalInputs: ["artifacts/"],
    expectedArtifacts: [
      "analysis/results-table.md",
      "analysis/findings.md",
      "analysis/stats-check-results.md",
      "analysis/results.json",
      "figures/*",
      "figures/manifest.json",
    ],
    acceptanceCriteria: ["machine:contains:analysis/findings.md::结论条目", "machine:file:analysis/results.json"],
    skills: ["stats-check", "figure-forge"],
    run: [],
    humanTasks: [
      {
        title: "审阅结论条目再开大纲",
        guidance:
          "核对 findings 的结论条目：关键数字能否复算？哪条证据支持或反驳？探索是否冒充确证？把认可的条目状态改成已认可。不合意回分析。",
        target: "",
        timing: "after",
      },
    ],
    decisions: [],
  },
  {
    name: "论文大纲",
    role: "you",
    workspaceName: "paper-outline",
    brief:
      "和人一起定出论文骨架，只写 manuscript/outline.md，不写正文。先读 notes/handoff.md「写作约束」（有就读）。\n" +
      "1. 文首先写中心结论（一句话）、它回答的空白和最强的另一种解释，写法按 {skill:research-writing}「先想清楚这篇说什么」。再按 Introduction、Methods、Results、Discussion、Conclusion、Abstract 分节，结果按论证排，不按做实验的先后。每节写：要回答的问题、用哪几条已认可的结论（编号）、哪张表或图、拟引用键。\n" +
      "2. 还没有已认可的结论时，只列待审编号，并写明不能写成定论。不新造数据、文献或图表；缺证据的节标 [待核实] 或 [待补实验]。\n" +
      "3. Abstract 只列已有条目撑得住的主张。\n" +
      "完成标准：上面各节都有，每节都有问题、图表和引用键，以及结论编号或写明的缺口。\n" +
      QUALITY_STATUS,
    inputs: [
      "survey/gap-analysis.md",
      "design.md",
      "analysis/findings.md",
      "analysis/results-table.md",
      "references.bib",
    ],
    optionalInputs: ["figures/*", "notes/", "notes/handoff.md"],
    expectedArtifacts: ["manuscript/outline.md"],
    acceptanceCriteria: ["machine:contains:manuscript/outline.md::Introduction"],
    skills: ["research-writing"],
    run: [],
    humanTasks: [
      {
        title: "审阅论文大纲再开初稿",
        guidance:
          "先看文首那句中心结论是不是你想说的，再核对每节要回答的问题、已认可结论和图表是否对得上。不合意退回本步，不要开初稿。",
        target: "",
        timing: "after",
        completion: "manual",
      },
    ],
  },
  {
    name: "论文初稿",
    role: "both",
    workspaceName: "paper-draft",
    brief:
      "按 manuscript/outline.md 写出论文初稿 manuscript/draft.md（Introduction、Methods、Results、Discussion；项目没定语种就用英文），写法按 {skill:research-writing}。先读 notes/handoff.md「写作约束」（有就读）。\n" +
      `写到什么程度：${DRAFT_EVIDENCE_DEFAULT}，人审初稿时再拍板，开工前不问。\n` +
      "1. " + DRAFT_ORDER + SECTION_STATUS +
      "2. " + LENGTH_BY_EVIDENCE + "\n" +
      "3. 数字和结论与 analysis/results-table.md 一致，不新造结果。来自 analysis/results.json 的数字按 {skill:research-writing}「数字追溯」登记进 manuscript/numbers.json 并跑 num_check，拦下的先回结果查原因再改正文。\n" +
      "4. 图只用 figures/ 里已有的，不复制进 manuscript/；缺的写明缺哪项分析并标 [待补实验]，不写「待绘制」。\n" +
      "5. " + DRAFT_RENDER + "\n" +
      LIBRARY_SYNC_AT_DRAFT +
      "完成标准：大纲各节都写到；引用键全部可解析；数字与结论条目、results-table.md 一致；PDF 首页打开看过、能读。\n" +
      QUALITY_STATUS,
    inputs: [
      "manuscript/outline.md",
      "survey/",
      "notes/",
      "design.md",
      "analysis/results-table.md",
      "analysis/findings.md",
      "analysis/stats-check-results.md",
      "figures/*",
      "references.bib",
    ],
    optionalInputs: ["analysis/results.json", "notes/handoff.md"],
    expectedArtifacts: ["manuscript/draft.md", "manuscript/section-status.md", "manuscript/style-sheet.md", "manuscript/typeface.md", "manuscript/reference.docx", "manuscript/numbers.json", "output/draft.pdf", "output/draft.docx"],
    acceptanceCriteria: ["machine:contains:manuscript/section-status.md::要回答", "machine:contains:manuscript/section-status.md::允许集", "machine:not-contains:manuscript/draft.md::待绘制"],
    skills: ["research-writing", "quarto-render"],
    discussionSeeds: [
      "卖点怎么讲：贡献如何简洁陈述且不超过证据，Introduction 往哪个方向带？",
    ],
    humanTasks: [],
    // Quarto 可再生产物统一写入 output/，源稿仍留在 manuscript/；
    // RX4a 追加 export-docx：同一份 md 导出 draft.docx，与 render-draft 并存互不冲突
    run: [
      {
        name: "export-docx",
        command: "quarto render manuscript/draft.md --to docx --output-dir ../output",
        default: true,
      },
      {
        name: "render-draft",
        command: "quarto render manuscript/draft.md --to pdf --output-dir ../output",
        default: true,
      },
    ],
  },
  {
    name: "润色与投稿准备",
    role: "you",
    workspaceName: "research-paper-polish",
    brief:
      "把初稿审成能投的定稿。上一步评审退回的问题先修（乱码 PDF、缺图占位、内部编号、摘要里的 [待核实]、对不上的数字）。\n" +
      REVIEW_FIRST +
      "1. 第一轮：先按 {skill:research-writing}「定稿先当审稿人」通读，审查报告写 manuscript/review-report.md；引用核对按 {skill:bib-check} 写 manuscript/citation-check.md，统计按 {skill:stats-check} 写 analysis/stats-check.md。核对每个论断有引用、图表编号连续、数字与 results-table.md 和已认可的结论一致；没用到的 bib 条目只列出。\n" +
      "2. 第二轮：写出 manuscript/paper-final.md 和 manuscript/changelog.md。语言只改表达；发现事实错误标 [待核实]，不自行改写。改完按 {skill:bib-check} 复核一遍（含原文摘录 manuscript/evidence.json）；行号变了就把 manuscript/numbers.json 改指 paper-final.md 再跑 num_check。\n" +
      "3. " + verificationListClause("paper-final.md") + "\n" +
      "4. " + FINAL_RENDER + STYLE_AT_FINAL + "\n" +
      "5. submission/pre-submission-checklist.md 每项一节「## 小标题」，人在流程线上一节一框地填：目标期刊或会议（2–3 个候选和理由）、cover letter 要点、图表源文件清单、代码与数据可用性、作者与单位、利益声明、AI 使用声明。不知道的写「待填」，不编造。" + AI_USE_DRAFT + "\n" +
      ENDNOTE_SYNC +
      "完成标准：引用键全部可解析；检查报告里的问题逐条有处置；[待补实验] 要么补上证据，要么经人确认撤回或缩小对应的主张，不能只删标记；还有阻塞项时只交草稿，清单写明不可投稿。\n" +
      RELEASE_GATE + QUALITY_STATUS,
    expectedArtifacts: [
      "manuscript/review-report.md",
      "manuscript/paper-final.md",
      "manuscript/citation-check.md",
      "output/paper-final.pdf",
      "output/paper-final.docx",
      "output/endnote.docx",
      "output/zotero.docx",
      "papers/endnote-cite-report.md",
      "papers/zotero-cite-report.md",
      "analysis/stats-check.md",
      "submission/pre-submission-checklist.md",
      "manuscript/changelog.md",
      "manuscript/verification-decisions.md",
      "manuscript/evidence.json",
      "manuscript/numbers.json",
    ],
    acceptanceCriteria: ["machine:contains:manuscript/review-report.md::严重问题"],
    inputs: ["manuscript/draft.md", "manuscript/section-status.md", "manuscript/typeface.md", "manuscript/reference.docx", "manuscript/outline.md", "design.md", "analysis/results-table.md", "analysis/findings.md", "analysis/stats-check-results.md", "results/run-manifest.json", "notes/", "references.bib"],
    optionalInputs: ["analysis/results.json"],
    skills: ["bib-check", "stats-check", "research-writing", "quarto-render", "endnote-bridge", "zotero-sync"],
    humanTasks: [
      reviewDecisionTask("manuscript/review-report.md"),
      verificationDecisionTask(),
      styleChoiceTask(),
      endnoteSyncTask(),
      {
        title: "核对证据、作者信息与投稿目标",
        guidance:
          "点「打开填写」，清单一节一个框：作者与单位、利益声明、AI 使用声明里的「待填」逐项补上（AI 起了草稿的核对后改定），目标期刊候选 2-3 个已附理由，可改选。填好点「填好了，交给 AI」，AI 把这些落到投稿稿件里再重渲。",
        target: "submission/pre-submission-checklist.md",
        timing: "after",
        completion: "manual",
      },
    ],
    decisions: [
      
    ],
    // P4 quarto 渲染：定稿 paper-final.md → paper-final.pdf；RX4a 追加 export-docx → paper-final.docx
    run: [
      {
        name: "export-docx",
        command: "quarto render manuscript/paper-final.md --to docx --output-dir ../output",
        default: true,
      },
      {
        name: "render-final",
        command: "quarto render manuscript/paper-final.md --to pdf --output-dir ../output",
        default: true,
      },
    ],
  },
];

/** 数据处理（data-processing）：登记检查 → 清洗整理 → 探索性分析 → 分析报告 */
const DATA_PROCESSING_STEPS: ProjectStepDto[] = [
  {
    name: "数据登记与检查",
    role: "both",
    workspaceName: "data-inspect",
    brief:
      "摸清手上的数据：有哪些、每个字段是什么、哪里有毛病。原始数据全程只读，一个字节都不改。\n" +
      "1. 找数据：先看「项目资源」和 data/，没有就扫项目目录里的 CSV、parquet、JSON、Excel，写明扫描依据。一份都没有，就写进 .ccode/help-wanted.md 请人放进 data/raw/ 或登记路径，然后停下，不拿示例数据代替。\n" +
      "2. 先只看字段名、数据字典和计数，把疑似个人信息的字段列成清单：只写字段名和判断依据，不抄内容。项目设定写了已脱敏或公开数据的照常往下做；其余的写进 .ccode/help-wanted.md 问用户怎么处理（先脱敏 / 整列排除 / 没有敏感内容，照常看），答之前不看这些列的取值，不向模型或外部服务发送敏感行。\n" +
      "3. data-dictionary.md 逐数据集写来源、获取时间、行数与大小、格式与编码；逐字段写类型、含义、取值范围、缺失比例。含义不明的标「待确认」，不猜。\n" +
      "4. 质量问题单列一节：缺失、重复、异常值、口径不一致，逐项给行号或计数。读不了或损坏的写明，不自行修复。\n" +
      "5. data/fields.json 每个字段一条（稳定唯一的字符串 id、name、type、status），data/datasets.json 每个数据集一条（id、name、path，项目根相对路径）。\n" +
      "完成标准：每个数据集、每个字段都在字典里；质量问题条条有证据；要人解释的字段都标了「待确认」。\n" +
      QUALITY_STATUS,
    expectedArtifacts: ["data-dictionary.md", "data/fields.json", "data/datasets.json"],
    acceptanceCriteria: [
      "machine:file:data-dictionary.md",
      "machine:contains:data-dictionary.md::字段",
      "machine:records:data/fields.json::id,name,type,status",
      "machine:records:data/datasets.json::id,name,path",
    ],
    skills: [],
    run: [],
    humanTasks: [
      {
        title: "放入要处理的数据",
        guidance:
          "把数据文件放进项目 data/raw/（原样放，Mesa 不改原件）。已经登记到项目资源、或文件就在项目里的可以跳过。",
        target: "data/raw/",
        timing: "before",
        optional: true,
      },
      {
        title: "解答「待确认」字段的业务含义",
        guidance:
          "点「打开填写」，把 data-dictionary.md 里标「待确认」的字段写上含义与口径；填好点「填好了，交给 AI」，AI 按你写的更新字典并点名会影响清洗的字段。",
        target: "data-dictionary.md",
        timing: "after",
        completion: "manual",
      },
    ],
    decisions: [],
    discussionSeeds: [
      "数据口径以哪份为准：多来源数据冲突时听谁的？",
    ],
  },
  {
    name: "清洗与整理",
    workspaceName: "data-clean",
    decisionMode: "hard_pause",
    brief:
      "按定好的规则把数据清洗干净，全程按 {skill:data-clean} 技能：规则先行，原始数据只读。字段含义以人在 data-dictionary.md 里补的为准。\n" +
      "1. 先报数：各字段缺失率、重复行数、表间关系和行数。会改变「哪些记录进分析」或「数值是多少」的（分析粒度、合表、去重删行、填补、单位换算、分组口径）写进 .ccode/help-wanted.md 问用户，没回复只画像和起草规则。\n" +
      "2. cleaning/rules.md 逐条写死，每条注明依据：人答过的直接算批准，写上「人已答」和答复；不改数据的检查（格式、取值范围、哨兵值、只加标记）自己定；其余没批准的标 [待确认]，不得应用。\n" +
      "3. 清洗入口是 cleaning/clean.py，支持 --input/--output，能重复跑。处理后的数据写产物目录，不进 git。cleaning/cleaned-data-manifest.md 记源文件、字节数和 hash、输出路径、行列数、完整运行命令。\n" +
      "4. cleaning/cleaning-report.md 写每条规则影响多少行、丢了哪些数据和原因、前后规模对比。还剩的 [待确认] 规则单列一节，另写进 cleaning/rule-decisions.md 给人逐条定（问过、答过的不再列；一条都不剩就写「没有要裁决的规则」），每条一行 `- V001 | 位置：cleaning/rules.md:行 | 原文摘要：…… | 影响：N 行 | 建议：…… | 裁决：待裁决 | 依据：`，「裁决」「依据」不得代填；人点完按裁决改 rules.md 并重跑。\n" +
      "5. cleaning/fields.json 每个源字段一条，沿用 data/fields.json 的 id，记 name、rule、status，删掉或排除的也留；新增的派生字段写在报告里，不混进来。\n" +
      "完成标准：脚本能重复跑通；manifest 和报告里的数字与产物一致；原始数据没被改动；影响主分析的规则没批准就写明阻塞。\n" +
      QUALITY_STATUS,
    expectedArtifacts: [
      "cleaning/rules.md",
      "cleaning/cleaning-report.md",
      "cleaning/cleaned-data-manifest.md",
      "cleaning/fields.json",
      "cleaning/clean.py",
      "cleaning/rule-decisions.md",
    ],
    acceptanceCriteria: [
      "machine:file:cleaning/rules.md",
      "machine:file:cleaning/cleaning-report.md",
      "machine:file:cleaning/cleaned-data-manifest.md",
      "machine:contains:cleaning/rules.md::依据",
      "machine:records:cleaning/fields.json::id,name,rule,status",
      "machine:same-ids:data/fields.json::cleaning/fields.json",
    ],
    inputs: ["data-dictionary.md", "data/fields.json"],
    skills: ["data-clean"],
    fanOut: DATA_CLEAN_FANOUT,
    run: [],
    humanTasks: [
      // 2026-11-02：由「直接改 rules.md」改成流程线上逐条点（decisions_cleared），与审查报告、待核实同一套
      {
        title: "逐条裁决 [待确认] 清洗规则",
        guidance:
          "cleaning/rules.md 里标 [待确认] 的规则（多为粒度、合并与拿不准的填充值）逐条定：接受＝按建议执行；拒绝＝不用这条规则；修改＝按你写的口径改。没有就勾上跳过。点完 AI 按裁决改 rules.md 并重跑清洗。",
        target: "cleaning/rule-decisions.md",
        timing: "after",
        completion: "decisions_cleared",
      },
    ],
  },
  {
    name: "探索性分析",
    role: "both",
    workspaceName: "data-eda",
    brief:
      "看清数据里有什么规律，全程按 {skill:data-eda} 技能。数据按 cleaning/cleaned-data-manifest.md 里的路径读：清洗步签过字，就用那一版规则和数据，不再问；cleaning/rule-decisions.md 还有「待裁决」且影响主分析的，先停下问。\n" +
      "1. 分布、相关、异常都看，不按好不好看挑图。分布按变量类型选图或摘要，ID 不画；高维的分组看，写明没逐项覆盖的范围。相关按变量类型选方法，排除 ID 和无序类别并说明，写明比较了多少、多重性怎么处理，不用固定的 |r| 阈值筛选发现。异常按 rules.md 的口径复查，新发现的标 [待确认] 并给样例行号。\n" +
      "2. 图放 figures/，英文标注，文件名和报告里的引用对得上；脚本放 analysis/。\n" +
      "3. eda-report.md 写发现，每条附图或统计量；允许零条或「证据不足」，不凑数量。含检验或显著性的按 {skill:stats-check} 自查（方法和数据匹配、p 值给具体值、附效应量与置信区间），并跑 stat_check（--files eda-report.md）。在同一份数据里先探索再检验，仍然是探索。\n" +
      "4. 复现入口 analysis/reproduce.py：" + REPRODUCE_CONTRACT + "实际运行的命令、版本、容差和结果写进 analysis/stats-check-eda.md，本机没环境就标未验证。\n" +
      "5. 报告里的关键数字另写 analysis/summary-stats.json（指标名 → 数值，从 reproduce.py 的输出取，不手抄）。\n" +
      CLAIM_ENTRIES +
      "完成标准：每条发现都能回到具体的图或数字；reproduce.py 实际跑过，或写明为什么没跑。\n" +
      QUALITY_STATUS,
    expectedArtifacts: ["analysis/stats-check-eda.md", "analysis/reproduce.py", "analysis/summary-stats.json", "figures/*", "eda-report.md"],
    acceptanceCriteria: ["machine:contains:eda-report.md::结论条目", "machine:file:analysis/summary-stats.json"],
    inputs: ["cleaning/rules.md", "cleaning/cleaned-data-manifest.md"],
    optionalInputs: ["artifacts/"],
    skills: ["data-eda", "stats-check"],
    run: [],
    // 报告只写已认可的结论条目（论文结果分析同款）：没人认可时报告只能全写成待验证
    humanTasks: [
      {
        title: "审阅结论条目再写报告",
        guidance:
          "核对 eda-report.md 的结论条目：关键数字能否复算？哪条证据支持或反驳？探索是否冒充确证？把认可的条目状态改成已认可。不合意回到探索性分析。",
        target: "eda-report.md",
        timing: "after",
        completion: "manual",
      },
    ],
  },
  {
    name: "分析报告",
    workspaceName: "data-report",
    brief:
      "把发现写成给人看的报告 analysis-report.md：背景与数据口径 → 主要发现 → 结论 → 建议 → 局限。课题主题没填时只写描述性摘要，不从结果倒推当初要研究什么。\n" +
      "1. 报告是给不看 Markdown 的人的成品：数字都取自 eda-report.md，不重新计算、不引入新数据；对应的结论编号写成注释 `<!-- C001 -->` 跟在句后，渲出来看不见。状态不是已认可的不写成确证，证据不足的标 [待验证]，这个标记照常渲出来。\n" +
      "2. 主要发现分「探索发现」和「确证结论」两小节：只有事先标了「待确证」、又在留出或新的数据上按写好的计划检验过的，才进确证结论。\n" +
      "3. 每条建议对应一条发现，有直接数据支撑的排前，间接推断的排后并注明。「## 局限」写数据质量、样本偏差和方法局限；[待验证] 不因列入局限就升级为结论。\n" +
      "4. 核对：来自 analysis/summary-stats.json 的数字按 {skill:research-writing}「数字追溯」登记进 analysis/numbers.json（location 指 analysis-report.md:行），跑 num_check --numbers analysis/numbers.json --coverage --files analysis-report.md；按 {skill:stats-check} 跑 stat_check --files analysis-report.md，问题写进 analysis/stats-check-report.md。\n" +
      "5. " + verificationListClause("analysis-report.md", { marker: "[待验证]", checkFile: "analysis/stats-check-report.md", list: "analysis/verification-decisions.md", checkItems: "未解决的统计问题", source: "结论条目编号或图表" }) + "\n" +
      "6. 按 {skill:quarto-render} 把报告渲成 Word 和 PDF 放 output/，给不看 Markdown 的人。\n" +
      "完成标准：每条建议都有对应的发现；数字核对通过；Word 和 PDF 能打开；清洗步留下的 [待确认] 不在这一步清掉。\n" +
      QUALITY_STATUS.replace("报告开头写", "成品里不放验收摘要，在 analysis/stats-check-report.md 这份报告开头写"),
    expectedArtifacts: ["analysis-report.md", "analysis/numbers.json", "analysis/stats-check-report.md", "analysis/verification-decisions.md", "output/analysis-report.docx", "output/analysis-report.pdf"],
    acceptanceCriteria: ["machine:contains:analysis-report.md::局限"],
    inputs: ["eda-report.md", "figures/*", "data-dictionary.md", "cleaning/cleaned-data-manifest.md", "cleaning/rules.md", "analysis/stats-check-eda.md", "analysis/reproduce.py"],
    optionalInputs: ["analysis/summary-stats.json"],
    skills: ["research-writing", "stats-check", "quarto-render"],
    // 报告在项目根：--output-dir 相对稿件所在目录解析，根目录稿件写 output（一级目录稿件才是 ../output），成品都落项目根 output/。
    // --no-clean 不能少：输出目录在稿件目录之内时 Quarto 会先把它清空，前面步骤放在 output/ 的成品、先渲的 Word 都会没
    run: [
      { name: "export-docx", command: "quarto render analysis-report.md --to docx --output-dir output --no-clean", default: true },
      { name: "render-report", command: "quarto render analysis-report.md --to pdf --output-dir output --no-clean", default: true },
    ],
    decisions: [],
    humanTasks: [
      {
        ...verificationDecisionTask("并更新报告", "analysis/verification-decisions.md"),
        title: "逐条裁决 [待验证] 结论与存疑条目",
        guidance:
          "报告里标 [待验证] 的结论、统计审查与核验脚本拦下的条目逐条定：接受＝你核过数据、这条可以这么写；拒绝＝删掉这条；修改＝按你写的改（例如「降为描述性发现」）。没有就勾上跳过。点完 AI 按裁决改报告。",
      },
    ],
  },
];

/** 毕业论文（thesis）：检索 → 精读 → 开题与综述 → 研究方法 → 实验 → 分析 → 初稿 → 定稿 */
const THESIS_STEPS: ProjectStepDto[] = [
  {
    name: "文献检索与筛选",
    role: "both",
    workspaceName: "lit-search",
    brief:
      litSearchBrief("找出这篇学位论文该读的文献，", "论文要回答的问题、收什么不收什么") + LIT_REUSE_UPSTREAM + QUALITY_STATUS,
    optionalInputs: ["notes/", "references.bib", "papers/included.md"],
    expectedArtifacts: [...LIT_SEARCH_ARTIFACTS],
    acceptanceCriteria: [
      "machine:file:papers/screening.md",
      "machine:file:papers/included.md",
      "machine:file:papers/to-fetch.md",
      "machine:optional-empty:papers/to-fetch.ris",
      "machine:optional-empty:papers/endnote-import.ris",
      "machine:contains:papers/screening.md::检索日期",
      "machine:records-allow-empty:papers/included.json::id,title,decision,reason",
    ],
    skills: ["lit-search"],
    requiredSkills: ["lit-search"],
    asksLitSource: true,
    run: [],
    humanTasks: litSearchHumanTasks(),
    decisions: [],
  },
  {
    name: "文献精读与笔记",
    role: "both",
    workspaceName: "lit-notes",
    fanOut: LIT_NOTES_FANOUT,
    brief:
      "把纳入的文献读成开题和写综述能用的笔记。\n" +
      LIT_NOTES_WRITE +
      "1. " + NOTES_PDFS + "\n" +
      "2. " + NOTES_READ_ALL +
      "3. " + NOTES_HANDOFF +
      "4. " + NOTES_FIX_META + "\n" +
      "完成标准：notes/index.json 与 included.json 的 id 一一对应（待确认的、连摘要都没有的可以没有笔记）；有全文的都精读了、有摘要的都写了短记，没写完不停下来等人。\n" +
      QUALITY_STATUS,
    inputs: ["papers/included.md", "papers/included.json", "papers/to-fetch.md"],
    optionalInputs: ["papers/*.pdf", "notes/", "references.bib"],
    expectedArtifacts: ["notes/*.md", "notes/index.json", "references.bib", "notes/handoff.md"],
    acceptanceCriteria: [...NOTES_MACHINE_CHECKS, LIT_NOTES_INDEX_RECORDS, "machine:same-ids:papers/included.json::notes/index.json"],
    skills: ["lit-notes"],
    run: [],
    humanTasks: [notesSpotCheckTask()],
    decisions: [],
  },
  {
    name: "开题报告与综述",
    role: "both",
    workspaceName: "proposal",
    brief:
      "写出开题报告和综述章节。引用只用 references.bib 里已有的键。\n" +
      "1. proposal/proposal.md 按 {skill:proposal-writer} 写：选题依据、研究内容、目标与创新点、技术路线、可行性与进度安排。研究问题和范围在这一步请用户定下来：「已定方向」没写明的，带着候选和建议写进 .ccode/help-wanted.md 问一次。" + APPROVED_QUESTION +
      "2. chapters/literature-review.md 按 {skill:review-framework} 搭框架再写。先读 notes/handoff.md「写作约束」：只有摘要或题录的不写成已确立，机制有分歧的并列写。\n" +
      "完成标准：proposal.md 五节齐全；综述章的引用键都能解析，并写明框架是怎么推出来的、怎么取舍的。\n" +
      QUESTION_GATE + QUALITY_STATUS,
    inputs: ["notes/", "papers/included.md", "papers/included.json", "references.bib"],
    optionalInputs: ["notes/handoff.md"],
    expectedArtifacts: ["proposal/proposal.md", "chapters/literature-review.md"],
    acceptanceCriteria: ["machine:contains:proposal/proposal.md::已批准问题与范围"],
    skills: ["proposal-writer", "review-framework"],
    run: [],
    humanTasks: [
      {
        title: "开题报告送导师评阅",
        guidance:
          "proposal/proposal.md 可直接发导师；导师意见自行记录，可追加到该文件末尾供后续步骤参考",
        target: "",
        timing: "after",
        optional: true,
        completion: "manual",
      },
      {
        title: "开题答辩（如培养方案有）",
        guidance:
          "有开题答辩的把评委意见记进 proposal/proposal.md 末尾；培养方案没有这一环就跳过",
        target: "",
        timing: "after",
        optional: true,
        completion: "manual",
      },
    ],
    discussionSeeds: [
      "研究问题聚焦到哪：导师给的大方向里，切哪一块是你真能做完的？",
    ],
  },
  {
    name: "研究方法",
    role: "both",
    workspaceName: "methodology",
    decisionMode: "hard_pause",
    brief:
      "把开题的研究内容落成方法章和能直接执行的实验设计。研究问题照 proposal/proposal.md「## 已批准问题与范围」，不重问；写着未批准的，先问清再设计。\n" +
      "1. chapters/methodology.md：方法原理、实现步骤、数据来源与预处理、评价指标，逐节对应开题的研究内容。和开题不一致的改动写进文末「变更说明」并说明原因，不静默改方案。\n" +
      "2. design.md：假设、对比基线（注明出处）、指标、实验矩阵（按问题预先选定组合，不强求全组合）、停止规则、预期结果与分析方式，每个选择给依据。几项研究各自成章时按「## 研究 1 / 研究 2 …」分节，各写假设、方法、对照与指标，矩阵的 id 带前缀（S1-…、S2-…）。\n" +
      "3. " + EXPERIMENT_MATRIX + "\n" +
      "4. " + RESOURCE_SUBSTITUTE + "\n" +
      "5. 按 {skill:stats-check} 的实验设计口径自查，写 analysis/methodology-stats-check.md：主要比较、样本量依据、剔除标准、检验方法与多重比较校正。\n" +
      APPROVED_DESIGN +
      "完成标准：方法章覆盖开题的全部研究内容；照着矩阵能一项一项直接跑；没定的事处理掉或写明阻塞，不靠猜填满。\n" +
      DESIGN_GATE + QUALITY_STATUS,
    expectedArtifacts: ["chapters/methodology.md", "design.md", "analysis/methodology-stats-check.md", "experiments/matrix.json"],
    acceptanceCriteria: ["machine:records:experiments/matrix.json::id,configuration,status", "machine:contains:design.md::已批准设计"],
    inputs: ["proposal/proposal.md", "chapters/literature-review.md"],
    skills: ["stats-check"],
    run: [],
    humanTasks: [
      {
        title: "与导师确认方法与技术路线",
        guidance:
          "methodology.md 与开题报告不一致的改动见文末「变更说明」，逐条与导师过一遍再开实验",
        target: "",
        timing: "after",
      },
    ],
    discussionSeeds: [
      "基线与评价指标怎么定：跟谁比、比到什么程度算达到预期？",
    ],
  },
  {
    name: "实验执行",
    workspaceName: "thesis-exp-run",
    decisionMode: "hard_pause",
    brief:
      "照 design.md 把实验矩阵跑完，每一项都有结果或失败记录。\n" +
      "1. 代码放 experiments/，能重复执行，参数集中在文件头或配置文件。\n" +
      "2. 先做最小试验（见下面），过了再逐项跑；分了几项研究的按研究分组跑，results/summary.md 也按研究分节。只有人批准取消的才跳过，并保留 id、理由和批准依据。\n" +
      EXPERIMENT_RESULTS +
      "完成标准：矩阵每项都有结果或失败记录；代码与 results/summary.md 已提交，原始结果都在产物目录。\n" +
      EXECUTION_GATE + QUALITY_STATUS,
    expectedArtifacts: ["results/summary.md", "results/matrix.json", "results/implementation-check.md", "results/run-manifest.json", "experiments/reproduce.py"],
    acceptanceCriteria: [
      "machine:file:results/summary.md",
      "machine:contains:results/summary.md::配置",
      "machine:records:results/matrix.json::id,configuration,status",
      "machine:records:results/run-manifest.json::id,dataHash,codeVersion,environment,command,status,outputs",
      "machine:same-ids:experiments/matrix.json::results/matrix.json",
      "machine:same-ids:experiments/matrix.json::results/run-manifest.json",
    ],
    inputs: ["experiments/matrix.json", "design.md", "chapters/methodology.md"],
    skills: [],
    run: [],
    humanTasks: [
      {
        title: "确认伦理/数据许可适用性与批准依据",
        guidance: "在 design.md 记录是否适用及核验依据；需要的许可未获得时不得采集/运行，不以勾选代替批准。",
        target: "",
        timing: "before",
        completion: "manual",
      },
      {
        title: "准备数据集与算力访问",
        guidance:
          "design.md 所列数据集/模型若需申请或登录（公开数据集协议、机构集群账号等），开工前完成授权",
        target: "",
        timing: "before",
      },
    ],
    decisions: [{ q: "批准运行的设计版本、范围及必要授权依据（未获批不得填写为已批准）", options: [] }],
  },
  {
    name: "结果分析与章节",
    role: "both",
    workspaceName: "thesis-exp-analysis",
    brief:
      "把实验结果写成结果章 chapters/results.md，好坏都照实写。原始结果按 results/summary.md 里的路径读；几项研究各写一节、结论分开。\n" +
      "1. 表格：方法 × 指标，逐项和基线比，带不确定性；数值最高不等于重要，也不等于显著。只用 summary.md 里的数字下结论，推测的标 [推测]。\n" +
      "2. " + RESULT_FIGURES + "\n" +
      "3. " + BAD_RESULTS + "\n" +
      "4. 章末对照 proposal/proposal.md 的创新点：哪些有结果支撑，哪些要降级或改口。\n" +
      "5. 显著性表述按 {skill:stats-check}：p 值给具体值，附效应量与置信区间；写完跑 stat_check（--files chapters/results.md），问题写进 analysis/thesis-results-stats-check.md。\n" +
      "6. " + RESULTS_JSON_CLAUSE +
      CLAIM_ENTRIES +
      "完成标准：每条结论都能回到 summary.md 的数字；figures/ 里每张图都能由脚本重建。\n" +
      EVIDENCE_GATE + QUALITY_STATUS,
    inputs: ["experiments/reproduce.py", "results/run-manifest.json", "results/matrix.json", "results/implementation-check.md", "design.md", "results/summary.md", "proposal/proposal.md"],
    optionalInputs: ["artifacts/"],
    expectedArtifacts: ["chapters/results.md", "analysis/thesis-results-stats-check.md", "analysis/results.json", "figures/*", "figures/manifest.json"],
    acceptanceCriteria: ["machine:contains:chapters/results.md::结论条目", "machine:file:analysis/results.json"],
    skills: ["figure-forge", "stats-check"],
    run: [],
    decisions: [],
    // 初稿只写已认可的结论条目（SECTION_STATUS 允许集）：没人认可时初稿只能全写成待审
    humanTasks: [
      {
        title: "审阅结论条目再开初稿",
        guidance:
          "核对 chapters/results.md 的结论条目：关键数字能否复算？哪条证据支持或反驳？探索是否冒充确证？把认可的条目状态改成已认可。不合意回结果分析。",
        target: "chapters/results.md",
        timing: "after",
        completion: "manual",
      },
    ],
  },
  {
    name: "论文初稿",
    role: "both",
    workspaceName: "thesis-draft",
    brief:
      "把各章草稿组装成全文初稿 manuscript/thesis-draft.md，写法按 {skill:research-writing}。先读 notes/handoff.md「写作约束」（有就读）。\n" +
      `写到什么程度：${DRAFT_EVIDENCE_DEFAULT}，人审初稿时再拍板，开工前不问。\n` +
      "1. 结构按 manuscript/template/ 里的学校模板；没有模板就用通用学位论文结构、默认中文，并在 manuscript/README.md 写明依据。学校要求单独的讨论章就保留，不并进结论。目录用自动目录，带页码（写法见 {skill:quarto-render}）。\n" +
      "2. " + DRAFT_ORDER + SECTION_STATUS +
      "3. 补齐引言（背景、问题、贡献，对应开题）和结论与展望（对应结果章）；统一术语、符号和图表编号，各章重复的缩写定义和口径交代只留第一处。" + LENGTH_BY_EVIDENCE + "\n" +
      "4. 数字以 chapters/results.md 为准，不一致的记进修订记录。来自 analysis/results.json 的数字按 {skill:research-writing}「数字追溯」登记进 manuscript/numbers.json 并跑 num_check。\n" +
      "5. 图只用 figures/ 里已有的（「图 3-1：…」）；缺的写明缺哪项分析并标 [待补实验]，不写「待绘制」。\n" +
      "6. manuscript/revision-notes.md 记下组装时的取舍和待确认的事。\n" +
      "7. " + DRAFT_RENDER + "\n" +
      LIBRARY_SYNC_AT_DRAFT +
      "完成标准：章节齐全；引用键全部可解析；PDF 首页打开看过、能读。\n" +
      QUALITY_STATUS,
    expectedArtifacts: [
      "manuscript/thesis-draft.md",
      "manuscript/section-status.md",
      "manuscript/style-sheet.md",
      "manuscript/revision-notes.md",
      "manuscript/numbers.json",
      "manuscript/typeface.md",
      "manuscript/reference.docx",
      "output/thesis-draft.pdf",
      "output/thesis-draft.docx",
    ],
    acceptanceCriteria: ["machine:contains:manuscript/section-status.md::要回答", "machine:contains:manuscript/section-status.md::允许集", "machine:not-contains:manuscript/thesis-draft.md::待绘制"],
    inputs: ["chapters/", "analysis/thesis-results-stats-check.md", "references.bib", "figures/*", "proposal/proposal.md"],
    optionalInputs: ["analysis/results.json", "notes/handoff.md", "manuscript/template/"],
    skills: ["research-writing", "quarto-render"],
    discussionSeeds: [
      "章节权重怎么分：哪几章是答辩老师最看重、要重点打磨的？",
      "学校的字数与章节要求是什么：有没有硬性模板要对齐？",
    ],
    humanTasks: [
      {
        title: "放入学校格式规范与论文模板",
        guidance:
          "学校官网/研究生院下载的格式规范与模板文件，放到项目 manuscript/template/ 目录；没有时 Agent 按通用学位论文规范执行并注明依据。越早放入，初稿结构越少返工。初稿固定按编号制渲，引用格式在「格式与定稿」的「更换引用样式」里定。",
        target: "manuscript/template/",
        timing: "before",
      },
    ],
    // Quarto 渲染：源稿留在 manuscript/，PDF/DOCX 统一落到 output/。
    run: [
      {
        name: "export-docx",
        command: "quarto render manuscript/thesis-draft.md --to docx --output-dir ../output",
        default: true,
      },
      {
        name: "render-draft",
        command: "quarto render manuscript/thesis-draft.md --to pdf --output-dir ../output",
        default: true,
      },
    ],
  },
  {
    name: "格式与定稿",
    role: "you",
    workspaceName: "thesis-final",
    brief:
      "把全文初稿审成能送导师的定稿。上一步评审退回的问题先修。\n" +
      REVIEW_FIRST +
      "1. 第一轮只核对：先按 {skill:research-writing}「定稿先当审稿人」通读（审稿人换成答辩老师），审查报告写 manuscript/review-report.md；格式问题写 manuscript/format-check.md（对照 manuscript/template/ 的学校规范），引用核对按 {skill:bib-check} 写 manuscript/citation-check.md，查重降重建议写 manuscript/plagiarism-advice.md（只给改写建议，不代写）。\n" +
      "2. 第二轮：写出 manuscript/thesis-final.md 和 manuscript/changelog.md。语言只改表达；发现事实错误标 [待核实]，不自行改写。改完按 {skill:bib-check} 复核一遍（含原文摘录 manuscript/evidence.json），按 {skill:stats-check} 跑 stat_check，问题写 analysis/thesis-final-stats-check.md；行号变了就把 manuscript/numbers.json 改指 thesis-final.md 再跑 num_check。\n" +
      "3. " + verificationListClause("thesis-final.md") + "\n" +
      "4. " + FINAL_RENDER + STYLE_AT_FINAL + "\n" +
      "5. manuscript/declarations.md 三节：独创性 / 原创性声明、学位论文使用授权（照学校模板原文抄，签名和日期写「待填」）、AI 使用说明。" + AI_USE_DRAFT + "不得代签、不得代填。\n" +
      ENDNOTE_SYNC +
      "完成标准：检查报告里的问题逐条有处理结论；引用键全部可解析；PDF 和 Word 能打开；声明里要人填的都留着「待填」。\n" +
      RELEASE_GATE + QUALITY_STATUS,
    expectedArtifacts: [
      "manuscript/review-report.md",
      "manuscript/thesis-final.md",
      "manuscript/citation-check.md",
      "manuscript/format-check.md",
      "manuscript/plagiarism-advice.md",
      "manuscript/changelog.md",
      "manuscript/verification-decisions.md",
      "manuscript/evidence.json",
      "manuscript/numbers.json",
      "manuscript/declarations.md",
      "analysis/thesis-final-stats-check.md",
      "output/thesis-final.pdf",
      "output/thesis-final.docx",
      "output/endnote.docx",
      "output/zotero.docx",
      "papers/endnote-cite-report.md",
      "papers/zotero-cite-report.md",
    ],
    acceptanceCriteria: ["machine:contains:manuscript/review-report.md::严重问题"],
    inputs: ["manuscript/thesis-draft.md", "manuscript/section-status.md", "manuscript/typeface.md", "manuscript/reference.docx", "chapters/results.md", "analysis/thesis-results-stats-check.md", "results/run-manifest.json", "notes/", "references.bib"],
    optionalInputs: ["analysis/results.json", "manuscript/template/"],
    skills: ["bib-check", "stats-check", "research-writing", "quarto-render", "endnote-bridge", "zotero-sync"],
    humanTasks: [
      reviewDecisionTask("manuscript/review-report.md"),
      verificationDecisionTask(),
      styleChoiceTask(),
      endnoteSyncTask(),
      {
        title: "填学位论文声明（原创性、授权与 AI 使用）",
        guidance:
          "点「打开填写」：独创性声明与使用授权按学校模板核对原文、签名日期由你填（AI 不代签）；AI 使用说明是 AI 按 Mesa 统计的使用记录（.ccode/ai-usage.md）起的草稿，核对用途、补上 Mesa 之外用过的工具后改定。填好点「填好了，交给 AI」，AI 按学校要求的位置并进定稿并重渲。",
        target: "manuscript/declarations.md",
        timing: "after",
        completion: "manual",
      },
      {
        title: "核对证据、送导师审阅并完成学校要求",
        guidance:
          "thesis-final.md 渲染后送导师；查重渠道以学校要求为准，高重复风险段落见 manuscript/plagiarism-advice.md；查重目标见项目层全局设定",
        target: "",
        timing: "after",
      },
    ],
    decisions: [],
    // Quarto 渲染：定稿源稿留在 manuscript/，PDF/DOCX 统一落到 output/。
    run: [
      {
        name: "export-docx",
        command: "quarto render manuscript/thesis-final.md --to docx --output-dir ../output",
        default: true,
      },
      {
        name: "render-final",
        command: "quarto render manuscript/thesis-final.md --to pdf --output-dir ../output",
        default: true,
      },
    ],
  },
];

/** 投稿与返修（submission-rebuttal）：期刊格式适配 → 投稿材料 → 审稿意见逐条回复 */
const SUBMISSION_INITIAL_STEPS: ProjectStepDto[] = [
  {
    name: "期刊格式适配",
    role: "both",
    workspaceName: "journal-format",
    brief:
      "把成稿改成目标期刊要的样子，产出 submission/formatted.md。\n" +
      "成稿用 manuscript/ 下的 paper-final.md、review-final.md 或 thesis-final.md；项目工具选了 LaTeX 用 manuscript/main.tex，选了 Word 用 manuscript/source.docx——保留原件和里面的引用域，不用 Markdown 来回覆盖，这时 formatted.md 只写适配说明并记下交付文件的路径。一份成稿都没有就说明并停下，不改用别的草稿。\n" +
      REVIEW_FIRST +
      "1. 第一轮：审查报告写 submission/review-report.md，引用问题按 {skill:bib-check} 写 submission/citation-check.md。上游审过、之后没改的不重审，只记期刊要求和证据缺口。\n" +
      "2. 目标期刊：submission/target-journal.md 写了刊名就用它；没有就给 2–3 个候选写进去（范围契合、影响因子和分区、审稿周期、版面费或开放获取费用，都写出处），并写进 .ccode/help-wanted.md 请人选。没选定只整理通用材料。\n" +
      "3. 读该刊官网的作者须知，再对照 references.bib 里该刊最近 2–3 篇的实际排法，两边不一致就问；须知拿不到时只做通用草稿，写明没核验，不说格式已通过。\n" +
      "4. 第二轮按须知适配：章节结构、引用与文献表、图表、字数和摘要长度。只改格式与表达；数字或结论和上游不同的，在 submission/format-notes.md 逐条写位置、旧值、新值和原因。超限不自己删：原位标注超出多少，裁剪方案写进 format-notes.md 由人定。\n" +
      "5. 改完再查一遍引用（核验脚本加 --manuscript submission/formatted.md）。上游 manuscript/verification-decisions.md 还有「待裁决」的，列进 format-notes.md 并阻塞，不在这里代裁。\n" +
      "6. 作者单位、基金号、通讯邮箱等不知道的写「待填」，不编造；没定的事都汇总进 format-notes.md。\n" +
      "7. " + FINAL_RENDER + "人在「更换引用样式」里换了形式就按新形式重渲。\n" +
      ENDNOTE_SYNC +
      "完成标准：须知里的每一项都写明已改、不适用或等人定；引用键全部可解析；PDF 和 Word 能打开。没关掉的问题交给下一步「投稿材料」统一处理。\n" +
      QUALITY_STATUS,
    expectedArtifacts: [
      "submission/review-report.md",
      "submission/formatted.md",
      "submission/target-journal.md",
      "submission/format-notes.md",
      "submission/citation-check.md",
      "output/formatted.pdf",
      "output/formatted.docx",
      "output/endnote.docx",
      "output/zotero.docx",
      "papers/endnote-cite-report.md",
      "papers/zotero-cite-report.md",
    ],
    acceptanceCriteria: ["machine:contains:submission/review-report.md::严重问题"],
    inputs: ["references.bib"],
    optionalInputs: ["notes/", "analysis/", "results/", "design.md", "outline.md", "submission/pre-submission-checklist.md", "manuscript/verification-decisions.md", "manuscript/typeface.md", "manuscript/reference.docx"],
    anyOfInputs: [MANUSCRIPT_FINALS],
    skills: ["bib-check", "quarto-render", "endnote-bridge", "zotero-sync"],
    run: [
      {
        name: "export-docx",
        command:
          "quarto render submission/formatted.md --to docx --output-dir ../output",
        default: true,
      },
      {
        name: "render-formatted",
        command:
          "quarto render submission/formatted.md --to pdf --output-dir ../output",
        default: true,
      },
    ],
    humanTasks: [
      {
        title: "放入成稿与 references.bib",
        guidance:
          "把成稿（paper-final.md、review-final.md 或 thesis-final.md）放进 manuscript/，references.bib 放在项目根。接着原来的项目做时这两样已经在了，这一行会自己打勾。",
        target: "manuscript/",
        timing: "before",
      },
      {
        title: "写下已定目标期刊（如已确定）",
        guidance:
          "已确定期刊时在 submission/target-journal.md 写明刊名与理由；没有则 Agent 会给 2-3 个候选并标注「待用户确认」",
        target: "submission/target-journal.md",
        timing: "before",
        optional: true,
      },
      {
        ...reviewDecisionTask("submission/review-report.md"),
        guidance:
          "报告写出来后，在这一行逐条点接受、拒绝或修改。点完会回到原来的对话，按决定继续改稿。改过数字或结论的，在 format-notes.md 能点到名。",
      },
      // 内容决定在前、样式其次（步骤面板顺序规则）；落点给 format-notes.md，点开就是要拍板的那几项
      {
        title: "拍板目标期刊、字数裁剪方案并补齐「待填」信息",
        guidance:
          "期刊候选与字数超限裁剪方案（如有）见 submission/target-journal.md 与 format-notes.md；作者单位/基金号/通讯邮箱等占位在 formatted.md 与 format-notes.md 中汇总",
        target: "submission/format-notes.md",
        timing: "after",
        completion: "manual",
      },
      styleChoiceTask(),
      endnoteSyncTask(),
    ],
    // 「目标期刊怎么选」提到项目层（它是这条流程的前提，不是第 1 步的战术问题）；
    // 「字数超标先砍哪部分」改按需问——得先知道超了多少（见简报）
    decisions: [
    ],
  },
  {
    name: "投稿材料",
    role: "you",
    workspaceName: "submission-materials",
    brief:
      "备齐投稿要交的材料，并在投出去之前挑一遍毛病。\n" +
      "1. submission/cover-letter.md：研究问题、有证据支持的亮点（不凑数量）、为什么适合这本期刊的读者、原创性与未一稿多投声明；编辑称呼等不知道的写「待填」。\n" +
      "2. submission/highlights.md：按期刊要求写，不要求就写明跳过。期刊要图形摘要时按 schematic-forge 技能（装了的话）出一张可编辑的 PPTX + SVG。\n" +
      "3. submission/pre-review.md：以编辑和审稿人的眼光过一遍 formatted.md——" + REFEREE_READ + "；摘要和结论对得上、正文数字与表格一致、图表单看能懂、方法能照着重做、局限有交代。分「## 严重问题」（不处理多半被拒）「## 一般问题」「## 建议」三节，从 R001 编号，不预留「决定：」行，人在流程线上逐条点。每条写位置、问题和能直接贴进稿子的改法；上游裁决过的，有新依据才再提，写明新在哪。人决定后改 formatted.md 并重渲，投稿信和清单跟着改。严重问题要有改好的证据，或经人确认撤回受影响的主张；无法解决则阻塞，不以说明理由代替解决。一般问题按人的决定改完就了结。\n" +
      "4. submission/checklist.md 每项一节「## 小标题」，人在流程线上一节一框地填：投稿系统入口、需上传的文件、作者与单位、利益声明、AI 使用声明、推荐审稿人 2–4 位（只写研究领域和理由，姓名「待填」）、投稿后留档（稿件编号与系统回执、上传版本存在哪；发表后发现重要错误怎么更正或撤回）。没投就写还没投，不造回执。" + AI_USE_DRAFT + "上游 submission/figure-permissions.md 和 submission/declarations.md 里还写着「待申请」「待填」的，汇总到对应的节。\n" +
      "完成标准：四份材料都有；每条都有人的决定并已照改；严重问题没解决就写明不能提交。\n" +
      RELEASE_GATE + QUALITY_STATUS,
    expectedArtifacts: [
      "submission/cover-letter.md",
      "submission/highlights.md",
      "submission/pre-review.md",
      "submission/checklist.md",
    ],
    acceptanceCriteria: ["machine:contains:submission/pre-review.md::严重问题"],
    inputs: ["submission/formatted.md", "submission/target-journal.md", "submission/citation-check.md", "submission/format-notes.md"],
    optionalInputs: ["notes/", "analysis/", "results/", "design.md", "submission/figure-permissions.md", "submission/declarations.md"],
    skills: [],
    run: [],
    humanTasks: [
      reviewDecisionTask("submission/pre-review.md"),
      {
        title: "确认没有阻塞问题、补齐声明并决定是否提交",
        guidance:
          "点「打开填写」，清单一节一个框：投稿系统入口、作者与单位、利益声明、AI 使用声明逐项补齐；推荐审稿人只给了研究领域与选择理由，具体姓名由你定。填好点「填好了，交给 AI」落实到投稿材料；交不交稿由你决定。",
        target: "submission/checklist.md",
        timing: "after",
        completion: "manual",
      },
    ],
    discussionSeeds: [
      "给编辑说明什么：哪些贡献有直接证据，为什么适合期刊读者？",
      "推荐审稿人怎么圈：避开利益冲突又要懂行，从哪些组里挑？",
    ],
  },
];

/** 投稿模板的返修分支：每一轮都使用轮次化输入/产物，避免第二轮覆盖第一轮的证据链。 */
function submissionRevisionSteps(round: number): ProjectStepDto[] {
  const r = Math.max(1, Math.floor(round));
  const previous = r === 1 ? "manuscript/paper-final.md" : `manuscript/revised-r${r - 1}.md`;
  const previousLabel =
    r === 1
      ? "submission/formatted.md，否则 manuscript/paper-final.md / review-final.md / thesis-final.md"
      : previous;
  const previousInputs =
    r === 1
      ? ["submission/formatted.md", ...MANUSCRIPT_FINALS]
      : [previous];
  return [
    {
      name: `审稿意见回复（第${r}轮）`,
      role: "you",
      workspaceName: `rebuttal-r${r}`,
      brief:
        `逐条回复第 ${r} 轮审稿意见，并改出修订稿，全程按 {skill:rebuttal-crafter} 技能。\n` +
        `审稿意见在 reviews/round-${r}.md，没有就请人保存进来并停下，不得编造。上一版稿件是 ${previousLabel}，只在它上面改，每处修改都对应一条意见的编号；人收回改稿授权时，只写回复信和对照表。\n` +
        `1. 逐条拆分意见并编号（R1.1、R1.2…，编辑意见 E.1…），一条不漏。\n` +
        `2. 会动数字、因果、样本或结论范围的改动，先写进 rebuttal/review-report-r${r}.md（「## 严重问题」「## 一般问题」「## 建议」，从 S001 编号，和意见编号分开，不预留「决定」「裁决」行）。人在流程线上逐条点接受、拒绝或修改之前，不写进修订稿。有这类条目的分两轮：第一轮做到第 3 项就停，请人逐条决定；第二轮按决定改定回复信，再从第 4 项往下做。没有就一路做完。\n` +
        `3. rebuttal/response-letter-r${r}.md 逐条回应：意见摘要 → 接受修改、部分接受并说明限制，或礼貌反驳并给依据 → 稿件改在哪。拿不准的标 [待确认]。\n` +
        `4. 写出 manuscript/revised-r${r}.md，修改处标意见编号；rebuttal/revisions-r${r}.md 列每条意见 → 改了什么 → 在哪，科学改动和措辞改动分开。\n` +
        `5. 要补实验或补数据的，只写能执行的计划并标 [待补实验]，不开空头支票。真要补，先回到设计→执行→分析→复算，用本轮独立的产物，再更新所有受影响的数字和主张；只有计划时维持阻塞，不写已完成。\n` +
        `6. 核对：按 {skill:bib-check} 查引用（核验脚本加 --manuscript manuscript/revised-r${r}.md），写 rebuttal/citation-check-r${r}.md；改过数字的按 {skill:stats-check} 跑 stat_check（--files manuscript/revised-r${r}.md），写 rebuttal/stats-check-r${r}.md，并按 {skill:research-writing}「数字追溯」登记进 manuscript/numbers.json 跑 num_check。\n` +
        `7. ${verificationListClause(`response-letter-r${r}.md 与 revised-r${r}.md`, { marker: "[待确认]", checkFile: `rebuttal/citation-check-r${r}.md`, list: `rebuttal/verification-decisions-r${r}.md` })}上游 manuscript/verification-decisions.md 裁决过、这一轮没改的也不列。\n` +
        `8. ${FINAL_RENDER}人在「更换引用样式」里换了形式就按新形式重渲；换期刊时读该刊作者须知，再对照 references.bib 里该刊最近 2–3 篇，两边不一致就停下来问。期刊要标改稿的按官方格式另做并登记，没做不写已交付。\n` +
        `9. submission/resubmission-checklist-r${r}.md：要上传的文件、回复信和修订稿的版本、逐项确认项、没定的事（[待确认]、[待补实验] 汇总在末尾），以及投稿后留档（系统回执、上传版本存在哪）。提交由人做，不能把「已生成」当作「已提交」。\n` +
        ENDNOTE_SYNC +
        `完成标准：每条意见在回复信、对照表和修订稿里都对得上；科学改动都有人的决定；引用键全部可解析。\n` + RELEASE_GATE + QUALITY_STATUS,
      inputs: [`reviews/round-${r}.md`, "references.bib"],
      anyOfInputs: [previousInputs],
      optionalInputs: ["notes/", "analysis/", "results/", "design.md", "submission/pre-review.md"],
      expectedArtifacts: [
        `rebuttal/review-report-r${r}.md`,
        `rebuttal/response-letter-r${r}.md`,
        `rebuttal/revisions-r${r}.md`,
        `rebuttal/citation-check-r${r}.md`,
        `rebuttal/verification-decisions-r${r}.md`,
        `rebuttal/stats-check-r${r}.md`,
        `manuscript/revised-r${r}.md`,
        `output/revised-r${r}.pdf`,
        `output/revised-r${r}.docx`,
        `submission/resubmission-checklist-r${r}.md`,
      ],
      acceptanceCriteria: [`machine:contains:rebuttal/review-report-r${r}.md::严重问题`],
      skills: ["rebuttal-crafter", "bib-check", "stats-check", "research-writing", "quarto-render"],
      run: [
        { name: `export-revised-r${r}`, command: `quarto render manuscript/revised-r${r}.md --to docx --output-dir ../output`, default: true },
        { name: `render-revised-r${r}`, command: `quarto render manuscript/revised-r${r}.md --to pdf --output-dir ../output`, default: true },
      ],
      humanTasks: [
        {
          title: `保存第${r}轮审稿意见全文`,
          guidance: `把编辑来信/审稿意见保存为 reviews/round-${r}.md；缺该文件 Agent 会停止`,
          target: `reviews/round-${r}.md`,
          timing: "before",
        },
        {
          ...reviewDecisionTask(`rebuttal/review-report-r${r}.md`),
          guidance: `报告写出来后，在这一行逐条点接受、拒绝或修改。点完会回到原来的对话。没有决定之前，科学改动不会进修订稿。`,
        },
        // [待确认] 回应口径与核验拦下项逐条裁决（2026-11-02 由手动勾选改成清单清空才算完成）
        {
          ...verificationDecisionTask("并重渲修订稿", `rebuttal/verification-decisions-r${r}.md`),
          title: "逐条裁决 [待确认] 回应与存疑条目",
          guidance:
            `回复信与修订稿里标 [待确认] 的回应口径、引用检查与核验脚本拦下的条目逐条定：接受＝按回复信写的回应；拒绝＝删掉这条回应或改动；修改＝按你写的改。需要补实验的选修改，写「改成补实验计划」。没有就勾上跳过。点完 AI 按裁决改回复信与修订稿并重渲。`,
        },
        styleChoiceTask(),
        endnoteSyncTask(),
        {
          title: `返修第${r}轮定稿后提交`,
          guidance: `用 submission/resubmission-checklist-r${r}.md 逐项核对后，到投稿系统上传修订稿与回复信`,
          target: "",
          timing: "after",
          completion: "manual",
        },
      ],
      decisions: [
        {
          q: "回复策略怎么定",
          options: ["意见尽量接受修改", "该反驳的坚决反驳"],
        },
      ],
      discussionSeeds: [
        "补实验的底线在哪：审稿人要的新实验哪些做哪些拒，时间与资源预算卡在哪？",
      ],
    },
  ];
}

/** 选择模板实际要追加的步骤；投稿模板必须先选首投/返修分支。 */
export function pipelineStepsForTemplate(
  template: PipelineTemplateDef,
  mode: SubmissionMode = "initial",
  round = 1,
): ProjectStepDto[] {
  if (template.id !== "submission-rebuttal") return contractizeSteps(template.steps);
  return mode === "revision"
    ? researchQualitySteps(submissionRevisionSteps(round))
    : researchQualitySteps(SUBMISSION_INITIAL_STEPS);
}

/** LaTeX 论文（latex-paper）：搭建骨架 → 章节写作 → 编译与排错 → 定稿导出（批次 E）。
 *  编译脚本 render-pdf 四步共用：优先 tectonic（轻量、自动下载宏包），缺则 latexmk（MiKTeX 的 latexmk
 *  要系统 Perl，没有就跳过；TeX Live / TinyTeX 自带 Perl），再缺就 xelatex/pdflatex 直编。直编按
 *  编译 → biber/bibtex → 编译两遍；bibtex 把结果写进 ../output 会被 TeX Live 的 openout_any=p 拦下，
 *  只对它放开。都没有则非零退出并打印安装引导（2026-10-29 本机 TinyTeX 三种稿件实测） */
const LATEX_RENDER_PDF_CMD =
  'mkdir -p output && (cd manuscript && if command -v tectonic >/dev/null 2>&1; then tectonic --keep-logs --outdir ../output main.tex; ' +
  'elif command -v latexmk >/dev/null 2>&1 && { command -v perl >/dev/null 2>&1 || ! command -v initexmf >/dev/null 2>&1; }; then engine=-pdf; if grep -Eq "ctex|xeCJK|fontspec" main.tex; then engine=-xelatex; fi; ' +
  'latexmk "$engine" -interaction=nonstopmode -outdir=../output -auxdir=../output main.tex; ' +
  'elif command -v xelatex >/dev/null 2>&1 || command -v pdflatex >/dev/null 2>&1; then tex=pdflatex; ' +
  'if grep -Eq "ctex|xeCJK|fontspec" main.tex || ! command -v pdflatex >/dev/null 2>&1; then tex=xelatex; fi; ' +
  'if ! command -v "$tex" >/dev/null 2>&1; then echo "正文用了 ctex/xeCJK/fontspec，要 xelatex 才能编译"; exit 1; fi; ' +
  'echo "没有可用的 tectonic/latexmk，用 $tex 直接编译"; rm -f ../output/main.aux ../output/main.bcf; ' +
  'tx() { "$tex" -interaction=nonstopmode -halt-on-error -file-line-error -output-directory=../output main.tex; }; ' +
  'tx && if [ -f ../output/main.bcf ]; then if command -v biber >/dev/null 2>&1; then biber --input-directory ../output --output-directory ../output main; ' +
  'else echo "用了 biblatex 但本机没有 biber：TinyTeX 运行 tlmgr install biber"; false; fi; ' +
  'elif grep -q bibdata ../output/main.aux; then openout_any=a bibtex ../output/main; fi && tx && tx; ' +
  'else echo "未检测到 LaTeX 编译环境：在 设置 → 诊断 → 依赖体检 一键安装 TeX，或自己装 tectonic / TeX Live"; exit 1; fi) > output/compile.log 2>&1; status=$?; cat output/compile.log; (exit "$status")';

/** 同一脚本的 PowerShell 写法（5.1 与 7 都能跑）：命令工具是 PowerShell 的 Agent（Codex 等）在 Windows 上照这份跑，
 *  人点「运行脚本」仍走 Git Bash + 上面的 bash 写法。编译器经 `cmd /c` 跑并在 cmd 里重定向：日志按原字节落盘，
 *  不经 PowerShell 5.1 的 UTF-16 重定向；失败用 `cmd /c exit` 收尾——非零退出又不关掉交互 shell */
const LATEX_RENDER_PDF_CMD_WINDOWS =
  "New-Item -ItemType Directory -Force output | Out-Null; $rpExit = 1; " +
  'if (Get-Command tectonic -ErrorAction SilentlyContinue) { cmd /d /c "cd manuscript && tectonic --keep-logs --outdir ..\\output main.tex > ..\\output\\compile.log 2>&1"; $rpExit = $LASTEXITCODE } ' +
  "elseif ((Get-Command latexmk -ErrorAction SilentlyContinue) -and ((Get-Command perl -ErrorAction SilentlyContinue) -or -not (Get-Command initexmf -ErrorAction SilentlyContinue))) { $rpEngine = '-pdf'; if (Select-String -Path manuscript/main.tex -Pattern 'ctex|xeCJK|fontspec' -Quiet) { $rpEngine = '-xelatex' }; " +
  'cmd /d /c "cd manuscript && latexmk $rpEngine -interaction=nonstopmode -outdir=..\\output -auxdir=..\\output main.tex > ..\\output\\compile.log 2>&1"; $rpExit = $LASTEXITCODE } ' +
  "elseif ((Get-Command xelatex -ErrorAction SilentlyContinue) -or (Get-Command pdflatex -ErrorAction SilentlyContinue)) { $rpTex = 'pdflatex'; " +
  "if ((Select-String -Path manuscript/main.tex -Pattern 'ctex|xeCJK|fontspec' -Quiet) -or -not (Get-Command pdflatex -ErrorAction SilentlyContinue)) { $rpTex = 'xelatex' }; " +
  "Remove-Item -Force -ErrorAction SilentlyContinue output/main.aux, output/main.bcf; " +
  "if (-not (Get-Command $rpTex -ErrorAction SilentlyContinue)) { Set-Content -Path output/compile.log -Encoding UTF8 -Value '正文用了 ctex/xeCJK/fontspec，要 xelatex 才能编译' } else { " +
  '$rpTx = "cd manuscript && $rpTex -interaction=nonstopmode -halt-on-error -file-line-error -output-directory=..\\output main.tex >> ..\\output\\compile.log 2>&1"; ' +
  'Set-Content -Path output/compile.log -Encoding UTF8 -Value "没有可用的 tectonic/latexmk，用 $rpTex 直接编译"; cmd /d /c $rpTx; $rpExit = $LASTEXITCODE; ' +
  'if ($rpExit -eq 0) { if (Test-Path output/main.bcf) { if (Get-Command biber -ErrorAction SilentlyContinue) { cmd /d /c "cd manuscript && biber --input-directory ..\\output --output-directory ..\\output main >> ..\\output\\compile.log 2>&1"; $rpExit = $LASTEXITCODE } ' +
  "else { Add-Content -Path output/compile.log -Encoding UTF8 -Value '用了 biblatex 但本机没有 biber：TinyTeX 运行 tlmgr install biber'; $rpExit = 1 } } " +
  'elseif (Select-String -Path output/main.aux -Pattern bibdata -Quiet) { cmd /d /c "cd manuscript && set openout_any=a&& bibtex ..\\output\\main >> ..\\output\\compile.log 2>&1"; $rpExit = $LASTEXITCODE } } ' +
  "foreach ($rpPass in 1..2) { if ($rpExit -eq 0) { cmd /d /c $rpTx; $rpExit = $LASTEXITCODE } } } } " +
  "else { Set-Content -Path output/compile.log -Encoding UTF8 -Value '未检测到 LaTeX 编译环境：在 设置 → 诊断 → 依赖体检 一键安装 TeX，或自己装 tectonic / TeX Live' }; " +
  'Get-Content -Encoding UTF8 output/compile.log; if ($rpExit -ne 0) { Write-Host "render-pdf 失败（退出码 $rpExit）"; cmd /d /c exit $rpExit }';

/** LaTeX 四步共用的 run 脚本条目 */
const LATEX_RENDER_PDF_RUN = {
  name: "render-pdf",
  command: LATEX_RENDER_PDF_CMD,
  commandWindows: LATEX_RENDER_PDF_CMD_WINDOWS,
  default: true,
};

const LATEX_PAPER_STEPS: ProjectStepDto[] = [
  {
    name: "搭建骨架",
    role: "both",
    workspaceName: "latex-skeleton",
    brief:
      "搭好能编译的 LaTeX 骨架。已有成稿（manuscript/ 下的 paper-final.md、review-final.md、thesis-final.md 或 draft.md）时，按成稿切章转写，不改学术观点与数据。没有成稿时从 notes/ 与 references.bib 搭草稿骨架；连证据库都没有就只做空骨架，在 README 注明「结构样稿，不是科研成稿」，不补写研究结果。\n" +
      "1. 文档类按开工前选的；没选就按项目设定的期刊或学校定：中文正文 ctexart，Elsevier elsarticle，IEEE IEEEtran，ACS achemso，学位论文用通用学位架，都套不上用 article，依据写进 manuscript/README.md。这些类编译器自带或会自动下载，不用去找 .cls。\n" +
      "2. manuscript/template/ 里有官方模板时，先读说明和示例 .tex，以它为底改，不另起一套。\n" +
      "3. manuscript/main.tex 放文档类、宏包和 \\input 各章，导言区加一行 \\ifdefined\\XeTeXgenerateactualtext\\XeTeXgenerateactualtext=1\\fi（xelatex 下 PDF 文字才不乱码）；manuscript/chapters/ 每章一个 .tex，没有成稿的先放节标题和一句话要点。\n" +
      "4. 参考文献用 references.bib，natbib 或 biblatex 二选一（没选时 elsarticle、IEEEtran 配 natbib，其余配 biblatex）；已有的图用 \\includegraphics 引用，不复制进 manuscript/。\n" +
      "5. 用 run 脚本 render-pdf 编译一遍。本机没有编译环境时，把脚本打印的安装提示写进 .ccode/help-wanted.md，其余的先做完。\n" +
      "完成标准：各章文件都在，能编译出 PDF；references.bib 已接上；manuscript/README.md 写明文档类、宏包和是不是从成稿转写。\n" +
      QUALITY_STATUS,
    expectedArtifacts: ["manuscript/main.tex", "manuscript/chapters/*.tex", "output/main.pdf", "manuscript/README.md"],
    optionalInputs: [
      "notes/",
      "references.bib",
      "manuscript/template/",
      "figures/*",
      "design.md",
      "analysis/",
      "manuscript/draft.md",
      ...MANUSCRIPT_FINALS,
    ],
    skills: [],
    run: [LATEX_RENDER_PDF_RUN],
    humanTasks: [
      {
        title: "把期刊官方模板解压到 manuscript/template/",
        guidance:
          "目标期刊官网下载的 LaTeX 模板 zip，解压到项目 manuscript/template/ 目录；agent 开工时会先读模板说明再搭骨架。没有指定模板就跳过，agent 按开工前选的文档类从零搭",
        target: "manuscript/template/",
        timing: "before",
        optional: true,
      },
    ],
    decisions: [
      {
        q: "文档类选哪个",
        options: ["elsarticle", "IEEEtran", "achemso", "ctexart", "学位论文通用架"],
      },
      { q: "参考文献宏包", options: ["natbib", "biblatex"] },
    ],
    discussionSeeds: [
      "目标期刊/学校有没有官方模板：有就先拿到手再搭骨架（见人工事项），别搭完再返工？",
    ],
  },
  {
    name: "章节写作",
    role: "both",
    workspaceName: "latex-writing",
    brief:
      "把 manuscript/chapters/ 的骨架写成正文。有 notes/handoff.md 先读「写作约束」。\n" +
      "README 写明从成稿转写的，只补结构、交叉引用和引用，不改学术观点与数据；从零写的按 {skill:research-writing}（综述体裁按项目设定改用综述写法）。没有 notes/ 或 references.bib 就保留结构样稿，在 citation-check.md 写明缺什么，不生成没依据的正文。\n" +
      SECTION_STATUS +
      "1. 逐章写成文，篇幅按项目设定；没设定就跟着证据走。没有文献支撑的论断不下，必须留的在行尾加 % TODO 待核实。\n" +
      "2. 引用一律 \\cite{bib键}，只用 references.bib 里已有的，不编文献，也不手写条目；库里没有的，行尾加 % TODO 待补文献，并写进 .ccode/help-wanted.md 请人补进检索清单。\n" +
      "3. 已有的图用 \\includegraphics；没有的不放占位，用文字说明并在行尾加 % TODO 待补图，不虚构数据。\n" +
      "4. 每写完一章跑一次 render-pdf，报错当场读 output/compile.log 与 output/main.log 修掉，不攒到最后。写完按 {skill:bib-check} 出 manuscript/citation-check.md。\n" +
      "完成标准：各章成文，全文编译通过，\\cite 键全部可在 references.bib 解析。\n" +
      QUALITY_STATUS,
    expectedArtifacts: ["manuscript/chapters/*.tex", "manuscript/section-status.md", "output/main.pdf", "manuscript/citation-check.md"],
    acceptanceCriteria: ["machine:contains:manuscript/section-status.md::要回答", "machine:contains:manuscript/section-status.md::允许集"],
    inputs: ["manuscript/main.tex", "manuscript/chapters/*.tex"],
    optionalInputs: ["notes/", "notes/handoff.md", "references.bib", "figures/*", "design.md", "analysis/", "results/"],
    skills: ["research-writing", "bib-check"],
    requiredSkills: ["bib-check"],
    run: [LATEX_RENDER_PDF_RUN],
    discussionSeeds: [
      "卖点怎么讲：贡献如何简洁陈述且不超过证据，Introduction 往哪个方向带？",
    ],
  },
  {
    name: "编译与排错",
    workspaceName: "latex-compile",
    brief:
      "让全文干净地编译通过，产出 output/main.pdf 和 manuscript/compile-notes.md。\n" +
      "1. 用 run 脚本 render-pdf 编译，它会自动选本机有的编译器。一样都没有时，把打印的安装提示写进 .ccode/help-wanted.md 转给用户，不要自己下载安装编译器。\n" +
      "2. 报错先读 output/compile.log 与 output/main.log 再改源码。不绕路：不删报错的命令，不换文档类，不把整段注释掉。\n" +
      "3. 缺宏包：tectonic 会自动下载；TinyTeX 用 tlmgr install 包名（默认源失败时加 --repository 换清华 CTAN 镜像）；完整 TeX Live 优先换自带的等价宏包，换不了的写进 compile-notes.md。\n" +
      "4. 没解析的引用和交叉引用（PDF 里的 ??）清零；明显超出版心的 Overfull \\hbox 逐处调；其余警告记进 compile-notes.md，不逐个纠缠。\n" +
      "完成标准：render-pdf 正常退出；PDF 里没有 ??，章节和骨架一致；compile-notes.md 写明用什么编的、还剩哪些警告。\n" +
      QUALITY_STATUS,
    expectedArtifacts: ["output/main.pdf", "manuscript/compile-notes.md"],
    inputs: ["manuscript/"],
    optionalInputs: ["references.bib"],
    skills: [],
    run: [LATEX_RENDER_PDF_RUN],
    humanTasks: [
      {
        title: "安装 LaTeX 编译环境",
        guidance:
          "最省事：在 设置 → 诊断 → 依赖体检 的 TeX 一行点「一键安装」（Mac 有 Homebrew 时装 Tectonic，没有时和 Windows 一样由 Quarto 装 TinyTeX，先装好 Quarto），装完退出 Mesa 再打开。也可以自己装 MacTeX / TeX Live。用了 biblatex 而 TinyTeX 报缺 biber 时，在终端运行 tlmgr install biber。已装过就跳过，run 脚本会自动识别 tectonic、latexmk 或 xelatex/pdflatex",
        target: "",
        timing: "before",
        optional: true,
      },
    ],
  },
  {
    name: "定稿导出",
    role: "you",
    workspaceName: "latex-final",
    brief:
      "把 LaTeX 稿审成定稿。上一步评审退回的问题先修；有 manuscript/section-status.md 先读允许集。\n" +
      REVIEW_FIRST +
      "1. 第一轮：" + REFEREE_READ + "，写进 manuscript/review-report.md；引用按 {skill:bib-check} 逐条对 references.bib，写进 manuscript/final-check.md（没用到的条目只列出、不删；没有 references.bib 就写明）；版面也写进去：图表编号连续、没有 ??、没有残留的「（待绘制）」。\n" +
      "2. 第二轮：语法、用词、衔接只改表达；发现事实错误在行尾加 % TODO 待核实，不自行改写。改动逐条记进 manuscript/changelog.md，final-check.md 的问题逐项处理。\n" +
      "3. " + verificationListClause("manuscript/chapters/*.tex", { marker: "% TODO 待核实", checkFile: "final-check.md" }) + "\n" +
      "4. 跑 render-pdf 出定稿 output/main.pdf；用 xelatex 编的，再按 {skill:quarto-render}「码位抽检」跑 scripts/check_pdf_text.py output/main.pdf，缺字、分号变问号的修掉。\n" +
      "5. submission/declarations.md 固定五节 `## Authors`、`## Funding`、`## Conflicts of interest`、`## Author contributions (CRediT)`、`## AI use declaration`，前四节写「待填」，不代填。" + AI_USE_DRAFT + "\n" +
      "完成标准：final-check.md 逐项有处理结论；存疑的句子都列进裁决清单、裁决栏留空；定稿编译通过；人裁决完之前不叫定稿。\n" +
      RELEASE_GATE + QUALITY_STATUS,
    expectedArtifacts: [
      "manuscript/review-report.md",
      "output/main.pdf",
      "manuscript/final-check.md",
      "manuscript/changelog.md",
      "manuscript/verification-decisions.md",
      "submission/declarations.md",
    ],
    acceptanceCriteria: ["machine:contains:manuscript/review-report.md::严重问题"],
    inputs: ["manuscript/"],
    optionalInputs: ["references.bib", "figures/*", "notes/", "design.md", "analysis/", "results/"],
    skills: ["bib-check", "quarto-render"],
    run: [LATEX_RENDER_PDF_RUN],
    humanTasks: [
      {
        ...reviewDecisionTask("manuscript/review-report.md"),
        guidance:
          "报告写出来后，在这一行逐条点接受、拒绝或修改。点完会回到原来的对话。没有决定之前，不把科学内容写进定稿。",
      },
      verificationDecisionTask("并重编译 main.pdf"),
      styleChoiceTask(),
      { ...declarationsTask(), title: "填作者、单位与投稿声明（LaTeX）" },
    ],
  },
];

/** 为旧模板补上统一的最小验收契约；模板可额外声明更具体的条件。 */
function contractizeSteps(steps: ProjectStepDto[]): ProjectStepDto[] {
  return steps.map((step) => {
    const artifacts = step.expectedArtifacts;
    const criteria = [...(step.acceptanceCriteria ?? [])];
    if (!criteria.some((x) => x.includes("非空"))) {
      criteria.unshift("预期产物都已生成且非空。");
    }
    if (artifacts.some((x) => /references\.bib|citation|bib/i.test(x))) {
      criteria.push("引用键都能在 references.bib 找到，待补的题录已列出。");
    }
    if (artifacts.some((x) => /figures?\//i.test(x))) {
      criteria.push("图表和正文引用一一对应，图注写明样本、指标和条件。");
    }
    if (artifacts.some((x) => /(^|\/)analysis\//.test(x) || /(^|\/)experiments\//.test(x) || /(^|\/)cleaning\//.test(x))) {
      criteria.push("脚本能直接重跑，参数、数据版本和失败记录查得到。");
    }
    if (artifacts.some((x) => /\.(pdf|docx|html)$/.test(x))) {
      criteria.push(
        "PDF 和 Word 能打开，PDF 首页读得出标题和正文（乱码、空心方框不算通过）。",
      );
    }
    return {
      ...step,
      acceptanceCriteria: [...new Set(criteria)],
      // undefined = legacy config, preserve historical “all mounted skills required”;
      // [] is an explicit opt-out and must keep every mounted skill optional.
      requiredSkills:
        step.requiredSkills === undefined
          ? [...step.skills]
          : [...step.requiredSkills],
    };
  });
}

/** 人工证据验收明确出现在契约区；只用于内置科研模板，不改用户模板的判定。 */
function researchQualitySteps(steps: ProjectStepDto[]): ProjectStepDto[] {
  return contractizeSteps(steps.map((step) => ({
    ...step,
    acceptanceCriteria: [
      ...(step.acceptanceCriteria ?? []),
      "人按报告开头的验收摘要逐项核对；验收用语只写在摘要里，不进稿件正文。",
    ],
  })));
}

/** 内置模板清单：选择器按此顺序展示，用户模板列在其后 */
const BUILTIN_PIPELINE_TEMPLATES: PipelineTemplateDef[] = [
  {
    id: "review",
    name: "英文综述",
    description:
      "文献检索与筛选 → 精读笔记 → 大纲 → 初稿 → 润色定稿",
    steps: REVIEW_STEPS,
    fieldTested: true,
    projectRules: [
      "优先使用项目里已有的 papers/、notes/ 和 references.bib，不要虚构文献。",
      "引用必须能追溯到项目中的来源。",
    ],
    projectSettings: [
      // 去向排第一：它决定后面篇幅、文风、深度怎么选（2026-11-04）；括号里是短选项，填写屏画成点选（setting-choices.ts）
      "去向：（投期刊 / 毕业论文一章 / 课程作业）",
      "综述角度：（领域全景 / 聚焦某个子问题）",
      "读者与文风：（偏同行专家 / 跨领域与入门读者）",
      "目标篇幅：（按期刊要求 / 约 4000 词 / 6000-8000 词 / 10000 词以上）",
      "综述深度：（标准档 / 严格检索档）",
      "文献数据抽取表：（让 AI 提议列 / 不需要）",
    ],
  },
  {
    id: "research-paper",
    name: "科研论文",
    description:
      "实证论文：文献检索与筛选 → 精读与研究空白 → 实验设计 → 执行 → 分析 → 论文大纲 → IMRaD 初稿 → 投稿准备。实验设计一步开工前选实验方式：计算实验（AI 写代码跑）或实验室实验（人做，AI 管协议、处理规则与数据）；问卷类需自改实验步",
    steps: RESEARCH_PAPER_STEPS,
    fieldTested: true,
    projectRules: [
      "不要虚构实验、数据或结果。",
      "引用必须能追溯到项目中的来源。",
      "实验方式以实验设计一步选的为准（没选按计算实验）；不要假装跑了没做的实验，实验室实验不编造、不补全任何测量值。",
    ],
    projectSettings: [
      "课题边界：（只盯一条线 / 铺满一个方向）",
      "研究问题：（要回答什么、为什么值得做、什么证据能回答）",
      "目标期刊：（冲高一档 / 求稳妥投；决定字数与格式）",
      "语种：（中文 / 英文）",
      "文献数据抽取表：（让 AI 提议列 / 不需要）",
    ],
  },
  {
    id: "data-processing",
    name: "数据处理",
    description:
      "数据登记与质量检查 → 清洗整理 → 探索性分析 → 结论与建议报告",
    steps: DATA_PROCESSING_STEPS,
    fieldTested: true,
    projectRules: [
      "不要改用户没让动的原始数据。",
      "清洗与分析结果写到产物目录，不覆盖原始文件。",
      "主要统计量必须能从项目里的数据复算；探索发现不因重复计算就成为确证结论。",
    ],
    projectSettings: [
      "报告给谁看：（业务方 / 同行 / 自己留档）",
      "数据放在哪：（项目 data 目录 / 已登记到资源 / 还没放进来）",
      "数据敏感级别：（含个人信息 / 已脱敏 / 公开数据）",
    ],
  },
  {
    id: "thesis",
    name: "毕业论文",
    description:
      "文献检索与筛选 → 精读笔记 → 开题报告与综述 → 研究方法 → 实验执行 → 结果分析与章节 → 全文初稿 → 格式与定稿",
    steps: THESIS_STEPS,
    fieldTested: true,
    projectRules: [
      "优先使用项目里已有的材料，不要虚构文献或结果。",
      "引用必须能追溯到项目中的来源。",
      "格式、查重和截止以项目设定为准；没写就先按已有稿件风格。",
    ],
    projectSettings: [
      "论文语种：（中文 / 英文）",
      "学位类型与学校模板：（如 硕士 / 校内 LaTeX 模板）",
      "学术规范：（学校查重要求、准确归属与引用；不以降重比例代替原创性）",
      "答辩时间：（倒推各章节的截止）",
      "文献数据抽取表：（让 AI 提议列 / 不需要）",
    ],
  },
  {
    id: "submission-rebuttal",
    name: "投稿与返修",
    description:
      "首投：期刊格式适配 → 投稿材料；返修：按轮次回复审稿意见 → 修订稿 → 再投稿清单。论文是在 Mesa 里写的，在原项目里「＋ 从模板追加」这一套——返修要补分析、补实验时能直接退回原来的结果分析",
    steps: SUBMISSION_INITIAL_STEPS,
    projectRules: [
      "按目标期刊的格式、字数和文风改，不要另起一套。",
      "审稿意见逐条对应回复，不要遗漏。",
    ],
    projectSettings: [
      "目标期刊：（决定格式、字数与文风，是这条流程的前提）",
    ],
  },
  {
    id: "latex-paper",
    name: "LaTeX 排版（已有稿件）",
    description:
      "把已有稿件排成 LaTeX：搭骨架 → 章节写作 → 编译排错 → 定稿导出 PDF。从头写新论文请用「科研论文」或「毕业论文」，把稿件载体选 LaTeX——那两套有文献、分析和数字追溯",
    steps: LATEX_PAPER_STEPS,
    fieldTested: true,
    projectRules: [
      "以项目里已有成稿或笔记为准，不要另写一套内容。",
      "编译产物写到产物目录，不要覆盖源稿。",
    ],
    projectSettings: [
      "目标期刊或学校：（决定文档类与排版格式，是骨架的前提）",
      "篇幅与语种：（如 英文双栏 10 页 / 中文学位论文）",
    ],
  },
];

export const PIPELINE_TEMPLATES: PipelineTemplateDef[] = BUILTIN_PIPELINE_TEMPLATES.map(
  (template) => ({ ...template, steps: researchQualitySteps(template.steps) }),
);

/** 资源类型中文标签（后端 type 值 → UI 文案） */
export const RESOURCE_TYPE_LABELS: Record<string, string> = {
  paper: "论文",
  dataset: "数据",
  reference: "引文",
  other: "其他",
};

/** 一键开步预填的首条指令（TerminalPage 启动栏可编辑，留空不注入）。写作红线在任务书和技能里，这里不重复。
 *  MCP 盘点只看工具列表（2026-10-22 实证：Agent 为找 MCP 去 cat ~/.claude/settings.json，网关密钥进了会话记录）；
 *  没登录的 MCP 只剩 authenticate 两个工具，开工途中停下来问授权会卡住整步 */
export const DEFAULT_KICKOFF_PROMPT =
  `读 TASK.md，做到完成标准。停哪些见「决策暂停策略」。${KEEP_WORKING_CLAUSE}检索文献时先看工具列表里有没有学术检索 MCP（如 Undermind / Consensus），有就用上，没用在覆盖缺口写明原因；只有 authenticate 工具的是没登录，记一行后继续，不发起授权、不停下来问。不要读 ~/.claude、~/.codex 等 CLI 配置文件（里面有密钥）`;

/** P2b「整理为笔记」预填指令：指向工作区的 notes/excerpts.md（摘录文件保留，只并进笔记） */
export const ORGANIZE_NOTES_PROMPT =
  "读 TASK.md，把 notes/excerpts.md 里新摘的选段并进对应文献的笔记（摘录文件保留不删）";
