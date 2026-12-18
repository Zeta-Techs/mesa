import assert from "node:assert/strict";
import test from "node:test";
import {
  adoptionReason,
  BLIND_REVIEW_PANELS,
  buildConsultAiSynthesisTranscript,
  buildConsultSynthesisMarkdown,
  buildStepConsultRoles,
  extractBlindReviewItems,
  formatBlindReviewFixNotes,
  formatBlindReviewLedgerMarkdown,
  liveConsultState,
  consultCaret,
  sidebarConsults,
  workbenchLiveConsults,
  contrastRows,
  discussCarrySummaryText,
  discussCarryText,
  estimateCost,
  evaluateConsultPartialCoverage,
  initialConsultRoot,
  isScratchConsult,
  reviewCarrySummaryLines,
  reviewCarryText,
  memberNames,
  memberOptions,
  mentionedNames,
  pickBlindReviewAssignments,
  pickDefaultMembers,
  pickExpertOption,
  round1Messages,
  round1Revealed,
  sameFamilies,
  shortModel,
  streamMessages,
  toProjectRel,
  usdText,
  type ConsultMessage,
  type ConsultRecord,
  type MemberOption,
} from "../src/consult.ts";
import type { ReviewerProfile } from "../src/cross-review.ts";
import {
  evaluateBlindReviewIntegrity,
  listRetryableReviewSeats,
  sanitizeNonStrictBlindText,
  summarizeReviewWritebackSelection,
} from "../src/independent-review.ts";

const prof = (id: string, agent: string, models: string[], lastUsedAt: string | null = null): ReviewerProfile => ({
  id,
  agent,
  name: id,
  models,
  lastUsedAt,
  accountType: "api",
});

test("候选：能看项目按 CLI 外壳定，与接的模型无关", () => {
  const opts = memberOptions(
    [
      prof("cc", "claude-code", ["claude-opus-5-5", "glm-5.3"]),
      prof("km", "kimi", ["kimi-k2.5"]),
      prof("gk", "grok", ["grok-4"]),
      prof("ag", "agy", ["gemini-2.5-pro"]),
      prof("gem", "gemini", ["gemini-3.8-flash"]),
      prof("gw:direct-1", "gemini", ["gemini-2.5-pro"]),
    ],
    [],
  );
  const glm = opts.find((o) => o.model === "glm-5.3")!;
  assert.equal(glm.canRead, true, "Claude Code 外壳接 GLM 也能看项目");
  assert.equal(glm.family, "zhipu");
  assert.equal(opts.find((o) => o.agentId === "kimi")!.canRead, true);
  assert.equal(opts.find((o) => o.agentId === "grok")!.canRead, true);
  assert.equal(opts.find((o) => o.agentId === "agy")!.canRead, true, "Antigravity CLI 通过 ACP 硬拒写权限支持物理只读");
  assert.equal(opts.find((o) => o.profileId === "gem")!.canRead, false);
  assert.equal(opts.find((o) => o.profileId === "gw:direct-1")!.canRead, true, "直连网关 gw: 自带物理只读引擎，可看项目");
});

const opt = (key: string, family: string | null, canRead: boolean, tier: 1 | 2 = 1, model = key): MemberOption => ({
  key,
  agentId: canRead ? "claude-code" : "gemini",
  profileId: key,
  profileName: key,
  model,
  family,
  tier,
  canRead,
});

test("默认挑法：先保证模型族不同，同族里优先能看项目的；不拿同族的凑数", () => {
  const options = [
    opt("sonnet", "anthropic", true),
    opt("gem", "gemini", false),
    opt("gem-cc", "gemini", true),
    opt("opus", "anthropic", true),
    opt("gpt", "openai", true),
    opt("odd", null, true),
  ];
  const picked = pickDefaultMembers(options, "opus").map((o) => o.key);
  assert.deepEqual(picked, ["opus", "gem-cc", "gpt"]);
  // 只有一族时只挑一位，不补同族
  assert.deepEqual(pickDefaultMembers([opt("a", "anthropic", true), opt("b", "anthropic", true)], null).map((o) => o.key), ["a"]);
  // 第一位找不到时照常按规则挑
  assert.equal(pickDefaultMembers(options, "gone")[0].key, "sonnet");
});

test("请专家进研讨默认用哪条：成员页给他绑过的优先，否则挑和已请的不同家、能看项目的；请满了给 null", () => {
  const options = [
    opt("sonnet", "anthropic", true),
    opt("gem", "gemini", false),
    opt("gpt", "openai", true),
    opt("gem-cc", "gemini", true),
  ];
  const picked = [options[0]];
  // 没绑：不同家里先挑能看项目的
  assert.equal(pickExpertOption(options, picked, null)?.key, "gpt");
  // 绑过且还没请到：就用它（哪怕只看材料）
  assert.equal(pickExpertOption(options, picked, { profile: "gem", model: "gem" })?.key, "gem");
  // 绑的那条已经请了：照默认挑
  assert.equal(pickExpertOption(options, [options[0], options[1]], { profile: "gem", model: "gem" })?.key, "gpt");
  // 不同家都请了：用还没请到的第一条（同家也行）
  assert.equal(pickExpertOption(options, [options[0], options[2], options[3]], null)?.key, "gem");
  assert.equal(pickExpertOption(options, options, null), null);
});

test("成员名按模型族，同族加短模型名", () => {
  assert.deepEqual(
    memberNames([
      { family: "anthropic", model: "claude-opus-5-5", profileName: "a" },
      { family: "anthropic", model: "claude-sonnet-5-5", profileName: "b" },
      { family: "kimi", model: "kimi-k2.6", profileName: "c" },
      { family: null, model: "x", profileName: "我的中转" },
    ]),
    ["Claude·Opus", "Claude·Sonnet", "Kimi", "我的中转"],
  );
  assert.deepEqual(
    memberNames([
      { family: "openai", model: "gpt-6.1", profileName: "a" },
      { family: "openai", model: "gpt-6.1", profileName: "b" },
    ]),
    ["GPT·gpt-6.1 1", "GPT·gpt-6.1 2"],
  );
  assert.equal(shortModel(""), "默认");
  assert.deepEqual([...sameFamilies([{ family: "openai" }, { family: "openai" }, { family: null }])], ["openai"]);
});

const m = (over: Partial<ConsultMessage>): ConsultMessage => ({
  id: "x",
  at: "",
  role: "member",
  member: "m1",
  phase: "r1",
  round: 0,
  text: "",
  conclusion: null,
  refs: [],
  unsure: null,
  pass: false,
  status: "ok",
  error: null,
  mentions: [],
  costUsd: null,
  durationMs: null,
  ...over,
});

const record = (messages: ConsultMessage[]): ConsultRecord => ({
  meta: {
    id: "c",
    title: "t",
    titleSource: "auto",
    createdAt: "",
    question: "q",
    materials: [],
    members: [
      { id: "m1", name: "Claude", family: "anthropic", agent: "claude-code", profileId: "a", model: "", canReadProject: true },
      { id: "m2", name: "GPT", family: "openai", agent: "codex", profileId: "b", model: "", canReadProject: true },
      { id: "m3", name: "Kimi", family: "kimi", agent: "kimi", profileId: "c", model: "", canReadProject: false },
    ],
    crossRounds: 1,
    relayLimit: 2,
  },
  messages,
});

test("对照条：原话照搬，改判才给新结论，交叉 PASS 记没补充，依据问题计数", () => {
  const rec = record([
    m({ id: "a", member: "m2", conclusion: "保留亚组", refs: [{ raw: "", path: "x", loc: "", state: "missing" }] }),
    m({ id: "b", member: "m1", conclusion: "平台站不住" }),
    m({ id: "c", member: "m3", status: "timeout" }),
    m({ id: "d", member: "m2", phase: "cross", round: 1, conclusion: "只放地区" }),
    m({ id: "e", member: "m1", phase: "cross", round: 1, pass: true }),
  ]);
  const rows = contrastRows(rec);
  assert.deepEqual(rows.map((r) => r.member.name), ["Claude", "GPT", "Kimi"]);
  assert.equal(rows[0].first, "平台站不住");
  assert.equal(rows[0].latest, null);
  assert.equal(rows[0].crossPassed, true);
  assert.equal(rows[1].latest, "只放地区");
  assert.equal(rows[1].missing, 1);
  assert.equal(rows[2].status, "timeout");
  assert.deepEqual(round1Messages(rec).map((x) => x.id), ["b", "a", "c"]);
  assert.deepEqual(streamMessages(rec).map((x) => x.id), ["d"]);
});

test("第一轮有人还在答就不亮", () => {
  assert.equal(round1Revealed([{ phase: "r1" }, { phase: "cross" }]), false);
  assert.equal(round1Revealed([{ phase: "cross" }]), true);
});

test("@ 提示：最长名优先，@所有人 = 全部", () => {
  const ms = [{ name: "Claude" }, { name: "Claude·Opus" }, { name: "GPT" }];
  assert.deepEqual(mentionedNames("@Claude·Opus 和 @gpt", ms), ["Claude·Opus", "GPT"]);
  assert.deepEqual(mentionedNames("@大家 看看", ms), ["Claude", "Claude·Opus", "GPT"]);
  assert.deepEqual(mentionedNames("没有点名", ms), []);
});

test("材料路径转项目内相对路径", () => {
  assert.equal(toProjectRel("/Users/a/proj/notes/x.md", "/Users/a/proj"), "notes/x.md");
  assert.equal(toProjectRel("./notes/x.md", "/Users/a/proj"), "notes/x.md");
  assert.equal(toProjectRel("C:\\p\\notes\\x.md", "C:\\p"), "notes/x.md");
  assert.equal(toProjectRel("/Users/b/other.md", "/Users/a/proj"), null);
  assert.equal(toProjectRel("../x.md", "/Users/a/proj"), null);
});

test("花费预估：同连接同模型按它的均值，没记录的按全体均值，一条记录都没有只给次数", () => {
  const stats = [
    { profileId: "a", model: "m", calls: 2, avgUsd: 0.1 },
    { profileId: "b", model: "n", calls: 2, avgUsd: 0.3 },
  ];
  const r = estimateCost([{ profileId: "a", model: "m" }, { profileId: "c", model: "x" }], 1, stats);
  assert.equal(r.calls, 4);
  assert.equal(r.guessed, 1);
  assert.ok(Math.abs((r.usd ?? 0) - (0.1 + 0.2) * 2) < 1e-9);
  assert.deepEqual(estimateCost([{ profileId: "a", model: "m" }], 0, []), { calls: 1, usd: null, guessed: 0 });
});

test("提升到研究档案的依据：哪场研讨、谁的结论、经过哪几家", () => {
  const rec = record([
    m({ id: "a", member: "m1", conclusion: "平台站不住" }),
    m({ id: "b", member: "m2", status: "error" }),
    m({ id: "c", member: "m3", phase: "cross", round: 1, conclusion: "回到地区" }),
  ]);
  const reason = adoptionReason(rec, rec.messages[2], (a) => (a === "claude-code" ? "Claude Code" : a), "菌群 meta");
  assert.match(reason, /研讨「t」/);
  assert.match(reason, /采用 Kimi（默认模型 · kimi）的结论/);
  assert.match(reason, /参与：Claude（默认模型 · Claude Code）、Kimi（默认模型 · kimi）/);
  assert.doesNotMatch(reason, /GPT/);
  assert.match(reason, /\.ccode\/consults\/c\.jsonl/);
});

test("工作台露出的研讨：有人在答或等你发话，24 小时没动静的不列", () => {
  const now = Date.parse("2026-11-11T12:00:00Z");
  const items = [
    { id: "a", busy: true, awaiting: false, updatedAt: "2026-11-11T11:59:00Z" },
    { id: "b", busy: false, awaiting: true, updatedAt: "2026-11-11T08:00:00Z" },
    { id: "c", busy: false, awaiting: false, updatedAt: "2026-11-11T11:00:00Z" },
    { id: "d", busy: false, awaiting: true, updatedAt: "2026-11-10T10:00:00Z" },
  ];
  assert.deepEqual(workbenchLiveConsults(items, now).map((x) => x.id), ["a", "b"]);
  assert.equal(liveConsultState({ busy: true, answering: 3, awaiting: false }), "3 家在答");
  assert.equal(liveConsultState({ busy: true, answering: 0, awaiting: false }), "在答");
  assert.equal(liveConsultState({ busy: false, answering: 0, awaiting: true }), "等你发话");
});

test("研讨花费：不到一分钱不显示成 $0.00", () => {
  assert.equal(usdText(0.00205771), "不到 $0.01");
  assert.equal(usdText(0.0703), "$0.07");
  assert.equal(usdText(1.234), "$1.23");
  assert.equal(usdText(0), "$0.00");
});

test("侧栏挂哪几场研讨：进行中的全列，其余 3 天内的补到 3 场，正打开的补在最后", () => {
  const now = Date.parse("2026-11-11T12:00:00Z");
  const ago = (h: number) => new Date(now - h * 3600_000).toISOString();
  const items = [
    { id: "old", busy: false, awaiting: false, updatedAt: ago(24 * 10) },
    { id: "r1", busy: false, awaiting: false, updatedAt: ago(1) },
    { id: "r2", busy: false, awaiting: false, updatedAt: ago(2) },
    { id: "r3", busy: false, awaiting: false, updatedAt: ago(3) },
    { id: "r4", busy: false, awaiting: false, updatedAt: ago(4) },
    { id: "live", busy: true, awaiting: false, updatedAt: ago(5) },
    { id: "wait", busy: false, awaiting: true, updatedAt: ago(6) },
  ];
  assert.deepEqual(sidebarConsults(items, now).map((c) => c.id), ["r1", "r2", "r3", "live", "wait"]);
  assert.deepEqual(sidebarConsults(items, now, "old").map((c) => c.id), ["r1", "r2", "r3", "live", "wait", "old"]);
  assert.deepEqual(sidebarConsults(items, now, "r1").map((c) => c.id), ["r1", "r2", "r3", "live", "wait"]);
  assert.equal(consultCaret(items[5], now), "working");
  assert.equal(consultCaret(items[6], now), "idle");
  assert.equal(consultCaret(items[1], now), null);
  // 停下等你发话但 24 小时没动静：不再挂光标
  assert.equal(consultCaret({ busy: false, awaiting: true, updatedAt: ago(30) }, now), null);
});



test("加进退回意见：一行写完、依据只带核对得上的、请 AI 自己判断", () => {
  const rec = record([]);
  const line = reviewCarryText(
    rec,
    m({
      member: "m2",
      conclusion: "第二节证据太薄，\n先补两篇再写。",
      refs: [
        { raw: "notes/a.md §2", path: "notes/a.md", loc: "§2", state: "ok" },
        { raw: "notes/gone.md", path: "notes/gone.md", loc: "", state: "missing" },
      ],
    }),
  );
  assert.equal(line, "研讨「t」里 GPT 的结论：第二节证据太薄， 先补两篇再写（依据：notes/a.md §2）。请据此修改；不认同的在回复里说明理由");
  assert.ok(!line.includes("\n"));
  assert.equal(reviewCarryText(rec, m({ member: "m1", conclusion: "x" })).includes("依据"), false);
});


test("带回商量：写明哪场研讨、谁的结论，自带「我认同、请改任务书」，依据只带核对得上的", () => {
  const rec = record([]);
  const text = discussCarryText(
    rec,
    m({
      member: "m2",
      conclusion: "第二节证据太薄，先补两篇再写",
      refs: [
        { raw: "notes/a.md §2", path: "notes/a.md", loc: "§2", state: "ok" },
        { raw: "notes/gone.md", path: "notes/gone.md", loc: "", state: "missing" },
        { raw: "outline.md 12-40", path: "outline.md", loc: "12-40", state: "unseen" },
      ],
    }),
  );
  const lines = text.split("\n");
  assert.equal(lines[0], "研讨「t」里 GPT 的结论（我认同，请据此改进任务书，改了哪里告诉我）：第二节证据太薄，先补两篇再写");
  assert.equal(lines[1], "依据：notes/a.md §2；outline.md 12-40");
  assert.equal(discussCarryText(rec, m({ member: "m1", conclusion: "x" })).split("\n").length, 1, "没依据不写空行");
});

test("contrastRows 挂出最新结论消息 latestMsg，批量带回商量 / 退回意见与单条口径对齐", () => {
  const r1a = m({ id: "a", member: "m1", phase: "r1", conclusion: "首轮意见 A" });
  const r1b = m({ id: "b", member: "m2", phase: "r1", conclusion: "首轮意见 B" });
  const c2b = m({
    id: "c",
    member: "m2",
    phase: "cross",
    round: 1,
    conclusion: "交叉更新 B2",
    refs: [
      { raw: "drafts/lit-search.md:14", path: "drafts/lit-search.md", loc: "14", state: "ok" },
      { raw: "missing.md", path: "missing.md", loc: "", state: "missing" },
    ],
  });
  const rec = record([r1a, r1b, c2b]);
  const rows = contrastRows(rec);
  assert.equal(rows[0].latestMsg?.id, "a");
  assert.equal(rows[1].latestMsg?.id, "c");
  assert.equal(rows[2].latestMsg, null);

  assert.equal(discussCarrySummaryText(rec, [r1a]), discussCarryText(rec, r1a), "单条直接复用单条格式");
  const multi = discussCarrySummaryText(rec, [r1a, c2b]);
  assert.match(multi, /研讨「t」里各家的最新结论/);
  assert.match(multi, /- Claude：首轮意见 A/);
  assert.match(multi, /- GPT：交叉更新 B2（依据：drafts\/lit-search\.md:14）/);
  assert.doesNotMatch(multi, /missing\.md/);

  const lines = reviewCarrySummaryLines(rec, [r1a, c2b]);
  assert.equal(lines.length, 2);
  assert.match(lines[0], /Claude/);
  assert.match(lines[1], /交叉更新 B2/);
});

test("发起弹层预选：已添加项目照入口，随手聊与没给的放随手聊，工作副本照入口（2026-11-24）", () => {
  const projects = [{ path: "/u/p/a" }, { path: "/u/p/b" }];
  const scratch = "/u/ccode/scratch";
  assert.equal(initialConsultRoot("/u/p/b", null, projects, scratch), "/u/p/b");
  assert.equal(initialConsultRoot("/u/p/b/", null, projects, scratch), "/u/p/b/", "路径尾斜杠也认得是项目");
  assert.equal(initialConsultRoot(null, null, projects, scratch), scratch, "没给项目不再悄悄选第一个");
  assert.equal(initialConsultRoot(scratch, null, projects, scratch), scratch);
  assert.equal(initialConsultRoot("/u/ccode/scratch/sub", null, projects, scratch), scratch, "随手聊子目录归随手聊");
  assert.equal(initialConsultRoot("/elsewhere", null, projects, scratch), scratch, "没添加的目录也放随手聊");
  assert.equal(initialConsultRoot("/u/wt/step3", "/u/wt/step3", projects, scratch), "/u/wt/step3", "工作副本发起照入口");
  assert.equal(initialConsultRoot(null, null, projects, null), "/u/p/a", "随手聊目录拿不到才退回第一个项目");
  assert.equal(initialConsultRoot(null, null, [], null), "");
  assert.equal(initialConsultRoot("C:\\Users\\Me\\P\\A", null, [{ path: "c:/users/me/p/a" }], "C:/Users/Me/ccode/scratch", true), "C:\\Users\\Me\\P\\A");
});

test("随手研讨按随手聊目录认", () => {
  assert.equal(isScratchConsult("/u/ccode/scratch"), true);
  assert.equal(isScratchConsult("/u/ccode/scratch/"), true);
  assert.equal(isScratchConsult("C:\\Users\\Me\\ccode\\scratch", true), true);
  assert.equal(isScratchConsult("/u/p/a"), false);
  assert.equal(isScratchConsult("/u/ccode/scratchpad"), false);
});


test("buildConsultSynthesisMarkdown 与 buildConsultAiSynthesisTranscript：整洁汇总结论、不确定点与溯源记录", () => {
  const m1 = m({
    id: "x1",
    member: "m1",
    conclusion: "优先覆盖近五年高影响因子文献",
    unsure: "是否纳入预印本",
    refs: [{ raw: "papers/screening.md", path: "papers/screening.md", loc: "", state: "ok" }],
  });
  const m2 = m({
    id: "x2",
    member: "m2",
    conclusion: "需同步保留材料晶型字段方便精读分类",
  });
  const rec = record([m1, m2]);
  const md = buildConsultSynthesisMarkdown(rec, [m1, m2]);
  assert.match(md, /优先覆盖近五年高影响因子文献/);
  assert.match(md, /依据：papers\/screening\.md/);
  assert.match(md, /待留意的不确定点：Claude：是否纳入预印本/);
  assert.match(md, /\.ccode\/consults\/c\.jsonl/);

  const tr = buildConsultAiSynthesisTranscript(rec, [m1, m2]);
  assert.match(tr, /### Claude/);
  assert.match(tr, /### GPT/);
});

test("一键三专家盲审组选人与 P0/P1/P2 盲审修改台账抽取、排序、处置与导出", () => {
  const nsfc = BLIND_REVIEW_PANELS.find((p) => p.id === "nsfc-blind-3")!;
  const opts = [
    { key: "p1:m1", profileId: "p1", profileName: "Claude", agentId: "claude-code", model: "claude-sonnet", family: "anthropic", canRead: true },
    { key: "p1:m2", profileId: "p1", profileName: "Claude", agentId: "claude-code", model: "claude-opus", family: "anthropic", canRead: true },
    { key: "p2:m1", profileId: "p2", profileName: "Codex", agentId: "codex", model: "gpt-5", family: "openai", canRead: true },
    { key: "p3:m1", profileId: "p3", profileName: "Kimi", agentId: "kimi", model: "kimi-k2", family: "moonshot", canRead: true },
  ];
  const { picked, personas } = pickBlindReviewAssignments(nsfc, opts);
  assert.equal(picked.length, 3);
  assert.equal(new Set(picked.map((p) => p.family)).size, 3, "优先选三位不同模型族");
  assert.deepEqual(
    picked.map((p) => personas[p.key]),
    nsfc.roles.map((r) => r.id),
  );

  const msg1 = m({
    id: "b1",
    member: "m1",
    text: [
      "- [P1] [proposal.md:12] 摘要未体现需求牵引句，建议压缩前句并补入",
      "- [P0] [figures/fig2.png] 镁电池机理图残留 Li+ 符号，必须立即清除",
      "- [P2] [proposal.md:88] 长定语重复出现三次，建议改写视角",
    ].join("\n"),
    conclusion: "存在一处 P0 跨体系符号硬伤",
  });
  const msg2 = m({
    id: "b2",
    member: "m2",
    text: "整体设计合理，建议补充对照参比的边界条件。",
    conclusion: "需在方案中补充完全预硫代参比对照组",
    refs: [{ raw: "proposal.md:54", path: "proposal.md", loc: "54", state: "ok" }],
  });
  const rec = record([msg1, msg2]);
  const items = extractBlindReviewItems(rec, [msg1, msg2]);
  assert.equal(items.length, 4);
  assert.deepEqual(
    items.map((it) => `${it.id}:${it.level}`),
    ["P0-1:P0", "P1-1:P1", "P1-2:P1", "P2-1:P2"],
  );
  assert.equal(items[0].location, "figures/fig2.png");
  assert.equal(items[2].location, "proposal.md:54", "无显式标签专家温和回落其结论为 P1 并带出首条依据");

  items[1].decision = "ask_user";
  items[3].decision = "keep";
  const md = formatBlindReviewLedgerMarkdown(rec, items);
  assert.match(md, /P0 1 条 · P1 2 条 · P2 1 条/);
  assert.match(md, /\| P0-1 \| P0 \|.*\| 必改 \|/);
  assert.match(md, /\| P1-1 \| P1 \|.*\| 待我拍板 \|/);
  assert.match(md, /\| P2-1 \| P2 \|.*\| 保留原写法 \|/);

  const fixes = formatBlindReviewFixNotes(rec, items);
  assert.equal(fixes.length, 2, "只导出标为必改的条目进退回意见");
  assert.match(fixes[0], /\[盲审 P0-1/);
});

test("R25 / V25A & V25B：单条勾选写回范围核对、仅一位成功标部分意见、共享历史/同模型族/无法隔离诚实降级与单席重试门禁", () => {
  // 1. V25A：两位评审产出 3 条结构化建议，用户仅勾选 1 条时显式列出排除 2 条
  const scope = summarizeReviewWritebackSelection(
    {
      outcome: {
        isLimitedOpinion: false,
        canClaimConsensus: true,
        statusLabel: "独立会审完成",
        absentReviewers: [],
        consensus: [],
        divergences: [],
        evidences: [],
        summaryText: "",
        generatedAt: "2026-12-17T00:00:00Z",
        suggestions: [
          {
            id: "sug-1",
            title: "收紧年限",
            detail: "",
            sourceReviewers: ["评审 A"],
            evidenceRefs: [],
            edit: { section: "检索范围", op: "replace", before: "a", after: "b", reason: "r1" },
          },
          {
            id: "sug-2",
            title: "电流密度门槛",
            detail: "",
            sourceReviewers: ["评审 B"],
            evidenceRefs: [],
            edit: { section: "筛选标准", op: "replace", before: "c", after: "d", reason: "r2" },
          },
          {
            id: "sug-3",
            title: "排除纯计算",
            detail: "",
            sourceReviewers: ["评审 B"],
            evidenceRefs: [],
            edit: { section: "筛选标准", op: "add", after: "e", reason: "r3" },
          },
        ],
      },
    },
    ["sug-2"],
  );
  assert.equal(scope.selectedCount, 1);
  assert.equal(scope.excludedCount, 2);
  assert.match(scope.summaryLabel, /仅写回已选 1 \/ 3 条建议.*其余 2 条未勾选建议不会写入任务书/);

  // 2. V25B：严格盲审 vs 共享历史 / 无法隔离 / 同模型族降级，不得冒称严格盲审
  const strictMembers = [
    {
      role: "host",
      tabId: "t-host",
      runId: "r-host",
      agentId: "agy",
      model: "gemini-3.1-pro",
      permission: "ask",
      readonlyLocked: false,
    },
    {
      role: "reviewer",
      tabId: "t-a",
      runId: "r-a",
      agentId: "claude-code",
      model: "claude-opus-4-6",
      permission: "discuss",
      readonlyLocked: true,
    },
    {
      role: "reviewer",
      tabId: "t-b",
      runId: "r-b",
      agentId: "codex",
      model: "gpt-5.4",
      permission: "discuss",
      readonlyLocked: true,
    },
  ];
  const strict = evaluateBlindReviewIntegrity(strictMembers);
  assert.equal(strict.canClaimStrictBlind, true);
  assert.equal(strict.integrityLevel, "strict_blind");

  const sharedHistory = evaluateBlindReviewIntegrity(strictMembers, { sharedHistory: true });
  assert.equal(sharedHistory.canClaimStrictBlind, false);
  assert.equal(sharedHistory.integrityLevel, "ordinary_review_shared_context");
  assert.ok(sharedHistory.downgradeReasons.some((r) => r.includes("共享同一会话")));

  const cannotIsolate = evaluateBlindReviewIntegrity(strictMembers, {
    cannotIsolateContext: true,
    sharedWritableDir: true,
  });
  assert.equal(cannotIsolate.canClaimStrictBlind, false);
  assert.equal(cannotIsolate.downgradeReasons.length, 2);
  assert.equal(
    sanitizeNonStrictBlindText("本轮采用严格盲审流程", cannotIsolate.canClaimStrictBlind),
    "本轮采用受限独立会审流程",
  );

  // 3. V25B：仅一位成功时标部分意见，且单席重试只列出失败/缺席席位（成功席位绝不重复请求）
  const retryable = listRetryableReviewSeats([
    { slotId: "reviewer_a", alias: "评审 A", status: "submitted", attempt: 1 },
    { slotId: "reviewer_b", alias: "评审 B", status: "absent", attempt: 1 },
  ]);
  assert.deepEqual(retryable, [{ slotId: "reviewer_b", alias: "评审 B", nextAttempt: 2 }]);

  const partialConsult = record([
    m({ id: "r1-m1", member: "m1", phase: "r1", status: "ok", conclusion: "仅第一席成功" }),
    m({ id: "r1-m2", member: "m2", phase: "r1", status: "timeout" }),
    m({ id: "r1-m3", member: "m3", phase: "r1", status: "error" }),
  ]);
  const cov = evaluateConsultPartialCoverage(partialConsult, []);
  assert.equal(cov.isPartialOpinion, true);
  assert.equal(cov.partialBadge, "部分意见（仅 1/3 家返回）");
  assert.deepEqual(cov.retryableMessageIds, ["r1-m2", "r1-m3"]);
});
