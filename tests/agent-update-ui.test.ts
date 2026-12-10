import assert from "node:assert/strict";
import test from "node:test";
import {
  agentCardHeadline,
  agentHeaderUpdateState,
  agentNavUpdateState,
  checkSaysOutdated,
  collectBatchUpdatableAgentIds,
  collectOutdatedCliUpdates,
  formatCliVersion,
  formatElapsedSeconds,
  isAlreadyLatestResult,
  latestMeaningfulLogLine,
  needsInteractiveInput,
  railToolUpdateSummary,
  updateMethodLabel,
} from "../src/agent-update-ui.ts";

test("左栏状态流转：新版 → 排队 → 更新 → 已更新（及已最新 / 已取消 / 失败）", () => {
  // 有新版待升级
  assert.deepEqual(
    agentNavUpdateState({
      agentLabel: "Kimi Code",
      installed: true,
      updating: false,
      outdated: true,
      latest: "2.5.2",
    }),
    { kind: "outdated", latest: "2.5.2", title: "有新版本 v2.5.2，点击更新" },
  );

  // 排队中：与真正执行中的「更新」明确区分，不转圈
  assert.deepEqual(
    agentNavUpdateState({
      agentLabel: "Qwen Code",
      installed: true,
      updating: true,
      phase: { phase: "queued", method: "npm", queueAhead: 2, queueHolder: "Codex" },
      cmdKind: "update",
      outdated: true,
      latest: "0.27.0",
    }),
    {
      kind: "queued",
      action: "update",
      label: "排队",
      title: "Qwen Code 排队中：等待 Codex 完成（前面还有 2 个），点击查看进度",
    },
  );

  // 点击侧栏「↑」后进入更新（紧凑两字不挤断 Agent 名称）
  assert.deepEqual(
    agentNavUpdateState({
      agentLabel: "Kimi Code",
      installed: true,
      updating: true,
      phase: { phase: "running", method: "self" },
      cmdKind: "update",
      outdated: true,
      latest: "2.5.2",
    }),
    { kind: "running", action: "update", label: "更新", title: "正在更新 Kimi Code 到 v2.5.2，点击查看进度" },
  );

  // 核对新版本阶段
  assert.deepEqual(
    agentNavUpdateState({
      agentLabel: "Codex",
      installed: true,
      updating: true,
      phase: { phase: "verifying", method: "npm" },
      cmdKind: "update",
      outdated: true,
      latest: "0.175.0",
    }),
    { kind: "running", action: "update", label: "更新", title: "正在核对 Codex 新版本，点击查看" },
  );

  // 更新刚跑完、后端 check_agent_updates 重查尚未返回（outdated 仍暂为 true）时，结果态优先，不闪回「新版」
  assert.deepEqual(
    agentNavUpdateState({
      agentLabel: "Kimi Code",
      installed: true,
      updating: false,
      cmdKind: "update",
      outdated: true,
      latest: "2.5.2",
      result: {
        ok: true,
        output: "updated",
        method: "self",
        versionBefore: "2.5.1",
        versionAfter: "2.5.2",
      },
    }),
    {
      kind: "done-ok",
      alreadyLatest: false,
      label: "已更新",
      title: "Kimi Code 已更新（v2.5.1 → v2.5.2）",
    },
  );

  // 用户手动取消：温和灰色「已取消」，不标红失败
  assert.deepEqual(
    agentNavUpdateState({
      agentLabel: "Gemini CLI",
      installed: true,
      updating: false,
      cmdKind: "update",
      outdated: true,
      result: {
        ok: false,
        cancelled: true,
        output: "已取消",
        method: "npm",
        versionBefore: "0.66.0",
        versionAfter: null,
      },
    }),
    { kind: "done-cancelled", label: "已取消", title: "已取消 Gemini CLI 更新" },
  );

  // 自更新发现本就是最新版：显示「已最新」
  const sameVer = {
    ok: true,
    output: "You are already on the latest version.",
    method: "self",
    versionBefore: "1.5.8",
    versionAfter: "1.5.8",
  };
  assert.equal(isAlreadyLatestResult(sameVer), true);
  assert.deepEqual(
    agentNavUpdateState({
      agentLabel: "Antigravity CLI",
      installed: true,
      updating: false,
      cmdKind: "update",
      outdated: false,
      result: sameVer,
    }),
    {
      kind: "done-ok",
      alreadyLatest: true,
      label: "已最新",
      title: "Antigravity CLI 已是最新版本（v1.5.8）",
    },
  );

  // 更新失败：左栏明确标红「失败」供点击查看
  assert.deepEqual(
    agentNavUpdateState({
      agentLabel: "Kimi Code",
      installed: true,
      updating: false,
      cmdKind: "update",
      outdated: true,
      result: {
        ok: false,
        output: "network timeout",
        method: "self",
        versionBefore: "2.5.1",
        versionAfter: null,
      },
    }),
    { kind: "done-err", action: "update", label: "失败", title: "Kimi Code 更新失败，点击查看输出" },
  );
});

test("组头右上角状态：首次检查中不闪「更新」、已最新隐藏、取消回到新版、离线确认后不复现", () => {
  const base = {
    installed: true,
    installedVersion: "1.5.8",
    updating: false,
    tuiPrefill: null,
    upstreamNote: null,
    upstreamCommand: null,
  };

  // 刚进连接页，check_agent_updates 尚未返回 → 不提前闪出「更新」
  assert.deepEqual(
    agentHeaderUpdateState({ ...base, updateCheckReady: false }),
    { kind: "hidden" },
  );

  // 排队态显示「排队中…」
  assert.deepEqual(
    agentHeaderUpdateState({
      ...base,
      updating: true,
      phase: { phase: "queued" },
      updateCheckReady: true,
    }),
    { kind: "running", label: "排队中…" },
  );

  // 清单查到 1.5.8 已最新 → 右上角隐藏
  assert.deepEqual(
    agentHeaderUpdateState({
      ...base,
      updateCheckReady: true,
      info: { latest: "1.5.8", outdated: false },
    }),
    { kind: "hidden" },
  );

  // 离线查不到 latest 时保留手动「更新」兜底；跑完确认已是最新（8s 提示收起后）不再常驻「更新」
  assert.deepEqual(
    agentHeaderUpdateState({
      ...base,
      updateCheckReady: true,
      info: { latest: null, outdated: false },
    }),
    { kind: "fallback-update", label: "更新", tuiPrefill: null },
  );
  assert.deepEqual(
    agentHeaderUpdateState({
      ...base,
      updateCheckReady: true,
      info: { latest: null, outdated: false },
      confirmedVersion: "1.5.8",
    }),
    { kind: "hidden" },
  );

  // 取消后若仍有新版，回到「新版」而非标成「重试」
  assert.deepEqual(
    agentHeaderUpdateState({
      ...base,
      updateCheckReady: true,
      info: { latest: "1.5.9", outdated: true },
      result: {
        ok: false,
        cancelled: true,
        output: "已取消",
        method: "self",
        versionBefore: "1.5.8",
        versionAfter: null,
      },
    }),
    { kind: "outdated", latest: "1.5.9", tuiPrefill: null },
  );

  // 失败后右上角给「重试」
  assert.deepEqual(
    agentHeaderUpdateState({
      ...base,
      updateCheckReady: true,
      info: { latest: "1.5.9", outdated: true },
      result: {
        ok: false,
        output: "err",
        method: "self",
        versionBefore: "1.5.8",
        versionAfter: null,
      },
    }),
    { kind: "fallback-update", label: "重试", tuiPrefill: null },
  );
});

test("统一进度与结果卡标题统一版本号格式并区分排队 / 合并并行 / 核对 / 已取消 / 完成", () => {
  // 原始 `--version`（codex-cli 0.174.0）统一洗成 v0.174.0 → v0.175.0
  assert.deepEqual(
    agentCardHeadline({
      agentLabel: "Codex",
      cmdKind: "update",
      phase: { phase: "running", method: "npm", batched: true, batchPeers: ["Codex", "Gemini CLI"] },
      installedVersion: "codex-cli 0.174.0",
      targetVersion: "0.175.0",
    }),
    {
      tone: "running",
      title: "正在更新 Codex",
      versionSpan: "v0.174.0 → v0.175.0",
      methodLabel: "npm 并行",
    },
  );
  assert.deepEqual(
    agentCardHeadline({
      agentLabel: "Gemini CLI",
      cmdKind: "update",
      phase: { phase: "queued", method: "npm", queueAhead: 1, queueHolder: "Codex" },
      installedVersion: "0.66.0",
      targetVersion: "0.68.0",
    }),
    {
      tone: "queued",
      title: "排队等待更新 Gemini CLI",
      versionSpan: "v0.66.0 → v0.68.0",
      methodLabel: "npm",
    },
  );
  assert.deepEqual(
    agentCardHeadline({
      agentLabel: "Codex",
      cmdKind: "update",
      phase: { phase: "verifying", method: "npm" },
      installedVersion: "codex-cli 0.174.0",
      targetVersion: "0.175.0",
    }),
    {
      tone: "verifying",
      title: "正在核对 Codex 新版本",
      versionSpan: "v0.174.0 → v0.175.0",
      methodLabel: "npm",
    },
  );
  assert.deepEqual(
    agentCardHeadline({
      agentLabel: "Antigravity CLI",
      cmdKind: "update",
      result: {
        ok: true,
        output: "You are already on the latest version.",
        method: "self",
        versionBefore: "1.5.8",
        versionAfter: "1.5.8",
      },
    }),
    {
      tone: "ok",
      title: "Antigravity CLI 已是最新版本",
      versionSpan: "v1.5.8",
      methodLabel: "自更新",
    },
  );
  assert.deepEqual(
    agentCardHeadline({
      agentLabel: "Antigravity CLI",
      cmdKind: "install",
      result: {
        ok: true,
        output: "installed",
        method: "script",
        versionBefore: null,
        versionAfter: "1.5.8",
      },
    }),
    {
      tone: "ok",
      title: "Antigravity CLI 安装完成",
      versionSpan: "v1.5.8",
      methodLabel: "官方脚本",
    },
  );
  assert.deepEqual(
    agentCardHeadline({
      agentLabel: "Codex",
      cmdKind: "update",
      result: {
        ok: false,
        cancelled: true,
        output: "已取消",
        method: "npm",
        versionBefore: "codex-cli 0.174.0",
        versionAfter: null,
      },
    }),
    {
      tone: "cancelled",
      title: "已取消更新 Codex",
      versionSpan: "v0.174.0",
      methodLabel: "npm",
    },
  );
});

test("交互输入检测、日志摘要提取、耗时格式化与批量更新候选筛选", () => {
  assert.equal(needsInteractiveInput("changed 2 packages in 11s"), false);
  assert.equal(needsInteractiveInput("Do you want to continue? [y/n]"), true);
  assert.equal(needsInteractiveInput("Enter password:"), true);
  assert.equal(needsInteractiveInput("Press Enter to continue"), true);

  assert.equal(
    latestMeaningfulLogLine("已启动 /u/.local/bin/npm，正在连接安装源；若网络不可达，稍后会显示失败原因。\n\nchanged 2 packages in 11s\n"),
    "changed 2 packages in 11s",
  );
  assert.equal(latestMeaningfulLogLine("   \n  "), null);

  assert.equal(formatElapsedSeconds(0), "0s");
  assert.equal(formatElapsedSeconds(11), "11s");
  assert.equal(formatElapsedSeconds(65), "1m 05s");

  assert.equal(updateMethodLabel("npm", true), "npm 并行");
  assert.equal(updateMethodLabel("brew"), "Homebrew");
  assert.equal(updateMethodLabel("none"), null);

  const batch = collectBatchUpdatableAgentIds(
    [{ id: "codex" }, { id: "gemini" }, { id: "kimi" }, { id: "qwen" }, { id: "grok" }],
    [
      { id: "codex", binaryPath: "/u/codex", version: "0.174.0" },
      { id: "gemini", binaryPath: "/u/gemini", version: "0.66.0" },
      { id: "kimi", binaryPath: "/u/kimi", version: "0.40.0" },
      { id: "qwen", binaryPath: "/u/qwen", version: "0.26.0" },
      { id: "grok", binaryPath: null, version: null },
    ],
    {
      codex: { installed: "0.174.0", outdated: true },
      gemini: { installed: "0.66.0", outdated: true },
      // 交互式 TUI 排除在一键批量更新之外
      kimi: { installed: "0.40.0", outdated: true, interactiveTui: true },
      qwen: { installed: "0.26.0", outdated: true },
      grok: { installed: null, outdated: true },
    },
    { qwen: true },
  );
  assert.deepEqual(batch, ["codex", "gemini"]);
});

test("检查结果里的本机版本与列表当前版本对不上时不再判为有新版", () => {
  // 更新前采样的检查结果晚到：本机已是 2.186.0，结果里还是 2.184.0
  assert.equal(
    checkSaysOutdated({ installed: "2.184.0", outdated: true }, "2.186.0"),
    false,
  );
  assert.equal(checkSaysOutdated({ installed: "2.184.0", outdated: true }, "2.184.0"), true);
  // 任一侧版本未知时照常采信
  assert.equal(checkSaysOutdated({ installed: null, outdated: true }, "2.186.0"), true);
  assert.equal(checkSaysOutdated({ installed: "2.184.0", outdated: true }, null), true);
  assert.equal(checkSaysOutdated({ installed: "2.184.0", outdated: false }, "2.184.0"), false);
  assert.equal(checkSaysOutdated(undefined, "2.184.0"), false);
});

test("formatCliVersion 把各家 CLI --version 原始行洗成紧凑版本号", () => {
  assert.equal(formatCliVersion("2.1.320 (Claude Code)"), "v2.1.320");
  assert.equal(formatCliVersion("codex-cli 0.165.0"), "v0.165.0");
  assert.equal(formatCliVersion("grok 1.0.100 (a43f92cc35ed)"), "v1.0.100");
  assert.equal(formatCliVersion("kimi, version 2.9.0"), "v2.9.0");
  assert.equal(formatCliVersion("v0.71.1"), "v0.71.1");
  assert.equal(formatCliVersion("2026.10.22-aaa8809"), "2026.10.22");
  assert.equal(formatCliVersion("1.2.3-beta.1"), "v1.2.3-beta.1");
  assert.equal(formatCliVersion("   "), null);
  assert.equal(formatCliVersion(null), null);
});

test("collectOutdatedCliUpdates 与 railToolUpdateSummary 汇总左下角菜单提示", () => {
  const outdated = collectOutdatedCliUpdates(
    {
      "claude-code": { installed: "2.1.320", latest: "2.1.325", outdated: true },
      codex: { installed: "0.164.0", latest: "0.165.0", outdated: true },
      grok: { installed: "1.0.99", latest: "1.0.100", outdated: true },
    },
    [
      { id: "claude-code", binaryPath: "/usr/local/bin/claude", version: "2.1.320" },
      // codex 已升到 0.165.0，过时采样不得计入
      { id: "codex", binaryPath: "/usr/local/bin/codex", version: "0.165.0" },
      // grok 未安装，不得计入
      { id: "grok", binaryPath: null, version: null },
    ],
    [
      { id: "claude-code", label: "Claude Code" },
      { id: "codex", label: "Codex" },
      { id: "grok", label: "Grok Build" },
    ],
  );
  assert.equal(outdated.length, 1);
  assert.equal(outdated[0]?.id, "claude-code");
  assert.equal(outdated[0]?.installed, "v2.1.320");
  assert.equal(outdated[0]?.latest, "v2.1.325");

  const summary = railToolUpdateSummary({
    cliUpdates: outdated,
    builtinSkillUpdates: ["lit-search", "review-writing"],
    externalSkillUpdates: ["review-writing", "my-github-skill"],
  });
  assert.equal(summary.hasAny, true);
  assert.equal(summary.profiles?.count, 1);
  assert.equal(summary.profiles?.label, "1 更新");
  assert.match(summary.profiles?.title ?? "", /Claude Code（v2\.1\.320 → v2\.1\.325）/);
  // 内置 + 外部去重后共 3 个技能
  assert.equal(summary.skills?.count, 3);
  assert.equal(summary.skills?.label, "3 更新");
  assert.match(summary.skills?.title ?? "", /内置技能可更新：lit-search、review-writing/);
  assert.match(summary.skills?.title ?? "", /外部技能可更新：my-github-skill/);
  assert.equal(summary.launcherSummary, "1 个 CLI 可更新，3 个技能可更新");

  const empty = railToolUpdateSummary({
    cliUpdates: [],
    builtinSkillUpdates: [],
    externalSkillUpdates: [],
  });
  assert.equal(empty.hasAny, false);
  assert.equal(empty.profiles, null);
  assert.equal(empty.skills, null);
  assert.equal(empty.launcherSummary, null);
});
