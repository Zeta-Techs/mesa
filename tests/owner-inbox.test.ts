import assert from "node:assert/strict";
import test from "node:test";
import {
  buildInboxRoundPrompt,
  classifyToFetchItems,
  formatIllRequestList,
  selectBatchableInboxItems,
  type OwnerInboxItemDto,
} from "../src/owner-inbox.ts";
import { partitionBorderlineRecords, parseIncludedRecords } from "../src/screening-review.ts";
import { renderTaskMd } from "../src/task-md.ts";
import { roundCauseLabel } from "../src/step-loop.ts";

function mkItem(overrides: Partial<OwnerInboxItemDto> & Pick<OwnerInboxItemDto, "id" | "kind" | "summary">): OwnerInboxItemDto {
  return {
    at: "2026-12-02T10:00:00Z",
    stepKey: "lit-notes",
    stepName: "文献精读与笔记",
    source: "mesa",
    status: "pending",
    ...overrides,
  };
}

test("selectBatchableInboxItems：同类待办合并成一轮，异类拆分；实验步绝不自动合轮", () => {
  const items: OwnerInboxItemDto[] = [
    mkItem({ id: "1", kind: "upstream_saved", summary: "上游检索保存了 included.md" }),
    mkItem({ id: "2", kind: "new_fulltext", summary: "新到全文 Smith2025.pdf" }),
    mkItem({ id: "3", kind: "instruction", source: "you", summary: "额外核对第 4 篇表 2" }),
    mkItem({ id: "4", kind: "verify_blocked", summary: "核验拦下 1 条引文缺失" }),
  ];

  // 非实验步：1、2、4 同属 sync_update 合并一轮；3（你交代）留下一轮防混改
  const batch = selectBatchableInboxItems(items, "notes");
  assert.ok(batch);
  assert.equal(batch.batchClass, "sync_update");
  assert.deepEqual(batch.items.map((i) => i.id), ["1", "2", "4"]);
  assert.equal(batch.deferredCount, 1);
  assert.equal(batch.experimentSingleOnly, false);

  // 实验步：无论同不同类，每次只取最早 1 件
  const expBatch = selectBatchableInboxItems(items, "experiment");
  assert.ok(expBatch);
  assert.deepEqual(expBatch.items.map((i) => i.id), ["1"]);
  assert.equal(expBatch.deferredCount, 3);
  assert.equal(expBatch.experimentSingleOnly, true);
});
