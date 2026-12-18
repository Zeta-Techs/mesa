import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, relative, sep } from "node:path";
import test from "node:test";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import { autoCollabMaterialKey, evaluateBoundedAutoDispatch, type ProjectAutoCollabState } from "../src/bounded-auto-collab.ts";
import { buildEditableReviewProposal } from "../src/main-chat-review-proposal.ts";
import { buildIndependentReviewSeed } from "../src/independent-review-seed.ts";
import { planProjectDestination } from "../src/project-route-plan.ts";
import { projectSurfaceTabsForMode, readProjectSurfaceTab } from "../src/project-surface.ts";
import { buildReviewLaunchApprovalFromProposal, createReviewLaunchCoordinator } from "../src/review-launch-guard.ts";
import type { ProjectDto } from "../src/types.ts";
import { buildJointDeliveryReport, evaluateUpgradeRecovery, type DeliveryEvidence } from "./joint-delivery-evidence.ts";

const isWindows = process.platform === "win32";

function write(path: string, content: string | Buffer) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

function git(root: string, ...args: string[]) {
  return execFileSync("git", ["-C", root, "-c", "core.autocrlf=false", "-c", "commit.gpgSign=false",
    "-c", "user.name=Mesa Fixture", "-c", "user.email=fixture@example.invalid", ...args], { encoding: "utf8" }).trim();
}

function inventory(root: string) {
  const files = new Map<string, string>();
  const directories: string[] = [];
  function scan(directory: string) {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      const rel = relative(root, path).split(sep).join("/");
      if (entry.isDirectory()) { directories.push(rel); scan(path); }
      if (entry.isFile()) files.set(rel, sha(readFileSync(path)));
    }
  }
  scan(root);
  return { files, directories };
}

const sha = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");
const fingerprint = (state: ReturnType<typeof inventory>) => sha(JSON.stringify([...state.files].sort()));

function fixture(root: string) {
  const research = join(root, "review");
  const coding = join(root, "coding");
  const office = join(root, "office");
  const outline = "# 电催化综述\n## 证据范围\n按实验条件分别描述。\n";
  write(join(research, "outline.md"), outline);
  write(join(research, "manuscript/draft.md"), "# 条件不同的 A/B\n两组报告不能单因素归因。\n");
  write(join(research, ".gitignore"), "papers/\nfigures/\n.ccode/local/\n.ccode/drafts/\n");
  write(join(research, ".ccode/project.toml"), 'name = "电催化综述"\nwork_mode = "research"\n');
  git(research, "init", "-q");
  git(research, "add", "outline.md", "manuscript/draft.md", ".ccode/project.toml", ".gitignore");
  git(research, "-c", "core.hooksPath=.", "commit", "--no-verify", "-qm", "V40 baseline");
  write(join(research, "papers/included.json"), JSON.stringify([{ id: "A", decision: "included" }, { id: "B", decision: "included" }]));
  write(join(research, "figures/conditions.csv"), "study,current_density,time\nA,10,100\nB,100,20\n");
  write(join(research, ".ccode/drafts/outline.md"), "# 待发大纲任务书\n保留 A/B 条件与出处。\n");
  write(join(research, ".ccode/acceptance-log.jsonl"), JSON.stringify({ kind: "pipeline_merge", stepName: "大纲", commit: git(research, "rev-parse", "HEAD") }) + "\n");
  write(join(research, ".ccode/consults/old.jsonl"), JSON.stringify({ id: "old", question: "这两组能否比较？" }) + "\n");
  write(join(research, ".ccode/assistant-history/old.jsonl"), JSON.stringify({ role: "assistant", text: "上次定位到了大纲第三行。" }) + "\n");
  const material = { path: "outline.md", range: "1-3", approvedVersion: sha(outline), approvedSha256: sha(outline) };
  const grant: ProjectAutoCollabState = { mode: "bounded_auto", authorization: {
    authorizationId: "grant-40", selectedSeats: ["evidence"], connections: [
      { seatId: "evidence", profileId: "text-connection", agentId: "codex", model: "gpt-5.4", official: false, quotedUsdPerCall: 0.04 },
    ],
    readableMaterials: [autoCollabMaterialKey(material)], materials: [material], maxCalls: 1, maxRounds: 1,
    budgetUsd: 0.1, expiresAt: "2099-12-01T00:00:00Z", allowedPurpose: "单席原文核查", source: "合成项目的作者授权",
    usedCalls: 0, spentUsd: 0, reservedUsd: 0, revoked: false,
  }, activities: [] };
  write(join(research, ".ccode/local/auto-collab.json"), JSON.stringify(grant));
  write(join(coding, ".ccode/project.toml"), 'name = "编程副本"\nwork_mode = "coding"\n');
  write(join(coding, "src/main.ts"), 'export const version = "r40";\n');
  write(join(office, ".ccode/project.toml"), 'name = "办公副本"\nwork_mode = "office"\n');
  write(join(office, "tasks/agenda.md"), "# 会议议程\n- 待确认条件\n");
  return { research, coding, office };
}

const updater = await build({
  stdin: {
    contents: `export { startAppUpdateInstall, getAppUpdateInstallError } from "./src/app-update-install";
      export { useAppStore } from "./src/store";`,
    resolveDir: process.cwd(), loader: "ts",
  },
  bundle: true, write: false, platform: "node", format: "cjs", jsx: "automatic",
  external: ["react", "react-dom", "react-dom/client", "react/jsx-runtime"],
  loader: { ".css": "empty", ".svg": "dataurl", ".png": "dataurl" },
  define: { "import.meta.env.DEV": "false" },
  plugins: [{
    name: "r40-platform-boundaries",
    setup(builder) {
      builder.onResolve({ filter: /\?(worker|url|raw)$/ }, (file) => ({ path: file.path, namespace: "asset" }));
      builder.onLoad({ filter: /.*/, namespace: "asset" }, () => ({ contents: 'export default "";' }));
      builder.onResolve({ filter: /^@tauri-apps\/plugin-process$/ }, (file) => ({ path: file.path, namespace: "restart" }));
      builder.onLoad({ filter: /.*/, namespace: "restart" }, () => ({
        contents: 'export async function relaunch() { throw new Error("演练中不允许重启真实应用"); } export async function exit() {}',
      }));
    },
  }],
});

async function runUpdater(sandbox: string, workRoot: string) {
  const dom = new JSDOM("<main></main>", { url: "http://localhost/" });
  const w = dom.window;
  const definitions = { window: w, document: w.document, navigator: w.navigator, localStorage: w.localStorage, CustomEvent: w.CustomEvent };
  const saved = Object.entries(definitions).map(([name, value]) => {
    const previous = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
    return [name, previous] as const;
  });
  const job = join(sandbox, "running-host-job.json");
  const advanced = join(sandbox, "downloaded-update");
  const commands: string[] = [];
  let installCount = 0;
  Object.assign(w, { __TAURI_INTERNALS__: {
    invoke: async (command: string) => {
      commands.push(command);
      if (command === "host_job_update_block_reason") return existsSync(job) ? JSON.parse(readFileSync(job, "utf8")).label : null;
      if (command === "active_background_runs") return [];
      return null;
    },
  } });
  const mod = { exports: {} as Record<string, any> };
  new Function("require", "module", "exports", updater.outputFiles[0]!.text)(createRequire(import.meta.url), mod, mod.exports);
  try {
    const { useAppStore, startAppUpdateInstall, getAppUpdateInstallError } = mod.exports;
    const update = {
      version: "0.2.4-drill",
      async download() {
        write(advanced, "updater package for drill");
        write(job, JSON.stringify({ label: "下载期间新启动的全文归档", projectRoot: workRoot, status: "running" }));
      },
      async install() { installCount += 1; },
    };
    useAppStore.setState({ appUpdate: update });
    await startAppUpdateInstall();
    assert.equal(installCount, 0);
    assert.equal(getAppUpdateInstallError(), null);
    assert.deepEqual(commands.filter((command) => command === "host_job_update_block_reason"), ["host_job_update_block_reason", "host_job_update_block_reason"]);
    assert.ok(!commands.includes("prepare_app_exit"));
    assert.ok(existsSync(advanced));

    rmSync(job);
    useAppStore.setState({ appUpdate: {
      ...update,
      async download() { assert.ok(existsSync(advanced)); },
      async install() {
        installCount += 1;
        write(join(sandbox, "app/version"), "0.2.4-partial");
        throw new Error("演练注入安装中断");
      },
    } });
    await startAppUpdateInstall();
    assert.equal(installCount, 1);
    assert.ok(commands.includes("prepare_app_exit"));
    assert.ok(commands.includes("host_job_finish_update"));
    assert.ok(!commands.includes("release_single_instance"));
    assert.match(getAppUpdateInstallError(), /演练注入安装中断/);
  } finally {
    w.close();
    for (const [name, previous] of saved) {
      if (previous) Object.defineProperty(globalThis, name, previous);
      else Reflect.deleteProperty(globalThis, name);
    }
  }
}

function findLegacyLinks(projects: ReturnType<typeof fixture>) {
  const research = { id: "r40-research", name: "综述", workMode: "research", path: projects.research } as ProjectDto;
  const file = join(research.path, "outline.md");
  const request = { projectRoot: research.path, project: research, dirExists: existsSync(research.path), isWindows };
  const oldTab = { getItem: () => "files" };
  assert.equal(readProjectSurfaceTab(research.path, oldTab, research.workMode), "tasks");
  const oldFile = planProjectDestination({ ...request, focus: "files", filePath: file, fileLine: 3 });
  assert.equal(oldFile.kind, "open_main_chat");
  assert.equal(oldFile.rightPaneModule, "files");
  assert.equal(oldFile.previewFile?.line, 3);
  assert.ok(readFileSync(oldFile.previewFile!.path, "utf8").includes("按实验条件"));

  const consultation = JSON.parse(readFileSync(join(research.path, ".ccode/consults/old.jsonl"), "utf8"));
  const seed = buildIndependentReviewSeed({
    projectRoot: research.path, question: consultation.question, materials: [{ path: file, range: "3" }], isWindows,
  });
  assert.equal(seed.projectRoot, research.path);
  assert.deepEqual(seed.sharedFiles, ["outline.md"]);
  assert.equal(seed.question, consultation.question);
  assert.equal(planProjectDestination({ ...request, focus: "main" }).project.path, research.path);
  assert.match(readFileSync(join(research.path, ".ccode/assistant-history/old.jsonl"), "utf8"), /上次定位到了大纲第三行/);
  const { mode, authorization } = JSON.parse(readFileSync(join(research.path, ".ccode/local/auto-collab.json"), "utf8")) as ProjectAutoCollabState;
  assert.ok(authorization);
  assert.equal(authorization.materials[0].approvedSha256, sha(readFileSync(file)));
  const grant = evaluateBoundedAutoDispatch({
    mode, authorization, requestedSeats: authorization.selectedSeats,
    requestedMaterials: authorization.readableMaterials, requestedProfileIds: authorization.connections.map((connection) => connection.profileId),
    requestedCalls: 1, requestedRound: 1, purpose: authorization.allowedPurpose, now: "2026-12-17T00:00:00Z",
  });
  assert.equal(grant.allowed, true);
  const missing = join(dirname(research.path), "removed-name");
  assert.equal(planProjectDestination({ projectRoot: missing, focus: "files", project: null, dirExists: existsSync(missing), isWindows }).kind, "missing_project");
  assert.equal(existsSync(missing), false);

  for (const [mode, path] of [["coding", projects.coding], ["office", projects.office]] as const) {
    const project = { ...research, id: mode, workMode: mode, path };
    const route = planProjectDestination({ projectRoot: path, project, dirExists: existsSync(path), focus: "goal", taskId: mode });
    assert.equal(route.kind, "open_manage_page");
    assert.equal(route.taskId, mode);
    assert.ok(projectSurfaceTabsForMode(mode).includes("files"));
    assert.equal(readProjectSurfaceTab(path, oldTab, mode), "files");
  }
}

function claimOperation(projectRoot: string, ledger: string) {
  const outlineVersion = sha(readFileSync(join(projectRoot, "outline.md")));
  const proposal = buildEditableReviewProposal({
    proposalId: "r40-twin-endpoints", provenance: "local_verification_anomaly", originConversationId: "review-main", originTurnId: "revision-1",
    question: "是否已按原文条件限定？", reason: "交付前核对",
    materials: [{ id: "outline", path: "outline.md", range: "1-3", version: outlineVersion, selected: true }],
    seats: [
      { id: "evidence", role: "source-check", alias: "证据席", profileId: "a", agentId: "codex", model: "gpt-5.4", canReadWholeProject: false, supportsExcerptIsolation: true, estimatedCallUsd: 0.02 },
      { id: "argument", role: "reasoning-review", alias: "论证席", profileId: "b", agentId: "claude-code", model: "claude-sonnet", canReadWholeProject: false, supportsExcerptIsolation: true, estimatedCallUsd: 0.03 },
    ],
  });
  const coordinator = createReviewLaunchCoordinator();
  const approve = (source: "desktop" | "phone") => buildReviewLaunchApprovalFromProposal(proposal, { projectRoot, source });
  const record = { persistAssociation: (association: unknown) => write(ledger, JSON.stringify(association)) };
  const desktop = coordinator.submitApproval(approve("desktop"), record);
  const phone = coordinator.submitApproval(approve("phone"), record);
  assert.equal(desktop.acquired, true);
  assert.equal(phone.code, "already_claimed");
  assert.equal(phone.association?.operationId, desktop.association?.operationId);
  const saved = JSON.parse(readFileSync(ledger, "utf8"));
  assert.equal(saved.operationId, desktop.association?.operationId);
  return coordinator.lookupAssociations({ projectRoot, operationId: saved.operationId }).length;
}

test("R40 V40A/V40B 升级中断和回退重读同一份临时科研及非科研项目副本", async (t) => {
  const sandbox = mkdtempSync(join(tmpdir(), "mesa-r40-"));
  t.after(() => rmSync(sandbox, { recursive: true, force: true }));
  const original = join(sandbox, "confirmed-projects");
  const source = fixture(original);
  const baseline = inventory(original);
  const work = join(sandbox, "upgrade-projects");
  cpSync(original, work, { recursive: true });
  const copies = { research: join(work, "review"), coding: join(work, "coding"), office: join(work, "office") };
  const before = inventory(work);
  assert.deepEqual(before, baseline);
  assert.equal(git(copies.research, "log", "-1", "--format=%s"), "V40 baseline");
  assert.equal(git(copies.research, "ls-files", "papers/included.json"), "");
  assert.ok(existsSync(join(copies.research, "papers/included.json")));

  findLegacyLinks(source);
  findLegacyLinks(copies);
  assert.deepEqual(inventory(work), before);
  const operationLedger = join(sandbox, "upgrade-operations.json");
  const executionCount = claimOperation(copies.research, operationLedger);
  assert.equal(executionCount, 1);

  write(join(sandbox, "rollback/version"), "0.2.3-drill");
  write(join(sandbox, "app/version"), "0.2.3-drill");
  await runUpdater(sandbox, copies.research);
  assert.equal(readFileSync(join(sandbox, "app/version"), "utf8"), "0.2.4-partial");
  const afterInterrupted = inventory(work);
  assert.deepEqual(afterInterrupted, before);
  const rollback = join(sandbox, "rollback/version");
  renameSync(join(sandbox, "app/version"), join(sandbox, "app/interrupted-version"));
  cpSync(rollback, join(sandbox, "app/version"));
  assert.equal(readFileSync(join(sandbox, "app/version"), "utf8"), "0.2.3-drill");
  findLegacyLinks(copies);
  const restored = inventory(work);
  assert.deepEqual(restored, before);
  const observations = {
    projectId: copies.research,
    oldVersion: readFileSync(rollback, "utf8"), newVersion: "0.2.4-drill",
    oldLinkAddressable: existsSync(join(source.research, "outline.md")),
    newLinkAddressable: existsSync(join(copies.research, "outline.md")),
    sourceHash: fingerprint(before), restoredHash: fingerprint(restored),
    unauthorizedWriteCount: [...restored.files].filter(([path, hash]) => before.files.get(path) !== hash).length,
    executionCount, rollbackAvailable: existsSync(rollback), projectRecoverable: restored.files.size > 0,
    nonResearchPathCovered: restored.files.has("coding/src/main.ts") && restored.files.has("office/tasks/agenda.md"),
    researchChainPathCovered: restored.files.has("review/papers/included.json") && restored.files.has("review/outline.md"),
  };
  const evidence: DeliveryEvidence[] = [
    { id: "V40A", taskId: "R40", version: observations.newVersion, environment: `${process.platform}/Node ${process.versions.node}`, evidence: "临时副本、真实 Git 记录、文件逐项 SHA-256 与安装中断演练", conclusion: "automated_passed" },
    { id: "V40B", taskId: "R40", version: observations.newVersion, environment: `${process.platform}/Node ${process.versions.node}`, evidence: "安装前重检和阻断回归", conclusion: "automated_passed" },
  ];
  assert.equal(buildJointDeliveryReport(evidence, observations).deliverable, true);
  assert.equal(buildJointDeliveryReport([], observations).deliverable, false);
  const platformEvidence = ["pending_user", "pending_real_environment", "unverified"] as const;
  for (const conclusion of platformEvidence) {
    assert.equal(buildJointDeliveryReport([...evidence, { ...evidence[0], id: "device", conclusion }], observations).deliverable, false);
  }

  write(join(copies.research, "outline.md"), "被篡改的正式大纲");
  write(join(copies.research, "phantom/extra.md"), "本次未授权写入");
  const altered = inventory(work);
  const blocked = evaluateUpgradeRecovery({
    ...observations,
    restoredHash: fingerprint(altered),
    unauthorizedWriteCount: [...altered.files].filter(([path, hash]) => before.files.get(path) !== hash).length,
  });
  assert.equal(blocked.deliverable, false);
  assert.equal(blocked.noDataLoss, false);
  assert.equal(blocked.noUnauthorizedWrites, false);
  const duplicateAt = join(sandbox, "cross-device-executions.log");
  const operationId = JSON.parse(readFileSync(operationLedger, "utf8")).operationId;
  write(duplicateAt, `${operationId}\n${operationId}\n`);
  assert.equal(evaluateUpgradeRecovery({ ...observations, executionCount: readFileSync(duplicateAt, "utf8").trimEnd().split("\n").length }).deliverable, false);
  rmSync(rollback);
  assert.equal(evaluateUpgradeRecovery({ ...observations, rollbackAvailable: existsSync(rollback) }).deliverable, false);
});
