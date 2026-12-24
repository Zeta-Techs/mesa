/**
 * 输入框宠物的摆放：选了哪件桌角摆件、身上装着什么、拖到了哪里。
 * 存 localStorage，重启后照原样摆好；同时开着的几个输入框共用一份，改一处其余跟着变。
 */
import { HABITAT_PROP_ORDER, type EquippedProp, type HabitatProp } from "./composer-pet.ts";

const PET_DESK_KEY = "ccode.composerPet.desk";

export interface PetDesk {
  /** 人选定的桌角摆件；null = 按时段自动换 */
  prop: HabitatProp | null;
  /** 装在宠物身上的常驻摆件 */
  equipped: EquippedProp | null;
  /** 离右角的水平距离（px，向左为负）；窗口变窄时由组件按当前宽度收拢，这里保留原值 */
  offsetX: number;
}

/** 存盘内容可能来自旧版本或被改坏：认不出的字段一律回默认 */
export function normalizePetDesk(raw: unknown): PetDesk {
  const r = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const offset = typeof r.offsetX === "number" && Number.isFinite(r.offsetX) ? Math.round(r.offsetX) : 0;
  return {
    prop: HABITAT_PROP_ORDER.find((p) => p === r.prop) ?? null,
    equipped: r.equipped === "keyboard" || r.equipped === "lamp" ? r.equipped : null,
    offsetX: offset < 0 ? offset : 0,
  };
}

const listeners = new Set<() => void>();
let desk: PetDesk | null = null;

function readDesk(): PetDesk {
  try {
    return normalizePetDesk(JSON.parse(localStorage.getItem(PET_DESK_KEY) ?? "null"));
  } catch {
    return normalizePetDesk(null);
  }
}

export function getPetDesk(): PetDesk {
  desk ??= readDesk();
  return desk;
}

export function updatePetDesk(patch: Partial<PetDesk>): void {
  desk = normalizePetDesk({ ...getPetDesk(), ...patch });
  try {
    localStorage.setItem(PET_DESK_KEY, JSON.stringify(desk));
  } catch {
    /* 写不进去时本次打开期间仍生效 */
  }
  for (const fn of listeners) fn();
}

export function subscribePetDesk(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
