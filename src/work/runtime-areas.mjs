import { lstat, readdir } from "node:fs/promises";
import { join } from "node:path";
import { harnessPaths } from "#core/paths";
import { t } from "#core/texts";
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
export const KEEP_RULES = Object.freeze({ own: t("lo quita Nilo al terminar"), always: t("se conserva"), days: t("90 días"), last: t("la última copia"), summary: t("lo antiguo se resume"), named: t("sólo si lo nombras") });
export const RETENTION_DAYS = 90;
export const RETENTION_MS = RETENTION_DAYS * 24 * 60 * 60 * 1000;
const area = (type, label, keep, { unit = false } = {}) => Object.freeze({ type, label, keep, unit });

export const RUNTIME_AREAS = Object.freeze({
  claims: area("live", t("claims de las units"), "own", { unit: true }),
  reservations: area("live", t("reservas de rutas"), "own", { unit: true }),
  locks: area("live", t("candados"), "own"),
  "block-runs": area("live", t("auditorías en marcha"), "own"),
  closings: area("live", t("lo que un cierre dejó por terminar"), "own"),
  chat: area("live", t("copias donde trabaja el chat"), "own"),
  persona: area("live", t("la sesión de la cuenta de prueba mientras se usa"), "own"),
  "filesystem-probe": area("live", t("la prueba del disco mientras corre"), "own"),
  planning: area("live", t("borradores que lee un comando"), "days"),
  "human-gate-answers.json": area("live", t("respuestas del propietario por registrar"), "own"),
  "deploy.json": area("live", t("lo publicado y lo que falta por publicar"), "own"),
  "view.json": area("live", t("la vista abierta"), "own"),
  relay: area("live", t("el turno de cada sesión"), "days"),
  "session-limits": area("live", t("límites de uso de cada sesión"), "days"),
  "memory-maintenance": area("live", t("el mantenimiento de la memoria"), "own"),
  "memory-use": area("record", t("lo que cada sesión usó de la memoria"), "own"),
  "memory-learning": area("record", t("lo que la memoria aprendió y cómo deshacerlo"), "always"),
  "memory-imports": area("record", t("notas de Claude traídas a la memoria"), "always"),
  "delicate-orders.json": area("record", t("permisos de una sola vez ya gastados"), "always"),
  "cleanup.json": area("record", t("la última limpieza"), "always"),
  "owner-profile.json": area("record", t("la confirmación del perfil del propietario"), "always"),
  agents: area("record", t("delegaciones y sesiones"), "always"),
  "code-runs": area("record", t("el ciclo de cada unit"), "always", { unit: true }),
  "block-audits": area("record", t("lo que le pasó a cada bloque"), "always"),
  "plan-audits": area("record", t("auditorías de los planes"), "always"),
  findings: area("record", t("hallazgos"), "always", { unit: true }),
  external: area("record", t("trabajos de otros agentes de IA"), "days"),
  unattended: area("record", t("sesiones desatendidas"), "always"),
  recovery: area("record", t("claims soltados"), "days"),
  metrics: area("record", t("tiempos y consumo"), "summary"),
  hub: area("record", t("partes compartidas con otros equipos"), "always"),
  notes: area("record", t("importación, revisión y búsqueda de las notas"), "always"),
  evidence: area("evidence", t("los archivos de quien trabaja cada unit"), "days", { unit: true }),
  "visual-evidence": area("evidence", t("capturas de cada aceptación"), "days", { unit: true }),
  "finding-evidence": area("evidence", t("copias de lo que prueba un hallazgo"), "always", { unit: true }),
  execution: area("evidence", t("salida de cada comprobación"), "days"),
  outputs: area("evidence", t("la salida entera de las pruebas que fallaron"), "days", { unit: true }),
  failures: area("evidence", t("lo que reprobó un bloque"), "own"),
  live: area("evidence", t("pruebas del sistema publicado"), "own"),
  deploy: area("evidence", t("salida de cada publicación"), "own"),
  upgrades: area("archive", t("copias para volver a la versión anterior"), "last"),
  "replaced-instructions": area("archive", t("instrucciones que sustituyó la instalación"), "named"),
  history: area("archive", t("eventos de versiones anteriores"), "always", { unit: true }),
  quality: area("archive", t("evidencia de versiones anteriores"), "named"),
  security: area("archive", t("recibos de versiones anteriores"), "named"),
  usage: area("archive", t("consumo de versiones anteriores"), "named"),
  context: area("derived", t("cuánto contexto lleva cada sesión"), "days"),
  memory: area("derived", t("búsqueda de la memoria"), "own"),
  next: area("derived", t("la última decisión de next de cada sesión"), "days"),
  index: area("derived", t("índice del código de versiones anteriores"), "days"),
  "unowned.json": area("derived", t("cambios sin dueño, la última medida"), "own"),
});
const LEGACY = area("archive", t("lo que retiró una actualización"), "named");

/** El área de una entrada del primer nivel, `{ name, type, label, unit }`, o null. Lo que sigue a su nombre tras un punto es suyo: su candado o su escritura a medias. */
export function runtimeArea(entry) {
  if (/^legacy-\d+$/.test(entry)) return { name: entry, ...LEGACY };
  const name = Object.hasOwn(RUNTIME_AREAS, entry) ? entry : Object.keys(RUNTIME_AREAS).find((declared) => entry.startsWith(`${declared}.`));
  return name ? { name, ...RUNTIME_AREAS[name] } : null;
}

/** La carpeta de quien trabaja una unit, para lo suyo que no es del producto. */
export const unitFolder = (id) => `.Nilo/runtime/evidence/${unitKey(id)}/`;
/** La misma regla en su encargo, tenga brief o no. */
export const ownFilesRule = (id) => t`Tus capturas y archivos de trabajo, en \`${unitFolder(id)}\` (créala): nunca en el producto ni sueltos en \`.Nilo/runtime/\`.`;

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
