import { ASSIGNABLE_ROLE_IDS, CODE_ROLES, retiredRoleError } from "#agents/roles";
import { p, t } from "#core/texts";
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
 * es verificar; `hack` hace el discovery y el retest L5. La fila
 * sólo restringe el rol asignado de una unit: el debugger a demanda no se asigna
 * y entra sobre la unit donde esté, en cualquier fase (N2, 9.0.0).
 *
 * Desde 9.0.0 las fases son las etapas del trabajo, y se trabajan en orden: una
 * no se abre hasta que la anterior del árbol está en DONE (`phaseGate`). El
 * orden es el del árbol, no el de este catálogo: un plan puede volver a
 * desarrollo después de una verificación.
 */
export const PHASE_KINDS = Object.freeze({
  exploracion: phaseKind(t("entender un proyecto existente: stack, estructura, convenciones, pruebas y despliegue"),
    ["explorer", "orchestrator"], ["general"], ["report"]),
  planeacion: phaseKind(t("decidir arquitectura, lenguaje, framework, librerías, datos, integraciones y validaciones, ",
    "y llevar al Human-Gate lo que es del propietario"), ["orchestrator"], ["general"], ["report"]),
  diseno: phaseKind(t("UI, UX, estilo visual, organización de las partes y recursos (imágenes, video)"),
    ["ui-ux", "orchestrator"], ["general"], ["report"]),
  desarrollo: phaseKind(t("construir el producto"), [...CODE_ROLES], ["code"], ["code"]),
  verificacion: phaseKind(t("validar lo integrado: e2e entre bloques, rendimiento y seguridad L5"),
    ["auditor", "hack", "debugger"], ["general"], ["report"]),
  entrega: phaseKind(t("despliegue, documentación de usuario, notas y migración"), ["orchestrator"], ["general"], ["report"]),
});

/** Tipos de fase que 9.0.0 renombró, con el que los sustituye: los migra `upgrade`. */
export const RENAMED_PHASE_KINDS = Object.freeze({ analisis: "planeacion" });

function phaseKind(purpose, roles, kinds, deliverables) {
  return Object.freeze({ purpose, roles: Object.freeze(roles), kinds: Object.freeze(kinds), deliverables: Object.freeze(deliverables) });
}

export const PHASE_KIND_IDS = Object.freeze(Object.keys(PHASE_KINDS));

const unclassified = ASSIGNABLE_ROLE_IDS.filter((role) => !PHASE_KIND_IDS.some((id) => PHASE_KINDS[id].roles.includes(role)));
if (unclassified.length) throw new Error(t`PHASE-KIND-CATALOG: roles asignables sin tipo de fase: ${unclassified.join(", ")}`);

export function isPhaseKind(value) {
  return typeof value === "string" && Object.hasOwn(PHASE_KINDS, value);
}

export function assertPhaseKind(value, label = "phase.kind") {
  if (!isPhaseKind(value)) {
    throw new Error(t`PHASE-KIND-UNKNOWN: ${label} ${JSON.stringify(value ?? null)} no es un tipo de fase (${PHASE_KIND_IDS.join("|")})`);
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
  if (unit?.assigned_role === undefined || unit?.assigned_role === null) mismatches.push(t`una unit sin rol asignado (declara uno de ${catalog.roles.join(", ")})`);
  else if (!catalog.roles.includes(unit.assigned_role)) mismatches.push(retiredRoleError(unit.assigned_role)?.message ?? t`el rol ${unit.assigned_role}`);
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
    ? t`va en ${fitting.map((candidate) => `${candidate.id} (${candidate.kind}, --phase ${candidate.id})`).join(t(" o "))}`
    : kinds.length
      ? t`abre una fase ${kinds.join(t(" o "))} con --phase-title TEXT --phase-kind ${kinds[0]}`
      : t("ningún tipo de fase la admite tal como está declarada: revisa su rol, kind y deliverable");
  const label = phase.id ? t`${phase.id} «${phase.title}»` : t`la fase nueva «${phase.title}»`;
  return new Error(t`PHASE-KIND-MISMATCH: ${phase.kind} no admite ${mismatches.join(", ")} (${label} en ${tree?.id ?? t("la initiative")}); ${where}`);
}

/**
 * Lo que declara cada nivel al nacer, con la flag que lo declara. La initiative
 * dice el único problema o mejora que resuelve (`purpose`) y qué ve el
 * propietario en producción cuando termina, sin las demás (`release`): es la
 * unidad que se publica sola (19.0.0). La fase dice qué tipo de trabajo admite,
 * qué produce y cuándo está terminada; el bloque, qué rutas cubre, y toda unit
 * que contiene escribe dentro de ellas.
 */
export const NODE_DECLARATIONS = Object.freeze({
  initiative: Object.freeze({ purpose: "--initiative-purpose", release: "--initiative-release" }),
  phase: Object.freeze({ kind: "--phase-kind", deliverable: "--phase-deliverable", exit_criteria: "--phase-exit-criteria" }),
  block: Object.freeze({ scope: "--block-scope" }),
});

const DECLARATION_HINT = Object.freeze({ purpose: "TEXT", release: "TEXT", kind: PHASE_KIND_IDS.join("|"), deliverable: "TEXT", exit_criteria: "TEXT", scope: "PATH" });

/** La flag de un campo que declara un nivel. */
export function declarationFlagName(level, field) {
  return NODE_DECLARATIONS[level]?.[field];
}

/** La flag con su valor de ejemplo: `--phase-kind exploracion|planeacion|…`. */
export function declarationFlag(level, field) {
  return `${declarationFlagName(level, field)} ${DECLARATION_HINT[field]}`;
}

/** Las rutas de un `scope` normalizadas, o el error que lo impide. */
export function normalizeScope(value) {
  const list = typeof value === "string" ? [value] : value;
  if (!Array.isArray(list) || !list.length || list.some((entry) => typeof entry !== "string" || !entry.trim())) {
    throw new Error(t("scope es una lista de rutas del proyecto, al menos una"));
  }
  const paths = [...new Set(list.map((entry) => scopedRelativePath(entry.trim(), "scope")))].sort();
  const whole = paths.filter(isWholeProjectPattern);
  if (whole.length) throw new Error(t`scope ${whole.join(", ")} nombra el proyecto entero: el ámbito de un bloque acota rutas`);
  return paths;
}

/**
 * Lo que le falta a un nodo de este nivel: `[{ field, problem }]`. Es la única
 * definición de qué declara cada nivel: la usan la entrada (`work:add`,
 * `work:update`, `--from`) y la validación del árbol.
 */
export function declarationErrors(level, node) {
  const errors = [];
  for (const field of Object.keys(NODE_DECLARATIONS[level])) {
    const value = node?.[field];
    const flag = declarationFlag(level, field);
    if (field === "kind") {
      if (value === undefined || value === null) errors.push({ field, problem: t`no declara su tipo (${flag})` });
      else if (!isPhaseKind(value)) errors.push({ field, problem: t`PHASE-KIND-UNKNOWN: ${JSON.stringify(value)} no es un tipo de fase (${PHASE_KIND_IDS.join("|")})` });
    } else if (field === "scope") {
      try { normalizeScope(value); } catch (error) { errors.push({ field, problem: t`${error.message} (${flag}, repetible)` }); }
    } else if (typeof value !== "string" || value.trim().length < 3) {
      errors.push({ field, problem: t`no declara ${field} (${flag}, al menos 3 caracteres)` });
    }
  }
  return errors;
}

/**
 * Un árbol anterior al estándar (7.0.0; 19.0.0).
 *
 * El tipo de una fase no se puede adivinar de lo que contiene, así que el
 * upgrade deja las fases legadas con `kind: null` y marca el árbol; tampoco el
 * propósito y la publicación de una initiative, que marca igual. La marca es
 * lo único que hace legible un árbol sin sus declaraciones: sus units se leen y
 * se trabajan, porque no se para trabajo en curso por un cambio de estándar,
 * pero el árbol no admite units nuevas ni reubicaciones hasta que el planner lo
 * reescriba entero con `work:plan:write`, ya declarado y sin la marca.
 */
export const RESTRUCTURE_MARK = "restructure_required";

export function isMarkedForRestructure(tree) {
  return Boolean(tree?.[RESTRUCTURE_MARK]);
}

/** Lo que se exige para colgar trabajo de un árbol: que no esté marcado. */
export function assertTreeWritable(tree) {
  if (!isMarkedForRestructure(tree)) return;
  throw new Error(t(p`WORK-TREE-RESTRUCTURE-REQUIRED: ${tree.id} es un árbol anterior al estándar vigente (${tree[RESTRUCTURE_MARK].reason}); `,
    `sus units se siguen trabajando, pero no admite units nuevas ni reubicaciones hasta reestructurarlo: `,
    p`nilo work:plan:write con ${RESTRUCTURE_REMEDY} y sin ${RESTRUCTURE_MARK}`));
}

/** Lo que un árbol reestructurado declara: lo nombran el rechazo de arriba y el paso de `next`. */
export const RESTRUCTURE_REMEDY = t`el propósito y la publicación de la initiative (purpose, release) y cada fase tipada (kind ${PHASE_KIND_IDS.join("|")})`;
