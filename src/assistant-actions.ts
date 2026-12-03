/**
 * 项目助手回答里按钮的执行（2026-11-04 改成全局：项目助手能从工作台、项目页、红色报错提示里打开，按钮不再依赖工作台的状态）。
 * 一律跳到已有入口，人点了才发生：看某一步 → 工作台那一行的任务面板（不在工作台列着的退回项目页）；去评审 → 评审页；
 * 留话 → 先确认再留给那一步开着的 AI；商量 → 问 AI 开对话；报告 → 预填反馈表。
 */
import { invoke } from "@tauri-apps/api/core";
import { useAppStore } from "./store";
import { toast } from "./toast";
import { confirmDialog } from "./components/ConfirmDialog";
import { beginAskAi } from "./components/AskAiModal";
import { FEEDBACK_PREFILL_EVENT, type FeedbackPrefill } from "./feedback";
import { DISCUSS_BINDING_SLOT, slotPrefs } from "./project-agents";
import { liveRunIn, stepWorkspace } from "./assistant-dispatch";
import { extractReferencedPaths, type AssistantAction } from "./project-assistant";
import type { AssistantTurn } from "./project-assistant-run";
import type { ProjectDto } from "./types";
import { assistantShortcutTarget } from "./assistant-dock";

export async function runAssistantAction(
  action: AssistantAction,
  /** 哪一轮问答里的按钮；桌宠「去看看」没有问答，传 null（只有「报告给开发者」要附问答） */
  turn: AssistantTurn | null,
  ctx: { path: string; project: ProjectDto | null },
): Promise<void> {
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
      st.setWorkbenchTaskReq({ path, stepIndex: (action.step ?? 1) - 1, nonce: Date.now() });
      st.setPage("workbench");
      return;
    case "mail": {
      try {
        const { ws } = await stepWorkspace(path, action.step ?? 0);
        const run = liveRunIn(ws.worktreePath);
        if (!run) {
          toast(`第 ${action.step} 步现在没有开着的 AI，留话送不到；在这一步点「继续」接回来再说`, "info");
          return;
        }
        const ok = await confirmDialog(`把这句话留给第 ${action.step} 步的 AI？\n\n${action.text}\n\n注意：它空闲、你没在它输入框里打字时才送进对话。`, {
          confirmText: "留话",
        });
        if (!ok) return;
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
      // 拆成几路做在工作台项目分组下：直接带需求跳工作台并展开拆分输入框（同时复制一份到剪贴板兜底）
      void navigator.clipboard?.writeText(action.text).catch(() => {});
      leave();
      st.setSplitDraftReq({ projectRoot: path, text: action.text, token: Date.now() });
      st.setPage("workbench");
      toast("已带需求切到工作台，点「出方案」即可起草拆法", "info");
      return;
    case "project":
      if (action.text.startsWith("goal:")) {
        const taskId = action.text.slice(5).trim();
        if (taskId) {
          st.setTaskReviewReq({ projectRoot: path, taskId });
        }
      } else if (action.text === "schedule") {
        st.setProjectFocusReq({ projectRoot: path, focus: "schedule", token: Date.now() });
      }
      toProject();
      return;
    case "agents":
      st.setProjectSurfaceReq("agents");
      toProject();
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

/** 快捷键 / 命令面板：正在项目页看的项目中间嵌着项目助手（项目群、目标页）时切到那个页签、把对话放到前面；其余照旧开合项目助手抽屉 */
export function toggleProjectAssistant(): void {
  const st = useAppStore.getState();
  const embeddedTab = st.contextLabel?.embeddedAssistantTab ?? (st.contextLabel?.hasPipelineGroup ? "group" : null);
  if (st.page === "workspaces" && embeddedTab && st.contextLabel?.projectPath) {
    if (st.assistantReq) st.closeAssistant();
    st.setProjectSurfaceReq(embeddedTab);
    st.setEmbeddedAskReq({ path: st.contextLabel.projectPath, nonce: Date.now() });
    return;
  }
  if (st.assistantReq) {
    st.closeAssistant();
    return;
  }
  const path = assistantShortcutTarget(st.contextLabel?.projectPath ?? null, st.projectPaths);
  if (path) {
    st.openAssistant(path);
    return;
  }
  st.setPage("workbench");
  toast(st.projectPaths.length ? "先挑问哪个项目：点工作台标题行的「项目助手」" : "还没有项目：先添加一个项目，项目助手才有东西可看", "info");
}
