import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import {
  knownConnectionForm,
  reachNote,
  rememberConnectionForms,
  roleModelsForSave,
  type ConnectionFormDto,
} from "../src/agent-model-usage.ts";
import { SMALL_ROLE_AGENTS } from "../src/gateway-autoconfig.ts";
import { AGENTS, AGENT_PROTOCOLS, type RoleModels } from "../src/types.ts";
import { pickOption, readOptions } from "./select-menu.ts";

/** 后端下发的规格（connection_form.rs 的测试写出并核对，MESA_UPDATE_FIXTURES=1 重写） */
const forms: Record<string, ConnectionFormDto & { protocols: string[] }> = JSON.parse(
  readFileSync(new URL("./fixtures/connection-forms.json", import.meta.url), "utf8"),
);

test("前端的几处名单与后端规格一致", () => {
  assert.deepEqual(Object.keys(forms).sort(), AGENTS.map((a) => a.id).sort());
  const withSmall = Object.keys(forms).filter((id) => forms[id].roles.some((r) => r.key === "small"));
  assert.deepEqual(withSmall.sort(), [...SMALL_ROLE_AGENTS].sort());
  for (const [id, f] of Object.entries(forms)) {
    assert.deepEqual([...(AGENT_PROTOCOLS[id]?.options ?? [])].sort(), [...f.protocols].sort(), `${id} 的接口协议`);
  }
});

test("保存：只存这家规格里有的；规格没取到时不丢已有的", () => {
  const all: RoleModels = { small: "b", subagent: "b", slots: { opus: "b" }, displayNames: { a: "名字" } };
  const models = ["a", "b"];
  assert.deepEqual(roleModelsForSave(forms.codex, all, models, true), { subagent: "b" });
  assert.deepEqual(roleModelsForSave(forms.qwen, all, models, true), { small: "b" });
  assert.deepEqual(roleModelsForSave(forms.kimi, all, models, true), { displayNames: { a: "名字" } });
  assert.deepEqual(roleModelsForSave(forms.cursor, all, models, true), {});
  assert.deepEqual(roleModelsForSave(null, all, models, true), all);
  // Claude：旧绑定（没有 slots）转成显式映射，指向不变；官方账号不转
  assert.deepEqual(roleModelsForSave(forms["claude-code"], {}, models, true).slots, { sonnet: "a", opus: "b" });
  assert.equal(roleModelsForSave(forms["claude-code"], {}, models, false).slots, undefined);
});

test("规格取过一次就记住，只在一条路上生效的写明", () => {
  assert.equal(knownConnectionForm("codex"), null);
  rememberConnectionForms([{ agent: "codex", connectionForm: forms.codex }]);
  assert.equal(knownConnectionForm("codex"), forms.codex);
  assert.equal(reachNote("both"), null);
  assert.match(reachNote("global") ?? "", /只在设为全局后生效/);
});

test("「怎么用这些模型」按规格画：有什么画什么，改了只动那一项", async () => {
  const bundle = await build({
    stdin: {
      contents: `export {createElement, act} from 'react';
        export {createRoot} from 'react-dom/client';
        export {AgentModelUsage} from './src/components/AgentModelUsage';`,
      resolveDir: process.cwd(), loader: "tsx",
    },
    bundle: true, write: false, format: "cjs", platform: "node", jsx: "automatic",
    loader: { ".css": "empty", ".woff": "empty", ".woff2": "empty", ".ttf": "empty", ".svg": "empty", ".gif": "empty" },
    external: ["react", "react-dom", "react-dom/client", "react/jsx-runtime"],
    plugins: [{
      name: "usage-host",
      setup(b) {
        // Claude 的映射表另有自己的能力读写，这里只看「轮到它画」
        b.onResolve({ filter: /ClaudeModelMapping$/ }, () => ({ path: "mapping", namespace: "usage-stub" }));
        b.onLoad({ filter: /.*/, namespace: "usage-stub" }, () => ({
          contents: `export const ClaudeModelMapping = (p) => {
            globalThis.__mapping = p;
            return "映射表：" + p.models.join(",");
          };`,
          loader: "js",
        }));
        b.onResolve({ filter: /\?worker$|\?url$/ }, (args) => ({ path: args.path, namespace: "usage-asset" }));
        b.onLoad({ filter: /.*/, namespace: "usage-asset" }, () => ({ contents: "export default 'data:worker,';", loader: "js" }));
      },
    }],
  });
  const dom = new JSDOM('<div id="root"></div>', { url: "http://localhost/", pretendToBeVisual: true });
  const restore: Array<[string, PropertyDescriptor | undefined]> = [];
  for (const [key, value] of Object.entries({
    window: dom.window, document: dom.window.document, navigator: dom.window.navigator,
    localStorage: dom.window.localStorage, IS_REACT_ACT_ENVIRONMENT: true,
    requestAnimationFrame: dom.window.requestAnimationFrame.bind(dom.window),
    cancelAnimationFrame: dom.window.cancelAnimationFrame.bind(dom.window),
  })) {
    restore.push([key, Object.getOwnPropertyDescriptor(globalThis, key)]);
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  }
  const mod = { exports: {} as any };
  new Function("require", "module", "exports", bundle.outputFiles[0].text)(
    createRequire(import.meta.url), mod, mod.exports,
  );
  const { createElement, act, createRoot, AgentModelUsage } = mod.exports;
  const host = dom.window.document.getElementById("root")!;
  const root = createRoot(host);
  try {
    let saved: RoleModels | null = null;
    let lineup: string[] | null = null;
    const show = async (agent: string, roles: RoleModels = {}, models = ["主", "小", "小", " "]) => {
      saved = null;
      await act(async () =>
        root.render(createElement(AgentModelUsage, {
          key: agent, agentLabel: agent, form: forms[agent], models, roles, connName: "我的中转", gatewayId: null,
          onRolesChange: (r: RoleModels) => { saved = r; },
          onModelsChange: (m: string[], r: RoleModels) => { lineup = m; saved = r; },
        })));
      return host.textContent ?? "";
    };

    // 每家：规格里的角色逐条出现，没有的一条都不出
    for (const [agent, f] of Object.entries(forms)) {
      const text = await show(agent);
      if (f.aliasSlots.length > 0) {
        assert.match(text, /^映射表：主,小$/, agent);
        continue;
      }
      for (const label of ["后台小模型", "子 Agent 模型"]) {
        assert.equal(text.includes(label), f.roles.some((r) => r.label === label), `${agent} 的${label}`);
      }
      for (const r of f.roles) assert.ok(text.includes(r.hint), `${agent}：${r.hint}`);
      assert.equal(text.includes("改模型选择器里的显示名"), f.displayNames !== null, `${agent} 的显示名`);
      const onlyNote = f.roles.length === 0 && !f.displayNames;
      if (onlyNote) assert.equal(text, f.note, agent);
      else {
        assert.ok(text.startsWith(`${agent} 怎么用这些模型`), agent);
        if (f.note) assert.ok(host.querySelector(`[aria-label="${f.note}"]`), `${agent} 的说明收进 ⓘ`);
      }
      // 名单空着时整块不出
      assert.equal(await show(agent, {}, ["", " "]), "", agent);
    }

    // 选模型：选项去重、第一项跟主模型；改一项不动别的
    await show("opencode", { small: "小", displayNames: { 主: "旗舰" } });
    const subagent = () => host.querySelector('[aria-label="子 Agent 模型"]') as HTMLElement;
    assert.deepEqual((await readOptions(act, subagent())).map((o) => o.label), ["跟主模型（主）", "主", "小"]);
    await pickOption(act, subagent(), "小");
    assert.deepEqual(saved, { small: "小", subagent: "小", displayNames: { 主: "旗舰" } });

    // 显示名：默认收着并报改了几个；展开后只在设为全局生效的要写明
    let text = await show("grok", { displayNames: { 主: "旗舰" } });
    assert.match(text, /已改 1 个/);
    const fold = [...host.querySelectorAll("button")].find((b) => b.textContent?.includes("显示名"))!;
    await act(async () => fold.click());
    assert.match(host.textContent ?? "", /只在设为全局后生效/);
    const input = host.querySelector('[aria-label="主 在选择器里的显示名"]') as HTMLInputElement;
    assert.equal(input.value, "旗舰");
    assert.equal(
      (host.querySelector('[aria-label="小 在选择器里的显示名"]') as HTMLInputElement).placeholder,
      "我的中转 · 小",
    );
    await act(async () => {
      Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, "value")!.set!.call(input, "");
      input.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
    });
    assert.deepEqual(saved, { displayNames: {} }, "清空 = 用回默认名，不留空串");

    // Claude 映射表换默认：先转显式再挪顺序，别名指向不跟着变
    text = await show("claude-code", {}, ["a", "b"]);
    await act(async () => (globalThis as any).__mapping.onSetDefault("b"));
    assert.deepEqual(lineup, ["b", "a"]);
    assert.deepEqual((saved as RoleModels | null)?.slots, { sonnet: "a", opus: "b" });
  } finally {
    await act(async () => root.unmount());
    for (const [key, d] of restore) d ? Object.defineProperty(globalThis, key, d) : delete (globalThis as any)[key];
    delete (globalThis as any).__mapping;
    dom.window.close();
  }
});
