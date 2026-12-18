/**
 * 窗口级拖放独占仲裁纯逻辑（T04b，对应 docs/design-research-main-chat.md 附录「第一批必须补齐的执行调整」第 1 条，验收 A07）：
 * - Mesa 内共有 5 处整窗 `onDragDropEvent` 监听（ChatSurface、TerminalView、ProjectFilesView、HumanTasksList、待获取全文清单），
 *   各自按矩形命中，互不知晓对方；上层弹窗（如待获取全文大窗）浮在聊天区上方时，拖入 PDF 会同时命中大窗与聊天输入框。
 * - 最上层弹窗打开期间通过 `claimExclusiveDragDrop` 声明「拖放归我」及命中判定（保持各处原有矩形命中算法不变）；
 *   各处整窗监听在处理 `over` / `enter` / `drop` 前调用 `canHandleDragDrop` 查询：
 *   若有上层占用且命中点落在占用者区域内，仅占用者本人允许处理，其余监听一律忽略；
 *   若无占用、占用已释放，或命中点落在占用者区域外，则按原有各处命中逻辑放行。
 */

export interface DragDropPoint {
  x: number;
  y: number;
}

interface DragDropClaim {
  ownerId: string;
  hitTest: (position: DragDropPoint) => boolean;
}

const activeClaims: DragDropClaim[] = [];

/**
 * 声明当前上层弹层独占其命中区域内的整窗拖放事件。
 * 返回幂等的释放函数（关闭弹窗或组件卸载时调用）。
 */
export function claimExclusiveDragDrop(
  ownerId: string,
  hitTest: (position: DragDropPoint) => boolean,
): () => void {
  const existingIdx = activeClaims.findIndex((c) => c.ownerId === ownerId);
  if (existingIdx >= 0) {
    activeClaims.splice(existingIdx, 1);
  }
  const entry: DragDropClaim = { ownerId, hitTest };
  activeClaims.push(entry);

  let released = false;
  return () => {
    if (released) return;
    released = true;
    const idx = activeClaims.indexOf(entry);
    if (idx >= 0) {
      activeClaims.splice(idx, 1);
    }
  };
}

/**
 * 查询某处整窗拖放监听是否允许处理当前坐标的 `over` / `enter` / `drop` 事件：
 * - 从栈顶（最上层弹窗）往下检查，若命中某个占用者的区域，则仅 `requesterId === claim.ownerId` 返回 `true`，其余一律返回 `false`；
 * - 无任何占用或命中点不在任何占用者区域内时返回 `true`。
 */
export function canHandleDragDrop(position: DragDropPoint, requesterId?: string): boolean {
  for (let i = activeClaims.length - 1; i >= 0; i -= 1) {
    const claim = activeClaims[i]!;
    if (claim.hitTest(position)) {
      return requesterId !== undefined && claim.ownerId === requesterId;
    }
  }
  return true;
}
