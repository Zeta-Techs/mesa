/** 项目长期知识里的「按旧规则保存的成果」：规则改了或撤回后，列出最近一次保存时用的还是旧规则的文件。
 *  只提示，不改成果；旧保存记录没记规则的如实写「没有记录」。 */
import { shortVersionId } from "../acceptance-log";
import type { OutdatedRuleSave } from "../project-memory-lifecycle";

export default function OutdatedRuleSaves({ saves = [], truncated = false, unrecorded = 0, rulesChanged = false }: {
  saves?: OutdatedRuleSave[];
  truncated?: boolean;
  unrecorded?: number;
  /** 有规则被替代或撤回过：没有记录的成果这时才值得提 */
  rulesChanged?: boolean;
}) {
  if (saves.length === 0) {
    return rulesChanged && unrecorded > 0
      ? <p className="text-micro text-l4">有 {unrecorded} 份成果保存时没有记录规则，无法判断是不是按旧规则做的。</p>
      : null;
  }
  return (
    <section aria-label="按旧规则保存的成果" className="rounded-md ccode-well p-2 text-xs leading-5">
      <p className="font-medium text-warn-text">这些成果保存时用的是旧规则，要不要重做由你决定</p>
      <ul className="mt-1 space-y-1.5">
        {saves.map((save) => (
          <li key={`${save.versionId}:${save.decidedAt}:${save.paths[0]}`}>
            <p className="break-all text-l2">
              {save.paths.join("、")}
              <span className="text-micro text-l4"> · {save.decidedAt.slice(0, 10)} 保存{save.versionId ? ` · ${shortVersionId(save.versionId)}` : ""}</span>
            </p>
            {save.changes.map((change) => (
              <p key={change.before} className="text-l3">
                当时：{change.before} → 现在：{change.now ?? "已撤回"}
              </p>
            ))}
          </li>
        ))}
      </ul>
      {truncated && <p className="mt-1 text-micro text-l4">只列出最近 {saves.length} 次保存，更早的没有列出。</p>}
      {unrecorded > 0 && <p className="mt-1 text-micro text-l4">另有 {unrecorded} 份成果保存时没有记录规则，无法判断。</p>}
    </section>
  );
}
