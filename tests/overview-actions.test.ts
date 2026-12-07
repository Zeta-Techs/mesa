import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  filterGitBranches,
  pickPreferredEditor,
  validateBranchName,
  validateRunScriptDraft,
  type ExternalEditorDto,
  type GitBranchDto,
} from "../src/overview-actions.ts";

describe("pickPreferredEditor", () => {
  const list: ExternalEditorDto[] = [
    { id: "vscode", label: "VS Code", kind: "editor" },
    { id: "cursor", label: "Cursor", kind: "editor" },
    { id: "finder", label: "访达", kind: "finder" },
  ];

  it("prefers saved editor when still available, else first editor or finder", () => {
    assert.equal(pickPreferredEditor(list, "cursor")?.id, "cursor");
    assert.equal(pickPreferredEditor(list, "zed")?.id, "vscode");
    assert.equal(pickPreferredEditor([{ id: "finder", label: "访达", kind: "finder" }], "vscode")?.id, "finder");
    assert.equal(pickPreferredEditor([], "vscode"), null);
  });
});

describe("validateBranchName & filterGitBranches", () => {
  it("rejects invalid git branch names and trims valid ones", () => {
    assert.equal(validateBranchName("").ok, false);
    assert.equal(validateBranchName("-lead").ok, false);
    assert.equal(validateBranchName("feat..x").ok, false);
    assert.equal(validateBranchName("feat x").ok, false);
    assert.equal(validateBranchName("a.lock").ok, false);
    assert.deepEqual(validateBranchName("  feat/overview-1 "), { ok: true, name: "feat/overview-1" });
  });

  it("filters branches and offers canCreate only when query is valid and non-duplicate", () => {
    const branches: GitBranchDto[] = [
      { name: "main", current: true, upstream: "origin/main" },
      { name: "feat/login", current: false, upstream: null },
    ];
    assert.equal(filterGitBranches(branches, "").canCreate, null);
    assert.equal(filterGitBranches(branches, "main").canCreate, null);
    assert.equal(filterGitBranches(branches, "feat/login").matches.length, 1);
    const created = filterGitBranches(branches, "feat/new-branch");
    assert.equal(created.matches.length, 0);
    assert.equal(created.canCreate, "feat/new-branch");
    assert.equal(filterGitBranches(branches, "bad branch").canCreate, null);
  });
});

describe("validateRunScriptDraft", () => {
  it("validates name and command cleanly", () => {
    assert.equal(validateRunScriptDraft("", "npm run dev").ok, false);
    assert.equal(validateRunScriptDraft("dev", "   ").ok, false);
    assert.equal(validateRunScriptDraft("bad\nname", "npm test").ok, false);
    assert.deepEqual(validateRunScriptDraft(" dev ", " npm run dev "), {
      ok: true,
      name: "dev",
      command: "npm run dev",
    });
  });
});
