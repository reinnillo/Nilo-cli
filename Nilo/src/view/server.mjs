import { createServer } from "node:http";
import { SECURITY_HEADERS } from "#core/http";
import { resolveProject } from "#core/paths";
import { t } from "#core/texts";
import { actionHandler, isAction } from "#view/actions";
import { pairedPort } from "#autonomy/browsers";
import { projectActivity } from "#view/activity";
import { renderShell, uiBundle } from "#view/bundle";
import { niloFiles, readNiloFile } from "#view/files";
import { startLive } from "#view/live";
import { projectView } from "#view/project-view";
import { searchNotes, showNotes } from "#knowledge/notes";
import { diagnose } from "#runtime/diagnosis";
import { usageDetail } from "#view/usage-view";
import { vendorFile } from "#view/vendor";

/**
 * `nilo view` (S1, 18.1.0): sirve la vista del proyecto en loopback. Leer es
 * sólo `GET` y no cambia nada; lo que actúa entra por `/api/act/`, con su propia
 * puerta (`#view/actions`, IW1, 1.8.0). Sólo atiende peticiones cuyo `Host` es la
 * propia dirección local, para que otra página no pueda leer el estado
 * cambiando a qué IP resuelve su dominio.
 */

// Literales numéricos: la frontera de red no se delega en la resolución de nombres.
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "::1"]);
const PREFERRED_PORT = 4317;
const PORT_ATTEMPTS = 10;

const TYPES = Object.freeze({ html: "text/html; charset=utf-8", js: "text/javascript; charset=utf-8", css: "text/css; charset=utf-8",
  json: "application/json; charset=utf-8" });

function send(response, status, type, body, headers = {}) {
  response.writeHead(status, { ...SECURITY_HEADERS, ...(type ? { "Content-Type": TYPES[type] } : {}), ...headers });
  response.end(body);
}

const sendJson = (response, status, value) => send(response, status, "json", JSON.stringify(value));

const hostOf = (host) => (host === "::1" ? "[::1]" : host);

/** Los `Host` que son esta misma dirección: la IP con su puerto y, en IPv4, `localhost`. */
function allowedHosts(host, port) {
  const names = [`${hostOf(host)}:${port}`];
  if (host === "127.0.0.1") names.push(`localhost:${port}`);
  return new Set(names);
}

/**
 * El servidor de la vista, sin escuchar todavía. `routes` deja a quien lo monta
 * (el modo en vivo) añadir las suyas.
 */
export function viewHandler(root, { routes = {}, act = null } = {}) {
  let bundle = null;
  let hosts = new Set();
  const handler = async (request, response) => {
    if (!hosts.has(String(request.headers.host ?? "").toLowerCase())) return send(response, 421, "json", JSON.stringify({ error: { code: "VIEW-HOST-REJECTED" } }));
    const url = new URL(request.url ?? "/", "http://localhost");
    if (act && isAction(url)) return act(request, url, (status, value, headers) => send(response, status, "json", JSON.stringify(value), headers));
    if (request.method !== "GET") return send(response, 405, null, "", { Allow: "GET" });
    try {
      if (routes[url.pathname]) return await routes[url.pathname](request, response, url);
      if (url.pathname === "/") return send(response, 200, "html", renderShell({ title: "Nilo" }));
      if (url.pathname === "/app.js" || url.pathname === "/app.css") {
        bundle ??= await uiBundle();
        return url.pathname === "/app.js" ? send(response, 200, "js", bundle.script) : send(response, 200, "css", bundle.styles);
      }
      // Las librerías de terceros: sólo las del manifiesto, comprobadas contra su sha256 (R1, 22.3.0).
      if (url.pathname.startsWith("/vendor/")) {
        const content = await vendorFile(url.pathname.slice("/vendor/".length));
        return content === null ? sendJson(response, 404, { error: { code: "VIEW-NOT-FOUND" } }) : send(response, 200, "js", content);
      }
      if (url.pathname === "/api/view") return sendJson(response, 200, await projectView(root));
      if (url.pathname === "/api/activity") {
        const limit = Number.parseInt(url.searchParams.get("limit") ?? "200", 10);
        return sendJson(response, 200, await projectActivity(root, { since: url.searchParams.get("since"), limit: Number.isFinite(limit) ? limit : 200 }));
      }
      // El detalle del consumo con filtros (O2, 22.2.0), del mismo lector que la sección `usage`.
      if (url.pathname === "/api/usage") return sendJson(response, 200, await usageDetail(root, url.searchParams));
      // En qué se fue el tiempo de una unit (T1, 1.8.0): cruza varios registros, así que sólo al abrirla.
      if (url.pathname === "/api/time") return sendJson(response, 200, await diagnose({ project: root, id: url.searchParams.get("unit") ?? "" }));
      // Las notas (NT6, 1.4.0): la búsqueda la hace el motor de las notas, sin cargarlas todas; el detalle, note:show.
      if (url.pathname === "/api/notes/search") {
        return sendJson(response, 200, await searchNotes({ project: root, query: url.searchParams.get("q") ?? "", status: url.searchParams.get("status") ?? "todas", max: 50 }));
      }
      if (url.pathname === "/api/notes/show") return sendJson(response, 200, await showNotes({ project: root, ids: [url.searchParams.get("id") ?? ""] }));
      if (url.pathname === "/api/files") return sendJson(response, 200, await niloFiles(root));
      if (url.pathname === "/api/file") return sendJson(response, 200, await readNiloFile(root, url.searchParams.get("path") ?? ""));
      return sendJson(response, 404, { error: { code: "VIEW-NOT-FOUND" } });
    } catch (error) {
      const status = { "VIEW-FILE-NOT-LISTED": 404, "VIEW-USAGE-FILTER": 400, "DIAGNOSE-FILTER": 400, "NOTE-QUERY-REQUIRED": 400, "NOTE-STATUS-INVALID": 400, "NOTE-NOT-FOUND": 404,
        "NOTE-ID-REQUIRED": 400 }[error.code] ?? 500;
      return sendJson(response, status, { error: { code: status === 500 ? "VIEW-BUILD-FAILED" : error.code, message: error.message } });
    }
  };
  return { handler, listening: (host, port) => { hosts = allowedHosts(host, port); } };
}

async function listen(server, host, port) {
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => { server.off("error", reject); resolve(); });
  });
}

/**
 * Levanta la vista. Sin `port`, prueba desde el preferido y, si están ocupados,
 * toma uno libre; con `port`, ése o falla. `watching` ajusta el observador (`startLive`).
 */
export async function startViewServer({ project = ".", host = "127.0.0.1", port = null, live = true, onRebuild, watching = {}, env = process.env, system = {} } = {}) {
  if (!LOOPBACK_HOSTS.has(host)) throw new Error(t`VIEW-LOOPBACK-REQUIRED: la vista sólo escucha en 127.0.0.1 o ::1, no en ${host}`);
  const root = await resolveProject(project);
  // Primero se escucha y después se construye el modelo (IW3, 1.8.0): en un proyecto grande, la página abre y dice que carga.
  let channel = null;
  const act = actionHandler(root, { env, system, changed: () => channel?.rebuild() });
  const { handler, listening } = viewHandler(root, { routes: live ? {
    "/api/events": (request, response) => channel.connect(request, response),
    "/api/view": async (_, response) => sendJson(response, 200, await channel.view()),
  } : {}, act });
  const server = createServer(handler);
  // Si ya se autorizó un navegador para esta página, vale para aquella dirección.
  const known = port === null ? await pairedPort(root, { env }) : null;
  const candidates = port !== null ? [port] : [...(known ? [known] : []), ...Array.from({ length: PORT_ATTEMPTS }, (_, index) => PREFERRED_PORT + index), 0];
  for (const [index, candidate] of candidates.entries()) {
    try { await listen(server, host, candidate); break; } catch (error) {
      if (error.code !== "EADDRINUSE" || index === candidates.length - 1) throw error;
    }
  }
  const { port: bound } = server.address();
  if (live) channel = startLive(root, { onRebuild, ...watching });
  listening(host, bound);
  const close = async () => {
    await act.close();
    await channel?.close();
    await new Promise((resolve, reject) => {
      server.closeAllConnections?.();
      server.close((error) => (error ? reject(error) : resolve()));
    });
  };
  return { root, server, url: `http://${hostOf(host)}:${bound}/`, close, live: channel };
}
