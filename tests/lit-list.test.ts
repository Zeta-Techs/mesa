import assert from "node:assert/strict";
import test from "node:test";
import {
  displayFileTitle,
  listPreviewToggleLabel,
  litReadState,
  pdfLitState,
  litRowMatches,
} from "../src/lit-list.ts";

test("展示名去掉类型后缀，只剩后缀时保留原名", () => {
  assert.equal(displayFileTitle("foo.pdf"), "foo");
  assert.equal(
    displayFileTitle("A Delicately Designed Sulfide.md"),
    "A Delicately Designed Sulfide",
  );
  assert.equal(displayFileTitle("references.bib"), "references");
  assert.equal(displayFileTitle(".md"), ".md");
});

test("文献状态与搜索/筛选", () => {
  // 2026-10-13 双台账：状态=已读 > 已在清单（included.md 正典）> 已积累（reading-list.md）> 未读
  assert.equal(litReadState(true, true, true), "read");
  assert.equal(litReadState(true, false, false), "read");
  assert.equal(litReadState(false, false, true), "queued");
  assert.equal(litReadState(false, true, false), "accumulated");
  assert.equal(litReadState(false, false, false), "unread");
  assert.equal(
    litRowMatches("Tunnel Copper", "papers/a.pdf", "read", "copper", "all"),
    true,
  );
  assert.equal(
    litRowMatches("Tunnel Copper", "papers/a.pdf", "read", "zzz", "all"),
    false,
  );
  assert.equal(
    litRowMatches("Tunnel Copper", "papers/a.pdf", "read", "", "unread"),
    false,
  );
  assert.equal(
    litRowMatches("Tunnel Copper", "papers/a.pdf", "queued", "", "queued"),
    true,
  );
});

test("预览条：展开前报剩余篇数，展开后改收起", () => {
  assert.equal(listPreviewToggleLabel(false, 143), "显示全部（还有 143 篇）");
  assert.equal(listPreviewToggleLabel(true, 143), "收起");
  assert.equal(
    listPreviewToggleLabel(false, 8, "条"),
    "显示全部（还有 8 条）",
  );
});

test("PDF 行阅读状态：笔记 > 精读清单 > 积累清单 > 未读；非 PDF 恒为未读", () => {
  const pdf = "/p/papers/Boride catalysts for hydrogen evolution.pdf";
  const empty = { notes: [], included: [], readingList: [] };
  assert.equal(pdfLitState(pdf, empty), "unread");
  const t = [{ title: "Boride catalysts for hydrogen evolution" }];
  assert.equal(pdfLitState(pdf, { ...empty, readingList: t }), "accumulated");
  assert.equal(pdfLitState(pdf, { ...empty, readingList: t, included: t }), "queued");
  const notes = [{ notePath: "/p/notes/x.md", noteName: "x.md", pdfRel: "papers/Boride catalysts for hydrogen evolution.pdf" }];
  assert.equal(pdfLitState(pdf, { notes, included: t, readingList: t }), "read");
  assert.equal(pdfLitState("/p/papers/Boride catalysts for hydrogen evolution.md", { notes, included: t, readingList: t }), "unread");
  // 打开阅读区建的空骨架不算读过：回落到清单状态
  const skeleton = [{ ...notes[0], untouched: true }];
  assert.equal(pdfLitState(pdf, { notes: skeleton, included: t, readingList: t }), "queued");
});
