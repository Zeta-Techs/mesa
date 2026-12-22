import { useEffect, useRef } from "react";
import { titlebarFitLevel } from "../titlebar-fit";

/**
 * 顶栏收纳：量出标题与操作按钮能用的宽度，写到 `.ccode-titlebar[data-fit]`，由 App.css 逐级收起文字。
 * 只按整条、右栏、侧栏段三个宽度算，不看被收起的内容本身，收起后不会来回跳。
 */
export default function TitlebarFit({ railExpanded }: { railExpanded: boolean }) {
  const ref = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    const bar = ref.current?.closest<HTMLElement>(".ccode-titlebar");
    if (!bar || typeof ResizeObserver === "undefined") return;
    const pane = bar.querySelector<HTMLElement>("#ccode-titlebar-right-pane");
    const controls = bar.querySelector<HTMLElement>(".ccode-titlebar-win-controls");
    const rail = railExpanded ? bar.querySelector<HTMLElement>(".ccode-titlebar-side") : null;
    const measure = () => {
      bar.dataset.fit = String(
        titlebarFitLevel({
          bar: bar.clientWidth,
          rightPane: pane?.offsetWidth ?? 0,
          windowControls: controls?.offsetWidth ?? 0,
          rail: rail?.offsetWidth ?? 0,
          railExpanded,
        }),
      );
    };
    measure();
    const ro = new ResizeObserver(measure);
    for (const el of [bar, pane, controls, rail]) if (el) ro.observe(el);
    return () => ro.disconnect();
  }, [railExpanded]);
  return <span ref={ref} hidden />;
}
