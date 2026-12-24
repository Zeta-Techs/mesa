import assert from "node:assert/strict";
import test from "node:test";
import {
  autoCompactAtRun,
  autoCompactNote,
  autoCompactOptions,
  autoCompactPoint,
  contextTarget,
  liveBreakdownSupported,
  type AutoCompactState,
} from "../src/auto-compact.ts";
import { contextFmtTokens as fmt, withCompactPoint, type ContextBreakdown } from "../src/context-breakdown.ts";

const tokens = (over: Partial<AutoCompactState> = {}): AutoCompactState => ({
  key: "claude-code/m",
  scope: "launch",
  unit: "tokens",
  value: null,
  min: 100_000,
  max: 400_000,
  trigger: null,
  defaultPercent: null,
  configPath: null,
  ...over,
});
const percent = (over: Partial<AutoCompactState> = {}): AutoCompactState => ({
  key: "C:/u/.grok/config.toml",
  scope: "cli",
  unit: "percent",
  value: null,
  min: 20,
  max: 95,
  trigger: null,
  defaultPercent: 85,
  configPath: "~/.grok/config.toml",
  ...over,
});
const labels = (list: { label: string }[]) => list.map((o) => o.label);

test("阈值选项：自动排第一，超出范围的预设不列，别处写的值补进去", () => {
  assert.deepEqual(labels(autoCompactOptions(tokens(), 400_000, fmt)), ["自动（推荐）", "400K", "300K", "200K", "150K", "100K"]);
  assert.equal(labels(autoCompactOptions(tokens(), 1_000_000, fmt, 967_000))[0], "自动（967K，推荐）");
  assert.deepEqual(
    autoCompactOptions(tokens({ value: 250_000 }), 400_000, fmt).map((o) => o.value),
    ["auto", "400000", "300000", "250000", "200000", "150000", "100000"],
  );
  const pct = labels(autoCompactOptions(percent(), 200_000, fmt));
  assert.equal(pct[0], "自动（85%，推荐）");
  assert.equal(pct[1], "90%（约 180K）");
  assert.equal(labels(autoCompactOptions(percent(), null, fmt))[1], "90%", "窗口不知道就只写百分比");
});

test("压缩点：token 档用后端算好的点，百分比按窗口折算，自动且没有公开默认值就不知道", () => {
  assert.equal(autoCompactPoint(tokens({ value: 300_000, trigger: 267_000 }), 1_000_000), 267_000);
  assert.equal(autoCompactPoint(tokens(), 1_000_000), null);
  assert.equal(autoCompactPoint(percent(), 200_000), 170_000);
  assert.equal(autoCompactPoint(percent({ value: 60, trigger: 60 }), 200_000), 120_000);
  assert.equal(autoCompactPoint(percent({ value: 60, trigger: 60 }), null), null);
  assert.equal(autoCompactPoint(null, 200_000), null);
});

test("说明只写必要的：写配置文件的说清写到哪，随启动带的说清只管 Mesa", () => {
  assert.equal(autoCompactNote(percent(), fmt), "写进 ~/.grok/config.toml，对它的所有对话生效");
  assert.equal(autoCompactNote(tokens(), fmt), null);
  assert.equal(
    autoCompactNote(tokens({ value: 300_000, trigger: 267_000 }), fmt),
    "约 267K 时开始压缩，只管 Mesa 里开的对话",
  );
  assert.equal(autoCompactNote(tokens({ value: 200_000, trigger: 200_000 }), fmt), "只管 Mesa 里开的对话");
});

test("改完没重开的对话仍按旧值算：取启动后头一次改动之前的那份", () => {
  const first = tokens();
  const second = tokens({ value: 300_000 });
  const now = tokens({ value: 200_000 });
  const log = [
    { key: "codex/x", at: 5, before: tokens({ key: "codex/x", value: 100_000 }) },
    { key: first.key, at: 10, before: first },
    { key: first.key, at: 20, before: second },
  ];
  assert.equal(autoCompactAtRun(now, log, 1), first);
  assert.equal(autoCompactAtRun(now, log, 15), second);
  assert.equal(autoCompactAtRun(now, log, 25), now, "重开之后就是新值");
  assert.equal(autoCompactAtRun(now, log, null), now, "没在运行没有「旧值」");
  assert.equal(autoCompactAtRun(null, log, 1), null);
});

test("标签信息：通道连着且是能问的那两种才直接向 CLI 要", () => {
  const st = { profileId: "p", launchModel: "", ptyId: "pty", running: true, startedAt: 7 };
  const ch = (kind: string, connection = "connected") => ({ kind, connection }) as never;
  assert.equal(contextTarget("t", st, ch("claude-native"))?.live, true);
  assert.equal(contextTarget("t", st, ch("acp"))?.live, true);
  assert.equal(contextTarget("t", st, ch("codex"))?.live, false);
  assert.equal(contextTarget("t", st, ch("acp", "disconnected"))?.live, false);
  assert.equal(contextTarget(null, st, ch("acp"))?.live, false);
  const idle = contextTarget("t", { ...st, running: false }, ch("acp"));
  assert.deepEqual([idle?.live, idle?.runKey, idle?.startedAt, idle?.model], [false, null, null, null]);
  assert.equal(contextTarget("t", { ...st, profileId: "" }, null), null);
  assert.deepEqual(["claude-code", "qwen", "grok", "codebuddy", "codex", "kimi"].map(liveBreakdownSupported), [
    true, true, true, true, false, false,
  ]);
});

test("压缩线：CLI 没报时按阈值补，报了的不改，阈值不在窗口里不画", () => {
  const b: ContextBreakdown = { window: 200_000, used: 50_000, untilCompact: null, categories: [] };
  assert.equal(withCompactPoint(b, 120_000)?.untilCompact, 70_000);
  assert.equal(withCompactPoint(b, 40_000)?.untilCompact, 0, "已经过线");
  assert.equal(withCompactPoint(b, null), b);
  assert.equal(withCompactPoint(b, 200_000), b);
  const told = { ...b, untilCompact: 9 };
  assert.equal(withCompactPoint(told, 120_000), told);
  assert.equal(withCompactPoint(null, 120_000), null);
});
