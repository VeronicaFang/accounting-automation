import assert from "node:assert/strict";

import * as dashboardFilters from "./dashboard-filters.ts";
import type { ExpenseRecord } from "@/lib/types";

import {
  addMonths,
  buildAnnualDashboardMonths,
  expenseMatchesFilters,
  filterExpensesByPaymentScheduleIds,
  filterCashFlowMonthsByYear,
  filterFutureBills,
  filterHistoricalBills,
  filterStatementBills,
  filterEstimatedBills,
  getCashFlowAvailableYears,
  getDefaultExpenseMonths,
  monthKeyFromDateValue,
  summarizeAnnualFinancialOverview,
  summarizeCashFlowMonths,
  summarizeOverBudgetItems,
  summarizeSpendingCapacity
} from "./dashboard-filters.ts";

assert.equal(monthKeyFromDateValue(new Date("2026-06-23T12:00:00+08:00")), "2026-06");
assert.equal(addMonths("2026-01", -1), "2025-12");
assert.deepEqual(getDefaultExpenseMonths("2026-06"), ["2026-06", "2026-05"]);

const bills = [
  { id: "jan", month: "2026-01", creditCardId: "card-1", creditCardName: "CTBC", estimatedAmount: 100, paymentDate: "2026-01-17", cutoffLabel: "", status: "estimated" as const, scheduleCount: 1 },
  { id: "jun", month: "2026-06", creditCardId: "card-2", creditCardName: "Union", estimatedAmount: 300, statementAmount: 250, paymentDate: "2026-06-17", cutoffLabel: "", status: "statement_received" as const, scheduleCount: 2 },
  { id: "jul", month: "2026-07", creditCardId: "card-3", creditCardName: "Cathay", estimatedAmount: 500, paymentDate: "2026-07-17", cutoffLabel: "", status: "estimated" as const, scheduleCount: 3 }
];

assert.deepEqual(filterFutureBills(bills, "2026-06").map((bill) => bill.id), ["jun", "jul"]);
assert.deepEqual(filterHistoricalBills(bills, "2026-06").map((bill) => bill.id), ["jan"]);
assert.deepEqual(filterStatementBills(bills).map((bill) => bill.id), ["jun"]);
assert.deepEqual(filterEstimatedBills(bills).map((bill) => bill.id), ["jan", "jul"]);

const expense = {
  id: "expense-1",
  consumptionDate: "2026-06-12",
  budgetMonth: "2026-06",
  merchantName: "Shopee Taiwan",
  itemDescription: "USB cable",
  budgetItemId: "budget-1",
  budgetItemName: "10. Daily",
  amount: 120,
  paymentToolType: "credit_card" as const,
  creditCardName: "Union",
  status: "active"
};

assert.equal(expenseMatchesFilters(expense, { month: "2026-06", creditCardName: "Union", query: "usb" }), true);
assert.equal(expenseMatchesFilters(expense, { merchantTag: "shopee" }), true);
assert.equal(expenseMatchesFilters(expense, { month: "2026-05" }), false);
assert.equal(expenseMatchesFilters(expense, { paymentToolType: "credit_card" }), true);
assert.equal(expenseMatchesFilters(expense, { paymentToolType: "cash" }), false);
assert.equal(expenseMatchesFilters(expense, { budgetItemName: "10. Daily" }), true);
assert.equal(expenseMatchesFilters(expense, { budgetItemName: "24. Food" }), false);

const invoiceExpense = {
  ...expense,
  id: "expense-invoice",
  invoiceNumber: "AB12345678"
};
const manualExpense = {
  ...expense,
  id: "expense-manual"
};
const blankInvoiceExpense = {
  ...expense,
  id: "expense-blank-invoice",
  invoiceNumber: "   "
};

assert.equal(expenseMatchesFilters(invoiceExpense, { sourceType: "invoice" }), true);
assert.equal(expenseMatchesFilters(invoiceExpense, { sourceType: "manual" }), false);
assert.equal(expenseMatchesFilters(manualExpense, { sourceType: "manual" }), true);
assert.equal(expenseMatchesFilters(manualExpense, { sourceType: "invoice" }), false);
assert.equal(expenseMatchesFilters(blankInvoiceExpense, { sourceType: "manual" }), true);
assert.equal(expenseMatchesFilters(blankInvoiceExpense, { sourceType: "invoice" }), false);
assert.equal(expenseMatchesFilters(invoiceExpense, { month: "2026-05", sourceType: "invoice" }), false);
assert.equal(expenseMatchesFilters(invoiceExpense, { query: "not found", sourceType: "invoice" }), false);

const oldInvoiceExpense = {
  ...invoiceExpense,
  id: "expense-old-invoice",
  consumptionDate: "2024-12-31",
  budgetMonth: "2024-12",
  merchantName: "Legacy Bookstore",
  itemDescription: "Archived receipt"
};

assert.equal(
  expenseMatchesFilters(oldInvoiceExpense, { query: "archived", sourceType: "invoice" }),
  true,
  "omitting month and months must leave all months available"
);
assert.equal(
  expenseMatchesFilters(oldInvoiceExpense, { query: "archived", sourceType: "manual" }),
  false,
  "source filters must remain mutually exclusive across years"
);

assert.equal(dashboardFilters.getExpenseSourceType(invoiceExpense), "invoice");
assert.equal(dashboardFilters.getExpenseSourceType(blankInvoiceExpense), "manual");
const installmentExpense = {
  ...expense,
  id: "expense-installment",
  amount: 13510,
  isInstallment: true
};

assert.equal(
  expenseMatchesFilters(installmentExpense, {
    billMonth: "2026-06",
    creditCardCutoffDay: 25,
    creditCardName: "Union"
  }),
  false,
  "帳單鑽取應由 payment_schedules 顯示分期本期金額，不應顯示原始消費總額"
);

const scheduleLinkedExpense = {
  ...expense,
  id: "expense-aug-6",
  consumptionDate: "2026-08-06",
  budgetMonth: "2026-08",
  amount: 15,
  creditCardName: "CTBC"
};
const groupedInvoiceExpense = {
  ...expense,
  id: "invoice-line-1",
  paymentParentExpenseId: "invoice-parent-1"
};

assert.deepEqual(
  filterExpensesByPaymentScheduleIds([scheduleLinkedExpense], ["expense-aug-6"]).map((item) => item.id),
  ["expense-aug-6"],
  "帳單鑽取應依 payment_schedules 的實際關聯顯示，不應以目前結帳日重新推算"
);
assert.deepEqual(
  filterExpensesByPaymentScheduleIds([groupedInvoiceExpense], ["invoice-parent-1"]).map((item) => item.id),
  ["invoice-line-1"],
  "發票品項應可透過付款父消費 ID 對應帳單排程"
);

assert.equal(
  typeof (dashboardFilters as Record<string, unknown>).buildInstallmentScheduleQuery,
  "function",
  "分期帳單查詢需要可測試的查詢條件產生器"
);

const installmentQuery = dashboardFilters.buildInstallmentScheduleQuery("2026-06", "card-fubon");
assert.equal(installmentQuery.cash_flow_month, "eq.2026-06");
assert.equal(installmentQuery.credit_card_id, "eq.card-fubon");
assert.equal(installmentQuery.payment_status, "in.(estimated,reconciled,paid)", "已刪除、修正或沖銷的付款排程不應顯示在本月應繳清單");
assert.equal(installmentQuery.payment_sequence, undefined, "帳單鑽取必須包含第 1 期");

const annual = buildAnnualDashboardMonths(
  2026,
  [{ month: "2026-06", income: 1000, cashExpense: 100, estimatedCardPayment: 0, netFlow: 900 }],
  bills
);

assert.equal(annual[5].month, "2026-06");
assert.equal(annual[5].estimatedSpend, 350);
assert.equal(annual[5].cardPayment, 250);
assert.equal(annual[5].income, 1000);
assert.equal(annual[5].netFlow, 650);


const cashFlowMonths = [
  { month: "2025-12", income: 500, cashExpense: 100, estimatedCardPayment: 50, netFlow: 350, endingBalance: 350 },
  { month: "2026-01", income: 1000, cashExpense: 200, estimatedCardPayment: 150, netFlow: 650, endingBalance: 1000 },
  { month: "2026-02", income: 900, cashExpense: 300, estimatedCardPayment: 120, actualCardPayment: 100, netFlow: 500, endingBalance: 1500 }
];

assert.deepEqual(getCashFlowAvailableYears(cashFlowMonths), ["2026", "2025"]);
assert.deepEqual(filterCashFlowMonthsByYear(cashFlowMonths, "2026").map((month) => month.month), ["2026-01", "2026-02"]);
assert.deepEqual(summarizeCashFlowMonths(filterCashFlowMonthsByYear(cashFlowMonths, "2026")), {
  income: 1900,
  cashExpense: 500,
  cardPayment: 250,
  netFlow: 1150,
  endingBalance: 1500
});

const overBudgetSummary = summarizeOverBudgetItems([
  { id: "ok", groupName: "living", itemName: "daily goods", annualBudget: 1000, usedAmount: 900, remainingAmount: 100, usageRatio: 0.9, severity: "normal" },
  { id: "over-a", groupName: "entertainment", itemName: "subscription", annualBudget: 1000, usedAmount: 1300, remainingAmount: -300, usageRatio: 1.3, severity: "over_budget" },
  { id: "over-b", groupName: "transport", itemName: "taxi", annualBudget: 500, usedAmount: 900, remainingAmount: -400, usageRatio: 1.8, severity: "over_budget" }
]);

assert.deepEqual(overBudgetSummary.items.map((item) => item.id), ["over-b", "over-a"]);
assert.equal(overBudgetSummary.totalOverrun, 700);

const annualFinancialSummary = summarizeAnnualFinancialOverview(
  [
    { month: "2026-01", income: 1000, estimatedSpend: 600, cardPayment: 250, netFlow: 400 },
    { month: "2026-02", income: 900, estimatedSpend: 550, cardPayment: 150, netFlow: 350 }
  ],
  [
    { id: "rent", groupName: "home", itemName: "01. Rent", annualBudget: 1000, usedAmount: 900, remainingAmount: 100, usageRatio: 0.9, severity: "warning" },
    { id: "travel", groupName: "travel", itemName: "30. Travel", annualBudget: 500, usedAmount: 250, remainingAmount: 250, usageRatio: 0.5, severity: "normal" },
    { id: "over", groupName: "over", itemName: "99. Over", annualBudget: 100, usedAmount: 130, remainingAmount: -30, usageRatio: 1.3, severity: "over_budget" }
  ]
);

assert.equal(annualFinancialSummary.annualIncome, 1900);
assert.equal(annualFinancialSummary.annualSpend, 1280);
assert.equal(annualFinancialSummary.annualNetRemaining, 620);
assert.equal(annualFinancialSummary.annualBudget, 1600);
assert.equal(annualFinancialSummary.realizedBudget, 1280);
assert.equal(annualFinancialSummary.unrecordedCreditCardSpend, 0);
assert.equal(annualFinancialSummary.unrealizedBudget, 320);
assert.equal(annualFinancialSummary.consumptionWaterGap, -270);
assert.equal(annualFinancialSummary.budgetUsageRatio, 0.8);
assert.equal(annualFinancialSummary.consumptionWaterRatio, 350 / 620);
assert.equal(annualFinancialSummary.isConsumptionWaterWarning, false);
assert.equal(annualFinancialSummary.movableTotal, 350);
assert.deepEqual(annualFinancialSummary.movableItems.map((item) => item.id), ["travel", "rent"]);
assert.equal(annualFinancialSummary.overBudget.totalOverrun, 30);

const annualFinancialWarning = summarizeAnnualFinancialOverview(
  [{ month: "2026-01", income: 1000, estimatedSpend: 700, cardPayment: 300, netFlow: 300 }],
  [{ id: "future", groupName: "future", itemName: "Future", annualBudget: 1000, usedAmount: 700, remainingAmount: 300, usageRatio: 0.7, severity: "normal" }]
);
assert.equal(annualFinancialWarning.consumptionWaterRatio, 1);
assert.equal(annualFinancialWarning.isConsumptionWaterWarning, true);

const annualFinancialOveruse = summarizeAnnualFinancialOverview(
  [{ month: "2026-01", income: 1200, estimatedSpend: 1000, cardPayment: 300, netFlow: 200 }],
  [{ id: "overused", groupName: "over", itemName: "Overused", annualBudget: 1000, usedAmount: 1100, remainingAmount: -100, usageRatio: 1.1, severity: "over_budget" }]
);
assert.equal(annualFinancialOveruse.unrealizedBudget, -100);
assert.equal(annualFinancialOveruse.consumptionWaterGap, -100);
assert.equal(annualFinancialOveruse.consumptionWaterRatio, null);
const cutoffExpenses: ExpenseRecord[] = [
  { id: "rent-before", consumptionDate: "2026-01-10", budgetMonth: "2026-01", merchantName: "Rent", itemDescription: "Paid rent", budgetItemId: "rent", budgetItemName: "01. Rent", amount: 400, paymentToolType: "cash", status: "active" },
  { id: "rent-after", consumptionDate: "2026-01-20", budgetMonth: "2026-01", merchantName: "Rent", itemDescription: "Future rent", budgetItemId: "rent", budgetItemName: "01. Rent", amount: 500, paymentToolType: "cash", status: "active" },
  { id: "rent-next-year-budget", consumptionDate: "2026-01-12", budgetMonth: "2027-01", merchantName: "Rent", itemDescription: "Next year budget month", budgetItemId: "rent", budgetItemName: "01. Rent", amount: 999, paymentToolType: "credit_card", status: "active" },
  { id: "travel-after", consumptionDate: "2026-01-20", budgetMonth: "2026-01", merchantName: "Travel", itemDescription: "Future travel", budgetItemId: "travel", budgetItemName: "30. Travel", amount: 250, paymentToolType: "credit_card", status: "active" },
  { id: "over-before", consumptionDate: "2026-01-12", budgetMonth: "2026-01", merchantName: "Over", itemDescription: "Overrun", budgetItemId: "over", budgetItemName: "99. Over", amount: 130, paymentToolType: "cash", status: "active" }
];
const annualFinancialByCutoff = summarizeAnnualFinancialOverview(
  [
    { month: "2026-01", income: 1000, estimatedSpend: 600, cardPayment: 250, netFlow: 400 },
    { month: "2026-02", income: 900, estimatedSpend: 550, cardPayment: 150, netFlow: 350 }
  ],
  [
    { id: "rent", groupName: "home", itemName: "01. Rent", annualBudget: 1000, usedAmount: 900, remainingAmount: 100, usageRatio: 0.9, severity: "warning" },
    { id: "travel", groupName: "travel", itemName: "30. Travel", annualBudget: 500, usedAmount: 250, remainingAmount: 250, usageRatio: 0.5, severity: "normal" },
    { id: "over", groupName: "over", itemName: "99. Over", annualBudget: 100, usedAmount: 130, remainingAmount: -30, usageRatio: 1.3, severity: "over_budget" }
  ],
  cutoffExpenses,
  new Date(2026, 0, 15)
);
assert.equal(annualFinancialByCutoff.cutoffDate, "2026-01-15");
assert.equal(annualFinancialByCutoff.realizedBudget, 530);
assert.equal(annualFinancialByCutoff.annualSpend, 530);
assert.equal(annualFinancialByCutoff.annualNetRemaining, 1370);
assert.equal(annualFinancialByCutoff.unrealizedBudget, 1070);
assert.equal(annualFinancialByCutoff.movableTotal, 1100);
assert.equal(annualFinancialByCutoff.remainingDisposableAmount, 270);
assert.equal(annualFinancialByCutoff.consumptionWaterGap, -270);
assert.deepEqual(annualFinancialByCutoff.movableItems.map((item) => item.id), ["rent", "travel"]);
assert.deepEqual(annualFinancialByCutoff.overBudget.items.map((item) => item.id), ["over"]);
assert.equal(
  annualFinancialByCutoff.movableItems.find((item) => item.id === "rent")?.remainingAmount,
  600,
  "budget_month outside the dashboard year should not reduce current-year movable budget"
);
const nextYearBeforeStart = summarizeAnnualFinancialOverview(
  [{ month: "2027-01", income: 1200, estimatedSpend: 0, cardPayment: 0, netFlow: 1200 }],
  [{ id: "rent", groupName: "home", itemName: "01. Rent", annualBudget: 1000, usedAmount: 500, remainingAmount: 500, usageRatio: 0.5, severity: "normal" }],
  [{ id: "future-rent", consumptionDate: "2027-01-10", budgetMonth: "2027-01", merchantName: "Rent", itemDescription: "Future rent", budgetItemId: "rent", budgetItemName: "01. Rent", amount: 500, paymentToolType: "cash", status: "active" }],
  new Date(2026, 11, 1)
);
assert.equal(nextYearBeforeStart.realizedBudget, 0);
assert.equal(nextYearBeforeStart.movableTotal, 1000);
const spendingCapacity = summarizeSpendingCapacity(
  [
    { id: "food", groupName: "living", itemName: "24. Food", annualBudget: 1000, usedAmount: 600, remainingAmount: 400, usageRatio: 0.6, severity: "normal" },
    { id: "tax", groupName: "tax", itemName: "05. Tax", annualBudget: 500, usedAmount: 100, remainingAmount: 400, usageRatio: 0.2, severity: "normal" },
    { id: "over", groupName: "over", itemName: "99. Over", annualBudget: 100, usedAmount: 120, remainingAmount: -20, usageRatio: 1.2, severity: "over_budget" }
  ],
  300,
  ["05. Tax"],
  50
);

assert.deepEqual(spendingCapacity.plannedItems.map((item) => item.id), ["food"]);
assert.deepEqual(spendingCapacity.closedItems.map((item) => item.id), ["tax"]);
assert.equal(spendingCapacity.plannedRemaining, 400);
assert.equal(spendingCapacity.closedRemaining, 400);
assert.equal(spendingCapacity.spendableCashFlow, 250);
assert.equal(spendingCapacity.shortfall, 150);
assert.equal(spendingCapacity.surplus, 0);
console.log("dashboard filters: 81 assertions passed");
