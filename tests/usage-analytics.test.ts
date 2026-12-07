import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  buildMultiAgentTrend,
  buildSmoothLinePath,
  effectiveCacheSavings,
  groupUsageProjectFilters,
  isUsageScratchPath,
  projectFilterLabel,
  SCRATCH_PROJECT_FILTER,
  tokenCompositionSegments,
  walletSummaryRingState,
} from "../src/usage-analytics.ts";

describe("usage-analytics helpers", () => {
  it("computes token composition percentages and keeps tiny non-zero slices visible while summing to 100%", () => {
    const res = tokenCompositionSegments({
      input: 293_000_000,
      cacheRead: 26_800_000_000,
      cacheWrite: 546_000_000,
      output: 86_200_000,
    });
    assert.equal(res.total, 27_725_200_000);
    const widthSum = res.segments.reduce((s, x) => s + x.widthPct, 0);
    assert.ok(Math.abs(widthSum - 100) < 1e-6);
    const outSeg = res.segments.find((s) => s.kind === "output");
    assert.ok(outSeg && outSeg.widthPct >= 1.2);

    const empty = tokenCompositionSegments({ input: 0, cacheRead: 0, cacheWrite: 0, output: 0 });
    assert.equal(empty.total, 0);
    assert.ok(empty.segments.every((s) => s.widthPct === 0));
  });

  it("picks official-inclusive cache savings when larger than API-only savings", () => {
    assert.deepEqual(
      effectiveCacheSavings({ cacheSavingsUsd: 12.5, cacheSavingsAllUsd: 120.5 }),
      { usd: 120.5, includesOfficial: true },
    );
    assert.deepEqual(
      effectiveCacheSavings({ cacheSavingsUsd: 12.5, cacheSavingsAllUsd: 12.5 }),
      { usd: 12.5, includesOfficial: false },
    );
    assert.equal(effectiveCacheSavings({ cacheSavingsUsd: 0.001, cacheSavingsAllUsd: 0.001 }), null);
  });

  it("builds aligned multi-agent trend series sorted by input+output tokens matching overview cards", () => {
    const days = ["2026-12-05", "2026-12-06", "2026-12-07"];
    const model = buildMultiAgentTrend(
      days,
      [
        { day: "2026-12-05", agent: "codex", tokens: 100, totalTokens: 500, costUsd: 1.2 },
        { day: "2026-12-06", agent: "claude-code", tokens: 300, totalTokens: 2000, costUsd: 4.5 },
        { day: "2026-12-07", agent: "agy", tokens: 200, totalTokens: 1200, costUsd: 0 },
      ],
      "tokens",
    );
    assert.deepEqual(model.series.map((s) => s.agent), ["claude-code", "agy", "codex"]);
    assert.deepEqual(model.series[0].values, [0, 300, 0]);
    assert.equal(model.maxVal, 300);
    assert.equal(projectFilterLabel("/Users/alice/Documents/Ccode/"), "Ccode");
    assert.equal(projectFilterLabel(SCRATCH_PROJECT_FILTER), "随手聊");
  });

  it("builds monotone cubic smooth SVG path without overshooting bounds", () => {
    const pts: Array<readonly [number, number]> = [
      [0, 90],
      [100, 10],
      [200, 90],
      [300, 90],
    ];
    const path = buildSmoothLinePath(pts, 10, 90);
    assert.ok(path.startsWith("M0.0 90.0 C"));
    assert.ok(path.endsWith("300.0 90.0"));
    // 检查所有控制点 Y 均严格落在 [10, 90] 之间
    const ys = [...path.matchAll(/[MC,]\s*[\d.]+\s+([\d.]+)/g)].map((m) => Number(m[1]));
    assert.ok(ys.every((y) => y >= 10 && y <= 90));
  });

  it("keeps healthy enterprise wallet balance calm green instead of red alarm sliver", () => {
    const healthy = walletSummaryRingState({
      source: "user",
      currency: "CNY",
      remaining: 4916.46,
      usedPct: 97,
    });
    assert.deepEqual(healthy, { pct: 100, tone: null });

    const low = walletSummaryRingState({
      source: "user",
      currency: "CNY",
      remaining: 15,
      usedPct: 95,
    });
    assert.equal(low?.tone, "err");

    const keyLow = walletSummaryRingState({
      source: "token",
      currency: "USD",
      remaining: 8,
      usedPct: 92,
    });
    assert.deepEqual(keyLow, { pct: 8, tone: "err" });
  });

  it("groups available projects into registered projects, merged scratch, and collapsed other dirs", () => {
    const grouped = groupUsageProjectFilters(
      [
        "/Users/alice/Documents/Ccode",
        "/Users/alice/ccode/scratch",
        "/tmp/scratch-2026-12-03-9fa870",
        "/tmp/mesa-p1b-dryrun-MgFODv",
        SCRATCH_PROJECT_FILTER,
      ],
      [{ path: "/Users/alice/Documents/Ccode", name: "Mesa 工作台" }],
    );
    assert.deepEqual(
      grouped.registered.map((x) => ({ value: x.value, label: x.label })),
      [{ value: "/Users/alice/Documents/Ccode", label: "Mesa 工作台" }],
    );
    assert.equal(grouped.hasScratch, true);
    assert.deepEqual(
      grouped.other.map((x) => x.label),
      ["mesa-p1b-dryrun-MgFODv"],
    );
    assert.equal(isUsageScratchPath("/tmp/scratch-2026-12-06-ae724e"), true);
    assert.equal(isUsageScratchPath("/Users/alice/work/scratchpad"), false);
  });
});
