/**
 * 主对话 Mesa 开工状态卡的内存仓（自 use-step-kickoff.ts 外抽）：按项目存、按步骤去重，
 * 绝不写入 CLI 会话文件，也不伪装成模型回答。
 */
import { useEffect, useState } from "react";
import { IS_WINDOWS } from "./hotkeys";
import { pathKey } from "./path-utils";

export interface MesaKickoffStatusCardItem {
  id: string;
  projectRoot: string;
  stepName: string;
  workspaceName: string;
  worktreePath: string;
  reuseKey: string;
  kind: "started" | "resumed";
  startedAt: number;
  collapsed: boolean;
}

const statusCardsByProject = new Map<string, MesaKickoffStatusCardItem[]>();
const statusCardListeners = new Set<() => void>();

function notifyStatusCardListeners(): void {
  for (const fn of statusCardListeners) fn();
}

export function recordMesaKickoffStatusCard(
  item: Omit<MesaKickoffStatusCardItem, "id" | "startedAt" | "collapsed">,
): void {
  const key = pathKey(item.projectRoot, IS_WINDOWS);
  if (!key) return;
  const prev = statusCardsByProject.get(key) ?? [];
  const filtered = prev.filter((c) => c.stepName !== item.stepName);
  const next: MesaKickoffStatusCardItem = {
    ...item,
    id: `${item.workspaceName || item.stepName}:${Date.now()}`,
    startedAt: Date.now(),
    collapsed: false,
  };
  statusCardsByProject.set(key, [...filtered, next]);
  notifyStatusCardListeners();
}

export function toggleMesaKickoffStatusCard(projectRoot: string, cardId: string): void {
  const key = pathKey(projectRoot, IS_WINDOWS);
  if (!key) return;
  const cur = statusCardsByProject.get(key);
  if (!cur) return;
  statusCardsByProject.set(
    key,
    cur.map((c) => (c.id === cardId ? { ...c, collapsed: !c.collapsed } : c)),
  );
  notifyStatusCardListeners();
}

export function dismissMesaKickoffStatusCard(projectRoot: string, cardId: string): void {
  const key = pathKey(projectRoot, IS_WINDOWS);
  if (!key) return;
  const cur = statusCardsByProject.get(key);
  if (!cur) return;
  statusCardsByProject.set(
    key,
    cur.filter((c) => c.id !== cardId),
  );
  notifyStatusCardListeners();
}

export function clearMesaKickoffStatusCardForStep(projectRoot: string, stepName: string): void {
  const key = pathKey(projectRoot, IS_WINDOWS);
  if (!key) return;
  const cur = statusCardsByProject.get(key);
  if (!cur) return;
  const next = cur.filter((c) => c.stepName !== stepName);
  if (next.length === cur.length) return;
  statusCardsByProject.set(key, next);
  notifyStatusCardListeners();
}

export function useMesaKickoffStatusCards(projectRoot: string | null | undefined): readonly MesaKickoffStatusCardItem[] {
  const key = projectRoot ? pathKey(projectRoot, IS_WINDOWS) : "";
  const [, setTick] = useState(0);
  useEffect(() => {
    const listener = () => setTick((t) => t + 1);
    statusCardListeners.add(listener);
    return () => {
      statusCardListeners.delete(listener);
    };
  }, []);
  return key ? (statusCardsByProject.get(key) ?? []) : [];
}
