import assert from "node:assert/strict";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import test from "node:test";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import { SELECT, pickOption, readOptions } from "./select-menu.ts";

async function mount() {
  const bundle = await build({
    stdin: {
      contents: `export {createElement, Fragment, act} from "react"; export {createRoot} from "react-dom/client"; export {default as Select} from "./src/components/Select";`,
      resolveDir: process.cwd(),
      loader: "tsx",
    },
    bundle: true,
    write: false,
    platform: "node",
    format: "cjs",
    jsx: "automatic",
    external: ["react", "react-dom", "react-dom/client", "react/jsx-runtime"],
    define: { "import.meta.env": "{}" },
  });
  const dom = new JSDOM("<div id=root></div>", { url: "http://localhost" });
  const restore = new Map<string, PropertyDescriptor | undefined>();
  const globals = { window: dom.window, document: dom.window.document, navigator: dom.window.navigator, IS_REACT_ACT_ENVIRONMENT: true };
  for (const [key, value] of Object.entries(globals)) {
    restore.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  }
  const mod = { exports: {} as Record<string, any> };
  new Function("require", "module", "exports", bundle.outputFiles[0].text)(createRequire(import.meta.url), mod, mod.exports);
  const host = dom.window.document.getElementById("root")!;
  const root = mod.exports.createRoot(host);
  return {
    ...(mod.exports as { createElement: any; Fragment: any; act: any; Select: any }),
    dom,
    host,
    render: (node: unknown) => mod.exports.act(async () => root.render(node)),
    async close() {
      await mod.exports.act(async () => root.unmount());
      dom.window.close();
      for (const [key, desc] of restore) {
        if (desc) Object.defineProperty(globalThis, key, desc);
        else Reflect.deleteProperty(globalThis, key);
      }
    },
  };
}

test("Select：选项写法同原生，分组、条件项、数字值都认；选中回传、选原项不回传", async () => {
  const ui = await mount();
  const { createElement: h } = ui;
  const picked: string[] = [];
  let rowClicks = 0;
  try {
    await ui.render(
      h("div", { onClick: () => { rowClicks += 1; } },
        h(ui.Select, { value: 2, "aria-label": "间隔", "data-testid": "gap", className: "h-7 w-full", onChange: (e: any) => picked.push(e.target.value) },
          h("option", { value: "" }, "（不设）"),
          false,
          [1, 2].map((n) => h("option", { key: n, value: n }, "每 ", n, " 小时")),
          h(ui.Fragment, null, h("optgroup", { label: "我的" }, h("option", { value: "own", disabled: true }, "自定义"))),
        )),
    );
    const trigger = ui.host.querySelector<HTMLButtonElement>(SELECT)!;
    assert.equal(trigger.value, "2");
    assert.equal(trigger.textContent, "每 2 小时");
    assert.equal(trigger.getAttribute("data-testid"), "gap");
    assert.equal(ui.host.querySelector(`[aria-label="间隔"]`), trigger);
    assert.deepEqual(await readOptions(ui.act, trigger), [
      { value: "", label: "（不设）" },
      { value: "1", label: "每 1 小时" },
      { value: "2", label: "每 2 小时" },
      { value: "own", label: "自定义" },
    ]);
    await pickOption(ui.act, trigger, "2");
    assert.deepEqual(picked, [], "选当前项不算改动");
    const before = rowClicks;
    await pickOption(ui.act, trigger, "1");
    assert.deepEqual(picked, ["1"]);
    assert.equal(rowClicks, before + 1, "只有点触发钮会冒泡，点菜单项不触发外层整行的点击");
    assert.equal(ui.dom.window.document.activeElement, trigger, "选完焦点回到触发钮");
  } finally {
    await ui.close();
  }
});

test("Select：方向键打开、首字符跳转、Esc 只关菜单并还焦点；值不在选项里显示第一项", async () => {
  const ui = await mount();
  const { createElement: h } = ui;
  const doc = ui.dom.window.document;
  const key = (el: Element, name: string) =>
    ui.act(async () => el.dispatchEvent(new ui.dom.window.KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true })));
  try {
    await ui.render(
      h(ui.Select, { value: "gone", onChange() {} },
        h("option", { value: "a" }, "alpha"), h("option", { value: "b" }, "beta"), h("option", { value: "g" }, "gamma")),
    );
    const trigger = ui.host.querySelector<HTMLButtonElement>(SELECT)!;
    assert.equal(trigger.textContent, "alpha");
    trigger.focus();
    await key(trigger, "ArrowDown");
    const list = doc.querySelector('[role="listbox"]')!;
    assert.ok(list);
    await key(list, "g");
    assert.equal(doc.activeElement?.textContent, "gamma");
    await key(doc.activeElement!, "Escape");
    assert.equal(trigger.getAttribute("aria-expanded"), "false");
    assert.equal(doc.activeElement, trigger);
  } finally {
    await ui.close();
  }
});

test("界面不直接用原生下拉（桌宠小窗例外：自绘菜单会被小窗裁掉）", () => {
  const hits: string[] = [];
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(file);
      else if (entry.name.endsWith(".tsx") && entry.name !== "PetApp.tsx") {
        const code = fs.readFileSync(file, "utf8").replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, "");
        if (/<select\b/.test(code)) hits.push(path.relative(process.cwd(), file));
      }
    }
  };
  walk("src");
  assert.deepEqual(hits, [], "改用 components/Select.tsx 或 PageFrame 的 MenuSelect");
});
