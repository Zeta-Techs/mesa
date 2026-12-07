import test from "node:test";
import assert from "node:assert/strict";
import {
  detectOriginalFigurePermits,
  formatRuleTargetLine,
  isReviewerInspectAgent,
  shouldAutoRunReviewer,
  reviewerRevisionKey,
  summarizeFindingPriorities,
} from "../src/reviewer.ts";

test("isReviewerInspectAgent allows only the 4 process-level readonly agents", () => {
  for (const ok of ["claude-code", "codex", "kimi", "grok"]) {
    assert.equal(isReviewerInspectAgent(ok), true);
  }
  for (const bad of ["qwen", "gemini", "opencode", "cursor", "codebuddy", "agy"]) {
    assert.equal(isReviewerInspectAgent(bad), false);
  }
});

test("shouldAutoRunReviewer triggers only for writing/final when enabled, eligible, and uncached", () => {
  assert.equal(
    shouldAutoRunReviewer({
      stepKind: "writing",
      autoReviewEnabled: true,
      eligibleAgent: true,
      hasCachedReport: false,
      commitSha: "abc123",
    }),
    true,
  );
  assert.equal(
    shouldAutoRunReviewer({
      stepKind: "final",
      autoReviewEnabled: true,
      eligibleAgent: true,
      hasCachedReport: false,
      commitSha: "abc123",
    }),
    true,
  );
  assert.equal(
    shouldAutoRunReviewer({
      stepKind: "search",
      autoReviewEnabled: true,
      eligibleAgent: true,
      hasCachedReport: false,
      commitSha: "abc123",
    }),
    false,
  );
  assert.equal(
    shouldAutoRunReviewer({
      stepKind: "writing",
      autoReviewEnabled: false,
      eligibleAgent: true,
      hasCachedReport: false,
      commitSha: "abc123",
    }),
    false,
  );
  assert.equal(
    shouldAutoRunReviewer({
      stepKind: "writing",
      autoReviewEnabled: true,
      eligibleAgent: true,
      hasCachedReport: true,
      commitSha: "abc123",
    }),
    false,
  );
});

test("K12 detectOriginalFigurePermits flags direct original-figure reuse and formats rule target line", () => {
  const hits = detectOriginalFigurePermits(
    "# Draft\nFig 1: 直接引原图自 Nature 2022 Fig. 3\nFig 2: 自绘示意图\nFig 3: Adapted from Smith et al. 2021\n",
  );
  assert.equal(hits.length, 2);
  assert.equal(hits[0].line, 2);
  assert.equal(hits[1].line, 4);
  assert.match(formatRuleTargetLine("综述初稿", "我的综述团"), /我的综述团 · 综述初稿/);
});

test("审稿版本键：有冻结提交号用它，没有时随改动清单变化", () => {
  assert.equal(reviewerRevisionKey("abc123", "ws1", []), "abc123");
  const a = reviewerRevisionKey(null, "ws1", [{ path: "draft.md", status: "M", additions: 3, deletions: 1 }]);
  const b = reviewerRevisionKey(null, "ws1", [{ path: "draft.md", status: "M", additions: 5, deletions: 1 }]);
  assert.ok(a.startsWith("wt:ws1:"));
  assert.notEqual(a, b);
  assert.equal(a, reviewerRevisionKey(undefined, "ws1", [{ path: "draft.md", status: "M", additions: 3, deletions: 1 }]));
});

test("负责人还在工作区里跑时不自动请审稿人", () => {
  const base = { stepKind: "writing", autoReviewEnabled: true, eligibleAgent: true, hasCachedReport: false, commitSha: "abc" };
  assert.equal(shouldAutoRunReviewer(base), true);
  assert.equal(shouldAutoRunReviewer({ ...base, ownerRunning: true }), false);
});

test("审稿意见 P0/P1/P2 分级汇总", () => {
  const sum = summarizeFindingPriorities([
    { priority: "P0" },
    { priority: "P1" },
    { priority: "P1" },
    { priority: "P2" },
    { priority: null },
  ]);
  assert.deepEqual(sum, { p0: 1, p1: 2, p2: 1, totalTagged: 4 });
});
