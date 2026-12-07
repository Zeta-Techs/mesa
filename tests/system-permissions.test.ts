import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  detectSystemPermissionKind,
  getSystemPermissionMeta,
  permissionStatusPresentation,
  visibleSystemPermissionKinds,
} from "../src/system-permissions.ts";

describe("system-permissions pure helpers", () => {
  it("lists platform-appropriate system permissions", () => {
    assert.deepEqual(visibleSystemPermissionKinds(true, false), [
      "microphone",
      "speech",
      "screen_recording",
      "accessibility",
      "automation",
      "notifications",
    ]);
    assert.deepEqual(visibleSystemPermissionKinds(false, true), [
      "microphone",
      "speech",
      "notifications",
    ]);
    assert.deepEqual(visibleSystemPermissionKinds(false, false), ["notifications"]);
  });

  it("returns platform-tailored guidance metadata", () => {
    const macMic = getSystemPermissionMeta("microphone", true, false);
    assert.equal(macMic.companionKind, "speech");
    assert.ok(macMic.settingsPath.includes("隐私与安全性"));
    assert.ok(macMic.fallbackTip?.includes("Fn"));

    const winMic = getSystemPermissionMeta("microphone", false, true);
    assert.equal(winMic.companionKind, undefined);
    assert.ok(winMic.fallbackTip?.includes("Win + H"));

    const macCap = getSystemPermissionMeta("screen_recording", true, false);
    assert.ok(macCap.restartHint?.includes("重新打开"));
  });

  it("classifies OS permission errors accurately and ignores unrelated errors", () => {
    assert.equal(
      detectSystemPermissionKind("未获得麦克风或语音识别权限，请在系统设置里允许 Mesa 访问麦克风"),
      "microphone",
    );
    assert.equal(detectSystemPermissionKind("service-not-allowed", "speech"), "speech");
    assert.equal(
      detectSystemPermissionKind("系统截屏未成功：请确认系统「隐私与安全性 → 录屏与系统录音」已允许 Mesa"),
      "screen_recording",
    );
    assert.equal(
      detectSystemPermissionKind("execution error: Not authorized to send Apple events to Terminal. (-1743)"),
      "automation",
    );
    assert.equal(
      detectSystemPermissionKind("osascript: System Events got an error: not allowed assistive access (-25211)"),
      "accessibility",
    );
    assert.equal(detectSystemPermissionKind("网络连接超时，请稍后重试"), null);
    assert.equal(detectSystemPermissionKind("没有听到说话声，已停止听写"), null);
  });

  it("formats status badges consistently", () => {
    assert.deepEqual(permissionStatusPresentation("granted"), { label: "已允许", tone: "ok" });
    assert.deepEqual(permissionStatusPresentation("denied"), { label: "未开启", tone: "warn" });
    assert.deepEqual(permissionStatusPresentation("on_demand"), { label: "按需授权", tone: "muted" });
  });
});
