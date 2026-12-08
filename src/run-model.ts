/**
 * Project → Task → Run 的前端纯逻辑（与 runs.rs 双端镜像）。
 * 工作台「正在进行」只列交互活；无头不进主卡。
 */
import { samePath } from "./path-utils.ts";

export type RunTaskKind =
  | "pipeline_step"
  | "coding_lane"
  | "office_doc"
  | "free_research"
  | "watch"
  | "reader"
  | "scratch"
  | "login";

export type RunPermission = "discuss" | "write_tree";

/** 入口幂等键闭集：旧 `wt:` 升格为 `lane:`。 */
export function canonicalizeReuseKey(key: string | undefined): string {
  const t = key?.trim() ?? "";
  if (t.startsWith("wt:")) return `lane:${t.slice(3)}`;
  return t;
}

export function inferTaskKind(
  reuseKey: string | undefined,
  isolationPath: string,
): RunTaskKind {
  const key = canonicalizeReuseKey(reuseKey);
  if (key.startsWith("login:")) return "login";
  if (key.startsWith("reader:")) return "reader";
  if (key.startsWith("watch:")) return "watch";
  if (key.startsWith("office:")) return "office_doc";
  if (key.startsWith("free:") || key.startsWith("research:")) return "free_research";
  if (key.startsWith("ws:")) return "pipeline_step";
  if (key.startsWith("lane:") || key.startsWith("coding:")) return "coding_lane";
  if (key.startsWith("headless:")) return "scratch";
  const path = isolationPath.replace(/\\/g, "/");
  if (path.includes("/ccode/scratch") || path.includes("/ccode\\scratch")) {
    return "scratch";
  }
  if (path.includes("/ccode/workspaces/") || path.includes("/ccode/workspaces\\")) {
    return "pipeline_step";
  }
  if (path.includes("/ccode/worktrees/") || path.includes("/ccode/worktrees\\")) {
    return "coding_lane";
  }
  return "scratch";
}

/** 用户点开的任务标签（关了还想找回来）；登录 / 无头巡检不算。 */
export function isTaskReuseKey(reuseKey: string | undefined): boolean {
  const key = canonicalizeReuseKey(reuseKey);
  return (
    key.startsWith("ws:") ||
    key.startsWith("lane:") ||
    key.startsWith("office:") ||
    key.startsWith("free:") ||
    key.startsWith("task:") ||
    key.startsWith("reader:") ||
    key.startsWith("custom:") ||
    key.startsWith("research:") ||
    key.startsWith("coding:")
  );
}

/** 标签手上那条 Run 的身份里会随人操作变的三样（runs.rs open_at 身份校验的子集）。
 *  连接、模型、思考档不算身份：换了照旧沿用原 Run、接回原会话。 */
export interface RunIdentity {
  agentId: string;
  cwd: string;
  permission: RunPermission;
}

export type RunIdentityChange = "same" | "permission" | "agent" | "cwd";

/**
 * 这次启动还能不能沿用标签手上的 Run（2026-10-29）：Agent 停下后在聊天层换了目录 / Agent 再启动，
 * 带旧 id 会被 open_at 拒（「Run 身份与启动目标不一致」）。
 * - same：沿用原 Run，按原会话接回
 * - permission：只换了权限，另开 Run、接回原会话（同换权限重开）
 * - agent / cwd：换了 Agent 或目录（两样都换报 cwd），另开 Run、开新会话——原会话属于别家 CLI / 别的目录，接不回；
 *   cwd 还意味着离开了原来那个目标的目录，调用方不再把新 Run 挂到原目标上
 * 目录先展开 `~` 再按 samePath 比；bound 为空（还没绑过 Run）一律 same。
 */
export function compareRunIdentity(
  bound: RunIdentity | null,
  next: RunIdentity,
  home: string,
  isWindows = false,
): RunIdentityChange {
  if (!bound) return "same";
  const expand = (p: string) => {
    const t = p.trim();
    if (!home) return t;
    if (t === "~") return home;
    if (t.startsWith("~/") || t.startsWith("~\\")) return `${home}${t.slice(1)}`;
    return t;
  };
  if (!samePath(expand(bound.cwd), expand(next.cwd), isWindows)) return "cwd";
  if (bound.agentId !== next.agentId) return "agent";
  if (bound.permission !== next.permission) return "permission";
  return "same";
}
