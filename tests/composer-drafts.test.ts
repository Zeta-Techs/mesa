import assert from "node:assert/strict";
import test from "node:test";
import {
  COMPOSER_DRAFTS_CAP,
  clearComposerDraft,
  draftKeyFor,
  formatByteSize,
  migrateComposerDraft,
  readComposerDraft,
  writeComposerDraft,
  type StorageLike,
} from "../src/composer-drafts.ts";

function memStorage(): StorageLike {
  const m = new Map<string, string>();
  return {
    getItem: (k) => m.get(k) ?? null,
    setItem: (k, v) => {
      m.set(k, v);
    },
    removeItem: (k) => {
      m.delete(k);
    },
  };
}

test("draftKeyFor 优先使用 sessionId，其次 tabId", () => {
  assert.equal(draftKeyFor({ sessionId: "s-1", tabId: "t-1" }), "session:s-1");
  assert.equal(draftKeyFor({ sessionId: null, tabId: "t-1" }), "tab:t-1");
  assert.equal(draftKeyFor({ sessionId: "  ", tabId: "" }), null);
});

test("writeComposerDraft / readComposerDraft / clearComposerDraft / migrateComposerDraft 与 LRU 上限", () => {
  const st = memStorage();
  writeComposerDraft("tab:t1", { text: "草稿内容", paths: ["/tmp/a.png"], updatedAt: 100 }, st);
  const got = readComposerDraft("tab:t1", st);
  assert.deepEqual(got, { text: "草稿内容", paths: ["/tmp/a.png"], quote: null, updatedAt: 100 });

  // 迁移到 session 键
  migrateComposerDraft("tab:t1", "session:s1", st);
  assert.equal(readComposerDraft("tab:t1", st), null);
  assert.equal(readComposerDraft("session:s1", st)?.text, "草稿内容");

  // 写入空草稿自动清除
  writeComposerDraft("session:s1", { text: "   ", paths: [], quote: null }, st);
  assert.equal(readComposerDraft("session:s1", st), null);

  // 超出上限按 updatedAt LRU 裁剪
  for (let i = 0; i < COMPOSER_DRAFTS_CAP + 5; i++) {
    writeComposerDraft(`session:s${i}`, { text: `msg-${i}`, paths: [], updatedAt: i + 1 }, st);
  }
  assert.equal(readComposerDraft("session:s0", st), null, "最早的 5 条草稿应被 LRU 淘汰");
  assert.equal(readComposerDraft("session:s4", st), null);
  assert.equal(readComposerDraft("session:s5", st)?.text, "msg-5");
  assert.equal(readComposerDraft(`session:s${COMPOSER_DRAFTS_CAP + 4}`, st)?.text, `msg-${COMPOSER_DRAFTS_CAP + 4}`);

  clearComposerDraft("session:s5", st);
  assert.equal(readComposerDraft("session:s5", st), null);
});

test("formatByteSize 紧凑格式化字节大小", () => {
  assert.equal(formatByteSize(null), null);
  assert.equal(formatByteSize(-1), null);
  assert.equal(formatByteSize(512), "512 B");
  assert.equal(formatByteSize(1536), "1.5 KB");
  assert.equal(formatByteSize(240 * 1024), "240 KB");
  assert.equal(formatByteSize(2.5 * 1024 * 1024), "2.5 MB");
});
