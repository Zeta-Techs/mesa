import type { ChatChannelSnapshot } from "../chat-channel";
import { officialModelLabel, type OfficialAliasTable } from "../official-model-names";
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from "react";
import { invoke } from "@tauri-apps/api/core";
import { ArrowLeftRight, Check, ChevronDown, ChevronLeft, ChevronRight, History, Info, Lock } from "lucide-react";
import { AGENTS } from "../types";
import type { DetectResult, ModelCapabilityDto, Profile } from "../types";
import { useAppStore } from "../store";
import { useMenuKeyNav } from "../menu-key-nav";
import { useRuntimeModelEffort } from "../runtime-model-effort";
import { connectionModels, readModelHistory } from "../model-history";
import { nonChatReason } from "../model-kinds";
import { modelCapsLabel } from "../model-caps-label";
import { clipBounds, pickPopoverSide, popoverRoom } from "../popover-side";
import ContextRing from "./ContextRing";
import type { ContextSnapshot } from "../composer-assist";
import EffortMark from "./EffortMark";
import { effortDepth, effortTone } from "../effort-depth";
import type { LaunchCombo } from "../launch-combos";
import { breakdownRequest } from "../context-breakdown";
import { ChatBetaNotes, useChatBeta, type NativeModeToggle } from "./ChatBetaBadge";
import RelayPicker, { AgentMark, type RelayMenuProps } from "./RelayPicker";
import { confirmDialog } from "./ConfirmDialog";
import { HoverTip, useHoverTip } from "./HoverTip";
import type {
  LaunchPickState,
  NativePermissionMode,
  TabStatus,
} from "../pages/TerminalPage";

/** 进程已退出、还能接着聊时：选「接着聊用哪个模型 / 思考档」（写标签的启动选择，下次启动生效） */
export interface NextLaunchPick {
  models: string[];
  model: string;
  onModel: (model: string) => void;
  effortLevels: string[];
  effort: string;
  onEffort: (level: string) => void;
}

type LaunchProps = {
  kind: "launch";
  pick: LaunchPickState;
  onAgent: (id: string) => void;
  onProfile: (id: string) => void;
  onModel: (model: string) => void;
  onEffort: (level: string) => void;
  onPermission: (permission: "discuss" | "write_tree", mode?: NativePermissionMode | null) => void;
  /** 「最近在这个项目用过」的搭配（launch-combos.ts；连接已删的调用方先滤掉） */
  combos?: LaunchCombo[];
  /** 搭配标题里的项目名 */
  combosWhere?: string | null;
  /** 点一套搭配：Agent + 连接 + 模型 + 思考档一起换 */
  onCombo?: (combo: LaunchCombo) => void;
} & SharedProps;

export type { RelayMenuProps };

type SharedProps = {
  /** 换一家接着做；没有记录（新对话）或自定义运行时不传 */
  relay?: RelayMenuProps | null;
  channel?: ChatChannelSnapshot | null;
  live?: boolean;
  /** 输入框里有要模型看的图（plain = 普通图片附件；marks = 接着改的图上画了标注）：看不了图的模型在名单里标出来，
   *  当前模型看不了时经 onImageWarning 告诉输入框。接着改的图没标过不算（只交路径给出图工具，chat-image.ts composerImageKind） */
  imageKind?: "plain" | "marks" | null;
  onImageWarning?: (warning: string | null) => void;
  /** 菜单底部「测试版」那一行点开后的「切到终端」 */
  onOpenTerminal?: () => void;
  /** 同一处的「原生模式」开关（这家已点亮才给，chat-fidelity.ts nativeModeAvailable） */
  native?: NativeModeToggle | null;
  /** 在终端启动面板中使用时隐藏聊天层兼容/测试版说明角标 */
  hideChatBeta?: boolean;
  /** 菜单水平对齐边（嵌套输入台左下角传 left，避免向左溢出） */
  align?: "left" | "right";
  /** 菜单展开/收起时通知调用方（用于让输入框右上沿边宠物自动淡退让位） */
  onOpenChange?: (open: boolean) => void;
};

type RuntimeProps = {
  kind: "runtime";
  status: TabStatus | null;
  profileModels: string[];
  modelSwitch: DetectResult["modelSwitch"];
  effort: DetectResult["effort"];
  submitCsiU: boolean;
  onTuiCommand: (cmd: string) => void;
  /** 唤起 CLI 自己的选择器之后：露出下方终端（选择器可能很长，聊天层的确认卡不一定认得全） */
  onPicker?: () => void;
  next?: NextLaunchPick | null;
  /** 上一轮请求喂进去的 token（输入 + 缓存），画上下文用量圆环用；没有为 null */
  contextUsed?: number | null;
  /** 原生通道上报的上下文窗口上限兜底（模型能力库查不到窗口时用） */
  contextWindowFallback?: number | null;
  /** 上一轮上下文快照（缓存复用 / 新增输入 / 压缩次数） */
  contextSnapshot?: ContextSnapshot | null;
  /** 圆环画在芯片右边；芯片挂进底部状态栏时由状态栏画（它手里有本段用量和连接名），这里传 false */
  showRing?: boolean;
  /** 上下文浮层里的「压缩上下文」（斜杠面板 Mesa 组同一个动作；这家没有压缩命令或没在运行时不给） */
  onCompact?: (() => void) | null;
  /** 停下 Agent、带新模型 / 思考档接回原对话（会写回 CLI 全局配置的切换走这条，switch-strategy.ts） */
  onRelaunch?: (patch: { model?: string; effort?: string | null }) => void;
  /** 原生模式会话内原地热切模型 / 思考档（ACP / Claude 原生，不重启进程） */
  onInlineSwitch?: (patch: { model?: string; effort?: string | null }) => void | Promise<boolean>;
  /** 换同家另一条连接接着这段对话（标签动作 switchConnection：停下、换连接、按原会话接回）；没有会话可接回时不传 */
  onSwitchConnection?: ((profileId: string) => void) | null;
  /** 正在生成：换连接会打断这一轮，置灰（同「换权限」） */
  busy?: boolean;
} & SharedProps;

/** 菜单最高多少（px）：合并模型列表与星尘思考滑块后保留充裕名单滚区 */
const MENU_CAP = 520;

/**
 * 聊天输入框右下的「模型 · 思考」菜单（docs/design-chat-layer.md §4.3）：开聊前、运行中、停了可接着聊三种情形
 * 同一个单栏菜单——顶部一行「Agent · 配置」（开聊前点进二级换），中间模型（名字下一行是能力灰字），下面思考强度滑块，
 * 底部只在需要时写一两行说明（完整原委在悬停提示）。行的样子与左下权限菜单同一套（2026-10-18 审美一轮）。原先开聊前是四栏宽弹层、开聊后是另一个窄菜单，用户要学两次（2026-10-17 用户确认第一期）。
 * 运行中的显示与切换和终端底栏同一份（runtime-model-effort.ts）；模型名以屏上读回为准，未读回标「待确认」。
 */
export default function ChatModelMenu(props: LaunchProps | RuntimeProps) {
  const launch = props.kind === "launch" ? props : null;
  const runtime = props.kind === "runtime" ? props : null;
  // Codex 会话里存的图（2026-11-11）：上下文圆环到 8MB 变橙并说明；每轮用量变了再读一次（后端按文件大小与修改时间缓存）
  const [imageBytes, setImageBytes] = useState<number | null>(null);
  const imgAgent = runtime?.status?.agentId ?? null;
  const imgSession = runtime?.status?.sessionId ?? null;
  const imgTick = runtime?.contextUsed ?? null;
  useEffect(() => {
    if (imgAgent !== "codex" || !imgSession) {
      setImageBytes(null);
      return;
    }
    let stale = false;
    void invoke<number>("session_image_bytes", { agent: imgAgent, sessionId: imgSession })
      .then((b) => {
        if (!stale) setImageBytes(b);
      })
      .catch(() => {});
    return () => {
      stale = true;
    };
  }, [imgAgent, imgSession, imgTick]);
  const [open, setOpen] = useState(false);
  // 2026-12-06 合并主屏：模型名单与方案 B 星尘思考滑块同屏呈现，换 Agent / 连接 / 接力走二级子屏
  const [view, setView] = useState<"main" | "who" | "beta" | "relay" | "conn">("main");
  const onOpenChange = props.onOpenChange;
  useEffect(() => {
    onOpenChange?.(open);
    return () => {
      if (open) onOpenChange?.(false);
    };
  }, [open, onOpenChange]);
  const rootRef = useRef<HTMLDivElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  useMenuKeyNav(menuRef, open, view);
  // 下面放得下就往下开（开聊前输入框在屏幕中间），贴底时往上（popover-side.ts，2026-10-18 用户）。
  // 两边都放不下时按那一边的空间限高，中间的名单区自己滚动，不再溢出窗口（2026-10-20 用户）
  const bodyRef = useRef<HTMLDivElement>(null);
  const [side, setSide] = useState<"above" | "below">("above");
  const [room, setRoom] = useState(MENU_CAP);
  useLayoutEffect(() => {
    if (!open) return;
    const place = () => {
      const menu = menuRef.current;
      if (!rootRef.current || !menu) return;
      const anchor = rootRef.current.getBoundingClientRect();
      const body = bodyRef.current;
      // 已被限高时 offsetHeight 偏小：滚动区按内容全高补回来，才是「不限高要多高」
      const natural = menu.offsetHeight + (body ? body.scrollHeight - body.clientHeight : 0);
      // 边界按看得见的区域算（运行页在顶栏下面，按整个窗口算会顶出去被盖住）
      const bounds = clipBounds(rootRef.current);
      const s = pickPopoverSide(anchor, bounds, Math.min(natural, MENU_CAP));
      setSide(s);
      setRoom(popoverRoom(anchor, bounds, s, MENU_CAP));
    };
    place();
    // 打开时把当前选中的那一行滚进可视区（名单长、选的在后面时）
    const body = bodyRef.current;
    const selected = body?.querySelector<HTMLElement>('[data-selected="true"]');
    if (body && selected) {
      const top = selected.offsetTop; // 滚动区自带 relative，offsetTop 就是相对它的
      if (top + selected.offsetHeight > body.clientHeight) body.scrollTop = top - body.clientHeight / 2;
    }
    window.addEventListener("resize", place);
    return () => window.removeEventListener("resize", place);
  }, [open, view]);
  const profiles = useAppStore((s) => s.profiles);
  const agents = useAppStore((s) => s.agents);

  const status = runtime?.status ?? null;
  const rt = useRuntimeModelEffort({
    status,
    profileId: status?.profileId ?? null,
    launchModel: status?.launchModel ?? null,
    modelSwitch: runtime?.modelSwitch ?? null,
    effort: runtime?.effort ?? null,
    submitCsiU: runtime?.submitCsiU ?? false,
    send: runtime?.onTuiCommand,
    relaunch: runtime?.onRelaunch,
    channel: props.channel ?? null,
    inlineSwitch: runtime?.onInlineSwitch,
  });
  // 换了要重开接回、而这一轮还在生成：先不让换（重开会打断这一轮）；Codex 这类生成中不收切换命令的同样等
  const relaunchWaiting = Boolean(runtime) && rt.relaunchBlocked && (rt.modelWaitsForTurn || rt.effortWaitsForTurn);

  useEffect(() => {
    if (!open) {
      setView("main");
      return;
    }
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

  const live = Boolean(status?.running && status.ptyId);
  const next = runtime && !live ? (runtime.next ?? null) : null;
  const agentId = launch ? launch.pick.agentId : (status?.agentId ?? "");
  const profileId = launch ? launch.pick.profileId : (status?.profileId ?? "");
  const agentLabel = AGENTS.find((a) => a.id === agentId)?.label ?? (agentId || "选择 Agent");
  const profile = profiles.find((p) => p.id === profileId);
  const profileLabel = launch
    ? (launch.pick.profiles.find((p) => p.value === profileId)?.label ?? "选择配置")
    : (profile?.name ?? "");
  // 运行中 / 停了可接着聊：同家其他连接（与终端「这次启动」卡同一口径：同 Agent、不是当前这条、没被隐藏）
  const hiddenProfiles = useAppStore((s) => s.settings?.hiddenProfiles);
  const switchConn = runtime?.onSwitchConnection ?? null;
  const connAlternatives = switchConn
    ? profiles.filter((p) => p.agent === agentId && p.id !== profileId && !(hiddenProfiles ?? []).includes(p.id))
    : [];
  const beta = useChatBeta(agentId || null, Boolean(props.native?.on));
  // 连接名不再单写在底栏（2026-10-23）：芯片悬停里带上「经哪条连接」
  const via = profileLabel && profileId ? ` · 经「${profileLabel}」` : "";

  // ---- 模型名单与当前模型（三种情形各取各的来源，名单同源 model-history.ts） ----
  let models: string[];
  let currentModel: string;
  if (launch) {
    models = launch.pick.models;
    currentModel = launch.pick.model.trim() || models[0] || "";
  } else if (next) {
    models = next.models;
    currentModel = next.model.trim() || models[0] || "";
  } else {
    const profileBase = runtime?.profileModels ?? [];
    const base = profileBase.length > 0 ? profileBase : (props.channel?.nativeConfig?.models ?? []);
    const canonicalShown = rt.shownModel
      ? (base.find((m) => m.toLowerCase() === rt.shownModel.toLowerCase()) ?? rt.shownModel)
      : "";
    models = connectionModels(
      canonicalShown && !base.includes(canonicalShown) ? [canonicalShown, ...base] : base,
      readModelHistory(agentId, status?.profileId),
    );
    currentModel = canonicalShown;
  }
  // 能力灰字菜单打开才查；输入框里有图时也查（要知道当前模型能不能看图）
  const caps = useModelCaps(open || props.imageKind ? models : [], profile?.gatewayId ?? null);
  // 官方账号的别名（opus、pro…）显示成本机 CLI 实测的完整型号，别名退到第二行（2026-10-28 用户：菜单里看不出型号）
  const officialAliases = useOfficialAliases(profile?.accountType === "official");
  const nameOf = (m: string) =>
    profile?.accountType === "official"
      ? officialModelLabel(agentId, m, officialAliases)
      : { text: m, tip: m };
  const hasImages = Boolean(props.imageKind);
  // 和当前选择一模一样的那套不列（列了也是点了没变化）
  const shownCombos = (launch?.combos ?? []).filter(
    (c) =>
      !(
        c.agentId === launch?.pick.agentId &&
        c.profileId === launch?.pick.profileId &&
        c.model === launch?.pick.model.trim() &&
        c.effort === launch?.pick.effort
      ),
  );
  const imageWarning =
    hasImages && currentModel && caps.vision[currentModel] === false
      ? props.imageKind === "marks"
        ? `${currentModel} 看不了图，图上的标注它看不到，只会按你写的字在原图上改。要按标注改，换个能看图的模型`
        : `${currentModel} 看不了图：带图发出去会报错，这段对话之后也会接着报错。先移除图片，或换个能看图的模型`
      : null;
  const onImageWarning = props.onImageWarning;
  useEffect(() => {
    onImageWarning?.(imageWarning);
  }, [imageWarning, onImageWarning]);

  // ---- 思考档 ----
  const effortChoices: { value: string; label: string }[] | null = launch
    ? launch.pick.effortLevels.length > 0
      ? [{ value: "", label: "默认" }, ...launch.pick.effortLevels.map((l) => ({ value: l, label: l }))]
      : null
    : next
      ? next.effortLevels.length > 0
        ? [{ value: "", label: "默认" }, ...next.effortLevels.map((l) => ({ value: l, label: l }))]
        : null
      : rt.effortSwitchable
        ? rt.levels.map((l) => ({ value: l, label: l }))
        : null;
  const currentEffort = launch
    ? launch.pick.effort
    : next
      ? next.effort
      : rt.effortIdx >= 0
        ? rt.levels[rt.effortIdx]
        : null;
  const runtimeEffortText =
    rt.effortIdx >= 0
      ? rt.levels[rt.effortIdx]
      : (rt.knownEffort ?? (rt.effortSeenDefault || rt.combo?.thinking ? "默认" : null));

  // 芯片与菜单同一套显示名：不把 CLI 内部词露在底栏——default / auto 不分账号类型都写「CLI 默认」（空别名表只换这两个），
  // 官方账号的别名再换成完整型号
  const chipModel = (m: string) =>
    !m ? m : profile?.accountType === "official" ? nameOf(m).text : officialModelLabel(agentId, m, {}).text;

  // ---- 芯片文字（2026-10-22）：前面是 Agent 图标（哪家 Agent，2026-11-16 由品牌色 M 换官方图标），后面写模型 · 思考档 ----
  let label: string;
  let title: string;
  let chipEffort: string | null;
  if (launch) {
    // 这家一条连接都没有（快速开聊在本机没有可用连接时也会落到这里）：芯片上直接说，不等点开才看见
    const noConn = launch.pick.profiles.length === 0;
    label = noConn ? `${agentLabel} · 还没有连接` : chipModel(currentModel) || agentLabel;
    chipEffort = noConn ? null : launch.pick.effort || null;
    title = `${agentLabel}${profileId ? ` · ${profileLabel}` : ""}${currentModel ? ` · ${currentModel}` : ""}\n${
      launch.pick.resumePick
        ? "这段对话上次用的配置；接着聊前可以换配置、模型和思考强度"
        : "选择这次用哪个 Agent、配置、模型和思考强度（发出第一句前都能改）"
    }`;
  } else if (next) {
    label = chipModel(currentModel) || "模型";
    chipEffort = next.effort || null;
    title = `${[label, chipEffort].filter(Boolean).join(" · ")}${via}\n接着聊时用的模型和思考强度（下次启动生效）`;
  } else {
    label = chipModel(rt.shownModel) || "模型";
    chipEffort = runtimeEffortText;
    const shown = [label, chipEffort].filter(Boolean).join(" · ");
    title = !live
      ? "Agent 没在运行"
      : rt.modelState === "pending"
        ? `${shown}\n已发送切换，等 CLI 回显确认`
        : rt.modelState === "unverifiable"
          ? `${shown}\n已发送切换；这家 CLI 不回显当前模型，以终端里显示的为准`
          : `${agentLabel} · ${shown}${via}\n换模型或思考强度`;
  }
  const chipEffortLevels = effortChoices
    ? effortChoices.map((c) => c.value).filter(Boolean)
    : [];
  const chipEffortTone = chipEffort
    ? effortTone(effortDepth(chipEffort === "默认" ? "" : chipEffort, chipEffortLevels), chipEffort)
    : "default";
  // 选了换 Agent（接力）：芯片当场换成接手那家和它的模型（2026-11-11 用户：别等发第一句才变），思考档回默认不写
  const relayPicked = props.relay?.state.pick ?? null;
  const chipAgent = relayPicked ? relayPicked.agentId : agentId;
  if (relayPicked) {
    const who = AGENTS.find((a) => a.id === relayPicked.agentId)?.label ?? relayPicked.agentId;
    const conn = profiles.find((p) => p.id === relayPicked.profileId)?.name;
    label = relayPicked.model || who;
    chipEffort = null;
    title = `${who}${conn ? ` · ${conn}` : ""}${relayPicked.model ? ` · ${relayPicked.model}` : ""}\n下一句交给它接着做`;
  }
  const pendingMark = !relayPicked && !launch && !next && rt.modelState !== "confirmed";

  // 与权限菜单共享风格 A 建筑感同心曲率（外 14px / 内行 7px rounded-md）：选中走柔和微抬与主题克制勾选色
  const item = (selected: boolean) =>
    `flex h-8 w-full min-w-0 items-center gap-2 rounded-md px-2.5 text-left outline-none transition-colors ${
      selected
        ? "ccode-popover-row-active font-medium text-l1"
        : "text-l2 hover:bg-hover hover:text-l1 focus-visible:bg-hover"
    }`;
  const twoLine = (selected: boolean) =>
    `flex w-full min-w-0 items-start gap-2.5 rounded-md px-2.5 py-1.5 text-left outline-none transition-colors ${
      selected
        ? "ccode-popover-row-active text-l1"
        : "text-l2 hover:bg-hover hover:text-l1 focus-visible:bg-hover"
    }`;
  const mark = (selected: boolean) => (
    <Check
      size={14}
      strokeWidth={2.2}
      aria-hidden="true"
      className={`shrink-0 ${selected ? "text-cta-pill-text" : "invisible"}`}
    />
  );
  const section = "px-2.5 pb-1 pt-2 text-micro font-medium tracking-[0.02em] text-l4";
  const note = "px-2.5 pb-1.5 pt-0.5 text-micro leading-4 text-l4";
  const divider = <div className="mx-1.5 my-1.5 h-px shrink-0 bg-hairline/80" />;
  // 中段滚动区：至少留出两三行，再矮就让整块溢出也比名单缩成一条缝强
  const scrollBody = "relative min-h-[4.5rem] flex-1 overflow-y-auto overscroll-contain";

  function pickModel(m: string) {
    if (launch) launch.onModel(m);
    else if (next) next.onModel(m);
    else rt.pickModel(m);
    // 运行中切换会写终端或重开，直接收起；开聊前 / 接着聊留在同屏方便顺手调下方思考滑块
    if (runtime && !next) setOpen(false);
  }
  function pickEffort(v: string) {
    if (launch) launch.onEffort(v);
    else if (next) next.onEffort(v);
    else rt.setEffortLevel(v);
  }
  function openPicker(cmd: string) {
    runtime?.onTuiCommand(cmd);
    runtime?.onPicker?.();
    setOpen(false);
  }

  // ---- 模型段：开聊前 / 接着聊 = 选启动参数；运行中 = 按这家的切换机制 ----
  // 名单不再自己限高：整个中段是一个滚动区（原先名单、配置各自 max-h 套娃滚动，叠起来照样溢出窗口）
  const modelSection = (() => {
    const list = (
      <ul className="space-y-0.5">
        {models.length === 0 && <li className={note}>用配置默认的模型</li>}
        {models.map((m) => {
          // 出图 / 视频 / 向量等模型选成对话模型，CLI 每一轮都会被网关拒（2026-10-23 gpt-image 实例）：置灰并说原因
          const blocked = nonChatReason(m);
          const isCurrent = m === currentModel;
          return (
          <li key={m}>
            <button
              type="button"
              data-selected={isCurrent}
              disabled={Boolean(blocked) || (relaunchWaiting && rt.modelWaitsForTurn)}
              className={`${twoLine(isCurrent)} disabled:cursor-default disabled:opacity-50 disabled:hover:bg-transparent`}
              title={blocked ? `${m}\n${blocked}` : nameOf(m).tip}
              onClick={() => pickModel(m)}
            >
              <span className="min-w-0 flex-1">
                <span className={`block truncate leading-[18px] ${isCurrent ? "font-medium text-l1" : ""}`}>
                  {nameOf(m).text}
                </span>
                {/* 能力灰字（200K · 思考 · 看图）放在名字下面一行，名字长也不挤；显示成型号的官方别名，别名写在灰字最前 */}
                {blocked ? (
                  <span className="mt-0.5 block truncate text-micro leading-4 text-l4">{blocked.split("，")[0]}，不能对话</span>
                ) : (
                  (caps.labels[m] || nameOf(m).text !== m) && (
                    <span className="mt-0.5 block truncate text-micro leading-4 text-l4">
                      {[nameOf(m).text !== m ? m : "", caps.labels[m] ?? ""].filter(Boolean).join(" · ")}
                    </span>
                  )
                )}
              </span>
              {/* 输入框里有图、这个模型确知看不了：当场标出来（不知道的不标） */}
              {hasImages && caps.vision[m] === false && (
                <span className="mt-0.5 shrink-0 text-micro text-caution-text">看不了图</span>
              )}
              <span className="ccode-icon-line leading-[18px]">
                <Check
                  size={14}
                  strokeWidth={2.2}
                  aria-hidden="true"
                  className={isCurrent ? "text-cta-pill-text" : "invisible"}
                />
              </span>
            </button>
          </li>
          );
        })}
      </ul>
    );
    if (launch) return list;
    if (next) return list;
    if ((rt.modelByRelaunch || rt.modelDirect || rt.modelInlineNative) && models.length > 0) return list;
    if (!status?.nativeRuntime && runtime?.modelSwitch?.kind === "picker") {
      return (
        <button
          type="button"
          className={item(false)}
          onClick={() => openPicker(runtime.modelSwitch!.command)}
          title="这家 CLI 的模型只能在它自己的选择器里选；点了会在下方露出终端，在那里选"
        >
          <span className="min-w-0 truncate">{currentModel ? nameOf(currentModel).text : "当前模型"}</span>
          <span className="ml-auto shrink-0 text-xs text-l4">在终端里换…</span>
        </button>
      );
    }
    return (
      <>
        <div className={`${item(true)} cursor-default hover:bg-transparent`}>
          <span className="min-w-0 flex-1 truncate">{currentModel ? nameOf(currentModel).text : "当前模型"}</span>
          {mark(true)}
        </div>
        <p className={note}>{agentLabel} 中途不能换模型；新开一段对话时在这里选。</p>
      </>
    );
  })();

  // ---- 思考段 ----
  const effortSection = (() => {
    if (effortChoices) {
      return (
        <EffortSlider
          choices={effortChoices}
          current={currentEffort}
          onCommit={pickEffort}
          disabled={relaunchWaiting && rt.effortWaitsForTurn}
        />
      );
    }
    if (!launch && !next && rt.effortLive) {
      return (
        <button
          type="button"
          className={item(false)}
          onClick={() => openPicker(rt.effortLive!.command)}
          title="这家 CLI 的思考强度在它自己的选择器里选；点了会在下方露出终端，在那里选"
        >
          <span className="truncate">{rt.knownEffort ? `当前 ${rt.knownEffort}` : "当前档"}</span>
          <span className="ml-auto shrink-0 text-xs text-l4">在终端里换…</span>
        </button>
      );
    }
    if (!launch && !next && rt.combo?.thinking) {
      return (
        <AutoEffortCrystal
          label={rt.knownEffort ?? "默认"}
          note={`当前 ${rt.knownEffort ?? "默认"}。${agentLabel} 中途不能换思考强度；新开一段对话时在这里选。`}
        />
      );
    }
    // 开聊前 / 接着聊遇到不支持手动选档的自动模型：展示折射石英晶柱，避免切换模型时菜单突然塌陷
    if ((launch || next) && (!launch || launch.pick.profiles.length > 0)) {
      return (
        <AutoEffortCrystal
          label="自动"
          note="当前模型自动分配思考深度，无需手动调档"
        />
      );
    }
    return null;
  })();

  // 仅在不可操作（正在生成）或存在全局副作用（把思考档存成 CLI 默认）时显示一行提示；常驻流程说明已精简
  const footer: { short: string; full: string } | null = launch || next
    ? null
    : relaunchWaiting
      ? {
          short: "正在生成，等这一轮结束再换。",
          full:
            rt.modelByRelaunch || rt.effortByRelaunch
              ? `换${rt.modelByRelaunch && rt.effortByRelaunch ? "模型或思考档" : rt.modelByRelaunch ? "模型" : "思考档"}要停下 ${agentLabel} 再接回这段对话，正在生成时换会打断这一轮。`
              : `${agentLabel} 正在生成时不接受切换命令，等这一轮结束再换。`,
        }
      : rt.nextTurnOnly && !rt.modelByRelaunch && !rt.effortByRelaunch
        ? {
            short: "正在生成，现在换从下一轮起生效。",
            full: `${agentLabel} 正在生成时也收切换，这一轮照旧用原来的设置，下一轮起换成新的。`,
          }
        : !rt.modelByRelaunch && !rt.effortByRelaunch && rt.effortPersistsViaCommand
          ? {
              short: `换思考档会写进终端执行；${agentLabel} 会把它存成以后的默认。`,
              full: `这个连接和模型启动时注不进思考档，只能用 ${agentLabel} 自己的命令换；它会把选择写回它的全局配置，以后在终端里直接运行它也会用这一档。`,
            }
          : null;

  const footerNote = footer && (
    <p
      className="mx-1 mt-1 flex shrink-0 gap-1.5 border-t border-hairline px-1 pb-0.5 pt-1.5 text-micro leading-4 text-l4"
      title={footer.full}
    >
      <span className="ccode-icon-line">
        <Info size={12} strokeWidth={1.8} aria-hidden="true" />
      </span>
      <span>{footer.short}</span>
    </p>
  );
  // 右上角说明图标：仅在兼容模式（测试版 / 简化）或本机 CLI 新于核对版本时显示，统一用中性 Info 图标；正常原生聊天与终端模式不显示
  const betaHint = (inline = false) =>
    !props.hideChatBeta &&
    beta.badge && (
      <BetaHint
        summary={beta.summary}
        warn={beta.warn}
        newer={beta.newer}
        inline={inline}
        onOpen={() => setView("beta")}
      />
    );

  // 换一家 Agent 接着做（接力）：用清晰双箭头替代杂乱旧图标，右侧直接给轻提示不再冒遮挡底部的原生气泡
  const relayRow = props.relay?.state.available ? (
    <>
      <div className="mx-1.5 my-1 h-px shrink-0 bg-hairline/75" />
      <button
        type="button"
        onClick={() => setView("relay")}
        className="group flex h-8 w-full shrink-0 items-center gap-2 rounded-md px-2.5 text-left text-l2 outline-none transition-colors hover:bg-hover hover:text-l1 focus-visible:bg-hover"
      >
        <ArrowLeftRight
          size={13}
          strokeWidth={1.75}
          aria-hidden="true"
          className="shrink-0 text-l3 transition-colors group-hover:text-l1"
        />
        <span className="min-w-0 flex-1 truncate">
          {relayPicked
            ? `接力给 ${AGENTS.find((a) => a.id === relayPicked.agentId)?.label ?? relayPicked.agentId}`
            : "换 Agent"}
        </span>
        {!relayPicked && <span className="shrink-0 text-micro text-l4">下一句接力</span>}
        <ChevronRight size={13} strokeWidth={1.8} aria-hidden="true" className="shrink-0 text-l4" />
      </button>
    </>
  ) : null;

  // 上下文用量圆环（docs/design-chat-layer.md §4.4）：上一轮输入占模型窗口的比例，>80% 变 warn；窗口不知道就不画
  const ctxWindow = rt.combo?.context ?? runtime?.contextWindowFallback ?? null;
  const ctxUsed = runtime?.contextUsed ?? null;
  const ctxRatio =
    runtime?.showRing !== false && ctxWindow && ctxUsed ? Math.min(1, ctxUsed / ctxWindow) : null;

  return (
    <div ref={rootRef} className="relative flex min-w-0 items-center gap-1">
      {/* 上下文圆环在模型芯片左边（2026-10-27 用户）；窗口大小不知道的家（如 Grok）不画 */}
      {!relayPicked && ctxRatio !== null && ctxWindow && ctxUsed && (
        <ContextRing
          showPercent
          ratio={ctxRatio}
          used={ctxUsed}
          window={ctxWindow}
          agentId={agentId}
          breakdown={breakdownRequest(runtime?.status ?? null)}
          running={live}
          busy={Boolean(runtime?.busy)}
          onCompact={runtime?.onCompact}
          imageBytes={imageBytes}
          snapshot={runtime?.contextSnapshot ?? null}
        />
      )}
      <button
        type="button"
        aria-haspopup="dialog"
        aria-expanded={open}
        disabled={!launch && !live && !next}
        onClick={() => setOpen((v) => !v)}
        title={!props.hideChatBeta && beta.newer ? `${title}\n你装的 CLI 比 Mesa 核对过的新，点开看右上角「${beta.badge}」` : title}
        className={`ccode-model-trigger-chip flex h-6 min-w-0 max-w-[20rem] items-center gap-1.5 rounded-md px-2 text-micro text-l2 hover:bg-hover hover:text-l1 disabled:cursor-default disabled:opacity-50 disabled:hover:bg-transparent disabled:hover:text-l2 ${
          open ? "is-open bg-hover text-l1" : ""
        }`}
      >
        {/* Agent 图标（2026-10-22 圆点→品牌色 M，2026-11-16 用户拍板换官方图标）：图标就说明用的是哪家，
            不再写 Agent 名，悬停与读屏报名字；思考档写在后面的文字里并随方案 B 着色 */}
        {chipAgent && <AgentMark agentId={chipAgent} />}
        {/* 模型与档名同一段文字：间距与「Agent · 模型」一致，太长时一起截断 */}
        <span className={`truncate leading-[18px] ${pendingMark ? "italic" : ""}`}>
          {label}
          {chipEffort ? (
            <>
              {" · "}
              <span className="ccode-effort-tone-text" data-effort-tone={chipEffortTone}>
                {chipEffort}
              </span>
            </>
          ) : null}
        </span>
        {pendingMark && rt.modelState === "pending" && <span className="shrink-0 text-l4">待确认</span>}
        {/* CLI 比 Mesa 核对过的新：芯片上不再挂点（2026-11-20 用户），提醒只在菜单里那一行与悬停 */}
        <ChevronDown size={11} strokeWidth={1.8} aria-hidden="true" className="shrink-0 opacity-60" />
      </button>
      {open && (
        <div
          ref={menuRef}
          role="dialog"
          aria-label={next ? "接着聊用的模型与思考强度" : "模型与思考强度"}
          // 字号挂在容器上：全站 button / input { font: inherit } 会吞掉按钮自己的 text-*
          // 限高（room）+ 纵向三段：顶部 Agent 行与底部思考 / 说明固定，中间名单区滚动
          className={`absolute ${props.align === "left" ? "left-0" : "right-0"} z-30 flex w-[21.5rem] flex-col overflow-y-auto ccode-float-surface ccode-composer-popover p-1.5 text-sm whitespace-normal select-text ${
            side === "below"
              ? props.align === "left"
                ? "top-full mt-2 origin-top-left"
                : "top-full mt-2 origin-top-right"
              : props.align === "left"
                ? "bottom-full mb-2 origin-bottom-left"
                : "bottom-full mb-2 origin-bottom-right"
          }`}
          style={{ maxHeight: room }}
        >
          {view === "who" && launch ? (
            <WhoView
              pick={launch.pick}
              agents={agents}
              profiles={profiles}
              relay={props.relay?.state.available ? props.relay : null}
              onBack={() => setView("main")}
              onAgent={(id) => {
                launch.onAgent(id);
                // 换 Agent：思考档换家后不一定还认，回到「默认」；新那家做不到只讨论 /
                // 没有所选的原生权限档，就回到「按本机设置」，免得启动时才被拒
                if (launch.pick.effort) launch.onEffort("");
                const nextAgent = agents.find((x) => x.id === id);
                if (
                  (launch.pick.permission === "discuss" && !nextAgent?.readonlySupported) ||
                  (launch.pick.permissionMode &&
                    !nextAgent?.permissionModes?.includes(launch.pick.permissionMode))
                ) {
                  launch.onPermission("write_tree", null);
                }
              }}
              onProfile={(id) => {
                launch.onProfile(id);
                setView("main");
              }}
              bodyRef={bodyRef}
              bodyClass={scrollBody}
              item={item}
              mark={mark}
              section={section}
              note={note}
            />
          ) : view === "relay" && props.relay ? (
            <>
              <button
                type="button"
                onClick={() => setView("main")}
                className="flex h-7 w-full shrink-0 items-center gap-1 rounded-md px-2 text-left text-xs font-medium text-l3 outline-none transition-colors hover:bg-hover hover:text-l1 focus-visible:bg-hover"
              >
                <ChevronLeft size={13} strokeWidth={1.8} aria-hidden="true" />
                <span className="text-xs">模型</span>
              </button>
              <div className="mx-1.5 my-1 h-px shrink-0 bg-hairline/80" />
              <div ref={bodyRef} className={scrollBody}>
                <RelayPicker relay={props.relay} currentAgent={agentId} onPicked={() => setOpen(false)} />
              </div>
            </>
          ) : view === "conn" && switchConn ? (
            <>
              <button
                type="button"
                onClick={() => setView("main")}
                className="flex h-7 w-full shrink-0 items-center gap-1 rounded-md px-2 text-left text-xs font-medium text-l3 outline-none transition-colors hover:bg-hover hover:text-l1 focus-visible:bg-hover"
              >
                <ChevronLeft size={13} strokeWidth={1.8} aria-hidden="true" />
                <span className="text-xs">模型</span>
              </button>
              <div className="mx-1.5 my-1 h-px shrink-0 bg-hairline/80" />
              <h4 className={`${section} shrink-0`}>{agentLabel} 的配置</h4>
              <div ref={bodyRef} className={`${scrollBody} space-y-0.5`}>
                {profile && (
                  <div className={item(true)} data-selected aria-disabled="true">
                    <span className="min-w-0 flex-1 truncate">{profile.name}</span>
                    {profile.models[0] && (
                      <span className="max-w-[9rem] shrink-0 truncate font-mono text-micro text-l4">
                        {profile.models[0]}
                      </span>
                    )}
                    {mark(true)}
                  </div>
                )}
                {connAlternatives.map((p) => (
                  <button
                    key={p.id}
                    type="button"
                    disabled={runtime?.busy}
                    className={`${item(false)} disabled:cursor-not-allowed disabled:opacity-40`}
                    onClick={() =>
                      void (async () => {
                        const cur = currentModel.trim();
                        const fallback = cur && !p.models.includes(cur) && p.models[0] ? p.models[0] : null;
                        const ok = await confirmDialog(
                          `换到「${p.name}」接着这段对话？\n\nMesa 会停下 ${agentLabel}，换成这条连接后接回原来这段对话，聊过的内容不会丢。${
                            fallback ? `\n\n这条连接里没有 ${cur}，会改用 ${fallback}。` : ""
                          }`,
                          { confirmText: "换配置" },
                        );
                        if (!ok) return;
                        setOpen(false);
                        switchConn(p.id);
                      })()
                    }
                  >
                    <span className="min-w-0 flex-1 truncate">{p.name}</span>
                    {p.models[0] && (
                      <span className="max-w-[9rem] shrink-0 truncate font-mono text-micro text-l4">
                        {p.models[0]}
                      </span>
                    )}
                    {mark(false)}
                  </button>
                ))}
              </div>
              {runtime?.busy && (
                <p className={note}>{agentLabel} 正在回复，等这一轮结束再换。</p>
              )}
            </>
          ) : view === "beta" ? (
            <>
              <button
                type="button"
                onClick={() => setView("main")}
                className="group flex h-7 w-full shrink-0 items-center gap-1.5 rounded-md px-2 text-left outline-none transition-colors hover:bg-hover focus-visible:bg-hover"
              >
                <ChevronLeft
                  size={13}
                  strokeWidth={1.8}
                  aria-hidden="true"
                  className="shrink-0 text-l3 transition-colors group-hover:text-l1"
                />
                <span className="text-xs font-medium text-l1">{beta.heading}</span>
              </button>
              <div className="mx-1.5 my-1 h-px shrink-0 bg-hairline/80" />
              <div ref={bodyRef} className={scrollBody}>
                <ChatBetaNotes
                  agentId={agentId || null}
                  channel={props.channel}
                  live={props.live}
                  native={props.native}
                  onOpenTerminal={
                    props.onOpenTerminal
                      ? () => {
                          setOpen(false);
                          props.onOpenTerminal?.();
                        }
                      : undefined
                  }
                  onSwitchToTerminalMode={
                    props.native
                      ? () => {
                          setOpen(false);
                          props.native?.onToggle(false);
                        }
                      : undefined
                  }
                />
              </div>
            </>
          ) : (
            <>
              {/* 合并主屏（2026-12-06 用户拍板）：顶部 Agent·配置切换、中间模型列表、底部方案 B 随档变色星尘思考滑块同屏呈现 */}
              {launch && shownCombos.length > 0 && (
                // 最近在这个项目用过的搭配（2026-10-22）：九家 × 多条连接，常换的其实是整套；点一下四样一起换
                <div className="shrink-0">
                  <h4 className={`${section} flex items-center gap-1.5`}>
                    <History size={12} strokeWidth={1.8} aria-hidden="true" />
                    {launch.combosWhere ? `最近在 ${launch.combosWhere} 用过` : "最近用过"}
                  </h4>
                  {shownCombos.map((c) => {
                    const name = AGENTS.find((a) => a.id === c.agentId)?.label ?? c.agentId;
                    const conn = profiles.find((p) => p.id === c.profileId)?.name ?? "";
                    const model = c.model || profiles.find((p) => p.id === c.profileId)?.models[0] || "";
                    return (
                      <button
                        key={`${c.agentId}\t${c.profileId}\t${c.model}\t${c.effort}`}
                        type="button"
                        className={item(false)}
                        title={`${name}${conn ? ` · ${conn}` : ""}${model ? ` · ${model}` : ""}${c.effort ? ` · ${c.effort}` : ""}\n点一下：Agent、连接、模型和思考强度一起换`}
                        onClick={() => {
                          launch.onCombo?.(c);
                          setOpen(false);
                        }}
                      >
                        <AgentMark agentId={c.agentId} />
                        <span className="shrink-0">{name}</span>
                        <span className="ml-auto min-w-0 truncate text-xs text-l4">
                          {[model || null, c.effort || null].filter(Boolean).join(" · ")}
                        </span>
                      </button>
                    );
                  })}
                  {divider}
                </div>
              )}
              {launch ? (
                <button
                  type="button"
                  className="group my-0.5 flex h-8 w-full shrink-0 items-center gap-2 rounded-md bg-l1/[0.04] px-2.5 text-left text-l1 outline-none transition-colors hover:bg-l1/[0.075] focus-visible:bg-hover"
                  onClick={() => setView("who")}
                >
                  <AgentMark agentId={agentId} />
                  <span className="truncate font-medium">{agentLabel}</span>
                  {profileId && <span className="min-w-0 truncate text-xs text-l3">{profileLabel}</span>}
                  <span className="ml-auto flex shrink-0 items-center gap-0.5 text-micro text-l4 transition-colors group-hover:text-l2">
                    {launch.pick.resumePick ? "换配置" : "换"}
                    <ChevronRight size={13} strokeWidth={1.8} aria-hidden="true" />
                  </span>
                </button>
              ) : connAlternatives.length > 0 ? (
                <button
                  type="button"
                  className="group my-0.5 flex h-8 w-full shrink-0 items-center gap-2 rounded-md bg-l1/[0.04] px-2.5 text-left text-l1 outline-none transition-colors hover:bg-l1/[0.075] focus-visible:bg-hover"
                  onClick={() => setView("conn")}
                >
                  {next && <span className="shrink-0 text-micro text-l4">接着聊用</span>}
                  <AgentMark agentId={agentId} />
                  <span className="truncate font-medium">{agentLabel}</span>
                  {profileLabel && <span className="min-w-0 truncate text-xs text-l3">{profileLabel}</span>}
                  <span className="ml-auto flex shrink-0 items-center gap-0.5 text-micro text-l4 transition-colors group-hover:text-l2">
                    换配置
                    <ChevronRight size={13} strokeWidth={1.8} aria-hidden="true" />
                  </span>
                </button>
              ) : (
                <div className="my-0.5 flex h-8 shrink-0 items-center gap-2 rounded-md bg-l1/[0.03] px-2.5 text-l1">
                  {next && <span className="shrink-0 text-micro text-l4">接着聊用</span>}
                  <AgentMark agentId={agentId} />
                  <span className="truncate font-medium">{agentLabel}</span>
                  {profileLabel && <span className="min-w-0 truncate text-xs text-l3">{profileLabel}</span>}
                </div>
              )}
              <div className="flex shrink-0 items-center justify-between pr-0.5">
                <h4 className={section}>模型</h4>
                {betaHint(true)}
              </div>
              <div ref={bodyRef} className={scrollBody}>
                {modelSection}
                {!launch && !next && rt.modelState === "unverifiable" && (
                  <p className={note}>{agentLabel} 不回显当前模型，切完以终端里显示的为准。</p>
                )}
                {!launch && rt.combo?.mixedModelsNote && <p className={note}>{rt.combo.mixedModelsNote}</p>}
              </div>
              {effortSection && (
                <div className="mt-1.5 shrink-0">
                  {effortSection}
                </div>
              )}
              {relayRow}
              {footerNote}
            </>
          )}
        </div>
      )}
    </div>
  );
}

function WhoView({
  pick,
  agents,
  profiles,
  relay,
  onBack,
  onAgent,
  onProfile,
  bodyRef,
  bodyClass,
  item,
  mark,
  section,
  note,
}: {
  pick: LaunchPickState;
  agents: DetectResult[];
  profiles: Profile[];
  relay: RelayMenuProps | null;
  onBack: () => void;
  onAgent: (id: string) => void;
  onProfile: (id: string) => void;
  bodyRef: RefObject<HTMLDivElement | null>;
  bodyClass: string;
  item: (selected: boolean) => string;
  mark: (selected: boolean) => ReactNode;
  section: string;
  note: string;
}) {
  let lastGroup: string | undefined;
  return (
    <>
      <button
        type="button"
        onClick={onBack}
        className="flex h-7 w-full shrink-0 items-center gap-1 rounded-md px-2 text-left text-xs font-medium text-l3 outline-none transition-colors hover:bg-hover hover:text-l1 focus-visible:bg-hover"
      >
        <ChevronLeft size={13} strokeWidth={1.8} aria-hidden="true" />
        <span className="text-xs">模型</span>
      </button>
      <div className="mx-1.5 my-1 h-px shrink-0 bg-hairline/80" />
      {/* Agent 与配置同在一个滚动区里：原先两段各自 max-h 再叠起来，九家 Agent 一摆就顶出窗口（2026-10-20 用户） */}
      <div ref={bodyRef} className={bodyClass}>
        {/* 接着聊一段已有的对话：Agent 跟着对话走，只列配置 */}
        {!pick.resumePick && (
          <>
            <h4 className={section}>Agent</h4>
            {/* 十家排成两列：带官方图标锚点，已装项不挂冗余 title 免原生气泡遮挡下排按钮 */}
            <div className="grid grid-cols-2 gap-1 px-0.5">
              {AGENTS.map((a) => {
                const installed = agents.find((x) => x.id === a.id)?.binaryPath != null;
                const selected = a.id === pick.agentId;
                return (
                  <button
                    key={a.id}
                    type="button"
                    data-selected={selected}
                    className={item(selected)}
                    title={installed ? undefined : `${a.label}（本机还没装）`}
                    onClick={() => onAgent(a.id)}
                  >
                    <span className={installed ? "shrink-0" : "shrink-0 opacity-40"}>
                      <AgentMark agentId={a.id} decorative />
                    </span>
                    <span className={`min-w-0 flex-1 truncate ${installed ? "" : "text-l4"}`}>{a.label}</span>
                    {!installed && <span className="shrink-0 text-micro text-l4">未安装</span>}
                  </button>
                );
              })}
            </div>
            <div className="mx-1.5 my-1.5 h-px bg-hairline/80" />
          </>
        )}
        <h4 className={section}>配置</h4>
        {pick.resumePick && !relay && <p className={note}>要换 Agent 请新开一段对话。</p>}
        <ul className="space-y-0.5">
          {pick.profiles.length === 0 && (
            <li className={note}>这个 Agent 还没有配置，去「连接」页添加</li>
          )}
          {pick.profiles.map((p) => {
            const header = p.group && p.group !== lastGroup ? p.group : null;
            lastGroup = p.group;
            const prof = profiles.find((x) => x.id === p.value);
            const subHint =
              prof?.accountType === "official"
                ? (prof.officialRef?.accountHint || prof.models[0] || "CLI 登录")
                : (prof?.models[0] || null);
            return (
              <li key={p.value}>
                {header && <div className="px-2.5 pb-0.5 pt-1.5 text-micro text-l4">{header}</div>}
                <button
                  type="button"
                  disabled={p.disabled}
                  data-selected={p.value === pick.profileId}
                  className={`${item(p.value === pick.profileId)} disabled:opacity-40`}
                  onClick={() => onProfile(p.value)}
                >
                  <span className="min-w-0 flex-1 truncate">{p.label}</span>
                  {subHint && (
                    <span className="max-w-[9rem] shrink-0 truncate font-mono text-micro text-l4">{subHint}</span>
                  )}
                  {mark(p.value === pick.profileId)}
                </button>
              </li>
            );
          })}
        </ul>
      </div>
    </>
  );
}


/** 菜单里每个模型后面那行灰字（200K · 思考 · 看图）与能不能看图：能力库按网关逐字段查 */
/** 官方账号别名 → 本机 CLI 实测的完整型号（后端 official_model_aliases，连接页查官方状态时按 CLI 版本重测）。
 *  官方账号时读一次（输入框上的按钮也要显示型号），几百字节的小表 */
function useOfficialAliases(enabled: boolean): OfficialAliasTable {
  const [table, setTable] = useState<OfficialAliasTable>({});
  useEffect(() => {
    if (!enabled) return;
    let stale = false;
    invoke<OfficialAliasTable>("official_model_aliases")
      .then((t) => {
        if (!stale) setTable(t);
      })
      .catch(() => {});
    return () => {
      stale = true;
    };
  }, [enabled]);
  return table;
}

function useModelCaps(
  models: string[],
  gatewayId: string | null,
): { labels: Record<string, string>; vision: Record<string, boolean | null> } {
  const [caps, setCaps] = useState<{ labels: Record<string, string>; vision: Record<string, boolean | null> }>({
    labels: {},
    vision: {},
  });
  const key = useMemo(() => models.join("\n"), [models]);
  useEffect(() => {
    if (!key) return;
    let stale = false;
    invoke<ModelCapabilityDto[]>("model_capabilities", { models: key.split("\n"), gatewayId })
      .then((list) => {
        if (stale) return;
        const labels: Record<string, string> = {};
        const vision: Record<string, boolean | null> = {};
        for (const c of list) {
          labels[c.model] = modelCapsLabel(c);
          vision[c.model] = c.vision;
        }
        setCaps({ labels, vision });
      })
      .catch(() => {});
    return () => {
      stale = true;
    };
  }, [key, gatewayId]);
  return caps;
}

/** 有机十字星簇坐标（x, y, 是否十字星）：随思考档位递增星簇密度与层次 */
const STARDUST_CLUSTERS: readonly [number, number, boolean][] = [
  [24, 7, true],
  [30, 14, false],
  [36, 9, false],
  [64, 15, true],
  [70, 8, false],
  [76, 13, false],
  [58, 11, false],
  [106, 7, true],
  [112, 14, true],
  [118, 9, false],
  [100, 16, false],
  [124, 14, false],
  [150, 9, true],
  [156, 15, false],
  [163, 7, true],
  [168, 13, false],
  [144, 16, false],
  [176, 10, false],
  [158, 11, false],
  [198, 8, true],
  [205, 15, true],
  [212, 9, false],
  [220, 14, true],
  [228, 8, false],
  [236, 15, true],
  [244, 10, false],
  [252, 14, false],
  [192, 14, false],
];

/**
 * 不可手调思考强度的模型态：折射石英自动晶柱（同高度承接布局，配磨砂小锁与简明说明）。
 */
function AutoEffortCrystal({ label, note }: { label: string; note: string }) {
  return (
    <div className="ccode-effort-panel" data-effort-auto="1">
      <div className="flex min-w-0 items-center justify-between gap-2">
        <span className="flex items-center gap-1.5 text-xs font-medium text-l2">
          <EffortMark depth={null} className="h-3 w-auto" />
          <span>思考强度</span>
        </span>
        <span className="truncate text-xs font-semibold text-l3">{label}</span>
      </div>
      <div
        className="ccode-quartz-bar"
        role="img"
        aria-label={`思考强度：${label}（自动分配，不可手动调节）`}
      >
        <span className="ccode-quartz-facets" aria-hidden="true" />
        <span className="ccode-quartz-glint" aria-hidden="true" />
        <span className="ccode-quartz-lock" aria-hidden="true">
          <Lock size={10} strokeWidth={2.2} />
        </span>
      </div>
      <p className="m-0 text-micro leading-4 text-l4">{note}</p>
    </div>
  );
}

/**
 * 思考强度滑块（2026-12-06 方案 B 随档位变色星簇光轨）：
 * 胶囊凹槽轨道随思考强度自动变色（默认银灰 → 低青绿 → 中星蓝 → 高靛紫 → 极高星尘紫粉），
 * 内含流动光带与按档位递增的有机十字星簇闪烁，保留原生隐形 range 管拖动 / 键盘 / 读屏与松手提交口径。
 */
export function EffortSlider({
  choices,
  current,
  onCommit,
  disabled = false,
  subtitle,
}: {
  choices: { value: string; label: string }[];
  current: string | null;
  onCommit: (value: string) => void;
  disabled?: boolean;
  subtitle?: ReactNode;
}) {
  const knownIdx = current === null ? -1 : choices.findIndex((c) => c.value === current);
  const [draft, setDraft] = useState<number | null>(null);
  useEffect(() => setDraft(null), [current]);
  const idx = draft ?? knownIdx;
  const last = choices.length - 1;
  const pct = (i: number) => (last > 0 ? (i / last) * 100 : 0);
  const activeVal = idx >= 0 ? choices[idx].value : "";
  const label = idx >= 0 ? choices[idx].label : "默认思考强度";
  const displayText = idx >= 0 && activeVal === "" ? "默认思考强度" : label;
  const levels = choices.map((c) => c.value).filter(Boolean);
  const depth = idx >= 0 ? effortDepth(activeVal, levels) : null;
  const tone = effortTone(depth, activeVal);
  const starCount =
    tone === "extra" ? 28 : tone === "high" ? 20 : tone === "medium" ? 13 : tone === "low" ? 8 : 4;

  function commit(rangeEl?: HTMLInputElement) {
    const picked = draft ?? (knownIdx < 0 && rangeEl ? Number(rangeEl.value) : null);
    if (picked === null || picked === knownIdx || !choices[picked]) {
      setDraft(null);
      return;
    }
    onCommit(choices[picked].value);
    // 松手后回到真值：运行中要等 CLI 回显（中途换档会先弹确认，选 No 档位不变）；开聊前 current 会立刻跟上
    setDraft(null);
  }
  // 档不多（≤6，含「默认」）时每个刻度下都写档名，一眼看出在哪一格、点名字也能选；Grok 那种八档只写两端
  const labelAll = choices.length <= 6;
  const dragging = draft !== null;
  const ratio = idx >= 0 ? pct(idx) : 0;
  const thumbLeft = idx <= 0 ? "13px" : idx >= last ? "calc(100% - 13px)" : `${ratio}%`;
  const fillWidth = idx <= 0 ? "26px" : idx >= last ? "100%" : `calc(${ratio}% + 10px)`;

  return (
    <div className="ccode-effort-panel group/effort" data-effort-tone={tone}>
      <div className="flex min-w-0 items-center justify-between gap-2">
        <span className="flex items-center gap-1.5 text-xs font-medium text-l2">
          <EffortMark depth={depth} className="h-3 w-auto" />
          <span>思考强度</span>
        </span>
        <span
          className={`ccode-effort-tone-text truncate text-xs font-semibold ${idx < 0 ? "text-l4" : ""}`}
          data-effort-tone={tone}
          title="当前思考强度"
        >
          {displayText}
        </span>
      </div>
      {subtitle}
      <div className={disabled ? "opacity-50" : ""}>
        <div
          className={`ccode-stardust-slider ${dragging ? "is-dragging" : ""}`}
          data-effort-tone={tone}
          data-effort-known={idx >= 0 ? "1" : "0"}
        >
          <div className="ccode-stardust-clip" aria-hidden="true">
            {idx >= 0 && (
              <div className="ccode-stardust-fill" style={{ width: fillWidth }}>
                <span className="ccode-stardust-sheen" />
                <svg
                  className="ccode-stardust-constellation"
                  viewBox="0 0 280 22"
                  preserveAspectRatio="none"
                >
                  {STARDUST_CLUSTERS.slice(0, starCount).map(([x, y, isCross], i) => {
                    const dur = `${(2.0 + (i % 5) * 0.42).toFixed(2)}s`;
                    const delay = `${((i % 7) * 0.3).toFixed(2)}s`;
                    return isCross ? (
                      <g
                        key={i}
                        className="ccode-stardust-star"
                        style={{ animationDuration: dur, animationDelay: delay }}
                      >
                        <rect x={x - 2} y={y} width={5} height={1} fill="#ffffff" fillOpacity={0.94} />
                        <rect x={x} y={y - 2} width={1} height={5} fill="#ffffff" fillOpacity={0.94} />
                        <rect x={x} y={y} width={1} height={1} fill="#ffffff" />
                      </g>
                    ) : (
                      <rect
                        key={i}
                        className="ccode-stardust-star"
                        style={{ animationDuration: dur, animationDelay: delay }}
                        x={x}
                        y={y}
                        width={1.6}
                        height={1.6}
                        rx={0.5}
                        fill="#ffffff"
                        fillOpacity={0.8}
                      />
                    );
                  })}
                </svg>
              </div>
            )}
          </div>
          <div className="ccode-stardust-ticks" aria-hidden="true">
            {choices.map((c) => (
              <span key={c.value || "default"} className="ccode-stardust-tick" />
            ))}
          </div>
          {idx >= 0 && (
            <span
              aria-hidden="true"
              className="ccode-stardust-thumb"
              style={{ left: thumbLeft }}
            />
          )}
          <input
            type="range"
            min={0}
            max={last}
            step={1}
            value={Math.max(0, idx)}
            aria-label="思考强度"
            aria-valuetext={label}
            disabled={disabled}
            onPointerDown={(e) => {
              if (disabled || e.button !== 0 || knownIdx >= 0) return;
              const rect = e.currentTarget.getBoundingClientRect();
              const pad = 12;
              const span = Math.max(1, rect.width - pad * 2);
              const r = Math.min(1, Math.max(0, (e.clientX - rect.left - pad) / span));
              setDraft(Math.round(r * last));
            }}
            onChange={(e) => setDraft(Number(e.target.value))}
            onPointerUp={(e) => commit(e.currentTarget)}
            onKeyUp={(e) => {
              if (e.key.startsWith("Arrow") || e.key === "Home" || e.key === "End") {
                commit(e.currentTarget);
              }
            }}
            className="absolute inset-0 m-0 h-full w-full cursor-pointer appearance-none bg-transparent opacity-0 disabled:cursor-default [&::-moz-range-thumb]:size-5 [&::-webkit-slider-thumb]:size-5 [&::-webkit-slider-thumb]:appearance-none"
          />
        </div>
        {labelAll ? (
          <div className="relative mx-3 mt-1.5 h-4 text-micro">
            {choices.map((c, i) => (
              <span
                key={c.value || "default"}
                aria-hidden="true"
                onClick={() => (disabled || i === knownIdx ? undefined : onCommit(c.value))}
                className={`absolute top-0 -translate-x-1/2 cursor-pointer whitespace-nowrap leading-4 transition-colors ${
                  i === idx ? "font-medium text-l1" : "text-l4 hover:text-l2"
                }`}
                style={{ left: `${pct(i)}%` }}
              >
                {c.label}
              </span>
            ))}
          </div>
        ) : (
          <div className="mt-1.5 flex justify-between px-1 text-micro leading-4 text-l4">
            <span>{choices[0]?.label}</span>
            <span>{choices[last]?.label}</span>
          </div>
        )}
      </div>
    </div>
  );
}

/** 模型菜单右上角的说明图标（统一用中性 Info 图标，仅在兼容模式或本机 CLI 新于核对版本时显示）；悬停显示一句话说明，点进去看详情与回退终端入口。
 *  不随获得焦点弹出：打开菜单时焦点可能落到它身上，一打开就冒提示（2026-11-16 用户截图）；读屏读 aria-label */
function BetaHint({ summary, warn, newer, inline = false, onOpen }: {
  summary: string;
  warn: string | null;
  newer: boolean;
  inline?: boolean;
  onOpen: () => void;
}) {
  const ref = useRef<HTMLButtonElement>(null);
  const { tip, show, hide } = useHoverTip(ref, true);
  return (
    <>
      <button
        ref={ref}
        type="button"
        data-beta-hint
        aria-label={warn ? `${summary}${warn}` : summary}
        onClick={onOpen}
        onMouseEnter={show}
        onMouseLeave={hide}
        className={`${inline ? "relative" : "absolute right-1.5 top-1.5 z-10"} inline-flex size-6 items-center justify-center rounded-md text-l4 outline-none hover:bg-hover hover:text-l2 focus-visible:bg-hover`}
      >
        <Info size={13} strokeWidth={1.8} aria-hidden="true" />
        {newer && <span aria-hidden="true" className="absolute right-1 top-1 size-1.5 rounded-full bg-caution-text" />}
      </button>
      <HoverTip tip={tip} text={summary} warn={warn} up />
    </>
  );
}
