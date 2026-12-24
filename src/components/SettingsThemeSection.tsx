import { useEffect, useMemo, useRef, useState } from "react";
import { X } from "lucide-react";
import { applyTheme, type AppSettings } from "../store";
import {
  addCustomThemeCard,
  CUSTOM_THEME_CARDS_MAX,
  customThemeIdFromSeeds,
  DEFAULT_CUSTOM_THEME,
  deriveThemeTokens,
  exportThemeCode,
  nextCardName,
  normalizeCustomTheme,
  normalizeCustomThemeCards,
  parseThemeCode,
  removeCustomThemeCard,
  renameCustomThemeCard,
  resolveCustomThemeCardId,
  seedsFromComputed,
  type CustomThemeCard,
  type CustomThemeSeeds,
} from "../custom-theme";
import {
  cardThemeKey,
  currentThemeKey,
  dropCardFromFollow,
  enableFollow,
  followSlots,
  pickTheme,
} from "../theme-follow";
import { THEMES, isCustomThemeId, isLightTheme } from "../themes";
import { PRESET_THEME_SWATCHES, themeSwatchFor } from "../theme-swatch";
import { toast } from "../toast";
import { confirmDialog } from "./ConfirmDialog";
import { hoverRevealClass, Toggle } from "./PageFrame";
import {
  ColorChip,
  fieldFixed,
  ghostActionClass,
  rowActionClass,
  systemIsDark,
  ThemeTile,
} from "./SettingsPrimitives";

const TILE_GRID = "grid grid-cols-[repeat(auto-fill,minmax(max(4.5rem,calc((100%-3rem)/7)),1fr))] gap-2";
const GROUP_LABEL = "mb-1.5 text-micro font-medium text-l4";
const seedsOf = (c: CustomThemeSeeds): CustomThemeSeeds => ({ rail: c.rail, canvas: c.canvas, accent: c.accent });

/** 设置 → 外观「主题与配色」：内置十四套按深浅两排 →「我的配色」（另存色卡 + 自定义入口 + 导入）→ 选中自己的配色时展开调色条。
 *  跟随系统开着时，深色一排、浅色一排各记一套（theme-follow.ts），两排各有一个选中框 */
export default function SettingsThemeSection({
  settings,
  patch,
  onError,
}: {
  settings: AppSettings | null;
  patch: (p: Partial<AppSettings>) => Promise<void>;
  onError: (message: string | null) => void;
}) {
  const [customDraft, setCustomDraft] = useState<CustomThemeSeeds | null>(null);
  const customPatchTimer = useRef<number | null>(null);
  const [savingCard, setSavingCard] = useState(false);
  const [cardNameDraft, setCardNameDraft] = useState("");
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState("");
  const [importing, setImporting] = useState(false);
  const [importDraft, setImportDraft] = useState("");

  // 主题色卡：使用与 App.css 逐字对账的轻量色样表，不切正在显示的主题
  const themeSwatches = useMemo(
    () => THEMES.map((t) => ({ ...t, ...themeSwatchFor(t.id, PRESET_THEME_SWATCHES) })),
    [],
  );
  const themeState = settings ?? {};
  const customCards = normalizeCustomThemeCards(settings?.customThemes);
  const selectedCardId = resolveCustomThemeCardId(customCards, settings?.customThemeCardId);
  const customSelected = isCustomThemeId(settings?.theme) && !selectedCardId;
  const followSystem = settings?.themeFollowSystem === true;
  const slots = followSlots(themeState);
  const currentKey = currentThemeKey(themeState);
  /** 临时调的配色还没存成色卡时不跟随，两排都不打选中框 */
  const isSelected = (key: string) =>
    followSystem && !customSelected ? key === slots.dark || key === slots.light : key === currentKey;
  const savedCustom = normalizeCustomTheme(settings?.customTheme);
  const customSeeds =
    customDraft ??
    (customSelected ? savedCustom : null) ??
    seedsFromComputed(getComputedStyle(document.documentElement)) ??
    savedCustom ??
    DEFAULT_CUSTOM_THEME;
  const pickerDerived = useMemo(
    () => deriveThemeTokens(customSeeds),
    [customSeeds.rail, customSeeds.canvas, customSeeds.accent],
  );
  const customTile = deriveThemeTokens(savedCustom ?? customSeeds).tokens;

  function clearPatchTimer() {
    if (customPatchTimer.current) window.clearTimeout(customPatchTimer.current);
    customPatchTimer.current = null;
  }
  useEffect(() => clearPatchTimer, []);

  function pick(key: string) {
    clearPatchTimer();
    setCustomDraft(null);
    void patch(pickTheme(themeState, key, systemIsDark()));
  }

  function persistCustom(next: CustomThemeSeeds) {
    const id = customThemeIdFromSeeds(next);
    applyTheme(id, next);
    void patch({ theme: id, customTheme: next, customThemeCardId: "" });
  }

  function liveCustom(next: CustomThemeSeeds) {
    setCustomDraft(next);
    applyTheme(customThemeIdFromSeeds(next), next);
    clearPatchTimer();
    customPatchTimer.current = window.setTimeout(() => persistCustom(next), 180);
  }

  // 进入自定义＝把正在显示的主题三色拷进来、外观不跳变；取不到才回落上次的自定义 / 默认
  function activateCustom() {
    clearPatchTimer();
    const next =
      seedsFromComputed(getComputedStyle(document.documentElement)) ?? savedCustom ?? DEFAULT_CUSTOM_THEME;
    setCustomDraft(next);
    persistCustom(next);
  }

  /** 存成一张色卡并换上；跟随开着时同时记成它那一边用的 */
  function addCard(seeds: CustomThemeSeeds, name: string): boolean {
    const result = addCustomThemeCard(customCards, seeds, name);
    if (!result.ok) {
      onError(result.reason);
      return false;
    }
    clearPatchTimer();
    setCustomDraft(null);
    const withCard = { ...themeState, customThemes: result.list };
    void patch({
      customThemes: result.list,
      ...pickTheme(withCard, cardThemeKey(result.card.id), systemIsDark()),
    });
    return true;
  }

  function confirmSaveCard() {
    if (addCard(customSeeds, cardNameDraft)) setSavingCard(false);
  }

  function confirmImport() {
    const parsed = parseThemeCode(importDraft);
    if (!parsed) {
      onError("没认出配色：请粘贴「复制配色」得到的整行文字");
      return;
    }
    if (!addCard(parsed.seeds, parsed.name || nextCardName(customCards))) return;
    onError(null);
    setImporting(false);
    setImportDraft("");
  }

  async function copyThemeCode() {
    const card = customCards.find((c) => c.id === selectedCardId);
    try {
      await navigator.clipboard.writeText(exportThemeCode(card?.name ?? "自定义", seedsOf(card ?? customSeeds)));
      toast("配色已复制，发给别人后在「导入配色」里粘贴即可", "success");
    } catch (e) {
      toast(`复制失败：${String(e)}`, "error");
    }
  }

  async function deleteSavedCard(card: CustomThemeCard) {
    if (!(await confirmDialog(`删除色卡「${card.name}」？`, { danger: true, confirmText: "删除" }))) return;
    void patch({
      customThemes: removeCustomThemeCard(customCards, card.id),
      ...dropCardFromFollow(themeState, card.id),
      ...(selectedCardId === card.id ? { customThemeCardId: "" } : {}),
    });
  }

  function commitRename(card: CustomThemeCard) {
    setRenamingId(null);
    void patch({ customThemes: renameCustomThemeCard(customCards, card.id, renameDraft) });
  }

  const cardsFull = customCards.length >= CUSTOM_THEME_CARDS_MAX;
  const presetRow = (light: boolean) => (
    <div className={TILE_GRID}>
      {themeSwatches
        .filter((t) => isLightTheme(t.id) === light)
        .map((t) => (
          <ThemeTile
            key={t.id}
            name={t.name.replace(/ · 浅$/, "")}
            rail={t.rail}
            canvas={t.canvas}
            accent={t.accent}
            ink={t.ink}
            selected={isSelected(t.id)}
            title={followSystem ? `系统${light ? "浅色" : "深色"}时用${t.name}` : `切换到${t.name}`}
            onClick={() => pick(t.id)}
          />
        ))}
    </div>
  );

  return (
    <div data-setting-control="主题与配色" className="mb-4">
      <div className="mb-2 flex items-center justify-between gap-3 px-0.5">
        <h3 className="text-sm font-medium text-l1">主题与配色</h3>
        <label className="flex shrink-0 cursor-pointer items-center gap-2 text-xs text-l2">
          跟随系统深浅
          <Toggle
            label="主题跟随系统深浅"
            checked={followSystem}
            onChange={(v) => void patch(v ? enableFollow(themeState) : { themeFollowSystem: false })}
          />
        </label>
      </div>
      <div className="ccode-well rounded-xl border border-hairline p-4">
        {followSystem && (
          <p className="mb-3 text-micro leading-4 text-l3">
            {customSelected
              ? "正在用的自定义配色还没存成色卡，暂不跟随；另存为色卡后就会跟着系统切换"
              : "深色、浅色各选一套，系统切换时自动换；自己存的配色也能选"}
          </p>
        )}
        <div className={GROUP_LABEL}>{followSystem ? "深色 · 系统深色时用" : "深色"}</div>
        {presetRow(false)}
        <div className={`${GROUP_LABEL} mt-3`}>{followSystem ? "浅色 · 系统浅色时用" : "浅色"}</div>
        {presetRow(true)}

        <div className="mb-1.5 mt-4 flex items-center justify-between gap-2">
          <span className="text-micro font-medium text-l4">我的配色</span>
          {!importing && (
            <button
              type="button"
              className="text-micro text-l3 hover:text-l1 disabled:opacity-40"
              disabled={cardsFull}
              title={cardsFull ? `最多 ${CUSTOM_THEME_CARDS_MAX} 套` : "粘贴别人发来的一行配色文字，存成色卡"}
              onClick={() => setImporting(true)}
            >
              导入配色
            </button>
          )}
        </div>
        {importing && (
          <div className="mb-2 flex flex-wrap items-center gap-1.5">
            <input
              className={`${fieldFixed} min-w-0 flex-1 font-mono text-xs`}
              value={importDraft}
              autoFocus
              aria-label="粘贴配色文字"
              placeholder="粘贴「复制配色」得到的整行文字"
              onChange={(e) => setImportDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") confirmImport();
                if (e.key === "Escape") {
                  e.preventDefault();
                  e.stopPropagation();
                  setImporting(false);
                }
              }}
            />
            <button type="button" className={rowActionClass} disabled={!importDraft.trim()} onClick={confirmImport}>
              导入
            </button>
            <button type="button" className={ghostActionClass} onClick={() => setImporting(false)}>
              取消
            </button>
          </div>
        )}
        <div className={TILE_GRID}>
          {customCards.map((card) => {
            const derived = deriveThemeTokens(card);
            return (
              <div key={card.id} className="group relative min-w-0">
                <ThemeTile
                  name={card.name}
                  rail={derived.tokens.rail}
                  canvas={derived.tokens.canvas}
                  accent={derived.tokens.cta}
                  ink={derived.tokens.l1}
                  selected={isSelected(cardThemeKey(card.id))}
                  title={
                    followSystem
                      ? `系统${derived.light ? "浅色" : "深色"}时用${card.name}（双击改名）`
                      : `${card.name}（双击改名）`
                  }
                  onClick={() => {
                    if (renamingId !== card.id) pick(cardThemeKey(card.id));
                  }}
                  onDoubleClick={() => {
                    setRenamingId(card.id);
                    setRenameDraft(card.name);
                  }}
                  nameSlot={
                    renamingId === card.id ? (
                      <input
                        className="w-full border-0 bg-transparent p-0 text-micro font-medium outline-none"
                        style={{ color: derived.tokens.l1 }}
                        value={renameDraft}
                        autoFocus
                        maxLength={12}
                        aria-label="色卡名称"
                        onClick={(e) => e.stopPropagation()}
                        onChange={(e) => setRenameDraft(e.target.value)}
                        onBlur={() => commitRename(card)}
                        onKeyDown={(e) => {
                          if (e.key === "Enter") e.currentTarget.blur();
                          if (e.key === "Escape") {
                            e.preventDefault();
                            e.stopPropagation();
                            setRenamingId(null);
                          }
                        }}
                      />
                    ) : undefined
                  }
                />
                <button
                  type="button"
                  title="删除"
                  aria-label={`删除色卡「${card.name}」`}
                  className={`${hoverRevealClass} absolute right-1 top-1 z-10 inline-flex size-5 items-center justify-center rounded-md border border-hairline bg-canvas/90 text-micro text-l2 transition-colors hover:bg-hover hover:text-err-text`}
                  onClick={(e) => {
                    e.stopPropagation();
                    void deleteSavedCard(card);
                  }}
                >
                  <X size={11} strokeWidth={2} aria-hidden="true" />
                </button>
              </div>
            );
          })}
          {customSelected ? (
            <ThemeTile
              name="自定义 · 未存"
              rail={customTile.rail}
              canvas={customTile.canvas}
              accent={customTile.cta}
              ink={customTile.l1}
              selected
              title="当前的自定义配色（还没另存成色卡）"
              onClick={() => {}}
            />
          ) : (
            <button
              type="button"
              onClick={activateCustom}
              title="从当前主题的三个颜色出发，配一套自己的主题"
              className="flex h-14 min-w-0 items-center justify-center rounded-md border border-dashed border-field text-micro text-l3 hover:border-l4 hover:text-l1"
            >
              ＋ 自定义
            </button>
          )}
        </div>

        {(customSelected || selectedCardId) && (
          <div className="mt-3">
            <p className="mb-1.5 text-micro leading-4 text-l4">
              {selectedCardId
                ? "调色：改动后变成未存的自定义，满意了再另存为色卡"
                : "调色：点色块用系统取色器，立即生效"}
            </p>
            <div className="flex flex-wrap items-center gap-2">
              <ColorChip
                label="左栏"
                value={customSeeds.rail}
                onLive={(hex) => liveCustom({ ...customSeeds, rail: hex })}
              />
              <ColorChip
                label="画布"
                value={customSeeds.canvas}
                onLive={(hex) => liveCustom({ ...customSeeds, canvas: hex })}
              />
              <ColorChip
                label="强调"
                value={customSeeds.accent}
                onLive={(hex) => liveCustom({ ...customSeeds, accent: hex })}
              />
              {savingCard ? (
                <span className="flex items-center gap-1.5">
                  <input
                    className={`${fieldFixed} w-28`}
                    value={cardNameDraft}
                    autoFocus
                    maxLength={12}
                    aria-label="新色卡名称"
                    onChange={(e) => setCardNameDraft(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") confirmSaveCard();
                      if (e.key === "Escape") {
                        e.preventDefault();
                        e.stopPropagation();
                        setSavingCard(false);
                      }
                    }}
                  />
                  <button type="button" className={rowActionClass} onClick={confirmSaveCard}>
                    保存
                  </button>
                  <button type="button" className={ghostActionClass} onClick={() => setSavingCard(false)}>
                    取消
                  </button>
                </span>
              ) : (
                <>
                  {customSelected && (
                    <button
                      type="button"
                      className={`${rowActionClass} shrink-0 disabled:opacity-40`}
                      disabled={cardsFull}
                      title={cardsFull ? `最多 ${CUSTOM_THEME_CARDS_MAX} 套` : "把当前三个颜色存成一张可点的色卡"}
                      onClick={() => {
                        setCardNameDraft(nextCardName(customCards));
                        setSavingCard(true);
                      }}
                    >
                      另存为色卡
                    </button>
                  )}
                  <button
                    type="button"
                    className={`${ghostActionClass} shrink-0`}
                    title="复制成一行文字，发给别人或另一台电脑导入"
                    onClick={() => void copyThemeCode()}
                  >
                    复制配色
                  </button>
                </>
              )}
            </div>
            {pickerDerived.warnings.length > 0 && customSelected && (
              <p className="mt-1.5 text-micro text-l4">{pickerDerived.warnings.join("；")}</p>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
