import assert from "node:assert/strict";
import test from "node:test";
import { configExtras, configSource, configWho, lastRunLine, resolveEffectiveConfig } from "../src/effective-config.ts";

const profiles = [
  { id: "a", agent: "codex", name: "甲连接", models: ["m-1"] },
  { id: "b", agent: "claude-code", name: "乙连接", models: ["m-2", "m-3"] },
];
const project = {
  defaultAgent: "codex",
  defaultProfiles: { codex: "a" },
  defaultPresets: { codex: { effort: "high", permissionTier: "ask" }, "claude-code": { effort: "low", permissionTier: "auto" } },
  taskBindings: {
    "step:写作": { profile: "b", model: "m-3" },
    "step:检索": { profile: "已删" },
    "expert:stat": { profile: "b", model: "m-2", effort: "medium" },
  },
};
const label = (id: string) => ({ ask: "请求批准", auto: "帮我批准" })[id];

test("单独指定的步骤：写出 Agent、连接、模型，留空的思考与权限按项目预设补", () => {
  const cfg = resolveEffectiveConfig({ kind: "step", name: "写作" }, project, profiles);
  assert.equal(cfg.source, "own");
  assert.match(configWho(cfg, profiles), /乙连接 · m-3$/);
  assert.equal(configExtras(cfg, { readonly: false, skills: ["lit-notes"], tierLabel: label }), "思考 low · 权限 帮我批准 · 技能 lit-notes");
});

test("没指定的跟随项目默认；指定的连接删了要说明，不假装还在用", () => {
  const plain = resolveEffectiveConfig({ kind: "step", name: "分析" }, project, profiles);
  assert.equal(configSource(plain), "跟随项目默认");
  assert.match(configWho(plain, profiles), /甲连接 · m-1$/);
  const broken = resolveEffectiveConfig({ kind: "step", name: "检索" }, project, profiles);
  assert.ok(broken.broken);
  assert.match(configSource(broken), /已经不在/);
  assert.match(configWho(broken, profiles), /甲连接/);
});

test("只读专家没指定时是自动挑，不冒充项目默认；动手专家跟项目默认", () => {
  const advisor = resolveEffectiveConfig({ kind: "advisor", id: "other" }, project, profiles);
  assert.equal(advisor.launch, null);
  assert.match(configWho(advisor, profiles), /自动挑/);
  assert.match(configExtras(advisor, { readonly: true, skills: [], tierLabel: label }), /思考 按 CLI 默认 · 权限 只读/);
  const own = resolveEffectiveConfig({ kind: "advisor", id: "stat" }, project, profiles);
  assert.equal(own.launch?.effort, "medium");
  assert.equal(resolveEffectiveConfig({ kind: "specialist", id: "x" }, project, profiles).source, "project");
});

test("项目没设默认时如实说没设", () => {
  const cfg = resolveEffectiveConfig({ kind: "step", name: "分析" }, {}, profiles);
  assert.equal(cfg.source, "unset");
  assert.match(configWho(cfg, profiles), /还没设默认/);
});

test("上次运行只认这一步的工作区，取最近一条，内部运行不算", () => {
  const run = (agent: string, profileId: string | null, day: string, path: string, internal = false) =>
    ({ agent, profileId, createdAt: `2026-12-${day}T00:00:00Z`, isolationPath: path, internal });
  const same = (x: string, y: string) => x === y;
  const runs = [run("codex", "a", "01", "/w"), run("claude-code", "b", "05", "/w"), run("codex", "a", "09", "/other"), run("codex", "a", "10", "/w", true)];
  assert.match(lastRunLine(runs, ["/w"], profiles, same)!, /2026-12-05.*乙连接$/);
  assert.match(lastRunLine([run("codex", "没了", "01", "/w")], ["/w"], profiles, same)!, /连接已删$/);
  assert.equal(lastRunLine(runs, ["/none"], profiles, same), null);
});
