/**
 * Qué del estado de `next` toca a la sesión que lo recibe (RD4, 1.6.0): una sola
 * función de relevancia, junto al resumen por initiative de la salida compacta.
 *
 * Hasta 1.5.0 el hook de contexto reinyectaba en cada mensaje cualquier sección
 * que hubiera cambiado (NX1), aunque la cambiara otra initiative: un claim
 * ajeno, un run de otro frente o el contador de lo que hay en otra parte
 * interrumpían a quien trabajaba en lo suyo. La sesión sabe a qué se ciñe —su
 * unit activa y su initiative, su frente—; lo que no toca eso se omite en los
 * turnos intermedios y sigue entero en `nilo next`.
 *
 * Sin dependencias: lo importa también el hook de contexto, que no carga Nilo.
 */

/** La initiative de una referencia `<slug>/U-000` o `<slug>/B-000`; null en un id legado, que no la dice. */
export function refInitiative(ref) {
  const value = String(ref ?? "");
  const slash = value.indexOf("/");
  return slash > 0 ? value.slice(0, slash) : null;
}

/**
 * ¿Es de lo que trabaja la sesión la initiative `initiative`? Lo que no es de
 * ninguna (null) toca a todas. Sin unit activa, toda initiative es ajena.
 */
export function sessionScope(payload) {
  const own = new Set([payload?.active?.initiative_id, payload?.active?.focus?.initiative_id].filter(Boolean));
  return (initiative) => initiative === null || initiative === undefined || own.has(initiative);
}

/** Las secciones resumidas por initiative en la salida compacta, y la referencia de cada entrada. */
export const SUMMARIZED_SECTIONS = Object.freeze({
  blockers: (entry) => entry.block ?? entry.unit ?? entry.unit_id,
  in_flight: (entry) => entry.unit,
  blocks: (entry) => entry.block,
  external_needs: (entry) => entry.unit,
});

/**
 * Cómo dice cada sección de qué initiative es cada entrada. Lo que espera al
 * propietario (`human_gate`), el paso, la unit activa, lo que pide una acción
 * de la sesión y lo que escribió ella (`unowned`) no tienen entrada aquí:
 * siempre tocan. Una sección que no aparece en ninguna de las dos tablas
 * también toca: una nueva no se calla por defecto.
 */
const ENTRY_INITIATIVE = Object.freeze({
  ...Object.fromEntries(Object.entries(SUMMARIZED_SECTIONS).map(([section, refOf]) => [section, (entry) => refInitiative(refOf(entry))])),
  external_runs: (entry) => entry.initiative ?? refInitiative(entry.unit),
  external_finished: (entry) => entry.initiative ?? refInitiative(entry.unit),
  expired_claims: (entry) => refInitiative(entry.unit),
  restructure: (entry) => entry.initiative ?? entry.initiative_id ?? null,
  plan_audit: (entry) => entry.initiative ?? null,
  shared_parts: (entry) => (entry.units ?? []).map(refInitiative),
});

/** Lo que nunca es de la sesión: cuánto hay en otras partes, lo que trabajan otras sesiones y lo fijo. */
const AMBIENT = Object.freeze(new Set(["elsewhere", "open_units", "held_elsewhere", "schema_version", "generated_at", "project", "authority", "owner", "reused"]));

/**
 * Lo de `payload` que toca a la sesión: cada sección con sólo sus entradas de
 * lo que trabaja (o de ninguna initiative), sin las ambientales y sin las que se
 * quedan vacías. Es lo que el hook compara y entrega en los turnos intermedios.
 */
export function sessionView(payload) {
  const inScope = sessionScope(payload);
  const touches = (initiatives) => [initiatives].flat().some((initiative) => inScope(initiative));
  const view = {};
  for (const [section, value] of Object.entries(payload ?? {})) {
    if (AMBIENT.has(section)) continue;
    const of = ENTRY_INITIATIVE[section];
    if (section === "blocked_dependencies" && value && typeof value === "object") {
      const kept = Object.fromEntries(Object.entries(value).filter(([unit]) => inScope(refInitiative(unit))));
      if (Object.keys(kept).length) view[section] = kept;
    } else if (section === "paused_streams" && Array.isArray(value)) {
      // Un frente en pausa toca a la sesión si es el suyo o si tiene una unit suya trabajándose.
      const stream = payload.active?.stream?.id ?? null;
      const kept = value.filter((entry) => (stream !== null && entry.id === stream)
        || (entry.live_claims ?? []).some((claim) => inScope(refInitiative(claim.unit))));
      if (kept.length) view[section] = kept;
    } else if (section === "launch" && value && typeof value === "object") {
      if (touches(value.initiative ?? null)) view[section] = value;
    } else if (of && Array.isArray(value)) {
      const kept = value.filter((entry) => touches(of(entry)));
      if (kept.length) view[section] = kept;
    } else {
      view[section] = value;
    }
  }
  return view;
}
