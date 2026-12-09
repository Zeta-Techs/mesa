import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  describeUnavailableEffort,
  FAVORITE_COMBO_LIMIT,
  filterValidFavorites,
  isCustomAgentOrder,
  isFavoriteTarget,
  moveRailAgentBy,
  normalizeAgentOrder,
  partitionRailAgents,
  profileCardQuota,
  profileCardVendor,
  reorderRailAgentIds,
  searchPickerEntries,
  toggleFavoriteCombo,
} from "../src/chat-model-picker.ts";
import type { Gateway, GatewayBalanceDto, PlanQuotaDto, Profile } from "../src/types.ts";

function makeProfile(over: Partial<Profile> & Pick<Profile, "id" | "agent" | "name">): Profile {
  return {
    id: over.id,
    agent: over.agent,
    name: over.name,
    models: over.models ?? [],
    gatewayId: over.gatewayId ?? null,
    accountType: over.accountType ?? "api",
    env: {},
    extraArgs: [],
    createdAt: 0,
    updatedAt: 0,
    ...over,
  } as Profile;
}

describe("chat-model-picker 收藏搭配与过滤", () => {
  it("收藏与取消收藏按 agent+profile+model 去重，并按上限截断", () => {
    const c1 = { agentId: "claude-code", profileId: "p1", model: "claude-opus-4-6", effort: "high" };
    const c2 = { agentId: "codex", profileId: "p2", model: "gpt-5.4", effort: "xhigh" };
    let list = toggleFavoriteCombo([], c1);
    assert.equal(list.length, 1);
    assert.equal(isFavoriteTarget(list, c1), true);

    list = toggleFavoriteCombo(list, c2);
    assert.equal(list[0].model, "gpt-5.4", "新收藏置顶");

    // 同一 model 不同 effort 再次点击视为取消收藏
    list = toggleFavoriteCombo(list, { ...c1, effort: "low" });
    assert.equal(list.length, 1);
    assert.equal(isFavoriteTarget(list, c1), false);

    // 超上限截断
    let capped = list;
    for (let i = 0; i < FAVORITE_COMBO_LIMIT + 3; i++) {
      capped = toggleFavoriteCombo(capped, {
        agentId: "claude-code",
        profileId: "p1",
        model: `m-${i}`,
        effort: "",
      });
    }
    assert.equal(capped.length, FAVORITE_COMBO_LIMIT);
  });

  it("自动滤掉已删除或隐藏配置的收藏项", () => {
    const profiles = [
      makeProfile({ id: "p1", agent: "claude-code", name: "官方" }),
      makeProfile({ id: "p2", agent: "codex", name: "隐藏的" }),
    ];
    const valid = filterValidFavorites(
      [
        { agentId: "claude-code", profileId: "p1", model: "opus", effort: "high" },
        { agentId: "codex", profileId: "p2", model: "gpt-5.4", effort: "" },
        { agentId: "gemini", profileId: "deleted", model: "pro", effort: "" },
      ],
      profiles,
      ["p2"],
    );
    assert.equal(valid.length, 1);
    assert.equal(valid[0].profileId, "p1");
  });
});

describe("chat-model-picker 左栏 Agent 分组与配置微卡余量", () => {
  it("已安装、有配置或当前选中的进入主轨，其余收进折叠扩展", () => {
    const { primary, extra } = partitionRailAgents({
      agents: [{ id: "claude-code", binaryPath: "/usr/local/bin/claude" }],
      profiles: [makeProfile({ id: "p2", agent: "codex", name: "中转" })],
      currentAgentId: "agy",
    });
    assert.deepEqual(
      primary.map((a) => a.id),
      ["claude-code", "codex", "agy"],
    );
    assert.ok(extra.length >= 6);
    assert.ok(extra.every((a) => !a.installed && a.profileCount === 0));
  });

  it("有订阅余量或钱包余额时返回短读数，无数据时返回 null 不虚构", () => {
    const official = makeProfile({
      id: "p-cc",
      agent: "claude-code",
      name: "官方 Pro",
      accountType: "official",
    });
    const planRows: PlanQuotaDto[] = [
      {
        gatewayId: "official:claude-code",
        gatewayName: "Claude 官方",
        provider: "claude",
        ok: true,
        error: null,
        level: "Pro",
        windows: [{ window: "weekly", usedPercent: 18, resetsAt: null, used: null, total: null }],
        queriedAt: 1,
      },
    ];
    const planBadge = profileCardQuota(official, planRows, [], []);
    assert.deepEqual(planBadge, { shortText: "82%", fullText: "82%", remainPct: 82, tone: "ok" });

    const relay = makeProfile({
      id: "p-gw",
      agent: "claude-code",
      name: "中转站",
      gatewayId: "gw-1",
    });
    const walletRows: GatewayBalanceDto[] = [
      {
        gatewayId: "gw-1",
        gatewayName: "硅基",
        origin: "https://relay.example.com",
        source: "wallet",
        ok: true,
        error: null,
        currency: "CNY",
        remaining: 48.2,
        used: 51.8,
        total: 100,
        unlimited: false,
        expiresAt: null,
        queriedAt: 1,
      },
      {
        gatewayId: "gw-2",
        gatewayName: "大额站",
        origin: "https://big.example.com",
        source: "wallet",
        ok: true,
        error: null,
        currency: "CNY",
        remaining: 4916.46,
        used: 50000,
        total: 54916.46,
        unlimited: false,
        expiresAt: null,
        queriedAt: 1,
      },
    ];
    const walletBadge = profileCardQuota(relay, [], walletRows, []);
    assert.equal(walletBadge?.shortText, "¥48.2");
    assert.equal(walletBadge?.fullText, "¥48.20");
    assert.equal(walletBadge?.remainPct, null, "账户钱包不画误导性占比细条");

    const bigRelay = makeProfile({ id: "p-big", agent: "codex", name: "Codex", gatewayId: "gw-2" });
    const bigBadge = profileCardQuota(bigRelay, [], walletRows, []);
    assert.equal(bigBadge?.shortText, "¥4,916", "大额余额胶囊内省去小数防截断");
    assert.equal(bigBadge?.fullText, "¥4,916.46", "悬停仍保留完整两位小数");
    assert.equal(bigBadge?.remainPct, null);

    const emptyBadge = profileCardQuota(makeProfile({ id: "p-empty", agent: "kimi", name: "无额度" }), [], [], []);
    assert.equal(emptyBadge, null);
  });

  it("按官方账号 / 官方域名 / New API 网关识别供应商图标，认不出的中转返回 null", () => {
    const gateways: Gateway[] = [
      {
        id: "gw-zhipu",
        name: "智谱",
        slots: { anthropic: "https://open.bigmodel.cn/api/anthropic" },
        models: [],
      } as unknown as Gateway,
      {
        id: "gw-newapi",
        name: "Claude 钱包站",
        slots: { anthropic: "https://relay.example.com" },
        walletKeyHint: "sk-****1234",
        models: [],
      } as unknown as Gateway,
      {
        id: "gw-custom",
        name: "自建中转",
        slots: { anthropic: "https://my-private-relay.example.org" },
        models: [],
      } as unknown as Gateway,
    ];

    assert.equal(
      profileCardVendor(
        makeProfile({ id: "p-off", agent: "claude-code", name: "官方账号", accountType: "official" }),
        gateways,
      ),
      "anthropic",
    );
    assert.equal(
      profileCardVendor(
        makeProfile({
          id: "p-glm",
          agent: "claude-code",
          name: "GLM",
          baseUrl: "https://open.bigmodel.cn/api/anthropic",
          gatewayId: "gw-zhipu",
        }),
        gateways,
      ),
      "zhipu",
    );
    assert.equal(
      profileCardVendor(
        makeProfile({
          id: "p-direct",
          agent: "direct-api",
          name: "智谱直连",
          gatewayId: "gw-zhipu",
        }),
        gateways,
      ),
      "zhipu",
    );
    assert.equal(
      profileCardVendor(
        makeProfile({
          id: "p-wallet",
          agent: "claude-code",
          name: "Claude",
          baseUrl: "https://relay.example.com",
          gatewayId: "gw-newapi",
        }),
        gateways,
      ),
      "newapi",
    );
    assert.equal(
      profileCardVendor(
        makeProfile({
          id: "p-custom",
          agent: "claude-code",
          name: "自建中转",
          baseUrl: "https://my-private-relay.example.org",
          gatewayId: "gw-custom",
        }),
        gateways,
      ),
      null,
    );
    assert.equal(profileCardVendor(null, gateways), null);
  });
});

describe("chat-model-picker 全库检索", () => {
  it("支持多词跨 Agent / 配置 / 模型匹配，并优先模型名命中与当前 Agent", () => {
    const profiles = [
      makeProfile({ id: "p1", agent: "claude-code", name: "官方 Pro", models: ["claude-opus-4-6", "claude-sonnet-4-6"] }),
      makeProfile({ id: "p2", agent: "claude-code", name: "硅基中转", models: ["deepseek-r1"] }),
      makeProfile({ id: "p3", agent: "codex", name: "ChatGPT Plus", models: ["gpt-5.4", "gpt-5.4-mini"] }),
      makeProfile({ id: "p4", agent: "codex", name: "隐藏连接", models: ["gpt-5.4"] }),
    ];

    const hits = searchPickerEntries({
      query: "gpt 5.4",
      profiles,
      hiddenProfiles: ["p4"],
      currentAgentId: "claude-code",
    });
    assert.deepEqual(
      hits.map((h) => `${h.profileId}:${h.model}`),
      ["p3:gpt-5.4", "p3:gpt-5.4-mini"],
    );

    const byProfile = searchPickerEntries({
      query: "硅基",
      profiles,
      currentAgentId: "claude-code",
    });
    assert.equal(byProfile.length, 1);
    assert.equal(byProfile[0].model, "deepseek-r1");

    const scoped = searchPickerEntries({
      query: "gpt",
      profiles,
      allowedAgents: ["claude-code"],
      currentAgentId: "claude-code",
    });
    assert.equal(scoped.length, 0);
  });
});

describe("chat-model-picker 左侧 Agent 自定义排序", () => {
  it("归一化保留有效自定义顺序并自动补齐未列出的 Agent", () => {
    const norm = normalizeAgentOrder(["codex", "agy", "unknown", "codex"]);
    assert.equal(norm[0], "codex");
    assert.equal(norm[1], "agy");
    assert.equal(norm[2], "claude-code");
    assert.equal(isCustomAgentOrder(norm), true);
    assert.equal(isCustomAgentOrder(normalizeAgentOrder(null)), false);
  });

  it("在可见子集内拖拽重排与方向微调，不打乱未显示扩展项顺序", () => {
    const base = normalizeAgentOrder(null);
    const visible = ["claude-code", "codex", "agy"];
    const dragged = reorderRailAgentIds(base, visible, 2, 0);
    const { primary } = partitionRailAgents({
      agents: [
        { id: "claude-code", binaryPath: "/bin/claude" },
        { id: "codex", binaryPath: "/bin/codex" },
        { id: "agy", binaryPath: "/bin/agy" },
      ],
      profiles: [],
      currentAgentId: "claude-code",
      agentOrder: dragged,
    });
    assert.deepEqual(
      primary.map((a) => a.id),
      ["agy", "claude-code", "codex"],
    );

    const movedDown = moveRailAgentBy(dragged, ["agy", "claude-code", "codex"], "agy", "down");
    assert.deepEqual(
      partitionRailAgents({
        agents: [
          { id: "claude-code", binaryPath: "/bin/claude" },
          { id: "codex", binaryPath: "/bin/codex" },
          { id: "agy", binaryPath: "/bin/agy" },
        ],
        profiles: [],
        currentAgentId: "claude-code",
        agentOrder: movedDown,
      }).primary.map((a) => a.id),
      ["claude-code", "agy", "codex"],
    );

    const toTop = moveRailAgentBy(movedDown, ["claude-code", "agy", "codex"], "codex", "top");
    assert.equal(toTop[0], "codex");
  });
});

describe("chat-model-picker 不可调思考档原因文案", () => {
  it("按后端原因码返回准确徽标与说明，不把不同原因混写成自动分配", () => {
    assert.deepEqual(describeUnavailableEffort("not_thinking", "Claude Code"), {
      label: "不支持",
      note: "当前模型不带思考功能，无需调档",
    });
    assert.equal(describeUnavailableEffort("toggle_only", "Qwen Code").label, "仅开关");
    assert.match(describeUnavailableEffort("protocol_unsupported", "Kimi Code").note, /自家协议/);
    assert.match(describeUnavailableEffort("grok_undeclared", "Grok").note, /config\.toml/);
    assert.equal(
      describeUnavailableEffort("probe_failed", "Codex", "实测该网关会丢弃 effort 参数").note,
      "实测该网关会丢弃 effort 参数",
    );
    assert.match(describeUnavailableEffort("cli_unsupported", "CodeBuddy").note, /暂不支持手动调思考档/);
    assert.equal(describeUnavailableEffort("persist_only", "Gemini").label, "仅全局生效");
    assert.match(describeUnavailableEffort("persist_only", "Gemini").note, /设为全局/);
    assert.equal(describeUnavailableEffort("model_no_levels", "Antigravity").label, "无分档");
  });
});
