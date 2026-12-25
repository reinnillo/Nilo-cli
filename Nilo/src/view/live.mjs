import { sha256 } from "#core/json";
import { projectActivity } from "#view/activity";
import { workChanges } from "#view/changes";
import { VIEW_SECTIONS, projectView } from "#view/project-view";
import { describePolling, watchState } from "#view/watch";

/**
 * La vista en vivo (S2, 18.1.0): observa el estado (`#view/watch`), agrupa las
 * ráfagas de cambios, reconstruye el modelo en cola y avisa por Server-Sent
 * Events sólo de las secciones cuya huella cambió (y de la actividad, si cambió su
 * cabeza). Un cambio que no mueve el modelo, como el contexto de sesión que
 * escriben los hooks en cada turno, no avisa a nadie.
 *
 * Cada aviso lleva lo que se calculó, no sólo qué cambió (E1, 22.2.0): hasta
 * 22.1.0 la página volvía a pedir `/api/view`, que reconstruía otro modelo, y
 * con dos avisos seguidos la respuesta del primero podía llegar después y
 * dejar en pantalla el estado viejo. Ahora `ready` trae el modelo entero y cada
 * `update` su número de orden (`seq`), el contenido de las secciones que
 * cambiaron y los cambios de estado del trabajo (`#view/changes`).
 *
 * El primer modelo se construye en la misma cola, sin que nadie lo espere para
 * escuchar (IW3, 1.8.0): en un proyecto grande tarda, y la página ya está abierta
 * diciendo que carga. Si no se puede construir, dice por qué, y el siguiente
 * cambio lo intenta otra vez.
 */

const HEARTBEAT_MS = 25_000;
const ACTIVITY_HEAD = 50;

/** Lo que la página muestra: el modelo, y las huellas de cada sección y de la cabeza de la actividad. */
async function fingerprint(root) {
  const [view, activity] = await Promise.all([projectView(root), projectActivity(root, { limit: ACTIVITY_HEAD })]);
  return { view, generated_at: view.generated_at, hashes: { ...view.section_hash, activity: sha256(JSON.stringify(activity)) } };
}

/**
 * El canal en vivo: `connect` atiende `/api/events`; `close` corta el
 * observador y las conexiones. Las reconstrucciones van en cola: una ráfaga
 * durante otra espera a que acabe y compara contra lo último que se avisó.
 * `watching()` es `null` mientras se vigila, o por qué se compara cada tanto.
 */
export function startLive(root, { debounceMs = 250, onRebuild = () => {}, build = fingerprint, observe, pollMs } = {}) {
  const clients = new Set();
  let last = null;
  let failure = null;
  let polling = null;
  let seq = 0;
  let queue = Promise.resolve();
  let heartbeat = null;
  const frame = (event, data) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  const broadcast = (event, data) => { for (const client of clients) client.write(frame(event, data)); };
  // El modelo entero con el último número de orden: al conectar o reconectar, la página parte de lo mismo que el canal.
  const ready = () => ({ seq, generated_at: last.generated_at, view: last.view, polling });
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
        const next = await build(root);
        const previous = last;
        last = next;
        failure = null;
        if (!previous) { broadcast("ready", ready()); return; }
        const sections = [...VIEW_SECTIONS, "activity"].filter((section) => next.hashes[section] !== previous.hashes[section]);
        const changes = sections.length ? workChanges(previous.view, next.view) : [];
        if (sections.length) {
          seq += 1;
          const content = Object.fromEntries(sections.filter((section) => section !== "activity").map((section) => [section, next.view[section]]));
          broadcast("update", { seq, sections, content, changes, generated_at: next.generated_at, section_hash: next.view.section_hash });
        }
        onRebuild({ paths, sections, changes, ms: Date.now() - started });
      } catch (error) {
        failure = { message: error.message };
        broadcast("build-error", failure);
        onRebuild({ paths, error, ms: Date.now() - started });
      }
    });
  };
  // Se vigila antes de construir el primer modelo: lo que cambie mientras tanto lo pone al día.
  const stop = watchState(root, { onChange: rebuild, debounceMs, ...(observe ? { observe } : {}), ...(pollMs ? { pollMs } : {}),
    onPolling: (problem) => { polling = { ...problem, message: describePolling(problem) }; broadcast("polling", polling); } });
  rebuild([]);
  const first = queue;
  let built = false;
  first.then(() => { built = true; });
  const connect = (request, response) => {
    response.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-store", Connection: "keep-alive",
      "X-Content-Type-Options": "nosniff" });
    response.write("retry: 2000\n\n");
    if (last) response.write(frame("ready", ready()));
    if (failure) response.write(frame("build-error", failure));
    clients.add(response);
    heartbeat ??= setInterval(() => { for (const client of clients) client.write(": ping\n\n"); }, HEARTBEAT_MS);
    heartbeat.unref?.();
    request.on("close", () => {
      clients.delete(response);
      if (!clients.size) { clearInterval(heartbeat); heartbeat = null; }
    });
  };
  /** El modelo que pide la página: el primero, si aún se está construyendo, sin construir otro a la vez; después, uno del momento. */
  const view = async () => {
    if (!built) { await first; if (last) return last.view; }
    return projectView(root);
  };
  const close = async () => {
    stop();
    clearInterval(heartbeat);
    for (const client of clients) client.end();
    clients.clear();
    await queue;
  };
  return { connect, close, view, watching: () => polling, rebuild: () => rebuild([]), idle: () => queue };
}
