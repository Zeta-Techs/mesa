import {
  SETTING_FOLLOW_UPS,
  SETTING_NOTES,
  customPlaceholderFor,
  isSettingOptionHidden,
  type SettingField,
} from "../setting-choices";
import { fieldClass } from "./PageFrame";

/** 设定选项按钮：与新建项目「工作方式」卡片同一套选中样式 */
export function settingChoiceClass(on: boolean): string {
  return `rounded-lg border transition-colors ${on ? "border-cta-bd bg-cta/15" : "border-field hover:bg-hover"}`;
}

/**
 * 模板全局设定单行控件（`TemplatePickModal` 与主对话 `ResearchMainStartCard` 共用）：
 * - 短选项渲染为可点选胶囊/说明卡，支持非封闭题的「其他…」自定义输入；
 * - 命中 `SETTING_FOLLOW_UPS`（如去向选「投期刊」）时就地展开可选追问框。
 */
export default function TemplateSettingFieldRow({
  field,
  value,
  answersByQ,
  customOpen,
  followUpValue,
  displayLabel,
  onToggleCustom,
  onChangeValue,
  onChangeFollowUp,
}: {
  field: SettingField;
  value: string;
  answersByQ: Readonly<Record<string, string>>;
  customOpen: boolean;
  followUpValue: string;
  displayLabel?: string;
  onToggleCustom: (nextOpen: boolean) => void;
  onChangeValue: (next: string) => void;
  onChangeFollowUp: (next: string) => void;
}) {
  const { q, hint, options } = field;
  const notes = SETTING_NOTES[q];
  const followUp = SETTING_FOLLOW_UPS[q];
  const visibleOptions = options
    ? options.filter((opt) => !isSettingOptionHidden(q, opt, answersByQ))
    : null;
  const custom =
    visibleOptions !== null &&
    (customOpen || (value !== "" && !visibleOptions.includes(value)));

  return (
    <div className="rounded-xl ccode-well px-3 py-2.5">
      <span className="mb-1.5 block text-xs font-medium text-l1">
        {displayLabel ?? q}
      </span>
      {visibleOptions ? (
        <div
          className={notes ? "grid grid-cols-2 gap-1.5" : "flex flex-wrap gap-1.5"}
          role="group"
          aria-label={q}
        >
          {visibleOptions.map((opt) => {
            const on = !custom && value === opt;
            return (
              <button
                key={opt}
                type="button"
                aria-pressed={on}
                onClick={() => {
                  onToggleCustom(false);
                  onChangeValue(on ? "" : opt);
                }}
                className={`${settingChoiceClass(on)} ${
                  notes
                    ? "flex flex-col justify-start px-3 py-2 text-left"
                    : `h-8 px-3 text-center whitespace-nowrap text-sm ${
                        on ? "font-medium text-l1" : "text-l2 hover:text-l1"
                      }`
                }`}
              >
                {notes ? (
                  <>
                    <span className="block text-sm font-medium text-l1">{opt}</span>
                    {notes.options[opt] && (
                      <span className="mt-0.5 block text-xs leading-5 text-l3">
                        {notes.options[opt]}
                      </span>
                    )}
                  </>
                ) : (
                  opt
                )}
              </button>
            );
          })}
          {!notes?.closed && (
            <button
              type="button"
              aria-pressed={custom}
              onClick={() => {
                const nextCustom = !custom;
                onToggleCustom(nextCustom);
                if (nextCustom || visibleOptions.includes(value)) onChangeValue("");
              }}
              className={`${settingChoiceClass(custom)} ${
                notes
                  ? "col-span-2 flex flex-col justify-start px-3 py-2 text-left"
                  : `h-8 px-3 text-center whitespace-nowrap text-sm ${
                      custom ? "font-medium text-l1" : "text-l3 hover:text-l1"
                    }`
              }`}
            >
              {notes ? (
                <>
                  <span
                    className={`block text-sm font-medium ${custom ? "text-l1" : "text-l2"}`}
                  >
                    {notes.custom?.label ?? "其他…"}
                  </span>
                  {notes.custom?.note && (
                    <span className="mt-0.5 block text-xs leading-5 text-l3">
                      {notes.custom.note}
                    </span>
                  )}
                </>
              ) : (
                "其他…"
              )}
            </button>
          )}
        </div>
      ) : null}
      {(visibleOptions === null || custom) && (
        <input
          className={`${fieldClass}${visibleOptions ? " mt-2" : ""}`}
          value={value}
          placeholder={visibleOptions ? customPlaceholderFor(q) : hint}
          autoFocus={custom}
          onChange={(e) => onChangeValue(e.target.value)}
        />
      )}
      {followUp && !custom && value === followUp.option && (
        <label className="mt-2 block">
          <span className="mb-1 block text-xs text-l3">{followUp.label}</span>
          <input
            className={fieldClass}
            value={followUpValue}
            placeholder={followUp.placeholder}
            onChange={(e) => onChangeFollowUp(e.target.value)}
          />
        </label>
      )}
    </div>
  );
}
