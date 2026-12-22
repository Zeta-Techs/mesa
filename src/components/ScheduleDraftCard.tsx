/**
 * 主对话内嵌可编辑定时草案与就地管理卡（T18 / R4，验收 A40）：
 * - 在主对话原地展示并编辑：项目、数据源、关键词、时区、时间与重复规则、带时区下次运行时间、
 *   是否用 AI、连接与模型、预计成本与外部联网风险标识、结果存放位置、暂停方式；
 * - 取消：0 次 `create_schedule` 调用；
 * - 确认：经 `coalesceMainChatActionExecution` 与幂等键双重防重，连点/重复卡严格只建 1 项；
 * - 修改：走 `buildMinimalScheduleUpdatePatch`，仅发送用户实际改动的字段，原样保留未触碰的 `grant` 等授权与筛选字段；
 * - 停用 / 恢复 / 查看历史 / 睡眠漏跑报告确认全部在卡片内原地完成，不跳离主对话。
 */

import { useCallback, useEffect, useMemo, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import {
  AlertTriangle,
  CalendarClock,
  CheckCircle2,
  History,
  Pause,
  Pencil,
  Play,
  ShieldAlert,
} from "lucide-react";
import type { WatchSubscriptionDto } from "../lit-watch";
import {
  coalesceMainChatActionExecution,
  isMesaIssuedActionCard,
  type MainChatActionCardDto,
  type PrepareActionExecutionDto,
} from "../main-chat-actions";
import type { MainChatReceiptInputDto } from "../main-chat-followup";
import {
  buildCreateSchedulePayload,
  buildMinimalScheduleUpdatePatch,
  computeDraftNextRunDisplay,
  deriveScheduleRiskSummary,
  dismissUserScheduleIntent,
  extractUnackedMissedRun,
  formatNextRunWithTimeZone,
  getCreatedScheduleForIdemKey,
  parseKeywordsList,
  rememberCreatedScheduleForIdemKey,
  SCHEDULE_DATA_SOURCES,
  type ScheduleDataSourceId,
  type ScheduleDraftFormState,
  type ScheduleInlineEditValues,
} from "../schedule-draft";
import {
  frequencyLabel,
  hhmm,
  INTERVAL_HOURS,
  SCHEDULE_FREQUENCIES,
  skipReasonText,
} from "../schedule-tasks";
import { useAppStore } from "../store";
import type { Profile, ScheduleDto } from "../types";
import { triggerMainChatFollowupCheck } from "./MainChatReceiptCards";
import {
  compactPrimaryActionClass,
  fieldClass,
  quietActionClass,
  secondaryActionClass,
} from "./PageFrame";

const WEEKDAY_OPTIONS = [
  { value: 1, label: "周一" },
  { value: 2, label: "周二" },
  { value: 3, label: "周三" },
  { value: 4, label: "周四" },
  { value: 5, label: "周五" },
  { value: 6, label: "周六" },
  { value: 7, label: "周日" },
] as const;

export default function ScheduleDraftCard({
  initialDraft,
  actionCard = null,
  now,
  onDismissed,
  onActionCardUpdated,
  onScheduleMutated,
}: {
  initialDraft: ScheduleDraftFormState;
  actionCard?: MainChatActionCardDto | null;
  now?: Date;
  onDismissed?: () => void;
  onActionCardUpdated?: (card: MainChatActionCardDto) => void;
  onScheduleMutated?: (schedule: ScheduleDto) => void;
}) {
  const storeProfiles = useAppStore((s) => s.profiles);
  const [fallbackProfiles, setFallbackProfiles] = useState<Profile[]>([]);
  const profiles = storeProfiles.length > 0 ? storeProfiles : fallbackProfiles;

  useEffect(() => {
    if (storeProfiles.length > 0) return;
    let alive = true;
    void invoke<Profile[] | null>("list_profiles")
      .then((list) => {
        if (alive && Array.isArray(list)) setFallbackProfiles(list);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [storeProfiles.length]);

  const [draft, setDraft] = useState<ScheduleDraftFormState>(initialDraft);
  const [createdSchedule, setCreatedSchedule] = useState<ScheduleDto | null>(() =>
    getCreatedScheduleForIdemKey(initialDraft.idempotencyKey),
  );
  const [busy, setBusy] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [editing, setEditing] = useState(false);
  const [editValues, setEditValues] = useState<ScheduleInlineEditValues | null>(null);
  const [historyOpen, setHistoryOpen] = useState(false);

  const effectiveNow = useMemo(() => now ?? new Date(), [now]);

  const selectedProfile = useMemo(
    () => profiles.find((p) => p.id === (createdSchedule?.profileId ?? draft.profileId)) ?? null,
    [profiles, createdSchedule?.profileId, draft.profileId],
  );

  const nextRunPreview = useMemo(
    () => computeDraftNextRunDisplay(draft, effectiveNow),
    [draft, effectiveNow],
  );

  const riskSummary = useMemo(
    () =>
      deriveScheduleRiskSummary({
        useAi: createdSchedule
          ? !createdSchedule.event || createdSchedule.event.mode === "run"
          : draft.useAi,
        grantNetwork: createdSchedule
          ? (createdSchedule.grant?.network ?? "academic")
          : draft.grantNetwork,
        profileLabel: selectedProfile
          ? `${selectedProfile.name}（${selectedProfile.agent}）`
          : null,
        model: createdSchedule ? (createdSchedule.model ?? null) : draft.model || null,
        budgetUsd: createdSchedule
          ? (createdSchedule.grant?.budgetUsd ?? null)
          : Number.parseFloat(draft.budgetUsdText) || null,
      }),
    [createdSchedule, draft, selectedProfile],
  );

  const refreshManagedSchedule = useCallback(
    async (scheduleId: string) => {
      const all = await invoke<ScheduleDto[] | null>("list_schedules").catch(() => null);
      if (!Array.isArray(all)) return;
      const hit = all.find((s) => s.id === scheduleId);
      if (hit) {
        rememberCreatedScheduleForIdemKey(draft.idempotencyKey, hit);
        setCreatedSchedule(hit);
        onScheduleMutated?.(hit);
      }
    },
    [draft.idempotencyKey, onScheduleMutated],
  );

  const toggleSource = (srcId: ScheduleDataSourceId) => {
    setDraft((prev) => {
      const exists = prev.sources.includes(srcId);
      const next = exists
        ? prev.sources.filter((s) => s !== srcId)
        : [...prev.sources, srcId];
      return {
        ...prev,
        sources: next.length > 0 ? next : [srcId],
      };
    });
  };

  const handleCancelDraft = async () => {
    setErrorMsg(null);
    if (actionCard) {
      await invoke("dismiss_main_chat_action_card", {
        projectRoot: draft.projectRoot,
        cardId: actionCard.cardId,
      }).catch(() => {});
    } else {
      dismissUserScheduleIntent(draft.draftKey);
    }
    onDismissed?.();
  };

  const handleConfirmCreate = async () => {
    const existing = getCreatedScheduleForIdemKey(draft.idempotencyKey);
    if (existing) {
      setCreatedSchedule(existing);
      return;
    }

    await coalesceMainChatActionExecution(draft.idempotencyKey, async () => {
      const already = getCreatedScheduleForIdemKey(draft.idempotencyKey);
      if (already) {
        setCreatedSchedule(already);
        return;
      }

      const payload = buildCreateSchedulePayload(draft);
      if (typeof payload === "string") {
        setErrorMsg(payload);
        return;
      }

      setBusy(true);
      setErrorMsg(null);
      try {
        if (actionCard) {
          const prep = await invoke<PrepareActionExecutionDto>(
            "prepare_main_chat_action_execution",
            {
              projectRoot: draft.projectRoot,
              cardId: actionCard.cardId,
            },
          );
          if (!prep || !isMesaIssuedActionCard(prep.card)) {
            throw new Error("定时草案操作卡校验响应无效");
          }
          if (prep.status === "already_executed") {
            onActionCardUpdated?.(prep.card);
            return;
          }
          if (prep.status !== "ready") {
            onActionCardUpdated?.(prep.card);
            throw new Error(prep.message || prep.card.rejectionGuidance || "该定时草案已过期或无法执行");
          }
        }

        const created = await invoke<ScheduleDto>("create_schedule", {
          input: payload,
        });
        if (!created || typeof created.id !== "string") {
          throw new Error("创建定时计划失败：未返回有效计划标识");
        }

        const keywords = parseKeywordsList(draft.keywordsText);
        if (created.skill === "lit-watch" && keywords.length > 0) {
          const subs: WatchSubscriptionDto[] = keywords.map((kw) => ({
            keyword: kw,
            sources: [...draft.sources],
            note: "",
          }));
          await invoke("save_watch_subscriptions", {
            projectRoot: draft.projectRoot,
            scheduleId: created.id,
            subs,
          }).catch(() => {});
        }

        // 优先从 list_schedules 读回带后端 nextRunAt 的完整记录；桩环境无 nextRunAt 时补齐推算值
        const all = await invoke<ScheduleDto[] | null>("list_schedules").catch(() => null);
        const reloaded = Array.isArray(all) ? all.find((s) => s.id === created.id) : null;
        const fallbackNextIso = nextRunPreview.nextSlot
          ? `${nextRunPreview.nextSlot.getFullYear()}-${String(nextRunPreview.nextSlot.getMonth() + 1).padStart(2, "0")}-${String(nextRunPreview.nextSlot.getDate()).padStart(2, "0")}T${hhmm(nextRunPreview.nextSlot.getHours(), nextRunPreview.nextSlot.getMinutes())}:00`
          : null;
        const finalSchedule: ScheduleDto = {
          ...(reloaded ?? created),
          nextRunAt: (reloaded ?? created).nextRunAt ?? fallbackNextIso,
        };

        rememberCreatedScheduleForIdemKey(draft.idempotencyKey, finalSchedule);
        setCreatedSchedule(finalSchedule);
        onScheduleMutated?.(finalSchedule);

        const summaryLine = `已创建定时计划「${finalSchedule.name}」（${frequencyLabel(
          finalSchedule.frequency,
          finalSchedule.weekday,
          finalSchedule.hour,
          finalSchedule.minute,
          finalSchedule.intervalHours,
        )}，时区 ${draft.timeZone}）`;

        if (actionCard) {
          const updatedCard = await invoke<MainChatActionCardDto>(
            "record_main_chat_action_outcome",
            {
              projectRoot: draft.projectRoot,
              cardId: actionCard.cardId,
              resultSummary: summaryLine,
              recordReceipt: true,
            },
          ).catch(() => null);
          if (updatedCard && isMesaIssuedActionCard(updatedCard)) {
            onActionCardUpdated?.(updatedCard);
          }
        } else {
          const receipt: MainChatReceiptInputDto = {
            idempotencyKey: `schedule-created::${draft.idempotencyKey}`,
            kind: "action_executed",
            taskLabel: finalSchedule.name,
            workspaceName: null,
            worktreePath: null,
            runId: null,
            sourceKind: "action_card",
            sourceRef: finalSchedule.id,
            title: `已创建定时计划：${finalSchedule.name}`,
            summary: summaryLine,
            occurredAt: effectiveNow.toISOString(),
          };
          await invoke("record_main_chat_receipts", {
            projectRoot: draft.projectRoot,
            entries: [receipt],
          }).catch(() => {});
        }
        void triggerMainChatFollowupCheck(draft.projectRoot);
      } catch (err) {
        setErrorMsg(err instanceof Error ? err.message : String(err));
      } finally {
        setBusy(false);
      }
    });
  };

  const beginEditManaged = () => {
    if (!createdSchedule) return;
    setEditValues({
      name: createdSchedule.name,
      frequency: createdSchedule.frequency,
      weekday: createdSchedule.weekday ?? 1,
      intervalHours: createdSchedule.intervalHours ?? 6,
      time: hhmm(createdSchedule.hour, createdSchedule.minute),
    });
    setEditing(true);
    setErrorMsg(null);
  };

  const handleSaveManagedEdit = async () => {
    if (!createdSchedule || !editValues) return;
    const patch = buildMinimalScheduleUpdatePatch(createdSchedule, editValues);
    if (typeof patch === "string") {
      setErrorMsg(patch);
      return;
    }
    if (Object.keys(patch).length === 0) {
      setEditing(false);
      return;
    }
    setBusy(true);
    setErrorMsg(null);
    try {
      const updated = await invoke<ScheduleDto>("update_schedule", {
        id: createdSchedule.id,
        patch,
      });
      const nextSlot = computeDraftNextRunDisplay(
        {
          frequency: updated.frequency,
          weekday: updated.weekday ?? 1,
          intervalHours: updated.intervalHours ?? 6,
          time: hhmm(updated.hour, updated.minute),
          timeZone: draft.timeZone,
        },
        effectiveNow,
      ).nextSlot;
      const fallbackIso =
        updated.enabled && nextSlot
          ? `${nextSlot.getFullYear()}-${String(nextSlot.getMonth() + 1).padStart(2, "0")}-${String(nextSlot.getDate()).padStart(2, "0")}T${hhmm(nextSlot.getHours(), nextSlot.getMinutes())}:00`
          : null;
      const merged: ScheduleDto = {
        ...updated,
        nextRunAt: updated.nextRunAt ?? fallbackIso,
      };
      rememberCreatedScheduleForIdemKey(draft.idempotencyKey, merged);
      setCreatedSchedule(merged);
      onScheduleMutated?.(merged);
      setEditing(false);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleToggleEnabled = async () => {
    if (!createdSchedule) return;
    const nextEnabled = !createdSchedule.enabled;
    setBusy(true);
    setErrorMsg(null);
    try {
      const updated = await invoke<ScheduleDto>("update_schedule", {
        id: createdSchedule.id,
        patch: { enabled: nextEnabled },
      });
      const merged: ScheduleDto = {
        ...updated,
        nextRunAt: nextEnabled ? updated.nextRunAt ?? createdSchedule.nextRunAt : null,
      };
      rememberCreatedScheduleForIdemKey(draft.idempotencyKey, merged);
      setCreatedSchedule(merged);
      onScheduleMutated?.(merged);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleResolveMissed = async (replay: boolean) => {
    if (!createdSchedule) return;
    setBusy(true);
    setErrorMsg(null);
    try {
      await invoke("schedule_missed_resolve", {
        id: createdSchedule.id,
        replay,
      });
      await refreshManagedSchedule(createdSchedule.id);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  // ===== 已创建状态：原地修改、停用/恢复、历史与漏跑报告 =====
  if (createdSchedule) {
    const missedRun = extractUnackedMissedRun(createdSchedule);
    const createdNextDisplay = formatNextRunWithTimeZone(
      createdSchedule.nextRunAt ?? null,
      draft.timeZone,
      createdSchedule.enabled,
    );

    return (
      <div
        data-testid="schedule-draft-card"
        data-schedule-state={createdSchedule.enabled ? "enabled" : "disabled"}
        data-schedule-id={createdSchedule.id}
        className="rounded-lg border border-hairline bg-strip px-3.5 py-3 text-xs"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <span
              className={`inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-micro font-medium ${
                createdSchedule.enabled
                  ? "bg-ok/40 text-ok-text"
                  : "bg-inset text-l3"
              }`}
            >
              <CheckCircle2 size={12} />
              {createdSchedule.enabled ? "定时计划已启用" : "定时计划已停用"}
            </span>
            <span className="font-medium text-l1">{createdSchedule.name}</span>
          </div>
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              disabled={busy}
              data-testid="schedule-managed-edit-toggle"
              onClick={() => (editing ? setEditing(false) : beginEditManaged())}
              className={quietActionClass}
            >
              <Pencil size={12} className="mr-1 inline" />
              {editing ? "取消修改" : "修改"}
            </button>
            <button
              type="button"
              disabled={busy}
              data-testid="schedule-managed-toggle-enabled"
              onClick={() => void handleToggleEnabled()}
              className={secondaryActionClass}
            >
              {createdSchedule.enabled ? (
                <>
                  <Pause size={12} className="mr-1 inline" />
                  停用
                </>
              ) : (
                <>
                  <Play size={12} className="mr-1 inline" />
                  恢复启用
                </>
              )}
            </button>
            <button
              type="button"
              data-testid="schedule-managed-history-toggle"
              onClick={() => {
                const next = !historyOpen;
                setHistoryOpen(next);
                if (next) void refreshManagedSchedule(createdSchedule.id);
              }}
              className={quietActionClass}
            >
              <History size={12} className="mr-1 inline" />
              {historyOpen ? "收起历史" : `历史运行（${createdSchedule.history.length}）`}
            </button>
          </div>
        </div>

        <div className="mt-2 grid grid-cols-1 gap-1.5 text-l2 sm:grid-cols-2">
          <div>
            <span className="text-l4">项目：</span>
            <span>{draft.projectName}</span>
          </div>
          <div data-testid="schedule-created-timezone">
            <span className="text-l4">时区：</span>
            <span>{draft.timeZone}</span>
          </div>
          <div>
            <span className="text-l4">周期：</span>
            <span>
              {frequencyLabel(
                createdSchedule.frequency,
                createdSchedule.weekday,
                createdSchedule.hour,
                createdSchedule.minute,
                createdSchedule.intervalHours,
              )}
            </span>
          </div>
          <div data-testid="schedule-created-next-run">
            <span className="text-l4">下次运行：</span>
            <span className="font-medium text-l1">{createdNextDisplay}</span>
          </div>
          <div className="sm:col-span-2">
            <span className="text-l4">结果存放：</span>
            <span>{draft.resultLocation}</span>
          </div>
        </div>

        <div
          data-testid="schedule-created-risk-badges"
          className="mt-2 flex flex-wrap items-center gap-1.5"
        >
          {riskSummary.badges.map((b) => (
            <span
              key={b.id}
              className={`inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-micro ${
                b.tone === "warn"
                  ? "bg-warn/45 text-warn-text"
                  : b.tone === "info"
                    ? "bg-cta-pill text-cta-pill-text"
                    : "bg-inset text-l3"
              }`}
            >
              {b.tone === "warn" && <ShieldAlert size={11} />}
              {b.label}
            </span>
          ))}
        </div>

        {missedRun && (
          <div
            data-testid="schedule-missed-run-banner"
            className="mt-2.5 flex flex-wrap items-center justify-between gap-2 rounded-md border border-warn-text/30 bg-warn/25 px-2.5 py-2 text-xs text-l1"
          >
            <div className="flex items-start gap-1.5">
              <AlertTriangle size={13} className="mt-0.5 shrink-0 text-warn-text" />
              <span>
                漏跑报告：因{skipReasonText(missedRun.skipReason)}错过了计划时刻，Mesa 未自行补跑收费模型任务。
              </span>
            </div>
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                disabled={busy || !createdSchedule.enabled}
                data-testid="schedule-missed-replay-btn"
                onClick={() => void handleResolveMissed(true)}
                className={compactPrimaryActionClass}
              >
                现在补跑一次
              </button>
              <button
                type="button"
                disabled={busy}
                data-testid="schedule-missed-dismiss-btn"
                onClick={() => void handleResolveMissed(false)}
                className={secondaryActionClass}
              >
                忽略本次漏跑
              </button>
            </div>
          </div>
        )}

        {editing && editValues && (
          <div
            data-testid="schedule-managed-edit-form"
            className="mt-2.5 rounded-md border border-hairline bg-inset/60 p-2.5"
          >
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
              <label className="block">
                <span className="mb-1 block text-micro text-l3">计划名称</span>
                <input
                  data-testid="schedule-edit-name"
                  className={fieldClass}
                  value={editValues.name}
                  onChange={(e) => setEditValues({ ...editValues, name: e.target.value })}
                />
              </label>
              <label className="block">
                <span className="mb-1 block text-micro text-l3">重复规则</span>
                <select
                  data-testid="schedule-edit-frequency"
                  className={fieldClass}
                  value={editValues.frequency}
                  onChange={(e) => setEditValues({ ...editValues, frequency: e.target.value })}
                >
                  {SCHEDULE_FREQUENCIES.map((f) => (
                    <option key={f.id} value={f.id}>
                      {f.label}
                    </option>
                  ))}
                </select>
              </label>
              {editValues.frequency === "weekly" && (
                <label className="block">
                  <span className="mb-1 block text-micro text-l3">星期</span>
                  <select
                    data-testid="schedule-edit-weekday"
                    className={fieldClass}
                    value={editValues.weekday}
                    onChange={(e) =>
                      setEditValues({ ...editValues, weekday: Number(e.target.value) })
                    }
                  >
                    {WEEKDAY_OPTIONS.map((w) => (
                      <option key={w.value} value={w.value}>
                        {w.label}
                      </option>
                    ))}
                  </select>
                </label>
              )}
              {editValues.frequency === "hourly" && (
                <label className="block">
                  <span className="mb-1 block text-micro text-l3">间隔小时</span>
                  <select
                    data-testid="schedule-edit-interval"
                    className={fieldClass}
                    value={editValues.intervalHours}
                    onChange={(e) =>
                      setEditValues({ ...editValues, intervalHours: Number(e.target.value) })
                    }
                  >
                    {INTERVAL_HOURS.map((n) => (
                      <option key={n} value={n}>
                        每 {n} 小时
                      </option>
                    ))}
                  </select>
                </label>
              )}
              {editValues.frequency !== "manual" && (
                <label className="block">
                  <span className="mb-1 block text-micro text-l3">运行时间</span>
                  <input
                    data-testid="schedule-edit-time"
                    type="time"
                    className={fieldClass}
                    value={editValues.time}
                    onChange={(e) => setEditValues({ ...editValues, time: e.target.value })}
                  />
                </label>
              )}
            </div>
            <p className="mt-1.5 text-micro text-l4">
              仅更新你修改的时间或名称；既有联网授权、单次预算、连接与筛选条件保持不变。
            </p>
            <div className="mt-2 flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setEditing(false)}
                className={secondaryActionClass}
              >
                取消
              </button>
              <button
                type="button"
                disabled={busy}
                data-testid="schedule-managed-save-edit"
                onClick={() => void handleSaveManagedEdit()}
                className={compactPrimaryActionClass}
              >
                {busy ? "保存中…" : "保存修改"}
              </button>
            </div>
          </div>
        )}

        {historyOpen && (
          <div
            data-testid="schedule-managed-history-list"
            className="mt-2.5 rounded-md border border-hairline bg-inset/40 px-2.5 py-2"
          >
            <div className="mb-1 font-medium text-l2">最近运行历史</div>
            {createdSchedule.history.length === 0 ? (
              <p className="text-micro text-l4">尚无运行历史记录</p>
            ) : (
              <ul className="space-y-1">
                {createdSchedule.history.slice(0, 6).map((rec, idx) => (
                  <li
                    key={`${rec.at}-${idx}`}
                    data-testid="schedule-history-row"
                    className="flex flex-wrap items-center justify-between gap-2 border-b border-hairline/50 py-1 last:border-b-0"
                  >
                    <span className="min-w-0 flex-1 truncate text-l2">
                      [{rec.status}] {rec.summary || "已完成"}
                    </span>
                    <span className="shrink-0 font-mono text-micro text-l4">{rec.at}</span>
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}

        {errorMsg && (
          <div className="mt-2 rounded-md bg-err/35 px-2.5 py-1.5 text-xs text-err-text">
            {errorMsg}
          </div>
        )}
      </div>
    );
  }

  // ===== 草案编辑与首次确认阶段 =====
  return (
    <div
      data-testid="schedule-draft-card"
      data-schedule-state="draft"
      className="rounded-lg border border-hairline bg-strip px-3.5 py-3 text-xs"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-1.5">
          <span className="inline-flex items-center gap-1 rounded bg-cta-pill px-1.5 py-0.5 text-micro font-medium text-cta-pill-text">
            <CalendarClock size={12} />
            Mesa 定时草案（待你确认后才创建）
          </span>
          <span className="font-medium text-l1">{draft.name}</span>
        </div>
        <span data-testid="schedule-draft-timezone" className="text-micro text-l3">
          时区：{draft.timeZone}
        </span>
      </div>

      <div className="mt-2.5 grid grid-cols-1 gap-2.5 sm:grid-cols-2">
        <div>
          <span className="mb-1 block text-micro text-l3">所属项目</span>
          <div className="rounded-md border border-hairline bg-inset/50 px-2.5 py-1.5 text-l1">
            {draft.projectName}
          </div>
        </div>

        <div>
          <span className="mb-1 block text-micro text-l3">检索数据源</span>
          <div className="flex flex-wrap gap-1.5">
            {SCHEDULE_DATA_SOURCES.map((src) => {
              const checked = draft.sources.includes(src.id);
              return (
                <button
                  key={src.id}
                  type="button"
                  data-testid={`schedule-draft-source-${src.id}`}
                  aria-pressed={checked}
                  onClick={() => toggleSource(src.id)}
                  className={`rounded-md border px-2 py-1 text-micro transition-colors ${
                    checked
                      ? "border-cta-bd bg-cta-pill font-medium text-cta-pill-text"
                      : "border-hairline bg-inset/40 text-l3 hover:text-l1"
                  }`}
                >
                  {src.label}
                </button>
              );
            })}
          </div>
        </div>

        <label className="block sm:col-span-2">
          <span className="mb-1 block text-micro text-l3">关注关键词（逗号分隔）</span>
          <input
            data-testid="schedule-draft-keywords"
            className={fieldClass}
            value={draft.keywordsText}
            onChange={(e) => setDraft({ ...draft, keywordsText: e.target.value })}
            placeholder="例如：HER electrocatalyst, alkaline water splitting"
          />
        </label>

        <label className="block">
          <span className="mb-1 block text-micro text-l3">重复规则</span>
          <select
            data-testid="schedule-draft-frequency"
            className={fieldClass}
            value={draft.frequency}
            onChange={(e) => setDraft({ ...draft, frequency: e.target.value })}
          >
            {SCHEDULE_FREQUENCIES.map((f) => (
              <option key={f.id} value={f.id}>
                {f.label}
              </option>
            ))}
          </select>
        </label>

        <div className="flex gap-2">
          {draft.frequency === "weekly" && (
            <label className="block flex-1">
              <span className="mb-1 block text-micro text-l3">星期</span>
              <select
                data-testid="schedule-draft-weekday"
                className={fieldClass}
                value={draft.weekday}
                onChange={(e) => setDraft({ ...draft, weekday: Number(e.target.value) })}
              >
                {WEEKDAY_OPTIONS.map((w) => (
                  <option key={w.value} value={w.value}>
                    {w.label}
                  </option>
                ))}
              </select>
            </label>
          )}
          {draft.frequency === "hourly" && (
            <label className="block flex-1">
              <span className="mb-1 block text-micro text-l3">间隔</span>
              <select
                data-testid="schedule-draft-interval"
                className={fieldClass}
                value={draft.intervalHours}
                onChange={(e) => setDraft({ ...draft, intervalHours: Number(e.target.value) })}
              >
                {INTERVAL_HOURS.map((n) => (
                  <option key={n} value={n}>
                    每 {n} 小时
                  </option>
                ))}
              </select>
            </label>
          )}
          {draft.frequency !== "manual" && (
            <label className="block flex-1">
              <span className="mb-1 block text-micro text-l3">运行时间</span>
              <input
                data-testid="schedule-draft-time"
                type="time"
                className={fieldClass}
                value={draft.time}
                onChange={(e) => setDraft({ ...draft, time: e.target.value })}
              />
            </label>
          )}
        </div>

        <label className="block">
          <span className="mb-1 block text-micro text-l3">是否使用 AI</span>
          <select
            data-testid="schedule-draft-use-ai"
            className={fieldClass}
            value={draft.useAi ? "ai" : "record_only"}
            onChange={(e) => setDraft({ ...draft, useAi: e.target.value === "ai" })}
          >
            <option value="ai">使用 AI 自动检索与去重筛选</option>
            <option value="record_only">仅记录本地新文件事件（不调模型、不花钱）</option>
          </select>
        </label>

        <label className="block">
          <span className="mb-1 block text-micro text-l3">运行连接与模型</span>
          <div className="flex gap-1.5">
            <select
              data-testid="schedule-draft-profile"
              className={fieldClass}
              disabled={!draft.useAi}
              value={draft.profileId}
              onChange={(e) => setDraft({ ...draft, profileId: e.target.value, model: "" })}
            >
              <option value="">跟随项目默认连接</option>
              {profiles.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}（{p.agent}）
                </option>
              ))}
            </select>
            {draft.profileId && (selectedProfile?.models?.length ?? 0) > 0 && (
              <select
                data-testid="schedule-draft-model"
                className={fieldClass}
                disabled={!draft.useAi}
                value={draft.model}
                onChange={(e) => setDraft({ ...draft, model: e.target.value })}
              >
                <option value="">默认模型</option>
                {(selectedProfile?.models ?? []).map((m: string) => (
                  <option key={m} value={m}>
                    {m}
                  </option>
                ))}
              </select>
            )}
          </div>
        </label>
      </div>

      <div className="mt-2.5 space-y-1 rounded-md border border-hairline bg-inset/45 px-2.5 py-2 text-micro text-l2">
        <div data-testid="schedule-draft-next-run">
          <span className="text-l4">下次运行时间：</span>
          <span className="font-medium text-l1">{nextRunPreview.displayText}</span>
        </div>
        <div data-testid="schedule-draft-cost">
          <span className="text-l4">预计成本：</span>
          <span>{riskSummary.estimatedCostLabel}</span>
        </div>
        <div>
          <span className="text-l4">结果存放位置：</span>
          <span>{draft.resultLocation}</span>
        </div>
        <div>
          <span className="text-l4">暂停方式：</span>
          <span>{draft.pauseHint}</span>
        </div>
      </div>

      <div
        data-testid="schedule-draft-risk-badges"
        className="mt-2 flex flex-wrap items-center gap-1.5"
      >
        {riskSummary.badges.map((b) => (
          <span
            key={b.id}
            className={`inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-micro ${
              b.tone === "warn"
                ? "bg-warn/45 text-warn-text"
                : b.tone === "info"
                  ? "bg-cta-pill text-cta-pill-text"
                  : "bg-inset text-l3"
            }`}
          >
            {b.tone === "warn" && <ShieldAlert size={11} />}
            {b.label}
          </span>
        ))}
      </div>

      {errorMsg && (
        <div className="mt-2 rounded-md bg-err/35 px-2.5 py-1.5 text-xs text-err-text">
          {errorMsg}
        </div>
      )}

      <div className="mt-2.5 flex flex-wrap items-center justify-end gap-2">
        <button
          type="button"
          disabled={busy}
          data-testid="schedule-draft-cancel"
          onClick={() => void handleCancelDraft()}
          className={secondaryActionClass}
        >
          取消（不创建计划）
        </button>
        <button
          type="button"
          disabled={busy}
          data-testid="schedule-draft-confirm"
          onClick={() => void handleConfirmCreate()}
          className={compactPrimaryActionClass}
        >
          {busy ? "正在创建计划…" : "确认创建计划"}
        </button>
      </div>
    </div>
  );
}
