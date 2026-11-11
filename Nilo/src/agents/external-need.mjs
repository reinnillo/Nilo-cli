import { readHumanGate, externalConsentVerdict } from "#work/human-gate";
import { EXTERNAL_AGENTS, providerHas, providersWith } from "#agents/external-agents";
import { listExternalRuns } from "#agents/external-runs";

/**
 * Lo que `next` hace con una unit que necesita otro proveedor (W2, 21.3.0): una
 * sola regla, `externalNeedStep`, para que el cuándo no dependa de la memoria
 * del orchestrator.
 *
 * Sólo mira una unit `READY` cuyo `needs_external` no cubre el proveedor de la
 * sesión: antes de delegar su rol, el insumo. No arranca ninguna CLI (`next`
 * corre en cada turno): lo instalado lo observa `external:run`, que es quien
 * lanza. Devuelve null si la unit sigue por su camino normal, o el estado:
 * - `run`: el paso es el run ligado a la unit, con el proveedor que toca;
 * - `consent`: su permiso espera al propietario; la unit queda retenida por esa
 *   pregunta y el resto del flujo sigue;
 * - `wait`: nadie puede darle el insumo y lo necesita (`required`); sólo esa unit
 *   espera, con el motivo.
 */
export async function externalNeedStep(root, { item, initiative, sessionProvider = null, sessionId = null }) {
  const need = item.needs_external;
  if (!need || item.status !== "READY" || providerHas(sessionProvider, need.capability)) return null;
  const runs = await listExternalRuns(root, { unit: item.id });
  if (runs.some((run) => run.status === "COMPLETED")) return null;
  const candidates = providersWith(need.capability).filter((provider) => provider !== sessionProvider);
  const gate = await readHumanGate(root, initiative);
  const verdicts = candidates.map((provider) => ({ provider, verdict: externalConsentVerdict(gate, provider) }));
  const usable = verdicts.filter((entry) => entry.verdict.state !== "denied");
  const chosen = usable.find((entry) => entry.verdict.state === "granted") ?? usable.find((entry) => entry.verdict.state === "missing")
    ?? usable[0] ?? null;
  const session = sessionId ?? "SESSION";
  const capability = need.capability;
  if (chosen?.verdict.state === "pending") {
    const questions = chosen.verdict.pending.map((question) => question.id);
    return { state: "consent", provider: chosen.provider, questions,
      why: `${item.id} necesita ${capability} de ${EXTERNAL_AGENTS[chosen.provider].name} y su permiso (${questions.join(", ")}) espera al propietario` };
  }
  if (chosen) {
    const name = EXTERNAL_AGENTS[chosen.provider].name;
    return { state: "run", provider: chosen.provider,
      step: { do: `Encargar a ${name} lo que ${item.id} necesita antes de delegar su rol`,
        command: `nilo external:run --session-id ${session} --id ${item.id} --provider ${chosen.provider}`,
        why: `${item.id} declara needs_external (${capability}: ${need.purpose}) y tu proveedor no la tiene. Sin --task, la tarea es ese propósito; `
          + `el run queda ligado a la unit y el brief de su rol trae lo que produzca`
          + (chosen.verdict.state === "missing" ? `. La primera vez Nilo pide el permiso de ${name} en ${initiative} y el run espera la respuesta` : "") } };
  }
  const denied = verdicts.map((entry) => EXTERNAL_AGENTS[entry.provider].name).join(", ") || "ningún proveedor la tiene";
  if (!need.required) return null;
  return waitState(item, session, `${item.id} necesita ${capability} y no hay quien se la dé (${denied}: sin permiso en ${initiative}); la declaró required`);
}

/**
 * Sólo esa unit espera: el resto del flujo sigue. Si llega a ser lo único que
 * queda, el paso es que la sesión decida: quitar la necesidad, dejarla
 * `required: false` para seguir sin el insumo, o pedir otro proveedor.
 */
function waitState(item, session, why) {
  return { state: "wait", why,
    step: { do: `Decidir cómo sigue ${item.id} sin el insumo de otro proveedor`,
      command: `nilo work:update --id ${item.id} --from PATH --reason TEXT --session-id ${session}`,
      why: `${why}. Es lo único que queda: PATH quita needs_external o lo deja required:false para que el rol siga sin el insumo` } };
}

/**
 * Lo que los runs completados ligados a la unit le dan a su rol: el run, su
 * proveedor y lo producido. Lo lleva el paso que lo delega y el brief.
 */
export async function externalInput(root, unitId) {
  const runs = (await listExternalRuns(root, { unit: unitId })).filter((run) => run.status === "COMPLETED");
  return runs.map((run) => ({ run: run.run_id, provider: run.provider, capability: run.capability ?? null, produced: run.produced ?? [],
    last_message: run.last_message_file ?? `.Nilo/runtime/external/${run.run_id}/stdout.log` }));
}
