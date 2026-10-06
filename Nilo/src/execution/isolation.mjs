/**
 * Dónde corren las pruebas de un proyecto (H1, 9.0.0): el único dueño del modo.
 *
 * Hasta 8.x el carril salía de dos sitios que se contradecían: el runner Docker
 * habilitado en el config (lo encendía quien registraba una imagen, también un
 * agente) y una excepción de host declarada en cada unit. Sin runner ni
 * excepción no había carril. Ahora el modo es una decisión del proyecto,
 * `execution.isolation`, y el host es el valor por defecto. Docker es el perfil
 * que el propietario activa con `nilo isolation docker --apply`.
 *
 * Una unit puede declarar `code_unit.acceptance.runner: "host"` para una prueba
 * que necesita el host aun con Docker (p. ej. Docker real, #42).
 */

export const ISOLATION_MODES = Object.freeze(["host", "docker"]);
export const DEFAULT_ISOLATION = "host";

/** El modo del proyecto: `docker` sólo si el config lo dice. */
export function projectIsolation(config) {
  return config?.execution?.isolation === "docker" ? "docker" : DEFAULT_ISOLATION;
}

/** ¿Declara la unit que su aceptación corre en el host aunque el proyecto use Docker? */
export function declaresHostRunner(item) {
  return item?.code_unit?.acceptance?.runner === "host";
}

/** El carril de una unit y por qué: el modo del proyecto, salvo que la unit pida el host. */
export function executionLane(config, item) {
  if (projectIsolation(config) === "host") return { lane: "host", reason: "el proyecto prueba en el host (execution.isolation: host)" };
  if (declaresHostRunner(item)) return { lane: "host", reason: "la unit declara code_unit.acceptance.runner: host" };
  return { lane: "docker", reason: "el proyecto aísla las pruebas con Docker (execution.isolation: docker)" };
}

/** Lo que sólo tiene sentido con el perfil Docker se rechaza en el host, diciendo cómo activarlo. */
export function assertDockerIsolation(config, what) {
  if (projectIsolation(config) === "docker") return;
  throw new Error(`ISOLATION-HOST: ${what} sólo actúa con execution.isolation: docker, y este proyecto prueba en el host. `
    + "Activar Docker es una decisión del propietario: nilo isolation docker --apply");
}
