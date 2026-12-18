import assert from "node:assert/strict";
import test from "node:test";
import { build } from "esbuild";
import { createRequire } from "node:module";
import { JSDOM } from "jsdom";
import { collectProtectedDraftAttachmentPaths, writeComposerDraft, writeComposerStash } from "../src/composer-drafts.ts";
import {
  buildStorageHistoryRows,
  reclaimableCacheEntries,
  safeLocalGet,
  safeLocalRemove,
  safeLocalSet,
  storageClearConfirmText,
  storageSegments,
  summarizeStorage,
  summarizeStorageClearOutcome,
} from "../src/settings-storage.ts";
import type { StorageEntryDto } from "../src/types.ts";

const cfg = "/Users/u/Library/Application Support/ccode";
const entry = (p: Partial<StorageEntryDto> & { path: string }): StorageEntryDto => ({
  label: "x", bytes: 0, exists: true, clearable: false, id: "x", approx: false, root: "config", ...p,
});

test("按归属分组，组头写一次根目录（家目录折成 ~），行里只写相对名", () => {
  const s = summarizeStorage([
    entry({ path: `${cfg}/app.db`, bytes: 1000 }),
    entry({ path: `${cfg}/snapshots`, bytes: 500, clearable: true, id: "snapshots" }),
    entry({ path: "/Users/u/ccode/worktrees", bytes: 4000, root: "home", id: "~worktrees", approx: true }),
    entry({ path: "/Users/u/ccode/workspaces", exists: false, root: "home", id: "~workspaces" }),
  ]);
  assert.deepEqual(s.groups.map((g) => [g.title, g.rootLabel]), [
    ["Mesa 数据", "~/Library/Application Support/ccode"],
    ["工作副本", "~/ccode"],
  ]);
  assert.deepEqual(s.groups[0].rows.map((r) => r.rel), ["app.db", "snapshots/"]);
  assert.deepEqual(s.groups[1].rows.map((r) => r.rel), ["worktrees/", "workspaces/"]);
  assert.equal(s.total, 5500, "不存在的条目不计");
  assert.equal(s.totalApprox, true, "有一项统计提前收手，总计就是下限");
});

test("没有工作副本条目时不折家目录，也不报错", () => {
  const s = summarizeStorage([entry({ path: `${cfg}/app.db` })]);
  assert.equal(s.groups.length, 1);
  assert.equal(s.groups[0].rootLabel, cfg);
});

test("工作副本换到别的盘：家目录由调用方给，不被条目路径误折；旧位置单独成组", () => {
  const s = summarizeStorage(
    [
      entry({ path: `${cfg}/app.db`, bytes: 1000 }),
      entry({ path: "D:\\mesa\\ccode\\worktrees", bytes: 900, root: "home", id: "~worktrees" }),
      entry({ path: "D:\\mesa\\ccode\\workspaces", bytes: 100, root: "home", id: "~workspaces" }),
      entry({ path: "C:\\Users\\u\\ccode\\worktrees", bytes: 7000, root: "home-old", id: "~old-worktrees" }),
    ],
    true,
    "C:\\Users\\u",
  );
  assert.deepEqual(s.groups.map((g) => [g.title, g.rootLabel]), [
    ["Mesa 数据", cfg],
    ["工作副本", "D:\\mesa\\ccode"],
    ["工作副本（旧位置，换位置前留下的）", "~/ccode"],
  ]);
  assert.deepEqual(s.groups[1].rows.map((r) => r.rel), ["worktrees/", "workspaces/"]);
  assert.equal(s.total, 9000);
});

test("条形图分段：按大小取前几项，余下并成「其他」，不存在/0 字节不画", () => {
  const seg = storageSegments(
    [
      entry({ path: "/a", label: "会话索引与用量（app.db）", bytes: 100 }),
      entry({ path: "/b", label: "技能库", bytes: 300 }),
      entry({ path: "/c", label: "编程工作树", bytes: 500, root: "home" }),
      entry({ path: "/d", label: "编程工作树", bytes: 70, root: "home-old" }),
      entry({ path: "/e", label: "备份", bytes: 20 }),
      entry({ path: "/f", label: "目录", bytes: 10 }),
      entry({ path: "/g", label: "不存在", bytes: 999, exists: false }),
      entry({ path: "/h", label: "空", bytes: 0 }),
    ],
    3,
  );
  assert.deepEqual(seg.map((s) => [s.label, s.tone]), [
    ["编程工作树", 0],
    ["技能库", 1],
    ["会话索引与用量", 2],
    ["其他", -1],
  ]);
  assert.equal(Math.round(seg.reduce((n, s) => n + s.pct, 0)), 100);
  assert.deepEqual(storageSegments([entry({ path: "/x", bytes: 0 })]), []);
  assert.equal(
    storageSegments([entry({ path: "/o", label: "编程工作树", bytes: 5, root: "home-old" })])[0].label,
    "编程工作树（旧位置）",
  );
});

test("快照清理确认要说清会丢什么、怎么找回", () => {
  const text = storageClearConfirmText("snapshots", "会话快照", "15 MB");
  assert.match(text, /15 MB/);
  assert.match(text, /从对话列表里消失/);
  assert.match(text, /回收站/);
  assert.match(storageClearConfirmText("checkpoints", "对话回退检查点", "8 MB"), /回退/);
  assert.match(storageClearConfirmText("tmp", "临时截图与预览缓存", "3 MB"), /抓屏/);
});

test("R30 V30A：reclaimableCacheEntries 默认批清仅选可再生 tmp，排除侧聊、回退检查点、pin 快照与扫描不完整项", () => {
  const res = reclaimableCacheEntries([
    entry({ path: `${cfg}/snapshots`, id: "snapshots", bytes: 5000, clearable: true }),
    entry({ path: `${cfg}/tmp`, id: "tmp", bytes: 1200, clearable: true }),
    entry({ path: `${cfg}/checkpoints`, id: "checkpoints", bytes: 3400, clearable: true }),
    entry({ path: `${cfg}/aside-threads`, id: "aside-threads", bytes: 2800, clearable: true }),
  ]);
  assert.deepEqual(
    res.entries.map((e) => e.id),
    ["tmp"],
    "侧聊、回退检查点与 pin 快照均不得进入默认一键缓存清理",
  );
  assert.equal(res.totalBytes, 1200);
  assert.equal(res.blockedByApprox, false);

  const approxRes = reclaimableCacheEntries([
    entry({ path: `${cfg}/tmp`, id: "tmp", bytes: 1200, clearable: true, approx: true }),
  ]);
  assert.equal(approxRes.entries.length, 0, "扫描不完整的缓存项不自动纳入批清");
  assert.equal(approxRes.blockedByApprox, true);
});

test("R30 V30A/V30B：研究历史独立列出项目/日期/用途/恢复路径，草稿附件自动保护，占用或扫描不完整绝不声称已释放", async () => {
  // 1. 收集未发送草稿与暂存箱中的附件路径
  const mem = new Map<string, string>();
  const fakeStore = {
    getItem: (k: string) => mem.get(k) ?? null,
    setItem: (k: string, v: string) => mem.set(k, v),
    removeItem: (k: string) => mem.delete(k),
  };
  writeComposerDraft("session:s-1", { text: "看这张电镜图", paths: [`${cfg}/tmp/paste-draft-1.png`] }, fakeStore);
  writeComposerStash("tab:t-2", { text: "暂存", paths: [`${cfg}/tmp/paste-stash-2.png`] }, fakeStore);
  assert.deepEqual(collectProtectedDraftAttachmentPaths(fakeStore), [
    `${cfg}/tmp/paste-draft-1.png`,
    `${cfg}/tmp/paste-stash-2.png`,
  ]);

  // 2. 研究历史独立分项行与清理回执诚实反馈
  const historyRows = buildStorageHistoryRows([
    entry({
      path: `${cfg}/aside-threads`,
      id: "aside-threads",
      label: "侧边对话记录",
      bytes: 2048,
      clearable: true,
      itemCount: 3,
      projects: ["HER 过电位对比"],
      latestModified: "2026-12-16 11:00 UTC",
    }),
    entry({
      path: `${cfg}/checkpoints`,
      id: "checkpoints",
      label: "对话回退检查点",
      bytes: 4096,
      clearable: true,
      itemCount: 5,
      projects: ["her-review"],
      latestModified: "2026-12-16 11:30 UTC",
    }),
    entry({
      path: `${cfg}/snapshots`,
      id: "snapshots",
      label: "会话快照（pin 保留的）",
      bytes: 8192,
      clearable: true,
      itemCount: 2,
      projects: ["claude-code (2)"],
      latestModified: "2026-12-15 09:00 UTC",
    }),
  ]);
  assert.equal(historyRows.length, 3);
  assert.match(historyRows[0].projectsSummary, /3 条 · 关联：HER 过电位对比/);
  assert.equal(historyRows[1].dateSummary, "2026-12-16 11:30 UTC");
  assert.match(historyRows[1].purpose, /回退到此步/);
  assert.match(historyRows[2].recoveryPath, /snapshots/);

  const blockedOutcome = summarizeStorageClearOutcome(
    "临时截图与预览缓存",
    {
      id: "tmp",
      status: "blocked",
      movedCount: 0,
      freedBytes: 0,
      skippedProtectedCount: 0,
      failedCount: 2,
      scanIncomplete: false,
      message: "文件正被占用，未释放空间",
    },
    (n) => `${n} B`,
  );
  assert.equal(blockedOutcome.ok, false);
  assert.equal(blockedOutcome.notice, null, "移动失败时绝不声称已释放");
  assert.match(blockedOutcome.error ?? "", /未释放空间/);

  // 3. UI 渲染验证：SettingsStorageSection 展示独立研究与对话历史，一键清缓存仅请求 id=tmp 并附带草稿保护路径
  const built = await build({
    stdin: {
      contents: `
        export { createElement, act } from "react";
        export { createRoot } from "react-dom/client";
        export { default as SettingsStorageSection } from "./src/components/SettingsStorageSection";
      `,
      resolveDir: process.cwd(),
      loader: "tsx",
    },
    bundle: true,
    write: false,
    format: "cjs",
    platform: "node",
    jsx: "automatic",
    loader: { ".png": "dataurl" },
    external: ["react", "react-dom/client", "react/jsx-runtime"],
    define: { "process.env.NODE_ENV": '"development"' },
    plugins: [
      {
        name: "stub-dialog-and-confirm",
        setup(b) {
          b.onResolve({ filter: /^@tauri-apps\/plugin-(dialog|opener)$/ }, (a) => ({
            path: a.path,
            namespace: "stub-tauri",
          }));
          b.onLoad({ filter: /.*/, namespace: "stub-tauri" }, () => ({
            contents: `export const open = async () => null; export const revealItemInDir = async () => {}; export const openUrl = async () => {};`,
            loader: "ts",
          }));
          b.onResolve({ filter: /ConfirmDialog$/ }, () => ({
            path: "confirm-stub",
            namespace: "stub-confirm",
          }));
          b.onLoad({ filter: /.*/, namespace: "stub-confirm" }, () => ({
            contents: `export const confirmDialog = async () => true;`,
            loader: "ts",
          }));
        },
      },
    ],
  });

  const dom = new JSDOM('<div id="root"></div>', { url: "http://localhost/" });
  const restore: Array<[string, PropertyDescriptor | undefined]> = [];
  for (const [k, v] of Object.entries({
    window: dom.window,
    document: dom.window.document,
    navigator: dom.window.navigator,
    localStorage: dom.window.localStorage,
    IS_REACT_ACT_ENVIRONMENT: true,
  })) {
    restore.push([k, Object.getOwnPropertyDescriptor(globalThis, k)]);
    Object.defineProperty(globalThis, k, { value: v, configurable: true, writable: true });
  }
  writeComposerDraft("session:live", { text: "草稿", paths: [`${cfg}/tmp/paste-live.png`] }, dom.window.localStorage);

  const clearCalls: Array<{ id: string; protectedPaths?: string[] }> = [];
  let blockClear = false;
  Object.assign(dom.window, {
    __TAURI_INTERNALS__: {
      invoke: async (cmd: string, args: any) => {
        if (cmd === "home_dir") return "/Users/u";
        if (cmd === "scan_orphan_worktrees") return [];
        if (cmd === "app_storage_usage") {
          return [
            entry({ path: `${cfg}/tmp`, id: "tmp", label: "临时截图与预览缓存", bytes: 2048, clearable: true }),
            entry({
              path: `${cfg}/aside-threads`,
              id: "aside-threads",
              label: "侧边对话记录",
              bytes: 4096,
              clearable: true,
              itemCount: 2,
              projects: ["HER 课题"],
              latestModified: "2026-12-16 10:00 UTC",
            }),
            entry({
              path: `${cfg}/checkpoints`,
              id: "checkpoints",
              label: "对话回退检查点",
              bytes: 8192,
              clearable: true,
              itemCount: 4,
              projects: ["her-repo"],
              latestModified: "2026-12-16 10:30 UTC",
            }),
            entry({
              path: `${cfg}/snapshots`,
              id: "snapshots",
              label: "会话快照（pin 保留的）",
              bytes: 16384,
              clearable: true,
              itemCount: 1,
              projects: ["codex (1)"],
              latestModified: "2026-12-15 08:00 UTC",
            }),
          ];
        }
        if (cmd === "clear_storage_entry") {
          clearCalls.push(args);
          if (blockClear) {
            return {
              id: args.id,
              status: "blocked",
              movedCount: 0,
              freedBytes: 0,
              skippedProtectedCount: 0,
              failedCount: 1,
              scanIncomplete: false,
              message: "文件正被占用，未释放空间",
            };
          }
          return {
            id: args.id,
            status: "partial",
            movedCount: 1,
            freedBytes: 1024,
            skippedProtectedCount: 1,
            failedCount: 0,
            scanIncomplete: false,
            message: "已自动保留 1 个未发送草稿正在引用的附件",
          };
        }
        throw new Error(cmd);
      },
    },
  });

  const mod = { exports: {} as Record<string, any> };
  new Function("require", "module", "exports", built.outputFiles[0].text)(
    createRequire(import.meta.url),
    mod,
    mod.exports,
  );
  const { createElement: h, act, createRoot, SettingsStorageSection } = mod.exports;
  const host = dom.window.document.getElementById("root")!;
  const root = createRoot(host);
  const notices: Array<string | null> = [];
  const errors: Array<string | null> = [];
  try {
    await act(async () => {
      root.render(
        h(SettingsStorageSection, {
          visible: true,
          active: true,
          settings: null,
          onNotice: (m: string | null) => notices.push(m),
          onError: (m: string | null) => errors.push(m),
        }),
      );
    });
    assert.ok(host.textContent?.includes("研究与对话历史"), "侧聊/回退点/会话备份必须独立分组展示");
    assert.ok(host.textContent?.includes("HER 课题") && host.textContent?.includes("her-repo"));
    const bulkBtn = Array.from(host.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("一键清缓存"),
    );
    assert.ok(bulkBtn);
    assert.match(bulkBtn!.textContent ?? "", /2\.0 KB/, "一键清缓存体积只能计入 tmp，不含研究历史");

    await act(async () => bulkBtn!.click());
    assert.deepEqual(clearCalls, [
      { id: "tmp", protectedPaths: [`${cfg}/tmp/paste-live.png`] },
    ]);
    assert.match(notices.at(-1) ?? "", /实际释放 1\.0 KB.*已保留 1 个草稿引用附件/);

    // 模拟占用失败时：不产生释放成功通知，如实上报错误
    notices.length = 0;
    errors.length = 0;
    blockClear = true;
    await act(async () => bulkBtn!.click());
    assert.equal(notices.filter(Boolean).length, 0, "占用失败时不得声称已释放空间");
    assert.match(errors.filter(Boolean).at(-1) ?? "", /未释放空间/);
  } finally {
    await act(async () => root.unmount());
    dom.window.close();
    for (const [k, d] of restore) {
      if (d) Object.defineProperty(globalThis, k, d);
      else Reflect.deleteProperty(globalThis, k);
    }
  }
});

test("safeLocalGet/Set/Remove 在正常存储、配额写满与 SecurityError 下均不抛异常", () => {
  const prev = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  try {
    const map = new Map<string, string>();
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      value: {
        getItem: (k: string) => map.get(k) ?? null,
        setItem: (k: string, v: string) => map.set(k, v),
        removeItem: (k: string) => map.delete(k),
      },
    });
    assert.equal(safeLocalGet("k1"), null);
    safeLocalSet("k1", "v1");
    assert.equal(safeLocalGet("k1"), "v1");
    safeLocalRemove("k1");
    assert.equal(safeLocalGet("k1"), null);

    // QuotaExceededError / 存储方法抛错
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      value: {
        getItem: () => {
          throw new Error("SecurityError");
        },
        setItem: () => {
          throw new Error("QuotaExceededError");
        },
        removeItem: () => {
          throw new Error("SecurityError");
        },
      },
    });
    assert.equal(safeLocalGet("k1"), null);
    assert.doesNotThrow(() => safeLocalSet("k1", "v2"));
    assert.doesNotThrow(() => safeLocalRemove("k1"));

    // 访问 globalThis.localStorage getter 本身抛 SecurityError
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      get() {
        throw new Error("SecurityError: storage disabled");
      },
    });
    assert.equal(safeLocalGet("k1"), null);
    assert.doesNotThrow(() => safeLocalSet("k1", "v3"));
    assert.doesNotThrow(() => safeLocalRemove("k1"));
  } finally {
    if (prev) Object.defineProperty(globalThis, "localStorage", prev);
    else delete (globalThis as Record<string, unknown>).localStorage;
  }
});
