// Стъпка 0 за AI експорт v2: какви данни има в базата на Microinvest Склад Про.
// САМО ЧЕТЕ: всяка заявка е SELECT (проверява се преди изпълнение), с NOLOCK — не блокира работата.
// Не чете лични данни: от Partners само броя; бележките към операциите — само дали са попълнени.
//
// Пускане на сървъра, в папката на програмата (ползва връзката от .env — потребителя payroll_report):
//   node scripts/discover-microinvest.js
// По желание с администратор, за да се видят и таблиците, до които payroll_report още няма достъп
// (паролата се подава само в средата, не се записва никъде):
//   set DISCOVER_USER=sa& set DISCOVER_PASSWORD=...& node scripts/discover-microinvest.js
// Резултатът е във файл discovery-ГГГГ-ММ-ДД.json в текущата папка — изпратете го за анализ.
// Заявките обхващат последните 24 месеца; на голяма база може да отнемат минута-две —
// по-добре извън работно време.
const fs = require("fs");
const path = require("path");
try { process.loadEnvFile(path.join(__dirname, "..", ".env")); } catch {}
const sql = require("mssql");

const e = process.env;
const [server, instanceName] = String(e.MI_SQL_SERVER || "localhost").split("\\");
const config = {
  server, database: e.MI_SQL_DATABASE,
  user: e.DISCOVER_USER || e.MI_SQL_USER, password: e.DISCOVER_USER ? e.DISCOVER_PASSWORD : e.MI_SQL_PASSWORD,
  port: e.MI_SQL_PORT ? Number(e.MI_SQL_PORT) : undefined,
  options: { instanceName, encrypt: e.MI_SQL_ENCRYPT === "1", trustServerCertificate: true, readOnlyIntent: true },
  pool: { max: 1, min: 0 }, connectionTimeout: 15000, requestTimeout: 300000,
};

// Таблиците, които проверяваме (съществуват ли, колони, достъп)
const TABLES = ["Operations", "Goods", "GoodsGroups", "Objects", "Store", "Partners", "VATGroups", "Payments",
  "Lots", "Users", "UsersGroups", "PartnersGroups", "ObjectsGroups", "Documents", "PriceRules", "Currencies", "System", "Configuration"];

// Таблици, до които може да има права само над някои колони
const PARTIAL = { Partners: ["ID", "Code", "Company"] };

let pool;
const out = { generatedAt: new Date().toISOString(), database: config.database, login: config.user, tables: {}, checks: {}, errors: {} };

async function q(name, text) {
  const t = text.trim().toUpperCase();
  if (!(t.startsWith("SELECT") || t.startsWith("WITH"))) throw new Error(`${name}: позволени са само SELECT заявки`);
  if (/\b(INSERT|UPDATE|DELETE|MERGE|DROP|ALTER|CREATE|EXEC|GRANT|TRUNCATE)\b/i.test(text)) throw new Error(`${name}: забранена дума в заявката`);
  const t0 = Date.now();
  try {
    const r = await pool.request().query(`SET TRANSACTION ISOLATION LEVEL READ UNCOMMITTED;\n${text}`);
    console.log(`  ✓ ${name} (${Date.now() - t0} ms, ${r.recordset?.length ?? 0} реда)`);
    return r.recordset;
  } catch (err) {
    out.errors[name] = err.message;
    console.log(`  ✗ ${name}: ${err.message}`);
    return null;
  }
}

const cols = (t) => out.tables[t]?.columns || [];
const has = (t, c) => cols(t).some((x) => x.toLowerCase() === c.toLowerCase());
const col = (t, c) => cols(t).find((x) => x.toLowerCase() === c.toLowerCase());
const sumIf = (t, c, cond, alias) => (has(t, c) ? `SUM(CASE WHEN ${cond.replace("$", `o.[${col(t, c)}]`)} THEN 1 ELSE 0 END) AS ${alias}` : `NULL AS ${alias}`);

async function main() {
  if (!config.database || !config.user) throw new Error("Няма MI_SQL_DATABASE / MI_SQL_USER в .env");
  console.log(`Връзка: ${server}${instanceName ? "\\" + instanceName : ""}, база ${config.database}, потребител ${config.user}`);
  pool = await new sql.ConnectionPool(config).connect();

  // 1. Таблици: всички (ако има права за метаданни), после колоните на нужните — с TOP 0 (без данни)
  console.log("Таблици и колони:");
  const all = await q("allTables", `SELECT t.name AS name, SUM(p.rows) AS cnt FROM sys.tables t
    JOIN sys.partitions p ON p.object_id = t.object_id AND p.index_id IN (0, 1) GROUP BY t.name ORDER BY t.name`);
  if (all) out.allTables = all;
  for (const t of TABLES) {
    try {
      const r = await pool.request().query(`SELECT TOP 0 * FROM dbo.[${t}]`);
      out.tables[t] = { access: true, columns: Object.keys(r.recordset.columns) };
      console.log(`  ✓ ${t}: ${out.tables[t].columns.length} колони`);
    } catch (err) {
      // Права само над някои колони (напр. Partners: ID, Code, Company) — SELECT * се отказва
      const partial = PARTIAL[t] && await pool.request().query(`SELECT TOP 0 ${PARTIAL[t].join(", ")} FROM dbo.[${t}]`).then(() => true, () => false);
      if (partial) {
        out.tables[t] = { access: "columns", columns: PARTIAL[t] };
        console.log(`  ✓ ${t}: само колоните ${PARTIAL[t].join(", ")}`);
      } else {
        out.tables[t] = { access: false, error: err.message.slice(0, 200) };
        console.log(`  – ${t}: ${err.message.slice(0, 120)}`);
      }
    }
  }

  const O = "Operations";
  if (!out.tables[O]?.access) throw new Error("Няма достъп до Operations");
  const since = "DATEADD(month, -24, CAST(GETDATE() AS date))";
  const monthStart = "DATEFROMPARTS(YEAR(GETDATE()), MONTH(GETDATE()), 1)";
  const lastMonth = `o.[Date] >= DATEADD(month, -1, ${monthStart}) AND o.[Date] < ${monthStart}`;

  // 2. Видове операции: брой, период, знак, нулеви цени, попълнени ДДС и доставна цена
  console.log("Операции:");
  out.checks.operationTypesAll = await q("operationTypesAll", `SELECT o.OperType AS operType, COUNT(*) AS cnt,
      MIN(o.[Date]) AS firstDate, MAX(o.[Date]) AS lastDate FROM dbo.Operations o WITH (NOLOCK) GROUP BY o.OperType ORDER BY o.OperType`);
  out.checks.operationTypes24m = await q("operationTypes24m", `SELECT o.OperType AS operType, COUNT(*) AS cnt,
      ${has(O, "Sign") ? "MIN(o.[Sign]) AS signMin, MAX(o.[Sign]) AS signMax," : ""}
      SUM(CASE WHEN o.Qtty < 0 THEN 1 ELSE 0 END) AS negativeQtty,
      ${sumIf(O, "PriceOut", "ISNULL($, 0) = 0", "zeroPriceOut")}, ${sumIf(O, "VATOut", "ISNULL($, 0) <> 0", "vatOutFilled")},
      ${sumIf(O, "PriceIn", "ISNULL($, 0) = 0", "zeroPriceIn")}, ${sumIf(O, "VATIn", "ISNULL($, 0) <> 0", "vatInFilled")},
      ${sumIf(O, "Discount", "ISNULL($, 0) <> 0", "withDiscount")}, ${sumIf(O, "Note", "LEN(ISNULL($, '')) > 0", "withNote")},
      ${has(O, "PartnerID") ? "COUNT(DISTINCT o.PartnerID) AS partners," : ""}
      ${has(O, "OperatorID") ? "COUNT(DISTINCT o.OperatorID) AS operators," : ""}
      COUNT(DISTINCT o.GoodID) AS goods, COUNT(DISTINCT o.ObjectID) AS objects, COUNT(DISTINCT o.Acct) AS documents
    FROM dbo.Operations o WITH (NOLOCK) WHERE o.[Date] >= ${since} GROUP BY o.OperType ORDER BY o.OperType`);

  // 3. Продажби за миналия месец: PriceOut и VATOut поотделно — дали ДДС е отделно или вече в цената
  const amount = (p, v) => `SUM(o.Qtty * ISNULL(o.${p}, 0)) AS sum${p}, ${has(O, v) ? `SUM(o.Qtty * ISNULL(o.${v}, 0)) AS sum${v}, SUM(o.Qtty * (ISNULL(o.${p}, 0) + ISNULL(o.${v}, 0))) AS sum${p}Plus${v}` : `NULL AS sum${v}`}`;
  out.checks.salesLastMonth = await q("salesLastMonth", `SELECT o.ObjectID AS objectId, COUNT(*) AS cnt, SUM(o.Qtty) AS qtty,
      ${amount("PriceOut", "VATOut")}, ${has(O, "PriceIn") ? amount("PriceIn", "VATIn") : "NULL AS sumPriceIn"}
    FROM dbo.Operations o WITH (NOLOCK) WHERE o.OperType = 2 AND ${lastMonth} GROUP BY o.ObjectID ORDER BY o.ObjectID`);

  // 4. Примерни редове за ръчна сверка с документите в Microinvest (по номер на документ Acct).
  // Без партньор и бележки.
  const g = out.tables.Goods?.access;
  const pick = (t, list) => list.filter((c) => has(t, c)).map((c) => `o.[${col(t, c)}]`).join(", ");
  const opCols = pick(O, ["ID", "OperType", "Acct", "Date", "ObjectID", "GoodID", "Qtty", "Sign", "PriceIn", "VATIn", "PriceOut", "VATOut", "Discount", "Lot", "LotID", "SrcDocID"]);
  const goodCols = g ? ", " + ["Code", "Name", "PriceIn", "PriceOut1", "PriceOut2", "TaxGroup", "Type"].filter((c) => has("Goods", c)).map((c) => `g.[${col("Goods", c)}] AS good${c}`).join(", ") : "";
  out.checks.sampleRows = await q("sampleRows", `WITH r AS (SELECT ${opCols}${goodCols},
      ROW_NUMBER() OVER (PARTITION BY o.OperType ORDER BY o.[Date] DESC, o.Acct DESC) AS rn
      FROM dbo.Operations o WITH (NOLOCK) ${g ? "LEFT JOIN dbo.Goods g ON g.ID = o.GoodID" : ""} WHERE o.[Date] >= ${since})
    SELECT * FROM r WHERE rn <= 4 ORDER BY OperType, rn`);

  // 5. Обеми за AI експорта: продажби по артикул/обект/месец за 24 месеца и по ден за 90 дни
  out.checks.volumes = await q("volumes", `SELECT
      (SELECT COUNT(*) FROM (SELECT o.GoodID, o.ObjectID, YEAR(o.[Date]) y, MONTH(o.[Date]) m FROM dbo.Operations o WITH (NOLOCK)
         WHERE o.OperType = 2 AND o.[Date] >= ${since} GROUP BY o.GoodID, o.ObjectID, YEAR(o.[Date]), MONTH(o.[Date])) x) AS productObjectMonths24m,
      (SELECT COUNT(*) FROM (SELECT o.GoodID, o.ObjectID, CAST(o.[Date] AS date) d FROM dbo.Operations o WITH (NOLOCK)
         WHERE o.OperType = 2 AND o.[Date] >= DATEADD(day, -90, CAST(GETDATE() AS date)) GROUP BY o.GoodID, o.ObjectID, CAST(o.[Date] AS date)) x) AS productObjectDays90d,
      (SELECT COUNT(DISTINCT o.GoodID) FROM dbo.Operations o WITH (NOLOCK) WHERE o.OperType = 2 AND o.[Date] >= ${since}) AS goodsSold24m`);

  // 6. Артикули: брой, изтрити, видове, MIN/нормално количество, ДДС групи
  if (g) {
    const G = "Goods";
    out.checks.goods = await q("goods", `SELECT COUNT(*) AS total,
        ${has(G, "Deleted") ? "SUM(CASE WHEN g.Deleted <> 0 THEN 1 ELSE 0 END) AS deleted," : ""}
        ${has(G, "MinQtty") ? "SUM(CASE WHEN ISNULL(g.MinQtty, 0) <> 0 THEN 1 ELSE 0 END) AS withMinQtty," : ""}
        ${has(G, "NormalQtty") ? "SUM(CASE WHEN ISNULL(g.NormalQtty, 0) <> 0 THEN 1 ELSE 0 END) AS withNormalQtty," : ""}
        ${has(G, "PriceIn") ? "SUM(CASE WHEN ISNULL(g.PriceIn, 0) <> 0 THEN 1 ELSE 0 END) AS withPriceIn," : ""}
        COUNT(DISTINCT g.GroupID) AS groups FROM dbo.Goods g`);
    for (const c of ["Type", "TaxGroup", "Measure1"]) {
      if (has(G, c)) out.checks[`goodsBy${c}`] = await q(`goodsBy${c}`, `SELECT g.[${col(G, c)}] AS val, COUNT(*) AS goods FROM dbo.Goods g GROUP BY g.[${col(G, c)}] ORDER BY goods DESC`);
    }
  }

  // 7. Наличности по обект (ако има достъп)
  if (out.tables.Store?.access) {
    const S = "Store";
    out.checks.store = await q("store", `SELECT s.ObjectID AS objectId, COUNT(*) AS cnt, COUNT(DISTINCT s.GoodID) AS goods,
        SUM(s.Qtty) AS qtty, SUM(CASE WHEN s.Qtty < 0 THEN 1 ELSE 0 END) AS negativeRows,
        ${has(S, "Price") ? "SUM(s.Qtty * ISNULL(s.Price, 0)) AS valueAtPrice," : ""}
        ${has(S, "LotID") ? "COUNT(DISTINCT s.LotID) AS lots," : ""} 0 AS x
      FROM dbo.Store s WITH (NOLOCK) GROUP BY s.ObjectID ORDER BY s.ObjectID`);
  }

  // 8. Малки справочни таблици без лични данни
  if (out.tables.Objects?.access) out.checks.objects = await q("objects", "SELECT ID AS id, Code AS code, Name AS name FROM dbo.Objects");
  if (out.tables.VATGroups?.access) out.checks.vatGroups = await q("vatGroups", "SELECT * FROM dbo.VATGroups");
  if (out.tables.Partners?.access) out.checks.partners = await q("partners", "SELECT COUNT(ID) AS total FROM dbo.Partners");
  if (out.tables.Payments?.access) out.checks.payments = await q("payments", `SELECT ${has("Payments", "OperType") ? "p.OperType AS operType," : ""} COUNT(*) AS cnt
    FROM dbo.Payments p WITH (NOLOCK) ${has("Payments", "OperType") ? "GROUP BY p.OperType" : ""}`);
  if (out.tables.Currencies?.access) out.checks.currencies = await q("currencies", "SELECT * FROM dbo.Currencies");

  // 9. Уточнения (след първата проверка)
  console.log("Уточнения:");
  // Валута по години: дали старите операции са в лева (преди 2026) — за 24-месечната история
  if (has(O, "CurrencyID")) out.checks.currencyByYear = await q("currencyByYear", `SELECT YEAR(o.[Date]) AS yr, o.OperType AS operType,
      o.CurrencyID AS currencyId, ${has(O, "CurrencyRate") ? "o.CurrencyRate AS rate," : ""} COUNT(*) AS cnt,
      AVG(CASE WHEN o.PriceOut > 0 THEN o.PriceOut END) AS avgPriceOut, AVG(CASE WHEN o.PriceIn > 0 THEN o.PriceIn END) AS avgPriceIn
    FROM dbo.Operations o WITH (NOLOCK) WHERE o.OperType IN (1, 2)
    GROUP BY YEAR(o.[Date]), o.OperType, o.CurrencyID${has(O, "CurrencyRate") ? ", o.CurrencyRate" : ""} ORDER BY yr, operType`);
  // Артикулите с вид, различен от обикновена стока (услуги и др.)
  if (g) out.checks.goodsSpecialTypes = await q("goodsSpecialTypes", `SELECT g.ID AS id, g.Code AS code, g.Name AS name, g.[Type] AS type,
      g.PriceIn AS priceIn, g.PriceOut2 AS priceOut2 FROM dbo.Goods g WHERE ISNULL(g.[Type], 0) <> 0 ORDER BY g.[Type], g.ID`);
  // Продажби без доставна цена и с нулева продажна цена: кои артикули (за себестойността и „нулевите изписвания“)
  if (g) {
    for (const [name, cond] of [["salesZeroCost", "ISNULL(o.PriceIn, 0) = 0"], ["salesZeroPrice", "ISNULL(o.PriceOut, 0) = 0"]]) {
      out.checks[name] = await q(name, `SELECT TOP 25 o.GoodID AS goodId, g.Code AS code, g.Name AS name, g.[Type] AS type, COUNT(*) AS cnt,
          SUM(o.Qtty) AS qtty, SUM(o.Qtty * o.PriceOut) AS revenue, MAX(o.[Date]) AS lastDate
        FROM dbo.Operations o WITH (NOLOCK) LEFT JOIN dbo.Goods g ON g.ID = o.GoodID
        WHERE o.OperType = 2 AND ${cond} AND o.[Date] >= ${since}
        GROUP BY o.GoodID, g.Code, g.Name, g.[Type] ORDER BY cnt DESC`);
    }
  }
  // Документите от видове 4, 19 и 34: какво са (по 5 последни, с брой редове и суми; партньорът само като номер)
  out.checks.docsByType = await q("docsByType", `WITH d AS (SELECT o.OperType AS operType, o.Acct AS acct, MIN(o.[Date]) AS date, MIN(o.ObjectID) AS objectId,
      MAX(o.ObjectID) AS objectId2, MIN(o.PartnerID) AS partnerId, COUNT(*) AS lines, SUM(o.Qtty) AS qtty,
      SUM(CASE WHEN o.Qtty < 0 THEN 1 ELSE 0 END) AS negLines, SUM(o.Qtty * o.PriceIn) AS valueIn, SUM(o.Qtty * o.PriceOut) AS valueOut,
      SUM(o.Discount) AS sumDiscount, ROW_NUMBER() OVER (PARTITION BY o.OperType ORDER BY MIN(o.[Date]) DESC, o.Acct DESC) AS rn
    FROM dbo.Operations o WITH (NOLOCK) WHERE o.OperType IN (4, 19, 34) GROUP BY o.OperType, o.Acct)
    SELECT * FROM d WHERE rn <= 5 ORDER BY operType, rn`);
  // Ревизия (вид 4): Qtty и Discount спрямо наличността сега — какво точно пазят
  if (out.tables.Store?.access) out.checks.revisionVsStore = await q("revisionVsStore", `SELECT TOP 15 o.Acct AS acct, o.GoodID AS goodId,
      o.Qtty AS qtty, o.Discount AS discount, o.PriceIn AS priceIn, s.Qtty AS storeQttyNow
    FROM dbo.Operations o WITH (NOLOCK) LEFT JOIN dbo.Store s ON s.GoodID = o.GoodID AND s.ObjectID = o.ObjectID
    WHERE o.OperType = 4 ORDER BY o.[Date] DESC, o.ID DESC`);
  // Плащания: начин (Mode), вид (Type), с падеж, суми за последните 12 месеца
  if (out.tables.Payments?.access) out.checks.paymentsDetail = await q("paymentsDetail", `SELECT p.OperType AS operType, p.Mode AS mode, p.[Type] AS type,
      p.[Sign] AS sign, COUNT(*) AS cnt, SUM(p.Qtty) AS amount, SUM(CASE WHEN p.EndDate IS NOT NULL THEN 1 ELSE 0 END) AS withEndDate,
      MIN(p.[Date]) AS firstDate, MAX(p.[Date]) AS lastDate
    FROM dbo.Payments p WITH (NOLOCK) WHERE p.[Date] >= DATEADD(month, -12, CAST(GETDATE() AS date))
    GROUP BY p.OperType, p.Mode, p.[Type], p.[Sign] ORDER BY p.OperType, cnt DESC`);
  // Доставки за 12 месеца: стойност по документи срещу платеното (за „платено/дължимо“)
  if (out.tables.Payments?.access) out.checks.deliveriesVsPayments = await q("deliveriesVsPayments", `SELECT
      (SELECT SUM(o.Qtty * o.PriceIn) FROM dbo.Operations o WITH (NOLOCK) WHERE o.OperType = 1 AND o.[Date] >= DATEADD(month, -12, CAST(GETDATE() AS date))) AS deliveriesValue,
      (SELECT SUM(p.Qtty) FROM dbo.Payments p WITH (NOLOCK) WHERE p.OperType = 1 AND p.[Date] >= DATEADD(month, -12, CAST(GETDATE() AS date))) AS deliveriesPaid`);
  // Полета в номенклатурата, които може да носят марка или категория (Catalog1-3, Name2, Description)
  if (g) {
    const fields = ["Catalog1", "Catalog2", "Catalog3", "Name2", "Description", "BarCode1"].filter((c) => has("Goods", c));
    out.checks.goodsFieldsFilled = await q("goodsFieldsFilled", `SELECT ${fields.map((c) => `SUM(CASE WHEN DATALENGTH(g.[${c}]) > 0 THEN 1 ELSE 0 END) AS [${c}]`).join(", ")} FROM dbo.Goods g`);
    for (const c of ["Catalog1", "Catalog2", "Catalog3"].filter((x) => has("Goods", x))) {
      out.checks[`goods${c}Values`] = await q(`goods${c}Values`, `SELECT TOP 15 g.[${c}] AS val, COUNT(*) AS goods FROM dbo.Goods g
        WHERE LEN(LTRIM(ISNULL(g.[${c}], ''))) > 0 GROUP BY g.[${c}] ORDER BY goods DESC`);
    }
  }
}

main()
  .catch((err) => { out.fatal = err.message; console.error("Грешка:", err.message); process.exitCode = 1; })
  .finally(async () => {
    await pool?.close().catch(() => {});
    const d = new Date(), p = (n) => String(n).padStart(2, "0");
    const file = path.resolve(`discovery-${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}.json`);
    fs.writeFileSync(file, JSON.stringify(out, null, 1));
    console.log(`\nРезултатът е в ${file}`);
  });
