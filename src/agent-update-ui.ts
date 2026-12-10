import type { AgentCmdResult } from "./agent-install";

/** 后端 `agent-update-phase-<agent_id>` 推送的实时阶段信息 */
export interface AgentUpdatePhaseInfo {
  phase: "queued" | "running" | "verifying";
  method?: string;
  queueAhead?: number | null;
  queueHolder?: string | null;
  batched?: boolean;
  batchPeers?: string[];
}

/** 更新命令成功退出且前后版本号相同（如 CLI 自更新提示「已是最新版本」） */
export function isAlreadyLatestResult(res: AgentCmdResult | null | undefined): boolean {
  return Boolean(res?.ok && res.versionBefore && res.versionAfter && res.versionBefore === res.versionAfter);
}

/**
 * 最新版检查结果是否仍应判为「有新版」。检查要跑十来秒，期间刚更新完的 CLI 会被一份
 * 更新前采样的旧结果覆盖：检查里记的本机版本与列表当前版本对不上时，这份 outdated 已过时，不采信
 */
export function checkSaysOutdated(
  info: { installed?: string | null; outdated: boolean } | null | undefined,
  installedVersion: string | null | undefined,
): boolean {
  if (!info?.outdated) return false;
  if (info.installed && installedVersion && info.installed !== installedVersion) return false;
  return true;
}

export type AgentNavUpdateState =
  | { kind: "uninstalled" }
  | { kind: "queued"; action: "install" | "update"; label: "排队"; title: string }
  | { kind: "running"; action: "install" | "update"; label: "安装" | "更新"; title: string }
  | { kind: "done-ok"; alreadyLatest: boolean; label: "已安装" | "已最新" | "已更新"; title: string }
  | { kind: "done-cancelled"; label: "已取消"; title: string }
  | { kind: "done-err"; action: "install" | "update"; label: "安装失败" | "失败"; title: string }
  | { kind: "outdated"; latest: string | null; title: string }
  | { kind: "idle" };

export interface AgentNavUpdateInput {
  agentLabel: string;
  installed: boolean;
  updating: boolean;
  phase?: AgentUpdatePhaseInfo | null;
  cmdKind?: "update" | "install";
  result?: AgentCmdResult;
  outdated: boolean;
  latest?: string | null;
}

/**
 * 连接页左栏 Agent 项右侧状态徽标：
 * - 区分「排队」与真正在跑的「更新 / 安装」，两字紧凑宽度，避免把 Qwen Code / Claude Code 挤断
 * - 点击「↑」或「全部更新」后原地经历「排队 → 更新 → 已更新 · N（8s 后收归 N）」或「失败 · N」
 */
export function agentNavUpdateState(input: AgentNavUpdateInput): AgentNavUpdateState {
  const { agentLabel, installed, updating, phase, cmdKind, result, outdated, latest } = input;
  if (updating) {
    const action = cmdKind ?? (installed ? "update" : "install");
    if (phase?.phase === "queued") {
      const waitPart = phase.queueHolder
        ? `等待 ${phase.queueHolder} 完成${phase.queueAhead && phase.queueAhead > 1 ? `（前面还有 ${phase.queueAhead} 个）` : ""}`
        : phase.queueAhead
          ? `前面还有 ${phase.queueAhead} 个`
          : "等待前一项完成";
      return {
        kind: "queued",
        action,
        label: "排队",
        title: `${agentLabel} 排队中：${waitPart}，点击查看进度`,
      };
    }
    const latestFmt = formatCliVersion(latest);
    return {
      kind: "running",
      action,
      label: action === "install" ? "安装" : "更新",
      title:
        action === "install"
          ? `正在安装 ${agentLabel}，点击查看进度`
          : phase?.phase === "verifying"
            ? `正在核对 ${agentLabel} 新版本，点击查看`
            : `正在更新 ${agentLabel}${latestFmt ? ` 到 ${latestFmt}` : ""}，点击查看进度`,
    };
  }
  if (result) {
    const action = cmdKind ?? (installed ? "update" : "install");
    if (result.cancelled) {
      return {
        kind: "done-cancelled",
        label: "已取消",
        title: `已取消 ${agentLabel} ${action === "install" ? "安装" : "更新"}`,
      };
    }
    if (result.ok) {
      const alreadyLatest = action === "update" && isAlreadyLatestResult(result);
      const before = formatCliVersion(result.versionBefore);
      const after = formatCliVersion(result.versionAfter);
      const label = action === "install" ? "已安装" : alreadyLatest ? "已最新" : "已更新";
      const title =
        action === "install"
          ? `${agentLabel} 已安装${after ? `（${after}）` : ""}`
          : alreadyLatest
            ? `${agentLabel} 已是最新版本${after ? `（${after}）` : ""}`
            : `${agentLabel} 已更新${
                before && after ? `（${before} → ${after}）` : after ? `到 ${after}` : ""
              }`;
      return { kind: "done-ok", alreadyLatest, label, title };
    }
    return {
      kind: "done-err",
      action,
      label: action === "install" ? "安装失败" : "失败",
      title: `${agentLabel} ${action === "install" ? "安装失败" : "更新失败"}，点击查看输出`,
    };
  }
  if (!installed) return { kind: "uninstalled" };
  if (outdated) {
    const latestFmt = formatCliVersion(latest);
    return {
      kind: "outdated",
      latest: latest ?? null,
      title: latestFmt ? `有新版本 ${latestFmt}，点击更新` : "有新版本，点击更新",
    };
  }
  return { kind: "idle" };
}

export type AgentHeaderUpdateState =
  | { kind: "install"; running: boolean }
  | { kind: "running"; label: "安装中…" | "更新中…" | "排队中…" }
  | { kind: "done-ok"; label: "已安装" | "已是最新" | "已更新" }
  | { kind: "upstream-lag"; note: string; command: string }
  | { kind: "outdated"; latest: string | null; tuiPrefill: string | null }
  | { kind: "fallback-update"; label: "更新" | "重试"; tuiPrefill: string | null }
  | { kind: "hidden" };

export interface AgentHeaderUpdateInput {
  installed: boolean;
  installedVersion?: string | null;
  updating: boolean;
  phase?: AgentUpdatePhaseInfo | null;
  cmdKind?: "update" | "install";
  result?: AgentCmdResult;
  info?: {
    latest: string | null;
    outdated: boolean;
  };
  /** 首次 check_agent_updates 是否已返回：未返回前不闪「更新」按钮 */
  updateCheckReady: boolean;
  /** 本次会话里已跑过更新且确认已是最新时的本机版本（离线或无查询口渠道在 8s 提示收起后不再挂回「更新」） */
  confirmedVersion?: string | null;
  tuiPrefill: string | null;
  upstreamNote: string | null;
  upstreamCommand: string | null;
}

/** 连接页右侧组头右上角的安装 / 更新状态与按钮推导 */
export function agentHeaderUpdateState(input: AgentHeaderUpdateInput): AgentHeaderUpdateState {
  const {
    installed,
    installedVersion,
    updating,
    phase,
    cmdKind,
    result,
    info,
    updateCheckReady,
    confirmedVersion,
    tuiPrefill,
    upstreamNote,
    upstreamCommand,
  } = input;
  if (!installed) {
    return { kind: "install", running: updating };
  }
  if (updating) {
    if (phase?.phase === "queued") {
      return { kind: "running", label: "排队中…" };
    }
    return { kind: "running", label: cmdKind === "install" ? "安装中…" : "更新中…" };
  }
  if (result && !result.cancelled) {
    if (result.ok) {
      const alreadyLatest = cmdKind !== "install" && isAlreadyLatestResult(result);
      return {
        kind: "done-ok",
        label: cmdKind === "install" ? "已安装" : alreadyLatest ? "已是最新" : "已更新",
      };
    }
    return { kind: "fallback-update", label: "重试", tuiPrefill };
  }
  if (info?.outdated) {
    return { kind: "outdated", latest: info.latest, tuiPrefill };
  }
  const knownLatest = Boolean(info && !info.outdated && info.latest);
  const sessionConfirmed = Boolean(
    confirmedVersion &&
      (!installedVersion || confirmedVersion === installedVersion || confirmedVersion === "ok"),
  );
  if (knownLatest || sessionConfirmed) {
    if (upstreamNote && upstreamCommand) {
      return { kind: "upstream-lag", note: upstreamNote, command: upstreamCommand };
    }
    return { kind: "hidden" };
  }
  if (!updateCheckReady) {
    return { kind: "hidden" };
  }
  return { kind: "fallback-update", label: "更新", tuiPrefill };
}

/** 包管理器 / 渠道名转成面向用户的短标签 */
export function updateMethodLabel(
  method: string | null | undefined,
  batched = false,
): string | null {
  switch (method) {
    case "npm":
      return batched ? "npm 并行" : "npm";
    case "brew":
      return "Homebrew";
    case "self":
      return "自更新";
    case "winget":
      return "winget";
    case "uv":
      return "uv";
    case "script":
      return "官方脚本";
    default:
      return null;
  }
}

export interface AgentCardHeadline {
  tone: "queued" | "running" | "verifying" | "ok" | "cancelled" | "err";
  title: string;
  /** 已清洗统一的紧凑版本号变化（如 `v0.174.0 → v0.175.0` 或 `v0.175.0`） */
  versionSpan: string | null;
  methodLabel: string | null;
}

function buildVersionSpan(
  beforeRaw: string | null | undefined,
  afterRaw: string | null | undefined,
): string | null {
  const before = formatCliVersion(beforeRaw);
  const after = formatCliVersion(afterRaw);
  if (before && after && before !== after) return `${before} → ${after}`;
  return after ?? before ?? null;
}

/** 组头下方统一进度 / 结果卡的标题、版本与渠道徽标推导 */
export function agentCardHeadline(input: {
  agentLabel: string;
  cmdKind: "update" | "install";
  phase?: AgentUpdatePhaseInfo | null;
  installedVersion?: string | null;
  targetVersion?: string | null;
  result?: AgentCmdResult;
}): AgentCardHeadline {
  const { agentLabel, cmdKind, phase, installedVersion, targetVersion, result } = input;
  if (!result) {
    const methodLabel = updateMethodLabel(phase?.method, Boolean(phase?.batched));
    if (cmdKind === "install") {
      return {
        tone: phase?.phase === "queued" ? "queued" : phase?.phase === "verifying" ? "verifying" : "running",
        title:
          phase?.phase === "queued"
            ? `排队等待安装 ${agentLabel}`
            : phase?.phase === "verifying"
              ? `正在核对 ${agentLabel} 安装结果`
              : `正在安装 ${agentLabel}`,
        versionSpan: null,
        methodLabel,
      };
    }
    const versionSpan = buildVersionSpan(installedVersion, targetVersion);
    if (phase?.phase === "queued") {
      return {
        tone: "queued",
        title: `排队等待更新 ${agentLabel}`,
        versionSpan,
        methodLabel,
      };
    }
    if (phase?.phase === "verifying") {
      return {
        tone: "verifying",
        title: `正在核对 ${agentLabel} 新版本`,
        versionSpan,
        methodLabel,
      };
    }
    return {
      tone: "running",
      title: `正在更新 ${agentLabel}`,
      versionSpan,
      methodLabel,
    };
  }
  const methodLabel = updateMethodLabel(result.method);
  if (result.cancelled) {
    return {
      tone: "cancelled",
      title: cmdKind === "install" ? `已取消安装 ${agentLabel}` : `已取消更新 ${agentLabel}`,
      versionSpan: formatCliVersion(result.versionBefore),
      methodLabel,
    };
  }
  if (result.ok) {
    if (cmdKind === "install") {
      return {
        tone: "ok",
        title: `${agentLabel} 安装完成`,
        versionSpan: formatCliVersion(result.versionAfter),
        methodLabel,
      };
    }
    if (isAlreadyLatestResult(result)) {
      return {
        tone: "ok",
        title: `${agentLabel} 已是最新版本`,
        versionSpan: formatCliVersion(result.versionAfter),
        methodLabel,
      };
    }
    return {
      tone: "ok",
      title: `${agentLabel} 更新完成`,
      versionSpan: buildVersionSpan(result.versionBefore, result.versionAfter),
      methodLabel,
    };
  }
  return {
    tone: "err",
    title: cmdKind === "install" ? `${agentLabel} 安装失败` : `${agentLabel} 更新失败`,
    versionSpan: buildVersionSpan(result.versionBefore, result.versionAfter),
    methodLabel,
  };
}

/** 格式化已耗时（秒 → `11s` / `1m 05s`） */
export function formatElapsedSeconds(totalSec: number): string {
  const sec = Math.max(0, Math.floor(totalSec));
  if (sec < 60) return `${sec}s`;
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${m}m ${String(s).padStart(2, "0")}s`;
}

/** 检测流式输出末尾是否出现等待用户手动应答的提示（决定是否自动展开交互输入行） */
export function needsInteractiveInput(collapsedOutput: string): boolean {
  const tail = collapsedOutput
    .trimEnd()
    .split("\n")
    .slice(-3)
    .join("\n")
    .toLowerCase();
  if (!tail) return false;
  return (
    tail.includes("[y/n]") ||
    tail.includes("(y/n)") ||
    tail.includes("[y/n/a]") ||
    tail.includes("press enter") ||
    tail.includes("enter to continue") ||
    tail.includes("password:") ||
    tail.includes("passphrase:") ||
    tail.includes("continue?") ||
    tail.includes("proceed?") ||
    tail.includes("overwrite?")
  );
}

/** 从流式输出中挑出最值得在收起态单行展示的当前进度/最新一行 */
export function latestMeaningfulLogLine(collapsedOutput: string): string | null {
  const lines = collapsedOutput
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length === 0) return null;
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!;
    if (line.startsWith("已启动 ") && i < lines.length - 1) continue;
    return line;
  }
  return lines[lines.length - 1] ?? null;
}

/**
 * 收集可纳入「一键全部更新」的 Agent ID 列表：
 * - 已安装、确有新版（与 checkSaysOutdated 同口径）
 * - 排除需要完整终端方向键操作的交互式 TUI（interactiveTui）
 * - 排除已经在更新中的项
 */
export function collectBatchUpdatableAgentIds(
  agentOrder: ReadonlyArray<{ id: string }>,
  detectedAgents: ReadonlyArray<{ id: string; binaryPath?: string | null; version?: string | null }>,
  updateMap: Record<
    string,
    { installed?: string | null; outdated: boolean; interactiveTui?: boolean } | undefined
  >,
  updating: Record<string, boolean>,
): string[] {
  const detById = new Map(detectedAgents.map((a) => [a.id, a]));
  const ids: string[] = [];
  for (const agent of agentOrder) {
    if (updating[agent.id]) continue;
    const det = detById.get(agent.id);
    if (!det?.binaryPath) continue;
    const info = updateMap[agent.id];
    if (!checkSaysOutdated(info, det.version)) continue;
    if (info?.interactiveTui) continue;
    ids.push(agent.id);
  }
  return ids;
}

/**
 * 把 CLI `--version` 原始输出洗成适合在连接页常显的紧凑版本号：
 * - 常规语义版本（如 `codex-cli 0.165.0`、`grok 1.0.100 (a43f92)`、`2.1.320 (Claude Code)`）→ `v0.165.0` / `v1.0.100` / `v2.1.320`
 * - 日期型版本（如 `2026.10.22-aaa8809`）→ `2026.10.22`（去掉短 commit 后缀）
 * - 识别不出数字版本时兜底返回裁剪后的原文；空串返回 null
 */
export function formatCliVersion(raw: string | null | undefined): string | null {
  const text = (raw ?? "").trim();
  if (!text) return null;
  const dateMatch = text.match(/\b(20\d{2}\.\d{1,2}\.\d{1,2})\b/);
  if (dateMatch) return dateMatch[1];
  const semverMatch = text.match(/\bv?(\d+\.\d+(?:\.\d+)?(?:-(?:alpha|beta|rc|preview|dev)[0-9A-Za-z.]*)?)\b/i);
  if (semverMatch) return `v${semverMatch[1]}`;
  return text.length > 16 ? `${text.slice(0, 16)}…` : text;
}

export interface CliUpdateSummaryItem {
  id: string;
  label: string;
  installed: string | null;
  latest: string | null;
}

/** 汇总本机已装且确有新版本的 CLI（与连接页 checkSaysOutdated 同口径，不采信过时采样） */
export function collectOutdatedCliUpdates(
  updateMap: Record<string, { installed?: string | null; latest?: string | null; outdated: boolean } | undefined>,
  detectedAgents: ReadonlyArray<{ id: string; binaryPath?: string | null; version?: string | null }>,
  agentCatalog: ReadonlyArray<{ id: string; label: string }>,
): CliUpdateSummaryItem[] {
  const detById = new Map(detectedAgents.map((a) => [a.id, a]));
  const out: CliUpdateSummaryItem[] = [];
  for (const agent of agentCatalog) {
    const det = detById.get(agent.id);
    if (!det?.binaryPath) continue;
    const info = updateMap[agent.id];
    if (!checkSaysOutdated(info, det.version)) continue;
    out.push({
      id: agent.id,
      label: agent.label,
      installed: formatCliVersion(det.version ?? info?.installed),
      latest: formatCliVersion(info?.latest),
    });
  }
  return out;
}

export interface RailToolBadge {
  count: number;
  label: string;
  title: string;
}

export interface RailToolUpdateSummary {
  profiles: RailToolBadge | null;
  skills: RailToolBadge | null;
  hasAny: boolean;
  launcherSummary: string | null;
}

/** 侧栏左下角「设置与工具」面板与按钮的 CLI / 技能更新小提示推导 */
export function railToolUpdateSummary(input: {
  cliUpdates: readonly CliUpdateSummaryItem[];
  builtinSkillUpdates: readonly string[];
  externalSkillUpdates?: readonly string[];
}): RailToolUpdateSummary {
  const { cliUpdates, builtinSkillUpdates, externalSkillUpdates = [] } = input;
  const profiles: RailToolBadge | null =
    cliUpdates.length > 0
      ? {
          count: cliUpdates.length,
          label: `${cliUpdates.length} 更新`,
          title: `可更新 CLI：${cliUpdates
            .map((item) =>
              item.installed && item.latest
                ? `${item.label}（${item.installed} → ${item.latest}）`
                : item.latest
                  ? `${item.label}（→ ${item.latest}）`
                  : item.label,
            )
            .join("、")}`,
        }
      : null;

  const builtinSet = new Set(builtinSkillUpdates);
  const extOnly = externalSkillUpdates.filter((name) => !builtinSet.has(name));
  const skillCount = builtinSet.size + extOnly.length;
  const skillParts: string[] = [];
  if (builtinSet.size > 0) {
    skillParts.push(`内置技能可更新：${[...builtinSet].join("、")}`);
  }
  if (extOnly.length > 0) {
    skillParts.push(`外部技能可更新：${extOnly.join("、")}`);
  }
  const skills: RailToolBadge | null =
    skillCount > 0
      ? {
          count: skillCount,
          label: `${skillCount} 更新`,
          title: skillParts.join("；"),
        }
      : null;

  const summaryParts: string[] = [];
  if (profiles) summaryParts.push(`${profiles.count} 个 CLI 可更新`);
  if (skills) summaryParts.push(`${skills.count} 个技能可更新`);

  return {
    profiles,
    skills,
    hasAny: Boolean(profiles || skills),
    launcherSummary: summaryParts.length > 0 ? summaryParts.join("，") : null,
  };
}
