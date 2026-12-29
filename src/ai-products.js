// AI отчет v2, етап 1: артикули, наличности, продажби и доставки по артикул от Microinvest (само четене).
//
// Таблиците са компактни — { cols: [...], rows: [[...], ...] } — а артикулите, групите, обектите и
// доставчиците са в справочници (registries); в таблиците са само с id.
// - последните AI_EXPORT_MONTHS месеца (периодът на отчета): по артикул;
// - още толкова месеца преди това: само по групи (услугите — винаги по артикул, те са малко);
// - последните 90 дни: по дни и артикул.
// Услугите (вид артикул 3: Сервиз, Прима, За Кафе…) са отделно и без себестойност и марж.
// Продажбите на цена 0 (подаръци) само се отчитат (giftQty). Поръчките (вид 19) и ревизиите (вид 4)
// са само брой документи. Неизвестна стойност е null, не 0.
const { fmt, parse, round2 } = require("./util");
const { data } = require("./data");
const { source, fromDb, catalog, columnForGroup } = require("./microinvest");
const { AI_EXPORT_MONTHS } = require("./config");

const DAILY_DAYS = 90;
const SERVICE_TYPES = new Set([3]);
const OP = { DELIVERY: 1, SALE: 2, REVISION: 4, TRANSFER_IN: 7, TRANSFER_OUT: 8, ORDER: 19, RETURN: 34 };
const KNOWN_OPS = new Set(Object.values(OP));

const q3 = (n) => Math.round(Number(n || 0) * 1000) / 1000;
const m2 = (n) => round2(Number(n || 0));
const table = (cols, rows) => ({ cols, rows });
const byKeys = (...ks) => (a, b) => { for (const k of ks) { if (a[k] < b[k]) return -1; if (a[k] > b[k]) return 1; } return 0; };

// Периодите: recent — по артикул, older — по групи, daily — по дни
function windows({ from, to }) {
  const f = parse(from), t = parse(to);
  return {
    from, to,
    olderFrom: fmt(new Date(f.getFullYear(), f.getMonth() - AI_EXPORT_MONTHS, 1)),
    olderTo: fmt(new Date(f.getFullYear(), f.getMonth(), 0)),
    dailyFrom: fmt(new Date(t.getFullYear(), t.getMonth(), t.getDate() - (DAILY_DAYS - 1))),
  };
}

// Сумира редове по ключ; sum — полетата за сумиране
function group(rows, keyFn, init, sum) {
  const out = new Map();
  for (const r of rows) {
    const k = keyFn(r);
    let x = out.get(k);
    if (!x) out.set(k, (x = { ...init(r), ...Object.fromEntries(sum.map((f) => [f, 0])) }));
    for (const f of sum) x[f] += Number(r[f] || 0);
  }
  return [...out.values()];
}

// Себестойност: null, ако за цялото количество няма доставна цена (неизвестна, а не 0)
const costOrNull = (cost, qtty, noCostQtty) => (qtty > 0 && noCostQtty >= qtty ? null : m2(cost));

// Сборът на продажбите по артикули = продажбите по групи от същото изтегляне (по месец и обект).
// И двете са несъкратени суми от едни и същи редове в Microinvest — допуска се само грешка от плаваща запетая.
// (Разликите между Microinvest и запазените в приложението продажби са в salesCorrections.)
function checkSales(monthly, w, freshRows) {
  const types = data.settings.operationTypes || [];
  if (!(types.length === 1 && types[0] === OP.SALE)) {
    return { check: "salesByProductEqualsSalesByGroup", ok: false, detail: `Приходите в приложението са от видове операции ${types.join(", ")}, а по артикул — само продажби (2); не са сравними.` };
  }
  const key = (m, o) => `${m}|${o ?? "none"}`, a = new Map(), b = new Map();
  const from = w.from.slice(0, 7);
  for (const r of monthly) if (r.period >= from) a.set(key(r.period, r.objectId), (a.get(key(r.period, r.objectId)) || 0) + Number(r.amount || 0));
  for (const r of freshRows) { const k = key(r.day.slice(0, 7), r.objectId); b.set(k, (b.get(k) || 0) + Number(r.amount || 0)); }
  const diffs = [];
  let maxAbs = 0;
  for (const k of new Set([...a.keys(), ...b.keys()])) {
    const d = (a.get(k) || 0) - (b.get(k) || 0);
    maxAbs = Math.max(maxAbs, Math.abs(d));
    if (Math.abs(d) >= 0.005) { const [month, obj] = k.split("|"); diffs.push({ month, obj, byProduct: m2(a.get(k)), byGroup: m2(b.get(k)), diff: m2(d) }); }
  }
  return {
    check: "salesByProductEqualsSalesByGroup", ok: !diffs.length, maxDiff: round2(maxAbs),
    detail: diffs.length ? "Сборът на продажбите по артикули не съвпада с продажбите по групи от същото изтегляне."
      : "Сборът на продажбите по артикули съвпада до цент с продажбите по групи за всеки месец и обект.",
    ...(diffs.length ? { diffs } : {}),
  };
}

// opts.redact — за имената на доставчиците; user — за историята
// freshRows — продажбите по ден, обект и група от същото изтегляне (sales-corrections.js)
async function productSections(user, period, { redact, freshRows }) {
  const w = windows(period);
  const load = (what, meta, fn) => fromDb(what, user, { trigger: user ? "manual" : "auto", ...meta }, async () => {
    const r = await fn();
    return [r, { rows: r.length }];
  });
  const started = new Date();
  const goods = await load("ai-goods", { from: w.olderFrom }, () => source.goods(w.olderFrom));
  const stock = await load("ai-stock", {}, () => source.stock());
  const monthly = await load("ai-sales", { from: w.olderFrom, to: w.to }, () => source.productSales(w.olderFrom, w.to, "month"));
  const daily = await load("ai-sales-daily", { from: w.dailyFrom, to: w.to }, () => source.productSales(w.dailyFrom, w.to, "day"));
  const moves = await load("ai-moves", { from: w.olderFrom, to: w.to }, () => source.productMoves(w.olderFrom, w.to));
  const docs = await load("ai-documents", { from: w.olderFrom, to: w.to }, () => source.docCounts(w.olderFrom, w.to));
  const suppliers = await load("ai-suppliers", { from: w.olderFrom }, () => source.suppliers(w.olderFrom));
  const stats = await load("ai-product-stats", { to: w.to }, () => source.productStats(w.to));
  const [historyStart] = await load("ai-history-start", {}, async () => [await source.historyStart()]);
  const duplicates = await load("ai-duplicates", { from: w.from, to: w.to }, () => source.possibleDuplicates(w.from, w.to));

  const goodsById = new Map(goods.map((g) => [Number(g.id), g]));
  const isService = (id) => SERVICE_TYPES.has(Number(goodsById.get(Number(id))?.type));
  const groupOf = (id) => goodsById.get(Number(id))?.groupId ?? null;
  const used = { products: new Set(), groups: new Set(), objects: new Set(), suppliers: new Set() };
  const useP = (id) => { used.products.add(Number(id)); return Number(id); };
  const useO = (id) => { used.objects.add(id == null ? null : Number(id)); return id == null ? null : Number(id); };
  const useG = (id) => { used.groups.add(id == null ? null : Number(id)); return id == null ? null : Number(id); };
  const recent = (r) => r.period >= w.from.slice(0, 7);

  // ---- Продажби
  const goodsSales = monthly.filter((r) => !isService(r.goodId));
  const salesMonthly = goodsSales.filter(recent).sort(byKeys("period", "objectId", "goodId"))
    .map((r) => [r.period, useO(r.objectId), useP(r.goodId), q3(r.qtty), m2(r.amount), costOrNull(r.cost, r.qtty, r.noCostQtty), q3(r.freeQtty), q3(r.noCostQtty),
      m2(r.zeroCost), q3(r.paidNoCostQtty)]);
  const salesOlder = group(goodsSales.filter((r) => !recent(r)), (r) => `${r.period}|${r.objectId}|${groupOf(r.goodId)}`,
    (r) => ({ period: r.period, objectId: r.objectId, groupId: groupOf(r.goodId) }), ["qtty", "amount", "cost", "freeQtty", "noCostQtty"])
    .sort(byKeys("period", "objectId", "groupId"))
    .map((r) => [r.period, useO(r.objectId), useG(r.groupId), q3(r.qtty), m2(r.amount), costOrNull(r.cost, r.qtty, r.noCostQtty), q3(r.freeQtty)]);
  const services = monthly.filter((r) => isService(r.goodId)).sort(byKeys("period", "objectId", "goodId"))
    .map((r) => [r.period, useO(r.objectId), useP(r.goodId), q3(r.qtty), m2(r.amount)]);
  const salesDaily = [...daily].sort(byKeys("period", "objectId", "goodId"))
    .map((r) => [r.period, useO(r.objectId), useP(r.goodId), q3(r.qtty), m2(r.amount)]);

  // ---- Доставки, трансфери, връщания
  const deliveries = moves.filter((r) => Number(r.operType) === OP.DELIVERY);
  const purchases = deliveries.filter(recent).sort(byKeys("period", "objectId", "goodId", "partnerId"))
    .map((r) => { used.suppliers.add(Number(r.partnerId)); return [r.period, useO(r.objectId), useP(r.goodId), Number(r.partnerId), q3(r.qtty), m2(r.value)]; });
  const purchasesOlder = group(deliveries.filter((r) => !recent(r)), (r) => `${r.period}|${r.objectId}|${groupOf(r.goodId)}`,
    (r) => ({ period: r.period, objectId: r.objectId, groupId: groupOf(r.goodId) }), ["qtty", "value"])
    .sort(byKeys("period", "objectId", "groupId"))
    .map((r) => [r.period, useO(r.objectId), useG(r.groupId), q3(r.qtty), m2(r.value)]);
  const transfers = group(moves.filter((r) => [OP.TRANSFER_IN, OP.TRANSFER_OUT].includes(Number(r.operType))),
    (r) => `${r.period}|${r.objectId}|${r.goodId}`, (r) => ({ period: r.period, objectId: r.objectId, goodId: r.goodId }), [])
    .map((x) => {
      const rows = moves.filter((r) => r.period === x.period && r.objectId === x.objectId && r.goodId === x.goodId);
      const sum = (t, f) => rows.filter((r) => Number(r.operType) === t).reduce((a, r) => a + Number(r[f] || 0), 0);
      return { ...x, qIn: sum(OP.TRANSFER_IN, "qtty"), qOut: sum(OP.TRANSFER_OUT, "qtty"), vIn: sum(OP.TRANSFER_IN, "value"), vOut: sum(OP.TRANSFER_OUT, "value") };
    })
    .sort(byKeys("period", "objectId", "goodId"))
    .map((r) => [r.period, useO(r.objectId), useP(r.goodId), q3(r.qIn), q3(r.qOut), m2(r.vIn), m2(r.vOut)]);
  const returns = moves.filter((r) => Number(r.operType) === OP.RETURN).sort(byKeys("period", "objectId", "goodId"))
    .map((r) => [r.period, useO(r.objectId), useP(r.goodId), q3(r.qtty), m2(r.amount), m2(r.value)]);

  // ---- Документи по месеци
  const docMonths = [...new Set(docs.map((d) => d.period))].sort();
  const docCount = (m, t) => docs.filter((d) => d.period === m && Number(d.operType) === t).reduce((a, d) => a + Number(d.docs || 0), 0);
  const documents = docMonths.map((m) => [m, docCount(m, OP.SALE), docCount(m, OP.DELIVERY), docCount(m, OP.TRANSFER_IN),
    docCount(m, OP.RETURN), docCount(m, OP.REVISION), docCount(m, OP.ORDER)]);
  const unknownOps = [...new Set(docs.map((d) => Number(d.operType)).filter((t) => !KNOWN_OPS.has(t)))].sort((a, b) => a - b);

  // ---- Наличност
  const stockRows = [...stock].sort(byKeys("objectId", "goodId"));
  const inventory = stockRows.map((r) => [useO(r.objectId), useP(r.goodId), q3(r.qtty), m2(r.value)]);
  const kindOf = (id) => (isService(id) ? "service" : "goods");
  // общите суми са от закръглените редове — същото закръгляне като byProduct, за да съвпадат до цент
  const invTotals = group(stockRows.map((r) => ({ ...r, qtty: q3(r.qtty), value: m2(r.value) })), (r) => `${r.objectId}|${kindOf(r.goodId)}`,
    (r) => ({ objectId: r.objectId, kind: kindOf(r.goodId), products: 0, negativeRows: 0 }), ["qtty", "value"]);
  for (const t of invTotals) {
    const rows = stockRows.filter((r) => r.objectId === t.objectId && kindOf(r.goodId) === t.kind);
    t.products = rows.filter((r) => Number(r.qtty) > 0).length;
    t.negativeRows = rows.filter((r) => Number(r.qtty) < 0).length;
  }

  // ---- Показатели по артикул за цялата история (само за артикулите от таблиците)
  const statRows = stats.filter((x) => used.products.has(Number(x.goodId))).sort((a, b) => a.goodId - b.goodId)
    .map((x) => [Number(x.goodId), x.lastSale ?? null, x.lastPaidSale ?? null, q3(x.paid30), q3(x.paid90), q3(x.paid365), q3(x.zero365),
      m2(x.zeroCost365), q3(x.returned365), m2(x.returnedAmount365), x.lastPurchase ?? null,
      x.lastPurchasePrice == null ? null : Math.round(Number(x.lastPurchasePrice) * 10000) / 10000]);
  const dupLines = duplicates.reduce((a, d) => a + Number(d.dupLines || 0), 0);

  // ---- Справочници (само използваните)
  for (const id of used.products) useG(groupOf(id));
  const missingProducts = [...used.products].filter((id) => !goodsById.has(id));
  const products = [...used.products].filter((id) => goodsById.has(id)).sort((a, b) => a - b).map((id) => {
    const g = goodsById.get(id);
    const pos = (v) => (Number(v) > 0 ? q3(v) : null);
    return [id, String(g.code ?? "").trim(), String(g.name ?? "").trim(), g.groupId ?? null, isService(id) ? "service" : "goods",
      Number(g.price) > 0 ? m2(g.price) : null, Number(g.cost) > 0 ? round2(Number(g.cost) * 10000) / 10000 : null,
      pos(g.minQtty), pos(g.normalQtty), !!Number(g.deleted)];
  });
  const colName = (id) => data.revenueColumns.find((c) => c.id === id)?.name ?? id;
  const groups = [...used.groups].filter((id) => id != null).sort((a, b) => a - b).map((id) => {
    const g = catalog.groups.find((x) => Number(x.id) === id);
    return [id, g?.code ?? null, g?.name ?? null, colName(columnForGroup(String(id)))];
  });
  const objects = [...used.objects].filter((id) => id != null).sort((a, b) => a - b).map((id) => {
    const o = catalog.objects.find((x) => Number(x.id) === id);
    const st = data.stores.find((s) => s.objectId != null && Number(s.objectId) === id);
    return [id, o?.name ?? null, st?.name ?? null];
  });
  const supplierRows = suppliers.filter((s) => used.suppliers.has(Number(s.id))).sort((a, b) => a.id - b.id)
    .map((s) => [Number(s.id), String(s.code ?? "").trim(), redact(String(s.name ?? "").trim()).text]);

  // ---- Качество на данните (последните AI_EXPORT_MONTHS месеца, само стоки)
  const rec = goodsSales.filter(recent);
  const sumF = (rows, f) => rows.reduce((a, r) => a + Number(r[f] || 0), 0);
  const noCost = rec.filter((r) => Number(r.noCostQtty) > 0);
  const gifts = rec.filter((r) => Number(r.freeQtty) > 0);
  const dataQuality = {
    period: { from: w.from, to: w.to },
    goodsSoldWithoutCost: { quantity: q3(sumF(noCost, "noCostQtty")), products: new Set(noCost.map((r) => r.goodId)).size,
      note: "Продадени стоки без доставна цена в Microinvest — себестойността и маржът им са непълни (null, когато за целия ред няма цена)." },
    gifts: { quantity: q3(sumF(gifts, "freeQtty")), products: new Set(gifts.map((r) => r.goodId)).size,
      note: "Продажби на цена 0 — подаръци към покупка или изписване на стока (напр. при ревизия); само се отчитат, себестойността им е в cost на реда." },
    negativeStockRows: invTotals.reduce((a, t) => a + t.negativeRows, 0),
    possibleDuplicateLines: dupLines,
    productsMissingFromRegistry: missingProducts.length,
    ...(unknownOps.length ? { unknownOperationTypes: unknownOps } : {}),
  };

  const checks = [
    checkSales(monthly, w, freshRows),
    { check: "possibleDuplicateOperations", ok: true, informational: true, detail: dupLines
      ? `${dupLines} реда в периода са с еднакъв вид, документ, обект, артикул, количество, цени и дата (${duplicates.map((d) => `вид ${d.operType}: ${d.dupLines}`).join(", ")}) — може да са отделни редове в един документ, проверете ги.`
      : "Няма редове с еднакъв вид, документ, обект, артикул, количество, цени и дата." },
    { check: "registryComplete", ok: !missingProducts.length, detail: missingProducts.length
      ? `${missingProducts.length} артикула от таблиците ги няма в справочника (напр. ${missingProducts.slice(0, 5).join(", ")}).`
      : "Всички артикули от таблиците са в справочника." },
    { check: "operationTypesKnown", ok: !unknownOps.length, detail: unknownOps.length
      ? `Документи от непознати видове операции: ${unknownOps.join(", ")} — не са включени никъде.` : "Всички видове операции са познати." },
  ];

  return {
    fetchedAt: started,
    historyStart,
    checks,
    coverage: {
      "salesByProduct.monthly": { from: w.from, to: w.to, rows: salesMonthly.length },
      "salesByProduct.olderByGroup": { from: w.olderFrom, to: w.olderTo, rows: salesOlder.length },
      "salesByProduct.daily": { from: w.dailyFrom, to: w.to, rows: salesDaily.length },
      "salesByProduct.services": { from: w.olderFrom, to: w.to, rows: services.length },
      "purchases.byProduct": { from: w.from, to: w.to, rows: purchases.length },
      "purchases.olderByGroup": { from: w.olderFrom, to: w.olderTo, rows: purchasesOlder.length },
      "inventoryMovements": { from: w.olderFrom, to: w.to },
      inventory: { asOf: "generatedAt", rows: inventory.length },
      productStats: { from: historyStart, to: w.to, note: "Цялата налична история в Microinvest (от най-старата операция). По-стари продажби не са известни." },
    },
    sections: {
      registries: {
        products: table(["id", "code", "name", "group", "kind", "retailPrice", "costPrice", "minQty", "normalQty", "deleted"], products),
        groups: table(["id", "code", "name", "revenueColumn"], groups),
        objects: table(["id", "name", "store"], objects),
        suppliers: table(["id", "code", "name"], supplierRows),
      },
      inventory: {
        totals: table(["obj", "kind", "products", "qty", "costValue", "negativeRows"],
          invTotals.sort(byKeys("objectId", "kind")).map((t) => [useO(t.objectId), t.kind, t.products, q3(t.qtty), m2(t.value), t.negativeRows])),
        byProduct: table(["obj", "product", "qty", "costValue"], inventory),
      },
      salesByProduct: {
        monthly: table(["month", "obj", "product", "qty", "revenue", "cost", "giftQty", "qtyWithoutCost", "zeroCost", "paidQtyWithoutCost"], salesMonthly),
        olderByGroup: table(["month", "obj", "group", "qty", "revenue", "cost", "giftQty"], salesOlder),
        services: table(["month", "obj", "product", "qty", "revenue"], services),
        daily: table(["date", "obj", "product", "qty", "revenue"], salesDaily),
      },
      purchases: {
        byProduct: table(["month", "obj", "product", "supplier", "qty", "value"], purchases),
        olderByGroup: table(["month", "obj", "group", "qty", "value"], purchasesOlder),
      },
      productStats: table(["product", "lastSaleDate", "lastPaidSaleDate", "paidQty30d", "paidQty90d", "paidQty365d", "zeroQty365d", "zeroCost365d",
        "returnedQty365d", "returnedAmount365d", "lastPurchaseDate", "lastPurchasePrice"], statRows),
      inventoryMovements: {
        transfers: table(["month", "obj", "product", "qtyIn", "qtyOut", "valueIn", "valueOut"], transfers),
        customerReturns: table(["month", "obj", "product", "qty", "amount", "costValue"], returns),
        documents: table(["month", "sales", "deliveries", "transfers", "customerReturns", "revisions", "orders"], documents),
      },
      dataQuality,
    },
  };
}

// Обяснения за LLM: какво е всяка таблица и какво НЕ е
const PRODUCT_FIELDS = {
  tables: "Таблиците са { cols, rows }: всеки ред е масив в реда на cols. obj = id от registries.objects, product = id от registries.products, "
    + "group = id от registries.groups, supplier = id от registries.suppliers. null = неизвестно (не е 0).",
  "registries.products": "Артикулите, които се срещат в таблиците. kind: goods — стока, service — услуга (Сервиз, Прима, За Кафе и др.). "
    + "retailPrice — продажна цена сега; costPrice — доставна цена в картона на артикула сега; minQty/normalQty — минимално/нормално количество (null = не е зададено).",
  "registries.objects": "Обектите в Microinvest; store — магазинът в приложението, към който е свързан обектът (null = не е свързан, напр. склад).",
  "inventory": "Наличност сега по обект и артикул; costValue — по средна складова (доставна) цена, НЕ по продажна. totals — по обект и вид (goods — физическа стока, "
    + "service — услуги/виртуални артикули, не са физическа стока). negativeRows — редове с отрицателна наличност.",
  productStats: "По артикул за цялата история до днес: последна продажба и последна продажба с положителна цена; продажби с положителна цена за 30/90/365 дни; "
    + "на цена 0 и себестойността им, връщания от клиенти за 365 дни; последна доставка (дата и доставна цена). Положителната цена не доказва получено плащане.",
  "salesByProduct.monthly": "Продажби на стоки по месец, обект и артикул за периода на отчета: revenue — оборот по продажни цени; cost — себестойност по средна доставна цена "
    + "(null, ако за целия ред няма доставна цена); giftQty — на цена 0 (име от v2.0; НЕ доказва подарък — може да е изписване); qtyWithoutCost — количество без доставна цена; "
    + "zeroCost — себестойността на редовете на цена 0; paidQtyWithoutCost — с положителна цена, но без доставна цена. Маржът на платените: revenue − (cost − zeroCost).",
  "salesByProduct.olderByGroup": "Същото за предходните месеци, но само по групи артикули.",
  "salesByProduct.services": "Услугите — отделно, за целия период (и по-старите месеци). Без себестойност и марж.",
  "salesByProduct.daily": "Продажби по дни за последните 90 дни (стоки и услуги).",
  "purchases": "Доставки от доставчици (по доставна цена): byProduct — за периода на отчета, olderByGroup — по-старите месеци по групи. Покупката е инвестиция в наличност, не разход за периода.",
  "inventoryMovements.transfers": "Вътрешни трансфери между обекти (напр. склад → магазин): НЕ са продажби или покупки. qtyIn — влязло в обекта, qtyOut — излязло; стойностите по доставна цена.",
  "inventoryMovements.customerReturns": "Върнати от клиенти артикули (стоката се връща в обекта, сумата — на клиента). Не са извадени от продажбите.",
  "inventoryMovements.documents": "Брой документи по месеци. orders — поръчки (не движат стоката, само за сведение); revisions — ревизии (само брой, без стойност).",
  dataQuality: "Непълноти в данните от Microinvest за периода на отчета.",
};

module.exports = { productSections, PRODUCT_FIELDS, windows };
