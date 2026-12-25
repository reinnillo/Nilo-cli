import { randomUUID } from "node:crypto";
import { readlinkSync } from "node:fs";
import { readdir, rm } from "node:fs/promises";
import { hostname } from "node:os";
import { dirname, join } from "node:path";
import { readJson, writeJsonAtomic } from "#core/json";
import { ownerHome } from "#core/paths";
import { pidExists, processIdentity } from "#core/process-table";
import { t } from "#core/texts";

/**
 * Las fichas de lo que Nilo tiene en marcha en esta máquina, en
 * `NILO_HOME/processes/`: un comando, un árbol temporal (RC1, 1.8.0) y el turno de
 * una tarea pesada (RC2) y un agente con su supervisor (AG1). Cada una dice qué Nilo la escribió, con su pid y quién
 * era ese pid: la de uno que ya no vive no cuenta y la quita `sweepAbandoned`.
 */

/** Cuánto pueden diferir la hora en que un proceso dice que arrancó y la que da el sistema. */
const OWNER_MARGIN_MS = 60_000;
/** Dónde vale un pid: la máquina y, en Linux, su espacio de procesos (un contenedor o el encierro del chat tienen otro). */
export const pidSpace = () => `${hostname()}${process.platform === "linux" ? `|${readlinkSync("/proc/self/ns/pid")}` : ""}`;
const recordsDirectory = (env = process.env) => join(ownerHome(env), "processes");
/** Lo que distingue un comando, y a todo lo que arranca, de cualquier otro. */
export const newMark = () => randomUUID().replaceAll("-", "");

/** Quién es este proceso, para que otro sepa después si sigue vivo (`ownerAlive`). */
export const ownerRecord = () => ({ pid: process.pid, space: pidSpace(), identity: processIdentity(process.pid), started_at: performance.timeOrigin });

/** Escribe la ficha de algo que dura. En una carpeta donde Nilo no puede escribir (el encierro de otra CLI) sigue sin ella y lo dice. */
export async function track(record) {
  const path = join(recordsDirectory(), `${record.kind}-${record.mark}.json`);
  try {
    await writeJsonAtomic(path, { schema_version: "1.0.0", owner: ownerRecord(), ...record });
    return { release: () => rm(path, { force: true }) };
  } catch (error) {
    if (!["EACCES", "EPERM", "EROFS"].includes(error.code)) throw error;
    return { problem: t`sin ficha en ${dirname(path)}: ${error.message}`, release: async () => {} };
  }
}

export async function records(env) {
  const directory = recordsDirectory(env);
  const names = await readdir(directory).catch((error) => { if (error.code === "ENOENT") return []; throw error; });
  const found = [];
  for (const name of names.filter((entry) => entry.endsWith(".json"))) {
    const path = join(directory, name);
    // La que otro Nilo acaba de quitar, y la que no se terminó de escribir, no dicen nada que se pueda cerrar.
    const record = await readJson(path).catch((error) => { if (error.code === "ENOENT" || error instanceof SyntaxError) return null; throw error; });
    if (record?.owner && record.mark) found.push({ ...record, path });
  }
  return found;
}

/** Si vive el Nilo que escribió la ficha: el mismo proceso, no otro con su número. */
export async function ownerAlive({ owner, expires_at: expires }, listing) {
  // Desde otro espacio de procesos no se le ve, y no verlo no dice que haya muerto.
  if (owner.space && owner.space !== pidSpace()) return Date.now() < expires;
  if (!pidExists(owner.pid)) return false;
  if (owner.identity) return processIdentity(owner.pid) === owner.identity;
  // En Windows saber quién es cuesta un listado: antes de que venza lo que tenía entre manos, se le cree.
  if (owner.pid === process.pid || Date.now() < expires) return true;
  const entry = (await listing()).find(({ pid }) => pid === owner.pid);
  return Boolean(entry) && Math.abs(entry.start - owner.started_at) < OWNER_MARGIN_MS;
}
