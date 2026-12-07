import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  configDirMetaFor,
  countRuntimeOverrides,
  formatCliArgs,
  normalizeRuntimeOverrides,
  parseCliArgs,
  runtimeOverridesSummary,
} from "../src/runtime-overrides.ts";

describe("runtime-overrides helpers", () => {
  it("parses and formats CLI args with quotes and escaped spaces", () => {
    assert.deepEqual(
      parseCliArgs(`--sandbox workspace-write -c 'foo="a b"' --note "hello world"`),
      ["--sandbox", "workspace-write", "-c", 'foo="a b"', "--note", "hello world"],
    );
    assert.deepEqual(parseCliArgs("   "), []);
    assert.equal(
      formatCliArgs(["--sandbox", "workspace-write", "--note", "hello world"]),
      '--sandbox workspace-write --note "hello world"',
    );
  });

  it("maps verified config directory env vars only for supported agents", () => {
    assert.equal(configDirMetaFor("codex")?.envVar, "CODEX_HOME");
    assert.equal(configDirMetaFor("claude-code")?.envVar, "CLAUDE_CONFIG_DIR");
    assert.equal(configDirMetaFor("opencode")?.envVar, "OPENCODE_CONFIG_DIR");
    assert.equal(configDirMetaFor("agy"), null);
    assert.equal(configDirMetaFor("cursor"), null);
  });

  it("normalizes, counts, and summarizes overrides", () => {
    const ro = normalizeRuntimeOverrides({
      binaryPath: "  /opt/homebrew/bin/codex  ",
      homeDir: " ~/.codex-work ",
      extraArgsText: "--verbose --sandbox read-only",
    });
    assert.equal(countRuntimeOverrides(ro), 3);
    assert.deepEqual(ro.extraArgs, ["--verbose", "--sandbox", "read-only"]);
    const summary = runtimeOverridesSummary("codex", ro);
    assert.equal(summary.length, 3);
    assert.match(summary[1], /CODEX_HOME/);
  });
});
