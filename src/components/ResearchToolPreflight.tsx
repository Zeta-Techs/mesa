import { inlineActionClass } from "./PageFrame";
import { useAppStore } from "../store";
import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { AGENTS } from "../types";

export interface ToolCheck { name: string; status: string; detail: string; blocking: boolean }

/** 开工前只读检查技能与外部工具。库里有、只是没启用给所选 Agent 的不拦开工：名单经 onPending 交给弹层，
 *  人点「确认开始」时一起启用（2026-12-25）。真要先处理的（库里没有、固定版本对不上、工具不可用）才成块。 */
export default function ResearchToolPreflight({ projectRoot, stepName, skills, agent, onBlocked, onPending }: {
  projectRoot: string; stepName: string; skills: string[]; agent: string;
  onBlocked: (blocked: boolean) => void; onPending: (names: string[]) => void;
}) {
  const [checks, setChecks] = useState<ToolCheck[] | null>(null);
  const setPage = useAppStore((s) => s.setPage);
  const [error, setError] = useState<string | null>(null);
  const [reload, setReload] = useState(0);
  const enableLater = (c: ToolCheck) => c.status === "not-enabled" && skills.includes(c.name);
  useEffect(() => {
    let stale = false;
    setChecks(null); setError(null); onBlocked(true); onPending([]);
    invoke<ToolCheck[]>("research_tool_preflight", { projectRoot, stepName, agent })
      .then((rows) => {
        if (stale) return;
        setChecks(rows);
        onPending(rows.filter(enableLater).map((r) => r.name));
        onBlocked(rows.some((r) => r.blocking && !enableLater(r)));
      })
      .catch((reason) => { if (!stale) { setError(String(reason)); onBlocked(true); } });
    return () => { stale = true; };
    // skills 随 key 重挂，不进依赖：调用方每次渲染都给新数组
  }, [projectRoot, stepName, agent, reload, onBlocked, onPending]);
  const agentLabel = AGENTS.find((a) => a.id === agent)?.label ?? agent;
  if (!error && !checks) return <p className="mt-1 text-micro text-l4">正在检查技能…</p>;
  const rows = checks ?? [];
  const pending = rows.filter(enableLater);
  const ready = rows.filter((c) => c.status === "available" && !c.blocking);
  const notes = rows.filter((c) => c.status !== "available" && !c.blocking && !enableLater(c));
  const blocking = rows.filter((c) => c.blocking && !enableLater(c));
  return <>
    {pending.length > 0 ? (
      <p className="mt-1 text-micro text-l3" title={pending.map((c) => c.name).join("、")}>开始时启用 {pending.length} 项给 {agentLabel}</p>
    ) : ready.length > 0 && blocking.length === 0 && !error ? (
      <p className="mt-1 text-micro text-l4" title={ready.map((c) => `${c.name}：${c.detail}`).join("\n")}>已启用到 {agentLabel}</p>
    ) : null}
    {(error || blocking.length > 0) && <section aria-label="开工工具检查" className="mt-1.5 rounded ccode-well p-2.5 text-xs">
      <div className="flex items-center justify-between gap-2">
        <h3 className="font-medium text-l2">开工前要处理</h3>
        <span className="flex gap-3 text-micro">
          {blocking.some((c) => skills.includes(c.name)) && <button type="button" className={inlineActionClass} onClick={() => setPage("skills")}>打开技能页</button>}
          <button type="button" className={inlineActionClass} onClick={() => setReload((n) => n + 1)}>重新检测</button>
        </span>
      </div>
      {error ? <p className="mt-1 text-err-text">{error}</p>
        : <ul className="mt-1 space-y-1">{blocking.map((c) => <li key={c.name} className="text-warn-text">{c.name}：{c.detail}</li>)}</ul>}
    </section>}
    {notes.map((c) => <p key={c.name} className="mt-0.5 text-micro text-l3">{c.name}：{c.detail}</p>)}
  </>;
}
