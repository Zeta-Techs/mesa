import { useState } from "react";
import {
  AUTO_COMPACT_AUTO,
  autoCompactNote,
  autoCompactOptions,
  type AutoCompactState,
  type ContextTarget,
} from "../auto-compact";
import { nativeSwitchWarning } from "../chat-channel";
import { contextFmtTokens } from "../context-breakdown";
import { toast } from "../toast";
import { AGENTS } from "../types";
import { confirmDialog } from "./ConfirmDialog";
import Select from "./Select";

/**
 * 上下文卡底部的「自动压缩」（2026-12-24，照 Claude 客户端的用量卡）：选对话占到多少时自动压缩。
 * 能随启动带上的家只管 Mesa 里开的对话；只认自己配置文件的家（Gemini CLI、Grok Build、Kimi 官方账号）写进它的文件，写前先问。
 * 各家都是启动时读，正在跑的对话要重开才生效。
 */
export default function AutoCompactControl({
  agentId,
  state,
  window: win,
  autoPoint,
  needsRelaunch,
  target,
  busy,
  onSet,
  onRelaunch,
}: {
  agentId: string;
  state: AutoCompactState;
  window: number | null;
  /** 选「自动」时 CLI 报的压缩点；没报为 null */
  autoPoint: number | null;
  needsRelaunch: boolean;
  target: ContextTarget;
  busy: boolean;
  onSet: (value: number | null) => Promise<void>;
  onRelaunch: (() => void) | null;
}) {
  const [saving, setSaving] = useState(false);
  const note = autoCompactNote(state, contextFmtTokens);

  async function pick(raw: string) {
    const value = raw === AUTO_COMPACT_AUTO ? null : Number(raw);
    if (value === state.value) return;
    if (state.scope === "cli") {
      const label = AGENTS.find((a) => a.id === agentId)?.label ?? agentId;
      const ok = await confirmDialog(
        `${label} 只认它自己配置文件里的阈值。\n${value === null ? "去掉这一项、恢复自动" : `改成 ${value}%`}会写进 ${
          state.configPath ?? "它的配置文件"
        }，对它的所有对话生效（包括在终端里直接打开的）。写入前会先备份。`,
        { confirmText: "写入配置" },
      );
      if (!ok) return;
    }
    setSaving(true);
    try {
      await onSet(value);
    } catch (e) {
      toast(`没改成：${String(e)}`, "error");
    } finally {
      setSaving(false);
    }
  }

  async function relaunch() {
    const warning = nativeSwitchWarning(target.channel);
    if (
      warning &&
      !(await confirmDialog(`现在重开这段对话？前面的内容都会接回来。\n${warning}`, { confirmText: "重开" }))
    ) {
      return;
    }
    onRelaunch?.();
  }

  return (
    <div>
      <div className="flex items-center justify-between gap-3">
        <span className="shrink-0 text-xs text-l2">自动压缩阈值</span>
        <Select
          value={state.value === null ? AUTO_COMPACT_AUTO : String(state.value)}
          onChange={(e) => void pick(e.target.value)}
          disabled={saving}
          aria-label="自动压缩阈值"
          className="h-7 min-w-0 max-w-[13rem] rounded-md border border-field bg-raised px-2 text-xs text-l1"
        >
          {autoCompactOptions(state, win, contextFmtTokens, autoPoint).map((o) => (
            <option key={o.value} value={o.value}>
              {o.label}
            </option>
          ))}
        </Select>
      </div>
      {note && <p className="mt-1.5 break-words text-micro leading-[16px] text-l4">{note}</p>}
      {needsRelaunch && (
        <div className="mt-1.5 flex items-center justify-between gap-2 text-xs">
          <span className="text-l3">重开这段对话后生效</span>
          {onRelaunch && (
            <button
              type="button"
              disabled={busy}
              title={busy ? "这一轮结束后再重开" : "停下 Agent，带新阈值接回这段对话"}
              className="h-6 shrink-0 rounded-md border border-field bg-raised px-2 text-l2 hover:bg-hover hover:text-l1 disabled:opacity-50"
              onClick={() => void relaunch()}
            >
              现在重开
            </button>
          )}
        </div>
      )}
    </div>
  );
}
