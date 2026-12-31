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
  out.productStats = r.productStats;
  out.salesCorrections = r.salesCorrections;
  return out;
};
const col = (t, name) => { const i = t.cols.indexOf(name); assert.ok(i >= 0, name); return (row) => row[i]; };
const sum = (rows, f) => Math.round(rows.reduce((a, x) => a + (f(x) || 0), 0) * 100) / 100;

test("v2: версия, източници, обхват и проверки", () => {
  assert.equal(r.schemaVersion, "2.1");
  assert.match(r.snapshotId, /^\d{8}T\d{6}Z-[0-9a-f]{6}$/);
  assert.equal(r.validationStatus.status, "ok", JSON.stringify(r.validationStatus));
  for (const c of ["salesByProductEqualsSalesByGroup", "registryComplete", "operationTypesKnown", "storesSumEqualsTotal", "salesCorrections",
    "completePeriod", "expensesByColumnEqualTotal"]) {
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
  assert.match(text, /"cols": \["month","obj","product","qty","revenue","cost","giftQty","qtyWithoutCost","zeroCost","paidQtyWithoutCost"\]/);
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

// ---- В същия процес: грешки, разминавания и корекции в Microinvest
const inproc = () => {
  if (!inproc.m) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "payroll-ai2-"));
    fs.copyFileSync(path.join(ROOT, "data-demo.json"), path.join(dir, "data-demo.json"));
    Object.assign(process.env, { MOCK: "1", DATA_DIR: dir, AI_EXPORT_DIR: "ai", AI_EXPORT_MONTHS: "1",
      MI_SQL_DATABASE: "", MI_SQL_USER: "", MI_SQL_PASSWORD: "" });
    inproc.m = { dir, ai: path.join(dir, "ai"), ...require("../src/ai-export"), ...require("../src/microinvest"), ...require("../src/data"),
      ...require("../src/sales-corrections"), ...require("../src/history") };
  }
  return inproc.m;
};
const readAi = (m, f) => JSON.parse(fs.readFileSync(path.join(m.ai, f), "utf8"));

test("грешка при четене от Microinvest: последните валидни файлове остават, статусът казва, че опитът не е успял", async () => {
  const m = inproc();
  assert.equal((await m.generate()).error, null);
  const before = readAi(m, "crazyphone_latest.json"), st0 = readAi(m, "crazyphone_status.json");
  assert.equal(st0.snapshotId, before.snapshotId);
  assert.equal(st0.lastAttemptOk, true);
  assert.equal(st0.stale, false);
  // по статуса се проверява и дали файлът е синхронизиран докрай: snapshotId, размер, sha256
  assert.equal(st0.state, readAi(m, "crazyphone_finance.json").reportState);
  for (const [k, f] of [["latest", "crazyphone_latest.json"],
    ["finance", "crazyphone_finance.json"], ["products", "crazyphone_products.json"]]) {
    assert.equal(readAi(m, f).snapshotId, before.snapshotId, f);
    const buf = fs.readFileSync(path.join(m.ai, f));
    assert.equal(st0.files[k].snapshotId, before.snapshotId);
    assert.equal(st0.files[k].bytes, buf.length);
    assert.equal(st0.files[k].sha256, require("node:crypto").createHash("sha256").update(buf).digest("hex"));
  }

  const goods = m.source.goods;
  m.source.goods = async () => { throw new Error("The SELECT permission was denied on the object 'Store'"); };
  try {
    await assert.rejects(m.buildAiReport(), /permission/);
    const st = await m.generate();
    assert.match(st.error, /permission/);
  } finally { m.source.goods = goods; }
  // файловете са същите (същата снимка), статусът — неуспешен опит
  assert.equal(readAi(m, "crazyphone_latest.json").snapshotId, before.snapshotId);
  const st = readAi(m, "crazyphone_status.json");
  assert.equal(st.lastAttemptOk, false);
  assert.equal(st.state, "last-attempt-failed");
  assert.equal(readAi(m, "crazyphone_finance.json").snapshotId, before.snapshotId);
  assert.equal(readAi(m, "crazyphone_products.json").snapshotId, before.snapshotId);
  assert.equal(st.lastAttemptError, "microinvest-permission");
  assert.ok(!JSON.stringify(st).includes("Store"), "без технически подробности");
  assert.equal(st.stale, true);
  assert.equal(st.snapshotId, before.snapshotId, "последната валидна снимка");
  assert.equal(st.files.latest.sha256, st0.files.latest.sha256);
  assert.ok(st.lastSuccessAt);
});

test("разминаване между продажбите по артикули и по групи се хваща (без голям допуск)", async () => {
  const m = inproc();
  const sales = m.source.productSales;
  m.source.productSales = async (from, to, by) => {
    const rows = await sales(from, to, by);
    const i = rows.findIndex((x) => by === "month" && x.period === to.slice(0, 7)); // текущият месец
    return rows.map((x, j) => (j === i ? { ...x, amount: x.amount + 0.05 } : x));
  };
  try {
    const rep = await m.buildAiReport();
    const c = rep.validationStatus.checks.find((x) => x.check === "salesByProductEqualsSalesByGroup");
    assert.equal(c.ok, false);
    assert.equal(c.diffs[0].diff, 0.05);
    assert.equal(rep.validationStatus.status, "warnings");
  } finally { m.source.productSales = sales; }
});

test("корекции в Microinvest: откриват се, не се записват сами; прилагат се с потвърждение и запис в историята", async () => {
  const m = inproc();
  const d = new Date(); d.setDate(d.getDate() - 10);
  const day = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  await m.buildAiReport(); // кешът е попълнен
  const [obj, groups] = Object.entries(m.data.cache[day].byObject)[0];
  const gid = Object.keys(groups)[0], real = groups[gid];
  groups[gid] = real + 10; // „старата“ стойност в приложението
  const rep = await m.buildAiReport();
  assert.equal(m.data.cache[day].byObject[obj][gid], real + 10, "не се записва автоматично");
  const c = rep.validationStatus.checks.find((x) => x.check === "salesCorrections");
  assert.equal(c.ok, false);
  const C = Object.fromEntries(rep.salesCorrections.cols.map((x, i) => [x, i]));
  assert.equal(rep.salesCorrections.rows.length, 1);
  const row = rep.salesCorrections.rows[0];
  assert.equal(row[C.date], day);
  assert.equal(row[C.old], Math.round((real + 10) * 100) / 100);
  assert.equal(row[C.new], real);
  assert.equal(row[C.diff], -10);
  assert.ok(row[C.detectedAt]);
  // финансите: приходите са стойностите в приложението, а неприетата корекция е отделно
  const { buildFinance } = require("../src/ai-finance");
  const fin = buildFinance(rep.period, m.redact, new Date(), m.correctionsStatus(1000).list);
  const FM = Object.fromEntries(fin.months.cols.map((c, i) => [c, i]));
  const st0 = m.data.stores.find((x) => String(x.objectId) === obj);
  const fm = fin.months.rows.find((x) => x[FM.store] === st0.id && x[FM.month] === day.slice(0, 7));
  assert.equal(fm[FM.pendingSalesCorrections], -10);
  const appMonth = rep.stores.find((x) => x.id === st0.id).months.find((x) => x.month === day.slice(0, 7));
  assert.equal(fm[FM.revenue], appMonth.revenue.total, "приходите са тези в приложението (корекцията не е приложена)");
  // отчетът е валиден, но с неприети корекции — различно състояние от „ok“, във всеки файл и в статуса
  assert.equal(rep.reportState, "ok-pending-corrections");
  assert.equal((await m.generate()).error, null);
  for (const f of ["crazyphone_finance.json", "crazyphone_products.json", "crazyphone_latest.json"]) {
    assert.equal(readAi(m, f).reportState, "ok-pending-corrections", f);
  }
  assert.equal(readAi(m, "crazyphone_status.json").state, "ok-pending-corrections");
  assert.equal(readAi(m, "crazyphone_finance.json").salesCorrections.count, 1);

  // ръчно въведен приход в същия ден и колона — остава и след прилагането
  const col = m.columnForGroup(gid);
  (m.data.byStore[st0.id].revenueManual[day] ||= {})[col] = 777;

  // прилагане: кешът се оправя, старите стойности са във файл, записва се в историята
  const st = await m.applyCorrections(null);
  assert.equal(st.count, 0);
  assert.equal(m.data.cache[day].byObject[obj][gid], real);
  assert.equal(m.data.byStore[st0.id].revenueManual[day][col], 777, "ръчният приход е защитен");
  const h = m.readHistory(day, new Date().toISOString().slice(0, 10), "change").entries.find((e) => e.action === "sales-corrections");
  assert.ok(h, "в историята");
  assert.equal(h.corrections[0].diff, -10);
  const snapFile = path.join(m.dir, "backups", h.cacheBackup);
  const snap = JSON.parse(fs.readFileSync(snapFile, "utf8"));
  assert.equal(snap.days[day].byObject[obj][gid], real + 10, "старата стойност е запазена");
  assert.equal((await m.buildAiReport()).salesCorrections.count, 0);
  await assert.rejects(m.applyCorrections(null), /Няма открити корекции/);
  delete m.data.byStore[st0.id].revenueManual[day][col];

  // връщане на старите стойности със скрипта (data.json на диска, при спряна услуга)
  m.saveData();
  const { spawnSync } = require("node:child_process");
  const res = spawnSync(process.execPath, [path.join(ROOT, "scripts", "restore-sales-cache.js"), snapFile],
    { env: { ...process.env }, encoding: "utf8" });
  assert.equal(res.status, 0, res.stderr);
  const dataFile = fs.readdirSync(m.dir).find((f) => /^data-demo\.local\.json$/.test(f));
  const restored = JSON.parse(fs.readFileSync(path.join(m.dir, dataFile), "utf8"));
  assert.equal(restored.cache[day].byObject[obj][gid], real + 10);
  assert.ok(fs.readdirSync(path.join(m.dir, "backups")).some((f) => /before-restore-sales-cache/.test(f)));
});

// ---- Обобщението (ai-summary.js) — вече не се записва; от него се строят finance и products
// Обобщението в процеса (демо): пресен пълен отчет и финансите от същите данни
async function inprocSummary() {
  const m = inproc();
  assert.equal((await m.generate()).error, null);
  const rep = readAi(m, "crazyphone_latest.json");
  return require("../src/ai-summary").buildSummary(rep, require("../src/ai-finance").buildFinance(rep.period, m.redact, new Date(), []));
}

test("products: същата снимка, без отстъпи, по-малък от пълния; проверките минават", () => {
  const raw = fs.readFileSync(path.join(srv.dir, "ai", "crazyphone_products.json"), "utf8"), s = JSON.parse(raw);
  assert.equal(s.schemaVersion, "2.1");
  assert.equal(s.snapshotId, r.snapshotId);
  assert.ok(!/\n /.test(raw), "без отстъпи");
  assert.ok(Buffer.byteLength(raw) < text.length / 2, "по-малък от половината");
  const [fin] = readOut("crazyphone_finance.json");
  for (const x of fin.reconciliation.rows) assert.ok(x[1], JSON.stringify(x));
});

test("кратката версия (crazyphone_summary.json) вече не се записва, а старият файл се изтрива", async () => {
  assert.ok(!fs.existsSync(path.join(srv.dir, "ai", "crazyphone_summary.json")));
  const m = inproc();
  fs.mkdirSync(m.ai, { recursive: true });
  fs.writeFileSync(path.join(m.ai, "crazyphone_summary.json"), "{}");
  assert.equal((await m.generate()).error, null);
  assert.ok(!fs.existsSync(path.join(m.ai, "crazyphone_summary.json")));
  const st = readAi(m, "crazyphone_status.json");
  assert.deepEqual(Object.keys(st.files).sort(), ["finance", "latest", "products"]);
  assert.ok(!JSON.stringify(st).includes("summary"));
});

test("products: платени и нулеви продажби, себестойност, флагове", () => {
  const s = JSON.parse(fs.readFileSync(path.join(srv.dir, "ai", "crazyphone_products.json"), "utf8"));
  const P = Object.fromEntries(s.products.cols.map((c, i) => [c, i]));
  const rev = s.products.rows.map((x) => x[P.revenue]);
  assert.deepEqual(rev, [...rev].sort((a, b) => b - a));
  for (const x of s.products.rows.filter((x) => x[P.kind] === "service")) {
    for (const f of ["stockStore", "stockValue", "paidCost", "marginPct", "daysOfCover"]) assert.equal(x[P[f]], null, f);
  }
  // кабелът (демо): част от продажбите са на цена 0 — отделно, с тяхната себестойност
  const cable = s.products.rows.find((x) => x[0] === 6);
  assert.ok(cable[P.zeroQty] > 0 && cable[P.paidQty] > 0 && cable[P.zeroCost] > 0);
  const M = Object.fromEntries(r.salesByProduct.monthly.cols.map((c, i) => [c, i]));
  const rows6 = r.salesByProduct.monthly.rows.filter((x) => x[M.product] === 6);
  assert.equal(cable[P.paidQty] + cable[P.zeroQty], rows6.reduce((a, x) => a + x[M.qty], 0));
  // протекторът (демо): без доставна цена — марж null, флаг и ред в costIssues
  const p5 = s.products.rows.find((x) => x[0] === 5);
  assert.equal(p5[P.marginPct], null);
  assert.match(p5[P.flags], /costIncomplete/);
  const CI = Object.fromEntries(s.costIssues.cols.map((c, i) => [c, i]));
  const ci = s.costIssues.rows.find((x) => x[CI.product] === 5);
  assert.equal(ci[CI.issue], "missing");
  assert.equal(ci[CI.costCoveragePct], 0);
  // търсенето — по платените продажби за 30/90/365 дни, с последна платена продажба
  assert.ok(s.products.rows.filter((x) => x[P.kind] === "goods").every((x) => x[P.lastPaidSaleDate] && x[P.paidQty365d] >= x[P.paidQty90d]));
  // minMax — само артикулите със зададени стойности (демо: телефоните)
  assert.deepEqual(s.minMax.rows.map((x) => x[0]).sort(), [1, 2, 3]);
  // връщанията — отделно
  assert.ok(s.returns.rows.some((x) => x[0] === 7));
  // наличност: магазин + склад = общата; стойността = пълния файл
  const T = Object.fromEntries(r.inventory.totals.cols.map((c, i) => [c, i]));
  const goodsValue = r.inventory.totals.rows.filter((x) => x[T.kind] === "goods").reduce((a, x) => a + x[T.costValue], 0);
  assert.ok(Math.abs(s.totals.physicalStockCostValue - goodsValue) < 0.01);
});

test("finance: направления, бюджет, остатъци, оборотни пари, последните 30 дни", () => {
  const s = JSON.parse(fs.readFileSync(path.join(srv.dir, "ai", "crazyphone_finance.json"), "utf8"));
  const f = s.finance, FM = Object.fromEntries(f.months.cols.map((c, i) => [c, i]));
  // приходите по направления = пълния файл (stores[].months[].revenue)
  for (const st of r.stores) {
    for (const m of st.months) {
      const x = f.months.rows.find((y) => y[FM.store] === st.id && y[FM.month] === m.month);
      assert.equal(x[FM.revenue], m.revenue.total);
      assert.equal(x[FM.expenses], m.expenses.total);
      // closed — месецът е свършил; текущият е open и в последния си ден (complete в пълния файл е „има всички дни“)
      assert.equal(x[FM.status], m.month < r.period.to.slice(0, 7) ? "closed" : "open");
    }
  }
  assert.deepEqual(f.revenueColumns.rows.map((x) => x[0]).sort(), ["goods", "phones", "prima", "service"]);
  // бюджет: остатък = заложено − изразходвано (не по-малко от 0), превишение = обратното
  const E = Object.fromEntries(f.expensesByColumn.cols.map((c, i) => [c, i]));
  for (const x of f.expensesByColumn.rows.filter((y) => y[E.budget] != null)) {
    assert.equal(x[E.remaining], Math.max(Math.round((x[E.budget] - x[E.spent]) * 100) / 100, 0));
    assert.equal(x[E.overBudget], Math.max(Math.round((x[E.spent] - x[E.budget]) * 100) / 100, 0));
  }
  // недостигът — само за текущия месец
  for (const x of f.months.rows) if (x[FM.status] === "closed") assert.equal(x[FM.potentialShortfall], null);
  // по дни: последните 30 дни
  const days = new Set(f.daily.rows.map((x) => x[1]));
  assert.ok(days.size === 30 || days.size === 29, String(days.size));
  assert.match(s.notes.finance.cashFloat, /НЕ са касова/);
  assert.match(readOut("crazyphone_products.json")[0].notes.stockType, /не е налична/);
});

// ---- Нивата: crazyphone_finance.json и crazyphone_products.json
const readOut = (f) => { const raw = fs.readFileSync(path.join(srv.dir, "ai", f), "utf8"); return [JSON.parse(raw), raw]; };

test("нива: всички файлове са от една снимка; статусът ги изброява със sha256; finance е малък", () => {
  const [st] = readOut("crazyphone_status.json");
  assert.equal(st.state, r.reportState);
  assert.equal(st.snapshotId, r.snapshotId);
  for (const k of ["latest", "finance", "products"]) {
    const buf = fs.readFileSync(path.join(srv.dir, "ai", st.files[k].name));
    assert.equal(JSON.parse(buf).snapshotId, r.snapshotId, k);
    assert.equal(st.files[k].sha256, require("node:crypto").createHash("sha256").update(buf).digest("hex"), k);
  }
  assert.ok(Array.isArray(st.howToVerify) && st.howToVerify.some((x) => /НЕ комбинирайте/.test(x)));
  const [fin, finRaw] = readOut("crazyphone_finance.json");
  assert.ok(Buffer.byteLength(finRaw) < 50 * 1024, `finance ${Buffer.byteLength(finRaw)} B`);
  assert.ok(!/\n /.test(finRaw), "без отстъпи");
  assert.equal(fin.files.finance, "crazyphone_finance.json");
});

test("нива: finance съдържа финансовия контрол без артикулите; сумите са тези от products и пълния файл", () => {
  const [fin] = readOut("crazyphone_finance.json"), [p] = readOut("crazyphone_products.json");
  for (const k of ["products", "unsoldProducts", "minMax", "costIssues", "groups"]) assert.equal(fin[k], undefined, k);
  assert.deepEqual(fin.sales, p.sales);
  assert.equal(fin.salesCorrections.count, r.salesCorrections.count);
  assert.equal(fin.stock.stockCostValue, p.totals.stockCostValue);
  assert.match(fin.notes.finance.cashFloat, /НЕ са касова/);
  for (const x of fin.crossFileCheck.rows) assert.ok(x[1], JSON.stringify(x));
});

test("нива: products — всички артикули по веднъж; без платени продажби — компактно, без празни полета в края", () => {
  const [p] = readOut("crazyphone_products.json");
  const ids = [...p.products.rows, ...p.unsoldProducts.rows].map((x) => x[0]);
  assert.equal(new Set(ids).size, ids.length, "без повторение");
  assert.deepEqual([...ids].sort((a, b) => a - b), r.registries.products.rows.map((x) => x[0]).sort((a, b) => a - b));
  for (const x of p.crossFileCheck.rows) assert.ok(x[1], JSON.stringify(x));
  const P = Object.fromEntries(p.products.cols.map((c, i) => [c, i]));
  assert.ok(p.products.rows.every((x) => x[P.paidQty] !== 0 || x[P.revenue] !== 0));
  assert.deepEqual(p.unsoldProducts.cols, ["id", "code", "name", "group", "price", "stockQty", "stockStore", "stockWarehouse", "stockValue",
    "lastPurchaseDate", "lastPaidSaleDate", "zeroQty", "issues"]);
  for (const x of p.unsoldProducts.rows) {
    assert.ok(x.length >= 9 && x.length <= 13, JSON.stringify(x));
    const last = x[x.length - 1];
    assert.ok(x.length === 9 || (last != null && !(x.length === 12 && last === 0)), "празните последни полета са изпуснати: " + JSON.stringify(x));
  }
  assert.match(p.fields.unsoldProducts, /съкратени/);
  assert.match(p.notes.stockType, /не е налична/);
});

test("нива: артикул само с продажби на цена 0 отива при неплатените, със zeroQty", async () => {
  const sum = await inprocSummary();
  const { buildProductsFile } = require("../src/ai-tiers");
  const P = Object.fromEntries(sum.products.cols.map((c, i) => [c, i]));
  const s = structuredClone(sum);
  const row = s.products.rows.find((x) => x[P.kind] === "goods");
  const id = row[0], rev = row[P.revenue];
  Object.assign(row, { [P.paidQty]: 0, [P.revenue]: 0, [P.zeroQty]: 3 });
  // сверката: пълният файл без оборота на артикула
  s.crossFileCheck.rows.find((x) => x[0] === "salesByProduct")[2] = Math.round((s.crossFileCheck.rows.find((x) => x[0] === "salesByProduct")[2] - rev) * 100) / 100;
  // артикул без продажби: без последна продажба, без изписване и без проблеми — редът е съкратен до stockValue/lastPurchaseDate
  s.unsoldProducts.rows.push([9001, "X1", "Тест без продажби", row[P.group], 5, 2, 2, 0, 3.5, null, "2026-01-05"],
    [9002, "X2", "Тест без стойност", row[P.group], 5, 1, 1, 0, 0, null, null]);
  s.crossFileCheck.rows.find((x) => x[0] === "products")[2] += 2;
  // пълният файл: новата стока (3.5) и наличност на артикул-услуга (7.25) — тя е само в inventory.totals, не в редовете (както в реалната база)
  const T = Object.fromEntries(s.inventory.totals.cols.map((c, i) => [c, i]));
  const inv = (kind, value) => { const x = Array(s.inventory.totals.cols.length).fill(0); x[T.obj] = 2; x[T.kind] = kind; x[T.costValue] = value; return x; };
  const g = inv("goods", 3.5); g[T.qty] = 3; // 2 + 1 бр. в обект 2 (магазин)
  s.inventory.totals.rows.push(g, inv("service", 7.25));
  s.crossFileCheck.rows.find((x) => x[0] === "stockCostValue")[2] = Math.round((s.crossFileCheck.rows.find((x) => x[0] === "stockCostValue")[2] + 3.5 + 7.25) * 100) / 100;
  const p = buildProductsFile(s);
  assert.deepEqual(p.unsoldProducts.rows.find((x) => x[0] === 9001), [9001, "X1", "Тест без продажби", row[P.group], 5, 2, 2, 0, 3.5, "2026-01-05"]);
  assert.deepEqual(p.unsoldProducts.rows.find((x) => x[0] === 9002), [9002, "X2", "Тест без стойност", row[P.group], 5, 1, 1, 0, 0, null, null, 0, "stockWithoutCost"]);
  assert.ok(!p.products.rows.some((x) => x[0] === id));
  const u = p.unsoldProducts.rows.find((x) => x[0] === id);
  assert.equal(u[11], 3, "zeroQty");
  assert.equal(p.totals.soldInPeriod + p.totals.unsoldInPeriod, sum.totals.products + 2);
  for (const x of p.crossFileCheck.rows) assert.ok(x[1], JSON.stringify(x));
  assert.ok(p.crossFileCheck.rows.some((x) => x[0] === "physicalStockCostValue"));
});

// ---- Прекласифициране, разлика приложение — Microinvest, залежала стока
test("прекласифициране: само ако за деня и обекта сумата и сумите по колони не се променят", () => {
  inproc();
  const { classify } = require("../src/sales-corrections");
  const row = (date, objectId, groupId, column, diff) => ({ date, objectId, groupId, column, diff });
  const kinds = (list) => classify(list).map((c) => c.kind);
  // преместване между две групи в една колона, в един ден — прекласифициране
  assert.deepEqual(kinds([row("2026-10-09", 2, 319, "goods", -25), row("2026-10-09", 2, 339, "goods", 25)]), ["reclassification", "reclassification"]);
  // нулева разлика за периода, но в различни дни — корекции
  assert.deepEqual(kinds([row("2026-10-09", 2, 319, "goods", -25), row("2026-10-10", 2, 339, "goods", 25)]), ["correction", "correction"]);
  // един ден, нулева сума, но между различни колони — променя направленията: корекции
  assert.deepEqual(kinds([row("2026-10-09", 2, 319, "goods", -25), row("2026-10-09", 2, 1, "phones", 25)]), ["correction", "correction"]);
  // различни обекти — корекции
  assert.deepEqual(kinds([row("2026-10-09", 2, 319, "goods", -25), row("2026-10-09", 3, 339, "goods", 25)]), ["correction", "correction"]);
  // в деня има и истинска промяна — целият ден е корекция
  assert.deepEqual(kinds([row("2026-10-09", 2, 319, "goods", -25), row("2026-10-09", 2, 339, "goods", 25), row("2026-10-09", 2, 1, "phones", 5)]),
    ["correction", "correction", "correction"]);
  // само една група — корекция
  assert.deepEqual(kinds([row("2026-10-09", 2, 319, "goods", -25)]), ["correction"]);
});

test("прекласифициране: отделен показател, не води до ok-pending-corrections, не се прилага автоматично", async () => {
  const m = inproc();
  await m.buildAiReport();
  const d = new Date(); d.setDate(d.getDate() - 12);
  const day = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  // две групи от една колона (демо: 2 и 5 са в „goods“) в един обект и ден
  const [obj, groups] = Object.entries(m.data.cache[day].byObject).find(([, g]) => g["2"] != null);
  const [a, b] = [groups["2"], groups["5"]];
  groups["2"] = Math.round((a + 7) * 100) / 100; groups["5"] = Math.round(((b || 0) - 7) * 100) / 100;
  try {
    assert.equal((await m.generate()).error, null);
    const rep = readAi(m, "crazyphone_latest.json"), st = readAi(m, "crazyphone_status.json"), fin = readAi(m, "crazyphone_finance.json");
    assert.equal(rep.reportState, "ok");
    assert.equal(st.state, "ok");
    assert.equal(rep.salesCorrections.count, 0);
    assert.deepEqual(rep.salesCorrections.reclassifications, { count: 2, days: 1 });
    assert.equal(st.pendingReclassifications, 2);
    const C = Object.fromEntries(rep.salesCorrections.cols.map((c, i) => [c, i]));
    assert.deepEqual(rep.salesCorrections.rows.map((x) => x[C.kind]), ["reclassification", "reclassification"]);
    assert.equal(rep.validationStatus.checks.find((c) => c.check === "salesCorrections").ok, true);
    assert.ok(rep.warnings.some((w) => /Прекласифициране/.test(w)));
    const FM = Object.fromEntries(fin.finance.months.cols.map((c, i) => [c, i]));
    assert.ok(fin.finance.months.rows.every((x) => x[FM.pendingSalesCorrections] == null), "не са финансови корекции");
    assert.deepEqual(fin.salesCorrections.byMonth.rows.find((x) => x[0] === day.slice(0, 7)).slice(1), [0, 0, 2]);
    assert.equal(m.data.cache[day].byObject[obj]["2"], Math.round((a + 7) * 100) / 100, "не се прилага автоматично");
  } finally { groups["2"] = a; if (b == null) delete groups["5"]; else groups["5"] = b; }
});

test("разлика приложение — Microinvest: видима и разбита по източници, без изравняване", async () => {
  const m = inproc();
  await m.buildAiReport();
  const st = m.data.stores[0];
  const d = new Date(); d.setDate(d.getDate() - 20);
  const day = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  const manual = (m.data.byStore[st.id].revenueManual[day] ||= {});
  const before = manual.goods;
  const api = require("../src/stores").buildReport(day, day, st)[0].revenueApi.goods;
  manual.goods = Math.round((api + 0.19) * 100) / 100; // ръчно въведен приход, с 0.19 повече
  try {
    const rep = await m.buildAiReport();
    const R = rep.revenueReconciliation, ix = Object.fromEntries(R.cols.map((c, i) => [c, i])), total = R.rows.at(-1);
    assert.equal(total[0], "total");
    assert.equal(total[ix.difference], -0.19);
    assert.equal(total[ix.manualRevenue], 0.19);
    assert.equal(total[ix.unexplained], 0);
    const c = rep.validationStatus.checks.find((x) => x.check === "revenueAppVsMicroinvest");
    assert.equal(c.ok, false);
    assert.equal(c.informational, true);
    assert.match(c.detail, /НЕ е изравнено.*manualRevenue 0\.19/);
    assert.equal(rep.reportState, "ok", "информативна — видима, но не е неуспешна проверка");
    // за всеки месец: difference = съставките (идентичност), без остатък
    for (const x of R.rows) {
      const sum = x[ix.otherObjects] + x[ix.unmappedGroups] + x[ix.pendingSalesChanges] + x[ix.roundingStoredSales] + x[ix.roundingDailyColumns]
        + x[ix.roundingProductRows] - x[ix.manualRevenue] + x[ix.unexplained];
      assert.ok(Math.abs(x[ix.difference] - sum) < 0.002, JSON.stringify(x));
    }
  } finally { if (before == null) delete manual.goods; else manual.goods = before; }
});

test("залежала стока: групи без припокриване, сборът = физическата стока; наличната история, а не „никога“", () => {
  const [p] = readOut("crazyphone_products.json"), [fin] = readOut("crazyphone_finance.json");
  const D = p.inventory.deadStock;
  assert.deepEqual(D.rows.map((x) => x[0]), ["recentDeliveryNoPaidSaleSince", "noPaidSaleInAvailableHistory", "lastPaidSale365dPlus",
    "lastPaidSale180to364d", "lastPaidSale90to179d", "lastPaidSale30to89d", "lastPaidSale0to29d", "total"]);
  const groups = D.rows.slice(0, -1), total = D.rows.at(-1);
  for (const i of [1, 2, 3]) assert.ok(Math.abs(groups.reduce((a, x) => a + x[i], 0) - total[i]) < 0.01, D.cols[i]);
  assert.ok(Math.abs(total[3] - p.totals.physicalStockCostValue) < 0.01);
  assert.match(p.inventory.historyStart, /^\d{4}-\d{2}-\d{2}$/);
  assert.equal(r.dataCoverage.productStats.from, p.inventory.historyStart);
  assert.match(p.fields.deadStock, /НЕ значи „никога не е продаван“/);
  assert.ok(!JSON.stringify(D).includes("never"));
  assert.deepEqual(fin.stock.deadStock, D);
});

test("наличност на услуги: предупреждение и отделно от физическата стока; сверките минават", async () => {
  const m = inproc();
  const stock = m.source.stock;
  m.source.stock = async () => [...await stock(), { objectId: 1, goodId: 10, qtty: 463, value: 76.97 }]; // 10 — услуга (демо)
  try {
    assert.equal((await m.generate()).error, null);
    const rep = readAi(m, "crazyphone_latest.json"), p = readAi(m, "crazyphone_products.json"), fin = readAi(m, "crazyphone_finance.json");
    assert.deepEqual({ ...rep.dataQuality.serviceStock, note: undefined }, { products: 1, qty: 463, costValue: 76.97, note: undefined });
    assert.ok(rep.warnings.some((w) => /Наличност на услуги.*76\.97/.test(w)));
    assert.equal(fin.stock.serviceStock.costValue, 76.97);
    assert.equal(p.dataQuality.serviceStock.costValue, 76.97);
    const X = Object.fromEntries(p.crossFileCheck.rows.map((x) => [x[0], x]));
    assert.ok(X.physicalStockCostValue[1] && X.stockCostValue[1], JSON.stringify(p.crossFileCheck.rows));
    assert.equal(Math.round((X.stockCostValue[3] - X.physicalStockCostValue[3]) * 100) / 100, 76.97);
    assert.equal(p.inventory.deadStock.rows.at(-1)[3], X.physicalStockCostValue[3], "залежалата стока е само физическата");
  } finally { m.source.stock = stock; }
});

test("наличност по обекти: магазин и склад само при потвърдено свързване; иначе предупреждение, а не „склад“", async () => {
  const m = inproc();
  // свързано (демо: двата магазина са с обекти 1 и 2)
  assert.equal((await m.generate()).error, null);
  let p = readAi(m, "crazyphone_products.json"), rep = readAi(m, "crazyphone_latest.json");
  assert.equal(rep.scope.storeLinking, "complete");
  assert.ok(rep.scope.objects.every((o) => o.role === "store"));
  let X = Object.fromEntries(p.crossFileCheck.rows.map((x) => [x[0], x]));
  for (const c of ["stockQty", "stockQtyStore", "stockQtyWarehouse"]) assert.ok(X[c]?.[1], c + " " + JSON.stringify(X[c]));
  assert.equal(X.stockQtyWarehouse[2], 0, "демо: всички обекти са магазини");
  assert.equal(rep.validationStatus.checks.find((c) => c.check === "storeObjectsLinked").ok, true);

  // магазин без обект: обектите са unassigned, разделянето е null, предупреждение и проверка
  const st = m.data.stores[0], obj = st.objectId;
  st.objectId = null;
  try {
    assert.equal((await m.generate()).error, null);
    p = readAi(m, "crazyphone_products.json"); rep = readAi(m, "crazyphone_latest.json");
    assert.equal(rep.scope.storeLinking, "incomplete");
    assert.ok(rep.scope.objects.some((o) => o.role === "unassigned"));
    assert.ok(!rep.scope.objects.some((o) => o.role === "notStore"), "несвързаните обекти не стават склад");
    const c = rep.validationStatus.checks.find((x) => x.check === "storeObjectsLinked");
    assert.equal(c.ok, false);
    assert.match(c.detail, /Настройки → Магазини/);
    assert.equal(rep.reportState, "warnings");
    assert.ok(rep.warnings.some((w) => /storeObjectsLinked/.test(w)));
    const P = Object.fromEntries(p.products.cols.map((x, i) => [x, i]));
    const goods = p.products.rows.filter((x) => x[P.kind] === "goods");
    assert.ok(goods.every((x) => x[P.stockStore] === null && x[P.stockWarehouse] === null && x[P.stockQty] != null));
    X = Object.fromEntries(p.crossFileCheck.rows.map((x) => [x[0], x]));
    assert.ok(X.stockQty[1], "общото количество съвпада");
    assert.equal(X.stockSplitByObject[1], false);
    assert.ok(X.stockSplitByObject[2] > 0);
    assert.equal(X.stockQtyStore, undefined);
  } finally { st.objectId = obj; }
});
