import { readdir, rm } from "node:fs/promises";
import { basename, join } from "node:path";
import { readJson, writeJsonAtomic } from "#core/json";
import { ownerHome } from "#core/paths";
import { pidSpace } from "#core/process-records";
import { ancestors, pidExists, processIdentity } from "#core/process-table";

/**
 * De quién es lo que un agente deja en marcha (RC3, 1.8.0): cada sesión y cada run
 * de otra CLI se apuntan en `NILO_HOME/owners/` al empezar, con el programa que los
 * lleva, y al acabar. Es de la máquina y no del proyecto: así otra sesión, de
 * cualquiera, sabe si aquélla terminó aunque muriera sin decirlo.
 */

const KEEP_MS = 90 * 24 * 60 * 60_000;
const OWNER_ID = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;
const UNWRITABLE = new Set(["EACCES", "EPERM", "EROFS"]);
const directoryOf = (env) => join(ownerHome(env), "owners");
const pathOf = (id, env) => join(directoryOf(env), `${id}.json`);

/** El programa del proveedor que abrió este hook: el antepasado más cercano que lo es. `null` si no se reconoce. */
export function hostProcess(provider, pid = process.pid) {
  const is = (text) => new RegExp(`^${provider}(\\.js|\\.exe)?$`).test(basename(text ?? "")) || /\/(claude-code|@openai\/codex)\//.test(text ?? "");
  const host = ancestors(pid).find(({ name, argv }) => is(name) || is(argv[0]) || is(argv[1]));
  return host ? { pid: host.pid, identity: processIdentity(host.pid) } : null;
}

async function write(id, record, env) {
  if (!OWNER_ID.test(id)) return;
  try { await writeJsonAtomic(pathOf(id, env), record); }
  // Sin poder escribir su carpeta no se sabrá si terminó, y con esa duda nada se cierra.
  catch (error) { if (!UNWRITABLE.has(error.code)) throw error; }
}

/** Apunta que `id` empieza, o que sigue: reanudarla borra su final. `host` es el proceso sin el que no puede vivir. */
export async function openOwner({ id, kind, root, provider, host, env = process.env }) {
  await write(id, { schema_version: "1.0.0", id, kind, root, provider, host, space: pidSpace(), opened_at: new Date().toISOString(), ended_at: null }, env);
}

/** La ficha de una sesión o de un run, o `null` si no consta. */
export async function readOwner(id, env = process.env) {
  if (!OWNER_ID.test(id ?? "")) return null;
  return readJson(pathOf(id, env)).catch((error) => { if (error.code === "ENOENT") return null; throw error; });
}

/** Apunta que `id` terminó. `programOpen`: acaba la conversación (`/clear`), no el programa que la llevaba. */
export async function endOwner(id, env = process.env, { programOpen = false } = {}) {
  const record = await readOwner(id, env);
  if (record) await write(id, { ...record, ended_at: new Date().toISOString(), ...(programOpen ? { program_open: true } : {}) }, env);
}

/** Si sigue en marcha el mismo programa, y no otro con su número. */
export const hostAlive = ({ pid, identity }) => pidExists(pid) && (!identity || processIdentity(pid) === identity);

/** `live`, `ended` o `unknown`: sólo termina la que dijo que terminaba o la que ya no tiene su programa. */
function stateOf(record) {
  if (record.ended_at) return "ended";
  if (!record.host || record.space !== pidSpace()) return "unknown";
  return hostAlive(record.host) ? "live" : "ended";
}

/** Las sesiones y runs de la máquina, por su id, con su estado (`state`) y si su programa sigue abierto (`host_alive`). */
export async function readOwners(env = process.env) {
  const names = await readdir(directoryOf(env)).catch((error) => { if (error.code === "ENOENT") return []; throw error; });
  const owners = new Map();
  for (const name of names.filter((entry) => entry.endsWith(".json"))) {
    const path = join(directoryOf(env), name);
    const record = await readJson(path).catch((error) => { if (error.code === "ENOENT" || error instanceof SyntaxError) return null; throw error; });
    if (!record?.id) continue;
    if (Date.now() - Date.parse(record.ended_at ?? record.opened_at) > KEEP_MS && stateOf(record) !== "live") { await rm(path, { force: true }); continue; }
    owners.set(record.id, { ...record, state: stateOf(record), host_alive: Boolean(record.host) && record.space === pidSpace() && hostAlive(record.host) });
  }
  return owners;
}
