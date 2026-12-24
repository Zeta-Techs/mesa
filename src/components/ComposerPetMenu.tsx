import type { RefObject } from "react";
import { ArrowLeftRight, CornerUpRight, EyeOff } from "lucide-react";
import { HabitatPropSvg } from "./ComposerPetArt";
import {
  HABITAT_PROP_ORDER,
  composerPetLabel,
  habitatPropLabel,
  toggleComposerPetStyle,
  type ComposerPetStyle,
  type HabitatProp,
} from "../composer-pet";

/** 右键宠物或摆件呼出的精简菜单：第一排直接挑桌角摆件，下面换形象、回右角、隐藏；选完由调用方收起 */
export default function ComposerPetMenu({
  menuRef,
  style,
  chosenProp,
  alignLeft,
  onPickProp,
  onSwitchStyle,
  onReturnHome,
  onHide,
}: {
  menuRef: RefObject<HTMLDivElement | null>;
  style: ComposerPetStyle;
  /** 人选定的摆件；null = 按时段自动换 */
  chosenProp: HabitatProp | null;
  /** 宠物被拖到输入框左端时改为左对齐，免得菜单伸出窗口 */
  alignLeft: boolean;
  onPickProp: (prop: HabitatProp | null) => void;
  onSwitchStyle: () => void;
  /** 宠物不在右角时才给 */
  onReturnHome?: () => void;
  onHide?: () => void;
}) {
  return (
    <div
      ref={menuRef}
      role="menu"
      aria-label="输入框宠物菜单"
      data-pet-menu="1"
      data-align={alignLeft ? "left" : undefined}
      className="ccode-pet-menu"
      onClick={(e) => e.stopPropagation()}
    >
      <div role="group" aria-label="桌角摆件" className="ccode-pet-menu-props">
        <button
          type="button"
          role="menuitemradio"
          aria-checked={chosenProp === null}
          title="按时段自动换：早上咖啡、白天绿植、晚上台灯、深夜星月"
          onClick={() => onPickProp(null)}
          className="ccode-pet-menu-prop is-auto"
        >
          自动
        </button>
        {HABITAT_PROP_ORDER.map((prop) => (
          <button
            key={prop}
            type="button"
            role="menuitemradio"
            aria-checked={chosenProp === prop}
            aria-label={habitatPropLabel(prop)}
            title={habitatPropLabel(prop)}
            data-pet-pick={prop}
            onClick={() => onPickProp(prop)}
            className="ccode-pet-menu-prop"
          >
            <HabitatPropSvg prop={prop} />
          </button>
        ))}
      </div>
      <div role="separator" className="ccode-pet-menu-sep" />
      <button
        type="button"
        role="menuitem"
        title="桌面桌宠和项目助手的形象一起换"
        onClick={onSwitchStyle}
        className="ccode-pet-menu-item"
      >
        <ArrowLeftRight size={12} strokeWidth={1.75} aria-hidden="true" />
        <span>换{composerPetLabel(toggleComposerPetStyle(style)).replace("像素", "")}</span>
      </button>
      {onReturnHome && (
        <button type="button" role="menuitem" onClick={onReturnHome} className="ccode-pet-menu-item">
          <CornerUpRight size={12} strokeWidth={1.75} aria-hidden="true" />
          <span>回右角</span>
        </button>
      )}
      {onHide && (
        <button
          type="button"
          role="menuitem"
          aria-label="隐藏输入框宠物"
          title="在 设置 → 桌宠与形象 里重新打开"
          onClick={onHide}
          className="ccode-pet-menu-item is-quiet"
        >
          <EyeOff size={12} strokeWidth={1.75} aria-hidden="true" />
          <span>隐藏宠物</span>
        </button>
      )}
    </div>
  );
}
