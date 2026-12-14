

/** 是否有项目群：P0–P5 仅对已套流程步骤的科研项目启用（拍板第 1、37 条） */
export function hasPipelineGroup(
  workMode: string | null | undefined,
  stepCount: number,
): boolean {
  return (workMode ?? "research") === "research" && stepCount > 0;
}

const BUILTIN_SHORT_NAMES: Record<string, string> = {
  文献检索与筛选: "检索",
  文献精读与笔记: "精读",
  精读与研究空白: "精读",
  综述大纲: "大纲",
  论文大纲: "大纲",
  综述初稿: "初稿",
  论文初稿: "初稿",
  润色与定稿: "定稿",
  润色与投稿准备: "定稿",
  格式与定稿: "定稿",
  定稿导出: "定稿",
  实验设计: "设计",
  实验执行: "实验",
  结果分析: "分析",
  结果分析与章节: "分析",
  数据登记与检查: "登记",
  清洗与整理: "清洗",
  探索性分析: "探索",
  分析报告: "报告",
  开题报告与综述: "开题",
  研究方法: "方法",
  期刊格式适配: "格式",
  投稿材料: "材料",
  搭建骨架: "骨架",
  章节写作: "写作",
  编译与排错: "编译",
};

/** 步骤短名（与 Rust `project_group::short_step_name` 同口径） */
export function shortStepName(name: string): string {
  const trimmed = name.trim();
  if (trimmed in BUILTIN_SHORT_NAMES) return BUILTIN_SHORT_NAMES[trimmed];
  const m = /^审稿意见回复（第(\d+)轮/.exec(trimmed);
  if (m) return `返修${m[1]}`;
  if (trimmed.startsWith("审稿意见回复")) return "返修";
  const chars = Array.from(trimmed);
  return chars.length <= 4 ? trimmed : chars.slice(0, 4).join("");
}

const AVATAR_SKIP = new Set([" ", "\t", "（", "）", "(", ")", "·", "-", "_", "/", "与", "和", "的"]);

/** 防撞单字头像（与 Rust `project_group::assign_avatars` 同口径） */
export function assignMemberAvatars(steps: readonly { shortName: string; name: string }[]): string[] {
  const used = new Set<string>();
  return steps.map((step, idx) => {
    const candidates = [...Array.from(step.shortName), ...Array.from(step.name)];
    let chosen: string | null = null;
    for (const ch of candidates) {
      if (AVATAR_SKIP.has(ch)) continue;
      if (!used.has(ch)) {
        chosen = ch;
        break;
      }
    }
    const avatar = chosen ?? String(idx + 1);
    used.add(avatar);
    return avatar;
  });
}
