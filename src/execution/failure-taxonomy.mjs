/**
 * Taxonomía persistida de fallos de auditoría.
 *
 * `code:run:audit` distinguía PASS, FAIL y BLOCKED, pero el motivo de un FAIL
 * quedaba disperso entre checks, comandos, findings y texto libre. Sin una clase
 * explícita, un error de tipos local se trataba igual que una aceptación
 * ambigua o un conflicto de arquitectura, y la transición que sigue (reintento,
 * bloqueo, decisión) no podía justificarse con evidencia.
 *
 * Cada FAIL o BLOCKED recibe exactamente una clase, con su origen:
 *
 *   - `derived`: la deduce el arnés de evidencia que él mismo mide (salida del
 *     comando, diff contra el write-set, historial de rondas).
 *   - `auditor`: sólo una clase semántica que el arnés no puede leer del código,
 *     y siempre respaldada por los campos del check (`expected`, `observed`,
 *     `evidence`, `constraint`, `recommendation`) que un FAIL ya exige.
 *
 * La clase explica el resultado; nunca lo cambia. Un FAIL sigue siendo FAIL con
 * cualquier clase, y sólo la evidencia de infraestructura —que ya producía
 * BLOCKED— puede darle salida distinta.
 *
 * La clase responde a quién debe actuar; la causa (FC1, 1.6.1), a qué falló. La
 * pone en cada fallo quien lo escribe, que lo sabe en ese momento, y aquí sólo se
 * juntan: no decide ninguna transición.
 */

import { p, t } from "#core/texts";
export const FAILURE_TAXONOMY_VERSION = "1.0.0";

export const FAILURE_CLASSES = Object.freeze([
  "INFRASTRUCTURE",
  "INESTABLE",
  "LOCAL_IMPLEMENTATION",
  "CROSS_MODULE_REGRESSION",
  "SPEC_MISMATCH",
  "AMBIGUOUS_REQUIREMENT",
  "ARCHITECTURAL_CONFLICT",
]);

/**
 * Lo que un auditor puede declarar. `INFRASTRUCTURE` se deriva: dejarla
 * declarable permitiría esconder un FAIL del candidato tras "fue el entorno"
 * sin que la evidencia lo sostenga.
 */
export const DECLARABLE_FAILURE_CLASSES = Object.freeze([
  "LOCAL_IMPLEMENTATION",
  "CROSS_MODULE_REGRESSION",
  "SPEC_MISMATCH",
  "AMBIGUOUS_REQUIREMENT",
  "ARCHITECTURAL_CONFLICT",
]);

/** Qué falló. Un comando es lo que comprobaba, o `command` si no se reconoce. */
export const FAILURE_CAUSES = Object.freeze(["scope", "criterion", "finding", "test", "typecheck", "lint", "build", "command", "command-unavailable", "command-timeout",
  "architecture", "refactor-base", "visual-evidence", "commit-rejected", "commit-empty", "interface-changed", "interface-check", "interface-side-missing", "container-build", "container-start"]);

/** Las causas de una auditoría: las de sus fallos y las de sus comandos en rojo, salvo repeticiones, la base y un rojo que ya estaba. */
function failureCauses(failures, commands, comparison) {
  const counted = commands.filter((command, index) => command && command.exit_code !== 0 && !command.attempt && !command.against
    && !(index === 0 && comparison?.status === "PREEXISTENTE"));
  const found = new Set([...failures, ...counted].map((entry) => entry.cause).filter(Boolean));
  return FAILURE_CAUSES.filter((cause) => found.has(cause));
}

const DERIVED_ONLY = Object.freeze(["INFRASTRUCTURE", "INESTABLE"]);

/** Se comparan resultados del comando, nunca texto libre ni códigos de error entre sí. */
export function classifyAcceptance(candidate, repeated, base) {
  if ((candidate.exit_code === 0) !== (repeated.exit_code === 0)) return "INESTABLE";
  return base.exit_code === 0 ? "CAUSADO" : "PREEXISTENTE";
}

/**
 * Clase que declara el auditor en los checks reprobados. Devuelve null si no
 * declaró ninguna. Falla cerrado ante una declaración que no puede sostenerse:
 * una clase reservada al arnés, una clase sobre un check aprobado o dos clases
 * distintas para el mismo veredicto.
 */
export function declaredFailureClass(checkResults) {
  const declared = [];
  for (const entry of checkResults) {
    if (entry?.failure_class === undefined || entry.failure_class === null) continue;
    const value = entry.failure_class;
    if (DERIVED_ONLY.includes(value)) {
      throw new Error(t(p`CODE-AUDIT-CLASSIFICATION-INVALID: ${value} lo deriva el arnés de la evidencia; `,
        p`el auditor declara una de ${DECLARABLE_FAILURE_CLASSES.join(", ")}`));
    }
    if (!DECLARABLE_FAILURE_CLASSES.includes(value)) {
      throw new Error(t(p`CODE-AUDIT-CLASSIFICATION-INVALID: clase desconocida ${JSON.stringify(value)}; `,
        p`las clases son ${FAILURE_CLASSES.join(", ")}`));
    }
    if (entry.status === "PASS") {
      throw new Error(t`CODE-AUDIT-CLASSIFICATION-INVALID: ${entry.check}: una clase de fallo sólo se declara sobre un check FAIL`);
    }
    declared.push({ check: entry.check, class: value });
  }
  if (!declared.length) return null;
  const classes = [...new Set(declared.map((entry) => entry.class))];
  if (classes.length > 1) {
    throw new Error(t(p`CODE-AUDIT-CLASSIFICATION-CONTRADICTORY: los checks reprobados declaran clases distintas `,
      p`(${declared.map((entry) => `${entry.check}=${entry.class}`).join("; ")}); el veredicto tiene una sola clase`));
  }
  return { class: classes[0], checks: declared.map((entry) => entry.check) };
}

/**
 * Clase única de una auditoría reprobada o bloqueada, con su origen y las
 * referencias a la evidencia que la sostiene.
 *
 * Precedencia: la infraestructura medida por el arnés —la deriva de las
 * dependencias, o la salida del comando— manda sobre todo; luego la
 * clase semántica que declara el auditor; y por último el fallo local, que es el
 * reintento que el ciclo ofrece. Que un fallo se repita no cambia su clase (N1,
 * 9.0.0): lo que acota los intentos es el presupuesto de rondas.
 */
export function classifyAudit({ result, blocked, failures, commands, verification, pendingScopeFailure, declared = null, dependencyDrift = [], acceptanceComparison = null }) {
  if (result === "PASS") return null;
  const base = { schema_version: FAILURE_TAXONOMY_VERSION, declared, causes: failureCauses(failures, commands, acceptanceComparison) };
  if (blocked && dependencyDrift.length) {
    return { ...base, class: "INFRASTRUCTURE", origin: "derived",
      basis: t`${dependencyDrift.map((entry) => entry.detail).join("; ")}; el candidato no se puede juzgar hasta instalar`,
      evidence_refs: dependencyDrift.map((_, index) => `audit.dependency_drift[${index}]`) };
  }
  if (acceptanceComparison?.status === "INESTABLE") {
    return { ...base, class: "INESTABLE", origin: "derived",
      basis: t("el mismo comando dio resultados distintos en dos ejecuciones del candidato; no se atribuye a la unit"),
      evidence_refs: ["audit.acceptance_comparison", ...commands.map((_, index) => `audit.commands[${index}]`)] };
  }
  if (blocked) {
    const refs = [...commands.map((_, index) => `audit.commands[${index}]`), ...failures.map((_, index) => `audit.failures[${index}]`)];
    return { ...base, class: "INFRASTRUCTURE", origin: "derived",
      basis: t("la evidencia identifica infraestructura o binding de forma inequívoca; el candidato no se puede juzgar"), evidence_refs: refs };
  }
  if (declared && declared.class !== "LOCAL_IMPLEMENTATION") {
    return { ...base, class: declared.class, origin: "auditor",
      basis: t`el auditor declara ${declared.class} y lo sostiene con expected, observed, evidence, constraint y recommendation del check`,
      evidence_refs: declared.checks.map((check) => `audit.failures[check=${check}]`) };
  }
  const scopeBreach = pendingScopeFailure || !verification?.ok;
  return { ...base, class: "LOCAL_IMPLEMENTATION", origin: declared ? "auditor" : "derived",
    basis: declared
      ? t("el auditor declara LOCAL_IMPLEMENTATION: la corrección cabe en el write-set")
      : (scopeBreach
        ? t("el candidato incumple el alcance de la unit (rutas prohibidas o límite de ficheros): se corrige revirtiendo o acotando el cambio")
        : t("fallo funcional sin clase semántica declarada; corregible dentro del write-set")),
    evidence_refs: scopeBreach ? ["audit.scope_verification"] : failures.map((_, index) => `audit.failures[${index}]`) };
}


/**
 * Política de recuperación por clase.
 *
 * El FAIL volvía a developer hasta agotar el presupuesto y sólo entonces entraba
 * el debugger, sin mirar la causa: un type error local y un requisito ambiguo
 * gastaban el mismo reintento, y un developer recibía otra ronda para decidir lo
 * que no le corresponde. Aquí la clase decide la transición y quién actúa.
 *
 * `gate` es lo que el arnés exige antes de abrir la depuración:
 *   - `role-decision`: la decisión que registra la sesión del orchestrator
 *     (`actor`; hasta 19.x, el planner) con `decision:record`, posterior a la
 *     escalación. Sin ella el debugger no entra: no se le abre un trabajo cuyo
 *     bloqueo no es técnico. Hasta 7.1.2 era `owner-decision` y esperaba al
 *     propietario (F1, 8.0.0).
 *   - `configuration`: no bloquea el comando, pero `next` lo anuncia primero,
 *     porque re-auditar sin instalar lo que falta repite el mismo bloqueo.
 *
 * La política nunca amplía permisos, write-set ni riesgo: sólo elige el
 * siguiente estado y quién debe actuar en él.
 */
export const RECOVERY_SCHEMA_VERSION = "1.0.0";

const DECISION = Object.freeze({
  AMBIGUOUS_REQUIREMENT: { route: "planner-decision", actor: "orchestrator",
    reason: t("la aceptación o el requisito admite más de una lectura: otro reintento del developer sólo elige una al azar") },
  ARCHITECTURAL_CONFLICT: { route: "architecture-decision", actor: "orchestrator",
    reason: t("el cambio choca con una decisión de arquitectura vigente: no se resuelve dentro de la unit") },
  CROSS_MODULE_REGRESSION: { route: "scope-decision", actor: "orchestrator",
    reason: t("la regresión cae fuera del alcance de la unit: corregirla exige decidir alcance o abrir otra unit") },
});

/**
 * Transición que corresponde a una auditoría clasificada.
 *
 * `scopeOk` indica que el diff cumplió el write-set: una corrección que ya no
 * cabe en él no se reintenta, se decide.
 */
export function recoveryFor(classification, { round, maxRounds, scopeOk = true }) {
  if (!classification) return null;
  const base = { schema_version: RECOVERY_SCHEMA_VERSION, class: classification.class };
  const budget = round < maxRounds;
  const retry = { ...base, action: "retry", route: "developer", actor: "developer", gate: null, consumes_round: true };
  const debuggerRoute = (reason) => ({ ...base, action: "escalate", route: "debugger", actor: "debugger", gate: null, consumes_round: false, reason });
  switch (classification.class) {
    case "INESTABLE":
      return { ...base, action: "hold", route: "stabilization", actor: "orchestrator", gate: null, consumes_round: false,
        reason: t("estabiliza la prueba o su entorno antes de volver a juzgar el bloque; repetir hasta verde ocultaría la inestabilidad") };
    case "LOCAL_IMPLEMENTATION":
      return budget ? { ...retry, reason: t("corrección local dentro del write-set y con presupuesto") }
        : debuggerRoute(t("el presupuesto de rondas se agotó con un fallo local"));
    case "SPEC_MISMATCH":
      if (!scopeOk) {
        return { ...base, action: "escalate", route: "scope-decision", actor: "orchestrator", gate: "role-decision", consumes_round: false,
          reason: t("la corrección ya no cabe en el write-set: ampliar el alcance es decisión de planificación") };
      }
      return budget ? { ...retry, reason: t("la desviación de la especificación se corrige dentro del write-set y con presupuesto") }
        : debuggerRoute(t("el presupuesto de rondas se agotó con una desviación de la especificación"));
    case "INFRASTRUCTURE":
      return { ...base, action: "escalate", route: "configuration", actor: "orchestrator", gate: "configuration", consumes_round: false,
        reason: t("el candidato no se pudo juzgar: falta configuración o autoridad de ejecución, no una corrección de código") };
    default: {
      const decision = DECISION[classification.class];
      if (!decision) throw new Error(`CODE-RUN-RECOVERY-UNKNOWN-CLASS: ${classification.class}`);
      return { ...base, action: "escalate", route: decision.route, actor: decision.actor, gate: "role-decision", consumes_round: false, reason: decision.reason };
    }
  }
}

/**
 * La decisión que una escalación exige, o null: el rol que decide y su ruta.
 *
 * Única lectura de `recovery.gate` para quien pregunta "¿esto espera una
 * decisión?" (`next`, `code:run:debug:open`). Una escalación persistida antes de
 * 8.0.0 dice `owner-decision` con actores "planner u owner"; su ruta dice qué rol
 * la decide hoy, así que se lee igual sin reescribir el run. Igual la de 8.x
 * con `architect-decision` (el architect se fundió en el planner, P1 de 9.0.0)
 * y la de 9.x a 19.x con actor `planner`: desde 20.0.0 (P1) todas las decide
 * la sesión del orchestrator. Los nombres de las rutas son datos persistidos y
 * no cambian.
 */
const LEGACY_ROUTES = Object.freeze({ "planner-or-owner-decision": "planner-decision", "architect-decision": "architecture-decision" });
const ROUTE_ACTORS = Object.freeze({ "planner-decision": "orchestrator", "architecture-decision": "orchestrator", "scope-decision": "orchestrator" });

export function decisionPolicy(recovery) {
  if (!["role-decision", "owner-decision"].includes(recovery?.gate)) return null;
  const route = LEGACY_ROUTES[recovery.route] ?? recovery.route;
  return { route, role: ROUTE_ACTORS[route] ?? "orchestrator" };
}

/**
 * Rutas cuya decisión cambia lo que la unit debe entregar (#70): la lectura de
 * un requisito o el alcance. Esa decisión se aplica al contrato con
 * `work:update`, porque el run audita el contrato con que se abrió y el debugger
 * sólo puede reauditarlo. Un conflicto de arquitectura puede resolverse dentro
 * del contrato vigente y sigue por el debugger.
 */
const CONTRACT_DECISION_ROUTES = new Set(["scope-decision", "planner-decision"]);

export function decidesContract(recovery) {
  return CONTRACT_DECISION_ROUTES.has(decisionPolicy(recovery)?.route);
}

/**
 * ¿Existe ya la decisión que la escalación exige? La registra un rol con
 * `decision:record`; una anterior a la escalación responde a otra pregunta y no
 * cuenta.
 */
export function decisionRecorded(item, escalatedAt) {
  const since = Date.parse(escalatedAt);
  return (item.decisions ?? []).some((entry) => Date.parse(entry.decided_at) >= since);
}
