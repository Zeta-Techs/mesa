import { useCallback, useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";

/** 「同步到它自己的全局指令」的状态，镜像 src-tauri/src/agent_instructions/global_sync.rs */
export type InstructionSyncState =
  | "unsupported"
  | "off"
  | "synced"
  | "pending"
  | "edited"
  | "removed"
  | "broken";

export interface InstructionSyncStatusDto {
  agent: string;
  state: InstructionSyncState;
  path: string | null;
  fileExists: boolean;
  ownText: string;
  blockText: string | null;
  message: string | null;
  notes: string[];
}

export type InstructionSyncKeep = "mesa" | "file";

/** 开着同步却没对上，得让用户看见 */
export function syncNeedsAttention(state: InstructionSyncState | undefined): boolean {
  return state === "pending" || state === "edited" || state === "removed" || state === "broken";
}

/**
 * 各家全局指令文件的现状，加上「选中的这条连接是不是已经能从里面读到」。
 * 用户多半是去 Codex App 里改完再切回来，所以窗口重新拿到焦点时重读一遍。
 */
export function useInstructionSync(agent: string, profileId: string, syncOn: boolean) {
  const [statuses, setStatuses] = useState<Record<string, InstructionSyncStatusDto>>({});
  const [covers, setCovers] = useState(false);
  const [revision, setRevision] = useState(0);
  const refresh = useCallback(() => setRevision((n) => n + 1), []);

  useEffect(() => {
    window.addEventListener("focus", refresh);
    return () => window.removeEventListener("focus", refresh);
  }, [refresh]);

  useEffect(() => {
    let alive = true;
    invoke<InstructionSyncStatusDto[]>("get_instruction_sync_status")
      .then((rows) => {
        if (alive) setStatuses(Object.fromEntries(rows.map((row) => [row.agent, row])));
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [revision]);

  useEffect(() => {
    if (!syncOn) {
      setCovers(false);
      return;
    }
    let alive = true;
    invoke<boolean>("instruction_sync_covers", { agent, profileId: profileId || null })
      .then((yes) => {
        if (alive) setCovers(yes);
      })
      .catch(() => {
        if (alive) setCovers(false);
      });
    return () => {
      alive = false;
    };
  }, [agent, profileId, syncOn, revision]);

  return { statuses, covers, refresh };
}
