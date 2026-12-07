/**
 * 系统权限引导清单、状态文案与错误归类纯逻辑（tests/system-permissions.test.ts）：
 * - 统一收口 Mesa 会触发的全部操作系统级隐私/通知权限，避免各功能各自拼零散红字；
 * - 平台分支严格经 isMac / isWindows 显式入参，便于三平台单测与前端复用。
 */

export type SystemPermissionKind =
  | "microphone"
  | "speech"
  | "screen_recording"
  | "accessibility"
  | "automation"
  | "notifications";

export type SystemPermissionStatus =
  | "granted"
  | "denied"
  | "not_determined"
  | "restricted"
  | "on_demand"
  | "not_needed"
  | "unsupported";

export interface SystemPermissionItemDto {
  kind: SystemPermissionKind;
  status: SystemPermissionStatus;
  canRequestInApp: boolean;
  canOpenSettings: boolean;
  note?: string | null;
}

export interface SystemPermissionMeta {
  kind: SystemPermissionKind;
  shortLabel: string;
  title: string;
  purpose: string;
  settingsPath: string;
  steps: readonly string[];
  fallbackTip?: string;
  restartHint?: string;
  /** macOS 上麦克风与语音识别分列两项，弹窗里顺手给另一项直达入口 */
  companionKind?: SystemPermissionKind;
  companionButtonLabel?: string;
}

export function visibleSystemPermissionKinds(
  isMac: boolean,
  isWindows: boolean,
): SystemPermissionKind[] {
  if (isMac) {
    return [
      "microphone",
      "speech",
      "screen_recording",
      "accessibility",
      "automation",
      "notifications",
    ];
  }
  if (isWindows) {
    return ["microphone", "speech", "notifications"];
  }
  return ["notifications"];
}

export function getSystemPermissionMeta(
  kind: SystemPermissionKind,
  isMac: boolean,
  isWindows: boolean,
): SystemPermissionMeta {
  const sysDictation = isMac
    ? "不想单独开应用权限？随时可以在输入框里连按两下 Fn 键使用 macOS 系统听写。"
    : isWindows
      ? "也可以直接在输入框里按 Win + H 使用 Windows 系统听写。"
      : "也可以直接使用系统自带输入法的语音听写功能。";

  switch (kind) {
    case "microphone":
      return {
        kind,
        shortLabel: "麦克风",
        title: isMac ? "需要麦克风与语音识别权限" : "需要麦克风权限",
        purpose: "用于在聊天输入框里点击语音按钮口述内容，不会在后台录音。",
        settingsPath: isMac
          ? "系统设置 → 隐私与安全性 → 麦克风"
          : isWindows
            ? "系统设置 → 隐私和安全性 → 麦克风"
            : "系统声音与隐私设置 → 麦克风",
        steps: isMac
          ? [
              "点击下方按钮前往系统「麦克风」设置（若弹出系统询问窗，直接点「允许」）。",
              "在应用列表里打开 Mesa 的开关；若使用开发窗口，请一并允许启动终端。",
              "若开启后仍提示无语音识别权限，再点下方「语音识别设置」同步开启。",
            ]
          : [
              "点击下方按钮打开 Windows「麦克风」隐私设置。",
              "确认已开启「麦克风访问」和「允许桌面应用访问你的麦克风」。",
              "回到 Mesa 点「我已开启，重试」即可开始口述。",
            ],
        fallbackTip: sysDictation,
        companionKind: isMac ? "speech" : undefined,
        companionButtonLabel: isMac ? "打开语音识别设置" : undefined,
      };
    case "speech":
      return {
        kind,
        shortLabel: "语音识别",
        title: "需要系统语音识别权限",
        purpose: "用于将你在输入框里的语音口述实时转成文字。",
        settingsPath: isMac
          ? "系统设置 → 隐私与安全性 → 语音识别"
          : isWindows
            ? "系统设置 → 隐私和安全性 → 语音"
            : "系统语音识别设置",
        steps: isMac
          ? [
              "点击下方按钮打开「语音识别」设置，在列表中开启 Mesa。",
              "同时确认「麦克风」里也已允许 Mesa 访问。",
              "开启后回到 Mesa 点击「我已开启，重试」。",
            ]
          : [
              "点击下方按钮打开 Windows「语音」设置并启用在线语音识别。",
              "同时确认「麦克风」隐私权限已开启，回到 Mesa 重试。",
            ],
        fallbackTip: sysDictation,
        companionKind: isMac ? "microphone" : undefined,
        companionButtonLabel: isMac ? "打开麦克风设置" : undefined,
      };
    case "screen_recording":
      return {
        kind,
        shortLabel: "录屏与系统录音",
        title: "需要录屏与系统录音权限",
        purpose: "用于「随手抓屏」框选区域或点选其他窗口截图，直接附进聊天输入框。",
        settingsPath: isMac
          ? "系统设置 → 隐私与安全性 → 录屏与系统录音"
          : "系统屏幕捕获权限设置",
        steps: isMac
          ? [
              "点击下方按钮打开「录屏与系统录音」设置。",
              "在列表中找到 Mesa 并打开开关（若列表里没有，可先点左下角 + 添加 Mesa）。",
              "勾选后按系统提示重启一次 Mesa，即可正常框选抓屏。",
            ]
          : ["确认系统安全软件未拦截屏幕截图，然后回到 Mesa 重试。"],
        restartHint: isMac
          ? "macOS 首次开启录屏权限后，通常需要退出并重新打开一次 Mesa 才能生效。"
          : undefined,
        fallbackTip: "也可以先用系统截图快捷键截好图，再直接粘贴或拖进输入框。",
      };
    case "accessibility":
      return {
        kind,
        shortLabel: "辅助功能",
        title: "需要辅助功能权限",
        purpose: "用于「随手抓屏」时顺带读取目标窗口的可读文字（已自动脱敏），帮 AI 更准理解报错与页面内容。",
        settingsPath: isMac
          ? "系统设置 → 隐私与安全性 → 辅助功能"
          : "系统辅助功能设置",
        steps: isMac
          ? [
              "点击下方按钮打开「辅助功能」设置。",
              "在列表里找到 Mesa 并打开开关（可能需要输入解锁密码或 Touch ID）。",
              "开启后即时生效，无需重启 Mesa。",
            ]
          : ["在系统辅助功能设置中允许 Mesa 后重试。"],
        fallbackTip: "不开此权限不影响普通截屏，只是抓屏时不会自动附带目标窗口的文字摘录。",
      };
    case "automation":
      return {
        kind,
        shortLabel: "自动化",
        title: "需要系统自动化权限",
        purpose: "用于在外部终端继续对话、将文献一键同步到 EndNote，以及抓屏时识别当前前台应用窗口。",
        settingsPath: isMac
          ? "系统设置 → 隐私与安全性 → 自动化"
          : "系统应用协作设置",
        steps: isMac
          ? [
              "点击下方按钮打开「自动化」设置。",
              "在列表里展开 Mesa，打开对应目标应用（如终端、Ghostty、iTerm、EndNote、System Events）的开关。",
              "回到 Mesa 重新触发刚才的操作即可。",
            ]
          : ["在系统设置里放行应用协作后回到 Mesa 重试。"],
        fallbackTip: "外部终端若暂时不方便授权，也可以在弹层里点「复制启动命令」直接粘到终端运行。",
      };
    case "notifications":
      return {
        kind,
        shortLabel: "系统通知",
        title: "需要系统通知权限",
        purpose: "当 Mesa 退到后台、AI 停下等你确认或定时任务跑完时，第一时间弹提醒不漏事。",
        settingsPath: isMac
          ? "系统设置 → 通知 → Mesa"
          : isWindows
            ? "系统设置 → 系统 → 通知"
            : "系统通知设置",
        steps: isMac
          ? [
              "点击下方按钮打开「通知」设置，在应用列表里找到 Mesa。",
              "打开「允许通知」，并按习惯选横幅或提醒样式。",
              "回到 Mesa 后，后台等待确认与任务完成就会正常提醒。",
            ]
          : [
              "点击下方按钮打开系统「通知」设置。",
              "开启通知总开关，并在应用列表里允许 Mesa 发送通知。",
            ],
        fallbackTip: "也可以在设置页开启「桌宠」，让桌面上的小桌在有事等你时直接出声提醒。",
      };
  }
}

export function permissionStatusPresentation(status: SystemPermissionStatus): {
  label: string;
  tone: "ok" | "warn" | "muted";
} {
  switch (status) {
    case "granted":
      return { label: "已允许", tone: "ok" };
    case "not_needed":
      return { label: "无需授权", tone: "ok" };
    case "denied":
      return { label: "未开启", tone: "warn" };
    case "restricted":
      return { label: "受系统限制", tone: "warn" };
    case "not_determined":
      return { label: "未申请", tone: "muted" };
    case "on_demand":
      return { label: "按需授权", tone: "muted" };
    case "unsupported":
      return { label: "系统托管", tone: "muted" };
  }
}

/**
 * 根据报错原文识别是否属于操作系统权限缺失；非权限类报错返回 null（绝不误弹窗）。
 */
export function detectSystemPermissionKind(
  errorText: string,
  hint?: SystemPermissionKind,
): SystemPermissionKind | null {
  const s = errorText.trim();
  if (!s) return null;
  const lower = s.toLowerCase();

  // AppleScript / Automation 明确拒绝（-1743）
  if (
    lower.includes("-1743") ||
    lower.includes("not authorized to send apple events") ||
    s.includes("不允许发送 Apple 事件") ||
    s.includes("自动化权限")
  ) {
    return "automation";
  }

  // 辅助功能权限缺失
  if (
    lower.includes("-25211") ||
    lower.includes("not allowed assistive access") ||
    s.includes("辅助功能")
  ) {
    return "accessibility";
  }

  // 录屏与系统录音权限缺失
  if (
    s.includes("录屏与系统录音") ||
    s.includes("录屏权限") ||
    s.includes("截图文件为空") ||
    lower.includes("could not create image from display") ||
    lower.includes("screen recording")
  ) {
    return "screen_recording";
  }

  // 麦克风 / 语音识别权限缺失
  if (
    lower.includes("not-allowed") ||
    lower.includes("service-not-allowed") ||
    s.includes("麦克风") ||
    s.includes("语音识别权限")
  ) {
    return hint === "speech" ? "speech" : "microphone";
  }

  // 通知权限缺失
  if (s.includes("通知权限") || (hint === "notifications" && lower.includes("denied"))) {
    return "notifications";
  }

  return null;
}
