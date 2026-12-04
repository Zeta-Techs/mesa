import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import {
  menuEchoesText,
  menuReadyToConfirm,
  parseKimiEffortPicker,
  parseTuiMenu,
  pickerTargetIndex,
  sameTuiMenu,
} from "../src/tui-menu.ts";

test("认出切换确认菜单：问句、选项、当前高亮", () => {
  const menu = parseTuiMenu([
    "",
    " Switching model mid-conversation may increase cost. Continue?",
    "",
    " ❯ 1. Yes, switch to glm-5.3",
    "   2. No, keep current model",
    "",
    " Enter to confirm · Esc to cancel",
  ]);
  assert.ok(menu);
  assert.equal(menu.question, "Switching model mid-conversation may increase cost. Continue?");
  assert.equal(menu.detail, null);
  assert.deepEqual(menu.options, ["Yes, switch to glm-5.3", "No, keep current model"]);
  assert.equal(menu.selected, 0);
});

test("高亮在中间也能往上挪", () => {
  const menu = parseTuiMenu(["─".repeat(40), "Select effort", "  low", "❯ medium", "  high"]);
  assert.ok(menu);
  assert.equal(menu.selected, 1);
  assert.deepEqual(menu.options, ["low", "medium", "high"]);
});

test("单独一行的输入提示、边框线、普通对话不算菜单", () => {
  assert.equal(parseTuiMenu(["────────", "❯ 帮我看看这个报错", "────────"]), null);
  assert.equal(parseTuiMenu(["这是一段普通回答", "没有选中标记"]), null);
  // 对话记录里回显的命令 + 工具输出续行，不能被当成两项菜单
  assert.equal(parseTuiMenu(["❯ /model sonnet", "  ⎿  Set model to sonnet"]), null);
  assert.equal(parseTuiMenu(["❯ 看看这个", "  ⎿  Read 3 files"]), null);
  // 对话记录里回显的多行提问（Claude 续行缩进两格）：没有序号、提示、边框，不是菜单
  assert.equal(parseTuiMenu(["", "❯ 第一行问题", "  第二行补充", "", "⏺ 好的"]), null);
});

test("同一菜单判等，高亮变了算不同", () => {
  const a = parseTuiMenu(["Q?", "❯ 1. Yes", "  2. No"]);
  const b = parseTuiMenu(["Q?", "  1. Yes", "❯ 2. No"]);
  assert.ok(sameTuiMenu(a, parseTuiMenu(["Q?", "❯ 1. Yes", "  2. No"])));
  assert.equal(sameTuiMenu(a, b), false);
});

test("Claude Code 2.1.292 中途换模型 / 换档的确认菜单（本机 PTY 实录）", () => {
  const screen = [
    "  最后一句话，用来观察流式输出时终端和聊天层谁先显示。",
    "",
    "✻ Sautéed for 7s · done 8:49 PM",
    "▔".repeat(100),
    "   Switch model?",
    "   Your next response will be slower and use more tokens",
    "",
    "   This conversation is cached for the current model. Switching to glm-other means the full",
    "   history gets re-read on your next message.",
    "",
    "   ❯ 1. Yes, switch to glm-other",
    "     2. No, go back",
    "",
  ];
  const menu = parseTuiMenu(screen);
  assert.ok(menu);
  assert.equal(menu.question, "Switch model?");
  assert.match(menu.detail ?? "", /^Your next response will be slower/);
  assert.deepEqual(menu.options, ["Yes, switch to glm-other", "No, go back"]);
  assert.equal(menu.selected, 0);
  // 回显的命令与结果不是菜单
  assert.equal(
    parseTuiMenu([
      "❯ /effort max",
      "  ⎿  Set effort level to max (this session only): Maximum capability with deepest reasoning.",
      "                                                                ◈ max · /effort",
      "─".repeat(100),
      "❯",
      "─".repeat(100),
    ]),
    null,
  );
});

test("Claude Code 完全访问启动警告：按键提示行不算选项（2.1.292 实录，默认高亮在 No）", () => {
  const menu = parseTuiMenu([
    "─".repeat(100),
    "  WARNING: Claude Code running in Bypass Permissions mode",
    "",
    "  In Bypass Permissions mode, Claude Code will not ask for your approval before running potentially",
    "  dangerous commands.",
    "",
    "  ❯ No, exit",
    "    Yes, I accept",
    "",
    "  Enter to confirm · Esc to cancel",
  ]);
  assert.ok(menu);
  assert.equal(menu.question, "WARNING: Claude Code running in Bypass Permissions mode");
  assert.deepEqual(menu.options, ["No, exit", "Yes, I accept"]);
  assert.equal(menu.selected, 0);
  // 紧贴在选项下面也不算
  assert.deepEqual(
    parseTuiMenu(["Q?", "  ❯ No, exit", "    Yes, I accept", "  Enter to confirm · Esc to cancel"])?.options,
    ["No, exit", "Yes, I accept"],
  );
});

// 2026-10-18 聊天层第三期：各家工具审批的 PTY 实录（假 API 回一个「跑命令」工具调用，scripts/e2e-model-routing/chat-capture.py）
test("Claude Code 2.1.292 审批：问句在虚线框下面，折行的长选项并回上一项", () => {
  const menu = parseTuiMenu([
    "⏺ Bash(echo mesa > a.txt)",
    "  ⎿  Waiting…",
    "─".repeat(100),
    " Bash command",
    ' Tip: auto mode handles these prompts for you — choose "switch to auto mode" below',
    " 写一个探针文件",
    "╌".repeat(100),
    " echo mesa > a.txt",
    "╌".repeat(100),
    " Do you want to proceed?",
    " ❯ 1. Yes",
    "   2. Yes, and always allow access to",
    "      /Users/me/project from this project",
    "   3. Yes, and switch to auto mode · auto mode handles these prompts for you",
    "   4. No",
    " Esc to cancel · Tab to amend",
  ]);
  assert.ok(menu);
  assert.equal(menu.question, "Do you want to proceed?");
  assert.equal(menu.detail, "Bash command 写一个探针文件 echo mesa > a.txt", "推广提示不进说明");
  assert.deepEqual(menu.options, [
    "Yes",
    "Yes, and always allow access to /Users/me/project from this project",
    "Yes, and switch to auto mode · auto mode handles these prompts for you",
    "No",
  ]);
  assert.equal(menu.selected, 0);
});

test("Codex 0.163 审批与模型选择器：没有边框，问句只取紧贴选项的那一组", () => {
  const approval = parseTuiMenu([
    "› 跑一下",
    "",
    "",
    "• Running echo mesa > a.txt",
    "",
    "",
    "  Would you like to run the following command?",
    "",
    "  Environment: local",
    "",
    "  Reason: 写个文件，可以吗？",
    "",
    "  $ echo mesa > a.txt",
    "",
    "",
    "› 1. Yes, proceed (y)",
    "  2. Yes, and don't ask again for commands that start with `echo mesa > a.txt` (p)",
    "  3. No, and tell Codex what to do differently (esc)",
    "",
    "  Press enter to confirm or esc to cancel",
  ]);
  assert.ok(approval);
  assert.equal(approval.question, "Would you like to run the following command?", "理由以问号结尾也不抢问句");
  assert.match(approval.detail ?? "", /\$ echo mesa > a\.txt$/);
  assert.equal(approval.options.length, 3);
  const picker = parseTuiMenu([
    "• done",
    "",
    "  Worked for <1s • 01:05",
    "",
    "",
    "  Select Model and Effort",
    "",
    "",
    "› 1. GPT-6.1-Sol    Latest workhorse model for coding and everyday work.",
    "  2. GPT-6-Astra    Frontier intelligence for the most demanding work.",
    "",
    "  enter select · esc back",
  ]);
  assert.equal(picker?.question, "Select Model and Effort");
});

test("Qwen Code 0.25 审批：整屏缩进两格，菜单下面的转圈行不并进最后一项", () => {
  const menu = parseTuiMenu([
    "  > 跑一下",
    "  ? Shell echo mesa > a.txt (写文件) ←",
    "     echo mesa > a.txt",
    "   Allow execution of: 'echo'?",
    "   › 1. Yes, allow once",
    "     2. Always allow run 'echo *' commands in this project",
    "     3. No, suggest changes (esc)",
    "  ⠏ Waiting for user confirmation...",
  ]);
  assert.ok(menu);
  assert.equal(menu.question, "Allow execution of: 'echo'?");
  assert.deepEqual(menu.options, [
    "Yes, allow once",
    "Always allow run 'echo *' commands in this project",
    "No, suggest changes (esc)",
  ]);
});

test("Kimi Code 2.2「▶ 1.」、Gemini 0.64 方框里的「● 1.」、Grok 1.0 单选「2 (●)」都认", () => {
  const kimi = parseTuiMenu([
    " " + "─".repeat(60),
    "   ▶ Run this command?",
    "   cwd: /tmp/work",
    "   $ echo mesa > a.txt",
    "   ▶ 1. Approve once",
    "     2. Approve for this session",
    "     3. Reject",
    "   ↑/↓ select · 1/2/3 choose · ↵ confirm",
  ]);
  assert.equal(kimi?.question, "Run this command?");
  assert.deepEqual(kimi?.options, ["Approve once", "Approve for this session", "Reject"]);

  const gemini = parseTuiMenu([
    `╭${"─".repeat(60)}╮█`,
    `│ ? Shell  echo mesa > a.txt${" ".repeat(34)}│█`,
    `│ ╭${"─".repeat(58)}╮ │█`,
    `│ │ echo mesa > a.txt${" ".repeat(40)}│ │█`,
    `│ ╰${"─".repeat(58)}╯ │█`,
    `│ Allow execution of [Shell]?${" ".repeat(32)}│█`,
    `│ ● 1. Allow once${" ".repeat(44)}│█`,
    `│   2. Allow for this session${" ".repeat(32)}│█`,
    `│   3. No, suggest changes (esc)${" ".repeat(29)}│█`,
    `╰${"─".repeat(60)}╯█`,
  ]);
  assert.ok(gemini);
  assert.equal(gemini.question, "Allow execution of [Shell]?");
  assert.match(gemini.detail ?? "", /echo mesa > a\.txt/, "小框里的命令照收");
  assert.deepEqual(gemini.options, ["Allow once", "Allow for this session", "No, suggest changes (esc)"]);

  const grok = parseTuiMenu([
    "  ┃",
    "  ┃  ›  写一个探针文件",
    "  ┃  │ echo mesa > a.txt",
    "  ┃",
    "  ┃  1 (○) Yes, and don't ask again for anything (always-approve mode)",
    "  ┃  2 (●) Yes, proceed",
    "  ┃  3 (○) No, reject (type to add feedback)",
    "  ┃",
    "  1/3:select  │  Tab:next option  │  Ctrl+c:cancel",
  ]);
  assert.ok(grok);
  assert.equal(grok.selected, 1, "单选的实心圈是当前项");
  assert.deepEqual(grok.options[1], "Yes, proceed");
});

// 2026-10-26 用户 Windows 截图：Claude Code 回复以编号清单开头，「● 1. …」被当成 Gemini 式的选中项，出了一张三项的确认卡，点了一遍遍弹
test("正文行首是 ● 的家（Windows 上的 Claude Code、Kimi）：「● 1. …」开头的回复不是菜单；Gemini 的「● 1.」照认", () => {
  const reply = [
    "  Thought for 9s, searched for 1 pattern, listed 1 directory, ran 1 shell command",
    "",
    "● 1. mesa_probe 目录下有 hello.py 和一个既有的 red.png。",
    "  2. 运行成功，输出了 hello 和当前时间。",
    "  3. 搜索到 \"hello\" 出现在 hello.py 第 3 行。",
  ];
  assert.ok(parseTuiMenu(reply), "不知道是哪家时照旧按通用认法");
  assert.equal(parseTuiMenu(reply, undefined, "claude-code"), null);
  assert.equal(parseTuiMenu(reply, undefined, "kimi"), null);
  // 这两家自己的菜单照认
  assert.deepEqual(parseTuiMenu(["Do you want to proceed?", " ❯ 1. Yes", "   2. No"], undefined, "claude-code")?.options, ["Yes", "No"]);
  assert.deepEqual(
    parseTuiMenu(["   ▶ Run this command?", "   ▶ 1. Approve once", "     2. Reject", "   ↑/↓ select · ↵ confirm"], undefined, "kimi")?.options,
    ["Approve once", "Reject"],
  );
  assert.deepEqual(
    parseTuiMenu(["│ Allow execution of [Shell]?", "│ ● 1. Allow once", "│   2. No, suggest changes (esc)"], undefined, "gemini")?.options,
    ["Allow once", "No, suggest changes (esc)"],
  );
});

test("用户自己发的编号清单回显不是菜单", () => {
  const menu = parseTuiMenu(["› 1. 先读配置", "  2. 再改测试"]);
  assert.ok(menu, "形状上像菜单");
  assert.equal(menuEchoesText(menu, "1. 先读配置\n2. 再改测试"), true);
  assert.equal(menuEchoesText(menu, "随便问问"), false);
});

test("CodeBuddy 2.168 审批：框顶标题「Confirm」，问句取贴着选项的「Are you sure…」，「> 1.」是当前项", () => {
  const box = (t: string) => `│ ${t.padEnd(70)}│`;
  const menu = parseTuiMenu([
    "● REPL · 写一个探针文件",
    `╭${"─".repeat(72)}╮`,
    box("Confirm"),
    box(""),
    box("  REPL"),
    box('  code: "return await Bash({ command: "echo mesa > a.txt" })"'),
    box(""),
    box("Are you sure you want to do this?"),
    box(""),
    box("> 1. Yes"),
    box("  2. Yes, and don't ask again this session (shift + tab)"),
    box("  3. No, and tell CodeBuddy what to do differently (escape)"),
    `╰${"─".repeat(72)}╯`,
  ]);
  assert.ok(menu);
  assert.equal(menu.question, "Are you sure you want to do this?");
  assert.match(menu.detail ?? "", /^Confirm REPL/);
  assert.equal(menu.options.length, 3);
  assert.equal(menu.selected, 0);
});

test("Windows：Grok 单选的选中点画成 •（2026-10-20 ConPTY 抓屏）", () => {
  const menu = parseTuiMenu([
    "  │  >  写一个探针文件",
    "  │  │ echo mesa > mesa_probe.txt",
    "  │",
    "  │  1 (○) Yes, and don't ask again for anything (always-approve mode)",
    "  │  2 (•) Yes, proceed",
    "  │  3 (○) No, reject (type to add feedback)",
    "  │  4 (○) Never allow: echo",
    "  │",
    "  1/4:select  │  Tab:next option  │  ←/→:scope  │  Ctrl+c:cancel",
  ]);
  assert.equal(menu?.selected, 1);
  assert.equal(menu?.options[1], "Yes, proceed");
  assert.equal(menu?.options.length, 4);
});

test("Grok 输入框里排着的多行编号清单像菜单：按刚发的原文排除，终端窄时截断加「…」的行也认（2026-10-21 用户截图）", () => {
  const sent = "在当前目录依次完成，每一步用一句话汇报：\n1. 新建 mesa_probe/hello.py，内容是打印 hello 和当前时间\n2. 列出 mesa_probe 目录";
  const screen = [
    "     ❯ 上一句                                                     9:41 PM",
    "  ╭──────────────────────────────────────────────────────────╮",
    "  │ ❯ 在当前目录依次完成，每一步用一句话汇报：                 │",
    "  │   1. 新建 mesa_probe/hello.py，内容是打印 hello 和当前时…  │",
    "  │   2. 列出 mesa_probe 目录                                  │",
    "  ╰──────────────────────────────────── e2e · always-approve ─╯",
    "  Enter:queue  │  Alt+Enter:newline",
  ];
  const menu = parseTuiMenu(screen)!;
  assert.ok(menu, "这个形状确实会被认成菜单");
  assert.equal(menuEchoesText(menu, sent), true);
  assert.equal(menuEchoesText(menu, "上一句"), false);
});

test("Kimi Code 2.3 选择器：每项下面的灰字说明靠字色和选项分开，不算一项（2026-10-22 /permission 抓屏）", () => {
  const lines = [
    " " + "─".repeat(40),
    "  Select permission mode",
    "  ↑↓ navigate · Enter select · Esc cancel",
    "",
    "     Always Ask ← current",
    "     Auto-read only; everything else needs your approval first.",
    "   ❯ Ask When Needed",
    "     Routine edits and commands run automatically; risky actions, questions, and plans still ask.",
    "     Never Ask",
    "     Never interrupts you; everything runs and is decided automatically.",
    "",
    " " + "─".repeat(40),
  ];
  // 字色：标题 / 选中项 primary，说明与按键提示 textMuted，未选中的选项 text（PTY 实录 4fa8ff / 6b6b6b / e0e0e0）
  const fgOf = (row: number) =>
    row === 2 || row === 5 || row === 7 || row === 9 ? "3:7039851" : row === 1 || row === 6 ? "3:5220607" : "3:14737632";
  const cellsOf = (row: number) => [...lines[row]].map((ch) => ({ ch, dim: false, inverse: false, bg: false, fg: fgOf(row) }));
  const menu = parseTuiMenu(lines, cellsOf);
  assert.ok(menu);
  assert.equal(menu.question, "Select permission mode");
  assert.deepEqual(menu.options, ["Always Ask ← current", "Ask When Needed", "Never Ask"]);
  assert.equal(menu.selected, 1);
  // 没有字色信息时照旧（读不到样子就按文字认）
  assert.equal(parseTuiMenu(lines)?.options.length, 6);
});

test("认准了再回车：挪完高亮读屏还是同一个菜单、停在要选的那项上才按", async () => {
  const { menuMoveKeys, menuReadyToConfirm } = await import("../src/tui-menu.ts");
  const menu = { question: "Do you want to proceed?", detail: null, options: ["Yes", "Yes, always", "No"], selected: 0 };
  assert.deepEqual(menuMoveKeys(menu, 2), ["\x1b[B", "\x1b[B"]);
  assert.deepEqual(menuMoveKeys(menu, 0), []);
  assert.equal(menuReadyToConfirm(menu, 2, { ...menu, selected: 2 }), true);
  // 读屏把说明行算成了选项（Kimi /permission 实例）：挪的格数对不上，高亮停在别处——不按
  assert.equal(menuReadyToConfirm(menu, 2, { ...menu, selected: 1 }), false);
  // 画面已经换了（另一个菜单 / 菜单没了 / 变成提问表单）：不按
  assert.equal(menuReadyToConfirm(menu, 2, { ...menu, options: ["A", "B", "C"], selected: 2 }), false);
  assert.equal(menuReadyToConfirm(menu, 2, null), false);
});

test("Claude 输入框里的多行草稿不是菜单：上下紧贴两条横线、没有序号（2026-10-25 用户截图，2.1.308 开场长指令留在框里）", () => {
  const rule = "─".repeat(107);
  const said =
    "我们一起敲定「综述大纲」这一步的任务书（.ccode/drafts/outline.md）。它现在的内容就是 TASK.md 的默认拼装（步骤简报、预期产物等都在里面），" +
    "定稿后会原样落成工作区的 TASK.md。先通读一遍，把拿不准的点（范围、口径、标准等）逐个问我，按我的回答直接修改这份文件。" +
    "只允许新建/修改这一个文件，以及下面点名的项目规则行。其他文件一律不要动。讨论中没定下来的问题，记到这份任务书的「## 待拍板」小节。" +
    "不要把模板里的可选事项改成开工前必须办的前置，也不要因为某个可选设置没办就让某份产物不交，除非我明确这么说。";
  const lines = [
    " ▐▛███▛█   Claude Code v2.1.308",
    "▝▜██████▀  glm-5.3 with high effort · API Usage Billing",
    " ▝▝   ▝▝   ~/Desktop/测试项目",
    "",
    "",
    rule,
    "❯ 我们一起敲定「综述大纲」这一步的任务书（.ccode/drafts/outline.md）。它现在的内容就是 TASK.md",
    "  的默认拼装（步骤简报、预期产物等都在里面），定稿后会原样落成工作区的 TASK.md。先通读一遍，把拿不准的点",
    "  （范围、口径、标准等）逐个问我，按我的回答直接修改这份文件。只允许新建/修改这一个文件，以及下面点名的项",
    "  目规则行。其他文件一律不要动。讨论中没定下来的问题，记到这份任务书的「## 待拍板」小节。不要把模板里的可",
    "  选事项改成开工前必须办的前置，也不要因为某个可选设置没办就让某份产物不交，除非我明确这么说。",
    rule,
    "  glm-5.3 | Desktop/测试项目 | 0 tok",
    "  ⏵⏵ bypass permissions on (shift+tab to cycle)",
  ];
  assert.equal(parseTuiMenu(lines), null);
  // 源头那道防护：启动参数带进去的开场话也记成「刚发的话」后，就算认成菜单也按回显排除
  const asMenu = { question: null, detail: null, selected: 0, options: lines.slice(6, 11).map((l) => l.replace(/^❯?\s*/, "")) };
  assert.equal(menuEchoesText(asMenu, said), true);
  // 有问句的带框菜单照认（上方是问句不是横线）
  const real = parseTuiMenu([rule, "Select effort", "  low", "❯ medium", "  high", rule]);
  assert.deepEqual(real?.options, ["low", "medium", "high"]);
});

test("Kimi 2.5 提问面板：「→ [1] A: …」读成菜单，说明接在选项后，问句折行接回", () => {
  const lines = readFileSync(new URL("./fixtures/terminal-wait/kimi-question.txt", import.meta.url), "utf8").split("\n");
  const menu = parseTuiMenu(lines, undefined, "kimi");
  assert.ok(menu);
  assert.equal(
    menu.question,
    "定框架①/ 共六问：本综述的中心问题用哪个口径？（screening.md 落点是「工程化差距清单」；TASK.md 已定方向是「机制→设计策略→性能/条件评估」三级主线，核心争议为非晶-晶态界面活性-稳定性耦合）",
  );
  assert.equal(menu.options.length, 4);
  assert.equal(menu.options[0], "A: TASK.md 三级主线（推荐） 机制证据推出策略取舍，条件化性能证据判断策略有效性。");
  assert.equal(menu.options[3], "Other");
  assert.equal(menu.selected, 0);
  // 别家不按这个读
  assert.equal(parseTuiMenu(lines, undefined, "claude-code"), null);
});

test("Kimi 2.5 提问面板的确认页：问句取「Ready to submit…?」，答过的题作说明", () => {
  const lines = readFileSync(new URL("./fixtures/terminal-wait/kimi-question-submit.txt", import.meta.url), "utf8").split("\n");
  const menu = parseTuiMenu(lines, undefined, "kimi");
  assert.ok(menu);
  assert.equal(menu.question, "Ready to submit your answers?");
  assert.equal(menu.detail, "定框架④/ 共六问：以哪篇综述的结构为骨架，或不照搬？ → A: 不照搬，自构三级主线（推荐）");
  assert.deepEqual(menu.options, ["Submit", "Cancel"]);
  assert.equal(menu.selected, 0);
});

// 2026-11-11 Codex 0.167.1 生成中发 /permissions 的整屏（chat-capture.py MID_CMD），会话内换权限按原文核对再选
const CODEX_PERMISSIONS = [
  "",
  "  Update Model Permissions",
  "",
  "",
  "› 1. Ask for approval (current)  Read and edit workspace files and run commands, with approval required for internet",
  "                                 access or edits outside the workspace",
  "  2. Approve for me              Only ask for actions detected as potentially unsafe",
  "  3. Full Access                 Use with caution: Codex can edit files outside this workspace and access the internet",
  "                                 without approval",
  "  4. Read Only                   Read workspace files, with approval required for edits or internet access",
  "  enter select · esc back",
];
const CODEX_OPTIONS = ["Ask for approval", "Approve for me", "Full Access", "Read Only"];

test("会话内换权限：Codex /permissions 选择器按原文认项，说明折行不算一项", () => {
  const menu = parseTuiMenu(CODEX_PERMISSIONS, undefined, "codex");
  assert.ok(menu);
  assert.equal(pickerTargetIndex(menu, CODEX_OPTIONS, "Full Access"), 2);
  assert.equal(pickerTargetIndex(menu, CODEX_OPTIONS, "Ask for approval"), 0);
  assert.equal(pickerTargetIndex(menu, CODEX_OPTIONS, "Approve for me"), 1);
  const confirm = parseTuiMenu(
    [
      "                          Enable full access?",
      "                          When Codex runs with full access, it can edit any file on your",
      "",
      "                        › 1. Yes, continue anyway  Apply full access for this session",
      "                          2. Cancel                Go back without enabling full access",
      "                          enter select · esc back",
    ],
    undefined,
    "codex",
  );
  assert.ok(confirm);
  assert.equal(pickerTargetIndex(confirm, ["Yes, continue anyway", "Cancel"], "Yes, continue anyway"), 0);
});

test("会话内换权限：对不上就不选——工具审批菜单、少一项、多一项、原文只是开头像", () => {
  // 生成中开着权限选择器时顶上来的工具审批（2026-11-11 实跑里回车批准了它）
  const approval = {
    question: "Run this command?",
    detail: null,
    options: ["Approve once", "Approve for this session", "Reject", "Reject with feedback"],
    selected: 0,
  };
  const kimi = ["Always Ask", "Ask When Needed", "Never Ask"];
  assert.equal(pickerTargetIndex(approval, kimi, "Never Ask"), null);
  const picker = { question: "Select permission mode", detail: null, options: ["Always Ask ← current", "Ask When Needed", "Never Ask"], selected: 0 };
  assert.equal(pickerTargetIndex(picker, kimi, "Never Ask"), 2);
  assert.equal(pickerTargetIndex({ ...picker, options: picker.options.slice(0, 2) }, kimi, "Ask When Needed"), null, "少一项");
  assert.equal(
    pickerTargetIndex({ ...picker, options: [...picker.options, "Routine edits and commands run automatically"] }, kimi, "Never Ask"),
    null,
    "说明行被认成一项：格数会算错",
  );
  assert.equal(pickerTargetIndex({ ...picker, options: ["Always Ask", "Ask When NeededX", "Never Ask"] }, kimi, "Never Ask"), null);
});

test("Kimi 思考档横排选择器：方括号是当前高亮，标题下的按键提示与 Note 行跳过", () => {
  // 2026-11-11 Kimi 2.5.3 生成中发 /effort 的屏
  const screen = [
    " ⠏ thinking…",
    " ──────────────────────────────────────────────",
    "  Select thinking effort",
    "  ←→ switch · Enter select · Alt+S session-only · Esc cancel",
    "  Note: Switching effort invalidates the existing prompt cache. Use /new to avoid extra token costs.",
    "   [ On ]    Off",
    " ──────────────────────────────────────────────",
  ];
  assert.deepEqual(parseKimiEffortPicker(screen), { options: ["On", "Off"], selected: 0 });
  assert.deepEqual(parseKimiEffortPicker(screen.map((l) => l.replace("[ On ]    Off", "On    [ Off ]"))), {
    options: ["On", "Off"],
    selected: 1,
  });
  assert.deepEqual(parseKimiEffortPicker(["  Select thinking effort", "   low  [ medium ]  high"]), {
    options: ["low", "medium", "high"],
    selected: 1,
  });
  assert.equal(parseKimiEffortPicker(screen.slice(3)), null, "没有标题不认");
  assert.equal(parseKimiEffortPicker(["  Select thinking effort", "   [ On ]  [ Off ]"]), null, "两个高亮不认");
});

test("Antigravity CLI 审批菜单与正文列表区分：↑/↓ Navigate 提示行不混入选项，● 1. 正文不当菜单", () => {
  const approval = parseTuiMenu(
    [
      "●  Run command (rm -f /tmp/probe)",
      "Allow this command to run?",
      "❯ 1. Yes, allow once",
      "  2. Always allow in this workspace",
      "  3. No, deny",
      "  ↑/↓ Navigate · tab Amend · ctrl+g edit/expand command",
    ],
    undefined,
    "agy",
  );
  assert.ok(approval);
  assert.deepEqual(approval.options, ["Yes, allow once", "Always allow in this workspace", "No, deny"]);
  assert.equal(approval.selected, 0);

  const bodyList = parseTuiMenu(
    [
      "  下面是步骤清单：",
      "● 1. 先检查配置文件",
      "  2. 再验证终端启动",
    ],
    undefined,
    "agy",
  );
  assert.equal(bodyList, null);
});

test("Grok 1.0.89 审批菜单：无数字前缀的第 4 项单选不丢失，→ narrow scope 不混进说明（2026-11-18 金丝雀抓屏）", () => {
  const screen = [
    "  ┃",
    "  ┃  ›  写一个探针文件",
    "  ┃  │ echo mesa > mesa_probe.txt",
    "  ┃  → narrow scope",
    "  ┃",
    "  ┃  2 (●) Yes, proceed",
    "  ┃  3 (○) No, reject (type to add feedback)",
    "  ┃  4 (○) Never allow: echo",
    "  ┃    (○) Yes, and don't ask again for anything (always-approve mode)",
    "  ┃",
    "  2/4:select  │  Tab:next option  │  →:scope  │  Ctrl+c:cancel  │  Esc:scrollback",
  ];
  const m = parseTuiMenu(screen, undefined, "grok");
  assert.ok(m);
  assert.equal(m.question, "echo mesa > mesa_probe.txt");
  assert.equal(m.detail, null);
  assert.deepEqual(m.options, [
    "Yes, proceed",
    "No, reject (type to add feedback)",
    "Never allow: echo",
    "Yes, and don't ask again for anything (always-approve mode)",
  ]);
  assert.equal(m.selected, 0);

  // 高亮挪到无编号第 4 项（含 Windows 的 • 字形）时同样认准
  const picked4 = parseTuiMenu(
    screen.map((l) => l.replace("2 (●)", "2 (○)").replace("  (○) Yes, and don't", "  (•) Yes, and don't")),
    undefined,
    "grok",
  );
  assert.ok(picked4);
  assert.equal(picked4.selected, 3);
  assert.equal(menuReadyToConfirm(m, 3, picked4), true);

  // 对话正文里孤立的一行 (○) 不当菜单
  assert.equal(parseTuiMenu(["     这里说明一下：", "     (○) 孤立选项示例", "     结束。"]), null);
});

test("菜单上方只有要点、标题滚出屏：要点不当问句，进说明", () => {
  // Claude /auto-mode-setup 确认页（2026-12-04 用户截图）：草稿很长，「Review proposed auto-mode setup」早滚出可视区
  const menu = parseTuiMenu([
    "   · Secrets management: None configured",
    "",
    "  Notes",
    "   · Recent usage across all projects NOT GATHERED (just-this-project scope) — not used",
    "   · Config scans found nothing — Trusted cloud buckets left at shipped defaults",
    "",
    " ❯ 1. Looks good — save it",
    "   2. Discard and exit",
  ]);
  assert.ok(menu);
  assert.equal(menu.question, "Notes");
  assert.deepEqual(menu.options, ["Looks good — save it", "Discard and exit"]);

  const bulletsOnly = parseTuiMenu([
    "   · Recent usage across all projects NOT GATHERED (just-this-project scope) — not used",
    "   · Config scans found nothing",
    "",
    " ❯ 1. Looks good — save it",
    "   2. Discard and exit",
  ]);
  assert.ok(bulletsOnly);
  assert.equal(bulletsOnly.question, null);
  assert.equal(
    bulletsOnly.detail,
    "· Recent usage across all projects NOT GATHERED (just-this-project scope) — not used · Config scans found nothing",
  );
});

test("Claude /auto-mode-setup 确认页实录：无序号菜单，上方要点不当问句", () => {
  // 2026-12-04 用户截图的终端底部（标题「Review proposed auto-mode setup」早已滚出屏）
  const menu = parseTuiMenu([
    "the local path only",
    "  · Repo visibility & branch protection via gh was not queryable (no remote to derive owner/repo from) — defaulted to assuming private per shipped default, left",
    "Default/protected branches as unknown",
    "  · Sibling repo docs NOT GATHERED (user picked just-this-project scope) — not used",
    "  · Recent usage across all projects NOT GATHERED (just-this-project scope) — not used",
    "  · No CLAUDE.md or project docs found — Organization, Secrets management, CI/CD deploy targets, Network posture, Host containment, Trusted internal domains left at shipped",
    "defaults",
    "  · Existing auto-mode settings: no classifier-bypassing or destructive entries found in permissions.allow, so no remove_from_permissions_allow proposed",
    "  · Shell history shows mostly other AI CLI tools and generic dev commands; nothing rose to a clear project-specific allow/soft_deny carve-out given the empty repo context",
    "",
    "❯ Looks good — save it",
    "  Discard and exit",
    "",
    "Enter to confirm · Esc to cancel",
  ], undefined, "claude-code");
  assert.ok(menu);
  assert.equal(menu.question, null);
  assert.deepEqual(menu.options, ["Looks good — save it", "Discard and exit"]);
  assert.equal(menu.selected, 0);
});
