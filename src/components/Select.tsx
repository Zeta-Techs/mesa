import { Children, Fragment, isValidElement, type ReactNode } from "react";
import { MenuSelect } from "./PageFrame";

interface SelectProps {
  value: string | number;
  onChange: (event: { target: { value: string } }) => void;
  /** 触发钮的尺寸与样式，写法同原生下拉 */
  className?: string;
  disabled?: boolean;
  title?: string;
  id?: string;
  "aria-label"?: string;
  /** `<option>` / `<optgroup>`，写法同原生下拉 */
  children?: ReactNode;
  [data: `data-${string}`]: string | number | boolean | undefined;
}

interface SelectOption {
  value: string;
  label: string;
  disabled?: boolean;
  group?: string;
}

function textOf(node: ReactNode): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(textOf).join("");
  return isValidElement<{ children?: ReactNode }>(node) ? textOf(node.props.children) : "";
}

/** 把 `<option>` / `<optgroup>` 摊平成菜单项；没写 value 的选项用文字当值（同原生） */
export function selectOptions(children: ReactNode, group?: string): SelectOption[] {
  return Children.toArray(children).flatMap((node): SelectOption[] => {
    if (!isValidElement<{ value?: string | number; label?: string; disabled?: boolean; children?: ReactNode }>(node)) {
      return [];
    }
    const { value, label, disabled, children: inner } = node.props;
    if (node.type === Fragment) return selectOptions(inner, group);
    if (node.type === "optgroup") return selectOptions(inner, label);
    if (node.type !== "option") return [];
    const text = (label ?? textOf(inner)).trim();
    return [{ value: String(value ?? text), label: text, disabled, group }];
  });
}

/** 全站下拉框：写法与原生 `<select>` 一样，点开是随主题的统一菜单（portal，不被卡片或弹窗裁掉） */
export default function Select({
  value,
  onChange,
  className = "",
  disabled,
  title,
  "aria-label": ariaLabel,
  children,
  ...rest
}: SelectProps) {
  const options = selectOptions(children);
  const wanted = String(value);
  // 值不在选项里时显示第一项，与原生一致
  const shown = options.some((item) => item.value === wanted)
    ? wanted
    : (options.find((item) => !item.disabled)?.value ?? wanted);
  return (
    <MenuSelect
      value={shown}
      options={options}
      onChange={(next) => {
        if (next !== wanted) onChange({ target: { value: next } });
      }}
      disabled={disabled}
      title={title}
      aria-label={ariaLabel}
      trigger={{
        ...rest,
        className: `inline-flex max-w-full items-center justify-between gap-1.5 text-left disabled:opacity-50 ${className}`,
      }}
    />
  );
}
