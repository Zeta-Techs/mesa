import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { ASIDE_NATIVE_AGENTS } from "../src/chat-aside.ts";
import { findCitations } from "../src/chat-cite.ts";
import { imageGenDirective, stripImageGenDirective } from "../src/chat-image-gen.ts";
import { classifyPaneReadonlyLevel } from "../src/collab-desk.ts";
import { INSPECT_AGENTS as CONSULT_INSPECT } from "../src/consult.ts";
import { WALLET_HOSTS } from "../src/gateway-balance.ts";
import { probeCandidateRank } from "../src/gateway-draft.ts";
import type { GatewaySlotName } from "../src/gateway-slot.ts";
import {
  MAX_ACTIVE_AUTO_PER_PROJECT,
  MAX_AUTO_INBOX_ROUNDS_PER_STEP_DAY,
  MAX_GLOBAL_CONCURRENT_AUTO,
  orderKindForStepKind,
} from "../src/group-auto-relay.ts";
import { entryPassesFilter } from "../src/lit-watch.ts";
import { isRoutineFailure } from "../src/mesa-errors.ts";
import { parseCapsOverrideForm } from "../src/model-caps-override.ts";
import { packStepsForProject } from "../src/pack-add.ts";
import { parsePricingFile, pricingRowProblem, serializePricingRows } from "../src/pricing-rows.ts";
import { INSPECT_AGENTS as ASSISTANT_INSPECT } from "../src/project-assistant.ts";
import { REVIEWER_INSPECT_AGENTS } from "../src/reviewer.ts";
import { splitLaunchPrompt } from "../src/project-context.ts";
import { assignMemberAvatars, shortStepName } from "../src/project-group.ts";
import { readerReuseKey, type GlossaryEntry } from "../src/reader.ts";
import { includedMdLine, parseIncludedRecords, recordToZoteroRis } from "../src/screening-review.ts";
import { collapseCarriageReturns } from "../src/stream-text.ts";
import { applyStepParams, paramValueProblem } from "../src/task-packs.ts";
import type { GatewayModel } from "../src/types.ts";

// 前后端各写一份的小名单：直接读 Rust 源码逐字比对，改一边忘了另一边这里会红
function rustList(file: string, name: string): string[] {
  const src = readFileSync(`src-tauri/src/${file}`, "utf8");
  const m = new RegExp(`const ${name}: &\\[&str\\] = &\\[([^\\]]*)\\]`).exec(src);
  assert.ok(m, `${file} 里找不到 ${name}`);
  return [...m[1].matchAll(/"([^"]+)"/g)].map((x) => x[1]);
}

function rustUsizeConst(file: string, name: string): number {
  const src = readFileSync(`src-tauri/src/${file}`, "utf8");
  const m = new RegExp(`const ${name}: usize = (\\d+);`).exec(src);
  assert.ok(m, `${file} 里找不到 usize 常量 ${name}`);
  return Number(m[1]);
}

const contracts = JSON.parse(readFileSync("tests/fixtures/mirror-contracts.json", "utf8"));

test("能只读看项目的五家：研讨、项目助手、审稿人、侧边提问与后端两处一致", () => {
  const rustConsult = rustList("consult.rs", "INSPECT_AGENTS");
  assert.deepEqual(rustList("ask_aside.rs", "NATIVE_INSPECT_AGENTS"), rustConsult);
  assert.deepEqual([...CONSULT_INSPECT], rustConsult);
  assert.deepEqual([...ASSISTANT_INSPECT], rustConsult);
  assert.deepEqual([...ASIDE_NATIVE_AGENTS], rustConsult);
  assert.deepEqual([...REVIEWER_INSPECT_AGENTS], rustConsult);
});

test("网关余额出卡的站点名单与后端 gateway_balance.rs 一致", () => {
  assert.deepEqual([...WALLET_HOSTS], rustList("gateway_balance.rs", "WALLET_HOSTS"));
});

test("stream-text / chat-cite / mesa-errors 与后端共读 mirror-contracts.json 逐条一致", () => {
  for (const c of contracts.collapseCr) {
    assert.equal(collapseCarriageReturns(c.input), c.expect);
  }
  for (const c of contracts.citeKeys) {
    const got = [...new Set(findCitations(c.text).flatMap((h) => h.items.map((i) => i.key)))].sort();
    assert.deepEqual(got, c.keys, c.text);
  }
  for (const c of contracts.routineFailures) {
    assert.equal(isRoutineFailure(c.message), c.routine, c.message);
  }
});

test("task-packs / pack-add 与后端 projects.rs & task_packs.rs 同口径", () => {
  for (const c of contracts.paramProblems) {
    assert.equal(paramValueProblem(c.kind || undefined, c.value) === null, c.ok, `${c.kind}:${c.value}`);
  }
  // machine: 验收行绝不被 applyStepParams 改写（与 task_packs.rs step_texts 一致）
  const step = applyStepParams({
    name: "整理",
    workspaceName: "clean",
    brief: "输出到 {param:dir}",
    expectedArtifacts: [],
    acceptanceCriteria: ["machine:exists:{param:dir}/out.csv", "核对 {param:dir} 行数"],
    params: [{ key: "dir", label: "目录", kind: "path", value: "data/clean" }],
  });
  assert.equal(step.brief, "输出到 data/clean");
  assert.deepEqual(step.acceptanceCriteria, [
    "machine:exists:{param:dir}/out.csv",
    "核对 data/clean 行数",
  ]);
  const rustPacks = readFileSync("src-tauri/src/task_packs.rs", "utf8");
  assert.match(rustPacks, /!c\.trim_start\(\)\.starts_with\("machine:"\)/);

  const mapped = packStepsForProject(
    {
      id: "pack-demo",
      params: [
        { key: "p1", label: "主题", value: "默认" },
        { key: "p2", label: "阈值", value: "10" },
      ],
      steps: [{ name: "步骤一", workspaceName: "s1", brief: "b", expectedArtifacts: [] }],
    },
    { p1: "  新主题  " },
  );
  assert.equal(mapped[0].pack, "pack-demo");
  assert.deepEqual(
    mapped[0].params?.map((p) => p.value),
    ["新主题", "10"],
  );
  assert.match(rustPacks, /fn steps_for_project[\s\S]{0,260}v\.trim\(\)\.to_string\(\)/);
});

test("project-group / group-auto-relay 与后端 project_group.rs & delegation.rs 封顶及短名头像一致", () => {
  assert.equal(MAX_ACTIVE_AUTO_PER_PROJECT, rustUsizeConst("delegation.rs", "MAX_ACTIVE_AUTO_PER_PROJECT"));
  assert.equal(MAX_GLOBAL_CONCURRENT_AUTO, rustUsizeConst("delegation.rs", "MAX_GLOBAL_CONCURRENT_AUTO"));
  assert.equal(
    MAX_AUTO_INBOX_ROUNDS_PER_STEP_DAY,
    rustUsizeConst("delegation.rs", "MAX_AUTO_INBOX_ROUNDS_PER_STEP_DAY"),
  );
  for (const c of contracts.stepKindOrders) {
    assert.equal(orderKindForStepKind(c.stepKind), c.autoOrder, c.stepKind);
  }
  for (const c of contracts.shortStepNames) {
    assert.equal(shortStepName(c.name), c.short, c.name);
  }
  for (const c of contracts.memberAvatars) {
    const inputs = c.steps.map((name: string) => ({ name, shortName: shortStepName(name) }));
    assert.deepEqual(assignMemberAvatars(inputs), c.avatars);
  }
});

test("lit-watch / reader / chat-image-gen / project-context 与后端共读夹具一致", () => {
  for (const c of contracts.litWatchFilter) {
    assert.equal(entryPassesFilter(c.metrics, c.filter), c.pass);
  }
  for (const c of contracts.readerReuseKeys) {
    const key = readerReuseKey(c.projectRoot, c.pdfPath);
    assert.equal(key, `reader:${c.projectRoot}\n${c.pdfPath}`);
  }
  const sampleGlossary: GlossaryEntry = { term: "SEI", meaning: "固态电解质界面膜", source: "第 1 页" };
  const rustReader = readFileSync("src-tauri/src/reader.rs", "utf8");
  assert.match(rustReader, /\| 术语 \| 释义 \| 出处 \|/);
  assert.deepEqual(Object.keys(sampleGlossary).sort(), ["meaning", "source", "term"]);

  for (const c of contracts.imageGenDirectives) {
    const full = `${imageGenDirective(c.models, c.edit)}\n${c.said}`;
    assert.equal(stripImageGenDirective(full), c.said);
  }
  for (const c of contracts.launchPacks) {
    assert.equal(splitLaunchPrompt(c.raw).said, c.said);
  }
});

test("pricing-rows / gateway-draft / model-caps-override / screening-review 与后端及脚本契约一致", () => {
  for (const c of contracts.pricingEntries) {
    if (!c.ok) {
      const problem = pricingRowProblem({
        prefix: c.key,
        currency: "USD",
        input: String(Array.isArray(c.raw) ? c.raw[0] : c.raw.input),
        output: String(Array.isArray(c.raw) ? c.raw[1] : c.raw.output),
        cacheRead: "",
        cacheWrite: "",
      });
      assert.notEqual(problem, null, c.key);
      continue;
    }
    const parsed = parsePricingFile(JSON.stringify({ [c.key]: c.raw }));
    assert.equal(parsed.rows.length, 1);
    assert.equal(parsed.rows[0].currency === "CNY", c.cny);
    assert.equal(Number(parsed.rows[0].input), c.input);
    assert.equal(Number(parsed.rows[0].output), c.output);
    const roundtrip = JSON.parse(serializePricingRows(parsed.rows, null));
    assert.deepEqual(roundtrip[c.key], c.raw);
  }

  for (const c of contracts.probeRanks) {
    const m: GatewayModel = {
      id: c.id,
      source: "fetched",
      status: c.status,
      lastSeenAt: null,
      catalogSlot: c.catalogSlot,
      temperature: null,
      topP: null,
      maxOutputTokens: null,
      reasoningEffort: null,
    };
    assert.equal(probeCandidateRank(m, c.slot as GatewaySlotName), c.rank, `${c.id}@${c.slot}`);
  }

  for (const c of contracts.capsContext) {
    const res = parseCapsOverrideForm({ context: c.context, thinking: "", vision: "" });
    assert.equal(res.ok, c.ok, c.context);
    if (res.ok) assert.equal(res.fields.context, c.value);
  }

  const pyScript = readFileSync("src-tauri/resources/skills/lit-search/scripts/lit_records.py", "utf8");
  assert.match(pyScript, /def ris_block\(/);
  assert.match(pyScript, /def md_line\(/);
  const [rec] = parseIncludedRecords(
    JSON.stringify([
      {
        id: "10.1038/test",
        title: "Catalyst Study",
        authors: ["Smith, John"],
        year: "2024",
        venue: "Nature",
        issue: "待补",
        decision: "included",
        reason: "纳入",
      },
    ]),
  );
  assert.ok(!recordToZoteroRis(rec).includes("待补"), "待补占位不进 RIS 标签");
  assert.equal(
    includedMdLine(rec),
    "Catalyst Study — Smith, John, 2024 — Nature — https://doi.org/10.1038/test",
  );
});

test("collab-desk 十家 CLI 只读能力表与后端 agent_dispatch.rs 同口径", () => {
  const rustSrc = readFileSync("src-tauri/src/agent_dispatch.rs", "utf8");
  const nativeBlock = /if native_mode \{[\s\S]*?return match agent_id \{([\s\S]*?)\};[\s\S]*?\}/.exec(rustSrc);
  const tuiBlock = /match agent_id \{([^}]*ReadonlyCapability::Hard[^}]*)\}\s*\}\s*\/\//.exec(rustSrc);
  assert.ok(nativeBlock && tuiBlock, "agent_dispatch.rs 找不到 classify_readonly_capability 分支");
  const nativeHard = [...nativeBlock[1].matchAll(/"([^"]+)"/g)].map((m) => m[1]);
  const tuiHard = [...tuiBlock[1].matchAll(/"([^"]+)"/g)].map((m) => m[1]);
  for (const agent of [...new Set([...nativeHard, "custom-cli"])]) {
    assert.equal(
      classifyPaneReadonlyLevel(agent, "discuss", true),
      nativeHard.includes(agent) ? "hard" : "soft",
      `native:${agent}`,
    );
    assert.equal(
      classifyPaneReadonlyLevel(agent, "discuss", false),
      tuiHard.includes(agent) ? "hard" : "soft",
      `tui:${agent}`,
    );
    assert.equal(classifyPaneReadonlyLevel(agent, "ask", true), "writable", `writable:${agent}`);
  }
});
