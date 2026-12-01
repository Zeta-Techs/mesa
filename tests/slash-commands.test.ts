import assert from "node:assert/strict";
import test from "node:test";
import {
  filterSlashCommands,
  mergeSlashCommands,
  slashCommandsFor,
  slashQueryOf,
} from "../src/slash-commands.ts";

test("已知 Agent 返回各自清单，未知 Agent 只有 /help", () => {
  assert.ok(slashCommandsFor("claude").length > 3);
  // 真实 Agent id 是 claude-code（面板原先只剩 /help）
  assert.ok(slashCommandsFor("claude-code").some((c) => c.cmd === "/compact"));
  assert.deepEqual(
    slashCommandsFor("cursor").map((c) => c.cmd),
    ["/help"],
  );
  assert.deepEqual(
    slashCommandsFor("grok").map((c) => c.cmd),
    ["/help"],
  );
  assert.ok(slashCommandsFor("opencode").some((c) => c.cmd === "/models"));
  assert.ok(slashCommandsFor("codebuddy").some((c) => c.cmd === "/login"));
  assert.deepEqual(slashCommandsFor(null).map((c) => c.cmd), ["/help"]);
});

test("前缀过滤保持表内顺序", () => {
  const list = slashCommandsFor("codex");
  assert.deepEqual(
    filterSlashCommands(list, "re").map((c) => c.cmd),
    ["/review"],
  );
  assert.deepEqual(
    filterSlashCommands(list, "").map((c) => c.cmd),
    list.map((c) => c.cmd),
    "空前缀 = 全量",
  );
  assert.deepEqual(filterSlashCommands(list, "zzz"), []);
});

test("slashQueryOf：/ 开头且无空格无换行才算输入中", () => {
  assert.equal(slashQueryOf("/mod"), "mod");
  assert.equal(slashQueryOf("/"), "");
  assert.equal(slashQueryOf("/model gpt"), null);
  assert.equal(slashQueryOf("/model\nxx"), null);
  assert.equal(slashQueryOf("hello"), null);
  assert.equal(slashQueryOf(""), null);
});

test("mergeSlashCommands：CLI 动态命令优先，已知命令保留中文说明、新增技能/插件展示原生说明", () => {
  assert.deepEqual(mergeSlashCommands("codex", []), slashCommandsFor("codex"));
  const merged = mergeSlashCommands("kimi", [
    { name: "model", description: "Switch active model" },
    { name: "/custom-skill", description: "Run custom skill" },
    { name: "search-docs", inputHint: "query" },
    { name: "MODEL", description: "duplicate ignored" },
  ]);
  assert.deepEqual(merged, [
    { cmd: "/model", hint: "切换模型（吃别名）" },
    { cmd: "/custom-skill", hint: "Run custom skill" },
    { cmd: "/search-docs", hint: "参数：query" },
  ]);
});

test("mergeSlashCommands：过滤双下划线内部命令、常用命令置顶、无说明不重复填 CLI 原生命令", () => {
  const merged = mergeSlashCommands("claude-code", [
    { name: "heapdump" },
    { name: "__remote-workflow" },
    { name: "context" },
    { name: "model" },
    { name: "compact" },
    { name: "custom-tool", description: "自定义工具" },
  ]);
  assert.deepEqual(merged, [
    { cmd: "/model", hint: "切换模型" },
    { cmd: "/compact", hint: "压缩上下文" },
    { cmd: "/context", hint: "查看上下文占用" },
    { cmd: "/custom-tool", hint: "自定义工具" },
    { cmd: "/heapdump", hint: "" },
  ]);
  // 关键词过滤：前缀命中优先于子串命中
  assert.deepEqual(
    filterSlashCommands(
      [
        { cmd: "/security-review", hint: "安全审查改动" },
        { cmd: "/review", hint: "让 Agent 评审改动" },
      ],
      "rev",
    ).map((c) => c.cmd),
    ["/review", "/security-review"],
  );
});
