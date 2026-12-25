import { readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { writeJsonAtomic } from "#core/json";
import { exists, harnessPaths } from "#core/paths";

/**
 * La vista abierta del proyecto (S1, 18.1.0): `.Nilo/runtime/view.json` con su
 * URL, la raíz que sirve, el pid del proceso que la sirve y cuándo arrancó. Un
 * segundo `nilo view` abre la que hay en vez de levantar otro servidor, y `next`
 * da su URL (F1). Las dos preguntan aquí: un registro que viajó con una copia
 * del proyecto es de otra raíz y no cuenta, aunque su proceso siga vivo.
 */

export const viewRegistryPath = (root) => join(harnessPaths(root).runtime, "view.json");

/** ¿Sigue vivo el proceso? Sin permiso para señalarlo, existe. */
export function processAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (error) { return error.code === "EPERM"; }
}

/** La vista abierta de esta raíz, o null si no hay registro, es de otra raíz o su proceso ya no vive. */
export async function openView(root) {
  const path = viewRegistryPath(root);
  if (!(await exists(path))) return null;
  let entry;
  try { entry = JSON.parse(await readFile(path, "utf8")); } catch { return null; }
  return typeof entry?.url === "string" && entry.root === root && processAlive(entry.pid) ? entry : null;
}

export async function registerView(root, { url, pid = process.pid, now = new Date() }) {
  const entry = { url, root, pid, started_at: now.toISOString() };
  await writeJsonAtomic(viewRegistryPath(root), entry);
  return entry;
}

/** Quita el registro si es de este proceso: otro `nilo view` pudo tomarlo. */
export async function clearView(root, pid = process.pid) {
  const path = viewRegistryPath(root);
  if (!(await exists(path))) return;
  let entry = null;
  try { entry = JSON.parse(await readFile(path, "utf8")); } catch { entry = null; }
  if (!entry || entry.pid === pid) await rm(path, { force: true });
}
