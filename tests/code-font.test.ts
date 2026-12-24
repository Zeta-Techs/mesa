import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { JSDOM } from "jsdom";
import { applyCodeFont, codeFontStack, CODE_FONT_SIZES, followCodeFont, normalizeCodeFontSize } from "../src/code-font.ts";
import { MONO_FALLBACK_STACK, monoFallbackStack } from "../src/terminal-font.ts";

test("代码字号档位与 settings.rs 白名单一致，不在档位里按自动", () => {
  const rust = readFileSync(new URL("../src-tauri/src/settings.rs", import.meta.url), "utf8");
  const table = /const KNOWN_CODE_FONT_SIZES[^=]*=\s*\[([^\]]*)\]/.exec(rust)?.[1] ?? "";
  assert.deepEqual(table.split(",").map((n) => Number(n.trim())), [...CODE_FONT_SIZES]);
  assert.equal(normalizeCodeFontSize(99), 0);
  assert.equal(normalizeCodeFontSize(undefined), 0);
});

test("字体栈：默认不改；和终端一样取终端那款；带引号的自填名不破坏样式串", () => {
  assert.equal(codeFontStack(""), null);
  assert.equal(codeFontStack(undefined, "Iosevka"), null);
  assert.ok(codeFontStack("terminal", "Iosevka")!.startsWith("'Iosevka', "));
  assert.ok(codeFontStack("terminal", null)!.startsWith("'JetBrains Mono', "));
  assert.ok(codeFontStack(`Fira "Code"'`)!.startsWith("'Fira Code', "));
});

test("画到根元素：没调过不写变量；编辑器跟着换；终端的回退链不受影响", () => {
  const dom = new JSDOM("<html></html>");
  const g = globalThis as Record<string, unknown>;
  const keep = { document: g.document, addEventListener: g.addEventListener, removeEventListener: g.removeEventListener, dispatchEvent: g.dispatchEvent, Event: g.Event };
  Object.assign(g, {
    document: dom.window.document,
    addEventListener: dom.window.addEventListener.bind(dom.window),
    removeEventListener: dom.window.removeEventListener.bind(dom.window),
    dispatchEvent: dom.window.dispatchEvent.bind(dom.window),
    Event: dom.window.Event,
  });
  try {
    const style = dom.window.document.documentElement.style;
    const seen: string[] = [];
    const stop = followCodeFont({ updateOptions: (o) => seen.push(o.fontFamily) }, () => {});
    applyCodeFont({});
    assert.equal(style.getPropertyValue("--font-mono"), "");
    assert.deepEqual(seen, [], "没变化不打扰编辑器");

    applyCodeFont({ codeFontFamily: "Iosevka", codeFontSize: 14 });
    assert.ok(style.getPropertyValue("--font-mono").startsWith("'Iosevka'"));
    assert.equal(style.getPropertyValue("--ccode-code-fs"), "14px");
    assert.equal(seen.length, 1);
    assert.equal(monoFallbackStack(), MONO_FALLBACK_STACK, "终端的回退链不跟代码字体走");

    applyCodeFont({ codeFontFamily: "", codeFontSize: 0 });
    assert.equal(style.getPropertyValue("--font-mono"), "");
    assert.equal(style.getPropertyValue("--ccode-code-fs"), "");
    assert.equal(seen.at(-1), "", "选回默认时编辑器回到自带字体");
    stop();
    applyCodeFont({ codeFontFamily: "Menlo" });
    assert.equal(seen.length, 2, "关掉的编辑器不再收到变化");
  } finally {
    Object.assign(g, keep);
    dom.window.close();
  }
});
