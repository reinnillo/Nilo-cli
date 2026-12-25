import { EventEmitter } from "node:events";
import { readdirSync, statSync, watch } from "node:fs";
import { join } from "node:path";
import { t } from "#core/texts";

/**
 * Vigilar una carpeta entera con un vigilante por carpeta (IW3, 1.8.0). En
 * Linux el recursivo de Node pone uno por fichero y, cuando el sistema no da
 * más, no avisa de los que le faltaron.
 */

/** El límite de Linux que se agota, dicho con la orden que lo sube. */
export const RAISE_WATCH_LIMIT = "sudo sysctl fs.inotify.max_user_watches=524288";

const entriesOf = (directory) => { try { return readdirSync(directory, { withFileTypes: true }); } catch { return []; } };
/** Quién es la carpeta de esa ruta, o `null` si no hay una: borrada y creada otra vez es otra. */
const identityOf = (path) => { try { const info = statSync(path); return info.isDirectory() ? info.ino : null; } catch { return null; } };

/**
 * Un vigilante por carpeta de `directory`, con la forma del de `fs.watch`
 * recursivo: `listener(evento, ruta relativa)`, `error` y `close()`. Una carpeta
 * nueva se vigila y se avisa de lo que ya trae: pudo llenarse antes de vigilarla.
 */
export function watchFolders(directory, { skip = () => false, observe = watch } = {}, listener = () => {}) {
  const emitter = new EventEmitter();
  const watched = new Map();
  let closed = false;
  const forget = (relative) => {
    for (const [path, entry] of [...watched]) {
      if (path !== relative && !path.startsWith(`${relative}/`)) continue;
      watched.delete(path);
      entry.watcher.close();
    }
  };
  const failed = (error) => { if (!closed) emitter.emit("error", error); };
  const add = (relative, { announce }) => {
    const path = relative ? join(directory, relative) : directory;
    const identity = identityOf(path);
    if (identity === null || skip(path)) return;
    let watcher;
    try { watcher = observe(path, (event, name) => { if (name) changed(relative, event, name.toString()); }); } catch (error) {
      // Desapareció entre mirarla y vigilarla: su carpeta avisará. Lo demás (el límite del sistema) lo decide quien observa.
      if (error.code === "ENOENT" && relative) return;
      throw error;
    }
    watched.set(relative, { watcher, identity });
    watcher.on("error", (error) => { if (relative && identityOf(path) === null) forget(relative); else failed(error); });
    for (const entry of entriesOf(path)) {
      const child = relative ? `${relative}/${entry.name}` : entry.name;
      if (entry.isDirectory()) add(child, { announce });
      else if (announce) listener("rename", child);
    }
  };
  const changed = (parent, event, name) => {
    if (closed) return;
    const relative = parent ? `${parent}/${name}` : name;
    const known = watched.get(relative);
    const identity = identityOf(join(directory, relative));
    if (known && known.identity !== identity) forget(relative);
    listener(event, relative);
    if (identity === null || watched.has(relative)) return;
    try { add(relative, { announce: true }); } catch (error) { failed(error); }
  };
  const close = () => { closed = true; forget(""); for (const entry of watched.values()) entry.watcher.close(); watched.clear(); };
  emitter.close = close;
  Object.defineProperty(emitter, "size", { get: () => watched.size });
  try { add("", { announce: false }); } catch (error) { close(); throw error; }
  return emitter;
}

/** ¿Deja el sistema vigilar ahora mismo toda esa carpeta? `null` si sí; si no, el código con que se niega. */
export function folderWatchProblem(directory, options = {}) {
  try { watchFolders(directory, options).close(); return null; } catch (error) { return error.code ?? t("desconocido"); }
}
