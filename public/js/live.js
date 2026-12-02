// Обновяване на живо: когато друг потребител промени данните, страницата се обновява сама
// и показва кратко известие кой какво е променил. Ако в момента се пише в клетка или е отворен
// прозорец, обновяването се отлага, докато не излезете от полето или не затворите прозореца.

let liveSource = null, livePending = false, liveTimer = null;

// Пише ли се в момента: клетка в таблицата, поле в Настройки или отворен прозорец
const liveBusy = () => dlg.open || !!document.activeElement?.closest?.("#view input, #view select, #view textarea");

function startLive() {
  if (liveSource || !window.EventSource) return;
  liveSource = new EventSource("api/events");
  liveSource.onmessage = (e) => {
    let ev;
    try { ev = JSON.parse(e.data); } catch { return; }
    if (ev.type !== "change" || ev.client === CLIENT_ID) return;
    liveToast(ev);
    livePending = true;
    clearTimeout(liveTimer);
    liveTimer = setTimeout(liveRefresh, 400); // няколко промени една след друга — едно обновяване
  };
}

async function liveRefresh() {
  if (!livePending || S.loading) return;
  if (liveBusy()) return; // ще се опита пак при излизане от полето или затваряне на прозореца
  livePending = false;
  try { await refreshMeta(); fixStore(); } catch { return; }
  if (S.tab === "expense" || S.tab === "revenue") load(false, true);
  else render(); // История, Статистика и Настройки се презареждат при рисуване
}

function liveToast(ev) {
  const box = $("#toast");
  const more = ev.count > 1 ? ` (и още ${ev.count - 1})` : "";
  box.textContent = `${ev.by ? ev.by + ": " : ""}${ev.texts[0] || "промяна"}${more}`;
  box.hidden = false;
  clearTimeout(box._t);
  box._t = setTimeout(() => (box.hidden = true), 7000);
}

document.addEventListener("focusout", () => setTimeout(() => { if (livePending) liveRefresh(); }, 50));
dlg.addEventListener("close", () => setTimeout(() => { if (livePending) liveRefresh(); }, 50));
