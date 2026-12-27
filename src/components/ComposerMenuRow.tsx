import type { LucideIcon } from "lucide-react";

/** 输入框「+」菜单里的一行：图标、名字、右侧小字 */
export default function ComposerMenuRow({ icon: Icon, label, hint, className, onClick }: {
  icon: LucideIcon;
  label: string;
  hint: string;
  className: string;
  onClick: () => void;
}) {
  return (
    <li>
      <button type="button" className={className} onClick={onClick}>
        <Icon size={14} strokeWidth={1.8} aria-hidden="true" className="shrink-0 text-l3" />
        {label}
        <span className="ml-auto text-micro text-l4">{hint}</span>
      </button>
    </li>
  );
}
