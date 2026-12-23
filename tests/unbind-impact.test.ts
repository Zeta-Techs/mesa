import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import {
  buildUnknownGatewayConsumerReport,
  gatewayConsumerCategoryLabel,
  scheduleWarnText,
  usageWarnText,
  type GatewayConsumerReportDto,
} from "../src/unbind-impact.ts";
import {
  formatCostAccountingBreakdown,
  type CostAccountingSummaryDto,
} from "../src/cost-accounting.ts";
import { buildDeskSummaryMarkdown } from "../src/collab-desk.ts";

test("没有受影响定时任务时不出警告", () => {
  assert.equal(scheduleWarnText([]), "");
});

test("定时任务警告列前 3 个名字，超过加「等」", () => {
  const two = scheduleWarnText([{ name: "A" }, { name: "B" }]);
  assert.match(two, /有 2 条定时任务/);
  assert.match(two, /「A」、「B」）/);
  const five = scheduleWarnText(["A", "B", "C", "D", "E"].map((name) => ({ name })));
  assert.match(five, /「A」、「B」、「C」 等）/);
  assert.doesNotMatch(five, /「D」/);
});

test("R15 / V15B：项目与目标引用为 0 时不出警告，但依赖扫描失败（null）必须明确提示未知", () => {
  assert.match(usageWarnText(null), /未知/);
  assert.equal(usageWarnText({ projects: 0, goals: 0 }), "");
  assert.match(usageWarnText({ projects: 2, goals: 1 }), /2 个项目.*1 条目标/s);
});

test("R15 / V15A / V15B：混合运行拆账展示按量、订阅与未计价未知范围，缺价格绝不记作 $0.00 免费且阻断预算上限", () => {
  const mixed: CostAccountingSummaryDto = {
    apiCostUsd: 11.625,
    apiCostCny: 11.625 * 7.35,
    rateUsdCny: 7.35,
    costPartial: true,
    pricingCompleteness: "partial_unknown",
    officialTokens: 1_200_000,
    officialAllTokens: 1_800_000,
    officialSessions: 1,
    apiPricedTokens: 2_100_000,
    apiUnpricedTokens: 400_000,
    unpricedModels: ["unpriced-mystery-v2"],
  };

  const parts = formatCostAccountingBreakdown(mixed, { budgetUsd: 20 });
  assert.match(parts.apiLabel, /≥ \$11\.63/);
  assert.match(parts.officialLabel ?? "", /官方订阅额度内：1\.2M tokens/);
  assert.match(parts.unknownWarning ?? "", /unpriced-mystery-v2.*缺价格不记作免费/);
  assert.equal(parts.blocksBudgetCap, true, "存在未计价按量模型时即使已计价未达上限也触发预算护栏");

  // 全未知价格（apiCostUsd = null）：绝不显示 $0.00 免费
  const allUnknown: CostAccountingSummaryDto = {
    apiCostUsd: null,
    apiCostCny: null,
    rateUsdCny: 7.2,
    costPartial: true,
    pricingCompleteness: "all_unknown",
    officialTokens: 0,
    officialAllTokens: 0,
    officialSessions: 0,
    apiPricedTokens: 0,
    apiUnpricedTokens: 85_000,
    unpricedModels: ["lab-internal-llm"],
  };
  const unkParts = formatCostAccountingBreakdown(allUnknown, { budgetUsd: 5 });
  assert.match(unkParts.apiLabel, /价格未知（缺定价，不记作免费）/);
  assert.doesNotMatch(unkParts.apiLabel, /\$0\.00/);
  assert.equal(unkParts.blocksBudgetCap, true);

  // 协作桌导出纪要同步写入三段拆账
  const md = buildDeskSummaryMarkdown({
    panes: [],
    history: [],
    roundCount: 3,
    costUsd: 11.625,
    costSummary: mixed,
  });
  assert.match(md, /按量 API：≥ \$11\.63/);
  assert.match(md, /官方订阅额度内/);
  assert.match(md, /缺价格不记作免费/);
});

test("R15 UI（V15A / V15B）：协作桌费用拆账浮层与网关删除影响弹窗（全消费者列表 + 迁移改绑 + 扫描失败未知保留原连接）", async () => {
  const bundled = await build({
    stdin: {
      contents: `
        export { default as React } from "react";
        export { createRoot } from "react-dom/client";
        export { act } from "react";
        export { default as CollabDeskHistoryPopover } from "./src/components/CollabDeskHistoryPopover.tsx";
        export { default as GatewayDeleteImpactModal } from "./src/components/GatewayDeleteImpactModal.tsx";
      `,
      resolveDir: process.cwd(),
      loader: "ts",
    },
    bundle: true,
    write: false,
    format: "cjs",
    platform: "node",
    jsx: "automatic",
    external: ["react", "react-dom", "react-dom/client", "react/jsx-runtime", "lucide-react"],
    plugins: [
      {
        name: "stub-tauri-and-frame",
        setup(b) {
          const stubs: Record<string, string> = {
            "@tauri-apps/api/core": `export const invoke = (...args) => globalThis.__TEST_INVOKE__(...args);`,
            "./PageFrame": `
              export const dangerActionClass = "btn-danger";
              export const primaryActionClass = "btn-primary";
              export const quietActionClass = "btn-quiet";
              export const MenuSelect = () => null;
            `,
          };
          b.onResolve({ filter: /.*/ }, (args) =>
            args.path in stubs ? { path: args.path, namespace: "stub" } : undefined,
          );
          b.onLoad({ filter: /.*/, namespace: "stub" }, (args) => ({
            contents: stubs[args.path]!,
            loader: "js",
          }));
        },
      },
    ],
  });

  const dom = new JSDOM("<!doctype html><html><body><div id='app'></div></body></html>", {
    url: "http://localhost/",
  });
  const restore: Array<[string, PropertyDescriptor | undefined]> = [];
  for (const key of ["window", "document", "navigator", "HTMLElement", "HTMLSelectElement"]) {
    restore.push([key, Object.getOwnPropertyDescriptor(globalThis, key)]);
    Object.defineProperty(globalThis, key, {
      configurable: true,
      writable: true,
      value: (dom.window as unknown as Record<string, unknown>)[key],
    });
  }
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  (globalThis as Record<string, unknown>).__TEST_INVOKE__ = async () => null;

  const req = createRequire(import.meta.url);
  const mod = { exports: {} as Record<string, unknown> };
  new Function("require", "module", "exports", bundled.outputFiles[0]!.text)(
    req,
    mod,
    mod.exports,
  );
  const { React, createRoot, act, CollabDeskHistoryPopover, GatewayDeleteImpactModal } =
    mod.exports as {
      React: typeof import("react");
      createRoot: typeof import("react-dom/client").createRoot;
      act: typeof import("react").act;
      CollabDeskHistoryPopover: (props: Record<string, unknown>) => unknown;
      GatewayDeleteImpactModal: (props: Record<string, unknown>) => unknown;
    };

  const host = dom.window.document.getElementById("app")!;
  const root = createRoot(host);

  try {
    // 1. 协作桌往来记录浮层：展示按量、订阅与未计价告警
    const deskSummary: CostAccountingSummaryDto = {
      apiCostUsd: 2.5,
      apiCostCny: 18,
      rateUsdCny: 7.2,
      costPartial: true,
      pricingCompleteness: "partial_unknown",
      officialTokens: 600_000,
      officialAllTokens: 900_000,
      officialSessions: 2,
      apiPricedTokens: 350_000,
      apiUnpricedTokens: 120_000,
      unpricedModels: ["custom-lab-r1"],
    };

    await act(async () => {
      root.render(
        React.createElement(CollabDeskHistoryPopover as never, {
          entries: [],
          maxRounds: 20,
          budgetUsd: 5,
          costUsd: 2.5,
          costSummary: deskSummary,
          onChangeBudgetUsd: () => {},
          onFocusPane: () => {},
          onClose: () => {},
        }),
      );
    });
    const breakdownText = host.querySelector("[data-desk-cost-breakdown]")!.textContent!;
    assert.match(breakdownText, /≥ \$2\.50/);
    assert.match(breakdownText, /官方订阅额度内/);
    assert.match(breakdownText, /custom-lab-r1.*缺价格不记作免费/);

    // 2. V15A：网关删除弹窗列出全部消费者并默认提供迁移目标
    const confirmedChoices: Array<{
      migrateToGatewayId: string | null;
      unbindProfiles: boolean;
    }> = [];
    const completeReport: GatewayConsumerReportDto = {
      gatewayId: "gw-old",
      gatewayName: "实验室旧网关",
      scanStatus: "complete",
      failedScopes: [],
      canDelete: true,
      boundProfileIds: ["p-1"],
      migrationCandidates: [{ gatewayId: "gw-new", name: "实验室新网关" }],
      consumers: [
        { category: "agent_binding", label: "Agent 连接 · codex「旧主力」", refId: "p-1", migratable: true },
        { category: "builtin_ai", label: "内置 AI 分项 · 翻译", refId: "gw:gw-old", migratable: true },
        { category: "image_gen", label: "出图模型默认网关（gpt-image-1）", refId: "gw-old", migratable: true },
        { category: "project_binding", label: "项目「HER 综述」岗位/步骤槽（assistant）", refId: "gw:gw-old", migratable: true },
        { category: "schedule", label: "定时任务「每周一巡检」（启用中）", refId: "gw:gw-old", migratable: true },
      ],
    };
    assert.equal(gatewayConsumerCategoryLabel("image_gen"), "出图默认网关");

    await act(async () => {
      root.render(
        React.createElement(GatewayDeleteImpactModal as never, {
          report: completeReport,
          busy: false,
          onClose: () => {},
          onConfirm: (opts: { migrateToGatewayId: string | null; unbindProfiles: boolean }) =>
            confirmedChoices.push(opts),
        }),
      );
    });

    assert.equal(host.querySelectorAll("[data-consumer-category]").length, 5);
    await act(async () => {
      host.querySelector<HTMLButtonElement>("[data-gateway-delete-confirm]")!.click();
    });
    assert.deepEqual(confirmedChoices, [
      { migrateToGatewayId: "gw-new", unbindProfiles: true },
    ]);

    // 3. V15B：依赖扫描失败时显示「未知」且隐藏删除确认按钮，保留原连接
    const unknownReport = buildUnknownGatewayConsumerReport(
      "gw-old",
      "实验室旧网关",
      "定时计划（schedules.json）解析失败",
    );
    await act(async () => {
      root.render(
        React.createElement(GatewayDeleteImpactModal as never, {
          report: unknownReport,
          busy: false,
          onClose: () => {},
          onConfirm: (opts: { migrateToGatewayId: string | null; unbindProfiles: boolean }) =>
            confirmedChoices.push(opts),
        }),
      );
    });
    assert.ok(host.querySelector("[data-gateway-scan-unknown]"));
    assert.match(host.textContent!, /依赖影响范围：未知（已保留原连接与密钥）/);
    assert.equal(
      host.querySelector("[data-gateway-delete-confirm]"),
      null,
      "扫描未知时严禁渲染删除确认按钮",
    );
  } finally {
    await act(async () => root.unmount());
    dom.window.close();
    for (const [key, descriptor] of restore) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
});
