/**
 * 系统级隐私/通知权限统一引导弹层（与 ConfirmDialogHost 同架构，挂在 App 根部一次）：
 * - 任一功能触发麦克风、语音识别、录屏、辅助功能、自动化或系统通知权限缺失时，不再只塞一行红字，
 *   而是弹出清晰的人话引导：实时显示当前权限状态、支持一键申请原生授权或直达对应系统设置页、
 *   切回 Mesa 时自动复检状态，并支持一键重试刚才的操作。
 */
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { invoke } from "@tauri-apps/api/core";
import { isPermissionGranted, requestPermission } from "@tauri-apps/plugin-notification";
import {
  Bell,
  CheckCircle2,
  ExternalLink,
  Info,
  Mic,
  RefreshCw,
  Scan,
  ShieldAlert,
  Terminal,
  X,
} from "lucide-react";
import { IS_MAC, IS_WINDOWS } from "../hotkeys";
import {
  getSystemPermissionMeta,
  permissionStatusPresentation,
  visibleSystemPermissionKinds,
  type SystemPermissionItemDto,
  type SystemPermissionKind,
  type SystemPermissionStatus,
} from "../system-permissions";
import { primaryActionClass, secondaryActionClass } from "./PageFrame";

interface PermissionGuideRequest {
  kind: SystemPermissionKind;
  detail?: string;
  onRetry?: () => void;
}

let activeGuide: PermissionGuideRequest | null = null;
const guideListeners = new Set<() => void>();

function emitGuide() {
  for (const listener of guideListeners) listener();
}

function subscribeGuide(listener: () => void) {
  guideListeners.add(listener);
  return () => {
    guideListeners.delete(listener);
  };
}

export function openSystemPermissionGuide(
  kind: SystemPermissionKind,
  opts?: { detail?: string; onRetry?: () => void },
): void {
  activeGuide = { kind, detail: opts?.detail, onRetry: opts?.onRetry };
  emitGuide();
}

export function closeSystemPermissionGuide(): void {
  if (!activeGuide) return;
  activeGuide = null;
  emitGuide();
}

export function systemPermissionDialogOpen(): boolean {
  return activeGuide !== null;
}

function KindIcon({ kind }: { kind: SystemPermissionKind }) {
  switch (kind) {
    case "microphone":
    case "speech":
      return <Mic size={16} strokeWidth={1.8} aria-hidden="true" />;
    case "screen_recording":
      return <Scan size={16} strokeWidth={1.8} aria-hidden="true" />;
    case "notifications":
      return <Bell size={16} strokeWidth={1.8} aria-hidden="true" />;
    case "automation":
      return <Terminal size={16} strokeWidth={1.8} aria-hidden="true" />;
    case "accessibility":
    default:
      return <ShieldAlert size={16} strokeWidth={1.8} aria-hidden="true" />;
  }
}

export function SystemPermissionDialogHost() {
  const req = useSyncExternalStore(subscribeGuide, () => activeGuide);
  const [item, setItem] = useState<SystemPermissionItemDto | null>(null);
  const [companionItem, setCompanionItem] = useState<SystemPermissionItemDto | null>(null);
  const [checking, setChecking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [actionNote, setActionNote] = useState<string | null>(null);
  const panelRef = useRef<HTMLElement>(null);

  const meta = req ? getSystemPermissionMeta(req.kind, IS_MAC, IS_WINDOWS) : null;
  const companionKind = meta?.companionKind;

  const refreshStatus = useCallback(async () => {
    if (!req) return;
    setChecking(true);
    try {
      if (req.kind === "notifications") {
        let granted = false;
        try {
          granted = await isPermissionGranted();
        } catch {
          granted = false;
        }
        setItem({
          kind: "notifications",
          status: granted ? "granted" : "denied",
          canRequestInApp: !granted,
          canOpenSettings: IS_MAC || IS_WINDOWS,
          note: null,
        });
        setCompanionItem(null);
        return;
      }
      const kinds = companionKind ? [req.kind, companionKind] : [req.kind];
      const rows = await invoke<SystemPermissionItemDto[]>("check_system_permissions", { kinds });
      setItem(rows.find((r) => r.kind === req.kind) ?? null);
      setCompanionItem(companionKind ? (rows.find((r) => r.kind === companionKind) ?? null) : null);
    } catch {
      setItem(null);
      setCompanionItem(null);
    } finally {
      setChecking(false);
    }
  }, [req, companionKind]);

  useEffect(() => {
    if (!req) {
      setItem(null);
      setCompanionItem(null);
      setActionNote(null);
      return;
    }
    setActionNote(null);
    void refreshStatus();
    // 从系统设置切回 Mesa 窗口时自动复检权限状态，免得用户手动点刷新
    const onFocus = () => {
      void refreshStatus();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        closeSystemPermissionGuide();
      }
    };
    window.addEventListener("focus", onFocus);
    window.addEventListener("keydown", onKey, true);
    requestAnimationFrame(() => panelRef.current?.focus());
    return () => {
      window.removeEventListener("focus", onFocus);
      window.removeEventListener("keydown", onKey, true);
    };
  }, [req, refreshStatus]);

  if (!req || !meta) return null;

  const status: SystemPermissionStatus = item?.status ?? "denied";
  const badge = permissionStatusPresentation(status);
  const companionGranted = !companionKind || companionItem?.status === "granted";
  const isReady = (status === "granted" || status === "not_needed") && companionGranted;

  async function handlePrimaryAction() {
    if (!req || !meta || busy) return;
    setBusy(true);
    setActionNote(null);
    try {
      if (req.kind === "notifications") {
        const res = await requestPermission().catch(() => "denied");
        if (res === "granted") {
          setActionNote("通知权限已开启。");
          await refreshStatus();
          return;
        }
        await invoke<boolean>("open_system_permission_settings", { kind: "notifications" });
        setActionNote("已为你打开系统通知设置，开启后切回 Mesa 会自动更新状态。");
        return;
      }
      if (item?.canRequestInApp) {
        const res = await invoke<{
          status: SystemPermissionStatus;
          prompted: boolean;
          openedSettings: boolean;
        }>("request_system_permission", { kind: req.kind });
        await refreshStatus();
        if (res.status === "granted") {
          setActionNote("系统已允许此权限。");
        } else if (res.openedSettings) {
          setActionNote("已为你打开系统设置，打开开关后切回 Mesa 会自动更新状态。");
        } else if (res.prompted) {
          setActionNote("若刚才没有弹出系统授权框，可直接点「打开系统设置」手动开启。");
        }
        return;
      }
      const opened = await invoke<boolean>("open_system_permission_settings", { kind: req.kind });
      setActionNote(
        opened
          ? "已为你打开系统设置，开启开关后切回 Mesa 会自动刷新状态。"
          : `请手动前往「${meta.settingsPath}」开启权限。`,
      );
    } catch (err) {
      setActionNote(String(err));
    } finally {
      setBusy(false);
    }
  }

  async function handleOpenSettings(targetKind: SystemPermissionKind) {
    if (busy) return;
    setBusy(true);
    setActionNote(null);
    try {
      const opened = await invoke<boolean>("open_system_permission_settings", { kind: targetKind });
      setActionNote(
        opened
          ? "已打开对应系统设置页，开启后切回 Mesa 会自动复检。"
          : `请手动前往「${getSystemPermissionMeta(targetKind, IS_MAC, IS_WINDOWS).settingsPath}」开启。`,
      );
    } catch (err) {
      setActionNote(String(err));
    } finally {
      setBusy(false);
    }
  }

  function handleRetry() {
    const fn = req?.onRetry;
    closeSystemPermissionGuide();
    fn?.();
  }

  return (
    <div
      className="ccode-modal-backdrop fixed inset-0 z-70 flex items-center justify-center bg-black/40 p-6 ccode-fade"
      onClick={closeSystemPermissionGuide}
    >
      <section
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="ccode-sys-perm-title"
        tabIndex={-1}
        onClick={(e) => e.stopPropagation()}
        className="ccode-modal-panel flex max-h-full w-full max-w-[30rem] flex-col rounded-xl border border-hairline ccode-float-surface p-5 outline-none"
      >
        <div className="flex items-start gap-3">
          <span
            className={`mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-lg ${
              isReady
                ? "bg-ok-text/12 text-ok-text"
                : "bg-warn/15 text-warn-text"
            }`}
          >
            {isReady ? (
              <CheckCircle2 size={16} strokeWidth={1.8} aria-hidden="true" />
            ) : (
              <KindIcon kind={req.kind} />
            )}
          </span>
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2">
              <h2 id="ccode-sys-perm-title" className="text-sm font-semibold leading-6 text-l1">
                {meta.title}
              </h2>
              <span
                className={`rounded-full px-2 py-0.5 text-micro font-medium ${
                  badge.tone === "ok"
                    ? "bg-ok-text/12 text-ok-text"
                    : badge.tone === "warn"
                      ? "bg-warn/15 text-warn-text"
                      : "bg-inset text-l3"
                }`}
              >
                {badge.label}
              </span>
            </div>
            <p className="mt-1 text-xs leading-5 text-l2">{meta.purpose}</p>
          </div>
          <button
            type="button"
            onClick={closeSystemPermissionGuide}
            aria-label="关闭权限引导"
            className="flex size-6 shrink-0 items-center justify-center rounded-md text-l4 transition-colors hover:bg-hover hover:text-l1"
          >
            <X size={14} strokeWidth={1.8} aria-hidden="true" />
          </button>
        </div>

        <div className="mt-3.5 space-y-2.5 overflow-y-auto text-xs leading-5 text-l2">
          <div className="rounded-lg border border-hairline bg-inset/50 px-3 py-2.5">
            <div className="flex items-center justify-between gap-2 text-micro text-l3">
              <span className="font-medium text-l2">{meta.settingsPath}</span>
              <button
                type="button"
                disabled={checking}
                onClick={() => void refreshStatus()}
                className="inline-flex items-center gap-1 rounded-sm px-1.5 py-0.5 text-micro text-l3 transition-colors hover:bg-hover hover:text-l1 disabled:opacity-50"
              >
                <RefreshCw
                  size={11}
                  strokeWidth={1.8}
                  aria-hidden="true"
                  className={checking ? "animate-spin" : undefined}
                />
                重新检查
              </button>
            </div>
            <ol className="mt-1.5 space-y-1 pl-4 text-xs text-l2 list-decimal">
              {meta.steps.map((step, i) => (
                <li key={i}>{step}</li>
              ))}
            </ol>
            {companionKind && companionItem && (
              <div className="mt-2 flex items-center justify-between gap-2 border-t border-hairline/70 pt-2 text-micro">
                <span className="text-l3">
                  关联项：{getSystemPermissionMeta(companionKind, IS_MAC, IS_WINDOWS).shortLabel}
                  {" · "}
                  <span
                    className={
                      companionItem.status === "granted" ? "text-ok-text" : "text-warn-text"
                    }
                  >
                    {permissionStatusPresentation(companionItem.status).label}
                  </span>
                </span>
                {meta.companionButtonLabel && (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void handleOpenSettings(companionKind)}
                    className="inline-flex items-center gap-1 text-micro font-medium text-l2 underline-offset-2 hover:text-l1 hover:underline disabled:opacity-50"
                  >
                    {meta.companionButtonLabel}
                    <ExternalLink size={10} strokeWidth={1.8} aria-hidden="true" />
                  </button>
                )}
              </div>
            )}
          </div>

          {item?.note && (
            <p className="flex items-start gap-2 rounded-lg bg-warn/10 px-3 py-2 text-xs text-warn-text">
              <Info size={13} strokeWidth={1.8} className="mt-0.5 shrink-0" aria-hidden="true" />
              <span>{item.note}</span>
            </p>
          )}

          {meta.restartHint && !isReady && (
            <p className="flex items-start gap-2 rounded-lg bg-hover px-3 py-2 text-xs text-l2">
              <Info size={13} strokeWidth={1.8} className="mt-0.5 shrink-0 text-l3" aria-hidden="true" />
              <span>{meta.restartHint}</span>
            </p>
          )}

          {meta.fallbackTip && (
            <p className="flex items-start gap-2 rounded-lg bg-hover/70 px-3 py-2 text-xs text-l3">
              <Info size={13} strokeWidth={1.8} className="mt-0.5 shrink-0 text-l4" aria-hidden="true" />
              <span>{meta.fallbackTip}</span>
            </p>
          )}

          {req.detail && (
            <p className="px-0.5 text-micro text-l4">触发提示：{req.detail}</p>
          )}

          {actionNote && (
            <p className="px-0.5 text-xs text-l2">{actionNote}</p>
          )}
        </div>

        <div className="mt-4 flex flex-wrap items-center justify-end gap-2">
          <button
            type="button"
            onClick={closeSystemPermissionGuide}
            className={secondaryActionClass}
          >
            稍后再说
          </button>
          {item?.canRequestInApp && item.canOpenSettings && !isReady && (
            <button
              type="button"
              disabled={busy}
              onClick={() => void handleOpenSettings(req.kind)}
              className={`${secondaryActionClass} inline-flex items-center gap-1.5`}
            >
              打开系统设置
              <ExternalLink size={12} strokeWidth={1.8} aria-hidden="true" />
            </button>
          )}
          {!isReady ? (
            <button
              type="button"
              disabled={busy}
              onClick={() => void handlePrimaryAction()}
              className={`${primaryActionClass} inline-flex items-center gap-1.5`}
            >
              {item?.canRequestInApp ? "立即申请权限" : "前往系统设置"}
              {!item?.canRequestInApp && (
                <ExternalLink size={12} strokeWidth={1.8} aria-hidden="true" />
              )}
            </button>
          ) : null}
          {req.onRetry && (
            <button
              type="button"
              onClick={handleRetry}
              className={isReady ? primaryActionClass : secondaryActionClass}
            >
              {isReady ? "立即重试" : "我已开启，重试"}
            </button>
          )}
        </div>
      </section>
    </div>
  );
}

/**
 * 设置页「通用 → 系统权限」集中状态卡：
 * 集中展示麦克风、语音识别、录屏、辅助功能、自动化与系统通知的当前授权状态，
 * 点任一项可直达权限引导弹层或对应系统设置页，切回 Mesa 自动复检。
 */
export function SystemPermissionsPanel() {
  const kinds = visibleSystemPermissionKinds(IS_MAC, IS_WINDOWS);
  const [items, setItems] = useState<Record<string, SystemPermissionItemDto>>({});
  const [loading, setLoading] = useState(false);

  const loadAll = useCallback(async () => {
    setLoading(true);
    try {
      const nonNotif = kinds.filter((k) => k !== "notifications");
      const [rows, notifOk] = await Promise.all([
        nonNotif.length > 0
          ? invoke<SystemPermissionItemDto[]>("check_system_permissions", {
              kinds: nonNotif,
            }).catch(() => [] as SystemPermissionItemDto[])
          : Promise.resolve([] as SystemPermissionItemDto[]),
        isPermissionGranted().catch(() => false),
      ]);
      const next: Record<string, SystemPermissionItemDto> = {};
      for (const r of rows) next[r.kind] = r;
      next.notifications = {
        kind: "notifications",
        status: notifOk ? "granted" : "denied",
        canRequestInApp: !notifOk,
        canOpenSettings: IS_MAC || IS_WINDOWS,
        note: null,
      };
      setItems(next);
    } finally {
      setLoading(false);
    }
    // kinds 由常量 IS_MAC / IS_WINDOWS 决定
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    void loadAll();
    const onFocus = () => void loadAll();
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [loadAll]);

  return (
    <div className="mt-2 rounded-lg border border-hairline bg-inset/35 px-3 py-2.5">
      <div className="mb-2 flex items-center justify-between gap-2">
        <p className="text-micro text-l3">
          语音口述、随手抓屏、外部终端与通知需要系统放行，切回 Mesa 会自动更新状态。
        </p>
        <button
          type="button"
          disabled={loading}
          onClick={() => void loadAll()}
          className="inline-flex shrink-0 items-center gap-1 rounded-md px-2 py-1 text-micro text-l3 transition-colors hover:bg-hover hover:text-l1 disabled:opacity-50"
        >
          <RefreshCw
            size={11}
            strokeWidth={1.8}
            aria-hidden="true"
            className={loading ? "animate-spin" : undefined}
          />
          刷新状态
        </button>
      </div>
      <div className="divide-y divide-hairline/70">
        {kinds.map((kind) => {
          const meta = getSystemPermissionMeta(kind, IS_MAC, IS_WINDOWS);
          const item = items[kind];
          const status: SystemPermissionStatus = item?.status ?? "on_demand";
          const badge = permissionStatusPresentation(status);
          const ready = status === "granted" || status === "not_needed";
          return (
            <div key={kind} className="flex items-center justify-between gap-3 py-2 first:pt-1 last:pb-0.5">
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-2">
                  <span className="text-xs font-medium text-l1">{meta.shortLabel}</span>
                  <span
                    className={`rounded-full px-1.5 py-px text-micro ${
                      badge.tone === "ok"
                        ? "bg-ok-text/12 text-ok-text"
                        : badge.tone === "warn"
                          ? "bg-warn/15 text-warn-text"
                          : "bg-inset text-l3"
                    }`}
                  >
                    {badge.label}
                  </span>
                </div>
                <p className="mt-0.5 truncate text-micro text-l4" title={meta.purpose}>
                  {meta.purpose}
                </p>
              </div>
              <button
                type="button"
                onClick={() => openSystemPermissionGuide(kind)}
                className="inline-flex h-7 shrink-0 items-center gap-1 rounded-md border border-field bg-canvas px-2.5 text-micro font-medium text-l2 transition-colors hover:bg-hover hover:text-l1"
              >
                {ready ? "查看设置" : "去开启"}
                <ExternalLink size={11} strokeWidth={1.8} aria-hidden="true" />
              </button>
            </div>
          );
        })}
      </div>
    </div>
  );
}
