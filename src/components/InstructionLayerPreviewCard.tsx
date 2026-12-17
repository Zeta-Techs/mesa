import { useEffect, useState } from "react";
import { AlertTriangle, CheckCircle2, GitCompare, Layers, Send } from "lucide-react";
import {
  INSTRUCTION_LAYER_ORDER,
  instructionLayerLabel,
  queueTaskInstructionSupplement,
  fetchTaskInstructionSnapshot,
  type ComposeLayeredInstructionsInput,
  type CrossProjectRoleComparisonReport,
  type EffectiveRuntimeScopeSummary,
  type FrozenInstructionConflictDto,
  type FrozenInstructionSnapshotDto,
  type FrozenLayerSegmentDto,
  type FrozenRuntimeScopeDto,
  type InstructionConflictItem,
  type InstructionFreeTextBlock,
  type InstructionLayerId,
  type InstructionReferenceMaterial,
  type LayeredInstructionPreviewReport,
  type PreferenceDiffRow,
  type ProjectLayerContextForCompare,
  type QueuedSupplementDto,
  type ResolvedPreferenceItem,
  type StructuredPreferenceKey,
  composeLayeredInstructions,
  compareRoleAcrossProjects,
} from "../instruction-layering";
import type { AgentInstructionStoreDto } from "../agent-instructions";

export interface RoleOptionForPreview {
  id: string;
  name: string;
  permission?: string | null;
  scopeDirs?: readonly string[];
  instructions: string;
}

function ScopeSummaryBadge({ scope }: { scope: EffectiveRuntimeScopeSummary | FrozenRuntimeScopeDto }) {
  const roots =
    scope.allowedWriteRoots.length > 0
      ? `可写目录：${scope.allowedWriteRoots.join("、")}`
      : "只读（零文件写入）";
  return (
    <div
      data-effective-runtime-scope="1"
      className="flex flex-wrap items-center gap-1.5 rounded-lg border border-hairline bg-inset/45 px-2.5 py-1.5 text-micro text-l2"
    >
      <span className="font-medium text-l1">真实执行层权限：</span>
      <span className="rounded bg-canvas px-1.5 py-px font-mono text-l2">{scope.permission}</span>
      <span>· {roots}</span>
      <span>· {scope.networkAllowed ? "允许受控联网" : "默认不额外开联网"}</span>
    </div>
  );
}

export default function InstructionLayerPreviewCard({
  layerInput,
  ignoredPreferenceKeys,
  onToggleIgnorePreference,
  activeRunId,
  compareConfig,
}: {
  layerInput: ComposeLayeredInstructionsInput;
  ignoredPreferenceKeys?: readonly StructuredPreferenceKey[];
  onToggleIgnorePreference?: (key: StructuredPreferenceKey) => void;
  activeRunId?: string | null;
  compareConfig?: {
    store: AgentInstructionStoreDto | null;
    agent: string;
    profileId: string | null;
    connectionName?: string | null;
    role: RoleOptionForPreview | null;
    projectA: ProjectLayerContextForCompare | null;
    projectB: ProjectLayerContextForCompare | null;
  } | null;
}) {
  const [frozenSnap, setFrozenSnap] = useState<FrozenInstructionSnapshotDto | null>(null);
  const [supplementText, setSupplementText] = useState("");
  const [supplementNotice, setSupplementNotice] = useState<string | null>(null);

  useEffect(() => {
    const rid = activeRunId?.trim() ?? "";
    if (!rid) {
      setFrozenSnap(null);
      return;
    }
    let stale = false;
    void fetchTaskInstructionSnapshot(rid)
      .then((res) => {
        if (!stale) setFrozenSnap(res);
      })
      .catch(() => {
        if (!stale) setFrozenSnap(null);
      });
    return () => {
      stale = true;
    };
  }, [activeRunId]);

  const report: LayeredInstructionPreviewReport = composeLayeredInstructions({
    ...layerInput,
    ignoredPreferenceKeys: ignoredPreferenceKeys ?? layerInput.ignoredPreferenceKeys,
  });

  const comparison: CrossProjectRoleComparisonReport | null =
    compareConfig?.role && compareConfig.projectA && compareConfig.projectB
      ? compareRoleAcrossProjects({
          store: compareConfig.store,
          agent: compareConfig.agent,
          profileId: compareConfig.profileId,
          connectionName: compareConfig.connectionName,
          role: compareConfig.role,
          projectA: compareConfig.projectA,
          projectB: compareConfig.projectB,
        })
      : null;

  const activeLayerSet = new Set<InstructionLayerId>(
    report.freeTextBlocks.map((b: InstructionFreeTextBlock) => b.layer),
  );

  async function handleQueueSupplement() {
    const rid = activeRunId?.trim() ?? "";
    const clean = supplementText.trim();
    if (!rid || !clean) return;
    try {
      const updated = await queueTaskInstructionSupplement(rid, clean);
      setFrozenSnap(updated);
      setSupplementText("");
      setSupplementNotice("已登记为下一轮补充说明（作为单条新用户消息，仅发送一次）。");
    } catch (err) {
      setSupplementNotice(String(err));
    }
  }

  const pendingSupp: QueuedSupplementDto | null = frozenSnap?.pendingSupplement ?? null;
  const frozenConflicts: FrozenInstructionConflictDto[] = frozenSnap?.conflicts ?? [];
  const frozenLayers: FrozenLayerSegmentDto[] = frozenSnap?.layers ?? [];

  return (
    <div data-instruction-layer-preview="1" className="space-y-2.5 text-micro leading-5">
      <div className="flex flex-wrap items-center justify-between gap-1.5">
        <span className="flex items-center gap-1 font-medium text-l2">
          <Layers size={12.5} className="text-cta" aria-hidden="true" />
          <span>七层指令叠加（个人 → Agent → 连接 → 项目 → 角色 → 任务 → 本轮）</span>
        </span>
        <div className="flex flex-wrap gap-1">
          {INSTRUCTION_LAYER_ORDER.map((lid) => (
            <span
              key={lid}
              data-layer-pill={lid}
              data-layer-active={activeLayerSet.has(lid) ? "1" : "0"}
              className={`rounded px-1.5 py-px ${
                activeLayerSet.has(lid)
                  ? "bg-cta/15 font-medium text-l1"
                  : "bg-inset/50 text-l4"
              }`}
            >
              {instructionLayerLabel(lid)}
            </span>
          ))}
        </div>
      </div>

      <ScopeSummaryBadge scope={report.effectiveRuntimeScope} />

      {/* 冲突与越权提示（V14B：绝不扩大运行时权限） */}
      {report.conflicts.length > 0 && (
        <div
          role="alert"
          data-layer-conflicts="1"
          className="space-y-1 rounded-lg border border-err-bd/60 bg-err-bg/30 p-2.5 text-err-text"
        >
          <p className="flex items-center gap-1 font-medium">
            <AlertTriangle size={12.5} className="shrink-0" aria-hidden="true" />
            <span>必需规则冲突与权限边界核查（{report.conflicts.length} 项）</span>
          </p>
          {report.conflicts.map((c: InstructionConflictItem, idx: number) => (
            <p key={`${c.kind}-${idx}`}>
              [{c.blocking ? "需处理" : "仅提示"}] {c.summary}
            </p>
          ))}
        </div>
      )}

      {/* 结构化偏好优先级与本轮忽略勾选 */}
      {report.preferences.length > 0 && (
        <div data-layer-preferences="1" className="space-y-1 rounded-lg border border-hairline bg-inset/35 p-2.5">
          <p className="font-medium text-l2">结构化偏好优先级（取最近明确设置）</p>
          <div className="space-y-1">
            {report.preferences.map((pref: ResolvedPreferenceItem) => (
              <div
                key={pref.key}
                data-pref-row={pref.key}
                className="flex flex-wrap items-center justify-between gap-2"
              >
                <span className="text-l2">
                  <strong className="text-l1">{pref.label}：</strong>
                  {pref.effectiveValue}
                  <span className="ml-1 text-l3">（来源：{pref.winningLayerLabel}）</span>
                  {pref.required && (
                    <span className="ml-1 rounded bg-warn-bg/40 px-1 py-px text-warn-text">
                      项目必需
                    </span>
                  )}
                </span>
                {onToggleIgnorePreference && pref.canIgnoreThisTurn && (
                  <label className="flex cursor-pointer items-center gap-1 text-l3">
                    <input
                      type="checkbox"
                      data-ignore-pref={pref.key}
                      checked={pref.ignoredThisTurn}
                      onChange={() => onToggleIgnorePreference(pref.key)}
                    />
                    <span>本轮忽略</span>
                  </label>
                )}
              </div>
            ))}
          </div>
        </div>
      )}

      {/* 自由文本按来源分段 */}
      {report.freeTextBlocks.length > 0 && (
        <div data-layer-freetext="1" className="space-y-1">
          <p className="font-medium text-l3">按来源分段的自由文本（{report.freeTextBlocks.length} 段）</p>
          <div className="max-h-40 space-y-1.5 overflow-y-auto rounded-lg border border-hairline bg-inset/40 p-2">
            {report.freeTextBlocks.map((blk: InstructionFreeTextBlock) => (
              <div key={`${blk.layer}-${blk.sourceDetail}`} data-freetext-layer={blk.layer}>
                <p className="font-medium text-l2">
                  {blk.layerLabel} · <span className="text-l3">{blk.sourceDetail}</span>
                </p>
                <p className="whitespace-pre-wrap text-l3">{blk.body}</p>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* 独立参考材料区 */}
      {report.referenceMaterials.length > 0 && (
        <div data-layer-references="1" className="rounded-lg border border-hairline bg-inset/30 p-2">
          <p className="font-medium text-l2">
            参考材料（{report.referenceMaterials.length} 项 · 与指令严格分离）
          </p>
          <ul className="mt-1 space-y-0.5 text-l3">
            {report.referenceMaterials.map((mat: InstructionReferenceMaterial, idx: number) => (
              <li key={`${mat.label}-${idx}`}>
                {mat.label}（{mat.detail}）— {mat.nonAuthoritativeNotice}
              </li>
            ))}
          </ul>
        </div>
      )}

      {/* 已运行任务冻结快照与单次「下一轮补充说明」（V14A） */}
      {frozenSnap && (
        <div
          data-frozen-run-snapshot="1"
          className="space-y-1.5 rounded-lg border border-hairline bg-canvas p-2.5"
        >
          <div className="flex flex-wrap items-center justify-between gap-1.5">
            <span className="flex items-center gap-1 font-medium text-l1">
              <CheckCircle2 size={12.5} className="text-ok-text" aria-hidden="true" />
              <span>
                当前任务已冻结启动快照（{frozenLayers.length} 层 · 摘要 {frozenSnap.digest.slice(0, 8)}）
              </span>
            </span>
            {frozenSnap.hasNewerStoreVersion && (
              <span
                data-frozen-drift-badge="1"
                className="rounded bg-warn-bg/45 px-1.5 py-px text-warn-text"
              >
                新编辑版本用于新开任务，本任务保持原快照
              </span>
            )}
          </div>
          {frozenConflicts.length > 0 && (
            <p className="text-warn-text">
              启动时记录的边界提醒：{frozenConflicts.map((c) => c.summary).join("；")}
            </p>
          )}
          {pendingSupp ? (
            <p data-pending-supplement="1" className="text-l2">
              待发下一轮补充（只送一次 · 新用户消息）：「{pendingSupp.body}」（状态：{pendingSupp.deliveryState}）
            </p>
          ) : (
            <div className="flex items-center gap-1.5">
              <input
                type="text"
                data-supplement-input="1"
                value={supplementText}
                onChange={(e) => setSupplementText(e.target.value)}
                placeholder="给运行中任务登记下一轮补充说明（作为新消息只送一次）…"
                className="h-7 min-w-0 flex-1 rounded-md border border-field bg-canvas px-2 text-xs text-l1"
              />
              <button
                type="button"
                data-queue-supplement-btn="1"
                onClick={() => void handleQueueSupplement()}
                className="inline-flex h-7 shrink-0 items-center gap-1 rounded-md border border-field bg-raised px-2 text-xs text-l1 hover:bg-hover"
              >
                <Send size={11.5} aria-hidden="true" />
                <span>下一轮补充说明</span>
              </button>
            </div>
          )}
          {supplementNotice && <p className="text-l3">{supplementNotice}</p>}
        </div>
      )}

      {/* 同一角色在两个项目下的并排差异预览（V14A） */}
      {comparison && (
        <div
          data-cross-project-role-diff="1"
          className="space-y-1.5 rounded-lg border border-hairline bg-inset/40 p-2.5"
        >
          <p className="flex items-center gap-1 font-medium text-l1">
            <GitCompare size={12.5} className="text-cta" aria-hidden="true" />
            <span>
              角色「{comparison.roleName}」在「{comparison.projectAName}」与「{comparison.projectBName}」的预览差异
            </span>
          </p>
          {comparison.preferenceDiffs.length === 0 &&
          comparison.combinedTextDiff.every((d) => d.kind === "same") ? (
            <p className="text-l3">两个项目下的有效指令与偏好完全一致。</p>
          ) : (
            <>
              {comparison.preferenceDiffs.map((row: PreferenceDiffRow) => (
                <div key={row.key} data-role-pref-diff={row.key} className="text-l2">
                  <strong>{row.label}：</strong>
                  「{comparison.projectAName}」={row.valueA}（{row.sourceA}） ↔ 「
                  {comparison.projectBName}」={row.valueB}（{row.sourceB}）
                </div>
              ))}
              {comparison.onlyInAConflicts.length > 0 && (
                <p className="text-warn-text">
                  仅「{comparison.projectAName}」存在冲突：
                  {comparison.onlyInAConflicts.map((c) => c.summary).join("；")}
                </p>
              )}
              {comparison.onlyInBConflicts.length > 0 && (
                <p className="text-warn-text">
                  仅「{comparison.projectBName}」存在冲突：
                  {comparison.onlyInBConflicts.map((c) => c.summary).join("；")}
                </p>
              )}
            </>
          )}
        </div>
      )}
    </div>
  );
}
