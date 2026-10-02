import { groupBudgetItems, type BudgetGroupOption, type BudgetItemOption } from "@/lib/budget-item-groups";

export function BudgetItemOptionGroups({
  budgetItems,
  budgetGroups
}: {
  budgetItems: BudgetItemOption[];
  budgetGroups: BudgetGroupOption[];
}) {
  return groupBudgetItems(budgetItems, budgetGroups).map((group) => (
    <optgroup key={group.id} label={group.name}>
      {group.items.map((item) => <option key={item.id} value={item.id}>{item.label}</option>)}
    </optgroup>
  ));
}
