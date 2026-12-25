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
 *
 * Y hasta cuándo se guarda (RT2, 1.8.0), que aplica `#work/runtime-cleanup`:
 *
 *   - `own`: lo quita quien lo usa.
 *   - `always`: otras órdenes lo leen; no caduca.
 *   - `days`: `RETENTION_DAYS` desde que no se toca y, si es de una unit, desde que se cerró.
 *   - `last`: sólo sirve lo último.
 *   - `summary`: lo antiguo se resume.
 *   - `named`: puede ser la única copia: sólo se borra si se nombra.
 */
export const KEEP_RULES = Object.freeze({ own: "lo quita Nilo al terminar", always: "se conserva", days: "90 días", last: "la última copia", summary: "lo antiguo se resume", named: "sólo si lo nombras" });
export const RETENTION_DAYS = 90;
export const RETENTION_MS = RETENTION_DAYS * 24 * 60 * 60 * 1000;
const area = (type, label, keep, { unit = false } = {}) => Object.freeze({ type, label, keep, unit });

export const RUNTIME_AREAS = Object.freeze({
  claims: area("live", "claims de las units", "own", { unit: true }),
  reservations: area("live", "reservas de rutas", "own", { unit: true }),
  locks: area("live", "candados", "own"),
  "block-runs": area("live", "auditorías en marcha", "own"),
  chat: area("live", "copias donde trabaja el chat", "own"),
  persona: area("live", "la sesión de la cuenta de prueba mientras se usa", "own"),
  "filesystem-probe": area("live", "la prueba del disco mientras corre", "own"),
  planning: area("live", "borradores que lee un comando", "days"),
  "human-gate-answers.json": area("live", "respuestas del propietario por registrar", "own"),
  "deploy.json": area("live", "lo publicado y lo que falta por publicar", "own"),
  "view.json": area("live", "la vista abierta", "own"),
  relay: area("live", "el turno de cada sesión", "days"),
  "session-limits": area("live", "límites de uso de cada sesión", "days"),
  "memory-maintenance": area("live", "el mantenimiento de la memoria", "own"),
  "delicate-orders.json": area("record", "permisos de una sola vez ya gastados", "always"),
  "cleanup.json": area("record", "la última limpieza", "always"),
  "owner-profile.json": area("record", "la confirmación del perfil del propietario", "always"),
  agents: area("record", "delegaciones y sesiones", "always"),
  "code-runs": area("record", "el ciclo de cada unit", "always", { unit: true }),
  "block-audits": area("record", "lo que le pasó a cada bloque", "always"),
  "plan-audits": area("record", "auditorías de los planes", "always"),
  findings: area("record", "hallazgos", "always", { unit: true }),
  external: area("record", "trabajos de otros agentes de IA", "days"),
  unattended: area("record", "sesiones desatendidas", "always"),
  recovery: area("record", "claims soltados", "days"),
  metrics: area("record", "tiempos y consumo", "summary"),
  hub: area("record", "partes compartidas con otros equipos", "always"),
  notes: area("record", "importación, revisión y búsqueda de las notas", "always"),
  evidence: area("evidence", "los archivos de quien trabaja cada unit", "days", { unit: true }),
  "visual-evidence": area("evidence", "capturas de cada aceptación", "days", { unit: true }),
  "finding-evidence": area("evidence", "copias de lo que prueba un hallazgo", "always", { unit: true }),
  execution: area("evidence", "salida de cada comprobación", "days"),
  failures: area("evidence", "lo que reprobó un bloque", "own"),
  live: area("evidence", "pruebas del sistema publicado", "own"),
  deploy: area("evidence", "salida de cada publicación", "own"),
  upgrades: area("archive", "copias para volver a la versión anterior", "last"),
  "replaced-instructions": area("archive", "instrucciones que sustituyó la instalación", "named"),
  history: area("archive", "eventos de versiones anteriores", "always", { unit: true }),
  quality: area("archive", "evidencia de versiones anteriores", "named"),
  security: area("archive", "recibos de versiones anteriores", "named"),
  usage: area("archive", "consumo de versiones anteriores", "named"),
  context: area("derived", "cuánto contexto lleva cada sesión", "days"),
  memory: area("derived", "búsqueda de la memoria", "own"),
  next: area("derived", "la última decisión de next de cada sesión", "days"),
  index: area("derived", "índice del código de versiones anteriores", "days"),
  "unowned.json": area("derived", "cambios sin dueño, la última medida", "own"),
});
const LEGACY = area("archive", "lo que retiró una actualización", "named");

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

/** Un tamaño como se lee. */
export function sizeText(bytes) {
  if (bytes < 100_000) return `${Math.ceil(bytes / 1024)} KB`;
  return bytes < 1000 * 1024 * 1024 ? `${(bytes / 1024 / 1024).toFixed(1)} MB` : `${(bytes / 1024 / 1024 / 1024).toFixed(1)} GB`;
}

/** Lo que hay en el primer nivel de `runtime/` y nadie declara, lo más grande primero. */
export async function looseRuntime(root) {
  const { runtime } = harnessPaths(root);
  const loose = (await readdir(runtime).catch(() => [])).filter((name) => !runtimeArea(name));
  return (await Promise.all(loose.map(async (name) => ({ name, bytes: await sizeOf(join(runtime, name)) })))).sort((left, right) => right.bytes - left.bytes);
}
