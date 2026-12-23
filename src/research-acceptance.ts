/** 不属于正式版的一条退回：candidate = 已确认是新一轮候选；unknown = 对不上是哪一版 */
export interface UpstreamPendingReturn {
  attribution: string; conclusionScope: string; openBlockers: string[]; createdAt: string;
}
export interface UpstreamAcceptance {
  stepName: string; verdict: string; conclusionScope: string; openBlockers: string[];
  /** 作者限定的用途；缺省 = 没有限定 */
  intendedUse?: string;
  createdAt: string; resultVersion: string | null; valid: boolean; changedFiles: string[];
  /** verdict = 有作者裁决；saved_only = 只保存进项目还没裁决；none = 只有一条对不上版本的退回。缺省按 verdict */
  source?: string;
  pendingReturn?: UpstreamPendingReturn | null;
}
/** 正式版的状态，一句话。与 research_quality/upstream.rs `upstream_state_label` 镜像（共读 upstream-acceptance-labels.json）。 */
export function upstreamAcceptanceState(row: UpstreamAcceptance): string {
  if (row.source === "none") return "有一条退回记录，归属待核对";
  if (row.source === "saved_only") {
    return `已保存为正式版，作者还没有裁决${row.valid ? "" : "；依据缺失或已变化，必须复核"}`;
  }
  if (row.verdict !== "accept" && row.verdict !== "accept_with_conditions") return "正式版已退回，不可沿用";
  if (!row.valid) return "依据缺失或已变化，必须复核";
  return row.verdict === "accept" ? "证据文件版本一致，认可范围" : "有条件接受，仅可准备";
}
/** 作者限定的用途，一句话；没有限定返回 null。与 `intended_use_label` 镜像。 */
export function intendedUseLabel(value: string | null | undefined): string | null {
  if (value === "primary") return "可作主要依据";
  if (value === "background") return "只作背景，不能作主要依据";
  return null;
}
/** 不属于正式版的那条退回。与 `upstream_pending_label` 镜像。 */
export function upstreamPendingReturnNote(row: UpstreamAcceptance): string | null {
  const p = row.pendingReturn;
  if (!p || row.source === "none") return null;
  const detail = `${p.conclusionScope.trim()}${p.openBlockers.length ? `；未关闭：${p.openBlockers.join("；")}` : ""}`;
  return p.attribution === "candidate"
    ? `新一轮候选已退回（${detail}），正式版仍为 ${row.resultVersion ?? "上次保存的版本"}`
    : `有一条退回记录，归属待核对（${detail}）`;
}
/** 能不能当作依据引用：正式版没被退回、依据没变，也没有归属不明的退回 */
export function upstreamAcceptanceUsable(row: UpstreamAcceptance): boolean {
  return row.valid && row.source !== "none"
    && (row.verdict === "accept" || row.verdict === "accept_with_conditions")
    && row.pendingReturn?.attribution !== "unknown";
}
export function upstreamAcceptanceNote(row: UpstreamAcceptance): string {
  const use = intendedUseLabel(row.intendedUse);
  return `${row.stepName}（${row.createdAt}；${row.resultVersion ?? "未记录版本"}）：${row.conclusionScope}${use ? `；用途：${use}` : ""}${row.openBlockers.length ? `；未关闭：${row.openBlockers.join("；")}` : ""}`;
}
const UPSTREAM_HEADING = "## 上游科研验收（非本步自动授权）";
const UPSTREAM_TAIL = "以上只带入既有人的决定与证据版本，不替代本步的问题、权限或正式执行批准。";
/** 旧版任务书在这两段外包了一层内部标记，会露在编辑框里；现在按标题认段落，旧标记顺手去掉 */
export function dropSectionMarkers(text: string): string {
  return text.replace(/^<!-- \/?mesa-(?:upstream-acceptance|adoption-input-boundary) -->(?:\r?\n|$)/gm, "");
}
export function appendUpstreamAcceptance(text: string, rows: UpstreamAcceptance[]): string {
  text = dropSectionMarkers(text);
  const at = text.indexOf(UPSTREAM_HEADING), tail = text.lastIndexOf(UPSTREAM_TAIL);
  if (at >= 0 && tail >= at) text = text.slice(0, at).trimEnd() + text.slice(tail + UPSTREAM_TAIL.length);
  if (!rows.length) return text;
  return `${text.trimEnd()}\n\n${UPSTREAM_HEADING}\n` + rows.map((r) =>
    `- ${upstreamAcceptanceState(r)}：${upstreamAcceptanceNote(r)}${r.changedFiles.length ? `；变化：${r.changedFiles.join("、")}` : ""}${upstreamPendingReturnNote(r) ? `；${upstreamPendingReturnNote(r)}` : ""}`
  ).join("\n") + `\n${UPSTREAM_TAIL}\n`;
}
