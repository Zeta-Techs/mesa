import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  CHAT_ACCENTS,
  CHAT_FONT_FAMILIES,
  CHAT_FONT_SIZES,
  CHAT_SCROLLBARS,
  CHAT_WIDTHS,
  chatColumnWidth,
  chatFontFamilyStack,
  chatFontSizePx,
  chatStyleVars,
  normalizeChatAccent,
  normalizeChatFontSize,
  normalizeChatScrollbar,
} from "../src/chat-style.ts";

const rust = readFileSync(
  new URL("../src-tauri/src/settings.rs", import.meta.url),
  "utf8",
);
const css = readFileSync(new URL("../src/App.css", import.meta.url), "utf8");

/* Rust 白名单不跟前端，现象是「选了没反应」：逐表钉住 */
function rustTable(name: string): string[] {
  const m = rust.match(new RegExp(`const ${name}: \\[&str; \\d+\\] = \\[([^\\]]*)\\]`));
  assert.ok(m, `settings.rs 缺 ${name}`);
  return [...m[1].matchAll(/"([^"]+)"/g)].map((x) => x[1]);
}

test("前端各表与 Rust 白名单一致", () => {
  assert.deepEqual(rustTable("KNOWN_CHAT_FONT_SIZES"), [...CHAT_FONT_SIZES]);
  assert.deepEqual(rustTable("KNOWN_CHAT_FONT_FAMILIES"), [...CHAT_FONT_FAMILIES]);
  assert.deepEqual(rustTable("KNOWN_CHAT_ACCENTS"), [...CHAT_ACCENTS]);
  assert.deepEqual(rustTable("KNOWN_CHAT_SCROLLBARS"), [...CHAT_SCROLLBARS]);
  assert.deepEqual(rustTable("KNOWN_CHAT_WIDTHS"), [...CHAT_WIDTHS]);
});

test("没调过：不写任何内联变量，保证与改版前同一个样子", () => {
  assert.deepEqual(chatStyleVars({}), {});
  assert.deepEqual(
    chatStyleVars({ chatFontSize: "normal", chatFontFamily: "system" }),
    {},
  );
});

test("正文宽度：自动不写变量；三档递增，随聊天字号变；栏宽与左缘刻度轨都认这个变量", () => {
  assert.equal(chatColumnWidth("auto"), null);
  assert.equal(chatColumnWidth("huge"), null);
  const chars = (["narrow", "medium", "wide"] as const).map((w) => Number(/\* (\d+)/.exec(chatColumnWidth(w)!)![1]));
  assert.ok(chars[0] < chars[1] && chars[1] < chars[2], chars.join());
  assert.match(chatStyleVars({ chatWidth: "wide" })["--ccode-chat-col"], /--ccode-chat-fs/);
  for (const sel of ["ccode-chat-column", "ccode-outline-rail"]) {
    const rule = new RegExp(`\\.${sel} \\{[^}]*\\}`).exec(css)![0];
    assert.match(rule, /--ccode-chat-col\b/, sel);
  }
});

test("非法值落回默认", () => {
  assert.equal(normalizeChatFontSize("huge"), "normal");
  assert.equal(normalizeChatAccent("neon"), "off");
  assert.equal(normalizeChatScrollbar(undefined), "auto");
  assert.equal(chatFontSizePx("huge"), null);
  assert.equal(chatFontFamilyStack("comic"), null);
});

test("字号档递增，衬线栈中文衬线在前", () => {
  const px = (["small", "normal", "large", "xlarge"] as const).map((k) =>
    chatFontSizePx(k),
  );
  assert.equal(px[1], null);
  assert.ok(px[0]! < 13.5 && px[2]! > 14 && px[3]! > px[2]!);
  const serif = chatFontFamilyStack("serif")!;
  assert.ok(serif.indexOf("Source Han Serif SC") < serif.indexOf("Songti SC"));
  assert.ok(serif.indexOf("Songti SC") < serif.indexOf("Georgia"));
  const kai = chatFontFamilyStack("kai")!;
  assert.ok(kai.indexOf("LXGW WenKai") < kai.indexOf("Kaiti SC"));
  assert.ok(kai.includes("KaiTi"), "Windows 要有系统楷体兜底");
  // 没装文楷时西文不用系统楷体自带的老式衬线：西文字体排在文楷之后、系统楷体之前
  assert.ok(kai.indexOf("LXGW WenKai") < kai.indexOf("Charter") && kai.indexOf("Charter") < kai.indexOf("Kaiti SC"));
  assert.ok(kai.indexOf("Palatino Linotype") < kai.indexOf("KaiTi"));
  assert.deepEqual(chatStyleVars({ chatFontSize: "large", chatFontFamily: "mono" }), {
    "--ccode-chat-fs": "15.5px",
    "--ccode-chat-ff": "var(--font-mono)",
  });
});

test("Windows：字号取整数像素、衬线不落宋体、现代黑体装了就用；Mac 照旧", () => {
  for (const k of ["small", "large", "xlarge"] as const) {
    const px = chatFontSizePx(k, true)!;
    assert.equal(px, Math.round(px), `${k} 在 Windows 上是半像素`);
  }
  assert.equal(chatFontSizePx("small"), 12.5);
  const winSerif = chatFontFamilyStack("serif", true)!;
  assert.ok(!winSerif.includes("SimSun"), "Windows 衬线又落到宋体");
  assert.ok(winSerif.indexOf("Georgia") < winSerif.indexOf("Microsoft YaHei UI"));
  const sans = chatFontFamilyStack("sans", true)!;
  assert.ok(sans.indexOf("HarmonyOS Sans SC") < sans.indexOf("Segoe UI"));
  assert.ok(sans.indexOf("Segoe UI") < sans.indexOf("Microsoft YaHei UI"));
  assert.equal(chatFontFamilyStack("sans"), null, "Mac 没有现代黑体档，落回系统");
  assert.deepEqual(chatStyleVars({ chatFontSize: "small", chatFontFamily: "sans" }, true), {
    "--ccode-chat-fs": "13px",
    "--ccode-chat-ff": sans,
  });
});

test("CSS：每个强调色深浅各一套，且气泡与正文都读同一组变量", () => {
  for (const a of CHAT_ACCENTS.filter((x) => x !== "off")) {
    assert.ok(css.includes(`--chat-code-dark-${a}`), `缺深色 ${a}`);
    assert.ok(css.includes(`--chat-code-light-${a}`), `缺浅色 ${a}`);
    assert.ok(css.includes(`data-chat-accent="${a}"`), `缺选择器 ${a}`);
  }
  // 颜色只上字、底一律中性（2026-10-30）：不得回到同色薄底
  assert.match(css, /\.md-chat :not\(pre\) > code \{\s*color: var\(--chat-code, var\(--color-l1\)\);\s*background: color-mix\(in srgb, var\(--color-l1\) 9%, transparent\);/);
  assert.ok(!/color-mix\(in srgb, var\(--chat-code/.test(css), "行内代码底又跟着字染色了");
  // 链接包行内代码与自动文件链接代码统一走链接色，且去掉压在底块上的下划线
  assert.match(css, /\.md-chat a:has\(> code:only-child\)/);
  assert.match(css, /\.md-chat a > code,\s*\.md-chat code\.md-file-link \{\s*color: var\(--color-link\);/);
  // 分节小标题上边距不被 .md-body h3:first-child 清零；代码块内 code 走 block 避免顶部多出一截行高留白
  assert.match(css, /\.md-body > h1:first-child,\s*\.md-body > h2:first-child,\s*\.md-body > h3:first-child \{/);
  assert.match(css, /\.md-chat \.md-fold-head \{[^}]*margin: 1\.25em 0 0\.45em;/);
  assert.match(css, /\.md-body pre code \{[^}]*display: block;/);
  assert.ok(css.includes(".ccode-chat-user"));
  assert.ok(css.includes("var(--ccode-chat-fs"));
  assert.ok(css.includes(".ccode-chat-scroll"));
});

test("CSS：聊天字号阶梯都从 --ccode-chat-fs 取比例，Windows 不被 .md-body 的写死字号字体压住", () => {
  for (const cls of [".ccode-chat-body", ".ccode-chat-meta", ".ccode-chat-code", ".ccode-chat-aside .md-chat"]) {
    const rule = css.slice(css.indexOf(`${cls} {`));
    assert.ok(rule.startsWith(`${cls} {`), `缺 ${cls}`);
    assert.match(rule.slice(0, rule.indexOf("}")), /var\(--ccode-chat-fs, var\(--chat-base\)\)/, cls);
  }
  const win = css.slice(css.indexOf('[data-platform="windows"] .md-chat {'));
  assert.match(win.slice(0, win.indexOf("}")), /font-family: var\(--ccode-chat-ff/);
  // 栏宽按字数并随宽屏容器温和舒展（常规窗口守 52 字，宽屏 / 全屏按 48cqi 舒展到约 68 字）
  assert.match(css, /\.ccode-chat-host \{\s*container: chat-host \/ inline-size;\s*\}/);
  // 输入框底栏按对话栏宽度逐级收起，不按窗口宽度判
  for (const cls of ["cwd", "num", "perm"]) {
    assert.match(css, new RegExp(`@container chat-host \\(max-width: \\d+px\\) \\{[^@]*\\.ccode-meta-${cls} \\{ display: none; \\}`));
  }
  assert.match(
    css,
    /\.ccode-chat-column \{\s*max-width: var\(\s*--ccode-chat-col,\s*clamp\(\s*calc\(var\(--ccode-chat-fs, var\(--chat-base\)\) \* 52 \+ 1rem\),\s*48cqi,\s*calc\(var\(--ccode-chat-fs, var\(--chat-base\)\) \* 68 \+ 1rem\)\s*\)\s*\);/,
  );
  // 输入框宽度过渡仅挂在开聊沉底滑动窗口内，常驻 max-width 过渡会导致系统缩放 / 全屏逐帧顿挫
  assert.match(css, /\.ccode-composer-col\[data-sliding="1"\] \{\s*transition: max-width 260ms/);
  assert.doesNotMatch(css, /\.ccode-composer-col \{\s*transition: max-width/);
  // 中文排版几项都在，代码里关掉自动间距
  assert.match(css, /text-autospace: normal/);
  assert.match(css, /text-wrap: pretty/);
  assert.match(css, /line-break: strict/);
  assert.match(css, /text-autospace: no-autospace/);
});
