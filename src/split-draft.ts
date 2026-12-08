/**
 * 项目默认连接读取（事件里一次性读 store，不是选择器）：供项目助手派活等复用。
 */
import { goalDefaultProfile } from "./project-agents";
import { useAppStore } from "./store";
import type { ProjectDto } from "./types";

export function projectDefaultProfile(project: ProjectDto | null) {
  const state = useAppStore.getState();
  const hidden = state.settings?.hiddenProfiles ?? [];
  const visible = state.profiles.filter((p) => !hidden.includes(p.id) || p.id === project?.defaultProfiles?.[p.agent]);
  return goalDefaultProfile(visible, project?.defaultAgent, project?.defaultProfiles);
}
