// Резервни копия.
// Всеки ден в 21:05 (BACKUP_TIME в .env) данните се записват в backups/data-ГГГГ-ММ-ДД.json.
// Проверява се всяка минута. Ако програмата не е работила в 21:05, копието за пропуснатия ден се
// прави веднага при стартиране. Копията не се трият — пазят се завинаги.
// В копието няма продажбите (cache): те винаги могат да се изтеглят наново от Microinvest,
// нито сесиите за вход (след възстановяване всички влизат отново).
// Във втората папка отиват и файловете на историята (history\), за да оцелеят при повреден диск.
// BACKUP_COPY_DIR: всяко копие се записва и във втора папка (друг диск или NAS). Ако тя не е
// достъпна, опитът се повтаря на 10 минути, а липсващите там копия се допълват. Копирането там
// е в отделен процес (backup-copy.js), за да не спира сървъра, когато NAS не отговаря.
// BACKUP_COPY_USER/BACKUP_COPY_PASSWORD: за мрежова папка програмата се свързва с „net use“ с този
// потребител. Нужно е, защото услугата работи като SYSTEM и не вижда паролите, запазени в Explorer.
// backup("причина") прави допълнително копие с час, напр. ръчно или преди промяна на структурата.
const fs = require("fs");
const os = require("os");
const path = require("path");
const { fork } = require("child_process");
const { MOCK, DATA_FILE, HISTORY_DIR, BACKUP_DIR, BACKUP_COPY_DIR, BACKUP_COPY_USER, BACKUP_COPY_PASSWORD, BACKUP_TIME } = require("./config");
const { pad, fmt } = require("./util");
const { logHistory } = require("./history");
const { isBackup, writeFile } = require("./backup-copy");

const BACKUP_LATE_MINUTES = 10; // ако копието за деня липсва толкова след часа, е проблем
const COPY_DIR = BACKUP_COPY_DIR && path.resolve(BACKUP_COPY_DIR) !== path.resolve(BACKUP_DIR) ? BACKUP_COPY_DIR : null;
let lastBackup = { at: null, file: null, error: null };
let copy = { error: null, at: null };

// ------------------------------------------------------------ Мрежова папка (NAS)
const SHARE = COPY_DIR && /^\\\\[^\\]+\\[^\\]+/.exec(COPY_DIR)?.[0]; // \\сървър\папка
const runAs = () => { try { return os.userInfo().username; } catch { return ""; } };
let share = { tried: false, error: null }; // „net use“ се опитва веднъж (и при ръчно копие): при грешна
// парола опит на всеки няколко минути би заключил потребителя на NAS

// Последният минал час за копие (днес или вчера) и името на файла за него
function backupSlot(now = new Date()) {
  const [h, m] = BACKUP_TIME.split(":").map(Number);
  const slot = new Date(now.getFullYear(), now.getMonth(), now.getDate(), h, m);
  if (slot > now) slot.setDate(slot.getDate() - 1);
  return { at: slot, file: `data-${fmt(slot)}.json` };
}

// Данните без продажбите и сесиите. Ако data.json не може да се прочете като JSON, се копира както е.
function backupContent() {
  const raw = fs.readFileSync(DATA_FILE, "utf8");
  try {
    const d = JSON.parse(raw);
    delete d.cache;
    delete d.sessions;
    return JSON.stringify(d, null, 1);
  } catch { return raw; }
}

function writeBackup(name, reconnect = false) {
  writeFile(BACKUP_DIR, name, backupContent());
  lastBackup = { ...lastBackup, at: new Date().toISOString(), file: name, error: null };
  startCopy(reconnect);
  return name;
}

function backup(reason) {
  if (MOCK || !fs.existsSync(DATA_FILE)) return null;
  const now = new Date();
  // ръчното копие опитва връзката с NAS отново
  return writeBackup(`data-${fmt(now)}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}-${reason}.json`,
    reason === "manual" && !!copy.error);
}

// Разбираемо съобщение за честите грешки при запис на файл
function friendlyFsError(e) {
  const hint = { ENOSPC: "няма място на диска", EACCES: "няма права за запис в папката", EPERM: "няма права за запис в папката",
    EROFS: "дискът е само за четене", EEXIST: "на мястото на папката има файл", ENOTDIR: "на мястото на папката има файл",
    ENOENT: "папката или файлът липсва", EBUSY: "файлът е зает от друга програма",
    EHOSTUNREACH: "мрежовото устройство не е достъпно", ENETUNREACH: "мрежовото устройство не е достъпно",
    EIO: "грешка при четене или запис на устройството", UNKNOWN: "папката не е достъпна",
    ETIMEDOUT: "NAS не отговаря" }[e.code];
  return hint ? `${hint} (${e.code})` : e.message;
}

// Грешката се записва в историята веднъж, а не на всеки опит
function backupFailed(err) {
  const message = friendlyFsError(err);
  if (lastBackup.error !== message) logHistory({ kind: "change", action: "backup-failed", text: `Резервното копие не е направено: ${message}` });
  lastBackup = { ...lastBackup, error: message };
  console.error("Резервно копие:", err.message);
}

// Защо мрежовата папка не е достъпна: грешката от „net use“ или подсказка за потребителя на услугата
function copyMessage(err) {
  if (share.error) return `не може да се свърже с ${SHARE}: ${share.error}`;
  const msg = friendlyFsError(err);
  if (SHARE && ["UNKNOWN", "EPERM", "EACCES", "ENOENT"].includes(err.code) && !BACKUP_COPY_USER) {
    return `${msg}. Програмата работи като Windows потребител „${runAs()}“, който няма достъп до мрежовата папка `
      + `(Explorer ползва вашия потребител и запазената парола). Задайте BACKUP_COPY_USER и BACKUP_COPY_PASSWORD в .env `
      + `с потребител на NAS и рестартирайте услугата`;
  }
  return msg;
}

function copyFailed(err) {
  const message = copyMessage(err);
  if (copy.error !== message) logHistory({ kind: "change", action: "backup-copy-failed", text: `Копието във втората папка (${COPY_DIR}) не е направено: ${message}` });
  copy = { ...copy, error: message };
  console.error("Копие във втората папка:", err.message);
}

function copyOk() {
  if (copy.error) logHistory({ kind: "change", action: "backup-copy-restored", text: `Копирането във втората папка (${COPY_DIR}) работи отново` });
  copy = { error: null, at: new Date().toISOString() };
}

// ------------------------------------------------------------ Копиране във втората папка
const COPY_TIMEOUT = 5 * 60000; // процес, който не е свършил дотогава, се спира
const COPY_RETRY = 10 * 60000;  // след грешка
let running = null;  // { promise } — процесът, който копира в момента
let next = null;     // { promise, resolve, reconnect } — поискано, докато друго копиране още тече
let lastTry = 0;
let copiedSlot = null; // копието за деня, след което втората папка е била наред

// Пуска копирането в отделен процес. Връща обещание, което се изпълнява, когато копирането,
// включващо вече записаните копия, свърши. Ако в момента тече копиране, следващото тръгва след него.
function startCopy(reconnect = false) {
  if (!COPY_DIR) return Promise.resolve();
  if (running) {
    if (!next) { let resolve; const promise = new Promise((r) => (resolve = r)); next = { promise, resolve, reconnect }; }
    next.reconnect ||= reconnect;
    return next.promise;
  }
  return runCopy(reconnect);
}

function runCopy(reconnect) {
  lastTry = Date.now();
  const slot = backupSlot().file;
  const connect = !!(SHARE && BACKUP_COPY_USER && process.platform === "win32" && (reconnect || !share.tried));
  if (connect) share.tried = true;
  const promise = new Promise((resolve) => {
    let done = false, timer = null;
    const child = fork(path.join(__dirname, "backup-copy.js"), [], { windowsHide: true, stdio: ["ignore", "inherit", "inherit", "ipc"] });
    const finish = (r) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try { child.kill(); } catch {}
      if (connect && "shareError" in r) share.error = r.shareError;
      if (r.ok) { copiedSlot = slot; copyOk(); } else copyFailed(r.error);
      running = null;
      resolve();
      if (next) { const n = next; next = null; runCopy(n.reconnect).then(n.resolve); }
    };
    timer = setTimeout(() => finish({ ok: false, error: { code: "ETIMEDOUT", message: `не завърши за ${COPY_TIMEOUT / 60000} минути` } }), COPY_TIMEOUT);
    child.on("message", finish);
    child.on("error", (e) => finish({ ok: false, error: e }));
    child.on("exit", (code) => finish({ ok: false, error: { code: "UNKNOWN", message: `процесът за копиране спря (${code})` } }));
    child.send({ copyDir: COPY_DIR, backupDir: BACKUP_DIR, historyDir: HISTORY_DIR, share: SHARE,
      user: BACKUP_COPY_USER, password: BACKUP_COPY_PASSWORD, connect });
  });
  running = { promise };
  return promise;
}

// Изчаква текущото копиране във втората папка, но не повече от ms
function waitForCopy(ms) {
  const p = next?.promise || running?.promise;
  return p ? Promise.race([p, new Promise((r) => setTimeout(r, ms).unref())]) : Promise.resolve();
}

// Копието за последния минал час, ако още го няма; втората папка — за всяко ново копие за деня
// или на 10 минути, докато не е достъпна
function dailyBackup() {
  if (MOCK || !fs.existsSync(DATA_FILE)) return;
  const { file } = backupSlot();
  if (!fs.existsSync(path.join(BACKUP_DIR, file))) {
    try { writeBackup(file); } catch (e) { backupFailed(e); }
  }
  if (!COPY_DIR || running) return;
  if (copy.error ? Date.now() - lastTry >= COPY_RETRY : copiedSlot !== file) startCopy();
}

// Време на копие: по-късното от датата в името и датата на файла (старите копия на Windows
// може да носят датата на оригинала)
function backupTime(f) {
  const m = /^data-(\d{4})-(\d{2})-(\d{2})(?:-(\d{2})(\d{2})(\d{2}))?/.exec(f);
  const named = m ? new Date(+m[1], +m[2] - 1, +m[3], +(m[4] || 0), +(m[5] || 0), +(m[6] || 0)).getTime() : 0;
  return Math.max(named, fs.statSync(path.join(BACKUP_DIR, f)).mtimeMs);
}

// problem: null | { kind: "error", message } | { kind: "missed", date } (копието за деня липсва след часа)
//   | { kind: "copy-error", message } (основното копие е наред, втората папка не е достъпна)
function backupStatus() {
  if (MOCK) return { mock: true };
  let count = 0;
  try {
    const files = fs.existsSync(BACKUP_DIR) ? fs.readdirSync(BACKUP_DIR).filter(isBackup) : [];
    count = files.length;
    if (!lastBackup.at) {
      const latest = files.map((f) => ({ f, t: backupTime(f) })).sort((a, b) => b.t - a.t)[0];
      if (latest) lastBackup = { ...lastBackup, at: new Date(latest.t).toISOString(), file: latest.f };
    }
  } catch {}
  const slot = backupSlot();
  let problem = null;
  if (lastBackup.error) problem = { kind: "error", message: lastBackup.error };
  else if (fs.existsSync(DATA_FILE) && Date.now() - slot.at > BACKUP_LATE_MINUTES * 60000 && !fs.existsSync(path.join(BACKUP_DIR, slot.file)))
    problem = { kind: "missed", date: fmt(slot.at) };
  else if (copy.error) problem = { kind: "copy-error", message: copy.error };
  return { ...lastBackup, problem, dir: BACKUP_DIR, time: BACKUP_TIME, count,
    copy: COPY_DIR ? { dir: COPY_DIR, at: copy.at, error: copy.error, runAs: runAs(), login: BACKUP_COPY_USER || null } : null };
}

// Проверка при стартиране и после всяка минута
function startBackups() {
  dailyBackup();
  setInterval(dailyBackup, 60 * 1000).unref();
}

module.exports = { backup, backupFailed, backupStatus, friendlyFsError, startBackups, waitForCopy };
