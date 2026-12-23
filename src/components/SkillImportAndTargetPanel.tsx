import { useEffect, useState } from "react";
import { AlertTriangle, CheckCircle2, FileCode2, RefreshCw, ShieldAlert } from "lucide-react";
import {
  distributeOrRepairSkillTargets,
  inspectSkillTargets,
  summarizeImportPreviewSafety,
  summarizeTargetReceipts,
  type SkillImportCandidatePreviewDto,
  type SkillImportPreviewDto,
  type SkillTargetInspectionReportDto,
  type SkillTargetReceiptDto,
} from "../skill-install";
import { AGENTS } from "../types";
import Select from "./Select";

function agentLabelOf(agentId: string): string {
  return AGENTS.find((a) => a.id === agentId)?.label ?? agentId;
}

function defaultResolutionFor(cand: SkillImportCandidatePreviewDto): string {
  if (cand.conflictKind === "same_content") return "skip";
  if (cand.conflictKind === "library_conflict") return "skip";
  return "add";
}

export function SkillImportPreviewPanel({
  preview,
  busy,
  onConfirmImport,
  onCancelPreview,
}: {
  preview: SkillImportPreviewDto;
  busy: boolean;
  onConfirmImport: (resolutions: Record<string, string>) => void;
  onCancelPreview: () => void;
}) {
  const [choices, setChoices] = useState<Record<string, string>>(() =>
    Object.fromEntries(preview.candidates.map((c) => [c.name, defaultResolutionFor(c)])),
  );
  const [renames, setRenames] = useState<Record<string, string>>(() =>
    Object.fromEntries(preview.candidates.map((c) => [c.name, `${c.name}-copy`])),
  );

  useEffect(() => {
    setChoices(Object.fromEntries(preview.candidates.map((c) => [c.name, defaultResolutionFor(c)])));
    setRenames(Object.fromEntries(preview.candidates.map((c) => [c.name, `${c.name}-copy`])));
  }, [preview]);

  const safety = summarizeImportPreviewSafety(preview);

  function handleConfirm() {
    const resolutions: Record<string, string> = {};
    for (const c of preview.candidates) {
      const ch = choices[c.name] ?? defaultResolutionFor(c);
      if (ch === "skip") {
        resolutions[c.name] = "skip";
      } else if (ch === "overwrite") {
        resolutions[c.name] = "overwrite";
      } else if (ch === "rename") {
        const nextName = (renames[c.name] ?? "").trim() || `${c.name}-copy`;
        resolutions[c.name] = `rename:${nextName}`;
      }
    }
    onConfirmImport(resolutions);
  }

  return (
    <div data-skill-import-preview="1" className="mt-3 space-y-2.5 text-xs">
      <div className="rounded-lg border border-hairline bg-inset/70 p-2.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="font-medium text-l1">
            导入前只读预检 · 识别到 {safety.candidateCount} 项技能
          </span>
          <span className="rounded bg-canvas px-1.5 py-0.5 text-micro text-l3">
            已执行脚本：{preview.scriptsExecuted}（全程不自动运行脚本）
          </span>
        </div>
        <p className="mt-1 text-micro text-l3">
          来源：{preview.sourcePath}。导入仅将技能文件收入 Mesa 技能库，不会自动向全部 Agent 分发，也不会运行包内脚本或覆盖用户自建同名目录。
        </p>
      </div>

      {preview.candidates.length === 0 ? (
        <p className="rounded-lg border border-hairline p-3 text-l3">
          未在该位置找到包含 SKILL.md 的技能目录。
        </p>
      ) : (
        <div className="max-h-72 space-y-2 overflow-y-auto pr-1">
          {preview.candidates.map((cand) => {
            const choice = choices[cand.name] ?? defaultResolutionFor(cand);
            return (
              <div
                key={cand.name}
                data-import-candidate={cand.name}
                className="space-y-1.5 rounded-lg border border-hairline bg-raised p-2.5"
              >
                <div className="flex flex-wrap items-center justify-between gap-1.5">
                  <span className="font-mono text-xs font-semibold text-l1">{cand.name}</span>
                  {cand.conflictKind === "library_conflict" && (
                    <span className="rounded bg-warn/20 px-1.5 py-0.5 text-micro text-warn-text">
                      库内已有同名不同版本（默认跳过不覆盖）
                    </span>
                  )}
                  {cand.conflictKind === "same_content" && (
                    <span className="rounded bg-inset px-1.5 py-0.5 text-micro text-l3">
                      与库内版本内容一致
                    </span>
                  )}
                </div>

                <p className="text-micro text-l2">
                  {cand.description || cand.mdPreview.slice(0, 140) || "（无摘要描述）"}
                </p>

                {cand.scripts.length > 0 && (
                  <div className="rounded bg-inset/60 p-1.5 text-micro text-l2">
                    <p className="flex items-center gap-1 font-medium text-l1">
                      <FileCode2 size={12} aria-hidden="true" />
                      <span>附带脚本（{cand.scripts.length} 个 · 仅静态列出，不自动执行）：</span>
                    </p>
                    <ul className="mt-0.5 space-y-0.5 font-mono text-l3">
                      {cand.scripts.map((sc) => (
                        <li key={sc.relPath}>
                          {sc.relPath}（{sc.language}，{sc.sizeBytes} B）
                        </li>
                      ))}
                    </ul>
                  </div>
                )}

                {cand.dependencies.length > 0 && (
                  <div className="space-y-0.5 text-micro">
                    {cand.dependencies.map((dep) => (
                      <p
                        key={dep.kind}
                        className={dep.ready ? "text-l3" : "font-medium text-warn-text"}
                      >
                        {dep.ready ? "✓ " : "⚠ 缺少依赖 · "}
                        {dep.label}：{dep.detail}
                      </p>
                    ))}
                  </div>
                )}

                {cand.unmanagedAgentConflicts.length > 0 && (
                  <p className="flex items-start gap-1 rounded bg-warn/15 p-1.5 text-micro text-warn-text">
                    <ShieldAlert size={13} className="mt-0.5 shrink-0" aria-hidden="true" />
                    <span>
                      {cand.unmanagedAgentConflicts.map(agentLabelOf).join("、")} 的技能目录已存在用户同名自建目录；即使导入技能库，Mesa 也绝不会覆盖这些用户自建目录。
                    </span>
                  </p>
                )}

                {cand.conflictKind === "library_conflict" && (
                  <div className="flex flex-wrap items-center gap-2 border-t border-hairline pt-1.5 text-micro">
                    <span className="text-l3">同名处理：</span>
                    <Select
                      aria-label={`${cand.name} 同名冲突策略`}
                      value={choice}
                      onChange={(e) =>
                        setChoices((prev) => ({ ...prev, [cand.name]: e.target.value }))
                      }
                      className="rounded border border-field bg-canvas px-1.5 py-0.5 text-micro text-l1"
                    >
                      <option value="skip">保留库内现有内容（跳过）</option>
                      <option value="rename">另存为新名称</option>
                      <option value="overwrite">备份旧版后覆盖库内受管项</option>
                    </Select>
                    {choice === "rename" && (
                      <input
                        aria-label={`${cand.name} 另存名称`}
                        value={renames[cand.name] ?? ""}
                        onChange={(e) =>
                          setRenames((prev) => ({ ...prev, [cand.name]: e.target.value }))
                        }
                        className="rounded border border-field bg-canvas px-1.5 py-0.5 font-mono text-micro text-l1"
                      />
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      <div className="flex items-center justify-end gap-2 pt-1">
        <button
          type="button"
          onClick={onCancelPreview}
          disabled={busy}
          className="rounded-md border border-field bg-canvas px-2.5 py-1 text-xs text-l2 hover:bg-hover"
        >
          重选来源
        </button>
        {preview.candidates.length > 0 && (
          <button
            type="button"
            onClick={handleConfirm}
            disabled={busy}
            className="rounded-md bg-cta px-3 py-1 text-xs font-medium text-cta-text hover:brightness-105 disabled:opacity-50"
          >
            {busy ? "导入中…" : "确认导入技能库"}
          </button>
        )}
      </div>
    </div>
  );
}

export function SkillTargetDistributionCard({
  skillId,
  refreshToken,
  onAfterMutate,
}: {
  skillId: string;
  refreshToken: string;
  onAfterMutate: (headline: string) => void;
}) {
  const [report, setReport] = useState<SkillTargetInspectionReportDto | null>(null);
  const [selectedAgents, setSelectedAgents] = useState<string[]>([]);
  const [confirmOverwriteDrifted, setConfirmOverwriteDrifted] = useState(false);
  const [receipts, setReceipts] = useState<SkillTargetReceiptDto[]>([]);
  const [busyAgent, setBusyAgent] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);

  useEffect(() => {
    let stale = false;
    setLoadError(null);
    setReceipts([]);
    setConfirmOverwriteDrifted(false);
    void inspectSkillTargets(skillId)
      .then((dto) => {
        if (stale) return;
        setReport(dto);
        setSelectedAgents(dto.targets.filter((t) => t.needsRepair).map((t) => t.agent));
      })
      .catch((err) => {
        if (!stale) setLoadError(String(err));
      });
    return () => {
      stale = true;
    };
  }, [skillId, refreshToken]);

  async function runRepair(agentsToRepair: string[]) {
    if (agentsToRepair.length === 0) return;
    setBusyAgent(agentsToRepair.length === 1 ? agentsToRepair[0] : "__batch__");
    try {
      const nextReceipts = await distributeOrRepairSkillTargets({
        id: skillId,
        agents: agentsToRepair,
        action: "repair",
        forceRepairDrifted: confirmOverwriteDrifted,
      });
      setReceipts(nextReceipts);
      const nextReport = await inspectSkillTargets(skillId).catch(() => null);
      if (nextReport) setReport(nextReport);
      onAfterMutate(summarizeTargetReceipts(nextReceipts).headline);
    } catch (err) {
      setLoadError(String(err));
    } finally {
      setBusyAgent(null);
    }
  }

  if (loadError) {
    return (
      <div className="ccode-well rounded-xl border border-hairline p-3 text-xs text-err-text">
        读取目标分发详情失败：{loadError}
      </div>
    );
  }
  if (!report) return null;

  const notableTargets = report.targets.filter(
    (t) => t.distributionState !== "not_distributed" || t.enabledInStore,
  );
  const repairableTargets = report.targets.filter((t) => t.needsRepair);
  const hasDriftedCopy = repairableTargets.some((t) => t.distributionState === "copy_drifted");

  return (
    <div
      data-skill-target-inspector="1"
      className="ccode-well space-y-2.5 rounded-xl border border-hairline p-3.5 text-xs"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="font-semibold text-l2">来源、依赖与逐目标校验</span>
          <span className="rounded bg-inset px-1.5 py-0.5 text-micro text-l2">
            {report.originLabel}
          </span>
          {report.libraryDigest && (
            <span className="font-mono text-micro text-l4" title="技能库内容摘要">
              库校验 {report.libraryDigest.slice(0, 8)}
            </span>
          )}
        </div>
        {repairableTargets.length > 0 && (
          <button
            type="button"
            disabled={busyAgent !== null || selectedAgents.length === 0}
            onClick={() => void runRepair(selectedAgents)}
            className="inline-flex items-center gap-1 rounded-md border border-cta-bd bg-cta/15 px-2 py-0.5 text-micro font-medium text-l1 hover:bg-cta/25 disabled:opacity-50"
          >
            <RefreshCw size={11} aria-hidden="true" />
            <span>修复选中副本（{selectedAgents.length}）</span>
          </button>
        )}
      </div>

      {report.dependencies.length > 0 && (
        <div className="space-y-0.5 border-t border-hairline pt-2 text-micro">
          {report.dependencies.map((dep) => (
            <p key={dep.kind} className={dep.ready ? "text-l3" : "text-warn-text"}>
              {dep.ready ? "✓ " : "⚠ "}
              {dep.label}：{dep.detail}
            </p>
          ))}
        </div>
      )}

      {report.selectedProjects.length > 0 && (
        <div className="border-t border-hairline pt-2 text-micro text-l3">
          <span>
            项目选用（{report.selectedProjects.length} 个项目，项目选用不代表已向全部 Agent 安装）：
          </span>{" "}
          <span className="text-l2">
            {report.selectedProjects
              .map((p) =>
                p.stepNames.length > 0
                  ? `${p.projectName}（${p.stepNames.join("、")}）`
                  : `${p.projectName}（项目技能池）`,
              )
              .join("；")}
          </span>
        </div>
      )}

      {hasDriftedCopy && (
        <label className="flex items-center gap-1.5 rounded bg-warn/15 px-2 py-1 text-micro text-warn-text">
          <input
            type="checkbox"
            checked={confirmOverwriteDrifted}
            onChange={(e) => setConfirmOverwriteDrifted(e.target.checked)}
          />
          <span>确认用技能库版本覆盖所选的本地已改动副本（覆盖前自动备份，未选中的其他副本保持原校验值不变）</span>
        </label>
      )}

      {notableTargets.length > 0 && (
        <ul className="divide-y divide-hairline border-t border-hairline pt-1">
          {notableTargets.map((t) => {
            const checked = selectedAgents.includes(t.agent);
            return (
              <li
                key={t.agent}
                data-skill-target-agent={t.agent}
                className="flex flex-wrap items-center justify-between gap-2 py-1.5 text-micro"
              >
                <div className="flex min-w-0 items-center gap-1.5">
                  {t.needsRepair && (
                    <input
                      type="checkbox"
                      aria-label={`选择修复 ${agentLabelOf(t.agent)}`}
                      checked={checked}
                      onChange={(e) =>
                        setSelectedAgents((prev) =>
                          e.target.checked
                            ? [...prev, t.agent]
                            : prev.filter((a) => a !== t.agent),
                        )
                      }
                    />
                  )}
                  <span className="font-medium text-l1">{agentLabelOf(t.agent)}</span>
                  <span
                    className={`rounded px-1.5 py-0.5 ${
                      t.distributionState === "unmanaged_user_dir"
                        ? "bg-warn/20 text-warn-text"
                        : t.needsRepair
                          ? "bg-warn/15 text-warn-text"
                          : "bg-inset text-l3"
                    }`}
                  >
                    {t.stateLabel}
                  </span>
                  {t.manifestDigest && (
                    <span className="font-mono text-l4">{t.manifestDigest.slice(0, 8)}</span>
                  )}
                </div>

                {t.needsRepair && (
                  <button
                    type="button"
                    disabled={busyAgent !== null}
                    onClick={() => void runRepair([t.agent])}
                    className="rounded border border-field bg-canvas px-2 py-0.5 text-micro text-l1 hover:bg-hover disabled:opacity-50"
                  >
                    {busyAgent === t.agent ? "修复中…" : "仅修复此副本"}
                  </button>
                )}
              </li>
            );
          })}
        </ul>
      )}

      {receipts.length > 0 && (
        <div
          data-skill-target-receipts="1"
          className="space-y-1 rounded-lg border border-hairline bg-inset/60 p-2 text-micro"
        >
          <p className="font-medium text-l2">逐目标执行回执</p>
          {receipts.map((r) => (
            <p
              key={r.agent}
              className="flex items-start gap-1 text-l2"
            >
              {r.outcome === "repaired" || r.outcome === "distributed" || r.outcome === "revoked" ? (
                <CheckCircle2 size={12} className="mt-0.5 shrink-0 text-ok-text" aria-hidden="true" />
              ) : (
                <AlertTriangle size={12} className="mt-0.5 shrink-0 text-warn-text" aria-hidden="true" />
              )}
              <span>
                <strong className="font-medium">{agentLabelOf(r.agent)}：</strong>
                {r.message}
              </span>
            </p>
          ))}
        </div>
      )}
    </div>
  );
}
