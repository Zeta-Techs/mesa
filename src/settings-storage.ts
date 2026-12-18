import { abbrevHome, parentDir } from "./path-utils.ts";
import type { StorageClearResultDto, StorageEntryDto } from "./types.ts";

/**
 * 设置 →「数据与存储」→「本机占用」卡的纯逻辑（2026-10-17）。
 *
 * 七行路径前缀一模一样，等宽长串占满整行却没有信息量：按归属分两组（Mesa 数据 / 工作副本），
 * 组头写一次根目录（家目录折成 ~），行里只写相对名；卡头给总计。
 */

export interface StorageRow extends StorageEntryDto {
  /** 组根下的相对名（目录带尾斜杠，便于一眼区分文件与目录） */
  rel: string;
}

export interface StorageGroup {
  /** 归属 + 组根目录：换过家目录位置后同一归属可有多个根，各自成组 */
  key: string;
  title: string;
  /** 组根目录（家目录已折成 ~） */
  rootLabel: string;
  /** 组根绝对路径（「定位」用） */
  rootPath: string;
  rows: StorageRow[];
}

export interface StorageSummary {
  total: number;
  /** 有条目统计提前收手：总计是下限 */
  totalApprox: boolean;
  groups: StorageGroup[];
}

/** 家目录：默认位置下工作副本条目在 ~/ccode/<名>，往上两级即是；仅在调用方没给真家目录时回退用 */
function homeFrom(entries: StorageEntryDto[]): string {
  const home = entries.find((e) => e.root === "home");
  if (!home) return "";
  return parentDir(parentDir(home.path) ?? "") ?? "";
}

function relName(path: string, root: string): string {
  const tail = path.slice(root.length).replace(/^[\\/]+/, "").replace(/\\/g, "/");
  return tail || path;
}

const GROUP_TITLES: [StorageEntryDto["root"], string][] = [
  ["config", "Mesa 数据"],
  ["home", "工作副本"],
  ["home-old", "工作副本（旧位置，换位置前留下的）"],
];

/**
 * `homeDir`：真实用户家目录。工作副本家目录可被用户换到别的盘，此时不能再从条目路径反推家目录
 * （会把 D:\mesa 当成家目录、把组头错折成 ~/ccode），调用方应传入。
 */
export function summarizeStorage(
  entries: StorageEntryDto[],
  isWindows = false,
  homeDir = "",
): StorageSummary {
  const home = homeDir || homeFrom(entries);
  const groups: StorageGroup[] = [];
  for (const [root, title] of GROUP_TITLES) {
    const inRoot = entries.filter((e) => (e.root ?? "config") === root);
    const roots: string[] = [];
    for (const e of inRoot) {
      const r = parentDir(e.path) ?? e.path;
      if (!roots.includes(r)) roots.push(r);
    }
    for (const rootPath of roots) {
      const list = inRoot.filter((e) => (parentDir(e.path) ?? e.path) === rootPath);
      groups.push({
        key: `${root}|${rootPath}`,
        title,
        rootPath,
        rootLabel: home ? abbrevHome(rootPath, home, isWindows) : rootPath,
        rows: list.map((e) => {
          const rel = relName(e.path, rootPath);
          // 文件条目只有 app.db / profiles.json 两个，有扩展名；其余是目录
          return { ...e, rel: /\.[a-z]+$/i.test(rel) ? rel : `${rel}/` };
        }),
      });
    }
  }
  return {
    total: entries.reduce((sum, e) => sum + (e.exists ? e.bytes : 0), 0),
    totalApprox: entries.some((e) => e.approx),
    groups,
  };
}

export interface StorageSegment {
  key: string;
  /** 图例短名：去掉括号里的文件名，旧位置的条目带后缀 */
  label: string;
  bytes: number;
  /** 占总量百分比（0–100），用于条宽 */
  pct: number;
  /** 色阶序号；「其他」恒为 -1（灰） */
  tone: number;
}

/**
 * 「本机占用」条形图的分段：按大小从大到小取前 `max` 项，余下并成「其他」。
 * 不存在或 0 字节的条目不画。总量为 0 返回空，由调用方不渲染条。
 */
export function storageSegments(entries: StorageEntryDto[], max = 5): StorageSegment[] {
  const live = entries
    .filter((e) => e.exists && e.bytes > 0)
    .map((e) => ({
      key: e.path,
      label:
        e.label.replace(/[（(].*?[）)]/g, "").trim() +
        (e.root === "home-old" ? "（旧位置）" : ""),
      bytes: e.bytes,
    }))
    .sort((a, b) => b.bytes - a.bytes);
  const total = live.reduce((sum, e) => sum + e.bytes, 0);
  if (total === 0) return [];
  const head = live.slice(0, max);
  const rest = live.slice(max);
  const out: StorageSegment[] = head.map((e, i) => ({
    ...e,
    pct: (e.bytes / total) * 100,
    tone: i,
  }));
  if (rest.length > 0) {
    const bytes = rest.reduce((sum, e) => sum + e.bytes, 0);
    out.push({ key: "~other", label: "其他", bytes, pct: (bytes / total) * 100, tone: -1 });
  }
  return out;
}

/**
 * 默认一键安全缓存清理仅选可再生临时缓存 `tmp`（R30 / V30A）：
 * 侧边对话记录（`aside-threads`）、文件回退检查点（`checkpoints`）与固定会话快照（`snapshots`）均属于研究与对话历史，
 * 绝不纳入默认一键批清范围。
 */
export const SAFE_BULK_CACHE_IDS = new Set(["tmp"]);

export const RESEARCH_HISTORY_STORAGE_IDS = new Set([
  "aside-threads",
  "checkpoints",
  "snapshots",
]);

export interface StorageHistoryDetailRow {
  entry: StorageEntryDto;
  projectsSummary: string;
  dateSummary: string;
  purpose: string;
  recoveryPath: string;
}

/** 汇总可一键安全释放的可再生缓存条目与总字节（扫描不完整的 `approx` 项不自动批清） */
export function reclaimableCacheEntries(entries: readonly StorageEntryDto[]): {
  entries: StorageEntryDto[];
  totalBytes: number;
  blockedByApprox: boolean;
} {
  const candidates = entries.filter(
    (e) => e.clearable && e.exists && e.bytes > 0 && SAFE_BULK_CACHE_IDS.has(e.id),
  );
  const picked = candidates.filter((e) => !e.approx && !e.scanError);
  const totalBytes = picked.reduce((sum, e) => sum + e.bytes, 0);
  return {
    entries: picked,
    totalBytes,
    blockedByApprox: candidates.length > picked.length,
  };
}

function defaultHistoryPurpose(id: string): string {
  switch (id) {
    case "aside-threads":
      return "各会话右侧侧边追问与未带回讨论记录；清理后无法回看尚未带回主对话或审阅的侧聊";
    case "checkpoints":
      return "每轮提问前自动保存的文件回退点与恢复前备份；清理后历史气泡无法再点「回退到此步」";
    case "snapshots":
      return "固定（pin）会话备份；当原 CLI 会话被外部清理后，这是继续阅读该会话的唯一副本";
    default:
      return "本地历史与备份记录";
  }
}

/** 独立提取侧聊、回退点与会话备份分项清单（展示关联项目/主题、最新日期、用途与回收站恢复路径） */
export function buildStorageHistoryRows(
  entries: readonly StorageEntryDto[],
): StorageHistoryDetailRow[] {
  return entries
    .filter((e) => RESEARCH_HISTORY_STORAGE_IDS.has(e.id))
    .map((e) => {
      const countPart =
        typeof e.itemCount === "number" && e.itemCount > 0 ? `${e.itemCount} 条` : e.exists && e.bytes > 0 ? "含本地记录" : "暂无记录";
      const projList = (e.projects ?? []).filter(Boolean);
      const projectsSummary =
        projList.length > 0 ? `${countPart} · 关联：${projList.join("、")}` : countPart;
      const dateSummary = e.latestModified?.trim() || (e.exists && e.bytes > 0 ? "时间未记录" : "—");
      const purpose = e.purpose?.trim() || defaultHistoryPurpose(e.id);
      const recoveryPath =
        e.recoveryHint?.trim() ||
        `移入系统回收站后可拖回原路径恢复：${e.path}`;
      return {
        entry: e,
        projectsSummary,
        dateSummary,
        purpose,
        recoveryPath,
      };
    });
}

/** 根据后端清理回执生成如实反馈文案：扫描不完整、占用或移动失败时绝不声称已释放空间 */
export function summarizeStorageClearOutcome(
  label: string,
  res: StorageClearResultDto,
  formatSize: (bytes: number) => string,
): { ok: boolean; notice: string | null; error: string | null } {
  if (res.status === "blocked" || res.scanIncomplete || (res.movedCount === 0 && res.failedCount > 0)) {
    return {
      ok: false,
      notice: null,
      error: res.message || `未能清理「${label}」（未释放任何空间）`,
    };
  }
  if (res.status === "partial") {
    const freedNote = res.freedBytes > 0 ? `实际释放 ${formatSize(res.freedBytes)}` : "未释放空间";
    return {
      ok: true,
      notice: `「${label}」部分清理完成（${freedNote}）：${res.message}`,
      error: res.failedCount > 0 ? `${res.failedCount} 项因占用或移动失败保留原处` : null,
    };
  }
  const freedText = res.freedBytes > 0 ? `（已释放 ${formatSize(res.freedBytes)}）` : "";
  return {
    ok: true,
    notice: `已把「${label}」移到系统回收站${freedText}，需要时可从回收站拖回原路径`,
    error: null,
  };
}

/** 清理确认文案：说清移走的是什么、关联项目与日期、丢了什么、怎么从回收站还原 */
export function storageClearConfirmText(
  id: string,
  label: string,
  size: string,
  meta?: Pick<StorageEntryDto, "path" | "projects" | "latestModified" | "itemCount">,
): string {
  const restoreTarget = meta?.path ? `（原路径：${meta.path}）` : "";
  const metaLines: string[] = [];
  if (typeof meta?.itemCount === "number" && meta.itemCount > 0) {
    metaLines.push(`记录数量：${meta.itemCount} 条`);
  }
  if (meta?.projects && meta.projects.length > 0) {
    metaLines.push(`关联项目 / 来源：${meta.projects.join("、")}`);
  }
  if (meta?.latestModified) {
    metaLines.push(`最近更新：${meta.latestModified}`);
  }
  const metaBlock = metaLines.length > 0 ? `\n${metaLines.join("\n")}\n` : "";
  const tail = `\n\n将移进系统回收站，后悔了可从回收站拖回原处${restoreTarget}。`;
  switch (id) {
    case "snapshots":
      return (
        `清理「${label}」（${size}）？\n${metaBlock}\n` +
        "这是你 pin 会话时复制的备份。原 CLI 里还在的会话照常能看；原文件已被 CLI 删掉、只靠快照撑着的那些会从对话列表里消失。" +
        "快照只在 pin 那一刻复制，清掉后这些会话就没有备份了，还想留的取消 pin 再 pin 一次。" +
        tail
      );
    case "tmp":
      return (
        `清理「${label}」（${size}）？\n${metaBlock}\n` +
        "这里存放剪贴板粘贴图、随手抓屏图片与预览临时缓存；当前未发送草稿仍在引用的附件会自动保留，其余项目文件与对话记录不受影响。" +
        tail
      );
    case "checkpoints":
      return (
        `清理「${label}」（${size}）？\n${metaBlock}\n` +
        "这是每轮提问前自动拍下的文件回退点。清理后只是无法再用历史气泡上的「回退到此步」，当前项目文件和聊天记录完全不受影响。" +
        tail
      );
    case "aside-threads":
      return (
        `清理「${label}」（${size}）？\n${metaBlock}\n` +
        "这是各会话右侧「侧边对话」的本地保存记录，清理后尚未带回主对话或审阅的侧聊讨论将无法再查看，主对话历史与项目文件不受影响。" +
        tail
      );
    default:
      return `清理「${label}」（${size}）？${metaBlock}${tail}`;
  }
}

/**
 * WebView localStorage 安全薄包装：无 DOM（Node 单测）、隐私沙盒禁用存储（SecurityError）
 * 或配额写满（QuotaExceededError）时静默兜底，绝不向外抛异常阻断首帧或业务主链。
 */
export function safeLocalGet(key: string): string | null {
  try {
    return typeof localStorage !== "undefined" ? localStorage.getItem(key) : null;
  } catch {
    return null;
  }
}

export function safeLocalSet(key: string, val: string): void {
  try {
    if (typeof localStorage !== "undefined") localStorage.setItem(key, val);
  } catch {
    /* 配额满或存储不可用时放弃持久化，不阻断主流程 */
  }
}

export function safeLocalRemove(key: string): void {
  try {
    if (typeof localStorage !== "undefined") localStorage.removeItem(key);
  } catch {
    /* 存储不可用时静默忽略 */
  }
}
