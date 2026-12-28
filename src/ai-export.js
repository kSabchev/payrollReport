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
// Заедно с него се записва и кратката версия crazyphone_summary.json (ai-summary.js).
// Версия 2.0 добавя данни по артикули (ai-products.js): справочници, наличности, продажби и доставки
// по артикул, трансфери. Ако те не се прочетат, файлът се записва без тях (validationStatus = warnings).
const fsp = require("fs/promises");
const path = require("path");
const { AI_EXPORT_DIR, AI_EXPORT_TIME, AI_EXPORT_MONTHS } = require("./config");
const { fmt, parse, round2 } = require("./util");
const { data, EXPENSE_TYPES } = require("./data");
const { logHistory } = require("./history");
const { source, fromDb, loadCatalog, columnForGroup, syncRange, dbStatus } = require("./microinvest");
const { sd, storeParam, objectIdsOf, refreshFloat, buildReport, planFor } = require("./stores");
const { productSections, PRODUCT_FIELDS } = require("./ai-products");
const { buildSummary } = require("./ai-summary");

const FILE = "crazyphone_latest.json";
const SUMMARY_FILE = "crazyphone_summary.json"; // кратката версия (ai-summary.js)
const SCHEMA_VERSION = "2.0";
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
  // Обновяване от Microinvest: липсващите дни и последните дни наново
  let syncError = null;
  const syncStarted = Date.now();
  try { await syncRange(from, to, false, user); } catch (e) { syncError = e.message; warnings.push(`Продажбите не са обновени от Microinvest (използват се запазените): ${e.message}`); }
  try { await loadCatalog(false, user); } catch {}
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
  // v2: артикули, наличности, доставки (ако се провали — останалото се записва, с грешката)
  let v2 = null, v2Error = null;
  try { v2 = await productSections(user, { from, to }, { redact }); } catch (e) {
    v2Error = e.message;
    warnings.push(`Данните по артикули не са изтеглени от Microinvest: ${e.message}`);
  }
  if (v2) for (const c of v2.checks) if (!c.ok) warnings.push(`Проверка ${c.check}: ${c.detail}`);
  const checks = [...reconciliation.checks, ...(v2 ? v2.checks : [{ check: "productData", ok: false, detail: v2Error }])];
  const failed = checks.filter((c) => !c.ok).map((c) => c.check);
  const db = dbStatus();
  const lastFetch = Math.max(0, ...stores.map((s) => Date.parse(s.freshness.lastSuccessfulMicroinvestFetch || 0) || 0));

  return {
    schemaVersion: SCHEMA_VERSION,
    about: "Отчет за приходите и разходите на магазин(и) от програмата PayrollReport, за анализ. "
      + "Приходите са продажбите от Microinvest Склад Про по колони (групи артикули), разходите са въведени ръчно в програмата.",
    generatedAt: localIso(at),
    generatedAtUtc: at.toISOString(),
    timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    period: { from, to, months: AI_EXPORT_MONTHS, note: "Текущият месец е до днес (непълен)." },
    currency: "EUR",
    vatIncluded: !!data.settings.withVat,
    freshness: {
      microinvestRefreshAttemptedAt: tsLocal(syncStarted),
      microinvestRefreshOk: !syncError,
      ...(syncError ? { microinvestRefreshError: syncError } : {}),
      lastSuccessfulMicroinvestFetch: tsLocal(lastFetch),
      ...(db.mock ? { demoData: true } : { lastSuccessfulDbConnection: db.lastOk ? localIso(new Date(db.lastOk)) : null }),
      stale: stores.some((s) => s.freshness.stale) || !!syncError,
      note: "Продажбите се пазят по дни; последните 3 дни се изтеглят наново при всяко обновяване. Подробно за всеки магазин: stores[].freshness.",
    },
    validationStatus: { status: failed.length ? "warnings" : "ok", ...(failed.length ? { failedChecks: failed } : {}),
      note: "Подробно: reconciliation (магазините) и checks (всички проверки); предупрежденията — в warnings." , checks },
    dataSources: [
      { name: "Microinvest Склад Про", access: "само четене", ...(db.mock ? { demoData: true } : {}),
        used: "продажби по дни и групи (приходите); артикули, наличности, продажби по артикул, доставки, трансфери, връщания, брой документи",
        fetchedAt: v2 ? localIso(v2.fetchedAt) : null, ...(v2Error ? { error: v2Error } : {}) },
      { name: "PayrollReport", used: "разходи, заложени разходи, оборотни пари, колони и магазини (въведени ръчно)" },
    ],
    dataCoverage: { period: { from, to }, ...(v2 ? v2.coverage : {}) },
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
    ...(v2 ? v2.sections : {}),
    warnings,
  };
}

// JSON с отстъпи, но всеки ден и всеки ред на таблица на един ред — по-малък файл (по-малко токени за LLM), а пак четим
function toJson(report) {
  const marks = [];
  const json = JSON.stringify(report, (k, v) => {
    const mark = (x) => { marks.push(JSON.stringify(x)); return `\u0000${marks.length - 1}`; };
    if ((k === "days" || k === "rows") && Array.isArray(v)) return v.map(mark);
    if (k === "cols" && Array.isArray(v)) return mark(v);
    return v;
  }, 1);
  return json.replace(/"\\u0000(\d+)"/g, (_, i) => marks[i]);
}

// Генерира и записва отчета. Едновременните заявки чакат същото генериране.
function generate(user = null) {
  if (!AI_EXPORT_DIR) return Promise.reject(new Error("AI отчетът е изключен (AI_EXPORT_DIR е празно в .env)"));
  if (state.running) return state.running;
  state.lastTry = Date.now();
  state.running = (async () => {
    try {
      const report = await buildAiReport(user);
      const json = toJson(report);
      securityCheck(report, json);
      const summary = buildSummary(report);
      const summaryJson = toJson(summary);
      securityCheck(summary, summaryJson);
      await fsp.mkdir(AI_EXPORT_DIR, { recursive: true });
      // и двата файла първо във временни, после се заменят
      const files = [[FILE, json], [SUMMARY_FILE, summaryJson]].map(([name, text]) => [path.join(AI_EXPORT_DIR, name), text]);
      for (const [file, text] of files) await fsp.writeFile(file + ".tmp", text);
      for (const [file] of files) await fsp.rename(file + ".tmp", file);
      if (state.error) logHistory({ kind: "change", action: "ai-export-restored", text: "AI отчетът се обновява отново" });
      state = { ...state, at: report.generatedAtUtc, error: null, warnings: report.warnings.length, bytes: Buffer.byteLength(json), summaryBytes: Buffer.byteLength(summaryJson),
        microinvestOk: report.freshness.microinvestRefreshOk, lastFetch: report.freshness.lastSuccessfulMicroinvestFetch };
    } catch (e) {
      const message = e.code ? `${e.code}: ${e.message}` : e.message;
      if (state.error !== message) logHistory({ kind: "change", action: "ai-export-failed", text: `AI отчетът не е обновен: ${message}` });
      console.error("AI отчет:", message);
      state = { ...state, error: message };
    } finally { state.running = null; }
    return aiExportStatus();
  })();
  return state.running;
}

// Последният минал час за обновяване (днес или вчера)
function slot(now = new Date()) {
  const [h, m] = AI_EXPORT_TIME.split(":").map(Number);
  const s = new Date(now.getFullYear(), now.getMonth(), now.getDate(), h, m);
  if (s > now) s.setDate(s.getDate() - 1);
  return s;
}

// Всяка минута: ако отчетът е по-стар от последния час за обновяване — генерира го
async function check() {
  if (!AI_EXPORT_DIR || state.running) return;
  if (!state.checked) {
    state.checked = true; // при стартиране: датата на съществуващия файл
    try { state.at = (await fsp.stat(path.join(AI_EXPORT_DIR, FILE))).mtime.toISOString(); } catch {}
  }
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
    summaryFile: AI_EXPORT_DIR ? path.join(AI_EXPORT_DIR, SUMMARY_FILE) : null, summaryBytes: state.summaryBytes ?? null,
    time: AI_EXPORT_TIME, months: AI_EXPORT_MONTHS, at: state.at, error: state.error, warnings: state.warnings ?? null,
    microinvestOk: state.microinvestOk ?? null, bytes: state.bytes ?? null, lastFetch: state.lastFetch ?? null, running: !!state.running };
}

module.exports = { generate, startAiExport, aiExportStatus, buildAiReport, exportPeriod, redact, securityCheck, expenseType, toJson };
