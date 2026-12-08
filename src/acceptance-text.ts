/** 任务书里的 `{skill:lit-notes}` 占位写成「「lit-notes」技能」（供负责人私聊工位展示简报用） */
export function readableBrief(text: string): string {
  return text.replace(/\{skill:([\w-]+)\}(\s*技能)?/g, "「$1」技能");
}
