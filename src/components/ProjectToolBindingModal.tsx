import { useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { AlertTriangle, CheckCircle2, GitCompare, Link2Off } from "lucide-react";
import { Modal } from "./Modal";
import {
  dangerActionClass,
  MenuSelect,
  NoticeBar,
  primaryActionClass,
  rowActionClass,
  secondaryActionClass,
} from "./PageFrame";
import {
  applySelectiveToolUpgradeOrUnbind,
  createBindingRequestGate,
  inspectProjectToolBindings,
  mutateProjectToolBindings,
  previewToolUpgradeOrDeleteImpact,
  retainUnfinishedProjectSelection,
  summarizeToolUpgradePreview,
  type BindingConflictItemDto,
  type ProjectToolActionReceiptDto,
  type ProjectToolBindingsSnapshotDto,
  type ToolDiffFileInputDto,
  type ToolImpactPreviewDto,
} from "../project-tool-binding";
import { summarizeProjectRolePins } from "../project-agents";
import { collectPackToolImpact, type PackToolDependencyHit } from "../task-packs";
import type { ProjectDto, SkillDto, TaskPackDto } from "../types";

/**
 * 项目按版本挂载技能与职责查看弹层（R19 · V19A / V19B）：
 * - 使用 createBindingRequestGate 丢弃慢返回的旧请求，避免切换项目时旧响应覆盖用户后选结果；
 * - 提交走 mutateProjectToolBindings 按修改项增量合并，不覆盖同项目其他步骤或并发新增项；
 * - 遇到同一项真冲突时绝不强覆盖，保留草稿勾选并列出冲突详情待核对。
 */
export function ProjectStepVersionBindModal({
  skill,
  onClose,
  onBound,
}: {
  skill: SkillDto;
  onClose: () => void;
  onBound: (msg: string) => void;
}) {
  const [projects, setProjects] = useState<ProjectDto[] | null>(null);
  const [projectsError, setProjectsError] = useState<string | null>(null);
  const [projectPath, setProjectPath] = useState("");
  const [snapshot, setSnapshot] = useState<ProjectToolBindingsSnapshotDto | null>(null);
  const [loadedFor, setLoadedFor] = useState("");
  const [loadingSnap, setLoadingSnap] = useState(false);
  const [draftSelectedSteps, setDraftSelectedSteps] = useState<Set<string>>(new Set());
  const [pinCurrentVersion, setPinCurrentVersion] = useState(true);
  const [conflicts, setConflicts] = useState<BindingConflictItemDto[]>([]);
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const [error, setError] = useState<string | null>(null);
  const loadGateRef = useRef(createBindingRequestGate());

  function loadProjects() {
    setProjects(null);
    setProjectsError(null);
    invoke<ProjectDto[]>("list_projects")
      .then((list) => {
        setProjects(list);
        if (list.length > 0) setProjectPath((cur) => cur || list[0]!.path);
      })
      .catch((reason) => setProjectsError(String(reason)));
  }

  useEffect(() => {
    loadProjects();
  }, []);

  function loadProjectSnapshot(targetPath: string) {
    if (!targetPath) return;
    const seq = loadGateRef.current.issue();
    setLoadingSnap(true);
    setError(null);
    setConflicts([]);
    inspectProjectToolBindings(targetPath)
      .then((snap) => {
        if (!loadGateRef.current.isCurrent(seq)) return;
        setSnapshot(snap);
        setLoadedFor(targetPath);
        setPinCurrentVersion(true);
        const mounted = new Set(
          snap.stepSkills
            .filter((st) => st.skills.includes(skill.name))
            .map((st) => st.stepName),
        );
        setDraftSelectedSteps(mounted);
      })
      .catch((reason) => {
        if (!loadGateRef.current.isCurrent(seq)) return;
        setSnapshot(null);
        setError(`读取项目步骤与版本绑定失败：${String(reason)}`);
      })
      .finally(() => {
        if (loadGateRef.current.isCurrent(seq)) setLoadingSnap(false);
      });
  }

  useEffect(() => {
    if (projectPath) loadProjectSnapshot(projectPath);
  }, [projectPath]);

  const roleStatuses = useMemo(
    () => summarizeProjectRolePins(snapshot?.rolePins ?? []),
    [snapshot?.rolePins],
  );
  const isCurrentSnapshot = snapshot && loadedFor === projectPath && !loadingSnap;
  const currentPin = isCurrentSnapshot ? snapshot.skillPins.find((p) => p.name === skill.name) : undefined;
  const currentDigest = skill.contentDigest;

  function toggleDraftStep(stepName: string) {
    setDraftSelectedSteps((prev) => {
      const next = new Set(prev);
      if (next.has(stepName)) next.delete(stepName);
      else next.add(stepName);
      return next;
    });
  }

  async function submitDelta() {
    if (!snapshot || !isCurrentSnapshot || busyRef.current) return;
    const ops = [];
    for (const st of snapshot.stepSkills) {
      const wasMounted = st.skills.includes(skill.name);
      const wantMounted = draftSelectedSteps.has(st.stepName);
      if (!wasMounted && wantMounted) {
        ops.push({
          kind: "add_step_skill" as const,
          stepName: st.stepName,
          toolKind: "skill" as const,
          targetName: skill.name,
          expectedPriorPresent: false,
        });
      } else if (wasMounted && !wantMounted) {
        ops.push({
          kind: "remove_step_skill" as const,
          stepName: st.stepName,
          toolKind: "skill" as const,
          targetName: skill.name,
          expectedPriorPresent: true,
        });
      }
    }
    if (!currentPin && pinCurrentVersion && currentDigest && draftSelectedSteps.size > 0) {
      ops.push({
        kind: "pin_tool_version" as const,
        toolKind: "skill" as const,
        targetName: skill.name,
        versionDigest: currentDigest,
        expectedPriorDigest: "unpinned",
      });
    }
    if (ops.length === 0) {
      onClose();
      return;
    }

    busyRef.current = true;
    setBusy(true);
    setError(null);
    try {
      const res = await mutateProjectToolBindings({
        projectRoot: projectPath,
        baseProjectVersion: snapshot.projectConfigVersion,
        baseBindingVersion: snapshot.bindingVersion,
        ops,
      });
      if (res.status === "conflict") {
        // 保留用户草稿勾选，只更新底层基线快照并展示冲突项待核对（V19B）
        setSnapshot(res.snapshot);
        setConflicts(res.conflicts);
        return;
      }
      onBound(
        res.mergedConcurrently
          ? `已按修改项合并保存「${skill.name}」的步骤与版本绑定（并发改动已保留）`
          : `已更新「${skill.name}」的步骤与版本绑定`,
      );
      onClose();
    } catch (reason) {
      setError(String(reason));
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  }

  async function restorePreviousVersion() {
    const previous = currentPin?.previousVersion;
    if (!snapshot || !isCurrentSnapshot || !currentPin || !previous || busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    setError(null);
    try {
      const res = await mutateProjectToolBindings({
        projectRoot: projectPath,
        baseBindingVersion: snapshot.bindingVersion,
        ops: [{
          kind: "restore_previous_skill",
          toolKind: "skill",
          targetName: skill.name,
          versionDigest: previous.digest,
          expectedPriorDigest: currentPin.selectedDigest,
        }],
      });
      if (res.status !== "applied" ||
          res.snapshot.skillPins.find((pin) => pin.name === skill.name)?.selectedDigest !== previous.digest) {
        setError("技能版本回退未完成，请重新读取后核对");
        return;
      }
      onBound(`已将「${skill.name}」回退到固定版本 ${previous.digest.slice(0, 10)}`);
      onClose();
    } catch (reason) {
      setError(String(reason));
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  }

  return (
    <Modal
      open
      title={`挂载到步骤：${skill.name}`}
      onClose={() => {
        if (!busy) onClose();
      }}
      dismissOnBackdrop={!busy}
      size="md"
      footer={
        <div className="flex items-center justify-end gap-2">
          <button
            type="button"
            onClick={onClose}
            disabled={busy}
            className={secondaryActionClass}
          >
            关闭
          </button>
          {snapshot && snapshot.stepSkills.length > 0 && (
            <button
              type="button"
              onClick={() => void submitDelta()}
              disabled={busy || !isCurrentSnapshot}
              className={primaryActionClass}
            >
              {busy ? "保存中…" : "按修改项保存"}
            </button>
          )}
        </div>
      }
    >
      <p className="mb-3 text-xs text-l3">
        勾选需要启用该技能的研究步骤；提交时将重读项目配置并只合并你修改的步骤与版本锁定，不会覆盖其他并发修改。
      </p>

      {projectsError ? (
        <div className="py-6 text-center">
          <p className="text-sm text-err-text">读取项目列表失败：{projectsError}</p>
          <button
            type="button"
            className={`${secondaryActionClass} mt-2`}
            onClick={loadProjects}
          >
            重试
          </button>
        </div>
      ) : projects === null ? (
        <p className="py-6 text-center text-sm text-l4">读取项目列表…</p>
      ) : projects.length === 0 ? (
        <p className="py-6 text-center text-sm text-l4">
          还没有添加项目——先新建项目并配好研究流程
        </p>
      ) : (
        <div className="space-y-3">
          <MenuSelect
            aria-label="选择项目"
            value={projectPath}
            onChange={(path) => {
              if (!busyRef.current) setProjectPath(path);
            }}
            options={projects.map((p) => ({ value: p.path, label: p.name }))}
          />

          {conflicts.length > 0 && (
            <div
              data-binding-conflicts="1"
              className="space-y-1 rounded-lg border border-warn-text/40 bg-warn/15 p-2.5 text-xs text-warn-text"
            >
              <div className="font-medium">
                检测到同一绑定项发生并发冲突，已保留你的勾选草稿供核对：
              </div>
              {conflicts.map((c) => (
                <p key={`${c.scope}:${c.targetName}`}>
                  · {c.message}（期望：{c.expected}，当前：{c.actual}）
                </p>
              ))}
            </div>
          )}

          <div className="max-h-52 overflow-auto rounded-lg border border-field">
            {loadingSnap || (snapshot && !isCurrentSnapshot) ? (
              <p className="px-3 py-4 text-center text-xs text-l4">读取步骤…</p>
            ) : !snapshot ? (
              <div className="px-3 py-4 text-center">
                <button
                  type="button"
                  className={rowActionClass}
                  onClick={() => loadProjectSnapshot(projectPath)}
                >
                  重新读取步骤
                </button>
              </div>
            ) : snapshot.stepSkills.length === 0 ? (
              <p className="px-3 py-4 text-center text-xs text-l4">
                该项目还没有研究流程步骤
              </p>
            ) : (
              snapshot.stepSkills.map((st) => {
                const checked = draftSelectedSteps.has(st.stepName);
                const wasOnDisk = st.skills.includes(skill.name);
                return (
                  <label
                    key={st.stepName}
                    className="flex cursor-pointer items-center justify-between gap-2 border-b border-hairline px-3 py-2 text-sm text-l2 last:border-b-0 hover:bg-hover"
                  >
                    <span className="flex min-w-0 items-center gap-2">
                      <input
                        type="checkbox"
                        checked={checked}
                        disabled={busy}
                        onChange={() => toggleDraftStep(st.stepName)}
                      />
                      <span className="truncate">{st.stepName}</span>
                    </span>
                    <span className="shrink-0 text-micro text-l4">
                      {checked !== wasOnDisk
                        ? checked
                          ? "待新增"
                          : "待解除"
                        : wasOnDisk
                          ? "已挂载"
                          : "未挂载"}
                    </span>
                  </label>
                );
              })
            )}
          </div>

          {isCurrentSnapshot && currentDigest && !currentPin && (
            <label className="flex items-center justify-between gap-2 rounded-lg border border-hairline bg-inset/40 px-3 py-2 text-xs text-l2">
              <span className="flex items-center gap-2">
                <input
                  type="checkbox"
                  checked={pinCurrentVersion}
                  disabled={busy}
                  onChange={(e) => setPinCurrentVersion(e.target.checked)}
                />
                <span>为该项目锁定当前技能版本快照</span>
              </span>
              <span className="font-mono text-micro text-l4">
                {currentDigest.slice(0, 10)}
              </span>
            </label>
          )}

          {currentPin && (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-hairline px-3 py-2 text-xs text-l2">
              <span className="font-mono">项目版本 {currentPin.selectedDigest.slice(0, 10)}</span>
              {currentPin.previousVersion && (
                <button
                  type="button"
                  className={secondaryActionClass}
                  disabled={busy}
                  onClick={() => void restorePreviousVersion()}
                >
                  回退到 {currentPin.previousVersion.digest.slice(0, 10)}
                </button>
              )}
            </div>
          )}

          {roleStatuses.length > 0 && (
            <div className="rounded-lg border border-hairline bg-inset/30 px-3 py-2 text-micro text-l3">
              <div className="font-medium text-l2">该项目已锁定的职责版本</div>
              <div className="mt-1 flex flex-wrap gap-1.5">
                {roleStatuses.map((r) => (
                  <span
                    key={r.roleId}
                    className="rounded bg-canvas px-1.5 py-0.5 text-l3"
                  >
                    {r.roleName}@{r.selectedDigest.slice(0, 8)}
                    {r.hasNewerPresetVersion ? "（预设已有新版，未自动变更）" : ""}
                  </span>
                ))}
              </div>
            </div>
          )}
        </div>
      )}
      {error && (
        <NoticeBar tone="err" className="mt-2" onDismiss={() => setError(null)}>
          {error}
        </NoticeBar>
      )}
    </Modal>
  );
}

/**
 * 工具升级预览、选择性按项目升级、多版本并存限制提示与删除前一键解绑弹层（R19 · V19A / V19B）。
 */
export function ToolImpactAndSelectiveActionModal({
  toolKind,
  toolName,
  action,
  proposedFiles,
  proposedDigest,
  extraWarning,
  onClose,
  onCompleted,
  onConfirmDeleteAfterUnbind,
}: {
  toolKind: "skill" | "mcp";
  toolName: string;
  action: "upgrade" | "delete";
  proposedFiles?: ToolDiffFileInputDto[] | null;
  proposedDigest?: string | null;
  extraWarning?: string | null;
  onClose: () => void;
  onCompleted: (msg: string) => void;
  onConfirmDeleteAfterUnbind?: () => Promise<void>;
}) {
  const [preview, setPreview] = useState<ToolImpactPreviewDto | null>(null);
  const [packHits, setPackHits] = useState<PackToolDependencyHit[]>([]);
  const [loading, setLoading] = useState(true);
  const [selectedPaths, setSelectedPaths] = useState<string[]>([]);
  const [syncGlobalCli, setSyncGlobalCli] = useState(false);
  const [confirmGlobalImpact, setConfirmGlobalImpact] = useState(false);
  const [receipts, setReceipts] = useState<ProjectToolActionReceiptDto[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const gateRef = useRef(createBindingRequestGate());

  function loadPreview() {
    const seq = gateRef.current.issue();
    setLoading(true);
    setError(null);
    Promise.all([
      previewToolUpgradeOrDeleteImpact({
        toolKind,
        toolName,
        action,
        proposedFiles,
        proposedDigest,
      }),
      invoke<TaskPackDto[]>("list_task_packs").catch(() => [] as TaskPackDto[]),
    ])
      .then(([p, packs]) => {
        if (!gateRef.current.isCurrent(seq)) return;
        setPreview(p);
        setPackHits(collectPackToolImpact(packs, toolKind, toolName));
        setSelectedPaths((prev) =>
          prev.length > 0
            ? prev
            : p.affectedProjects.map((ap) => ap.projectPath),
        );
      })
      .catch((e) => {
        if (!gateRef.current.isCurrent(seq)) return;
        setError(String(e));
      })
      .finally(() => {
        if (gateRef.current.isCurrent(seq)) setLoading(false);
      });
  }

  useEffect(() => {
    loadPreview();
  }, [toolKind, toolName, action]);

  const summary = useMemo(
    () => (preview ? summarizeToolUpgradePreview(preview, selectedPaths) : null),
    [preview, selectedPaths],
  );

  function toggleProject(path: string) {
    setSelectedPaths((prev) =>
      prev.includes(path) ? prev.filter((p) => p !== path) : [...prev, path],
    );
  }

  async function runSelectiveUpgrade() {
    if (!preview || busy) return;
    setBusy(true);
    setError(null);
    try {
      const res = await applySelectiveToolUpgradeOrUnbind({
        toolKind,
        toolName,
        mode: "upgrade",
        selectedProjectPaths: selectedPaths,
        targetNewDigest: preview.newDigest,
        proposedFiles,
        syncGlobalCliTargets: syncGlobalCli,
        confirmGlobalSingleVersionImpact: confirmGlobalImpact,
      });
      setReceipts(res.receipts);
      if (res.partialFailure) {
        // 保留失败项目的勾选草稿，方便直接重试（V19B）
        setSelectedPaths((prev) =>
          retainUnfinishedProjectSelection(prev, res.receipts),
        );
        setError("部分项目更新未完成，已为你保留未完成项目的选择草稿，可核对后重试");
        return;
      }
      const upgradedCount = res.receipts.filter((r) => r.outcome === "upgraded").length;
      onCompleted(`已完成 ${upgradedCount} 个选定项目的「${toolName}」版本升级`);
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  }

  async function runUnbindSelected() {
    if (!preview || busy || selectedPaths.length === 0) return;
    setBusy(true);
    setError(null);
    try {
      const res = await applySelectiveToolUpgradeOrUnbind({
        toolKind,
        toolName,
        mode: "unbind",
        selectedProjectPaths: selectedPaths,
      });
      setReceipts(res.receipts);
      const remaining = retainUnfinishedProjectSelection(
        selectedPaths,
        res.receipts,
      );
      setSelectedPaths(remaining);
      if (res.partialFailure) {
        setError("部分项目解绑失败，已保留未解绑项目勾选供重试");
        return;
      }
      loadPreview();
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  }

  async function runFinalDelete() {
    if (!onConfirmDeleteAfterUnbind || busy) return;
    setBusy(true);
    setError(null);
    try {
      await onConfirmDeleteAfterUnbind();
      onClose();
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal
      open
      title={
        action === "upgrade"
          ? `升级预览与项目选择：${toolName}`
          : `删除前依赖核查与解绑：${toolName}`
      }
      onClose={() => {
        if (!busy) onClose();
      }}
      dismissOnBackdrop={!busy}
      size="lg"
      footer={
        <div className="flex w-full flex-wrap items-center justify-end gap-2">
          <button
            type="button"
            onClick={onClose}
            disabled={busy}
            className={secondaryActionClass}
          >
            取消
          </button>
          {action === "upgrade" ? (
            <button
              type="button"
              disabled={busy || loading || !preview}
              onClick={() => void runSelectiveUpgrade()}
              className={primaryActionClass}
            >
              {busy ? "升级中…" : "仅升级所选项目"}
            </button>
          ) : (
            <>
              {preview && preview.affectedProjects.length > 0 && (
                <button
                  type="button"
                  disabled={busy || selectedPaths.length === 0}
                  onClick={() => void runUnbindSelected()}
                  className={`${secondaryActionClass} inline-flex items-center gap-1`}
                >
                  <Link2Off size={13} aria-hidden="true" />
                  <span>先解绑所选项目</span>
                </button>
              )}
              {onConfirmDeleteAfterUnbind && (
                <button
                  type="button"
                  disabled={busy || Boolean(preview && !preview.scanComplete)}
                  onClick={() => void runFinalDelete()}
                  className={dangerActionClass}
                >
                  {busy ? "删除中…" : "确认删除"}
                </button>
              )}
            </>
          )}
        </div>
      }
    >
      <div className="space-y-3 text-xs">
        {extraWarning && (
          <div className="rounded-lg bg-warn/20 px-3 py-2 text-warn-text">
            {extraWarning}
          </div>
        )}

        {loading ? (
          <p className="py-6 text-center text-sm text-l4">
            正在核查旧新版本差异及受影响的项目步骤、定时计划与运行任务…
          </p>
        ) : preview ? (
          <>
            {!preview.scanComplete && (
              <div
                data-impact-scan-incomplete="1"
                className="space-y-1 rounded-lg border border-err-text/40 bg-err/15 p-2.5 text-err-text"
              >
                <div className="flex items-center gap-1.5 font-medium">
                  <AlertTriangle size={13} aria-hidden="true" />
                  <span>依赖影响未能完整核实（已阻止盲删）：</span>
                </div>
                {preview.unknownImpactReasons.map((r, idx) => (
                  <p key={idx}>· {r}</p>
                ))}
              </div>
            )}

            {action === "upgrade" && summary && (
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-hairline bg-inset/40 px-3 py-2 text-l2">
                <span className="inline-flex items-center gap-1.5">
                  <GitCompare size={13} className="text-l3" aria-hidden="true" />
                  <span>
                    版本对照：<code className="font-mono">{summary.shortOldDigest}</code> →{" "}
                    <code className="font-mono">{summary.shortNewDigest}</code>
                  </span>
                </span>
                <span className="text-l3">
                  变更文件 {summary.changedFilesCount} 处 · 受影响步骤{" "}
                  {summary.totalAffectedSteps} 个 · 定时计划{" "}
                  {summary.totalAffectedSchedules} 个 · 活动运行{" "}
                  {summary.totalActiveRuns} 个
                </span>
              </div>
            )}

            {preview.fileDiffs.filter((f) => f.changeKind !== "unchanged").length > 0 && (
              <div
                data-tool-upgrade-diff="1"
                className="max-h-44 space-y-2 overflow-auto rounded-lg border border-hairline bg-inset/25 p-2.5"
              >
                <div className="font-medium text-l2">旧新内容差异预览</div>
                {preview.fileDiffs
                  .filter((f) => f.changeKind !== "unchanged")
                  .map((f) => (
                    <div
                      key={f.path}
                      className="rounded border border-hairline bg-canvas p-2"
                    >
                      <div className="mb-1 flex items-center justify-between font-mono text-micro text-l3">
                        <span>{f.path}</span>
                        <span>
                          {f.changeKind === "added"
                            ? "新增"
                            : f.changeKind === "removed"
                              ? "移除"
                              : "修改"}
                        </span>
                      </div>
                      <div className="grid grid-cols-2 gap-2 font-mono text-micro">
                        <pre className="max-h-24 overflow-auto whitespace-pre-wrap rounded bg-err/10 p-1.5 text-l3">
                          {f.before || "（旧版无此文件）"}
                        </pre>
                        <pre className="max-h-24 overflow-auto whitespace-pre-wrap rounded bg-ok/10 p-1.5 text-l2">
                          {f.after || "（新版将移除）"}
                        </pre>
                      </div>
                    </div>
                  ))}
              </div>
            )}

            {preview.multiVersionImpactNotice && (
              <div
                data-multi-version-warning="1"
                className="space-y-1.5 rounded-lg border border-warn-text/40 bg-warn/15 p-2.5 text-warn-text"
              >
                <div className="flex items-center gap-1.5 font-medium">
                  <AlertTriangle size={13} aria-hidden="true" />
                  <span>目标 CLI 多版本并存边界提示</span>
                </div>
                <p className="leading-5">{preview.multiVersionImpactNotice}</p>
                {action === "upgrade" && (
                  <div className="space-y-1 pt-1 text-l2">
                    <label className="flex items-center gap-2">
                      <input
                        type="checkbox"
                        checked={syncGlobalCli}
                        onChange={(e) => {
                          setSyncGlobalCli(e.target.checked);
                          if (!e.target.checked) setConfirmGlobalImpact(false);
                        }}
                      />
                      <span>同时改写用户级全局 CLI 目录（默认不勾选，仅升级所选项目绑定）</span>
                    </label>
                    {syncGlobalCli &&
                      selectedPaths.length < preview.affectedProjects.length && (
                        <label className="flex items-center gap-2 pl-5 text-warn-text">
                          <input
                            type="checkbox"
                            checked={confirmGlobalImpact}
                            onChange={(e) => setConfirmGlobalImpact(e.target.checked)}
                          />
                          <span>
                            我已知悉全局 CLI 目录不支持多版本并存，确认改写全局目录
                          </span>
                        </label>
                      )}
                  </div>
                )}
              </div>
            )}

            <div className="space-y-1.5">
              <div className="font-medium text-l2">
                受影响的项目、步骤、定时计划与活动任务（{preview.affectedProjects.length}）
              </div>
              {preview.affectedProjects.length === 0 ? (
                <p className="rounded-lg border border-hairline px-3 py-2.5 text-l4">
                  当前没有已注册项目的步骤或定时计划绑定该工具。
                </p>
              ) : (
                <ul className="max-h-52 divide-y divide-hairline overflow-auto rounded-lg border border-field">
                  {preview.affectedProjects.map((ap) => {
                    const checked = selectedPaths.includes(ap.projectPath);
                    return (
                      <li key={ap.projectPath} className="px-3 py-2">
                        <label className="flex cursor-pointer items-start justify-between gap-2">
                          <span className="flex min-w-0 items-start gap-2">
                            <input
                              type="checkbox"
                              className="mt-0.5"
                              checked={checked}
                              disabled={busy}
                              onChange={() => toggleProject(ap.projectPath)}
                            />
                            <span className="min-w-0 space-y-0.5">
                              <span className="block font-medium text-l1">
                                {ap.projectName}
                              </span>
                              <span className="block text-micro text-l3">
                                {ap.affectedSteps.length > 0
                                  ? `步骤：${ap.affectedSteps.join("、")}`
                                  : ap.inProjectPool
                                    ? "项目技能池选用"
                                    : "已锁定项目版本"}
                                {ap.affectedSchedules.length > 0
                                  ? ` · 定时计划：${ap.affectedSchedules.join("、")}`
                                  : ""}
                                {ap.affectedTaskPacks.length > 0
                                  ? ` · 项目任务包：${ap.affectedTaskPacks.join("、")}`
                                  : ""}
                              </span>
                              {ap.activeRuns.length > 0 && (
                                <span className="block text-micro text-warn-text">
                                  活动任务（{ap.activeRuns.map((r) => r.taskLabel).join("、")}
                                  ）：升级后仍用原启动决定，标为待重新加载
                                </span>
                              )}
                            </span>
                          </span>
                          <span className="shrink-0 font-mono text-micro text-l4">
                            {ap.currentPinnedDigest
                              ? ap.currentPinnedDigest.slice(0, 8)
                              : "跟随库版"}
                          </span>
                        </label>
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>

            {(packHits.length > 0 || preview.globalTaskPacks.length > 0) && (
              <div className="rounded-lg border border-hairline bg-inset/30 px-3 py-2 text-micro text-l3">
                <span className="font-medium text-l2">关联的全局任务包：</span>{" "}
                {packHits.length > 0
                  ? packHits
                      .map(
                        (h) =>
                          `${h.packName}${
                            h.stepNames.length ? `（${h.stepNames.join("、")}）` : ""
                          }`,
                      )
                      .join("；")
                  : preview.globalTaskPacks.join("、")}
              </div>
            )}

            {receipts.length > 0 && (
              <div
                data-project-action-receipts="1"
                className="space-y-1 rounded-lg border border-hairline bg-inset/35 p-2.5"
              >
                <div className="font-medium text-l2">逐项目执行回执</div>
                {receipts.map((r) => (
                  <div
                    key={r.projectPath}
                    className="flex items-center justify-between gap-2 text-micro"
                  >
                    <span className="inline-flex items-center gap-1 text-l2">
                      <CheckCircle2
                        size={11}
                        className={
                          r.outcome === "failed" || r.outcome === "conflict"
                            ? "text-err-text"
                            : "text-ok-text"
                        }
                        aria-hidden="true"
                      />
                      <span>{r.projectName}</span>
                    </span>
                    <span className="text-l3">{r.message}</span>
                  </div>
                ))}
              </div>
            )}
          </>
        ) : null}

        {error && (
          <NoticeBar tone="err" onDismiss={() => setError(null)}>
            {error}
          </NoticeBar>
        )}
      </div>
    </Modal>
  );
}
