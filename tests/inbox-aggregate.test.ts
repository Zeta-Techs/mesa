import { test } from "node:test";
import assert from "node:assert/strict";
import { buildAppInboxItems, type AppInboxSnapshotDto } from "../src/inbox-aggregate.ts";
import type { Profile, WorkspaceDto } from "../src/types.ts";

test("buildAppInboxItems 聚合冲突、待确认、可合并、待核验、配置报错与缺失 Git 并按规则去重", () => {
  const wsConflict = {
    id: "ws-1",
    name: "步骤一",
    status: "active",
    worktreePath: "/proj/.wt/s1",
    repoPath: "/proj",
  } as WorkspaceDto;
  const wsReady = {
    id: "ws-2",
    name: "步骤二",
    status: "active",
    worktreePath: "/proj/.wt/s2",
    repoPath: "/proj",
  } as WorkspaceDto;
  const wsArtifacts = {
    id: "ws-3",
    name: "步骤三",
    status: "active",
    worktreePath: "/proj/.wt/s3",
    repoPath: "/proj",
  } as WorkspaceDto;

  const snapshot: AppInboxSnapshotDto = {
    projects: [{ path: "/proj", name: "测试课题" }],
    workspaces: [wsConflict, wsReady, wsArtifacts],
    health: {
      "ws-1": { conflict: true, staleBase: true, readyToMerge: false },
      "ws-2": { conflict: false, staleBase: false, readyToMerge: true },
      "ws-3": { conflict: false, staleBase: false, readyToMerge: false },
    },
    artifactReady: [
      { workspaceId: "ws-2", workspaceName: "步骤二", repoName: "测试课题" }, // 已 readyToMerge，应跳过防重复
      { workspaceId: "ws-3", workspaceName: "步骤三", repoName: "测试课题" },
    ],
    schedules: [],
    helpRequests: [],
  };

  const items = buildAppInboxItems({
    snapshot,
    terminalRunInputs: [
      {
        tabId: "t1",
        runId: "r1",
        title: "Agy",
        cwd: "/proj",
        running: true,
        attention: "confirm",
      },
    ],
    sessions: [],
    liveTail: {},
    helpDismissed: {},
    skillAdaptJobs: {},
    profileIssues: {
      p1: { name: "Claude", reason: "密钥无效" },
      deleted: { name: "已删", reason: "忽略" },
    },
    profiles: [{ id: "p1", name: "Claude", agent: "claude-code", models: [] } as Profile],
    depCheck: {
      git: { status: "missing", version: null, path: null },
      node: { status: "ok", version: "22.0.0", path: "/usr/bin/node" },
      python: { status: "ok", version: "3.12", path: "/usr/bin/python3" },
      quarto: { status: "ok", version: "1.6", path: "/usr/bin/quarto" },
    } as never,
    isWindows: false,
  });

  const keys = items.map((i) => i.key);
  assert.ok(keys.includes("conflict:ws-1"));
  assert.ok(items.find((i) => i.key === "conflict:ws-1")?.actionLabel === "重新同步");
  assert.ok(keys.includes("confirm:r1"));
  assert.ok(keys.includes("ready:ws-2"));
  assert.ok(!keys.includes("artifacts:ws-2"), "readyToMerge 已覆盖的工作区不重复报待核验");
  assert.ok(keys.includes("artifacts:ws-3"));
  assert.ok(keys.includes("profile:p1"));
  assert.ok(!keys.includes("profile:deleted"), "已删 profile 不进收件箱");
  assert.ok(keys.some((k) => k.startsWith("dep:")));
});
