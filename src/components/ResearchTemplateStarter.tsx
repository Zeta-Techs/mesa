import type { ReactNode } from "react";
import { ChevronDown, ChevronRight } from "lucide-react";
import { PIPELINE_TEMPLATES, UNTESTED_TEMPLATE_BADGE, UNTESTED_TEMPLATE_HINT } from "../pipeline-presets";
import { MAIN_CHAT_PRIMARY_STARTERS } from "../setting-choices";
import { packDeskPaneCount } from "../expert-teams";
import { SINGLE_JOBS, type SingleJob } from "../single-jobs";
import type { TaskPackDto } from "../types";
import { quietActionClass } from "./PageFrame";

const PRIMARY_IDS = new Set<string>(MAIN_CHAT_PRIMARY_STARTERS.map((item) => item.templateId));

/** 主对话「想从哪里开始？」：挑一个研究模板，或关掉直接聊。已有流程的项目打 `/模板` 出同一张，选了接在后面。只选不写盘。 */
export default function ResearchTemplateStarter({ adding = false, appliedIds, packs, busyId, moreOpen, onToggleMore, onPick, onApplyPack, onPickJob, onDismiss, notice }: {
  /** 项目已有步骤：这次是在后面再接一段 */
  adding?: boolean;
  /** 已经整套在流程里的模板 id */
  appliedIds?: ReadonlySet<string>;
  packs: TaskPackDto[];
  busyId: string | null;
  moreOpen: boolean;
  onToggleMore: () => void;
  onPick: (templateId: string) => void;
  onApplyPack: (pack: TaskPackDto) => void;
  /** 只做一件事：开场白填进输入框，不加步骤 */
  onPickJob: (job: SingleJob) => void;
  onDismiss: () => void;
  notice?: ReactNode;
}) {
  const busy = busyId !== null;
  const row = "group flex w-full items-center gap-2 rounded-xl border border-field px-3 py-2 text-left transition-colors hover:bg-hover disabled:opacity-50";
  return (
    <section data-research-main-starter="1" aria-label="新项目研究设定" className="mx-auto w-full rounded-2xl ccode-well p-4">
      <div className="flex items-center justify-between gap-2">
        <h2 className="text-sm font-semibold text-l1">{adding ? "接着做什么？" : "想从哪里开始？"}</h2>
        <button type="button" onClick={onDismiss} title={adding ? undefined : "不选模板也能直接聊，之后在输入框打 /模板 随时再选"} className={quietActionClass}>
          {adding ? "取消" : "先不设"}
        </button>
      </div>
      {adding && <p className="mt-1 text-xs leading-5 text-l3">选的步骤接在现有流程后面，已经做好的不动。</p>}
      <div className="mt-3 grid grid-cols-2 gap-2 max-sm:grid-cols-1">
        {MAIN_CHAT_PRIMARY_STARTERS.map((item) => {
          const tpl = PIPELINE_TEMPLATES.find((t) => t.id === item.templateId);
          const applied = appliedIds?.has(item.templateId) ?? false;
          return (
            <button
              key={item.key}
              type="button"
              disabled={busy || applied}
              onClick={() => onPick(item.templateId)}
              className="group flex flex-col items-start rounded-xl border border-field px-3.5 py-2.5 text-left transition-colors hover:bg-hover disabled:opacity-50"
            >
              <span className="flex w-full items-center gap-1.5">
                <span className="text-sm font-medium text-l1">{item.label}</span>
                {item.badge && (
                  <span className="rounded-full border border-cta-bd/60 bg-cta/10 px-1.5 py-0.5 text-micro font-medium text-l1">{item.badge}</span>
                )}
                {tpl && <span className="ml-auto text-micro text-l4 group-hover:text-l2">{applied ? "已在流程里" : `${tpl.steps.length} 步`}</span>}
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
              <button key={t.id} type="button" disabled={busy || appliedIds?.has(t.id)} onClick={() => onPick(t.id)} title={t.description} className={row}>
                <span className="text-xs font-medium text-l1">{t.name}</span>
                {!t.fieldTested && (
                  <span className="rounded-full bg-inset px-1.5 py-0.5 text-micro text-l3" title={UNTESTED_TEMPLATE_HINT}>{UNTESTED_TEMPLATE_BADGE}</span>
                )}
                <span className="ml-auto shrink-0 text-micro text-l4 group-hover:text-l2">{appliedIds?.has(t.id) ? "已在流程里" : `${t.steps.length} 步`}</span>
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
      <div data-single-jobs="1" role="group" aria-label="只做一件事" className="mt-3 flex flex-wrap items-center gap-1.5 border-t border-hairline/60 pt-3">
        <span className="mr-1 text-xs text-l3" title="不加步骤：开场白填进输入框，补上材料再发">只做一件事</span>
        {SINGLE_JOBS.map((job) => (
          <button
            key={job.id}
            type="button"
            disabled={busy}
            title={job.hint}
            onClick={() => onPickJob(job)}
            className="rounded-lg border border-field px-2.5 py-1 text-xs text-l2 transition-colors hover:bg-hover hover:text-l1 disabled:opacity-50"
          >
            {job.label}
          </button>
        ))}
      </div>
      {notice}
    </section>
  );
}
