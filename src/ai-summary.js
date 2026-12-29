// AI отчет — кратък файл (crazyphone_summary.json), за ежедневните и месечните анализи с малко токени.
// ВРЕМЕННО, за обратна съвместимост: заменен е от crazyphone_finance.json и crazyphone_products.json (ai-tiers.js,
// които се строят от него), и ще бъде премахнат след проверката им.
// Строи се от пълния отчет и финансовата част (ai-finance.js) — от една и съща снимка на данните (snapshotId),
// без нови заявки към базата. Пълният файл е за подробни проверки.
// - finance: приходи по направления, разходи, бюджет, остатъци, превишения, оборотни пари; последните 30 дни по дни;
// - sales: продажбите по месеци от Microinvest — с положителна цена и на цена 0 отделно, себестойност, марж;
// - всички артикули, по един ред: продаваните за периода в products, останалите в unsoldProducts (не се повтарят);
//   рядко попълнените полета — в отделни таблици (minMax, returns, costIssues);
// - залежала стока, групи, доставчици, корекции в Microinvest, проверки и сверка с пълния файл.
// Търсенето, покритието и залежаването са само по продажбите с положителна цена (не по нулевите).
const { round2 } = require("./util");
const { FINANCE_MEANING } = require("./ai-finance");

const q3 = (n) => Math.round(Number(n || 0) * 1000) / 1000;
const table = (cols, rows) => ({ cols, rows });
const idx = (t) => Object.fromEntries(t.cols.map((c, i) => [c, i]));
const pct = (num, den) => (den > 0 && num != null ? Math.round((num / den) * 1000) / 10 : null);
const RECENT_DELIVERY = 90; // „наскоро доставен“ — последната доставка до толкова дни назад
// Групите на наличната физическа стока — без припокриване (всеки артикул е в точно една, по реда тук)
const STOCK_GROUPS = [
  ["recentDeliveryNoPaidSaleSince", "доставен през последните 90 дни, без продажба с положителна цена след доставката"],
  ["noPaidSaleInAvailableHistory", "без нито една продажба с положителна цена в наличната история (вижте historyStart)"],
  ["lastPaidSale365dPlus", "последна продажба с положителна цена преди 365 дни или повече"],
  ["lastPaidSale180to364d", "последна продажба с положителна цена преди 180–364 дни"],
  ["lastPaidSale90to179d", "последна продажба с положителна цена преди 90–179 дни"],
  ["lastPaidSale30to89d", "последна продажба с положителна цена преди 30–89 дни"],
  ["lastPaidSale0to29d", "продаван с положителна цена през последните 30 дни"],
];

function acc(map, key) {
  let x = map.get(key);
  if (!x) map.set(key, (x = { qty: 0, revenue: 0, cost: 0, costKnown: false, zero: 0, zeroCost: 0, paidNoCost: 0, value: 0 }));
  return x;
}

function buildSummary(r, finance) {
  const today = r.period.to;
  const daysSince = (d) => (d ? Math.round((Date.parse(today) - Date.parse(d)) / 864e5) : null);

  const P = idx(r.registries.products), M = idx(r.salesByProduct.monthly), S = idx(r.salesByProduct.services);
  const B = idx(r.purchases.byProduct), I = idx(r.inventory.byProduct);
  const st = r.productStats ? idx(r.productStats) : null;
  const stats = new Map((r.productStats?.rows || []).map((x) => [x[0], x]));
  const stat = (id, f) => (st ? stats.get(id)?.[st[f]] ?? null : null);
  // магазин / склад — само по потвърденото свързване (scope.objects[].role); без него разделянето е неизвестно (null)
  const roleOf = new Map(r.scope.objects.map((o) => [o.id, o.role]));
  const splitKnown = !r.scope.objects.some((o) => o.role === "unassigned");
  const from = r.period.from.slice(0, 7);

  // ---- по артикул и по месец (периодът)
  const prod = new Map(), month = new Map(), stock = new Map(), bySupplier = new Map(), boughtMonth = new Map();
  for (const x of r.salesByProduct.monthly.rows) {
    for (const a of [acc(prod, x[M.product]), acc(month, x[M.month])]) {
      a.qty += x[M.qty]; a.revenue += x[M.revenue]; a.zero += x[M.giftQty];
      a.zeroCost += x[M.zeroCost] || 0; a.paidNoCost += x[M.paidQtyWithoutCost] || 0;
      if (x[M.cost] != null) { a.cost += x[M.cost]; a.costKnown = true; }
    }
  }
  const services = new Map();
  for (const x of r.salesByProduct.services.rows) {
    if (x[S.month] < from) continue;
    const p = acc(prod, x[S.product]); p.qty += x[S.qty]; p.revenue += x[S.revenue];
    const m = acc(services, x[S.month]); m.qty += x[S.qty]; m.revenue += x[S.revenue];
  }
  for (const x of r.inventory.byProduct.rows) {
    const a = stock.get(x[I.product]) || stock.set(x[I.product], { qty: 0, store: 0, other: 0, value: 0 }).get(x[I.product]);
    a.qty += x[I.qty];
    if (roleOf.get(x[I.obj]) === "store") a.store += x[I.qty]; else a.other += x[I.qty];
    a.value += x[I.costValue];
  }
  for (const x of r.purchases.byProduct.rows) {
    acc(boughtMonth, x[B.month]).value += x[B.value];
    const s = acc(bySupplier, x[B.supplier]); s.qty += x[B.qty]; s.value += x[B.value];
    (s.products ||= new Set()).add(x[B.product]);
  }

  // ---- артикулите
  const sold = [], unsold = [], minMax = [], returns = [], costIssues = [];
  for (const g of r.registries.products.rows) {
    const id = g[P.id], service = g[P.kind] === "service", s = prod.get(id), k = stock.get(id) || { qty: 0, store: 0, other: 0, value: 0 };
    const stockQty = q3(k.qty);
    const stockCols = service ? [null, null, null, null] : [stockQty, splitKnown ? q3(k.store) : null, splitKnown ? q3(k.other) : null, round2(k.value)];
    const lastPaid = stat(id, "lastPaidSaleDate"), lastBuy = stat(id, "lastPurchaseDate"), lastBuyPrice = stat(id, "lastPurchasePrice");
    if (stat(id, "returnedQty365d")) returns.push([id, stat(id, "returnedQty365d"), stat(id, "returnedAmount365d")]);
    if (!service && (g[P.minQty] != null || g[P.normalQty] != null)) {
      minMax.push([id, g[P.minQty], g[P.normalQty], stockQty, g[P.minQty] != null && stockQty < g[P.minQty] ? 1 : 0]);
    }
    if (!s) {
      unsold.push([id, g[P.code], g[P.name], g[P.group], g[P.retailPrice], ...stockCols, lastPaid, lastBuy]);
      if (!service && stockQty > 0 && !k.value) costIssues.push([id, 0, 0, null, "stockWithoutCost"]);
      continue;
    }
    const paidQty = q3(s.qty - s.zero);
    const paidCost = service || !s.costKnown ? null : round2(s.cost - s.zeroCost);
    const status = service || paidQty <= 0 ? null : !s.paidNoCost ? "ok" : s.paidNoCost >= paidQty ? "missing" : "partial";
    const margin = status === "ok" && s.revenue > 0 ? pct(s.revenue - paidCost, s.revenue) : null;
    const paid90 = stat(id, "paidQty90d");
    const flags = [];
    if (!service) {
      if (g[P.minQty] != null && stockQty < g[P.minQty]) flags.push("belowMin");
      if (stockQty > 0 && !paid90) flags.push("noPaidSale90d");
      if (status === "ok" && paidCost > s.revenue) flags.push("soldBelowCost");
      if (status === "missing" || status === "partial") flags.push("costIncomplete");
      if (stockQty < 0) flags.push("negativeStock");
      if (status && status !== "ok") costIssues.push([id, paidQty, q3(s.paidNoCost), pct(paidQty - s.paidNoCost, paidQty), status]);
      else if (stockQty > 0 && !k.value) costIssues.push([id, paidQty, 0, 100, "stockWithoutCost"]);
    }
    sold.push([id, g[P.code], g[P.name], g[P.group], g[P.kind], g[P.retailPrice], ...stockCols, lastBuy, lastBuyPrice,
      paidQty, q3(s.zero), round2(s.revenue), paidCost, service ? null : round2(s.zeroCost), margin,
      stat(id, "paidQty30d"), paid90, stat(id, "paidQty365d"), lastPaid,
      !service && paid90 > 0 ? Math.round(stockQty / (paid90 / 90)) : null, flags.join(",") || null]);
  }
  // индексите на колоните (вижте таблиците products и unsoldProducts по-долу)
  const SP = { kind: 4, qty: 6, value: 9, lastBuy: 10, paidQty: 12, revenue: 14, paidCost: 15, lastPaid: 21 };
  const SU = { qty: 5, value: 8, lastPaid: 9, lastBuy: 10 };
  sold.sort((a, b) => b[SP.revenue] - a[SP.revenue] || a[0] - b[0]);
  unsold.sort((a, b) => (b[SU.value] || 0) - (a[SU.value] || 0) || a[0] - b[0]);

  // ---- залежала стока (физическа, с наличност): всеки артикул в точно една група (STOCK_GROUPS), без двойно отчитане
  // [id, количество, 0, стойност, последна платена продажба, последна доставка]
  const physical = [...sold.filter((p) => p[SP.kind] === "goods").map((p) => [p[0], p[SP.qty], 0, p[SP.value], p[SP.lastPaid], p[SP.lastBuy]]),
    ...unsold.filter((p) => p[SU.qty] != null).map((p) => [p[0], p[SU.qty], 0, p[SU.value], p[SU.lastPaid], p[SU.lastBuy]])]
    .filter((p) => p[1] > 0);
  const stockGroup = ([, , , , paid, buy]) => {
    if (buy && daysSince(buy) < RECENT_DELIVERY && (!paid || paid < buy)) return 0;
    if (!paid) return 1;
    const d = daysSince(paid);
    return d >= 365 ? 2 : d >= 180 ? 3 : d >= 90 ? 4 : d >= 30 ? 5 : 6;
  };
  const byGroup = STOCK_GROUPS.map(() => []);
  for (const p of physical) byGroup[stockGroup(p)].push(p);
  const deadRow = (label, list) => [label, list.length, q3(list.reduce((a, p) => a + p[1] + p[2], 0)), round2(list.reduce((a, p) => a + (p[3] || 0), 0))];
  const dead = [...STOCK_GROUPS.map(([k], i) => deadRow(k, byGroup[i])), deadRow("total", physical)];

  // ---- групи и доставчици
  const groupName = new Map(r.registries.groups.rows.map((g) => [g[0], g[2]]));
  const groups = new Map();
  for (const p of sold) {
    const a = acc(groups, p[3]); a.revenue += p[SP.revenue]; a.qty += p[SP.paidQty];
    if (p[SP.paidCost] != null) { a.cost += p[SP.paidCost]; a.costKnown = true; }
    a.value += p[SP.value] || 0; a.products = (a.products || 0) + 1;
  }
  for (const p of unsold) { const a = acc(groups, p[3]); a.value += p[SU.value] || 0; a.unsold = (a.unsold || 0) + 1; }
  const groupRows = [...groups].map(([id, a]) => [id, groupName.get(id) ?? null, a.products || 0, a.unsold || 0, q3(a.qty), round2(a.revenue),
    a.costKnown ? round2(a.cost) : null, round2(a.value)]).sort((a, b) => b[5] - a[5]);
  const supName = new Map(r.registries.suppliers.rows.map((s) => [s[0], s[2]]));
  const supplierRows = [...bySupplier].map(([id, a]) => [id, supName.get(id) ?? null, a.products.size, q3(a.qty), round2(a.value)])
    .sort((a, b) => b[4] - a[4]);

  // ---- продажби по месеци (Microinvest) и предходните месеци
  const months = [...new Set([...month.keys(), ...services.keys()])].sort().map((m) => {
    const g = month.get(m) || acc(new Map(), 0), sv = services.get(m) || { qty: 0, revenue: 0 };
    const paidCost = g.costKnown ? round2(g.cost - g.zeroCost) : null;
    return [m, round2(g.revenue + sv.revenue), round2(g.revenue), round2(sv.revenue), q3(g.qty - g.zero), q3(g.zero), paidCost, round2(g.zeroCost),
      paidCost == null ? null : round2(g.revenue - paidCost), q3(g.paidNoCost), round2(boughtMonth.get(m)?.value || 0)];
  });
  const O = idx(r.salesByProduct.olderByGroup), older = new Map();
  for (const x of r.salesByProduct.olderByGroup.rows) {
    const a = acc(older, x[O.month]); a.revenue += x[O.revenue]; a.zero += x[O.giftQty];
    if (x[O.cost] != null) { a.cost += x[O.cost]; a.costKnown = true; }
  }
  for (const x of r.salesByProduct.services.rows) if (x[S.month] < from) acc(older, x[S.month]).value += x[S.revenue];
  const olderRows = [...older].sort(([a], [b]) => (a < b ? -1 : 1)).map(([m, a]) => [m, round2(a.revenue + a.value), round2(a.revenue), round2(a.value),
    a.costKnown ? round2(a.cost) : null, q3(a.zero)]);

  // ---- доставки в Microinvest и покупки за препродажба в PayrollReport (различен обхват — не се изравняват)
  const FM = idx(finance.months);
  const deliveries = finance.months.rows.map((x) => [x[FM.store], x[FM.month], round2(boughtMonth.get(x[FM.month])?.value || 0), x[FM.resalePurchases]]);

  // ---- корекции в Microinvest по месеци
  const C = idx(r.salesCorrections), corr = new Map();
  for (const x of r.salesCorrections.rows) {
    const a = corr.get(x[C.date].slice(0, 7)) || corr.set(x[C.date].slice(0, 7), { rows: 0, diff: 0, reclass: 0 }).get(x[C.date].slice(0, 7));
    if (x[C.kind] === "reclassification") a.reclass++; else { a.rows++; a.diff += x[C.diff]; }
  }

  // ---- сверка с пълния файл (същите данни, другояче обобщени)
  const latestStock = round2(r.inventory.totals.rows.reduce((a, x) => a + x[r.inventory.totals.cols.indexOf("costValue")], 0));
  const summaryStock = round2([...stock.values()].reduce((a, k) => a + k.value, 0));
  const latestSales = round2(r.salesByProduct.monthly.rows.reduce((a, x) => a + x[M.revenue], 0)
    + r.salesByProduct.services.rows.filter((x) => x[S.month] >= from).reduce((a, x) => a + x[S.revenue], 0));
  const summarySales = round2(months.reduce((a, x) => a + x[1], 0));
  const appMonths = (r.allStores || r.stores[0]).months;
  const latestApp = round2(appMonths.reduce((a, m) => a + m.revenue.total, 0));
  const summaryApp = round2(finance.months.rows.reduce((a, x) => a + x[FM.revenue], 0));
  const cross = [
    ["revenueApp", latestApp, summaryApp], ["salesByProduct", latestSales, summarySales], ["stockCostValue", latestStock, summaryStock],
    ["products", r.registries.products.rows.length, sold.length + unsold.length],
  ].map(([c, a, b]) => [c, Math.abs(a - b) < 0.005, a, b, round2(b - a)]);

  return {
    schemaVersion: r.schemaVersion,
    snapshotId: r.snapshotId,
    reportState: r.reportState,
    deprecated: "Временен файл за обратна съвместимост — ще бъде премахнат. Използвайте crazyphone_finance.json (финанси) и crazyphone_products.json (артикули).",
    about: "Кратка версия на crazyphone_latest.json — същата снимка на данните (snapshotId), обобщена за ежедневни и месечни анализи. "
      + "Подробностите по дни, обекти и месеци за всеки артикул са в пълния файл. Статусът на последното обновяване: crazyphone_status.json.",
    files: { finance: "crazyphone_finance.json", products: "crazyphone_products.json", latest: "crazyphone_latest.json", status: "crazyphone_status.json" },
    generatedAt: r.generatedAt, timeZone: r.timeZone, period: r.period, currency: r.currency, vatIncluded: r.vatIncluded,
    freshness: { stale: r.freshness.stale, lastSuccessfulMicroinvestFetch: r.freshness.lastSuccessfulMicroinvestFetch,
      lastSuccessfulDbConnection: r.freshness.lastSuccessfulDbConnection ?? null },
    validationStatus: { status: r.validationStatus.status, ...(r.validationStatus.failedChecks ? { failedChecks: r.validationStatus.failedChecks } : {}) },
    reconciliation: table(["check", "ok", "detail"], r.validationStatus.checks.map((c) => [c.check, c.ok, c.ok ? null : c.detail])),
    crossFileCheck: table(["check", "ok", "latest", "summary", "diff"], cross),
    dataCoverage: { period: r.period, salesByProductMonthly: r.dataCoverage["salesByProduct.monthly"], previousMonths: r.dataCoverage["salesByProduct.olderByGroup"],
      financeDaily: "последните 30 дни", productStats: "цялата история до period.to" },
    scope: r.scope,
    notes: { ...r.notes, finance: FINANCE_MEANING },
    fields: {
      tables: "{ cols, rows } — всеки ред е масив в реда на cols. null = неизвестно или неприложимо (не е 0). Id-тата са стабилни: store/column — от PayrollReport, "
        + "product/group/obj/supplier — от Microinvest (както в пълния файл).",
      sales: "Продажбите от Microinvest по месеци: revenue = goodsRevenue + servicesRevenue; paidQty — с положителна цена, zeroQty — на цена 0 (подаръци или изписване); "
        + "paidCost — себестойност на продадените с положителна цена (средна доставна цена при продажбата), zeroCost — на нулевите; grossMarginPaid = goodsRevenue − paidCost "
        + "(НЕ е печалба); paidQtyWithoutCost — без доставна цена (тогава paidCost е непълен); purchases — доставки в Microinvest.",
      products: "Артикулите с продажби (с положителна или нулева цена) за периода, по оборот. stockQty — цялата наличност; stockStore — в обектите-магазини, stockWarehouse — в останалите обекти "
        + "(null, ако свързването магазин — обект не е потвърдено: scope.storeLinking); stockValue — по средна складова цена (средна цена = stockValue / stockQty); lastPurchaseDate/Price — последната доставка; paidQty/zeroQty/revenue/paidCost/zeroCost — "
        + "за периода; marginPct — само при пълна себестойност; paidQty30d/90d/365d и lastPaidSaleDate — по продажбите с положителна цена (цялата история); "
        + "daysOfCover — за колко дни стига наличността при платените продажби от последните 90 дни.",
      flags: "belowMin — наличност < minQty; noPaidSale90d — има наличност, няма продажба с положителна цена за 90 дни; soldBelowCost — продадено под себестойност "
        + "(възможна реална продажба на загуба, не непременно грешка); costIncomplete — продажби без доставна цена (вижте costIssues); negativeStock.",
      unsoldProducts: "Артикулите без нито една продажба за периода (не се повтарят в products). products + unsoldProducts = всички артикули. "
        + "Услугите тук са с наличност null.",
      minMax: "Само артикулите със зададени minQty/normalQty в Microinvest. belowMin 1 = наличност < minQty. normalQty НЕ е максимум. Без автоматични поръчки.",
      returns: "Върнати от клиенти за 365 дни (количество и сума). Не са извадени от revenue — оборот след връщания = revenue − returnedAmount365d за съответния период.",
      costIssues: "Артикули с ненадеждна себестойност: missing/partial — продажби с положителна цена без доставна цена (costCoveragePct — % от количеството с цена); "
        + "stockWithoutCost — наличност със стойност 0. costMethod: средна доставна цена към момента на продажбата (Microinvest).",
      deadStock: "Физическата стока с наличност, разделена на групи без припокриване — всеки артикул е в точно една група, сборът е в total "
        + "(= physicalStockCostValue): " + STOCK_GROUPS.map(([k, t]) => `${k} — ${t}`).join("; ") + ". Проверява се в този ред. "
        + "Историята е от inventory.historyStart — по-стари продажби не са известни, затова „без продажба в наличната история“ НЕ значи „никога не е продаван“. "
        + "Дните са по продажбите с положителна цена; не е възраст на наличността (няма партиди).",
      revenueReconciliation: "Разликата между приходите в приложението и продажбите в Microinvest, по източници (вижте note в таблицата). Не е изравнена.",
      groups: "По групи за периода: products — с продажби, unsold — без продажби; stockValue — по средна складова цена.",
      previousMonths: "Предходните месеци преди периода — само суми.",
      salesCorrections: "Разлики между Microinvest и продажбите, запазени в приложението, по месеци (подробно — в пълния файл). rows/diff — финансовите корекции; "
        + "reclassificationRows — прекласифициране между групи (без промяна на приходите по ден и колона). Чакат потвърждение; finance е със старите стойности.",
      crossFileCheck: "Сверка с пълния файл от същата снимка: latest — сумата там, summary — тук.",
    },
    totals: { products: sold.length + unsold.length, soldInPeriod: sold.length, unsoldInPeriod: unsold.length,
      stockCostValue: summaryStock, physicalStockCostValue: round2(physical.reduce((a, p) => a + (p[3] || 0), 0)),
      belowMin: minMax.filter((x) => x[4]).length, costIssues: costIssues.length },
    dataQuality: r.dataQuality,
    finance: { ...finance, deliveriesVsResalePurchases: table(["store", "month", "microinvestDeliveries", "resalePurchasesRecorded"], deliveries) },
    sales: table(["month", "revenue", "goodsRevenue", "servicesRevenue", "paidQty", "zeroQty", "paidCost", "zeroCost", "grossMarginPaid", "paidQtyWithoutCost", "purchases"], months),
    previousMonths: table(["month", "revenue", "goodsRevenue", "servicesRevenue", "cost", "zeroQty"], olderRows),
    salesCorrections: { count: r.salesCorrections.count, total: r.salesCorrections.total, reclassifications: r.salesCorrections.reclassifications,
      byMonth: table(["month", "rows", "diff", "reclassificationRows"], [...corr].sort(([a], [b]) => (a < b ? -1 : 1)).map(([m, a]) => [m, a.rows, round2(a.diff), a.reclass])) },
    revenueReconciliation: r.revenueReconciliation,
    inventory: { totals: r.inventory.totals, historyStart: r.dataCoverage.productStats?.from ?? null,
      deadStock: table(["group", "products", "qty", "costValue"], dead) },
    groups: table(["id", "name", "products", "unsold", "paidQty", "revenue", "paidCost", "stockValue"], groupRows),
    suppliers: table(["id", "name", "products", "qty", "value"], supplierRows),
    products: table(["id", "code", "name", "group", "kind", "price", "stockQty", "stockStore", "stockWarehouse", "stockValue", "lastPurchaseDate", "lastPurchasePrice",
      "paidQty", "zeroQty", "revenue", "paidCost", "zeroCost", "marginPct", "paidQty30d", "paidQty90d", "paidQty365d", "lastPaidSaleDate", "daysOfCover", "flags"], sold),
    unsoldProducts: table(["id", "code", "name", "group", "price", "stockQty", "stockStore", "stockWarehouse", "stockValue", "lastPaidSaleDate", "lastPurchaseDate"], unsold),
    minMax: table(["product", "minQty", "normalQty", "stock", "belowMin"], minMax),
    returns: table(["product", "returnedQty365d", "returnedAmount365d"], returns),
    costIssues: table(["product", "paidQty", "paidQtyWithoutCost", "costCoveragePct", "issue"], costIssues),
    warnings: r.warnings,
  };
}

module.exports = { buildSummary };
