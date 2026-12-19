import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { summarizeProjectRolePins } from "../src/project-agents.ts";
import { collectPackToolImpact } from "../src/task-packs.ts";
import type { SkillDto, TaskPackDto } from "../src/types.ts";

interface InvokeCall {
  cmd: string;
  args: Record<string, unknown>;
}

async function bundleR19Harness(
  invokeImpl: (cmd: string, args: Record<string, unknown>) => unknown | Promise<unknown>,
) {
  const calls: InvokeCall[] = [];
  const bundle = await build({
    stdin: {
      contents: `
        export * from "./src/project-tool-binding";
        export {
          ProjectStepVersionBindModal,
          ToolImpactAndSelectiveActionModal,
        } from "./src/components/ProjectToolBindingModal";
      `,
      resolveDir: fileURLToPath(new URL("..", import.meta.url)),
      loader: "tsx",
    },
    bundle: true,
    write: false,
    format: "cjs",
    platform: "node",
    jsx: "automatic",
    external: ["react", "react-dom", "react-dom/client", "react/jsx-runtime", "lucide-react"],
    plugins: [
      {
        name: "stub-ui-and-tauri",
        setup(b) {
          b.onResolve({ filter: /^@tauri-apps\/api\/core$/ }, () => ({
            path: "tauri-core",
            namespace: "stub",
          }));
          b.onLoad({ filter: /^tauri-core$/, namespace: "stub" }, () => ({
            contents: `module.exports = { invoke: globalThis.__TEST_R19_INVOKE__ };`,
            loader: "js",
          }));
          b.onResolve({ filter: /^\.\/Modal$/ }, () => ({
            path: "modal-stub",
            namespace: "stub",
          }));
          b.onLoad({ filter: /^modal-stub$/, namespace: "stub" }, () => ({
            contents: `
              const React = require("react");
              module.exports = {
                Modal: ({ title, children, footer }) =>
                  React.createElement("div", { "data-modal": "1" },
                    React.createElement("h2", null, title),
                    React.createElement("div", { "data-modal-body": "1" }, children),
                    React.createElement("div", { "data-modal-footer": "1" }, footer)
                  ),
              };
            `,
            loader: "js",
          }));
          b.onResolve({ filter: /^\.\/PageFrame$/ }, () => ({
            path: "pageframe-stub",
            namespace: "stub",
          }));
          b.onLoad({ filter: /^pageframe-stub$/, namespace: "stub" }, () => ({
            contents: `
              const React = require("react");
              module.exports = {
                dangerActionClass: "btn-danger",
                primaryActionClass: "btn-primary",
                secondaryActionClass: "btn-secondary",
                rowActionClass: "btn-row",
                NoticeBar: ({ children }) => React.createElement("div", { "data-notice": "1" }, children),
                MenuSelect: ({ value, onChange, options, ...rest }) =>
                  React.createElement(
                    "select",
                    {
                      "aria-label": rest["aria-label"] || "选择项目",
                      value,
                      onChange: (e) => onChange(e.target.value),
                    },
                    options.map((o) =>
                      React.createElement("option", { key: o.value, value: o.value }, o.label)
                    )
                  ),
              };
            `,
            loader: "js",
          }));
        },
      },
    ],
  });

  (globalThis as Record<string, unknown>).__TEST_R19_INVOKE__ = async (
    cmd: string,
    args: Record<string, unknown> = {},
  ) => {
    calls.push({ cmd, args });
    return invokeImpl(cmd, args);
  };

  const mod = { exports: {} as Record<string, any> };
  const req = createRequire(import.meta.url);
  new Function("require", "module", "exports", bundle.outputFiles[0]!.text)(
    req,
    mod,
    mod.exports,
  );
  return { exports: mod.exports, calls };
}

test("R19 (V19A)：项目按版本选用职责与任务包依赖盘点；升级预览列出旧新差异与步骤/计划影响，仅选定项目升级且另一项目与活动任务保持原决定，删除前可解绑", async () => {
  // 1) 职责版本与全局预设演进解耦：预设升到 v2 后，项目已锁定的 v1 职责不自动篡改
  const roleStatuses = summarizeProjectRolePins(
    [
      {
        roleId: "method-reviewer",
        roleName: "方法学核查员",
        selectedDigest: "digest-role-v1",
        declaredSteps: ["证据评级"],
        pinnedAt: "2026-12-17T00:00:00Z",
      },
    ],
    { "method-reviewer": "digest-role-v2" },
  );
  assert.equal(roleStatuses.length, 1);
  assert.equal(roleStatuses[0]!.selectedDigest, "digest-role-v1");
  assert.equal(roleStatuses[0]!.hasNewerPresetVersion, true);

  // 2) 任务包对工具的依赖盘点：命中步骤技能、核验脚本与定时触发
  const samplePack = {
    name: "系统综述核查包",
    mcp: ["zotero：读取本地文献库"],
    steps: [
      {
        name: "数据表复核",
        brief: "复核主表",
        skills: ["table-audit"],
        checks: [{ name: "sample-size", skill: "table-audit", script: "scripts/check.py", description: "检查 n" }],
      },
    ],
    trigger: {
      kind: "schedule",
      name: "每周复查",
      skill: "table-audit",
      frequency: "weekly",
      weekday: 1,
      hour: 9,
      minute: 0,
      folder: "",
      exts: [],
      mode: "record",
    },
  } as unknown as TaskPackDto;

  const packSkillHits = collectPackToolImpact([samplePack], "skill", "table-audit");
  assert.equal(packSkillHits.length, 1);
  assert.deepEqual(packSkillHits[0]!.stepNames, ["数据表复核"]);
  assert.deepEqual(packSkillHits[0]!.checkNames, ["数据表复核/sample-size"]);
  assert.equal(packSkillHits[0]!.triggerSummaries.length, 1);

  // 3) JSDOM UI 验证升级预览、仅选定项目 A 升级（项目 B 与活动运行保持原决定）与删除前解绑
  let lastApplyInput: any = null;
  const { exports: lib } = await bundleR19Harness((cmd, args) => {
    if (cmd === "list_task_packs") return [samplePack];
    if (cmd === "preview_tool_upgrade_or_delete_impact") {
      return {
        toolKind: "skill",
        toolName: "table-audit",
        action: (args.input as any).action,
        oldDigest: "11111111aaaa",
        newDigest: "22222222bbbb",
        fileDiffs: [
          {
            path: "SKILL.md",
            before: "# v1 核查样本量",
            after: "# v2 核查样本量与测试时长",
            changeKind: "modified",
          },
        ],
        affectedProjects: [
          {
            projectPath: "C:/proj-a",
            projectName: "课题 A",
            currentPinnedDigest: "11111111aaaa",
            inProjectPool: false,
            affectedSteps: ["数据表复核"],
            affectedSchedules: ["每周复查"],
            affectedTaskPacks: [],
            activeRuns: [
              {
                runId: "run-a1",
                agent: "claude-code",
                taskLabel: "数据表复核",
                currentFrozenDigest: "11111111aaaa",
              },
            ],
          },
          {
            projectPath: "C:/proj-b",
            projectName: "课题 B",
            currentPinnedDigest: "11111111aaaa",
            inProjectPool: false,
            affectedSteps: ["基线对比"],
            affectedSchedules: [],
            affectedTaskPacks: [],
            activeRuns: [],
          },
        ],
        globalTaskPacks: ["系统综述核查包"],
        distributedAgents: ["claude-code"],
        globalMultiVersionSupported: false,
        multiVersionImpactNotice:
          "已向用户级全局目录分发的目标 CLI（claude-code）不支持同名工具多版本同时并存。",
        scanComplete: true,
        unknownImpactReasons: [],
      };
    }
    if (cmd === "apply_selective_tool_upgrade_or_unbind") {
      lastApplyInput = args.input;
      if ((args.input as any).mode === "unbind") {
        return {
          mode: "unbind",
          toolKind: "skill",
          toolName: "table-audit",
          partialFailure: false,
          receipts: [
            {
              projectPath: "C:/proj-a",
              projectName: "课题 A",
              outcome: "unbound",
              selectedDigestAfter: null,
              pendingReloadRunIds: [],
              message: "已解除绑定",
            },
          ],
        };
      }
      return {
        mode: "upgrade",
        toolKind: "skill",
        toolName: "table-audit",
        partialFailure: false,
        receipts: [
          {
            projectPath: "C:/proj-a",
            projectName: "课题 A",
            outcome: "upgraded",
            selectedDigestAfter: "22222222bbbb",
            pendingReloadRunIds: ["run-a1"],
            message: "项目已升级；1 个活动运行仍沿用启动时版本并已标为待重新加载",
          },
          {
            projectPath: "C:/proj-b",
            projectName: "课题 B",
            outcome: "untouched_preserved",
            selectedDigestAfter: "11111111aaaa",
            pendingReloadRunIds: [],
            message: "未勾选升级：保留原选用版本与快照不变",
          },
        ],
      };
    }
    return null;
  });

  const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>");
  const prevWin = globalThis.window;
  const prevDoc = globalThis.document;
  const prevAct = (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT;
  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  const container = dom.window.document.getElementById("root")!;
  const root = createRoot(container);

  try {
    let completedMsg = "";
    await act(async () => {
      root.render(
        React.createElement(lib.ToolImpactAndSelectiveActionModal, {
          toolKind: "skill",
          toolName: "table-audit",
          action: "upgrade",
          onClose: () => {},
          onCompleted: (m: string) => {
            completedMsg = m;
          },
        }),
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    const diffBox = container.querySelector('[data-tool-upgrade-diff="1"]');
    assert.ok(diffBox, "升级预览必须列出旧新文件差异");
    assert.match(diffBox.textContent ?? "", /v1 核查样本量/);
    assert.match(diffBox.textContent ?? "", /v2 核查样本量与测试时长/);
    assert.match(container.textContent ?? "", /每周复查/);
    assert.match(container.textContent ?? "", /活动任务.*标为待重新加载/);

    // 取消勾选课题 B，仅保留课题 A 升级
    const projectCheckboxes = Array.from(
      container.querySelectorAll("ul input[type='checkbox']"),
    ) as HTMLInputElement[];
    assert.equal(projectCheckboxes.length, 2);
    await act(async () => {
      projectCheckboxes[1]!.click();
    });

    const upgradeBtn = Array.from(container.querySelectorAll("button")).find((b) =>
      (b.textContent ?? "").includes("仅升级所选项目"),
    );
    assert.ok(upgradeBtn);
    await act(async () => {
      upgradeBtn.click();
      await Promise.resolve();
    });

    assert.deepEqual(lastApplyInput.selectedProjectPaths, ["C:/proj-a"]);
    assert.equal(lastApplyInput.syncGlobalCliTargets, false);
    assert.match(completedMsg, /已完成 1 个选定项目/);

    // 删除前解绑入口验证
    await act(async () => {
      root.render(
        React.createElement(lib.ToolImpactAndSelectiveActionModal, {
          toolKind: "skill",
          toolName: "table-audit",
          action: "delete",
          onClose: () => {},
          onCompleted: () => {},
        }),
      );
      await Promise.resolve();
      await Promise.resolve();
    });
    const unbindBtn = Array.from(container.querySelectorAll("button")).find((b) =>
      (b.textContent ?? "").includes("先解绑所选项目"),
    );
    assert.ok(unbindBtn, "删除预览应提供先解绑所选项目入口");
    await act(async () => {
      unbindBtn.click();
      await Promise.resolve();
    });
    assert.equal(lastApplyInput.mode, "unbind");
  } finally {
    await act(async () => {
      root.unmount();
    });
    if (prevWin === undefined) delete (globalThis as Record<string, unknown>).window;
    else Object.assign(globalThis, { window: prevWin });
    if (prevDoc === undefined) delete (globalThis as Record<string, unknown>).document;
    else Object.assign(globalThis, { document: prevDoc });
    if (prevAct === undefined) delete (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT;
    else Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: prevAct });
    dom.window.close();
  }
});

test("R19 (V19B)：旧请求迟到不覆盖新选择、并发冲突与部分更新失败保留用户选择草稿、目标不支持多版本并存时明示实际影响并可取消", async () => {
  let resolveSlowProjA!: (val: unknown) => void;
  const slowProjAPromise = new Promise((res) => {
    resolveSlowProjA = res;
  });

  let shouldConflictOnMutate = true;
  let applyCalls = 0;
  let restoredNotice = "";
  const bindingOps: Array<Record<string, unknown>> = [];
  const pin = {
    name: "lit-dedup",
    selectedDigest: "project-v2",
    previousVersion: { digest: "project-v1" },
  };

  const { exports: lib } = await bundleR19Harness((cmd, args) => {
    if (cmd === "list_projects") {
      return [
        { name: "慢响应项目 A", path: "C:/slow-a" },
        { name: "当前选择项目 B", path: "C:/fast-b" },
      ];
    }
    if (cmd === "inspect_project_tool_bindings") {
      if (args.projectRoot === "C:/slow-a") return slowProjAPromise;
      return {
        projectRoot: "C:/fast-b",
        projectConfigVersion: "ver-b1",
        bindingVersion: "bind-b1",
        poolSkills: [],
        stepSkills: [{ stepName: "步骤 B-实验复核", skills: [], requiredSkills: [] }],
        skillPins: [pin],
        mcpPins: [],
        rolePins: [],
        activeTaskDecisions: [],
      };
    }
    if (cmd === "mutate_project_tool_bindings") {
      const input = args.input as { projectRoot: string; baseBindingVersion: string; ops: Array<Record<string, unknown>> };
      bindingOps.push(...input.ops);
      if (input.ops[0]?.kind === "restore_previous_skill") {
        assert.equal(input.projectRoot, "C:/fast-b");
        assert.equal(input.baseBindingVersion, "bind-b2");
        return {
          status: "applied",
          snapshot: { skillPins: [{ ...pin, selectedDigest: "project-v1" }] },
        };
      }
      if (shouldConflictOnMutate) {
        return {
          status: "conflict",
          mergedConcurrently: false,
          conflicts: [
            {
              scope: "step:步骤 B-实验复核",
              targetName: "lit-dedup",
              expected: "未挂载",
              actual: "已挂载",
              message: "步骤「步骤 B-实验复核」对技能「lit-dedup」的绑定已被其他操作并发修改",
            },
          ],
          snapshot: {
            projectRoot: "C:/fast-b",
            projectConfigVersion: "ver-b2",
            bindingVersion: "bind-b2",
            poolSkills: [],
            stepSkills: [
              { stepName: "步骤 B-实验复核", skills: ["lit-dedup"], requiredSkills: ["lit-dedup"] },
            ],
            skillPins: [pin],
            mcpPins: [],
            rolePins: [],
            activeTaskDecisions: [],
          },
        };
      }
      return {
        status: "applied",
        mergedConcurrently: true,
        conflicts: [],
        snapshot: {
          projectRoot: "C:/fast-b",
          projectConfigVersion: "ver-b3",
          bindingVersion: "bind-b3",
          poolSkills: [],
          stepSkills: [
            { stepName: "步骤 B-实验复核", skills: ["lit-dedup"], requiredSkills: ["lit-dedup"] },
          ],
          skillPins: [],
          mcpPins: [],
          rolePins: [],
          activeTaskDecisions: [],
        },
      };
    }
    if (cmd === "list_task_packs") return [];
    if (cmd === "preview_tool_upgrade_or_delete_impact") {
      return {
        toolKind: "skill",
        toolName: "lit-dedup",
        action: "upgrade",
        oldDigest: "aaaa0001",
        newDigest: "bbbb0002",
        fileDiffs: [],
        affectedProjects: [
          {
            projectPath: "C:/ok-proj",
            projectName: "正常项目",
            currentPinnedDigest: "aaaa0001",
            inProjectPool: false,
            affectedSteps: ["去重"],
            affectedSchedules: [],
            affectedTaskPacks: [],
            activeRuns: [],
          },
          {
            projectPath: "C:/fail-proj",
            projectName: "写失败项目",
            currentPinnedDigest: "aaaa0001",
            inProjectPool: false,
            affectedSteps: ["去重"],
            affectedSchedules: [],
            affectedTaskPacks: [],
            activeRuns: [],
          },
        ],
        globalTaskPacks: [],
        distributedAgents: ["claude-code", "codex"],
        globalMultiVersionSupported: false,
        multiVersionImpactNotice:
          "已向用户级全局目录分发的目标 CLI（claude-code、codex）不支持同名工具多版本同时并存。",
        scanComplete: true,
        unknownImpactReasons: [],
      };
    }
    if (cmd === "apply_selective_tool_upgrade_or_unbind") {
      applyCalls += 1;
      return {
        mode: "upgrade",
        toolKind: "skill",
        toolName: "lit-dedup",
        partialFailure: true,
        receipts: [
          {
            projectPath: "C:/ok-proj",
            projectName: "正常项目",
            outcome: "upgraded",
            selectedDigestAfter: "bbbb0002",
            pendingReloadRunIds: [],
            message: "已升级",
          },
          {
            projectPath: "C:/fail-proj",
            projectName: "写失败项目",
            outcome: "failed",
            selectedDigestAfter: null,
            pendingReloadRunIds: [],
            message: "配置文件被占用，写入失败",
          },
        ],
      };
    }
    return null;
  });

  const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>");
  const prevWin = globalThis.window;
  const prevDoc = globalThis.document;
  const prevAct = (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT;
  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  const container = dom.window.document.getElementById("root")!;
  const root = createRoot(container);

  try {
    const testSkill = {
      id: "sk-lit-dedup",
      name: "lit-dedup",
      contentDigest: "digest-v1",
    } as unknown as SkillDto;

    // 1) 初次挂载先自动请求慢响应项目 A；用户立刻切换到项目 B 并勾选「步骤 B-实验复核」
    await act(async () => {
      root.render(
        React.createElement(lib.ProjectStepVersionBindModal, {
          skill: testSkill,
          onClose: () => {},
          onBound: (message: string) => { restoredNotice = message; },
        }),
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    const selectEl = container.querySelector("select") as HTMLSelectElement;
    assert.ok(selectEl);
    await act(async () => {
      selectEl.value = "C:/fast-b";
      selectEl.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
      await Promise.resolve();
      await Promise.resolve();
    });

    assert.match(container.textContent ?? "", /步骤 B-实验复核/);
    const stepCheckbox = container.querySelector(
      "input[type='checkbox']",
    ) as HTMLInputElement;
    assert.ok(stepCheckbox);
    await act(async () => {
      stepCheckbox.click();
    });
    assert.equal(stepCheckbox.checked, true);

    // 此时项目 A 的慢请求迟到返回：必须被 createBindingRequestGate 丢弃，绝不覆盖项目 B 与已勾选状态！
    await act(async () => {
      resolveSlowProjA({
        projectRoot: "C:/slow-a",
        projectConfigVersion: "ver-a1",
        bindingVersion: "bind-a1",
        poolSkills: [],
        stepSkills: [{ stepName: "迟到步骤 A-不应出现", skills: [], requiredSkills: [] }],
        skillPins: [],
        mcpPins: [],
        rolePins: [],
        activeTaskDecisions: [],
      });
      await Promise.resolve();
      await Promise.resolve();
    });

    assert.doesNotMatch(
      container.textContent ?? "",
      /迟到步骤 A-不应出现/,
      "旧请求迟到返回不得覆盖后选项目的状态",
    );
    assert.equal(
      (container.querySelector("input[type='checkbox']") as HTMLInputElement).checked,
      true,
      "用户在项目 B 的勾选选择必须完整保留",
    );

    // 2) 提交时遇到同一项并发冲突：展示冲突提示且保留用户草稿勾选，不关闭弹窗
    const saveBtn = Array.from(container.querySelectorAll("button")).find((b) =>
      (b.textContent ?? "").includes("按修改项保存"),
    );
    assert.ok(saveBtn);
    await act(async () => {
      saveBtn.click();
      await Promise.resolve();
    });
    const conflictBanner = container.querySelector('[data-binding-conflicts="1"]');
    assert.ok(conflictBanner, "并发冲突时应展示冲突详情并保留用户草稿");
    assert.equal(
      (container.querySelector("input[type='checkbox']") as HTMLInputElement).checked,
      true,
    );
    assert.deepEqual(bindingOps.map((op) => op.kind), ["add_step_skill"]);
    assert.equal(bindingOps[0]?.versionDigest, undefined);
    shouldConflictOnMutate = false;
    const restoreButton = Array.from(container.querySelectorAll("button")).find((button) =>
      button.textContent?.includes("回退到 project-v1"),
    );
    assert.ok(restoreButton);
    await act(async () => {
      restoreButton.click();
      restoreButton.click();
    });
    assert.match(restoredNotice, /回退到固定版本 project-v1/);
    assert.deepEqual(bindingOps.slice(1), [{
      kind: "restore_previous_skill",
      toolKind: "skill",
      targetName: "lit-dedup",
      versionDigest: "project-v1",
      expectedPriorDigest: "project-v2",
    }]);

    // 3) 目标 CLI 不支持多版本并存时明示实际影响，点「取消」零写入；部分项目更新失败保留未完成项目选择
    let closedCount = 0;
    await act(async () => {
      root.render(
        React.createElement(lib.ToolImpactAndSelectiveActionModal, {
          toolKind: "skill",
          toolName: "lit-dedup",
          action: "upgrade",
          onClose: () => {
            closedCount += 1;
          },
          onCompleted: () => {},
        }),
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    const multiVerBox = container.querySelector('[data-multi-version-warning="1"]');
    assert.ok(multiVerBox, "目标 CLI 不支持多版本并存时必须明示实际影响");
    assert.match(multiVerBox.textContent ?? "", /claude-code、codex.*不支持同名工具多版本/);

    const cancelBtn = Array.from(container.querySelectorAll("button")).find(
      (b) => (b.textContent ?? "").trim() === "取消",
    );
    assert.ok(cancelBtn);
    await act(async () => {
      cancelBtn.click();
    });
    assert.equal(closedCount, 1);
    assert.equal(applyCalls, 0, "用户点击取消时不得执行任何升级写入");

    // 执行多项目升级且其中第二个项目写失败：第一个成功项目取消待办勾选，第二个失败项目保留勾选供直接重试
    const upgradeBtn = Array.from(container.querySelectorAll("button")).find((b) =>
      (b.textContent ?? "").includes("仅升级所选项目"),
    );
    assert.ok(upgradeBtn);
    await act(async () => {
      upgradeBtn.click();
      await Promise.resolve();
    });

    assert.equal(applyCalls, 1);
    const projBoxesAfter = Array.from(
      container.querySelectorAll("ul input[type='checkbox']"),
    ) as HTMLInputElement[];
    assert.equal(projBoxesAfter[0]!.checked, false, "已完成升级的项目移出待重试勾选");
    assert.equal(projBoxesAfter[1]!.checked, true, "更新失败的项目必须保留勾选草稿供用户重试");
  } finally {
    await act(async () => {
      root.unmount();
    });
    if (prevWin === undefined) delete (globalThis as Record<string, unknown>).window;
    else Object.assign(globalThis, { window: prevWin });
    if (prevDoc === undefined) delete (globalThis as Record<string, unknown>).document;
    else Object.assign(globalThis, { document: prevDoc });
    if (prevAct === undefined) delete (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT;
    else Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: prevAct });
    dom.window.close();
  }
});
