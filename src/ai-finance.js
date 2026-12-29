// AI отчет — финансова част за краткия файл, от данните в PayrollReport (не от Microinvest):
// приходи по колоните (направленията) на приложението, разходи по колони и по тип, бюджет (заложени разходи),
// изразходвано, остатък и превишения по колони, оборотни пари; по дни за последните 30 дни, с описанията.
// Всичко е по магазин (store = id на магазина в приложението) и със стабилните id на колоните.
const { fmt, round2 } = require("./util");
const { data, EXPENSE_TYPES } = require("./data");
const { sd, buildReport, planFor } = require("./stores");

const DAILY_DAYS = 30;
const table = (cols, rows) => ({ cols, rows });
const expVal = (v) => (Array.isArray(v) ? v.reduce((a, i) => a + (i.value || 0), 0) : v ?? null);
const typeOf = (c) => (c.type in EXPENSE_TYPES ? c.type : "unclassified");
const lastDay = (month) => fmt(new Date(+month.slice(0, 4), +month.slice(5, 7), 0));

// corrections — неприетите корекции в Microinvest (sales-corrections.js): само се показват по месеци,
// приходите тук остават стойностите в приложението
function buildFinance({ from, to }, redact, now = new Date(), corrections = []) {
  const today = fmt(now);
  const dailyFrom = fmt(new Date(now.getFullYear(), now.getMonth(), now.getDate() - (DAILY_DAYS - 1)));
  const rev = data.revenueColumns, exp = data.expenseColumns;
  const months = [], byColumn = [], daily = [], items = [];
  let manualCells = 0;

  for (const st of data.stores) {
    const days = buildReport(from, to, st), plans = planFor(st, from, to);
    const byMonth = new Map();
    for (const d of days) (byMonth.get(d.date.slice(0, 7)) || byMonth.set(d.date.slice(0, 7), []).get(d.date.slice(0, 7))).push(d);

    for (const [month, ds] of byMonth) {
      const closed = lastDay(month) < today;
      const r = Object.fromEntries(rev.map((c) => [c.id, round2(ds.reduce((s, d) => s + (d.revenue[c.id] || 0), 0))]));
      const plan = plans[month]?.cols || {};
      const t = { resale: 0, operating: 0, other: 0, unclassified: 0 };
      let spentAll = 0, budgetAll = 0, remainingAll = 0, overAll = 0, hasBudget = false;
      for (const c of exp) {
        const spent = round2(ds.reduce((s, d) => s + (expVal(d.expenses[c.id]) || 0), 0));
        const budget = plan[c.id] ?? null;
        t[typeOf(c)] += spent; spentAll += spent;
        if (budget != null) {
          hasBudget = true; budgetAll += budget;
          remainingAll += Math.max(budget - spent, 0); overAll += Math.max(spent - budget, 0);
        }
        if (spent || budget != null) {
          byColumn.push([st.id, month, c.id, spent, budget, budget == null ? null : round2(Math.max(budget - spent, 0)),
            budget == null ? null : round2(Math.max(spent - budget, 0))]);
        }
      }
      const planned = sd(st).float.findLast((f) => f.date.startsWith(month))?.amount ?? null;
      const floatEnd = ds.findLast((d) => d.balance != null && d.date <= today)?.balance ?? null;
      const remaining = hasBudget ? round2(remainingAll) : null;
      const objs = st.objectId == null ? null : Number(st.objectId);
      // ръчно въведените приходи остават — техните корекции не променят приходите в приложението
      const pending = corrections.filter((c) => c.date.startsWith(month) && (objs == null || c.objectId === objs) && !c.manualValueKept && c.kind !== "reclassification");
      months.push([st.id, month, closed ? "closed" : "open", ds.filter((d) => d.date <= today).length, ds.filter((d) => !d.loaded && d.date <= today).length,
        round2(Object.values(r).reduce((a, b) => a + b, 0)), ...rev.map((c) => r[c.id]),
        round2(spentAll), round2(t.resale), round2(t.operating), round2(t.other), round2(t.unclassified),
        hasBudget ? round2(budgetAll) : null, remaining, hasBudget ? round2(overAll) : null,
        planned, floatEnd == null ? null : round2(floatEnd),
        // недостиг, ако оставащият бюджет се изразходва от оборотните пари — само за текущия месец
        !closed && remaining != null && floatEnd != null ? round2(Math.max(remaining - floatEnd, 0)) : null,
        pending.length ? round2(pending.reduce((a, c) => a + c.diff, 0)) : null]);
    }

    for (const d of days) {
      if (d.date < dailyFrom || d.date > today) continue;
      manualCells += d.edited.length;
      daily.push([st.id, d.date, ...rev.map((c) => round2(d.revenue[c.id] || 0)),
        ...exp.map((c) => { const v = expVal(d.expenses[c.id]); return v == null ? null : round2(v); }),
        d.balance == null ? null : round2(d.balance), d.edited.length ? d.edited.join(",") : null, d.loaded ? 1 : 0]);
      for (const c of exp) {
        const v = d.expenses[c.id];
        if (Array.isArray(v)) for (const i of v) items.push([st.id, d.date, c.id, redact(i.name).text, round2(i.value || 0)]);
      }
    }
  }

  const monthCols = ["store", "month", "status", "days", "daysWithoutMicroinvestData", "revenue", ...rev.map((c) => `revenue.${c.id}`),
    "expenses", "resalePurchases", "operatingExpenses", "otherExpenses", "unclassifiedExpenses",
    "budget", "budgetRemaining", "overBudget", "cashFloatPlanned", "cashFloatRemaining", "potentialShortfall", "pendingSalesCorrections"];
  return {
    stores: table(["id", "name", "microinvestObjectId"], data.stores.map((s) => [s.id, s.name, s.objectId ?? null])),
    revenueColumns: table(["id", "name"], rev.map((c) => [c.id, c.name])),
    expenseColumns: table(["id", "name", "type", "hidden"], exp.map((c) => [c.id, c.name, typeOf(c), !!c.hidden])),
    months: table(monthCols, months),
    expensesByColumn: table(["store", "month", "column", "spent", "budget", "remaining", "overBudget"], byColumn),
    daily: table(["store", "date", ...rev.map((c) => `revenue.${c.id}`), ...exp.map((c) => `expenses.${c.id}`), "cashFloat", "manualRevenue", "fromMicroinvest"], daily),
    expenseItems: table(["store", "date", "column", "description", "amount"], items),
    manualRevenueCells30d: manualCells,
  };
}

const FINANCE_MEANING = {
  source: "Финансовата част е от PayrollReport: приходите са по колоните (направленията) на приложението — от Microinvest по групи и ръчно въведени, "
    + "разходите, бюджетът и оборотните пари са въведени ръчно. Направленията НЕ съвпадат с делението goods/service от Microinvest (products.kind).",
  status: "closed — месецът е приключил; open — текущият месец (до днес).",
  revenue: "Оборот по продажни цени (с ДДС). НЕ е печалба.",
  resalePurchases: "Покупки на стока за препродажба (колоните с тип resale, напр. „Оборотна Стока“, „Стратегическа Стока“) — наличност, не разход за периода. "
    + "Не се изравняват с доставките в Microinvest (finance.deliveriesVsResalePurchases) — обхватът е различен.",
  budget: "Заложени разходи (лимит) за месеца; null = няма заложени. budgetRemaining — сборът на неизразходваните остатъци по колони; overBudget — сборът на превишенията.",
  cashFloat: "Оборотни пари: cashFloatPlanned — началната сума за месеца; cashFloatRemaining — остатъкът към края на месеца (или днес). "
    + "Остатъкът и бюджетният остатък НЕ са касова или банкова наличност, печалба или свободен капитал.",
  pendingSalesCorrections: "Неприети финансови корекции в Microinvest за месеца (сборът на разликите; null = няма; прекласифицирането между групи не се брои). revenue е стойността в приложението БЕЗ тях — "
    + "корекциите НЕ са приложени. Ако бъдат приети: revenue + pendingSalesCorrections (корекциите в колони с ръчно въведен приход не се броят — ръчната стойност остава).",
  potentialShortfall: "Само за текущия месец: с колко оставащият бюджет надхвърля остатъка от оборотните пари, ако бъде изразходван (0 = стига). Оценка, не факт.",
  daily: "Последните 30 дни по дни: приходи и разходи по колони (null = нищо не е въведено), остатък от оборотните пари; manualRevenue — колони с ръчно въведени приходи; "
    + "fromMicroinvest 0 = продажбите за деня не са изтеглени. expenseItems — описанията от колоните-списъци (напр. „Разни“), със скрити лични данни.",
};

module.exports = { buildFinance, FINANCE_MEANING };
