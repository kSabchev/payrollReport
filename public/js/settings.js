// Раздел Настройки

// ------------------------------------------------------------ Настройки
function accessHelp() {
  const a = S.meta.auth, b = S.meta.backup;
  const access = !a?.enabled ? `<p class="help">Демо режим: няма вход.</p>` : usersView(a);
  let backup = "";
  if (b && !b.mock) {
    const when = b.at ? new Date(b.at).toLocaleString("bg-BG") : null;
    backup = `<p class="help">Всеки ден в ${esc(b.time)} се прави копие на данните в <strong>${esc(b.dir)}</strong>.
      Ако програмата не е работила в този час, копието се прави веднага при следващото стартиране. Копията не се трият
      (в момента: ${b.count}). ${when ? `Последно копие: ${esc(when)} (${esc(b.file)}).` : "Още няма копие."}
      В копията няма продажбите — те се изтеглят наново от Microinvest.</p>
      <p class="help">${b.copy ? `Всяко копие се записва и във втора папка: <strong>${esc(b.copy.dir)}</strong>.
        ${b.copy.error ? "" : b.copy.at ? `Последно копиране там: ${esc(new Date(b.copy.at).toLocaleString("bg-BG"))}.` : ""}
        <span class="muted">Програмата работи като Windows потребител „${esc(b.copy.runAs)}“${b.copy.login
          ? `; с мрежовата папка се свързва като „${esc(b.copy.login)}“` : ""}.</span>`
        : `Втора папка за копията (друг диск или NAS) не е настроена. Задава се с BACKUP_COPY_DIR в .env.`}</p>
      ${b.problem ? `<p class="err">${esc(backupProblemText(b))}</p>` : ""}
      <div class="actions" style="justify-content:flex-start;margin-top:0"><button class="ghost" data-backupnow>Направи копие сега</button><span id="backupMsg" class="muted"></span></div>`;
  }
  return `<h3>Акаунти</h3>${access}<h3>Резервни копия</h3>${backup || `<p class="help">В демо режим не се правят копия.</p>`}`;
}

// ------------------------------------------------------------ Показаният период: Excel, печат
// („Обнови от Microinvest“ е до „Обновено …“ над таблицата)
const PRINTABLE = ["expense", "revenue", "stats"];
const TAB_NAMES = { expense: "Разходи", revenue: "Приходи", stats: "Статистика" };

function periodActions() {
  const p = period(), store = readOnly() ? "Всички магазини" : storeName(S.store), last = S.lastTab || "expense";
  return `<h3>Показаният период</h3>
    <p class="help">За <strong>${esc(store)} · ${esc(p.label)}</strong> — периода и магазина, избрани горе.
      „Печат“ отпечатва раздел ${esc(TAB_NAMES[last])} (последния отворен от Разходи, Приходи и Статистика);
      в прозореца за печат изберете „Запиши като PDF“ за PDF.</p>
    <div class="actions" style="justify-content:flex-start;margin-top:0">
      <button class="ghost" data-periodact="excel" title="Отчетът за показания период в Excel">Excel</button>
      <button class="ghost" data-periodact="print" title="Печат или запис като PDF">Печат · ${esc(TAB_NAMES[last])}</button>
    </div>`;
}

// Типовете на колоните с разходи (за AI отчета) и кои още нямат тип
function expenseTypesHelp() {
  const types = S.meta.expenseTypes || {}, cols = expCols();
  const list = Object.entries(types).map(([k, v]) => {
    const names = cols.filter((c) => c.type === k).map((c) => esc(c.name));
    return `${esc(v)}: ${names.length ? names.join(", ") : `<span class="muted">—</span>`}`;
  });
  const none = cols.filter((c) => !(c.type in types)).map((c) => esc(c.name));
  return `<p class="help">Тип на разходите — ${list.join(" · ")}.
    ${none.length ? `<span class="err-inline">Без тип: ${none.join(", ")}</span> — натиснете колоната, за да изберете тип.` : ""}</p>`;
}

// ------------------------------------------------------------ AI отчет (JSON за анализ)
const kb = (n) => (n >= 1e6 ? `${(n / 1048576).toFixed(1)} MB` : `${Math.round(n / 1024)} KB`);
// Файловете на AI отчета (всички от една снимка на данните)
const AI_FILES = [["finance", "финанси"], ["products", "артикули"], ["latest", "пълен"], ["summary", "кратък, временно"]];
function aiFiles(files) {
  if (!files) return "";
  const list = AI_FILES.filter(([k]) => files[k]).map(([k, label]) => `${esc(files[k].name)} (${label}, ${kb(files[k].bytes)})`);
  return list.length ? "; файлове: " + list.join(", ") : "";
}
function aiExportSettings() {
  const x = S.meta.aiExport;
  if (!x) return "";
  if (!x.enabled) return `<h3>AI отчет</h3><p class="help">Изключен. Задава се с AI_EXPORT_DIR в .env (папка за файла).</p>`;
  const when = x.at ? new Date(x.at).toLocaleString("bg-BG") : null;
  return `<h3>AI отчет</h3>
    <p class="help">Файл с разходите (с описанията от „Разни“), приходите по колони, артикулите, наличностите, продажбите и доставките
      по артикул за последните ${x.months} месеца, за анализ с друга програма (напр. ChatGPT или Claude). Преди запис продажбите се
      обновяват от Microinvest, сборът на магазините се сверява с общия, а телефони, имейли и други лични данни в описанията се скриват.
      Обновява се всеки ден в ${esc(x.time)} и с бутона. Папка: <strong>${esc(x.dir)}</strong>${aiFiles(x.files)}.
      ${when ? `Последно обновен: ${esc(when)}` : "Още не е създаден."}
      <span class="muted">Папката, часът и броят месеци се сменят в .env (AI_EXPORT_DIR, AI_EXPORT_TIME, AI_EXPORT_MONTHS).</span></p>
    ${x.error ? `<p class="err">Последното обновяване не успя: ${esc(x.error)}. Остават последните успешни файлове; това пише и в crazyphone_status.json.</p>` : ""}
    ${correctionsBlock(x.corrections)}
    ${!x.error && x.microinvestOk === false ? `<p class="err">При последното обновяване продажбите не бяха изтеглени от Microinvest — във файла са запазените${x.lastFetch ? ` (от ${esc(new Date(x.lastFetch).toLocaleString("bg-BG"))})` : ""}.</p>` : ""}
    <div class="actions" style="justify-content:flex-start;margin-top:0"><button class="ghost" data-aiexport ${x.running ? "disabled" : ""}>Обнови AI отчет</button>
      <span id="aiExportMsg" class="muted">${x.running ? "Обновява се…" : ""}</span></div>`;
}

// Корекции в Microinvest на вече изтеглени продажби — показват се и се прилагат само с потвърждение
function correctionsBlock(c) {
  if (!c?.all) return "";
  const money = (v) => v.toLocaleString("bg-BG", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const rc = c.reclassifications || { count: 0, days: 0 };
  const rows = c.list.map((r) => `<tr><td>${esc(r.date)}</td><td>${esc(r.columnName)}${r.group ? ` <span class="muted">(${esc(r.group)})</span>` : ""}</td>
    <td class="num">${money(r.old)}</td><td class="num">${money(r.new)}</td><td class="num">${money(r.diff)}</td>
    <td>${r.kind === "reclassification" ? "прекласифициране" : "корекция"}${r.manualValueKept ? "; ръчна стойност — остава" : ""}</td></tr>`).join("");
  const parts = [];
  if (c.count) parts.push(`<p class="err">Microinvest е променил вече изтеглени продажби: ${c.count} ${c.count === 1 ? "ред" : "реда"} в ${c.days} ${c.days === 1 ? "ден" : "дни"},
      общо ${money(c.total)}. В приложението са още старите стойности.</p>`);
  if (rc.count) parts.push(`<p class="help">Прекласифициране между групи артикули: ${rc.count} ${rc.count === 1 ? "ред" : "реда"} в ${rc.days} ${rc.days === 1 ? "ден" : "дни"}
      — приходите по ден и по колона не се променят.</p>`);
  return `${parts.join("")}
    <details><summary>Разликите</summary><div class="tablewrap" style="max-height:320px;min-height:0">
      <table><thead><tr><th>Ден</th><th>Колона (група)</th><th>Сега</th><th>В Microinvest</th><th>Разлика</th><th>Вид</th></tr></thead><tbody>${rows}</tbody></table>
      ${c.truncated ? `<p class="muted">Показани са първите ${c.list.length}.</p>` : ""}</div></details>
    <div class="actions" style="justify-content:flex-start;margin-top:6px"><button class="ghost" data-applycorrections>Приеми промените</button></div>`;
}

document.addEventListener("click", async (e) => {
  if (!e.target.closest("[data-applycorrections]")) return;
  const c = S.meta.aiExport?.corrections;
  if (!confirm(`Да запиша ли продажбите от Microinvest (${c?.all} реда: корекции ${c?.count}, разлика ${c?.total}; прекласифициране ${c?.reclassifications?.count ?? 0})? Преди това се прави резервно копие. `
    + "Ръчно въведените приходи, разходите и бюджетите не се променят.")) return;
  try {
    const r = await api("/api/sales-corrections/apply", {});
    S.meta.aiExport = r.aiExport;
    render(); load();
    aiExportNote("Промените са записани. Обновете AI отчета, за да влязат и в него.");
  } catch (err) { alert(err.message); }
});

// Резултатът: до бутона в Настройки, иначе (бутонът над таблицата) — в известие долу
function aiExportNote(text, isErr) {
  const msg = $("#aiExportMsg");
  if (msg) { msg.textContent = text; msg.className = isErr ? "err" : "muted"; return; }
  const box = $("#toast");
  box.textContent = text;
  box.hidden = false;
  clearTimeout(box._t);
  box._t = setTimeout(() => (box.hidden = true), isErr ? 12000 : 7000);
}

document.addEventListener("click", async (e) => {
  const b = e.target.closest("[data-aiexport]");
  if (!b) return;
  S.meta.aiExport = { ...S.meta.aiExport, running: true };
  render();
  aiExportNote("AI отчетът се обновява… (може да отнеме до минута)");
  try {
    const r = await api("/api/ai-export", {});
    S.meta.aiExport = r.aiExport;
    render();
    const w = r.aiExport.warnings;
    aiExportNote(w ? `AI отчетът е обновен, с ${w} ${w === 1 ? "предупреждение" : "предупреждения"} — вижте „warnings“ във файла.` : "AI отчетът е обновен.");
  } catch (err) {
    S.meta.aiExport = { ...S.meta.aiExport, running: false };
    await refreshMeta().catch(() => {});
    render();
    aiExportNote(err.message, true);
  }
});

// Печат на последния раздел с данни; после връщане в Настройки
async function printLast() {
  const back = S.tab;
  S.tab = S.lastTab || "expense";
  render();
  if (S.tab === "stats") {
    // графиките се зареждат отделно — изчакване до 10 секунди
    for (let i = 0; i < 100 && (!$("#stats") || $("#stats.loading") || /^Зареждане/.test($("#stats").textContent.trim())); i++) await new Promise((r) => setTimeout(r, 100));
  }
  await new Promise((r) => setTimeout(r, 50));
  window.print();
  S.tab = back;
  render();
}

document.addEventListener("click", async (e) => {
  const b = e.target.closest("[data-periodact]");
  if (!b) return;
  const act = b.dataset.periodact;
  if (act === "excel") exportExcel(b);
  else if (act === "print") printLast();
  else if (act === "refresh") load(true); // „Обновено …“ и грешката се показват над таблицата
});

function settingsView() {
  const s = S.meta.settings, cols = revCols();
  const opts = (sel, withInherit) => (withInherit ? `<option value="">— автоматично —</option>` : "") +
    cols.filter((c) => !c.hidden || sel === c.id).map((c) => `<option value="${c.id}" ${sel === c.id ? "selected" : ""}>${esc(c.name)}${c.hidden ? " (скрита)" : ""}</option>`).join("");
  const groups = S.meta.groups || [];
  const level = (g) => Math.max(0, Math.floor(String(g.code || "").length / 3) - 1);
  return `<div class="settings">
    ${periodActions()}

    <h3>Връзка с базата на Microinvest Склад Про</h3>
    ${connHelp(S.meta.connection)}
    <div class="actions" style="justify-content:flex-start;margin-top:0"><button class="ghost" id="saveConn">Провери връзката</button><span id="connMsg" class="muted"></span></div>

    ${storesSettings()}

    <details class="fold" id="groupsFold" ${S.groupsOpen ? "open" : ""}>
      <summary>Групи артикули → колони в Приходи
        <span class="muted">${groups.length ? `${groups.length} групи, ${groups.filter((g) => S.meta.groupMap[g.id]).length} с избрана колона` : ""}</span></summary>
      <p class="help">Всяка продажба отива в колоната на групата на артикула. Подгрупите наследяват колоната на родителската група. Продажбите от групи без избрана колона отиват в:
        <select id="sDefault" class="field" style="flex:none;padding:4px 8px">${opts(s.defaultRevenueColumn)}</select></p>
      ${groups.length ? `<table class="maptable"><thead><tr><th>Група в Microinvest</th><th>Колона</th></tr></thead><tbody>
        ${groups.map((g) => `<tr><td style="padding-left:${10 + level(g) * 20}px">${esc(g.name)} <span class="muted">${esc(g.code)}</span></td>
          <td><select data-group="${g.id}">${opts(S.meta.groupMap[g.id] || "", true)}</select></td></tr>`).join("")}
      </tbody></table>` : `<p class="muted">Групите ще се покажат след успешна връзка с Microinvest.</p>`}
    </details>
    ${S.meta.catalogError ? `<p class="err">${esc(S.meta.catalogError)}</p>` : ""}

    <h3>Колони</h3>
    <p class="help">Натиснете колона, за да я преименувате, преместите наляво или надясно, или изтриете. С „+ Колона“ се добавя нова.
      Промените важат за всички магазини. Колона с данни не може да се изтрие, а само да се скрие (с пунктир) —
      стойностите ѝ продължават да се броят в сумите и остатъка, а в таблицата са в колона „Скрити“.</p>
    <div class="row"><span class="muted" style="width:80px">Приходи</span><div class="collist">${revCols().map((c) => `<button data-colmenu="revenue|${c.id}"${c.hidden ? ` class="hiddencol" title="Скрита колона"` : ""}>${esc(c.name)}</button>`).join("")}<button data-addcol="revenue">+ Колона</button></div></div>
    <div class="row"><span class="muted" style="width:80px">Разходи</span><div class="collist">${expCols().map((c) => `<button data-colmenu="expense|${c.id}"${c.hidden ? ` class="hiddencol"` : ""}
      title="${esc((S.meta.expenseTypes || {})[c.type] || "Некласифицирана — натиснете, за да зададете тип")}">${esc(c.name)}${c.type ? "" : ` <span class="untyped">?</span>`}</button>`).join("")}<button data-addcol="expense">+ Колона</button></div></div>
    ${expenseTypesHelp()}

    ${importSettings()}

    <h3>Данни от Microinvest</h3>
    <p class="help">Продажбите се пазят локално след първото зареждане, а последните 3 дни се четат наново всеки път. Ако сте коригирали стари документи в Microinvest, изтеглете всичко наново.</p>
    <button class="ghost" id="clearCache">Изтегли всичко наново</button>

    ${aiExportSettings()}

    ${accessHelp()}
  </div>`;
}

// Потребителят и паролата за базата са само в .env на сървъра — не се виждат и не се сменят оттук
function connHelp(c) {
  if (!c || c.mock) return `<p class="help">Демо режим: продажбите са примерни и не се четат от база.</p>`;
  if (!c.configured) return `<p class="err">Връзката с базата не е настроена. Попълнете файла .env до server.js (вижте .env.example) и рестартирайте програмата.</p>`;
  return `<p class="help">Сървър <strong>${esc(c.server)}</strong>, база <strong>${esc(c.database)}</strong>, потребител <strong>${esc(c.user)}</strong> (само за четене).
    Тези данни се сменят във файла .env на сървъра.</p>`;
}

// Свитата/разгънатата таблица с групи се помни между прерисуванията
document.addEventListener("toggle", (e) => { if (e.target.id === "groupsFold") S.groupsOpen = e.target.open; }, true);

document.addEventListener("click", async (e) => {
  if (e.target.dataset?.tabGo) { S.tab = e.target.dataset.tabGo; render(); return; }
  if (e.target.id === "saveConn") {
    const msg = $("#connMsg");
    msg.textContent = "Проверка…"; msg.className = "muted";
    try {
      await refreshMeta();
      if (S.meta.catalogError) throw new Error(S.meta.catalogError);
      render();
      $("#connMsg").textContent = `Връзката работи. Групи: ${S.meta.groups.length}.`;
      load();
    } catch (err) { render(); $("#connMsg").textContent = err.message; $("#connMsg").className = "err"; }
  }
  if (e.target.id === "addStore") openStore();
  if (e.target.dataset?.storeedit) openStore(e.target.dataset.storeedit);
  if (e.target.dataset?.storedel) {
    const st = S.meta.stores.find((x) => x.id === e.target.dataset.storedel);
    if (!confirm(`Да изтрия ли магазина „${st.name}“?`)) return;
    try { await api("/api/stores", { action: "delete", id: st.id }); await refreshMeta(); fixStore(); load(); }
    catch (err) { alert(err.message); }
  }
  if (e.target.id === "addUser") openUser();
  if (e.target.dataset?.userpw) openUser(e.target.dataset.userpw);
  if (e.target.dataset?.userdel) {
    const name = e.target.dataset.userdel;
    if (!confirm(`Да изтрия ли акаунта „${name}“?`)) return;
    try { const r = await api("/api/users", { action: "delete", username: name }); S.meta.auth.users = r.users; render(); }
    catch (err) { alert(err.message); }
  }
  if (e.target.dataset?.backupnow !== undefined) backupNow();
  if (e.target.dataset?.histkind !== undefined) { S.histKind = e.target.dataset.histkind; render(); }
  if (e.target.id === "clearCache") {
    if (!confirm("Да изтегля ли наново всички продажби от Microinvest? Ръчните стойности се запазват.")) return;
    await api("/api/clear-cache", {}); load();
  }
});
document.addEventListener("change", async (e) => {
  const t = e.target;
  try {
    if (t.dataset?.group) { await api("/api/groupmap", { groupId: t.dataset.group, col: t.value || null }); await refreshMeta(); load(); }
    if (t.id === "sDefault") { await api("/api/settings", { defaultRevenueColumn: t.value }); await refreshMeta(); load(); }
  } catch (err) { alert(err.message); }
});
