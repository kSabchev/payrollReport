// AI отчет v2 (етап 1): артикули, наличности, продажби и доставки по артикул — в демо режим
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { startServer, ROOT } = require("./helpers");

async function waitFor(check, ms = 15000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await check();
    if (v || Date.now() > end) return v;
    await new Promise((r) => setTimeout(r, 100));
  }
}

let srv, r, text;
before(async () => {
  srv = await startServer({ env: { MOCK: "1", AI_EXPORT_DIR: "ai", AI_EXPORT_TIME: "23:59", AI_EXPORT_MONTHS: "2" },
    files: { "data-demo.json": path.join(ROOT, "data-demo.json") } });
  const res = await srv.request("POST", "/api/ai-export", {});
  if (res.status !== 200) throw new Error(res.text);
  const file = path.join(srv.dir, "ai", "crazyphone_latest.json");
  assert.ok(await waitFor(() => fs.existsSync(file)));
  text = fs.readFileSync(file, "utf8");
  r = JSON.parse(text);
});
after(() => srv?.stop());

const tables = () => {
  const out = {};
  for (const s of ["registries", "inventory", "salesByProduct", "purchases", "inventoryMovements"]) {
    for (const [k, v] of Object.entries(r[s])) out[`${s}.${k}`] = v;
  }
  return out;
};
const col = (t, name) => { const i = t.cols.indexOf(name); assert.ok(i >= 0, name); return (row) => row[i]; };
const sum = (rows, f) => Math.round(rows.reduce((a, x) => a + (f(x) || 0), 0) * 100) / 100;

test("v2: версия, източници, обхват и проверки", () => {
  assert.equal(r.schemaVersion, "2.0");
  assert.equal(r.validationStatus.status, "ok", JSON.stringify(r.validationStatus));
  for (const c of ["salesByProductEqualsApp", "registryComplete", "operationTypesKnown", "storesSumEqualsTotal"]) {
    assert.ok(r.validationStatus.checks.find((x) => x.check === c)?.ok, c);
  }
  assert.equal(r.dataSources[0].access, "само четене");
  assert.ok(r.dataSources[0].fetchedAt);
  assert.equal(r.dataCoverage["salesByProduct.monthly"].from, r.period.from);
  // старите секции са запазени
  for (const k of ["stores", "allStores", "reconciliation", "freshness", "meaning", "expenseColumnTypes", "warnings"]) assert.ok(k in r, k);
});

test("таблици: редовете отговарят на колоните, всеки ред е на един ред във файла", () => {
  for (const [name, t] of Object.entries(tables())) {
    assert.ok(Array.isArray(t.cols) && Array.isArray(t.rows), name);
    for (const row of t.rows) assert.equal(row.length, t.cols.length, name);
  }
  assert.match(text, /"cols": \["month","obj","product","qty","revenue","cost","giftQty","qtyWithoutCost"\]/);
  assert.match(text, /\n {4}\["\d{4}-\d{2}",\d+,\d+,/);
});

test("справочници: всеки id от таблиците е в справочника, доставчиците са само използваните", () => {
  const t = tables();
  const ids = (name) => new Set(t[`registries.${name}`].rows.map((x) => x[0]));
  const products = ids("products"), objects = ids("objects"), groups = ids("groups"), suppliers = ids("suppliers");
  for (const [name, tb] of Object.entries(t)) {
    if (name.startsWith("registries.")) continue;
    for (const [c, set] of [["product", products], ["obj", objects], ["group", groups], ["supplier", suppliers]]) {
      const i = tb.cols.indexOf(c);
      if (i >= 0) for (const row of tb.rows) assert.ok(set.has(row[i]), `${name}.${c} = ${row[i]}`);
    }
  }
  const used = new Set(t["purchases.byProduct"].rows.map(col(t["purchases.byProduct"], "supplier")));
  assert.deepEqual([...suppliers].sort(), [...used].sort());
  // обектите са свързани с магазините от приложението
  assert.deepEqual(t["registries.objects"].rows.map((x) => x[2]).sort(), r.stores.map((s) => s.name).sort());
});

test("продажби: сборът по артикули = приходите в приложението; услугите са отделно и без себестойност", () => {
  const t = tables(), m = t["salesByProduct.monthly"], sv = t["salesByProduct.services"];
  const kind = new Map(t["registries.products"].rows.map((x) => [x[0], x[4]]));
  assert.ok(m.rows.every((x) => kind.get(col(m, "product")(x)) === "goods"));
  assert.ok(sv.rows.length && sv.rows.every((x) => kind.get(col(sv, "product")(x)) === "service"));
  assert.ok(!sv.cols.includes("cost"));
  for (const month of r.allStores.months) {
    const goods = sum(m.rows.filter((x) => x[0] === month.month), col(m, "revenue"));
    const services = sum(sv.rows.filter((x) => x[0] === month.month), col(sv, "revenue"));
    assert.ok(Math.abs(goods + services - month.revenue.total) < 0.5, `${month.month}: ${goods} + ${services} ≠ ${month.revenue.total}`);
  }
  // по-старите месеци са само по групи, преди периода
  const older = t["salesByProduct.olderByGroup"];
  assert.ok(older.rows.length && older.rows.every((x) => x[0] < r.period.from.slice(0, 7)));
  assert.ok(m.rows.every((x) => x[0] >= r.period.from.slice(0, 7)));
  // по дни: последните 90 дни
  const days = new Set(t["salesByProduct.daily"].rows.map((x) => x[0]));
  assert.ok(days.size <= 90 && days.size >= 85, String(days.size));
});

test("без доставна цена: cost е null (не 0); подаръците на цена 0 само се отчитат", () => {
  const t = tables(), m = t["salesByProduct.monthly"];
  const noCost = m.rows.filter((x) => col(m, "product")(x) === 5); // демо: протекторът е без доставна цена
  assert.ok(noCost.length);
  for (const x of noCost) { assert.equal(col(m, "cost")(x), null); assert.equal(col(m, "qtyWithoutCost")(x), col(m, "qty")(x)); }
  assert.equal(t["registries.products"].rows.find((x) => x[0] === 5)[6], null);
  const gifts = m.rows.filter((x) => col(m, "giftQty")(x) > 0);
  assert.ok(gifts.length);
  assert.ok(r.dataQuality.gifts.quantity > 0);
  assert.ok(r.dataQuality.goodsSoldWithoutCost.quantity > 0);
});

test("доставки, трансфери, връщания, документи и наличност", () => {
  const t = tables();
  assert.ok(t["purchases.byProduct"].rows.length);
  assert.ok(t["purchases.olderByGroup"].rows.length);
  // трансферите: колкото излиза от един обект, толкова влиза в друг
  const tr = t["inventoryMovements.transfers"];
  assert.ok(tr.rows.length);
  assert.equal(sum(tr.rows, col(tr, "qtyIn")), sum(tr.rows, col(tr, "qtyOut")));
  const d = t["inventoryMovements.documents"];
  assert.ok(sum(d.rows, col(d, "orders")) > 0, "поръчките са само брой");
  assert.equal(sum(d.rows, col(d, "revisions")), 0);
  // наличността: общите суми = сборът по артикули
  const inv = t["inventory.byProduct"], tot = t["inventory.totals"];
  for (const row of tot.rows) {
    const rows = inv.rows.filter((x) => x[0] === row[0]);
    assert.equal(col(tot, "qty")(row), sum(rows, col(inv, "qty")));
    assert.equal(col(tot, "costValue")(row), sum(rows, col(inv, "costValue")));
  }
});

// ---- В същия процес: грешки при четене от Microinvest
test("грешка при данните по артикули: отчетът пак се прави, с грешката и статус warnings; разминаване се хваща", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "payroll-ai2-"));
  fs.copyFileSync(path.join(ROOT, "data-demo.json"), path.join(dir, "data-demo.json"));
  Object.assign(process.env, { MOCK: "1", DATA_DIR: dir, AI_EXPORT_DIR: "", AI_EXPORT_MONTHS: "1",
    MI_SQL_DATABASE: "", MI_SQL_USER: "", MI_SQL_PASSWORD: "" });
  const { buildAiReport } = require("../src/ai-export");
  const { source } = require("../src/microinvest");

  const goods = source.goods;
  source.goods = async () => { throw new Error("The SELECT permission was denied on the object 'Store'"); };
  try {
    const rep = await buildAiReport();
    assert.equal(rep.validationStatus.status, "warnings");
    assert.ok(rep.validationStatus.failedChecks.includes("productData"));
    assert.match(rep.dataSources[0].error, /permission/);
    assert.ok(rep.warnings.some((w) => /по артикули не са изтеглени/.test(w)));
    assert.ok(!("salesByProduct" in rep));
    assert.ok(rep.stores.length, "старите секции ги има");
  } finally { source.goods = goods; }

  const sales = source.productSales;
  source.productSales = async (from, to, by) => {
    const rows = await sales(from, to, by);
    const i = rows.findIndex((x) => by === "month" && x.period === to.slice(0, 7)); // текущият месец
    return rows.map((x, j) => (j === i ? { ...x, amount: x.amount + 5 } : x));
  };
  try {
    const rep = await buildAiReport();
    const c = rep.validationStatus.checks.find((x) => x.check === "salesByProductEqualsApp");
    assert.equal(c.ok, false);
    assert.equal(c.diffs[0].diff, 5);
    assert.equal(rep.validationStatus.status, "warnings");
  } finally { source.productSales = sales; }
});

// ---- Кратката версия (crazyphone_summary.json)
test("кратка версия: записва се до пълния файл; всички артикули, месеците = пълния отчет", () => {
  const file = path.join(srv.dir, "ai", "crazyphone_summary.json");
  assert.ok(fs.existsSync(file));
  const s = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.equal(s.schemaVersion, "2.0");
  assert.equal(s.generatedAt, r.generatedAt);
  assert.ok(Buffer.byteLength(fs.readFileSync(file)) < text.length / 2, "по-малък от половината");
  // всички артикули: продаваните + непродаваните = справочника
  const ids = [...s.products.rows, ...s.unsoldProducts.rows].map((x) => x[0]).sort((a, b) => a - b);
  assert.deepEqual(ids, r.registries.products.rows.map((x) => x[0]).sort((a, b) => a - b));
  assert.equal(s.totals.products, ids.length);
  // подредени по оборот; услугите са без себестойност и марж
  const P = Object.fromEntries(s.products.cols.map((c, i) => [c, i]));
  const rev = s.products.rows.map((x) => x[P.revenue]);
  assert.deepEqual(rev, [...rev].sort((a, b) => b - a));
  for (const x of s.products.rows.filter((x) => x[P.kind] === "service")) { assert.equal(x[P.cost], null); assert.equal(x[P.marginPct], null); }
  // протекторът е без доставна цена: марж null, флаг noCost
  const p5 = s.products.rows.find((x) => x[0] === 5);
  assert.equal(p5[P.marginPct], null);
  assert.match(p5[P.flags], /noCost/);
  // месеците: оборотът = приходите в приложението; брутният марж = оборот от стоки − себестойност
  const M = Object.fromEntries(s.months.cols.map((c, i) => [c, i]));
  for (const m of r.allStores.months) {
    const x = s.months.rows.find((y) => y[M.month] === m.month);
    assert.ok(Math.abs(x[M.revenue] - m.revenue.total) < 0.5, m.month);
    assert.ok(Math.abs(x[M.grossMargin] - (x[M.goodsRevenue] - x[M.cost])) < 0.02);
  }
  assert.ok(s.previousMonths.rows.length && s.previousMonths.rows.every((x) => x[0] < r.period.from.slice(0, 7)));
  // групите и доставчиците — сумите за периода
  const G = Object.fromEntries(s.groups.cols.map((c, i) => [c, i]));
  assert.ok(Math.abs(s.groups.rows.reduce((a, x) => a + x[G.revenue], 0) - s.months.rows.reduce((a, x) => a + x[M.revenue], 0)) < 0.5);
  const pur = r.purchases.byProduct;
  const V = Object.fromEntries(s.suppliers.cols.map((c, i) => [c, i]));
  assert.ok(Math.abs(s.suppliers.rows.reduce((a, x) => a + x[V.value], 0) - pur.rows.reduce((a, x) => a + x[pur.cols.indexOf("value")], 0)) < 0.5);
});

test("кратка версия без данни по артикули: само месеците, с бележка", () => {
  const { buildSummary } = require("../src/ai-summary");
  const { salesByProduct, registries, ...rest } = r;
  const s = buildSummary(rest);
  assert.equal(s.months.length, r.allStores.months.length);
  assert.match(s.note, /липсват/);
});
