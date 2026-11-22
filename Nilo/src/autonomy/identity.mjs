import { randomBytes } from "node:crypto";
import { hostname } from "node:os";
import { basename, join } from "node:path";
import { readJson, writeJsonAtomic } from "#core/json";
import { exists } from "#core/paths";
import { ownerHome } from "#governance/owner-profile";

/**
 * La identidad estable de la máquina y del proyecto (R1, 22.0.0).
 *
 * Hasta 21.7.0 una máquina era su `NILO_HOME` y un proyecto, su ruta: nada
 * los nombraba por encima de los dos. El hub (22.0.0) junta varias máquinas y
 * sus proyectos, y para eso cada uno necesita un nombre que no cambie al mover
 * la carpeta ni al reinstalar: el id se crea una vez y después sólo se lee.
 *
 * - La de la máquina vive en `NILO_HOME/identity.json`, del propietario, que el
 *   write gate niega al agente. No va en `machine.json`: ese registro existe sólo
 *   con la autonomía instalada, y una PC que sólo se une al hub también es una
 *   máquina.
 * - La del proyecto vive en `.Nilo/identity.json`, dentro del proyecto, así que
 *   moverlo de ruta conserva su id.
 *
 * Este módulo es el único que los crea y los lee.
 */

export const IDENTITY_FILE = "identity.json";
/** Un id: un nombre legible y un sufijo aleatorio que lo hace único (`srv-itresolve-3fa2c1`). */
export const IDENTITY_ID = /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?-[0-9a-f]{6}$/;

const slug = (value, fallback) => {
  const cleaned = String(value ?? "").normalize("NFKD").replace(/[̀-ͯ]/g, "").toLowerCase()
    .replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 32).replace(/-+$/, "");
  return cleaned || fallback;
};
const newId = (name, fallback) => `${slug(name, fallback)}-${randomBytes(3).toString("hex")}`;

export const machineIdentityPath = (env = process.env) => join(ownerHome(env), IDENTITY_FILE);
export const projectIdentityPath = (root) => join(root, ".Nilo", IDENTITY_FILE);

function assertIdentity(value, key, path) {
  if (!value || typeof value !== "object" || !IDENTITY_ID.test(value[key] ?? "")) {
    throw new Error(`IDENTITY-INVALID: ${path} no tiene un ${key} válido (nombre-xxxxxx); no lo edites a mano: bórralo y Nilo crea otro`);
  }
  return value;
}

async function readIdentity(path, key) {
  if (!(await exists(path))) return null;
  return assertIdentity(await readJson(path), key, path);
}

/** La identidad de la máquina, o null si todavía no tiene. */
export const readMachineIdentity = (env = process.env) => readIdentity(machineIdentityPath(env), "machine_id");

/** La identidad de la máquina; la crea la primera vez, con el nombre del equipo. */
export async function machineIdentity(env = process.env, { now = new Date(), host = hostname() } = {}) {
  const current = await readMachineIdentity(env);
  if (current) return current;
  const identity = { schema_version: "1.0.0", machine_id: newId(host, "maquina"), name: host, created_at: now.toISOString() };
  await writeJsonAtomic(machineIdentityPath(env), identity);
  return identity;
}

/** La identidad del proyecto, o null si todavía no tiene. */
export const readProjectIdentity = (root) => readIdentity(projectIdentityPath(root), "project_id");

/** El nombre del proyecto: el de su config, o el de su carpeta. */
async function projectName(root) {
  const config = await readJson(join(root, ".Nilo", "config.json")).catch(() => null);
  const name = config?.project?.name;
  return typeof name === "string" && name.trim() ? name.trim() : basename(root);
}

/** La identidad del proyecto; la crea la primera vez, con su nombre. */
export async function projectIdentity(root, { now = new Date() } = {}) {
  const current = await readProjectIdentity(root);
  if (current) return current;
  const name = await projectName(root);
  const identity = { schema_version: "1.0.0", project_id: newId(name, "proyecto"), name, created_at: now.toISOString() };
  await writeJsonAtomic(projectIdentityPath(root), identity);
  return identity;
}

/** El contenido de una identidad de proyecto nueva, sin escribirla (lo usa `upgrade`, que escribe por su plan). */
export async function newProjectIdentity(root, { now = new Date() } = {}) {
  const name = await projectName(root);
  return { schema_version: "1.0.0", project_id: newId(name, "proyecto"), name, created_at: now.toISOString() };
}
