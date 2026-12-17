import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  formatGuestCommentForAi,
  formatGuestCommentStatusLabel,
  formatShareRemaining,
  type GuestCommentDto,
} from "../src/guest-share.ts";
import {
  OUTBOUND_BOUNDARIES,
  bringSelectedGuestCommentsToDraft,
} from "../src/outbound-boundaries.ts";
import { readComposerDraft, writeComposerDraft } from "../src/composer-drafts.ts";

function createMemoryStorage() {
  const map = new Map<string, string>();
  return {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => {
      map.set(k, v);
    },
    removeItem: (k: string) => {
      map.delete(k);
    },
  };
}

describe("guest-share helpers", () => {
  it("formats remaining share TTL clearly across minutes, hours, days, and expiration", () => {
    const now = Date.parse("2026-12-07T10:00:00Z");
    assert.equal(formatShareRemaining("2026-12-07T09:59:00Z", now), "已过期");
    assert.equal(formatShareRemaining("2026-12-07T10:25:00Z", now), "剩 25 分钟");
    assert.equal(formatShareRemaining("2026-12-07T18:00:00Z", now), "剩 8 小时");
    assert.equal(formatShareRemaining("2026-12-10T10:00:00Z", now), "剩 3 天");
  });

  it("formats guest comments into owner-reviewed AI prompts without auto-executing", () => {
    const msg = formatGuestCommentForAi("电催化综述", {
      author: "张老师",
      refTitle: "manuscript/sec2.md",
      body: "表 2 的对比维度建议补一列过电位。",
    });
    assert.match(msg, /电催化综述/);
    assert.match(msg, /张老师针对「manuscript\/sec2\.md」提出意见/);
    assert.match(msg, /表 2 的对比维度建议补一列过电位/);
  });

  it("R37 / V37A：明确区分四类对外边界，导师批注回到待处理且确认后仅将所选条目带回主对话草稿（不自动发送、不触发工具）", () => {
    assert.deepEqual(
      OUTBOUND_BOUNDARIES.map((b) => [b.kind, b.defaultIncludesResearchContent]),
      [
        ["offline_delivery", true],
        ["guest_readonly_review", true],
        ["personal_mobile", true],
        ["diagnostic_feedback", false],
      ],
    );
    assert.equal(formatGuestCommentStatusLabel("pending"), "待处理");
    assert.equal(formatGuestCommentStatusLabel("applied"), "已采纳");
    assert.equal(formatGuestCommentStatusLabel("replied"), "已答复");
    assert.equal(formatGuestCommentStatusLabel("deferred"), "暂缓");

    const storage = createMemoryStorage();
    const draftKey = "project-main:/lab/her-review";
    writeComposerDraft(
      draftKey,
      {
        text: "保留我原本写了一半的修改想法",
        paths: ["manuscript/sec2.md"],
        projectRoot: "/lab/her-review",
      },
      storage,
    );

    const comments: GuestCommentDto[] = [
      {
        id: "c-1",
        author: "张老师",
        refTitle: "manuscript/sec2.md",
        body: "请补充测试电解液 pH 条件。",
        createdAt: "2026-12-17T08:00:00Z",
        status: "pending",
        sourceVersion: "9f8e7d6c5b4a",
      },
      {
        id: "c-2",
        author: "李师兄",
        refTitle: "manuscript/sec2.md",
        body: "这条暂不采纳的激进外推建议。",
        createdAt: "2026-12-17T08:05:00Z",
        status: "pending",
        sourceVersion: "9f8e7d6c5b4a",
      },
    ];

    const res = bringSelectedGuestCommentsToDraft(
      {
        projectName: "HER综述",
        projectRoot: "/lab/her-review",
        draftKey,
        allComments: comments,
        selectedCommentIds: ["c-1"],
      },
      storage,
    );

    assert.equal(res.autoSend, false);
    assert.equal(res.toolsTriggered, 0);
    assert.deepEqual(res.includedIds, ["c-1"]);
    assert.deepEqual(res.excludedIds, ["c-2"]);

    const saved = readComposerDraft(draftKey, storage);
    assert.ok(saved);
    assert.match(saved.text, /保留我原本写了一半的修改想法/);
    assert.match(saved.text, /请补充测试电解液 pH 条件/);
    assert.match(saved.text, /9f8e7d6c5b4a/);
    assert.doesNotMatch(saved.text, /激进外推建议/, "未勾选的批注绝不进入草稿");
    assert.deepEqual(saved.paths, ["manuscript/sec2.md"]);
  });
});
