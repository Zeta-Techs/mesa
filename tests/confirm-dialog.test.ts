import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import {
  confirmKeyAction,
  factTone,
  inferConfirmText,
  parseConfirmMessage,
} from "../src/confirm-dialog.ts";

test("确认框：Esc 一律取消", () => {
  assert.equal(
    confirmKeyAction({
      key: "Escape",
      alert: false,
      focusedIsCancel: false,
      enterBlocked: false,
    }),
    "cancel",
  );
  assert.equal(
    confirmKeyAction({
      key: "Escape",
      alert: true,
      focusedIsCancel: false,
      enterBlocked: false,
    }),
    "cancel",
  );
});

test("确认框：Enter 在取消钮上取消，否则确认", () => {
  assert.equal(
    confirmKeyAction({
      key: "Enter",
      alert: false,
      focusedIsCancel: true,
      enterBlocked: false,
    }),
    "cancel",
  );
  assert.equal(
    confirmKeyAction({
      key: "Enter",
      alert: false,
      focusedIsCancel: false,
      enterBlocked: false,
    }),
    "confirm",
  );
});

test("确认框：单按钮提示 Enter 确认；组词中的 Enter 忽略", () => {
  assert.equal(
    confirmKeyAction({
      key: "Enter",
      alert: true,
      focusedIsCancel: false,
      enterBlocked: false,
    }),
    "confirm",
  );
  assert.equal(
    confirmKeyAction({
      key: "Enter",
      alert: false,
      focusedIsCancel: false,
      enterBlocked: true,
    }),
    "none",
  );
});

test("正文结构化：首段短句当标题、成组键值行当对照表、注意段当注意条", () => {
  const c = parseConfirmMessage(
    "清除「Blender」的 Mesa 痕迹？\n\n" +
      "文件夹与你的文件：保留\n" +
      ".ccode/（档案卡、任务卡、各步骤 TASK.md 内容）：移入回收站（可找回）\n" +
      "工作区 worktree 与分支、注册记录：彻底删除\n\n" +
      "注意：如果 .ccode 曾被 git 跟踪，需要你自行提交。",
  );
  assert.equal(c.title, "清除「Blender」的 Mesa 痕迹？");
  assert.equal(c.blocks.length, 2);
  const facts = c.blocks[0];
  assert.equal(facts.kind, "facts");
  if (facts.kind === "facts") {
    assert.deepEqual(
      facts.rows.map((r) => [r.key, r.tone]),
      [
        ["文件夹与你的文件", "safe"],
        [".ccode/（档案卡、任务卡、各步骤 TASK.md 内容）", "neutral"],
        ["工作区 worktree 与分支、注册记录", "danger"],
      ],
    );
  }
  assert.deepEqual(c.blocks[1], {
    kind: "note",
    text: "如果 .ccode 曾被 git 跟踪，需要你自行提交。",
  });
});

test("正文结构化：单行键值不成表、半角冒号不认、长首段不当标题", () => {
  // 单独一行「x：y」更像一句话，不拆表
  assert.deepEqual(parseConfirmMessage("标题？\n\n复制失败：网络错误").blocks, [
    { kind: "text", text: "复制失败：网络错误" },
  ]);
  // 半角冒号（路径、URL）不当键值
  const p = parseConfirmMessage("删除？\n\nC:\\Users\\a\nhttps://x.org/a");
  assert.equal(p.blocks[0].kind, "text");
  // 首段过长 / 多行 → 无标题，全部进正文
  const long = "很".repeat(61);
  assert.equal(parseConfirmMessage(long).title, null);
  assert.equal(parseConfirmMessage("第一行\n第二行").title, null);
});

test("后果语气：保留为安全、彻底/不可恢复为危险", () => {
  assert.equal(factTone("保留"), "safe");
  assert.equal(factTone("彻底删除"), "danger");
  assert.equal(factTone("删除后不可恢复"), "danger");
  assert.equal(factTone("移入回收站（可找回）"), "neutral");
});

test("危险按钮文字取标题里最早的动词；显式文字优先；非危险不推断", () => {
  assert.equal(inferConfirmText("清除「x」的 Mesa 痕迹？", true, undefined), "清除");
  assert.equal(
    inferConfirmText("只移除「x」的项目注册，不删除磁盘目录。继续？", true, undefined),
    "移除",
  );
  assert.equal(inferConfirmText("删除项目「x」？", true, "仍要删除"), "仍要删除");
  assert.equal(inferConfirmText("删除项目「x」？", false, undefined), "确认");
  assert.equal(inferConfirmText("继续？", true, undefined), "确认");
  assert.equal(inferConfirmText(null, true, undefined), "确认");
});

test("【R02 · M01】危险确认框键盘纯函数：仅在确认钮获焦且非连发、非组词时响应 Enter", () => {
  // 首帧焦点仍在背景（既非取消也非确认）：危险框必须忽略 Enter，普通框仍确认
  assert.equal(
    confirmKeyAction({
      key: "Enter",
      alert: false,
      danger: true,
      focusedIsCancel: false,
      focusedIsConfirm: false,
      enterBlocked: false,
      repeat: false,
    }),
    "none",
  );
  // 焦点已到确认钮，但属于按住回车连发（repeat=true）或 IME 锁未解：忽略
  assert.equal(
    confirmKeyAction({
      key: "Enter",
      alert: false,
      danger: true,
      focusedIsCancel: false,
      focusedIsConfirm: true,
      enterBlocked: false,
      repeat: true,
    }),
    "none",
  );
  assert.equal(
    confirmKeyAction({
      key: "Enter",
      alert: false,
      danger: true,
      focusedIsCancel: false,
      focusedIsConfirm: true,
      enterBlocked: true,
      repeat: false,
    }),
    "none",
  );
  // IME 组词中取消候选词的 Esc 不关窗
  assert.equal(
    confirmKeyAction({
      key: "Escape",
      alert: false,
      danger: true,
      focusedIsCancel: true,
      focusedIsConfirm: false,
      enterBlocked: true,
    }),
    "none",
  );
  // 焦点明确在确认钮上的新按下 Enter：确认
  assert.equal(
    confirmKeyAction({
      key: "Enter",
      alert: false,
      danger: true,
      focusedIsCancel: false,
      focusedIsConfirm: true,
      enterBlocked: false,
      repeat: false,
    }),
    "confirm",
  );
});

test("【R02 · V02A/V02B】ConfirmDialogHost DOM：首帧背景回车、连发、中文组词与弹窗替换均不误确认，Tab 到确认钮按一次回车仅生效一次", async () => {
  const bundle = await build({
    stdin: {
      contents: `
        export { createElement, act } from "react";
        export { createRoot } from "react-dom/client";
        export { ConfirmDialogHost, confirmDialog } from "./src/components/ConfirmDialog";
      `,
      resolveDir: process.cwd(),
      loader: "tsx",
    },
    bundle: true,
    write: false,
    format: "cjs",
    platform: "node",
    jsx: "automatic",
    external: ["react", "react-dom", "react-dom/client", "react/jsx-runtime"],
  });

  const dom = new JSDOM('<button id="bg-btn">背景按钮</button><div id="root"></div>', {
    url: "http://localhost/",
    pretendToBeVisual: true,
  });
  // 受控 requestAnimationFrame 队列：精确模拟第 0 帧（焦点还在背景）、弹窗替换取消旧 rAF 与组词解锁帧
  let rafSeq = 0;
  const rafQueue = new Map<number, FrameRequestCallback>();
  const runNextFrame = () => {
    const entries = [...rafQueue.entries()];
    rafQueue.clear();
    for (const [, cb] of entries) cb(16);
  };

  const restore: Array<[string, PropertyDescriptor | undefined]> = [];
  for (const [key, value] of Object.entries({
    window: dom.window,
    document: dom.window.document,
    navigator: dom.window.navigator,
    HTMLElement: dom.window.HTMLElement,
    requestAnimationFrame: (cb: FrameRequestCallback) => {
      const id = ++rafSeq;
      rafQueue.set(id, cb);
      return id;
    },
    cancelAnimationFrame: (id: number) => {
      rafQueue.delete(id);
    },
    IS_REACT_ACT_ENVIRONMENT: true,
  })) {
    restore.push([key, Object.getOwnPropertyDescriptor(globalThis, key)]);
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  }

  const compiled = { exports: {} as Record<string, any> };
  new Function("require", "module", "exports", bundle.outputFiles[0].text)(
    createRequire(import.meta.url),
    compiled,
    compiled.exports,
  );
  const { createElement: h, act, createRoot, ConfirmDialogHost, confirmDialog } = compiled.exports;
  const host = dom.window.document.getElementById("root")!;
  const bgBtn = dom.window.document.getElementById("bg-btn") as HTMLButtonElement;
  const root = createRoot(host);

  try {
    await act(async () => {
      root.render(h(ConfirmDialogHost));
    });
    bgBtn.focus();
    assert.equal(dom.window.document.activeElement, bgBtn);

    // 1. 打开危险弹窗 A，第 0 帧（rAF 尚未执行、焦点仍在 bgBtn）按 Enter：不得确认也不得关闭
    let settledA: boolean | null = null;
    let settledB: boolean | null = null;
    await act(async () => {
      void confirmDialog("删除会话「甲」？", { danger: true }).then((ok: boolean) => {
        settledA = ok;
      });
    });
    await act(async () => {
      dom.window.dispatchEvent(
        new dom.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
      );
    });
    assert.equal(settledA, null, "首帧背景焦点下的 Enter 不得误确认危险弹窗");

    // 2. 在第 0 帧直接替换为普通弹窗 B（focusCancel: false），验证旧弹窗 A 按取消结算且旧 rAF 已取消
    await act(async () => {
      void confirmDialog("删除会话「乙」？", { danger: true }).then((ok: boolean) => {
        settledB = ok;
      });
    });
    assert.equal(settledA, false, "被替换的旧弹窗应按取消结算");
    assert.equal(rafQueue.size, 1, "旧弹窗的聚焦 rAF 必须在清理时被取消");

    // 推进 1 帧：焦点落到取消钮
    await act(async () => {
      runNextFrame();
    });
    const buttons = Array.from(host.querySelectorAll("button"));
    assert.equal(buttons.length, 2);
    const [cancelBtn, confirmBtn] = buttons;
    assert.equal(dom.window.document.activeElement, cancelBtn, "危险框首帧后默认聚焦取消");

    // 3. 用 Tab 切到确认钮（模拟真实浏览器 Tab 焦点转移）
    await act(async () => {
      confirmBtn.focus();
    });
    assert.equal(dom.window.document.activeElement, confirmBtn);

    // 4. 按住回车连发（repeat: true）：不得确认
    await act(async () => {
      dom.window.dispatchEvent(
        new dom.window.KeyboardEvent("keydown", { key: "Enter", repeat: true, bubbles: true }),
      );
    });
    assert.equal(settledB, null, "按住回车连发不得触发危险确认");

    // 5. 中文输入法组词刚结束同一帧内的选词 Enter：不得确认
    await act(async () => {
      dom.window.dispatchEvent(new dom.window.Event("compositionstart", { bubbles: true }));
      dom.window.dispatchEvent(new dom.window.Event("compositionend", { bubbles: true }));
      dom.window.dispatchEvent(
        new dom.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
      );
    });
    assert.equal(settledB, null, "中文输入法选词确认同帧的 Enter 不得触发危险确认");

    // 解锁 IME 后，焦点在确认钮上新按下一次 Enter：精确确认一次并恢复原焦点
    await act(async () => {
      runNextFrame();
    });
    await act(async () => {
      dom.window.dispatchEvent(
        new dom.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
      );
    });
    assert.equal(settledB, true, "Tab 到确认钮后新按一次 Enter 应确认");
    assert.equal(host.querySelector('[role="alertdialog"]'), null);
    assert.equal(dom.window.document.activeElement, bgBtn, "关闭后焦点回到原按钮");
  } finally {
    await act(async () => root.unmount());
    dom.window.close();
    for (const [key, descriptor] of restore) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
});
