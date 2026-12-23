/**
 * 设置页通用排版积木与外观/顶栏/依赖体检独立子组件（由 SettingsPage 与 SettingsHotkeysAndRuntime 复用）。
 */
import React, { useSyncExternalStore } from "react";
import { ArrowDown, ArrowUp, Info } from "lucide-react";
import appIconDark from "../assets/app-icon/dark.png";
import appIconLight from "../assets/app-icon/light.png";
import { normalizeHex } from "../custom-theme";
import {
  canOneClickInstall,
  depMissingReason,
  installButtonHint,
  installGuidance,
  type DepItemDto,
  type DepPlatform,
  type DepTool,
} from "../dep-check";
import { DepInstallLog, type DepInstallEntry } from "../dep-install";
import { IS_MAC, IS_WINDOWS } from "../hotkeys";
import { monoFallbackStack, terminalFontStack } from "../terminal-font";
import { XTERM_PALETTES } from "../terminal-palettes";
import {
  getTopbarQuickActionsSnapshot,
  isDefaultTopbarQuickActions,
  moveTopbarQuickAction,
  resetTopbarQuickActions,
  setTopbarQuickActions,
  subscribeTopbarQuickActions,
  toggleTopbarQuickAction,
  TOPBAR_QUICK_ACTIONS,
} from "../topbar-quick-actions";
import { useAppStore } from "../store";
import { Modal } from "./Modal";
import { fieldClass, paneOutlineButtonClass, Toggle } from "./PageFrame";
import { ThirdPartyNotices } from "./ThirdPartyNotices";
import { topbarQuickActionIcon } from "./TopbarQuickActions";

/** 调色块：做成输入框形态（色块 + 名称 + 色值），整块点开系统取色器。
 *  不与主题小窗同形——原先同尺寸同版式，被看成又一排可选主题（2026-10-17） */
export function ColorChip({
  label,
  value,
  onLive,
}: {
  label: string;
  value: string;
  onLive: (hex: string) => void;
}) {
  const hex = normalizeHex(value) ?? "#000000";
  return (
    <label className="relative inline-flex h-8 shrink-0 cursor-pointer items-center gap-2 rounded-md border border-field bg-canvas pl-1 pr-2.5 text-xs hover:border-l4">
      <span
        aria-hidden="true"
        className="h-6 w-6 shrink-0 rounded-sm ring-1 ring-hairline"
        style={{ background: hex }}
      />
      <span className="text-l3">{label}</span>
      <span className="font-mono text-micro text-l2">{hex}</span>
      <input
        type="color"
        aria-label={label}
        className="absolute inset-0 m-0 h-full w-full cursor-pointer border-0 p-0 opacity-0"
        value={hex}
        onInput={(e) => onLive((e.target as HTMLInputElement).value)}
        onChange={(e) => onLive(e.target.value)}
      />
    </label>
  );
}

/** 主题小窗：左栏竖条 + 画布 + 强调点，名称写在画布上用该主题自己的标题色。
 *  内置主题、另存色卡、未存自定义三处共用（原先三份手抄） */
export function ThemeTile({
  name,
  rail,
  canvas,
  accent,
  ink,
  selected,
  title,
  onClick,
  onDoubleClick,
  nameSlot,
}: {
  name: string;
  rail: string;
  canvas: string;
  accent: string;
  ink: string;
  selected: boolean;
  title: string;
  onClick: () => void;
  onDoubleClick?: () => void;
  /** 替换名称位（色卡改名输入框） */
  nameSlot?: React.ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      onDoubleClick={
        onDoubleClick
          ? (e) => {
              e.preventDefault();
              onDoubleClick();
            }
          : undefined
      }
      title={title}
      aria-pressed={selected}
      className={`h-14 w-full min-w-0 overflow-hidden rounded-md text-left ${
        selected ? "ring-2 ring-l1" : "ring-1 ring-hairline hover:ring-field"
      }`}
      style={{ background: canvas }}
    >
      <span className="flex h-full">
        <span className="w-2.5 shrink-0" style={{ background: rail }} aria-hidden="true" />
        <span className="flex min-w-0 flex-1 flex-col justify-between px-1.5 py-1.5">
          <span
            className="h-1.5 w-1.5 self-end rounded-full"
            style={{ background: accent }}
            aria-hidden="true"
          />
          {nameSlot ?? (
            <span className="truncate text-micro font-medium" style={{ color: ink }}>
              {name}
            </span>
          )}
        </span>
      </span>
    </button>
  );
}

/** 系统当前是否深色。跟随态下窗口外观交还系统，媒体查询读到的就是系统值 */
export function systemIsDark(): boolean {
  return typeof window.matchMedia === "function"
    ? window.matchMedia("(prefers-color-scheme: dark)").matches
    : true;
}

/** 终端分区顶部的预览：字体 / 字号 / 调色板改了当场看得到，不必切到运行页开一个标签。
 *  底与字色取主题的 editor-bg/fg 令牌（深色主题与终端 XTERM_BG_FG 逐字相同，浅色主题终端
 *  另取近白，差在肉眼分辨以下），ANSI 色取实际生效的调色板；中文行验证 CJK 回退 */
export function TerminalPreview({
  family,
  fontSize,
  paletteId,
}: {
  family: string;
  fontSize: number;
  paletteId: string;
}) {
  const p = XTERM_PALETTES[paletteId] ?? XTERM_PALETTES["dark-plus"];
  const lines: { text: string; color?: string }[][] = [
    [{ text: "~/thesis ", color: p.blue }, { text: "$ ", color: p.brightBlack }, { text: "git status --short" }],
    [{ text: " M ", color: p.red }, { text: "manuscript/intro.md" }],
    [{ text: "?? ", color: p.red }, { text: "data/cleaned.csv" }],
    [{ text: "✓ ", color: p.green }, { text: "12 项检查通过  " }, { text: "⚠ 1 条警告", color: p.yellow }],
    [{ text: "→ ", color: p.cyan }, { text: "读取 references.bib  " }, { text: "0O 1lI {}[]", color: p.magenta }],
  ];
  return (
    <div
      aria-label="终端预览"
      role="img"
      className="mb-3 overflow-hidden rounded-xl px-4 py-3 ring-1 ring-hairline"
      style={{
        background: "var(--color-editor-bg)",
        color: "var(--color-editor-fg)",
        fontFamily: terminalFontStack(family, monoFallbackStack()),
        fontSize: `${Math.min(18, Math.max(11, fontSize))}px`,
        lineHeight: 1.35,
      }}
    >
      {lines.map((segs, i) => (
        <div key={i} className="whitespace-pre">
          {segs.map((seg, j) => (
            <span key={j} style={seg.color ? { color: seg.color } : undefined}>
              {seg.text}
            </span>
          ))}
        </div>
      ))}
    </div>
  );
}

// fieldClass 自带 w-full：本页 Row 右列是收缩到内容的 auto 列，定宽控件（w-20/w-24/w-40）
// 追加的宽度类在 Tailwind 排序中会被 w-full 覆盖，故用去掉 w-full 的本页变体保持原宽度
// 2026-10-29 起设置页借鉴 Claude 设置页：输入 / 下拉为细边框、透明底、32px（原 10-18 的抬底胶囊 36px）
export const fieldFixed = fieldClass
  .replace("w-full ", "")
  .replace("rounded-md", "rounded-lg")
  .replace("bg-canvas", "bg-canvas/75")
  .replace("py-1.5", "h-8");

/** 设置页按钮：细边按钮（同 Claude 设置页），行内操作与节标题动作统一一档 */
export const ghostActionClass = paneOutlineButtonClass;
export const secondaryActionClass = paneOutlineButtonClass;
export const rowActionClass = paneOutlineButtonClass;

/** 依赖体检指引文案的平台参数（installGuidance 显式传参，纯逻辑不读平台） */
const DEP_PLATFORM: DepPlatform = IS_MAC ? "mac" : IS_WINDOWS ? "win" : "linux";

/** 依赖体检单行状态：ok = ✓ + 版本 + 路径；缺失/CLT stub = ✗ + 说明 +
 *  一键安装钮（渠道允许时）或指引文案；安装进行/结果跟随该行展示 */
export function DepStatusLine({
  label,
  purpose,
  busy = false,
  item,
  tool,
  channel,
  entry,
  onInstall,
}: {
  label: string;
  /** 白话用途（普通用户不认识 PyMuPDF / Pillow 这类名字），缺失时跟在名字后面 */
  purpose?: string;
  /** 同一批安装正在别的行进行（拼图两库一起装），本行按钮也锁住 */
  busy?: boolean;
  item: DepItemDto;
  tool: DepTool;
  channel: string;
  entry: DepInstallEntry;
  onInstall: (tool: DepTool) => void;
}) {
  if (item.status === "ok") {
    return (
      <div className="flex items-center gap-2 py-1 text-xs">
        <span className="shrink-0 text-ok-text">✓</span>
        <span className="shrink-0 text-l2">{label}</span>
        <span className="max-w-[45%] shrink-0 truncate text-l4" title={item.version ?? undefined}>
          {item.version ?? "版本未知"}
        </span>
        {item.path && (
          <span className="min-w-0 truncate font-mono text-l4" title={item.path}>
            {item.path}
          </span>
        )}
      </div>
    );
  }
  const reason = depMissingReason(item);
  const hint = installButtonHint(tool, item.prereq, channel);
  return (
    <div className="py-1 text-xs">
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-err-text">✗</span>
        <span className="text-l2">{label}</span>
        {purpose && <span className="text-l3">{purpose}</span>}
        <span className="text-l4">{reason}</span>
        {/* 有具体原因（如残留环境变量）时装不装都一样，不给安装按钮误导人去重装 */}
        {item.note ? null : canOneClickInstall(tool, channel, item.prereq) ? (
          <>
            <button
              onClick={() => onInstall(tool)}
              disabled={entry.running || busy}
              className={`${rowActionClass} shrink-0`}
            >
              {entry.running || busy
                ? "安装中…"
                : item.status === "clt_stub"
                  ? "安装"
                  : "一键安装"}
            </button>
            {hint && !entry.running && !busy && <span className="text-l4">{hint}</span>}
          </>
        ) : (
          <span className="text-l4">
            {installGuidance(tool, channel, DEP_PLATFORM, item.prereq)}
          </span>
        )}
      </div>
      <DepInstallLog entry={entry} />
    </div>
  );
}

/** 版本行的构建信息：macOS aarch64 标「Apple 芯片」——用户看得懂的叫法；
 *  Intel 自构建版在这里就能认出来，不用撞「平台不在更新清单」的错 */
export function buildInfoSuffix(
  b: { os: string; arch: string; channel: string } | null,
): string | undefined {
  if (!b) return undefined;
  const os = b.os === "macos" ? "macOS" : b.os === "windows" ? "Windows" : b.os;
  const arch =
    b.os === "macos" && b.arch === "aarch64"
      ? "Apple 芯片"
      : b.arch === "x86_64"
        ? "x64"
        : b.arch;
  return `${os} · ${arch}${b.channel === "dev" ? " · 开发模式" : ""}`;
}

/** 「开源许可与致谢」只读浮层：复用全站 Modal 壳（Esc / 遮罩 / 关闭钮 + 焦点陷阱）。
 *  内容与帮助菜单 → 关于的许可内页同一个组件（ThirdPartyNotices）：致谢与数据来源一页、
 *  组件许可一页（可搜索） */
export function NoticesOverlay({ text, onClose }: { text: string; onClose: () => void }) {
  return (
    <Modal
      open
      onClose={onClose}
      title="开源许可与致谢"
      description="Mesa 按 Apache-2.0 发布；下面是它用到的开源组件、字体与数据来源。"
      size="lg"
    >
      <ThirdPartyNotices text={text} />
    </Modal>
  );
}

/** 分区内的小节标题：紧贴下方圆角分组设置卡 */
export function SubHeading({ title, hint }: { title: string; hint?: string }) {
  return (
    <div data-setting-heading={title} className="mb-2 mt-6 px-0.5 first:mt-0">
      <h3 className="text-sm font-medium text-l1">{title}</h3>
      {hint && <p className="mt-0.5 text-xs leading-5 text-l3">{hint}</p>}
    </div>
  );
}

/** 标签旁的 ⓘ：说不完的说明挂在它的悬浮上，可聚焦，键盘与读屏也拿得到全文（Row 与 Card 共用） */
function InfoTip({ text }: { text: string }) {
  return (
    <span
      tabIndex={0}
      role="img"
      aria-label={text}
      title={text}
      className="inline-flex shrink-0 cursor-help rounded-sm text-l4 outline-none hover:text-l2 focus-visible:text-l1 focus-visible:ring-1 focus-visible:ring-field"
    >
      <Info aria-hidden="true" className="h-3 w-3" />
    </span>
  );
}

/** 成组编辑器：头 = 标题 + 一句说明 + 右侧动作，下面收进圆角 .ccode-well 卡片 */
export function Card({
  title,
  hint,
  hintTitle,
  action,
  children,
}: {
  title?: React.ReactNode;
  hint?: React.ReactNode;
  /** 同 Row 的 labelTitle：一句 hint 说不完的，挂在标题旁的 ⓘ 上 */
  hintTitle?: string;
  action?: React.ReactNode;
  children: React.ReactNode;
}) {
  return (
    <div
      data-setting-card={typeof title === "string" ? title : undefined}
      className="mt-6 first:mt-0"
    >
      {(title || action) && (
        <div className="mb-2 flex items-start justify-between gap-3 px-0.5">
          <div className="min-w-0">
            {title && (
              <div className="flex items-center gap-1.5 text-sm font-medium text-l1">
                <span>{title}</span>
                {hintTitle && <InfoTip text={hintTitle} />}
              </div>
            )}
            {hint && <p className="mt-0.5 text-xs leading-5 text-l3">{hint}</p>}
          </div>
          {action && <div className="flex shrink-0 items-center gap-2">{action}</div>}
        </div>
      )}
      <div className="ccode-well overflow-hidden rounded-xl border border-hairline px-4 py-1.5">{children}</div>
    </div>
  );
}

/** 卡内列表行：功能名在左、控件靠右，宽屏由外层 grid 排成双列 */
export function CardRow({
  label,
  hint,
  title,
  children,
}: {
  label: string;
  hint?: string;
  title?: string;
  children: React.ReactNode;
}) {
  return (
    <div
      data-setting-control={label}
      className="group flex min-h-11 items-center justify-between gap-3 border-b border-hairline py-2.5 last:border-b-0"
    >
      <div className="min-w-0" title={title}>
        <div className="truncate text-sm font-medium text-l1">{label}</div>
        {hint && <p className="mt-0.5 truncate text-xs leading-4 text-l3">{hint}</p>}
      </div>
      <div className="flex shrink-0 items-center gap-2">{children}</div>
    </div>
  );
}

export function Row({
  label,
  hint,
  labelTitle,
  extra,
  align = "center",
  disabled = false,
  children,
}: {
  label: string;
  hint?: string;
  /** 文案克制（v3.88）：说不完的机制说明压成一句 hint，全文挂标签旁的 ⓘ 上悬浮可读 */
  labelTitle?: string;
  /** 行下方全宽区域（如字体安装的流式输出），不传不渲染 */
  extra?: React.ReactNode;
  /** 右侧控件高于一行（按钮 + 折叠 / 候选列表 / 图标块）时用 start：
   *  居中会让左标签掉到控件中段，看着和首个控件对不齐 */
  align?: "center" | "start";
  /** 前置条件不满足：整行弱化且不可点（灵动岛组在非隐藏导航形态下） */
  disabled?: boolean;
  children: React.ReactNode;
}) {
  return (
    <div
      data-setting-control={label}
      aria-disabled={disabled || undefined}
      className={`flex flex-wrap gap-x-6 gap-y-2 py-3.5 ${
        align === "center" ? "items-center" : "items-start"
      } ${disabled ? "pointer-events-none opacity-50" : ""}`}
    >
      <div className={`min-w-[12rem] flex-1 ${align === "start" ? "pt-1" : ""}`}>
        <div className="flex items-center gap-1.5 text-sm font-medium text-l1">
          <span>{label}</span>
          {labelTitle && <InfoTip text={labelTitle} />}
        </div>
        {hint && <p className="mt-0.5 max-w-xl text-xs leading-relaxed text-l3">{hint}</p>}
      </div>
      <div className="flex min-w-0 max-w-full flex-wrap items-center justify-end gap-2">{children}</div>
      {extra && <div className="min-w-0 basis-full">{extra}</div>}
    </div>
  );
}
(Row as { isSettingRow?: boolean }).isSettingRow = true;

/** 连续的 Row 收进圆角 .ccode-well 设置分组卡，内部发丝线分隔 */
export function RowGroup({ children }: { children: React.ReactNode }) {
  return (
    <div className="ccode-well mt-2 divide-y divide-hairline overflow-hidden rounded-xl border border-hairline px-4">
      {children}
    </div>
  );
}

/** 展开 Fragment 后，把相邻的 Row / TerminalShellRow 合成一个 RowGroup；其余（SubHeading / Card / 自定义块）原样。 */
export function groupRows(children: React.ReactNode): React.ReactNode[] {
  const flat: React.ReactNode[] = [];
  const collect = (nodes: React.ReactNode) => {
    React.Children.forEach(nodes, (child) => {
      if (React.isValidElement<{ children?: React.ReactNode }>(child) && child.type === React.Fragment) {
        collect(child.props.children);
      } else if (child !== null && child !== undefined && typeof child !== "boolean") {
        flat.push(child);
      }
    });
  };
  collect(children);
  const out: React.ReactNode[] = [];
  let run: React.ReactElement[] = [];
  const flush = () => {
    if (run.length === 0) return;
    out.push(<RowGroup key={`rows-${out.length}`}>{run}</RowGroup>);
    run = [];
  };
  for (const child of flat) {
    if (
      React.isValidElement(child) &&
      (child.type === Row || (child.type as { isSettingRow?: boolean })?.isSettingRow === true)
    ) {
      run.push(child);
    } else {
      flush();
      out.push(child);
    }
  }
  flush();
  return out;
}

/** 应用图标外观三选一（设置 → 外观）。「跟随系统」预览深浅各半，说明它会自己变 */
const APP_ICON_STYLES: { id: "system" | "dark" | "light"; label: string }[] = [
  { id: "system", label: "跟随系统" },
  { id: "dark", label: "深色" },
  { id: "light", label: "浅色" },
];

export function AppIconPicker({
  value,
  onChange,
}: {
  value: "system" | "dark" | "light";
  onChange: (style: "system" | "dark" | "light") => void;
}) {
  return (
    <div role="radiogroup" aria-label="应用图标" className="flex flex-wrap gap-2">
      {APP_ICON_STYLES.map((opt) => {
        const selected = value === opt.id;
        return (
          <button
            key={opt.id}
            type="button"
            role="radio"
            aria-checked={selected}
            onClick={() => onChange(opt.id)}
            className={`flex w-[5.5rem] flex-col items-center gap-1.5 rounded-md px-2 pb-1.5 pt-2.5 text-xs transition-colors ${
              selected
                ? "bg-seg-sel text-l1 ring-2 ring-l1"
                : "text-l3 ring-1 ring-hairline hover:bg-hover hover:text-l1"
            }`}
          >
            {opt.id === "system" ? (
              <span aria-hidden="true" className="relative h-10 w-10">
                <img src={appIconDark} alt="" className="absolute inset-0 h-10 w-10 [clip-path:inset(0_50%_0_0)]" />
                <img src={appIconLight} alt="" className="absolute inset-0 h-10 w-10 [clip-path:inset(0_0_0_50%)]" />
              </span>
            ) : (
              <img
                src={opt.id === "dark" ? appIconDark : appIconLight}
                alt=""
                aria-hidden="true"
                className="h-10 w-10"
              />
            )}
            {opt.label}
          </button>
        );
      })}
    </div>
  );
}

export function TopbarQuickActionsSettingsCard({ light }: { light: boolean }) {
  const enabledIds = useSyncExternalStore(
    subscribeTopbarQuickActions,
    getTopbarQuickActionsSnapshot,
    getTopbarQuickActionsSnapshot,
  );
  const chromeHidden = useAppStore((s) => s.chromeHidden);
  const orderedDefs = [
    ...enabledIds
      .map((id) => TOPBAR_QUICK_ACTIONS.find((a) => a.id === id))
      .filter((a): a is (typeof TOPBAR_QUICK_ACTIONS)[number] => Boolean(a)),
    ...TOPBAR_QUICK_ACTIONS.filter((a) => !enabledIds.includes(a.id)),
  ];

  return (
    <Card
      title="顶栏快捷操作"
      hint="显示在右上角，右键任意图标也能随时勾选或调顺序；全部关闭即保持极简"
      action={
        !isDefaultTopbarQuickActions(enabledIds) ? (
          <button
            type="button"
            className={`${ghostActionClass} shrink-0 text-xs`}
            onClick={() => resetTopbarQuickActions()}
          >
            恢复默认
          </button>
        ) : undefined
      }
    >
      <div className="divide-y divide-hairline/70">
        {orderedDefs.map((item) => {
          const idx = enabledIds.indexOf(item.id);
          const selected = idx >= 0;
          const Icon = topbarQuickActionIcon(item.id, { light, chromeHidden });
          return (
            <div
              key={item.id}
              className="flex min-h-11 items-center justify-between gap-3 py-2"
            >
              <div className="flex min-w-0 items-center gap-2.5">
                <Icon
                  size={15}
                  strokeWidth={1.6}
                  aria-hidden="true"
                  className={`shrink-0 transition-colors ${
                    selected ? "text-l2" : "text-l4"
                  }`}
                />
                <div className="min-w-0">
                  <div
                    className={`truncate text-xs font-medium transition-colors ${
                      selected ? "text-l1" : "text-l3"
                    }`}
                  >
                    {item.label}
                  </div>
                  <div className="truncate text-micro text-l4">{item.desc}</div>
                </div>
              </div>
              <div className="flex shrink-0 items-center gap-1.5">
                {selected && enabledIds.length > 1 && (
                  <div className="flex items-center gap-0.5">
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
                      className="flex size-6 items-center justify-center rounded-md text-l4 transition-colors hover:bg-hover hover:text-l1 disabled:opacity-30"
                    >
                      <ArrowUp size={12} strokeWidth={1.8} aria-hidden="true" />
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
                      className="flex size-6 items-center justify-center rounded-md text-l4 transition-colors hover:bg-hover hover:text-l1 disabled:opacity-30"
                    >
                      <ArrowDown size={12} strokeWidth={1.8} aria-hidden="true" />
                    </button>
                  </div>
                )}
                <Toggle
                  label={`在顶栏显示${item.label}`}
                  checked={selected}
                  onChange={() =>
                    setTopbarQuickActions(
                      toggleTopbarQuickAction(enabledIds, item.id),
                    )
                  }
                />
              </div>
            </div>
          );
        })}
      </div>
    </Card>
  );
}
