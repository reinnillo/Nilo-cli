import { watch } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { snapshotPaths } from "#core/snapshot";
import { t } from "#core/texts";
import { RAISE_WATCH_LIMIT, watchFolders } from "#core/watch-folders";
import { REPORT_FILE } from "#knowledge/exploration-report";
import { viewRegistryPath } from "#runtime/view-registry";

/**
 * Enterarse de que el estado de un proyecto cambió (IW3, 1.8.0): lo usan la
 * página y `nilo top`.
 *
 * Se observan `.Nilo/` y el informe de la raíz. En Linux el observador recursivo
 * de Node pone un vigilante por fichero y, si el sistema no da más, calla los de
 * dentro: aquí va uno por carpeta, que ya avisa de sus ficheros. Cuando no se
 * puede observar, al arrancar o después, se compara el estado cada pocos
 * segundos: la vista se entera más tarde, pero nunca deja de abrir ni de ponerse
 * al día. Lo que la propia vista escribe no cuenta: su registro, los bloqueos, los
 * temporales y la caché de instantáneas.
 */

export const POLL_MS = 5_000;
/** Comparar no ocupa más de una vigésima parte del tiempo, por grande que sea el proyecto. */
const POLL_SHARE = 20;

const normalized = (path) => path.replaceAll("\\", "/").toLowerCase();

/** Los cambios que no son del estado: el registro de la vista, la caché de instantáneas, los bloqueos y los temporales. */
function ignored(root) {
  const own = new Set([viewRegistryPath(root), snapshotPaths(root).index].map(normalized));
  const locks = normalized(join(root, ".Nilo", "runtime", "locks"));
  return (path) => {
    const value = normalized(path);
    return own.has(value) || value === locks || value.startsWith(`${locks}/`) || /\.tmp$|\.next$|~$/.test(value);
  };
}

/** Lo que hay ahora: cada fichero del estado con su fecha y su tamaño. */
async function footprint(root, skip) {
  const files = new Map();
  const note = async (path) => { try { const info = await stat(path); files.set(path, `${info.mtimeMs}:${info.size}`); } catch { /* desapareció mientras se miraba */ } };
  const walk = async (directory) => {
    let entries;
    try { entries = await readdir(directory, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const path = join(directory, entry.name);
      if (skip(path)) continue;
      if (entry.isDirectory()) await walk(path); else await note(path);
    }
  };
  await walk(join(root, ".Nilo"));
  await note(join(root, REPORT_FILE));
  return files;
}

function differences(before, after) {
  const paths = [...after].filter(([path, mark]) => before.get(path) !== mark).map(([path]) => path);
  for (const path of before.keys()) if (!after.has(path)) paths.push(path);
  return paths;
}

/** Observa `.Nilo/` entera: en Linux, un vigilante por carpeta; en Windows y Mac, el del sistema, que ya es uno. */
const observeState = (path, options, listener) => (options.recursive && process.platform === "linux"
  ? watchFolders(path, { skip: options.skip }, listener) : watch(path, { recursive: options.recursive === true }, listener));

/** Por qué no se observa y cada cuánto se compara, para enseñárselo a quien mira. */
export function describePolling({ code, every_seconds: seconds }) {
  const full = code === "ENOSPC" || code === "EMFILE";
  return t`${full ? t("El sistema no deja vigilar más ficheros") : t`No se pueden vigilar los ficheros (${code})`}: los cambios se ven cada ${seconds} segundos y no al momento.`
    + (code === "ENOSPC" ? t` Para que vuelva a ser al momento: ${RAISE_WATCH_LIMIT}` : "");
}

/**
 * Llama a `onChange(paths)` tras cada ráfaga de cambios del estado y devuelve la
 * función que deja de observar. Que algo desaparezca mientras se mira (en Linux,
 * una carpeta de bloqueo que otro proceso ya soltó) es un cambio más. Si no se
 * puede observar, `onPolling({ code, every_seconds })` lo dice una vez y se sigue
 * comparando el estado.
 */
export function watchState(root, { onChange, onPolling = () => {}, debounceMs = 250, observe = observeState, pollMs = POLL_MS }) {
  const skip = ignored(root);
  const pending = new Set();
  const watchers = [];
  let timer = null;
  let poll = null;
  let stopped = false;
  const queue = (path) => {
    if (skip(path)) return;
    pending.add(path);
    clearTimeout(timer);
    timer = setTimeout(() => { const paths = [...pending]; pending.clear(); onChange(paths); }, debounceMs);
  };
  const release = () => { for (const watcher of watchers.splice(0)) watcher.close(); };
  let polling = false;
  const compare = (error) => {
    if (polling || stopped) return;
    polling = true;
    release();
    let before = null;
    const turn = async () => {
      const started = Date.now();
      const after = await footprint(root, skip);
      if (stopped) return;
      if (before) for (const path of differences(before, after)) queue(path);
      // Lo que cambió entre perder el vigilante y la primera foto no se sabe: se relee todo una vez.
      else onChange([]);
      before = after;
      poll = setTimeout(turn, Math.max(pollMs, (Date.now() - started) * POLL_SHARE));
      poll.unref?.();
    };
    onPolling({ code: error?.code ?? t("desconocido"), every_seconds: Math.max(1, Math.round(pollMs / 1000)) });
    poll = setTimeout(turn, 0);
  };
  try {
    watchers.push(observe(join(root, ".Nilo"), { recursive: true, skip }, (_, name) => { if (name) queue(join(root, ".Nilo", name.toString())); }));
    watchers.push(observe(root, {}, (_, name) => { if (name?.toString() === REPORT_FILE) queue(join(root, REPORT_FILE)); }));
    for (const watcher of [...watchers]) watcher.on("error", (error) => (error?.code === "ENOENT" ? queue(error.path ?? join(root, ".Nilo")) : compare(error)));
  } catch (error) { compare(error); }
  return () => { stopped = true; clearTimeout(timer); clearTimeout(poll); release(); };
}
