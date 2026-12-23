import { mkdir, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { readJson, writeJsonAtomic } from "#core/json";
import { exists } from "#core/paths";
import { machinePaths } from "#autonomy/machine";
import { DEFAULT_MODEL_PROFILE, MODEL_PROFILES } from "#agents/roles";

/**
 * Los perfiles del propietario (PF1, 1.7.3): uno con nombre que parte de uno de
 * los de Nilo y guarda sólo lo que cambia respecto de él, por rol y por riesgo.
 *
 * Vive en la máquina (`NILO_HOME/profiles/<nombre>.json`), para todos sus
 * proyectos, o en la config de uno (`agent_runtime.profiles`), que gana si los
 * dos se llaman igual. El de la máquina no existe para otra persona del mismo
 * repositorio: el proyecto guarda también su base (`agent_runtime.profile_base`),
 * la usa mientras falte, y lo dice.
 */

const NAME = /^[a-z0-9][a-z0-9-]{0,39}$/;
export const isOwnProfileName = (name) => typeof name === "string" && NAME.test(name) && !MODEL_PROFILES.includes(name);

const directory = (env) => join(machinePaths(env).home, "profiles");
export const machineProfilePath = (name, env = process.env) => join(directory(env), `${name}.json`);
const asObject = (value) => (value && typeof value === "object" && !Array.isArray(value) ? value : null);

/** Un perfil guardado, o null si no dice de cuál de los de Nilo parte: sin base no hay matriz que cambiar. */
const profileFrom = (name, value, source) => (MODEL_PROFILES.includes(value?.base) ? { name, base: value.base, roles: asObject(value.roles) ?? {}, source } : null);

async function machineProfile(name, env) {
  const path = machineProfilePath(name, env);
  return (await exists(path)) ? profileFrom(name, await readJson(path).catch(() => null), "machine") : null;
}

/** El perfil propio `name` del proyecto o de la máquina, o null. */
export async function ownProfile(runtime, name, env = process.env) {
  if (!isOwnProfileName(name)) return null;
  const local = asObject(runtime?.profiles)?.[name];
  return local ? profileFrom(name, local, "project") : machineProfile(name, env);
}

/**
 * El perfil que `agent_runtime` elige, ya resuelto: `{ name, base, roles, source }`,
 * que es lo que `providerRoleProfile` entiende. `source` es `nilo`, `project`,
 * `machine` o `missing`: el elegido no está en esta máquina y rige su base.
 */
export async function resolveModelProfile(runtime = {}, env = process.env) {
  const name = runtime.profile ?? DEFAULT_MODEL_PROFILE;
  if (MODEL_PROFILES.includes(name)) return { name, base: name, roles: {}, source: "nilo" };
  if (!isOwnProfileName(name)) return { name: DEFAULT_MODEL_PROFILE, base: DEFAULT_MODEL_PROFILE, roles: {}, source: "nilo" };
  return await ownProfile(runtime, name, env)
    ?? { name, base: MODEL_PROFILES.includes(runtime.profile_base) ? runtime.profile_base : DEFAULT_MODEL_PROFILE, roles: {}, source: "missing" };
}

/** Los perfiles propios que este proyecto puede usar, los suyos y los de la máquina. */
export async function listOwnProfiles(runtime = {}, env = process.env) {
  const files = (await exists(directory(env))) ? (await readdir(directory(env))).filter((file) => file.endsWith(".json")).map((file) => file.slice(0, -5)) : [];
  const names = [...new Set([...Object.keys(asObject(runtime.profiles) ?? {}), ...files])].sort();
  return (await Promise.all(names.map((name) => ownProfile(runtime, name, env)))).filter(Boolean);
}

export async function writeMachineProfile({ name, base, roles }, env = process.env) {
  await mkdir(directory(env), { recursive: true });
  await writeJsonAtomic(machineProfilePath(name, env), { schema_version: "1.0.0", name, base, roles });
}

export const removeMachineProfile = (name, env = process.env) => rm(machineProfilePath(name, env), { force: true });
