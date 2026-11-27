import test from "node:test";
import assert from "node:assert/strict";
import {
  computeAnchoredMenuPos,
  normalizeMenuItems,
  type ContextMenuItem,
} from "../src/context-menu.ts";

const labels = (items: ContextMenuItem[]) =>
  items.map((it) => (it.separator ? "—" : it.header ? `#${it.header}` : it.label));

test("危险项与前面的普通项之间自动补一条分隔线", () => {
  const out = normalizeMenuItems([
    { label: "重命名" },
    { label: "复制路径" },
    { label: "删除", danger: true },
  ]);
  assert.deepEqual(labels(out), ["重命名", "复制路径", "—", "删除"]);
});

test("连续危险项成一组，只在组首补一次；已有分隔线不重复补", () => {
  assert.deepEqual(
    labels(
      normalizeMenuItems([
        { label: "移除" },
        { label: "清除痕迹", danger: true },
        { label: "删除目录", danger: true },
      ]),
    ),
    ["移除", "—", "清除痕迹", "删除目录"],
  );
  assert.deepEqual(
    labels(
      normalizeMenuItems([
        { label: "保留" },
        { separator: true },
        { label: "删除", danger: true },
      ]),
    ),
    ["保留", "—", "删除"],
  );
});

test("条件拼装留下的首尾 / 连续分隔线被收掉", () => {
  assert.deepEqual(
    labels(
      normalizeMenuItems([
        { separator: true },
        { label: "查看对话" },
        { separator: true },
        { separator: true },
        { label: "复制路径" },
        { separator: true },
      ]),
    ),
    ["查看对话", "—", "复制路径"],
  );
  assert.deepEqual(normalizeMenuItems([{ separator: true }]), []);
});

test("段头后紧跟危险项不插分隔线；菜单只有危险项时也不插", () => {
  assert.deepEqual(
    labels(normalizeMenuItems([{ header: "危险操作" }, { label: "删除", danger: true }])),
    ["#危险操作", "删除"],
  );
  assert.deepEqual(labels(normalizeMenuItems([{ label: "删除", danger: true }])), ["删除"]);
});

test("computeAnchoredMenuPos 抵消 Windows 标题栏遮罩偏移且保持视口钳制", () => {
  // Windows：.fixed.inset-0.z-50 遮罩从标题栏下沿（38px）起铺，⋯ 按钮底边+4px 位于视口 y=74
  const win = computeAnchoredMenuPos({
    x: 1264,
    y: 74,
    width: 210,
    height: 112,
    viewportWidth: 1280,
    viewportHeight: 800,
    alignRight: true,
    originLeft: 0,
    originTop: 38,
  });
  // 局部 top=36 → 实际视口位置 38 + 36 = 74，紧贴 ⋯ 按钮下方 4px，不再下飘 38px
  assert.deepEqual(win, { left: 1054, top: 36 });

  // Windows 贴近窗口底部打开：不溢出视口下缘（保留 4px 边距）
  const bottom = computeAnchoredMenuPos({
    x: 600,
    y: 780,
    width: 200,
    height: 160,
    viewportWidth: 1280,
    viewportHeight: 800,
    originTop: 38,
  });
  assert.equal(38 + bottom.top + 160, 796);
  assert.equal(bottom.left, 600);

  // Windows 锚点位于标题栏内时钳在遮罩顶内 4px，不盖住窗口按钮
  const inTitlebar = computeAnchoredMenuPos({
    x: 200,
    y: 30,
    width: 180,
    height: 90,
    viewportWidth: 1280,
    viewportHeight: 800,
    originTop: 38,
  });
  assert.deepEqual(inTitlebar, { left: 200, top: 4 });

  // macOS / Linux（遮罩从视口 0,0 起铺）与原计算一致
  const mac = computeAnchoredMenuPos({
    x: 1264,
    y: 74,
    width: 210,
    height: 112,
    viewportWidth: 1280,
    viewportHeight: 800,
    alignRight: true,
    originLeft: 0,
    originTop: 0,
  });
  assert.deepEqual(mac, { left: 1054, top: 74 });
});
