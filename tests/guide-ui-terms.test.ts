/**
 * 产品说明书（docs/guide/user-guide.md）界面词条与行文规范守门测试。
 *
 * 作用：
 * 1. 抽出说明书中用「…」标注的短界面词条，在前后端源码与内置前端资源中做存在性核查；
 *    日后修改界面按钮/页签/菜单文案而漏改说明书时自动报红。
 * 2. 守护已按任务重写的三大章（§4 科研任务页、§8 运行页、§9 连接页）不回潮更新日志口吻与内部环境变量。
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

const ROOT = process.cwd();
const SKIP_DIRS = new Set(["node_modules", "target", "dist", ".git", "gen"]);

/**
 * 明确非 Mesa 固定按钮字面的「…」白名单（集中登记并注明类别，新增界面文案请直接改说明书而非加白名单）：
 * - 操作系统 / 浏览器 / 飞书开放平台 / Word 插件等外部软件界面词
 * - 说明书中模拟用户提问、任务名、动态时间/分支占位或文件内容摘录的短举例句
 * - 存量未重写章节中的概念统称或小节内交叉指代短语
 */
const EXAMPLE_OR_CONCEPT_ALLOWLIST = new Set([
  // 1. 外部系统与第三方平台界面文字（macOS、飞书开发者后台、Word 等）
  "降低透明度",
  "创建企业自建应用",
  "使用长连接接收事件",
  "使用长连接接收回调",
  "版本管理与发布",
  "申请发布",
  "链接到文件",

  // 2. 用户提问、任务标题、列名与动态占位举例
  "测试项目综述大纲任务书",
  "安装 Mesa vX",
  "这个是什么意思",
  "大纲这轮怎么样",
  "帮我核对一下初稿",
  "下一轮实验怎么安排",
  "从照片里读数据",
  "以后每周五都出一份",
  "参考第三步最新的大纲去补文献",
  "以后每周五都出一份周报",
  "每月第一个周一",
  "我已经派出去了",
  "导师要求图上画原始数据点",
  "不要再用某个方法",
  "sample_id",
  "已合并到 main",
  "工作日早上查一次",
  "这类数据以后都按地区分亚组",
  "精读要写成哪几节",
  "图要怎么交",
  "帮我找几篇钙钛矿稳定性的文献",
  "按我们组以前的图的风格",
  "数据截至 几点几分",
  "这里有过一张截图",
  "该方法",

  // 3. 存量章节中的概念说明与段落交叉指代
  "上次在哪个课题",
  "同一段对话别两边同时开",
  "审核后才进项目",
  "获取了多少模型",
  "必需输入不是前面步骤的产物",
  "日周月",
  "改动主仓库",
  "我在读哪篇、笔记在哪",
  "问 AI、沉浸阅读里开的对话",
  "对照着看图",
  "往上翻了怎么回到底部",
  "全部 + 各家",
  "下一条历史命令",
  "为什么收不到更新",
  "悬浮窗",
  "是不是 Mesa 坏了",
  "改动 AI 看不看得到",
  "一件事拆成几个目标同时做",
]);

function walk(dir: string, exts: readonly string[]): string[] {
  const out: string[] = [];
  const abs = path.join(ROOT, dir);
  if (!fs.existsSync(abs)) return out;
  for (const e of fs.readdirSync(abs, { withFileTypes: true })) {
    if (SKIP_DIRS.has(e.name)) continue;
    const rel = path.join(dir, e.name).split(path.sep).join("/");
    if (e.isDirectory()) out.push(...walk(rel, exts));
    else if (exts.some((ext) => e.name.endsWith(ext))) out.push(rel);
  }
  return out;
}

function buildSourceCorpus(): string {
  const files = [
    ...walk("src", [".ts", ".tsx", ".html"]),
    ...walk("src-tauri/src", [".rs"]),
    ...walk("src-tauri/resources", [".html", ".js", ".md", ".json", ".py"]),
    "index.html",
    "src-tauri/tauri.conf.json",
  ].filter((f) => fs.existsSync(path.join(ROOT, f)));

  return files.map((f) => fs.readFileSync(path.join(ROOT, f), "utf8")).join("\n");
}

/** 抽取说明书里应与真实界面一致的候选「…」短词条（返回词条 -> 首次出现行号） */
function extractCandidateGuideUiTerms(markdown: string): Map<string, number> {
  const out = new Map<string, number>();
  let inFence = false;
  const placeholderWords = ["某某", "某家", "某日", "某项目", "项目名", "步骤名", "模板名"];
  const skipChars = ["…", "...", "{", "}", "<", ">", "→", "/", "|", "：", ":", "·", "%", "×", "**", "（", "）", "—"];

  markdown.split("\n").forEach((rawLine, idx) => {
    if (rawLine.trim().startsWith("```")) {
      inFence = !inFence;
      return;
    }
    if (inFence) return;

    // 剥掉行内代码与「见 X 节里的『小节名』」交叉指代
    const clean = rawLine
      .replace(/`[^`]*`/g, "")
      .replace(/(?:里的|见\s*[^\s，。；]*?)「[^「」\n]+」/g, "");

    for (const m of clean.matchAll(/「([^「」\n]+)」/g)) {
      const term = m[1]
        .trim()
        .replace(/^\*\*|\*\*$/g, "")
        .replace(/^[●★▢]\s*|\s*✕$/g, "")
        .trim();

      if (term.length < 2 || term.length > 14) continue;
      if (EXAMPLE_OR_CONCEPT_ALLOWLIST.has(term)) continue;
      if (skipChars.some((ch) => term.includes(ch))) continue;
      if (/\b[NXMK]\b|\d/.test(term)) continue;
      if (placeholderWords.some((w) => term.includes(w))) continue;

      if (!out.has(term)) out.set(term, idx + 1);
    }
  });
  return out;
}

test("说明书 docs/guide/user-guide.md 中的「」界面词条在源码中均真实存在", () => {
  const guide = fs.readFileSync(path.join(ROOT, "docs/guide/user-guide.md"), "utf8");
  const corpus = buildSourceCorpus();
  const candidates = extractCandidateGuideUiTerms(guide);

  assert.ok(candidates.size >= 500, `扫描到的界面词条过少（${candidates.size}），请核查抽取规则`);

  const missing: string[] = [];
  for (const [term, lineNo] of candidates) {
    if (!corpus.includes(term)) {
      missing.push(`docs/guide/user-guide.md:${lineNo} → 「${term}」`);
    }
  }

  assert.deepEqual(
    missing,
    [],
    `以下说明书「」界面词条在 src/ 或 src-tauri/ 源码中找不到（若已改界面按钮文案请同步更新说明书；若属举例或外部软件词请登记 EXAMPLE_OR_CONCEPT_ALLOWLIST）：\n${missing.join("\n")}`,
  );
});

test("说明书新重写三大章（§4 / §8 / §9）保持无变更口吻与无内部环境变量外露", () => {
  const guide = fs.readFileSync(path.join(ROOT, "docs/guide/user-guide.md"), "utf8");
  const s4 = guide.slice(guide.indexOf("## 4 科研任务页\n"), guide.indexOf("## 5 定时任务页\n"));
  const s8Raw = guide.slice(guide.indexOf("## 8 运行页\n"), guide.indexOf("## 9 连接页\n"));
  // 多栏协作桌段由并行专案维护，暂不纳入本条扫描
  const s8 = s8Raw.replace(/\*\*多栏协作桌[\s\S]*?(?=\n### 8\.2 启动栏\n)/, "");
  const s9 = guide.slice(guide.indexOf("## 9 连接页\n"), guide.indexOf("## 10 技能页\n"));

  // 先剔除含这些字的真实界面按钮原文，再检查叙述正文
  const prose = [s4, s8, s9]
    .join("\n")
    .replaceAll("「同类命令不再问」", "")
    .replaceAll("「接回原来那段」", "")
    .replaceAll("「改成「…」」", "")
    .replaceAll("「像素小桌机」", "");

  const banned = [
    "不再",
    "以前",
    "原来",
    "之前",
    "改为",
    "改成",
    "2026-",
    "MESA_IMAGE_TOOL",
    "cli_auth_credentials_store",
    "forced_login_method",
    "model_catalog_json",
    "HttpOnly",
    "SHA-256",
    "方案 D",
  ];

  const violations: string[] = [];
  for (const word of banned) {
    for (const line of prose.split("\n")) {
      if (line.includes(word)) {
        violations.push(`禁用词 "${word}" → ${line.slice(0, 80)}`);
      }
    }
  }

  assert.deepEqual(
    violations,
    [],
    `说明书 §4 / §8 / §9 出现变更日志口吻或内部实现细节，请改为面向当前任务的直接表述：\n${violations.join("\n")}`,
  );
});

test("界面词条抽取器能捕获真实按钮字面并跳过代码块、小节指代与动态占位", () => {
  const sample = [
    "点右上角「保存进项目」或「不存在的旧按钮」完成操作。",
    "详见 [4.3](#43) 里的「回头补料与跟进上游」，或运行 `echo 「代码内不查」`。",
    "动态提示如「已选 N 段」「切回 {基准分支}」「设置 → 聊天」不作静态字面要求。",
  ].join("\n");
  const extracted = [...extractCandidateGuideUiTerms(sample).keys()];
  assert.deepEqual(extracted, ["保存进项目", "不存在的旧按钮"]);
});

