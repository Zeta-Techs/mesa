import { useMemo, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { Check, X } from "lucide-react";
import {
  applySettingAnswer,
  buildWelcomeRoadmap,
  unfilledProjectSettings,
  type GroupOverviewDto,
} from "../project-group";
import { SETTING_NOTES } from "../setting-choices";
import { toast } from "../toast";
import type { ProjectConfigReadDto } from "../types";
import { compactFieldClass, secondaryActionClass } from "./PageFrame";

const GUIDE_TILES = [
  { n: "1", title: "顶上看进度", desc: "每个圆圈代表一位步骤负责人，点击先切到对应步骤" },
  { n: "2", title: "群里问与看线程", desc: "直接跟项目助手说，补料单与派活自动整理成线程" },
  { n: "3", title: "右栏收「要你」", desc: "等你审、等你答、等确认的事集中在一处不漏项" },
  { n: "4", title: "保存始终由你点", desc: "AI 产出先在独立工作副本，审过再保存进项目" },
];

/**
 * 新项目开场卡 + 30 秒导览 + 未填全局设定点选（§19.2 第 1 条 / P0）：
 * 只在全新套模板项目且未点过「知道了」时出现，可一键收起。
 */
export default function GroupWelcomeCard({
  overview,
  onDismiss,
  onSettingsUpdated,
}: {
  overview: GroupOverviewDto;
  onDismiss: () => void;
  onSettingsUpdated: () => void;
}) {
  const roadmap = useMemo(() => buildWelcomeRoadmap(overview.members), [overview.members]);
  const unfilled = useMemo(() => unfilledProjectSettings(overview.settings), [overview.settings]);
  const [drafts, setDrafts] = useState<Record<number, string>>({});
  const [savingIdx, setSavingIdx] = useState<number | null>(null);

  async function saveSetting(index: number, q: string, value: string) {
    const trimmed = value.trim();
    if (!trimmed) return;
    setSavingIdx(index);
    try {
      const read = await invoke<ProjectConfigReadDto>("read_project_config", {
        path: overview.projectRoot,
      });
      const nextSettings = applySettingAnswer(read.config.settings ?? [], index, q, trimmed);
      await invoke("write_project_config", {
        path: overview.projectRoot,
        config: { ...read.config, settings: nextSettings },
      });
      toast(`已记下「${q}：${trimmed}」`, "success");
      onSettingsUpdated();
    } catch (reason) {
      toast(`保存设定失败：${String(reason)}`, "error");
    } finally {
      setSavingIdx(null);
    }
  }

  return (
    <section
      aria-label="项目群开场引导"
      className="ccode-well rounded-xl p-4"
    >
      <div className="flex items-start justify-between gap-2">
        <div>
          <h3 className="text-sm font-semibold text-l1">
            项目群已就位 · 共 {roadmap.length} 位步骤负责人
          </h3>
          <p className="mt-0.5 text-xs text-l3">
            按流程顺序分工推进，你可以随时在下面问项目助手，或点上方步骤圆圈开工。
          </p>
        </div>
        <button
          type="button"
          onClick={onDismiss}
          className="inline-flex h-6 items-center gap-1 rounded-md px-2 text-xs text-l3 transition-colors hover:bg-hover hover:text-l1"
        >
          知道了
          <X size={12} strokeWidth={1.8} aria-hidden="true" />
        </button>
      </div>

      {/* 30 秒四格导览 */}
      <div className="mt-3 grid grid-cols-2 gap-2">
        {GUIDE_TILES.map((t) => (
          <div key={t.n} className="rounded-lg bg-inset px-2.5 py-2">
            <p className="text-xs font-medium text-l1">
              <span className="mr-1 text-micro text-l4">{t.n}.</span>
              {t.title}
            </p>
            <p className="mt-0.5 text-micro leading-4 text-l3">{t.desc}</p>
          </div>
        ))}
      </div>

      {/* 流程路线图 */}
      {roadmap.length > 0 && (
        <div className="mt-3">
          <p className="mb-1.5 text-micro font-medium text-l3">本流程路线图</p>
          <ol className="space-y-1">
            {roadmap.map((r) => (
              <li
                key={r.stepN}
                className="flex items-center gap-2 rounded-lg bg-inset/70 px-2.5 py-1.5 text-xs"
              >
                <span className="flex size-5 shrink-0 items-center justify-center rounded-full border border-hairline bg-canvas text-micro font-medium text-l1">
                  {r.avatar}
                </span>
                <span className="shrink-0 font-medium text-l1">{r.shortName}</span>
                <span className="min-w-0 flex-1 truncate text-l3" title={r.deliverable}>
                  交：{r.deliverable}
                </span>
                {r.saved && (
                  <Check size={12} strokeWidth={2.2} className="shrink-0 text-ok-text" aria-label="已完成" />
                )}
              </li>
            ))}
          </ol>
        </div>
      )}

      {/* 尚未填完的项目全局设定：复用 setting-choices.ts 直接点选 */}
      {unfilled.length > 0 && (
        <div className="mt-3 border-t border-hairline pt-3">
          <p className="mb-2 text-micro font-medium text-l3">
            顺手定一下项目全局设定（可跳过，后续随时在项目设置改）
          </p>
          <div className="space-y-2.5">
            {unfilled.slice(0, 4).map((item) => {
              const notes = SETTING_NOTES[item.field.q];
              const isSaving = savingIdx === item.index;
              return (
                <div key={item.index} className="space-y-1">
                  <p className="text-xs font-medium text-l2">{item.field.q}</p>
                  {item.field.options ? (
                    <div className="flex flex-wrap gap-1.5">
                      {item.field.options.map((opt) => (
                        <button
                          key={opt}
                          type="button"
                          disabled={isSaving}
                          title={notes?.options[opt] ?? opt}
                          onClick={() => void saveSetting(item.index, item.field.q, opt)}
                          className={secondaryActionClass}
                        >
                          {opt}
                        </button>
                      ))}
                    </div>
                  ) : (
                    <div className="flex items-center gap-1.5">
                      <input
                        type="text"
                        value={drafts[item.index] ?? ""}
                        onChange={(e) =>
                          setDrafts((cur) => ({ ...cur, [item.index]: e.target.value }))
                        }
                        placeholder={item.field.hint || "填写答案…"}
                        className={`${compactFieldClass} flex-1`}
                        onKeyDown={(e) => {
                          if (e.key === "Enter") {
                            e.preventDefault();
                            void saveSetting(item.index, item.field.q, drafts[item.index] ?? "");
                          }
                        }}
                      />
                      <button
                        type="button"
                        disabled={isSaving || !(drafts[item.index] ?? "").trim()}
                        onClick={() =>
                          void saveSetting(item.index, item.field.q, drafts[item.index] ?? "")
                        }
                        className={secondaryActionClass}
                      >
                        记下
                      </button>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      )}
    </section>
  );
}
