import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import {
  autoCompactAtRun,
  liveBreakdownSupported,
  type AutoCompactChange,
  type AutoCompactState,
  type ContextTarget,
} from "./auto-compact";
import type { ContextBreakdown } from "./context-breakdown";

/** 对话开着时向 CLI 直接要到的一份分类 */
export interface LiveContext {
  data: ContextBreakdown;
  /** 取数那一刻界面上的用量：一样说明还是这一轮的数，直接照用 */
  usedAt: number;
  at: number;
}

const MAX_ENTRIES = 64;
const liveCache = new Map<string, LiveContext>();
/** 问过但要不到的（旧版 CLI、通道刚断）：交回无头校准 / 估算；之后每轮照样再试 */
const liveMissed = new Set<string>();

function putBounded<V>(map: Map<string, V>, key: string, val: V) {
  if (map.size >= MAX_ENTRIES && !map.has(key)) {
    const first = map.keys().next().value;
    if (first !== undefined) map.delete(first);
  }
  map.set(key, val);
}

/**
 * 通道连着的对话：每轮落地后与点开浮层时向 CLI 要一次分类（不耗额度、不起进程）。
 * wait = 该由它给、但还没回来：这时别去起无头校准。
 */
export function useLiveContext(
  agentId: string,
  target: ContextTarget | null,
  used: number,
  busy: boolean,
  open: boolean,
): { live: LiveContext | null; wait: boolean } {
  const tabId = target?.tabId ?? null;
  const key =
    target?.live && tabId && target.runKey && liveBreakdownSupported(agentId) ? `${tabId}|${target.runKey}` : null;
  const [, bump] = useState(0);
  useEffect(() => {
    if (!key || busy) return;
    if (!open && liveCache.get(key)?.usedAt === used) return;
    let gone = false;
    const timer = window.setTimeout(
      () => {
        invoke<ContextBreakdown | null>("chat_channel_context_usage", { tabId })
          .then((data) => {
            if (data) {
              putBounded(liveCache, key, { data, usedAt: used, at: Date.now() });
              liveMissed.delete(key);
            } else liveMissed.add(key);
          })
          .catch(() => {
            liveMissed.add(key);
          })
          .finally(() => {
            if (!gone) bump((v) => v + 1);
          });
      },
      open ? 0 : 400,
    );
    return () => {
      gone = true;
      window.clearTimeout(timer);
    };
  }, [key, tabId, used, busy, open]);
  const live = key ? (liveCache.get(key) ?? null) : null;
  return { live, wait: key !== null && !live && !liveMissed.has(key) };
}

const compactCache = new Map<string, AutoCompactState | null>();
/** 本次开着 Mesa 期间改过的阈值：据此认出哪些对话还在按旧值跑 */
const compactChanges: AutoCompactChange[] = [];

/** 这段对话启动之前改过几次阈值：校准结果按它分开存，重开后不拿旧阈值的那份 */
export function autoCompactRevision(startedAt: number | null | undefined): number {
  return startedAt ? compactChanges.filter((c) => c.at <= startedAt).length : 0;
}

/** 自动压缩阈值：浮层点开时读一次；换值后返回最新状态 */
export function useAutoCompact(target: ContextTarget | null, open: boolean) {
  const profileId = target?.profileId ?? null;
  const model = target?.model ?? null;
  const key = profileId ? `${profileId}|${model ?? ""}` : null;
  const [, bump] = useState(0);
  useEffect(() => {
    if (!open || !key) return;
    let gone = false;
    invoke<AutoCompactState | null>("auto_compact_state", { profileId, model })
      .then((s) => {
        putBounded(compactCache, key, s ?? null);
        if (!gone) bump((v) => v + 1);
      })
      .catch(() => {
        // 读不到就不显示这一行，不打扰
      });
    return () => {
      gone = true;
    };
  }, [open, key, profileId, model]);

  const state = key ? (compactCache.get(key) ?? null) : null;
  const running = target?.runKey ? target.startedAt : null;
  /** 正在跑的这段对话实际按哪个阈值（重开前仍是旧值） */
  const active = autoCompactAtRun(state, compactChanges, running);
  return {
    state,
    active,
    needsRelaunch: Boolean(state && active && state.value !== active.value),
    async set(value: number | null) {
      if (!key || !state) return;
      const next = await invoke<AutoCompactState | null>("auto_compact_set", { profileId, model, value });
      compactChanges.push({ key: state.key, at: Date.now(), before: state });
      putBounded(compactCache, key, next ?? null);
      bump((v) => v + 1);
    },
  };
}
