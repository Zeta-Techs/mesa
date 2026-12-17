import { useEffect } from "react";
import { invoke } from "@tauri-apps/api/core";
import {
  buildIndependentReviewSeed,
  publishIndependentReviewSeed,
  summarizeReviewCandidatePool,
} from "../independent-review-seed";
import { navigateToProjectDestination } from "../project-route";
import { scratchDir } from "../quick-chat-launch";
import { useAppStore } from "../store";

/**
 * 研讨发起请求转接宿主（T19d / R5，验收 A42）：
 * - 旧独立研讨发起弹层（ConsultStartDialog）已退场，历史记录通过「协作 → 历史研讨记录」保留只读可查；
 * - 所有遗留或快捷 `store.openConsult` 请求统一在此规范化为预填种子，带入目标项目主对话并拉起 T16「独立会审」。
 */
export default function ConsultHost() {
  const req = useAppStore((s) => s.consultReq);
  const clearReq = useAppStore((s) => s.clearConsultReq);

  useEffect(() => {
    if (!req) return;
    const captured = req;
    clearReq();
    void (async () => {
      const [projects, scratchRoot] = await Promise.all([
        invoke<{ path: string; name: string }[]>("list_projects").catch(() => []),
        scratchDir().catch(() => null),
      ]);
      const st = useAppStore.getState();
      void summarizeReviewCandidatePool({
        profiles: st.profiles.map((p) => ({
          id: p.id,
          agent: p.agent,
          name: p.name,
          models: p.models,
          lastUsedAt: p.lastUsedAt,
        })),
        stepName: captured.step ?? null,
      });
      const seed = buildIndependentReviewSeed({
        projectRoot: captured.projectRoot,
        projects,
        scratchRoot,
        question: captured.question ?? null,
        materials: captured.materials ?? [],
        readRoot: captured.readRoot ?? null,
        step: captured.step ?? null,
      });
      publishIndependentReviewSeed(seed);
      if (seed.projectRoot) {
        await navigateToProjectDestination({
          projectRoot: seed.projectRoot,
          focus: "main",
        });
      } else {
        st.setPage("terminal");
      }
    })();
  }, [req, clearReq]);

  return null;
}
