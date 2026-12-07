import { ChevronRight, Users } from "lucide-react";
import { MenuSelect } from "./PageFrame";
import { NO_PIPELINE_CARDS, type ExpertTeamViewModel } from "../expert-teams";
import type { TeamChoice } from "../project-kind";

/** 选中那一项的一句说明：专家团写几位负责人、按什么顺序，其余直白说明项目形态 */
export function teamChoiceHint(mode: TeamChoice, team: ExpertTeamViewModel | null): string {
  if (mode === "research") {
    if (!team) return "每一步配一位负责人，建好后进入项目群。";
    const chain = team.members.map((m) => m.shortName).join(" → ");
    return `${team.members.length} 位负责人：${chain}；建好后进入项目群。`;
  }
  const card = NO_PIPELINE_CARDS.find((c) => c.workMode === mode);
  const tail = mode === "chat" ? "。" : "；项目页含进度条与项目助手。";
  return `${card?.hint ?? ""}${tail}`;
}

/**
 * 新建项目 / 添加已有文件夹弹窗里的轻量「同时请入专家团」区（2026-12-06 拍板）：
 * - 默认建普通项目工作区（mode = "chat"），这里只收成一行轻入口，不强迫选项目类型；
 * - 点开或从专家团页「用这个团开项目」进入时展开，挑一套研究流程团，也能点「先不用」退回普通项目。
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
  const expanded = mode === "research";
  const team = teams.find((t) => t.id === teamId) ?? null;

  if (!expanded) {
    return (
      <button
        type="button"
        aria-expanded={false}
        onClick={() => onMode("research")}
        className="flex w-full items-center justify-between gap-2 rounded-lg border border-hairline bg-inset/35 px-3 py-2 text-left text-xs transition-colors hover:bg-hover/50"
      >
        <span className="inline-flex min-w-0 items-center gap-2 text-l2">
          <Users size={13.5} strokeWidth={1.8} aria-hidden="true" className="shrink-0 text-l3" />
          <span className="font-medium">同时请入专家团</span>
          <span className="truncate text-micro text-l4">可选，建好后再请也行</span>
        </span>
        <ChevronRight size={13.5} strokeWidth={1.8} aria-hidden="true" className="shrink-0 text-l4" />
      </button>
    );
  }

  return (
    <div
      aria-label="专家团选择"
      className="rounded-lg border border-hairline bg-inset/40 px-3 py-2.5 text-xs"
    >
      <div className="flex items-center justify-between gap-2">
        <span className="inline-flex items-center gap-1.5 font-medium text-l1">
          <Users size={13.5} strokeWidth={1.8} aria-hidden="true" className="text-l3" />
          <span>请入专家团</span>
        </span>
        <button
          type="button"
          onClick={() => onMode("chat")}
          className="rounded px-1.5 py-0.5 text-micro text-l3 transition-colors hover:bg-hover hover:text-l1"
        >
          先不用
        </button>
      </div>
      {teams.length > 0 && (
        <div className="mt-2 flex items-center gap-2">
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
      <p className="mt-2 text-micro leading-5 text-l3">{teamChoiceHint("research", team)}</p>
    </div>
  );
}
