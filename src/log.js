// Дата и час пред всеки ред в логовете (logs\out.log и logs\err.log на услугата), напр.
// „2026-12-09 14:03:12 Резервно копие: …“. Зарежда се първо в server.js и в backup-copy.js.
const util = require("util");

const pad = (n) => String(n).padStart(2, "0");
function stamp(d = new Date()) {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

if (!console.__stamped) {
  for (const [name, stream] of [["log", process.stdout], ["info", process.stdout], ["warn", process.stderr], ["error", process.stderr]]) {
    // Многоредовият текст (напр. stack trace) получава часа само на първия ред
    console[name] = (...args) => stream.write(`${stamp()} ${util.format(...args)}\n`);
  }
  console.__stamped = true;
}

module.exports = { stamp };
