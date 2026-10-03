import { ASSIGNABLE_ROLE_IDS } from "#agents/roles";
import { isWholeProjectPattern } from "#execution/code-unit";
import { scopedRelativePath } from "#core/paths";

/**
 * Tipos de fase (7.0.0): la única fuente de qué trabajo admite una fase.
 *
 * Hasta 6.x lo que era una fase sólo estaba escrito en el prompt del planner, y
 * los prompts son orientativos: ningún dato del árbol decía qué admitía una
 * fase, así que ningún validador podía rechazar edición de código en una fase
 * de diseño. Ahora cada fase declara exactamente un tipo, y una unit cuyo rol,
 * `kind` o `deliverable` no encaja con él se rechaza. Un tipo puede repetirse
 * (dos fases de desarrollo); una fase no mezcla tipos.
 *
 * Tocar producto no es una columna aparte: una unit `general` no admite un
 * `write_set` de producto (`validateWorkItem`), así que sólo `desarrollo`, que
 * es la única que admite `kind=code`, puede tocarlo.
 *
 * Todo rol asignable está en alguna fila: `debugger` diagnostica un fallo, que
 * es verificar; `security-adversary` hace el discovery y el retest L5.
 */
export const PHASE_KINDS = Object.freeze({
  analisis: phaseKind("entender el problema y el sistema", ["architect", "planner", "skill-curator"], ["general"], ["report"]),
  diseno: phaseKind("decidir la forma: arquitectura, interfaz y contratos", ["architect", "product-designer"], ["general"], ["report"]),
  desarrollo: phaseKind("construir el producto", ["developer"], ["code"], ["code"]),
  verificacion: phaseKind("validar lo integrado: auditoría, seguridad, rendimiento y diagnóstico",
    ["auditor", "security-adversary", "debugger"], ["general"], ["report"]),
  entrega: phaseKind("documentación de usuario, notas de la release y guía de migración", ["planner", "architect"], ["general"], ["report"]),
});

function phaseKind(purpose, roles, kinds, deliverables) {
  return Object.freeze({ purpose, roles: Object.freeze(roles), kinds: Object.freeze(kinds), deliverables: Object.freeze(deliverables) });
}

export const PHASE_KIND_IDS = Object.freeze(Object.keys(PHASE_KINDS));

const unclassified = ASSIGNABLE_ROLE_IDS.filter((role) => !PHASE_KIND_IDS.some((id) => PHASE_KINDS[id].roles.includes(role)));
if (unclassified.length) throw new Error(`PHASE-KIND-CATALOG: roles asignables sin tipo de fase: ${unclassified.join(", ")}`);

export function isPhaseKind(value) {
  return typeof value === "string" && Object.hasOwn(PHASE_KINDS, value);
}

export function assertPhaseKind(value, label = "phase.kind") {
  if (!isPhaseKind(value)) {
    throw new Error(`PHASE-KIND-UNKNOWN: ${label} ${JSON.stringify(value ?? null)} no es un tipo de fase (${PHASE_KIND_IDS.join("|")})`);
  }
  return value;
}

/**
 * Lo que un tipo de fase no admite de esta unit, o `[]`. Un `deliverable` sin
 * declarar no contradice nada; un rol sin declarar sí, porque es un permiso:
 * cualquiera podría reclamar la unit, también un rol que esa fase no admite.
 */
export function phaseKindMismatches(kind, unit) {
  const catalog = PHASE_KINDS[assertPhaseKind(kind)];
  const mismatches = [];
  const unitKind = unit?.kind ?? "general";
  if (!catalog.kinds.includes(unitKind)) mismatches.push(`kind=${unitKind}`);
  if (unit?.assigned_role === undefined || unit?.assigned_role === null) mismatches.push(`una unit sin rol asignado (declara uno de ${catalog.roles.join(", ")})`);
  else if (!catalog.roles.includes(unit.assigned_role)) mismatches.push(`el rol ${unit.assigned_role}`);
  if (unit?.deliverable !== undefined && unit?.deliverable !== null && !catalog.deliverables.includes(unit.deliverable)) {
    mismatches.push(`deliverable=${unit.deliverable}`);
  }
  return mismatches;
}

/** Los tipos de fase que admiten esta unit. */
export function phaseKindsFor(unit) {
  return PHASE_KIND_IDS.filter((kind) => {
    const catalog = PHASE_KINDS[kind];
    return catalog.kinds.includes(unit?.kind ?? "general") && (!unit?.assigned_role || catalog.roles.includes(unit.assigned_role))
      && (unit?.deliverable === undefined || unit?.deliverable === null || catalog.deliverables.includes(unit.deliverable));
  });
}

/**
 * El rechazo: qué no admite la fase y dónde puede ir la unit. Nombra las fases
 * de la misma initiative cuyo tipo la admite o, si no hay ninguna, cómo abrir
 * una; sin esa salida, la regla sería una pared.
 */
export function phaseKindError(tree, phase, unit, mismatches = phaseKindMismatches(phase.kind, unit)) {
  const kinds = phaseKindsFor(unit);
  const fitting = (tree?.phases ?? []).filter((candidate) => candidate !== phase && candidate.id && kinds.includes(candidate.kind));
  const where = fitting.length
    ? `va en ${fitting.map((candidate) => `${candidate.id} (${candidate.kind}, --phase ${candidate.id})`).join(" o ")}`
    : kinds.length
      ? `abre una fase ${kinds.join(" o ")} con --phase-title TEXT --phase-kind ${kinds[0]}`
      : "ningún tipo de fase la admite tal como está declarada: revisa su rol, kind y deliverable";
  const label = phase.id ? `${phase.id} «${phase.title}»` : `la fase nueva «${phase.title}»`;
  return new Error(`PHASE-KIND-MISMATCH: ${phase.kind} no admite ${mismatches.join(", ")} (${label} en ${tree?.id ?? "la initiative"}); ${where}`);
}

/**
 * Topes del árbol (7.0.0). Son del producto, no configuración del consumidor:
 * impiden amontonar —el módulo entero en un bloque— pero no exigen tamaño, así
 * que un árbol de 1·1·1·1 es válido. Una unit por bloque de más dice que ese
 * bloque son dos; una sesión de más bloques no cabe en una sesión de agente.
 */
export const TREE_LIMITS = Object.freeze({ units_per_block: 4, blocks_per_session: 3, sessions_per_phase: 4 });

/**
 * Lo que declara cada nivel al nacer, con la flag que lo declara. La fase dice
 * qué tipo de trabajo admite, qué produce y cuándo está terminada; la sesión,
 * qué consigue; el bloque, qué rutas cubre, y toda unit que contiene escribe
 * dentro de ellas.
 */
export const NODE_DECLARATIONS = Object.freeze({
  phase: Object.freeze({ kind: "--phase-kind", deliverable: "--phase-deliverable", exit_criteria: "--phase-exit-criteria" }),
  session: Object.freeze({ goal: "--session-goal" }),
  block: Object.freeze({ scope: "--block-scope" }),
});

/**
 * Lo que un nivel puede declarar al nacer, con su flag y sus valores; sin
 * declararlo vale el primero. El bloque decide cómo se audita (8.1.0, #84):
 * `unit`, cada unit con su auditor, o `block`, el bloque entero con un solo
 * auditor, que lo certifica y lo commitea junto cuando todas sus units pasan.
 */
export const NODE_OPTIONS = Object.freeze({
  block: Object.freeze({ audit: Object.freeze({ flag: "--block-audit", values: Object.freeze(["unit", "block"]) }) }),
});

/** Cómo se audita un bloque: `block` sólo si lo declara. */
export function blockAuditMode(block) {
  return block?.audit === "block" ? "block" : "unit";
}

const DECLARATION_HINT = Object.freeze({ kind: PHASE_KIND_IDS.join("|"), deliverable: "TEXT", exit_criteria: "TEXT", goal: "TEXT", scope: "PATH",
  audit: NODE_OPTIONS.block.audit.values.join("|") });

/** La flag de un campo que declara un nivel, obligatorio u opcional. */
export function declarationFlagName(level, field) {
  return NODE_DECLARATIONS[level]?.[field] ?? NODE_OPTIONS[level]?.[field]?.flag;
}

/** La flag con su valor de ejemplo: `--phase-kind analisis|diseno|…`. */
export function declarationFlag(level, field) {
  return `${declarationFlagName(level, field)} ${DECLARATION_HINT[field]}`;
}

/** Lo que un nodo declara mal de lo opcional: `[{ field, problem }]`. Lo que no declara vale su primer valor. */
export function optionErrors(level, node) {
  const errors = [];
  for (const [field, option] of Object.entries(NODE_OPTIONS[level] ?? {})) {
    const value = node?.[field];
    if (value !== undefined && value !== null && !option.values.includes(value)) {
      errors.push({ field, problem: `${field} ${JSON.stringify(value)} no es un valor admitido (${declarationFlag(level, field)})` });
    }
  }
  return errors;
}

/** Las rutas de un `scope` normalizadas, o el error que lo impide. */
export function normalizeScope(value) {
  const list = typeof value === "string" ? [value] : value;
  if (!Array.isArray(list) || !list.length || list.some((entry) => typeof entry !== "string" || !entry.trim())) {
    throw new Error("scope es una lista de rutas del proyecto, al menos una");
  }
  const paths = [...new Set(list.map((entry) => scopedRelativePath(entry.trim(), "scope")))].sort();
  const whole = paths.filter(isWholeProjectPattern);
  if (whole.length) throw new Error(`scope ${whole.join(", ")} nombra el proyecto entero: el ámbito de un bloque acota rutas`);
  return paths;
}

/**
 * Lo que le falta a un nodo de este nivel: `[{ field, problem }]`. Es la única
 * definición de qué declara cada nivel: la usan la entrada (`work:add`,
 * `work:place`, `--from`) y la validación del árbol.
 */
export function declarationErrors(level, node) {
  const errors = [];
  for (const field of Object.keys(NODE_DECLARATIONS[level])) {
    const value = node?.[field];
    const flag = declarationFlag(level, field);
    if (field === "kind") {
      if (value === undefined || value === null) errors.push({ field, problem: `no declara su tipo (${flag})` });
      else if (!isPhaseKind(value)) errors.push({ field, problem: `PHASE-KIND-UNKNOWN: ${JSON.stringify(value)} no es un tipo de fase (${PHASE_KIND_IDS.join("|")})` });
    } else if (field === "scope") {
      try { normalizeScope(value); } catch (error) { errors.push({ field, problem: `${error.message} (${flag}, repetible)` }); }
    } else if (typeof value !== "string" || value.trim().length < 3) {
      errors.push({ field, problem: `no declara ${field} (${flag}, al menos 3 caracteres)` });
    }
  }
  return errors;
}

/**
 * Un árbol anterior al estándar (7.0.0).
 *
 * El tipo de una fase no se puede adivinar de lo que contiene, así que el
 * upgrade deja las fases legadas con `kind: null` y marca el árbol. La marca es
 * lo único que hace legible una fase sin tipo: sus units se leen y se trabajan,
 * porque no se para trabajo en curso por un cambio de estándar, pero el árbol
 * no admite units nuevas ni reubicaciones hasta que el planner lo reescriba
 * entero con `work:plan:write`, ya tipado y sin la marca.
 */
export const RESTRUCTURE_MARK = "restructure_required";

export function isMarkedForRestructure(tree) {
  return Boolean(tree?.[RESTRUCTURE_MARK]);
}

/** Lo que se exige para colgar trabajo de un árbol: que no esté marcado. */
export function assertTreeWritable(tree) {
  if (!isMarkedForRestructure(tree)) return;
  throw new Error(`WORK-TREE-RESTRUCTURE-REQUIRED: ${tree.id} es un árbol anterior al estándar de fases (${tree[RESTRUCTURE_MARK].reason}); `
    + `sus units se siguen trabajando, pero no admite units nuevas ni reubicaciones hasta reestructurarlo: `
    + `nilo work:plan:write con cada fase tipada (kind ${PHASE_KIND_IDS.join("|")}) y sin ${RESTRUCTURE_MARK}`);
}
