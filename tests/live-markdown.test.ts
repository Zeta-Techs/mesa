import assert from "node:assert/strict";
import test from "node:test";
import {
  completeStreamingMarkdown,
  splitPendingDisplayMath,
  splitStreamingMarkdownBlocks,
  streamingMarkdownBlockKeys,
  unsyncedMarkdownTail,
} from "../src/live-markdown.ts";

test("splitStreamingMarkdownBlocks：按空行拆成顶层块，不拆围栏代码与块级公式", () => {
  const md = [
    "## 结论",
    "",
    "第一段内容。",
    "",
    "```python",
    "def f(x):",
    "",
    "    return x + 1",
    "```",
    "",
    "$$",
    "E = mc^2",
    "",
    "a + b = c",
    "$$",
    "",
    "末尾段",
  ].join("\n");

  const blocks = splitStreamingMarkdownBlocks(md);
  assert.deepEqual(blocks, [
    "## 结论",
    "第一段内容。",
    "```python\ndef f(x):\n\n    return x + 1\n```",
    "$$\nE = mc^2\n\na + b = c\n$$",
    "末尾段",
  ]);
});

test("splitStreamingMarkdownBlocks：流式追加末尾块时，已完成块字符串保持完全不变", () => {
  const step1 = splitStreamingMarkdownBlocks("## 标题\n\n第一段\n\n第二段前");
  const step2 = splitStreamingMarkdownBlocks("## 标题\n\n第一段\n\n第二段前半句接着写");
  assert.equal(step1[0], step2[0]);
  assert.equal(step1[1], step2[1]);
  assert.notEqual(step1[2], step2[2]);
});

test("completeStreamingMarkdown：未闭合围栏代码自动闭合，且剥掉末尾半截闭合反引号", () => {
  assert.equal(
    completeStreamingMarkdown("```ts\nconst x = 1;"),
    "```ts\nconst x = 1;\n```",
  );
  assert.equal(
    completeStreamingMarkdown("```ts\nconst x = 1;\n``"),
    "```ts\nconst x = 1;\n```",
  );
  // 围栏代码内部不触碰 ** 或 `
  assert.equal(
    completeStreamingMarkdown("```py\n# **not bold"),
    "```py\n# **not bold\n```",
  );
  // 已闭合围栏保持原样
  assert.equal(
    completeStreamingMarkdown("```ts\nconst x = 1;\n```"),
    "```ts\nconst x = 1;\n```",
  );
});

test("completeStreamingMarkdown：行内粗体 / 删除线 / 斜体 / 行内代码自动闭合，下划线标识符不误变斜体", () => {
  assert.equal(completeStreamingMarkdown("这是 **重点内容"), "这是 **重点内容**");
  assert.equal(completeStreamingMarkdown("这是 **重点内容*"), "这是 **重点内容**");
  assert.equal(completeStreamingMarkdown("这是 ~~删除内容"), "这是 ~~删除内容~~");
  assert.equal(completeStreamingMarkdown("这是 ~~删除内容~"), "这是 ~~删除内容~~");
  assert.equal(completeStreamingMarkdown("这是 *强调"), "这是 *强调*");
  assert.equal(completeStreamingMarkdown("调用 `npm run test"), "调用 `npm run test`");
  // 裸起手符暂不闪出来
  assert.equal(completeStreamingMarkdown("这是 **"), "这是 ");
  assert.equal(completeStreamingMarkdown("调用 `"), "调用 ");
  assert.equal(completeStreamingMarkdown("## "), "");
  // 列表项 `* ` 不当斜体起手
  assert.equal(completeStreamingMarkdown("* 第一条内容"), "* 第一条内容");
  // 下划线标识符不补闭合，避免 snake_case 闪烁
  assert.equal(completeStreamingMarkdown("变量 foo_bar_"), "变量 foo_bar_");
  // 水平分割线 *** 不被改坏，行尾裸 *** 先收掉
  assert.equal(completeStreamingMarkdown("***"), "***");
  assert.equal(completeStreamingMarkdown("这是 ***"), "这是 ");
  // 货币 $100 不触发公式态，同行后面的 ** 仍正常补齐
  assert.equal(completeStreamingMarkdown("预算 $100 左右，**重点内容"), "预算 $100 左右，**重点内容**");
});

test("completeStreamingMarkdown：末尾未闭合链接与图片不露出半截 URL，行内代码内不误改", () => {
  assert.equal(completeStreamingMarkdown("见 [设计文档](https://exam"), "见 设计文档");
  assert.equal(completeStreamingMarkdown("图 ![结果图](./fig/a"), "图 结果图");
  assert.equal(completeStreamingMarkdown("示例 `[a](b` 保留"), "示例 `[a](b` 保留");
});

test("unsyncedMarkdownTail：未落盘时保留开头裸围栏；部分落盘时连带保留紧挨未落盘正文前的围栏起手行", () => {
  const codeOnly = ["```", "const a = 1;", "```"];
  assert.deepEqual(unsyncedMarkdownTail(codeOnly, ""), codeOnly);

  const mixed = [
    "这是一段已经落盘到会话文件里的说明正文。",
    "",
    "```",
    "console.log('streaming');",
  ];
  assert.deepEqual(
    unsyncedMarkdownTail(mixed, "这是一段已经落盘到会话文件里的说明正文。"),
    ["```", "console.log('streaming');"],
  );
});

test("unsyncedMarkdownTail：按顺序前缀消费，工具后新段落即使复用前段重复行也不再被整块吞掉", () => {
  const synced = "先检查一下配置文件。\nconst result = runCheck();";
  const live = [
    "先检查一下配置文件。",
    "const result = runCheck();",
    "",
    "工具执行完成后，新的结论如下：",
    "const result = runCheck();",
    "全部检查通过。",
  ];
  assert.deepEqual(unsyncedMarkdownTail(live, synced), [
    "工具执行完成后，新的结论如下：",
    "const result = runCheck();",
    "全部检查通过。",
  ]);

  // 已落盘正好切在带语言标签的围栏代码中间：补回原语言起手行
  const codeLive = ["```python", "x = 1", "y = 2", "```"];
  assert.deepEqual(unsyncedMarkdownTail(codeLive, "```python\nx = 1"), ["```python", "y = 2", "```"]);
});

test("streamingMarkdownBlockKeys：前段落盘裁头后，剩余已冻结块保持相同 key", () => {
  const full = streamingMarkdownBlockKeys(["## 第一节", "第二段说明", "第三段结论"]);
  const trimmed = streamingMarkdownBlockKeys(["第二段说明", "第三段结论"]);
  assert.equal(trimmed[0], full[1]);
  assert.equal(trimmed[1], full[2]);
  // 相同内容的两个块各自带序号不冲突
  const dup = streamingMarkdownBlockKeys(["---", "---"]);
  assert.notEqual(dup[0], dup[1]);
});

test("completeStreamingMarkdown：块级公式安全闭合与半截 GFM 表格分隔行补全", () => {
  // 裸 $$ 起手行先隐藏；非空且花括号配平自动闭合；未闭合花括号保持原文不炸 KaTeX
  assert.equal(completeStreamingMarkdown("$$"), "");
  assert.equal(completeStreamingMarkdown("$$\nE = mc^2"), "$$\nE = mc^2\n$$");
  assert.equal(completeStreamingMarkdown("$$\nE = mc^2\n$"), "$$\nE = mc^2\n$$");
  assert.equal(completeStreamingMarkdown("$$\n\\frac{a"), "$$\n\\frac{a");
  assert.equal(completeStreamingMarkdown("\\[\n\\alpha + \\beta"), "\\[\n\\alpha + \\beta\n\\]");
  // 半截 GFM 表格分隔行按表头列数补齐并保留对齐标记
  assert.equal(
    completeStreamingMarkdown("| 模型 | 得分 |\n| --"),
    "| 模型 | 得分 |\n| --- | --- |",
  );
  assert.equal(
    completeStreamingMarkdown("| 模型 | 得分 | 备注 |\n| :--- | ---: |"),
    "| 模型 | 得分 | 备注 |\n| :--- | ---: | --- |",
  );
  // 普通正文后的水平分割线 --- 不误认成表格
  assert.equal(completeStreamingMarkdown("普通段落\n---"), "普通段落\n---");
});

test("completeStreamingMarkdown：表格正文新行绝不误补成假分隔行，裸 `|` 暂藏防空行闪烁", () => {
  const tableHeadAndRow = "| 特性 | HTTP/1.1 | HTTP/2 |\n| --- | --- | --- |\n| 多路复用 | 不支持 | 支持 |";
  // 第 4 行刚吐出 `|` 或 `| `：暂藏，绝不变成 `| --- | --- | --- |`
  assert.equal(completeStreamingMarkdown(`${tableHeadAndRow}\n|`), tableHeadAndRow);
  assert.equal(completeStreamingMarkdown(`${tableHeadAndRow}\n|   `), tableHeadAndRow);
  // 第 4 行以 `| -` 开头（如单元格值 `-`）：也不误当表头分隔行补全
  assert.equal(
    completeStreamingMarkdown(`${tableHeadAndRow}\n| -`),
    `${tableHeadAndRow}\n| -`,
  );
  // 正常正文行正常保留并补全行内粗体
  assert.equal(
    completeStreamingMarkdown(`${tableHeadAndRow}\n| 传输层 | **TCP`),
    `${tableHeadAndRow}\n| 传输层 | **TCP**`,
  );
});

test("splitPendingDisplayMath：捕获多行与单行未闭合块级公式，已闭合或围栏内返回 null", () => {
  assert.deepEqual(splitPendingDisplayMath("正态分布：\n$$\nf(x) = \\frac{1}{\\sigma"), {
    before: "正态分布：",
    tex: "f(x) = \\frac{1}{\\sigma",
    open: "$$",
  });
  assert.deepEqual(splitPendingDisplayMath("$$\nE = mc^2\n$"), {
    before: "",
    tex: "E = mc^2",
    open: "$$",
  });
  assert.deepEqual(splitPendingDisplayMath("$$ f(x) = \\frac{1}{\\sigma"), {
    before: "",
    tex: "f(x) = \\frac{1}{\\sigma",
    open: "$$",
  });
  assert.deepEqual(splitPendingDisplayMath("说明：\n\\[ \\alpha + \\beta"), {
    before: "说明：",
    tex: "\\alpha + \\beta",
    open: "\\[",
  });
  // 已闭合（多行/单行）或围栏代码内返回 null
  assert.equal(splitPendingDisplayMath("$$\nE = mc^2\n$$"), null);
  assert.equal(splitPendingDisplayMath("$$E = mc^2$$"), null);
  assert.equal(splitPendingDisplayMath("```tex\n$$\nE = mc^2"), null);
});

test("splitStreamingMarkdownBlocks：无空行紧邻的块级公式闭合后立即独立冻结", () => {
  const md = "说明如下：\n$$\nE = mc^2\n$$\n紧接下一段";
  assert.deepEqual(splitStreamingMarkdownBlocks(md), [
    "说明如下：",
    "$$\nE = mc^2\n$$",
    "紧接下一段",
  ]);
});
