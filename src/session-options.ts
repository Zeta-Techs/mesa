import type { ChannelSessionOption } from "./chat-channel";

/**
 * CLI 自己给的会话选项（后端 chat_channel/session_options.rs）→ 界面上怎么写。
 * 认识的写中文，不认识的照 CLI 给的名字和说明显示：CLI 新加选项不用等 Mesa 更新。
 */
export interface SessionOptionView {
  id: string;
  label: string;
  hint: string | null;
  value: string;
  /** 只有开和关两种取值时画开关 */
  toggle: { on: string; off: string } | null;
  choices: { value: string; label: string; hint: string | null }[];
}

const KNOWN: Record<string, { label: string; hint?: string; choices?: Record<string, string> }> = {
  output_style: {
    label: "输出风格",
    hint: "从下一句起生效，重开这段对话后恢复默认",
    choices: { default: "默认", proactive: "主动推进", concise: "简洁", explanatory: "边做边讲", learning: "边做边教" },
  },
  fast_mode: { label: "快速模式", hint: "同一个模型，回得更快，额度或费用用得也更快" },
  workflow_mode: { label: "工作流编排", hint: "优先把任务拆成工作流来做" },
  sandbox: { label: "在沙箱里跑命令", hint: "命令在隔离环境里执行，要动本机时再问你" },
  multitask: { label: "多任务并行", hint: "派出独立的子任务同时做，主对话负责统筹" },
  context_window: { label: "上下文窗口", hint: "这段对话最多用到多少上下文" },
};

const ON_OFF: [string, string][] = [
  ["true", "false"],
  ["on", "off"],
];

export function describeSessionOption(option: ChannelSessionOption): SessionOptionView {
  const known = KNOWN[option.id];
  const pair = option.choices.length === 2 ? ON_OFF.find((p) => p.every((v) => option.choices.some((c) => c.value === v))) : undefined;
  return {
    id: option.id,
    label: known?.label ?? option.name,
    hint: known ? (known.hint ?? null) : (option.description ?? null),
    value: option.value,
    toggle: pair ? { on: pair[0], off: pair[1] } : null,
    choices: option.choices.map((c) => ({
      value: c.value,
      label: known?.choices?.[c.value.toLowerCase()] ?? c.name,
      hint: c.description ?? null,
    })),
  };
}
