import { formatDecisionAnswer, upsertDecisions } from "./step-decisions.ts";

/**
 * 把商量或研讨定下的方案写进本步任务书草稿（幂等替换同名 `## <sectionTitle>` 段，同时回填匹配的待拍板决定，不丢其他段落）。
 */
export function applyPlanToTaskDraft(
  currentDraft: string,
  params: {
    stepName?: string;
    decisions?: readonly { q: string; answer: string }[];
    sectionTitle: string;
    additions: string;
  },
): string {
  let next = currentDraft.trim()
    ? currentDraft.replace(/\r\n/g, "\n")
    : `# ${params.stepName ? `${params.stepName} · ` : ""}任务书草稿`;

  const decs = (params.decisions ?? [])
    .map((d) => ({ q: d.q.trim(), answer: d.answer.trim() }))
    .filter((d) => d.q && d.answer);
  if (decs.length > 0) {
    next = upsertDecisions(
      next,
      decs.map((d) => ({ q: d.q, answer: formatDecisionAnswer("approve", d.answer) })),
    );
  }

  const body = params.additions.trim();
  if (body) {
    const heading = `## ${params.sectionTitle.trim() || "商定方案"}`;
    const escaped = heading.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const sectionRe = new RegExp(`(^|\\n)${escaped}\\n[\\s\\S]*?(?=\\n## |$)`);
    const replacementBlock = `${heading}\n\n${body}`;
    if (sectionRe.test(next)) {
      next = next.replace(sectionRe, (_m, lead: string) => `${lead}${replacementBlock}`);
    } else {
      next = `${next.trimEnd()}\n\n${replacementBlock}`;
    }
  }
  return `${next.trimEnd()}\n`;
}
