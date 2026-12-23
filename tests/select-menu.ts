// 测试里操作统一下拉框（src/components/Select.tsx）：触发钮是按钮，选项在点开后的 portal 菜单里。

type Act = (run: () => Promise<void>) => Promise<unknown>;

/** 触发钮；当前值读它的 value */
export const SELECT = 'button[aria-haspopup="listbox"]';

function optionButtons(trigger: Element): HTMLButtonElement[] {
  // 刚关掉的菜单可能还在播退场，不算
  const list = trigger.ownerDocument.querySelector('[role="listbox"]:not(.ccode-exiting)');
  return Array.from(list?.querySelectorAll<HTMLButtonElement>('[role="option"]') ?? []);
}

/** 点开看有哪些选项，再点一下收起 */
export async function readOptions(act: Act, trigger: Element): Promise<{ value: string; label: string }[]> {
  await act(async () => (trigger as HTMLButtonElement).click());
  const items = optionButtons(trigger).map((item) => ({ value: item.value, label: item.textContent ?? "" }));
  await act(async () => (trigger as HTMLButtonElement).click());
  return items;
}

/** 点开并选中 value 对应的那一项 */
export async function pickOption(act: Act, trigger: Element, value: string): Promise<void> {
  await act(async () => (trigger as HTMLButtonElement).click());
  const items = optionButtons(trigger);
  const hit = items.find((item) => item.value === value);
  if (!hit) throw new Error(`下拉里没有「${value}」，只有：${items.map((item) => item.value).join("、")}`);
  await act(async () => hit.click());
}
