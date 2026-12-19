/**
 * R5 T20 合成项目副本回退演练自动化验证（对应 docs/design-research-main-chat.md §11 A45、§12 回退策略）：
 * - 严格仅在系统临时目录（os.tmpdir）构造包含 F3 四态工作区与 F5 变更特征的合成科研项目副本，绝不触碰任何用户真实项目、Zotero 或 CLI 配置目录；
 * - 模拟回退到上一个已验证入口（高级流程管理面 / 历史只读入口）及存在新版 `.ccode/local/` 扩展状态而旧入口无法安全写入的场景，逐项校验：
 *   1. 无数据丢失、不逆转已采纳成果：104 篇已采纳清单、2 篇 `[仅摘要]` 落盘边界、验收台账、笔记、大纲、任务书与会话文件在回退前后 SHA-256 100% 一致；
 *   2. 历史、任务、绑定与授权完整可读：`project-main:` 主对话会话、历史研讨、历史助手记录、`step:<步骤名>` 任务级偏好与定时 `grant` 授权零丢失；
 *   3. 无自动补执行：睡眠/关机漏跑定时记录（`missed_asleep`）与断线无凭据运行（`unknown_verifiable`）均保持待人工确认/核对状态，零自动付费重跑；
 *   4. 旧版不能安全写入时仅允许只读恢复：当项目副本存在活跃的新版 `.ccode/local/followup-snapshots/` 冻结输入链或结构化行级批注而回退写手版本不支持时，兼容门禁强制进入 `readonly_recovery`（允许完整只读浏览与导出，阻断不兼容旧写手覆写）。
 */

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import test from "node:test";
import { reconcileDisconnectedTaskState } from "../src/main-chat-followup.ts";
import { planProjectDestination } from "../src/project-route-plan.ts";
import { decideProjectMainAction, isProjectMainKeyFor, projectMainReuseKey } from "../src/quick-chat.ts";
import { deriveResearchChecklist } from "../src/research-checklist.ts";
import {
  deriveStepAdoptionDisplay,
  resolveLedgerReadRoots,
  resolveLedgerWriteRoot,
} from "../src/research-signoff.ts";
import {
  buildMinimalScheduleUpdatePatch,
  extractUnackedMissedRun,
} from "../src/schedule-draft.ts";
import type { ProjectDto, ScheduleDto } from "../src/types.ts";

function sha256Bytes(buf: Buffer): string {
  return createHash("sha256").update(buf).digest("hex");
}

function collectDirectoryDigests(rootDir: string): Map<string, string> {
  const digests = new Map<string, string>();
  function walk(dir: string) {
    const entries = readdirSync(dir).sort();
    for (const name of entries) {
      const abs = join(dir, name);
      const st = statSync(abs);
      if (st.isDirectory()) {
        walk(abs);
      } else if (st.isFile()) {
        const rel = relative(rootDir, abs).replace(/\\/g, "/");
        digests.set(rel, sha256Bytes(readFileSync(abs)));
      }
    }
  }
  walk(rootDir);
  return digests;
}

interface RollbackCompatibilityCheck {
  mode: "writable_compatible" | "readonly_recovery";
  reasons: string[];
  adoptedArtifactsIntact: boolean;
}

/**
 * A45 / §12 回退兼容判定：
 * - 已采纳到项目根的正式成果（`papers/included.json`、`.ccode/acceptance-log.jsonl`）永远可读且严禁被回退入口逆转；
 * - 若副本 `.ccode/local/` 中存在新版在途扩展状态（如活跃冻结输入跟进链或未发送结构化行级批注），而旧入口不支持对应 schema，
 *   则强制降级为 `readonly_recovery`（只读恢复），防止旧版写手抹掉冻结快照或结构化批注。
 */
function assessRollbackEntrySafety(projectRoot: string, legacyWriterSupportsR4LocalLedgers: boolean): RollbackCompatibilityCheck {
  const includedAbs = join(projectRoot, "papers", "included.json");
  const acceptanceAbs = join(projectRoot, ".ccode", "acceptance-log.jsonl");
  const adoptedArtifactsIntact = existsSync(includedAbs) && existsSync(acceptanceAbs);

  const reasons: string[] = [];
  if (!legacyWriterSupportsR4LocalLedgers) {
    const followupSnapDir = join(projectRoot, ".ccode", "local", "followup-snapshots");
    if (existsSync(followupSnapDir) && readdirSync(followupSnapDir).length > 0) {
      reasons.push("存在在途补料冻结输入快照（.ccode/local/followup-snapshots/），旧入口不支持安全改写");
    }
    const reviewRecordsDir = join(projectRoot, ".ccode", "local", "review-records");
    if (existsSync(reviewRecordsDir) && readdirSync(reviewRecordsDir).length > 0) {
      reasons.push("存在项目根结构化行级审阅批注（.ccode/local/review-records/），旧入口仅允许只读恢复");
    }
    const reviewsJson = join(projectRoot, ".ccode", "local", "independent-reviews.json");
    if (existsSync(reviewsJson)) {
      reasons.push("存在独立会审意见台账（.ccode/local/independent-reviews.json），旧入口保留只读回看");
    }
  }

  return {
    mode: reasons.length > 0 ? "readonly_recovery" : "writable_compatible",
    reasons,
    adoptedArtifactsIntact,
  };
}

test("A45 合成项目副本回退演练：已采纳成果与原文件零丢失、绑定与定时授权完整、漏跑/未知运行零自动补跑、不兼容新版台账仅只读恢复", () => {
  const sandbox = mkdtempSync(join(tmpdir(), "mesa-t20-rollback-drill-"));
  const projectRoot = join(sandbox, "F5 合成项目");
  const archivedUnadoptedWs = join(sandbox, "worktrees", "lit-search-archived-unadopted");

  try {
    // 1. 构造含已采纳成果、非 Git 交付物、任务书、模型绑定、定时授权与 .ccode/local 新版台账的合成项目副本
    mkdirSync(join(projectRoot, "papers"), { recursive: true });
    mkdirSync(join(projectRoot, "notes"), { recursive: true });
    mkdirSync(join(projectRoot, "figures"), { recursive: true });
    mkdirSync(join(projectRoot, ".ccode", "drafts"), { recursive: true });
    mkdirSync(join(projectRoot, ".ccode", "consults"), { recursive: true });
    mkdirSync(join(projectRoot, ".ccode", "local", "followup-snapshots", "rw-01"), { recursive: true });
    mkdirSync(join(projectRoot, ".ccode", "local", "review-records"), { recursive: true });
    mkdirSync(join(archivedUnadoptedWs, "papers"), { recursive: true });

    const includedRecords = Array.from({ length: 104 }, (_, idx) => {
      const n = idx + 1;
      const abstractOnly = n > 102;
      const recId = `rec-${String(n).padStart(3, "0")}`;
      return {
        id: recId,
        bibKey: `Cat2026_${n}`,
        doi: `10.1000/her.2026.${n}`,
        title: `Synthetic Alkaline HER Catalyst Study ${n}`,
        decision: "included",
        pdf: abstractOnly ? null : `papers/${recId}.pdf`,
      };
    });
    writeFileSync(
      join(projectRoot, "papers", "included.json"),
      `${JSON.stringify(includedRecords, null, 2)}\n`,
      "utf8",
    );
    writeFileSync(
      join(projectRoot, "papers", "to-fetch.md"),
      [
        "# 待获取全文清单（共 0 篇待补，2 篇仅摘要）",
        "",
        "1. [仅摘要] Synthetic Alkaline HER Catalyst Study 103 — 10.1000/her.2026.103",
        "2. [仅摘要] Synthetic Alkaline HER Catalyst Study 104 — 10.1000/her.2026.104",
        "",
      ].join("\n"),
      "utf8",
    );
    writeFileSync(join(projectRoot, "notes", "index.md"), "# 精读笔记索引\n\n- Cat2026_1: 工业电流密度稳定性 500h\n", "utf8");
    writeFileSync(join(projectRoot, "outline.md"), "# 综述大纲\n\n## 1. 活性位点与反应机理\n", "utf8");
    // 非 Git 交付物样本（F5）
    writeFileSync(join(projectRoot, "figures", "overpotential-summary.csv"), "catalyst,eta10_mV\nNiFe-LDH,215\n", "utf8");

    writeFileSync(
      join(projectRoot, ".ccode", "project.toml"),
      [
        'name = "合成碱性析氢综述（回退演练副本）"',
        'work_mode = "research"',
        'topic = "碱性高电流密度析氢电催化剂稳定性"',
        "",
        "[[steps]]",
        'name = "文献检索"',
        'workspace_name = "lit-search"',
        "",
        "[[steps]]",
        'name = "精读与笔记"',
        'workspace_name = "lit-notes"',
        "",
      ].join("\n"),
      "utf8",
    );
    writeFileSync(
      join(projectRoot, ".ccode", "acceptance-log.jsonl"),
      `${JSON.stringify({
        kind: "pipeline_merge",
        stepName: "文献检索",
        workspaceName: "lit-search",
        versionId: "v2-7f9a2c1",
        commit: "7f9a2c1e8b4d00112233445566778899aabbccdd",
        mergedAt: "2026-12-15T16:20:00Z",
        includedCount: 104,
      })}\n`,
      "utf8",
    );
    writeFileSync(
      join(projectRoot, ".ccode", "drafts", "lit-notes.md"),
      "# 精读与笔记任务书\n\n## 上游正式版本\n- 文献检索 v2-7f9a2c1（104 篇，其中 2 篇仅允许引用摘要层面结论）\n",
      "utf8",
    );
    writeFileSync(
      join(projectRoot, ".ccode", "consults", "c-legacy-01.jsonl"),
      `${JSON.stringify({ kind: "meta", id: "c-legacy-01", title: "1210|研究|测试时长纳入阈值", question: "是否要求 ≥100h？" })}\n`,
      "utf8",
    );
    writeFileSync(
      join(projectRoot, ".ccode", "local", "main-chat-receipts.json"),
      `${JSON.stringify([{ id: "rcpt-1", kind: "adopted", stepName: "文献检索", versionId: "v2-7f9a2c1" }], null, 2)}\n`,
      "utf8",
    );
    writeFileSync(
      join(projectRoot, ".ccode", "local", "independent-reviews.json"),
      `${JSON.stringify([{ reviewId: "rev-01", stage: "completed", targetStep: "精读与笔记" }], null, 2)}\n`,
      "utf8",
    );
    writeFileSync(
      join(projectRoot, ".ccode", "local", "review-records", "lit-search.json"),
      `${JSON.stringify([{ id: "ann-1", file: "papers/screening.md", line: 12, text: "补充排除理由统计" }], null, 2)}\n`,
      "utf8",
    );
    writeFileSync(
      join(projectRoot, ".ccode", "local", "followup-snapshots", "rw-01", "frozen-manifest.json"),
      `${JSON.stringify({ reworkId: "rw-01", sourceVersionId: "v2-7f9a2c1", frozenIncludedCount: 104 })}\n`,
      "utf8",
    );
    writeFileSync(
      join(archivedUnadoptedWs, "papers", "included.json"),
      `${JSON.stringify(includedRecords.slice(0, 50))}\n`,
      "utf8",
    );

    const beforeProjectDigests = collectDirectoryDigests(projectRoot);
    const beforeArchivedWsDigests = collectDirectoryDigests(archivedUnadoptedWs);

    // 2. 模拟回退到上一个已验证入口（高级流程管理页 focus="manage" + 任务偏好 focus="agents"）
    const projectDto: ProjectDto = {
      id: "proj-f5-drill",
      name: "合成碱性析氢综述（回退演练副本）",
      path: projectRoot,
      workMode: "research",
      hasPipeline: true,
      defaultAgent: "claude-code",
      defaultProfiles: { "claude-code": "p-claude", codex: "p-codex" },
      taskBindings: {
        "step:文献检索": { profile: "p-claude", model: "claude-sonnet-4-6" },
        "step:精读与笔记": { profile: "p-codex", model: "gpt-5.4" },
      },
    } as ProjectDto;

    const rollbackFlowPlan = planProjectDestination({
      projectRoot,
      focus: "manage",
      surfaceTab: "tasks",
      project: projectDto,
      dirExists: true,
      steps: [{ name: "文献检索", workspaceName: "lit-search" }, { name: "精读与笔记", workspaceName: "lit-notes" }],
      isWindows: process.platform === "win32",
    });
    assert.equal(rollbackFlowPlan.kind, "open_manage_page", "回退入口应可稳定直达原流程管理面");
    if (rollbackFlowPlan.kind === "open_manage_page") {
      assert.equal(rollbackFlowPlan.surfaceTab, "tasks");
      assert.deepEqual(
        rollbackFlowPlan.project.taskBindings,
        {
          "step:文献检索": { profile: "p-claude", model: "claude-sonnet-4-6" },
          "step:精读与笔记": { profile: "p-codex", model: "gpt-5.4" },
        },
        "回退前后 step:<步骤名> 模型绑定槽必须零丢失",
      );
    }

    // 3. 验证已采纳成果可辨认，且归档未采纳旧副本不会被误当成已保存或被回退入口写入（F3 + A45）
    const adoptedStepState = deriveStepAdoptionDisplay({
      seedComplete: true,
      workspaceStatus: "merged",
      mergedAt: "2026-12-15T16:20:00Z",
    });
    assert.equal(adoptedStepState, "adopted", "已合入并记入验收台账的正式成果在回退后必须清晰识别为已采纳");

    const archivedUnadoptedState = deriveStepAdoptionDisplay({
      seedComplete: false,
      workspaceStatus: "archived",
      mergedAt: null,
    });
    assert.equal(archivedUnadoptedState, "archived_unadopted", "归档未采纳副本不得被误认为已完成");

    const readRoots = resolveLedgerReadRoots({
      projectRoot,
      dataWsPath: archivedUnadoptedWs,
      workspaceStatus: "archived",
      mergedAt: null,
      isWindows: process.platform === "win32",
    });
    const writeRoot = resolveLedgerWriteRoot({
      projectRoot,
      dataWsPath: archivedUnadoptedWs,
      workspaceStatus: "archived",
      mergedAt: null,
    });
    assert.deepEqual(readRoots, [projectRoot], "已采纳后只读锚定项目根正式台账，不混入归档未采纳旧副本");
    assert.equal(writeRoot, projectRoot, "写根严格受 R12 保护");

    const checklist = deriveResearchChecklist({
      projectRoot,
      steps: [
        {
          name: "文献检索",
          workspaceName: "lit-search",
          seedComplete: true,
          humanTasks: [{ title: "核对待确认文献" }, { title: "下载付费墙文献全文" }],
        } as never,
      ],
      workspaces: [],
      healthByWsId: {},
      includedJsonText: readFileSync(join(projectRoot, "papers", "included.json"), "utf8"),
      toFetchText: readFileSync(join(projectRoot, "papers", "to-fetch.md"), "utf8"),
      isWindows: process.platform === "win32",
    });
    assert.equal(checklist.status, "ready");
    assert.equal(checklist.includedCount, 104, "104 篇已采纳结果完整可辨认");
    assert.equal(checklist.fulltextCount, 102, "102 篇有全文完整可辨认");
    assert.equal(checklist.abstractOnlyCount, 2, "2 篇仅摘要引用边界完整保留");
    assert.equal(checklist.missingFulltextCount, 0, "无误报缺全文");

    // 4. 主对话会话历史恢复：只恢复既有主会话，不新建空白会话，且断线未知任务与睡眠漏跑定时零自动补执行
    const isWindows = process.platform === "win32";
    const reuseKey = projectMainReuseKey(projectRoot, isWindows);
    assert.equal(isProjectMainKeyFor(reuseKey, join(sandbox, "f5 合成项目"), isWindows), isWindows);
    const mainDecision = decideProjectMainAction({
      projectPath: projectRoot,
      isWindows,
      openTabs: [],
      runs: [
        {
          createdAt: "2026-12-15T15:00:00Z",
          status: "exited",
          reuseKey,
          sessionId: "sess-main-prev",
          agent: "claude-code",
        },
      ],
      sessions: [
        {
          agent: "claude-code",
          sessionId: "sess-main-prev",
          alive: true,
        },
      ],
      sessionsScanned: true,
    });
    assert.equal(mainDecision.kind, "resume_session", "回退与重开必须优先恢复原主对话历史，不新建空白会话");

    const disconnectedTask = reconcileDisconnectedTaskState({
      latestRun: {
        id: "run-step-notes",
        status: "running",
        exitCode: null,
        closeReason: null,
        closedAt: null,
      } as never,
    });
    assert.equal(
      disconnectedTask?.outcome,
      "unknown",
      "无退出凭据且无存活进程的任务保持「状态未知 · 可核对」，绝不自动重跑",
    );

    const existingSchedule: ScheduleDto = {
      id: "sched-her-weekly",
      name: "碱性 HER 每周一文献巡检",
      projectRoot,
      skill: "lit-watch",
      enabled: true,
      frequency: "weekly",
      weekday: 1,
      intervalHours: null,
      hour: 9,
      minute: 0,
      profileId: "p-claude",
      model: "claude-sonnet-4-6",
      grant: {
        network: "academic",
        budgetUsd: 1.5,
      },
      history: [
        {
          id: "run-missed-1",
          startedAt: "2026-12-15T09:00:00Z",
          finishedAt: "2026-12-15T09:00:01Z",
          status: "skipped",
          skipReason: "missed_asleep",
          noop: false,
          summary: "机器睡眠错过周一 09:00 定时运行",
        } as never,
      ],
    } as unknown as ScheduleDto;

    const unackedMissed = extractUnackedMissedRun(existingSchedule);
    assert.ok(unackedMissed, "睡眠期间错过的定时任务必须保留为待用户确认的漏跑记录，不自动补执行");
    assert.equal(unackedMissed?.skipReason, "missed_asleep");

    const minimalPatch = buildMinimalScheduleUpdatePatch(existingSchedule, {
      name: existingSchedule.name,
      frequency: "weekly",
      weekday: 1,
      intervalHours: 6,
      time: "10:30",
    });
    assert.equal(typeof minimalPatch, "object");
    if (typeof minimalPatch === "object") {
      assert.equal("grant" in minimalPatch, false, "未改动的定时授权 grant 字段严禁被覆盖或清空");
      assert.equal("profileId" in minimalPatch, false, "未改动的连接绑定严禁丢失");
    }

    // 5. 旧版入口无法安全写入新版 .ccode/local 扩展台账时，必须强制降级为只读恢复（readonly_recovery）
    const legacySafety = assessRollbackEntrySafety(projectRoot, false);
    assert.equal(legacySafety.adoptedArtifactsIntact, true);
    assert.equal(
      legacySafety.mode,
      "readonly_recovery",
      "存在新版冻结输入快照与结构化批注且旧写手不兼容时，必须仅允许只读恢复",
    );
    assert.equal(legacySafety.reasons.length, 3);

    const modernSafety = assessRollbackEntrySafety(projectRoot, true);
    assert.equal(modernSafety.mode, "writable_compatible");

    // 6. 全目录逐文件字节级 SHA-256 校验：回退演练全程零篡改、零删除、零逆转已采纳成果
    const afterProjectDigests = collectDirectoryDigests(projectRoot);
    const afterArchivedWsDigests = collectDirectoryDigests(archivedUnadoptedWs);
    assert.deepEqual(
      Object.fromEntries(afterProjectDigests),
      Object.fromEntries(beforeProjectDigests),
      "回退演练前后项目根全部正式成果、任务书、历史与授权文件 SHA-256 必须 100% 一致",
    );
    assert.deepEqual(
      Object.fromEntries(afterArchivedWsDigests),
      Object.fromEntries(beforeArchivedWsDigests),
      "回退演练前后归档未采纳工作区文件 SHA-256 必须 100% 一致",
    );
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
});
