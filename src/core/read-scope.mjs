import { AsyncLocalStorage } from "node:async_hooks";
import { access, readdir, readFile } from "node:fs/promises";

/**
 * El ámbito de lectura de una operación (N2, 1.0.24). Una decisión de `next`
 * consulta muchas veces lo mismo —el árbol de cada iniciativa, el run de cada
 * unit, la raíz del proyecto— desde módulos que no se conocen; con 200 units
 * eran 9.290 operaciones de fichero por decisión. Dentro de un ámbito, cada
 * lectura apuntada se hace una vez y las demás reciben la misma respuesta;
 * fuera, va al disco como siempre.
 *
 * Sólo se apunta lo que la operación no escribe: un lector apuntado vería un
 * valor viejo de lo que ella misma cambiase. Lo apuntado guarda texto, no
 * objetos: cada llamador parsea su copia y nadie muta la de otro. Una escritura
 * atómica (`writeTextAtomic`) dentro del ámbito olvida lo guardado de su ruta.
 * El ámbito es de la operación, no del proceso: la vista y `wake` viven mucho.
 */

const scope = new AsyncLocalStorage();

/**
 * Corre `operation` en un ámbito de lectura, que termina con ella. Dentro de
 * otro ámbito es el mismo: la operación de fuera (un hook que decide y después
 * mide el progreso) lo abarca.
 */
export function withReadScope(operation) {
  return scope.getStore() ? operation() : scope.run(new Map(), operation);
}

/** La respuesta de `read` para `key`: dentro de un ámbito, la primera; fuera, siempre una nueva. */
export function scopedRead(key, read) {
  const memo = scope.getStore();
  if (!memo) return read();
  if (!memo.has(key)) memo.set(key, read());
  return memo.get(key);
}

/** El texto de `path`, o null si no existe; dentro de un ámbito se lee una vez. Cualquier otro error sube. */
export function scopedText(path) {
  return scopedRead(`text:${path}`, () => readFile(path, "utf8")
    .catch((error) => (error?.code === "ENOENT" ? null : Promise.reject(error))));
}

/** Lo ya leído para `key` en el ámbito, sin leerlo si no está: undefined fuera de un ámbito o si nadie lo leyó. */
export function scopedPeek(key) {
  return scope.getStore()?.get(key);
}

/** Si `path` existe; dentro de un ámbito se pregunta una vez. */
export function scopedExists(path) {
  return scopedRead(`exists:${path}`, () => access(path).then(() => true, () => false));
}

/** Las entradas de `directory` (`Dirent`), o ninguna si no existe; dentro de un ámbito se lista una vez. */
export function scopedList(directory) {
  return scopedRead(`list:${directory}`, () => readdir(directory, { withFileTypes: true })
    .catch((error) => (error?.code === "ENOENT" ? [] : Promise.reject(error))));
}

/** Lo que se escribe en `path` deja de valer lo leído antes en el ámbito. */
export function forgetScopedText(path) {
  forgetScopedRead(`text:${path}`);
}

/** El dueño de un índice derivado lo invalida cuando escribe sus registros. */
export function forgetScopedRead(key) { scope.getStore()?.delete(key); }
