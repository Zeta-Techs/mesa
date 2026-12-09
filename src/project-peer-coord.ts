/**
 * 同项目并行多标签协调（普通对话动态同伴感知、留话状态与文件领地/改动撞车预警）纯逻辑与 DTO 定义。
 *
 * 设计约束：
 * - 单标签独自对话时保持 0 提示词膨胀、0 界面像素占用；
 * - 先开的对话启动时 `peers === 0`，当同项目后开第二个对话时，不擅自后台唤醒空闲 AI，
 *   而是在用户向该对话发下一句话时附带一次性 `[Mesa 同项目并行同伴提醒：...]`（聊天气泡自动剥离隐藏）；
 * - 跨平台路径分支显式接收 `isWindows` 参数（AGENTS.md 红线 4）。
 */
import { PEEK_TOOL_WINDOWS_NOTE } from "./peek.ts";

export interface PeerWorkerSummaryDto {
  runId: string;
  label: string;
  agentId: string;
  agentName: string;
  place: string;
  branch: string | null;
  /** 是否与当前对话共用同一个工作目录（如两个对话都在主项目根） */
  sharedDir: boolean;
  claimedPaths: string[];
  modifiedCount: number;
}

export interface PeerFileOverlapDto {
  path: string;
  peerRunId: string;
  peerLabel: string;
  peerAgentName: string;
  /** modified = 双方实际改动或我方改动撞上对方；claimed = 命中 peek claim 登记的领地 */
  source: "modified" | "claimed";
}

export interface PeerHeldMailDto {
  id: string;
  at: string;
  fromRun: string;
  fromLabel: string;
  fromAgent: string;
  toRun: string;
  toLabel: string;
  text: string;
}

export interface PeerCoordSnapshotDto {
  meRunId: string | null;
  meLabel: string | null;
  peers: PeerWorkerSummaryDto[];
  overlappingFiles: PeerFileOverlapDto[];
  heldMails: PeerHeldMailDto[];
}

export const PEER_ARRIVAL_BLOCK_RE =
  /^\[Mesa 同项目并行同伴提醒：[\s\S]*?\[同项目并行同伴提醒结束\]\s*/;

/** 挑出尚未向当前对话通报过的新并行同伴（忽略已通报过的 runId） */
export function selectUnannouncedPeers(
  peers: readonly PeerWorkerSummaryDto[],
  announcedRunIds: ReadonlySet<string>,
): PeerWorkerSummaryDto[] {
  return peers.filter((p) => p.runId && !announcedRunIds.has(p.runId));
}

/**
 * 为先开的（或从历史恢复的）对话生成一次性同伴进场提醒。
 * 仅在 `newPeers.length > 0` 时返回前缀块，并在用户发下一句消息时前置一次。
 */
export function buildLatePeerArrivalNotice(
  newPeers: readonly Pick<
    PeerWorkerSummaryDto,
    "runId" | "label" | "agentName" | "place" | "branch" | "sharedDir"
  >[],
  isWindows: boolean,
): string {
  if (newPeers.length === 0) return "";
  const tool = isWindows ? "& $env:MESA_PEEK_TOOL" : '"$MESA_PEEK_TOOL"';
  const items = newPeers.map((p) => {
    const shortId = p.runId.slice(0, 8);
    const loc = p.sharedDir
      ? "与你共用当前目录"
      : p.branch
        ? `独立分支 ${p.branch}`
        : p.place;
    return `「${p.label}」（${p.agentName} · ${loc} · 编号 ${shortId}）`;
  });
  const lines = [
    `[Mesa 同项目并行同伴提醒：当前项目另有 ${newPeers.length} 个对话正在并行运行：${items.join("、")}。`,
    `- 只读查看同伴进度与改动：\`${tool} peek agents\` / \`${tool} peek changes --worker 标题或编号\` / \`${tool} peek said --worker 标题或编号\``,
    `- 登记你负责修改的文件防撞车：\`${tool} peek claim <相对路径...>\`（完工可用 \`--clear\` 释放）`,
    `- 给同伴发协调留话（对方空闲即自动送达）：\`${tool} tell --to "标题或编号" "要对齐的边界或转交事项"\``,
    ...(isWindows ? [PEEK_TOOL_WINDOWS_NOTE] : []),
    "[同项目并行同伴提醒结束]",
  ];
  return `${lines.join("\n")}\n\n`;
}

/** 将文件重叠列表按同伴聚合成适合顶条一句话展示的紧凑摘要 */
export function summarizeOverlapsByPeer(
  overlaps: readonly PeerFileOverlapDto[],
): Array<{
  peerRunId: string;
  peerLabel: string;
  peerAgentName: string;
  files: string[];
}> {
  const byPeer = new Map<
    string,
    {
      peerRunId: string;
      peerLabel: string;
      peerAgentName: string;
      files: string[];
    }
  >();
  for (const item of overlaps) {
    let g = byPeer.get(item.peerRunId);
    if (!g) {
      g = {
        peerRunId: item.peerRunId,
        peerLabel: item.peerLabel,
        peerAgentName: item.peerAgentName,
        files: [],
      };
      byPeer.set(item.peerRunId, g);
    }
    if (!g.files.includes(item.path)) {
      g.files.push(item.path);
    }
  }
  return Array.from(byPeer.values());
}
