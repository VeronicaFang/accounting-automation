import { NextResponse } from "next/server";

import {
  buildMonthDate,
  buildMonthlyDates,
  buildPaymentPlans,
  monthKeyFromDate,
  normalizeDateInput,
  parseManualExpenseText,
  type EntryCreditCard,
  type ParsedManualExpenseRow,
  type PaymentToolType
} from "@/lib/accounting/entry-utils";
import {
  buildInvoiceDraftConfirmationInputs,
  findInvoiceMerchantItemRule,
  findInvoiceMerchantPaymentRule,
  mapInvoiceDraftReviewItems,
  type InvoiceDraftConfirmation,
  type InvoiceDraftReviewRow,
  type InvoiceMerchantItemRule,
  type InvoiceMerchantPaymentRule
} from "@/lib/accounting/invoice-review";
import {
  buildExistingInvoiceImportKeys,
  shouldSkipInvoiceImportRow,
  type ExistingInvoiceImportKeys
} from "@/lib/accounting/invoice-import-dedupe";
import { parseInvoiceText, type InvoiceDraftInput } from "@/lib/accounting/invoice-import";
import { validateInvoiceGroupConfirmation, type InvoiceGroupConfirmation } from "@/lib/accounting/invoice-confirmation";
import { validateInvoicePaymentUpdate } from "@/lib/accounting/invoice-payment";
import { buildPaymentSummaryDeltaParams, type PaymentSummaryDeltaInput } from "@/lib/accounting/payment-summary";
import { createSupabaseRestHeaders, getSupabaseRestConfig } from "@/lib/data/supabase-rest";

export const runtime = "nodejs";

type BudgetItemRow = {
  id: string;
  name: string;
  legacy_id: string | null;
  legacy_name: string | null;
};

type CreditCardRow = EntryCreditCard;

type HouseholdRow = {
  id: string;
};

type ExpenseInsertResult = {
  id: string;
};

type ExpenseMaintenanceRow = {
  id: string;
  status: string;
};

type ExpenseForUpdate = {
  id: string;
  consumption_date: string;
  amount: string | number;
  is_installment: boolean;
  installment_count: number | null;
  payment_tool_type: PaymentToolType;
  credit_card_id: string | null;
};

type PaymentScheduleForUpdate = {
  id: string;
  payment_sequence: number;
  cash_flow_month: string;
  payment_amount: string | number;
  payment_tool_type: PaymentToolType;
  credit_card_id: string | null;
};

type IncomeMaintenanceRow = {
  id: string;
  income_date: string;
  income_month: string;
  income_item: string;
  income_amount: string | number;
  income_status: IncomeStatus;
  source: string | null;
  notes: string | null;
};
type PaymentScheduleMaintenanceRow = {
  cash_flow_month: string;
  payment_amount: string | number;
  payment_tool_type: PaymentToolType;
  credit_card_id: string | null;
};

type MerchantPaymentRuleRow = InvoiceMerchantPaymentRule;
type MerchantItemRuleRow = InvoiceMerchantItemRule;

type EntryReferences = {
  householdId: string;
  userId: string | null;
  budgetItems: BudgetItemRow[];
  creditCards: CreditCardRow[];
};

type ExpenseInput = {
  consumptionDate: string;
  merchantTaxId?: string | null;
  itemDescription: string;
  amount: number;
  merchantName: string;
  budgetItemId?: string;
  budgetItemName?: string;
  paymentToolType: PaymentToolType;
  creditCardId?: string;
  creditCardName?: string;
  installmentCount?: number;
  notes?: string;
  sourceSystem?: string;
  sourceTable?: string;
  sourceRowId?: string;
};

type IncomeStatus = "estimated" | "received" | "corrected";

type SupabaseRequestConfig = {
  restUrl: string;
  headers: Record<string, string>;
};

function readBearerToken(authorization: string | null): string | null {
  if (!authorization?.startsWith("Bearer ")) {
    return null;
  }

  return authorization.slice("Bearer ".length).trim();
}

function decodeBase64Url(value: string): string {
  return Buffer.from(value.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8");
}

function parseUserId(accessToken: string): string | null {
  const [, payload] = accessToken.split(".");

  if (!payload) {
    return null;
  }

  try {
    const parsed = JSON.parse(decodeBase64Url(payload)) as { sub?: unknown };

    return typeof parsed.sub === "string" ? parsed.sub : null;
  } catch {
    return null;
  }
}

function requireSupabaseRequestConfig(accessToken: string): SupabaseRequestConfig {
  const config = getSupabaseRestConfig();

  if (!config) {
    throw new Error("Supabase REST 尚未設定。");
  }

  return {
    restUrl: config.restUrl,
    headers: {
      ...createSupabaseRestHeaders(config, accessToken),
      "Content-Type": "application/json"
    }
  };
}

async function supabaseRead<T>(
  requestConfig: SupabaseRequestConfig,
  tableName: string,
  query: Record<string, string>
): Promise<T[]> {
  const url = new URL(`${requestConfig.restUrl}/${tableName}`);
  Object.entries(query).forEach(([key, value]) => url.searchParams.set(key, value));

  const response = await fetch(url, {
    cache: "no-store",
    headers: requestConfig.headers
  });

  if (!response.ok) {
    throw new Error(`讀取 ${tableName} 失敗：${response.status} ${await response.text()}`);
  }

  return (await response.json()) as T[];
}

async function supabaseInsert<T>(
  requestConfig: SupabaseRequestConfig,
  tableName: string,
  rows: Record<string, unknown>[],
  returning = false
): Promise<T[]> {
  if (rows.length === 0) {
    return [];
  }

  const response = await fetch(`${requestConfig.restUrl}/${tableName}`, {
    method: "POST",
    headers: {
      ...requestConfig.headers,
      Prefer: returning ? "return=representation" : "return=minimal"
    },
    body: JSON.stringify(rows)
  });

  if (!response.ok) {
    throw new Error(`寫入 ${tableName} 失敗：${response.status} ${await response.text()}`);
  }

  return returning ? ((await response.json()) as T[]) : [];
}

async function supabasePatch(
  requestConfig: SupabaseRequestConfig,
  tableName: string,
  query: Record<string, string>,
  values: Record<string, unknown>
): Promise<void> {
  const url = new URL(`${requestConfig.restUrl}/${tableName}`);
  Object.entries(query).forEach(([key, value]) => url.searchParams.set(key, value));

  const response = await fetch(url, {
    method: "PATCH",
    headers: {
      ...requestConfig.headers,
      Prefer: "return=minimal"
    },
    body: JSON.stringify(values)
  });

  if (!response.ok) {
    throw new Error(`更新 ${tableName} 失敗：${response.status} ${await response.text()}`);
  }
}

async function supabaseDelete(
  requestConfig: SupabaseRequestConfig,
  tableName: string,
  query: Record<string, string>
): Promise<void> {
  const url = new URL(`${requestConfig.restUrl}/${tableName}`);
  Object.entries(query).forEach(([key, value]) => url.searchParams.set(key, value));

  const response = await fetch(url, {
    method: "DELETE",
    headers: {
      ...requestConfig.headers,
      Prefer: "return=minimal"
    }
  });

  if (!response.ok) {
    throw new Error(`刪除 ${tableName} 失敗：${response.status} ${await response.text()}`);
  }
}

async function supabaseUpsert(
  requestConfig: SupabaseRequestConfig,
  tableName: string,
  rows: Record<string, unknown>[],
  onConflict: string
): Promise<void> {
  if (rows.length === 0) {
    return;
  }

  const url = new URL(`${requestConfig.restUrl}/${tableName}`);
  url.searchParams.set("on_conflict", onConflict);

  const response = await fetch(url, {
    method: "POST",
    headers: {
      ...requestConfig.headers,
      Prefer: "resolution=merge-duplicates,return=minimal"
    },
    body: JSON.stringify(rows)
  });

  if (!response.ok) {
    throw new Error(`更新 ${tableName} 彙總失敗：${response.status} ${await response.text()}`);
  }
}

async function supabaseRpc<T>(
  requestConfig: SupabaseRequestConfig,
  functionName: string,
  body: Record<string, unknown>
): Promise<T> {
  const response = await fetch(`${requestConfig.restUrl}/rpc/${functionName}`, {
    method: "POST",
    headers: requestConfig.headers,
    body: JSON.stringify(body)
  });

  if (!response.ok) {
    throw new Error(`執行 ${functionName} 失敗：${response.status} ${await response.text()}`);
  }

  const responseText = await response.text();

  return (responseText ? JSON.parse(responseText) : undefined) as T;
}
async function loadReferences(requestConfig: SupabaseRequestConfig, accessToken: string): Promise<EntryReferences> {
  const [households, budgetItems, creditCards] = await Promise.all([
    supabaseRead<HouseholdRow>(requestConfig, "households", {
      select: "id",
      order: "created_at.asc",
      limit: "1"
    }),
    supabaseRead<BudgetItemRow>(requestConfig, "budget_items", {
      select: "id,name,legacy_id,legacy_name",
      is_active: "eq.true",
      order: "legacy_code.asc"
    }),
    supabaseRead<CreditCardRow>(requestConfig, "credit_cards", {
      select: "id,name,legacy_id,cutoff_day,payment_day",
      is_active: "eq.true",
      order: "name.asc"
    })
  ]);

  const householdId = households[0]?.id;

  if (!householdId) {
    throw new Error("目前帳號沒有可讀取的 household。");
  }

  return {
    householdId,
    userId: parseUserId(accessToken),
    budgetItems,
    creditCards
  };
}

function findBudgetItem(references: EntryReferences, input: Pick<ExpenseInput, "budgetItemId" | "budgetItemName">) {
  if (input.budgetItemId) {
    const item = references.budgetItems.find((candidate) => candidate.id === input.budgetItemId);

    if (item) {
      return item;
    }
  }

  const budgetItemName = String(input.budgetItemName || "").trim();
  const item = references.budgetItems.find(
    (candidate) =>
      candidate.name === budgetItemName ||
      candidate.legacy_id === budgetItemName ||
      candidate.legacy_name === budgetItemName
  );

  if (!item) {
    throw new Error(`找不到預算項目：${budgetItemName || "(空白)"}`);
  }

  return item;
}

function findCreditCard(references: EntryReferences, input: Pick<ExpenseInput, "creditCardId" | "creditCardName">) {
  if (input.creditCardId) {
    const card = references.creditCards.find((candidate) => candidate.id === input.creditCardId);

    if (card) {
      return card;
    }
  }

  const cardName = String(input.creditCardName || "").trim();
  const card = references.creditCards.find((candidate) => candidate.name === cardName || candidate.legacy_id === cardName);

  if (!card) {
    throw new Error(`找不到信用卡：${cardName || "(空白)"}`);
  }

  return card;
}

function buildLegacyId(prefix: string): string {
  return `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
}

async function applyPaymentSummaryDelta(
  requestConfig: SupabaseRequestConfig,
  input: PaymentSummaryDeltaInput
) {
  await supabaseRpc(requestConfig, "apply_payment_summary_delta", buildPaymentSummaryDeltaParams(input));
}

async function createExpenses(
  requestConfig: SupabaseRequestConfig,
  references: EntryReferences,
  inputs: ExpenseInput[]
): Promise<{
  insertedExpenses: number;
  insertedPaymentSchedules: number;
  createdExpenses: { id: string; sourceRowId: string | null }[];
}> {
  let insertedExpenses = 0;
  let insertedPaymentSchedules = 0;
  const createdExpenses: { id: string; sourceRowId: string | null }[] = [];

  for (const input of inputs) {
    if (!input.consumptionDate || !input.itemDescription || !input.merchantName) {
      throw new Error("消費日、購買品項、消費通路都是必填。");
    }

    if (!Number.isFinite(input.amount)) {
      throw new Error("消費金額必須是有效數字。");
    }

    const normalizedDate = normalizeDateInput(input.consumptionDate);
    const budgetItem = findBudgetItem(references, input);
    const creditCard = input.paymentToolType === "credit_card" ? findCreditCard(references, input) : null;
    const installmentCount = Math.max(1, Math.trunc(Number(input.installmentCount || 1)));
    const legacyId = buildLegacyId(input.sourceSystem === "monthly_fixed_expense" ? "WEB_FIXED_EXPENSE" : "WEB_EXPENSE");
    const sourceRowId = input.sourceRowId ?? legacyId;

    const [expense] = await supabaseInsert<ExpenseInsertResult>(
      requestConfig,
      "expenses",
      [
        {
          household_id: references.householdId,
          user_id: references.userId,
          consumption_date: normalizedDate,
          budget_month: monthKeyFromDate(normalizedDate),
          merchant_tax_id: input.merchantTaxId || null,
          merchant_name: input.merchantName,
          item_description: input.itemDescription,
          budget_item_id: budgetItem.id,
          legacy_budget_item: budgetItem.legacy_name ?? budgetItem.legacy_id ?? budgetItem.name,
          amount: input.amount,
          payment_tool_type: input.paymentToolType,
          credit_card_id: creditCard?.id ?? null,
          is_installment: installmentCount > 1,
          installment_count: installmentCount,
          status: "active",
          source_system: input.sourceSystem ?? "vercel_web",
          source_table: input.sourceTable ?? "expense_entry",
          source_row_id: sourceRowId,
          legacy_id: legacyId,
          notes: input.notes || null,
          imported_at: new Date().toISOString()
        }
      ],
      true
    );

    insertedExpenses += 1;
    createdExpenses.push({ id: expense.id, sourceRowId });

    const paymentPlans = buildPaymentPlans({
      amount: input.amount,
      consumptionDate: normalizedDate,
      paymentToolType: input.paymentToolType,
      installmentCount,
      creditCard
    });

    await supabaseInsert(
      requestConfig,
      "payment_schedules",
      paymentPlans.map((plan) => ({
        household_id: references.householdId,
        expense_id: expense.id,
        payment_sequence: plan.sequence,
        payment_date: plan.paymentDate,
        cash_flow_month: plan.cashFlowMonth,
        payment_amount: plan.amount,
        payment_tool_type: input.paymentToolType,
        credit_card_id: creditCard?.id ?? null,
        payment_status: "estimated",
        source_system: input.sourceSystem ?? "vercel_web",
        source_table: "expense_entry_payment_schedule",
        source_row_id: `${sourceRowId}_P${String(plan.sequence).padStart(2, "0")}`,
        legacy_id: `${legacyId}_P${String(plan.sequence).padStart(2, "0")}`,
        notes: input.notes || null,
        imported_at: new Date().toISOString()
      }))
    );

    insertedPaymentSchedules += paymentPlans.length;

    for (const plan of paymentPlans) {
      await applyPaymentSummaryDelta(requestConfig, {
        householdId: references.householdId,
        cashFlowMonth: plan.cashFlowMonth,
        cashExpenseDelta: input.paymentToolType === "cash" ? plan.amount : 0,
        creditCardPaymentDelta: input.paymentToolType === "credit_card" ? plan.amount : 0,
        creditCardId: creditCard?.id,
        billAmountDelta: creditCard ? plan.amount : 0,
        billDetailDelta: creditCard ? 1 : 0,
        estimatedPaymentDate: creditCard ? buildMonthDate(plan.cashFlowMonth, creditCard.payment_day) : null
      });
    }
  }

  return { insertedExpenses, insertedPaymentSchedules, createdExpenses };
}

function manualRowToExpenseInput(row: ParsedManualExpenseRow): ExpenseInput {
  return {
    consumptionDate: row.consumptionDate,
    itemDescription: row.itemDescription,
    amount: row.amount,
    merchantName: row.merchantName,
    budgetItemName: row.budgetItemName,
    paymentToolType: row.paymentToolType,
    creditCardName: row.creditCardName,
    installmentCount: 1,
    notes: row.notes,
    sourceSystem: "manual_batch_import",
    sourceTable: "manual_batch_import"
  };
}

async function createMonthlyFixedExpense(
  requestConfig: SupabaseRequestConfig,
  references: EntryReferences,
  payload: Record<string, unknown>
) {
  const startMonth = String(payload.startMonth || "");
  const repeatCount = Math.max(1, Math.trunc(Number(payload.repeatCount || 1)));
  const dayOfMonth = Math.max(1, Math.min(31, Math.trunc(Number(payload.dayOfMonth || 1))));
  const amount = Number(payload.amount || 0);
  const budgetItem = findBudgetItem(references, {
    budgetItemId: String(payload.budgetItemId || ""),
    budgetItemName: String(payload.budgetItemName || "")
  });
  const paymentToolType = String(payload.paymentToolType || "cash") === "credit_card" ? "credit_card" : "cash";
  const creditCard =
    paymentToolType === "credit_card"
      ? findCreditCard(references, {
          creditCardId: String(payload.creditCardId || ""),
          creditCardName: String(payload.creditCardName || "")
        })
      : null;

  if (!/^\d{4}-\d{2}$/.test(startMonth)) {
    throw new Error("開始月份必須是 YYYY-MM。");
  }

  if (!Number.isFinite(amount) || amount < 0) {
    throw new Error("固定消費金額必須大於或等於 0。");
  }

  await supabaseInsert(requestConfig, "expense_schedules", [
    {
      household_id: references.householdId,
      user_id: references.userId,
      schedule_name: String(payload.itemDescription || ""),
      day_of_month: dayOfMonth,
      start_month: startMonth,
      repeat_count: repeatCount,
      amount,
      merchant_name: String(payload.merchantName || ""),
      item_description: String(payload.itemDescription || ""),
      budget_item_id: budgetItem.id,
      payment_tool_type: paymentToolType,
      credit_card_id: creditCard?.id ?? null,
      source_system: "vercel_web",
      source_table: "monthly_fixed_expense",
      source_row_id: buildLegacyId("WEB_FIXED_SCHEDULE"),
      legacy_id: buildLegacyId("WEB_FIXED_SCHEDULE"),
      notes: String(payload.notes || "") || null,
      imported_at: new Date().toISOString()
    }
  ]);

  const expenseInputs: ExpenseInput[] = Array.from({ length: repeatCount }, (_, index) => ({
    consumptionDate: buildMonthDate(addMonthsSafe(startMonth, index), dayOfMonth),
    itemDescription: String(payload.itemDescription || ""),
    amount,
    merchantName: String(payload.merchantName || ""),
    budgetItemId: budgetItem.id,
    paymentToolType,
    creditCardId: creditCard?.id,
    installmentCount: 1,
    notes: String(payload.notes || ""),
    sourceSystem: "monthly_fixed_expense",
    sourceTable: "monthly_fixed_expense"
  }));

  return createExpenses(requestConfig, references, expenseInputs);
}

async function createIncome(
  requestConfig: SupabaseRequestConfig,
  references: EntryReferences,
  payload: Record<string, unknown>
) {
  const income = readIncomePayload(payload);
  const legacyId = buildLegacyId("WEB_INCOME");

  await supabaseInsert(requestConfig, "income_schedules", [
    {
      household_id: references.householdId,
      user_id: references.userId,
      income_date: income.incomeDate,
      income_month: income.incomeMonth,
      income_item: income.incomeItem,
      income_amount: income.incomeAmount,
      income_status: income.incomeStatus,
      source: income.source,
      source_system: "vercel_web",
      source_table: "income_entry",
      source_row_id: legacyId,
      legacy_id: legacyId,
      imported_at: new Date().toISOString(),
      notes: income.notes
    }
  ]);

  await applyPaymentSummaryDelta(requestConfig, {
    householdId: references.householdId,
    cashFlowMonth: income.incomeMonth,
    incomeDelta: income.incomeAmount
  });

  return {
    insertedIncomes: 1,
    cashFlowMonth: income.incomeMonth
  };
}

async function createMonthlyFixedIncome(
  requestConfig: SupabaseRequestConfig,
  references: EntryReferences,
  payload: Record<string, unknown>
) {
  const startMonth = String(payload.startMonth || "");
  const dayOfMonth = Number(payload.dayOfMonth);
  const repeatCount = Number(payload.repeatCount);
  const dates = buildMonthlyDates(startMonth, dayOfMonth, repeatCount);
  const incomeItem = String(payload.incomeItem || "").trim();
  const incomeAmountText = String(payload.incomeAmount || "").trim();
  const incomeAmount = Number(incomeAmountText);

  if (!incomeItem) {
    throw new Error("請填寫固定收入項目。");
  }
  if (!/^\d+(?:\.\d{1,2})?$/.test(incomeAmountText) || !Number.isFinite(incomeAmount) || incomeAmount <= 0) {
    throw new Error("每月收入金額必須大於 0，且最多兩位小數。");
  }

  const insertedIncomes = await supabaseRpc<number>(requestConfig, "create_monthly_fixed_income", {
    p_household_id: references.householdId,
    p_start_month: startMonth,
    p_day_of_month: dayOfMonth,
    p_repeat_count: repeatCount,
    p_income_item: incomeItem,
    p_income_amount: incomeAmount,
    p_source: String(payload.source || ""),
    p_notes: String(payload.notes || "")
  });

  return { insertedIncomes, firstIncomeDate: dates[0], lastIncomeDate: dates.at(-1) };
}

function readIncomePayload(payload: Record<string, unknown>) {
  const incomeDate = normalizeDateInput(String(payload.incomeDate || ""));
  const incomeItem = String(payload.incomeItem || "").trim();
  const incomeAmount = Number(payload.incomeAmount || 0);
  const rawStatus = String(payload.incomeStatus || "received");
  const incomeStatus: IncomeStatus =
    rawStatus === "estimated" || rawStatus === "corrected" || rawStatus === "received" ? rawStatus : "received";
  const source = String(payload.source || "").trim() || "web";
  const notes = String(payload.notes || "").trim() || null;

  if (!incomeDate || !incomeItem) {
    throw new Error("收入日期與收入項目為必填。");
  }

  if (!Number.isFinite(incomeAmount) || incomeAmount < 0) {
    throw new Error("收入金額必須是大於或等於 0 的數字。");
  }

  return {
    incomeDate,
    incomeMonth: monthKeyFromDate(incomeDate),
    incomeItem,
    incomeAmount,
    incomeStatus,
    source,
    notes
  };
}

async function updateIncome(
  requestConfig: SupabaseRequestConfig,
  references: EntryReferences,
  payload: Record<string, unknown>
) {
  const incomeId = String(payload.incomeId || "").trim();

  if (!incomeId) {
    throw new Error("請提供要更新的收入資料。");
  }

  const [current] = await supabaseRead<IncomeMaintenanceRow>(requestConfig, "income_schedules", {
    select: "id,income_date,income_month,income_item,income_amount,income_status,source,notes",
    household_id: `eq.${references.householdId}`,
    id: `eq.${incomeId}`,
    limit: "1"
  });

  if (!current) {
    throw new Error("找不到要更新的收入資料。");
  }

  const next = readIncomePayload(payload);
  const previousAmount = Number(current.income_amount || 0);

  await supabasePatch(
    requestConfig,
    "income_schedules",
    {
      household_id: `eq.${references.householdId}`,
      id: `eq.${incomeId}`
    },
    {
      income_date: next.incomeDate,
      income_month: next.incomeMonth,
      income_item: next.incomeItem,
      income_amount: next.incomeAmount,
      income_status: next.incomeStatus,
      source: next.source,
      notes: next.notes,
      updated_at: new Date().toISOString()
    }
  );

  if (current.income_month === next.incomeMonth) {
    await applyPaymentSummaryDelta(requestConfig, {
      householdId: references.householdId,
      cashFlowMonth: next.incomeMonth,
      incomeDelta: next.incomeAmount - previousAmount
    });
  } else {
    await applyPaymentSummaryDelta(requestConfig, {
      householdId: references.householdId,
      cashFlowMonth: current.income_month,
      incomeDelta: -previousAmount
    });
    await applyPaymentSummaryDelta(requestConfig, {
      householdId: references.householdId,
      cashFlowMonth: next.incomeMonth,
      incomeDelta: next.incomeAmount
    });
  }

  return {
    updatedIncomes: 1,
    cashFlowMonth: next.incomeMonth
  };
}

async function deleteIncome(
  requestConfig: SupabaseRequestConfig,
  references: EntryReferences,
  payload: Record<string, unknown>
) {
  const incomeId = String(payload.incomeId || "").trim();

  if (!incomeId) {
    throw new Error("請提供要刪除的收入資料。");
  }

  const [current] = await supabaseRead<IncomeMaintenanceRow>(requestConfig, "income_schedules", {
    select: "id,income_date,income_month,income_item,income_amount,income_status,source,notes",
    household_id: `eq.${references.householdId}`,
    id: `eq.${incomeId}`,
    limit: "1"
  });

  if (!current) {
    throw new Error("找不到要刪除的收入資料。");
  }

  await supabaseDelete(requestConfig, "income_schedules", {
    household_id: `eq.${references.householdId}`,
    id: `eq.${incomeId}`
  });

  await applyPaymentSummaryDelta(requestConfig, {
    householdId: references.householdId,
    cashFlowMonth: current.income_month,
    incomeDelta: -Number(current.income_amount || 0)
  });

  return {
    deletedIncomes: 1,
    cashFlowMonth: current.income_month
  };
}
function addMonthsSafe(monthKey: string, offset: number): string {
  const [year, month] = monthKey.split("-").map(Number);
  const date = new Date(year, month - 1 + offset, 1);

  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}`;
}

async function importInvoiceDrafts(
  requestConfig: SupabaseRequestConfig,
  references: EntryReferences,
  payload: Record<string, unknown>
) {
  const rows = parseInvoiceText(String(payload.text || ""));

  if (rows.length === 0) {
    throw new Error("沒有解析到可匯入的發票明細。");
  }

  const [batch] = await supabaseInsert<{ id: string }>(
    requestConfig,
    "invoice_import_batches",
    [
      {
        household_id: references.householdId,
        imported_by: references.userId,
        row_count: rows.length,
        file_name: String(payload.fileName || "") || null,
        source_system: "finance_ministry_invoice",
        source_table: "invoice_import",
        source_row_id: buildLegacyId("WEB_INVOICE_BATCH"),
        legacy_id: buildLegacyId("WEB_INVOICE_BATCH"),
        imported_at: new Date().toISOString()
      }
    ],
    true
  );

  const [existing, paymentRules, itemRules] = await Promise.all([
    existingInvoiceImportKeys(requestConfig, references.householdId, rows),
    supabaseRead<MerchantPaymentRuleRow>(requestConfig, "merchant_payment_rules", {
      select: "merchant_tax_id,merchant_name_contains,payment_tool_type,credit_card_id,default_budget_item_id,is_active",
      household_id: `eq.${references.householdId}`,
      is_active: "eq.true"
    }),
    supabaseRead<MerchantItemRuleRow>(requestConfig, "merchant_item_rules", {
      select: "merchant_tax_id,merchant_name_contains,item_keyword_contains,budget_item_id,is_active",
      household_id: `eq.${references.householdId}`,
      is_active: "eq.true"
    })
  ]);
  const mealBudgetItem = findDefaultMealBudgetItem(references);
  const insertRows = rows
    .filter((row) => !shouldSkipInvoiceImportRow(row, existing))
    .map((row) => {
      const paymentRule = findMerchantPaymentRule(row, paymentRules);
      const itemRule = findMerchantItemRule(row, itemRules);
      const suggestedBudgetItem =
        references.budgetItems.find((item) => item.id === paymentRule?.default_budget_item_id) ??
        references.budgetItems.find((item) => item.id === itemRule?.budget_item_id) ??
        mealBudgetItem;

      return {
        household_id: references.householdId,
        batch_id: batch.id,
        source_line_key: row.sourceLineKey,
        invoice_number: row.invoiceNumber,
        source_order: row.sourceOrder,
        line_type: row.lineType,
        consumption_date: row.consumptionDate,
        merchant_tax_id: row.merchantTaxId || null,
        merchant_name: row.merchantName || null,
        item_description: row.itemDescription,
        amount: row.amount,
        suggested_payment_tool_type: paymentRule?.payment_tool_type ?? "cash",
        suggested_credit_card_id: paymentRule?.payment_tool_type === "credit_card" ? paymentRule.credit_card_id : null,
        suggested_budget_item_id: suggestedBudgetItem?.id ?? null,
        legacy_suggested_budget_item:
          suggestedBudgetItem?.legacy_name ?? suggestedBudgetItem?.legacy_id ?? suggestedBudgetItem?.name ?? null,
        review_status: "needs_review",
        source_system: "finance_ministry_invoice",
        source_table: "invoice_import",
        source_row_id: row.sourceRecordId || row.sourceLineKey,
        legacy_id: buildLegacyId("WEB_INVOICE_DRAFT"),
        imported_at: new Date().toISOString()
      };
    });

  await supabaseUpsert(requestConfig, "invoice_drafts", insertRows, "household_id,source_line_key");

  return {
    parsedRows: rows.length,
    insertedDrafts: insertRows.length,
    skippedExisting: rows.length - insertRows.length
  };
}

function findMerchantPaymentRule(row: InvoiceDraftInput, rules: MerchantPaymentRuleRow[]) {
  return findInvoiceMerchantPaymentRule(
    {
      merchant_tax_id: row.merchantTaxId || null,
      merchant_name: row.merchantName || null
    },
    rules
  );
}

function findMerchantItemRule(row: InvoiceDraftInput, rules: MerchantItemRuleRow[]) {
  return findInvoiceMerchantItemRule(
    {
      merchant_tax_id: row.merchantTaxId || null,
      merchant_name: row.merchantName || null,
      item_description: row.itemDescription
    },
    rules
  );
}

type ExistingInvoiceDraftIdentityRow = {
  invoice_number: string | null;
  source_line_key: string;
  consumption_date: string;
  review_status: string;
};

type ExistingInvoiceExpenseIdentityRow = {
  invoice_number: string | null;
  source_line_key: string | null;
  consumption_date: string;
  status: string;
};

function uniqueValues(values: string[]): string[] {
  return [...new Set(values.map((value) => value.trim()).filter(Boolean))];
}

function chunkValues<T>(values: T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let index = 0; index < values.length; index += size) {
    chunks.push(values.slice(index, index + size));
  }
  return chunks;
}

async function existingInvoiceImportKeys(
  requestConfig: SupabaseRequestConfig,
  householdId: string,
  rows: InvoiceDraftInput[]
): Promise<ExistingInvoiceImportKeys> {
  if (rows.length === 0) return { sourceLineKeys: new Set(), invoiceDateKeys: new Set() };

  const invoiceNumbers = uniqueValues(rows.map((row) => row.invoiceNumber || row.sourceRecordId));
  const draftRows: ExistingInvoiceDraftIdentityRow[] = [];
  const expenseRows: ExistingInvoiceExpenseIdentityRow[] = [];

  for (const chunk of chunkValues(invoiceNumbers, 50)) {
    const [draftChunk, expenseChunk] = await Promise.all([
      supabaseRead<ExistingInvoiceDraftIdentityRow>(requestConfig, "invoice_drafts", {
        select: "invoice_number,source_line_key,consumption_date,review_status",
        household_id: "eq." + householdId,
        invoice_number: buildInFilter(chunk)
      }),
      supabaseRead<ExistingInvoiceExpenseIdentityRow>(requestConfig, "expenses", {
        select: "invoice_number,source_line_key,consumption_date,status",
        household_id: "eq." + householdId,
        invoice_number: buildInFilter(chunk)
      })
    ]);
    draftRows.push(...draftChunk);
    expenseRows.push(...expenseChunk);
  }

  return buildExistingInvoiceImportKeys(
    draftRows.map((row) => ({
      invoiceNumber: row.invoice_number,
      sourceLineKey: row.source_line_key,
      consumptionDate: row.consumption_date,
      reviewStatus: row.review_status
    })),
    expenseRows.map((row) => ({
      invoiceNumber: row.invoice_number,
      sourceLineKey: row.source_line_key,
      consumptionDate: row.consumption_date,
      status: row.status
    }))
  );
}
function findDefaultMealBudgetItem(references: EntryReferences): BudgetItemRow | null {
  return (
    references.budgetItems.find((item) => item.legacy_name === "24. 餐費" || item.legacy_id === "24. 餐費") ??
    references.budgetItems.find((item) => item.name.includes("餐費")) ??
    null
  );
}

function buildInFilter(values: string[]): string {
  return `in.(${values.map((value) => `"${value.replace(/"/g, '\\"')}"`).join(",")})`;
}

async function updateExpenseDetails(
  requestConfig: SupabaseRequestConfig,
  references: EntryReferences,
  payload: Record<string, unknown>
) {
  const expenseId = String(payload.expenseId || "").trim();
  const itemDescription = String(payload.itemDescription || "").trim();
  const budgetItemId = String(payload.budgetItemId || "").trim();
  const nextConsumptionDate =
    payload.consumptionDate != null && String(payload.consumptionDate).trim()
      ? normalizeDateInput(String(payload.consumptionDate))
      : null;

  if (!expenseId || !itemDescription || !budgetItemId) {
    throw new Error("請填寫品項並選擇預算項目。");
  }

  const budgetItem = findBudgetItem(references, { budgetItemId });

  const newPaymentToolType: PaymentToolType | null =
    payload.paymentToolType != null
      ? String(payload.paymentToolType) === "credit_card"
        ? "credit_card"
        : "cash"
      : null;
  const newCreditCardName = payload.creditCardName != null ? String(payload.creditCardName).trim() : null;
  const newAmount = payload.amount != null && String(payload.amount) !== "" ? Number(payload.amount) : null;
  const hasFinancialChange = newPaymentToolType !== null || newAmount !== null || nextConsumptionDate !== null;

  if (hasFinancialChange) {
    const [currentExpense] = await supabaseRead<ExpenseForUpdate>(requestConfig, "expenses", {
      select: "id,consumption_date,amount,is_installment,installment_count,payment_tool_type,credit_card_id",
      household_id: `eq.${references.householdId}`,
      id: `eq.${expenseId}`,
      status: "eq.active",
      limit: "1"
    });

    if (!currentExpense) {
      throw new Error("找不到這筆消費。");
    }

    if (currentExpense.is_installment) {
      throw new Error("分期付款消費不支援修改金額、日期與支付工具。");
    }

    const resolvedPaymentType = newPaymentToolType ?? currentExpense.payment_tool_type;
    let newCreditCardId: string | null = null;
    let resolvedCreditCard: EntryCreditCard | null = null;

    if (resolvedPaymentType === "credit_card") {
      if (newCreditCardName) {
        resolvedCreditCard = findCreditCard(references, { creditCardName: newCreditCardName });
      } else if (currentExpense.credit_card_id) {
        resolvedCreditCard = references.creditCards.find((c) => c.id === currentExpense.credit_card_id) ?? null;
      }

      if (!resolvedCreditCard) {
        throw new Error("請指定有效的信用卡名稱。");
      }

      newCreditCardId = resolvedCreditCard.id;
    }

    const targetAmount = newAmount ?? Number(currentExpense.amount);
    const targetConsumptionDate = nextConsumptionDate ?? currentExpense.consumption_date;

    if (!Number.isFinite(targetAmount) || targetAmount < 0) {
      throw new Error("請輸入有效的消費金額（≥ 0）。");
    }

    const schedules = await supabaseRead<PaymentScheduleForUpdate>(requestConfig, "payment_schedules", {
      select: "id,payment_sequence,cash_flow_month,payment_amount,payment_tool_type,credit_card_id",
      household_id: `eq.${references.householdId}`,
      expense_id: `eq.${expenseId}`,
      order: "payment_sequence.asc"
    });

    const nextPlans = buildPaymentPlans({
      amount: targetAmount,
      consumptionDate: targetConsumptionDate,
      paymentToolType: resolvedPaymentType,
      installmentCount: Math.max(1, Math.trunc(Number(currentExpense.installment_count || 1))),
      creditCard: resolvedCreditCard
    });

    if (nextPlans.length !== schedules.length) {
      throw new Error("付款排程數量不一致，請先檢查這筆消費的分期資料。");
    }

    for (const [index, schedule] of schedules.entries()) {
      const oldAmt = Number(schedule.payment_amount);
      const nextPlan = nextPlans[index];

      const oldCard = schedule.payment_tool_type === "credit_card" && schedule.credit_card_id
        ? references.creditCards.find((card) => card.id === schedule.credit_card_id)
        : undefined;

      await applyPaymentSummaryDelta(requestConfig, {
        householdId: references.householdId,
        cashFlowMonth: schedule.cash_flow_month,
        cashExpenseDelta: schedule.payment_tool_type === "cash" ? -oldAmt : 0,
        creditCardPaymentDelta: schedule.payment_tool_type === "credit_card" ? -oldAmt : 0,
        creditCardId: oldCard?.id,
        billAmountDelta: oldCard ? -oldAmt : 0,
        billDetailDelta: oldCard ? -1 : 0,
        estimatedPaymentDate: oldCard ? buildMonthDate(schedule.cash_flow_month, oldCard.payment_day) : null
      });

      await supabasePatch(
        requestConfig,
        "payment_schedules",
        { household_id: `eq.${references.householdId}`, id: `eq.${schedule.id}` },
        {
          payment_sequence: nextPlan.sequence,
          payment_date: nextPlan.paymentDate,
          cash_flow_month: nextPlan.cashFlowMonth,
          payment_amount: nextPlan.amount,
          payment_tool_type: resolvedPaymentType,
          credit_card_id: newCreditCardId,
          updated_at: new Date().toISOString()
        }
      );

      await applyPaymentSummaryDelta(requestConfig, {
        householdId: references.householdId,
        cashFlowMonth: nextPlan.cashFlowMonth,
        cashExpenseDelta: resolvedPaymentType === "cash" ? nextPlan.amount : 0,
        creditCardPaymentDelta: resolvedPaymentType === "credit_card" ? nextPlan.amount : 0,
        creditCardId: resolvedCreditCard?.id,
        billAmountDelta: resolvedCreditCard ? nextPlan.amount : 0,
        billDetailDelta: resolvedCreditCard ? 1 : 0,
        estimatedPaymentDate: resolvedCreditCard
          ? buildMonthDate(nextPlan.cashFlowMonth, resolvedCreditCard.payment_day)
          : null
      });
    }

    await supabasePatch(
      requestConfig,
      "expenses",
      { household_id: `eq.${references.householdId}`, id: `eq.${expenseId}`, status: "eq.active" },
      {
        consumption_date: targetConsumptionDate,
        budget_month: monthKeyFromDate(targetConsumptionDate),
        amount: targetAmount,
        payment_tool_type: resolvedPaymentType,
        credit_card_id: newCreditCardId,
        item_description: itemDescription,
        budget_item_id: budgetItem.id,
        legacy_budget_item: budgetItem.legacy_name ?? budgetItem.legacy_id ?? budgetItem.name,
        updated_at: new Date().toISOString()
      }
    );
  } else {
    await supabasePatch(
      requestConfig,
      "expenses",
      { household_id: `eq.${references.householdId}`, id: `eq.${expenseId}`, status: "eq.active" },
      {
        item_description: itemDescription,
        budget_item_id: budgetItem.id,
        legacy_budget_item: budgetItem.legacy_name ?? budgetItem.legacy_id ?? budgetItem.name,
        updated_at: new Date().toISOString()
      }
    );
  }

  return { updatedExpenses: 1 };
}
async function updateExpenseItemDescription(
  requestConfig: SupabaseRequestConfig,
  references: EntryReferences,
  payload: Record<string, unknown>
) {
  const expenseId = String(payload.expenseId || "").trim();
  const itemDescription = String(payload.itemDescription || "").trim();

  if (!expenseId || !itemDescription) {
    throw new Error("請填寫要更新的品項。");
  }

  await supabasePatch(
    requestConfig,
    "expenses",
    {
      household_id: `eq.${references.householdId}`,
      id: `eq.${expenseId}`,
      status: "eq.active"
    },
    {
      item_description: itemDescription,
      updated_at: new Date().toISOString()
    }
  );

  return {
    updatedExpenses: 1
  };
}

async function updateBillStatement(
  requestConfig: SupabaseRequestConfig,
  references: EntryReferences,
  payload: Record<string, unknown>
) {
  const creditCardId = String(payload.creditCardId || "").trim();
  const billMonth = String(payload.billMonth || "").trim();
  const paymentDueDate = String(payload.paymentDueDate || "").trim();
  const actualAmount = Number(payload.actualAmount);

  if (!creditCardId || !billMonth) {
    throw new Error("請提供信用卡 ID 與帳單月份。");
  }

  if (!Number.isFinite(actualAmount) || actualAmount < 0) {
    throw new Error("請輸入有效的帳單金額（≥ 0）。");
  }

  const existing = await supabaseRead<{ statement_month: string }>(requestConfig, "credit_card_statements", {
    select: "statement_month",
    household_id: `eq.${references.householdId}`,
    credit_card_id: `eq.${creditCardId}`,
    statement_month: `eq.${billMonth}`,
    limit: "1"
  });

  if (existing.length > 0) {
    await supabasePatch(
      requestConfig,
      "credit_card_statements",
      {
        household_id: `eq.${references.householdId}`,
        credit_card_id: `eq.${creditCardId}`,
        statement_month: `eq.${billMonth}`
      },
      { actual_amount: actualAmount, statement_status: "entered", updated_at: new Date().toISOString() }
    );
  } else {
    await supabaseInsert(requestConfig, "credit_card_statements", [
      {
        household_id: references.householdId,
        credit_card_id: creditCardId,
        statement_month: billMonth,
        actual_amount: actualAmount,
        payment_due_date: paymentDueDate || null,
        statement_status: "entered"
      }
    ]);
  }

  return { updatedStatements: 1 };
}

async function deleteExpenses(
  requestConfig: SupabaseRequestConfig,
  references: EntryReferences,
  payload: Record<string, unknown>
) {
  const expenseIds = Array.isArray(payload.expenseIds) ? payload.expenseIds.map(String).filter(Boolean) : [];

  if (expenseIds.length === 0) {
    throw new Error("請先選擇要刪除的消費。");
  }

  const expenses = await supabaseRead<ExpenseMaintenanceRow>(requestConfig, "expenses", {
    select: "id,status",
    household_id: `eq.${references.householdId}`,
    id: buildInFilter(expenseIds),
    status: "eq.active"
  });

  for (const expense of expenses) {
    const schedules = await supabaseRead<PaymentScheduleMaintenanceRow>(requestConfig, "payment_schedules", {
      select: "cash_flow_month,payment_amount,payment_tool_type,credit_card_id",
      household_id: `eq.${references.householdId}`,
      expense_id: `eq.${expense.id}`
    });

    for (const schedule of schedules) {
      const amount = Number(schedule.payment_amount || 0);

      const creditCard = schedule.payment_tool_type === "credit_card" && schedule.credit_card_id
        ? references.creditCards.find((card) => card.id === schedule.credit_card_id)
        : undefined;

      await applyPaymentSummaryDelta(requestConfig, {
        householdId: references.householdId,
        cashFlowMonth: schedule.cash_flow_month,
        cashExpenseDelta: schedule.payment_tool_type === "cash" ? -amount : 0,
        creditCardPaymentDelta: schedule.payment_tool_type === "credit_card" ? -amount : 0,
        creditCardId: creditCard?.id,
        billAmountDelta: creditCard ? -amount : 0,
        billDetailDelta: creditCard ? -1 : 0,
        estimatedPaymentDate: creditCard ? buildMonthDate(schedule.cash_flow_month, creditCard.payment_day) : null
      });
    }

    await supabasePatch(
      requestConfig,
      "payment_schedules",
      {
        household_id: `eq.${references.householdId}`,
        expense_id: `eq.${expense.id}`
      },
      {
        payment_status: "corrected",
        updated_at: new Date().toISOString()
      }
    );

    await supabasePatch(
      requestConfig,
      "expenses",
      {
        household_id: `eq.${references.householdId}`,
        id: `eq.${expense.id}`,
        status: "eq.active"
      },
      {
        status: "cancelled",
        updated_at: new Date().toISOString()
      }
    );
  }

  return {
    deletedExpenses: expenses.length,
    requestedExpenses: expenseIds.length
  };
}
async function deleteInvoiceDrafts(
  requestConfig: SupabaseRequestConfig,
  references: EntryReferences,
  payload: Record<string, unknown>
) {
  const draftIds = Array.isArray(payload.draftIds) ? payload.draftIds.map(String).filter(Boolean) : [];

  if (draftIds.length === 0) {
    throw new Error("請先勾選要刪除的發票。");
  }

  await supabasePatch(
    requestConfig,
    "invoice_drafts",
    {
      household_id: `eq.${references.householdId}`,
      review_status: "eq.needs_review",
      id: buildInFilter(draftIds)
    },
    {
      review_status: "deleted",
      updated_at: new Date().toISOString()
    }
  );

  return {
    deletedDrafts: draftIds.length
  };
}

async function updateInvoicePaymentSettings(
  requestConfig: SupabaseRequestConfig,
  references: EntryReferences,
  payload: Record<string, unknown>
) {
  const paymentToolType = String(payload.paymentToolType ?? "");

  if (paymentToolType !== "cash" && paymentToolType !== "credit_card") {
    throw new Error("Payment tool type is not supported.");
  }

  const input = validateInvoicePaymentUpdate({
    invoiceNumber: String(payload.invoiceNumber ?? ""),
    paymentToolType,
    creditCardId: String(payload.creditCardId ?? ""),
    installmentCount: Number(payload.installmentCount ?? 1)
  });

  return supabaseRpc(requestConfig, "update_invoice_payment_settings", {
    p_household_id: references.householdId,
    p_invoice_number: input.invoiceNumber,
    p_payment_tool_type: input.paymentToolType,
    p_credit_card_id: input.creditCardId,
    p_installment_count: input.installmentCount
  });
}
async function confirmInvoiceGroups(
  requestConfig: SupabaseRequestConfig,
  references: EntryReferences,
  payload: Record<string, unknown>
) {
  const rawGroups = Array.isArray(payload.groups) ? payload.groups : [];
  const groups = rawGroups.map((group) => validateInvoiceGroupConfirmation(group as InvoiceGroupConfirmation));

  if (groups.length === 0) {
    throw new Error("請先選擇要確認的發票。");
  }

  let insertedExpenses = 0;
  let confirmedDrafts = 0;

  for (const group of groups) {
    try {
      const result = await supabaseRpc<{ insertedExpenses: number }>(requestConfig, "confirm_invoice_group", {
        p_household_id: references.householdId,
        p_invoice_number: group.invoiceNumber,
        p_payment_tool_type: group.paymentToolType,
        p_credit_card_id: group.creditCardId,
        p_installment_count: group.installmentCount,
        p_lines: group.lines.map((line) => ({
          draft_id: line.draftId,
          budget_item_id: line.budgetItemId,
          notes: line.notes
        }))
      });
      insertedExpenses += Number(result.insertedExpenses ?? 0);
      confirmedDrafts += group.lines.length;
    } catch (caughtError) {
      const rawMessage = caughtError instanceof Error ? caughtError.message : "未知錯誤";
      const reason = rawMessage.includes("Invoice discount exceeds the highest positive item")
        || rawMessage.includes("Invoice discount exceeds positive items total")
        ? "折扣金額超過正數品項合計，請展開這張發票檢查折扣與品項金額。"
        : rawMessage;

      throw new Error(`確認發票 ${group.invoiceNumber} 失敗：${reason}`);
    }
  }

  return { confirmedGroups: groups.length, confirmedDrafts, insertedExpenses };
}
async function confirmInvoiceDrafts(
  requestConfig: SupabaseRequestConfig,
  references: EntryReferences,
  payload: Record<string, unknown>
) {
  const confirmations = Array.isArray(payload.confirmations)
    ? (payload.confirmations as InvoiceDraftConfirmation[])
    : [];

  if (confirmations.length === 0) {
    throw new Error("No invoice drafts were selected for confirmation.");
  }

  const draftIds = confirmations.map((confirmation) => confirmation.draftId).filter(Boolean);
  const rows = await supabaseRead<InvoiceDraftReviewRow>(requestConfig, "invoice_drafts", {
    select:
      "id,source_line_key,consumption_date,merchant_tax_id,merchant_name,item_description,amount,suggested_payment_tool_type,suggested_credit_card_id,suggested_budget_item_id,legacy_suggested_budget_item,review_status,notes",
    household_id: `eq.${references.householdId}`,
    review_status: "eq.needs_review",
    id: buildInFilter(draftIds)
  });

  if (rows.length !== draftIds.length) {
    throw new Error("Some selected invoice drafts are no longer pending review.");
  }

  const reviewItems = mapInvoiceDraftReviewItems(rows, references.budgetItems, references.creditCards);
  const confirmationInputs = buildInvoiceDraftConfirmationInputs(reviewItems, confirmations);
  const result = await createExpenses(
    requestConfig,
    references,
    confirmationInputs.map((input) => ({
      consumptionDate: input.consumptionDate,
      merchantTaxId: input.merchantTaxId,
      itemDescription: input.itemDescription,
      amount: input.amount,
      merchantName: input.merchantName,
      budgetItemId: input.budgetItemId,
      paymentToolType: input.paymentToolType,
      creditCardId: input.creditCardId,
      installmentCount: input.installmentCount,
      notes: input.notes,
      sourceSystem: "finance_ministry_invoice",
      sourceTable: "invoice_drafts",
      sourceRowId: input.sourceLineKey
    }))
  );

  for (let index = 0; index < confirmationInputs.length; index += 1) {
    const input = confirmationInputs[index];
    const createdExpense = result.createdExpenses[index];

    await supabasePatch(
      requestConfig,
      "invoice_drafts",
      {
        household_id: `eq.${references.householdId}`,
        id: `eq.${input.draftId}`
      },
      {
        review_status: "confirmed",
        confirmed_expense_id: createdExpense.id,
        suggested_payment_tool_type: input.paymentToolType,
        suggested_credit_card_id: input.creditCardId ?? null,
        suggested_budget_item_id: input.budgetItemId,
        notes: input.notes || null,
        updated_at: new Date().toISOString()
      }
    );
  }

  return {
    confirmedDrafts: confirmationInputs.length,
    insertedExpenses: result.insertedExpenses,
    insertedPaymentSchedules: result.insertedPaymentSchedules
  };
}

export async function POST(request: Request) {
  const accessToken = readBearerToken(request.headers.get("authorization"));

  if (!accessToken) {
    return NextResponse.json({ error: "缺少 Supabase session，請先登入。" }, { status: 401 });
  }

  try {
    const payload = (await request.json()) as Record<string, unknown>;
    const requestConfig = requireSupabaseRequestConfig(accessToken);
    const references = await loadReferences(requestConfig, accessToken);
    const action = String(payload.action || "");

    if (action === "singleExpense") {
      const result = await createExpenses(requestConfig, references, [
        {
          consumptionDate: String(payload.consumptionDate || ""),
          itemDescription: String(payload.itemDescription || ""),
          amount: Number(payload.amount || 0),
          merchantName: String(payload.merchantName || ""),
          budgetItemId: String(payload.budgetItemId || ""),
          paymentToolType: String(payload.paymentToolType || "cash") === "credit_card" ? "credit_card" : "cash",
          creditCardId: String(payload.creditCardId || ""),
          installmentCount: Number(payload.installmentCount || 1),
          notes: String(payload.notes || ""),
          sourceSystem: "manual_no_invoice",
          sourceTable: "expense_entry"
        }
      ]);

      return NextResponse.json(result);
    }

    if (action === "batchManualExpenses") {
      const rows = parseManualExpenseText(String(payload.text || ""));

      if (rows.length === 0) {
        throw new Error("沒有解析到可匯入的手動消費。");
      }

      const result = await createExpenses(requestConfig, references, rows.map(manualRowToExpenseInput));

      return NextResponse.json({ ...result, parsedRows: rows.length });
    }

    if (action === "monthlyFixedExpense") {
      const result = await createMonthlyFixedExpense(requestConfig, references, payload);

      return NextResponse.json(result);
    }

    if (action === "singleIncome") {
      const result = await createIncome(requestConfig, references, payload);

      return NextResponse.json(result);
    }

    if (action === "monthlyFixedIncome") {
      const result = await createMonthlyFixedIncome(requestConfig, references, payload);

      return NextResponse.json(result);
    }

    if (action === "updateIncome") {
      const result = await updateIncome(requestConfig, references, payload);

      return NextResponse.json(result);
    }

    if (action === "deleteIncome") {
      const result = await deleteIncome(requestConfig, references, payload);

      return NextResponse.json(result);
    }

    if (action === "updateExpenseDetails") {
      const result = await updateExpenseDetails(requestConfig, references, payload);

      return NextResponse.json(result);
    }
    if (action === "updateExpenseItemDescription") {
      const result = await updateExpenseItemDescription(requestConfig, references, payload);

      return NextResponse.json(result);
    }

    if (action === "updateBillStatement") {
      const result = await updateBillStatement(requestConfig, references, payload);

      return NextResponse.json(result);
    }

    if (action === "deleteExpenses") {
      const result = await deleteExpenses(requestConfig, references, payload);

      return NextResponse.json(result);
    }
    if (action === "invoiceImport") {
      const result = await importInvoiceDrafts(requestConfig, references, payload);

      return NextResponse.json(result);
    }

    if (action === "deleteInvoiceDrafts") {
      const result = await deleteInvoiceDrafts(requestConfig, references, payload);

      return NextResponse.json(result);
    }

    if (action === "updateInvoicePaymentSettings") {
      const result = await updateInvoicePaymentSettings(requestConfig, references, payload);

      return NextResponse.json(result);
    }
    if (action === "confirmInvoiceGroups") {
      const result = await confirmInvoiceGroups(requestConfig, references, payload);

      return NextResponse.json(result);
    }
    if (action === "confirmInvoiceDrafts") {
      const result = await confirmInvoiceDrafts(requestConfig, references, payload);

      return NextResponse.json(result);
    }

    return NextResponse.json({ error: `不支援的動作：${action}` }, { status: 400 });
  } catch (error) {
    return NextResponse.json(
      {
        error: error instanceof Error ? error.message : "記帳寫入失敗。"
      },
      { status: 500 }
    );
  }
}
