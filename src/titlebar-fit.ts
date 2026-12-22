/** 侧栏收起时顶栏左端四枚图标（侧栏 / 搜索 / 后退 / 前进）连同内边距占的宽度 */
const COLLAPSED_ICONS = 140;

/**
 * 顶栏收纳档位：0 全部显示；1 收起「运行中 / 防睡眠」；2 再收起「待处理」「清单」的字；3 再收起可在别处打开的快捷图标。
 * 标题始终要留得下几个字，右侧按钮不能压到右栏页签上。
 */
export function titlebarFitLevel(w: {
  bar: number;
  rightPane: number;
  windowControls: number;
  rail: number;
  railExpanded: boolean;
}): 0 | 1 | 2 | 3 {
  if (w.bar <= 0) return 0;
  const room = w.bar - w.rightPane - w.windowControls - (w.railExpanded ? w.rail : COLLAPSED_ICONS);
  if (room >= 520) return 0;
  if (room >= 380) return 1;
  if (room >= 250) return 2;
  return 3;
}
