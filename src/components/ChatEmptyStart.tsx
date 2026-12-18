/**
 * 聊天空态里输入框下方的恢复提示区：
 * 2026-12-04 用户拍板：整排起手提示胶囊（「梳理课题进度」等预设提问词、随手聊「接着做」及「请几家研讨」）
 * 全部去掉，保持新会话输入框下方彻底干净；仅在恢复占位标签尚未接回时显示「这段对话还没接回」一行链接。
 */
export default function ChatEmptyStart({
  resumeSessionId = null,
  onRestore,
  onShowScreen,
}: {
  cwd?: string | null;
  homeDir?: string;
  onPickPrompt?: (text: string) => void;
  /** 恢复占位标签：上次的会话还没接回 */
  resumeSessionId?: string | null;
  onRestore?: () => void;
  /** 看上次离开时的画面（切到终端层的回放） */
  onShowScreen?: () => void;
  onPickProject?: (path: string) => void;
  onConsult?: (projectRoot: string | null) => void;
}) {
  if (!resumeSessionId || !onRestore) return null;

  const link =
    "rounded-sm px-1 text-l3 underline decoration-dotted underline-offset-2 hover:text-l1";

  return (
    <div className="flex flex-col gap-3 px-1 pb-2.5 pt-2">
      <p className="flex flex-wrap items-center gap-x-1 text-xs text-l3">
        <span>这段对话还没接回</span>
        <span aria-hidden="true">·</span>
        <button type="button" onClick={onRestore} className={link}>
          接着聊
        </button>
        {onShowScreen && (
          <>
            <span aria-hidden="true">·</span>
            <button type="button" onClick={onShowScreen} className={link}>
              看离开时的画面
            </button>
          </>
        )}
      </p>
    </div>
  );
}
