import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { build } from "esbuild";
import { JSDOM } from "jsdom";

const bundle = await build({
  stdin: {
    contents: `export { createElement, act } from 'react'; export { createRoot } from 'react-dom/client';
      export { default as Panel } from './src/components/WritingDraftGatePanel';
      export { sealWritingDraftGate } from './src/writing-draft-gate';`,
    resolveDir: process.cwd(),
    loader: "tsx",
  },
  bundle: true, write: false, format: "cjs", platform: "node", jsx: "automatic",
  external: ["react", "react-dom", "react-dom/client", "react/jsx-runtime"],
  plugins: [{ name: "writing-ipc", setup(builder) {
    builder.onResolve({ filter: /^@tauri-apps\// }, ({ path }) => ({ path, namespace: "tauri" }));
    builder.onLoad({ filter: /.*/, namespace: "tauri" }, () => ({
      contents: "export const invoke = (...args) => globalThis.__writingInvoke(...args); export const listen = async () => () => {};",
    }));
  } }],
});
const req = createRequire(import.meta.url);
const moduleResult = { exports: {} as Record<string, unknown> };
new Function("require", "exports", "module", bundle.outputFiles[0].text)(req, moduleResult.exports, moduleResult);
const { createElement, act, createRoot, Panel, sealWritingDraftGate } = moduleResult.exports as {
  createElement: typeof import("react").createElement;
  act: typeof import("react").act;
  createRoot: typeof import("react-dom/client").createRoot;
  Panel: typeof import("../src/components/WritingDraftGatePanel").default;
  sealWritingDraftGate: typeof import("../src/writing-draft-gate").sealWritingDraftGate;
};

const digest = (text: string) => createHash("sha256").update(text).digest("hex");

test("R45 真实试写面板落盘校准、保留 A/B 条件，补 C 的换版只失效依赖章节", async () => {
  const dom = new JSDOM("<!DOCTYPE html><div id='root'></div>");
  const previous = { window: globalThis.window, document: globalThis.document, IS_REACT_ACT_ENVIRONMENT: Reflect.get(globalThis, "IS_REACT_ACT_ENVIRONMENT") };
  Object.assign(globalThis, { window: dom.window, document: dom.window.document, IS_REACT_ACT_ENVIRONMENT: true });
  const projectRoot = "C:/science/project";
  const worktreeRoot = "C:/science/worktree";
  const scope = { id: "working-copy", projectRoot, worktreeRoot, isWindows: true };
  const draftPath = worktreeRoot + "/manuscript/draft.md";
  const manuscript = "# Review\n\n## Comparison across conditions {#sec-s1}\n\nC1 reports each condition separately [@A; @B].\n\n## Independent baseline {#sec-s2}\n\nC2 reports a distinct baseline [@D]. Earlier reviews summarize the context [@Review2020].";
  const files = new Map<string, string>([
    [worktreeRoot + "/outline.md", "# 大纲\n## 核心论点\nC1\n## 对照条件\n- C1 各条件并列\n- 拟引用（可写）：[@A; @B]；仅线索：[@C]\n## 既有基准\n- C2 基准\n- 拟引用（可写）：[@D; @Review2020]"],
    [worktreeRoot + "/manuscript/sections.json", JSON.stringify([{ id: "S1", title: "对照条件", minWords: 3 }, { id: "S2", title: "既有基准" }])],
    [worktreeRoot + "/references.bib", ["A", "B", "C", "D", "Review2020"].map((id) => `@article{${id}, title={${id}}}`).join("\n")],
    [projectRoot + "/papers/included.json", JSON.stringify(["A", "B", "C", "D", "Review2020"].map((id) => ({ id, decision: "included", manualDecision: true, kind: id === "Review2020" ? "review" : "research" })))],
    [projectRoot + "/notes/index.json", JSON.stringify(["A", "B", "C", "D", "Review2020"].map((id) => ({ id, bibKey: id, notePath: `notes/${id}.md`, reviewStatus: "reviewed", fulltextStatus: "fulltext" })))],
    [projectRoot + "/notes/Review2020.md", "# 综述卡\n讨论沿革，见 p.3。"],
    [projectRoot + "/papers/Review2020.pdf", "PDF Review2020 v1"],
    ...[["A", "10 mA/cm², 100 h", "p.8"], ["B", "100 mA/cm², 20 h", "表 1"], ["D", "恒定温度", "p.2"]].flatMap(([id, condition, location]) => [
      [projectRoot + `/notes/${id}.md`, `## 方法与条件\n${condition}\n## 核心发现\n原文位置 ${location}`] as const,
      [projectRoot + `/papers/${id}.pdf`, `PDF ${id} v1`] as const,
    ]),
  ]);
  const feedback: Record<string, { fingerprint: string; feedback: string }> = {};
  const calls: Record<string, unknown>[] = [];
  const notes: string[] = [];
  let mode = "section";
  Reflect.set(globalThis, "__writingInvoke", async (cmd: string, args: Record<string, string>) => {
    if (cmd === "read_file_preview" || cmd === "read_research_ledger") {
      const text = files.get(args.path);
      if (text === undefined) throw new Error("缺少文件");
      return { text, truncated: false, revision: digest(text) };
    }
    if (cmd === "spot_check_item") {
      const pdfPath = projectRoot + `/papers/${args.id}.pdf`;
      return { notePath: projectRoot + "/" + args.notePath, pdfPath, sourceVersion: digest(files.get(pdfPath)!), evidenceKind: "research" };
    }
    if (cmd === "writing_draft_gate_read") return { mode, feedback: { ...feedback } };
    if (cmd === "writing_draft_gate_save") {
      const action = args.action as unknown as { kind: string; mode: string; sectionId: string; feedback: string; fingerprint: string; sources: unknown[] };
      calls.push(action);
      if (action.kind === "feedback") feedback[action.sectionId] = { feedback: action.feedback, fingerprint: action.fingerprint };
      if (action.kind === "mode") mode = action.mode;
      return { mode, feedback: { ...feedback } };
    }
    throw new Error(cmd);
  });
  const container = dom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const button = (name: string) => container.querySelector<HTMLButtonElement>(`button[aria-label="${name}"]`)!;
  const click = (name: string) => act(async () => { button(name).click(); });
  const revision = (revision: number) => act(async () => {
    root.render(createElement(Panel, { ...scope, revision, onFeedback: (text: string) => { notes.push(text); } }));
  });

  try {
    await revision(1);
    await click("试写校准与统稿");
    await act(async () => { await new Promise<void>((resolve) => setImmediate(resolve)); });
    assert.match(container.textContent!, /建议先用「对照条件」校准/);
    await click("将推荐试写加入总体意见");
    assert.match(notes.pop()!, /只试写「对照条件」（S1）/);
    assert.equal(button("沿用这种写法 · 对照条件").disabled, true);
    files.set(draftPath, manuscript);
    await revision(2);
    await act(async () => { await new Promise<void>((resolve) => setImmediate(resolve)); });
    for (const title of ["对照条件", "既有基准"]) {
      const summary = container.querySelector<HTMLElement>(`summary[aria-label="${title}的试写状态"]`)!;
      await act(async () => { summary.click(); });
      assert.equal(summary.closest("details")?.open, true);
    }
    assert.equal(button("逐节确认").getAttribute("aria-pressed"), "true");
    assert.equal(button("批量起草").disabled, true);
    assert.match(container.textContent!, /10 mA\/cm², 100 h.+p\.8/);
    assert.match(container.textContent!, /100 mA\/cm², 20 h.+表 1/);
    assert.match(container.textContent!, /Review2020，背景综述 · p\.3/);
    await click("收窄主张为条件并列 · 对照条件");
    assert.match(notes[0], /A，10 mA\/cm², 100 h，p\.8/);
    assert.match(notes[0], /B，100 mA\/cm², 20 h，表 1/);
    await click("只改表达 · 对照条件");
    await act(async () => { await new Promise<void>((resolve) => setImmediate(resolve)); });
    assert.match(container.textContent!, /写法风格待确认 · 学术论断已确认/);
    await click("沿用这种写法 · 对照条件");
    await act(async () => { await new Promise<void>((resolve) => setImmediate(resolve)); });
    await click("批量起草");
    await act(async () => { await new Promise<void>((resolve) => setImmediate(resolve)); });
    assert.equal(mode, "batch");
    await click("只改表达 · 既有基准");
    await act(async () => { await new Promise<void>((resolve) => setImmediate(resolve)); });
    await sealWritingDraftGate(scope);
    assert.equal(calls[calls.length - 1].kind, "seal");

    files.set(projectRoot + "/papers/B.pdf", "PDF B v2");
    await revision(3);
    await act(async () => { await new Promise<void>((resolve) => setImmediate(resolve)); });
    assert.match(container.textContent!, /对照条件 · 材料或稿件已换版/);
    assert.match(container.textContent!, /同时复核摘要与结论/);
    assert.match(container.textContent!, /既有基准 · 论断已确认/);
    await assert.rejects(sealWritingDraftGate(scope), /待核验或确认论断：对照条件。到审阅页.*「试写校准与统稿」/);
    assert.equal(files.get(draftPath), manuscript);

    files.set(draftPath, manuscript.replace("[@A; @B]", "[@A; @C]"));
    await revision(4);
    await act(async () => { await new Promise<void>((resolve) => setImmediate(resolve)); });
    assert.match(container.textContent!, /引用不在已批准引文范围：C/);
    assert.match(container.textContent!, /并列条件缺少大纲绑定的来源：B/);
    assert.equal(button("沿用这种写法 · 对照条件").disabled, true);
    assert.match(container.textContent!, /既有基准 · 论断已确认/);

    const outlinePath = worktreeRoot + "/outline.md";
    files.set(projectRoot + "/outline.md", files.get(outlinePath)!.replace("[@A; @B]；仅线索：[@C]", "[@A; @B; @C]"));
    files.set(projectRoot + "/notes/C.md", "## 方法与条件\n同设备，30 h\n## 主要结果\n原文位置 p.5");
    files.set(projectRoot + "/papers/C.pdf", "PDF C v1");
    files.set(draftPath, manuscript.replace("[@A; @B]", "[@A; @B; @C]"));
    await revision(5);
    await act(async () => { await new Promise<void>((resolve) => setImmediate(resolve)); });
    assert.match(container.textContent!, /C，同设备，30 h，p.5/);
    assert.equal(button("沿用这种写法 · 对照条件").disabled, false);
    assert.match(container.textContent!, /既有基准 · 论断已确认/);
    assert.doesNotMatch(container.textContent!, /引用不在已批准引文范围：C/);

    // 大纲没按格式标可写文献：在面板里就说明怎么写，不等到保存才拦
    files.set(projectRoot + "/outline.md", files.get(outlinePath)!.replace("拟引用（可写）：[@A; @B]", "可写正文（拟引用）：[@A; @B]"));
    files.set(draftPath, manuscript);
    await revision(6);
    await act(async () => { await new Promise<void>((resolve) => setImmediate(resolve)); });
    assert.match(container.textContent!, /大纲这一节没有标出哪些文献可写。请写成「- 拟引用（可写）：\[@键\]」/);
    assert.equal(button("沿用这种写法 · 对照条件").disabled, true);
  } finally {
    await act(async () => root.unmount());
    dom.window.close();
    Object.assign(globalThis, previous);
    Reflect.deleteProperty(globalThis, "__writingInvoke");
  }
});
