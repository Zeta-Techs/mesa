/**
 * 设置页快捷键录制分区、终端默认 Shell、彻底卸载 Mesa 与自定义 Runtime 管理子块。
 */
import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { exit } from "@tauri-apps/plugin-process";
import {
  captureDecision,
  comboLabel,
  DEFAULT_ASSISTANT_HOTKEY,
  DEFAULT_FOCUS_RAIL_HOTKEY,
  DEFAULT_NEW_CHAT_HOTKEY,
  DEFAULT_NEW_PROJECT_HOTKEY,
  DEFAULT_RAIL_SEARCH_HOTKEY,
  DEFAULT_TOGGLE_SURFACE_HOTKEY,
  FIXED_HOTKEYS,
  hotkeyClashes,
  IS_MAC,
  IS_WINDOWS,
  PAGE_HOTKEY_DEFS,
} from "../hotkeys";
import type { AppSettings } from "../store";
import type { CustomRuntimeDto } from "../types";
import { alertDialog, confirmDialog } from "./ConfirmDialog";
import { fieldClass, hoverRevealClass, MenuSelect, Toggle } from "./PageFrame";
import {
  Card,
  CardRow,
  fieldFixed,
  ghostActionClass,
  Row,
  rowActionClass,
} from "./SettingsPrimitives";

/** 快捷键录制钮：点击进入监听态，按下新组合即保存；Esc 或点击别处取消，与另一绑定冲突时拒绝并提示。
 *  macOS WKWebView 点击 button 默认不给键盘焦点，onKeyDown 挂按钮上永远收不到按键；
 *  监听态改挂 window 级 capture 监听（capture 先于 App.tsx 的 bubble 全局快捷键触发，
 *  stopImmediatePropagation 把同节点其余监听一并压过），退出监听态即卸载。
 *  监听态由父级 capturing id 受控：全页同时最多一行在录，点击行外即取消
 *  （否则残留的窗口级监听会一直吞掉全部按键） */
function HotkeyCapture({
  id,
  value,
  defaultValue,
  conflictsWith,
  clashWith,
  onSave,
  capturing,
  setCapturing,
}: {
  id: string;
  /** 当前绑定（"" = 已禁用） */
  value: string;
  defaultValue: string;
  /** 其余在用的绑定值，用于防冲突（空串不计） */
  conflictsWith: string[];
  /** 存下的绑定已经和这一条撞了（hotkeyClashes 给的另一条名字）：按下去只会到排在前面那条 */
  clashWith?: string;
  onSave: (combo: string) => void;
  /** 当前处于监听态的行 id（null = 没有行在录） */
  capturing: string | null;
  setCapturing: (id: string | null) => void;
}) {
  const listening = capturing === id;
  const [conflict, setConflict] = useState(false);
  const rootRef = useRef<HTMLSpanElement>(null);

  useEffect(() => {
    if (!listening) return;
    const onKey = (e: KeyboardEvent) => {
      // 输入法选词中放行给输入法，不吞掉组词按键；非组词态下录制期间吞掉全部按键防默认行为与全局触发
      if (e.isComposing || e.keyCode === 229) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      const d = captureDecision(e, conflictsWith, { isMac: IS_MAC });
      if (d.action === "cancel") {
        setCapturing(null);
        setConflict(false);
      } else if (d.action === "conflict") {
        // 留在监听态，可继续按其他组合
        setConflict(true);
      } else if (d.action === "save") {
        onSave(d.combo);
        setConflict(false);
        setCapturing(null);
      }
      // ignore：纯修饰键/无修饰键，继续等待
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [listening, conflictsWith, onSave, setCapturing]);

  useEffect(() => {
    if (!listening) return;
    const onMouseDown = (e: MouseEvent) => {
      if (
        rootRef.current &&
        e.target instanceof Node &&
        !rootRef.current.contains(e.target)
      ) {
        setCapturing(null);
        setConflict(false);
      }
    };
    window.addEventListener("mousedown", onMouseDown, true);
    return () => window.removeEventListener("mousedown", onMouseDown, true);
  }, [listening, setCapturing]);

  return (
    <span
      ref={rootRef}
      className="flex shrink-0 items-center gap-1.5 whitespace-nowrap text-xs"
    >
      {conflict && <span className="text-err-text">与其他快捷键冲突</span>}
      {!conflict && clashWith && !listening && (
        <span className="text-err-text">和「{clashWith}」重复</span>
      )}
      {/* 「恢复」放在按键左侧占位，「禁用」紧贴按键右侧：既保证各行按键竖向对齐，又避免未修改行在按键与「禁用」之间裂出大段空隙 */}
      <button
        type="button"
        tabIndex={value !== defaultValue ? undefined : -1}
        aria-hidden={value !== defaultValue ? undefined : true}
        onClick={() => {
          setCapturing(null);
          onSave(defaultValue);
        }}
        className={`${ghostActionClass} shrink-0 ${value !== defaultValue ? "" : "invisible"}`}
        title={`恢复默认 ${comboLabel(defaultValue)}`}
      >
        恢复
      </button>
      <button
        type="button"
        onClick={() => setCapturing(id)}
        className={`inline-flex h-7 min-w-14 shrink-0 items-center justify-center rounded-md border px-2 font-mono ${
          listening
            ? "border-cta-bd bg-inset text-cta-pill-text"
            : conflict || clashWith
              ? "border-err-text/50 text-err-text"
              : value === ""
                ? "border-dashed border-hairline bg-transparent text-l4"
                : "border-field bg-inset text-l2"
        }`}
        title={clashWith && !listening ? `和「${clashWith}」重复，按下去只会到排在前面的那一个；点这里换一个，或点「恢复」` : undefined}
      >
        {listening ? "按下新快捷键…" : comboLabel(value)}
      </button>
      <button
        type="button"
        tabIndex={value !== "" ? undefined : -1}
        aria-hidden={value !== "" ? undefined : true}
        onClick={() => {
          setCapturing(null);
          onSave("");
        }}
        className={`${ghostActionClass} shrink-0 ${value !== "" ? hoverRevealClass : "invisible"}`}
      >
        禁用
      </button>
    </span>
  );
}

/** 快捷键分区内容：页切八行 + 全局四行 + 固定的几个（只列出）；录制互斥态 capturing 在此层持有。
 *  2026-10-24 侧栏改版同步：页切顺序与字同侧栏（工作台 · 运行 · 搜对话 · 项目…），新增新对话、光标移到侧栏 */
export function HotkeysSection({
  settings,
  patch,
}: {
  settings: AppSettings | null;
  patch: (p: Partial<AppSettings>) => void;
}) {
  const [capturing, setCapturing] = useState<string | null>(null);
  const palette = settings?.hotkeyPalette ?? "mod+k";
  const chrome = settings?.hotkeyHideChrome ?? "mod+\\";
  const newChat = settings?.hotkeyNewChat ?? DEFAULT_NEW_CHAT_HOTKEY;
  const focusRail = settings?.hotkeyFocusRail ?? DEFAULT_FOCUS_RAIL_HOTKEY;
  const toggleSurface = settings?.hotkeyToggleSurface ?? DEFAULT_TOGGLE_SURFACE_HOTKEY;
  const newProject = settings?.hotkeyNewProject ?? DEFAULT_NEW_PROJECT_HOTKEY;
  const railSearch = settings?.hotkeyRailSearch ?? DEFAULT_RAIL_SEARCH_HOTKEY;
  const assistant = settings?.hotkeyAssistant ?? DEFAULT_ASSISTANT_HOTKEY;
  const pageSwitchOn = settings?.hotkeyPageSwitch !== false;
  const pageCombo = (id: string) =>
    settings?.hotkeyPages?.[id] ??
    PAGE_HOTKEY_DEFS.find((p) => p.id === id)?.combo ??
    "";
  const pageCombos = PAGE_HOTKEY_DEFS.map((p) => pageCombo(p.id));
  // 存量撞车（录制时会拒，但重排前存下的旧绑定会撞）：页面八条只在总开关开着时参与，关着它们本就不生效
  const clashes = hotkeyClashes(
    [
      ...(pageSwitchOn
        ? PAGE_HOTKEY_DEFS.map((p) => ({ id: p.id, label: p.label, combo: pageCombo(p.id) }))
        : []),
      { id: "newChat", label: "新对话", combo: newChat },
      { id: "newProject", label: "新项目", combo: newProject },
      { id: "railSearch", label: "搜索对话和项目", combo: railSearch },
      { id: "assistant", label: "项目助手", combo: assistant },
      { id: "focusRail", label: "在侧栏里选对话", combo: focusRail },
      { id: "toggleSurface", label: "聊天 / 终端", combo: toggleSurface },
      { id: "palette", label: "命令面板", combo: palette },
      { id: "chrome", label: "隐藏侧栏", combo: chrome },
    ],
    { isMac: IS_MAC, includeFixed: true },
  );

  return (
    <>
      {/* 成组编辑器统一内容卡（design-system 设置页条目）：「页面快捷键」「全局快捷键」
          各收一张卡，卡内标准列表行 = 功能名在左、控件靠右，宽屏双列；行不铺底色块。
          「页面切换」总开关管的就是这张卡，放进卡头，不再单独占一行悬在卡外 */}
      <Card
        title="页面快捷键"
        hint={
          pageSwitchOn
            ? "一键直达下面八个页面，编号同侧栏从上到下"
            : "已关闭：下面八个绑定暂不生效，仍可先改好"
        }
        hintTitle="「运行」不占编号，回到对话点侧栏里那一段"
        action={
          <Toggle
            checked={pageSwitchOn}
            onChange={(v) => void patch({ hotkeyPageSwitch: v })}
            label="页面切换"
          />
        }
      >
        {/* 总开关关闭时整组弱化示意（仍可编辑，方便先配好再开）；按内容区自身宽度切双列 */}
        <div className={`grid grid-cols-1 gap-x-8 @min-[42rem]/settings:grid-cols-2 @min-[42rem]/settings:[&>*:nth-last-child(2):nth-child(odd)]:border-b-0 ${pageSwitchOn ? "" : "opacity-50"}`}>
          {PAGE_HOTKEY_DEFS.map((p) => (
            <CardRow key={p.id} label={p.label} title={p.hint}>
              <HotkeyCapture
                id={p.id}
                value={pageCombo(p.id)}
                clashWith={clashes.get(p.id)}
                defaultValue={p.combo}
                conflictsWith={[
                  palette,
                  chrome,
                  newChat,
                  focusRail,
                  toggleSurface,
                  newProject,
                  railSearch,
                  assistant,
                  ...PAGE_HOTKEY_DEFS.filter((x) => x.id !== p.id).map(
                    (x) => pageCombo(x.id),
                  ),
                ]}
                onSave={(combo) =>
                  void patch({
                    hotkeyPages: {
                      ...(settings?.hotkeyPages ?? {}),
                      [p.id]: combo,
                    },
                  })
                }
                capturing={capturing}
                setCapturing={setCapturing}
              />
            </CardRow>
          ))}
        </div>
      </Card>
      <Card title="全局快捷键" hint="在任何页面都生效；「聊天 / 终端」只在运行页">
        <div className="grid grid-cols-1 gap-x-8 @min-[42rem]/settings:grid-cols-2 @min-[42rem]/settings:[&>*:nth-last-child(2):nth-child(odd)]:border-b-0">
          <CardRow
            label="新对话"
            title={
              IS_MAC
                ? "同侧栏「新对话」：开一段空白对话。正在输入框里写字时也能按；菜单栏「文件 → 新对话」固定是 ⌘N"
                : "同侧栏「新对话」：开一段空白对话。正在输入框里写字时也能按；光标在终端里时让给终端"
            }
          >
            <HotkeyCapture
              id="newChat"
              value={newChat}
              clashWith={clashes.get("newChat")}
              defaultValue={DEFAULT_NEW_CHAT_HOTKEY}
              conflictsWith={[palette, chrome, focusRail, toggleSurface, newProject, railSearch, assistant, ...pageCombos]}
              onSave={(combo) => void patch({ hotkeyNewChat: combo })}
              capturing={capturing}
              setCapturing={setCapturing}
            />
          </CardRow>
          <CardRow
            label="新项目"
            title="同侧栏「新项目」里的「新建项目…」：起个名字建一个新文件夹；添加已有文件夹在侧栏按钮的菜单里"
          >
            <HotkeyCapture
              id="newProject"
              value={newProject}
              clashWith={clashes.get("newProject")}
              defaultValue={DEFAULT_NEW_PROJECT_HOTKEY}
              conflictsWith={[palette, chrome, newChat, focusRail, toggleSurface, railSearch, assistant, ...pageCombos]}
              onSave={(combo) => void patch({ hotkeyNewProject: combo })}
              capturing={capturing}
              setCapturing={setCapturing}
            />
          </CardRow>
          <CardRow
            label="搜索对话和项目"
            title="同标题栏放大镜：按名字找对话和项目；侧栏收成图标或隐藏时项目树临时探出来"
          >
            <HotkeyCapture
              id="railSearch"
              value={railSearch}
              clashWith={clashes.get("railSearch")}
              defaultValue={DEFAULT_RAIL_SEARCH_HOTKEY}
              conflictsWith={[palette, chrome, newChat, focusRail, toggleSurface, newProject, assistant, ...pageCombos]}
              onSave={(combo) => void patch({ hotkeyRailSearch: combo })}
              capturing={capturing}
              setCapturing={setCapturing}
            />
          </CardRow>
          <CardRow
            label="项目助手"
            title="打开 / 收起项目助手：问的是项目页上次看的那个项目；同命令面板里的「问项目助手」"
          >
            <HotkeyCapture
              id="assistant"
              value={assistant}
              clashWith={clashes.get("assistant")}
              defaultValue={DEFAULT_ASSISTANT_HOTKEY}
              conflictsWith={[palette, chrome, newChat, focusRail, toggleSurface, newProject, railSearch, ...pageCombos]}
              onSave={(combo) => void patch({ hotkeyAssistant: combo })}
              capturing={capturing}
              setCapturing={setCapturing}
            />
          </CardRow>
          <CardRow
            label="在侧栏里选对话"
            title="光标移到侧栏里正看着的那段，之后 ↑ ↓ 选、回车打开、← → 收起 / 展开课题；侧栏收成图标或隐藏时项目树临时探出来"
          >
            <HotkeyCapture
              id="focusRail"
              value={focusRail}
              clashWith={clashes.get("focusRail")}
              defaultValue={DEFAULT_FOCUS_RAIL_HOTKEY}
              conflictsWith={[palette, chrome, newChat, toggleSurface, newProject, railSearch, assistant, ...pageCombos]}
              onSave={(combo) => void patch({ hotkeyFocusRail: combo })}
              capturing={capturing}
              setCapturing={setCapturing}
            />
          </CardRow>
          <CardRow
            label="聊天 / 终端"
            title="在运行页里按：同右上角 >_，在聊天和这段对话的终端之间来回切；光标在终端里也能按"
          >
            <HotkeyCapture
              id="toggleSurface"
              value={toggleSurface}
              clashWith={clashes.get("toggleSurface")}
              defaultValue={DEFAULT_TOGGLE_SURFACE_HOTKEY}
              conflictsWith={[palette, chrome, newChat, focusRail, newProject, railSearch, assistant, ...pageCombos]}
              onSave={(combo) => void patch({ hotkeyToggleSurface: combo })}
              capturing={capturing}
              setCapturing={setCapturing}
            />
          </CardRow>
          <CardRow label="命令面板" title="页面跳转 / 主题 / 侧栏">
            <HotkeyCapture
              id="palette"
              value={palette}
              clashWith={clashes.get("palette")}
              defaultValue="mod+k"
              conflictsWith={[chrome, newChat, focusRail, toggleSurface, newProject, railSearch, assistant, ...pageCombos]}
              onSave={(combo) => void patch({ hotkeyPalette: combo })}
              capturing={capturing}
              setCapturing={setCapturing}
            />
          </CardRow>
          <CardRow label="隐藏侧栏" title="界面只剩工作内容">
            <HotkeyCapture
              id="chrome"
              value={chrome}
              clashWith={clashes.get("chrome")}
              // JSX 属性里的字符串不认反斜杠转义："mod+\\" 会是两个反斜杠，和真绑定对不上（原先「恢复」常亮、点了还会存坏）
              defaultValue={"mod+\\"}
              conflictsWith={[palette, newChat, focusRail, toggleSurface, newProject, railSearch, assistant, ...pageCombos]}
              onSave={(combo) => void patch({ hotkeyHideChrome: combo })}
              capturing={capturing}
              setCapturing={setCapturing}
            />
          </CardRow>
        </div>
      </Card>
      {/* 改不了的几个也列出来（Ctrl+Tab 换对话、侧栏里 ↑↓ 等），免得只能在说明书里找 */}
      <Card title="固定快捷键">
        <div className="grid grid-cols-1 gap-x-8 @min-[42rem]/settings:grid-cols-2 @min-[42rem]/settings:[&>*:nth-last-child(2):nth-child(odd)]:border-b-0">
          {FIXED_HOTKEYS.map((k) => (
            <CardRow key={k.label} label={k.label} title={k.hint}>
              {/* 只读：左右镜像「恢复 / 禁用」占位，与上方两张卡的绑定钮竖向对齐 */}
              <span className="flex shrink-0 items-center gap-1.5 whitespace-nowrap text-xs">
                <span className={`${ghostActionClass} invisible shrink-0`} aria-hidden="true">恢复</span>
                <kbd className="inline-flex h-7 min-w-14 items-center justify-center rounded-md border border-hairline px-2 font-mono text-l3">
                  {IS_MAC ? k.mac : k.other}
                </kbd>
                <span className={`${ghostActionClass} invisible shrink-0`} aria-hidden="true">禁用</span>
              </span>
            </CardRow>
          ))}
        </div>
      </Card>
    </>
  );
}

/** 内置终端用哪个 shell：候选只列本机找得到的（后端 terminal_shell_options），选了没装的启动时回落自动 */
export function TerminalShellRow({
  value,
  onChange,
}: {
  value: string;
  onChange: (next: string) => void;
}) {
  const [options, setOptions] = useState<{ id: string; label: string; path: string }[]>([]);
  useEffect(() => {
    invoke<{ id: string; label: string; path: string }[]>("terminal_shell_options")
      .then(setOptions)
      .catch(() => setOptions([]));
  }, []);
  const missing = value !== "auto" && options.length > 0 && !options.some((o) => o.id === value);
  return (
    <Row
      label="内置终端 shell"
      hint={
        missing
          ? "选的 shell 本机找不到，新开的终端用自动"
          : IS_WINDOWS
            ? "新开的终端生效。自动 = Windows PowerShell；运行脚本固定用 Git Bash"
            : "新开的终端生效。自动 = 系统默认 shell"
      }
      labelTitle={options.map((o) => `${o.label}：${o.path}`).join("\n") || undefined}
    >
      <MenuSelect
        aria-label="内置终端 shell"
        className="w-48 max-w-full"
        value={missing ? "auto" : value}
        onChange={onChange}
        options={[
          { value: "auto", label: "自动" },
          ...options.map((o) => ({ value: o.id, label: o.label })),
        ]}
      />
    </Row>
  );
}
(TerminalShellRow as { isSettingRow?: boolean }).isSettingRow = true;

/** 一键卸载：清 Mesa 自己的数据，课题文件夹不动。确认两次，第二次要原样输入「卸载」。 */
export function UninstallRow() {
  const [busy, setBusy] = useState(false);
  const [armed, setArmed] = useState(false);
  const [typed, setTyped] = useState("");
  async function uninstall() {
    if (busy || typed.trim() !== "卸载") return;
    setBusy(true);
    try {
      const result = await invoke<{
        trashed: string[];
        errors: string[];
        deferred: string[];
      }>("uninstall_mesa");
      if (result.errors.length > 0 && result.trashed.length === 0) {
        // 一个目录都没移走：应用还完整，留在原处让人处理后重试
        await alertDialog(
          `卸载没有完成，Mesa 的目录一个都没移走：\n${result.errors.join("\n")}`,
        );
        setBusy(false);
        return;
      }
      // 移走过任何目录就必须退出（配置目录可能已在回收站，继续跑会写出半套新数据），没清掉的列给人退出后手动处理。
      // 界面记忆（最近项目、偏好等 ccode.* 键）在 WebView 的 localStorage 里，后端够不到；
      // 后端中途拒绝（如 Windows 上还有终端开在 Mesa 目录里）时会走 catch，设置不丢
      for (let i = localStorage.length - 1; i >= 0; i--) {
        const key = localStorage.key(i);
        if (key?.startsWith("ccode.")) localStorage.removeItem(key);
      }
      const notes: string[] = [];
      if (result.errors.length > 0) {
        notes.push(`有 ${result.errors.length} 项没能清掉，退出后请手动处理：\n${result.errors.join("\n")}`);
      }
      // Windows：网页数据目录被 Mesa 自己占着，运行中删不掉
      if (result.deferred.length > 0) {
        notes.push(`以下目录 Mesa 运行时被自身占用，退出后请手动删除：\n${result.deferred.join("\n")}`);
      }
      if (notes.length > 0) await alertDialog(notes.join("\n\n"));
      await exit(0);
    } catch (reason) {
      await alertDialog(`卸载没有完成：${String(reason)}`);
      setBusy(false);
    }
  }
  return (
    <div className="ccode-well mt-2 rounded-xl border border-hairline px-4 py-3">
      <div className="flex items-center gap-3">
        <span className="min-w-0 flex-1">
          <span className="block text-sm font-medium text-l1">卸载 Mesa</span>
          <span className="mt-0.5 block text-xs leading-relaxed text-l3">
            本机数据移入回收站，课题文件夹保留
          </span>
        </span>
        <button
          type="button"
          disabled={busy}
          onClick={() => void (async () => {
            const ok = await confirmDialog(
              "卸载 Mesa 的本机数据？\n\n" +
                "配置、密钥、技能库、会话索引和工作副本移入回收站；课题文件夹、论文和各家 AI 自己的会话不动。\n\n" +
                "应用本身要另外删：Mac 把 Mesa.app 拖进废纸篓，Windows 在「设置 → 应用」里卸载。",
              { danger: true, confirmText: "继续", focusCancel: true },
            );
            if (ok) setArmed(true);
          })()}
          className="inline-flex h-8 shrink-0 items-center justify-center rounded-lg border border-err-text/40 px-3.5 text-xs font-medium text-err-text transition-colors hover:bg-hover disabled:opacity-50"
        >
          卸载…
        </button>
      </div>
      {armed && (
        <form
          className="mt-2 flex items-center gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            void uninstall();
          }}
        >
          <input
            autoFocus
            value={typed}
            disabled={busy}
            onChange={(event) => setTyped(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Escape") {
                event.preventDefault();
                event.stopPropagation();
                setArmed(false);
                setTyped("");
              }
            }}
            placeholder="输入「卸载」"
            aria-label="输入卸载以确认"
            className={`${fieldClass} min-w-0 flex-1`}
          />
          <button
            type="submit"
            disabled={busy || typed.trim() !== "卸载"}
            className="inline-flex h-8 shrink-0 items-center justify-center rounded-md border border-err-text/40 px-3 text-xs font-medium text-err-text transition-colors hover:bg-hover disabled:opacity-50"
          >
            {busy ? "正在卸载…" : "确认卸载"}
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={() => {
              setArmed(false);
              setTyped("");
            }}
            className={`${ghostActionClass} shrink-0`}
          >
            取消
          </button>
        </form>
      )}
    </div>
  );
}

/** 自定义运行时：低频功能，平时只列已登记的条目；表单点「＋ 添加」或「编辑」才展开
 *  （原先五个空输入框常驻，是终端分区最占地方的东西，「添加」还被挤出首屏，2026-10-17） */
export function CustomRuntimeBlock({
  onError,
  onNotice,
}: {
  onError: (msg: string) => void;
  onNotice: (msg: string) => void;
}) {
  const [list, setList] = useState<CustomRuntimeDto[]>([]);
  const [name, setName] = useState("");
  const [command, setCommand] = useState("");
  const [args, setArgs] = useState("");
  const [cwd, setCwd] = useState("");
  const [envText, setEnvText] = useState("");
  const [editingId, setEditingId] = useState<string | null>(null);
  const [formOpen, setFormOpen] = useState(false);
  const [busy, setBusy] = useState(false);

  async function reload() {
    try {
      setList(await invoke<CustomRuntimeDto[]>("list_custom_runtimes"));
    } catch (e) {
      onError(String(e));
    }
  }

  useEffect(() => {
    void reload();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  function closeForm() {
    setEditingId(null);
    setName("");
    setCommand("");
    setArgs("");
    setCwd("");
    setEnvText("");
    setFormOpen(false);
  }

  async function save() {
    setBusy(true);
    try {
      const argList = args
        .split(/\s+/)
        .map((s) => s.trim())
        .filter(Boolean);
      const lines = envText
          .split(/\r?\n/)
          .map((line) => line.trim())
          .filter((line) => line && !line.startsWith("#"));
      const invalid = lines.find((line) => {
        const i = line.indexOf("=");
        return i <= 0 || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(line.slice(0, i).trim());
      });
      if (invalid) throw new Error(`环境变量格式无效：${invalid}`);
      const env = Object.fromEntries(
        lines
          .filter((line) => line.includes("="))
          .map((line) => {
            const i = line.indexOf("=");
            return [line.slice(0, i).trim(), line.slice(i + 1)];
          }),
      );
      await invoke("save_custom_runtime", {
        id: editingId,
        name,
        command,
        args: argList,
        env,
        cwd: cwd.trim() || null,
      });
      closeForm();
      onNotice("已保存自定义运行时");
      await reload();
    } catch (e) {
      onError(String(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card
      title="自定义运行时"
      hint="把本机一条命令登记成终端里可选的一项"
      hintTitle="当普通终端跑：不提供密钥、不解析会话。命令写绝对路径，或终端里直接能运行的命令名"
      action={
        !formOpen && (
          <button
            type="button"
            className={`${ghostActionClass} shrink-0`}
            onClick={() => setFormOpen(true)}
          >
            ＋ 添加
          </button>
        )
      }
    >
      {list.length === 0 && !formOpen && (
        <p className="px-1 py-1 text-xs text-l4">
          还没有登记
        </p>
      )}
      {list.length > 0 && (
        <ul className="space-y-0.5">
          {list.map((r) => (
            <li
              key={r.id}
              className="group flex items-center gap-2 rounded-md px-2 py-1.5 hover:bg-hover"
            >
              <span className="min-w-0 flex-1 truncate text-sm text-l2">
                {r.name}
                <span className="ml-2 font-mono text-micro text-l4">
                  {[r.command, ...r.args].join(" ")}
                </span>
              </span>
              <button
                type="button"
                className={`${ghostActionClass} ${hoverRevealClass} shrink-0 text-micro`}
                onClick={() => {
                  setEditingId(r.id);
                  setName(r.name);
                  setCommand(r.command);
                  setArgs(r.args.join(" "));
                  setCwd(r.cwd ?? "");
                  setEnvText(Object.entries(r.env ?? {}).map(([k, v]) => `${k}=${v}`).join("\n"));
                  setFormOpen(true);
                }}
              >
                编辑
              </button>
              <button
                type="button"
                className={`${ghostActionClass} ${hoverRevealClass} shrink-0 text-micro`}
                onClick={() => {
                  void (async () => {
                    if (
                      !(await confirmDialog(
                        `删除自定义运行时「${r.name}」？登记的命令会从列表里去掉，已有终端标签不受影响。`,
                        { danger: true },
                      ))
                    )
                      return;
                    try {
                      await invoke("delete_custom_runtime", { id: r.id });
                      await reload();
                      onNotice(`已删除自定义运行时「${r.name}」`);
                    } catch (e) {
                      onError(String(e));
                    }
                  })();
                }}
              >
                删除
              </button>
            </li>
          ))}
        </ul>
      )}
      {formOpen && (
        <form
          className={list.length > 0 ? "mt-3" : ""}
          onSubmit={(e) => {
            e.preventDefault();
            if (!busy && name.trim() && command.trim()) void save();
          }}
        >
          {/* 表单按「是什么 → 怎么跑 → 在哪跑」排成两列，环境变量多行占整宽 */}
          <div className="grid grid-cols-1 gap-2 @min-[36rem]/settings:grid-cols-2">
            <input
              className={`${fieldFixed} w-full`}
              placeholder="名称"
              aria-label="运行时名称"
              autoFocus
              value={name}
              onChange={(e) => setName(e.target.value)}
            />
            <input
              className={`${fieldFixed} w-full font-mono text-xs`}
              placeholder="命令（绝对路径或命令名）"
              aria-label="命令"
              value={command}
              onChange={(e) => setCommand(e.target.value)}
            />
            <input
              className={`${fieldFixed} w-full font-mono text-xs`}
              placeholder="参数（可选，空格分开）"
              aria-label="参数"
              value={args}
              onChange={(e) => setArgs(e.target.value)}
            />
            <input
              className={`${fieldFixed} w-full font-mono text-xs`}
              placeholder="默认工作目录（可选，只在没有项目目录时用）"
              aria-label="默认工作目录"
              value={cwd}
              onChange={(e) => setCwd(e.target.value)}
            />
            <textarea
              className={`${fieldFixed} h-auto w-full py-1.5 font-mono text-xs @min-[36rem]/settings:col-span-2`}
              placeholder={"环境变量（可选，每行 KEY=VALUE）"}
              aria-label="环境变量"
              value={envText}
              onChange={(e) => setEnvText(e.target.value)}
              rows={2}
            />
          </div>
          <div className="mt-2 flex justify-end gap-2">
            <button type="button" className={`${ghostActionClass} shrink-0`} onClick={closeForm}>
              取消
            </button>
            <button
              type="submit"
              className={`${rowActionClass} shrink-0`}
              disabled={busy || !name.trim() || !command.trim()}
            >
              {editingId ? "保存修改" : "添加"}
            </button>
          </div>
        </form>
      )}
    </Card>
  );
}
