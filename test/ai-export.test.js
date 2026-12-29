// AI отчет: JSON с разходите, приходите и най-продаваните артикули — в демо режим
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { startServer, ROOT } = require("./helpers");
const { redact, securityCheck } = require("../src/ai-export");

const pad = (n) => String(n).padStart(2, "0");
const t = new Date(Date.now() - 2 * 60000);
const PASSED = `${pad(t.getHours())}:${pad(t.getMinutes())}`; // часът вече е минал днес

async function waitFor(check, ms = 15000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await check();
    if (v || Date.now() > end) return v;
    await new Promise((r) => setTimeout(r, 100));
  }
}

let srv, api, file;
before(async () => {
  srv = await startServer({ env: { MOCK: "1", AI_EXPORT_DIR: "ai", AI_EXPORT_TIME: PASSED, AI_EXPORT_MONTHS: "2" },
    files: { "data-demo.json": path.join(ROOT, "data-demo.json") } });
  api = srv.request;
  file = path.join(srv.dir, "ai", "crazyphone_latest.json");
  // типовете на колоните се задават в Настройки (пазят се в колоната)
  for (const [id, type] of [["goods", "resale"], ["phones", "resale"], ["salaries", "operating"], ["misc", "other"]]) {
    const c = (await api("GET", "/api/state")).json.expenseColumns.find((x) => x.id === id);
    const r = await api("POST", "/api/columns", { table: "expense", action: "rename", id, name: c.name, type });
    if (r.status !== 200) throw new Error(r.text);
  }
  await waitFor(() => fs.existsSync(file));
  await api("POST", "/api/ai-export", {});
});
after(() => srv?.stop());

const read = () => JSON.parse(fs.readFileSync(file, "utf8"));
const r0 = read;

test("часът е минал: отчетът се създава при стартиране в папката от .env", async () => {
  assert.ok(await waitFor(() => fs.existsSync(file)), "няма файл");
  const r = read();
  const now = new Date(), first = new Date(now.getFullYear(), now.getMonth() - 1, 1);
  assert.equal(r.period.from, `${first.getFullYear()}-${pad(first.getMonth() + 1)}-01`);
  assert.equal(r.period.to, `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`);
  assert.equal(r.currency, "EUR");
  assert.deepEqual(r.warnings.filter((w) => !/без тип/.test(w)), []);
  assert.equal(r.stores.length, 2);
  assert.ok(r.allStores, "сборът на магазините");
  assert.ok(!fs.existsSync(file + ".tmp"));
});

test("съдържание: дни и месеци с приходи и разходи, най-продавани артикули", async () => {
  const r = read(), st = r.stores[0];
  assert.equal(st.months.length, 2);
  const days = st.days.length;
  assert.equal(days, st.months.reduce((s, m) => s + m.days, 0));
  // сумите по месеци са сборът на дните
  const m = st.months[0], ds = st.days.filter((d) => d.date.startsWith(m.month));
  const r2 = (n) => Math.round(n * 100) / 100;
  assert.equal(m.revenue.total, r2(ds.reduce((s, d) => s + d.revenue.total, 0)));
  assert.equal(m.expenses.total, r2(ds.reduce((s, d) => s + d.expenses.total, 0)));
  assert.equal(m.salesMinusRecordedExpenses, r2(m.revenue.total - m.expenses.total));
  assert.deepEqual(Object.keys(m.revenue.byColumn), r.columns.revenue);
  assert.ok(m.revenue.total > 0);
  // ден: колоните са по имена, денят от седмицата е на български
  const d = st.days[0];
  assert.match(d.weekday, /^(понеделник|вторник|сряда|четвъртък|петък|събота|неделя)$/);
  assert.equal(d.revenue.total, r2(Object.values(d.revenue.byColumn).reduce((a, b) => a + b, 0)));
  // най-продавани: за периода и за всеки месец, с колона по име
  assert.ok(st.topItems.period.length > 0 && st.topItems.period.length <= 30);
  assert.deepEqual(Object.keys(st.topItems.byMonth), st.months.map((x) => x.month));
  const top = st.topItems.period[0];
  assert.ok(top.name && top.amount > 0 && r.columns.revenue.includes(top.column), JSON.stringify(top));
  assert.ok(st.topItems.period.every((x, i, a) => i === 0 || a[i - 1].amount >= x.amount));
});

test("разходите от списъци („Разни“) са с описанията", async () => {
  const day = new Date(); day.setDate(1);
  const date = `${day.getFullYear()}-${pad(day.getMonth() + 1)}-01`;
  const st = (await api("GET", "/api/state")).json.stores[0].id;
  const w = await api("POST", "/api/expense", { store: st, date, col: "misc", items: [{ name: "Тонер за принтер", value: 42.5 }] });
  assert.equal(w.status, 200, w.text);
  const g = await api("POST", "/api/ai-export", {});
  assert.equal(g.status, 200, g.text);
  assert.equal(g.json.aiExport.error, null);
  const d = read().stores[0].days.find((x) => x.date === date);
  assert.deepEqual(d.expenses.items, [{ column: "Разни", description: "Тонер за принтер", amount: 42.5 }]);
  assert.equal(d.expenses.byColumn["Разни"], 42.5);
});

test("състоянието в Настройки: папка, час, последно обновяване", async () => {
  const x = (await api("GET", "/api/state")).json.aiExport;
  assert.equal(x.enabled, true);
  assert.equal(x.file, file);
  assert.equal(x.time, PASSED);
  assert.equal(x.months, 2);
  assert.ok(Date.now() - Date.parse(x.at) < 60000);
});

test("изключен с празно AI_EXPORT_DIR: бутонът връща грешка, файл не се създава", async () => {
  const s2 = await startServer({ env: { MOCK: "1" }, files: { "data-demo.json": path.join(ROOT, "data-demo.json") } });
  try {
    assert.equal((await s2.request("GET", "/api/state")).json.aiExport.enabled, false);
    const r = await s2.request("POST", "/api/ai-export", {});
    assert.equal(r.status, 400);
    assert.match(r.json.error, /изключен/);
  } finally { await s2.stop(); }
});

test("магазини: сборът им съвпада с общия отчет, всеки с отделен обект, само продажби", () => {
  const r = read();
  assert.equal(r.reconciliation.ok, true, JSON.stringify(r.reconciliation));
  assert.deepEqual(r.reconciliation.checks.map((c) => c.check), ["objects", "operationTypes", "unmappedObjects", "storesSumEqualsTotal"]);
  const r2 = (n) => Math.round(n * 100) / 100;
  for (const m of r.allStores.months) {
    const sum = (f) => r2(r.stores.reduce((a, st) => a + f(st.months.find((x) => x.month === m.month)), 0));
    assert.equal(sum((x) => x.revenue.total), m.revenue.total);
    assert.equal(sum((x) => x.expenses.total), m.expenses.total);
  }
});

test("магазини: един и същ обект на два магазина — проверката го отбелязва", async () => {
  const s2 = await startServer({ env: { MOCK: "1", AI_EXPORT_DIR: "ai", AI_EXPORT_TIME: PASSED, AI_EXPORT_MONTHS: "1" },
    files: { "data-demo.json": path.join(ROOT, "data-demo.json") },
    prepare: (dir) => {
      const d = JSON.parse(fs.readFileSync(path.join(dir, "data-demo.json"), "utf8"));
      d.stores[1].objectId = d.stores[0].objectId;
      fs.writeFileSync(path.join(dir, "data-demo.local.json"), JSON.stringify(d));
    } });
  try {
    const g = await s2.request("POST", "/api/ai-export", {});
    assert.equal(g.status, 200, g.text);
    const r = JSON.parse(fs.readFileSync(path.join(s2.dir, "ai", "crazyphone_latest.json"), "utf8"));
    const c = r.reconciliation.checks.find((x) => x.check === "objects");
    assert.equal(c.ok, false);
    assert.equal(r.reconciliation.ok, false);
    assert.ok(r.warnings.some((w) => /двойно/.test(w)));
  } finally { await s2.stop(); }
});

test("финансова логика: оборотът, остатъкът и бюджетът не са представени като печалба", () => {
  const r = read();
  for (const k of ["revenue", "salesMinusRecordedExpenses", "budget", "cashFloat", "resalePurchases", "unclassified"]) assert.ok(r.meaning[k], k);
  assert.match(r.meaning.salesMinusRecordedExpenses, /НЕ е печалба/);
  assert.match(r.meaning.cashFloat, /НЕ са свободни пари/);
  // типовете са от настройките на колоните (по id); незададените са некласифицирани
  const type = (id) => r.expenseColumnTypes.find((c) => c.id === id);
  assert.deepEqual(type("goods"), { id: "goods", name: "Стока", type: "resale", label: "Покупка за препродажба" });
  assert.equal(type("phones").type, "resale");
  assert.equal(type("salaries").type, "operating");
  assert.equal(type("misc").type, "other");
  assert.equal(type("bills").type, "unclassified");
  assert.ok(r.warnings.some((w) => /без тип/.test(w) && /Сметки/.test(w)));
  const json = fs.readFileSync(file, "utf8");
  assert.ok(!/"profit"|revenueMinusExpenses|"cashBalance/.test(json), "без полета, които звучат като печалба или свободни пари");
  for (const st of r.stores) for (const m of st.months) {
    const t = m.expenses.byType;
    assert.deepEqual(Object.keys(t), ["resalePurchases", "operatingExpenses", "otherExpenses", "unclassified"]);
    assert.equal(Math.round((t.resalePurchases + t.operatingExpenses + t.otherExpenses + t.unclassified) * 100) / 100, m.expenses.total);
  }
});

test("актуалност: точно време на генериране и на последното изтегляне от Microinvest, и за всеки магазин", () => {
  const r = read();
  assert.match(r.generatedAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[+-]\d{2}:\d{2}$/);
  assert.ok(Math.abs(Date.parse(r.generatedAt) - Date.parse(r.generatedAtUtc)) < 1000);
  assert.ok(r.timeZone);
  assert.equal(r.freshness.microinvestRefreshOk, true);
  assert.equal(r.freshness.stale, false);
  assert.ok(Date.now() - Date.parse(r.freshness.lastSuccessfulMicroinvestFetch) < 120000);
  for (const st of r.stores) {
    assert.ok(Date.now() - Date.parse(st.freshness.lastSuccessfulMicroinvestFetch) < 120000, st.name);
    assert.equal(st.freshness.stale, false);
    assert.equal(st.freshness.daysWithoutMicroinvestData, 0);
    assert.equal(st.freshness.lastDateWithSales, r.period.to);
  }
});

test("сигурност: личните данни в описанията се скриват; във файла няма пароли и сесии", async () => {
  const st = (await api("GET", "/api/state")).json.stores[0].id;
  const day = `${r0().period.from}`;
  const w = await api("POST", "/api/expense", { store: st, date: day, col: "misc",
    items: [{ name: "Ремонт за Иван, тел. 0888 123 456, ivan@mail.bg", value: 10 }, { name: "IBAN BG80BNBG96611020345678 и карта 4111 1111 1111 1111", value: 5 }] });
  assert.equal(w.status, 200, w.text);
  assert.equal((await api("POST", "/api/ai-export", {})).status, 200);
  const json = fs.readFileSync(file, "utf8");
  for (const x of ["0888 123 456", "ivan@mail.bg", "BG80BNBG96611020345678", "4111 1111 1111 1111"]) assert.ok(!json.includes(x), x);
  const items = read().stores[0].days.find((d) => d.date === day).expenses.items;
  assert.equal(items[0].description, "Ремонт за Иван, тел. [телефон], [имейл]");
  assert.equal(items[1].description, "IBAN [IBAN] и карта [номер]");
  assert.match(read().privacy, /Скрити: 4/);
  assert.ok(!/password|session|"hash"|"salt"|"users"/i.test(json));
});

test("сигурност: проверката спира записа при забранени полета", () => {
  assert.throws(() => securityCheck({ a: { password: "x" } }, "{}"), /забранени полета \(password\)/);
  assert.throws(() => securityCheck({ sessions: {} }, "{}"), /sessions/);
  assert.doesNotThrow(() => securityCheck({ stores: [{ name: "Магазин" }] }, "{}"));
  assert.deepEqual(redact("тел +359 88 812 3456"), { text: "тел [телефон]", hidden: 1 });
  assert.equal(redact("Тонер за принтер 2 бр.").hidden, 0);
  assert.equal(redact("ЕГН 8001011234").text, "ЕГН [ЕГН/номер]");
});

test("актуалност: без връзка с Microinvest последните валидни файлове остават, а статусът казва, че обновяването не е успяло", async () => {
  const old = JSON.stringify({ snapshotId: "old" });
  const s3 = await startServer({ env: { AI_EXPORT_DIR: "ai", AI_EXPORT_TIME: PASSED, AI_EXPORT_MONTHS: "1" },
    files: { "data.json": path.join(ROOT, "data-demo.json"), "ai/crazyphone_latest.json": old, "ai/crazyphone_summary.json": old } });
  try {
    await s3.request("POST", "/api/setup", { username: "admin", password: "secret123" });
    const g = await s3.request("POST", "/api/ai-export", {});
    assert.notEqual(g.status, 200);
    assert.match(g.json.error, /не е обновен.*не е настроена/);
    // файловете не са заменени
    assert.equal(fs.readFileSync(path.join(s3.dir, "ai", "crazyphone_latest.json"), "utf8"), old);
    assert.equal(fs.readFileSync(path.join(s3.dir, "ai", "crazyphone_summary.json"), "utf8"), old);
    // статусът: последният опит е неуспешен, данните са остарели
    const st = JSON.parse(fs.readFileSync(path.join(s3.dir, "ai", "crazyphone_status.json"), "utf8"));
    assert.equal(st.lastAttemptOk, false);
    assert.equal(st.lastAttemptError, "microinvest-connection"); // само вид, без технически подробности
    assert.ok(!JSON.stringify(st).includes("MI_SQL") && !JSON.stringify(st).includes(s3.dir.replace(/\\/g, "\\\\")));
    assert.equal(st.stale, true);
    assert.ok(st.lastAttemptAt);
    // данни за вход няма в статуса
    const json = JSON.stringify(st);
    const d = JSON.parse(fs.readFileSync(path.join(s3.dir, "data.json"), "utf8"));
    for (const u of d.users) { assert.ok(!json.includes(u.hash)); assert.ok(!json.includes(u.username)); }
    for (const id of Object.keys(d.sessions)) assert.ok(!json.includes(id));
  } finally { await s3.stop(); }
});

test("тип на колона: пази се към id-то, остава при преименуване; новите колони са некласифицирани", async () => {
  const col = (id) => (async () => (await api("GET", "/api/state")).json.expenseColumns.find((c) => c.id === id))();
  const add = await api("POST", "/api/columns", { table: "expense", action: "add", name: "Наем" });
  assert.equal(add.status, 200, add.text);
  const id = (await api("GET", "/api/state")).json.expenseColumns.find((c) => c.name === "Наем").id;
  assert.equal((await col(id)).type, undefined); // нова колона — некласифицирана
  assert.equal((await api("POST", "/api/columns", { table: "expense", action: "rename", id, name: "Наем", type: "operating" })).status, 200);
  assert.equal((await api("POST", "/api/columns", { table: "expense", action: "rename", id, name: "Наем на обекта" })).status, 200);
  assert.equal((await col(id)).type, "operating"); // типът е към колоната, не към името
  await api("POST", "/api/ai-export", {});
  assert.deepEqual(read().expenseColumnTypes.find((c) => c.id === id), { id, name: "Наем на обекта", type: "operating", label: "Оперативен разход" });
  // изчистване и невалиден тип
  assert.equal((await api("POST", "/api/columns", { table: "expense", action: "rename", id, name: "Наем на обекта", type: "" })).status, 200);
  assert.equal((await col(id)).type, undefined);
  const bad = await api("POST", "/api/columns", { table: "expense", action: "rename", id, name: "Наем на обекта", type: "profit" });
  assert.equal(bad.status, 400);
  // с тип още при добавяне; в историята е записана смяната на типа
  assert.equal((await api("POST", "/api/columns", { table: "expense", action: "add", name: "Аксесоари", type: "resale" })).status, 200);
  assert.equal((await api("GET", "/api/state")).json.expenseColumns.find((c) => c.name === "Аксесоари").type, "resale");
  const day = new Date().toISOString().slice(0, 10);
  const h = (await api("GET", `/api/history?from=${day}&to=${day}&kind=change`)).json.entries;
  assert.ok(h.some((e) => /Тип на колона „Наем“ в Разходи: без тип → Оперативен разход/.test(e.text)), JSON.stringify(h.map((e) => e.text)));
  assert.equal((await api("GET", "/api/state")).json.expenseTypes.resale, "Покупка за препродажба");
});
