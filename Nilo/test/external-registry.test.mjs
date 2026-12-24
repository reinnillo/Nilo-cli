import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { resolveProject } from "#core/paths";
import { declareSubagentCapability, startAgentSession } from "#agents/agents";
import { externalRunStatus, runExternalAgent, waitExternalRun } from "#agents/external-agents";
import { externalRunsDirectory, writeExternalRun } from "#agents/external-runs";
import { AUTHORIZE, answerQuestions, ensureExternalConsent } from "#work/human-gate";
import { addWorkItemFromSpec } from "#work/work-items";
import { nextAction } from "#work/next";
import { asExistingInstallation } from "./support/planning.mjs";
import { fakeClis } from "./support/fake-cli.mjs";
import { supervisorsGone } from "./support/supervisors.mjs";

/**
 * `next` lee los runs del registro (N1, 21.5.0). En #99 el orchestrator lanzó
 * un run de Codex con `--task-file` para una unit que no declaraba
 * `needs_external`: `next` no lo veía y proponía delegar su rol, y cuando el
 * run terminó nadie lo supo.
 */
const IMAGE = { capability: "image-generation", required: true, purpose: "La imagen de portada de la pantalla de inicio, en PNG" };
const PLACEMENT = { initiative: "portada", stream: { id: "portada", title: "Pedido de portada" }, initiative_purpose: "Dar a la pantalla de inicio su imagen", initiative_release: "La pantalla de inicio con su portada",
  phase: { title: "Diseño de la portada", kind: "diseno", deliverable: "La portada diseñada", exit_criteria: "Sus units terminan en DONE" },
  block: { title: "Imagen de portada", scope: ["docs/**"] } };
const spec = (goal, needs, placement = PLACEMENT) => ({ goal, kind: "general", risk: "low", deliverable: "report", assigned_role: "ui-ux",
  write_set: ["docs/portada.md"], acceptance: ["La portada tiene su imagen"], tests: [], placement, ...(needs ? { needs_external: needs } : {}) });

async function project(t, { withNeed = true } = {}) {
  const directory = await mkdtemp(join(tmpdir(), "nilo registry "));
  const created = join(directory, "proyecto");
  await mkdir(created);
  await applyInstallPlan(await buildInstallPlan({ project: created, name: "Registry" }));
  const root = await resolveProject(created);
  t.after(async () => { await supervisorsGone(root); await rm(directory, { recursive: true, force: true }); });
  await asExistingInstallation(root);
  await startAgentSession({ project: root, provider: "claude", sessionId: "S-claude" });
  await declareSubagentCapability({ project: root, sessionId: "S-claude", state: "reported_available", runtime: "claude-code", evidence: ["Agent disponible"] });
  const plain = (await addWorkItemFromSpec({ project: root, sessionId: "S-claude", spec: spec("La guía de estilo de la pantalla de inicio") })).id;
  const need = withNeed ? (await addWorkItemFromSpec({ project: root, sessionId: "S-claude",
    spec: spec("Los recursos visuales de la pantalla de inicio", IMAGE, { initiative: "portada", phase: "P-000", block: "B-000" }) })).id : null;
  // El permiso por initiative lo cubre la decisión permanente del propietario (E3, 22.5.0): no hay pregunta que contestar.
  return { root, plain, need, step: () => nextAction({ project: root, sessionId: "S-claude" }), ...(await fakeClis(directory, ["codex"])) };
}

test("un run lanzado para una unit sin needs_external se ve: la unit espera mientras vive, su final propone revisarlo y, leído, el rol se delega (#99)", async (t) => {
  const data = await project(t, { withNeed: false });
  const started = await runExternalAgent({ project: data.root, sessionId: "S-claude", id: data.plain, provider: "codex", background: true,
    task: "Escribe el borrador de la guía de estilo en tu directorio de trabajo", env: { ...data.env, FAKE_CLI_SLEEP_MS: "2500", FAKE_CLI_WRITE: "guia.md" } });

  let payload = await data.step();
  assert.deepEqual(payload.external_runs.map((run) => [run.run, run.unit, run.status, run.command]),
    [[started.run_id, data.plain, "RUNNING", `nilo external:status --run ${started.run_id} --wait`]]);
  assert.equal(typeof payload.external_runs[0].heartbeat_age_s, "number");
  assert.equal(payload.next.command, `nilo external:status --run ${started.run_id} --wait`, "la unit espera su run en vez de delegarse");
  assert.ok(!(payload.launch?.units ?? []).some((entry) => entry.unit === data.plain && /delegation:add|claim/.test(entry.command ?? "")));

  await waitExternalRun(data.root, started.run_id, { detectedBy: "prueba" });
  payload = await data.step();
  assert.equal(payload.next.command, `nilo external:status --run ${started.run_id}`, "terminado sin entregar: el paso es leerlo");
  assert.match(payload.next.why, /nadie leyó su informe/);
  assert.deepEqual(payload.external_runs.map((run) => [run.run, run.status, run.command]), [[started.run_id, "COMPLETED", `nilo external:status --run ${started.run_id}`]]);

  const report = await externalRunStatus({ project: data.root, run: started.run_id });
  assert.equal(report.status, "COMPLETED");
  payload = await data.step();
  assert.equal(payload.external_runs, undefined, "entregado, ya no está en curso");
  assert.match(payload.next.command, new RegExp(`--id ${data.plain} .*--role ui-ux`), "leído el informe, el rol se delega");
});

/** Cada forma de lanzar un run, como queda en el registro. */
const FORMS = {
  "--id con necesidad": (data) => ({ work_item_id: data.need, capability: "image-generation" }),
  "--id sin necesidad": (data) => ({ work_item_id: data.plain }),
  "--initiative": () => ({}),
  "--resume": (data) => ({ work_item_id: data.need, capability: "image-generation", resumed_from: "ext-prev1-abcdef" }),
};
const ENDINGS = ["COMPLETED", "EMPTY", "EXHAUSTED", "AUTH", "UNAVAILABLE", "TIMED_OUT", "INTERRUPTED", "FAILED"];

test("toda forma de lanzar y todo final: el run está en external_runs, su unit espera mientras vive y, al terminar, hay un solo paso de revisión hasta que se entrega", async (t) => {
  const data = await project(t);
  let sequence = 0;
  for (const [form, fields] of Object.entries(FORMS)) {
    for (const ending of ENDINGS) {
      const label = `${form} → ${ending}`;
      await rm(externalRunsDirectory(data.root), { recursive: true, force: true });
      sequence += 1;
      const run_id = `ext-f${sequence.toString(36)}-abc${(100 + sequence).toString(16)}`;
      const unit = fields(data).work_item_id ?? null;
      const live = { schema_version: "1.0.0", run_id, provider: "codex", initiative_id: "portada", access: "write", status: "RUNNING",
        started_at: new Date().toISOString(), heartbeat_at: new Date().toISOString(), out: `.Nilo/runtime/external/${run_id}/out`,
        timeout_minutes: 30, confinement: "enforced", consent: { question_id: "Q-001" }, delivered_at: null, ...fields(data) };
      await writeExternalRun(data.root, live);

      let payload = await data.step();
      assert.deepEqual(payload.external_runs.map((entry) => [entry.run, entry.status, entry.command]), [[run_id, "RUNNING", `nilo external:status --run ${run_id} --wait`]], label);
      const needs = (payload.external_needs ?? []).filter((entry) => entry.run === run_id);
      if (unit) {
        assert.deepEqual(needs.map((entry) => [entry.unit, entry.state, entry.command]), [[unit, "running", `nilo external:status --run ${run_id} --wait`]], label);
        assert.ok(!(payload.launch?.units ?? []).some((entry) => entry.unit === unit), `${label}: no se delega mientras vive`);
      } else assert.deepEqual(needs, [], label);

      // El final real: el supervisor lo escribe (INTERRUPTED, el lector que ve su latido parado).
      const done = ending === "INTERRUPTED" ? { ...live, heartbeat_at: new Date(Date.now() - 10 * 60_000).toISOString() }
        : { ...live, status: ending, finished_at: new Date().toISOString(), produced: [] };
      await writeExternalRun(data.root, done);
      payload = await data.step();
      assert.deepEqual(payload.external_runs.map((entry) => [entry.run, entry.status, entry.command]), [[run_id, ending, `nilo external:status --run ${run_id}`]], label);
      const reviews = (payload.external_needs ?? []).filter((entry) => entry.state === "review");
      assert.deepEqual(reviews.map((entry) => [entry.unit, entry.run, entry.command]), unit ? [[unit, run_id, `nilo external:status --run ${run_id}`]] : [], `${label}: un solo paso de revisión`);
      // Repetir next no lo entrega ni lo duplica.
      assert.equal(((await data.step()).external_needs ?? []).filter((entry) => entry.state === "review").length, unit ? 1 : 0, label);

      await externalRunStatus({ project: data.root, run: run_id });
      payload = await data.step();
      assert.equal(payload.external_runs, undefined, `${label}: entregado, ya no está en curso`);
      assert.equal((payload.external_needs ?? []).some((entry) => entry.state === "review" || entry.run === run_id), false, label);
    }
  }
});

/** El hook de contexto ejecutado como Claude Code: devuelve el contexto que inyecta. */
function contextHook(root, event) {
  return new Promise((resolve, reject) => {
    const child = execFile(process.execPath, [join(root, ".Nilo", "hooks", "claude-context-hook.mjs")], { cwd: root }, (error, stdout) => {
      if (error) reject(error); else resolve(JSON.parse(stdout).hookSpecificOutput.additionalContext);
    });
    child.stdin.end(JSON.stringify({ cwd: root, session_id: "S-claude", hook_event_name: event }));
  });
}

test("el final de un run llega a la sesión del orchestrator una vez: SessionStart o UserPromptSubmit lo nombran y no se repite; uno entregado no aparece (T1)", async (t) => {
  const data = await project(t);
  const record = (run_id, fields) => writeExternalRun(data.root, { schema_version: "1.0.0", run_id, provider: "codex", initiative_id: "portada", access: "read",
    status: "COMPLETED", started_at: "2026-11-20T10:00:00.000Z", finished_at: "2026-11-20T10:02:00.000Z", out: `.Nilo/runtime/external/${run_id}/out`, produced: [],
    confinement: "enforced", consent: { question_id: "Q-001" }, delivered_at: null, ...fields });
  await record("ext-t1-aaaaaa", { work_item_id: data.plain });
  await record("ext-t2-bbbbbb", { delivered_at: "2026-11-20T10:03:00.000Z" });

  // Quien no es la sesión del orchestrator (la vista, un subagente) no se lleva el aviso.
  assert.equal((await nextAction({ project: data.root })).external_finished, undefined);

  const opened = await contextHook(data.root, "SessionStart");
  const named = (context) => JSON.parse(context.slice(context.indexOf("{"), context.lastIndexOf("}") + 1)).external_finished ?? [];
  assert.deepEqual(named(opened).map((entry) => [entry.run, entry.unit, entry.status, entry.command]),
    [["ext-t1-aaaaaa", data.plain, "COMPLETED", "nilo external:status --run ext-t1-aaaaaa"]], "se nombra el terminado sin entregar, no el entregado");
  assert.match(opened, /ext-t1-aaaaaa/);
  assert.doesNotMatch(opened, /ext-t2-bbbbbb/);

  const turn = await contextHook(data.root, "UserPromptSubmit");
  // Desde NX1 (1.5.0) el turno nombra la sección que ya no está (quitado="external_finished"); el aviso no vuelve.
  assert.deepEqual(named(turn), [], "no se repite");
  assert.doesNotMatch(turn, /ext-t1-aaaaaa/, "no se repite");

  // Uno que termina después se nombra en el turno siguiente.
  await record("ext-t3-cccccc", { status: "EXHAUSTED" });
  const later = await contextHook(data.root, "UserPromptSubmit");
  assert.deepEqual(named(later).map((entry) => [entry.run, entry.status]), [["ext-t3-cccccc", "EXHAUSTED"]]);
  // Sigue sin entregar hasta que se lee: next lo mantiene en external_runs.
  assert.deepEqual((await data.step()).external_runs.map((entry) => entry.run), ["ext-t1-aaaaaa", "ext-t3-cccccc"]);
});
