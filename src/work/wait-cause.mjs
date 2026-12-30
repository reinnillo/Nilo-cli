/**
 * Por qué espera algo, como dato (F0, 1.8.0).
 *
 * `next` explica cada espera con una frase (`why`), que es para el agente. Quien
 * la quiera mostrar, contar o comparar sólo podía adivinarla del texto. La causa
 * se pone donde se toma la decisión, con un código de este vocabulario cerrado y
 * su evidencia: los valores con los que se decidió, no otra frase.
 */
import { t } from "#core/texts";
export const WAIT_CAUSES = Object.freeze({
  "human-gate": t("una pregunta sin responder del propietario"),
  "dependency-blocked": t("depende de una unit que está bloqueada"),
  "dependency-open": t("depende de una unit que aún no terminó"),
  "phase-order": t("es de una fase posterior a la que está abierta"),
  "block-audit": t("su bloque la juzga ahora, o la juzga cuando entregue una hermana"),
  "acceptance-unstable": t("su aceptación dio resultados distintos al repetirla"),
  "suite-failed": t("la comprobación conjunta de su bloque falló y no se sabe de qué unit es"),
  "plan-audit": t("el plan de su initiative espera su auditoría"),
  "reservation-conflict": t("otra unit tiene reservados sus ficheros"),
  "acceptance-overlap": t("otra unit en curso se juzga con el mismo comando"),
  "outside-writes": t("escribe fuera de la instalación"),
  "unit-blocked": t("quien la trabajaba la devolvió y falta una decisión"),
  "auditor-unavailable": t("es de riesgo alto, el propietario no está y su auditor aparte no se puede lanzar ahora"),
  "agent-working": t("la tiene un subagente, que es quien da el siguiente paso"),
  "other-session": t("la trabaja otra sesión viva"),
  "external-running": t("corre en un proceso externo que sigue vivo"),
  "external-input": t("necesita algo de otro proveedor"),
  "provider-paused": t("el proveedor o la cuenta que la haría está en pausa"),
  capacity: t("no cabe otro agente ahora"),
  budget: t("el consumo llegó al presupuesto que fijó el propietario"),
  memory: t("la máquina no tiene memoria para otro agente"),
  "delegation-unavailable": t("el host no permite delegar"),
  "shared-part": t("espera la parte de otra máquina"),
  "stream-paused": t("su frente está en pausa"),
  "legacy-tree": t("su árbol es anterior al estándar vigente"),
  "store-drift": t("el almacén de trabajo cambió por fuera de sus comandos"),
  "store-busy": t("otro comando está escribiendo"),
  "dependencies-drift": t("lo instalado no es lo del lockfile"),
  "unsaved-files": t("la prueba necesita ficheros que están en el proyecto sin guardar"),
  "follow-up": t("un bloque ya cerrado dejó algo por encauzar"),
  "deploy-failed": t("el último despliegue falló"),
  "live-failed": t("el recorrido de lo publicado falló"),
  "live-leftovers": t("el recorrido dejó datos sin limpiar en el sistema real"),
  repository: t("el control de versiones no está listo para guardar trabajo"),
  "git-identity": t("la identidad de git no es la que espera el perfil"),
  "owner-profile": t("el perfil del propietario necesita atención"),
  "agent-integration": t("la integración con el agente falta o no está al día"),
  installation: t("Nilo no está instalado en esta raíz"),
  "no-path": t("ninguna regla lleva la unit a terminar"),
  "no-work": t("no hay trabajo que se pueda empezar"),
});

/** Quita de la evidencia lo que no se sabe: un campo ausente es «no consta». */
const known = (values) => Object.fromEntries(Object.entries(values)
  .filter(([, value]) => value !== null && value !== undefined && !(Array.isArray(value) && !value.length)));

/**
 * `{ code, unit, since, evidence }`: el código, a qué unit retiene (si quien
 * lleva la causa no la nombra ya), desde cuándo y con qué se decidió.
 */
export function waitCause(code, { unit = null, since = null, ...evidence } = {}) {
  if (!Object.hasOwn(WAIT_CAUSES, code)) throw new Error(t`NEXT-CAUSE-UNKNOWN: ${code} no es una causa de espera (${Object.keys(WAIT_CAUSES).join(", ")})`);
  const values = known(evidence);
  return { code, ...known({ unit, since }), ...(Object.keys(values).length ? { evidence: values } : {}) };
}

/** Un paso que sólo espera: no se puede escribir sin su causa. */
export const waitStep = (cause, step) => ({ ...step, wait: true, cause });

/** La causa de que la admisión no deje lanzar otro agente: la misma lectura para el paso y para el lote. */
export function admissionCause(verdict, asked = null) {
  const provider = verdict.provider ?? asked?.provider ?? null;
  const account = verdict.account ?? null;
  if (verdict.cap === "budget") return waitCause("budget", { provider: verdict.budget?.provider ?? provider, until: verdict.until });
  if (verdict.cap === "memory") return waitCause("memory", { provider, account });
  if (verdict.pause) {
    return waitCause("provider-paused", { provider, account: verdict.pause.account ?? account, reason: verdict.pause.reason, until: verdict.until, since: verdict.pause.since ?? null });
  }
  return waitCause("capacity", { kind: verdict.kind, cap: verdict.cap, provider, account, limit: verdict.limit,
    live: verdict.cap === "machine" ? null : verdict.live?.length });
}

/** Lo que `externalNeedStep` y `unitRunsStep` saben de una unit que espera a otro proveedor. */
export function externalCause(need) {
  if (need.state === "running") return waitCause("external-running", { provider: need.provider, run: need.run, since: need.since });
  if (need.state === "consent") return waitCause("human-gate", { questions: need.questions, provider: need.provider });
  return waitCause("external-input", { state: need.state, provider: need.provider, run: need.run });
}
