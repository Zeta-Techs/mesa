/**
 * 右键 / ⋯ 菜单的条目形状与渲染前整理（纯逻辑，ContextMenu.tsx 渲染；tests/context-menu.test.ts）。
 */
import type { LucideIcon } from "lucide-react";

export interface ContextMenuItem {
  label?: string;
  onSelect?: () => void;
  /** 行首图标（Lucide，13px 线框与全站同口径）；菜单里任一项带图标或状态点才留图标列 */
  icon?: LucideIcon;
  /** 行尾弱化提示（快捷键、计数、去向等短词），不放说明句——说明进 title */
  hint?: string;
  /** 禁用项：渲染为不可点，title 说明原因（如互斥脚本运行中） */
  disabled?: boolean;
  /** 危险项：红色警示文字（删除类不可逆操作）；与前面的普通项之间自动补分隔线 */
  danger?: boolean;
  /** 当前项：行底 bg-hover text-l1 + 行尾 Check，形态与 LaunchMenu 选中行一致 */
  checked?: boolean;
  /** 分组小标题（不可点）：段头与首行同现，替代裸分隔线；文字弱化同左栏组头 */
  header?: string;
  /** 行首状态点（与图标同列）：warn=待处理 / running=运行中，词表与 projectRailStatus 同款 */
  mark?: "warn" | "running";
  title?: string;
  separator?: boolean;
  /** 就地二次确认：第一次点不执行、菜单不关，这一行原地换成确认文字（红底），再点一次才执行 onSelect。
   *  删除类用它代替屏幕中央的确认弹窗（2026-10-31 用户：确认要在按钮旁边，不用再去点屏幕中间） */
  confirm?: { label: string; title?: string };
}

/** 渲染前整理条目：危险项与前面的普通项之间补分隔线（全站删除类动作自动成组，
 *  调用方不必各自记得加）；连续分隔线合一、首尾分隔线去掉（条件拼装的菜单常留空段）。 */
export function normalizeMenuItems(items: ContextMenuItem[]): ContextMenuItem[] {
  const out: ContextMenuItem[] = [];
  for (const it of items) {
    const prev = out[out.length - 1];
    if (it.separator) {
      if (prev && !prev.separator) out.push(it);
      continue;
    }
    if (it.danger && prev && !prev.separator && !prev.danger && !prev.header) {
      out.push({ separator: true });
    }
    out.push(it);
  }
  while (out.length && out[out.length - 1].separator) out.pop();
  return out;
}

/**
 * 将视口坐标（如 getBoundingClientRect()）换算为浮层容器内部的定位坐标，并钳制在视口内。
 * Windows 下 `.ccode-app-shell .fixed.inset-0.z-50` 刻意从 `top: var(--ccode-titlebar-h)` 起铺
 * 以免遮挡自绘窗口按钮，直接把视口 `y` 交给内部 `absolute` 面板会二次叠加上标题栏高度；
 * 传入遮罩层自身的 `originLeft / originTop`（由 getBoundingClientRect 实测）即可统一抵消。
 */
export function computeAnchoredMenuPos(opts: {
  x: number;
  y: number;
  width: number;
  height: number;
  viewportWidth: number;
  viewportHeight: number;
  alignRight?: boolean;
  originLeft?: number;
  originTop?: number;
  margin?: number;
}): { left: number; top: number } {
  const margin = opts.margin ?? 4;
  const originLeft = opts.originLeft ?? 0;
  const originTop = opts.originTop ?? 0;
  const rawLeft = opts.alignRight ? opts.x - opts.width : opts.x;
  const clampedLeft = Math.max(
    originLeft + margin,
    Math.min(rawLeft, opts.viewportWidth - opts.width - margin),
  );
  const clampedTop = Math.max(
    originTop + margin,
    Math.min(opts.y, opts.viewportHeight - opts.height - margin),
  );
  return {
    left: clampedLeft - originLeft,
    top: clampedTop - originTop,
  };
}
