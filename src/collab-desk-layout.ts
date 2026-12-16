/**
 * 多栏协作桌布局与卡片解析纯逻辑：
 * - 2～4 栏任意列缝拖拽比例计算与规范化；
 * - 双击/点按钮 75%+ 专注放大与其余栏 44px 极简状态竖条布局计算；
 * - 协作桌布局元数据本地持久化（仅界面布局与昵称，不含密钥与聊天正文），关窗/热重启自动复桌；
 * - 指挥栏 `mesa_helper desk send|read|list` 命令识别，供对话流渲染为紧凑跨栏派发卡。
 */

import {
  DEFAULT_DESK_MAX_ROUNDS,
  MAX_DESK_PANES,
  type DeskMode,
  type DeskPaneConfig,
} from "./collab-desk.ts";
import { pathWithin, samePath } from "./path-utils.ts";
import type { CodingOverviewDto, PortInfoDto } from "./types.ts";

export const DESK_ACTIVE_LAYOUT_KEY = "ccode.collabDesk.activeLayout.v1";
export const MIN_DESK_PANE_PCT = 16;

export interface PersistedDeskLayout {
  paneIds: string[];
  paneOrder?: string[];
  viewMode?: "auto" | "list" | "multi";
  ownerScopeKey?: string | null;
  mode: DeskMode;
  allowAllCommand: boolean;
  maxRounds: number;
  budgetUsd?: number | null;
  paneWeights?: number[];
  paneMeta: Record<string, Omit<DeskPaneConfig, "tabId">>;
}

/** 生成 count 栏均分百分比（总和严格 100） */
export function equalPaneWeights(count: number): number[] {
  const n = Math.max(1, Math.min(MAX_DESK_PANES, Math.floor(count)));
  const each = Number((100 / n).toFixed(2));
  const out = Array.from({ length: n }, () => each);
  const sumExceptLast = out.slice(0, -1).reduce((a, b) => a + b, 0);
  out[n - 1] = Number((100 - sumExceptLast).toFixed(2));
  return out;
}

/** 将列宽权重规范为长度为 count、总和 100、每项 ≥ MIN_DESK_PANE_PCT 的合法数组 */
export function normalizePaneWeights(
  weights: readonly number[] | null | undefined,
  count: number,
): number[] {
  const n = Math.max(1, Math.min(MAX_DESK_PANES, Math.floor(count)));
  if (!weights || weights.length !== n) return equalPaneWeights(n);
  const clean = weights.map((w) => (Number.isFinite(w) && w > 0 ? w : 0));
  const total = clean.reduce((a, b) => a + b, 0);
  if (total <= 0) return equalPaneWeights(n);
  const minW = Math.min(MIN_DESK_PANE_PCT, Math.floor(100 / n));
  const scaled = clean.map((w) => Math.max(minW, (w / total) * 100));
  const scaledSum = scaled.reduce((a, b) => a + b, 0);
  const out = scaled.map((w) => Number(((w / scaledSum) * 100).toFixed(2)));
  const headSum = out.slice(0, -1).reduce((a, b) => a + b, 0);
  out[n - 1] = Number((100 - headSum).toFixed(2));
  return out;
}

/**
 * 拖动第 `leftIdx` 与 `leftIdx + 1` 栏之间的列缝：
 * 只调整相邻两栏宽度、总和不变，双方均守住 `MIN_DESK_PANE_PCT` 下限。
 */
export function resizeAdjacentPanes(
  weights: readonly number[],
  leftIdx: number,
  deltaPct: number,
): number[] {
  if (leftIdx < 0 || leftIdx + 1 >= weights.length || !Number.isFinite(deltaPct)) {
    return [...weights];
  }
  const base = normalizePaneWeights(weights, weights.length);
  const pairSum = base[leftIdx]! + base[leftIdx + 1]!;
  const minW = Math.min(MIN_DESK_PANE_PCT, pairSum / 2);
  const nextLeft = Math.max(minW, Math.min(pairSum - minW, base[leftIdx]! + deltaPct));
  const nextRight = pairSum - nextLeft;
  const out = [...base];
  out[leftIdx] = Number(nextLeft.toFixed(2));
  out[leftIdx + 1] = Number(nextRight.toFixed(2));
  return out;
}

export interface PaneFlexLayout {
  order: number;
  width?: string;
  flex?: string;
  collapsed: boolean;
}

/** 计算协作桌单个栏位在常规多栏 / 专注放大态下的 Flex 布局样式 */
export function computePaneFlexLayout(opts: {
  paneIdx: number;
  paneCount: number;
  weights: readonly number[];
  zoomedIdx: number | null;
}): PaneFlexLayout {
  const { paneIdx, paneCount, weights, zoomedIdx } = opts;
  const order = paneIdx * 2;
  if (zoomedIdx !== null && zoomedIdx >= 0 && zoomedIdx < paneCount) {
    if (paneIdx === zoomedIdx) {
      return { order, flex: "1 1 0%", collapsed: false };
    }
    return { order, width: "44px", flex: "0 0 44px", collapsed: true };
  }
  const norm = normalizePaneWeights(weights, paneCount);
  const pct = norm[paneIdx] ?? 100 / Math.max(1, paneCount);
  return { order, flex: `${pct} 1 0%`, collapsed: false };
}

/** 读取上次活跃的多栏协作桌布局（仅在至少 2 个已持久化标签仍存在时生效） */
export function loadPersistedDeskLayout(
  validTabIds: ReadonlySet<string>,
): PersistedDeskLayout | null {
  try {
    const raw = localStorage.getItem(DESK_ACTIVE_LAYOUT_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<PersistedDeskLayout> | null;
    if (!parsed || !Array.isArray(parsed.paneIds)) return null;
    const paneIds = parsed.paneIds
      .filter((id): id is string => typeof id === "string" && validTabIds.has(id))
      .slice(0, MAX_DESK_PANES);
    if (paneIds.length < 2) return null;
    const paneMeta: Record<string, Omit<DeskPaneConfig, "tabId">> = {};
    if (parsed.paneMeta && typeof parsed.paneMeta === "object") {
      for (const tid of paneIds) {
        const m = parsed.paneMeta[tid];
        if (m && typeof m.alias === "string" && m.alias.trim()) {
          paneMeta[tid] = {
            alias: m.alias.trim(),
            customAlias: Boolean(m.customAlias),
            canCommand: Boolean(m.canCommand),
            branch: typeof m.branch === "string" ? m.branch : null,
            blind: m.blind === true,
            roleInstruction: typeof m.roleInstruction === "string" ? m.roleInstruction : null,
          };
        }
      }
    }
    const paneOrder = Array.isArray(parsed.paneOrder)
      ? parsed.paneOrder.filter((id): id is string => typeof id === "string" && paneIds.includes(id))
      : undefined;
    const viewMode =
      parsed.viewMode === "list" || parsed.viewMode === "multi" || parsed.viewMode === "auto"
        ? parsed.viewMode
        : undefined;
    return {
      paneIds,
      paneOrder: paneOrder && paneOrder.length > 0 ? paneOrder : undefined,
      viewMode,
      ownerScopeKey: typeof parsed.ownerScopeKey === "string" ? parsed.ownerScopeKey : null,
      mode: parsed.mode === "auto" ? "auto" : "confirm",
      allowAllCommand: Boolean(parsed.allowAllCommand),
      maxRounds:
        typeof parsed.maxRounds === "number" && parsed.maxRounds >= 1
          ? parsed.maxRounds
          : DEFAULT_DESK_MAX_ROUNDS,
      budgetUsd:
        typeof parsed.budgetUsd === "number" && parsed.budgetUsd > 0 ? parsed.budgetUsd : null,
      paneWeights: Array.isArray(parsed.paneWeights)
        ? normalizePaneWeights(parsed.paneWeights, paneIds.length)
        : undefined,
      paneMeta,
    };
  } catch {
    return null;
  }
}

/** 保存或清除活跃协作桌布局元数据 */
export function savePersistedDeskLayout(layout: PersistedDeskLayout | null): void {
  try {
    if (!layout || layout.paneIds.length < 2) {
      localStorage.removeItem(DESK_ACTIVE_LAYOUT_KEY);
      return;
    }
    localStorage.setItem(DESK_ACTIVE_LAYOUT_KEY, JSON.stringify(layout));
  } catch {
    /* 存储不可用时忽略 */
  }
}

export interface ParsedDeskShellCommand {
  sub: "send" | "read" | "list" | "ask" | "answer";
  target?: string;
  batch?: string;
  waitMode?: "async" | "wait" | "no-wait";
}

/**
 * 识别指挥栏执行的 `$MESA_DESK_TOOL desk send|read|list` 命令行，
 * 用于在聊天流里渲染成紧凑直观的「跨栏派发卡」，告别满屏 `MSG=$(cat <<'EOF'...)`。
 */
export function parseDeskShellCommand(
  command: string | null | undefined,
): ParsedDeskShellCommand | null {
  if (!command) return null;
  const hit = /(?:MESA_DESK_TOOL|mesa_helper)["']?\s+desk\s+(send|read|list|ask|answer)\b([\s\S]*)/.exec(
    command,
  );
  if (!hit) return null;
  const sub = hit[1] as ParsedDeskShellCommand["sub"];
  const tail = (hit[2] ?? "").split(/\r?\n/)[0] ?? "";
  if (sub === "list") return { sub: "list" };

  const stripQuotes = (s: string) => s.replace(/^['"`]|['"`]$/g, "").trim();
  const batchMatch = /--batch\s+("[^"]+"|'[^']+'|\S+)/.exec(tail);
  const batch = batchMatch ? stripQuotes(batchMatch[1]!) : undefined;
  const waitMode = tail.includes("--wait")
    ? "wait"
    : tail.includes("--no-wait")
      ? "no-wait"
      : "async";

  const toMatch = /--(?:to|id)\s+("[^"]+"|'[^']+'|\S+)/.exec(tail);
  if (toMatch) {
    return { sub, target: stripQuotes(toMatch[1]!), batch, waitMode };
  }
  if (sub === "ask") {
    return { sub, target: "指挥栏", batch, waitMode: tail.includes("--no-wait") ? "no-wait" : "wait" };
  }
  // 跳过前导选项后取第一个位置参数作为目标昵称
  const cleaned = tail
    .replace(/--(?:batch|file|timeout|scope|verify)\s+(?:"[^"]+"|'[^']+'|\S+)/g, "")
    .replace(/--(?:wait|no-wait|async|diff)\b/g, "")
    .trim();
  const posMatch = /^("[^"]+"|'[^']+'|\S+)/.exec(cleaned);
  const target = posMatch ? stripQuotes(posMatch[1]!) : undefined;
  return { sub, target: target || undefined, batch, waitMode };
}

/**
 * 为协作桌独立分支栏生成绝不撞名的 Git 分支名：
 * 即使同分钟内有多个纯中文昵称栏（如「全栈开发」「测试把关」），也带栏序号与随机后缀确保互不冲突。
 */
export function buildDeskWorktreeBranch(
  alias: string,
  paneIndex: number,
  now: Date = new Date(),
  randomToken?: string,
): string {
  const stamp = `${String(now.getMonth() + 1).padStart(2, "0")}${String(now.getDate()).padStart(2, "0")}-${String(now.getHours()).padStart(2, "0")}${String(now.getMinutes()).padStart(2, "0")}`;
  const slug =
    alias
      .toLowerCase()
      .replace(/[^a-z0-9-]+/g, "-")
      .replace(/^-+|-+$/g, "") || "work";
  const rand = (
    randomToken ?? Math.random().toString(36).slice(2, 6).padEnd(4, "0")
  )
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "")
    .slice(0, 6) || "0000";
  return `desk/${slug}-p${paneIndex + 1}-${stamp}-${rand}`;
}

export interface DeskPaneGitStat {
  add: number;
  del: number;
}

export interface WorktreeMergeTarget {
  repoPath: string;
  worktreePath: string;
  branch: string;
  baseBranch: string;
  head: string | null;
  dirty: boolean;
}

/** 从编程总览中识别当前目录是否属于某个独立工作树（非主仓且非基准分支） */
export function findWorktreeForCwd(
  cwd: string | null | undefined,
  overviews: readonly CodingOverviewDto[],
  isWindows: boolean,
): WorktreeMergeTarget | null {
  const clean = cwd?.trim();
  if (!clean || clean === "~") return null;
  for (const ov of overviews) {
    if (!ov?.isRepo || !ov.repoPath) continue;
    const base = ov.baseBranch?.trim() || "main";
    for (const wt of ov.worktrees ?? []) {
      if (wt.isPrimary || wt.isBase || !wt.branch) continue;
      if (samePath(wt.path, clean, isWindows) || pathWithin(clean, wt.path, isWindows)) {
        if (wt.branch === base) return null;
        return {
          repoPath: ov.repoPath,
          worktreePath: wt.path,
          branch: wt.branch,
          baseBranch: base,
          head: wt.head ?? null,
          dirty: Boolean(wt.dirty),
        };
      }
    }
  }
  return null;
}

/** 匹配归属于指定协作桌栏位工作目录的本地监听端口（忽略 ~ 等泛目录防误标） */
export function findPaneListeningPort(
  paneCwd: string | null | undefined,
  ports: readonly PortInfoDto[],
  isWindows: boolean,
): { port: number; url: string; label: string } | null {
  const clean = paneCwd?.trim();
  if (!clean || clean === "~" || clean === "/") return null;
  const hit = ports.find(
    (p) =>
      p.cwd &&
      (samePath(p.cwd, clean, isWindows) || pathWithin(p.cwd, clean, isWindows)),
  );
  if (!hit) return null;
  return {
    port: hit.port,
    url: `http://127.0.0.1:${hit.port}`,
    label: hit.ownerLabel || hit.process || `:${hit.port}`,
  };
}
