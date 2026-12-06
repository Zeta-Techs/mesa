import { Briefcase, Code2, MessageSquare, Users } from "lucide-react";
import { MenuSelect, SegTabs } from "./PageFrame";
import { NO_PIPELINE_CARDS, type ExpertTeamViewModel } from "../expert-teams";
import { TEAM_CHOICE_LABEL, type TeamChoice } from "../project-kind";

const ICON: Record<TeamChoice, typeof Users> = {
  chat: MessageSquare,
  research: Users,
  coding: Code2,
  office: Briefcase,
};
const ORDER: readonly TeamChoice[] = ["chat", "research", "coding", "office"];

/** 选中那一项的一句说明：专家团写几位负责人、按什么顺序，其余直白说明项目形态 */
export function teamChoiceHint(mode: TeamChoice, team: ExpertTeamViewModel | null): string {
  if (mode === "research") {
    if (!team) return "按步骤配齐专家成员，项目页是项目群。";
    const chain = team.members.map((m) => m.shortName).join(" → ");
    return `${team.members.length} 位专家：${chain}；项目页是项目群。`;
  }
  const card = NO_PIPELINE_CARDS.find((c) => c.workMode === mode);
  const tail = mode === "chat" ? "。" : "；项目页含进度条与项目助手。";
  return `${card?.hint ?? ""}${tail}`;
}

/**
 * 新建项目弹框顶上的「项目类型」（只要对话 / 专家团 / 代码项目 / 日常工作；
 * 选专家团再出一行挑哪一套内置团或我的团）。
 */
export default function ProjectTeamPicker({
  mode,
  onMode,
  teams,
  teamId,
  onTeam,
}: {
  mode: TeamChoice;
  onMode: (mode: TeamChoice) => void;
  teams: readonly ExpertTeamViewModel[];
  teamId: string | null;
  onTeam: (id: string) => void;
}) {
  const team = teams.find((t) => t.id === teamId) ?? null;
  return (
    <div aria-label="项目类型">
      <SegTabs
        variant="boxed"
        fill
        value={mode}
        onChange={onMode}
        items={ORDER.map((id) => {
          const Icon = ICON[id];
          return {
            id,
            label: (
              <>
                <Icon size={14} strokeWidth={1.8} aria-hidden="true" className="shrink-0" />
                <span className="truncate">{TEAM_CHOICE_LABEL[id]}</span>
              </>
            ),
          };
        })}
      />
      {mode === "research" && teams.length > 0 && (
        <div className="mt-2.5 flex items-center gap-2">
          <span className="shrink-0 text-xs text-l3">流程</span>
          <div className="min-w-0 flex-1">
            <MenuSelect
              aria-label="哪一套研究流程"
              value={teamId ?? ""}
              onChange={onTeam}
              options={teams.map((t) => ({
                value: t.id,
                label: `${t.name} · ${t.members.length} 位负责人${t.source === "pack" ? " · 我的团" : ""}`,
                short: t.name,
              }))}
            />
          </div>
        </div>
      )}
      <p className="mt-2 text-xs leading-5 text-l3">{teamChoiceHint(mode, team)}</p>
    </div>
  );
}
