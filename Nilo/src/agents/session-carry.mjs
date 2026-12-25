import { liveLeases, takeLease } from "#agents/relay-state";

/**
 * Qué trabajo lleva una sesión (SS1, 1.8.0): lo que empezó —reclamando,
 * delegando o planificando—, no lo que su turno encontró al parar. Hasta 1.7.5
 * el lease se tomaba en el primer Stop, con la initiative que diera `next`, y así
 * el fin de turno llevaba a la sesión a una que nadie le pidió.
 */

/** El propósito de una sesión ya leída: `work`, `consult` o null (sin decidir). */
export async function purposeOf(root, session) {
  if (!session) return "work";
  if (session.unattended) return "work";
  if (Object.hasOwn(session, "purpose")) return session.purpose;
  if (session.initiative_id) return "work";
  return Object.values(await liveLeases(root)).some((lease) => lease.holder === session.session_id) ? "work" : null;
}

/**
 * La sesión empieza a trabajar una initiative: toma su lease si está libre, sin
 * quitárselo nunca a otra. Una que Nilo no abrió, o que no es de trabajo, no toma nada.
 */
export async function carryInitiative(root, session, initiative) {
  if (!session || !initiative || await purposeOf(root, session) !== "work") return { held: false, holder: null };
  return takeLease(root, session.session_id, { initiative, unattended: session.unattended ?? null });
}
