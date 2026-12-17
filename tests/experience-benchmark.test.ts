import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import {
  appendOpinionToMainComposerDraft,
  draftKeyFor,
  readComposerDraft,
  writeComposerDraft,
  type StorageLike,
} from "../src/composer-drafts.ts";
import {
  createProjectScopedQueryGate,
  tieredWorkspaceSearch,
  type WorkspaceSearchCandidate,
} from "../src/cross-project-lit-reuse.ts";
import { classifyFirstUseScenario } from "../src/first-use-discovery.ts";
import { buildEditableReviewProposal } from "../src/main-chat-review-proposal.ts";
import {
  evaluateDegradationStayGuard,
  recordExternalOpenRequested,
  resolveExternalHandoffOutcome,
  runOfflineWorkspaceGuardCycle,
} from "../src/offline-handoff-update-guard.ts";
import { bringSelectedGuestCommentsToDraft } from "../src/outbound-boundaries.ts";
import { planProjectDestination } from "../src/project-route-plan.ts";
import { decideProjectMainAction, projectMainReuseKey } from "../src/quick-chat.ts";
import { planReviewEntry } from "../src/review-entry-routing.ts";
import { buildReviewLaunchApprovalFromProposal, precheckReviewLaunchApproval } from "../src/review-launch-guard.ts";
import { createReviewOriginReturnRouter } from "../src/review-return-routing.ts";
import { locateExactSentenceInMessages } from "../src/session-search.ts";
import type { ProjectDto } from "../src/types.ts";

const isWindows = process.platform === "win32";

function diskStorage(path: string): StorageLike {
  const read = (): Record<string, string> => existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : {};
  return {
    getItem: (key) => read()[key] ?? null,
    setItem: (key, value) => writeFileSync(path, JSON.stringify({ ...read(), [key]: value }), "utf8"),
  };
}

function digest(path: string) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function pending<T>() {
  let complete!: (value: T) => void;
  const promise = new Promise<T>((resolve) => { complete = resolve; });
  return { promise, complete };
}

async function mountExperienceUi(project: ProjectDto, writeConfig: (config: unknown) => void) {
  const bundle = await build({
    stdin: {
      contents: `export { createElement, act } from "react";
        export { createRoot } from "react-dom/client";
        export { default as Starter } from "./src/components/ResearchMainStartCard";
        export { default as FileTree } from "./src/components/FileTree";`,
      resolveDir: process.cwd(), loader: "tsx",
    },
    bundle: true, write: false, platform: "node", format: "cjs", jsx: "automatic",
    external: ["react", "react-dom", "react-dom/client", "react/jsx-runtime"],
    loader: { ".css": "empty", ".svg": "dataurl", ".png": "dataurl" },
    define: { "import.meta.env.DEV": "false" },
    plugins: [{
      name: "r39-static-assets",
      setup(builder) {
        builder.onResolve({ filter: /\?(worker|url|raw)$/ }, (file) => ({ path: file.path, namespace: "asset" }));
        builder.onLoad({ filter: /.*/, namespace: "asset" }, () => ({ contents: 'export default "";' }));
      },
    }],
  });
  const dom = new JSDOM('<div id="experience"></div>', { url: "http://localhost/", pretendToBeVisual: true });
  const window = dom.window;
  Object.defineProperty(window.navigator, "platform", { value: isWindows ? "Win32" : "MacIntel", configurable: true });
  const bindings = {
    window, document: window.document, navigator: window.navigator, HTMLElement: window.HTMLElement,
    localStorage: window.localStorage, requestAnimationFrame: window.requestAnimationFrame.bind(window),
    cancelAnimationFrame: window.cancelAnimationFrame.bind(window), IS_REACT_ACT_ENVIRONMENT: true,
  };
  const previousBindings = Object.entries(bindings).map(([name, value]) => {
    const old = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
    return [name, old] as const;
  });
  window.HTMLElement.prototype.scrollIntoView = () => {};
  let callback = 0;
  let config = { settings: [], artifactDir: "artifacts", resources: [], steps: [], litSource: "search", workMode: "research" };
  const calls: string[] = [];
  Object.assign(window, {
    __TAURI_EVENT_PLUGIN_INTERNALS__: { unregisterListener: () => {} },
    __TAURI_INTERNALS__: {
      transformCallback: () => ++callback,
      invoke: async (command: string, args: Record<string, unknown> = {}) => {
        calls.push(command);
        if (command === "list_projects") return [project];
        if (command === "read_project_config") return { config, warnings: [], version: "r39-config" };
        if (command === "list_dir") return readdirSync(String(args.path), { withFileTypes: true })
          .map((entry) => ({ path: join(String(args.path), entry.name), name: entry.name, isDir: entry.isDirectory() }));
        if (command === "existing_files") return (args.paths as string[])
          .filter((path) => existsSync(join(String(args.cwd), path))).map((path) => ({ path }));
        if (command === "apply_pipeline_template") {
          config = { ...config, steps: args.steps as never[] };
          writeConfig(config);
          return { appended: config.steps.length, skipped: [], renamed: [] };
        }
        if (command === "plugin:event|listen") return ++callback;
        if (command === "watch_dir") return "r39-watch";
        if (command === "git_status_map") return {};
        if (command === "path_context") return { kind: "other", workspaceName: null, branch: null };
        if (/^(list_|task_list|run_list)/.test(command)) return [];
        return null;
      },
    },
  });
  const mod = { exports: {} as Record<string, any> };
  new Function("require", "module", "exports", bundle.outputFiles[0]!.text)(createRequire(import.meta.url), mod, mod.exports);
  const { act, createElement: h, createRoot, FileTree, Starter } = mod.exports;
  const host = window.document.getElementById("experience")!;
  const ui = createRoot(host);
  const seeds: unknown[] = [];
  const openFile = { current: null as string | null };
  const renderStarter = () => act(async () => ui.render(h(Starter, {
    cwd: project.path, reuseKey: projectMainReuseKey(project.path, isWindows),
    onSeedInsert: (seed: unknown) => seeds.push(seed),
  })));
  const renderTree = () => act(async () => ui.render(h(FileTree, {
    cwd: project.path, showHidden: false, refreshKey: 0,
    onOpenFile: (path: string) => { openFile.current = path; }, onOpenTerminal: () => {},
  })));
  async function clickButton(text: string) {
    const button = [...host.querySelectorAll<HTMLElement>('button, [role="treeitem"]')].find((entry) => entry.textContent?.includes(text));
    assert.ok(button, `${text}: ${host.textContent}`);
    await act(async () => button.click());
  }
  return {
    host, calls, seeds, renderStarter, renderTree, clickButton, openFile,
    close: async () => {
      await act(async () => ui.unmount());
      window.close();
      for (const [name, value] of previousBindings) {
        if (value) Object.defineProperty(globalThis, name, value);
        else Reflect.deleteProperty(globalThis, name);
      }
    },
  };
}

test("R39 V39A/V39B 六条路径在临时项目文件、历次消息与可重读草稿上贯通", async (t) => {
  const sandbox = mkdtempSync(join(tmpdir(), "mesa-r39-"));
  t.after(() => rmSync(sandbox, { recursive: true, force: true }));
  const root = mkdirSync(join(sandbox, "research"), { recursive: true })!;
  const previous = mkdirSync(join(sandbox, "previous"), { recursive: true })!;
  const storagePath = join(sandbox, "composer.json");
  const storage = diskStorage(storagePath);
  // 两个同名项目验证范围由路径与会话决定。
  const project = { id: "r39-current", name: "电催化综述", path: root, workMode: "research" } as ProjectDto;
  const sessionId = "r39-main";
  const draftKey = draftKeyFor({ sessionId })!;
  const outlinePath = join(root, "outline.md");
  const notesDir = join(root, "notes");
  const papersDir = join(root, "papers");
  const configPath = join(root, "project-config.json");
  const samples: Array<{ scenario: "empty" | "long" | "narrow"; operations: number; visibleFiles: number; visibleSessions: number }> = [];

  const ui = await mountExperienceUi(project, (config) => writeFileSync(configPath, JSON.stringify(config)));
  t.after(ui.close);
  await t.test("首次开题可预览和填入任务书讨论，未确认前项目目录无写入", async () => {
    const first = classifyFirstUseScenario({
      activeCwd: root, homeDir: sandbox, projects: [project], profileCount: 0,
      userSessionCount: 0, hasLastChat: false, isOffline: true, isWindows,
    });
    assert.equal(first.showResearchSetupCard, true);
    assert.equal(first.scenario, "research_selected");
    const entry = planReviewEntry({ intent: "write-review", files: readdirSync(root), activeTasks: [] });
    assert.equal(entry.kind, "new-template");
    assert.equal(entry.stage, "task");
    await ui.renderStarter();
    await ui.clickButton("撰写综述");
    assert.match(ui.host.textContent ?? "", /预览新增步骤与影响/);
    await ui.clickButton("讨论综述任务书");
    assert.match(JSON.stringify(ui.seeds), /先讨论任务书/);
    assert.deepEqual(readdirSync(root), []);
    assert.equal(existsSync(storagePath), false);
    assert.ok(!ui.calls.includes("apply_pipeline_template"));
    await ui.clickButton("保存设定并应用");
    assert.equal(JSON.parse(readFileSync(configPath, "utf8")).steps.length, 5);
    assert.equal(ui.calls.filter((call) => call === "apply_pipeline_template").length, 1);
    samples.push({ scenario: "empty", operations: ui.calls.length, visibleFiles: readdirSync(root).length, visibleSessions: 1 });
  });

  mkdirSync(notesDir);
  mkdirSync(papersDir);
  writeFileSync(outlinePath, "# 综述大纲\n\n两种条件分别描述。\n");
  const originalOutline = digest(outlinePath);
  const originalDraft = "先保留主对话中的一句话。";
  writeComposerDraft(draftKey, { text: originalDraft, paths: [outlinePath], projectRoot: root }, storage);

  await t.test("恢复上次位置时接回原会话、文件行号与同一份草稿", () => {
    const historyPath = join(sandbox, "history.json");
    writeFileSync(historyPath, JSON.stringify({
      runs: [{
        createdAt: "2026-12-16T12:00:00Z", status: "exited",
        reuseKey: projectMainReuseKey(root, isWindows), sessionId, agent: "codex",
      }],
      sessions: [{ agent: "codex", sessionId, alive: true }],
    }));
    const decision = decideProjectMainAction({
      projectPath: root, isWindows, openTabs: [], sessionsScanned: true,
      ...JSON.parse(readFileSync(historyPath, "utf8")),
    });
    assert.equal(decision.kind, "resume_session");
    const route = planProjectDestination({
      projectRoot: root, project, dirExists: existsSync(root), focus: "files", filePath: outlinePath, fileLine: 3, isWindows,
    });
    assert.equal(route.kind, "open_main_chat");
    assert.equal(route.rightPaneModule, "files");
    assert.equal(route.previewFile?.line, 3);
    assert.equal(readFileSync(route.previewFile!.path, "utf8").split("\n")[2], "两种条件分别描述。");
    assert.equal(readComposerDraft(draftKey, diskStorage(storagePath))?.text, originalDraft);
  });

  await t.test("搜索回到原句，大目录与未完成的异步请求期间保留文件和草稿", async () => {
    const messagePath = join(previous, "session.json");
    const sentence = "同一批样品出现特异拐点，须核对测试时长。";
    writeFileSync(messagePath, JSON.stringify([{
      role: "assistant", blocks: [{ kind: "text", text: `已核对摘要。${sentence}下一步补原文。` }],
    }]));
    const messages = JSON.parse(readFileSync(messagePath, "utf8"));
    const oldCandidate: WorkspaceSearchCandidate = {
      id: "previous-session", kind: "chat_body", projectRoot: previous, projectName: project.name,
      title: "历史会话", snippet: messages[0].blocks[0].text,
    };
    const query = "特异拐点";
    const indexPath = join(sandbox, "indexed-files.json");
    writeFileSync(indexPath, JSON.stringify(Array.from({ length: 10_000 }, (_, n) => ({
      id: `file-${n}`, kind: "file", projectRoot: root, projectName: project.name,
      title: `notes/note-${n}.md`,
      snippet: n === 9_999 ? "特异拐点的后续核查" : "",
    }))));
    const indexed: WorkspaceSearchCandidate[] = JSON.parse(readFileSync(indexPath, "utf8"));
    assert.equal(new Set(indexed.map((file) => file.title)).size, 10_000);
    const crossProject = tieredWorkspaceSearch({
      query, currentProjectRoot: root, scope: "all_projects", includeDeepContent: true,
      pendingSessionIndexCount: 1, candidates: [...indexed, oldCandidate], isWindows,
    });
    assert.deepEqual(crossProject.hits.map((hit) => hit.id), ["file-9999", oldCandidate.id]);
    assert.match(crossProject.unindexedScopes.join(), /正在建立正文索引/);
    const location = locateExactSentenceInMessages(messages, query);
    assert.equal(location?.sentence, sentence);
    assert.equal(oldCandidate.snippet?.slice(location?.charStart, location?.charEnd), sentence);

    const guard = createProjectScopedQueryGate(isWindows);
    const slowIndex = pending<WorkspaceSearchCandidate[]>();
    const slowConnection = pending<string>();
    const healthCheck = pending<string>();
    let connectionAndHealthSettled = false;
    const completion = Promise.all([slowConnection.promise, healthCheck.promise]).then(() => {
      connectionAndHealthSettled = true;
    });
    let currentRoot = previous;
    let shown: string[] = [];
    const oldTicket = guard.issue(currentRoot, "current_project", query);
    const obsolete = slowIndex.promise.then((candidates) => {
      const verdict = guard.accept(oldTicket, currentRoot, "current_project", query);
      if (verdict.accepted) shown = candidates.map((file) => file.id);
      return verdict;
    });
    currentRoot = root;
    const current = guard.issue(currentRoot, "current_project", query);
    assert.equal(guard.accept(current, currentRoot, "current_project", query).accepted, true);
    shown = tieredWorkspaceSearch({
      query, currentProjectRoot: currentRoot, scope: "current_project", includeDeepContent: true,
      candidates: indexed, isWindows,
    }).hits.map((hit) => hit.id);
    assert.equal(connectionAndHealthSettled, false);
    await ui.renderTree();
    await ui.clickButton("outline.md");
    assert.equal(ui.openFile.current, outlinePath);
    writeComposerDraft(draftKey, { text: originalDraft + " 慢连接期间继续写。", paths: [outlinePath], projectRoot: root }, storage);
    assert.match(readComposerDraft(draftKey, diskStorage(storagePath))?.text ?? "", /慢连接期间继续写/);
    slowIndex.complete([oldCandidate]);
    assert.deepEqual(await obsolete, { accepted: false, reason: "project_switched" });
    assert.deepEqual(shown, ["file-9999"]);
    slowConnection.complete("ready");
    healthCheck.complete("ready");
    await completion;
    samples.push({ scenario: "long", operations: ui.calls.length, visibleFiles: indexed.length, visibleSessions: messages.length });
  });

  await t.test("独立会审按磁盘版本预检，双席只回原会话并仅采纳选中意见", () => {
    const version = digest(outlinePath);
    const proposal = buildEditableReviewProposal({
      proposalId: "p39", provenance: "local_verification", originConversationId: sessionId, originTurnId: "turn-39",
      question: "是否需要限定条件？", reason: "测试条件不同",
      materials: [{ id: "outline", path: "outline.md", version, range: "1-3", selected: true }],
      seats: [
        { id: "evidence", role: "source-check", alias: "证据席", profileId: "source", agentId: "codex", model: "gpt-5.4", canReadWholeProject: false, supportsExcerptIsolation: true, estimatedCallUsd: 0.04 },
        { id: "argument", role: "reasoning-review", alias: "论证席", profileId: "argument", agentId: "claude-code", model: "claude-sonnet-4-5", canReadWholeProject: false, supportsExcerptIsolation: true, estimatedCallUsd: 0.06 },
      ],
    });
    const approval = buildReviewLaunchApprovalFromProposal(proposal, {
      projectRoot: root,
      currentMaterialVersions: { "outline.md": digest(outlinePath) },
      budgetEnabled: true, budgetUsd: 0.1,
    });
    assert.equal(precheckReviewLaunchApproval(approval), null);
    const router = createReviewOriginReturnRouter();
    const target = { projectId: project.id, projectName: project.name, projectRoot: root, originConversationId: sessionId, reviewId: "review-39", isWindows };
    router.registerOriginCard(target, approval.seats.map((seat) => seat.slotId));
    const otherKey = draftKeyFor({ sessionId: "r39-other" })!;
    writeComposerDraft(otherKey, { text: "另一个同名项目的待发稿", paths: [], projectRoot: previous }, storage);
    router.switchActiveView({
      projectId: "r39-previous", projectName: project.name, projectRoot: previous,
      conversationId: "r39-other", draftText: readComposerDraft(otherKey, storage)!.text,
      autoSubmittedCount: 0, injectedTextCount: 0,
    });
    const replies = { evidence: "证据席建议核对页码。", argument: "论证席建议拆成并列两句。" };
    for (const [seatId, replyText] of Object.entries(replies)) {
      const event = { ...target, seatId, eventId: `returned-${seatId}`, replyText };
      assert.equal(router.deliverSeatReplyEvent(event).targetConversationId, sessionId);
      assert.equal(router.deliverSeatReplyEvent(event).duplicateIgnored, true);
    }
    const card = router.getCardSnapshot(target);
    assert.deepEqual(card?.repliesBySeat, replies);
    assert.equal(card?.unreadReceiptCount, 1);
    assert.equal(router.listCardsForProject("r39-previous").length, 0);
    appendOpinionToMainComposerDraft({ projectRoot: root, draftKey, sourceLabel: "论证席", opinionText: card!.repliesBySeat.argument }, storage);
    const edited = readComposerDraft(draftKey, diskStorage(storagePath));
    assert.match(edited?.text ?? "", /慢连接期间继续写.*论证席建议拆成并列两句。/s);
    assert.doesNotMatch(edited?.text ?? "", /证据席建议核对页码/);
    assert.equal(readComposerDraft(otherKey, storage)?.text, "另一个同名项目的待发稿");
    assert.equal(digest(outlinePath), originalOutline);
  });

  await t.test("导师只读版本的批注从落盘队列带回草稿，正式文件和未选意见不动", () => {
    const commentPath = join(sandbox, "guest-comments.json");
    const sourceVersion = digest(outlinePath);
    const authorCopy = join(sandbox, "pinned-outline.md");
    writeFileSync(authorCopy, readFileSync(outlinePath));
    writeFileSync(commentPath, JSON.stringify([
      { id: "selected", author: "导师", refTitle: "outline.md", body: "说明为何不能归因。", createdAt: "2026-12-16T12:00:00Z", status: "pending", sourceVersion },
      { id: "unselected", author: "导师", body: "另一个待定问题。", createdAt: "2026-12-16T12:00:00Z", status: "pending", sourceVersion },
    ]));
    assert.equal(digest(authorCopy), sourceVersion);
    const selected = bringSelectedGuestCommentsToDraft({
      projectName: project.name, projectRoot: root, draftKey,
      allComments: JSON.parse(readFileSync(commentPath, "utf8")), selectedCommentIds: ["selected"],
    }, storage);
    assert.deepEqual(selected.includedIds, ["selected"]);
    const saved = readComposerDraft(draftKey, diskStorage(storagePath));
    assert.match(saved?.text ?? "", /并列两句.*说明为何不能归因/s);
    assert.match(saved?.text ?? "", new RegExp(sourceVersion));
    assert.doesNotMatch(saved?.text ?? "", /另一个待定问题/);
    assert.equal(digest(outlinePath), originalOutline);
  });

  await t.test("断网限流恢复原文件位置、草稿和批注，确认接手前保留待办", () => {
    const edits = `${readComposerDraft(draftKey, storage)?.text}\n恢复后继续校对。`;
    const recovered = runOfflineWorkspaceGuardCycle({
      projectRoot: root, draftKey, activeFilePath: outlinePath, fileScrollTop: 416,
      offlineEdit: { draftText: edits, addAnnotationNote: "离线待查", editFile: { path: outlinePath, content: "未保存编辑" } },
    }, storage);
    assert.equal(recovered.restoredProjectRoot, root);
    assert.equal(recovered.restoredFilePath, outlinePath);
    assert.equal(recovered.restoredScrollTop, 416);
    assert.equal(recovered.restoredUnsavedFileEdits[outlinePath], "未保存编辑");
    const reloaded = readComposerDraft(draftKey, diskStorage(storagePath));
    assert.equal(reloaded?.text, edits);
    assert.equal(reloaded?.annotations?.at(-1)?.comment, "离线待查");
    const limited = evaluateDegradationStayGuard({
      fault: "quota_exhausted", currentProfileId: "original", draftText: reloaded!.text,
    });
    assert.equal(limited.keptProfileId, "original");
    assert.equal(limited.preservedDraftText, edits);
    const requested = recordExternalOpenRequested({
      handoffId: "r39-recovery", clientId: "codex", clientDisplay: "Codex",
      targetKey: sessionId, profileId: limited.keptProfileId,
    });
    assert.equal(requested.originalTodoClosed, false);
    assert.equal(resolveExternalHandoffOutcome(requested, "stay_in_mesa").originalTodoClosed, false);
    assert.equal(resolveExternalHandoffOutcome(requested, "confirmed_taken_over").originalTodoClosed, true);
    assert.equal(digest(outlinePath), originalOutline);
  });

  const benchmarkFile = join(sandbox, "device-benchmark.json");
  writeFileSync(benchmarkFile, JSON.stringify({
    samples,
    pendingDeviceScenarios: ["empty", "long", "narrow"],
    deviceMeasures: ["首屏可读", "文件展开", "键盘遍历"],
  }));
  const benchmark = JSON.parse(readFileSync(benchmarkFile, "utf8"));
  assert.deepEqual(benchmark.samples.map((sample: { scenario: string }) => sample.scenario), ["empty", "long"]);
  assert.ok(benchmark.pendingDeviceScenarios.includes("narrow"));
});
