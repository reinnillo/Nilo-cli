import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { resolveProject } from "#core/paths";
import { installAutonomy } from "#autonomy/autonomy";
import { UNATTENDED_ENV } from "#autonomy/machine";
import { listWorkItems } from "#work/work-items";
import { startExploration } from "#knowledge/explore";
import { listExplorationFindings, recordExplorationFinding } from "#knowledge/findings-ledger";
import { runInspection } from "#knowledge/inspection";
import { closeModelInspection, inspectionScope, startInspectionExplore } from "#knowledge/inspection-explore";
import { INSPECTION_INITIATIVE, inspectionBaseline } from "#knowledge/inspection-runs";
import { planningSession } from "./support/planning.mjs";
import { initRepository } from "./support/git-repo.mjs";
import { provenInstall } from "./support/autonomy.mjs";

async function project(t) {
  const directory = await mkdtemp(join(tmpdir(), "nilo inspect explore "));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const created = join(directory, "proyecto");
  await mkdir(join(created, "src"), { recursive: true });
  await applyInstallPlan(await buildInstallPlan({ project: created, name: "Inspección con modelo" }));
  const root = await resolveProject(created);
  const git = initRepository(root);
  await writeFile(join(root, "src", "uno.js"), "export const uno = 1;\n");
  await writeFile(join(root, "src", "dos.js"), "export const dos = 2;\n");
  git("add", "src"); git("commit", "-q", "-m", "código");
  const sessionId = await planningSession(root);
  return { directory, root, git, sessionId, env: { NILO_HOME: join(directory, "nilo-home") } };
}

const units = async (root) => (await listWorkItems(root)).filter((item) => item.goal.startsWith("Inspeccionar") || item.goal.startsWith("Cerrar la pasada"));
const quiet = async () => ({ exit_code: 0, output: "" });

/** Un hallazgo de explorador en palabras del propietario, con una ruta:línea de evidencia. */
const explorerFinding = (overrides = {}) => ({ dimension: "arquitectura", class: "vigente", severity: "media", subject: "src/uno.js",
  title: "El valor de uno se calcula dos veces", proof: "La misma cuenta aparece en dos sitios del código", impact: "src/uno.js:1 repite el cálculo",
  action: "Dejar una sola definición", evidence: [{ source: "src/uno.js:1" }], ...overrides });

test("la capa con modelo no se lanza sin cambios desde la línea base; con cambios, el brief lleva sólo ese alcance y al terminar la línea base avanza (I2, 21.7.0)", async (t) => {
  const data = await project(t);
  const first = await startInspectionExplore({ project: data.root, sessionId: data.sessionId, env: data.env });
  assert.equal(first.status, "skipped");
  assert.match(first.why, /primera inspección/);
  assert.deepEqual(await units(data.root), [], "sin línea base y sin nada marcado no hay exploradores");
  const baseline = await inspectionBaseline(data.root);
  assert.ok(baseline.head);

  const unchanged = await startInspectionExplore({ project: data.root, sessionId: data.sessionId, env: data.env });
  assert.equal(unchanged.status, "skipped");
  assert.match(unchanged.why, /sin cambios desde la última inspección/);
  assert.deepEqual(await units(data.root), []);

  await writeFile(join(data.root, "src", "uno.js"), "export const uno = 1 + 0;\n");
  data.git("commit", "-q", "-am", "cambio");
  const started = await startInspectionExplore({ project: data.root, sessionId: data.sessionId, env: data.env });
  assert.equal(started.status, "started");
  assert.deepEqual(started.explorers.map((entry) => entry.group), ["codigo"], "sólo el grupo que pide el alcance");
  const created_units = await units(data.root);
  assert.deepEqual(created_units.map((item) => item.assigned_role).sort(), ["explorer", "orchestrator"]);
  const explorer = created_units.find((item) => item.assigned_role === "explorer");
  const brief = explorer.acceptance.join("\n");
  assert.match(brief, /src\/uno\.js/);
  assert.doesNotMatch(brief, /src\/dos\.js/, "lo que no cambió no entra en el brief");

  // Lo que registra un explorador es de esta pasada, por su huella, y en palabras del propietario.
  const created = await recordExplorationFinding({ project: data.root, input: explorerFinding() });
  assert.equal(created.status, "created");
  assert.equal(created.finding.inspection, started.inspection);
  assert.equal(created.finding.run, null, "no va a la corrida de exploración");
  assert.equal((await recordExplorationFinding({ project: data.root, input: explorerFinding() })).status, "updated");
  assert.equal((await listExplorationFindings(data.root)).length, 1);
  await assert.rejects(recordExplorationFinding({ project: data.root, input: explorerFinding({ title: "Falla `calcular()` en src/uno.js" }) }), /FINDING-PLAIN-LANGUAGE/);

  await assert.rejects(startInspectionExplore({ project: data.root, sessionId: data.sessionId, env: data.env }), /INSPECT-OPEN/);
  await assert.rejects(startExploration({ project: data.root, sessionId: data.sessionId }), /INSPECT-OPEN/);

  await closeModelInspection(data.root);
  assert.notEqual((await inspectionBaseline(data.root)).head, baseline.head, "la línea base avanza al terminar");
  assert.deepEqual((await inspectionScope(data.root)).paths, []);
});

test("sin cambios pero con la capa sin modelo marcando algo, la pasada revisa sólo lo marcado con el grupo de su dimensión (I2, 21.7.0)", async (t) => {
  const data = await project(t);
  await writeFile(join(data.root, "config.ini"), "[db]\npassword = \"supersecreto123\"\n");
  data.git("add", "config.ini"); data.git("commit", "-q", "-m", "config");
  const checks = await runInspection({ project: data.root, env: data.env, run: quiet });
  assert.equal(checks.flagged.length, 1);
  const started = await startInspectionExplore({ project: data.root, sessionId: data.sessionId, env: data.env });
  assert.equal(started.status, "started");
  assert.deepEqual(started.explorers.map((entry) => entry.group), ["datos-seguridad"]);
  const [explorer] = (await units(data.root)).filter((item) => item.assigned_role === "explorer");
  assert.match(explorer.acceptance.join("\n"), new RegExp(`${checks.flagged[0]} \\(Hay una clave`));
  assert.doesNotMatch(explorer.acceptance.join("\n"), /Lo que cambió desde/);
});

test("con la inspección apagada la capa con modelo no se lanza en una sesión desatendida aunque haya cambios (I2, 21.7.0)", async (t) => {
  const data = await project(t);
  await installAutonomy({ prove: provenInstall, project: data.root, type: "server", account: "claude:default", env: data.env, platform: "linux", home: join(data.directory, "home"),
    run: () => ({ code: 0, stdout: "", stderr: "" }) });
  await startInspectionExplore({ project: data.root, sessionId: data.sessionId, env: data.env });
  await writeFile(join(data.root, "src", "dos.js"), "export const dos = 3;\n");
  data.git("commit", "-q", "-am", "cambio");
  await assert.rejects(startInspectionExplore({ project: data.root, sessionId: data.sessionId, env: { ...data.env, [UNATTENDED_ENV]: "unattended-1" } }), /INSPECT-OFF/);
  assert.deepEqual(await units(data.root), []);
  assert.equal((await listWorkItems(data.root)).some((item) => item.goal.includes(INSPECTION_INITIATIVE)), false);
});
