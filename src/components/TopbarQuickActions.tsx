import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import {
  ArrowDown,
  ArrowUp,
  Check,
  Command,
  FolderKanban,
  MessageCircleQuestion,
  MessageSquareText,
  Moon,
  PanelLeftClose,
  PanelLeftOpen,
  Settings,
  Smartphone,
  Sun,
  type LucideIcon,
} from "lucide-react";
import { useAppStore } from "../store";
import { usePhoneDropStore } from "../phone-drop-store";
import { usePromptStore } from "../prompt-store";
import { isLightTheme } from "../themes";
import { toast } from "../toast";
import {
  resolveCurrentAssistantTarget,
  toastNoAssistantProject,
  toggleProjectAssistant,
} from "../assistant-actions";
import { assistantProjectDisplayName } from "../assistant-dock";
import { IS_WINDOWS } from "../hotkeys";
import { pathKey } from "../path-utils";
import {
  getTopbarQuickActionsSnapshot,
  isDefaultTopbarQuickActions,
  moveTopbarQuickAction,
  nextQuickThemeToggle,
  resetTopbarQuickActions,
  setTopbarQuickActions,
  subscribeTopbarQuickActions,
  toggleTopbarQuickAction,
  TOPBAR_QUICK_ACTIONS,
  type TopbarQuickActionId,
} from "../topbar-quick-actions";

export function topbarQuickActionIcon(
  id: TopbarQuickActionId,
  opts: { light: boolean; chromeHidden: boolean },
): LucideIcon {
  switch (id) {
    case "phone":
      return Smartphone;
    case "assistant":
      return MessageCircleQuestion;
    case "palette":
      return Command;
    case "theme":
      return opts.light ? Moon : Sun;
    case "prompts":
      return MessageSquareText;
    case "chrome":
      return opts.chromeHidden ? PanelLeftOpen : PanelLeftClose;
  }
}

export interface TopbarQuickActionsProps {
  paletteComboLabel: string;
  assistantComboLabel: string;
  hideChromeComboLabel: string;
  onOpenPalette: () => void;
  onBeforeAction?: () => void;
  onOpenSettingsAppearance: () => void;
}

/**
 * 顶栏右上角可自定义快捷操作组（2026-12-04）：
 * - 统一 size-7 纯图标按钮，与对话区右侧操作键（工作概览 / 右侧栏 / ⋯）保持一致的轻克制质感；
 * - 「问项目助手」不在具体团项目里且存在多个团项目时，直接在按钮下方弹小选单，一键选项目；
 * - 在任意快捷图标上右键可就地增删与调顺序，也可进「设置 → 外观」管理。
 */
export default function TopbarQuickActions({
  paletteComboLabel,
  assistantComboLabel,
  hideChromeComboLabel,
  onOpenPalette,
  onBeforeAction,
  onOpenSettingsAppearance,
}: TopbarQuickActionsProps) {
  const enabledIds = useSyncExternalStore(
    subscribeTopbarQuickActions,
    getTopbarQuickActionsSnapshot,
    getTopbarQuickActionsSnapshot,
  );
  const assistantOpen = useAppStore((s) => Boolean(s.assistantReq));
  const theme = useAppStore((s) => s.settings?.theme);
  const chromeHidden = useAppStore((s) => s.chromeHidden);
  const toggleChromeHidden = useAppStore((s) => s.toggleChromeHidden);
  const updateSettings = useAppStore((s) => s.updateSettings);
  const openAssistant = useAppStore((s) => s.openAssistant);
  const closeAssistant = useAppStore((s) => s.closeAssistant);

  const phoneOpen = usePhoneDropStore((s) => s.open);
  const phoneReceiving = usePhoneDropStore((s) => s.status.receiving);
  const phoneNewCount = usePhoneDropStore((s) =>
    s.items.reduce((count, item) => count + (item.status === "new" ? 1 : 0), 0),
  );
  const promptManageOpen = usePromptStore((s) => s.manageOpen);

  const [assistantPicker, setAssistantPicker] = useState<{
    projects: string[];
    recommended: string | null;
  } | null>(null);
  const [customizeOpen, setCustomizeOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);

  const anyPopoverOpen = Boolean(assistantPicker) || customizeOpen;

  useEffect(() => {
    if (!anyPopoverOpen) return;
    const onPointerDown = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) {
        setAssistantPicker(null);
        setCustomizeOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setAssistantPicker(null);
        setCustomizeOpen(false);
      }
    };
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [anyPopoverOpen]);

  if (enabledIds.length === 0) return null;

  const light = isLightTheme(theme);

  function closePopovers() {
    setAssistantPicker(null);
    setCustomizeOpen(false);
  }

  function handleAssistantClick() {
    onBeforeAction?.();
    setCustomizeOpen(false);
    if (assistantPicker) {
      setAssistantPicker(null);
      return;
    }
    const st = useAppStore.getState();
    const embeddedTab =
      st.contextLabel?.embeddedAssistantTab ??
      (st.contextLabel?.hasPipelineGroup ? "group" : null);
    const viewingPath = st.contextLabel?.projectPath ?? null;
    const viewingIsTeam =
      Boolean(viewingPath) &&
      st.projectKinds[pathKey(viewingPath!, IS_WINDOWS)] !== "chat";
    if (st.page === "workspaces" && embeddedTab && viewingPath && viewingIsTeam) {
      toggleProjectAssistant();
      return;
    }
    if (st.assistantReq) {
      closeAssistant();
      return;
    }
    const target = resolveCurrentAssistantTarget();
    if (target.direct && target.path) {
      openAssistant(target.path);
      return;
    }
    if (target.teamProjects.length > 1) {
      const sorted = target.path
        ? [
            target.path,
            ...target.teamProjects.filter((p) => p !== target.path),
          ]
        : target.teamProjects;
      setAssistantPicker({ projects: sorted, recommended: target.path });
      return;
    }
    if (target.path) {
      openAssistant(target.path);
      return;
    }
    toastNoAssistantProject(
      target.reason === "no-team" ? "no-team" : "no-project",
    );
  }

  function handleAction(id: TopbarQuickActionId) {
    if (id === "assistant") {
      handleAssistantClick();
      return;
    }
    closePopovers();
    onBeforeAction?.();
    switch (id) {
      case "phone":
        usePhoneDropStore.getState().openDialog(null);
        return;
      case "palette":
        onOpenPalette();
        return;
      case "theme": {
        const next = nextQuickThemeToggle(theme);
        void updateSettings({
          theme: next.theme,
          themeFollowSystem: false,
          ...(next.customFallback ? { customThemeCardId: "" } : {}),
        });
        toast(next.toLight ? "已切到浅色外观" : "已切到深色外观", "info");
        return;
      }
      case "prompts":
        usePromptStore.getState().openManage();
        return;
      case "chrome":
        toggleChromeHidden();
        return;
    }
  }

  function buttonMeta(id: TopbarQuickActionId): {
    label: string;
    title: string;
    active: boolean;
    dot?: boolean;
  } {
    switch (id) {
      case "phone":
        return {
          label: "从手机添加",
          title:
            phoneNewCount > 0
              ? `从手机添加（${phoneNewCount} 条待处理）· 右键自定义顶栏`
              : phoneReceiving
                ? "从手机添加（正在接收）· 右键自定义顶栏"
                : "从手机添加（扫码传照片和文件）· 右键自定义顶栏",
          active: phoneOpen,
          dot: phoneReceiving || phoneNewCount > 0,
        };
      case "assistant":
        return {
          label: "问项目助手",
          title: assistantComboLabel
            ? `问项目助手（${assistantComboLabel}）· 右键自定义顶栏`
            : "问项目助手 · 右键自定义顶栏",
          active: assistantOpen || Boolean(assistantPicker),
        };
      case "palette":
        return {
          label: "命令面板",
          title: `命令面板（${paletteComboLabel}）· 右键自定义顶栏`,
          active: false,
        };
      case "theme":
        return {
          label: light ? "切到深色外观" : "切到浅色外观",
          title: `${light ? "切到深色外观" : "切到浅色外观"} · 右键自定义顶栏`,
          active: false,
        };
      case "prompts":
        return {
          label: "常用提示词",
          title: "常用提示词库 · 右键自定义顶栏",
          active: promptManageOpen,
        };
      case "chrome":
        return {
          label: chromeHidden ? "展开侧栏" : "隐藏侧栏",
          title: chromeHidden
            ? `展开侧栏${hideChromeComboLabel ? `（${hideChromeComboLabel}）` : ""} · 右键自定义顶栏`
            : `隐藏侧栏，切进灵动岛${hideChromeComboLabel ? `（${hideChromeComboLabel}）` : ""} · 右键自定义顶栏`,
          active: chromeHidden,
        };
    }
  }

  const orderedDefs = [
    ...enabledIds
      .map((id) => TOPBAR_QUICK_ACTIONS.find((a) => a.id === id))
      .filter((a): a is (typeof TOPBAR_QUICK_ACTIONS)[number] => Boolean(a)),
    ...TOPBAR_QUICK_ACTIONS.filter((a) => !enabledIds.includes(a.id)),
  ];

  return (
    <div
      ref={rootRef}
      data-topbar-quick-actions
      className="relative flex shrink-0 items-center gap-0.5"
      onContextMenu={(e) => {
        e.preventDefault();
        onBeforeAction?.();
        setAssistantPicker(null);
        setCustomizeOpen((v) => !v);
      }}
    >
      {enabledIds.map((id) => {
        const Icon = topbarQuickActionIcon(id, { light, chromeHidden });
        const meta = buttonMeta(id);
        return (
          <button
            key={id}
            type="button"
            data-topbar-action={id}
            onClick={() => handleAction(id)}
            aria-label={meta.label}
            aria-pressed={meta.active || undefined}
            aria-haspopup={id === "assistant" ? "menu" : undefined}
            aria-expanded={id === "assistant" && assistantPicker ? true : undefined}
            title={meta.title}
            className={`relative flex size-7 shrink-0 items-center justify-center rounded-md transition-colors ${
              meta.active
                ? "bg-seg-sel text-l1"
                : "text-l3 hover:bg-hover hover:text-l1"
            }`}
          >
            <Icon size={15} strokeWidth={1.5} aria-hidden="true" />
            {meta.dot && (
              <span
                aria-hidden="true"
                className="absolute right-1 top-1 size-1.5 rounded-full bg-ok-text"
              />
            )}
          </button>
        );
      })}

      {assistantPicker && (
        <div
          role="menu"
          aria-label="选择要问的项目助手"
          className="ccode-float-surface ccode-composer-popover absolute right-0 top-full z-50 mt-1.5 w-60 p-1.5 text-sm"
        >
          <div className="px-2.5 pb-1 pt-0.5 text-micro text-l4">
            问哪个项目的助手
          </div>
          <div className="space-y-0.5">
            {assistantPicker.projects.map((projectPath) => {
              const name = assistantProjectDisplayName(projectPath);
              const isRecommended = projectPath === assistantPicker.recommended;
              return (
                <button
                  key={projectPath}
                  type="button"
                  role="menuitem"
                  title={projectPath}
                  onClick={() => {
                    setAssistantPicker(null);
                    openAssistant(projectPath);
                  }}
                  className="flex h-8 w-full items-center gap-2 rounded-md px-2.5 text-left text-sm text-l2 transition-colors hover:bg-hover hover:text-l1"
                >
                  <FolderKanban
                    size={14}
                    strokeWidth={1.6}
                    aria-hidden="true"
                    className="shrink-0 text-l3"
                  />
                  <span className="min-w-0 flex-1 truncate">{name}</span>
                  {isRecommended && (
                    <span className="shrink-0 text-micro text-l4">最近</span>
                  )}
                </button>
              );
            })}
          </div>
        </div>
      )}

      {customizeOpen && (
        <div
          role="dialog"
          aria-label="自定义顶栏快捷操作"
          className="ccode-float-surface ccode-composer-popover absolute right-0 top-full z-50 mt-1.5 w-64 p-1.5 text-sm"
        >
          <div className="flex items-center justify-between gap-2 px-2 pb-1.5 pt-0.5">
            <span className="text-micro font-medium text-l3">顶栏快捷操作</span>
            {!isDefaultTopbarQuickActions(enabledIds) && (
              <button
                type="button"
                onClick={() => resetTopbarQuickActions()}
                className="rounded-sm px-1.5 py-0.5 text-micro text-l4 transition-colors hover:bg-hover hover:text-l1"
              >
                恢复默认
              </button>
            )}
          </div>
          <div className="space-y-0.5">
            {orderedDefs.map((item) => {
              const idx = enabledIds.indexOf(item.id);
              const enabled = idx >= 0;
              const Icon = topbarQuickActionIcon(item.id, { light, chromeHidden });
              return (
                <div
                  key={item.id}
                  className="flex h-8 items-center gap-1 rounded-md px-1.5 hover:bg-hover"
                >
                  <button
                    type="button"
                    role="menuitemcheckbox"
                    aria-checked={enabled}
                    onClick={() =>
                      setTopbarQuickActions(
                        toggleTopbarQuickAction(enabledIds, item.id),
                      )
                    }
                    className="flex min-w-0 flex-1 items-center gap-2 text-left text-xs"
                  >
                    <span
                      className={`flex size-4 shrink-0 items-center justify-center rounded-sm border transition-colors ${
                        enabled
                          ? "border-cta bg-cta text-cta-text"
                          : "border-hairline text-transparent"
                      }`}
                    >
                      <Check size={11} strokeWidth={2.4} aria-hidden="true" />
                    </span>
                    <Icon
                      size={14}
                      strokeWidth={1.6}
                      aria-hidden="true"
                      className={`shrink-0 ${enabled ? "text-l2" : "text-l4"}`}
                    />
                    <span
                      className={`truncate ${enabled ? "text-l1" : "text-l3"}`}
                    >
                      {item.label}
                    </span>
                  </button>
                  {enabled && enabledIds.length > 1 && (
                    <div className="flex shrink-0 items-center gap-0.5">
                      <button
                        type="button"
                        aria-label={`把${item.label}往前移`}
                        title="往前移"
                        disabled={idx === 0}
                        onClick={() =>
                          setTopbarQuickActions(
                            moveTopbarQuickAction(enabledIds, item.id, -1),
                          )
                        }
                        className="flex size-5 items-center justify-center rounded-sm text-l4 transition-colors hover:bg-inset hover:text-l1 disabled:opacity-30"
                      >
                        <ArrowUp size={11} strokeWidth={1.8} aria-hidden="true" />
                      </button>
                      <button
                        type="button"
                        aria-label={`把${item.label}往后移`}
                        title="往后移"
                        disabled={idx === enabledIds.length - 1}
                        onClick={() =>
                          setTopbarQuickActions(
                            moveTopbarQuickAction(enabledIds, item.id, 1),
                          )
                        }
                        className="flex size-5 items-center justify-center rounded-sm text-l4 transition-colors hover:bg-inset hover:text-l1 disabled:opacity-30"
                      >
                        <ArrowDown size={11} strokeWidth={1.8} aria-hidden="true" />
                      </button>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
          <div className="mx-1 my-1.5 h-px bg-hairline/80" />
          <button
            type="button"
            onClick={() => {
              setCustomizeOpen(false);
              onOpenSettingsAppearance();
            }}
            className="flex h-7 w-full items-center gap-2 rounded-md px-2 text-left text-xs text-l3 transition-colors hover:bg-hover hover:text-l1"
          >
            <Settings size={13} strokeWidth={1.6} aria-hidden="true" />
            <span>在设置 → 外观里管理</span>
          </button>
        </div>
      )}
    </div>
  );
}
