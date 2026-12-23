import type { InstructionDiffLine } from "../agent-instructions";
import { diffInstructionLines } from "../agent-instructions";
import {
  syncNeedsAttention,
  type InstructionSyncKeep,
  type InstructionSyncStatusDto,
} from "../instruction-sync";
import { InlineNotice, secondaryActionClass, Toggle } from "./PageFrame";
import { Row } from "./SettingsPrimitives";

/** 指令的行级对照：绿 = 新增，红 = 去掉 */
export function InstructionDiffLines({ lines }: { lines: readonly InstructionDiffLine[] }) {
  return (
    <>
      {lines.map((line, idx) => (
        <div
          key={idx}
          className={
            line.kind === "add"
              ? "bg-ok/25 px-1 text-ok-text"
              : line.kind === "del"
                ? "bg-err/20 px-1 text-err-text line-through"
                : "px-1 text-l3"
          }
        >
          {line.kind === "add" ? "+ " : line.kind === "del" ? "- " : "  "}
          {line.text || " "}
        </div>
      ))}
    </>
  );
}

/** 这家全局指令文件里用户自己写的内容：只看不改，好跟上面写的对一下有没有重复或相反 */
export function OwnGlobalInstruction({
  agentLabel,
  status,
}: {
  agentLabel: string;
  status: InstructionSyncStatusDto | undefined;
}) {
  if (!status?.ownText) return null;
  return (
    <div data-own-global-instruction="1" className="mt-2.5">
      <p className="text-xs leading-5 text-l3">
        {agentLabel} 自己的全局指令也会生效（{status.path}，这里只能看）
      </p>
      <pre className="ccode-well mt-1 max-h-32 overflow-y-auto whitespace-pre-wrap break-words rounded-xl border border-hairline px-4 py-2.5 font-sans text-xs leading-5 text-l2">
        {status.ownText}
      </pre>
    </div>
  );
}

/** 开着同步却没对上：放在折叠外面，让用户选留哪份 */
export function InstructionSyncNotice({
  status,
  mesaText,
  busy,
  onResolve,
}: {
  status: InstructionSyncStatusDto | undefined;
  /** Mesa 里已保存的内容（共用 + 专属） */
  mesaText: string;
  busy: boolean;
  onResolve: (keep: InstructionSyncKeep) => void;
}) {
  if (!status || !syncNeedsAttention(status.state)) return null;
  const choices: Array<{ keep: InstructionSyncKeep; label: string }> =
    status.state === "edited"
      ? [
          { keep: "file", label: "用文件里的" },
          { keep: "mesa", label: "用 Mesa 的" },
        ]
      : status.state === "removed"
        ? [
            { keep: "mesa", label: "重新写进去" },
            { keep: "file", label: "关掉同步" },
          ]
        : status.state === "pending"
          ? [{ keep: "mesa", label: "再试一次" }]
          : [];
  const text =
    status.state === "edited"
      ? `${status.path} 里 Mesa 写的那段在别处改过，还没覆盖。要留哪份？`
      : status.state === "removed"
        ? `${status.path} 里 Mesa 写的那段被删掉了。`
        : status.state === "pending"
          ? `还没写进 ${status.path}${status.message ? `：${status.message}` : "。"}`
          : `同步停住了：${status.message ?? `${status.path} 读不出来`}`;
  return (
    <div data-instruction-sync-notice={status.state} className="space-y-2 pt-2.5">
      <InlineNotice tone="warn">{text}</InlineNotice>
      {status.state === "edited" && (
        <div className="ccode-well max-h-40 overflow-y-auto rounded-xl border border-hairline px-4 py-2.5 font-mono text-xs leading-6">
          <InstructionDiffLines lines={diffInstructionLines(mesaText, status.blockText ?? "")} />
        </div>
      )}
      {choices.length > 0 && (
        <div className="flex flex-wrap gap-2">
          {choices.map((c) => (
            <button
              key={c.keep}
              type="button"
              data-sync-keep={c.keep}
              disabled={busy}
              onClick={() => onResolve(c.keep)}
              className={secondaryActionClass}
            >
              {c.label}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

export function InstructionSyncRow({
  agentLabel,
  status,
  checked,
  strict,
  busy,
  onChange,
}: {
  agentLabel: string;
  status: InstructionSyncStatusDto | undefined;
  checked: boolean;
  /** 「只按系统级发送」开着：全局指令不归 Mesa 发，两者不能一起用 */
  strict: boolean;
  busy: boolean;
  onChange: (on: boolean) => void;
}) {
  const unsupported = status?.state === "unsupported";
  const hint = unsupported
    ? (status.message ?? "这家没有可以写入的全局指令文件。")
    : strict
      ? "和「只按系统级发送」不能一起用，先关掉那一项。"
      : `在 ${status?.path ?? "它的全局指令文件"} 里单独写一段，你原来的内容不动。不经过 Mesa 的对话也会带上。`;
  return (
    <Row
      label={`同步到 ${agentLabel} 自己的全局指令`}
      hint={hint}
      disabled={!status || unsupported || strict}
      extra={
        status && status.notes.length > 0 ? (
          <div data-instruction-sync-notes="1" className="space-y-1">
            {status.notes.map((note) => (
              <InlineNotice key={note} tone="info">
                {note}
              </InlineNotice>
            ))}
          </div>
        ) : undefined
      }
    >
      <span data-sync-global-toggle="1" className="inline-flex">
        <Toggle
          checked={checked}
          disabled={busy || !status || unsupported || strict}
          onChange={onChange}
          label={`同步到 ${agentLabel} 自己的全局指令`}
        />
      </span>
    </Row>
  );
}
