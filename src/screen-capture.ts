import { create } from "zustand";
import { invoke } from "@tauri-apps/api/core";

export interface ScreenCaptureDto {
  path: string;
  appName: string | null;
  windowTitle: string | null;
  windowText?: string | null;
  cancelled: boolean;
}

export interface PendingScreenCapture {
  id: string;
  path: string;
  contextLine: string | null;
}

/**
 * 把截屏附带的前台应用名、窗口标题与（可读到的）窗口文字摘录拼成克制的上下文标注（仅作资料，不替用户下达指令）。
 * 没有有效窗口信息时返回 null。
 */
export function formatCaptureContextLine(cap: {
  appName?: string | null;
  windowTitle?: string | null;
  windowText?: string | null;
}): string | null {
  const app = cap.appName?.trim() || "";
  const title = cap.windowTitle?.trim() || "";
  const body = cap.windowText?.trim() || "";
  let head = "";
  if (app && title && title.toLowerCase() !== app.toLowerCase()) {
    head = `【截屏来源：${app} · ${title}】`;
  } else if (title) {
    head = `【截屏来源：${title}】`;
  } else if (app) {
    head = `【截屏来源：${app}】`;
  }
  if (head && body) {
    return `${head}\n【窗口文字摘录】\n${body}`;
  }
  if (body) {
    return `【窗口文字摘录】\n${body}`;
  }
  return head || null;
}

interface ScreenCaptureState {
  capturing: boolean;
  /** 最近一次经托盘 / 命令面板送来的待消费抓屏（哪个输入框当前可见谁认领） */
  pending: PendingScreenCapture | null;
  deliver: (dto: ScreenCaptureDto) => void;
  consume: () => PendingScreenCapture | null;
  triggerCapture: (opts?: { mode?: "interactive" | "screen"; hideSelf?: boolean }) => Promise<ScreenCaptureDto | null>;
}

export const useScreenCaptureStore = create<ScreenCaptureState>((set, get) => ({
  capturing: false,
  pending: null,
  deliver(dto) {
    if (dto.cancelled || !dto.path) return;
    set({
      pending: {
        id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        path: dto.path,
        contextLine: formatCaptureContextLine(dto),
      },
    });
  },
  consume() {
    const cur = get().pending;
    if (!cur) return null;
    set({ pending: null });
    return cur;
  },
  async triggerCapture(opts) {
    if (get().capturing) return null;
    set({ capturing: true });
    try {
      const dto = await invoke<ScreenCaptureDto>("capture_screen_context", {
        mode: opts?.mode ?? "interactive",
        hideSelf: opts?.hideSelf ?? true,
      });
      return dto;
    } finally {
      set({ capturing: false });
    }
  },
}));
