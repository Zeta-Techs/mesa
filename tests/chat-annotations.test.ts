import assert from "node:assert/strict";
import test from "node:test";
import {
  annotationImagePaths,
  annotationLocationLabel,
  annotationSummaryText,
  describeImageRegion,
  formatAnnotationsPayload,
  groupImageAnnotationBoxes,
  imageAnnotationsForFile,
  makeImageAnnotation,
  makeTextAnnotation,
  sanitizeStoredAnnotations,
  textAnnotationsForFile,
  useChatAnnotationsStore,
} from "../src/chat-annotations.ts";

test("文字批注构造、来源标签、摘要与按文件筛选", () => {
  const md = makeTextAnnotation({
    excerpt: "  4.10 审查报告与处理意见  ",
    comment: "  精简成三句话  ",
    fileName: "user-guide.md",
    filePath: "/proj/docs/user-guide.md",
  });
  assert.equal(md.kind, "text");
  assert.equal(md.excerpt, "4.10 审查报告与处理意见");
  assert.equal(md.comment, "精简成三句话");
  assert.equal(annotationLocationLabel(md), "user-guide.md");
  assert.equal(annotationSummaryText(md), "user-guide.md · “精简成三句话”");

  const code = makeTextAnnotation({
    excerpt: "const x = 1;\nconst y = 2;",
    comment: "改成 const total = x + y",
    fileName: "calc.ts",
    filePath: "/proj/src/calc.ts",
    line: 12,
    endLine: 15,
  });
  assert.equal(annotationLocationLabel(code), "calc.ts:12-15");

  const singleLine = makeTextAnnotation({
    excerpt: "let a = 1;",
    comment: "用 const",
    fileName: "calc.ts",
    line: 8,
    endLine: 8,
  });
  assert.equal(annotationLocationLabel(singleLine), "calc.ts:8");

  const pdf = makeTextAnnotation({
    excerpt: "Interfacial resistance drops by 40%.",
    comment: "核对表 2 数值",
    fileName: "paper.pdf",
    filePath: "/proj/papers/paper.pdf",
    page: 3,
  });
  assert.equal(annotationLocationLabel(pdf), "paper.pdf · 第 3 页");

  const matched = textAnnotationsForFile([md, code, pdf], "/proj/docs/user-guide.md", "user-guide.md");
  assert.deepEqual(matched.map((m) => m.id), [md.id]);
});

test("多条批注结构化拼装、图片路径去重与存储清洗", () => {
  const a1 = makeTextAnnotation({
    excerpt: "第一段\n第二行",
    comment: "合并为一句",
    fileName: "draft.md",
  });
  const a2 = makeTextAnnotation({
    excerpt: "fig caption",
    comment: "补单位",
    fileName: "paper.pdf",
    page: 2,
  });
  const out = formatAnnotationsPayload([a1, a2], "整体语气再简洁一点");
  assert.equal(
    out,
    [
      "请按以下 2 条批注处理：",
      "",
      "1. 《draft.md》",
      "   > 第一段",
      "   > 第二行",
      "   批注：合并为一句",
      "",
      "2. 《paper.pdf · 第 2 页》",
      "   > fig caption",
      "   批注：补单位",
      "",
      "整体语气再简洁一点",
    ].join("\n"),
  );
  assert.equal(formatAnnotationsPayload([], "  单独问题  "), "单独问题");

  const imgs = annotationImagePaths([
    { ...a1, kind: "image", markedPath: "/tmp/m1.png" },
    { ...a2, kind: "image", markedPath: "/tmp/m1.png" },
    { ...a2, id: "a3", kind: "image", markedPath: "/tmp/m2.png" },
  ]);
  assert.deepEqual(imgs, ["/tmp/m1.png", "/tmp/m2.png"]);

  const cleaned = sanitizeStoredAnnotations([
    null,
    { id: "", kind: "text", fileName: "a.md", excerpt: "x", comment: "y" },
    { id: "bad", kind: "audio", fileName: "a.md", excerpt: "x", comment: "y" },
    { id: "ok", kind: "text", fileName: "a.md", filePath: "/p/a.md", line: 4, excerpt: "hello", comment: "改" },
  ]);
  assert.equal(cleaned.length, 1);
  assert.equal(cleaned[0].id, "ok");
  assert.equal(cleaned[0].line, 4);
});

test("useChatAnnotationsStore 按对话作用域增改删清与失败回滚", () => {
  const store = useChatAnnotationsStore.getState();
  const s1 = "test-scope-1";
  const s2 = "test-scope-2";
  store.clear(s1);
  store.clear(s2);

  const item1 = makeTextAnnotation({ excerpt: "A", comment: "原意见", fileName: "a.md" });
  const item2 = makeTextAnnotation({ excerpt: "B", comment: "第二条", fileName: "b.md" });
  assert.equal(store.add(s1, item1), 1);
  assert.equal(store.add(s1, item2), 2);
  assert.equal(store.add(s2, item1), 1);

  store.updateComment(s1, item1.id, "  更新后意见  ");
  assert.equal(useChatAnnotationsStore.getState().byScope[s1]?.[0].comment, "更新后意见");

  store.remove(s1, item2.id);
  assert.equal(useChatAnnotationsStore.getState().byScope[s1]?.length, 1);

  const snapshot = [...(useChatAnnotationsStore.getState().byScope[s1] ?? [])];
  store.clear(s1);
  assert.equal(useChatAnnotationsStore.getState().byScope[s1], undefined);
  assert.equal(useChatAnnotationsStore.getState().byScope[s2]?.length, 1, "清理不影响其他对话");

  // 失败回滚：插在用户随后新加的批注前面且不重复
  const fresh = makeTextAnnotation({ excerpt: "C", comment: "新加", fileName: "c.md" });
  store.add(s1, fresh);
  store.restore(s1, snapshot);
  assert.deepEqual(
    useChatAnnotationsStore.getState().byScope[s1]?.map((x) => x.id),
    [item1.id, fresh.id],
  );

  store.clear(s1);
  store.clear(s2);
});

test("图片原位区域批注：混合文字+图片统一编号、更新区域同步坐标、按图筛选", () => {
  const txt = makeTextAnnotation({
    excerpt: "实验步骤第一段",
    comment: "补温度条件",
    fileName: "draft.md",
    filePath: "/proj/draft.md",
  });
  const img1 = makeImageAnnotation({
    region: { x: 100, y: 50, w: 300, h: 200, width: 1000, height: 500 },
    comment: "左侧颗粒偏暗",
    fileName: "sheet.png",
    filePath: "/proj/figures/sheet.png",
  });
  const img2 = makeImageAnnotation({
    region: { x: 500, y: 250, w: 200, h: 150, width: 1000, height: 500 },
    comment: "键长拉长",
    fileName: "sheet.png",
    filePath: "/proj/figures/sheet.png",
  });

  assert.equal(describeImageRegion(img1.region!), "横向 10%–40%、纵向 10%–50%");
  const forSheet = imageAnnotationsForFile([txt, img1, img2], "/proj/figures/sheet.png", "sheet.png");
  assert.deepEqual(
    forSheet.map((x) => [x.number, x.annotation.id]),
    [
      [2, img1.id],
      [3, img2.id],
    ],
    "图片上展示的编号与混合批注全局 1-based 序号一致",
  );
  const grouped = groupImageAnnotationBoxes([txt, img1, img2]);
  assert.equal(grouped.length, 1, "同一张图的多个框合并为一组导出单张图");
  assert.deepEqual(
    grouped[0].marks.map((m) => (m.kind === "box" ? m.n : -1)),
    [2, 3],
  );

  const formatted = formatAnnotationsPayload([txt, img1, img2], "");
  assert.equal(
    formatted,
    [
      "请按以下 3 条批注处理：",
      "",
      "1. 《draft.md》",
      "   > 实验步骤第一段",
      "   批注：补温度条件",
      "",
      "2. 《sheet.png》（图片框 2：横向 10%–40%、纵向 10%–50%）",
      "   批注：左侧颗粒偏暗",
      "",
      "3. 《sheet.png》（图片框 3：横向 50%–70%、纵向 50%–80%）",
      "   批注：键长拉长",
    ].join("\n"),
  );

  const store = useChatAnnotationsStore.getState();
  const scope = "test-img-region";
  store.clear(scope);
  store.add(scope, img1);
  store.updateRegion(scope, img1.id, { x: 200, y: 100, w: 400, h: 200, width: 1000, height: 500 });
  const updated = useChatAnnotationsStore.getState().byScope[scope]?.[0];
  assert.equal(updated?.excerpt, "横向 20%–60%、纵向 20%–60%");
  store.clear(scope);
});
