/** 模板库展开一位成员时：在目标项目里实际会用哪个 AI、什么设置。只显示，改在项目的成员设置里。 */
import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import {
  configExtras,
  configSource,
  configWho,
  resolveEffectiveConfig,
  type ConfigMember,
} from "../effective-config";
import { IS_WINDOWS } from "../hotkeys";
import { samePath } from "../path-utils";
import { useAppStore } from "../store";
import type { ProjectDto } from "../types";
import { PERMISSION_TIERS } from "./ChatPermissionBadge";

export default function MemberEffectiveConfig({ projectPath, member }: {
  projectPath: string | null;
  member: ConfigMember;
}) {
  const profiles = useAppStore((s) => s.profiles);
  const gateways = useAppStore((s) => s.gateways);
  const projectsVersion = useAppStore((s) => s.projectsVersion);
  const [project, setProject] = useState<ProjectDto | null>(null);
  useEffect(() => {
    let alive = true;
    setProject(null);
    if (!projectPath) return;
    invoke<ProjectDto[]>("list_projects")
      .then((list) => {
        if (alive) setProject((list ?? []).find((p) => samePath(p.path, projectPath, IS_WINDOWS)) ?? null);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [projectPath, projectsVersion]);

  if (!project) return <p className="text-l4">用哪个 AI：模板不指定，按项目的成员设置走</p>;
  const cfg = resolveEffectiveConfig(member, project, profiles, gateways);
  const source = configSource(cfg);
  return (
    <div data-member-config="1">
      <p className="text-l2">
        在「{project.name}」里会用：{configWho(cfg, profiles, gateways)}
        {source && <span className={cfg.broken ? "text-warn-text" : "text-l4"}>（{source}）</span>}
      </p>
      <p className="text-l4">
        {configExtras(cfg, {
          readonly: member.kind === "advisor",
          skills: [],
          tierLabel: (id) => PERMISSION_TIERS.find((t) => t.id === id)?.label,
        })}
      </p>
    </div>
  );
}
