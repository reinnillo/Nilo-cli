import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { resolveProject } from "#core/paths";
import { startAgentSession } from "#agents/agents";
import { externalRunStatus, runExternalAgent } from "#agents/external-agents";
import { readExternalRun, writeExternalRun } from "#agents/external-runs";
import { AUTHORIZE, answerQuestions, requireExternalConsent } from "#work/human-gate";
import { addWorkItemFromSpec } from "#work/work-items";
import { asExistingInstallation } from "./support/planning.mjs";
import { fakeClis } from "./support/fake-cli.mjs";
import { supervisorsGone } from "./support/supervisors.mjs";

/**
 * `external:status` (V1, 21.5.0): en qué está un run se lee de su registro, no
 * de la tabla de procesos (#99: un `pgrep -f` que coincidió consigo mismo dio
 * por vivo dos horas un run terminado).
 */
const NILO = fileURLToPath(new URL("../bin/nilo.mjs", import.meta.url));

async function project(t) {
  const directory = await mkdtemp(join(tmpdir(), "nilo status "));
  const created = join(directory, "proyecto");
  await mkdir(created);
  await applyInstallPlan(await buildInstallPlan({ project: created, name: "Status" }));
  const root = await resolveProject(created);
  t.after(async () => { await supervisorsGone(root); await rm(directory, { recursive: true, force: true }); });
  await asExistingInstallation(root);
  await startAgentSession({ project: root, provider: "claude", sessionId: "S-claude" });
  const unit = (await addWorkItemFromSpec({ project: root, sessionId: "S-claude", spec: {
    goal: "Los recursos visuales de la pantalla de inicio", kind: "general", risk: "low", deliverable: "report", assigned_role: "ui-ux",
    write_set: ["docs/portada.md"], acceptance: ["La portada tiene su imagen"], tests: [],
    needs_external: { capability: "image-generation", required: true, purpose: "La imagen de portada de la pantalla de inicio, en PNG" },
    placement: { initiative: "portada", stream: { id: "portada", title: "Pedido de portada" }, initiative_purpose: "Dar a la pantalla de inicio su imagen", initiative_release: "La pantalla de inicio con su portada",
      phase: { title: "Diseño de la portada", kind: "diseno", deliverable: "La portada diseñada", exit_criteria: "Sus units terminan en DONE" },
      block: { title: "Imagen de portada", scope: ["docs/**"] } } } })).id;
  // El permiso por initiative lo cubre la decisión permanente del propietario (E3, 22.5.0): no hay pregunta que contestar.
  return { root, unit, ...(await fakeClis(directory, ["codex"])) };
}

const finished = (run_id, fields) => ({ schema_version: "1.0.0", run_id, provider: "codex", status: "COMPLETED", started_at: "2026-11-20T10:00:00.000Z",
  finished_at: "2026-11-20T10:05:00.000Z", out: `.Nilo/runtime/external/${run_id}/out`, produced: [], delivered_at: null, ...fields });

test("con --run: un run vivo da su latido y su límite; --wait espera su final y entrega su informe una sola vez", async (t) => {
  const data = await project(t);
  const started = await runExternalAgent({ project: data.root, sessionId: "S-claude", id: data.unit, provider: "codex", background: true,
    env: { ...data.env, FAKE_CLI_SLEEP_MS: "2000", FAKE_CLI_WRITE: "portada.png" } });
  const live = await externalRunStatus({ project: data.root, run: started.run_id });
  assert.equal(live.status, "RUNNING");
  assert.equal(live.run, started.run_id);
  assert.equal(live.unit, data.unit);
  assert.equal(typeof live.heartbeat_age_s, "number");
  assert.equal(live.timeout_minutes, 30);
  assert.equal(live.delivered, false);
  assert.equal(live.status_command, `nilo external:status --run ${started.run_id} --wait`);
  assert.equal((await readExternalRun(data.root, started.run_id)).delivered_at, null, "mirar un run vivo no lo entrega");

  const report = await externalRunStatus({ project: data.root, run: started.run_id, wait: true });
  assert.equal(report.status, "COMPLETED");
  assert.equal(report.last_message, "mensaje final de codex");
  assert.deepEqual(report.produced, [`.Nilo/runtime/external/${started.run_id}/out/portada.png`]);
  assert.match(report.integrate, /unit/);
  const delivered = (await readExternalRun(data.root, started.run_id)).delivered_at;
  assert.ok(delivered, "el informe llegó: queda entregado");

  const before = Date.now();
  const again = await externalRunStatus({ project: data.root, run: started.run_id, wait: true });
  assert.ok(Date.now() - before < 2000, "sobre un run terminado, --wait devuelve al instante");
  assert.equal(again.status, "COMPLETED");
  assert.equal((await readExternalRun(data.root, started.run_id)).delivered_at, delivered, "se entrega una vez");
});

test("external:run sin --background entrega su informe al devolverlo", async (t) => {
  const data = await project(t);
  const report = await runExternalAgent({ project: data.root, sessionId: "S-claude", id: data.unit, provider: "codex",
    env: { ...data.env, FAKE_CLI_WRITE: "portada.png" } });
  assert.equal(report.status, "COMPLETED");
  assert.ok((await readExternalRun(data.root, report.run_id)).delivered_at);
});

test("cada filtro devuelve sólo lo suyo; un terminado sin entregar trae cómo leerlo; un run inexistente es EXTERNAL-RUN-UNKNOWN", async (t) => {
  const data = await project(t);
  await writeExternalRun(data.root, finished("ext-a1-aaaaaa", { work_item_id: data.unit, initiative_id: "portada" }));
  await writeExternalRun(data.root, finished("ext-b1-bbbbbb", { initiative_id: "portada", delivered_at: "2026-11-20T10:06:00.000Z" }));
  await writeExternalRun(data.root, finished("ext-c1-cccccc", { initiative_id: "otra", status: "FAILED" }));
  const ids = (result) => result.runs.map((run) => run.run);
  assert.deepEqual(ids(await externalRunStatus({ project: data.root, id: data.unit })), ["ext-a1-aaaaaa"]);
  assert.deepEqual(ids(await externalRunStatus({ project: data.root, initiative: "portada" })), ["ext-a1-aaaaaa", "ext-b1-bbbbbb"]);
  assert.deepEqual(ids(await externalRunStatus({ project: data.root })), ["ext-a1-aaaaaa", "ext-b1-bbbbbb", "ext-c1-cccccc"]);
  const [pending, delivered, other] = (await externalRunStatus({ project: data.root })).runs;
  assert.equal(pending.review, "nilo external:status --run ext-a1-aaaaaa");
  assert.equal(pending.delivered, false);
  assert.equal(Object.hasOwn(delivered, "review"), false);
  assert.equal(other.status, "FAILED");
  await assert.rejects(externalRunStatus({ project: data.root, run: "ext-zz1-abcdef" }), /EXTERNAL-RUN-UNKNOWN/);
  await assert.rejects(externalRunStatus({ project: data.root, run: "ext-a1-aaaaaa", id: data.unit }), /EXTERNAL-STATUS-FILTER/);
});

test("por la CLI, external:status --run entrega el informe y sale 1 si el run no terminó bien", (t, done) => {
  project(t).then(async (data) => {
    await writeExternalRun(data.root, finished("ext-d1-dddddd", { initiative_id: "portada", status: "FAILED", exit_code: 3, error: null,
      timeout_minutes: 30, access: "read", confinement: "enforced", consent: { question_id: "Q-001" }, last_message_file: null }));
    let output;
    try { execFileSync(process.execPath, [NILO, "external:status", "--run", "ext-d1-dddddd", "--project", data.root], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }); }
    catch (error) { output = error; }
    assert.equal(output?.status, 1);
    const report = JSON.parse(output.stdout);
    assert.equal(report.status, "FAILED");
    assert.match(report.why, /código 3/);
    assert.ok((await readExternalRun(data.root, "ext-d1-dddddd")).delivered_at);
  }).then(() => done(), done);
});

test("status distingue la autorización de tareas, roles y roles reanudados", async (t) => {
  const data = await project(t);
  const base = { work_item_id: data.unit, initiative_id: "portada", timeout_minutes: 30, confinement: "enforced", last_message_file: null };
  await writeExternalRun(data.root, finished("ext-e1-eeeeee", { ...base, access: "read", consent: { question_id: "Q-001" } }));
  await writeExternalRun(data.root, finished("ext-f1-ffffff", { ...base, access: "role", role_run: { delegation_id: "D-001", role: "ui-ux", agent_id: "A-001" } }));
  await writeExternalRun(data.root, finished("ext-a2-abcdef", { ...base, access: "role", role_run: { delegation_id: "D-001", role: "ui-ux", agent_id: "A-001" }, resumed_from: "ext-f1-ffffff" }));
  assert.equal((await externalRunStatus({ project: data.root, initiative: "portada" })).runs.length, 3);
  const task = await externalRunStatus({ project: data.root, run: "ext-e1-eeeeee" });
  assert.equal(task.consent_question, "Q-001");
  for (const id of ["ext-f1-ffffff", "ext-a2-abcdef"]) {
    const role = await externalRunStatus({ project: data.root, run: id });
    assert.equal(role.delegation_id, "D-001");
    assert.equal(Object.hasOwn(role, "consent_question"), false);
  }
  assert.equal((await externalRunStatus({ project: data.root, run: "ext-a2-abcdef" })).resumed_from, "ext-f1-ffffff");
});
