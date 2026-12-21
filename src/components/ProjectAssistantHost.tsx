import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { invoke } from "@tauri-apps/api/core";
import { DockSwitch } from "./ProjectFilePaneHost";

const ProjectAssistantPanel = lazy(() => import("./ProjectAssistantPanel"));
import { dockOccupant } from "../project-file-pane";
import { useAppStore } from "../store";
import { pathKey, samePath } from "../path-utils";
import { IS_WINDOWS } from "../hotkeys";
import { toast } from "../toast";
import { askInMainChat, runAssistantAction } from "../assistant-actions";
import { dispatchWorkOrder } from "../assistant-dispatch";
import {
  ASSISTANT_WIDTH_KEY,
  assistantWhere,
  canDockAssistant,
  clampAssistantWidth,
} from "../assistant-dock";
import { readProjectSurfaceTab } from "../project-surface";
import { ECHO_POLL_MS, pollAssistantEchoes, seeAssistantEchoes } from "../assistant-echo-watch";
import { invalidateAssistantSnapshot } from "../project-assistant-run";
import { pushMilestones, pushNewGrants, pushNewHelp, pushStuck, reconnectImIfNeeded, startImBridge } from "../im-bridge";
import { startDeskPetHost } from "../desk-pet-host";
import { startMobileWorkbenchBridge } from "../mobile-workbench-bridge";
import type { ProjectConfigReadDto, ProjectDto } from "../types";

/** 探测项目是否存在历史助手问答记录（.ccode/assistant-history），无旧记录的新项目不在 ⋯ 菜单展示只读历史入口。 */
export function useHasLegacyAssistantHistory(projectRoot: string | null): boolean {
  const [hasHistory, setHasHistory] = useState(false);
  useEffect(() => {
    if (!projectRoot) {
      setHasHistory(false);
      return;
    }
    let stale = false;
    void invoke<unknown[] | null>("assistant_log_read", { projectRoot })
      .then((rows) => {
        if (!stale) setHasHistory(Array.isArray(rows) && rows.length > 0);
      })
      .catch(() => {
        if (!stale) setHasHistory(false);
      });
    return () => {
      stale = true;
    };
  }, [projectRoot]);
  return hasHistory;
}

function savedWidth(): number {
  try {
    const raw = localStorage.getItem(ASSISTANT_WIDTH_KEY);
    return clampAssistantWidth(raw ? Number(raw) : -1);
  } catch {
    return clampAssistantWidth(-1);
  }
}

/**
 * 项目助手的唯一宿主（2026-11-04 改成全局，App 挂一份）：工作台项目头、项目页、步骤「出错了」、红色报错提示的「问问为什么」
 * 都经 store.openAssistant 叫它出来。这里补齐它要的项目信息（项目条目、步骤数），按钮与派活交给 assistant-actions / assistant-dispatch。
 * 2026-11-05 用户拍板「右侧常驻侧栏」：窗口够宽时放进 App 主区右边的 #ccode-assistant-dock（页面让出宽度、照常能点，
 * 切页签 / 换页都留着，在项目页换到别的项目就跟着切），不够宽仍是浮层抽屉；宽度可拖、记在本机。
 */
export default function ProjectAssistantHost() {
  const req = useAppStore((s) => s.assistantReq);
  const closeAssistant = useAppStore((s) => s.closeAssistant);
  const openAssistantHistory = useAppStore((s) => s.openAssistantHistory);
  const page = useAppStore((s) => s.page);
  const contextLabel = useAppStore((s) => s.contextLabel);
  const [project, setProject] = useState<ProjectDto | null>(null);
  const [steps, setSteps] = useState<{ name: string }[]>([]);
  const stepCount = steps.length;
  const path = req?.path ?? null;

  // 派活回音（2026-11-05）：应用开着就每分钟看一次派出去的活，做完 / 失败 / 停了在问答里补一条、进收件箱
  // 飞书通道（2026-11-06，2026-11-15 补步骤/目标通知与唤醒重连）：收手机消息与卡片按钮；新出现的人工请求与阶段进展推到手机。没配飞书时都是空转
  useEffect(() => {
    void pollAssistantEchoes();
    void pushNewHelp();
    void pushNewGrants();
    void pushMilestones();
    const timer = window.setInterval(() => {
      void pollAssistantEchoes();
      void pushNewHelp();
      void pushNewGrants();
      void pushMilestones();
    }, ECHO_POLL_MS);
    // 卡住了（信任文件夹 / 等确认）与合盖睡眠唤醒检测共用 20 秒节拍，不新增长循环
    let lastTickAt = Date.now();
    const stuckTimer = window.setInterval(() => {
      const now = Date.now();
      if (now - lastTickAt > 50_000) void reconnectImIfNeeded();
      lastTickAt = now;
      void pushStuck();
      void pushMilestones();
    }, 20_000);
    const onOnline = () => void reconnectImIfNeeded();
    window.addEventListener("online", onOnline);
    let stop: (() => void) | null = null;
    let cancelled = false;
    void startImBridge().then((off) => {
      if (cancelled) off();
      else stop = off;
    });
    // 桌宠（2026-11-09）：给桌面上的小桌供清单、办它那边点的事；没开桌宠时只听不取
    let stopPet: (() => void) | null = null;
    void startDeskPetHost().then((off) => {
      if (cancelled) off();
      else stopPet = off;
    });
    // 手机工作台（2026-11-24）：收手机点「派出去」与刷新信号；没开时零开销
    let stopMobile: (() => void) | null = null;
    void startMobileWorkbenchBridge().then((off) => {
      if (cancelled) off();
      else stopMobile = off;
    });
    return () => {
      cancelled = true;
      window.clearInterval(timer);
      window.clearInterval(stuckTimer);
      window.removeEventListener("online", onOnline);
      stop?.();
      stopPet?.();
      stopMobile?.();
    };
  }, []);
  const echoTick = useAppStore((s) => s.assistantEchoTick);
  const helpTick = useAppStore((s) => s.helpRefreshTick);
  // 事件驱动快推：人工请求落盘或派活状态刚变时 1 秒内推到手机，不必干等 60 秒轮询
  useEffect(() => {
    if (echoTick === 0 && helpTick === 0) return;
    const t = window.setTimeout(() => {
      void pollAssistantEchoes();
      void pushNewHelp();
      void pushNewGrants();
      void pushMilestones();
    }, 1000);
    return () => window.clearTimeout(t);
  }, [echoTick, helpTick]);
  useEffect(() => {
    if (path) {
      seeAssistantEchoes(path);
      invalidateAssistantSnapshot(path);
    }
  }, [path, echoTick]);
  useEffect(() => {
    if (path && helpTick > 0) invalidateAssistantSnapshot(path);
  }, [path, helpTick]);

  useEffect(() => {
    if (!path) return;
    let stale = false;
    void invoke<ProjectDto[]>("list_projects")
      .then((list) => {
        if (!stale) setProject(list.find((p) => samePath(p.path, path, IS_WINDOWS)) ?? null);
      })
      .catch(() => {});
    void invoke<ProjectConfigReadDto>("read_project_config", { path })
      .then((read) => {
        if (!stale) setSteps(read.config.steps.map((s) => ({ name: s.name })));
      })
      .catch(() => {
        if (!stale) setSteps([]);
      });
    return () => {
      stale = true;
    };
  }, [path]);

  // 在项目页换到别的项目：开着的项目助手跟过去（只认「变了」，不拿上次看过的项目顶掉从工作台叫出来的那个）
  const lastViewed = useRef<string | null | undefined>(undefined);
  useEffect(() => {
    const viewing = contextLabel?.projectPath ?? null;
    const before = lastViewed.current;
    lastViewed.current = viewing;
    if (before === undefined || !viewing || !req || page !== "workspaces") return;
    if (before && samePath(before, viewing, IS_WINDOWS)) return;
    if (samePath(req.path, viewing, IS_WINDOWS)) return;
    // 换到对话文件夹：它没有项目助手（附录 B），收起来而不是跟过去
    if (useAppStore.getState().projectKinds[pathKey(viewing, IS_WINDOWS)] === "chat") {
      closeAssistant();
      return;
    }
    openAssistantHistory(viewing);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [contextLabel?.projectPath]);

  // 常驻还是浮层：量主区（连同侧栏现在占的宽），够宽才常驻
  const [width, setWidth] = useState(savedWidth);
  const widthRef = useRef(width);
  widthRef.current = width;
  const [dockEl, setDockEl] = useState<HTMLElement | null>(() =>
    typeof document !== "undefined" ? document.getElementById("ccode-assistant-dock") : null,
  );
  const [roomy, setRoomy] = useState(false);
  useEffect(() => {
    const dock = document.getElementById("ccode-assistant-dock");
    const main = document.querySelector<HTMLElement>(".ccode-app-main");
    setDockEl(dock);
    if (!dock || !main || typeof ResizeObserver === "undefined") return;
    const measure = () => setRoomy(canDockAssistant(main.clientWidth + dock.clientWidth, width));
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(main);
    ro.observe(dock);
    return () => ro.disconnect();
  }, [width]);
  const docked = !!req && roomy && !!dockEl;
  // 与项目页文件栏同一位置轮流（2026-11-11）：轮到文件时只藏起来，问到一半的不丢
  const filePaneOpen = useAppStore((s) => !!s.projectFilePane) && page === "workspaces";
  const dockFront = useAppStore((s) => s.dockFront);
  const setDockFront = useAppStore((s) => s.setDockFront);
  const behind = !!req && dockOccupant(dockFront, true, filePaneOpen) !== "assistant";
  const setAssistantDocked = useAppStore((s) => s.setAssistantDocked);
  useEffect(() => {
    setAssistantDocked(docked);
  }, [docked, setAssistantDocked]);

  const viewing = contextLabel
    ? { project: contextLabel.project, samePath: !!path && !!contextLabel.projectPath && samePath(contextLabel.projectPath, path, IS_WINDOWS), step: contextLabel.step }
    : null;
  const where = path
    ? assistantWhere({
        page,
        assistantProject: project?.name ?? path.split(/[\\/]/).filter(Boolean).pop() ?? "",
        viewing,
        tab: page === "workspaces" && viewing?.samePath ? readProjectSurfaceTab(path, undefined, project?.workMode) : null,
        workMode: project?.workMode,
      })
    : "";

  const [everOpened, setEverOpened] = useState(() => !!req);
  useEffect(() => {
    if (req) setEverOpened(true);
  }, [req]);

  if (!everOpened && !req) return null;

  const panel = (
    <Suspense fallback={null}>
      <ProjectAssistantPanel
        open={!!req && (docked || !behind)}
        onClose={closeAssistant}
        dockSwitch={filePaneOpen ? <DockSwitch front="assistant" onSwitch={setDockFront} /> : undefined}
        projectPath={path}
        projectName={project?.name ?? path?.split(/[\\/]/).filter(Boolean).pop() ?? ""}
        project={project}
        stepCount={stepCount}
        steps={steps}
        where={where}
        hideProjectName={docked && !!viewing?.samePath}
        docked={
          docked
            ? {
                width,
                onResize: (w) => setWidth(clampAssistantWidth(w)),
                onResizeEnd: () => {
                  try {
                    localStorage.setItem(ASSISTANT_WIDTH_KEY, String(widthRef.current));
                  } catch {
                    /* 存不下只是下次回默认宽 */
                  }
                },
              }
            : null
        }
        ask={
          req?.readOnlyHistory !== false
            ? null
            : req?.question
              ? { question: req.question, focus: req.focus ?? null, nonce: req.nonce }
              : null
        }
        readOnlyHistory={req?.readOnlyHistory !== false}
        onEnterMainChat={(q, focus) => {
          const target = path;
          closeAssistant();
          if (target) askInMainChat(target, q, focus);
        }}
        onAction={(action, turn) => {
          if (path) void runAssistantAction(action, turn, { path, project });
        }}
        onDispatch={async (order) => {
          if (!path) throw new Error("项目助手已经关了");
          const result = await dispatchWorkOrder({ order, projectPath: path, project });
          invalidateAssistantSnapshot(path);
          toast(result.note, "success");
          return result;
        }}
        onProjectChanged={(next) => setProject(next)}
      />
    </Suspense>
  );
  // 始终经同一 Portal 挂进 #ccode-assistant-dock（常驻 ↔ 浮层抽屉切换时绝不卸载 ProjectAssistantPanel，拖动窗口大小不会丢掉发送中/流式会话）
  return dockEl
    ? createPortal(<div className={docked && behind ? "hidden" : "contents"}>{panel}</div>, dockEl)
    : panel;
}
