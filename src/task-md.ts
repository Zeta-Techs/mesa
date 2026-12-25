import { applyStepParams, checkSectionLines } from "./task-packs.ts";
import { peekSectionLines } from "./peek.ts";
import { litSourceSectionLines, PENDING_SETTINGS_NOTE } from "./task-md-sections.ts";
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
import { stepFillsAnySlot, resolveSkillRefs, type SkillProvides } from "./skill-slots.ts";
import { followSwappedSkills, swappedSkillLines } from "./skill-contracts.ts";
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
const WRITING_SKILLS = [
  "review-writing",
  "research-writing",
  "review-framework",
  "review-figures",
  "quarto-render",
  "proposal-writer",
  "nsfc-grant-writer",
  "rebuttal-crafter",
];

/** 验收条件写给模型看：machine: 是 Mesa 自动核对的写法，换成一句人话；预期产物已列过的文件不再重复 */
function readableCriteria(criteria: readonly string[], artifacts: readonly string[]): string[] {
  const out: string[] = [];
  for (const raw of criteria) {
    const line = raw.trim();
    const m = /^machine:([a-z-]+):(.+)$/.exec(line);
    if (!m) {
      if (line) out.push(line);
      continue;
    }
    const [target, ...rest] = m[2]!.split("::");
    const arg = rest.join("::");
    switch (m[1]) {
      case "file":
        if (!artifacts.includes(target!)) out.push(`${target} 已生成`);
        break;
      case "optional-empty":
        break;
      case "contains":
        out.push(`${target} 里有「${arg}」`);
        break;
      case "not-contains":
        out.push(`${target} 里没有「${arg}」`);
        break;
      case "records":
      case "records-allow-empty":
        out.push(`${target} 每条都有 ${arg.replace(/,/g, "、")}`);
        break;
      case "count":
        out.push(`${target!.replace(/>=(\d+)$/, " 至少 $1 个")}`);
        break;
      case "same-ids":
        out.push(`${target} 与 ${arg} 的 id 一一对应`);
        break;
      default:
        out.push(line);
    }
  }
  return out;
}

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
  // 先说这一步做什么、交什么，再说口径与环境（2026-12-25）：人打开任务书第一眼看到的就是任务本身
  lines.push(
    "## 这一步做什么",
    // {skill:锚名} 占位在此解析成实际挂载的技能名：换技能后正文指令跟随，
    // 不再与本步骤技能段打架；空缺锚保留原样（开工弹层的校验会提醒）
    followSwappedSkills(resolveSkillRefs(step.brief.trim(), step.skills, providesByName).text, step, cfg.steps ?? [], providesByName) ||
      "（在 .ccode/project.toml 的 steps.brief 中补充本步骤任务简报）",
    "",
  );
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
      PENDING_SETTINGS_NOTE,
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
      "前面步骤已经定下的，本步沿用、不再重问；本步「已定方向」有更新的以本步为准。",
      "",
    );
  }
  if (decisions && decisions.length > 0) {
    lines.push(
      "## 已定方向",
      ...decisions.map((d) => `- ${d.q}：${d.answer}`),
      "",
      "人已经定下的，与下文冲突时以本节为准。",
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
      "整个项目都照办：标「已定」的遇到同类问题直接照办、不要再问，标「不做」的不要再提。",
      "",
    );
  }
  if (profile.trim()) {
    lines.push(
      "## 研究档案（跨项目）",
      profile.trim(),
      "",
      "人在各个项目通用的习惯，和本步有关的照办；冲突时以项目知识和本任务书为准。",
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
      "必需的缺了先说明，不找替代；可选的缺了照常做。",
      // 流程贯通（2026-11-06）：下游发现上游的问题走回头入口，不在本步悄悄改上游的产物（那样上游那一步的评审就被绕过了）
      "上游的文件有问题不要直接改：在报告写清出处，或跑 `mesa_helper rework --to <上游> --topic … --reason …` 提单。",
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
      "上游「## 已批准问题与范围」「## 已批准设计」里状态为已批准的才算定了，其余保持候选。「已定方向」里批准了的，开工先把上游那一节的批准状态改成已批准，记上日期和补充的约定；只动这几行，不算改上游。",
      "",
    );
  }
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
  // 编译脚本一条就几千字符，放到最后，别把正文隔断
  const scriptLines: string[] = [];
  if (runScripts.length > 0) {
    scriptLines.push("", "## 本步骤脚本（Windows）", "简报里说「run 脚本 <名字>」时按下面的命令执行，在本工作区根目录运行：");
    for (const r of runScripts) {
      const win = r.commandWindows?.trim();
      if (win) {
        scriptLines.push(
          `- ${r.name}`,
          `  - 命令工具是 PowerShell 时：\`${win}\``,
          `  - 命令工具是 Git Bash 时：\`${r.command.trim()}\``,
        );
      } else {
        scriptLines.push(`- ${r.name}：\`${r.command.trim()}\``);
      }
    }
    if (runScripts.some((r) => !r.commandWindows?.trim() && looksPosixShell(r.command))) {
      scriptLines.push(
        "没给 PowerShell 写法的条目用 Git Bash 执行（一般在 C:\\Program Files\\Git\\bin\\bash.exe），不要改写。",
      );
    }
  }
  // 读 PDF 的步骤：Claude Code 的 Read 按页读 PDF 要 pdftoppm（poppler）转页图，没装就报错，
  // Agent 只抽文字层、图一张没看（2026-10-23 HER 精读步实证，Windows）。macOS 默认也没有 poppler（要 Homebrew 另装），
  // 论文常超过 10 页、必须按页读，同样会撞上。PyMuPDF 是 Mesa 依赖检查里的一项
  // 2026-10-23 HER 大纲步：输入写「17 篇原文 PDF（路径见项目资源）」、项目资源挂着 PDF，也要读
  const readsPdf =
    stepFillsAnySlot(step.skills, ["lit-notes", "review-figures"], providesByName) ||
    [...(step.inputs ?? []), ...(step.optionalInputs ?? [])].some((p) => /pdf/i.test(p)) ||
    stepResources(step, cfg).some((r) => r.path.toLowerCase().endsWith(".pdf"));
  // 跑 Python 用 MESA_PYTHON（各平台，project-context.ts pythonHints）；Windows 另有两条：
  // Mesa 补的 PYTHONIOENCODING 遇 -I / -E 失效（隔离模式忽略全部 PYTHON* 环境变量），
  // 中文系统回落 GBK，打印 Č、² 即 UnicodeEncodeError（2026-10-22 实测：Claude Code 读外部数据时习惯加 -I）
  lines.push("", "## 本机 Python", ...pythonHints(isWindows).map((line) => `- ${line}`));
  if (readsPdf) {
    lines.push(
      isWindows
        ? "- 读 PDF 报 `pdftoppm is not installed` 时用 PyMuPDF：`page.get_text()` 抽字；看图先 `page.get_pixmap(dpi=150).save(\"artifacts/p5.png\")` 存成图片再读，不要只凭图注写图里的内容。"
        : "- 读 PDF 报 `pdftoppm is not installed` 时用 PyMuPDF：`page.get_text()` 抽字；看图先 `page.get_pixmap(dpi=150).save(\"artifacts/p5.png\")` 存成图片再读，不要只凭图注写图里的内容。",
    );
  }
  if (step.brief.includes("lit_records.py") || stepFillsAnySlot(step.skills, ["lit-search", "lit-notes", "review-framework"], providesByName)) {
    lines.push(
      isWindows
        ? "- 文献脚本：用 `& $env:MESA_PYTHON $env:MESA_LIT_RECORDS <子命令>`（Git Bash 写 `\"$MESA_PYTHON\" \"$MESA_LIT_RECORDS\"`；空时用技能目录 `scripts/lit_records.py`）。"
        : "- 文献脚本：直接跑 `\"$MESA_PYTHON\" \"$MESA_LIT_RECORDS\" <子命令>`（空时用技能目录 `scripts/lit_records.py`）。",
    );
  }
  if ((step.decisions?.length ?? 0) > 0) {
    lines.push(
      "",
      "## 决策摘要（先看方案，再由人决定）",
      "要人定的事先给方案：有哪几种可行方案、推荐哪个及证据位置、代价/不确定性、没定之前能做到哪。推荐不是批准。上游写过的直接引用。",
    );
  }
  const acceptanceCriteria = readableCriteria(step.acceptanceCriteria ?? [], step.expectedArtifacts);
  if (acceptanceCriteria.length > 0) {
    lines.push("", "## 验收条件", ...acceptanceCriteria.map((criterion) => `- ${criterion}`), "没核验的如实写，人工批准不代填。");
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
      "必办的没做完，只做不依赖它的部分；有文件不代表已获批准。",
    );
  }
  if (step.skills.length > 0) {
    const required = new Set(step.requiredSkills ?? step.skills);
    lines.push("", "## 本步骤技能");
    for (const name of step.skills) {
      // 顶替必需技能的那一个同样必需
      const prefix = required.has(name) || providesByName?.[name]?.some((slot) => required.has(slot)) ? "必需" : "可选";
      if (!skillMeta) {
        lines.push(`- ${prefix}：${name}`);
      } else if (name in skillMeta) {
        // 技能说明 CLI 自己会列，这里只点名（2026-12-25：检索步光这一行就多出三百字）
        lines.push(`- ${prefix}：${name}`);
      } else {
        lines.push(`- ${prefix}：${name}（未安装，可在技能页新建或导入）`);
      }
    }
    lines.push(
      "必需的没装先说明；可选的没装照常做，但不得假装用过。路径和口径与技能不一致时，一律以本文件为准。",
    );
    // 写作红线只给写稿 / 出大纲 / 渲染的步骤（2026-11-05：检索、精读步每次都带着这一句，读了只会困惑）
    if (stepFillsAnySlot(step.skills, WRITING_SKILLS, providesByName)) {
      lines.push(
        "写作红线：不凑字数，大纲里的「目标篇幅」不是必须凑到的词数；禁止把「待绘制」当图；内部编号和审计用语不准进稿件；摘要不准出现 [待核实]；只有摘要的来源必须在句中降级；PDF 首页必须可读。",
      );
    }
  }
  const swapped = swappedSkillLines(step, cfg.steps ?? [], providesByName, isWindows);
  if (swapped.length > 0) lines.push("", ...swapped);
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
      `大文件（处理后的数据、原始结果、渲染成品）写进 \`${artifactRel}/\` 或 \`output/\`，不进 git，保存进项目时自动带回；直接写到项目根的不算交付。`,
      `文献 PDF 直接写入 \`${projectRoot}/papers/\`，不改名、不进 git。能重跑出产物的脚本放简报指定的位置，简报没指定就放 \`scripts/\`（进 git）。`,
      "清单和报告里的路径写项目根相对路径（如 artifacts/xxx.csv）。",
    );
  }
  lines.push(
    "",
    "## 收尾",
    "做到完成标准后，把源稿、脚本与清单全部提交——不提交，系统会认为这一步仍在进行中。提交因权限或没配 git 署名失败时别重试、别改 git 配置，回复里说明，人会在评审页提交。",
    "最后的回复按「做了什么 / 要你判断的 / 对下游的影响」三段写。",
    ...scriptLines,
  );
  return `${lines.join("\n")}\n`;
}
