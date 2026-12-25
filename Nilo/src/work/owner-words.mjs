import { clip } from "#core/terminal";

/**
 * El paso de `next` dicho para el propietario (EI3, 1.8.0). `do` y `why` son
 * para el agente, y la página los copiaba tal cual. La frase sale de lo que la
 * decisión ya sabe —la causa, si es suya, la unit y quién la tiene—, no de
 * traducir el texto del agente. Quien la enseña no decide nada.
 */
const NOTHING = "No tienes que hacer nada.";

/** Lo que significa para él cada causa del vocabulario de `#work/wait-cause`. */
export const OWNER_WORDS = Object.freeze({
  "human-gate": "Hay una pregunta esperando tu respuesta: el trabajo que depende de ella sigue cuando contestes.",
  "dependency-blocked": "Lo que sigue depende de una tarea que se atascó: el agente va a mirar por qué.",
  "dependency-open": `Lo que sigue espera a que termine otra tarea. ${NOTHING}`,
  "phase-order": `Lo que sigue espera a que termine la fase anterior. ${NOTHING}`,
  "block-audit": `Se está comprobando lo que ya se hizo. ${NOTHING}`,
  "acceptance-unstable": `Una comprobación da resultados distintos al repetirla: el agente va a arreglarla. ${NOTHING}`,
  "suite-failed": `Las pruebas del conjunto fallan y el agente va a buscar por qué. ${NOTHING}`,
  "plan-audit": `Se está revisando el plan antes de empezar. ${NOTHING}`,
  "reservation-conflict": `Dos tareas tocan los mismos ficheros y van de una en una. ${NOTHING}`,
  "acceptance-overlap": `Dos tareas se comprueban de la misma forma y van de una en una. ${NOTHING}`,
  "outside-writes": `Una tarea quería escribir fuera del proyecto: el agente va a corregir su plan. ${NOTHING}`,
  "unit-blocked": "Una tarea se atascó y falta decidir cómo seguir: el agente lo resuelve, o te lo pregunta.",
  "auditor-unavailable": `Un cambio delicado espera a que lo revise un agente aparte, y ahora no se puede abrir: sigue solo cuando se pueda. ${NOTHING}`,
  "agent-working": `Hay un agente trabajando en ello. ${NOTHING}`,
  "other-session": `Hay otra sesión trabajando. ${NOTHING}`,
  "external-running": `Otro programa de IA está trabajando en ello. ${NOTHING}`,
  "external-input": `Falta algo que hace otro programa de IA: el agente se encarga. ${NOTHING}`,
  "provider-paused": `La cuenta que haría esto está en pausa: sigue sola cuando vuelva a tener cupo. ${NOTHING}`,
  capacity: `Ya trabajan todos los agentes que caben a la vez: sigue cuando termine uno. ${NOTHING}`,
  budget: "El consumo llegó al tope que pusiste: sigue cuando el tope lo permita, o si lo cambias.",
  memory: "A este equipo no le queda memoria para otro agente: sigue cuando se libere. Cerrar programas ayuda.",
  "delegation-unavailable": "El programa de IA que usas no deja repartir este trabajo: el agente te dirá cómo seguir.",
  "shared-part": `Falta la parte que se hace en otro equipo. ${NOTHING}`,
  "stream-paused": "Todo lo pendiente está en pausa porque lo pediste: dile al agente si lo retoma o qué quieres hacer ahora.",
  "legacy-tree": `El plan es de una versión anterior y el agente va a ponerlo al día. ${NOTHING}`,
  "store-drift": `Los datos del plan cambiaron por fuera de Nilo: el agente va a revisarlos. ${NOTHING}`,
  "store-busy": `Nilo está guardando otra cosa: sigue en un momento. ${NOTHING}`,
  "dependencies-drift": `Falta instalar lo que el proyecto necesita: el agente se encarga. ${NOTHING}`,
  "follow-up": `Quedó algo por cerrar de un trabajo anterior: el agente se encarga. ${NOTHING}`,
  "deploy-failed": "La última publicación falló: el agente va a mirar por qué.",
  "live-failed": "Lo publicado no pasó su prueba como usuario: el agente va a mirar por qué.",
  "live-leftovers": "Una prueba dejó datos suyos en tu sistema real: el agente va a quitarlos.",
  repository: "El proyecto todavía no puede guardar el trabajo: el agente te dirá qué falta.",
  "git-identity": "El nombre con el que se guardan los cambios no es el que esperabas: el agente te lo preguntará.",
  "owner-profile": "A tus datos en Nilo les falta algo: el agente te lo preguntará.",
  "agent-integration": `La conexión con tu programa de IA no está al día: el agente la actualiza. ${NOTHING}`,
  installation: "Nilo no está puesto en esta carpeta.",
  "no-path": "Nilo no sabe cómo seguir con una tarea y el agente va a dar parte del fallo.",
  "no-work": "Cuéntale al agente qué quieres construir.",
});

/** Las causas que sólo se quitan si él hace algo: en la página van primero. */
export const OWNER_TURN = Object.freeze(["human-gate", "stream-paused", "budget", "memory"]);

/**
 * Lo que espera, para enseñárselo (F1, 1.8.0): los `waits` de `next` juntos por
 * causa, primero lo que depende de él y después lo que retiene más. Un plan
 * grande tiene cientos de tareas esperando lo mismo: se nombran `limit` y se cuentan todas.
 */
export function ownerWaits(waits = [], { limit = 6 } = {}) {
  const groups = new Map();
  for (const { unit, cause } of waits) {
    const group = groups.get(cause.code) ?? { code: cause.code, words: OWNER_WORDS[cause.code], yours: OWNER_TURN.includes(cause.code), total: 0, units: [] };
    group.total += 1;
    if (group.units.length < limit) group.units.push({ unit, ...(cause.since ? { since: cause.since } : {}), ...(cause.evidence ? { evidence: cause.evidence } : {}) });
    groups.set(cause.code, group);
  }
  return [...groups.values()].sort((left, right) => right.yours - left.yours || right.total - left.total);
}

/** Lo que hace cada rol con una tarea. */
const ROLE_DOES = Object.freeze({ developer: "construir", "ui-ux": "diseñar", auditor: "revisar", debugger: "buscar el fallo de", explorer: "estudiar",
  hack: "probar la seguridad de" });
const UPKEEP = Object.freeze({ memory: "lo que recuerda del proyecto", notes: "las notas pendientes" });

const quoted = (text) => `«${clip(String(text).replace(/\s+/g, " ").trim(), 100)}»`;

/** La frase del paso. `step` es el de `next`; `active`, la unit elegida. */
export function ownerStep(step, active = null) {
  if (!step) return null;
  const code = step.cause?.code ?? null;
  if (code === "no-work" && step.wait) return "Lo que se podía hacer está hecho: dile al agente qué quieres a continuación.";
  if (code) return OWNER_WORDS[code];
  if (step.owner_decision) return "Hay algo que decides tú: el agente te lo va a preguntar.";
  if (step.maintenance) return `El agente va a repasar ${UPKEEP[step.maintenance] ?? "lo que Nilo guarda"}. ${NOTHING}`;
  if (!active?.goal) return `El agente tiene el siguiente paso. ${NOTHING}`;
  const role = step.actor?.role ?? step.delegation?.role ?? active.claim?.role ?? null;
  return `Lo siguiente es ${ROLE_DOES[role] ?? "seguir con"} ${quoted(active.goal)}. ${NOTHING}`;
}
