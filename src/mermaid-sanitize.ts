const DROP_TAGS = new Set([
  "script",
  "foreignobject",
  "iframe",
  "object",
  "embed",
  "img",
  "video",
  "audio",
  "input",
  "button",
  "form",
  "link",
  "meta",
  "base",
]);

/** 能取外部资源、执行脚本或把图拖出自己位置的写法；反斜杠转义能绕过关键字匹配，一并不收 */
const UNSAFE_CSS =
  /[\\<]|\/\*|@import|expression\s*\(|javascript:|image-set\s*\(|\bposition\s*:|url\s*\(\s*(?!["']?#)/i;

function isSafeCss(text: string): boolean {
  if (UNSAFE_CSS.test(text)) return false;
  return (text.split('"').length - 1) % 2 === 0 && (text.split("'").length - 1) % 2 === 0;
}

/** 选择器必须从这张图自己的 id 起头，且不能用兄弟组合符选到图外面 */
function isScopedSelector(selector: string, rootId: string): boolean {
  const sel = selector.trim();
  const prefix = `#${rootId}`;
  return sel.startsWith(prefix) && !/[\w-]/.test(sel.charAt(prefix.length)) && !/[+~]/.test(sel);
}

/**
 * mermaid 的配色、描边和文字居中全写在 SVG 自带的 `<style>` 里，整段删掉就只剩黑块黑字。
 * 这里只留限定在本图 id 内的规则与动画帧，其余丢弃：不会影响应用界面，也不会联网。
 */
export function sanitizeMermaidCss(css: string, rootId: string): string {
  if (!rootId) return "";
  const src = css.replace(/\/\*[\s\S]*?\*\//g, "");
  const kept: string[] = [];
  let i = 0;
  while (i < src.length) {
    const open = src.indexOf("{", i);
    if (open < 0) break;
    const semi = src.indexOf(";", i);
    if (semi >= 0 && semi < open) {
      // `@import …;` 这类没有花括号的语句
      i = semi + 1;
      continue;
    }
    let depth = 1;
    let end = open + 1;
    for (; end < src.length && depth > 0; end++) {
      if (src[end] === "{") depth++;
      else if (src[end] === "}") depth--;
    }
    if (depth > 0) break;
    const prelude = src.slice(i, open).trim();
    const body = src.slice(open + 1, end - 1);
    i = end;
    if (!isSafeCss(prelude) || !isSafeCss(body)) continue;
    const ok = prelude.startsWith("@")
      ? /^@(?:-webkit-)?keyframes\s+[\w-]+$/i.test(prelude)
      : !body.includes("{") && prelude.split(",").every((s) => isScopedSelector(s, rootId));
    if (ok) kept.push(`${prelude}{${body}}`);
  }
  return kept.join("");
}

function isDroppedTag(name: string): boolean {
  return DROP_TAGS.has(name.toLowerCase());
}

function stripDangerousAttrs(el: Element): void {
  for (const attr of [...el.attributes]) {
    const name = attr.name;
    const lower = name.toLowerCase();
    if (lower.startsWith("on") || lower.startsWith("@")) {
      el.removeAttribute(name);
      continue;
    }
    if (
      lower === "href" ||
      lower === "xlink:href" ||
      lower.endsWith(":href")
    ) {
      el.removeAttribute(name);
    }
  }
}

/**
 * mermaid.render 产出的 SVG 二次清洗：去掉可执行面与全部链接，样式只留限定在本图内的规则。
 * 解析失败或根不是 svg 返回空串，调用方回落源码。
 */
export function sanitizeMermaidSvg(svg: string, document: Document): string {
  const parser = new document.defaultView!.DOMParser();
  const parsed = parser.parseFromString(svg, "image/svg+xml");
  if (parsed.querySelector("parsererror")) return "";
  const root = parsed.documentElement;
  if (!root || root.localName.toLowerCase() !== "svg") return "";
  const rootId = root.getAttribute("id") ?? "";
  const doomed: Element[] = [];
  const walk = (el: Element) => {
    if (isDroppedTag(el.localName) || isDroppedTag(el.tagName)) {
      doomed.push(el);
      return;
    }
    stripDangerousAttrs(el);
    if (el.localName.toLowerCase() === "style") {
      const css = sanitizeMermaidCss(el.textContent ?? "", rootId);
      if (css) el.textContent = css;
      else doomed.push(el);
      return;
    }
    for (const child of [...el.children]) walk(child);
  };
  walk(root);
  for (const el of doomed) el.remove();
  return root.outerHTML;
}
