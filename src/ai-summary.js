// AI отчет — кратък файл (crazyphone_summary.json): по-малко токени за LLM, същите данни, обобщени.
// Строи се от пълния отчет (без нови заявки към базата) и се записва заедно с него:
// - месеците: оборот (стоки и услуги), себестойност, брутен марж на стоките, доставки, разходи по тип;
// - всички артикули — по един ред: продаваните с наличност, продажби, марж, покритие в дни и флагове,
//   а непродаваните за периода — отделно, само с наличността;
// - групите и доставчиците — сумите за периода.
const { round2 } = require("./util");

const q3 = (n) => Math.round(Number(n || 0) * 1000) / 1000;
const pct = (rev, cost) => (rev > 0 && cost != null ? Math.round(((rev - cost) / rev) * 1000) / 10 : null);
const table = (cols, rows) => ({ cols, rows });
const idx = (t) => Object.fromEntries(t.cols.map((c, i) => [c, i]));

// Сумира по ключ; cost остава null, ако за ключа няма нито една известна себестойност
function acc(map, key) {
  let x = map.get(key);
  if (!x) map.set(key, (x = { qty: 0, revenue: 0, cost: null, gift: 0, noCost: 0, value: 0 }));
  return x;
}
const addCost = (x, c) => { if (c != null) x.cost = (x.cost || 0) + c; };

function buildSummary(r) {
  const base = {
    schemaVersion: r.schemaVersion,
    about: "Кратка версия на crazyphone_latest.json (същите данни, обобщени): месеците, всички артикули по един ред, групите и доставчиците. "
      + "Подробностите по дни, обекти и месеци за всеки артикул са в пълния файл.",
    fullFile: "crazyphone_latest.json",
    generatedAt: r.generatedAt, timeZone: r.timeZone, period: r.period, currency: r.currency, vatIncluded: r.vatIncluded,
    freshness: { stale: r.freshness.stale, lastSuccessfulMicroinvestFetch: r.freshness.lastSuccessfulMicroinvestFetch,
      ...(r.freshness.microinvestRefreshError ? { microinvestRefreshError: r.freshness.microinvestRefreshError } : {}) },
    validationStatus: { status: r.validationStatus.status, ...(r.validationStatus.failedChecks ? { failedChecks: r.validationStatus.failedChecks } : {}) },
  };
  const storeMonths = (r.allStores || r.stores[0] || { months: [] }).months;
  if (!r.salesByProduct) {
    return { ...base, months: storeMonths.map((m) => ({ month: m.month, revenue: m.revenue.total, expenses: m.expenses.byType })),
      note: "Данните по артикули липсват (вижте warnings).", warnings: r.warnings };
  }

  const P = idx(r.registries.products), M = idx(r.salesByProduct.monthly), S = idx(r.salesByProduct.services);
  const D = idx(r.salesByProduct.daily), B = idx(r.purchases.byProduct), I = idx(r.inventory.byProduct);

  // ---- по артикул и по месец
  const prod = new Map(), month = new Map(), recent = new Map(), stock = new Map(), bought = new Map(), lastMonth = new Map();
  const bySupplier = new Map();
  for (const x of r.salesByProduct.monthly.rows) {
    const p = acc(prod, x[M.product]), m = acc(month, x[M.month]);
    for (const a of [p, m]) { a.qty += x[M.qty]; a.revenue += x[M.revenue]; addCost(a, x[M.cost]); a.gift += x[M.giftQty]; a.noCost += x[M.qtyWithoutCost]; }
    if (x[M.qty] > 0 && !(lastMonth.get(x[M.product]) >= x[M.month])) lastMonth.set(x[M.product], x[M.month]);
  }
  const services = new Map();
  for (const x of r.salesByProduct.services.rows) {
    if (x[S.month] < r.period.from.slice(0, 7)) continue;
    const p = acc(prod, x[S.product]); p.qty += x[S.qty]; p.revenue += x[S.revenue];
    const s = acc(services, x[S.month]); s.revenue += x[S.revenue];
    if (x[S.qty] > 0 && !(lastMonth.get(x[S.product]) >= x[S.month])) lastMonth.set(x[S.product], x[S.month]);
  }
  for (const x of r.salesByProduct.daily.rows) { const a = acc(recent, x[D.product]); a.qty += x[D.qty]; a.revenue += x[D.revenue]; }
  for (const x of r.inventory.byProduct.rows) { const a = acc(stock, x[I.product]); a.qty += x[I.qty]; a.value += x[I.costValue]; }
  const purchasesByMonth = new Map();
  for (const x of r.purchases.byProduct.rows) {
    const a = acc(bought, x[B.product]); a.qty += x[B.qty]; a.value += x[B.value];
    acc(purchasesByMonth, x[B.month]).value += x[B.value];
    const s = acc(bySupplier, x[B.supplier]); s.qty += x[B.qty]; s.value += x[B.value];
    (s.products ||= new Set()).add(x[B.product]);
  }

  // ---- артикулите: всички от справочника, подредени по оборот
  const all = r.registries.products.rows.map((g) => {
    const id = g[P.id], kind = g[P.kind], s = prod.get(id), d = recent.get(id), st = stock.get(id), b = bought.get(id);
    const service = kind === "service";
    const stockQty = service ? null : q3(st?.qty || 0);
    const qty90 = q3(d?.qty || 0);
    const cost = s && s.cost != null ? round2(s.cost) : null;
    const flags = [];
    if (!service) {
      if (g[P.minQty] != null && stockQty <= g[P.minQty] && qty90 > 0) flags.push("reorder");
      if (stockQty > 0 && !qty90) flags.push("noSales90d");
      if (s?.noCost) flags.push("noCost");
      if (stockQty < 0) flags.push("negativeStock");
    }
    return [id, g[P.code], g[P.name], g[P.group], kind, g[P.retailPrice], stockQty, service ? null : round2(st?.value || 0),
      q3(s?.qty || 0), round2(s?.revenue || 0), service ? null : cost, service || s?.noCost ? null : pct(s?.revenue || 0, cost),
      qty90, lastMonth.get(id) ?? null, service ? null : q3(b?.qty || 0),
      !service && qty90 > 0 ? Math.round(stockQty / (qty90 / 90)) : null, g[P.minQty], flags.join(",") || null];
  }).sort((a, b) => b[9] - a[9] || a[0] - b[0]);
  // Без продажби за периода (стока на склад) — отделно, с по-къси редове
  const rows = all.filter((p) => p[8] || p[9]);
  const unsold = all.filter((p) => !(p[8] || p[9])).sort((a, b) => (b[7] || 0) - (a[7] || 0) || a[0] - b[0])
    .map((p) => [p[0], p[1], p[2], p[3], p[5], p[6], p[7], p[14]]);

  // ---- групи
  const groupName = new Map(r.registries.groups.rows.map((g) => [g[0], g[2]]));
  const groups = new Map();
  for (const p of all) {
    const a = acc(groups, p[3]);
    a.revenue += p[9]; addCost(a, p[10]); a.value += p[7] || 0; a.products = (a.products || 0) + 1;
  }
  const groupRows = [...groups].map(([id, a]) => [id, groupName.get(id) ?? null, a.products, round2(a.revenue), a.cost == null ? null : round2(a.cost),
    pct(a.revenue, a.cost), round2(a.value)]).sort((a, b) => b[3] - a[3]);

  // ---- доставчици
  const supName = new Map(r.registries.suppliers.rows.map((s) => [s[0], s[2]]));
  const supplierRows = [...bySupplier].map(([id, a]) => [id, supName.get(id) ?? null, a.products.size, q3(a.qty), round2(a.value)])
    .sort((a, b) => b[4] - a[4]);

  // ---- месеците: периодът (по артикули) и предходните месеци (по групи)
  const exp = new Map(storeMonths.map((m) => [m.month, m.expenses.byType]));
  const monthRows = [...month.keys(), ...services.keys()].filter((v, i, a) => a.indexOf(v) === i).sort().map((m) => {
    const g = month.get(m) || { revenue: 0, cost: null, gift: 0 }, sv = services.get(m)?.revenue || 0;
    const e = exp.get(m) || {};
    return [m, round2(g.revenue + sv), round2(g.revenue), round2(sv), g.cost == null ? null : round2(g.cost),
      g.cost == null ? null : round2(g.revenue - g.cost), q3(g.gift), round2(purchasesByMonth.get(m)?.value || 0),
      e.operatingExpenses ?? null, e.otherExpenses ?? null, e.unclassified ?? null];
  });
  const O = idx(r.salesByProduct.olderByGroup), older = new Map();
  for (const x of r.salesByProduct.olderByGroup.rows) {
    const a = acc(older, x[O.month]); a.revenue += x[O.revenue]; addCost(a, x[O.cost]);
  }
  for (const x of r.salesByProduct.services.rows) {
    if (x[S.month] < r.period.from.slice(0, 7)) { const a = acc(older, x[S.month]); a.services = (a.services || 0) + x[S.revenue]; }
  }
  const olderRows = [...older].sort(([a], [b]) => (a < b ? -1 : 1)).map(([m, a]) => [m, round2(a.revenue + (a.services || 0)), round2(a.revenue), round2(a.services || 0),
    a.cost == null ? null : round2(a.cost)]);

  const flagCount = (f) => rows.filter((p) => p[17]?.split(",").includes(f)).length;
  return {
    ...base,
    meaning: {
      goodsRevenue: "Оборот от стоки по продажни цени (с ДДС). НЕ е печалба.",
      cost: "Себестойност на продадените стоки по средна доставна цена; null = няма доставна цена.",
      grossMargin: "Оборот от стоки минус себестойността им. НЕ е чиста печалба — не са извадени разходите (заплати, наем, сметки).",
      services: "Услугите (Сервиз, Прима, За Кафе…) — без себестойност и марж.",
      purchases: "Доставки на стока по доставна цена — инвестиция в наличност, не разход за периода.",
      expenses: "Разходи, въведени ръчно в PayrollReport, по типа на колоната (покупките за препродажба не са тук — те са в purchases).",
      giftQty: "Продажби на цена 0: подаръци към покупка или изписване на стока.",
    },
    fields: {
      tables: "{ cols, rows } — всеки ред е масив в реда на cols. null = неизвестно (не е 0).",
      products: "Артикулите с продажби за периода, подредени по оборот. stock/stockValue — наличност сега във всички обекти "
        + "(по доставна цена); qty/revenue/cost/marginPct — за периода; qty90d — за последните 90 дни; lastSaleMonth — последният месец с продажба в периода; "
        + "purchasedQty — доставено за периода; daysOfCover — за колко дни стига наличността при продажбите от последните 90 дни; minQty — минимално количество от Microinvest.",
      unsoldProducts: "Артикулите без нито една продажба за периода (наличност или доставки), подредени по стойност на наличността (по доставна цена). "
        + "products + unsoldProducts = всички артикули.",
      flags: "reorder — наличност ≤ minQty и има продажби за 90 дни; noSales90d — има наличност, но няма продажби за 90 дни; "
        + "noCost — продажби без доставна цена (маржът е null); negativeStock — отрицателна наличност.",
      previousMonths: "Предходните месеци преди периода — само суми (по групи в пълния файл).",
    },
    totals: { products: all.length, soldInPeriod: rows.length, unsoldInPeriod: unsold.length, reorder: flagCount("reorder"),
      noSales90d: flagCount("noSales90d"), noCost: flagCount("noCost"), stockValue: round2(all.reduce((a, p) => a + (p[7] || 0), 0)),
      unsoldStockValue: round2(unsold.reduce((a, p) => a + (p[6] || 0), 0)) },
    months: table(["month", "revenue", "goodsRevenue", "servicesRevenue", "cost", "grossMargin", "giftQty", "purchases",
      "operatingExpenses", "otherExpenses", "unclassifiedExpenses"], monthRows),
    previousMonths: table(["month", "revenue", "goodsRevenue", "servicesRevenue", "cost"], olderRows),
    groups: table(["id", "name", "products", "revenue", "cost", "marginPct", "stockValue"], groupRows),
    suppliers: table(["id", "name", "products", "qty", "value"], supplierRows),
    products: table(["id", "code", "name", "group", "kind", "price", "stock", "stockValue", "qty", "revenue", "cost", "marginPct",
      "qty90d", "lastSaleMonth", "purchasedQty", "daysOfCover", "minQty", "flags"], rows),
    unsoldProducts: table(["id", "code", "name", "group", "price", "stock", "stockValue", "purchasedQty"], unsold),
    warnings: r.warnings,
  };
}

module.exports = { buildSummary };
