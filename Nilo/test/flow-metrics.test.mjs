import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { resolveProject } from "#core/paths";
import { agentPaths } from "#agents/delegation-store";
import { newUnattendedId, writeUnattended } from "#autonomy/unattended-store";
import { codeRunPath } from "#execution/code-run";
import { flowMetrics } from "#runtime/flow-metrics";
import { readStages, recordStage } from "#runtime/timing-ledger";
import { recordUsage } from "#runtime/usage-ledger";
import { getWorkItem, updateWorkItem } from "#work/work-items";
import { CODE_UNIT } from "./support/code-cycle.mjs";
import { FIXTURE_EXECUTION_PROFILE, addAuthorizedWorkItem, updateAuthorizedUnit } from "./support/planning.mjs";

/**
 * ME1: `nilo metrics:flow` cruza los registros que ya existen y da cada medida
 * con su fuente; lo que no se registró dice «sin medir», nunca cero.
 */

process.env.NILO_HOME = join(tmpdir(), `nilo-home-flow-metrics-${process.pid}`);
const CLI = fileURLToPath(new URL("../src/cli/cli.mjs", import.meta.url));

async function proyecto(t) {
  const parent = await mkdtemp(join(tmpdir(), "nilo-flow-metrics-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const created = join(parent, "flujo");
  await mkdir(created, { recursive: true });
  await applyInstallPlan(await buildInstallPlan({ project: created, name: "Flujo" }));
  const root = await resolveProject(created);
  const git = (...args) => execFileSync("git", args, { cwd: root, stdio: ["ignore", "pipe", "pipe"] });
  git("init"); git("config", "user.email", "f@e.invalid"); git("config", "user.name", "F"); git("add", "."); git("commit", "-m", "base");
  return root;
}

const general = (root, id) => addAuthorizedWorkItem({ project: root, id, goal: `Unit ${id} medida por el informe`, risk: "low",
  readSet: ["docs/**"], writeSet: ["docs/**"], acceptance: ["ok"], tests: ["node --version"] });

const escribir = async (path, value) => { await mkdir(dirname(path), { recursive: true }); await writeFile(path, JSON.stringify(value)); };

test("ME1: sin registros cada medida dice «sin medir» con su motivo; los recuentos de reservas son cero", async (t) => {
  const root = await proyecto(t);
  const { measures } = await flowMetrics({ project: root });
  for (const name of ["tokens_per_done_unit", "tokens_per_subagent", "units_per_wake", "preexisting_failures", "plan_signals", "orchestrator_turns_per_done_unit", "next_per_turn"]) {
    assert.equal(measures[name].value, null, name);
    assert.match(measures[name].unmeasured, /^sin medir: /, name);
    assert.ok(measures[name].source, `${name} dice su fuente`);
  }
  assert.deepEqual([measures.expired_claims.value, measures.stopped_delegations.value], [0, 0]);
});

test("ME1: con registros conocidos cada medida sale exacta, y los filtros por fecha e initiative la acotan", async (t) => {
  const root = await proyecto(t);
  const [a, b, c] = [(await general(root, "UNIT-A")).id, (await general(root, "UNIT-B")).id, (await general(root, "UNIT-C")).id];
  for (const id of [a, b]) await updateWorkItem(root, id, { status: "DONE" });
  const ahora = Date.now();
  const at = (offset = 0) => new Date(ahora + offset).toISOString();

  // Consumo: dos subagentes, uno por unit terminada, y la sesión del orchestrator con 8 turnos.
  await recordUsage(root, { source: "subagent", provider: "claude", agent_id: "dev-a", role: "developer", unit: a, initiative: "fixture", tokens: { input: 100, output: 50 } });
  await recordUsage(root, { source: "subagent", provider: "claude", agent_id: "aud-b", role: "auditor", unit: b, initiative: "fixture", tokens: { input: 300, output: 0 } });
  await recordUsage(root, { source: "session", provider: "claude", session_id: "S-ORQ", role: "orchestrator", tokens: { input: 1, output: 1 }, turns: 8 });

  // Dos despertares: uno lanzó A y C y se quedó sin cupo; el otro no lanzó nada.
  const [w1, w2] = [newUnattendedId(), newUnattendedId()];
  await writeUnattended(root, { session_id: w1, wake_id: "wake-a-aaaaaa", motive: "work", status: "EXHAUSTED", started_at: at(), step: { initiative: "fixture" } });
  await writeUnattended(root, { session_id: w2, wake_id: "wake-b-bbbbbb", motive: "work", status: "COMPLETED", started_at: at(), step: { initiative: "fixture" } });
  const { sessions, delegations } = agentPaths(root);
  await escribir(join(sessions, "S-W1.json"), { session_id: "S-W1", unattended: w1 });
  await escribir(join(delegations, "D-1.json"), { delegation_id: "D-1", session_id: "S-W1", work_item_id: a, to_role: "developer", status: "COMPLETED" });
  // La de C se paró sin entregar: su agente terminó y la delegación sigue despachada (CL1).
  await escribir(join(delegations, "D-2.json"), { delegation_id: "D-2", session_id: "S-W1", work_item_id: c, to_role: "developer", status: "DISPATCHED", agent_ended_at: at() });

  // Cuatro auditorías: tres aceptaciones fallidas, dos comparadas con la base y una de ellas previa.
  const auditoria = (exit, status) => ({ audit: { recorded_at: at(), commands: [{ exit_code: exit }], ...(status ? { acceptance_comparison: { status } } : {}) } });
  await escribir(codeRunPath(root, a), { unit_id: a, round: 4, rounds: [auditoria(1, "PREEXISTENTE"), auditoria(1, "CAUSADO"), auditoria(0), auditoria(1)], debug_rounds: [] });

  // Dos llamadas a next y un claim vencido.
  await recordStage(root, { id: "next:1", kind: "coordination", source: "next", stage: "turno", started_at: at(), ended_at: at(2000), bytes: 1000 });
  await recordStage(root, { id: "next:2", kind: "coordination", source: "next", stage: "turno", started_at: at(), ended_at: at(4000), bytes: 3000 });
  await recordStage(root, { id: `claim:x:${c}`, kind: "claim", source: "claim", unit: c, started_at: at(-60_000), ended_at: at(), outcome: "EXPIRED" });

  const { measures } = await flowMetrics({ project: root });
  assert.deepEqual([measures.tokens_per_done_unit.value, measures.tokens_per_done_unit.done_units], [225, 2]);
  assert.deepEqual([measures.tokens_per_subagent.value, measures.tokens_per_subagent.by_role], [225, { auditor: 300, developer: 150 }]);
  assert.deepEqual([measures.units_per_wake.value, measures.units_per_wake.wakes, measures.units_per_wake.units_launched, measures.units_per_wake.exhausted], [1, 2, 2, 1]);
  assert.deepEqual([measures.preexisting_failures.value, measures.preexisting_failures.acceptance_failures, measures.preexisting_failures.compared,
    measures.preexisting_failures.not_compared], [50, 3, 2, 1]);
  assert.equal(measures.orchestrator_turns_per_done_unit.value, 4, "8 turnos entre 2 units terminadas");
  assert.deepEqual([measures.next_per_turn.value, measures.next_per_turn.seconds, measures.next_per_turn.calls, measures.next_per_turn.max_bytes], [2000, 3, 2, 3000]);
  assert.deepEqual([measures.expired_claims.value, measures.stopped_delegations.value, measures.stopped_delegations.delegations], [1, 1, ["D-2"]]);

  // Un periodo anterior a todo: nada medible en él.
  const pasado = await flowMetrics({ project: root, until: "2000-01-01T00:00:00.000Z" });
  assert.equal(pasado.measures.tokens_per_done_unit.value, null);
  assert.match(pasado.measures.tokens_per_done_unit.unmeasured, /ninguna unit terminó en el periodo/);
  assert.deepEqual([pasado.measures.next_per_turn.value, pasado.measures.units_per_wake.value, pasado.measures.expired_claims.value], [null, null, 0]);
  // Otra initiative: no es suyo nada de lo registrado.
  const otra = (await flowMetrics({ project: root, initiative: "otra" })).measures;
  assert.deepEqual([otra.tokens_per_done_unit.value, otra.tokens_per_subagent.value, otra.units_per_wake.value, otra.preexisting_failures.value,
    otra.expired_claims.value, otra.stopped_delegations.value], [null, null, null, null, 0, 0]);
  assert.match(otra.orchestrator_turns_per_done_unit.unmeasured, /ninguna unit terminó/);
  await assert.rejects(flowMetrics({ project: root, since: "ayer" }), /METRICS-FLOW-FILTER: --since debe ser una fecha ISO/);
});

test("ME1: la unit guarda las señales con que se registró y el informe ve si se corrigieron después", async (t) => {
  const root = await proyecto(t);
  // Como en PL1: dos units de código con la misma aceptación y write-sets disjuntos, en el bloque de desarrollo.
  const codigo = async (id, writeSet) => {
    const tree = await readFile(join(root, ".Nilo", "work", "queue", "fixture", "initiative.json"), "utf8").then(JSON.parse, () => null);
    const phase = tree?.phases.find((entry) => entry.kind === "desarrollo");
    const where = phase ? { initiativeId: "fixture", phase: phase.id, block: phase.blocks[0].id }
      : { initiativeId: "fixture", phaseTitle: "Construcción", phaseKind: "desarrollo", blockTitle: "Construcción", blockScope: ["src/**"] };
    return addAuthorizedWorkItem({ project: root, id, ...where, goal: `Unit ${id} que trabaja ${writeSet.join(", ")}`, kind: "code", risk: "medium",
      readSet: writeSet, writeSet, acceptance: ["La suite termina en verde"], tests: ["npm test"], assignedRole: "developer", executionProfile: FIXTURE_EXECUTION_PROFILE,
      codeUnit: { ...CODE_UNIT, id, scope: { ...CODE_UNIT.scope, read_paths: writeSet, write_paths: writeSet, max_files_changed: 10 },
        acceptance: { ...CODE_UNIT.acceptance, test_command: "npm test" } } });
  };
  const a = await codigo("UNIT-A", ["src/a/**"]);
  assert.equal((await getWorkItem(root, a.id)).item.plan_signals, undefined, "registrada sola, sin señales");
  const b = await codigo("UNIT-B", ["src/b/**"]);
  assert.deepEqual((await getWorkItem(root, b.id)).item.plan_signals, ["acceptance-collision"]);

  let signals = (await flowMetrics({ project: root })).measures.plan_signals;
  assert.deepEqual([signals.value, signals.registered_units, signals.by_signal["acceptance-collision"]],
    [1, 2, { registered: 1, corrected: 0, pending: 1, closed: 0 }]);
  // Ordenadas, ya no se juzgan a la vez: la señal desaparece y la constancia del registro se queda.
  await updateAuthorizedUnit({ project: root, id: b.id, spec: { depends_on: [a.id] }, reason: "B espera a A: comparten la suite del proyecto" });
  assert.deepEqual((await getWorkItem(root, b.id)).item.plan_signals, ["acceptance-collision"]);
  signals = (await flowMetrics({ project: root })).measures.plan_signals;
  assert.deepEqual(signals.by_signal["acceptance-collision"], { registered: 1, corrected: 1, pending: 0, closed: 0 });
});

test("ME1: cada llamada a nilo next deja en el registro de tiempos lo que tardó y los bytes que devolvió; una sección aparte no", async (t) => {
  const root = await proyecto(t);
  const salida = execFileSync(process.execPath, [CLI, "next", "--project", root], { encoding: "utf8", env: { ...process.env, NILO_AGENT: "1" } });
  execFileSync(process.execPath, [CLI, "next", "--project", root, "--detail", "blocks"], { encoding: "utf8", env: { ...process.env, NILO_AGENT: "1" } });
  const turnos = await readStages(root, { source: "next", stage: "turno" });
  assert.equal(turnos.length, 1);
  assert.equal(turnos[0].bytes, Buffer.byteLength(salida.replace(/\r?\n$/, ""), "utf8"));
  assert.ok(Number.isFinite(turnos[0].duration_ms));
  const informe = JSON.parse(execFileSync(process.execPath, [CLI, "metrics:flow", "--project", root], { encoding: "utf8" }));
  assert.equal(informe.measures.next_per_turn.calls, 1);
});
