import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";
import {
  highlightCodeBlocks,
  highlightDiffLines,
  highlightLanguage,
  highlightLanguageForPath,
  wrapHtmlRange,
} from "../src/code-highlight.ts";

test("围栏语言名 → 认的语言；别名归一，不认识的不猜", () => {
  assert.equal(highlightLanguage("py"), "python");
  assert.equal(highlightLanguage("Python"), "python");
  assert.equal(highlightLanguage("tsx"), "typescript");
  assert.equal(highlightLanguage("sh"), "bash");
  assert.equal(highlightLanguage("tex"), "latex");
  assert.equal(highlightLanguage("R"), "r");
  assert.equal(highlightLanguage(""), null);
  assert.equal(highlightLanguage("brainfuck"), null);
});

test("只给写明语言的代码块上色；文字不变、只上一次；mermaid 与没写语言的原样", async () => {
  const dom = new JSDOM(`<div>
    <pre><code class="language-python">def f(x):\n    return x + 1  # 加一</code></pre>
    <pre><code>plain &lt;b&gt;</code></pre>
    <pre><code class="language-mermaid">graph TD; A-->B;</code></pre>
  </div>`);
  const host = dom.window.document.querySelector("div")!;
  const [py, plain, mermaid] = Array.from(host.querySelectorAll("code"));
  const before = py.textContent;
  await highlightCodeBlocks(host);
  assert.equal(py.dataset.hl, "1");
  assert.ok(py.querySelector(".hljs-keyword"), py.innerHTML);
  assert.ok(py.querySelector(".hljs-comment"));
  assert.equal(py.textContent, before);
  assert.equal(plain.innerHTML, "plain &lt;b&gt;");
  assert.equal(mermaid.dataset.hl, undefined);
  const html = py.innerHTML;
  await highlightCodeBlocks(host);
  assert.equal(py.innerHTML, html);
});

test("diff 按文件路径语法高亮，并与行内差异高亮 wrapHtmlRange 无损共存", async () => {
  assert.equal(highlightLanguageForPath("src/App.css"), "css");
  assert.equal(highlightLanguageForPath("src/components/DiffBody.tsx"), "typescript");
  assert.equal(highlightLanguageForPath("src-tauri/src/net.rs"), "rust");
  assert.equal(highlightLanguageForPath("docs/conventions/design-system.md"), "markdown");
  assert.equal(highlightLanguageForPath("Makefile"), "makefile");
  assert.equal(highlightLanguageForPath("unknown.xyz"), null);

  const lines = ["  width: 5px;", "  border-radius: 2.5px;"];
  const htmls = await highlightDiffLines("src/App.css", lines);
  assert.ok(htmls && htmls.length === 2);
  assert.match(htmls[0], /hljs-/);
  const wrapped = wrapHtmlRange(htmls[0], 9, 10, "ccode-diff-hl-del");
  const dom = new JSDOM(`<div>${wrapped}</div>`);
  const div = dom.window.document.querySelector("div")!;
  assert.equal(div.textContent, "  width: 5px;", "嵌套高亮后纯文本不得增删任何字符");
  assert.equal(div.querySelector(".ccode-diff-hl-del")?.textContent, "5");
});
