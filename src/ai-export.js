// AI отчет: един JSON файл с разходите, приходите и най-продаваните артикули за последните месеци,
// за анализ от други програми (напр. LLM). Пише се в AI_EXPORT_DIR\crazyphone_latest.json всеки ден в
// AI_EXPORT_TIME и с бутона „Обнови AI отчет“ в Настройки. Файлът се заменя целият (през временен файл).
// Записът е асинхронен: ако папката е мрежова и не отговаря, сървърът продължава да работи.
//
// Преди запис:
// - продажбите се обновяват от Microinvest; във файла е кога, и дали е успяло (общо и за всеки магазин);
// - сборът на магазините се сравнява с общия отчет, проверяват се обектите и видовете операции
//   (само продажби — вътрешните трансфери между обекти не са приходи);
// - сумите са с обяснение какво НЕ са (оборот, а не печалба; остатъкът не е свободни пари);
// - в текстовете се скриват телефони, имейли, ЕГН, IBAN и номера на карти, а целият файл се
//   проверява за пароли, сесии и ключове. Ако такива има, файлът не се записва.
// Заедно с него се записват crazyphone_finance.json и crazyphone_products.json (ai-tiers.js) и временно
// кратката версия crazyphone_summary.json (ai-summary.js, с финансите от ai-finance.js) — всички от една и съща
// снимка на данните (snapshotId).
// Версия 2.0 добавя данни по артикули (ai-products.js): справочници, наличности, продажби и доставки
// по артикул, трансфери. Версия 2.1: продажбите за целия период се изтеглят наново и разликите със
// запазените се показват (sales-corrections.js), без да се записват.
// Ако нещо от Microinvest не се прочете, файловете НЕ се заменят (остават последните валидни), а
// crazyphone_status.json казва кога е последният опит, дали е успял и кога е последното успешно обновяване.
const fsp = require("fs/promises");
const path = require("path");
const { AI_EXPORT_DIR, AI_EXPORT_TIME, AI_EXPORT_MONTHS } = require("./config");
const { fmt, parse, round2, daysBetween } = require("./util");
const { data, EXPENSE_TYPES } = require("./data");
const { logHistory } = require("./history");
const { source, fromDb, catalog, loadCatalog, columnForGroup, syncRange, dbStatus } = require("./microinvest");
const { sd, storeParam, objectIdsOf, refreshFloat, buildReport, planFor } = require("./stores");
const { productSections, PRODUCT_FIELDS } = require("./ai-products");
const { buildSummary } = require("./ai-summary");
const { buildFinance } = require("./ai-finance");
const { buildFinanceFile, buildProductsFile, reportState, REPORT_STATE, FILES } = require("./ai-tiers");
const { detectCorrections, correctionsStatus } = require("./sales-corrections");
const crypto = require("crypto");

const FILE = FILES.latest;
const SUMMARY_FILE = FILES.summary; // кратката версия (ai-summary.js) — временно, за обратна съвместимост
const SCHEMA_VERSION = "2.1";
const STATUS_FILE = FILES.status; // малък файл: последен опит, последно успешно, грешка, snapshotId
const TOP_PERIOD = 30;   // най-продавани за целия период
const TOP_MONTH = 10;    // най-продавани за всеки месец
const RETRY = 30 * 60000; // след грешка при автоматичното обновяване
const STALE_HOURS = 26;  // продажбите са „стари“, ако последното изтегляне е по-отдавна
const SALE = 2;          // OperType 2 = продажба в Microinvest
const WD = ["неделя", "понеделник", "вторник", "сряда", "четвъртък", "петък", "събота"];

let state = { at: null, error: null, running: null, lastTry: 0, checked: false };

const expVal = (v) => (Array.isArray(v) ? v.reduce((a, i) => a + (i.value || 0), 0) : v || 0);
const colName = (cols, id) => cols.find((c) => c.id === id)?.name ?? id;
const total = (obj) => round2(Object.values(obj).reduce((a, b) => a + b, 0));

// ---------------------------------------------------------------- Време
// Местно време с отместването, напр. 2026-12-26T20:00:31+02:00
function localIso(d) {
  const off = -d.getTimezoneOffset(), sign = off >= 0 ? "+" : "-", a = Math.abs(off);
  const p = (n) => String(n).padStart(2, "0");
  return `${fmt(d)}T${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}${sign}${p(Math.floor(a / 60))}:${p(a % 60)}`;
}
const tsLocal = (ms) => (ms ? localIso(new Date(ms)) : null);

// Периодът: от 1-во число AI_EXPORT_MONTHS − 1 месеца назад до днес
function exportPeriod(now = new Date()) {
  const start = new Date(now.getFullYear(), now.getMonth() - (AI_EXPORT_MONTHS - 1), 1);
  return { from: fmt(start), to: fmt(now) };
}

// ---------------------------------------------------------------- Лични данни
// Телефони, имейли, ЕГН, IBAN и номера на карти в свободен текст (описанията на разходите)
const PATTERNS = [
  [/[\w.+-]+@[\w-]+(\.[\w-]+)+/g, "[имейл]"],
  [/\bBG\d{2}[A-Z]{4}\d{4}\d{2}[A-Z0-9]{8}\b/gi, "[IBAN]"],
  [/\b(?:\d[ -]?){13,19}\b/g, "[номер]"],
  [/(?:\+|00)359[\s/-]?\d(?:[\s/-]?\d){7,8}/g, "[телефон]"],
  [/\b0\d(?:[\s/-]?\d){7,8}\b/g, "[телефон]"],
  [/\b\d{10}\b/g, "[ЕГН/номер]"],
];
function redact(text) {
  let out = String(text || ""), n = 0;
  for (const [re, rep] of PATTERNS) out = out.replace(re, () => { n++; return rep; });
  return { text: out, hidden: n };
}

// Нищо от това не трябва да е във файла: пароли от .env, данни за вход, сесии
function secretsList() {
  const env = ["MI_SQL_PASSWORD", "BACKUP_COPY_PASSWORD"].map((k) => process.env[k]).filter((v) => v && v.length >= 8); // кратки стойности биха съвпаднали с числа
  const users = (data.users || []).flatMap((u) => [u.hash, u.salt]).filter(Boolean);
  return [...env, ...users, ...Object.keys(data.sessions || {})];
}
const FORBIDDEN_KEYS = /^(password|passwd|pass|pwd|token|session|sessions|secret|apikey|api_key|hash|salt|users|cookie)$/i;

// Проверка на готовия файл; хвърля грешка, ако има нещо за скриване
function securityCheck(report, json) {
  const keys = [];
  (function walk(v) {
    if (Array.isArray(v)) return v.forEach(walk);
    if (v && typeof v === "object") for (const [k, x] of Object.entries(v)) { if (FORBIDDEN_KEYS.test(k)) keys.push(k); walk(x); }
  })(report);
  if (keys.length) throw new Error(`проверката за сигурност спря записа: забранени полета (${[...new Set(keys)].join(", ")})`);
  if (secretsList().some((s) => json.includes(s))) throw new Error("проверката за сигурност спря записа: във файла има парола или данни за вход");
}

// ---------------------------------------------------------------- Финансова логика
// Тип на колоната с разходи — зададен в Настройки → Колони и пазен в колоната (към id-то ѝ):
// resale (покупка за препродажба), operating (оперативен), other (друг). Без тип = unclassified.
const expenseType = (col) => (col.type in EXPENSE_TYPES ? col.type : "unclassified");
const BY_TYPE = { resale: "resalePurchases", operating: "operatingExpenses", other: "otherExpenses", unclassified: "unclassified" };

const MEANING = {
  revenue: "Оборот от продажби по продажни цени (без отстъпка за себестойността на продадената стока). НЕ е печалба.",
  salesMinusRecordedExpenses: "Оборот минус въведените разходи за месеца. НЕ е печалба: не е извадена себестойността на продадената стока, "
    + "а покупките за препродажба (resale) са разход за наличност, която може още да не е продадена. Може да липсват разходи, платени извън програмата.",
  budget: "Заложени (планирани) разходи за месеца — лимит, а не реално платени суми.",
  cashFloat: "Оборотни пари в касата на магазина: началната сума за месеца минус платените от касата разходи. "
    + "Това НЕ са свободни пари и НЕ е печалба — сумата е предназначена за разходите на магазина и се нулира в началото на месеца.",
  resalePurchases: "Покупки на стока за препродажба — инвестиция в наличност, не разход за периода.",
  unclassified: "Разходи в колони, на които още не е зададен тип — не може да се каже дали са покупка на стока или разход.",
};

function dayRow(d, stats) {
  const revenue = Object.fromEntries(data.revenueColumns.map((c) => [c.name, round2(d.revenue[c.id] || 0)]));
  const expenses = {};
  const items = [];
  for (const c of data.expenseColumns) {
    const v = d.expenses[c.id];
    if (v == null || (Array.isArray(v) && !v.length)) continue;
    expenses[c.name] = round2(expVal(v));
    if (Array.isArray(v)) {
      for (const i of v) {
        const r = redact(i.name);
        stats.hidden += r.hidden;
        const transfer = /трансфер|прехвърл|към магазин|от магазин|между магазин/i.test(r.text);
        if (transfer) stats.transfers.push({ date: d.date, column: c.name, description: r.text, amount: round2(i.value || 0) });
        items.push({ column: c.name, description: r.text, amount: round2(i.value || 0), ...(transfer ? { possibleInternalTransfer: true } : {}) });
      }
    }
  }
  return {
    date: d.date, weekday: WD[parse(d.date).getDay()],
    revenue: { total: total(revenue), byColumn: revenue, ...(d.loaded ? {} : { fromMicroinvest: false }),
      ...(d.edited?.length ? { manuallyEdited: d.edited.map((id) => colName(data.revenueColumns, id)) } : {}) },
    expenses: { total: total(expenses), ...(Object.keys(expenses).length ? { byColumn: expenses } : {}), ...(items.length ? { items } : {}) },
    ...(d.balance != null ? { cashFloatRemaining: round2(d.balance) } : {}),
  };
}

function monthRows(days, sel, from, to) {
  const plans = planFor(sel, from, to);
  const byMonth = new Map();
  for (const d of days) {
    const m = d.date.slice(0, 7);
    if (!byMonth.has(m)) byMonth.set(m, []);
    byMonth.get(m).push(d);
  }
  return [...byMonth].map(([month, ds]) => {
    const revenue = {}, expenses = {};
    for (const c of data.revenueColumns) revenue[c.name] = round2(ds.reduce((s, d) => s + (d.revenue[c.id] || 0), 0));
    for (const c of data.expenseColumns) expenses[c.name] = round2(ds.reduce((s, d) => s + expVal(d.expenses[c.id]), 0));
    const byType = Object.fromEntries(Object.values(BY_TYPE).map((k) => [k, 0]));
    for (const c of data.expenseColumns) byType[BY_TYPE[expenseType(c)]] += expenses[c.name];
    for (const k in byType) byType[k] = round2(byType[k]);
    // само за съществуващите колони (и скритите); стойностите на изтрити колони — в предупреждение
    const plan = Object.fromEntries(Object.entries(plans[month]?.cols || {})
      .filter(([id]) => data.expenseColumns.some((c) => c.id === id)).map(([id, v]) => [colName(data.expenseColumns, id), v]));
    const last = ds.findLast((d) => d.balance != null);
    return {
      month, days: ds.length, complete: ds.length === new Date(+month.slice(0, 4), +month.slice(5, 7), 0).getDate(),
      daysWithoutMicroinvestData: ds.filter((d) => !d.loaded).length,
      revenue: { total: total(revenue), byColumn: revenue },
      expenses: { total: total(expenses), byColumn: expenses,
        byType },
      salesMinusRecordedExpenses: round2(total(revenue) - total(expenses)),
      ...(Object.keys(plan).length ? { budget: { total: total(plan), byColumn: plan } } : {}),
      ...(last ? { cashFloatRemainingAtEnd: round2(last.balance) } : {}),
    };
  });
}

async function topItems(sel, from, to, limit, user, warnings) {
  try {
    const rows = await fromDb("top", user, { trigger: user ? "manual" : "auto", from, to }, async () => {
      const r = await source.topItems(from, to, objectIdsOf(sel), limit);
      return [r, { rows: r.length }];
    });
    return rows.map((r) => ({ name: r.name ?? `Артикул ${r.goodId}`, code: r.code ?? "", quantity: round2(Number(r.qtty || 0)),
      amount: round2(Number(r.amount || 0)), column: colName(data.revenueColumns, columnForGroup(String(r.groupId ?? "none"))) }));
  } catch (e) {
    const text = `Най-продавани артикули: ${e.message}`;
    if (!warnings.includes(text)) warnings.push(text);
    return [];
  }
}

// ---------------------------------------------------------------- Актуалност
// Кога са изтеглени продажбите за дните от периода (за обекта на магазина, или за всички)
function freshnessFor(st, from, to, now) {
  const dates = [];
  for (let d = parse(from); fmt(d) <= to; d.setDate(d.getDate() + 1)) dates.push(fmt(d));
  const obj = st.objectId == null ? null : String(st.objectId);
  let lastFetch = 0, lastSale = null;
  const missing = [];
  for (const date of dates) {
    const c = data.cache[date];
    if (!c) { missing.push(date); continue; }
    lastFetch = Math.max(lastFetch, c.fetchedAt || 0);
    const objs = obj ? [c.byObject?.[obj]] : Object.values(c.byObject || {});
    if (objs.some((g) => g && Object.values(g).some((v) => v))) lastSale = date;
  }
  return {
    lastSuccessfulMicroinvestFetch: tsLocal(lastFetch),
    hoursSinceFetch: lastFetch ? round2((now - lastFetch) / 36e5) : null,
    stale: !lastFetch || now - lastFetch > STALE_HOURS * 36e5,
    lastDateWithSales: lastSale,
    daysWithoutMicroinvestData: missing.length,
    ...(missing.length ? { missingDates: missing.slice(-31) } : {}),
  };
}

// ---------------------------------------------------------------- Магазини
// Сборът на магазините = общият отчет; всеки магазин с отделен обект; продажби от обекти без магазин
// Разликата между приходите в приложението и продажбите в Microinvest (salesByProduct), по месеци и по източници.
// НЕ се изравнява: всяка съставка се смята отделно от данните, а каквото остане, е unexplained.
//   microinvestSales − appRevenue = otherObjects + unmappedGroups + pendingSalesChanges + roundingStoredSales + roundingDailyColumns
//                                   + roundingProductRows − manualRevenue + unexplained
const q3 = (n) => Math.round(n * 1000) / 1000;
function revenueReconciliation(from, to, freshRows, sections) {
  const allObjs = data.stores.some((st) => st.objectId == null);
  const storeObj = new Set(data.stores.filter((st) => st.objectId != null).map((st) => String(st.objectId)));
  const isStore = (o) => allObjs || storeObj.has(String(o));
  const cols = new Set(data.revenueColumns.map((c) => c.id));
  const m = new Map();
  const get = (k) => m.get(k) || m.set(k, { sales: 0, app: 0, api: 0, other: 0, freshExact: 0, freshRounded: 0, cacheMapped: 0, unmapped: 0 }).get(k);
  // Microinvest по артикули (както в crossFileCheck)
  const tbl = sections.salesByProduct, ix = (t, c) => t.cols.indexOf(c);
  for (const x of tbl.monthly.rows) get(x[ix(tbl.monthly, "month")]).sales += x[ix(tbl.monthly, "revenue")];
  for (const x of tbl.services.rows) if (x[ix(tbl.services, "month")] >= from.slice(0, 7)) get(x[ix(tbl.services, "month")]).sales += x[ix(tbl.services, "revenue")];
  // приложението: с ръчно въведените приходи (revenue) и само от Microinvest (revenueApi)
  for (const st of data.stores) {
    for (const d of buildReport(from, to, st)) {
      const a = get(d.date.slice(0, 7));
      for (const c of data.revenueColumns) { a.app += d.revenue[c.id] || 0; a.api += d.revenueApi[c.id] || 0; }
    }
  }
  // запазените продажби (кеш) на обектите-магазини: в колона и без колона
  for (const date of daysBetween(from, to)) {
    for (const [o, groups] of Object.entries(data.cache[date]?.byObject || {})) {
      if (!isStore(o)) continue;
      const a = get(date.slice(0, 7));
      for (const [g, v] of Object.entries(groups)) { if (cols.has(columnForGroup(g))) a.cacheMapped += v; else a.unmapped += v; }
    }
  }
  // Microinvest сега (същото изтегляне): точните суми и закръглени по ден, обект и група (както се пазят)
  const day = new Map();
  for (const r of freshRows) {
    const k = `${r.day}|${r.objectId ?? "none"}|${r.groupId ?? "none"}`;
    day.set(k, (day.get(k) || 0) + Number(r.amount || 0));
  }
  for (const [k, v] of day) {
    const [date, o] = k.split("|"), a = get(date.slice(0, 7));
    if (isStore(o)) { a.freshExact += v; a.freshRounded += round2(v); } else a.other += v;
  }
  const rows = [...m].filter(([month]) => month >= from.slice(0, 7)).sort(([a], [b]) => (a < b ? -1 : 1)).map(([month, a]) => {
    const pending = a.freshRounded - (a.cacheMapped + a.unmapped);
    const rStored = a.freshExact - a.freshRounded, rCols = a.cacheMapped - a.api, rProducts = a.sales - (a.other + a.freshExact);
    const manual = a.app - a.api, diff = a.sales - a.app;
    return [month, q3(a.sales), q3(a.app), q3(diff), q3(a.other), q3(a.unmapped), q3(pending), q3(rStored), q3(rCols), q3(rProducts), q3(manual),
      q3(diff - (a.other + a.unmapped + pending + rStored + rCols + rProducts - manual))];
  });
  const totalRow = ["total", ...rows[0]?.slice(1).map((_, i) => q3(rows.reduce((s, x) => s + x[i + 1], 0))) || []];
  return {
    note: "Разликата между продажбите в Microinvest (microinvestSales = salesByProduct, всички обекти) и приходите в приложението (appRevenue), "
      + "разбита по източници; НЕ е изравнена. difference = otherObjects + unmappedGroups + pendingSalesChanges + roundingStoredSales + roundingDailyColumns "
      + "+ roundingProductRows − manualRevenue + unexplained. "
      + "otherObjects — продажби в обекти, които не са магазин; unmappedGroups — групи без колона в приложението; pendingSalesChanges — неприети промени "
      + "в Microinvest (корекции и прекласифициране); roundingStoredSales — закръгляне при запазването в приложението (по ден, обект и група с 2 знака); "
      + "roundingDailyColumns — закръгляне на дневните суми по колона; roundingProductRows — закръгляне на редовете по артикул, месец и обект в salesByProduct; "
      + "manualRevenue — ръчно въведени приходи вместо тези от Microinvest; unexplained — остатък без обяснение. Сумите са с 3 знака.",
    cols: ["month", "microinvestSales", "appRevenue", "difference", "otherObjects", "unmappedGroups", "pendingSalesChanges",
      "roundingStoredSales", "roundingDailyColumns", "roundingProductRows", "manualRevenue", "unexplained"],
    rows: rows.length ? [...rows, totalRow] : [],
  };
}

// Ролята на обект от Microinvest за наличността: store — свързан с магазин; notStore — не е свързан, а всички магазини
// са свързани (склад или друг обект); unassigned — има магазин без обект, свързването не е потвърдено
function storeLinking() {
  const missing = data.stores.filter((s) => s.objectId == null).map((s) => `„${s.name}“`);
  return { complete: !missing.length, missing };
}
function objectRole(id) {
  if (data.stores.some((s) => s.objectId != null && Number(s.objectId) === Number(id))) return "store";
  return storeLinking().complete ? "notStore" : "unassigned";
}

function reconcile(stores, allMonths, from, to, warnings) {
  const checks = [];
  const multi = data.stores.length > 1;
  const objs = data.stores.map((s) => s.objectId);
  const noObject = data.stores.filter((s) => s.objectId == null).map((s) => s.name);
  const dup = objs.filter((o, i) => o != null && objs.indexOf(o) !== i);
  if (multi && noObject.length) {
    checks.push({ check: "objects", ok: false, detail: `Без избран обект в Microinvest: ${noObject.join(", ")} — продажбите на всички обекти се броят към тях, сборът може да е двоен.` });
  } else if (dup.length) {
    checks.push({ check: "objects", ok: false, detail: `Един и същ обект (${[...new Set(dup)].join(", ")}) е на няколко магазина — продажбите му се броят двойно.` });
  } else checks.push({ check: "objects", ok: true, detail: multi ? "Всеки магазин е с отделен обект в Microinvest." : "Един магазин." });

  const types = data.settings.operationTypes || [];
  const onlySales = types.length === 1 && types[0] === SALE;
  checks.push({ check: "operationTypes", ok: onlySales, detail: onlySales
    ? "Приходите са само от продажби (вид операция 2). Вътрешните трансфери между обекти/магазини не са приходи и не се броят."
    : `Приходите включват видове операции ${types.join(", ")}, не само продажби (2) — възможни са трансфери или двойно отчитане.` });

  // Продажби от обекти, които не са на никой магазин (не влизат в нито един магазин)
  if (!noObject.length) {
    const mapped = new Set(objs.map(String));
    let other = 0; const otherObjs = new Set();
    for (let d = parse(from); fmt(d) <= to; d.setDate(d.getDate() + 1)) {
      for (const [o, g] of Object.entries(data.cache[fmt(d)]?.byObject || {})) {
        if (mapped.has(o)) continue;
        const s = Object.values(g).reduce((a, b) => a + (b || 0), 0);
        if (s) { other += s; otherObjs.add(o); }
      }
    }
    checks.push({ check: "unmappedObjects", ok: other === 0, detail: other
      ? `Продажби от обекти без магазин (${[...otherObjs].join(", ")}): ${round2(other)} — не са в нито един магазин.`
      : "Няма продажби от обекти без магазин." });
  }

  if (allMonths) {
    const diffs = [];
    for (const m of allMonths) {
      const s = (f) => round2(stores.reduce((a, st) => a + (f(st.months.find((x) => x.month === m.month)) || 0), 0));
      const dr = round2(s((x) => x?.revenue.total) - m.revenue.total), de = round2(s((x) => x?.expenses.total) - m.expenses.total);
      if (Math.abs(dr) > 0.01 || Math.abs(de) > 0.01) diffs.push({ month: m.month, revenueDiff: dr, expensesDiff: de });
    }
    checks.push({ check: "storesSumEqualsTotal", ok: !diffs.length, detail: diffs.length
      ? "Сборът на магазините не съвпада с общия отчет." : "Сборът на магазините съвпада с общия отчет за всеки месец.", ...(diffs.length ? { diffs } : {}) });
  }
  for (const c of checks) if (!c.ok) warnings.push(`Проверка ${c.check}: ${c.detail}`);
  return { ok: checks.every((c) => c.ok), checks };
}

// Заложени разходи за изтрити колони (останали отпреди забраната за изтриване на колони с данни)
function orphanPlans(from, to) {
  const ids = new Set(data.expenseColumns.map((c) => c.id)), out = [];
  for (const st of data.stores) {
    for (const [month, cols] of Object.entries(sd(st).plan || {})) {
      if (month < from.slice(0, 7) || month > to.slice(0, 7)) continue;
      const amount = round2(Object.entries(cols).filter(([id]) => !ids.has(id)).reduce((a, [, v]) => a + (v || 0), 0));
      if (amount) out.push({ month, store: st.name, amount });
    }
  }
  return out;
}

// ---------------------------------------------------------------- Отчетът
async function buildAiReport(user = null, now = new Date()) {
  const { from, to } = exportPeriod(now);
  const warnings = [];
  // Обновяване от Microinvest: липсващите дни и последните дни наново. Ако не успее — отчетът не се прави
  // (остават последните валидни файлове, а грешката е в crazyphone_status.json).
  const syncStarted = Date.now();
  await syncRange(from, to, false, user);
  await loadCatalog(false, user);
  // Целият период наново (само четене): корекциите в Microinvest на вече изтеглени дни — не се записват
  const { rows: freshRows } = await detectCorrections(from, to, user);
  refreshFloat();
  const at = new Date();

  const stats = { hidden: 0, transfers: [] };
  const stores = [];
  for (const st of data.stores) {
    const days = buildReport(from, to, st);
    const months = monthRows(days, st, from, to);
    const top = { period: await topItems(st, from, to, TOP_PERIOD, user, warnings), byMonth: {} };
    for (const m of months) {
      const end = fmt(new Date(+m.month.slice(0, 4), +m.month.slice(5, 7), 0));
      top.byMonth[m.month] = await topItems(st, `${m.month}-01`, end < to ? end : to, TOP_MONTH, user, warnings);
    }
    const freshness = freshnessFor(st, from, to, at.getTime());
    if (freshness.stale) warnings.push(`${st.name}: продажбите от Microinvest не са обновявани от ${freshness.lastSuccessfulMicroinvestFetch || "никога"}.`);
    stores.push({ id: st.id, name: st.name, microinvestObjectId: st.objectId ?? null, freshness, months, topItems: top,
      days: days.map((d) => dayRow(d, stats)) });
  }
  let allStores = null;
  if (data.stores.length > 1) {
    const sel = storeParam("all", true), days = buildReport(from, to, sel);
    allStores = { months: monthRows(days, sel, from, to), topItems: { period: await topItems(sel, from, to, TOP_PERIOD, user, warnings) } };
  }
  const reconciliation = reconcile(stores, allStores?.months, from, to, warnings);
  const orphanPlan = orphanPlans(from, to);
  if (orphanPlan.length) {
    warnings.push(`Заложени разходи за колони, които вече ги няма (не са включени в budget): `
      + orphanPlan.map((x) => `${x.month} ${x.store}: ${x.amount}`).join("; ") + ".");
  }
  const unclassified = data.expenseColumns.filter((c) => expenseType(c) === "unclassified").map((c) => c.name);
  if (unclassified.length) warnings.push(`Колони с разходи без тип (некласифицирани): ${unclassified.join(", ")} — задайте тип в Настройки → Колони.`);
  if (stats.transfers.length) {
    warnings.push(`${stats.transfers.length} разхода приличат на трансфер между магазини (possibleInternalTransfer) — проверете ги, за да не се броят двойно.`);
  }
  // v2: артикули, наличности, доставки. Ако не се прочетат — отчетът не се прави (остават последните валидни файлове).
  const v2 = await productSections(user, { from, to }, { redact, freshRows });
  for (const c of v2.checks) if (!c.ok) warnings.push(`Проверка ${c.check}: ${c.detail}`);
  // Корекции в Microinvest на вече изтеглени продажби (чакат потвърждение в Настройки)
  const corr = correctionsStatus(100000);
  const rc = corr.reclassifications;
  const reclassText = rc.count ? ` Отделно: ${rc.count} реда в ${rc.days} дни са прекласифициране между групи (без промяна на приходите по ден и колона) — reclassifications.` : "";
  const corrCheck = { check: "salesCorrections", ok: !corr.count, detail: (corr.count
    ? `Microinvest е променил вече изтеглени продажби: ${corr.count} реда в ${corr.days} дни, общо ${corr.total.toFixed(2)}. Приходите в приложението са още старите — `
      + "корекциите се прилагат след потвърждение в Настройки. Списъкът: salesCorrections."
    : "Няма финансови корекции: приходите, запазени в приложението, съвпадат с Microinvest за целия период.") + reclassText };
  if (corrCheck.ok && rc.count) warnings.push(`Прекласифициране в Microinvest: ${rc.count} реда в ${rc.days} дни — продажби, преместени между групи артикули; `
    + "приходите по ден и колона не се променят (salesCorrections, kind reclassification).");
  // Разлика между приложението и Microinvest — видима, по източници, без изравняване
  const revRec = revenueReconciliation(from, to, freshRows, v2.sections);
  const RT = revRec.rows.at(-1), RC = (c) => revRec.cols.indexOf(c);
  const revDiff = RT ? RT[RC("difference")] : 0;
  const parts = RT ? ["otherObjects", "unmappedGroups", "pendingSalesChanges", "roundingStoredSales", "roundingDailyColumns", "roundingProductRows", "manualRevenue", "unexplained"]
    .filter((c) => Math.abs(RT[RC(c)]) >= 0.001).map((c) => `${c} ${RT[RC(c)]}`) : [];
  const revCheck = { check: "revenueAppVsMicroinvest", ok: Math.abs(revDiff) < 0.005, informational: true, detail: Math.abs(revDiff) < 0.005
    ? "Приходите в приложението са равни на продажбите в Microinvest за периода."
    : `Приходите в приложението се различават от продажбите в Microinvest с ${q3(-revDiff)} (НЕ е изравнено). По източници: ${parts.join(", ") || "—"} (revenueReconciliation).` };
  if (!revCheck.ok) warnings.push(`Проверка ${revCheck.check}: ${revCheck.detail}`);
  // Наличност на артикули-услуги (вид 3) — видима, без корекция в Microinvest
  const INV = v2.sections.inventory.totals, ivx = (c) => INV.cols.indexOf(c);
  const svc = INV.rows.filter((x) => x[ivx("kind")] === "service" && (x[ivx("qty")] || x[ivx("costValue")]));
  if (svc.length) {
    const sv = { products: svc.reduce((a, x) => a + x[ivx("products")], 0), qty: q3(svc.reduce((a, x) => a + x[ivx("qty")], 0)),
      costValue: round2(svc.reduce((a, x) => a + x[ivx("costValue")], 0)) };
    v2.sections.dataQuality.serviceStock = { ...sv, note: "Артикули-услуги (вид 3) с наличност в Microinvest — услугите не би трябвало да имат наличност. "
      + "Стойността е отделно от физическата стока (не е коригирана)." };
    warnings.push(`Наличност на услуги в Microinvest: ${sv.products} артикула, ${sv.qty} бр., ${sv.costValue.toFixed(2)} € по доставна цена — отделно от физическата стока (dataQuality.serviceStock).`);
  }
  if (!corrCheck.ok) warnings.push(`Проверка ${corrCheck.check}: ${corrCheck.detail}`);
  // Непълни дни: без изтеглени продажби от Microinvest
  const missingDays = stores.reduce((a, st) => a + st.freshness.daysWithoutMicroinvestData, 0);
  const completeCheck = { check: "completePeriod", ok: !missingDays, detail: missingDays
    ? `${missingDays} дни в периода са без изтеглени продажби от Microinvest (stores[].freshness.missingDates).` : "Продажбите са изтеглени за всички дни от периода." };
  // Разходите по колони дават общата сума за всеки месец и магазин
  const expDiffs = stores.flatMap((st) => st.months.filter((m) => Math.abs(total(m.expenses.byColumn) - m.expenses.total) > 0.005
    || Math.abs(total(m.expenses.byType) - m.expenses.total) > 0.011).map((m) => `${st.name} ${m.month}`));
  const expCheck = { check: "expensesByColumnEqualTotal", ok: !expDiffs.length, detail: expDiffs.length
    ? `Сборът на разходите по колони или по тип не съвпада с общия: ${expDiffs.join(", ")}.` : "Разходите по колони и по тип дават общата сума за всеки месец." };
  // Свързване магазин — обект в Microinvest: без него наличността не може да се раздели на магазин и склад
  const linking = storeLinking();
  const linkCheck = { check: "storeObjectsLinked", ok: linking.complete, detail: linking.complete
    ? "Всеки магазин е свързан с обект в Microinvest — наличността е разделена на магазин (stockStore) и склад (stockWarehouse)."
    : `Магазин без обект в Microinvest: ${linking.missing.join(", ")}. Наличността НЕ е разделена на магазин и склад (stockStore и stockWarehouse `
      + "са null, общото количество е в stockQty, по обекти — в inventory.totals). Настройва се в приложението: Настройки → Магазини → обект." };
  if (!linkCheck.ok) warnings.push(`Проверка ${linkCheck.check}: ${linkCheck.detail}`);
  const checks = [...reconciliation.checks, ...v2.checks, corrCheck, revCheck, linkCheck, completeCheck, expCheck];
  const failed = checks.filter((c) => !c.ok && !c.informational).map((c) => c.check);
  const db = dbStatus();
  const lastFetch = Math.max(0, ...stores.map((s) => Date.parse(s.freshness.lastSuccessfulMicroinvestFetch || 0) || 0));

  return {
    schemaVersion: SCHEMA_VERSION,
    snapshotId: `${at.toISOString().replace(/[-:]/g, "").slice(0, 15)}Z-${crypto.randomBytes(3).toString("hex")}`,
    about: "Отчет за приходите и разходите на магазин(и) от програмата PayrollReport, за анализ. "
      + "Приходите са продажбите от Microinvest Склад Про по колони (групи артикули), разходите са въведени ръчно в програмата.",
    reportState: reportState({ failedChecks: failed }),
    generatedAt: localIso(at),
    generatedAtUtc: at.toISOString(),
    timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    period: { from, to, months: AI_EXPORT_MONTHS, note: "Текущият месец е до днес (непълен)." },
    currency: "EUR",
    vatIncluded: !!data.settings.withVat,
    freshness: {
      microinvestRefreshAttemptedAt: tsLocal(syncStarted),
      microinvestRefreshOk: true,
      lastSuccessfulMicroinvestFetch: tsLocal(lastFetch),
      ...(db.mock ? { demoData: true } : { lastSuccessfulDbConnection: db.lastOk ? localIso(new Date(db.lastOk)) : null }),
      stale: stores.some((s) => s.freshness.stale),
      note: "Продажбите се пазят по дни; последните 3 дни се изтеглят наново при всяко обновяване. Подробно за всеки магазин: stores[].freshness.",
    },
    validationStatus: { status: failed.length ? "warnings" : "ok", ...(failed.length ? { failedChecks: failed } : {}),
      note: "Подробно: reconciliation (магазините) и checks (всички проверки); предупрежденията — в warnings." , checks },
    dataSources: [
      { name: "Microinvest Склад Про", access: "само четене", ...(db.mock ? { demoData: true } : {}),
        used: "продажби по дни и групи (приходите); артикули, наличности, продажби по артикул, доставки, трансфери, връщания, брой документи",
        fetchedAt: localIso(v2.fetchedAt) },
      { name: "PayrollReport", used: "разходи, заложени разходи, оборотни пари, колони и магазини (въведени ръчно)" },
    ],
    dataCoverage: { period: { from, to }, ...v2.coverage },
    scope: {
      stores: data.stores.map((s) => ({ id: s.id, name: s.name, microinvestObjectId: s.objectId ?? null })),
      storeLinking: linking.complete ? "complete" : "incomplete",
      objects: catalog.objects.map((o) => ({ id: o.id, name: o.name, role: objectRole(o.id) })),
      note: "Обекти в Microinvest: store — свързан с магазин в приложението; notStore — не е свързан с магазин, а всички магазини са свързани "
        + "(склад или друг обект — наличността му е в stockWarehouse); unassigned — има магазин без обект в Microinvest, свързването не е потвърдено "
        + "и не се знае кой обект е магазин и кой склад: stockStore и stockWarehouse са null, общото количество е в stockQty.",
    },
    notes: {
      stockType: "Класификацията на артикулите като оборотни или стратегически не е налична (Microinvest няма такова поле). Стратегическите покупки се виждат "
        + "само в разходите — колона „Стратегическа Стока“ (тип resale).",
      minMax: "minQty и normalQty са от Microinvest (минимално и нормално количество). normalQty НЕ е максимум. Отделен максимум и флаг за зареждане няма.",
      stockAge: "Точната възраст на наличността не е известна (няма партиди). Дните от последната доставка и дните без продажба с положителна цена са различни показатели.",
      cost: "Себестойността на продадените стоки е средната доставна цена към момента на продажбата (Microinvest). Не се замества с текущата доставна цена. "
        + "Ремонтите не са включени в себестойността на телефоните (няма връзка ремонт — устройство).",
      vat: "Всички цени и суми са с ДДС, както са в Microinvest и PayrollReport; ДДС не е добавян или изваждан. Разликата оборот − доставна цена не е счетоводна печалба.",
      zeroPrice: "Продажбите на цена 0 (zeroQty, в v2.0 giftQty) са подаръци или изписване на стока — от данните не може да се различи. Не са прекласифицирани.",
    },
    meaning: MEANING,
    expenseColumnTypes: data.expenseColumns.map((c) => ({ id: c.id, name: c.name, type: expenseType(c), label: EXPENSE_TYPES[c.type] || "Некласифицирана",
      ...(c.hidden ? { hidden: true } : {}) })),
    expenseColumnTypesNote: "Типът е зададен от собственика за всяка колона: resale — покупка за препродажба, operating — оперативен разход, "
      + "other — друг разход, unclassified — още не е зададен. Сумите по тип са в months[].expenses.byType.",
    privacy: "Без клиенти, потребители, пароли и сесии. От партньорите — само доставчиците (фирма и код). Телефони, имейли, ЕГН, IBAN и номера на карти в описанията са заменени с [..]."
      + (stats.hidden ? ` Скрити: ${stats.hidden}.` : ""),
    reconciliation,
    fields: {
      "stores[].months[]": "по месеци (включително скритите колони, hidden в expenseColumnTypes): revenue, expenses (byColumn и byType — по типа на колоната от expenseColumnTypes), salesMinusRecordedExpenses, budget (заложени разходи), cashFloatRemainingAtEnd — вижте meaning",
      "stores[].days[]": "по дни: revenue.byColumn, expenses.byColumn, expenses.items (описанията от списъците, напр. „Разни“), cashFloatRemaining",
      "stores[].days[].revenue.fromMicroinvest": "false = продажбите за деня не са изтеглени (приходите са 0 или въведени ръчно); липсва, когато са изтеглени",
      "stores[].days[].revenue.manuallyEdited": "колоните с ръчно въведени приходи вместо тези от Microinvest (само ако има)",
      "stores[].days[].expenses.items[].possibleInternalTransfer": "описанието прилича на трансфер между магазини — може да е отчетен двойно",
      "stores[].freshness": "кога са изтеглени продажбите на магазина от Microinvest, последният ден с продажби, дни без данни",
      "stores[].topItems": "най-продавани артикули по сума: period — за целия период, byMonth — по месеци",
      allStores: "сборът на всички магазини (само когато са няколко); проверката е в reconciliation",
      ...PRODUCT_FIELDS,
    },
    columns: { revenue: data.revenueColumns.map((c) => c.name), expenses: data.expenseColumns.map((c) => c.name) },
    stores,
    ...(allStores ? { allStores } : {}),
    ...(stats.transfers.length ? { possibleInternalTransfers: stats.transfers } : {}),
    ...v2.sections,
    revenueReconciliation: revRec,
    salesCorrections: { checkedAt: corr.checkedAt, count: corr.count, days: corr.days, total: corr.total,
      reclassifications: rc,
      note: "Разлики между Microinvest сега и продажбите, запазени в приложението (date — денят на продажбата, detectedAt — кога е открита разликата). "
        + "kind: correction — финансова корекция (count/days/total са само тях); reclassification — прекласифициране: в този ден и обект продажбите само са "
        + "преместени между групи артикули, без промяна на сумата за деня и по колона (нулева обща разлика за периода не е достатъчна). "
        + "Приходите в приложението и в finance са още със старите стойности (old), докато собственикът не потвърди. manualValueKept — денят има ръчно въведен приход в колоната.",
      cols: ["date", "obj", "group", "column", "old", "new", "diff", "kind", "detectedAt", "manualValueKept"],
      rows: corr.list.map((c) => [c.date, c.objectId, c.groupId, c.column, c.old, c.new, c.diff, c.kind, c.detectedAt, c.manualValueKept ? 1 : 0]) },
    warnings,
  };
}

// JSON с отстъпи, но всеки ден и всеки ред на таблица на един ред — по-малък файл (по-малко токени за LLM), а пак четим.
// compact: без отстъпи; само редовете на таблиците са на нов ред.
function toJson(report, compact = false) {
  const marks = [];
  const json = JSON.stringify(report, (k, v) => {
    const mark = (x) => { marks.push(JSON.stringify(x)); return `\u0000${marks.length - 1}`; };
    if ((k === "days" || k === "rows") && Array.isArray(v)) return v.map(mark);
    if (k === "cols" && Array.isArray(v)) return mark(v);
    return v;
  }, compact ? undefined : 1);
  return json.replace(/"\\u0000(\d+)"/g, (_, i) => (compact ? "\n" : "") + marks[i]);
}

// Генерира и записва отчета. Едновременните заявки чакат същото генериране.
function generate(user = null) {
  if (!AI_EXPORT_DIR) return Promise.reject(new Error("AI отчетът е изключен (AI_EXPORT_DIR е празно в .env)"));
  if (state.running) return state.running;
  state.lastTry = Date.now();
  state.running = (async () => {
    try {
      await loadPrevious();
      // всички файлове са от една и съща снимка на данните (един snapshotId)
      const report = await buildAiReport(user);
      const json = toJson(report);
      securityCheck(report, json);
      const finance = buildFinance(report.period, redact, new Date(), correctionsStatus(100000).list);
      const summary = buildSummary(report, finance);
      const out = { latest: [report, json], summary: [summary, toJson(summary, true)] };
      for (const [k, build] of [["finance", buildFinanceFile], ["products", buildProductsFile]]) {
        const x = build(summary);
        out[k] = [x, toJson(x, true)];
      }
      for (const [x, text] of Object.values(out).slice(1)) securityCheck(x, text);
      await fsp.mkdir(AI_EXPORT_DIR, { recursive: true });
      // всички файлове първо във временни, после се заменят (статусът — последен, след тях)
      const files = Object.entries(out).map(([k, [, text]]) => [path.join(AI_EXPORT_DIR, FILES[k]), text]);
      for (const [file, text] of files) await fsp.writeFile(file + ".tmp", text);
      for (const [file] of files) await fsp.rename(file + ".tmp", file);
      if (state.error) logHistory({ kind: "change", action: "ai-export-restored", text: "AI отчетът се обновява отново" });
      const fileInfo = (name, text) => ({ name, snapshotId: report.snapshotId, bytes: Buffer.byteLength(text),
        sha256: crypto.createHash("sha256").update(text).digest("hex") });
      state = { ...state, at: report.generatedAtUtc, error: null, warnings: report.warnings.length, bytes: Buffer.byteLength(json),
        microinvestOk: true, lastFetch: report.freshness.lastSuccessfulMicroinvestFetch, snapshotId: report.snapshotId,
        validation: report.validationStatus.status, reportState: report.reportState, lastSuccessAt: report.generatedAt,
        pendingCorrections: correctionsStatus().count, pendingReclassifications: correctionsStatus().reclassifications.count,
        files: Object.fromEntries(Object.entries(out).map(([k, [, text]]) => [k, fileInfo(FILES[k], text)])) };
    } catch (e) {
      const message = e.code ? `${e.code}: ${e.message}` : e.message;
      if (state.error !== message) logHistory({ kind: "change", action: "ai-export-failed", text: `AI отчетът не е обновен: ${message}` });
      console.error("AI отчет:", message);
      state = { ...state, error: message };
    } finally { state.running = null; }
    await writeStatus().catch((e) => console.error("AI отчет (статус):", e.message));
    return aiExportStatus();
  })();
  return state.running;
}

// Вид на грешката, без технически подробности (сървър, потребител, пътища) — те са само в Настройки
function errorCategory(msg = "") {
  if (/permission|права/i.test(msg)) return "microinvest-permission";
  if (/не е настроена|SQL Server|инстанцията|Няма връзка|отказа входа|базата/i.test(msg)) return "microinvest-connection";
  if (/проверката за сигурност/.test(msg)) return "security-check";
  if (/ENOSPC|EACCES|EPERM|ENOENT|EBUSY|EIO|ETIMEDOUT/.test(msg)) return "file-write";
  return "other";
}

// crazyphone_status.json — пише се след всеки опит (успешен или не) и ПОСЛЕДЕН, след останалите файлове.
// По него LLM проверява актуалността и валидността, без да отваря големите файлове. Без чувствителни данни.
// state: ok / ok-pending-corrections / warnings — последното обновяване е успяло (вижте reportState);
// last-attempt-failed — не е успяло, файловете са от lastSuccessAt; no-valid-report — няма успешно обновяване.
async function writeStatus() {
  const now = new Date(), ok = !state.error;
  const lastSuccess = state.at && state.snapshotId ? new Date(state.at) : null;
  const stale = !ok || !lastSuccess || now - lastSuccess > STALE_HOURS * 36e5;
  const status = {
    schemaVersion: SCHEMA_VERSION,
    state: !lastSuccess ? "no-valid-report" : !ok ? "last-attempt-failed" : state.reportState || state.validation || null,
    checkedAt: localIso(now),
    lastAttemptAt: localIso(new Date(state.lastTry || now)),
    lastAttemptOk: ok,
    ...(ok ? {} : { lastAttemptError: errorCategory(state.error), lastAttemptErrorNote: "Подробности — в Настройки на приложението." }),
    lastSuccessAt: lastSuccess ? localIso(lastSuccess) : null,
    hoursSinceLastSuccess: lastSuccess ? round2((now - lastSuccess) / 36e5) : null,
    staleAfterHours: STALE_HOURS,
    stale,
    snapshotId: state.snapshotId ?? null,
    reportState: state.reportState ?? null,
    validationStatus: state.validation ?? null,
    pendingSalesCorrections: state.pendingCorrections ?? null,
    pendingReclassifications: state.pendingReclassifications ?? null,
    files: state.files ?? null,
    meaning: {
      state: "ok — последното обновяване е успяло, проверките са минали; ok-pending-corrections — успяло, но в Microinvest има неприети промени на "
        + "стари продажби (приходите са стойностите в приложението, без тях — вижте salesCorrections във finance); warnings — успяло, но има неуспешни "
        + "проверки; last-attempt-failed — последното обновяване НЕ е успяло, файловете са от lastSuccessAt (последната валидна снимка); "
        + "no-valid-report — няма успешно обновяване.",
      reportState: REPORT_STATE,
      pendingSalesCorrections: "Брой неприети финансови корекции към момента на последния опит (може да се различава от този в отчета, ако са приети след него).",
      pendingReclassifications: "Брой редове прекласифициране между групи (без промяна на приходите) — не правят състоянието ok-pending-corrections.",
    },
    howToVerify: [
      "1. Използвайте само файлове, чийто snapshotId е същият като snapshotId тук. Финансите: crazyphone_finance.json; артикулите: "
        + "crazyphone_products.json; подробно: crazyphone_latest.json. crazyphone_summary.json е временен (за обратна съвместимост).",
      "2. Ако snapshotId във файл е различен (или bytes/sha256 не съвпадат с files тук) — файлът още се синхронизира (NAS → Google Drive) или е от друго "
        + "обновяване. НЕ комбинирайте файлове с различен snapshotId; изчакайте и проверете отново.",
      "3. stale = true или state = last-attempt-failed — данните са от lastSuccessAt; кажете го при анализа. state = no-valid-report — няма данни за анализ.",
      "4. reportState/state = ok-pending-corrections — сумите са валидни за приложението, но Microinvest е променил стари продажби; разликите са в salesCorrections.",
    ],
  };
  await fsp.mkdir(AI_EXPORT_DIR, { recursive: true });
  const file = path.join(AI_EXPORT_DIR, STATUS_FILE);
  await fsp.writeFile(file + ".tmp", JSON.stringify(status, null, 1));
  await fsp.rename(file + ".tmp", file);
}

// Последният минал час за обновяване (днес или вчера)
function slot(now = new Date()) {
  const [h, m] = AI_EXPORT_TIME.split(":").map(Number);
  const s = new Date(now.getFullYear(), now.getMonth(), now.getDate(), h, m);
  if (s > now) s.setDate(s.getDate() - 1);
  return s;
}

// Всяка минута: ако отчетът е по-стар от последния час за обновяване — генерира го
// При стартиране (или при първото обновяване): последната валидна снимка от съществуващите файлове,
// за да я посочи статусът, ако следващото обновяване не успее
async function loadPrevious() {
  if (state.checked) return;
  state.checked = true;
  try { state.at = (await fsp.stat(path.join(AI_EXPORT_DIR, FILE))).mtime.toISOString(); } catch {}
  try {
    const st = JSON.parse(await fsp.readFile(path.join(AI_EXPORT_DIR, STATUS_FILE), "utf8"));
    Object.assign(state, { snapshotId: st.snapshotId ?? null, validation: st.validationStatus ?? null, reportState: st.reportState ?? null, files: st.files ?? null,
      pendingCorrections: st.pendingSalesCorrections ?? null });
  } catch {}
}

async function check() {
  if (!AI_EXPORT_DIR || state.running) return;
  await loadPrevious();
  if (state.at && Date.parse(state.at) >= slot().getTime()) return;
  if (state.error && Date.now() - state.lastTry < RETRY) return;
  await generate();
}

function startAiExport() {
  if (!AI_EXPORT_DIR) return;
  check();
  setInterval(check, 60 * 1000).unref();
}

function aiExportStatus() {
  return { enabled: !!AI_EXPORT_DIR, dir: AI_EXPORT_DIR, file: AI_EXPORT_DIR ? path.join(AI_EXPORT_DIR, FILE) : null,
    summaryFile: AI_EXPORT_DIR ? path.join(AI_EXPORT_DIR, SUMMARY_FILE) : null, summaryBytes: state.files?.summary?.bytes ?? null,
    files: state.files ?? null, reportState: state.reportState ?? null,
    time: AI_EXPORT_TIME, months: AI_EXPORT_MONTHS, at: state.at, error: state.error, warnings: state.warnings ?? null,
    microinvestOk: state.microinvestOk ?? null, snapshotId: state.snapshotId ?? null, corrections: correctionsStatus(), bytes: state.bytes ?? null, lastFetch: state.lastFetch ?? null, running: !!state.running };
}

module.exports = { generate, startAiExport, aiExportStatus, buildAiReport, exportPeriod, redact, securityCheck, expenseType, toJson };
