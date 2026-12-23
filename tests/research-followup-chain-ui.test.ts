/**
 * R4 T17b 按选定范围跟进、逐项授权与执行期上游变化保留原输入快照 UI 验收测试
 * （对应 docs/design-research-main-chat.md §04 S12、§07、§08、§11 A39）：
 * 1. 承接 T17a 影响卡勾选：仅勾选批准「补读并复核」与「检查大纲」（不勾新增与初稿），
 *    建立跟进链幂等防重，底层复用 `step_loop` 补料单/链（`chain` 只含精读与大纲两步，绝不含综述初稿）及 `chainNext`、`followupPrompt` / `catchUpPrompt`；
 * 2. 开工冻结输入快照与执行期上游再变保护：
 *    - 第 1 项开工时冻结当时上游输入（`.ccode/local/followup-snapshots/` 与工作区 `.ccode/local/frozen-inputs/`）；
 *    - 执行期间项目根上游 `papers/included.json` 再次更新时，原冻结快照字节一字未变、不静默替换正在执行的版本；
 *    - 主对话跟进链面板显示差异与变更提示，分别验证「继续旧目标」（保留 attempt-1 原快照）与「按新版重开」（保留 attempt-1 历史并新建 attempt-2 快照）；
 * 3. 不自动保存候选，前一项正式审阅验收后才解锁下一项「检查大纲」；
 * 4. 逐项授权与越权拒绝：大纲检查模式只允许产出 `outline-check.md` 检查结果，禁止改写 `outline.md` 原文或 `manuscript/draft.md` 初稿全文、禁止外发；
 *    工作区内若违规触碰 `manuscript/draft.md` 则结案被拒，全过程项目根初稿与大纲哈希 100% 零修改。
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import test from "node:test";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import { createF2SupplementFixture, type F2SupplementFixture } from "./research-main-chat-fixtures.ts";

function sha256Text(text: string): string {
  return createHash("sha256").update(Buffer.from(text, "utf8")).digest("hex");
}

function sha256Disk(absPath: string): string {
  return createHash("sha256").update(readFileSync(absPath)).digest("hex");
}

function writeDiskLf(absPath: string, content: string): void {
  mkdirSync(dirname(absPath), { recursive: true });
  writeFileSync(absPath, content.replace(/\r\n/g, "\n"), "utf8");
}

/**
 * 在 F2/F5 临时目录夹具之上挂载与 Rust `research_followup.rs` + `step_loop.rs` 同磁盘格式的命令桩，
 * 真实读写 `.ccode/rework/`、`.ccode/local/followup-chains/`、`.ccode/local/followup-snapshots/` 与工作区 `.ccode/local/frozen-inputs/`。
 */
function attachFollowupDiskBackend(f2: F2SupplementFixture) {
  let reworkSeq = 0;

  const chainsDir = join(f2.projectRoot, ".ccode", "local", "followup-chains");
  const snapshotsDir = join(f2.projectRoot, ".ccode", "local", "followup-snapshots");
  const reworkDir = join(f2.projectRoot, ".ccode", "rework");
  const reworkChainDir = join(reworkDir, "chain");

  function countIncluded(raw: string): number {
    const arr = JSON.parse(raw) as Array<Record<string, unknown>>;
    return arr.filter((r) => r.decision === "included").length;
  }

  function readAcceptanceLog(): Array<Record<string, unknown>> {
    const p = join(f2.projectRoot, ".ccode", "acceptance-log.jsonl");
    if (!existsSync(p)) return [];
    return readFileSync(p, "utf8")
      .split(/\r?\n/)
      .filter(Boolean)
      .map((l) => JSON.parse(l) as Record<string, unknown>);
  }

  function collectStepSavedAt(): Record<string, string> {
    const logs = readAcceptanceLog();
    const out: Record<string, string> = {};
    for (const entry of logs) {
      if (entry.kind !== "pipeline_merge") continue;
      const goalWs = String(entry.goalName ?? "").split(" / ")[0]?.trim() ?? "";
      const decidedAt = String(entry.decidedAt ?? "");
      for (const st of f2.steps) {
        if (st.workspaceName === goalWs || st.name === goalWs) {
          if (!out[st.name] || decidedAt > out[st.name]!) {
            out[st.name] = decidedAt;
          }
        }
      }
    }
    return out;
  }

  function readReworkChainState(id: string): {
    started: Array<{ step: string; at: string; skipped?: boolean }>;
    stopped: boolean;
  } {
    const p = join(reworkChainDir, `${id}.json`);
    if (!existsSync(p)) return { started: [], stopped: false };
    return JSON.parse(readFileSync(p, "utf8"));
  }

  function writeReworkChainState(
    id: string,
    state: { started: Array<{ step: string; at: string; skipped?: boolean }>; stopped: boolean },
  ) {
    writeDiskLf(join(reworkChainDir, `${id}.json`), `${JSON.stringify(state, null, 2)}\n`);
  }

  function listReworks(): Array<Record<string, unknown>> {
    if (!existsSync(reworkDir)) return [];
    return readdirSync(reworkDir)
      .filter((f) => f.endsWith(".json"))
      .map((f) => {
        const dto = JSON.parse(readFileSync(join(reworkDir, f), "utf8")) as Record<string, unknown>;
        dto.chainState = readReworkChainState(String(dto.id));
        return dto;
      });
  }

  function snapshotProtectedHashes(dir: string): Record<string, string> {
    const map: Record<string, string> = {};
    const outline = join(dir, "outline.md");
    if (existsSync(outline)) map["outline.md"] = sha256Disk(outline);
    const msDraft = join(dir, "manuscript", "draft.md");
    if (existsSync(msDraft)) map["manuscript/draft.md"] = sha256Disk(msDraft);
    return map;
  }

  function pathAllowed(rel: string, prefixes: string[]): boolean {
    const norm = rel.replace(/\\/g, "/").replace(/^\.?\//, "");
    if (norm.startsWith(".ccode/local/")) return true;
    return prefixes.some((p) => (p.endsWith("/") ? norm.startsWith(p) : norm === p));
  }

  function captureSnapshot(
    reworkId: string,
    stepPlan: Record<string, any>,
    attempt: number,
    worktreePath: string | null,
  ) {
    const attemptDir = join(snapshotsDir, reworkId, stepPlan.workspaceName, `attempt-${attempt}`);
    const filesDir = join(attemptDir, "files");
    mkdirSync(filesDir, { recursive: true });
    const wtFrozenDir = worktreePath
      ? join(worktreePath, ".ccode", "local", "frozen-inputs")
      : null;
    if (wtFrozenDir) mkdirSync(wtFrozenDir, { recursive: true });

    const files: Array<Record<string, unknown>> = [];
    for (const rel of stepPlan.watchedInputPaths as string[]) {
      const src = join(f2.projectRoot, ...rel.split("/"));
      const snapRel = `.ccode/local/followup-snapshots/${reworkId}/${stepPlan.workspaceName}/attempt-${attempt}/files/${rel}`;
      if (existsSync(src)) {
        const text = readFileSync(src, "utf8");
        const sha = sha256Text(text);
        const lineCount = text.split(/\r?\n/).filter((_, i, a) => i < a.length - 1 || a[i] !== "").length;
        const includedCount = rel === "papers/included.json" ? countIncluded(text) : null;
        writeDiskLf(join(filesDir, ...rel.split("/")), text);
        if (wtFrozenDir) writeDiskLf(join(wtFrozenDir, ...rel.split("/")), text);
        files.push({
          path: rel,
          existedAtFreeze: true,
          sha256: sha,
          lineCount,
          ...(includedCount !== null ? { includedCount } : {}),
          snapshotRelPath: snapRel,
        });
      } else {
        files.push({
          path: rel,
          existedAtFreeze: false,
          sha256: "",
          lineCount: 0,
          snapshotRelPath: snapRel,
        });
      }
    }

    const manifest = {
      reworkId,
      stepName: stepPlan.stepName,
      workspaceName: stepPlan.workspaceName,
      attempt,
      frozenAt: "2026-12-16T10:10:00Z",
      gitHead: f2.shaL2,
      latestAcceptanceVersionId: f2.shaL2,
      worktreeFrozenDir: wtFrozenDir,
      files,
    };
    writeDiskLf(join(attemptDir, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
    if (wtFrozenDir) {
      writeDiskLf(join(wtFrozenDir, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
    }
    return manifest;
  }

  function readManifest(reworkId: string, wsName: string, attempt: number): Record<string, any> | null {
    if (attempt <= 0) return null;
    const p = join(snapshotsDir, reworkId, wsName, `attempt-${attempt}`, "manifest.json");
    if (!existsSync(p)) return null;
    return JSON.parse(readFileSync(p, "utf8"));
  }

  function assembleStatus(plan: Record<string, any>): Record<string, unknown> {
    const rw = listReworks().find((r) => r.id === plan.reworkId)!;
    const stepSavedMap = collectStepSavedAt();
    if (!stepSavedMap[plan.sourceStepName]) {
      stepSavedMap[plan.sourceStepName] = plan.anchorSavedAt;
    }
    for (const st of plan.steps as Array<Record<string, any>>) {
      if (st.checkCompletedAt && (!stepSavedMap[st.stepName] || st.checkCompletedAt > stepSavedMap[st.stepName]!)) {
        stepSavedMap[st.stepName] = st.checkCompletedAt;
      }
    }

    const chainState = rw.chainState as { started: Array<{ step: string; at: string }>; stopped: boolean };
    let prevAccepted = true;
    let nextReadyStep: string | null = null;
    const stepDtos: Array<Record<string, unknown>> = [];

    for (const st of plan.steps as Array<Record<string, any>>) {
      const mergeTs = stepSavedMap[st.stepName];
      const hasNewMerge =
        Boolean(st.startedAt) &&
        Boolean(mergeTs) &&
        (!st.preStartSavedAt || mergeTs! > st.preStartSavedAt) &&
        mergeTs! >= st.startedAt;
      const acceptedAt = st.checkCompletedAt ?? (hasNewMerge ? mergeTs : null);
      const isStarted = Boolean(st.startedAt) || chainState.started.some((s) => s.step === st.stepName);

      let status = "waiting_prev";
      if (acceptedAt) status = "done";
      else if (chainState.stopped && !isStarted) status = "stopped";
      else if (isStarted) status = "running";
      else if (prevAccepted) {
        status = "ready";
        if (!nextReadyStep) nextReadyStep = st.stepName;
      }

      const manifest = readManifest(plan.reworkId, st.workspaceName, st.currentAttempt);
      const changes: Array<Record<string, unknown>> = [];
      const fpParts: string[] = [];
      if (status === "running" && manifest) {
        for (const f of manifest.files as Array<Record<string, any>>) {
          const livePath = join(f2.projectRoot, ...String(f.path).split("/"));
          const liveExists = existsSync(livePath);
          const liveText = liveExists ? readFileSync(livePath, "utf8") : "";
          const liveSha = liveExists ? sha256Text(liveText) : "";
          if (liveExists === f.existedAtFreeze && liveSha === f.sha256) continue;
          fpParts.push(`${f.path}:${liveSha}`);
          const diffSummary =
            f.path === "papers/included.json"
              ? `${f.path}：原冻结快照纳入 ${f.includedCount ?? 0} 篇 → 当前上游纳入 ${liveExists ? countIncluded(liveText) : 0} 篇（内容指纹已变更）`
              : `${f.path}：原冻结快照 ${f.lineCount} 行 → 当前上游文件已更新`;
          changes.push({
            path: f.path,
            frozenSha256: f.sha256,
            currentSha256: liveSha,
            frozenSnapshotRelPath: f.snapshotRelPath,
            diffSummary,
          });
        }
      }
      const fp = changes.length > 0 ? sha256Text(fpParts.join("|")) : null;
      const kept = Boolean(fp && st.keepFrozenFingerprint === fp);
      const upstreamDrift =
        changes.length === 0
          ? { detected: false, resolution: "none", summary: "", changes: [] }
          : {
              detected: true,
              resolution: kept ? "keep_frozen" : "pending_decision",
              summary: kept
                ? `执行期间上游输入有 ${changes.length} 处更新；已按你的选择保留原冻结快照（第 ${manifest?.attempt ?? 1} 次尝试）继续旧目标`
                : `执行期间上游输入已更新（${changes.length} 项变化）。原输入快照已完整保留且未替换当前任务文件，请选择「继续旧目标」或「按新版重开」`,
              changes,
            };

      stepDtos.push({
        stepName: st.stepName,
        workspaceName: st.workspaceName,
        scopeMode: st.scopeMode,
        approvedOptionIds: st.approvedOptionIds,
        approvedLabels: st.approvedLabels,
        allowedWritePrefixes: st.allowedWritePrefixes,
        allowFullManuscriptRewrite: false,
        allowOutbound: false,
        addedRecordKeys: st.addedRecordKeys,
        completedRecordKeys: st.completedRecordKeys,
        removedRecordKeys: st.removedRecordKeys,
        status,
        currentAttempt: st.currentAttempt,
        startedAt: st.startedAt ?? null,
        acceptedAt: acceptedAt ?? null,
        boundWorktreePath: st.boundWorktreePath ?? null,
        frozenSnapshot: manifest,
        upstreamDrift,
      });
      prevAccepted = Boolean(acceptedAt);
    }

    const allDone = stepDtos.length > 0 && stepDtos.every((s) => s.status === "done");
    return {
      reworkId: plan.reworkId,
      rework: rw,
      sourceStepName: plan.sourceStepName,
      sourceVersionId: plan.sourceVersionId,
      anchorSavedAt: plan.anchorSavedAt,
      selectedOptionIds: plan.selectedOptionIds,
      chainStatus: allDone ? "done" : chainState.stopped ? "stopped" : "active",
      nextReadyStep,
      autoSaveCandidates: false,
      stepSavedAt: stepSavedMap,
      steps: stepDtos,
    };
  }

  function listPlans(): Array<Record<string, any>> {
    if (!existsSync(chainsDir)) return [];
    return readdirSync(chainsDir)
      .filter((f) => f.endsWith(".json"))
      .map((f) => JSON.parse(readFileSync(join(chainsDir, f), "utf8")));
  }

  function savePlan(plan: Record<string, any>) {
    writeDiskLf(join(chainsDir, `${plan.reworkId}.json`), `${JSON.stringify(plan, null, 2)}\n`);
  }

  // 初始化精读与大纲工作区目录中的初始受保护文件拷贝，模拟真实 git worktree 检出状态
  for (const wt of [f2.notesWorkspace.worktreePath, f2.outlineWorkspace.worktreePath, f2.draftWorkspace.worktreePath]) {
    writeDiskLf(join(wt, "outline.md"), readFileSync(join(f2.projectRoot, "outline.md"), "utf8"));
    writeDiskLf(
      join(wt, "manuscript", "draft.md"),
      readFileSync(join(f2.projectRoot, "manuscript", "draft.md"), "utf8"),
    );
  }

  const stub = f2.createTauriInvokeStub({
    onInvoke: async (cmd, args) => {
      if (cmd === "restore_workspace") {
        const id = String(args.id ?? "");
        const ws = f2.workspaces.find((w) => w.id === id);
        if (!ws) throw new Error(`找不到工作区 ${id}`);
        ws.status = "active";
        ws.archivedAt = null;
        return structuredClone(ws);
      }
      if (cmd === "workspace_env_for") {
        return [["MESA_PROJECT_ROOT", f2.projectRoot]];
      }
      if (cmd === "step_round_record") {
        const line = JSON.stringify({ ...(args.entry as object), at: "2026-12-16T10:10:01Z" });
        const rp = join(f2.projectRoot, ".ccode", "step-rounds.jsonl");
        const prev = existsSync(rp) ? readFileSync(rp, "utf8") : "";
        writeDiskLf(rp, `${prev}${line}\n`);
        return null;
      }
      if (cmd === "rework_list") {
        return listReworks();
      }
      if (cmd === "research_followup_create_chain") {
        const selected = (args.selectedOptionIds as string[]) ?? [];
        const sourceVersionId = (args.sourceVersionId as string | null) ?? f2.shaL2;
        const sortedNew = [...selected].sort().join(",");
        for (const existing of listPlans()) {
          const sortedOld = [...(existing.selectedOptionIds as string[])].sort().join(",");
          if (existing.sourceVersionId === sourceVersionId && sortedOld === sortedNew) {
            const st = assembleStatus(existing);
            if (st.chainStatus === "active") return st;
          }
        }
        const impact = (await stub.invoke("research_downstream_impact", {
          projectRoot: f2.projectRoot,
        })) as Record<string, any>;
        const stepsPlan: Array<Record<string, any>> = [];
        const topics: string[] = [];
        const reads: string[] = [];

        const wantAdded = selected.includes("read_added");
        const wantComp = selected.includes("reread_completed");
        if (wantAdded || wantComp) {
          const optIds: string[] = [];
          const labels: string[] = [];
          if (wantAdded) {
            optIds.push("read_added");
            labels.push(`精读新增 ${impact.diff.added.length} 篇`);
          }
          if (wantComp) {
            optIds.push("reread_completed");
            labels.push(`补读并复核 ${impact.diff.completed.length} 篇`);
            for (const c of impact.diff.completed) reads.push(`@${c.target.bibKey || c.target.recordKey}`);
          }
          topics.push(...labels);
          stepsPlan.push({
            stepName: f2.steps[1]!.name,
            workspaceName: f2.steps[1]!.workspaceName,
            scopeMode: "notes_incremental",
            approvedOptionIds: optIds,
            approvedLabels: labels,
            allowedWritePrefixes: ["notes/", "references.bib", "TASK.md"],
            watchedInputPaths: ["papers/included.json", "papers/to-fetch.md"],
            addedRecordKeys: wantAdded ? impact.diff.added.map((r: any) => r.recordKey) : [],
            completedRecordKeys: wantComp ? impact.diff.completed.map((c: any) => c.target.recordKey) : [],
            removedRecordKeys: impact.diff.removed.map((r: any) => r.recordKey),
            currentAttempt: 0,
            startedAt: null,
            preStartSavedAt: null,
            boundWorktreePath: null,
            keepFrozenFingerprint: null,
            checkCompletedAt: null,
            baselineFileHashes: null,
          });
        }
        if (selected.includes("check_outline")) {
          topics.push("检查大纲");
          stepsPlan.push({
            stepName: f2.steps[2]!.name,
            workspaceName: f2.steps[2]!.workspaceName,
            scopeMode: "outline_check_only",
            approvedOptionIds: ["check_outline"],
            approvedLabels: ["检查大纲"],
            allowedWritePrefixes: ["outline-check.md", "TASK.md"],
            watchedInputPaths: ["papers/included.json", "notes/index.json", "references.bib", "outline.md"],
            addedRecordKeys: [],
            completedRecordKeys: [],
            removedRecordKeys: impact.diff.removed.map((r: any) => r.recordKey),
            currentAttempt: 0,
            startedAt: null,
            preStartSavedAt: null,
            boundWorktreePath: null,
            keepFrozenFingerprint: null,
            checkCompletedAt: null,
            baselineFileHashes: null,
          });
        }
        if (selected.includes("check_draft_citations")) {
          topics.push("检查初稿引用");
          stepsPlan.push({
            stepName: f2.steps[3]!.name,
            workspaceName: f2.steps[3]!.workspaceName,
            scopeMode: "draft_citation_check_only",
            approvedOptionIds: ["check_draft_citations"],
            approvedLabels: ["检查初稿引用"],
            allowedWritePrefixes: ["manuscript/citation-check.md", "TASK.md"],
            watchedInputPaths: [
              "papers/included.json",
              "notes/index.json",
              "references.bib",
              "outline.md",
              "manuscript/draft.md",
            ],
            addedRecordKeys: [],
            completedRecordKeys: [],
            removedRecordKeys: impact.diff.removed.map((r: any) => r.recordKey),
            currentAttempt: 0,
            startedAt: null,
            preStartSavedAt: null,
            boundWorktreePath: null,
            keepFrozenFingerprint: null,
            checkCompletedAt: null,
            baselineFileHashes: null,
          });
        }

        reworkSeq += 1;
        const reworkId = `2026121610050${reworkSeq}-lit-search`;
        const anchorSavedAt = "2026-12-16T10:00:00Z";
        const reworkDto = {
          id: reworkId,
          fromStep: f2.steps[0]!.name,
          toStep: f2.steps[0]!.name,
          toWorkspaceId: f2.searchWorkspace.id,
          toWorkspaceName: f2.searchWorkspace.name,
          topics,
          reason: impact.diff.headline,
          clues: "",
          scale: null,
          chain: stepsPlan.map((s) => s.stepName),
          reads,
          origin: "impact_followup",
          anchorSavedAt,
          sentAt: "2026-12-16T10:05:00Z",
          relPath: `.ccode/rework/${reworkId}.json`,
        };
        writeDiskLf(join(reworkDir, `${reworkId}.json`), `${JSON.stringify(reworkDto, null, 2)}\n`);
        writeReworkChainState(reworkId, { started: [], stopped: false });

        const plan = {
          reworkId,
          sourceStepName: f2.steps[0]!.name,
          sourceWorkspaceName: f2.searchWorkspace.name,
          sourceVersionId,
          anchorSavedAt,
          selectedOptionIds: selected,
          createdAt: "2026-12-16T10:05:00Z",
          steps: stepsPlan,
        };
        savePlan(plan);
        return assembleStatus(plan);
      }
      if (cmd === "research_followup_status") {
        const id = args.reworkId as string | null | undefined;
        const plans = listPlans();
        const hit = id ? plans.find((p) => p.reworkId === id) : plans[0];
        return hit ? assembleStatus(hit) : null;
      }
      if (cmd === "research_followup_validate_action") {
        const plan = listPlans().find((p) => p.reworkId === args.reworkId);
        if (!plan) throw new Error("未找到跟进链");
        const kind = String(args.actionKind ?? "").toLowerCase();
        const paths = (args.candidatePaths as string[]) ?? [];
        if (["outbound", "share", "guest_share", "submit"].includes(kind)) {
          return {
            allowed: false,
            reason: "越权拒绝：补料跟进链未授权任何外发、对外分享或投稿操作",
            rejectedPaths: paths,
          };
        }
        if (["full_rewrite", "rewrite_manuscript"].includes(kind)) {
          return {
            allowed: false,
            reason: "越权拒绝：补料跟进链严禁未经单独批准的正文或全文改写",
            rejectedPaths: paths,
          };
        }
        const st = (plan.steps as Array<Record<string, any>>).find(
          (s) => s.stepName === args.stepName || s.workspaceName === args.stepName,
        );
        if (!st) {
          return {
            allowed: false,
            reason: `越权拒绝：步骤「${String(args.stepName)}」不在用户已批准的跟进范围内`,
            rejectedPaths: paths,
          };
        }
        const rejected = paths.filter((p) => !pathAllowed(p, st.allowedWritePrefixes));
        if (rejected.length > 0) {
          return {
            allowed: false,
            reason: `越权拒绝：超出本项已批准的可写范围（拒绝路径：${rejected.join("、")}）`,
            rejectedPaths: rejected,
          };
        }
        return { allowed: true, reason: "在已批准的跟进项授权范围内", rejectedPaths: [] };
      }
      if (cmd === "research_followup_start_step") {
        const plan = listPlans().find((p) => p.reworkId === args.reworkId);
        if (!plan) throw new Error("未找到跟进链");
        const idx = (plan.steps as Array<Record<string, any>>).findIndex(
          (s) => s.stepName === args.stepName,
        );
        if (idx < 0) {
          throw new Error(`越权拒绝：步骤「${String(args.stepName)}」未获用户批准`);
        }
        const curStatus = assembleStatus(plan);
        if (idx > 0 && (curStatus.steps as Array<any>)[idx - 1]?.status !== "done") {
          throw new Error("前一项尚未完成审阅与验收保存，不能提前启动下一项");
        }
        const st = plan.steps[idx]!;
        const wt = (args.worktreePath as string | null) ?? null;
        const nextAttempt = Math.max(1, Number(st.currentAttempt || 0));
        captureSnapshot(plan.reworkId, st, nextAttempt, wt);
        const savedMap = collectStepSavedAt();
        st.currentAttempt = nextAttempt;
        st.preStartSavedAt = savedMap[st.stepName] ?? null;
        st.startedAt = st.startedAt ?? "2026-12-16T10:10:00Z";
        st.boundWorktreePath = wt;
        st.keepFrozenFingerprint = null;
        if (wt) st.baselineFileHashes = snapshotProtectedHashes(wt);
        savePlan(plan);

        const cs = readReworkChainState(plan.reworkId);
        if (!cs.started.some((s) => s.step === st.stepName)) {
          cs.started.push({ step: st.stepName, at: "2026-12-16T10:10:00Z", skipped: false });
          writeReworkChainState(plan.reworkId, cs);
        }
        return assembleStatus(plan);
      }
      if (cmd === "research_followup_resolve_drift") {
        const plan = listPlans().find((p) => p.reworkId === args.reworkId)!;
        const st = (plan.steps as Array<Record<string, any>>).find(
          (s) => s.stepName === args.stepName,
        )!;
        const decision = String(args.decision ?? "");
        if (decision === "keep_frozen") {
          const manifest = readManifest(plan.reworkId, st.workspaceName, st.currentAttempt)!;
          const fpParts: string[] = [];
          for (const f of manifest.files) {
            const lp = join(f2.projectRoot, ...String(f.path).split("/"));
            const sha = existsSync(lp) ? sha256Text(readFileSync(lp, "utf8")) : "";
            if (sha !== f.sha256) fpParts.push(`${f.path}:${sha}`);
          }
          st.keepFrozenFingerprint = sha256Text(fpParts.join("|"));
          savePlan(plan);
          return assembleStatus(plan);
        }
        if (decision === "restart_with_latest") {
          const wt = (args.worktreePath as string | null) ?? st.boundWorktreePath ?? null;
          const newAttempt = Number(st.currentAttempt) + 1;
          captureSnapshot(plan.reworkId, st, newAttempt, wt);
          st.currentAttempt = newAttempt;
          st.startedAt = "2026-12-16T10:15:00Z";
          st.keepFrozenFingerprint = null;
          if (wt) st.baselineFileHashes = snapshotProtectedHashes(wt);
          savePlan(plan);
          return assembleStatus(plan);
        }
        throw new Error(`未知决策 ${decision}`);
      }
      if (cmd === "research_followup_complete_check_step") {
        const plan = listPlans().find((p) => p.reworkId === args.reworkId)!;
        const st = (plan.steps as Array<Record<string, any>>).find(
          (s) => s.stepName === args.stepName,
        )!;
        const wt = (args.worktreePath as string | null) ?? st.boundWorktreePath;
        if (wt && existsSync(wt)) {
          const nowHashes = snapshotProtectedHashes(wt);
          const baseHashes = (st.baselineFileHashes as Record<string, string>) ?? {};
          const allKeys = new Set([...Object.keys(baseHashes), ...Object.keys(nowHashes)]);
          const violated: string[] = [];
          for (const k of allKeys) {
            if (baseHashes[k] !== nowHashes[k] && !pathAllowed(k, st.allowedWritePrefixes)) {
              violated.push(k);
            }
          }
          if (violated.length > 0) {
            throw new Error(
              `越权拒绝：检查模式禁止改写正文或大纲原稿，检测到未授权文件变动：${violated.join("、")}`,
            );
          }
        }
        st.checkCompletedAt = "2026-12-16T10:40:00Z";
        savePlan(plan);
        return assembleStatus(plan);
      }
      if (cmd === "research_followup_stop_chain") {
        const plan = listPlans().find((p) => p.reworkId === args.reworkId)!;
        const cs = readReworkChainState(plan.reworkId);
        cs.stopped = true;
        writeReworkChainState(plan.reworkId, cs);
        return assembleStatus(plan);
      }
      return undefined;
    },
  });

  return {
    stub,
    listReworks,
    appendNotesAcceptance() {
      const logPath = join(f2.projectRoot, ".ccode", "acceptance-log.jsonl");
      const prev = existsSync(logPath) ? readFileSync(logPath, "utf8") : "";
      const entry = {
        kind: "pipeline_merge",
        goalName: `${f2.notesWorkspace.name} / ${f2.notesWorkspace.branch}`,
        sceneRef: f2.notesWorkspace.id,
        decidedAt: "2026-12-16T10:25:00Z",
        versionId: "3333333333333333333333333333333333330119",
        reviewedSha: "3333333333333333333333333333333333330119",
        paths: ["notes/index.json", "notes/103-stack-degradation.md"],
      };
      writeDiskLf(logPath, `${prev}${JSON.stringify(entry)}\n`);
    },
    appendUpstreamPapersDuringRun() {
      const incPath = join(f2.projectRoot, "papers", "included.json");
      const arr = JSON.parse(readFileSync(incPath, "utf8")) as Array<Record<string, unknown>>;
      arr.push(
        {
          id: "f5-midrun-201",
          title: "Mid-Run Upstream Catalyst Paper 201",
          doi: "10.1000/f5-midrun-201",
          bibKey: "MidRun2026_201",
          decision: "included",
          pdf: "papers/f5-midrun-201.pdf",
        },
        {
          id: "f5-midrun-202",
          title: "Mid-Run Upstream Catalyst Paper 202",
          doi: "10.1000/f5-midrun-202",
          bibKey: "MidRun2026_202",
          decision: "included",
          pdf: "papers/f5-midrun-202.pdf",
        },
      );
      writeDiskLf(incPath, `${JSON.stringify(arr, null, 2)}\n`);
    },
  };
}

const TAURI_STUB = `
  export async function invoke(cmd, args = {}) {
    if (typeof globalThis.__t17bInvoke === "function") {
      return await globalThis.__t17bInvoke(cmd, args);
    }
    return null;
  }
  export function convertFileSrc(s) { return s; }
  export async function openPath() {}
  export async function openUrl() {}
  export async function revealItemInDir() {}
  export async function listen(event, handler) {
    const map = globalThis.__t17bEventListeners;
    if (map) {
      let set = map.get(event);
      if (!set) { set = new Set(); map.set(event, set); }
      set.add(handler);
      return () => set.delete(handler);
    }
    return () => {};
  }
  export async function emitTo() {}
  const regDrop = async () => () => {};
  export function getCurrentWindow() { return { listen: async () => () => {}, onFocusChanged: async () => () => {} }; }
  export async function currentMonitor() { return null; }
  export function getCurrentWebview() { return { onDragDropEvent: regDrop }; }
  export function getCurrentWebviewWindow() { return { label: "main", listen: async () => () => {}, onFocusChanged: async () => () => {}, onDragDropEvent: regDrop }; }
  export class Channel { constructor() { this.onmessage = () => {}; } }
  export class LogicalPosition { constructor(x, y) { this.x = x; this.y = y; } }
  export class LogicalSize { constructor(width, height) { this.width = width; this.height = height; } }
  export const Menu = { new: async () => ({ popup: async () => {} }) };
  export async function readText() { return ""; }
  export async function writeText() {}
  export async function open() { return null; }
  export async function save() { return null; }
  export async function message() {}
  export async function ask() { return false; }
  export async function confirm() { return false; }
  export async function exit() {}
  export async function relaunch() {}
  export function getVersion() { return Promise.resolve("0.2.3"); }
  export const platform = () => (process.platform === "win32" ? "windows" : "macos");
  export async function check() { return null; }
  export async function isPermissionGranted() { return true; }
  export async function requestPermission() { return "granted"; }
  export async function onAction() { return { unregister: async () => {} }; }
  export async function registerActionTypes() {}
`;

const compiledBundle = await build({
  stdin: {
    contents: `
      export { createElement, act } from "react";
      export { createRoot } from "react-dom/client";
      export { useAppStore } from "./src/store";
      export { default as ChatSurface } from "./src/components/ChatSurface";
      export {
        notifyResearchFollowupChanged,
        validateResearchFollowupAction,
      } from "./src/research-followup";
    `,
    resolveDir: process.cwd(),
    loader: "tsx",
  },
  loader: { ".css": "empty", ".svg": "dataurl", ".png": "dataurl" },
  bundle: true,
  write: false,
  format: "cjs",
  platform: "node",
  jsx: "automatic",
  define: { "import.meta.env.DEV": "false" },
  external: ["react", "react-dom", "react-dom/client", "react/jsx-runtime"],
  logLevel: "silent",
  plugins: [
    {
      name: "t17b-test-boundaries",
      setup(b) {
        b.onResolve({ filter: /\.svg\?raw$/ }, (a) => ({ path: a.path, namespace: "svgraw" }));
        b.onLoad({ filter: /.*/, namespace: "svgraw" }, () => ({
          loader: "js",
          contents: `export default '<svg viewBox="0 0 16 16"></svg>';`,
        }));
        b.onResolve({ filter: /\?(worker|url|raw)$/ }, (a) => ({ path: a.path, namespace: "asseturl" }));
        b.onLoad({ filter: /.*/, namespace: "asseturl" }, () => ({
          loader: "js",
          contents: `export default "data:text/javascript,";`,
        }));
        b.onResolve({ filter: /\/ConfirmDialog$/ }, (a) => ({ path: a.path, namespace: "confirmdlg" }));
        b.onLoad({ filter: /.*/, namespace: "confirmdlg" }, () => ({
          loader: "js",
          contents: `
            export const confirmDialog = async () => true;
            export const alertDialog = async () => {};
            export const confirmDialogOpen = () => false;
            export const ConfirmDialogHost = () => null;
          `,
        }));
        b.onResolve({ filter: /^@tauri-apps\// }, (a) => ({ path: a.path, namespace: "tauri" }));
        b.onLoad({ filter: /.*/, namespace: "tauri" }, () => ({ loader: "js", contents: TAURI_STUB }));
      },
    },
  ],
});

const bundleSource = compiledBundle.outputFiles[0]!.text;
const nodeReq = createRequire(import.meta.url);

function mountUiHarness(
  invokeImpl: (cmd: string, args: Record<string, unknown>) => Promise<unknown> | unknown,
) {
  const dom = new JSDOM(`<!doctype html><html><body><div id="root"></div></body></html>`, {
    url: "http://localhost:17575/",
    pretendToBeVisual: true,
  });
  const w = dom.window;
  const g = globalThis as Record<string, unknown>;
  const saved: Array<[string, PropertyDescriptor | undefined]> = [];
  const eventListeners = new Map<string, Set<(evt: { event: string; payload: unknown }) => void>>();

  class StubDOMMatrix {
    a = 1; b = 0; c = 0; d = 1; e = 0; f = 0;
  }

  Object.defineProperty(w.navigator, "platform", {
    value: process.platform === "win32" ? "Win32" : "MacIntel",
    configurable: true,
  });
  const bindings: Record<string, unknown> = {
    window: w,
    document: w.document,
    navigator: w.navigator,
    HTMLElement: w.HTMLElement,
    HTMLButtonElement: w.HTMLButtonElement,
    HTMLTextAreaElement: w.HTMLTextAreaElement,
    HTMLInputElement: w.HTMLInputElement,
    HTMLSelectElement: w.HTMLSelectElement,
    Node: w.Node,
    Element: w.Element,
    DOMParser: w.DOMParser,
    MutationObserver: w.MutationObserver,
    Event: w.Event,
    KeyboardEvent: w.KeyboardEvent,
    MouseEvent: w.MouseEvent,
    CustomEvent: w.CustomEvent,
    localStorage: w.localStorage,
    sessionStorage: w.sessionStorage,
    getComputedStyle: w.getComputedStyle.bind(w),
    requestAnimationFrame: (cb: FrameRequestCallback) => Number(setTimeout(() => cb(0), 0)),
    cancelAnimationFrame: (id: number) => clearTimeout(id),
    DOMMatrix: StubDOMMatrix,
    IS_REACT_ACT_ENVIRONMENT: true,
    __t17bInvoke: async (cmd: string, args: Record<string, unknown> = {}) => await invokeImpl(cmd, args),
    __t17bEventListeners: eventListeners,
  };
  for (const [k, v] of Object.entries(bindings)) {
    saved.push([k, Object.getOwnPropertyDescriptor(g, k)]);
    Object.defineProperty(g, k, { value: v, configurable: true, writable: true });
  }
  const NoopObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
    takeRecords() { return []; }
  };
  (w as unknown as Record<string, unknown>).ResizeObserver = g.ResizeObserver = NoopObserver;
  (w as unknown as Record<string, unknown>).IntersectionObserver = g.IntersectionObserver = NoopObserver;
  (w as unknown as Record<string, unknown>).DOMMatrix = StubDOMMatrix;
  (w as unknown as Record<string, unknown>).matchMedia = g.matchMedia = () => ({
    matches: false,
    addEventListener() {},
    removeEventListener() {},
    addListener() {},
    removeListener() {},
  });
  w.Element.prototype.scrollTo = () => {};
  w.HTMLElement.prototype.scrollIntoView = () => {};
  w.HTMLElement.prototype.getBoundingClientRect = () =>
    ({ x: 0, y: 0, left: 0, top: 0, right: 1200, bottom: 800, width: 1200, height: 800, toJSON() {} }) as DOMRect;

  const mod = { exports: {} as Record<string, any> };
  new Function("require", "module", "exports", bundleSource)(nodeReq, mod, mod.exports);
  const host = w.document.getElementById("root")!;
  const root = mod.exports.createRoot(host);

  async function flush(turns = 6): Promise<void> {
    for (let i = 0; i < turns; i += 1) {
      await mod.exports.act(async () => {
        await Promise.resolve();
      });
    }
  }

  return {
    host,
    root,
    flush,
    createElement: mod.exports.createElement as typeof import("react").createElement,
    act: mod.exports.act as typeof import("react").act,
    useAppStore: mod.exports.useAppStore as typeof import("../src/store.ts").useAppStore,
    ChatSurface: mod.exports.ChatSurface,
    notifyResearchFollowupChanged: mod.exports.notifyResearchFollowupChanged as (root: string) => void,
    validateResearchFollowupAction: mod.exports
      .validateResearchFollowupAction as typeof import("../src/research-followup.ts").validateResearchFollowupAction,
    async cleanup() {
      await mod.exports.act(async () => root.unmount());
      for (const [k, desc] of saved) {
        if (desc) Object.defineProperty(g, k, desc);
        else Reflect.deleteProperty(g, k);
      }
      dom.window.close();
    },
  };
}

function makeChatSurfaceProps(overrides: Record<string, unknown>) {
  return {
    messages: [],
    state: "idle",
    syncState: "waiting",
    loading: false,
    active: true,
    agentId: "claude-code",
    running: false,
    canResume: false,
    attention: null,
    readOnly: false,
    readonlySupported: true,
    skills: [],
    mcps: [],
    onSend: async () => null,
    onAllowWrite: () => {},
    onOpenTerminal: () => {},
    hooksEnabled: false,
    hasStatusBar: false,
    ...overrides,
  };
}

test("A39：仅批准补读及大纲检查，执行期间更新上游时保留原输入快照并提供继续旧目标/按新版重开，不越权修订全文、不自动保存候选", async () => {
  const f2 = createF2SupplementFixture({ scenario: "a38" });
  f2.adoptSearchCandidate();
  const backend = attachFollowupDiskBackend(f2);
  const ui = mountUiHarness(backend.stub.invoke);

  try {
    const draftShaBefore = sha256Disk(join(f2.projectRoot, "manuscript", "draft.md"));
    const outlineShaBefore = sha256Disk(join(f2.projectRoot, "outline.md"));
    const sessionShaBefore = sha256Disk(f2.cliSessionFilePath);

    const h = ui.createElement;
    await ui.act(async () => {
      ui.root.render(
        h(
          ui.ChatSurface,
          makeChatSurfaceProps({
            cwd: f2.projectRoot,
            tabId: "tab-f5-a39",
            reuseKey: f2.mainRun.reuseKey,
          }),
        ),
      );
    });
    await ui.flush(8);

    const card = ui.host.querySelector('[data-research-impact-card="1"]')!;
    assert.ok(card, "采纳后应展示补料影响清单状态卡");

    // 1. 用户仅批准「补读并复核 2 篇（reread_completed）」与「检查大纲（check_outline）」
    const readAddedBox = card.querySelector<HTMLInputElement>('[data-impact-option="read_added"]')!;
    const rereadCompBox = card.querySelector<HTMLInputElement>('[data-impact-option="reread_completed"]')!;
    const checkOutlineBox = card.querySelector<HTMLInputElement>('[data-impact-option="check_outline"]')!;
    const checkDraftBox = card.querySelector<HTMLInputElement>('[data-impact-option="check_draft_citations"]')!;

    assert.equal(readAddedBox.checked, true);
    assert.equal(rereadCompBox.checked, true);
    assert.equal(checkOutlineBox.checked, false);
    assert.equal(checkDraftBox.checked, false);

    await ui.act(async () => {
      readAddedBox.click(); // 取消「精读新增」
      checkOutlineBox.click(); // 勾选「检查大纲」
    });
    await ui.flush(2);
    assert.equal(readAddedBox.checked, false);
    assert.equal(rereadCompBox.checked, true);
    assert.equal(checkOutlineBox.checked, true);
    assert.equal(checkDraftBox.checked, false);

    // 点击建立跟进链（仅建链，不自动开工或保存候选）
    const createChainBtn = card.querySelector<HTMLButtonElement>('[data-impact-create-chain="1"]')!;
    const impactReads = () => backend.stub.calls.filter((c) => c.cmd === "research_downstream_impact").length;
    const readsBeforeChain = impactReads();
    await ui.act(async () => {
      createChainBtn.click();
    });
    await ui.flush(6);
    // 测试后端建链时自己读 1 次，界面还要再重读 1 次
    assert.ok(impactReads() >= readsBeforeChain + 2, "建链后影响清单重读，和跟进链用同一份范围");

    const reworks = backend.listReworks();
    assert.equal(reworks.length, 1, "只建立 1 张补料跟进单");
    const notesStepName = f2.steps[1]!.name;
    const outlineStepName = f2.steps[2]!.name;
    const draftStepName = f2.steps[3]!.name;
    assert.deepEqual(reworks[0]?.chain, [notesStepName, outlineStepName], "未勾选的综述初稿严禁进入跟进链");

    const panel = card.querySelector('[data-followup-chain-panel="1"]')!;
    assert.ok(panel, "主对话卡片应展开跟进链面板");
    const reworkId = panel.getAttribute("data-followup-rework-id")!;
    assert.equal(
      panel.querySelector(`[data-followup-step="${draftStepName}"]`),
      null,
      "跟进链不得包含未批准的初稿步骤",
    );

    // 第 1 项为 ready，第 2 项「检查大纲」在精读验收前处于 waiting_prev（无开始按钮）
    const step1El = panel.querySelector(`[data-followup-step="${notesStepName}"]`)!;
    const step2El = panel.querySelector(`[data-followup-step="${outlineStepName}"]`)!;
    assert.equal(step1El.getAttribute("data-followup-step-status"), "ready");
    assert.equal(step2El.getAttribute("data-followup-step-status"), "waiting_prev");
    assert.equal(step2El.querySelector(`[data-followup-start-step="${outlineStepName}"]`), null);
    assert.ok(step2El.querySelector(`[data-followup-waiting-prev="${outlineStepName}"]`));

    // 2. 启动第 1 项（补读）：冻结当时上游输入（纳入 119 篇）
    const startStep1Btn = step1El.querySelector<HTMLButtonElement>(
      `[data-followup-start-step="${notesStepName}"]`,
    )!;
    await ui.act(async () => {
      startStep1Btn.click();
    });
    await ui.flush(8);

    assert.equal(
      panel.querySelector(`[data-followup-step="${notesStepName}"]`)?.getAttribute("data-followup-step-status"),
      "running",
    );
    const snapBadge1 = panel.querySelector(`[data-followup-frozen-snapshot="${notesStepName}"]`)!;
    assert.equal(snapBadge1.getAttribute("data-followup-frozen-attempt"), "1");
    assert.match(snapBadge1.textContent ?? "", /papers\/included\.json（119 篇）/);

    const handedOver = panel.querySelector(`[data-followup-dispatched="${notesStepName}"]`)?.textContent ?? "";
    assert.match(handedOver, /指令已放到「.+」的对话里。AI 没有开始的话，去那边点发送/);
    assert.doesNotMatch(handedOver, /已派发/, "只交到对话里，不说成已经发出");

    // 核对派发指令仅覆盖补读的 2 篇（catchUpPrompt），未夹带未勾选的新增文献
    const pendingReq1 = ui.useAppStore.getState().pendingTerminal;
    assert.ok(pendingReq1?.initialPrompt, "应在后台向隔离工作区派发授权指令");
    assert.match(pendingReq1!.initialPrompt!, /HerAbs2025_103/);
    assert.doesNotMatch(pendingReq1!.initialPrompt!, /f2-sup-105/);
    assert.match(pendingReq1!.initialPrompt!, /严禁改写未授权的正文或全文/);

    const vaultSnap1Path = join(
      f2.projectRoot,
      ".ccode",
      "local",
      "followup-snapshots",
      reworkId,
      f2.notesWorkspace.name,
      "attempt-1",
      "files",
      "papers",
      "included.json",
    );
    const wtFrozenPath = join(
      f2.notesWorkspace.worktreePath,
      ".ccode",
      "local",
      "frozen-inputs",
      "papers",
      "included.json",
    );
    const frozenHashAttempt1 = sha256Disk(vaultSnap1Path);
    assert.equal(sha256Disk(wtFrozenPath), frozenHashAttempt1);

    // 3. 执行期间更新项目根上游（新增 2 篇 → 121 篇）
    backend.appendUpstreamPapersDuringRun();
    await ui.act(async () => {
      ui.notifyResearchFollowupChanged(f2.projectRoot);
    });
    await ui.flush(6);

    // 原冻结快照文件在项目快照库与工作区中均 100% 保留未变
    assert.equal(sha256Disk(vaultSnap1Path), frozenHashAttempt1, "上游再变时原输入快照绝不能被静默覆盖");
    assert.equal(sha256Disk(wtFrozenPath), frozenHashAttempt1, "工作区冻结输入绝不能被悄悄替换成新文件");

    const driftBox = panel.querySelector('[data-followup-upstream-drift="1"]')!;
    assert.ok(driftBox, "执行期间上游变化必须展示醒目变更提示");
    assert.equal(driftBox.getAttribute("data-followup-drift-resolution"), "pending_decision");
    assert.match(driftBox.textContent ?? "", /原冻结快照纳入 119 篇 → 当前上游纳入 121 篇/);

    // 3a) 用户点击「继续旧目标」：保留 attempt-1 快照，不重开
    const keepFrozenBtn = driftBox.querySelector<HTMLButtonElement>(
      `[data-followup-keep-frozen="${notesStepName}"]`,
    )!;
    await ui.act(async () => {
      keepFrozenBtn.click();
    });
    await ui.flush(5);
    assert.equal(
      panel.querySelector('[data-followup-upstream-drift="1"]')?.getAttribute("data-followup-drift-resolution"),
      "keep_frozen",
    );
    assert.equal(
      panel.querySelector(`[data-followup-frozen-snapshot="${notesStepName}"]`)?.getAttribute("data-followup-frozen-attempt"),
      "1",
    );
    assert.equal(sha256Disk(wtFrozenPath), frozenHashAttempt1);

    // 3b) 用户也可改选「按新版重开」：attempt-1 历史快照原封不动保留，新建 attempt-2（121 篇）
    const restartLatestBtn = panel.querySelector<HTMLButtonElement>(
      `[data-followup-restart-latest="${notesStepName}"]`,
    )!;
    await ui.act(async () => {
      restartLatestBtn.click();
    });
    await ui.flush(6);
    assert.equal(sha256Disk(vaultSnap1Path), frozenHashAttempt1, "attempt-1 历史快照仍完整保留");
    const snapBadgeAfterRestart = panel.querySelector(
      `[data-followup-frozen-snapshot="${notesStepName}"]`,
    )!;
    assert.equal(snapBadgeAfterRestart.getAttribute("data-followup-frozen-attempt"), "2");
    assert.match(snapBadgeAfterRestart.textContent ?? "", /papers\/included\.json（121 篇）/);
    assert.equal(panel.querySelector('[data-followup-upstream-drift="1"]'), null);

    // 4. 验证绝不自动保存候选：全程 0 次 merge_workspace 调用，且第 2 项在精读验收前仍被门禁拦住
    assert.equal(
      backend.stub.calls.some((c) => c.cmd === "merge_workspace"),
      false,
      "禁止自动合并或保存候选工作区",
    );
    assert.equal(
      panel.querySelector(`[data-followup-step="${outlineStepName}"]`)?.getAttribute("data-followup-step-status"),
      "waiting_prev",
    );

    // 模拟用户正式审阅并采纳第 1 项精读结果 → 第 2 项「检查大纲」解锁为 ready
    backend.appendNotesAcceptance();
    await ui.act(async () => {
      ui.notifyResearchFollowupChanged(f2.projectRoot);
    });
    await ui.flush(6);

    assert.equal(
      panel.querySelector(`[data-followup-step="${notesStepName}"]`)?.getAttribute("data-followup-step-status"),
      "done",
    );
    assert.equal(
      panel.querySelector(`[data-followup-step="${outlineStepName}"]`)?.getAttribute("data-followup-step-status"),
      "ready",
    );

    // 5. 启动第 2 项（检查大纲）并验证越权拒绝（禁止改写初稿全文、禁止改写大纲原稿、禁止外发）
    const startStep2Btn = panel.querySelector<HTMLButtonElement>(
      `[data-followup-start-step="${outlineStepName}"]`,
    )!;
    await ui.act(async () => {
      startStep2Btn.click();
    });
    await ui.flush(8);

    const pendingReq2 = ui.useAppStore.getState().pendingTerminal;
    assert.match(pendingReq2?.initialPrompt ?? "", /仅大纲检查模式（check_only）/);
    assert.match(pendingReq2?.initialPrompt ?? "", /只输出检查结果报告 `outline-check\.md`/);

    const denyDraft = await ui.validateResearchFollowupAction(
      f2.projectRoot,
      reworkId,
      draftStepName,
      "write",
      ["manuscript/draft.md"],
    );
    assert.equal(denyDraft.allowed, false);
    assert.match(denyDraft.reason, /越权拒绝/);

    const denyOutbound = await ui.validateResearchFollowupAction(
      f2.projectRoot,
      reworkId,
      outlineStepName,
      "outbound",
      [],
    );
    assert.equal(denyOutbound.allowed, false);
    assert.match(denyOutbound.reason, /外发/);

    // 模拟工作区内违规篡改了初稿 manuscript/draft.md，点击核验结案必须被拒绝
    const wtDraftFile = join(f2.outlineWorkspace.worktreePath, "manuscript", "draft.md");
    const originalWtDraft = readFileSync(wtDraftFile, "utf8");
    writeDiskLf(wtDraftFile, "# Unauthorized full manuscript rewrite\n");

    const completeCheckBtn = panel.querySelector<HTMLButtonElement>(
      `[data-followup-complete-check="${outlineStepName}"]`,
    )!;
    await ui.act(async () => {
      completeCheckBtn.click();
    });
    await ui.flush(5);

    const errBanner = panel.querySelector('[data-followup-error="1"]')!;
    assert.ok(errBanner, "大纲检查工作区若越权修改了全文，必须拦截并报错");
    assert.match(errBanner.textContent ?? "", /越权拒绝.*manuscript\/draft\.md/);
    assert.equal(
      panel.querySelector(`[data-followup-step="${outlineStepName}"]`)?.getAttribute("data-followup-step-status"),
      "running",
    );

    // 还原未授权改动，仅在工作区写出检查结果报告 outline-check.md，再次核验结案通过
    writeDiskLf(wtDraftFile, originalWtDraft);
    writeDiskLf(
      join(f2.outlineWorkspace.worktreePath, "outline-check.md"),
      "# 大纲检查结果\n\n- 3.2 节失效引用已标记，新增文献覆盖建议已列出。\n",
    );
    await ui.act(async () => {
      completeCheckBtn.click();
    });
    await ui.flush(6);

    assert.equal(panel.getAttribute("data-followup-chain-status"), "done");
    assert.equal(
      panel.querySelector(`[data-followup-step="${outlineStepName}"]`)?.getAttribute("data-followup-step-status"),
      "done",
    );

    // 全程无自动合并候选，项目根初稿、大纲与主对话 CLI 会话文件一字未改
    assert.equal(backend.stub.calls.some((c) => c.cmd === "merge_workspace"), false);
    assert.equal(sha256Disk(join(f2.projectRoot, "manuscript", "draft.md")), draftShaBefore);
    assert.equal(sha256Disk(join(f2.projectRoot, "outline.md")), outlineShaBefore);
    assert.equal(sha256Disk(f2.cliSessionFilePath), sessionShaBefore);
  } finally {
    await ui.cleanup();
    f2.cleanup();
  }
});
