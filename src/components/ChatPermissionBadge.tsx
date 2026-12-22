import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Check } from "lucide-react";
import { confirmDialog } from "./ConfirmDialog";
import { useMenuKeyNav } from "../menu-key-nav";
import { clipBounds, pickPopoverSide } from "../popover-side";
import type { StarterContext } from "../chat-empty-start";
import type { CliPermissionNote, NativePermissionMode } from "../pages/TerminalPage";
import type { InSessionPermission } from "../switch-strategy";

type Permission = "discuss" | "write_tree";
export type PermissionTier = "discuss" | NativePermissionMode;
type Tier = PermissionTier;

/** 四档的名字与说明：聊天输入框左下的菜单、终端启动栏「权限」格、「这次启动」信息卡共用 */
export const PERMISSION_TIERS: { id: Tier; label: string; desc: string }[] = [
  // 2026-10-26 由「只讨论」改名：多数家的这一档是计划模式，方案写好点头就能在同一段对话里开工，「只讨论」说不准了。
  // 目标 / 聊想法里的「只讨论」是另一回事（不开工、没有验收环），名字不跟着改（store.PendingTerminal.discussOnly）
  { id: "discuss", label: "先出方案", desc: "先看、先出方案，你点头前不改文件、不跑命令" },
  { id: "ask", label: "请求批准", desc: "改文件、跑命令前都先问你" },
  { id: "auto", label: "帮我批准", desc: "日常操作自动放行，有风险才问你" },
  { id: "full", label: "完全访问", desc: "改文件、跑命令都不再问你" },
];

/** 权限菜单内每档右侧的一句极短说明（不额外加抬头和脚注） */
const PERMISSION_SHORT_DESC: Record<Tier, string> = {
  discuss: "只读规划，不改文件",
  ask: "改文件、跑命令先问",
  auto: "常规放行，风险才问",
  full: "全部操作不再询问",
};

/**
 * 权限符号「界线」（2026-10-22 用户选定方案 A，不与 Codex 的眼睛 / 手掌 / 盾牌撞）：竖线是「要你点头的那条线」，
 * 小块是 Mesa 的光标（M▁ 那一道）。空心块停在线外 = 只看不动；实心块抵住线 = 到线前先问；
 * 线只剩上半截、块从下面过去 = 日常的自己过；线没了、块走远 = 不再问。颜色跟随文字（完全访问由调用方染 caution）
 */
export function PermissionGlyph({ tier, className = "" }: { tier: Tier | null; className?: string }) {
  const block = (x: number, hollow = false) =>
    hollow ? (
      <rect x={x} y="9.6" width="7" height="4" rx="1.2" fill="none" stroke="currentColor" strokeWidth="1.4" />
    ) : (
      <rect x={x} y="9.6" width="7" height="4" rx="1.2" fill="currentColor" />
    );
  const wall = <path d="M13 2v12" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />;
  return (
    <svg viewBox="0 0 20 16" width="17" height="14" aria-hidden="true" className={`shrink-0 ${className}`}>
      {tier === "discuss" && (
        <>
          {wall}
          {block(2.6, true)}
        </>
      )}
      {(tier === "ask" || tier === null) && (
        <>
          {wall}
          {block(4.6)}
        </>
      )}
      {tier === "auto" && (
        <>
          <path d="M13 2v6" stroke="currentColor" strokeWidth="1.8" strokeDasharray="2 2" />
          {block(9.5)}
        </>
      )}
      {tier === "full" && (
        <>
          <path d="M1.5 11.6h8" stroke="currentColor" strokeWidth="1.4" strokeDasharray="1.5 2" opacity="0.6" />
          {block(12.6)}
        </>
      )}
    </svg>
  );
}

/**
 * 换到某一档前要不要确认：完全访问一律二次确认（danger）；Agent 正在运行时换任何一档都要说明「会重开」。
 * 返回 false = 用户取消。聊天输入框与终端启动栏 / 「这次启动」卡同一套话术。
 */
export async function confirmPermissionChoice(
  agentLabel: string,
  id: PermissionTier,
  live: boolean,
  /** 聊天对话：完全访问按连接记住（chat-permission.ts rememberChatPermission），话术如实说 */
  remember = false,
): Promise<boolean> {
  const restartNote = live
    ? `\n\n要重开一次 ${agentLabel} 才生效，聊过的内容不会丢。`
    : "";
  if (id === "full") {
    const scope = remember
      ? "之后用这条连接开的对话也默认完全访问，换回别的档就不再带上"
      : "只对这一次对话生效";
    return confirmDialog(
      `开启完全访问？\n\n这次对话里 ${agentLabel} 删文件、装软件都不会先问你，${scope}。不确定就选「帮我批准」。${restartNote}`,
      { danger: true, confirmText: "开启完全访问" },
    );
  }
  if (!live) return true;
  return confirmDialog(
    `换成「${PERMISSION_TIERS.find((t) => t.id === id)?.label}」？${restartNote}`,
    { confirmText: "重开并换权限" },
  );
}

/** Mesa 记录的权限选择：手动选的 > 本机设置对应的；都没有 = 不知道 */
export function effectivePermissionTier(
  permission: Permission,
  mode: NativePermissionMode | null,
  note: CliPermissionNote | null,
): Tier | null {
  return permission === "discuss" ? "discuss" : (mode ?? note?.tier ?? null);
}

/**
 * 聊天输入框左下的权限徽标与菜单（docs/design-chat-layer.md §4.2；2026-10-22 第二版设计稿重做）。
 * 后三档是各家 CLI 的原生启动参数（agent_specs permission_args），只加在本次命令行、不改 CLI 配置；这家没有的档置灰。
 * 用户没手动选过 = 按本机设置启动：本机设置对应的那档标「本机设置」（cli_permission.rs 只读探查）。
 * 菜单不再是「图标 + 标题 + 说明 + 勾」（那是 Codex 的样子）：拿一件具体的事说明四档（示例按项目类型取，
 * chat-permission.ts），每档一行，选中靠整行铺 seg 底；符号是 Mesa 自己的「界线」。
 * 开聊后也能换：权限在启动参数里，换 = 停下 Agent、带新参数接回原对话（live.onRestart）；生成中不让换。
 */
export default function ChatPermissionBadge({
  agentLabel,
  agentId = null,
  permission,
  mode,
  modes,
  readonlySupported,
  note,
  editable,
  onPermission,
  live = null,
  inline = null,
  observed = null,
  cycleHint = false,
  flash = false,
  remember = false,
  align = "left",
}: {
  agentLabel: string;
  /** 哪一家：只讨论那一档的说法按它分（Claude Code 的只讨论是计划模式，写完方案点头就开工） */
  agentId?: string | null;
  permission: Permission;
  /** 手动选的原生档；null = 按本机设置 */
  mode: NativePermissionMode | null;
  /** 这家能指定的原生档（DetectResult.permissionModes） */
  modes: string[];
  readonlySupported: boolean;
  note: CliPermissionNote | null;
  editable: boolean;
  onPermission?: (permission: Permission, mode?: NativePermissionMode | null, chosen?: Tier) => void | boolean | Promise<boolean>;
  /** Agent 正在运行：换权限要重开（busy = 这一轮还在生成，等它结束再换） */
  live?: { busy: boolean; onRestart: () => void } | null;
  /** 这家这个版本能在会话里直接换权限（switch-strategy inSessionPermissionSwitch）：不重开，回复中也能换；onSwitch 发命令 */
  inline?: { spec: InSessionPermission; onSwitch: (tier: "ask" | "auto" | "full") => void } | null;
  /** 这家在对话里只能用快捷键轮着换档（Claude / Gemini / Grok / CodeBuddy）：菜单底部说一句为什么要重开 */
  cycleOnly?: boolean;
  /** 从会话文件读到的实际档（Kimi / Codex）：有就写它，不加「已选 ·」 */
  observed?: "ask" | "auto" | "full" | null;
  /** 这段对话在哪类项目里：菜单拿哪件事举例 */
  context?: StarterContext;
  /** 输入框里 ⇧Tab 能轮换（开聊前）：菜单底部提一句 */
  cycleHint?: boolean;
  /** 刚切到完全访问：和输入框上沿那道细线同一次亮起、同一条曲线淡回灰字（useToneFlash） */
  flash?: boolean;
  /** 聊天对话：选完全访问会按连接记住，确认框如实说 */
  remember?: boolean;
  /** 菜单水平对齐边（在输入框右下角时传 right 防止向右溢出） */
  align?: "left" | "right";
}) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  useMenuKeyNav(menuRef, open);
  const [side, setSide] = useState<"above" | "below">("above");
  useLayoutEffect(() => {
    if (!open || !rootRef.current || !menuRef.current) return;
    setSide(
      pickPopoverSide(
        rootRef.current.getBoundingClientRect(),
        clipBounds(rootRef.current),
        menuRef.current.offsetHeight,
      ),
    );
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    window.addEventListener("mousedown", onDown, true);
    window.addEventListener("keydown", onKey, true);
    return () => {
      window.removeEventListener("mousedown", onDown, true);
      window.removeEventListener("keydown", onKey, true);
    };
  }, [open]);

  // 变成只显示（开始生成 / 不可改）时收起弹层，免得恢复可点时弹层带着旧状态冒出来。
  // 能在会话里直接换的家回复中也能点（2026-11-11 用户：AI 回复期间权限菜单不能点）
  const inSession = live && inline ? inline : null;
  const interactive = Boolean(inSession) || (!live?.busy && (editable || Boolean(live)));
  useEffect(() => {
    if (!interactive) setOpen(false);
  }, [interactive]);

  const followsLocal = permission !== "discuss" && mode === null;
  const current = observed ?? effectivePermissionTier(permission, mode, note);
  // 会话里能换的档（Kimi 的请求批准没有启动参数，但会话里能换）；先出方案总要重开，回复中不能换
  const inlineOk = (id: Tier) => id !== "discuss" && Boolean(inSession?.spec.picker?.tiers[id] ?? inSession?.spec.args?.[id]);
  const available = (id: Tier) =>
    inlineOk(id) || (!(live?.busy) && (id === "discuss" ? readonlySupported : modes.includes(id)));
  const cur = PERMISSION_TIERS.find((t) => t.id === current) ?? null;
  // 读得到实际档的家（Claude 跟会话文件、Kimi / Codex 读到了）不加「已选 ·」；读不到的写 Mesa 记录的选择
  const selectedOnly = Boolean(live && agentId && agentId !== "claude-code" && !observed);
  const label = `${selectedOnly ? "已选 · " : ""}${cur?.label ?? (followsLocal && note ? note.short : "默认权限")}`;
  const loud = current === "full";
  const settingExplain = followsLocal && note ? note.detail : (cur?.desc ?? `按 ${agentLabel} 自己的权限设置`);
  const explain = selectedOnly
    ? `Mesa 记录的权限选择。暂不能持续读取这家 CLI 的当前权限；在终端里改过后，以终端显示为准。\n${settingExplain}`
    : settingExplain;

  async function choose(id: Tier) {
    setOpen(false);
    if (id === current) {
      // 点的就是本机设置对应的那档：改成用参数固定（以后本机设置变了这段对话也不跟着变）；生效的权限没变，不重开
      if (followsLocal && id !== "discuss") onPermission?.("write_tree", id);
      return;
    }
    if (inSession && inlineOk(id) && id !== "discuss") {
      // 会话里直接换：不重开，完全访问照旧二次确认。能用启动参数指定的档记下档名，没有对应启动参数的档（如 Kimi 请求批准）
      // 清回 null 并把实际所选档传给记忆层，保证「换回别的档就不再带上完全访问」与停下后续聊一致
      if (!(await confirmPermissionChoice(agentLabel, id, false, remember))) return;
      if (await onPermission?.("write_tree", modes.includes(id) ? id : null, id) !== false) {
        inSession.onSwitch(id);
      }
      return;
    }
    if (!(await confirmPermissionChoice(agentLabel, id, Boolean(live), remember))) return;
    const applied = id === "discuss"
      ? await onPermission?.("discuss", null)
      : await onPermission?.("write_tree", id);
    if (applied !== false) live?.onRestart();
  }

  // 灰字（2026-10-23 用户：照 Claude 客户端，Bypass 也是灰的）。完全访问只在切到的那一下亮 caution，
  // 和输入框上沿细线同步淡掉（App.css .ccode-perm-flash）
  const chip = `flex h-6 shrink-0 items-center gap-1 rounded-md px-2 text-micro text-l3 transition-colors ${
    loud && flash ? "ccode-perm-flash" : ""
  }`;

  if (!interactive) {
    return (
      <span
        className={chip}
        title={live?.busy ? `${explain}\n正在生成，等这一轮结束再换权限` : explain}
      >
        <PermissionGlyph tier={current} />
        <span className="ccode-meta-perm">{label}</span>
      </span>
    );
  }

  return (
    <div ref={rootRef} className="relative shrink-0">
      <button
        type="button"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={`权限：${label}`}
        onClick={() => setOpen((v) => !v)}
        title={
          inSession
            ? `${explain}\n点击换权限（不用重开）`
            : live
            ? `${explain}\n点击换权限（会停下 Agent，再带新权限接回这段对话）`
            : `${explain}\n点击选择这次的权限${cycleHint ? "（输入框里 ⇧Tab 也能换）" : ""}`
        }
        className={`${chip} hover:bg-hover hover:text-l1 ${open ? "bg-hover" : ""}`}
      >
        <PermissionGlyph tier={current} />
        <span className="ccode-meta-perm">{label}</span>
      </button>
      {open && (
        <div
          ref={menuRef}
          role="menu"
          aria-label="权限档位"
          // 字号挂在容器上：全站 button { font: inherit } 会吞掉按钮自己的 text-*
          className={`absolute ${align === "right" ? "right-0" : "left-0"} z-30 w-[17.5rem] space-y-0.5 ccode-float-surface ccode-composer-popover p-1.5 text-sm whitespace-nowrap ${
            side === "below" ? "top-full mt-2" : "bottom-full mb-2"
          }`}
        >
          {PERMISSION_TIERS.map((t) => {
            const ok = available(t.id);
            const selected = current === t.id;
            const danger = t.id === "full";
            const rowTitle = ok
              ? t.desc
              : live?.busy && (t.id === "discuss" ? readonlySupported : modes.includes(t.id))
                ? "这一轮结束后再换"
                : `${agentLabel} 没有这一档`;
            return (
              <button
                key={t.id}
                type="button"
                role="menuitemradio"
                aria-checked={selected}
                disabled={!ok}
                onClick={() => void choose(t.id)}
                title={rowTitle}
                className={`flex w-full items-center gap-2.5 rounded-md px-2 py-1.5 text-left outline-none transition-colors disabled:cursor-not-allowed disabled:opacity-40 ${
                  selected
                    ? danger
                      ? "ccode-popover-row-caution text-l1"
                      : "ccode-popover-row-active text-l1"
                    : "text-l2 hover:bg-hover hover:text-l1 focus-visible:bg-hover"
                }`}
              >
                <span
                  className={`flex size-6 shrink-0 items-center justify-center rounded-md ${
                    danger
                      ? selected
                        ? "bg-caution-text/15 text-caution-text"
                        : "bg-l1/[0.045] text-caution-text"
                      : selected
                        ? "bg-l1/[0.07] text-l1"
                        : "bg-l1/[0.04] text-l3"
                  }`}
                >
                  <PermissionGlyph tier={t.id} />
                </span>
                <span className="min-w-0 flex-1">
                  <span className={`block leading-[18px] ${selected ? "font-medium text-l1" : ""}`}>{t.label}</span>
                  <span className={`block truncate text-micro leading-4 ${selected ? "text-l3" : "text-l4"}`}>
                    {PERMISSION_SHORT_DESC[t.id]}
                  </span>
                </span>
                <Check
                  size={14}
                  strokeWidth={2.2}
                  aria-hidden="true"
                  className={`shrink-0 ${
                    selected ? (danger ? "text-caution-text" : "text-cta-pill-text") : "invisible"
                  }`}
                />
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}
