/**
 * 运行页空间自适应布局（1/2/3 栏）、列表↔多栏无损切换（R08/R13）、待评审只读卡判定（R07）、
 * 三级破缓存标注与改档原子判定（R09）及盲审对照卡（M2b，2026-12-14）。
 */

import { invoke } from "@tauri-apps/api/core";
import { MAX_DESK_PANES, type DeskLaunchSlotDraft, type DeskMode, type SavedDeskPreset } from "./collab-desk.ts";
import type { PackDeskDto, TaskPackDto } from "./types.ts";

export type SpaceViewMode = "auto" | "list" | "multi";

export interface SpaceLayoutInput {
  viewportWidth: number;
  rightPaneOpen: boolean;
  rightPaneWidth?: number;
  memberCount: number;
  viewMode?: SpaceViewMode;
}

export interface SpaceLayoutResult {
  availableWidth: number;
  maxVisiblePanes: 1 | 2 | 3;
  visibleCount: number;
  listMode: boolean;
  hiddenMemberCount: number;
}

export type CacheImpactLevel = "none" | "partial" | "full_rebuild";

export interface CacheImpactBadge {
  level: CacheImpactLevel;
  label: string;
  detail: string;
}

export interface TierChangeRequest {
  tabId: string;
  expectedRunId?: string | null;
  expectedGeneration: number;
  expectedGrantRevision: number;
  requestedTier: string;
  requestedEffort?: string | null;
  modelChanged?: boolean;
  acceptanceLocked?: boolean;
}

export interface TierChangeVerdict {
  accepted: boolean;
  requested: string;
  approved?: string | null;
  effective: string;
  rejectionReason?: string | null;
  cacheImpact: CacheImpactLevel | string;
  cacheNote: string;
  newGrantRevision: number;
}

export interface BlindReviewEntry {
  tabId: string;
  alias: string;
  submitted: boolean;
  summary: string;
}

export interface BlindComparisonCard {
  unlocked: boolean;
  submittedCount: number;
  totalCount: number;
  items: { tabId: string; alias: string; visibleSummary: string; locked: boolean }[];
}

/** 按可用宽度自动计算可并排展示的 1 / 2 / 3 栏数量（支持 1120 / 1280 / 1470 / 1920 典型屏幕） */
export function computeSpaceLayout(input: SpaceLayoutInput): SpaceLayoutResult {
  const sidebarReserve = 220;
  const rightReserve = input.rightPaneOpen ? (input.rightPaneWidth ?? 360) : 0;
  const availableWidth = Math.max(320, Math.round(input.viewportWidth - sidebarReserve - rightReserve));
  const maxVisiblePanes: 1 | 2 | 3 =
    availableWidth >= 1180 ? 3 : availableWidth >= 760 ? 2 : 1;

  const members = Math.max(1, input.memberCount);
  const mode = input.viewMode ?? "auto";
  const visibleCount =
    mode === "list"
      ? 1
      : mode === "multi"
        ? Math.min(members, MAX_DESK_PANES)
        : Math.min(members, maxVisiblePanes);
  const listMode = visibleCount <= 1;
  return {
    availableWidth,
    maxVisiblePanes,
    visibleCount,
    listMode,
    hiddenMemberCount: Math.max(0, members - visibleCount),
  };
}

/** R08 / R13：在列表视图与多栏视图间切换时，仅改变可见栏位数组，完整保留协作桌成员、指挥权与活跃状态 */
export function toggleListVsMultiLayout(opts: {
  memberPaneIds: readonly string[];
  activeId: string;
  currentExtraPaneIds: readonly string[];
  maxVisiblePanes?: number;
}): { nextExtraPaneIds: string[]; nextListMode: boolean; preservedMembers: string[] } {
  const members = opts.memberPaneIds.filter((id, i, arr) => Boolean(id) && arr.indexOf(id) === i);
  if (members.length < 2) {
    return { nextExtraPaneIds: [], nextListMode: true, preservedMembers: members };
  }
  const currentlyMulti = opts.currentExtraPaneIds.length > 0;
  if (currentlyMulti) {
    // 切回列表视图：仅隐藏其余栏，绝不清空 preservedMembers
    return { nextExtraPaneIds: [], nextListMode: true, preservedMembers: members };
  }
  const cap = Math.max(2, Math.min(4, opts.maxVisiblePanes ?? 3));
  const others = members.filter((id) => id !== opts.activeId).slice(0, cap - 1);
  return { nextExtraPaneIds: others, nextListMode: false, preservedMembers: members };
}

/** R07：待评审/已冻结候选子会话拉进多栏视图时强制锁为只读卡，绝不自动恢复可写 */
export function isPendingReviewReadonly(lifecycleState: string | null | undefined): boolean {
  const s = (lifecycleState ?? "").trim().toLowerCase();
  return s === "pending_review" || s === "frozen_candidate" || s === "awaiting_signoff" || s === "reviewed";
}

/** 三级破缓存标注（与 Rust desk_broker/adjudication.rs 同口径，真机实测确认改 effort 会全量破缓存） */
export function classifyCacheImpact(input: {
  fromEffort?: string | null;
  toEffort?: string | null;
  modelChanged?: boolean;
  permissionChanged?: boolean;
}): CacheImpactBadge {
  const norm = (v?: string | null) => (v ?? "").trim().toLowerCase();
  if (input.modelChanged) {
    return {
      level: "full_rebuild",
      label: "全量破缓存",
      detail: "更换模型将触发服务端提示词缓存全量重建",
    };
  }
  if (norm(input.fromEffort) !== norm(input.toEffort)) {
    return {
      level: "full_rebuild",
      label: "全量破缓存",
      detail: "调整思考档（effort）会触发服务端缓存全量失效并重算（实测确认）",
    };
  }
  if (input.permissionChanged) {
    return {
      level: "partial",
      label: "部分重算",
      detail: "调整权限档可能触发部分工具定义重算",
    };
  }
  return {
    level: "none",
    label: "无破缓存",
    detail: "复用当前缓存，无额外重算开销",
  };
}

/** 盲审对照卡：未全部提交前隐藏未交卷者可见同伴正文；全员提交后解锁并排对照 */
export function buildBlindComparisonCard(entries: readonly BlindReviewEntry[]): BlindComparisonCard {
  const submittedCount = entries.filter((e) => e.submitted).length;
  const unlocked = entries.length > 0 && submittedCount === entries.length;
  return {
    unlocked,
    submittedCount,
    totalCount: entries.length,
    items: entries.map((e) => ({
      tabId: e.tabId,
      alias: e.alias,
      locked: !unlocked,
      visibleSummary: unlocked ? e.summary : e.submitted ? "已提交（等待其他评审员提交后统一揭盲对照）" : "评审中…",
    })),
  };
}

/** 调用 Rust 后端原子改档判定（R07 / R09） */
export async function requestDeskTierChange(req: TierChangeRequest): Promise<TierChangeVerdict> {
  return invoke<TierChangeVerdict>("desk_adjudicate_tier_change", { req });
}

/** M3 统一「我的团」：把 pack.toml `[desk]` 段与旧 localStorage 常用桌平滑合并（pack.toml 优先，按名去重） */
export function mergePackAndLegacyDeskPresets(
  packs: readonly TaskPackDto[],
  legacy: readonly SavedDeskPreset[] = [],
): SavedDeskPreset[] {
  const fromPacks: SavedDeskPreset[] = [];
  const seen = new Set<string>();
  for (const pk of packs) {
    const desk = pk.desk ?? (pk.steps.length === 0 && pk.members && pk.members.length >= 2 ? {
      mode: "confirm",
      allowAllCommand: false,
      slots: pk.members.map((m) => ({ ...m, alias: m.name, profileId: "" })),
    } : null);
    if (!desk || desk.slots.length < 2) continue;
    const key = pk.name.trim().toLowerCase();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    fromPacks.push({
      id: `pack:${pk.id}`,
      name: pk.name.trim(),
      mode: desk.mode === "auto" ? "auto" : "confirm",
      allowAllCommand: Boolean(desk.allowAllCommand),
      savedAt: 0,
      slots: desk.slots.map((sl) => ({
        alias: sl.alias,
        roleLabel: sl.alias,
        roleInstruction: sl.roleInstruction || undefined,
        canCommand: Boolean(sl.canCommand),
        blind: sl.blind,
        permission: sl.readonly ? "discuss" : "ask",
        agentId: sl.agentId,
        profileId: sl.profileId,
        model: sl.model,
        effort: sl.effort || "",
        isolateWorktree: false,
      })),
    });
  }
  const merged = [...fromPacks];
  for (const item of legacy) {
    const key = item.name.trim().toLowerCase();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    merged.push(item);
  }
  return merged;
}

/** 把协作桌栏位草稿转为 pack.toml `[desk]` 段，写入 `config_root/packs/<id>/pack.toml` */
export function deskSlotsToPackDesk(
  mode: DeskMode,
  allowAllCommand: boolean,
  slots: readonly DeskLaunchSlotDraft[],
): PackDeskDto {
  return {
    mode,
    allowAllCommand,
    slots: slots.map((sl) => ({
      alias: sl.alias,
      agentId: sl.agentId,
      profileId: sl.profileId,
      model: sl.model,
      effort: sl.effort || "",
      canCommand: Boolean(sl.canCommand),
      blind: sl.blind,
      readonly: sl.permission === "discuss",
      roleInstruction: sl.roleInstruction || "",
    })),
  };
}
