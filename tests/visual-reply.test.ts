import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  buildVisualSandboxDocument,
  chartToCsv,
  compareToMarkdownTable,
  parseCompareSortNumber,
  parseVisualFence,
  sortAndFilterCompareRows,
  splitVisualBlocks,
} from "../src/visual-reply.ts";

describe("visual-reply helpers", () => {
  it("detects explicit mesa-visual/html:preview/svg and complete html documents while ignoring snippets", () => {
    const auto = parseVisualFence("mesa-visual 反应速率曲线", "<div><canvas id='c'></canvas></div>");
    assert.ok(auto);
    assert.equal(auto.autoPreview, true);
    assert.equal(auto.title, "反应速率曲线");

    const svg = parseVisualFence("svg", "<svg viewBox='0 0 10 10'><title>示意图</title><circle cx='5' cy='5' r='4'/></svg>");
    assert.ok(svg);
    assert.equal(svg.kind, "svg");
    assert.equal(svg.autoPreview, true);
    assert.equal(svg.title, "示意图");

    const snippet = parseVisualFence("html", "<div class='hi'>hello</div>");
    assert.equal(snippet, null);

    const fullHtml = parseVisualFence(
      "html",
      "<!DOCTYPE html><html><head><title>对比面板</title></head><body><table><tr><td>1</td></tr></table></body></html>",
    );
    assert.ok(fullHtml);
    assert.equal(fullHtml.autoPreview, false);
    assert.equal(fullHtml.title, "对比面板");
  });

  it("splits visual fences without matching examples nested inside outer markdown fences", () => {
    const md = [
      "前面一段话",
      "````markdown",
      "```mesa-visual",
      "<div>示例不应渲染</div>",
      "```",
      "````",
      "```mesa-visual 图一",
      "<div>真实卡片</div>",
      "```",
      "结尾",
    ].join("\n");
    const segs = splitVisualBlocks(md);
    assert.equal(segs.length, 3);
    assert.equal(segs[0].kind, "markdown");
    assert.equal(segs[1].kind, "visual");
    if (segs[1].kind === "visual") {
      assert.equal(segs[1].spec.title, "图一");
    }
    assert.equal(segs[2].kind, "markdown");
  });

  it("injects theme variables and resize bridge into sandbox document", () => {
    const doc = buildVisualSandboxDocument(
      { kind: "html", lang: "mesa-visual", source: "<div>hi</div>", autoPreview: true },
      "bridge-1",
      {
        dark: true,
        bg: "#111",
        surface: "#222",
        text: "#eee",
        muted: "#999",
        border: "#333",
        accent: "#4af",
      },
    );
    assert.match(doc, /--mesa-accent:#4af/);
    assert.match(doc, /mesa-visual-height/);
    assert.match(doc, /"bridge-1"/);
  });

  it("sorts numeric comparison cells accurately and exports markdown/csv", () => {
    assert.equal(parseCompareSortNumber("92.4%"), 92.4);
    assert.equal(parseCompareSortNumber("12.5 ± 0.3 ms"), 12.5);
    assert.equal(parseCompareSortNumber("$1,250.5"), 1250.5);
    assert.equal(parseCompareSortNumber("优秀"), null);

    const rows = [
      { cells: ["方案 A", "88.2%", "$12"] },
      { cells: ["方案 B", "95.1%", "$4"] },
      { cells: ["方案 C", "91.0%", "$25"] },
    ];
    const sorted = sortAndFilterCompareRows(rows, "", 1, "desc");
    assert.deepEqual(sorted.map((r) => r.cells[0]), ["方案 B", "方案 C", "方案 A"]);

    const filtered = sortAndFilterCompareRows(rows, "方案 b", null, "asc");
    assert.equal(filtered.length, 1);
    assert.equal(filtered[0].cells[0], "方案 B");

    const mdTable = compareToMarkdownTable(["方案", "准确率", "费用"], rows.slice(0, 1));
    assert.equal(mdTable, "| 方案 | 准确率 | 费用 |\n| --- | --- | --- |\n| 方案 A | 88.2% | $12 |");

    const csv = chartToCsv(["T1", "T2"], [{ name: "实验组", values: [1.2, 3.4] }]);
    assert.equal(csv, "标签,实验组\nT1,1.2\nT2,3.4");
  });
});
