/**
 * 首次使用分场景路由、无账号先读本地、随手聊确认转项目、独立沙盒示例与免重复打扰纯逻辑（R33 / V33A / V33B）。
 */
import { pathKey, pathWithin, samePath } from "./path-utils.ts";
import { isScratchCwd } from "./quick-chat.ts";
import { resolveStartAction, type LastPlaceRecord, type StartAction } from "./start-page.ts";
import { normalizeWorkMode } from "./work-mode.ts";

export type FirstUseScenarioKind =
  | "no_project"
  | "existing_dir"
  | "research_selected"
  | "returning_user";

export interface FirstUseProjectSummary {
  path: string;
  workMode?: string | null;
  hasConfiguredMaterials?: boolean;
}

export interface ClassifyFirstUseInput {
  activeCwd?: string | null;
  homeDir: string;
  projects: readonly FirstUseProjectSummary[];
  profileCount: number;
  userSessionCount: number;
  hasLastChat: boolean;
  lastProjectPath?: string | null;
  lastPlace?: LastPlaceRecord | null;
  startPageSetting?: unknown;
  researchSetupSkipped?: boolean;
  isOffline?: boolean;
  isWindows?: boolean;
}

export interface FirstUseScenarioPlan {
  scenario: FirstUseScenarioKind;
  /** 无账号或离线时是否允许直接浏览本地目录、PDF 与已有项目记录 */
  localReadAllowed: true;
  /** 首屏恢复或进入时绝不自动发起付费模型回合 */
  autoOpenPaidTurn: false;
  /** 普通空白对话与随手聊绝不显示常驻顶部工作指引横幅 */
  showPersistentTopGuide: false;
  /** 仅在首次打开尚未配置资料且未跳过的科研项目主对话时展示短设定卡 */
  showResearchSetupCard: boolean;
  /** 启动或进入时的推荐落点 */
  startAction: StartAction;
}

function joinFsPath(base: string, child: string, isWindows: boolean): string {
  const sep = isWindows ? "\\" : "/";
  const trimmed = base.trim().replace(/[\\/]+$/, "");
  return trimmed ? `${trimmed}${sep}${child}` : child;
}

/**
 * 严格区分四类首次/回归进入场景：
 * - `research_selected`：当前显式打开了科研项目；
 * - `existing_dir`：当前打开了本地已有目录（含未登记文件夹或无账号浏览本地项目）；
 * - `returning_user`：已有历史会话或上次位置记录的老用户回归，直接回上次位置；
 * - `no_project`：全新空态，允许先看本地资料、体验独立沙盒示例或随手聊。
 */
export function classifyFirstUseScenario(input: ClassifyFirstUseInput): FirstUseScenarioPlan {
  const isWindows = input.isWindows ?? false;
  const projectPaths = input.projects.map((p) => p.path);
  const startAction = resolveStartAction(input.startPageSetting, {
    hasLastChat: input.hasLastChat,
    lastProjectPath: input.lastProjectPath ?? null,
    projectPaths,
    lastPlace: input.lastPlace ?? null,
    isWindows,
  });

  const rawCwd = (input.activeCwd ?? "").trim();
  const isHome = Boolean(rawCwd && input.homeDir && samePath(rawCwd, input.homeDir, isWindows));
  const isScratch = Boolean(rawCwd && isScratchCwd(rawCwd, isWindows));
  const matchedProject = rawCwd
    ? input.projects.find((p) => samePath(p.path, rawCwd, isWindows)) ?? null
    : null;

  if (matchedProject && normalizeWorkMode(matchedProject.workMode) === "research") {
    return {
      scenario: "research_selected",
      localReadAllowed: true,
      autoOpenPaidTurn: false,
      showPersistentTopGuide: false,
      showResearchSetupCard:
        !matchedProject.hasConfiguredMaterials && !input.researchSetupSkipped,
      startAction,
    };
  }

  if (rawCwd && !isHome && !isScratch) {
    return {
      scenario: "existing_dir",
      localReadAllowed: true,
      autoOpenPaidTurn: false,
      showPersistentTopGuide: false,
      showResearchSetupCard: false,
      startAction,
    };
  }

  const hasReturningFootprint =
    input.userSessionCount > 0 ||
    input.hasLastChat ||
    Boolean(input.lastPlace) ||
    (input.profileCount > 0 && input.projects.length > 0);

  if (hasReturningFootprint) {
    return {
      scenario: "returning_user",
      localReadAllowed: true,
      autoOpenPaidTurn: false,
      showPersistentTopGuide: false,
      showResearchSetupCard: false,
      startAction,
    };
  }

  if (input.projects.length > 0) {
    return {
      scenario: "existing_dir",
      localReadAllowed: true,
      autoOpenPaidTurn: false,
      showPersistentTopGuide: false,
      showResearchSetupCard: false,
      startAction,
    };
  }

  return {
    scenario: "no_project",
    localReadAllowed: true,
    autoOpenPaidTurn: false,
    showPersistentTopGuide: false,
    showResearchSetupCard: false,
    startAction,
  };
}

/**
 * 判断是否应抑制自动向导弹窗或底部催促接账号的粘性提示（V33B）：
 * 用户点过「不再显示」、点过跳过连接 / 先打开本地资料，或当前处于离线状态时，一律不重复拦截。
 */
export function shouldSuppressOnboardingNag(input: {
  status: "unset" | "active" | "dismissed" | "done";
  welcomed: boolean;
  connectionSkipped?: boolean;
  isOffline?: boolean;
  trigger: "auto_modal" | "connect_toast";
}): boolean {
  if (input.status !== "active") return true;
  if (input.isOffline) return true;
  if (input.connectionSkipped) return true;
  if (input.trigger === "auto_modal" && input.welcomed) return true;
  return false;
}

export interface ScratchToProjectPlan {
  kind: "create_dedicated_dir" | "register_existing_dir";
  projectName: string;
  parentDir: string | null;
  targetDir: string;
  confirmTitle: string;
  confirmButtonText: string;
  preservedDraftText: string;
  refusesSharedScratchRoot: boolean;
}

function sanitizeFolderName(raw: string): string {
  const cleaned = raw
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^\.+|\.+$/g, "");
  return cleaned.slice(0, 40).trim() || "随手聊课题";
}

/**
 * 规划将当前对话目录转为正式项目（V33A）：
 * - 若当前在共用随手聊目录 `~/ccode/scratch`，绝不直接把 `scratch` 根目录登记成项目，
 *   而是在 `~/ccode/projects/<项目名>` 下分配独立目录、去重命名并保留当前未发草稿；
 * - 若当前已是普通未登记文件夹，则确认后原地登记、不改动任何文件。
 */
export function planScratchToProjectConversion(input: {
  cwd: string;
  homeDir: string;
  sessionTitle?: string | null;
  draftText?: string | null;
  existingProjectPaths?: readonly string[];
  isWindows?: boolean;
}): ScratchToProjectPlan | null {
  const isWindows = input.isWindows ?? false;
  const dir = input.cwd.trim().replace(/[\\/]+$/, "");
  if (!dir) return null;
  const preservedDraftText = input.draftText ?? "";
  const existing = input.existingProjectPaths ?? [];

  if (isScratchCwd(dir, isWindows)) {
    const home = input.homeDir.trim().replace(/[\\/]+$/, "");
    if (!home) return null;
    const ccodeDir = joinFsPath(home, "ccode", isWindows);
    const parentDir = joinFsPath(ccodeDir, "projects", isWindows);
    const seedTitle =
      input.sessionTitle?.trim() ||
      preservedDraftText.split(/\r?\n/)[0]?.trim() ||
      "随手聊课题";
    const baseName = sanitizeFolderName(seedTitle);
    let candidateName = baseName;
    let candidatePath = joinFsPath(parentDir, candidateName, isWindows);
    let suffix = 2;
    while (existing.some((p) => samePath(p, candidatePath, isWindows))) {
      candidateName = `${baseName}-${suffix}`;
      candidatePath = joinFsPath(parentDir, candidateName, isWindows);
      suffix += 1;
    }
    return {
      kind: "create_dedicated_dir",
      projectName: candidateName,
      parentDir,
      targetDir: candidatePath,
      confirmTitle: `将当前随手聊转为项目「${candidateName}」？\n\n将创建独立项目目录：${candidatePath}\n共用随手聊目录保持干净，当前未发草稿会自动带入新项目主对话。`,
      confirmButtonText: "确认转为项目",
      preservedDraftText,
      refusesSharedScratchRoot: true,
    };
  }

  const folderName = dir.split(/[\\/]/).pop() || dir;
  return {
    kind: "register_existing_dir",
    projectName: folderName,
    parentDir: null,
    targetDir: dir,
    confirmTitle: `把「${folderName}」登记为 Mesa 项目？\n\n只登记，不改动任何文件。`,
    confirmButtonText: "登记",
    preservedDraftText,
    refusesSharedScratchRoot: false,
  };
}

export const SANDBOX_SAMPLE_FOLDER_NAME = "mesa-sample-review";
export const SANDBOX_SAMPLE_DISPLAY_NAME = "示例课题（沙盒可清除）";

export interface SandboxSamplePlan {
  sandboxRootDir: string;
  sampleDir: string;
  folderName: string;
  displayName: string;
}

/** 规划位于 `~/ccode/sandbox-samples/mesa-sample-review` 的独立沙盒示例目录 */
export function planSandboxSampleProject(homeDir: string, isWindows = false): SandboxSamplePlan | null {
  const home = homeDir.trim().replace(/[\\/]+$/, "");
  if (!home) return null;
  const ccodeDir = joinFsPath(home, "ccode", isWindows);
  const sandboxRootDir = joinFsPath(ccodeDir, "sandbox-samples", isWindows);
  const sampleDir = joinFsPath(sandboxRootDir, SANDBOX_SAMPLE_FOLDER_NAME, isWindows);
  return {
    sandboxRootDir,
    sampleDir,
    folderName: SANDBOX_SAMPLE_FOLDER_NAME,
    displayName: SANDBOX_SAMPLE_DISPLAY_NAME,
  };
}

/** 判断路径是否位于独立示例沙盒目录 `~/ccode/sandbox-samples/<子目录>` 内 */
export function isSandboxSamplePath(
  targetPath: string | null | undefined,
  homeDir: string,
  isWindows = false,
): boolean {
  if (!targetPath || !homeDir) return false;
  const plan = planSandboxSampleProject(homeDir, isWindows);
  if (!plan) return false;
  if (samePath(targetPath, plan.sandboxRootDir, isWindows)) return false;
  return pathWithin(targetPath, plan.sandboxRootDir, isWindows);
}

/** 校验示例项目清理目标：只允许清除独立沙盒内的示例目录，严禁触碰任何用户真实目录 */
export function canCleanSandboxSamplePath(input: {
  targetPath: string;
  homeDir: string;
  protectedUserPaths?: readonly string[];
  isWindows?: boolean;
}): { allowed: boolean; reason?: string } {
  const isWindows = input.isWindows ?? false;
  if (!isSandboxSamplePath(input.targetPath, input.homeDir, isWindows)) {
    return { allowed: false, reason: "目标不在独立示例沙盒目录内，拒绝清理" };
  }
  const targetKey = pathKey(input.targetPath, isWindows);
  for (const userPath of input.protectedUserPaths ?? []) {
    if (!userPath) continue;
    if (!isSandboxSamplePath(userPath, input.homeDir, isWindows) && pathKey(userPath, isWindows) === targetKey) {
      return { allowed: false, reason: "目标与用户真实目录重合，拒绝清理" };
    }
  }
  return { allowed: true };
}

/**
 * 顶部工作空间条展示门控（T03 + R33 / V33B）：
 * 普通空白对话（`turnCount === 0`）、普通日常项目（`general`）与科研项目（`research`）
 * 常态一律不显示常驻顶部「工作指引」横幅，仅在存在限流恢复票据、长作业争用、回执或长会话续聊建议时按需提示。
 */
export function shouldRenderWorkspaceFlowBanner(input: {
  workKind: "research" | "coding" | "general";
  turnCount: number;
  ticketCount: number;
  hasRecoveryRun: boolean;
  hasHostJobContention: boolean;
  hasLastReceipt: boolean;
  recommendNewSession: boolean;
}): boolean {
  const hasActionableEvent =
    input.ticketCount > 0 ||
    input.hasRecoveryRun ||
    input.hasHostJobContention ||
    input.hasLastReceipt ||
    (input.turnCount > 0 && input.recommendNewSession);
  if (hasActionableEvent) return true;
  if (input.turnCount <= 0) return false;
  if (input.workKind === "research" || input.workKind === "general") return false;
  return true;
}
