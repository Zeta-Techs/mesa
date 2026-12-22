import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { IS_WINDOWS } from "../hotkeys";
import type { MainChatActionCardDto } from "../main-chat-actions";
import { findOriginalConversation } from "../main-chat-subsessions";
import { useAppStore } from "../store";
import type { ProjectConfigReadDto, WorkspaceDto } from "../types";
import { probeStepKickoffState } from "../use-step-kickoff";
import { MainChatRevisitChoiceActions } from "./MainChatSubsessionStrip";

/**
 * 回访 / 返工卡的二选一按钮：与 S07 用同一份探测判断这一步有没有对话在写，
 * 按钮给不给「新开」与点进去能选的一致。读不出来时照常给，点了再由 openS07Choice 说明原因。
 */
export default function MainChatRevisitActions({
  card,
  projectRoot,
  busy,
  onChoose,
}: {
  card: MainChatActionCardDto;
  projectRoot: string;
  busy: boolean;
  onChoose: (mode: "continue" | "fresh") => void;
}) {
  const tabs = useAppStore((s) => s.terminalRunInputs);
  const projectsVersion = useAppStore((s) => s.projectsVersion);
  const tabsKey = tabs.map((t) => `${t.tabId}:${t.running}`).join("|");
  const [state, setState] = useState({ hasConversation: false, writing: false });

  useEffect(() => {
    let alive = true;
    void (async () => {
      const [read, rows] = await Promise.all([
        invoke<ProjectConfigReadDto | null>("read_project_config", { path: projectRoot }),
        invoke<WorkspaceDto[] | null>("list_workspaces"),
      ]);
      const workspaces = Array.isArray(rows) ? rows : [];
      const hit = findOriginalConversation({
        projectRoot,
        card,
        steps: read?.config?.steps ?? [],
        workspaces,
        tabs: useAppStore.getState().terminalRunInputs,
        isWindows: IS_WINDOWS,
      });
      const probe = hit.step
        ? (await probeStepKickoffState(projectRoot, hit.step, workspaces)).probe
        : null;
      if (alive) {
        setState({
          hasConversation: Boolean(hit.tab || probe?.liveSession),
          writing: Boolean(probe?.liveSession),
        });
      }
    })().catch(() => {
      if (alive) setState({ hasConversation: false, writing: false });
    });
    return () => {
      alive = false;
    };
  }, [card.cardId, projectRoot, projectsVersion, tabsKey]);

  return (
    <MainChatRevisitChoiceActions
      card={card}
      hasActiveConversation={state.hasConversation}
      writing={state.writing}
      busy={busy}
      onChooseContinue={() => onChoose("continue")}
      onChooseFresh={() => onChoose("fresh")}
    />
  );
}
