import { useEffect, useReducer } from "react";

/** 卡片第一次露面时，对话里最后一句是哪句；换标签、重挂组件都还认得 */
const shownAt = new Map<string, string | null>();

/**
 * 对话末尾的引导卡：人没理它、接着发了新消息，就收成一行，不一直占着末尾。
 * lastUserKey：最后一条你说的话的标识；空对话给 null，消息还没读出来给 undefined（先不判断）。
 */
export function useFoldAfterReply(
  cardKey: string | null,
  lastUserKey: string | null | undefined,
): { folded: boolean; unfold: () => void } {
  const [, rerender] = useReducer((n: number) => n + 1, 0);
  useEffect(() => {
    if (cardKey && lastUserKey !== undefined && !shownAt.has(cardKey)) shownAt.set(cardKey, lastUserKey);
  }, [cardKey, lastUserKey]);
  return {
    folded: Boolean(
      cardKey && lastUserKey !== undefined && shownAt.has(cardKey) && shownAt.get(cardKey) !== lastUserKey,
    ),
    unfold: () => {
      if (cardKey && lastUserKey !== undefined) shownAt.set(cardKey, lastUserKey);
      rerender();
    },
  };
}
