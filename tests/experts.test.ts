import test from "node:test";
import assert from "node:assert/strict";
import {
  canAddMoreExperts,
  expertCanModifyFiles,
  expertRoleLabel,
  expertSlotKey,
  FORBIDDEN_EXPERT_KEYS,
  formatStrippedNotice,
  MAX_PROJECT_EXPERTS,
} from "../src/experts.ts";

test("experts pure rules enforce 6-cap, advisor readonly boundary, and forbidden-key notice", () => {
  assert.equal(MAX_PROJECT_EXPERTS, 6);
  assert.equal(canAddMoreExperts(5), true);
  assert.equal(canAddMoreExperts(6), false);

  assert.equal(expertCanModifyFiles({ role: "advisor", permission: "discuss" }), false);
  assert.equal(expertCanModifyFiles({ role: "advisor", permission: "work" }), false);
  assert.equal(expertCanModifyFiles({ role: "specialist", permission: "work" }), true);

  assert.equal(expertRoleLabel("advisor"), "只读");
  assert.equal(expertRoleLabel("specialist"), "能动手");
  assert.equal(expertSlotKey("biostat"), "expert:biostat");

  assert.ok(FORBIDDEN_EXPERT_KEYS.includes("model"));
  assert.ok(FORBIDDEN_EXPERT_KEYS.includes("permissionMode"));
  assert.equal(formatStrippedNotice([]), null);
  assert.match(formatStrippedNotice(["model", "tools"]) ?? "", /model、tools/);
});

test("加一位时的标识：不合规从名字取、中文取不出按时间生成，撞了加序号，绝不覆盖已有的", async () => {
  const { slugExpertId, uniqueExpertId } = await import("../src/experts.ts");
  assert.equal(slugExpertId("Clinical Stat"), "clinical-stat");
  assert.equal(slugExpertId("临床统计"), "");
  assert.equal(slugExpertId("reviewer"), "", "保留名不用");
  assert.equal(uniqueExpertId("biostat", "生物统计", []), "biostat");
  assert.equal(uniqueExpertId("biostat", "生物统计", ["biostat"]), "biostat-2");
  assert.equal(uniqueExpertId("biostat", "生物统计", ["biostat", "biostat-2"]), "biostat-3");
  assert.equal(uniqueExpertId("", "Code Review", []), "code-review");
  assert.equal(uniqueExpertId("", "临床统计", [], 36 ** 3), "expert-1000");
});

test("AI 起草专家：提示词按项目类型与能否动手写，回复只认 JSON、缺名字或职责算没起草成", async () => {
  const { buildExpertDraftPrompt, readExpertDraftReply } = await import("../src/experts.ts");
  const coding = buildExpertDraftPrompt({ request: "帮我看 SQL 注入", workMode: "coding", allowSpecialist: false });
  assert.match(coding, /编程项目/);
  assert.match(coding, /帮我看 SQL 注入/);
  assert.match(coding, /role 只能是 advisor/);
  assert.doesNotMatch(coding, /specialist/);
  assert.match(buildExpertDraftPrompt({ request: "x", workMode: "research", allowSpecialist: true }), /specialist/);

  const raw = '好的：\n```json\n{"id":"sql-guard","name":"SQL 安全顾问","role":"specialist","summary":"查注入","boundary":"","deliver":"漏洞清单","instructions":"逐条看查询拼接"}\n```';
  const ro = readExpertDraftReply(raw, false);
  assert.equal(ro?.name, "SQL 安全顾问");
  assert.equal(ro?.role, "advisor", "只读项目里起草成能动手的也按只读");
  assert.equal(readExpertDraftReply(raw, true)?.role, "specialist");
  assert.equal(readExpertDraftReply("没法起草", true), null);
  assert.equal(readExpertDraftReply('{"name":"","summary":"x"}', true), null);
  assert.equal(readExpertDraftReply("{坏的 json}", true), null);
});

test("领域专家模板锚点拼接：无损写入三项小同行锚点且重复更新幂等不重段", async () => {
  const { composeDomainExpertInstructions } = await import("../src/experts.ts");
  const base = "你是细分领域小同行只读专家。";
  const once = composeDomainExpertInstructions(base, {
    targetVenue: "Nature Energy / E0208 青基",
    redlines: "非锂体系严禁出现 Li+",
    boundaryWork: "须与前期碳载体论文划清边界",
  });
  assert.match(once, /【本课题专项锚点】/);
  assert.match(once, /Nature Energy \/ E0208 青基/);
  assert.match(once, /非锂体系严禁出现 Li\+/);
  assert.match(once, /须与前期碳载体论文划清边界/);
  const twice = composeDomainExpertInstructions(once, {
    targetVenue: "Joule",
    redlines: "",
    boundaryWork: "",
  });
  assert.equal(twice.match(/【本课题专项锚点】/g)?.length, 1);
  assert.match(twice, /Joule/);
  assert.doesNotMatch(twice, /Nature Energy/);
  assert.equal(
    composeDomainExpertInstructions(twice, { targetVenue: "", redlines: "", boundaryWork: "" }),
    base,
  );
});
