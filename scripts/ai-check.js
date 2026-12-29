// Контролирана проверка на AI отчета върху истинската база — без внедряване и без промени:
// - работи върху КОПИЕ на data.json във временна папка (истинският data.json не се пипа);
// - пише файловете в отделна папка (по подразбиране ai-check-out\), не в AI_EXPORT_DIR на програмата
//   (ако е посочена същата папка, скриптът отказва); копията към NAS са изключени;
// - преди теста проверява, че потребителят за Microinvest НЯМА права за запис (роли, права върху базата и
//   таблиците) и че заявките в кода са само SELECT — иначе спира, без да пуска отчета;
// - корекциите в Microinvest само се показват, НЕ се прилагат;
// - в изхода няма сървър, потребител, база, пароли и пътища (заменени са с <...>) — може да се изпрати.
//
//   node scripts/ai-check.js --data C:\crazyPhoneCRM\payrollReport\data.json [--out ai-check-out] [--offline]
//
// --offline: ЕДНО изпълнение прави и двете — първо истинския тест с базата, после втори опит със симулирано
// прекъсване (недостъпен порт): файловете трябва да останат същите, а статусът да е „last-attempt-failed“.
const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");
const { spawnSync } = require("child_process");

const arg = (name, def) => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : def; };
const ROOT = path.join(__dirname, "..");
const dataFile = path.resolve(arg("--data", path.join(ROOT, "data.json")));
const out = path.resolve(arg("--out", path.join(ROOT, "ai-check-out")));
const child = process.argv.includes("--child");
const offline = process.argv.includes("--offline");
const mock = process.argv.includes("--mock"); // само за проверка на скрипта: демо данни вместо базата
const FILES = ["crazyphone_status.json", "crazyphone_finance.json", "crazyphone_products.json", "crazyphone_latest.json", "crazyphone_summary.json"];
const same = (a, b) => path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();
const inside = (p, dir) => { const r = path.relative(dir, p); return !r.startsWith("..") && !path.isAbsolute(r); };

if (!child) {
  if (!fs.existsSync(dataFile)) { console.error("Няма файл с данните (посочете го с --data)"); process.exit(1); }
  // папката на работещата програма и копията на NAS — не се пише в тях
  const env = { ...process.env };
  try {
    const fromFile = require("util").parseEnv(fs.readFileSync(path.join(ROOT, ".env"), "utf8"));
    for (const [k, v] of Object.entries(fromFile)) if (!(k in env)) env[k] = v;
  } catch {}
  const dataDir = path.dirname(dataFile);
  const prodDirs = [path.join(dataDir, "ai-export"), env.AI_EXPORT_DIR?.trim() && path.resolve(dataDir, env.AI_EXPORT_DIR.trim())].filter(Boolean);
  const nas = env.BACKUP_COPY_DIR?.trim();
  if (prodDirs.some((d) => same(d, out)) || same(out, dataDir) || (nas && inside(out, path.resolve(nas)))) {
    console.error("Отказ: --out е папката на работещата програма (AI_EXPORT_DIR), на данните или на копията (NAS). Посочете отделна папка.");
    process.exit(1);
  }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ai-check-"));
  fs.copyFileSync(dataFile, path.join(tmp, mock ? "data-demo.json" : "data.json"));
  console.log(`Копие на данните: във временна папка (истинският data.json не се променя)\nФайловете: в папката от --out (${path.basename(out)})\n`);
  const run = (extraEnv, extraArgs = []) => spawnSync(process.execPath, [__filename, "--child", "--out", out, ...extraArgs],
    { stdio: "inherit", env: { ...process.env, DATA_DIR: tmp, AI_EXPORT_DIR: out, MOCK: mock ? "1" : "",
      BACKUP_COPY_DIR: "", BACKUP_COPY_USER: "", BACKUP_COPY_PASSWORD: "", ...extraEnv } });
  console.log("=== 1. Истински тест с Microinvest ===");
  const r1 = run({});
  if (r1.status === 0 && offline) {
    console.log("\n=== 2. Симулирано прекъсване на връзката с Microinvest (недостъпен порт) ===");
    run({ MI_SQL_SERVER: "127.0.0.1", MI_SQL_PORT: "1" }, ["--expect-fail"]);
  }
  fs.rmSync(tmp, { recursive: true, force: true });
  process.exit(r1.status ?? 1);
}

// ---- в отделен процес: DATA_DIR и AI_EXPORT_DIR са зададени преди зареждането на модулите
// Скрива данните за вход и пътищата в целия изход (и в съобщенията от програмата)
function scrub(text) {
  let s = String(text);
  for (const k of ["MI_SQL_PASSWORD", "BACKUP_COPY_PASSWORD", "MI_SQL_USER", "BACKUP_COPY_USER", "MI_SQL_DATABASE", "MI_SQL_SERVER"]) {
    const v = process.env[k];
    if (v && v.length > 2 && !/^(127\.0\.0\.1|localhost)$/i.test(v)) s = s.split(v).join(`<${k}>`);
  }
  for (const [p, rep] of [[process.env.DATA_DIR, "<временна папка>"], [out, "<out>"], [ROOT, "<програмата>"], [os.homedir(), "<потребител>"]]) {
    if (p) s = s.split(p).join(rep).split(p.replace(/\\/g, "/")).join(rep);
  }
  return s;
}

(async () => {
  require("../src/log");
  for (const k of ["log", "error", "warn"]) {
    const f = console[k].bind(console);
    console[k] = (...a) => f(...a.map((x) => scrub(typeof x === "string" ? x : x instanceof Error ? x.stack : JSON.stringify(x))));
  }
  const { generate } = require("../src/ai-export");
  const { source } = require("../src/microinvest");
  const { readHistory } = require("../src/history");
  const read = (f) => { try { return fs.readFileSync(path.join(out, f)); } catch { return null; } };
  const json = (f) => JSON.parse(read(f) || "null");
  const tokens = (t) => { t = String(t); let c = 0; for (const ch of t) if (/[\u0400-\u04FF]/.test(ch)) c++; return Math.round(c / 2.2 + (t.length - c) / 3.2); };
  const sha = (b) => crypto.createHash("sha256").update(b).digest("hex");
  const before = Object.fromEntries(FILES.slice(1).map((f) => [f, read(f)]));

  if (process.argv.includes("--expect-fail")) {
    // демо режимът няма връзка с база — прекъсването се симулира с грешка при четенето
    if (process.env.MOCK === "1") source.goods = async () => { throw new Error("Няма връзка със SQL Server (симулирано)"); };
    const st = await generate();
    const status = json("crazyphone_status.json");
    const unchanged = FILES.slice(1).every((f) => before[f] && read(f)?.equals(before[f]));
    console.log(st.error ? "Обновяването не успя (очаквано)." : "ВНИМАНИЕ: обновяването успя, а не трябваше.");
    console.log(`Файловете (finance, products, latest, summary) са непроменени: ${unchanged ? "да" : "НЕ"}`);
    console.log(`Статус: state=${status?.state}, lastAttemptOk=${status?.lastAttemptOk}, lastAttemptError=${status?.lastAttemptError}, stale=${status?.stale}, `
      + `snapshotId=${status?.snapshotId} (последната валидна снимка)`);
    process.exit(0);
  }

  // ---- 0. Само четене: кодът и правата на потребителя
  console.log("--- Само четене ---");
  // заявката за правата (permissions) се изрязва — в нея имената на правата са текст, не команди
  const src = fs.readFileSync(path.join(ROOT, "src", "microinvest.js"), "utf8");
  const pa = src.indexOf("async permissions()"), pb = src.indexOf("\n  },\n", pa);
  const code = (pa < 0 ? src : src.slice(0, pa) + src.slice(pb)).replace(/\/\/.*$/gm, "");
  const writeSql = code.match(/\b(INSERT|UPDATE|DELETE|MERGE|EXEC|EXECUTE|ALTER|DROP|CREATE|TRUNCATE|GRANT|DENY|REVOKE)\b/g) || [];
  const commands = writeSql.length;
  console.log(`  заявки в кода: ${commands ? `НЕ само SELECT (${[...new Set(writeSql)].join(", ")})` : "само SELECT"}`);
  let perms;
  try { perms = await source.permissions(); } catch (e) { console.error(`  правата не могат да се проверят: ${e.message}`); process.exit(3); }
  const on = (v) => v === 1 || v === true;
  const roles = Object.entries(perms.db).filter(([, v]) => on(v)).map(([k]) => k);
  const P = ["INSERT", "UPDATE", "DELETE", "ALTER", "EXECUTE"];
  const objs = perms.objects.filter((o) => P.some((p) => on(o[p]))).map((o) => `${o.name}: ${P.filter((p) => on(o[p])).join("/")}`);
  console.log(`  роли и права върху базата: ${roles.length ? "ИМА " + roles.join(", ")
    : "няма права за запис (sysadmin, db_owner, db_datawriter, db_ddladmin, INSERT/UPDATE/DELETE/ALTER/CONTROL/CREATE/EXECUTE — не)"}`);
  console.log(`  права върху таблици/изгледи/процедури (видими: ${perms.objects.length}): ${objs.length ? "ИМА " + objs.join("; ") : "без запис и изпълнение"}`);
  if (commands > 0 || roles.length || objs.length) { console.error("\nСПРЯНО: потребителят или кодът могат да пишат в Microinvest. Отчетът НЕ е пуснат."); process.exit(3); }

  // ---- 1. Отчетът
  const t0 = Date.now();
  const st = await generate();
  const ms = Date.now() - t0;
  if (st.error) { console.error(`\nОбновяването НЕ успя: ${st.error}`); process.exit(2); }
  const status = json("crazyphone_status.json"), latest = json("crazyphone_latest.json"), fin = json("crazyphone_finance.json"),
    prod = json("crazyphone_products.json"), summary = json("crazyphone_summary.json");

  // времето на заявките (от историята в копието)
  const today = new Date().toISOString().slice(0, 10);
  const sync = readHistory(today, today, "sync").entries.reverse();
  console.log(`\n--- Заявки към Microinvest (общо ${ms} ms) ---`);
  const byWhat = new Map();
  for (const e of sync) {
    const x = byWhat.get(e.what) || byWhat.set(e.what, { n: 0, ms: 0, max: 0, rows: 0, errors: [] }).get(e.what);
    x.n++; x.ms += e.ms || 0; x.max = Math.max(x.max, e.ms || 0); x.rows += e.rows || 0;
    if (e.error) x.errors.push(e.error);
  }
  for (const [what, x] of byWhat) {
    console.log(`  ${String(what).padEnd(18)} ${String(x.ms).padStart(6)} ms  ${x.rows} реда${x.n > 1 ? `  (${x.n} заявки, най-бавната ${x.max} ms)` : ""}`
      + (x.errors.length ? `  ГРЕШКА: ${x.errors.join("; ")}` : ""));
  }

  console.log("\n--- Проверки (validationStatus) ---");
  console.log(`  статус: ${latest.validationStatus.status}, reportState: ${latest.reportState}`);
  for (const c of latest.validationStatus.checks) {
    console.log(`  ${c.ok ? "ok " : (c.informational ? "i  " : "НЕ ")} ${c.check}${c.maxDiff != null ? ` (най-голяма разлика ${c.maxDiff})` : ""}${c.ok ? "" : ` — ${c.detail}`}`);
  }
  console.log("\n--- Снимка на данните и сверка между файловете ---");
  console.log(`  status: state=${status.state}, snapshotId=${status.snapshotId}`);
  for (const [k, f] of Object.entries(status.files)) {
    const buf = read(f.name), ok = buf && JSON.parse(buf).snapshotId === status.snapshotId && buf.length === f.bytes && sha(buf) === f.sha256;
    console.log(`  ${ok ? "ok " : "НЕ "} ${k.padEnd(8)} snapshotId, размер и sha256 = статуса`);
  }
  for (const [name, x] of [["finance", fin], ["products", prod], ["summary", summary]]) {
    for (const r of x.crossFileCheck.rows) console.log(`  ${r[1] ? "ok " : "НЕ "} ${name}.${r[0]}: latest ${r[2]}, ${name} ${r[3]}, разлика ${r[4]}`);
  }

  console.log("\n--- Корекции в Microinvest (НЕ са приложени) ---");
  const C = Object.fromEntries(latest.salesCorrections.cols.map((c, i) => [c, i]));
  console.log(`  финансови корекции: ${latest.salesCorrections.count} реда, общо ${latest.salesCorrections.total}; `
    + `прекласифициране: ${latest.salesCorrections.reclassifications?.count ?? 0} реда в ${latest.salesCorrections.reclassifications?.days ?? 0} дни`);
  for (const x of latest.salesCorrections.rows.slice(0, 30)) {
    console.log(`  ${x[C.date]} обект ${x[C.obj]} група ${x[C.group]} (${x[C.column]}): в приложението ${x[C.old]}, в Microinvest ${x[C.new]}, разлика ${x[C.diff]}, ${x[C.kind] === "reclassification" ? "прекласифициране" : "корекция"}${x[C.manualValueKept] ? " — ръчна стойност" : ""}`);
  }
  if (latest.salesCorrections.rows.length > 30) console.log(`  ... и още ${latest.salesCorrections.rows.length - 30} (в crazyphone_latest.json)`);

  console.log("\n--- Приложение — Microinvest (разлика по източници, НЕ е изравнена) ---");
  const RR = latest.revenueReconciliation;
  console.log("  " + JSON.stringify(RR.cols));
  for (const x of RR.rows.filter((x) => x[0] === "total" || Math.abs(x[RR.cols.indexOf("difference")]) >= 0.001)) console.log("  " + JSON.stringify(x));

  console.log("\n--- Данни ---");
  console.log("  dataQuality:", JSON.stringify(latest.dataQuality));
  console.log("  totals (products):", JSON.stringify(prod.totals));
  console.log(`  свързване магазин — обект: ${latest.scope.storeLinking}; магазини: ${latest.scope.stores.map((s) => `${s.name} → обект ${s.microinvestObjectId ?? "НЕ е избран"}`).join(", ")}`);
  console.log(`  обекти: ${latest.scope.objects.map((o) => `${o.id} ${o.name} (${o.role})`).join(", ")}`);
  console.log("  наличност:", JSON.stringify(latest.inventory.totals.cols), JSON.stringify(latest.inventory.totals.rows));
  console.log(`  история от: ${prod.inventory.historyStart}`);
  console.log("  наличност на услуги:", JSON.stringify(latest.dataQuality.serviceStock ?? null));
  console.log("  залежала стока (групи без припокриване):");
  for (const x of prod.inventory.deadStock.rows) console.log(`    ${String(x[0]).padEnd(30)} ${String(x[1]).padStart(5)} арт.  ${String(x[2]).padStart(7)} бр.  ${x[3]} €`);
  console.log("  продажби (последните 3 месеца):", JSON.stringify(fin.sales.cols), JSON.stringify(fin.sales.rows.slice(-3)));
  console.log("  финанси (последните 2 месеца):", JSON.stringify(fin.finance.months.cols), JSON.stringify(fin.finance.months.rows.slice(-2)));
  console.log("  връщания:", prod.returns.rows.length, " costIssues:", prod.costIssues.rows.length, " minMax:", prod.minMax.rows.length,
    " артикули с платени продажби:", prod.products.rows.length, " без:", prod.unsoldProducts.rows.length);

  console.log("\n--- Размер (токените са приблизителни) ---");
  for (const f of FILES) {
    const t = read(f);
    console.log(`  ${f.padEnd(26)} ${String(Math.round(t.length / 1024)).padStart(6)} KB  ~${tokens(t)} токена`);
  }
  console.log("\nПредупреждения:", latest.warnings.length ? "\n  " + latest.warnings.join("\n  ") : "няма");
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
