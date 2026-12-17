/**
 * 编辑撤销、文件版本留存、整轮对话检查点、Git 提交四种机制的实际覆盖边界，
 * 以及保存冲突与重命名/移动影响判定纯逻辑（R08 / V08A / V08B）。
 */

export interface VersionMechanismScopeItem {
  id: "editor_undo" | "file_versions" | "turn_checkpoints" | "git_commits";
  title: string;
  coveredScope: string;
  uncoveredLimit: string;
  restoreAction: string;
}

export const VERSION_MECHANISM_SCOPES: readonly VersionMechanismScopeItem[] = [
  {
    id: "editor_undo",
    title: "编辑器撤销（⌘Z / Ctrl+Z）",
    coveredScope: "当前打开预览编辑器期间的内存按键修改记录",
    uncoveredLimit: "关闭预览窗口、重启应用或外部程序直接改盘后不保留撤销栈",
    restoreAction: "在当前编辑态按 ⌘Z / Ctrl+Z 即时撤回",
  },
  {
    id: "file_versions",
    title: "文件版本留存（.ccode/versions）",
    coveredScope: "手动点击「留存当前版」，以及开启「自动留版」后经步骤评审或保存记录下来的快照",
    uncoveredLimit: "不保证任意外部编辑器或脚本在后台未留存的临时修改都有历史",
    restoreAction: "历史旧版全部只读，点「另存为副本…」取回，不直接覆盖现稿",
  },
  {
    id: "turn_checkpoints",
    title: "整轮对话检查点（回退到此步）",
    coveredScope: "本段对话每轮发话前自动拍摄的工作目录文件快照",
    uncoveredLimit: "需在当前轮停止后执行；预览后若有外部改动会暂停并要求重新预览，不篡改 Git 提交历史",
    restoreAction: "在对话用户气泡点「回退到此步」，按勾选文件备份后恢复",
  },
  {
    id: "git_commits",
    title: "Git 提交历史",
    coveredScope: "当前 Git 仓库已正式 commit 的提交快照",
    uncoveredLimit: "非 Git 目录不可用，且未提交的工作树临时改动不在提交历史内",
    restoreAction: "在文件版本中只读对比/另存，或在右侧「改动」面板查看提交差异",
  },
] as const;

export const WORKSPACE_CANDIDATE_WRITEBACK_NOTE =
  "当前位于隔离工作区分支：候选文件须经原工作区审阅面板核对采纳后才写回主项目正式稿，文件版本与预览保存不会绕过审阅直接改写主项目。";

export interface ConfigRefUpdatePreviewDto {
  location: string;
  oldValue: string;
  newValue: string;
}

export interface SafeMarkdownLinkRewriteDto {
  referrerRelPath: string;
  referrerAbsPath: string;
  line: number;
  oldLink: string;
  newLink: string;
  linePreview: string;
}

export interface ManualRefReviewItemDto {
  referrerRelPath: string;
  referrerAbsPath: string;
  line: number;
  snippet: string;
  reason: string;
}

export interface PathMoveImpactDto {
  opKind: "rename" | "move" | string;
  oldAbsPath: string;
  newAbsPath: string;
  oldRelPath: string;
  newRelPath: string;
  isDir: boolean;
  activeWriterBusy: boolean;
  busyReason: string | null;
  affectedSchedules: string[];
  configUpdates: ConfigRefUpdatePreviewDto[];
  safeLinkRewrites: SafeMarkdownLinkRewriteDto[];
  manualReviewRefs: ManualRefReviewItemDto[];
}

export interface PathMoveExecutionReceiptDto {
  oldPath: string;
  newPath: string;
  oldRelPath: string;
  newRelPath: string;
  updatedConfigCount: number;
  updatedMarkdownFiles: string[];
  skippedDriftedFiles: string[];
  manualReviewRefs: ManualRefReviewItemDto[];
}

export function isBusyWriterSaveError(error: unknown): boolean {
  return String(error ?? "").includes("正在运行的可写任务或长作业");
}

export function moveImpactNeedsConfirmation(impact: PathMoveImpactDto): boolean {
  return (
    impact.activeWriterBusy ||
    impact.affectedSchedules.length > 0 ||
    impact.configUpdates.length > 0 ||
    impact.safeLinkRewrites.length > 0 ||
    impact.manualReviewRefs.length > 0
  );
}

/** 按引用文件去重汇总可安全更新的 Markdown 相对路径列表 */
export function uniqueSafeRewriteFiles(
  rewrites: readonly SafeMarkdownLinkRewriteDto[],
): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const r of rewrites) {
    if (!seen.has(r.referrerRelPath)) {
      seen.add(r.referrerRelPath);
      out.push(r.referrerRelPath);
    }
  }
  return out;
}
