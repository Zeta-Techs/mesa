import { useMemo, useRef } from "react";
import { userTextHistory, type MesaCommand } from "./composer-assist";
import { IS_WINDOWS } from "./hotkeys";
import { samePath } from "./path-utils";
import { isProjectMainKeyFor } from "./quick-chat";
import { useAppStore } from "./store";
import { requestTemplateStart, topicFromChat } from "./template-start-request";
import type { ChatMessageDto, ProjectDto } from "./types";
import { resolveProjectEntryRoute } from "./workspace-flow";

/** 科研项目主对话的 `/模板`：聊到哪都能打开模板设定，主题从聊过的话里带。别处返回 null。 */
export function useTemplateCommand({ cwd, tabId, reuseKey, projects, messages }: {
  cwd: string | null | undefined;
  tabId?: string | null;
  reuseKey?: string | null;
  projects: readonly ProjectDto[];
  messages: readonly ChatMessageDto[];
}): MesaCommand | null {
  const storeReuseKey = useAppStore((s) =>
    tabId ? (s.terminalRunInputs.find((r) => r.tabId === tabId)?.reuseKey ?? null) : null,
  );
  const key = reuseKey ?? storeReuseKey;
  const messagesRef = useRef(messages);
  messagesRef.current = messages;
  const project = cwd && key?.startsWith("project-main:")
    ? projects.find((p) => samePath(p.path, cwd, IS_WINDOWS))
    : undefined;
  const root = project && resolveProjectEntryRoute(project).workKind === "research" && isProjectMainKeyFor(key ?? "", project.path, IS_WINDOWS)
    ? project.path
    : null;
  return useMemo(() => {
    if (!root) return null;
    const open = (topic: string, topicTyped: boolean) =>
      requestTemplateStart(root, { templateId: null, topic, topicTyped }, IS_WINDOWS);
    return {
      cmd: "/模板",
      label: "研究模板",
      hint: "写综述、论文、数据处理、投稿返修：挑一套，填几项就开始",
      allowArgs: true,
      run: () => open(topicFromChat(userTextHistory(messagesRef.current)), false),
      runArgs: (topic) => open(topic, true),
    };
  }, [root]);
}
