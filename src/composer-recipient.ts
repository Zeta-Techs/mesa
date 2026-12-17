/**
 * 主对话输入框收件人路由与按收件人隔离草稿纯逻辑（T10，对应 docs/design-research-main-chat.md §05「输入框路由」，验收 A22）：
 * - 默认收件人为「主对话」（`kind: "main"`）；点击就地任务块的「补充要求」后切为指定步骤任务（`kind: "task"`）；
 * - 草稿键按收件人严格隔离：主对话沿用原有 `session:<id>` / `tab:<id>`，任务收件人派生独立 `task-recipient:<project>::<workspace>` 键，来回切换互不串稿；
 * - 发送前强制校验任务结束、项目切换与主对话权限变更三项条件：任一触发即拦截发送、保留草稿并将收件人标记置为「需重新确认」，仅在用户显式确认当前状态后放行；
 * - 单次发送成功后默认自动切回「主对话」，仅在用户勾选「持续和这个任务聊」（`sticky: true`）时保持任务收件人；严禁静默转发给当前焦点模型。
 */
import { pathKey, samePath } from "./path-utils.ts";

export interface TaskRecipientTarget {
  /** 任务所属项目根路径 */
  projectRoot: string;
  /** 步骤显示名（用于渲染「发给 · <步骤名>」） */
  stepName: string;
  /** 步骤绑定工作区名（`WorkspaceDto.name`） */
  workspaceName: string;
  /** 隔离工作区绝对路径 */
  worktreePath: string;
  /** 选定收件人那一刻主对话的权限档签名 */
  capturedPermission: string;
  /** 选定收件人那一刻该任务是否处于活跃运行中 */
  capturedTaskActive: boolean;
  /** 选定收件人那一刻最新已关闭 Run 的 id（用于识别选定后新发生的运行结束） */
  capturedClosedRunId?: string | null;
}

export type RecipientReconfirmReason =
  | "task_ended"
  | "project_switched"
  | "permission_changed";

export interface ComposerRecipientState {
  kind: "main" | "task";
  target: TaskRecipientTarget | null;
  /** 是否勾选「持续和这个任务聊」 */
  sticky: boolean;
  /** 用户已显式确认放行的当前环境变化签名 */
  confirmedEnvSig: string | null;
}

export const INITIAL_COMPOSER_RECIPIENT_STATE: ComposerRecipientState = {
  kind: "main",
  target: null,
  sticky: false,
  confirmedEnvSig: null,
};

export interface RecipientRuntimeEnv {
  /** 当前聊天框所在目录或所属项目根 */
  currentProjectRoot: string | null;
  /** 当前聊天框的有效权限档签名 */
  currentPermission: string;
  /** 目标任务是否已结束（运行已结束、或工作区已合并/已归档） */
  taskEnded: boolean;
}

export interface RecipientValidity {
  valid: boolean;
  needsReconfirm: boolean;
  reasons: RecipientReconfirmReason[];
  reasonLabels: string[];
  envSignature: string;
}

/** 格式化主对话当前权限签名为稳定可比对字符串 */
export function formatComposerPermissionSig(input: {
  permTier?: string | null;
  readOnly?: boolean;
}): string {
  if (input.readOnly) return "readonly";
  const tier = input.permTier?.trim();
  return tier || "default";
}

/** 根据实时任务快照判定该收件人目标是否触发「任务已结束」重确认条件 */
export function deriveRecipientTaskEnded(input: {
  target: Pick<
    TaskRecipientTarget,
    "capturedTaskActive" | "capturedClosedRunId"
  >;
  currentlyActive: boolean;
  workspaceArchivedOrMerged?: boolean;
  latestClosedRunId?: string | null;
}): boolean {
  if (input.workspaceArchivedOrMerged) return true;
  if (input.target.capturedTaskActive && !input.currentlyActive) return true;
  if (
    !input.currentlyActive &&
    input.latestClosedRunId &&
    input.latestClosedRunId !== (input.target.capturedClosedRunId ?? null)
  ) {
    return true;
  }
  return false;
}

/** 切换到某个任务作为收件人（同工作区重复点击保留已勾选的 sticky） */
export function activateTaskRecipient(
  prev: ComposerRecipientState,
  target: TaskRecipientTarget,
  opts?: { sticky?: boolean; isWindows?: boolean },
): ComposerRecipientState {
  const isWindows = opts?.isWindows ?? false;
  const sameTarget =
    prev.kind === "task" &&
    prev.target !== null &&
    samePath(prev.target.worktreePath, target.worktreePath, isWindows);
  return {
    kind: "task",
    target,
    sticky: opts?.sticky ?? (sameTarget ? prev.sticky : false),
    confirmedEnvSig: null,
  };
}

/** 移除任务收件人标记，回到默认「主对话」 */
export function clearTaskRecipient(): ComposerRecipientState {
  return INITIAL_COMPOSER_RECIPIENT_STATE;
}

/** 切换「持续和这个任务聊」开关 */
export function setTaskRecipientSticky(
  state: ComposerRecipientState,
  sticky: boolean,
): ComposerRecipientState {
  if (state.kind !== "task" || !state.target) return state;
  return { ...state, sticky };
}

/** 为当前收件人派生隔离的草稿持久化键：主对话原样返回 baseDraftKey，任务收件人返回专属键 */
export function composerDraftKeyForRecipient(
  baseDraftKey: string | null,
  state: ComposerRecipientState,
  isWindows = false,
): string | null {
  if (state.kind !== "task" || !state.target) {
    return baseDraftKey;
  }
  const projKey = pathKey(state.target.projectRoot, isWindows);
  const wsId =
    state.target.workspaceName.trim() ||
    pathKey(state.target.worktreePath, isWindows) ||
    state.target.stepName.trim();
  return `task-recipient:${projKey}::${wsId}`;
}

export function buildRecipientEnvSignature(
  reasons: readonly RecipientReconfirmReason[],
  env: RecipientRuntimeEnv,
  isWindows = false,
): string {
  if (reasons.length === 0) return "";
  const proj = env.currentProjectRoot ? pathKey(env.currentProjectRoot, isWindows) : "";
  return `${reasons.join(",")}|proj:${proj}|perm:${env.currentPermission}|ended:${env.taskEnded ? 1 : 0}`;
}

const REASON_LABEL_MAP: Record<RecipientReconfirmReason, string> = {
  task_ended: "任务已结束",
  project_switched: "项目已切换",
  permission_changed: "权限已变化",
};

/** 校验当前收件人状态是否因「任务已结束 / 项目已切换 / 权限变化」而需要用户重新确认 */
export function evaluateRecipientValidity(
  state: ComposerRecipientState,
  env: RecipientRuntimeEnv,
  isWindows = false,
): RecipientValidity {
  if (state.kind !== "task" || !state.target) {
    return {
      valid: true,
      needsReconfirm: false,
      reasons: [],
      reasonLabels: [],
      envSignature: "",
    };
  }
  const reasons: RecipientReconfirmReason[] = [];
  if (
    !env.currentProjectRoot ||
    !samePath(env.currentProjectRoot, state.target.projectRoot, isWindows)
  ) {
    reasons.push("project_switched");
  }
  if (env.taskEnded) {
    reasons.push("task_ended");
  }
  if (env.currentPermission !== state.target.capturedPermission) {
    reasons.push("permission_changed");
  }

  const envSignature = buildRecipientEnvSignature(reasons, env, isWindows);
  const alreadyConfirmed =
    reasons.length > 0 &&
    state.confirmedEnvSig !== null &&
    state.confirmedEnvSig === envSignature;
  const needsReconfirm = reasons.length > 0 && !alreadyConfirmed;

  return {
    valid: !needsReconfirm,
    needsReconfirm,
    reasons,
    reasonLabels: reasons.map((r) => REASON_LABEL_MAP[r]),
    envSignature,
  };
}

/** 用户点击「确认继续发送」后，登记当前变化环境的放行签名 */
export function confirmRecipientCurrentEnv(
  state: ComposerRecipientState,
  env: RecipientRuntimeEnv,
  isWindows = false,
): ComposerRecipientState {
  if (state.kind !== "task" || !state.target) return state;
  const validity = evaluateRecipientValidity(
    { ...state, confirmedEnvSig: null },
    env,
    isWindows,
  );
  if (validity.reasons.length === 0) {
    return { ...state, confirmedEnvSig: null };
  }
  return {
    ...state,
    confirmedEnvSig: validity.envSignature,
  };
}

export type ComposerSendDecision =
  | {
      route: "main";
      nextStateAfterSend: ComposerRecipientState;
    }
  | {
      route: "block_reconfirm";
      reasons: RecipientReconfirmReason[];
      message: string;
      nextStateAfterSend: ComposerRecipientState;
    }
  | {
      route: "task";
      target: TaskRecipientTarget;
      nextStateAfterSend: ComposerRecipientState;
    };

/**
 * 判定输入框提交时的唯一投递路径：
 * - `main`：交给主对话原有发送管线；
 * - `block_reconfirm`：拦截并保留文字，提示用户先在上方标记处重新确认或切回主对话（严禁悄悄落回主对话模型）；
 * - `task`：只向目标工作区调用一次 `sendToWorkspace`，成功后按 `sticky` 决定保持或自动切回主对话。
 */
export function resolveComposerSendDecision(
  state: ComposerRecipientState,
  env: RecipientRuntimeEnv,
  isWindows = false,
): ComposerSendDecision {
  if (state.kind !== "task" || !state.target) {
    return { route: "main", nextStateAfterSend: state };
  }
  const validity = evaluateRecipientValidity(state, env, isWindows);
  if (validity.needsReconfirm) {
    const detail = validity.reasonLabels.join("、");
    return {
      route: "block_reconfirm",
      reasons: validity.reasons,
      message: `收件人「${state.target.stepName}」状态已变化（${detail}），请先在输入框上方确认继续发送，或移除标记切回主对话`,
      nextStateAfterSend: state,
    };
  }
  return {
    route: "task",
    target: state.target,
    nextStateAfterSend: state.sticky ? state : clearTaskRecipient(),
  };
}

// ===== 主对话按项目作用域的收件人联动存储（供任务块「补充要求」与 ChatSurface 薄接入，含跨重启持久化） =====

export const COMPOSER_RECIPIENTS_STORAGE_KEY = "mesa.composer.recipients.v1";
const COMPOSER_RECIPIENTS_CAP = 24;

export interface RecipientStorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem?(key: string): void;
}

function defaultRecipientStorage(): RecipientStorageLike | null {
  try {
    return typeof localStorage !== "undefined" ? localStorage : null;
  } catch {
    return null;
  }
}

type StoredRecipientMap = Record<
  string,
  { state: ComposerRecipientState; updatedAt: number }
>;

function readStoredRecipientMap(
  storage: RecipientStorageLike | null = defaultRecipientStorage(),
): StoredRecipientMap {
  if (!storage) return {};
  try {
    const raw = storage.getItem(COMPOSER_RECIPIENTS_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    return parsed as StoredRecipientMap;
  } catch {
    return {};
  }
}

function writeStoredRecipientMap(
  map: StoredRecipientMap,
  storage: RecipientStorageLike | null = defaultRecipientStorage(),
): void {
  if (!storage) return;
  try {
    const entries = Object.entries(map);
    if (entries.length === 0) {
      storage.removeItem?.(COMPOSER_RECIPIENTS_STORAGE_KEY);
      return;
    }
    entries.sort((a, b) => (b[1].updatedAt ?? 0) - (a[1].updatedAt ?? 0));
    const trimmed: StoredRecipientMap = {};
    for (const [k, v] of entries.slice(0, COMPOSER_RECIPIENTS_CAP)) {
      trimmed[k] = v;
    }
    storage.setItem(COMPOSER_RECIPIENTS_STORAGE_KEY, JSON.stringify(trimmed));
  } catch {
    // 隐私模式或配额满时保持内存态可用
  }
}

function sanitizeStoredRecipientState(raw: unknown): ComposerRecipientState | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Partial<ComposerRecipientState>;
  if (obj.kind !== "task" || !obj.target || typeof obj.target !== "object") {
    return INITIAL_COMPOSER_RECIPIENT_STATE;
  }
  const t = obj.target as Partial<TaskRecipientTarget>;
  if (
    typeof t.projectRoot !== "string" ||
    !t.projectRoot.trim() ||
    typeof t.stepName !== "string" ||
    !t.stepName.trim() ||
    typeof t.worktreePath !== "string" ||
    !t.worktreePath.trim()
  ) {
    return null;
  }
  return {
    kind: "task",
    target: {
      projectRoot: t.projectRoot,
      stepName: t.stepName,
      workspaceName: typeof t.workspaceName === "string" ? t.workspaceName : "",
      worktreePath: t.worktreePath,
      capturedPermission:
        typeof t.capturedPermission === "string" && t.capturedPermission
          ? t.capturedPermission
          : "default",
      capturedTaskActive: Boolean(t.capturedTaskActive),
      capturedClosedRunId:
        typeof t.capturedClosedRunId === "string" ? t.capturedClosedRunId : null,
    },
    sticky: Boolean(obj.sticky),
    confirmedEnvSig: typeof obj.confirmedEnvSig === "string" ? obj.confirmedEnvSig : null,
  };
}

export function recipientDisplayLabel(state: ComposerRecipientState): string {
  if (state.kind === "task" && state.target) {
    return `步骤任务 · ${state.target.stepName}`;
  }
  return "主对话";
}

const recipientByScope = new Map<string, ComposerRecipientState>();
const scopeListeners = new Map<string, Set<() => void>>();
const focusRequestsByScope = new Map<string, number>();

export function composerRecipientScopeKey(
  projectRoot: string | null | undefined,
  isWindows = false,
): string {
  const trimmed = projectRoot?.trim();
  if (!trimmed) return "";
  const k = pathKey(trimmed, isWindows);
  return k ? `project-main-recipient:${k}` : "";
}

function notifyRecipientScope(scopeKey: string): void {
  const set = scopeListeners.get(scopeKey);
  if (!set) return;
  for (const fn of set) fn();
}

export function getScopedComposerRecipient(
  scopeKey: string,
  storage?: RecipientStorageLike | null,
): ComposerRecipientState {
  if (!scopeKey) return INITIAL_COMPOSER_RECIPIENT_STATE;
  const customStorage = storage !== undefined;
  if (!customStorage) {
    const cached = recipientByScope.get(scopeKey);
    if (cached) return cached;
  }
  const effectiveStorage = customStorage ? storage : defaultRecipientStorage();
  const hit = readStoredRecipientMap(effectiveStorage)[scopeKey];
  const restored = sanitizeStoredRecipientState(hit?.state);
  if (restored && restored.kind === "task" && restored.target) {
    if (!customStorage) recipientByScope.set(scopeKey, restored);
    return restored;
  }
  return INITIAL_COMPOSER_RECIPIENT_STATE;
}

export function getScopedRecipientFocusSeq(scopeKey: string): number {
  if (!scopeKey) return 0;
  return focusRequestsByScope.get(scopeKey) ?? 0;
}

export function updateScopedComposerRecipient(
  scopeKey: string,
  updater: (prev: ComposerRecipientState) => ComposerRecipientState,
  opts?: { requestFocus?: boolean; storage?: RecipientStorageLike | null },
): void {
  if (!scopeKey) return;
  const hasCustomStorage = Boolean(opts && "storage" in opts);
  const storage = hasCustomStorage ? (opts?.storage ?? null) : defaultRecipientStorage();
  const prev = hasCustomStorage
    ? getScopedComposerRecipient(scopeKey, storage)
    : getScopedComposerRecipient(scopeKey);
  const next = updater(prev);
  const storedMap = readStoredRecipientMap(storage);
  if (next.kind === "main" && !next.target) {
    recipientByScope.delete(scopeKey);
    if (scopeKey in storedMap) {
      delete storedMap[scopeKey];
      writeStoredRecipientMap(storedMap, storage);
    }
  } else {
    recipientByScope.set(scopeKey, next);
    storedMap[scopeKey] = { state: next, updatedAt: Date.now() };
    writeStoredRecipientMap(storedMap, storage);
  }
  if (opts?.requestFocus) {
    focusRequestsByScope.set(scopeKey, (focusRequestsByScope.get(scopeKey) ?? 0) + 1);
  }
  notifyRecipientScope(scopeKey);
}

export function subscribeScopedComposerRecipient(
  scopeKey: string,
  listener: () => void,
): () => void {
  if (!scopeKey) return () => {};
  let set = scopeListeners.get(scopeKey);
  if (!set) {
    set = new Set();
    scopeListeners.set(scopeKey, set);
  }
  set.add(listener);
  return () => {
    const cur = scopeListeners.get(scopeKey);
    if (!cur) return;
    cur.delete(listener);
    if (cur.size === 0) scopeListeners.delete(scopeKey);
  };
}
