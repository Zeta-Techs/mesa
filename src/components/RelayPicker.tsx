import { useEffect, useState } from "react";
import { Check, ChevronLeft, ChevronRight } from "lucide-react";
import { AGENTS } from "../types";
import { useAppStore } from "../store";
import AgentIcon from "./AgentIcon";
import { connectionModels, readModelHistory } from "../model-history";
import { relayAgentRows, relayModeRows, type RelayOptionDto, type RelayTarget } from "../chat-relay";

/** 换 Agent 那组要的状态（聊天里来自标签，对话页来自所选那段） */
export interface RelayMenuProps {
  state: { available?: boolean; pick: RelayTarget | null; options: RelayOptionDto[]; blocked: string | null };
  onPick: (target: RelayTarget | null) => void;
  /** 进这组时取一次：这段接力对话里已用过的几家能不能接回 */
  onLoad: () => void;
}

const NO_HIDDEN: string[] = [];
// 与模型/权限菜单共享风格 A 建筑感同心曲率（7px rounded-md）：选中走柔和微抬与主题克制勾选色
const item = (selected: boolean) =>
  `flex h-8 w-full min-w-0 items-center gap-2 rounded-md px-2.5 text-left outline-none transition-colors ${
    selected
      ? "ccode-popover-row-active font-medium text-l1"
      : "text-l2 hover:bg-hover hover:text-l1 focus-visible:bg-hover"
  }`;
const mark = (selected: boolean) => (
  <Check size={14} strokeWidth={2.2} aria-hidden="true" className={`shrink-0 ${selected ? "text-cta-pill-text" : "invisible"}`} />
);
const section = "px-2.5 pb-1 pt-2 text-micro font-medium tracking-[0.02em] text-l4";
const note = "px-2.5 pb-1.5 pt-0.5 text-micro leading-4 text-l4";

/**
 * 「换一家接着做（接力）」那组（docs/design-chat-relay.md §3.1 / §4.2）。两层（2026-11-10 用户：一次全摊开太长）：
 * 先一家一行，点进去再选怎么接（用过的那家：接回原来那段 / 新开一段）和用哪条连接的哪个模型。
 * 选中只挂在输入框上，发下一句时才交接
 */
export default function RelayPicker({
  relay,
  currentAgent,
  onPicked,
}: {
  relay: RelayMenuProps;
  currentAgent: string;
  onPicked: () => void;
}) {
  const agents = useAppStore((s) => s.agents);
  const profiles = useAppStore((s) => s.profiles);
  const hidden = useAppStore((s) => s.settings?.hiddenProfiles) ?? NO_HIDDEN;
  const { onLoad } = relay;
  useEffect(() => {
    onLoad();
  }, [onLoad]);
  const picked = relay.state.pick;
  const [open, setOpen] = useState<string | null>(null);
  const [mode, setMode] = useState<"new" | "resume" | null>(null);
  const rows = relayAgentRows({
    currentAgent,
    agents: AGENTS.map((a) => ({
      id: a.id,
      label: a.label,
      installed: agents.find((x) => x.id === a.id)?.binaryPath != null,
    })),
    profiles: profiles.map((p) => ({ id: p.id, agent: p.agent, name: p.name, models: p.models })),
    hiddenProfiles: hidden,
    options: relay.state.options,
    lastProfile: (agent) => localStorage.getItem(`ccode.lastProfile.${agent}`),
  });
  const blocked = Boolean(relay.state.blocked);
  const row = open ? rows.find((r) => r.agentId === open) : null;
  const cancelRow = picked && (
    <button
      type="button"
      className={item(false)}
      onClick={() => {
        relay.onPick(null);
        onPicked();
      }}
    >
      <span className="text-l3">不换了</span>
    </button>
  );

  // —— 第二层：这家怎么接、用哪条连接的哪个模型 ——
  if (row) {
    const modes = row.used ? relayModeRows(row.used) : [];
    const chosenMode =
      mode ?? (picked?.agentId === row.agentId ? picked.mode : (modes[0]?.mode ?? "new"));
    const pick = (profileId: string, model: string) => {
      relay.onPick({
        agentId: row.agentId,
        profileId,
        model,
        mode: chosenMode,
        resumeSession: chosenMode === "resume" ? (row.used?.priorSession ?? null) : null,
      });
      onPicked();
    };
    return (
      <>
        <button
          type="button"
          onClick={() => {
            setOpen(null);
            setMode(null);
          }}
          className="flex h-7 w-full shrink-0 items-center gap-1 rounded-md px-2 text-left text-xs font-medium text-l3 outline-none transition-colors hover:bg-hover hover:text-l1 focus-visible:bg-hover"
        >
          <ChevronLeft size={13} strokeWidth={1.8} aria-hidden="true" />
          <span className="text-xs">换 Agent</span>
        </button>
        <div className="my-1 flex items-center gap-2 rounded-md border border-hairline/75 bg-l1/[0.03] px-2.5 py-1.5 font-medium text-l1">
          <AgentMark agentId={row.agentId} />
          {row.label}
        </div>
        {relay.state.blocked && <p className={note}>{relay.state.blocked}</p>}
        {modes.length > 0 && (
          <>
            <h4 className={section}>怎么接</h4>
            <ul className="space-y-0.5">
              {modes.map((m) => (
                <li key={m.mode}>
                  <button
                    type="button"
                    data-selected={chosenMode === m.mode}
                    className={item(chosenMode === m.mode)}
                    onClick={() => setMode(m.mode)}
                  >
                    <span className="min-w-0 flex-1 truncate">{m.label}</span>
                    {mark(chosenMode === m.mode)}
                  </button>
                  {m.note && <p className={`${note} -mt-0.5`}>{m.note}</p>}
                </li>
              ))}
            </ul>
            <div className="mx-1.5 my-1.5 h-px bg-hairline/80" />
          </>
        )}
        <h4 className={section}>模型</h4>
        <ul className="space-y-0.5">
          {row.profiles.map((p) => {
            const models = connectionModels(p.models, readModelHistory(row.agentId, p.id));
            const list = models.length > 0 ? models : [""];
            return (
              <li key={p.id}>
                <div className="px-2.5 pb-0.5 pt-1.5 text-micro text-l4">{p.name}</div>
                <ul className="space-y-0.5">
                  {list.map((m) => {
                    const selected =
                      picked?.agentId === row.agentId &&
                      picked.profileId === p.id &&
                      picked.model === m &&
                      picked.mode === chosenMode;
                    return (
                      <li key={m || "default"}>
                        <button
                          type="button"
                          disabled={blocked}
                          data-selected={selected}
                          className={`${item(selected)} disabled:opacity-40`}
                          onClick={() => pick(p.id, m)}
                        >
                          <span className="min-w-0 flex-1 truncate">{m || "按连接默认"}</span>
                          {mark(selected)}
                        </button>
                      </li>
                    );
                  })}
                </ul>
              </li>
            );
          })}
        </ul>
        {cancelRow}
      </>
    );
  }

  // —— 第一层：一家一行 ——
  return (
    <>
      <h4 className={section}>换 Agent</h4>
      {relay.state.blocked && <p className={note}>{relay.state.blocked}</p>}
      {rows.length === 0 && <p className={note}>没有别的可用 Agent</p>}
      <ul className="space-y-0.5">
        {rows.map((r) => {
          const selected = picked?.agentId === r.agentId;
          return (
            <li key={r.agentId}>
              <button
                type="button"
                data-selected={selected}
                className={item(selected)}
                onClick={() => {
                  setOpen(r.agentId);
                  setMode(null);
                }}
              >
                <AgentMark agentId={r.agentId} />
                <span className="min-w-0 flex-1 truncate">{r.label}</span>
                {r.used && (
                  <span className="shrink-0 rounded-full bg-l1/[0.06] px-1.5 py-px text-micro text-l4">用过</span>
                )}
                {selected && mark(true)}
                <ChevronRight size={13} strokeWidth={1.8} aria-hidden="true" className="shrink-0 text-l4" />
              </button>
            </li>
          );
        })}
      </ul>
      {cancelRow}
    </>
  );
}

/**
 * Agent 标记：这家的官方图标，随字号缩放（2026-11-16 用户拍板取代品牌色 M——M 是 Mesa 标志，代指别家只靠颜色分）。
 * 不写名字的地方（模型芯片）读屏与悬停靠它报名字；紧挨文字时传 decorative 免重复念与悬停原生气泡
 */
export function AgentMark({
  agentId,
  decorative = false,
  className = "",
}: {
  agentId: string;
  decorative?: boolean;
  className?: string;
}) {
  const name = AGENTS.find((a) => a.id === agentId)?.label ?? agentId;
  return (
    <span
      data-agent-mark={agentId}
      className={`inline-flex shrink-0 ${className}`}
      {...(decorative ? { "aria-hidden": true } : { role: "img", "aria-label": name, title: name })}
    >
      <AgentIcon agent={agentId} label={name} size="1em" />
    </span>
  );
}
