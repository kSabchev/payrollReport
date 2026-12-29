// Връща продажбите (cache) за дните от файл backups/data-…-sales-cache.json — старите стойности,
// записани преди „Приеми корекциите“. Променя само тези дни в data.json; нищо друго.
//
// Услугата трябва да е СПРЯНА (иначе тя ще презапише data.json от паметта си):
//   nssm stop PayrollReport
//   node scripts/restore-sales-cache.js backups\data-2026-12-29-101500-sales-cache.json
//   nssm start PayrollReport
// Преди промяната data.json се копира в backups\data-…-before-restore-sales-cache.json.
// След старта на програмата последните 3 дни се изтеглят наново от Microinvest, както винаги.
const fs = require("fs");
const path = require("path");
const { DATA_FILE, BACKUP_DIR } = require("../src/config");

const file = process.argv[2];
if (!file) { console.error("Посочете файла: node scripts/restore-sales-cache.js backups\\data-…-sales-cache.json"); process.exit(1); }
const snap = JSON.parse(fs.readFileSync(file, "utf8"));
if (snap.kind !== "sales-cache-before-corrections" || !snap.days) { console.error("Това не е файл със старите продажби (sales-cache)."); process.exit(1); }

const raw = fs.readFileSync(DATA_FILE, "utf8");
const data = JSON.parse(raw);
const pad = (n) => String(n).padStart(2, "0"), now = new Date();
const stamp = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
fs.mkdirSync(BACKUP_DIR, { recursive: true });
const before = path.join(BACKUP_DIR, `data-${stamp}-before-restore-sales-cache.json`);
fs.writeFileSync(before, raw);

data.cache ||= {};
for (const [day, entry] of Object.entries(snap.days)) {
  if (entry) data.cache[day] = entry; else delete data.cache[day];
}
fs.writeFileSync(DATA_FILE + ".tmp", JSON.stringify(data));
fs.renameSync(DATA_FILE + ".tmp", DATA_FILE);
console.log(`Върнати са продажбите за ${Object.keys(snap.days).length} дни (${Object.keys(snap.days).sort().join(", ")}).`);
console.log(`Копие на data.json преди това: ${before}`);
