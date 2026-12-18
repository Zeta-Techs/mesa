import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";
import { build } from "esbuild";
import { JSDOM } from "jsdom";

async function mount() {
  const calls: Array<{ command: string; args: Record<string, any> }> = [];
  const versions = ["new", "old"].map((id, index) => ({
    id, path: "outline.md", savedAt: `2026-11-${12 - index}T14:00:00+08:00`, note: index ? "导师看过" : "调整第 3 节", source: "综述大纲", workspaceId: "step", sha256: id,
  }));
  const file = { path: "outline.md", exists: true, tracked: false, versions };
  const files = [file];
  let exportTarget: string | null = "/chosen/outline-copy.md";
  let exportError: string | null = null;
  const bundle = await build({
    stdin: { contents: "export {createElement, act} from 'react'; export {createRoot} from 'react-dom/client'; export {FileVersionsButton, FileVersionsPanel} from './src/components/FileVersions'; export {PathMoveImpactModal, PathMoveFollowupBanner, prepareOrExecutePathMove} from './src/components/PathMoveImpactModal'; export {isBusyWriterSaveError, moveImpactNeedsConfirmation, WORKSPACE_CANDIDATE_WRITEBACK_NOTE} from './src/version-scope';", resolveDir: process.cwd(), loader: "tsx" },
    bundle: true, write: false, format: "cjs", platform: "node", jsx: "automatic",
    external: ["react", "react-dom/client", "react/jsx-runtime"],
    plugins: [{ name: "versions-host", setup(builder) {
      builder.onResolve({ filter: /^@tauri-apps\/api\/core$/ }, () => ({ path: "invoke", namespace: "stub" }));
      builder.onResolve({ filter: /^\.\/ProjectFilePreview$/ }, () => ({ path: "preview", namespace: "stub" }));
      builder.onResolve({ filter: /^\.\/TextVersionCompare$/ }, () => ({ path: "text-compare", namespace: "stub" }));
      builder.onResolve({ filter: /^\.\/ImageVersionCompare$/ }, () => ({ path: "image-compare", namespace: "stub" }));
      builder.onResolve({ filter: /^\.\/ConfirmDialog$/ }, () => ({ path: "confirm", namespace: "stub" }));
      builder.onResolve({ filter: /^\.\.\/project-file-open$/ }, () => ({ path: "open", namespace: "stub" }));
      builder.onLoad({ filter: /.*/, namespace: "stub" }, (args) => ({ loader: "jsx", contents: args.path === "invoke"
        ? "export class Resource {} export class Channel {} export const invoke=(command,args)=>globalThis.__versionsInvoke(command,args);"
        : args.path === "confirm" ? "export const confirmDialog=async()=>true;"
          : args.path === "text-compare" ? "export default function Compare(props){return <div data-text-compare>{'- '+props.before}{'+ '+props.after}</div>;}"
          : args.path === "image-compare" ? "export default function Compare(props){return <div data-image-before={props.before} data-image-after={props.after}/>;}"
          : args.path === "open" ? "export const showProjectFile=async(args)=>globalThis.__versionsInvoke('open_sidebar',args);"
          : "export default function Preview(props){return <div data-preview={props.path} data-readonly={props.readOnly} data-quiet-header={String(props.hideReadOnlyToolbar)}>历史内容</div>;}" }));
    } }],
  });
  const dom = new JSDOM('<div id="root"></div>', { url: "http://localhost/", pretendToBeVisual: true });
  const restore: Array<[string, PropertyDescriptor | undefined]> = [];
  for (const [key, value] of Object.entries({
    window: dom.window, document: dom.window.document, navigator: dom.window.navigator, HTMLElement: dom.window.HTMLElement, Node: dom.window.Node,
    localStorage: dom.window.localStorage, IS_REACT_ACT_ENVIRONMENT: true,
    requestAnimationFrame: dom.window.requestAnimationFrame.bind(dom.window), cancelAnimationFrame: dom.window.cancelAnimationFrame.bind(dom.window),
    __versionsInvoke: async (command: string, args: Record<string, any>) => {
      calls.push({ command, args });
      if (command === "file_versions") return { root: "/project", files: args.path ? files.filter((file) => args.path === file.path || args.path === `/project/${file.path}`) : files };
      if (command === "file_version_preview") return `/cache/${args.versionId}/outline.md`;
      if (command === "file_version_compare") return args.image
        ? { before: null, after: null, beforePath: "/cache/before.png", afterPath: "/cache/after.png" }
        : { before: "old paragraph", after: "new paragraph", beforePath: null, afterPath: null };
      if (command === "file_version_export") { if (exportError) throw new Error(exportError); return exportTarget; }
      if (command === "file_version_update") {
        if (args.action === "track") file.tracked = true;
        if (args.action === "untrack") file.tracked = false;
        if (args.action === "rename") file.versions[0].note = args.note;
        if (args.action === "delete") file.versions = file.versions.filter((version) => version.id !== args.versionId);
      }
      return null;
    },
  })) {
    restore.push([key, Object.getOwnPropertyDescriptor(globalThis, key)]);
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  }
  const compiled = { exports: {} as Record<string, any> };
  new Function("require", "module", "exports", bundle.outputFiles[0].text)(createRequire(import.meta.url), compiled, compiled.exports);
  const {
    createElement,
    act,
    createRoot,
    FileVersionsButton,
    FileVersionsPanel,
    PathMoveImpactModal,
    PathMoveFollowupBanner,
    prepareOrExecutePathMove,
    isBusyWriterSaveError,
    moveImpactNeedsConfirmation,
    WORKSPACE_CANDIDATE_WRITEBACK_NOTE,
  } = compiled.exports;
  const root = createRoot(dom.window.document.getElementById("root")!);
  const document = dom.window.document;
  let customInvoke: ((command: string, args: Record<string, any>) => any) | null = null;
  const origInvoke = (globalThis as any).__versionsInvoke;
  (globalThis as any).__versionsInvoke = async (command: string, args: Record<string, any>) => {
    if (customInvoke) {
      const handled = await customInvoke(command, args);
      if (handled !== undefined) {
        calls.push({ command, args });
        return handled;
      }
    }
    return origInvoke(command, args);
  };
  return {
    createElement,
    act,
    root,
    FileVersionsButton,
    FileVersionsPanel,
    PathMoveImpactModal,
    PathMoveFollowupBanner,
    prepareOrExecutePathMove,
    isBusyWriterSaveError,
    moveImpactNeedsConfirmation,
    WORKSPACE_CANDIDATE_WRITEBACK_NOTE,
    calls,
    document,
    file,
    files,
    setCustomInvoke: (fn: ((command: string, args: Record<string, any>) => any) | null) => {
      customInvoke = fn;
    },
    setExportTarget: (value: string | null) => { exportTarget = value; },
    setExportError: (value: string | null) => { exportError = value; },
    body: () => document.body.textContent ?? "",
    button: (label: string) => [...document.querySelectorAll("button")].find((button) => button.textContent?.trim() === label)!,
    setValue(element: HTMLInputElement | HTMLSelectElement, value: string) {
      Object.getOwnPropertyDescriptor(Object.getPrototypeOf(element), "value")!.set!.call(element, value);
      element.dispatchEvent(new dom.window.Event(element instanceof dom.window.HTMLSelectElement ? "change" : "input", { bubbles: true }));
    },
    async cleanup() {
      await act(async () => root.unmount()); dom.window.close();
      for (const [key, descriptor] of restore) {
        if (descriptor) Object.defineProperty(globalThis, key, descriptor);
        else Reflect.deleteProperty(globalThis, key);
      }
    },
  };
}

test("步骤卡只显示短入口并打开已有文件侧栏；不创建弹窗、不留存就可看文件", async () => {
  const mounted = await mount();
  try {
    await mounted.act(async () => mounted.root.render(mounted.createElement(mounted.FileVersionsButton, { root: "/project", workspaceId: "step", lead: "补文献…" })));
    assert.equal(mounted.body(), "补文献…文件版本");
    assert.doesNotMatch(mounted.body(), /outline|做过.*轮|导师|历史内容/);
    await mounted.act(async () => mounted.button("文件版本").click());
    assert.equal(mounted.document.querySelector('[role="dialog"]'), null);
    const request = mounted.calls.find((call) => call.command === "open_sidebar")!.args;
    assert.deepEqual(request.versions, { root: "/project", workspaceId: "step" });
    assert.equal(request.path, "/project/outline.md");
    await mounted.act(async () => mounted.root.render(mounted.createElement(mounted.FileVersionsPanel, { root: "/project", workspaceId: "step" })));
    assert.ok(mounted.document.querySelector('[data-preview="/project/outline.md"]'));
    assert.ok(!mounted.calls.some((call) => call.command === "file_version_update"));
    const selected = mounted.document.querySelector<HTMLSelectElement>('select[aria-label="查看的版本"]')!;
    await mounted.act(async () => mounted.setValue(selected, "new"));
    assert.ok(mounted.document.querySelector('[data-preview="/cache/new/outline.md"]'));
    await mounted.act(async () => mounted.button("更多").click());
    await mounted.act(async () => mounted.button("保留后续版本").click());
    assert.equal(mounted.calls.find((call) => call.command === "file_version_update")?.args.action, "track");
    await mounted.act(async () => mounted.setValue(mounted.document.querySelector<HTMLSelectElement>('select[aria-label="查看的版本"]')!, "new"));
    const compare = mounted.document.querySelector<HTMLSelectElement>('select[aria-label="比较的版本"]')!;
    await mounted.act(async () => mounted.setValue(compare, "old"));
    assert.match(mounted.body(), /- old paragraph/); assert.match(mounted.body(), /\+ new paragraph/);
    await mounted.act(async () => mounted.button("另存为副本…").click());
    assert.equal(mounted.document.querySelector('input[aria-label="副本路径"]'), null);
    assert.deepEqual(mounted.calls.find((call) => call.command === "file_version_export")?.args, { root: "/project", versionId: "new" });
    assert.match(mounted.body(), /chosen\/outline-copy.md/);
    assert.match(mounted.body(), /当前文件未替换/);
    assert.ok(!mounted.calls.some((call) => /merge_workspace|workspace_sync|step_round_record|pty_write|task_launch/.test(call.command)));
  } finally { await mounted.cleanup(); }
});

test("文件选择复用聊天文件树，按目录展开且只显示文件名，可收起让正文变宽", async () => {
  const mounted = await mount();
  mounted.file.path = "notes/topic/outline.md";
  for (const version of mounted.file.versions) version.path = mounted.file.path;
  mounted.files.push({ path: "manuscript/draft.md", exists: true, tracked: false, versions: [] });
  try {
    await mounted.act(async () => mounted.root.render(mounted.createElement(mounted.FileVersionsPanel, { root: "/project", workspaceId: "step" })));
    assert.equal(mounted.document.querySelector('select[aria-label="选择文件"]'), null);
    const tree = mounted.document.querySelector('[role="tree"][aria-label="版本文件树"]')!;
    assert.ok(tree);
    assert.ok(tree.querySelector('[role="treeitem"][aria-label="notes"]'));
    assert.ok(tree.querySelector('[role="treeitem"][aria-label="topic"]'));
    assert.ok(tree.querySelector('[role="treeitem"][aria-label="outline.md"][aria-selected="true"]'));
    assert.ok(mounted.document.querySelector('[data-preview="/project/notes/topic/outline.md"]'));
    const manuscript = mounted.document.querySelector<HTMLElement>('[role="treeitem"][aria-label="manuscript"]')!;
    await mounted.act(async () => manuscript.click());
    const draft = mounted.document.querySelector<HTMLElement>('[role="treeitem"][aria-label="draft.md"]')!;
    await mounted.act(async () => draft.click());
    assert.ok(mounted.document.querySelector('[data-preview="/project/manuscript/draft.md"]'));
    await mounted.act(async () => mounted.button("文件树").click());
    assert.equal(mounted.document.querySelector('[role="tree"]'), null);
    assert.ok(mounted.document.querySelector('[data-preview="/project/manuscript/draft.md"]'));
    await mounted.act(async () => mounted.button("文件树").click());
    assert.ok(mounted.document.querySelector('[role="tree"]'));
    assert.ok(!mounted.calls.some((call) => /list_dir|fs_delete|file_version_update/.test(call.command)));
  } finally { await mounted.cleanup(); }
});

test("原文件已删除直接显示旧版；停止跟踪与删除留存分开", async () => {
  const mounted = await mount(); mounted.file.exists = false; mounted.file.tracked = true;
  try {
    await mounted.act(async () => mounted.root.render(mounted.createElement(mounted.FileVersionsPanel, { root: "/project", path: "/project/outline.md" })));
    assert.ok(mounted.document.querySelector('[data-preview="/cache/new/outline.md"]'));
    await mounted.act(async () => mounted.button("更多").click());
    assert.ok(mounted.button("留存当前这一版…").disabled);
    assert.ok(!mounted.button("保留后续版本").disabled);
    await mounted.act(async () => mounted.button("保留后续版本").click());
    assert.equal(mounted.file.versions.length, 2);
    await mounted.act(async () => mounted.button("更多").click());
    await mounted.act(async () => mounted.button("删除留存…").click());
    assert.equal(mounted.file.versions.length, 1);
    assert.deepEqual(mounted.calls.filter((call) => call.command === "file_version_update").map((call) => call.args.action), ["untrack", "delete"]);
  } finally { await mounted.cleanup(); }
});

test("版本工具栏仅保留版本选择与主要操作，菜单脱离裁切容器，旧版另存无需展开菜单", async () => {
  const mounted = await mount();
  try {
    await mounted.act(async () => mounted.root.render(mounted.createElement(mounted.FileVersionsPanel, { root: "/project", path: "/project/outline.md" })));
    assert.ok(mounted.document.querySelector('[data-quiet-header="true"]'));
    assert.equal(mounted.document.querySelector("details"), null);
    assert.equal(mounted.document.querySelector('[role="menu"]'), null);
    assert.equal(mounted.button("另存为副本…"), undefined);
    await mounted.act(async () => mounted.button("更多").click());
    const menu = mounted.document.querySelector('[role="menu"]')!;
    const panel = mounted.document.querySelector('section[aria-label="文件版本"]')!;
    assert.ok(menu);
    assert.ok(!panel.contains(menu), "菜单放到 body，不能被文件栏 overflow-hidden 裁切");
    assert.equal(mounted.button("留存当前这一版…").textContent, "留存当前这一版…");
    await mounted.act(async () => mounted.button("留存当前这一版…").click());
    assert.equal(mounted.document.querySelector('[role="menu"]'), null);
    assert.ok(mounted.document.querySelector('input[aria-label="版本备注"]'));
    await mounted.act(async () => mounted.button("取消").click());
    const selected = mounted.document.querySelector<HTMLSelectElement>('select[aria-label="查看的版本"]')!;
    await mounted.act(async () => mounted.setValue(selected, "old"));
    const exportButton = mounted.button("另存为副本…");
    assert.ok(exportButton && !exportButton.disabled);
    assert.equal(exportButton.closest('[role="menu"]'), null);
    await mounted.act(async () => exportButton.click());
    assert.equal(mounted.document.querySelector('input[aria-label="副本路径"]'), null);
    assert.match(mounted.body(), /已另存/);
    assert.ok(!mounted.calls.some((call) => call.command === "file_version_update"));
  } finally { await mounted.cleanup(); }
});

test("系统另存取消不报成功、不写版本或触发流程，失败保留原预览并可以重试", async () => {
  const mounted = await mount(); mounted.setExportTarget(null);
  try {
    await mounted.act(async () => mounted.root.render(mounted.createElement(mounted.FileVersionsPanel, { root: "/project", path: "/project/outline.md" })));
    await mounted.act(async () => mounted.setValue(mounted.document.querySelector<HTMLSelectElement>('select[aria-label="查看的版本"]')!, "old"));
    await mounted.act(async () => mounted.button("另存为副本…").click());
    assert.doesNotMatch(mounted.body(), /已另存/);
    assert.ok(mounted.document.querySelector('[data-preview="/cache/old/outline.md"]'));
    assert.ok(!mounted.button("另存为副本…").disabled);
    mounted.setExportError("这个文件名已存在，请换一个名字；现稿未覆盖");
    await mounted.act(async () => mounted.button("另存为副本…").click());
    assert.match(mounted.body(), /现稿未覆盖/);
    assert.doesNotMatch(mounted.body(), /已另存/);
    assert.ok(mounted.document.querySelector('[data-preview="/cache/old/outline.md"]'));
    mounted.setExportError(null);
    mounted.setExportTarget("/another-folder/result.md");
    await mounted.act(async () => mounted.button("另存为副本…").click());
    assert.match(mounted.body(), /another-folder\/result.md/);
    assert.ok(!mounted.calls.some((call) => /file_version_update|merge_workspace|pty_write/.test(call.command)));
  } finally { await mounted.cleanup(); }
});

test("一份旧版即可和现稿比较，左右标清，可刷新或退出，不更改文件", async () => {
  const mounted = await mount(); mounted.file.versions = mounted.file.versions.slice(0, 1);
  try {
    await mounted.act(async () => mounted.root.render(mounted.createElement(mounted.FileVersionsPanel, { root: "/project", path: "/project/outline.md" })));
    await mounted.act(async () => mounted.setValue(mounted.document.querySelector<HTMLSelectElement>('select[aria-label="查看的版本"]')!, "new"));
    assert.ok(mounted.button("和现稿比较"));
    await mounted.act(async () => mounted.button("和现稿比较").click());
    assert.deepEqual(mounted.calls.find((call) => call.command === "file_version_compare")?.args, { root: "/project", from: "new", to: null, image: false });
    assert.match(mounted.body(), /左：调整第 3 节/); assert.match(mounted.body(), /右：当前文件（磁盘已保存）/);
    await mounted.act(async () => mounted.button("刷新对照").click());
    assert.equal(mounted.calls.filter((call) => call.command === "file_version_compare").length, 2);
    await mounted.act(async () => mounted.button("结束比较").click());
    assert.ok(mounted.document.querySelector('[data-preview="/cache/new/outline.md"]'));
    assert.ok(!mounted.calls.some((call) => /file_version_update|save_file|merge_workspace/.test(call.command)));
  } finally { await mounted.cleanup(); }
});

test("图片比较使用成对冻结图片，不把现稿写成新版本", async () => {
  const mounted = await mount(); mounted.file.path = "figure.png";
  for (const version of mounted.file.versions) version.path = "figure.png";
  try {
    await mounted.act(async () => mounted.root.render(mounted.createElement(mounted.FileVersionsPanel, { root: "/project", path: "/project/figure.png" })));
    await mounted.act(async () => mounted.setValue(mounted.document.querySelector<HTMLSelectElement>('select[aria-label="查看的版本"]')!, "old"));
    await mounted.act(async () => mounted.button("和现稿比较").click());
    assert.ok(mounted.document.querySelector('[data-image-before="/cache/before.png"][data-image-after="/cache/after.png"]'));
    assert.deepEqual(mounted.calls.find((call) => call.command === "file_version_compare")?.args, { root: "/project", from: "old", to: null, image: true });
  } finally { await mounted.cleanup(); }
});

test("切换保留或修改备注刷新索引时保留正在查看与对照的版本", async () => {
  const mounted = await mount();
  try {
    await mounted.act(async () => mounted.root.render(mounted.createElement(mounted.FileVersionsPanel, { root: "/project", path: "/project/outline.md" })));
    const selected = () => mounted.document.querySelector<HTMLSelectElement>('select[aria-label="查看的版本"]')!;
    await mounted.act(async () => mounted.setValue(selected(), "new"));
    const compare = () => mounted.document.querySelector<HTMLSelectElement>('select[aria-label="比较的版本"]')!;
    await mounted.act(async () => mounted.setValue(compare(), "old"));
    assert.equal(selected().value, "new");
    assert.equal(compare().value, "old");
    await mounted.act(async () => mounted.button("更多").click());
    await mounted.act(async () => mounted.button("保留后续版本").click());
    assert.equal(selected().value, "new", "勾保留后续版本后不跳回当前文件");
    assert.equal(compare().value, "old", "勾保留后续版本后不清空比较版本");
    await mounted.act(async () => mounted.button("更多").click());
    await mounted.act(async () => mounted.button("备注…").click());
    await mounted.act(async () => mounted.setValue(mounted.document.querySelector<HTMLInputElement>('input[aria-label="版本备注"]')!, "新备注"));
    await mounted.act(async () => mounted.button("保存").click());
    assert.equal(selected().value, "new", "改备注后仍停留在原版本");
    assert.equal(compare().value, "old", "改备注后仍维持对照状态");
  } finally { await mounted.cleanup(); }
});

test("单文件版本面板传入 onClose 时在顶部次工具条原地展示返回文件按钮", async () => {
  const mounted = await mount();
  const closed: Array<string | undefined> = [];
  try {
    await mounted.act(async () =>
      mounted.root.render(
        mounted.createElement(mounted.FileVersionsPanel, {
          root: "/project",
          path: "/project/outline.md",
          onClose: (p?: string) => closed.push(p),
        }),
      ),
    );
    const backBtn = mounted.button("返回文件");
    assert.ok(backBtn, "单文件版本视图原地提供返回文件按钮");
    await mounted.act(async () => backBtn.click());
    assert.deepEqual(closed, ["/project/outline.md"]);
  } finally { await mounted.cleanup(); }
});

test("传入 initialPath 时保留内置文件树并默认定位到当前文件，返回文件附带文件清单", async () => {
  const mounted = await mount();
  const closed: Array<{ path?: string; files?: string[] }> = [];
  try {
    await mounted.act(async () =>
      mounted.root.render(
        mounted.createElement(mounted.FileVersionsPanel, {
          root: "/project",
          initialPath: "/project/artifacts/pdf-page-1.png",
          onClose: (p?: string, all?: string[]) => closed.push({ path: p, files: all }),
        }),
      ),
    );
    assert.ok(mounted.button("文件树"), "未锁定单文件时保留文件树开关");
    assert.ok(mounted.document.querySelector('[role="tree"]'), "默认展开左侧文件树");
    assert.match(mounted.body(), /pdf-page-1\.png/);
    await mounted.act(async () => mounted.button("返回文件").click());
    assert.equal(closed.length, 1);
    assert.equal(closed[0].path, "/project/artifacts/pdf-page-1.png");
    assert.ok(closed[0].files?.includes("/project/artifacts/pdf-page-1.png"));
    assert.ok(closed[0].files?.includes("/project/outline.md"));
  } finally { await mounted.cleanup(); }
});

test("R08 / V08A：版本覆盖范围说明清楚区分四种历史机制与工作树候选边界，且重命名已引用材料提供差异预览与定位复核", async () => {
  const mounted = await mount();
  try {
    await mounted.act(async () =>
      mounted.root.render(
        mounted.createElement(mounted.FileVersionsPanel, {
          root: "/project",
          workspaceId: "step",
          path: "/project/outline.md",
        }),
      ),
    );
    assert.equal(mounted.document.querySelector("details"), null);
    assert.ok(mounted.body().includes(mounted.WORKSPACE_CANDIDATE_WRITEBACK_NOTE));
    await mounted.act(async () => mounted.button("覆盖范围").click());
    for (const title of ["编辑器撤销", "文件版本留存", "整轮对话检查点", "Git 提交历史"]) {
      assert.ok(mounted.body().includes(title), `缺少机制说明: ${title}`);
    }
    assert.match(mounted.body(), /外部未留存改动不保证有历史/);

    const sampleImpact = {
      oldPath: "/project/tables/raw.csv",
      newPath: "/project/tables/table-2.csv",
      oldRelPath: "tables/raw.csv",
      newRelPath: "tables/table-2.csv",
      isDir: false,
      activeWriterBusy: false,
      busyReason: null,
      affectedSchedules: ["每日数据巡检"],
      configUpdates: [
        {
          location: "步骤「数据分析」输入",
          oldValue: "tables/raw.csv",
          newValue: "tables/table-2.csv",
        },
      ],
      safeLinkRewrites: [
        {
          referrerAbsPath: "/project/manuscript/draft.md",
          referrerRelPath: "manuscript/draft.md",
          line: 4,
          oldLink: "../tables/raw.csv#L2",
          newLink: "../tables/table-2.csv#L2",
        },
      ],
      manualReviewRefs: [
        {
          referrerAbsPath: "/project/scripts/analyze.py",
          referrerRelPath: "scripts/analyze.py",
          line: 2,
          snippet: 'df = pd.read_csv("tables/raw.csv")',
          reason: "脚本或文本路径引用（可能含动态拼接），建议人工核对",
        },
      ],
    };
    const sampleReceipt = {
      oldPath: sampleImpact.oldPath,
      newPath: sampleImpact.newPath,
      newRelPath: sampleImpact.newRelPath,
      updatedConfigCount: 1,
      updatedMarkdownFiles: ["manuscript/draft.md"],
      manualReviewRefs: sampleImpact.manualReviewRefs,
    };

    mounted.setCustomInvoke((command) => {
      if (command === "fs_inspect_path_move_impact") return sampleImpact;
      if (command === "fs_apply_move_with_rewrites") return sampleReceipt;
      return undefined;
    });

    const prepared = await mounted.prepareOrExecutePathMove({
      path: "/project/tables/raw.csv",
      newNameOrDestDir: "table-2.csv",
      opKind: "rename",
      isDir: false,
      root: "/project",
    });
    assert.equal(prepared.kind, "needs_confirm");

    let completedReceipt: any = null;
    await mounted.act(async () =>
      mounted.root.render(
        mounted.createElement(mounted.PathMoveImpactModal, {
          pending: prepared.pending,
          root: "/project",
          onClose: () => {},
          onCompleted: (r: any) => {
            completedReceipt = r;
          },
        }),
      ),
    );
    assert.match(mounted.body(), /manuscript\/draft\.md/);
    assert.match(mounted.body(), /\.\.\/tables\/raw\.csv#L2/);
    assert.match(mounted.body(), /\.\.\/tables\/table-2\.csv#L2/);
    assert.match(mounted.body(), /scripts\/analyze\.py:2/);

    await mounted.act(async () => mounted.button("确认重命名").click());
    assert.ok(completedReceipt);
    const applyCall = mounted.calls.find((c) => c.command === "fs_apply_move_with_rewrites")!;
    assert.deepEqual(applyCall.args, {
      path: "/project/tables/raw.csv",
      newNameOrDestDir: "table-2.csv",
      opKind: "rename",
      root: "/project",
      applyConfigUpdates: true,
      applyMarkdownRelPaths: ["manuscript/draft.md"],
      allowWhileBusy: false,
    });

    const located: Array<{ absPath: string; relPath: string; line?: number }> = [];
    await mounted.act(async () =>
      mounted.root.render(
        mounted.createElement(mounted.PathMoveFollowupBanner, {
          receipt: completedReceipt,
          root: "/project",
          onLocateFile: (absPath: string, relPath: string, line?: number) =>
            located.push({ absPath, relPath, line }),
          onDismiss: () => {},
        }),
      ),
    );
    assert.match(mounted.body(), /已改名为 tables\/table-2\.csv/);
    const reviewBtn = [...mounted.document.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("scripts/analyze.py:2"),
    )!;
    assert.ok(reviewBtn, "关联复核条提供具体脚本行定位入口");
    await mounted.act(async () => reviewBtn.click());
    assert.deepEqual(located, [
      {
        absPath: "/project/scripts/analyze.py",
        relPath: "scripts/analyze.py",
        line: 2,
      },
    ]);
  } finally {
    await mounted.cleanup();
  }
});

test("R08 / V08B：忙碌写者默认阻断改名直到显式确认，无引用改名零弹窗直通，双写保护错误精准识别", async () => {
  const mounted = await mount();
  try {
    assert.equal(
      mounted.isBusyWriterSaveError(
        "当前目录存在正在运行的可写任务或长作业，为防止双写撞车已暂停直接覆盖。可先另存为新文件，或待写者停止后再保存。",
      ),
      true,
    );
    assert.equal(mounted.isBusyWriterSaveError("文件超过 256 KB"), false);

    const quietImpact = {
      oldPath: "/project/notes.md",
      newPath: "/project/notes-v2.md",
      oldRelPath: "notes.md",
      newRelPath: "notes-v2.md",
      isDir: false,
      activeWriterBusy: false,
      busyReason: null,
      affectedSchedules: [],
      configUpdates: [],
      safeLinkRewrites: [],
      manualReviewRefs: [],
    };
    assert.equal(mounted.moveImpactNeedsConfirmation(quietImpact), false);

    const busyImpact = {
      ...quietImpact,
      activeWriterBusy: true,
      busyReason: "当前目录存在正在运行的可写任务或长作业",
    };
    assert.equal(mounted.moveImpactNeedsConfirmation(busyImpact), true);

    mounted.setCustomInvoke((command) => {
      if (command === "fs_apply_move_with_rewrites") {
        return {
          oldPath: busyImpact.oldPath,
          newPath: busyImpact.newPath,
          newRelPath: busyImpact.newRelPath,
          updatedConfigCount: 0,
          updatedMarkdownFiles: [],
          manualReviewRefs: [],
        };
      }
      return undefined;
    });

    await mounted.act(async () =>
      mounted.root.render(
        mounted.createElement(mounted.PathMoveImpactModal, {
          pending: {
            path: busyImpact.oldPath,
            newNameOrDestDir: "notes-v2.md",
            opKind: "rename",
            isDir: false,
            impact: busyImpact,
          },
          root: "/project",
          onClose: () => {},
          onCompleted: () => {},
        }),
      ),
    );
    assert.match(mounted.body(), /检测到正在运行的可写任务或长作业/);
    assert.equal(mounted.button("确认重命名").disabled, true);
    const ackBox = mounted.document.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
    await mounted.act(async () => ackBox.click());
    assert.equal(mounted.button("确认重命名").disabled, false);
    await mounted.act(async () => mounted.button("确认重命名").click());
    const applyCall = mounted.calls.find((c) => c.command === "fs_apply_move_with_rewrites")!;
    assert.equal(applyCall.args.allowWhileBusy, true);
  } finally {
    await mounted.cleanup();
  }
});
