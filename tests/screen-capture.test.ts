import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { formatCaptureContextLine } from "../src/screen-capture.ts";

describe("screen-capture helpers", () => {
  it("formats app name and window title cleanly and deduplicates identical values", () => {
    assert.equal(
      formatCaptureContextLine({ appName: "Google Chrome", windowTitle: "Nature Paper.pdf" }),
      "【截屏来源：Google Chrome · Nature Paper.pdf】",
    );
    assert.equal(
      formatCaptureContextLine({ appName: "Preview", windowTitle: "Preview" }),
      "【截屏来源：Preview】",
    );
    assert.equal(
      formatCaptureContextLine({ appName: null, windowTitle: "Error Dialog" }),
      "【截屏来源：Error Dialog】",
    );
    assert.equal(formatCaptureContextLine({ appName: "", windowTitle: "  " }), null);
    assert.equal(
      formatCaptureContextLine({
        appName: "Terminal",
        windowTitle: "zsh",
        windowText: "Error: port 17575 already in use",
      }),
      "【截屏来源：Terminal · zsh】\n【窗口文字摘录】\nError: port 17575 already in use",
    );
  });
});
