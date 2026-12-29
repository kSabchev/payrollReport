// Корекции в Microinvest на вече изтеглени продажби (исторически разлики).
//
// Приложението пази продажбите по ден, обект и група и изтегля наново само последните RECENT_DAYS дни.
// При всеки AI отчет продажбите за целия период се изтеглят наново (само четене) и се сравняват със
// запазените. Разликите НЕ се записват автоматично: показват се в Настройки и в AI отчета и се
// прилагат само с бутона „Приеми корекциите“ — с резервно копие преди това и запис в историята
// (дата на продажбата, обект, група и колона, стара и нова стойност, разлика, кога е открита).
// Ръчно въведените приходи, разходите, бюджетите и оборотните пари не се пипат.
// Обичайното резервно копие е без продажбите (cache), затова преди прилагане старите стойности на
// засегнатите дни се записват в отделен файл backups/data-ГГГГ-ММ-ДД-ЧЧММСС-sales-cache.json
// (копира се и във втората папка / NAS). Връщане: scripts/restore-sales-cache.js.
//
// Видове разлики (kind):
// - reclassification — прекласифициране: в този ден и обект продажбите само са се преместили между групи артикули,
//   без да се промени нито сумата за деня, нито сумата по някоя колона (приходно направление). Не променя приходите;
// - correction — всичко останало (финансова корекция). Само тези водят до „неприети корекции“.
// Нулева обща разлика за периода НЕ е достатъчна — проверява се за всеки ден, обект и колона.
const { fmt, round2, daysBetween } = require("./util");
const { data, saveData } = require("./data");
const fs = require("fs");
const path = require("path");
const { RECENT_DAYS, BACKUP_DIR } = require("./config");
const { pad } = require("./util");
const { source, fromDb, catalog, columnForGroup } = require("./microinvest");
const { audit } = require("./history");
const { backup, friendlyFsError } = require("./backup");

let state = { checkedAt: null, from: null, to: null, list: [] };

// Ден → обект → група → сума (без закръгляне)
function aggregate(rows) {
  const out = {};
  for (const r of rows) {
    const o = String(r.objectId ?? "none"), g = String(r.groupId ?? "none");
    const day = ((out[r.day] ||= {})[o] ||= {});
    day[g] = (day[g] || 0) + Number(r.amount || 0);
  }
  return out;
}

const recentFrom = () => { const d = new Date(); d.setDate(d.getDate() - RECENT_DAYS); return fmt(d); };
const colName = (id) => data.revenueColumns.find((c) => c.id === id)?.name ?? id;
const groupName = (id) => catalog.groups.find((g) => String(g.id) === String(id))?.name ?? null;

// Има ли ръчно въведена стойност за колоната в този ден (тя остава, каквото и да е в Microinvest)
function manualFor(date, objectId, col) {
  const stores = data.stores.filter((st) => st.objectId == null || String(st.objectId) === objectId);
  return stores.some((st) => data.byStore[st.id]?.revenueManual?.[date]?.[col] != null);
}

// Изтегля продажбите за периода наново и ги сравнява със запазените. Нищо не променя в продажбите.
// Връща { rows } — свежите редове (ден, обект, група, сума) за проверките в AI отчета.
async function detectCorrections(from, to, user) {
  const rows = await fromDb("sales-full", user, { trigger: user ? "manual" : "auto", from, to }, async () => {
    const r = await source.salesByGroup(from, to);
    return [r, { rows: r.length, amount: round2(r.reduce((s, x) => s + Number(x.amount || 0), 0)) }];
  });
  const fresh = aggregate(rows), recent = recentFrom(), list = [];
  for (const date of daysBetween(from, to)) {
    const cached = data.cache[date];
    if (!cached || date >= recent) continue; // липсващите и последните дни се изтеглят и записват както досега
    const objs = new Set([...Object.keys(cached.byObject || {}), ...Object.keys(fresh[date] || {})]);
    for (const o of objs) {
      const oldG = cached.byObject?.[o] || {}, newG = fresh[date]?.[o] || {};
      for (const g of new Set([...Object.keys(oldG), ...Object.keys(newG)])) {
        const oldV = round2(oldG[g] || 0), newV = round2(newG[g] || 0);
        if (oldV === newV) continue;
        const col = columnForGroup(g);
        list.push({ date, objectId: o === "none" ? null : Number(o), groupId: g === "none" ? null : Number(g), group: groupName(g),
          column: col, columnName: colName(col), old: oldV, new: newV, diff: round2(newV - oldV),
          ...(manualFor(date, o, col) ? { manualValueKept: true } : {}) });
      }
    }
  }
  classify(list);
  // Кога е открита всяка разлика за първи път (пази се в data.json)
  const now = new Date().toISOString(), seen = (data.salesCorrections ||= {}), keys = new Set();
  let changed = false;
  for (const c of list) {
    const k = `${c.date}|${c.objectId}|${c.groupId}`;
    keys.add(k);
    if (!seen[k]) { seen[k] = now; changed = true; }
    c.detectedAt = seen[k];
  }
  for (const k of Object.keys(seen)) if (!keys.has(k)) { delete seen[k]; changed = true; }
  if (changed) saveData();
  state = { checkedAt: now, from, to, list };
  return { rows };
}

// Прекласифициране — само ако за деня и обекта: има поне едно намаление и едно увеличение (преместване между групи),
// а сумата за деня и сумата по всяка колона не са се променили
const ZERO = 0.005;
function classify(list) {
  const byDay = new Map();
  for (const c of list) { const k = `${c.date}|${c.objectId}`; (byDay.get(k) || byDay.set(k, []).get(k)).push(c); }
  for (const rows of byDay.values()) {
    const perCol = new Map();
    for (const c of rows) perCol.set(c.column, (perCol.get(c.column) || 0) + c.diff);
    const reclass = rows.some((c) => c.diff < 0) && rows.some((c) => c.diff > 0)
      && Math.abs(rows.reduce((a, c) => a + c.diff, 0)) < ZERO && [...perCol.values()].every((v) => Math.abs(v) < ZERO);
    for (const c of rows) c.kind = reclass ? "reclassification" : "correction";
  }
  return list;
}

// count/days/total — само финансовите корекции (kind correction); прекласифициранията — отделно; list — всички
function correctionsStatus(limit = 100) {
  const l = state.list, fin = l.filter((c) => c.kind !== "reclassification"), re = l.filter((c) => c.kind === "reclassification");
  return { checkedAt: state.checkedAt, count: fin.length, days: new Set(fin.map((c) => c.date)).size,
    total: round2(fin.reduce((s, c) => s + c.diff, 0)),
    reclassifications: { count: re.length, days: new Set(re.map((c) => c.date)).size },
    all: l.length, list: l.slice(0, limit), truncated: l.length > limit };
}

// Прилага откритите разлики: резервно копие, после записва свежите продажби само за тези дни.
async function applyCorrections(user) {
  const list = state.list;
  if (!list.length) throw new Error("Няма открити корекции. Първо обновете AI отчета.");
  let file = null, cacheFile = null;
  const days = [...new Set(list.map((c) => c.date))].sort();
  try {
    file = backup("before-sales-corrections");
    // старите продажби за засегнатите дни — за да могат да се върнат (обичайното копие е без тях)
    const now = new Date();
    cacheFile = `data-${fmt(now)}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}-sales-cache.json`;
    fs.mkdirSync(BACKUP_DIR, { recursive: true });
    const target = path.join(BACKUP_DIR, cacheFile);
    fs.writeFileSync(target + ".tmp", JSON.stringify({ kind: "sales-cache-before-corrections", createdAt: now.toISOString(),
      days: Object.fromEntries(days.map((d) => [d, data.cache[d] ?? null])), corrections: list }, null, 1));
    fs.renameSync(target + ".tmp", target);
  } catch (e) { throw new Error("Резервното копие не е направено: " + friendlyFsError(e)); }
  const rows = await fromDb("sales-full", user, { trigger: "manual", from: days[0], to: days.at(-1) }, async () => {
    const r = await source.salesByGroup(days[0], days.at(-1));
    return [r, { rows: r.length }];
  });
  const fresh = aggregate(rows), now = Date.now();
  for (const date of days) {
    const byObject = {};
    for (const [o, groups] of Object.entries(fresh[date] || {})) {
      byObject[o] = Object.fromEntries(Object.entries(groups).map(([g, v]) => [g, round2(v)]));
    }
    data.cache[date] = { byObject, fetchedAt: now };
  }
  for (const c of list) delete data.salesCorrections?.[`${c.date}|${c.objectId}|${c.groupId}`];
  saveData();
  const total = round2(list.reduce((s, c) => s + c.diff, 0)), re = list.filter((c) => c.kind === "reclassification").length;
  audit(user, "sales-corrections", `Приети промени от Microinvest: ${list.length} реда в ${days.length} дни (от тях прекласифициране между групи: ${re}), разлика ${total.toFixed(2)}`
    + ` (старите стойности: ${cacheFile}${file ? `, резервно копие: ${file}` : ""})`, { corrections: list.map(({ date, objectId, groupId, column, old, new: nv, diff, kind, detectedAt }) =>
    ({ date, objectId, groupId, column, old, new: nv, diff, kind, detectedAt })), backup: file, cacheBackup: cacheFile });
  state = { ...state, list: [] };
  return correctionsStatus();
}

module.exports = { detectCorrections, correctionsStatus, applyCorrections, classify };
