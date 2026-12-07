/**
 * 工作概览快捷动作纯逻辑（tests/overview-actions.test.ts）：
 * - 选择默认外部编辑器（记住上次选用，失效时回落首个已装编辑器或系统文件管理器）；
 * - 校验并过滤 Git 分支名（切换 / 新建前即时反馈，避免无效分支名打到 git）；
 * - 校验项目脚本草稿（脚本名 + 运行命令，与后端 ws_settings.rs 同口径）。
 */

export const LAST_EXTERNAL_EDITOR_KEY = "ccode.overview.lastEditor";

export interface ExternalEditorDto {
  id: string;
  label: string;
  kind: "editor" | "finder";
}

export interface GitBranchDto {
  name: string;
  current: boolean;
  upstream: string | null;
}

export interface ProjectRunScript {
  name: string;
  command: string;
  default: boolean;
}

/** 根据已探测到的编辑器列表与上次偏好挑出默认打开方式 */
export function pickPreferredEditor(
  editors: readonly ExternalEditorDto[],
  savedId: string | null | undefined,
): ExternalEditorDto | null {
  if (editors.length === 0) return null;
  if (savedId) {
    const hit = editors.find((e) => e.id === savedId);
    if (hit) return hit;
  }
  return editors.find((e) => e.kind === "editor") ?? editors[0]!;
}

/** 校验新 Git 分支名是否合法（与后端 git_info::validate_git_branch_name 对齐） */
export function validateBranchName(raw: string): { ok: true; name: string } | { ok: false; reason: string } {
  const name = raw.trim();
  if (!name) return { ok: false, reason: "分支名不能为空" };
  if (name.length > 120) return { ok: false, reason: "分支名太长（最多 120 个字符）" };
  if (
    name.startsWith("-") ||
    name.startsWith("/") ||
    name.endsWith("/") ||
    name.endsWith(".") ||
    name.endsWith(".lock") ||
    name.includes("..") ||
    name.includes("//") ||
    name.includes("@{") ||
    /[\s\x00-\x1f\x7f~^:?*[\\]/.test(name)
  ) {
    return { ok: false, reason: "分支名含非法字符或格式不正确" };
  }
  return { ok: true, name };
}

/** 按关键词过滤分支列表，并告知是否可作为新分支直接创建 */
export function filterGitBranches(
  branches: readonly GitBranchDto[],
  query: string,
): { matches: GitBranchDto[]; canCreate: string | null } {
  const q = query.trim();
  if (!q) return { matches: [...branches], canCreate: null };
  const lower = q.toLowerCase();
  const matches = branches.filter((b) => b.name.toLowerCase().includes(lower));
  const exact = branches.some((b) => b.name === q);
  const valid = !exact ? validateBranchName(q) : null;
  return {
    matches,
    canCreate: valid && valid.ok ? valid.name : null,
  };
}

/** 校验项目脚本新建表单（脚本名不能含控制字符，命令不能为空） */
export function validateRunScriptDraft(
  rawName: string,
  rawCommand: string,
): { ok: true; name: string; command: string } | { ok: false; reason: string } {
  const name = rawName.trim();
  const command = rawCommand.trim();
  if (!name) return { ok: false, reason: "请填写脚本名称（如 dev、test）" };
  if (/[\x00-\x1f\x7f]/.test(name)) return { ok: false, reason: "脚本名称不能包含换行或控制字符" };
  if (!command) return { ok: false, reason: "请填写要运行的命令" };
  return { ok: true, name, command };
}
