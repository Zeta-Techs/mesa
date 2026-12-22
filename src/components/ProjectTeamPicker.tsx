import { ChevronRight, Users } from "lucide-react";
import { MenuSelect } from "./PageFrame";
import { NO_PIPELINE_CARDS, type ExpertTeamViewModel } from "../expert-teams";
import type { TeamChoice } from "../project-kind";

/** 选中那一项的一句说明：模板写几位负责人/岗位成员，其余直白说明项目形态 */
export function teamChoiceHint(mode: TeamChoice, team: ExpertTeamViewModel | null): string {
  if (team?.source === "role") {
    const names = team.members.map((m) => m.shortName).join(" · ");
    const lane = team.workMode === "coding" ? "各自在独立 Git 分支里做" : "各自在单独的文件夹里做，你验收后才写回项目";
    return `${team.members.length} 位岗位专家：${names}；${lane}。`;
  }
  if (mode === "research") {
    if (!team) return "每一步配一位负责人，建好后进入主对话。";
    const chain = team.members.map((m) => m.shortName).join(" → ");
    return `${team.members.length} 位负责人：${chain}；建好后进入主对话。`;
  }
  const card = NO_PIPELINE_CARDS.find((c) => c.workMode === mode);
  const tail = mode === "chat" ? "。" : "；项目页含进度条与项目助手。";
  return `${card?.hint ?? ""}${tail}`;
}

/**
 * 新建项目 / 添加已有文件夹弹窗里的轻量「同时套用模板」区（2026-12-06 拍板，12-08 补齐岗位协作，12-22 统一叫模板）：
 * - 默认建普通项目工作区（mode = "chat"），这里只收成一行轻入口，不强迫选项目类型；
 * - 点开或从模板库「用这个模板开项目」进入时展开，可选研究流程或岗位协作，也能点「先不用」退回普通项目。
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
  const expanded = mode === "research" || Boolean(team && team.source === "role" && mode === (team.workMode ?? "office"));

  if (!expanded) {
    return (
      <button
        type="button"
        aria-expanded={false}
        onClick={() => {
          const picked = team ?? teams[0] ?? null;
          if (picked && !teamId) onTeam(picked.id);
          onMode(picked?.source === "role" ? (picked.workMode ?? "office") : "research");
        }}
        className="flex w-full items-center justify-between gap-2 rounded-lg border border-hairline bg-inset/35 px-3 py-2 text-left text-xs transition-colors hover:bg-hover/50"
      >
        <span className="inline-flex min-w-0 items-center gap-2 text-l2">
          <Users size={13.5} strokeWidth={1.8} aria-hidden="true" className="shrink-0 text-l3" />
          <span className="font-medium">同时套用模板</span>
          <span className="truncate text-micro text-l4">可选，研究流程或岗位协作</span>
        </span>
        <ChevronRight size={13.5} strokeWidth={1.8} aria-hidden="true" className="shrink-0 text-l4" />
      </button>
    );
  }

  return (
    <div
      aria-label="模板选择"
      className="rounded-lg border border-hairline bg-inset/40 px-3 py-2.5 text-xs"
    >
      <div className="flex items-center justify-between gap-2">
        <span className="inline-flex items-center gap-1.5 font-medium text-l1">
          <Users size={13.5} strokeWidth={1.8} aria-hidden="true" className="text-l3" />
          <span>套用模板</span>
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
          <span className="shrink-0 text-xs text-l3">模板</span>
          <div className="min-w-0 flex-1">
            <MenuSelect
              aria-label="选择模板"
              value={teamId ?? ""}
              onChange={(id) => {
                onTeam(id);
                const next = teams.find((t) => t.id === id);
                if (next) {
                  onMode(next.source === "role" ? (next.workMode ?? "office") : "research");
                }
              }}
              options={teams.map((t) => ({
                value: t.id,
                label:
                  t.source === "role"
                    ? `${t.name} · ${t.members.length} 位岗位专家 · 并行`
                    : `${t.name} · ${t.members.length} 位负责人${t.source === "pack" ? " · 我的任务" : ""}`,
                short: t.name,
              }))}
            />
          </div>
        </div>
      )}
      <p className="mt-2 text-micro leading-5 text-l3">{teamChoiceHint(mode, team)}</p>
    </div>
  );
}
