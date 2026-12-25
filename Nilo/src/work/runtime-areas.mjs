import { lstat, readdir } from "node:fs/promises";
import { join } from "node:path";
import { harnessPaths } from "#core/paths";
import { unitKey } from "#work/unit-ref";

/**
 * Qué hay en el primer nivel de `.Nilo/runtime/` (RT1, 1.8.0): cada cosa que Nilo
 * escribe ahí, declarada con su tipo. Hasta 1.7.5 una fila de `HARNESS_AREAS` aceptaba
 * toda la carpeta como «estado de Nilo», así que lo que dejaba suelto un agente no se
 * distinguía de lo demás y se acumulaba sin que nadie lo viera.
 *
 *   - `live`: lo que está pasando ahora; termina con su trabajo.
 *   - `record`: lo que pasó, que otras órdenes leen.
 *   - `evidence`: lo que prueba un resultado: capturas, salidas, copias.
 *   - `archive`: lo que retiró una actualización o sirve para volver atrás.
 *   - `derived`: se rehace solo si falta.
 *
 * `unit`: lo de dentro es de una unit, por su clave. Un módulo que escriba en un sitio
 * nuevo de `runtime/` lo declara aquí: una prueba compara esta tabla con el código.
 */
const area = (type, label, { unit = false } = {}) => Object.freeze({ type, label, unit });

export const RUNTIME_AREAS = Object.freeze({
  claims: area("live", "claims de las units", { unit: true }),
  reservations: area("live", "reservas de rutas", { unit: true }),
  locks: area("live", "candados"),
  "block-runs": area("live", "auditorías en marcha"),
  chat: area("live", "copias donde trabaja el chat"),
  persona: area("live", "la sesión de la cuenta de prueba mientras se usa"),
  "filesystem-probe": area("live", "la prueba del disco mientras corre"),
  planning: area("live", "borradores que lee un comando"),
  "human-gate-answers.json": area("live", "respuestas del propietario por registrar"),
  "deploy.json": area("live", "lo publicado y lo que falta por publicar"),
  "view.json": area("live", "la vista abierta"),
  relay: area("live", "el turno de cada sesión"),
  "session-limits": area("live", "límites de uso de cada sesión"),
  "memory-maintenance": area("live", "el mantenimiento de la memoria"),
  "delicate-orders.json": area("record", "permisos de una sola vez ya gastados"),
  "owner-profile.json": area("record", "la confirmación del perfil del propietario"),
  agents: area("record", "delegaciones y sesiones"),
  "code-runs": area("record", "el ciclo de cada unit", { unit: true }),
  "block-audits": area("record", "lo que le pasó a cada bloque"),
  "plan-audits": area("record", "auditorías de los planes"),
  findings: area("record", "hallazgos", { unit: true }),
  external: area("record", "trabajos de otros agentes de IA"),
  unattended: area("record", "sesiones desatendidas"),
  recovery: area("record", "claims soltados"),
  metrics: area("record", "tiempos y consumo"),
  hub: area("record", "partes compartidas con otros equipos"),
  notes: area("record", "importación, revisión y búsqueda de las notas"),
  evidence: area("evidence", "los archivos de quien trabaja cada unit", { unit: true }),
  "visual-evidence": area("evidence", "capturas de cada aceptación", { unit: true }),
  "finding-evidence": area("evidence", "copias de lo que prueba un hallazgo", { unit: true }),
  execution: area("evidence", "salida de cada comprobación"),
  failures: area("evidence", "lo que reprobó un bloque"),
  live: area("evidence", "pruebas del sistema publicado"),
  deploy: area("evidence", "salida de cada publicación"),
  upgrades: area("archive", "copias para volver a la versión anterior"),
  "replaced-instructions": area("archive", "instrucciones que sustituyó la instalación"),
  history: area("archive", "eventos de versiones anteriores", { unit: true }),
  quality: area("archive", "evidencia de versiones anteriores"),
  security: area("archive", "recibos de versiones anteriores"),
  usage: area("archive", "consumo de versiones anteriores"),
  context: area("derived", "cuánto contexto lleva cada sesión"),
  memory: area("derived", "búsqueda de la memoria"),
  next: area("derived", "la última decisión de next"),
  index: area("derived", "índice del código de versiones anteriores"),
  "unowned.json": area("derived", "cambios sin dueño, la última medida"),
});
const LEGACY = area("archive", "lo que retiró una actualización");

/** El área de una entrada del primer nivel, `{ name, type, label, unit }`, o null. Lo que sigue a su nombre tras un punto es suyo: su candado o su escritura a medias. */
export function runtimeArea(entry) {
  if (/^legacy-\d+$/.test(entry)) return { name: entry, ...LEGACY };
  const name = Object.hasOwn(RUNTIME_AREAS, entry) ? entry : Object.keys(RUNTIME_AREAS).find((declared) => entry.startsWith(`${declared}.`));
  return name ? { name, ...RUNTIME_AREAS[name] } : null;
}

/** La carpeta de quien trabaja una unit, para lo suyo que no es del producto. */
export const unitFolder = (id) => `.Nilo/runtime/evidence/${unitKey(id)}/`;
/** La misma regla en su encargo, tenga brief o no. */
export const ownFilesRule = (id) => `Tus capturas y archivos de trabajo, en \`${unitFolder(id)}\` (créala): nunca en el producto ni sueltos en \`.Nilo/runtime/\`.`;

/** Lo que ocupa una ruta, sin seguir enlaces. */
export async function sizeOf(path) {
  const info = await lstat(path).catch(() => null);
  if (!info) return 0;
  if (!info.isDirectory()) return info.size;
  let total = 0;
  for (const name of await readdir(path).catch(() => [])) total += await sizeOf(join(path, name));
  return total;
}

/** Lo que hay en el primer nivel de `runtime/` y nadie declara, lo más grande primero. */
export async function looseRuntime(root) {
  const { runtime } = harnessPaths(root);
  const loose = (await readdir(runtime).catch(() => [])).filter((name) => !runtimeArea(name));
  return (await Promise.all(loose.map(async (name) => ({ name, bytes: await sizeOf(join(runtime, name)) })))).sort((left, right) => right.bytes - left.bytes);
}
