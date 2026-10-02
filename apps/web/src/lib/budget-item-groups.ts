export type BudgetItemOption = {
  id: string;
  name: string | null;
  legacy_id: string | null;
  legacy_name: string | null;
  budget_group_id: string | null;
  display_order: number | null;
};

export type BudgetGroupOption = {
  id: string;
  name: string;
  display_order: number;
};

export type GroupedBudgetItems = {
  id: string;
  name: string;
  items: Array<{ id: string; label: string }>;
};

export function getBudgetItemLabel(item: Pick<BudgetItemOption, "name" | "legacy_id" | "legacy_name">): string {
  return item.legacy_name ?? item.legacy_id ?? item.name ?? "";
}

export function groupBudgetItems(items: BudgetItemOption[], groups: BudgetGroupOption[]): GroupedBudgetItems[] {
  const groupById = new Map(groups.map((group) => [group.id, group]));
  const itemsByGroup = new Map<string, BudgetItemOption[]>();

  for (const item of items) {
    const groupId = item.budget_group_id && groupById.has(item.budget_group_id) ? item.budget_group_id : "ungrouped";
    const groupedItems = itemsByGroup.get(groupId) ?? [];
    groupedItems.push(item);
    itemsByGroup.set(groupId, groupedItems);
  }

  const orderedGroups = [
    ...groups
      .filter((group) => itemsByGroup.has(group.id))
      .sort((left, right) => left.display_order - right.display_order || left.name.localeCompare(right.name)),
    ...(itemsByGroup.has("ungrouped") ? [{ id: "ungrouped", name: "未分群", display_order: Number.MAX_SAFE_INTEGER }] : [])
  ];

  return orderedGroups.map((group) => ({
    id: group.id,
    name: group.name,
    items: (itemsByGroup.get(group.id) ?? [])
      .sort((left, right) => (left.display_order ?? Number.MAX_SAFE_INTEGER) - (right.display_order ?? Number.MAX_SAFE_INTEGER) || getBudgetItemLabel(left).localeCompare(getBudgetItemLabel(right)))
      .map((item) => ({ id: item.id, label: getBudgetItemLabel(item) }))
  }));
}
