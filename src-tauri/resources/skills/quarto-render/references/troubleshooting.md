# 渲染排错

## 装依赖

装完一个验一个：

1. **quarto**：只认 `quarto check` 逐项通过。`brew install quarto` 退出码 0 也可能没装上（要 sudo）；conda-forge 的包在 Apple 芯片上可能不全。改用 GitHub Release 的 `quarto-<版本>-macos.tar.gz` 解压到用户目录，把 `bin` 加进 PATH。
2. **pandoc**：quarto 自带；单独缺时 `brew install pandoc`。
3. **PDF 引擎**：`quarto install tinytex`；不行再引导装 TeX Live / MacTeX。

## 报错对照

| 现象 | 原因和处理 |
|---|---|
| YAML 解析失败 | 改源稿的 YAML 头 |
| `quarto check` / `render` 报 `Failed to spawn … Invalid handle` | Codex 的 Windows 沙箱不让 Quarto 起子进程。跑 `render_without_quarto.py`；它不执行代码块，稿件里有要运行的代码时请人在 Mesa 里点渲染脚本 |
| `File 'xxx.sty' not found` | `tlmgr install xxx`，或让 tinytex 自动补 |
| CPU 很高、`.log` 0 字节、没有安装输出 | lualatex 在扫字体。超过 3 分钟无日志就停掉，YAML 设 `pdf-engine: xelatex`。Quarto 见到 Mg²⁺ 这类字符会自己改用 lualatex |
| 首次渲 PDF 几分钟没动静，但有 `updating tlmgr` / `installing …` | 在装宏包，不要中断，之后只要几秒 |
| 中文方块或乱码 | `fc-list :lang=zh family` 查本机字体，设 `mainfont` / `CJKmainfont`；靠设字体，不靠换引擎 |
| 英文题名缺字 | 引文库标题和作者里的 U+2010 / U+2011 换成 `-`，重渲后缺字要为 0 |
| 正文化学式成空方块 | 没走 `references.lua` 过滤器，重跑字体脚本 |
| `citation polymer not found` | 材料名里的 `@` 没写成 `\@` |
| 显示 `Figure Figure 1` | 交叉引用前多写了 Figure / Table |
| xelatex 跑满 9 轮 | 图注里有 Ω、α 等希腊字母，标签每轮都判「可能已变」。YAML 的 `include-in-header` 缺 `\@testdef` 那段就重跑字体脚本，不删字母。有这段仍跑满，查 PDF 有没有 `??`，没有就记入说明 |
| 成品在 `manuscript/output/` | `--output-dir` 少了 `../` |
| 成品在 `output/manuscript/` | 项目根有 `_quarto.yml` |
| 成品在工作区根 | 加了 `--output` |

位置不对的，改命令重渲，再把落错的成品和脚手架目录清掉，不手动搬来充数。

## PDF 文字层坏字符

`check_pdf_text.py` 报 U+037E（分号变成希腊问号）、缺字或私有区字符时：xelatex 的 `include-in-header` 要有

```latex
\ifdefined\XeTeXgenerateactualtext\XeTeXgenerateactualtext=1\fi
```

`manuscript_font.py` 会写这一行，旧稿重跑一次；补上后重渲再查，为 0 才算过。

## 要更多信息

`quarto render --verbose` 看过程；YAML 写 `keep-tex: true` 留中间 `.tex`（它不是命令行参数）；`--keep-md` 看中间 markdown。
