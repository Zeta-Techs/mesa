/** 侧栏三种形态（展开 / 图标 / 完全隐藏）的纯状态迁移与启动形态解析。 */

export type StartupNavMode = "expanded" | "collapsed" | "hidden";

export interface NavShellState {
  navCollapsed: boolean;
  chromeHidden: boolean;
  chromeHiddenReturnCollapsed: boolean | null;
}

export function resolveStartupNavMode(
  value: unknown,
  legacyCollapsed: boolean,
): StartupNavMode {
  if (value === "expanded" || value === "collapsed" || value === "hidden") {
    return value;
  }
  return legacyCollapsed ? "collapsed" : "expanded";
}

export function enterChromeHidden(state: NavShellState): NavShellState {
  if (state.chromeHidden) return state;
  return {
    ...state,
    chromeHidden: true,
    chromeHiddenReturnCollapsed: state.navCollapsed,
  };
}

export function exitChromeHidden(state: NavShellState): NavShellState {
  if (!state.chromeHidden) return state;
  return {
    ...state,
    navCollapsed:
      state.chromeHiddenReturnCollapsed ?? state.navCollapsed,
    chromeHidden: false,
    chromeHiddenReturnCollapsed: null,
  };
}

export function toggleChromeHiddenState(state: NavShellState): NavShellState {
  return state.chromeHidden ? exitChromeHidden(state) : enterChromeHidden(state);
}

/** 顶栏侧栏切换钮：展开 ↔ 图标；从完全隐藏恢复时退回进入隐藏前的形态。 */
export function cycleBrandState(state: NavShellState): NavShellState {
  if (state.chromeHidden) return exitChromeHidden(state);
  return { ...state, navCollapsed: !state.navCollapsed };
}
