// Настройки от средата и от .env (вижте .env.example)
const fs = require("fs");
const path = require("path");

const ROOT = path.join(__dirname, "..");
try { process.loadEnvFile(path.join(ROOT, ".env")); } catch {}

const MOCK = process.env.MOCK === "1";
// Папка за данните, историята и копията (по подразбиране до server.js; тестовете ползват временна)
const DATA_DIR = process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : ROOT;

module.exports = {
  ROOT,
  PUBLIC_DIR: path.join(ROOT, "public"),
  MOCK,
  PORT: Number(process.env.PORT || 3000),
  HOST: process.env.HOST || undefined, // 127.0.0.1 = само от този компютър (напр. зад tailscale serve)
  DATA_DIR,
  // Демото пише в отделно копие (не е в git); data-demo.json са само началните данни
  DATA_FILE: path.join(DATA_DIR, MOCK ? "data-demo.local.json" : "data.json"),
  DEMO_SEED: [path.join(DATA_DIR, "data-demo.json"), path.join(ROOT, "data-demo.json")].find((f) => fs.existsSync(f)) || null,
  HISTORY_DIR: path.join(DATA_DIR, MOCK ? "history-demo" : "history"),
  BACKUP_DIR: path.join(DATA_DIR, "backups"),
  // Втора папка за копията на друг диск или NAS (BACKUP_COPY_DIR в .env), напр. \\NAS\backup\payroll
  BACKUP_COPY_DIR: process.env.BACKUP_COPY_DIR ? path.resolve(DATA_DIR, process.env.BACKUP_COPY_DIR) : null,
  // Потребител и парола за мрежовата папка (NAS), ако услугата няма достъп до нея сама
  BACKUP_COPY_USER: process.env.BACKUP_COPY_USER || "",
  BACKUP_COPY_PASSWORD: process.env.BACKUP_COPY_PASSWORD || "",
  // Час за ежедневното копие (BACKUP_TIME=ЧЧ:ММ)
  BACKUP_TIME: /^\d{1,2}:\d{2}$/.test(process.env.BACKUP_TIME || "") ? process.env.BACKUP_TIME : "21:05",
  // AI отчет: JSON за анализ от други програми (напр. LLM). AI_EXPORT_DIR — папката (по подразбиране
  // ai-export до данните; празно = изключен), AI_EXPORT_TIME — часът, AI_EXPORT_MONTHS — колко месеца назад
  AI_EXPORT_DIR: process.env.AI_EXPORT_DIR === undefined ? path.join(DATA_DIR, MOCK ? "ai-export-demo" : "ai-export")
    : process.env.AI_EXPORT_DIR.trim() ? path.resolve(DATA_DIR, process.env.AI_EXPORT_DIR.trim()) : null,
  AI_EXPORT_TIME: /^\d{1,2}:\d{2}$/.test(process.env.AI_EXPORT_TIME || "") ? process.env.AI_EXPORT_TIME : "21:15",
  AI_EXPORT_MONTHS: Math.min(60, Math.max(1, Number(process.env.AI_EXPORT_MONTHS) || 13)),
  // Колоните с разходи, които са покупка на стока (със запетая); без тях — по името („Стока“, „Доставка“…)
  AI_EXPORT_GOODS_COLUMNS: (process.env.AI_EXPORT_GOODS_COLUMNS || "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean),
  RECENT_DAYS: 3, // последните N дни винаги се презареждат от базата
  // Вход с име и парола. В демо режим е изключен, освен ако DEMO_LOGIN=1.
  AUTH: !MOCK || process.env.DEMO_LOGIN === "1",
};
