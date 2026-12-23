import { REVIEW_STAGE_LABEL, type ReviewEntryPlan, type ReviewEntryTask } from "../review-entry-routing";
import { joinRepoPath } from "../path-utils";
import { MAX_MATERIALS } from "../consult";
import type { ComposerSeed } from "./ChatComposer";
import { MenuSelect, primaryActionClass, quietActionClass } from "./PageFrame";

export default function ReviewEntryStart({
  plan,
  root,
  onSeed,
  reviewTasks,
  selectedTaskId,
  onSelectTask,
  probeError = null,
  onRetryProbe,
}: {
  plan: ReviewEntryPlan | null;
  root: string;
  onSeed: (seed: ComposerSeed) => void;
  reviewTasks: readonly ReviewEntryTask[];
  selectedTaskId: string;
  onSelectTask: (id: string) => void;
  probeError?: string | null;
  onRetryProbe?: () => void;
}) {
  if (!plan && !probeError) return null;
  const empty = plan?.kind === "new-template";
  const label = plan ? (empty ? "讨论综述任务书" : `继续${REVIEW_STAGE_LABEL[plan.stage]}`) : "";
  const materials = plan ? plan.materialScope.slice(0, MAX_MATERIALS) : [];
  return (
    <div className="space-y-2">
      {probeError && (
        <div
          role="alert"
          data-review-probe-error="1"
          className="mt-2 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-warn-text/30 bg-warn/25 px-3 py-2 text-xs text-warn-text"
        >
          <span>暂时无法读取项目材料（{probeError}），可直接继续对话或重试探测。</span>
          {onRetryProbe && (
            <button
              type="button"
              aria-label="重试读取综述材料"
              onClick={onRetryProbe}
              className={quietActionClass}
            >
              重试读取综述材料
            </button>
          )}
        </div>
      )}
      {plan && (
        <div className="mt-2 rounded-lg border border-hairline bg-strip px-3 py-2 text-xs text-l2">
          <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
            {reviewTasks.length > 1 && (
              <div className="flex min-w-0 items-center gap-2">
                <span className="shrink-0">接续任务</span>
                <MenuSelect
                  aria-label="接续任务"
                  className="w-40"
                  value={selectedTaskId}
                  onChange={onSelectTask}
                  options={[
                    { value: "", label: "按项目进度" },
                    ...reviewTasks.map((task) => ({ value: task.id, label: task.name })),
                  ]}
                />
              </div>
            )}
            <p className="min-w-0 flex-1 basis-40">
              {/* 下拉框已经写着选中的任务名，不再重复一遍 */}
              {plan.existingTask && !(reviewTasks.length > 1 && selectedTaskId) ? `已有任务：${plan.existingTask.name}。` : ""}
              {empty ? "先明确研究问题、纳排口径与交付范围。" : `建议从${REVIEW_STAGE_LABEL[plan.stage]}接续。`}
            </p>
            <button type="button" className={`${primaryActionClass} ml-auto shrink-0`} aria-label={label} onClick={() => onSeed({
              text: empty
                ? "我想写一篇综述。先讨论任务书，请从研究问题、范围和已有材料中选一个最能决定下一步的问题来问我，暂不写文件或新开会话。"
                : `请从${REVIEW_STAGE_LABEL[plan.stage]}接续${plan.existingTask ? `已有任务「${plan.existingTask.name}」` : "现有工作"}。先核对已确认的决定、可用材料和未处理分歧，给我需要判断的下一步，暂不写文件或新开会话。`,
              paths: materials.map((file) => joinRepoPath(root, file)),
            })}>
              {label}
            </button>
          </div>
          {materials.length > 0 && (
            <details className="mt-1">
              <summary className="cursor-pointer text-l3">本次材料（{materials.length}）</summary>
              <ul className="mt-1 max-h-28 space-y-0.5 overflow-auto text-l3">
                {materials.map((file) => <li key={file}>{file}</li>)}
              </ul>
            </details>
          )}
        </div>
      )}
    </div>
  );
}
