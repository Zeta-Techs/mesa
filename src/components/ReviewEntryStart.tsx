import { REVIEW_STAGE_LABEL, type ReviewEntryPlan, type ReviewEntryTask } from "../review-entry-routing";
import { joinRepoPath } from "../path-utils";
import { MAX_MATERIALS } from "../consult";
import type { ComposerSeed } from "./ChatComposer";
import { primaryActionClass } from "./PageFrame";

export default function ReviewEntryStart({
  plan,
  root,
  onSeed,
  reviewTasks,
  selectedTaskId,
  onSelectTask,
}: {
  plan: ReviewEntryPlan;
  root: string;
  onSeed: (seed: ComposerSeed) => void;
  reviewTasks: readonly ReviewEntryTask[];
  selectedTaskId: string;
  onSelectTask: (id: string) => void;
}) {
  const empty = plan.kind === "new-template";
  const label = empty ? "讨论综述任务书" : `继续${REVIEW_STAGE_LABEL[plan.stage]}`;
  const materials = plan.materialScope.slice(0, MAX_MATERIALS);
  return (
    <div className="mt-2 rounded-lg border border-hairline bg-surface px-3 py-2 text-xs text-l2">
      <p>
        {plan.existingTask ? `已有任务：${plan.existingTask.name}。` : ""}
        {empty ? "先明确研究问题、纳排口径与交付范围。" : `建议从${REVIEW_STAGE_LABEL[plan.stage]}接续。`}
      </p>
      {reviewTasks.length > 1 && (
        <label className="mt-2 flex items-center gap-2">
          <span>接续任务</span>
          <select className="min-w-0 rounded border border-field bg-raised px-1.5 py-0.5"
            value={selectedTaskId} onChange={(event) => onSelectTask(event.target.value)}>
            <option value="">按项目进度</option>
            {reviewTasks.map((task) => <option key={task.id} value={task.id}>{task.name}</option>)}
          </select>
        </label>
      )}
      {materials.length > 0 && (
        <details className="mt-1">
          <summary className="cursor-pointer text-l3">本次材料</summary>
          <ul className="mt-1 max-h-28 space-y-0.5 overflow-auto text-l3">
            {materials.map((file) => <li key={file}>{file}</li>)}
          </ul>
        </details>
      )}
      <button type="button" className={`${primaryActionClass} mt-2`} aria-label={label} onClick={() => onSeed({
        text: empty
          ? "我想写一篇综述。先讨论任务书，请从研究问题、范围和已有材料中选一个最能决定下一步的问题来问我，暂不写文件或新开会话。"
          : `请从${REVIEW_STAGE_LABEL[plan.stage]}接续${plan.existingTask ? `已有任务「${plan.existingTask.name}」` : "现有工作"}。先核对已确认的决定、可用材料和未处理分歧，给我需要判断的下一步，暂不写文件或新开会话。`,
        paths: materials.map((file) => joinRepoPath(root, file)),
      })}>
        {label}
      </button>
    </div>
  );
}
