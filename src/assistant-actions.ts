/**
 * 项目助手回答里按钮的执行（2026-11-04 改成全局：项目助手能从工作台、项目页、红色报错提示里打开，按钮不再依赖工作台的状态）。
 * 一律跳到已有入口，人点了才发生：看某一步 → 工作台那一行的任务面板（不在工作台列着的退回项目页）；去评审 → 评审页；
 * 留话 → 先确认再留给那一步开着的 AI；商量 → 问 AI 开对话；报告 → 预填反馈表。
 */
import { invoke } from "@tauri-apps/api/core";
import { registerDesktopAssistantRouter, useAppStore } from "./store";
import { toast } from "./toast";
import { confirmDialog } from "./components/ConfirmDialog";
import { beginAskAi } from "./components/AskAiModal";
import { FEEDBACK_PREFILL_EVENT, type FeedbackPrefill } from "./feedback";
import { DISCUSS_BINDING_SLOT, slotPrefs } from "./project-agents";
import { liveRunsIn, stepWorkspace } from "./assistant-dispatch";
import {
  buildFactualProgressSnapshot,
  evaluateConvergedActionGate,
  executeClaimedOriginalContinuation,
  isYesterdayProgressQuery,
  resolveOriginalAssigneeContinuation,
} from "./assistant-main-bridge";
import {
  assistantActionId,
  extractReferencedPaths,
  type AssistantAction,
  type AssistantActionKind,
} from "./project-assistant";
import type { AssistantTurn } from "./project-assistant-run";
import type { ProjectDto } from "./types";
import {
  LAST_ASSISTANT_PROJECT_KEY,
  resolveAssistantTarget,
  type AssistantTargetResolution,
} from "./assistant-dock";
import { LAST_PROJECT_KEY } from "./start-page";
import { IS_WINDOWS } from "./hotkeys";
import { requestMainChatPrefill } from "./main-chat-prefill";
import { navigateToProjectDestination } from "./project-route";

const ASSISTANT_ACTION_HANDLER_REGISTRY = {
  step: true,
  review: true,
  project: true,
  agents: true,
  profiles: true,
  settings: true,
  mail: true,
  split: true,
  discuss: true,
  consult: true,
  report: true,
} as const satisfies Record<AssistantActionKind, true>;

export async function runAssistantAction(
  action: AssistantAction,
  /** 哪一轮问答里的按钮；桌宠「去看看」没有问答，传 null（只有「报告给开发者」要附问答） */
  turn: AssistantTurn | null,
  ctx: { path: string; project: ProjectDto | null },
): Promise<void> {
  if (
    !assistantActionId(action.kind, action.step, action.text) ||
    !ASSISTANT_ACTION_HANDLER_REGISTRY[action.kind]
  ) {
    return;
  }
  const gate = evaluateConvergedActionGate(action.kind, "desktop");
  if (!gate.allowed) {
    toast(gate.nextStep, "info");
    return;
  }
  const st = useAppStore.getState();
  const { path, project } = ctx;
  // 常驻侧栏不挡页面：跳过去时留着它，边看边对照；浮层抽屉照旧先收起（2026-11-05）
  const leave = () => {
    if (!useAppStore.getState().assistantDocked) st.closeAssistant();
  };
  const toProject = () => {
    leave();
    st.setSelectProjectReq(path);
    st.setPage("workspaces");
  };
  switch (action.kind) {
    case "step":
      leave();
      await navigateToProjectDestination({
        projectRoot: path,
        focus: "step",
        stepIndex: Math.max(0, (action.step ?? 1) - 1),
      });
      return;
    case "mail": {
      try {
        const { step, ws } = await stepWorkspace(path, action.step ?? 0);
        const candidates = liveRunsIn(ws.worktreePath).map((r, idx) => ({
          assigneeId: r.runId,
          displayName: r.title || step.name,
          kind: "step" as const,
          stepIndex: Math.max(0, (action.step ?? 1) - 1),
          worktreePath: ws.worktreePath,
          runId: r.runId,
          running: true,
          permissionTier: "write_tree",
          lastActiveAt: `live-${idx}`,
        }));
        if (candidates.length === 0) {
          toast(`第 ${action.step} 步现在没有开着的 AI，留话送不到；在这一步点「继续」接回来再说`, "info");
          return;
        }
        const plan = resolveOriginalAssigneeContinuation({
          projectRoot: path,
          channel: "desktop",
          candidates,
          isWindows: IS_WINDOWS,
        });
        if (!plan.ok) {
          toast(`${plan.reason}。${plan.nextStep}`, "info");
          return;
        }
        const run = plan.reusedRunId;
        if (!run) {
          toast(`第 ${action.step} 步现在没有开着的 AI，留话送不到；在这一步点「继续」接回来再说`, "info");
          return;
        }
        const ok = await confirmDialog(`把这句话留给第 ${action.step} 步的 AI？\n\n${action.text}\n\n注意：它空闲、你没在它输入框里打字时才送进对话。`, {
          confirmText: "留话",
        });
        if (!ok) return;
        if (turn?.at) {
          const claimed = await executeClaimedOriginalContinuation({
            projectRoot: path,
            turnAt: turn.at,
            source: "desktop",
            instruction: action.text,
            plan,
            order: {
              target: "step",
              step: action.step,
              title: `给第 ${action.step} 步留话`,
              task: action.text,
              done: "",
            },
            sendMailToExistingRun: async (rid, txt) => ({
              mailId: await invoke<string>("mail_send", { toRun: rid, text: txt }),
            }),
            resumeClosedAssignee: async () => ({ worktreePath: ws.worktreePath }),
          });
          if (!claimed.ok) {
            toast(claimed.claimResult?.message || claimed.nextStep || "留话状态待核对", "info");
            return;
          }
          toast(`已留话给第 ${action.step} 步的 AI`, "success");
          return;
        }
        await invoke<string>("mail_send", { toRun: run, text: action.text });
        toast(`已留话给第 ${action.step} 步的 AI`, "success");
      } catch (reason) {
        toast(String(reason), "error");
      }
      return;
    }
    case "review": {
      try {
        const { ws } = await stepWorkspace(path, action.step ?? 0);
        leave();
        st.setWorkspaceReviewRequest({ worktreePath: ws.worktreePath, runId: null, requestId: crypto.randomUUID() });
        st.setPage("terminal");
      } catch (reason) {
        toast(String(reason), "info");
      }
      return;
    }
    case "split":
      // 拆成几个目标做：带去对应项目任务页，并把拆法需求先复制到剪贴板方便直接粘贴
      void navigator.clipboard?.writeText(action.text).catch(() => {});
      st.setProjectSurfaceReq("tasks");
      toProject();
      toast("已切到项目任务页，拆法需求已复制到剪贴板", "info");
      return;
    case "project":
      leave();
      if (action.text.startsWith("goal:")) {
        const taskId = action.text.slice(5).trim();
        await navigateToProjectDestination({
          projectRoot: path,
          focus: "goal",
          taskId: taskId || null,
        });
        return;
      }
      if (action.text === "schedule") {
        await navigateToProjectDestination({ projectRoot: path, focus: "schedules" });
        return;
      }
      await navigateToProjectDestination({ projectRoot: path, focus: "overview" });
      return;
    case "agents":
      leave();
      await navigateToProjectDestination({ projectRoot: path, focus: "agents" });
      return;
    case "profiles":
      leave();
      st.setPage("profiles");
      return;
    case "settings":
      leave();
      st.setPage("settings");
      return;
    case "discuss": {
      const refs = turn ? extractReferencedPaths(`${turn.question}\n${turn.answer}`, 6) : [];
      const existing = refs.length
        ? await invoke<string[]>("assistant_missing_paths", { projectRoot: path, paths: refs })
            .then((missing) => refs.filter((r) => !missing.includes(r)))
            .catch(() => refs)
        : [];
      const extraRefs = existing.filter((r) => !action.text.includes(r));
      const prompt = extraRefs.length
        ? `${action.text}\n\n相关文件：\n${extraRefs.map((r) => `- ${r}`).join("\n")}`
        : action.text;
      leave();
      beginAskAi({
        path: "",
        name: project?.name ?? path.split(/[\\/]/).filter(Boolean).pop() ?? path,
        cwd: path,
        root: path,
        reuseKey: `assistant-discuss:${path}:${Date.now()}`,
        prompt,
        workMode:
          project?.workMode === "coding" || project?.workMode === "office" || project?.workMode === "research"
            ? project.workMode
            : undefined,
        ...slotPrefs(st.profiles, project, DISCUSS_BINDING_SLOT),
      });
      return;
    }
    case "consult": {
      // 研讨（2026-11-11）：原地打开发起弹层，问题与本轮提到的项目文件材料一起预填；请谁由人在弹层里定
      const refs = turn ? extractReferencedPaths(`${turn.question}\n${turn.answer}`, 6) : [];
      const existing = refs.length
        ? await invoke<string[]>("assistant_missing_paths", { projectRoot: path, paths: refs })
            .then((missing) => refs.filter((r) => !missing.includes(r)))
            .catch(() => [] as string[])
        : [];
      leave();
      st.openConsult({
        projectRoot: path,
        question: action.text,
        ...(existing.length ? { materials: existing.map((p) => ({ path: p, range: "" })) } : {}),
      });
      return;
    }
    case "report": {
      const prefill: FeedbackPrefill = {
        title: action.text,
        detail: `项目助手判断这是 Mesa 的问题。\n你当时在做什么：`,
        snapshot: turn ? `问：${turn.question}\n\n项目助手：${turn.answer}` : "",
        attachLabel: "附上这次问答（项目助手的判断，已去掉密钥）",
        attachHint: "里面可能有你的项目名、文件名和出错原文，不想发就取消勾选。",
      };
      window.dispatchEvent(new CustomEvent(FEEDBACK_PREFILL_EVENT, { detail: prefill }));
      return;
    }
  }
}

function readStorageKey(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

/** 按当前所在页面、对话目录与团项目清单，解析此刻「问项目助手」该落向哪个团项目 */
export function resolveCurrentAssistantTarget(): AssistantTargetResolution {
  const st = useAppStore.getState();
  const activeTabCwd =
    st.page === "terminal" && st.terminalActiveTabId
      ? (st.terminalRunInputs.find((r) => r.tabId === st.terminalActiveTabId)?.cwd ?? null)
      : null;
  return resolveAssistantTarget({
    page: st.page,
    viewingPath: st.contextLabel?.projectPath ?? null,
    activeTabCwd,
    lastAssistantPath: readStorageKey(LAST_ASSISTANT_PROJECT_KEY),
    lastProjectPath: readStorageKey(LAST_PROJECT_KEY),
    projectPaths: st.projectPaths,
    projectKinds: st.projectKinds,
    isWindows: IS_WINDOWS,
  });
}

/** 没有可用团项目时的统一温和提示（留在原地，不跳去无关页面） */
export function toastNoAssistantProject(reason: "no-project" | "no-team"): void {
  toast(
    reason === "no-team"
      ? "还没有请专家团的项目：打开项目后点「请专家团进来」，就能用项目助手"
      : "还没有项目：先添加一个项目，项目助手才有东西可看",
    "info",
  );
}

/** 桌面端项目助手日常入口收归主对话（T19d）：预填诊断/提问上下文进入主对话，并提供一键查阅历史助手记录与只读诊断。 */
export function askInMainChat(
  path: string,
  question?: string,
  focus?: { title: string; detail: string; runId?: string | null } | null,
): void {
  const parts: string[] = [];
  if (question?.trim()) parts.push(question.trim());
  if (focus?.title || focus?.detail) {
    const header = focus.title?.trim() ? `【${focus.title.trim()}】` : "";
    const detail = focus.detail?.trim() ?? "";
    parts.push([header, detail].filter(Boolean).join("\n"));
  }
  const combined = parts.join("\n\n").trim();
  if (combined) {
    requestMainChatPrefill(path, combined, IS_WINDOWS);
  }
  const progressSnap =
    question && isYesterdayProgressQuery(question)
      ? buildFactualProgressSnapshot({
          projectRoot: path,
          events: focus?.title
            ? [
                {
                  id: focus.runId || "recent-focus",
                  kind: "step_work",
                  title: focus.title,
                  summary: focus.detail || "",
                  at: new Date().toISOString(),
                },
              ]
            : [],
        })
      : null;
  void navigateToProjectDestination({ projectRoot: path, focus: "main" }).then((plan) => {
    if (plan.kind === "open_main_chat") {
      toast(
        combined ? "已带入项目主对话输入框（核对后可发送）" : "已进入项目主对话（可直接询问项目进度与决定）",
        "info",
        {
          key: `assistant-main-chat:${path}`,
          actions: [
            ...(progressSnap
              ? [
                  {
                    label: progressSnap.returnTarget.buttonLabel,
                    onClick: () => {
                      void navigateToProjectDestination({
                        projectRoot: progressSnap.returnTarget.projectRoot,
                        focus: progressSnap.returnTarget.focus,
                        ...(progressSnap.returnTarget.stepIndex != null
                          ? { stepIndex: progressSnap.returnTarget.stepIndex }
                          : {}),
                        ...(progressSnap.returnTarget.taskId
                          ? { taskId: progressSnap.returnTarget.taskId }
                          : {}),
                      });
                    },
                  },
                ]
              : []),
            {
              label: "历史助手记录",
              onClick: () => useAppStore.getState().openAssistantHistory(path),
            },
          ],
        },
      );
    }
  });
}

registerDesktopAssistantRouter(askInMainChat);

/** 快捷键 / 命令面板：已开只读历史抽屉时关闭，否则直达当前项目主对话 */
export function toggleProjectAssistant(): void {
  const st = useAppStore.getState();
  if (st.assistantReq) {
    st.closeAssistant();
    return;
  }
  const target = resolveCurrentAssistantTarget();
  const chosen = target.path ?? target.teamProjects[0] ?? st.projectPaths[0] ?? null;
  if (chosen) {
    askInMainChat(chosen);
    return;
  }
  toastNoAssistantProject(target.reason === "no-team" ? "no-team" : "no-project");
}
