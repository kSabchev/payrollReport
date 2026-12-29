// Контролирана проверка на AI отчета върху истинската база — без внедряване и без промени:
// - работи върху КОПИЕ на data.json във временна папка (истинският data.json не се пипа);
// - пише трите файла в отделна папка (по подразбиране ai-check-out\), не в AI_EXPORT_DIR на програмата;
// - към Microinvest — само SELECT, с данните за вход от .env;
// - корекциите в Microinvest само се показват, НЕ се прилагат;
// - --offline: втори опит с недостъпен SQL Server — файловете трябва да останат, а статусът да е „неуспешен“.
//
//   node scripts/ai-check.js --data C:\crazyPhoneCRM\payrollReport\data.json [--out ai-check-out] [--offline]
//
// Накрая пише: времето на всяка заявка, проверките, сверката между файловете, корекциите, размерите и токените.
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");

const arg = (name, def) => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : def; };
const ROOT = path.join(__dirname, "..");
const dataFile = arg("--data", path.join(ROOT, "data.json"));
const out = path.resolve(arg("--out", path.join(ROOT, "ai-check-out")));
const child = process.argv.includes("--child");
const offline = process.argv.includes("--offline");
const mock = process.argv.includes("--mock"); // само за проверка на скрипта: демо данни вместо базата

if (!child) {
  if (!fs.existsSync(dataFile)) { console.error(`Няма файл ${dataFile} (посочете го с --data)`); process.exit(1); }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ai-check-"));
  fs.copyFileSync(dataFile, path.join(tmp, mock ? "data-demo.json" : "data.json"));
  console.log(`Копие на данните: ${tmp}\nФайловете: ${out}\n`);
  const run = (extraEnv, extraArgs = []) => spawnSync(process.execPath, [__filename, "--child", "--out", out, ...extraArgs],
    { stdio: "inherit", env: { ...process.env, DATA_DIR: tmp, AI_EXPORT_DIR: out, MOCK: mock ? "1" : "", ...extraEnv } });
  const r1 = run({});
  if (r1.status !== 0) process.exit(r1.status);
  if (offline) {
    console.log("\n=== Опит без връзка с Microinvest (недостъпен порт) ===");
    run({ MI_SQL_SERVER: "127.0.0.1", MI_SQL_PORT: "1" }, ["--expect-fail"]);
  }
  process.exit(0);
}

// ---- в отделен процес: DATA_DIR и AI_EXPORT_DIR са зададени преди зареждането на модулите
(async () => {
  require("../src/log");
  const { generate } = require("../src/ai-export");
  const { readHistory } = require("../src/history");
  const read = (f) => { try { return fs.readFileSync(path.join(out, f), "utf8"); } catch { return null; } };
  const tokens = (t) => { let c = 0; for (const ch of t) if (/[\u0400-\u04FF]/.test(ch)) c++; return Math.round(c / 2.2 + (t.length - c) / 3.2); };
  const before = { latest: read("crazyphone_latest.json"), summary: read("crazyphone_summary.json") };

  const t0 = Date.now();
  const st = await generate();
  const ms = Date.now() - t0;
  const status = JSON.parse(read("crazyphone_status.json") || "null");

  if (process.argv.includes("--expect-fail")) {
    const same = read("crazyphone_latest.json") === before.latest && read("crazyphone_summary.json") === before.summary;
    console.log(st.error ? "Обновяването не успя (очаквано)." : "ВНИМАНИЕ: обновяването успя, а не трябваше.");
    console.log(`Файловете са непроменени: ${same ? "да" : "НЕ"}`);
    console.log(`Статус: lastAttemptOk=${status?.lastAttemptOk}, lastAttemptError=${status?.lastAttemptError}, stale=${status?.stale}, snapshotId=${status?.snapshotId}`);
    process.exit(0);
  }
  if (st.error) { console.error(`Обновяването НЕ успя: ${st.error}`); process.exit(2); }

  // времето на заявките (от историята в копието)
  const today = new Date().toISOString().slice(0, 10);
  const sync = readHistory(today, today, "sync").entries.reverse();
  console.log(`=== Заявки към Microinvest (общо ${ms} ms) ===`);
  for (const e of sync) console.log(`  ${String(e.what).padEnd(18)} ${String(e.ms ?? "").padStart(6)} ms  ${e.rows ?? ""} реда${e.error ? `  ГРЕШКА: ${e.error}` : ""}`);

  const latest = JSON.parse(read("crazyphone_latest.json")), summary = JSON.parse(read("crazyphone_summary.json"));
  console.log("\n=== Проверки (validationStatus) ===");
  console.log(`  статус: ${latest.validationStatus.status}`);
  for (const c of latest.validationStatus.checks) {
    console.log(`  ${c.ok ? "ok " : (c.informational ? "i  " : "НЕ ")} ${c.check}${c.maxDiff != null ? ` (най-голяма разлика ${c.maxDiff})` : ""}${c.ok ? "" : ` — ${c.detail}`}`);
  }
  console.log("\n=== Сверка между файловете ===");
  console.log(`  snapshotId: latest=${latest.snapshotId} summary=${summary.snapshotId} status=${status.snapshotId}`);
  for (const x of summary.crossFileCheck.rows) console.log(`  ${x[1] ? "ok " : "НЕ "} ${x[0]}: latest ${x[2]}, summary ${x[3]}, разлика ${x[4]}`);
  console.log("\n=== Корекции в Microinvest (НЕ са приложени) ===");
  const C = Object.fromEntries(latest.salesCorrections.cols.map((c, i) => [c, i]));
  console.log(`  ${latest.salesCorrections.count} реда, общо ${latest.salesCorrections.total}`);
  for (const x of latest.salesCorrections.rows.slice(0, 30)) {
    console.log(`  ${x[C.date]} обект ${x[C.obj]} група ${x[C.group]} (${x[C.column]}): в приложението ${x[C.old]}, в Microinvest ${x[C.new]}, разлика ${x[C.diff]}${x[C.manualValueKept] ? " — ръчна стойност" : ""}`);
  }
  console.log("\n=== Данни ===");
  console.log("  dataQuality:", JSON.stringify(latest.dataQuality));
  console.log("  totals:", JSON.stringify(summary.totals));
  console.log("  наличност:", JSON.stringify(latest.inventory.totals.rows));
  console.log("  залежала стока:", JSON.stringify(summary.inventory.deadStock.rows));
  console.log("  продажби (последните 3 месеца):", JSON.stringify(summary.sales.cols), JSON.stringify(summary.sales.rows.slice(-3)));
  console.log("  финанси (последните 2 месеца):", JSON.stringify(summary.finance.months.cols), JSON.stringify(summary.finance.months.rows.slice(-2)));
  console.log("  връщания:", summary.returns.rows.length, " costIssues:", summary.costIssues.rows.length, " minMax:", summary.minMax.rows.length);
  console.log("\n=== Размер (токените са приблизителни) ===");
  for (const f of ["crazyphone_status.json", "crazyphone_summary.json", "crazyphone_latest.json"]) {
    const t = read(f);
    console.log(`  ${f.padEnd(26)} ${String(Math.round(Buffer.byteLength(t) / 1024)).padStart(6)} KB  ~${tokens(t)} токена`);
  }
  console.log("\nПредупреждения:", latest.warnings.length ? "\n  " + latest.warnings.join("\n  ") : "няма");
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
