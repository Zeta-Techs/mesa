/**
 * 独立会审与多模型复核回原消息路由、单席精确追问、收件人歧义防广播与局部采纳目标草稿 CAS 校验
 * （R52，验收 V52A / V52B，关闭 M06 / M07，夹具 I14–I17）：
 * - 结果卡与回执严格绑定 `(projectId, projectKey, originConversationId, reviewId)`：切到另一项目（含同名项目）时，
 *   所有席位回复与重复事件仅更新原项目 `originConversationId`（如 `main-7`）那 1 张关联卡并只新增 1 次未读回执，
 *   当前查看的另一项目无正文注入、无自动提交（`I14`、`V52A`）；
 * - 单席追问、全体讨论、显式汇总、带回输入框草稿与正式写回任务书严格分离：
 *   1. 定向只问第二席时仅向第二席发出 1 次请求（`extraExpertCalls === 1`），首席零收件、首席未发草稿原样保留，
 *      并显式给出后续跨轮共享边界说明（`I15`）；
 *   2. 存在同名顾问、未解析 `@` 或「请原来那位看一下」等单数指代歧义时，只询问需要哪一位，绝不隐式向全员广播
 *      （`extraExpertCalls === 0`，`I16`），且繁忙期排队按显式收件人分批隔离不串人（`V52B`）；
 *   3. 局部采纳意见写入目标草稿前复查基准版本：若目标草稿读取失败、已删除或已在外部由 `v1` 更新至 `v2`，
 *      完整保留 `v2` 与用户所选意见并提示比较差异，零正式文件覆写、零自动付费总结调用（`I17`、`V52B`）。
 */

import { pathKey } from "./path-utils.ts";

export interface BoundReviewCardTarget {
  projectId: string;
  projectName: string;
  projectRoot: string;
  originConversationId: string;
  reviewId: string;
  isWindows?: boolean;
}

export interface BoundReviewCardSnapshot {
  cardKey: string;
  projectId: string;
  projectName: string;
  projectRoot: string;
  originConversationId: string;
  reviewId: string;
  repliesBySeat: Record<string, string>;
  unreadReceiptCount: number;
  completedNotified: boolean;
}

export interface ActiveWorkspaceView {
  projectId: string;
  projectName: string;
  projectRoot: string;
  conversationId: string;
  draftText: string;
  autoSubmittedCount: number;
  injectedTextCount: number;
}

/**
 * 原会话严格绑定回传路由器（I14 / V52A）：
 * 即使两个不同项目的展示名称完全相同（如均为 `"HER"`），仍按 `projectId + pathKey(projectRoot) + originConversationId`
 * 唯一投递到原会话单张卡片，重复事件幂等去重，且绝不改动用户当前正在查看的其他项目会话或触发自动提交。
 */
export class ReviewOriginReturnRouter {
  private readonly cards = new Map<string, BoundReviewCardSnapshot>();
  private readonly seenReplyKeys = new Set<string>();
  private activeView: ActiveWorkspaceView | null = null;

  private makeCardKey(target: {
    projectId: string;
    projectRoot: string;
    originConversationId: string;
    reviewId: string;
    isWindows?: boolean;
  }): string {
    return `${target.projectId.trim()}::${pathKey(target.projectRoot, Boolean(target.isWindows))}::${target.originConversationId.trim()}::${target.reviewId.trim()}`;
  }

  registerOriginCard(
    target: BoundReviewCardTarget,
    expectedSeatIds: readonly string[],
  ): BoundReviewCardSnapshot {
    const cardKey = this.makeCardKey(target);
    const snap: BoundReviewCardSnapshot = {
      cardKey,
      projectId: target.projectId.trim(),
      projectName: target.projectName,
      projectRoot: target.projectRoot,
      originConversationId: target.originConversationId.trim(),
      reviewId: target.reviewId.trim(),
      repliesBySeat: Object.fromEntries(expectedSeatIds.map((id) => [id, ""])),
      unreadReceiptCount: 0,
      completedNotified: false,
    };
    this.cards.set(cardKey, snap);
    return { ...snap, repliesBySeat: { ...snap.repliesBySeat } };
  }

  switchActiveView(view: ActiveWorkspaceView): void {
    this.activeView = { ...view };
  }

  deliverSeatReplyEvent(event: {
    projectId: string;
    projectRoot: string;
    originConversationId: string;
    reviewId: string;
    seatId: string;
    eventId: string;
    replyText: string;
    isWindows?: boolean;
  }): {
    applied: boolean;
    duplicateIgnored: boolean;
    targetConversationId: string | null;
    activeViewTouched: false;
    formalWrites: 0;
  } {
    const cardKey = this.makeCardKey(event);
    const card = this.cards.get(cardKey);
    if (!card) {
      return {
        applied: false,
        duplicateIgnored: false,
        targetConversationId: null,
        activeViewTouched: false,
        formalWrites: 0,
      };
    }

    const dedupeKey = `${cardKey}::${event.seatId}::${event.eventId}`;
    const alreadyHasSeatText = Boolean(card.repliesBySeat[event.seatId]?.trim());
    if (this.seenReplyKeys.has(dedupeKey) || alreadyHasSeatText) {
      return {
        applied: false,
        duplicateIgnored: true,
        targetConversationId: card.originConversationId,
        activeViewTouched: false,
        formalWrites: 0,
      };
    }

    this.seenReplyKeys.add(dedupeKey);
    card.repliesBySeat[event.seatId] = event.replyText.trim();

    const allSeatsAnswered = Object.values(card.repliesBySeat).every((t) => t.trim().length > 0);
    const isViewingOriginConversation =
      this.activeView !== null &&
      this.activeView.projectId === card.projectId &&
      pathKey(this.activeView.projectRoot, Boolean(event.isWindows)) ===
        pathKey(card.projectRoot, Boolean(event.isWindows)) &&
      this.activeView.conversationId === card.originConversationId;

    if (allSeatsAnswered && !card.completedNotified) {
      card.completedNotified = true;
      if (!isViewingOriginConversation) {
        card.unreadReceiptCount += 1;
      }
    }

    return {
      applied: true,
      duplicateIgnored: false,
      targetConversationId: card.originConversationId,
      activeViewTouched: false,
      formalWrites: 0,
    };
  }

  getCardSnapshot(target: {
    projectId: string;
    projectRoot: string;
    originConversationId: string;
    reviewId: string;
    isWindows?: boolean;
  }): BoundReviewCardSnapshot | null {
    const hit = this.cards.get(this.makeCardKey(target));
    return hit ? { ...hit, repliesBySeat: { ...hit.repliesBySeat } } : null;
  }

  getActiveView(): ActiveWorkspaceView | null {
    return this.activeView ? { ...this.activeView } : null;
  }

  listCardsForProject(projectId: string): BoundReviewCardSnapshot[] {
    const out: BoundReviewCardSnapshot[] = [];
    for (const c of this.cards.values()) {
      if (c.projectId === projectId) {
        out.push({ ...c, repliesBySeat: { ...c.repliesBySeat } });
      }
    }
    return out;
  }
}

export function createReviewOriginReturnRouter(): ReviewOriginReturnRouter {
  return new ReviewOriginReturnRouter();
}

export interface ReviewSeatDescriptor {
  id: string;
  name: string;
  model?: string;
}

const AMBIGUOUS_SINGULAR_RE =
  /(原来那位|刚才那位|那位顾问|那位专家|原来那家|刚才那家|上一位)/;
const ALL_WORDS_LOWER = ["所有人", "大家", "全体", "all", "everyone"];

export type FollowupRouteResolution =
  | {
      ok: true;
      mode: "single_seat" | "selected_seats" | "all_seats";
      recipientIds: string[];
      extraExpertCalls: number;
      formalWrites: 0;
      sharingBoundaryNotice: string;
    }
  | {
      ok: false;
      code: "duplicate_advisor_name" | "unresolved_mention" | "ambiguous_pronoun" | "empty_target";
      extraExpertCalls: 0;
      formalWrites: 0;
      candidateSeats: ReviewSeatDescriptor[];
      promptMessage: string;
    };

/**
 * 解析研讨/会审追问的目标席位与后续共享边界（I15 / I16 / V52A / V52B）：
 * - 单席追问仅向所选席位发出 1 次请求，且显式标明后续交叉轮共享边界；
 * - 同名顾问、未解析 `@` 或「请原来那位看一下」指代不明时只提示选择具体哪一位，绝不退化为全员广播。
 */
export function resolveTargetedFollowupPlan(input: {
  text: string;
  seats: readonly ReviewSeatDescriptor[];
  explicitRecipientIds?: readonly string[] | null;
}): FollowupRouteResolution {
  const seats = input.seats;
  if (seats.length === 0) {
    return {
      ok: false,
      code: "empty_target",
      extraExpertCalls: 0,
      formalWrites: 0,
      candidateSeats: [],
      promptMessage: "当前没有可追问的评审席位",
    };
  }

  if (input.explicitRecipientIds && input.explicitRecipientIds.length > 0) {
    const resolved: ReviewSeatDescriptor[] = [];
    for (const rawId of input.explicitRecipientIds) {
      const hit = seats.find((s) => s.id === rawId.trim());
      if (!hit) {
        return {
          ok: false,
          code: "unresolved_mention",
          extraExpertCalls: 0,
          formalWrites: 0,
          candidateSeats: [...seats],
          promptMessage: `找不到指定席位「${rawId}」，请重新点选追问对象（未向全员广播）`,
        };
      }
      if (!resolved.some((r) => r.id === hit.id)) {
        resolved.push(hit);
      }
    }
    const mode =
      resolved.length === 1
        ? "single_seat"
        : resolved.length === seats.length
          ? "all_seats"
          : "selected_seats";
    const names = resolved.map((r) => `「${r.name}」`).join("、");
    return {
      ok: true,
      mode,
      recipientIds: resolved.map((r) => r.id),
      extraExpertCalls: resolved.length,
      formalWrites: 0,
      sharingBoundaryNotice:
        mode === "all_seats"
          ? "本次发言将同时发送给全体参审席位，各席均可看到本条追问。"
          : `本次追问仅发送给${names}（其他席位本次不收件）；若后续你显式开启全员交叉轮或汇总，本轮问答才会进入共享记录。`,
    };
  }

  const text = input.text.trim();
  const sorted = [...seats].sort((a, b) => b.name.length - a.name.length);

  if (text.includes("@")) {
    const recipients: ReviewSeatDescriptor[] = [];
    let idx = text.indexOf("@");
    while (idx !== -1) {
      const rest = text.slice(idx + 1);
      const restLower = rest.toLowerCase();
      if (ALL_WORDS_LOWER.some((w) => restLower.startsWith(w))) {
        for (const s of seats) {
          if (!recipients.some((r) => r.id === s.id)) recipients.push(s);
        }
      } else {
        const hit = sorted.find(
          (s) => s.name.trim().length > 0 && restLower.startsWith(s.name.toLowerCase()),
        );
        if (!hit) {
          return {
            ok: false,
            code: "unresolved_mention",
            extraExpertCalls: 0,
            formalWrites: 0,
            candidateSeats: [...seats],
            promptMessage: "未能识别 @ 指定的顾问名称，请点选具体席位后再发送（不会向全员广播）",
          };
        }
        const sameName = seats.filter((s) => s.name.toLowerCase() === hit.name.toLowerCase());
        if (sameName.length > 1) {
          return {
            ok: false,
            code: "duplicate_advisor_name",
            extraExpertCalls: 0,
            formalWrites: 0,
            candidateSeats: sameName,
            promptMessage: `存在 ${sameName.length} 位同名顾问「${hit.name}」，请明确点选需要哪一位（不会向全员广播）`,
          };
        }
        if (!recipients.some((r) => r.id === hit.id)) {
          recipients.push(hit);
        }
      }
      idx = text.indexOf("@", idx + 1);
    }

    const mode =
      recipients.length === 1
        ? "single_seat"
        : recipients.length === seats.length
          ? "all_seats"
          : "selected_seats";
    return {
      ok: true,
      mode,
      recipientIds: recipients.map((r) => r.id),
      extraExpertCalls: recipients.length,
      formalWrites: 0,
      sharingBoundaryNotice:
        mode === "all_seats"
          ? "本次发言将发送给全体参审席位。"
          : `本次追问仅发送给${recipients.map((r) => `「${r.name}」`).join("、")}；后续仅在你开启交叉讨论或汇总时才会跨席共享。`,
    };
  }

  if (seats.length >= 2) {
    const seenNames = new Map<string, ReviewSeatDescriptor[]>();
    for (const s of seats) {
      const k = s.name.trim().toLowerCase();
      const arr = seenNames.get(k) ?? [];
      arr.push(s);
      seenNames.set(k, arr);
    }
    const duplicateGroup = [...seenNames.values()].find((g) => g.length > 1);
    if (duplicateGroup) {
      return {
        ok: false,
        code: "duplicate_advisor_name",
        extraExpertCalls: 0,
        formalWrites: 0,
        candidateSeats: duplicateGroup,
        promptMessage: `当前有 ${duplicateGroup.length} 位同名顾问「${duplicateGroup[0]!.name}」，请先明确选择需要哪一位，未向全员广播`,
      };
    }
    if (AMBIGUOUS_SINGULAR_RE.test(text)) {
      return {
        ok: false,
        code: "ambiguous_pronoun",
        extraExpertCalls: 0,
        formalWrites: 0,
        candidateSeats: [...seats],
        promptMessage: "未指明「原来那位」具体是哪一席，请点选需要追问的席位后再发送，未向全员广播",
      };
    }
  }

  return {
    ok: true,
    mode: "all_seats",
    recipientIds: seats.map((s) => s.id),
    extraExpertCalls: seats.length,
    formalWrites: 0,
    sharingBoundaryNotice: "本次发言将发送给全体参审席位，各席均可看到本条消息。",
  };
}

/**
 * 按追问对象隔离未发草稿与繁忙排队（I15 / V52B）：
 * 编辑给第一席的草稿同时只向第二席发送追问时，第一席未收件且第一席未发草稿完整保留；
 * 繁忙期入队按收件人集合严格分批，绝不把不同收件人合并进同一批次串人。
 */
export class PerSeatFollowupDraftBook {
  private readonly drafts = new Map<string, string>();
  private readonly busyBatches: { recipientIds: string[]; text: string }[] = [];

  private keyOf(recipientKey: string): string {
    return recipientKey.trim() || "__all__";
  }

  setDraft(recipientKey: string, text: string): void {
    this.drafts.set(this.keyOf(recipientKey), text);
  }

  getDraft(recipientKey: string): string {
    return this.drafts.get(this.keyOf(recipientKey)) ?? "";
  }

  sendForRecipient(input: {
    recipientKey: string;
    seats: readonly ReviewSeatDescriptor[];
    explicitRecipientIds?: readonly string[] | null;
    busy?: boolean;
  }): FollowupRouteResolution & { queuedSeparately?: boolean } {
    const k = this.keyOf(input.recipientKey);
    const text = (this.drafts.get(k) ?? "").trim();
    const plan = resolveTargetedFollowupPlan({
      text,
      seats: input.seats,
      explicitRecipientIds: input.explicitRecipientIds,
    });
    if (!plan.ok) {
      return plan;
    }
    // 仅清空当前发送成功的那个收件人草稿，其余席位未发草稿原样保留（I15）
    this.drafts.set(k, "");
    if (input.busy) {
      const prev = this.busyBatches[this.busyBatches.length - 1];
      const sameRecipients =
        prev !== undefined &&
        prev.recipientIds.length === plan.recipientIds.length &&
        prev.recipientIds.every((id, i) => id === plan.recipientIds[i]);
      if (sameRecipients && prev) {
        prev.text = `${prev.text}\n${text}`;
      } else {
        this.busyBatches.push({ recipientIds: [...plan.recipientIds], text });
      }
      return { ...plan, queuedSeparately: !sameRecipients };
    }
    return plan;
  }

  drainBusyBatches(): { recipientIds: string[]; text: string }[] {
    const out = this.busyBatches.map((b) => ({
      recipientIds: [...b.recipientIds],
      text: b.text,
    }));
    this.busyBatches.length = 0;
    return out;
  }
}

export function createPerSeatFollowupDraftBook(): PerSeatFollowupDraftBook {
  return new PerSeatFollowupDraftBook();
}

export interface TargetDraftReadSnapshot {
  ok: boolean;
  exists: boolean;
  revision: string | null;
  text: string | null;
  error?: string | null;
}

export type LocalDraftAdoptVerdict =
  | {
      allowed: true;
      nextRevisionBasis: string | null;
      selectedOpinionIds: string[];
      extraExpertCalls: 0;
      formalWrites: 1;
    }
  | {
      allowed: false;
      code: "draft_read_failed" | "draft_deleted" | "draft_version_changed";
      preservedCurrentText: string | null;
      preservedCurrentRevision: string | null;
      preservedSelectedOpinionIds: string[];
      extraExpertCalls: 0;
      formalWrites: 0;
      message: string;
    };

/**
 * 局部采纳意见写入目标草稿前的基准版本 CAS 核验（I17 / V52B）：
 * - 目标草稿读取失败、在外部被删除或版本已由 `v1` 更新为 `v2` 时，硬阻断覆盖（`formalWrites === 0`），
 *   保留当前 `v2` 内容与用户已选中的意见编号并提示比较差异，且绝不自动启动额外付费总结（`extraExpertCalls === 0`）。
 */
export function verifyTargetDraftBeforeLocalAdopt(input: {
  baselineExisted: boolean;
  baselineRevision: string | null;
  currentRead: TargetDraftReadSnapshot;
  selectedOpinionIds: readonly string[];
}): LocalDraftAdoptVerdict {
  const preservedSelected = [...input.selectedOpinionIds];
  if (!input.currentRead.ok) {
    return {
      allowed: false,
      code: "draft_read_failed",
      preservedCurrentText: input.currentRead.text,
      preservedCurrentRevision: input.currentRead.revision,
      preservedSelectedOpinionIds: preservedSelected,
      extraExpertCalls: 0,
      formalWrites: 0,
      message: `读取目标草稿失败（${input.currentRead.error || "未知 IO 错误"}），已保留当前草稿与所选意见，未执行写入`,
    };
  }
  if (input.baselineExisted && (!input.currentRead.exists || input.currentRead.text === null)) {
    return {
      allowed: false,
      code: "draft_deleted",
      preservedCurrentText: null,
      preservedCurrentRevision: null,
      preservedSelectedOpinionIds: preservedSelected,
      extraExpertCalls: 0,
      formalWrites: 0,
      message: "目标草稿已在外部被移除，未当作空白覆盖，已保留你勾选的意见供核对",
    };
  }
  const baseRev = input.baselineRevision?.trim() || null;
  const curRev = input.currentRead.revision?.trim() || null;
  if (baseRev !== curRev) {
    return {
      allowed: false,
      code: "draft_version_changed",
      preservedCurrentText: input.currentRead.text,
      preservedCurrentRevision: curRev,
      preservedSelectedOpinionIds: preservedSelected,
      extraExpertCalls: 0,
      formalWrites: 0,
      message: `目标草稿已由 ${baseRev ?? "空"} 更新为 ${curRev ?? "新版本"}，已保留最新草稿与你勾选的意见，请先比较差异后再确认写入`,
    };
  }
  return {
    allowed: true,
    nextRevisionBasis: curRev,
    selectedOpinionIds: preservedSelected,
    extraExpertCalls: 0,
    formalWrites: 1,
  };
}
