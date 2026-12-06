import { useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import type {
  ProjectConfigDto,
  ProjectConfigReadDto,
  ProjectDto,
  ProjectStepDto,
  WorkspaceDto,
} from "../types";
import ProjectSettingsDrawer from "./ProjectSettingsDrawer";
import PipelineEditor from "./PipelineEditor";
import HistoryOverlay from "./HistoryOverlay";

/**
 * 科研项目在「项目群 / 文件 / 定时任务 / 成员」等页签下打开设置、流程编辑器或历史记录时的轻量宿主。
 * 替代过去挂载隐藏态 `<ProjectGroup surfaceHidden>` 的做法，零步骤轮询、零工作区健康/Git 副作用。
 */
export default function ResearchOverlaysHost({
  project,
  workspaces,
  chromeReq,
  onChromeConsumed,
  onOverlayIdle,
  onRefresh,
  onError,
}: {
  project: ProjectDto;
  workspaces: readonly WorkspaceDto[];
  chromeReq: { action: string; token: number } | null;
  onChromeConsumed?: () => void;
  onOverlayIdle?: () => void;
  onRefresh: () => void | Promise<void>;
  onError: (msg: string) => void;
}) {
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [editorOpen, setEditorOpen] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [cfg, setCfg] = useState<ProjectConfigDto | null>(null);
  const [cfgWarnings, setCfgWarnings] = useState<string[]>([]);
  const [pipelineSaving, setPipelineSaving] = useState(false);
  const consumedTokenRef = useRef<number | null>(null);
  const seenOpenRef = useRef(false);

  async function reloadCfg(projectPath: string) {
    const read = await invoke<ProjectConfigReadDto>("read_project_config", {
      path: projectPath,
    });
    setCfg(read.config);
    setCfgWarnings(read.warnings ?? []);
  }

  useEffect(() => {
    if (!chromeReq) return;
    if (consumedTokenRef.current === chromeReq.token) return;
    consumedTokenRef.current = chromeReq.token;
    if (chromeReq.action === "settings") {
      setSettingsOpen(true);
    } else if (chromeReq.action === "editor") {
      void reloadCfg(project.path)
        .then(() => setEditorOpen(true))
        .catch((reason) => onError(String(reason)));
    } else if (chromeReq.action === "history") {
      void reloadCfg(project.path).catch(() => {});
      setHistoryOpen(true);
    }
    onChromeConsumed?.();
  }, [chromeReq, onChromeConsumed, onError, project.path]);

  const anyOpen = settingsOpen || editorOpen || historyOpen;
  if (anyOpen) seenOpenRef.current = true;

  useEffect(() => {
    if (!seenOpenRef.current || anyOpen) return;
    const timer = window.setTimeout(() => {
      seenOpenRef.current = false;
      onOverlayIdle?.();
    }, 200);
    return () => window.clearTimeout(timer);
  }, [anyOpen, onOverlayIdle]);

  const wsStepMap = useMemo(() => {
    const out: Record<string, string> = {};
    for (const s of cfg?.steps ?? []) {
      if (s.workspaceName) out[s.workspaceName] = s.name;
    }
    for (const w of workspaces) {
      if (!(w.name in out)) out[w.name] = w.name;
    }
    return out;
  }, [cfg?.steps, workspaces]);

  async function savePipeline(steps: ProjectStepDto[], settings?: string[]) {
    if (!cfg) return;
    setPipelineSaving(true);
    try {
      const next: ProjectConfigDto = {
        ...cfg,
        steps,
        ...(settings ? { settings } : {}),
      };
      await invoke("write_project_config", { path: project.path, config: next });
      try {
        await reloadCfg(project.path);
      } catch {
        setCfg(next);
      }
      setEditorOpen(false);
      await onRefresh();
    } catch (reason) {
      onError(String(reason));
    } finally {
      setPipelineSaving(false);
    }
  }

  return (
    <>
      {settingsOpen && (
        <ProjectSettingsDrawer
          open
          onClose={() => setSettingsOpen(false)}
          projectPath={project.path}
          projectName={project.name}
          workMode={project.workMode}
          onProjectChanged={() => void onRefresh()}
          onError={onError}
        />
      )}
      {editorOpen && cfg && (
        <PipelineEditor
          projectName={project.name}
          projectPath={project.path}
          config={cfg}
          warnings={cfgWarnings}
          saving={pipelineSaving}
          taskBindings={project.taskBindings ?? null}
          onSave={(steps, settings) => void savePipeline(steps, settings)}
          onClose={() => setEditorOpen(false)}
          onConfigReload={(read) => {
            setCfg(read.config);
            setCfgWarnings(read.warnings);
          }}
        />
      )}
      {historyOpen && (
        <HistoryOverlay
          projectName={project.name}
          repoPath={project.path}
          wsSteps={wsStepMap}
          onClose={() => setHistoryOpen(false)}
        />
      )}
    </>
  );
}
