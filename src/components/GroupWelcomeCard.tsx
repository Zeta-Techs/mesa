import { useMemo, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { X } from "lucide-react";
import {
  applySettingAnswer,
  unfilledProjectSettings,
  type GroupOverviewDto,
} from "../project-group";
import { SETTING_NOTES } from "../setting-choices";
import { toast } from "../toast";
import type { ProjectConfigReadDto } from "../types";
import { compactFieldClass, secondaryActionClass } from "./PageFrame";

/**
 * 新项目开场引导（极简版）：
 * 仅在全新、尚未有任何步骤保存或历史线程的项目里出现，不再重画顶部花名册已列出的步骤路线图。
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
      className="ccode-well rounded-lg border border-hairline px-3.5 py-2.5 text-xs"
    >
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <p className="font-medium text-l1">
            项目群已就位 · 共 {overview.members.length} 位步骤负责人
          </p>
          <p className="mt-0.5 text-micro leading-4 text-l3">
            点上方圆圈找对应负责人开工，或在下方输入框直接跟项目助手说（点 @ 可交代给某位负责人）；所有产出均由你审过再保存。
          </p>
        </div>
        <button
          type="button"
          onClick={onDismiss}
          className="inline-flex h-6 shrink-0 items-center gap-1 rounded-md px-2 text-micro text-l3 transition-colors hover:bg-hover hover:text-l1"
        >
          知道了
          <X size={12} strokeWidth={1.8} aria-hidden="true" />
        </button>
      </div>

      {/* 尚未填完的项目全局设定：复用 setting-choices.ts 直接点选 */}
      {unfilled.length > 0 && (
        <div className="mt-2.5 border-t border-hairline pt-2.5">
          <p className="mb-2 text-micro font-medium text-l3">
            顺手定一下项目全局设定（可跳过，后续随时在项目设置改）
          </p>
          <div className="space-y-2">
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
