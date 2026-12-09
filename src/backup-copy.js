// Копиране на резервните копия и историята във втората папка (BACKUP_COPY_DIR, обикновено NAS).
// Работи в отделен процес (backup.js го пуска с fork): операциите с мрежова папка чакат
// отговор от мрежата, понякога минути, ако NAS спи или не отговаря. В основния процес това спира
// целия сървър: страницата не се отваря, а Tailscale връща 502.
// Процесът получава задача по IPC (паролата не е в командния ред), връща резултата и спира.
require("./log");
const fs = require("fs");
const path = require("path");
const { execFileSync } = require("child_process");

const isBackup = (f) => /^data-\d{4}-\d{2}-\d{2}.*\.json$/.test(f);

// Грешките на „net use“ по номер (текстът му е на езика на Windows и често с грешна кодировка)
const NET_ERRORS = {
  53: "мрежовият път не е намерен — проверете името на компютъра (NAS)",
  67: "споделената папка не е намерена — проверете пътя",
  86: "грешна парола за NAS",
  1326: "грешно име или парола за NAS",
  1327: "потребителят на NAS има ограничение за вход",
  1330: "паролата за NAS е изтекла",
  1331: "потребителят на NAS е изключен",
  1909: "потребителят на NAS е заключен след много грешни опити",
  1219: null, // вече има връзка с тази папка — не е грешка
};

// Записът минава през временен файл, за да не остане половин копие (напр. ако NAS прекъсне)
function writeFile(dir, name, content) {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, name), tmp = file + ".tmp";
  try {
    fs.writeFileSync(tmp, content);
    fs.renameSync(tmp, file);
  } catch (e) { try { fs.unlinkSync(tmp); } catch {} throw e; }
  const now = new Date();
  fs.utimesSync(file, now, now);
}

// Свързва се с мрежовата папка с потребителя от .env. Връща текст на грешката или null.
function connectShare(share, user, password) {
  try {
    execFileSync("net", ["use", share, password, `/user:${user}`, "/persistent:no"],
      { windowsHide: true, timeout: 20000, stdio: ["ignore", "pipe", "pipe"] });
    return null;
  } catch (e) {
    // Без e.message: в него е командата заедно с паролата
    const out = `${e.stdout || ""} ${e.stderr || ""}`;
    const code = Number(/\b(\d{2,4})\b/.exec(out)?.[1]);
    if (code in NET_ERRORS && NET_ERRORS[code] === null) return null;
    const error = NET_ERRORS[code] || (e.code === "ETIMEDOUT" ? "NAS не отговаря" : `net use завърши с грешка${code ? ` ${code}` : ""}`);
    console.error("Връзка с мрежовата папка:", error);
    return error;
  }
}

// Историята (по файл на месец, само се добавя към нея): файловете, които липсват там или са с различен размер
function copyHistory(historyDir, copyDir) {
  if (!fs.existsSync(historyDir)) return;
  const dest = path.join(copyDir, "history");
  for (const f of fs.readdirSync(historyDir).filter((x) => x.endsWith(".jsonl"))) {
    const src = path.join(historyDir, f), to = path.join(dest, f);
    let same = false;
    try { same = fs.statSync(to).size === fs.statSync(src).size; } catch {}
    if (!same) writeFile(dest, f, fs.readFileSync(src));
  }
}

// Копира във втората папка копията, които ги няма там (напр. докато NAS е бил изключен), и историята.
// Връща { ok, shareError?, error?: { code, message } }
function copyAll({ copyDir, backupDir, historyDir, share, user, password, connect }) {
  const result = {};
  if (connect) result.shareError = connectShare(share, user, password);
  try {
    fs.mkdirSync(copyDir, { recursive: true });
    const there = new Set(fs.readdirSync(copyDir));
    for (const f of fs.readdirSync(backupDir).filter(isBackup)) {
      if (!there.has(f)) writeFile(copyDir, f, fs.readFileSync(path.join(backupDir, f)));
    }
    copyHistory(historyDir, copyDir);
    return { ...result, ok: true };
  } catch (e) {
    return { ...result, ok: false, error: { code: e.code, message: e.message } };
  }
}

module.exports = { isBackup, writeFile, copyAll };

if (require.main === module) {
  process.once("message", (job) => {
    const result = copyAll(job);
    process.send(result, () => process.exit(0));
  });
}
