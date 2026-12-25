import { either, p, t } from "#core/texts";
import { readHumanGate, externalConsentVerdict, unconfinedConsentVerdict } from "#work/human-gate";
import { getWorkItem, updateWorkItem } from "#work/work-items";
import { CUT_ENDINGS, EXTERNAL_AGENTS, providerHas, providersWith } from "#agents/external-catalog";
import { capabilityAccess } from "#agents/external-capabilities";
import { awaitingFix } from "#agents/external-confinement";
import { listExternalRuns, undelivered } from "#agents/external-runs";
import { describePause, externalSettings, providerPause, readProviderState } from "#agents/external-providers";

/**
 * Lo que el registro de runs dice de una unit (N1, 21.5.0), tenga o no
 * `needs_external`: hasta 21.4.0 `next` sólo veía el run de una unit que lo
 * declaraba, y uno lanzado con `--task-file` para otra no existía para él (#99).
 * Va antes que `externalNeedStep`, que sólo decide el run que falta:
 *
 * - `running`: un run de la unit sigue vivo (su latido lo dice); la unit espera
 *   en vez de delegarse, con el paso que espera su final leyendo el registro.
 * - `review`: el último run terminado no entregó su informe a la sesión; leerlo
 *   es el paso antes de delegar su rol, y lo entrega.
 *
 * null si el registro no pide nada. No arranca nada ni mira procesos.
 */
export async function unitRunsStep(root, { item }) {
  const runs = await listExternalRuns(root, { unit: item.id }, { includeArchived: false });
  const live = runs.find((run) => run.status === "RUNNING");
  if (live) {
    const name = EXTERNAL_AGENTS[live.provider]?.name ?? live.provider;
    return { state: "running", provider: live.provider, run: live.run_id, since: live.started_at, why: t`${item.id} espera el run ${live.run_id} de ${name}, que sigue vivo`,
      step: { do: t`Esperar el run externo de ${item.id}`, command: `nilo external:status --run ${live.run_id} --wait`,
        why: t(p`el run ${live.run_id} sigue vivo (latido ${live.heartbeat_at ?? live.started_at}): su final lo escribe su supervisor en el registro; `,
          "no lo compruebes por la tabla de procesos") } };
  }
  const pending = runs.filter(undelivered).at(-1);
  if (!pending) return null;
  const name = EXTERNAL_AGENTS[pending.provider]?.name ?? pending.provider;
  return { state: "review", provider: pending.provider, run: pending.run_id,
    why: t`el run ${pending.run_id} de ${name} terminó ${pending.status} y su informe no llegó a la sesión`,
    step: { do: t`Revisar el run de ${name} que terminó para ${item.id}`, command: `nilo external:status --run ${pending.run_id}`,
      why: t`el run ${pending.run_id} terminó ${pending.status} y nadie leyó su informe: léelo antes de delegar el rol de ${item.id}; al leerlo queda entregado` } };
}

/**
 * Lo que `next` hace con una unit que necesita otro proveedor (W2 y K4,
 * 21.3.0): una sola regla, `externalNeedStep`, para que el cuándo y el qué
 * hacer con un corte no dependan de la memoria del orchestrator.
 *
 * Sólo mira una unit `READY` cuyo `needs_external` no cubre el proveedor de la
 * sesión y que no tiene todavía un run completado: antes de delegar su rol, el
 * insumo. No arranca ninguna CLI (`next` corre en cada turno): lee los runs de
 * la unit, el gate de su initiative y el estado de cada proveedor (su pausa y
 * si la última detección no lo encontró). Devuelve null si la unit sigue por
 * su camino normal, o uno de estos estados, en este orden:
 *
 * 1. (null) hay un run completado: se delega el rol con el insumo. Un run vivo
 *    o sin entregar lo decide antes `unitRunsStep`.
 * 2. `resume`: el último run se cortó a medio trabajo, guardó la sesión del
 *    proveedor y ese proveedor está disponible: `external:run --resume`.
 *    `run`: el proveedor que toca está disponible; se lanza (de nuevo, si el
 *    anterior falló o no guardó sesión, con sus borradores en la tarea).
 *    `consent`: su permiso espera al propietario; la unit queda retenida por esa
 *    pregunta y el resto del flujo sigue.
 * 3. `alternative`: el que toca está en pausa, sin permiso o ausente, y otro
 *    proveedor con la capacidad no lo está: se le encarga (pide su permiso si
 *    falta).
 * 4. `wait`: sin alternativa y `required`: sólo esa unit espera, con el motivo y
 *    la hora a la que vuelve el proveedor; al vencer la pausa, la regla vuelve a
 *    dar `resume` o `run`.
 * 5. `without`: sin alternativa y no `required`: el rol sigue sin el insumo y
 *    Nilo registra la decisión en la unit, para que la auditoría la vea.
 * 6. Con el tope de intentos de la unit (`external.max_attempts`, las
 *    reanudaciones incluidas) se trata como sin alternativa: nunca un bucle.
 */
export async function externalNeedStep(root, { item, initiative, sessionProvider = null, sessionId = null, now = Date.now() }) {
  const need = item.needs_external;
  if (!need || item.status !== "READY" || providerHas(sessionProvider, need.capability)) return null;
  const runs = await listExternalRuns(root, { unit: item.id }, { includeArchived: false });
  if (runs.some((run) => run.status === "COMPLETED")) return null;
  const session = sessionId ?? "SESSION";
  const { max_attempts: cap } = await externalSettings(root);
  if (runs.length >= cap) {
    return withoutAlternative(root, item, need, session, t`${item.id} ya lleva ${runs.length} intentos externos (el tope es ${cap}, external.max_attempts) y ninguno completó`);
  }
  const gate = await readHumanGate(root, initiative);
  const availability = new Map();
  for (const provider of providersWith(need.capability).filter((entry) => entry !== sessionProvider)) {
    availability.set(provider, await providerAvailability(root, gate, provider, capabilityAccess(need.capability), now));
  }
  const last = runs.at(-1) ?? null;
  // El que toca: el del último intento, si lo hubo; si no, el primero del catálogo que no esté descartado.
  const preferred = last && availability.has(last.provider) ? last.provider
    : [...availability.keys()].find((provider) => !UNUSABLE.has(availability.get(provider).state)) ?? [...availability.keys()][0] ?? null;
  const chosen = preferred ? { provider: preferred, ...availability.get(preferred) } : null;
  if (chosen && !UNUSABLE.has(chosen.state)) return usableStep(item, need, session, initiative, chosen, last);
  const alternative = [...availability].find(([provider, entry]) => provider !== preferred && !UNUSABLE.has(entry.state));
  if (alternative) {
    const step = usableStep(item, need, session, initiative, { provider: alternative[0], ...alternative[1] }, null);
    return { ...step, state: step.state === "consent" ? "consent" : "alternative",
      why: t`${chosen ? `${EXTERNAL_AGENTS[chosen.provider].name} ${chosen.why}` : t("ninguno lo tenía")}; ${EXTERNAL_AGENTS[alternative[0]].name} también tiene ${need.capability}` };
  }
  const reasons = [...availability].map(([provider, entry]) => `${EXTERNAL_AGENTS[provider].name} ${entry.why}`).join("; ") || t("ningún proveedor la tiene");
  const pause = chosen?.pause ?? null;
  return withoutAlternative(root, item, need, session, t`${item.id} necesita ${need.capability} y nadie puede dársela ahora: ${reasons}`, pause);
}

/** Lo que descarta a un proveedor para esta unit. */
const UNUSABLE = new Set(["denied", "paused", "missing"]);

/**
 * Si un proveedor puede encargarse ahora, sin arrancar su CLI: su permiso en la
 * initiative, su pausa y lo que vio la última detección (si estaba y si su
 * aislamiento arrancaba; sin él, la autorización de correr sin aislamiento, K5).
 */
async function providerAvailability(root, gate, provider, access, now) {
  const verdict = externalConsentVerdict(gate, provider);
  if (verdict.state === "denied") return { state: "denied", why: t`no tiene permiso en esta initiative (${verdict.question.id})` };
  const pause = await providerPause(root, provider, { now });
  if (pause) return { state: "paused", pause, why: t`está en pausa: ${describePause(EXTERNAL_AGENTS[provider], pause)}` };
  const { missing, confinement, confinement_cause: cause } = await readProviderState(root, provider);
  if (missing) return { state: "missing", why: t`no estaba instalado la última vez (${missing.reason})` };
  const agent = EXTERNAL_AGENTS[provider];
  const sandboxDown = agent.access[access].confinement === "enforced" && confinement?.[access] && confinement[access] !== "enforced";
  const unconfined = sandboxDown ? unconfinedConsentVerdict(gate, provider) : null;
  // Sin aislamiento no se usa; con él arreglado y observado, sí (#98): la denegación espera a ese arreglo.
  if (sandboxDown && (!agent.unconfined || unconfined.state === "denied")) {
    return { state: "denied", why: t`su aislamiento no arranca en esta máquina y ${agent.unconfined ? t`el propietario no autorizó correr sin él (${unconfined.question.id})` : t("no puede correr sin él")}: `
      + awaitingFix(cause?.profile_file) };
  }
  const pending = [...(unconfined?.state === "pending" ? unconfined.pending : []), ...(verdict.state === "pending" ? verdict.pending : [])];
  if (pending.length) return { state: "consent", questions: pending.map((question) => question.id), why: t("espera el permiso del propietario") };
  if (unconfined?.state === "missing") return { state: "ask", why: t("su aislamiento no arranca: external:run pedirá correr sin él") };
  return { state: verdict.state === "granted" ? "ready" : "ask", why: verdict.state === "granted" ? t("está disponible") : t("no tiene el permiso pedido todavía") };
}

/** El paso con un proveedor disponible: reanudar el run cortado, lanzar uno nuevo o esperar su permiso. */
function usableStep(item, need, session, initiative, chosen, last) {
  const name = EXTERNAL_AGENTS[chosen.provider].name;
  if (chosen.state === "consent") {
    return { state: "consent", provider: chosen.provider, questions: chosen.questions,
      why: t`${item.id} necesita ${need.capability} de ${name} y su permiso (${chosen.questions.join(", ")}) espera al propietario` };
  }
  const cut = last && last.provider === chosen.provider && CUT_ENDINGS.includes(last.status) && last.provider_session && EXTERNAL_AGENTS[last.provider].resume;
  if (cut) {
    return { state: "resume", provider: chosen.provider,
      step: { do: t`Reanudar el run de ${name} que ${item.id} dejó a medias`,
        command: `nilo external:run --session-id ${session} --resume ${last.run_id}`,
        why: t`el run ${last.run_id} terminó ${last.status} con la sesión de ${name} guardada: se continúa esa sesión, que escribe en el mismo out/ ` } };
  }
  const again = last ? t` (el run ${last.run_id} terminó ${last.status}${either(last.provider_session, "", " sin sesión que reanudar")}: se lanza de nuevo con sus borradores en la tarea)` : "";
  return { state: "run", provider: chosen.provider,
    step: { do: t`Encargar a ${name} lo que ${item.id} necesita antes de delegar su rol`,
      command: `nilo external:run --session-id ${session} --id ${item.id} --provider ${chosen.provider}`,
      why: t(p`${item.id} declara needs_external (${need.capability}: ${need.purpose}) y tu proveedor no la tiene${again}. Sin --task, la tarea es ese propósito; `,
        "el run queda ligado a la unit y el brief de su rol trae lo que produzca")
        } };
}

/**
 * Sin nadie que pueda darle el insumo: si lo necesita (`required`), sólo esa
 * unit espera; si no, sigue sin él y la decisión queda en la unit.
 */
async function withoutAlternative(root, item, need, session, why, pause = null) {
  if (!need.required) return { state: "without", why: t`${why}; no la declaró required: el rol sigue sin el insumo y Nilo lo registra en la unit`, record: why };
  const until = pause?.until ? t` Vuelve hacia ${pause.until}: entonces next propone reanudar.` : "";
  return { state: "wait", why: `${why}.${until}`,
    step: { do: t`Decidir cómo sigue ${item.id} sin el insumo de otro proveedor`,
      command: `nilo work:update --id ${item.id} --from PATH --reason TEXT --session-id ${session}`,
      why: t`${why}; sólo ${item.id} espera.${until} Es lo único que queda: PATH quita needs_external o lo deja required:false para que el rol siga sin el insumo` } };
}

/**
 * La decisión de Nilo de seguir sin el insumo (rama 5): una entrada en las
 * `decisions` de la unit, con la capacidad que faltó y los runs que lo
 * intentaron, una sola vez por capacidad. La auditoría la lee como cualquier
 * otra decisión.
 */
export async function recordProceedingWithout(root, unitId, reason) {
  const { item } = await getWorkItem(root, unitId);
  const capability = item.needs_external?.capability;
  if (!capability || (item.decisions ?? []).some((entry) => entry.external?.capability === capability)) return null;
  const runs = (await listExternalRuns(root, { unit: unitId }, { includeArchived: false })).map((run) => ({ run: run.run_id, provider: run.provider, status: run.status }));
  const decision = { role: "nilo", agent_id: "nilo", decided_at: new Date().toISOString(),
    decision: t`Sigue sin el insumo externo (${capability}): ${reason}`, external: { capability, runs } };
  await updateWorkItem(root, unitId, { decisions: [...(item.decisions ?? []), decision] }, null, { event: "external-without", actor: "nilo" });
  return decision;
}

/**
 * Lo que los runs completados ligados a la unit le dan a su rol: el run, su
 * proveedor y lo producido. Lo lleva el paso que lo delega y el brief.
 */
export async function externalInput(root, unitId) {
  const runs = (await listExternalRuns(root, { unit: unitId }, { includeArchived: false })).filter((run) => run.status === "COMPLETED");
  return runs.map((run) => ({ run: run.run_id, provider: run.provider, capability: run.capability ?? null, produced: run.produced ?? [],
    last_message: run.last_message_file ?? `.Nilo/runtime/external/${run.run_id}/stdout.log` }));
}
