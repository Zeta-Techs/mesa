import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { pathWithin } from "../src/path-utils.ts";
import {
  cwdIsCodingWorktree,
  parseGitRemoteUrl,
  remotePickerRows,
  shouldWarnEnterPrimaryBase,
  nextLaneBranchName,
} from "../src/coding-git.ts";

test("parseGitRemoteUrl 与后端 parse_git_remote_url 共读 tests/fixtures/git-remote-urls.json", () => {
  const { cases } = JSON.parse(readFileSync("tests/fixtures/git-remote-urls.json", "utf8")) as {
    cases: { url: string; expect: Record<string, unknown> | null }[];
  };
  for (const c of cases) {
    const p = parseGitRemoteUrl(c.url);
    const got = p.ok
      ? { hostKind: p.hostKind, ownerRepo: p.ownerRepo, display: p.display, hasUserinfo: p.hasUserinfo, urlStripped: p.urlStripped }
      : null;
    assert.deepEqual(got, c.expect, c.url);
  }
});

test("主仓在基准或已有 Agent 才警告进入", () => {
  assert.deepEqual(
    shouldWarnEnterPrimaryBase({
      isPrimary: true,
      isBase: true,
      runningOnPrimary: false,
    }),
    { warn: true, kind: "base" },
  );
  assert.deepEqual(
    shouldWarnEnterPrimaryBase({
      isPrimary: true,
      isBase: false,
      runningOnPrimary: true,
    }),
    { warn: true, kind: "agent" },
  );
  assert.deepEqual(
    shouldWarnEnterPrimaryBase({
      isPrimary: false,
      isBase: false,
      runningOnPrimary: false,
    }),
    { warn: false, kind: null },
  );
});

test("cwd 是否 coding 工作树：功能树不在项目根下", () => {
  const ov = {
    worktrees: [
      { path: "/Users/me/Documents/网页设计" },
      { path: "/Users/me/ccode/worktrees/网页设计/feature/login" },
    ],
  };
  assert.equal(
    cwdIsCodingWorktree(
      "/Users/me/ccode/worktrees/网页设计/feature/login",
      [ov],
      false,
    ),
    true,
  );
  assert.equal(
    cwdIsCodingWorktree("/Users/me/Documents/网页设计", [ov], false),
    true,
  );
  assert.equal(
    cwdIsCodingWorktree("/Users/me/Documents/网页设计-x", [ov], false),
    false,
  );
  assert.equal(
    cwdIsCodingWorktree(
      "/Users/me/ccode/workspaces/网页设计/search",
      [ov],
      false,
    ),
    false,
  );
  assert.equal(
    pathWithin(
      "/Users/me/ccode/worktrees/网页设计/feature/login",
      "/Users/me/Documents/网页设计",
      false,
    ),
    false,
  );
});

test("选择层：占用禁用、远程已有本地不重复、cap 与搜索", () => {
  const rows = remotePickerRows(
    [
      { name: "main", occupiedPath: "/repo" },
      { name: "feat", occupiedPath: null },
    ],
    [
      {
        remote: "origin",
        name: "feat",
        hasLocal: true,
        occupiedPath: null,
      },
      {
        remote: "origin",
        name: "from-gh",
        hasLocal: false,
        occupiedPath: null,
      },
    ],
    "",
  );
  assert.deepEqual(
    rows.map((r) => ({ label: r.label, disabled: r.disabled, source: r.source })),
    [
      { label: "main", disabled: true, source: "local" },
      { label: "feat", disabled: false, source: "local" },
      { label: "origin/from-gh", disabled: false, source: "remote" },
    ],
  );
  assert.equal(remotePickerRows([], [], "", 200).length, 0);
  assert.equal(
    remotePickerRows(
      [{ name: "alpha", occupiedPath: null }],
      [],
      "nope",
    ).length,
    0,
  );
});

test("nextLaneBranchName：再开一条预填", () => {
  assert.equal(nextLaneBranchName("feature/login"), "feature/login-2");
  assert.equal(nextLaneBranchName("feature/login-2"), "feature/login-3");
  assert.equal(nextLaneBranchName("  "), "");
});
