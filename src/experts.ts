/**
 * 项目顾问与流程外专家纯逻辑（docs/design-expert-roster.md §17.6–17.7 & 附录 A，P4）。
 */

export const MAX_PROJECT_EXPERTS = 6;

export const FORBIDDEN_EXPERT_KEYS = [
  "model",
  "account",
  "profile",
  "tools",
  "allowedTools",
  "disallowedTools",
  "permissionMode",
  "sandbox",
  "hooks",
  "mcpServers",
  "fullAccess",
  "apiKey",
  "token",
  "baseUrl",
] as const;

export interface ExpertDto {
  id: string;
  name: string;
  role: "advisor" | "specialist" | string;
  permission: "discuss" | "work" | string;
  summary: string;
  boundary: string;
  deliver: string;
  scopeDirs: string[];
  instructions: string;
  builtin?: boolean;
  relPath?: string | null;
}

export interface ExpertImportPreviewDto {
  draft: ExpertDto;
  sourceFormat: string;
  strippedFields: string[];
}

/** 专家只分两档（设计稿附录 C 第 79 条：顾问与流程外专家合称「专家」） */
export function expertRoleLabel(role: string): string {
  return role === "specialist" ? "能动手" : "只读";
}

export function expertCanModifyFiles(expert: Pick<ExpertDto, "role" | "permission">): boolean {
  return expert.role === "specialist" && expert.permission === "work";
}

export function canAddMoreExperts(currentCount: number): boolean {
  return currentCount < MAX_PROJECT_EXPERTS;
}

export function expertSlotKey(id: string): string {
  return `expert:${id.trim()}`;
}

export function formatStrippedNotice(stripped: readonly string[]): string | null {
  if (stripped.length === 0) return null;
  return `文件里的这几项设置不带进来：${stripped.join("、")}。用哪家连接，加进来后在成员页指定。`;
}

/** 与后端 sanitize_expert_id 同口径：小写字母、数字、连字符、下划线，1–48 位，避开保留名 */
const RESERVED_EXPERT_IDS = new Set(["reviewer", "assistant", "all", "you"]);

export function slugExpertId(raw: string): string {
  const slug = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40)
    .replace(/-+$/g, "");
  return slug && !RESERVED_EXPERT_IDS.has(slug) ? slug : "";
}

/**
 * 加一位时用的标识：优先 `preferred`（起草给的 / 导入文件里的 / 内置模板的），不合规就从名字取，
 * 名字是中文取不出就按时间生成；和已有的撞了加 -2、-3……绝不覆盖已有的那位
 */
export function uniqueExpertId(
  preferred: string,
  name: string,
  existingIds: readonly string[],
  now: number = Date.now(),
): string {
  const base = slugExpertId(preferred) || slugExpertId(name) || `expert-${now.toString(36)}`;
  if (!existingIds.includes(base)) return base;
  for (let n = 2; ; n += 1) {
    const next = `${base}-${n}`;
    if (!existingIds.includes(next)) return next;
  }
}

/** 内置里的「模板」：添加前先填好领域等具体内容，不直接照名字请进来 */
export const TEMPLATE_BUILTIN_IDS: readonly string[] = ["domain-advisor"];

export interface DomainExpertAnchors {
  /** 目标期刊或基金申请代码（如 Nature Energy / E0208 青基） */
  targetVenue: string;
  /** 本领域最易翻车的常识红线（如 非锂体系严禁出现 Li+） */
  redlines: string;
  /** 须与本项目划清边界的前期论文、竞品或合作者在研项目 */
  boundaryWork: string;
}

export const EMPTY_DOMAIN_ANCHORS: DomainExpertAnchors = {
  targetVenue: "",
  redlines: "",
  boundaryWork: "",
};

const ANCHOR_MARKER = "【本课题专项锚点】";

/** 把领域专家模板的 3 个专业锚点无损拼入工作规范（重复调用幂等替换锚点段，不丢用户正文） */
export function composeDomainExpertInstructions(
  baseInstructions: string,
  anchors: DomainExpertAnchors,
): string {
  const idx = baseInstructions.indexOf(ANCHOR_MARKER);
  const core = (idx >= 0 ? baseInstructions.slice(0, idx) : baseInstructions).trimEnd();
  const lines: string[] = [];
  if (anchors.targetVenue.trim()) lines.push(`- 目标刊物/基金：${anchors.targetVenue.trim()}`);
  if (anchors.redlines.trim()) lines.push(`- 本领域常识红线：${anchors.redlines.trim()}`);
  if (anchors.boundaryWork.trim()) lines.push(`- 须切割边界的前期/竞品工作：${anchors.boundaryWork.trim()}`);
  if (lines.length === 0) return core;
  return `${core}\n\n${ANCHOR_MARKER}\n${lines.join("\n")}`;
}

export interface ExpertDraftFields {
  id: string;
  name: string;
  role: "advisor" | "specialist";
  summary: string;
  boundary: string;
  deliver: string;
  instructions: string;
}

/** 「说一句，AI 先起草」的提示词：只要一个 JSON，字段与专家文件一致，不写模型与密钥 */
export function buildExpertDraftPrompt(input: {
  request: string;
  workMode: string;
  allowSpecialist: boolean;
}): string {
  const kind =
    input.workMode === "coding" ? "编程" : input.workMode === "office" ? "办公（文稿、表格、资料）" : "科研";
  const roleRule = input.allowSpecialist
    ? "role 只能是 advisor（只读：只给意见、进研讨，不改文件）或 specialist（能动手：在隔离副本里做流程外的单件活，用户验收后才写回）；用户没说要他动手就用 advisor。"
    : "role 只能是 advisor：这个项目的专家只给意见，不改任何文件。";
  return [
    `你在帮用户给一个${kind}项目起草一位「专家」：不挂任何步骤、按需请来给意见${input.allowSpecialist ? "或接单件活" : ""}的成员。`,
    `用户的描述：${input.request.trim()}`,
    roleRule,
    "只回一个 JSON 对象，不要任何别的文字，字段如下：",
    '{"id":"英文小写短标识，字母数字连字符，如 clinical-stat","name":"中文岗位名，12 字以内","role":"advisor","summary":"一句话写他负责什么，30 字以内","boundary":"一句话写他绝不做什么","deliver":"一句话写他交什么","instructions":"他的工作规范：重点看什么、怎样给意见或交付，150–300 字"}',
    "不要写模型名、账号、密钥、工具或权限设置。",
  ].join("\n");
}

/** 读起草回复：取第一个 JSON 对象，缺名字或职责算没起草成，给 null */
export function readExpertDraftReply(raw: string, allowSpecialist: boolean): ExpertDraftFields | null {
  const start = raw.indexOf("{");
  const end = raw.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  let obj: Record<string, unknown>;
  try {
    obj = JSON.parse(raw.slice(start, end + 1)) as Record<string, unknown>;
  } catch {
    return null;
  }
  const str = (k: string) => (typeof obj[k] === "string" ? (obj[k] as string).trim() : "");
  const name = str("name");
  const summary = str("summary");
  if (!name || !summary) return null;
  return {
    id: str("id"),
    name,
    role: allowSpecialist && str("role") === "specialist" ? "specialist" : "advisor",
    summary,
    boundary: str("boundary"),
    deliver: str("deliver"),
    instructions: str("instructions"),
  };
}
