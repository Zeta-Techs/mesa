import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  formatSecretInjectedNotice,
  normalizeSecretVarName,
  validateSecretVarName,
} from "../src/session-secrets.ts";
import { parseMesaCardSpec } from "../src/chat-cards.ts";

describe("session-secrets helpers", () => {
  it("normalizes and validates custom script env var names while blocking reserved ones", () => {
    assert.equal(normalizeSecretVarName(" ncbi_api_key "), "NCBI_API_KEY");
    assert.equal(validateSecretVarName("NCBI_API_KEY"), null);
    assert.equal(validateSecretVarName("hf_token_1"), null);

    assert.notEqual(validateSecretVarName(""), null);
    assert.notEqual(validateSecretVarName("1ABC"), null);
    assert.notEqual(validateSecretVarName("BAD-KEY"), null);
    assert.notEqual(validateSecretVarName("PATH"), null);
    assert.notEqual(validateSecretVarName("OPENAI_API_KEY"), null);
    assert.notEqual(validateSecretVarName("DYLD_INSERT_LIBRARIES"), null);
    assert.notEqual(validateSecretVarName("MESA_PYTHON"), null);
  });

  it("formats a plaintext-free injection notice referencing only variable name and 0600 env file", () => {
    const notice = formatSecretInjectedNotice("ncbi_api_key", "/tmp/secrets-abc.env");
    assert.match(notice, /\$NCBI_API_KEY/);
    assert.match(notice, /\/tmp\/secrets-abc\.env/);
    assert.match(notice, /明文未写入对话记录/);
  });

  it("parses mesa-card secret specs and rejects reserved env var names", () => {
    const valid = parseMesaCardSpec(
      JSON.stringify({ type: "secret", varName: "ncbi_api_key", title: "提供 NCBI Key" }),
    );
    assert.ok(valid);
    assert.equal(valid.type, "secret");
    if (valid.type === "secret") {
      assert.equal(valid.varName, "NCBI_API_KEY");
    }
    const blocked = parseMesaCardSpec(
      JSON.stringify({ type: "secret", varName: "OPENAI_API_KEY" }),
    );
    assert.equal(blocked, null);
  });
});
