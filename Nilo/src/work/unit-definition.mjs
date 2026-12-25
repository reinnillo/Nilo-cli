/**
 * Revisión de la definición de una unit, antes de que exista.
 *
 * Medido sobre las 158 units del servidor antes de escribir esto:
 * 120 (76%) tenían `acceptance` vacío y 121 `tests` vacío, y de las 37 units
 * declaradas `high` o superior, 7 no tocaban ninguna superficie que lo
 * justificara. Nada comprobaba ninguna de las dos cosas: el riesgo lo escribía
 * quien creaba la unit y nadie lo cuestionaba, y `handoff` llegaba a renderizar
 * "- Pendiente de definir" donde debía ir la aceptación.
 *
 * No es cosmético. La aceptación es lo que el auditor ejecuta y juzga, así que
 * una aceptación vacía deja la unit sin criterio con que aprobarla. Y el riesgo
 * declarado decide por sí solo si entra el auditor y qué validaciones corre.
 *
 * La asimetría es deliberada:
 *
 *   - Declarar POR DEBAJO de lo que el alcance implica **bloquea**. Bajarse el
 *     riesgo es como se esquiva al auditor, y eso no puede salir gratis. La
 *     salida no es una excepción: es corregir el riesgo o acotar el alcance,
 *     que además deja write-sets más estrechos.
 *   - Declarar POR ENCIMA sólo **avisa**. A veces sabes algo que las rutas no
 *     dicen, y bloquear ahí sería empujar a declarar bajo, justo lo contrario
 *     de lo que se busca.
 *
 * Y escala con el riesgo, porque los gates de este arnés ya se apagaron una vez
 * por fricción: `docs` y `low` no exigen nada.
 */

/** Los riesgos de una unit, de menor a mayor: la única fuente de su orden. */
import { p, t } from "#core/texts";
export const RISK_LEVELS = Object.freeze(["docs", "low", "medium", "high", "critical", "l5"]);

/** El riesgo más alto de una lista, o `null` si no hay ninguno conocido: el de lo que se delega junto. */
export function highestRisk(risks) {
  return risks.filter((risk) => RISK_LEVELS.includes(risk)).sort((left, right) => RISK_LEVELS.indexOf(right) - RISK_LEVELS.indexOf(left))[0] ?? null;
}
const ORDER = RISK_LEVELS;
const LEVEL = Object.freeze(Object.fromEntries(ORDER.map((value, index) => [value, index])));

/**
 * Reglas de superficie aplicadas al alcance, ordenadas por especificidad:
 * gana la regla más concreta.
 *
 * El orden importa y se corrigió con datos. Poner el gobierno primero hacía que
 * `.Nilo/docs/README.md` derivara `critical`: documentación es documentación
 * viva donde viva, y esa regla habría forzado auditoría sobre units que sólo
 * escriben texto. Lo mismo con `.Nilo/work/**`, que es estado de plan y no
 * configuración del arnés.
 */
function scopeRisk(path) {
  const value = String(path).toLowerCase();
  if (/\.(md|mdx|txt)$/.test(value) || /^docs(\/|$)/.test(value) || /^\.nilo\/docs(\/|$)/.test(value)) {
    return { level: "docs", reason: t("documentación") };
  }
  if (/^\.nilo\/work(\/|$)/.test(value)) return { level: "medium", reason: t("estado de plan del arnés") };
  // La evidencia y los hallazgos de la exploración (18.0.0): estado del arnés, no su configuración.
  if (/^\.nilo\/exploration(\/|$)/.test(value)) return { level: "medium", reason: t("evidencia de la exploración") };
  if (/^(migrations?|database|infra|deploy|\.github\/workflows|harness|\.nilo)(\/|$)/.test(value)) {
    return { level: "critical", reason: t("datos, infraestructura o gobierno") };
  }
  if (/(auth|permission|security|secret|payment|billing|tenant)/.test(value)) {
    return { level: "high", reason: t("seguridad, autorización o dinero") };
  }
  if (/(api|schema|contract|integration|webhook)/.test(value)) return { level: "high", reason: t("contrato o integración") };
  if (/\.(css|scss|sass|less)$/.test(value)) return { level: "low", reason: t("presentación localizada") };
  // Código sin regla más específica no identifica ninguna superficie: es "no lo
  // sé", y no saber no puede endurecer. Devolver `medium` aquí convertía el caso
  // por defecto en un suelo y dejaba `low` inservible para cualquier cambio de
  // código, que no es lo que se quiere exigir.
  return null;
}

/**
 * Riesgo que el alcance declarado justifica por sí solo. Se mira el write-set:
 * el read-set no cambia nada, y contarlo inflaría cualquier unit que lea un
 * fichero sensible para no tocarlo.
 */
export function deriveRiskFromScope(writeSet = []) {
  const paths = (writeSet ?? []).filter((value) => typeof value === "string" && value.trim());
  let level = null;
  let reason = null;
  for (const path of paths) {
    const risk = scopeRisk(path);
    // Sólo una regla que identifica positivamente una superficie fija suelo.
    if (!risk) continue;
    if (level === null || LEVEL[risk.level] > LEVEL[level]) { level = risk.level; reason = `${risk.reason} (${path})`; }
  }
  return { level, reason };
}

/** El riesgo de una unit que se crea sin declararlo. */
export const DEFAULT_RISK = "medium";

/**
 * El riesgo que toma una unit que no lo declara (E2, 20.1.0): el mínimo que
 * exige su alcance y, si no exige más, el de siempre. Hasta 20.0.0 tomaba
 * siempre `medium` y una unit que escribía una API nacía rechazada por declarar
 * menos de lo que su alcance exige, aunque nadie hubiera declarado nada. Lo
 * declarado por debajo se sigue rechazando: bajar el riesgo esquiva al auditor.
 */
export function undeclaredRisk(writeSet = []) {
  const { level } = deriveRiskFromScope(writeSet);
  return level !== null && LEVEL[level] > LEVEL[DEFAULT_RISK] ? level : DEFAULT_RISK;
}

/** Por qué el riesgo declarado no vale para lo que la unit toca, o null. */
export function riskBelowScope(item) {
  const declared = item?.risk ?? "medium";
  const derived = deriveRiskFromScope(item?.write_set);
  if (derived.level === null || LEVEL[declared] >= LEVEL[derived.level]) return null;
  return t(p`riesgo declarado ${declared} por debajo de ${derived.level}, el mínimo que exige el alcance: ${derived.reason}. `,
    p`Declara risk "${derived.level}" (u omítelo y la unit lo toma) o acota el write-set.`);
}

/**
 * Revisa una unit y separa lo que impide crearla de lo que sólo se advierte.
 * Nunca lanza: quien la use decide qué hacer con cada lista.
 */
export function reviewUnitDefinition(item) {
  const declared = item?.risk ?? "medium";
  const derived = deriveRiskFromScope(item?.write_set);
  const blocking = [];
  const advisory = [];

  const below = riskBelowScope(item);
  if (below) blocking.push(below);
  else if (derived.level !== null && LEVEL[declared] > LEVEL[derived.level]) {
    advisory.push(t`riesgo declarado ${declared} por encima de ${derived.level}, que es lo que justifica el alcance: ${derived.reason}`);
  }

  // Una unit sin aceptación no deja a nadie con criterio para auditarla.
  const acceptance = (item?.acceptance ?? []).filter((value) => typeof value === "string" && value.trim());
  const tests = (item?.tests ?? []).filter((value) => typeof value === "string" && value.trim());
  const demanding = LEVEL[declared] >= LEVEL.high;
  if (!acceptance.length) {
    (demanding ? blocking : advisory).push(t`sin criterios de aceptación${demanding ? t`; riesgo ${declared} los exige` : ""}`);
  }
  if (!tests.length) {
    (demanding ? blocking : advisory).push(t`sin pruebas declaradas${demanding ? t`; riesgo ${declared} las exige` : ""}`);
  }

  return {
    ok: !blocking.length,
    declared_risk: declared,
    derived_risk: derived.level,
    derived_reason: derived.reason,
    blocking,
    advisory,
  };
}
