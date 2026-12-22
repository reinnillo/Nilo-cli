import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { harnessPaths } from "#core/paths";
import { REPEATED_FAILURE_UNITS, captureCandidate, storeFailedCandidate } from "#execution/failed-candidates";
import { auditValidationPlan } from "#quality/audit-validations";
import { checkFailures, dismissFailures, listFailures } from "#quality/failure-checks";
import { validateProject } from "#validation/validate";
import { openBlockFollowUps } from "#work/block-follow-ups";
import { openFollowUps } from "#work/block-record";
import { FAIL_CHECK, auditarBloque, entregar, gitIn, proyecto } from "./support/code-cycle.mjs";
import { planningSession } from "./support/planning.mjs";

/** RF2, 1.6.1: un fallo que se repite se convierte en una comprobación que se probó contra él. */

process.env.NILO_HOME = join(tmpdir(), `nilo-home-checks-${process.pid}`);

async function carpeta(t) {
  const parent = await mkdtemp(join(tmpdir(), "nilo-repetido-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  return parent;
}

const FALTA = "// falta el permiso\n";
const DETECTOR = `import { readdirSync, readFileSync } from "node:fs";
const malos = readdirSync(".").filter((name) => readFileSync(name, "utf8").includes("falta el permiso"));
if (malos.length) { console.error(malos.join()); process.exit(1); }
`;

/** Una unit que reprobó por un defecto que sólo vio el auditor y, si se dice, su entrega aprobada. */
async function reprobada(root, unit, { failed = FALTA, approved = "export const ok = 1;\n" } = {}) {
  const path = `src/${unit.toLowerCase()}.mjs`;
  const base = gitIn(root, ["rev-parse", "HEAD"]);
  await writeFile(join(root, path), failed);
  const record = await storeFailedCandidate(root, { block: "fixture/B-000", base, captured: await captureCandidate(root, [path]), at: new Date().toISOString(),
    units: [{ unit, run_id: unit, round: 1, causes: ["criterion"], paths: [path], failures: [{ check: "permiso", cause: "criterion", observed: "no comprueba el permiso", evidence: path }] }] });
  if (approved !== null) {
    await writeFile(join(root, path), approved);
    gitIn(root, ["add", path]); gitIn(root, ["commit", "-m", unit]);
    const archive = join(harnessPaths(root).codeRuns, "archive");
    await mkdir(archive, { recursive: true });
    await writeFile(join(archive, `${unit}.json`), JSON.stringify({ unit_id: unit, rounds: [{ audit: { result: "PASS", recorded_at: new Date(Date.now() + 1000).toISOString(),
      unit_commit: { sha: gitIn(root, ["rev-parse", "HEAD"]), paths: [path] } } }] }));
  } else await rm(join(root, path));
  return `${record.id}:${unit}`;
}

const validations = async (root) => JSON.parse(await readFile(harnessPaths(root).config, "utf8")).quality.validations;

test("sólo se registra la comprobación que falla sobre lo reprobado y pasa sobre lo aprobado, en dos units (RF2)", async (t) => {
  const root = await proyecto(await carpeta(t), "repetido");
  const sessionId = await planningSession(root);
  const one = await reprobada(root, "UNIT-A");
  const two = await reprobada(root, "UNIT-B");
  const open = await reprobada(root, "UNIT-C", { approved: null });
  await writeFile(join(root, "detector.mjs"), DETECTOR);
  await writeFile(join(root, "siempre.mjs"), "process.exit(1);\n");
  const before = await validations(root);
  const check = (failures, command, files, id = "permisos") => checkFailures({ project: root, sessionId, id, category: "integration", scope: "src", command, failures, files });

  await assert.rejects(check([one], "node ../detector.mjs", ["detector.mjs"]), /FAILURE-CHECK-SINGLE/);
  await assert.rejects(check([one, two], "node --version", []), /no detecta lo que reprobó/);
  await assert.rejects(check([one, two], "node ../siempre.mjs", ["siempre.mjs"]), /también falla sobre lo que se aprobó/);
  await assert.rejects(check([one, two], "programa-que-no-existe", []), (error) => /UNPROVEN|no llegó a correr|programa-que-no-existe/.test(error.message));
  await assert.rejects(check([one, open], "node ../detector.mjs", ["detector.mjs"]), /UNIT-C todavía no tiene una entrega aprobada/);
  await assert.rejects(check([one, two], "node ../detector.mjs", ["detector.mjs"], "unit"), /Ya existe/);
  assert.deepEqual(await validations(root), before, "lo que no se probó no deja nada");
  assert.equal((await listFailures({ project: root })).failures.length, 3);

  // Corre desde su scope, como la correrá la auditoría.
  const { added, detected, pending } = await check([one, two], "node ../detector.mjs", ["detector.mjs"]);
  assert.deepEqual(added.proven_by.map((entry) => [entry.failure, entry.detected_exit]), [[one, 1], [two, 1]]);
  assert.deepEqual(detected.map((entry) => entry.output), ["unit-a.mjs", "unit-b.mjs"]);
  assert.equal(pending, 1);
  assert.deepEqual((await listFailures({ project: root, all: true })).failures.map((entry) => entry.review?.validation ?? null), ["permisos", "permisos", null]);
  const report = await validateProject(root);
  assert.deepEqual((report.errors ?? []).filter((error) => /proven_by|config/.test(JSON.stringify(error))), [], "el esquema del proyecto la admite");

  // Corre en un bloque de riesgo bajo, que no pide integration; y no si el bloque no toca su scope.
  const config = JSON.parse(await readFile(harnessPaths(root).config, "utf8"));
  const planned = async (risk) => (await auditValidationPlan(root, config, [{ id: "X", risk }], { paths: ["src/base.mjs"] })).validations.map((entry) => entry.id).sort();
  assert.deepEqual(await planned("low"), ["permisos", "unit"]);
  assert.deepEqual(await planned("docs"), ["permisos"]);

  await assert.rejects(dismissFailures({ project: root, sessionId, failures: ["F-x:UNIT-Z"], reason: "no comparten nada comprobable" }), /FAILURE-CHECK-UNKNOWN/);
  assert.equal((await dismissFailures({ project: root, sessionId, failures: [open], reason: "no comparten nada comprobable" })).pending, 0);
});

test("al juntarse suficientes units sin revisar se pide mirarlas una vez, y se cierra al revisarlas todas (RF2)", async (t) => {
  const root = await proyecto(await carpeta(t), "seguimiento");
  const failures = [];
  for (let index = 1; index < REPEATED_FAILURE_UNITS; index += 1) failures.push(await reprobada(root, `UNIT-${index}`, { approved: null }));
  assert.equal((await openBlockFollowUps(root)).length, 0);
  await entregar(root);
  await auditarBloque(root, { checks: [FAIL_CHECK] });
  const [followUp, ...rest] = await openBlockFollowUps(root);
  assert.equal(rest.length, 0);
  assert.deepEqual([followUp.kind, followUp.failures.length], ["repeated-failures", REPEATED_FAILURE_UNITS]);

  await entregar(root);
  await auditarBloque(root, { checks: [FAIL_CHECK] });
  assert.equal((await openBlockFollowUps(root)).length, 1, "no se pide dos veces");
  await dismissFailures({ project: root, sessionId: await planningSession(root), failures: followUp.failures, reason: "cada uno es un defecto distinto" });
  assert.equal((await openBlockFollowUps(root)).length, 0);
  // Otro conjunto de fallos abre otro seguimiento en el mismo bloque.
  const nuevo = await reprobada(root, "UNIT-NUEVA", { approved: null });
  await openFollowUps(root, followUp.block, [{ kind: "repeated-failures", failures: [nuevo], units: [], detail: "x" }]);
  assert.equal((await openBlockFollowUps(root)).length, 1);
  // Lo que vence se borra: un seguimiento que ya no se puede revisar no se queda abierto para siempre.
  await rm(join(harnessPaths(root).failures, `${nuevo.split(":")[0]}.json`));
  assert.equal((await openBlockFollowUps(root)).length, 0);
});
