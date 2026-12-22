import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";
import { sanitizeMermaidCss, sanitizeMermaidSvg } from "../src/mermaid-sanitize.ts";

const dom = new JSDOM("");
const doc = dom.window.document;

test("良性 svg 保真", () => {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg"><text>A</text></svg>`;
  const out = sanitizeMermaidSvg(svg, doc);
  assert.match(out, /<svg/i);
  assert.match(out, />A</);
});

test("剥 script / foreignObject / 事件 / 全部 href", () => {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg">
    <script>alert(1)</script>
    <foreignObject><div>x</div></foreignObject>
    <a href="javascript:alert(1)" onclick="alert(1)">
      <text>ok</text>
    </a>
  </svg>`;
  const out = sanitizeMermaidSvg(svg, doc);
  assert.doesNotMatch(out, /script/i);
  assert.doesNotMatch(out, /foreignObject/i);
  assert.doesNotMatch(out, /href/i);
  assert.doesNotMatch(out, /onclick/i);
  assert.match(out, />ok</);
});

test("畸形 XML 与非 svg 根返回空串", () => {
  assert.equal(sanitizeMermaidSvg("<not-svg></not-svg>", doc), "");
  assert.equal(sanitizeMermaidSvg("<svg><", doc), "");
});

test("保留限定在本图 id 内的样式，图才有底色和居中文字", () => {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" id="md-mermaid-1"><style>#md-mermaid-1 .node rect{fill:#eee;stroke:#999;}#md-mermaid-1 .a&gt;.b,#md-mermaid-1 text{text-anchor:middle;}@keyframes dash{to{stroke-dashoffset:0;}}#md-mermaid-1 .e{marker-end:url(#arrow);}</style><g class="node"><rect/></g></svg>`;
  const out = sanitizeMermaidSvg(svg, doc);
  assert.match(out, /#md-mermaid-1 \.node rect\{fill:#eee;stroke:#999;\}/);
  assert.match(out, /text-anchor:middle/);
  assert.match(out, /@keyframes dash/);
  assert.match(out, /url\(#arrow\)/);
});

test("样式里影响图外、联网或可执行的规则全部丢弃", () => {
  const id = "md-mermaid-1";
  const bad = [
    "body{display:none}",
    "#md-mermaid-12 rect{fill:red}",
    "#md-mermaid-1 rect,.ccode-app-shell{opacity:0}",
    "#md-mermaid-1 ~ div{display:none}",
    "#md-mermaid-1{position:fixed;inset:0}",
    "#md-mermaid-1 rect{fill:url(https://x.test/a)}",
    "#md-mermaid-1 rect{fill:u\\72l(https://x.test/a)}",
    '@import "https://x.test/a.css";',
    "@font-face{font-family:x;src:url(https://x.test/a)}",
    "@media screen{body{display:none}}",
    '#md-mermaid-1 rect{content:"} body{display:none}',
  ];
  for (const css of bad) assert.equal(sanitizeMermaidCss(css, id), "", css);
  assert.equal(sanitizeMermaidCss(bad.join("") , id), "");
  assert.equal(sanitizeMermaidCss("#a rect{fill:red}", ""), "", "没有 id 的图不收样式");
  assert.equal(
    sanitizeMermaidCss(`@import url(x);#${id} rect{fill:red}`, id),
    `#${id} rect{fill:red}`,
    "坏规则不连累后面的好规则",
  );
});
