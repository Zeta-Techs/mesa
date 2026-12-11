---
name: figure-forge
description: 投稿级图表生产规范。当用户要求把分析结果画成论文/投稿用图、按期刊规格调整图（尺寸/分辨率/字体）、或把探索性草稿图升级为投稿质量时使用；只是看数据、找规律的探索图归 data-eda，机理图、流程图、图形摘要等示意图归 schematic-forge。先立一句话论点契约，再按数据形态选图型、按期刊规格出图。全部图由可复现脚本生成，禁止手工改图。
outputs: [figures/]
provides: [figure-forge]
---

# 投稿级图表生产（figure-forge）

本技能规定「数据 → 可复现脚本 → 投稿规格图表」的生产规范：先立论点再选图型，把图画到目标期刊能收的规格。规则分两层：数据忠实类是 correctness，不可被风格理由推翻；其余是风格默认，用户可显式覆盖。

## 何时使用

- 用户要求把 results/analysis 的数字画成论文用图，或把 EDA 草稿图升级为投稿质量
- 用户给出目标期刊/会议的图表要求，要求逐条适配
- 科研论文/毕业论文流水线中「结果分析」「实验与结果」步骤的出图环节
- 综述流水线（大纲「重绘 图N」）中基于已核验文献抽取表（`notes/extraction.md`）的跨文献重绘综合图（Meta-analysis Plot：跨电流活性散点、亚结构/方法斜率分布、器件对标、活性—稳定性气泡图等）
- 示意图/机制图/图形摘要不在本技能射程，交给 schematic-forge 技能（图纸出可编辑 PPTX / SVG）；本技能的图要和示意图拼成组图时也在那边拼

## 操作规范

### 1. 画图先立约 + 继承课题组风格（每张图动手前）

- 先写一句话论点（这张图要让读者相信什么）；写不出就停下来问/报，不动笔；
- 每个 panel 对应一个论证问题；重复旁证的 panel 删掉或合并；
- 能用一句话说清的数据（1-2 个数字）不画图；简单排名优先考虑表格；
- 按科学论点规划图，不按来源表格一表一图；
- **第一张图就沿用课题组风格（防返工）**：动手前先查 `figures/style-profile.json` 与 `figures/group-style.mplstyle`。如果还没有，先读项目里已有的论文图（SVG / PDF / PNG），跑随包 `scripts/style_profile.py <参考图或目录> --out figures/style-profile.json --mplstyle figures/group-style.mplstyle` 提取边框（全框/去上右）、刻度朝向、字体字号、线宽、系列配色和面板字母写法，请用户确认一次（没有参考图时可选内置顶刊预设 `--preset nature-reviews`）；确认后本项目每张数据图直接 `plt.style.use("figures/group-style.mplstyle")` 沿用。用户手调完某张满意的成品图后，可跑 `scripts/style_profile.py <成品图> --update figures/style-profile.json --mplstyle figures/group-style.mplstyle` 回写更新风格卡。

### 2. 数字出处先行、科学判断必问与冲突必报（correctness）

- 画图用的数据必须来自项目内已核验的结果或抽取文件（`results/summary.md`、`analysis/`、产物目录，或综述的 `notes/extraction.md`），脚本从文件读数，**不把数字手抄进代码**，更不得为美观调整数据；
- **涉及科学判断的停下来问，机械排版不问**：剔除哪些数据点、拟合区间怎么取、基线扣除与归一化口径、分段或状态标签怎么定义，由人拍板，并用 `fig_evidence.py record --decision "主题|结论|理由|拍板人"` 记入证据包；字号、对齐、栏宽、导出格式这类机械工作由脚本按风格卡和期刊规格自动处理；
- **原始数据与稿件说法冲突时主动报告**：原始文件里的样品名、工程名、测试条件、充放电顺序/阶段与稿件叙述对不上时，立刻停下来报给用户核实，绝不悄悄改名硬套；
- 综述跨文献重绘综合图：每一个数据点都必须取自 `notes/extraction.md`（或精读笔记已核验的原表行），同步输出配对 `figures/<图名>.csv` 留痕（每行含 `bibKey`、体系/材料、指标数值与单位、测试条件如电解液/载量/温度、原文位置页码/表号/图号）；测试条件不可比时用分面、空心/实心标记或子图区分并在图注写明，不跨条件混算排名；图注写 `Data compiled from [@键1; @键2; ...]`（无需转载许可）；
- 数据文件缺失时停止并说明，不虚构示例数据冒充结果；
- 摘要统计量与 CI 定义以 stats-check 记录为准，图中误差棒定义与正文一致；
- 任何数据排除都记录前后条数、规则、原因；被排除的行要么消失，要么空心/斜纹标记并在图例点名，绝不进汇总统计；
- 配对设计画配对差值，不只叠边际分布；大点云用 hexbin 或带声明规则的聚合，不为好画减数据。

### 3. 选图型（数据形态 → 图型）

- 时序 → 折线；N 方法 × M 基准 → 分组柱；单指标多方法排名 → 横向条；两连续变量 → 散点；方阵 → 热图（≤200 格逐格印数）；占比 → 堆叠条（避免饼图）；
- 分布对比按 n：小 n 抖动散点+中位线，大 n box/violin，均值即信息时 bar+原始点；
- 反模式三条：对数轴禁实心柱（用点+中位线）；空槽标 n.d./—，不得看似 0；误差棒与原始点叠加二选一。
- **常见误用默认改画**（不停下来问）：每组 n < 10 画均值柱 → 箱线 / 抖动点；双 Y 轴暗示相关 → 拆成上下两块或标准化；柱状图 Y 轴不从 0 起 → 改点图或从 0 起；分类变量连折线 → 点或柱；连续色阶无色标 → 补色标；rainbow / jet → viridis / RdBu_r；饼图、装饰性 3D → 横向条；显著性星号不写检验与校正 → 在图注写清或去掉；图例用程序变量名 → 改成人话。交付时写明换了什么、为什么；用户明说要原样才照画，并在 `figures/README.md` 记一句。

### 4. 期刊规格适配

目标期刊有图表要求（作者指南）时逐条核对；无明确要求时按通用投稿规格：

- **物理尺寸**：单栏图宽约 8-9 cm、双栏约 17-18 cm，按目标版式设 figsize，不靠缩放凑；
- **分辨率**：位图元素 ≥ 300 dpi（照片/热图类 600 dpi 更稳）；
- **字体字号**：成稿字号下限 5 pt、常规 7-9 pt，全图统一字族；**文字默认可编辑**：脚本开头固定 `plt.rcParams['svg.fonttype'] = 'none'`（SVG 里是真文字，Illustrator / PPT 里能改）、`plt.rcParams['pdf.fonttype'] = 42`（PDF 嵌 TrueType，不用 Type 3）；中文用本机有的中文字体（`font.sans-serif` 里放 Arial 之后再放 PingFang SC / Microsoft YaHei / Source Han Sans SC），负号设 `axes.unicode_minus = False` 防方框；
- **线宽与标记**：坐标轴/数据线 ≥ 0.5 pt，标记点在成稿尺寸下可分辨；对数轴（`set_xscale("log")` / `set_yscale("log")`）跨度不到两个数量级时，matplotlib 默认会画出 `2×10⁻¹`、`3×10⁻¹` 等次刻度文字并在窄栏图里互相压住，显式加 `from matplotlib.ticker import NullFormatter` + `ax.xaxis.set_minor_formatter(NullFormatter())`（Y 轴同理），必要时用 `set_xticks` 给干净主刻度；`savefig` 默认带 `bbox_inches="tight"`（或 `constrained_layout=True`）防小尺寸下边缘轴标题被裁；
- **格式**：主交付写入 `figures/` 的 SVG 或 PNG（要进 git，下一步初稿才能读到）；投稿用 PDF/EPS 副本写入本工作区 `output/figures/`（`*.pdf` 被 git 忽略，评审合并后自动进项目根同名目录）。含连续色调的位图部分用 PNG；不存 JPEG。组会 / 答辩要放进 PPT 时，装了 schematic-forge 技能就用它的 `render_figure.py --wrap figures/<图>.svg`（PPTX 里挂 SVG 原件、图注是文本框）；
- **高频规格速查**：Nature 系单栏 89 mm/双栏 183 mm/高 ≤170 mm、面板字母 8 pt 粗体小写；ML 会议 ICML 3.25/6.75 in、NeurIPS/ICLR 5.5 in。速查与目标期刊当年作者指南冲突时，以指南为准。

### 5. 可读性与一致性

- 配色色盲友好（避免红绿对比，可用 Okabe-Ito 调色板）；黑白打印下仍可区分（辅以线型/标记差异）；
- 坐标轴标物理量与单位；图例不遮数据；投稿场景标注用英文；数值有效数字与正文表格一致；
- **颜色 threading**：同一实体（方法/条件）在全图所有 panel 同色；红绿只作涨跌方向注释，不作系列身份色；
- **hero 原则**：本文方法/主结果视觉显著（饱和色/粗线），基线退为灰；多 panel 图一主多从，不做等大阵列；
- **论断式标题**：默认进图注不进图内；图注中的论断必须对每行数据成立，否则加限定语（"3/4 基准上"）或降级为描述；
- 图注自含：n=、误差棒定义、排除理由写进图注，不堆在图上；专有名词保持原始大小写（XGBoost 等），禁自动 title-case。

### 6. 脚本与文件组织

- 出图脚本放 `figures/`（或 `analysis/figures/`），一图一函数，设 `main()` 入口，从 `main` 重跑产出相同图片；
- 路径集中为模块顶部常量；风格参数（字号/配色/线宽）集中定义，全部图共享；
- 输出文件命名与正文引用一一对应（如 `fig2-ablation.pdf`）；临时中间稿可清理；已接受/发布图按版本留存，新版本不静默覆盖旧证据；
- 输出文件名与 TASK.md/提货单登记的引用名逐一对账，对不上即报。

### 7. 图证据包、源数据表与合规核验（固定脚本，结果进 Mesa 评审页的核验清单）

- **自动登记每张图的完整证据包**（出图完即跑 `scripts/fig_evidence.py record`，写入 `figures/manifest.json`）：除主图、脚本与参数外，一并自动记下**原始输入文件与 SHA-256 指纹**（`--input`）、**关键科学参数**（`--param` / `--params-json`）、**人工科学决策**（`--decision`）、**逐面板像素来源分类**（`--panel`，分为 `data` / `photo` / `reprint` / `schematic` / `ai_generated`；实拍/显微类只许记录整体对比度、缩放与裁剪，严禁局部抹除/修图/生成式 AI 改动）、**输出文件哈希**（`output_hashes`）与**软件/依赖版本**。
- **人改过的图不被静默覆盖**：一旦用户在 Illustrator / Origin / PPT 里手工修改了已登记的输出图，`fig_check.py` 比对 `output_hashes` 会自动跳过重建并标注「待你判断」，绝不覆盖用户改稿；只有用户明确要求推倒重来时才加 `--force-rebuild`。
- **一键导出期刊 Source Data Excel（兼顾 Mac → Origin 交接）**：每张数据图用 `scripts/fig_evidence.py source-data --figure "Figure N" --out figures/source-data/figN-source-data.xlsx --panel "FigNa=..." --file figures/figN.svg` 按「一图一文件、每面板一页」导出源数据表（带 `README_Metadata` 溯源页并自动回写 manifest）；macOS 用户需要把数据带到 Windows Origin 里继续调图时，再加 `--origin-pack output/origin-pack/figN` 同步产出带 Origin 三行表头（Long Name / Units / Comments）的 UTF-8-BOM CSV 与课题组风格参数包。
- **画后自检与重建核验**：
  1. 先跑 `scripts/fig_lint.py --root <工作目录>`（查缺字、文字出界或互压、字号低于 5 pt、SVG 转曲、JPEG，出灰度预览），结果写 `.ccode/checks/fig-lint.jsonl`；
  2. 再跑 `scripts/fig_check.py --root <工作目录> --coverage`（逐张重跑未手改的脚本、核对原始数据指纹与面板像素分类、检查 Source Data 存在性与稿件未登记图），结果写 `.ccode/checks/fig-check.jsonl`；
  3. 投稿前跑 `scripts/fig_integrity.py --root <工作目录>`（本地防手滑初筛：查稿件重复引用、逐字节重复、明显旋转/翻转/裁切复用，结果写 `.ccode/checks/fig-integrity.jsonl`；本初筛不可替代 Proofig / ImageTwin 等专业图像取证工具）。
- **从操作记录自动汇总合规声明草稿**：跑 `scripts/fig_evidence.py disclose --root <工作目录> --out submission/figure-disclosures.md`（或在 Mesa 项目设置「研究记录」直接导出 AI 使用声明草稿 / 复现包 / 研究过程报告），由已留存的图表证据与运行记录自动汇总方法段绘图说明、代码与源数据可用性声明以及逐图 AI 使用事实清单，不靠事后回忆。

## 交付前复查（两层）

- **机械层**：`fig_lint.py` 无拦下（文本不重叠、不出图框、字号达标、无缺字、SVG 未转曲），不通过则修到通过；
- **感知层**：agent 读图不可靠，导出最终物理尺寸 PNG 供人工过目；复查结论逐图写进 `figures/README.md` 并在每图标题下直接嵌入相对路径预览图（`![Figure N](figN.png)`），视觉项标注「待人工确认」，不假装已目验。

## 完成标准

每张图可由脚本一键重出；规格符合目标期刊要求（或通用规格）；机械层检查全过，感知层已提交人工评审；数据未经任何手工改动。

- 写作约定：不使用彩色 emoji；强调标记用「注意：」或单色 ⚠（U+26A0 U+FE0E）。

---

理念参考：figure-style/figure-composer（Anthropic Claude Science，Apache-2.0，经 TTTPOB 提取镜像与 wanshuiyin 转述交叉验证）、Yuan1z0825/nature-skills（Apache-2.0）、Orchestra-Research/AI-Research-SKILLs（MIT）、caylent/tufte-data-viz（MIT）；内容为按 Ccode 科研工作流重写。

## 证据与版本约束

一句话论点只能总结已验收证据，不是先定故事再挑数据。描述性/探索图可直接说明现象和不确定性，无需强凑正向结论。图表须能追溯到数据/规则/代码版本与生成命令，正文、误差、样本单位、颜色和轴范围不夸大差异；最优值不等于显著或重要。上游数据/分析改变后重生成并核验，禁止复用失效图。
