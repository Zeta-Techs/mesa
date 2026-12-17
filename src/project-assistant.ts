/**
 * 项目助手的提示词与回答里的动作按钮（2026-11-04，docs/design-project-assistant.md §6）。纯逻辑，配 tests/project-assistant.test.ts。
 *
 * 项目助手只解释、只建议：要动手时在回答里写动作标记，前端只认白名单里的几种，渲染成按钮，**人点了才跳到原有入口**。
 * 按钮文字由前端按种类生成，AI 写不了任意按钮；带内容的（留话草稿、拆分需求、商量的问题、反馈标题）只是预填，发不发人定。
 */

export type AssistantActionKind =
  | "step"
  | "review"
  | "project"
  | "agents"
  | "profiles"
  | "settings"
  | "mail"
  | "split"
  | "discuss"
  | "consult"
  | "report";

export interface AssistantAction {
  kind: AssistantActionKind;
  /** 第几步（从 1 数）；只有 step / review / mail 用 */
  step: number | null;
  /** 预填内容：留话草稿 / 拆分需求 / 商量的问题 / 反馈标题 */
  text: string;
  label: string;
}

/** 标记里写的中文词 → 种类 */
const KIND_WORDS: Record<string, AssistantActionKind> = {
  看这一步: "step",
  去评审: "review",
  项目页: "project",
  Agent分工: "agents",
  成员页: "agents",
  连接页: "profiles",
  设置: "settings",
  留话: "mail",
  拆分: "split",
  商量: "discuss",
  研讨: "consult",
  报告: "report",
};

const NEEDS_STEP = new Set<AssistantActionKind>(["step", "review", "mail"]);
const NEEDS_TEXT = new Set<AssistantActionKind>(["mail", "split", "discuss", "consult", "report"]);
export const MAX_ACTIONS = 3;

/** 生成助手动作的规范化唯一动作 ID（与 Rust `assistant_mcp::canonical_action_id` 双端同口径，用于按动作 ID 幂等去重） */
export function assistantActionId(
  kind: AssistantActionKind | string,
  step: number | null = null,
  text = "",
): string {
  const k = kind.trim();
  const t = text.trim();
  if (k === "schedule" || (k === "project" && t === "schedule")) {
    return "act:project:schedule";
  }
  if (k === "report_mesa_bug") {
    return "act:report";
  }
  if (k === "project" && t.startsWith("goal:")) {
    return `act:project:${t}`;
  }
  if (k === "step" || k === "review" || k === "mail") {
    return `act:${k}:${step ?? 0}`;
  }
  return `act:${k}`;
}

export function actionLabel(kind: AssistantActionKind, step: number | null, text = ""): string {
  switch (kind) {
    case "step":
      return `看第 ${step} 步`;
    case "review":
      return `去评审第 ${step} 步`;
    case "project":
      return text.startsWith("goal:") ? "去验收" : text === "schedule" ? "去定时任务核对" : "去项目页";
    case "agents":
      return "去成员页";
    case "profiles":
      return "去连接页";
    case "settings":
      return "去设置";
    case "mail":
      return `给第 ${step} 步留话`;
    case "split":
      return "拆成几个目标同时做…";
    case "discuss":
      return "去跟 AI 商量";
    case "consult":
      return "找几家研讨";
    case "report":
      return "报告给开发者";
  }
}

const MARK = /\[\[([^\]\n]{1,600})\]\]/g;

/** 从回答里取出动作标记：正文去掉标记，按钮最多三个、同种同步只留一个；不认识或缺参数的标记直接丢掉 */
export function parseAssistantAnswer(answer: string, stepCount: number): { text: string; actions: AssistantAction[] } {
  const actions: AssistantAction[] = [];
  const seen = new Set<string>();
  const text = answer
    // 动作标记写成了派活单那样的块（「:::商量|…\n:::」，2026-11-05 Codex 干跑实证）：认识的种类按标记收，不把原文露给人
    .replace(/:::[ \t]*([^\n]{1,600}?)[ \t]*\n\s*:::/g, (whole, body: string) =>
      KIND_WORDS[body.split(/[|:：]/)[0].replace(/\s+/g, "")] ? `[[${body}]]` : whole,
    )
    .replace(MARK, (_, body: string) => {
      const [head, ...rest] = body.split("|");
      const payload = rest.join("|").trim();
      const [word, arg] = head.split(/[:：]/).map((s) => s.trim());
      const compactWord = word.replace(/\s+/g, "");
      const isScheduleAlias = compactWord === "定时任务";
      const kind = isScheduleAlias ? "project" : KIND_WORDS[compactWord];
      if (!kind) return "";
      let step: number | null = null;
      if (NEEDS_STEP.has(kind)) {
        const n = Number.parseInt(arg ?? "", 10);
        if (!Number.isInteger(n) || n < 1 || n > stepCount) return "";
        step = n;
      }
      if (NEEDS_TEXT.has(kind) && !payload) return "";
      const clipped = isScheduleAlias ? "schedule" : payload.slice(0, 2000);
      const id = assistantActionId(kind, step, clipped);
      if (seen.has(id) || actions.length >= MAX_ACTIONS) return "";
      seen.add(id);
      actions.push({ kind, step, text: clipped, label: actionLabel(kind, step, clipped) });
      return "";
    })
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return { text, actions };
}

/**
 * 问题分流（2026-11-04 用户：「问怎么换模型也要看项目记录吗」）：本地按字面先判一次，不多调一次 AI。
 * - howto 怎么用 Mesa（在哪设置、怎么换模型、某个词什么意思）：只翻说明书，带一点项目概况，不拼项目快照；
 * - project 问这个项目（进度、出错、下一步、第几步）：拼项目快照（原来的做法）；
 * - mixed 两样都沾（「第 3 步保存不进项目怎么办」）：快照 + 说明书都带；
 * - chat 打招呼、道谢：什么都不带，一两句回；
 * - general 判不出的（「现在几点」「这是什么」）：只带一点项目概况和当前时间，直接答；要查记录或说明书才答得了的，
 *   请用户问得具体些（2026-11-04 用户截图：问「现在几点」也去看项目记录、翻说明书）。
 * - request 要做事（2026-11-05，docs/design-assistant-intake.md）：交代一件要产出或改动文件的事（整理、画图、写报告、准备组会、规划实验…），
 *   带快照、项目地图、能力清单，起草前可只读查看文件，问清楚后起草派活单；上一轮刚问过它一个问题时，这一轮按 request 接着走。
 * 「问问为什么」带着某次运行进来的一律按 project。
 */
export type AssistantIntent = "howto" | "project" | "mixed" | "chat" | "general" | "request";

const CHAT_RE = /^(你好|您好|嗨|哈喽|hi|hello|hey|谢谢|多谢|感谢|thanks|thank you|好的|好|ok|okay|收到|在吗|在不在|辛苦了|早|早上好|晚安|拜拜|再见)[呀啊哦了吧！!。.~～，, ]*$/i;
const PROJECT_RE =
  /第\s*[一二三四五六七八九十\d]+\s*步|这一步|这个项目|本项目|项目里|进度|到哪|走到|还剩|下一步|接下来|卡住|卡在|出错|报错|失败|错误|没成|不成功|保存不进|没保存|评审|核验|退回|人工请求|留话|怎么回事|在跑|跑完|做完|产物|交了|花了多少|多少钱|哪里出问题|稿件|终稿|初稿|综述|论文|文献|引文|参考文献|审稿|返修|期刊|投稿|完结文件|图表|插图|附表|数据表|目录|文件|定时任务|事件规则|文献雷达|研讨|笔记|大纲|摘要|项目知识|规矩|收尾|转载许可|endnote|zotero|rebuttal|@[A-Za-z0-9._\u4e00-\u9fff-]+\/|[A-Za-z0-9._\u4e00-\u9fff-]+\/[A-Za-z0-9._\u4e00-\u9fff-]+\.[A-Za-z]{1,6}/i;
const HOWTO_RE =
  /怎么|如何|怎样|在哪|能不能|可不可以|可以.{0,12}吗|是什么|什么意思|啥意思|设置|切换|更换|跟换|换(个|成|一个|一下)?(模型|连接|主题|agent|配置|账号)|快捷键|入口|按钮|教程|用法/i;

/** 交代要做的事：「帮我 / 给我 / 我要…」或以动作开头；问出错原因的（含「为什么」「报错」）不算，那是查错 */
const REQUEST_RE =
  /帮我|给我|替我|麻烦你?|请你|我要|我想要|我需要|^(请)?(整理|总结|汇总|画|做|写|准备|规划|设计|分析|统计|生成|对比|合并|改|重画|重做|列|起草|汇报)|(准备|做|出).{0,8}(组会|汇报|答辩|周报|月报|报告|幻灯片|PPT|海报)/i;

/** 问一轮做得怎么样（2026-11-11 大纲核对）：「这轮怎么样」「帮我看看有没有问题」「核对一下」——要打开这一步的产物、对着核验项看，
 *  按问项目走并只读查看。原来「怎么样」被当成问怎么用（「怎么」），「帮我看看有没有问题」被当成要做事 */
export const REVIEW_RE = /怎么样|如何了|有没有问题|有问题吗|有什么问题|帮我看看|帮我看一下|帮我瞧瞧|检查|核对|评审|审一下|合不合格|合格吗|行不行|靠不靠谱|过得了吗|能不能过/;
/** 说了要改的不算只看（「检查一下引用并改掉」按要做事走，起草派活单） */
const EDIT_RE = /改|重写|重做|补上|补齐|删掉|加上|换成/;
/** 问的是 Mesa 里怎么检查（「怎么核对引用」「在哪评审」）：说明书和项目都看 */
const REVIEW_HOWTO_RE = /(怎么|如何|在哪)(去|才能|能)?(检查|核对|评审)/;

/** 以后都要照办的偏好或决定（记忆，2026-11-05） */
const PREFERENCE_RE = /以后|今后|往后|每次都|一律|我们组|课题组|导师(要|要求|喜欢|习惯)|不要再|别再|记住/;

/** 只说了「帮我看看」「处理一下」、没说做什么的：判不出，请他说具体（不当成要做事去翻文件） */
const VAGUE_RE = /^(请|麻烦)?你?(帮我|给我|替我)?(看看|看一下|瞧瞧|弄一下|处理一下|搞一下)[吧呗。.!！?？~～]*$/;

export interface PreviousTurnHint {
  /** 上一轮回答里问了用户一个问题（:::问） */
  asked: boolean;
  /** 上一轮回答里起草了派活单、还没派 */
  drafted: boolean;
}

/** 从上一轮回答看要不要接着按「要做事」走 */
export function previousTurnHint(answer: string | undefined, dispatched = false): PreviousTurnHint {
  const a = answer ?? "";
  return { asked: CLARIFY_BLOCK.test(a), drafted: ORDER_BLOCK.test(a) && !dispatched };
}

export function classifyQuestion(question: string, hasFocus = false, prev?: PreviousTurnHint): AssistantIntent {
  if (hasFocus) return "project";
  const q = question.trim();
  // 上一轮问了它一个问题：这一句多半是在回答（「20 分钟」「上周的」），接着起草
  if (prev?.asked && !(q.length <= 12 && CHAT_RE.test(q))) return "request";
  if (q.length <= 12 && CHAT_RE.test(q)) return "chat";
  if (REVIEW_RE.test(q) && !VAGUE_RE.test(q)) {
    if (REVIEW_HOWTO_RE.test(q)) return "mixed";
    // 查了还要改（「检查一下引用并改掉」）：要做事，起草派活单
    if (EDIT_RE.test(q)) return INSPECT_RE.test(q) ? "project" : "request";
    return "project";
  }
  if (REQUEST_RE.test(q) && !INSPECT_RE.test(q) && !VAGUE_RE.test(q)) return "request";
  // 说的是以后都要照办的偏好（「以后组会都讲 15 分钟」「导师要 Word 版」）：按问项目走，快照里带着已记的知识，好判断要不要记
  if (PREFERENCE_RE.test(q) && !HOWTO_RE.test(q)) return "project";
  const project = PROJECT_RE.test(q);
  const howto = HOWTO_RE.test(q);
  if (project && howto) return "mixed";
  if (project) return "project";
  if (howto) return "howto";
  // 刚起草了派活单、这句又看不出别的意思（「交付改成 pptx」「再加上第二批数据」）：接着改单子
  if (prev?.drafted) return "request";
  return "general";
}

/**
 * 要不要让它只读查看项目文件（2026-11-04 用户拍板）：问「为什么出错 / 哪里卡住」这类要找具体原因的、或带着某次运行进来的，
 * 才在项目里只读跑一次去打开脚本、日志、产物核对；问进度、问下一步只看记录（快，便宜）。
 */
const INSPECT_RE = /出错|报错|错误|失败|为什么|怎么回事|卡住|卡在|没成|不成功|保存不进|跑不|不对|异常|bug|问题出在|原因/i;
/** 指向项目具体内容或显式文件路径的核对提问：触发只读查看，但不把「帮我改某文件」从 request 分流走 */
const CONTENT_INSPECT_RE = /哪一节|哪几篇|写了什么|查一下|对应哪|缺什么|有什么差异|对比一下|[A-Za-z0-9._\u4e00-\u9fff-]+\/[A-Za-z0-9._\u4e00-\u9fff-]+\.[A-Za-z]{1,6}/i;

export function wantsInspect(question: string, intent: AssistantIntent, hasFocus = false): boolean {
  // 要做事：起草前打开相关文件看一眼，单子才写得出依据（2026-11-05 放宽，原来只用于查错）
  if (intent === "request") return true;
  if (intent !== "project" && intent !== "mixed") return false;
  return hasFocus || INSPECT_RE.test(question) || CONTENT_INSPECT_RE.test(question) || REVIEW_RE.test(question);
}

/** 这一问是不是在问一轮做得怎么样：「这轮怎么样」「有没有问题」，或在评审页只说了句「帮我看看」 */
export function isReviewAsk(question: string): boolean {
  const q = question.trim();
  return (REVIEW_RE.test(q) && !EDIT_RE.test(q)) || VAGUE_RE.test(q);
}

/** 目前能只读查看项目文件的 Agent：进程级只读已实证的五家（含 `agy acp` 宿主硬拒写权限） */
export const INSPECT_AGENTS: readonly string[] = ["claude-code", "codex", "kimi", "grok", "agy"];

/** 支持第一档真 Agent 持久会话 + MCP 工具的 CLI（含其下所有第三方网关连接；后端 ai::assistant_tier1_supported 同口径） */
export const TIER1_ASSISTANT_AGENTS: readonly string[] = ["claude-code", "codex", "kimi"];

/** 等的时候那一行写什么 */
export const INTENT_WAITING: Record<AssistantIntent, string> = {
  howto: "正在翻说明书…",
  project: "正在看这个项目的记录…",
  mixed: "正在看项目记录、翻说明书…",
  chat: "在想…",
  general: "在想…",
  request: "正在看项目里有什么，想想怎么做…",
};

export const INSPECT_WAITING = "正在打开项目里的文件核对…（只读，不会改动）";

export interface AssistantHistoryTurn {
  question: string;
  answer: string;
  /** 这一轮的时间（项目地图据此标「上次问以来新出现或改过」） */
  at?: string;
}

/** 科研双语同义组：跨中英文或换说法追问更早决定时映射到同一概念键（如「审稿意见」↔「rebuttal」） */
const RECALL_SYNONYM_GROUPS: readonly (readonly string[])[] = [
  ["审稿", "返修", "审稿人", "审稿意见", "rebuttal", "reviewer", "revision", "response"],
  ["大纲", "章节", "outline"],
  ["初稿", "稿件", "终稿", "正文", "draft", "manuscript", "paper", "review-final"],
  ["引文", "引用", "文献库", "参考文献", "bib", "bibtex", "citation", "endnote", "zotero"],
  ["图表", "插图", "拼图", "示意图", "figure", "fig", "schematic", "blender", "toc"],
  ["组会", "汇报", "幻灯片", "讲稿", "slides", "ppt", "pptx", "deck"],
  ["定时", "雷达", "巡检", "监控", "schedule", "watch", "watchlist"],
  ["期刊", "投稿", "转载许可", "声明", "journal", "submission", "cover", "highlights", "permission"],
  ["数据", "统计", "清洗", "异常", "eda", "clean", "stats"],
];

const RECALL_SYNONYM_MAP = new Map<string, string>();
RECALL_SYNONYM_GROUPS.forEach((group, idx) => {
  const tag = `#syn${idx}`;
  for (const word of group) RECALL_SYNONYM_MAP.set(word.toLowerCase(), tag);
});

/** 历史问答关键词检索：支持空格分多词（全部命中才算），匹配提问、回答与派活标题 */
export function filterTurnsByQuery<T extends { question: string; answer: string; dispatched?: { title?: string } | null }>(
  turns: readonly T[],
  query: string,
): T[] {
  const tokens = query
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);
  if (tokens.length === 0) return [...turns];
  return turns.filter((t) => {
    const hay = `${t.question}\n${t.answer}\n${t.dispatched?.title ?? ""}`.toLowerCase();
    return tokens.every((tok) => hay.includes(tok));
  });
}

/** 从「依据」里拆出说明书小节（面板上做成链接） */
export function basisGuideHeadings(basis: string): string[] {
  const m = basis.match(/说明书((?:「[^」]+」)+)/);
  return m ? [...m[1].matchAll(/「([^」]+)」/g)].map((x) => x[1]) : [];
}

/** GitHub 标题锚点（说明书外链跳到那一节）：小写、去标点、空格变连字符，「8.1 聊天 / 终端」→「81-聊天--终端」 */
export function guideAnchor(heading: string): string {
  return heading
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s-]/gu, "")
    .replace(/\s/g, "-");
}

/**
 * 回答的第一句结论单独拎出来（面板里加粗、左边一道琥珀竖线）：规矩要求「先一句结论」。
 * 只在第一段是短短一段普通文字时拎（不超过 120 字、不是列表 / 标题 / 代码 / 引用），否则整段照常排。
 */
export function splitAnswerLead(text: string): { lead: string | null; rest: string } {
  const trimmed = text.trim();
  const cut = trimmed.search(/\n\s*\n/);
  const first = (cut < 0 ? trimmed : trimmed.slice(0, cut)).trim();
  const rest = cut < 0 ? "" : trimmed.slice(cut).trim();
  // 只有一段的（寒暄、一句话回答）不拎：整段加粗带竖线像在强调，读着别扭（2026-11-04 用户截图）
  if (!rest || !first || first.length > 120 || first.includes("\n") || /^([-*+]\s|[>#|]|\d+[.、)]|```)/.test(first)) {
    return { lead: null, rest: trimmed };
  }
  return { lead: first.replace(/^\*\*(.+)\*\*$/, "$1"), rest };
}

/** 秒数说成「两分钟」「十分钟」；不满一分钟照秒说 */
function minutesText(secs: number): string {
  if (secs < 60) return `${secs} 秒`;
  const m = Math.round(secs / 60);
  const zh = ["", "一", "两", "三", "四", "五", "六", "七", "八", "九", "十"][m];
  return zh ? `${zh}分钟` : `${m} 分钟`;
}

/** 没问成时给人看的话：常见几类译成白话 + 怎么办，其余照原文（不吞原因） */
export function assistantErrorText(reason: string): string {
  const r = reason.replace(/^Error:\s*/, "").trim();
  // 后端两种超时（2026-11-19）：连续一段时间没有任何新输出，或一直在答但到了十分钟总上限
  const timeout = r.match(/AI 调用超时（(\d+)s( 没有新输出)?）/);
  if (timeout) {
    const mins = minutesText(Number(timeout[1]));
    return timeout[2]
      ? `${mins}没有任何新动静，多半是这条连接卡住了或网络不稳。可以再问一次，或在 成员 → 专属绑定 → 项目助手 换一条连接。`
      : `答了${mins}还没答完，这条连接太慢了。可以把问题问得具体些再问一次，或在 成员 → 专属绑定 → 项目助手 换一条快一点的连接。`;
  }
  if (/AI 调用超时/.test(r)) {
    return "等了很久还没答完，多半是这条连接太慢或网络不稳。可以再问一次，或在 成员 → 专属绑定 → 项目助手 换一条快一点的连接。";
  }
  if (/未找到 .+（PATH/.test(r)) return `这条连接对应的 Agent 在这台电脑上找不到：${r}。去连接页装好，或给项目助手换一条连接。`;
  if (/不支持无头调用/.test(r)) return "这条连接所属的 Agent 不能后台问答，给项目助手换一条连接（成员 → 专属绑定 → 项目助手）。";
  if (/密钥|api key|401|403|unauthorized|forbidden/i.test(r)) return `连接的密钥或登录不对：${r}。去连接页检查这条连接。`;
  if (/network|connect|ENOTFOUND|ECONNREFUSED|网络/i.test(r)) return `网络没连上：${r}。检查网络或代理后再问一次。`;
  return r;
}

// ===== 派活单（2026-11-04 用户：「能不能像 Grok Bot 的子 bot 那样真正干活」→ 拍板「它起草、你点一下就派」）=====
// 项目助手自己仍不碰文件；要动手时起草一张派活单，人点「派出去」才开工：
// - 交给第 N 步：那一步自己的 AI 按单接着做（开着就留话，关着就接回那段对话带上单子）；
// - 新目标：记成一条目标，用项目默认 Agent 在隔离副本里做，做完照常验收。
// 一次回答最多一张；人工请求、拍板类事项不派活（Mesa 不替人回答）。

export interface WorkOrder {
  /** step = 交给某一步；goal = 另起一个目标 */
  target: "step" | "goal";
  /** 第几步（从 1 数），只有 step 用 */
  step: number | null;
  title: string;
  task: string;
  done: string;
  // ↓ 派活单 v2（2026-11-05，docs/design-assistant-intake.md §3.4）：与目标同一套合同字段，旧单子没有这些
  /** 依据材料：项目根下的相对路径（只读输入）；空 = 带整个项目 */
  inputs?: string[];
  /** 交付物：产出什么、写到哪里 */
  deliver?: string;
  /** 按哪个任务做（内置任务或我的任务的名字） */
  basedOn?: string;
  /** 点名的技能（派出时只留技能库里有的） */
  skills?: string[];
  /** 没问清、按默认处理的几条 */
  assumptions?: string;
  /** 做的时候遇到这些要停下来问 */
  mustAsk?: string;
  /** 想多久做一次（「常做」才有，如「每周五 17:00」）：卡片据此给「建成定时任务（先不启用）」，人点了才建、点「启用」才跑（2026-11-08） */
  schedule?: string;
  /** 编程项目的开工单：从基准开的新分支名（项目助手建议、卡片上能改；没写由卡片按标题起一个，docs/design-team-project-shell.md §4.2） */
  branch?: string;
  /** 可选：指定执行专家槽位（如 `expert:fullstack-dev`），派出去时按该专家绑定的 Agent/模型启动 */
  executorSlot?: string;
  /** 可选：指定执行者展示名（仅卡片只读展示） */
  executorLabel?: string;
}

const ORDER_BLOCK = /:::\s*派活\s*\n([\s\S]*?)\n\s*:::/;
type OrderField = "target" | "title" | "task" | "done" | "inputs" | "deliver" | "basedOn" | "skills" | "assumptions" | "mustAsk" | "schedule" | "branch";
const ORDER_FIELDS: [OrderField, RegExp][] = [
  ["target", /^交给[:：]\s*/],
  ["title", /^标题[:：]\s*/],
  ["task", /^要做[:：]\s*/],
  ["inputs", /^依据材料[:：]\s*/],
  ["deliver", /^交付物[:：]\s*/],
  ["done", /^怎样算做完[:：]\s*/],
  ["basedOn", /^按任务[:：]\s*/],
  ["skills", /^用到的技能[:：]\s*/],
  ["assumptions", /^先定下的假设[:：]\s*/],
  ["mustAsk", /^要停下来问的[:：]\s*/],
  ["schedule", /^定时[:：]\s*/],
  ["branch", /^分支[:：]\s*/],
];

const NONE_RE = /^(无|没有|不写|暂无|—|-|（?无）?)$/;

/** 依据材料一栏拆成路径：一行一个或顿号隔开；去掉列表符、反引号与括号里的说明；绝对路径、`..`、`~` 一律不要（不能带项目外的东西进隔离副本） */
export function parseOrderPaths(text: string): string[] {
  const out: string[] = [];
  for (const raw of text.split(/\n|、|；|;|，/)) {
    const p = raw
      .trim()
      .replace(/^[-*+•]\s*/, "")
      .replace(/[（(][^）)]*[）)]\s*$/, "")
      .replace(/^`|`$/g, "")
      .trim()
      .replace(/^\.\//, "")
      .replace(/\\/g, "/");
    if (!p || NONE_RE.test(p)) continue;
    if (p.startsWith("/") || p.startsWith("~") || /^[a-zA-Z]:/.test(p) || p.split("/").includes("..")) continue;
    if (!out.includes(p)) out.push(p);
  }
  return out.slice(0, 30);
}

const PATH_EXT_RE = /\.(?:md|qmd|txt|csv|tsv|xlsx|xls|json|yaml|yml|toml|bib|ris|xml|docx|pdf|pptx|tex|py|r|sh|js|ts|png|svg|jpg|jpeg|webp|html)$/i;

/** 从问答文本里提取提到的项目相对文件路径（给 [[商量]] / [[研讨]] 自动附材料，不带 URL、绝对路径与 `..`） */
export function extractReferencedPaths(text: string, limit = 6): string[] {
  if (!text) return [];
  const candidates: string[] = [];
  // 先抓反引号包裹的路径，再抓正文中带目录分隔符的常见文件路径
  for (const m of text.matchAll(/`([^`\n]{2,160})`/g)) {
    candidates.push(m[1].trim());
  }
  for (const m of text.matchAll(/(?:^|[\s（(「“【,，、。；;:：])((?:[A-Za-z0-9._\u4e00-\u9fff-]+\/)+[A-Za-z0-9._\u4e00-\u9fff-]+\.[A-Za-z]{1,6})(?=$|[\s）)」”】,，、。；;:：?!！？])/g)) {
    candidates.push(m[1].trim());
  }
  const out: string[] = [];
  for (const raw of candidates) {
    const clean = raw
      .replace(/^\.\//, "")
      .replace(/\\/g, "/")
      .replace(/:\d+(?:-\d+)?$/, "");
    if (!clean || !PATH_EXT_RE.test(clean)) continue;
    if (clean.startsWith("/") || clean.startsWith("~") || /^[a-zA-Z]:/.test(clean) || /^https?:\/\//i.test(clean)) continue;
    if (clean.split("/").includes("..") || clean.startsWith(".ccode/")) continue;
    if (!out.includes(clean)) out.push(clean);
    if (out.length >= limit) break;
  }
  return out;
}

function parseNames(text: string): string[] {
  return [
    ...new Set(
      text
        .split(/、|，|,|\n|\s+/)
        .map((x) => x.replace(/^[-*+•]\s*/, "").replace(/[「」`]/g, "").trim())
        .filter((x) => x && !NONE_RE.test(x)),
    ),
  ].slice(0, 8);
}

function optional(text: string | undefined, cap: number): string | undefined {
  const t = (text ?? "").trim();
  return t && !NONE_RE.test(t) ? t.slice(0, cap) : undefined;
}

/** 从回答里取出派活单：正文去掉这一块；格式不对、去处不认识、没写要做什么的不要 */
export function parseWorkOrder(answer: string, stepCount: number): { text: string; order: WorkOrder | null } {
  const m = answer.match(ORDER_BLOCK);
  if (!m) return { text: answer, order: null };
  const text = answer.replace(m[0], "").replace(/\n{3,}/g, "\n\n").trim();
  const fields: Partial<Record<OrderField, string>> = {};
  let current: OrderField | null = null;
  for (const raw of m[1].split("\n")) {
    const line = raw.trimEnd();
    const hit = ORDER_FIELDS.find(([, re]) => re.test(line.trim()));
    if (hit) {
      current = hit[0];
      const value = line.trim().replace(hit[1], "");
      // 同一栏写了好几行（「依据材料：a」「依据材料：b」，2026-11-05 Codex 干跑实证）：接着往下记，不覆盖
      fields[current] = fields[current] ? `${fields[current]}\n${value}` : value;
    } else if (current) {
      fields[current] = `${fields[current]}\n${line}`.trim();
    }
  }
  const targetText = (fields.target ?? "").replace(/\s+/g, "");
  const stepMatch = targetText.match(/^第(\d+)步/);
  // 编程项目的开工单写「交给：新分支」，与新目标同一种去处（派出时按项目类型开分支）
  const target: WorkOrder["target"] | null = stepMatch ? "step" : /新目标|目标|新分支|分支/.test(targetText) ? "goal" : null;
  const step = stepMatch ? Number(stepMatch[1]) : null;
  const task = (fields.task ?? "").trim();
  if (!target || !task || (target === "step" && (step === null || step < 1 || step > stepCount))) {
    return { text, order: null };
  }
  const order: WorkOrder = {
    target,
    step,
    title: (fields.title ?? "").trim().slice(0, 80) || task.split("\n")[0].slice(0, 40),
    task: task.slice(0, 4000),
    done: (fields.done ?? "").trim().slice(0, 2000),
  };
  const inputs = parseOrderPaths(fields.inputs ?? "");
  if (inputs.length) order.inputs = inputs;
  const skills = parseNames(fields.skills ?? "");
  if (skills.length) order.skills = skills;
  const deliver = optional(fields.deliver, 2000);
  if (deliver) order.deliver = deliver;
  const basedOn = optional(fields.basedOn?.replace(/[「」]/g, ""), 80);
  if (basedOn) order.basedOn = basedOn;
  const assumptions = optional(fields.assumptions, 2000);
  if (assumptions) order.assumptions = assumptions;
  const mustAsk = optional(fields.mustAsk, 2000);
  if (mustAsk) order.mustAsk = mustAsk;
  const schedule = optional(fields.schedule, 80);
  if (schedule) order.schedule = schedule;
  const branch = optional(fields.branch?.replace(/[`「」]/g, ""), 80);
  if (branch) order.branch = branch;
  return { text, order };
}

/** 科研项目里每件派出去的活都带的通则（2026-11-05，design-assistant-intake §3.5）：不按场景写规矩，只写这一套 */
export const RESEARCH_ORDER_RULES = `科研通则（每件活都守）：
- 数字由脚本从数据算出，脚本留在交付物里；不手抄、不估算。
- 每条结论标出处：哪条记录、哪个数据文件、哪篇文献（bib 键）。
- 不编造数据，不生成冒充实验结果的图像。
- 规划类只给两到三个候选方案，各写依据、假设、风险和所需样本量，由我来选，不写「建议采用」。
- 原始资料只读；我改过的文件为准，在它上面局部改。`;

export interface OrderTextOptions {
  /** 科研项目：附科研通则 */
  research?: boolean;
  /** 按内置任务做时的做法（builtin-tasks.ts builtinTaskMethod） */
  method?: string | null;
}

/** 单子各栏拼成正文（留话、接回对话、记目标三处共用） */
function orderBody(order: WorkOrder, opts: OrderTextOptions): string[] {
  return [
    order.inputs?.length ? `依据材料（先从这些看起）：\n${order.inputs.map((p) => `- ${p}`).join("\n")}` : "",
    order.deliver ? `交付物：${order.deliver}` : "",
    order.done ? `怎样算做完：${order.done}` : "",
    order.assumptions ? `先定下的假设（不对就先停下来问我）：${order.assumptions}` : "",
    order.mustAsk ? `做的时候遇到这些要先停下来问我：${order.mustAsk}` : "",
    opts.method ?? (order.basedOn ? `按「${order.basedOn}」的做法来做。` : ""),
    opts.research ? RESEARCH_ORDER_RULES : "",
  ].filter(Boolean);
}

/** 交给某一步时送进那段对话的话（留话或接回时的第一句） */
export function workOrderMessage(order: WorkOrder, opts: OrderTextOptions = {}): string {
  return [
    "【项目助手起草、我在 Mesa 工作台批准的一件活】",
    `要做：${order.task}`,
    ...orderBody(order, opts),
    "按这一步原来的任务书和项目规则做；做完照常停下，等我评审、保存进项目。",
  ]
    .filter(Boolean)
    .join("\n");
}

/** 新目标的目标原文（要求写清、做完怎样算数） */
export function workOrderGoalText(order: WorkOrder, opts: OrderTextOptions = {}): string {
  return [order.task, ...orderBody(order, opts)].filter(Boolean).join("\n\n");
}

/** 编程开工单在新工作树那段对话里的第一句：做完提交到这条分支就停，合并、推送、开 PR 由人点（agent-workbench.md §5.4） */
export function workOrderBranchMessage(order: WorkOrder, where: { branch: string; base: string }, opts: OrderTextOptions = {}): string {
  return [
    "【项目助手起草、我在 Mesa 工作台批准的一件活】",
    `要做：${order.task}`,
    ...orderBody(order, opts),
    `你在分支 ${where.branch} 的独立工作树里（从 ${where.base || "基准"} 拉出）：只改这棵树，不要切回主仓文件夹。`,
    "做完把改动提交到这条分支（一句中文提交信息），然后停下等我看改动；不要自己合并、推送或开 PR。",
  ]
    .filter(Boolean)
    .join("\n");
}

export interface ReworkOrder {
  /** 退回到第几步（从 1 数） */
  toStep: number;
  /** 因为哪一步要回头（从 1 数）；没写 null */
  fromStep: number | null;
  topics: string[];
  reason: string;
  clues: string;
  scale: number | null;
}

const REWORK_BLOCK = /:::\s*补料\s*\n([\s\S]*?)\n\s*:::/;
type ReworkField = "to" | "from" | "topics" | "reason" | "clues" | "scale";
const REWORK_FIELDS: [ReworkField, RegExp][] = [
  ["to", /^退回到[:：]\s*/],
  ["from", /^从[:：]\s*/],
  ["topics", /^要补[:：]\s*/],
  ["reason", /^为什么[:：]\s*/],
  ["clues", /^线索[:：]\s*/],
  ["scale", /^规模[:：]\s*/],
];

/** 从回答里取出补料单：正文去掉这一块；退回到哪步不对（越界、不在「从」之前）、没写补什么或为什么就不要 */
export function parseReworkOrder(answer: string, stepCount: number): { text: string; rework: ReworkOrder | null } {
  const m = answer.match(REWORK_BLOCK);
  if (!m) return { text: answer, rework: null };
  const text = answer.replace(m[0], "").replace(/\n{3,}/g, "\n\n").trim();
  const fields: Partial<Record<ReworkField, string>> = {};
  let current: ReworkField | null = null;
  for (const raw of m[1].split("\n")) {
    const line = raw.trim();
    const hit = REWORK_FIELDS.find(([, re]) => re.test(line));
    if (hit) {
      current = hit[0];
      const value = line.replace(hit[1], "");
      fields[current] = fields[current] ? `${fields[current]}\n${value}` : value;
    } else if (current && line) {
      fields[current] = `${fields[current]}\n${line}`;
    }
  }
  const stepNo = (v: string | undefined) => {
    const n = (v ?? "").replace(/\s+/g, "").match(/^第(\d+)步/);
    return n ? Number(n[1]) : null;
  };
  const toStep = stepNo(fields.to);
  const fromStep = stepNo(fields.from);
  const topics = (fields.topics ?? "")
    .split("\n")
    .map((t) => t.replace(/^\s*(?:[-*•]|\d+[、)）]|\d+\.(?!\d))\s*/, "").trim())
    .filter(Boolean)
    .slice(0, 12)
    .map((t) => t.slice(0, 300));
  const reason = (fields.reason ?? "").replace(/\s+/g, " ").trim().slice(0, 300);
  if (
    toStep === null ||
    toStep < 1 ||
    toStep > stepCount ||
    (fromStep !== null && (fromStep <= toStep || fromStep > stepCount)) ||
    topics.length === 0 ||
    !reason
  ) {
    return { text, rework: null };
  }
  const scaleNum = Number.parseInt((fields.scale ?? "").replace(/[^\d]/g, ""), 10);
  return {
    text,
    rework: {
      toStep,
      fromStep,
      topics,
      reason,
      clues: (fields.clues ?? "").trim().slice(0, 1000),
      scale: Number.isFinite(scaleNum) && scaleNum > 0 ? scaleNum : null,
    },
  };
}

export interface RememberItem {
  text: string;
  /** 起草项目知识时附的来源文件（如「README.md」），卡片展示用，不写进规矩正文 */
  source?: string;
}

/** 从回答里取出要记进项目知识的句子（:::记下 块）：正文去掉这些块与紧贴在块前的「依据：…」行；空的不要，每句截到 300 字。
 *  平时一次一块；起草项目知识时最多五块（items 带来源，remembers 是纯正文，remember 是第一块） */
export function parseRemember(answer: string): { text: string; remember: string | null; remembers: string[]; items: RememberItem[] } {
  const re = /(?:^[ \t]*依据[:：][ \t]*([^\n]+)\n)?:::\s*记下\s*\n([\s\S]*?)\n\s*:::/gm;
  const items: RememberItem[] = [];
  let text = answer;
  for (const m of answer.matchAll(re)) {
    text = text.replace(m[0], "");
    const lines = m[2]
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean);
    let source = m[1]?.trim();
    if (!source && lines.length > 1) {
      const srcMatch = lines[0].match(/^依据[:：]\s*(.+)$/);
      if (srcMatch) {
        source = srcMatch[1].trim();
        lines.shift();
      }
    }
    const one = lines.join(" ").trim().slice(0, 300);
    if (one && !items.some((it) => it.text === one) && items.length < MAX_REMEMBERS) {
      items.push(source ? { text: one, source: source.slice(0, 120) } : { text: one });
    }
  }
  const remembers = items.map((it) => it.text);
  if (remembers.length === 0 && text === answer) return { text: answer, remember: null, remembers, items };
  return { text: text.replace(/\n{3,}/g, "\n\n").trim(), remember: remembers[0] ?? null, remembers, items };
}
const MAX_REMEMBERS = 5;

// ===== 问清楚（2026-11-05，design-assistant-intake §3.3）：缺关键信息时一次问一个，给可点的选项 =====

export interface ClarifyAsk {
  question: string;
  options: string[];
}

const CLARIFY_BLOCK = /:::\s*问\s*\n([\s\S]*?)\n\s*:::/;

/** 从回答里取出要问用户的那一个问题：正文去掉这一块，选项最多四个，点了当作回答发回 */
export function parseClarify(answer: string): { text: string; ask: ClarifyAsk | null } {
  const m = answer.match(CLARIFY_BLOCK);
  if (!m) return { text: answer, ask: null };
  const text = answer.replace(m[0], "").replace(/\n{3,}/g, "\n\n").trim();
  const q = m[1].match(/问题[:：]\s*(.+)/)?.[1]?.trim() ?? "";
  const opts = (m[1].match(/选项[:：]\s*(.+)/)?.[1] ?? "")
    .split(/｜|\|/)
    .map((o) => o.trim().slice(0, 40))
    .filter(Boolean);
  if (!q) return { text, ask: null };
  return { text, ask: { question: q.slice(0, 200), options: [...new Set(opts)].slice(0, 4) } };
}

const GREETING_RE = /^(你好|您好|嗨|哈喽|hi|hello|hey|在吗|在不在|早|早上好|晚上好)[呀啊哦了吧！!。.~～，, ]*$/i;
const THANKS_RE = /^(谢谢|多谢|感谢|thanks|thank you|辛苦了|好的|好|ok|okay|收到|明白了|懂了)[呀啊哦了吧！!。.~～，, ]*$/i;
const BYE_RE = /^(拜拜|再见|晚安|bye)[呀啊哦了吧！!。.~～，, ]*$/i;

/** 纯寒暄本地直接回，不调 AI（瞬间回；其余一律交给 AI） */
export function localReply(question: string, hour: number, isGroup = false): string | null {
  const q = question.trim();
  if (q.length > 12) return null;
  if (GREETING_RE.test(q)) {
    const lead = hour >= 22 || hour < 6 ? "这么晚还在忙呀。" : hour < 11 ? "早！" : "你好！";
    return isGroup
      ? `${lead}这里是项目群，直接说你想定的设定、方向或分工，也可以打 @ 点名某位专家。`
      : `${lead}想问项目到哪了、哪一步出了错，还是想知道 Mesa 怎么用，直接说就行。`;
  }
  if (THANKS_RE.test(q)) return "不客气，有事再叫我。";
  if (BYE_RE.test(q)) return hour >= 22 || hour < 6 ? "晚安，早点休息。" : "回头见。";
  return null;
}

/** 从输入框光标处提取正在输入的 `@文件` 触发段（仅在行首或空白后触发，避免邮箱误触） */
export function extractAtMentionQuery(
  text: string,
  caret: number,
): { start: number; end: number; query: string } | null {
  const before = text.slice(0, Math.max(0, Math.min(caret, text.length)));
  const m = before.match(/(?:^|[\s（(「“【,:：])@([^\s@`]{0,80})$/);
  if (!m) return null;
  const query = m[1];
  const start = before.length - query.length - 1;
  return { start, end: before.length, query };
}

/** 按关键词过滤项目地图里的文件供 `@` 补全：路径子串命中优先，再按文件名匹配和最近修改时间排 */
export function filterMentionFiles<T extends { path: string; modifiedMs?: number }>(
  entries: readonly T[],
  query: string,
  limit = 8,
): T[] {
  const q = query.trim().toLowerCase();
  if (!q) {
    return [...entries]
      .sort((a, b) => (b.modifiedMs ?? 0) - (a.modifiedMs ?? 0) || a.path.localeCompare(b.path))
      .slice(0, limit);
  }
  const scored: { item: T; score: number }[] = [];
  for (const item of entries) {
    const lower = item.path.toLowerCase();
    const base = lower.slice(lower.lastIndexOf("/") + 1);
    let score = 0;
    if (base.startsWith(q)) score = 4;
    else if (base.includes(q)) score = 3;
    else if (lower.includes(q)) score = 2;
    else {
      // 宽松分段匹配（如 `revpdf` 匹配 `output/review-final.pdf`）
      const parts = q.split(/[/._\s-]+/).filter(Boolean);
      if (parts.length > 1 && parts.every((p) => lower.includes(p))) score = 1;
    }
    if (score > 0) scored.push({ item, score });
  }
  return scored
    .sort((a, b) => b.score - a.score || (b.item.modifiedMs ?? 0) - (a.item.modifiedMs ?? 0) || a.item.path.localeCompare(b.item.path))
    .slice(0, limit)
    .map((x) => x.item);
}

// ===== 话与事实分开（2026-11-06 根源三）=====
// 项目助手只会说话；派没派、开没开工、做到哪，只由 Mesa 按记录说（派活回音、派活单卡片上的状态）。
// 它回答里声称自己做了动作的句子（「就当你点了派出去」「我已经让它接着做」「我会让它先出草稿」），显示前换成一句如实的说明，
// 不靠提示词里一句「不许说」兜底。原文照旧留在问答记录里（可追查）。

const CLAIM_RE =
  /就当你(已经)?点了|我(已经|已|这就|马上|现在就|会|来)?(帮你|替你|给你)?(把它|把这件活|把单子)?(派出去|派出|派给|派了|开工|启动|发出去|交给(干活|第)|让(它|他)(接着|继续|先|写)|去(盯|催))|(已经|已)(帮你|替你)(派|开工|启动|交给)/;
/** AI 如实说明自己边界的否定句（「我不能帮你派出去」「我不会替你开工」），不算谎称已执行 */
const DENY_CLAIM_RE = /我[^，。；！？!?\n]{0,6}(?:不能|不会|没法|无法|不替你|不能替你|没替你|没有|并没有)/;

export const CLAIM_NOTE = "〔这句说的动作没有发生：项目助手只会说话。要派活点单子上的「派出去」，要接着做点「接着做」，做到哪以 Mesa 补的进展为准。〕";

/** 后端 MCP 提议工具写入的结构化提议（与 Rust `assistant_mcp::AssistantProposalsDto` 同口径） */
export interface ProposedWorkOrderDto {
  target: string;
  step?: number | null;
  title: string;
  task: string;
  done?: string;
  inputs?: string[] | null;
  deliver?: string | null;
  basedOn?: string | null;
  skills?: string[] | null;
  assumptions?: string | null;
  mustAsk?: string | null;
  schedule?: string | null;
  branch?: string | null;
}

export interface ProposedReworkOrderDto {
  toStep: number;
  fromStep?: number | null;
  topics: string[];
  reason: string;
  clues?: string;
  scale?: number | null;
}

export interface ProposedMemoryDto {
  text: string;
  source?: string | null;
}

export interface ProposedActionDto {
  id?: string;
  kind: string;
  step?: number | null;
  text?: string;
  label?: string;
}

/** propose_expert：起草一位专家，人点「添加到项目」才落盘 */
export interface ProposedExpertDto {
  id: string;
  name: string;
  role: "advisor" | "specialist" | string;
  summary: string;
  boundary?: string;
  deliver?: string;
  instructions: string;
}

export type DraftApplyKind = "task_md" | "brief_rule" | "memory" | "schedule" | "delegation";

/** apply_draft：管理类文件改动卡，人点了才写 */
export interface ProposedDraftApplyDto {
  targetKind: DraftApplyKind | string;
  targetPath?: string | null;
  title: string;
  summary: string;
  content: string;
  step?: number | null;
}

export interface AppliedSettingsChangeDto {
  key: string;
  value: string;
}

export interface AppliedSettingsDto {
  items: AppliedSettingsChangeDto[];
  previousSettings: string[];
}

/** 统筹经 ask 唤出的专家/步骤负责人实名冒泡发言（镜像 Rust MemberVoiceDto） */
export interface MemberVoiceDto {
  stepIndex?: number | null;
  expertId?: string | null;
  name: string;
  shortName: string;
  avatar: string;
  question: string;
  reply: string;
  modelLabel?: string;
  costUsd?: number | null;
}

export interface AssistantProposalsDto {
  workOrder?: ProposedWorkOrderDto | null;
  reworkOrder?: ProposedReworkOrderDto | null;
  proposedExpert?: ProposedExpertDto | null;
  draftApply?: ProposedDraftApplyDto | null;
  settingsApplied?: AppliedSettingsDto | null;
  memberVoices?: MemberVoiceDto[];
  memories?: ProposedMemoryDto[];
  actions?: ProposedActionDto[];
  guideHeadings?: string[];
}

export interface ResolvedTurnParts {
  text: string;
  clarify: ClarifyAsk | null;
  rememberItems: RememberItem[];
  remembers: string[];
  rework: ReworkOrder | null;
  order: WorkOrder | null;
  actions: AssistantAction[];
  guideHeadings: string[];
  /** 起草的专家卡（添加到项目才落盘） */
  expert: ProposedExpertDto | null;
  /** 管理类改动卡（项目记忆类已并进 rememberItems，这里只剩其余四类） */
  draftApply: ProposedDraftApplyDto | null;
  /** 统筹直接落盘的全局设定变更（含改前快照供一键撤销） */
  settingsApplied: AppliedSettingsDto | null;
  /** 统筹唤出的专家/负责人实名发言（群内直接以对方头像冒泡展示） */
  memberVoices: MemberVoiceDto[];
}

const DRAFT_APPLY_KINDS = new Set<string>(["task_md", "brief_rule", "memory", "schedule", "delegation"]);

function mapProposedExpert(raw: ProposedExpertDto | null | undefined): ProposedExpertDto | null {
  if (!raw) return null;
  const id = (raw.id ?? "").trim();
  const name = (raw.name ?? "").trim();
  const instructions = (raw.instructions ?? "").trim();
  if (!id || !name || !instructions) return null;
  return {
    id,
    name: name.slice(0, 60),
    role: raw.role === "specialist" ? "specialist" : "advisor",
    summary: (raw.summary ?? "").trim().slice(0, 240),
    boundary: (raw.boundary ?? "").trim().slice(0, 400),
    deliver: (raw.deliver ?? "").trim().slice(0, 400),
    instructions: instructions.slice(0, 4000),
  };
}

function mapProposedDraftApply(
  raw: ProposedDraftApplyDto | null | undefined,
  stepCount: number,
): ProposedDraftApplyDto | null {
  if (!raw || !DRAFT_APPLY_KINDS.has(raw.targetKind)) return null;
  const content = (raw.content ?? "").trim();
  if (!content) return null;
  const step =
    typeof raw.step === "number" && Number.isInteger(raw.step) && raw.step >= 1 && raw.step <= stepCount
      ? raw.step
      : null;
  return {
    targetKind: raw.targetKind,
    targetPath: raw.targetPath ?? null,
    title: (raw.title ?? "").trim().slice(0, 100) || "改动草稿",
    summary: (raw.summary ?? "").trim().slice(0, 300),
    content: content.slice(0, 8000),
    step,
  };
}

const VALID_ACTION_KINDS = new Set<AssistantActionKind>([
  "step",
  "review",
  "project",
  "agents",
  "profiles",
  "settings",
  "mail",
  "split",
  "discuss",
  "consult",
  "report",
]);

function mapProposedWorkOrder(raw: ProposedWorkOrderDto | null | undefined, stepCount: number): WorkOrder | null {
  if (!raw) return null;
  const target: WorkOrder["target"] | null = raw.target === "step" ? "step" : raw.target === "goal" ? "goal" : null;
  const task = (raw.task ?? "").trim();
  const step = target === "step" ? (typeof raw.step === "number" ? raw.step : null) : null;
  if (!target || !task) return null;
  if (target === "step" && (step === null || !Number.isInteger(step) || step < 1 || step > stepCount)) return null;
  const order: WorkOrder = {
    target,
    step,
    title: (raw.title ?? "").trim().slice(0, 80) || task.split("\n")[0].slice(0, 40),
    task: task.slice(0, 4000),
    done: (raw.done ?? "").trim().slice(0, 2000),
  };
  const inputs = (raw.inputs ?? []).map((p) => p.trim()).filter(Boolean).slice(0, 30);
  if (inputs.length) order.inputs = inputs;
  const skills = (raw.skills ?? []).map((s) => s.trim()).filter(Boolean).slice(0, 8);
  if (skills.length) order.skills = skills;
  const deliver = optional(raw.deliver ?? undefined, 2000);
  if (deliver) order.deliver = deliver;
  const basedOn = optional(raw.basedOn ?? undefined, 80);
  if (basedOn) order.basedOn = basedOn;
  const assumptions = optional(raw.assumptions ?? undefined, 2000);
  if (assumptions) order.assumptions = assumptions;
  const mustAsk = optional(raw.mustAsk ?? undefined, 2000);
  if (mustAsk) order.mustAsk = mustAsk;
  const schedule = optional(raw.schedule ?? undefined, 80);
  if (schedule) order.schedule = schedule;
  const branch = optional(raw.branch ?? undefined, 80);
  if (branch) order.branch = branch;
  return order;
}

function mapProposedRework(raw: ProposedReworkOrderDto | null | undefined, stepCount: number): ReworkOrder | null {
  if (!raw) return null;
  const toStep = raw.toStep;
  const fromStep = raw.fromStep ?? null;
  const topics = (raw.topics ?? []).map((t) => t.trim()).filter(Boolean).slice(0, 12);
  const reason = (raw.reason ?? "").trim().slice(0, 300);
  if (
    !Number.isInteger(toStep) ||
    toStep < 1 ||
    toStep > stepCount ||
    (fromStep !== null && (!Number.isInteger(fromStep) || fromStep <= toStep || fromStep > stepCount)) ||
    topics.length === 0 ||
    !reason
  ) {
    return null;
  }
  const scale = typeof raw.scale === "number" && Number.isFinite(raw.scale) && raw.scale > 0 ? Math.trunc(raw.scale) : null;
  return {
    toStep,
    fromStep,
    topics,
    reason,
    clues: (raw.clues ?? "").trim().slice(0, 1000),
    scale,
  };
}

function mapProposedMemories(raw: readonly ProposedMemoryDto[] | undefined): RememberItem[] {
  if (!raw?.length) return [];
  const items: RememberItem[] = [];
  for (const m of raw) {
    const text = (m.text ?? "").trim().slice(0, 300);
    if (!text || items.some((x) => x.text === text)) continue;
    const source = (m.source ?? "").trim().slice(0, 120);
    items.push(source ? { text, source } : { text });
    if (items.length >= MAX_REMEMBERS) break;
  }
  return items;
}

function mapProposedActions(raw: readonly ProposedActionDto[] | undefined, stepCount: number): AssistantAction[] {
  if (!raw?.length) return [];
  const out: AssistantAction[] = [];
  const seen = new Set<string>();
  for (const a of raw) {
    let kindStr = (a.kind ?? "").trim();
    let text = (a.text ?? "").trim().slice(0, 2000);
    if (kindStr === "schedule") {
      kindStr = "project";
      text = "schedule";
    } else if (kindStr === "report_mesa_bug") {
      kindStr = "report";
    }
    if (!VALID_ACTION_KINDS.has(kindStr as AssistantActionKind)) continue;
    const kind = kindStr as AssistantActionKind;
    let step: number | null = null;
    if (NEEDS_STEP.has(kind)) {
      if (typeof a.step !== "number" || !Number.isInteger(a.step) || a.step < 1 || a.step > stepCount) continue;
      step = a.step;
    }
    if (NEEDS_TEXT.has(kind) && !text) continue;
    const canonicalId = assistantActionId(kind, step, text);
    const explicitId = (a.id ?? "").trim();
    if (seen.has(canonicalId) || (explicitId && seen.has(explicitId))) continue;
    seen.add(canonicalId);
    if (explicitId) seen.add(explicitId);
    const label = (a.label ?? "").trim().slice(0, 40) || actionLabel(kind, step, text);
    out.push({ kind, step, text, label });
    if (out.length >= MAX_ACTIONS) break;
  }
  return out;
}

/** 统一解析一轮助手回答：优先消费第一档 MCP 结构化提议（turn.proposals），缺省无缝回落到文本块解析（兼容第二档与历史记录） */
export function resolveTurnParts(
  turn: { answer: string; basis?: string; proposals?: AssistantProposalsDto | null },
  stepCount: number,
): ResolvedTurnParts {
  const withMemo = parseRemember(turn.answer);
  const withAsk = parseClarify(withMemo.text);
  const withRework = parseReworkOrder(withAsk.text, stepCount);
  const withOrder = parseWorkOrder(withRework.text, stepCount);
  const parsed = parseAssistantAnswer(withOrder.text, stepCount);

  const p = turn.proposals ?? null;
  const order = mapProposedWorkOrder(p?.workOrder, stepCount) ?? withOrder.order;
  const rework = mapProposedRework(p?.reworkOrder, stepCount) ?? withRework.rework;
  const proposedMemos = mapProposedMemories(p?.memories);
  const rememberItems = [...(proposedMemos.length ? proposedMemos : withMemo.items)];
  // 改项目记忆的改动卡就是「记进项目知识」那张卡：并进去，不另起一张
  let draftApply = mapProposedDraftApply(p?.draftApply, stepCount);
  if (draftApply?.targetKind === "memory") {
    const text = draftApply.content.slice(0, 300);
    if (!rememberItems.some((it) => it.text === text)) rememberItems.push({ text, source: draftApply.title });
    draftApply = null;
  }
  const proposedActions = mapProposedActions(p?.actions, stepCount);
  const actions = proposedActions.length ? proposedActions : parsed.actions;
  const guideHeadings: string[] = [];
  for (const h of [...(p?.guideHeadings ?? []), ...basisGuideHeadings(turn.basis ?? "")]) {
    const clean = h.trim();
    if (clean && !guideHeadings.includes(clean)) guideHeadings.push(clean);
  }

  const rawSettings = p?.settingsApplied;
  const settingsApplied: AppliedSettingsDto | null =
    rawSettings && Array.isArray(rawSettings.items) && rawSettings.items.length > 0
      ? {
          items: rawSettings.items
            .map((it) => ({ key: String(it?.key ?? "").trim(), value: String(it?.value ?? "").trim() }))
            .filter((it) => it.key && it.value),
          previousSettings: Array.isArray(rawSettings.previousSettings)
            ? rawSettings.previousSettings.map((s) => String(s))
            : [],
        }
      : null;

  const memberVoices: MemberVoiceDto[] = (p?.memberVoices ?? [])
    .filter((v): v is MemberVoiceDto => Boolean(v && typeof v.reply === "string" && v.reply.trim()))
    .slice(0, 3)
    .map((v) => {
      const name = String(v.name ?? v.shortName ?? "").trim();
      const shortName = String(v.shortName ?? name).trim() || name;
      return {
        stepIndex: typeof v.stepIndex === "number" && Number.isInteger(v.stepIndex) && v.stepIndex >= 0 ? v.stepIndex : null,
        expertId: typeof v.expertId === "string" && v.expertId.trim() ? v.expertId.trim() : null,
        name: name || shortName,
        shortName,
        avatar: String(v.avatar ?? "").trim() || shortName.slice(0, 1) || "专",
        question: String(v.question ?? "").trim(),
        reply: v.reply.trim().slice(0, 1500),
        modelLabel: typeof v.modelLabel === "string" ? v.modelLabel.trim() : "",
        costUsd: typeof v.costUsd === "number" && Number.isFinite(v.costUsd) ? v.costUsd : null,
      };
    });

  return {
    text: parsed.text,
    clarify: withAsk.ask,
    rememberItems,
    remembers: rememberItems.map((it) => it.text),
    rework,
    order,
    actions,
    guideHeadings,
    expert: mapProposedExpert(p?.proposedExpert),
    draftApply,
    settingsApplied: settingsApplied && settingsApplied.items.length > 0 ? settingsApplied : null,
    memberVoices,
  };
}

/** 把回答里声称自己做了动作的句子换成如实说明；保留行首列表符不打乱排版；flagged = 换过 */
export function guardClaims(text: string): { text: string; flagged: boolean } {
  let flagged = false;
  const out = text.replace(/[^。！？!?\n]*[。！？!?]?/g, (sentence) => {
    if (!sentence.trim() || !CLAIM_RE.test(sentence) || DENY_CLAIM_RE.test(sentence)) return sentence;
    flagged = true;
    const prefix = sentence.match(/^(\s*(?:[-*+•]|\d+[.、)])\s+)/)?.[1] ?? "";
    return `${prefix}${CLAIM_NOTE}`;
  });
  // 连着几句都被换掉时只留一条说明
  const note = CLAIM_NOTE.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return { text: flagged ? out.replace(new RegExp(`${note}(?:[ \\t]*${note})+`, "g"), CLAIM_NOTE) : out, flagged };
}
