import { useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import type { ChatChannelSnapshot } from "../chat-channel";
import { describeSessionOption } from "../session-options";
import { Toggle } from "./PageFrame";
import Select from "./Select";

/** 模型菜单里「这段对话的选项」：CLI 列出什么就显示什么（输出风格、沙箱、上下文窗口……），当场生效、不重开对话 */
export default function SessionOptions({ channel }: { channel: ChatChannelSnapshot | null | undefined }) {
  const [saving, setSaving] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const options = channel?.connection === "connected" ? (channel.extras?.options ?? []) : [];
  if (!channel || options.length === 0) return null;

  async function pick(optionId: string, value: string) {
    setSaving(optionId);
    setError(null);
    try {
      await invoke("chat_channel_set_option", { tabId: channel!.tabId, optionId, value });
    } catch (reason) {
      setError(`没能改成功：${String(reason)}`);
    } finally {
      setSaving(null);
    }
  }

  return (
    <section aria-label="这段对话的选项" className="mt-1.5 border-t border-hairline/75 px-2 pb-1 pt-2">
      <h3 className="text-micro text-l4">这段对话的选项</h3>
      <ul className="mt-1 space-y-1.5">
        {options.map(describeSessionOption).map((o) => (
          <li key={o.id} className="flex min-h-7 items-center justify-between gap-3">
            <span className="min-w-0">
              <span className="block truncate text-xs text-l1">{o.label}</span>
              {o.hint && <span className="block text-micro leading-4 text-l4">{o.hint}</span>}
            </span>
            {o.toggle ? (
              <Toggle
                checked={o.value === o.toggle.on}
                label={o.label}
                disabled={saving !== null}
                onChange={(on) => void pick(o.id, on ? o.toggle!.on : o.toggle!.off)}
              />
            ) : (
              <Select
                value={o.value}
                onChange={(e) => void pick(o.id, e.target.value)}
                disabled={saving !== null}
                aria-label={o.label}
                title={o.choices.find((c) => c.value === o.value)?.hint ?? undefined}
                className="h-7 min-w-0 max-w-[11rem] shrink-0 rounded-md border border-field bg-raised px-2 text-xs text-l1"
              >
                {o.choices.map((c) => (
                  <option key={c.value} value={c.value}>
                    {c.label}
                  </option>
                ))}
              </Select>
            )}
          </li>
        ))}
      </ul>
      {error && (
        <p role="alert" className="mt-1.5 break-words text-micro leading-4 text-err-text">
          {error}
        </p>
      )}
    </section>
  );
}
