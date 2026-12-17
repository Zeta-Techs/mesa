import { useState, type FormEvent } from "react";
import { invoke } from "@tauri-apps/api/core";
import type { Profile } from "../types";
import type { EditableReviewProposalState } from "../main-chat-review-proposal";
import { joinRepoPath } from "../path-utils";
import { buildReviewLaunchApprovalFromProposal } from "../review-launch-guard";
import { refreshProjectAutoCollab } from "./ProjectAutoCollabPanel";
import { compactFieldClass, InlineNotice, primaryActionClass } from "./PageFrame";

export default function AutoCollabAuthorizationForm({ projectRoot, proposal, profiles }: {
  projectRoot: string;
  proposal: EditableReviewProposalState;
  profiles: readonly Profile[];
}) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [savedRevision, setSavedRevision] = useState<number | null>(null);
  const materials = proposal.materials.filter((material) => material.selected);
  const connections = proposal.seats.map((seat) => {
    const profile = profiles.find((profile) => profile.id === seat.profileId && profile.agent === seat.agentId);
    return { seat, profile };
  });
  const allOfficial = connections.every(({ profile }) => profile?.accountType === "official");
  const canSave = materials.length > 0 && connections.length >= 2 &&
    connections.every(({ seat, profile }) => seat.model && profile) &&
    proposal.accessScope === "selected_excerpts" && proposal.crossRounds === 0;

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!canSave || pending) return;
    const values = new FormData(event.currentTarget);
    const expires = new Date(String(values.get("expires")));
    const budgetUsd = allOfficial ? 0 : Number(values.get("budget"));
    if (!Number.isFinite(expires.getTime()) || expires.getTime() <= Date.now() ||
      (!allOfficial && !(budgetUsd > 0))) {
      setError("请核对授权到期时间与按量预算。");
      return;
    }
    setPending(true);
    setError(null);
    try {
      const lockedMaterials = await Promise.all(materials.map(async (material) => {
        const preview = await invoke<{ revision: string | null }>("read_file_preview", {
          path: joinRepoPath(projectRoot, material.path),
          root: projectRoot,
          requireWithinRoot: true,
        });
        if (!preview.revision) throw new Error(`${material.path} 的文件版本无法核验`);
        return { path: material.path, range: material.range, approvedVersion: material.version, approvedSha256: preview.revision };
      }));
      const approval = buildReviewLaunchApprovalFromProposal(proposal, { projectRoot });
      await invoke("save_bounded_auto_authorization", {
        input: { ...approval, inputVersions: lockedMaterials },
        budgetUsd,
        expiresAt: expires.toISOString(),
      });
      setSavedRevision(proposal.revision);
      refreshProjectAutoCollab(projectRoot);
    } catch (reason) {
      setError(String(reason));
    } finally {
      setPending(false);
    }
  }

  return (
    <details className="mt-2 rounded-md border border-hairline bg-inset p-2 text-micro text-l2">
      <summary className="cursor-pointer font-medium" aria-label="展开受限自动授权表单">设置受限自动授权</summary>
      {!canSave ? <InlineNotice tone="warn" size="micro">选择真实连接和至少一份可校验材料，阅读范围限定为选段，交叉轮为零。</InlineNotice> : (
        <form onSubmit={(event) => void save(event)} className="mt-2 grid gap-2">
          <p>用途 · {proposal.question}</p>
          <p>共享材料 · {materials.map((material) => material.path).join("、")}</p>
          <p>参审连接 · {connections.map(({ seat, profile }) => `${seat.alias} · ${profile?.name} · ${seat.model}`).join("、")}</p>
          <p>授权调用 {connections.length} 次，仅派发独立首轮。</p>
          <div className="flex flex-wrap items-end gap-2">
            <label className="grid gap-1">授权到期时间
              <input aria-label="授权到期时间" name="expires" type="datetime-local" required className={compactFieldClass} />
            </label>
            {allOfficial ? <span className="text-l3">官方账号按量预算 $0</span> : <label className="grid gap-1">授权预算（美元）
              <input aria-label="授权预算（美元）" name="budget" type="number" min="0.000001" step="any" required className={compactFieldClass} />
            </label>}
          </div>
          {error && <InlineNotice size="micro">{error}</InlineNotice>}
          {savedRevision === proposal.revision && <InlineNotice tone="ok" size="micro">项目授权已保存。</InlineNotice>}
          <button type="submit" aria-label="保存项目协作授权" disabled={pending} className={`${primaryActionClass} justify-self-start`}>保存项目授权</button>
        </form>
      )}
    </details>
  );
}
