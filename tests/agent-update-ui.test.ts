import assert from "node:assert/strict";
import test from "node:test";
import {
  agentCardHeadline,
  agentHeaderUpdateState,
  agentNavUpdateState,
  checkSaysOutdated,
  collectOutdatedCliUpdates,
  formatCliVersion,
  isAlreadyLatestResult,
  railToolUpdateSummary,
} from "../src/agent-update-ui.ts";

test("左栏状态流转：新版 → 更新中 → 已更新（及已最新 / 失败）", () => {
  // 有新版待升级
  assert.deepEqual(
    agentNavUpdateState({
      agentLabel: "Kimi Code",
      installed: true,
      updating: false,
      outdated: true,
      latest: "2.5.2",
    }),
    { kind: "outdated", latest: "2.5.2", title: "有新版本 2.5.2，点击更新" },
  );

  // 点击侧栏「新版」后立即进入更新中
  assert.deepEqual(
    agentNavUpdateState({
      agentLabel: "Kimi Code",
      installed: true,
      updating: true,
      cmdKind: "update",
      outdated: true,
      latest: "2.5.2",
    }),
    { kind: "running", action: "update", label: "更新中", title: "正在更新 Kimi Code 到 2.5.2，点击查看进度" },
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
      title: "Kimi Code 已更新（2.5.1 → 2.5.2）",
    },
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
      title: "Antigravity CLI 已是最新版本（1.5.8）",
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

test("组头右上角状态：首次检查中不闪「更新」、已最新隐藏、离线确认后不复现", () => {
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

test("统一进度与结果卡标题区分更新完成、已是最新与安装", () => {
  assert.deepEqual(
    agentCardHeadline({
      agentLabel: "Kimi Code",
      cmdKind: "update",
      installedVersion: "2.5.1",
      targetVersion: "2.5.2",
    }),
    { tone: "running", title: "正在更新 Kimi Code（2.5.1 → 2.5.2）" },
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
    { tone: "ok", title: "已是最新版本（self）：1.5.8" },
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
    { tone: "ok", title: "安装完成（script）：1.5.8" },
  );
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
