/**
 * 「跟 AI 商量一下」的开场白（2026-11-05 用户拍板：苏格拉底式提问；2026-12-25 从两千多字压到三百字左右）。
 * 目的是把人自己的想法问出来写进任务书，让成稿贴合他的判断；不是逐条核对模板流程。
 * 这段话会原样出现在用户的输入框里，所以按「用户对 AI 说话」来写，读得懂、改得动；
 * 只写模型自己想不到的约定：一次一问、写到哪个小节、推断先问、这时不执行。怎么追问、怎么收住交给模型。
 * 主对话里「不执行步骤、说开始就发启动卡」是系统约定，写在 assistant_mcp.rs 的 propose_main_chat_action 说明里。
 */

/** 按步骤工作区名给的提问方向（内置英文综述五步；没有的步骤走通用方向） */
export const DISCUSS_FOCUS: Record<string, string[]> = {
  "lit-search": [
    "这篇综述最想回答哪一个问题",
    "哪些对象、方法、年份一定要，哪些明确不要",
    "哪些关键论文或课题组必须出现",
  ],
  "lit-notes": [
    "每篇最想抽出什么（关键指标、机制证据、实验条件）",
    "哪些数字要统一条件或单位才能横向比较",
    "什么样的结果要当可疑标出来",
  ],
  outline: [
    "中心论点和希望读者带走的一句判断",
    "从 notes/angles.md 里选哪几个角度作主轴",
    "用哪篇综述的骨架，还是按对象、机制或问题自己搭",
    "想重点展开哪个还没共识的争议",
  ],
  draft: [
    "引言要让读者相信哪件事值得关心",
    "哪几处你有自己的判断，要写成观点",
    "展望里最想推的方向",
    "自绘示意图用纯矢量还是 Blender 三维，能不能用生图模型（先看目标期刊的 AI 政策）",
  ],
  polish: [
    "去向对篇幅、结构和语气有什么硬要求",
    "最担心审稿人挑哪一处",
    "哪些说法还拿不准，要收紧或加限定",
  ],
};

const GENERIC_FOCUS = ["这一步的结果拿来做什么，做到什么程度算好", "已有的材料、想法或偏好", "明确不想要的做法"];

/** 商量开场前先读的上游汇总文件（存在就读，让提问落在真实证据与分歧上） */
export const DISCUSS_READ_FIRST: Record<string, string[]> = {
  "lit-notes": ["papers/screening.md", "papers/included.md"],
  outline: ["notes/angles.md", "notes/handoff.md"],
  draft: ["outline.md", "notes/handoff.md"],
  polish: ["outline.md", "manuscript/draft.md"],
};

export function discussFocus(workspaceName: string | null | undefined): string[] {
  return DISCUSS_FOCUS[workspaceName ?? ""] ?? GENERIC_FOCUS;
}

/** 「让 AI 提议列」是模板设定里的一个选项：选了它，精读前就把抽取表的列定下来，免得开工后再停下问一遍 */
const EXTRACTION_BY_AI = /^文献数据抽取表：.*让 AI 提议列/;

export function discussOpeningPrompt(input: {
  stepName: string;
  relPath: string;
  workspaceName?: string | null;
  /** 项目规则里还没定的全局设定行（「名称：（提示）」） */
  openSettings?: readonly string[];
  /** 项目规则里现有的全部全局设定；只用来认「让 AI 提议列」，内容任务书里已有，不再抄一遍 */
  projectSettings?: readonly string[];
  /** 模板给这一步的讨论种子（有就并进提问方向） */
  seeds?: readonly string[];
  /** 讨论发生的位置：默认独立 `discuss:` 标签（提示回 Mesa 点「开始」）；主对话里说「开始」就出启动卡 */
  surface?: "discuss-tab" | "main-chat";
  /** 课题主题（避免刚填过主题又从零追问背景） */
  topic?: string | null;
}): string {
  const open = (input.openSettings ?? []).map((l) => l.trim().replace(/：（.*）$/, "")).filter(Boolean);
  const focus = [...(input.seeds ?? []).map((s) => s.trim()).filter(Boolean), ...discussFocus(input.workspaceName)];
  if (input.workspaceName === "lit-notes" && (input.projectSettings ?? []).some((l) => EXTRACTION_BY_AI.test(l.trim()))) {
    focus.push("文献数据抽取表用哪几列（先按课题提议 6–10 列给我增删）");
  }
  const readFirst = DISCUSS_READ_FIRST[input.workspaceName ?? ""] ?? [];
  const topic = (input.topic ?? "").trim();
  return [
    `开始做「${input.stepName}」之前，先帮我把方向想清楚。${topic ? `课题是「${topic}」。` : ""}先读任务书 ${input.relPath}${readFirst.length ? `，以及 ${readFirst.join("、")}（有的话）` : ""}。`,
    "一次只问我一个会影响结果、只有我能答的问题。我说不清就给两三个选项和你的推荐；我说「你定」，剩下的都按你的推荐写，最后列给我看。",
    "我定下来的写进任务书的「## 已定方向」，没定的写进「## 待拍板」；你自己的推断先问我再写。",
    `可以问：${focus.join("；")}。`,
    open.length ? `项目设定里还没定的也顺便问：${open.join("、")}；定了就改 .ccode/project.toml 的 settings 里那一行。` : "",
    `够用了就停，不必问全。现在只改任务书，不动手做这一步；${
      input.surface === "main-chat" ? "我说开始，就给我启动卡。" : "定好后告诉我可以回 Mesa 点「开始」。"
    }`,
  ].filter(Boolean).join("\n");
}

// ===== 商量对话的标签复用键（2026-11-12：回复里的「开始」可点，见 discuss-step-start.ts） =====

const DISCUSS_KEY_PREFIX = "discuss:";
/** 任务书草稿恒在这个目录下（projects.rs draft_rel_path 单一出处）；Windows 项目根自带「C:」，按它切 */
const DRAFT_DIR = ".ccode/drafts/";

/** 同一步骤的任务书商量是同一个对话：StepFlow 开聊时用它当复用键，随标签持久化 */
export function discussReuseKey(projectRoot: string, relPath: string): string {
  return `${DISCUSS_KEY_PREFIX}${projectRoot}:${relPath}`;
}

export function parseDiscussReuseKey(key: string | null | undefined): { projectRoot: string; relPath: string } | null {
  if (!key?.startsWith(DISCUSS_KEY_PREFIX)) return null;
  const rest = key.slice(DISCUSS_KEY_PREFIX.length);
  const cut = rest.lastIndexOf(`:${DRAFT_DIR}`);
  if (cut <= 0) return null;
  return { projectRoot: rest.slice(0, cut), relPath: rest.slice(cut + 1) };
}
