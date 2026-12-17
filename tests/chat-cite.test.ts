import assert from "node:assert/strict";
import test from "node:test";
import { citeLabel, citeTipText, findCitations } from "../src/chat-cite.ts";
import {
  classifyEvidenceDepth,
  createEvidenceProvenanceRegistry,
  evaluateEvidenceProvenanceFreshness,
  EvidenceJumpReturnStack,
  planNewMaterialArrivalWithoutAutoRewrite,
} from "../src/evidence-provenance.ts";
import { auditProvenanceLinksOnMaterialUpdate } from "../src/research-checks.ts";

test("认 [@key]、[@a; @b]、[-@key, p. 3]；带前缀的、链接、脚注、邮箱、纯数字、Quarto 交叉引用不认（与 citation.rs 同口径）", () => {
  const text = "见 [@doe2020] 与 [@smith21; @lee:2022]，抑制 [-@hidden9, p. 33]。[cf. @a1] [@x](https://a) [^1] me@example.com [@fig-1] [@tbl-main; @sec-2] [@123]";
  const hits = findCitations(text);
  assert.deepEqual(
    hits.map((h) => h.items.map((i) => i.key)),
    [["doe2020"], ["smith21", "lee:2022"], ["hidden9"]],
  );
  assert.deepEqual(hits[2]!.items[0], { key: "hidden9", suppressAuthor: true, locator: "p. 33" });
  for (const h of hits) assert.equal(text.slice(h.index, h.index + h.raw.length), h.raw);
});

test("胶囊上的字：一位 / 两位 / 多位作者、中文作者、抑制作者、没找到", () => {
  const item = (key: string, extra: Partial<{ suppressAuthor: boolean; locator: string | null }> = {}) => ({
    key,
    suppressAuthor: false,
    locator: null,
    ...extra,
  });
  const e = (authors: string[], year = "2020") => ({ key: "k", authors, year, title: "T" });
  assert.equal(citeLabel(e(["Smith"]), item("k")), "Smith 2020");
  assert.equal(citeLabel(e(["Smith", "Lee"]), item("k")), "Smith & Lee 2020");
  assert.equal(citeLabel(e(["Smith", "Lee", "Kim"]), item("k")), "Smith et al. 2020");
  assert.equal(citeLabel(e(["张三", "李四"]), item("k")), "张三等 2020");
  assert.equal(citeLabel(e(["Smith"]), item("k", { suppressAuthor: true, locator: "p. 3" })), "2020, p. 3");
  assert.equal(citeLabel(null, item("nope")), "@nope");
  assert.equal(citeTipText(e(["Smith", "Lee"])), "Smith、Lee · 2020\nT\n@k");
});

test("R27 / V27A：五档证据深度区分，从表 2 一个数跳转绑定版本原文和采纳意见后再回表格精确恢复行号、单元格锚点与滚动位置", () => {
  assert.equal(classifyEvidenceDepth({}), "bibliographic_only");
  assert.equal(classifyEvidenceDepth({ hasAbstract: true }), "abstract_only");
  assert.equal(classifyEvidenceDepth({ hasFulltextPdf: true }), "fulltext");
  assert.equal(
    classifyEvidenceDepth({ hasFulltextPdf: true, hasPageOrLineLocator: true }),
    "located_passage",
  );
  assert.equal(
    classifyEvidenceDepth({
      hasFulltextPdf: true,
      hasPageOrLineLocator: true,
      humanVerifiedAt: "2026-12-16T08:00:00Z",
    }),
    "human_verified",
  );

  const tip = citeTipText(
    {
      key: "zhang2024",
      authors: ["Zhang"],
      year: "2024",
      title: "PtNi HER kinetics",
      hasFulltextPdf: true,
    },
    { key: "zhang2024", suppressAuthor: false, locator: "p. 8" },
  );
  assert.match(tip, /证据深度：已定位段落/);

  const registry = createEvidenceProvenanceRegistry();
  const returnStack = new EvidenceJumpReturnStack();
  registry.registerLink({
    linkId: "lnk-table2-r3",
    manuscript: {
      anchorId: "anc-t2-r3",
      filePath: "tables/table2.md",
      version: "v3",
      line: 14,
      cellAnchor: "row-3:overpotential_10mA",
      valueText: "28 mV",
      requiresFulltextDetail: true,
    },
    evidence: {
      bibKey: "zhang2024",
      pdfPath: "papers/zhang2024.pdf",
      doi: "10.1000/zhang2024",
      boundVersion: "pdf-v1",
      boundSha256: "sha-zhang-v1",
      page: 8,
      figureOrTable: "Table S2",
      quote: "The η10 overpotential reached 28 mV in 0.5 M H2SO4.",
      depth: "human_verified",
    },
    decision: {
      decisionId: "dec-41",
      reviewId: "rev-88",
      suggestionId: "sug-2",
      summary: "仅纳入 0.5 M H2SO4 酸性介质下的几何面积归一化过电位",
      adoptedVersion: "draft-r4",
      adoptedAt: "2026-12-15T10:00:00Z",
    },
    taskbook: {
      stepName: "证据综合",
      draftRelPath: ".ccode/drafts/03-synthesis.md",
      revision: "draft-r4",
    },
    adoptedArtifact: {
      filePath: "tables/table2.md",
      formalVersion: "accept-v3",
      acceptedAt: "2026-12-15T11:00:00Z",
    },
  });

  // 从表 2 的「28 mV」跳转原文与采纳意见
  const jumped = registry.jumpFromManuscriptToEvidence(
    {
      filePath: "tables/table2.md",
      version: "v3",
      line: 14,
      cellAnchor: "row-3:overpotential_10mA",
      scrollTop: 420,
      selectionText: "28 mV",
    },
    returnStack,
  );
  assert.ok(jumped);
  assert.equal(jumped.resolved.evidence.boundVersion, "pdf-v1");
  assert.equal(jumped.resolved.evidence.page, 8);
  assert.equal(jumped.resolved.decision?.decisionId, "dec-41");
  assert.equal(jumped.resolved.taskbook?.revision, "draft-r4");
  assert.equal(registry.resolveFromDecisionId("dec-41")[0]!.manuscript.valueText, "28 mV");

  // 从原文再跳去采纳意见，再依次退回表格能精确恢复位置与滚动条
  returnStack.pushOrigin({
    filePath: "papers/zhang2024.pdf",
    version: "pdf-v1",
    line: 8,
    cellAnchor: "p.8",
    scrollTop: 180,
    selectionText: null,
  });
  const backToPdf = returnStack.popReturnLocation()!;
  assert.equal(backToPdf.filePath, "papers/zhang2024.pdf");
  const backToTable = returnStack.popReturnLocation()!;
  assert.equal(backToTable.filePath, "tables/table2.md");
  assert.equal(backToTable.version, "v3");
  assert.equal(backToTable.line, 14);
  assert.equal(backToTable.cellAnchor, "row-3:overpotential_10mA");
  assert.equal(backToTable.scrollTop, 420);
  assert.equal(backToTable.selectionText, "28 mV");
});

test("R27 / V27B：同名 PDF、版本变化、页码越界缺页与仅摘要均标「待核对」，新材料到达绝不自动改写已交付稿件", () => {
  const baseLink = {
    linkId: "lnk-1",
    manuscript: {
      anchorId: "anc-claim-1",
      filePath: "manuscript/section3.md",
      version: "v2",
      line: 42,
      cellAnchor: null,
      valueText: "28 mV",
      requiresFulltextDetail: true,
    },
    evidence: {
      bibKey: "smith2024",
      pdfPath: "papers/sub1/smith2024.pdf",
      boundVersion: "pdf-v1",
      boundSha256: "sha-v1",
      page: 15,
      depth: "located_passage" as const,
    },
  };

  // 1. 同名不同哈希 PDF + 版本变化 (pdf-v2) + 页码越界 (p.15 > 12 页)
  const freshness = evaluateEvidenceProvenanceFreshness({
    link: baseLink,
    libraryPdfs: [
      {
        pdfPath: "papers/sub1/smith2024.pdf",
        version: "pdf-v2",
        sha256: "sha-v2",
        totalPages: 12,
      },
      {
        pdfPath: "papers/sub2/smith2024.pdf",
        version: "pdf-other",
        sha256: "sha-other-paper",
        totalPages: 9,
      },
    ],
  });
  assert.equal(freshness.status, "pending_verify");
  assert.equal(freshness.badgeLabel, "待核对");
  assert.ok(freshness.reasons.includes("duplicate_pdf_basename"));
  assert.ok(freshness.reasons.includes("source_version_changed"));
  assert.ok(freshness.reasons.includes("page_out_of_range"));

  // 2. 仅摘要却支撑正文具体数值 -> 待核对
  const abstractVerdict = evaluateEvidenceProvenanceFreshness({
    link: {
      ...baseLink,
      linkId: "lnk-abs",
      evidence: {
        bibKey: "lee2024",
        pdfPath: null,
        boundVersion: "abs-v1",
        depth: "abstract_only",
      },
    },
    libraryPdfs: [],
  });
  assert.equal(abstractVerdict.status, "pending_verify");
  assert.ok(abstractVerdict.reasons.includes("abstract_only_detail_claim"));

  // 3. 新材料补充/更新时，仅输出受影响锚点，已交付正式稿件字节 0 改写
  const delivered = {
    "manuscript/section3.md": "# 第 3 节\n已交付正文：过电位为 28 mV [@smith2024]。\n",
    "tables/table2.md": "| 催化剂 | η10 |\n| PtNi | 28 mV |\n",
  };
  const audited = auditProvenanceLinksOnMaterialUpdate({
    links: [baseLink],
    libraryPdfs: [
      {
        pdfPath: "papers/sub1/smith2024.pdf",
        version: "pdf-v2",
        sha256: "sha-v2",
        totalPages: 16,
      },
    ],
    deliveredManuscripts: delivered,
    updatedBibKeys: ["smith2024"],
  });
  assert.equal(audited.deliveredBytesUnchanged, true);
  assert.deepEqual(audited.affectedAnchorIds, ["anc-claim-1"]);
  assert.equal(audited.verdicts[0]!.verdict.status, "pending_verify");

  const reg = createEvidenceProvenanceRegistry();
  reg.registerLink(baseLink);
  const plan = planNewMaterialArrivalWithoutAutoRewrite({
    deliveredManuscripts: delivered,
    registry: reg,
    updatedBibKeys: ["smith2024"],
  });
  assert.deepEqual(plan.manuscriptsAfter, delivered);
  assert.deepEqual(plan.autoRewrittenFiles, []);
});
