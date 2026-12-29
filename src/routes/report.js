// Четене: състояние на програмата, отчет по дни, продажби за ден, история
const { MOCK, AUTH } = require("../config");
const { isDate, round2 } = require("../util");
const { data, EXPENSE_TYPES } = require("../data");
const { readHistory } = require("../history");
const { backupStatus } = require("../backup");
const { usersList } = require("../auth");
const { connectionInfo, dbStatus, checkConnection, source, fromDb, catalog, loadCatalog, columnForGroup, mappedColumns, syncRange } = require("../microinvest");
const { computeStats } = require("../stats");
const { exportReport } = require("../export");
const aiExport = require("../ai-export");
const { applyCorrections } = require("../sales-corrections");

const checkPeriod = (from, to) => { if (!isDate(from) || !isDate(to) || from > to) throw new Error("Невалиден период"); };
const live = require("../live");
const { storeParam, objectIdsOf, storesView, refreshFloat, floatsAll, buildReport, planFor, columnsView } = require("../stores");

module.exports = {
  "GET /api/state": async (_, __, user) => {
    refreshFloat();
    let groups = catalog.groups, catalogError = null;
    try { groups = (await loadCatalog(false, user)).groups; } catch (e) { catalogError = e.message; }
    return { settings: data.settings, connection: connectionInfo(), revenueColumns: columnsView("revenue"), expenseColumns: columnsView("expense"),
      expenseTypes: EXPENSE_TYPES, groupMap: data.groupMap, groups, mappedColumns: mappedColumns(), catalogError, mock: MOCK,
      stores: storesView(), objects: catalog.objects, objectsError: catalog.objectsError,
      isAdmin: true, // до приложението стигат само администратори
      auth: { enabled: AUTH, user: user && { name: user.name }, users: AUTH ? usersList() : [] },
      backup: backupStatus(), db: dbStatus(), floats: floatsAll(), aiExport: aiExport.aiExportStatus() };
  },

  // Обновяване на живо: отворена връзка, по която идват промените на другите потребители
  "GET /api/events": async (_, __, ___, req, res) => {
    live.subscribe(req, res);
    return { stream: true };
  },

  "GET /api/report": async (q, _, user) => {
    const from = q.get("from"), to = q.get("to"), sel = storeParam(q.get("store"), true);
    if (!isDate(from) || !isDate(to) || from > to) throw new Error("Невалиден период");
    let syncError = null;
    // cached=1: обновяване след промяна от друг потребител — само липсващите дни, без последните 3
    const cachedOnly = q.get("cached") === "1";
    try { await syncRange(from, to, q.get("force") === "1", user, { cachedOnly }); } catch (e) { syncError = e.message; }
    refreshFloat();
    return { days: buildReport(from, to, sel), plan: planFor(sel, from, to), syncError, mappedColumns: mappedColumns(), floats: floatsAll(), backup: backupStatus(), db: dbStatus() };
  },

  // Продажбите от Microinvest за един ден и една колона — за проверка
  "GET /api/detail": async (q, _, user) => {
    const date = q.get("date"), col = q.get("col"), sel = storeParam(q.get("store"), true);
    if (!isDate(date)) throw new Error("Невалидна дата");
    await loadCatalog(false, user);
    const lines = await fromDb("detail", user, { trigger: "manual", from: date, to: date }, async () => {
      const r = await source.saleLines(date, objectIdsOf(sel));
      return [r, { rows: r.length }];
    });
    const byItem = new Map();
    for (const r of lines) {
      if (columnForGroup(String(r.groupId ?? "none")) !== col) continue;
      const key = String(r.goodId);
      const row = byItem.get(key) || { name: r.name ?? `Артикул ${key}`, code: r.code ?? "", qtty: 0, amount: 0, docs: new Set() };
      row.qtty += Number(r.qtty || 0);
      row.amount += Number(r.amount || 0);
      if (r.doc != null) row.docs.add(r.doc);
      byItem.set(key, row);
    }
    return { lines: [...byItem.values()].map((r) => ({ ...r, qtty: round2(r.qtty), amount: round2(r.amount), docs: [...r.docs] }))
      .sort((a, b) => b.amount - a.amount) };
  },

  // Статистика за периода (сравнения, графики, най-продавани, магазини)
  "GET /api/stats": async (q, _, user) => {
    checkPeriod(q.get("from"), q.get("to"));
    return { ...(await computeStats(q.get("from"), q.get("to"), q.get("store"), user)), db: dbStatus() };
  },

  // Отчет за периода като Excel файл
  "GET /api/export.xlsx": async (q, _, user) => {
    checkPeriod(q.get("from"), q.get("to"));
    const { name, buffer } = await exportReport(q.get("from"), q.get("to"), q.get("store"), user);
    return { file: { name, buffer, type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" } };
  },

  // AI отчет: генерира го сега (бутон „Обнови AI отчет“)
  "POST /api/ai-export": async (_, __, user) => {
    const st = await aiExport.generate(user);
    if (st.error) throw new Error("AI отчетът не е обновен: " + st.error);
    return { aiExport: st };
  },

  // Корекции в Microinvest на вече изтеглени продажби: прилагат се само с потвърждение (бутон в Настройки)
  "POST /api/sales-corrections/apply": async (_, __, user) => {
    await applyCorrections(user);
    return { aiExport: aiExport.aiExportStatus() };
  },

  // Проверка на връзката с базата сега (бутон „Опитай отново“)
  "POST /api/db-check": async () => ({ db: await checkConnection() }),

  "GET /api/history": async (q) => {
    const from = q.get("from"), to = q.get("to"), kind = q.get("kind");
    if (!isDate(from) || !isDate(to) || from > to) throw new Error("Невалиден период");
    return readHistory(from, to, kind === "change" || kind === "sync" ? kind : null);
  },
};
