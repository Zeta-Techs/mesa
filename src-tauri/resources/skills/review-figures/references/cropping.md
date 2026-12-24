# 裁图

```bash
python3 scripts/extract_figure.py --pdf <PDF> --fig 3 --out figures/src/<键>-fig3.png
python3 scripts/extract_figure.py --pdf <PDF> --fig 2 --panel f --out figures/src/<键>-fig2f.png
python3 scripts/extract_figure.py --pdf <PDF> --fig 2 --grid --out artifacts/<键>-fig2-grid.jpg
python3 scripts/extract_figure.py --pdf <PDF> --fig 2 --box 0.505,0,1,0.49 --erase 0,0,0.11,0.1 --label "Fig. 2(b)" --out figures/src/<键>-fig2b.png
python3 scripts/contact_sheet.py --out artifacts/check-fig3.jpg figures/src/<键1>-fig2b.png figures/src/<键2>-fig3a.png
```

## 看图只看小图

图每读一次都留在对话里，原尺寸看上二三十张，后面每句话都要等几分钟。所以：

- 坐标预览写成 `.jpg`（脚本已缩小，坐标是比例，不影响读数）；裁完的块用 `contact_sheet.py` 合成一张联系表一次看完，重裁的只再看那几块。
- 题注和页码先从 PDF 文字里查，不靠翻整页图。看过的坐标写进 README，不反复打开。
- 预览和联系表放 `artifacts/`，不进 `figures/`；裁切和成品一律用原图。

## 顺序

1. `--panel c`：按白缝切开、按行数第几块。子图贴着切不开时退出码 6。切出来也要看一眼是不是那一块，排版不规整时顺序和字母对不上。
2. 切不开或切错：`--grid` 出带 0–1 坐标格的预览，读出左上、右下坐标，用 `--box x0,y0,x1,y1` 裁。裁完看联系表：带进邻块、截掉自己的轴标题，就微调再裁。
3. 去字母：`--erase` 抹白这一块里的 `(b)`（相对坐标，超过 4% 面积会拒绝；邻块字母的残边可再给一个）。先放大看清范围，别抹到刻度和框线。
4. 题注认不出（退出码 5 矢量图、3 没有文字层）：`--page <页码> --grid` 看整页，再 `--box` 框。
5. 坐标读不准、反复裁不干净：去掉这一块，不把整张塞进来。

## 脚本会查你的框

`--box` 的四边先挪到最近的空白缝，打印「实际裁框」，记进 README。

- 退出码 7：边还切在曲线或文字上（墨迹超过 0.08）。回 `--grid` 重读；两三次还是 7 就去掉。
- 分界缝很窄、自动挪边带进了邻块：看清坐标后加 `--no-snap`。墨迹 0.08–0.20 会出图并警告，必须在联系表里看四边；超过 0.20 仍拒绝。
- **不为了过检查把框缩到子图中间**，那是半块图。

其他退出码：4 = 图像接近整页；3 = 没找到题注。题注只认单独成行、以 `Figure n` / `Fig. n` / `图 n` 开头的那一行，正文里的「Figure n shows」不算。缺 PyMuPDF 会提示安装，装好再裁，不假装裁过。

## 你看不了图时

模型只拿到图的地址、或经第三方工具转述，读出的坐标不可信：只用 `--panel`，切不开的块去掉，并在 README 写明。
