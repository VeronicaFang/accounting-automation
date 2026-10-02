"use client";

import { Fragment, useEffect, useMemo, useState } from "react";
import { useSearchParams } from "next/navigation";

import { BudgetItemOptionGroups } from "@/components/budget-item-option-groups";
import { PageHeader } from "@/components/page-header";
import { filterExpenses, filterExpensesByPaymentScheduleIds, getDefaultExpenseMonths, monthKeyFromDateValue } from "@/lib/accounting/dashboard-filters";
import { buildExpenseDisplayRows, sortExpenseDisplayRows, type ExpenseDisplaySortDirection, type ExpenseDisplaySortKey } from "@/lib/accounting/invoice-grouping";
import { isStoredSupabaseSessionValid, readStoredSupabaseSession } from "@/lib/auth/supabase-auth";
import { groupBudgetItems, type BudgetGroupOption, type BudgetItemOption } from "@/lib/budget-item-groups";
import { fetchSupabaseRows } from "@/lib/data/supabase-rest";
import { getSupabaseExpenses, getSupabaseInstallmentSchedulesByMonth, type InstallmentScheduleRecord } from "@/lib/data/supabase-repository";
import { formatCurrency } from "@/lib/format";
import type { ExpenseRecord } from "@/lib/types";

type LoadState = "signed-out" | "expired" | "loading" | "ready" | "error";

type BudgetItemLookup = BudgetItemOption;

type CreditCardLookup = {
  id: string;
  name: string;
  cutoff_day: number;
};

type Message = {
  tone: "success" | "error" | "muted";
  text: string;
};

type MonthFilterValue = "" | "all" | string;
type SourceFilterValue = "" | "invoice" | "manual";
type PaymentToolFilterValue = "" | "cash" | "credit_card";

type ExpenseSortOption = `${ExpenseDisplaySortKey}:${ExpenseDisplaySortDirection}`;

type InvoicePaymentEdit = {
  paymentToolType: "cash" | "credit_card";
  creditCardId: string;
  installmentCount: number;
};

function paymentLabel(expense: ExpenseRecord): string {
  if (expense.paymentToolType === "credit_card") {
    return `信用卡 ${expense.creditCardName ?? ""}`.trim();
  }

  return "現金";
}

const merchantTags = [
  { label: "蝦皮", value: "蝦皮" },
  { label: "拼多多", value: "拼多多" },
  { label: "淘寶", value: "淘寶" }
];
function getStateText(state: LoadState, count: number): string {
  if (state === "ready") {
    return `已連線 Supabase，顯示 ${count} 筆消費明細`;
  }

  if (state === "loading") {
    return "正在讀取 Supabase";
  }

  if (state === "expired") {
    return "Session 已過期，請重新登入";
  }

  if (state === "error") {
    return "Supabase 讀取失敗";
  }

  return "請先登入 Supabase";
}

export function ExpensesClient() {
  const [expenses, setExpenses] = useState<ExpenseRecord[]>([]);
  const [budgetItems, setBudgetItems] = useState<BudgetItemLookup[]>([]);
  const [budgetGroups, setBudgetGroups] = useState<BudgetGroupOption[]>([]);
  const [creditCards, setCreditCards] = useState<CreditCardLookup[]>([]);
  const [dateEdits, setDateEdits] = useState<Record<string, string>>({});
  const [itemEdits, setItemEdits] = useState<Record<string, string>>({});
  const [budgetEdits, setBudgetEdits] = useState<Record<string, string>>({});
  const [paymentEdits, setPaymentEdits] = useState<Record<string, string>>({});
  const [cardEdits, setCardEdits] = useState<Record<string, string>>({});
  const [amountEdits, setAmountEdits] = useState<Record<string, string>>({});
  const [state, setState] = useState<LoadState>("signed-out");
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<Message>({ tone: "muted", text: "可直接修正品項、預算項目，或刪除錯誤與重複消費。" });
  const [busyExpenseId, setBusyExpenseId] = useState<string | null>(null);
  const [showAddForm, setShowAddForm] = useState(false);
  const [addBusy, setAddBusy] = useState(false);
  const today = new Date().toISOString().slice(0, 10);
  const [newExpense, setNewExpense] = useState({
    consumptionDate: today,
    merchantName: "",
    itemDescription: "",
    amount: "",
    budgetItemId: "",
    paymentToolType: "cash",
    creditCardId: "",
    installmentCount: 1,
    showInstallment: false
  });
  const searchParams = useSearchParams();
  const currentMonth = monthKeyFromDateValue();
  const defaultMonths = useMemo(() => getDefaultExpenseMonths(currentMonth), [currentMonth]);
  const queryMonth = searchParams.get("month") ?? "";
  const queryBillMonth = searchParams.get("billMonth") ?? "";
  const queryCard = searchParams.get("card") ?? "";
  const queryBudget = searchParams.get("budget") ?? "";
  const queryMerchant = searchParams.get("merchant") ?? "";
  const queryTag = searchParams.get("tag") ?? "";
  const queryText = searchParams.get("q") ?? "";
  const [selectedMonth, setSelectedMonth] = useState<MonthFilterValue>(queryMonth);
  const [sourceFilter, setSourceFilter] = useState<SourceFilterValue>("");
  const [paymentToolFilter, setPaymentToolFilter] = useState<PaymentToolFilterValue>(queryCard ? "credit_card" : "");
  const [selectedCard, setSelectedCard] = useState(queryCard);
  const [selectedBudget, setSelectedBudget] = useState(queryBudget);
  const [searchText, setSearchText] = useState(queryText);
  const [activeTag, setActiveTag] = useState(queryTag || queryMerchant);
  const [invoicePaymentEdits, setInvoicePaymentEdits] = useState<Record<string, InvoicePaymentEdit>>({});
  const [installmentSchedules, setInstallmentSchedules] = useState<InstallmentScheduleRecord[]>([]);
  const [expandedInvoices, setExpandedInvoices] = useState<Set<string>>(new Set());
  const [sortOption, setSortOption] = useState<ExpenseSortOption>("date:desc");
  const [selectedExpenseIds, setSelectedExpenseIds] = useState<Set<string>>(new Set());

  async function loadExpenses(accessToken: string, isCurrent = () => true) {
    const [rows, budgetRows, budgetGroupRows, cardRows] = await Promise.all([
      getSupabaseExpenses(accessToken),
      fetchSupabaseRows<BudgetItemLookup>(
        "budget_items",
        {
          select: "id,name,legacy_id,legacy_name,budget_group_id,display_order",
          is_active: "eq.true",
          order: "legacy_code.asc"
        },
        undefined,
        accessToken
      ),
      fetchSupabaseRows<BudgetGroupOption>("budget_groups", { select: "id,name,display_order", order: "display_order.asc" }, undefined, accessToken),
      fetchSupabaseRows<CreditCardLookup>(
        "credit_cards",
        { select: "id,name,cutoff_day", is_active: "eq.true", order: "name.asc" },
        undefined,
        accessToken
      )
    ]);

    if (!isCurrent()) {
      return;
    }

    setExpenses(rows);
    setBudgetItems(budgetRows);
    setBudgetGroups(budgetGroupRows);
    setCreditCards(cardRows);
    setItemEdits(Object.fromEntries(rows.map((expense) => [expense.id, expense.itemDescription])));
    setBudgetEdits(Object.fromEntries(rows.map((expense) => [expense.id, expense.budgetItemId])));
    setPaymentEdits(Object.fromEntries(rows.map((expense) => [expense.id, expense.paymentToolType])));
    setCardEdits(Object.fromEntries(rows.map((expense) => [expense.id, expense.creditCardName ?? ""])));
    setAmountEdits(Object.fromEntries(rows.map((expense) => [expense.id, String(expense.amount)])));
    setInvoicePaymentEdits(Object.fromEntries(
      buildExpenseDisplayRows(rows)
        .filter((row) => row.kind === "invoice")
        .map((row) => [
          row.invoiceNumber,
          {
            paymentToolType: row.paymentToolType,
            creditCardId: row.creditCardId ?? "",
            installmentCount: row.installmentCount
          }
        ])
    ));
    setState("ready");

    if (queryBillMonth && queryCard) {
      const matchedCard = cardRows.find((c) => c.name.toLowerCase() === queryCard.toLowerCase());
      if (matchedCard) {
        getSupabaseInstallmentSchedulesByMonth(queryBillMonth, matchedCard.id, accessToken)
          .then((schedules) => { if (isCurrent()) setInstallmentSchedules(schedules); })
          .catch(() => {});
      }
    }
  }

  useEffect(() => {
    setSelectedMonth(queryMonth);
    setSearchText(queryText);
    setActiveTag(queryTag || queryMerchant);
  }, [queryMonth, queryText, queryTag, queryMerchant]);
  useEffect(() => {
    const session = readStoredSupabaseSession(window.localStorage);

    if (!session) {
      setState("signed-out");
      return;
    }

    if (!isStoredSupabaseSessionValid(window.localStorage)) {
      setState("expired");
      return;
    }

    let isCurrent = true;
    setState("loading");
    setError(null);

    loadExpenses(session.accessToken, () => isCurrent).catch((caughtError) => {
      if (!isCurrent) {
        return;
      }

      setExpenses([]);
      setError(caughtError instanceof Error ? caughtError.message : "Supabase 讀取失敗");
      setState("error");
    });

    return () => {
      isCurrent = false;
    };
  }, []);

  const availableMonths = useMemo(
    () => [...new Set(expenses.map((expense) => expense.budgetMonth))].sort().reverse(),
    [expenses]
  );
  const cardCutoffDayByName = useMemo(
    () => new Map(creditCards.map((c) => [c.name.toLowerCase(), c.cutoff_day])),
    [creditCards]
  );
  const groupedBudgetFilterOptions = useMemo(() => groupBudgetItems(budgetItems, budgetGroups), [budgetGroups, budgetItems]);

  const visibleExpenses = useMemo(() => {
    const activeBillMonth = queryBillMonth || undefined;
    if (activeBillMonth && selectedCard) {
      const scheduleExpenseIds = installmentSchedules.map((schedule) => schedule.expenseId);
      const linkedExpenses = filterExpensesByPaymentScheduleIds(expenses, scheduleExpenseIds);

      return filterExpenses(linkedExpenses, {
        paymentToolType: paymentToolFilter || undefined,
        creditCardName: selectedCard,
        budgetItemName: selectedBudget || undefined,
        merchantTag: activeTag || undefined,
        sourceType: sourceFilter || undefined,
        query: searchText || undefined
      });
    }

    const cutoffDay = activeBillMonth && selectedCard
      ? cardCutoffDayByName.get(selectedCard.toLowerCase())
      : undefined;

    return filterExpenses(expenses, {
      billMonth: activeBillMonth,
      creditCardCutoffDay: cutoffDay,
      month: activeBillMonth || selectedMonth === "all" ? undefined : (selectedMonth || undefined),
      months: activeBillMonth || selectedMonth ? undefined : defaultMonths,
      paymentToolType: paymentToolFilter || undefined,
      creditCardName: selectedCard || undefined,
      budgetItemName: selectedBudget || undefined,
      merchantTag: activeTag || undefined,
      sourceType: sourceFilter || undefined,
      query: searchText || undefined
    });
  }, [activeTag, cardCutoffDayByName, defaultMonths, expenses, installmentSchedules, paymentToolFilter, queryBillMonth, searchText, selectedBudget, selectedCard, selectedMonth, sourceFilter]);
  const paymentScheduleTotal = useMemo(
    () => installmentSchedules.reduce((total, schedule) => total + schedule.scheduleAmount, 0),
    [installmentSchedules]
  );
  const visibleExpenseTotal = useMemo(
    () => queryBillMonth && selectedCard
      ? paymentScheduleTotal
      : visibleExpenses.reduce((total, expense) => total + expense.amount, 0),
    [paymentScheduleTotal, queryBillMonth, selectedCard, visibleExpenses]
  );
  const displayRows = useMemo(() => {
    const [sortKey, direction] = sortOption.split(":") as [ExpenseDisplaySortKey, ExpenseDisplaySortDirection];
    return sortExpenseDisplayRows(buildExpenseDisplayRows(visibleExpenses), sortKey, direction);
  }, [sortOption, visibleExpenses]);
  const visibleInvoiceNumbers = useMemo(() => displayRows.filter((row) => row.kind === "invoice").map((row) => row.invoiceNumber), [displayRows]);
  const expandedVisibleInvoiceCount = visibleInvoiceNumbers.filter((invoiceNumber) => expandedInvoices.has(invoiceNumber)).length;
  const visibleExpenseIds = useMemo(() => Array.from(new Set(displayRows.flatMap((row) => row.kind === "manual" ? [row.expense.id] : row.expenses.map((expense) => expense.id)))), [displayRows]);
  const selectedVisibleExpenseIds = useMemo(() => visibleExpenseIds.filter((id) => selectedExpenseIds.has(id)), [selectedExpenseIds, visibleExpenseIds]);
  const allVisibleSelected = visibleExpenseIds.length > 0 && selectedVisibleExpenseIds.length === visibleExpenseIds.length;
  const someVisibleSelected = selectedVisibleExpenseIds.length > 0 && !allVisibleSelected;

  useEffect(() => {
    setSelectedExpenseIds((current) => {
      const visible = new Set(visibleExpenseIds);
      const next = new Set(Array.from(current).filter((id) => visible.has(id)));
      return next.size === current.size ? current : next;
    });
  }, [visibleExpenseIds]);

  function setRowSelected(expenseIds: string[], checked: boolean) {
    setSelectedExpenseIds((current) => {
      const next = new Set(current);
      expenseIds.forEach((id) => {
        if (checked) next.add(id);
        else next.delete(id);
      });
      return next;
    });
  }

  function setAllVisibleSelected(checked: boolean) {
    setSelectedExpenseIds((current) => {
      const next = new Set(current);
      visibleExpenseIds.forEach((id) => {
        if (checked) next.add(id);
        else next.delete(id);
      });
      return next;
    });
  }

  async function deleteSelectedExpenses() {
    const expenseIds = Array.from(selectedExpenseIds);

    if (expenseIds.length === 0) {
      setMessage({ tone: "error", text: "請先勾選要刪除的消費。" });
      return;
    }

    if (!window.confirm(`確定刪除已選 ${expenseIds.length} 筆消費明細嗎？\n刪除後會同步更新現金流與信用卡帳單預估。`)) {
      return;
    }

    setBusyExpenseId("bulk-delete");
    setMessage({ tone: "muted", text: "正在批次刪除消費並更新現金流..." });

    try {
      const result = await submitExpenseAction("deleteExpenses", { expenseIds });
      setSelectedExpenseIds(new Set());
      setMessage({ tone: "success", text: `已批次刪除 ${result?.deletedExpenses ?? expenseIds.length} 筆消費。` });
    } catch (caughtError) {
      setMessage({ tone: "error", text: caughtError instanceof Error ? caughtError.message : "批次刪除消費失敗。" });
    } finally {
      setBusyExpenseId(null);
    }
  }

  function toggleInvoice(invoiceNumber: string) {
    setExpandedInvoices((current) => {
      const next = new Set(current);
      if (next.has(invoiceNumber)) next.delete(invoiceNumber);
      else next.add(invoiceNumber);
      return next;
    });
  }
  function expandAllVisibleInvoices() {
    setExpandedInvoices((current) => new Set([...current, ...visibleInvoiceNumbers]));
  }

  function collapseAllVisibleInvoices() {
    setExpandedInvoices((current) => {
      const visible = new Set(visibleInvoiceNumbers);
      return new Set(Array.from(current).filter((invoiceNumber) => !visible.has(invoiceNumber)));
    });
  }
  const activeContext = [
    queryBillMonth ? `帳單月 ${queryBillMonth}` : selectedMonth === "all" ? "全部月份" : selectedMonth ? `月份 ${selectedMonth}` : `預設 ${defaultMonths.join("、")}`,
    paymentToolFilter === "cash" ? "支付 現金" : paymentToolFilter === "credit_card" ? "支付 信用卡" : "",
    selectedCard ? `信用卡 ${selectedCard}` : "",
    selectedBudget ? `預算 ${selectedBudget}` : "",
    activeTag ? `店家 ${activeTag}` : "",
    sourceFilter === "invoice" ? "發票匯入" : sourceFilter === "manual" ? "手動入帳" : "",
    searchText ? `搜尋 ${searchText}` : ""
  ].filter(Boolean);
  async function submitExpenseAction(action: string, body: Record<string, unknown>) {
    const session = readStoredSupabaseSession(window.localStorage);

    if (!session || !isStoredSupabaseSessionValid(window.localStorage)) {
      setMessage({ tone: "error", text: "Supabase session 已過期，請重新登入。" });
      return null;
    }

    const response = await fetch("/api/accounting/expense-entry", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${session.accessToken}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({ action, ...body })
    });
    const result = (await response.json()) as Record<string, unknown>;

    if (!response.ok) {
      throw new Error(typeof result.error === "string" ? result.error : "消費明細更新失敗。");
    }

    await loadExpenses(session.accessToken);
    return result;
  }

  async function saveExpenseDetails(expense: ExpenseRecord) {
    const consumptionDate = String(dateEdits[expense.id] ?? expense.consumptionDate).trim();
    const itemDescription = String(itemEdits[expense.id] ?? "").trim();
    const budgetItemId = String(budgetEdits[expense.id] ?? "").trim();
    const paymentToolType = String(paymentEdits[expense.id] ?? expense.paymentToolType);
    const creditCardName = String(cardEdits[expense.id] ?? expense.creditCardName ?? "").trim();
    const amountRaw = String(amountEdits[expense.id] ?? expense.amount).replace(/,/g, "");
    const newAmount = Number(amountRaw);

    if (!/^\d{4}-\d{2}-\d{2}$/.test(consumptionDate)) {
      setMessage({ tone: "error", text: "請輸入有效的消費日期。" });
      return;
    }

    if (!itemDescription) {
      setMessage({ tone: "error", text: "品項不可空白。" });
      return;
    }

    if (!budgetItemId) {
      setMessage({ tone: "error", text: "請選擇預算項目。" });
      return;
    }

    if (!Number.isFinite(newAmount) || newAmount < 0) {
      setMessage({ tone: "error", text: "請輸入有效的消費金額（≥ 0）。" });
      return;
    }

    if (paymentToolType === "credit_card" && !creditCardName) {
      setMessage({ tone: "error", text: "請選擇信用卡。" });
      return;
    }

    const dateChanged = consumptionDate !== expense.consumptionDate;
    const amountChanged = newAmount !== expense.amount;
    const paymentChanged = paymentToolType !== expense.paymentToolType || creditCardName !== (expense.creditCardName ?? "");

    setBusyExpenseId(expense.id);
    setMessage({ tone: "muted", text: "正在更新消費明細..." });

    try {
      const body: Record<string, unknown> = { expenseId: expense.id, itemDescription, budgetItemId };

      if (dateChanged) {
        body.consumptionDate = consumptionDate;
      }

      if (amountChanged || paymentChanged) {
        body.amount = newAmount;
        body.paymentToolType = paymentToolType;

        if (paymentToolType === "credit_card") {
          body.creditCardName = creditCardName;
        }
      }

      await submitExpenseAction("updateExpenseDetails", body);
      setMessage({ tone: "success", text: "消費明細已更新。" });
    } catch (caughtError) {
      setMessage({ tone: "error", text: caughtError instanceof Error ? caughtError.message : "消費明細更新失敗。" });
    } finally {
      setBusyExpenseId(null);
    }
  }

  async function deleteExpense(expense: ExpenseRecord) {
    if (!window.confirm(`刪除這筆消費？\n${expense.consumptionDate} ${expense.merchantName} ${expense.itemDescription}`)) {
      return;
    }

    setBusyExpenseId(expense.id);
    setMessage({ tone: "muted", text: "正在刪除消費並更新現金流..." });

    try {
      const result = await submitExpenseAction("deleteExpenses", { expenseIds: [expense.id] });
      setMessage({ tone: "success", text: `已刪除 ${result?.deletedExpenses ?? 0} 筆消費。` });
    } catch (caughtError) {
      setMessage({ tone: "error", text: caughtError instanceof Error ? caughtError.message : "刪除消費失敗。" });
    } finally {
      setBusyExpenseId(null);
    }
  }

  async function deleteInvoiceGroup(invoiceNumber: string, groupExpenses: ExpenseRecord[]) {
    if (!window.confirm(`確定刪除發票 ${invoiceNumber} 的全部明細嗎？`)) return;
    setBusyExpenseId(invoiceNumber);
    try {
      const result = await submitExpenseAction("deleteExpenses", { expenseIds: groupExpenses.map((expense) => expense.id) });
      setMessage({ tone: "success", text: `已刪除發票 ${invoiceNumber}，共 ${result?.deletedExpenses ?? groupExpenses.length} 筆明細。` });
    } catch (caughtError) {
      setMessage({ tone: "error", text: caughtError instanceof Error ? caughtError.message : "刪除發票失敗。" });
    } finally {
      setBusyExpenseId(null);
    }
  }
  function updateInvoicePaymentEdit(invoiceNumber: string, patch: Partial<InvoicePaymentEdit>) {
    setInvoicePaymentEdits((current) => {
      const existing = current[invoiceNumber] ?? { paymentToolType: "cash", creditCardId: "", installmentCount: 1 };
      const next = { ...existing, ...patch };
      if (next.paymentToolType === "cash") {
        next.creditCardId = "";
        next.installmentCount = 1;
      }
      return { ...current, [invoiceNumber]: next };
    });
  }

  async function saveInvoicePayment(invoiceNumber: string) {
    const edit = invoicePaymentEdits[invoiceNumber];
    if (!edit) return;

    if (edit.paymentToolType === "credit_card" && !edit.creditCardId) {
      setMessage({ tone: "error", text: "請選擇信用卡。" });
      return;
    }

    setBusyExpenseId(invoiceNumber);
    setMessage({ tone: "muted", text: "正在更新發票付款設定..." });

    try {
      await submitExpenseAction("updateInvoicePaymentSettings", {
        invoiceNumber,
        paymentToolType: edit.paymentToolType,
        creditCardId: edit.paymentToolType === "credit_card" ? edit.creditCardId : null,
        installmentCount: edit.paymentToolType === "credit_card" ? edit.installmentCount : 1
      });
      setMessage({ tone: "success", text: `已更新發票 ${invoiceNumber} 的付款設定。` });
    } catch (caughtError) {
      setMessage({ tone: "error", text: caughtError instanceof Error ? caughtError.message : "更新發票付款設定失敗。" });
    } finally {
      setBusyExpenseId(null);
    }
  }
  function resetAddForm() {
    setNewExpense({
      consumptionDate: new Date().toISOString().slice(0, 10),
      merchantName: "",
      itemDescription: "",
      amount: "",
      budgetItemId: "",
      paymentToolType: "cash",
      creditCardId: "",
      installmentCount: 1,
      showInstallment: false
    });
    setShowAddForm(false);
  }

  async function addExpense() {
    const { consumptionDate, merchantName, itemDescription, amount, budgetItemId, paymentToolType, creditCardId, installmentCount } = newExpense;

    if (!consumptionDate) {
      setMessage({ tone: "error", text: "請填寫消費日期。" });
      return;
    }

    if (!itemDescription.trim()) {
      setMessage({ tone: "error", text: "品項不可空白。" });
      return;
    }

    if (!budgetItemId) {
      setMessage({ tone: "error", text: "請選擇預算項目。" });
      return;
    }

    const amountNum = Number(amount);

    if (!amount || !Number.isFinite(amountNum) || amountNum <= 0) {
      setMessage({ tone: "error", text: "請輸入有效的消費金額（> 0）。" });
      return;
    }

    if (paymentToolType === "credit_card" && !creditCardId) {
      setMessage({ tone: "error", text: "請選擇信用卡。" });
      return;
    }

    setAddBusy(true);
    setMessage({ tone: "muted", text: "正在新增消費..." });

    try {
      await submitExpenseAction("singleExpense", {
        consumptionDate,
        merchantName,
        itemDescription,
        amount: amountNum,
        budgetItemId,
        paymentToolType,
        creditCardId: paymentToolType === "credit_card" ? creditCardId : "",
        installmentCount: paymentToolType === "credit_card" ? installmentCount : 1,
        notes: "",
        sourceSystem: "manual_no_invoice",
        sourceTable: "expense_entry"
      });
      setMessage({ tone: "success", text: "消費已新增。" });
      resetAddForm();
    } catch (caughtError) {
      setMessage({ tone: "error", text: caughtError instanceof Error ? caughtError.message : "新增消費失敗。" });
    } finally {
      setAddBusy(false);
    }
  }

  return (
    <>
      <PageHeader
        eyebrow="消費明細"
        title="已記錄消費"
        description="可依月份、店家、品項、信用卡或預算項目查找；預設顯示本月與前月。"
      />
      <div className={`data-source-pill data-source-${state}`}>{getStateText(state, visibleExpenses.length)} / 全部 {expenses.length} 筆</div>
      <div className={`entry-message entry-message-${message.tone}`}>{message.text}</div>
      {error ? <p className="error-text">{error}</p> : null}
      <section className="surface section-block filter-panel">
        <div className="filter-row">
          <label>
            月份
            <select value={selectedMonth} onChange={(event) => setSelectedMonth(event.target.value)}>
              <option value="">本月與前月</option>
              <option value="all">全部月份</option>
              {availableMonths.map((month) => (
                <option key={month} value={month}>
                  {month}
                </option>
              ))}
            </select>
          </label>
          <label className="filter-search">
            搜尋
            <input
              placeholder="店家或品項關鍵字"
              value={searchText}
              onChange={(event) => setSearchText(event.target.value)}
            />
          </label>
          <label>
            預算項目
            <select value={selectedBudget} onChange={(event) => setSelectedBudget(event.target.value)}>
              <option value="">全部預算項目</option>
              {groupedBudgetFilterOptions.map((group) => <optgroup key={group.id} label={group.name}>{group.items.map((item) => <option key={item.id} value={item.label}>{item.label}</option>)}</optgroup>)}
            </select>
          </label>
          <label>
            支付工具
            <select value={paymentToolFilter} onChange={(event) => { const next = event.target.value as PaymentToolFilterValue; setPaymentToolFilter(next); if (next !== "credit_card") setSelectedCard(""); }}>
              <option value="">全部支付工具</option>
              <option value="cash">現金</option>
              <option value="credit_card">信用卡</option>
            </select>
          </label>
          {paymentToolFilter === "credit_card" ? (
            <label>
              信用卡
              <select value={selectedCard} onChange={(event) => setSelectedCard(event.target.value)}>
                <option value="">全部信用卡</option>
                {creditCards.map((card) => (
                  <option key={card.id} value={card.name}>
                    {card.name}
                  </option>
                ))}
              </select>
            </label>
          ) : null}
          <button className="secondary-action" type="button" onClick={() => { setSelectedMonth(""); setSourceFilter(""); setPaymentToolFilter(""); setSelectedCard(""); setSelectedBudget(""); setSearchText(""); setActiveTag(""); }}>
            清除篩選
          </button>
        </div>
        <div className="tag-row">
          {[
            { label: "手動入帳", value: "manual" as const },
            { label: "發票匯入", value: "invoice" as const }
          ].map((filter) => (
            <button
              key={filter.value}
              className={sourceFilter === filter.value ? "tag-button tag-button-active" : "tag-button"}
              type="button"
              onClick={() => setSourceFilter((current) => (current === filter.value ? "" : filter.value))}
            >
              {filter.label}
            </button>
          ))}
        </div>
        <div className="tag-row">
          {merchantTags.map((tag) => (
            <button
              key={tag.value}
              className={activeTag === tag.value ? "tag-button tag-button-active" : "tag-button"}
              type="button"
              onClick={() => setActiveTag((current) => (current === tag.value ? "" : tag.value))}
            >
              {tag.label}
            </button>
          ))}
        </div>
        <p className="muted">{activeContext.length > 0 ? `目前條件：${activeContext.join("、")}` : "目前條件：本月與前月"}</p>
      </section>
      <section className="surface section-block">
        {showAddForm ? (
          <div className="quick-add-form">
            <div className="quick-add-title">新增消費</div>
            <div className="quick-add-fields">
              <label>
                消費日
                <input
                  type="date"
                  value={newExpense.consumptionDate}
                  onChange={(e) => setNewExpense((prev) => ({ ...prev, consumptionDate: e.target.value }))}
                />
              </label>
              <label>
                店家
                <input
                  type="text"
                  placeholder="選填"
                  value={newExpense.merchantName}
                  onChange={(e) => setNewExpense((prev) => ({ ...prev, merchantName: e.target.value }))}
                />
              </label>
              <label>
                品項
                <input
                  type="text"
                  placeholder="必填"
                  value={newExpense.itemDescription}
                  onChange={(e) => setNewExpense((prev) => ({ ...prev, itemDescription: e.target.value }))}
                />
              </label>
              <label>
                金額
                <input
                  type="number"
                  min={1}
                  step={1}
                  placeholder="必填"
                  value={newExpense.amount}
                  onChange={(e) => setNewExpense((prev) => ({ ...prev, amount: e.target.value }))}
                />
              </label>
              <label>
                預算項目
                <select
                  value={newExpense.budgetItemId}
                  onChange={(e) => setNewExpense((prev) => ({ ...prev, budgetItemId: e.target.value }))}
                >
                  <option value="">請選擇</option>
                  <BudgetItemOptionGroups budgetItems={budgetItems} budgetGroups={budgetGroups} />
                </select>
              </label>
              <label>
                支付
                <select
                  value={newExpense.paymentToolType}
                  onChange={(e) => setNewExpense((prev) => ({ ...prev, paymentToolType: e.target.value, creditCardId: "" }))}
                >
                  <option value="cash">現金</option>
                  <option value="credit_card">信用卡</option>
                </select>
              </label>
              {newExpense.paymentToolType === "credit_card" ? (
                <label>
                  信用卡
                  <select
                    value={newExpense.creditCardId}
                    onChange={(e) => setNewExpense((prev) => ({ ...prev, creditCardId: e.target.value }))}
                  >
                    <option value="">請選擇</option>
                    {creditCards.map((card) => (
                      <option key={card.id} value={card.id}>
                        {card.name}
                      </option>
                    ))}
                  </select>
                </label>
              ) : null}
              {newExpense.paymentToolType === "credit_card" && !newExpense.showInstallment ? (
                <label style={{ alignSelf: "flex-end" }}>
                  <span style={{ visibility: "hidden" }}>placeholder</span>
                  <button
                    className="installment-toggle-btn"
                    type="button"
                    onClick={() => setNewExpense((prev) => ({ ...prev, showInstallment: true }))}
                  >
                    分期
                  </button>
                </label>
              ) : null}
              {newExpense.paymentToolType === "credit_card" && newExpense.showInstallment ? (
                <label>
                  分期期數
                  <div className="installment-inline">
                    <select
                      value={newExpense.installmentCount}
                      onChange={(e) => setNewExpense((prev) => ({ ...prev, installmentCount: Number(e.target.value) }))}
                    >
                      {[3, 6, 12, 18, 24, 30, 36].map((n) => (
                        <option key={n} value={n}>{n} 期</option>
                      ))}
                    </select>
                    <button
                      className="installment-cancel-btn"
                      type="button"
                      onClick={() => setNewExpense((prev) => ({ ...prev, showInstallment: false, installmentCount: 1 }))}
                    >
                      ×
                    </button>
                  </div>
                </label>
              ) : null}
            </div>
            <div className="quick-add-actions">
              <button className="primary-action" type="button" onClick={addExpense} disabled={addBusy}>
                {addBusy ? "新增中..." : "確認新增"}
              </button>
              <button className="secondary-action" type="button" onClick={resetAddForm} disabled={addBusy}>
                取消
              </button>
            </div>
          </div>
        ) : (
          <button
            className="secondary-action"
            type="button"
            onClick={() => setShowAddForm(true)}
            disabled={state !== "ready"}
          >
            + 新增消費
          </button>
        )}
      </section>
      <section className="surface section-block">
        <div className="section-heading">
          <h2>消費列表</h2>
          <span>{visibleExpenses.length} 筆</span>
        </div>
        <div className="expense-filter-summary">
          <div>
            <span>{queryBillMonth && selectedCard ? "帳單排程合計" : "目前篩選合計"}</span>
            <strong>{formatCurrency(visibleExpenseTotal)}</strong>
            <small>{queryBillMonth && selectedCard
              ? `${queryBillMonth} ${selectedCard} 的有效付款排程金額`
              : "依目前月份、搜尋、預算項目與支付工具條件加總"}</small>
          </div>
          <div>
            <span>符合明細</span>
            <strong>{visibleExpenses.length} 筆</strong>
            <small>{searchText ? `搜尋「${searchText}」` : "套用目前篩選條件"}</small>
          </div>
        </div>
        <div className="bulk-delete-toolbar">
          <label className="bulk-select-all">
            <input
              type="checkbox"
              checked={allVisibleSelected}
              ref={(input) => { if (input) input.indeterminate = someVisibleSelected; }}
              onChange={(event) => setAllVisibleSelected(event.target.checked)}
              disabled={visibleExpenseIds.length === 0 || busyExpenseId === "bulk-delete"}
            />
            <span>全選目前列表</span>
          </label>
          <span className="muted">已選 {selectedVisibleExpenseIds.length} 筆明細</span>
          <div className="expense-list-tools" aria-label="列表檢視工具">
            <label>
              <span>排序</span>
              <select value={sortOption} onChange={(event) => setSortOption(event.target.value as ExpenseSortOption)}>
                <option value="date:desc">消費日：新到舊</option>
                <option value="date:asc">消費日：舊到新</option>
                <option value="amount:desc">金額：高到低</option>
                <option value="amount:asc">金額：低到高</option>
              </select>
            </label>
            <button
              className="secondary-action"
              type="button"
              disabled={visibleInvoiceNumbers.length === 0 || expandedVisibleInvoiceCount === visibleInvoiceNumbers.length}
              onClick={expandAllVisibleInvoices}
            >
              展開全部發票
            </button>
            <button
              className="secondary-action"
              type="button"
              disabled={expandedVisibleInvoiceCount === 0}
              onClick={collapseAllVisibleInvoices}
            >
              收合全部發票
            </button>
          </div>
          <button
            className="secondary-action danger-action"
            type="button"
            disabled={selectedVisibleExpenseIds.length === 0 || busyExpenseId === "bulk-delete"}
            onClick={deleteSelectedExpenses}
          >
            {busyExpenseId === "bulk-delete" ? "刪除中" : "批次刪除"}
          </button>
        </div>
        <div className="table-scroll">
          <table className="data-table expenses-table">
            <thead>
              <tr>
                <th>選取</th>
                <th>消費日</th>
                <th>預算月</th>
                <th>店家</th>
                <th>品項</th>
                <th>預算項目</th>
                <th>支付</th>
                <th>金額</th>
                <th>操作</th>
              </tr>
            </thead>
            <tbody>
              {displayRows.map((row) => {
                if (row.kind === "manual") {
                  const expense = row.expense;
                  const isBusy = busyExpenseId === expense.id;
                  const dateValue = dateEdits[expense.id] ?? expense.consumptionDate;
                  const itemValue = itemEdits[expense.id] ?? expense.itemDescription;
                  const budgetValue = budgetEdits[expense.id] ?? expense.budgetItemId;
                  const paymentValue = paymentEdits[expense.id] ?? expense.paymentToolType;
                  const cardValue = cardEdits[expense.id] ?? (expense.creditCardName ?? "");
                  const amountValue = amountEdits[expense.id] ?? String(expense.amount);
                  const isChanged = dateValue !== expense.consumptionDate || itemValue.trim() !== expense.itemDescription || budgetValue !== expense.budgetItemId || paymentValue !== expense.paymentToolType || cardValue !== (expense.creditCardName ?? "") || Number(amountValue) !== expense.amount;
                  return <tr key={expense.id}>
                    <td><input className="bulk-row-checkbox" type="checkbox" aria-label={`選取 ${expense.merchantName || "未填"} ${expense.itemDescription || "消費"}`} checked={selectedExpenseIds.has(expense.id)} disabled={isBusy || busyExpenseId === "bulk-delete"} onChange={(event) => setRowSelected([expense.id], event.target.checked)} /></td>
                    <td><input className="expense-date-input" type="date" value={dateValue} disabled={isBusy} onChange={(event) => setDateEdits((current) => ({ ...current, [expense.id]: event.target.value }))} /></td><td>{expense.budgetMonth}</td><td>{expense.merchantName || "未填"}</td>
                    <td><input className="expense-item-input" value={itemValue} onChange={(event) => setItemEdits((current) => ({ ...current, [expense.id]: event.target.value }))} /></td>
                    <td><select className="expense-budget-select" value={budgetValue} onChange={(event) => setBudgetEdits((current) => ({ ...current, [expense.id]: event.target.value }))}><option value="">請選擇</option><BudgetItemOptionGroups budgetItems={budgetItems} budgetGroups={budgetGroups} /></select></td>
                    <td><div className="expense-payment-cell"><select className="expense-budget-select" value={paymentValue} disabled={isBusy} onChange={(event) => setPaymentEdits((current) => ({ ...current, [expense.id]: event.target.value }))}><option value="cash">現金</option><option value="credit_card">信用卡</option></select>{paymentValue === "credit_card" ? <select className="expense-budget-select" value={cardValue} disabled={isBusy} onChange={(event) => setCardEdits((current) => ({ ...current, [expense.id]: event.target.value }))}><option value="">請選擇</option>{creditCards.map((card) => <option key={card.id} value={card.name}>{card.name}</option>)}</select> : null}</div></td>
                    <td><input className="expense-amount-input" type="number" min="0" step="1" value={amountValue} disabled={isBusy} onChange={(event) => setAmountEdits((current) => ({ ...current, [expense.id]: event.target.value }))} /></td>
                    <td><div className="row-actions"><button className="secondary-action" disabled={isBusy || !isChanged} onClick={() => saveExpenseDetails(expense)} type="button">儲存</button><button className="secondary-action danger-action" disabled={isBusy} onClick={() => deleteExpense(expense)} type="button">刪除</button></div></td>
                  </tr>;
                }

                const expanded = expandedInvoices.has(row.invoiceNumber);
                const first = row.expenses[0];
                const discountTarget = row.expenses.filter((expense) => expense.lineType !== "discount").sort((a, b) => (b.originalAmount ?? b.amount) - (a.originalAmount ?? a.amount))[0];
                const invoicePaymentEdit = invoicePaymentEdits[row.invoiceNumber] ?? {
                  paymentToolType: row.paymentToolType,
                  creditCardId: row.creditCardId ?? "",
                  installmentCount: row.installmentCount
                };
                const invoicePaymentChanged = invoicePaymentEdit.paymentToolType !== row.paymentToolType
                  || invoicePaymentEdit.creditCardId !== (row.creditCardId ?? "")
                  || invoicePaymentEdit.installmentCount !== row.installmentCount;
                const invoiceExpenseIds = row.expenses.map((expense) => expense.id);
                const invoiceSelected = invoiceExpenseIds.length > 0 && invoiceExpenseIds.every((id) => selectedExpenseIds.has(id));
                const invoicePartiallySelected = invoiceExpenseIds.some((id) => selectedExpenseIds.has(id)) && !invoiceSelected;
                return <Fragment key={row.invoiceNumber}>
                  <tr className="invoice-expense-summary">
                    <td><input className="bulk-row-checkbox" type="checkbox" aria-label={`選取發票 ${row.invoiceNumber}`} checked={invoiceSelected} ref={(input) => { if (input) input.indeterminate = invoicePartiallySelected; }} disabled={busyExpenseId === row.invoiceNumber || busyExpenseId === "bulk-delete"} onChange={(event) => setRowSelected(invoiceExpenseIds, event.target.checked)} /></td>
                    <td>{first?.consumptionDate}</td><td>{first?.budgetMonth}</td>
                    <td><button className="invoice-expand-button" aria-label={expanded ? `收合發票 ${row.invoiceNumber}` : `展開發票 ${row.invoiceNumber}`} onClick={() => toggleInvoice(row.invoiceNumber)} type="button">{expanded ? "▾" : "▸"}</button><strong>{first?.merchantName || "未填"}</strong><small>{row.invoiceNumber}</small></td>
                    <td>{row.itemCount} 項{row.discountTotal < 0 ? ` / 折扣 ${formatCurrency(row.discountTotal)}` : ""}</td>
                    <td><span className="muted">逐項分類</span></td><td><div className="invoice-payment-editor"><select className="expense-budget-select" value={invoicePaymentEdit.paymentToolType} disabled={busyExpenseId === row.invoiceNumber} onChange={(event) => updateInvoicePaymentEdit(row.invoiceNumber, { paymentToolType: event.target.value === "credit_card" ? "credit_card" : "cash" })}><option value="cash">現金</option><option value="credit_card">信用卡</option></select>{invoicePaymentEdit.paymentToolType === "credit_card" ? <><select className="expense-budget-select" value={invoicePaymentEdit.creditCardId} disabled={busyExpenseId === row.invoiceNumber} onChange={(event) => updateInvoicePaymentEdit(row.invoiceNumber, { creditCardId: event.target.value })}><option value="">請選擇</option>{creditCards.map((card) => <option key={card.id} value={card.id}>{card.name}</option>)}</select><select className="expense-budget-select installment-count-select" value={invoicePaymentEdit.installmentCount} disabled={busyExpenseId === row.invoiceNumber} onChange={(event) => updateInvoicePaymentEdit(row.invoiceNumber, { installmentCount: Number(event.target.value) })}>{[1, 3, 6, 12, 18, 24, 30, 36].map((count) => <option key={count} value={count}>{count} 期</option>)}</select></> : null}</div></td>
                    <td className="task-amount">{formatCurrency(row.paidTotal)}</td>
                    <td><div className="row-actions"><button className="secondary-action" disabled={busyExpenseId === row.invoiceNumber || !invoicePaymentChanged} onClick={() => saveInvoicePayment(row.invoiceNumber)} type="button">儲存付款</button><button className="secondary-action danger-action" disabled={busyExpenseId === row.invoiceNumber} onClick={() => deleteInvoiceGroup(row.invoiceNumber, row.expenses)} type="button">刪除整張</button></div></td>
                  </tr>
                  {expanded ? row.expenses.map((expense) => {
                    const isDiscount = expense.lineType === "discount";
                    const itemValue = itemEdits[expense.id] ?? expense.itemDescription;
                    const budgetValue = budgetEdits[expense.id] ?? expense.budgetItemId;
                    const isChanged = itemValue.trim() !== expense.itemDescription || budgetValue !== expense.budgetItemId;
                    const discountApplied = expense.id === discountTarget?.id ? row.discountTotal : 0;
                    return <tr key={expense.id} className={isDiscount ? "invoice-expense-discount" : "invoice-expense-line"}>
                      <td /><td /><td>{expense.consumptionDate}</td><td>{isDiscount ? "折扣" : "品項"}</td>
                      <td>{isDiscount ? expense.itemDescription : <input className="expense-item-input" value={itemValue} onChange={(event) => setItemEdits((current) => ({ ...current, [expense.id]: event.target.value }))} />}</td>
                      <td>{isDiscount ? <span>不另計預算</span> : <select className="expense-budget-select" value={budgetValue} onChange={(event) => setBudgetEdits((current) => ({ ...current, [expense.id]: event.target.value }))}><option value="">請選擇</option><BudgetItemOptionGroups budgetItems={budgetItems} budgetGroups={budgetGroups} /></select>}</td>
                      <td><span className="muted">沿用發票付款</span></td>
                      <td><div className="invoice-line-amount"><span>原始 {formatCurrency(expense.originalAmount ?? expense.amount)}</span>{discountApplied !== 0 ? <span>折扣 {formatCurrency(discountApplied)}</span> : null}{!isDiscount ? <strong>計入 {formatCurrency(expense.amount)}</strong> : null}</div></td>
                      <td>{!isDiscount ? <button className="secondary-action" disabled={!isChanged || busyExpenseId === expense.id} onClick={() => saveExpenseDetails(expense)} type="button">儲存</button> : null}</td>
                    </tr>;
                  }) : null}
                </Fragment>;
              })}
              {state === "ready" && visibleExpenses.length === 0 ? (
                <tr>
                  <td colSpan={9}>目前沒有可顯示的消費明細。</td>
                </tr>
              ) : null}
            </tbody>
          </table>
        </div>
      </section>

      {installmentSchedules.length > 0 ? (
        <section className="surface section-block">
          <div className="section-heading">
            <h2>帳單付款明細（本月應繳）</h2>
            <span>{installmentSchedules.length} 筆・{formatCurrency(paymentScheduleTotal)}</span>
          </div>
          <div className="table-scroll">
            <table className="data-table">
              <thead>
                <tr>
                  <th>商家</th>
                  <th>品項</th>
                  <th>期數</th>
                  <th className="text-right">本期金額</th>
                </tr>
              </thead>
              <tbody>
                {installmentSchedules.map((s) => (
                  <tr key={s.scheduleId}>
                    <td>{s.merchantName || "—"}</td>
                    <td>{s.itemDescription}</td>
                    <td>
                      <span className="installment-toggle-btn">
                        第 {s.paymentSequence} 期 / 共 {s.installmentCount} 期
                      </span>
                    </td>
                    <td className="text-right">{formatCurrency(s.scheduleAmount)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      ) : null}
    </>
  );
}
