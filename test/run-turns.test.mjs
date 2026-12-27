import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { readCodeRun, readCodeRunLog, recordDeveloperRound, startCodeRun, tryAcceptance, withRunLock } from "#execution/code-run";
import { harnessPaths } from "#core/paths";
import { withLock } from "#core/lock";
import { claimWorkItem, releaseClaim } from "#work/claims";
import { getWorkItem } from "#work/work-items";
import { updateWorkUnit } from "#work/work-update";
import { CODE_UNIT, PASS_CHECK, delegar, ejecuta, proyecto } from "./support/code-cycle.mjs";
import { addAuthorizedWorkItem, planningSession } from "./support/planning.mjs";

/** TU1 (1.8.2): cada unit espera su propio turno, y nadie espera el de otra. */

process.env.NILO_HOME = join(tmpdir(), `nilo-home-turns-${process.pid}`);

/** Un proyecto con `count` units de código, cada una con su carpeta, su run abierto y su developer. */
async function equipo(t, count) {
  const parent = await mkdtemp(join(tmpdir(), "nilo-turnos-"));
  t.after(() => rm(parent, { recursive: true, force: true, maxRetries: 5 }));
  const root = await proyecto(parent, "turnos");
  const units = [];
  for (let index = 0; index < count; index += 1) {
    const id = `UNIT-T${index}`; const area = `area${index}`;
    await addAuthorizedWorkItem({ project: root, id, goal: `Unit ${id} que trabaja ${area}`, kind: "code", readSet: [`${area}/**`], writeSet: [`${area}/**`],
      acceptance: [PASS_CHECK.check], tests: ["node --version"], assignedRole: "developer",
      codeUnit: { ...CODE_UNIT, id, scope: { ...CODE_UNIT.scope, read_paths: [`${area}/**`], write_paths: [`${area}/**`] } } });
    units.push({ id, area, owner: `dev-${index}` });
  }
  for (const unit of units) {
    await startCodeRun({ project: root, workItemId: unit.id });
    unit.claim = await claimWorkItem({ project: root, id: unit.id, owner: unit.owner, role: "developer", ttlSeconds: 900 });
    unit.delegation = await delegar(root, unit.owner, "developer", unit.id);
    const path = join(root, unit.area, "nuevo.mjs");
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, `export const valor = "${unit.id}";\n`);
  }
  return { root, units };
}

const actor = (root, unit) => ({ project: root, id: unit.id, agentId: unit.owner, claimId: unit.claim.claim_id, delegationId: unit.delegation });
const entrega = (root, unit) => recordDeveloperRound({ ...actor(root, unit), response: { summary: `Entrega de ${unit.id} con su parte`, files_changed: [], assumptions: [],
  direct_tests: [{ command: "node --version", exit_code: 0, stdout: "v", stderr: "" }] } });

/** Ocupa el turno de `id` hasta que se suelta. */
async function ocupar(root, id) {
  let soltar; let dentro;
  const ocupado = new Promise((resolve) => { dentro = resolve; });
  const espera = new Promise((resolve) => { soltar = resolve; });
  const fin = withRunLock(root, id, async () => { dentro(); await espera; });
  await ocupado;
  return async () => { soltar(); await fin; };
}

test("con una entrega lenta en una unit, otra prueba y entrega; la misma unit espera su turno", async (t) => {
  const { root, units: [lenta, otra] } = await equipo(t, 2);
  const soltar = await ocupar(root, lenta.id);
  let turno = false;
  const suya = entrega(root, lenta).then((run) => { turno = true; return run; });
  await tryAcceptance({ ...actor(root, otra), runCommand: ejecuta() });
  assert.equal((await entrega(root, otra)).state, "AUDITING");
  assert.equal(turno, false, "la que tiene el turno ocupado sigue esperando");
  assert.equal((await readCodeRun(root, lenta.id)).state, "DEVELOPING");
  await soltar();
  assert.equal((await suya).state, "AUDITING");
});

test("quien cambia el plan de una unit espera su turno sin retener el de las demás", async (t) => {
  const { root, units: [unit, otra] } = await equipo(t, 2);
  const sessionId = await planningSession(root);
  await releaseClaim({ project: root, id: unit.id, claimId: unit.claim.claim_id, owner: unit.owner });
  const soltar = await ocupar(root, unit.id);
  const cambio = updateWorkUnit({ project: root, id: unit.id, sessionId, reason: "El objetivo se dice con más claridad", spec: { goal: "La unit exporta su valor" } });
  await new Promise((resolve) => { setTimeout(resolve, 300); });
  // Con el turno de la unit ocupado, `control` sigue libre: nadie se queda esperando con él tomado.
  await withLock(harnessPaths(root).locks, "control", () => {}, { timeoutMs: 0 });
  assert.equal((await entrega(root, otra)).state, "AUDITING");
  await soltar();
  assert.equal((await cambio).status, "updated");
});

test("diez a la vez entregan todas y ningún registro pierde líneas", async (t) => {
  const { root, units } = await equipo(t, 10);
  const runs = await Promise.all(units.map((unit) => entrega(root, unit)));
  assert.deepEqual(runs.map((run) => run.state), units.map(() => "AUDITING"));
  for (const unit of units) {
    assert.deepEqual((await readCodeRunLog(root, unit.id)).map((entry) => entry.event), ["create", "start", "developer-round"]);
    const { item } = await getWorkItem(root, unit.id);
    assert.equal(item.status, "AWAITING_AUDIT");
    assert.deepEqual((await readCodeRun(root, unit.id)).rounds.at(-1).developer.diff.changed_paths, [`${unit.area}/nuevo.mjs`]);
  }
  const stages = (await readFile(join(harnessPaths(root).runtime, "metrics", "stages.jsonl"), "utf8")).trim().split("\n").map((line) => JSON.parse(line));
  for (const unit of units) assert.ok(stages.some((stage) => stage.source === "code-run" && stage.unit === unit.id && stage.state === "AUDITING"), unit.id);
});
