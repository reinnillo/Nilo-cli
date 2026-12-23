import { watch } from "node:fs";
import { join } from "node:path";
import { sha256 } from "#core/json";
import { snapshotPaths } from "#core/snapshot";
import { REPORT_FILE } from "#knowledge/exploration-report";
import { viewRegistryPath } from "#runtime/view-registry";
import { projectActivity } from "#view/activity";
import { workChanges } from "#view/changes";
import { VIEW_SECTIONS, projectView } from "#view/project-view";

/**
 * La vista en vivo (S2, 18.1.0): observa `.Nilo/` y los `.md` que Nilo escribe
 * en la raíz, agrupa las ráfagas de cambios, reconstruye el modelo en cola y
 * avisa por Server-Sent Events sólo de las secciones cuya huella cambió (y de la
 * actividad, si cambió su cabeza). Un cambio que no mueve el modelo, como el
 * contexto de sesión que escriben los hooks en cada turno, no avisa a nadie.
 *
 * Cada aviso lleva lo que se calculó, no sólo qué cambió (E1, 22.2.0): hasta
 * 22.1.0 la página volvía a pedir `/api/view`, que reconstruía otro modelo, y
 * con dos avisos seguidos la respuesta del primero podía llegar después y
 * dejar en pantalla el estado viejo. Ahora `ready` trae el modelo entero y cada
 * `update` su número de orden (`seq`), el contenido de las secciones que
 * cambiaron y los cambios de estado del trabajo (`#view/changes`).
 *
 * Lo que la propia vista escribe o refresca no se observa: su registro y la
 * caché de stat de las instantáneas sin git.
 */

const HEARTBEAT_MS = 25_000;
const ACTIVITY_HEAD = 50;

const normalized = (path) => path.replaceAll("\\", "/");

/** Los cambios que no son del estado: el registro de la vista, la caché de instantáneas, locks y temporales. */
function ignored(root) {
  const own = new Set([viewRegistryPath(root), snapshotPaths(root).index].map((path) => normalized(path).toLowerCase()));
  const locks = normalized(join(root, ".Nilo", "runtime", "locks")).toLowerCase();
  return (path) => {
    const value = normalized(path).toLowerCase();
    return own.has(value) || value.startsWith(`${locks}/`) || /\.tmp$|\.next$|~$/.test(value);
  };
}

/**
 * Llama a `onChange(paths)` tras cada ráfaga de cambios del estado. Devuelve la
 * función que deja de observar. Un error del observador se entrega a `onError`,
 * salvo que algo desaparezca mientras lo mira (en Linux, una carpeta de bloqueo
 * que otro proceso ya soltó): eso es un cambio más, y sigue observando.
 */
export function watchState(root, { onChange, onError = () => {}, debounceMs = 250, observe = watch }) {
  const skip = ignored(root);
  const pending = new Set();
  let timer = null;
  const queue = (path) => {
    if (skip(path)) return;
    pending.add(path);
    clearTimeout(timer);
    timer = setTimeout(() => { const paths = [...pending]; pending.clear(); onChange(paths); }, debounceMs);
  };
  const state = observe(join(root, ".Nilo"), { recursive: true }, (_, name) => { if (name) queue(join(root, ".Nilo", name.toString())); });
  const report = observe(root, (_, name) => { if (name?.toString() === REPORT_FILE) queue(join(root, REPORT_FILE)); });
  for (const watcher of [state, report]) watcher.on("error", (error) => (error?.code === "ENOENT" ? queue(error.path ?? join(root, ".Nilo")) : onError(error)));
  return () => { clearTimeout(timer); state.close(); report.close(); };
}

/** Lo que la página muestra: el modelo, y las huellas de cada sección y de la cabeza de la actividad. */
async function fingerprint(root) {
  const [view, activity] = await Promise.all([projectView(root), projectActivity(root, { limit: ACTIVITY_HEAD })]);
  return { view, generated_at: view.generated_at, hashes: { ...view.section_hash, activity: sha256(JSON.stringify(activity)) } };
}

/**
 * El canal en vivo: `connect` atiende `/api/events`; `close` corta el
 * observador y las conexiones. Las reconstrucciones van en cola: una ráfaga
 * durante otra espera a que acabe y compara contra lo último que se avisó.
 */
export async function startLive(root, { debounceMs = 250, onRebuild = () => {} } = {}) {
  const clients = new Set();
  let last = await fingerprint(root);
  let seq = 0;
  let queue = Promise.resolve();
  let heartbeat = null;
  const broadcast = (event, data) => {
    const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const client of clients) client.write(payload);
  };
  // Como mucho una reconstrucción en curso y otra pendiente: lo que llega mientras tanto se suma a la pendiente.
  let pending = null;
  const rebuild = (changed) => {
    if (pending) { for (const path of changed) pending.add(path); return; }
    pending = new Set(changed);
    queue = queue.then(async () => {
      const paths = [...pending];
      pending = null;
      const started = Date.now();
      try {
        const next = await fingerprint(root);
        const sections = [...VIEW_SECTIONS, "activity"].filter((section) => next.hashes[section] !== last.hashes[section]);
        const changes = sections.length ? workChanges(last.view, next.view) : [];
        last = next;
        if (sections.length) {
          seq += 1;
          const content = Object.fromEntries(sections.filter((section) => section !== "activity").map((section) => [section, next.view[section]]));
          broadcast("update", { seq, sections, content, changes, generated_at: next.generated_at, section_hash: next.view.section_hash });
        }
        onRebuild({ paths, sections, changes, ms: Date.now() - started });
      } catch (error) {
        broadcast("build-error", { message: error.message });
        onRebuild({ paths, error, ms: Date.now() - started });
      }
    });
  };
  const stop = watchState(root, { onChange: rebuild, onError: (error) => broadcast("build-error", { message: error.message }), debounceMs });
  const connect = (request, response) => {
    response.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-store", Connection: "keep-alive",
      "X-Content-Type-Options": "nosniff" });
    // El modelo entero con el último número de orden: al conectar o reconectar, la página parte de lo mismo que el canal.
    response.write(`retry: 2000\nevent: ready\ndata: ${JSON.stringify({ seq, generated_at: last.generated_at, view: last.view })}\n\n`);
    clients.add(response);
    heartbeat ??= setInterval(() => { for (const client of clients) client.write(": ping\n\n"); }, HEARTBEAT_MS);
    heartbeat.unref?.();
    request.on("close", () => {
      clients.delete(response);
      if (!clients.size) { clearInterval(heartbeat); heartbeat = null; }
    });
  };
  const close = async () => {
    stop();
    clearInterval(heartbeat);
    for (const client of clients) client.end();
    clients.clear();
    await queue;
  };
  return { connect, close, rebuild: () => rebuild([]), idle: () => queue };
}
