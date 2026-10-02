import assert from "node:assert/strict";
import test from "node:test";

import { groupBudgetItems } from "./budget-item-groups.ts";

test("groups budget items by group display order and item display order", () => {
  const groups = groupBudgetItems(
    [
      { id: "item-interest", name: "興趣", legacy_id: null, legacy_name: "28. 興趣", budget_group_id: "interest", display_order: 28 },
      { id: "item-purchase", name: "寶可夢採購", legacy_id: null, legacy_name: "40. 寶可夢採購", budget_group_id: "purchase", display_order: 40 },
      { id: "item-home", name: "老公家用", legacy_id: null, legacy_name: "01. 老公家用", budget_group_id: "home", display_order: 1 }
    ],
    [
      { id: "purchase", name: "採購", display_order: 40 },
      { id: "interest", name: "興趣", display_order: 28 },
      { id: "home", name: "家庭", display_order: 1 }
    ]
  );

  assert.deepEqual(groups.map((group) => group.name), ["家庭", "興趣", "採購"]);
  assert.deepEqual(groups[2]?.items.map((item) => item.label), ["40. 寶可夢採購"]);
});

test("keeps items with no matching group in an ungrouped section", () => {
  const groups = groupBudgetItems(
    [{ id: "legacy", name: "未分類", legacy_id: null, legacy_name: null, budget_group_id: "missing", display_order: 99 }],
    []
  );

  assert.deepEqual(groups, [{ id: "ungrouped", name: "未分群", items: [{ id: "legacy", label: "未分類" }] }]);
});
