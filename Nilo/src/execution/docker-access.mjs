import { readFileSync } from "node:fs";
import { join, sep } from "node:path";
import { sha256 } from "#core/json";
import { ownerHome } from "#core/paths";
import { t, toAgent } from "#core/texts";
import { insideWall } from "#core/wall";

/**
 * Qué Docker usan las órdenes de un proyecto (DK1, 1.8.0): el suyo, si lo tiene. Aquí
 * sólo se lee lo anotado, sin tocar Docker: lo preguntan `next` y cada orden que Nilo
 * corre. Encenderlo y apagarlo es de `#execution/project-docker`.
 */

/** Lo que un agente tiene que saber de él; nada de esto se ve desde dentro. */
export const PROJECT_DOCKER_NOTE = toAgent(() => t("Este proyecto tiene su propio Docker, y `docker` y `docker compose` ya hablan con él: construye y prueba ahí lo que haga falta. Lo que abra un contenedor se ve en la dirección de NILO_DOCKER_ADDRESS, no en localhost, y sólo se puede montar la carpeta del proyecto."));

const VARIABLES = Object.freeze(["DOCKER_HOST", "DOCKER_TLS_VERIFY", "DOCKER_CERT_PATH", "NILO_DOCKER_ADDRESS"]);

export const dockersHome = (env = process.env) => join(ownerHome(env), "docker");
export const dockerFolder = (root, env = process.env) => join(dockersHome(env), sha256(root).slice(0, 16));
export const dockerCertificates = (root, env = process.env) => join(dockerFolder(root, env), "certs", "client");

/** Lo anotado del Docker de este proyecto, o null si no tiene. */
export function readProjectDocker(root, env = process.env) {
  try { return JSON.parse(readFileSync(join(dockerFolder(root, env), "state.json"), "utf8")); }
  catch (error) { if (error.code === "ENOENT") return null; throw error; }
}

/**
 * Las variables que llevan una orden al Docker de este proyecto; vacío si no tiene. Se
 * ponen aunque esté apagado: la orden falla sin encontrarlo, y nunca acaba en el del
 * equipo. En el encierro del chat lo anotado no se ve, y vale lo que Nilo puso al turno.
 */
export function dockerEnvironment(root, env = process.env) {
  if (insideWall()) return Object.fromEntries(VARIABLES.filter((name) => env[name]).map((name) => [name, env[name]]));
  const state = readProjectDocker(root, env);
  return state ? { DOCKER_HOST: `tcp://127.0.0.1:${state.port}`, DOCKER_TLS_VERIFY: "1", DOCKER_CERT_PATH: dockerCertificates(root, env), ...(state.address ? { NILO_DOCKER_ADDRESS: state.address } : {}) } : {};
}

/** Las líneas que lo ponen en una terminal. */
export const exportedLines = (environment) => Object.entries(environment).map(([key, value]) => `export ${key}=${/^[\w@%+=:,./-]+$/.test(value) ? value : `'${value.replaceAll("'", "'\\''")}'`}`);

/** El entorno sin eso: para hablar con el Docker del equipo, también desde una sesión que ya lo lleva. Un Docker elegido por el propietario se respeta. */
export function machineDockerEnvironment(env = process.env) {
  if (!env.DOCKER_CERT_PATH?.startsWith(`${dockersHome(env)}${sep}`)) return env;
  return Object.fromEntries(Object.entries(env).filter(([name]) => !VARIABLES.includes(name)));
}
