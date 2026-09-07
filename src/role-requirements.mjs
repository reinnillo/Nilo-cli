import { readHistory } from "./history.mjs";

/**
 * Roles que una unit obliga a hacer participar, derivados de lo que la unit ya
 * declara: su riesgo y las superficies de su write-set.
 *
 * Medido antes de escribir esto: 154 delegaciones reales repartidas 90 a
 * developer, 16 a frontend-developer, 10 a auditor y 1 a product-designer. Nada
 * decidia cuando hacia falta un rol, asi que se delegaba a developer por defecto
 * y lo demas cuando alguien se acordaba. La matriz existia; la decision, no.
 *
 * La derivacion es deliberadamente delgada. Los gates anteriores de este arnes
 * se desactivaron porque la friccion hacia imposible trabajar, y un gate apagado
 * no protege nada. `docs`, `low` y `medium` no derivan ningun rol: el valor no
 * esta en exigir mucho, sino en que lo exigido sea mecanico y no dependa de la
 * memoria del orquestador.
 *
 * El orquestador puede anadir roles; no puede quitar los derivados.
 */

const AUDITED_RISKS = new Set(["high", "critical", "l5"]);

/** Superficies del write-set, con las mismas reglas que usa el Quality Plan. */
export function surfacesForPaths(paths = []) {
  const result = new Set();
  for (const path of paths) {
    const value = String(path).toLowerCase();
    if (/(auth|session|permission|tenant|idor|security|secret)/.test(value)) result.add("security");
    if (/(api|schema|contract|webhook)/.test(value)) result.add("contract-api");
    if (/(database|migration|prisma|sql)/.test(value)) result.add("data");
    if (/(infra|deploy|cloudflare|\.github\/workflows)/.test(value)) result.add("infrastructure");
  }
  return [...result].sort();
}

export function requiredRolesFor(item) {
  const surfaces = surfacesForPaths(item?.write_set ?? []);
  const required = new Map();
  const add = (role, reason) => { if (!required.has(role)) required.set(role, reason); };

  if (AUDITED_RISKS.has(item?.risk)) add("auditor", `riesgo ${item.risk} exige certificacion independiente`);
  // security-adversary queda fuera del desarrollo diario por decision explicita:
  // se usa en pruebas aisladas. L5 es precisamente ese caso deliberado, y ahi la
  // superficie de seguridad del write-set lo confirma en vez de inventarlo.
  if (item?.risk === "l5") {
    add("security-adversary", surfaces.includes("security")
      ? "riesgo l5 sobre superficie de seguridad declarada"
      : "riesgo l5");
  }
  return [...required].map(([role, reason]) => ({ role, reason })).sort((a, b) => a.role.localeCompare(b.role));
}

/**
 * Un rol derivado se satisface cuando participo de verdad: dejo un evento en el
 * historial de la unit. Declararlo en la delegacion no basta, igual que salir
 * con `exit_code: 0` no demuestra cobertura.
 */
export async function verifyRequiredRoles(root, id, item) {
  const required = requiredRolesFor(item);
  if (!required.length) return { ok: true, required: [], missing: [] };
  const history = await readHistory(root, id);
  const participated = new Set((history?.events ?? []).map((event) => event.role));
  const missing = required.filter((entry) => !participated.has(entry.role));
  return { ok: !missing.length, required, missing };
}
