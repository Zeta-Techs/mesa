import assert from "node:assert/strict";
import test from "node:test";
import {
  bumpStepAutoRoundsToday,
  canAutoRunInProject,
  canAutoSelfCheckRetry,
  filterAutoEligibleInboxItems,
  orderKindForStepKind,
  readStepAutoRoundsToday,
  type DelegationConfigDto,
} from "../src/group-auto-relay.ts";
import type { OwnerInboxItemDto } from "../src/owner-inbox.ts";

const SESSION_START = Date.parse("2026-12-06T10:00:00.000Z");

const RECOMMENDED_DELEGATION: DelegationConfigDto = {
  configured: true,
  paused: false,
  autoAllowed: [
    "search_lit",
    "read_notes",
    "downstream_followup",
    "new_fulltext",
    "self_check",
    "ask_peer",
    "final_rerender",
  ],
};

function makeInboxItem(overrides: Partial<OwnerInboxItemDto>): OwnerInboxItemDto {
  return {
    id: "in-1",
    at: "2026-12-06T10:05:00.000Z",
    stepKey: "lit-notes",
    stepName: "文献精读与笔记",
    source: "mesa",
    kind: "upstream_saved",
    summary: "检索步新保存 3 篇文献",
    status: "pending",
    ...overrides,
  };
}

test("orderKindForStepKind maps low-risk & opt-in kinds and blocks experiment/design/other", () => {
  assert.equal(orderKindForStepKind("search"), "search_lit");
  assert.equal(orderKindForStepKind("notes"), "read_notes");
  assert.equal(orderKindForStepKind("polish"), "final_rerender");
  assert.equal(orderKindForStepKind("outline"), "revise_outline");
  assert.equal(orderKindForStepKind("draft"), "revise_draft");
  assert.equal(orderKindForStepKind("experiment"), null);
  assert.equal(orderKindForStepKind("design"), null);
  assert.equal(orderKindForStepKind("other"), null);
});

test("filterAutoEligibleInboxItems blocks pre-restart backlog, manual instructions, paused state, and experiment steps", () => {
  const items: OwnerInboxItemDto[] = [
    makeInboxItem({ id: "pre-restart", at: "2026-12-06T09:50:00.000Z", kind: "upstream_saved" }),
    makeInboxItem({ id: "manual", kind: "instruction", source: "you" }),
    makeInboxItem({ id: "eligible-up", kind: "upstream_saved" }),
    makeInboxItem({ id: "eligible-pdf", kind: "new_fulltext" }),
    makeInboxItem({ id: "eligible-rework", kind: "rework" }),
  ];

  const eligibleNotes = filterAutoEligibleInboxItems(
    items,
    "notes",
    RECOMMENDED_DELEGATION,
    SESSION_START,
  );
  assert.deepEqual(
    eligibleNotes.map((x) => x.id),
    ["eligible-up", "eligible-pdf", "eligible-rework"],
  );

  // 草稿改写默认未放开：rework 不自动，但 upstream_saved 走 downstream_followup
  const eligibleDraft = filterAutoEligibleInboxItems(
    items,
    "draft",
    RECOMMENDED_DELEGATION,
    SESSION_START,
  );
  assert.deepEqual(
    eligibleDraft.map((x) => x.id),
    ["eligible-up", "eligible-pdf"],
  );

  // 实验步绝不自动跟进或自动重跑
  const eligibleExp = filterAutoEligibleInboxItems(
    items,
    "experiment",
    RECOMMENDED_DELEGATION,
    SESSION_START,
  );
  assert.deepEqual(
    eligibleExp.map((x) => x.id),
    ["eligible-pdf"],
  );

  // 暂停自动后全部拦截
  assert.equal(
    filterAutoEligibleInboxItems(
      items,
      "notes",
      { ...RECOMMENDED_DELEGATION, paused: true },
      SESSION_START,
    ).length,
    0,
  );
});

test("canAutoRunInProject enforces per-project (1), global (2), and per-step daily (4) hard caps", () => {
  assert.equal(
    canAutoRunInProject({
      delegation: RECOMMENDED_DELEGATION,
      projectInFlight: 0,
      globalInFlight: 1,
      stepDailyCount: 3,
    }),
    true,
  );
  assert.equal(
    canAutoRunInProject({
      delegation: RECOMMENDED_DELEGATION,
      projectInFlight: 1,
      globalInFlight: 1,
      stepDailyCount: 0,
    }),
    false,
  );
  assert.equal(
    canAutoRunInProject({
      delegation: RECOMMENDED_DELEGATION,
      projectInFlight: 0,
      globalInFlight: 2,
      stepDailyCount: 0,
    }),
    false,
  );
  assert.equal(
    canAutoRunInProject({
      delegation: RECOMMENDED_DELEGATION,
      projectInFlight: 0,
      globalInFlight: 0,
      stepDailyCount: 4,
    }),
    false,
  );
});

test("canAutoSelfCheckRetry requires self_check allowed, session-fresh run, blocked checks, and dedupe", () => {
  const attempted = new Set<string>();
  const base = {
    delegation: RECOMMENDED_DELEGATION,
    member: { state: "review" as const, checksBlocked: 2, workspaceId: "ws-1" },
    projectInFlight: 0,
    globalInFlight: 0,
    stepDailyCount: 0,
    latestRunId: "run-9",
    latestRunAt: "2026-12-06T10:10:00.000Z",
    attemptedRoundIds: attempted,
    sessionStartedAtMs: SESSION_START,
  };
  assert.equal(canAutoSelfCheckRetry(base), true);
  assert.equal(
    canAutoSelfCheckRetry({ ...base, latestRunAt: "2026-12-06T09:00:00.000Z" }),
    false,
  );
  attempted.add("run-9");
  assert.equal(canAutoSelfCheckRetry(base), false);
});

test("daily auto round counter persists and increments cleanly", () => {
  const map = new Map<string, string>();
  const memStorage = {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => {
      map.set(k, v);
    },
  };
  const now = new Date("2026-12-06T12:00:00Z");
  assert.equal(readStepAutoRoundsToday("proj", "lit-notes", memStorage, now), 0);
  assert.equal(bumpStepAutoRoundsToday("proj", "lit-notes", memStorage, now), 1);
  assert.equal(bumpStepAutoRoundsToday("proj", "lit-notes", memStorage, now), 2);
  assert.equal(readStepAutoRoundsToday("proj", "lit-notes", memStorage, now), 2);
});
