import type { HabitatProp, PetOutcomeKind } from "../composer-pet";

/** 桌角像素微道具（跟随本地时段、深夜陪读或手动切换：咖啡 / 绿植 / 台灯 / 星月 / 小键盘） */
export function HabitatPropSvg({ prop, bloomed = false }: { prop: HabitatProp; bloomed?: boolean }) {
  if (prop === "coffee") {
    return (
      <svg className="ccode-pixel-art block shrink-0" width="14" height="16" viewBox="0 0 8 9" aria-hidden="true">
        <rect x="2" y="0" width="1" height="2" fill="var(--color-l3)" opacity="0.55" />
        <rect x="4" y="1" width="1" height="2" fill="var(--color-l3)" opacity="0.45" />
        <rect x="1" y="4" width="5" height="4" fill="#c7956d" />
        <rect x="2" y="4" width="3" height="1" fill="#6b4423" />
        <rect x="6" y="5" width="1" height="2" fill="#a67550" />
        <rect x="1" y="8" width="5" height="1" fill="#8b5e3c" />
      </svg>
    );
  }
  if (prop === "lamp") {
    return (
      <svg className="ccode-pixel-art block shrink-0" width="14" height="18" viewBox="0 0 8 10" aria-hidden="true">
        <rect x="2" y="1" width="4" height="3" fill="var(--color-mesa-amber)" />
        <rect x="3" y="2" width="2" height="2" fill="var(--ccode-buddy-amber-hi)" />
        <rect x="3" y="4" width="2" height="1" fill="var(--color-mesa-amber)" opacity="0.55" />
        <rect x="3" y="5" width="2" height="3" fill="var(--color-l4)" />
        <rect x="2" y="8" width="4" height="1" fill="var(--color-l3)" />
        <rect x="1" y="9" width="6" height="1" fill="var(--color-l4)" />
      </svg>
    );
  }
  if (prop === "star") {
    return (
      <svg className="ccode-pixel-art block shrink-0" width="14" height="16" viewBox="0 0 8 9" aria-hidden="true">
        <rect x="4" y="1" width="2" height="1" fill="var(--ccode-buddy-amber-hi)" />
        <rect x="3" y="2" width="2" height="3" fill="var(--color-mesa-amber)" />
        <rect x="4" y="5" width="2" height="1" fill="var(--ccode-buddy-amber-hi)" />
        <rect x="1" y="4" width="1" height="1" fill="#9cc4ff" opacity="0.85" />
        <rect x="6" y="3" width="1" height="1" fill="#c084fc" opacity="0.85" />
      </svg>
    );
  }
  if (prop === "keyboard") {
    return (
      <svg className="ccode-pixel-art block shrink-0" width="20" height="14" viewBox="0 0 10 7" aria-hidden="true">
        <rect x="1" y="1" width="8" height="1" fill="#64748b" />
        <rect x="0" y="2" width="10" height="4" fill="#334155" />
        <rect x="1" y="2" width="1" height="1" fill="var(--color-mesa-amber)" />
        <rect x="3" y="2" width="1" height="1" fill="#e2e8f0" />
        <rect x="5" y="2" width="1" height="1" fill="#e2e8f0" />
        <rect x="7" y="2" width="1" height="1" fill="#e2e8f0" />
        <rect x="8" y="2" width="1" height="1" fill="#94a3b8" />
        <rect x="1" y="4" width="1" height="1" fill="#cbd5e1" />
        <rect x="3" y="4" width="4" height="1" fill="#f1f5f9" />
        <rect x="8" y="4" width="1" height="1" fill="#cbd5e1" />
        <rect x="1" y="6" width="8" height="1" fill="#1e293b" />
      </svg>
    );
  }
  return (
    <svg className="ccode-pixel-art block shrink-0" width="14" height="18" viewBox="0 0 8 10" aria-hidden="true">
      {bloomed && (
        <>
          <rect x="3" y="0" width="1" height="1" fill="#f472b6" />
          <rect x="2" y="1" width="1" height="1" fill="#f472b6" />
          <rect x="4" y="1" width="1" height="1" fill="#f472b6" />
          <rect x="3" y="1" width="1" height="1" fill="#fde047" />
        </>
      )}
      <rect x="3" y={bloomed ? 2 : 1} width="1" height={bloomed ? 1 : 2} fill="#6ee7b7" />
      <rect x="4" y="2" width="2" height="1" fill="#34d399" />
      <rect x="2" y="3" width="2" height="1" fill="#34d399" />
      <rect x="3" y="3" width="1" height="3" fill="#10b981" />
      <rect x="2" y="6" width="4" height="1" fill="#b45309" />
      <rect x="2" y="7" width="4" height="2" fill="#92400e" />
      <rect x="3" y="9" width="2" height="1" fill="#78350f" />
    </svg>
  );
}

/** 装备在宠物身前的迷你像素机械键盘（14×5 整数倍率像素，左右键区随爪子起伏同步亮起） */
export function EquippedKeyboardSvg({ tapSide }: { tapSide: "left" | "right" | null }) {
  const leftHit = tapSide === "left";
  const rightHit = tapSide === "right";
  return (
    <svg className="ccode-pixel-art block shrink-0" width="28" height="10" viewBox="0 0 14 5" aria-hidden="true">
      <rect x="1" y="0" width="12" height="1" fill="#64748b" />
      <rect x="11" y="0" width="1" height="1" fill={tapSide ? "var(--color-mesa-amber)" : "#34d399"} />
      <rect x="0" y="1" width="14" height="3" fill="#334155" />
      {/* 左侧键区 */}
      <rect x="1" y={leftHit ? 2 : 1} width="1" height="1" fill="var(--color-mesa-amber)" />
      <rect x="3" y={leftHit ? 2 : 1} width="1" height="1" fill={leftHit ? "var(--ccode-buddy-amber-hi)" : "#e2e8f0"} />
      <rect x="5" y={leftHit ? 2 : 1} width="1" height="1" fill={leftHit ? "#fde68a" : "#e2e8f0"} />
      {/* 右侧键区 */}
      <rect x="7" y={rightHit ? 2 : 1} width="1" height="1" fill={rightHit ? "#fde68a" : "#e2e8f0"} />
      <rect x="9" y={rightHit ? 2 : 1} width="1" height="1" fill={rightHit ? "var(--ccode-buddy-amber-hi)" : "#e2e8f0"} />
      <rect x="11" y={rightHit ? 2 : 1} width="1" height="1" fill={rightHit ? "var(--color-mesa-amber)" : "#cbd5e1"} />
      {/* 空格键 */}
      <rect x="4" y="3" width="6" height="1" fill={tapSide ? "#f8fafc" : "#cbd5e1"} />
      <rect x="1" y="4" width="12" height="1" fill="#1e293b" />
    </svg>
  );
}

/** 递送即时摆件（咖啡 / 绿植 / 星月）时在宠物身旁演出的短像素小动画 */
export function PropReactionOverlay({ prop, seq }: { prop: HabitatProp; seq: number }) {
  if (prop === "coffee") {
    return (
      <span key={seq} aria-hidden="true" data-pet-reaction="coffee" className="ccode-pet-react ccode-pet-react-coffee">
        <HabitatPropSvg prop="coffee" />
      </span>
    );
  }
  if (prop === "sprout") {
    return (
      <span key={seq} aria-hidden="true" data-pet-reaction="sprout" className="ccode-pet-react ccode-pet-react-sprout">
        <span className="ccode-pet-water-drop" />
        <HabitatPropSvg prop="sprout" bloomed />
      </span>
    );
  }
  if (prop === "star") {
    return (
      <span key={seq} aria-hidden="true" data-pet-reaction="star" className="ccode-pet-react ccode-pet-react-star">
        <HabitatPropSvg prop="star" />
      </span>
    );
  }
  return null;
}

/** 任务结束时的纯像素极小徽标（完成闪一颗像素 ✓，报错 / 限流闪一颗琥珀 !；无文字无弹窗） */
export function PetOutcomeBadge({ kind, seq }: { kind: PetOutcomeKind; seq: number }) {
  if (kind === "done") {
    return (
      <span key={seq} aria-hidden="true" data-pet-outcome="done" className="ccode-pet-outcome ccode-pet-outcome-done">
        <svg className="ccode-pixel-art block" width="10" height="8" viewBox="0 0 5 4">
          <rect x="0" y="2" width="1" height="1" fill="#34d399" />
          <rect x="1" y="3" width="1" height="1" fill="#34d399" />
          <rect x="2" y="2" width="1" height="1" fill="#6ee7b7" />
          <rect x="3" y="1" width="1" height="1" fill="#6ee7b7" />
          <rect x="4" y="0" width="1" height="1" fill="#a7f3d0" />
        </svg>
      </span>
    );
  }
  if (kind === "oops") {
    return (
      <span key={seq} aria-hidden="true" data-pet-outcome="oops" className="ccode-pet-outcome ccode-pet-outcome-oops">
        <svg className="ccode-pixel-art block" width="6" height="10" viewBox="0 0 3 5">
          <rect x="1" y="0" width="1" height="3" fill="var(--color-mesa-amber)" />
          <rect x="1" y="4" width="1" height="1" fill="var(--color-err-text)" />
        </svg>
      </span>
    );
  }
  return null;
}
