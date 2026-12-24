# 用出图模型画无字底图或图标

只在两种情形用：不正式投稿（组会 / 海报 / 科普概念稿），或用户核实过目标期刊允许、图纸顶层写了 `"ai_policy_confirmed": true`。模型只画无字的像素，文字、箭头、坐标轴一律由图纸画。

## 主视觉底图

- 生成提示词：`python3 scripts/asset_sheet.py hero --subject "English 2.5D description of catalyst interface, lattice step, adsorbed molecules, electron cloud glow..." --palette nature-reviews > figures/<图名>/assets/hero.prompt.txt`
- 调生图工具：`"$MESA_IMAGE_TOOL" image --prompt-file figures/<图名>/assets/hero.prompt.txt --size 1536x1024 --resolution 2k --out figures/<图名>/assets/hero.png`
- 叠归一化坐标网格读点：`python3 scripts/asset_sheet.py grid figures/<图名>/assets/hero.png --out figures/<图名>/assets/hero-grid.jpg`，**用看图工具打开 `hero-grid.jpg` 读出各原子/界面/气泡位点的 `(nx, ny)` 坐标**，填进 `hero_panel.anchors`，并在 `hero_panel.source` 记录模型与 `prompt_file`。

## 一次出齐多枚小图标

`python3 scripts/asset_sheet.py prompt --names "a,b" --subjects "English description,…" > figures/<图名>/assets/sheet.prompt.txt` →
`"$MESA_IMAGE_TOOL" image --prompt-file figures/<图名>/assets/sheet.prompt.txt --size 1536x1024 --resolution 2k --out figures/<图名>/assets/sheet.png` →
`python3 scripts/asset_sheet.py split figures/<图名>/assets/sheet.png --grid 2x1 --names "a,b" --out-dir figures/<图名>/assets --model <实际模型>`。

切不干净脚本会 fail-closed 退出 3，按提示重出或写 `--boxes`。绝不画冒充真实实验数据的显微照片、谱图或电泳条带。

用户想先看风格时，可以出 1–2 张「效果参考图」，说明「只看风格，字不算数」，不当成品交付。
