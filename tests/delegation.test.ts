import test from "node:test";
import assert from "node:assert/strict";
import {
  ALWAYS_ASK_KINDS,
  canAutoResumeAfterQuota,
  classifyOrderKind,
  DEFAULT_AUTO_KINDS,
  recommendedDelegationConfig,
  toggleDelegationKind,
} from "../src/delegation.ts";

test("classifyOrderKind maps every stepKind mechanically and never trusts AI labels", () => {
  assert.equal(classifyOrderKind("search"), "search_lit");
  assert.equal(classifyOrderKind("notes"), "read_notes");
  assert.equal(classifyOrderKind("outline"), "revise_outline");
  assert.equal(classifyOrderKind("writing"), "revise_draft");
  assert.equal(classifyOrderKind("analysis"), "redo_analysis");
  assert.equal(classifyOrderKind("clean"), "change_clean_rules");
  assert.equal(classifyOrderKind("final"), "final_rerender");
  assert.equal(classifyOrderKind("experiment"), "rerun_experiment");
  assert.equal(classifyOrderKind("design"), "change_design");
  assert.equal(classifyOrderKind("other"), "other_step");
});

test("toggleDelegationKind refuses to enable ALWAYS_ASK_KINDS and persists opt-in toggles", () => {
  const base = recommendedDelegationConfig();
  assert.equal(base.autoAllowed.length, DEFAULT_AUTO_KINDS.length);
  for (const locked of ALWAYS_ASK_KINDS) {
    const after = toggleDelegationKind(base, locked, true);
    assert.ok(!after.autoAllowed.includes(locked), `${locked} 永远不能放开`);
  }

  const withOutline = toggleDelegationKind(base, "revise_outline", true);
  assert.ok(withOutline.autoAllowed.includes("revise_outline"));
  const removed = toggleDelegationKind(withOutline, "search_lit", false);
  assert.ok(!removed.autoAllowed.includes("search_lit"));
});

test("K4 canAutoResumeAfterQuota requires configured + unpaused + explicit opt-in + resetsAt", () => {
  const base = recommendedDelegationConfig();
  assert.equal(canAutoResumeAfterQuota(base, "2026-12-02T23:00:00Z"), false);

  const opted = toggleDelegationKind(base, "quota_auto_resume", true);
  assert.equal(canAutoResumeAfterQuota(opted, null), false);
  assert.equal(canAutoResumeAfterQuota(opted, ""), false);
  assert.equal(canAutoResumeAfterQuota(opted, "2026-12-02T23:00:00Z"), true);
  assert.equal(canAutoResumeAfterQuota({ ...opted, paused: true }, "2026-12-02T23:00:00Z"), false);
  assert.equal(
    canAutoResumeAfterQuota({ ...opted, configured: false }, "2026-12-02T23:00:00Z"),
    false,
  );
});
