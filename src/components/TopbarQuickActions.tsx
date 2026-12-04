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
  Palette,
  PanelLeftClose,
  PanelLeftOpen,
  Settings,
  SlidersHorizontal,
  Smartphone,
  Sun,
  type LucideIcon,
} from "lucide-react";
import { useAppStore } from "../store";
import { usePhoneDropStore } from "../phone-drop-store";
import { usePromptStore } from "../prompt-store";
import {
  DEFAULT_THEME_ID,
  THEMES,
  isCustomThemeId,
  isLightTheme,
} from "../themes";
import {
  customThemeIdFromSeeds,
  deriveThemeTokens,
  normalizeCustomThemeCards,
  resolveCustomThemeCardId,
} from "../custom-theme";
import { followedTheme } from "../theme-follow";
import {
  parseThemeSwatchesFromCss,
  themeSwatchFor,
  type ThemeSwatch,
} from "../theme-swatch";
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
    case "themes":
      return Palette;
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

/** 主题色样按需从 App.css 解析一次并缓存在模块内，不闪烁切换 DOM */
let themeSwatchCache: Record<string, ThemeSwatch> | null = null;

function systemPrefersDark(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-color-scheme: dark)").matches
  );
}

/** 顶栏主题浮层的迷你窗口色卡：展示左栏、主画布、骨架线与强调胶囊，名字置于卡下避免 4 字截断 */
function ThemeMiniCard({
  label,
  ariaLabel,
  title,
  rail,
  canvas,
  accent,
  ink,
  selected,
  dataAttr,
  onClick,
}: {
  label: string;
  ariaLabel: string;
  title?: string;
  rail?: string;
  canvas?: string;
  accent?: string;
  ink?: string;
  selected: boolean;
  dataAttr: Record<string, string | undefined>;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      {...dataAttr}
      data-selected={selected || undefined}
      aria-label={ariaLabel}
      aria-pressed={selected}
      title={title}
      onClick={onClick}
      className="group/tile flex min-w-0 flex-col items-center gap-1.5 rounded-lg p-0.5 outline-none focus-visible:ring-2 focus-visible:ring-cta"
    >
      <span
        aria-hidden="true"
        className={`relative flex h-9 w-full overflow-hidden rounded-[7px] transition-all duration-150 ${
          selected
            ? "ring-[1.5px] ring-l1 ring-offset-2 ring-offset-[var(--color-composer)]"
            : "ring-1 ring-hairline/90 group-hover/tile:-translate-y-px group-hover/tile:ring-field"
        }`}
        style={{ background: canvas ?? "var(--color-inset)" }}
      >
        <span
          className="flex w-3 shrink-0 flex-col gap-1 border-r border-black/10 px-0.5 py-1.5"
          style={{ background: rail ?? "var(--color-rail)" }}
        >
          <span
            className="h-[2px] w-full rounded-full opacity-30"
            style={{ background: ink ?? "var(--color-l2)" }}
          />
          <span
            className="h-[2px] w-2/3 rounded-full opacity-20"
            style={{ background: ink ?? "var(--color-l2)" }}
          />
        </span>
        <span className="relative flex min-w-0 flex-1 flex-col justify-between p-1.5">
          <span className="flex flex-col gap-1">
            <span
              className="h-[2px] w-3/4 rounded-full opacity-25"
              style={{ background: ink ?? "var(--color-l2)" }}
            />
            <span
              className="h-[2px] w-1/2 rounded-full opacity-15"
              style={{ background: ink ?? "var(--color-l2)" }}
            />
          </span>
          <span
            className="h-1.5 w-3 self-end rounded-full"
            style={{ background: accent ?? "var(--color-cta)" }}
          />
          {selected && (
            <span
              className="absolute right-1 top-1 flex size-3.5 items-center justify-center rounded-full shadow-xs"
              style={{
                background: ink ?? "var(--color-l1)",
                color: canvas ?? "var(--color-canvas)",
              }}
            >
              <Check size={9} strokeWidth={3} />
            </span>
          )}
        </span>
      </span>
      <span
        className={`w-full truncate text-center text-[11px] leading-3.5 transition-colors ${
          selected ? "font-medium text-l1" : "text-l3 group-hover/tile:text-l1"
        }`}
      >
        {label}
      </span>
    </button>
  );
}

/**
 * 顶栏右上角可自定义快捷操作组（2026-12-04）：
 * - 统一 size-7 纯图标按钮，与对话区右侧操作键（工作概览 / 右侧栏 / ⋯）保持一致的轻克制质感；
 * - 「问项目助手」不在具体团项目里且存在多个团项目时，直接在按钮下方弹小选单，一键选项目；
 * - 「切换主题」点开直接铺开 7 深 7 浅内置主题与「我的配色」色卡，点击即时生效、可连续试色；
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
  const themeFollowSystem = useAppStore((s) => s.settings?.themeFollowSystem === true);
  const customThemesRaw = useAppStore((s) => s.settings?.customThemes);
  const customThemeCardId = useAppStore((s) => s.settings?.customThemeCardId);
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
  const [themePickerOpen, setThemePickerOpen] = useState(false);
  const [themeSwatches, setThemeSwatches] = useState<Record<string, ThemeSwatch> | null>(
    () => themeSwatchCache,
  );
  const [customizeOpen, setCustomizeOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);

  const anyPopoverOpen = Boolean(assistantPicker) || themePickerOpen || customizeOpen;

  useEffect(() => {
    if (!themePickerOpen || themeSwatchCache) return;
    let alive = true;
    import("../App.css?raw")
      .then((m) => {
        const colors = parseThemeSwatchesFromCss(m.default);
        themeSwatchCache = Object.fromEntries(
          THEMES.map((t) => [t.id, themeSwatchFor(t.id, colors)]),
        );
        if (alive) setThemeSwatches(themeSwatchCache);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [themePickerOpen]);

  useEffect(() => {
    if (!anyPopoverOpen) return;
    const onPointerDown = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) {
        setAssistantPicker(null);
        setThemePickerOpen(false);
        setCustomizeOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setAssistantPicker(null);
        setThemePickerOpen(false);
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
  const customCards = normalizeCustomThemeCards(customThemesRaw);
  const effectiveTheme = theme || DEFAULT_THEME_ID;
  const activeCustomCardId = isCustomThemeId(theme)
    ? resolveCustomThemeCardId(customCards, customThemeCardId)
    : null;
  const activeThemeDisplayName = isCustomThemeId(theme)
    ? (customCards.find((c) => c.id === activeCustomCardId)?.name ?? "自定义配色")
    : (THEMES.find((t) => t.id === effectiveTheme)?.name ?? effectiveTheme);

  function closePopovers() {
    setAssistantPicker(null);
    setThemePickerOpen(false);
    setCustomizeOpen(false);
  }

  function handleAssistantClick() {
    onBeforeAction?.();
    setCustomizeOpen(false);
    setThemePickerOpen(false);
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
    if (id === "themes") {
      onBeforeAction?.();
      setAssistantPicker(null);
      setCustomizeOpen(false);
      setThemePickerOpen((v) => !v);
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
      case "themes":
        return {
          label: "切换主题",
          title: "切换主题（内置 14 套与我的配色）· 右键自定义顶栏",
          active: themePickerOpen,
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
        setThemePickerOpen(false);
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
            aria-haspopup={
              id === "assistant" ? "menu" : id === "themes" ? "dialog" : undefined
            }
            aria-expanded={
              id === "assistant" && assistantPicker
                ? true
                : id === "themes" && themePickerOpen
                  ? true
                  : undefined
            }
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

      {themePickerOpen && (
        <div
          role="dialog"
          aria-label="切换主题"
          className="ccode-float-surface ccode-composer-popover absolute right-0 top-full z-50 mt-1.5 flex max-h-[min(78vh,32rem)] w-[29.5rem] max-w-[calc(100vw-24px)] flex-col overflow-hidden text-sm"
        >
          <div className="flex shrink-0 items-center justify-between gap-2 border-b border-hairline/70 px-3.5 py-2.5">
            <div className="flex min-w-0 items-center gap-1.5">
              <Palette size={13} strokeWidth={1.7} aria-hidden="true" className="shrink-0 text-l3" />
              <span className="text-xs font-medium text-l1">主题</span>
              <span aria-hidden="true" className="text-micro text-l4">
                ·
              </span>
              <span className="truncate text-micro text-l3">{activeThemeDisplayName}</span>
            </div>
            <button
              type="button"
              data-theme-follow-toggle
              aria-pressed={themeFollowSystem}
              onClick={() => {
                const nextFollow = !themeFollowSystem;
                void updateSettings({
                  themeFollowSystem: nextFollow,
                  ...(nextFollow && !isCustomThemeId(effectiveTheme)
                    ? { theme: followedTheme(effectiveTheme, systemPrefersDark()) }
                    : {}),
                });
              }}
              className={`inline-flex h-6 shrink-0 items-center gap-1 rounded-full border px-2.5 text-micro transition-colors ${
                themeFollowSystem
                  ? "border-field bg-seg-sel font-medium text-l1"
                  : "border-hairline/80 text-l3 hover:border-field hover:bg-hover hover:text-l1"
              }`}
            >
              {themeFollowSystem && <Check size={10} strokeWidth={2.5} aria-hidden="true" />}
              <span>跟随系统</span>
            </button>
          </div>

          <div className="ccode-rail-scroll min-h-0 flex-1 space-y-3.5 overflow-y-auto px-3.5 py-3">
            {(
              [
                ["深色", Moon, THEMES.filter((t) => !("light" in t && t.light))],
                ["浅色", Sun, THEMES.filter((t) => "light" in t && t.light)],
              ] as const
            ).map(([groupLabel, GroupIcon, items]) => (
              <div key={groupLabel}>
                <div className="mb-2 flex items-center gap-1.5 text-micro font-medium text-l4">
                  <GroupIcon size={11} strokeWidth={1.8} aria-hidden="true" />
                  <span>{groupLabel}</span>
                </div>
                <div className="grid grid-cols-7 gap-2">
                  {items.map((t) => {
                    const selected = !isCustomThemeId(theme) && effectiveTheme === t.id;
                    const sw = themeSwatches?.[t.id];
                    const isLightItem = "light" in t && t.light;
                    const shortName = t.name.replace(/ · 浅$/, "");
                    return (
                      <ThemeMiniCard
                        key={t.id}
                        label={shortName}
                        ariaLabel={`切换到${t.name}`}
                        rail={sw?.rail}
                        canvas={sw?.canvas}
                        accent={sw?.accent}
                        ink={sw?.ink}
                        selected={selected}
                        dataAttr={{ "data-theme-option": t.id }}
                        onClick={() => {
                          const oppositePolarity =
                            themeFollowSystem && isLightItem === systemPrefersDark();
                          void updateSettings({
                            theme: t.id,
                            customThemeCardId: "",
                            ...(oppositePolarity ? { themeFollowSystem: false } : {}),
                          });
                        }}
                      />
                    );
                  })}
                </div>
              </div>
            ))}

            {customCards.length > 0 && (
              <div>
                <div className="mb-2 flex items-center gap-1.5 text-micro font-medium text-l4">
                  <span>我的配色</span>
                </div>
                <div className="grid grid-cols-7 gap-2">
                  {customCards.map((card) => {
                    const selected = activeCustomCardId === card.id;
                    const derived = deriveThemeTokens(card);
                    const seeds = { rail: card.rail, canvas: card.canvas, accent: card.accent };
                    return (
                      <ThemeMiniCard
                        key={card.id}
                        label={card.name}
                        ariaLabel={`切换到${card.name}`}
                        title={card.name.length > 5 ? card.name : undefined}
                        rail={derived.tokens.rail}
                        canvas={derived.tokens.canvas}
                        accent={derived.tokens.cta}
                        ink={derived.tokens.l1}
                        selected={selected}
                        dataAttr={{ "data-custom-theme-option": card.id }}
                        onClick={() => {
                          void updateSettings({
                            theme: customThemeIdFromSeeds(seeds),
                            customTheme: seeds,
                            customThemeCardId: card.id,
                            themeFollowSystem: false,
                          });
                        }}
                      />
                    );
                  })}
                </div>
              </div>
            )}
          </div>

          <div className="flex shrink-0 items-center justify-between gap-2 border-t border-hairline/70 px-3.5 py-2">
            <span className="text-micro text-l4">点击色卡实时预览</span>
            <button
              type="button"
              onClick={() => {
                setThemePickerOpen(false);
                onOpenSettingsAppearance();
              }}
              className="inline-flex h-6 items-center gap-1.5 rounded-md px-2 text-micro text-l2 transition-colors hover:bg-hover hover:text-l1"
            >
              <SlidersHorizontal size={11} strokeWidth={1.8} aria-hidden="true" />
              <span>自定义配色</span>
            </button>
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
