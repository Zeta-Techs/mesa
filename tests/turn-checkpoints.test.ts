import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import {
  checkpointActionMeta,
  checkpointForUserTurn,
  checkpointSessionKey,
  countCheckpointUserTurns,
  formatRestoreSummary,
  isUsablePreSendCheckpoint,
  mergeCheckpoints,
  PRE_SEND_SNAPSHOT_BUDGET_MS,
  rewindTurns,
  shouldCaptureCheckpointForPrompt,
  userTurnIndexMap,
  type CheckpointEntry,
} from "../src/turn-checkpoints.ts";
import type { ChatMessageDto } from "../src/types.ts";

function userMsg(text: string, queued = false): ChatMessageDto {
  return {
    role: "user",
    blocks: [{ kind: "text", text, toolName: null }],
    timestamp: null,
    usage: null,
    queued,
  };
}

function cmdMsg(cmd: string): ChatMessageDto {
  return {
    role: "user",
    blocks: [{ kind: "command", text: cmd, toolName: null }],
    timestamp: null,
    usage: null,
  };
}

function assistantMsg(text: string): ChatMessageDto {
  return {
    role: "assistant",
    blocks: [{ kind: "text", text, toolName: null }],
    timestamp: null,
    usage: null,
  };
}

function cp(patch: Partial<CheckpointEntry> & { id: string; turnIndex: number }): CheckpointEntry {
  return {
    sessionKey: "session:s1",
    label: "默认提示",
    cwd: "/repo",
    kind: "git",
    createdAtMs: 1000,
    fileCount: 3,
    ...patch,
  };
}

test("checkpointSessionKey 优先 sessionId，回落 tabId", () => {
  assert.equal(checkpointSessionKey({ sessionId: "s1", tabId: "t1" }), "session:s1");
  assert.equal(checkpointSessionKey({ sessionId: "", tabId: "t1" }), "tab:t1");
  assert.equal(checkpointSessionKey({ sessionId: null, tabId: null }), null);
});

test("countCheckpointUserTurns 与 userTurnIndexMap 跳过斜杠命令和排队消息", () => {
  const msgs: ChatMessageDto[] = [
    cmdMsg("/model"),
    userMsg("第一轮修改"),
    assistantMsg("已改好"),
    userMsg("第二轮补测试"),
    userMsg("排队中的第三句", true),
  ];
  assert.equal(countCheckpointUserTurns(msgs), 2);
  const map = userTurnIndexMap(msgs);
  assert.equal(map.get(0), undefined);
  assert.equal(map.get(1), 0);
  assert.equal(map.get(2), undefined);
  assert.equal(map.get(3), 1);
  assert.equal(map.get(4), undefined);
});

test("checkpointForUserTurn 完整历史按回合序号取最新，分页裁剪后仅按唯一标题匹配", () => {
  const list = [
    cp({ id: "cp-old", turnIndex: 0, label: "修改 demo.ts", createdAtMs: 100 }),
    cp({ id: "cp-new", turnIndex: 0, label: "修改 demo.ts", createdAtMs: 200 }),
    cp({ id: "cp-1", turnIndex: 1, label: "补单测", createdAtMs: 300 }),
  ];
  assert.equal(checkpointForUserTurn(list, 0, "修改 demo.ts", false)?.id, "cp-new");
  assert.equal(checkpointForUserTurn(list, 1, "补单测", false)?.id, "cp-1");
  // 分页裁剪时 turnIndex 不再可靠：唯一 label 命中才返回，重复 label 返回 null 避免错位
  assert.equal(checkpointForUserTurn(list, 0, "补单测", true)?.id, "cp-1");
  assert.equal(checkpointForUserTurn(list, 0, "修改 demo.ts", true), null);
});

test("mergeCheckpoints 去重并按时间升序，shouldCaptureCheckpointForPrompt 过滤斜杠命令", () => {
  const merged = mergeCheckpoints(
    [cp({ id: "a", turnIndex: 0, createdAtMs: 200 })],
    [
      cp({ id: "b", turnIndex: 1, createdAtMs: 100 }),
      cp({ id: "a", turnIndex: 0, createdAtMs: 200 }),
    ],
  );
  assert.deepEqual(
    merged.map((x) => x.id),
    ["b", "a"],
  );
  assert.equal(shouldCaptureCheckpointForPrompt("帮我修这个 bug"), true);
  assert.equal(shouldCaptureCheckpointForPrompt("/compact"), false);
  assert.equal(shouldCaptureCheckpointForPrompt("!git status"), false);
  assert.equal(shouldCaptureCheckpointForPrompt("   "), false);
});

test("checkpointActionMeta 与 formatRestoreSummary 输出中文文案", () => {
  assert.equal(checkpointActionMeta("restore").label, "恢复修改");
  assert.equal(checkpointActionMeta("create").label, "找回已删");
  assert.equal(checkpointActionMeta("delete").label, "删除新增");
  assert.equal(formatRestoreSummary({ restored: 2, deleted: 1 }), "已恢复 2 个文件，删除 1 个新增文件");
  assert.equal(formatRestoreSummary({ restored: 0, deleted: 0 }), "工作区文件已是该检查点状态");
});

test("终端里打字发出的：按时间对到那句提问，回合中途多留的不会被当成基线", () => {
  const t0 = Date.parse("2026-12-25T01:00:00.000Z");
  const typed = (id: string, turnIndex: number, at: number) =>
    cp({ id, turnIndex, label: "在终端里发出的一句", captureMode: "terminal_typed", createdAtMs: t0 + at });
  const at = (ms: number) => new Date(t0 + ms).toISOString();
  const list = [typed("first", 0, 400), typed("stray", 1, 30_000), typed("second", 1, 60_300)];
  assert.equal(checkpointForUserTurn(list, 0, "改一下摘要", false, at(0))?.id, "first");
  assert.equal(checkpointForUserTurn(list, 1, "再改结论", false, at(60_000))?.id, "second");
  // 分页裁剪过的历史也认得：不看序号
  assert.equal(checkpointForUserTurn(list, 0, "再改结论", true, at(60_000))?.id, "second");
  // 时间对不上（在别的终端里发的）就没有
  assert.equal(checkpointForUserTurn(list, 1, "别处发的", false, at(45_000)), null);
  // 记录不带时间的家：同一轮里最早那份
  assert.equal(checkpointForUserTurn(list, 1, "再改结论", false, null)?.id, "stray");
  // 从 Mesa 发出的那份优先
  const sent = cp({ id: "sent", turnIndex: 1, label: "再改结论", captureMode: "native_pre_send", createdAtMs: t0 + 59_000 });
  assert.equal(checkpointForUserTurn([...list, sent], 1, "再改结论", false, at(60_000))?.id, "sent");
});

test("终端里选要回退的提问：只列有快照的，最新在前", () => {
  const t0 = Date.parse("2026-12-25T01:00:00.000Z");
  const said = (text: string, ms: number): ChatMessageDto => ({ ...userMsg(text), timestamp: new Date(t0 + ms).toISOString() });
  const messages = [said("第一句", 0), assistantMsg("好"), said("没留上的", 60_000), assistantMsg("好"), said("第三句", 120_000)];
  const typed = (id: string, ms: number) => cp({ id, turnIndex: 0, label: "", captureMode: "terminal_typed", createdAtMs: t0 + ms });
  assert.deepEqual(
    rewindTurns(messages, [typed("a", 300), typed("c", 120_500)], false).map((t) => [t.text, t.checkpoint.id]),
    [["第三句", "c"], ["第一句", "a"]],
  );
});

test("R03：超时作废的快照标记（snapshotBeforeSend=false）不作为可回退基线，预算常量在 800ms–1s 内", () => {
  assert.ok(PRE_SEND_SNAPSHOT_BUDGET_MS >= 800 && PRE_SEND_SNAPSHOT_BUDGET_MS <= 1000);
  const timedOut = cp({
    id: "cp-late",
    turnIndex: 0,
    label: "改论文",
    snapshotBeforeSend: false,
    captureMode: "timeout_discarded",
    discardedLate: true,
  });
  assert.equal(isUsablePreSendCheckpoint(timedOut), false);
  assert.equal(checkpointForUserTurn([timedOut], 0, "改论文", false), null);
  const valid = cp({ id: "cp-ok", turnIndex: 0, label: "改论文", snapshotBeforeSend: true, captureMode: "native_pre_send" });
  assert.equal(isUsablePreSendCheckpoint(valid), true);
  assert.equal(checkpointForUserTurn([timedOut, valid], 0, "改论文", false)?.id, "cp-ok");
});

test("【R03 · V03A/V03B · M03】CheckpointRewindDialog 与 useCheckpointRewind：勾选子集绑定 expectedPreview 提交、展示备份回执，过期预览拦截时不关窗并可重新预览", async () => {
  assert.equal(
    formatRestoreSummary({
      restored: 1,
      deleted: 0,
      backupId: "rb-123",
      failedPaths: [{ path: "b.md", action: "restore", error: "拒绝访问" }],
    }),
    "已恢复 1 个文件，1 个文件未完成（备份回执 rb-123）",
  );

  const bundle = await build({
    stdin: {
      contents: `
        export { createElement, act } from "react";
        export { createRoot } from "react-dom/client";
        export { default as CheckpointRewindDialog, useCheckpointRewind } from "./src/components/CheckpointRewindDialog";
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

  const dom = new JSDOM('<div id="root"></div>', {
    url: "http://localhost/",
    pretendToBeVisual: true,
  });
  const restore: Array<[string, PropertyDescriptor | undefined]> = [];
  for (const [key, value] of Object.entries({
    window: dom.window,
    document: dom.window.document,
    navigator: dom.window.navigator,
    HTMLElement: dom.window.HTMLElement,
    IS_REACT_ACT_ENVIRONMENT: true,
  })) {
    restore.push([key, Object.getOwnPropertyDescriptor(globalThis, key)]);
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  }

  let previewVer = 1;
  const restoreCalls: any[] = [];
  Object.assign(dom.window, {
    __TAURI_INTERNALS__: {
      invoke: async (cmd: string, args: any) => {
        if (cmd === "checkpoint_preview") {
          return previewVer === 1
            ? {
                id: "cp-1",
                cwd: "/repo",
                kind: "git",
                unchangedCount: 4,
                previewToken: "pt1:v1",
                files: [
                  { path: "a.md", action: "restore", diskFingerprint: "file:6:aaa" },
                  { path: "b.md", action: "delete", diskFingerprint: "file:4:bbb" },
                ],
              }
            : {
                id: "cp-1",
                cwd: "/repo",
                kind: "git",
                unchangedCount: 4,
                previewToken: "pt1:v2",
                files: [
                  { path: "a.md", action: "restore", diskFingerprint: "file:6:aaa2" },
                  { path: "b.md", action: "delete", diskFingerprint: "file:4:bbb" },
                ],
              };
        }
        if (cmd === "checkpoint_restore") {
          restoreCalls.push(args);
          if (args?.options?.expectedPreview?.previewToken === "pt1:v1") {
            throw new Error("自打开预览后工作区文件已发生变化（a.md），未修改任何文件，请重新预览最新差异");
          }
          return {
            restored: 1,
            deleted: 0,
            backupId: "rb-demo-01",
            processedPaths: ["a.md"],
            failedPaths: [],
          };
        }
        throw new Error(`Unexpected IPC: ${cmd}`);
      },
    },
  });

  const compiled = { exports: {} as Record<string, any> };
  new Function("require", "module", "exports", bundle.outputFiles[0].text)(
    createRequire(import.meta.url),
    compiled,
    compiled.exports,
  );
  const { createElement: h, act, createRoot, CheckpointRewindDialog, useCheckpointRewind } =
    compiled.exports;

  const restoredTexts: string[] = [];
  let latestCtrl: any = null;
  function Harness() {
    const ctrl = useCheckpointRewind({
      generating: false,
      onRestoreTextToComposer: (txt: string) => restoredTexts.push(txt),
    });
    latestCtrl = ctrl;
    return h(
      "div",
      null,
      ctrl.notice ? h("div", { "data-rewind-notice": "1" }, ctrl.notice) : null,
      ctrl.modalState
        ? h(CheckpointRewindDialog, {
            checkpoint: ctrl.modalState.checkpoint,
            userText: ctrl.modalState.userText,
            loading: ctrl.modalState.loading,
            preview: ctrl.modalState.preview,
            selectedPaths: ctrl.modalState.selectedPaths,
            error: ctrl.modalState.error,
            partialFailures: ctrl.modalState.partialFailures,
            lastBackupId: ctrl.modalState.lastBackupId,
            restoring: ctrl.modalState.restoring,
            generating: false,
            restoreToComposer: ctrl.modalState.restoreToComposer,
            onToggleSelectPath: ctrl.toggleSelectPath,
            onToggleSelectAll: ctrl.toggleSelectAll,
            onRefreshPreview: ctrl.refreshPreview,
            onToggleRestoreToComposer: ctrl.setRestoreToComposer,
            onConfirm: () => void ctrl.confirmRewind(),
            onClose: ctrl.closeDialog,
          })
        : null,
    );
  }

  const host = dom.window.document.getElementById("root")!;
  const root = createRoot(host);
  try {
    await act(async () => {
      root.render(h(Harness));
    });
    await act(async () => {
      latestCtrl.openDialog(cp({ id: "cp-1", turnIndex: 0 }), "请重写第一节");
    });

    // 取消勾选 b.md，只选恢复 a.md
    const boxB = host.querySelector<HTMLInputElement>('input[aria-label="选择 b.md"]')!;
    assert.ok(boxB?.checked);
    await act(async () => boxB.click());

    // 第一次点击确认：后端检测到预览过期（pt1:v1）拒绝回退，弹窗不关闭且不误填输入框，展示「重新预览最新差异」
    const confirmBtn = Array.from(host.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("确认回退文件（1）"),
    )!;
    await act(async () => confirmBtn.click());
    assert.equal(restoreCalls.length, 1);
    assert.deepEqual(restoreCalls[0].options.selectedPaths, ["a.md"]);
    assert.equal(restoreCalls[0].options.expectedPreview.previewToken, "pt1:v1");
    assert.equal(restoredTexts.length, 0, "回退被拒时不得提前覆盖输入框草稿");
    assert.match(host.querySelector('[role="alert"]')?.textContent ?? "", /重新预览最新差异/);

    // 点击「重新预览最新差异」拿到 v2，再取消勾选 b.md 并确认回退
    previewVer = 2;
    await act(async () => {
      (host.querySelector('[data-checkpoint-refresh="1"]') as HTMLButtonElement).click();
    });
    await act(async () => {
      host.querySelector<HTMLInputElement>('input[aria-label="选择 b.md"]')!.click();
    });
    const confirmBtn2 = Array.from(host.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("确认回退文件（1）"),
    )!;
    await act(async () => confirmBtn2.click());

    assert.equal(restoreCalls.length, 2);
    assert.equal(restoreCalls[1].options.expectedPreview.previewToken, "pt1:v2");
    assert.deepEqual(restoreCalls[1].options.selectedPaths, ["a.md"]);
    assert.deepEqual(restoredTexts, ["请重写第一节"]);
    assert.match(host.querySelector('[data-rewind-notice="1"]')?.textContent ?? "", /rb-demo-01/);
  } finally {
    await act(async () => root.unmount());
    dom.window.close();
    for (const [key, descriptor] of restore) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
});
