import { join } from "node:path";
import { exists, harnessPaths, resolveProject } from "#core/paths";
import { agentPaths, listDelegations } from "#agents/delegation-store";
import { either, t } from "#core/texts";
import { codeRunPath, findCodeRun } from "#execution/code-run";
import { STABILIZE_EVENT } from "#execution/run-events";
import { readRuns, runsPath } from "#knowledge/exploration-runs";
import { blockRecordPath, readBlockRecord, recordedBlocks } from "#work/block-record";
import { PROJECT_GATE, humanGatePath, readHumanGate } from "#work/human-gate";
import { WORK_STORE, readJournalEntries } from "#work/store-journal";
import { archivedUnitLocations, unitLocations } from "#work/unit-storage";
import { initiativeTrees } from "#work/work-plan";

/**
 * Lo que pasó en el proyecto, de lo más reciente a lo más antiguo (M2, 18.1.0):
 * una sola línea de tiempo con un mismo esquema de evento,
 * `{ at, kind, actor, ref, title, source, effect }`, sacada de los registros que ya
 * guardan cada momento:
 * - el diario del almacén, sólo para lo que hace el planner (planificar,
 *   replanificar, retirar, archivar): el resto de sus escrituras son el reflejo
 *   de un run, un claim o una auditoría, que se cuentan desde su registro;
 * - las transiciones de cada code-run;
 * - cada delegación, al lanzarse y al cerrarse;
 * - cada auditoría, diagnóstico y despliegue del registro de su bloque;
 * - cada pregunta del Human-Gate, al abrirse y al responderse;
 * - cada corrida de exploración en sus hitos.
 *
 * `title` es una frase corta en palabras de todos los días; `source` es el
 * fichero de `.Nilo/` que lo guarda, para ver la fuente.
 *
 * `effect` (T1, 22.3.0) es lo que el evento cambió, `{ ref, field, from, to }`,
 * puesto por la fuente dueña de ese registro y nunca deducido de `title`: qué
 * cosa (`ref`), qué campo y de qué valor a cuál. `from` es `null` cuando antes
 * no existía. La máquina del tiempo de la vista lo deshace hacia atrás.
 */

export const ACTIVITY_KINDS = Object.freeze(["plan", "run", "delegation", "audit", "diagnosis", "deploy", "live", "question", "answer", "exploration"]);

const PLANNER_EVENTS = Object.freeze({
  "work-add": t("Se planificó"),
  "work-plan-write": t("Se escribió el plan de"),
  "work-update": t("Se replanificó"),
  "work-remove": t("Se retiró"),
  "work-archive": t("Se archivó"),
});

export const RUN_TITLES = Object.freeze({
  PENDING: (unit) => t`Se abrió el ciclo de código de ${unit}`,
  DEVELOPING: (unit, round) => t`El developer trabaja en ${unit} (ronda ${round})`,
  AUDITING: (unit) => t`${unit} entregada: espera al auditor`,
  COMPLETED: (unit) => t`${unit} pasó la auditoría`,
  ESCALATED: (unit) => t`${unit} escaló al debugger`,
  DEBUGGING: (unit) => t`El debugger investiga ${unit}`,
  FAILED: (unit) => t`${unit} espera una decisión`,
});

/** Cada resultado es una frase entera: por trozos, «a» y «el bloque» quedaban en «a el bloque» y cada idioma los ordena a su modo. */
const VERDICTS = Object.freeze({
  PASS: (who, what) => t`${who} dio por bueno ${what}`,
  FAIL: (who, what) => t`${who} pidió corregir ${what}`,
  BLOCKED: (who, what) => t`${who} no pudo juzgar ${what}`,
});
/** Qué juzgó: parte de un bloque que sigue en marcha (VF2, 1.7.0) o el bloque. */
const judgedPart = (entry) => (entry.joint === false && entry.units?.length ? t`${entry.units.map((unit) => unit.unit).join(", ")} del bloque` : t("el bloque"));

/** Los campos que cambia cada fuente, para quien reproduce los efectos. */
export const EFFECT_FIELDS = Object.freeze({
  plan: ["planned", "plan", "removed", "archived"],
  run: ["code_run.state"],
  delegation: ["status"],
  audit: ["audit.verdict"],
  diagnosis: ["diagnosis.culprit"],
  deploy: ["deploy"],
  live: ["live"],
  question: ["status"],
  answer: ["status"],
  exploration: ["stage"],
});

const effectOf = (ref, field, from, to) => ({ ref, field, from: from ?? null, to: to ?? null });

const event = (at, kind, actor, ref, title, source, effect) => ({ at, kind, actor: actor ?? null, ref: ref ?? null, title, source, effect });

/** Lo que cambia cada escritura del planner: existir, su contenido (por su sha256), estar retirada o archivada. */
const PLANNER_EFFECTS = Object.freeze({
  "work-add": () => ["planned", false, true],
  "work-plan-write": (previous, sha) => ["plan", previous, sha],
  "work-update": (previous, sha) => ["plan", previous, sha],
  "work-remove": () => ["removed", false, true],
  "work-archive": () => ["archived", false, true],
});

/** La ruta de un fichero relativa al proyecto, con `/`: lo que abre «ver la fuente». */
const shown = (root, path) => path.slice(root.length + 1).replaceAll("\\", "/");

/** Las escrituras del planner: la unit por su fichero, y el árbol por su initiative. */
async function plannerEvents(root, since) {
  const locations = [...(await unitLocations(root)).values(), ...(await archivedUnitLocations(root)).values()];
  const byFile = new Map(locations.map((entry) => [`${entry.initiative_id}/${entry.file}`, entry]));
  const work = harnessPaths(root).work;
  const events = [];
  // Mover un fichero (archivar) deja dos entradas, la de llegada y la de salida: es un solo momento.
  const seen = new Set();
  // El contenido anterior de cada fichero, por su sha256 en el diario: el `from` de un replanificar.
  const lastSha = new Map();
  for (const entry of await readJournalEntries(root, { since })) {
    const previousSha = lastSha.get(entry.path) ?? null;
    if (entry.sha256) lastSha.set(entry.path, entry.sha256);
    if (!PLANNER_EVENTS[entry.event]) continue;
    const [, initiative, , file] = entry.path.split("/");
    const unit = file ? byFile.get(`${initiative}/${file}`) : null;
    const ref = file ? unit?.item.id ?? file.replace(/\.json$/, "") : initiative;
    const key = `${entry.event}|${file ? "unit" : "initiative"}|${ref}|${String(entry.at).slice(0, 19)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    // La fuente es donde está ahora (una unit o un árbol se archivan); si ya no está, el diario que lo registró.
    const candidates = file ? [unit?.path] : ["queue", "history"].map((area) => join(work, area, initiative, "initiative.json"));
    let source = join(work, "journal", `${WORK_STORE.journalOf(entry.path)}.jsonl`);
    for (const candidate of candidates.filter(Boolean)) if (await exists(candidate)) { source = candidate; break; }
    events.push(event(entry.at, "plan", entry.actor, ref, `${PLANNER_EVENTS[entry.event]} ${file ? t`la unit ${ref}` : t`la initiative ${initiative}`}`,
      shown(root, source), effectOf(ref, ...PLANNER_EFFECTS[entry.event](previousSha, entry.sha256))));
  }
  return events;
}

async function runEvents(root, units) {
  const events = [];
  for (const id of units) {
    const run = await findCodeRun(root, id);
    // La ronda de cada transición: empieza en 1 y un FAIL que vuelve al developer abre la siguiente.
    let round = 0;
    for (const transition of run?.transitions ?? []) {
      if (transition.event === "start" || transition.event === STABILIZE_EVENT || (transition.event === "audit-fail" && transition.to === "DEVELOPING")) round += 1;
      const title = RUN_TITLES[transition.to](id, round);
      events.push(event(transition.at, "run", transition.actor, id, title, shown(root, codeRunPath(root, id)),
        effectOf(id, "code_run.state", transition.from, transition.to)));
    }
  }
  return events;
}

async function delegationEvents(root) {
  const events = [];
  for (const delegation of await listDelegations(root)) {
    const target = delegation.work_item_id ?? delegation.block ?? delegation.planning_context ?? t("el proyecto");
    const source = shown(root, join(agentPaths(root).delegations, `${delegation.delegation_id}.json`));
    if (delegation.dispatched_at) {
      events.push(event(delegation.dispatched_at, "delegation", delegation.agent_id, target, t`Se delegó ${target} al ${delegation.to_role}`, source,
        effectOf(delegation.delegation_id, "status", delegation.prepared_at ? "PREPARED" : null, "DISPATCHED")));
    }
    if (delegation.completed_at) {
      const how = delegation.status === "COMPLETED" ? t("terminó") : delegation.status === "BLOCKED" ? t("se bloqueó en") : t("falló en");
      events.push(event(delegation.completed_at, "delegation", delegation.agent_id, target, t`El ${delegation.to_role} ${how} ${target}`, source,
        effectOf(delegation.delegation_id, "status", delegation.dispatched_at ? "DISPATCHED" : delegation.prepared_at ? "PREPARED" : null, delegation.status)));
    }
  }
  return events;
}

async function blockEvents(root) {
  const events = [];
  for (const ref of await recordedBlocks(root)) {
    const source = shown(root, blockRecordPath(root, ref));
    // Cada registro guarda sus entradas en orden: el valor anterior de cada campo es el de la entrada previa de su tipo.
    const last = { audit: null, diagnosis: null, deploy: null, live: null };
    for (const entry of (await readBlockRecord(root, ref)).entries) {
      if (entry.kind === "audit") {
        events.push(event(entry.at, "audit", entry.auditor, ref, VERDICTS[entry.verdict](entry.judged_by === "acceptance" ? t("La aceptación") : t("El auditor"), `${judgedPart(entry)} ${ref}`), source,
          effectOf(ref, "audit.verdict", last.audit, entry.verdict)));
        last.audit = entry.verdict;
      } else if (entry.kind === "diagnosis") {
        events.push(event(entry.at, "diagnosis", entry.agent_id, ref, t`El debugger señaló a ${entry.culprit} en el bloque ${ref}`, source,
          effectOf(ref, "diagnosis.culprit", last.diagnosis, entry.culprit)));
        last.diagnosis = entry.culprit;
      } else if (entry.kind === "deploy") {
        const outcome = entry.passed ? "DEPLOYED" : "FAILED";
        events.push(event(entry.at, "deploy", null, ref, t`${either(entry.passed, "Desplegado", "Falló el despliegue de")} el bloque ${ref}`, source,
          effectOf(ref, "deploy", last.deploy, outcome)));
        last.deploy = outcome;
      } else if (entry.kind === "live") {
        const outcome = entry.passed ? "PASS" : "FAIL";
        events.push(event(entry.at, "live", null, ref, t`${either(entry.passed, "Funciona de verdad", "No pasó la prueba real")} lo publicado del bloque ${ref}`, source,
          effectOf(ref, "live", last.live, outcome)));
        last.live = outcome;
      }
    }
  }
  return events;
}

async function gateEvents(root, initiatives) {
  const events = [];
  for (const id of [PROJECT_GATE, ...initiatives]) {
    const gate = await readHumanGate(root, id);
    const source = shown(root, humanGatePath(root, id));
    for (const question of gate?.questions ?? []) {
      // La pregunta es `gate/id`: el mismo id se repite en gates distintos.
      const ref = `${id}/${question.id}`;
      if (question.opened_at) {
        events.push(event(question.opened_at, "question", question.opened_by?.agent_id, id, t`Pregunta al propietario: ${question.header}`, source,
          effectOf(ref, "status", null, "PENDING")));
      }
      if (question.answer?.answered_at) {
        const choice = question.answer.choice?.other ?? [question.answer.choice].flat().join(", ");
        events.push(event(question.answer.answered_at, "answer", null, id, t`El propietario respondió ${question.header}: ${choice}`, source,
          effectOf(ref, "status", "PENDING", "ANSWERED")));
      }
    }
  }
  return events;
}

async function explorationEvents(root) {
  const source = shown(root, runsPath(root));
  return (await readRuns(root)).flatMap((run) => {
    // Los hitos de una corrida, en su orden: cada uno parte del anterior que ocurrió.
    const stages = [
      [run.started_at, "started", t("Empezó la exploración del proyecto"), source],
      [run.classified_at, "classified", t("Se clasificaron los hallazgos de la exploración"), source],
      [run.applied_at, "applied", t("Se aplicó la limpieza autorizada"), source],
      [run.report?.generated_at, "reported", t("Se escribió EXPLORACION.md"), "EXPLORACION.md"],
    ].filter(([at]) => at);
    return stages.map(([at, stage, title, file], index) => event(at, "exploration", null, run.id, title, file,
      effectOf(run.id, "stage", stages[index - 1]?.[1] ?? null, stage)));
  });
}

/** La línea de tiempo, de lo más reciente a lo más antiguo, desde `since` (ISO) y como mucho `limit`. */
export async function projectActivity(project = ".", { since = null, limit = 200 } = {}) {
  const root = await resolveProject(project);
  const { trees, items } = await initiativeTrees(root);
  const codeUnits = [...items.values()].filter((item) => item.kind === "code").map((item) => item.id);
  const all = (await Promise.all([plannerEvents(root, since), runEvents(root, codeUnits), delegationEvents(root), blockEvents(root),
    gateEvents(root, trees.map((tree) => tree.id)), explorationEvents(root)])).flat()
    .filter((entry) => entry.at && (!since || entry.at >= since));
  // Cada fuente da lo suyo en orden; en el mismo instante, lo que registró después va antes.
  const ordered = all.map((entry, index) => ({ entry, index }))
    .sort((left, right) => right.entry.at.localeCompare(left.entry.at) || right.index - left.index).map(({ entry }) => entry);
  return limit === null ? ordered : ordered.slice(0, limit);
}
