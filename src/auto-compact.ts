/**
 * 上下文卡里的「自动压缩」下拉框（2026-12-24）：选项、标签与压缩点换算。
 * 各家怎么落、范围多大由后端 auto_compact.rs 定，这里只管显示。
 */

import type { ChatChannelSnapshot } from "./chat-channel";

/** 后端 AutoCompactStateDto */
export interface AutoCompactState {
  /** 这份设置管到哪（`<agent>/<模型>` 或配置文件路径）：同一份设置的几个标签共用一条改动记录 */
  key: string;
  /** launch = 随 Mesa 启动带上，只管 Mesa 里开的对话；cli = 写进这家自己的配置文件 */
  scope: "launch" | "cli";
  unit: "tokens" | "percent";
  /** null = 自动 */
  value: number | null;
  min: number;
  max: number;
  /** 选了 value 之后真正开始压缩的点（单位同 unit） */
  trigger: number | null;
  /** 自动时在窗口的百分之几压缩；null = 由 CLI 自己定、没有公开的数 */
  defaultPercent: number | null;
  configPath: string | null;
}

/** 圆环要实时数据与改阈值时需要的标签信息 */
export interface ContextTarget {
  tabId: string | null;
  profileId: string;
  /** 重开时会带的模型（启动模型）；空 = 按连接第一个 / CLI 默认 */
  model: string | null;
  /** 当前这次运行的标识（PTY id）；没在运行为 null */
  runKey: string | null;
  /** 当前这次运行的启动时刻：早于改阈值的时刻 = 还在按旧值跑 */
  startedAt: number | null;
  /** 结构化通道连着：可以直接向 CLI 要分类 */
  live: boolean;
  /** 重开前提醒后台任务用 */
  channel: ChatChannelSnapshot | null;
}

/** 标签状态 → 圆环要的标签信息；没选连接就 null */
export function contextTarget(
  tabId: string | null | undefined,
  status:
    | { profileId: string; launchModel: string | null; ptyId: string | null; running: boolean; startedAt: number | null }
    | null
    | undefined,
  channel: ChatChannelSnapshot | null | undefined,
): ContextTarget | null {
  if (!status?.profileId) return null;
  return {
    tabId: tabId ?? null,
    profileId: status.profileId,
    model: status.launchModel || null,
    runKey: status.running ? status.ptyId : null,
    startedAt: status.running ? status.startedAt : null,
    live: Boolean(
      status.running &&
        tabId &&
        channel?.connection === "connected" &&
        (channel.kind === "claude-native" || channel.kind === "acp"),
    ),
    channel: channel ?? null,
  };
}

/** 一次改动：什么时候改的、改之前是什么 */
export interface AutoCompactChange {
  key: string;
  at: number;
  before: AutoCompactState;
}

/** 正在跑的对话实际按哪个阈值：启动之后头一次改动之前的那份；启动后没改过就是现在这份 */
export function autoCompactAtRun(
  state: AutoCompactState | null,
  changes: readonly AutoCompactChange[],
  startedAt: number | null,
): AutoCompactState | null {
  if (!state || startedAt === null) return state;
  return changes.find((c) => c.key === state.key && c.at > startedAt)?.before ?? state;
}

/** 通道里能直接要到分类的家（context_usage.rs）；别家的通道只有总量，不白问一趟 */
export function liveBreakdownSupported(agentId: string | null | undefined): boolean {
  return agentId === "claude-code" || agentId === "qwen" || agentId === "grok" || agentId === "codebuddy";
}

const TOKEN_PRESETS = [1_000_000, 500_000, 400_000, 300_000, 200_000, 150_000, 100_000];
const PERCENT_PRESETS = [90, 80, 70, 60, 50, 40, 30];

export const AUTO_COMPACT_AUTO = "auto";

/** 下拉选项：自动排第一，其余从大到小；用户在别处写的非预设值也列出来，免得框里显示成别的 */
export function autoCompactOptions(
  state: AutoCompactState,
  window: number | null,
  fmt: (n: number) => string,
  autoPoint: number | null = null,
): { value: string; label: string }[] {
  const presets = (state.unit === "tokens" ? TOKEN_PRESETS : PERCENT_PRESETS).filter(
    (n) => n >= state.min && n <= state.max,
  );
  if (state.value !== null && !presets.includes(state.value)) {
    presets.push(state.value);
    presets.sort((a, b) => b - a);
  }
  const label = (n: number) => {
    if (state.unit === "tokens") return fmt(n);
    return window && window > 0 ? `${n}%（约 ${fmt(Math.round((window * n) / 100))}）` : `${n}%`;
  };
  const auto = autoPoint ? `${fmt(autoPoint)}，` : state.defaultPercent ? `${state.defaultPercent}%，` : "";
  return [
    { value: AUTO_COMPACT_AUTO, label: `自动（${auto}推荐）` },
    ...presets.map((n) => ({ value: String(n), label: label(n) })),
  ];
}

/** 对话占到多少 token 时会自动压缩；自动且没有公开默认值时不知道 */
export function autoCompactPoint(state: AutoCompactState | null, window: number | null): number | null {
  if (!state) return null;
  const ofWindow = (pct: number) => (window && window > 0 ? Math.round((window * pct) / 100) : null);
  if (state.value !== null && state.trigger !== null) {
    return state.unit === "tokens" ? state.trigger : ofWindow(state.trigger);
  }
  return state.defaultPercent ? ofWindow(state.defaultPercent) : null;
}

/** 下拉框下面的一行说明；自动时不写 */
export function autoCompactNote(state: AutoCompactState, fmt: (n: number) => string): string | null {
  if (state.scope === "cli") return `写进 ${state.configPath ?? "这家自己的配置文件"}，对它的所有对话生效`;
  if (state.value === null) return null;
  return state.trigger !== null && state.trigger !== state.value
    ? `约 ${fmt(state.trigger)} 时开始压缩，只管 Mesa 里开的对话`
    : "只管 Mesa 里开的对话";
}
