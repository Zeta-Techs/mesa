import assert from "node:assert/strict";
import test from "node:test";
import { RAIL_SEARCH_RECENT, railSearch, type RailSearchChat, type RailSearchProject } from "../src/rail-search.ts";
import {
  deriveSessionExecutionState,
  describeSessionArchiveImpact,
  planCloseViewOutcome,
} from "../src/session-tree-queue.ts";

const chat = (key: string, title: string, folder: string, updatedAt: string | null): RailSearchChat<null> => ({
  key,
  title,
  fullTitle: `1024|功能|${title}`,
  folder,
  updatedAt,
  data: null,
});
const project = (key: string, name: string, path: string): RailSearchProject<null> => ({ key, name, path, data: null });

const CHATS = [
  chat("a", "启动动画优化", "ccode", "2026-10-23T05:00:00Z"),
  chat("b", "随手聊对话与文件夹切换", "随手聊", "2026-10-24T07:00:00Z"),
  chat("c", "出图模型不可用", "ccode", "2026-10-24T01:00:00Z"),
  chat("d", "整理数据", "Mesa 示例课题", "2026-10-20T01:00:00Z"),
];
const PROJECTS = [project("p1", "ccode", "/Users/x/Documents/Ccode"), project("p2", "Mesa 示例课题", "/Users/x/Documents/Mesa")];

test("不输入时只列最近对话，按更新时间从新到旧", () => {
  const hits = railSearch(CHATS, PROJECTS, "  ");
  assert.deepEqual(
    hits.map((h) => `${h.kind}:${h.item.key}`),
    ["chat:b", "chat:c", "chat:a", "chat:d"],
  );
});

test("不输入时最多列 RAIL_SEARCH_RECENT 段，重复的对话只列一次", () => {
  const many = Array.from({ length: RAIL_SEARCH_RECENT + 10 }, (_, i) =>
    chat(`k${i}`, `对话${i}`, "随手聊", `2026-10-${String((i % 28) + 1).padStart(2, "0")}T00:00:00Z`),
  );
  assert.equal(railSearch(many, [], "").length, RAIL_SEARCH_RECENT);
  assert.equal(railSearch([CHATS[0], CHATS[0]], [], "").length, 1);
});

test("输入后项目在前、对话在后，不分大小写", () => {
  const hits = railSearch(CHATS, PROJECTS, "CCODE");
  assert.deepEqual(
    hits.map((h) => `${h.kind}:${h.item.key}`),
    ["project:p1", "chat:c", "chat:a"],
  );
});

test("标题命中的对话排在只有文件夹名命中的前面", () => {
  const list = [chat("x", "示例数据清洗", "随手聊", "2026-10-01T00:00:00Z"), CHATS[3]];
  const hits = railSearch(list, [], "示例");
  assert.deepEqual(hits.map((h) => h.item.key), ["x", "d"]);
});

test("多个词每个都要命中，可以分别落在标题和文件夹名上", () => {
  assert.deepEqual(
    railSearch(CHATS, [], "动画 ccode").map((h) => h.item.key),
    ["a"],
  );
  assert.deepEqual(railSearch(CHATS, [], "动画 随手聊"), []);
});

test("完整标题里的类型也搜得到；项目按路径也能命中", () => {
  assert.equal(railSearch(CHATS, [], "功能").length, CHATS.length);
  assert.deepEqual(
    railSearch([], PROJECTS, "documents/mesa").map((h) => h.item.key),
    ["p2"],
  );
});


test("状态筛选与关键词同时生效；状态筛选不混入项目，未知状态不冒充在跑", () => {
  const list: RailSearchChat<null>[] = [
    { ...CHATS[0], state: "working" }, { ...CHATS[1], state: "confirm" },
    { ...CHATS[2], state: "unread" }, CHATS[3],
  ];
  assert.deepEqual(railSearch(list, PROJECTS, "", "working").map((h) => h.item.key), ["a"]);
  assert.deepEqual(railSearch(list, PROJECTS, "", "confirm").map((h) => h.item.key), ["b"]);
  assert.deepEqual(railSearch(list, PROJECTS, "ccode", "unread").map((h) => h.item.key), ["c"]);
  assert.deepEqual(railSearch(list, PROJECTS, "动画", "unread"), []);
  assert.equal(railSearch(list, PROJECTS, "", "all").length, 4);
});

test("R20 (V20A / V20B)：会话搜索覆盖置顶、已归档、待发、已停、等确认与运行中筛选，且关闭视图与停止执行、归档严格分离", () => {
  const rich: RailSearchChat<null>[] = [
    { ...CHATS[0], state: "working", queuedCount: 2 },
    { ...CHATS[1], state: "confirm", pinned: true },
    { ...CHATS[2], queuedCount: 1, queuePaused: true, stopped: true },
    { ...CHATS[3], archived: true },
  ];

  // 默认无关键词「全部」不混入已归档噪音；有关键词时跨项目搜出未归档在前、已归档在后
  assert.deepEqual(railSearch(rich, PROJECTS, "", "all").map((h) => h.item.key), ["b", "c", "a"]);
  assert.deepEqual(railSearch(rich, [], "整理数据", "all").map((h) => h.item.key), ["d"]);
  assert.deepEqual(railSearch(rich, PROJECTS, "", "archived").map((h) => h.item.key), ["d"]);
  assert.deepEqual(railSearch(rich, PROJECTS, "", "pinned").map((h) => h.item.key), ["b"]);
  assert.deepEqual(railSearch(rich, PROJECTS, "", "queued").map((h) => h.item.key), ["c", "a"]);
  assert.deepEqual(railSearch(rich, PROJECTS, "", "stopped").map((h) => h.item.key), ["c"]);

  // 状态派生：正在执行与待发并存不混淆；停止后标「已停 + 待发 N」；等确认独立标出
  const busyQueued = deriveSessionExecutionState({
    running: true,
    shell: false,
    attention: "working",
    queuedCount: 2,
    queuePaused: false,
  });
  assert.deepEqual(busyQueued.badges.map((b) => b.label), ["正在执行", "待发 2"]);

  const stoppedQueued = deriveSessionExecutionState({
    running: false,
    shell: true,
    attention: null,
    queuedCount: 1,
    queuePaused: true,
  });
  assert.deepEqual(stoppedQueued.badges.map((b) => b.label), ["已停", "待发 1"]);

  const waitingConfirm = deriveSessionExecutionState({
    running: true,
    shell: false,
    attention: "confirm",
    queuedCount: 0,
  });
  assert.deepEqual(waitingConfirm.badges.map((b) => b.label), ["等确认"]);

  // 关闭视图绝不停止后台执行或丢弃待发队列；归档在有运行/待确认/待发时明确列出影响
  assert.deepEqual(
    planCloseViewOutcome({ inSplitView: true, isRunning: true, hasPendingQueue: true, hasDraft: false }),
    { action: "detach_split_pane", stopsExecution: false, discardsQueue: false },
  );
  assert.deepEqual(
    planCloseViewOutcome({ inSplitView: false, isRunning: true, hasPendingQueue: false, hasDraft: false }),
    { action: "leave_active_view_keep_background", stopsExecution: false, discardsQueue: false },
  );
  assert.deepEqual(
    planCloseViewOutcome({ inSplitView: false, isRunning: false, hasPendingQueue: false, hasDraft: false }),
    { action: "close_idle_tab", stopsExecution: false, discardsQueue: false },
  );
  assert.equal(
    describeSessionArchiveImpact({ title: "空闲旧对话", running: false, awaitingConfirm: false, queuedCount: 0 }),
    null,
  );
  const impact = describeSessionArchiveImpact({
    title: "表2核查",
    running: true,
    awaitingConfirm: false,
    queuedCount: 2,
    hasDraft: true,
  });
  assert.match(impact ?? "", /AI 正在执行/);
  assert.match(impact ?? "", /2 条待发消息/);
  assert.match(impact ?? "", /未发送的草稿/);
});
