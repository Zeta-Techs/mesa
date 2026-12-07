import { applyStepParams, checkSectionLines } from "./task-packs.ts";
import { peekSectionLines } from "./peek.ts";
import { litSourceSectionLines } from "./task-md-sections.ts";
import { decisionPolicyBlock } from "./step-decisions.ts";
import { RESOURCE_TYPE_LABELS } from "./pipeline-presets.ts";
import {
  effectiveProjectRules,
  EXTERNAL_MATERIAL_RULE,
  isSettingPlaceholder,
  readableRuleLines,
  uniqueRuleLines,
  pythonHints,
} from "./project-context.ts";
import { stripOptionalTitlePrefix } from "./step-flow.ts";
import { resolveSkillRefs, type SkillProvides } from "./skill-slots.ts";
import type {
  ArtifactEntryDto,
  ProjectConfigDto,
  ProjectStepDto,
} from "./types.ts";

/** 只有 bash 才认的写法（quarto render 这类单条命令两边都能跑，不提示） */
function looksPosixShell(command: string): boolean {
  return /(?:&&|\|\||\bmkdir -p\b|\bcommand -v\b|\$\(|\bthen\b|\bfi\b|\bexport\b|>\s*\/dev\/null)/.test(command);
}

/** 「项目资源」超过这么多条且步骤没绑时按类型收：多的那类只列前几条 + 数量 */
const RESOURCE_LIST_ALL = 20;
const RESOURCE_PER_TYPE = 5;

/** 「项目资源」各行：步骤绑了的、或总共不多的全列；没绑又很多时，条目多的那类（多半是一堆 PDF）只列前几条，
 *  其余写明在哪查——2026-11-03 真实项目：102 个 PDF 每一步全列，占了任务书 2.7 万字。数据、引文这类条目少的照旧全列 */
function resourceLines(resources: ProjectConfigDto["resources"], projectRoot: string, bound: boolean): string[] {
  const line = (r: ProjectConfigDto["resources"][number]) => {
    const abs = /^([a-zA-Z]:[\\/]|\/)/.test(r.path) ? r.path : `${projectRoot}/${r.path}`;
    const label = RESOURCE_TYPE_LABELS[r.type] ?? r.type;
    return `- [${label}] ${r.name}：${abs}${r.readonly ? "（只读）" : ""}`;
  };
  if (bound || resources.length <= RESOURCE_LIST_ALL) return resources.map(line);
  const types = [...new Set(resources.map((r) => r.type))];
  const out: string[] = [];
  for (const t of types) {
    const ofType = resources.filter((r) => r.type === t);
    out.push(...ofType.slice(0, RESOURCE_PER_TYPE + 1 >= ofType.length ? ofType.length : RESOURCE_PER_TYPE).map(line));
    if (ofType.length > RESOURCE_PER_TYPE + 1) {
      out.push(`- ……另有 ${ofType.length - RESOURCE_PER_TYPE} 个「${RESOURCE_TYPE_LABELS[t] ?? t}」没列出`);
    }
  }
  out.push(
    `全部 ${resources.length} 个资源的名字和路径在 \`${projectRoot}/.ccode/project.toml\` 的 [[resources]] 里（name / path / type），要用哪个去那里按名字找；文献 PDF 也可以直接在项目里按文件名找。`,
  );
  return out;
}

/** 本步「项目资源」段列哪些：步骤绑了就只列绑的，没绑列全部 */
function stepResources(step: ProjectStepDto, cfg: ProjectConfigDto) {
  const boundPaths = step.resources ?? [];
  return boundPaths.length > 0
    ? cfg.resources.filter((r) => boundPaths.includes(r.path))
    : cfg.resources;
}

/** TASK.md 拼装单一出处：弹层预览与开工落盘共用。纯函数，不碰文件系统。
 *  isWindows 显式传参（纯逻辑模块不读平台）：只影响「本步骤脚本」给哪种写法 */
/** 带写作红线的技能：写稿、出大纲、出图拼板、渲染、开题、返修 */
const WRITING_SKILLS = new Set([
  "review-writing",
  "research-writing",
  "review-framework",
  "review-figures",
  "quarto-render",
  "proposal-writer",
  "nsfc-grant-writer",
  "rebuttal-crafter",
]);

export interface UpstreamStepDecisions {
  stepName: string;
  items: { q: string; answer: string }[];
}

export function renderTaskMd(
  step: ProjectStepDto,
  cfg: ProjectConfigDto,
  projectPath: string,
  artifacts?: ArtifactEntryDto[],
  skillMeta?: Record<string, string>,
  providesByName?: SkillProvides,
  decisions?: { q: string; answer: string }[],
  isWindows = false,
  /** 项目知识条目（project_memory_for_ai 的 lines）；有才带「项目知识」一节 */
  ledger?: string[],
  /** 同项目还开着的其他工作数（开工时数一次）；有才带「同项目的其他工作」一节 */
  peers = 0,
  /** 研究档案（跨项目的习惯与偏好；设置里关掉时为空）；有才带一节 */
  profile = "",
  /** 上游步骤在任务书草稿「已定方向」里已拍板的口径（本步同名项已覆盖的不重复列） */
  upstreamDecisions?: UpstreamStepDecisions[],
): string {
  // 任务包参数（2026-11-03）：文字里的 {param:键} 先换成取值，后面各段照常拼
  const rawParams = step.params ?? [];
  step = applyStepParams(step);
  const projectRoot = projectPath.replace(/[\\/]+$/, "");
  const lines = [`# ${step.name}`, "", `项目根：\`${projectRoot}\``, ""];
  const topic = cfg.topic?.trim();
  if (topic) {
    lines.push("## 课题主题", topic, "");
  }
  const extractionFixedInUpstream = (upstreamDecisions ?? []).some((g) =>
    g.items.some((d) => /文献数据抽取表.*列/.test(d.q)),
  );
  const extractionFixedLocally = (decisions ?? []).some((d) =>
    /文献数据抽取表.*列/.test(d.q),
  );
  const globals = readableRuleLines(
    effectiveProjectRules(cfg.settings, cfg.workMode, cfg.rulesOwned),
  ).map((line) => {
    if (!/^文献数据抽取表[:：]\s*让\s*AI\s*提议列$/.test(line.trim())) return line;
    if (extractionFixedLocally) return "文献数据抽取表：已在本步定好列（见下方「已定方向」）";
    if (extractionFixedInUpstream) return "文献数据抽取表：已在上游定好列（见下方「上游已定方向」，并已落盘于 notes/extraction.md）";
    return line;
  });
  if (globals.length > 0) {
    lines.push("## 项目规则", ...globals.map((x) => `- ${x}`), "");
  }
  const pending = uniqueRuleLines(cfg.settings ?? []).filter((line) =>
    isSettingPlaceholder(line),
  );
  if (pending.length > 0) {
    lines.push(
      "## 待确认的全局设定",
      ...pending.map((line) => `- ${line}`),
      "这些还没有由人确定。先逐项问人，说明括号里可以怎么填。开工前商量时人确定一项后，把项目根 .ccode/project.toml 的 settings 里对应那一行改成「名称：答案」；已开工的步骤工作区里经 .ccode/help-wanted.md 问人并在本步报告写明已定口径（不要在工作区直接改 .ccode/project.toml 免得合并冲突）。确定之前不得把括号里的提示当成已经决定的口径，也不得写进正文。",
      "",
    );
  }
  const litLines = litSourceSectionLines(cfg.litSource, step.workspaceName);
  if (litLines) {
    lines.push(...litLines, "");
  }
  const localKeys = new Set(
    (decisions ?? []).map((d) => d.q.trim().toLowerCase()),
  );
  const inherited = (upstreamDecisions ?? [])
    .map((group) => ({
      stepName: group.stepName,
      items: group.items.filter(
        (item) => !localKeys.has(item.q.trim().toLowerCase()),
      ),
    }))
    .filter((group) => group.items.length > 0);
  if (inherited.length > 0) {
    lines.push(
      "## 上游已定方向",
      ...inherited.flatMap((group) =>
        group.items.map((d) => `- [${group.stepName}] ${d.q}：${d.answer}`),
      ),
      "",
      "以上为前面步骤商量或拍板定下的全流程口径（如核心判断、家族边界、骨架偏好、工况范围等），本步继续沿用、不再重问；若本步「已定方向」或最新产物有更新，以本步为准。",
      "",
    );
  }
  if (decisions && decisions.length > 0) {
    lines.push(
      "## 已定方向",
      ...decisions.map((d) => `- ${d.q}：${d.answer}`),
      "",
      "以上为人已拍板的口径，按此执行；与简报冲突时以本节为准。",
      "",
    );
  }
  if (rawParams.length > 0) {
    lines.push(
      "## 本步参数",
      ...rawParams.map((p) => `- ${p.label}：${p.value.trim() || "（未填）"}`),
      "",
      "这一步来自「我的任务」，上面是这次填的参数，已代入下文。没填的参数先按决策暂停策略问人，不要自己编一个值。",
      "",
    );
  }
  lines.push(...checkSectionLines(step, isWindows));
  lines.push(...peekSectionLines(peers, isWindows));
  if (ledger && ledger.length > 0) {
    lines.push(
      "## 项目知识",
      ...ledger.map((line) => `- ${line}`),
      "",
      "这些是人确认过、整个项目都照办的：标「已定」的遇到同类问题直接照办、不要再问，标「不做」的不要再提，其余是人记下的事实与口径。" +
        "按其中某条做了决定的，在本步报告里写明依据哪一条。",
      "",
    );
  }
  if (profile.trim()) {
    lines.push(
      "## 研究档案（跨项目）",
      profile.trim(),
      "",
      "这是人在各个项目通用的习惯与偏好，和本步有关的照办；和上面的项目知识或本任务书冲突时，以项目知识和本任务书为准。",
      "",
    );
  }
  lines.push("## 决策暂停策略", decisionPolicyBlock(step), "");
  // 固定一节、不随项目规则变（项目规则人能改掉）：分路、退回补料、批注回流都先读 TASK.md，一处覆盖
  lines.push("## 外部资料", EXTERNAL_MATERIAL_RULE, "");
  const inputs = (step.inputs ?? []).map((x) => x.trim()).filter(Boolean);
  const optionalInputs = (step.optionalInputs ?? [])
    .map((x) => x.trim())
    .filter(Boolean);
  const anyOfInputs = (step.anyOfInputs ?? [])
    .map((group) => group.map((x) => x.trim()).filter(Boolean))
    .filter((group) => group.length > 0);
  if (inputs.length > 0 || optionalInputs.length > 0 || anyOfInputs.length > 0) {
    lines.push(
      "## 本步骤输入",
      ...inputs.map((input) => `- 必需：${input}`),
      ...optionalInputs.map((input) => `- 可选：${input}`),
      ...anyOfInputs.map((group) => `- 任一：${group.join(" 或 ")}`),
      "按上述规则读取上游产物或项目资源；必需输入缺失时先在 .ccode/help-wanted.md 说明，不要猜测替代输入；可选输入缺失可继续，任一组满足一项即可。",
      // 流程贯通（2026-11-06）：下游发现上游的问题走回头入口，不在本步悄悄改上游的产物（那样上游那一步的评审就被绕过了）
      "发现上游问题时：不改上游文件（本步产物除外），在报告写清出处，或跑 `mesa_helper rework --to <上游> --topic … --reason …` 提单；不依赖的照常做。",
      "",
    );
  }
  const watched = [...inputs, ...optionalInputs, ...anyOfInputs.flat()];
  if (
    watched.some((path) =>
      /(?:^|\/)(?:gap-analysis|proposal|design)\.md$/.test(path.replace(/\\/g, "/")),
    )
  ) {
    lines.push(
      "## 已批准范围",
      "若上游有「## 已批准问题与范围」或「## 已批准设计」，只按其中状态为已批准的句子执行。没有该节，或状态不是已批准，候选问题与候选假设保持候选，不得写成已经确定。",
      "",
    );
  }
  lines.push(
    // {skill:锚名} 占位在此解析成实际挂载的技能名：换技能后正文指令跟随，
    // 不再与本步骤技能段打架；空缺锚保留原样（开工弹层的校验会提醒）
    resolveSkillRefs(
      step.brief.trim(),
      step.skills,
      providesByName,
    ).text ||
      "（在 .ccode/project.toml 的 steps.brief 中补充本步骤任务简报）",
  );
  if (step.expectedArtifacts.length > 0) {
    lines.push(
      "",
      "## 预期产物",
      ...step.expectedArtifacts.map((a) => `- ${a}`),
    );
  }
  // 简报点名的 run 脚本（「用本步骤 run 脚本 render-pdf」）在 Windows 上给出能跑的写法：脚本是 bash 写法，
  // 命令工具是 PowerShell 的 Agent（Codex 等）照抄会失败。macOS / Linux 的 Agent 本就在 bash/zsh 里，
  // 照旧从 .ccode/settings.toml 读，不占任务书篇幅
  const runScripts = isWindows
    ? (step.run ?? []).filter(
        (r) => r.name.trim() && r.command.trim() && step.brief.includes(r.name.trim()),
      )
    : [];
  if (runScripts.length > 0) {
    lines.push("", "## 本步骤脚本（Windows）", "简报里说「run 脚本 <名字>」时按下面的命令执行，在本工作区根目录运行：");
    for (const r of runScripts) {
      const win = r.commandWindows?.trim();
      if (win) {
        lines.push(
          `- ${r.name}`,
          `  - 命令工具是 PowerShell 时：\`${win}\``,
          `  - 命令工具是 Git Bash 时：\`${r.command.trim()}\``,
        );
      } else {
        lines.push(`- ${r.name}：\`${r.command.trim()}\``);
      }
    }
    if (runScripts.some((r) => !r.commandWindows?.trim() && looksPosixShell(r.command))) {
      lines.push(
        "没有给 PowerShell 写法的条目是 bash 写法，PowerShell 与 cmd 跑不了：用 Git Bash 执行（Git for Windows 自带，一般在 C:\\Program Files\\Git\\bin\\bash.exe），不要自己改写成别的写法。",
      );
    }
  }
  // 读 PDF 的步骤：Claude Code 的 Read 按页读 PDF 要 pdftoppm（poppler）转页图，没装就报错，
  // Agent 只抽文字层、图一张没看（2026-10-23 HER 精读步实证，Windows）。macOS 默认也没有 poppler（要 Homebrew 另装），
  // 论文常超过 10 页、必须按页读，同样会撞上。PyMuPDF 是 Mesa 依赖检查里的一项
  // 2026-10-23 HER 大纲步：输入写「17 篇原文 PDF（路径见项目资源）」、项目资源挂着 PDF，也要读
  const readsPdf =
    step.skills.some((s) => s === "lit-notes" || s === "review-figures") ||
    [...(step.inputs ?? []), ...(step.optionalInputs ?? [])].some((p) => /pdf/i.test(p)) ||
    stepResources(step, cfg).some((r) => r.path.toLowerCase().endsWith(".pdf"));
  // 跑 Python 用 MESA_PYTHON（各平台，project-context.ts pythonHints）；Windows 另有两条：
  // Mesa 补的 PYTHONIOENCODING 遇 -I / -E 失效（隔离模式忽略全部 PYTHON* 环境变量），
  // 中文系统回落 GBK，打印 Č、² 即 UnicodeEncodeError（2026-10-22 实测：Claude Code 读外部数据时习惯加 -I）
  lines.push("", "## 本机 Python", ...pythonHints(isWindows).map((line) => `- ${line}`));
  if (readsPdf) {
    lines.push(
      isWindows
        ? "- 读 PDF：这台机器多半没装 poppler，直接读 PDF 文件会报 `pdftoppm is not installed`。文字用 PyMuPDF 抽（`import pymupdf`，`page.get_text()`）；要看图，先把那一页存成图片（`page.get_pixmap(dpi=150).save(\"artifacts/p5.png\")`）再读这张图，不要只凭图注写图里的内容。"
        : "- 读 PDF 报 `pdftoppm is not installed`（没装 poppler）时改用 PyMuPDF：`page.get_text()` 抽字；看图先 `page.get_pixmap(dpi=150).save(\"artifacts/p5.png\")` 存成图片再读，不要只凭图注写图里的内容。",
    );
  }
  if (step.skills.some((s) => s === "lit-search" || s === "lit-notes" || s === "review-framework")) {
    lines.push(
      isWindows
        ? "- 文献脚本：用 `& $env:MESA_PYTHON $env:MESA_LIT_RECORDS <子命令>`（Git Bash 写 `\"$MESA_PYTHON\" \"$MESA_LIT_RECORDS\"`；空时用技能目录 `scripts/lit_records.py`）。"
        : "- 文献脚本：直接跑 `\"$MESA_PYTHON\" \"$MESA_LIT_RECORDS\" <子命令>`（不用 `find` 翻软链接；空时用技能目录 `scripts/lit_records.py`）。",
    );
  }
  if ((step.decisions?.length ?? 0) > 0) {
    lines.push(
      "",
      "## 决策摘要（先看方案，再由人决定）",
      "已有上游决策摘要则直接引用，不再抄写。缺少时在现有报告补：待决问题、可行方案、推荐及证据位置、代价/不确定性、等待边界。推荐不是批准；人可选方案、改范围或要求补证据，答案注明版本。",
      "仅探索/待补的决定不授权正式实验或强结论；不要让人凭空写保证。",
    );
  }
  const acceptanceCriteria = (step.acceptanceCriteria ?? [])
    .map((x) => x.trim())
    .filter(Boolean);
  if (acceptanceCriteria.length > 0) {
    lines.push(
      "",
      "## 验收条件",
      ...acceptanceCriteria.map((criterion) => `- ${criterion}`),
      "报告已生成与问题已解决分开；逐项核对，未核验如实记录，人工批准不得由 Agent 代填。",
    );
  }
  const humanTasks = step.humanTasks ?? [];
  if (humanTasks.length > 0) {
    lines.push("", "## 人工事项（由人完成，不要代做）");
    for (const h of humanTasks) {
      const when =
        h.timing === "before"
          ? "开始前"
          : h.timing === "after"
            ? "收尾"
            : "进行中";
      lines.push(
        `- [${when}] ${h.optional ? stripOptionalTitlePrefix(h.title) : h.title}${h.target ? ` → 交付落点 \`${h.target}\`` : ""}` +
          `${h.optional ? "（可选）" : "（必办）"}` +
          ` · 完成判定：${
            h.completion === "manual"
              ? "人工确认"
              : h.completion === "all"
                ? `全部目标满足${h.expectedCount != null ? `（${h.expectedCount} 项）` : ""}`
                : h.completion === "no_placeholders"
                  ? "清除占位后完成"
                  : h.completion === "decisions_cleared"
                    ? h.title.includes("审查报告")
                      ? "逐条决定后完成"
                      : "逐条裁决后完成"
                    : "落点出现"
          }`,
      );
    }
    lines.push(
      "上述事项由人完成；有文件不代表已获批准。缺少必要人工确认时暂停受影响操作，只可推进无依赖、可逆的准备。",
      "执行中若另需人协助，按「决策暂停策略」里的格式写进 .ccode/help-wanted.md；是否继续严格遵守本任务书的「决策暂停策略」。",
    );
  }
  if (step.skills.length > 0) {
    const required = new Set(step.requiredSkills ?? step.skills);
    lines.push("", "## 本步骤技能");
    for (const name of step.skills) {
      const prefix = required.has(name) ? "必需" : "可选";
      if (!skillMeta) {
        lines.push(`- ${prefix}：${name}`);
      } else if (name in skillMeta) {
        const desc = skillMeta[name];
        lines.push(desc ? `- ${prefix}：${name}：${desc}` : `- ${prefix}：${name}`);
      } else {
        lines.push(`- ${prefix}：${name}（未安装，可在技能页新建或导入）`);
      }
    }
    lines.push(
      "必需技能缺失时先记录帮助请求；可选技能缺失可继续，但不得假装已执行其检查。",
      "技能正文里的读取/产出路径若与本文件（预期产物、项目资源、验收条件）不一致，一律以本文件为准。",
    );
    // 写作红线只给写稿 / 出大纲 / 渲染的步骤（2026-11-05：检索、精读步每次都带着这一句，读了只会困惑）
    if (step.skills.some((name) => WRITING_SKILLS.has(name))) {
      lines.push(
        "写作红线以写作/渲染技能为准，即使本文件简报写了相反的话：不凑字数；禁止把「待绘制」当图；G1 及内部策划/审计代号不准进稿件；摘要不准出现 [待核实]；保留的摘要级来源必须在句中降级（定稿步经人拍板可移出非核心仅摘要引用）；PDF 首页必须可读。不得把大纲或项目「目标篇幅」改写成必须凑到的词数，也不得把「文件非空」当成渲染通过。",
      );
    }
  }
  const resources = stepResources(step, cfg);
  if (resources.length > 0) {
    lines.push("", "## 项目资源（只读引用，勿复制到本工作区）");
    lines.push(...resourceLines(resources, projectRoot, (step.resources ?? []).length > 0));
  }
  const inputPatterns = [
    ...(step.inputs ?? []),
    ...(step.optionalInputs ?? []),
    ...((step.anyOfInputs ?? []).flat()),
  ]
    .map((x) => x.trim().replace(/\\/g, "/"))
    .filter(Boolean);
  const wildcardMatches = (value: string, pattern: string) => {
    if (pattern.endsWith("/")) {
      const dir = pattern.replace(/\/+$/, "");
      return value === dir || value.startsWith(`${dir}/`);
    }
    const escaped = pattern.replace(/[.+^${}()|[\\]\\\\]/g, "\\$&");
    return new RegExp(`^${escaped.replace(/\*/g, ".*")}$`).test(value);
  };
  const isInternalOrBackupArtifact = (relative: string, base: string) =>
    relative === "notes/inbox.md" ||
    relative === "papers/watch-seen.md" ||
    relative === "papers/reading-list.md" ||
    /-副本(?:\.[^/]+)?$/i.test(base);
  const scopedArtifacts =
    inputPatterns.length === 0
      ? (artifacts ?? []).filter((artifact) => {
          const path = artifact.path.replace(/\\/g, "/");
          const root = projectRoot.replace(/\\/g, "/");
          const relative = path.startsWith(`${root}/`)
            ? path.slice(root.length + 1)
            : path;
          const base = relative.split("/").pop() ?? relative;
          return !isInternalOrBackupArtifact(relative, base);
        })
      : (artifacts ?? []).filter((artifact) => {
          const path = artifact.path.replace(/\\/g, "/");
          const root = projectRoot.replace(/\\/g, "/");
          const relative = path.startsWith(`${root}/`)
            ? path.slice(root.length + 1)
            : path;
          const base = relative.split("/").pop() ?? relative;
          if (isInternalOrBackupArtifact(relative, base)) return false;
          return inputPatterns.some(
            (pattern) =>
              wildcardMatches(relative, pattern) || wildcardMatches(base, pattern),
          );
        });
  if (scopedArtifacts && scopedArtifacts.length > 0) {
    lines.push("", "## 上一步产物（提货单）");
    for (const a of scopedArtifacts) {
      lines.push(
        `- ${a.name}：${a.path}（md5 ${a.hash.slice(0, 8)}，来自「${a.producedBy}」）`,
      );
    }
    lines.push(
      "产物文件按路径直接读取，勿复制；产出请按本步「预期产物」落盘，保存进项目后自动登记供下游读取。",
    );
  }
  if (cfg.artifactDir?.trim()) {
    const artifactRel = cfg.artifactDir.replace(/^[/\\]+/, "").replace(/[/\\]+$/, "");
    lines.push(
      "",
      "## 产物目录",
      `大型派生产物（清洗后数据、实验原始结果、渲染成品）写入本工作区的 \`${artifactRel}/\` 或 \`output/\`（相对路径），不进 git；评审合并进主仓时自动带到项目根同名目录。`,
      `文献 PDF 是外部获取的原始资料，直接写入 \`${projectRoot}/papers/\`（项目根绝对路径），不进 git。`,
      "清单/摘要里记录产物一律用项目根相对路径（如 artifacts/xxx.csv），不要写本工作区绝对路径。本工作区只提交源稿、脚本与清单。",
      // 2026-10-22 实证：检索步把 14 个脚本写进 artifacts/，收尾提交不了又整体搬家
      `要提交、能重跑出产物的脚本放简报指定的位置，简报没指定就放 \`scripts/\`（进 git）；\`${artifactRel}/\` 不进 git，只放一次性调试脚本和接口缓存。`,
    );
  }
  lines.push(
    "",
    "## 收尾",
    "达到完成标准后再把剩余源稿、脚本与清单全部提交——不提交，系统会认为这一步仍在进行中。中途提交只存档，停工门见上文「决策暂停策略」。",
    // 2026-11-03 实证：Codex 沙箱写不到主仓 .git/objects、本机没配署名，agent 提交失败后报「2 步失败」吓到人
    "提交因权限或没配 git 署名失败时别重试、别改 git 配置，回复里说明即可，人会在评审页提交。",
    "派生产物只写本工作区产物目录（评审合并后自动进项目根对应目录）；文献 PDF 写项目根 papers/。绕开这两条（例如派生产物直写项目根）的产物属于未验收产物，不保证保留。",
    // 2026-11-21 用户：对话结尾给了很多执行建议，回到任务面板不知下一步该点什么
    "收尾提交前顺手在本工作区写一份 `.ccode/next-actions.json`（不进 git，供 Mesa 步骤卡展示「下一步建议」导航卡）：字段 `{ \"readiness\": \"ready\"|\"blocked\", \"summary\": \"一句话主线结论\", \"optional\": [{\"id\":\"...\",\"label\":\"一句话做什么\",\"detail\":\"可选补充\",\"action\":\"fetch_pdf\"|\"return_step\"|\"remember\"|\"open_file\"|\"spot_check\"|\"confirm_pending\"|\"continue_chat\",\"buttonText\":\"短按钮名\",\"targetStep\":\"退回目标步骤名\",\"topics\":\"预填退回/找新文献主题\",\"reads\":\"补文献时预填精读已有的篇目\",\"reason\":\"预填退回原因\",\"priorityDois\":[\"优先补全文的DOI\"],\"memoryText\":\"要记进项目知识的一句话\",\"file\":\"相对路径\"}], \"handedOff\": \"已写入交接文件、无需人现在操心的一句话\" }`（其中 `spot_check` 仅限精读步「抽查 3 篇笔记」面板；打开图表清单、核对报告等文件一律用 `open_file` 配 `file`）；没有顺手可做项时 `optional` 留空数组。",
    // P1b（§7.6）：负责人交差说明固定三段与接单复述（精简口径，控 TASK.md 体积）
    "接多项待办先简复述；每轮交差末尾按「做了什么 / 要你判断的 / 对下游的影响」三段写清。",
  );
  return `${lines.join("\n")}\n`;
}
