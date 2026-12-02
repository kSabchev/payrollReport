// Обновяване на живо: промяна от един браузър стига до другите по /api/events
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { startServer, ROOT } = require("./helpers");

let srv;
before(async () => {
  srv = await startServer({ files: { "data.json": path.join(ROOT, "data-demo.json") } });
  await srv.request("POST", "/api/setup", { username: "admin", password: "secret123" });
});
after(() => srv?.stop());

async function login() {
  const r = await fetch(srv.url + "/api/login", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ username: "admin", password: "secret123" }) });
  assert.equal(r.status, 200);
  return r.headers.get("set-cookie").split(";")[0];
}

// Отваря /api/events и събира съобщенията
async function listen(cookie) {
  const ctrl = new AbortController();
  const r = await fetch(srv.url + "/api/events", { headers: { Cookie: cookie }, signal: ctrl.signal });
  assert.equal(r.status, 200);
  assert.match(r.headers.get("content-type"), /text\/event-stream/);
  const events = [];
  (async () => {
    const dec = new TextDecoder();
    let buf = "";
    try {
      for await (const chunk of r.body) {
        buf += dec.decode(chunk, { stream: true });
        let i;
        while ((i = buf.indexOf("\n\n")) >= 0) {
          const block = buf.slice(0, i); buf = buf.slice(i + 2);
          const data = block.split("\n").find((l) => l.startsWith("data: "));
          if (data) events.push(JSON.parse(data.slice(6)));
        }
      }
    } catch {}
  })();
  return { events, close: () => ctrl.abort() };
}

const post = (cookie, p, body, client) => fetch(srv.url + p, {
  method: "POST", headers: { "Content-Type": "application/json", Cookie: cookie, ...(client ? { "X-Client": client } : {}) }, body: JSON.stringify(body),
}).then((r) => r.json());
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

test("без вход: /api/events връща 401", async () => {
  const r = await fetch(srv.url + "/api/events");
  assert.equal(r.status, 401);
});

test("промяна от един браузър: другите получават кой какво е променил; без промяна — без известие", async () => {
  const a = await login(), b = await login();
  const la = await listen(a);
  await wait(100);

  await post(b, "/api/expense", { store: "s1", date: "2026-03-02", col: "goods", value: 50 }, "browser-b");
  await wait(200);
  assert.equal(la.events.length, 1);
  const ev = la.events[0];
  assert.equal(ev.type, "change");
  assert.equal(ev.client, "browser-b");
  assert.equal(ev.by, "admin");
  assert.deepEqual(ev.stores, ["s1"]);
  assert.match(ev.texts[0], /Разход 02\.03\.2026 · Стока: — → 50,00/);

  // същата стойност отново — нищо не е променено, няма известие
  await post(b, "/api/expense", { store: "s1", date: "2026-03-02", col: "goods", value: 50 }, "browser-b");
  // ръчното копие не променя данните
  await post(b, "/api/backup", {}, "browser-b");
  await wait(200);
  assert.equal(la.events.length, 1);

  await post(b, "/api/plan", { store: "s1", month: "2026-03", col: "goods", value: 900 }, "browser-b");
  await wait(200);
  assert.equal(la.events.length, 2);
  assert.match(la.events[1].texts[0], /Заложени разходи за март 2026/);
  la.close();
});

test("след изход връзката не получава повече промени", async () => {
  const a = await login(), b = await login();
  const la = await listen(a);
  await wait(100);
  await post(a, "/api/logout", {});
  await post(b, "/api/expense", { store: "s1", date: "2026-03-03", col: "goods", value: 10 });
  await wait(200);
  assert.equal(la.events.length, 0);
  la.close();
});

test("cached=1 не чете наново последните дни (обновяване след чужда промяна)", async () => {
  const demo = await startServer({ env: { MOCK: "1" } });
  try {
    const api = demo.request;
    const syncs = async () => (await api("GET", "/api/history?from=2000-01-01&to=2100-01-01&kind=sync")).json.entries.length;
    const d = new Date(), today = d.toISOString().slice(0, 10);
    await api("GET", `/api/report?from=${today}&to=${today}`);
    const n = await syncs();
    await api("GET", `/api/report?from=${today}&to=${today}&cached=1`);
    assert.equal(await syncs(), n);
    await api("GET", `/api/report?from=${today}&to=${today}`);
    assert.ok((await syncs()) > n);
  } finally { await demo.stop(); }
});
