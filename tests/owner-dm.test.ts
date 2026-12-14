import assert from "node:assert/strict";
import test from "node:test";
import { applyPlanToTaskDraft } from "../src/owner-dm.ts";

test("applyPlanToTaskDraft：写草稿回填待拍板项并幂等覆盖同名段", () => {
  const first = applyPlanToTaskDraft("", {
    stepName: "文献检索与筛选",
    decisions: [{ q: "时间范围", answer: "近 5 年" }],
    sectionTitle: "商定方案",
    additions: "- 检索 WoS + Scopus",
  });
  assert.match(first, /## 已定方向/);
  assert.match(first, /时间范围/);
  assert.match(first, /## 商定方案\n\n- 检索 WoS \+ Scopus/);

  const second = applyPlanToTaskDraft(`${first}\n## 其他说明\n\n保留这段`, {
    sectionTitle: "商定方案",
    additions: "- 改为 WoS + PubMed",
  });
  assert.equal(second.match(/## 商定方案/g)?.length, 1, "再次写入同名段应覆盖而非重复追加");
  assert.match(second, /改为 WoS \+ PubMed/);
  assert.match(second, /## 其他说明\n\n保留这段/, "不影响草稿中其他段落");
});
