import type { LucideIcon } from "lucide-react";
import { NAV_ICONS } from "./navigation-icons";

export type NavItem = {
  id: string;
  /** 入口名（同侧栏上的字） */
  label: string;
  /** 聚合入口所覆盖的底层页面 id 集合（如左下角「工具库」同时覆盖 skills 与 mcp） */
  matchPages?: readonly string[];
  Icon: LucideIcon;
};

/** 侧栏左下角「设置 / 设置与工具」弹出菜单顶部的工具页：连接 / 工具库（内含技能与 MCP 服务页签切换）/ 用量（设置本身排在分隔线下方，走悬浮大窗） */
export const RAIL_TOOL_ITEMS: readonly NavItem[] = [
  { id: "profiles", label: "连接", Icon: NAV_ICONS.profiles },
  { id: "skills", label: "工具库", Icon: NAV_ICONS.tools, matchPages: ["skills", "mcp"] },
  { id: "stats", label: "用量", Icon: NAV_ICONS.stats },
];
