import { existsSync, realpathSync } from "node:fs";
import { hostname } from "node:os";
import { readMachineIdentity } from "#autonomy/identity";
import { hostPath, insideHost } from "#core/host-paths";
import { t } from "#core/texts";
import { insideWall } from "#core/wall";

/**
 * Un proyecto que cambió de carpeta o de equipo (ME4, 1.8.2). Lo que une su Nilo a Claude y a Codex son rutas completas:
 * el registro de la integración dice para cuál y en qué máquina se escribieron, y aquí se compara con lo que hay. Quien lo
 * repara es el dueño de la integración, `#agents/hooks`.
 */

/** Lo pone un handler que corre para una copia de su proyecto: la sesión abrió con las conexiones de otra carpeta. */
export const HOOKS_FROM_ENV = "NILO_HOOKS_FROM";

const comparable = (path) => { const plain = String(path).replaceAll("\\", "/").replace(/\/+$/, ""); return process.platform === "win32" ? plain.toLowerCase() : plain; };
/** La misma carpeta: por otro enlace, o vista desde Windows y desde su WSL, que no es haberse mudado. */
function sameFolder(one, other) {
  const seen = (path) => { try { return realpathSync(path); } catch { return path; } };
  if (comparable(seen(one)) === comparable(seen(other))) return true;
  const inside = { drives: "/mnt/", distro: "" };
  const crossed = (windows, linux) => /^[A-Za-z]:/.test(windows) && comparable(hostPath(windows, inside)) === comparable(linux);
  return crossed(one, other) || crossed(other, one);
}

/** Dónde se escribió la integración: lo dice su registro o, en los de antes de 1.8.2, la ruta de sus hooks. */
export function integrationRoot(record, local) {
  if (record?.root) return record.root;
  for (const entries of Object.values(local?.hooks ?? {})) for (const entry of entries ?? []) for (const hook of entry?.hooks ?? []) {
    const [, root] = /^(.+?)[\\/]\.Nilo[\\/]hooks[\\/][^\\/]+$/.exec(hook?.args?.[0] ?? "") ?? [];
    if (root) return root;
  }
  return null;
}

/** La máquina, para el registro: su nombre y su identidad de Nilo, si tiene. */
export async function thisMachine(env = process.env) {
  const identity = await readMachineIdentity(env).catch(() => null);
  return { name: hostname(), ...(identity ? { id: identity.machine_id } : {}) };
}

/**
 * De dónde viene este proyecto, o `null` si sigue donde se integró. Dentro del encierro de un chat y en el WSL de un Nilo de
 * Windows la carpeta es la misma con otro nombre. La máquina cambió si no coinciden ni su nombre ni su identidad.
 */
export async function relocatedFrom(root, record, local, env = process.env) {
  if (!record || insideWall() || insideHost(env)) return null;
  const from = integrationRoot(record, local);
  if (!from) return null;
  const machine = record.machine ?? null;
  const other = machine !== null && machine.name !== hostname() ? await thisMachine(env) : null;
  const elsewhere = other !== null && (!machine.id || machine.id !== other.id);
  if (sameFolder(from, root) && !elsewhere) return null;
  return { from, ...(elsewhere ? { machine: machine.name } : {}) };
}

/** Lo que se le dice a quien trabaja cuando el proyecto se mudó. `opened` es que esta sesión ya abrió con los hooks de aquí. */
export function relocationNotice(moved, { opened = false } = {}) {
  const parts = [moved.machine ? t`Este proyecto viene de otro equipo (${moved.machine}, ${moved.from}): Nilo rehízo aquí sus conexiones con Claude y Codex y sigue con la misma memoria.`
    : t`Este proyecto estaba en ${moved.from}: Nilo rehízo sus conexiones con Claude y Codex y sigue con la misma memoria.`];
  if (!opened) parts.push(t("Esta sesión empezó con las de antes: pide al propietario que la cierre y la abra de nuevo, y no guardes memoria hasta entonces salvo con nilo memory:add."));
  if (moved.notes) parts.push(t`${moved.notes} notas de la memoria citan rutas de antes y quedan por comprobar (nilo memory:list).`);
  if (moved.original) parts.push(t("La carpeta de antes sigue ahí con su propio Nilo: desde ahora son dos memorias y no se juntan solas."));
  parts.push(moved.machine ? t("De este equipo, y no viajan: iniciar sesión en Claude y en Codex, sus llaves, las cuentas (nilo account:list) y aprobar los hooks en /hooks de Codex.")
    : t("Codex pide aprobar otra vez los hooks, en /hooks."));
  return parts.join(" ");
}

/** ¿Sigue el proyecto original donde estaba? */
export const originalAlive = (moved) => !moved.machine && existsSync(`${moved.from}/.Nilo/config.json`);
