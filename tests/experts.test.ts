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

  assert.match(expertRoleLabel("advisor"), /只读顾问/);
  assert.match(expertRoleLabel("specialist"), /流程外专家/);
  assert.equal(expertSlotKey("biostat"), "expert:biostat");

  assert.ok(FORBIDDEN_EXPERT_KEYS.includes("model"));
  assert.ok(FORBIDDEN_EXPERT_KEYS.includes("permissionMode"));
  assert.equal(formatStrippedNotice([]), null);
  assert.match(formatStrippedNotice(["model", "tools"]) ?? "", /model、tools/);
});
