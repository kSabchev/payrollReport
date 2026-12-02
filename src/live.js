// Обновяване на живо между отворените браузъри (Server-Sent Events, без допълнителни пакети).
// Всеки влязъл браузър държи отворена връзка GET /api/events. След заявка, която е променила
// данните (има запис в историята), сървърът праща на всички връзки какво е променено и от кого.
// Браузърът, направил промяната, се познава по X-Client и не презарежда.
const { AsyncLocalStorage } = require("async_hooks");

const requestCtx = new AsyncLocalStorage(); // промените, записани по време на една заявка
const clients = new Set();                  // { res, req, client }
const HEARTBEAT_MS = 25000;                 // празен ред, за да не затворят връзката прокси/Tailscale
const MAX_CLIENTS = 200;

// Изпълнява обработката на заявка и връща записаните в историята промени
async function collectChanges(fn) {
  const store = { changes: [] };
  const result = await requestCtx.run(store, fn);
  return { result, changes: store.changes };
}

// Вика се от audit(): промяна, направена от потребител по време на заявка
// Ръчното резервно копие не променя данните — другите няма нужда да презареждат
const SILENT = new Set(["backup"]);
function noteChange(action, text, extra = {}) {
  const store = requestCtx.getStore();
  if (store && !SILENT.has(action)) store.changes.push({ text, store: extra.store ?? null });
}

function subscribe(req, res, client) {
  if (clients.size >= MAX_CLIENTS) { res.writeHead(503); res.end(); return; }
  res.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no",
  });
  res.write("retry: 5000\n\n");
  const c = { req, res, client };
  clients.add(c);
  const close = () => clients.delete(c);
  req.on("close", close);
  res.on("error", close);
}

// isValid(req) — дали сесията още е валидна (при изтрит акаунт или изход връзката се затваря)
function broadcast(event, isValid) {
  const line = `data: ${JSON.stringify(event)}\n\n`;
  for (const c of clients) {
    if (isValid && !isValid(c.req)) { clients.delete(c); c.res.end(); continue; }
    c.res.write(line);
  }
}

setInterval(() => { for (const c of clients) c.res.write(": \n\n"); }, HEARTBEAT_MS).unref();

module.exports = { collectChanges, noteChange, subscribe, broadcast, clientCount: () => clients.size };
