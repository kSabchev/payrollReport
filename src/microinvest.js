// База на Microinvest Склад Про (SQL Server), само за четене: Operations, Goods, GoodsGroups, Objects,
// а за AI отчета и Store (наличности) и Partners (само ID, Code, Company на доставчиците).
// Продажбите се сумират в базата по ден, обект и група и се пазят в data.cache.
const { MOCK, RECENT_DAYS } = require("./config");
const { fmt, daysBetween, round2 } = require("./util");
const { data, saveData } = require("./data");
const { logHistory, who } = require("./history");

const sql = MOCK ? null : require("mssql");

// Сървърът може да е "localhost" или "localhost\SQLEXPRESS" (именувана инстанция)
function sqlConfig() {
  const e = process.env;
  const [server, instanceName] = String(e.MI_SQL_SERVER || "localhost").split("\\");
  return {
    server, database: e.MI_SQL_DATABASE, user: e.MI_SQL_USER, password: e.MI_SQL_PASSWORD,
    port: e.MI_SQL_PORT ? Number(e.MI_SQL_PORT) : undefined,
    options: { instanceName, encrypt: e.MI_SQL_ENCRYPT === "1", trustServerCertificate: true },
    pool: { max: 3, min: 0, idleTimeoutMillis: 60000 },
    connectionTimeout: 10000, requestTimeout: 60000,
  };
}

function connectionInfo() {
  if (MOCK) return { mock: true };
  const e = process.env;
  return { server: e.MI_SQL_SERVER || "localhost", database: e.MI_SQL_DATABASE || "", user: e.MI_SQL_USER || "",
    configured: !!(e.MI_SQL_DATABASE && e.MI_SQL_USER && e.MI_SQL_PASSWORD) };
}

function friendlySqlError(e) {
  const c = connectionInfo();
  if (e.code === "ELOGIN") return `SQL Server отказа входа на „${c.user}“. Проверете потребителя и паролата в .env и дали има достъп до базата ${c.database}.`;
  const instance = c.server.includes("\\") && !process.env.MI_SQL_PORT;
  if (e.code === "EINSTLOOKUP" || (instance && ["ESOCKET", "ETIMEOUT"].includes(e.code)))
    return `Не е намерена инстанцията ${c.server}. Пуснете услугата SQL Server Browser или задайте MI_SQL_PORT в .env, и проверете дали е включен протоколът TCP/IP (SQL Server Configuration Manager).`;
  if (e.code === "ESOCKET" || e.code === "ETIMEOUT") return `Няма връзка със SQL Server на ${c.server}. Проверете дали е включен протоколът TCP/IP (SQL Server Configuration Manager) и порта.`;
  return `Грешка от базата: ${e.message}`;
}

// ---------------------------------------------------------------- Състояние на връзката
// Връзката е „прекъсната“ само при грешки при свързване (вход, мрежа, таймаут) или липсваща
// настройка — не при грешка в отделна заявка (напр. липсващи права над една таблица).
const CONNECTION_ERRORS = new Set(["ELOGIN", "ESOCKET", "ETIMEOUT", "EINSTLOOKUP", "ECONNCLOSED", "ENOTOPEN", "EDRIVER", "ENOTCONFIGURED"]);
const db = { error: null, since: null, lastOk: data.dbLastOk || null };

function markOk() {
  const now = new Date().toISOString();
  if (db.error) logHistory({ kind: "sync", what: "connection", restored: true, text: "Връзката с базата е възстановена" });
  Object.assign(db, { error: null, since: null, lastOk: now });
  data.dbLastOk = now; // пази се при следващия запис на данните
}

function markDown(message) {
  if (!db.error) {
    db.since = new Date().toISOString();
    logHistory({ kind: "sync", what: "connection", error: message });
  }
  db.error = message;
}

function dbStatus() {
  if (MOCK) return { mock: true };
  return { configured: connectionInfo().configured, ok: !db.error, error: db.error, since: db.since, lastOk: db.lastOk };
}

let pool = null;
async function query(text, params = {}) {
  if (!connectionInfo().configured) {
    const msg = "Връзката с базата не е настроена. Попълнете MI_SQL_DATABASE, MI_SQL_USER и MI_SQL_PASSWORD в .env и рестартирайте програмата.";
    markDown(msg);
    throw new Error(msg);
  }
  try {
    pool ||= new sql.ConnectionPool(sqlConfig()).connect();
    const req = (await pool).request();
    for (const [k, [type, v]] of Object.entries(params)) req.input(k, type, v);
    const rows = (await req.query(text)).recordset;
    markOk();
    return rows;
  } catch (e) {
    console.error("SQL:", e.code || "", e.message);
    const p = pool; pool = null; (await p?.catch(() => null))?.close().catch(() => {});
    const msg = friendlySqlError(e);
    if (CONNECTION_ERRORS.has(e.code) || CONNECTION_ERRORS.has(e.originalError?.code)) markDown(msg);
    throw new Error(msg);
  }
}

// Проверка на връзката (SELECT 1), без запис в историята освен при промяна на състоянието
async function checkConnection() {
  if (MOCK) return dbStatus();
  try { await query("SELECT 1 AS ok"); } catch {}
  return dbStatus();
}

// При стартиране и после на всеки 5 минути, за да се знае „от кога“ няма връзка
function startConnectionChecks() {
  if (MOCK) return;
  setTimeout(checkConnection, 2000).unref();
  setInterval(checkConnection, 5 * 60 * 1000).unref();
}

// Датите се подават като параметри от тип date, без превръщане от текст в SQL.
// Драйверът праща Date в UTC, затова денят се създава в UTC и се чете обратно в UTC.
const toSqlDate = (s) => { const [y, m, d] = s.split("-").map(Number); return new Date(Date.UTC(y, m - 1, d)); };
const fromSqlDate = (d) => d.toISOString().slice(0, 10);
const shiftDate = (s, n) => { const d = toSqlDate(s); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };

// Общи условия: вид операция, период (дати като "YYYY-MM-DD"), обекти (null = всички)
function salesFilter(from, to, objectIds = null) {
  const s = data.settings;
  const params = { from: [sql.Date, toSqlDate(from)], to: [sql.Date, toSqlDate(to)], vat: [sql.Bit, s.withVat] };
  const types = s.operationTypes.map((t, i) => { params["t" + i] = [sql.Int, t]; return "@t" + i; });
  let where = `o.OperType IN (${types.join(", ")})
    AND o.[Date] >= @from AND o.[Date] < DATEADD(day, 1, @to)`;
  if (objectIds) {
    const objs = objectIds.map((id, i) => { params["o" + i] = [sql.Int, id]; return "@o" + i; });
    where += ` AND o.ObjectID IN (${objs.join(", ") || "NULL"})`;
  }
  return { where, params };
}
// Реалната цена на продажбата (с корекциите от панела за продажба), с или без ДДС
const AMOUNT = "o.Qtty * (o.PriceOut + CASE WHEN @vat = 1 THEN o.VATOut ELSE 0 END)";
// Себестойността на реда (средната доставна цена към момента на операцията)
const COST = "o.Qtty * (o.PriceIn + CASE WHEN @vat = 1 THEN o.VATIn ELSE 0 END)";
const PERIOD = { month: "CONVERT(char(7), o.[Date], 120)", day: "CONVERT(char(10), o.[Date], 120)" };
const RANGE = "o.[Date] >= @from AND o.[Date] < DATEADD(day, 1, @to)";
const rangeParams = (from, to) => ({ from: [sql.Date, toSqlDate(from)], to: [sql.Date, toSqlDate(to)], vat: [sql.Bit, data.settings.withVat] });

const sqlSource = {
  groups: () => query("SELECT ID AS id, Code AS code, Name AS name FROM GoodsGroups"),
  objects: () => query("SELECT ID AS id, Code AS code, Name AS name FROM Objects"),

  // [{ day, objectId, groupId, amount }] за всички обекти
  async salesByGroup(from, to) {
    const { where, params } = salesFilter(from, to);
    const rows = await query(`SELECT CAST(o.[Date] AS date) AS day, o.ObjectID AS objectId, g.GroupID AS groupId, SUM(${AMOUNT}) AS amount
      FROM Operations o LEFT JOIN Goods g ON g.ID = o.GoodID
      WHERE ${where}
      GROUP BY CAST(o.[Date] AS date), o.ObjectID, g.GroupID`, params);
    return rows.map((r) => ({ ...r, day: fromSqlDate(r.day) }));
  },

  // [{ goodId, name, code, groupId, doc, qtty, amount }] за един ден и дадени обекти (null = всички)
  saleLines(date, objectIds) {
    const { where, params } = salesFilter(date, date, objectIds);
    return query(`SELECT o.GoodID AS goodId, g.Name AS name, g.Code AS code, g.GroupID AS groupId, o.Acct AS doc,
        SUM(o.Qtty) AS qtty, SUM(${AMOUNT}) AS amount
      FROM Operations o LEFT JOIN Goods g ON g.ID = o.GoodID
      WHERE ${where}
      GROUP BY o.GoodID, g.Name, g.Code, g.GroupID, o.Acct`, params);
  },

  // Най-продаваните артикули за период: [{ goodId, name, code, groupId, qtty, amount }]
  topItems(from, to, objectIds, limit = 15) {
    const { where, params } = salesFilter(from, to, objectIds);
    params.top = [sql.Int, limit];
    return query(`SELECT TOP (@top) o.GoodID AS goodId, g.Name AS name, g.Code AS code, g.GroupID AS groupId,
        SUM(o.Qtty) AS qtty, SUM(${AMOUNT}) AS amount
      FROM Operations o LEFT JOIN Goods g ON g.ID = o.GoodID
      WHERE ${where}
      GROUP BY o.GoodID, g.Name, g.Code, g.GroupID
      ORDER BY SUM(${AMOUNT}) DESC`, params);
  },

  // ---- AI отчет v2 (артикули). Само SELECT; видовете операции и периодите са фиксирани в кода.
  // Продажби (вид 2) по период ("month" = "YYYY-MM", "day" = "YYYY-MM-DD"), обект и артикул:
  // [{ period, objectId, goodId, qtty, amount, cost, freeQtty, noCostQtty, zeroCost, paidNoCostQtty }]
  // free = на цена 0 (подаръци или изписване); paid = с положителна продажна цена
  productSales(from, to, by) {
    const p = PERIOD[by];
    if (!p) throw new Error(`Непознат период: ${by}`);
    return query(`SELECT ${p} AS period, o.ObjectID AS objectId, o.GoodID AS goodId, SUM(o.Qtty) AS qtty,
        SUM(${AMOUNT}) AS amount, SUM(${COST}) AS cost,
        SUM(CASE WHEN o.PriceOut = 0 THEN o.Qtty ELSE 0 END) AS freeQtty,
        SUM(CASE WHEN o.PriceIn = 0 THEN o.Qtty ELSE 0 END) AS noCostQtty,
        SUM(CASE WHEN o.PriceOut = 0 THEN ${COST} ELSE 0 END) AS zeroCost,
        SUM(CASE WHEN o.PriceOut <> 0 AND o.PriceIn = 0 THEN o.Qtty ELSE 0 END) AS paidNoCostQtty
      FROM Operations o
      WHERE o.OperType = 2 AND ${RANGE}
      GROUP BY ${p}, o.ObjectID, o.GoodID`, rangeParams(from, to));
  },

  // Доставки (1), трансфери (7 — влиза, 8 — излиза) и връщания (34) по месец, вид, обект, артикул и партньор
  productMoves(from, to) {
    const p = PERIOD.month;
    return query(`SELECT ${p} AS period, o.OperType AS operType, o.ObjectID AS objectId, o.GoodID AS goodId, o.PartnerID AS partnerId,
        SUM(o.Qtty) AS qtty, SUM(${COST}) AS value, SUM(${AMOUNT}) AS amount
      FROM Operations o
      WHERE o.OperType IN (1, 7, 8, 34) AND ${RANGE}
      GROUP BY ${p}, o.OperType, o.ObjectID, o.GoodID, o.PartnerID`, rangeParams(from, to));
  },

  // По артикул за цялата история до @to: последна продажба (и с положителна цена), продажби с положителна
  // цена за 30/90/365 дни, на цена 0 и връщания за 365 дни, последна доставка (дата и доставна цена)
  productStats(to) {
    const params = { ...rangeParams(to, to), d30: [sql.Date, toSqlDate(shiftDate(to, -29))], d90: [sql.Date, toSqlDate(shiftDate(to, -89))],
      d365: [sql.Date, toSqlDate(shiftDate(to, -364))] };
    const paid = "o.OperType = 2 AND o.PriceOut <> 0";
    return query(`SELECT s.goodId, s.lastSale, s.lastPaidSale, s.paid30, s.paid90, s.paid365, s.zero365, s.zeroCost365,
        s.returned365, s.returnedAmount365, s.lastPurchase, lp.price AS lastPurchasePrice
      FROM (SELECT o.GoodID AS goodId,
          MAX(CASE WHEN o.OperType = 2 THEN o.[Date] END) AS lastSale,
          MAX(CASE WHEN ${paid} THEN o.[Date] END) AS lastPaidSale,
          SUM(CASE WHEN ${paid} AND o.[Date] >= @d30 THEN o.Qtty ELSE 0 END) AS paid30,
          SUM(CASE WHEN ${paid} AND o.[Date] >= @d90 THEN o.Qtty ELSE 0 END) AS paid90,
          SUM(CASE WHEN ${paid} AND o.[Date] >= @d365 THEN o.Qtty ELSE 0 END) AS paid365,
          SUM(CASE WHEN o.OperType = 2 AND o.PriceOut = 0 AND o.[Date] >= @d365 THEN o.Qtty ELSE 0 END) AS zero365,
          SUM(CASE WHEN o.OperType = 2 AND o.PriceOut = 0 AND o.[Date] >= @d365 THEN ${COST} ELSE 0 END) AS zeroCost365,
          SUM(CASE WHEN o.OperType = 34 AND o.[Date] >= @d365 THEN o.Qtty ELSE 0 END) AS returned365,
          SUM(CASE WHEN o.OperType = 34 AND o.[Date] >= @d365 THEN ${AMOUNT} ELSE 0 END) AS returnedAmount365,
          MAX(CASE WHEN o.OperType = 1 THEN o.[Date] END) AS lastPurchase
        FROM Operations o
        WHERE o.OperType IN (1, 2, 34) AND o.[Date] < DATEADD(day, 1, @to)
        GROUP BY o.GoodID) s
      LEFT JOIN (SELECT x.GoodID, x.price FROM (SELECT o.GoodID, o.PriceIn + CASE WHEN @vat = 1 THEN o.VATIn ELSE 0 END AS price,
          ROW_NUMBER() OVER (PARTITION BY o.GoodID ORDER BY o.[Date] DESC, o.ID DESC) AS rn
        FROM Operations o WHERE o.OperType = 1 AND o.[Date] < DATEADD(day, 1, @to)) x WHERE x.rn = 1) lp ON lp.GoodID = s.goodId`, params)
      .then((rows) => rows.map((r) => ({ ...r, lastSale: r.lastSale && fromSqlDate(r.lastSale), lastPaidSale: r.lastPaidSale && fromSqlDate(r.lastPaidSale),
        lastPurchase: r.lastPurchase && fromSqlDate(r.lastPurchase) })));
  },

  // Възможни дублирани редове: еднакъв вид, документ, обект, артикул, количество, цени и дата
  possibleDuplicates(from, to) {
    return query(`SELECT d.operType, COUNT(*) AS dupGroups, SUM(d.cnt) AS dupLines FROM (
        SELECT o.OperType AS operType, COUNT(*) AS cnt FROM Operations o WHERE ${RANGE}
        GROUP BY o.OperType, o.Acct, o.ObjectID, o.GoodID, o.Qtty, o.PriceIn, o.PriceOut, o.[Date] HAVING COUNT(*) > 1) d
      GROUP BY d.operType`, rangeParams(from, to));
  },

  // Най-старата операция в базата — откъдето започва наличната история ("YYYY-MM-DD" или null)
  historyStart() {
    return query("SELECT MIN(o.[Date]) AS first FROM Operations o").then(([r]) => (r?.first ? fromSqlDate(r.first) : null));
  },

  // Права за запис на потребителя (за scripts/ai-check.js — проверка преди теста). Само чете системни функции:
  // роли, права върху базата и върху обектите, които потребителят вижда. Очаква се всичко да е 0/null.
  async permissions() {
    const perm = (p) => `HAS_PERMS_BY_NAME(DB_NAME(), 'DATABASE', '${p}')`;
    const [db] = await query(`SELECT IS_SRVROLEMEMBER('sysadmin') AS sysadmin, IS_ROLEMEMBER('db_owner') AS dbOwner,
        IS_ROLEMEMBER('db_datawriter') AS dbDataWriter, IS_ROLEMEMBER('db_ddladmin') AS dbDdlAdmin,
        ${["INSERT", "UPDATE", "DELETE", "ALTER", "CONTROL", "CREATE TABLE", "CREATE PROCEDURE", "EXECUTE"].map((p) => `${perm(p)} AS [${p}]`).join(", ")}`);
    const name = "QUOTENAME(SCHEMA_NAME(o.schema_id)) + '.' + QUOTENAME(o.name)";
    const objects = await query(`SELECT o.name AS name, RTRIM(o.type) AS type,
        HAS_PERMS_BY_NAME(${name}, 'OBJECT', 'INSERT') AS [INSERT], HAS_PERMS_BY_NAME(${name}, 'OBJECT', 'UPDATE') AS [UPDATE],
        HAS_PERMS_BY_NAME(${name}, 'OBJECT', 'DELETE') AS [DELETE], HAS_PERMS_BY_NAME(${name}, 'OBJECT', 'ALTER') AS [ALTER]
      FROM sys.objects o WHERE o.type IN ('U', 'V') AND o.is_ms_shipped = 0`);
    const procs = await query(`SELECT o.name AS name, RTRIM(o.type) AS type, HAS_PERMS_BY_NAME(${name}, 'OBJECT', 'EXECUTE') AS [EXECUTE]
      FROM sys.objects o WHERE o.type IN ('P', 'PC', 'X') AND o.is_ms_shipped = 0`);
    return { db, objects: [...objects, ...procs] };
  },

  // Брой документи по месец и вид операция: [{ period, operType, docs, lines }]
  docCounts(from, to) {
    const p = PERIOD.month;
    return query(`SELECT ${p} AS period, o.OperType AS operType, COUNT(DISTINCT o.Acct) AS docs, COUNT(*) AS lines
      FROM Operations o WHERE ${RANGE}
      GROUP BY ${p}, o.OperType`, rangeParams(from, to));
  },

  // Артикулите с движение от дадена дата или с наличност
  goods(from) {
    return query(`SELECT g.ID AS id, g.Code AS code, g.Name AS name, g.GroupID AS groupId, g.Type AS type,
        g.PriceIn AS cost, g.PriceOut2 AS price, g.MinQtty AS minQtty, g.NormalQtty AS normalQtty, g.Deleted AS deleted
      FROM Goods g
      WHERE g.ID IN (SELECT o.GoodID FROM Operations o WHERE o.[Date] >= @from)
         OR g.ID IN (SELECT s.GoodID FROM Store s WHERE s.Qtty <> 0)`, { from: [sql.Date, toSqlDate(from)] });
  },

  // Наличност сега по обект и артикул (стойност по средна доставна цена): [{ objectId, goodId, qtty, value }]
  stock() {
    return query(`SELECT s.ObjectID AS objectId, s.GoodID AS goodId, SUM(s.Qtty) AS qtty, SUM(s.Qtty * s.Price) AS value
      FROM Store s GROUP BY s.ObjectID, s.GoodID HAVING SUM(s.Qtty) <> 0`);
  },

  // Доставчиците (партньори с доставки от дадена дата) — само ID, код и фирма
  suppliers(from) {
    return query(`SELECT p.ID AS id, p.Code AS code, p.Company AS name FROM Partners p
      WHERE p.ID IN (SELECT o.PartnerID FROM Operations o WHERE o.OperType = 1 AND o.[Date] >= @from)`, { from: [sql.Date, toSqlDate(from)] });
  },
};

// Източникът на данни: истинската база или демо продажбите (с един и същ интерфейс)
const source = MOCK ? require("./mock").mockSource : sqlSource;

// Изпълнява четене от базата и го записва в историята: какво, кой, за колко време, грешка.
// fn връща [резултат, { rows, amount }].
async function fromDb(what, user, meta, fn) {
  const t0 = Date.now();
  try {
    const [result, info] = await fn();
    logHistory({ kind: "sync", ...who(user), what, ...meta, ...info, ms: Date.now() - t0 });
    return result;
  } catch (e) {
    logHistory({ kind: "sync", ...who(user), what, ...meta, ms: Date.now() - t0, error: e.message });
    throw e;
  }
}

// Основните групи по код; подгрупите (AER…, AES…) ги наследяват
const DEFAULT_GROUP_CODES = { AES: "service", AEU: "prima", AET: "phones", AER: "goods" };

// Групи артикули и обекти (кеширани 10 минути). Обектите не са задължителни:
// ако потребителят няма права над Objects, магазините се задават с номер на обекта.
// Обектът се променя на място, за да виждат промените и другите модули.
const catalog = { groups: [], objects: [], objectsError: null, loadedAt: 0 };

async function loadCatalog(force = false, user = null) {
  if (!force && Date.now() - catalog.loadedAt < 10 * 60 * 1000 && catalog.groups.length) return catalog;
  const trigger = force ? "manual" : "auto";
  const groups = await fromDb("groups", user, { trigger }, async () => {
    const g = await source.groups();
    return [g, { rows: g.length }];
  });
  let objects = [], objectsError = null;
  try {
    objects = await fromDb("objects", user, { trigger }, async () => {
      const o = await source.objects();
      return [o, { rows: o.length }];
    });
  } catch (e) { objectsError = e.message; }
  Object.assign(catalog, {
    groups: groups.map((g) => ({ id: g.id, code: String(g.code ?? "").trim(), name: g.name || `Група ${g.id}` }))
      .sort((a, b) => a.code.localeCompare(b.code)),
    objects: objects.map((o) => ({ id: o.id, code: String(o.code ?? "").trim(), name: o.name || `Обект ${o.id}` })).sort((a, b) => a.id - b.id),
    objectsError,
    loadedAt: Date.now(),
  });
  // При първа връзка свързва основните групи с колоните
  if (!MOCK && !data.groupMapSeeded) {
    for (const g of catalog.groups) if (DEFAULT_GROUP_CODES[g.code]) data.groupMap[g.id] = DEFAULT_GROUP_CODES[g.code];
    data.groupMapSeeded = true;
    saveData();
  }
  return catalog;
}

// Колона в Приходи за дадена група; подгрупите наследяват родителя (по код)
function columnForGroup(groupId) {
  const map = data.groupMap;
  if (map[groupId]) return map[groupId];
  const g = catalog.groups.find((x) => String(x.id) === String(groupId));
  if (g && g.code) {
    const parents = catalog.groups
      .filter((p) => p.code && p.code.length < g.code.length && g.code.startsWith(p.code) && map[p.id])
      .sort((a, b) => b.code.length - a.code.length);
    if (parents.length) return map[parents[0].id];
  }
  return data.settings.defaultRevenueColumn;
}

// Колоните в Приходи, които получават продажби от Microinvest
function mappedColumns() {
  const set = new Set(Object.values(data.groupMap));
  set.add(data.settings.defaultRevenueColumn);
  return [...set];
}

// Зарежда от базата дните, които липсват в кеша или са скорошни
// cachedOnly: без презареждане на последните дни — само дните, които още ги няма
async function syncRange(from, to, force, user, { cachedOnly = false } = {}) {
  const today = fmt(new Date());
  const recent = new Date(); recent.setDate(recent.getDate() - RECENT_DAYS);
  const recentFrom = fmt(recent);
  const need = daysBetween(from, to).filter((d) => d <= today && (force || !data.cache[d] || (!cachedOnly && d >= recentFrom)));
  if (!need.length) return;

  await loadCatalog(force, user);
  const [a, b] = [need[0], need[need.length - 1]];
  const rows = await fromDb("sales", user, { trigger: force ? "manual" : "auto", from: a, to: b, days: need.length }, async () => {
    const r = await source.salesByGroup(a, b);
    return [r, { rows: r.length, amount: round2(r.reduce((s, x) => s + Number(x.amount || 0), 0)) }];
  });
  const fresh = Object.fromEntries(need.map((d) => [d, { byObject: {}, fetchedAt: Date.now() }]));
  for (const r of rows) {
    if (!fresh[r.day]) continue;
    const byGroup = (fresh[r.day].byObject[String(r.objectId ?? "none")] ||= {});
    const gid = String(r.groupId ?? "none");
    byGroup[gid] = round2((byGroup[gid] || 0) + Number(r.amount || 0));
  }
  Object.assign(data.cache, fresh);
  saveData();
}

module.exports = {
  connectionInfo, dbStatus, checkConnection, startConnectionChecks,
  source, fromDb, catalog, loadCatalog, columnForGroup, mappedColumns, syncRange,
};
