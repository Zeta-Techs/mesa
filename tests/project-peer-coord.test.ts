import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import { parseDeskDecoratedUserText } from "../src/collab-desk.ts";
import {
  buildLatePeerArrivalNotice,
  selectUnannouncedPeers,
  summarizeOverlapsByPeer,
  type PeerWorkerSummaryDto,
} from "../src/project-peer-coord.ts";

const bundle = await build({
  stdin: {
    contents: `
      export { createElement, act } from 'react';
      export { createRoot } from 'react-dom/client';
      export { default as ProjectPeerCoordStrip } from './src/components/ProjectPeerCoordStrip';
    `,
    resolveDir: process.cwd(),
    loader: "tsx",
  },
  bundle: true,
  write: false,
  format: "cjs",
  platform: "node",
  jsx: "automatic",
  loader: { ".css": "empty", ".png": "dataurl", ".svg": "empty" },
  external: ["react", "react-dom", "react-dom/client", "react/jsx-runtime"],
});

const require = createRequire(import.meta.url);
const mod = { exports: {} as Record<string, any> };
new Function("require", "module", "exports", bundle.outputFiles[0]!.text)(
  require,
  mod,
  mod.exports,
);
const { createElement, act, createRoot, ProjectPeerCoordStrip } = mod.exports;

function samplePeer(
  overrides: Partial<PeerWorkerSummaryDto> = {},
): PeerWorkerSummaryDto {
  return {
    runId: "run-99887766",
    label: "对话：全屏聊天层宽度对齐agy占比",
    agentId: "agy",
    agentName: "Antigravity",
    place: "项目根",
    branch: "main",
    sharedDir: true,
    claimedPaths: [],
    modifiedCount: 2,
    ...overrides,
  };
}

test("selectUnannouncedPeers skips already-notified runIds and buildLatePeerArrivalNotice strips cleanly from user bubble", () => {
  const p1 = samplePeer();
  const p2 = samplePeer({
    runId: "run-55443322",
    label: "对话：整库优化审计",
    agentId: "claude-code",
    agentName: "Claude Code",
    place: ".claude/worktrees/agy-repo-opt",
    branch: "feat/repo-optimization",
    sharedDir: false,
  });

  const announced = new Set<string>(["run-99887766"]);
  const unannounced = selectUnannouncedPeers([p1, p2], announced);
  assert.equal(unannounced.length, 1);
  assert.equal(unannounced[0]?.runId, "run-55443322");

  const noticeUnix = buildLatePeerArrivalNotice([p1, p2], false);
  assert.ok(noticeUnix.includes("对话：全屏聊天层宽度对齐agy占比"));
  assert.ok(noticeUnix.includes("与你共用当前目录"));
  assert.ok(noticeUnix.includes("独立分支 feat/repo-optimization"));
  assert.ok(noticeUnix.includes('"$MESA_PEEK_TOOL" peek claim'));
  assert.ok(!noticeUnix.includes("Git Bash"));

  const noticeWin = buildLatePeerArrivalNotice([p1], true);
  assert.ok(noticeWin.includes("& $env:MESA_PEEK_TOOL peek agents"));
  assert.ok(noticeWin.includes("Git Bash"));

  const outgoing = `${noticeUnix}帮我继续检查这部分逻辑`;
  // 聊天气泡、待发队列与提问刻度轨统一走 parseDeskDecoratedUserText，确认不会把系统同伴提醒漏给用户看
  const deskParsed = parseDeskDecoratedUserText(outgoing);
  assert.equal(deskParsed.hadBriefing, true);
  assert.equal(deskParsed.body, "帮我继续检查这部分逻辑");
});

test("summarizeOverlapsByPeer groups duplicate file overlaps per peer cleanly", () => {
  const grouped = summarizeOverlapsByPeer([
    {
      path: "src-tauri/src/agent_dispatch.rs",
      peerRunId: "r1",
      peerLabel: "对话：全仓优化审计",
      peerAgentName: "Antigravity",
      source: "modified",
    },
    {
      path: "src-tauri/src/agent_dispatch.rs",
      peerRunId: "r1",
      peerLabel: "对话：全仓优化审计",
      peerAgentName: "Antigravity",
      source: "claimed",
    },
    {
      path: "CHANGELOG.md",
      peerRunId: "r1",
      peerLabel: "对话：全仓优化审计",
      peerAgentName: "Antigravity",
      source: "modified",
    },
  ]);
  assert.equal(grouped.length, 1);
  assert.deepEqual(grouped[0]?.files, [
    "src-tauri/src/agent_dispatch.rs",
    "CHANGELOG.md",
  ]);
});

test("ProjectPeerCoordStrip renders 0px when solo and surfaces overlap / held mail / delivered notice actions", async () => {
  const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>");
  const prevWin = (globalThis as any).window;
  const prevDoc = (globalThis as any).document;
  const prevAct = (globalThis as any).IS_REACT_ACT_ENVIRONMENT;
  (globalThis as any).window = dom.window;
  (globalThis as any).document = dom.window.document;
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

  try {
    const container = dom.window.document.getElementById("root")!;
    const root = createRoot(container);

    // 1. 单标签独自干活：0 像素渲染
    await act(async () => {
      root.render(
        createElement(ProjectPeerCoordStrip, {
          peers: [],
          overlappingFiles: [],
          heldMails: [],
          deliveredNotice: null,
          sharedHintDismissed: false,
        }),
      );
    });
    assert.equal(container.querySelector("[data-project-peer-strip]"), null);

    // 2. 文件撞车预警 + 被 RELAY_CAP 拦住的留话 + 新收信轻提示
    let sentCoordFor = "";
    let jumpedTab = "";
    let releasedId = "";
    let dismissed = false;

    await act(async () => {
      root.render(
        createElement(ProjectPeerCoordStrip, {
          peers: [samplePeer()],
          overlappingFiles: [
            {
              path: "src-tauri/src/agent_dispatch.rs",
              peerRunId: "run-99887766",
              peerLabel: "对话：全仓优化审计",
              peerAgentName: "Antigravity",
              source: "modified",
            },
          ],
          heldMails: [
            {
              id: "mail-1",
              at: "2026-12-09T10:00:00Z",
              fromRun: "run-99887766",
              fromLabel: "对话：全仓优化审计",
              fromAgent: "Antigravity",
              toRun: "run-me",
              toLabel: "对话：主线开发",
              text: "这两处中文路径顺手转交给你",
            },
          ],
          deliveredNotice: {
            tabId: "tab-me",
            senders: ["对话：全仓优化审计"],
            atMs: 1000,
          },
          sharedHintDismissed: false,
          findOpenTabForRun: () => "tab-peer-2",
          onSendCoordNote: (rid: string) => {
            sentCoordFor = rid;
          },
          onJumpToTab: (tid: string) => {
            jumpedTab = tid;
          },
          onReleaseHeldMail: (m: { id: string }) => {
            releasedId = m.id;
          },
          onDismissDelivered: () => {
            dismissed = true;
          },
        }),
      );
    });

    assert.ok(container.textContent?.includes("src-tauri/src/agent_dispatch.rs"));
    const sendBtn = container.querySelector("[data-peer-coord-send='run-99887766']") as dom.window.HTMLElement;
    const jumpBtn = container.querySelector("[data-peer-jump='tab-peer-2']") as dom.window.HTMLElement;
    const relBtn = container.querySelector("[data-peer-release-mail='mail-1']") as dom.window.HTMLElement;
    const closeBtn = container.querySelector("button[aria-label='关闭收信提示']") as dom.window.HTMLElement;

    await act(async () => {
      sendBtn.click();
      jumpBtn.click();
      relBtn.click();
      closeBtn.click();
    });

    assert.equal(sentCoordFor, "run-99887766");
    assert.equal(jumpedTab, "tab-peer-2");
    assert.equal(releasedId, "mail-1");
    assert.equal(dismissed, true);

    await act(async () => {
      root.unmount();
    });
  } finally {
    (globalThis as any).window = prevWin;
    (globalThis as any).document = prevDoc;
    (globalThis as any).IS_REACT_ACT_ENVIRONMENT = prevAct;
  }
});
