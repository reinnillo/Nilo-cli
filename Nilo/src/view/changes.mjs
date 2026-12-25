/**
 * Qué cambió del trabajo entre dos modelos de la vista (E1, 22.2.0).
 *
 * Hasta 22.1.0 el aviso en vivo sólo nombraba las secciones cuya huella cambió
 * y la página destellaba la sección entera: no sabía qué unit, run o delegación
 * cambió ni de qué estado a cuál, aunque el servidor tenía los dos modelos
 * delante. Aquí se comparan sus campos, no su texto: cada entidad del trabajo
 * con su clave estable y los campos que dicen su estado.
 *
 * Un cambio: `{ entity, id, label, field, from, to }`. `from: null` es que la
 * entidad aparece; `to: null`, que deja de estar (una pregunta respondida, un
 * subagente que terminó). Sin cambios, la lista está vacía.
 */

import { t } from "#core/texts";
export const CHANGE_ENTITIES = Object.freeze(["initiative", "phase", "block", "unit", "code_run", "delegation", "external_run", "question",
  "subagent", "deploy"]);

/** Las entidades de un modelo, por tipo: `Map(clave → { label, ...campos })`. */
function entities(view) {
  const out = Object.fromEntries(CHANGE_ENTITIES.map((entity) => [entity, new Map()]));
  for (const initiative of view?.work?.initiatives ?? []) {
    out.initiative.set(initiative.id, { label: initiative.title, status: initiative.status });
    for (const phase of initiative.phases ?? []) {
      out.phase.set(`${initiative.id}/${phase.id}`, { label: phase.title, status: phase.status });
      for (const block of phase.blocks ?? []) {
        out.block.set(block.ref, { label: block.title, status: block.status, audit: block.audit?.verdict ?? null });
        for (const unit of block.units ?? []) {
          out.unit.set(unit.ref, { label: unit.title, status: unit.status });
          if (unit.code_run) out.code_run.set(unit.ref, { label: unit.title, state: unit.code_run.state, round: unit.code_run.round });
        }
      }
    }
  }
  for (const delegation of view?.agents?.delegations ?? []) {
    out.delegation.set(delegation.id, { label: `${delegation.role} · ${delegation.unit ?? delegation.block ?? delegation.planning_context ?? t("el proyecto")}`,
      status: delegation.status });
  }
  for (const run of view?.agents?.external_runs ?? []) out.external_run.set(run.run, { label: `${run.provider} · ${run.unit ?? run.initiative ?? run.run}`, status: run.status });
  for (const initiative of view?.gate?.initiatives ?? []) {
    for (const question of initiative.questions ?? []) {
      out.question.set(`${initiative.initiative_id}/${question.id}`, { label: question.header ?? question.question ?? question.id, state: "OPEN" });
    }
  }
  for (const agent of view?.now?.live ?? []) {
    out.subagent.set(`${agent.session_id ?? ""}/${agent.agent_id}`, { label: agent.role ?? agent.agent_type ?? t("subagente"), state: agent.stale ? "STALE" : "LIVE" });
  }
  const deploy = view?.now?.signals?.deploy ?? null;
  if (deploy) out.deploy.set("deploy", { label: "despliegue", status: deploy });
  return out;
}

const fieldsOf = (value) => Object.keys(value).filter((field) => field !== "label");

/** Los cambios de estado del trabajo de `before` a `after`, en el orden de `CHANGE_ENTITIES`. */
export function workChanges(before, after) {
  const left = entities(before);
  const right = entities(after);
  const changes = [];
  for (const entity of CHANGE_ENTITIES) {
    const [previous, next] = [left[entity], right[entity]];
    for (const [id, value] of next) {
      const old = previous.get(id);
      if (!old) {
        const field = fieldsOf(value)[0];
        changes.push({ entity, id, label: value.label, field, from: null, to: value[field] });
        continue;
      }
      for (const field of fieldsOf(value)) {
        if (old[field] !== value[field]) changes.push({ entity, id, label: value.label, field, from: old[field] ?? null, to: value[field] ?? null });
      }
    }
    for (const [id, value] of previous) {
      if (next.has(id)) continue;
      const field = fieldsOf(value)[0];
      changes.push({ entity, id, label: value.label, field, from: value[field], to: null });
    }
  }
  return changes;
}
