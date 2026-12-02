import { absTime, relTime } from "../rel-time";
import type { GroupActionChipDto, GroupTimelineItemDto } from "../project-group";

export interface GroupActionHandlers {
  onOpenFile?: (relPath: string) => void;
  onOpenStep?: (stepN: number) => void;
  onOpenReview?: (workspaceId: string) => void;
  onOpenThread?: (threadId: string) => void;
}

/**
 * 动作行（方案 A：无左竖线、无底盒的轻量 inline 行）：
 * `◇ [真实时间] 主体 动词 [可点对象胶囊…]`
 * 时间戳拿不到时不渲染，绝不补造。
 */
export default function GroupActionLine({
  item,
  compact = false,
  handlers,
}: {
  item: GroupTimelineItemDto;
  compact?: boolean;
  handlers?: GroupActionHandlers;
}) {
  const chips = item.chips ?? [];
  const hasChecks =
    item.checksPassed != null ||
    item.checksBlocked != null ||
    item.checksNeedsHuman != null;

  function handleChipClick(chip: GroupActionChipDto) {
    const target = chip.target?.trim();
    if (!target) return;
    if (chip.kind === "file") {
      handlers?.onOpenFile?.(target);
    } else if (chip.kind === "step") {
      const n = Number(target);
      if (Number.isFinite(n) && n > 0) handlers?.onOpenStep?.(n);
    } else if (chip.kind === "review") {
      handlers?.onOpenReview?.(target);
    } else if (chip.kind === "thread") {
      handlers?.onOpenThread?.(target);
    }
  }

  return (
    <div
      className={`flex items-start gap-2 ${compact ? "text-xs leading-5" : "text-xs leading-5"} text-l3`}
      data-group-action-line={item.kind}
    >
      <span
        className={`mt-[1px] shrink-0 select-none ${
          item.kind === "mesa_check"
            ? item.checksBlocked && item.checksBlocked > 0
              ? "text-err-text"
              : item.checksNeedsHuman && item.checksNeedsHuman > 0
                ? "text-warn-text"
                : "text-ok-text"
            : "text-l4"
        }`}
        aria-hidden="true"
      >
        ◇
      </span>
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-x-1.5 gap-y-1">
          {item.at && (
            <span
              className="shrink-0 font-mono text-micro tabular-nums text-l4"
              title={absTime(item.at)}
            >
              {relTime(item.at)}
            </span>
          )}
          <span className="font-medium text-l2">{item.actorName}</span>
          {item.verb && <span className="text-l3">{item.verb}</span>}
          {item.text && (
            <span className={compact ? "truncate text-l2" : "break-words text-l2"}>
              {item.text}
            </span>
          )}
          {hasChecks && !compact && (
            <span className="inline-flex items-center gap-1.5 text-micro tabular-nums">
              {!!item.checksPassed && (
                <span className="text-ok-text">通过 {item.checksPassed}</span>
              )}
              {!!item.checksBlocked && (
                <span className="text-err-text">拦下 {item.checksBlocked}</span>
              )}
              {!!item.checksNeedsHuman && (
                <span className="text-warn-text">待判断 {item.checksNeedsHuman}</span>
              )}
            </span>
          )}
          {chips.map((chip, idx) => {
            const clickable =
              chip.kind !== "tag" &&
              Boolean(chip.target) &&
              Boolean(
                (chip.kind === "file" && handlers?.onOpenFile) ||
                  (chip.kind === "step" && handlers?.onOpenStep) ||
                  (chip.kind === "review" && handlers?.onOpenReview) ||
                  (chip.kind === "thread" && handlers?.onOpenThread),
              );
            if (!clickable) {
              return (
                <span
                  key={`${chip.kind}-${chip.label}-${idx}`}
                  className="inline-flex items-center rounded-md bg-inset px-1.5 py-0.5 text-micro text-l3"
                >
                  {chip.label}
                </span>
              );
            }
            return (
              <button
                key={`${chip.kind}-${chip.label}-${idx}`}
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  handleChipClick(chip);
                }}
                className="ccode-well inline-flex items-center rounded-md px-1.5 py-0.5 text-micro text-l2 transition-colors hover:bg-hover hover:text-l1"
                title={chip.target ?? chip.label}
              >
                {chip.label}
              </button>
            );
          })}
        </div>
      </div>
    </div>
  );
}
