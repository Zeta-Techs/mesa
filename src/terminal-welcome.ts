/**
 * 终端未启动空态：卡上目录文案与底栏收口纯逻辑（无 DOM）。
 * 身份（agent / 配置 / 模型）只活在启动栏；卡上只回答「在这个目录运行」。
 */
import { abbrevHome, samePath } from "./path-utils.ts";

/** 无存活 PTY = 未启动（含刚挂载、status 尚未上报）。 */
export function isTerminalIdle(
  status: { ptyId?: string | null } | null | undefined,
): boolean {
  return !status?.ptyId;
}

/** 空态卡上的目录短名：家目录折 ~；空串与裸 ~ 都显示 ~。 */
export function welcomeCwdShown(
  cwd: string,
  home: string,
  isWindows = false,
): string {
  const raw = cwd.trim() || "~";
  if (raw === "~") return "~";
  return home ? abbrevHome(raw, home, isWindows) : raw;
}

/** 未启动且目录是家/裸 ~/随手聊（新标签默认落在随手聊）时，标签不要显示成 ~ 或 scratch。 */
export function idleTabTitle(cwd: string, idle: boolean): string | null {
  if (!idle) return null;
  const raw = cwd.trim() || "~";
  if (raw === "~") return "未启动";
  if (/[\\/]ccode[\\/]scratch$/i.test(raw.replace(/[\\/]+$/, ""))) return "未启动";
  const base = raw.replace(/[\\/]+$/, "").split(/[\\/]/).pop() ?? raw;
  if (base === "~") return "未启动";
  return null;
}

/** 聊天输入框底栏的目录芯片文字（2026-10-17 用户：「将在 ~ 开始」应该是选项目）：
 *  已添加项目显示项目名，随手聊 / 主目录写白话，其余写文件夹名 */
export function cwdChipLabel(input: {
  cwd: string;
  home: string;
  projectPaths: readonly string[];
  recentRepos?: readonly { path: string; name: string }[];
  isWindows?: boolean;
}): string {
  const isWindows = input.isWindows ?? false;
  const raw = input.cwd.trim();
  const home = input.home.trim();
  const base = home.replace(/[\\/]+$/, "");
  const current =
    !raw || raw === "~" ? home : raw.startsWith("~") && base ? `${base}${raw.slice(1)}` : raw;
  if (!current) return "主目录";
  if (home && samePath(current, home, isWindows)) return "主目录";
  const tail = current.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || current;
  if (/[\\/]ccode[\\/]scratch$/i.test(current.replace(/[\\/]+$/, ""))) return "随手聊";
  if (input.projectPaths.some((p) => samePath(p, current, isWindows))) {
    return (
      input.recentRepos?.find((r) => samePath(r.path, current, isWindows))?.name?.trim() || tail
    );
  }
  return tail;
}
