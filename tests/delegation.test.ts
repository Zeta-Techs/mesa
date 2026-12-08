import test from "node:test";
import assert from "node:assert/strict";
import {
  ALWAYS_ASK_KINDS,
  DELEGATION_ITEMS,
  toggleDelegationKind,
  type DelegationConfigDto,
} from "../src/delegation.ts";

test("toggleDelegationKind refuses to enable ALWAYS_ASK_KINDS and persists opt-in toggles", () => {
  const defaultAutoKinds = DELEGATION_ITEMS.filter((i) => i.tier === "default_auto").map(
    (i) => i.kind,
  );
  const base: DelegationConfigDto = {
    configured: true,
    paused: false,
    autoAllowed: [...defaultAutoKinds],
    dismissedPromotions: [],
    cleanApprovals: {},
  };
  assert.equal(base.autoAllowed.length, defaultAutoKinds.length);
  for (const locked of ALWAYS_ASK_KINDS) {
    const after = toggleDelegationKind(base, locked, true);
    assert.ok(!after.autoAllowed.includes(locked), `${locked} 永远不能放开`);
  }

  const withOutline = toggleDelegationKind(base, "revise_outline", true);
  assert.ok(withOutline.autoAllowed.includes("revise_outline"));
  const removed = toggleDelegationKind(withOutline, "search_lit", false);
  assert.ok(!removed.autoAllowed.includes("search_lit"));
});
