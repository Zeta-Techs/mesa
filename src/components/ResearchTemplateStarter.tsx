import type { ReactNode } from "react";
import { ChevronDown, ChevronRight } from "lucide-react";
import { PIPELINE_TEMPLATES, UNTESTED_TEMPLATE_BADGE, UNTESTED_TEMPLATE_HINT } from "../pipeline-presets";
import { MAIN_CHAT_PRIMARY_STARTERS } from "../setting-choices";
import { packDeskPaneCount } from "../expert-teams";
import type { TaskPackDto } from "../types";
import { quietActionClass } from "./PageFrame";

const PRIMARY_IDS = new Set<string>(MAIN_CHAT_PRIMARY_STARTERS.map((item) => item.templateId));

/** 主对话空态「想从哪里开始？」：挑一个研究模板，或关掉直接聊。只选不写盘。 */
export default function ResearchTemplateStarter({ packs, busyId, moreOpen, onToggleMore, onPick, onApplyPack, onDismiss, notice }: {
  packs: TaskPackDto[];
  busyId: string | null;
  moreOpen: boolean;
  onToggleMore: () => void;
  onPick: (templateId: string) => void;
  onApplyPack: (pack: TaskPackDto) => void;
  onDismiss: () => void;
  notice?: ReactNode;
}) {
  const busy = busyId !== null;
  const row = "group flex w-full items-center gap-2 rounded-xl border border-field px-3 py-2 text-left transition-colors hover:bg-hover disabled:opacity-50";
  return (
    <section data-research-main-starter="1" aria-label="新项目研究设定" className="mx-auto w-full rounded-2xl ccode-well p-4">
      <div className="flex items-center justify-between gap-2">
        <h2 className="text-sm font-semibold text-l1">想从哪里开始？</h2>
        <button type="button" onClick={onDismiss} title="不选模板也能直接聊，之后随时可以再选" className={quietActionClass}>先不设</button>
      </div>
      <div className="mt-3 grid grid-cols-2 gap-2 max-sm:grid-cols-1">
        {MAIN_CHAT_PRIMARY_STARTERS.map((item) => {
          const tpl = PIPELINE_TEMPLATES.find((t) => t.id === item.templateId);
          return (
            <button
              key={item.key}
              type="button"
              disabled={busy}
              onClick={() => onPick(item.templateId)}
              className="group flex flex-col items-start rounded-xl border border-field px-3.5 py-2.5 text-left transition-colors hover:bg-hover disabled:opacity-50"
            >
              <span className="flex w-full items-center gap-1.5">
                <span className="text-sm font-medium text-l1">{item.label}</span>
                {item.badge && (
                  <span className="rounded-full border border-cta-bd/60 bg-cta/10 px-1.5 py-0.5 text-micro font-medium text-l1">{item.badge}</span>
                )}
                {tpl && <span className="ml-auto text-micro text-l4 group-hover:text-l2">{tpl.steps.length} 步</span>}
              </span>
              <span className="mt-1 text-xs leading-5 text-l3">{item.summary}</span>
            </button>
          );
        })}
      </div>
      <div className="mt-2.5">
        <button
          type="button"
          aria-expanded={moreOpen}
          onClick={onToggleMore}
          className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs text-l2 transition-colors hover:bg-hover hover:text-l1"
        >
          {moreOpen ? <ChevronDown size={14} strokeWidth={1.8} aria-hidden="true" /> : <ChevronRight size={14} strokeWidth={1.8} aria-hidden="true" />}
          <span>更多</span>
        </button>
        {moreOpen && (
          <div className="mt-2 space-y-1.5">
            {PIPELINE_TEMPLATES.filter((t) => !PRIMARY_IDS.has(t.id)).map((t) => (
              <button key={t.id} type="button" disabled={busy} onClick={() => onPick(t.id)} title={t.description} className={row}>
                <span className="text-xs font-medium text-l1">{t.name}</span>
                {!t.fieldTested && (
                  <span className="rounded-full bg-inset px-1.5 py-0.5 text-micro text-l3" title={UNTESTED_TEMPLATE_HINT}>{UNTESTED_TEMPLATE_BADGE}</span>
                )}
                <span className="ml-auto shrink-0 text-micro text-l4 group-hover:text-l2">{t.steps.length} 步</span>
              </button>
            ))}
            {packs.map((pack) => (
              <button key={pack.id} type="button" disabled={busy} onClick={() => onApplyPack(pack)} title={pack.description || undefined} className={row}>
                <span className="text-xs font-medium text-l1">{pack.name}</span>
                <span className="ml-auto shrink-0 text-micro text-l4 group-hover:text-l2">
                  {busyId === pack.id ? "写入中…" : packDeskPaneCount(pack) ? `协作桌 · ${packDeskPaneCount(pack)} 栏` : `${pack.steps.length} 步`}
                </span>
              </button>
            ))}
          </div>
        )}
      </div>
      {notice}
    </section>
  );
}
