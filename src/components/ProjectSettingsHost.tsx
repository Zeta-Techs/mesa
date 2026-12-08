import { lazy, Suspense, useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { useAppStore } from "../store";
import { toast } from "../toast";
import { pathKey, samePath } from "../path-utils";
import { IS_WINDOWS } from "../hotkeys";
import type { ProjectDto } from "../types";

const ProjectSettingsDrawer = lazy(() => import("./ProjectSettingsDrawer"));
const ProjectAgentsView = lazy(() => import("./ProjectAgentsView"));
const ProjectSchedulesView = lazy(() => import("./ProjectSchedulesView"));

/**
 * 没有项目页的对话文件夹（附录 B）也要能打开项目设置：侧栏 ⋯「项目设置…」与兜底卡经
 * store 的 projectSettingsReq 叫到这里，全局挂一份抽屉。对话文件夹没有成员页和定时任务页，
 * 「用哪家 Agent」与「定时任务」就放进抽屉里。
 */
export default function ProjectSettingsHost() {
  const req = useAppStore((s) => s.projectSettingsReq);
  const projectsVersion = useAppStore((s) => s.projectsVersion);
  const kinds = useAppStore((s) => s.projectKinds);
  const [project, setProject] = useState<ProjectDto | null>(null);
  const [open, setOpen] = useState(false);

  useEffect(() => {
    if (!req) return;
    let stale = false;
    invoke<ProjectDto[]>("list_projects")
      .then((list) => {
        if (stale) return;
        const hit = list.find((p) => samePath(p.path, req.path, IS_WINDOWS)) ?? null;
        if (!hit) {
          toast("没找到这个项目，它可能已从 Mesa 移除", "error");
          return;
        }
        setProject(hit);
        setOpen(true);
      })
      .catch((reason) => {
        if (!stale) toast(`打不开项目设置：${String(reason)}`, "error");
      });
    return () => {
      stale = true;
    };
  }, [req]);

  // 抽屉开着时项目被改了（换团、重命名）：重读一份，名字与工作方式跟上
  useEffect(() => {
    if (!open || !project) return;
    let stale = false;
    invoke<ProjectDto[]>("list_projects")
      .then((list) => {
        const hit = list.find((p) => samePath(p.path, project.path, IS_WINDOWS));
        if (!stale && hit) setProject(hit);
      })
      .catch(() => {});
    return () => {
      stale = true;
    };
    // 只跟 projectsVersion 走，project 自己变了不重读
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectsVersion, open]);

  if (!project) return null;
  const chatFolder = kinds[pathKey(project.path, IS_WINDOWS)] === "chat";
  const close = () => {
    setOpen(false);
    useAppStore.getState().setProjectSettingsReq(null);
  };
  const onError = (message: string) => toast(message, "error");

  return (
    <Suspense fallback={null}>
      <ProjectSettingsDrawer
        open={open}
        onClose={close}
        projectPath={project.path}
        projectName={project.name}
        workMode={project.workMode}
        onProjectChanged={() => useAppStore.getState().bumpProjectsVersion()}
        onError={onError}
      >
        {chatFolder && (
          <>
            <ProjectAgentsView
              project={project}
              onProjectChanged={setProject}
              onError={onError}
              chatOnly
            />
            <section aria-label="定时任务">
              <h3 className="mb-2 text-xs font-medium text-l3">定时任务</h3>
              <ProjectSchedulesView project={project} onError={onError} chatOnly />
            </section>
          </>
        )}
      </ProjectSettingsDrawer>
    </Suspense>
  );
}
