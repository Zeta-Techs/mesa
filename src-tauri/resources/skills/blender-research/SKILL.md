---
name: blender-research
description: 用户明确需要科研结构、装置或机制三维示意、或正式期刊投稿 / 基金标书需零生成式 AI 像素三维主视觉底图与成套素材时使用 Blender。两套着色管线（平涂描边、工作室质感）、9 类科研构件，自动导出像素锚点供 schematic-forge 叠加标注，也能成批出原子模型、介尺度与测量装置素材。不替代统计图，不生成伪实验图，不对重要个人工程操作。
outputs: [analysis/build_scene.py, figures/blender-manifest.json]
provides: [blender-research]
---

# 科研 Blender 示意（blender-research）

交付**零 AI 像素、透明底、不带文字**的三维图，加上能重建它的脚本与参数。文字、引出线、箭头留给 `schematic-forge` 用矢量叠加。

> `python3` 指本机 Python 3，**Windows 上改用 `python`**。脚本在本技能目录的 `scripts/` 下。

用到时再读：

| 要做什么 | 读哪份 |
|---|---|
| 选渲染风格、查构件和它们的锚点名 | `references/pipelines-and-parts.md` |
| 自己写或改建模、着色脚本 | `references/scripting-pitfalls.md` |
| 一次出很多件素材（原子模型、介孔、测量几何、线条图标） | `references/batch-assets.md` |

## 动手前

- 弄清图要说明什么、结构和尺寸从哪来、单位、比例、素材许可，哪些部分只是示意。
- 没有真实尺寸就写「非按比例」（`units: "NONE"`）；没有原子坐标或网格，不凭看着合理去编分子或仿真结构。复杂结构要专用脚本，并请懂这个领域的人核对。
- **一律后台无头运行**，带上 `--background --factory-startup --offline-mode --python-exit-code 1`，不接管用户开着的场景。Blender MCP 只在用户明确同意交互调整时用（它执行模型写的代码，没有沙箱）；连不上 `localhost:9876` 就直接改用无头命令行，不反复重试。

## 做一张图

1. **搭场景**：从随包 `scripts/build_scene.py`（配 `scene_illus.py`、`apparatus_kit.py`）开始，复制到项目 `analysis/`，写参数 JSON。必含 `kind="schematic"`、`units`（`METRIC` / `IMPERIAL` / `NONE`）、`provenance`、`limitations`，以及单场景的 `objects` 或多图共用部件的 `assets` 数组（每件各出 `<name>.png`、`<name>.png.json`、`<name>.blend`）。
2. **选风格**：`style: "illustration"`（平涂描边，清楚优先，默认）或 `"editorial-pbr"`（工作室质感，适合综述主图）。同一篇的图用同一种。
3. **验参数**：`python3 analysis/build_scene.py --params scene.json --validate`。这只查参数结构，不表示科学内容对。
4. **渲染**：`--params scene.json --blender <绝对路径> --output <新的工作区产物目录>`，后台跑，不覆盖旧目录。审稿用 32–64 采样，定稿 128 以上。
5. **看图**：在白底上看（透明 PNG 在不少查看器里是黑底，会误判颜色和阴影）。查主体有没有被裁、结构和角度对不对、关键部位看不看得见；`blender-manifest.json` 里的空图、裁边（`edge_clipped`）警告要清零。
6. **交给 schematic-forge**：渲染时会在 PNG 旁写 `<图名>.png.json`（各构件和自定义 `anchors` 的归一化坐标）。`figure.json` 的 `hero_panel.src` 指向这张 PNG，连线和 `callout` 就能直接写 `"p-hero@we_tip"`，不用手读坐标。嵌进纯白画布前确认已过 `scene_illus.feather_shadow_edges`，否则边缘会露出浅灰方框。

选能说明关系的视角，不选单纯好看的：测量几何要同时看得见入射束、样品倾角和探测器；六方堆积沿棒轴正交看；内壁镀层用高仰角。

## 交付

- 脚本、冻结的参数、`.blend`、`.png`、`.png.json`、`render.log`、`blender-manifest.json`（来源、单位、版本、哈希、裁切自检、待人工项）。
- 工程和大文件放 `TASK.md` 的产物目录；小成图、锚点文件和 `blender-manifest.json` 放 `figures/` 并登记提货单。
- 请人核对结构、标尺、图注、素材来源，确认标了「示意」且与正文论断一致，再记验收。
- 复跑要能得到同样的参数和几何关系；不同显卡不承诺逐像素一致。没跑成功或没审图，如实记未验证。
