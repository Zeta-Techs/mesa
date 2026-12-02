/**
 * 负责人自己提单、授权清单与防失控封顶纯逻辑（docs/design-expert-roster.md §8 / §26，P2）。
 * 与 Rust `src-tauri/src/delegation.rs` 保持严格同口径。
 */

export interface DelegationConfigDto {
  configured: boolean;
  paused: boolean;
  autoAllowed: string[];
  dismissedPromotions: string[];
  cleanApprovals: Record<string, string[]>;
}

export interface PendingOrderDto {
  id: string;
  at: string;
  origin: "owner" | "assistant" | "you" | string;
  fromStep: string;
  toStep: string;
  toWorkspaceId: string;
  toWorkspaceName: string;
  orderKind: string;
  topics: string[];
  reason: string;
  clues: string;
  scale?: number | null;
  chain: string[];
  reads: string[];
  gateReason: string;
  status: "pending" | "approved" | "dismissed" | string;
  resolvedAt?: string | null;
}

export interface DelegationPromotionDto {
  orderKind: string;
  label: string;
  threadIds: string[];
}

export interface DelegationItemMeta {
  kind: string;
  label: string;
  hint: string;
  tier: "default_auto" | "opt_in" | "always_ask";
}

export const DELEGATION_ITEMS: DelegationItemMeta[] = [
  // 默认自己办（7 项）
  { kind: "search_lit", label: "补检文献", hint: "按主题去上游检索新论文，结果仍进待审", tier: "default_auto" },
  { kind: "read_notes", label: "补读、补写精读笔记", hint: "为缺笔记的文献补精读记录", tier: "default_auto" },
  { kind: "downstream_followup", label: "保存后自动往下走与下游跟进", hint: "你点保存后自动叫下一步跟进", tier: "default_auto" },
  { kind: "new_fulltext", label: "新全文到了自动补读", hint: "下载好 PDF 后自动记进精读待办箱", tier: "default_auto" },
  { kind: "self_check", label: "交前按核验自查改", hint: "交差前最多自查重改 2 次", tier: "default_auto" },
  { kind: "ask_peer", label: "负责人间问事、告知", hint: "同项目内互相确认细节（上限 4 句）", tier: "default_auto" },
  { kind: "final_rerender", label: "定稿重跑核对与渲染", hint: "仅重跑校验与导出，不自动覆盖主文", tier: "default_auto" },
  // 默认要你点，允许放开（5 项，含 K4）
  { kind: "revise_outline", label: "退回去改大纲", hint: "改结构框架，默认先经你点头", tier: "opt_in" },
  { kind: "revise_draft", label: "退回去改初稿", hint: "重写正文段落，默认先经你点头", tier: "opt_in" },
  { kind: "redo_analysis", label: "重出分析的数和图", hint: "重跑统计或图表脚本，默认先经你点头", tier: "opt_in" },
  { kind: "change_clean_rules", label: "改清洗规则", hint: "修改样本纳入或清洗口径，默认先经你点头", tier: "opt_in" },
  {
    kind: "quota_auto_resume",
    label: "撞额度停了，额度恢复后自动重开",
    hint: "仅在拿到服务商明确恢复时刻时自动续跑；无明确时刻不自动重开",
    tier: "opt_in",
  },
  // 永远要你点（3 项，不能放开）
  { kind: "rerun_experiment", label: "重跑实验", hint: "耗时或有外部代价，永远必须由你批准", tier: "always_ask" },
  { kind: "change_design", label: "改研究设计", hint: "改变课题假设或方法路线，永远必须由你批准", tier: "always_ask" },
  { kind: "other_step", label: "其他步骤改动", hint: "未归类的跨步改动，永远先经你批准", tier: "always_ask" },
];

export const DEFAULT_AUTO_KINDS = DELEGATION_ITEMS.filter((i) => i.tier === "default_auto").map(
  (i) => i.kind,
);

export const ALWAYS_ASK_KINDS = new Set(
  DELEGATION_ITEMS.filter((i) => i.tier === "always_ask").map((i) => i.kind),
);

export const DELEGATION_HARD_CAPS_LINE =
  "硬封顶：单件事最多牵动 4 步 · 本项目每天最多自动发 3 单 · 同项目同时最多 1 件 · 跨项目全局最多 2 件 · 链上负责人再提单必先问你";

/** 专家团右栏展示的「默认能自己办的事」（§25.2，P2 落地后启用） */
export const DEFAULT_TEAM_AUTO_SUMMARY: string[] = [
  "补检文献与补读精读笔记（结果照旧等你评审保存）",
  "你点保存后自动通知下游跟进、新全文到了自动补读",
  "交差前按核验结果自查（最多 2 次）与负责人间轻量问事",
  "改大纲 / 改初稿 / 重做分析 / 重跑实验 / 改设计默认都要先问你，授权清单里随时可改或一键暂停自动",
];

export function recommendedDelegationConfig(): DelegationConfigDto {
  return {
    configured: true,
    paused: false,
    autoAllowed: [...DEFAULT_AUTO_KINDS],
    dismissedPromotions: [],
    cleanApprovals: {},
  };
}

export function classifyOrderKind(targetStepKind: string): string {
  switch (targetStepKind) {
    case "search":
      return "search_lit";
    case "notes":
      return "read_notes";
    case "outline":
      return "revise_outline";
    case "writing":
    case "draft":
      return "revise_draft";
    case "analysis":
      return "redo_analysis";
    case "clean":
      return "change_clean_rules";
    case "final":
      return "final_rerender";
    case "experiment":
      return "rerun_experiment";
    case "design":
      return "change_design";
    default:
      return "other_step";
  }
}

export function orderKindLabel(kind: string): string {
  return DELEGATION_ITEMS.find((i) => i.kind === kind)?.label ?? "其他步骤改动";
}

export function toggleDelegationKind(
  cfg: DelegationConfigDto,
  kind: string,
  allowAuto: boolean,
): DelegationConfigDto {
  if (ALWAYS_ASK_KINDS.has(kind)) {
    return cfg;
  }
  const set = new Set(cfg.autoAllowed.filter((k) => !ALWAYS_ASK_KINDS.has(k)));
  if (allowAuto) {
    set.add(kind);
  } else {
    set.delete(kind);
  }
  return {
    ...cfg,
    configured: true,
    autoAllowed: Array.from(set),
  };
}

/** K4 撞额度恢复重开守卫（拍板第 73 条）：仅在清单已开、未暂停且存在官方 resetsAt 时允许 */
export function canAutoResumeAfterQuota(
  cfg: DelegationConfigDto,
  resetsAt: string | null | undefined,
): boolean {
  return (
    cfg.configured &&
    !cfg.paused &&
    cfg.autoAllowed.includes("quota_auto_resume") &&
    Boolean(resetsAt && resetsAt.trim().length > 0)
  );
}
