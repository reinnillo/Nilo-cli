import { mkdir, readdir, rm } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { readJson, writeJsonAtomic } from "#core/json";
import { harnessPaths } from "#core/paths";

/**
 * Lo que un cierre deja por hacer (CA1, 1.8.5). Quien da una orden y encuentra a Nilo ocupado recibe el error y la repite; el
 * fin de un agente o de una revisión no tiene a nadie que repita, y lo que dejaba para el final se perdía. Ahora lo apunta aquí
 * primero, sin candado, y lo borra al hacerlo; si no pudo, lo termina el siguiente que toma `control` (`#work/control`).
 *
 * Un apunte es un fichero de `.Nilo/runtime/closings/`: `release`, los claims que hay que soltar, nombrados uno a uno, o
 * `block_run`, un run de bloque cerrado al que le falta lanzar lo siguiente. Uno que falló por otra cosa que no fuera estar
 * ocupado guarda su `error` y no se repite.
 */
const directory = (root) => join(harnessPaths(root).runtime, "closings");
const pathOf = (root, id) => join(directory(root), `${id}.json`);

export async function noteClosing(root, closing) {
  await mkdir(directory(root), { recursive: true });
  const noted = { closing_id: `${Date.now()}-${randomUUID().slice(0, 8)}`, at: new Date().toISOString(), ...closing };
  await updateClosing(root, noted);
  return noted;
}

export const updateClosing = (root, closing) => writeJsonAtomic(pathOf(root, closing.closing_id), closing);
export const forgetClosing = (root, { closing_id: id }) => rm(pathOf(root, id), { force: true });

/** Lo apuntado, del más antiguo al más nuevo. Uno que otro acaba de terminar ya no está. */
export async function openClosings(root) {
  const missing = (value) => (error) => { if (error.code === "ENOENT") return value; throw error; };
  const names = (await readdir(directory(root)).catch(missing([]))).filter((name) => name.endsWith(".json")).sort();
  return (await Promise.all(names.map((name) => readJson(join(directory(root), name)).catch(missing(null))))).filter((closing) => closing && !closing.error);
}

/** El apunte de un run de bloque, o null. */
export const blockRunClosing = async (root, runId) => (await openClosings(root)).find((closing) => closing.block_run === runId) ?? null;

/** Cuánto se espera a quien lo apuntó antes de darlo por muerto, y cuántas veces se intenta lanzar lo siguiente. */
const ABANDONED_MS = 120_000;
const TRIES = 3;

/**
 * ¿Lo puede terminar otro ya? Soltar, siempre: se hace con `control` tomado y nombra su claim. Lanzar lo siguiente, sólo si
 * quien lo apuntó dijo que no pudo o ya no está: hasta entonces lo está haciendo él.
 */
export const closingDue = (closing, now = Date.now()) => Boolean(closing.release)
  || ((closing.tries ?? 0) < TRIES && (closing.waiting === true || now - Date.parse(closing.at) > ABANDONED_MS));
