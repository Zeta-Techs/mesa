import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  buildDocVisualCheckPrompt,
  isMissingDepVisualError,
  isSlideDocPath,
  isVisualCheckableKind,
} from "../src/doc-visual-check.ts";

// 与 Mesa 调脚本时一致（process.rs agent_python_io_env）：英文 Windows 管道默认 cp1252，打印中文会 UnicodeEncodeError
const PY_ENV = { ...process.env, PYTHONIOENCODING: "utf-8" };

test("可做视觉自检的预览类型与幻灯片识别", () => {
  assert.equal(isVisualCheckableKind("pdf"), true);
  assert.equal(isVisualCheckableKind("docx"), true);
  assert.equal(isVisualCheckableKind("slides"), true);
  assert.equal(isVisualCheckableKind("legacy-doc"), true);
  assert.equal(isVisualCheckableKind("text"), false);
  assert.equal(isVisualCheckableKind("image"), false);
  assert.equal(isVisualCheckableKind("xlsx"), false);
  assert.equal(isVisualCheckableKind(null), false);

  assert.equal(isSlideDocPath("/proj/defense.pptx"), true);
  assert.equal(isSlideDocPath("/proj/talk.PPT"), true);
  assert.equal(isSlideDocPath("/proj/paper.pdf"), false);

  assert.equal(isMissingDepVisualError("当前 Python 环境未安装 PyMuPDF"), true);
  assert.equal(isMissingDepVisualError("没找到 LibreOffice"), false);
});

test("构造视觉自检指令：带上每页截图路径，超页数补续检提示，PPT 附专属排查项", () => {
  const pdfPrompt = buildDocVisualCheckPrompt({
    inputPath: "/Users/alice/paper/draft.pdf",
    outputDir: "/Users/alice/Library/Application Support/ccode/tmp/doc-visual/abc",
    renderer: "pymupdf",
    totalPages: 14,
    renderedPages: [1, 2],
    images: [
      {
        page: 1,
        path: "/Users/alice/Library/Application Support/ccode/tmp/doc-visual/abc/page-01.png",
        width: 1240,
        height: 1754,
        chars: 1800,
      },
      {
        page: 2,
        path: "/Users/alice/Library/Application Support/ccode/tmp/doc-visual/abc/page-02.png",
        width: 1240,
        height: 1754,
        chars: 2100,
      },
    ],
    truncated: true,
  });
  assert.match(pdfPrompt, /doc-visual-check/);
  assert.match(pdfPrompt, /共 14 页，Mesa 已预渲染第 1–2 页/);
  assert.match(pdfPrompt, /page-01\.png/);
  assert.match(pdfPrompt, /page-02\.png/);
  assert.match(pdfPrompt, /第 3–14 页/);
  assert.doesNotMatch(pdfPrompt, /PPT 幻灯片专项/);

  const pptPrompt = buildDocVisualCheckPrompt({
    inputPath: "/Users/alice/slides/group-meeting.pptx",
    outputDir: "/tmp/doc-visual/xyz",
    renderer: "pymupdf",
    totalPages: 2,
    renderedPages: [1, 2],
    images: [
      { page: 1, path: "/tmp/doc-visual/xyz/page-01.png", width: 1920, height: 1080, chars: 90 },
      { page: 2, path: "/tmp/doc-visual/xyz/page-02.png", width: 1920, height: 1080, chars: 120 },
    ],
    truncated: false,
  });
  assert.match(pptPrompt, /PPT 幻灯片专项/);
  assert.doesNotMatch(pptPrompt, /续渲染/);
});

test("render_pages.py：解析页码范围、缺失文件输出结构化 JSON 错误并能正常编译语法", () => {
  const scriptPath = path.resolve(
    "src-tauri/resources/skills/doc-visual-check/scripts/render_pages.py",
  );
  assert.ok(fs.existsSync(scriptPath));

  let python: string | null = null;
  for (const cand of ["python3", "python"]) {
    try {
      execFileSync(cand, ["-c", "import sys; assert sys.version_info >= (3, 8)"], {
        stdio: "ignore",
      });
      python = cand;
      break;
    } catch {
      /* continue */
    }
  }
  if (!python) return;

  // 1) 直接导入模块测试 parse_pages 纯逻辑（无需外部依赖）
  const out = execFileSync(
    python,
    [
      "-c",
      [
        "import importlib.util, json, sys",
        `spec = importlib.util.spec_from_file_location('rp', ${JSON.stringify(scriptPath)})`,
        "m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)",
        "print(json.dumps([",
        "  list(m.parse_pages('1-8', 20, 12)),",
        "  list(m.parse_pages('3,1,5-6', 10, 12)),",
        "  list(m.parse_pages('all', 15, 5)),",
        "]))",
      ].join("\n"),
    ],
    { encoding: "utf-8", env: PY_ENV },
  );
  const parsed = JSON.parse(out.trim());
  assert.deepEqual(parsed[0], [[1, 2, 3, 4, 5, 6, 7, 8], true]);
  assert.deepEqual(parsed[1], [[1, 3, 5, 6], true]);
  assert.deepEqual(parsed[2], [[1, 2, 3, 4, 5], true]);

  // 2) 不存在的文件返回非零退出码并在 stdout 输出结构化 JSON 错因
  const missing = path.join(os.tmpdir(), `mesa-missing-${Date.now()}.pdf`);
  let errStdout = "";
  try {
    execFileSync(python, [scriptPath, "--input", missing], { encoding: "utf-8", env: PY_ENV });
    assert.fail("缺失文件应返回非零退出码");
  } catch (e: unknown) {
    errStdout = String((e as { stdout?: string }).stdout ?? "");
  }
  const errObj = JSON.parse(errStdout.trim());
  assert.equal(errObj.ok, false);
  assert.match(errObj.error, /找不到输入文件/);
});
