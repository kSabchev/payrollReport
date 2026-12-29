// Демо данни (MOCK=1): същият интерфейс като базата на Microinvest, без база.
const { fmt, parse, daysBetween, round2 } = require("./util");
const { data } = require("./data");

const MOCK_GROUPS = [
  { id: 1, code: "001", name: "Телефони" }, { id: 2, code: "002", name: "Аксесоари" },
  { id: 5, code: "002001", name: "Кабели и зарядни" }, { id: 3, code: "003", name: "Прима карти" },
  { id: 4, code: "004", name: "Сервизни услуги" },
];
const MOCK_ITEMS = [
  [1, "Samsung Galaxy A55", 1, 649], [2, "iPhone 15 128GB", 1, 1599], [3, "Redmi Note 13", 1, 389],
  [4, "Калъф силикон", 2, 15], [5, "Протектор стъкло", 2, 20], [6, "USB-C кабел 1м", 5, 12.9],
  [7, "Зарядно 20W", 5, 29], [8, "Прима карта 10", 3, 10], [9, "Прима карта 20", 3, 20],
  [10, "Смяна на дисплей", 4, 180], [11, "Смяна на батерия", 4, 70], [12, "Диагностика", 4, 15],
].map(([id, name, groupId, price]) => ({ id, code: String(100 + id), name, groupId, price,
  // Прима и сервизът са услуги (вид 3) без себестойност; протекторът е без доставна цена (за проверките)
  type: [3, 4].includes(groupId) ? 3 : 0, cost: [3, 4].includes(groupId) || id === 5 ? 0 : round2(price * (groupId === 1 ? 0.8 : 0.4)) }));
const itemById = new Map(MOCK_ITEMS.map((i) => [i.id, i]));
const MOCK_SUPPLIERS = [{ id: 11, code: "11", name: "Мобилни аксесоари ООД" }, { id: 12, code: "12", name: "Телеком Дистрибуция ЕООД" }];

// Два демо обекта; вторият продава по-малко
const MOCK_OBJECTS = [{ id: 1, code: "1", name: "Магазин Център" }, { id: 2, code: "2", name: "Магазин Мол" }];

// Псевдослучайни продажби, еднакви за дадена дата и обект
function mockLines(date, objectId = 1) {
  let seed = (Number(date.replace(/-/g, "")) + objectId * 7919) % 233280, doc = objectId * 100000 + seed % 1000 * 100;
  const rnd = () => ((seed = (seed * 9301 + 49297) % 233280) / 233280);
  const lines = [];
  const base = objectId === 1 ? 8 : 4;
  const n = parse(date).getDay() === 0 ? 3 : base + Math.floor(rnd() * base);
  for (let i = 0; i < n; i++) {
    const it = MOCK_ITEMS[Math.floor(rnd() * MOCK_ITEMS.length)];
    if (it.groupId === 1 && rnd() > 0.3) continue;
    const qtty = 1 + Math.floor(rnd() * (it.price < 30 ? 3 : 1));
    const price = data.settings.withVat ? it.price : round2(it.price / 1.2);
    lines.push({ goodId: it.id, name: it.name, code: it.code, groupId: it.groupId, doc: doc++, qtty, amount: qtty * price });
  }
  // Подарък (продажба на цена 0) в някои дни — без да се променя редът на случайните числа
  if (objectId === 1 && Number(date.slice(8)) % 6 === 0) {
    const it = itemById.get(6);
    lines.push({ goodId: it.id, name: it.name, code: it.code, groupId: it.groupId, doc: doc++, qtty: 1, amount: 0 });
  }
  return lines;
}

const mockSource = {
  groups: async () => MOCK_GROUPS,
  objects: async () => MOCK_OBJECTS,
  salesByGroup: async (from, to) => daysBetween(from, to).flatMap((day) => MOCK_OBJECTS.flatMap((o) =>
    mockLines(day, o.id).map((l) => ({ day, objectId: o.id, groupId: l.groupId, amount: l.amount })))),
  saleLines: async (date, objectIds) => MOCK_OBJECTS.filter((o) => !objectIds || objectIds.includes(o.id)).flatMap((o) => mockLines(date, o.id)),
  async topItems(from, to, objectIds, limit = 15) {
    const byItem = new Map();
    for (const day of daysBetween(from, to)) {
      for (const l of await mockSource.saleLines(day, objectIds)) {
        const r = byItem.get(l.goodId) || { goodId: l.goodId, name: l.name, code: l.code, groupId: l.groupId, qtty: 0, amount: 0 };
        r.qtty += l.qtty; r.amount += l.amount;
        byItem.set(l.goodId, r);
      }
    }
    return [...byItem.values()].sort((a, b) => b.amount - a.amount).slice(0, limit);
  },
};

// ---- AI отчет v2: артикули, наличности, доставки, трансфери, връщания
const vat = (v) => (data.settings.withVat ? v : round2(v / 1.2));
const periodOf = (day, by) => (by === "day" ? day : day.slice(0, 7));

// Движенията за един ден: доставки в понеделник (обект 1), трансфер 1 → 2 на 1-во число, връщане на 15-то
function mockMoves(day) {
  const d = parse(day), out = [];
  const add = (operType, objectId, it, qtty, partnerId) => out.push({ operType, objectId, goodId: it.id, partnerId, qtty,
    value: qtty * vat(it.cost), amount: qtty * vat(it.price) });
  if (d.getDay() === 1) {
    for (const it of MOCK_ITEMS.filter((i) => i.type === 0)) add(1, 1, it, it.groupId === 1 ? 1 : 5, d.getDate() % 2 ? 11 : 12);
  }
  if (d.getDate() === 1) { add(8, 1, itemById.get(4), 3, 1); add(7, 2, itemById.get(4), 3, 1); }
  if (d.getDate() === 15 && d.getMonth() % 3 === 0) add(34, 1, itemById.get(7), 1, 1);
  return out;
}

Object.assign(mockSource, {
  async productSales(from, to, by) {
    const rows = new Map();
    for (const day of daysBetween(from, to)) {
      for (const o of MOCK_OBJECTS) {
        for (const l of mockLines(day, o.id)) {
          const key = `${periodOf(day, by)}|${o.id}|${l.goodId}`;
          const r = rows.get(key) || { period: periodOf(day, by), objectId: o.id, goodId: l.goodId, qtty: 0, amount: 0, cost: 0, freeQtty: 0, noCostQtty: 0,
            zeroCost: 0, paidNoCostQtty: 0 };
          const it = itemById.get(l.goodId);
          r.qtty += l.qtty; r.amount += l.amount; r.cost += l.qtty * vat(it.cost);
          if (!l.amount) { r.freeQtty += l.qtty; r.zeroCost += l.qtty * vat(it.cost); }
          if (!it.cost) r.noCostQtty += l.qtty;
          if (!it.cost && l.amount) r.paidNoCostQtty += l.qtty;
          rows.set(key, r);
        }
      }
    }
    return [...rows.values()];
  },
  async productMoves(from, to) {
    const rows = new Map();
    for (const day of daysBetween(from, to)) {
      for (const m of mockMoves(day)) {
        const key = `${day.slice(0, 7)}|${m.operType}|${m.objectId}|${m.goodId}|${m.partnerId}`;
        const r = rows.get(key) || { period: day.slice(0, 7), operType: m.operType, objectId: m.objectId, goodId: m.goodId, partnerId: m.partnerId, qtty: 0, value: 0, amount: 0 };
        r.qtty += m.qtty; r.value += m.value; r.amount += m.amount;
        rows.set(key, r);
      }
    }
    return [...rows.values()];
  },
  async docCounts(from, to) {
    const rows = new Map();
    const add = (period, operType, docs, lines) => {
      const r = rows.get(`${period}|${operType}`) || { period, operType, docs: 0, lines: 0 };
      r.docs += docs; r.lines += lines;
      rows.set(`${period}|${operType}`, r);
    };
    for (const day of daysBetween(from, to)) {
      const m = day.slice(0, 7);
      for (const o of MOCK_OBJECTS) { const n = mockLines(day, o.id).length; if (n) add(m, 2, n, n); }
      const byType = {};
      for (const x of mockMoves(day)) (byType[x.operType] ||= []).push(x);
      for (const [t, xs] of Object.entries(byType)) add(m, Number(t), 1, xs.length);
      if (parse(day).getDay() === 3) add(m, 19, 1, 2); // поръчка в сряда — не движи стоката
    }
    return [...rows.values()];
  },
  goods: async () => MOCK_ITEMS.map((it) => ({ id: it.id, code: it.code, name: it.name, groupId: it.groupId, type: it.type,
    cost: it.cost, price: it.price, minQtty: it.groupId === 1 ? 1 : 0, normalQtty: it.groupId === 1 ? 3 : 0, deleted: false })),
  stock: async () => MOCK_OBJECTS.flatMap((o) => MOCK_ITEMS.filter((it) => it.type === 0).map((it) => {
    const qtty = ((it.id * 3 + o.id) % 7) + (o.id === 1 ? 2 : 0);
    return { objectId: o.id, goodId: it.id, qtty, value: qtty * vat(it.cost) };
  }).filter((r) => r.qtty)),
  suppliers: async () => MOCK_SUPPLIERS,
  // По артикул: последни продажби, продажби за 30/90/365 дни, връщания, последна доставка (демо: от 2 години назад)
  async productStats(to) {
    const t = parse(to), from = fmt(new Date(t.getFullYear() - 2, t.getMonth(), t.getDate()));
    const ago = (n) => fmt(new Date(t.getFullYear(), t.getMonth(), t.getDate() - n));
    const [d30, d90, d365] = [ago(29), ago(89), ago(364)];
    const st = new Map();
    const get = (id) => st.get(id) || st.set(id, { goodId: id, lastSale: null, lastPaidSale: null, paid30: 0, paid90: 0, paid365: 0, zero365: 0,
      zeroCost365: 0, returned365: 0, returnedAmount365: 0, lastPurchase: null, lastPurchasePrice: null }).get(id);
    for (const day of daysBetween(from, to)) {
      for (const o of MOCK_OBJECTS) {
        for (const l of mockLines(day, o.id)) {
          const x = get(l.goodId), it = itemById.get(l.goodId);
          x.lastSale = day;
          if (l.amount) {
            x.lastPaidSale = day;
            if (day >= d30) x.paid30 += l.qtty;
            if (day >= d90) x.paid90 += l.qtty;
            if (day >= d365) x.paid365 += l.qtty;
          } else if (day >= d365) { x.zero365 += l.qtty; x.zeroCost365 += l.qtty * vat(it.cost); }
        }
      }
      for (const m of mockMoves(day)) {
        const x = get(m.goodId);
        if (m.operType === 1) { x.lastPurchase = day; x.lastPurchasePrice = m.value / m.qtty; }
        if (m.operType === 34 && day >= d365) { x.returned365 += m.qtty; x.returnedAmount365 += m.amount; }
      }
    }
    return [...st.values()];
  },
  possibleDuplicates: async () => [],
  // демо: историята е от 2 години назад (както в productStats)
  historyStart: async () => { const t = new Date(); return fmt(new Date(t.getFullYear() - 2, t.getMonth(), t.getDate())); },
  permissions: async () => ({ db: { sysadmin: 0, dbOwner: 0, dbDataWriter: 0, dbDdlAdmin: 0 }, objects: [] }),
});

module.exports = { mockSource };
