/**
 * 卸载收尾要不要真做：React Refresh（开发热更新）换了组件类型时会无视依赖数组，把 `[]` 的 effect 也拆了重跑；
 * StrictMode 首挂载也会假卸载一次。两种情况都是拆完同一帧里马上又挂上——推到下一拍再看 mounted，
 * 重新挂上了就什么都不收（不然每存一次 TerminalView.tsx 就杀光所有正在跑的 Agent 进程，2026-11-28 核实）。
 */
export function deferUnlessRemounted(
  mounted: { current: boolean },
  release: () => void,
  schedule: (fn: () => void) => void = (fn) => setTimeout(fn, 0),
): void {
  schedule(() => {
    if (!mounted.current) release();
  });
}
