// Заложени разходи за месеца: по магазин, сбор при „Всички“, копиране от предишния месец
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { startServer, ROOT } = require("./helpers");

let srv, api;
before(async () => {
  srv = await startServer({ env: { MOCK: "1" }, files: { "data-demo.json": path.join(ROOT, "data-demo.json") } });
  api = srv.request;
});
after(() => srv?.stop());

const plan = async (store, from = "2026-03-01", to = "2026-03-31") =>
  (await api("GET", `/api/report?from=${from}&to=${to}&store=${store}`)).json.plan;

test("заложени по колони за месец: запис, промяна, изтриване с празна стойност; отделно за всеки магазин", async () => {
  let r = await api("POST", "/api/plan", { store: "s1", month: "2026-03", col: "goods", value: 3000 });
  assert.equal(r.status, 200, r.text);
  await api("POST", "/api/plan", { store: "s1", month: "2026-03", col: "bills", value: "650,50" });
  await api("POST", "/api/plan", { store: "s2", month: "2026-03", col: "goods", value: 1000 });
  assert.deepEqual(await plan("s1"), { "2026-03": { cols: { goods: 3000, bills: 650.5 }, prev: false } });
  assert.deepEqual((await plan("all"))["2026-03"].cols, { goods: 4000, bills: 650.5 });

  r = await api("POST", "/api/plan", { store: "s1", month: "2026-03", col: "bills", value: null });
  assert.deepEqual(r.json.plan, { goods: 3000 });
  assert.deepEqual((await plan("s2"))["2026-03"].cols, { goods: 1000 });

  // период от два месеца връща плана за всеки от тях
  assert.deepEqual(Object.keys(await plan("s1", "2026-02-15", "2026-03-10")), ["2026-02", "2026-03"]);
});

test("проверки: месец, колона, отрицателна сума, „Всички магазини“", async () => {
  for (const body of [
    { store: "s1", month: "2026-13", col: "goods", value: 1 },
    { store: "s1", month: "2026-03", col: "няма", value: 1 },
    { store: "s1", month: "2026-03", col: "goods", value: -5 },
    { store: "all", month: "2026-03", col: "goods", value: 1 },
  ]) {
    const r = await api("POST", "/api/plan", body);
    assert.equal(r.status, 400, JSON.stringify(body));
  }
});

test("копиране от предишния месец: само ако новият е празен; записва се в историята", async () => {
  assert.equal((await plan("s1", "2026-04-01", "2026-04-30"))["2026-04"].prev, true);
  const r = await api("POST", "/api/plan", { store: "s1", month: "2026-04", action: "copy" });
  assert.equal(r.status, 200, r.text);
  assert.deepEqual(r.json.plan, { goods: 3000 });
  const again = await api("POST", "/api/plan", { store: "s1", month: "2026-04", action: "copy" });
  assert.equal(again.status, 400);
  assert.match(again.json.error, /вече има заложени/);
  const none = await api("POST", "/api/plan", { store: "s1", month: "2026-01", action: "copy" });
  assert.equal(none.status, 400);

  const h = (await api("GET", "/api/history?from=2000-01-01&to=2100-01-01&kind=change")).json.entries;
  assert.ok(h.some((x) => x.action === "plan" && /копирани от март 2026/.test(x.text)));
  assert.ok(h.some((x) => x.action === "plan" && /Заложени разходи за март 2026 · Сметки: 650,50 → —/.test(x.text)), JSON.stringify(h.map((x) => x.text)));
});
