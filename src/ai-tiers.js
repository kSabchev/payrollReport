// AI отчет по нива — от една и съща снимка на данните (snapshotId), без нови заявки към базата:
// - crazyphone_finance.json  — ежедневният и месечният финансов контрол (най-често използван, затова най-малък):
//   приходи по направления, разходи, бюджети, остатъци, оборотни пари, последните 30 дни, продажбите по месеци
//   от Microinvest, неприетите корекции, обобщение на наличността (без артикулите);
// - crazyphone_products.json — артикулите: наличности, продажби, себестойност, зареждане, залежала стока.
//   Артикулите без платени продажби са в отделна компактна таблица (не се премахват);
// - crazyphone_latest.json   — пълният файл (подробни анализи и одит).
// Строят се от пълния отчет през ai-summary.js (междинно обобщение, не се записва), за да не се смятат едни и същи числа два пъти.
const { round2 } = require("./util");
const { FINANCE_MEANING } = require("./ai-finance");

const FILES = { status: "crazyphone_status.json", finance: "crazyphone_finance.json", products: "crazyphone_products.json",
  latest: "crazyphone_latest.json" };
// Премахнати файлове: изтриват се от папката при обновяване, за да не остане стар файл с друга снимка
const REMOVED_FILES = ["crazyphone_summary.json"];
const table = (cols, rows) => ({ cols, rows });
const idx = (t) => Object.fromEntries(t.cols.map((c, i) => [c, i]));
const q3 = (n) => Math.round(Number(n || 0) * 1000) / 1000;

// Състоянието на отчета: ok; ok-pending-corrections — всичко е наред, но Microinvest има неприети промени по стари дни
// (приходите са стойностите в приложението, без тях); warnings — има неуспешни проверки
function reportState(validationStatus) {
  const failed = validationStatus.failedChecks || [];
  if (!failed.length) return "ok";
  return failed.every((c) => c === "salesCorrections") ? "ok-pending-corrections" : "warnings";
}
const REPORT_STATE = "ok — проверките са минали; ok-pending-corrections — проверките са минали, но в Microinvest има неприети промени на вече изтеглени "
  + "продажби (сумите в приложението са без тях, вижте salesCorrections); warnings — има неуспешни проверки (validationStatus.failedChecks).";

// Общото начало на всеки файл
function header(s, about) {
  return {
    schemaVersion: s.schemaVersion, snapshotId: s.snapshotId, reportState: reportState(s.validationStatus), about,
    files: { ...FILES, note: "Всички файлове са от една снимка на данните, ако snapshotId е еднакъв. Не комбинирайте файлове с различен snapshotId. "
      + "Актуалността и валидността: crazyphone_status.json." },
    generatedAt: s.generatedAt, timeZone: s.timeZone, period: s.period, currency: s.currency, vatIncluded: s.vatIncluded,
    freshness: s.freshness,
    validationStatus: { ...s.validationStatus, reportStateMeaning: REPORT_STATE },
  };
}
const crossRows = (s, names, label) => table(s.crossFileCheck.cols.map((c) => (c === "summary" ? label : c)), s.crossFileCheck.rows.filter((x) => names.includes(x[0])));

// ---------------------------------------------------------------- crazyphone_finance.json
function buildFinanceFile(s) {
  const { vat, zeroPrice } = s.notes;
  return {
    ...header(s, "Финансов контрол на магазина(ите): приходи по направления, разходи, бюджети, остатъци и превишения, оборотни пари, последните 30 дни по дни, "
      + "продажбите по месеци от Microinvest. Артикулите са в crazyphone_products.json, подробностите — в crazyphone_latest.json."),
    reconciliation: s.reconciliation,
    crossFileCheck: crossRows(s, ["revenueApp", "salesByProduct", "stockCostValue"], "finance"),
    notes: { finance: FINANCE_MEANING, vat, zeroPrice },
    fields: {
      tables: s.fields.tables,
      finance: "Данните от PayrollReport по магазин (store) и колона (column) — значенията в notes.finance.",
      sales: s.fields.sales, previousMonths: s.fields.previousMonths, salesCorrections: s.fields.salesCorrections,
      revenueReconciliation: s.fields.revenueReconciliation, deadStock: s.fields.deadStock,
      stock: "Наличността сега (по средна доставна цена) и залежалата стока — обобщено; по артикули — в crazyphone_products.json. Наличността НЕ е пари.",
      crossFileCheck: "Сверка с пълния файл от същата снимка: latest — сумата там, finance — тук.",
    },
    finance: s.finance,
    sales: s.sales,
    previousMonths: s.previousMonths,
    salesCorrections: s.salesCorrections,
    revenueReconciliation: s.revenueReconciliation,
    stock: { stockCostValue: s.totals.stockCostValue, physicalStockCostValue: s.totals.physicalStockCostValue,
      belowMin: s.totals.belowMin, serviceStock: s.dataQuality?.serviceStock ?? null, historyStart: s.inventory.historyStart, deadStock: s.inventory.deadStock },
    warnings: s.warnings,
  };
}

// ---------------------------------------------------------------- crazyphone_products.json
// Артикулите с платени продажби за периода — в products (както в краткия файл). Всички останали (без продажби или само на цена 0)
// — в unsoldProducts, компактно: празните последни полета се изпускат.
const UNSOLD_COLS = ["id", "code", "name", "group", "price", "stockQty", "stockStore", "stockWarehouse", "stockValue", "lastPurchaseDate", "lastPaidSaleDate", "zeroQty", "issues"];
const UNSOLD_EMPTY = [, , , , , , , , , null, null, 0, null]; // стойностите, които се изпускат в края на реда
function trimRow(row) {
  let n = row.length;
  while (n > 0 && (row[n - 1] == null || row[n - 1] === UNSOLD_EMPTY[n - 1])) n--;
  return row.slice(0, n);
}
function dataIssues(qty, value) {
  if (qty == null) return null; // услуга
  const list = [];
  if (qty < 0) list.push("negativeStock");
  if (qty > 0 && !value) list.push("stockWithoutCost");
  return list.join(",") || null;
}

function buildProductsFile(s) {
  const P = idx(s.products), U = idx(s.unsoldProducts);
  const sold = [], unsold = [];
  for (const x of s.products.rows) {
    if (x[P.paidQty] !== 0 || x[P.revenue] !== 0) { sold.push(x); continue; }
    // само продажби на цена 0 (изписване или подаръци) — при артикулите без платени продажби
    unsold.push([x[P.id], x[P.code], x[P.name], x[P.group], x[P.price], x[P.stockQty], x[P.stockStore], x[P.stockWarehouse], x[P.stockValue],
      x[P.lastPurchaseDate], x[P.lastPaidSaleDate], x[P.zeroQty], dataIssues(x[P.stockQty], x[P.stockValue])]);
  }
  for (const x of s.unsoldProducts.rows) {
    unsold.push([x[U.id], x[U.code], x[U.name], x[U.group], x[U.price], x[U.stockQty], x[U.stockStore], x[U.stockWarehouse], x[U.stockValue],
      x[U.lastPurchaseDate], x[U.lastPaidSaleDate], 0, dataIssues(x[U.stockQty], x[U.stockValue])]);
  }
  const V = UNSOLD_COLS.indexOf("stockValue");
  unsold.sort((a, b) => (b[V] || 0) - (a[V] || 0) || a[0] - b[0]);

  // сверка: всички артикули по веднъж, оборот и стойност на наличността = пълния файл
  const latestOf = (name) => s.crossFileCheck.rows.find((x) => x[0] === name)?.[2];
  const T = idx(s.inventory.totals); // таблицата от пълния файл (по обект и вид)
  const kindValue = (k) => round2(s.inventory.totals.rows.filter((x) => x[T.kind] === k).reduce((a, x) => a + x[T.costValue], 0));
  const sum = (rows, i) => round2(rows.reduce((a, x) => a + (x[i] || 0), 0));
  const cross = [
    ["products", latestOf("products"), sold.length + unsold.length],
    ["salesByProduct", latestOf("salesByProduct"), sum(sold, P.revenue)],
    // в редовете е само физическата стока; наличността на артикули-услуги (вид 3) е отделно, в inventory.totals
    ["physicalStockCostValue", kindValue("goods"), round2(sum(sold, P.stockValue) + sum(unsold, V))],
    ["stockCostValue", latestOf("stockCostValue"), round2(sum(sold, P.stockValue) + sum(unsold, V) + kindValue("service"))],
  ];
  // разпределението на физическата наличност по обекти: магазин (role store) и склад (notStore) = пълния файл (inventory.totals)
  const role = new Map(s.scope.objects.map((o) => [o.id, o.role]));
  const goodsQty = (f) => q3(s.inventory.totals.rows.filter((x) => x[T.kind] === "goods" && f(role.get(x[T.obj]))).reduce((a, x) => a + x[T.qty], 0));
  const UQ = UNSOLD_COLS.indexOf("stockQty"), US = UNSOLD_COLS.indexOf("stockStore"), UW = UNSOLD_COLS.indexOf("stockWarehouse");
  const qsum = (pi, ui) => q3(sold.reduce((a, x) => a + (x[pi] || 0), 0) + unsold.reduce((a, x) => a + (x[ui] || 0), 0));
  cross.push(["stockQty", goodsQty(() => true), qsum(P.stockQty, UQ)]);
  const unassigned = goodsQty((r) => r === "unassigned" || r == null);
  if (!s.scope.objects.some((o) => o.role === "unassigned")) {
    cross.push(["stockQtyStore", goodsQty((r) => r === "store"), qsum(P.stockStore, US)],
      ["stockQtyWarehouse", goodsQty((r) => r === "notStore"), qsum(P.stockWarehouse, UW)]);
  }
  const checks = cross.map(([c, a, b]) => [c, a != null && Math.abs(a - b) < 0.005, a, b, a == null ? null : round2(b - a)]);
  // без потвърдено свързване: наличността не е разделена на магазин и склад — видимо, не се смята за склад
  if (unassigned) checks.push(["stockSplitByObject", false, unassigned, null, null]);
  const { stockType, minMax, stockAge, cost, zeroPrice, vat } = s.notes;

  return {
    ...header(s, "Анализ на артикулите: наличност в магазин и склад, продажби с положителна и с нулева цена, себестойност, марж, търсене, зареждане, "
      + "залежала стока, групи, доставчици. Финансите са в crazyphone_finance.json, подробностите по месеци и обекти — в crazyphone_latest.json."),
    crossFileCheck: table(["check", "ok", "latest", "products", "diff"], checks),
    dataCoverage: s.dataCoverage, scope: s.scope,
    notes: { stockType, minMax, stockAge, cost, zeroPrice, vat },
    fields: {
      tables: s.fields.tables, sales: s.fields.sales,
      products: "Артикулите с продажби с положителна цена за периода, по оборот. " + s.fields.products.replace(/^Артикулите с продажби[^.]*\.\s*/, ""),
      flags: s.fields.flags,
      unsoldProducts: "Всички останали артикули — без продажби с положителна цена за периода (products + unsoldProducts = всички артикули, без повторение), "
        + "по стойност на наличността. stockQty — цялата наличност; stockStore/stockWarehouse — null, ако свързването магазин — обект не е потвърдено. Редовете са съкратени: липсващите последни полета означават lastPurchaseDate/lastPaidSaleDate — неизвестна "
        + "(няма в историята), zeroQty — 0, issues — няма. zeroQty — изписани на цена 0 за периода. issues — проблеми в данните: negativeStock, "
        + "stockWithoutCost (наличност със стойност 0). Услугите са с наличност null. lastPurchaseDate спрямо lastPaidSaleDate показва "
        + "дали стоката е залежала или наскоро доставена (не е възраст на наличността).",
      minMax: s.fields.minMax, returns: s.fields.returns, costIssues: s.fields.costIssues, deadStock: s.fields.deadStock,
      groups: s.fields.groups + " Тук products включва и артикулите само с продажби на цена 0.",
      crossFileCheck: "Сверка с пълния файл от същата снимка: latest — стойността там, products — тук. stockQty, stockQtyStore, stockQtyWarehouse — "
        + "количествата по артикули = наличността по обекти в inventory.totals (магазин — role store, склад — role notStore). stockSplitByObject (ok false) — "
        + "свързването магазин — обект не е потвърдено (scope.storeLinking incomplete): latest е количеството в обекти unassigned, които не са разделени "
        + "на магазин и склад. physicalStockCostValue — сборът на stockValue "
        + "в products и unsoldProducts (само физическа стока); stockCostValue — заедно с наличността на артикулите-услуги (inventory.totals, kind service), "
        + "която в редовете е null.",
    },
    totals: { ...s.totals, soldInPeriod: sold.length, unsoldInPeriod: unsold.length,
      note: "soldInPeriod — с продажби с положителна цена; unsoldInPeriod — без тях (включително само с изписване на цена 0)." },
    dataQuality: s.dataQuality,
    sales: s.sales,
    inventory: s.inventory, groups: s.groups, suppliers: s.suppliers,
    products: table(s.products.cols, sold),
    unsoldProducts: table(UNSOLD_COLS, unsold.map(trimRow)),
    minMax: s.minMax, returns: s.returns, costIssues: s.costIssues,
    warnings: s.warnings,
  };
}

module.exports = { buildFinanceFile, buildProductsFile, reportState, REPORT_STATE, FILES, REMOVED_FILES, UNSOLD_COLS };
