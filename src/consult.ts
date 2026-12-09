/**
 * 研讨（2026-11-11，docs/design-group-consult.md）纯逻辑：成员候选、默认挑法、按模型族起名、对照条、第一轮何时亮。
 * 后端是 src-tauri/src/consult.rs（调度、记录、解析尾段与依据核对都在那边，这里只排给人看）。
 * 两条口径（2026-11-11 用户追问后定）：成员的差别看**模型族**，不看 CLI；能不能看项目看 **CLI 外壳**，不看模型。
 */
import { reviewerOptions, type ReviewerProfile } from "./cross-review.ts";
import type { VendorId } from "./vendor-icon.ts";
import { isScratchCwd } from "./quick-chat.ts";
import { samePath } from "./path-utils.ts";

/** 能看项目的 CLI 外壳（与后端 consult.rs INSPECT_AGENTS 镜像）：进程级只读已实证的五家 */
export const INSPECT_AGENTS: readonly string[] = ["claude-code", "codex", "kimi", "grok", "agy"];
export const MIN_MEMBERS = 2;
export const MAX_MEMBERS = 4;
export const MAX_MATERIALS = 8;
export const DEFAULT_CROSS_ROUNDS = 1;
/** 一次研讨最多附几张图（与后端 consult.rs MAX_IMAGES 镜像） */
export const MAX_IMAGES = 4;

/**
 * 步骤卡「请几家研讨」的问题（2026-11-11）：任务书是项目里的文件（工作副本里的 TASK.md、有正文的草稿）时照名字问；
 * 没开工也没草稿时，带进去的是现拼的预览（存进研讨附件、不当草稿），问题就说「现在拟的任务书（预览）」，别让人以为有份 TASK.md。
 * 这一步还有没答的决策项时把它们点名列出、问各自怎么定——几家答同一组问题，对照才有意义，结论带回商量也正好对上某一项；
 * 全答完了退回泛问
 */
export function stepConsultQuestion(
  stepNo: number,
  stepName: string,
  taskMd: "file" | "preview" | "round" | null,
  pending: readonly string[] = [],
): string {
  const head = `第 ${stepNo} 步「${stepName}」`;
  // 开工后（2026-11-12）：AI 已经在这一轮里做了东西，问的是做出来的哪里站不住、退回时改什么；开工前的决策项不再点名
  if (taskMd === "round") {
    return `${head}：照 TASK.md，这一轮已经做出来的东西里，哪些方向或判断站不住、说过头了？退回修改时最该让 AI 改哪几处？`;
  }
  const basis =
    taskMd === "preview"
      ? "照这一步现在拟的任务书（预览，还没开工，见材料）"
      : taskMd === "file"
        ? "照现在的 TASK.md"
        : "照现在的安排";
  const open = pending.map((q) => q.trim()).filter(Boolean);
  if (open.length > 0) {
    const list = open.map((q, i) => `${CIRCLED[i] ?? `${i + 1}.`} ${q}`).join(" ");
    return `${head}还没定的几件：${list}。${basis}，这几件各自怎么定、依据是什么？最该先定哪一件？`;
  }
  // 「TASK.md」后接汉字留一个空格（中英文之间）
  return `${head}：${basis}${taskMd === "file" ? " " : ""}做下去，哪些方向或判断站不住、还没想清楚？最该先定的是哪一件？`;
}

const CIRCLED = ["①", "②", "③", "④", "⑤", "⑥", "⑦", "⑧", "⑨", "⑩"];

/**
 * 研讨结论「带回商量」放进商量输入框的一段（2026-11-11）：哪场研讨、谁的结论、依据，自带一句「我认同，请据此改任务书」——
 * 连点几条时每段各自成立；人在输入框里可以改成「部分同意，改成……」再发。依据只带核对得上的（missing 的不带）
 */
/**
 * 开工后研讨结论「加进退回意见」（2026-11-12）的一行：开工后商量改的是项目根草稿，干活的那一轮 AI 读不到，
 * 所以结论进评审页意见栏，随「退回修改」交给那一轮。一行写完（意见栏按行去重），请 AI 自己判断、不同意要说理由
 */
export function reviewCarryText(record: ConsultRecord, msg: ConsultMessage): string {
  const who = memberOf(record, msg.member)?.name ?? "其中一位";
  const refs = msg.refs.filter((r) => r.state !== "missing").map((r) => r.raw.trim()).filter(Boolean);
  const basis = refs.length > 0 ? `（依据：${refs.join("；")}）` : "";
  return `研讨「${record.meta.title}」里 ${who} 的结论：${(msg.conclusion ?? "").trim().replace(/\s*\n\s*/g, " ").replace(/[。.；;，,\s]+$/, "")}${basis}。请据此修改；不认同的在回复里说明理由`;
}

export function discussCarryText(record: ConsultRecord, msg: ConsultMessage): string {
  const who = memberOf(record, msg.member)?.name ?? "其中一位";
  const refs = msg.refs.filter((r) => r.state !== "missing").map((r) => r.raw.trim()).filter(Boolean);
  return [
    `研讨「${record.meta.title}」里 ${who} 的结论（我认同，请据此改进任务书，改了哪里告诉我）：${(msg.conclusion ?? "").trim()}`,
    ...(refs.length > 0 ? [`依据：${refs.join("；")}`] : []),
  ].join("\n");
}

/** 研讨「各家结论对照」批量带回商量（2026-11-20）：只带 1 条时与单条口径完全一致；
 *  多条时按成员逐条列出最终结论与核验通过的依据，放进商量输入框不自动发，让人改好取舍后再让商量 AI 改任务书。 */
export function discussCarrySummaryText(record: ConsultRecord, msgs: readonly ConsultMessage[]): string {
  const valid = msgs.filter((m) => (m.conclusion ?? "").trim().length > 0);
  if (valid.length === 0) return "";
  if (valid.length === 1) return discussCarryText(record, valid[0]);
  const lines = [
    `研讨「${record.meta.title}」里各家的最新结论（请对照以下意见，帮我梳理取舍并据此改进任务书，改了哪里告诉我；有我不同意或要调整的地方会在发送前或下一轮说明）：`,
  ];
  for (const msg of valid) {
    const who = memberOf(record, msg.member)?.name ?? "其中一位";
    const refs = msg.refs.filter((r) => r.state !== "missing").map((r) => r.raw.trim()).filter(Boolean);
    const body = (msg.conclusion ?? "").trim().replace(/\s*\n\s*/g, " ");
    lines.push(`- ${who}：${body}${refs.length > 0 ? `（依据：${refs.join("；")}）` : ""}`);
  }
  return lines.join("\n");
}

/** 步骤开工后从对照表批量加进退回意见：逐条复用 reviewCarryText */
export function reviewCarrySummaryLines(record: ConsultRecord, msgs: readonly ConsultMessage[]): string[] {
  return msgs
    .filter((m) => (m.conclusion ?? "").trim().length > 0)
    .map((m) => reviewCarryText(record, m));
}

export function isImagePath(p: string): boolean {
  return /\.(png|jpe?g|gif|webp)$/i.test(p);
}

// ── 与后端 DTO 同形（camelCase） ──

export interface ConsultMember {
  id: string;
  name: string;
  family: string | null;
  agent: string;
  profileId: string;
  model: string;
  canReadProject: boolean;
  /** 能看材料里的图（外壳能看项目且模型能看图） */
  seesImages?: boolean;
  /** 以本项目哪位专家的身份作答（专家 id）；连接与模型仍是上面这条 */
  expert?: string | null;
  /** 发起时这位专家的说明快照 */
  expertBrief?: string | null;
}

export interface ConsultMaterial {
  path: string;
  range: string;
  /** image = 图片材料（二期）；空 = 文字文件 */
  kind?: string;
}

export interface ConsultRef {
  raw: string;
  path: string;
  loc: string;
  state: "ok" | "missing" | "unseen";
}

export interface ConsultMessage {
  id: string;
  at: string;
  role: "user" | "member" | "system";
  member: string | null;
  phase: "r1" | "cross" | "chat";
  round: number;
  text: string;
  conclusion: string | null;
  refs: ConsultRef[];
  unsure: string | null;
  pass: boolean;
  /** interrupted：Mesa 中途关掉时还没答完（后端出线时由占位换来） */
  status: "ok" | "error" | "timeout" | "stopped" | "interrupted";
  error: string | null;
  mentions: string[];
  costUsd: number | null;
  durationMs: number | null;
}

export interface ConsultMeta {
  id: string;
  title: string;
  titleSource: string;
  createdAt: string;
  question: string;
  materials: ConsultMaterial[];
  members: ConsultMember[];
  crossRounds: number;
  relayLimit: number;
  /** 成员读文件的地方（评审页发起时是工作副本）；空 = 项目根 */
  readRoot?: string | null;
  readLabel?: string | null;
  /** 从步骤卡发起时是哪一步：结论下面才有「带回商量」 */
  step?: string | null;
}

export interface ConsultRecord {
  meta: ConsultMeta;
  messages: ConsultMessage[];
}

export interface ConsultRunning {
  msgId: string;
  member: string;
  phase: string;
  startedAt: string;
}

export interface ConsultDto {
  consult: ConsultRecord;
  running: ConsultRunning[];
  busy: boolean;
}

export interface ConsultListItem {
  id: string;
  projectRoot: string;
  title: string;
  members: ConsultMember[];
  createdAt: string;
  updatedAt: string;
  messageCount: number;
  busy: boolean;
  /** 此刻在答的成员数 */
  answering?: number;
  /** 停在「先停一下，等你发话」 */
  awaiting?: boolean;
  /** 从步骤卡发起时是哪一步：侧栏挂到那一步下面 */
  step?: string | null;
}

export interface ConsultEvent {
  consultId: string;
  kind: "started" | "step" | "text" | "done" | "idle";
  msgId?: string;
  member?: string;
  phase?: string;
  text?: string;
  step?: string;
}

// ── 成员候选与默认挑法 ──

/** 模型族的显示名：成员按它起名（Claude、GPT…），不按 CLI */
const FAMILY_NAME: Partial<Record<VendorId, string>> = {
  anthropic: "Claude",
  openai: "GPT",
  gemini: "Gemini",
  xai: "Grok",
  zhipu: "GLM",
  alibaba: "Qwen",
  tencent: "混元",
  kimi: "Kimi",
  minimax: "MiniMax",
  deepseek: "DeepSeek",
  doubao: "豆包",
  cursor: "Cursor",
};

export function familyName(family: string | null | undefined): string | null {
  return family ? (FAMILY_NAME[family as VendorId] ?? null) : null;
}

export interface MemberOption {
  key: string;
  agentId: string;
  profileId: string;
  profileName: string;
  model: string;
  family: string | null;
  tier: 1 | 2;
  /** 外壳能看项目 */
  canRead: boolean;
}

export function memberOptions(profiles: readonly ReviewerProfile[], hidden: readonly string[]): MemberOption[] {
  return reviewerOptions(profiles, hidden, null).map((o) => ({
    key: `${o.profileId}::${o.model}`,
    agentId: o.agentId,
    profileId: o.profileId,
    profileName: o.profileName,
    model: o.model,
    family: o.family,
    tier: o.tier,
    canRead: INSPECT_AGENTS.includes(o.agentId) || o.profileId.startsWith("gw:"),
  }));
}

/**
 * 默认挑法（设计稿 §4.1）：第一位是 firstKey（「问 AI / 聊想法」那条连接）；之后每位先保证模型族和已选的都不同，
 * 同族里优先外壳能看项目的、再一等、再按原顺序（最近用过的在前）；认不出模型族的不进默认。凑不满就少选，不拿同族的补
 */
export function pickDefaultMembers(options: readonly MemberOption[], firstKey: string | null, want = 3): MemberOption[] {
  const picked: MemberOption[] = [];
  const first = (firstKey ? options.find((o) => o.key === firstKey) : undefined) ?? null;
  if (first) picked.push(first);
  const ranked = options
    .map((o, i) => ({ o, i }))
    .sort((a, b) => Number(b.o.canRead) - Number(a.o.canRead) || a.o.tier - b.o.tier || a.i - b.i)
    .map((x) => x.o);
  for (const o of ranked) {
    if (picked.length >= Math.min(want, MAX_MEMBERS)) break;
    if (!o.family) continue;
    if (picked.some((p) => p.family === o.family || p.key === o.key)) continue;
    picked.push(o);
  }
  return picked;
}

/**
 * 请一位专家进研讨时默认用哪条连接（docs/design-team-project-shell.md 三期）：成员页给他绑过的（`expert:<id>`）且还没请到就用它；
 * 否则按默认挑法挑一条和已请的不同家、外壳能看项目的；都撞了用还没请到的第一条；一条不剩给 null
 */
export function pickExpertOption(
  options: readonly MemberOption[],
  picked: readonly Pick<MemberOption, "key" | "family">[],
  binding?: { profile: string; model?: string | null } | null,
): MemberOption | null {
  const free = options.filter((o) => !picked.some((p) => p.key === o.key));
  if (binding) {
    const bound = free.find((o) => o.profileId === binding.profile && (!binding.model || o.model === binding.model));
    if (bound) return bound;
  }
  const ranked = free
    .map((o, i) => ({ o, i }))
    .sort((a, b) => Number(b.o.canRead) - Number(a.o.canRead) || a.o.tier - b.o.tier || a.i - b.i)
    .map((x) => x.o);
  return ranked.find((o) => o.family && !picked.some((p) => p.family === o.family)) ?? ranked[0] ?? null;
}

/** 短模型名：Claude 取 Opus / Sonnet / Haiku / Fable，其余去掉厂商前缀后截短 */
export function shortModel(model: string): string {
  const m = model.trim();
  if (!m) return "默认";
  const tier = /\b(opus|sonnet|haiku|fable)\b/i.exec(m.replace(/[-_.]/g, " "));
  if (tier) return tier[1][0].toUpperCase() + tier[1].slice(1).toLowerCase();
  const tail = m.split("/").pop() ?? m;
  return tail.length > 18 ? `${tail.slice(0, 17)}…` : tail;
}

/** 成员名：模型族名；同族两位时加短模型名（Claude·Opus）；认不出模型族用连接名 */
export function memberNames(picked: readonly Pick<MemberOption, "family" | "model" | "profileName">[]): string[] {
  const base = picked.map((o) => familyName(o.family) ?? o.profileName.trim() ?? "成员");
  const names = base.map((b, i) => (base.filter((x) => x === b).length > 1 ? `${b}·${shortModel(picked[i].model)}` : b));
  // 还撞（同族同短名）就加序号
  return names.map((n, i) => (names.filter((x) => x === n).length > 1 ? `${n} ${names.slice(0, i + 1).filter((x) => x === n).length}` : n));
}

/** 同一模型族出现两次以上的族名：卡片上标「同一家模型，意见可能雷同」 */
export function sameFamilies(picked: readonly Pick<MemberOption, "family">[]): Set<string> {
  const seen = new Set<string>();
  const dup = new Set<string>();
  for (const o of picked) {
    if (!o.family) continue;
    if (seen.has(o.family)) dup.add(o.family);
    seen.add(o.family);
  }
  return dup;
}

// ── 看记录 ──

/** 第一轮有没有亮：还有第一轮的成员在答就不亮（各答各的，免得先读的影响后读的） */
export function round1Revealed(running: readonly Pick<ConsultRunning, "phase">[]): boolean {
  return !running.some((r) => r.phase === "r1");
}

export function memberOf(record: ConsultRecord, id: string | null | undefined): ConsultMember | undefined {
  return id ? record.meta.members.find((m) => m.id === id) : undefined;
}

/** 第一轮回答，按成员顺序 */
export function round1Messages(record: ConsultRecord): ConsultMessage[] {
  const order = new Map(record.meta.members.map((m, i) => [m.id, i]));
  return record.messages
    .filter((m) => m.phase === "r1" && m.role === "member")
    .sort((a, b) => (order.get(a.member ?? "") ?? 9) - (order.get(b.member ?? "") ?? 9));
}

/** 第一轮之后的聊天流：交叉与追问，PASS 不显示 */
export function streamMessages(record: ConsultRecord): ConsultMessage[] {
  return record.messages.filter((m) => m.phase !== "r1" && !m.pass);
}

export interface ContrastRow {
  member: ConsultMember;
  /** 第一轮结论 */
  first: string | null;
  /** 之后改过的结论（与第一轮不同才给） */
  latest: string | null;
  /** 该成员最新的有效结论所在消息（交叉/追问有结论用最新那条，否则用第一轮；对照表直接带回商量 / 记知识用） */
  latestMsg: ConsultMessage | null;
  /** 交叉里回了 PASS */
  crossPassed: boolean;
  /** 依据里找不到 / 没给它看的条数（全部回答合计） */
  missing: number;
  unseen: number;
  status: ConsultMessage["status"] | "pending";
}

/** 对照条：一行一位，原话照搬，不判谁对 */
export function contrastRows(record: ConsultRecord): ContrastRow[] {
  return record.meta.members.map((member) => {
    const mine = record.messages.filter((m) => m.member === member.id && m.role === "member");
    const r1 = mine.find((m) => m.phase === "r1");
    const later = mine.filter((m) => m.phase !== "r1" && m.status === "ok" && !m.pass && m.conclusion);
    const lastMsg = later.length ? later[later.length - 1] : null;
    const last = lastMsg?.conclusion ?? null;
    const first = r1?.status === "ok" ? r1.conclusion : null;
    const latestMsg = lastMsg ?? (r1?.status === "ok" && r1.conclusion ? r1 : null);
    const refs = mine.flatMap((m) => m.refs);
    return {
      member,
      first,
      latest: last && last !== first ? last : null,
      latestMsg,
      crossPassed: mine.some((m) => m.phase === "cross" && m.pass) && !mine.some((m) => m.phase === "cross" && !m.pass),
      missing: refs.filter((r) => r.state === "missing").length,
      unseen: refs.filter((r) => r.state === "unseen").length,
      status: r1 ? r1.status : "pending",
    };
  });
}

/** 输入框里有没有 @ 到谁：没有就是问所有人（与后端 mentions 同口径的简化版，只用来写提示） */
export function mentionedNames(text: string, members: readonly Pick<ConsultMember, "name">[]): string[] {
  const sorted = [...members].sort((a, b) => b.name.length - a.name.length);
  const out: string[] = [];
  for (let i = text.indexOf("@"); i >= 0; i = text.indexOf("@", i + 1)) {
    const rest = text.slice(i + 1).toLowerCase();
    if (/^(所有人|大家|全体|all|everyone)/.test(rest)) return members.map((m) => m.name);
    const hit = sorted.find((m) => rest.startsWith(m.name.toLowerCase()));
    if (hit && !out.includes(hit.name)) out.push(hit.name);
  }
  return out;
}

export const STATUS_TEXT: Record<Exclude<ConsultMessage["status"], "ok">, string> = {
  error: "出错，没答",
  timeout: "超时，没答",
  stopped: "你停了",
  interrupted: "被打断了：Mesa 关掉时还没答完",
};

export const REF_NOTE: Record<Exclude<ConsultRef["state"], "ok">, string> = {
  missing: "找不到这处",
  unseen: "它没看到这份文件",
};

/**
 * 不放项目的研讨（2026-11-24 用户：随手聊里点研讨不该非得进项目）：记录写在随手聊目录 `~/ccode/scratch` 的
 * `.ccode/consults/`，研讨页不给记进项目知识、起草派活单、提升到研究档案，结论复制带走
 */
export function isScratchConsult(root: string, isWindows = false): boolean {
  return isScratchCwd(root, isWindows);
}

/**
 * 发起弹层打开时预选放哪（2026-11-24 用户：随手聊里点研讨别悄悄选上第一个项目）：工作副本发起的照入口给的；
 * 入口给的是已添加项目就用它；其余（随手聊、没给、没添加的目录）放随手聊；随手聊目录拿不到才退回第一个项目
 */
export function initialConsultRoot(
  asked: string | null | undefined,
  readRoot: string | null | undefined,
  projects: readonly { path: string }[],
  scratchRoot: string | null,
  isWindows = false,
): string {
  if (asked && (readRoot || projects.some((p) => samePath(p.path, asked, isWindows)))) return asked;
  return scratchRoot ?? projects[0]?.path ?? "";
}

/** 研讨的材料：只收项目内相对路径（绝对路径在项目里的转相对，项目外的丢掉） */
export function toProjectRel(path: string, root: string): string | null {
  const norm = (p: string) => p.replace(/\\/g, "/").replace(/\/+$/, "");
  const p = norm(path.trim());
  const r = norm(root);
  if (!p) return null;
  const isAbs = p.startsWith("/") || /^[a-z]:\//i.test(p);
  if (!isAbs) return p.startsWith("..") || p.startsWith("~") ? null : p.replace(/^\.\//, "");
  const lp = p.toLowerCase();
  const lr = r.toLowerCase();
  return lp.startsWith(`${lr}/`) ? p.slice(r.length + 1) : null;
}

export interface CostStat {
  profileId: string;
  model: string;
  calls: number;
  avgUsd: number;
}

/** 研讨花费：不到一分钱写「不到 $0.01」——单次只读调用常只有几厘，按两位小数会显示成 $0.00，像没记上 */
export function usdText(usd: number): string {
  return usd > 0 && usd < 0.01 ? "不到 $0.01" : `$${usd.toFixed(2)}`;
}

/**
 * 发起前的花费预估（二期）：每位按以往研讨里同一条连接 × 模型的平均每次花费，没有记录的按全部记录的平均估；
 * 一条记录都没有就只给次数。次数 = 成员数 ×（1 + 交叉轮数），追问另算
 */
export function estimateCost(
  picked: readonly Pick<MemberOption, "profileId" | "model">[],
  crossRounds: number,
  stats: readonly CostStat[],
): { calls: number; usd: number | null; guessed: number } {
  const rounds = 1 + crossRounds;
  const calls = picked.length * rounds;
  const total = stats.reduce((a, s) => a + s.avgUsd * s.calls, 0);
  const n = stats.reduce((a, s) => a + s.calls, 0);
  if (n === 0) return { calls, usd: null, guessed: 0 };
  const mean = total / n;
  let usd = 0;
  let guessed = 0;
  for (const p of picked) {
    const hit = stats.find((s) => s.profileId === p.profileId && s.model === p.model);
    if (hit) usd += hit.avgUsd;
    else {
      usd += mean;
      guessed += 1;
    }
  }
  return { calls, usd: usd * rounds, guessed };
}

/**
 * 研讨结论提升到研究档案（三期）时写进「依据」的那句：哪场研讨、谁的结论、经过哪几家（模型 · 经哪个 CLI）。
 * 研究档案只收人确认过的内容，依据要能回查：研讨记录在项目 .ccode/consults/<id>.jsonl
 */
export function adoptionReason(
  record: ConsultRecord,
  from: ConsultMessage,
  agentLabel: (agent: string) => string,
  projectName: string,
): string {
  const who = (m: ConsultMember) => `${m.name}（${m.model || "默认模型"} · ${agentLabel(m.agent)}）`;
  const answered = record.meta.members.filter((m) =>
    record.messages.some((x) => x.member === m.id && x.status === "ok" && !x.pass),
  );
  const speaker = record.meta.members.find((m) => m.id === from.member);
  return [
    `项目「${projectName}」的研讨「${record.meta.title}」`,
    speaker ? `采用 ${who(speaker)}的结论` : "采用其中一条结论",
    `参与：${answered.map(who).join("、") || "（无）"}`,
    `记录：.ccode/consults/${record.meta.id}.jsonl`,
  ].join("；");
}

/** 工作台「正在进行」里露出的研讨（2026-11-11）：有人在答，或停下等你发话；点了打开研讨页（showConsult）；
 *  答完、停掉、或 24 小时没动静的不列 */
export const LIVE_CONSULT_STALE_MS = 24 * 3600 * 1000;

export function workbenchLiveConsults<T extends Pick<ConsultListItem, "busy" | "awaiting" | "updatedAt">>(items: readonly T[], nowMs: number): T[] {
  return items.filter((c) => {
    const at = Date.parse(c.updatedAt);
    if (!Number.isFinite(at) || nowMs - at > LIVE_CONSULT_STALE_MS) return false;
    return c.busy || !!c.awaiting;
  });
}

export function liveConsultState(c: Pick<ConsultListItem, "busy" | "answering" | "awaiting">): string {
  if (c.answering && c.answering > 0) return `${c.answering} 家在答`;
  if (c.busy) return "在答";
  return c.awaiting ? "等你发话" : "";
}

/** 侧栏课题下挂几场研讨（2026-11-11 用户：研讨放在聊天层那一格，从对话切过去不用进对话管理）：
 *  有人在答 / 等你发话的全列，其余 3 天内动过的补到 3 场，按最近活动排；正打开的那场排不进也补在最后
 *  （侧栏要找得到「现在在哪」）。更早的去对话管理翻 */
export const SIDEBAR_CONSULT_RECENT_MS = 3 * 24 * 3600 * 1000;
export const SIDEBAR_CONSULT_LIMIT = 3;

export function sidebarConsults<T extends Pick<ConsultListItem, "id" | "busy" | "awaiting" | "updatedAt">>(
  items: readonly T[],
  nowMs: number,
  openId?: string | null,
): T[] {
  const live = new Set(workbenchLiveConsults(items, nowMs).map((c) => c.id));
  const at = (c: T) => Date.parse(c.updatedAt) || 0;
  const sorted = [...items].sort((a, b) => at(b) - at(a));
  const out: T[] = [];
  for (const c of sorted) {
    if (live.has(c.id)) out.push(c);
    else if (out.length < SIDEBAR_CONSULT_LIMIT && nowMs - at(c) <= SIDEBAR_CONSULT_RECENT_MS) out.push(c);
  }
  const open = openId ? sorted.find((c) => c.id === openId) : undefined;
  if (open && !out.includes(open)) out.push(open);
  return out;
}

/** 研讨行的运行光标：有人在答 = working；停下等你发话 = idle（开着、等你下一句）；答完了不挂光标 */
export function consultCaret(c: Pick<ConsultListItem, "busy" | "awaiting" | "updatedAt">, nowMs: number): "working" | "idle" | null {
  if (c.busy) return "working";
  return workbenchLiveConsults([c], nowMs).length > 0 ? "idle" : null;
}

// ── 方案 B：步骤视角角色预设（本步 + 下游把关）与研讨结论沉淀任务书 ──

export interface StepConsultRole {
  /** 稳定标识（带 `step-role:` 前缀，与自定义专家 id 互不冲突） */
  id: string;
  stepName: string;
  shortName: string;
  relation: "current" | "downstream";
  /** 成员卡显示名（如「精读 · 下游把关」） */
  name: string;
  /** 一句简介（悬停提示） */
  summary: string;
  /** 注入后端 roleBrief 的只读角色说明 */
  roleBrief: string;
}

function conciseStepName(name: string): string {
  const trimmed = name.trim();
  const shortRules: readonly [RegExp, string][] = [
    [/检索|筛选/, "检索"],
    [/精读|笔记/, "精读"],
    [/大纲|框架|开题/, "大纲"],
    [/初稿|写作/, "初稿"],
    [/润色|定稿|排版/, "定稿"],
    [/清洗/, "清洗"],
    [/探索|分析|统计/, "分析"],
    [/实验|方法/, "实验"],
    [/审稿|返修/, "返修"],
  ];
  for (const [re, label] of shortRules) {
    if (re.test(trimmed)) return label;
  }
  return trimmed.length <= 4 ? trimmed : trimmed.slice(0, 4);
}

/**
 * 为某一步的开工前多模型研讨生成「本步 + 紧邻下游步骤负责人」把关视角：
 * - 下游优先排前（最容易发现「上游做完下游用不上」的口径/字段/粒度漏洞，最多取紧邻的 2 个下游步）；
 * - 同时提供本步执行视角，方便用户自由组合。
 */
export function buildStepConsultRoles(
  steps: readonly { name: string; brief?: string; expectedArtifacts?: readonly string[] }[],
  currentStepName: string | null | undefined,
): StepConsultRole[] {
  const target = currentStepName?.trim() ?? "";
  if (!target || steps.length === 0) return [];
  const idx = steps.findIndex((s) => s.name === target);
  if (idx < 0) return [];

  const cur = steps[idx];
  const out: StepConsultRole[] = [];

  for (const down of steps.slice(idx + 1, idx + 3)) {
    const short = conciseStepName(down.name);
    const deliverables = (down.expectedArtifacts ?? []).slice(0, 4).join("、");
    const briefLines = [
      `你是本项目下游步骤「${down.name}」的负责人，现在受邀提前把关上游「${cur.name}」的执行方案。`,
      down.brief?.trim() ? `你后续步骤的职责：${down.brief.trim().slice(0, 320)}` : "",
      deliverables ? `你后续需要产出的交付物：${deliverables}` : "",
      `把关重点：站在下游接手使用的角度，挑出「${cur.name}」方案里可能导致后续卡壳、返工或信息不足的地方（如筛选口径、字段粒度、分组结构、文件格式或遗漏维度），给出具体可写入本步任务书的修改建议。`,
    ].filter(Boolean);
    out.push({
      id: `step-role:${down.name}`,
      stepName: down.name,
      shortName: short,
      relation: "downstream",
      name: `${short} · 下游把关`,
      summary: `站在「${down.name}」接手使用的角度把关，避免做完下游用不上`,
      roleBrief: briefLines.join("\n"),
    });
  }

  const curShort = conciseStepName(cur.name);
  const curDeliverables = (cur.expectedArtifacts ?? []).slice(0, 4).join("、");
  out.push({
    id: `step-role:${cur.name}`,
    stepName: cur.name,
    shortName: curShort,
    relation: "current",
    name: `${curShort} · 本步方案`,
    summary: `立足「${cur.name}」的执行职责，设计落地步骤与避坑点`,
    roleBrief: [
      `你是本项目「${cur.name}」的负责人，现在负责提出可执行、可验证的本步实施方案。`,
      cur.brief?.trim() ? `本步职责：${cur.brief.trim().slice(0, 320)}` : "",
      curDeliverables ? `本步预期交付物：${curDeliverables}` : "",
      "回答重点：给出具体可执行的做法、每个待拍板问题的明确建议与理由，以及最容易踩坑的边界条件。",
    ]
      .filter(Boolean)
      .join("\n"),
  });

  return out;
}

/** 收集本步研讨最值得自动附带的候选材料路径（本步草稿 + 上游核心产物，供后端探测存在的文件后自动挂载） */
export function collectStepConsultMaterials(params: {
  steps: readonly { name: string; expectedArtifacts?: readonly string[] }[];
  currentStepName: string;
  draftRelPath?: string | null;
  hasDraft?: boolean;
}): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  const push = (p: string | null | undefined) => {
    const clean = (p ?? "").trim().replace(/^\/+/, "");
    if (!clean || seen.has(clean)) return;
    seen.add(clean);
    out.push(clean);
  };
  if (params.hasDraft && params.draftRelPath) push(params.draftRelPath);
  const idx = params.steps.findIndex((s) => s.name === params.currentStepName);
  if (idx > 0) {
    // 紧邻上游步骤优先，再往前补
    for (let i = idx - 1; i >= 0; i -= 1) {
      for (const art of params.steps[i].expectedArtifacts ?? []) {
        push(art);
        if (out.length >= MAX_MATERIALS) return out;
      }
    }
  }
  return out.slice(0, MAX_MATERIALS);
}

/** 把勾选的研讨结论整理成可直接写入本步任务书草稿的 Markdown 摘要（零额外模型调用） */
export function buildConsultSynthesisMarkdown(
  record: ConsultRecord,
  msgs: readonly ConsultMessage[],
): string {
  const valid = msgs.filter((m) => (m.conclusion ?? m.text).trim().length > 0);
  if (valid.length === 0) return "";
  const lines: string[] = [];
  lines.push(`- 研讨主题：${record.meta.title}`);
  for (const m of valid) {
    const who = memberOf(record, m.member)?.name ?? "成员";
    const core = (m.conclusion?.trim() || m.text.trim().slice(0, 260)).replace(/\s*\n+\s*/g, " ");
    const refs = m.refs.filter((r) => r.state !== "missing").map((r) => r.raw.trim()).filter(Boolean);
    const refPart = refs.length > 0 ? `（依据：${refs.join("；")}）` : "";
    lines.push(`- **${who}**：${core}${refPart}`);
  }
  const unsures = valid
    .map((m) => {
      const u = m.unsure?.trim();
      if (!u) return null;
      const who = memberOf(record, m.member)?.name ?? "成员";
      return `${who}：${u.replace(/\s*\n+\s*/g, " ")}`;
    })
    .filter((x): x is string => Boolean(x));
  if (unsures.length > 0) {
    lines.push(`- 待留意的不确定点：${unsures.join("；")}`);
  }
  lines.push(`- 原始研讨记录：\`.ccode/consults/${record.meta.id}.jsonl\``);
  return lines.join("\n");
}

/** 供「AI 提炼共识与分歧」只读调用使用的素材摘要 */
export function buildConsultAiSynthesisTranscript(
  record: ConsultRecord,
  msgs: readonly ConsultMessage[],
): string {
  const parts: string[] = [
    `研讨题目：${record.meta.title}`,
    `原始问题：${record.meta.question}`,
    record.meta.step ? `所属步骤：${record.meta.step}` : "",
    "以下是参与研讨的几位模型/角色给出的最终结论与理由：",
  ].filter(Boolean);
  for (const m of msgs) {
    const who = memberOf(record, m.member)?.name ?? "成员";
    const body = m.text.trim().slice(0, 1200);
    const concl = m.conclusion?.trim() ?? "";
    const unsure = m.unsure?.trim() ?? "";
    parts.push(
      [
        `### ${who}`,
        concl ? `结论：${concl}` : "",
        body ? `要点：${body}` : "",
        unsure ? `没把握之处：${unsure}` : "",
      ]
        .filter(Boolean)
        .join("\n"),
    );
  }
  return parts.join("\n\n");
}

// ── 一键三专家盲审组预设 + P0/P1/P2 盲审台账收束 ──

export interface BlindReviewRole {
  /** 稳定标识（带 `panel-role:` 前缀，与自定义专家与步骤视角互不冲突） */
  id: string;
  /** 成员卡显示名（如「大同行主编」「小同行审稿人」「方法与图表审校」） */
  name: string;
  /** 简述 */
  summary: string;
  /** 注入后端 roleBrief 的只读角色说明 */
  roleBrief: string;
}

export interface BlindReviewPanelPreset {
  id: "paper-blind-3" | "nsfc-blind-3";
  label: string;
  description: string;
  defaultQuestion: string;
  roles: readonly BlindReviewRole[];
}

export const BLIND_REVIEW_PANELS: readonly BlindReviewPanelPreset[] = [
  {
    id: "paper-blind-3",
    label: "三专家论文盲审",
    description: "大同行主编 + 小同行审稿人 + 方法与图表审校，先背靠背独立审、再交叉挑刺",
    defaultQuestion:
      "请三位专家按各自视角对本稿件进行背靠背严格盲审，按 [P0]（一票否决硬伤）/ [P1]（核心提分缺口）/ [P2]（表述与细节）分级逐条列出问题、文件位置与可执行改法，并给出是否建议送审/大修的直率判断。",
    roles: [
      {
        id: "panel-role:paper-blind-3:editor",
        name: "大同行主编",
        summary: "审前 500 字立意、创新增量与直接拒稿硬伤",
        roleBrief: [
          "你是本轮盲审的「大同行期刊主编」。假设只有 10 分钟快速初审，严格按 [P0]/[P1]/[P2] 逐条给出意见：",
          "1. 标题、摘要与引言前 500 字是否立刻立住核心科学痛点与增量贡献，是否陷入冗长通史；",
          "2. 核心结论是否具备发表目标刊物的创新高度，是否存在直接 desk reject 的硬伤；",
          "3. 全文逻辑链（问题 → 设计 → 证据 → 结论）是否自洽，结论有无越界夸大。",
          "每条以 `[P0] [相对路径:位置] 具体问题与改法` 格式输出，宁严勿宽，绝不改文件。",
        ].join("\n"),
      },
      {
        id: "panel-role:paper-blind-3:specialist",
        name: "小同行审稿人",
        summary: "审学科常识、实验对照、数据口径与引文真实性",
        roleBrief: [
          "你是本轮盲审的「细分领域小同行审稿人」。请严格按 [P0]/[P1]/[P2] 逐条深挖专业硬伤：",
          "1. 基本学科概念、化学/物理/机理常识、术语与化学式是否准确无硬伤；",
          "2. 实验对照、变量设置与核心表征是否足以排除竞争解释，有无把相关性拔高为因果定论；",
          "3. 正文、表格、图注的数字与引用是否 100% 一致，是否存在错引、漏引或查无出处的数值。",
          "每条以 `[P0]/[P1]/[P2] [相对路径:位置] 具体问题与改法` 输出，不编造文献，绝不改文件。",
        ].join("\n"),
      },
      {
        id: "panel-role:paper-blind-3:method-fig",
        name: "方法与图表审校",
        summary: "审统计方法、图表视觉可读性、符号一致与去 AI 味",
        roleBrief: [
          "你是本轮盲审的「方法学与图表视觉审校专家」。请严格按 [P0]/[P1]/[P2] 逐条审查：",
          "1. 统计检验、样本量、重复定义与分析步骤是否可复现；",
          "2. 若项目有 figures/ 成图或页面渲染图且你能看图，务必直接查看并核查缩印可读性、坐标轴/单位/图例与正文一致、跨体系符号误留（若无法看图须明示）；",
          "3. 排查空洞 AI 腔套话、模板复读、Markdown/占位符残留与中英文格式问题。",
          "每条以 `[P0]/[P1]/[P2] [相对路径:位置] 具体问题与改法` 输出，绝不改文件。",
        ].join("\n"),
      },
    ],
  },
  {
    id: "nsfc-blind-3",
    label: "三专家基金函评",
    description: "大同行 + 小同行 + 形式与合规专家，严格按 2026–2027 国自然新提纲盲审",
    defaultQuestion:
      "请三位函评专家按 2026–2027 国自然新提纲对本申请书做背靠背严格盲审：各自给出 A/B/C/D 评级与资助建议，并按 [P0]（一票否决硬伤）/ [P1]（核心提分缺口）/ [P2]（细节精修）逐条标明位置与可执行改法，最后总结 Top 3 优先整改项。",
    roles: [
      {
        id: "panel-role:nsfc-blind-3:generalist",
        name: "大同行专家",
        summary: "审立项高度、前 500 字二律背反与资助体量匹配",
        roleBrief: [
          "你是国家自然科学基金「大同行函评专家」。请给出评级（A/B+/B/C/D）与资助建议，并按 [P0]/[P1]/[P2] 严审：",
          "1. 题目、中文摘要（≤400 字）与立项前 500 字是否一眼立住核心痛点与「A 升则 B 降」底层矛盾；",
          "2. 关键科学问题是否为底层 why/how 追问，有无误把工程工艺、性能指标或搭平台当科学问题；",
          "3. 创新高度与研究体量是否匹配申请类别（避免大杂烩摊大饼），预期指标是否克制并带工况边界。",
          "每条以 `[P0]/[P1]/[P2] [相对路径:位置] 具体问题与改法` 输出，绝不改文件。",
        ].join("\n"),
      },
      {
        id: "panel-role:nsfc-blind-3:specialist",
        name: "小同行专家",
        summary: "审机理常识、变量矩阵、否定判据与前期增量切割",
        roleBrief: [
          "你是国家自然科学基金「小同行领域函评专家」。请给出评级（A/B+/B/C/D）与资助建议，并按 [P0]/[P1]/[P2] 深挖硬伤：",
          "1. 核查学科基本常识、反应机理、表征物理量与实验可行性，揪出空心化方案或体系串台；",
          "2. 审视变量矩阵、对照参比与否定判据是否足以验证科学假说，表征/计算与电化学/性能验证是否闭环；",
          "3. 严查「已经做完了」嫌疑及与前期论文、合作者在研项目、相邻最新文献的增量边界是否切割清晰。",
          "每条以 `[P0]/[P1]/[P2] [相对路径:位置] 具体问题与改法` 输出，绝不改文件。",
        ].join("\n"),
      },
      {
        id: "panel-role:nsfc-blind-3:compliance",
        name: "形式与合规专家",
        summary: "审 2026 新提纲红线、风险应对、图文数字一致与去 AI 味",
        roleBrief: [
          "你是国家自然科学基金「方法学与形式合规函评专家」。请给出评级与资助建议，并按 [P0]/[P1]/[P2] 逐条排雷：",
          "1. 2026–2027 新提纲合规：官方一级标题与括号说明一字未改、正文 ≤30 页、摘要 ≤400 字、必答「研究风险及应对措施」（三步闭环）与 AI 合规说明区；",
          "2. 逐张核对配图与正文/图注的数字、化学式、符号（禁跨体系离子残留）、轴标与重复子图，检查有无 AI 穿帮指纹（第三方吃论文口癖、空话、长定语复读、占位符残留）；",
          "3. 核查参考文献与正文主张是否一一支撑，核不到的明确标【待核】，专属决策事项不得越权代填。",
          "每条以 `[P0]/[P1]/[P2] [相对路径:位置] 具体问题与改法` 输出，绝不改文件。",
        ].join("\n"),
      },
    ],
  },
];

export function findBlindReviewRole(id: string | undefined): BlindReviewRole | null {
  if (!id) return null;
  for (const panel of BLIND_REVIEW_PANELS) {
    const hit = panel.roles.find((r) => r.id === id);
    if (hit) return hit;
  }
  return null;
}

/** 为一键三专家盲审组挑最多 3 位不同模型族成员（优先能只读看项目且模型族互异），并绑定对应角色 */
export function pickBlindReviewAssignments(
  panel: BlindReviewPanelPreset,
  options: readonly MemberOption[],
): { picked: MemberOption[]; personas: Record<string, string> } {
  const sorted = [...options].sort((a, b) => Number(b.canRead) - Number(a.canRead));
  const picked: MemberOption[] = [];
  const usedKeys = new Set<string>();
  const usedFamilies = new Set<string>();

  // 第一轮：优先挑不同模型族 + 能看项目
  for (const o of sorted) {
    if (picked.length >= panel.roles.length) break;
    const fam = o.family ?? "";
    if (fam && usedFamilies.has(fam)) continue;
    picked.push(o);
    usedKeys.add(o.key);
    if (fam) usedFamilies.add(fam);
  }
  // 第二轮：如果可用模型族不足 3 家，补足剩余不同连接/模型
  for (const o of sorted) {
    if (picked.length >= panel.roles.length) break;
    if (usedKeys.has(o.key)) continue;
    picked.push(o);
    usedKeys.add(o.key);
  }

  const personas: Record<string, string> = {};
  picked.forEach((o, idx) => {
    const role = panel.roles[idx];
    if (role) personas[o.key] = role.id;
  });
  return { picked, personas };
}

export type BlindReviewLevel = "P0" | "P1" | "P2";
export type BlindReviewDecision = "fix" | "ask_user" | "keep";

export interface BlindReviewItem {
  id: string;
  level: BlindReviewLevel;
  sourceExpert: string;
  location: string;
  text: string;
  decision: BlindReviewDecision;
}

const PRIO_LINE_RE =
  /^(?:[-*•]\s*|\d+[.)、]\s*)?(?:\[|\【|\*\*)?(P[012])(?:\]|\】|\*\*)?\s*(?:[:：\-—·]\s*)?(.*)$/i;
const LOC_PREFIX_RE = /^\[([^\]\n]{1,100})\]\s*(?:[:：]\s*)?(.*)$/;
const LEVEL_RANK: Record<BlindReviewLevel, number> = { P0: 0, P1: 1, P2: 2 };

/**
 * 从多专家研讨消息中自动抽取结构化 P0/P1/P2 盲审台账条目：
 * - 优先解析显式 `[P0]`/`[P1]`/`[P2]` 条目并分离 `[路径:位置]`；
 * - 某位专家未写 P0/P1/P2 标签时，温和回退收集其核心结论归入 P1，确保任意多专家研讨都能汇成台账；
 * - 去重后按 P0 → P1 → P2 排序并编排 `P0-1` / `P1-1` / `P2-1`。
 */
export function extractBlindReviewItems(
  record: ConsultRecord,
  msgs: readonly ConsultMessage[],
): BlindReviewItem[] {
  const raw: Array<Omit<BlindReviewItem, "id">> = [];
  const seen = new Set<string>();

  const pushUnique = (
    level: BlindReviewLevel,
    sourceExpert: string,
    location: string,
    text: string,
  ) => {
    const clean = text.replace(/\s+/g, " ").trim();
    if (clean.length < 4) return;
    const key = `${level}|${clean.toLowerCase().slice(0, 80)}`;
    if (seen.has(key)) return;
    seen.add(key);
    raw.push({
      level,
      sourceExpert,
      location: location.trim(),
      text: clean,
      decision: "fix",
    });
  };

  for (const m of msgs) {
    const who = memberOf(record, m.member)?.name ?? "专家";
    let matchedInMsg = 0;
    for (const line of (m.text || "").split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#") || trimmed.startsWith("```")) continue;
      const pm = PRIO_LINE_RE.exec(trimmed);
      if (!pm) continue;
      const level = pm[1].toUpperCase() as BlindReviewLevel;
      let rest = (pm[2] ?? "").trim();
      let loc = "";
      const lm = LOC_PREFIX_RE.exec(rest);
      if (lm) {
        loc = lm[1].trim();
        rest = (lm[2] ?? "").trim();
      }
      if (rest.length >= 4) {
        pushUnique(level, who, loc, rest);
        matchedInMsg += 1;
      }
    }
    if (matchedInMsg === 0) {
      const fallback = (m.conclusion ?? "").trim();
      if (fallback.length >= 4) {
        const firstRef = m.refs.find((r) => r.state !== "missing")?.raw.trim() ?? "";
        pushUnique("P1", who, firstRef, fallback);
      }
    }
  }

  raw.sort((a, b) => LEVEL_RANK[a.level] - LEVEL_RANK[b.level]);
  const counters: Record<BlindReviewLevel, number> = { P0: 0, P1: 0, P2: 0 };
  return raw.map((item) => {
    counters[item.level] += 1;
    return {
      ...item,
      id: `${item.level}-${counters[item.level]}`,
    };
  });
}

export const BLIND_DECISION_LABEL: Record<BlindReviewDecision, string> = {
  fix: "必改",
  ask_user: "待我拍板",
  keep: "保留原写法",
};

/** 导出标准 Markdown 盲审逐条回应台账（可直接粘进收尾报告、私聊或任务书） */
export function formatBlindReviewLedgerMarkdown(
  record: ConsultRecord,
  items: readonly BlindReviewItem[],
): string {
  const counts = { P0: 0, P1: 0, P2: 0 };
  for (const it of items) counts[it.level] += 1;
  const esc = (s: string) => s.replace(/\|/g, "\\|").replace(/\r?\n+/g, " ");
  const lines = [
    `### 盲审修改台账 · ${record.meta.title}`,
    "",
    `- 统计：共 ${items.length} 条（P0 ${counts.P0} 条 · P1 ${counts.P1} 条 · P2 ${counts.P2} 条）`,
    `- 原始盲审记录：\`.ccode/consults/${record.meta.id}.jsonl\``,
    "",
    "| 编号 | 级别 | 来源专家 | 位置 | 问题与修改建议 | 处置决定 |",
    "| :--- | :---: | :--- | :--- | :--- | :---: |",
    ...items.map(
      (it) =>
        `| ${it.id} | ${it.level} | ${esc(it.sourceExpert)} | ${esc(it.location || "—")} | ${esc(it.text)} | ${BLIND_DECISION_LABEL[it.decision]} |`,
    ),
  ];
  return lines.join("\n");
}

/** 仅提取标为「必改」的意见，用于一键塞进评审页退回意见栏或主笔改稿任务 */
export function formatBlindReviewFixNotes(
  record: ConsultRecord,
  items: readonly BlindReviewItem[],
): string[] {
  return items
    .filter((it) => it.decision === "fix")
    .map((it) => {
      const loc = it.location ? `[${it.location}] ` : "";
      return `[盲审 ${it.id} · ${it.sourceExpert}] ${loc}${it.text}（出处：${record.meta.title}）`;
    });
}
