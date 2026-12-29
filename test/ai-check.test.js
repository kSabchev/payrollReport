// scripts/ai-check.js — контролираната проверка (в демо режим): отделна папка, само четене, симулирано прекъсване
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { ROOT } = require("./helpers");

const SCRIPT = path.join(ROOT, "scripts", "ai-check.js");
const run = (args) => spawnSync(process.execPath, [SCRIPT, ...args], { encoding: "utf8", env: { ...process.env, AI_EXPORT_MONTHS: "1" }, timeout: 60000 });

test("ai-check: само четене, всички файлове от една снимка, прекъсването не променя файловете", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-check-test-"));
  const data = path.join(dir, "data-src.json"), out = path.join(dir, "out");
  fs.copyFileSync(path.join(ROOT, "data-demo.json"), data);
  const before = fs.readFileSync(data);
  try {
    const r = run(["--mock", "--data", data, "--out", out, "--offline"]);
    assert.equal(r.status, 0, r.stderr + r.stdout);
    assert.match(r.stdout, /заявки в кода: само SELECT/);
    assert.match(r.stdout, /няма права за запис/);
    for (const k of ["latest", "summary", "finance", "products"]) assert.match(r.stdout, new RegExp(`ok  ${k}\\s+snapshotId, размер и sha256`));
    assert.doesNotMatch(r.stdout, /\bНЕ  /, "всички проверки и сверки са ok");
    assert.match(r.stdout, /Корекции в Microinvest \(НЕ са приложени\)/);
    // второто изпълнение (симулирано прекъсване): файловете остават, статусът сочи последната валидна снимка
    assert.match(r.stdout, /Обновяването не успя \(очаквано\)/);
    assert.match(r.stdout, /непроменени: да/);
    assert.match(r.stdout, /state=last-attempt-failed.*snapshotId=\d{8}T\d{6}Z-/);
    assert.ok(!r.stdout.includes(os.homedir()) && !r.stdout.includes(dir), "без пътища");
    assert.deepEqual(fs.readFileSync(data), before, "данните не са променени");
    assert.deepEqual(fs.readdirSync(out).sort(), ["crazyphone_finance.json", "crazyphone_latest.json", "crazyphone_products.json",
      "crazyphone_status.json", "crazyphone_summary.json"]);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("ai-check: отказва да пише в папката с данните или в AI_EXPORT_DIR на програмата", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-check-test-"));
  const data = path.join(dir, "data.json");
  fs.copyFileSync(path.join(ROOT, "data-demo.json"), data);
  try {
    for (const out of [dir, path.join(dir, "ai-export")]) {
      const r = run(["--mock", "--data", data, "--out", out]);
      assert.equal(r.status, 1);
      assert.match(r.stderr, /Отказ/);
    }
    assert.ok(!fs.existsSync(path.join(dir, "ai-export")));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
