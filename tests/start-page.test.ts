import assert from "node:assert/strict";
import test from "node:test";
import {
  normalizeStartPage,
  parseLastPlace,
  projectOfCwd,
  resolveStartAction,
  serializeLastPlace,
  START_PAGE_OPTIONS,
} from "../src/start-page.ts";

const ctx = { hasLastChat: true, lastProjectPath: "/p/a", projectPaths: ["/p/b", "/p/a"] };

test("启动时进入：五种去处，默认「上次待的地方」，旧存值与未知值回落「上次待的地方」", () => {
  assert.deepEqual(
    START_PAGE_OPTIONS.map((o) => o.label),
    ["上次待的地方", "专家团", "上次的对话", "上次的项目", "新对话"],
  );
  for (const old of ["terminal", "sessions", "workspaces", undefined, 3]) {
    assert.equal(normalizeStartPage(old), "last-place");
    // 有项目且记录着 lastProjectPath 时，默认直接回那个项目
    assert.deepEqual(resolveStartAction(old, ctx), { kind: "project", path: "/p/a" });
  }
});

test("上次待的地方（默认）：无项目回专家团；有项目按记录回项目群、负责人私聊或对话", () => {
  assert.deepEqual(
    resolveStartAction("last-place", { ...ctx, projectPaths: [] }),
    { kind: "workbench" },
  );
  assert.deepEqual(
    resolveStartAction("last-place", {
      ...ctx,
      lastPlace: { kind: "project", path: "/p/b", ownerStepIndex: 2 },
    }),
    { kind: "project", path: "/p/b", ownerStepIndex: 2 },
  );
  assert.deepEqual(
    resolveStartAction("last-place", {
      ...ctx,
      lastPlace: { kind: "project", path: "/p/b", ownerStepIndex: null },
    }),
    { kind: "project", path: "/p/b" },
  );
  assert.deepEqual(
    resolveStartAction("last-place", {
      ...ctx,
      lastPlace: { kind: "chat" },
    }),
    { kind: "last-chat" },
  );
  // 记的项目已移除，退回仍存在的 lastProjectPath
  assert.deepEqual(
    resolveStartAction("last-place", {
      ...ctx,
      lastPlace: { kind: "project", path: "/gone", ownerStepIndex: 1 },
    }),
    { kind: "project", path: "/p/a" },
  );
  // 记的路径写法与项目列表不同（末尾斜杠、Windows 大小写与分隔符），按同一路径找回列表里那条
  assert.deepEqual(
    resolveStartAction("last-place", {
      ...ctx,
      lastPlace: { kind: "project", path: "/p/b/", ownerStepIndex: 1 },
    }),
    { kind: "project", path: "/p/b", ownerStepIndex: 1 },
  );
  assert.deepEqual(
    resolveStartAction("last-place", {
      hasLastChat: false,
      lastProjectPath: null,
      projectPaths: ["C:\\Work\\Proj"],
      lastPlace: { kind: "project", path: "c:/work/proj", ownerStepIndex: 0 },
      isWindows: true,
    }),
    { kind: "project", path: "C:\\Work\\Proj", ownerStepIndex: 0 },
  );
  // 都没记且没上次对话，落第一个项目
  assert.deepEqual(
    resolveStartAction("last-place", {
      hasLastChat: false,
      lastProjectPath: null,
      projectPaths: ["/p/b"],
      lastPlace: null,
    }),
    { kind: "project", path: "/p/b" },
  );
});

test("上次待的地方序列化与反序列化容错", () => {
  assert.deepEqual(
    parseLastPlace(serializeLastPlace({ kind: "project", path: "/p/a", ownerStepIndex: 3 })),
    { kind: "project", path: "/p/a", ownerStepIndex: 3 },
  );
  assert.deepEqual(parseLastPlace(serializeLastPlace({ kind: "chat" })), { kind: "chat" });
  assert.equal(parseLastPlace(null), null);
  assert.equal(parseLastPlace("not-json"), null);
  assert.deepEqual(
    parseLastPlace(JSON.stringify({ kind: "project", path: "/p/a", ownerStepIndex: -1 })),
    { kind: "project", path: "/p/a", ownerStepIndex: null },
  );
});

test("显式选专家团：永远落专家团页", () => {
  assert.deepEqual(resolveStartAction("workbench", ctx), { kind: "workbench" });
});

test("上次的对话：有可回的才去运行页，上次都关了回专家团", () => {
  assert.deepEqual(resolveStartAction("last-chat", ctx), { kind: "last-chat" });
  assert.deepEqual(resolveStartAction("last-chat", { ...ctx, hasLastChat: false }), { kind: "workbench" });
});

test("上次的项目：记的还在就选它；已移除退到项目页默认；一个项目都没有回专家团", () => {
  assert.deepEqual(resolveStartAction("last-project", ctx), { kind: "project", path: "/p/a" });
  assert.deepEqual(resolveStartAction("last-project", { ...ctx, lastProjectPath: "/gone" }), {
    kind: "project",
    path: null,
  });
  assert.deepEqual(resolveStartAction("last-project", { ...ctx, lastProjectPath: null }), {
    kind: "project",
    path: null,
  });
  assert.deepEqual(resolveStartAction("last-project", { ...ctx, projectPaths: [] }), { kind: "workbench" });
});

test("新对话：不看别的条件", () => {
  assert.deepEqual(
    resolveStartAction("new-chat", { hasLastChat: false, lastProjectPath: null, projectPaths: [] }),
    { kind: "new-chat" },
  );
});

test("上次的项目按对话目录认：落在项目里取最深的那个，随手聊 / 主目录不算", () => {
  const roots = ["/u/research", "/u/research/sub", "/u/code"];
  assert.equal(projectOfCwd("/u/research/sub/notes", roots), "/u/research/sub");
  assert.equal(projectOfCwd("/u/research", roots), "/u/research");
  assert.equal(projectOfCwd("/u/research-old", roots), null, "段边界，不按前缀");
  assert.equal(projectOfCwd("/u/ccode/scratch", roots), null);
  assert.equal(projectOfCwd("C:\\U\\Code\\x", ["c:/u/code"], true), "c:/u/code");
});
