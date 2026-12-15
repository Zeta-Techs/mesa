/** 编辑 Mesa 记录的对话步骤归属，不改会话文件。 */
type DraggableChat = {
  workspace?: string | null;
  stepName?: string | null;
};

/** ⋯ 里「移出这一步」：步骤归属是记出来的（商量、研讨接力、人手拖进来的），不是工作区定的 */
export function canLeaveStep(s: DraggableChat): boolean {
  return Boolean(s.stepName?.trim()) && !s.workspace?.trim();
}

/** 写步骤归属要写到哪几段：接力对话列表里只占一行，各段都写，不然代表接过前面那段的步骤又回来了 */
export function stepWriteTargets(s: {
  agent: string;
  sessionId: string;
  relaySegments?: readonly { agent: string; sessionId: string }[] | null;
}): { agent: string; sessionId: string }[] {
  const out = [{ agent: s.agent, sessionId: s.sessionId }];
  for (const seg of s.relaySegments ?? []) {
    if (!out.some((x) => x.agent === seg.agent && x.sessionId === seg.sessionId)) {
      out.push({ agent: seg.agent, sessionId: seg.sessionId });
    }
  }
  return out;
}
