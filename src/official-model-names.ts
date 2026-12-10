/** 官方账号模型别名的显示（2026-10-28 用户：Claude 官方账号要看到具体模型名，且别靠写死的对照表）。纯逻辑，tests/official-model-names.test.ts。
 *  对照表由后端按本机 CLI 版本实测（model_aliases.rs：本机假接口记下 `claude -p --model opus` 实际请求的型号），
 *  CLI 升级后自动重测；这里只负责显示。启动时照旧传别名，由 CLI 自己换算。没测出来就原样显示别名，不猜 */

/** {agent: {别名: 完整型号}}，后端 official_model_aliases 给 */
export type OfficialAliasTable = Record<string, Record<string, string>>;

/** 模型列显示什么、悬停说什么 */
export function officialModelLabel(
  agent: string,
  model: string,
  aliases: OfficialAliasTable,
): { text: string; tip: string } {
  if (agent === "claude-code" && model === "default") {
    return { text: "CLI 默认", tip: "default：不指定模型，用 Claude Code 按你的账号选的默认模型" };
  }
  if (agent === "gemini" && model === "auto") {
    return { text: "CLI 默认", tip: "auto：Gemini CLI 按每次请求自动在 pro 与 flash-lite 之间挑" };
  }
  const full = aliases[agent]?.[model];
  if (!full) return { text: model, tip: model };
  // Gemini 是按 API Key 方式实测的，Google 账号登录时 CLI 可能另选
  const caveat = agent === "gemini" ? "；用 Google 账号登录时 Gemini CLI 可能另选型号" : "";
  return {
    text: full,
    tip: `${full}（启动时传简称 ${model}，由 CLI 换成当时最新的型号；本机这一版 CLI 实测${caveat}）`,
  };
}

/**
 * 把会话记录里的完整模型名反查回官方账号名单里的条目（如 `claude-opus-5-5` → `opus`、`gemini-3.8-flash` → `flash`）。
 * 优先精确命中，再查实测别名表（多个别名指向同一型号时优先名字含该家族词的），最后回落常见家族简称。
 */
export function matchOfficialModelAlias(
  agent: string,
  model: string,
  candidates: readonly string[],
  aliases?: OfficialAliasTable | null,
): string | undefined {
  const m = model.trim().toLowerCase();
  if (!m || candidates.length === 0) return undefined;
  const exact = candidates.find((c) => c.trim().toLowerCase() === m);
  if (exact) return exact;

  const agentAliases = aliases?.[agent];
  if (agentAliases) {
    const hits = candidates.filter((c) => {
      const target = agentAliases[c]?.trim().toLowerCase();
      return Boolean(target && target === m);
    });
    if (hits.length > 0) {
      const tokenHit = hits.find((c) => {
        const k = c.trim().toLowerCase();
        return m.includes(`-${k}-`) || m.endsWith(`-${k}`) || m.startsWith(`${k}-`) || m === k;
      });
      return tokenHit ?? hits[0];
    }
  }

  if (agent === "claude-code") {
    for (const fam of ["opus", "sonnet", "haiku", "fable"]) {
      if (m.includes(`-${fam}-`) || m.endsWith(`-${fam}`)) {
        const hit = candidates.find((c) => c.trim().toLowerCase() === fam);
        if (hit) return hit;
      }
    }
  } else if (agent === "gemini") {
    for (const fam of ["flash-lite", "flash", "pro"]) {
      if (m.includes(`-${fam}-`) || m.endsWith(`-${fam}`)) {
        const hit = candidates.find((c) => c.trim().toLowerCase() === fam);
        if (hit) return hit;
      }
    }
  }
  return undefined;
}
