//! 聊天输入框斜杠命令面板的纯逻辑（tests/slash-commands.test.ts）。
//! 命令表是**保守常用集**：matrix 只源码级实证过 /model、/effort（claude/kimi）、
//! /model set（gemini）等少数命令，各家 TUI 没有全量斜杠命令调研；
//! 表内命令写错的代价只是 CLI 回一句「未知命令」，不破坏会话。选错/缺失都往这里补。

export interface SlashCommand {
  /** 含前导 / */
  cmd: string;
  /** 中文一句话说明 */
  hint: string;
}

const HELP: SlashCommand = { cmd: "/help", hint: "查看 CLI 内置命令" };

const TABLE: Record<string, SlashCommand[]> = {
  claude: [
    { cmd: "/model", hint: "切换模型" },
    { cmd: "/effort", hint: "切换思考档位" },
    { cmd: "/compact", hint: "压缩上下文" },
    { cmd: "/clear", hint: "清空会话重新开始" },
    { cmd: "/init", hint: "生成项目说明文件" },
    { cmd: "/review", hint: "让 Agent 评审改动" },
    HELP,
  ],
  codex: [
    { cmd: "/model", hint: "切换模型" },
    { cmd: "/compact", hint: "压缩上下文" },
    { cmd: "/diff", hint: "查看当前改动" },
    { cmd: "/status", hint: "查看会话状态" },
    { cmd: "/plan", hint: "先出计划再动手" },
    { cmd: "/review", hint: "让 Agent 评审改动" },
    { cmd: "/goal", hint: "设一个目标，它会一直做到完成" },
    { cmd: "/new", hint: "开始新会话" },
    HELP,
  ],
  kimi: [
    { cmd: "/model", hint: "切换模型（吃别名）" },
    { cmd: "/effort", hint: "切换思考档位" },
    // Kimi Code 2.3 实证：单数 /permission，弹三档选择器，聊天层出卡片选
    { cmd: "/permission", hint: "切换权限模式" },
    HELP,
  ],
  gemini: [
    { cmd: "/model", hint: "切换模型" },
    { cmd: "/clear", hint: "清空会话重新开始" },
    HELP,
  ],
  qwen: [
    { cmd: "/model", hint: "切换模型" },
    // 0.22.0 bundle 实证 /effort 直切命令（effortCommand；0.21.1 无）
    { cmd: "/effort", hint: "切换思考档位（0.22+）" },
    { cmd: "/clear", hint: "清空会话重新开始" },
    HELP,
  ],
  opencode: [
    { cmd: "/compact", hint: "压缩上下文" },
    { cmd: "/models", hint: "打开模型选择器（在露出的终端里用方向键完成）" },
    HELP,
  ],
  codebuddy: [
    { cmd: "/login", hint: "登录官方账号（会打开浏览器）" },
    HELP,
  ],
  // cursor / grok 的斜杠命令未做源码级全量调研，只给 /help，写错的代价是 CLI 回「未知命令」
  cursor: [HELP],
  grok: [HELP],
  agy: [
    { cmd: "/model", hint: "切换模型" },
    { cmd: "/effort", hint: "切换思考档位" },
    { cmd: "/clear", hint: "清空会话重新开始" },
    { cmd: "/fork", hint: "从当前会话分叉" },
    { cmd: "/plan", hint: "切换到计划模式" },
    HELP,
  ],
};

// Claude Code 的 Agent id 是 claude-code：表里原只登记了 claude，Claude Code 用户的斜杠面板只剩 /help（2026-10-17 发现）
TABLE["claude-code"] = TABLE.claude!;

export interface DynamicSlashCommand {
  name: string;
  description?: string | null;
  inputHint?: string | null;
}

/** 该 Agent 的斜杠命令清单；未收录的 Agent 只给 /help 兜底 */
export function slashCommandsFor(
  agentId: string | null | undefined,
): SlashCommand[] {
  return (agentId && TABLE[agentId]) || [HELP];
}

/** 常见 CLI 原生命令的中文简称表（CLI 仅给裸名或英文长句时优先展示简洁中文） */
const COMMON_HINTS: Record<string, string> = {
  "/model": "切换模型",
  "/models": "查看或切换模型",
  "/effort": "切换思考档位",
  "/compact": "压缩上下文",
  "/autocompact": "设置自动压缩阈值",
  "/clear": "清空会话重新开始",
  "/new": "开始新会话",
  "/init": "生成项目说明文件",
  "/review": "让 Agent 评审改动",
  "/security-review": "安全审查改动",
  "/context": "查看上下文占用",
  "/usage": "查看额度与用量",
  "/cost": "查看当前会话费用",
  "/status": "查看会话状态",
  "/diff": "查看当前改动",
  "/plan": "先出计划再动手",
  "/goal": "设一个目标，它会一直做到完成",
  "/fork": "从当前会话分叉",
  "/resume": "恢复历史会话",
  "/rename": "重命名当前会话",
  "/config": "查看或修改配置",
  "/permissions": "查看权限规则",
  "/permission": "切换权限模式",
  "/mcp": "管理 MCP 服务",
  "/agents": "查看可用子 Agent",
  "/list-agents": "列出子 Agent",
  "/memory": "编辑记忆文件",
  "/fast": "切换快速模式",
  "/focus": "切换专注模式",
  "/output-style": "切换输出风格",
  "/insights": "生成使用洞察",
  "/recap": "回顾当前会话摘要",
  "/reload-plugins": "重载插件",
  "/reload-skills": "重载技能",
  "/login": "登录官方账号",
  "/help": "查看 CLI 内置命令",
};

/**
 * 合并 CLI 原生协议实时通告的动态斜杠命令（ACP available_commands_update / Claude init）与静态保底表：
 * - 动态表为空时原样返回静态表；
 * - 动态表非空时以 CLI 实报命令为准（避免推销本版不存在的命令），过滤双下划线内部命令；
 *   Codex、OpenCode 只报技能与自定义命令、不报自带的那几条，所以在静态表后面接着列；
 * - 已知命令优先保留简洁中文说明并排在最前，其余命令依次展示原生说明 / 参数提示，无说明留空（不重复铺「CLI 原生命令」）。
 */
export function mergeSlashCommands(
  agentId: string | null | undefined,
  dynamic?: readonly DynamicSlashCommand[] | null,
): SlashCommand[] {
  const base = slashCommandsFor(agentId);
  if (!dynamic || dynamic.length === 0) return base;
  const staticHint = new Map<string, string>();
  const baseOrder = new Map<string, number>();
  base.forEach((item, idx) => {
    const k = item.cmd.toLowerCase();
    staticHint.set(k, item.hint);
    baseOrder.set(k, idx);
  });
  const curated: Array<{ item: SlashCommand; order: number }> = [];
  const described: SlashCommand[] = [];
  const bare: SlashCommand[] = [];
  const seen = new Set<string>();
  for (const raw of dynamic) {
    const clean = raw.name.trim().replace(/^\/+/, "");
    if (!clean || clean.startsWith("__")) continue;
    const cmd = `/${clean}`;
    const key = cmd.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const known = staticHint.get(key) ?? COMMON_HINTS[key];
    const desc = raw.description?.trim() ?? "";
    const inputHint = raw.inputHint?.trim() ?? "";
    const hint = known ?? (desc || (inputHint ? `参数：${inputHint}` : ""));
    const item = { cmd, hint };
    const order = baseOrder.get(key);
    if (order !== undefined) {
      curated.push({ item, order });
    } else if (hint) {
      described.push(item);
    } else {
      bare.push(item);
    }
  }
  curated.sort((a, b) => a.order - b.order);
  if (agentId === "codex" || agentId === "opencode") {
    const rest = base.filter((c) => !seen.has(c.cmd.toLowerCase()));
    return [...rest, ...curated.map((c) => c.item), ...described, ...bare];
  }
  const out = [...curated.map((c) => c.item), ...described, ...bare];
  return out.length > 0 ? out : base;
}

/** 按关键词过滤（query 不含前导 /）：前缀命中排前，子串命中排后，组内保持原有顺序 */
export function filterSlashCommands(
  list: SlashCommand[],
  query: string,
): SlashCommand[] {
  const q = query.toLowerCase();
  if (!q) return list;
  const prefix: SlashCommand[] = [];
  const contains: SlashCommand[] = [];
  for (const c of list) {
    const name = c.cmd.slice(1).toLowerCase();
    if (name.startsWith(q)) prefix.push(c);
    else if (name.includes(q)) contains.push(c);
  }
  return [...prefix, ...contains];
}

/** 输入框内容是否处于「斜杠命令输入中」：/ 开头、无空格无换行（有空格=进入参数阶段，面板收起） */
export function slashQueryOf(value: string): string | null {
  if (!value.startsWith("/") || value.includes(" ") || value.includes("\n"))
    return null;
  return value.slice(1);
}
