import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { JSDOM } from "jsdom";
import {
  applyMotionPref,
  motionMediaText,
  MOTION_PREFS,
  normalizeMotionPref,
  prefersReducedMotion,
} from "../src/motion-pref.ts";

const ON = "(min-width: 0px)";
const OFF = "(max-width: 0px)";

test("动态效果档位与 settings.rs 白名单一致，认不出的值按跟随系统", () => {
  const rust = readFileSync(new URL("../src-tauri/src/settings.rs", import.meta.url), "utf8");
  const table = /const KNOWN_MOTION[^=]*=\s*\[([^\]]*)\]/.exec(rust)?.[1] ?? "";
  assert.deepEqual([...table.matchAll(/"([^"]+)"/g)].map((m) => m[1]), [...MOTION_PREFS]);
  assert.equal(normalizeMotionPref("off"), "system");
  assert.equal(normalizeMotionPref(undefined), "system");
});

test("媒体条件改写：两种写法、复合条件与 no-preference 都对，其余条件不动", () => {
  assert.equal(motionMediaText("(prefers-reduced-motion: reduce)", "system"), "(prefers-reduced-motion: reduce)");
  assert.equal(motionMediaText("(prefers-reduced-motion: reduce)", "reduce"), ON);
  assert.equal(motionMediaText("(prefers-reduced-motion:reduce)", "full"), OFF);
  assert.equal(motionMediaText("(prefers-reduced-motion)", "reduce"), ON);
  assert.equal(motionMediaText("(prefers-reduced-motion: no-preference)", "reduce"), OFF);
  assert.equal(motionMediaText("(prefers-reduced-motion: no-preference)", "full"), ON);
  assert.equal(
    motionMediaText("(hover: hover) and (prefers-reduced-motion: no-preference)", "reduce"),
    `(hover: hover) and ${OFF}`,
  );
  assert.equal(motionMediaText("(min-width: 900px)", "reduce"), "(min-width: 900px)");
});

test("套用到页面：嵌套规则与后加载的样式表都改，选回跟随系统逐条还原", async () => {
  const dom = new JSDOM(
    `<head><style>.a{color:red} @media (prefers-reduced-motion: reduce){.a{animation:none}}
     @supports (display:grid){@media (prefers-reduced-motion: no-preference){.b{animation:x 1s}}}
     @media (min-width: 900px){.c{color:blue}}</style></head><body></body>`,
  );
  const g = globalThis as Record<string, unknown>;
  const before = { window: g.window, document: g.document, MutationObserver: g.MutationObserver };
  Object.assign(g, { window: dom.window, document: dom.window.document, MutationObserver: dom.window.MutationObserver });
  try {
    const medias = () => {
      const out: string[] = [];
      const walk = (rules: CSSRuleList) => {
        for (const r of Array.from(rules) as Array<CSSMediaRule>) {
          if (r.media) out.push(r.media.mediaText);
          if (r.cssRules) walk(r.cssRules);
        }
      };
      for (const s of Array.from(dom.window.document.styleSheets)) walk(s.cssRules);
      return out;
    };
    const initial = medias();
    assert.equal(initial.length, 3);

    applyMotionPref("reduce");
    assert.deepEqual(medias(), [ON, OFF, "(min-width: 900px)"]);
    assert.equal(prefersReducedMotion(), true);

    applyMotionPref("full");
    assert.deepEqual(medias(), [OFF, ON, "(min-width: 900px)"], "两档之间直接切换按原条件重算");
    assert.equal(prefersReducedMotion(), false);

    const late = dom.window.document.createElement("style");
    late.textContent = "@media (prefers-reduced-motion: reduce){.late{animation:none}}";
    dom.window.document.head.append(late);
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(medias().at(-1), OFF, "后加载的样式表也要跟上");

    applyMotionPref("system");
    assert.deepEqual(medias().slice(0, 3), initial);
    assert.equal(prefersReducedMotion(), false, "没有 matchMedia 时按不减少处理");
  } finally {
    applyMotionPref("system");
    Object.assign(g, before);
    dom.window.close();
  }
});

test("脚本里的判断只走 motion-pref，不再各自问 matchMedia", () => {
  for (const f of [
    "components/ChatComposer.tsx", "components/ChatOutlineButton.tsx", "components/ChatSurface.tsx",
    "components/ComposerPet.tsx", "components/ConversationView.tsx", "components/MesaBuddy.tsx",
    "components/MesaThinkingDots.tsx", "components/RailTitle.tsx", "exit-animation.ts", "quota-swipe.ts",
  ]) {
    const src = readFileSync(new URL(`../src/${f}`, import.meta.url), "utf8");
    assert.doesNotMatch(src, /matchMedia[^\n]*prefers-reduced-motion/, f);
  }
});
