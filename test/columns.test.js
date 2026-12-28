// Колони: колона с данни не се изтрива, а се скрива; скритите се броят в сумите и остатъка;
// без повтарящи се имена; заложените разходи за изтрити колони не влизат в AI отчета
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { startServer, ROOT } = require("./helpers");

const pad = (n) => String(n).padStart(2, "0");
const now = new Date();
const MONTH = `${now.getFullYear()}-${pad(now.getMonth() + 1)}`;
const DAY = `${MONTH}-01`;

let srv, api;
before(async () => {
  srv = await startServer({ env: { MOCK: "1", AI_EXPORT_DIR: "ai", AI_EXPORT_MONTHS: "1" },
    files: { "data-demo.json": path.join(ROOT, "data-demo.json") },
    // заложени разходи за колона, изтрита преди забраната (останали във файла)
    prepare: (dir) => {
      const d = JSON.parse(fs.readFileSync(path.join(dir, "data-demo.json"), "utf8"));
      const plan = (d.byStore.s1.plan ||= {});
      plan[MONTH] = { ...(plan[MONTH] || {}), c_old_deleted: 777 };
      fs.writeFileSync(path.join(dir, "data-demo.local.json"), JSON.stringify(d));
    } });
  api = srv.request;
});
after(() => srv?.stop());

const state = async () => (await api("GET", "/api/state")).json;
const col = async (table, id) => (await state())[table === "revenue" ? "revenueColumns" : "expenseColumns"].find((c) => c.id === id);
const cols = (body) => api("POST", "/api/columns", body);
const report = async () => (await api("GET", `/api/report?store=s1&from=${DAY}&to=${DAY}`)).json;

test("колона без данни се изтрива; с данни — само се скрива", async () => {
  assert.equal((await cols({ table: "expense", action: "add", name: "Наем" })).status, 200);
  const id = (await state()).expenseColumns.find((c) => c.name === "Наем").id;
  assert.equal((await col("expense", id)).hasData, false);
  assert.equal((await cols({ table: "expense", action: "delete", id })).status, 200);
  assert.equal(await col("expense", id), undefined);

  assert.equal((await cols({ table: "expense", action: "add", name: "Наем" })).status, 200);
  const id2 = (await state()).expenseColumns.find((c) => c.name === "Наем").id;
  assert.notEqual(id2, id); // id-то не се ползва повторно
  assert.equal((await api("POST", "/api/expense", { store: "s1", date: DAY, col: id2, value: 250 })).status, 200);
  assert.equal((await col("expense", id2)).hasData, true);
  const del = await cols({ table: "expense", action: "delete", id: id2 });
  assert.equal(del.status, 400);
  assert.match(del.json.error, /само да се скрие/);
  assert.ok(await col("expense", id2));
});

test("скритата колона се брои в сумата и остатъка; показва се отново", async () => {
  const id = (await state()).expenseColumns.find((c) => c.name === "Наем").id;
  const before = await report();
  const total = (r) => Object.values(r.days[0].expenses).reduce((a, v) => a + (Array.isArray(v) ? v.reduce((s, i) => s + i.value, 0) : v), 0);
  assert.equal((await cols({ table: "expense", action: "hide", id })).status, 200);
  assert.equal((await col("expense", id)).hidden, true);
  const after = await report();
  assert.equal(after.days[0].expenses[id], 250); // стойността остава
  assert.equal(after.days[0].balance, before.days[0].balance); // остатъкът не се променя
  assert.equal(total(after), total(before));
  // Excel и AI отчетът също я съдържат
  const g = await api("POST", "/api/ai-export", {});
  assert.equal(g.status, 200, g.text);
  const ai = JSON.parse(fs.readFileSync(path.join(srv.dir, "ai", "crazyphone_latest.json"), "utf8"));
  assert.deepEqual(ai.expenseColumnTypes.find((c) => c.id === id).hidden, true);
  assert.equal(ai.stores[0].months[0].expenses.byColumn["Наем"], 250);
  // показване; в историята са и двете
  assert.equal((await cols({ table: "expense", action: "show", id })).status, 200);
  assert.equal((await col("expense", id)).hidden, undefined);
  const h = (await api("GET", `/api/history?from=${DAY}&to=2099-12-31&kind=change`)).json.entries.map((e) => e.text);
  assert.ok(h.includes("Скрита колона в Разходи: „Наем“") && h.includes("Показана колона в Разходи: „Наем“"), JSON.stringify(h));
});

test("колона в Приходи, в която идват продажби от Microinvest, не се изтрива", async () => {
  assert.equal((await col("revenue", "service")).hasData, true);
  const r = await cols({ table: "revenue", action: "delete", id: "service" });
  assert.equal(r.status, 400);
  assert.equal((await cols({ table: "revenue", action: "hide", id: "service" })).status, 200);
  assert.equal((await cols({ table: "revenue", action: "show", id: "service" })).status, 200);
});

test("поне една видима колона", async () => {
  const st = await state();
  const visible = st.revenueColumns.filter((c) => !c.hidden);
  for (const c of visible.slice(0, -1)) assert.equal((await cols({ table: "revenue", action: "hide", id: c.id })).status, 200);
  const last = visible.at(-1);
  const r = await cols({ table: "revenue", action: "hide", id: last.id });
  assert.equal(r.status, 400);
  for (const c of visible.slice(0, -1)) await cols({ table: "revenue", action: "show", id: c.id });
});

test("две колони с едно и също име в една таблица не се допускат", async () => {
  let r = await cols({ table: "expense", action: "add", name: "  наем " });
  assert.equal(r.status, 400);
  assert.match(r.json.error, /Вече има колона „Наем“/);
  r = await cols({ table: "expense", action: "rename", id: "bills", name: "НАЕМ" });
  assert.equal(r.status, 400);
  assert.equal((await cols({ table: "expense", action: "rename", id: "bills", name: "Сметки" })).status, 200); // същото име — ОК
  // в различни таблици може („Сервиз“ има и в Приходи, и в Разходи)
  assert.ok((await state()).revenueColumns.some((c) => c.name === "Сервиз"));
  // скрита колона също заема името
  const id = (await state()).expenseColumns.find((c) => c.name === "Наем").id;
  await cols({ table: "expense", action: "hide", id });
  r = await cols({ table: "expense", action: "add", name: "Наем" });
  assert.equal(r.status, 400);
  assert.match(r.json.error, /скрита/);
  await cols({ table: "expense", action: "show", id });
});

test("AI отчет: заложените разходи са само за съществуващите колони; за изтритите — предупреждение", async () => {
  assert.equal((await api("POST", "/api/ai-export", {})).status, 200);
  const ai = JSON.parse(fs.readFileSync(path.join(srv.dir, "ai", "crazyphone_latest.json"), "utf8"));
  const m = ai.stores[0].months.find((x) => x.month === MONTH);
  assert.ok(!JSON.stringify(m.budget || {}).includes("c_old_deleted"));
  assert.ok(!Object.values(m.budget?.byColumn || {}).includes(777));
  assert.ok(ai.warnings.some((w) => /колони, които вече ги няма/.test(w) && /777/.test(w)), JSON.stringify(ai.warnings));
});
