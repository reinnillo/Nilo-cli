import { createServer } from "node:http";
import { SECURITY_HEADERS } from "#core/http";
import { t } from "#core/texts";

/**
 * La puerta de un canal al que llegan peticiones, en vez de salir Nilo a
 * preguntar (WB1, 1.8.0). Escucha sólo en 127.0.0.1: que se llegue desde fuera lo
 * pone el propietario delante, con su túnel o su red privada, y es él quien decide
 * quién pasa por ahí. Aquí sólo se atiende a quien dice ir a esa dirección o a la
 * que el propietario declaró; quién es de verdad lo comprueba cada canal.
 */
const HOST = "127.0.0.1";
const TRIES = 10;

const listening = (server, port) => new Promise((resolve, reject) => {
  server.once("error", reject);
  server.listen(port, HOST, () => { server.off("error", reject); resolve(server.address().port); });
});

/** El primer puerto libre desde `preferred` (0, el que dé el sistema). Es para siempre: el túnel del propietario apunta a él. */
export async function freePort(preferred) {
  for (let port = preferred; ; port += 1) {
    const server = createServer();
    try { return await listening(server, port < preferred + TRIES ? port : 0); } catch (error) { if (error.code !== "EADDRINUSE" && error.code !== "EACCES") throw error; } finally { await new Promise((done) => { server.close(done); }); }
  }
}

/** Contesta, con las cabeceras de las páginas de Nilo. */
export function answer(response, status, body = "", headers = {}) {
  const json = typeof body === "object" && !Buffer.isBuffer(body);
  response.writeHead(status, { ...SECURITY_HEADERS, ...(json ? { "Content-Type": "application/json; charset=utf-8" } : {}), ...headers });
  response.end(json ? JSON.stringify(body) : body);
}

/**
 * Abre la puerta de `adapter` en `data.port`. `arrive(eventos)` los atiende y guarda, o
 * falla; `pairing`, si aún se está conectando. `heard()` espera a que alguien con
 * permiso pase por ella: es la prueba de que se llega.
 */
export async function openDoor({ adapter, data, arrive, pairing = false, env = process.env }) {
  let waiting = [];
  const contact = () => { for (const done of waiting.splice(0)) done(); };
  const handle = adapter.door({ data, env, pairing, contact, arrive: async (events) => { await arrive(events); contact(); } });
  const names = new Set([`${HOST}:${data.port}`, `localhost:${data.port}`, ...(data.address ? [new URL(data.address).host] : [])]);
  const server = createServer(async (request, response) => {
    try {
      if (!names.has(String(request.headers.host ?? "").toLowerCase())) return answer(response, 421);
      return await handle(request, response, new URL(request.url ?? "/", `http://${HOST}`));
    } catch (error) {
      if (response.headersSent) return response.end();
      // Lo que no está previsto se dice sin detalles: quien pregunta puede no ser él.
      return answer(response, error.status ?? 500, { error: { code: error.status ? error.code : "CHAT-DOOR-FAILED", message: error.status ? error.message : t("Nilo no pudo atenderlo. Inténtalo otra vez.") } });
    }
  });
  server.maxConnections = 200;
  try { await listening(server, data.port); } catch (error) {
    throw error.code === "EADDRINUSE" ? new Error(t`el puerto ${data.port} de este equipo lo está usando otro programa`) : error;
  }
  return { heard: () => new Promise((done) => { waiting.push(done); }),
    close: () => new Promise((done) => { waiting = []; server.closeAllConnections(); server.close(() => done()); }) };
}

/** La misma puerta como la usa quien conecta: cada lote que llega, para buscar en él el código. */
export async function pairingDoor(options) {
  const arrived = [];
  let wake = () => {};
  const door = await openDoor({ ...options, pairing: true, arrive: async (events) => { arrived.push(...events); wake(); } });
  return { close: door.close, next: async ({ signal }) => {
    if (!arrived.length) await new Promise((done) => { wake = done; signal.addEventListener("abort", done, { once: true }); });
    signal.throwIfAborted();
    return { events: arrived.splice(0) };
  } };
}
