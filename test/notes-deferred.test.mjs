import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { resolveProject } from "#core/paths";
import { createFinding, listFindings, verifyFindings } from "#governance/findings";
import { listNotes, showNotes } from "#knowledge/notes";
import { runProbe } from "#knowledge/probes";
import { listExplorationFindings, readExplorationFinding } from "#knowledge/findings-ledger";
import { runInspection } from "#knowledge/inspection";
import { decideInspection, triageInspection } from "#knowledge/inspection-triage";
import { inspectionSummary } from "#knowledge/inspection-summary";
import { addAuthorizedWorkItem, planningSession } from "./support/planning.mjs";
import { initRepository } from "./support/git-repo.mjs";

process.env.NILO_HOME = join(tmpdir(), `nilo-home-notas-aplazadas-${process.pid}`);

async function installed(t, name) {
  const directory = await mkdtemp(join(tmpdir(), `nilo-notas-aplazadas-${name}-`));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await applyInstallPlan(await buildInstallPlan({ project: directory, name: "Aplazadas" }));
  return resolveProject(directory);
}

const openNotes = async (root) => Object.values((await listNotes({ project: root })).notes).flat();

test("NT4: un fallo ajeno registrado como UNRELATED-EVIDENCE queda en una nota sin bloquear la unit, y dos iguales comparten nota", async (t) => {
  const root = await installed(t, "finding");
  await mkdir(join(root, "facturas"), { recursive: true });
  await writeFile(join(root, "facturas", "redondeo.mjs"), "export const redondeo = (valor) => Math.round(valor);\n", "utf8");
  const git = initRepository(root);
  git("add", "facturas"); git("commit", "-q", "-m", "proyecto");
  await addAuthorizedWorkItem({ project: root, id: "FACT-001", goal: "Cambiar el cliente HTTP", risk: "medium",
    readSet: ["facturas/**"], writeSet: ["facturas/**"], acceptance: ["Funciona"], tests: ["node --version"] });
  await addAuthorizedWorkItem({ project: root, id: "FACT-002", goal: "Cambiar la exportación", risk: "medium",
    readSet: ["facturas/**"], writeSet: ["facturas/**"], acceptance: ["Funciona"], tests: ["node --version"] });
  const summary = "El redondeo de facturas pierde céntimos en importes negativos";
  // Hasta NT4 el fallo ajeno se quedaba en los findings de su unit: fuera de ellos no había ningún rastro.
  const first = await createFinding({ project: root, id: "FACT-001", findingId: "UNRELATED-001", classification: "UNRELATED-EVIDENCE",
    summary, causality: "Math.round redondea -0,5 hacia arriba", paths: ["facturas/redondeo.mjs", ".env"], evidence: ["facturas/redondeo.mjs"] });
  const [note] = await openNotes(root);
  assert.ok(note, "el fallo ajeno abre una nota");
  assert.equal(first.finding.body.note, note.id, "el finding guarda el número de su nota");
  const [shown] = (await showNotes({ project: root, ids: [note.id] })).notes;
  assert.equal(shown.kind, "error");
  assert.match(shown.origin, /finding UNRELATED-001 de FACT-001/);
  assert.deepEqual(shown.sources.map((source) => source.path), ["facturas/redondeo.mjs"], "lo sensible no se cita, y no impide anotarlo");
  assert.match(shown.body, /Math\.round redondea/);

  // Otro agente, en otra unit, encuentra lo mismo: se añade a la nota, no se repite.
  const second = await createFinding({ project: root, id: "FACT-002", findingId: "UNRELATED-001", classification: "UNRELATED-EVIDENCE",
    summary: "El redondeo de facturas pierde céntimos con importes negativos", evidence: ["facturas/redondeo.mjs"] });
  assert.equal(second.finding.body.note, note.id, "dos iguales comparten nota");
  assert.equal((await openNotes(root)).length, 1);
  assert.match((await showNotes({ project: root, ids: [note.id] })).notes[0].body, /finding UNRELATED-001 de FACT-002/);

  // Sigue sin ser deuda ni bloquear.
  for (const id of ["FACT-001", "FACT-002"]) assert.equal((await verifyFindings(root, id)).ok, true, id);
  assert.equal((await listFindings(root, "FACT-001")).length, 1);
});

const URL = "http://localhost:3999/salud";
const curl = (status) => async (argv) => (argv[0] === "curl" ? { code: status ? 0 : 7, stdout: status ? `${status}\ttext/html\t10\t` : "", stderr: "" }
  : { code: null, stdout: "", stderr: "", missing: true });

test("NT4: «más adelante» deja el hallazgo de la inspección en una nota, lo saca de la pregunta y la inspección siguiente no lo vuelve a preguntar", async (t) => {
  const root = await installed(t, "inspeccion");
  const git = initRepository(root);
  await writeFile(join(root, "go.mod"), "module ejemplo\n");
  git("add", "go.mod"); git("commit", "-q", "-m", "proyecto");
  const sessionId = await planningSession(root);
  await runProbe({ project: root, type: "http", params: { url: URL }, executor: curl(200) });
  const env = { NILO_HOME: process.env.NILO_HOME };
  const inspect = () => runInspection({ project: root, env, run: async (command) => ({ exit_code: command === "go build ./..." ? 1 : 0, output: "" }), probeExecutor: curl(null) });
  await inspect();
  await triageInspection({ project: root, sessionId, env });
  const build = (await listExplorationFindings(root)).find((entry) => entry.subject === "go:build");
  const decide = (decision) => decideInspection({ project: root, sessionId, env, finding: build.id, decision });
  assert.match((await inspectionSummary(root)).command, /--later/, "la pregunta ofrece las tres respuestas");

  const later = await decide("later");
  assert.equal(later.decision, "deferred");
  const deferred = await readExplorationFinding(root, build.id);
  assert.deepEqual([deferred.status, deferred.note], ["deferred", later.note]);
  const [shown] = (await showNotes({ project: root, ids: [later.note] })).notes;
  assert.match(shown.origin, new RegExp(`hallazgo ${build.id} de la inspección`));
  assert.match(shown.body, /Prueba: .+/);
  assert.match(shown.body, /Si se deja: .+/);
  assert.equal((await inspectionSummary(root)).pending.some((entry) => entry.id === build.id), false, "sale de la pregunta");
  await assert.rejects(decide("authorize"), new RegExp(`INSPECT-DECISION-CLOSED: ${build.id} no espera decisión \\(ya está aplazado en la nota ${later.note}\\)`));

  const repeated = await inspect();
  assert.equal(repeated.results.find((entry) => entry.check === "go:build").finding_status, "deferred");
  assert.equal((await triageInspection({ project: root, sessionId, env })).pending.includes(build.id), false, "no se vuelve a preguntar");
  assert.equal((await openNotes(root)).filter((note) => note.id === later.note).length, 1);
  assert.equal((await readFile(join(root, ".Nilo", "exploration", "INSPECCION.md"), "utf8")).includes(build.id), false);
});
