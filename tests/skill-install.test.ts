import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import {
  planIsEmpty,
  planSkillInstall,
  summarizeImportPreviewSafety,
  summarizeTargetReceipts,
  type SkillImportPreviewDto,
  type SkillTargetInspectionReportDto,
  type SkillTargetReceiptDto,
} from "../src/skill-install.ts";
import type { SkillDto } from "../src/types.ts";

const skill = (name: string, apps: Record<string, boolean>, extra: Partial<SkillDto> = {}) =>
  ({ id: `id-${name}`, name, source: "builtin", apps, staleCopies: [], ...extra }) as unknown as SkillDto;

test("planSkillInstall：没启用的打开、副本过期的重拷、已就绪的不动、库里没有的单列", () => {
  const lib = [
    skill("lit-search", { "claude-code": false }),
    skill("lit-notes", { "claude-code": true }, { staleCopies: ["claude-code"] }),
    skill("data-eda", { "claude-code": true }),
    skill("mine", { "claude-code": false }, { source: "ccode" }),
  ];
  const plan = planSkillInstall(lib, ["lit-search", "lit-notes", "data-eda", "gone"], "claude-code");
  assert.deepEqual(plan.enable.map((s) => s.name), ["lit-search"]);
  assert.deepEqual(plan.resync.map((s) => s.name), ["lit-notes"]);
  assert.deepEqual(plan.missing, ["gone"]);
});

test("planSkillInstall：names 为 null 只取内置；这家没有技能目录的算装不了", () => {
  const lib = [skill("lit-search", { "claude-code": false }), skill("mine", { "claude-code": false }, { source: "ccode" })];
  assert.deepEqual(planSkillInstall(lib, null, "claude-code").enable.map((s) => s.name), ["lit-search"]);
  const none = planSkillInstall(lib, ["lit-search"], "unknown-agent");
  assert.deepEqual(none.missing, ["lit-search"]);
  assert.ok(planIsEmpty(none));
});

test("R16 (V16A / V16B)：导入只读预检汇总脚本、缺失依赖与用户自建冲突且 0 脚本执行；逐目标回执如实拆分完成与保护跳过", () => {
  const preview: SkillImportPreviewDto = {
    sourceKind: "dir",
    sourcePath: "/tmp/incoming-skills",
    scriptsExecuted: 0,
    candidates: [
      {
        name: "stat-check",
        description: "统计表核查",
        mdPreview: "需要 MESA_PYTHON 执行只读核查",
        inputs: ["tables/"],
        outputs: ["reports/"],
        mentionsMcp: true,
        scripts: [{ relPath: "scripts/audit.py", sizeBytes: 1280, language: "Python" }],
        dependencies: [
          { kind: "python", label: "Python 运行环境", ready: false, detail: "未检测到 Python" },
          { kind: "mcp", label: "关联 MCP 服务", ready: true, detail: "按需开启" },
        ],
        conflictKind: "library_conflict",
        existingId: "id-stat-check",
        existingSource: "ccode",
        hasPendingOptimize: false,
        unmanagedAgentConflicts: ["cursor"],
      },
    ],
  };

  const safety = summarizeImportPreviewSafety(preview);
  assert.equal(safety.zeroScriptsExecuted, true);
  assert.equal(safety.candidateCount, 1);
  assert.equal(safety.totalScripts, 1);
  assert.deepEqual(safety.missingDependencies, ["stat-check: Python 运行环境"]);
  assert.deepEqual(safety.conflictNames, ["stat-check"]);
  assert.deepEqual(safety.unmanagedTargets, [{ skillName: "stat-check", agents: ["cursor"] }]);

  const receipts: SkillTargetReceiptDto[] = [
    {
      agent: "claude-code",
      action: "repair",
      outcome: "repaired",
      mode: "copy",
      beforeDigest: "aaaa1111",
      afterDigest: "ffff9999",
      message: "已单独修复 claude-code 的副本",
    },
    {
      agent: "cursor",
      action: "distribute",
      outcome: "blocked_unmanaged",
      mode: null,
      beforeDigest: "user2222",
      afterDigest: "user2222",
      message: "已跳过用户同名自建目录",
    },
  ];
  const summary = summarizeTargetReceipts(receipts);
  assert.deepEqual(summary.okAgents, ["claude-code"]);
  assert.deepEqual(summary.blockedAgents, ["cursor"]);
  assert.deepEqual(summary.failedAgents, []);
  assert.match(summary.headline, /已完成 1 项.*已保护跳过 1 项/);
});

test("R16 UI (V16A / V16B)：导入前先看说明/脚本/依赖预览，双副本仅修复选中副本而另一份校验值保持不变且不覆盖同名自建目录", async () => {
  const replicaDigests: Record<string, string> = {
    "claude-code": "drifted-claude-001",
    codex: "custom-codex-keep-999",
    cursor: "user-owned-dir-777",
  };
  const repairCalls: { agents: string[]; forceRepairDrifted: boolean }[] = [];

  const prevHost = (globalThis as Record<string, unknown>).__r16SkillHost;
  (globalThis as Record<string, unknown>).__r16SkillHost = {
    invoke: async (cmd: string, args: Record<string, unknown> = {}) => {
      if (cmd === "inspect_skill_targets") {
        const report: SkillTargetInspectionReportDto = {
          id: String(args.id),
          name: "table-audit",
          originKind: "derived_optimized",
          originLabel: "优化另存",
          derivedFrom: ["lit-notes"],
          libraryDigest: "lib-canonical-88888888",
          scripts: [{ relPath: "scripts/check.py", sizeBytes: 512, language: "Python" }],
          dependencies: [
            { kind: "python", label: "Python 运行环境", ready: false, detail: "未检测到 Python（不自动跑脚本）" },
          ],
          selectedProjects: [
            {
              projectPath: "/tmp/her",
              projectName: "HER 综述",
              selectionScope: "step",
              stepNames: ["数据提取"],
            },
          ],
          targets: [
            {
              agent: "claude-code",
              enabledInStore: true,
              distributionState:
                replicaDigests["claude-code"] === "lib-canonical-88888888"
                  ? "copy_ok"
                  : "copy_drifted",
              stateLabel:
                replicaDigests["claude-code"] === "lib-canonical-88888888"
                  ? "独立副本（一致）"
                  : "副本已改动或过期",
              manifestDigest: replicaDigests["claude-code"],
              needsRepair: replicaDigests["claude-code"] !== "lib-canonical-88888888",
              targetPath: "/tmp/agents/claude-code/table-audit",
              detail: "受管独立副本",
            },
            {
              agent: "codex",
              enabledInStore: true,
              distributionState: "copy_drifted",
              stateLabel: "副本已改动或过期",
              manifestDigest: replicaDigests.codex,
              needsRepair: true,
              targetPath: "/tmp/agents/codex/table-audit",
              detail: "受管独立副本",
            },
            {
              agent: "cursor",
              enabledInStore: false,
              distributionState: "unmanaged_user_dir",
              stateLabel: "同名自建目录（不覆盖）",
              manifestDigest: replicaDigests.cursor,
              needsRepair: false,
              targetPath: "/tmp/agents/cursor/table-audit",
              detail: "用户自建同名目录",
            },
          ],
        };
        return report;
      }
      if (cmd === "distribute_or_repair_skill_targets") {
        const agents = (args.agents as string[]) ?? [];
        const force = Boolean(args.forceRepairDrifted);
        repairCalls.push({ agents, forceRepairDrifted: force });
        return agents.map((ag): SkillTargetReceiptDto => {
          const before = replicaDigests[ag];
          if (ag === "cursor") {
            return {
              agent: ag,
              action: "repair",
              outcome: "blocked_unmanaged",
              mode: null,
              beforeDigest: before,
              afterDigest: before,
              message: "存在用户同名自建目录，不覆盖",
            };
          }
          if (!force) {
            return {
              agent: ag,
              action: "repair",
              outcome: "blocked_conflict",
              mode: "copy",
              beforeDigest: before,
              afterDigest: before,
              message: "请先勾选确认覆盖本地改动副本",
            };
          }
          replicaDigests[ag] = "lib-canonical-88888888";
          return {
            agent: ag,
            action: "repair",
            outcome: "repaired",
            mode: "copy",
            beforeDigest: before,
            afterDigest: replicaDigests[ag],
            message: `已单独修复 ${ag} 的副本`,
          };
        });
      }
      throw new Error(`unexpected invoke: ${cmd}`);
    },
  };

  const bundle = await build({
    stdin: {
      contents: `
        export { runSkillInstall } from "./src/skill-install";
        export { SkillImportPreviewPanel, SkillTargetDistributionCard } from "./src/components/SkillImportAndTargetPanel";
      `,
      resolveDir: process.cwd(),
      loader: "ts",
    },
    bundle: true,
    write: false,
    format: "cjs",
    platform: "node",
    external: ["react", "react-dom", "react-dom/client", "react/jsx-runtime", "lucide-react"],
    plugins: [
      {
        name: "r16-stub",
        setup(b) {
          b.onResolve({ filter: /^@tauri-apps\/api\/core$/ }, (args) => ({
            path: args.path,
            namespace: "r16-stub",
          }));
          b.onLoad({ filter: /.*/, namespace: "r16-stub" }, () => ({
            contents: `export const invoke = (cmd, args) => globalThis.__r16SkillHost.invoke(cmd, args);`,
            loader: "js",
          }));
        },
      },
    ],
  });

  const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", {
    url: "http://localhost/",
  });
  const g = globalThis as Record<string, unknown>;
  const saved = {
    window: g.window,
    document: g.document,
    navigator: g.navigator,
    HTMLElement: g.HTMLElement,
    IS_REACT_ACT_ENVIRONMENT: g.IS_REACT_ACT_ENVIRONMENT,
  };
  g.window = dom.window;
  g.document = dom.window.document;
  Object.defineProperty(g, "navigator", { value: dom.window.navigator, configurable: true });
  g.HTMLElement = dom.window.HTMLElement;
  g.IS_REACT_ACT_ENVIRONMENT = true;

  try {
    const mod = { exports: {} as Record<string, unknown> };
    new Function("require", "module", "exports", bundle.outputFiles[0].text)(
      createRequire(import.meta.url),
      mod,
      mod.exports,
    );
    const { SkillImportPreviewPanel, SkillTargetDistributionCard, runSkillInstall } = mod.exports as {
      SkillImportPreviewPanel: React.ComponentType<Record<string, unknown>>;
      SkillTargetDistributionCard: React.ComponentType<Record<string, unknown>>;
      runSkillInstall: typeof import("../src/skill-install.ts").runSkillInstall;
    };

    const container = dom.window.document.getElementById("root")!;
    const root = createRoot(container);

    // 1. 导入预检面板：先看说明、脚本、缺失依赖与同名自建警告，0 脚本执行
    const samplePreview: SkillImportPreviewDto = {
      sourceKind: "zip",
      sourcePath: "/tmp/table-audit.zip",
      scriptsExecuted: 0,
      candidates: [
        {
          name: "table-audit",
          description: "表格一致性审查",
          mdPreview: "审查单位与显著性列",
          inputs: [],
          outputs: [],
          mentionsMcp: false,
          scripts: [{ relPath: "scripts/verify.py", sizeBytes: 640, language: "Python" }],
          dependencies: [{ kind: "python", label: "Python 运行环境", ready: false, detail: "缺 Python" }],
          conflictKind: "library_conflict",
          existingId: "id-1",
          existingSource: "local",
          hasPendingOptimize: false,
          unmanagedAgentConflicts: ["cursor"],
        },
      ],
    };
    let confirmedResolutions: Record<string, string> | null = null;
    await act(async () => {
      root.render(
        React.createElement(SkillImportPreviewPanel, {
          preview: samplePreview,
          busy: false,
          onCancelPreview: () => {},
          onConfirmImport: (res: Record<string, string>) => {
            confirmedResolutions = res;
          },
        }),
      );
    });
    assert.match(container.textContent ?? "", /已执行脚本：0（全程不自动运行脚本）/);
    assert.match(container.textContent ?? "", /scripts\/verify\.py/);
    assert.match(container.textContent ?? "", /缺少依赖 · Python 运行环境/);
    assert.match(container.textContent ?? "", /绝不会覆盖这些用户自建目录/);

    const confirmBtn = Array.from(container.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("确认导入技能库"),
    )!;
    await act(async () => {
      confirmBtn.click();
    });
    assert.deepEqual(confirmedResolutions, { "table-audit": "skip" }, "同名冲突默认跳过保护原内容");

    // 2. 逐目标单副本修复：仅点 claude-code 的「仅修复此副本」，codex 与 cursor 校验值保持不变
    let lastHeadline = "";
    await act(async () => {
      root.render(
        React.createElement(SkillTargetDistributionCard, {
          skillId: "id-table-audit",
          refreshToken: "t1",
          onAfterMutate: (h: string) => {
            lastHeadline = h;
          },
        }),
      );
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });

    assert.match(container.textContent ?? "", /优化另存/);
    assert.match(container.textContent ?? "", /项目选用.*HER 综述（数据提取）/);
    assert.match(container.textContent ?? "", /同名自建目录（不覆盖）/);

    const confirmCheckbox = container.querySelector('input[type="checkbox"]') as HTMLInputElement;
    await act(async () => {
      confirmCheckbox.click();
    });

    const claudeRow = container.querySelector('[data-skill-target-agent="claude-code"]')!;
    const repairClaudeBtn = Array.from(claudeRow.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("仅修复此副本"),
    )!;
    await act(async () => {
      repairClaudeBtn.click();
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });

    assert.deepEqual(repairCalls[0], { agents: ["claude-code"], forceRepairDrifted: true });
    assert.equal(replicaDigests["claude-code"], "lib-canonical-88888888", "选中副本已修复为库校验值");
    assert.equal(replicaDigests.codex, "custom-codex-keep-999", "未选中副本校验值严格保持不变");
    assert.equal(replicaDigests.cursor, "user-owned-dir-777", "用户同名自建目录校验值严格保持不变");
    assert.match(lastHeadline, /已完成 1 项（claude-code）/);
    assert.match(
      container.querySelector('[data-skill-target-receipts="1"]')?.textContent ?? "",
      /已单独修复 claude-code 的副本/,
    );

    // 3. runSkillInstall 同样仅修复指定目标 Agent，不波及其他副本
    replicaDigests["claude-code"] = "drifted-again";
    await runSkillInstall(
      {
        enable: [],
        resync: [skill("table-audit", { "claude-code": true, codex: true }, { id: "id-table-audit" })],
        missing: [],
      },
      "claude-code",
    );
    assert.equal(replicaDigests["claude-code"], "lib-canonical-88888888");
    assert.equal(replicaDigests.codex, "custom-codex-keep-999");

    await act(async () => {
      root.unmount();
    });
  } finally {
    g.window = saved.window;
    g.document = saved.document;
    if (saved.navigator !== undefined) {
      Object.defineProperty(g, "navigator", { value: saved.navigator, configurable: true });
    }
    g.HTMLElement = saved.HTMLElement;
    g.IS_REACT_ACT_ENVIRONMENT = saved.IS_REACT_ACT_ENVIRONMENT;
    (globalThis as Record<string, unknown>).__r16SkillHost = prevHost;
    dom.window.close();
  }
});
