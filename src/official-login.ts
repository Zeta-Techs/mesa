/** 官方账号卡片式登录的纯逻辑（登录方式清单、检查时间文案、账号摘要） */

export interface OfficialLoginMethodOption {
  id: string;
  label: string;
  hint: string;
  needsTerminal?: boolean;
}

const METHODS_BY_AGENT: Record<string, OfficialLoginMethodOption[]> = {
  codex: [
    {
      id: "browser",
      label: "浏览器一键登录",
      hint: "推荐：拉起官方 Codex 登录流程，在本机浏览器里确认 ChatGPT 账号",
    },
    {
      id: "device",
      label: "设备码登录",
      hint: "适合代理环境或在其他设备上打开链接并输入一次性验证码",
    },
  ],
  "claude-code": [
    {
      id: "claudeai",
      label: "Claude 订阅账号",
      hint: "推荐：在浏览器登录 claude.ai（Pro / Max / Team）",
    },
    {
      id: "sso",
      label: "企业 SSO 登录",
      hint: "使用组织单点登录完成 Claude Code 认证",
    },
  ],
  agy: [
    {
      id: "browser",
      label: "Google 官方账号",
      hint: "通过官方 Antigravity CLI 打开 Google 浏览器认证（单官方账号）",
    },
  ],
  kimi: [
    {
      id: "default",
      label: "Kimi 官方登录",
      hint: "通过官方 Kimi CLI 打开登录页或显示设备码",
    },
  ],
  grok: [
    {
      id: "default",
      label: "Grok 官方登录",
      hint: "通过官方 Grok CLI 打开登录页完成认证",
    },
  ],
  cursor: [
    {
      id: "default",
      label: "Cursor 官方登录",
      hint: "通过官方 Cursor CLI 打开浏览器认证",
    },
  ],
  gemini: [
    {
      id: "terminal",
      label: "终端内 /auth 登录",
      hint: "Gemini CLI 没有独立登录子命令，需在终端启动后输入 /auth 选 Sign in with Google",
      needsTerminal: true,
    },
  ],
  qwen: [
    {
      id: "terminal",
      label: "终端内 /auth 登录",
      hint: "Qwen Code 需在终端启动后输入 /auth 完成官方账号认证",
      needsTerminal: true,
    },
  ],
  codebuddy: [
    {
      id: "terminal",
      label: "终端内登录",
      hint: "CodeBuddy Code 需在终端启动后按提示完成登录",
      needsTerminal: true,
    },
  ],
};

export function officialLoginMethodsFor(agentId: string): OfficialLoginMethodOption[] {
  return (
    METHODS_BY_AGENT[agentId] ?? [
      {
        id: "default",
        label: "官方登录",
        hint: "调用官方 CLI 完成登录",
      },
    ]
  );
}

export function defaultOfficialLoginMethod(agentId: string): string {
  return officialLoginMethodsFor(agentId)[0]?.id ?? "default";
}

export function agentNeedsTerminalLogin(agentId: string): boolean {
  const methods = officialLoginMethodsFor(agentId);
  return methods.length > 0 && methods.every((m) => m.needsTerminal === true);
}

/** 组头「检查于刚刚 / 检查于 N 分钟前」文案 */
export function formatCheckedAgo(checkedAtMs: number | null | undefined, nowMs = Date.now()): string | null {
  if (!checkedAtMs || !Number.isFinite(checkedAtMs)) return null;
  const diffSec = Math.max(0, Math.floor((nowMs - checkedAtMs) / 1000));
  if (diffSec < 45) return "检查于刚刚";
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return `检查于 ${mins} 分钟前`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `检查于 ${hours} 小时前`;
  const days = Math.floor(hours / 24);
  return `检查于 ${days} 天前`;
}

/** 把邮箱与套餐拼成一行状态描述 */
export function formatOfficialIdentity(email?: string | null, plan?: string | null): string | null {
  const e = email?.trim() || "";
  const p = plan?.trim() || "";
  if (e && p) return `${e} · ${p}`;
  if (e) return e;
  if (p) return p;
  return null;
}
